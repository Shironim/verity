import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DriftFinding, LayerResult, UiVerificationTarget } from '../adapters/types';
import type { NormalizedSpectorEvidence } from '../adapters/spector';
import type { ChangedFileEntry } from '../git-diff';
import type { MatchedInvariant } from '../invariants';
import { withEngineLock } from '../lock';
import { isWithin, readBoundedWorkspaceFile } from '../workspace-files';
import type { StackedGateResult, WaiverRecord } from './policy';

export const RUN_SCHEMA = 'verity.run.v2' as const;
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
  changed_files: ChangedFileEntry[];
  matched_invariants: MatchedInvariant[];
  layers: LayerResult[];
  correlated_findings: DriftFinding[];
  ui_plan: UiVerificationTarget[];
  spector_evidence: NormalizedSpectorEvidence[];
  waivers: WaiverRecord[];
  gate: StackedGateResult;
  evidence_path: string;
}

export async function ensureRunsDirectory(rootDir: string): Promise<{ workspaceRoot: string; runDirectory: string }> {
  const workspaceRoot = await realpath(rootDir);
  const verityDir = resolve(workspaceRoot, '.verity');
  await mkdir(verityDir, { recursive: true });
  const verityInfo = await lstat(verityDir);
  if (verityInfo.isSymbolicLink() || !verityInfo.isDirectory()) {
    throw new Error('.verity must be a regular, non-symlink directory.');
  }
  const runDir = resolve(verityDir, 'runs');
  await mkdir(runDir, { recursive: true });
  const runInfo = await lstat(runDir);
  if (runInfo.isSymbolicLink() || !runInfo.isDirectory()) {
    throw new Error('.verity/runs must be a regular, non-symlink directory.');
  }
  const realRunDir = await realpath(runDir);
  if (!isWithin(workspaceRoot, realRunDir)) {
    throw new Error('.verity/runs must stay inside the workspace root.');
  }
  return { workspaceRoot, runDirectory: realRunDir };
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

export async function publishRunRecord(rootDir: string, record: VerityRunRecord): Promise<string> {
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
  return targetPath;
}

export async function updateRunRecordAtomic(
  rootDir: string,
  runId: string,
  updater: (current: VerityRunRecord) => VerityRunRecord,
): Promise<VerityRunRecord> {
  if (!UUID_RE.test(runId)) throw new Error(`Invalid run ID '${runId}'.`);
  return withEngineLock(rootDir, 'ledger', async () => {
    const existing = await loadRunById(rootDir, runId);
    if (existing === 'NOT_FOUND' || existing === 'INVALID') {
      throw new Error(`Verification run '${runId}' was not found or is invalid.`);
    }
    const updated = updater(existing);
    const { workspaceRoot, runDirectory } = await ensureRunsDirectory(rootDir);
    const targetPath = resolve(workspaceRoot, existing.evidence_path);
    if (!isWithin(runDirectory, targetPath)) {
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
    await rename(pending, targetPath);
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

  try {
    const entries = (await readdir(runDir)).filter((n) => n.endsWith('.json') && UUID_RE.test(n.slice(0, -5)));
    if (entries.length === 0) return 'NOT_FOUND';

    const stated: Array<{ name: string; path: string; mtimeMs: number }> = [];
    for (const name of entries) {
      const path = join(runDir, name);
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_RUN_BYTES) return 'INVALID';
      stated.push({ name, path, mtimeMs: info.mtimeMs });
    }
    stated.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    const records: VerityRunRecord[] = [];
    for (const item of stated.slice(0, 25)) {
      const parsed: unknown = JSON.parse((await readBoundedWorkspaceFile(item.path, workspaceRoot, MAX_RUN_BYTES)).toString('utf8'));
      if (!validRunRecord(parsed)) return 'INVALID';
      records.push(parsed);
    }
    records.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.run_id.localeCompare(a.run_id));
    return records[0] ?? 'NOT_FOUND';
  } catch {
    return 'INVALID';
  }
}

export function checkedWorkspacePath(root: string, filePath: string): string {
  const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  const rel = relative(root, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path '${filePath}' must stay inside the workspace root.`);
  }
  return candidate;
}
