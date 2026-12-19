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
  co_change_paths?: string[];
  require_checks?: string[];
  require_spector?: boolean;
}

export interface AutoWaiverRule {
  id: string;
  finding_id: string;
  engine?: string;
  detail_pattern?: string;
  paths?: string[];
  reason: string;
  expires_at?: string;
  max_scope_files?: number;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseWaiverExpiryMs(expiresAt: string): number {
  const trimmed = expiresAt.trim();
  const normalized = DATE_ONLY_RE.test(trimmed) ? `${trimmed}T23:59:59.999Z` : trimmed;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new AdapterInputError(`auto_waivers expires_at '${expiresAt}' must be a valid ISO-8601 date or timestamp.`);
  }
  return parsed;
}

export function isAutoWaiverExpired(rule: Pick<AutoWaiverRule, 'expires_at'>, now: Date = new Date()): boolean {
  if (!rule.expires_at) return false;
  try {
    return now.getTime() > parseWaiverExpiryMs(rule.expires_at);
  } catch {
    return true;
  }
}

export interface InvariantsDocument {
  exempt_paths: string[];
  invariants: RepoInvariant[];
  auto_waivers: AutoWaiverRule[];
}

export interface MatchedInvariant extends RepoInvariant {
  matched_files: string[];
}

const INVARIANTS_PATH = '.verity/invariants.yml';
const MAX_INVARIANTS_BYTES = 128 * 1024;

export function globToRegExp(glob: string): RegExp {
  const regexStr = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === '**/') return '(?:.+/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return `\\${token}`;
  });
  return new RegExp(`^${regexStr}$`);
}

function validateString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AdapterInputError(`Invariant field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

function validateOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new AdapterInputError(`Invariant field '${field}' must be an array of non-empty strings.`);
  }
  return (value as string[]).map((item) => item.trim());
}

export async function loadInvariantsDocument(workspaceRoot: string): Promise<InvariantsDocument> {
  const targetPath = resolve(workspaceRoot, INVARIANTS_PATH);
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new AdapterInputError(`${INVARIANTS_PATH} must be a regular, non-symlink file.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exempt_paths: [], invariants: [], auto_waivers: [] };
    }
    throw error;
  }

  const raw = (await readBoundedWorkspaceFile(targetPath, workspaceRoot, MAX_INVARIANTS_BYTES)).toString('utf8');
  if (!raw.trim()) return { exempt_paths: [], invariants: [], auto_waivers: [] };

  const doc = parseDocument(raw, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new AdapterInputError(`Invalid YAML in ${INVARIANTS_PATH}: ${doc.errors.map((e) => e.message).join('; ')}`);
  }

  const parsed = doc.toJS({ maxAliasCount: 20 });
  if (parsed === null || parsed === undefined) return { exempt_paths: [], invariants: [], auto_waivers: [] };

  let exemptPaths: string[] = [];
  let list: unknown[] | null = null;
  let autoWaiversRaw: unknown[] = [];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    exemptPaths = validateOptionalStringArray(obj.exempt_paths, 'exempt_paths') ?? [];
    if (obj.invariants === undefined) {
      list = [];
    } else if (Array.isArray(obj.invariants)) {
      list = obj.invariants as unknown[];
    }
    if (obj.auto_waivers !== undefined) {
      if (!Array.isArray(obj.auto_waivers)) {
        throw new AdapterInputError(`${INVARIANTS_PATH} auto_waivers must be an array.`);
      }
      autoWaiversRaw = obj.auto_waivers as unknown[];
    }
  }

  if (!list) {
    throw new AdapterInputError(`${INVARIANTS_PATH} must contain an array of invariants or { invariants: [...] }.`);
  }

  const seenIds = new Set<string>();
  const invariants = list.map((item, idx) => {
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
    const severity: 'blocking' | 'warning' = severityRaw;
    const enginesRaw = row.required_engines === undefined ? [] : row.required_engines;
    if (!Array.isArray(enginesRaw) || enginesRaw.some((e) => typeof e !== 'string' || !e.trim())) {
      throw new AdapterInputError(`Invariant '${id}' required_engines must be an array of strings.`);
    }
    const coChangePaths = validateOptionalStringArray(row.co_change_paths, `invariants[${idx}].co_change_paths`);
    const requireChecks = validateOptionalStringArray(row.require_checks, `invariants[${idx}].require_checks`);
    if (row.require_spector !== undefined && typeof row.require_spector !== 'boolean') {
      throw new AdapterInputError(`Invariant '${id}' require_spector must be a boolean.`);
    }

    return {
      id,
      paths: (row.paths as string[]).map((p) => p.trim()),
      rule,
      severity,
      required_engines: (enginesRaw as string[]).map((e) => e.trim()),
      ...(coChangePaths?.length ? { co_change_paths: coChangePaths } : {}),
      ...(requireChecks?.length ? { require_checks: requireChecks } : {}),
      ...(row.require_spector === true ? { require_spector: true } : {}),
    };
  });

  const seenAutoWaiverIds = new Set<string>();
  const autoWaivers: AutoWaiverRule[] = autoWaiversRaw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AdapterInputError(`auto_waivers[${idx}] must be an object.`);
    }
    const row = item as Record<string, unknown>;
    const id = validateString(row.id, `auto_waivers[${idx}].id`);
    if (seenAutoWaiverIds.has(id)) throw new AdapterInputError(`Duplicate auto_waiver id '${id}'.`);
    seenAutoWaiverIds.add(id);

    const findingId = validateString(row.finding_id, `auto_waivers[${idx}].finding_id`);
    const reason = validateString(row.reason, `auto_waivers[${idx}].reason`);
    const engine = row.engine === undefined ? undefined : validateString(row.engine, `auto_waivers[${idx}].engine`);
    const detailPattern =
      row.detail_pattern === undefined ? undefined : validateString(row.detail_pattern, `auto_waivers[${idx}].detail_pattern`);
    const paths = validateOptionalStringArray(row.paths, `auto_waivers[${idx}].paths`);
    if (paths !== undefined && paths.length === 0) {
      throw new AdapterInputError(`auto_waivers[${idx}].paths must be a non-empty array when provided.`);
    }
    const expiresAt = row.expires_at === undefined ? undefined : validateString(row.expires_at, `auto_waivers[${idx}].expires_at`);
    if (expiresAt !== undefined) {
      parseWaiverExpiryMs(expiresAt);
    }
    let maxScopeFiles: number | undefined;
    if (row.max_scope_files !== undefined) {
      if (typeof row.max_scope_files !== 'number' || !Number.isInteger(row.max_scope_files) || row.max_scope_files < 1) {
        throw new AdapterInputError(`auto_waivers[${idx}].max_scope_files must be a positive integer.`);
      }
      maxScopeFiles = row.max_scope_files;
    }

    return {
      id,
      finding_id: findingId,
      reason,
      ...(engine !== undefined ? { engine } : {}),
      ...(detailPattern !== undefined ? { detail_pattern: detailPattern } : {}),
      ...(paths !== undefined ? { paths } : {}),
      ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
      ...(maxScopeFiles !== undefined ? { max_scope_files: maxScopeFiles } : {}),
    };
  });

  return { exempt_paths: exemptPaths, invariants, auto_waivers: autoWaivers };
}

