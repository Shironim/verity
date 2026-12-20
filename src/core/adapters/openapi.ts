import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { EMPTY_TREE_SHA, readGitFileAtCommit, readGitFileAtIndex, type GitDiffSnapshot } from '../foundation/git-diff';
import type { VerificationConfig } from '../foundation/types';
import { isWithin, readBoundedWorkspaceFile } from '../foundation/workspace-files';
import { loadOpenApiEngineModule } from './in-process-bridge';
import {
  extractJsonFromMcpText,
  resolveAdapterCommand,
  type AdapterExecutionContext,
  type DriftFinding,
  type EndpointChangeRef,
  type LayerResult,
  type VerifierAdapter,
} from './types';

const MAX_OPENAPI_SPECS = 5;
const MAX_SPEC_COPY_FILES = 128;
const MAX_SPEC_COPY_BYTES = 8 * 1024 * 1024;
const REF_PATTERN = /(?:^|[\s,{])['"]?\$ref['"]?\s*:\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([^\s#,}\]]+))/gm;
const OPENAPI_ROOT_FILENAMES = ['openapi.yml', 'openapi.yaml', 'openapi.json', 'swagger.yml', 'swagger.yaml', 'swagger.json'] as const;
const OPENAPI_DIRECT_SUBDIRS = ['api', 'docs', 'spec', 'specs', 'openapi', 'backend'] as const;
const OPENAPI_MONOREPO_CONTAINERS = ['services', 'apps', 'packages', 'backend'] as const;
const IGNORED_DATA_FILE_RE = /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig(?:\.[^/]+)?\.json|jsconfig(?:\.[^/]+)?\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/i;

/**
 * Shallow O(1) discovery of conventional root OpenAPI specs across single repos and monorepos.
 * Never performs a recursive full-repo walk.
 */
function findShallowOpenApiRootSpecs(workspaceRoot: string): string[] {
  const found = new Set<string>();
  const checkDir = (relDir: string): void => {
    const absDir = relDir ? join(workspaceRoot, relDir) : workspaceRoot;
    if (!existsSync(absDir)) return;
    for (const filename of OPENAPI_ROOT_FILENAMES) {
      if (existsSync(join(absDir, filename))) {
        found.add(relDir ? `${relDir}/${filename}` : filename);
      }
    }
  };

  checkDir('');
  for (const sub of OPENAPI_DIRECT_SUBDIRS) checkDir(sub);

  for (const container of OPENAPI_MONOREPO_CONTAINERS) {
    const containerAbs = join(workspaceRoot, container);
    if (!existsSync(containerAbs)) continue;
    try {
      const entries = readdirSync(containerAbs, { withFileTypes: true }).slice(0, 24);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        checkDir(`${container}/${entry.name}`);
        checkDir(`${container}/${entry.name}/docs`);
        checkDir(`${container}/${entry.name}/api`);
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  return [...found].sort();
}

function getChangedCandidateSpecDataFiles(diff: GitDiffSnapshot): string[] {
  return diff.changed_files
    .map((c) => c.path)
    .filter((p) => /\.(?:ya?ml|json)$/i.test(p) && !IGNORED_DATA_FILE_RE.test(p));
}

async function specClosureTouchesAnyFile(
  rootSpecRel: string,
  changedSet: ReadonlySet<string>,
  readFileBytes: (workspaceRelPath: string) => Promise<Buffer | null>,
): Promise<boolean> {
  const visited = new Set<string>([rootSpecRel]);
  const queue: string[] = [rootSpecRel];

  while (queue.length > 0 && visited.size <= MAX_SPEC_COPY_FILES) {
    const current = queue.shift()!;
    if (changedSet.has(current)) return true;
    const bytes = await readFileBytes(current);
    if (!bytes) continue;
    const refs = extractRelativeRefPaths(bytes.toString('utf8'), current);
    for (const refRel of refs) {
      if (changedSet.has(refRel)) return true;
      if (!visited.has(refRel)) {
        visited.add(refRel);
        queue.push(refRel);
      }
    }
  }
  return false;
}

function normalizeRelativeRef(rawRef: string, baseDir: string): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const filePart = trimmed.split('#')[0]?.trim();
  if (!filePart) return null;
  const normalized = posix.normalize(baseDir === '.' ? filePart : posix.join(baseDir, filePart));
  if (!normalized || normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

function collectRefsFromAst(node: unknown, baseDir: string, out: Set<string>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 64) return;
  if (Array.isArray(node)) {
    for (const item of node) collectRefsFromAst(item, baseDir, out, depth + 1);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === '$ref' && typeof value === 'string') {
      const normalized = normalizeRelativeRef(value, baseDir);
      if (normalized) out.add(normalized);
    } else if (value && typeof value === 'object') {
      collectRefsFromAst(value, baseDir, out, depth + 1);
    }
  }
}

export function extractRelativeRefPaths(source: string, currentRelPath: string): string[] {
  const baseDir = posix.dirname(currentRelPath.replace(/\\/g, '/'));
  const results = new Set<string>();

  // Prefer real YAML/JSON AST parsing (handles multiline folded scalars, anchors, and ignores comments).
  try {
    const doc = parseDocument(source, { uniqueKeys: false });
    if (doc.errors.length === 0) {
      const parsed: unknown = doc.toJS({ maxAliasCount: 50 });
      collectRefsFromAst(parsed, baseDir, results);
      return [...results];
    }
  } catch {
    // Fall through to regex extraction for syntactically broken specs so diagnostics can still run.
  }

  REF_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REF_PATTERN.exec(source)) !== null) {
    const rawRef = match[1] ?? match[2] ?? match[3] ?? '';
    const normalized = normalizeRelativeRef(rawRef, baseDir);
    if (normalized) results.add(normalized);
  }
  return [...results];
}

async function materializeRefScopedSpecs(options: {
  entryRelPaths: string[];
  targetDir: string;
  readFileBytes: (workspaceRelPath: string) => Promise<Buffer | null>;
}): Promise<Set<string>> {
  const { entryRelPaths, targetDir, readFileBytes } = options;
  const written = new Set<string>();
  const queued = new Set<string>();
  const queue: string[] = [];

  for (const rel of entryRelPaths) {
    const norm = posix.normalize(rel.replace(/\\/g, '/'));
    if (!norm || norm.startsWith('/') || norm === '..' || norm.startsWith('../') || queued.has(norm)) continue;
    queued.add(norm);
    queue.push(norm);
  }

  let filesCopied = 0;
  let bytesCopied = 0;

  while (queue.length > 0 && filesCopied < MAX_SPEC_COPY_FILES) {
    const rel = queue.shift()!;
    const bytes = await readFileBytes(rel);
    if (!bytes) continue;
    if (bytes.byteLength > MAX_SPEC_COPY_BYTES || bytesCopied + bytes.byteLength > MAX_SPEC_COPY_BYTES) continue;

    const dest = resolve(targetDir, rel);
    if (!isWithin(targetDir, dest)) continue;
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes);
    written.add(rel);
    filesCopied += 1;
    bytesCopied += bytes.byteLength;

    if (/\.(?:ya?ml|json)$/i.test(rel)) {
      const refs = extractRelativeRefPaths(bytes.toString('utf8'), rel);
      for (const nextRel of refs) {
        if (!queued.has(nextRel)) {
          queued.add(nextRel);
          queue.push(nextRel);
        }
      }
    }
  }

  return written;
}

