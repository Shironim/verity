import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createDefaultAdapterRuntime,
  resolveAdapterCommand,
  type AdapterRuntime,
} from './adapters';
import type { GitDiffSnapshot } from './git-diff';
import type { VerificationConfig } from './verification/types';

export type EcosystemEngineId = 'septum' | 'strata' | 'openapi' | 'spector';
export type EngineReadinessStatus = 'ready' | 'needs_init' | 'missing' | 'disabled';

export interface EngineInstallCommands {
  bun?: string;
  npm?: string;
  unix_script: string;
  windows_script: string;
  init?: string;
}

export interface EngineReadinessEntry {
  engine: EcosystemEngineId;
  package_name: string;
  role: string;
  status: EngineReadinessStatus;
  relevant: boolean;
  relevance_reason: string;
  min_version?: string;
  tested_range?: string;
  installed_version?: string | null;
  compatible?: boolean;
  compatibility_warning?: string;
  binary_path?: string;
  index_path?: string;
  index_present?: boolean;
  install: EngineInstallCommands;
  recommended_action?: string;
}

export interface EngineCatalogSpec {
  engine: EcosystemEngineId;
  package_name: string;
  github_repo: string;
  binary_prefix: string;
  role: string;
  min_version: string;
  tested_range: string;
  binary_candidates: string[];
  index_rel_path?: string;
  install: EngineInstallCommands;
}

export const ENGINE_CATALOG: readonly EngineCatalogSpec[] = [
  {
    engine: 'septum',
    package_name: '@dimassetoid/septum-mcp',
    github_repo: 'Shironim/septum-mcp',
    binary_prefix: 'septum',
    role: 'Backend & polyglot architecture boundaries + symbol impact',
    min_version: '0.6.0',
    tested_range: '>=0.6.0 <0.8.0',
    binary_candidates: ['septum', 'septum-mcp'],
    index_rel_path: '.septum/septum.db',
    install: {
      bun: 'bun add -g @dimassetoid/septum-mcp',
      unix_script: 'curl -fsSL https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.sh | bash',
      windows_script: 'irm https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.ps1 | iex',
      init: 'septum init',
    },
  },
  {
    engine: 'strata',
    package_name: '@dimassetoid/strata-mcp',
    github_repo: 'Shironim/strata-mcp',
    binary_prefix: 'strata',
    role: 'Frontend/TS clones, outbound HTTP flows, component & route impact',
    min_version: '0.13.0',
    tested_range: '>=0.13.0 <0.15.0',
    binary_candidates: ['strata', 'strata-mcp'],
    index_rel_path: '.strata/graph.db',
    install: {
      bun: 'bun add -g @dimassetoid/strata-mcp',
      unix_script: 'curl -fsSL https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.sh | bash',
      windows_script: 'irm https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.ps1 | iex',
      init: 'strata init',
    },
  },
  {
    engine: 'openapi',
    package_name: '@dimassetoid/openapi-mcp',
    github_repo: 'Shironim/openapi-mcp',
    binary_prefix: 'openapi-mcp',
    role: 'OpenAPI/Swagger validation & semantic breaking-change diff',
    min_version: '0.2.0',
    tested_range: '>=0.2.0 <0.3.0',
    binary_candidates: ['openapi-mcp'],
    install: {
      bun: 'bun add -g @dimassetoid/openapi-mcp',
      npm: 'npm install -g @dimassetoid/openapi-mcp',
      unix_script: 'curl -fsSL https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.sh | sh',
      windows_script: 'irm https://raw.githubusercontent.com/Shironim/openapi-mcp/master/scripts/install.ps1 | iex',
    },
  },
  {
    engine: 'spector',
    package_name: '@dimassetoid/spector',
    github_repo: 'Shironim/spector',
    binary_prefix: 'spector',
    role: 'Live Chrome UI/CSS forensics, WCAG 2.2 contrast & screenshot verification',
    min_version: '1.2.0',
    tested_range: '>=1.2.0 <1.3.0',
    binary_candidates: ['spector'],
    install: {
      npm: 'npm i -g @dimassetoid/spector',
      bun: 'bun add -g @dimassetoid/spector',
      unix_script: 'curl -fsSL https://raw.githubusercontent.com/Shironim/spector/master/install.sh | sh',
      windows_script: 'irm https://raw.githubusercontent.com/Shironim/spector/master/install.ps1 | iex',
      init: 'spector init',
    },
  },
] as const;

