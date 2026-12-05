import { relative } from 'node:path';
import type { DriftFinding, LayerResult } from '../adapters/types';
import type { CommandCheckConfig, CommandCheckEvidence, VerificationConfig } from './types';
import { executeRunner, mergeProcessEnv, redactKnownSecrets, safeCommand } from './process';

const CHECK_CONCURRENCY = 4;

async function runSingleCheck(
  root: string,
  check: CommandCheckConfig,
  signal?: AbortSignal,
): Promise<CommandCheckEvidence> {
  const started = new Date().toISOString();
  const environment = mergeProcessEnv(check.env);
  const result: CommandCheckEvidence = {
    id: check.id,
    kind: check.kind,
    required: check.required,
    status: 'NOT_RUN',
    reason_codes: [],
    command: safeCommand(check.command, environment),
    cwd: relative(root, check.cwd) || '.',
    inputs: check.inputs,
    environment_keys: Object.keys(environment).sort(),
    version: check.version ?? null,
    version_source: check.version ? 'config_declared' : 'not_captured',
    started_at: started,
    completed_at: started,
  };
  if (signal?.aborted) {
    result.reason_codes.push('CHECK_CANCELLED');
  } else {
    try {
      const proc = await executeRunner(check, check.command, signal);
      result.exit_code = proc.exit_code;
      result.signal = proc.signal_code ?? undefined;
      result.stdout = proc.stdout;
      result.stderr = proc.stderr;
      result.stdout_truncated = proc.stdout_truncated;
      result.stderr_truncated = proc.stderr_truncated;
      if (proc.termination_reason || proc.signal_code) {
        result.status = 'UNKNOWN';
        result.reason_codes.push(
          proc.termination_reason === 'timeout'
            ? 'CHECK_TIMED_OUT'
            : proc.termination_reason === 'cancelled'
              ? 'CHECK_CANCELLED'
              : 'CHECK_SIGNALLED',
        );
      } else {
        result.status = proc.exit_code === 0 ? 'PASS' : 'FAIL';
        if (proc.exit_code !== 0) result.reason_codes.push('CHECK_NONZERO_EXIT');
      }
    } catch (error) {
      result.status = 'UNKNOWN';
      result.reason_codes.push('CHECK_START_FAILED');
      result.failure = {
        kind: 'INFRASTRUCTURE',
        message: redactKnownSecrets(
          error instanceof Error ? error.message : 'Check could not start.',
          environment,
        ).slice(0, 1_000),
      };
    }
  }
  result.completed_at = new Date().toISOString();
  return result;
}

export async function runCommandChecks(
  root: string,
  checks: CommandCheckConfig[],
  signal?: AbortSignal,
): Promise<CommandCheckEvidence[]> {
  const results: CommandCheckEvidence[] = [];
  for (let i = 0; i < checks.length; i += CHECK_CONCURRENCY) {
    const batch = checks.slice(i, i + CHECK_CONCURRENCY);
    const batchResults = await Promise.all(batch.map((check) => runSingleCheck(root, check, signal)));
    results.push(...batchResults);
  }
  return results;
}

export async function runChecksLayer(
  workspaceRoot: string,
  config: VerificationConfig,
  signal?: AbortSignal,
): Promise<LayerResult> {
  if (config.checks.length === 0) {
    return {
      engine: 'checks',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations: ['no_command_checks_configured'],
    };
  }
  const started = Date.now();
  const checkResults = await runCommandChecks(workspaceRoot, config.checks, signal);
  const findings: DriftFinding[] = [];
  let anyFail = false;
  let anyUnknown = false;

  for (const chk of checkResults) {
    if (chk.status === 'FAIL') {
      if (chk.required) anyFail = true;
      findings.push({
        id: `checks:fail:${chk.id}`,
        engine: 'checks',
        severity: chk.required ? 'blocking' : 'warning',
        code: 'REQUIRED_CHECK_FAILED',
        title: `Command check '${chk.id}' (${chk.kind}) failed with exit code ${chk.exit_code ?? '?'}`,
        detail: (chk.stderr || chk.stdout || 'Check exited non-zero.').slice(0, 800),
      });
    } else if (chk.status !== 'PASS') {
      if (chk.required) anyUnknown = true;
      findings.push({
        id: `checks:unknown:${chk.id}`,
        engine: 'checks',
        severity: 'warning',
        code: 'REQUIRED_CHECK_UNKNOWN',
        title: `Command check '${chk.id}' did not complete (${chk.status})`,
        detail: chk.failure?.message || chk.reason_codes.join(', '),
      });
    }
  }

  return {
    engine: 'checks',
    status: anyFail ? 'FAIL' : anyUnknown ? 'UNKNOWN' : 'PASS',
    duration_ms: Date.now() - started,
    findings,
    limitations: ['command_checks_use_process_exit_status'],
    metadata: { checks: checkResults.map((c) => ({ id: c.id, status: c.status, required: c.required })) },
  };
}
