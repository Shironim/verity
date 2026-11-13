import { afterEach, describe, expect, it } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverWorkspaceTests } from '../src/core/discovery';
import { evaluateContractGate, runVerification } from '../src/core/verification';
import { computeDocumentDiff, parseFeatureContract } from '../src/core/contracts';

const roots: string[] = [];
const contract = '.verity/contracts/catalog-search.md';
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() {
  const root = await mkdtemp('/tmp/verity-consistency-');
  roots.push(root);
  await cp(new URL('./fixtures/verification-project/', import.meta.url), root, { recursive: true });
  return root;
}
async function freshness(root: string, expected: 'CURRENT' | 'STALE' | 'INVALID' | 'NOT_RUN') {
  const discovery = await discoverWorkspaceTests(root);
  const feature = discovery.review_context.features.find((item) => item.business_context.feature_id === 'FIXTURE-CATALOG-SEARCH');
  expect(feature?.freshness_status).toBe(expected);
  const gate = await evaluateContractGate(contract, root);
  expect(gate.evidence_freshness).toBe(expected);
  return gate;
}

describe('feature evidence consistency across operations', () => {
  it('invalidates imported test helpers, including execution-changing edits', async () => {
    const root = await workspace();
    const test = join(root, 'tests/search.test.ts');
    const helper = join(root, 'tests/helper.ts');
    await writeFile(helper, 'export const ready = true;');
    await writeFile(test, "import { ready } from './helper';\nif (!ready) throw new Error('helper not ready');\n" + await readFile(test, 'utf8'));
    expect((await runVerification(contract, root)).status).toBe('PASS');
    expect((await freshness(root, 'CURRENT')).gate).toBe('ALLOW');
    await writeFile(helper, 'export const ready = false;');
    expect((await freshness(root, 'STALE')).gate).toBe('BLOCK');
    expect((await runVerification(contract, root)).status).not.toBe('PASS');
  });

  it('uses the same config and environment freshness without requiring SQLite', async () => {
    const root = await workspace();
    expect((await runVerification(contract, root)).status).toBe('PASS');
    await rm(join(root, '.verity/verity.db'));
    expect((await freshness(root, 'CURRENT')).gate).toBe('ALLOW');
    const config = join(root, '.verity/config.json');
    const original = await readFile(config, 'utf8');
    await writeFile(config, original + '\n');
    expect((await freshness(root, 'STALE')).gate).toBe('BLOCK');
    await writeFile(config, original);
    const previous = process.env.VERITY_CONSISTENCY;
    const prevMeta = process.env.ANTIGRAVITY_SOURCE_METADATA;
    try {
      process.env.ANTIGRAVITY_SOURCE_METADATA = '{"stepIndex":999}';
      expect((await freshness(root, 'CURRENT')).gate).toBe('ALLOW');
      process.env.VERITY_CONSISTENCY = 'changed';
      const envStale = await freshness(root, 'STALE');
      expect(envStale.gate).toBe('BLOCK');
      expect(envStale.stale_reasons).toEqual(['EXECUTION_CONTEXT_CHANGED']);
    } finally {
      if (previous === undefined) delete process.env.VERITY_CONSISTENCY;
      else process.env.VERITY_CONSISTENCY = previous;
      if (prevMeta === undefined) delete process.env.ANTIGRAVITY_SOURCE_METADATA;
      else process.env.ANTIGRAVITY_SOURCE_METADATA = prevMeta;
    }
    expect((await freshness(root, 'CURRENT')).gate).toBe('ALLOW');
  });

  it('classifies changed inline and reference link destinations as normative', async () => {
    const source = await readFile(new URL('./fixtures/contracts/explicit-markdown.md', import.meta.url), 'utf8');
    for (const link of ['[decision](https://example.com/a)', '[decision][rule]\n\n[rule]: https://example.com/a']) {
      const [cell, definition] = link.split('\n\n');
      const before = source.replace('sample-decision.md', cell) + (definition ? '\n' + definition + '\n' : '');
      const after = before.replace('https://example.com/a', 'https://example.com/b');
      expect(parseFeatureContract(before).requirements[0].source).toContain('https://example.com/a');
      expect(computeDocumentDiff('feature.md', 'contract', before, after)).toMatchObject({ classification: 'NORMATIVE_CHANGED', requires_reverification: true });
    }
  });

  it('fingerprints declared runner data and detects new files during execution', async () => {
    const root = await workspace();
    await mkdir(join(root, 'fixtures'));
    await writeFile(join(root, 'fixtures/data.json'), '{}');
    const configPath = join(root, '.verity/config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.runner.inputs = ['fixtures'];
    await writeFile(configPath, JSON.stringify(config));
    expect((await runVerification(contract, root)).status).toBe('PASS');
    await writeFile(join(root, 'fixtures/data.json'), '{"changed":true}');
    expect((await freshness(root, 'STALE')).gate).toBe('BLOCK');
    const test = join(root, 'tests/search.test.ts');
    await writeFile(test, "await Bun.write('fixtures/new.json', '{}');\n" + await readFile(test, 'utf8'));
    const run = await runVerification(contract, root);
    expect(run.status).toBe('UNKNOWN');
    expect(run.reason_codes).toContain('INPUT_CHANGED_DURING_RUN');
    expect(run.input_snapshot?.changed_paths).toContain('fixtures/new.json');
  });

  it('excludes its own evidence and SQLite state from a declared workspace input', async () => {
    const root = await workspace();
    const configPath = join(root, '.verity/config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.runner.inputs = ['.'];
    await writeFile(configPath, JSON.stringify(config));
    const run = await runVerification(contract, root);
    expect(run.status).toBe('PASS');
    expect((await freshness(root, 'CURRENT')).gate).toBe('ALLOW');
    expect(run.input_snapshot?.paths.some((path) => path.startsWith('.verity/runs/') || path.startsWith('.verity/verity.db'))).toBe(false);
  });

  it('reports index failure separately while preserving valid published business evidence', async () => {
    const root = await workspace();
    await writeFile(join(root, '.verity/verity.db'), 'not a SQLite database');
    const run = await runVerification(contract, root);
    expect(run).toMatchObject({ status: 'PASS', evidence_persisted: true });
    expect(run.diagnostics).toContainEqual(expect.objectContaining({ code: 'INDEX_SYNC_FAILED' }));
    const saved = JSON.parse(await readFile(join(root, run.evidence_path), 'utf8'));
    expect(saved.status).toBe('PASS');
    const gate = await freshness(root, 'CURRENT');
    expect(gate.gate).toBe('ALLOW');
    expect(gate.diagnostics).toContainEqual(expect.objectContaining({ code: 'INDEX_UNAVAILABLE' }));
  });
});
