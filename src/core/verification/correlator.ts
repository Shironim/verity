import {
  UNMAPPED_UI_ROUTE_PLACEHOLDER,
  type ClonePairRef,
  type DriftFinding,
  type EndpointChangeRef,
  type LayerResult,
  type OutboundFlowRef,
  type UiVerificationTarget,
} from '../adapters/types';
import type { GitDiffSnapshot } from '../foundation/git-diff';

export interface CorrelationOutput {
  findings: DriftFinding[];
  ui_plan: UiVerificationTarget[];
  limitations: string[];
}

function normPath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\\/g, '/');
}

function normalizePathSegments(rawUrl: string): string[] {
  const withoutQuery = rawUrl.split(/[?#]/)[0] ?? '';
  const withoutOrigin = /^[a-z]+:\/\/[^/]+/i.test(withoutQuery)
    ? withoutQuery.replace(/^[a-z]+:\/\/[^/]+/i, '')
    : withoutQuery;
  if (withoutOrigin === '/' || (withoutOrigin === '' && withoutQuery !== '')) return ['/'];
  return withoutOrigin
    .split('/')
    .filter(Boolean)
    .map((seg) => (/^\$\{[^}]+\}$|^:[A-Za-z0-9_]+$|^\{[^}]+\}$/.test(seg) ? ':param' : seg));
}

