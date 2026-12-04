import { runDiffVerification } from '../../core/verification';

export async function runVerifyCommand(options: {
  rootDir?: string;
  base?: string;
  candidate?: string;
  engines?: string[];
}): Promise<void> {
  const cancellation = new AbortController();
  const onInterrupt = (): void => cancellation.abort();
  process.once('SIGINT', onInterrupt);
  try {
    const result = await runDiffVerification({
      rootDir: options.rootDir,
      base: options.base,
      candidate: options.candidate,
      engines: options.engines,
      signal: cancellation.signal,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.gate.verification === 'FAIL'
      ? 1
      : result.gate.gate === 'ALLOW'
        ? 0
        : 2;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}
