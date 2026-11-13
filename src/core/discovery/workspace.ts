import { discoverProject } from './project';
import { discoverTests } from './tests';
import { buildTestReviewContext, type TestReviewContext } from './review';
import { readContractCatalog } from '../contracts/catalog';
import type { ProjectDiscoveryOptions, ProjectDiscoveryReport, TestDiscoveryReport } from './types';

export interface WorkspaceTestDiscoveryReport {
  project: ProjectDiscoveryReport;
  tests: TestDiscoveryReport;
  review_context: TestReviewContext;
}

/** Return a copy of a discovery report with verbose source_slice strings omitted for compact CLI/MCP summaries. */
export function stripDiscoverySourceSlices(report: WorkspaceTestDiscoveryReport): WorkspaceTestDiscoveryReport {
  return {
    project: report.project,
    tests: {
      ...report.tests,
      packages: report.tests.packages.map((pkg) => ({
        ...pkg,
        files: pkg.files.map((file) => ({
          ...file,
          suites: file.suites.map(({ source_slice: _s, ...suite }) => suite as typeof file.suites[number]),
          cases: file.cases.map(({ source_slice: _s, helper_references, ...testCase }) => ({
            ...testCase,
            helper_references: helper_references.map(({ source_slice: _hs, ...ref }) => ref),
          }) as typeof file.cases[number]),
          helpers: file.helpers.map(({ source_slice: _s, ...helper }) => helper as typeof file.helpers[number]),
          ...(file.hook_contexts
            ? { hook_contexts: file.hook_contexts.map(({ source_slice: _s, ...ctx }) => ctx as NonNullable<typeof file.hook_contexts>[number]) }
            : {}),
        })),
      })),
    },
    review_context: report.review_context,
  };
}

/** One shared core entry point for the test inventory and its package context. */
export async function discoverWorkspaceTests(rootDir: string = process.cwd(), options: ProjectDiscoveryOptions = {}): Promise<WorkspaceTestDiscoveryReport> {
  const catalog = await readContractCatalog(rootDir, options.contract_roots, options.domain_roots);
  const project = await discoverProject(rootDir, options, catalog);
  const tests = await discoverTests(project);
  const review_context = await buildTestReviewContext(tests, options, catalog);
  return { project, tests, review_context };
}
