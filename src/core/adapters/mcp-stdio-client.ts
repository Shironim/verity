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
  closePromise?: Promise<void>;
}

const pooledSessions = new Map<string, PooledSessionEntry>();
const inflightStdioInits = new Map<string, Promise<PooledSessionEntry>>();

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'Aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  signal.throwIfAborted?.();
  throw createAbortError(signal);
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return await promise;

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isTransportBrokenError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /not connected|transport closed|connection closed|epipe|broken pipe|eof|stdio/i.test(msg);
}

async function closePooledEntry(entry: PooledSessionEntry): Promise<void> {
  if (entry.closePromise) {
    await entry.closePromise;
    return;
  }
  entry.closed = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.closePromise = (async () => {
    await entry.client.close().catch(() => {});
    await entry.transport.close().catch(() => {});
  })();
  await entry.closePromise;
}

async function evictPooledSession(key: string, expectedEntry?: PooledSessionEntry): Promise<void> {
  const current = pooledSessions.get(key);
  if (expectedEntry) {
    if (current === expectedEntry) {
      pooledSessions.delete(key);
    }
    await closePooledEntry(expectedEntry);
    return;
  }
  if (!current) return;
  pooledSessions.delete(key);
  await closePooledEntry(current);
}

export async function closePooledMcpSessions(): Promise<void> {
  while (inflightStdioInits.size > 0 || pooledSessions.size > 0) {
    const pendingInits = [...inflightStdioInits.values()];
    if (pendingInits.length > 0) {
      const settled = await Promise.allSettled(pendingInits);
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          await evictPooledSession(result.value.key, result.value);
        }
      }
    }
    const keys = [...pooledSessions.keys()];
    if (keys.length > 0) {
      await Promise.all(keys.map((k) => evictPooledSession(k)));
    }
  }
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
      while (pooledSessions.size >= MAX_POOLED_SESSIONS) {
        const oldestKey = pooledSessions.keys().next().value;
        if (!oldestKey) break;
        await evictPooledSession(oldestKey);
      }

      const opened = await openFreshMcpSession(command, args, cwd, timeoutMs);

      while (pooledSessions.size >= MAX_POOLED_SESSIONS) {
        const oldestKey = pooledSessions.keys().next().value;
        if (!oldestKey) break;
        await evictPooledSession(oldestKey);
      }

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

type QueueOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'closed_before_start' }
  | { kind: 'transport_broken'; error: unknown }
  | { kind: 'error'; error: unknown };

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

      const runOnEntry = async (entry: PooledSessionEntry): Promise<QueueOutcome<T>> => {
        if (entry.closed) {
          return { kind: 'closed_before_start' };
        }
        throwIfAborted(options.signal);

        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        if (pooledSessions.get(key) === entry) {
          // Refresh LRU order
          pooledSessions.delete(key);
          pooledSessions.set(key, entry);
        }

        let timedOut = false;
        let aborted = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`MCP session '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        });

        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          if (!options.signal) return;
          onAbort = () => {
            aborted = true;
            reject(createAbortError(options.signal));
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
        });

        try {
          const value = await Promise.race(
            options.signal
              ? [fn(entry.session), deadlinePromise, abortPromise]
              : [fn(entry.session), deadlinePromise],
          );
          return { kind: 'ok', value };
        } catch (err) {
          if (timedOut || aborted) {
            await evictPooledSession(key, entry);
            return { kind: 'error', error: err };
          }
          if (isTransportBrokenError(err)) {
            await evictPooledSession(key, entry);
            return { kind: 'transport_broken', error: err };
          }
          return { kind: 'error', error: err };
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (onAbort) options.signal?.removeEventListener('abort', onAbort);
          if (!entry.closed && !timedOut && !aborted) {
            entry.idleTimer = setTimeout(() => {
              void evictPooledSession(key, entry);
            }, idleTtlMs);
            entry.idleTimer.unref();
          }
        }
      };

      const runQueuedOnEntry = (targetEntry: PooledSessionEntry): Promise<QueueOutcome<T>> => {
        if (options.signal?.aborted) {
          return Promise.reject(createAbortError(options.signal));
        }

        let started = false;
        let queueAborted = false;
        let onQueueAbort: (() => void) | undefined;

        const abortWhileQueued = new Promise<never>((_, reject) => {
          if (!options.signal) return;
          onQueueAbort = () => {
            if (started) return;
            queueAborted = true;
            reject(createAbortError(options.signal));
          };
          options.signal.addEventListener('abort', onQueueAbort, { once: true });
        });

        const next = targetEntry.tail.then(async (): Promise<QueueOutcome<T>> => {
          if (onQueueAbort) {
            options.signal?.removeEventListener('abort', onQueueAbort);
          }
          if (queueAborted || options.signal?.aborted) {
            throw createAbortError(options.signal);
          }
          if (targetEntry.closed) {
            return { kind: 'closed_before_start' };
          }
          started = true;
          return await runOnEntry(targetEntry);
        });
        targetEntry.tail = next.then(
          () => {},
          () => {},
        );

        if (!options.signal) {
          return next;
        }
        return Promise.race([next, abortWhileQueued]).finally(() => {
          if (onQueueAbort) {
            options.signal?.removeEventListener('abort', onQueueAbort);
          }
        });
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

        const outcome = await runQueuedOnEntry(currentEntry);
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