function parseUrlOriginAndSegments(rawUrl: string): { origin?: string; segs: string[] } {
  const trimmed = rawUrl.trim();
  const originMatch = trimmed.match(/^([a-z]+:\/\/[^/?#]+)(.*)$/i);
  if (!originMatch) {
    return { segs: normalizePathSegments(trimmed) };
  }
  const parsedOrigin = URL.parse(originMatch[1]!);
  const origin = parsedOrigin && parsedOrigin.origin !== 'null' ? parsedOrigin.origin.toLowerCase() : undefined;
  const rest = originMatch[2] || '/';
  return { origin, segs: normalizePathSegments(rest) };
}

function resolveEndpointServiceIdentity(
  ep: EndpointChangeRef,
  configuredOrigins?: string[],
): { declaredOrigins: Set<string>; basePathCandidates: string[][] } {
  const declaredOrigins = new Set<string>();
  const basePathCandidates: string[][] = [];
  const rawUrls = [...(ep.server_urls ?? []), ...(configuredOrigins ?? [])];
  for (const raw of rawUrls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      const segs = normalizePathSegments(trimmed);
      if (segs.length > 0 && segs[0] !== '/') basePathCandidates.push(segs);
      continue;
    }
    const parsed = URL.parse(trimmed);
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;
    declaredOrigins.add(parsed.origin.toLowerCase());
    const segs = normalizePathSegments(parsed.pathname);
    if (segs.length > 0 && segs[0] !== '/') {
      basePathCandidates.push(segs);
    }
  }
  return { declaredOrigins, basePathCandidates };
}

function segmentsMatchEndpoint(
  flowSegs: string[],
  flowMethod: string | undefined,
  epSegs: string[],
  epMethod: string | undefined,
): boolean {
  if (flowMethod && epMethod && flowMethod !== epMethod) {
    return false;
  }
  if (epSegs[0] === '/') {
    if (epMethod && flowMethod !== epMethod) return false;
    return flowSegs.length === 1 && flowSegs[0] === '/';
  }
  if (flowSegs[0] === '/' || epSegs.length === 0 || flowSegs.length < epSegs.length) return false;

  const offset = flowSegs.length - epSegs.length;
  if (epSegs.length === 1 && /^(?:health|healthz|readyz|ping)$/i.test(epSegs[0]!)) {
    if (offset !== 0) return false;
    if (epMethod && flowMethod !== epMethod) return false;
  }
  const suffixMatches = epSegs.every((seg, idx) => seg === ':param' || flowSegs[offset + idx] === seg);
  if (!suffixMatches) return false;
  if (offset === 0) return true;
  if (epSegs.length >= 2) {
    return flowSegs.slice(0, offset).every((prefixSeg) => /^(?:api|v\d+(?:\.\d+)?|rest|graphql)$/i.test(prefixSeg));
  }
  return flowSegs.slice(0, offset).every((prefixSeg) => /^(?:api|v\d+(?:\.\d+)?)$/i.test(prefixSeg));
}

/**
 * Selects up to `limit` representative routes for mass-refactor diffs using shallow-first
 * round-robin sampling across top-level route groups (e.g. '/', '/admin', '/checkout')
 * instead of alphabetical truncation.
 */
export function selectRepresentativeRoutes(routes: string[], limit: number = 10): string[] {
  const unique = [...new Set(routes.map((r) => r.trim()).filter(Boolean))];
  if (unique.length <= limit) return unique.sort();

  const depthOf = (route: string): number => route.split('/').filter(Boolean).length;
  const groupKeyOf = (route: string): string => {
    const segs = route.split('/').filter(Boolean);
    return segs.length === 0 ? '/' : `/${segs[0]}`;
  };

  const groups = new Map<string, string[]>();
  for (const route of unique) {
    const key = groupKeyOf(route);
    const list = groups.get(key);
    if (list) list.push(route);
    else groups.set(key, [route]);
  }

  for (const list of groups.values()) {
    list.sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
  }

  const orderedKeys = [...groups.keys()].sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
  const selected: string[] = [];
  let round = 0;
  while (selected.length < limit) {
    let addedInRound = false;
    for (const key of orderedKeys) {
      if (selected.length >= limit) break;
      const list = groups.get(key)!;
      if (round < list.length) {
        selected.push(list[round]!);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }
  return selected;
}
export function correlateCrossEngineDrift(
  diff: GitDiffSnapshot,
  layers: LayerResult[],
  options?: { spectorBaseUrl?: string; openapiServiceOrigins?: string[] },
): CorrelationOutput {
  const findings: DriftFinding[] = [];
  const limitations: string[] = [];
  const changedSet = new Set(diff.changed_files.map((c) => normPath(c.path)));

  const strata = layers.find((l) => l.engine === 'strata');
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

  // 2. FE <-> OpenAPI Contract Drift (pre-normalized & tail-segment indexed to avoid O(E * H) repeated parsing)
  const endpointChanges = (Array.isArray(openapi?.metadata?.endpoint_changes)
    ? openapi!.metadata!.endpoint_changes
    : []) as EndpointChangeRef[];
  const flows = (Array.isArray(strata?.metadata?.flows) ? strata!.metadata!.flows : []) as OutboundFlowRef[];
  const breakingEndpoints = endpointChanges.filter((e) => e.breaking && Boolean(e.path));
  const seenFeDrift = new Set<string>();

  if (breakingEndpoints.length > 0 && flows.length > 0) {
    interface IndexedFlow {
      flow: OutboundFlowRef;
      file: string;
      method?: string;
      origin?: string;
      segs: string[];
    }
    const allIndexedFlows: IndexedFlow[] = [];
    const flowsByTail = new Map<string, IndexedFlow[]>();
    const paramTailFlows: IndexedFlow[] = [];

    for (const flow of flows) {
      const { origin, segs } = parseUrlOriginAndSegments(flow.url);
      if (segs.length === 0) continue;
      const item: IndexedFlow = {
        flow,
        file: normPath(flow.file),
        method: flow.method ? flow.method.toUpperCase() : undefined,
        origin,
        segs,
      };
      allIndexedFlows.push(item);
      const tail = segs[segs.length - 1]!;
      if (tail === ':param') {
        paramTailFlows.push(item);
      } else {
        const bucket = flowsByTail.get(tail);
        if (bucket) bucket.push(item);
        else flowsByTail.set(tail, [item]);
      }
    }

    for (const ep of breakingEndpoints) {
      const epSegs = normalizePathSegments(ep.path);
      if (epSegs.length === 0) continue;
      const epMethod = ep.method ? ep.method.toUpperCase() : undefined;
      const epTail = epSegs[epSegs.length - 1]!;
      const candidates = epTail === ':param'
        ? allIndexedFlows
        : [...(flowsByTail.get(epTail) ?? []), ...paramTailFlows];
      const { declaredOrigins, basePathCandidates } = resolveEndpointServiceIdentity(ep, options?.openapiServiceOrigins);
      const endpointSegmentVariants: string[][] = [epSegs];
      if (epSegs[0] !== '/') {
        for (const baseSegs of basePathCandidates) {
          endpointSegmentVariants.push([...baseSegs, ...epSegs]);
        }
      }

      for (const item of candidates) {
        const pathMatches = endpointSegmentVariants.some((variant) =>
          segmentsMatchEndpoint(item.segs, item.method, variant, epMethod),
        );
        if (!pathMatches) continue;

        let ambiguousOrigin = false;
        if (item.origin) {
          if (declaredOrigins.size > 0) {
            if (!declaredOrigins.has(item.origin)) continue;
          } else {
            ambiguousOrigin = true;
          }
        }

        const originKey = item.origin ?? (ambiguousOrigin ? 'ambiguous' : 'relative');
        const key = `${item.file}::${originKey}::${ep.method}::${ep.path}`;
        if (seenFeDrift.has(key)) continue;
        seenFeDrift.add(key);

        if (!changedSet.has(item.file)) {
          const relatedSpecs = ep.spec_file ? [ep.spec_file] : diff.buckets.openapi_files;
          findings.push({
            id: `correlator:fe-be:${key}`,
            engine: 'correlator',
            severity: ambiguousOrigin ? 'warning' : 'blocking',
            code: 'FE_BE_CONTRACT_DRIFT',
            title: ambiguousOrigin
              ? `Ambiguous candidate: frontend caller '${item.file}' calls ${item.flow.url} matching ${ep.method} ${ep.path}`
              : `Frontend caller '${item.file}' uses breaking API endpoint ${ep.method} ${ep.path}`,
            file: item.file,
            related_files: relatedSpecs,
            detail: ambiguousOrigin
              ? `OpenAPI breaking change (${ep.change_code}: ${ep.detail}) matches path of '${item.flow.url}' in '${item.file}', but origin '${item.origin}' cannot be confirmed because the OpenAPI spec declares no servers/service_origins.`
              : `OpenAPI breaking change (${ep.change_code}: ${ep.detail}) affects outbound call '${item.flow.url}' in '${item.file}', which was not updated in this diff.`,
            remediation: ambiguousOrigin
              ? `Confirm whether '${item.file}' targets this API or an external service; declare \`servers\` in the OpenAPI spec (${relatedSpecs[0] ?? 'openapi'}) or \`engines.openapi.service_origins\` in .verity/config.json.`
              : `Update '${item.file}' (and its request/response types) to match the updated ${ep.method} ${ep.path} contract${relatedSpecs[0] ? ` in '${relatedSpecs[0]}'` : ''}.`,
          });
        }
      }
    }
  }

  // 3. Targeted UI Verification Plan (Strata -> Spector)
  const affectedRoutes = (Array.isArray(strata?.metadata?.affected_routes)
    ? strata!.metadata!.affected_routes
    : []) as string[];
  const routeSources = (strata?.metadata?.route_sources && typeof strata.metadata.route_sources === 'object'
    ? strata.metadata.route_sources
    : {}) as Record<string, string[]>;
  const uiPlan: UiVerificationTarget[] = [];
  if (diff.buckets.ui_files.length > 10) {
    limitations.push('ui_plan_source_files_truncated');
  }
  const changedUi = diff.buckets.ui_files.slice(0, 10);

  const isValidUrlRoute = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (/\.(?:tsx|ts|jsx|js|mjs|cjs|vue|svelte|astro|mdx?)$/i.test(trimmed)) return false;
    return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed);
  };

  const validAffectedRoutes = affectedRoutes.filter(isValidUrlRoute);
  const unmappedSourcesFromRoutes = affectedRoutes
    .filter((r) => !isValidUrlRoute(r))
    .flatMap((r) => (Array.isArray(routeSources[r]) && routeSources[r]!.length > 0 ? routeSources[r]! : [r]));

  if (validAffectedRoutes.length > 0) {
    if (validAffectedRoutes.length > 10) {
      limitations.push('ui_plan_routes_truncated');
    }
    const sampledRoutes = selectRepresentativeRoutes(validAffectedRoutes, 10);
    const baseUrl = options?.spectorBaseUrl?.trim().replace(/\/+$/, '');
    for (const route of sampledRoutes) {
      const mappedSources = Array.isArray(routeSources[route]) && routeSources[route]!.length > 0
        ? routeSources[route]!.slice(0, 10)
        : changedUi;
      const resolvedRoute = baseUrl && route.startsWith('/') ? `${baseUrl}${route}` : route;
      uiPlan.push({
        route: resolvedRoute,
        source_files: mappedSources,
        suggested_checks: ['spector_diagnose', 'spector_capture_screenshot'],
        reason: validAffectedRoutes.length > sampledRoutes.length
          ? `Representative route (${sampledRoutes.length} of ${validAffectedRoutes.length} affected routes) rendering modified UI files.`
          : 'Route renders or imports UI files modified in this diff.',
      });
    }
  } else if (changedUi.length > 0 || unmappedSourcesFromRoutes.length > 0) {
    const fallbackSources = [...new Set([...changedUi, ...unmappedSourcesFromRoutes])].slice(0, 10);
    uiPlan.push({
      route: UNMAPPED_UI_ROUTE_PLACEHOLDER,
      source_files: fallbackSources,
      suggested_checks: ['spector_diagnose', 'spector_capture_screenshot'],
      reason: 'UI files changed in diff (Strata route mapping unavailable; open the affected local route in Chrome and run Spector).',
    });
  }

  // 4. Coverage Gap Detection for Newly Added OpenAPI Endpoints
  const addedEndpoints = endpointChanges.filter((e) => e.change_code === 'ENDPOINT_ADDED' && Boolean(e.path));
  if (addedEndpoints.length > 0) {
    const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i;
    const hasChangedTests = diff.changed_files.some((c) => TEST_FILE_RE.test(normPath(c.path)));
    const flowSegEntries = flows
      .map((flow) => ({
        method: flow.method ? flow.method.toUpperCase() : undefined,
        segs: parseUrlOriginAndSegments(flow.url).segs,
      }))
      .filter((entry) => entry.segs.length > 0);
    const uiRouteSegEntries = uiPlan
      .filter((t) => t.route !== UNMAPPED_UI_ROUTE_PLACEHOLDER)
      .map((t) => parseUrlOriginAndSegments(t.route).segs)
      .filter((segs) => segs.length > 0);
    const seenCoverageGap = new Set<string>();

    for (const ep of addedEndpoints) {
      const epSegs = normalizePathSegments(ep.path);
      if (epSegs.length === 0) continue;
      const epMethod = ep.method ? ep.method.toUpperCase() : undefined;
      const key = `${epMethod ?? 'ANY'}:${ep.path}`;
      if (seenCoverageGap.has(key)) continue;
      const hasMatchingFlow = flowSegEntries.some((f) => segmentsMatchEndpoint(f.segs, f.method, epSegs, epMethod));
      const hasMatchingUiRoute = uiRouteSegEntries.some((rSegs) => segmentsMatchEndpoint(rSegs, undefined, epSegs, epMethod));
      if (!hasChangedTests && !hasMatchingFlow && !hasMatchingUiRoute) {
        seenCoverageGap.add(key);
        const label = [epMethod, ep.path].filter(Boolean).join(' ');
        findings.push({
          id: `correlator:coverage-gap:${key}`,
          engine: 'correlator',
          severity: 'warning',
          code: 'COVERAGE_GAP',
          title: `New OpenAPI endpoint ${label} has no matching test or UI route in diff`,
          file: ep.spec_file,
          detail: `Endpoint ${label} was added${ep.spec_file ? ` in '${ep.spec_file}'` : ''}, but this diff includes no test file changes and no matching UI outbound flow or route.`,
          remediation: `Add a contract/integration test covering ${label} or confirm it is intentionally backend-only and covered elsewhere.`,
        });
      }
    }
  }

  return { findings, ui_plan: uiPlan, limitations };
}
