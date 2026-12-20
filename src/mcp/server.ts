import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { VERITY_TOOLS, findTool } from './tools';
import { getVerityPrompt, listVerityPrompts } from './prompts';
import packageMetadata from '../../package.json';
import { closePooledMcpSessions } from '../core/adapters/mcp-stdio-client';
import { closeInProcessBridges } from '../core/adapters/in-process-bridge';
import { VerityTelemetry } from '../core/telemetry/telemetry';

export const VERITY_INSTRUCTIONS = `Verity MCP Server — Diff-First Verification Orchestrator & Evidence Ledger
- Use 'verity_plan' before editing to check matched invariants (.verity/invariants.yml), clone/duplicate risks, and blast-radius consumers.
- Use 'verity_verify' after editing (candidate: 'working-tree', 'staged', or commit ref; pass verbosity: 'summary' on large diffs or atomic-commit batches) to verify git diff across active engines (septum, strata, openapi, checks, junit, integrity), correlate cross-engine drift, and generate an atomic run under .verity/runs/.
- Fail-closed discipline: never treat verification='UNKNOWN' or 'UNVERIFIED' as ALLOW; inspect gate.unwaived_blocking and gate.limitations. MCP gate status ALLOW/BLOCK is advisory, whereas installed git pre-commit and Stop/verify-gate hooks enforce blocking until verified (and auto-scope to staged changes on staged git commit commands).
- When 'verity_verify' returns 'ui_plan' routes, run Spector MCP checks on those routes and record the result (or a justified waiver, or rule-based auto_waivers in .verity/invariants.yml) via 'verity_record_evidence', strictly bound to the current diff_fingerprint.
- Use 'verity_dossier' to render a concise 60-second review summary for human approval or PR handoff.`;

export function createMcpServer(): Server {
  const server = new Server(
    {
      name: 'verity-mcp',
      version: packageMetadata.version,
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
      },
      instructions: VERITY_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListPromptsRequestSchema, () => {
    return listVerityPrompts();
  });

  server.setRequestHandler(GetPromptRequestSchema, (request) => {
    try {
      return getVerityPrompt(request.params.name, request.params.arguments);
    } catch (error) {
      throw new McpError(
        ErrorCode.InvalidParams,
        error instanceof Error ? error.message : String(error),
      );
    }
  });

  server.setRequestHandler(ListToolsRequestSchema, () => {
    return {
      tools: VERITY_TOOLS.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const traceId = randomUUID();
    return VerityTelemetry.withTrace(traceId, async (): Promise<CallToolResult> => {
    const startedMs = performance.now();
    const { name, arguments: args = {} } = request.params;
    const argsRecord = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    const workspaceRoot =
      typeof argsRecord.workspace_path === 'string' && argsRecord.workspace_path.trim()
        ? argsRecord.workspace_path.trim()
        : process.cwd();
    const tool = findTool(name);

    if (!tool) {
      const unknownResult: CallToolResult = {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown tool name: '${name}'. Available tools: ${VERITY_TOOLS.map((t) => t.name).join(', ')}.`,
          },
        ],
      };
      VerityTelemetry.recordToolResponse(
        {
          tool: name,
          durationMs: Math.round(performance.now() - startedMs),
          workspaceRoot,
          errorCode: 'UNKNOWN_TOOL',
        },
        unknownResult
      );
      return unknownResult;
    }

    try {
      const result = await tool.handler(args);
      VerityTelemetry.recordToolResponse(
        {
          tool: name,
          durationMs: Math.round(performance.now() - startedMs),
          workspaceRoot,
        },
        result
      );
      return result;
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errResult: CallToolResult = {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Tool error (${name}): ${errorMessage}`,
          },
        ],
      };
      VerityTelemetry.recordToolResponse(
        {
          tool: name,
          durationMs: Math.round(performance.now() - startedMs),
          workspaceRoot,
          errorCode: 'INTERNAL_ERROR',
          errorMessage,
        },
        errResult
      );
      return errResult;
    }
    });
  });

  server.onclose = () => {
    void closePooledMcpSessions();
    void closeInProcessBridges();
  };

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
