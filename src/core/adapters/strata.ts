import { EngineLockTimeoutError, withEngineLock } from '../lock';
import type { GitDiffSnapshot } from '../git-diff';
import type { VerificationConfig } from '../verification/types';
import { normalizeWorkspaceRelPath } from '../workspace-files';
import {
  extractJsonFromMcpText,
  isSqliteBusyMessage,
  type AdapterExecutionContext,
  type ClonePairRef,
  type ConsumerImpactRef,
  type DriftFinding,
  type LayerResult,
  type OutboundFlowRef,
  type VerifierAdapter,
} from './types';

const MAX_INSPECT_FILES = 12;

function extractEnvelopeData(raw: unknown): { revision?: string; data: Record<string, unknown>; omissions: string[] } {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const revision = typeof obj.workspaceRevision === 'string'
    ? obj.workspaceRevision
    : typeof data.workspaceRevision === 'string'
      ? data.workspaceRevision
      : undefined;
  const omissions = Array.isArray(obj.omissions)
    ? obj.omissions.map((o) => (typeof o === 'string' ? o : String((o as Record<string, unknown>)?.code ?? '')))
      .filter(Boolean)
    : [];
  return { revision, data, omissions };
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
    return (
      diff.buckets.js_ts_files.length > 0 ||
      diff.buckets.ui_files.length > 0 ||
      diff.buckets.openapi_files.length > 0
    );
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal } = ctx;
    const cfg = config?.engines?.strata;
    const customCmd = cfg?.command;
    const bin = customCmd?.[0] ?? runtime.resolveBinary(['strata', 'strata-mcp'], diff.workspace_root);
    if (!bin) {
      return {
        engine: 'strata',
        status: 'SKIPPED',
        duration_ms: Date.now() - started,
        findings: [],
        limitations: ['strata executable not found in workspace or PATH'],
      };
    }

    const args = customCmd ? customCmd.slice(1) : ['serve'];
    const timeoutMs = cfg?.timeout_ms ?? 60_000;

    try {
      return await withEngineLock(diff.workspace_root, 'strata', async () => {
        const findings: DriftFinding[] = [];
        const clones: ClonePairRef[] = [];
        const flows: OutboundFlowRef[] = [];
        const consumers: ConsumerImpactRef[] = [];
        const routeCandidates = new Set<string>();
        const limitations: string[] = ['static_ast_and_graph_only'];

        const sessionOutcome = await runtime.withMcpSession(
          bin,
          args,
          { cwd: diff.workspace_root, timeoutMs, signal },
          async (session) => {
            const overviewRes = await session.callTool('map_workspace', {
              root: diff.workspace_root,
              view: 'overview',
              format: 'json',
            });
            if (overviewRes.isError) return { errorText: overviewRes.text };
            const overview = extractEnvelopeData(extractJsonFromMcpText(overviewRes.text));
            const expectedRevision = overview.revision;

            const healthRes = await session.callTool('map_workspace', {
              root: diff.workspace_root,
              view: 'health',
              categories: ['duplicateCandidates', 'templateClones', 'circularDependencies', 'stateCouplingHotspots'],
              ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
              format: 'json',
            });
            const healthRaw = !healthRes.isError
              ? extractEnvelopeData(extractJsonFromMcpText(healthRes.text)).data
              : {};
            const healthData = (healthRaw.health && typeof healthRaw.health === 'object'
              ? healthRaw.health
              : healthRaw) as Record<string, unknown>;

            let flowsData: Record<string, unknown> = {};
            if (diff.buckets.openapi_files.length > 0 || diff.buckets.backend_files.length > 0 || diff.buckets.js_ts_files.length > 0) {
              const flowsRes = await session.callTool('map_workspace', {
                root: diff.workspace_root,
                view: 'flows',
                ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                format: 'json',
              });
              if (!flowsRes.isError) {
                flowsData = extractEnvelopeData(extractJsonFromMcpText(flowsRes.text)).data;
              }
            }

            let routesData: Record<string, unknown> = {};
            if (diff.buckets.ui_files.length > 0) {
              const routesRes = await session.callTool('map_workspace', {
                root: diff.workspace_root,
                view: 'routes',
                ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                format: 'json',
              });
              if (!routesRes.isError) {
                routesData = extractEnvelopeData(extractJsonFromMcpText(routesRes.text)).data;
              }
            }

            const nonDeletedChanged = new Set(
              diff.changed_files.filter((c) => c.status !== 'D').map((c) => c.path),
            );
            const targetFiles = [...new Set([...diff.buckets.ui_files, ...diff.buckets.js_ts_files])]
              .filter((f) => nonDeletedChanged.has(f))
              .slice(0, MAX_INSPECT_FILES);

            const perFileResults: Array<{
              file: string;
              inspect?: Record<string, unknown>;
              impact?: { data: Record<string, unknown>; omissions: string[] };
              tree?: Record<string, unknown>;
            }> = [];

            for (const file of targetFiles) {
              const inspectRes = await session.callTool('inspect_file', {
                root: diff.workspace_root,
                path: file,
                sections: ['contract', 'boundaries'],
                resolve_types: false,
                ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                format: 'json',
              });
              const impactRes = await session.callTool('query_graph', {
                root: diff.workspace_root,
                query: 'impact',
                target: { file },
                direction: 'up',
                ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                format: 'json',
              });
              let treeData: Record<string, unknown> | undefined;
              if (diff.buckets.ui_files.includes(file)) {
                const treeRes = await session.callTool('query_graph', {
                  root: diff.workspace_root,
                  query: 'component_tree',
                  target: { file },
                  direction: 'up',
                  ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
                  format: 'json',
                });
                if (!treeRes.isError) {
                  treeData = extractEnvelopeData(extractJsonFromMcpText(treeRes.text)).data;
                }
              }

              perFileResults.push({
                file,
                inspect: !inspectRes.isError ? extractEnvelopeData(extractJsonFromMcpText(inspectRes.text)).data : undefined,
                impact: !impactRes.isError ? extractEnvelopeData(extractJsonFromMcpText(impactRes.text)) : undefined,
                tree: treeData,
              });
            }

            return { expectedRevision, healthData, flowsData, routesData, perFileResults };
          },
        );

        if ('errorText' in sessionOutcome && sessionOutcome.errorText) {
          const busy = isSqliteBusyMessage(sessionOutcome.errorText);
          return {
            engine: 'strata',
            status: 'UNKNOWN',
            duration_ms: Date.now() - started,
            findings: [
              {
                id: 'strata:error',
                engine: 'strata',
                severity: 'warning',
                code: busy ? 'ENGINE_INDEX_BUSY' : 'ENGINE_EXECUTION_FAILED',
                title: busy ? 'Strata SQLite index is currently busy' : 'Strata execution failed',
                detail: sessionOutcome.errorText.slice(0, 600),
              },
            ],
            limitations,
          };
        }

        const { healthData = {}, flowsData = {}, routesData = {}, perFileResults = [] } = sessionOutcome;
        const changedSet = new Set(diff.changed_files.map((c) => c.path));

        // 1. Clones & duplicates
        for (const item of (Array.isArray(healthData.duplicateCandidates) ? healthData.duplicateCandidates : []) as Array<Record<string, unknown>>) {
          const files = Array.isArray(item.files) ? item.files.map((f) => resolveRelPath(diff.workspace_root, f)).filter(Boolean) as string[] : [];
          const fileA = resolveRelPath(diff.workspace_root, item.relPath ?? item.file) ?? files[0];
          const fileB = resolveRelPath(diff.workspace_root, item.duplicateRelPath ?? item.duplicateFile) ?? files[1];
          if (fileA && fileB) {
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

        // 4. Outbound HTTP flows (workspace-wide + per-file boundaries)
        for (const flow of (Array.isArray(flowsData.flows) ? flowsData.flows : Array.isArray(flowsData.items) ? flowsData.items : []) as Array<Record<string, unknown>>) {
          const file = resolveRelPath(diff.workspace_root, flow.relPath ?? flow.file ?? flow.sourceFile);
          const url = typeof flow.url === 'string' ? flow.url : typeof flow.path === 'string' ? flow.path : undefined;
          if (file && url) {
            flows.push({
              file,
              url,
              ...(typeof flow.method === 'string' ? { method: flow.method.toUpperCase() } : {}),
              ...(typeof flow.sourceSymbol === 'string' ? { source_symbol: flow.sourceSymbol } : {}),
              ...(typeof flow.backendTargetHint === 'string' ? { backend_target_hint: flow.backendTargetHint } : {}),
            });
          }
        }

        // Map workspace route files -> route URLs
        const routeFileToUrl = new Map<string, string>();
        for (const r of (Array.isArray(routesData.routes) ? routesData.routes : Array.isArray(routesData.items) ? routesData.items : []) as Array<Record<string, unknown>>) {
          const f = resolveRelPath(diff.workspace_root, r.relPath ?? r.file ?? r.filePath ?? r.path);
          const url = typeof r.route === 'string' ? r.route : typeof r.url === 'string' ? r.url : typeof r.routePath === 'string' ? r.routePath : undefined;
          if (f && url) routeFileToUrl.set(f, url);
        }

        // 5. Per-file impact, boundaries, and affected UI routes
        for (const entry of perFileResults) {
          if (routeFileToUrl.has(entry.file)) {
            routeCandidates.add(routeFileToUrl.get(entry.file)!);
          }

          const rawBoundaries = entry.inspect?.boundaries;
          const boundaries = Array.isArray(rawBoundaries)
            ? (rawBoundaries as Array<Record<string, unknown>>)
            : rawBoundaries && typeof rawBoundaries === 'object' && Array.isArray((rawBoundaries as Record<string, unknown>).outboundHttp)
              ? ((rawBoundaries as Record<string, unknown>).outboundHttp as Array<Record<string, unknown>>)
              : [];
          for (const b of boundaries) {
            const url = typeof b.url === 'string' ? b.url : undefined;
            if (url && !flows.some((f) => f.file === entry.file && f.url === url)) {
              flows.push({
                file: entry.file,
                url,
                ...(typeof b.method === 'string' ? { method: b.method.toUpperCase() } : {}),
                ...(typeof b.sourceSymbol === 'string' ? { source_symbol: b.sourceSymbol } : {}),
              });
            }
          }

          if (entry.impact) {
            const impactNodes = (
              Array.isArray(entry.impact.data.nodes)
                ? entry.impact.data.nodes
                : Array.isArray(entry.impact.data.items)
                  ? entry.impact.data.items
                  : []
            ) as Array<Record<string, unknown>>;
            const hasDynamicSpread = entry.impact.omissions.includes('DYNAMIC_SPREAD');
            for (const node of impactNodes) {
              const consumerFile = resolveRelPath(diff.workspace_root, node.relPath ?? node.file ?? node.filePath ?? node.path);
              if (consumerFile && consumerFile !== entry.file) {
                consumers.push({
                  source_file: entry.file,
                  consumer_file: consumerFile,
                  kind: typeof node.edgeKind === 'string' ? node.edgeKind : 'impact',
                  ...(hasDynamicSpread ? { omission: 'DYNAMIC_SPREAD' } : {}),
                });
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
              const nodeFile = resolveRelPath(diff.workspace_root, node.relPath ?? node.file ?? node.filePath ?? node.path);
              const nodeKind = typeof node.nodeKind === 'string' ? node.nodeKind : undefined;
              if (nodeFile && routeFileToUrl.has(nodeFile)) {
                routeCandidates.add(routeFileToUrl.get(nodeFile)!);
              } else if (nodeKind === 'route' && typeof node.name === 'string') {
                routeCandidates.add(node.name);
              } else if (node.isPage === true && nodeFile) {
                routeCandidates.add(nodeFile);
              }
            }
          }
        }

        const hasBlocking = findings.some((f) => f.severity === 'blocking');
        const hasWarning = findings.some((f) => f.severity === 'warning');
        return {
          engine: 'strata',
          status: hasBlocking ? 'FAIL' : hasWarning ? 'WARN' : 'PASS',
          duration_ms: Date.now() - started,
          findings,
          limitations,
          metadata: {
            clones,
            flows,
            consumers,
            affected_routes: [...routeCandidates].sort(),
          },
        };
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isTimeout = error instanceof EngineLockTimeoutError || /timed out/i.test(msg);
      const isBusy = isSqliteBusyMessage(msg);
      return {
        engine: 'strata',
        status: 'UNKNOWN',
        duration_ms: Date.now() - started,
        findings: [
          {
            id: 'strata:runtime-failure',
            engine: 'strata',
            severity: 'warning',
            code: error instanceof EngineLockTimeoutError
              ? 'ENGINE_LOCK_TIMEOUT'
              : isBusy
                ? 'ENGINE_INDEX_BUSY'
                : isTimeout
                  ? 'ENGINE_TIMED_OUT'
                  : 'ENGINE_EXECUTION_FAILED',
            title: 'Strata adapter failed to complete cleanly',
            detail: msg.slice(0, 600),
          },
        ],
        limitations: ['strata_adapter_incomplete'],
      };
    }
  },
};
