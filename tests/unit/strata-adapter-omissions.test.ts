import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strataAdapter } from '../../src/core/adapters/strata';
import type { AdapterRuntime, GitDiffSnapshot } from '../../src/core/adapters/types';

describe('strataAdapter omission attribution', () => {
  test('attaches DYNAMIC_SPREAD omission only to the consumer file reported by Strata omissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-strata-omission-'));
    try {
      const diff: GitDiffSnapshot = {
        workspace_root: dir,
      base_ref: 'HEAD',
      candidate: 'working-tree',
      unborn_head: false,
      changed_files: [{ path: 'app/src/components/v-button.vue', status: 'M' }],
      buckets: {
        backend_files: [],
        frontend_files: ['app/src/components/v-button.vue'],
        js_ts_files: [],
        ui_files: ['app/src/components/v-button.vue'],
        openapi_files: [],
        test_files: [],
        config_files: [],
        docs_files: [],
      },
      fingerprint: 'fp-test',
      raw_diff: '',
    };

    const runtime: AdapterRuntime = {
      supportsInProcess: false,
      resolveBinary: () => '/usr/bin/strata',
      runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 }),
      withMcpSession: async (_bin, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return {
                isError: false,
                text: JSON.stringify({
                  workspaceRevision: 'rev:1:abc',
                  data: { totals: { files: 10 }, packages: [] },
                  omissions: [],
                }),
              };
            }
            if (name === 'map_workspace' && args.view === 'health') {
              return { isError: false, text: JSON.stringify({ data: {}, omissions: [] }) };
            }
            if (name === 'map_workspace' && args.view === 'flows') {
              return { isError: false, text: JSON.stringify({ data: { flows: [] }, omissions: [] }) };
            }
            if (name === 'map_workspace' && args.view === 'routes') {
              return { isError: false, text: JSON.stringify({ data: { routes: [] }, omissions: [] }) };
            }
            if (name === 'query_graph' && args.query === 'impact') {
              return {
                isError: false,
                text: JSON.stringify({
                  workspaceRevision: 'rev:1:abc',
                  data: {
                    items: [
                      {
                        packageKey: 'app',
                        relPath: 'src/components/v-remove.vue',
                        edgeKind: 'renders',
                      },
                      {
                        packageKey: 'app',
                        relPath: 'src/components/ai-header.vue',
                        edgeKind: 'renders',
                      },
                    ],
                  },
                  omissions: [
                    {
                      code: 'DYNAMIC_SPREAD',
                      packageKey: 'app',
                      filePath: 'app/src/components/v-remove.vue',
                      line: 136,
                    },
                  ],
                }),
              };
            }
            return { isError: false, text: JSON.stringify({ data: { items: [] }, omissions: [] }) };
          },
        }),
    };

    const result = await strataAdapter.execute({
      diff,
      runtime,
      mode: 'plan',
      tier: 'fast',
      config: { engines: { strata: { enabled: true } } },
    });

    const consumers = (result.metadata?.consumers ?? []) as Array<{
      consumer_file: string;
      omission?: string;
    }>;
    const vRemove = consumers.find((c) => c.consumer_file === 'app/src/components/v-remove.vue');
    const aiHeader = consumers.find((c) => c.consumer_file === 'app/src/components/ai-header.vue');
    expect(vRemove?.omission).toBe('DYNAMIC_SPREAD');
    expect(aiHeader?.omission).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
