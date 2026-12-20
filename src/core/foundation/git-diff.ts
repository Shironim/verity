import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AdapterInputError } from './adapter-error';
import { isWithin, readBoundedWorkspaceFile } from './workspace-files';

const execFileAsync = promisify(execFile);

const MAX_GIT_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_HASHED_FILE_BYTES = 5 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Fallback fingerprint for oversized (>5 MB) or unreadable working-tree files so in-place edits
 * still invalidate diff_fingerprint instead of colliding on a constant 'unreadable' string.
 */
async function fallbackFileFingerprint(absPath: string, error: unknown): Promise<string> {
  try {
    const info = await lstat(absPath);
    if (info.isFile()) {
      return `oversize:${info.size}:${Math.trunc(info.mtimeMs)}:${Math.trunc(info.ctimeMs)}`;
    }
    if (info.isSymbolicLink()) {
      return `symlink:${info.size}:${Math.trunc(info.mtimeMs)}:${Math.trunc(info.ctimeMs)}`;
    }
    return `special:${info.mode}:${Math.trunc(info.mtimeMs)}`;
  } catch (statError) {
    const code =
      (statError as NodeJS.ErrnoException)?.code ??
      (error as NodeJS.ErrnoException)?.code ??
      'UNKNOWN';
    return `unreadable:${code}`;
  }
}

export type ChangedFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
export type GitDiffCandidateKind = 'working-tree' | 'staged' | 'commit';

export function resolveCandidateKind(
  snapshot: Pick<GitDiffSnapshot, 'candidate' | 'candidate_sha'>,
): GitDiffCandidateKind | null {
  if (snapshot.candidate === 'working-tree') return 'working-tree';
  if (snapshot.candidate === 'staged') return 'staged';
  if (snapshot.candidate_sha) return 'commit';
  return null;
}

export interface ChangedFileEntry {
  path: string;
  previous_path?: string;
  status: ChangedFileStatus;
  added_lines: number;
  removed_lines: number;
  untracked?: boolean;
}

export interface DiffFileBuckets {
  ui_files: string[];
  js_ts_files: string[];
  backend_files: string[];
  openapi_files: string[];
  test_files: string[];
  config_files: string[];
}

export interface GitDiffSnapshot {
  workspace_root: string;
  repo_root: string;
  base_ref: string;
  base_sha: string;
  unborn_head?: boolean;
  candidate: GitDiffCandidateKind | (string & {});
  candidate_kind?: GitDiffCandidateKind;
  candidate_sha: string | null;
  diff_fingerprint: string;
  content_fingerprint?: string;
  changed_files: ChangedFileEntry[];
  buckets: DiffFileBuckets;
}

const UI_EXT_RE = /\.(?:vue|svelte|astro|tsx|jsx|css|scss|sass|less|html)$/i;
const FRONTEND_PATH_RE = /(?:^|\/)(?:web\/ui|ui|frontend|client|pages|components|hooks|state|composables|stores|views|layouts|screens|styles|assets)\//i;
const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const NON_JS_BACKEND_EXT_RE = /\.(?:go|py|php|rs|java|cs|rb|kt|scala|sql)$/i;
export const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|(?:^|\/)test_[^/]+\.py$|[._](?:test|spec)\.[^./]+$|Tests?\.(?:php|java|cs)$/i;
const OPENAPI_FILE_RE = /(?:^|\/)(?:openapi|swagger)(?:[-_.][^/]+)?\.(?:ya?ml|json)$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|pnpm-workspace\.yaml|go\.mod|pyproject\.toml|composer\.json|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.(?:csproj|sln))$/i;

function validateRefName(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 255 || trimmed.startsWith('-') || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new AdapterInputError(`Invalid Git ${label} reference.`);
  }
  return trimmed;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return env;
}

