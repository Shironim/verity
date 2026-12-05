import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnBoundedProcess } from '../verification/process';
import type { AdapterRuntime, CommandInvocationResult, McpSession, McpToolCallResult } from './types';
import { resolveWorkspaceBinary } from './types';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

export function createDefaultAdapterRuntime(): AdapterRuntime {
  return {
    resolveBinary: resolveWorkspaceBinary,

    async runCommand(command, args, options): Promise<CommandInvocationResult> {
      const result = await spawnBoundedProcess({
        command: [command, ...args],
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        killGraceMs: 3_000,
        maxOutputBytes: MAX_CAPTURE_BYTES,
        signal: options.signal,
        redactSecrets: true,
      });
      return {
        exit_code: result.exit_code,
        stdout: result.stdout,
        stderr: result.stderr,
        timed_out: result.termination_reason === 'timeout',
      };
    },

    async withMcpSession<T>(
      command: string,
      args: string[],
      options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
      fn: (session: McpSession) => Promise<T>,
    ): Promise<T> {
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const client = new Client({ name: 'verity-orchestrator', version: '1.0.0' });
      const transport = new StdioClientTransport({
        command,
        args,
        cwd: options.cwd,
        stderr: 'pipe',
      });

      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const deadlinePromise = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          reject(new Error(`MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      });

      const onAbort = () => {
        transport.close().catch(() => {});
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const sessionWork = (async () => {
          await client.connect(transport);
          const session: McpSession = {
            async callTool(name: string, toolArgs: Record<string, unknown>): Promise<McpToolCallResult> {
              const res = await client.callTool({ name, arguments: toolArgs });
              const blocks = Array.isArray(res.content) ? res.content : [];
              const text = blocks
                .filter((b): b is { type: 'text'; text: string } => Boolean(b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string'))
                .map((b) => b.text)
                .join('\n');
              return { isError: Boolean(res.isError), text };
            },
          };
          return await fn(session);
        })();
        return await Promise.race([sessionWork, deadlinePromise]);
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        options.signal?.removeEventListener('abort', onAbort);
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
      }
    },
  };
}
