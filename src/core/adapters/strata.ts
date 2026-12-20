import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runStrataInProcessSession } from './in-process-bridge';
import { withEngineLock } from '../foundation/lock';
import type { GitDiffSnapshot } from '../foundation/git-diff';
import type { VerificationConfig } from '../foundation/types';
import { normalizeWorkspaceRelPath } from '../foundation/workspace-files';
import {
  extractJsonFromMcpText,
  isSqliteBusyMessage,
  mapAdapterFailureToLayer,
  mapMcpErrorToLayer,
  prioritizeFilesByBlastRadius,
  resolveAdapterCommand,
  type AdapterExecutionContext,
  type ClonePairRef,
  type ConsumerImpactRef,
  type DriftFinding,
  type LayerResult,
  type OutboundFlowRef,
  type VerifierAdapter,
} from './types';

const MAX_PLAN_IMPACT_FILES = 10;
const MAX_UI_ROUTE_PROBES = 10;
const FILE_BATCH_CONCURRENCY = 4;
const STRATA_MAP_MAX_BYTES = 262_144;
const STRATA_MAP_PAGE_LIMIT = 500;
const STRATA_MAX_PAGES = 5;

const STRATA_AST_UI_RE = /\.(?:vue|svelte|astro|tsx|jsx)$/i;

function summarizeMcpToolError(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return 'unknown error';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>;
    const msg = typeof err.message === 'string' ? err.message : typeof parsed.message === 'string' ? parsed.message : '';
    if (msg) return msg.slice(0, 160);
  } catch {
    // Plain text error
  }
  return trimmed.slice(0, 160);
}

function extractNextCursor(raw: unknown): string | undefined {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pagination = (obj.pagination && typeof obj.pagination === 'object' ? obj.pagination : undefined) as Record<string, unknown> | undefined;
  const cursor = pagination?.nextCursor ?? obj.nextCursor;
  return typeof cursor === 'string' && cursor.trim() ? cursor.trim() : undefined;
}

async function fetchPaginatedStrataList(
  callTool: (name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; text: string }>,
  baseArgs: Record<string, unknown>,
  listKeys: string[],
): Promise<{ errorText?: string; items: Array<Record<string, unknown>>; truncated: boolean }> {
  const collected: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;

  for (let page = 0; page < STRATA_MAX_PAGES; page++) {
    const res = await callTool('map_workspace', {
      ...baseArgs,
      limit: STRATA_MAP_PAGE_LIMIT,
      max_bytes: STRATA_MAP_MAX_BYTES,
      ...(cursor ? { cursor } : {}),
    });
    if (res.isError) return { errorText: res.text, items: [], truncated: false };

    const parsed = extractJsonFromMcpText(res.text);
    const env = extractEnvelopeData(parsed);
    for (const key of listKeys) {
      const arr = env.data[key];
      if (Array.isArray(arr)) {
        collected.push(...(arr as Array<Record<string, unknown>>));
        break;
      }
    }

    const next = extractNextCursor(parsed);
    if (!next) return { items: collected, truncated: false };
    cursor = next;
  }

  return { items: collected, truncated: true };
}

function extractEnvelopeData(raw: unknown): {
  revision?: string;
  data: Record<string, unknown>;
  omissions: string[];
  rawOmissions: Array<Record<string, unknown> | string>;
} {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const revision = typeof obj.workspaceRevision === 'string'
    ? obj.workspaceRevision
    : typeof data.workspaceRevision === 'string'
      ? data.workspaceRevision
      : undefined;
  const rawOmissions = Array.isArray(obj.omissions)
    ? (obj.omissions as Array<Record<string, unknown> | string>)
    : [];
  const omissions = rawOmissions
    .map((o) => (typeof o === 'string' ? o : String((o as Record<string, unknown>)?.code ?? '')))
    .filter(Boolean);
  return { revision, data, omissions, rawOmissions };
}

function resolveRelPath(workspaceRoot: string, rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('/')) return normalizeWorkspaceRelPath(workspaceRoot, trimmed);
  return trimmed.replace(/^\.\//, '');
}

