import { createHash } from 'node:crypto';
import { hasSymlinkSegment, isWithin, readBoundedWorkspaceFile } from '../workspace-files';
export { readBoundedWorkspaceFile } from '../workspace-files';
import { resolveFeatureDependencyGraph } from '../storage/dependency-graph';
import { commandCheckInputPaths } from './checks';
import type { VerificationConfig, VerificationInputSnapshot } from './types';
import { relative, resolve, sep } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import type { ContractCatalog } from '../contracts/catalog';
import type { FeatureContract } from '../contracts/types';

/** Domain documents are verification inputs even when they are not implementation files. */
export function domainInputPaths(contract: FeatureContract, catalog: ContractCatalog): string[] {
  const domainIds = new Set([
    contract.domain,
    ...contract.integrations.shared_rules.map((reference) => reference.split('#')[0]!),
  ]);
  return [...new Set(catalog.domains
    .filter((domain) => domain.active && domainIds.has(domain.domain_id))
    .map((domain) => relative(catalog.root_dir, domain.file_path).split(sep).join('/')))].sort();
}

const MAX_SNAPSHOT_FILES = 500;
const MAX_SNAPSHOT_BYTES = 50_000_000;
export const SNAPSHOT_FILE_MAX_BYTES = 5_000_000;

export interface DigestSet { digests: Record<string, string>; unavailable: string[]; complete: boolean; }

export async function captureInputs(root: string, paths: string[]): Promise<DigestSet> {
  const digests: Record<string, string> = {};
  const unavailable: string[] = [];
  let totalBytes = 0;
  let complete = true;
  const uniquePaths = [...new Set(paths)].sort();
  if (uniquePaths.length > MAX_SNAPSHOT_FILES) {
    complete = false;
    unavailable.push(`<scope exceeds ${MAX_SNAPSHOT_FILES} files>`);
  }
  for (const path of uniquePaths.slice(0, MAX_SNAPSHOT_FILES)) {
    try {
      const absolute = resolve(root, path);
      if (!isWithin(root, absolute) || absolute === root) throw new Error('Input path must stay inside the workspace.');
      if (await hasSymlinkSegment(root, absolute)) throw new Error('Symbolic link in the input path.');
      const info = await lstat(absolute);
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('Expected a regular, non-symlink file.');
      if (info.size > SNAPSHOT_FILE_MAX_BYTES || totalBytes + info.size > MAX_SNAPSHOT_BYTES) {
        throw new Error('Input fingerprint size limit was reached.');
      }
      const actual = await realpath(absolute);
      if (!isWithin(root, actual)) throw new Error('Input path resolves outside the project root.');
      const bytes = await readBoundedWorkspaceFile(actual, root, SNAPSHOT_FILE_MAX_BYTES);
      totalBytes += bytes.byteLength;
      digests[path] = createHash('sha256').update(bytes).digest('hex');
    } catch {
      complete = false;
      unavailable.push(path);
    }
  }
  return { digests, unavailable, complete };
}

async function optionalRuntimeInputs(root: string, runnerCwd: string): Promise<string[]> {
  const directories = [...new Set([runnerCwd, root])];
  const files = ['tsconfig.json', 'jsconfig.json', 'package.json', 'bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'deno.lock'];
  const paths: string[] = [];
  for (const directory of directories) {
    if (!isWithin(root, directory)) continue;
    for (const file of files) {
      const absolute = resolve(directory, file);
      try {
        await lstat(absolute);
        paths.push(relative(root, absolute).split(sep).join('/'));
      } catch (error) {
        if (error !== null && typeof error === 'object' && 'code' in error && error.code !== 'ENOENT') {
          paths.push(relative(root, absolute).split(sep).join('/'));
        }
      }
    }
  }
  return [...new Set(paths)].sort();
}

export function makeInputSnapshot(paths: string[], before: DigestSet, after: DigestSet): VerificationInputSnapshot {
  const allPaths = [...new Set([...paths, ...before.unavailable, ...after.unavailable])].sort();
  const keys = new Set([...Object.keys(before.digests), ...Object.keys(after.digests)]);
  const changed = [...keys].filter((path) => before.digests[path] !== after.digests[path]).sort();
  return {
    complete: before.complete && after.complete,
    paths: allPaths,
    before_sha256: before.digests,
    after_sha256: after.digests,
    changed_paths: changed,
    unavailable_paths: [...new Set([...before.unavailable, ...after.unavailable])].sort(),
  };
}


export async function buildVerificationInputs(root: string, contractPath: string, contract: FeatureContract,
  catalog: ContractCatalog, settings?: VerificationConfig) {
  const seeds = [...new Set([...contract.implementation.key_files, ...contract.implementation.test_files])];
  const graph = await resolveFeatureDependencyGraph(root, seeds);
  const domainPaths = domainInputPaths(contract, catalog);
  const commands = settings ? [settings.runner, ...settings.checks] : [];
  const expanded = await commandCheckInputPaths(root, commands.map((command) => ({ inputs: command.inputs ?? [] })));
  const runtimePaths = (await Promise.all([...new Set([root, ...commands.map((command) => command.cwd)])]
    .map((directory) => optionalRuntimeInputs(root, directory)))).flat();
  const paths = [...new Set([
    relative(root, resolve(root, contractPath)).split(sep).join('/'), '.verity/config.json',
    ...seeds, ...graph.nodes.keys(), ...graph.config_paths, ...domainPaths, ...expanded, ...runtimePaths,
  ].map((path) => relative(root, resolve(root, path)).split(sep).join('/')))].sort();
  return { paths, graph, domainPaths };
}
