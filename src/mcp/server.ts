import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { VERITY_TOOLS, findTool } from './tools';
import packageMetadata from '../../package.json';

export const VERITY_INSTRUCTIONS = `Verity MCP Server — Cross-Language Verification Engine
- Use 'verity_discover' before changing feature behavior or auditing tests to inventory contracts, test candidates, AST assertion/mock signals, and freshness (supports optional featureId/contractPath filter).
- Use 'verity_check' to validate one feature contract and evaluate its read-only readiness gate (completeness, weak-test warnings, document_diffs, approval, and CURRENT/STALE freshness) without running tests.
- Use 'verity_verify' to execute configured command checks and the business runner, reconcile required JUnit test IDs, and write fresh evidence to .verity/runs.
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

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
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
    } catch (err: unknown) {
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