export function matchesAutoWaiverShape(
  rule: AutoWaiverRule,
  target: { id: string; engine?: string; title?: string; detail?: string; file?: string },
  changedPaths: string[],
): boolean {
  if (!globToRegExp(rule.finding_id).test(target.id)) return false;
  if (rule.engine && target.engine !== rule.engine) return false;
  if (rule.detail_pattern) {
    const haystack = `${target.title ?? ''} ${target.detail ?? ''}`.toLowerCase();
    if (!haystack.includes(rule.detail_pattern.toLowerCase())) return false;
  }
  if (rule.paths?.length) {
    const pathMatchers = rule.paths.map(globToRegExp);
    if (target.file) {
      if (!pathMatchers.some((re) => re.test(target.file!))) return false;
    } else if (!changedPaths.some((p) => pathMatchers.some((re) => re.test(p)))) {
      return false;
    }
  }
  return true;
}

export function matchesAutoWaiver(
  rule: AutoWaiverRule,
  target: { id: string; engine?: string; title?: string; detail?: string; file?: string },
  changedPaths: string[],
  now: Date = new Date(),
): boolean {
  if (isAutoWaiverExpired(rule, now)) return false;
  if (rule.max_scope_files !== undefined && changedPaths.length > rule.max_scope_files) return false;
  return matchesAutoWaiverShape(rule, target, changedPaths);
}

export async function loadRepoInvariants(workspaceRoot: string): Promise<RepoInvariant[]> {
  const doc = await loadInvariantsDocument(workspaceRoot);
  return doc.invariants;
}

export function filterNonExemptPaths(filePaths: string[], exemptGlobs: string[]): string[] {
  if (exemptGlobs.length === 0) return filePaths;
  const exemptMatchers = exemptGlobs.map(globToRegExp);
  return filePaths.filter((p) => !exemptMatchers.some((re) => re.test(p)));
}

export function matchInvariantsForPaths(
  invariants: RepoInvariant[],
  filePaths: string[],
  exemptGlobs: string[] = [],
): MatchedInvariant[] {
  const effectivePaths = filterNonExemptPaths(filePaths, exemptGlobs);
  const matched: MatchedInvariant[] = [];
  for (const inv of invariants) {
    const matchers = inv.paths.map(globToRegExp);
    const hits = effectivePaths.filter((p) => matchers.some((re) => re.test(p)));
    if (hits.length > 0) {
      matched.push({ ...inv, matched_files: [...new Set(hits)].sort() });
    }
  }
  return matched;
}
