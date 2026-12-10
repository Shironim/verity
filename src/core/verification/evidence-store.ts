import { randomUUID } from 'node:crypto';
import { link, lstat, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AdapterInputError } from '../adapter-error';
import type { DriftFinding, LayerResult, UiVerificationTarget } from '../adapters/types';
import type { NormalizedSpectorEvidence } from '../adapters/spector';
import type { EngineReadinessEntry } from '../engine-readiness';
import type { ChangedFileEntry } from '../git-diff';
import type { MatchedInvariant } from '../invariants';
import { withEngineLock } from '../lock';
import { ensureWorkspaceSubdir, isWithin, readBoundedWorkspaceFile } from '../workspace-files';
import type { StackedGateResult, WaiverRecord } from './policy';

export const RUN_SCHEMA = 'verity.run.v2' as const;
export const DEFAULT_MAX_RETAINED_RUNS = 20;
const LATEST_POINTER_SCHEMA = 'verity.latest.v1' as const;
const LATEST_POINTER_FILENAME = 'latest.json';
const MAX_LATEST_POINTER_BYTES = 4_096;
const MAX_RUN_BYTES = 10_000_000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface VerityRunRecord {
  schema: typeof RUN_SCHEMA;
  run_id: string;
  verity_version: string;
  created_at: string;
  updated_at: string;
  workspace_root: string;
  base_ref: string;
  base_sha: string;
  candidate: string;
  candidate_sha: string | null;
  diff_fingerprint: string;
  content_fingerprint?: string;
  changed_files: ChangedFileEntry[];
  matched_invariants: MatchedInvariant[];
  layers: LayerResult[];
  correlated_findings: DriftFinding[];
  ui_plan: UiVerificationTarget[];
  spector_evidence: NormalizedSpectorEvidence[];
  waivers: WaiverRecord[];
  engine_readiness?: EngineReadinessEntry[];
  gate: StackedGateResult;
  evidence_path: string;
}

export async function ensureRunsDirectory(rootDir: string): Promise<{ workspaceRoot: string; runDirectory: string }> {
  const { workspaceRoot, dirPath: runDirectory } = await ensureWorkspaceSubdir(rootDir, ['.verity', 'runs']);
  return { workspaceRoot, runDirectory };
}

export function validRunRecord(value: unknown): value is VerityRunRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as VerityRunRecord;
  if (r.schema !== RUN_SCHEMA) return false;
  if (typeof r.run_id !== 'string' || !UUID_RE.test(r.run_id)) return false;
  if (typeof r.diff_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(r.diff_fingerprint)) return false;
  if (typeof r.base_sha !== 'string' || !r.base_sha) return false;
  if (typeof r.candidate !== 'string' || !r.candidate) return false;
  if (!Array.isArray(r.changed_files) || !Array.isArray(r.layers) || !Array.isArray(r.correlated_findings)) return false;
  if (!Array.isArray(r.ui_plan) || !Array.isArray(r.spector_evidence) || !Array.isArray(r.waivers)) return false;
  if (!r.gate || (r.gate.gate !== 'ALLOW' && r.gate.gate !== 'BLOCK')) return false;
  return true;
}

async function writeLatestPointerAtomic(runDirectory: string, runId: string, createdAt: string): Promise<void> {
  const pointerPath = join(runDirectory, LATEST_POINTER_FILENAME);
  const pending = `${pointerPath}.${randomUUID()}.pending`;
  const payload = JSON.stringify({ schema: LATEST_POINTER_SCHEMA, run_id: runId, created_at: createdAt }) + '\n';
  const file = await open(pending, 'wx', 0o600);
  try {
    await file.writeFile(payload, 'utf8');
    await file.sync();
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(pending).catch(() => {});
    throw error;
  }
  await file.close();
  try {
    await rename(pending, pointerPath);
  } catch (error) {
    await unlink(pending).catch(() => {});
    throw error;
  }
}

