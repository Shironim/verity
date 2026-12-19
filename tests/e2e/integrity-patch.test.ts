import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectGitDiff } from '../../src/core/foundation/git-diff';
import { collectGitPatchLines } from '../../src/core/foundation/git-patch';
import { analyzeCrossLayerDrift } from '../../src/core/verification/cross-layer';
import { auditVerificationIntegrity } from '../../src/core/verification/integrity-audit';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTempGitRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verity-integrity-patch-')));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@verity.local');
  git(dir, 'config', 'user.name', 'Verity Test');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, '.env.example'), 'DATABASE_URL=postgres://localhost/app\n');
  writeFileSync(join(dir, 'src/service.ts'), 'export function run(x: number): number {\n  return x + 1;\n}\n');
  writeFileSync(join(dir, 'tests/service.test.ts'), 'import { expect, test } from "bun:test";\ntest("ok", () => {\n  expect(1).toBe(1);\n});\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'initial');
  return dir;
}

describe('collectGitPatchLines + integrity layer end-to-end', () => {
  test('detects test.skip, @ts-ignore, explicit any, and env drift on working-tree (including untracked files)', async () => {
    const dir = makeTempGitRepo();
    try {
      // Tracked test edit introducing test.skip and stripping assertion
      writeFileSync(join(dir, 'tests/service.test.ts'), 'import { test } from "bun:test";\ntest.skip("ok", () => {});\n');
      // Tracked source edit introducing @ts-ignore and env lookup
      writeFileSync(
        join(dir, 'src/service.ts'),
        '// @ts-ignore\nexport function run(x: number): number {\n  const key = process.env.NEW_WEBHOOK_SECRET;\n  return key ? x + 1 : x;\n}\n',
      );
      // Untracked source file introducing explicit any and env lookup
      writeFileSync(
        join(dir, 'src/untracked.ts'),
        'export const raw: any = process.env.UNTRACKED_API_TOKEN;\n',
      );

      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      expect(diff.candidate).toBe('working-tree');

      const patchPaths = diff.changed_files.filter((f) => f.status !== 'D').map((f) => f.path);
      const { patches } = await collectGitPatchLines(diff, patchPaths);

      expect(patches.has('src/service.ts')).toBe(true);
      expect(patches.has('tests/service.test.ts')).toBe(true);
      expect(patches.has('src/untracked.ts')).toBe(true);

      const antiTheater = auditVerificationIntegrity(diff, patches);
      expect(antiTheater.some((f) => f.code === 'TEST_THEATER_ASSERTION_WEAKENED' && f.file === 'tests/service.test.ts')).toBe(true);
      expect(antiTheater.some((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED' && f.file === 'src/service.ts')).toBe(true);
      expect(antiTheater.some((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED' && f.file === 'src/untracked.ts')).toBe(true);

      const crossLayer = await analyzeCrossLayerDrift(diff, patches);
      const envDrift = crossLayer.find((f) => f.code === 'ENV_CONFIG_DRIFT');
      expect(envDrift).toBeDefined();
      expect(envDrift?.detail).toContain('NEW_WEBHOOK_SECRET');
      expect(envDrift?.detail).toContain('UNTRACKED_API_TOKEN');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reads patches and .env.example from the Git index on staged diffs (ignoring unstaged working-tree edits)', async () => {
    const dir = makeTempGitRepo();
    try {
      // Stage code referencing STAGED_ONLY_SECRET while .env.example in index does NOT declare it.
      writeFileSync(
        join(dir, 'src/service.ts'),
        'export function run(x: number): number {\n  return process.env.STAGED_ONLY_SECRET ? x + 1 : x;\n}\n',
      );
      git(dir, 'add', 'src/service.ts');

      // Mutate .env.example in working tree ONLY (unstaged). Staged check must still flag drift.
      writeFileSync(join(dir, '.env.example'), 'DATABASE_URL=postgres://localhost/app\nSTAGED_ONLY_SECRET=abc\n');

      const diff = await collectGitDiff(dir, 'HEAD', 'staged');
      expect(diff.candidate).toBe('staged');

      const patchPaths = diff.changed_files.filter((f) => f.status !== 'D').map((f) => f.path);
      const { patches } = await collectGitPatchLines(diff, patchPaths);
      expect(patches.has('src/service.ts')).toBe(true);

      const crossLayer = await analyzeCrossLayerDrift(diff, patches);
      const envDrift = crossLayer.find((f) => f.code === 'ENV_CONFIG_DRIFT');
      expect(envDrift).toBeDefined();
      expect(envDrift?.detail).toContain('STAGED_ONLY_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports commit-range diffs and populates exact hunk line numbers', async () => {
    const dir = makeTempGitRepo();
    try {
      const baseSha = git(dir, 'rev-parse', 'HEAD');
      writeFileSync(
        join(dir, 'src/service.ts'),
        'export function run(x: number): number {\n  // @ts-ignore\n  return process.env.COMMIT_SECRET ? x + 1 : x;\n}\n',
      );
      git(dir, 'add', 'src/service.ts');
      git(dir, 'commit', '-m', 'add bypass and env');
      const headSha = git(dir, 'rev-parse', 'HEAD');

      const diff = await collectGitDiff(dir, baseSha, headSha);
      expect(diff.candidate_kind).toBe('commit');
      const { patches } = await collectGitPatchLines(diff, ['src/service.ts']);
      const patch = patches.get('src/service.ts');
      expect(patch?.added_lines?.length).toBeGreaterThanOrEqual(2);
      expect(patch?.added_lines?.[0]?.line).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports unborn HEAD, rename/delete, and cross-layer lockfile/schema drift', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verity-unborn-')));
    try {
      git(dir, 'init');
      mkdirSync(join(dir, 'migrations'), { recursive: true });
      writeFileSync(join(dir, 'migrations/001_init.sql'), 'CREATE TABLE users (id INT);\n');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { zod: '^3.24.0' } }, null, 2));
      writeFileSync(join(dir, 'bun.lock'), 'lockfile');

      const unbornDiff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      expect(unbornDiff.unborn_head).toBe(true);
      expect(unbornDiff.candidate_kind).toBe('working-tree');

      const { patches } = await collectGitPatchLines(
        unbornDiff,
        unbornDiff.changed_files.filter((f) => f.status !== 'D').map((f) => f.path),
      );
      const drift = await analyzeCrossLayerDrift(unbornDiff, patches);
      expect(drift.some((f) => f.code === 'SCHEMA_MIGRATION_SYNC')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const dir2 = makeTempGitRepo();
    try {
      writeFileSync(join(dir2, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { lodash: '^4.17.21' } }, null, 2));
      writeFileSync(join(dir2, 'bun.lock'), 'v1');
      git(dir2, 'add', 'package.json', 'bun.lock');
      git(dir2, 'commit', '-m', 'add manifest and lockfile');

      // Update dependency without touching lockfile + rename service file.
      writeFileSync(join(dir2, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { lodash: '^4.17.21', zod: '^3.24.0' } }, null, 2));
      git(dir2, 'mv', 'src/service.ts', 'src/service-v2.ts');

      const diff2 = await collectGitDiff(dir2, 'HEAD', 'working-tree');
      expect(diff2.changed_files.some((f) => f.path === 'src/service-v2.ts' && f.status === 'R')).toBe(true);
      const { patches } = await collectGitPatchLines(
        diff2,
        diff2.changed_files.filter((f) => f.status !== 'D').map((f) => f.path),
      );
      const drift = await analyzeCrossLayerDrift(diff2, patches);
      expect(drift.some((f) => f.code === 'LOCKFILE_MANIFEST_DRIFT')).toBe(true);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('reports truncated=true and omitted_count on a real git repo with >100 changed files', async () => {
    const dir = makeTempGitRepo();
    try {
      const manyDir = join(dir, 'src/many');
      mkdirSync(manyDir, { recursive: true });
      const paths: string[] = [];
      for (let i = 0; i < 105; i++) {
        const rel = `src/many/file-${i}.ts`;
        writeFileSync(join(dir, rel), `export const n${i} = ${i};\n`);
        paths.push(rel);
      }
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const result = await collectGitPatchLines(diff, paths);
      expect(result.truncated).toBe(true);
      expect(result.omitted_count).toBe(5);
      expect(result.patches.size).toBe(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('collectGitPatchLines preserves Unicode filenames via core.quotepath=false', async () => {
    const dir = makeTempGitRepo();
    try {
      const rel = 'src/café.ts';
      writeFileSync(join(dir, rel), 'export const price = 10;\n');
      git(dir, 'add', rel);
      git(dir, 'commit', '-m', 'add unicode file');

      writeFileSync(join(dir, rel), 'export const price = 20;\n// @ts-ignore\n');
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const { patches } = await collectGitPatchLines(diff, [rel]);
      expect(patches.has(rel)).toBe(true);
      expect(patches.get(rel)?.added).toContain('// @ts-ignore');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
