import { resolve } from 'node:path';
import { checkFeatureContractFile, scaffoldFeatureContract } from '../core/contracts';
import { discoverWorkspaceTests } from '../core/discovery';
import { initializeWorkspace, SUPPORTED_AGENTS, type AgentTarget } from '../core/init';
import { runVerification } from '../core/verification';
import { evaluateContractGate } from '../core/verification';
import { inspectWorkspaceSource } from '../core/parser/tree-sitter';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, any>;
    required?: string[];
    additionalProperties?: boolean;
  };
  handler: (args: any) => Promise<{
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

export const VERITY_TOOLS: McpToolDefinition[] = [
  {
    name: 'verity_source_inspect',
    description:
      'Parse one in-project source file with the available Tree-sitter grammar and return extracted declarations, same-file call relations, support status, and diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one source file inside the project root.' },
      },
      required: ['filePath'],
    },
    handler: async (args) => {
      try {
        const result = await inspectWorkspaceSource(requiredString(args, 'filePath'));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_verify',
    description:
      'Run configured command checks and business tests, reconcile required test IDs with fresh JUnit XML, and store separate check/business evidence under .verity/runs.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one feature contract Markdown file.' },
          rootDir: { type: 'string', description: 'Project root; defaults to the current working directory.' },
      },
      required: ['filePath'],
    },
    handler: async (args) => {
      try {
        const result = await runVerification(requiredString(args, 'filePath'), optionalString(args, 'rootDir', process.cwd()));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_contract_check',
    description:
      'Validate a feature contract Markdown file and report missing requirement, invariant, scenario, or verifier relationships. Does not execute verifiers or approve the contract.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one feature contract Markdown file.' },
      },
      required: ['filePath'],
    },
    handler: async (args) => {
      try {
        const result = checkFeatureContractFile(requiredString(args, 'filePath'));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_init',
    description: 'Create feature/domain templates, agent instructions, and the feature-contract skill by default. Existing files are preserved.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target project root; defaults to the current directory.' },
        agent: { type: 'string', enum: [...SUPPORTED_AGENTS], description: 'Agent target; defaults to agents. Installs instructions and the skill without changing client MCP configuration.' },
      },
    },
    handler: async (args) => {
      try {
        const rootDir = resolve(optionalString(args, 'cwd', process.cwd()));
        if (Object.keys(args as object).some((key) => !['cwd', 'agent'].includes(key))) throw new AdapterInputError('Unknown init options; supported arguments are cwd and agent.');
        const result = await initializeWorkspace({
          cwd: rootDir,
          agent: optionalString(args, 'agent', 'agents') as AgentTarget,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, rootDir, result }, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_discover',
    description: 'Inventory project context and tests, including scoped lifecycle/helper source and review_context connecting known business contracts, structural gaps and unreviewed test candidates. Use with the feature-contract skill to assess assertions and close gaps. Read-only; does not execute tests or prove semantic coverage.',
    inputSchema: { type: 'object', properties: { rootDir: { type: 'string', description: 'Project root; defaults to the current working directory.' } } },
    handler: async (args) => {
      try {
        const rootDir = optionalString(args, 'rootDir', process.cwd());
        return { content: [{ type: 'text', text: JSON.stringify(await discoverWorkspaceTests(rootDir), null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_gate_evaluate',
    description: 'Evaluate a catalog-owned feature contract against its current obligations and latest evidence whose scoped inputs still match.',
    inputSchema: { type: 'object', properties: { filePath: { type: 'string', description: 'Path to one feature contract Markdown file.' }, rootDir: { type: 'string', description: 'Project root; defaults to the current working directory.' } }, required: ['filePath'] },
    handler: async (args) => {
      try {
        const result = await evaluateContractGate(requiredString(args, 'filePath'), optionalString(args, 'rootDir', process.cwd()));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
  {
    name: 'verity_scaffold_contract',
    description:
      'Generate a standard feature contract skeleton with minimal YAML frontmatter and standard business sections (requirements table, invariants, acceptance scenarios) for AI agents.',
    inputSchema: {
      type: 'object',
      properties: {
        featureId: { type: 'string', description: 'Unique feature identifier (e.g. "discovery.workspace-inventory").' },
        domain: { type: 'string', description: 'Owning domain ID (e.g. "discovery").' },
        owner: { type: 'string', description: 'Feature owner or team identifier; defaults to "team".' },
        title: { type: 'string', description: 'Feature title; defaults to featureId.' },
        keyFiles: { type: 'array', items: { type: 'string' }, description: 'Relative paths to implementation source files.' },
        testFiles: { type: 'array', items: { type: 'string' }, description: 'Relative paths to relevant test files.' },
      },
      required: ['featureId', 'domain'],
    },
    handler: async (args) => {
      try {
        const featureId = requiredString(args, 'featureId');
        const domain = requiredString(args, 'domain');
        const owner = optionalString(args, 'owner', 'team');
        const title = optionalString(args, 'title', featureId);
        const rawArgs = args as Record<string, unknown>;
        const keyFiles = Array.isArray(rawArgs.keyFiles) ? rawArgs.keyFiles.filter((f): f is string => typeof f === 'string') : [];
        const testFiles = Array.isArray(rawArgs.testFiles) ? rawArgs.testFiles.filter((f): f is string => typeof f === 'string') : [];
        const skeleton = scaffoldFeatureContract({ featureId, domain, owner, title, keyFiles, testFiles });
        return { content: [{ type: 'text', text: skeleton }] };
      } catch (error) {
        return toolError(error);
      }
    },
  },
];

export function findTool(name: string): McpToolDefinition | undefined {
  return VERITY_TOOLS.find((tool) => tool.name === name);
}
