import type { JUnitCaseResult, JUnitSuiteError } from './types';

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

export function parseJUnitReport(xml: string): JUnitCaseResult[] {
  const result = parseJUnitDocument(xml);
  if (result.cases.length === 0) throw new Error('JUnit report contains no readable testcase elements.');
  return result.cases;
}
