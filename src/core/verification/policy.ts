import type { ContractAssessmentStatus, AssessmentReasonCode } from '../results';
import type { ContractCompleteness, ContractIssue, FeatureContractStatus } from '../contracts/types';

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
  contract_status: ContractAssessmentStatus;
  contract_state: FeatureContractStatus;
  approval_review_present: boolean;
  completeness: ContractCompleteness;
  evidence_freshness: VerificationEvidenceFreshness;
  obligations: ObligationAssessment[];
}

export interface GatePolicyResult {
  gate: 'ALLOW' | 'BLOCK';
  verification: 'PASS' | 'FAIL' | 'UNKNOWN';
  enforcement: 'advisory';
  scope: { invariant_ids: string[]; scope_case_ids: string[] };
  obligations: ObligationAssessment[];
  unresolved: ObligationAssessment[];
  reason_codes: AssessmentReasonCode[];
}

function addCompletenessIssues(issues: ContractIssue[], reasonCodes: Set<AssessmentReasonCode>): void {
  if (issues.length > 0) reasonCodes.add('CONTRACT_INCOMPLETE');
  for (const issue of issues) reasonCodes.add(issue.code);
}

export function evaluateGate(input: GatePolicyInput): GatePolicyResult {
  const reasonCodes = new Set<AssessmentReasonCode>();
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

  const hasBlockingReason = reasonCodes.size > 0;
  const verification = requiredFailureObserved
    ? 'FAIL'
    : hasBlockingReason
      ? 'UNKNOWN'
      : 'PASS';
  const invariantIds = [...new Set(requiredObligations.map((obligation) => obligation.invariant_id))].sort();
  const scopeCaseIds = [...new Set(requiredObligations.map((obligation) => obligation.scope_case_id))].sort();
  const unresolved = input.obligations.filter((obligation) =>
    obligation.required && obligation.status !== 'PASS'
  );

  return {
    gate: verification === 'PASS' ? 'ALLOW' : 'BLOCK',
    verification,
    enforcement: 'advisory',
    scope: { invariant_ids: invariantIds, scope_case_ids: scopeCaseIds },
    obligations: input.obligations,
    unresolved,
    reason_codes: [...reasonCodes].sort(),
  };
}
