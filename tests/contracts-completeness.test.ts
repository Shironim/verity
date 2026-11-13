import { describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  assessObligations,
  inspectContractCompleteness,
  parseFeatureContract,
} from '../src/core/contracts';
import type { ContractCatalog, FeatureContract, ObligationTestEvidence } from '../src/core/contracts';

const queryExample = await readFile(new URL('./fixtures/contracts/query-feature-contract-v2.md', import.meta.url), 'utf8');

function catalogFor(contract: FeatureContract, active = true): ContractCatalog {
  return {
    root_dir: '/workspace',
    roots: ['/workspace/.verity/contracts'],
    domains: [{
      domain_schema: 'verity.domain.v1',
      domain_id: contract.domain,
      owner: contract.owner,
      terms: [],
      features: [contract.feature_id],
      shared_rules: [],
      file_path: '/workspace/.verity/domains/catalog.md',
      active: true,
    }],
    domain_roots: ['/workspace/.verity/domains'],
    contracts: [{
      file_path: '/workspace/.verity/contracts/search.md',
      contract,
      completeness: inspectContractCompleteness(contract),
      active,
    }],
    diagnostics: active ? [] : [{
      code: 'DUPLICATE_FEATURE_ID',
      entity_id: contract.feature_id,
      file_path: '/workspace/.verity/contracts/search.md',
      message: 'Duplicate feature owner.',
    }],
  };
}

function queryEvidence(contract: FeatureContract, results: ObligationTestEvidence['required_tests']): ObligationTestEvidence {
  return {
    feature_id: contract.feature_id,
    contract_revision: contract.revision,
    required_tests: results,
  };
}

function queryFilterPaginationCountContract(): FeatureContract {
  const contract = parseFeatureContract(queryExample);
  contract.verifications[0].test_case_ids = ['CatalogSearch::query'];
  contract.verifications.push(
    {
      id: 'VER-FILTER',
      covers_scenarios: ['SCN-FILTER'],
      kind: 'junit',
      test_case_ids: ['CatalogSearch::filter'],
      required: true,
    },
    {
      id: 'VER-COUNT',
      covers_scenarios: ['SCN-COUNT'],
      kind: 'junit',
      test_case_ids: ['CatalogSearch::count'],
      required: true,
    },
  );
  contract.scenarios.push({
    id: 'SCN-COUNT',
    coverage: [{ invariant_id: 'INV-MATCHING-SET', scope_case_ids: ['CASE-COUNT'] }],
    oracle: {
      reference: 'Accepted count rule.',
      expected_result_source: 'Expected count before pagination.',
    },
    given: 'Matching records exceed the requested page size.',
    when: 'A caller requests a page and total count.',
    then: 'The returned count includes matching records from all pages.',
  });
  return contract;
}

