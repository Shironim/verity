import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { raceWithAbort, throwIfAborted } from './abort-utils';
import {
  closeAllPooledEntries,
  evictOldestIdleEntries,
  evictPooledEntry,
  makeMcpSession,
  runQueuedOnPooledEntry,
  type PooledEntryBase,
} from './session-pool';
import type { McpSession } from './types';

type DynamicModule = Record<string, any>;

const MAX_INPROCESS_SESSIONS = 12;
const DEFAULT_INPROCESS_IDLE_MS = 5 * 60_000;
const dynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string,
) => Promise<DynamicModule>;

interface InProcessSessionEntry extends PooledEntryBase {
  client: Client;
  server: { close: () => Promise<void> };
  manager: { close: () => Promise<void> };
  dbStamp: string | null;
}

const inProcessSessions = new Map<string, InProcessSessionEntry>();
const inflightInProcessInits = new Map<string, Promise<InProcessSessionEntry>>();
const moduleCache = new Map<string, Promise<DynamicModule | null>>();

function isDisabledByEnv(): boolean {
  return process.env.VERITY_DISABLE_INPROCESS === '1';
}

function getModuleCandidates(packageName: string, repoFolderName: string): string[] {
  const globalPkg = join(homedir(), '.bun', 'install', 'global', 'node_modules', packageName, 'dist', 'index.js');
  const siblingDist = resolve(import.meta.dir, '../../../../', repoFolderName, 'dist', 'index.js');
  const siblingSrc = resolve(import.meta.dir, '../../../../', repoFolderName, 'src', 'index.ts');

  const candidates: string[] = [packageName];
  // Prefer siblingSrc for septum so in-process ANALYSIS_FINGERPRINT matches
  // the source-checkout septum daemon (bin/septum.ts --daemon-worker).
  const ordered =
    repoFolderName === 'septum'
      ? [siblingSrc, siblingDist, globalPkg]
      : [siblingDist, siblingSrc, globalPkg];
  for (const filePath of ordered) {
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
  void loader.then((resolved) => {
    // Do not permanently cache misses so newly installed engines can be discovered later.
    if (resolved === null && moduleCache.get(packageName) === loader) {
      moduleCache.delete(packageName);
    }
  });
  return loader;
}

async function closeInProcessResources(entry: InProcessSessionEntry): Promise<void> {
  await entry.client.close().catch(() => {});
  await entry.server.close().catch(() => {});
  await entry.manager.close().catch(() => {});
}

async function evictInProcessSession(key: string, expectedEntry?: InProcessSessionEntry): Promise<void> {
  await evictPooledEntry(inProcessSessions, key, closeInProcessResources, expectedEntry);
}

export function getInProcessSessionCount(): number {
  return inProcessSessions.size;
}

export async function closeInProcessBridges(): Promise<void> {
  await closeAllPooledEntries(inProcessSessions, inflightInProcessInits, closeInProcessResources);
}

function readDbFileStamp(engine: 'septum' | 'strata', cwd: string): string | null {
  const dbPath = join(cwd, engine === 'septum' ? '.septum/septum.db' : '.strata/graph.db');
  try {
    const st = statSync(dbPath);
    return `${st.dev}:${st.ino}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

type SessionResourcesFactory = () => {
  server: { close: () => Promise<void>; connect: (t: InMemoryTransport) => Promise<void> };
  manager: { close: () => Promise<void> };
};

async function getOrCreateInProcessEntry(
  key: string,
  engine: 'septum' | 'strata',
  cwd: string,
  createResourcesFn: SessionResourcesFactory,
  timeoutMs: number,
  signal?: AbortSignal,
  retryDepth = 0,
): Promise<InProcessSessionEntry> {
  throwIfAborted(signal);

  const currentDbStamp = readDbFileStamp(engine, cwd);
  const existing = inProcessSessions.get(key);
  if (existing && !existing.closed) {
    if (existing.dbStamp === currentDbStamp) {
      return existing;
    }
    await evictInProcessSession(key, existing);
  }

  const inflight = inflightInProcessInits.get(key);
  if (inflight) {
    const entry = await raceWithAbort(inflight, signal);
    if (!entry.closed && entry.dbStamp === readDbFileStamp(engine, cwd)) {
      return entry;
    }
    if (retryDepth >= 3) {
      throw new Error(`In-process ${engine} database stamp kept changing after ${retryDepth + 1} attempts.`);
    }
    return await getOrCreateInProcessEntry(key, engine, cwd, createResourcesFn, timeoutMs, signal, retryDepth + 1);
  }

  let initPromise!: Promise<InProcessSessionEntry>;
  initPromise = (async () => {
    await Promise.resolve();
    try {
      await evictOldestIdleEntries(inProcessSessions, MAX_INPROCESS_SESSIONS, closeInProcessResources);

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const { server, manager } = createResourcesFn();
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
        await manager.close().catch(() => {});
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }

      await evictOldestIdleEntries(inProcessSessions, MAX_INPROCESS_SESSIONS, closeInProcessResources);

      const created: InProcessSessionEntry = {
        key,
        client,
        server,
        manager,
        session: makeMcpSession(client),
        tail: Promise.resolve(),
        closed: false,
        dbStamp: readDbFileStamp(engine, cwd),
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

async function runWithPooledInProcessSession<T>(
  engine: 'septum' | 'strata',
  cwd: string,
  createResourcesFn: SessionResourcesFactory,
  options: { timeoutMs?: number; signal?: AbortSignal },
  fn: (session: McpSession) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const key = `${engine}\0${cwd}`;
  const runOpts = {
    sessions: inProcessSessions,
    key,
    timeoutMs,
    idleTtlMs: DEFAULT_INPROCESS_IDLE_MS,
    timeoutMessage: `In-process ${engine} session timed out after ${timeoutMs}ms.`,
    signal: options.signal,
    closeResources: closeInProcessResources,
  };

  let entry = await getOrCreateInProcessEntry(key, engine, cwd, createResourcesFn, timeoutMs, options.signal);
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfAborted(options.signal);
    if (entry.closed || entry.dbStamp !== readDbFileStamp(engine, cwd)) {
      entry = await getOrCreateInProcessEntry(key, engine, cwd, createResourcesFn, timeoutMs, options.signal);
    }

    const outcome = await runQueuedOnPooledEntry(entry, runOpts, fn);
    if (outcome.kind === 'closed_before_start') {
      entry = await getOrCreateInProcessEntry(key, engine, cwd, createResourcesFn, timeoutMs, options.signal);
      continue;
    }
    if (outcome.kind === 'error' || outcome.kind === 'transport_broken') {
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

  const value = await runWithPooledInProcessSession(
    'septum',
    cwd,
    () => {
      const manager = new mod.WorkspaceManager() as { close: () => Promise<void> };
      const server = mod.createMcpServer(manager, {
        daemonSession: true,
        clientCwd: cwd,
        initialRoot: cwd,
      });
      return { server, manager };
    },
    options,
    fn,
  );
  return { handled: true, value };
}

export async function loadOpenApiEngineModule(): Promise<{
  loadOpenApiSpec: (options?: Record<string, unknown>) => { spec: Record<string, unknown> };
  diagnoseOpenApiSpec: (options?: Record<string, unknown>) => Record<string, unknown>;
  diffOpenApiSpecs: (
    baseSpec: Record<string, unknown>,
    targetSpec: Record<string, unknown>,
    labels?: { base?: string; target?: string },
  ) => Record<string, unknown>;
} | null> {
  if (isDisabledByEnv()) return null;
  const cacheKey = '@dimassetoid/openapi-mcp/engine';
  const existing = moduleCache.get(cacheKey);
  if (existing) return existing as Promise<any>;

  const globalPkg = join(homedir(), '.bun', 'install', 'global', 'node_modules', '@dimassetoid', 'openapi-mcp', 'dist', 'engine', 'index.js');
  const siblingDist = resolve(import.meta.dir, '../../../../openapi-mcp/dist/engine/index.js');
  const siblingSrc = resolve(import.meta.dir, '../../../../openapi-mcp/src/engine/index.ts');
  const candidates: string[] = [cacheKey];
  for (const filePath of [siblingDist, siblingSrc, globalPkg]) {
    if (existsSync(filePath)) {
      candidates.push(pathToFileURL(filePath).href);
    }
  }

  const loader = (async () => {
    for (const specifier of candidates) {
      try {
        const mod = await dynamicImport(specifier);
        if (
          mod &&
          typeof mod.loadOpenApiSpec === 'function' &&
          typeof mod.diagnoseOpenApiSpec === 'function' &&
          typeof mod.diffOpenApiSpecs === 'function'
        ) {
          return mod;
        }
      } catch {
        // Try next candidate or fall back cleanly to stdio subprocess.
      }
    }
    return null;
  })();

  moduleCache.set(cacheKey, loader);
  void loader.then((resolved) => {
    if (resolved === null && moduleCache.get(cacheKey) === loader) {
      moduleCache.delete(cacheKey);
    }
  });
  return loader as Promise<any>;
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

  const value = await runWithPooledInProcessSession(
    'strata',
    cwd,
    () => {
      const manager = new mod.AnalysisSupervisor() as { close: () => Promise<void> };
      const server = mod.createMcpServer({
        supervisor: manager,
        daemonSession: true,
        clientCwd: cwd,
      });
      return { server, manager };
    },
    options,
    fn,
  );
  return { handled: true, value };
}
