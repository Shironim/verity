import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeWorkspace } from '../../src/core/init';
import { detectWorkspaceStack } from '../../src/core/readiness/engine-readiness';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stack-aware workspace detection and starter presets', () => {
  test('detects Go backend_only workspace and generates go-vet + go-test starter checks', async () => {
    const dir = makeTempDir('verity-go-be-');
    writeFileSync(join(dir, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');

    const stack = detectWorkspaceStack(dir);
    expect(stack.profile).toBe('backend_only');
    expect(stack.detectedLanguages).toEqual(['go']);
    expect(stack.hasUiHint).toBe(false);

    const init = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(init.workspaceProfile).toBe('backend_only');
    expect(init.spectorBaseUrlHint).toBeUndefined();
    expect(init.configStarterCreated).toBe(true);

    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; kind: string; command: string[] }>;
    };
    expect(cfg.checks.map((c) => c.id)).toEqual(['go-vet', 'go-test']);
    expect(cfg.checks[1]?.command).toEqual(['go', 'test', './...']);
  });

  test('detects Vite frontend_only workspace and provides spectorBaseUrlHint', async () => {
    const dir = makeTempDir('verity-vite-fe-');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'fe', scripts: { lint: 'eslint .', test: 'vitest run', build: 'vite build' } }),
    );
    writeFileSync(join(dir, 'vite.config.ts'), 'export default {};\n');

    const stack = detectWorkspaceStack(dir);
    expect(stack.profile).toBe('frontend_only');
    expect(stack.uiFramework).toBe('vite');
    expect(stack.detectedLanguages).toEqual(['ts_js']);

    const init = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(init.workspaceProfile).toBe('frontend_only');
    expect(init.spectorBaseUrlHint).toBe('http://localhost:5173');

    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; kind: string }>;
    };
    expect(cfg.checks.map((c) => c.id)).toEqual(['lint', 'test', 'build']);
  });

  test('detects fullstack monorepo (backend/go.mod + web/next) with scoped inputs', async () => {
    const dir = makeTempDir('verity-fullstack-');
    mkdirSync(join(dir, 'backend'), { recursive: true });
    mkdirSync(join(dir, 'web'), { recursive: true });
    writeFileSync(join(dir, 'backend/go.mod'), 'module example.com/api\n');
    writeFileSync(
      join(dir, 'web/package.json'),
      JSON.stringify({ name: 'web', scripts: { typecheck: 'tsc --noEmit', test: 'bun test' } }),
    );
    writeFileSync(join(dir, 'web/next.config.mjs'), 'export default {};\n');

    const stack = detectWorkspaceStack(dir);
    expect(stack.profile).toBe('fullstack');
    expect(stack.uiFramework).toBe('next');
    expect(stack.detectedLanguages.sort()).toEqual(['go', 'ts_js']);

    const init = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(init.workspaceProfile).toBe('fullstack');
    expect(init.spectorBaseUrlHint).toBe('http://localhost:3000');

    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; inputs?: string[]; cwd?: string }>;
    };
    expect(cfg.checks.map((c) => c.id)).toEqual(['web-typecheck', 'web-test', 'backend-go-vet', 'backend-go-test']);
    expect(cfg.checks.find((c) => c.id === 'backend-go-test')?.inputs).toEqual(['backend']);
    expect(cfg.checks.find((c) => c.id === 'web-typecheck')?.inputs).toEqual(['web']);
  });

  test('detects Python and Rust markers for starter checks', async () => {
    const pyDir = makeTempDir('verity-py-');
    writeFileSync(join(pyDir, 'pyproject.toml'), '[project]\nname = "api"\n');
    await initializeWorkspace({ cwd: pyDir, agent: 'antigravity' });
    const pyCfg = JSON.parse(readFileSync(join(pyDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; command: string[] }>;
    };
    expect(pyCfg.checks.map((c) => c.id)).toEqual(['pytest']);

    const rsDir = makeTempDir('verity-rs-');
    writeFileSync(join(rsDir, 'Cargo.toml'), '[package]\nname = "svc"\n');
    await initializeWorkspace({ cwd: rsDir, agent: 'antigravity' });
    const rsCfg = JSON.parse(readFileSync(join(rsDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; command: string[] }>;
    };
    expect(rsCfg.checks.map((c) => c.id)).toEqual(['cargo-test']);
  });

  test('scaffolds backend-prod and fullstack-prod day-one profiles with strict integrity and invariants', async () => {
    const dir = makeTempDir('verity-profile-be-');
    writeFileSync(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.22\n');

    const init = await initializeWorkspace({ cwd: dir, agent: 'antigravity', profile: 'backend-prod' });
    expect(init.profile).toBe('backend-prod');
    expect(init.configStarterCreated).toBe(true);
    expect(init.invariantsStarterCreated).toBe(true);

    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      integrity?: { strict?: boolean; flag_console_log?: boolean };
      checks: Array<{ id: string }>;
    };
    expect(cfg.integrity?.strict).toBe(true);
    expect(cfg.integrity?.flag_console_log).toBe(true);
    expect(cfg.checks.map((c) => c.id)).toContain('go-vet');

    // Re-running init --profile preserves existing files and reports skippedExisting explicitly.
    const rerun = await initializeWorkspace({ cwd: dir, agent: 'antigravity', profile: 'backend-prod' });
    expect(rerun.skippedExisting).toEqual(['.verity/invariants.yml', '.verity/config.json']);

    const inv = readFileSync(join(dir, '.verity/invariants.yml'), 'utf8');
    expect(inv).toContain('INV-BACKEND-OBSERVABILITY');
    expect(inv).toContain('INV-BACKEND-SECURITY-AUTH');
    expect(inv).toContain('INV-MIGRATION-TEST-SYNC');
    expect(inv).not.toContain('INV-UI-LIVE-CHECK');

    const fullDir = makeTempDir('verity-profile-fs-');
    const fsInit = await initializeWorkspace({ cwd: fullDir, agent: 'antigravity', profile: 'fullstack-prod' });
    expect(fsInit.profile).toBe('fullstack-prod');
    const fsInv = readFileSync(join(fullDir, '.verity/invariants.yml'), 'utf8');
    expect(fsInv).toContain('INV-BACKEND-OBSERVABILITY');
    expect(fsInv).toContain('INV-UI-LIVE-CHECK');
  });

  test('detects PHP, Ruby, Java, and C# markers matching Septum languages', async () => {
    const phpDir = makeTempDir('verity-php-');
    writeFileSync(
      join(phpDir, 'composer.json'),
      JSON.stringify({ name: 'acme/app', scripts: { test: 'phpunit' } }),
    );
    const phpStack = detectWorkspaceStack(phpDir);
    expect(phpStack.detectedLanguages).toEqual(['php']);
    await initializeWorkspace({ cwd: phpDir, agent: 'antigravity' });
    const phpCfg = JSON.parse(readFileSync(join(phpDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string }>;
    };
    expect(phpCfg.checks.map((c) => c.id)).toEqual(['composer-test']);

    const rbDir = makeTempDir('verity-rb-');
    writeFileSync(join(rbDir, 'Gemfile'), "source 'https://rubygems.org'\n");
    mkdirSync(join(rbDir, 'spec'), { recursive: true });
    expect(detectWorkspaceStack(rbDir).detectedLanguages).toEqual(['ruby']);
    await initializeWorkspace({ cwd: rbDir, agent: 'antigravity' });
    const rbCfg = JSON.parse(readFileSync(join(rbDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; command: string[] }>;
    };
    expect(rbCfg.checks.map((c) => c.id)).toEqual(['rspec']);

    const javaDir = makeTempDir('verity-java-');
    writeFileSync(join(javaDir, 'pom.xml'), '<project></project>\n');
    expect(detectWorkspaceStack(javaDir).detectedLanguages).toEqual(['java']);
    await initializeWorkspace({ cwd: javaDir, agent: 'antigravity' });
    const javaCfg = JSON.parse(readFileSync(join(javaDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; command: string[] }>;
    };
    expect(javaCfg.checks.map((c) => c.id)).toEqual(['maven-test']);

    const csDir = makeTempDir('verity-cs-');
    writeFileSync(join(csDir, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    expect(detectWorkspaceStack(csDir).detectedLanguages).toEqual(['csharp']);
    await initializeWorkspace({ cwd: csDir, agent: 'antigravity' });
    const csCfg = JSON.parse(readFileSync(join(csDir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; command: string[] }>;
    };
    expect(csCfg.checks.map((c) => c.id)).toEqual(['dotnet-test']);
  });

  test('detects monorepo apps/*, packages/*, and services/* starter checks', async () => {
    const dir = makeTempDir('verity-mono-');
    mkdirSync(join(dir, 'apps/web'), { recursive: true });
    mkdirSync(join(dir, 'apps/api'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
    );
    writeFileSync(
      join(dir, 'apps/web/package.json'),
      JSON.stringify({ name: '@mono/web', scripts: { test: 'vitest run' } }),
    );
    writeFileSync(join(dir, 'apps/api/go.mod'), 'module mono/api\n\ngo 1.23\n');

    await initializeWorkspace({ cwd: dir, agent: 'antigravity', profile: 'fullstack-prod' });
    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; cwd?: string }>;
    };
    const ids = cfg.checks.map((c) => c.id);
    expect(ids.some((id) => id.includes('apps-web') && id.includes('test'))).toBe(true);
    expect(ids.some((id) => id.includes('apps-api') && id.includes('go-test'))).toBe(true);
  });

  test('codex TOML updater preserves subsequent section headers with inline comments', async () => {
    const dir = makeTempDir('verity-codex-toml-');
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(
      join(dir, '.codex/config.toml'),
      [
        '[mcp_servers.verity]',
        'command = "old-verity"',
        'args = ["mcp"]',
        '',
        '[mcp_servers.other] # keep me',
        'command = "other-mcp"',
        '',
      ].join('\n'),
    );

    await initializeWorkspace({ cwd: dir, agent: 'codex' });
    const updated = readFileSync(join(dir, '.codex/config.toml'), 'utf8');
    expect(updated).toContain('command = "verity"');
    expect(updated).toContain('[mcp_servers.other] # keep me');
    expect(updated).toContain('command = "other-mcp"');
  });

  test('rejects invalid init profile', async () => {
    const dir = makeTempDir('verity-profile-bad-');
    await expect(
      initializeWorkspace({ cwd: dir, agent: 'antigravity', profile: 'invalid' as 'backend-prod' }),
    ).rejects.toThrow(/Unsupported init profile/);
  });
});
