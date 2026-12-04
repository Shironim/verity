import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterInputError } from '../src/core/adapter-error';
import { collectGitDiff, withBaseWorktree } from '../src/core/git-diff';

const tempDirs: string[] = [];

function createGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-git-diff-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src/api'), { recursive: true });
  mkdirSync(join(dir, 'src/components'), { recursive: true });
  writeFileSync(join(dir, 'src/api/orders.ts'), 'export const orders = 1;\n');
  writeFileSync(join(dir, 'src/components/Cart.vue'), '<template><div /></template>\n');
  writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: Test\n  version: 1.0.0\npaths: {}\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('collectGitDiff & withBaseWorktree', () => {
  test('returns empty changed_files on clean workspace', async () => {
    const repo = createGitRepo();
    const diff = await collectGitDiff(repo, 'HEAD', 'working-tree');
    expect(diff.changed_files).toEqual([]);
    expect(diff.diff_fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  test('classifies tracked edits and untracked files and updates fingerprint on edits', async () => {
    const repo = createGitRepo();
    writeFileSync(join(repo, 'src/components/Cart.vue'), '<template><button>Buy</button></template>\n');
    writeFileSync(join(repo, 'src/api/new-handler.ts'), 'export const h = 1;\n');
    writeFileSync(join(repo, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: Test\n  version: 1.0.1\npaths: {}\n');

    const diff1 = await collectGitDiff(repo, 'HEAD', 'working-tree');
    expect(diff1.buckets.ui_files).toEqual(['src/components/Cart.vue']);
    expect(diff1.buckets.backend_files).toContain('src/api/new-handler.ts');
    expect(diff1.buckets.openapi_files).toEqual(['openapi.yml']);
    expect(diff1.changed_files.find((c) => c.path === 'src/api/new-handler.ts')?.untracked).toBe(true);

    // Mutate untracked file -> fingerprint must change
    writeFileSync(join(repo, 'src/api/new-handler.ts'), 'export const h = 2;\n');
    const diff2 = await collectGitDiff(repo, 'HEAD', 'working-tree');
    expect(diff2.diff_fingerprint).not.toBe(diff1.diff_fingerprint);
  });

  test('rejects invalid or flag-like git refs', async () => {
    const repo = createGitRepo();
    await expect(collectGitDiff(repo, '--exec=evil', 'working-tree')).rejects.toBeInstanceOf(AdapterInputError);
    await expect(collectGitDiff(repo, 'nonexistent-ref-xyz', 'working-tree')).rejects.toBeInstanceOf(AdapterInputError);
  });

  test('withBaseWorktree checks out base commit cleanly and deletes worktree afterwards', async () => {
    const repo = createGitRepo();
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    writeFileSync(join(repo, 'openapi.yml'), 'changed in working tree\n');

    let capturedWorktreePath = '';
    const content = await withBaseWorktree(repo, baseSha, async (wtDir) => {
      capturedWorktreePath = wtDir;
      return await Bun.file(join(wtDir, 'openapi.yml')).text();
    });

    expect(content).toContain('title: Test');
    expect(existsSync(capturedWorktreePath)).toBe(false);
  });
});
