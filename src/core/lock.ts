import { lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hasSymlinkSegment, isWithin } from './workspace-files';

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
}

const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_MS = 180_000;
const CORRUPT_LOCK_GRACE_MS = 2_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function ensureLockDirectory(workspaceRoot: string): Promise<string> {
  const realRoot = await realpath(workspaceRoot);
  const verityDir = resolve(realRoot, '.verity');
  await mkdir(verityDir, { recursive: true });
  const verityStat = await lstat(verityDir);
  if (verityStat.isSymbolicLink() || !verityStat.isDirectory()) {
    throw new Error('.verity must be a regular, non-symlink directory.');
  }

  const locksDir = resolve(verityDir, 'locks');
  await mkdir(locksDir, { recursive: true });
  const locksStat = await lstat(locksDir);
  if (locksStat.isSymbolicLink() || !locksStat.isDirectory()) {
    throw new Error('.verity/locks must be a regular, non-symlink directory.');
  }
  const realLocksDir = await realpath(locksDir);
  if (!isWithin(realRoot, realLocksDir) || await hasSymlinkSegment(realRoot, realLocksDir)) {
    throw new Error('.verity/locks must stay inside the workspace.');
  }
  return realLocksDir;
}

async function tryBreakStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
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
  const locksDir = await ensureLockDirectory(workspaceRoot);
  const lockPath = join(locksDir, `${safeName}.lock`);
  const deadline = Date.now() + timeoutMs;
  const payload: LockPayload = {
    pid: process.pid,
    engine: engineName,
    acquired_at: new Date().toISOString(),
  };

  let acquired = false;
  let backoffMs = 25;
  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(payload) + '\n', 'utf8');
      } finally {
        await handle.close();
      }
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
    await unlink(lockPath).catch(() => {});
  }
}
