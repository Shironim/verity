import { AdapterInputError, toAdapterErrorReport } from '../core/foundation/adapter-error';
import { renderDossierMarkdown, renderPrDossierMarkdown } from '../core/dossier';
import {
  getRunDossier,
  planVerification,
  recordRunEvidence,
  runDiffVerification,
} from '../core/verification';
import {
  formatCompactRunResult,
  formatPlanReport,
  formatSummaryRunResult,
  type VerifyVerbosity,
} from '../core/verification/formatters';
import { createDefaultAdapterRuntime } from '../core/adapters/mcp-stdio-client';
import type { SpectorEvidenceInput } from '../core/adapters/spector';
import type { EngineId } from '../core/adapters/types';

const VALID_ENGINE_IDS: readonly EngineId[] = ['septum', 'strata', 'openapi', 'spector', 'checks', 'junit', 'integrity'];
const VALID_ENGINE_SET = new Set<string>(VALID_ENGINE_IDS);

export { formatCompactRunResult, formatPlanReport, formatSummaryRunResult, type VerifyVerbosity };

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
        workspace_path: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        files: { type: 'array', items: { type: 'string' }, description: 'Target workspace-relative files to inspect.' },
        query: { type: 'string', description: 'Optional task summary for context.' },
        verbosity: {
          type: 'string',
          enum: ['summary', 'compact', 'full'],
          description: "Output verbosity: 'compact' (default, caps consumers to 20), 'summary' (caps consumers to 10), or 'full'.",
        },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['workspace_path', 'files', 'query', 'verbosity']), 'verity_plan');
        const verbosityRaw = optionalString(obj, 'verbosity') ?? 'compact';
        if (verbosityRaw !== 'summary' && verbosityRaw !== 'compact' && verbosityRaw !== 'full') {
          throw new AdapterInputError("Argument 'verbosity' must be 'summary', 'compact', or 'full'.");
        }
        const report = await planVerification({
          rootDir: optionalString(obj, 'workspace_path'),
          files: optionalStringArray(obj, 'files'),
          query: optionalString(obj, 'query'),
          runtime: mcpRuntime,
        });
        const formatted = formatPlanReport(report, verbosityRaw);
        return { content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_verify',
    description:
      'Diff-first verification orchestrator: inspects git diff (base..candidate), runs relevant engines (septum, strata, openapi, command checks, junit, integrity), correlates cross-engine drift (clones, FE-BE contract drift, untouched consumers), emits ui_plan routes for spector, and stores atomic evidence under .verity/runs/.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace_path: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        base: { type: 'string', description: 'Git base ref/SHA (defaults to HEAD).' },
        candidate: { type: 'string', description: "Git candidate ref/SHA, 'working-tree', or 'staged' (defaults to working-tree)." },
        engines: {
          type: 'array',
          items: { type: 'string', enum: [...VALID_ENGINE_IDS] },
          description: 'Optional subset of engines to run: septum, strata, openapi, spector, checks, junit, integrity.',
        },
        only_failed: {
          type: 'boolean',
          description: 'Re-run only layers that failed, returned UNKNOWN, or had blocking warnings in the latest run for the same base SHA and candidate (falls back to full verification if none match).',
        },
        carry_forward_passed: {
          type: 'boolean',
          description: 'When used with only_failed, carry forward previously PASS layers marked with carried_forward_from_run:<run_id> instead of reporting them as SKIPPED.',
        },
        tier: {
          type: 'string',
          enum: ['fast', 'full'],
          description: "Execution tier: 'full' (default, all matching checks) or 'fast' (static adapters + fast checks like typecheck/lint/unit).",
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
        assertAllowedKeys(obj, new Set(['workspace_path', 'base', 'candidate', 'engines', 'only_failed', 'carry_forward_passed', 'tier', 'verbosity']), 'verity_verify');
        const verbosityRaw = optionalString(obj, 'verbosity') ?? 'compact';
        if (verbosityRaw !== 'summary' && verbosityRaw !== 'compact' && verbosityRaw !== 'full') {
          throw new AdapterInputError("Argument 'verbosity' must be 'summary', 'compact', or 'full'.");
        }
        const tierRaw = optionalString(obj, 'tier');
        if (tierRaw !== undefined && tierRaw !== 'fast' && tierRaw !== 'full') {
          throw new AdapterInputError("Argument 'tier' must be 'fast' or 'full'.");
        }
        const enginesRaw = optionalStringArray(obj, 'engines');
        if (enginesRaw) {
          const invalidEngines = enginesRaw.filter((e) => !VALID_ENGINE_SET.has(e));
          if (invalidEngines.length > 0) {
            throw new AdapterInputError(
              `Unknown engine(s): ${invalidEngines.join(', ')}. Valid engines: ${VALID_ENGINE_IDS.join(', ')}.`,
            );
          }
        }
        const onlyFailedRaw = obj.only_failed;
        if (onlyFailedRaw !== undefined && typeof onlyFailedRaw !== 'boolean') {
          throw new AdapterInputError("Argument 'only_failed' must be a boolean.");
        }
        const carryForwardRaw = obj.carry_forward_passed;
        if (carryForwardRaw !== undefined && typeof carryForwardRaw !== 'boolean') {
          throw new AdapterInputError("Argument 'carry_forward_passed' must be a boolean.");
        }
        const result = await runDiffVerification({
          rootDir: optionalString(obj, 'workspace_path'),
          base: optionalString(obj, 'base'),
          candidate: optionalString(obj, 'candidate'),
          engines: enginesRaw as EngineId[] | undefined,
          onlyFailed: onlyFailedRaw,
          carryForwardPassed: carryForwardRaw,
          tier: tierRaw,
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
      'Attach live Spector UI verification evidence or a structured waiver to an existing run_id. Strictly enforces diff_fingerprint match against the current workspace diff and re-evaluates the stacked gate.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['run_id'],
      properties: {
        workspace_path: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        run_id: { type: 'string', description: 'Existing run UUID from verity_verify.' },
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
        assertAllowedKeys(obj, new Set(['workspace_path', 'run_id', 'spector', 'waiver']), 'verity_record_evidence');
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
          rootDir: optionalString(obj, 'workspace_path'),
          runId: requiredString(obj, 'run_id'),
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
      'Render a human-first 60-second verification dossier (Markdown, PR Markdown, or JSON) from the latest or specified verification run, including stacked layer verdicts, cross-engine drift, clone warnings, and live UI status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace_path: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        run_id: { type: 'string', description: 'Optional specific run UUID (defaults to latest run).' },
        format: { type: 'string', enum: ['markdown', 'pr-markdown', 'json'], description: "Output format: 'markdown' (default), 'pr-markdown', or 'json'." },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['workspace_path', 'run_id', 'format']), 'verity_dossier');
        const format = optionalString(obj, 'format') ?? 'markdown';
        if (format !== 'markdown' && format !== 'pr-markdown' && format !== 'json') {
          throw new AdapterInputError("Argument 'format' must be 'markdown', 'pr-markdown', or 'json'.");
        }
        const result = await getRunDossier({
          rootDir: optionalString(obj, 'workspace_path'),
          runId: optionalString(obj, 'run_id'),
        });
        const text = format === 'json'
          ? JSON.stringify(result, null, 2)
          : format === 'pr-markdown'
            ? renderPrDossierMarkdown(result.run, { currentDiffFingerprint: result.current_diff_fingerprint })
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
