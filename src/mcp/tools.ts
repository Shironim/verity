import { resolve } from 'node:path';
import { runInitCommand } from '../cli/commands/init';
import { checkFeatureContractFile } from '../core/contracts';
import { runVerification } from '../core/verification';
import { inspectWorkspaceSource } from '../core/parser/tree-sitter';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, any>;
    required?: string[];
  };
  handler: (args: any) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
  }>;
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
        const result = await inspectWorkspaceSource(String(args.filePath));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: `Source inspection failed: ${message}` }] };
      }
    },
  },
  {
    name: 'verity_verify',
    description:
      'Run the configured project test command, reconcile required test IDs with fresh JUnit XML, and store execution evidence under .verity/runs.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to one feature contract Markdown file.' },
      },
      required: ['filePath'],
    },
    handler: async (args) => {
      try {
        const result = await runVerification(String(args.filePath));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: `Verification could not be recorded: ${message}` }] };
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
        const result = checkFeatureContractFile(String(args.filePath));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: `Invalid feature contract: ${message}` }] };
      }
    },
  },
  {
    name: 'verity_init',
    description: 'Create a feature contract template and agent instructions, with optional feature-contract skill installation. Existing contracts are preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target project root; defaults to the current directory.' },
        yes: { type: 'boolean', description: 'Include the feature-contract skill.' },
        skills: { type: 'boolean', description: 'Install the feature-contract skill.' },
      },
    },
    handler: async (args) => {
      try {
        const rootDir = resolve(args?.cwd || process.cwd());
        const result = await runInitCommand({
          cwd: rootDir,
          yes: args?.yes ?? false,
          skills: args?.skills,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, rootDir, result }, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: `Failed to initialize Verity: ${message}` }] };
      }
    },
  },
];

export function findTool(name: string): McpToolDefinition | undefined {
  return VERITY_TOOLS.find((tool) => tool.name === name);
}
