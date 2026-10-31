import { discoverWorkspaceTests } from '../../core/discovery';

export async function runDiscoveryCommand(rootDir: string): Promise<void> {
  const result = await discoverWorkspaceTests(rootDir);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.project.status === 'complete' && result.tests.status === 'complete' ? 0 : 2;
}
