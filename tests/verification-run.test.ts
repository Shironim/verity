import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runVerification, runBatchVerification } from '../src/core/verification';

const RUNNER_SCRIPT = [
  'const mode = process.env.TEST_MODE;',
  'const report = process.argv[1];',
  'const passed = \'<testsuites><testsuite name="query"><testcase classname="CatalogSearch" name="query" /></testsuite></testsuites>\';',
  'const failed = \'<testsuites><testsuite name="query"><testcase classname="CatalogSearch" name="query"><failure message="assertion mismatch">expected rule</failure></testcase></testsuite></testsuites>\';',
  'const skipped = \'<testsuites><testsuite name="query"><testcase classname="CatalogSearch" name="query"><skipped message="condition disabled"/></testcase></testsuite></testsuites>\';',
  'const missingRequired = \'<testsuites><testsuite name="query"><testcase name="different"/></testsuite></testsuites>\';',
  'const suiteError = \'<testsuites><testsuite name="query" errors="1"><error message="beforeAll unavailable"/><testcase classname="CatalogSearch" name="query"/></testsuite></testsuites>\';',
  'if (mode === "timeout") await Bun.sleep(3000);',
  'if (mode === "change" || mode === "failure-change") await Bun.write("tests/search.test.ts", "export const changedDuringRun = true;\\n");',
  'if (mode === "output") { console.log(process.env.RUNNER_SECRET); console.log("x".repeat(20000)); console.error("diagnostic line"); }',
  'if (mode !== "missing") await Bun.write(report, mode === "empty" ? "" : mode === "invalid" ? "<testsuites>" : mode === "failure" || mode === "failure-change" ? failed : mode === "skipped" ? skipped : mode === "missing-required" ? missingRequired : mode === "suite-error" ? suiteError : passed);',
  'if (mode === "signal") process.kill(process.pid, "SIGTERM");',
  'if (mode === "nonzero" || mode === "failure" || mode === "failure-change") process.exitCode = 3;',
].join('\n');

const CONTRACT = `---
contract_schema: verity.feature.v2
feature_id: catalog.search
domain: catalog
owner: test-owner
status: draft
revision: 4
purpose: Return a matching catalog entry.
scope:
  includes: [query]
  excludes: []
requirements:
  - id: REQ-SEARCH
    statement: A matching entry is returned.
    source: Accepted decision DEC-SEARCH.
invariants:
  - id: INV-SEARCH
    statement: The returned entry matches the query.
    applies_when: A caller searches the catalog.
    requirement_ids: [REQ-SEARCH]
    scope_cases:
      - id: CASE-QUERY
        description: Query returns the matching entry.
preconditions: [A query is supplied.]
postconditions: [The returned entry matches the query.]
failure_effects: [A rejected query returns no partial result.]
scenarios:
  - id: SCN-QUERY
    coverage:
      - invariant_id: INV-SEARCH
        scope_case_ids: [CASE-QUERY]
    oracle:
      reference: Accepted decision DEC-SEARCH.
      expected_result_source: Catalog match rule in DEC-SEARCH.
    given: One item matches the query.
    when: The caller runs search.
    then: The matching item is returned.
  - id: SCN-QUERY-ALIAS
    coverage:
      - invariant_id: INV-SEARCH
        scope_case_ids: [CASE-QUERY]
    oracle:
      reference: Accepted decision DEC-SEARCH.
      expected_result_source: Catalog match rule in DEC-SEARCH.
    given: One item matches the query.
    when: The caller runs search through the alternate scenario.
    then: The matching item is returned.
integrations:
  entry_points: [Catalog search]
  dependencies: [Catalog]
  shared_rules: []
implementation:
  key_files: [src/search.ts]
  test_files: [tests/search.test.ts]
verifications:
  - id: VER-QUERY
    covers_scenarios: [SCN-QUERY]
    kind: junit
    test_case_ids: [CatalogSearch::query]
    required: true
  - id: VER-QUERY-ALIAS
    covers_scenarios: [SCN-QUERY-ALIAS]
    kind: junit
    test_case_ids: [CatalogSearch::query]
    required: true
open_questions: []
---
`;

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'verity-runner-'));
  await mkdir(join(root, '.verity'), { recursive: true });
  await mkdir(join(root, 'contracts'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'tests'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'runner-fixture', scripts: { test: 'bun test' } }));
  await writeFile(join(root, 'contracts/feature.md'), CONTRACT);
  await writeFile(join(root, 'src/search.ts'), 'export function search() { return "match"; }\n');
  await writeFile(join(root, 'tests/search.test.ts'), 'test("query", () => {});\n');
  return root;
}

