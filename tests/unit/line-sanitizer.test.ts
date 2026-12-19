import { describe, expect, test } from 'bun:test';
import { auditVerificationIntegrity } from '../../src/core/verification/integrity-audit';
import { stripNonCodeSegments, stripStringAndRegexLiterals } from '../../src/core/verification/line-sanitizer';
import type { GitDiffSnapshot } from '../../src/core/foundation/git-diff';
import type { FilePatchLines } from '../../src/core/foundation/git-patch';

function makeSnapshot(filePath: string, bucket: 'test_files' | 'js_ts_files'): GitDiffSnapshot {
  return {
    workspace_root: '/repo',
    repo_root: '/repo',
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'b'.repeat(64),
    changed_files: [{ status: 'M', path: filePath }],
    buckets: {
      js_ts_files: bucket === 'js_ts_files' ? [filePath] : [],
      backend_files: [],
      ui_files: [],
      api_files: [],
      test_files: bucket === 'test_files' ? [filePath] : [],
      config_files: [],
      docs_files: [],
      other_files: [],
    },
  };
}

describe('line-sanitizer', () => {
  test('strips string, template, regex literals, and comments while preserving code', () => {
    expect(stripNonCodeSegments("writeFileSync(p, 'test.skip(\"a\", () => {})');")).toBe('writeFileSync(p, \'\');');
    expect(stripNonCodeSegments('const title = `Unsafe (${"as unknown as"})`;')).toBe('const title = ``;');
    expect(stripNonCodeSegments('const re = /@ts-ignore\\b|eslint-disable/;')).toBe('const re = /_/;');
    expect(stripNonCodeSegments('const x = 1; // as unknown as T')).toBe('const x = 1; ');
  });

  test('preserves directive comments when stripComments is false', () => {
    expect(stripStringAndRegexLiterals('// @ts-ignore next line')).toBe('// @ts-ignore next line');
    expect(stripStringAndRegexLiterals('const RE = /@ts-ignore\\b/;')).toBe('const RE = /_/;');
  });

  test('eliminates false positives in integrity-audit while keeping real violations', () => {
    const prodPath = 'src/core/verification/example-rule.ts';
    const prodPatch = new Map<string, FilePatchLines>([
      [
        prodPath,
        {
          added: [
            'const RE = /(?:@ts-ignore\\b|eslint-disable\\b)/;',
            'const title = `Unsafe double-cast (\'as unknown as\')`;',
          ],
          removed: [],
        },
      ],
    ]);
    expect(auditVerificationIntegrity(makeSnapshot(prodPath, 'js_ts_files'), prodPatch)).toEqual([]);

    const realProdPatch = new Map<string, FilePatchLines>([
      [
        prodPath,
        {
          added: [
            '// @ts-ignore',
            'return value as unknown as Buffer;',
          ],
          removed: [],
        },
      ],
    ]);
    const codes = auditVerificationIntegrity(makeSnapshot(prodPath, 'js_ts_files'), realProdPatch).map((f) => f.code);
    expect(codes).toContain('TYPE_OR_LINT_BYPASS_ADDED');
    expect(codes).toContain('UNSAFE_TYPE_ESCAPE_ADDED');

    const testPath = 'tests/unit/example.test.ts';
    const fixtureTestPatch = new Map<string, FilePatchLines>([
      [
        testPath,
        {
          added: [
            "writeFileSync(p, 'test.skip(\"ok\", () => {});');",
            "added: ['expect(true).toBe(true);'],",
            "added: [\"test('placeholder', () => {})\"],",
          ],
          removed: [],
        },
      ],
    ]);
    expect(auditVerificationIntegrity(makeSnapshot(testPath, 'test_files'), fixtureTestPatch)).toEqual([]);

    const realTestPatch = new Map<string, FilePatchLines>([
      [
        testPath,
        {
          added: [
            'test.skip("broken", () => {});',
            'expect(true).toBe(true);',
          ],
          removed: [],
        },
      ],
    ]);
    const testCodes = auditVerificationIntegrity(makeSnapshot(testPath, 'test_files'), realTestPatch).map((f) => f.code);
    expect(testCodes).toContain('TEST_THEATER_ASSERTION_WEAKENED');
    expect(testCodes).toContain('TRIVIAL_ASSERTION_ADDED');
  });
});
