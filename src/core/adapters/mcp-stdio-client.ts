import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { AdapterRuntime, CommandInvocationResult, McpSession, McpToolCallResult } from './types';
import { resolveWorkspaceBinary } from './types';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

async function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        const kept = next.value.subarray(0, remaining);
        chunks.push(kept);
        total += kept.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export function createDefaultAdapterRuntime(): AdapterRuntime {
  return {
    resolveBinary: resolveWorkspaceBinary,

    async runCommand(command, args, options): Promise<CommandInvocationResult> {
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const controller = new AbortController();
      let timedOut = false;

      const onAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) controller.abort();

      const child = Bun.spawn({
        cmd: [command, ...args],
        cwd: options.cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        signal: controller.signal,
        killSignal: 'SIGTERM',
      });

      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        forceKillTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process may already have exited.
          }
        }, 3_000);
      }, timeoutMs);

      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          readStreamBounded(child.stdout, MAX_CAPTURE_BYTES),
          readStreamBounded(child.stderr, MAX_CAPTURE_BYTES),
        ]);
        return { exit_code: exitCode, stdout, stderr, timed_out: timedOut };
      } finally {
        clearTimeout(timeoutTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        options.signal?.removeEventListener('abort', onAbort);
      }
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
