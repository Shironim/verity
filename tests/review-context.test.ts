import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { checkFeatureContractWithAudit, parseFeatureContract, scaffoldFeatureContract } from '../src/core/contracts';
import { discoverWorkspaceTests } from '../src/core/discovery';
import { runVerification } from '../src/core/verification';
import { findTool } from '../src/mcp/tools';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'verity-review-mappings-'));
  roots.push(root);
  for (const path of ['tests', '.verity/contracts', '.verity/domains']) await mkdir(join(root, path), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
  await writeFile(join(root, 'tests/owned.test.ts'), "import { test } from 'bun:test'; test('same name', () => {}); test.each([1, 2])('value %s', () => {});");
  await writeFile(join(root, 'tests/unowned.test.ts'), "import { test } from 'bun:test'; test('same name', () => {});");
  await writeFile(join(root, '.verity/domains/review.md'), '---\ndomain_schema: verity.domain.v1\ndomain_id: review\nowner: team\nterms: []\nfeatures: [review.mapping]\nshared_rules: []\n---\n');
  const contract = parseFeatureContract(scaffoldFeatureContract({ featureId: 'review.mapping', domain: 'review', keyFiles: ['package.json'], testFiles: ['tests/owned.test.ts'] }));
  contract.scenarios.push({
    id: 'SCN-03',
    kind: 'edge',
    given: 'Boundary condition occurs.',
    when: 'The query runs.',
    then: 'Returns valid boundary response.',
    coverage: [{ invariant_id: contract.invariants[0].id, scope_case_ids: contract.invariants[0].scope_cases.map((s) => s.id) }],
    oracle: { reference: 'docs/decision.md', expected_result_source: 'Boundary rule.' },
  });
  contract.verifications = [
    { id: 'V-HAPPY', covers_scenarios: ['SCN-01'], kind: 'junit', test_case_ids: ['same name'], required: true },
    { id: 'V-OPTIONAL', covers_scenarios: ['SCN-01'], kind: 'junit', test_case_ids: ['same name', 'Suite::extra'], required: false },
    { id: 'V-MANUAL', covers_scenarios: ['SCN-02'], kind: 'manual', test_case_ids: [], required: true },
  ];
  const save = () => writeFile(join(root, '.verity/contracts/feature.md'), `---\n${stringify(contract)}---\n`);
  await save();
  return { root, contract, save };
}

