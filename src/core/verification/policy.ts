import type { ContractAssessmentStatus, AssessmentReasonCode } from '../results';
import type { ContractCompleteness, ContractIssue, FeatureContractStatus } from '../contracts/types';
import type { CommandCheckKind, VerificationStatus } from './types';

export interface CommandCheckAssessment {
  id: string;
  kind: CommandCheckKind;
  required: boolean;
  status: ObligationExecutionStatus;
  reason_codes: AssessmentReasonCode[];
}

export type ObligationExecutionStatus = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_RUN';
export type VerificationEvidenceFreshness = 'CURRENT' | 'NOT_RUN' | 'STALE' | 'INVALID';

export interface ObligationAssessment {
  obligation_id: string;
  invariant_id: string;
  scope_case_id: string;
  required: boolean;
  status: ObligationExecutionStatus;
  reason_codes: AssessmentReasonCode[];
}

export interface GatePolicyInput {
  reason_codes?: AssessmentReasonCode[];
  contract_status: ContractAssessmentStatus;
  contract_state: FeatureContractStatus;
  approval_review_present: boolean;
  completeness: ContractCompleteness;
  evidence_freshness: VerificationEvidenceFreshness;
  obligations: ObligationAssessment[];
  checks?: CommandCheckAssessment[];
  execution?: { status: VerificationStatus; reason_codes: AssessmentReasonCode[] };
  discovery_gaps?: {
    blocking_obligation_ids: string[];
    out_of_scope_reason_codes: AssessmentReasonCode[];
  };
}

export interface GatePolicyResult {
  gate: 'ALLOW' | 'BLOCK';
  verification: 'PASS' | 'FAIL' | 'UNKNOWN';
  enforcement: 'advisory';
  scope: { invariant_ids: string[]; scope_case_ids: string[]; limitations: string[]; check_ids?: string[]; input_paths?: string[] };
  obligations: ObligationAssessment[];
  checks: CommandCheckAssessment[];
  unresolved: ObligationAssessment[];
  reason_codes: AssessmentReasonCode[];
}

function addCompletenessIssues(issues: ContractIssue[], reasonCodes: Set<AssessmentReasonCode>): void {
  if (issues.length > 0) reasonCodes.add('CONTRACT_INCOMPLETE');
  for (const issue of issues) reasonCodes.add(issue.code);
}

export function evaluateGate(input: GatePolicyInput): GatePolicyResult {
  const reasonCodes = new Set<AssessmentReasonCode>(input.reason_codes);
  if (input.contract_status === 'NOT_FOUND') reasonCodes.add('CONTRACT_NOT_FOUND');
  if (input.contract_status === 'INVALID') reasonCodes.add('CONTRACT_INVALID');
  if (input.contract_status === 'INCOMPLETE') reasonCodes.add('CONTRACT_INCOMPLETE');
  if (input.completeness.status !== 'COMPLETE') reasonCodes.add('CONTRACT_INCOMPLETE');
  addCompletenessIssues(input.completeness.issues, reasonCodes);

  if (input.contract_state !== 'approved') reasonCodes.add('CONTRACT_NOT_APPROVED');
  if (!input.approval_review_present) reasonCodes.add('APPROVAL_RECORD_MISSING');
  if (input.evidence_freshness === 'NOT_RUN') reasonCodes.add('EVIDENCE_MISSING');
  if (input.evidence_freshness === 'STALE') reasonCodes.add('EVIDENCE_STALE');
  if (input.evidence_freshness === 'INVALID') reasonCodes.add('EVIDENCE_INVALID');

  const requiredObligations = input.obligations.filter((obligation) => obligation.required);
  if (requiredObligations.length === 0) reasonCodes.add('NO_OBLIGATIONS');

  let requiredFailureObserved = false;
  if (input.execution) {
    for (const reason of input.execution.reason_codes) reasonCodes.add(reason);
    if (input.execution.status === 'FAIL') requiredFailureObserved = true;
    if (input.execution.status === 'UNKNOWN') reasonCodes.add('EXECUTION_UNKNOWN');
  }
  for (const obligation of requiredObligations) {
    for (const reasonCode of obligation.reason_codes) reasonCodes.add(reasonCode);
    if (obligation.status === 'FAIL') {
      requiredFailureObserved = true;
      reasonCodes.add('REQUIRED_VERIFIER_FAILED');
    } else if (obligation.status === 'UNKNOWN') {
      reasonCodes.add('REQUIRED_VERIFIER_UNKNOWN');
    } else if (obligation.status === 'NOT_RUN') {
      reasonCodes.add('REQUIRED_VERIFIER_NOT_RUN');
    }
  }
  for (const check of (input.checks ?? []).filter((check) => check.required)) {
    if (check.status === 'PASS') continue;
    for (const reason of check.reason_codes) reasonCodes.add(reason);
    if (check.status === 'FAIL') {
      requiredFailureObserved = true;
      reasonCodes.add('REQUIRED_CHECK_FAILED');
    } else {
      reasonCodes.add(check.status === 'NOT_RUN' ? 'REQUIRED_CHECK_NOT_RUN' : 'REQUIRED_CHECK_UNKNOWN');
    }
  }
  const blockingDiscoveryIds = new Set(input.discovery_gaps?.blocking_obligation_ids ?? []);
  if (requiredObligations.some((obligation) => blockingDiscoveryIds.has(obligation.obligation_id))) {
    reasonCodes.add('DISCOVERY_INCOMPLETE');
  }

  const hasBlockingReason = reasonCodes.size > 0;
  const verification = requiredFailureObserved
    ? 'FAIL'
    : hasBlockingReason
      ? 'UNKNOWN'
      : 'PASS';
  const invariantIds = [...new Set(requiredObligations.map((obligation) => obligation.invariant_id))].sort();
  const scopeCaseIds = [...new Set(requiredObligations.map((obligation) => obligation.scope_case_id))].sort();
  const unresolved = input.obligations.filter((obligation) => obligation.status !== 'PASS');
  const limitations = [...new Set([
    'advisory_only_external_policy_not_enforced',
    'approval_record_is_local_review_metadata',
    'declared_invariants_only',
    'assertion_semantics_not_assessed_by_engine',
    ...(input.discovery_gaps?.out_of_scope_reason_codes ?? []).map((code) => `out_of_scope:${code}`),
  ])].sort();

  return {
    gate: verification === 'PASS' ? 'ALLOW' : 'BLOCK',
    verification,
    enforcement: 'advisory',
    scope: { invariant_ids: invariantIds, scope_case_ids: scopeCaseIds, limitations },
    obligations: input.obligations,
    checks: input.checks ?? [],
    unresolved,
    reason_codes: [...reasonCodes].sort(),
  };
}
