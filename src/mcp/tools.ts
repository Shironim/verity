import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';
import { renderDossierMarkdown } from '../core/dossier';
import {
  getRunDossier,
  planVerification,
  recordRunEvidence,
  runDiffVerification,
} from '../core/verification';
import type { SpectorEvidenceInput } from '../core/adapters/spector';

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
      'Diff-first verification orchestrator: inspects git diff (base..candidate), runs relevant engines (septum, strata, openapi, command checks, junit), correlates cross-engine drift (clones, FE-BE contract drift, untouched consumers), emits ui_verification_plan for spector, and stores atomic evidence under .verity/runs/.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootDir: { type: 'string', description: 'Workspace root directory (defaults to cwd).' },
        base: { type: 'string', description: 'Git base ref/SHA (defaults to HEAD).' },
        candidate: { type: 'string', description: "Git candidate ref/SHA or 'working-tree' (defaults to working-tree)." },
        engines: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of engines to run: septum, strata, openapi, spector, checks, junit.',
        },
      },
    },
    handler: async (args) => {
      try {
        const obj = asObject(args);
        assertAllowedKeys(obj, new Set(['rootDir', 'base', 'candidate', 'engines']), 'verity_verify');
        const result = await runDiffVerification({
          rootDir: optionalString(obj, 'rootDir'),
          base: optionalString(obj, 'base'),
          candidate: optionalString(obj, 'candidate'),
          engines: optionalStringArray(obj, 'engines'),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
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
          description: 'Normalized Spector UI verification evidence for an affected route.',
        },
        waiver: {
          type: 'object',
          additionalProperties: false,
          required: ['finding_id', 'reason', 'reviewer'],
          properties: {
            finding_id: { type: 'string' },
            reason: { type: 'string' },
            reviewer: { type: 'string' },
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
        return { content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] };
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
