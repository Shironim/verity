import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyChangedFiles, type ChangedFileEntry, type GitDiffSnapshot } from '../../src/core/foundation/git-diff';
import type { FilePatchLines } from '../../src/core/foundation/git-patch';
import { analyzeCrossLayerDrift } from '../../src/core/verification/cross-layer';

function makeTempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'verity-cross-layer-'));
}

function makeSnapshot(workspaceRoot: string, changed: ChangedFileEntry[]): GitDiffSnapshot {
  return {
    workspace_root: workspaceRoot,
    repo_root: workspaceRoot,
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'c'.repeat(64),
    changed_files: changed,
    buckets: classifyChangedFiles(changed),
  };
}

describe('analyzeCrossLayerDrift', () => {
  test('detects newly added env vars missing from .env.example', async () => {
    const dir = makeTempWorkspace();
    try {
      writeFileSync(join(dir, '.env.example'), 'DATABASE_URL=postgres://localhost/app\n');
      const diff = makeSnapshot(dir, [{ path: 'src/config.ts', status: 'M', added_lines: 2, removed_lines: 0 }]);
      const patches = new Map<string, FilePatchLines>([
        ['src/config.ts', { added: ['const key = process.env.STRIPE_WEBHOOK_SECRET;'], removed: [] }],
      ]);

      const findings = await analyzeCrossLayerDrift(diff, patches);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.code).toBe('ENV_CONFIG_DRIFT');
      expect(findings[0]?.detail).toContain('STRIPE_WEBHOOK_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects manifest dependency edit without lockfile update', async () => {
    const dir = makeTempWorkspace();
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"demo","dependencies":{"zod":"^3.23.0"}}\n');
      writeFileSync(join(dir, 'bun.lock'), '{}\n');
      const diff = makeSnapshot(dir, [{ path: 'package.json', status: 'M', added_lines: 1, removed_lines: 0 }]);
      const patches = new Map<string, FilePatchLines>([
        ['package.json', { added: ['    "zod": "^3.23.0"'], removed: [] }],
      ]);

      const findings = await analyzeCrossLayerDrift(diff, patches);
      expect(findings.some((f) => f.code === 'LOCKFILE_MANIFEST_DRIFT')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects schema/migration edit without model or test updates', async () => {
    const dir = makeTempWorkspace();
    try {
      mkdirSync(join(dir, 'prisma'), { recursive: true });
      writeFileSync(join(dir, 'prisma/schema.prisma'), 'model User { id Int @id }\n');
      const diff = makeSnapshot(dir, [{ path: 'prisma/schema.prisma', status: 'M', added_lines: 3, removed_lines: 0 }]);

      const findings = await analyzeCrossLayerDrift(diff, new Map());
      expect(findings.some((f) => f.code === 'SCHEMA_MIGRATION_SYNC')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects monorepo subpackage manifest edit without lockfile update', async () => {
    const dir = makeTempWorkspace();
    try {
      mkdirSync(join(dir, 'apps/web'), { recursive: true });
      writeFileSync(join(dir, 'apps/web/package.json'), '{"name":"web","dependencies":{"vue":"^3.5.0"}}\n');
      writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      const diff = makeSnapshot(dir, [{ path: 'apps/web/package.json', status: 'M', added_lines: 1, removed_lines: 0 }]);
      const patches = new Map<string, FilePatchLines>([
        ['apps/web/package.json', { added: ['    "vue": "^3.5.0"'], removed: [] }],
      ]);

      const findings = await analyzeCrossLayerDrift(diff, patches);
      expect(findings.some((f) => f.code === 'LOCKFILE_MANIFEST_DRIFT' && f.file === 'apps/web/package.json')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects PHP/Ruby/Java/C# env var drift, lockfile drift, and Rails db/migrate sync', async () => {
    const dir = makeTempWorkspace();
    try {
      writeFileSync(join(dir, '.env.example'), 'EXISTING_KEY=\n');
      writeFileSync(join(dir, 'composer.json'), '{"require":{"laravel/framework":"^11.0"}}\n');
      writeFileSync(join(dir, 'composer.lock'), '{}\n');
      writeFileSync(join(dir, 'Gemfile'), "gem 'rails'\n");
      writeFileSync(join(dir, 'Gemfile.lock'), 'GEM\n');
      const diff = makeSnapshot(dir, [
        { path: 'composer.json', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: 'Gemfile', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: 'app/Config.php', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: 'app/Settings.java', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: 'app/Settings.cs', status: 'M', added_lines: 1, removed_lines: 0 },
        { path: 'config/app.rb', status: 'M', added_lines: 1, removed_lines: 0 },
      ]);
      const patches = new Map<string, FilePatchLines>([
        ['app/Config.php', { added: ["$url = getenv('PHP_API_URL');"], removed: [] }],
        ['app/Settings.java', { added: ['String key = System.getenv("JAVA_API_KEY");'], removed: [] }],
        ['app/Settings.cs', { added: ['var tok = Environment.GetEnvironmentVariable("CS_TOKEN");'], removed: [] }],
        ['config/app.rb', { added: ["dsn = ENV.fetch('RUBY_DSN')"], removed: [] }],
      ]);

      const findings = await analyzeCrossLayerDrift(diff, patches);
      const envFinding = findings.find((f) => f.code === 'ENV_CONFIG_DRIFT');
      expect(envFinding?.detail).toContain('PHP_API_URL');
      expect(envFinding?.detail).toContain('JAVA_API_KEY');
      expect(envFinding?.detail).toContain('CS_TOKEN');
      expect(envFinding?.detail).toContain('RUBY_DSN');
      expect(findings.some((f) => f.code === 'LOCKFILE_MANIFEST_DRIFT' && f.file === 'composer.json')).toBe(true);
      expect(findings.some((f) => f.code === 'LOCKFILE_MANIFEST_DRIFT' && f.file === 'Gemfile')).toBe(true);

      const railsDiff = makeSnapshot(dir, [
        { path: 'db/migrate/20260101_create_users.rb', status: 'A', added_lines: 5, removed_lines: 0 },
      ]);
      const railsFindings = await analyzeCrossLayerDrift(railsDiff, new Map());
      expect(railsFindings.some((f) => f.code === 'SCHEMA_MIGRATION_SYNC')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
