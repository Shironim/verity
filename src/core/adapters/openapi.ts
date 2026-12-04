import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { withBaseWorktree, type GitDiffSnapshot } from '../git-diff';
import type { VerificationConfig } from '../verification/types';
import { isWithin } from '../workspace-files';
import {
  extractJsonFromMcpText,
  type AdapterExecutionContext,
  type DriftFinding,
  type EndpointChangeRef,
  type LayerResult,
  type VerifierAdapter,
} from './types';

const MAX_SPEC_COPY_FILES = 128;
const MAX_SPEC_COPY_BYTES = 8 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.verity', '.septum', '.strata', 'dist', 'build']);

async function copyWorkspaceSpecsToTarget(workspaceRoot: string, targetDir: string): Promise<void> {
  let filesCopied = 0;
  let bytesCopied = 0;

  const walk = async (dir: string): Promise<void> => {
    if (filesCopied >= MAX_SPEC_COPY_FILES || bytesCopied >= MAX_SPEC_COPY_BYTES) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (filesCopied >= MAX_SPEC_COPY_FILES || bytesCopied >= MAX_SPEC_COPY_BYTES) return;
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(abs);
        continue;
      }
      if (entry.isFile() && /\.(?:ya?ml|json)$/i.test(entry.name)) {
        const rel = relative(workspaceRoot, abs).split(sep).join('/');
        if (rel === 'package-lock.json' || rel === 'bun.lock') continue;
        const info = await lstat(abs);
        if (info.size > MAX_SPEC_COPY_BYTES || bytesCopied + info.size > MAX_SPEC_COPY_BYTES) continue;
        const dest = join(targetDir, rel);
        await mkdir(dirname(dest), { recursive: true });
        await cp(abs, dest);
        filesCopied += 1;
        bytesCopied += info.size;
      }
    }
  };

  await walk(workspaceRoot);
}

export const openapiAdapter: VerifierAdapter = {
  id: 'openapi',

  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean {
    if (config?.engines?.openapi?.enabled === false) return false;
    return diff.buckets.openapi_files.length > 0;
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal } = ctx;
    const cfg = config?.engines?.openapi;
    const customCmd = cfg?.command;
    const bin = customCmd?.[0] ?? runtime.resolveBinary(['openapi-mcp'], diff.workspace_root);
    if (!bin) {
      return {
        engine: 'openapi',
        status: 'SKIPPED',
        duration_ms: Date.now() - started,
        findings: [],
        limitations: ['openapi-mcp executable not found in workspace or PATH'],
      };
    }

    const prefixArgs = customCmd ? customCmd.slice(1) : [];
    const timeoutMs = cfg?.timeout_ms ?? 30_000;
    const findings: DriftFinding[] = [];
    const endpointChanges: EndpointChangeRef[] = [];
    const limitations: string[] = ['static_spec_analysis_only'];

    const targetSpecs = diff.buckets.openapi_files.slice(0, 5);
    let sawInfraUnknown = false;

    for (const specRel of targetSpecs) {
      const changedMeta = diff.changed_files.find((c) => c.path === specRel);
      const isDeleted = changedMeta?.status === 'D';

      if (!isDeleted) {
        const checkRes = await runtime.runCommand(
          bin,
          [...prefixArgs, 'check', '--root', diff.workspace_root, '--spec', specRel, '--strict', '--json'],
          { cwd: diff.workspace_root, timeoutMs, signal },
        );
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
            const issues = Array.isArray(parsed.issues) ? (parsed.issues as Array<Record<string, unknown>>) : [];
            for (const issue of issues) {
              const sev = String(issue.severity ?? 'error').toLowerCase();
              const isErr = sev === 'error';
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
        }
      }

      // Run breaking-change diff when spec existed in base and exists in candidate.
      const baseSpecRel = changedMeta?.previous_path ?? specRel;
      if (changedMeta && changedMeta.status !== 'A' && !isDeleted) {
        const workspaceRelFromRepo = relative(diff.repo_root, diff.workspace_root).split(sep).join('/');
        const repoBaseSpecRel = workspaceRelFromRepo ? `${workspaceRelFromRepo}/${baseSpecRel}` : baseSpecRel;

        await withBaseWorktree(diff.repo_root, diff.base_sha, async (baseWt) => {
          const baseSpecInWt = resolve(baseWt, repoBaseSpecRel);
          if (!isWithin(baseWt, baseSpecInWt) || !existsSync(baseSpecInWt)) {
            return;
          }
          const sandboxRoot = await mkdtemp(join(tmpdir(), 'verity-oas-diff-'));
          try {
            const baseCopyRoot = join(sandboxRoot, 'base');
            const targetCopyRoot = join(sandboxRoot, 'target');
            await mkdir(baseCopyRoot, { recursive: true });
            await mkdir(targetCopyRoot, { recursive: true });

            const wtWorkspace = workspaceRelFromRepo ? resolve(baseWt, workspaceRelFromRepo) : baseWt;
            await copyWorkspaceSpecsToTarget(wtWorkspace, baseCopyRoot);
            if (diff.candidate_sha) {
              await withBaseWorktree(diff.repo_root, diff.candidate_sha, async (candWt) => {
                const candWorkspace = workspaceRelFromRepo ? resolve(candWt, workspaceRelFromRepo) : candWt;
                await copyWorkspaceSpecsToTarget(candWorkspace, targetCopyRoot);
              });
            } else {
              await copyWorkspaceSpecsToTarget(diff.workspace_root, targetCopyRoot);
            }

            const baseRelArg = `base/${baseSpecRel}`;
            const targetRelArg = `target/${specRel}`;
            const diffRes = await runtime.runCommand(
              bin,
              [...prefixArgs, 'diff', baseRelArg, targetRelArg, '--root', sandboxRoot, '--fail-on-breaking', '--json'],
              { cwd: sandboxRoot, timeoutMs, signal },
            );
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
                const breaking = Array.isArray(parsedDiff.breaking) ? (parsedDiff.breaking as Array<Record<string, unknown>>) : [];
                const nonBreaking = Array.isArray(parsedDiff.nonBreaking) ? (parsedDiff.nonBreaking as Array<Record<string, unknown>>) : [];

                for (const b of breaking) {
                  const method = String(b.method ?? '').toUpperCase();
                  const path = String(b.path ?? '');
                  const changeCode = String(b.code ?? 'BREAKING_CHANGE');
                  const detail = String(b.message ?? `${changeCode} on ${method} ${path}`);
                  endpointChanges.push({ method, path, change_code: changeCode, breaking: true, detail });
                  findings.push({
                    id: `openapi:breaking:${specRel}:${method}:${path}:${changeCode}`,
                    engine: 'openapi',
                    severity: 'blocking',
                    code: 'API_BREAKING_CHANGE',
                    title: `Breaking OpenAPI change: ${method} ${path} (${changeCode})`,
                    file: specRel,
                    detail,
                    remediation: 'Update frontend consumers and document/version the API change or record an explicit waiver.',
                  });
                }

                for (const nb of nonBreaking.slice(0, 25)) {
                  const method = String(nb.method ?? '').toUpperCase();
                  const path = String(nb.path ?? '');
                  const changeCode = String(nb.code ?? 'NON_BREAKING_CHANGE');
                  const detail = String(nb.message ?? `${changeCode} on ${method} ${path}`);
                  endpointChanges.push({ method, path, change_code: changeCode, breaking: false, detail });
                }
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
          } finally {
            await rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
          }
        });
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
