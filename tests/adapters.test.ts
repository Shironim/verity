import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openapiAdapter, septumAdapter, strataAdapter, type AdapterRuntime } from '../src/core/adapters';
import { evaluateSpectorLayer, normalizeSpectorEvidence } from '../src/core/adapters/spector';
import type { GitDiffSnapshot } from '../src/core/git-diff';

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
    patch_excerpt: '',
    patch_truncated: false,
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

    const failRes = await septumAdapter.execute({ diff: makeDiff(dir), runtime: failRuntime });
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
                  omissions: ['DYNAMIC_SPREAD'],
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

    const res = await strataAdapter.execute({ diff, runtime });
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
            breaking: [{ method: 'POST', path: '/orders', code: 'ENDPOINT_REMOVED', message: 'Endpoint POST /orders removed' }],
            nonBreaking: [],
          }),
          stderr: '',
        };
      },
    };

    const res = await openapiAdapter.execute({ diff, runtime });
    expect(res.status).toBe('FAIL');
    expect(res.findings[0]?.code).toBe('API_BREAKING_CHANGE');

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
});
