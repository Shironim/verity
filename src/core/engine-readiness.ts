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
  binary_path?: string;
  index_path?: string;
  index_present?: boolean;
  install: EngineInstallCommands;
  recommended_action?: string;
}

interface EngineCatalogSpec {
  engine: EcosystemEngineId;
  package_name: string;
  role: string;
  binary_candidates: string[];
  index_rel_path?: string;
  install: EngineInstallCommands;
}

export const ENGINE_CATALOG: readonly EngineCatalogSpec[] = [
  {
    engine: 'septum',
    package_name: '@dimassetoid/septum-mcp',
    role: 'Backend & polyglot architecture boundaries + symbol impact',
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
    role: 'Frontend/TS clones, outbound HTTP flows, component & route impact',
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
    role: 'OpenAPI/Swagger validation & semantic breaking-change diff',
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
    role: 'Live Chrome UI/CSS forensics, WCAG 2.2 contrast & screenshot verification',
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
}): EngineReadinessEntry[] {
  const { workspaceRoot, config, diff } = options;
  const runtime = options.runtime ?? createDefaultAdapterRuntime();
  const stack = diff ? undefined : detectWorkspaceStack(workspaceRoot);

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
      return {
        engine: spec.engine,
        package_name: spec.package_name,
        role: spec.role,
        status: 'needs_init',
        relevant,
        relevance_reason: reason,
        binary_path: resolved.bin,
        index_path: spec.index_rel_path,
        index_present: false,
        install: spec.install,
        recommended_action: spec.install.init,
      };
    }

    return {
      engine: spec.engine,
      package_name: spec.package_name,
      role: spec.role,
      status: 'ready',
      relevant,
      relevance_reason: reason,
      binary_path: resolved.bin,
      ...(spec.index_rel_path ? { index_path: spec.index_rel_path, index_present: indexPresent } : {}),
      install: spec.install,
      ...(spec.index_rel_path && !indexPresent && spec.install.init
        ? { recommended_action: `${spec.install.init} (optional: pre-warms ${spec.index_rel_path})` }
        : {}),
    };
  });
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
