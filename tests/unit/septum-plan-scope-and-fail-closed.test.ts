import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { septumAdapter } from '../../src/core/adapters/septum';
import type { GitDiffSnapshot } from '../../src/core/foundation/git-diff';
import type { AdapterRuntime, McpSession } from '../../src/core/adapters/types';

function makeTempWorkspaceWithSeptumDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-septum-plan-'));
  mkdirSync(join(dir, '.septum'), { recursive: true });
  writeFileSync(join(dir, '.septum/septum.db'), '');
  return dir;
}

function makeDiff(root: string, files: string[]): GitDiffSnapshot {
  return {
    workspace_root: root,
    repo_root: root,
    base_ref: 'HEAD',
    base_sha: '0'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: '0'.repeat(64),
    changed_files: files.map((p) => ({
      path: p,
      status: 'M',
      added_lines: 0,
      removed_lines: 0,
    })),
    buckets: {
      ui_files: [],
      backend_files: files,
      contract_files: [],
      config_files: [],
      test_files: [],
      other_files: [],
    },
  };
}

function makeRuntime(session: McpSession): AdapterRuntime {
  return {
    resolveBinary: () => 'septum',
    async runCommand() {
      return { exit_code: 0, stdout: '', stderr: '' };
    },
    async withMcpSession(_cmd, _args, _opts, fn) {
      return fn(session);
    },
  };
}

describe('septumAdapter plan scope and fail-closed boundary mapping', () => {
  test('uses scope=file with file_paths in plan mode and fails closed on unknown', async () => {
    const root = makeTempWorkspaceWithSeptumDb();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const runtime = makeRuntime({
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === 'septum_boundary') {
          return {
            isError: false,
            text: JSON.stringify({
              status: 'unknown',
              message: 'Incomplete import resolution.',
              violations: [],
            }),
          };
        }
        return { isError: false, text: JSON.stringify({ files: [] }) };
      },
    });

    try {
      const result = await septumAdapter.execute({
        diff: makeDiff(root, ['server/utils/nuxters.ts']),
        runtime,
        mode: 'plan',
      });
      const boundaryCall = calls.find((c) => c.name === 'septum_boundary');
      expect(boundaryCall?.args.scope).toBe('file');
      expect(boundaryCall?.args.file_paths).toEqual(['server/utils/nuxters.ts']);
      expect(result.status).toBe('UNKNOWN');
      expect(result.metadata?.boundary_status).toBe('unknown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('maps rejected boundary status to FAIL even when violations array is empty', async () => {
    const root = makeTempWorkspaceWithSeptumDb();
    const runtime = makeRuntime({
      async callTool(name) {
        if (name === 'septum_boundary') {
          return {
            isError: false,
            text: JSON.stringify({
              status: 'rejected',
              violations: [],
            }),
          };
        }
        return { isError: false, text: JSON.stringify({ files: [] }) };
      },
    });

    try {
      const result = await septumAdapter.execute({
        diff: makeDiff(root, ['server/utils/nuxters.ts']),
        runtime,
        mode: 'plan',
      });
      expect(result.status).toBe('FAIL');
      expect(result.metadata?.boundary_status).toBe('rejected');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
