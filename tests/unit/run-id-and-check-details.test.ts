import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRunDossier } from '../../src/core/verification/orchestrator';
import { renderDossierMarkdown } from '../../src/core/dossier';
import { formatCompactRunResult } from '../../src/core/verification/formatters';
import { verifyReceipt } from '../../src/core/receipt-verifier';
import type { VerityRunRecord } from '../../src/core/verification/evidence-store';

function makeSampleRun(root: string): VerityRunRecord {
  return {
    schema: 'verity.run.v1',
    run_id: '11111111-1111-4111-8111-111111111111',
    verity_version: '0.4.4',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    workspace_root: root,
    base_ref: 'HEAD',
    base_sha: '0'.repeat(40),
    candidate: 'working-tree',
    diff_fingerprint: 'a'.repeat(64),
    changed_files: [],
    matched_invariants: [],
    layers: [
      {
        engine: 'checks',
        status: 'PASS',
        duration_ms: 1200,
        findings: [],
        limitations: [],
        metadata: {
          checks: [
            { id: 'typecheck', status: 'PASS', required: true },
            { id: 'e2e', status: 'SKIPPED', required: false },
          ],
        },
      },
    ],
    correlated_findings: [],
    ui_plan: [],
    spector_evidence: [],
    waivers: [],
    gate: {
      gate: 'ALLOW',
      enforcement: 'advisory',
      verification: 'PASS',
      reasons: [],
      unwaived_blocking: [],
      waived_blocking: [],
      waived_findings: [],
      warnings: [],
      blocking_count: 0,
      warning_count: 0,
      limitations: [],
    },
    evidence_path: '.verity/runs/11111111-1111-4111-8111-111111111111.json',
  };
}

describe('runId validation and runtime check visibility', () => {
  test('rejects invalid runId syntax with a specific UUID format error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'verity-runid-'));
    try {
      await expect(getRunDossier({ rootDir: tmp, runId: '../../../etc/passwd' })).rejects.toThrow(
        /Invalid runId format.*UUID/i,
      );
      const receipt = await verifyReceipt({ rootDir: tmp, runId: '../../../etc/passwd' });
      expect(receipt.valid).toBe(false);
      expect(receipt.reasons[0]).toMatch(/Invalid runId format.*UUID/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('renders Runtime Checks table in dossier markdown and preserves checks in compact output', () => {
    const run = makeSampleRun('/tmp/ws');
    const md = renderDossierMarkdown(run, false);
    expect(md).toContain('### Runtime Checks');
    expect(md).toContain('`typecheck` | `PASS` | yes');
    expect(md).toContain('`e2e` | `SKIPPED` | no');

    const compact = formatCompactRunResult(run, 'compact') as { layers: Array<{ engine: string; checks?: unknown[] }> };
    const checksLayer = compact.layers.find((l) => l.engine === 'checks');
    expect(Array.isArray(checksLayer?.checks)).toBe(true);
    expect(checksLayer?.checks?.length).toBe(2);
  });
});
