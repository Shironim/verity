import { describe, expect, test } from 'bun:test';
import { renderPrDossierMarkdown } from '../../src/core/dossier';
import type { VerityRunRecord } from '../../src/core/verification/evidence-store';

function makeRunRecord(): VerityRunRecord {
  return {
    schema: 'verity.run.v2',
    run_id: '11111111-1111-4111-8111-111111111111',
    verity_version: '0.4.0',
    created_at: '2026-12-19T00:00:00.000Z',
    updated_at: '2026-12-19T00:00:01.000Z',
    workspace_root: '/tmp/repo',
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'b'.repeat(64),
    changed_files: [{ path: 'src/app.ts', status: 'M', added_lines: 10, removed_lines: 2 }],
    matched_invariants: [],
    layers: [],
    correlated_findings: [],
    ui_plan: [],
    spector_evidence: [],
    waivers: [],
    coverage_summary: {
      provenance: 'standalone',
      runtime_checks_passed: 2,
      runtime_checks_failed: 0,
      runtime_checks_skipped: 1,
      anti_theater_findings: 0,
      cross_layer_findings: 1,
      enhancers_active: [],
    },
    gate: {
      gate: 'ALLOW',
      verification: 'PASS',
      enforcement: 'advisory',
      unwaived_blocking: [],
      warnings: [
        {
          id: 'cross-layer:env-drift:API_KEY',
          engine: 'integrity',
          severity: 'warning',
          code: 'ENV_CONFIG_DRIFT',
          title: "1 newly referenced env var(s) missing from '.env.example'",
          file: 'src/app.ts',
          detail: 'Added code references [API_KEY].',
        },
      ],
      waived_findings: [],
      failed_engines: [],
      unknown_engines: [],
      skipped_engines: ['septum', 'strata'],
      limitations: ['advisory_local_and_ci_gate'],
    },
    evidence_path: '.verity/runs/11111111-1111-4111-8111-111111111111.json',
  };
}

describe('renderPrDossierMarkdown', () => {
  test('renders PR-ready coverage matrix, provenance, collapsible warnings, and unverified gaps', () => {
    const md = renderPrDossierMarkdown(makeRunRecord(), { currentDiffFingerprint: 'b'.repeat(64) });
    expect(md).toContain('### Verity Verification Receipt: `PASS`');
    expect(md).toContain('**Mode:** `standalone`');
    expect(md).toContain('| Runtime Checks | 2 passed, 0 failed, 1 skipped |');
    expect(md).toContain('| Cross-Layer Contracts | 1 finding(s) |');
    expect(md).toContain('<summary>Warnings, Integrity &amp; Drift Signals (1)</summary>');
    expect(md).toContain('**Unverified / Gaps:** Skipped engines: `septum`, `strata`');
  });

  test('marks receipt as BLOCK and STALE when workspace changed after run', () => {
    const md = renderPrDossierMarkdown(makeRunRecord(), { currentDiffFingerprint: 'd'.repeat(64) });
    expect(md).toContain('### Verity Verification Receipt: `BLOCK`');
    expect(md).toContain('STALE: workspace changed after run');
  });
});
