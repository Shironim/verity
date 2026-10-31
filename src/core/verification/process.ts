import type { RunnerConfig } from './types';

const MAX_OUTPUT_BYTES = 16_384;
const SENSITIVE_ENV_KEY = /(?:secret|token|password|passwd|credential|private.?key|authorization|auth|dsn|database_url)/i;

export function redactKnownSecrets(value: string, environment: Record<string, string>): string {
  let redacted = value;
  for (const [name, secret] of Object.entries(environment)) {
    if (SENSITIVE_ENV_KEY.test(name) && secret.length >= 4) redacted = redacted.split(secret).join('[REDACTED]');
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

interface RunnerProcessResult {
  exit_code: number;
  signal_code: string | null;
  termination_reason: RunnerTerminationReason | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

export async function executeRunner(
  runner: RunnerConfig,
  command: string[],
  cancellationSignal?: AbortSignal,
): Promise<RunnerProcessResult> {
  if (cancellationSignal?.aborted) {
    return { exit_code: 0, signal_code: null, termination_reason: 'cancelled', stdout: '', stderr: '', stdout_truncated: false, stderr_truncated: false };
  }

  const controller = new AbortController();
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
  Object.assign(environment, runner.env);
  const child = Bun.spawn({
    cmd: command,
    cwd: runner.cwd,
    env: environment,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    signal: controller.signal,
    killSignal: 'SIGTERM',
  });
  const stdoutCapture = captureStream(child.stdout, MAX_OUTPUT_BYTES);
  const stderrCapture = captureStream(child.stderr, MAX_OUTPUT_BYTES);
  let terminationReason: RunnerTerminationReason | null = null;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const requestTermination = (reason: RunnerTerminationReason): void => {
    if (settled || child.exitCode !== null || terminationReason) return;
    terminationReason = reason;
    controller.abort();
    forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  };
  const onCancellation = (): void => requestTermination('cancelled');
  cancellationSignal?.addEventListener('abort', onCancellation, { once: true });
  if (cancellationSignal?.aborted) onCancellation();
  const timeoutTimer = setTimeout(() => requestTermination('timeout'), runner.timeout_ms);

  try {
    const exitCode = await child.exited;
    settled = true;
    const [stdout, stderr] = await Promise.all([finishStreamCapture(stdoutCapture), finishStreamCapture(stderrCapture)]);
    return {
      exit_code: exitCode,
      signal_code: child.signalCode,
      termination_reason: terminationReason,
      stdout: redactKnownSecrets(stdout.text, environment),
      stderr: redactKnownSecrets(stderr.text, environment),
      stdout_truncated: stdout.truncated,
      stderr_truncated: stderr.truncated,
    };
  } finally {
    settled = true;
    clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    cancellationSignal?.removeEventListener('abort', onCancellation);
  }
}
