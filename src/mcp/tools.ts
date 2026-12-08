import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';
import { renderDossierMarkdown } from '../core/dossier';
import {
  getRunDossier,
  planVerification,
  recordRunEvidence,
  runDiffVerification,
  type VerityRunRecord,
} from '../core/verification';
import { createDefaultAdapterRuntime } from '../core/adapters/mcp-stdio-client';
import type { SpectorEvidenceInput } from '../core/adapters/spector';
import type { DriftFinding, UiVerificationTarget } from '../core/adapters/types';

const mcpRuntime = createDefaultAdapterRuntime({ poolSessions: true });

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  handler: (args: unknown) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
  }>;
}

function asObject(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new AdapterInputError('Tool arguments must be an object.');
  }
  return args as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, toolName: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new AdapterInputError(`Unknown argument '${key}' for ${toolName}.`);
    }
  }
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== 'string' || !val.trim()) {
    throw new AdapterInputError(`Argument '${key}' must be a non-empty string.`);
  }
  return val.trim();
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || !val.trim()) {
    throw new AdapterInputError(`Argument '${key}' must be a non-empty string when provided.`);
  }
  return val.trim();
}

function optionalStringArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || val.some((i) => typeof i !== 'string' || !i.trim())) {
    throw new AdapterInputError(`Argument '${key}' must be an array of non-empty strings.`);
  }
  return (val as string[]).map((s) => s.trim());
}

const MAX_COMPACT_RELATED_FILES = 5;
const MAX_COMPACT_UI_SOURCE_FILES = 5;

export type VerifyVerbosity = 'summary' | 'compact' | 'full';

function trimFindingForCompact(finding: DriftFinding): DriftFinding & { related_files_count?: number } {
  if (!finding.related_files || finding.related_files.length <= MAX_COMPACT_RELATED_FILES) {
    return finding;
  }
  return {
    ...finding,
    related_files: finding.related_files.slice(0, MAX_COMPACT_RELATED_FILES),
    related_files_count: finding.related_files.length,
  };
}

function trimUiPlanForCompact(
  uiPlan: UiVerificationTarget[],
): Array<UiVerificationTarget & { source_files_count?: number }> {
  return uiPlan.map((target) => {
    if (target.source_files.length <= MAX_COMPACT_UI_SOURCE_FILES) {
      return target;
    }
    return {
      ...target,
      source_files: target.source_files.slice(0, MAX_COMPACT_UI_SOURCE_FILES),
      source_files_count: target.source_files.length,
    };
  });
}

export function formatSummaryRunResult(record: VerityRunRecord) {
  return {
    schema: record.schema,
    run_id: record.run_id,
    candidate: record.candidate,
    diff_fingerprint: record.diff_fingerprint,
    changed_files_count: record.changed_files.length,
    gate: {
      gate: record.gate.gate,
      verification: record.gate.verification,
      enforcement: record.gate.enforcement,
      unwaived_blocking_count: record.gate.unwaived_blocking.length,
      warnings_count: record.gate.warnings.length,
      waived_count: record.gate.waived_findings.length,
      failed_engines: record.gate.failed_engines,
      unknown_engines: record.gate.unknown_engines,
      skipped_engines: record.gate.skipped_engines,
      limitations: record.gate.limitations,
    },
    layers: record.layers.map((l) => ({
      engine: l.engine,
      status: l.status,
      duration_ms: l.duration_ms,
      findings_count: l.findings.length,
    })),
    blocking_findings: record.gate.unwaived_blocking.slice(0, 10).map(trimFindingForCompact),
    warnings_summary: record.gate.warnings.slice(0, 10).map((w) => ({
      id: w.id,
      engine: w.engine,
      code: w.code,
      title: w.title,
      ...(w.file ? { file: w.file } : {}),
    })),
    ui_plan: trimUiPlanForCompact(record.ui_plan),
    evidence_path: record.evidence_path,
  };
}

