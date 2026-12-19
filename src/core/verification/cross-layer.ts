import { existsSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import type { DriftFinding } from '../adapters/types';
import {
  readGitFileAtCommit,
  readGitFileAtIndex,
  resolveCandidateKind,
  type GitDiffSnapshot,
} from '../foundation/git-diff';
import type { FilePatchLines } from '../foundation/git-patch';
import { globToRegExp } from '../foundation/invariants';
import type { IntegrityConfig } from '../foundation/types';
import { readBoundedWorkspaceFile } from '../foundation/workspace-files';
import { applyIntegrityRuleOverrides } from './integrity-audit';

const ENV_TEMPLATE_CANDIDATES = ['.env.example', '.env.template'];
const BUILTIN_ENV_KEYS = new Set(['NODE_ENV', 'CI', 'HOME', 'PATH', 'PWD', 'PORT', 'DEBUG', 'TZ', 'USER', 'SHELL', 'TMPDIR']);
const ENV_LOOKUP_PATTERNS: RegExp[] = [
  /\bprocess\.env\.([A-Z][A-Z0-9_]{1,63})\b/g,
  /\bimport\.meta\.env\.([A-Z][A-Z0-9_]{1,63})\b/g,
  /\bos\.(?:Getenv|getenv)\(\s*["']([A-Z][A-Z0-9_]{1,63})["']\s*\)/g,
  /\bos\.environ\[\s*["']([A-Z][A-Z0-9_]{1,63})["']\s*\]/g,
  /\bstd::env::var\(\s*"([A-Z][A-Z0-9_]{1,63})"\s*\)/g,
  /\b(?:getenv|env)\(\s*['"]([A-Z][A-Z0-9_]{1,63})['"]/g,
  /\$_ENV\[\s*['"]([A-Z][A-Z0-9_]{1,63})['"]\s*\]/g,
  /\bENV\[\s*['"]([A-Z][A-Z0-9_]{1,63})['"]\s*\]/g,
  /\bENV\.fetch\(\s*['"]([A-Z][A-Z0-9_]{1,63})['"]/g,
  /\bSystem\.getenv\(\s*"([A-Z][A-Z0-9_]{1,63})"\s*\)/g,
  /\bEnvironment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]{1,63})"\s*\)/g,
];

const MIGRATION_FILE_RE = /(?:^|\/)(?:migrations?|alembic\/versions|drizzle|db\/migrate)\/|(?:prisma\/schema\.prisma|db\/schema\.rb)$/i;
const PKG_DEP_KEY_RE = /"(?:dependencies|devDependencies|peerDependencies|optionalDependencies)"/;

interface ManifestLockRule {
  manifest: string;
  lockfiles: string[];
  requireDependencySection?: boolean;
}

const MANIFEST_LOCK_RULES: ManifestLockRule[] = [
  { manifest: 'package.json', lockfiles: ['bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'], requireDependencySection: true },
  { manifest: 'go.mod', lockfiles: ['go.sum'] },
  { manifest: 'Cargo.toml', lockfiles: ['Cargo.lock'] },
  { manifest: 'pyproject.toml', lockfiles: ['uv.lock', 'poetry.lock'] },
  { manifest: 'composer.json', lockfiles: ['composer.lock'] },
  { manifest: 'Gemfile', lockfiles: ['Gemfile.lock'] },
  { manifest: 'build.gradle', lockfiles: ['gradle.lockfile'] },
  { manifest: 'build.gradle.kts', lockfiles: ['gradle.lockfile'] },
];

function parseEnvExampleKeys(content: string): Set<string> {
  const keys = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]{1,63})\s*=/.exec(line);
    if (match?.[1]) keys.add(match[1]);
  }
  return keys;
}

async function readCandidateTextFile(diff: GitDiffSnapshot, relPath: string): Promise<string | null> {
  const repoRel = relative(diff.repo_root, resolve(diff.workspace_root, relPath)).replace(/\\/g, '/') || relPath;
  const kind = resolveCandidateKind(diff);
  if (kind === 'staged') {
    const buf = await readGitFileAtIndex(diff.repo_root, repoRel, 128_000).catch(() => null);
    return buf ? buf.toString('utf8') : null;
  }
  if (kind === 'commit' && diff.candidate_sha) {
    const buf = await readGitFileAtCommit(diff.repo_root, diff.candidate_sha, repoRel, 128_000).catch(() => null);
    return buf ? buf.toString('utf8') : null;
  }
  if (kind !== 'working-tree') {
    return null;
  }
  const abs = resolve(diff.workspace_root, relPath);
  if (!existsSync(abs)) return null;
  try {
    const bytes = await readBoundedWorkspaceFile(abs, diff.workspace_root, 128_000);
    return bytes.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Analyzes cross-layer contract and configuration sync directly from git diff
 * and workspace files without requiring external MCP servers.
 */
export async function analyzeCrossLayerDrift(
  diff: GitDiffSnapshot,
  patches: Map<string, FilePatchLines>,
  config?: IntegrityConfig,
): Promise<DriftFinding[]> {
  if (config?.enabled === false) return [];

  const strict = Boolean(config?.strict);
  const ignoreMatchers = (config?.ignore_paths ?? []).map(globToRegExp);
  const isIgnored = (p: string) => ignoreMatchers.some((re) => re.test(p));
  const changedSet = new Set(diff.changed_files.map((f) => f.path));
  const testSet = new Set(diff.buckets.test_files);
  const findings: DriftFinding[] = [];

  // 1. Env var drift against .env.example / .env.template when present in candidate snapshot.
  const declaredEnvKeys = new Set<string>();
  let envTemplatePath: string | undefined;
  for (const candidate of ENV_TEMPLATE_CANDIDATES) {
    const text = await readCandidateTextFile(diff, candidate);
    if (text === null) continue;
    for (const k of parseEnvExampleKeys(text)) declaredEnvKeys.add(k);
    envTemplatePath = candidate;
  }

  if (envTemplatePath) {
    const missingEnvByKey = new Map<string, Set<string>>();
    let firstEnvLine: number | undefined;
    const codeCandidates = [...new Set([...diff.buckets.js_ts_files, ...diff.buckets.backend_files, ...diff.buckets.ui_files])]
      .filter((p) => !testSet.has(p) && !isIgnored(p));

    for (const filePath of codeCandidates) {
      const patch = patches.get(filePath);
      if (!patch) continue;
      const indexedLines = patch.added_lines?.length
        ? patch.added_lines
        : patch.added.map((text) => ({ line: 0, text }));
      for (const entry of indexedLines) {
        const line = entry.text;
        for (const pattern of ENV_LOOKUP_PATTERNS) {
          pattern.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(line)) !== null) {
            const key = match[1];
            if (!key || BUILTIN_ENV_KEYS.has(key) || declaredEnvKeys.has(key)) continue;
            const files = missingEnvByKey.get(key) ?? new Set<string>();
            files.add(filePath);
            missingEnvByKey.set(key, files);
            if (!firstEnvLine && entry.line > 0) firstEnvLine = entry.line;
          }
        }
      }
    }

    if (missingEnvByKey.size > 0) {
      const keys = [...missingEnvByKey.keys()].sort();
      const affectedFiles = [...new Set([...missingEnvByKey.values()].flatMap((s) => [...s]))].sort();
      findings.push({
        id: `cross-layer:env-drift:${keys.join(',')}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'ENV_CONFIG_DRIFT',
        title: `${keys.length} newly referenced env var(s) missing from '${envTemplatePath}'`,
        file: affectedFiles[0],
        ...(firstEnvLine ? { line: firstEnvLine } : {}),
        related_files: affectedFiles.slice(0, 10),
        detail: `Added code references [${keys.join(', ')}] not documented in '${envTemplatePath}'.`,
        remediation: `Append ${keys.map((k) => `${k}=`).join(', ')} to '${envTemplatePath}'.`,
      });
    }
  }

  // 2. Manifest vs lockfile drift (supports root and monorepo subpackage manifests).
  for (const rule of MANIFEST_LOCK_RULES) {
    const matchingManifests = diff.changed_files
      .map((f) => f.path)
      .filter((p) => (p === rule.manifest || p.endsWith(`/${rule.manifest}`)) && !isIgnored(p));

    for (const manifestPath of matchingManifests) {
      const manifestDir = dirname(manifestPath);
      const lockCandidates = new Set<string>();
      for (const lf of rule.lockfiles) {
        if (manifestDir !== '.') lockCandidates.add(posix.join(manifestDir, lf));
        lockCandidates.add(lf);
      }
      const existingLockfiles = [...lockCandidates].filter((lf) => existsSync(resolve(diff.workspace_root, lf)));
      if (existingLockfiles.length === 0) continue;
      if (existingLockfiles.some((lf) => changedSet.has(lf))) continue;

      if (rule.requireDependencySection) {
        const patch = patches.get(manifestPath);
        const changedLines = [...(patch?.added ?? []), ...(patch?.removed ?? [])];
        const touchesDeps = changedLines.some((l) => PKG_DEP_KEY_RE.test(l) || /"\^?\d+\.\d+/.test(l));
        if (!touchesDeps) continue;
      }

      findings.push({
        id: `cross-layer:lockfile-drift:${manifestPath}`,
        engine: 'integrity',
        severity: 'warning',
        code: 'LOCKFILE_MANIFEST_DRIFT',
        title: `Manifest '${manifestPath}' changed without updating lockfile (${existingLockfiles.join(' / ')})`,
        file: manifestPath,
        related_files: existingLockfiles,
        detail: `'${manifestPath}' was modified while existing lockfile(s) [${existingLockfiles.join(', ')}] remained untouched.`,
        remediation: `Run your package manager install/update so ${existingLockfiles[0]} matches '${manifestPath}'.`,
      });
    }
  }

  // 3. Schema/migration changes without model/backend/test updates.
  const migrationFiles = diff.changed_files
    .map((f) => f.path)
    .filter((p) => MIGRATION_FILE_RE.test(p) && !isIgnored(p));
  if (migrationFiles.length > 0) {
    const nonMigrationCode = [...new Set([...diff.buckets.backend_files, ...diff.buckets.js_ts_files, ...diff.buckets.test_files])]
      .filter((p) => !MIGRATION_FILE_RE.test(p));
    if (nonMigrationCode.length === 0) {
      findings.push({
        id: `cross-layer:schema-sync:${migrationFiles[0]}`,
        engine: 'integrity',
        severity: 'warning',
        code: 'SCHEMA_MIGRATION_SYNC',
        title: `Schema/migration change without accompanying model, query, or test updates`,
        file: migrationFiles[0],
        related_files: migrationFiles.slice(0, 10),
        detail: `Changed schema/migration file(s) [${migrationFiles.slice(0, 5).join(', ')}] without updating application code or tests.`,
        remediation: 'Verify corresponding ORM models, queries, DTOs, and tests reflect the schema change.',
      });
    }
  }

  return applyIntegrityRuleOverrides(findings, config);
}
