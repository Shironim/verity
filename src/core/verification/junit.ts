import { randomUUID } from 'node:crypto';
import { lstat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DriftFinding, LayerResult } from '../adapters/types';
import { readBoundedWorkspaceFile } from '../foundation/workspace-files';
import { materializeRunnerCommand } from './config';
import { ensureRunsDirectory } from './evidence-store';
import { executeRunner, mergeProcessEnv, redactKnownSecrets } from '../foundation/process';
import type { JUnitCaseResult, JUnitSuiteError, RunnerConfig } from '../foundation/types';

const MAX_JUNIT_BYTES = 5_000_000;

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function attribute(row: Record<string, unknown>, name: string): string | undefined {
  const value = row[`@${name}`];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function failureMessage(value: unknown): string | undefined {
  const row = record(value);
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 2_000);
  if (!row) return undefined;
  const message = (attribute(row, 'message') ?? (typeof row['#text'] === 'string' ? row['#text'] : undefined))?.trim();
  return message ? message.slice(0, 2_000) : undefined;
}

export interface JUnitDocumentResult {
  cases: JUnitCaseResult[];
  suite_errors: JUnitSuiteError[];
}

export function parseJUnitDocument(xml: string): JUnitDocumentResult {
  if (Buffer.byteLength(xml, 'utf8') > MAX_JUNIT_BYTES) throw new Error(`JUnit report exceeds ${MAX_JUNIT_BYTES} bytes.`);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('JUnit report must not contain a document type or entity declaration.');

  const document = Bun.XML.parse(xml) as unknown;
  const root = record(document);
  if (!root || (!Object.hasOwn(root, 'testsuite') && !Object.hasOwn(root, 'testsuites'))) {
    throw new Error('JUnit report root must be testsuite or testsuites.');
  }
  const results: JUnitCaseResult[] = [];
  const suiteErrors: JUnitSuiteError[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }

    const row = record(value);
    if (!row) return;

    for (const testcase of asArray(row.testcase)) {
      const test = record(testcase);
      if (!test) continue;
      const name = attribute(test, 'name');
      if (!name) throw new Error('JUnit testcase is missing a non-empty name attribute.');
      const className = attribute(test, 'classname');
      const status = Object.hasOwn(test, 'failure') || Object.hasOwn(test, 'error')
        ? 'FAILED'
        : Object.hasOwn(test, 'skipped')
          ? 'SKIPPED'
          : 'PASSED';
      const message = failureMessage(test.failure) ?? failureMessage(test.error);
      results.push({ id: className ? `${className}::${name}` : name, status, ...(message ? { message } : {}) });
    }

    const errorsValue = attribute(row, 'errors') ?? '0';
    if (!/^\d+$/.test(errorsValue) || !Number.isSafeInteger(Number(errorsValue))) throw new Error('JUnit suite errors attribute must be a non-negative integer.');
    const errors = Number(errorsValue);
    const suiteErrorMessage = failureMessage(row.error) ?? failureMessage(row.failure);
    const hasSuiteErrorNode = Object.hasOwn(row, 'error') || Object.hasOwn(row, 'failure');
    if (hasSuiteErrorNode || errors > 0) {
      const suite = attribute(row, 'name') ?? attribute(row, 'id') ?? '<unnamed suite>';
      suiteErrors.push({
        suite,
        message: suiteErrorMessage ?? (errors > 0 ? `JUnit suite reported ${errors} setup or execution error(s).` : 'JUnit suite reported an error or failure.'),
      });
    }

    for (const [key, child] of Object.entries(row)) {
      if (key.startsWith('@') || key === '#text' || key === 'testcase' || key === 'error' || key === 'failure') continue;
      visit(child);
    }
  };

  visit(document);
  if (results.length === 0 && suiteErrors.length === 0) throw new Error('JUnit report contains no readable testcase elements or suite errors.');
  return { cases: results, suite_errors: suiteErrors };
}

