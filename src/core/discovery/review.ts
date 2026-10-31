import { relative, resolve, sep } from 'node:path';
import { readContractCatalog } from '../contracts/catalog';
import type { ContractCatalogDiagnostic, ContractCompleteness, FeatureContract } from '../contracts';
import type { ProjectDiscoveryOptions, TestDiscoveryReport } from './types';

export interface FeatureReviewContext {
  contract_path: string;
  /** Business expectations retain their decision sources and approval state. */
  business_context: FeatureContract;
  structural_completeness: ContractCompleteness;
  test_candidates: Array<{ test_id: string; file_path: string; basis: 'declared_test_file'; relevance_review: 'UNREVIEWED' }>;
  test_files_without_discovered_cases: string[];
  review_status: 'UNREVIEWED';
}

export interface TestReviewContext {
  scope: 'known_declared_invariants';
  invariant_discovery: 'NOT_EXHAUSTIVE';
  assertion_assessment: 'NOT_ASSESSED';
  execution_status: 'NOT_RUN';
  features: FeatureReviewContext[];
  tests_without_declared_feature: string[];
  catalog_diagnostics: ContractCatalogDiagnostic[];
  limitations: string[];
}

/** Assemble review inputs, never infer semantic coverage from a file or test name. */
export async function buildTestReviewContext(tests: TestDiscoveryReport, options: ProjectDiscoveryOptions = {}): Promise<TestReviewContext> {
  const cases = tests.packages.flatMap((pkg) => pkg.files.flatMap((file) => file.cases));
  const pathKey = (path: string) => relative(tests.root_dir, resolve(tests.root_dir, path)).split(sep).join('/');
  const result: TestReviewContext = {
    scope: 'known_declared_invariants',
    invariant_discovery: 'NOT_EXHAUSTIVE',
    assertion_assessment: 'NOT_ASSESSED',
    execution_status: 'NOT_RUN',
    features: [],
    tests_without_declared_feature: [],
    catalog_diagnostics: [],
    limitations: [
      'file_links_are_review_candidates_not_semantic_coverage',
      'discovery_ids_are_not_junit_ids',
      'business_decisions_require_authoritative_sources',
      'tests_without_declared_feature_are_not_proven_irrelevant',
    ],
  };
  if (tests.status !== 'complete') result.limitations.push('test_inventory_incomplete_or_unsupported');
  try {
    const catalog = await readContractCatalog(tests.root_dir, options.contract_roots, options.domain_roots);
    result.catalog_diagnostics = catalog.diagnostics;
    result.features = catalog.contracts.filter((entry) => entry.active).map((entry) => {
      const paths = new Set(entry.contract.implementation.test_files.map(pathKey));
      const candidates = cases.filter((test) => paths.has(pathKey(test.file_path)));
      return {
        contract_path: pathKey(entry.file_path),
        business_context: entry.contract,
        structural_completeness: entry.completeness,
        test_candidates: candidates.map((test) => ({ test_id: test.id, file_path: test.file_path, basis: 'declared_test_file' as const, relevance_review: 'UNREVIEWED' as const })),
        test_files_without_discovered_cases: [...paths].filter((path) => !candidates.some((test) => pathKey(test.file_path) === path)),
        review_status: 'UNREVIEWED' as const,
      };
    });
  } catch (error) {
    result.catalog_diagnostics.push({ code: 'CONTRACT_READ_FAILED', message: error instanceof Error ? error.message : String(error) });
  }
  const linked = new Set(result.features.flatMap((feature) => feature.test_candidates.map((test) => test.test_id)));
  result.tests_without_declared_feature = cases.filter((test) => !linked.has(test.id)).map((test) => test.id);
  return result;
}
