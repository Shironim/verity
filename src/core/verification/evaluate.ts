import { realpath } from 'node:fs/promises';
import { ContractReadError, readFeatureContract } from '../contracts/reader';
import { readContractCatalog, type ContractCatalogDiagnostic } from '../contracts/catalog';
import type { AdvisorySignal, ContractDocumentDiff } from '../contracts/diff';
import { assessObligations } from '../contracts/completeness';
import type { FeatureContract, ObligationTestEvidence } from '../contracts/types';
import type { AssessmentReasonCode } from '../results';
import { evaluateGate, type GatePolicyResult, type ObligationAssessment, type CommandCheckAssessment } from './policy';
import { checkedContractPath } from './evidence-store';
import { assessFeatureEvidence } from './freshness';
import type { VerificationStatus, VerificationDiagnostic } from './types';
import type { DependencyDiagnostic } from '../storage/dependency-graph';

export interface ContractGateReport extends GatePolicyResult {
  contract_status: 'VALID' | 'INVALID' | 'INCOMPLETE' | 'NOT_FOUND';
  evidence_freshness: 'CURRENT' | 'NOT_RUN' | 'STALE' | 'INVALID';
  assessment_reason_codes: AssessmentReasonCode[];
  /** Catalog-wide diagnostics are context; only contract-associated issues block this gate. */
  catalog_diagnostics: ContractCatalogDiagnostic[];
  diagnostics?: VerificationDiagnostic[];
  dependency_diagnostics?: DependencyDiagnostic[];
  business_verification?: VerificationStatus | 'NOT_RUN';
  check_status?: VerificationStatus | 'NOT_RUN';
  changed_transitive_files?: Array<{ path: string; imported_by?: string; hop: number }>;
  stale_reasons?: string[];
  changed_paths?: string[];
  advisory_signals?: AdvisorySignal[];
  document_diffs?: ContractDocumentDiff[];
}

function blockedContractReport(status: 'INVALID' | 'NOT_FOUND', reason: AssessmentReasonCode, message: string): ContractGateReport {
  const completeness = { status: 'INCOMPLETE' as const, issues: [{ code: reason, message }] };
  const gate = evaluateGate({
    contract_status: status,
    contract_state: 'draft',
    approval_review_present: false,
    completeness,
    evidence_freshness: 'NOT_RUN',
    obligations: [],
  });
  return { ...gate, contract_status: status, evidence_freshness: 'NOT_RUN', assessment_reason_codes: [reason], catalog_diagnostics: [] };
}

/** Reads current project state, reconciles only fresh persisted evidence, then applies the shared pure gate. */
export async function evaluateContractGate(filePath: string, rootDir: string = process.cwd()): Promise<ContractGateReport> {
  const root = await realpath(rootDir);
  let contractPath: string;
  let contract: FeatureContract;
  try {
    contractPath = await checkedContractPath(root, filePath);
    contract = readFeatureContract(contractPath, root).contract;
  } catch (error) {
    const cause = error instanceof ContractReadError ? error.cause : error;
    if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return blockedContractReport('NOT_FOUND', 'CONTRACT_NOT_FOUND', `Feature contract '${filePath}' was not found.`);
    }
    if (error instanceof ContractReadError || error instanceof Error && /contract|frontmatter|YAML/i.test(error.message)) {
      return blockedContractReport('INVALID', 'CONTRACT_INVALID', error instanceof Error ? error.message : 'Feature contract is invalid.');
    }
    throw error;
  }
  const catalog = await readContractCatalog(root);
  const latest = await assessFeatureEvidence(root, contractPath, contract, catalog);
  const { settings, changedTransitiveFiles, advisorySignals, documentDiffs } = latest;
  const evidence: ObligationTestEvidence | undefined = latest.evidence
    ? {
        feature_id: latest.evidence.feature_id,
        contract_revision: latest.evidence.contract_revision,
        required_tests: latest.evidence.required_tests.map((test) => ({
          id: test.id,
          status: test.status,
        })),
      }
    : undefined;
  const assessment = assessObligations(contract, catalog, evidence);
  const obligations: ObligationAssessment[] = assessment.obligations.map((obligation) => ({
    obligation_id: obligation.obligation_id,
    invariant_id: obligation.invariant_id,
    scope_case_id: obligation.scope_case_id,
    required: obligation.required,
    status: obligation.status,
    reason_codes: obligation.reason_codes,
  }));
  const checks: CommandCheckAssessment[] = (settings?.checks ?? []).map((check) => {
    const matches = latest.evidence?.checks?.filter((result) => result.id === check.id) ?? [];
    const result = matches.length === 1 ? matches[0] : undefined;
    return {
      id: check.id, kind: check.kind, required: check.required,
      status: result?.status ?? (matches.length > 1 ? 'UNKNOWN' : 'NOT_RUN'),
      reason_codes: result?.reason_codes ?? [],
    };
  });
  const gate = evaluateGate({
    contract_status: assessment.contract_status === 'VALID' && assessment.completeness.status !== 'COMPLETE' ? 'INCOMPLETE' : assessment.contract_status,
    contract_state: contract.status,
    approval_review_present: Boolean(contract.approval_review),
    completeness: assessment.completeness,
    reason_codes: [...latest.reasonCodes, ...assessment.reason_codes],
    evidence_freshness: latest.freshness,
    obligations,
    checks,
    execution: latest.evidence && { status: latest.evidence.status, reason_codes: latest.evidence.reason_codes },
  });
  gate.scope.limitations.push('shipping_readiness_not_certified');
  if (latest.scope.graph.diagnostics.length) gate.scope.limitations.push('dependency_graph_partial');
  if (!checks.some((check) => check.required)) gate.scope.limitations.push('no_required_command_checks_configured');
  if (checks.length > 0) gate.scope.limitations.push('command_checks_use_exit_status', 'command_check_inputs_are_declared_scope');
  gate.scope.check_ids = checks.map((check) => check.id);
  gate.scope.input_paths = latest.evidence?.input_snapshot?.paths ?? [];
  return {
    ...gate,
    ...(latest.diagnostics.length ? { diagnostics: latest.diagnostics } : {}),
    ...(latest.scope.graph.diagnostics.length ? { dependency_diagnostics: latest.scope.graph.diagnostics } : {}),
    contract_status: assessment.contract_status === 'VALID' && assessment.completeness.status !== 'COMPLETE' ? 'INCOMPLETE' : assessment.contract_status,
    evidence_freshness: latest.freshness,
    assessment_reason_codes: assessment.reason_codes,
    catalog_diagnostics: catalog.diagnostics,
    business_verification: latest.evidence?.business_status ?? latest.evidence?.status ?? 'NOT_RUN',
    check_status: checks.filter((check) => check.required).length === 0 ? 'NOT_RUN'
      : checks.some((check) => check.required && check.status === 'FAIL') ? 'FAIL'
        : checks.every((check) => !check.required || check.status === 'PASS') ? 'PASS' : 'UNKNOWN',
    ...(changedTransitiveFiles.length > 0 ? { changed_transitive_files: changedTransitiveFiles } : {}),
    ...(latest.freshness === 'STALE' && latest.staleReasons?.length ? { stale_reasons: latest.staleReasons } : {}),
    ...(latest.freshness === 'STALE' && latest.changedPaths?.length ? { changed_paths: latest.changedPaths } : {}),
    ...(advisorySignals.length > 0 ? { advisory_signals: advisorySignals } : {}),
    ...(documentDiffs.length > 0 ? { document_diffs: documentDiffs } : {}),
  };
}
