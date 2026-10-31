import { describe, expect, it } from 'bun:test';
import { parseJUnitDocument, parseJUnitReport } from '../src/core/verification';

describe('JUnit report parsing', () => {
  it('preserves exact IDs and parses passed, failed, and skipped cases in nested suites', () => {
    const report = parseJUnitReport(`<testsuites>
      <testsuite name="root">
        <testsuite name="nested">
          <testcase classname="Search Suite " name=" query: page / 1 [case=id] " />
          <testcase classname="Search Suite" name="fails"><failure message="assertion mismatch">detail</failure></testcase>
          <testcase classname="Search Suite" name="pending"><skipped message="platform" /></testcase>
        </testsuite>
      </testsuite>
    </testsuites>`);
    expect(report).toEqual([
      { id: 'Search Suite :: query: page / 1 [case=id] ', status: 'PASSED' },
      { id: 'Search Suite::fails', status: 'FAILED', message: 'assertion mismatch' },
      { id: 'Search Suite::pending', status: 'SKIPPED' },
    ]);
  });

  it('retains duplicate IDs and reports suite-level setup errors separately from case assertions', () => {
    const report = parseJUnitDocument(`<testsuites><testsuite name="suite" errors="1">
      <error message="beforeAll failed" />
      <testcase classname="A" name="same" />
      <testcase classname="A" name="same" />
    </testsuite></testsuites>`);
    expect(report.cases).toHaveLength(2);
    expect(report.cases[0]?.id).toBe('A::same');
    expect(report.suite_errors).toEqual([{ suite: 'suite', message: 'beforeAll failed' }]);
  });

  it('accepts a suite-level error without cases for UNKNOWN run handling', () => {
    expect(parseJUnitDocument('<testsuite name="setup" errors="1"><error message="fixture unavailable" /></testsuite>'))
      .toMatchObject({ cases: [], suite_errors: [{ suite: 'setup', message: 'fixture unavailable' }] });
    expect(() => parseJUnitReport('<testsuite name="setup" errors="1"><error message="fixture unavailable" /></testsuite>'))
      .toThrow('no readable testcase');
    expect(parseJUnitDocument('<testsuite name="empty-error"><error /></testsuite>').suite_errors)
      .toEqual([{ suite: 'empty-error', message: 'JUnit suite reported an error or failure.' }]);
  });

  it('rejects malformed, empty, oversized and entity-bearing reports', () => {
    expect(() => parseJUnitDocument('<testsuites><testsuite>')).toThrow();
    expect(() => parseJUnitDocument('')).toThrow();
    expect(() => parseJUnitDocument(' '.repeat(5_000_001))).toThrow('exceeds');
    expect(() => parseJUnitDocument('<!DOCTYPE x [<!ENTITY a "b">]><testsuite/>')).toThrow('entity declaration');
    expect(() => parseJUnitDocument('<result><testcase name="x" /></result>')).toThrow('root must be testsuite');
    expect(() => parseJUnitDocument('<testsuite errors="unknown"><testcase name="x" /></testsuite>')).toThrow('non-negative integer');
  });
});
