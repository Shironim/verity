import { describe, expect, test } from 'bun:test';
import type { LayerResult } from '../../src/core/adapters';
import { correlateCrossEngineDrift, selectRepresentativeRoutes } from '../../src/core/verification/correlator';
import type { GitDiffSnapshot } from '../../src/core/foundation/git-diff';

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
  };
}

describe('correlateCrossEngineDrift', () => {
  test('flags PARTIAL_CLONE_UPDATE, FE_BE_CONTRACT_DRIFT, and maps UI plan without noisy consumer warnings', () => {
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
    expect(res.findings.length).toBe(2);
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

  test('handles origin ports without corruption and avoids suffix false positives', () => {
    const diff = makeDiff(['openapi.yml']);
    const layers: LayerResult[] = [
      {
        engine: 'strata',
        status: 'PASS',
        duration_ms: 10,
        findings: [],
        limitations: [],
        metadata: {
          clones: [],
          flows: [
            { file: 'src/api/ordersClient.ts', method: 'POST', url: 'http://localhost:3000/api/v1/orders/${orderId}' },
            { file: 'src/api/usersClient.ts', method: 'GET', url: '/users/123/orders' },
          ],
          consumers: [],
          affected_routes: Array.from({ length: 12 }, (_, i) => `/route-${i}`),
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
            { method: 'POST', path: '/orders/{id}', change_code: 'BREAKING', breaking: true, detail: 'changed' },
            { method: 'GET', path: '/orders', change_code: 'BREAKING', breaking: true, detail: 'changed' },
          ],
        },
      },
    ];

    const res = correlateCrossEngineDrift(diff, layers);
    const driftFiles = res.findings.filter((f) => f.code === 'FE_BE_CONTRACT_DRIFT').map((f) => f.file);
    expect(driftFiles).toEqual(['src/api/ordersClient.ts']);
    expect(res.limitations).toContain('ui_plan_routes_truncated');
  });

  test('selectRepresentativeRoutes samples across route groups shallow-first instead of alphabetical truncation', () => {
    const routes = [
      ...Array.from({ length: 15 }, (_, i) => `/admin/section-${i}/deep/item`),
      '/admin',
      '/checkout/payment',
      '/checkout',
      '/orders/history',
      '/orders',
      '/',
    ];
    const sampled = selectRepresentativeRoutes(routes, 6);
    expect(sampled.length).toBe(6);
    expect(sampled[0]).toBe('/');
    expect(sampled).toContain('/admin');
    expect(sampled).toContain('/checkout');
    expect(sampled).toContain('/orders');
  });

  test('prepends spectorBaseUrl to leading-slash routes in ui_plan and uses per-route route_sources', () => {
    const diff = makeDiff(['web/app/pages/baca.vue'], ['web/app/app.vue', 'web/app/pages/baca.vue']);
    const layers: LayerResult[] = [
      {
        engine: 'strata',
        status: 'PASS',
        duration_ms: 5,
        findings: [],
        limitations: [],
        metadata: {
          affected_routes: ['/baca'],
          route_sources: { '/baca': ['web/app/pages/baca.vue'] },
        },
      },
    ];
    const res = correlateCrossEngineDrift(diff, layers, { spectorBaseUrl: 'http://localhost:3000/' });
    expect(res.ui_plan[0]?.route).toBe('http://localhost:3000/baca');
    expect(res.ui_plan[0]?.source_files).toEqual(['web/app/pages/baca.vue']);
  });
});

test('correlates a root endpoint and preserves method and non-root matching', () => {
  const status = { status: 'PASS' as const, duration_ms: 0, findings: [], limitations: [] };
  const changes = ['/', '/health'].map(path => ({ method: 'GET', path, breaking: true, change_code: 'TEST', detail: 'Changed response' }));
  const result = correlateCrossEngineDrift(makeDiff(['openapi.yml']), [
    { ...status, engine: 'openapi', metadata: { endpoint_changes: changes } },
    { ...status, engine: 'strata', metadata: { flows: [
      { file: 'root.ts', method: 'GET', url: '/?mode=check' },
      { file: 'post.ts', method: 'POST', url: '/' },
      { file: 'health.ts', method: 'GET', url: '/health' },
      { file: 'fragment.ts', method: 'GET', url: '#anchor' },
    ] } },
  ]);
  expect(result.findings.filter(f => f.code === 'FE_BE_CONTRACT_DRIFT').map(f => f.file).sort()).toEqual(['health.ts', 'root.ts']);
});

test('correlator preserves service identity across origins and flags ambiguous cross-origin matches as warnings', () => {
  const baseLayer = { status: 'PASS' as const, duration_ms: 0, findings: [], limitations: [] };
  const diff = makeDiff(['openapi.yml']);

  // 1. Declared server_urls: partner API with identical GET /products must NOT trigger blocking drift, while internal caller DOES.
  const scoped = correlateCrossEngineDrift(diff, [
    {
      ...baseLayer,
      engine: 'openapi',
      metadata: {
        endpoint_changes: [
          {
            method: 'GET',
            path: '/products',
            change_code: 'RESPONSE_PROPERTY_REMOVED',
            breaking: true,
            detail: 'inStock removed',
            spec_file: 'openapi.yml',
            server_urls: ['https://api.internal.test'],
          },
        ],
      },
    },
    {
      ...baseLayer,
      engine: 'strata',
      metadata: {
        flows: [
          { file: 'src/partnerClient.ts', method: 'GET', url: 'https://partner.example.com/products' },
          { file: 'src/internalClient.ts', method: 'GET', url: 'https://api.internal.test/products' },
        ],
      },
    },
  ]);
  const scopedDrift = scoped.findings.filter((f) => f.code === 'FE_BE_CONTRACT_DRIFT');
  expect(scopedDrift.length).toBe(1);
  expect(scopedDrift[0]?.file).toBe('src/internalClient.ts');
  expect(scopedDrift[0]?.severity).toBe('blocking');

  // 2. No server_urls and no configured service_origins: cross-origin match is downgraded to warning candidate.
  const ambiguous = correlateCrossEngineDrift(diff, [
    {
      ...baseLayer,
      engine: 'openapi',
      metadata: {
        endpoint_changes: [
          { method: 'GET', path: '/products', change_code: 'RESPONSE_PROPERTY_REMOVED', breaking: true, detail: 'inStock removed' },
        ],
      },
    },
    {
      ...baseLayer,
      engine: 'strata',
      metadata: {
        flows: [{ file: 'src/partnerClient.ts', method: 'GET', url: 'https://partner.example.com/products' }],
      },
    },
  ]);
  expect(ambiguous.findings[0]?.code).toBe('FE_BE_CONTRACT_DRIFT');
  expect(ambiguous.findings[0]?.severity).toBe('warning');
  expect(ambiguous.findings[0]?.title).toContain('Ambiguous candidate');

  // 3. Server URL with custom proxy base path (/gateway/v2) still matches internal caller.
  const proxied = correlateCrossEngineDrift(diff, [
    {
      ...baseLayer,
      engine: 'openapi',
      metadata: {
        endpoint_changes: [
          {
            method: 'GET',
            path: '/products',
            change_code: 'RESPONSE_PROPERTY_REMOVED',
            breaking: true,
            detail: 'inStock removed',
            server_urls: ['https://api.internal.test/gateway/v2'],
          },
        ],
      },
    },
    {
      ...baseLayer,
      engine: 'strata',
      metadata: {
        flows: [{ file: 'src/proxyClient.ts', method: 'GET', url: 'https://api.internal.test/gateway/v2/products' }],
      },
    },
  ]);
  expect(proxied.findings[0]?.severity).toBe('blocking');
  expect(proxied.findings[0]?.file).toBe('src/proxyClient.ts');
});

test('correlator avoids false positives on prefixed healthcheck paths and enriches remediation with spec file', () => {
  const baseLayer = { status: 'PASS' as const, duration_ms: 0, findings: [], limitations: [] };
  const diff = makeDiff(['api/openapi.yml']);

  const result = correlateCrossEngineDrift(diff, [
    {
      ...baseLayer,
      engine: 'openapi',
      metadata: {
        endpoint_changes: [
          {
            method: 'GET',
            path: '/health',
            change_code: 'RESPONSE_PROPERTY_REMOVED',
            breaking: true,
            detail: 'uptime removed',
            spec_file: 'api/openapi.yml',
          },
          {
            method: 'POST',
            path: '/orders/',
            change_code: 'REQUEST_BODY_CHANGED',
            breaking: true,
            detail: 'currency required',
            spec_file: 'api/openapi.yml',
          },
        ],
      },
    },
    {
      ...baseLayer,
      engine: 'strata',
      metadata: {
        flows: [
          { file: 'src/nestedHealth.ts', method: 'GET', url: '/api/v1/health' },
          { file: 'src/ordersClient.ts', method: 'POST', url: '/api/orders' },
        ],
      },
    },
  ]);

  const drift = result.findings.filter((f) => f.code === 'FE_BE_CONTRACT_DRIFT');
  expect(drift.map((d) => d.file)).toEqual(['src/ordersClient.ts']);
  expect(drift[0]?.remediation).toContain("in 'api/openapi.yml'");
});

test('correlator does not let an ambiguous external-origin warning suppress a blocking relative call in the same file', () => {
  const baseLayer = { status: 'PASS' as const, duration_ms: 0, findings: [], limitations: [] };
  const diff = makeDiff(['openapi.yaml']);

  const result = correlateCrossEngineDrift(diff, [
    {
      ...baseLayer,
      engine: 'openapi',
      metadata: {
        endpoint_changes: [
          { method: 'GET', path: '/api/users', change_code: 'RESPONSE_PROPERTY_REMOVED', breaking: true, detail: 'removed' },
        ],
      },
    },
    {
      ...baseLayer,
      engine: 'strata',
      metadata: {
        flows: [
          { file: 'src/usersClient.ts', method: 'GET', url: 'https://external.example/api/users' },
          { file: 'src/usersClient.ts', method: 'GET', url: '/api/users' },
        ],
      },
    },
  ]);

  const drift = result.findings.filter((f) => f.code === 'FE_BE_CONTRACT_DRIFT');
  expect(drift.some((f) => f.severity === 'warning')).toBe(true);
  expect(drift.some((f) => f.severity === 'blocking')).toBe(true);
});