function extractOpenApiServerUrls(source: string): string[] {
  try {
    const doc = parseDocument(source, { uniqueKeys: false });
    if (doc.errors.length > 0) return [];
    const parsed = doc.toJS({ maxAliasCount: 50 });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const spec = parsed as Record<string, unknown>;
    const urls: string[] = [];

    if (Array.isArray(spec.servers)) {
      for (const entry of spec.servers) {
        if (!entry || typeof entry !== 'object') continue;
        const rawUrl = (entry as Record<string, unknown>).url;
        if (typeof rawUrl === 'string' && rawUrl.trim()) {
          urls.push(rawUrl.trim());
        }
      }
    }

    if (typeof spec.host === 'string' && spec.host.trim()) {
      const host = spec.host.trim();
      const basePath = typeof spec.basePath === 'string' ? spec.basePath.trim() : '';
      const rawSchemes = Array.isArray(spec.schemes)
        ? spec.schemes.filter((s): s is string => typeof s === 'string' && /^(?:https?)$/i.test(s.trim()))
        : [];
      const schemes = rawSchemes.length > 0 ? rawSchemes : ['https'];
      for (const scheme of schemes) {
        const suffix = basePath ? (basePath.startsWith('/') ? basePath : `/${basePath}`) : '';
        urls.push(`${scheme.toLowerCase()}://${host}${suffix}`);
      }
    }

    return [...new Set(urls)];
  } catch {
    return [];
  }
}

