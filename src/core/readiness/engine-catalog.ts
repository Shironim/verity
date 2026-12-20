export type EcosystemEngineId = 'septum' | 'strata' | 'openapi' | 'spector';
export type EngineReadinessStatus = 'ready' | 'empty_index' | 'needs_init' | 'missing' | 'disabled';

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
  files_indexed?: number;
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
