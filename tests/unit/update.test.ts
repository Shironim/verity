import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  compareSemver,
  inspectEngineReadiness,
  satisfiesSemverRange,
} from '../../src/core/readiness/engine-readiness';
import { createHash } from 'node:crypto';
import {
  detectVerityInstallChannel,
  executeVerityUpdate,
  installEngineFromStandalone,
  resolveReleaseAssetName,
  selectCompatibleTargetVersion,
} from '../../src/cli/commands/update';
import {
  formatInitSummary,
  parseHarnessChoices,
  promptAndProvisionEngines,
} from '../../src/cli/commands/init';
import { ENGINE_CATALOG, type EngineReadinessEntry } from '../../src/core/readiness/engine-readiness';
import { initializeWorkspace } from '../../src/core/init';

describe('verity engine compatibility & update orchestration', () => {
  it('evaluates semver comparisons and ranges accurately', () => {
    expect(compareSemver('0.13.1', '0.13.0')).toBe(1);
    expect(compareSemver('0.6.0', '0.6.0')).toBe(0);
    expect(satisfiesSemverRange('0.13.1', '>=0.13.0 <0.14.0')).toBe(true);
    expect(satisfiesSemverRange('0.14.0', '>=0.13.0 <0.14.0')).toBe(false);
    expect(satisfiesSemverRange('0.5.9', '>=0.6.0 <0.7.0')).toBe(false);
  });

  it('selects latest compatible version within tested_range unless --latest is requested', () => {
    const versions = ['0.13.0', '0.13.1', '0.13.2', '0.14.0'];
    expect(selectCompatibleTargetVersion(versions, '0.14.0', '>=0.13.0 <0.14.0', false)).toBe('0.13.2');
    expect(selectCompatibleTargetVersion(versions, '0.14.0', '>=0.13.0 <0.14.0', true)).toBe('0.14.0');
  });

  it('flags outdated or newer-than-tested engines when probeVersions is enabled', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-compat-'));
    const entries = inspectEngineReadiness({
      workspaceRoot: tmpDir,
      probeVersions: true,
      runtime: {
        resolveBinary: (candidates) => `/usr/local/bin/${candidates[0]}`,
        withMcpSession: async () => {
          throw new Error('unused');
        },
        runProcess: () => {
          throw new Error('unused');
        },
      },
      probeVersionFn: (bin) => {
        if (bin.includes('septum')) return '0.5.4';
        if (bin.includes('strata')) return '0.15.0';
        return '1.2.0';
      },
    });

    const septum = entries.find((e) => e.engine === 'septum');
    const strata = entries.find((e) => e.engine === 'strata');
    expect(septum?.compatible).toBe(false);
    expect(septum?.compatibility_warning).toContain('below minimum supported');
    expect(strata?.compatible).toBe(true);
    expect(strata?.compatibility_warning).toContain('newer than tested range');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('orchestrates compatible engine updates by delegating to <engine> update', async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('septum-mcp')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '0.8.0' },
            versions: { '0.6.0': {}, '0.7.0': {}, '0.8.0': {} },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ 'dist-tags': { latest: '0.3.0' }, versions: { '0.3.0': {} } }), {
        status: 200,
      });
    }) as typeof fetch;

    const mockRuntime = {
      resolveBinary: (cands: string[]) => (cands.includes('septum') ? '/usr/local/bin/septum' : undefined),
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async () => {
        throw new Error('unused');
      },
    };

    const report = await executeVerityUpdate(
      { engines: true, check: false, rootDir: process.cwd() },
      {
        runtime: mockRuntime,
        fetchFn: mockFetch,
        probeVersionFn: (bin) => (bin.includes('septum') ? '0.6.0' : '9.9.9'),
        runCommandFn: (bin, args) => {
          calls.push({ bin, args });
          return { status: 0 };
        },
      },
    );

    const septumEntry = report.engines?.find((e) => e.engine === 'septum');
    expect(septumEntry?.status).toBe('updated');
    expect(septumEntry?.target_version).toBe('0.7.0');
    expect(calls.some((c) => c.args[0] === 'update' && c.args[1] === '0.7.0')).toBe(true);
  });

  it('verity init installs missing engines from standalone repo and falls back when old engine lacks update command', async () => {
    const strataSpec = ENGINE_CATALOG.find((c) => c.engine === 'strata')!;
    const spectorSpec = ENGINE_CATALOG.find((c) => c.engine === 'spector')!;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-provision-'));
    const installDir = path.join(tmpDir, 'bin');
    const existingStrataPath = path.join(installDir, process.platform === 'win32' ? 'strata.exe' : 'strata');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(existingStrataPath, 'old-strata-binary');

    const spectorAsset = resolveReleaseAssetName(spectorSpec.binary_prefix);
    const strataAsset = resolveReleaseAssetName(strataSpec.binary_prefix);
    const spectorBytes = Buffer.from('spector-standalone-binary-latest');
    const strataBytes = Buffer.from('strata-standalone-binary-0.13.1');
    const spectorSha = createHash('sha256').update(spectorBytes).digest('hex');
    const strataSha = createHash('sha256').update(strataBytes).digest('hex');

    const readiness: EngineReadinessEntry[] = [
      {
        engine: 'spector',
        package_name: spectorSpec.package_name,
        role: spectorSpec.role,
        status: 'missing',
        relevant: true,
        relevance_reason: 'UI config detected',
        install: spectorSpec.install,
      },
      {
        engine: 'strata',
        package_name: strataSpec.package_name,
        role: strataSpec.role,
        status: 'ready',
        relevant: true,
        relevance_reason: 'JS/TS detected',
        binary_path: existingStrataPath,
        install: strataSpec.install,
      },
    ];

    const calls: Array<{ bin: string; args: string[] }> = [];
    const fetchedUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.includes('registry.npmjs.org') && u.includes('strata-mcp')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '0.13.1' },
            versions: { '0.13.0': {}, '0.13.1': {} },
          }),
          { status: 200 },
        );
      }
      if (u.includes('registry.npmjs.org')) {
        return new Response(JSON.stringify({ 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': {} } }), {
          status: 200,
        });
      }
      if (u === 'https://github.com/Shironim/spector/releases/latest/download/checksums.txt') {
        return new Response(`${spectorSha}  ${spectorAsset}\n`, { status: 200 });
      }
      if (u === `https://github.com/Shironim/spector/releases/latest/download/${spectorAsset}`) {
        return new Response(spectorBytes, { status: 200 });
      }
      if (u === 'https://github.com/Shironim/strata-mcp/releases/download/v0.13.1/checksums.txt') {
        return new Response(`${strataSha}  ${strataAsset}\n`, { status: 200 });
      }
      if (u === `https://github.com/Shironim/strata-mcp/releases/download/v0.13.1/${strataAsset}`) {
        return new Response(strataBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const changed = await promptAndProvisionEngines(tmpDir, readiness, {
        askFn: async () => 'y',
        logFn: () => {},
        recheckReadinessFn: () => [],
        updateDeps: {
          installDir,
          runtime: {
            resolveBinary: (cands) => (cands.includes('strata') ? existingStrataPath : undefined),
            runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
            withMcpSession: async () => {
              throw new Error('unused');
            },
          },
          fetchFn: mockFetch,
          probeVersionFn: (bin) => (bin.includes('strata') ? '0.13.0' : '9.9.9'),
          runCommandFn: (bin, args) => {
            calls.push({ bin, args });
            // Simulate old strata binary that does not have `update` subcommand
            if (bin.includes('strata') && args[0] === 'update') {
              return { status: 1, stderr: 'Unknown command: "update"' };
            }
            return { status: 0 };
          },
        },
      });

      expect(changed).toBe(true);
      // Must NOT spawn bash or powershell to pipe remote install scripts
      expect(calls.some((c) => c.bin === 'bash' || c.bin === 'powershell')).toBe(false);
      // Installed missing spector via direct checksum-verified binary download
      const spectorBinPath = path.join(installDir, process.platform === 'win32' ? 'spector.exe' : 'spector');
      expect(fs.readFileSync(spectorBinPath, 'utf8')).toBe('spector-standalone-binary-latest');
      // Updated outdated strata via direct checksum-verified binary download
      expect(fs.readFileSync(existingStrataPath, 'utf8')).toBe('strata-standalone-binary-0.13.1');
      expect(fetchedUrls.some((u) => u.includes('Shironim/spector/releases/latest/download/checksums.txt'))).toBe(true);
      expect(fetchedUrls.some((u) => u.includes('Shironim/strata-mcp/releases/download/v0.13.1/checksums.txt'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports multi-harness selection, Antigravity global hooks/MCP notice, and Fase 3 workspace init', async () => {
    expect(parseHarnessChoices('1,2')).toEqual(['antigravity', 'claude-code']);
    expect(parseHarnessChoices('all')).toEqual(['antigravity', 'claude-code', 'codex', 'opencode']);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-multi-harness-'));
    try {
      const initResult = await initializeWorkspace({ cwd: tmpDir, agents: ['antigravity', 'claude-code'] });
      expect(initResult.agents).toEqual(['antigravity', 'claude-code']);
      expect(fs.existsSync(path.join(tmpDir, '.agents/skills/use-verity/SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.claude/skills/use-verity/SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.mcp.json'))).toBe(true);

      const summary = formatInitSummary(tmpDir, initResult);
      expect(summary).toContain('Antigravity Global Scope Notice');
      expect(summary).toContain('.agents/hooks/');
      expect(summary).toContain('~/.gemini/antigravity/mcp_config.json');

      const septumSpec = ENGINE_CATALOG.find((c) => c.engine === 'septum')!;
      const strataSpec = ENGINE_CATALOG.find((c) => c.engine === 'strata')!;
      const openapiSpec = ENGINE_CATALOG.find((c) => c.engine === 'openapi')!;

      const readiness: EngineReadinessEntry[] = [
        {
          engine: 'septum',
          package_name: septumSpec.package_name,
          role: septumSpec.role,
          status: 'needs_init',
          relevant: true,
          relevance_reason: 'Backend detected',
          binary_path: '/usr/local/bin/septum',
          install: septumSpec.install,
        },
        {
          engine: 'strata',
          package_name: strataSpec.package_name,
          role: strataSpec.role,
          status: 'needs_init',
          relevant: true,
          relevance_reason: 'Frontend detected',
          binary_path: '/usr/local/bin/strata',
          install: strataSpec.install,
        },
        {
          engine: 'openapi',
          package_name: openapiSpec.package_name,
          role: openapiSpec.role,
          status: 'ready',
          relevant: true,
          relevance_reason: 'OpenAPI detected',
          binary_path: '/usr/local/bin/openapi-mcp',
          install: openapiSpec.install,
        },
      ];

      const initCalls: Array<{ bin: string; args: string[]; cwd: string }> = [];
      const mockFetch = (async () =>
        new Response(JSON.stringify({ 'dist-tags': { latest: '0.6.0' }, versions: { '0.6.0': {} } }), { status: 200 })) as typeof fetch;

      const changed = await promptAndProvisionEngines(tmpDir, readiness, {
        agents: ['antigravity', 'claude-code'],
        askFn: async () => 'y',
        logFn: () => {},
        updateDeps: {
          fetchFn: mockFetch,
          probeVersionFn: () => '9.9.9',
        },
        runEngineInitFn: (bin, args, cwd) => {
          initCalls.push({ bin, args, cwd });
          return { status: 0 };
        },
      });

      expect(changed).toBe(true);
      expect(initCalls).toContainEqual({
        bin: '/usr/local/bin/septum',
        args: ['init', '--yes', '--harness', 'antigravity,claude'],
        cwd: tmpDir,
      });
      expect(initCalls).toContainEqual({
        bin: '/usr/local/bin/strata',
        args: ['init', '--yes', '--harness', 'antigravity,claude', '--path', tmpDir],
        cwd: tmpDir,
      });
      expect(initCalls.some((c) => c.bin.includes('openapi'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects standalone install channel and verifies SHA-256 during standalone self-update', async () => {
    expect(detectVerityInstallChannel('/usr/local/bin/verity', '/$bunfs/root/verity')).toBe('standalone');
    expect(detectVerityInstallChannel('/usr/local/bin/bun', '/home/u/.bun/install/global/node_modules/@dimassetoid/verity/dist/verity.js')).toBe('bun-global');
    expect(detectVerityInstallChannel('/usr/bin/node', '/usr/lib/node_modules/@dimassetoid/verity/dist/verity.js')).toBe('npm-global');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-self-update-'));
    try {
      const execPath = path.join(tmpDir, 'verity');
      fs.writeFileSync(execPath, 'old-binary');
      const newBytes = Buffer.from('new-standalone-binary-v9.9.9');
      const sha = createHash('sha256').update(newBytes).digest('hex');
      const asset = process.platform === 'win32'
        ? 'verity-windows-x64.exe'
        : `verity-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;

      const mockFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/releases/latest')) {
          return new Response(JSON.stringify({ tag_name: 'v9.9.9' }), { status: 200 });
        }
        if (u.endsWith('/checksums.txt')) {
          return new Response(`${sha}  ${asset}\n`, { status: 200 });
        }
        if (u.endsWith(`/${asset}`)) {
          return new Response(newBytes, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const report = await executeVerityUpdate(
        { check: false },
        {
          execPath,
          entryPath: '/$bunfs/root/verity',
          fetchFn: mockFetch,
        },
      );

      expect(report.verity?.channel).toBe('standalone');
      expect(report.verity?.updated).toBe(true);
      expect(report.verity?.target_version).toBe('9.9.9');
      expect(fs.readFileSync(execPath, 'utf8')).toBe('new-standalone-binary-v9.9.9');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('installEngineFromStandalone downloads binary + checksums.txt, verifies SHA-256, and writes executable atomically', async () => {
    const septumSpec = ENGINE_CATALOG.find((c) => c.engine === 'septum')!;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-engine-standalone-'));
    try {
      const targetPath = path.join(tmpDir, 'septum');
      fs.writeFileSync(targetPath, 'old-septum');
      const newBytes = Buffer.from('verified-septum-v0.7.0');
      const sha = createHash('sha256').update(newBytes).digest('hex');
      const asset = resolveReleaseAssetName('septum', 'linux', 'x64');

      const mockFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u === 'https://github.com/Shironim/septum-mcp/releases/download/v0.7.0/checksums.txt') {
          return new Response(`${sha}  ${asset}\n`, { status: 200 });
        }
        if (u === `https://github.com/Shironim/septum-mcp/releases/download/v0.7.0/${asset}`) {
          return new Response(newBytes, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const res = await installEngineFromStandalone(septumSpec, '0.7.0', {
        fetchFn: mockFetch,
        platform: 'linux',
        arch: 'x64',
        targetPath,
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toContain(sha);
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('verified-septum-v0.7.0');
      if (process.platform !== 'win32') {
        expect(fs.statSync(targetPath).mode & 0o111).toBeGreaterThan(0);
      }
      // No leftover temporary files
      expect(fs.readdirSync(tmpDir)).toEqual(['septum']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('installEngineFromStandalone fails closed on SHA-256 mismatch or missing checksum entry without modifying target', async () => {
    const openapiSpec = ENGINE_CATALOG.find((c) => c.engine === 'openapi')!;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verity-engine-checksum-fail-'));
    try {
      const targetPath = path.join(tmpDir, 'openapi-mcp');
      fs.writeFileSync(targetPath, 'original-openapi-binary');
      const asset = resolveReleaseAssetName('openapi-mcp', 'linux', 'x64');

      // 1. Checksum mismatch
      const mismatchFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/checksums.txt')) {
          return new Response(`${'a'.repeat(64)}  ${asset}\n`, { status: 200 });
        }
        if (u.endsWith(`/${asset}`)) {
          return new Response(Buffer.from('tampered-binary'), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const mismatchRes = await installEngineFromStandalone(openapiSpec, '0.2.5', {
        fetchFn: mismatchFetch,
        platform: 'linux',
        arch: 'x64',
        targetPath,
      });
      expect(mismatchRes.status).toBe(1);
      expect(mismatchRes.stderr).toContain('SHA-256 checksum mismatch');
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('original-openapi-binary');
      expect(fs.readdirSync(tmpDir)).toEqual(['openapi-mcp']);

      // 2. Missing checksum entry
      const missingEntryFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/checksums.txt')) {
          return new Response(`${'b'.repeat(64)}  openapi-mcp-darwin-arm64\n`, { status: 200 });
        }
        return new Response(Buffer.from('should-not-be-written'), { status: 200 });
      }) as typeof fetch;

      const missingRes = await installEngineFromStandalone(openapiSpec, '0.2.5', {
        fetchFn: missingEntryFetch,
        platform: 'linux',
        arch: 'x64',
        targetPath,
      });
      expect(missingRes.status).toBe(1);
      expect(missingRes.stderr).toContain('Checksum entry for openapi-mcp-linux-x64 not found');
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('original-openapi-binary');
      expect(fs.readdirSync(tmpDir)).toEqual(['openapi-mcp']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
