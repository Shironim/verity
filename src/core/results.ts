/** Stable reason codes shared by contract, discovery, execution, and gate reports. */
export type AssessmentReasonCode =
  | 'DECLARATION_MISSING'
  | 'DUPLICATE_ID'
  | 'NO_INVARIANTS'
  | 'INVARIANT_WITHOUT_REQUIREMENT'
  | 'REQUIREMENT_WITHOUT_INVARIANT'
  | 'REQUIREMENT_NOT_APPLICABLE'
  | 'REQUIREMENT_DISPOSITION_CONFLICT'
  | 'UNKNOWN_REQUIREMENT'
  | 'SCENARIO_MISSING'
  | 'VERIFIER_MISSING'
  | 'UNKNOWN_INVARIANT'
  | 'TEST_CASE_MAPPING_MISSING'
  | 'OPEN_BLOCKING_QUESTION'
  | 'SCENARIO_COVERS_NOTHING'
  | 'VERIFICATION_COVERS_NOTHING'
  | 'SCOPE_CASE_MISSING'
  | 'UNKNOWN_SCOPE_CASE'
  | 'SCENARIO_COVERAGE_MISSING'
  | 'SCENARIO_ORACLE_MISSING'
  | 'SCENARIO_ORACLE_REFERENCE_MISSING'
  | 'SCENARIO_EXPECTED_RESULT_SOURCE_MISSING'
  | 'SCENARIO_VERIFIER_MISSING'
  | 'VERIFICATION_SCENARIO_MISSING'
  | 'APPROVAL_RECORD_MISSING'
  | 'DUPLICATE_FEATURE_ID'
  | 'DUPLICATE_DOMAIN_ID'
  | 'DOMAIN_ROOT_MISSING'
  | 'DOMAIN_INVALID'
  | 'DOMAIN_NOT_FOUND'
  | 'FEATURE_NOT_IN_DOMAIN'
  | 'SHARED_RULE_NOT_FOUND'
  | 'DUPLICATE_DOMAIN_REFERENCE'
  | 'REFERENCE_FILE_NOT_FOUND'
  | 'REFERENCE_PATH_OUTSIDE_ROOT'
  | 'REFERENCE_NOT_FILE'
  | 'ROOT_MISSING'
  | 'ROOT_OUTSIDE_WORKSPACE'
  | 'FILE_OUTSIDE_ROOT'
  | 'SYMLINK_EXCLUDED'
  | 'CONFIG_INVALID'
  | 'CONTRACT_NOT_FOUND'
  | 'CONTRACT_REVISION_MISMATCH'
  | 'CONTRACT_INVALID'
  | 'CONTRACT_READ_FAILED'
  | 'CONTRACT_INCOMPLETE'
  | 'DISCOVERY_INCOMPLETE'
  | 'DISCOVERY_UNSUPPORTED'
  | 'VERIFIER_UNSUPPORTED'
  | 'VERIFIER_NOT_RUN'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_STALE'
  | 'TRANSITIVE_DEPENDENCY_CHANGED'
  | 'WEAK_TEST_ORACLE_SUSPECTED'
  | 'PROSE_CONTEXT_CHANGED'
  | 'SECTION_NOTES_OUTSIDE_TABLE'
  | 'EVIDENCE_INVALID'
  | 'EXECUTION_UNKNOWN'
  | 'REQUIRED_TEST_FAILED'
  | 'REQUIRED_TEST_NOT_FOUND'
  | 'REQUIRED_TEST_AMBIGUOUS'
  | 'REQUIRED_TEST_SKIPPED'
  | 'REQUIRED_VERIFIER_FAILED'
  | 'REQUIRED_VERIFIER_UNKNOWN'
  | 'REQUIRED_VERIFIER_NOT_RUN'
  | 'CONTRACT_NOT_APPROVED'
  | 'RUNNER_CONFIG_MISSING'
  | 'RUNNER_CONFIG_INVALID'
  | 'RUNNER_START_FAILED'
  | 'RUNNER_TIMED_OUT'
  | 'RUNNER_CANCELLED'
  | 'RUNNER_NONZERO_EXIT'
  | 'RUNNER_SIGNALLED'
  | 'JUNIT_REPORT_MISSING'
  | 'JUNIT_REPORT_INVALID'
  | 'JUNIT_SUITE_ERROR'
  | 'INPUT_CHANGED_DURING_RUN'
  | 'EVIDENCE_WRITE_FAILED'
  | 'APPROVAL_UNRESOLVED'
  | 'REQUIRED_CHECK_FAILED'
  | 'REQUIRED_CHECK_UNKNOWN'
  | 'REQUIRED_CHECK_NOT_RUN'
  | 'CHECK_NONZERO_EXIT'
  | 'CHECK_START_FAILED'
  | 'CHECK_TIMED_OUT'
  | 'CHECK_CANCELLED'
  | 'CHECK_SIGNALLED'
  | 'NO_OBLIGATIONS';

export type ContractAssessmentStatus = 'VALID' | 'INVALID' | 'INCOMPLETE' | 'NOT_FOUND';
export type DiscoveryAssessmentStatus = 'COMPLETE' | 'INCOMPLETE' | 'UNSUPPORTED' | 'NOT_RUN';
export type ExecutionAssessmentStatus = 'NOT_RUN' | 'PASS' | 'FAIL' | 'UNKNOWN';
export type GateAssessmentStatus = 'NOT_EVALUATED' | 'ALLOW' | 'BLOCK';

/** Operational failures are distinct from a valid assessment that found a domain violation. */
export type AssessmentFailureKind = 'INPUT' | 'IO' | 'INFRASTRUCTURE';

export interface AssessmentFailure {
  kind: AssessmentFailureKind;
  message: string;
  path?: string;
}

export interface AssessmentEntityResult<Status extends string> {
  entity_id?: string;
  path?: string;
  status: Status;
  reason_codes: AssessmentReasonCode[];
  message?: string;
  failure?: AssessmentFailure;
}

export type ContractEntityResult = AssessmentEntityResult<ContractAssessmentStatus>;
export type DiscoveryEntityResult = AssessmentEntityResult<DiscoveryAssessmentStatus>;
export type ExecutionEntityResult = AssessmentEntityResult<ExecutionAssessmentStatus>;
export type GateEntityResult = AssessmentEntityResult<'ALLOW' | 'BLOCK'>;

export type GateAssessment =
  | { status: 'NOT_EVALUATED'; details: [] }
  | { status: 'ALLOW'; details: AssessmentEntityResult<'ALLOW'>[] }
  | { status: 'BLOCK'; details: AssessmentEntityResult<'BLOCK'>[] };

/** Keeps evidence dimensions independent; an unevaluated gate cannot be mistaken for ALLOW. */
export interface VerificationAssessmentResult {
  contract: { status: ContractAssessmentStatus; details: ContractEntityResult[] };
  discovery: { status: DiscoveryAssessmentStatus; details: DiscoveryEntityResult[] };
  execution: { status: ExecutionAssessmentStatus; details: ExecutionEntityResult[] };
  gate: GateAssessment;
  reason_codes: AssessmentReasonCode[];
}
