import { relative, resolve } from 'node:path';
import { resolveCandidateKind, runGit, toWorkspaceRelative, type GitDiffSnapshot } from './git-diff';
import { readBoundedWorkspaceFile } from './workspace-files';

export interface PatchLineEntry {
  line: number;
  text: string;
}

export interface FilePatchLines {
  added: string[];
  removed: string[];
  added_lines?: PatchLineEntry[];
  removed_lines?: PatchLineEntry[];
}

export interface CollectGitPatchResult {
  patches: Map<string, FilePatchLines>;
  truncated: boolean;
  omitted_count: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedZeroPatch(
  rawPatch: string,
  repoRoot: string,
  workspaceRoot: string,
): Map<string, FilePatchLines> {
  const result = new Map<string, FilePatchLines>();
  let currentPath: string | null = null;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawPatch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentPath = null;
      inHunk = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).replace(/\r?\n$/, '');
      if (target === '/dev/null') {
        currentPath = null;
      } else {
        const repoRel = target.startsWith('b/') ? target.slice(2) : target;
        currentPath = toWorkspaceRelative(repoRoot, workspaceRoot, repoRel);
        if (currentPath && !result.has(currentPath)) {
          result.set(currentPath, { added: [], removed: [], added_lines: [], removed_lines: [] });
        }
      }
      inHunk = false;
      continue;
    }
    if (line.startsWith('--- ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER_RE.exec(line);
      oldLine = match ? Number.parseInt(match[1]!, 10) : 0;
      newLine = match ? Number.parseInt(match[2]!, 10) : 0;
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentPath) continue;
    const entry = result.get(currentPath);
    if (!entry) continue;
    if (line.startsWith('+')) {
      const text = line.slice(1);
      entry.added.push(text);
      if (newLine > 0) {
        entry.added_lines?.push({ line: newLine, text });
        newLine += 1;
      }
    } else if (line.startsWith('-')) {
      const text = line.slice(1);
      entry.removed.push(text);
      if (oldLine > 0) {
        entry.removed_lines?.push({ line: oldLine, text });
        oldLine += 1;
      }
    }
  }

  return result;
}

/**
 * Collects bounded added/removed line arrays for the specified workspace-relative paths
 * across the diff represented by `snapshot`.
 */
export async function collectGitPatchLines(
  snapshot: GitDiffSnapshot,
  paths: string[],
): Promise<CollectGitPatchResult> {
  const uniquePaths = [...new Set(paths)];
  const MAX_PATCH_PATHS = 100;
  const truncated = uniquePaths.length > MAX_PATCH_PATHS;
  const omittedCount = truncated ? uniquePaths.length - MAX_PATCH_PATHS : 0;
  const boundedPaths = uniquePaths.slice(0, MAX_PATCH_PATHS);
  if (boundedPaths.length === 0) {
    return { patches: new Map(), truncated: false, omitted_count: 0 };
  }

  const repoPaths = boundedPaths.map((p) => relative(snapshot.repo_root, resolve(snapshot.workspace_root, p)) || p);
  const baseArgs = ['-c', 'core.quotepath=false', 'diff', '--unified=0', '--no-ext-diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
  let args: string[];
  let preserveIndex = false;
  const kind = resolveCandidateKind(snapshot);
  if (kind === 'working-tree') {
    args = [...baseArgs, snapshot.base_sha, '--', ...repoPaths];
    preserveIndex = true;
  } else if (kind === 'staged') {
    args = [...baseArgs, '--cached', snapshot.base_sha, '--', ...repoPaths];
    preserveIndex = true;
  } else if (kind === 'commit' && snapshot.candidate_sha) {
    args = [...baseArgs, snapshot.base_sha, snapshot.candidate_sha, '--', ...repoPaths];
  } else {
    return { patches: new Map(), truncated, omitted_count: omittedCount };
  }

  let rawPatch = '';
  try {
    rawPatch = await runGit(snapshot.repo_root, args, preserveIndex);
  } catch {
    rawPatch = '';
  }
  const map = parseUnifiedZeroPatch(rawPatch, snapshot.repo_root, snapshot.workspace_root);

  // Include untracked files in working-tree mode so new files are also audited.
  if (kind === 'working-tree') {
    const untrackedSet = new Set(
      snapshot.changed_files.filter((f) => f.untracked).map((f) => f.path),
    );
    for (const relPath of boundedPaths) {
      if (!untrackedSet.has(relPath) || map.has(relPath)) continue;
      try {
        const bytes = await readBoundedWorkspaceFile(resolve(snapshot.workspace_root, relPath), snapshot.workspace_root, 256_000);
        const lines = bytes.toString('utf8').split(/\r?\n/);
        map.set(relPath, {
          added: lines,
          removed: [],
          added_lines: lines.map((text, idx) => ({ line: idx + 1, text })),
          removed_lines: [],
        });
      } catch {
        // Ignore unreadable or oversized untracked files.
      }
    }
  }

  return { patches: map, truncated, omitted_count: omittedCount };
}
