import type { AssessmentFailure, AssessmentReasonCode } from './results';

export type VerificationStatus = 'PASS' | 'FAIL' | 'UNKNOWN';
export type JUnitCaseStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

export interface JUnitCaseResult {
  id: string;
  status: JUnitCaseStatus;
  message?: string;
}

export interface JUnitSuiteError {
  suite: string;
  message: string;
}

export type VerificationTier = 'fast' | 'full';
export type CommandCheckKind = 'syntax' | 'lint' | 'typecheck' | 'test' | 'build' | 'integration' | 'security' | 'custom';

export interface RunnerConfig {
  command: string[];
  timeout_ms: number;
  cwd: string;
  env: Record<string, string>;
  config_sha256: string;
  version?: string;
  inputs?: string[];
}

export interface CommandCheckConfig extends RunnerConfig {
  id: string;
  kind: CommandCheckKind;
  required: boolean;
  inputs: string[];
  tier?: VerificationTier;
}

export interface EnginePreferenceConfig {
  enabled?: boolean;
  command?: string[];
  timeout_ms?: number;
}

export interface OpenApiEngineConfig extends EnginePreferenceConfig {
  service_origins?: string[];
}

export type IntegrityRuleSeverity = 'off' | 'warning' | 'blocking';

export interface IntegrityConfig {
  enabled?: boolean;
  strict?: boolean;
  ignore_paths?: string[];
  require_test_delta?: boolean;
  flag_console_log?: boolean;
  rules?: Partial<Record<AssessmentReasonCode, IntegrityRuleSeverity>>;
}

export interface VerificationConfig {
  runner?: RunnerConfig;
  checks: CommandCheckConfig[];
  check_concurrency?: number;
  integrity?: IntegrityConfig;
  engines?: {
    septum?: EnginePreferenceConfig;
    strata?: EnginePreferenceConfig;
    openapi?: OpenApiEngineConfig;
    spector?: { enabled?: boolean; required_for_ui?: boolean; base_url?: string };
  };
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
  queue_wait_ms?: number;
  cached?: boolean;
  cache_key?: string;
  cached_from_at?: string;
  failure?: AssessmentFailure;
}
