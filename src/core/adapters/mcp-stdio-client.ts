import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnBoundedProcess } from '../verification/process';
import type { AdapterRuntime, CommandInvocationResult, McpSession, McpToolCallResult } from './types';
import { resolveWorkspaceBinary } from './types';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const DEFAULT_POOL_IDLE_TTL_MS = 5 * 60_000;
const MAX_POOLED_SESSIONS = 12;

export interface AdapterRuntimeOptions {
  poolSessions?: boolean;
  sessionIdleTtlMs?: number;
}

interface PooledSessionEntry {
  key: string;
  client: Client;
  transport: StdioClientTransport;
  session: McpSession;
  tail: Promise<unknown>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

const pooledSessions = new Map<string, PooledSessionEntry>();

function isTransportBrokenError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /not connected|transport closed|connection closed|epipe|broken pipe|eof|stdio/i.test(msg);
}

async function evictPooledSession(key: string): Promise<void> {
  const entry = pooledSessions.get(key);
  if (!entry) return;
  pooledSessions.delete(key);
  entry.closed = true;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  await entry.client.close().catch(() => {});
  await entry.transport.close().catch(() => {});
}

export async function closePooledMcpSessions(): Promise<void> {
  const keys = [...pooledSessions.keys()];
  await Promise.all(keys.map((k) => evictPooledSession(k)));
}

export function getPooledMcpSessionCount(): number {
  return pooledSessions.size;
}

function makeMcpSession(client: Client): McpSession {
  return {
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
}

async function openFreshMcpSession(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ client: Client; transport: StdioClientTransport; session: McpSession }> {
  const client = new Client({ name: 'verity-orchestrator', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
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
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await Promise.race([client.connect(transport), deadlinePromise]);
    return { client, transport, session: makeMcpSession(client) };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw error;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function createDefaultAdapterRuntime(runtimeOptions: AdapterRuntimeOptions = {}): AdapterRuntime {
  const poolEnabled = Boolean(runtimeOptions.poolSessions);
  const idleTtlMs = runtimeOptions.sessionIdleTtlMs ?? DEFAULT_POOL_IDLE_TTL_MS;

  return {
    supportsInProcess: true,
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

      if (!poolEnabled) {
        const opened = await openFreshMcpSession(command, args, options.cwd, timeoutMs, options.signal);
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error(`MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        });
        const onAbort = () => {
          opened.transport.close().catch(() => {});
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          return await Promise.race([fn(opened.session), deadlinePromise]);
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          options.signal?.removeEventListener('abort', onAbort);
          await opened.client.close().catch(() => {});
          await opened.transport.close().catch(() => {});
        }
      }

      const key = `${command}\0${args.join('\0')}\0${options.cwd}`;
      const runOnEntry = async (entry: PooledSessionEntry): Promise<T> => {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        // Refresh LRU order
        pooledSessions.delete(key);
        pooledSessions.set(key, entry);

        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error(`MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        });
        try {
          return await Promise.race([fn(entry.session), deadlinePromise]);
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (!entry.closed) {
            entry.idleTimer = setTimeout(() => {
              void evictPooledSession(key);
            }, idleTtlMs);
            entry.idleTimer.unref();
          }
        }
      };

      let entry = pooledSessions.get(key);
      let isReused = Boolean(entry && !entry.closed);
      if (!entry || entry.closed) {
        while (pooledSessions.size >= MAX_POOLED_SESSIONS) {
          const oldestKey = pooledSessions.keys().next().value;
          if (!oldestKey) break;
          await evictPooledSession(oldestKey);
        }
        const opened = await openFreshMcpSession(command, args, options.cwd, timeoutMs, options.signal);
        entry = {
          key,
          client: opened.client,
          transport: opened.transport,
          session: opened.session,
          tail: Promise.resolve(),
          closed: false,
        };
        pooledSessions.set(key, entry);
        isReused = false;
      }

      const runQueued = (targetEntry: PooledSessionEntry): Promise<T> => {
        const next = targetEntry.tail.then(() => runOnEntry(targetEntry));
        targetEntry.tail = next.catch(() => {});
        return next;
      };

      try {
        return await runQueued(entry);
      } catch (err) {
        if (isReused && isTransportBrokenError(err)) {
          await evictPooledSession(key);
          const reopened = await openFreshMcpSession(command, args, options.cwd, timeoutMs, options.signal);
          const freshEntry: PooledSessionEntry = {
            key,
            client: reopened.client,
            transport: reopened.transport,
            session: reopened.session,
            tail: Promise.resolve(),
            closed: false,
          };
          pooledSessions.set(key, freshEntry);
          return await runQueued(freshEntry);
        }
        throw err;
      }
    },
  };
}
