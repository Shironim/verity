import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterInputError } from '../../src/core/foundation/adapter-error';
import { collectGitDiff, EMPTY_TREE_SHA } from '../../src/core/foundation/git-diff';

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

describe('collectGitDiff', () => {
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

  test('collectGitDiff handles brand-new git repo with unborn HEAD (0 commits)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-unborn-'));
    tempDirs.push(dir);
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/staged.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', 'src/staged.ts'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'src/untracked.vue'), '<template><div /></template>\n');

    const diff1 = await collectGitDiff(dir, 'HEAD', 'working-tree');
    expect(diff1.unborn_head).toBe(true);
    expect(diff1.base_sha).toBe(EMPTY_TREE_SHA);
    expect(diff1.changed_files.map((c) => [c.path, c.status])).toEqual([
      ['src/staged.ts', 'A'],
      ['src/untracked.vue', 'A'],
    ]);

    writeFileSync(join(dir, 'src/untracked.vue'), '<template><p>Updated</p></template>\n');
    const diff2 = await collectGitDiff(dir, 'HEAD', 'working-tree');
    expect(diff2.diff_fingerprint).not.toBe(diff1.diff_fingerprint);
  });

  test('collectGitDiff invalidates diff_fingerprint when an oversized (>5 MB) file changes in place', async () => {
    const repo = createGitRepo();
    const bigPath = join(repo, 'big.bin');
    writeFileSync(bigPath, Buffer.alloc(5 * 1024 * 1024 + 16, 0x41));
    execFileSync('git', ['add', 'big.bin'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add big'], { cwd: repo, stdio: 'ignore' });

    writeFileSync(bigPath, Buffer.alloc(5 * 1024 * 1024 + 32, 0x42));
    const diff1 = await collectGitDiff(repo, 'HEAD', 'working-tree');

    writeFileSync(bigPath, Buffer.alloc(5 * 1024 * 1024 + 64, 0x43));
    const diff2 = await collectGitDiff(repo, 'HEAD', 'working-tree');

    expect(diff2.diff_fingerprint).not.toBe(diff1.diff_fingerprint);
  });
});