export async function runGit(cwd: string, args: string[], preserveIndexEnv = false): Promise<string> {
  try {
    const result = await execFileAsync('git', ['--literal-pathspecs', ...args], {
      cwd,
      env: preserveIndexEnv ? process.env : cleanGitEnv(),
      maxBuffer: MAX_GIT_STDOUT_BYTES,
      timeout: GIT_TIMEOUT_MS,
    });
    return result.stdout;
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const detail = (err.stderr || err.message || 'Git command failed.').trim();
    throw new AdapterInputError(`Git error (${args[0] ?? 'git'}): ${detail.slice(0, 400)}`);
  }
}

async function runGitBuffer(cwd: string, args: string[], preserveIndexEnv = false): Promise<Buffer> {
  const result = await execFileAsync('git', ['--literal-pathspecs', ...args], {
    cwd,
    env: preserveIndexEnv ? process.env : cleanGitEnv(),
    maxBuffer: MAX_HASHED_FILE_BYTES + 4096,
    encoding: 'buffer',
    timeout: GIT_TIMEOUT_MS,
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

export async function getUnstagedDiffPaths(rootDir: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const workspaceRoot = await realpath(rootDir);
  const repoRoot = (await runGit(workspaceRoot, ['rev-parse', '--show-toplevel'])).trim();
  const out = await runGit(
    repoRoot,
    ['diff', '--no-ext-diff', '--name-only', '-z', '--', ...paths.map((p) => relative(repoRoot, resolve(workspaceRoot, p)) || p)],
    true,
  );
  return out
    .split('\0')
    .filter(Boolean)
    .map((repoRel) => toWorkspaceRelative(repoRoot, workspaceRoot, repoRel))
    .filter((rel): rel is string => Boolean(rel));
}

/**
 * Lists tracked workspace-relative paths whose working-tree bytes differ from the Git index.
 */
export async function listUnstagedWorkingTreeDrift(rootDir: string): Promise<string[]> {
  const workspaceRoot = await realpath(rootDir);
  const repoRoot = (await runGit(workspaceRoot, ['rev-parse', '--show-toplevel'])).trim();
  const out = await runGit(repoRoot, ['diff', '--no-ext-diff', '--name-only', '-z'], true);
  return out
    .split('\0')
    .filter(Boolean)
    .map((repoRel) => toWorkspaceRelative(repoRoot, workspaceRoot, repoRel))
    .filter((rel): rel is string => Boolean(rel))
    .sort();
}

async function isUnbornHead(repoRoot: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ['symbolic-ref', '-q', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

async function resolveCommitSha(repoRoot: string, ref: string, label: string): Promise<string> {
  const safeRef = validateRefName(ref, label);
  const out = await runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`]);
  return out.trim();
}

export function classifyChangedFiles(entries: ChangedFileEntry[]): DiffFileBuckets {
  const buckets: DiffFileBuckets = {
    ui_files: [],
    js_ts_files: [],
    backend_files: [],
    openapi_files: [],
    test_files: [],
    config_files: [],
  };

  for (const entry of entries) {
    const p = entry.path;
    if (TEST_FILE_RE.test(p)) {
      buckets.test_files.push(p);
      continue;
    }
    if (OPENAPI_FILE_RE.test(p)) {
      buckets.openapi_files.push(p);
    }
    if (CONFIG_FILE_RE.test(p)) {
      buckets.config_files.push(p);
    }
    if (UI_EXT_RE.test(p) || (JS_TS_EXT_RE.test(p) && FRONTEND_PATH_RE.test(p))) {
      buckets.ui_files.push(p);
    }
    if (JS_TS_EXT_RE.test(p)) {
      buckets.js_ts_files.push(p);
    }
    if (NON_JS_BACKEND_EXT_RE.test(p) || (/\.(?:[cm]?[jt]s)$/i.test(p) && (!FRONTEND_PATH_RE.test(p) || /(?:^|\/)(?:pages\/api|app\/api|server)\//i.test(p)))) {
      buckets.backend_files.push(p);
    }
  }

  return buckets;
}

export function toWorkspaceRelative(repoRoot: string, workspaceRoot: string, repoRelPath: string): string | null {
  const abs = resolve(repoRoot, repoRelPath);
  if (!isWithin(workspaceRoot, abs)) return null;
  const rel = relative(workspaceRoot, abs).split(sep).join('/');
  if (!rel || rel.startsWith('.verity/') || rel.startsWith('.septum/') || rel.startsWith('.strata/')) {
    return null;
  }
  return rel;
}

function parseNameStatusZ(
  raw: string,
  repoRoot: string,
  workspaceRoot: string,
): Array<{ path: string; previous_path?: string; status: ChangedFileStatus }> {
  const tokens = raw.split('\0');
  const results: Array<{ path: string; previous_path?: string; status: ChangedFileStatus }> = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    const code = statusToken[0] as ChangedFileStatus | undefined;
    if (!code) continue;
    if (code === 'R' || code === 'C') {
      const oldRepoPath = tokens[i++] ?? '';
      const newRepoPath = tokens[i++] ?? '';
      const rel = toWorkspaceRelative(repoRoot, workspaceRoot, newRepoPath);
      const prevRel = toWorkspaceRelative(repoRoot, workspaceRoot, oldRepoPath) ?? oldRepoPath;
      if (rel) results.push({ path: rel, previous_path: prevRel, status: code });
    } else {
      const repoPath = tokens[i++] ?? '';
      const rel = toWorkspaceRelative(repoRoot, workspaceRoot, repoPath);
      if (rel && (code === 'A' || code === 'M' || code === 'D' || code === 'T')) {
        results.push({ path: rel, status: code });
      }
    }
  }
  return results;
}

function parseNumstatZ(
  raw: string,
  repoRoot: string,
  workspaceRoot: string,
): Map<string, { added: number; removed: number }> {
  const tokens = raw.split('\0');
  const map = new Map<string, { added: number; removed: number }>();
  let i = 0;
  while (i < tokens.length) {
    const row = tokens[i++];
    if (!row) continue;
    const parts = row.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const removed = parts[1] === '-' ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    let targetRepoPath = parts.slice(2).join('\t');
    // With -z, renames/copies put empty path after tab followed by two NUL-terminated paths.
    if (!targetRepoPath) {
      i += 1; // old path
      targetRepoPath = tokens[i++] ?? '';
    }
    const rel = toWorkspaceRelative(repoRoot, workspaceRoot, targetRepoPath);
    if (rel) map.set(rel, { added, removed });
  }
  return map;
}

export async function collectGitDiff(
  rootDir: string = process.cwd(),
  baseRef: string = 'HEAD',
  candidate: string = 'working-tree',
): Promise<GitDiffSnapshot> {
  const workspaceRoot = await realpath(rootDir);
  const repoRoot = await realpath((await runGit(workspaceRoot, ['rev-parse', '--show-toplevel'])).trim());
  if (!isWithin(repoRoot, workspaceRoot)) {
    throw new AdapterInputError('Workspace root is outside the Git repository.');
  }

  let baseSha: string;
  let unbornHead = false;
  try {
    baseSha = await resolveCommitSha(repoRoot, baseRef, 'base');
  } catch (error) {
    if (baseRef.trim() === 'HEAD' && await isUnbornHead(repoRoot)) {
      baseSha = EMPTY_TREE_SHA;
      unbornHead = true;
    } else {
      throw error;
    }
  }
  const trimmedCandidate = candidate.trim();
  const isWorkingTree = trimmedCandidate === 'working-tree';
  const isStaged = trimmedCandidate === 'staged';
  const candidateSha = isWorkingTree || isStaged ? null : await resolveCommitSha(repoRoot, candidate, 'candidate');

  const scopeArg = relative(repoRoot, workspaceRoot).split(sep).join('/') || '.';
  const diffRange = isStaged
    ? ['--cached', baseSha]
    : candidateSha
      ? [baseSha, candidateSha]
      : [baseSha];

  const [nameStatusRaw, numstatRaw, rawMeta, untrackedRaw] = await Promise.all([
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', ...diffRange, '--', scopeArg], isStaged),
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', '-z', ...diffRange, '--', scopeArg], isStaged),
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--raw', '-z', ...diffRange, '--', scopeArg], isStaged),
    isWorkingTree
      ? runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', scopeArg])
      : Promise.resolve(''),
  ]);

  const parsedStatuses = parseNameStatusZ(nameStatusRaw, repoRoot, workspaceRoot);
  const numstats = parseNumstatZ(numstatRaw, repoRoot, workspaceRoot);

  const entriesByPath = new Map<string, ChangedFileEntry>();
  for (const item of parsedStatuses) {
    const counts = numstats.get(item.path) ?? { added: 0, removed: 0 };
    entriesByPath.set(item.path, {
      path: item.path,
      ...(item.previous_path ? { previous_path: item.previous_path } : {}),
      status: item.status,
      added_lines: counts.added,
      removed_lines: counts.removed,
    });
  }

  const untrackedHashes: Record<string, string> = {};
  const HASH_BATCH_SIZE = 16;
  if (isWorkingTree && untrackedRaw) {
    const untrackedRels = untrackedRaw
      .split('\0')
      .filter(Boolean)
      .map((repoRel) => toWorkspaceRelative(repoRoot, workspaceRoot, repoRel))
      .filter((rel): rel is string => Boolean(rel && !entriesByPath.has(rel)));

    for (let i = 0; i < untrackedRels.length; i += HASH_BATCH_SIZE) {
      const batch = untrackedRels.slice(i, i + HASH_BATCH_SIZE);
      const hashedBatch = await Promise.all(
        batch.map(async (rel) => {
          try {
            const abs = resolve(workspaceRoot, rel);
            const bytes = await readBoundedWorkspaceFile(abs, workspaceRoot, MAX_HASHED_FILE_BYTES);
            return {
              rel,
              hash: createHash('sha256').update(bytes).digest('hex'),
              lineCount: bytes.toString('utf8').split(/\r?\n/).length,
            };
          } catch (error) {
            const abs = resolve(workspaceRoot, rel);
            const fallbackHash = await fallbackFileFingerprint(abs, error);
            return { rel, hash: fallbackHash, lineCount: 0 };
          }
        }),
      );
      for (const item of hashedBatch) {
        if (entriesByPath.has(item.rel)) continue;
        untrackedHashes[item.rel] = item.hash;
        entriesByPath.set(item.rel, {
          path: item.rel,
          status: 'A',
          added_lines: item.lineCount,
          removed_lines: 0,
          untracked: true,
        });
      }
    }
  }

  const changedFiles = [...entriesByPath.values()].sort((a, b) => a.path.localeCompare(b.path));

  // For working-tree/staged diffs, hash current bytes of non-deleted changed files so fingerprint catches edits reliably.
  const workingHashes: Record<string, string> = {};
  if (isWorkingTree || isStaged) {
    const toHash: ChangedFileEntry[] = [];
    for (const entry of changedFiles) {
      if (entry.status === 'D') continue;
      if (untrackedHashes[entry.path]) {
        workingHashes[entry.path] = untrackedHashes[entry.path]!;
      } else {
        toHash.push(entry);
      }
    }
    for (let i = 0; i < toHash.length; i += HASH_BATCH_SIZE) {
      const batch = toHash.slice(i, i + HASH_BATCH_SIZE);
      const hashedBatch = await Promise.all(
        batch.map(async (entry) => {
          try {
            if (isStaged) {
              const repoRel = relative(repoRoot, resolve(workspaceRoot, entry.path)).split(sep).join('/');
              const bytes = await runGitBuffer(repoRoot, ['show', `:${repoRel}`], true);
              return { path: entry.path, hash: createHash('sha256').update(bytes).digest('hex') };
            }
            const abs = resolve(workspaceRoot, entry.path);
            const bytes = await readBoundedWorkspaceFile(abs, workspaceRoot, MAX_HASHED_FILE_BYTES);
            return { path: entry.path, hash: createHash('sha256').update(bytes).digest('hex') };
          } catch (error) {
            const abs = resolve(workspaceRoot, entry.path);
            const fallbackHash = await fallbackFileFingerprint(abs, error);
            return { path: entry.path, hash: fallbackHash };
          }
        }),
      );
      for (const item of hashedBatch) {
        workingHashes[item.path] = item.hash;
      }
    }
  }

  const rawDiffHash = createHash('sha256').update(rawMeta).digest('hex');
  const candidateLabel: string = isStaged ? 'staged' : (candidateSha ?? 'working-tree');
  const candidateKind: GitDiffCandidateKind = isStaged ? 'staged' : candidateSha ? 'commit' : 'working-tree';
  const contentFingerprint = (isWorkingTree || isStaged)
    ? createHash('sha256')
        .update(
          JSON.stringify({
            base_sha: baseSha,
            files: changedFiles.map((f) => [f.path, f.status === 'D' ? 'D' : (workingHashes[f.path] ?? null)]),
          }),
        )
        .digest('hex')
    : undefined;
  const diffFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        base_sha: baseSha,
        candidate: candidateLabel,
        raw_diff_sha256: rawDiffHash,
        files: changedFiles.map((f) => [f.path, f.status, workingHashes[f.path] ?? null]),
      }),
    )
    .digest('hex');

  return {
    workspace_root: workspaceRoot,
    repo_root: repoRoot,
    base_ref: baseRef,
    base_sha: baseSha,
    ...(unbornHead ? { unborn_head: true } : {}),
    candidate: candidateLabel,
    candidate_kind: candidateKind,
    candidate_sha: candidateSha,
    diff_fingerprint: diffFingerprint,
    ...(contentFingerprint ? { content_fingerprint: contentFingerprint } : {}),
    changed_files: changedFiles,
    buckets: classifyChangedFiles(changedFiles),
  };
}

async function readGitBlob(
  repoRoot: string,
  objectSpec: string,
  repoRelPath: string,
  maxBytes: number,
  preserveIndexEnv: boolean,
): Promise<Buffer | null> {
  const normalizedPath = repoRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedPath || normalizedPath.includes('\0') || normalizedPath.split('/').includes('..')) {
    throw new AdapterInputError(`Invalid repository-relative path '${repoRelPath}'.`);
  }
  try {
    const result = await execFileAsync('git', ['--literal-pathspecs', 'show', `${objectSpec}:${normalizedPath}`], {
      cwd: repoRoot,
      env: preserveIndexEnv ? process.env : cleanGitEnv(),
      encoding: 'buffer',
      maxBuffer: maxBytes,
      timeout: GIT_TIMEOUT_MS,
    });
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
  } catch (error) {
    const err = error as { stderr?: Buffer | string; code?: string | number };
    const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : (err.stderr ?? '');
    if (/exists on disk, but not in|does not exist in|path .* not in|invalid object name/i.test(stderr) || err.code === 128) {
      return null;
    }
    throw error;
  }
}

/**
 * Reads a single file blob from a Git commit via `git show <sha>:<repoRelPath>` without
 * checking out the entire repository. Returns `null` if the path does not exist at `commitSha`.
 */
export async function readGitFileAtCommit(
  repoRoot: string,
  commitSha: string,
  repoRelPath: string,
  maxBytes: number = MAX_HASHED_FILE_BYTES,
): Promise<Buffer | null> {
  const safeSha = validateRefName(commitSha, 'commit SHA');
  return readGitBlob(repoRoot, safeSha, repoRelPath, maxBytes, false);
}

/**
 * Reads a single file blob from the Git index via `git show :<repoRelPath>` without
 * touching the working tree. Returns `null` if the path is not staged in the index.
 */
export async function readGitFileAtIndex(
  repoRoot: string,
  repoRelPath: string,
  maxBytes: number = MAX_HASHED_FILE_BYTES,
): Promise<Buffer | null> {
  return readGitBlob(repoRoot, '', repoRelPath, maxBytes, true);
}
