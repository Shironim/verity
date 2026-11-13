import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTool } from '../src/mcp/tools';
import { readFileSync } from 'node:fs';

const roots: string[] = [];
const cliEntry = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'verity-surface-parity-'));
  roots.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'parity-fixture', scripts: { test: 'bun test' } }));
  writeFileSync(join(root, 'src/index.ts'), 'export function answer() { return 42; }');
  writeFileSync(join(root, 'tests/index.test.ts'), 'import { test, expect } from "bun:test"; import { answer } from "../src/index.js"; test("answer", () => expect(answer()).toBe(42));');
  return root;
}

function addContract(root: string): string {
  const featureId = 'PARITY-FEATURE';
  mkdirSync(join(root, '.verity/contracts'), { recursive: true });
  mkdirSync(join(root, '.verity/domains'), { recursive: true });
  let contract = readFileSync(new URL('./fixtures/contracts/yaml-feature-template.md', import.meta.url), 'utf8')
    .replace('replace.with.stable-feature-id', featureId)
    .replace('replace-with-domain-id', 'parity-domain')
    .replace('replace-with-owner', 'team')
    .replace('Describe included behavior.', 'Answer behavior.')
    .replace('State one expected business behavior.', 'An answer is returned.')
    .replace('Identify the user decision or authoritative domain rule.', 'Approved product decision.')
    .replace('State a property that must remain true.', 'Answer remains stable.')
    .replace('State the relevant conditions.', 'For valid input.')
    .replace('Name one explicit case within this invariant\'s scope.', 'Valid input case.')
    .replace('Link to the authoritative rule or decision.', 'docs/decision.md')
    .replace('Explain where the expected result comes from.', 'Independent expected answer.')
    .replace('Describe the initial condition.', 'A valid input exists.')
    .replace('Describe the action.', 'The query runs.')
    .replace('Describe the expected result.', 'The expected answer is returned.')
    .replace('Identify files that implement this behavior.', 'src/index.ts')
    .replace('Identify relevant existing test files.', 'tests/index.test.ts')
    .replace('  shared_rules:\n    - domain-id#rule-id', '  shared_rules: []');
  contract = contract.replace('status: draft', 'status: approved\napproval_review:\n  reviewer: reviewer\n  reviewed_at: "2026-10-30T00:00:00.000Z"\n  reference: docs/decision.md')
    .replace('open_questions:\n  - id: Q-1\n    question: Replace with an unresolved question, or remove this entry.\n    blocks_verification: true', 'open_questions: []');
  const contractPath = join(root, '.verity/contracts/feature.md');
  writeFileSync(contractPath, contract);
  writeFileSync(join(root, '.verity/domains/parity.md'), `---\ndomain_schema: verity.domain.v1\ndomain_id: parity-domain\nowner: team\nterms: []\nfeatures:\n  - ${featureId}\nshared_rules: []\n---\n`);
  return contractPath;
}

