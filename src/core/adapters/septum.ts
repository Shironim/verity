import { createHash } from 'node:crypto';
import { runSeptumInProcessSession } from './in-process-bridge';
import { withEngineLock } from '../foundation/lock';
import type { GitDiffSnapshot } from '../foundation/git-diff';
import type { VerificationConfig } from '../foundation/types';
import {
  extractJsonFromMcpText,
  hasFileUnder,
  isSqliteBusyMessage,
  mapAdapterFailureToLayer,
  mapMcpErrorToLayer,
  prioritizeFilesByBlastRadius,
  resolveAdapterCommand,
  type AdapterExecutionContext,
  type ConsumerImpactRef,
  type DriftFinding,
  type LayerResult,
  type VerifierAdapter,
} from './types';

const MAX_PLAN_IMPACT_FILES = 10;
const MAX_IMPACT_SYMBOLS_PER_FILE = 3;
const FILE_BATCH_CONCURRENCY = 4;
const SEPTUM_BOUNDARY_MAX_BYTES = 524_288;

interface SeptumViolation {
  rule?: string;
  code?: string;
  source_file?: string;
  file_path?: string;
  file?: string;
  target_file?: string;
  source_domain?: string;
  target_domain?: string;
  line?: number;
  message?: string;
  cycle?: string[];
}

function mapViolationToFinding(v: SeptumViolation, severity: 'blocking' | 'warning' | 'info'): DriftFinding {
  const rawCode = (v.rule || v.code || 'BOUNDARY_VIOLATION').toUpperCase();
  const isCycle = rawCode.includes('CIRCULAR');
  const isUnmapped = rawCode.includes('UNMAPPED');
  const code = isCycle ? 'CIRCULAR_DEPENDENCY' : isUnmapped ? 'UNMAPPED_DOMAIN' : 'BOUNDARY_VIOLATION';
  const file = v.source_file || v.file_path || v.file;
  const related = v.target_file ? [v.target_file] : v.cycle;
  const stableHash = createHash('sha256')
    .update(`${code}\0${file ?? ''}\0${v.line ?? ''}\0${(related ?? []).join(',')}\0${v.message ?? ''}`)
    .digest('hex')
    .slice(0, 10);
  return {
    id: `septum:${code}:${file ?? 'workspace'}:${stableHash}`,
    engine: 'septum',
    severity,
    code,
    title: v.message || `${code} (${v.source_domain ?? '?'} -> ${v.target_domain ?? '?'})`,
    ...(file ? { file } : {}),
    ...(typeof v.line === 'number' ? { line: v.line } : {}),
    ...(related?.length ? { related_files: related } : {}),
    detail: v.message || `Septum detected ${rawCode} involving ${file ?? 'workspace'}.`,
    remediation: isCycle
      ? 'Break the import cycle by extracting shared interfaces or inverting the dependency.'
      : 'Align imports with the domain dependency policy in .septum/septum.db.',
  };
}