export async function pruneOldRunRecords(
  runDirectory: string,
  protectRunId: string,
  maxRetainedRuns: number = DEFAULT_MAX_RETAINED_RUNS,
): Promise<number> {
  if (!Number.isInteger(maxRetainedRuns) || maxRetainedRuns < 1) return 0;
  let entries: string[];
  try {
    entries = (await readdir(runDirectory)).filter((n) => n.endsWith('.json') && UUID_RE.test(n.slice(0, -5)));
  } catch {
    return 0;
  }
  if (entries.length <= maxRetainedRuns) return 0;

  const stated: Array<{ name: string; path: string; mtimeMs: number }> = [];
  const STAT_BATCH_SIZE = 32;
  for (let i = 0; i < entries.length; i += STAT_BATCH_SIZE) {
    const chunk = entries.slice(i, i + STAT_BATCH_SIZE);
    const stats = await Promise.all(
      chunk.map(async (name) => {
        const path = join(runDirectory, name);
        try {
          const info = await lstat(path);
          return info.isFile() && !info.isSymbolicLink() ? { name, path, mtimeMs: info.mtimeMs } : null;
        } catch {
          return null;
        }
      }),
    );
    for (const item of stats) {
      if (item) stated.push(item);
    }
  }
  if (stated.length <= maxRetainedRuns) return 0;

  stated.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const protectFile = `${protectRunId}.json`;
  const kept = new Set<string>([protectFile]);
  for (const item of stated) {
    if (kept.size >= maxRetainedRuns) break;
    kept.add(item.name);
  }

  let deleted = 0;
  for (const item of stated) {
    if (kept.has(item.name)) continue;
    try {
      await unlink(item.path);
      deleted += 1;
    } catch {
      // Non-fatal: concurrent process may have already pruned this file.
    }
  }
  return deleted;
}

export async function publishRunRecord(
  rootDir: string,
  record: VerityRunRecord,
  options: { maxRetainedRuns?: number } = {},
): Promise<string> {
  const { workspaceRoot, runDirectory } = await ensureRunsDirectory(rootDir);
  const rel = record.evidence_path;
  const targetPath = resolve(workspaceRoot, rel);
  if (!isWithin(runDirectory, targetPath) || targetPath === runDirectory) {
    throw new Error('Evidence path must stay inside .verity/runs.');
  }

  const pending = `${targetPath}.${randomUUID()}.pending`;
  const file = await open(pending, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(record, null, 2) + '\n', 'utf8');
    await file.sync();
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(pending).catch(() => {});
    throw error;
  }
  await file.close();

  try {
    await link(pending, targetPath);
  } catch (error) {
    await unlink(pending).catch(() => {});
    throw error;
  }
  await unlink(pending).catch(() => {});

  // Best-effort O(1) latest pointer update and ring-buffer retention pruning.
  await writeLatestPointerAtomic(runDirectory, record.run_id, record.created_at).catch(() => {});
  await pruneOldRunRecords(runDirectory, record.run_id, options.maxRetainedRuns ?? DEFAULT_MAX_RETAINED_RUNS).catch(() => {});
  return targetPath;
}

export async function updateRunRecordAtomic(
  rootDir: string,
  runId: string,
  updater: (current: VerityRunRecord) => VerityRunRecord | Promise<VerityRunRecord>,
): Promise<VerityRunRecord> {
  if (!UUID_RE.test(runId)) throw new AdapterInputError(`Invalid run ID '${runId}'.`);
  return withEngineLock(rootDir, 'ledger', async () => {
    const existing = await loadRunById(rootDir, runId);
    if (existing === 'NOT_FOUND' || existing === 'INVALID') {
      throw new AdapterInputError(`Verification run '${runId}' was not found or is invalid.`);
    }
    const updated = await updater(existing);
    const { workspaceRoot, runDirectory } = await ensureRunsDirectory(rootDir);
    const targetPath = resolve(workspaceRoot, existing.evidence_path);
    if (!isWithin(runDirectory, targetPath) || targetPath === runDirectory) {
      throw new Error('Run path resolves outside .verity/runs.');
    }
    const pending = `${targetPath}.${randomUUID()}.pending`;
    const file = await open(pending, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(updated, null, 2) + '\n', 'utf8');
      await file.sync();
    } catch (error) {
      await file.close().catch(() => {});
      await unlink(pending).catch(() => {});
      throw error;
    }
    await file.close();
    try {
      await rename(pending, targetPath);
    } catch (error) {
      await unlink(pending).catch(() => {});
      throw error;
    }
    return updated;
  });
}