async function configure(root: string, mode: string, options: { timeout_ms?: number; command?: string[] } = {}): Promise<void> {
  await writeFile(join(root, '.verity/config.json'), JSON.stringify({
    runner: {
      command: options.command ?? [process.execPath, '-e', RUNNER_SCRIPT, '{junit_report}'],
      timeout_ms: options.timeout_ms ?? 5_000,
      version: 'fixture-runner 1.2.3',
      env: { TEST_MODE: mode, RUNNER_SECRET: 'secret-value-that-must-not-leak' },
    },
  }));
}

describe('verification runner evidence', () => {
  it('records a passing run with contract, oracle, scoped-input hashes and per-verifier mappings', async () => {
    const root = await fixture();
    try {
      await configure(root, 'pass');
      const result = await runVerification('contracts/feature.md', root);
      expect(result).toMatchObject({ status: 'PASS', evidence_persisted: true, feature_id: 'catalog.search', contract_revision: 4 });
      expect(result.input_snapshot).toMatchObject({ complete: true, changed_paths: [] });
      expect(result.input_snapshot?.before_sha256['src/search.ts']).toBeTruthy();
      expect(result.input_snapshot?.before_sha256['package.json']).toBeTruthy();
      expect(result.runner_config_sha256).toBe(result.input_snapshot?.before_sha256['.verity/config.json']);
      expect(result.runner_config_sha256).toBe(result.input_snapshot?.after_sha256['.verity/config.json']);
      expect(result.contract_snapshot?.sha256).toBeTruthy();
      expect(result.contract_snapshot?.oracles).toHaveLength(2);
      expect(result.required_tests).toEqual([{
        id: 'CatalogSearch::query',
        status: 'PASSED',
        mappings: [
          { verifier_id: 'VER-QUERY', scenario_id: 'SCN-QUERY', invariant_id: 'INV-SEARCH', scope_case_id: 'CASE-QUERY' },
          { verifier_id: 'VER-QUERY-ALIAS', scenario_id: 'SCN-QUERY-ALIAS', invariant_id: 'INV-SEARCH', scope_case_id: 'CASE-QUERY' },
        ],
      }]);
      const saved = JSON.parse(await readFile(join(root, result.evidence_path), 'utf8'));
      expect(saved.evidence_persisted).toBe(true);
      expect(JSON.stringify(saved.runner_command)).not.toContain('secret-value-that-must-not-leak');
      expect(result.runner_version).toBe('fixture-runner 1.2.3');
      expect(result.runner_version_source).toBe('config_declared');
      expect(result.verity_version).toBe('0.2.0');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves assertion failure evidence and makes duplicate exact IDs ambiguous', async () => {
    const root = await fixture();
    try {
      await configure(root, 'failure');
      const failed = await runVerification('contracts/feature.md', root);
      expect(failed.status).toBe('FAIL');
      expect(failed.reason_codes).toContain('REQUIRED_TEST_FAILED');
      expect(failed.reason_codes).toContain('RUNNER_NONZERO_EXIT');
      expect(failed.junit_cases[0]?.message).toBe('assertion mismatch');

      await configure(root, 'failure-change');
      const failureWithChangedInput = await runVerification('contracts/feature.md', root);
      expect(failureWithChangedInput.status).toBe('FAIL');
      expect(failureWithChangedInput.reason_codes).toContain('REQUIRED_TEST_FAILED');
      expect(failureWithChangedInput.reason_codes).toContain('INPUT_CHANGED_DURING_RUN');

      await configure(root, 'pass');
      const original = RUNNER_SCRIPT.replace(
        'if (mode !== "missing") await Bun.write(report, mode === "empty" ? "" : mode === "invalid" ? "<testsuites>" : mode === "failure" || mode === "failure-change" ? failed : mode === "skipped" ? skipped : mode === "missing-required" ? missingRequired : mode === "suite-error" ? suiteError : passed);',
        'if (mode !== "missing") await Bun.write(report, mode === "duplicate" ? \'<testsuites><testsuite><testcase classname="CatalogSearch" name="query"/><testcase classname="CatalogSearch" name="query"/></testsuite></testsuites>\' : mode === "invalid" ? "<testsuites>" : mode === "failure" ? failed : mode === "suite-error" ? suiteError : passed);',
      );
      await configure(root, 'duplicate', { command: [process.execPath, '-e', original, '{junit_report}'] });
      const duplicate = await runVerification('contracts/feature.md', root);
      expect(duplicate.status).toBe('UNKNOWN');
      expect(duplicate.required_tests.every((item) => item.status === 'AMBIGUOUS')).toBe(true);
      expect(duplicate.reason_codes).toContain('REQUIRED_TEST_AMBIGUOUS');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('distinguishes missing, malformed, empty, nonzero and suite-error reports from PASS', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, '.verity/runs'), { recursive: true });
      await writeFile(join(root, '.verity/runs/stale.junit.xml'), '<testsuites><testsuite><testcase classname="CatalogSearch" name="query"/></testsuite></testsuites>');
      await configure(root, 'missing');
      const missing = await runVerification('contracts/feature.md', root);
      expect(missing.status).toBe('UNKNOWN');
      expect(missing.reason_codes).toContain('JUNIT_REPORT_MISSING');
      expect(missing.junit_report_path).not.toBe('.verity/runs/stale.junit.xml');

      await configure(root, 'invalid');
      expect((await runVerification('contracts/feature.md', root)).reason_codes).toContain('JUNIT_REPORT_INVALID');
      await configure(root, 'empty');
      expect((await runVerification('contracts/feature.md', root)).reason_codes).toContain('JUNIT_REPORT_INVALID');
      await configure(root, 'nonzero');
      const nonzero = await runVerification('contracts/feature.md', root);
      expect(nonzero.status).toBe('UNKNOWN');
      expect(nonzero.reason_codes).toContain('RUNNER_NONZERO_EXIT');
      await configure(root, 'missing-required');
      const missingRequired = await runVerification('contracts/feature.md', root);
      expect(missingRequired.status).toBe('UNKNOWN');
      expect(missingRequired.required_tests[0]?.status).toBe('MISSING');
      expect(missingRequired.reason_codes).toContain('REQUIRED_TEST_NOT_FOUND');
      await configure(root, 'skipped');
      const skipped = await runVerification('contracts/feature.md', root);
      expect(skipped.status).toBe('UNKNOWN');
      expect(skipped.required_tests[0]?.status).toBe('SKIPPED');
      expect(skipped.reason_codes).toContain('REQUIRED_TEST_SKIPPED');
      await configure(root, 'suite-error');
      const suiteError = await runVerification('contracts/feature.md', root);
      expect(suiteError.status).toBe('UNKNOWN');
      expect(suiteError.reason_codes).toContain('JUNIT_SUITE_ERROR');
      expect(suiteError.required_tests.every((item) => item.status === 'PASSED')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records timeout and cancellation separately and never reuses an old report', async () => {
    const root = await fixture();
    try {
      await configure(root, 'timeout', { timeout_ms: 250 });
      const timeout = await runVerification('contracts/feature.md', root);
      expect(timeout.status).toBe('UNKNOWN');
      expect(timeout.runner_timed_out).toBe(true);
      expect(timeout.runner_cancelled).toBe(false);
      expect(timeout.reason_codes).toContain('RUNNER_TIMED_OUT');

      await configure(root, 'pass');
      const controller = new AbortController();
      controller.abort();
      const cancelled = await runVerification('contracts/feature.md', root, { signal: controller.signal });
      expect(cancelled.status).toBe('UNKNOWN');
      expect(cancelled.runner_cancelled).toBe(true);
      expect(cancelled.runner_timed_out).toBe(false);
      expect(cancelled.reason_codes).toContain('RUNNER_CANCELLED');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('classifies runner startup failure and an external signal as infrastructure UNKNOWN', async () => {
    const root = await fixture();
    try {
      await configure(root, 'pass', { command: ['verity-command-that-does-not-exist', '{junit_report}'] });
      const spawnFailure = await runVerification('contracts/feature.md', root);
      expect(spawnFailure.status).toBe('UNKNOWN');
      expect(spawnFailure.reason_codes).toContain('RUNNER_START_FAILED');
      expect(spawnFailure.failure?.kind).toBe('INFRASTRUCTURE');

      await configure(root, 'signal');
      const signalled = await runVerification('contracts/feature.md', root);
      expect(signalled.status).toBe('UNKNOWN');
      expect(signalled.runner_signal).toBeTruthy();
      expect(signalled.reason_codes).toContain('RUNNER_SIGNALLED');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects missing, outside-root and symlinked contract paths before starting the configured runner', async () => {
    const root = await fixture();
    const outside = await mkdtemp(join(tmpdir(), 'verity-contract-outside-'));
    try {
      await configure(root, 'pass');
      const missing = await runVerification('contracts/missing.md', root);
      expect(missing.reason_codes).toContain('CONTRACT_NOT_FOUND');
      expect(missing.runner_command).toBeUndefined();

      const externalPath = join(outside, 'feature.md');
      await writeFile(externalPath, CONTRACT);
      const outsideContract = await runVerification(externalPath, root);
      expect(outsideContract.reason_codes).toContain('CONTRACT_INVALID');
      expect(outsideContract.runner_command).toBeUndefined();

      await symlink(externalPath, join(root, 'contracts/external.md'));
      const linkedContract = await runVerification('contracts/external.md', root);
      expect(linkedContract.reason_codes).toContain('CONTRACT_INVALID');
      expect(linkedContract.runner_command).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('reports changed or incomplete scoped inputs as UNKNOWN while retaining exact run identity', async () => {
    const root = await fixture();
    try {
      await configure(root, 'change');
      const changed = await runVerification('contracts/feature.md', root);
      expect(changed.status).toBe('UNKNOWN');
      expect(changed.input_snapshot?.changed_paths).toContain('tests/search.test.ts');
      expect(changed.reason_codes).toContain('INPUT_CHANGED_DURING_RUN');

      await writeFile(join(root, 'tests/search.test.ts'), 'test("query", () => {});\n');
      await rm(join(root, 'src/search.ts'));
      await configure(root, 'pass');
      const incomplete = await runVerification('contracts/feature.md', root);
      expect(incomplete.status).toBe('UNKNOWN');
      expect(incomplete.input_snapshot?.complete).toBe(false);
      expect(incomplete.reason_codes).toContain('DISCOVERY_INCOMPLETE');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('captures bounded redacted diagnostics, isolates concurrent reports, and exposes evidence-write failure', async () => {
    const root = await fixture();
    const outside = await mkdtemp(join(tmpdir(), 'verity-evidence-outside-'));
    try {
      await configure(root, 'output');
      const [one, two] = await Promise.all([
        runVerification('contracts/feature.md', root),
        runVerification('contracts/feature.md', root),
      ]);
      expect(one.execution_id).not.toBe(two.execution_id);
      expect(one.junit_report_path).not.toBe(two.junit_report_path);
      expect(one.runner_stdout_truncated).toBe(true);
      expect(one.runner_stdout?.length).toBeLessThanOrEqual(16_384);
      expect(one.runner_stdout).not.toContain('secret-value-that-must-not-leak');
      expect(one.runner_stderr).toContain('diagnostic line');
      expect(one.evidence_persisted).toBe(true);

      await rm(join(root, '.verity'), { recursive: true, force: true });
      await mkdir(join(root, '.verity'), { recursive: true });
      await configure(root, 'pass');
      await rm(join(root, '.verity'), { recursive: true, force: true });
      await symlink(outside, join(root, '.verity'));
      const cannotPersist = await runVerification('contracts/feature.md', root);
      expect(cannotPersist.evidence_persisted).toBe(false);
      expect(cannotPersist.status).toBe('UNKNOWN');
      expect(cannotPersist.reason_codes).toContain('EVIDENCE_WRITE_FAILED');
      expect(await Bun.file(join(outside, 'runs')).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('verifies multiple active contracts in a single shared runner pass via runBatchVerification', async () => {
    const root = await fixture();
    try {
      const second = (await readFile(join(root, 'contracts/feature.md'), 'utf8'))
        .replace('feature_id: catalog.search', 'feature_id: catalog.filter');
      await writeFile(join(root, 'contracts/second.md'), second);
      const incomplete = (await readFile(join(root, 'contracts/feature.md'), 'utf8'))
        .replace('feature_id: catalog.search', 'feature_id: catalog.planned')
        .replaceAll('test_case_ids: [CatalogSearch::query]', 'test_case_ids: []');
      await writeFile(join(root, 'contracts/planned.md'), incomplete);
      const counterPath = join(root, 'runner-count.txt');
      const countScript = [
        'const fs = require("node:fs");',
        `const p = ${JSON.stringify(counterPath)};`,
        'const prev = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;',
        'fs.writeFileSync(p, String(prev + 1));',
        'fs.writeFileSync(process.argv[1], \'<testsuites><testsuite name="query"><testcase classname="CatalogSearch" name="query" /></testsuite></testsuites>\');',
      ].join(' ');
      await writeFile(join(root, '.verity/config.json'), JSON.stringify({
        contracts: { roots: ['contracts'] },
        runner: { command: [process.execPath, '-e', countScript, '{junit_report}'], timeout_ms: 5000 },
      }));

      const batch = await runBatchVerification(root);
      expect(Number(await readFile(counterPath, 'utf8'))).toBe(1);
      expect(batch).toMatchObject({ total: 3, passed: 2, failed: 0, unknown: 1 });
      expect(batch.results.find((r) => r.feature_id === 'catalog.search')).toMatchObject({ status: 'PASS', evidence_persisted: true });
      expect(batch.results.find((r) => r.feature_id === 'catalog.filter')).toMatchObject({ status: 'PASS', evidence_persisted: true });
      expect(batch.results.find((r) => r.feature_id === 'catalog.planned')).toMatchObject({ status: 'UNKNOWN', reason_codes: ['CONTRACT_INCOMPLETE'] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
