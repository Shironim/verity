import { AdapterInputError } from '../foundation/adapter-error';
import {
  UNMAPPED_UI_ROUTE_PLACEHOLDER,
  type DriftFinding,
  type LayerResult,
  type UiVerificationTarget,
} from './types';

export interface SpectorEvidenceInput {
  route: string;
  planned_route?: string;
  source_files?: string[];
  status: 'PASS' | 'FAIL';
  console_errors?: string[];
  failed_requests?: Array<{ url: string; status: number | string }>;
  layout_issues?: Array<{ category: string; selector?: string; message: string; source_file?: string }>;
  a11y_issues?: Array<{ category: string; selector?: string; message: string }>;
  screenshot_paths?: string[];
  notes?: string;
}

export interface NormalizedSpectorEvidence extends SpectorEvidenceInput {
  recorded_at: string;
  provenance?: 'browser_artifact' | 'agent_assertion';
}

export function normalizeSpectorEvidence(raw: unknown): NormalizedSpectorEvidence {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdapterInputError('Spector evidence payload must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.route !== 'string' || !obj.route.trim()) {
    throw new AdapterInputError('Spector evidence requires a non-empty route.');
  }
  if (obj.planned_route !== undefined && (typeof obj.planned_route !== 'string' || !obj.planned_route.trim())) {
    throw new AdapterInputError('Spector evidence planned_route must be a non-empty string.');
  }
  if (obj.status !== 'PASS' && obj.status !== 'FAIL') {
    throw new AdapterInputError("Spector evidence status must be 'PASS' or 'FAIL'.");
  }
  const stringList = (val: unknown, name: string): string[] => {
    if (val === undefined) return [];
    if (!Array.isArray(val) || val.some((i) => typeof i !== 'string')) {
      throw new AdapterInputError(`Spector evidence '${name}' must be an array of strings.`);
    }
    return val as string[];
  };

  const screenshotPaths = stringList(obj.screenshot_paths, 'screenshot_paths')
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    route: obj.route.trim(),
    ...(typeof obj.planned_route === 'string' ? { planned_route: obj.planned_route.trim() } : {}),
    source_files: stringList(obj.source_files, 'source_files'),
    status: obj.status,
    console_errors: stringList(obj.console_errors, 'console_errors'),
    failed_requests: Array.isArray(obj.failed_requests)
      ? obj.failed_requests.map((r) => {
          const item = (r ?? {}) as Record<string, unknown>;
          return { url: String(item.url ?? ''), status: typeof item.status === 'number' ? item.status : String(item.status ?? 'failed') };
        })
      : [],
    layout_issues: Array.isArray(obj.layout_issues)
      ? obj.layout_issues.map((i) => {
          const item = (i ?? {}) as Record<string, unknown>;
          return {
            category: String(item.category ?? 'layout'),
            ...(typeof item.selector === 'string' ? { selector: item.selector } : {}),
            message: String(item.message ?? 'Layout regression detected'),
            ...(typeof item.source_file === 'string' ? { source_file: item.source_file } : {}),
          };
        })
      : [],
    a11y_issues: Array.isArray(obj.a11y_issues)
      ? obj.a11y_issues.map((i) => {
          const item = (i ?? {}) as Record<string, unknown>;
          return {
            category: String(item.category ?? 'a11y'),
            ...(typeof item.selector === 'string' ? { selector: item.selector } : {}),
            message: String(item.message ?? 'Accessibility regression detected'),
          };
        })
      : [],
    screenshot_paths: screenshotPaths,
    ...(typeof obj.notes === 'string' && obj.notes.trim() ? { notes: obj.notes.trim().slice(0, 1_000) } : {}),
    recorded_at: new Date().toISOString(),
    provenance: screenshotPaths.length > 0 ? 'browser_artifact' : 'agent_assertion',
  };
}

const ROUTE_PARAM = /^\[[A-Za-z0-9_$]+\]$/;
const BRACKETS = /[\[\]]/;

function httpRouteUrl(route: string): URL | undefined {
  if (!/^https?:\/\/[^/]/i.test(route) || /[\\\s]/.test(route)) return undefined;
  const url = URL.parse(route);
  return url && !url.username && !url.password ? url : undefined;
}

export function isUnmappedUiPlaceholder(route: string): boolean {
  return route === UNMAPPED_UI_ROUTE_PLACEHOLDER;
}

