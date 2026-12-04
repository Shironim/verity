import { describe, expect, test } from 'bun:test';
import type { LayerResult } from '../src/core/adapters';
import { correlateCrossEngineDrift } from '../src/core/correlator';
import type { GitDiffSnapshot } from '../src/core/git-diff';

function makeDiff(changedPaths: string[], uiFiles: string[] = []): GitDiffSnapshot {
  return {
    workspace_root: '/tmp/repo',
    repo_root: '/tmp/repo',
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'c'.repeat(64),
    changed_files: changedPaths.map((p) => ({ path: p, status: 'M', added_lines: 2, removed_lines: 1 })),
    buckets: {
      ui_files: uiFiles,
      js_ts_files: changedPaths,
      backend_files: [],
      openapi_files: changedPaths.filter((p) => p.endsWith('openapi.yml')),
      test_files: [],
      config_files: [],
    },
    patch_excerpt: '',
    patch_truncated: false,
  };
}

describe('correlateCrossEngineDrift', () => {
  test('flags PARTIAL_CLONE_UPDATE, FE_BE_CONTRACT_DRIFT, UNTOUCHED_CONSUMER_DRIFT, and maps UI plan', () => {
    const diff = makeDiff(['src/components/Cart.vue', 'openapi.yml'], ['src/components/Cart.vue']);
    const layers: LayerResult[] = [
      {
        engine: 'strata',
        status: 'PASS',
        duration_ms: 10,
        findings: [],
        limitations: [],
        metadata: {
          clones: [
            { kind: 'template_clone', file_a: 'src/components/Cart.vue', file_b: 'src/components/LegacyCart.vue', similarity: 0.91 },
          ],
          flows: [
            { file: 'src/api/checkoutClient.ts', method: 'POST', url: '/api/orders' },
          ],
          consumers: [
            { source_file: 'src/components/Cart.vue', consumer_file: 'src/pages/CheckoutPage.vue', kind: 'renders', omission: 'DYNAMIC_SPREAD' },
          ],
          affected_routes: ['/checkout'],
        },
      },
      {
        engine: 'openapi',
        status: 'FAIL',
        duration_ms: 10,
        findings: [],
        limitations: [],
        metadata: {
          endpoint_changes: [
            { method: 'POST', path: '/api/orders', change_code: 'REQUIRED_BODY_PROP_ADDED', breaking: true, detail: 'coupon_code now required' },
          ],
        },
      },
    ];

    const res = correlateCrossEngineDrift(diff, layers);
    expect(res.findings.some((f) => f.code === 'PARTIAL_CLONE_UPDATE' && f.related_files?.includes('src/components/LegacyCart.vue'))).toBe(true);
    expect(res.findings.some((f) => f.code === 'FE_BE_CONTRACT_DRIFT' && f.severity === 'blocking' && f.file === 'src/api/checkoutClient.ts')).toBe(true);
    expect(res.findings.some((f) => f.code === 'UNTOUCHED_CONSUMER_DRIFT' && f.detail.includes('DYNAMIC_SPREAD'))).toBe(true);
    expect(res.ui_plan).toEqual([
      {
        route: '/checkout',
        source_files: ['src/components/Cart.vue'],
        suggested_checks: ['spector_diagnose', 'spector_capture_screenshot'],
        reason: 'Route renders or imports UI files modified in this diff.',
      },
    ]);
  });

  test('does not flag clone or FE-BE drift when both sides are updated in the same diff', () => {
    const diff = makeDiff([
      'src/components/Cart.vue',
      'src/components/LegacyCart.vue',
      'src/api/checkoutClient.ts',
      'openapi.yml',
    ]);
    const layers: LayerResult[] = [
      {
        engine: 'strata',
        status: 'PASS',
        duration_ms: 10,
        findings: [],
        limitations: [],
        metadata: {
          clones: [{ kind: 'template_clone', file_a: 'src/components/Cart.vue', file_b: 'src/components/LegacyCart.vue' }],
          flows: [{ file: 'src/api/checkoutClient.ts', method: 'POST', url: '/api/orders' }],
          consumers: [],
          affected_routes: [],
        },
      },
      {
        engine: 'openapi',
        status: 'FAIL',
        duration_ms: 10,
        findings: [],
        limitations: [],
        metadata: {
          endpoint_changes: [{ method: 'POST', path: '/api/orders', change_code: 'ENDPOINT_REMOVED', breaking: true, detail: 'removed' }],
        },
      },
    ];

    const res = correlateCrossEngineDrift(diff, layers);
    expect(res.findings).toEqual([]);
  });
});
