import { describe, expect, it } from 'bun:test';
import type { LayerResult } from '../../src/core/adapters/types';
import type { GitDiffSnapshot } from '../../src/core/foundation/git-diff';
import { correlateCrossEngineDrift } from '../../src/core/verification/correlator';

function makeMockDiff(changedPaths: string[]): GitDiffSnapshot {
  return {
    repo_root: '/tmp/repo',
    base_ref: 'HEAD~1',
    base_sha: 'a'.repeat(40),
    candidate: 'HEAD',
    candidate_sha: 'b'.repeat(40),
    diff_fingerprint: 'c'.repeat(64),
    changed_files: changedPaths.map((p) => ({ path: p, status: 'M' as const })),
    buckets: {
      ui_files: [],
      backend_files: [],
      openapi_files: changedPaths.filter((p) => p.includes('openapi')),
      test_files: changedPaths.filter((p) => /\.test\.ts$/.test(p)),
      other_files: [],
    },
    unborn_head: false,
  };
}

describe('correlateCrossEngineDrift COVERAGE_GAP', () => {
  it('emits warning COVERAGE_GAP when a new OpenAPI endpoint has no test changes and no matching UI flow/route', () => {
    const diff = makeMockDiff(['openapi.json']);
    const openapiLayer: LayerResult = {
      engine: 'openapi',
      status: 'PASS',
      duration_ms: 10,
      findings: [],
      limitations: [],
      metadata: {
        endpoint_changes: [
          {
            method: 'POST',
            path: '/orders',
            change_code: 'ENDPOINT_ADDED',
            breaking: false,
            detail: 'Endpoint POST /orders was added.',
            spec_file: 'openapi.json',
          },
        ],
      },
    };
    const res = correlateCrossEngineDrift(diff, [openapiLayer]);
    const gaps = res.findings.filter((f) => f.code === 'COVERAGE_GAP');
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.severity).toBe('warning');
    expect(gaps[0]!.title).toContain('POST /orders');
  });

  it('does not emit COVERAGE_GAP when a test file changed in the same diff', () => {
    const diff = makeMockDiff(['openapi.json', 'tests/orders.test.ts']);
    const openapiLayer: LayerResult = {
      engine: 'openapi',
      status: 'PASS',
      duration_ms: 10,
      findings: [],
      limitations: [],
      metadata: {
        endpoint_changes: [
          {
            method: 'POST',
            path: '/orders',
            change_code: 'ENDPOINT_ADDED',
            breaking: false,
            detail: 'Endpoint POST /orders was added.',
            spec_file: 'openapi.json',
          },
        ],
      },
    };
    const res = correlateCrossEngineDrift(diff, [openapiLayer]);
    expect(res.findings.some((f) => f.code === 'COVERAGE_GAP')).toBe(false);
  });

  it('does not emit COVERAGE_GAP when a matching UI outbound flow exists', () => {
    const diff = makeMockDiff(['openapi.json']);
    const openapiLayer: LayerResult = {
      engine: 'openapi',
      status: 'PASS',
      duration_ms: 10,
      findings: [],
      limitations: [],
      metadata: {
        endpoint_changes: [
          {
            method: 'POST',
            path: '/orders',
            change_code: 'ENDPOINT_ADDED',
            breaking: false,
            detail: 'Endpoint POST /orders was added.',
            spec_file: 'openapi.json',
          },
        ],
      },
    };
    const strataLayer: LayerResult = {
      engine: 'strata',
      status: 'PASS',
      duration_ms: 10,
      findings: [],
      limitations: [],
      metadata: {
        flows: [{ file: 'src/api/orders.ts', method: 'POST', url: '/api/orders' }],
      },
    };
    const res = correlateCrossEngineDrift(diff, [openapiLayer, strataLayer]);
    expect(res.findings.some((f) => f.code === 'COVERAGE_GAP')).toBe(false);
  });
});
