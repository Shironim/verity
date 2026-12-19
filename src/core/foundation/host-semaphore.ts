import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { cpus, homedir } from 'node:os';
import { join } from 'node:path';
import { isPidAlive, unlinkIfTokenMatches, withBreakingGuard } from './lock-primitives';

const DEFAULT_SLOT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_SLOT_STALE_MS = 10 * 60_000;

interface SlotPayload {
  pid: number;
  token: string;
  label: string;
  acquired_at: string;
}

export function resolveHostSemaphoreLimit(): number {
  const raw = process.env.VERITY_MAX_CONCURRENT_CHECKS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return Math.max(2, Math.floor(cpus().length / 2));
}

export function resolveHostSlotDir(): string {
  const cacheHome = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return join(cacheHome, 'verity', 'slots');
}

async function tryReclaimStaleSlot(slotPath: string, staleMs: number): Promise<boolean> {
  const guardResult = await withBreakingGuard(
    slotPath,
    async () => {
      try {
        const info = await lstat(slotPath);
        if (info.isSymbolicLink()) return false;
        const raw = await readFile(slotPath, 'utf8');
        let parsed: Partial<SlotPayload> | null = null;
        try {
          const maybe: unknown = JSON.parse(raw);
          if (maybe && typeof maybe === 'object') {
            parsed = maybe as Partial<SlotPayload>;
          }
        } catch {
          parsed = null;
        }
        if (parsed) {
          const acquiredMs = typeof parsed.acquired_at === 'string' ? Date.parse(parsed.acquired_at) : Number.NaN;
          const hasValidPid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0;
          const deadPid = hasValidPid && !isPidAlive(parsed.pid!);
          const expired = Number.isFinite(acquiredMs) && Date.now() - acquiredMs > staleMs;
          if (deadPid || expired) {
            if (typeof parsed.token === 'string') {
              await unlinkIfTokenMatches(slotPath, parsed.token);
              return true;
            }
            await unlink(slotPath).catch(() => {});
            return true;
          }
          if (hasValidPid || Number.isFinite(acquiredMs)) {
            return false;
          }
        }
        // Empty, truncated, or schema-less slot file: reclaim once mtime exceeds staleMs.
        if (Date.now() - info.mtimeMs > staleMs) {
          await unlink(slotPath).catch(() => {});
          return true;
        }
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        return false;
      }
    },
    500,
  );
  return guardResult.acquired ? guardResult.value : false;
}

export async function withHostSlot<T>(
  label: string,
  fn: () => Promise<T>,
  options: {
    limit?: number;
    slotDir?: string;
    timeoutMs?: number;
    staleMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ value: T; queue_wait_ms: number }> {
  const limit = options.limit ?? resolveHostSemaphoreLimit();
  if (limit <= 0) {
    return { value: await fn(), queue_wait_ms: 0 };
  }

  const slotDir = options.slotDir ?? resolveHostSlotDir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SLOT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_SLOT_STALE_MS;
  await mkdir(slotDir, { recursive: true });

  const startWait = Date.now();
  const deadline = startWait + timeoutMs;
  const payload: SlotPayload = {
    pid: process.pid,
    token: randomUUID(),
    label: label.slice(0, 128),
    acquired_at: new Date().toISOString(),
  };

  let acquiredPath: string | null = null;
  let backoffMs = 30;
  while (!acquiredPath) {
    if (options.signal?.aborted) {
      throw new Error(`Host check slot wait cancelled for '${label}'.`);
    }
    for (let i = 0; i < limit; i++) {
      const slotPath = join(slotDir, `slot-${i}.lock`);
      try {
        const handle = await open(slotPath, 'wx', 0o600);
        try {
          await handle.writeFile(JSON.stringify(payload) + '\n', 'utf8');
          await handle.sync();
        } catch (writeErr) {
          await handle.close().catch(() => {});
          await unlink(slotPath).catch(() => {});
          throw writeErr;
        }
        await handle.close();
        acquiredPath = slotPath;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await tryReclaimStaleSlot(slotPath, staleMs);
      }
    }
    if (acquiredPath) break;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for host check slot (${limit} max) for '${label}' after ${timeoutMs}ms.`);
    }
    await new Promise((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(200, backoffMs + 30);
  }

  const queueWaitMs = Date.now() - startWait;
  try {
    const value = await fn();
    return { value, queue_wait_ms: queueWaitMs };
  } finally {
    await unlinkIfTokenMatches(acquiredPath, payload.token);
  }
}
