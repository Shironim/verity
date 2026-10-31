import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateContractGate, runVerification } from '../src/core/verification';

const roots: string[] = [];
const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; contractPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'verity-gate-'));
  roots.push(root);
  const contractPath = join(root, '.verity/contracts/feature.md');
  await mkdir(join(root, '.verity/contracts'), { recursive: true });
  await mkdir(join(root, '.verity/domains'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'tests'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'gate-fixture' }));
  await writeFile(join(root, 'src/search.ts'), 'export const search = () => "match";');
  await writeFile(join(root, 'tests/search.test.ts'), 'test("query", () => {});');
  let contract = template
    .replace('replace.with.stable-feature-id', 'GATE-FEATURE')
    .replace('replace-with-domain-id', 'gate-domain')
    .replace('replace-with-owner', 'team')
    .replace('  shared_rules:\n    - domain-id#rule-id', '  shared_rules: []')
    .replace('Identify files that implement this behavior.', 'src/search.ts')
    .replace('Identify relevant existing test files.', 'tests/search.test.ts')
    .replace('test_case_ids: []', 'test_case_ids: ["Search::query"]')
    .replace('open_questions:\n  - id: Q-1\n    question: Replace with an unresolved question, or remove this entry.\n    blocks_verification: true', 'open_questions: []')
    .replace('status: draft', 'status: approved\napproval_review:\n  reviewer: reviewer\n  reviewed_at: "2026-10-30T00:00:00.000Z"\n  reference: docs/decision.md');
  contract = contract.replace('Describe included behavior.', 'Search includes matching item.');
  await writeFile(contractPath, contract);
  await writeFile(join(root, '.verity/domains/gate.md'), `---\ndomain_schema: verity.domain.v1\ndomain_id: gate-domain\nowner: team\nterms: []\nfeatures:\n  - GATE-FEATURE\nshared_rules: []\n---\n`);
  const runner = 'await Bun.write(process.argv[1], "<testsuites><testsuite><testcase classname=\\"Search\\" name=\\"query\\" /></testsuite></testsuites>");';
  await writeFile(join(root, '.verity/config.json'), JSON.stringify({ runner: { command: [process.execPath, '-e', runner, '{junit_report}'], timeout_ms: 5000 } }));
  return { root, contractPath };
}