function parseDiffEndpoint(entry: Record<string, unknown>): { method: string; path: string } {
  const rawMethod = typeof entry.method === 'string' ? entry.method.trim().toUpperCase() : '';
  const rawPath = typeof entry.path === 'string' ? entry.path.trim() : '';
  if (rawMethod || rawPath) {
    return { method: rawMethod, path: rawPath };
  }
  const rawEndpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
  if (!rawEndpoint) return { method: '', path: '' };
  const match = rawEndpoint.match(/^([A-Za-z]+)\s+(.+)$/);
  if (match) {
    return { method: match[1]!.toUpperCase(), path: match[2]!.trim() };
  }
  return { method: '', path: rawEndpoint };
}

export const openapiAdapter: VerifierAdapter = {
  id: 'openapi',

  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean {
    if (config?.engines?.openapi?.enabled === false) return false;
    if (diff.buckets.openapi_files.length > 0) return true;
    // Also trigger when a child $ref schema (.yml/.yaml/.json) changed in a workspace that has a root OpenAPI spec.
    if (getChangedCandidateSpecDataFiles(diff).length === 0) return false;
    return findShallowOpenApiRootSpecs(diff.workspace_root).length > 0;
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal } = ctx;
    const cfg = config?.engines?.openapi;
    const openApiEngine = !cfg?.command && runtime.supportsInProcess ? await loadOpenApiEngineModule() : null;
    const resolved = openApiEngine
      ? null
      : resolveAdapterCommand(cfg?.command, ['openapi-mcp'], diff.workspace_root, runtime);
    if (!openApiEngine && !resolved) {
      return {
        engine: 'openapi',
        status: 'SKIPPED',
        duration_ms: Date.now() - started,
        findings: [],
        limitations: ['openapi-mcp executable not found in workspace or PATH'],
      };
    }

    const bin = resolved?.bin ?? '';
    const prefixArgs = resolved?.prefixArgs ?? [];
    const timeoutMs = cfg?.timeout_ms ?? 30_000;
    const findings: DriftFinding[] = [];
    const endpointChanges: EndpointChangeRef[] = [];
    const limitations: string[] = ['static_spec_analysis_only'];

    const workspaceRelFromRepo = relative(diff.repo_root, diff.workspace_root).split(sep).join('/');
    const toRepoRel = (workspaceRel: string): string =>
      workspaceRelFromRepo ? `${workspaceRelFromRepo}/${workspaceRel}` : workspaceRel;

    const readWorkingFile = async (workspaceRel: string): Promise<Buffer | null> => {
      try {
        const abs = resolve(diff.workspace_root, workspaceRel);
        if (!isWithin(diff.workspace_root, abs)) return null;
        return await readBoundedWorkspaceFile(abs, diff.workspace_root, MAX_SPEC_COPY_BYTES);
      } catch {
        return null;
      }
    };

    const isStaged = diff.candidate === 'staged';
    const readCandidateFile = (workspaceRel: string): Promise<Buffer | null> =>
      diff.candidate_sha
        ? readGitFileAtCommit(diff.repo_root, diff.candidate_sha, toRepoRel(workspaceRel), MAX_SPEC_COPY_BYTES)
        : isStaged
          ? readGitFileAtIndex(diff.repo_root, toRepoRel(workspaceRel), MAX_SPEC_COPY_BYTES)
          : readWorkingFile(workspaceRel);

    const affectedSpecSet = new Set<string>(diff.buckets.openapi_files);
    const indirectTriggeredSpecs = new Set<string>();
    const changedDataFiles = getChangedCandidateSpecDataFiles(diff);
    if (changedDataFiles.length > 0) {
      const changedDataSet = new Set(changedDataFiles);
      const shallowRoots = findShallowOpenApiRootSpecs(diff.workspace_root);
      for (const rootSpec of shallowRoots) {
        if (affectedSpecSet.has(rootSpec)) continue;
        if (await specClosureTouchesAnyFile(rootSpec, changedDataSet, readCandidateFile)) {
          affectedSpecSet.add(rootSpec);
          indirectTriggeredSpecs.add(rootSpec);
        }
      }
    }

    const allAffectedSpecs = [...affectedSpecSet].sort();
    if (allAffectedSpecs.length === 0) {
      return {
        engine: 'openapi',
        status: 'SKIPPED',
        duration_ms: Date.now() - started,
        findings: [],
        limitations: ['not_applicable_to_diff'],
      };
    }

    if (allAffectedSpecs.length > MAX_OPENAPI_SPECS) {
      limitations.push('openapi_diff_truncated');
    }
    const targetSpecs = allAffectedSpecs.slice(0, MAX_OPENAPI_SPECS);
    let sawInfraUnknown = false;

    const specsToDiff = diff.unborn_head || diff.base_sha === EMPTY_TREE_SHA
      ? []
      : targetSpecs.filter((specRel) => {
          if (indirectTriggeredSpecs.has(specRel)) return true;
          const meta = diff.changed_files.find((c) => c.path === specRel);
          return Boolean(meta && meta.status !== 'A' && meta.status !== 'D');
        });

    const needsSandbox = Boolean(diff.candidate_sha) || isStaged || specsToDiff.length > 0;
    const sandboxRoot = needsSandbox ? await mkdtemp(join(tmpdir(), 'verity-oas-diff-')) : undefined;

    try {
      const targetCopyRoot = sandboxRoot ? join(sandboxRoot, 'target') : undefined;
      if (targetCopyRoot) {
        await mkdir(targetCopyRoot, { recursive: true });
        const nonDeletedSpecs = targetSpecs.filter(
          (specRel) => diff.changed_files.find((c) => c.path === specRel)?.status !== 'D',
        );
        await materializeRefScopedSpecs({
          entryRelPaths: nonDeletedSpecs,
          targetDir: targetCopyRoot,
          readFileBytes: diff.candidate_sha || isStaged ? readCandidateFile : readWorkingFile,
        });
      }

      const checkRoot = (diff.candidate_sha || isStaged) && targetCopyRoot ? targetCopyRoot : diff.workspace_root;
      const specServerUrls = new Map<string, string[]>();
      const getSpecServerUrls = async (specRel: string): Promise<string[]> => {
        const cached = specServerUrls.get(specRel);
        if (cached) return cached;
        const bytes = await readCandidateFile(specRel);
        const extracted = bytes ? extractOpenApiServerUrls(bytes.toString('utf8')) : [];
        specServerUrls.set(specRel, extracted);
        return extracted;
      };
      const activeCheckSpecs = targetSpecs.filter(
        (specRel) => diff.changed_files.find((c) => c.path === specRel)?.status !== 'D',
      );
      const pushDiagnosticIssues = (specRel: string, parsed: Record<string, unknown>): boolean => {
        const issues = Array.isArray(parsed.issues) ? (parsed.issues as Array<Record<string, unknown>>) : [];
        let sawErrorIssue = false;
        for (const issue of issues) {
          const sev = String(issue.severity ?? 'error').toLowerCase();
          const isErr = sev === 'error';
          if (isErr) sawErrorIssue = true;
          findings.push({
            id: `openapi:diag:${specRel}:${String(issue.code ?? 'ISSUE')}:${String(issue.line ?? 0)}`,
            engine: 'openapi',
            severity: isErr ? 'blocking' : sev === 'warning' ? 'warning' : 'info',
            code: 'API_SPEC_INVALID',
            title: String(issue.message ?? issue.code ?? 'OpenAPI diagnostic'),
            file: specRel,
            ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
            detail: `${String(issue.code ?? 'DIAGNOSTIC')}: ${String(issue.message ?? '')}`,
          });
        }
        return sawErrorIssue;
      };
      const pushDiffChanges = async (specRel: string, parsedDiff: Record<string, unknown>): Promise<void> => {
        const breaking = Array.isArray(parsedDiff.breaking) ? (parsedDiff.breaking as Array<Record<string, unknown>>) : [];
        const nonBreaking = Array.isArray(parsedDiff.nonBreaking) ? (parsedDiff.nonBreaking as Array<Record<string, unknown>>) : [];
        const serverUrls = await getSpecServerUrls(specRel);
        for (const b of breaking) {
          const { method, path } = parseDiffEndpoint(b);
          const changeCode = String(b.code ?? 'BREAKING_CHANGE');
          const endpointLabel = [method, path].filter(Boolean).join(' ') || 'unknown endpoint';
          const detail = String(b.message ?? `${changeCode} on ${endpointLabel}`);
          endpointChanges.push({
            method,
            path,
            change_code: changeCode,
            breaking: true,
            detail,
            spec_file: specRel,
            ...(serverUrls.length > 0 ? { server_urls: serverUrls } : {}),
          });
          findings.push({
            id: `openapi:breaking:${specRel}:${method}:${path}:${changeCode}`,
            engine: 'openapi',
            severity: 'blocking',
            code: 'API_BREAKING_CHANGE',
            title: `Breaking OpenAPI change: ${endpointLabel} (${changeCode})`,
            file: specRel,
            detail,
            remediation: 'Update frontend consumers and document/version the API change or record an explicit waiver.',
          });
        }
        for (const nb of nonBreaking.slice(0, 25)) {
          const { method, path } = parseDiffEndpoint(nb);
          const changeCode = String(nb.code ?? 'NON_BREAKING_CHANGE');
          const endpointLabel = [method, path].filter(Boolean).join(' ') || 'unknown endpoint';
          const detail = String(nb.message ?? `${changeCode} on ${endpointLabel}`);
          endpointChanges.push({
            method,
            path,
            change_code: changeCode,
            breaking: false,
            detail,
            spec_file: specRel,
            ...(serverUrls.length > 0 ? { server_urls: serverUrls } : {}),
          });
        }
      };

      if (openApiEngine) {
        for (const specRel of activeCheckSpecs) {
          try {
            const report = openApiEngine.diagnoseOpenApiSpec({
              rootDir: checkRoot,
              specPath: specRel,
              allowedRootDir: checkRoot,
            });
            pushDiagnosticIssues(specRel, report);
          } catch (err) {
            sawInfraUnknown = true;
            findings.push({
              id: `openapi:check-err:${specRel}`,
              engine: 'openapi',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: `OpenAPI check failed for ${specRel}`,
              file: specRel,
              detail: (err instanceof Error ? err.message : String(err)).slice(0, 500),
            });
          }
        }
      } else {
        const checkResults = await Promise.all(
          activeCheckSpecs.map(async (specRel) => ({
            specRel,
            checkRes: await runtime.runCommand(
              bin,
              [...prefixArgs, 'check', '--root', checkRoot, '--spec', specRel, '--strict', '--json'],
              { cwd: checkRoot, timeoutMs, signal },
            ),
          })),
        );
        for (const { specRel, checkRes } of checkResults) {
          if (checkRes.timed_out) {
            sawInfraUnknown = true;
            findings.push({
              id: `openapi:timeout:${specRel}`,
              engine: 'openapi',
              severity: 'warning',
              code: 'ENGINE_TIMED_OUT',
              title: `OpenAPI check timed out for ${specRel}`,
              file: specRel,
              detail: 'openapi-mcp check exceeded timeout.',
            });
            continue;
          }
          if (checkRes.stdout.trim()) {
            try {
              const parsed = extractJsonFromMcpText(checkRes.stdout) as Record<string, unknown>;
              const sawErrorIssue = pushDiagnosticIssues(specRel, parsed);
              if (checkRes.exit_code !== 0 && !sawErrorIssue) {
                sawInfraUnknown = true;
                findings.push({
                  id: `openapi:exit:${specRel}`,
                  engine: 'openapi',
                  severity: 'warning',
                  code: 'ENGINE_EXECUTION_FAILED',
                  title: `openapi-mcp check exited with code ${checkRes.exit_code} for ${specRel}`,
                  file: specRel,
                  detail: 'Non-zero exit code returned without an error-severity issue in JSON output.',
                });
              }
            } catch {
              if (checkRes.exit_code !== 0) {
                sawInfraUnknown = true;
                findings.push({
                  id: `openapi:parse-err:${specRel}`,
                  engine: 'openapi',
                  severity: 'warning',
                  code: 'ENGINE_EXECUTION_FAILED',
                  title: `Unable to parse openapi-mcp check output for ${specRel}`,
                  file: specRel,
                  detail: (checkRes.stderr || checkRes.stdout).slice(0, 500),
                });
              }
            }
          } else if (checkRes.exit_code !== 0) {
            sawInfraUnknown = true;
            findings.push({
              id: `openapi:check-err:${specRel}`,
              engine: 'openapi',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: `OpenAPI check failed for ${specRel} (exit ${checkRes.exit_code ?? '?'})`,
              file: specRel,
              detail: (checkRes.stderr || 'openapi-mcp check exited non-zero without JSON output.').slice(0, 500),
            });
          }
        }
      }

      if (specsToDiff.length > 0 && sandboxRoot) {
        const baseCopyRoot = join(sandboxRoot, 'base');
        await mkdir(baseCopyRoot, { recursive: true });
        const baseSpecRels = specsToDiff.map((specRel) => {
          const changedMeta = diff.changed_files.find((c) => c.path === specRel);
          return changedMeta?.previous_path ?? specRel;
        });
        const materializedBase = await materializeRefScopedSpecs({
          entryRelPaths: baseSpecRels,
          targetDir: baseCopyRoot,
          readFileBytes: async (rel) => {
            const wsPrefixed = await readGitFileAtCommit(diff.repo_root, diff.base_sha, toRepoRel(rel), MAX_SPEC_COPY_BYTES);
            if (wsPrefixed !== null || diff.workspace_root === diff.repo_root) return wsPrefixed;
            return readGitFileAtCommit(diff.repo_root, diff.base_sha, posix.normalize(rel.replace(/\\/g, '/')), MAX_SPEC_COPY_BYTES);
          },
        });

        const activeDiffSpecs = specsToDiff
          .map((specRel) => {
            const changedMeta = diff.changed_files.find((c) => c.path === specRel);
            const baseSpecRel = posix.normalize((changedMeta?.previous_path ?? specRel).replace(/\\/g, '/'));
            return materializedBase.has(baseSpecRel) ? { specRel, baseSpecRel } : null;
          })
          .filter((entry): entry is { specRel: string; baseSpecRel: string } => entry !== null);
        if (openApiEngine) {
          for (const { specRel, baseSpecRel } of activeDiffSpecs) {
            try {
              const baseLoaded = openApiEngine.loadOpenApiSpec({
                rootDir: sandboxRoot,
                specPath: `base/${baseSpecRel}`,
                allowedRootDir: sandboxRoot,
              });
              const targetLoaded = openApiEngine.loadOpenApiSpec({
                rootDir: sandboxRoot,
                specPath: `target/${specRel}`,
                allowedRootDir: sandboxRoot,
              });
              const parsedDiff = openApiEngine.diffOpenApiSpecs(baseLoaded.spec, targetLoaded.spec, {
                base: `base/${baseSpecRel}`,
                target: `target/${specRel}`,
              });
              await pushDiffChanges(specRel, parsedDiff);
            } catch (err) {
              sawInfraUnknown = true;
              findings.push({
                id: `openapi:diff-err:${specRel}`,
                engine: 'openapi',
                severity: 'warning',
                code: 'ENGINE_EXECUTION_FAILED',
                title: `OpenAPI diff failed for ${specRel}`,
                file: specRel,
                detail: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              });
            }
          }
        } else {
          const diffResults = await Promise.all(
            activeDiffSpecs.map(async ({ specRel, baseSpecRel }) => ({
              specRel,
              diffRes: await runtime.runCommand(
                bin,
                [...prefixArgs, 'diff', `base/${baseSpecRel}`, `target/${specRel}`, '--root', sandboxRoot, '--fail-on-breaking', '--json'],
                { cwd: sandboxRoot, timeoutMs, signal },
              ),
            })),
          );
          for (const { specRel, diffRes } of diffResults) {
            if (diffRes.timed_out) {
              sawInfraUnknown = true;
              findings.push({
                id: `openapi:diff-timeout:${specRel}`,
                engine: 'openapi',
                severity: 'warning',
                code: 'ENGINE_TIMED_OUT',
                title: `OpenAPI diff timed out for ${specRel}`,
                file: specRel,
                detail: 'openapi-mcp diff exceeded timeout.',
              });
            } else if (diffRes.stdout.trim()) {
              try {
                const parsedDiff = extractJsonFromMcpText(diffRes.stdout) as Record<string, unknown>;
                await pushDiffChanges(specRel, parsedDiff);
              } catch {
                sawInfraUnknown = true;
                findings.push({
                  id: `openapi:diff-parse-err:${specRel}`,
                  engine: 'openapi',
                  severity: 'warning',
                  code: 'ENGINE_EXECUTION_FAILED',
                  title: `Unable to parse openapi-mcp diff output for ${specRel}`,
                  file: specRel,
                  detail: (diffRes.stderr || diffRes.stdout).slice(0, 500),
                });
              }
            } else if (diffRes.exit_code !== 0) {
              sawInfraUnknown = true;
              findings.push({
                id: `openapi:diff-err:${specRel}`,
                engine: 'openapi',
                severity: 'warning',
                code: 'ENGINE_EXECUTION_FAILED',
                title: `OpenAPI diff failed for ${specRel} (exit ${diffRes.exit_code ?? '?'})`,
                file: specRel,
                detail: (diffRes.stderr || 'openapi-mcp diff exited non-zero without JSON output.').slice(0, 500),
              });
            }
          }
        }
      }
    } finally {
      if (sandboxRoot) {
        await rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
      }
    }

    const hasBlocking = findings.some((f) => f.severity === 'blocking');
    const hasWarning = findings.some((f) => f.severity === 'warning');
    return {
      engine: 'openapi',
      status: hasBlocking ? 'FAIL' : sawInfraUnknown ? 'UNKNOWN' : hasWarning ? 'WARN' : 'PASS',
      duration_ms: Date.now() - started,
      findings,
      limitations,
      metadata: { endpoint_changes: endpointChanges },
    };
  },
};
