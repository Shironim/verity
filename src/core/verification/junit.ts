import type { JUnitCaseResult } from './types';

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
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function failureMessage(value: unknown): string | undefined {
  const row = record(value);
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 2000);
  if (!row) return undefined;
  const message = attribute(row, 'message') ?? (typeof row['#text'] === 'string' ? row['#text'].trim() : undefined);
  return message ? message.slice(0, 2000) : undefined;
}

export function parseJUnitReport(xml: string): JUnitCaseResult[] {
  const document = Bun.XML.parse(xml) as unknown;
  const results: JUnitCaseResult[] = [];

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
      const className = attribute(test, 'classname');
      if (!name) continue;

      const status = Object.hasOwn(test, 'failure') || Object.hasOwn(test, 'error')
        ? 'FAILED'
        : Object.hasOwn(test, 'skipped')
          ? 'SKIPPED'
          : 'PASSED';
      const message = failureMessage(test.failure) ?? failureMessage(test.error);
      results.push({ id: className ? `${className}::${name}` : name, status, ...(message ? { message } : {}) });
    }

    for (const [key, child] of Object.entries(row)) {
      if (key.startsWith('@') || key === '#text' || key === 'testcase') continue;
      visit(child);
    }
  };

  visit(document);
  if (results.length === 0) throw new Error('JUnit report contains no readable testcase elements.');
  return results;
}