export function formatCompactRunResult(record: VerityRunRecord, verbosity: VerifyVerbosity = 'compact') {
  if (verbosity === 'summary') {
    return formatSummaryRunResult(record);
  }
  if (verbosity === 'full') {
    return {
      schema: record.schema,
      run_id: record.run_id,
      verity_version: record.verity_version,
      created_at: record.created_at,
      updated_at: record.updated_at,
      workspace_root: record.workspace_root,
      base_ref: record.base_ref,
      candidate: record.candidate,
      diff_fingerprint: record.diff_fingerprint,
      changed_files_count: record.changed_files.length,
      changed_files_sample: record.changed_files.slice(0, 20).map((f) => `${f.status}:${f.path}`),
      matched_invariants: record.matched_invariants,
      layers: record.layers.map((l) => ({
        engine: l.engine,
        status: l.status,
        duration_ms: l.duration_ms,
        findings_count: l.findings.length,
        ...(l.findings.length > 0 ? { findings: l.findings.slice(0, 20) } : {}),
        limitations: l.limitations,
      })),
      correlated_findings: record.correlated_findings,
      ui_plan: record.ui_plan,
      spector_evidence: record.spector_evidence,
      waivers: record.waivers,
      ...(record.engine_readiness
        ? {
            engine_readiness: record.engine_readiness.map((e) => ({
              engine: e.engine,
              status: e.status,
              relevant: e.relevant,
              relevance_reason: e.relevance_reason,
              ...(e.status !== 'ready' && e.recommended_action ? { recommended_action: e.recommended_action } : {}),
              ...(e.status !== 'ready' ? { install: e.install } : {}),
            })),
          }
        : {}),
      gate: record.gate,
      evidence_path: record.evidence_path,
    };
  }
  return {
    schema: record.schema,
    run_id: record.run_id,
    verity_version: record.verity_version,
    created_at: record.created_at,
    updated_at: record.updated_at,
    workspace_root: record.workspace_root,
    base_ref: record.base_ref,
    candidate: record.candidate,
    diff_fingerprint: record.diff_fingerprint,
    changed_files_count: record.changed_files.length,
    changed_files_sample: record.changed_files.slice(0, 20).map((f) => `${f.status}:${f.path}`),
    matched_invariants: record.matched_invariants,
    layers: record.layers.map((l) => ({
      engine: l.engine,
      status: l.status,
      duration_ms: l.duration_ms,
      findings_count: l.findings.length,
      ...(l.findings.length > 0 ? { findings: l.findings.slice(0, 20).map(trimFindingForCompact) } : {}),
      limitations: l.limitations,
    })),
    correlated_findings: record.correlated_findings.map(trimFindingForCompact),
    ui_plan: trimUiPlanForCompact(record.ui_plan),
    spector_evidence: record.spector_evidence,
    waivers: record.waivers,
    ...(record.engine_readiness
      ? {
          engine_readiness: record.engine_readiness.map((e) => ({
            engine: e.engine,
            status: e.status,
            relevant: e.relevant,
            relevance_reason: e.relevance_reason,
            ...(e.status !== 'ready' && e.recommended_action ? { recommended_action: e.recommended_action } : {}),
            ...(e.status !== 'ready' ? { install: e.install } : {}),
          })),
        }
      : {}),
    gate: {
      ...record.gate,
      unwaived_blocking: record.gate.unwaived_blocking.map(trimFindingForCompact),
      warnings: record.gate.warnings.map(trimFindingForCompact),
    },
    evidence_path: record.evidence_path,
  };
}

function toolError(error: unknown) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(toAdapterErrorReport(error)) }],
  };
}

