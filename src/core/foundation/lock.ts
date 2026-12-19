import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isPidAlive, unlinkIfTokenMatches, withBreakingGuard } from './lock-primitives';
import { ensureWorkspaceSubdir } from './workspace-files';

export class EngineLockTimeoutError extends Error {
  readonly engine: string;
  constructor(engine: string, timeoutMs: number) {
    super(`Timed out waiting ${timeoutMs}ms for '${engine}' workspace engine lock.`);
    this.name = 'EngineLockTimeoutError';
    this.engine = engine;
  }
}

interface LockPayload {
  pid: number;
  engine: string;
  acquired_at: string;
  token: string;
}

const DEFAULT_LOCK_TIMEOUT_MS = 65_000;
const DEFAULT_STALE_MS = 180_000;
const CORRUPT_LOCK_GRACE_MS = 2_000;

async function tryBreakStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  const guardResult = await withBreakingGuard(
    lockPath,
    async () => {
      try {
        const info = await lstat(lockPath);
        if (info.isSymbolicLink()) return false;
        const raw = await readFile(lockPath, 'utf8');
        const ageMs = Date.now() - info.mtimeMs;
        try {
          const parsed = JSON.parse(raw) as Partial<LockPayload>;
          if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
            await unlink(lockPath);
            return true;
          }
          if (ageMs > staleMs) {
            await unlink(lockPath);
            return true;
          }
        } catch {
          // Newly created file may briefly appear empty before write completes.
          if (ageMs > CORRUPT_LOCK_GRACE_MS) {
            await unlink(lockPath);
            return true;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      }
      return false;
    },
    500,
  );
  return guardResult.acquired ? guardResult.value : false;
}

export async function withEngineLock<T>(
  workspaceRoot: string,
  engineName: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const safeName = engineName.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeName) throw new Error('Engine lock name must not be empty.');

  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const { dirPath: locksDir } = await ensureWorkspaceSubdir(workspaceRoot, ['.verity', 'locks']);
  const lockPath = join(locksDir, `${safeName}.lock`);
  const deadline = Date.now() + timeoutMs;
  const payload: LockPayload = {
    pid: process.pid,
    engine: engineName,
    acquired_at: new Date().toISOString(),
    token: randomUUID(),
  };

  let acquired = false;
  let backoffMs = 25;
  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(payload) + '\n', 'utf8');
      } catch (writeErr) {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw writeErr;
      }
      await handle.close();
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const brokeStale = await tryBreakStaleLock(lockPath, staleMs);
      if (brokeStale) continue;
      if (Date.now() >= deadline) {
        throw new EngineLockTimeoutError(engineName, timeoutMs);
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, backoffMs));
      backoffMs = Math.min(150, backoffMs + 25);
    }
  }

  try {
    return await fn();
  } finally {
    const guard = await withBreakingGuard(
      lockPath,
      async () => {
        await unlinkIfTokenMatches(lockPath, payload.token);
      },
      1_500,
    ).catch(() => ({ acquired: false as const }));
    if (!guard.acquired) {
      await unlinkIfTokenMatches(lockPath, payload.token);
    }
  }
}
