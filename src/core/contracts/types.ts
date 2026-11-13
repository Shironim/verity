import type { VerificationDiagnostic } from '../verification/types';
import type { AssessmentReasonCode } from '../results';
import type { ContractDocumentDiff } from './diff';

export type FeatureContractStatus = 'draft' | 'approved';

export interface FeatureRequirement {
  id: string;
  statement: string;
  source: string;
  non_applicability?: {
    id: string;
    reason: string;
    source: string;
  };
}

export interface FeatureScopeCase {
  id: string;
  description: string;
}

export interface FeatureScopeExclusion {
  id: string;
  statement: string;
  source: string;
}

export interface FeatureScenarioOracle {
  reference?: string;
  expected_result_source?: string;
}

export interface FeatureInvariant {
  id: string;
  statement: string;
  applies_when: string;
  requirement_ids: string[];
  scope_cases: FeatureScopeCase[];
}

export type FeatureScenarioKind = 'happy' | 'unhappy' | 'edge';

export interface FeatureScenario {
  id: string;
  kind?: FeatureScenarioKind;
  coverage: Array<{ invariant_id: string; scope_case_ids: string[] }>;
  oracle?: FeatureScenarioOracle;
  given: string;
  when: string;
  then: string;
}

export type VerificationKind = 'junit' | 'contract' | 'mutation' | 'formal' | 'manual';

export interface FeatureVerification {
  id: string;
  covers_scenarios: string[];
  kind: VerificationKind;
  test_case_ids: string[];
  required: boolean;
}

export interface FeatureContract {
  contract_schema: 'verity.feature.v2';
  feature_id: string;
  domain: string;
  owner: string;
  status: FeatureContractStatus;
  approval_review?: { reviewer: string; reviewed_at: string; reference: string };
  revision: string | number;
  purpose: string;
  scope: {
    includes: string[];
    excludes: FeatureScopeExclusion[];
  };
  requirements: FeatureRequirement[];
  invariants: FeatureInvariant[];
  preconditions: string[];
  postconditions: string[];
  failure_effects: string[];
  scenarios: FeatureScenario[];
  integrations: {
    entry_points: string[];
    dependencies: string[];
    shared_rules: string[];
  };
  implementation: {
    key_files: string[];
    test_files: string[];
  };
  verifications: FeatureVerification[];
  open_questions: Array<{
    id: string;
    question: string;
    blocks_verification: boolean;
  }>;
}

export interface ContractIssue {
  code: AssessmentReasonCode;
  message: string;
  entity_id?: string;
}

export interface ContractCompleteness {
  status: 'COMPLETE' | 'INCOMPLETE';
  issues: ContractIssue[];
}

export type ContractObligationStatus = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_RUN';
export type ObligationState =
  | 'PASS'
  | 'FAIL'
  | 'SKIPPED'
  | 'SCENARIO_MISSING'
  | 'ORACLE_MISSING'
  | 'VERIFIER_MISSING'
  | 'TEST_RESULT_MISSING'
  | 'NOT_RUN'
  | 'UNKNOWN';

export interface ObligationVerifierAssessment {
  scenario_id: string;
  verifier_id: string;
  kind: VerificationKind;
  required: boolean;
  test_case_ids: string[];
  status: ContractObligationStatus;
  reason_codes: AssessmentReasonCode[];
}

export interface ScopeObligationAssessment {
  obligation_id: string;
  requirement_ids: string[];
  invariant_id: string;
  scope_case_id: string;
  scenario_ids: string[];
  verifiers: ObligationVerifierAssessment[];
  required: true;
  status: ContractObligationStatus;
  state: ObligationState;
  reason_codes: AssessmentReasonCode[];
}

export interface RequirementObligationAssessment {
  requirement_id: string;
  invariant_ids: string[];
  obligation_ids: string[];
  status: ContractObligationStatus | 'NOT_APPLICABLE';
  reason_codes: AssessmentReasonCode[];
  non_applicability?: FeatureRequirement['non_applicability'];
}

export interface ObligationTestEvidence {
  feature_id?: string;
  contract_revision?: string | number;
  required_tests: Array<{
    id: string;
    status: 'PASSED' | 'FAILED' | 'SKIPPED' | 'MISSING' | 'AMBIGUOUS';
  }>;
}

export interface ObligationAssessmentReport {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  contract_status: 'VALID' | 'INVALID' | 'NOT_FOUND';
  completeness: ContractCompleteness;
  requirements: RequirementObligationAssessment[];
  obligations: ScopeObligationAssessment[];
  issues: ContractIssue[];
  reason_codes: AssessmentReasonCode[];
}

export interface FeatureContractCheck {
  diagnostics?: VerificationDiagnostic[];
  file_path: string;
  contract: FeatureContract;
  completeness: ContractCompleteness;
  verification_status: 'NOT_RUN';
  warnings?: ContractIssue[];
  document_diffs?: ContractDocumentDiff[];
}

export interface DomainTerm {
  id: string;
  definition: string;
}

export interface DomainSharedRule {
  id: string;
  statement: string;
  source: string;
}

export interface DomainRecord {
  domain_schema: 'verity.domain.v1';
  domain_id: string;
  owner: string;
  terms: DomainTerm[];
  features: string[];
  shared_rules: DomainSharedRule[];
}
