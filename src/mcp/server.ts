import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { VERITY_TOOLS, findTool } from './tools';
import packageMetadata from '../../package.json';

export const VERITY_INSTRUCTIONS = `Verity MCP Server — Diff-First Verification Orchestrator & Evidence Ledger
- Use 'verity_plan' before editing to check matched invariants (.verity/invariants.yml), clone/duplicate risks, and blast-radius consumers.
- Use 'verity_verify' after editing to verify git diff across active engines (septum, strata, openapi, checks, junit), correlate cross-engine drift, and generate an atomic run under .verity/runs/.
- When 'verity_verify' returns 'ui_plan' routes, run Spector MCP checks on those routes and record the result via 'verity_record_evidence'.
- Use 'verity_dossier' to produce a concise 60-second review summary for human approval or PR handoff.
Gate status ALLOW/BLOCK is advisory and strictly bound to the current diff_fingerprint.`;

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
    },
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
