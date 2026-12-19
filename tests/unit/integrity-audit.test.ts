import { describe, expect, test } from 'bun:test';
import { classifyChangedFiles, type ChangedFileEntry, type GitDiffSnapshot } from '../../src/core/foundation/git-diff';
import type { FilePatchLines } from '../../src/core/foundation/git-patch';
import { auditVerificationIntegrity } from '../../src/core/verification/integrity-audit';

function makeSnapshot(changed: ChangedFileEntry[]): GitDiffSnapshot {
  return {
    workspace_root: '/tmp/repo',
    repo_root: '/tmp/repo',
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'b'.repeat(64),
    changed_files: changed,
    buckets: classifyChangedFiles(changed),
  };
}

describe('auditVerificationIntegrity', () => {
  test('detects skipped tests and stripped assertions in modified test files', () => {
    const diff = makeSnapshot([
      { path: 'tests/unit/auth.test.ts', status: 'M', added_lines: 1, removed_lines: 2 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'tests/unit/auth.test.ts',
        {
          added: ['  test.skip("rejects expired token", () => {'],
          removed: ['  test("rejects expired token", () => {', '    expect(res.status).toBe(401);'],
        },
      ],
    ]);

    const warnings = auditVerificationIntegrity(diff, patches);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe('TEST_THEATER_ASSERTION_WEAKENED');
    expect(warnings[0]?.severity).toBe('warning');

    const strictFindings = auditVerificationIntegrity(diff, patches, { strict: true });
    expect(strictFindings[0]?.severity).toBe('blocking');
  });

  test('detects newly added type/lint suppressions and explicit any in TS production code', () => {
    const diff = makeSnapshot([
      { path: 'src/billing/invoice.ts', status: 'M', added_lines: 3, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/billing/invoice.ts',
        {
          added: [
            '// @ts-ignore',
            'const payload: any = rawInput;',
          ],
          removed: [],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches);
    expect(findings.some((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED')).toBe(true);
  });

  test('detects substantial production edits without any test delta and produces zero false positives on clean diffs', () => {
    const prodOnlyDiff = makeSnapshot([
      { path: 'src/billing/charge.go', status: 'M', added_lines: 22, removed_lines: 4 },
    ]);
    const prodOnlyPatches = new Map<string, FilePatchLines>([
      ['src/billing/charge.go', { added: ['func Charge() error { return nil }'], removed: [] }],
    ]);

    const findings = auditVerificationIntegrity(prodOnlyDiff, prodOnlyPatches);
    expect(findings.some((f) => f.code === 'PRODUCTION_CHANGE_WITHOUT_TEST')).toBe(true);

    const cleanDiff = makeSnapshot([
      { path: 'src/billing/charge.go', status: 'M', added_lines: 22, removed_lines: 4 },
      { path: 'src/billing/charge_test.go', status: 'M', added_lines: 10, removed_lines: 0 },
    ]);
    const cleanPatches = new Map<string, FilePatchLines>([
      ['src/billing/charge.go', { added: ['func Charge() error { return nil }'], removed: [] }],
      ['src/billing/charge_test.go', { added: ['t.Errorf("unexpected")'], removed: [] }],
    ]);
    expect(auditVerificationIntegrity(cleanDiff, cleanPatches)).toEqual([]);
  });
});
