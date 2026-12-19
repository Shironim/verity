import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  closeInProcessBridges,
  getInProcessSessionCount,
  runSeptumInProcessSession,
  runStrataInProcessSession,
} from '../../src/core/adapters/in-process-bridge';
import {
  closePooledMcpSessions,
  createDefaultAdapterRuntime,
  getPooledMcpSessionCount,
} from '../../src/core/adapters/mcp-stdio-client';
import { withEngineLock } from '../../src/core/foundation/lock';

const tempDirs: string[] = [];

function createTempDir(prefix = 'verity-p1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closePooledMcpSessions();
  await closeInProcessBridges();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeEchoStdioScript(spawnLogPath: string, opts: { initDelayMs?: number; hangTool?: string; failOnceMarker?: string } = {}): string {
  const initDelayMs = opts.initDelayMs ?? 0;
  const hangTool = JSON.stringify(opts.hangTool ?? '');
  const failOnceMarker = JSON.stringify(opts.failOnceMarker ?? '');
  return `
    const fs = require('node:fs');
    const readline = require('node:readline');
    fs.appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        const respond = () => {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
          }) + '\\n');
        };
        if (${initDelayMs} > 0) {
          setTimeout(respond, ${initDelayMs});
        } else {
          respond();
        }
      } else if (req.method === 'tools/call') {
        const toolName = req.params && req.params.name;
        const marker = ${failOnceMarker};
        if (marker && toolName === 'crash_once' && !fs.existsSync(marker)) {
          fs.writeFileSync(marker, 'crashed');
          process.exit(1);
        }
        if (${hangTool} && toolName === ${hangTool}) {
          return;
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: String(process.pid) }] },
        }) + '\\n');
      }
    });
  `;
}

describe('P1: Pooled MCP stdio session lifecycle', () => {
  test('deduplicates concurrent initialization for identical keys so only 1 process spawns', async () => {
    const dir = createTempDir();
    const spawnLog = join(dir, 'spawns.log');
    const script = makeEchoStdioScript(spawnLog, { initDelayMs: 60 });
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });

    const pids = await Promise.all(
      Array.from({ length: 4 }, () =>
        runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
          const res = await s.callTool('ping', {});
          return res.text;
        }),
      ),
    );

    const spawnedPids = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawnedPids.length).toBe(1);
    expect(new Set(pids).size).toBe(1);
    expect(pids[0]).toBe(spawnedPids[0]);
    expect(getPooledMcpSessionCount()).toBe(1);
  });

  test('evicts timed-out pooled session and re-acquires fresh session for queued callers', async () => {
    const dir = createTempDir();
    const spawnLog = join(dir, 'spawns.log');
    const script = makeEchoStdioScript(spawnLog, { hangTool: 'hang' });
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });

    const firstPid = await runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });
    expect(getPooledMcpSessionCount()).toBe(1);

    const p1 = runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 120 }, async (s) => {
      return (await s.callTool('hang', {})).text;
    });
    const p2 = runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });

    await expect(p1).rejects.toThrow(/timed out/i);
    const secondPid = await p2;
    expect(secondPid).not.toBe(firstPid);
    expect(getPooledMcpSessionCount()).toBe(1);

    await closePooledMcpSessions();
    expect(getPooledMcpSessionCount()).toBe(0);
  });

  test('respects pre-aborted and mid-call AbortSignal on pooled path and evicts aborted session', async () => {
    const dir = createTempDir();
    const spawnLog = join(dir, 'spawns.log');
    const script = makeEchoStdioScript(spawnLog, { hangTool: 'hang' });
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });

    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    await expect(
      runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, signal: preAborted.signal }, async (s) => {
        return (await s.callTool('ping', {})).text;
      }),
    ).rejects.toThrow(/pre-aborted/i);
    expect(existsSync(spawnLog)).toBe(false);
    expect(getPooledMcpSessionCount()).toBe(0);

    const midCall = new AbortController();
    const pending = runtime.withMcpSession(
      process.execPath,
      ['-e', script],
      { cwd: dir, timeoutMs: 10_000, signal: midCall.signal },
      async (s) => (await s.callTool('hang', {})).text,
    );
    setTimeout(() => midCall.abort(new Error('cancelled-mid-call')), 60);

    await expect(pending).rejects.toThrow(/cancelled-mid-call/i);
    expect(getPooledMcpSessionCount()).toBe(0);
  });

  test('deduplicates reopen across concurrent transport-broken retries and drains in-flight init on close', async () => {
    const dir = createTempDir();
    const spawnLog = join(dir, 'spawns.log');
    const marker = join(dir, 'crashed.flag');
    const script = makeEchoStdioScript(spawnLog, { failOnceMarker: marker });
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });

    await runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });

    const retryResults = await Promise.all([
      runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
        return (await s.callTool('crash_once', {})).text;
      }),
      runtime.withMcpSession(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
        return (await s.callTool('crash_once', {})).text;
      }),
    ]);

    const spawnedPids = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawnedPids.length).toBe(2);
    expect(new Set(retryResults).size).toBe(1);
    expect(retryResults[0]).toBe(spawnedPids[1]);

    await closePooledMcpSessions();

    const slowSpawnLog = join(dir, 'slow-spawns.log');
    const slowScript = makeEchoStdioScript(slowSpawnLog, { initDelayMs: 180 });
    const slowCall = runtime
      .withMcpSession(process.execPath, ['-e', slowScript], { cwd: dir, timeoutMs: 5_000 }, async (s) => {
        return (await s.callTool('ping', {})).text;
      })
      .catch(() => 'closed-or-failed');

    await new Promise((r) => setTimeout(r, 30));
    await closePooledMcpSessions();
    await slowCall;
    expect(getPooledMcpSessionCount()).toBe(0);
  });

  test('Caller A aborting during shared stdio init does not abort concurrent Caller B', async () => {
    const dir = createTempDir();
    const spawnLog = join(dir, 'shared-abort-spawns.log');
    const script = makeEchoStdioScript(spawnLog, { initDelayMs: 140 });
    const runtime = createDefaultAdapterRuntime({ poolSessions: true, sessionIdleTtlMs: 30_000 });

    const controllerA = new AbortController();
    const callA = runtime.withMcpSession(
      process.execPath,
      ['-e', script],
      { cwd: dir, timeoutMs: 5_000, signal: controllerA.signal },
      async (s) => (await s.callTool('ping', {})).text,
    );
    const callB = runtime.withMcpSession(
      process.execPath,
      ['-e', script],
      { cwd: dir, timeoutMs: 5_000 },
      async (s) => (await s.callTool('ping', {})).text,
    );

    setTimeout(() => controllerA.abort(new Error('caller-a-aborted')), 30);

    await expect(callA).rejects.toThrow(/caller-a-aborted/i);
    const pidB = await callB;
    const spawnedPids = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawnedPids.length).toBe(1);
    expect(pidB).toBe(spawnedPids[0]);
    expect(getPooledMcpSessionCount()).toBe(1);
  });
});

