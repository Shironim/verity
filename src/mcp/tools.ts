import { existsSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { checkFeatureContractWithAudit, type ContractIssue } from '../core/contracts';
import { discoverWorkspaceTests, stripDiscoverySourceSlices } from '../core/discovery';
import { evaluateContractGate, runVerification, runBatchVerification } from '../core/verification';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';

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

function requiredString(args: unknown, key: string): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new AdapterInputError('Tool arguments must be an object.');
  const value = (args as Record<string, unknown>)[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new AdapterInputError(`Argument '${key}' must be a non-empty string.`);
  return value;
}

function optionalString(args: unknown, key: string, fallback: string): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new AdapterInputError('Tool arguments must be an object.');
  const value = (args as Record<string, unknown>)[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) throw new AdapterInputError(`Argument '${key}' must be a non-empty string.`);
  return value;
}

function toolError(error: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(toAdapterErrorReport(error)) }] };
}

function inferCheckRoot(contractFilePath: string): string {
  let cursor = dirname(resolve(contractFilePath));
  while (true) {
    if (existsSync(resolve(cursor, '.verity')) || existsSync(resolve(cursor, 'package.json')) || existsSync(resolve(cursor, '.git'))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return process.cwd();
}

function buildActionRequired(
  completenessIssues: ContractIssue[],
  warnings: ContractIssue[] | undefined,
  gate: Awaited<ReturnType<typeof evaluateContractGate>>,
): Array<{ code: string; message: string }> {
  const actions: Array<{ code: string; message: string }> = [];
  if (completenessIssues.length > 0) {
    actions.push({
      code: 'RESOLVE_CONTRACT_GAPS',
      message: 'Fix structural completeness issues or record unresolved behavior in open_questions.',
    });
  }
  if (warnings?.some((w) => w.code === 'WEAK_TEST_ORACLE_SUSPECTED')) {
    actions.push({
      code: 'STRENGTHEN_WEAK_TESTS',
      message: 'Replace zero-assertion or skipped tests mapped to scenarios with objective assertions before verifying.',
    });
  }
  const normativeChanged = gate.document_diffs?.some((diff) => diff.requires_reverification) ?? false;
  if (gate.evidence_freshness === 'STALE' && (!normativeChanged || (gate.changed_transitive_files?.length ?? 0) > 0)) {
    actions.push({
      code: 'VERIFY_SEMANTIC_SYNC',
      message: 'Implementation or dependency files changed since last verification. Verify that .md requirements, invariants, and scenarios still match code behavior before re-running verity_verify.',
    });
  }
  return actions;
}

export const VERITY_TOOLS: McpToolDefinition[] = [
  {
    name: 'verity_discover',
    description:
      'Start here before changing feature behavior or auditing tests: inventories contracts, test candidates, AST assertion/mock quality signals, freshness, and document_diffs. Supports optional featureId or contractPath filter to minimize context size. Read-only; does not execute tests.',
    inputSchema: {
      type: 'object',
      properties: {
        rootDir: { type: 'string', description: 'Project root; defaults to the current working directory.' },
        featureId: { type: 'string', description: 'Optional feature_id to filter review_context.features.' },
        contractPath: { type: 'string', description: 'Optional workspace-relative or absolute contract path to filter review_context.features.' },
        summary: { type: 'boolean', description: 'Omit inline source_slice payloads to reduce output size.' },
      },
    },
    handler: async (args) => {
      try {
        const rootDir = optionalString(args, 'rootDir', process.cwd());
        const rawArgs = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
        const featureId = rawArgs.featureId !== undefined ? requiredString(rawArgs, 'featureId') : undefined;
        const contractPath = rawArgs.contractPath !== undefined ? requiredString(rawArgs, 'contractPath') : undefined;
        const rawReport = await discoverWorkspaceTests(rootDir);
        const report = rawArgs.summary === true ? stripDiscoverySourceSlices(rawReport) : rawReport;
        if (featureId || contractPath) {
          const normalizedTarget = contractPath
            ? relative(resolve(rootDir), resolve(rootDir, contractPath)).split(sep).join('/')
            : undefined;
          report.review_context.features = report.review_context.features.filter((feature) =>
            (!featureId || feature.business_context.feature_id === featureId)
            && (!normalizedTarget || feature.contract_path === normalizedTarget),
          );
        }
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_check',
    description:
      'Read-only contract validation and readiness gate (ALLOW/BLOCK): validates Markdown/YAML structure, relationship completeness, static weak-test warnings (WEAK_TEST_ORACLE_SUSPECTED), normative vs prose document_diffs, contract approval, and evidence freshness (CURRENT vs STALE including transitive dependencies). Does not run tests.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one feature contract Markdown file.' },
        rootDir: { type: 'string', description: 'Optional project root; defaults to inferred contract workspace root.' },
      },
      required: ['filePath'],
    },
    handler: async (args) => {
      try {
        const filePath = requiredString(args, 'filePath');
        const rawArgs = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
        const hasRoot = rawArgs.rootDir !== undefined;
        const explicitRoot = hasRoot ? optionalString(args, 'rootDir', '') : undefined;
        const audit = await checkFeatureContractWithAudit(filePath, explicitRoot);
        const gateRoot = explicitRoot ?? inferCheckRoot(audit.file_path);
        const gate = await evaluateContractGate(audit.file_path, gateRoot);
        const actionRequired = buildActionRequired(audit.completeness.issues, audit.warnings, gate);
        const combined = {
          file_path: audit.file_path,
          ...gate,
          completeness: audit.completeness,
          ...(audit.warnings?.length ? { warnings: audit.warnings } : {}),
          ...(actionRequired.length ? { action_required: actionRequired } : {}),
        };
        return { content: [{ type: 'text', text: JSON.stringify(combined, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_verify',
    description:
      'Execute configured command checks and business tests, reconcile required test IDs with fresh JUnit XML, and store atomic check/business evidence under .verity/runs and .verity/verity.db. Set all=true to verify all active contracts in one shared pass.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one feature contract Markdown file (omit when all=true).' },
        all: { type: 'boolean', description: 'Verify all active contracts in one shared runner/checks pass.' },
        rootDir: { type: 'string', description: 'Project root; defaults to the current working directory.' },
      },
    },
    handler: async (args) => {
      try {
        const rawArgs = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
        const rootDir = optionalString(args, 'rootDir', process.cwd());
        const all = rawArgs.all === true;
        if (all && rawArgs.filePath !== undefined) {
          throw new AdapterInputError('Provide either filePath or all=true, not both.');
        }
        const result = all
          ? await runBatchVerification(rootDir)
          : await runVerification(requiredString(args, 'filePath'), rootDir);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
];

export function findTool(name: string): McpToolDefinition | undefined {
  return VERITY_TOOLS.find((tool) => tool.name === name);
}
