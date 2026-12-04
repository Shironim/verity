import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AdapterInputError } from './adapter-error';
import { isWithin, readBoundedWorkspaceFile } from './workspace-files';

const execFileAsync = promisify(execFile);

const MAX_GIT_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_HASHED_FILE_BYTES = 5 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;

export type ChangedFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T';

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
  candidate: string;
  candidate_sha: string | null;
  diff_fingerprint: string;
  changed_files: ChangedFileEntry[];
  buckets: DiffFileBuckets;
  patch_excerpt: string;
  patch_truncated: boolean;
}

const UI_EXT_RE = /\.(?:vue|svelte|astro|tsx|jsx|css|scss|sass|less|html)$/i;
const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const NON_JS_BACKEND_EXT_RE = /\.(?:go|py|php|rs|java|cs|rb|kt|scala|sql)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[^./]+$/i;
const OPENAPI_FILE_RE = /(?:^|\/)(?:openapi|swagger)(?:[-_.][^/]+)?\.(?:ya?ml|json)$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|pnpm-workspace\.yaml|go\.mod|pyproject\.toml|composer\.json|Cargo\.toml|\.verity\/[^/]+)$/i;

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

async function runGit(cwd: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync('git', ['--literal-pathspecs', ...args], {
      cwd,
      env: cleanGitEnv(),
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
    if (UI_EXT_RE.test(p)) {
      buckets.ui_files.push(p);
    }
    if (JS_TS_EXT_RE.test(p)) {
      buckets.js_ts_files.push(p);
    }
    if (NON_JS_BACKEND_EXT_RE.test(p) || /\.(?:[cm]?[jt]s)$/i.test(p)) {
      buckets.backend_files.push(p);
    }
  }

  return buckets;
}

function toWorkspaceRelative(repoRoot: string, workspaceRoot: string, repoRelPath: string): string | null {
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

  const baseSha = await resolveCommitSha(repoRoot, baseRef, 'base');
  const isWorkingTree = candidate.trim() === 'working-tree';
  const candidateSha = isWorkingTree ? null : await resolveCommitSha(repoRoot, candidate, 'candidate');

  const scopeArg = relative(repoRoot, workspaceRoot).split(sep).join('/') || '.';
  const diffRange = candidateSha ? [baseSha, candidateSha] : [baseSha];

  const [nameStatusRaw, numstatRaw, patchRaw, untrackedRaw] = await Promise.all([
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', ...diffRange, '--', scopeArg]),
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', '-z', ...diffRange, '--', scopeArg]),
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=1', ...diffRange, '--', scopeArg]),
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
  if (isWorkingTree && untrackedRaw) {
    for (const repoRel of untrackedRaw.split('\0').filter(Boolean)) {
      const rel = toWorkspaceRelative(repoRoot, workspaceRoot, repoRel);
      if (!rel || entriesByPath.has(rel)) continue;
      let lineCount = 0;
      try {
        const abs = resolve(workspaceRoot, rel);
        const bytes = await readBoundedWorkspaceFile(abs, workspaceRoot, MAX_HASHED_FILE_BYTES);
        untrackedHashes[rel] = createHash('sha256').update(bytes).digest('hex');
        lineCount = bytes.toString('utf8').split(/\r?\n/).length;
      } catch {
        untrackedHashes[rel] = 'unreadable';
      }
      entriesByPath.set(rel, {
        path: rel,
        status: 'A',
        added_lines: lineCount,
        removed_lines: 0,
        untracked: true,
      });
    }
  }

  const changedFiles = [...entriesByPath.values()].sort((a, b) => a.path.localeCompare(b.path));

  // For working-tree diffs, hash current bytes of non-deleted changed files so fingerprint catches edits reliably.
  const workingHashes: Record<string, string> = {};
  if (isWorkingTree) {
    for (const entry of changedFiles) {
      if (entry.status === 'D') continue;
      if (untrackedHashes[entry.path]) {
        workingHashes[entry.path] = untrackedHashes[entry.path]!;
        continue;
      }
      try {
        const abs = resolve(workspaceRoot, entry.path);
        const bytes = await readBoundedWorkspaceFile(abs, workspaceRoot, MAX_HASHED_FILE_BYTES);
        workingHashes[entry.path] = createHash('sha256').update(bytes).digest('hex');
      } catch {
        workingHashes[entry.path] = 'unreadable';
      }
    }
  }

  const patchHash = createHash('sha256').update(patchRaw).digest('hex');
  const diffFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        base_sha: baseSha,
        candidate: candidateSha ?? 'working-tree',
        patch_sha256: patchHash,
        files: changedFiles.map((f) => [f.path, f.status, workingHashes[f.path] ?? null]),
      }),
    )
    .digest('hex');

  const patchTruncated = Buffer.byteLength(patchRaw, 'utf8') > MAX_PATCH_BYTES;
  const patchExcerpt = patchTruncated ? patchRaw.slice(0, MAX_PATCH_BYTES) : patchRaw;

  return {
    workspace_root: workspaceRoot,
    repo_root: repoRoot,
    base_ref: baseRef,
    base_sha: baseSha,
    candidate: candidateSha ?? 'working-tree',
    candidate_sha: candidateSha,
    diff_fingerprint: diffFingerprint,
    changed_files: changedFiles,
    buckets: classifyChangedFiles(changedFiles),
    patch_excerpt: patchExcerpt,
    patch_truncated: patchTruncated,
  };
}

/**
 * Materializes a temporary detached Git worktree for `baseSha` so tools that resolve
 * relative `$ref`s on disk (like `openapi-mcp`) never leak into working-tree files.
 */
export async function withBaseWorktree<T>(
  repoRoot: string,
  baseSha: string,
  fn: (worktreeDir: string) => Promise<T>,
): Promise<T> {
  const safeSha = validateRefName(baseSha, 'base SHA');
  const tempRoot = await mkdtemp(join(tmpdir(), 'verity-base-wt-'));
  const worktreeDir = join(tempRoot, 'wt');
  try {
    await runGit(repoRoot, ['worktree', 'add', '--detach', worktreeDir, safeSha]);
    return await fn(worktreeDir);
  } finally {
    await runGit(repoRoot, ['worktree', 'remove', '--force', worktreeDir]).catch(() => {});
    await runGit(repoRoot, ['worktree', 'prune']).catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
