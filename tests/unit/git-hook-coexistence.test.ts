import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGitHooksDir, scaffoldVerityHooks } from '../../src/core/hooks/scaffold';

const tempDirs: string[] = [];

function createGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-hook-coexist-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('verity git pre-commit coexistence & Husky support', () => {
  it('chains idempotently onto an existing Septum pre-commit hook without exec', () => {
    const dir = createGitRepo();
    const hookPath = join(dir, '.git/hooks/pre-commit');
    const septumHook = `#!/usr/bin/env sh
# Septum deterministic boundary pre-commit hook
cd '${dir}' || exit 1
if command -v septum >/dev/null 2>&1; then
  septum check --staged
fi
`;
    writeFileSync(hookPath, septumHook, 'utf8');
    chmodSync(hookPath, 0o755);

    const first = scaffoldVerityHooks(dir, []);
    expect(first.gitHookStatus).toBe('installed');
    const content = readFileSync(hookPath, 'utf8');
    expect(content).toContain('# Septum deterministic boundary pre-commit hook');
    expect(content).toContain('# verity-managed: verify-gate pre-commit');
    expect(content).toContain('verity hook verify-gate --git --root "$ROOT" || exit $?');
    expect(content).not.toContain('exec verity hook verify-gate');

    const second = scaffoldVerityHooks(dir, []);
    expect(second.gitHookStatus).toBe('already_installed');
    expect(readFileSync(hookPath, 'utf8')).toBe(content);
  });

  it('resolves core.hooksPath=.husky and appends idempotently to .husky/pre-commit', () => {
    const dir = createGitRepo();
    const huskyDir = join(dir, '.husky');
    mkdirSync(huskyDir, { recursive: true });
    execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir });

    const huskyHook = join(huskyDir, 'pre-commit');
    writeFileSync(huskyHook, '#!/usr/bin/env sh\necho existing-husky-check\n', 'utf8');
    chmodSync(huskyHook, 0o755);

    expect(resolveGitHooksDir(dir)).toBe(huskyDir);

    const first = scaffoldVerityHooks(dir, []);
    expect(first.gitHookStatus).toBe('installed');
    expect(existsSync(join(dir, '.git/hooks/pre-commit'))).toBe(false);

    const content = readFileSync(huskyHook, 'utf8');
    expect(content).toContain('echo existing-husky-check');
    expect(content).toContain('# verity-managed: verify-gate pre-commit');
    expect(content).toContain('verity hook verify-gate --git --root "$ROOT" || exit $?');

    const second = scaffoldVerityHooks(dir, []);
    expect(second.gitHookStatus).toBe('already_installed');
    expect(readFileSync(huskyHook, 'utf8')).toBe(content);
  });

  it('writes fresh hook without exec so subsequent chained hooks can run', () => {
    const dir = createGitRepo();
    const res = scaffoldVerityHooks(dir, []);
    expect(res.gitHookStatus).toBe('installed');
    const content = readFileSync(join(dir, '.git/hooks/pre-commit'), 'utf8');
    expect(content).toContain('verity hook verify-gate --git --root "$ROOT" || exit $?');
    expect(content).not.toContain('exec verity hook verify-gate');
  });

  it('inserts verity block before trailing exit or exec in existing Husky/Septum hook', () => {
    const dir = createGitRepo();
    const hookPath = join(dir, '.git/hooks/pre-commit');
    const hookWithExit = `#!/usr/bin/env sh
# Septum deterministic boundary pre-commit hook
septum check --staged || exit $?
exit 0
`;
    writeFileSync(hookPath, hookWithExit, 'utf8');
    chmodSync(hookPath, 0o755);

    const res = scaffoldVerityHooks(dir, []);
    expect(res.gitHookStatus).toBe('installed');
    const content = readFileSync(hookPath, 'utf8');
    const verityIdx = content.indexOf('# verity-managed: verify-gate pre-commit');
    const exitIdx = content.lastIndexOf('exit 0');
    expect(verityIdx).toBeGreaterThan(-1);
    expect(exitIdx).toBeGreaterThan(verityIdx);
  });
});