export function parseSemver(raw: string): [number, number, number] | null {
  const match = raw.trim().match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  if (!parseSemver(version)) return false;
  const clauses = range.trim().split(/\s+/).filter(Boolean);
  for (const clause of clauses) {
    const match = clause.match(/^(>=|<=|>|<|=)?v?(\d+\.\d+\.\d+)$/);
    if (!match) return false;
    const op = match[1] ?? '=';
    const target = match[2]!;
    const cmp = compareSemver(version, target);
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

export function probeEngineVersion(
  bin: string,
  prefixArgs: string[] = [],
  runFn?: (cmd: string, args: string[]) => { status: number; stdout?: string; stderr?: string },
): string | null {
  const res = runFn
    ? runFn(bin, [...prefixArgs, '--version'])
    : spawnSync(bin, [...prefixArgs, '--version'], { encoding: 'utf8', timeout: 2000 });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const match = combined.match(/v?(\d+\.\d+\.\d+)/);
  return match ? match[1]! : null;
}

interface WorkspaceStackSignals {
  hasJsTs: boolean;
  hasUiHint: boolean;
  hasBackendHint: boolean;
  hasOpenApi: boolean;
}

const MONOREPO_SUBDIRS = ['apps', 'packages', 'services', 'frontend', 'backend', 'web', 'api', 'docs', 'spec', 'specs'] as const;
const BACKEND_MARKERS = ['go.mod', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'composer.json', 'pom.xml', 'Gemfile', 'build.gradle'] as const;
const OPENAPI_MARKERS = ['openapi.yml', 'openapi.yaml', 'openapi.json', 'swagger.yml', 'swagger.yaml', 'swagger.json'] as const;
const UI_CONFIG_MARKERS = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'nuxt.config.ts',
  'nuxt.config.js',
  'next.config.ts',
  'next.config.js',
  'next.config.mjs',
  'svelte.config.js',
  'astro.config.mjs',
  'astro.config.ts',
  'index.html',
] as const;

function probeDirForStack(dir: string, signals: WorkspaceStackSignals): void {
  if (existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'tsconfig.json'))) {
    signals.hasJsTs = true;
    signals.hasBackendHint = true;
  }
  if (!signals.hasBackendHint && BACKEND_MARKERS.some((m) => existsSync(join(dir, m)))) {
    signals.hasBackendHint = true;
  }
  if (!signals.hasUiHint && UI_CONFIG_MARKERS.some((m) => existsSync(join(dir, m)))) {
    signals.hasUiHint = true;
    signals.hasJsTs = true;
  }
  if (!signals.hasOpenApi && OPENAPI_MARKERS.some((m) => existsSync(join(dir, m)))) {
    signals.hasOpenApi = true;
  }
}

/**
 * Bounded shallow stack detection (root + immediate children of common monorepo dirs).
 * Strictly O(1) directory probes — never walks the entire repository.
 */
