import { afterEach, describe, expect, it } from 'bun:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assessObligations, readContractCatalog, readFeatureContract } from '../src/core/contracts';
import { discoverProject, discoverWorkspaceTests } from '../src/core/discovery';
import { evaluateContractGate, runVerification } from '../src/core/verification';

const fixtureRoot = new URL('./fixtures/verification-project/', import.meta.url);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'verity-flow-'));
  roots.push(root);
  await cp(fixtureRoot, root, { recursive: true });
  return root;
}

describe('disposable verification project flow', () => {
  it('moves from discovered and NOT_RUN evidence through execution to scoped ALLOW, then blocks a proven regression', async () => {
    const root = await workspace();
    const project = await discoverProject(root);
    const testInventory = await discoverWorkspaceTests(root);
    expect(project.packages.some((item) => item.name === 'verity-delivery-a-fixture')).toBe(true);
    expect(testInventory.tests.packages.flatMap((item) => item.files.flatMap((file) => file.cases))).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'returns matching products case-insensitively', execution_status: 'NOT_RUN', oracle_assessment: 'NOT_ASSESSED' }),
      expect.objectContaining({ name: 'keeps results within the requested tenant', execution_status: 'NOT_RUN' }),
      expect.objectContaining({ name: 'reads tenant products through a catalog adapter', execution_status: 'NOT_RUN' }),
    ]));

    const contractPath = join(root, '.verity/contracts/catalog-search.md');
    const { contract } = readFeatureContract(contractPath, root);
    const catalog = await readContractCatalog(root);
    const before = assessObligations(contract, catalog);
    expect(before.obligations).toEqual(expect.arrayContaining([
      expect.objectContaining({ invariant_id: 'INV-SEARCH', scope_case_id: 'CASE-MATCH', status: 'NOT_RUN' }),
      expect.objectContaining({ invariant_id: 'INV-SEARCH', scope_case_id: 'CASE-TENANT', status: 'NOT_RUN' }),
    ]));

    const execution = await runVerification('.verity/contracts/catalog-search.md', root);
    expect(execution).toMatchObject({ status: 'PASS', evidence_persisted: true });
    const after = assessObligations(contract, catalog, execution);
    expect(after.status).toBe('PASS');
    expect(after.obligations.every((obligation) => obligation.status === 'PASS')).toBe(true);
    const allowed = await evaluateContractGate(contractPath, root);
    expect(allowed).toMatchObject({ gate: 'ALLOW', verification: 'PASS', evidence_freshness: 'CURRENT' });

    const sourcePath = join(root, 'src/search.ts');
    const source = await readFile(sourcePath, 'utf8');
    await writeFile(sourcePath, source.replace(
      "product.tenantId === tenantId && product.name.toLocaleLowerCase('en').includes(normalizedQuery)",
      'product.tenantId === tenantId && product.name.includes(query)',
    ));
    const regressionRun = await runVerification('.verity/contracts/catalog-search.md', root);
    expect(regressionRun.status).toBe('FAIL');
    expect(regressionRun.required_tests.filter((test) => test.status === 'FAILED')).toHaveLength(3);
    const blocked = await evaluateContractGate(contractPath, root);
    expect(blocked.gate).toBe('BLOCK');
    expect(blocked.verification).toBe('FAIL');
    expect(blocked.reason_codes).toContain('REQUIRED_TEST_FAILED');
  });

  it('keeps a skipped required test UNKNOWN and visible after a green runner process', async () => {
    const root = await workspace();
    const testPath = join(root, 'tests/search.test.ts');
    const source = await readFile(testPath, 'utf8');
    await writeFile(testPath, source.replace("test('returns matching products case-insensitively'", "test.skip('returns matching products case-insensitively'"));
    const execution = await runVerification('.verity/contracts/catalog-search.md', root);
    expect(execution).toMatchObject({ status: 'UNKNOWN', runner_exit_code: 0 });
    expect(execution.required_tests).toContainEqual(expect.objectContaining({ id: 'catalog search::returns matching products case-insensitively', status: 'SKIPPED' }));
    const gate = await evaluateContractGate(join(root, '.verity/contracts/catalog-search.md'), root);
    expect(gate).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN' });
    expect(gate.reason_codes).toContain('REQUIRED_TEST_SKIPPED');
  });
});
