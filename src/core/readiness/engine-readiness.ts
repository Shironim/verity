import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  createDefaultAdapterRuntime,
  resolveAdapterCommand,
  type AdapterRuntime,
} from '../adapters';
import {
  ENGINE_CATALOG,
  compareSemver,
  parseSemver,
  primaryInstallCommand,
  satisfiesSemverRange,
  standaloneInstallCommand,
  type EcosystemEngineId,
  type EngineCatalogSpec,
  type EngineInstallCommands,
  type EngineReadinessEntry,
  type EngineReadinessStatus,
} from './engine-catalog';
import type { GitDiffSnapshot } from '../foundation/git-diff';
import type { VerificationConfig } from '../foundation/types';

export {
  ENGINE_CATALOG,
  compareSemver,
  parseSemver,
  primaryInstallCommand,
  satisfiesSemverRange,
  standaloneInstallCommand,
  type EcosystemEngineId,
  type EngineCatalogSpec,
  type EngineInstallCommands,
  type EngineReadinessEntry,
  type EngineReadinessStatus,
};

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

export type WorkspaceProfile = 'backend_only' | 'frontend_only' | 'fullstack' | 'unknown';
export type DetectedLanguage = 'ts_js' | 'go' | 'python' | 'rust' | 'php' | 'ruby' | 'java' | 'csharp';
export type UiFramework = 'vite' | 'next' | 'nuxt' | 'astro' | 'svelte';

export interface WorkspaceStackSignals {
  profile: WorkspaceProfile;
  hasJsTs: boolean;
  hasUiHint: boolean;
  hasBackendHint: boolean;
  hasOpenApi: boolean;
  detectedLanguages: DetectedLanguage[];
  uiFramework?: UiFramework;
}

const MONOREPO_SUBDIRS = ['apps', 'packages', 'services', 'frontend', 'backend', 'web', 'api', 'docs', 'spec', 'specs'] as const;
const BACKEND_MARKERS = ['go.mod', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'composer.json', 'pom.xml', 'Gemfile', 'build.gradle', 'build.gradle.kts'] as const;
const OPENAPI_MARKERS = ['openapi.yml', 'openapi.yaml', 'openapi.json', 'swagger.yml', 'swagger.yaml', 'swagger.json'] as const;
const UI_CONFIG_MARKERS: ReadonlyArray<{ file: string; framework?: UiFramework }> = [
  { file: 'vite.config.ts', framework: 'vite' },
  { file: 'vite.config.js', framework: 'vite' },
  { file: 'vite.config.mjs', framework: 'vite' },
  { file: 'nuxt.config.ts', framework: 'nuxt' },
  { file: 'nuxt.config.js', framework: 'nuxt' },
  { file: 'next.config.ts', framework: 'next' },
  { file: 'next.config.js', framework: 'next' },
  { file: 'next.config.mjs', framework: 'next' },
  { file: 'svelte.config.js', framework: 'svelte' },
  { file: 'astro.config.mjs', framework: 'astro' },
  { file: 'astro.config.ts', framework: 'astro' },
  { file: 'index.html' },
];

interface StackProbeState extends WorkspaceStackSignals {
  hasExplicitBackendMarker: boolean;
}

function addDetectedLanguage(state: StackProbeState, lang: DetectedLanguage): void {
  if (!state.detectedLanguages.includes(lang)) {
    state.detectedLanguages.push(lang);
  }
}