describe('review context declared mappings', () => {
  it('distinguishes declared JUnit mappings, non-JUnit verifiers and missing verifiers by scenario kind', async () => {
    const { root } = await workspace();
    const { review_context: review } = await discoverWorkspaceTests(root);
    expect(review.catalog_diagnostics).toEqual([]);
    const feature = review.features[0]!;
    expect(feature.scenario_summary).toMatchObject({ happy: 1, unhappy: 1, edge: 1, missing_edge: false });
    expect(feature.scenario_mappings).toEqual([
      {
        scenario_id: 'SCN-01',
        kind: 'happy',
        verifier_ids: ['V-HAPPY', 'V-OPTIONAL'],
        required_verifier_ids: ['V-HAPPY'],
        declared_junit_test_ids: ['same name', 'Suite::extra'],
        status: 'DECLARED_JUNIT',
        quality_warnings: ['ZERO_ASSERTIONS'],
        reason_codes: ['WEAK_TEST_ORACLE_SUSPECTED'],
      },
      { scenario_id: 'SCN-02', kind: 'unhappy', verifier_ids: ['V-MANUAL'], required_verifier_ids: ['V-MANUAL'], declared_junit_test_ids: [], status: 'NO_JUNIT_TEST_IDS' },
      { scenario_id: 'SCN-03', kind: 'edge', verifier_ids: [], required_verifier_ids: [], declared_junit_test_ids: [], status: 'NO_VERIFIER' },
    ]);
    expect(review.execution_status).toBe('NOT_RUN');
    expect(review.assertion_assessment).toBe('NOT_ASSESSED');
  });

  it('keeps source-to-JUnit mapping unverified despite matching names and parameterized declarations', async () => {
    const { root } = await workspace();
    const report = await discoverWorkspaceTests(root);
    const feature = report.review_context.features[0]!;
    expect(feature.test_candidates).toHaveLength(2);
    expect(feature.candidate_verification_mapping).toBe('UNVERIFIED');
    expect(feature.test_candidates.every((candidate) => candidate.verification_mapping === 'UNVERIFIED' && candidate.relevance_review === 'UNREVIEWED')).toBe(true);
    const unowned = report.tests.packages.flatMap((pkg) => pkg.files).find((file) => file.file_path === 'tests/unowned.test.ts')!;
    expect(report.review_context.tests_without_declared_feature).toEqual(unowned.cases.map((test) => test.id));
    expect(report.review_context.limitations).toContain('candidate_verification_mapping_requires_explicit_source_to_runtime_evidence');
  });

  it('reports empty JUnit declarations and unspecified scenario kinds without implying a runnable mapping', async () => {
    const { root, contract, save } = await workspace();
    delete contract.scenarios[2]!.kind;
    contract.verifications = [{ id: 'V-EMPTY', covers_scenarios: ['SCN-03'], kind: 'junit', required: false, test_case_ids: [] }];
    await save();
    const feature = (await discoverWorkspaceTests(root)).review_context.features[0]!;
    expect(feature.scenario_mappings[2]).toMatchObject({ kind: 'unspecified', required_verifier_ids: [], declared_junit_test_ids: [], status: 'NO_JUNIT_TEST_IDS' });
    expect(feature.structural_completeness.status).toBe('INCOMPLETE');
  });

  it('exposes assertion_count, mock_count, and quality_warnings in test_candidates and flags weak test mappings', async () => {
    const { root } = await workspace();
    const report = await discoverWorkspaceTests(root);
    const feature = report.review_context.features[0]!;
    expect(feature.test_candidates[0].assertion_count).toBe(0);
    expect(feature.test_candidates[0].mock_count).toBe(0);
    expect(feature.test_candidates[0].quality_warnings).toContain('ZERO_ASSERTIONS');
    expect(feature.scenario_mappings[0].quality_warnings).toContain('ZERO_ASSERTIONS');
    expect(feature.scenario_mappings[0].reason_codes).toEqual(['WEAK_TEST_ORACLE_SUSPECTED']);
    expect(feature.reason_codes).toContain('WEAK_TEST_ORACLE_SUSPECTED');
  });

  it('counts true AST assertions and mocks accurately without false positives from comments or strings', async () => {
    const { root, contract, save } = await workspace();
    await writeFile(join(root, 'tests/owned.test.ts'), `
      import { describe, test, expect, mock, vi } from 'bun:test';
      describe('FakeSuite', () => {
        test('commented only', () => {
          // expect(1).toBe(1);
          const s = 'expect(2).toEqual(2)';
          const r = /expect\\(3\\)/;
          void s; void r;
        });
        test('adapter unit', async () => {
          const dep = mock(() => 42);
          expect(dep()).toBe(42);
          expect(dep).toHaveBeenCalledTimes(1);
        });
        test('overmocked network', async () => {
          const a = vi.fn();
          const b = vi.fn();
          const c = vi.spyOn({ x() {} }, 'x');
          await fetch('/api');
          expect(a).toBeDefined();
        });
      });
      describe('RealSuite', () => {
        test('commented only', () => {
          expect(1 + 1).toBe(2);
        });
      });
    `);
    contract.verifications = [
      { id: 'V-HAPPY', covers_scenarios: ['SCN-01'], kind: 'junit', test_case_ids: ['FakeSuite::commented only'], required: true },
      { id: 'V-ADAPT', covers_scenarios: ['SCN-02'], kind: 'junit', test_case_ids: ['FakeSuite::adapter unit'], required: true },
    ];
    await save();

    const { tests: testInventory, review_context } = await discoverWorkspaceTests(root);
    const feature = review_context.features[0]!;
    const ownedFile = testInventory.packages[0]!.files.find((f) => f.file_path === 'tests/owned.test.ts')!;
    const fakeSuite = ownedFile.suites.find((s) => s.name === 'FakeSuite')!;
    const realSuite = ownedFile.suites.find((s) => s.name === 'RealSuite')!;
    const byCase = (name: string, suiteId: string) => {
      const testCase = ownedFile.cases.find((c) => c.name === name && c.suite_ids.includes(suiteId))!;
      return feature.test_candidates.find((c) => c.test_id === testCase.id)!;
    };
    const commented = byCase('commented only', fakeSuite.id);
    const realOne = byCase('commented only', realSuite.id);
    const adapter = byCase('adapter unit', fakeSuite.id);
    const overmocked = byCase('overmocked network', fakeSuite.id);

    expect(commented.assertion_count).toBe(0);
    expect(commented.quality_warnings).toEqual(['ZERO_ASSERTIONS']);
    expect(realOne.assertion_count).toBe(1);
    expect(realOne.quality_warnings).toEqual([]);
    expect(adapter.mock_count).toBe(1);
    expect(adapter.assertion_count).toBe(2);
    expect(adapter.quality_warnings).toEqual([]);
    expect(overmocked.quality_warnings).toContain('MOCK_HEAVY_TEST');

    // Suite-aware matching distinguishes FakeSuite::commented only from RealSuite::commented only
    expect(feature.scenario_mappings[0].quality_warnings).toEqual(['ZERO_ASSERTIONS']);
    expect(feature.scenario_mappings[0].reason_codes).toEqual(['WEAK_TEST_ORACLE_SUSPECTED']);
    expect(feature.scenario_mappings[1].quality_warnings).toBeUndefined();
    expect(feature.scenario_mappings[1].reason_codes).toBeUndefined();
  });

  it('emits static WEAK_TEST_ORACLE_SUSPECTED warnings from checkFeatureContractWithAudit and verity_contract_check without breaking COMPLETE status', async () => {
    const { root, contract, save } = await workspace();
    await writeFile(join(root, 'tests/owned.test.ts'), `
      import { describe, test, expect } from 'bun:test';
      describe('Auth', () => {
        test('empty body', () => {});
        test.skip('skipped case', () => expect(1).toBe(1));
        test('valid case', () => expect(1).toBe(1));
      });
    `);
    contract.verifications = [
      { id: 'V-HAPPY', covers_scenarios: ['SCN-01'], kind: 'junit', test_case_ids: ['Auth::empty body'], required: true },
      { id: 'V-UNHAPPY', covers_scenarios: ['SCN-02'], kind: 'junit', test_case_ids: ['Auth::skipped case'], required: true },
      { id: 'V-EDGE', covers_scenarios: ['SCN-03'], kind: 'junit', test_case_ids: ['Auth::valid case'], required: true },
    ];
    await save();

    const contractFile = join(root, '.verity/contracts/feature.md');
    const directCheck = await checkFeatureContractWithAudit(contractFile);
    expect(directCheck.completeness.status).toBe('COMPLETE');
    expect(directCheck.verification_status).toBe('NOT_RUN');
    expect(directCheck.warnings).toHaveLength(2);
    expect(directCheck.warnings).toContainEqual(expect.objectContaining({ code: 'WEAK_TEST_ORACLE_SUSPECTED', entity_id: 'SCN-01' }));
    expect(directCheck.warnings).toContainEqual(expect.objectContaining({ code: 'WEAK_TEST_ORACLE_SUSPECTED', entity_id: 'SCN-02' }));

    const mcp = await findTool('verity_check')!.handler({ filePath: contractFile });
    expect(mcp.isError).toBeUndefined();
    const mcpResult = JSON.parse(mcp.content[0].text);
    expect(mcpResult.completeness.status).toBe('COMPLETE');
    expect(mcpResult.warnings).toEqual(directCheck.warnings);
    expect(mcpResult.action_required).toContainEqual(expect.objectContaining({ code: 'STRENGTHEN_WEAK_TESTS' }));

    const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli/index.ts'), 'contract', 'check', contractFile, '--json'], { cwd: root });
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout.toString())).toEqual(directCheck);
  });

  it('surfaces classified document_diffs and PROSE_CONTEXT_CHANGED across discover, contract check (CLI & MCP) without false STALE', async () => {
    const root = await mkdtemp(join(tmpdir(), 'verity-doc-diff-parity-'));
    roots.push(root);
    for (const dir of ['src', 'tests', '.verity/contracts', '.verity/domains']) await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'diff-parity' }));
    await writeFile(join(root, 'src/item.ts'), 'export const ok = () => true;');
    await writeFile(join(root, 'tests/item.test.ts'), "import { test, expect } from 'bun:test'; test('works', () => expect(true).toBe(true));");
    await writeFile(
      join(root, '.verity/domains/diffdom.md'),
      '---\ndomain_schema: verity.domain.v1\ndomain_id: diffdom\nowner: team\nterms: []\nfeatures: [diff.parity]\nshared_rules: []\n---\n',
    );
    const runner = 'await Bun.write(process.argv[1], "<testsuites><testsuite><testcase classname=\\"Suite\\" name=\\"works\\" /></testsuite></testsuites>");';
    await writeFile(
      join(root, '.verity/config.json'),
      JSON.stringify({ runner: { command: [process.execPath, '-e', runner, '{junit_report}'], timeout_ms: 5000 } }),
    );
    const rawContract = scaffoldFeatureContract({
      featureId: 'diff.parity',
      domain: 'diffdom',
      owner: 'team',
      keyFiles: ['src/item.ts'],
      testFiles: ['tests/item.test.ts'],
    })
      .replace('status: draft', 'status: approved\napproval_review:\n  reviewer: reviewer\n  reviewed_at: "2026-10-30T00:00:00.000Z"\n  reference: docs/decision.md')
      .replace('test_case_ids: []', 'test_case_ids:\n      - "Suite::works"');
    const contractFile = join(root, '.verity/contracts/feature.md');
    await writeFile(contractFile, rawContract);

    const verify = await runVerification(contractFile, root);
    expect(verify.status).toBe('PASS');

    // Edit prose only
    await writeFile(contractFile, rawContract + '\n## Catatan Manusia\n\nClarifying context note for audit.\n');

    const discoveredProse = (await discoverWorkspaceTests(root)).review_context.features[0]!;
    expect(discoveredProse.freshness_status).toBe('CURRENT');
    expect(discoveredProse.reason_codes ?? []).not.toContain('EVIDENCE_STALE');
    expect(discoveredProse.advisory_signals).toContainEqual(
      expect.objectContaining({ code: 'PROSE_CONTEXT_CHANGED', path: '.verity/contracts/feature.md' }),
    );
    expect(discoveredProse.document_diffs).toContainEqual(
      expect.objectContaining({ classification: 'CONTEXT_PROSE_CHANGED', file_path: '.verity/contracts/feature.md' }),
    );

    const directCheck = await checkFeatureContractWithAudit(contractFile, root);
    expect(directCheck.warnings).toContainEqual(
      expect.objectContaining({ code: 'PROSE_CONTEXT_CHANGED', entity_id: '.verity/contracts/feature.md' }),
    );
    expect(directCheck.document_diffs).toContainEqual(
      expect.objectContaining({ classification: 'CONTEXT_PROSE_CHANGED', file_path: '.verity/contracts/feature.md' }),
    );

    const mcpRes = await findTool('verity_check')!.handler({ filePath: contractFile });
    expect(mcpRes.isError).toBeUndefined();
    const mcpParsed = JSON.parse(mcpRes.content[0].text);
    expect(mcpParsed.warnings).toEqual(directCheck.warnings);
    expect(mcpParsed.document_diffs).toEqual(directCheck.document_diffs);
    expect(mcpParsed.gate).toBe('ALLOW');
    expect(mcpParsed.evidence_freshness).toBe('CURRENT');

    const cliJson = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, '../src/cli/index.ts'), 'contract', 'check', contractFile, '--json'],
      { cwd: root },
    );
    expect(cliJson.exitCode).toBe(0);
    expect(JSON.parse(cliJson.stdout.toString())).toEqual(directCheck);

    const cliText = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, '../src/cli/index.ts'), 'contract', 'check', contractFile],
      { cwd: root },
    );
    expect(cliText.exitCode).toBe(0);
    expect(cliText.stdout.toString()).toContain('[DIFF] CONTEXT_PROSE_CHANGED [.verity/contracts/feature.md]: context:Catatan Manusia');

    // Now edit a normative table cell -> discover + contract check both detect NORMATIVE_CHANGED + STALE
    const original = await readFile(contractFile, 'utf8');
    const mutated = original.replace('Describe the core business behavior and expected outcome.', 'Updated normative requirement.');
    expect(mutated).not.toBe(original);
    await writeFile(contractFile, mutated);
    const discoveredNorm = (await discoverWorkspaceTests(root)).review_context.features[0]!;
    expect(discoveredNorm.freshness_status).toBe('STALE');
    expect(discoveredNorm.reason_codes).toContain('EVIDENCE_STALE');
    expect(discoveredNorm.document_diffs).toContainEqual(
      expect.objectContaining({ classification: 'NORMATIVE_CHANGED', file_path: '.verity/contracts/feature.md' }),
    );
    const checkNorm = await checkFeatureContractWithAudit(contractFile, root);
    expect(checkNorm.warnings).toContainEqual(
      expect.objectContaining({ code: 'EVIDENCE_STALE', entity_id: '.verity/contracts/feature.md' }),
    );
    expect(checkNorm.document_diffs).toContainEqual(
      expect.objectContaining({ classification: 'NORMATIVE_CHANGED', file_path: '.verity/contracts/feature.md' }),
    );
  });
});
