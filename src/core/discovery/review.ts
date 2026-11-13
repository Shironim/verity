import { relative, resolve, sep } from 'node:path';
import { readContractCatalog, type ContractCatalog } from '../contracts/catalog';
import type { AdvisorySignal, ContractDocumentDiff } from '../contracts/diff';
import type { ContractCompleteness, FeatureContract } from '../contracts/types';
import type { ContractCatalogDiagnostic } from '../contracts/catalog';
import type { AssessmentReasonCode } from '../results';
import { assessFeatureEvidence } from '../verification/freshness';
import type { VerificationDiagnostic } from '../verification/types';
import type { DependencyDiagnostic } from '../storage/dependency-graph';
import type { DiscoveredTestCase, DiscoveredTestSuite, ProjectDiscoveryOptions, TestDiscoveryReport } from './types';

export type TestQualityWarning = 'ZERO_ASSERTIONS' | 'MOCK_HEAVY_TEST' | 'SKIPPED_OR_TODO';

export interface ScenarioSummary {
  total: number;
  happy: number;
  unhappy: number;
  edge: number;
  unspecified: number;
  missing_happy: boolean;
  missing_unhappy: boolean;
  missing_edge: boolean;
  edge_guidance?: string;
}

export interface FeatureReviewContext {
  contract_path: string;
  /** Business expectations retain their decision sources and approval state. */
  business_context: FeatureContract;
  structural_completeness: ContractCompleteness;
  diagnostics?: VerificationDiagnostic[];
  dependency_diagnostics?: DependencyDiagnostic[];
  freshness_status?: 'CURRENT' | 'STALE' | 'NOT_RUN' | 'INVALID';
  changed_transitive_files?: Array<{ path: string; imported_by?: string; hop: number }>;
  reason_codes?: AssessmentReasonCode[];
  advisory_signals?: AdvisorySignal[];
  document_diffs?: ContractDocumentDiff[];
  scenario_summary?: ScenarioSummary;
  scenario_mappings: Array<{
    scenario_id: string;
    kind: 'happy' | 'unhappy' | 'edge' | 'unspecified';
    verifier_ids: string[];
    required_verifier_ids: string[];
    declared_junit_test_ids: string[];
    status: 'NO_VERIFIER' | 'NO_JUNIT_TEST_IDS' | 'DECLARED_JUNIT';
    quality_warnings?: TestQualityWarning[];
    reason_codes?: AssessmentReasonCode[];
  }>;
  test_candidates: Array<{
    test_id: string;
    file_path: string;
    basis: 'declared_test_file';
    relevance_review: 'UNREVIEWED';
    verification_mapping: 'UNVERIFIED';
    assertion_count: number;
    assertion_signals: string[];
    mock_count: number;
    mock_signals: string[];
    quality_warnings: TestQualityWarning[];
  }>;
  /** Source declarations cannot be matched to runtime JUnit IDs by name alone. */
  candidate_verification_mapping: 'UNVERIFIED';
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

export function matchJUnitIdToTestCases(
  junitId: string,
  candidates: DiscoveredTestCase[],
  suitesById: Map<string, DiscoveredTestSuite>,
): DiscoveredTestCase[] {
  const sepIndex = junitId.lastIndexOf('::');
  if (sepIndex !== -1) {
    const classOrSuite = junitId.slice(0, sepIndex);
    const caseName = junitId.slice(sepIndex + 2);
    return candidates.filter((test) => {
      if (test.id === junitId) return true;
      if (test.name !== caseName) return false;
      if (test.file_path === classOrSuite) return true;
      const suiteNames = test.suite_ids
        .map((suiteId) => suitesById.get(suiteId)?.name ?? null)
        .filter((name): name is string => Boolean(name));
      if (suiteNames.length === 0) return false;
      return suiteNames.includes(classOrSuite)
        || suiteNames.join(' > ') === classOrSuite
        || suiteNames.join(' ') === classOrSuite
        || suiteNames.join('.') === classOrSuite
        || suiteNames.join('::') === classOrSuite;
    });
  }
  return candidates.filter((test) => test.id === junitId || test.name === junitId);
}

export function computeCandidateQualityWarnings(test: DiscoveredTestCase): TestQualityWarning[] {
  const assertionCount = test.assertion_count ?? test.assertion_signals.length;
  const mockCount = test.mock_count ?? test.mock_signals.length;
  const warnings: TestQualityWarning[] = [];
  if (assertionCount === 0) warnings.push('ZERO_ASSERTIONS');
  if (mockCount >= 3 || (mockCount >= 2 && mockCount >= assertionCount)) {
    warnings.push('MOCK_HEAVY_TEST');
  }
  if (test.declared_disposition === 'skipped' || test.declared_disposition === 'todo') {
    warnings.push('SKIPPED_OR_TODO');
  }
  return warnings;
}

/** Assemble review inputs, never infer semantic coverage from a file or test name. */
export async function buildTestReviewContext(tests: TestDiscoveryReport, options: ProjectDiscoveryOptions = {}, catalogContext?: ContractCatalog): Promise<TestReviewContext> {
  const allFiles = tests.packages.flatMap((pkg) => pkg.files);
  const cases = allFiles.flatMap((file) => file.cases);
  const suitesById = new Map<string, DiscoveredTestSuite>(
    allFiles.flatMap((file) => file.suites.map((suite) => [suite.id, suite] as const)),
  );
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
      'candidate_verification_mapping_requires_explicit_source_to_runtime_evidence',
      'declared_scenario_mappings_are_not_execution_or_semantic_coverage',
      'business_decisions_require_authoritative_sources',
      'tests_without_declared_feature_are_not_proven_irrelevant',
    ],
  };
  if (tests.status !== 'complete') result.limitations.push('test_inventory_incomplete_or_unsupported');

  try {
    const catalog = catalogContext ?? await readContractCatalog(tests.root_dir, options.contract_roots, options.domain_roots);
    result.catalog_diagnostics = catalog.diagnostics;

    const activeEntries = catalog.contracts.filter((entry) => entry.active);
    result.features = await Promise.all(activeEntries.map(async (entry) => {
      const paths = new Set(entry.contract.implementation.test_files.map(pathKey));
      const candidates = cases.filter((test) => paths.has(pathKey(test.file_path)));
      const scenarios = entry.contract.scenarios;
      const happy = scenarios.filter((s) => s.kind === 'happy').length;
      const unhappy = scenarios.filter((s) => s.kind === 'unhappy').length;
      const edge = scenarios.filter((s) => s.kind === 'edge').length;
      const unspecified = scenarios.filter((s) => !s.kind).length;

      const featureReasonCodes = new Set<AssessmentReasonCode>();
      const advisorySignals: AdvisorySignal[] = [];
      const documentDiffs: ContractDocumentDiff[] = [];
      let freshnessStatus: FeatureReviewContext['freshness_status'];
      let changedTransitiveFiles: Array<{ path: string; imported_by?: string; hop: number }> = [];

      const assessment = await assessFeatureEvidence(tests.root_dir, entry.file_path, entry.contract, catalog);
      freshnessStatus = assessment.freshness;
      changedTransitiveFiles = assessment.changedTransitiveFiles;
      advisorySignals.push(...assessment.advisorySignals);
      documentDiffs.push(...assessment.documentDiffs);
      for (const reason of assessment.reasonCodes) featureReasonCodes.add(reason);

      const scenarioMappings: FeatureReviewContext['scenario_mappings'] = scenarios.map((scenario) => {
        const verifiers = entry.contract.verifications.filter((verifier) => verifier.covers_scenarios.includes(scenario.id));
        const junitIds = [...new Set(verifiers.filter((verifier) => verifier.kind === 'junit').flatMap((verifier) => verifier.test_case_ids))];
        const matchedSet = new Map<string, DiscoveredTestCase>();
        for (const junitId of junitIds) {
          for (const matched of matchJUnitIdToTestCases(junitId, candidates, suitesById)) {
            matchedSet.set(matched.id, matched);
          }
        }
        const scenarioWarnings: TestQualityWarning[] = [];
        for (const c of matchedSet.values()) {
          for (const w of computeCandidateQualityWarnings(c)) {
            if (!scenarioWarnings.includes(w)) scenarioWarnings.push(w);
          }
        }
        const scenarioReasons: AssessmentReasonCode[] = [];
        if (scenarioWarnings.includes('ZERO_ASSERTIONS') || scenarioWarnings.includes('SKIPPED_OR_TODO')) {
          scenarioReasons.push('WEAK_TEST_ORACLE_SUSPECTED');
          featureReasonCodes.add('WEAK_TEST_ORACLE_SUSPECTED');
        }
        return {
          scenario_id: scenario.id,
          kind: scenario.kind ?? 'unspecified',
          verifier_ids: verifiers.map((verifier) => verifier.id),
          required_verifier_ids: verifiers.filter((verifier) => verifier.required).map((verifier) => verifier.id),
          declared_junit_test_ids: junitIds,
          status: verifiers.length === 0 ? 'NO_VERIFIER' : junitIds.length === 0 ? 'NO_JUNIT_TEST_IDS' : 'DECLARED_JUNIT',
          ...(scenarioWarnings.length > 0 ? { quality_warnings: scenarioWarnings } : {}),
          ...(scenarioReasons.length > 0 ? { reason_codes: scenarioReasons } : {}),
        };
      });

      const orderedReasonCodes = [...featureReasonCodes].sort();

      return {
        contract_path: pathKey(entry.file_path),
        business_context: entry.contract,
        ...(assessment.diagnostics.length ? { diagnostics: assessment.diagnostics } : {}),
        ...(assessment.scope.graph.diagnostics.length ? { dependency_diagnostics: assessment.scope.graph.diagnostics } : {}),
        structural_completeness: entry.completeness,
        ...(freshnessStatus !== undefined ? { freshness_status: freshnessStatus } : {}),
        ...(changedTransitiveFiles.length > 0 ? { changed_transitive_files: changedTransitiveFiles } : {}),
        ...(orderedReasonCodes.length > 0 ? { reason_codes: orderedReasonCodes } : {}),
        ...(advisorySignals.length > 0 ? { advisory_signals: advisorySignals } : {}),
        ...(documentDiffs.length > 0 ? { document_diffs: documentDiffs } : {}),
        scenario_summary: {
          total: scenarios.length,
          happy,
          unhappy,
          edge,
          unspecified,
          missing_happy: happy === 0,
          missing_unhappy: unhappy === 0,
          missing_edge: edge === 0,
          ...(edge === 0 ? { edge_guidance: 'Edge scenarios are conditional upon concrete concurrency or boundary risks. Do not fabricate cosmetic edges.' } : {}),
        },
        scenario_mappings: scenarioMappings,
        test_candidates: candidates.map((test) => {
          const assertionCount = test.assertion_count ?? test.assertion_signals.length;
          const mockCount = test.mock_count ?? test.mock_signals.length;
          const qualityWarnings = computeCandidateQualityWarnings(test);
          return {
            test_id: test.id,
            file_path: test.file_path,
            basis: 'declared_test_file' as const,
            relevance_review: 'UNREVIEWED' as const,
            verification_mapping: 'UNVERIFIED' as const,
            assertion_count: assertionCount,
            assertion_signals: test.assertion_signals,
            mock_count: mockCount,
            mock_signals: test.mock_signals,
            quality_warnings: qualityWarnings,
          };
        }),
        candidate_verification_mapping: 'UNVERIFIED' as const,
        test_files_without_discovered_cases: [...paths].filter((path) => !candidates.some((test) => pathKey(test.file_path) === path)),
        review_status: 'UNREVIEWED' as const,
      };
    }));
  } catch (error) {
    result.catalog_diagnostics.push({ code: 'CONTRACT_READ_FAILED', message: error instanceof Error ? error.message : String(error) });
  }
  const linked = new Set(result.features.flatMap((feature) => feature.test_candidates.map((test) => test.test_id)));
  result.tests_without_declared_feature = cases.filter((test) => !linked.has(test.id)).map((test) => test.id);
  return result;
}
