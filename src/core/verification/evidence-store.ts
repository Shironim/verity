import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DocumentDiffClassification, DocumentKind, DocumentZoneAnalysis } from '../contracts/diff';
import type { MdDocumentZoneSnapshot, VerificationRunEvidence } from './types';
import { EVIDENCE_SCHEMA } from './context';
import { readBoundedWorkspaceFile } from './inputs';

export interface LatestEvidenceMdChange {
  path: string;
  kind: DocumentKind;
  classification: DocumentDiffClassification;
  recorded: MdDocumentZoneSnapshot;
  current?: DocumentZoneAnalysis;
  parseError?: string;
}

const MAX_EVIDENCE_BYTES = 10_000_000;

export function featureEvidencePrefix(featureId: string): string {
  return createHash('sha256').update(featureId).digest('hex').slice(0, 32) + '--';
}

/** Pending files are never loadable evidence; an exclusive link publishes one complete record. */
export async function publishEvidence(path: string, evidence: VerificationRunEvidence): Promise<void> {
  const pending = path + '.' + randomUUID() + '.pending';
  const file = await open(pending, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(evidence, null, 2) + '\n');
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(pending).catch(() => {});
    throw error;
  }
  await file.close();
  try { await link(pending, path); }
  catch (error) { await unlink(pending).catch(() => {}); throw error; }
  // A committed record remains valid if cleanup of its ignored pending name fails.
  await unlink(pending).catch(() => {});
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 2_000 && value.every((item) => typeof item === 'string');
}

/** Decode persisted input at its boundary; TypeScript casts are not validation. */
function validEvidence(value: unknown): value is VerificationRunEvidence {
  if (!value || typeof value !== 'object') return false;
  const row = value as VerificationRunEvidence;
  const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (row.evidence_schema !== EVIDENCE_SCHEMA || typeof row.execution_id !== 'string' || !row.execution_id || typeof row.evidence_persisted !== 'boolean' ||
      typeof row.contract_path !== 'string' || !date(row.started_at) || !date(row.completed_at) ||
      Date.parse(row.completed_at) < Date.parse(row.started_at) || !['PASS', 'FAIL', 'UNKNOWN'].includes(row.status) ||
      row.business_status !== undefined && !['PASS', 'FAIL', 'UNKNOWN'].includes(row.business_status) ||
      !stringArray(row.reason_codes) || !Array.isArray(row.required_tests) || row.required_tests.length > 10_000 ||
      row.required_tests.some((test) => !test || typeof test.id !== 'string' || !['PASSED', 'FAILED', 'SKIPPED', 'MISSING', 'AMBIGUOUS'].includes(test.status))) return false;
  if (new Set(row.required_tests.map((test) => test.id)).size !== row.required_tests.length) return false;
  if (row.dependency_files !== undefined && (!Array.isArray(row.dependency_files) || row.dependency_files.length > 500 ||
    row.dependency_files.some((item) => !item || typeof item.path !== 'string' || !Number.isSafeInteger(item.hop) || item.hop < 0 ||
      item.imported_by !== undefined && typeof item.imported_by !== 'string'))) return false;
  if (row.checks !== undefined && (!Array.isArray(row.checks) || row.checks.length > 16 || row.checks.some((check) =>
    !check || typeof check.id !== 'string' || !['PASS', 'FAIL', 'UNKNOWN', 'NOT_RUN'].includes(check.status) || !stringArray(check.reason_codes)))) return false;
  const snapshot = row.input_snapshot;
  if (snapshot && (typeof snapshot.complete !== 'boolean' || !stringArray(snapshot.paths) || snapshot.paths.length > 500 ||
    new Set(snapshot.paths).size !== snapshot.paths.length || !stringArray(snapshot.changed_paths) || !stringArray(snapshot.unavailable_paths) ||
    !snapshot.after_sha256 || typeof snapshot.after_sha256 !== 'object' || !snapshot.before_sha256 || typeof snapshot.before_sha256 !== 'object' ||
    Object.values(snapshot.after_sha256).some((hash) => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)))) return false;
  if (row.md_snapshots !== undefined) {
    if (!row.md_snapshots || typeof row.md_snapshots !== 'object' || Array.isArray(row.md_snapshots)) return false;
    const mdEntries = Object.values(row.md_snapshots);
    if (mdEntries.length > 100) return false;
    const isSha = (hash: unknown) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
    if (mdEntries.some((entry) =>
      !entry || typeof entry !== 'object'
      || (entry.kind !== 'contract' && entry.kind !== 'domain')
      || !isSha(entry.raw_sha256)
      || !isSha(entry.normative_sha256)
      || !isSha(entry.context_sha256)
    )) return false;
  }
  const context = row.execution_context;
  if (context && (context.verity_version !== row.verity_version || context.bun_version !== row.bun_version)) return false;
  return !context || typeof context === 'object' && typeof context.evaluation_revision === 'string' && typeof context.verity_version === 'string' &&
    typeof context.bun_version === 'string' && typeof context.environment_sha256 === 'string' && /^[a-f0-9]{64}$/.test(context.environment_sha256);
}

export async function loadLatestEvidence(root: string, featureId: string, contractPath: string): Promise<VerificationRunEvidence | 'NOT_RUN' | 'INVALID'> {
  const directory = resolve(root, '.verity/runs');
  try {
    for (const path of [resolve(root, '.verity'), directory]) {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) return 'INVALID';
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_RUN' : 'INVALID';
  }
  const candidates: VerificationRunEvidence[] = [];
  const prefix = featureEvidencePrefix(featureId);
  try {
    const entries = (await readdir(directory)).filter((name) => name.startsWith(prefix) && name.endsWith('.json'));
    if (entries.length > 2_000) return 'INVALID';
    for (const name of entries) {
      const path = resolve(directory, name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_EVIDENCE_BYTES) return 'INVALID';
      const parsed: unknown = JSON.parse((await readBoundedWorkspaceFile(path, root, MAX_EVIDENCE_BYTES)).toString('utf8'));
      // Corrupt evidence in this scope blocks reuse; it must never fall back to an older PASS.
      if (!validEvidence(parsed) || parsed.feature_id !== featureId || !parsed.evidence_persisted) return 'INVALID';
      if (resolve(parsed.contract_path) === contractPath) candidates.push(parsed);
    }
    candidates.sort((a, b) => b.completed_at.localeCompare(a.completed_at) || b.started_at.localeCompare(a.started_at) || b.execution_id.localeCompare(a.execution_id));
    const parsed = candidates[0];
    if (!parsed) return 'NOT_RUN';
    if (candidates[1]?.completed_at === parsed.completed_at && candidates[1]?.started_at === parsed.started_at && candidates[1]?.status !== parsed.status) return 'INVALID';
    return parsed;
  } catch { return 'INVALID'; }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function checkedContractPath(root: string, filePath: string): Promise<string> {
  const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  if (!inside(root, candidate) || candidate === root) throw new Error('Feature contract path must stay inside the project root.');
  const pathParts = relative(root, candidate).split(sep).filter(Boolean);
  let cursor = root;
  for (let index = 0; index < pathParts.length; index += 1) {
    cursor = resolve(cursor, pathParts[index]);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) throw new Error('Feature contract path must not contain a symlink.');
    if (index === pathParts.length - 1 && !info.isFile()) throw new Error('Feature contract must be a regular file.');
    if (index < pathParts.length - 1 && !info.isDirectory()) throw new Error('Feature contract parent path must be a directory.');
  }
  const actual = await realpath(candidate);
  if (!inside(root, actual)) throw new Error('Feature contract path resolves outside the project root.');
  return actual;
}

