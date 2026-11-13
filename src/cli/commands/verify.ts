import { runVerification, runBatchVerification } from '../../core/verification';

export async function runVerifyCommand(contractPath: string): Promise<void> {
  const cancellation = new AbortController();
  const onInterrupt = (): void => cancellation.abort();
  process.once('SIGINT', onInterrupt);
  try {
    const result = await runVerification(contractPath, process.cwd(), { signal: cancellation.signal });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'PASS' ? 0 : result.status === 'FAIL' ? 1 : 2;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}

export async function runVerifyAllCommand(rootDir: string = process.cwd()): Promise<void> {
  const cancellation = new AbortController();
  const onInterrupt = (): void => cancellation.abort();
  process.once('SIGINT', onInterrupt);
  try {
    const result = await runBatchVerification(rootDir, { signal: cancellation.signal });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.failed > 0 ? 1 : result.unknown > 0 || result.total === 0 ? 2 : 0;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}
