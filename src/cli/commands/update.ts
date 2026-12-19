import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import packageMetadata from '../../../package.json';
import {
  ENGINE_CATALOG,
  compareSemver,
  inspectEngineReadiness,
  satisfiesSemverRange,
  type EcosystemEngineId,
} from '../../core/readiness/engine-readiness';
import {
  VERITY_BINARY_PREFIX,
  VERITY_GITHUB_REPO,
  detectBinaryChannel,
  detectPackageManager,
  detectVerityInstallChannel,
  downloadAndInstallVerifiedBinary,
  installEngineFromStandalone,
  normalizeVersion,
  parseVerityChecksum,
  resolveReleaseAssetName,
  resolveVerityReleaseAssetName,
  type BinaryFsOps,
  type StandaloneInstallDeps,
} from './update-installer';

export {
  detectBinaryChannel,
  detectPackageManager,
  detectVerityInstallChannel,
  downloadAndInstallVerifiedBinary,
  installEngineFromStandalone,
  parseVerityChecksum,
  resolveReleaseAssetName,
  resolveVerityReleaseAssetName,
  type BinaryFsOps,
  type StandaloneInstallDeps,
};

export interface VerityUpdateOptions {
  check?: boolean;
  engines?: boolean;
  all?: boolean;
  latest?: boolean;
  version?: string;
  rootDir?: string;
  json?: boolean;
}

export interface VeritySelfUpdateEntry {
  package_name: string;
  current_version: string;
  target_version: string | null;
  update_available: boolean;
  updated: boolean;
  channel: 'standalone' | 'bun-global' | 'npm-global';
  message: string;
}

export interface EngineUpdateEntry {
  engine: EcosystemEngineId;
  package_name: string;
  status: 'up_to_date' | 'update_available' | 'updated' | 'skipped_missing' | 'failed';
  installed_version: string | null;
  target_version: string | null;
  latest_available: string | null;
  tested_range: string;
  compatibility_warning?: string;
  message: string;
}

export interface VerityUpdateReport {
  verity?: VeritySelfUpdateEntry;
  engines?: EngineUpdateEntry[];
}

import type { AdapterRuntime } from '../../core/adapters/types';

export interface VerityUpdateDeps {
  execPath?: string;
  entryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  installDir?: string;
  fetchFn?: typeof fetch;
  runCommandFn?: (bin: string, args: string[]) => { status: number; stdout?: string; stderr?: string };
  probeVersionFn?: (bin: string, prefixArgs?: string[]) => string | null;
  fsOps?: BinaryFsOps;
  runtime?: AdapterRuntime;
}

interface NpmPackageMetadata {
  'dist-tags'?: { latest?: string };
  versions?: Record<string, unknown>;
}

async function fetchNpmPackageInfo(
  pkgName: string,
  fetchFn: typeof fetch,
  timeoutMs = 6000,
): Promise<{ latest: string | null; versions: string[] }> {
  const encoded = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://registry.npmjs.org/${encoded}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'verity-update' },
    });
    if (!res.ok) return { latest: null, versions: [] };
    const data = (await res.json()) as NpmPackageMetadata;
    const latest = typeof data['dist-tags']?.latest === 'string'
      ? normalizeVersion(data['dist-tags'].latest)
      : null;
    const versions = data.versions ? Object.keys(data.versions) : [];
    return { latest, versions };
  } catch {
    return { latest: null, versions: [] };
  } finally {
    clearTimeout(timer);
  }
}

export function selectCompatibleTargetVersion(
  versions: string[],
  latest: string | null,
  testedRange: string,
  allowOutOfRange: boolean,
): string | null {
  if (allowOutOfRange) return latest;
  const compatible = versions
    .filter((v) => !v.includes('-') && satisfiesSemverRange(v, testedRange))
    .sort((a, b) => compareSemver(a, b));
  if (compatible.length > 0) return compatible[compatible.length - 1]!;
  if (latest && satisfiesSemverRange(latest, testedRange)) return latest;
  return null;
}

