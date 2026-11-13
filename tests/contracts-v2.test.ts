import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ContractReadError, inspectContractCompleteness, parseFeatureContract, readFeatureContract } from '../src/core/contracts';

const template = await readFile(new URL('./fixtures/contracts/yaml-feature-template.md', import.meta.url), 'utf8');

describe('feature contract v2', () => {
  it('parses explicit invariant scope, scenario oracle, and scenario-verifier relations', () => {
    const contract = parseFeatureContract(template);

    expect(contract.contract_schema).toBe('verity.feature.v2');
    expect(contract.invariants[0].scope_cases.map((scopeCase) => scopeCase.id)).toEqual(['CASE-1']);
    expect(contract.scenarios[0].coverage[0]).toEqual({ invariant_id: 'INV-1', scope_case_ids: ['CASE-1'] });
    expect(contract.scenarios[0].oracle?.reference).toBeTruthy();
    expect(contract.verifications[0].covers_scenarios).toEqual(['SCN-1']);
  });

  it('rejects version 1 without compatibility parsing', () => {
    expect(() => parseFeatureContract(template.replace('verity.feature.v2', 'verity.feature.v1')))
      .toThrow("Contract field 'contract_schema' must equal 'verity.feature.v2'.");
  });

  it('rejects duplicate YAML keys and non-positive or fractional numeric revisions', () => {
    expect(() => parseFeatureContract(template.replace('revision: 1', 'revision: 1\nrevision: 2')))
      .toThrow('Invalid contract YAML');
    expect(() => parseFeatureContract(template.replace('revision: 1', 'revision: 0')))
      .toThrow('positive safe integer');
    expect(() => parseFeatureContract(template.replace('revision: 1', 'revision: 1.5')))
      .toThrow('positive safe integer');
  });

  it('requires sourced scope exclusions so they cannot silently waive obligations', () => {
    const acceptedExclusion = template.replace('excludes: []', `excludes:
    - id: EXC-1
      statement: The accepted scope excludes archival export.
      source: User decision recorded in the feature review.`);
    const contract = parseFeatureContract(acceptedExclusion);

    expect(contract.scope.excludes[0]).toEqual({
      id: 'EXC-1',
      statement: 'The accepted scope excludes archival export.',
      source: 'User decision recorded in the feature review.',
    });
    expect(() => parseFeatureContract(acceptedExclusion.replace('      source: User decision recorded in the feature review.\n', '')))
      .toThrow("Contract field 'scope.excludes[0].source' must be a non-empty string.");
  });

  it('reports unrepresented scope cases, missing oracle, and missing required verifier separately', () => {
    const contract = parseFeatureContract(template);
    contract.scenarios[0].coverage = [];
    contract.scenarios[0].oracle = undefined;
    contract.verifications[0].covers_scenarios = [];

    const result = inspectContractCompleteness(contract);
    const codes = result.issues.map((issue) => issue.code);

    expect(codes).toContain('SCENARIO_MISSING');
    expect(codes).toContain('SCENARIO_ORACLE_MISSING');
    expect(codes).toContain('SCENARIO_VERIFIER_MISSING');
  });

  it('reports a missing expected-result source and an unowned scenario specifically', () => {
    const withoutOracleSource = parseFeatureContract(template.replace(
      '      expected_result_source: Explain where the expected result comes from.\n',
      '',
    ));
    withoutOracleSource.scenarios[0].coverage = [];

    const result = inspectContractCompleteness(withoutOracleSource);
    const codes = result.issues.map((issue) => issue.code);

    expect(codes).toContain('SCENARIO_EXPECTED_RESULT_SOURCE_MISSING');
    expect(codes).toContain('SCENARIO_COVERAGE_MISSING');
    expect(codes).not.toContain('SCENARIO_ORACLE_MISSING');
  });

  it('reports dangling requirement, invariant, scope-case, and verifier scenario IDs', () => {
    const contract = parseFeatureContract(template);
    contract.invariants[0].requirement_ids = ['REQ-UNKNOWN'];
    contract.scenarios[0].coverage = [
      { invariant_id: 'INV-UNKNOWN', scope_case_ids: ['CASE-UNKNOWN'] },
      { invariant_id: 'INV-1', scope_case_ids: ['CASE-UNKNOWN'] },
    ];
    contract.verifications[0].covers_scenarios = ['SCN-UNKNOWN'];

    const codes = inspectContractCompleteness(contract).issues.map((issue) => issue.code);

    expect(codes).toContain('UNKNOWN_REQUIREMENT');
    expect(codes).toContain('UNKNOWN_INVARIANT');
    expect(codes).toContain('UNKNOWN_SCOPE_CASE');
    expect(codes).toContain('VERIFICATION_SCENARIO_MISSING');
  });

  it('keeps required adapter support separate in the query/filter/pagination/count example', async () => {
    const example = await readFile(new URL('./fixtures/contracts/query-feature-contract-v2.md', import.meta.url), 'utf8');
    const contract = parseFeatureContract(example);
    const issues = inspectContractCompleteness(contract).issues;

    expect(contract.invariants).toHaveLength(1);
    expect(contract.invariants[0].scope_cases.map((scopeCase) => scopeCase.id)).toEqual([
      'CASE-QUERY', 'CASE-FILTER', 'CASE-PAGINATION', 'CASE-COUNT',
    ]);
    expect(issues.filter((issue) => issue.code === 'SCENARIO_MISSING')).toHaveLength(2);
    expect(issues).toContainEqual(expect.objectContaining({ code: 'SCENARIO_VERIFIER_MISSING', entity_id: 'SCN-FILTER' }));
    expect(issues).not.toContainEqual(expect.objectContaining({ code: 'VERIFIER_UNSUPPORTED' }));
  });

  it('keeps unsupported required verifier capability separate from contract validity', () => {
    const contract = parseFeatureContract(template);
    contract.verifications[0].kind = 'formal';
    contract.verifications[0].test_case_ids = [];
    contract.open_questions = [];

    const result = inspectContractCompleteness(contract);

    expect(result.issues).not.toContainEqual(expect.objectContaining({ code: 'VERIFIER_UNSUPPORTED' }));
    expect(result.status).toBe('COMPLETE');
  });

  it('requires a review record before an approved contract is complete and accepts UTC ISO timestamps without milliseconds', () => {
    const contract = parseFeatureContract(template);
    contract.status = 'approved';

    const result = inspectContractCompleteness(contract);

    expect(result.issues.map((issue) => issue.code)).toContain('APPROVAL_RECORD_MISSING');

    const approved = parseFeatureContract(
      template.replace(
        'status: draft',
        'status: approved\napproval_review:\n  reviewer: reviewer\n  reviewed_at: "2026-11-13T19:38:48Z"\n  reference: docs/decision.md',
      ),
    );
    expect(approved.approval_review?.reviewed_at).toBe('2026-11-13T19:38:48Z');
  });

  it('keeps file I/O failures distinct from malformed contract input', () => {
    let missingFileError: unknown;
    try {
      readFeatureContract(`missing-${randomUUID()}.md`);
    } catch (error) {
      missingFileError = error;
    }

    expect(missingFileError).toBeInstanceOf(ContractReadError);
    expect(() => parseFeatureContract('---\ninvalid: [\n---')).toThrow('Invalid contract YAML');
  });
});
