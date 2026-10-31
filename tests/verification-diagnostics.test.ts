import { afterEach, describe, expect, it } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { evaluateContractGate, runVerification } from '../src/core/verification';
import { findTool } from '../src/mcp/tools';

const roots: string[] = [];
const cliEntry = process.env.VERITY_TEST_CLI ?? fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'verity-diagnostics-'));
  roots.push(root);
  await cp(new URL('./fixtures/verification-project/', import.meta.url), root, { recursive: true });
  return { root, contractPath: join(root, '.verity/contracts/catalog-search.md') };
}

describe('verification diagnostics', () => {
  for (const mode of ['skipped', 'missing', 'failed', 'nonzero', 'suite-error'] as const) {
    it(`preserves passed obligations alongside ${mode} evidence across CLI and MCP`, async () => {
      const { root, contractPath } = await workspace();
      const testsPath = join(root, 'tests/search.test.ts');
      if (mode === 'skipped') {
        await writeFile(testsPath, (await readFile(testsPath, 'utf8')).replace("test('returns matching", "test.skip('returns matching"));
      } else if (mode === 'missing') {
        await writeFile(contractPath, (await readFile(contractPath, 'utf8')).replace('catalog search::returns matching products case-insensitively', 'catalog search::missing case'));
      } else if (mode === 'failed') {
        await writeFile(testsPath, (await readFile(testsPath, 'utf8')).replace("toEqual(['P-1', 'P-2'])", "toEqual(['incorrect'])"));
      } else {
        const configPath = join(root, '.verity/config.json');
        const config = JSON.parse(await readFile(configPath, 'utf8'));
        const names = ['returns matching products case-insensitively', 'keeps results within the requested tenant', 'reads tenant products through a catalog adapter'];
        const xml = `<testsuites><testsuite>${mode === 'suite-error' ? '<error message="setup failed"/>' : ''}${names.map((name) => `<testcase classname="catalog search" name="${name}"/>`).join('')}</testsuite></testsuites>`;
        config.runner.command = [process.execPath, '-e', `await Bun.write(process.argv[1], ${JSON.stringify(xml)}); process.exitCode = ${mode === 'nonzero' ? 3 : 0};`, '{junit_report}'];
        await writeFile(configPath, JSON.stringify(config));
      }
      const execution = await runVerification(contractPath, root);
      expect(execution.status).toBe(mode === 'failed' ? 'FAIL' : 'UNKNOWN');
      expect(execution.required_tests.filter((test) => test.status === 'PASSED')).toHaveLength(mode === 'nonzero' || mode === 'suite-error' ? 3 : 2);
      const gate = await evaluateContractGate(contractPath, root);
      expect(gate).toMatchObject({ gate: 'BLOCK', verification: mode === 'failed' ? 'FAIL' : 'UNKNOWN', evidence_freshness: 'CURRENT' });
      expect(gate.obligations.find((item) => item.scope_case_id === 'CASE-TENANT')).toMatchObject({ status: 'PASS', reason_codes: [] });
      const reason = { skipped: 'REQUIRED_TEST_SKIPPED', missing: 'REQUIRED_TEST_NOT_FOUND', failed: 'REQUIRED_TEST_FAILED', nonzero: 'RUNNER_NONZERO_EXIT', 'suite-error': 'JUNIT_SUITE_ERROR' }[mode];
      expect(gate.reason_codes).toContain(reason);
      if (mode !== 'missing') expect(gate.reason_codes).not.toContain('REQUIRED_TEST_NOT_FOUND');
      expect(gate.obligations.find((item) => item.scope_case_id === 'CASE-MATCH')?.status).toBe(mode === 'failed' ? 'FAIL' : mode === 'skipped' || mode === 'missing' ? 'UNKNOWN' : 'PASS');
      const cli = Bun.spawnSync([process.execPath, cliEntry, 'gate', 'evaluate', contractPath], { cwd: root });
      expect(cli.exitCode).toBe(mode === 'failed' ? 1 : 2);
      expect(JSON.parse(cli.stdout.toString())).toEqual(gate);
      const mcp = await findTool('verity_gate_evaluate')!.handler({ filePath: contractPath, rootDir: root });
      expect(mcp.isError).toBeUndefined();
      expect(JSON.parse(mcp.content[0].text)).toEqual(gate);
    });
  }

  it('blocks unexplained UNKNOWN execution without inventing missing tests', async () => {
    const { root, contractPath } = await workspace();
    const execution = await runVerification(contractPath, root);
    const evidencePath = join(root, execution.evidence_path);
    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    evidence.status = evidence.business_status = 'UNKNOWN';
    evidence.reason_codes = [];
    await writeFile(evidencePath, JSON.stringify(evidence));
    const gate = await evaluateContractGate(contractPath, root);
    expect(gate).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN' });
    expect(gate.reason_codes).toContain('EXECUTION_UNKNOWN');
    expect(gate.obligations.every((item) => item.status === 'PASS')).toBe(true);
    expect(gate.reason_codes).not.toContain('REQUIRED_TEST_NOT_FOUND');
  });

  it('rejects malformed execution status before assessing passed evidence', async () => {
    const { root, contractPath } = await workspace();
    const execution = await runVerification(contractPath, root);
    const evidencePath = join(root, execution.evidence_path);
    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    evidence.status = 'green';
    await writeFile(evidencePath, JSON.stringify(evidence));
    const gate = await evaluateContractGate(contractPath, root);
    expect(gate).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN', evidence_freshness: 'INVALID' });
    expect(gate.reason_codes).toContain('EVIDENCE_INVALID');
  });

  it('reports rejected domain paths and parser errors alongside DOMAIN_NOT_FOUND', async () => {
    const { root, contractPath } = await workspace();
    const domainPath = join(root, '.verity/domains/catalog.md');
    // Remove the real domain before introducing a malformed replacement.
    await rm(join(root, '.verity/domains'), { recursive: true });
    await mkdir(join(root, '.verity/domains'));
    await writeFile(domainPath, '---\ndomain_id: fixture-catalog\n---\n');
    const gate = await evaluateContractGate(contractPath, root);
    expect(gate.reason_codes).toContain('DOMAIN_NOT_FOUND');
    expect(gate.catalog_diagnostics).toContainEqual(expect.objectContaining({
      code: 'DOMAIN_INVALID', file_path: domainPath,
      message: expect.stringContaining("'domain_schema'"),
    }));
    expect(gate.catalog_diagnostics.find((item) => item.code === 'DOMAIN_INVALID')?.message).toContain('.verity/domains/domain-template.md');
    const cli = Bun.spawnSync([process.execPath, cliEntry, 'gate', 'evaluate', contractPath], { cwd: root });
    expect(cli.exitCode).toBe(2);
    expect(JSON.parse(cli.stdout.toString())).toEqual(gate);
    const mcp = await findTool('verity_gate_evaluate')!.handler({ filePath: contractPath, rootDir: root });
    expect(JSON.parse(mcp.content[0].text)).toEqual(gate);
  });

  it('does not block a valid contract because an unrelated domain is malformed', async () => {
    const { root, contractPath } = await workspace();
    await writeFile(join(root, '.verity/domains/unrelated.md'), 'invalid domain');
    expect((await runVerification(contractPath, root)).status).toBe('PASS');
    const gate = await evaluateContractGate(contractPath, root);
    expect(gate).toMatchObject({ gate: 'ALLOW', verification: 'PASS' });
    expect(gate.catalog_diagnostics.some((item) => item.code === 'DOMAIN_INVALID')).toBe(true);
  });
});
