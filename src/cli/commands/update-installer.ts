import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EngineCatalogSpec } from '../../core/readiness/engine-readiness';

export const VERITY_GITHUB_REPO = 'Shironim/verity';
export const VERITY_BINARY_PREFIX = 'verity';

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

export function normalizeVersion(raw: string): string {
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

export function resolveDefaultStandaloneInstallDir(
  binaryPrefix: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Programs', binaryPrefix);
  }
  return path.join(os.homedir(), '.local', 'bin');
}

function isEnoentError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT');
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
  fsOps.mkdirSync?.(targetDir, { recursive: true });

  const tmpPath = `${params.targetPath}.tmp-${process.pid}`;
  try {
    fsOps.writeFileSync(tmpPath, bytes);
    if (platform !== 'win32') {
      fsOps.chmodSync(tmpPath, 0o755);
    } else {
      const oldPath = `${params.targetPath}.old`;
      try {
        fsOps.unlinkSync(oldPath);
      } catch (unlinkErr) {
        if (!isEnoentError(unlinkErr)) throw unlinkErr;
      }
      try {
        fsOps.renameSync(params.targetPath, oldPath);
      } catch (renameErr) {
        if (!isEnoentError(renameErr)) throw renameErr;
      }
    }
    fsOps.renameSync(tmpPath, params.targetPath);
  } catch (err) {
    try {
      fsOps.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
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
