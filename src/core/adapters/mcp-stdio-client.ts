import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnBoundedProcess } from '../foundation/process';
import { createAbortError, raceWithAbort, throwIfAborted } from './abort-utils';
import {
  closeAllPooledEntries,
  evictOldestIdleEntries,
  evictPooledEntry,
  makeMcpSession,
  runQueuedOnPooledEntry,
  type PooledEntryBase,
} from './session-pool';
import type { AdapterRuntime, CommandInvocationResult, McpSession } from './types';
import { resolveWorkspaceBinary } from './types';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const DEFAULT_POOL_IDLE_TTL_MS = 5 * 60_000;
const MAX_POOLED_SESSIONS = 12;

export interface AdapterRuntimeOptions {
  poolSessions?: boolean;
  sessionIdleTtlMs?: number;
}

interface PooledSessionEntry extends PooledEntryBase {
  client: Client;
  transport: StdioClientTransport;
}

const pooledSessions = new Map<string, PooledSessionEntry>();
const inflightStdioInits = new Map<string, Promise<PooledSessionEntry>>();

function isTransportBrokenError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /not connected|transport closed|connection closed|epipe|broken pipe|eof|stdio/i.test(msg);
}

async function closePooledResources(entry: PooledSessionEntry): Promise<void> {
  await entry.client.close().catch(() => {});
  await entry.transport.close().catch(() => {});
}

async function evictPooledSession(key: string, expectedEntry?: PooledSessionEntry): Promise<void> {
  await evictPooledEntry(pooledSessions, key, closePooledResources, expectedEntry);
}

export async function closePooledMcpSessions(): Promise<void> {
  await closeAllPooledEntries(pooledSessions, inflightStdioInits, closePooledResources);
}

export function getPooledMcpSessionCount(): number {
  return pooledSessions.size;
}

async function openFreshMcpSession(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ client: Client; transport: StdioClientTransport; session: McpSession }> {
  throwIfAborted(signal);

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

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    if (!signal) return;
    onAbort = () => {
      transport.close().catch(() => {});
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    await Promise.race(
      signal ? [client.connect(transport), deadlinePromise, abortPromise] : [client.connect(transport), deadlinePromise],
    );
    return { client, transport, session: makeMcpSession(client) };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw error;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

async function getOrCreatePooledEntry(
  key: string,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ entry: PooledSessionEntry; isReused: boolean }> {
  throwIfAborted(signal);

  const existing = pooledSessions.get(key);
  if (existing && !existing.closed) {
    return { entry: existing, isReused: true };
  }

  const inflight = inflightStdioInits.get(key);
  if (inflight) {
    const entry = await raceWithAbort(inflight, signal);
    if (!entry.closed) {
      return { entry, isReused: true };
    }
    return await getOrCreatePooledEntry(key, command, args, cwd, timeoutMs, signal);
  }

  let initPromise!: Promise<PooledSessionEntry>;
  initPromise = (async () => {
    await Promise.resolve();
    try {
      await evictOldestIdleEntries(pooledSessions, MAX_POOLED_SESSIONS, closePooledResources);

      const opened = await openFreshMcpSession(command, args, cwd, timeoutMs);

      await evictOldestIdleEntries(pooledSessions, MAX_POOLED_SESSIONS, closePooledResources);

      const created: PooledSessionEntry = {
        key,
        client: opened.client,
        transport: opened.transport,
        session: opened.session,
        tail: Promise.resolve(),
        closed: false,
      };
      const displaced = pooledSessions.get(key);
      if (displaced && displaced !== created) {
        await evictPooledSession(key, displaced);
      }
      pooledSessions.set(key, created);
      return created;
    } finally {
      if (inflightStdioInits.get(key) === initPromise) {
        inflightStdioInits.delete(key);
      }
    }
  })();

  inflightStdioInits.set(key, initPromise);
  initPromise.catch(() => {});
  const entry = await raceWithAbort(initPromise, signal);
  return { entry, isReused: false };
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
        throwIfAborted(options.signal);
        const opened = await openFreshMcpSession(command, args, options.cwd, timeoutMs, options.signal);
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error(`MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        });
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          if (!options.signal) return;
          onAbort = () => {
            opened.transport.close().catch(() => {});
            reject(createAbortError(options.signal));
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          return await Promise.race(
            options.signal
              ? [fn(opened.session), deadlinePromise, abortPromise]
              : [fn(opened.session), deadlinePromise],
          );
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (onAbort) options.signal?.removeEventListener('abort', onAbort);
          await opened.client.close().catch(() => {});
          await opened.transport.close().catch(() => {});
        }
      }

      const key = `${command}\0${args.join('\0')}\0${options.cwd}`;
      const runOpts = {
        sessions: pooledSessions,
        key,
        timeoutMs,
        idleTtlMs,
        timeoutMessage: `MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`,
        signal: options.signal,
        closeResources: closePooledResources,
        isTransportBroken: isTransportBrokenError,
      };

      const initial = await getOrCreatePooledEntry(key, command, args, options.cwd, timeoutMs, options.signal);
      let currentEntry = initial.entry;
      let currentReused = initial.isReused;

      for (let attempt = 0; attempt < 3; attempt++) {
        throwIfAborted(options.signal);
        if (currentEntry.closed) {
          const fresh = await getOrCreatePooledEntry(key, command, args, options.cwd, timeoutMs, options.signal);
          currentEntry = fresh.entry;
          currentReused = fresh.isReused;
        }

        const outcome = await runQueuedOnPooledEntry(currentEntry, runOpts, fn);
        if (outcome.kind === 'closed_before_start') {
          const fresh = await getOrCreatePooledEntry(key, command, args, options.cwd, timeoutMs, options.signal);
          currentEntry = fresh.entry;
          currentReused = fresh.isReused;
          continue;
        }
        if (outcome.kind === 'transport_broken') {
          if (currentReused && !options.signal?.aborted) {
            const fresh = await getOrCreatePooledEntry(key, command, args, options.cwd, timeoutMs, options.signal);
            currentEntry = fresh.entry;
            currentReused = false;
            continue;
          }
          throw outcome.error;
        }
        if (outcome.kind === 'error') {
          throw outcome.error;
        }
        return outcome.value;
      }

      throw new Error(`MCP session '${command} ${args.join(' ')}' closed repeatedly before execution.`);
    },
  };
}
