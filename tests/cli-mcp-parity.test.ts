import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initializeWorkspace } from '../src/core/init';
import { parseArgs } from '../src/cli/arguments';
import { createMcpServer } from '../src/mcp/server';

const tempDirs: string[] = [];
const cliEntry = resolve(import.meta.dir, '../src/cli/index.ts');

function createGitProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-e2e-v2-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/index.ts'), 'export const ok = true;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Init, CLI, and MCP server v2 parity', () => {
  test('initializeWorkspace installs v2 templates without legacy contracts/', async () => {
    const dir = createGitProject();
    const res = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(res.invariantsStarterCreated).toBe(true);
    expect(res.skillsInstalled).toBe(true);
    expect(existsSync(join(dir, '.verity/contracts'))).toBe(false);
    expect(existsSync(join(dir, '.verity/invariants.yml'))).toBe(true);
    expect(existsSync(join(dir, '.agents/skills/use-verity/SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, '.gemini/mcp_config.json'))).toBe(false);
    expect(res.mcpConfigPath).toBeUndefined();
    expect(res.mcpRegistrationNote).toContain('~/.gemini/antigravity/mcp_config.json');
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.verity/runs/');
    expect(res.engineReadiness.map((e) => e.engine)).toEqual(['septum', 'strata', 'openapi', 'spector']);
  });

  test('CLI and MCP server execute plan -> verify -> record -> dossier cleanly', async () => {
    const dir = createGitProject();
    writeFileSync(join(dir, 'src/Page.vue'), '<template><div>Hi</div></template>\n');

    // Run CLI verify
    const cliVerify = spawnSync(process.execPath, ['run', cliEntry, 'verify', '--root', dir, '--base', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(cliVerify.status).toBe(0);

    // Missing flag value (--base without argument) must fail explicitly rather than falling back to HEAD
    const cliMissingBase = spawnSync(process.execPath, ['run', cliEntry, 'verify', '--root', dir, '--base'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(cliMissingBase.status).toBe(1);
    expect(cliMissingBase.stderr).toContain('INVALID_ARGUMENT');
    const cliRun = JSON.parse(cliVerify.stdout) as { run_id: string; ui_plan: Array<{ route: string }>; gate: { gate: string } };
    expect(cliRun.gate.gate).toBe('ALLOW');
    expect(cliRun.ui_plan.length).toBe(1);

    // Run MCP server over InMemoryTransport
    const server = createMcpServer();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        'verity_dossier',
        'verity_plan',
        'verity_record_evidence',
        'verity_verify',
      ]);

      const planRes = await client.callTool({
        name: 'verity_plan',
        arguments: { rootDir: dir, files: ['src/Page.vue'] },
      });
      expect(planRes.isError).toBeFalsy();

      const verifyRes = await client.callTool({
        name: 'verity_verify',
        arguments: { rootDir: dir, base: 'HEAD' },
      });
      expect(verifyRes.isError).toBeFalsy();
      const mcpRun = JSON.parse((verifyRes.content[0] as { text: string }).text) as { run_id: string };

      const recordRes = await client.callTool({
        name: 'verity_record_evidence',
        arguments: {
          rootDir: dir,
          runId: mcpRun.run_id,
          spector: { route: '<dev-route-for-changed-ui>', status: 'PASS', notes: 'Checked visually' },
        },
      });
      expect(recordRes.isError).toBeFalsy();

      const dossierRes = await client.callTool({
        name: 'verity_dossier',
        arguments: { rootDir: dir, runId: mcpRun.run_id, format: 'markdown' },
      });
      expect(dossierRes.isError).toBeFalsy();
      const md = (dossierRes.content[0] as { text: string }).text;
      expect(md).toContain('# Verity Verification Dossier');
      expect(md).toContain('**PASS**');

      const badArgs = await client.callTool({
        name: 'verity_verify',
        arguments: { unknownFlag: true },
      });
      expect(badArgs.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('parseArgs accepts negative numeric values while rejecting missing values before known flags', () => {
    const withNegative = parseArgs(['record', '--reason', '-1', '--json']);
    expect(withNegative.flags.reason).toBe('-1');
    expect(withNegative.flags.json).toBe(true);

    const missingBeforeFlag = parseArgs(['verify', '--base', '--json']);
    expect(missingBeforeFlag.flags.base).toBe(true);
    expect(missingBeforeFlag.flags.json).toBe(true);
  });
});
