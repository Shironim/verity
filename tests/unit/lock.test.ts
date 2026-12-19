import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineLockTimeoutError, withEngineLock } from '../../src/core/foundation/lock';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-lock-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('withEngineLock', () => {
  test('serializes concurrent access for the same engine without overlap', async () => {
    const dir = createWorkspace();
    let active = 0;
    let maxActive = 0;

    await Promise.all(
      Array.from({ length: 4 }, () =>
        withEngineLock(dir, 'strata', async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 20));
          active -= 1;
        }),
      ),
    );

    expect(maxActive).toBe(1);
    expect(existsSync(join(dir, '.verity/locks/strata.lock'))).toBe(false);
  });

  test('recovers from a stale lock belonging to a dead PID', async () => {
    const dir = createWorkspace();
    const lockDir = join(dir, '.verity/locks');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'septum.lock'),
      JSON.stringify({ pid: 9999999, engine: 'septum', acquired_at: new Date(0).toISOString() }),
    );

    const ran = await withEngineLock(dir, 'septum', async () => 'acquired', { timeoutMs: 1_000 });
    expect(ran).toBe('acquired');
  });

  test('times out cleanly when held by live process', async () => {
    const dir = createWorkspace();
    const lockDir = join(dir, '.verity/locks');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'septum.lock'),
      JSON.stringify({ pid: process.pid, engine: 'septum', acquired_at: new Date().toISOString() }),
    );

    await expect(
      withEngineLock(dir, 'septum', async () => 'never', { timeoutMs: 120, staleMs: 60_000 }),
    ).rejects.toBeInstanceOf(EngineLockTimeoutError);
  });
});