async function fetchLatestGithubReleaseVersion(
  fetchFn: typeof fetch,
  timeoutMs = 6000,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://api.github.com/repos/${VERITY_GITHUB_REPO}/releases/latest`, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'verity-update' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: unknown };
    return typeof data.tag_name === 'string' && data.tag_name.trim()
      ? normalizeVersion(data.tag_name)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function executeVerityUpdate(
  options: VerityUpdateOptions,
  deps: VerityUpdateDeps = {},
): Promise<VerityUpdateReport> {
  const fetchFn = deps.fetchFn ?? fetch;
  const fsOps = deps.fsOps ?? fs;
  const execPath = deps.execPath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const runCmd =
    deps.runCommandFn ??
    ((bin: string, args: string[]) => {
      const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 120_000 });
      return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    });

  const channel = detectVerityInstallChannel(execPath, deps.entryPath);
  const report: VerityUpdateReport = {};

  const shouldUpdateSelf = !options.engines || Boolean(options.all);
  const shouldUpdateEngines = Boolean(options.engines || options.all);

  if (shouldUpdateSelf) {
    const currentVersion = packageMetadata.version;
    const pkgName = packageMetadata.name;
    const requested = options.version ? normalizeVersion(options.version) : null;
    const latest = requested
      ? requested
      : channel === 'standalone'
        ? (await fetchLatestGithubReleaseVersion(fetchFn)) ?? (await fetchNpmPackageInfo(pkgName, fetchFn)).latest
        : (await fetchNpmPackageInfo(pkgName, fetchFn)).latest;

    if (!latest) {
      throw new Error(`Unable to resolve latest version for ${pkgName}.`);
    }

    const updateAvailable = requested
      ? requested !== normalizeVersion(currentVersion)
      : compareSemver(currentVersion, latest) < 0;

    let updated = false;
    if (!options.check && updateAvailable) {
      if (channel === 'standalone') {
        await downloadAndInstallVerifiedBinary({
          githubRepo: VERITY_GITHUB_REPO,
          binaryPrefix: VERITY_BINARY_PREFIX,
          targetVersion: latest,
          targetPath: execPath,
          platform,
          arch,
          fetchFn,
          fsOps,
        });
        updated = true;
      } else {
        const pmBin = channel === 'bun-global' ? 'bun' : 'npm';
        const pmArgs =
          channel === 'bun-global'
            ? ['add', '-g', `${pkgName}@${latest}`]
            : ['install', '-g', `${pkgName}@${latest}`];
        const proc = runCmd(pmBin, pmArgs);
        if (proc.status !== 0) {
          throw new Error(`Failed to update ${pkgName}: ${proc.stderr || proc.stdout || `exit ${proc.status}`}`);
        }
        updated = true;
      }
    }

    const channelLabel = channel === 'standalone' ? 'standalone binary' : channel === 'bun-global' ? 'bun' : 'npm';
    report.verity = {
      package_name: pkgName,
      current_version: currentVersion,
      target_version: latest,
      update_available: updateAvailable,
      updated,
      channel,
      message: updated
        ? `Updated ${pkgName} to v${latest} via ${channelLabel}`
        : updateAvailable
          ? `Update available: v${currentVersion} -> v${latest} (${channel})`
          : `Already up to date (v${currentVersion})`,
    };
  }

  if (shouldUpdateEngines) {
    const workspaceRoot = options.rootDir ?? process.cwd();
    const readiness = inspectEngineReadiness({
      workspaceRoot,
      runtime: deps.runtime,
      probeVersions: true,
      probeVersionFn: deps.probeVersionFn,
    });

    const engineEntries: EngineUpdateEntry[] = [];
    for (const entry of readiness) {
      const spec = ENGINE_CATALOG.find((c) => c.engine === entry.engine)!;
      if (entry.status === 'missing' || entry.status === 'disabled' || !entry.binary_path) {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'skipped_missing',
          installed_version: null,
          target_version: null,
          latest_available: null,
          tested_range: spec.tested_range,
          message: `${entry.engine} is ${entry.status}; skipping update`,
        });
        continue;
      }

      const { latest, versions } = await fetchNpmPackageInfo(entry.package_name, fetchFn);
      const target = selectCompatibleTargetVersion(
        versions,
        latest,
        spec.tested_range,
        Boolean(options.latest),
      );
      const installed = entry.installed_version ?? null;
      const needsUpdate = Boolean(
        target && (!installed || compareSemver(installed, target) < 0),
      );

      if (!needsUpdate) {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'up_to_date',
          installed_version: installed,
          target_version: target,
          latest_available: latest,
          tested_range: spec.tested_range,
          ...(entry.compatibility_warning ? { compatibility_warning: entry.compatibility_warning } : {}),
          message: installed ? `${entry.engine} v${installed} is up to date` : `${entry.engine} version unknown`,
        });
        continue;
      }

      if (options.check) {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'update_available',
          installed_version: installed,
          target_version: target,
          latest_available: latest,
          tested_range: spec.tested_range,
          ...(entry.compatibility_warning ? { compatibility_warning: entry.compatibility_warning } : {}),
          message: `Update available: ${entry.engine} v${installed ?? '?'} -> v${target}`,
        });
        continue;
      }

      // Delegate to engine's own `update <target>` command first (preserves standalone vs npm/bun channel),
      // falling back to standalone installer or package manager if the installed engine predates `update`.
      const delegated = runCmd(entry.binary_path, ['update', target!]);
      if (delegated.status === 0) {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'updated',
          installed_version: installed,
          target_version: target,
          latest_available: latest,
          tested_range: spec.tested_range,
          message: `Updated ${entry.engine} to v${target} via '${entry.binary_path} update ${target}'`,
        });
        continue;
      }

      const binChannel = detectBinaryChannel(entry.binary_path);
      const fallback =
        binChannel === 'standalone'
          ? await installEngineFromStandalone(spec, target, {
              fetchFn,
              fsOps,
              platform,
              arch,
              targetPath: entry.binary_path,
              installDir: deps.installDir,
            })
          : runCmd(
              binChannel === 'bun-global' ? 'bun' : 'npm',
              binChannel === 'bun-global'
                ? ['add', '-g', `${entry.package_name}@${target}`]
                : ['install', '-g', `${entry.package_name}@${target}`],
            );

      if (fallback.status === 0) {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'updated',
          installed_version: installed,
          target_version: target,
          latest_available: latest,
          tested_range: spec.tested_range,
          message: `Updated ${entry.engine} to v${target} via ${binChannel === 'standalone' ? 'standalone installer' : `${binChannel} fallback`}`,
        });
      } else {
        engineEntries.push({
          engine: entry.engine,
          package_name: entry.package_name,
          status: 'failed',
          installed_version: installed,
          target_version: target,
          latest_available: latest,
          tested_range: spec.tested_range,
          message: `Failed to update ${entry.engine} to v${target}: ${fallback.stderr || delegated.stderr || 'unknown error'}`,
        });
      }
    }

    report.engines = engineEntries;
  }

  return report;
}

export async function runUpdateCommand(options: VerityUpdateOptions): Promise<void> {
  const report = await executeVerityUpdate(options);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (report.verity) {
      console.log(report.verity.message);
    }
    if (report.engines) {
      for (const eng of report.engines) {
        console.log(`- [${eng.status}] ${eng.message}`);
        if (eng.compatibility_warning) {
          console.log(`  warning: ${eng.compatibility_warning}`);
        }
      }
    }
  }

  if (report.engines?.some((e) => e.status === 'failed')) {
    process.exit(1);
  }
}
