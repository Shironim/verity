import type {
  ClonePairRef,
  ConsumerImpactRef,
  DriftFinding,
  EndpointChangeRef,
  LayerResult,
  OutboundFlowRef,
  UiVerificationTarget,
} from './adapters/types';
import type { GitDiffSnapshot } from './git-diff';

export interface CorrelationOutput {
  findings: DriftFinding[];
  ui_plan: UiVerificationTarget[];
}

function normPath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\\/g, '/');
}

function endpointTemplateToRegExp(openApiPath: string): RegExp {
  const clean = openApiPath.split('?')[0] ?? openApiPath;
  const escaped = clean
    .split(/(\{[^}]+\})/)
    .map((part) => (part.startsWith('{') && part.endsWith('}') ? '[^/?#]+' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`(?:^|https?://[^/]+)${escaped}(?:\\?.*)?$`);
}

function flowMatchesEndpoint(flow: OutboundFlowRef, endpoint: EndpointChangeRef): boolean {
  if (flow.method && endpoint.method && flow.method.toUpperCase() !== endpoint.method.toUpperCase()) {
    return false;
  }
  const normalizedUrl = flow.url
    .replace(/\$\{[^}]+\}/g, 'PARAM')
    .replace(/:([a-zA-Z0-9_]+)/g, 'PARAM')
    .split('?')[0]!;
  if (!endpoint.path) return false;
  const re = endpointTemplateToRegExp(endpoint.path);
  return re.test(normalizedUrl) || normalizedUrl.endsWith(endpoint.path.replace(/\{[^}]+\}/g, 'PARAM'));
}

