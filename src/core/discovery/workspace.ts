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

/** One shared core entry point for the test inventory and its package context. */
export async function discoverWorkspaceTests(rootDir: string = process.cwd(), options: ProjectDiscoveryOptions = {}): Promise<WorkspaceTestDiscoveryReport> {
  const catalog = await readContractCatalog(rootDir, options.contract_roots, options.domain_roots);
  const project = await discoverProject(rootDir, options, catalog);
  const tests = await discoverTests(project);
  const review_context = await buildTestReviewContext(tests, options, catalog);
  return { project, tests, review_context };
}
