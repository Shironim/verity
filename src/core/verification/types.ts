import type { AssessmentFailure, AssessmentReasonCode } from '../results';
import type { DocumentKind } from '../contracts/diff';
import type { ExecutionContext } from './context';
import type { DependencyDiagnostic } from '../storage/dependency-graph';

export type VerificationStatus = 'PASS' | 'FAIL' | 'UNKNOWN';
export type EvidenceFreshness = 'CURRENT' | 'STALE' | 'NOT_RUN' | 'INVALID';
export interface VerificationDiagnostic {
  code: 'INDEX_UNAVAILABLE' | 'INDEX_SYNC_FAILED' | 'AUDIT_INCOMPLETE';
  message: string;
}
export type JUnitCaseStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

export interface JUnitCaseResult {
  id: string;
  status: JUnitCaseStatus;
  message?: string;
}

export interface RequiredTestResult {
  id: string;
  status: JUnitCaseStatus | 'MISSING' | 'AMBIGUOUS';
  mappings: Array<{
    verifier_id: string;
    scenario_id: string;
    invariant_id: string;
    scope_case_id: string;
  }>;
}

export interface JUnitSuiteError {
  suite: string;
  message: string;
}

export interface VerificationInputSnapshot {
  complete: boolean;
  paths: string[];
  before_sha256: Record<string, string>;
  after_sha256: Record<string, string>;
  changed_paths: string[];
  unavailable_paths: string[];
}

export interface VerificationContractSnapshot {
  feature_id: string;
  revision: string | number;
  sha256: string | null;
  verifications: Array<{
    verifier_id: string;
    kind: string;
    required: boolean;
    scenario_id: string;
    invariant_id: string;
    scope_case_id: string;
    test_case_ids: string[];
  }>;
  oracles: Array<{
    scenario_id: string;
    reference?: string;
    expected_result_source?: string;
  }>;
}

export interface MdDocumentZoneSnapshot {
  kind: DocumentKind;
  raw_sha256: string;
  normative_sha256: string;
  context_sha256: string;
}

export interface VerificationRunEvidence {
  evidence_schema?: 'verity.run.v2';
  execution_context?: ExecutionContext;
  execution_id: string;
  feature_id?: string;
  contract_revision?: string | number;
  contract_path: string;
  started_at: string;
  completed_at: string;
  status: VerificationStatus;
  business_status?: VerificationStatus;
  reason_codes: AssessmentReasonCode[];
  failure?: AssessmentFailure;
  evidence_persisted: boolean;
  persistence_error?: { message: string; path: string };
  contract_snapshot?: VerificationContractSnapshot;
  input_snapshot?: VerificationInputSnapshot;
  md_snapshots?: Record<string, MdDocumentZoneSnapshot>;
  dependency_diagnostics?: DependencyDiagnostic[];
  dependency_files?: Array<{ path: string; imported_by?: string; hop: number }>;
  diagnostics?: VerificationDiagnostic[];
  bun_version: string;
  verity_version: string;
  runner_version: string | null;
  runner_config_sha256?: string;
  runner_command?: string[];
  runner_exit_code?: number;
  runner_timed_out?: boolean;
  runner_cancelled?: boolean;
  runner_signal?: string;
  runner_cwd?: string;
  runner_environment_keys?: string[];
  runner_version_source: 'config_declared' | 'not_captured';
  runner_stdout?: string;
  runner_stderr?: string;
  runner_stdout_truncated?: boolean;
  runner_stderr_truncated?: boolean;
  junit_report_path?: string;
  junit_cases: JUnitCaseResult[];
  junit_suite_errors: JUnitSuiteError[];
  required_tests: RequiredTestResult[];
  checks?: CommandCheckEvidence[];
  evidence_path: string;
}

export type CommandCheckKind = 'syntax' | 'typecheck' | 'build' | 'integration' | 'security' | 'custom';

export interface CommandCheckConfig extends RunnerConfig {
  id: string;
  kind: CommandCheckKind;
  required: boolean;
  inputs: string[];
}

export interface VerificationConfig {
  runner: RunnerConfig;
  checks: CommandCheckConfig[];
}

export interface CommandCheckEvidence {
  id: string;
  kind: CommandCheckKind;
  required: boolean;
  status: VerificationStatus | 'NOT_RUN';
  reason_codes: AssessmentReasonCode[];
  command: string[];
  cwd: string;
  inputs: string[];
  environment_keys: string[];
  version: string | null;
  version_source: 'config_declared' | 'not_captured';
  started_at: string;
  completed_at: string;
  exit_code?: number;
  signal?: string;
  stdout?: string;
  stderr?: string;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  failure?: AssessmentFailure;
}

export interface RunnerConfig {
  command: string[];
  timeout_ms: number;
  cwd: string;
  env: Record<string, string>;
  config_sha256: string;
  version?: string;
  inputs?: string[];
}
