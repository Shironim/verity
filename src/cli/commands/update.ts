import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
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
  channel: 'standalone' | 'bun-global' | 'npm-global';
  message: string;
}

const VERITY_GITHUB_REPO = 'Shironim/verity';
const VERITY_BINARY_PREFIX = 'verity';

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

export type BinaryFsOps = Pick<
  typeof fs,
  'writeFileSync' | 'chmodSync' | 'renameSync' | 'unlinkSync' | 'existsSync'
> & {
  mkdirSync?: typeof fs.mkdirSync;
};

export interface StandaloneInstallDeps {
  fetchFn?: typeof fetch;
  fsOps?: BinaryFsOps;
  platform?: NodeJS.Platform;
  arch?: string;
  targetPath?: string;
  installDir?: string;
}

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

export function detectVerityInstallChannel(
  execPath: string = process.execPath,
  entryPath: string = process.argv[1] ?? '',
): 'standalone' | 'bun-global' | 'npm-global' {
  const execBase = path.basename(execPath).toLowerCase();
  const isRuntime =
    execBase === 'bun' ||
    execBase === 'bun.exe' ||
    execBase === 'node' ||
    execBase === 'node.exe';

  if (!isRuntime || entryPath.startsWith('/$bunfs/') || entryPath.startsWith('B:/~BUN/')) {
    return 'standalone';
  }
  return detectPackageManager(execPath, entryPath);
}

export function resolveReleaseAssetName(
  binaryPrefix: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const osMap: Partial<Record<NodeJS.Platform, string>> = {
    linux: 'linux',
    darwin: 'darwin',
    win32: 'windows',
  };
  const archMap: Record<string, string> = {
    x64: 'x64',
    arm64: 'arm64',
  };
  const targetOs = osMap[platform];
  const targetArch = archMap[arch];
  if (!targetOs || !targetArch) {
    throw new Error(`Unsupported platform for standalone binary update: ${platform}/${arch}`);
  }
  if (platform === 'win32' && targetArch !== 'x64') {
    throw new Error(`Unsupported Windows architecture: ${arch}`);
  }
  return `${binaryPrefix}-${targetOs}-${targetArch}${platform === 'win32' ? '.exe' : ''}`;
}

export function resolveVerityReleaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return resolveReleaseAssetName(VERITY_BINARY_PREFIX, platform, arch);
}

export function parseVerityChecksum(checksumsText: string, assetName: string): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && path.basename(match[2]!.trim()) === assetName) {
      return match[1]!.toLowerCase();
    }
  }
  return null;
}

export function detectBinaryChannel(binaryPath: string): 'standalone' | 'bun-global' | 'npm-global' {
  let resolved = binaryPath;
  try {
    resolved = fs.realpathSync(binaryPath);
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

function resolveDefaultStandaloneInstallDir(
  binaryPrefix: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Programs', binaryPrefix);
  }
  return path.join(os.homedir(), '.local', 'bin');
}

export async function downloadAndInstallVerifiedBinary(params: {
  githubRepo: string;
  binaryPrefix: string;
  targetVersion?: string | null;
  targetPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: typeof fetch;
  fsOps?: BinaryFsOps;
}): Promise<{ assetName: string; targetPath: string; sha256: string }> {
  const platform = params.platform ?? process.platform;
  const arch = params.arch ?? process.arch;
  const fetchFn = params.fetchFn ?? fetch;
  const fsOps = params.fsOps ?? fs;
  const assetName = resolveReleaseAssetName(params.binaryPrefix, platform, arch);
  const versionLabel = params.targetVersion ? `v${normalizeVersion(params.targetVersion)}` : 'latest';
  const baseUrl = params.targetVersion
    ? `https://github.com/${params.githubRepo}/releases/download/v${normalizeVersion(params.targetVersion)}`
    : `https://github.com/${params.githubRepo}/releases/latest/download`;

  const checksumRes = await fetchFn(`${baseUrl}/checksums.txt`);
  if (!checksumRes.ok) {
    throw new Error(`Failed to fetch checksums.txt for ${params.binaryPrefix} ${versionLabel} (HTTP ${checksumRes.status}).`);
  }
  const expectedHash = parseVerityChecksum(await checksumRes.text(), assetName);
  if (!expectedHash) {
    throw new Error(`Checksum entry for ${assetName} not found in ${versionLabel} checksums.txt.`);
  }

  const binRes = await fetchFn(`${baseUrl}/${assetName}`);
  if (!binRes.ok) {
    throw new Error(`Failed to download ${assetName} for ${versionLabel} (HTTP ${binRes.status}).`);
  }
  const bytes = Buffer.from(await binRes.arrayBuffer());
  const actualHash = createHash('sha256').update(bytes).digest('hex').toLowerCase();
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 checksum mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}.`);
  }

  const targetDir = path.dirname(params.targetPath);
  if (fsOps.mkdirSync && !fsOps.existsSync(targetDir)) {
    fsOps.mkdirSync(targetDir, { recursive: true });
  }

  const tmpPath = `${params.targetPath}.tmp-${process.pid}`;
  try {
    fsOps.writeFileSync(tmpPath, bytes);
    if (platform !== 'win32') {
      fsOps.chmodSync(tmpPath, 0o755);
    } else if (fsOps.existsSync(params.targetPath)) {
      const oldPath = `${params.targetPath}.old`;
      if (fsOps.existsSync(oldPath)) fsOps.unlinkSync(oldPath);
      fsOps.renameSync(params.targetPath, oldPath);
    }
    fsOps.renameSync(tmpPath, params.targetPath);
  } catch (err) {
    if (fsOps.existsSync(tmpPath)) {
      try {
        fsOps.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }

  return { assetName, targetPath: params.targetPath, sha256: actualHash };
}

export async function installEngineFromStandalone(
  spec: EngineCatalogSpec,
  targetVersion?: string | null,
  deps: StandaloneInstallDeps = {},
): Promise<{ status: number; stdout?: string; stderr?: string }> {
  const platform = deps.platform ?? process.platform;
  const binFileName = `${spec.binary_prefix}${platform === 'win32' ? '.exe' : ''}`;
  const targetPath =
    deps.targetPath ??
    path.join(
      deps.installDir ?? resolveDefaultStandaloneInstallDir(spec.binary_prefix, platform),
      binFileName,
    );

  try {
    const installed = await downloadAndInstallVerifiedBinary({
      githubRepo: spec.github_repo,
      binaryPrefix: spec.binary_prefix,
      targetVersion,
      targetPath,
      platform,
      arch: deps.arch,
      fetchFn: deps.fetchFn,
      fsOps: deps.fsOps,
    });
    return {
      status: 0,
      stdout: `Installed ${installed.assetName} to ${installed.targetPath} (sha256: ${installed.sha256})`,
    };
  } catch (err) {
    return {
      status: 1,
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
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
