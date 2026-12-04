import { AdapterInputError } from '../adapter-error';
import type { DriftFinding, LayerResult, UiVerificationTarget } from './types';

export interface SpectorEvidenceInput {
  route: string;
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
}

export function normalizeSpectorEvidence(raw: unknown): NormalizedSpectorEvidence {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdapterInputError('Spector evidence payload must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.route !== 'string' || !obj.route.trim()) {
    throw new AdapterInputError('Spector evidence requires a non-empty route.');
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

  return {
    route: obj.route.trim(),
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
    screenshot_paths: stringList(obj.screenshot_paths, 'screenshot_paths'),
    ...(typeof obj.notes === 'string' && obj.notes.trim() ? { notes: obj.notes.trim().slice(0, 1_000) } : {}),
    recorded_at: new Date().toISOString(),
  };
}

export function evaluateSpectorLayer(
  uiPlan: UiVerificationTarget[],
  recorded: NormalizedSpectorEvidence[],
  requiredForUi: boolean,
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

  const verifiedRoutes = new Set(recorded.map((r) => r.route));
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
      detail: `Run spector_tabs(navigate '${target.route}') -> spector_diagnose -> spector_capture_screenshot, then call verity_record_evidence.`,
    });
  }

  const hasBlocking = findings.some((f) => f.severity === 'blocking');
  const status = hasBlocking ? 'FAIL' : pendingTargets.length > 0 ? 'WARN' : 'PASS';
  return {
    engine: 'spector',
    status,
    duration_ms: 0,
    findings,
    limitations: ['live_browser_evidence_supplied_via_mcp_agent'],
    metadata: {
      verified_routes: [...verifiedRoutes],
      pending_routes: pendingTargets.map((t) => t.route),
    },
  };
}
