import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractCheckFailureDetail,
  runChecksLayer,
  shouldRunCheckForChangedFiles,
} from '../../src/core/verification/checks';
import { renderDossierMarkdown } from '../../src/core/dossier';
import type { VerificationRun } from '../../src/core/foundation/types';

describe('Check non-code skipping and dossier formatting', () => {
  test('skips catch-all code checks on pure docs/vcs-meta diffs even when check.inputs is empty', () => {
    const lintCheck = {
      id: 'lint',
      kind: 'lint' as const,
      required: true,
      command: ['npm', 'run', 'lint'],
      cwd: '/tmp/fastify',
    };
    const testCheck = {
      id: 'test',
      kind: 'test' as const,
      required: true,
      command: ['npm', 'run', 'test'],
      cwd: '/tmp/fastify',
    };

    expect(shouldRunCheckForChangedFiles(lintCheck, ['.gitignore', 'prompts/01-strata.md', 'prompts/README.md'])).toBe(false);
    expect(shouldRunCheckForChangedFiles(testCheck, ['.gitignore', 'prompts/04-verity.md'])).toBe(false);
    expect(shouldRunCheckForChangedFiles(testCheck, ['.gitignore', 'lib/route.js'])).toBe(true);
  });

  test('snaps truncated check failure detail to a line boundary', () => {
    const text = ['first line of noise', 'second line of warning text', 'sh: 1: eslint: not found'].join('\n');
    const detail = extractCheckFailureDetail('', text, 45);
    expect(detail.startsWith('…\n')).toBe(true);
    expect(detail).toContain('sh: 1: eslint: not found');
    const afterEllipsis = detail.slice(2);
    expect(text.split('\n').some((line) => afterEllipsis.startsWith(line))).toBe(true);
  });

  test('wraps multi-line blocking finding details in a fenced code block in markdown dossier', () => {
    const run = {
      schema: 'verity.run.v2',
      run_id: 'run-test',
      verity_version: '0.4.4',
      created_at: '2026-12-20T00:00:00.000Z',
      updated_at: '2026-12-20T00:00:00.000Z',
      workspace_root: '/tmp/fastify',
      base_ref: 'HEAD',
      base_sha: 'abc12345',
      candidate: 'working-tree',
      candidate_sha: null,
      tier: 'fast',
      diff_fingerprint: 'fp',
      content_fingerprint: 'cfp',
      changed_files: [],
      matched_invariants: [],
      layers: [],
      correlated_findings: [],
      ui_plan: [],
      spector_evidence: [],
      waivers: [],
      gate: {
        gate: 'BLOCK',
        verification: 'FAIL',
        enforcement: 'advisory',
        unwaived_blocking: [
          {
            id: 'checks:fail:lint',
            engine: 'checks',
            severity: 'blocking',
            code: 'CHECK_TOOL_MISSING',
            title: "Command check 'lint' (lint) could not run: tool not found (exit code 127)",
            detail: 'line one\nline two',
          },
        ],
        warnings: [],
        waived_findings: [],
        failed_engines: ['checks'],
        unknown_engines: [],
        skipped_engines: [],
        limitations: [],
      },
      evidence_path: '.verity/runs/run-test.json',
    } as unknown as VerificationRun;

    const md = renderDossierMarkdown(run);
    expect(md).toContain('  ```text\n  line one\n  line two\n  ```');
  });

  test('emits compound_test_script_not_diff_scoped limitation when fast tier runs unscopable compound test script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-compound-test-'));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'compound-repo',
          scripts: { test: 'npm run lint && npm run unit' },
        }),
      );
      const layer = await runChecksLayer(
        dir,
        {
          checks: [
            {
              id: 'test',
              kind: 'test',
              required: true,
              command: ['npm', 'run', 'test'],
              cwd: dir,
            },
          ],
          invariants: [],
        } as Parameters<typeof runChecksLayer>[1],
        undefined,
        ['src/index.ts'],
        'fast',
      );
      expect(layer.limitations).toContain('compound_test_script_not_diff_scoped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