describe('P1: Pooled in-process bridge lifecycle', () => {
  function makeMockModule(opts: {
    createCounter: { count: number };
    closeCounter: { count: number };
    connectDelayMs?: number;
    hangTool?: boolean;
  }) {
    return async () => ({
      AnalysisSupervisor: class {
        async close() {}
      },
      WorkspaceManager: class {
        async close() {}
      },
      createMcpServer: () => {
        opts.createCounter.count += 1;
        const instanceId = opts.createCounter.count;
        const server = new Server({ name: 'mock-inproc', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: 'ping', description: 'mock', inputSchema: { type: 'object' } }],
        }));
        server.setRequestHandler(CallToolRequestSchema, async (req) => {
          if (opts.hangTool && req.params.name === 'hang') {
            await new Promise(() => {});
          }
          return { content: [{ type: 'text', text: String(instanceId) }] };
        });
        const originalConnect = server.connect.bind(server);
        server.connect = async (transport) => {
          if (opts.connectDelayMs && opts.connectDelayMs > 0) {
            await new Promise((r) => setTimeout(r, opts.connectDelayMs));
          }
          return await originalConnect(transport);
        };
        const originalClose = server.close.bind(server);
        server.close = async () => {
          opts.closeCounter.count += 1;
          return await originalClose();
        };
        return server;
      },
    });
  }

  test('deduplicates concurrent in-process initialization and drains in-flight init on closeInProcessBridges', async () => {
    const dir = createTempDir();
    const createCounter = { count: 0 };
    const closeCounter = { count: 0 };
    const loadModuleFn = makeMockModule({ createCounter, closeCounter, connectDelayMs: 60 });

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        runStrataInProcessSession(dir, { timeoutMs: 5_000, loadModuleFn }, async (session) => {
          const res = await session.callTool('ping', {});
          return res.text;
        }),
      ),
    );

    expect(createCounter.count).toBe(1);
    expect(getInProcessSessionCount()).toBe(1);
    expect(results.every((r) => r.handled && r.value === '1')).toBe(true);

    await closeInProcessBridges();
    expect(getInProcessSessionCount()).toBe(0);
    expect(closeCounter.count).toBe(1);

    const slowCreate = { count: 0 };
    const slowClose = { count: 0 };
    const slowMod = makeMockModule({ createCounter: slowCreate, closeCounter: slowClose, connectDelayMs: 140 });
    const inflightCall = runSeptumInProcessSession(dir, { timeoutMs: 5_000, loadModuleFn: slowMod }, async (s) => {
      return (await s.callTool('ping', {})).text;
    }).catch(() => ({ handled: false as const }));

    await new Promise((r) => setTimeout(r, 25));
    await closeInProcessBridges();
    await inflightCall;
    expect(getInProcessSessionCount()).toBe(0);
    expect(slowClose.count).toBe(slowCreate.count);
  });

  test('evicts timed-out and aborted in-process sessions and re-acquires for queued callers', async () => {
    const dir = createTempDir();
    const createCounter = { count: 0 };
    const closeCounter = { count: 0 };
    const loadModuleFn = makeMockModule({ createCounter, closeCounter, hangTool: true });

    const preAborted = new AbortController();
    preAborted.abort(new Error('inproc-pre-aborted'));
    await expect(
      runSeptumInProcessSession(dir, { signal: preAborted.signal, loadModuleFn }, async (s) => (await s.callTool('ping', {})).text),
    ).rejects.toThrow(/inproc-pre-aborted/i);
    expect(createCounter.count).toBe(0);
    expect(getInProcessSessionCount()).toBe(0);

    const p1 = runSeptumInProcessSession(dir, { timeoutMs: 100, loadModuleFn }, async (s) => {
      return (await s.callTool('hang', {})).text;
    });
    const p2 = runSeptumInProcessSession(dir, { timeoutMs: 5_000, loadModuleFn }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });

    await expect(p1).rejects.toThrow(/timed out/i);
    const r2 = await p2;
    expect(r2.handled).toBe(true);
    if (r2.handled) {
      expect(r2.value).toBe('2');
    }
    expect(createCounter.count).toBe(2);
    expect(closeCounter.count).toBe(1);
    expect(getInProcessSessionCount()).toBe(1);

    const midAbort = new AbortController();
    const p3 = runSeptumInProcessSession(dir, { timeoutMs: 10_000, signal: midAbort.signal, loadModuleFn }, async (s) => {
      return (await s.callTool('hang', {})).text;
    });
    setTimeout(() => midAbort.abort(new Error('inproc-mid-abort')), 50);
    await expect(p3).rejects.toThrow(/inproc-mid-abort/i);
    expect(getInProcessSessionCount()).toBe(0);
    expect(closeCounter.count).toBe(2);
  });

  test('Caller A aborting during shared in-process init does not abort concurrent Caller B', async () => {
    const dir = createTempDir();
    const createCounter = { count: 0 };
    const closeCounter = { count: 0 };
    const loadModuleFn = makeMockModule({ createCounter, closeCounter, connectDelayMs: 140 });

    const controllerA = new AbortController();
    const callA = runStrataInProcessSession(
      dir,
      { timeoutMs: 5_000, signal: controllerA.signal, loadModuleFn },
      async (s) => (await s.callTool('ping', {})).text,
    );
    const callB = runStrataInProcessSession(
      dir,
      { timeoutMs: 5_000, loadModuleFn },
      async (s) => (await s.callTool('ping', {})).text,
    );

    setTimeout(() => controllerA.abort(new Error('inproc-caller-a-aborted')), 30);

    await expect(callA).rejects.toThrow(/inproc-caller-a-aborted/i);
    const resB = await callB;
    expect(resB.handled).toBe(true);
    if (resB.handled) {
      expect(resB.value).toBe('1');
    }
    expect(createCounter.count).toBe(1);
    expect(getInProcessSessionCount()).toBe(1);
  });

  test('evicts pooled in-process session when underlying .septum/septum.db is replaced on disk', async () => {
    const dir = createTempDir();
    const dbDir = join(dir, '.septum');
    const dbPath = join(dbDir, 'septum.db');
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(dbPath, 'db-v1');

    const createCounter = { count: 0 };
    const closeCounter = { count: 0 };
    const loadModuleFn = makeMockModule({ createCounter, closeCounter });

    const r1 = await runSeptumInProcessSession(dir, { timeoutMs: 5_000, loadModuleFn }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });
    expect(r1.handled && r1.value).toBe('1');
    expect(createCounter.count).toBe(1);

    // Simulate CLI re-init replacing the DB file with a new inode/mtime
    rmSync(dbPath);
    writeFileSync(dbPath, 'db-v2-reinitialized');
    const future = new Date(Date.now() + 5_000);
    utimesSync(dbPath, future, future);

    const r2 = await runSeptumInProcessSession(dir, { timeoutMs: 5_000, loadModuleFn }, async (s) => {
      return (await s.callTool('ping', {})).text;
    });
    expect(r2.handled && r2.value).toBe('2');
    expect(createCounter.count).toBe(2);
    expect(closeCounter.count).toBe(1);
  });

  test('isolates engine manager lifecycle per workspace so DB replacement in repo A does not close repo B', async () => {
    const dirA = createTempDir('verity-inproc-a-');
    const dirB = createTempDir('verity-inproc-b-');
    const dbDirA = join(dirA, '.septum');
    const dbPathA = join(dbDirA, 'septum.db');
    mkdirSync(dbDirA, { recursive: true });
    writeFileSync(dbPathA, 'db-a-v1');

    const closedManagers: number[] = [];
    let nextManagerId = 0;
    const loadModuleFn = async () => ({
      AnalysisSupervisor: class {
        async close() {}
      },
      WorkspaceManager: class {
        readonly id = ++nextManagerId;
        closed = false;
        async close() {
          this.closed = true;
          closedManagers.push(this.id);
        }
      },
      createMcpServer: (mgr: { id: number; closed: boolean }) => {
        const server = new Server({ name: 'mock-isolated', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: 'ping', description: 'mock', inputSchema: { type: 'object' } }],
        }));
        server.setRequestHandler(CallToolRequestSchema, async () => ({
          content: [{ type: 'text', text: `${mgr.id}:${mgr.closed}` }],
        }));
        return server;
      },
    });

    const a1 = await runSeptumInProcessSession(dirA, { timeoutMs: 5_000, loadModuleFn }, async (s) => (await s.callTool('ping', {})).text);
    const b1 = await runSeptumInProcessSession(dirB, { timeoutMs: 5_000, loadModuleFn }, async (s) => (await s.callTool('ping', {})).text);
    expect(a1.handled && a1.value).toBe('1:false');
    expect(b1.handled && b1.value).toBe('2:false');
    expect(closedManagers).toEqual([]);

    // Replace repo A's DB file with a new inode/mtime
    rmSync(dbPathA);
    writeFileSync(dbPathA, 'db-a-v2');
    const future = new Date(Date.now() + 5_000);
    utimesSync(dbPathA, future, future);

    const a2 = await runSeptumInProcessSession(dirA, { timeoutMs: 5_000, loadModuleFn }, async (s) => (await s.callTool('ping', {})).text);
    const b2 = await runSeptumInProcessSession(dirB, { timeoutMs: 5_000, loadModuleFn }, async (s) => (await s.callTool('ping', {})).text);
    expect(a2.handled && a2.value).toBe('3:false');
    expect(b2.handled && b2.value).toBe('2:false');
    expect(closedManagers).toEqual([1]);

    await closeInProcessBridges();
    expect(closedManagers.sort()).toEqual([1, 2, 3]);
  });
});

