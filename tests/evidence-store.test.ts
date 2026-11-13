import { afterEach, describe, expect, it } from 'bun:test';
import { cp, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateContractGate, runVerification } from '../src/core/verification';
import { featureEvidencePrefix, publishEvidence } from '../src/core/verification/evidence-store';

const roots: string[] = [];
const contract = '.verity/contracts/catalog-search.md';
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'verity-evidence-store-')); roots.push(root);
  await cp(new URL('./fixtures/verification-project/', import.meta.url), root, { recursive: true });
  return root;
}
describe('versioned evidence store and execution identity', () => {
  it('blocks inherited environment drift and cannot resurrect an old PASS by touching its file', async () => {
    const root = await workspace();
    const path = join(root, 'src/search.ts');
    await writeFile(path, (await readFile(path, 'utf8')).replace("const normalizedQuery = query.trim().toLocaleLowerCase('en');", "if (process.env.VERITY_STORE_MODE === 'changed') return [];\n  const normalizedQuery = query.trim().toLocaleLowerCase('en');"));
    const previous = process.env.VERITY_STORE_MODE;
    try {
      process.env.VERITY_STORE_MODE = 'baseline';
      const pass = await runVerification(contract, root);
      expect(pass.status).toBe('PASS');
      expect((await evaluateContractGate(contract, root)).gate).toBe('ALLOW');
      process.env.VERITY_STORE_MODE = 'changed';
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
      const fail = await runVerification(contract, root);
      expect(fail.status).toBe('FAIL');
      const old = join(root, pass.evidence_path);
      await utimes(old, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', verification: 'FAIL', evidence_freshness: 'CURRENT' });
    } finally { if (previous === undefined) delete process.env.VERITY_STORE_MODE; else process.env.VERITY_STORE_MODE = previous; }
  });
  it('ignores pending and unrelated corrupt files but blocks a corrupt record in the selected feature scope', async () => {
    const root = await workspace(); const run = await runVerification(contract, root);
    const directory = join(root, '.verity/runs');
    await writeFile(join(directory, 'unrelated.json'), '{interrupted');
    await writeFile(join(directory, featureEvidencePrefix(run.feature_id!) + 'unfinished.pending'), '{interrupted');
    expect((await evaluateContractGate(contract, root)).gate).toBe('ALLOW');
    await writeFile(join(directory, featureEvidencePrefix(run.feature_id!) + 'corrupt.json'), '{interrupted');
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'INVALID' });
  });
  it.each(['evidence_schema', 'execution_context', 'input_snapshot'])('rejects legacy or missing %s without falling back to an older PASS', async (field) => {
    const root = await workspace(); const run = await runVerification(contract, root);
    const path = join(root, run.evidence_path); const record = JSON.parse(await readFile(path, 'utf8'));
    delete record[field]; await writeFile(path, JSON.stringify(record));
    expect((await evaluateContractGate(contract, root)).gate).toBe('BLOCK');
  });
  it.each(['evaluation_revision', 'verity_version', 'bun_version'])('invalidates incompatible %s', async (field) => {
    const root = await workspace(); const run = await runVerification(contract, root);
    const path = join(root, run.evidence_path); const record = JSON.parse(await readFile(path, 'utf8'));
    record.execution_context[field] = 'incompatible';
    if (field !== 'evaluation_revision') record[field] = 'incompatible';
    await writeFile(path, JSON.stringify(record));
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
  });
  it('validates persisted snapshot shapes and dates rather than trusting TypeScript types', async () => {
    const root = await workspace(); const run = await runVerification(contract, root);
    const path = join(root, run.evidence_path); const original = JSON.parse(await readFile(path, 'utf8'));
    for (const mutate of [
      (row: any) => { row.input_snapshot.paths = 'not-an-array'; },
      (row: any) => { row.input_snapshot.after_sha256 = null; },
      (row: any) => { row.completed_at = 'not-a-date'; },
      (row: any) => { row.completed_at = '2000-01-01T00:00:00.000Z'; },
      (row: any) => { row.verity_version = 'contradictory-metadata'; },
      (row: any) => { row.required_tests.push(row.required_tests[0]); },
    ]) {
      const row = structuredClone(original); mutate(row); await writeFile(path, JSON.stringify(row));
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'INVALID' });
    }
  });
  it('fingerprints effective command overrides without persisting environment values', async () => {
    const root = await workspace(); const configPath = join(root, '.verity/config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.runner.env.VERITY_STORE_OVERRIDE = 'fixed-command-value';
    await writeFile(configPath, JSON.stringify(config));
    const previous = process.env.VERITY_STORE_OVERRIDE;
    try {
      process.env.VERITY_STORE_OVERRIDE = 'parent-value-one';
      const run = await runVerification(contract, root);
      process.env.VERITY_STORE_OVERRIDE = 'parent-value-two';
      expect((await evaluateContractGate(contract, root)).gate).toBe('ALLOW');
      const saved = await readFile(join(root, run.evidence_path), 'utf8');
      expect(saved).not.toContain('fixed-command-value');
      expect(saved).not.toContain('parent-value-one');
    } finally { if (previous === undefined) delete process.env.VERITY_STORE_OVERRIDE; else process.env.VERITY_STORE_OVERRIDE = previous; }
  });
  it('publishes complete JSON atomically and never exposes pending files as committed records', async () => {
    const root = await workspace(); const run = await runVerification(contract, root);
    const target = join(root, '.verity/runs/publication.json');
    await publishEvidence(target, run);
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual(run);
    await expect(publishEvidence(target, { ...run, status: 'FAIL' })).rejects.toThrow();
    expect(JSON.parse(await readFile(target, 'utf8')).status).toBe(run.status);
    expect((await readdir(join(root, '.verity/runs'))).filter((name) => name.endsWith('.pending'))).toEqual([]);
  });

  it('validates md_snapshots shapes fail-closed and falls back to strict raw SHA check when omitted', async () => {
    const root = await workspace();
    const run = await runVerification(contract, root);
    const evidencePath = join(root, run.evidence_path);
    const original = JSON.parse(await readFile(evidencePath, 'utf8'));

    // Tampered md_snapshots shape must fail-closed as INVALID
    for (const mutate of [
      (row: any) => { row.md_snapshots = 'corrupt'; },
      (row: any) => { row.md_snapshots[contract].normative_sha256 = 'not-a-sha'; },
      (row: any) => { row.md_snapshots[contract].kind = 'invalid-kind'; },
    ]) {
      const row = structuredClone(original);
      mutate(row);
      await writeFile(evidencePath, JSON.stringify(row));
      expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'INVALID' });
    }

    // Legacy record without md_snapshots falls back safely to strict raw SHA check (STALE on prose edit)
    const legacy = structuredClone(original);
    delete legacy.md_snapshots;
    await writeFile(evidencePath, JSON.stringify(legacy));
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'ALLOW', evidence_freshness: 'CURRENT' });
    await writeFile(join(root, contract), (await readFile(join(root, contract), 'utf8')) + '\n## Extra Context\n\nNote.\n');
    expect(await evaluateContractGate(contract, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
  });
});
