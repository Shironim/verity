import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpSession, McpToolCallResult } from './types';

type DynamicModule = Record<string, any>;

const MAX_INPROCESS_SESSIONS = 12;
const DEFAULT_INPROCESS_IDLE_MS = 5 * 60_000;
const dynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string,
) => Promise<DynamicModule>;

interface InProcessSessionEntry {
  key: string;
  client: Client;
  server: { close: () => Promise<void> };
  session: McpSession;
  tail: Promise<unknown>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
  closePromise?: Promise<void>;
}

const inProcessSessions = new Map<string, InProcessSessionEntry>();
const inflightInProcessInits = new Map<string, Promise<InProcessSessionEntry>>();
const moduleCache = new Map<string, Promise<DynamicModule | null>>();

let sharedSeptumManager: { close: () => Promise<void> } | null = null;
let sharedStrataSupervisor: { close: () => Promise<void> } | null = null;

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

function isDisabledByEnv(): boolean {
  return process.env.VERITY_DISABLE_INPROCESS === '1';
}

function getModuleCandidates(packageName: string, repoFolderName: string): string[] {
  const globalPkg = join(homedir(), '.bun', 'install', 'global', 'node_modules', packageName, 'dist', 'index.js');
  const siblingDist = resolve(import.meta.dir, '../../../../', repoFolderName, 'dist', 'index.js');
  const siblingSrc = resolve(import.meta.dir, '../../../../', repoFolderName, 'src', 'index.ts');

  const candidates: string[] = [packageName];
  for (const filePath of [siblingDist, siblingSrc, globalPkg]) {
    if (existsSync(filePath)) {
      candidates.push(pathToFileURL(filePath).href);
    }
  }
  return candidates;
}

async function loadOptionalEngineModule(packageName: string, repoFolderName: string): Promise<DynamicModule | null> {
  const existing = moduleCache.get(packageName);
  if (existing) return existing;

  const loader = (async () => {
    for (const specifier of getModuleCandidates(packageName, repoFolderName)) {
      try {
        const mod = await dynamicImport(specifier);
        if (mod && typeof mod.createMcpServer === 'function') {
          return mod;
        }
      } catch {
        // Try next candidate or fall back cleanly to stdio subprocess.
      }
    }
    return null;
  })();

  moduleCache.set(packageName, loader);
  return loader;
}

function makeInProcessSession(client: Client): McpSession {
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

async function closeInProcessEntry(entry: InProcessSessionEntry): Promise<void> {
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
    await entry.server.close().catch(() => {});
  })();
  await entry.closePromise;
}

async function evictInProcessSession(key: string, expectedEntry?: InProcessSessionEntry): Promise<void> {
  const current = inProcessSessions.get(key);
  if (expectedEntry) {
    if (current === expectedEntry) {
      inProcessSessions.delete(key);
    }
    await closeInProcessEntry(expectedEntry);
    return;
  }
  if (!current) return;
  inProcessSessions.delete(key);
  await closeInProcessEntry(current);
}

export function getInProcessSessionCount(): number {
  return inProcessSessions.size;
}

export async function closeInProcessBridges(): Promise<void> {
  while (inflightInProcessInits.size > 0 || inProcessSessions.size > 0) {
    const pendingInits = [...inflightInProcessInits.values()];
    if (pendingInits.length > 0) {
      const settled = await Promise.allSettled(pendingInits);
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          await evictInProcessSession(result.value.key, result.value);
        }
      }
    }
    const keys = [...inProcessSessions.keys()];
    if (keys.length > 0) {
      await Promise.all(keys.map((k) => evictInProcessSession(k)));
    }
  }
  if (sharedSeptumManager) {
    const mgr = sharedSeptumManager;
    sharedSeptumManager = null;
    await mgr.close().catch(() => {});
  }
  if (sharedStrataSupervisor) {
    const sup = sharedStrataSupervisor;
    sharedStrataSupervisor = null;
    await sup.close().catch(() => {});
  }
}

