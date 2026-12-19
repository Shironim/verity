import { resolve } from 'node:path';
import { formatVerifyReceiptMarkdown, verifyReceipt } from '../../core/receipt-verifier';

export interface VerifyReceiptCommandOptions {
  rootDir?: string;
  runId?: string;
  runFile?: string;
  base?: string;
  candidate?: string;
  failOnWaived?: boolean;
  maxAgeMinutes?: number;
  expectBaseSha?: string;
  expectAgent?: string;
  json?: boolean;
}

export async function runVerifyReceiptCommand(options: VerifyReceiptCommandOptions = {}): Promise<void> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const result = await verifyReceipt({
    rootDir,
    runId: options.runId,
    runFile: options.runFile,
    base: options.base,
    candidate: options.candidate,
    failOnWaived: options.failOnWaived,
    maxAgeMinutes: options.maxAgeMinutes,
    expectBaseSha: options.expectBaseSha,
    expectAgent: options.expectAgent,
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatVerifyReceiptMarkdown(result));
  }
  if (result.status === 'NOT_FOUND') {
    process.exitCode = 2;
  } else if (!result.valid) {
    process.exitCode = 1;
  }
}
