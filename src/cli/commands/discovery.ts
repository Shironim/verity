import { discoverWorkspaceTests, type ProjectDiscoveryOptions } from '../../core/discovery';

export async function runDiscoveryCommand(rootDir: string, options: ProjectDiscoveryOptions = {}): Promise<void> {
  const result = await discoverWorkspaceTests(rootDir, options);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.project.status === 'complete' && result.tests.status === 'complete' ? 0 : 2;
}
