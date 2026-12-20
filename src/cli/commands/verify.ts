import { renderDossierMarkdown } from '../../core/dossier';
import type { VerificationTier } from '../../core/foundation/types';
import { runDiffVerification } from '../../core/verification';
import { formatSummaryRunResult } from '../../core/verification/formatters';

export async function runVerifyCommand(options: {
  rootDir?: string;
  base?: string;
  candidate?: string;
  engines?: string[];
  onlyFailed?: boolean;
  carryForwardPassed?: boolean;
  tier?: VerificationTier;
  json?: boolean;
  summary?: boolean;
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
      onlyFailed: options.onlyFailed,
      carryForwardPassed: options.carryForwardPassed,
      tier: options.tier,
      signal: cancellation.signal,
    });
    if (options.json || !process.stdout.isTTY) {
      console.log(JSON.stringify(options.summary ? formatSummaryRunResult(result) : result, null, 2));
    } else {
      console.log(renderDossierMarkdown(result));
    }
    process.exitCode = result.gate.verification === 'FAIL'
      ? 1
      : result.gate.gate === 'ALLOW'
        ? 0
        : 2;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}