export const VERITY_TOOLS: McpToolDefinition[] = [
  {
    name: 'verity_plan',
    description:
      'Pre-edit verification triage: inspects target files (or working-tree diff) for matched .verity/invariants.yml rules, clone/duplicate risks, and blast-radius consumers via septum/strata without running tests.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootDir: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        files: { type: 'array', items: { type: 'string' }, description: 'Target workspace-relative files to inspect.' },
        query: { type: 'string', description: 'Optional task summary for context.' },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['rootDir', 'files', 'query']), 'verity_plan');
        const report = await planVerification({
          rootDir: optionalString(obj, 'rootDir'),
          files: optionalStringArray(obj, 'files'),
          query: optionalString(obj, 'query'),
          runtime: mcpRuntime,
        });
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_verify',
    description:
      'Diff-first verification orchestrator: inspects git diff (base..candidate), runs relevant engines (septum, strata, openapi, command checks, junit), correlates cross-engine drift (clones, FE-BE contract drift, untouched consumers), emits ui_plan routes for spector, and stores atomic evidence under .verity/runs/.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootDir: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        base: { type: 'string', description: 'Git base ref/SHA (defaults to HEAD).' },
        candidate: { type: 'string', description: "Git candidate ref/SHA, 'working-tree', or 'staged' (defaults to working-tree)." },
        engines: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of engines to run: septum, strata, openapi, spector, checks, junit.',
        },
        verbosity: {
          type: 'string',
          enum: ['summary', 'compact', 'full'],
          description: "Output verbosity: 'compact' (default, trims related_files/ui_plan source_files to 5), 'summary' (lean gate/run_id/ui_plan summary), or 'full'.",
        },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['rootDir', 'base', 'candidate', 'engines', 'verbosity']), 'verity_verify');
        const verbosityRaw = optionalString(obj, 'verbosity') ?? 'compact';
        if (verbosityRaw !== 'summary' && verbosityRaw !== 'compact' && verbosityRaw !== 'full') {
          throw new AdapterInputError("Argument 'verbosity' must be 'summary', 'compact', or 'full'.");
        }
        const result = await runDiffVerification({
          rootDir: optionalString(obj, 'rootDir'),
          base: optionalString(obj, 'base'),
          candidate: optionalString(obj, 'candidate'),
          engines: optionalStringArray(obj, 'engines'),
          runtime: mcpRuntime,
        });
        return { content: [{ type: 'text', text: JSON.stringify(formatCompactRunResult(result, verbosityRaw), null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_record_evidence',
    description:
      'Attach live Spector UI verification evidence or a structured waiver to an existing runId. Strictly enforces diff_fingerprint match against the current workspace diff and re-evaluates the stacked gate.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        rootDir: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        runId: { type: 'string', description: 'Existing run UUID from verity_verify.' },
        spector: {
          type: 'object',
          additionalProperties: false,
          required: ['route', 'status'],
          description: 'Normalized Spector UI verification evidence for an affected route.',
          properties: {
            route: { type: 'string', description: 'Affected UI route URL or path verified in Chrome.' },
            planned_route: {
              type: 'string',
              description: 'Exact dynamic ui_plan target with full [param] segments. When supplied, route must be the concrete HTTP(S) URL verified in Chrome.',
            },
            status: {
              type: 'string',
              enum: ['PASS', 'FAIL'],
              description: 'Verification outcome for the route (PASS or FAIL).',
            },
            source_files: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional mapped component/page source files verified.',
            },
            console_errors: {
              type: 'array',
              items: { type: 'string' },
              description: 'Runtime browser console error messages observed.',
            },
            failed_requests: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['url', 'status'],
                properties: {
                  url: { type: 'string', description: 'Failed request URL or path.' },
                  status: {
                    oneOf: [{ type: 'number' }, { type: 'string' }],
                    description: 'HTTP status code or failure reason (e.g. 500 or "ERR_FAILED").',
                  },
                },
              },
              description: 'Failed network/API requests observed.',
            },
            layout_issues: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['category', 'message'],
                properties: {
                  category: { type: 'string', description: 'Layout issue category (e.g. "overflow", "clipping").' },
                  selector: { type: 'string', description: 'Optional CSS selector of the affected element.' },
                  message: { type: 'string', description: 'Human-readable description of the layout issue.' },
                  source_file: { type: 'string', description: 'Optional source file mapped to the issue.' },
                },
              },
              description: 'Layout/overflow/clipping findings reported by spector_diagnose.',
            },
            a11y_issues: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['category', 'message'],
                properties: {
                  category: { type: 'string', description: 'Accessibility issue category (e.g. "contrast", "touch-target").' },
                  selector: { type: 'string', description: 'Optional CSS selector of the affected element.' },
                  message: { type: 'string', description: 'Human-readable description of the accessibility issue.' },
                },
              },
              description: 'WCAG 2.2 accessibility/contrast/touch-target findings reported by spector_diagnose.',
            },
            screenshot_paths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Captured screenshot file paths or identifiers.',
            },
            notes: {
              type: 'string',
              description: 'Optional human or agent verification notes.',
            },
          },
        },
        waiver: {
          type: 'object',
          additionalProperties: false,
          required: ['finding_id', 'reason', 'reviewer'],
          description: 'Structured waiver explicitly waiving a blocking finding for this diff_fingerprint.',
          properties: {
            finding_id: { type: 'string', description: 'Identifier of the blocking finding to waive.' },
            reason: { type: 'string', description: 'Concrete technical justification for waiving the finding.' },
            reviewer: { type: 'string', description: 'Human or maintainer approving the waiver.' },
          },
        },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['rootDir', 'runId', 'spector', 'waiver']), 'verity_record_evidence');
        const waiverRaw = obj.waiver;
        let waiver: { finding_id: string; reason: string; reviewer: string } | undefined;
        if (waiverRaw !== undefined) {
          if (!waiverRaw || typeof waiverRaw !== 'object' || Array.isArray(waiverRaw)) {
            throw new AdapterInputError('Argument waiver must be an object.');
          }
          const w = waiverRaw as Record<string, unknown>;
          waiver = {
            finding_id: requiredString(w, 'finding_id'),
            reason: requiredString(w, 'reason'),
            reviewer: requiredString(w, 'reviewer'),
          };
        }
        const updated = await recordRunEvidence({
          rootDir: optionalString(obj, 'rootDir'),
          runId: requiredString(obj, 'runId'),
          spector: obj.spector as SpectorEvidenceInput | undefined,
          waiver,
        });
        return { content: [{ type: 'text', text: JSON.stringify(formatCompactRunResult(updated), null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_dossier',
    description:
      'Render a human-first 60-second verification dossier (Markdown or JSON) from the latest or specified verification run, including stacked layer verdicts, cross-engine drift, clone warnings, and live UI status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootDir: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        runId: { type: 'string', description: 'Optional specific run UUID (defaults to latest run).' },
        format: { type: 'string', enum: ['markdown', 'json'], description: "Output format: 'markdown' (default) or 'json'." },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['rootDir', 'runId', 'format']), 'verity_dossier');
        const format = optionalString(obj, 'format') ?? 'markdown';
        if (format !== 'markdown' && format !== 'json') {
          throw new AdapterInputError("Argument 'format' must be 'markdown' or 'json'.");
        }
        const result = await getRunDossier({
          rootDir: optionalString(obj, 'rootDir'),
          runId: optionalString(obj, 'runId'),
        });
        const text = format === 'json'
          ? JSON.stringify(result, null, 2)
          : renderDossierMarkdown(result.run, { currentDiffFingerprint: result.current_diff_fingerprint });
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
];

export function findTool(name: string): McpToolDefinition | undefined {
  return VERITY_TOOLS.find((tool) => tool.name === name);
}
