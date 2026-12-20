import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { inspectEngineReadiness } from '../../src/core/readiness/engine-readiness';
import { formatCompactRunResult } from '../../src/core/verification/formatters';
import { renderDossierMarkdown } from '../../src/core/dossier';

describe('verity engine readiness empty-index and coverage_summary parity', () => {
  test('marks strata as empty_index with files_indexed=0 when .strata/graph.db has no files', () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-empty-strata-'));
    try {
      mkdirSync(join(root, '.strata'), { recursive: true });
      const db = new Database(join(root, '.strata', 'graph.db'));
      db.exec('CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT);');
      db.close();

      const entries = inspectEngineReadiness({
        workspaceRoot: root,
        runtime: {
          env: {},
          cwd: root,
          resolveBinary: (candidates: string[]) =>
            candidates.includes('strata') ? '/usr/local/bin/strata' : undefined,
        } as any,
      });
      const strata = entries.find((e) => e.engine === 'strata');
      expect(strata?.status).toBe('empty_index');
      expect(strata?.files_indexed).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('includes coverage_summary in summary, compact, and full formats plus dossier header', () => {
    const cov = {
      provenance: 'enhanced' as const,
      enhancers_active: ['septum'],
      dimensions: {},
    };
    const record: any = {
      schema: 'verity.run.v1',
      run_id: 'test-run-1',
      verity_version: '0.4.4',
      created_at: '2026-12-20T10:00:00Z',
      updated_at: '2026-12-20T10:00:00Z',
      workspace_root: '/tmp/repo',
      base_ref: 'HEAD',
      base_sha: 'abcdef123456',
      candidate: 'working-tree',
      diff_fingerprint: '1234567890abcdef',
      changed_files: [],
      matched_invariants: [],
      layers: [],
      correlated_findings: [],
      ui_plan: [],
      spector_evidence: [],
      waivers: [],
      coverage_summary: cov,
      gate: {
        gate: 'ALLOW',
        verification: 'PASS',
        enforcement: 'warn',
        unwaived_blocking: [],
        warnings: [],
        waived_findings: [],
        failed_engines: [],
        unknown_engines: [],
        skipped_engines: [],
        limitations: ['empty_diff_no_changes'],
      },
      evidence_path: '.verity/runs/test-run-1.json',
    };

    expect(formatCompactRunResult(record, 'summary').coverage_summary).toEqual(cov);
    expect(formatCompactRunResult(record, 'compact').coverage_summary).toEqual(cov);
    expect(formatCompactRunResult(record, 'full').coverage_summary).toEqual(cov);

    const md = renderDossierMarkdown(record);
    expect(md).toContain('**Verity Version:** `0.4.4`');
    expect(md).toContain('**Coverage:** `enhanced` (active enhancers: septum)');
  });
});