function collectTreeNodes(node: unknown, out: Array<Record<string, unknown>>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectTreeNodes(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  out.push(rec);
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) collectTreeNodes(child, out);
  }
}

export const strataAdapter: VerifierAdapter = {
  id: 'strata',

  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean {
    if (config?.engines?.strata?.enabled === false) return false;
    if (diff.buckets.js_ts_files.length > 0 || diff.buckets.ui_files.length > 0) {
      return true;
    }
    if (diff.buckets.openapi_files.length > 0) {
      const root = diff.workspace_root;
      return (
        existsSync(join(root, '.strata')) ||
        existsSync(join(root, 'src')) ||
        existsSync(join(root, 'app')) ||
        existsSync(join(root, 'pages')) ||
        existsSync(join(root, 'components'))
      );
    }
    return false;
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal } = ctx;
    const cfg = config?.engines?.strata;
    const timeoutMs = cfg?.timeout_ms ?? 60_000;
    const resolved = !cfg?.command && runtime.supportsInProcess
      ? undefined
      : resolveAdapterCommand(cfg?.command, ['strata', 'strata-mcp'], diff.workspace_root, runtime);

    try {
      return await withEngineLock(diff.workspace_root, 'strata', async () => {
        const findings: DriftFinding[] = [];
        const clones: ClonePairRef[] = [];
        const flows: OutboundFlowRef[] = [];
        const consumers: ConsumerImpactRef[] = [];
        const seenConsumers = new Set<string>();
        const routeCandidates = new Set<string>();
        const limitations: string[] = ['static_ast_and_graph_only'];

        const runStrataAudit = async (rawSession: import('./types').McpSession) => {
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
            const overviewRes = await session.callTool('map_workspace', {
              workspace_path: diff.workspace_root,
              view: 'overview',
              format: 'json',
            });
            if (overviewRes.isError) return { errorText: overviewRes.text };
            const overview = extractEnvelopeData(extractJsonFromMcpText(overviewRes.text));
            const expectedRevision = overview.revision;

            const overviewData = (overview.data ?? {}) as Record<string, unknown>;
            const overviewTotals = (
              overviewData.totals && typeof overviewData.totals === 'object'
                ? overviewData.totals
                : {}
            ) as Record<string, unknown>;
            const overviewPackages = Array.isArray(overviewData.packages)
              ? (overviewData.packages as Array<Record<string, unknown>>)
              : [];
            const hasWebFramework = overviewPackages.some((pkg) => {
              const fw = typeof pkg.framework === 'string' ? pkg.framework.toLowerCase() : '';
              const router = typeof pkg.router === 'string' ? pkg.router.toLowerCase() : '';
              const pkgRoutes = typeof pkg.routeCount === 'number' ? pkg.routeCount : 0;
              const isPlainLang =
                fw.length === 0 || fw === 'ts' || fw === 'js' || fw === 'typescript' || fw === 'javascript' || fw === 'unknown';
              return !isPlainLang || (router.length > 0 && router !== 'none') || pkgRoutes > 0;
            });
            const hasRoutes =
              (typeof overviewTotals.routes === 'number' && overviewTotals.routes > 0) ||
              (typeof overviewTotals.routeCount === 'number' && overviewTotals.routeCount > 0);
            const hasFlows =
              (typeof overviewTotals.flows === 'number' && overviewTotals.flows > 0) ||
              (typeof overviewTotals.outboundFlows === 'number' && overviewTotals.outboundFlows > 0) ||
              (typeof overviewTotals.outboundHttpFlows === 'number' && overviewTotals.outboundHttpFlows > 0);
            const hasHttpSurface =
              diff.buckets.openapi_files.length > 0 ||
              diff.buckets.ui_files.length > 0 ||
              hasRoutes ||
              hasFlows ||
              hasWebFramework;
            const hasFlowRelevantDiff =
              diff.buckets.openapi_files.length > 0 ||
              diff.buckets.backend_files.length > 0 ||
              diff.buckets.js_ts_files.length > 0;
            const needFlows = hasHttpSurface && hasFlowRelevantDiff;
            if (!needFlows && hasFlowRelevantDiff) {
              limitations.push('strata_flows_skipped_no_http_surface');
            }
            const needRoutes = diff.buckets.ui_files.length > 0;

            const [healthRes, flowsPaged, routesPaged] = await Promise.all([
              session.callTool('map_workspace', {
                workspace_path: diff.workspace_root,
                view: 'health',
                categories: ['duplicateCandidates', 'templateClones', 'circularDependencies', 'stateCouplingHotspots'],
                max_bytes: STRATA_MAP_MAX_BYTES,
                ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                format: 'json',
              }),
              needFlows
                ? fetchPaginatedStrataList(
                    (name, toolArgs) => session.callTool(name, toolArgs),
                    {
                      workspace_path: diff.workspace_root,
                      view: 'flows',
                      ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                      format: 'json',
                    },
                    ['flows', 'items'],
                  )
                : Promise.resolve<{ errorText?: string; items: Array<Record<string, unknown>>; truncated: boolean }>({ items: [], truncated: false }),
              needRoutes
                ? fetchPaginatedStrataList(
                    (name, toolArgs) => session.callTool(name, toolArgs),
                    {
                      workspace_path: diff.workspace_root,
                      view: 'routes',
                      ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                      format: 'json',
                    },
                    ['routes', 'items'],
                  )
                : Promise.resolve<{ errorText?: string; items: Array<Record<string, unknown>>; truncated: boolean }>({ items: [], truncated: false }),
            ]);

            if (healthRes.isError) return { errorText: healthRes.text };
            if (flowsPaged.errorText) return { errorText: flowsPaged.errorText };
            if (routesPaged.errorText) return { errorText: routesPaged.errorText };
            if (flowsPaged.truncated) limitations.push('strata_flows_paginated_truncated');
            if (routesPaged.truncated) limitations.push('strata_routes_paginated_truncated');

            const healthRaw = extractEnvelopeData(extractJsonFromMcpText(healthRes.text)).data;
            const healthData = (healthRaw.health && typeof healthRaw.health === 'object'
              ? healthRaw.health
              : healthRaw) as Record<string, unknown>;

            // Pre-build route file -> URL map before Tier 2 so we skip redundant component_tree calls on direct route pages.
            const routeFileToUrl = new Map<string, string>();
            for (const r of routesPaged.items) {
              const f = resolveRelPath(diff.workspace_root, r.workspacePath ?? r.filePath ?? r.relPath ?? r.file ?? r.path);
              const url = typeof r.urlPath === 'string'
                ? r.urlPath
                : typeof r.route === 'string'
                  ? r.route
                  : typeof r.url === 'string'
                    ? r.url
                    : typeof r.routePath === 'string'
                      ? r.routePath
                      : undefined;
              if (f && url) routeFileToUrl.set(f, url);
            }

            // Verify mode: pure O(1) workspace queries + lightweight component_tree ONLY for non-route UI components (for Spector ui_plan).
            // Pre-edit plan mode: runs query_graph(impact) on explicit target files for blast-radius triage.
            const isPlanMode = ctx.mode === 'plan' && !diff.unborn_head;
            const nonDeletedChanged = new Set(
              diff.changed_files.filter((c) => c.status !== 'D').map((c) => c.path),
            );

            const impactTargets = isPlanMode
              ? prioritizeFilesByBlastRadius(
                  [...new Set([...diff.buckets.ui_files, ...diff.buckets.js_ts_files])]
                    .filter((f) => nonDeletedChanged.has(f) && (STRATA_AST_UI_RE.test(f) || /\.(?:[cm]?[jt]sx?)$/i.test(f))),
                )
              : [];
            if (impactTargets.length > MAX_PLAN_IMPACT_FILES) {
              limitations.push('strata_plan_impact_truncated');
            }
            const impactSet = new Set(impactTargets.slice(0, MAX_PLAN_IMPACT_FILES));

            const nonRouteUiTargets = !diff.unborn_head
              ? prioritizeFilesByBlastRadius(
                  diff.buckets.ui_files.filter((f) => nonDeletedChanged.has(f) && STRATA_AST_UI_RE.test(f) && !routeFileToUrl.has(f)),
                ).slice(0, MAX_UI_ROUTE_PROBES)
              : [];
            const treeSet = new Set(nonRouteUiTargets);
            const targetFiles = [...new Set([...impactSet, ...treeSet])];

            const perFileResults: Array<{
              file: string;
              impact?: {
                data: Record<string, unknown>;
                omissions: string[];
                rawOmissions: Array<Record<string, unknown> | string>;
              };
              tree?: Record<string, unknown>;
            }> = [];
            const failedFiles: Array<{ file: string; reason: string }> = [];

            for (let i = 0; i < targetFiles.length; i += FILE_BATCH_CONCURRENCY) {
              const batch = targetFiles.slice(i, i + FILE_BATCH_CONCURRENCY);
              const batchOutcomes = await Promise.all(
                batch.map(async (file) => {
                  const needImpact = impactSet.has(file);
                  const needTree = treeSet.has(file);
                  const [impactRes, treeRes] = await Promise.all([
                    needImpact
                      ? session.callTool('query_graph', {
                          workspace_path: diff.workspace_root,
                          query: 'impact',
                          target: { file_path: file },
                          direction: 'up',
                          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                          format: 'json',
                        })
                      : Promise.resolve(null),
                    needTree
                      ? session.callTool('query_graph', {
                          workspace_path: diff.workspace_root,
                          query: 'component_tree',
                          target: { file_path: file },
                          direction: 'up',
                          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                          format: 'json',
                        })
                      : Promise.resolve(null),
                  ]);

                  for (const res of [impactRes, treeRes]) {
                    if (res?.isError && isSqliteBusyMessage(res.text)) {
                      return { busyError: res.text };
                    }
                  }

                  const errors: string[] = [];
                  if (impactRes?.isError) errors.push(`impact: ${summarizeMcpToolError(impactRes.text)}`);
                  if (treeRes?.isError) errors.push(`component_tree: ${summarizeMcpToolError(treeRes.text)}`);
                  let impactData: ReturnType<typeof extractEnvelopeData> | undefined;
                  let treeData: Record<string, unknown> | undefined;
                  if (impactRes && !impactRes.isError) {
                    try {
                      impactData = extractEnvelopeData(extractJsonFromMcpText(impactRes.text));
                    } catch {
                      errors.push('impact: malformed JSON response');
                    }
                  }
                  if (treeRes && !treeRes.isError) {
                    try {
                      treeData = extractEnvelopeData(extractJsonFromMcpText(treeRes.text)).data as Record<string, unknown> | undefined;
                    } catch {
                      errors.push('component_tree: malformed JSON response');
                    }
                  }
                  return {
                    errorDetail: errors.length > 0 ? errors.join('; ') : undefined,
                    entry: {
                      file,
                      impact: impactData,
                      tree: treeData,
                    },
                  };
                }),
              );

              for (const item of batchOutcomes) {
                if ('busyError' in item && item.busyError) {
                  return { errorText: item.busyError };
                }
                if (item.errorDetail && item.entry) {
                  failedFiles.push({ file: item.entry.file, reason: item.errorDetail });
                }
                if (item.entry) perFileResults.push(item.entry);
              }
            }

            return {
              expectedRevision,
              healthData,
              flowItems: flowsPaged.items,
              routeFileToUrl,
              perFileResults,
              failedFiles,
            };
        };

        let sessionOutcome: Awaited<ReturnType<typeof runStrataAudit>> | undefined;
        if (!cfg?.command && runtime.supportsInProcess) {
          const inProc = await runStrataInProcessSession(diff.workspace_root, { timeoutMs, signal }, runStrataAudit);
          if (inProc.handled) sessionOutcome = inProc.value;
        }
        if (!sessionOutcome) {
          const cmd = resolved ?? resolveAdapterCommand(cfg?.command, ['strata', 'strata-mcp'], diff.workspace_root, runtime);
          if (!cmd) {
            return {
              engine: 'strata',
              status: 'SKIPPED',
              duration_ms: Date.now() - started,
              findings: [],
              limitations: ['strata executable not found in workspace or PATH'],
            };
          }
          const args = cfg?.command
            ? (cmd.prefixArgs.includes('serve') ? cmd.prefixArgs : [...cmd.prefixArgs, 'serve'])
            : ['serve'];
          sessionOutcome = await runtime.withMcpSession(
            cmd.bin,
            args,
            { cwd: diff.workspace_root, timeoutMs, signal },
            runStrataAudit,
          );
        }

        if ('errorText' in sessionOutcome && sessionOutcome.errorText) {
          return mapMcpErrorToLayer('strata', sessionOutcome.errorText, started, limitations);
        }

        const {
          healthData = {},
          flowItems = [],
          routeFileToUrl = new Map<string, string>(),
          perFileResults = [],
          failedFiles = [],
        } = sessionOutcome;
        const changedSet = new Set(diff.changed_files.map((c) => c.path));

        // 1. Clones & duplicates
        let workspaceClonesCount = 0;
        const filterClonesToChanged = ctx.mode === 'plan' && changedSet.size > 0;
        for (const item of (Array.isArray(healthData.duplicateCandidates) ? healthData.duplicateCandidates : []) as Array<Record<string, unknown>>) {
          const confidence = typeof item.confidence === 'string' ? item.confidence.toLowerCase() : undefined;
          const verifiedCount = Array.isArray(item.verifiedSimilarSymbols) ? item.verifiedSimilarSymbols.length : 0;
          if ((confidence === 'medium' || confidence === 'low') && verifiedCount === 0) {
            continue;
          }
          const files = Array.isArray(item.files) ? item.files.map((f) => resolveRelPath(diff.workspace_root, f)).filter(Boolean) as string[] : [];
          const fileA = resolveRelPath(diff.workspace_root, item.workspacePath ?? item.relPath ?? item.file) ?? files[0];
          const fileB = resolveRelPath(diff.workspace_root, item.duplicateRelPath ?? item.duplicateFile) ?? files[1];
          if (fileA && fileB) {
            workspaceClonesCount++;
            if (filterClonesToChanged && !changedSet.has(fileA) && !changedSet.has(fileB)) {
              continue;
            }
            clones.push({
              kind: 'duplicate_candidate',
              file_a: fileA,
              file_b: fileB,
              ...(typeof item.symbol === 'string' ? { symbol_a: item.symbol } : {}),
            });
          }
        }
        for (const item of (Array.isArray(healthData.templateClones) ? healthData.templateClones : []) as Array<Record<string, unknown>>) {
          const fileA = resolveRelPath(diff.workspace_root, item.fileA ?? item.sourceFile ?? item.relPathA);
          const fileB = resolveRelPath(diff.workspace_root, item.fileB ?? item.targetFile ?? item.relPathB);
          if (fileA && fileB) {
            workspaceClonesCount++;
            if (filterClonesToChanged && !changedSet.has(fileA) && !changedSet.has(fileB)) {
              continue;
            }
            clones.push({
              kind: 'template_clone',
              file_a: fileA,
              file_b: fileB,
              ...(typeof item.similarity === 'number' ? { similarity: item.similarity } : {}),
            });
          }
        }

        // 2. Circular dependencies overlapping changed files
        for (const cycle of (Array.isArray(healthData.circularDependencies) ? healthData.circularDependencies : []) as Array<Record<string, unknown>>) {
          const rawNodes = Array.isArray(cycle.files) ? cycle.files : Array.isArray(cycle) ? cycle : [];
          const nodes = rawNodes.map((n) => resolveRelPath(diff.workspace_root, n)).filter(Boolean) as string[];
          if (nodes.some((n) => changedSet.has(n))) {
            findings.push({
              id: `strata:cycle:${nodes.slice(0, 3).join('->')}`,
              engine: 'strata',
              severity: 'warning',
              code: 'CIRCULAR_DEPENDENCY',
              title: 'Frontend circular dependency touches changed file(s)',
              file: nodes.find((n) => changedSet.has(n)),
              related_files: nodes,
              detail: `Cycle detected: ${nodes.join(' -> ')}`,
            });
          }
        }

        // 3. State coupling hotspots touching changed files
        for (const hotspot of (Array.isArray(healthData.stateCouplingHotspots) ? healthData.stateCouplingHotspots : []) as Array<Record<string, unknown>>) {
          const file = resolveRelPath(diff.workspace_root, hotspot.relPath ?? hotspot.file ?? hotspot.filePath);
          if (file && changedSet.has(file)) {
            findings.push({
              id: `strata:state:${file}`,
              engine: 'strata',
              severity: 'info',
              code: 'STATE_COUPLING_HOTSPOT',
              title: 'Modified file is a multi-writer shared state hotspot',
              file,
              detail: typeof hotspot.store === 'string'
                ? `Store '${hotspot.store}' has multiple external writers/readers.`
                : 'High shared state coupling reported by Strata.',
            });
          }
        }

        // 4. Outbound HTTP flows (workspace-wide from 1 SQL query via map_workspace(view: 'flows'))
        // In pre-edit 'plan' mode, scope flows to target files so summary output stays focused.
        const filterFlowsToChanged = ctx.mode === 'plan' && changedSet.size > 0;
        for (const flow of flowItems) {
          const file = resolveRelPath(diff.workspace_root, flow.workspacePath ?? flow.filePath ?? flow.relPath ?? flow.file ?? flow.sourceFile);
          if (filterFlowsToChanged && (!file || !changedSet.has(file))) continue;
          const url = typeof flow.url === 'string' ? flow.url : typeof flow.path === 'string' ? flow.path : undefined;
          const rawUrl = typeof flow.rawUrl === 'string'
            ? flow.rawUrl
            : typeof flow.raw_url === 'string'
              ? flow.raw_url
              : undefined;
          const resolutionStatus = typeof flow.resolutionStatus === 'string'
            ? flow.resolutionStatus
            : typeof flow.resolution_status === 'string'
              ? flow.resolution_status
              : undefined;
          const sourceRef = typeof flow.sourceRef === 'string'
            ? flow.sourceRef
            : typeof flow.source_ref === 'string'
              ? flow.source_ref
              : undefined;
          if (file && url) {
            flows.push({
              file,
              url,
              ...(rawUrl ? { raw_url: rawUrl } : {}),
              ...(resolutionStatus ? { resolution_status: resolutionStatus } : {}),
              ...(sourceRef ? { source_ref: sourceRef } : {}),
              ...(typeof flow.method === 'string' ? { method: flow.method.toUpperCase() } : {}),
              ...(typeof flow.sourceSymbol === 'string' ? { source_symbol: flow.sourceSymbol } : {}),
              ...(typeof flow.backendTargetHint === 'string' ? { backend_target_hint: flow.backendTargetHint } : {}),
            });
          }
        }

        const routeSources = new Map<string, Set<string>>();
        const recordRouteSource = (route: string, sourceFile: string): void => {
          routeCandidates.add(route);
          let set = routeSources.get(route);
          if (!set) {
            set = new Set<string>();
            routeSources.set(route, set);
          }
          set.add(sourceFile);
        };

        // Direct route pages changed in diff are always added to affected_routes even when Tier 2 max_files === 0.
        for (const changedUi of diff.buckets.ui_files) {
          const directRoute = routeFileToUrl.get(changedUi);
          if (directRoute) recordRouteSource(directRoute, changedUi);
        }

        // 5. Tier 2 per-file impact and non-route component -> route resolution
        for (const entry of perFileResults) {
          if (routeFileToUrl.has(entry.file)) {
            recordRouteSource(routeFileToUrl.get(entry.file)!, entry.file);
          }

          if (entry.impact) {
            const impactNodes = (
              Array.isArray(entry.impact.data.nodes)
                ? entry.impact.data.nodes
                : Array.isArray(entry.impact.data.items)
                  ? entry.impact.data.items
                  : []
            ) as Array<Record<string, unknown>>;
            const dynamicSpreadFiles = new Set<string>();
            for (const o of entry.impact.rawOmissions) {
              if (!o || typeof o === 'string') continue;
              if (String(o.code ?? '') !== 'DYNAMIC_SPREAD') continue;
              const rawOmissionFile = resolveRelPath(
                diff.workspace_root,
                o.filePath ?? o.relPath ?? o.file ?? o.path,
              );
              const omissionPkgKey = typeof o.packageKey === 'string' && o.packageKey && o.packageKey !== '.'
                ? o.packageKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
                : null;
              const omissionFile = rawOmissionFile && omissionPkgKey && !rawOmissionFile.startsWith(`${omissionPkgKey}/`)
                ? `${omissionPkgKey}/${rawOmissionFile}`
                : rawOmissionFile;
              if (omissionFile) dynamicSpreadFiles.add(omissionFile);
            }
            for (const node of impactNodes) {
              const rawConsumerFile = resolveRelPath(diff.workspace_root, node.relPath ?? node.file ?? node.filePath ?? node.path);
              const pkgKey = typeof node.packageKey === 'string' && node.packageKey && node.packageKey !== '.'
                ? node.packageKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
                : null;
              const consumerFile = rawConsumerFile && pkgKey && !rawConsumerFile.startsWith(`${pkgKey}/`)
                ? `${pkgKey}/${rawConsumerFile}`
                : rawConsumerFile;
              if (consumerFile && consumerFile !== entry.file) {
                const kind = typeof node.edgeKind === 'string' ? node.edgeKind : 'impact';
                const omission = dynamicSpreadFiles.has(consumerFile) ? 'DYNAMIC_SPREAD' : undefined;
                const key = `${entry.file}::${consumerFile}::${kind}::${omission ?? ''}`;
                if (!seenConsumers.has(key)) {
                  seenConsumers.add(key);
                  consumers.push({
                    source_file: entry.file,
                    consumer_file: consumerFile,
                    kind,
                    ...(omission ? { omission } : {}),
                  });
                }
              }
            }
          }

          if (entry.tree) {
            const treeNodes: Array<Record<string, unknown>> = [];
            if (entry.tree.tree) {
              collectTreeNodes(entry.tree.tree, treeNodes);
            } else {
              collectTreeNodes(entry.tree.nodes ?? entry.tree.items ?? [], treeNodes);
            }
            for (const node of treeNodes) {
              const nodeFile = resolveRelPath(diff.workspace_root, node.filePath ?? node.relPath ?? node.file ?? node.path);
              const nodeKind = typeof node.nodeKind === 'string' ? node.nodeKind : undefined;
              if (nodeFile && routeFileToUrl.has(nodeFile)) {
                recordRouteSource(routeFileToUrl.get(nodeFile)!, entry.file);
              } else if (nodeKind === 'route' && typeof node.name === 'string') {
                recordRouteSource(node.name, entry.file);
              } else if (node.isPage === true && nodeFile) {
                recordRouteSource(nodeFile, entry.file);
              }
            }
          }
        }

        if (failedFiles.length > 0) {
          limitations.push('strata_partial_file_inspection_failed');
          const detailSummary = failedFiles
            .slice(0, 5)
            .map((f) => `${f.file} (${f.reason})`)
            .join(' | ')
            .slice(0, 600);
          findings.push({
            id: 'strata:partial-inspection-failure',
            engine: 'strata',
            severity: 'warning',
            code: 'ENGINE_EXECUTION_FAILED',
            title: `Strata failed to inspect ${failedFiles.length} modified file(s)`,
            file: failedFiles[0]?.file,
            related_files: failedFiles.map((f) => f.file),
            detail: detailSummary,
          });
        }

        const routeSourcesObj: Record<string, string[]> = {};
        for (const [route, srcs] of routeSources.entries()) {
          routeSourcesObj[route] = [...srcs].sort();
        }

        const hasBlocking = findings.some((f) => f.severity === 'blocking');
        const hasWarning = findings.some((f) => f.severity === 'warning');
        return {
          engine: 'strata',
          status: hasBlocking ? 'FAIL' : failedFiles.length > 0 ? 'UNKNOWN' : hasWarning ? 'WARN' : 'PASS',
          duration_ms: Date.now() - started,
          findings,
          limitations,
          metadata: {
            clones,
            ...(filterClonesToChanged && workspaceClonesCount > clones.length
              ? { workspace_clones_count: workspaceClonesCount }
              : {}),
            flows,
            consumers,
            affected_routes: [...routeCandidates].sort(),
            route_sources: routeSourcesObj,
          },
        };
      });
    } catch (error) {
      return mapAdapterFailureToLayer('strata', error, started);
    }
  },
};