export function detectWorkspaceStack(workspaceRoot: string): WorkspaceStackSignals {
  const signals: WorkspaceStackSignals = {
    hasJsTs: false,
    hasUiHint: false,
    hasBackendHint: false,
    hasOpenApi: false,
  };

  probeDirForStack(workspaceRoot, signals);

  for (const sub of MONOREPO_SUBDIRS) {
    const subPath = join(workspaceRoot, sub);
    if (!existsSync(subPath)) continue;
    probeDirForStack(subPath, signals);
    try {
      const entries = readdirSync(subPath, { withFileTypes: true }).slice(0, 24);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        probeDirForStack(join(subPath, entry.name), signals);
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  return signals;
}

export function standaloneInstallCommand(
  install: EngineInstallCommands,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32' ? install.windows_script : install.unix_script;
}

export function primaryInstallCommand(
  install: EngineInstallCommands,
  platform: NodeJS.Platform = process.platform,
): string {
  const standalone = standaloneInstallCommand(install, platform);
  if (platform === 'win32') {
    return install.init ? `${standalone}; ${install.init}` : standalone;
  }
  return install.init ? `${standalone} && ${install.init}` : standalone;
}

function getEnginePreference(config: VerificationConfig | undefined, engine: EcosystemEngineId) {
  if (!config?.engines) return undefined;
  return config.engines[engine];
}

function computeRelevance(
  engine: EcosystemEngineId,
  diff: GitDiffSnapshot | undefined,
  stack: WorkspaceStackSignals | undefined,
): { relevant: boolean; reason: string } {
  if (diff) {
    if (engine === 'septum') {
      const relevant = diff.buckets.backend_files.length > 0;
      return {
        relevant,
        reason: relevant
          ? `${diff.buckets.backend_files.length} backend/module file(s) changed in diff`
          : 'No backend/module files changed in diff',
      };
    }
    if (engine === 'strata') {
      const count = diff.buckets.js_ts_files.length + diff.buckets.ui_files.length + diff.buckets.openapi_files.length;
      return {
        relevant: count > 0,
        reason: count > 0
          ? `${diff.buckets.js_ts_files.length} JS/TS, ${diff.buckets.ui_files.length} UI, ${diff.buckets.openapi_files.length} OpenAPI file(s) in diff`
          : 'No JS/TS, UI, or OpenAPI files changed in diff',
      };
    }
    if (engine === 'openapi') {
      const relevant = diff.buckets.openapi_files.length > 0;
      return {
        relevant,
        reason: relevant
          ? `${diff.buckets.openapi_files.length} OpenAPI/Swagger spec(s) changed in diff`
          : 'No OpenAPI/Swagger specs changed in diff',
      };
    }
    const relevant = diff.buckets.ui_files.length > 0;
    return {
      relevant,
      reason: relevant
        ? `${diff.buckets.ui_files.length} UI file(s) changed in diff`
        : 'No UI files changed in diff',
    };
  }

  const s = stack ?? { hasJsTs: false, hasUiHint: false, hasBackendHint: false, hasOpenApi: false };
  if (engine === 'septum') {
    return {
      relevant: s.hasBackendHint || s.hasJsTs,
      reason: s.hasBackendHint ? 'Backend/application manifests detected' : 'Optional unless using backend/domain boundaries',
    };
  }
  if (engine === 'strata') {
    return {
      relevant: s.hasJsTs || s.hasUiHint,
      reason: s.hasJsTs || s.hasUiHint ? 'JS/TS or frontend workspace detected' : 'Optional (for JS/TS/Vue/React/Svelte/Astro projects)',
    };
  }
  if (engine === 'openapi') {
    return {
      relevant: s.hasOpenApi,
      reason: s.hasOpenApi ? 'OpenAPI/Swagger spec detected' : 'Optional (recommended when repo maintains OpenAPI specs)',
    };
  }
  return {
    relevant: s.hasUiHint,
    reason: s.hasUiHint ? 'Frontend UI config detected' : 'Optional (recommended for live Chrome UI verification)',
  };
}

export function inspectEngineReadiness(options: {
  workspaceRoot: string;
  config?: VerificationConfig;
  diff?: GitDiffSnapshot;
  runtime?: AdapterRuntime;
  probeVersions?: boolean;
  probeVersionFn?: (bin: string, prefixArgs?: string[]) => string | null;
}): EngineReadinessEntry[] {
  const { workspaceRoot, config, diff } = options;
  const runtime = options.runtime ?? createDefaultAdapterRuntime();
  const stack = diff ? undefined : detectWorkspaceStack(workspaceRoot);
  const prober = options.probeVersionFn ?? ((bin: string, prefixArgs?: string[]) => probeEngineVersion(bin, prefixArgs));

  return ENGINE_CATALOG.map((spec) => {
    const pref = getEnginePreference(config, spec.engine);
    const { relevant, reason } = computeRelevance(spec.engine, diff, stack);

    if (pref?.enabled === false) {
      return {
        engine: spec.engine,
        package_name: spec.package_name,
        role: spec.role,
        status: 'disabled',
        relevant,
        relevance_reason: reason,
        install: spec.install,
      };
    }

    const configuredCmd = pref && 'command' in pref ? pref.command : undefined;
    const resolved = resolveAdapterCommand(configuredCmd, spec.binary_candidates, workspaceRoot, runtime);
    const indexPresent = spec.index_rel_path
      ? existsSync(join(workspaceRoot, spec.index_rel_path))
      : undefined;

    if (!resolved) {
      return {
        engine: spec.engine,
        package_name: spec.package_name,
        role: spec.role,
        status: 'missing',
        relevant,
        relevance_reason: reason,
        ...(spec.index_rel_path ? { index_path: spec.index_rel_path, index_present: indexPresent } : {}),
        install: spec.install,
        recommended_action: primaryInstallCommand(spec.install),
      };
    }

    if (spec.index_rel_path && !indexPresent && spec.engine === 'septum') {
      const installedVersion = options.probeVersions ? prober(resolved.bin, resolved.prefixArgs) : undefined;
      const compat = buildCompatibilityInfo(spec, installedVersion);
      return {
        engine: spec.engine,
        package_name: spec.package_name,
        role: spec.role,
        status: 'needs_init',
        relevant,
        relevance_reason: reason,
        min_version: spec.min_version,
        tested_range: spec.tested_range,
        ...compat,
        binary_path: resolved.bin,
        index_path: spec.index_rel_path,
        index_present: false,
        install: spec.install,
        recommended_action: spec.install.init,
      };
    }

    const installedVersion = options.probeVersions ? prober(resolved.bin, resolved.prefixArgs) : undefined;
    const compat = buildCompatibilityInfo(spec, installedVersion);

    return {
      engine: spec.engine,
      package_name: spec.package_name,
      role: spec.role,
      status: 'ready',
      relevant,
      relevance_reason: reason,
      min_version: spec.min_version,
      tested_range: spec.tested_range,
      ...compat,
      binary_path: resolved.bin,
      ...(spec.index_rel_path ? { index_path: spec.index_rel_path, index_present: indexPresent } : {}),
      install: spec.install,
      ...(spec.index_rel_path && !indexPresent && spec.install.init
        ? { recommended_action: `${spec.install.init} (optional: pre-warms ${spec.index_rel_path})` }
        : {}),
    };
  });
}

function buildCompatibilityInfo(
  spec: EngineCatalogSpec,
  installedVersion: string | null | undefined,
): { installed_version?: string | null; compatible?: boolean; compatibility_warning?: string } {
  if (installedVersion === undefined) return {};
  if (installedVersion === null) {
    return {
      installed_version: null,
      compatible: true,
      compatibility_warning: `Could not probe ${spec.engine} version via --version`,
    };
  }
  if (compareSemver(installedVersion, spec.min_version) < 0) {
    return {
      installed_version: installedVersion,
      compatible: false,
      compatibility_warning: `${spec.engine} v${installedVersion} is below minimum supported v${spec.min_version}`,
    };
  }
  if (!satisfiesSemverRange(installedVersion, spec.tested_range)) {
    return {
      installed_version: installedVersion,
      compatible: true,
      compatibility_warning: `${spec.engine} v${installedVersion} is newer than tested range (${spec.tested_range}); run 'verity update' if available`,
    };
  }
  return {
    installed_version: installedVersion,
    compatible: true,
  };
}

export function formatEngineReadinessMarkdown(
  entries: EngineReadinessEntry[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const actionable = entries.filter((e) => e.relevant && (e.status === 'missing' || e.status === 'needs_init'));
  if (actionable.length === 0) return [];

  const lines: string[] = [];
  const isWin = platform === 'win32';
  const initJoin = isWin ? '; ' : ' && ';
  lines.push('## Missing or Uninitialized Verification Engines');
  lines.push('');
  lines.push('Install or initialize the engines below so Verity can verify this diff automatically (Verity detects installed binaries across Linux, macOS, and Windows on the next run with zero extra config):');
  lines.push('');
  for (const item of actionable) {
    if (item.status === 'needs_init') {
      lines.push(`- **\`${item.engine}\`** *(binary installed, index \`${item.index_path}\` missing)* — ${item.relevance_reason}`);
      lines.push(`  - Initialize: \`${item.install.init}\``);
    } else {
      lines.push(`- **\`${item.engine}\`** (\`${item.package_name}\`) — ${item.relevance_reason}`);
      if (isWin) {
        lines.push(`  - Standalone (Windows PowerShell): \`${item.install.windows_script}${item.install.init ? `; ${item.install.init}` : ''}\``);
      } else {
        lines.push(`  - Standalone (Linux/macOS): \`${item.install.unix_script}${item.install.init ? ` && ${item.install.init}` : ''}\``);
      }
      if (item.install.bun) lines.push(`  - Bun: \`${item.install.bun}${item.install.init ? `${initJoin}${item.install.init}` : ''}\``);
      if (item.install.npm) lines.push(`  - npm: \`${item.install.npm}${item.install.init ? `${initJoin}${item.install.init}` : ''}\``);
    }
  }
  lines.push('');
  return lines;
}
