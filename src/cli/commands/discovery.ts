import { discoverWorkspaceTests, stripDiscoverySourceSlices, type ProjectDiscoveryOptions } from '../../core/discovery';

export async function runDiscoveryCommand(
  rootDir: string,
  options: ProjectDiscoveryOptions & { summary?: boolean } = {},
): Promise<void> {
  const { summary, ...projectOptions } = options;
  const raw = await discoverWorkspaceTests(rootDir, projectOptions);
  const result = summary ? stripDiscoverySourceSlices(raw) : raw;
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.project.status === 'complete' && result.tests.status === 'complete' ? 0 : 2;
}