describe('P1: Lock ownership token and breaking serialization', () => {
  test('slow holder finishing after stale break does not unlink the replacement holder lock', async () => {
    const dir = createTempDir('verity-lock-p1-');
    const lockPath = join(dir, '.verity', 'locks', 'strata.lock');

    let firstToken = '';
    let secondToken = '';
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let finishFirst!: () => void;
    const allowFirstExit = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });

    const firstHolder = withEngineLock(
      dir,
      'strata',
      async () => {
        const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
        firstToken = payload.token ?? '';
        expect(firstToken.length).toBeGreaterThan(10);
        releaseFirst();
        await allowFirstExit;
        return 'first';
      },
      { timeoutMs: 2_000, staleMs: 40 },
    );

    await firstEntered;
    const past = new Date(Date.now() - 500);
    utimesSync(lockPath, past, past);

    let secondStillHoldingLock = false;
    const secondHolder = withEngineLock(
      dir,
      'strata',
      async () => {
        const secondPayload = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
        secondToken = secondPayload.token ?? '';
        expect(secondToken).not.toBe(firstToken);

        finishFirst();
        await firstHolder;

        expect(existsSync(lockPath)).toBe(true);
        const afterFirstExit = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
        expect(afterFirstExit.token).toBe(secondToken);
        secondStillHoldingLock = true;
        return 'second';
      },
      { timeoutMs: 2_000, staleMs: 40 },
    );

    expect(await secondHolder).toBe('second');
    expect(secondStillHoldingLock).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('concurrent stale-lock breakers serialize via .breaking guard without overlapping or stealing locks', async () => {
    const dir = createTempDir('verity-lock-race-');
    const locksDir = join(dir, '.verity', 'locks');
    const lockPath = join(locksDir, 'septum.lock');
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 9999999, engine: 'septum', acquired_at: new Date(0).toISOString(), token: 'dead-token' }),
    );
    writeFileSync(
      `${lockPath}.breaking`,
      JSON.stringify({ pid: 9999998, token: 'dead-guard-token' }),
    );

    let active = 0;
    let maxActive = 0;

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withEngineLock(
          dir,
          'septum',
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 15));
            active -= 1;
            return i;
          },
          { timeoutMs: 3_000, staleMs: 2_000 },
        ),
      ),
    );

    expect(results).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxActive).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.breaking`)).toBe(false);
  });

  test('0-byte/young .breaking guard does not orphan withEngineLock lockPath', async () => {
    const dir = createTempDir('verity-lock-corrupt-guard-');
    const locksDir = join(dir, '.verity', 'locks');
    const lockPath = join(locksDir, 'strata.lock');
    const guardPath = `${lockPath}.breaking`;

    const firstResult = await withEngineLock(
      dir,
      'strata',
      async () => {
        // Simulate a crashed process leaving a young 0-byte .breaking file while fn() runs.
        writeFileSync(guardPath, '');
        return 'first-done';
      },
      { timeoutMs: 1_000, staleMs: 60_000 },
    );

    expect(firstResult).toBe('first-done');
    expect(existsSync(lockPath)).toBe(false);

    const secondResult = await withEngineLock(
      dir,
      'strata',
      async () => 'second-done',
      { timeoutMs: 500, staleMs: 60_000 },
    );
    expect(secondResult).toBe('second-done');
    expect(existsSync(lockPath)).toBe(false);
  });
});
