import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initializeWorkspace } from '../../src/core/init';
import { parseArgs } from '../../src/cli/arguments';
import { createMcpServer } from '../../src/mcp/server';
import { formatCompactRunResult, formatSummaryRunResult } from '../../src/mcp/tools';
import { RUN_SCHEMA, type VerityRunRecord } from '../../src/core/verification/evidence-store';

const tempDirs: string[] = [];
const cliEntry = resolve(import.meta.dir, '../../src/cli/index.ts');
let origVerityLogPath: string | undefined;

beforeEach(() => {
  origVerityLogPath = process.env.VERITY_LOG_PATH;
  const logDir = mkdtempSync(join(tmpdir(), 'verity-parity-log-'));
  tempDirs.push(logDir);
  process.env.VERITY_LOG_PATH = join(logDir, 'verity.log');
});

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
  if (origVerityLogPath === undefined) delete process.env.VERITY_LOG_PATH;
  else process.env.VERITY_LOG_PATH = origVerityLogPath;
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
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [{ id: 'runtime-check', kind: 'custom', required: true, command: [process.execPath, '--version'] }],
      }),
    );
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
      const verifyTool = listed.tools.find((t) => t.name === 'verity_verify');
      expect((verifyTool?.inputSchema as any)?.properties?.candidate?.description).toContain('staged');
      expect(verifyTool?.description).toContain('ui_plan');

      const recordTool = listed.tools.find((t) => t.name === 'verity_record_evidence');
      const spectorProps = (recordTool?.inputSchema as any)?.properties?.spector?.properties;
      expect((recordTool?.inputSchema as any)?.properties?.spector?.required).toEqual(['route', 'status']);
      expect(spectorProps?.route).toBeDefined();
      expect(spectorProps?.planned_route?.type).toBe('string');
      expect(spectorProps?.failed_requests?.items?.type).toBe('object');
      expect(spectorProps?.layout_issues?.items?.type).toBe('object');
      expect(spectorProps?.a11y_issues?.items?.type).toBe('object');

      const promptsList = await client.listPrompts();
      expect(promptsList.prompts.map((p) => p.name).sort()).toEqual([
        'plan-safe-change',
        'record-ui-evidence',
        'verify-before-commit',
      ]);
      const promptRes = await client.getPrompt({ name: 'verify-before-commit', arguments: { candidate: 'staged' } });
      expect(JSON.stringify(promptRes.messages)).toContain('verity_verify');

      const planRes = await client.callTool({
        name: 'verity_plan',
        arguments: { workspace_path: dir, files: ['src/Page.vue'] },
      });
      expect(planRes.isError).toBeFalsy();

      const verifyRes = await client.callTool({
        name: 'verity_verify',
        arguments: { workspace_path: dir, base: 'HEAD' },
      });
      expect(verifyRes.isError).toBeFalsy();
      const mcpRun = JSON.parse((verifyRes.content[0] as { text: string }).text) as {
        run_id: string;
        changed_files_count: number;
        changed_files_sample: string[];
      };
      expect(mcpRun.changed_files_count).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(mcpRun.changed_files_sample)).toBe(true);

      const barePlaceholderRes = await client.callTool({
        name: 'verity_record_evidence',
        arguments: {
          workspace_path: dir,
          run_id: mcpRun.run_id,
          spector: {
            route: '<dev-route-for-changed-ui>',
            status: 'PASS',
            notes: 'Checked visually',
          },
        },
      });
      expect(barePlaceholderRes.isError).toBe(true);

      const recordRes = await client.callTool({
        name: 'verity_record_evidence',
        arguments: {
          workspace_path: dir,
          run_id: mcpRun.run_id,
          spector: {
            route: 'http://localhost:3000/page',
            planned_route: '<dev-route-for-changed-ui>',
            status: 'PASS',
            failed_requests: [],
            layout_issues: [],
            a11y_issues: [],
            screenshot_paths: ['artifacts/page.png'],
            notes: 'Checked visually',
          },
        },
      });
      expect(recordRes.isError).toBeFalsy();

      const dossierRes = await client.callTool({
        name: 'verity_dossier',
        arguments: { workspace_path: dir, run_id: mcpRun.run_id, format: 'markdown' },
      });
      expect(dossierRes.isError).toBeFalsy();
      const md = (dossierRes.content[0] as { text: string }).text;
      expect(md).toContain('# Verity Verification Dossier');
      expect(md).toContain('**PASS**');
      expect(md).toContain('http://localhost:3000/page');

      const badArgs = await client.callTool({
        name: 'verity_verify',
        arguments: { unknownFlag: true },
      });
      expect(badArgs.isError).toBe(true);

      const badEngine = await client.callTool({
        name: 'verity_verify',
        arguments: { workspace_path: dir, engines: ['unknown_engine'] },
      });
      expect(badEngine.isError).toBe(true);
      const badEngineText = (badEngine.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(badEngineText).toContain('INVALID_ARGUMENT');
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

    const jsonWithPositional = parseArgs(['init', '--json', '/tmp/demo']);
    expect(jsonWithPositional.flags.json).toBe(true);
    expect(jsonWithPositional.positional).toEqual(['init', '/tmp/demo']);
  });

  test('initializeWorkspace auto-detects starter checks from package.json without overwriting existing config', async () => {
    const dir = createGitProject();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: { typecheck: 'tsc --noEmit', test: 'bun test', build: 'bun build ./src/index.ts' },
      }),
    );
    writeFileSync(join(dir, 'bun.lock'), '');

    const res = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(res.configStarterCreated).toBe(true);
    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; kind: string; required: boolean; command: string[] }>;
    };
    expect(cfg.checks.map((c) => c.id)).toEqual(['typecheck', 'test', 'build']);
    expect(cfg.checks[0]?.command).toEqual(['bun', 'run', 'typecheck']);
    expect(cfg.checks[2]?.required).toBe(false);

    // Existing .verity/config.json must never be overwritten on re-init
    writeFileSync(join(dir, '.verity/config.json'), JSON.stringify({ checks: [] }));
    const res2 = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(res2.configStarterCreated).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')).checks).toEqual([]);
  });

  test('initializeWorkspace detects subdirectory starter checks (e.g. web/) with cwd', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, 'web'), { recursive: true });
    writeFileSync(
      join(dir, 'web/package.json'),
      JSON.stringify({
        name: 'web-app',
        scripts: { typecheck: 'nuxt typecheck', test: 'node --test' },
      }),
    );

    const res = await initializeWorkspace({ cwd: dir, agent: 'antigravity' });
    expect(res.configStarterCreated).toBe(true);
    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      checks: Array<{ id: string; cwd?: string; command: string[] }>;
    };
    expect(cfg.checks.map((c) => c.id)).toEqual(['web-typecheck', 'web-test']);
    expect(cfg.checks[0]?.cwd).toBe('web');
    expect(cfg.checks[0]?.command).toEqual(['npm', 'run', 'typecheck']);
  });

  test('verity_verify compact and summary modes trim related_files and ui_plan source_files to 5 items', async () => {
    const manyFiles = Array.from({ length: 12 }, (_, i) => `web/app/components/Comp${i}.vue`);
    const sampleRecord: VerityRunRecord = {
      schema: RUN_SCHEMA,
      run_id: '44444444-4444-4444-8444-444444444444',
      verity_version: '1.0.0',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      workspace_root: '/tmp/demo',
      base_ref: 'HEAD',
      base_sha: 'a'.repeat(40),
      candidate: 'staged',
      candidate_sha: null,
      diff_fingerprint: 'b'.repeat(64),
      changed_files: manyFiles.map((path) => ({ path, status: 'M', added_lines: 1, removed_lines: 0 })),
      matched_invariants: [],
      layers: [
        {
          engine: 'spector',
          status: 'WARN',
          duration_ms: 0,
          findings: [
            {
              id: 'spector:pending:/belajar',
              engine: 'spector',
              severity: 'warning',
              code: 'UI_VERIFICATION_PENDING',
              title: 'Route pending',
              file: manyFiles[0],
              related_files: manyFiles,
              detail: 'Verify in Spector',
            },
          ],
          limitations: [],
        },
      ],
      correlated_findings: [],
      ui_plan: [
        {
          route: '/belajar',
          source_files: manyFiles,
          suggested_checks: ['spector_diagnose'],
          reason: 'Affected route',
        },
      ],
      spector_evidence: [],
      waivers: [],
      gate: {
        gate: 'ALLOW',
        verification: 'PASS',
        enforcement: 'advisory',
        unwaived_blocking: [],
        warnings: [
          {
            id: 'spector:pending:/belajar',
            engine: 'spector',
            severity: 'warning',
            code: 'UI_VERIFICATION_PENDING',
            title: 'Route pending',
            file: manyFiles[0],
            related_files: manyFiles,
            detail: 'Verify in Spector',
          },
        ],
        waived_findings: [],
        failed_engines: [],
        unknown_engines: [],
        skipped_engines: [],
        limitations: [],
      },
      evidence_path: '.verity/runs/44444444-4444-4444-8444-444444444444.json',
    };

    const compact = formatCompactRunResult(sampleRecord, 'compact') as any;
    expect(compact.ui_plan[0].source_files.length).toBe(5);
    expect(compact.ui_plan[0].source_files_count).toBe(12);
    expect(compact.gate.warnings[0].related_files.length).toBe(5);
    expect(compact.gate.warnings[0].related_files_count).toBe(12);

    const summary = formatSummaryRunResult(sampleRecord);
    expect(summary.run_id).toBe(sampleRecord.run_id);
    expect(summary.gate.gate).toBe('ALLOW');
    expect(summary.gate.warnings_count).toBe(1);
    expect(summary.ui_plan[0]?.source_files.length).toBe(5);
    expect((summary.warnings_summary[0] as any).related_files).toBeUndefined();

    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [{ id: 'runtime-check', kind: 'custom', required: true, command: [process.execPath, '--version'] }],
      }),
    );
    writeFileSync(join(dir, 'src/Page.vue'), '<template><div>Hi</div></template>\n');
    const cliSummary = spawnSync(process.execPath, ['run', cliEntry, 'verify', '--root', dir, '--summary', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(cliSummary.status).toBe(0);
    const parsedSummary = JSON.parse(cliSummary.stdout);
    expect(parsedSummary.gate.warnings_count).toBeDefined();
    expect(parsedSummary.changed_files_sample).toBeUndefined();

    const server = createMcpServer();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const mcpSummary = await client.callTool({
        name: 'verity_verify',
        arguments: { workspace_path: dir, verbosity: 'summary', tier: 'fast' },
      });
      expect(mcpSummary.isError).toBeFalsy();
      const parsedMcp = JSON.parse((mcpSummary.content[0] as { text: string }).text);
      expect(parsedMcp.gate.warnings_count).toBeDefined();
      expect(parsedMcp.tier).toBe('fast');
      expect(parsedMcp.changed_files_sample).toBeUndefined();

      const planRes = await client.callTool({
        name: 'verity_plan',
        arguments: { workspace_path: dir, files: ['src/app.ts'] },
      });
      expect(planRes.isError).toBeFalsy();
      const parsedPlan = JSON.parse((planRes.content[0] as { text: string }).text);
      expect(parsedPlan.agent_guidance).toBeDefined();
      expect(parsedPlan.agent_guidance.diff_profile).toBe('backend_only');
      expect(Array.isArray(parsedPlan.agent_guidance.next_actions)).toBe(true);

      const invalidTierRes = await client.callTool({
        name: 'verity_verify',
        arguments: { workspace_path: dir, tier: 'turbo' },
      });
      expect(invalidTierRes.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
