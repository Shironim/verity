import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { AdapterInputError } from './adapter-error';
import { readBoundedWorkspaceFile } from './workspace-files';

export interface RepoInvariant {
  id: string;
  paths: string[];
  rule: string;
  severity: 'blocking' | 'warning';
  required_engines: string[];
}

export interface MatchedInvariant extends RepoInvariant {
  matched_files: string[];
}

const INVARIANTS_PATH = '.verity/invariants.yml';
const MAX_INVARIANTS_BYTES = 128 * 1024;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function validateString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AdapterInputError(`Invariant field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

export async function loadRepoInvariants(workspaceRoot: string): Promise<RepoInvariant[]> {
  const targetPath = resolve(workspaceRoot, INVARIANTS_PATH);
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new AdapterInputError(`${INVARIANTS_PATH} must be a regular, non-symlink file.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const raw = (await readBoundedWorkspaceFile(targetPath, workspaceRoot, MAX_INVARIANTS_BYTES)).toString('utf8');
  if (!raw.trim()) return [];

  const doc = parseDocument(raw, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new AdapterInputError(`Invalid YAML in ${INVARIANTS_PATH}: ${doc.errors.map((e) => e.message).join('; ')}`);
  }

  const parsed = doc.toJS({ maxAliasCount: 20 });
  if (parsed === null || parsed === undefined) return [];
  const list = Array.isArray(parsed)
    ? parsed
    : (typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).invariants))
      ? (parsed as Record<string, unknown>).invariants as unknown[]
      : null;

  if (!list) {
    throw new AdapterInputError(`${INVARIANTS_PATH} must contain an array of invariants or { invariants: [...] }.`);
  }

  const seenIds = new Set<string>();
  return list.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AdapterInputError(`Invariant at index ${idx} must be an object.`);
    }
    const row = item as Record<string, unknown>;
    const id = validateString(row.id, `invariants[${idx}].id`);
    if (seenIds.has(id)) throw new AdapterInputError(`Duplicate invariant id '${id}'.`);
    seenIds.add(id);

    if (!Array.isArray(row.paths) || row.paths.length === 0 || row.paths.some((p) => typeof p !== 'string' || !p.trim())) {
      throw new AdapterInputError(`Invariant '${id}' requires a non-empty 'paths' array.`);
    }
    const rule = validateString(row.rule, `invariants[${idx}].rule`);
    const severityRaw = row.severity === undefined ? 'warning' : row.severity;
    if (severityRaw !== 'blocking' && severityRaw !== 'warning') {
      throw new AdapterInputError(`Invariant '${id}' severity must be 'blocking' or 'warning'.`);
    }
    const enginesRaw = row.required_engines === undefined ? [] : row.required_engines;
    if (!Array.isArray(enginesRaw) || enginesRaw.some((e) => typeof e !== 'string' || !e.trim())) {
      throw new AdapterInputError(`Invariant '${id}' required_engines must be an array of strings.`);
    }
    return {
      id,
      paths: (row.paths as string[]).map((p) => p.trim()),
      rule,
      severity: severityRaw,
      required_engines: (enginesRaw as string[]).map((e) => e.trim()),
    };
  });
}

export function matchInvariantsForPaths(invariants: RepoInvariant[], filePaths: string[]): MatchedInvariant[] {
  const matched: MatchedInvariant[] = [];
  for (const inv of invariants) {
    const matchers = inv.paths.map(globToRegExp);
    const hits = filePaths.filter((p) => matchers.some((re) => re.test(p)));
    if (hits.length > 0) {
      matched.push({ ...inv, matched_files: [...new Set(hits)].sort() });
    }
  }
  return matched;
}