export function correlateCrossEngineDrift(
  diff: GitDiffSnapshot,
  layers: LayerResult[],
): CorrelationOutput {
  const findings: DriftFinding[] = [];
  const changedSet = new Set(diff.changed_files.map((c) => normPath(c.path)));

  const strata = layers.find((l) => l.engine === 'strata');
  const septum = layers.find((l) => l.engine === 'septum');
  const openapi = layers.find((l) => l.engine === 'openapi');

  // 1. Partial Clone / Slop Drift
  const clones = (Array.isArray(strata?.metadata?.clones) ? strata!.metadata!.clones : []) as ClonePairRef[];
  const seenClonePairs = new Set<string>();
  for (const clone of clones) {
    const a = normPath(clone.file_a);
    const b = normPath(clone.file_b);
    if (a === b) continue;
    const key = [a, b].sort().join('::');
    if (seenClonePairs.has(key)) continue;

    const aChanged = changedSet.has(a);
    const bChanged = changedSet.has(b);
    if (aChanged !== bChanged) {
      seenClonePairs.add(key);
      const changedFile = aChanged ? a : b;
      const untouchedClone = aChanged ? b : a;
      findings.push({
        id: `correlator:clone:${key}`,
        engine: 'correlator',
        severity: 'warning',
        code: 'PARTIAL_CLONE_UPDATE',
        title: `Modified file has an untouched duplicate/clone (${clone.kind})`,
        file: changedFile,
        related_files: [untouchedClone],
        detail: `'${changedFile}' was updated, but its structural clone '${untouchedClone}'${clone.similarity ? ` (similarity ${Math.round(clone.similarity * 100)}%)` : ''} was not touched in this diff.`,
        remediation: `Inspect '${untouchedClone}' to apply the same behavior fix or extract a shared module to eliminate drift.`,
      });
    }
  }

  // 2. FE <-> OpenAPI Contract Drift
  const endpointChanges = (Array.isArray(openapi?.metadata?.endpoint_changes)
    ? openapi!.metadata!.endpoint_changes
    : []) as EndpointChangeRef[];
  const flows = (Array.isArray(strata?.metadata?.flows) ? strata!.metadata!.flows : []) as OutboundFlowRef[];
  const breakingEndpoints = endpointChanges.filter((e) => e.breaking);
  const seenFeDrift = new Set<string>();

  for (const ep of breakingEndpoints) {
    for (const flow of flows) {
      const flowFile = normPath(flow.file);
      if (!flowMatchesEndpoint(flow, ep)) continue;
      const key = `${flowFile}::${ep.method}::${ep.path}`;
      if (seenFeDrift.has(key)) continue;
      seenFeDrift.add(key);

      if (!changedSet.has(flowFile)) {
        findings.push({
          id: `correlator:fe-be:${key}`,
          engine: 'correlator',
          severity: 'blocking',
          code: 'FE_BE_CONTRACT_DRIFT',
          title: `Frontend caller '${flowFile}' uses breaking API endpoint ${ep.method} ${ep.path}`,
          file: flowFile,
          related_files: diff.buckets.openapi_files,
          detail: `OpenAPI breaking change (${ep.change_code}: ${ep.detail}) affects outbound call '${flow.url}' in '${flowFile}', which was not updated in this diff.`,
          remediation: `Update '${flowFile}' (and its request/response types) to match the new ${ep.method} ${ep.path} contract.`,
        });
      }
    }
  }

  // 3. Untouched Consumers (Septum + Strata)
  const allConsumers = [
    ...((Array.isArray(septum?.metadata?.consumers) ? septum!.metadata!.consumers : []) as ConsumerImpactRef[]),
    ...((Array.isArray(strata?.metadata?.consumers) ? strata!.metadata!.consumers : []) as ConsumerImpactRef[]),
  ];
  const untouchedBySource = new Map<string, { files: Set<string>; hasDynamicSpread: boolean }>();
  for (const ref of allConsumers) {
    const src = normPath(ref.source_file);
    const dst = normPath(ref.consumer_file);
    if (!src || !dst || src === dst || changedSet.has(dst)) continue;
    const bucket = untouchedBySource.get(src) ?? { files: new Set<string>(), hasDynamicSpread: false };
    bucket.files.add(dst);
    if (ref.omission === 'DYNAMIC_SPREAD') bucket.hasDynamicSpread = true;
    untouchedBySource.set(src, bucket);
  }
  for (const [src, info] of [...untouchedBySource.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const consumers = [...info.files].sort().slice(0, 12);
    findings.push({
      id: `correlator:consumers:${src}`,
      engine: 'correlator',
      severity: 'warning',
      code: 'UNTOUCHED_CONSUMER_DRIFT',
      title: `${info.files.size} untouched consumer(s) depend on modified '${src}'`,
      file: src,
      related_files: consumers,
      detail: `Untouched callers/dependents: ${consumers.join(', ')}${info.files.size > consumers.length ? ` (+${info.files.size - consumers.length} more)` : ''}.${info.hasDynamicSpread ? ' Dynamic prop spreads (DYNAMIC_SPREAD) were also detected.' : ''}`,
      remediation: 'Verify public signature, emitted events, or response shapes did not silently break these untouched consumers.',
    });
  }

  // 4. Targeted UI Verification Plan (Strata -> Spector)
  const affectedRoutes = (Array.isArray(strata?.metadata?.affected_routes)
    ? strata!.metadata!.affected_routes
    : []) as string[];
  const uiPlan: UiVerificationTarget[] = [];
  const changedUi = diff.buckets.ui_files.slice(0, 10);

  if (affectedRoutes.length > 0) {
    for (const route of affectedRoutes.slice(0, 10)) {
      uiPlan.push({
        route,
        source_files: changedUi,
        suggested_checks: ['spector_diagnose', 'spector_capture_screenshot'],
        reason: 'Route renders or imports UI files modified in this diff.',
      });
    }
  } else if (changedUi.length > 0) {
    uiPlan.push({
      route: '<dev-route-for-changed-ui>',
      source_files: changedUi,
      suggested_checks: ['spector_diagnose', 'spector_capture_screenshot'],
      reason: 'UI files changed in diff (Strata route mapping unavailable; open the affected local route in Chrome and run Spector).',
    });
  }

  return { findings, ui_plan: uiPlan };
}