describe('contract obligation assessment', () => {
  it('shows query pass, filter skipped, pagination without scenario, and count without result distinctly', () => {
    const contract = queryFilterPaginationCountContract();
    contract.scope.excludes = [{
      id: 'EXC-EXPORT',
      statement: 'Export is outside the explicit search scope.',
      source: 'Decision record DEC-SEARCH-9.',
    }];
    const catalog = catalogFor(contract);
    const evidence = queryEvidence(contract, [
      { id: 'CatalogSearch::query', status: 'PASSED' },
      { id: 'CatalogSearch::filter', status: 'SKIPPED' },
      { id: 'CatalogSearch::count', status: 'MISSING' },
    ]);

    const report = assessObligations(contract, catalog, evidence);
    const byScope = new Map(report.obligations.map((obligation) => [obligation.scope_case_id, obligation]));

    expect(byScope.get('CASE-QUERY')).toMatchObject({ status: 'PASS', state: 'PASS' });
    expect(byScope.get('CASE-FILTER')).toMatchObject({ status: 'UNKNOWN', state: 'SKIPPED' });
    expect(byScope.get('CASE-FILTER')?.reason_codes).toContain('REQUIRED_TEST_SKIPPED');
    expect(byScope.get('CASE-PAGINATION')).toMatchObject({ status: 'UNKNOWN', state: 'SCENARIO_MISSING' });
    expect(byScope.get('CASE-COUNT')).toMatchObject({ status: 'UNKNOWN', state: 'TEST_RESULT_MISSING' });
    expect(byScope.get('CASE-COUNT')?.reason_codes).toContain('REQUIRED_TEST_NOT_FOUND');
    expect(report.status).toBe('UNKNOWN');
    expect(report.obligations).toHaveLength(4);
    expect(report.obligations.some((obligation) => obligation.scope_case_id === 'EXC-EXPORT')).toBe(false);
  });

  it('preserves many-to-many scenario/verifier identity when separate verifiers reuse one test ID', () => {
    const contract = parseFeatureContract(queryExample);
    contract.open_questions = [];
    contract.verifications[0].test_case_ids = ['CatalogSearch::shared'];
    contract.scenarios.push({
      ...contract.scenarios[0],
      id: 'SCN-QUERY-ALIAS',
      coverage: [{ invariant_id: 'INV-MATCHING-SET', scope_case_ids: ['CASE-QUERY'] }],
    });
    contract.verifications.push({
      id: 'VER-QUERY-ALIAS',
      covers_scenarios: ['SCN-QUERY-ALIAS'],
      kind: 'junit',
      test_case_ids: ['CatalogSearch::shared'],
      required: true,
    });

    const report = assessObligations(
      contract,
      catalogFor(contract),
      queryEvidence(contract, [{ id: 'CatalogSearch::shared', status: 'PASSED' }]),
    );
    const queryObligation = report.obligations.find((obligation) => obligation.scope_case_id === 'CASE-QUERY');

    expect(queryObligation?.scenario_ids).toEqual(['SCN-QUERY', 'SCN-QUERY-ALIAS']);
    expect(queryObligation?.verifiers.map(({ scenario_id, verifier_id, test_case_ids }) => ({
      scenario_id,
      verifier_id,
      test_case_ids,
    }))).toEqual([
      { scenario_id: 'SCN-QUERY', verifier_id: 'VER-QUERY', test_case_ids: ['CatalogSearch::shared'] },
      { scenario_id: 'SCN-QUERY-ALIAS', verifier_id: 'VER-QUERY-ALIAS', test_case_ids: ['CatalogSearch::shared'] },
    ]);
    expect(queryObligation?.status).toBe('PASS');
  });

  it('keeps a sourced non-applicability declaration distinct from verified PASS', () => {
    const contractWithDecision = parseFeatureContract(queryExample.replace(
      '    source: Illustrative only; replace with an accepted user decision.\n',
      `    source: Illustrative only; replace with an accepted user decision.\n    non_applicability:\n      id: N/A-SEARCH\n      reason: The accepted decision excludes this requirement from the current feature scope.\n      source: Decision record DEC-SEARCH-4.\n`,
    ));
    expect(contractWithDecision.requirements[0].non_applicability?.source).toBe('Decision record DEC-SEARCH-4.');
    const contract = contractWithDecision;
    contract.invariants = [];
    contract.scenarios = [];
    contract.verifications = [];
    contract.open_questions = [];

    const report = assessObligations(contract, catalogFor(contract));

    expect(report.requirements[0]).toMatchObject({ status: 'NOT_APPLICABLE', reason_codes: ['REQUIREMENT_NOT_APPLICABLE'] });
    expect(report.status).toBe('UNKNOWN');
    expect(report.reason_codes).toContain('NO_OBLIGATIONS');
    expect(report.requirements[0].status).not.toBe('PASS');
  });

  it('does not treat an inactive catalog owner or stale evidence as a passing assessment', () => {
    const contract = parseFeatureContract(queryExample);
    contract.open_questions = [];
    contract.verifications[0].test_case_ids = ['CatalogSearch::query'];
    const inactiveOwner = assessObligations(
      contract,
      catalogFor(contract, false),
      queryEvidence(contract, [{ id: 'CatalogSearch::query', status: 'PASSED' }]),
    );
    const staleEvidence = assessObligations(
      contract,
      catalogFor(contract),
      { ...queryEvidence(contract, [{ id: 'CatalogSearch::query', status: 'PASSED' }]), contract_revision: 0 },
    );

    expect(inactiveOwner.status).toBe('UNKNOWN');
    expect(inactiveOwner.contract_status).toBe('INVALID');
    expect(inactiveOwner.reason_codes).toContain('DUPLICATE_FEATURE_ID');
    expect(staleEvidence.status).toBe('UNKNOWN');
    expect(staleEvidence.reason_codes).toContain('EVIDENCE_STALE');
  });

  it('reports an absent obligation catalog entry without inventing a passing result', () => {
    const contract = parseFeatureContract(queryExample);
    contract.open_questions = [];
    const catalog = catalogFor(contract);
    catalog.contracts = [];

    const report = assessObligations(contract, catalog);

    expect(report.contract_status).toBe('NOT_FOUND');
    expect(report.status).toBe('UNKNOWN');
    expect(report.reason_codes).toContain('CONTRACT_NOT_FOUND');
    expect(report.obligations.every((obligation) => obligation.status !== 'PASS')).toBe(true);
  });

  it('reports an unlinked requirement and keeps unexecuted scope obligations NOT_RUN', () => {
    const contract = parseFeatureContract(queryExample);
    contract.open_questions = [];
    contract.requirements.push({
      id: 'REQ-ORPHAN',
      statement: 'An explicit requirement with no invariant.',
      source: 'Decision record DEC-ORPHAN.',
    });

    const report = assessObligations(contract, catalogFor(contract));
    const queryObligation = report.obligations.find((obligation) => obligation.scope_case_id === 'CASE-QUERY');
    const orphanRequirement = report.requirements.find((requirement) => requirement.requirement_id === 'REQ-ORPHAN');

    expect(orphanRequirement).toMatchObject({ status: 'UNKNOWN', reason_codes: ['REQUIREMENT_WITHOUT_INVARIANT'] });
    expect(queryObligation).toMatchObject({ status: 'NOT_RUN', state: 'NOT_RUN' });
    expect(report.status).toBe('UNKNOWN');
  });

  it('reports unsupported required adapters without confusing them with structural contract gaps', () => {
    const contract = parseFeatureContract(queryExample);
    contract.open_questions = [];
    contract.invariants[0].scope_cases = [contract.invariants[0].scope_cases[0]];
    contract.scenarios = [contract.scenarios[0]];
    contract.verifications[0].covers_scenarios = ['SCN-QUERY'];
    contract.verifications[0].kind = 'formal';

    const report = assessObligations(contract, catalogFor(contract));
    const queryObligation = report.obligations.find((obligation) => obligation.scope_case_id === 'CASE-QUERY');

    expect(report.completeness.status).toBe('COMPLETE');
    expect(queryObligation).toMatchObject({ status: 'UNKNOWN', reason_codes: ['VERIFIER_UNSUPPORTED'] });
  });
});