export async function runJUnitLayer(
  workspaceRoot: string,
  runner: RunnerConfig,
  signal?: AbortSignal,
): Promise<LayerResult> {
  const started = Date.now();
  const junitRel = `.verity/runs/${randomUUID()}.junit.xml`;
  const reportPath = resolve(workspaceRoot, junitRel);
  const command = materializeRunnerCommand(runner.command, reportPath);
  const env = mergeProcessEnv(runner.env);

  try {
    await ensureRunsDirectory(workspaceRoot);
    const proc = await executeRunner(runner, command, signal);
    if (proc.termination_reason || proc.signal_code) {
      return {
        engine: 'junit',
        status: 'UNKNOWN',
        duration_ms: Date.now() - started,
        findings: [
          {
            id: 'junit:terminated',
            engine: 'junit',
            severity: 'warning',
            code: proc.termination_reason === 'timeout' ? 'RUNNER_TIMED_OUT' : 'RUNNER_CANCELLED',
            title: `Test runner ${proc.termination_reason ?? 'signalled'}`,
            detail: redactKnownSecrets(proc.stderr || proc.stdout || 'Runner did not exit normally.', env).slice(0, 600),
          },
        ],
        limitations: ['runner_did_not_finish'],
      };
    }

    const info = await lstat(reportPath);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('JUnit report must be a regular file.');
    const xml = (await readBoundedWorkspaceFile(reportPath, workspaceRoot, MAX_JUNIT_BYTES)).toString('utf8');
    const report = parseJUnitDocument(xml);

    const findings: DriftFinding[] = [];
    for (const err of report.suite_errors) {
      findings.push({
        id: `junit:suite:${err.suite}`,
        engine: 'junit',
        severity: 'blocking',
        code: 'JUNIT_SUITE_ERROR',
        title: `Test suite error in ${err.suite}`,
        detail: redactKnownSecrets(err.message, env),
      });
    }
    const failedCases = report.cases.filter((c: JUnitCaseResult) => c.status === 'FAILED');
    for (const fc of failedCases.slice(0, 25)) {
      findings.push({
        id: `junit:fail:${fc.id}`,
        engine: 'junit',
        severity: 'blocking',
        code: 'JUNIT_TEST_FAILED',
        title: `Test failed: ${fc.id}`,
        detail: redactKnownSecrets(fc.message ?? 'Test case failed.', env),
      });
    }
    const skippedCount = report.cases.filter((c) => c.status === 'SKIPPED').length;
    if (skippedCount > 0) {
      findings.push({
        id: 'junit:skipped',
        engine: 'junit',
        severity: 'info',
        code: 'JUNIT_TEST_SKIPPED',
        title: `${skippedCount} test case(s) skipped`,
        detail: `Runner reported ${skippedCount} skipped case(s) out of ${report.cases.length}.`,
      });
    }

    const executedCount = report.cases.length - skippedCount;
    const status = findings.some((f) => f.severity === 'blocking')
      ? 'FAIL'
      : proc.exit_code !== 0 || executedCount === 0
        ? 'UNKNOWN'
        : 'PASS';

    return {
      engine: 'junit',
      status,
      duration_ms: Date.now() - started,
      findings,
      limitations: [
        'junit_pass_does_not_prove_assertion_strength',
        ...(executedCount === 0 ? ['junit_no_cases_executed'] : []),
        ...(failedCases.length > 25 ? ['junit_failed_cases_truncated'] : []),
      ],
      metadata: {
        total_cases: report.cases.length,
        executed_cases: executedCount,
        passed_cases: executedCount - failedCases.length,
        failed_cases: failedCases.length,
        skipped_cases: skippedCount,
        exit_code: proc.exit_code,
      },
    };
  } catch (error) {
    return {
      engine: 'junit',
      status: 'UNKNOWN',
      duration_ms: Date.now() - started,
      findings: [
        {
          id: 'junit:error',
          engine: 'junit',
          severity: 'warning',
          code: 'JUNIT_REPORT_INVALID',
          title: 'JUnit test runner failed or produced an unreadable report',
          detail: redactKnownSecrets(error instanceof Error ? error.message : String(error), env).slice(0, 600),
        },
      ],
      limitations: ['junit_report_unavailable'],
    };
  } finally {
    await unlink(reportPath).catch(() => {});
  }
}
