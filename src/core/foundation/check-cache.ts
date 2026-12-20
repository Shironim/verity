import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CommandCheckConfig } from './types';

const execFileAsync = promisify(execFile);
const CACHE_SCHEMA = 'verity.check-cache.v1' as const;
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60_000;
const MAX_HASHED_FILES = 500;
const MAX_FILE_BYTES = 512 * 1024;
const UNCACHEABLE_CHECK_KINDS = new Set(['security']);

export interface CheckCacheEntry {
  schema: typeof CACHE_SCHEMA;
  key: string;
  created_at: string;
  exit_code: 0;
  stdout: string;
  stderr: string;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
}

export function isCheckCacheEnabled(): boolean {
  const raw = process.env.VERITY_CHECK_CACHE?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return true;
}

export function resolveCheckCacheDir(): string {
  const cacheHome = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return join(cacheHome, 'verity', 'cache');
}

export function isCacheableCheck(check: CommandCheckConfig): boolean {
  if (!isCheckCacheEnabled()) return false;
  if (UNCACHEABLE_CHECK_KINDS.has(check.kind)) return false;
  return check.inputs.length > 0;
}

async function computeInputsDigestUncached(root: string, normalizedInputs: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...normalizedInputs],
      { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: 5_000 },
    );
    const files = stdout
      .split('\0')
      .filter(Boolean)
      .sort();
    if (files.length === 0 || files.length > MAX_HASHED_FILES) return null;

    const hash = createHash('sha256');
    for (const rel of files) {
      const abs = join(root, rel);
      hash.update(rel);
      hash.update('\0');
      try {
        const data = await readFile(abs);
        if (data.byteLength > MAX_FILE_BYTES) return null;
        hash.update(String(data.byteLength));
        hash.update(':');
        hash.update(data);
        hash.update('\0');
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          hash.update('MISSING\0');
          continue;
        }
        return null;
      }
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

const realpathCache = new Map<string, string>();

async function computeInputsDigest(
  root: string,
  inputs: string[],
  memo?: Map<string, Promise<string | null>>,
): Promise<string | null> {
  const normalizedInputs = [...new Set(inputs.map((i) => i.trim()).filter(Boolean))].sort();
  if (normalizedInputs.length === 0) return null;

  if (memo) {
    const cacheKey = `${root}\0${normalizedInputs.join('\0')}`;
    const existing = memo.get(cacheKey);
    if (existing) return existing;
    const promise = computeInputsDigestUncached(root, normalizedInputs);
    memo.set(cacheKey, promise);
    return promise;
  }
  return computeInputsDigestUncached(root, normalizedInputs);
}

export async function computeCheckCacheKey(
  root: string,
  check: CommandCheckConfig,
  digestMemo?: Map<string, Promise<string | null>>,
): Promise<string | null> {
  if (!isCacheableCheck(check)) return null;
  const inputsDigest = await computeInputsDigest(root, check.inputs, digestMemo);
  if (!inputsDigest) return null;

  let repoRoot = realpathCache.get(root);
  if (!repoRoot) {
    repoRoot = resolve(root);
    try {
      repoRoot = realpathSync(root);
      realpathCache.set(root, repoRoot);
    } catch {
      // Fall back to resolved path when realpath is unavailable.
    }
  }

  const payload = {
    v: 3,
    repo_root: repoRoot,
    command: check.command,
    cwd: relative(root, check.cwd) || '.',
    inputs_digest: inputsDigest,
    env: Object.entries(check.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    version: check.version ?? null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function readCheckCache(
  key: string,
  options: { cacheDir?: string; ttlMs?: number; nowMs?: number } = {},
): Promise<CheckCacheEntry | null> {
  if (!/^[a-f0-9]{64}$/.test(key)) return null;
  const cacheDir = options.cacheDir ?? resolveCheckCacheDir();
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const filePath = join(cacheDir, `${key}.json`);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CheckCacheEntry>;
    if (
      parsed.schema !== CACHE_SCHEMA ||
      parsed.key !== key ||
      parsed.exit_code !== 0 ||
      typeof parsed.created_at !== 'string' ||
      typeof parsed.stdout !== 'string' ||
      typeof parsed.stderr !== 'string'
    ) {
      return null;
    }
    const createdMs = Date.parse(parsed.created_at);
    if (!Number.isFinite(createdMs) || nowMs - createdMs > ttlMs) {
      return null;
    }
    return parsed as CheckCacheEntry;
  } catch {
    return null;
  }
}

export async function writeCheckCache(
  key: string,
  payload: { stdout: string; stderr: string; stdout_truncated?: boolean; stderr_truncated?: boolean },
  options: { cacheDir?: string } = {},
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(key)) return;
  const cacheDir = options.cacheDir ?? resolveCheckCacheDir();
  await mkdir(cacheDir, { recursive: true });
  const targetPath = join(cacheDir, `${key}.json`);
  const pending = `${targetPath}.${randomUUID()}.pending`;
  const entry: CheckCacheEntry = {
    schema: CACHE_SCHEMA,
    key,
    created_at: new Date().toISOString(),
    exit_code: 0,
    stdout: payload.stdout,
    stderr: payload.stderr,
    ...(payload.stdout_truncated ? { stdout_truncated: true } : {}),
    ...(payload.stderr_truncated ? { stderr_truncated: true } : {}),
  };
  const handle = await open(pending, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(entry) + '\n', 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(pending).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(pending, targetPath);
  } catch (error) {
    await unlink(pending).catch(() => {});
    throw error;
  }
  await pruneExpiredCheckCache({ cacheDir }).catch(() => {});
}

/**
 * Opportunistically removes expired check-cache entries (fail-open).
 */
export async function pruneExpiredCheckCache(
  options: { cacheDir?: string; ttlMs?: number; nowMs?: number; maxEntries?: number } = {},
): Promise<number> {
  const cacheDir = options.cacheDir ?? resolveCheckCacheDir();
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const maxEntries = options.maxEntries ?? 200;
  let removed = 0;
  try {
    const entries = await readdir(cacheDir);
    let inspected = 0;
    for (const name of entries) {
      if (!name.endsWith('.json') || name.endsWith('.pending')) continue;
      if (inspected >= maxEntries) break;
      inspected += 1;
      const fullPath = join(cacheDir, name);
      try {
        const info = await stat(fullPath);
        if (nowMs - info.mtimeMs > ttlMs) {
          await unlink(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore concurrent deletion or unreadable entry.
      }
    }
  } catch {
    // Fail-open if cache dir cannot be listed.
  }
  return removed;
}
