import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createAbortError, throwIfAborted } from './abort-utils';
import type { McpSession, McpToolCallResult } from './types';

export interface PooledEntryBase {
  key: string;
  session: McpSession;
  tail: Promise<unknown>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
  closePromise?: Promise<void>;
  activeCount?: number;
}

export type PooledOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'closed_before_start' }
  | { kind: 'transport_broken'; error: unknown }
  | { kind: 'error'; error: unknown };

export function makeMcpSession(client: Client): McpSession {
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

export async function closePooledEntry<E extends PooledEntryBase>(
  entry: E,
  closeResources: (entry: E) => Promise<void>,
): Promise<void> {
  if (entry.closePromise) {
    await entry.closePromise;
    return;
  }
  entry.closed = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.closePromise = closeResources(entry);
  await entry.closePromise;
}

export async function evictPooledEntry<E extends PooledEntryBase>(
  sessions: Map<string, E>,
  key: string,
  closeResources: (entry: E) => Promise<void>,
  expectedEntry?: E,
): Promise<void> {
  const current = sessions.get(key);
  if (expectedEntry) {
    if (current === expectedEntry) {
      sessions.delete(key);
    }
    await closePooledEntry(expectedEntry, closeResources);
    return;
  }
  if (!current) return;
  sessions.delete(key);
  await closePooledEntry(current, closeResources);
}

/**
 * Evicts the oldest idle entry while `sessions.size >= maxSize`.
 * Never closes an entry that currently has active or queued calls.
 */
export async function evictOldestIdleEntries<E extends PooledEntryBase>(
  sessions: Map<string, E>,
  maxSize: number,
  closeResources: (entry: E) => Promise<void>,
): Promise<void> {
  while (sessions.size >= maxSize) {
    let victimKey: string | undefined;
    for (const [k, entry] of sessions) {
      if ((entry.activeCount ?? 0) === 0) {
        victimKey = k;
        break;
      }
    }
    if (!victimKey) break;
    await evictPooledEntry(sessions, victimKey, closeResources);
  }
}

export async function closeAllPooledEntries<E extends PooledEntryBase>(
  sessions: Map<string, E>,
  inflightInits: Map<string, Promise<E>>,
  closeResources: (entry: E) => Promise<void>,
): Promise<void> {
  while (inflightInits.size > 0 || sessions.size > 0) {
    const pendingInits = [...inflightInits.values()];
    if (pendingInits.length > 0) {
      const settled = await Promise.allSettled(pendingInits);
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          await evictPooledEntry(sessions, result.value.key, closeResources, result.value);
        }
      }
    }
    const keys = [...sessions.keys()];
    if (keys.length > 0) {
      await Promise.all(keys.map((k) => evictPooledEntry(sessions, k, closeResources)));
    }
  }
}

export interface RunQueuedOptions<E extends PooledEntryBase> {
  sessions: Map<string, E>;
  key: string;
  timeoutMs: number;
  idleTtlMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  closeResources: (entry: E) => Promise<void>;
  isTransportBroken?: (error: unknown) => boolean;
}

async function runOnPooledEntry<E extends PooledEntryBase, T>(
  target: E,
  opts: RunQueuedOptions<E>,
  fn: (session: McpSession) => Promise<T>,
): Promise<PooledOutcome<T>> {
  if (target.closed) {
    return { kind: 'closed_before_start' };
  }
  throwIfAborted(opts.signal);

  if (target.idleTimer) {
    clearTimeout(target.idleTimer);
    target.idleTimer = undefined;
  }
  if (opts.sessions.get(opts.key) === target) {
    // Refresh LRU order
    opts.sessions.delete(opts.key);
    opts.sessions.set(opts.key, target);
  }

  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(opts.timeoutMessage));
    }, opts.timeoutMs);
  });

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    if (!opts.signal) return;
    onAbort = () => {
      aborted = true;
      reject(createAbortError(opts.signal));
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const value = await Promise.race(
      opts.signal ? [fn(target.session), deadlinePromise, abortPromise] : [fn(target.session), deadlinePromise],
    );
    return { kind: 'ok', value };
  } catch (error) {
    if (timedOut || aborted) {
      await evictPooledEntry(opts.sessions, opts.key, opts.closeResources, target);
      return { kind: 'error', error };
    }
    if (opts.isTransportBroken?.(error)) {
      await evictPooledEntry(opts.sessions, opts.key, opts.closeResources, target);
      return { kind: 'transport_broken', error };
    }
    return { kind: 'error', error };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    if (!target.closed && !timedOut && !aborted) {
      target.idleTimer = setTimeout(() => {
        void evictPooledEntry(opts.sessions, opts.key, opts.closeResources, target);
      }, opts.idleTtlMs);
      target.idleTimer.unref();
    }
  }
}

export function runQueuedOnPooledEntry<E extends PooledEntryBase, T>(
  target: E,
  opts: RunQueuedOptions<E>,
  fn: (session: McpSession) => Promise<T>,
): Promise<PooledOutcome<T>> {
  if (opts.signal?.aborted) {
    return Promise.reject(createAbortError(opts.signal));
  }

  let started = false;
  let queueAborted = false;
  let onQueueAbort: (() => void) | undefined;

  const abortWhileQueued = new Promise<never>((_, reject) => {
    if (!opts.signal) return;
    onQueueAbort = () => {
      if (started) return;
      queueAborted = true;
      reject(createAbortError(opts.signal));
    };
    opts.signal.addEventListener('abort', onQueueAbort, { once: true });
  });

  target.activeCount = (target.activeCount ?? 0) + 1;
  const decrementActive = () => {
    target.activeCount = Math.max(0, (target.activeCount ?? 1) - 1);
  };

  const next = target.tail.then(async (): Promise<PooledOutcome<T>> => {
    if (onQueueAbort) {
      opts.signal?.removeEventListener('abort', onQueueAbort);
    }
    if (queueAborted || opts.signal?.aborted) {
      throw createAbortError(opts.signal);
    }
    if (target.closed) {
      return { kind: 'closed_before_start' };
    }
    started = true;
    return await runOnPooledEntry(target, opts, fn);
  });
  const tracked = next.finally(decrementActive);
  target.tail = tracked.then(
    () => {},
    () => {},
  );

  if (!opts.signal) {
    return tracked;
  }
  return Promise.race([tracked, abortWhileQueued]).finally(() => {
    if (onQueueAbort) {
      opts.signal?.removeEventListener('abort', onQueueAbort);
    }
  });
}