describe('current evidence gate assembly', () => {
  it('does not pass when a domain rule changes while the runner is executing', async () => {
    const { root, contractPath } = await fixture();
    const runner = `const path = '.verity/domains/gate.md'; await Bun.write(path, (await Bun.file(path).text()).replace('owner: team', 'owner: changed-team')); await Bun.write(process.argv[1], '<testsuites><testsuite><testcase classname="Search" name="query" /></testsuite></testsuites>');`;
    await writeFile(join(root, '.verity/config.json'), JSON.stringify({ runner: { command: [process.execPath, '-e', runner, '{junit_report}'], timeout_ms: 5000 } }));
    const execution = await runVerification(contractPath, root);
    expect(execution.status).toBe('UNKNOWN');
    expect(execution.reason_codes).toContain('INPUT_CHANGED_DURING_RUN');
    expect(execution.input_snapshot?.changed_paths).toContain('.verity/domains/gate.md');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
  });

  it('invalidates evidence when a referenced cross-domain rule changes, without any Git repository', async () => {
    const { root, contractPath } = await fixture();
    const rulePath = join(root, '.verity/domains/access.md');
    await writeFile(rulePath, '---\ndomain_schema: verity.domain.v1\ndomain_id: access\nowner: team\nterms: []\nfeatures: []\nshared_rules:\n  - id: visibility\n    statement: Results belong to the caller tenant.\n    source: Accepted visibility policy.\n---\n');
    await writeFile(contractPath, (await readFile(contractPath, 'utf8')).replace('  shared_rules: []', '  shared_rules: [access#visibility]'));
    const execution = await runVerification(contractPath, root);
    expect(execution.status).toBe('PASS');
    expect(execution.input_snapshot?.paths).toContain('.verity/domains/access.md');
    expect(execution.input_snapshot?.paths).toContain('.verity/domains/gate.md');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'ALLOW', evidence_freshness: 'CURRENT' });
    await writeFile(rulePath, (await readFile(rulePath, 'utf8')).replace('Results belong to the caller tenant.', 'Results belong to the caller tenant and exclude archived products.'));
    const changed = await evaluateContractGate(contractPath, root);
    expect(changed).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN', evidence_freshness: 'STALE' });
    expect(changed.reason_codes).toContain('EVIDENCE_STALE');
    const refreshed = await runVerification(contractPath, root);
    expect(refreshed.status).toBe('PASS');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'ALLOW', evidence_freshness: 'CURRENT' });
  });

  it('requires current domain inputs even when older evidence omitted them or a domain moved', async () => {
    const { root, contractPath } = await fixture();
    const execution = await runVerification(contractPath, root);
    expect(execution.status).toBe('PASS');
    const evidencePath = join(root, execution.evidence_path);
    const oldEvidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    oldEvidence.input_snapshot.paths = oldEvidence.input_snapshot.paths.filter((path: string) => path !== '.verity/domains/gate.md');
    await writeFile(evidencePath, JSON.stringify(oldEvidence));
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
    await runVerification(contractPath, root);
    await rename(join(root, '.verity/domains/gate.md'), join(root, '.verity/domains/moved.md'));
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
  });

  it('tracks domain rules in configured roots and ignores unrelated domain changes', async () => {
    const { root, contractPath } = await fixture();
    await mkdir(join(root, 'specs/domains'), { recursive: true });
    await rename(join(root, '.verity/domains/gate.md'), join(root, 'specs/domains/gate.md'));
    const configPath = join(root, '.verity/config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.domains = { roots: ['specs/domains'] };
    await writeFile(configPath, JSON.stringify(config));
    const unrelatedPath = join(root, 'specs/domains/unrelated.md');
    await writeFile(unrelatedPath, '---\ndomain_schema: verity.domain.v1\ndomain_id: unrelated\nowner: other-team\nterms: []\nfeatures: []\nshared_rules: []\n---\n');
    const execution = await runVerification(contractPath, root);
    expect(execution.status).toBe('PASS');
    expect(execution.input_snapshot?.paths).toContain('specs/domains/gate.md');
    expect(execution.input_snapshot?.paths).not.toContain('specs/domains/unrelated.md');
    await writeFile(unrelatedPath, (await readFile(unrelatedPath, 'utf8')).replace('other-team', 'new-team'));
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({ gate: 'ALLOW', evidence_freshness: 'CURRENT' });
  });

  it('returns BLOCK with explicit reasons for missing or invalid contracts', async () => {
    const { root } = await fixture();
    const missing = await evaluateContractGate('.verity/contracts/missing.md', root);
    expect(missing).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN', contract_status: 'NOT_FOUND' });
    expect(missing.reason_codes).toContain('CONTRACT_NOT_FOUND');
    const invalidPath = join(root, '.verity/contracts/invalid.md');
    await writeFile(invalidPath, 'not a feature contract');
    const invalid = await evaluateContractGate(invalidPath, root);
    expect(invalid).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN', contract_status: 'INVALID' });
    expect(invalid.reason_codes).toContain('CONTRACT_INVALID');
  });

  it('allows only matching current scoped inputs and blocks after an implementation input changes', async () => {
    const { root, contractPath } = await fixture();
    const execution = await runVerification('.verity/contracts/feature.md', root);
    expect(execution.status).toBe('PASS');
    const current = await evaluateContractGate(contractPath, root);
    expect(current).toMatchObject({ gate: 'ALLOW', verification: 'PASS', evidence_freshness: 'CURRENT' });
    expect(current.scope.invariant_ids).toEqual(['INV-1']);
    await writeFile(join(root, 'src/search.ts'), 'export const search = () => "changed";');
    const stale = await evaluateContractGate(contractPath, root);
    expect(stale.gate).toBe('BLOCK');
    expect(stale.verification).toBe('UNKNOWN');
    expect(stale.evidence_freshness).toBe('STALE');
    expect(stale.reason_codes).toContain('EVIDENCE_STALE');
  });

  it('demonstrates 3-pillar freshness invalidation on contract, key_files, and test_files independently', async () => {
    const { root, contractPath } = await fixture();

    // Initial run produces CURRENT evidence
    const execution1 = await runVerification(contractPath, root);
    expect(execution1.status).toBe('PASS');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'ALLOW',
      evidence_freshness: 'CURRENT',
    });

    // Pillar 1: Contract file itself mutated
    const contractContent = await readFile(contractPath, 'utf8');
    await writeFile(contractPath, contractContent + '\n<!-- updated note -->\n');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'BLOCK',
      evidence_freshness: 'STALE',
    });
    // Fresh re-verification restores CURRENT
    await runVerification(contractPath, root);
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'ALLOW',
      evidence_freshness: 'CURRENT',
    });

    // Pillar 2: key_files mutated
    await writeFile(join(root, 'src/search.ts'), 'export const search = () => "modified-pillar-2";');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'BLOCK',
      evidence_freshness: 'STALE',
    });
    // Fresh re-verification restores CURRENT
    await runVerification(contractPath, root);
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'ALLOW',
      evidence_freshness: 'CURRENT',
    });

    // Pillar 3: test_files mutated
    await writeFile(join(root, 'tests/search.test.ts'), 'test("query", () => { /* pillar 3 comment */ });');
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'BLOCK',
      evidence_freshness: 'STALE',
    });
    // Fresh re-verification restores CURRENT
    await runVerification(contractPath, root);
    expect(await evaluateContractGate(contractPath, root)).toMatchObject({
      gate: 'ALLOW',
      evidence_freshness: 'CURRENT',
    });
  });
});