describe('CLI and MCP discovery parity', () => {
  it('returns the same project discovery and test inventory from shared core operations', async () => {
    const root = workspace();
    for (const [cliArgs, toolName, mcpArgs] of [
      [['discover', root], 'verity_discover', { rootDir: root }],
    ] as const) {
      const cli = Bun.spawnSync([process.execPath, cliEntry, ...cliArgs], { cwd: root });
      const cliValue = JSON.parse(cli.stdout.toString());
      expect(cliValue.project.packages).toHaveLength(1);
      expect(cliValue.tests.packages).toHaveLength(1);
      expect(cliValue.review_context.scope).toBe('known_declared_invariants');
      expect(cliValue.review_context.assertion_assessment).toBe('NOT_ASSESSED');
      expect(cliValue.review_context.tests_without_declared_feature).toHaveLength(1);
      expect(cliValue.tests.packages[0].files[0].cases[0].helper_references).toContainEqual(expect.objectContaining({ name: 'answer', resolution: 'resolved', source_path: 'src/index.ts' }));
      const mcp = await findTool(toolName)!.handler(mcpArgs);
      expect(mcp.isError).toBeUndefined();
      expect(JSON.parse(mcp.content[0].text)).toEqual(cliValue);
    }
  });

  it('hands business rules and structural gaps to the agent without claiming test coverage', async () => {
    const root = workspace();
    const contractPath = addContract(root);
    // Add a known condition with no scenario; existing green-looking tests do not close it.
    const source = readFileSync(contractPath, 'utf8').replace(
      '        description: Valid input case.',
      '        description: Valid input case.\n      - id: CASE-CONCURRENT\n        description: Two callers request the last item concurrently.',
    );
    writeFileSync(contractPath, source);
    writeFileSync(join(root, '.verity/contracts/rejected.md'), '---\ncontract_schema: broken\n---');
    const cli = Bun.spawnSync([process.execPath, cliEntry, 'discover', root], { cwd: root });
    const value = JSON.parse(cli.stdout.toString());
    const review = value.review_context;
    expect(review.invariant_discovery).toBe('NOT_EXHAUSTIVE');
    expect(review.execution_status).toBe('NOT_RUN');
    expect(review.catalog_diagnostics.length).toBeGreaterThan(0);
    expect(review.features).toHaveLength(1);
    const feature = review.features[0];
    expect(feature.business_context.requirements[0].statement).toBe('An answer is returned.');
    expect(feature.business_context.invariants[0].scope_cases).toHaveLength(2);
    expect(feature.structural_completeness.issues).toContainEqual(expect.objectContaining({ code: 'SCENARIO_MISSING' }));
    expect(feature.test_candidates).toHaveLength(1);
    expect(feature.test_candidates[0].relevance_review).toBe('UNREVIEWED');
    expect(feature.test_candidates[0].verification_mapping).toBe('UNVERIFIED');
    expect(feature.candidate_verification_mapping).toBe('UNVERIFIED');
    expect(feature.scenario_mappings).toHaveLength(feature.business_context.scenarios.length);
    expect(feature.scenario_mappings[0]).toMatchObject({ scenario_id: 'SCN-1', status: 'NO_JUNIT_TEST_IDS' });
    expect(feature.review_status).toBe('UNREVIEWED');
    expect(review.tests_without_declared_feature).toEqual([]);
    const mcp = await findTool('verity_discover')!.handler({ rootDir: root });
    expect(JSON.parse(mcp.content[0].text)).toEqual(value);

    const filteredById = await findTool('verity_discover')!.handler({ rootDir: root, featureId: 'PARITY-FEATURE' });
    expect(JSON.parse(filteredById.content[0].text).review_context.features).toHaveLength(1);
    const filteredEmpty = await findTool('verity_discover')!.handler({ rootDir: root, featureId: 'non.existent' });
    expect(JSON.parse(filteredEmpty.content[0].text).review_context.features).toHaveLength(0);
  });

  it('rejects malformed MCP paths rather than coercing objects to strings', async () => {
    const mcp = await findTool('verity_check')!.handler({ filePath: { path: 'contract.md' } });
    expect(mcp.isError).toBe(true);
    expect(mcp.content[0].text).toContain("Argument 'filePath' must be a non-empty string.");
  });

  it('returns the same per-invariant gate report from CLI and MCP', async () => {
    const root = workspace();
    const contractPath = addContract(root);
    const cli = Bun.spawnSync([process.execPath, cliEntry, 'gate', 'evaluate', contractPath], { cwd: root });
    if (!cli.stdout.toString().trim()) throw new Error(cli.stderr.toString());
    const cliValue = JSON.parse(cli.stdout.toString());
    expect(cli.exitCode).toBe(2);
    expect(cliValue.gate).toBe('BLOCK');
    expect(cliValue.scope.invariant_ids).toEqual(['INV-1']);
    const mcp = await findTool('verity_check')!.handler({ filePath: contractPath, rootDir: root });
    expect(mcp.isError).toBeUndefined();
    const mcpValue = JSON.parse(mcp.content[0].text);
    expect(mcpValue).toMatchObject(cliValue);
    expect(mcpValue.completeness.status).toBe('INCOMPLETE');
    expect(mcpValue.action_required).toContainEqual(expect.objectContaining({ code: 'RESOLVE_CONTRACT_GAPS' }));
  });
});
