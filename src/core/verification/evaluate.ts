import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ContractReadError, readContractCatalog, readFeatureContract } from '../contracts';
import { assessObligations } from '../contracts/completeness';
import type { FeatureContract, ObligationTestEvidence } from '../contracts/types';
import type { AssessmentReasonCode } from '../results';
import { evaluateGate } from './policy';
import { domainInputPaths } from './inputs';
import type { GatePolicyResult, ObligationAssessment } from './policy';
import type { VerificationRunEvidence } from './types';
import type { VerificationConfig, VerificationStatus } from './types';
import type { ContractCatalogDiagnostic } from '../contracts/catalog';
import type { CommandCheckAssessment } from './policy';
import { readVerificationConfig } from './config';
import { commandCheckInputPaths } from './checks';

const MAX_EVIDENCE_BYTES = 10_000_000;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function checkedContractPath(root: string, filePath: string): Promise<string> {
  const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  if (!inside(root, candidate) || candidate === root) throw new Error('Feature contract path must stay inside the project root.');
  const pathParts = relative(root, candidate).split(sep).filter(Boolean);
  let cursor = root;
  for (let index = 0; index < pathParts.length; index += 1) {
    cursor = resolve(cursor, pathParts[index]);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) throw new Error('Feature contract path must not contain a symlink.');
    if (index === pathParts.length - 1 && !info.isFile()) throw new Error('Feature contract must be a regular file.');
    if (index < pathParts.length - 1 && !info.isDirectory()) throw new Error('Feature contract parent path must be a directory.');
  }
  const actual = await realpath(candidate);
  if (!inside(root, actual)) throw new Error('Feature contract path resolves outside the project root.');
  return actual;
}