export async function loadRunById(rootDir: string, runId: string): Promise<VerityRunRecord | 'NOT_FOUND' | 'INVALID'> {
  if (!UUID_RE.test(runId)) return 'INVALID';
  const workspaceRoot = await realpath(rootDir);
  const runDir = resolve(workspaceRoot, '.verity/runs');
  const filePath = join(runDir, `${runId}.json`);
  try {
    const dirInfo = await lstat(runDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return 'INVALID';
    const fileInfo = await lstat(filePath);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return 'INVALID';
    const parsed: unknown = JSON.parse((await readBoundedWorkspaceFile(filePath, workspaceRoot, MAX_RUN_BYTES)).toString('utf8'));
    if (!validRunRecord(parsed) || parsed.run_id !== runId) return 'INVALID';
    return parsed;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'INVALID';
  }
}

export async function loadLatestRun(rootDir: string): Promise<VerityRunRecord | 'NOT_FOUND' | 'INVALID'> {
  const workspaceRoot = await realpath(rootDir);
  const runDir = resolve(workspaceRoot, '.verity/runs');
  try {
    const verityInfo = await lstat(resolve(workspaceRoot, '.verity'));
    const runInfo = await lstat(runDir);
    if (verityInfo.isSymbolicLink() || !verityInfo.isDirectory() || runInfo.isSymbolicLink() || !runInfo.isDirectory()) {
      return 'INVALID';
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'INVALID';
  }

  // Fast-path O(1): consult .verity/runs/latest.json pointer when present and valid.
  try {
    const pointerPath = join(runDir, LATEST_POINTER_FILENAME);
    const pointerInfo = await lstat(pointerPath);
    if (!pointerInfo.isSymbolicLink() && pointerInfo.isFile() && pointerInfo.size <= MAX_LATEST_POINTER_BYTES) {
      const parsed = JSON.parse((await readBoundedWorkspaceFile(pointerPath, workspaceRoot, MAX_LATEST_POINTER_BYTES)).toString('utf8')) as {
        schema?: unknown;
        run_id?: unknown;
      };
      if (parsed?.schema === LATEST_POINTER_SCHEMA && typeof parsed.run_id === 'string' && UUID_RE.test(parsed.run_id)) {
        const direct = await loadRunById(workspaceRoot, parsed.run_id);
        if (direct !== 'NOT_FOUND' && direct !== 'INVALID') return direct;
      }
    }
  } catch {
    // Fall back to directory scan when latest.json is absent or unreadable.
  }

  try {
    const entries = (await readdir(runDir)).filter((n) => n.endsWith('.json') && UUID_RE.test(n.slice(0, -5)));
    if (entries.length === 0) return 'NOT_FOUND';

    const stated: Array<{ name: string; path: string; mtimeMs: number }> = [];
    let sawInvalidCandidate = false;
    const STAT_BATCH_SIZE = 32;
    for (let i = 0; i < entries.length; i += STAT_BATCH_SIZE) {
      const chunk = entries.slice(i, i + STAT_BATCH_SIZE);
      const stats = await Promise.all(
        chunk.map(async (name) => {
          const path = join(runDir, name);
          try {
            const info = await lstat(path);
            return { name, path, info };
          } catch {
            return { name, path, info: null };
          }
        }),
      );
      for (const item of stats) {
        if (!item.info || item.info.isSymbolicLink() || !item.info.isFile() || item.info.size > MAX_RUN_BYTES) {
          sawInvalidCandidate = true;
          continue;
        }
        stated.push({ name: item.name, path: item.path, mtimeMs: item.info.mtimeMs });
      }
    }
    stated.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    const records: VerityRunRecord[] = [];
    for (const item of stated) {
      if (records.length >= 25) break;
      try {
        const parsed: unknown = JSON.parse((await readBoundedWorkspaceFile(item.path, workspaceRoot, MAX_RUN_BYTES)).toString('utf8'));
        if (!validRunRecord(parsed)) {
          sawInvalidCandidate = true;
          continue;
        }
        records.push(parsed);
      } catch {
        sawInvalidCandidate = true;
      }
    }
    if (records.length === 0) return sawInvalidCandidate ? 'INVALID' : 'NOT_FOUND';
    records.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.run_id.localeCompare(a.run_id));
    return records[0]!;
  } catch {
    return 'INVALID';
  }
}
