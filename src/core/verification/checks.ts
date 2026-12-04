import { relative } from 'node:path';
import type { CommandCheckConfig, CommandCheckEvidence } from './types';
import { executeRunner, redactKnownSecrets, safeCommand } from './process';

export async function runCommandChecks(
  root: string,
  checks: CommandCheckConfig[],
  signal?: AbortSignal,
): Promise<CommandCheckEvidence[]> {
  const results: CommandCheckEvidence[] = [];
  for (const check of checks) {
    const started = new Date().toISOString();
    const environment = { ...(process.env as Record<string, string>), ...check.env };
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
    results.push(result);
  }
  return results;
}