export function isBracketRouteTemplate(route: string): boolean {
  const pathname = route.startsWith('/') ? route.split(/[?#]/, 1)[0]! : httpRouteUrl(route)?.pathname;
  return pathname !== undefined && BRACKETS.test(pathname);
}

function matchesUnmappedUiEvidence(evidence: SpectorEvidenceInput, spectorBaseUrl?: string): boolean {
  const observed = httpRouteUrl(evidence.route);
  if (!observed) return false;
  if (spectorBaseUrl) {
    const base = httpRouteUrl(spectorBaseUrl);
    if (base && observed.origin !== base.origin) return false;
  }
  if (evidence.status === 'PASS' && (!evidence.screenshot_paths || !evidence.screenshot_paths.some((p) => p.trim().length > 0))) {
    return false;
  }
  return true;
}

function matchesRouteTemplate(plannedRoute: string, observedRoute: string): boolean {
  const observed = httpRouteUrl(observedRoute);
  if (!observed) return false;
  const planned = plannedRoute.startsWith('/') && !plannedRoute.startsWith('//')
    ? URL.parse(plannedRoute, observed.origin)
    : httpRouteUrl(plannedRoute);
  if (!planned || planned.origin !== observed.origin || planned.search || planned.hash) return false;

  const plannedSegments = planned.pathname.replace(/\/$/, '').split('/');
  const observedSegments = observed.pathname.replace(/\/$/, '').split('/');
  if (!plannedSegments.some((segment) => ROUTE_PARAM.test(segment)) || plannedSegments.length !== observedSegments.length) {
    return false;
  }
  try {
    return plannedSegments.every((segment, index) => {
      const actual = observedSegments[index]!;
      if (!ROUTE_PARAM.test(segment)) return !BRACKETS.test(segment) && segment === actual;
      // eslint-disable-next-line no-control-regex
      return Boolean(actual) && !/[\[\]/\\\x00-\x1f\x7f]/.test(decodeURIComponent(actual));
    });
  } catch {
    return false;
  }
}

export function spectorEvidenceTarget(evidence: SpectorEvidenceInput, spectorBaseUrl?: string): string | undefined {
  if (evidence.planned_route !== undefined) {
    if (isUnmappedUiPlaceholder(evidence.planned_route)) {
      return matchesUnmappedUiEvidence(evidence, spectorBaseUrl) ? evidence.planned_route : undefined;
    }
    return matchesRouteTemplate(evidence.planned_route, evidence.route) ? evidence.planned_route : undefined;
  }
  if (isBracketRouteTemplate(evidence.route) || isUnmappedUiPlaceholder(evidence.route)) {
    return undefined;
  }
  return evidence.route;
}

export function validateSpectorEvidenceTarget(
  evidence: SpectorEvidenceInput,
  uiPlan: UiVerificationTarget[],
  spectorBaseUrl?: string,
): void {
  if (evidence.planned_route === undefined) {
    if (isUnmappedUiPlaceholder(evidence.route)) {
      throw new AdapterInputError(
        `Cannot verify placeholder '${UNMAPPED_UI_ROUTE_PLACEHOLDER}' directly. Open the concrete HTTP(S) URL in Spector, capture a screenshot, and attach it with planned_route: '${UNMAPPED_UI_ROUTE_PLACEHOLDER}', or record an explicit waiver.`,
      );
    }
    if (isBracketRouteTemplate(evidence.route)) {
      throw new AdapterInputError('Provide the concrete Chrome URL in route and the ui_plan template in planned_route.');
    }
    if (spectorBaseUrl) {
      const observed = httpRouteUrl(evidence.route);
      const base = httpRouteUrl(spectorBaseUrl);
      if (observed && base && observed.origin !== base.origin) {
        throw new AdapterInputError(
          `Spector evidence route origin '${observed.origin}' does not match configured engines.spector.base_url origin '${base.origin}'.`,
        );
      }
    }
    return;
  }
  if (!uiPlan.some((target) => target.route === evidence.planned_route)) {
    throw new AdapterInputError('Spector evidence planned_route must match an exact target in this run’s ui_plan.');
  }
  if (isUnmappedUiPlaceholder(evidence.planned_route)) {
    const observed = httpRouteUrl(evidence.route);
    if (!observed) {
      throw new AdapterInputError(
        `Spector evidence route must be a concrete HTTP(S) URL when planned_route is '${UNMAPPED_UI_ROUTE_PLACEHOLDER}'.`,
      );
    }
    if (spectorBaseUrl) {
      const base = httpRouteUrl(spectorBaseUrl);
      if (base && observed.origin !== base.origin) {
        throw new AdapterInputError(
          `Spector evidence route origin '${observed.origin}' does not match configured engines.spector.base_url origin '${base.origin}'.`,
        );
      }
    }
    if (evidence.status === 'PASS' && (!evidence.screenshot_paths || !evidence.screenshot_paths.some((p) => p.trim().length > 0))) {
      throw new AdapterInputError(
        `PASS evidence for unmapped target '${UNMAPPED_UI_ROUTE_PLACEHOLDER}' requires at least one screenshot_paths artifact from Spector (or record an explicit waiver).`,
      );
    }
    return;
  }
  if (!spectorEvidenceTarget(evidence, spectorBaseUrl)) {
    throw new AdapterInputError('Spector evidence route must be a concrete HTTP(S) URL matching the planned_route path and any configured origin. Supported parameters are full [param] path segments.');
  }
}

export function evaluateSpectorLayer(
  uiPlan: UiVerificationTarget[],
  recorded: NormalizedSpectorEvidence[],
  requiredForUi: boolean,
  spectorBaseUrl?: string,
): LayerResult {
  if (uiPlan.length === 0 && recorded.length === 0) {
    return {
      engine: 'spector',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations: ['no_ui_files_or_routes_affected'],
    };
  }

  const findings: DriftFinding[] = [];
  for (const item of recorded) {
    if (item.status === 'FAIL') {
      findings.push({
        id: `spector:fail:${item.route}`,
        engine: 'spector',
        severity: 'blocking',
        code: 'UI_REGRESSION_DETECTED',
        title: `Live UI verification failed on route '${item.route}'`,
        file: item.source_files?.[0],
        related_files: item.source_files,
        detail: [
          ...(item.console_errors ?? []).map((e) => `console: ${e}`),
          ...(item.failed_requests ?? []).map((r) => `http ${r.status}: ${r.url}`),
          ...(item.layout_issues ?? []).map((l) => `layout(${l.category}): ${l.message}`),
          ...(item.a11y_issues ?? []).map((a) => `a11y(${a.category}): ${a.message}`),
          ...(item.notes ? [item.notes] : []),
        ].join(' | ').slice(0, 800) || 'Spector reported a UI failure.',
      });
    }
  }

  const verifiedRoutes = new Set(recorded.flatMap((evidence) => spectorEvidenceTarget(evidence, spectorBaseUrl) ?? []));
  const pendingTargets = uiPlan.filter((target) => !verifiedRoutes.has(target.route));
  for (const target of pendingTargets) {
    findings.push({
      id: `spector:pending:${target.route}`,
      engine: 'spector',
      severity: requiredForUi ? 'blocking' : 'warning',
      code: 'UI_VERIFICATION_PENDING',
      title: `Affected UI route '${target.route}' has not been verified with Spector yet`,
      file: target.source_files[0],
      related_files: target.source_files,
      detail: isUnmappedUiPlaceholder(target.route)
        ? `Strata route mapping was unavailable. Open the affected local HTTP(S) URL in Spector, diagnose and capture a screenshot, then record the concrete URL as route with planned_route '${UNMAPPED_UI_ROUTE_PLACEHOLDER}' (or record an explicit waiver).`
        : isBracketRouteTemplate(target.route)
          ? 'Open a concrete URL for this template in Spector, diagnose and capture it, then record the observed URL as route and this ui_plan target as planned_route.'
          : `Run spector_tabs(navigate '${target.route}') -> spector_diagnose -> spector_capture_screenshot, then call verity_record_evidence.`,
    });
  }

  const hasBlocking = findings.some((f) => f.severity === 'blocking');
  const status = hasBlocking ? 'FAIL' : pendingTargets.length > 0 ? 'WARN' : 'PASS';
  const hasArtifactsOrUnmapped = recorded.some(
    (e) => (e.screenshot_paths?.length ?? 0) > 0 || (e.planned_route !== undefined && isUnmappedUiPlaceholder(e.planned_route)),
  );
  return {
    engine: 'spector',
    status,
    duration_ms: 0,
    findings,
    limitations: ['live_browser_evidence_supplied_via_mcp_agent'],
    metadata: {
      verified_routes: [...verifiedRoutes],
      pending_routes: pendingTargets.map((t) => t.route),
      ...(hasArtifactsOrUnmapped
        ? {
            evidence_provenance: recorded.map((e) => ({
              route: e.route,
              ...(e.planned_route ? { planned_route: e.planned_route } : {}),
              provenance: e.provenance ?? ((e.screenshot_paths?.length ?? 0) > 0 ? 'browser_artifact' : 'agent_assertion'),
            })),
          }
        : {}),
    },
  };
}
