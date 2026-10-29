import type { AssessmentFailure, AssessmentReasonCode } from '../results';

export type VerificationStatus = 'PASS' | 'FAIL' | 'UNKNOWN';
export type JUnitCaseStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

export interface JUnitCaseResult {
  id: string;
  status: JUnitCaseStatus;
  message?: string;
}

export interface RequiredTestResult {
  id: string;
  status: JUnitCaseStatus | 'MISSING' | 'AMBIGUOUS';
}

export interface VerificationRunEvidence {
  execution_id: string;
  feature_id?: string;
  contract_revision?: string | number;
  contract_path: string;
  started_at: string;
  completed_at: string;
  status: VerificationStatus;
  reason_codes: AssessmentReasonCode[];
  failure?: AssessmentFailure;
  runner_command?: string[];
  runner_exit_code?: number;
  runner_timed_out?: boolean;
  runner_cancelled?: boolean;
  runner_signal?: string;
  runner_cwd?: string;
  runner_environment_keys?: string[];
  junit_report_path?: string;
  junit_cases: JUnitCaseResult[];
  required_tests: RequiredTestResult[];
  evidence_path: string;
}

export interface RunnerConfig {
  command: string[];
  timeout_ms: number;
  cwd: string;
  env: Record<string, string>;
}
