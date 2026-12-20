import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { openapiAdapter, prioritizeFilesByBlastRadius, septumAdapter, strataAdapter, type AdapterRuntime } from '../../src/core/adapters';
import { closePooledMcpSessions, createDefaultAdapterRuntime, getPooledMcpSessionCount } from '../../src/core/adapters/mcp-stdio-client';
import {
  closeInProcessBridges,
  getInProcessSessionCount,
  runSeptumInProcessSession,
  runStrataInProcessSession,
} from '../../src/core/adapters/in-process-bridge';
import { extractRelativeRefPaths } from '../../src/core/adapters/openapi';
import { evaluateSpectorLayer, normalizeSpectorEvidence, validateSpectorEvidenceTarget } from '../../src/core/adapters/spector';
import type { GitDiffSnapshot } from '../../src/core/foundation/git-diff';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-adapters-'));
  tempDirs.push(dir);
  return dir;
}

function makeDiff(root: string, overrides: Partial<GitDiffSnapshot> = {}): GitDiffSnapshot {
  return {
    workspace_root: root,
    repo_root: root,
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'b'.repeat(64),
    changed_files: [{ path: 'src/app.ts', status: 'M', added_lines: 3, removed_lines: 1 }],
    buckets: {
      ui_files: [],
      js_ts_files: ['src/app.ts'],
      backend_files: ['src/app.ts'],
      openapi_files: [],
      test_files: [],
      config_files: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Engine adapters', () => {
  test('septumAdapter skips when .septum/septum.db is absent', () => {
    const dir = createTempDir();
    expect(septumAdapter.shouldRun(makeDiff(dir))).toBe(false);
  });

  test('septumAdapter maps new_violations to FAIL and SQLITE_BUSY to UNKNOWN', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');

    const failRuntime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/septum',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'septum_boundary') {
              if (args.scope === 'working_tree' && args.snapshot !== undefined) {
                throw new Error('snapshot must not be passed with scope=working_tree');
              }
              return {
                text: JSON.stringify({
                  status: 'rejected',
                  new_violations: [
                    { rule: 'forbidden_dependency', source_file: 'src/app.ts', target_file: 'src/secret.ts', message: 'Forbidden cross-domain import' },
                  ],
                }),
              };
            }
            if (name === 'septum_symbol' && args.action === 'locate') {
              return { text: JSON.stringify({ candidates: [{ name: 'run', kind: 'function' }] }) };
            }
            return { text: JSON.stringify({ call_sites: [{ file: 'src/caller.ts', caller: 'run' }], import_dependents: [] }) };
          },
        }),
    };

    const failRes = await septumAdapter.execute({ diff: makeDiff(dir), runtime: failRuntime, mode: 'plan' });
    expect(failRes.status).toBe('FAIL');
    expect(failRes.findings[0]?.code).toBe('BOUNDARY_VIOLATION');
    expect((failRes.metadata?.consumers as Array<{ consumer_file: string }>)[0]?.consumer_file).toBe('src/caller.ts');

    const busyRuntime: AdapterRuntime = {
      ...failRuntime,
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async () => ({ isError: true, text: 'SQLITE_BUSY: database is locked' }),
        }),
    };
    const busyRes = await septumAdapter.execute({ diff: makeDiff(dir), runtime: busyRuntime });
    expect(busyRes.status).toBe('UNKNOWN');
    expect(busyRes.findings[0]?.code).toBe('ENGINE_INDEX_BUSY');
  });

  test('strataAdapter extracts clones, flows, consumers, and affected_routes', async () => {
    const dir = createTempDir();
    const diff = makeDiff(dir, {
      changed_files: [{ path: 'src/components/Cart.vue', status: 'M', added_lines: 4, removed_lines: 1 }],
      buckets: {
        ui_files: ['src/components/Cart.vue'],
        js_ts_files: ['src/components/Cart.vue'],
        backend_files: [],
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });

    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/strata',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:1:abc12345', data: {} }) };
            }
            if (name === 'map_workspace' && args.view === 'health') {
              return {
                text: JSON.stringify({
                  data: {
                    duplicateCandidates: [{ file: 'src/components/Cart.vue', duplicateFile: 'src/components/MiniCart.vue' }],
                    templateClones: [],
                    circularDependencies: [],
                    stateCouplingHotspots: [],
                  },
                }),
              };
            }
            if (name === 'map_workspace' && args.view === 'routes') {
              return { text: JSON.stringify({ data: { routes: [{ file: 'src/pages/Checkout.vue', route: '/checkout' }] } }) };
            }
            if (name === 'map_workspace' && args.view === 'flows') {
              return { text: JSON.stringify({ data: { flows: [{ file: 'src/api/client.ts', method: 'POST', url: '/orders' }] } }) };
            }
            if (name === 'inspect_file') {
              return { text: JSON.stringify({ data: { boundaries: [] } }) };
            }
            if (name === 'query_graph' && args.query === 'impact') {
              return {
                text: JSON.stringify({
                  omissions: [{ code: 'DYNAMIC_SPREAD', filePath: 'src/pages/Checkout.vue' }],
                  data: { nodes: [{ file: 'src/pages/Checkout.vue', edgeKind: 'renders' }] },
                }),
              };
            }
            if (name === 'query_graph' && args.query === 'component_tree') {
              return { text: JSON.stringify({ data: { nodes: [{ file: 'src/pages/Checkout.vue', nodeKind: 'route' }] } }) };
            }
            return { text: '{}' };
          },
        }),
    };

    const res = await strataAdapter.execute({ diff, runtime, mode: 'plan' });
    expect(res.status).toBe('PASS');
    expect(res.metadata?.affected_routes).toEqual(['/checkout']);
    expect((res.metadata?.clones as Array<{ file_b: string }>)[0]?.file_b).toBe('src/components/MiniCart.vue');
    expect((res.metadata?.consumers as Array<{ omission?: string }>)[0]?.omission).toBe('DYNAMIC_SPREAD');
  });

  test('openapiAdapter flags breaking changes using base worktree isolation', async () => {
    const dir = createTempDir();
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: API\n  version: 1.0.0\npaths:\n  /orders:\n    post:\n      responses:\n        "200":\n          description: ok\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: API\n  version: 2.0.0\npaths: {}\n');

    const diff = makeDiff(dir, {
      base_sha: baseSha,
      changed_files: [{ path: 'openapi.yml', status: 'M', added_lines: 1, removed_lines: 5 }],
      buckets: {
        ui_files: [],
        js_ts_files: [],
        backend_files: [],
        openapi_files: ['openapi.yml'],
        test_files: [],
        config_files: [],
      },
    });

    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/openapi-mcp',
      withMcpSession: async () => { throw new Error('unused'); },
      runCommand: async (_cmd, args) => {
        if (args[0] === 'check') {
          return { exit_code: 0, stdout: JSON.stringify({ issues: [] }), stderr: '' };
        }
        return {
          exit_code: 1,
          stdout: JSON.stringify({
            hasBreakingChanges: true,
            breaking: [{ classification: 'breaking', endpoint: 'POST /orders', code: 'ENDPOINT_REMOVED', message: 'Endpoint POST /orders removed' }],
            nonBreaking: [{ classification: 'non_breaking', endpoint: 'GET /orders', code: 'ENDPOINT_ADDED', message: 'Endpoint GET /orders added' }],
          }),
          stderr: '',
        };
      },
    };

    const res = await openapiAdapter.execute({ diff, runtime });
    expect(res.status).toBe('FAIL');
    expect(res.findings[0]?.code).toBe('API_BREAKING_CHANGE');
    expect(res.findings[0]?.id).toBe('openapi:breaking:openapi.yml:POST:/orders:ENDPOINT_REMOVED');
    expect(res.findings[0]?.title).toContain('POST /orders');
    const epChanges = res.metadata?.endpoint_changes as Array<{ method: string; path: string; breaking: boolean }>;
    expect(epChanges).toEqual([
      expect.objectContaining({ method: 'POST', path: '/orders', breaking: true }),
      expect.objectContaining({ method: 'GET', path: '/orders', breaking: false }),
    ]);

    // Crash on openapi-mcp diff (non-zero exit with empty stdout) must yield UNKNOWN, not PASS
    const crashRuntime: AdapterRuntime = {
      ...runtime,
      runCommand: async (_cmd, args) => {
        if (args[0] === 'check') return { exit_code: 0, stdout: JSON.stringify({ issues: [] }), stderr: '' };
        return { exit_code: 2, stdout: '', stderr: 'unexpected crash' };
      },
    };
    const crashRes = await openapiAdapter.execute({ diff, runtime: crashRuntime });
    expect(crashRes.status).toBe('UNKNOWN');
    expect(crashRes.findings[0]?.code).toBe('ENGINE_EXECUTION_FAILED');
  });

  test('spector normalization & evaluation distinguish PENDING, PASS, and FAIL', () => {
    expect(() => normalizeSpectorEvidence({ route: '', status: 'PASS' })).toThrow();
    const uiPlan = [{ route: '/checkout', source_files: ['Cart.vue'], suggested_checks: ['spector_diagnose' as const], reason: 'changed' }];

    const pending = evaluateSpectorLayer(uiPlan, [], false);
    expect(pending.status).toBe('WARN');
    expect(pending.findings[0]?.code).toBe('UI_VERIFICATION_PENDING');

    const pendingStrict = evaluateSpectorLayer(uiPlan, [], true);
    expect(pendingStrict.status).toBe('FAIL');

    const passed = evaluateSpectorLayer(uiPlan, [normalizeSpectorEvidence({ route: '/checkout', status: 'PASS' })], true);
    expect(passed.status).toBe('PASS');
  });

  test('Spector binds a concrete URL to the exact dynamic plan target and origin', () => {
    const route = 'http://localhost:3000/products/[sku]';
    const other = 'http://localhost:3000/orders/[id]';
    const uiPlan = [route, other].map((route) => ({ route, source_files: [], suggested_checks: [], reason: 'changed' }));
    const sample = normalizeSpectorEvidence({
      route: 'http://localhost:3000/products/mug/?variant=large#stock',
      planned_route: route,
      status: 'PASS',
    });
    expect(() => validateSpectorEvidenceTarget(sample, uiPlan)).not.toThrow();
    expect(() => validateSpectorEvidenceTarget({ ...sample, planned_route: '/products/[sku]' }, uiPlan)).toThrow('exact target');
    expect(() => validateSpectorEvidenceTarget({ ...sample, planned_route: '/products/[sku]' }, [
      { ...uiPlan[0]!, route: '/products/[sku]' },
    ])).not.toThrow();
    expect(evaluateSpectorLayer(uiPlan, [sample], true).metadata).toEqual({
      verified_routes: [route],
      pending_routes: [other],
    });

    for (const route of [
      '/products/mug',
      'http://localhost:3001/products/mug',
      'https://localhost:3000/products/mug',
      'http://user@localhost:3000/products/mug',
      'http://localhost:3000/orders/mug',
      'http://localhost:3000/products/',
      'http://localhost:3000/products/mug/extra',
      'http://localhost:3000/products/[sku]',
      'http://localhost:3000/products/%5Bsku%5D',
      'http://localhost:3000/products/mug%2Fextra',
      'http://localhost:3000/products/%zz',
    ]) {
      expect(() => validateSpectorEvidenceTarget({ ...sample, route }, uiPlan)).toThrow('concrete HTTP(S) URL');
    }
    const oldTemplateEvidence = normalizeSpectorEvidence({ route, status: 'PASS' });
    expect(() => validateSpectorEvidenceTarget(oldTemplateEvidence, uiPlan)).toThrow('concrete Chrome URL');
    expect(evaluateSpectorLayer(uiPlan, [oldTemplateEvidence], true).metadata?.pending_routes).toEqual([route, other]);

    const failed = { ...sample, route: 'http://localhost:3000/products/lamp', status: 'FAIL' as const };
    const result = evaluateSpectorLayer([uiPlan[0]!], [sample, failed], true);
    expect(result.status).toBe('FAIL');
    expect(result.findings.map((finding) => finding.code)).toEqual(['UI_REGRESSION_DETECTED']);
  });

  test('Spector blocks bare <dev-route-for-changed-ui> placeholder PASS and requires concrete URL + screenshot', () => {
    const placeholder = '<dev-route-for-changed-ui>';
    const uiPlan = [{ route: placeholder, source_files: ['src/App.vue'], suggested_checks: [], reason: 'unmapped' }];

    const barePass = normalizeSpectorEvidence({ route: placeholder, status: 'PASS' });
    expect(() => validateSpectorEvidenceTarget(barePass, uiPlan)).toThrow(/Cannot verify placeholder/);
    const pendingRes = evaluateSpectorLayer(uiPlan, [barePass], true);
    expect(pendingRes.status).toBe('FAIL');
    expect(pendingRes.findings[0]?.code).toBe('UI_VERIFICATION_PENDING');
    expect(pendingRes.metadata?.pending_routes).toEqual([placeholder]);

    const noScreenshotPass = normalizeSpectorEvidence({
      route: 'http://localhost:3000/dashboard',
      planned_route: placeholder,
      status: 'PASS',
    });
    expect(() => validateSpectorEvidenceTarget(noScreenshotPass, uiPlan)).toThrow(/screenshot_paths/);
    expect(evaluateSpectorLayer(uiPlan, [noScreenshotPass], true).status).toBe('FAIL');

    const wrongOriginPass = normalizeSpectorEvidence({
      route: 'http://localhost:4000/dashboard',
      planned_route: placeholder,
      status: 'PASS',
      screenshot_paths: ['artifacts/dash.png'],
    });
    expect(() => validateSpectorEvidenceTarget(wrongOriginPass, uiPlan, 'http://localhost:3000')).toThrow(/does not match configured/);

    const validPass = normalizeSpectorEvidence({
      route: 'http://localhost:3000/dashboard',
      planned_route: placeholder,
      status: 'PASS',
      screenshot_paths: ['artifacts/dash.png'],
    });
    expect(() => validateSpectorEvidenceTarget(validPass, uiPlan, 'http://localhost:3000')).not.toThrow();
    const verifiedRes = evaluateSpectorLayer(uiPlan, [validPass], true, 'http://localhost:3000');
    expect(verifiedRes.status).toBe('PASS');
    expect(verifiedRes.metadata?.verified_routes).toEqual([placeholder]);
    expect(verifiedRes.metadata?.evidence_provenance).toEqual([
      { route: 'http://localhost:3000/dashboard', planned_route: placeholder, provenance: 'browser_artifact' },
    ]);

    const concreteFailNoShot = normalizeSpectorEvidence({
      route: 'http://localhost:3000/dashboard',
      planned_route: placeholder,
      status: 'FAIL',
      console_errors: ['TypeError: x is undefined'],
    });
    expect(() => validateSpectorEvidenceTarget(concreteFailNoShot, uiPlan)).not.toThrow();
    expect(evaluateSpectorLayer(uiPlan, [concreteFailNoShot], true).status).toBe('FAIL');
  });

  test('strataAdapter fails closed (UNKNOWN) on health/flows/inspect errors and flags diff truncation', async () => {
    const dir = createTempDir();
    const files = Array.from({ length: 14 }, (_, i) => `src/file${i}.ts`);
    const diff = makeDiff(dir, {
      changed_files: files.map((path) => ({ path, status: 'M', added_lines: 1, removed_lines: 0 })),
      buckets: {
        ui_files: [],
        js_ts_files: files,
        backend_files: files,
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });

    const healthErrorRuntime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/strata',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:1:abc', data: {} }) };
            }
            if (name === 'map_workspace' && args.view === 'health') {
              return { isError: true, text: 'SQLITE_BUSY: database is locked' };
            }
            return { text: JSON.stringify({ data: {} }) };
          },
        }),
    };

    const healthFail = await strataAdapter.execute({ diff, runtime: healthErrorRuntime });
    expect(healthFail.status).toBe('UNKNOWN');
    expect(healthFail.findings[0]?.code).toBe('ENGINE_INDEX_BUSY');

    const partialRuntime: AdapterRuntime = {
      ...healthErrorRuntime,
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:1:abc', data: {} }) };
            }
            if (name === 'query_graph' && args.query === 'impact' && (args.target as { file_path?: string })?.file_path === 'src/file0.ts') {
              return { isError: true, text: 'parse failure' };
            }
            return { text: JSON.stringify({ data: {} }) };
          },
        }),
    };

    const partialRes = await strataAdapter.execute({
      diff,
      runtime: partialRuntime,
      mode: 'plan',
    });
    expect(partialRes.status).toBe('UNKNOWN');
    expect(partialRes.limitations).toContain('strata_plan_impact_truncated');
    expect(partialRes.limitations).toContain('strata_partial_file_inspection_failed');

    expect(
      prioritizeFilesByBlastRadius([
        'apps/fe-1/components/Button.vue',
        'apps/fe-1/pages/Checkout.vue',
        'packages/shared/pricing.ts',
      ]),
    ).toEqual([
      'packages/shared/pricing.ts',
      'apps/fe-1/pages/Checkout.vue',
      'apps/fe-1/components/Button.vue',
    ]);
  });

  test('septumAdapter inspects multiple symbols per file and deduplicates consumers', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');

    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/septum',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'septum_boundary') {
              return { text: JSON.stringify({ status: 'approved', new_violations: [] }) };
            }
            if (name === 'septum_symbol' && args.action === 'locate') {
              return {
                text: JSON.stringify({
                  candidates: [
                    { name: 'firstFn', kind: 'function' },
                    { name: 'secondFn', kind: 'function' },
                  ],
                }),
              };
            }
            if (name === 'septum_symbol' && args.action === 'impact' && args.query === 'secondFn') {
              return { text: JSON.stringify({ call_sites: [{ file: 'src/secondConsumer.ts', caller: 'useSecond' }] }) };
            }
            return { text: JSON.stringify({ call_sites: [] }) };
          },
        }),
    };

    const res = await septumAdapter.execute({ diff: makeDiff(dir), runtime, mode: 'plan' });
    expect(res.status).toBe('PASS');
    expect((res.metadata?.consumers as Array<{ consumer_file: string }>).map((c) => c.consumer_file)).toEqual([
      'src/secondConsumer.ts',
    ]);
  });

  test('openapiAdapter checks candidate_sha snapshot instead of dirty working tree', async () => {
    const dir = createTempDir();
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: API\n  version: 1.0.0\npaths: {}\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: API\n  version: 2.0.0\npaths: {}\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'candidate'], { cwd: dir, stdio: 'ignore' });
    const candSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // Dirty working tree should NOT be what `check` inspects when candidate_sha is set
    writeFileSync(join(dir, 'openapi.yml'), 'corrupt-working-tree-content\n');

    const diff = makeDiff(dir, {
      base_sha: baseSha,
      candidate: candSha,
      candidate_sha: candSha,
      changed_files: [{ path: 'openapi.yml', status: 'M', added_lines: 1, removed_lines: 1 }],
      buckets: {
        ui_files: [],
        js_ts_files: [],
        backend_files: [],
        openapi_files: ['openapi.yml'],
        test_files: [],
        config_files: [],
      },
    });

    let checkedContent = '';
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/openapi-mcp',
      withMcpSession: async () => { throw new Error('unused'); },
      runCommand: async (_cmd, args) => {
        if (args[0] === 'check') {
          const rootIdx = args.indexOf('--root');
          const checkRoot = args[rootIdx + 1]!;
          checkedContent = await Bun.file(join(checkRoot, 'openapi.yml')).text();
          return { exit_code: 0, stdout: JSON.stringify({ issues: [] }), stderr: '' };
        }
        return { exit_code: 0, stdout: JSON.stringify({ breaking: [], nonBreaking: [] }), stderr: '' };
      },
    };

    const res = await openapiAdapter.execute({ diff, runtime });
    expect(res.status).toBe('PASS');
    expect(checkedContent).toContain('version: 2.0.0');
    expect(checkedContent).not.toContain('corrupt-working-tree-content');
  });

  test('openapiAdapter extracts only transitive $ref closure without full-repo walk or path traversal', async () => {
    expect(
      extractRelativeRefPaths(
        `
openapi: 3.0.3
# $ref: './should-be-ignored-comment.yml'
components:
  schemas:
    Order:
      $ref: >
        ./schemas/order.yml#/components/schemas/Order
    Error:
      $ref: "../common/error.json"
    Local:
      $ref: '#/components/schemas/Local'
    External:
      $ref: 'https://example.com/ext.yml'
    Escape:
      $ref: '../../../etc/passwd'
        `,
        'services/api/openapi.yml',
      ),
    ).toEqual(['services/api/schemas/order.yml', 'services/common/error.json']);

    const dir = createTempDir();
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });

    mkdirSync(join(dir, 'apps/fe-1/locales'), { recursive: true });
    writeFileSync(join(dir, 'apps/fe-1/locales/en.json'), '{"unrelated": true}\n');
    mkdirSync(join(dir, 'services/api/schemas'), { recursive: true });
    writeFileSync(join(dir, 'services/api/schemas/order.yml'), 'type: object\nproperties:\n  id:\n    type: string\n');
    writeFileSync(
      join(dir, 'services/api/openapi.yml'),
      'openapi: 3.0.3\ninfo:\n  title: Mono\n  version: 1.0.0\npaths: {}\ncomponents:\n  schemas:\n    Order:\n      $ref: "./schemas/order.yml"\n',
    );
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    writeFileSync(
      join(dir, 'services/api/openapi.yml'),
      'openapi: 3.0.3\ninfo:\n  title: Mono\n  version: 2.0.0\npaths: {}\ncomponents:\n  schemas:\n    Order:\n      $ref: "./schemas/order.yml"\n',
    );

    const diff = makeDiff(dir, {
      base_sha: baseSha,
      changed_files: [{ path: 'services/api/openapi.yml', status: 'M', added_lines: 1, removed_lines: 1 }],
      buckets: {
        ui_files: [],
        js_ts_files: [],
        backend_files: [],
        openapi_files: ['services/api/openapi.yml'],
        test_files: [],
        config_files: [],
      },
    });

    let baseRefExists = false;
    let targetRefExists = false;
    let unrelatedCopied = true;

    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/openapi-mcp',
      withMcpSession: async () => { throw new Error('unused'); },
      runCommand: async (_cmd, args) => {
        if (args[0] === 'diff') {
          const rootIdx = args.indexOf('--root');
          const sandbox = args[rootIdx + 1]!;
          baseRefExists = existsSync(join(sandbox, 'base/services/api/schemas/order.yml'));
          targetRefExists = existsSync(join(sandbox, 'target/services/api/schemas/order.yml'));
          unrelatedCopied = existsSync(join(sandbox, 'base/apps/fe-1/locales/en.json'));
          return { exit_code: 0, stdout: JSON.stringify({ breaking: [], nonBreaking: [] }), stderr: '' };
        }
        return { exit_code: 0, stdout: JSON.stringify({ issues: [] }), stderr: '' };
      },
    };

    const res = await openapiAdapter.execute({ diff, runtime });
    expect(res.status).toBe('PASS');
    expect(baseRefExists).toBe(true);
    expect(targetRefExists).toBe(true);
    expect(unrelatedCopied).toBe(false);
  });

  test('strataAdapter verify mode is pure O(1) without inspect_file or query_graph(impact), skips component_tree for direct routes, and paginates flows', async () => {
    const dir = createTempDir();
    const diff = makeDiff(dir, {
      changed_files: [{ path: 'src/pages/Checkout.vue', status: 'M', added_lines: 2, removed_lines: 1 }],
      buckets: {
        ui_files: ['src/pages/Checkout.vue'],
        js_ts_files: ['src/pages/Checkout.vue'],
        backend_files: [],
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });

    const calledTools: string[] = [];
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/strata',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            calledTools.push(`${name}:${String(args.view ?? args.query ?? '')}`);
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:2:ok', data: {} }) };
            }
            if (name === 'map_workspace' && args.view === 'routes') {
              return { text: JSON.stringify({ data: { routes: [{ file: 'src/pages/Checkout.vue', route: '/checkout' }] } }) };
            }
            if (name === 'map_workspace' && args.view === 'flows') {
              if (!args.cursor) {
                return {
                  text: JSON.stringify({
                    data: { flows: [{ file: 'src/api/a.ts', method: 'GET', url: '/orders' }] },
                    pagination: { nextCursor: 'o_1' },
                  }),
                };
              }
              return {
                text: JSON.stringify({
                  data: { flows: [{ file: 'src/api/b.ts', method: 'POST', url: '/payments' }] },
                  pagination: { nextCursor: null },
                }),
              };
            }
            return { text: JSON.stringify({ data: {} }) };
          },
        }),
    };

    const res = await strataAdapter.execute({ diff, runtime, mode: 'verify' });
    expect(res.status).toBe('PASS');
    expect(calledTools.some((c) => c.startsWith('inspect_file'))).toBe(false);
    expect(calledTools.some((c) => c.startsWith('query_graph'))).toBe(false);
    expect((res.metadata?.flows as Array<{ url: string }>).map((f) => f.url)).toEqual(['/orders', '/payments']);
    expect(res.metadata?.affected_routes).toEqual(['/checkout']);
  });

  test('septumAdapter verify mode is pure 1-call O(1) using scope=all on committed candidate_sha', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');

    const diff = makeDiff(dir, {
      candidate: 'c'.repeat(40),
      candidate_sha: 'c'.repeat(40),
    });

    let seenBoundaryArgs: Record<string, unknown> = {};
    let symbolCalls = 0;
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/septum',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'septum_boundary') {
              seenBoundaryArgs = args;
              return { text: JSON.stringify({ status: 'approved', new_violations: [] }) };
            }
            symbolCalls += 1;
            return { text: JSON.stringify({ candidates: [] }) };
          },
        }),
    };

    const res = await septumAdapter.execute({ diff, runtime, mode: 'verify' });
    expect(res.status).toBe('PASS');
    expect(seenBoundaryArgs.scope).toBe('all');
    expect(seenBoundaryArgs.max_bytes).toBe(524_288);
    expect(symbolCalls).toBe(0);
  });

  test('openapiAdapter triggers on child $ref schema edits even when root openapi.yml is untouched', async () => {
    const dir = createTempDir();
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });

    mkdirSync(join(dir, 'services/api/schemas'), { recursive: true });
    writeFileSync(join(dir, 'services/api/schemas/order.yml'), 'type: object\nrequired: [id]\nproperties:\n  id:\n    type: string\n');
    writeFileSync(
      join(dir, 'services/api/openapi.yml'),
      'openapi: 3.0.3\ninfo:\n  title: Mono\n  version: 1.0.0\npaths: {}\ncomponents:\n  schemas:\n    Order:\n      $ref: "./schemas/order.yml"\n',
    );
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // Edit ONLY the child $ref schema file (not services/api/openapi.yml)
    writeFileSync(join(dir, 'services/api/schemas/order.yml'), 'type: object\nrequired: [id, currency]\nproperties:\n  id:\n    type: string\n  currency:\n    type: string\n');

    const diff = makeDiff(dir, {
      base_sha: baseSha,
      changed_files: [{ path: 'services/api/schemas/order.yml', status: 'M', added_lines: 2, removed_lines: 1 }],
      buckets: {
        ui_files: [],
        js_ts_files: [],
        backend_files: [],
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });

    expect(openapiAdapter.shouldRun(diff)).toBe(true);

    let diffedTargetSpec = '';
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/openapi-mcp',
      withMcpSession: async () => { throw new Error('unused'); },
      runCommand: async (_cmd, args) => {
        if (args[0] === 'diff') {
          diffedTargetSpec = args[2] ?? '';
          return {
            exit_code: 1,
            stdout: JSON.stringify({
              breaking: [{ method: 'POST', path: '/orders', code: 'REQUIRED_PROP_ADDED', message: 'currency now required' }],
              nonBreaking: [],
            }),
            stderr: '',
          };
        }
        return { exit_code: 0, stdout: JSON.stringify({ issues: [] }), stderr: '' };
      },
    };

    const res = await openapiAdapter.execute({ diff, runtime });
    expect(res.status).toBe('FAIL');
    expect(diffedTargetSpec).toBe('target/services/api/openapi.yml');
    expect(res.findings[0]?.code).toBe('API_BREAKING_CHANGE');
  });

  test('septumAdapter skips non-backend diffs and forwards scope=staged when candidate=staged', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');

    const nonCodeDiff = makeDiff(dir, {
      changed_files: [
        { path: '.gitignore', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: '.agents/hooks.json', status: 'A', added_lines: 10, removed_lines: 0 },
      ],
      buckets: {
        ui_files: [],
        js_ts_files: [],
        backend_files: [],
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });
    expect(septumAdapter.shouldRun(nonCodeDiff)).toBe(false);

    let capturedScope: unknown;
    const stagedDiff = makeDiff(dir, { candidate: 'staged' });
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/septum',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (_name, args) => {
            capturedScope = args.scope;
            return {
              text: JSON.stringify({
                status: 'unknown',
                message: 'Unresolved import',
                resolution_issues: [{ source: { file: 'src/app.ts', target: 'node:test' }, reason: 'package_not_declared' }],
              }),
            };
          },
        }),
    };

    const res = await septumAdapter.execute({ diff: stagedDiff, runtime, mode: 'verify' });
    expect(capturedScope).toBe('staged');
    expect(res.status).toBe('UNKNOWN');
    expect(res.findings[0]?.id).toBe('septum:unknown:resolution');
    expect(res.findings[0]?.detail).toContain('node:test');
  });

  test('strataAdapter skips CSS from component_tree, maps monorepo urlPath+workspacePath, filters low-conf clones, and reports failing file', async () => {
    const dir = createTempDir();
    const diff = makeDiff(dir, {
      changed_files: [
        { path: 'web/app/assets/main.css', status: 'M', added_lines: 2, removed_lines: 0 },
        { path: 'web/app/pages/baca.vue', status: 'M', added_lines: 3, removed_lines: 1 },
        { path: 'web/app/components/Bad.vue', status: 'M', added_lines: 1, removed_lines: 0 },
      ],
      buckets: {
        ui_files: ['web/app/assets/main.css', 'web/app/pages/baca.vue', 'web/app/components/Bad.vue'],
        js_ts_files: ['web/app/pages/baca.vue', 'web/app/components/Bad.vue'],
        backend_files: [],
        openapi_files: [],
        test_files: [],
        config_files: [],
      },
    });

    const treeQueriedFiles: string[] = [];
    const runtime: AdapterRuntime = {
      resolveBinary: () => '/usr/local/bin/strata',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:3:ok', data: {} }) };
            }
            if (name === 'map_workspace' && args.view === 'health') {
              return {
                text: JSON.stringify({
                  data: {
                    duplicateCandidates: [
                      {
                        relPath: 'app/pages/baca.vue',
                        duplicateRelPath: 'app/pages/login.vue',
                        confidence: 'medium',
                        verifiedSimilarSymbols: [],
                      },
                    ],
                  },
                }),
              };
            }
            if (name === 'map_workspace' && args.view === 'routes') {
              return {
                text: JSON.stringify({
                  data: {
                    routes: [{ relPath: 'app/pages/baca.vue', workspacePath: 'web/app/pages/baca.vue', urlPath: '/baca' }],
                  },
                }),
              };
            }
            if (name === 'map_workspace' && args.view === 'flows') {
              return { text: JSON.stringify({ data: { flows: [] } }) };
            }
            if (name === 'query_graph' && args.query === 'component_tree') {
              const targetFile = (args.target as { file_path: string }).file_path;
              treeQueriedFiles.push(targetFile);
              if (targetFile === 'web/app/components/Bad.vue') {
                return { isError: true, text: '[NOT_FOUND] Indexed file not found: "web/app/components/Bad.vue"' };
              }
              return { text: JSON.stringify({ data: { nodes: [] } }) };
            }
            return { text: '{}' };
          },
        }),
    };

    const res = await strataAdapter.execute({ diff, runtime, mode: 'verify' });
    expect(treeQueriedFiles).not.toContain('web/app/assets/main.css');
    expect(treeQueriedFiles).toContain('web/app/components/Bad.vue');
    expect(res.metadata?.affected_routes).toEqual(['/baca']);
    expect(res.metadata?.clones).toEqual([]);
    const errFinding = res.findings.find((f) => f.code === 'ENGINE_EXECUTION_FAILED');
    expect(errFinding?.file).toBe('web/app/components/Bad.vue');
    expect(errFinding?.detail).toContain('Indexed file not found');
  });

  test('createDefaultAdapterRuntime reuses warm pooled MCP sessions across calls and closes cleanly', async () => {
    const dir = createTempDir();
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });
    const echoScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } }) + '\\n');
        } else if (req.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: String(process.pid) }] } }) + '\\n');
        }
      });
    `;

    try {
      const pid1 = await runtime.withMcpSession(process.execPath, ['-e', echoScript], { cwd: dir }, async (s) => {
        const res = await s.callTool('ping', {});
        return res.text;
      });
      expect(getPooledMcpSessionCount()).toBe(1);

      const pid2 = await runtime.withMcpSession(process.execPath, ['-e', echoScript], { cwd: dir }, async (s) => {
        const res = await s.callTool('ping', {});
        return res.text;
      });
      expect(pid2).toBe(pid1);
      expect(getPooledMcpSessionCount()).toBe(1);
    } finally {
      await closePooledMcpSessions();
    }
    expect(getPooledMcpSessionCount()).toBe(0);
  });

  test('in-process bridge executes strata and septum tools over InMemoryTransport and respects VERITY_DISABLE_INPROCESS', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'verity-inproc-app', version: '1.0.0' }));
    writeFileSync(join(dir, 'src', 'index.ts'), 'export function ping() { return 1; }\n');

    const makeMockEngineServer = (toolName: string, payload: Record<string, unknown>) => {
      const server = new Server({ name: toolName, version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: toolName, description: 'mock', inputSchema: { type: 'object' } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      }));
      return server;
    };

    const strataModule = async () => ({
      AnalysisSupervisor: class {
        async close() {}
      },
      createMcpServer: () => makeMockEngineServer('map_workspace', { view: 'overview', data: {} }),
    });

    const septumModule = async () => ({
      WorkspaceManager: class {
        async close() {}
      },
      createMcpServer: () => makeMockEngineServer('septum_map', { status: 'ok', domains: [] }),
    });

    try {
      const strataRes = await runStrataInProcessSession(
        dir,
        { timeoutMs: 15_000, loadModuleFn: strataModule },
        async (session) => {
          return await session.callTool('map_workspace', { root: dir, view: 'overview', format: 'json' });
        },
      );
      expect(strataRes.handled).toBe(true);
      if (strataRes.handled) {
        expect(strataRes.value.isError).toBe(false);
        expect(strataRes.value.text).toContain('overview');
      }

      const septumRes = await runSeptumInProcessSession(
        dir,
        { timeoutMs: 15_000, loadModuleFn: septumModule },
        async (session) => {
          return await session.callTool('septum_map', { workspace_path: dir, action: 'catalog', format: 'json' });
        },
      );
      expect(septumRes.handled).toBe(true);
      if (septumRes.handled) {
        expect(septumRes.value.isError).toBe(false);
        expect(septumRes.value.text).toContain('domains');
      }
      expect(getInProcessSessionCount()).toBe(2);

      const prevEnv = process.env.VERITY_DISABLE_INPROCESS;
      process.env.VERITY_DISABLE_INPROCESS = '1';
      try {
        const disabledStrata = await runStrataInProcessSession(dir, { loadModuleFn: strataModule }, async () => 'x');
        const disabledSeptum = await runSeptumInProcessSession(dir, { loadModuleFn: septumModule }, async () => 'x');
        expect(disabledStrata.handled).toBe(false);
        expect(disabledSeptum.handled).toBe(false);
      } finally {
        if (prevEnv === undefined) delete process.env.VERITY_DISABLE_INPROCESS;
        else process.env.VERITY_DISABLE_INPROCESS = prevEnv;
      }
    } finally {
      await closeInProcessBridges();
    }
    expect(getInProcessSessionCount()).toBe(0);
  });
});