async function getOrCreateInProcessEntry(
  key: string,
  engine: 'septum' | 'strata',
  createServerFn: () => { close: () => Promise<void>; connect: (t: any) => Promise<void> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<InProcessSessionEntry> {
  throwIfAborted(signal);

  const existing = inProcessSessions.get(key);
  if (existing && !existing.closed) {
    return existing;
  }

  const inflight = inflightInProcessInits.get(key);
  if (inflight) {
    const entry = await raceWithAbort(inflight, signal);
    if (!entry.closed) {
      return entry;
    }
    return await getOrCreateInProcessEntry(key, engine, createServerFn, timeoutMs, signal);
  }

  let initPromise!: Promise<InProcessSessionEntry>;
  initPromise = (async () => {
    await Promise.resolve();
    try {
      while (inProcessSessions.size >= MAX_INPROCESS_SESSIONS) {
        const oldest = inProcessSessions.keys().next().value;
        if (!oldest) break;
        await evictInProcessSession(oldest);
      }

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = createServerFn();
      const client = new Client({ name: 'verity-inprocess-orchestrator', version: '1.0.0' });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadlinePromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`In-process ${engine} session connect timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      });

      try {
        const connectAll = Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        await Promise.race([connectAll, deadlinePromise]);
      } catch (err) {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }

      while (inProcessSessions.size >= MAX_INPROCESS_SESSIONS) {
        const oldest = inProcessSessions.keys().next().value;
        if (!oldest) break;
        await evictInProcessSession(oldest);
      }

      const created: InProcessSessionEntry = {
        key,
        client,
        server,
        session: makeInProcessSession(client),
        tail: Promise.resolve(),
        closed: false,
      };
      const displaced = inProcessSessions.get(key);
      if (displaced && displaced !== created) {
        await evictInProcessSession(key, displaced);
      }
      inProcessSessions.set(key, created);
      return created;
    } finally {
      if (inflightInProcessInits.get(key) === initPromise) {
        inflightInProcessInits.delete(key);
      }
    }
  })();

  inflightInProcessInits.set(key, initPromise);
  initPromise.catch(() => {});
  return await raceWithAbort(initPromise, signal);
}

type InProcessOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'closed_before_start' }
  | { kind: 'error'; error: unknown };

async function runWithPooledInProcessSession<T>(
  engine: 'septum' | 'strata',
  cwd: string,
  createServerFn: () => { close: () => Promise<void>; connect: (t: any) => Promise<void> },
  options: { timeoutMs?: number; signal?: AbortSignal },
  fn: (session: McpSession) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const key = `${engine}\0${cwd}`;

  const runOnEntry = async (target: InProcessSessionEntry): Promise<InProcessOutcome<T>> => {
    if (target.closed) {
      return { kind: 'closed_before_start' };
    }
    throwIfAborted(options.signal);

    if (target.idleTimer) {
      clearTimeout(target.idleTimer);
      target.idleTimer = undefined;
    }
    if (inProcessSessions.get(key) === target) {
      inProcessSessions.delete(key);
      inProcessSessions.set(key, target);
    }

    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`In-process ${engine} session timed out after ${timeoutMs}ms.`));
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
        options.signal ? [fn(target.session), deadlinePromise, abortPromise] : [fn(target.session), deadlinePromise],
      );
      return { kind: 'ok', value };
    } catch (error) {
      if (timedOut || aborted) {
        await evictInProcessSession(key, target);
      }
      return { kind: 'error', error };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      if (!target.closed && !timedOut && !aborted) {
        target.idleTimer = setTimeout(() => {
          void evictInProcessSession(key, target);
        }, DEFAULT_INPROCESS_IDLE_MS);
        target.idleTimer.unref();
      }
    }
  };

  const runQueuedOnEntry = (target: InProcessSessionEntry): Promise<InProcessOutcome<T>> => {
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

    const next = target.tail.then(async (): Promise<InProcessOutcome<T>> => {
      if (onQueueAbort) {
        options.signal?.removeEventListener('abort', onQueueAbort);
      }
      if (queueAborted || options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
      if (target.closed) {
        return { kind: 'closed_before_start' };
      }
      started = true;
      return await runOnEntry(target);
    });
    target.tail = next.then(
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

  let entry = await getOrCreateInProcessEntry(key, engine, createServerFn, timeoutMs, options.signal);
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfAborted(options.signal);
    if (entry.closed) {
      entry = await getOrCreateInProcessEntry(key, engine, createServerFn, timeoutMs, options.signal);
    }

    const outcome = await runQueuedOnEntry(entry);
    if (outcome.kind === 'closed_before_start') {
      entry = await getOrCreateInProcessEntry(key, engine, createServerFn, timeoutMs, options.signal);
      continue;
    }
    if (outcome.kind === 'error') {
      throw outcome.error;
    }
    return outcome.value;
  }

  throw new Error(`In-process ${engine} session closed repeatedly before execution.`);
}

export async function runSeptumInProcessSession<T>(
  cwd: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    loadModuleFn?: () => Promise<DynamicModule | null>;
  },
  fn: (session: McpSession) => Promise<T>,
): Promise<{ handled: true; value: T } | { handled: false }> {
  if (isDisabledByEnv()) return { handled: false };
  const mod = options.loadModuleFn
    ? await options.loadModuleFn()
    : await loadOptionalEngineModule('@dimassetoid/septum-mcp', 'septum');
  if (!mod || typeof mod.createMcpServer !== 'function' || typeof mod.WorkspaceManager !== 'function') {
    return { handled: false };
  }

  const manager = options.loadModuleFn
    ? (new mod.WorkspaceManager() as { close: () => Promise<void> })
    : (sharedSeptumManager ??= new mod.WorkspaceManager() as { close: () => Promise<void> });
  const value = await runWithPooledInProcessSession(
    'septum',
    cwd,
    () =>
      mod.createMcpServer(manager, {
        daemonSession: true,
        clientCwd: cwd,
        initialRoot: cwd,
      }),
    options,
    fn,
  );
  return { handled: true, value };
}

export async function runStrataInProcessSession<T>(
  cwd: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    loadModuleFn?: () => Promise<DynamicModule | null>;
  },
  fn: (session: McpSession) => Promise<T>,
): Promise<{ handled: true; value: T } | { handled: false }> {
  if (isDisabledByEnv()) return { handled: false };
  const mod = options.loadModuleFn
    ? await options.loadModuleFn()
    : await loadOptionalEngineModule('@dimassetoid/strata-mcp', 'strata-mcp');
  if (!mod || typeof mod.createMcpServer !== 'function' || typeof mod.AnalysisSupervisor !== 'function') {
    return { handled: false };
  }

  const supervisor = options.loadModuleFn
    ? (new mod.AnalysisSupervisor() as { close: () => Promise<void> })
    : (sharedStrataSupervisor ??= new mod.AnalysisSupervisor() as { close: () => Promise<void> });
  const value = await runWithPooledInProcessSession(
    'strata',
    cwd,
    () =>
      mod.createMcpServer({
        supervisor,
        daemonSession: true,
        clientCwd: cwd,
      }),
    options,
    fn,
  );
  return { handled: true, value };
}
