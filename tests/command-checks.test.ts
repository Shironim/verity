import { afterEach, describe, expect, it } from 'bun:test';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateContractGate, readVerificationConfig, runVerification } from '../src/core/verification';
import { findTool } from '../src/mcp/tools';

const roots: string[] = [];
const contract = '.verity/contracts/catalog-search.md';
const cli = join(import.meta.dir, '../src/cli/index.ts');
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'verity-command-checks-'));
  roots.push(root);
  await cp(new URL('./fixtures/verification-project/', import.meta.url), root, { recursive: true });
  await writeFile(join(root, 'src/unimported.ts'), 'export const value = 1;');
  const settings = JSON.parse(await readFile(join(root, '.verity/config.json'), 'utf8'));
  settings.checks = [{ id: 'compile', kind: 'syntax', required: true, inputs: ['src'],
    command: [process.execPath, 'build', 'src/unimported.ts', '--target=bun', '--outdir=build'], timeout_ms: 5_000 }];
  await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
  return { root, settings };
}

describe('command checks and business verification', () => {
  it('blocks a syntax error in a file not imported by green business tests, and restores PASS after repair', async () => {
    const { root } = await fixture();
    expect(await runVerification(contract, root)).toMatchObject({ status: 'PASS', business_status: 'PASS' });
    await writeFile(join(root, 'src/unimported.ts'), 'export const value = ;');
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
    const result = await runVerification(contract, root);
    expect(result).toMatchObject({ status: 'FAIL', business_status: 'PASS' });
    expect(result.checks).toEqual([expect.objectContaining({ id: 'compile', status: 'FAIL', reason_codes: ['CHECK_NONZERO_EXIT'] })]);
    expect(result.required_tests.every((test) => test.status === 'PASSED')).toBe(true);
    const gate = await evaluateContractGate(contract, root);
    expect(gate).toMatchObject({ gate: 'BLOCK', verification: 'FAIL', business_verification: 'PASS', check_status: 'FAIL' });
    expect(gate.reason_codes).toContain('REQUIRED_CHECK_FAILED');
    expect(gate.obligations.every((item) => item.status === 'PASS')).toBe(true);
    await writeFile(join(root, 'src/unimported.ts'), 'export const value = 2;');
    expect(await runVerification(contract, root)).toMatchObject({ status: 'PASS' });
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'ALLOW', check_status: 'PASS' });
  });

  it('retains a business failure when syntax passes and exposes the same gate through CLI and MCP', async () => {
    const { root } = await fixture();
    const sourcePath = join(root, 'src/search.ts');
    await writeFile(sourcePath, (await readFile(sourcePath, 'utf8')).replace('product.tenantId === tenantId && ', ''));
    const result = await runVerification(contract, root);
    expect(result).toMatchObject({ status: 'FAIL', business_status: 'FAIL' });
    expect(result.checks?.[0].status).toBe('PASS');
    const core = await evaluateContractGate(contract, root);
    expect(core).toMatchObject({ gate: 'BLOCK', check_status: 'PASS', business_verification: 'FAIL' });
    const output = Bun.spawnSync([process.execPath, cli, 'gate', 'evaluate', contract], { cwd: root });
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.stdout.toString())).toEqual(core);
    const mcp = await findTool('verity_gate_evaluate')!.handler({ filePath: contract, rootDir: root });
    expect(JSON.parse(mcp.content[0].text)).toEqual(core);
  });

  it('keeps required startup failures and timeouts UNKNOWN without erasing passed business results', async () => {
    const { root, settings } = await fixture();
    for (const [command, reason] of [
      [['/missing/verity-check-executable'], 'CHECK_START_FAILED'],
      [[process.execPath, '-e', 'await Bun.sleep(10000)'], 'CHECK_TIMED_OUT'],
    ] as const) {
      settings.checks[0].command = command;
      settings.checks[0].timeout_ms = 30;
      await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
      const result = await runVerification(contract, root);
      expect(result).toMatchObject({ status: 'UNKNOWN', business_status: 'PASS' });
      expect(result.checks?.[0].reason_codes).toContain(reason);
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN', business_verification: 'PASS', check_status: 'UNKNOWN' });
    }
  });

  it('reports optional check failure without blocking required results, and snapshots directory membership', async () => {
    const { root, settings } = await fixture();
    settings.checks.push({ id: 'optional', kind: 'custom', required: false, inputs: ['src'], command: [process.execPath, '-e', 'process.exit(1)'] });
    await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
    const result = await runVerification(contract, root);
    expect(result.status).toBe('PASS');
    expect(result.checks?.[1]).toMatchObject({ status: 'FAIL', required: false });
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'ALLOW', check_status: 'PASS' });
    await writeFile(join(root, 'src/added.ts'), 'export const added = 1;');
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
  });

  it('blocks omitted or malformed required check evidence and preserves cancellation as uncertainty', async () => {
    const { root, settings } = await fixture();
    const run = await runVerification(contract, root);
    const evidencePath = join(root, run.evidence_path);
    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    delete evidence.checks;
    await writeFile(evidencePath, JSON.stringify(evidence));
    const missing = await evaluateContractGate(contract, root);
    expect(missing).toMatchObject({ gate: 'BLOCK', check_status: 'UNKNOWN' });
    expect(missing.reason_codes).toContain('REQUIRED_CHECK_NOT_RUN');
    evidence.checks = {};
    await writeFile(evidencePath, JSON.stringify(evidence));
    const malformed = await evaluateContractGate(contract, root);
    expect(malformed).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'INVALID' });
    expect(malformed.reason_codes).toContain('EVIDENCE_INVALID');
    settings.checks[0].command = [process.execPath, '-e', 'await Bun.sleep(10000)'];
    await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
    const cancellation = new AbortController();
    const timer = setTimeout(() => cancellation.abort(), 30);
    try {
      const cancelled = await runVerification(contract, root, { signal: cancellation.signal });
      expect(cancelled.status).toBe('UNKNOWN');
      expect(cancelled.checks?.[0].reason_codes).toContain('CHECK_CANCELLED');
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', check_status: 'UNKNOWN' });
    } finally { clearTimeout(timer); }
  });

  it('detects input mutation by a check and never follows input symlinks as valid evidence', async () => {
    const { root, settings } = await fixture();
    settings.checks[0].command = [process.execPath, '-e', 'await Bun.write("src/added.ts", "export const added = 1;")'];
    await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
    const changed = await runVerification(contract, root);
    expect(changed.status).toBe('UNKNOWN');
    expect(changed.input_snapshot?.changed_paths).toContain('src/added.ts');
    await symlink(join(root, 'src/search.ts'), join(root, 'src/linked.ts'));
    const linked = await runVerification(contract, root);
    expect(linked.status).toBe('UNKNOWN');
    expect(linked.input_snapshot?.complete).toBe(false);
  });

  it('validates all check configuration before execution and redacts bounded diagnostics', async () => {
    const { root, settings } = await fixture();
    const original = structuredClone(settings.checks[0]);
    const invalid = [
      [{ ...original, inputs: ['../outside'] }],
      [{ ...original, command: 'bun build src/unimported.ts' }],
      [{ ...original, command: ['bun', '{junit_report}'] }],
      [{ ...original, required: undefined }],
      [original, original],
    ];
    for (const checks of invalid) {
      settings.checks = checks;
      await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
      await expect(readVerificationConfig(root)).rejects.toThrow();
      const rejected = await runVerification(contract, root);
      expect(rejected.status).toBe('UNKNOWN');
      expect(rejected.checks).toBeUndefined();
      expect(rejected.reason_codes).toContain('RUNNER_CONFIG_INVALID');
    }
    settings.checks = [{ ...original, command: [process.execPath, '-e', 'console.log(process.env.CHECK_SECRET);console.log("x".repeat(20000));'], env: { CHECK_SECRET: 'known-secret-value' } }];
    await writeFile(join(root, '.verity/config.json'), JSON.stringify(settings));
    const result = await runVerification(contract, root);
    expect(result.status).toBe('PASS');
    expect(result.checks?.[0].stdout).toContain('[REDACTED]');
    expect(result.checks?.[0].stdout).not.toContain('known-secret-value');
    expect(result.checks?.[0].stdout_truncated).toBe(true);
  });
});
