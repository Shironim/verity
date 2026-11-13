import { cp, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFeatureContract } from '../src/core/contracts';

export const internalFeatureFiles = [
  'docs/feature/workspace-init.md',
  'docs/feature/verity_discover.md',
  'docs/feature/source-inspect.md',
  'docs/feature/contract-scaffold.md',
  'docs/feature/contract-check.md',
  'docs/feature/domain-catalog-and-zone-governance.md',
  'docs/feature/verity_check.md',
  'docs/feature/verity_verify.md',
  'docs/feature/gate-evaluate.md',
];

export const plannedFeatureFiles = [
  'docs/feature/lifecycle-hooks.md',
];

/** Explicit test configuration; never depends on a developer's ignored .verity state. */
export async function createDogfoodingWorkspace(): Promise<string> {
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'verity-internal-dogfooding-'));
  const entries = ['src', 'tests', 'scripts', 'templates', 'docs', 'package.json', 'bun.lock',
    ...(await readdir(repository)).filter((name) => /^tsconfig.*\.json$/.test(name))];
  for (const entry of entries) await cp(join(repository, entry), join(root, entry), { recursive: true });
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
  await mkdir(join(root, '.verity/domains'), { recursive: true });
  const allCatalogContracts = [...internalFeatureFiles, ...plannedFeatureFiles].map((path) => readFeatureContract(join(root, path)).contract);
  const executedContracts = internalFeatureFiles.map((path) => readFeatureContract(join(root, path)).contract);
  for (const domain of new Set(allCatalogContracts.map((contract) => contract.domain))) {
    const features = allCatalogContracts.filter((contract) => contract.domain === domain).map((contract) => contract.feature_id);
    await writeFile(join(root, `.verity/domains/${domain}.md`), `---\ndomain_schema: verity.domain.v1\ndomain_id: ${domain}\nowner: dogfooding-fixture\nterms: []\nfeatures: ${JSON.stringify(features)}\nshared_rules: []\n---\n`);
  }
  const testFiles = [...new Set(executedContracts.flatMap((contract) => contract.implementation.test_files))].sort();
  await writeFile(join(root, '.verity/config.json'), JSON.stringify({
    contracts: { roots: ['docs/feature'] },
    domains: { roots: ['.verity/domains'] },
    runner: { command: [process.execPath, 'test', ...testFiles, '--reporter=junit', '--reporter-outfile={junit_report}'], timeout_ms: 120_000 },
    checks: [
      { id: 'typecheck', kind: 'typecheck', required: true, command: [process.execPath, 'run', 'typecheck'], inputs: ['src', 'tsconfig.json', 'package.json', 'bun.lock'] },
      { id: 'build', kind: 'build', required: true, command: [process.execPath, 'run', 'build'], inputs: ['src', 'scripts', 'tsconfig.json', 'tsconfig.build.json', 'package.json', 'bun.lock'] },
    ],
  }, null, 2));
  return root;
}
