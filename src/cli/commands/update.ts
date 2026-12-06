import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import packageMetadata from '../../../package.json';
import {
  ENGINE_CATALOG,
  compareSemver,
  inspectEngineReadiness,
  satisfiesSemverRange,
  type EcosystemEngineId,
  type EngineCatalogSpec,
} from '../../core/engine-readiness';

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
  channel: 'bun-global' | 'npm-global';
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
  fetchFn?: typeof fetch;
  runCommandFn?: (bin: string, args: string[]) => { status: number; stdout?: string; stderr?: string };
  probeVersionFn?: (bin: string, prefixArgs?: string[]) => string | null;
  runtime?: AdapterRuntime;
}

interface NpmPackageMetadata {
  'dist-tags'?: { latest?: string };
  versions?: Record<string, unknown>;
}

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/, '');
}

export function detectPackageManager(
  execPath: string = process.execPath,
  entryPath: string = process.argv[1] ?? '',
): 'bun-global' | 'npm-global' {
  const execBase = path.basename(execPath).toLowerCase();
  const normalizedEntry = entryPath.replace(/\\/g, '/');
  if (execBase.startsWith('bun') || normalizedEntry.includes('/.bun/install/global/')) {
    return 'bun-global';
  }
  return 'npm-global';
}

export function detectBinaryChannel(binaryPath: string): 'standalone' | 'bun-global' | 'npm-global' {
  let resolved = binaryPath;
  try {
    resolved = realpathSync(binaryPath);
  } catch {
    // Keep original path if symlink resolution fails
  }
  const normalized = resolved.replace(/\\/g, '/');
  if (normalized.includes('/.bun/install/global/') || normalized.includes('/.bun/bin/')) {
    return 'bun-global';
  }
  if (normalized.includes('/node_modules/')) {
    return 'npm-global';
  }
  return 'standalone';
}

export function installEngineFromStandalone(
  spec: EngineCatalogSpec,
  targetVersion?: string | null,
  runCommandFn?: (
    bin: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
  ) => { status: number; stdout?: string; stderr?: string },
  platform: NodeJS.Platform = process.platform,
): { status: number; stdout?: string; stderr?: string } {
  const tag = targetVersion ? `v${normalizeVersion(targetVersion)}` : undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(tag
      ? {
          VERSION: tag,
          STRATA_VERSION: tag,
          OPENAPI_MCP_VERSION: tag,
        }
      : {}),
  };

  const cmd = platform === 'win32' ? 'powershell' : 'bash';
  const args =
    platform === 'win32'
      ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', spec.install.windows_script]
      : ['-c', spec.install.unix_script];

  if (runCommandFn) {
    return runCommandFn(cmd, args, env);
  }
  const res = spawnSync(cmd, args, { encoding: 'utf8', env });
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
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

export async function executeVerityUpdate(
  options: VerityUpdateOptions,
  deps: VerityUpdateDeps = {},
): Promise<VerityUpdateReport> {
  const fetchFn = deps.fetchFn ?? fetch;
  const runCmd =
    deps.runCommandFn ??
    ((bin: string, args: string[]) => {
      const res = spawnSync(bin, args, { encoding: 'utf8' });
      return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    });

  const channel = detectPackageManager(deps.execPath, deps.entryPath);
  const pmBin = channel === 'bun-global' ? 'bun' : 'npm';
  const report: VerityUpdateReport = {};

  const shouldUpdateSelf = !options.engines || Boolean(options.all);
  const shouldUpdateEngines = Boolean(options.engines || options.all);

  if (shouldUpdateSelf) {
    const currentVersion = packageMetadata.version;
    const pkgName = packageMetadata.name;
    const requested = options.version ? normalizeVersion(options.version) : null;
    const { latest } = requested
      ? { latest: requested }
      : await fetchNpmPackageInfo(pkgName, fetchFn);

    if (!latest) {
      throw new Error(`Unable to resolve latest version for ${pkgName}.`);
    }

    const updateAvailable = requested
      ? requested !== normalizeVersion(currentVersion)
      : compareSemver(currentVersion, latest) < 0;

    let updated = false;
    if (!options.check && updateAvailable) {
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

    report.verity = {
      package_name: pkgName,
      current_version: currentVersion,
      target_version: latest,
      update_available: updateAvailable,
      updated,
      channel,
      message: updated
        ? `Updated ${pkgName} to v${latest} via ${pmBin}`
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
          ? installEngineFromStandalone(spec, target, deps.runCommandFn)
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
