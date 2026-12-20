import type { RunnerConfig } from './types';

const MAX_OUTPUT_BYTES = 16_384;
const SENSITIVE_ENV_KEY = /(?:secret|token|password|passwd|credential|private.?key|authorization|auth|dsn|database_url)/i;

export function mergeProcessEnv(overrides?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV_KEY.test(name)) env[name] = value;
  }
  if (overrides) Object.assign(env, overrides);
  return env;
}

const COMMON_NON_SECRET_VALUES = new Set(['true', 'false', 'none', 'null', 'undefined', 'default', 'test', 'dev']);
const SECRET_PATTERN_RULES: Array<[RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+@/gi, '$1[REDACTED]@'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
];

export function redactKnownSecrets(value: string, environment: Record<string, string>): string {
  if (!value) return value;
  let redacted = value;
  for (const [name, secret] of Object.entries(environment)) {
    if (
      secret.length >= 6 &&
      !COMMON_NON_SECRET_VALUES.has(secret.toLowerCase()) &&
      SENSITIVE_ENV_KEY.test(name) &&
      redacted.includes(secret)
    ) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
  }
  for (const [pattern, replacement] of SECRET_PATTERN_RULES) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

export function safeCommand(command: string[], environment: Record<string, string>): string[] {
  let redactNext = false;
  return command.map((part) => {
    const output = redactKnownSecrets(part, environment);
    if (redactNext) { redactNext = false; return '[REDACTED]'; }
    if (/^--?(?:.*[-_])?(?:secret|token|password|passwd|credential|auth|api[-_]?key)$/i.test(part)) {
      redactNext = true;
      return part;
    }
    return output.replace(/((?:secret|token|password|passwd|credential|auth|api[-_]?key)[=:])[^\s]+/ig, '$1[REDACTED]');
  });
}

interface BoundedStreamCapture {
  promise: Promise<{ text: string; truncated: boolean }>;
  current(truncated?: boolean): { text: string; truncated: boolean };
  cancel(): Promise<void>;
}

function captureStream(stream: ReadableStream<Uint8Array>, limit: number): BoundedStreamCapture {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let storedBytes = 0;
  let truncated = false;
  const current = (wasTruncated = truncated) => ({
    text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'),
    truncated: wasTruncated,
  });
  const promise = (async () => {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const chunk = next.value;
        const remaining = limit - storedBytes;
        if (remaining > 0) {
          const kept = chunk.subarray(0, remaining);
          chunks.push(kept);
          storedBytes += kept.byteLength;
        }
        if (chunk.byteLength > remaining) truncated = true;
      }
    } finally {
      reader.releaseLock();
    }
    return current();
  })();
  return { promise, current, cancel: async () => { try { await reader.cancel(); } catch { /* Stream may already be closed. */ } } };
}

async function finishStreamCapture(capture: BoundedStreamCapture): Promise<{ text: string; truncated: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = Symbol('stream-drain-timeout');
    const result = await Promise.race([
      capture.promise.catch(() => capture.current(true)),
      new Promise<typeof timedOut>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(timedOut), 250);
      }),
    ]);
    if (result === timedOut) {
      await capture.cancel();
      return capture.current(true);
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type RunnerTerminationReason = 'timeout' | 'cancelled';

export interface RunnerProcessResult {
  exit_code: number;
  signal_code: string | null;
  termination_reason: RunnerTerminationReason | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

export interface SpawnBoundedOptions {
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  redactSecrets?: boolean;
}

export async function spawnBoundedProcess(options: SpawnBoundedOptions): Promise<RunnerProcessResult> {
  if (options.signal?.aborted) {
    return {
      exit_code: 0,
      signal_code: null,
      termination_reason: 'cancelled',
      stdout: '',
      stderr: '',
      stdout_truncated: false,
      stderr_truncated: false,
    };
  }

  const controller = new AbortController();
  const environment = mergeProcessEnv(options.env);
  const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? 5_000;

  const child = Bun.spawn({
    cmd: options.command,
    cwd: options.cwd,
    env: environment,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    signal: controller.signal,
    killSignal: 'SIGTERM',
  });
  const stdoutCapture = captureStream(child.stdout, maxBytes);
  const stderrCapture = captureStream(child.stderr, maxBytes);
  let terminationReason: RunnerTerminationReason | null = null;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const requestTermination = (reason: RunnerTerminationReason): void => {
    if (settled || child.exitCode !== null || terminationReason) return;
    terminationReason = reason;
    controller.abort();
    forceKillTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process may already have exited.
      }
    }, killGraceMs);
  };
  const onCancellation = (): void => requestTermination('cancelled');
  options.signal?.addEventListener('abort', onCancellation, { once: true });
  if (options.signal?.aborted) onCancellation();
  const timeoutTimer = setTimeout(() => requestTermination('timeout'), options.timeoutMs);

  try {
    const exitCode = await child.exited;
    settled = true;
    const [stdout, stderr] = await Promise.all([finishStreamCapture(stdoutCapture), finishStreamCapture(stderrCapture)]);
    const formatOutput = options.redactSecrets === false
      ? (text: string) => text
      : (text: string) => redactKnownSecrets(text, environment);
    return {
      exit_code: exitCode,
      signal_code: child.signalCode,
      termination_reason: terminationReason,
      stdout: formatOutput(stdout.text),
      stderr: formatOutput(stderr.text),
      stdout_truncated: stdout.truncated,
      stderr_truncated: stderr.truncated,
    };
  } finally {
    settled = true;
    clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    options.signal?.removeEventListener('abort', onCancellation);
  }
}

export async function executeRunner(
  runner: RunnerConfig,
  command: string[],
  cancellationSignal?: AbortSignal,
): Promise<RunnerProcessResult> {
  return spawnBoundedProcess({
    command,
    cwd: runner.cwd,
    env: runner.env,
    timeoutMs: runner.timeout_ms,
    killGraceMs: 5_000,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: cancellationSignal,
    redactSecrets: true,
  });
}