async function latestEvidence(root: string, featureId: string, contractRevision: string | number, contractPath: string, requiredInputPaths: string[]): Promise<{
  evidence?: VerificationRunEvidence;
  freshness: 'CURRENT' | 'NOT_RUN' | 'STALE' | 'INVALID';
  reasonCodes: AssessmentReasonCode[];
}> {
  const directory = resolve(root, '.verity/runs');
  let entries;
  try {
    const stateDirectory = resolve(root, '.verity');
    const stateInfo = await lstat(stateDirectory);
    if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { freshness: 'NOT_RUN', reasonCodes: ['EVIDENCE_MISSING'] };
    return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
  }

  const candidates = [] as Array<{ path: string; mtime: number }>;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) continue;
    const path = resolve(directory, entry.name);
    try { candidates.push({ path, mtime: (await lstat(path)).mtimeMs }); } catch { /* concurrent removal */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  for (const candidate of candidates) {
    try {
      const info = await lstat(candidate.path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_EVIDENCE_BYTES) continue;
      const parsed = JSON.parse(await readFile(candidate.path, 'utf8')) as VerificationRunEvidence;
      if (parsed.feature_id !== featureId) continue;
      if (!['PASS', 'FAIL', 'UNKNOWN'].includes(parsed.status) ||
          parsed.business_status !== undefined && !['PASS', 'FAIL', 'UNKNOWN'].includes(parsed.business_status) ||
          !Array.isArray(parsed.reason_codes) || parsed.reason_codes.some((reason) => typeof reason !== 'string')) {
        return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
      }
      if (!Array.isArray(parsed.required_tests) || parsed.required_tests.some((test) => !test || typeof test.id !== 'string' ||
          !['PASSED', 'FAILED', 'SKIPPED', 'MISSING', 'AMBIGUOUS'].includes(test.status)) ||
          parsed.checks !== undefined && (!Array.isArray(parsed.checks) || parsed.checks.length > 16 || parsed.checks.some((check) =>
            !check || typeof check.id !== 'string' || !['PASS', 'FAIL', 'UNKNOWN', 'NOT_RUN'].includes(check.status) ||
            !Array.isArray(check.reason_codes) || check.reason_codes.some((reason) => typeof reason !== 'string')))) {
        return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
      }
      if (!parsed.evidence_persisted || !parsed.input_snapshot) return { evidence: parsed, freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
      if (resolve(parsed.contract_path) !== contractPath) continue;
      if (parsed.contract_revision !== contractRevision) return { evidence: parsed, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'] };
      const snapshot = parsed.input_snapshot;
      if (!snapshot.complete || snapshot.changed_paths.length > 0) return { evidence: parsed, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'] };
      // Older or relocated domain records must not silently escape freshness checks.
      if (requiredInputPaths.some((path) => !snapshot.paths.includes(path))) {
        return { evidence: parsed, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'] };
      }
      for (const path of snapshot.paths) {
        const absolute = resolve(root, path);
        if (!inside(root, absolute)) return { evidence: parsed, freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
        await checkedContractPath(root, absolute);
        const fileInfo = await lstat(absolute);
        if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > 5_000_000) return { evidence: parsed, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'] };
        const hash = createHash('sha256').update(await readFile(absolute)).digest('hex');
        if (snapshot.after_sha256[path] !== hash) return { evidence: parsed, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'] };
      }
      return { evidence: parsed, freshness: 'CURRENT', reasonCodes: [] };
    } catch {
      return { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
    }
  }
  return { freshness: 'NOT_RUN', reasonCodes: ['EVIDENCE_MISSING'] };
}

export interface ContractGateReport extends GatePolicyResult {
  contract_status: 'VALID' | 'INVALID' | 'INCOMPLETE' | 'NOT_FOUND';
  evidence_freshness: 'CURRENT' | 'NOT_RUN' | 'STALE' | 'INVALID';
  assessment_reason_codes: AssessmentReasonCode[];
  /** Catalog-wide diagnostics are context; only contract-associated issues block this gate. */
  catalog_diagnostics: ContractCatalogDiagnostic[];
  business_verification?: VerificationStatus | 'NOT_RUN';
  check_status?: VerificationStatus | 'NOT_RUN';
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
  let settings: VerificationConfig | undefined;
  const configReasons: AssessmentReasonCode[] = [];
  try { settings = await readVerificationConfig(root); }
  catch (error) { configReasons.push((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'RUNNER_CONFIG_MISSING' : 'RUNNER_CONFIG_INVALID'); }
  const latest = await latestEvidence(root, contract.feature_id, contract.revision, contractPath, [
    relative(root, contractPath).split(sep).join('/'),
    '.verity/config.json',
    ...contract.implementation.key_files,
    ...contract.implementation.test_files,
    ...domainInputPaths(contract, catalog),
    ...await commandCheckInputPaths(root, settings?.checks ?? []),
  ]);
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
    evidence_freshness: latest.freshness,
    obligations,
    checks,
    execution: latest.evidence && { status: latest.evidence.status, reason_codes: latest.evidence.reason_codes },
  });
  gate.reason_codes = [...new Set([...gate.reason_codes, ...latest.reasonCodes, ...assessment.reason_codes, ...configReasons])].sort();
  gate.scope.limitations.push('shipping_readiness_not_certified');
  if (!checks.some((check) => check.required)) gate.scope.limitations.push('no_required_command_checks_configured');
  if (checks.length > 0) gate.scope.limitations.push('command_checks_use_exit_status', 'command_check_inputs_are_declared_scope');
  gate.scope.check_ids = checks.map((check) => check.id);
  gate.scope.input_paths = latest.evidence?.input_snapshot?.paths ?? [];
  if (gate.reason_codes.length > 0 && gate.verification === 'PASS') {
    gate.verification = 'UNKNOWN';
    gate.gate = 'BLOCK';
  }
  return {
    ...gate,
    contract_status: assessment.contract_status === 'VALID' && assessment.completeness.status !== 'COMPLETE' ? 'INCOMPLETE' : assessment.contract_status,
    evidence_freshness: latest.freshness,
    assessment_reason_codes: assessment.reason_codes,
    catalog_diagnostics: catalog.diagnostics,
    business_verification: latest.evidence?.business_status ?? latest.evidence?.status ?? 'NOT_RUN',
    check_status: checks.filter((check) => check.required).length === 0 ? 'NOT_RUN'
      : checks.some((check) => check.required && check.status === 'FAIL') ? 'FAIL'
        : checks.every((check) => !check.required || check.status === 'PASS') ? 'PASS' : 'UNKNOWN',
  };
}
