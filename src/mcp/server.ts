import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { VERITY_TOOLS, findTool } from './tools';
import packageMetadata from '../../package.json';

export const VERITY_INSTRUCTIONS = `Verity MCP Server — Cross-Language Verification Engine
- Use 'verity_source_inspect' to inspect one project source file and read parser support limits and diagnostics with its symbols and call relations.
- Use 'verity_contract_check' to validate one feature contract and inspect missing requirement, invariant, scenario, or verifier relationships. This does not execute tests or approve the contract.
- Use 'verity_verify' to execute configured command checks and the business runner, reconcile required JUnit test IDs, and write fresh evidence to .verity/runs.
- Use 'verity_discover' once to inventory project context and tests with oracle-review signals; discovery does not prove relevance or execution.
- Use 'verity_gate_evaluate' to evaluate current contract obligations against the latest evidence whose scoped inputs still match.
- Use 'verity_init' to create feature/domain templates, agent instructions, and the feature-contract skill by default.
Contract completeness and source inspection do not establish business approval or runtime correctness.`;

export function createMcpServer(): Server {
  const server = new Server(
    {
      name: 'verity-mcp',
      version: packageMetadata.version,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: VERITY_INSTRUCTIONS,
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: VERITY_TOOLS.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<any> => {
    const { name, arguments: args = {} } = request.params;
    const tool = findTool(name);

    if (!tool) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown tool name: '${name}'. Available tools: ${VERITY_TOOLS.map((t) => t.name).join(', ')}.`,
          },
        ],
      };
    }

    try {
      return await tool.handler(args);
    } catch (err: any) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Tool error (${name}): ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  });

  return server;
}

export async function runServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  runServer().catch((err) => {
    console.error('Fatal MCP Server error:', err);
    process.exit(1);
  });
}