export const septumAdapter: VerifierAdapter = {
  id: 'septum',

  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean {
    if (config?.engines?.septum?.enabled === false) return false;
    if (
      !hasFileUnder(diff.workspace_root, '.septum/septum.db') &&
      !hasFileUnder(diff.repo_root, '.septum/septum.db')
    ) {
      return false;
    }
    return diff.buckets.backend_files.length > 0;
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal, mode } = ctx;
    const cfg = config?.engines?.septum;
    const timeoutMs = cfg?.timeout_ms ?? 45_000;
    const resolved = !cfg?.command && runtime.supportsInProcess
      ? undefined
      : resolveAdapterCommand(cfg?.command, ['septum', 'septum-mcp'], diff.workspace_root, runtime);

    try {
      return await withEngineLock(diff.workspace_root, 'septum', async () => {
        const findings: DriftFinding[] = [];
        const consumers: ConsumerImpactRef[] = [];
        const consumerIndexByPair = new Map<string, number>();
        const limitations: string[] = ['static_source_imports_only'];

        const runSeptumAudit = async (rawSession: import('./types').McpSession) => {
            const traceId = ctx.traceId;
            const session: import('./types').McpSession = traceId
              ? {
                  ...rawSession,
                  callTool: (name, args) =>
                    rawSession.callTool(
                      name,
                      args.trace_id === undefined ? { ...args, trace_id: traceId } : args
                    ),
                }
              : rawSession;
            // Tier 1: O(1) authoritative boundary audit covering 100% of changed/workspace files.
            // In pre-edit 'plan' mode, audit the requested target files directly (scope: 'file')
            // instead of 'working_tree' (which returns approved on a clean working tree).
            // Otherwise use 'staged' for index diffs, 'working_tree' for local edits, and 'all' for committed diffs or unborn repos.
            const planTargetFiles =
              mode === 'plan'
                ? diff.changed_files.filter((c) => c.status !== 'D').map((c) => c.path)
                : [];
            const usePlanFileScope = planTargetFiles.length > 0;
            const scope = usePlanFileScope
              ? 'file'
              : diff.candidate === 'staged' && !diff.unborn_head
                ? 'staged'
                : diff.candidate === 'working-tree' && !diff.unborn_head
                  ? 'working_tree'
                  : 'all';
            const usedSnapshotDiff = scope === 'all' && !diff.unborn_head;
            let boundaryRes = await session.callTool('septum_boundary', {
              workspace_path: diff.workspace_root,
              scope,
              ...(usePlanFileScope ? { file_paths: planTargetFiles } : {}),
              ...(usedSnapshotDiff ? { snapshot: 'diff' } : {}),
              max_bytes: SEPTUM_BOUNDARY_MAX_BYTES,
              format: 'json',
            });

            if (boundaryRes.isError && usedSnapshotDiff && /No baseline snapshot found/i.test(boundaryRes.text)) {
              limitations.push('septum_no_baseline_snapshot_fallback');
              boundaryRes = await session.callTool('septum_boundary', {
                workspace_path: diff.workspace_root,
                scope,
                max_bytes: SEPTUM_BOUNDARY_MAX_BYTES,
                format: 'json',
              });
            }

            if (boundaryRes.isError) {
              return { errorText: boundaryRes.text, boundary: null, impacts: [] as Array<{ file: string; data: unknown }>, partialImpactFailures: 0 };
            }

            // Verify mode is pure O(1): 1 call to septum_boundary covers 100% of changed/workspace files.
            // Symbol-level consumer impact runs only in explicit pre-edit `plan` mode.
            const boundary = extractJsonFromMcpText(boundaryRes.text) as Record<string, unknown>;
            const runPlanImpact = ctx.mode === 'plan' && !diff.unborn_head;
            const nonDeletedChanged = new Set(
              diff.changed_files.filter((c) => c.status !== 'D').map((c) => c.path),
            );
            const allTargetFiles = runPlanImpact
              ? prioritizeFilesByBlastRadius(diff.buckets.backend_files.filter((file) => nonDeletedChanged.has(file)))
              : [];
            if (allTargetFiles.length > MAX_PLAN_IMPACT_FILES) {
              limitations.push('septum_plan_impact_truncated');
            }
            const targetFiles = allTargetFiles.slice(0, MAX_PLAN_IMPACT_FILES);

            const impacts: Array<{ file: string; data: unknown }> = [];
            let partialImpactFailures = 0;

            for (let i = 0; i < targetFiles.length; i += FILE_BATCH_CONCURRENCY) {
              const batch = targetFiles.slice(i, i + FILE_BATCH_CONCURRENCY);
              const batchResults = await Promise.all(
                batch.map(async (file) => {
                  const locateRes = await session.callTool('septum_symbol', {
                    workspace_path: diff.workspace_root,
                    action: 'locate',
                    file_path: file,
                    limit: 5,
                    format: 'json',
                  });
                  if (locateRes.isError) {
                    if (isSqliteBusyMessage(locateRes.text)) return { busyError: locateRes.text };
                    return { failed: true, fileImpacts: [] as Array<{ file: string; data: unknown }> };
                  }
                  if (!locateRes.text.trim()) return { failed: false, fileImpacts: [] as Array<{ file: string; data: unknown }> };

                  let symbolNames: string[] = [];
                  try {
                    const located = extractJsonFromMcpText(locateRes.text) as Record<string, unknown>;
                    const candidates = Array.isArray(located.candidates)
                      ? (located.candidates as Array<Record<string, unknown>>)
                      : Array.isArray(located.items)
                        ? (located.items as Array<Record<string, unknown>>)
                        : [];
                    const prioritized = [
                      ...candidates.filter((c) => ['function', 'class', 'method'].includes(String(c.kind ?? ''))),
                      ...candidates.filter((c) => !['function', 'class', 'method'].includes(String(c.kind ?? ''))),
                    ];
                    symbolNames = [...new Set(
                      prioritized
                        .map((c) => (typeof c.name === 'string' ? c.name.trim() : ''))
                        .filter(Boolean),
                    )].slice(0, MAX_IMPACT_SYMBOLS_PER_FILE);
                  } catch {
                    return { failed: false, fileImpacts: [] as Array<{ file: string; data: unknown }> };
                  }

                  if (symbolNames.length === 0) return { failed: false, fileImpacts: [] as Array<{ file: string; data: unknown }> };

                  const impactResponses = await Promise.all(
                    symbolNames.map((symbolName) =>
                      session.callTool('septum_symbol', {
                        workspace_path: diff.workspace_root,
                        action: 'impact',
                        query: symbolName,
                        file_path: file,
                        limit: 25,
                        format: 'json',
                      }),
                    ),
                  );

                  let failed = false;
                  const fileImpacts: Array<{ file: string; data: unknown }> = [];
                  for (const impactRes of impactResponses) {
                    if (impactRes.isError) {
                      if (isSqliteBusyMessage(impactRes.text)) return { busyError: impactRes.text };
                      failed = true;
                      continue;
                    }
                    if (impactRes.text.trim()) {
                      try {
                        fileImpacts.push({ file, data: extractJsonFromMcpText(impactRes.text) });
                      } catch {
                        // Non-fatal: partial impact hints do not invalidate boundary checks.
                      }
                    }
                  }
                  return { failed, fileImpacts };
                }),
              );

              for (const item of batchResults) {
                if ('busyError' in item) {
                  return { errorText: item.busyError, boundary: null, impacts: [], partialImpactFailures };
                }
                if (item.failed) partialImpactFailures += 1;
                impacts.push(...item.fileImpacts);
              }
            }
            return { errorText: undefined, boundary, impacts, partialImpactFailures };
        };

        let payload: Awaited<ReturnType<typeof runSeptumAudit>> | undefined;
        if (!cfg?.command && runtime.supportsInProcess) {
          const inProc = await runSeptumInProcessSession(diff.workspace_root, { timeoutMs, signal }, runSeptumAudit);
          if (inProc.handled) payload = inProc.value;
        }
        if (!payload) {
          const cmd = resolved ?? resolveAdapterCommand(cfg?.command, ['septum', 'septum-mcp'], diff.workspace_root, runtime);
          if (!cmd) {
            return {
              engine: 'septum',
              status: 'SKIPPED',
              duration_ms: Date.now() - started,
              findings: [],
              limitations: ['septum executable not found in workspace or PATH'],
            };
          }
          const serveArgs = [...cmd.prefixArgs, 'serve'];
          payload = await runtime.withMcpSession(
            cmd.bin,
            serveArgs,
            { cwd: diff.workspace_root, timeoutMs, signal },
            runSeptumAudit,
          );
        }

        if (payload.errorText) {
          return mapMcpErrorToLayer('septum', payload.errorText, started, limitations);
        }
        if (payload.partialImpactFailures > 0) {
          limitations.push('septum_partial_impact_unavailable');
        }

        const boundary = payload.boundary ?? {};
        const boundaryStatus = String(boundary.status ?? 'unknown').toLowerCase();
        const newViolations = Array.isArray(boundary.new_violations)
          ? (boundary.new_violations as SeptumViolation[])
          : Array.isArray(boundary.violations)
            ? (boundary.violations as SeptumViolation[])
            : [];
        const baselineViolations = Array.isArray(boundary.baseline_violations)
          ? (boundary.baseline_violations as SeptumViolation[])
          : [];

        newViolations.forEach((v) => findings.push(mapViolationToFinding(v, 'blocking')));
        baselineViolations.slice(0, 10).forEach((v) => findings.push(mapViolationToFinding(v, 'info')));

        const consumerKindPriority = (kind: string): number => {
          if (kind === 'call' || kind === 'call_site') return 3;
          if (kind === 'import') return 2;
          return 1;
        };
        const addConsumer = (ref: ConsumerImpactRef): void => {
          if (ref.consumer_file === ref.source_file) return;
          const pairKey = `${ref.source_file}::${ref.consumer_file}`;
          const existingIdx = consumerIndexByPair.get(pairKey);
          if (existingIdx !== undefined) {
            const existing = consumers[existingIdx]!;
            const nextPrio = consumerKindPriority(ref.kind);
            const curPrio = consumerKindPriority(existing.kind);
            if (nextPrio > curPrio || (nextPrio === curPrio && !existing.symbol && ref.symbol)) {
              consumers[existingIdx] = ref;
            }
            return;
          }
          consumerIndexByPair.set(pairKey, consumers.length);
          consumers.push(ref);
        };

        for (const imp of payload.impacts) {
          const data = (imp.data ?? {}) as Record<string, unknown>;
          const callSites = Array.isArray(data.call_sites) ? data.call_sites : [];
          const dependents = Array.isArray(data.import_dependents) ? data.import_dependents : [];
          const inbound = Array.isArray(data.inbound_callers) ? data.inbound_callers : [];
          for (const site of [...callSites, ...inbound]) {
            const s = site as Record<string, unknown>;
            const consumerFile = typeof s.file === 'string'
              ? s.file
              : typeof s.file_path === 'string'
                ? s.file_path
                : undefined;
            if (consumerFile) {
              addConsumer({
                source_file: imp.file,
                consumer_file: consumerFile,
                kind: typeof s.kind === 'string' ? s.kind : 'call_site',
                ...(typeof s.caller === 'string' ? { symbol: s.caller } : typeof s.symbol === 'string' ? { symbol: s.symbol } : {}),
              });
            }
          }
          for (const dep of dependents) {
            const d = (dep && typeof dep === 'object' ? dep : {}) as Record<string, unknown>;
            const nestedSource = (d.source && typeof d.source === 'object' ? d.source : {}) as Record<string, unknown>;
            const consumerFile = typeof dep === 'string'
              ? dep
              : typeof nestedSource.file === 'string'
                ? nestedSource.file
                : typeof d.file_path === 'string'
                  ? d.file_path
                  : undefined;
            if (consumerFile) {
              addConsumer({ source_file: imp.file, consumer_file: consumerFile, kind: 'import_dependent' });
            }
          }
        }

        if (boundaryStatus === 'unknown') {
          if (newViolations.length === 0) {
            const rawMsg = typeof boundary.message === 'string' && boundary.message.trim()
              ? boundary.message.trim()
              : 'Septum boundary resolution is incomplete.';
            const issues = Array.isArray(boundary.resolution_issues) ? boundary.resolution_issues : [];
            const issueSample = issues
              .slice(0, 3)
              .map((iss) => {
                const rec = (iss && typeof iss === 'object' ? iss : {}) as Record<string, unknown>;
                const src = (rec.source && typeof rec.source === 'object' ? rec.source : {}) as Record<string, unknown>;
                const file = typeof src.file === 'string' ? src.file : typeof rec.file === 'string' ? rec.file : '';
                const target = typeof src.target === 'string' ? src.target : typeof rec.target === 'string' ? rec.target : '';
                const reason = typeof rec.reason === 'string' ? rec.reason : '';
                return [file, target, reason].filter(Boolean).join(':');
              })
              .filter(Boolean)
              .join('; ');
            findings.push({
              id: 'septum:unknown:resolution',
              engine: 'septum',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: rawMsg,
              detail: issueSample ? `${rawMsg} (${issueSample})` : rawMsg,
              remediation:
                "Resolve the unresolved/unsupported imports or waive 'septum:unknown:resolution' / 'engine:unknown:septum' if intentional.",
            });
          }
          return {
            engine: 'septum',
            status: newViolations.length > 0 ? 'FAIL' : 'UNKNOWN',
            duration_ms: Date.now() - started,
            findings,
            limitations,
            metadata: { boundary_status: boundaryStatus, consumers },
          };
        }

        const hasBlocking = findings.some((f) => f.severity === 'blocking');
        const isApprovedLike = boundaryStatus === 'approved' || boundaryStatus === 'out_of_scope';
        const layerStatus =
          boundaryStatus === 'rejected' || hasBlocking
            ? 'FAIL'
            : isApprovedLike
              ? 'PASS'
              : 'UNKNOWN';
        return {
          engine: 'septum',
          status: layerStatus,
          duration_ms: Date.now() - started,
          findings,
          limitations,
          metadata: { boundary_status: boundaryStatus, consumers },
        };
      });
    } catch (error) {
      return mapAdapterFailureToLayer('septum', error, started);
    }
  },
};
