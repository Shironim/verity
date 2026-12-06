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
}

const inProcessSessions = new Map<string, InProcessSessionEntry>();
const moduleCache = new Map<string, Promise<DynamicModule | null>>();

let sharedSeptumManager: { close: () => Promise<void> } | null = null;
let sharedStrataSupervisor: { close: () => Promise<void> } | null = null;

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

async function evictInProcessSession(key: string): Promise<void> {
  const entry = inProcessSessions.get(key);
  if (!entry) return;
  inProcessSessions.delete(key);
  entry.closed = true;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  await entry.client.close().catch(() => {});
  await entry.server.close().catch(() => {});
}

export function getInProcessSessionCount(): number {
  return inProcessSessions.size;
}

export async function closeInProcessBridges(): Promise<void> {
  const keys = [...inProcessSessions.keys()];
  await Promise.all(keys.map((k) => evictInProcessSession(k)));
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

async function runWithPooledInProcessSession<T>(
  engine: 'septum' | 'strata',
  cwd: string,
  createServerFn: () => { close: () => Promise<void>; connect: (t: any) => Promise<void> },
  options: { timeoutMs?: number; signal?: AbortSignal },
  fn: (session: McpSession) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const key = `${engine}\0${cwd}`;

  let entry = inProcessSessions.get(key);
  if (!entry || entry.closed) {
    while (inProcessSessions.size >= MAX_INPROCESS_SESSIONS) {
      const oldest = inProcessSessions.keys().next().value;
      if (!oldest) break;
      await evictInProcessSession(oldest);
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServerFn();
    const client = new Client({ name: 'verity-inprocess-orchestrator', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    entry = {
      key,
      client,
      server,
      session: makeInProcessSession(client),
      tail: Promise.resolve(),
      closed: false,
    };
    inProcessSessions.set(key, entry);
  }

  const runOnEntry = async (target: InProcessSessionEntry): Promise<T> => {
    if (target.idleTimer) {
      clearTimeout(target.idleTimer);
      target.idleTimer = undefined;
    }
    inProcessSessions.delete(key);
    inProcessSessions.set(key, target);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`In-process ${engine} session timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([fn(target.session), deadlinePromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (!target.closed) {
        target.idleTimer = setTimeout(() => {
          void evictInProcessSession(key);
        }, DEFAULT_INPROCESS_IDLE_MS);
        target.idleTimer.unref();
      }
    }
  };

  const next = entry.tail.then(() => runOnEntry(entry!));
  entry.tail = next.catch(() => {});
  return next;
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