function probeDirForStack(dir: string, signals: StackProbeState): void {
  const hasPkg = existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'tsconfig.json'));
  const matchedUiMarker = UI_CONFIG_MARKERS.find((m) => existsSync(join(dir, m.file)));
  if (hasPkg) {
    signals.hasJsTs = true;
    signals.hasBackendHint = true;
    addDetectedLanguage(signals, 'ts_js');
    if (!matchedUiMarker) {
      signals.hasExplicitBackendMarker = true;
    }
  }
  if (existsSync(join(dir, 'go.mod'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'go');
  }
  if (existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'requirements.txt'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'python');
  }
  if (existsSync(join(dir, 'Cargo.toml'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'rust');
  }
  if (existsSync(join(dir, 'composer.json'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'php');
  }
  if (existsSync(join(dir, 'Gemfile'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'ruby');
  }
  if (existsSync(join(dir, 'pom.xml')) || existsSync(join(dir, 'build.gradle')) || existsSync(join(dir, 'build.gradle.kts'))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
    addDetectedLanguage(signals, 'java');
  }
  try {
    const dirEntries = readdirSync(dir);
    if (dirEntries.some((name) => /\.(?:csproj|sln)$/i.test(name))) {
      signals.hasBackendHint = true;
      signals.hasExplicitBackendMarker = true;
      addDetectedLanguage(signals, 'csharp');
    }
  } catch {
    // Ignore unreadable directory.
  }
  if (!signals.hasExplicitBackendMarker && BACKEND_MARKERS.some((m) => existsSync(join(dir, m)))) {
    signals.hasBackendHint = true;
    signals.hasExplicitBackendMarker = true;
  }
  if (matchedUiMarker) {
    signals.hasUiHint = true;
    signals.hasJsTs = true;
    addDetectedLanguage(signals, 'ts_js');
    if (!signals.uiFramework && matchedUiMarker.framework) {
      signals.uiFramework = matchedUiMarker.framework;
    }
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
  const state: StackProbeState = {
    profile: 'unknown',
    hasJsTs: false,
    hasUiHint: false,
    hasBackendHint: false,
    hasOpenApi: false,
    detectedLanguages: [],
    hasExplicitBackendMarker: false,
  };

  probeDirForStack(workspaceRoot, state);

  for (const sub of MONOREPO_SUBDIRS) {
    const subPath = join(workspaceRoot, sub);
    if (!existsSync(subPath)) continue;
    probeDirForStack(subPath, state);
    try {
      const entries = readdirSync(subPath, { withFileTypes: true }).slice(0, 24);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        probeDirForStack(join(subPath, entry.name), state);
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  const profile: WorkspaceProfile = state.hasUiHint && state.hasExplicitBackendMarker
    ? 'fullstack'
    : state.hasUiHint
      ? 'frontend_only'
      : state.hasExplicitBackendMarker || state.hasJsTs
        ? 'backend_only'
        : 'unknown';

  return {
    profile,
    hasJsTs: state.hasJsTs,
    hasUiHint: state.hasUiHint,
    hasBackendHint: state.hasBackendHint,
    hasOpenApi: state.hasOpenApi,
    detectedLanguages: state.detectedLanguages,
    ...(state.uiFramework ? { uiFramework: state.uiFramework } : {}),
  };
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

function hasIndexInAncestorRepoRoot(workspaceRoot: string, indexRelPath: string): boolean {
  let current = workspaceRoot;
  for (let i = 0; i < 8; i += 1) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
    if (existsSync(join(current, indexRelPath))) {
      return true;
    }
    if (existsSync(join(current, '.git'))) {
      break;
    }
  }
  return false;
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
      ? existsSync(join(workspaceRoot, spec.index_rel_path)) ||
        (spec.engine === 'septum' && hasIndexInAncestorRepoRoot(workspaceRoot, spec.index_rel_path))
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

    let filesIndexed: number | undefined;
    if (spec.engine === 'strata' && spec.index_rel_path && indexPresent) {
      const strataDbPath = join(workspaceRoot, spec.index_rel_path);
      if (existsSync(strataDbPath)) {
        try {
          const roDb = new Database(strataDbPath, { readonly: true });
          const row = roDb.query('SELECT COUNT(*) AS count FROM files').get() as { count?: number } | null;
          roDb.close();
          if (typeof row?.count === 'number') {
            filesIndexed = row.count;
          }
        } catch {
          // Non-fatal: keep filesIndexed undefined if DB cannot be inspected.
        }
      }
    }
    const isEmptyStrataIndex = spec.engine === 'strata' && filesIndexed === 0;

    return {
      engine: spec.engine,
      package_name: spec.package_name,
      role: spec.role,
      status: isEmptyStrataIndex ? 'empty_index' : 'ready',
      relevant,
      relevance_reason: reason,
      min_version: spec.min_version,
      tested_range: spec.tested_range,
      ...compat,
      binary_path: resolved.bin,
      ...(spec.index_rel_path ? { index_path: spec.index_rel_path, index_present: indexPresent } : {}),
      ...(filesIndexed !== undefined ? { files_indexed: filesIndexed } : {}),
      install: spec.install,
      ...(isEmptyStrataIndex
        ? { recommended_action: 'No supported frontend files indexed in .strata/graph.db.' }
        : spec.index_rel_path && !indexPresent && spec.install.init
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
