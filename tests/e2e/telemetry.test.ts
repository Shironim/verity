import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { runHookCommand } from '../../src/cli/commands/hook';
import { computeWorkspaceIdentity, formatVerityStatsText, VerityTelemetry } from '../../src/core/telemetry/telemetry';
import { createMcpServer } from '../../src/mcp/server';

describe('VerityTelemetry & Ecosystem Stats', () => {
  let root: string;
  let origVerityLogPath: string | undefined;
  let origSpectorLogPath: string | undefined;
  let origOpenApiLogPath: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'verity-telemetry-'));
    origVerityLogPath = process.env.VERITY_LOG_PATH;
    origSpectorLogPath = process.env.SPECTOR_LOG_PATH;
    origOpenApiLogPath = process.env.OPENAPI_MCP_LOG_PATH;
    delete process.env.VERITY_LOG_PATH;
    delete process.env.SPECTOR_LOG_PATH;
    delete process.env.OPENAPI_MCP_LOG_PATH;
    mkdirSync(join(root, '.verity/runs'), { recursive: true });
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
    writeFileSync(join(root, '.gitignore'), '.verity/runs/\n.verity/locks/\n.verity/verity.log*\n');
    writeFileSync(join(root, '.verity/invariants.yml'), 'exempt_paths:\n  - "**/*.md"\ninvariants:\n  - id: INV-PAY\n    paths: ["src/payments/**"]\n    rule: "Protect payments"\n    severity: blocking\n');
    mkdirSync(join(root, 'src/payments'), { recursive: true });
    writeFileSync(join(root, 'src/payments/charge.ts'), 'export const charge = () => 1;\n');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
  });

  afterEach(() => {
    if (origVerityLogPath === undefined) delete process.env.VERITY_LOG_PATH;
    else process.env.VERITY_LOG_PATH = origVerityLogPath;
    if (origSpectorLogPath === undefined) delete process.env.SPECTOR_LOG_PATH;
    else process.env.SPECTOR_LOG_PATH = origSpectorLogPath;
    if (origOpenApiLogPath === undefined) delete process.env.OPENAPI_MCP_LOG_PATH;
    else process.env.OPENAPI_MCP_LOG_PATH = origOpenApiLogPath;
    rmSync(root, { recursive: true, force: true });
  });

  it('records MCP tool calls and hook evaluations into .verity/verity.log', async () => {
    const server = createMcpServer();
    const handler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
    const planRes = await handler({
      method: 'tools/call',
      params: { name: 'verity_plan', arguments: { workspace_path: root, files: ['src/payments/charge.ts'] } },
    });
    expect(planRes.isError).toBeUndefined();

    // Also evaluate pre-edit hook and verify-gate hook on clean diff
    await runHookCommand({
      subcommand: 'pre-edit',
      mode: 'claude',
      rootDir: root,
      payload: { tool_name: 'Edit', tool_input: { file_path: 'src/payments/charge.ts' } },
    });
    await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'git',
      rootDir: root,
      payload: {},
    });

    const logPath = join(root, '.verity/verity.log');
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ server: 'verity', event: 'tool_call_completed', tool: 'verity_plan', status: 'success' });
    expect(lines[1]).toMatchObject({ server: 'verity', event: 'hook_evaluated', tool: 'hook:pre-edit', status: 'warn', domain: { matched_invariants: 1 } });
    expect(lines[2]).toMatchObject({ server: 'verity', event: 'hook_evaluated', tool: 'hook:verify-gate', status: 'allow', domain: { code: 'CLEAN_DIFF' } });

    await server.close();
  });

  it('aggregates sibling MCP logs and .verity/runs into ecosystem summary and CLI stats', () => {
    mkdirSync(join(root, '.strata'), { recursive: true });
    writeFileSync(
      join(root, '.strata/strata.log'),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        server: 'strata',
        event: 'tool_call_completed',
        tool: 'read_slice',
        duration_ms: 14,
        status: 'success',
        metrics: { bytes_out: 400, source_bytes: 4000 },
        bloat_alert: false,
      })}\n`,
    );

    const spectorLog = join(root, 'ext-spector.log');
    const openapiLog = join(root, 'ext-openapi.log');
    process.env.SPECTOR_LOG_PATH = spectorLog;
    process.env.OPENAPI_MCP_LOG_PATH = openapiLog;
    const identity = computeWorkspaceIdentity(root);

    writeFileSync(
      spectorLog,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        server: 'spector',
        event: 'tool_call_completed',
        tool: 'spector_diagnose',
        duration_ms: 210,
        status: 'success',
        workspace_id: identity.workspace_id,
        metrics: { bytes_out: 1800 },
        bloat_alert: false,
      })}\n`,
    );
    writeFileSync(
      openapiLog,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        server: 'openapi-mcp',
        event: 'tool_call_completed',
        tool: 'openapi_query',
        duration_ms: 19,
        status: 'success',
        workspace_id: identity.workspace_id,
        metrics: { bytes_out: 300, source_bytes: 3000 },
        bloat_alert: false,
      })}\n`,
    );

    writeFileSync(
      join(root, '.verity/runs/latest.json'),
      JSON.stringify({ schema: 'verity.latest.v1', run_id: 'run-1', created_at: new Date().toISOString() }),
    );
    writeFileSync(
      join(root, '.verity/runs/run-1.json'),
      JSON.stringify({
        schema: 'verity.run.v2',
        run_id: 'run-1',
        created_at: new Date().toISOString(),
        gate: {
          gate: 'ALLOW',
          verification: 'PASS',
          waived_findings: [{ finding: { id: 'integrity:bypass:src/a.ts' }, waiver: { source: 'auto_waiver' } }],
          warnings: [{ code: 'ENV_CONFIG_DRIFT' }],
        },
        spector_evidence: [{ route: '/', status: 'PASS' }],
        layers: [
          { engine: 'spector', status: 'PASS', duration_ms: 120, findings: [] },
          { engine: 'checks', status: 'PASS', duration_ms: 30, findings: [], metadata: { checks: [{ id: 'unit', status: 'PASS' }] } },
        ],
      }),
    );
    writeFileSync(
      join(root, '.verity/runs/run-2.json'),
      JSON.stringify({
        schema: 'verity.run.v2',
        run_id: 'run-2',
        created_at: new Date().toISOString(),
        gate: {
          gate: 'BLOCK',
          verification: 'FAIL',
          unwaived_blocking: [{ code: 'TYPE_OR_LINT_BYPASS_ADDED' }],
        },
        spector_evidence: [],
        layers: [
          { engine: 'septum', status: 'FAIL', duration_ms: 50, findings: [] },
          { engine: 'spector', status: 'WARN', duration_ms: 0, findings: [] },
          { engine: 'checks', status: 'FAIL', duration_ms: 40, findings: [], metadata: { checks: [{ id: 'unit', status: 'FAIL' }] } },
        ],
      }),
    );

    const summary = VerityTelemetry.summarizeEcosystem(root);
    expect(summary.verificationLedger).toMatchObject({
      totalRuns: 2,
      allowRuns: 1,
      blockRuns: 1,
      spectorRecordedRuns: 1,
      engineFailureCounts: { septum: 1, checks: 1 },
      topWaivedRules: [{ finding_id: 'integrity:bypass:src/a.ts', count: 1, sources: ['auto_waiver'] }],
      topBlockingCodes: [{ code: 'TYPE_OR_LINT_BYPASS_ADDED', count: 1 }],
      topWarningCodes: [{ code: 'ENV_CONFIG_DRIFT', count: 1 }],
      flakyChecks: [{ id: 'unit', pass_count: 1, fail_count: 1 }],
    });
    const strata = summary.siblings.find((s) => s.server === 'strata')!;
    const spector = summary.siblings.find((s) => s.server === 'spector')!;
    const openapi = summary.siblings.find((s) => s.server === 'openapi-mcp')!;
    expect(strata.contextSavingsPercent).toBe(90);
    expect(spector.calls).toBe(1);
    expect(openapi.contextSavingsPercent).toBe(90);
    expect(formatVerityStatsText(summary)).toContain('Verity Ecosystem Observability');

    const cliOut = execFileSync('bun', ['run', resolve(import.meta.dir, '../../src/cli/index.ts'), 'stats', '--root', root, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, SPECTOR_LOG_PATH: spectorLog, OPENAPI_MCP_LOG_PATH: openapiLog },
    });
    const parsed = JSON.parse(cliOut);
    expect(parsed.verificationLedger.totalRuns).toBe(2);
    expect(parsed.siblings.find((s: any) => s.server === 'strata').calls).toBe(1);
  });
});
