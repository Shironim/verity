import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink } from 'node:fs/promises';

interface BreakingGuardPayload {
  pid: number;
  token: string;
}

const BREAK_GUARD_STALE_MS = 5_000;

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function unlinkIfTokenMatches(filePath: string, expectedToken: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) return;
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'token' in parsed &&
      typeof parsed.token === 'string' &&
      parsed.token === expectedToken
    ) {
      await unlink(filePath);
    }
  } catch {
    // ENOENT, parse error, or token mismatch: never unlink blindly.
  }
}

async function tryBreakStaleBreakingGuard(guardPath: string): Promise<boolean> {
  try {
    const info = await lstat(guardPath);
    if (info.isSymbolicLink()) return false;
    const ageMs = Date.now() - info.mtimeMs;
    const raw = await readFile(guardPath, 'utf8');
    try {
      const parsed = JSON.parse(raw) as Partial<BreakingGuardPayload>;
      if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
        await unlink(guardPath);
        return true;
      }
      if (ageMs > BREAK_GUARD_STALE_MS) {
        await unlink(guardPath);
        return true;
      }
    } catch {
      if (ageMs > BREAK_GUARD_STALE_MS) {
        await unlink(guardPath);
        return true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
  }
  return false;
}

export async function withBreakingGuard<T>(
  lockPath: string,
  fn: () => Promise<T>,
  maxWaitMs = 1_500,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const guardPath = `${lockPath}.breaking`;
  const guardToken = randomUUID();
  const guardPayload: BreakingGuardPayload = {
    pid: process.pid,
    token: guardToken,
  };
  const deadline = Date.now() + maxWaitMs;
  let backoffMs = 10;

  while (true) {
    try {
      const handle = await open(guardPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(guardPayload) + '\n', 'utf8');
      } catch (writeErr) {
        await handle.close().catch(() => {});
        await unlink(guardPath).catch(() => {});
        throw writeErr;
      }
      await handle.close();

      try {
        const value = await fn();
        return { acquired: true, value };
      } finally {
        await unlinkIfTokenMatches(guardPath, guardToken);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { acquired: false };
      }
      const broke = await tryBreakStaleBreakingGuard(guardPath);
      if (broke) continue;
      if (Date.now() >= deadline) {
        return { acquired: false };
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, backoffMs));
      backoffMs = Math.min(50, backoffMs + 10);
    }
  }
}
