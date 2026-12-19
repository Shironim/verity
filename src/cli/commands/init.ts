import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import * as readline from 'node:readline/promises';
import packageMetadata from '../../../package.json';
import { AdapterInputError } from '../../core/foundation/adapter-error';
import {
  ENGINE_CATALOG,
  inspectEngineReadiness,
  type EngineReadinessEntry,
} from '../../core/readiness/engine-readiness';
import { initializeWorkspace, type AgentTarget, type InitProfile, type InitResult } from '../../core/init';
import {
  detectBinaryChannel,
  executeVerityUpdate,
  installEngineFromStandalone,
  type VerityUpdateDeps,
} from './update';

export interface InitCliOptions {
  cwd?: string;
  agent?: AgentTarget;
  agents?: AgentTarget[];
  profile?: InitProfile;
  yes?: boolean;
  json?: boolean;
}

const HARNESS_CHOICES: Array<{ number: string; id: AgentTarget; label: string; tipName: string; paths: string }> = [
  { number: '1', id: 'antigravity', label: 'Google Antigravity', tipName: 'Google Antigravity', paths: '.agents/skills/, .agents/hooks/ (global MCP notice)' },
  { number: '2', id: 'claude-code', label: 'Claude Code', tipName: 'Claude Code', paths: '.claude/skills/, .claude/hooks/, .mcp.json' },
  { number: '3', id: 'codex', label: 'OpenAI Codex', tipName: 'OpenAI Codex', paths: '.codex/skills/, .codex/hooks/, .codex/config.toml' },
  { number: '4', id: 'opencode', label: 'OpenCode', tipName: 'OpenCode', paths: '.opencode/skills/, .opencode/plugins/, opencode.json' },
];

export function detectExistingHarnesses(cwd: string, userHome: string = homedir()): AgentTarget[] {
  const detected: AgentTarget[] = [];
  if (
    existsSync(join(cwd, '.gemini')) ||
    existsSync(join(cwd, '.antigravity')) ||
    existsSync(join(cwd, '.agents')) ||
    existsSync(join(userHome, '.gemini', 'antigravity')) ||
    existsSync(join(userHome, '.gemini', 'antigravity-cli'))
  ) {
    detected.push('antigravity');
  }
  if (
    existsSync(join(cwd, '.claude')) ||
    existsSync(join(cwd, 'CLAUDE.md')) ||
    existsSync(join(cwd, '.mcp.json')) ||
    existsSync(join(userHome, '.claude'))
  ) {
    detected.push('claude-code');
  }
  if (existsSync(join(cwd, '.codex')) || existsSync(join(userHome, '.codex'))) {
    detected.push('codex');
  }
  if (
    existsSync(join(cwd, 'opencode.json')) ||
    existsSync(join(cwd, 'opencode')) ||
    existsSync(join(cwd, '.opencode')) ||
    existsSync(join(userHome, '.config', 'opencode'))
  ) {
    detected.push('opencode');
  }
  return detected;
}

export function parseHarnessChoice(raw: string): AgentTarget {
  const normalized = raw.trim().toLowerCase();
  const byNumber = HARNESS_CHOICES.find((item) => item.number === normalized);
  if (byNumber) return byNumber.id;
  if (normalized === 'claude') return 'claude-code';
  if (normalized === 'openai-codex') return 'codex';
  const byId = HARNESS_CHOICES.find((item) => item.id === normalized);
  if (byId) return byId.id;
  throw new AdapterInputError(
    `Unsupported agent '${raw}'. Choose: 1-4 or ${HARNESS_CHOICES.map((h) => h.id).join(', ')}.`,
  );
}

export function parseHarnessChoices(raw: string): AgentTarget[] {
  const tokens = raw.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) {
    throw new AdapterInputError(
      `Unsupported agent '${raw}'. Choose: 1-4, all, or ${HARNESS_CHOICES.map((h) => h.id).join(', ')}.`,
    );
  }
  const resolved: AgentTarget[] = [];
  for (const token of tokens) {
    if (token === 'all') {
      for (const choice of HARNESS_CHOICES) {
        if (!resolved.includes(choice.id)) resolved.push(choice.id);
      }
      continue;
    }
    const parsed = parseHarnessChoice(token);
    if (!resolved.includes(parsed)) resolved.push(parsed);
  }
  return resolved;
}

export function mapAgentsToEngineHarnesses(agents: AgentTarget[]): string[] {
  const mapped: string[] = [];
  for (const agent of agents) {
    const id = agent === 'claude-code' ? 'claude' : agent;
    if (!mapped.includes(id)) mapped.push(id);
  }
  return mapped.length > 0 ? mapped : ['antigravity'];
}

function getSpectorSkillPathsForHarnesses(cwd: string, engineHarnesses: string[]): string[] {
  const map: Record<string, string> = {
    antigravity: '.agents/skills/spector-inspect/SKILL.md',
    claude: '.claude/skills/spector-inspect/SKILL.md',
    codex: '.codex/skills/spector-inspect/SKILL.md',
    opencode: '.opencode/skills/spector-inspect/SKILL.md',
  };
  return engineHarnesses.map((h) => join(cwd, map[h] ?? map.antigravity!));
}

async function promptHarnessChoices(cwd: string): Promise<AgentTarget[]> {
  const detected = detectExistingHarnesses(cwd);
  const defaultNumbers = detected.length > 0
    ? detected.map((id) => HARNESS_CHOICES.find((c) => c.id === id)?.number).filter(Boolean).join(',')
    : '1';

  console.log('\n?  Select AI Agent Harness(es) for Verity (comma-separated for multiple, or "all"):');
  for (const item of HARNESS_CHOICES) {
    const tag = detected.includes(item.id) ? ' [detected]' : '';
    console.log(`   [${item.number}] ${item.label.padEnd(22)} (${item.paths})${tag}`);
  }
  console.log('');

  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`Enter choice(s) [1-4, e.g. 1,2] (default: ${defaultNumbers}): `);
    return parseHarnessChoices(answer.trim() || defaultNumbers);
  } finally {
    rl.close();
    if (typeof input.pause === 'function') {
      input.pause();
    }
  }
}

export function formatInitSummary(cwd: string, result: InitResult): string {
  const cyan = '\x1b[36m';
  const green = '\x1b[32m';
  const yellow = '\x1b[33m';
  const bold = '\x1b[1m';
  const dim = '\x1b[2m';
  const reset = '\x1b[0m';

  const statusTag = (created: boolean, createdLabel: string, preservedLabel: string): string =>
    created ? `${green}✔${reset} ${createdLabel}` : `${dim}• ${preservedLabel}${reset}`;

  const selectedAgents = result.agents?.length ? result.agents : [result.agent];
  const hasAntigravity = selectedAgents.includes('antigravity');
  const skillDirsLabel = (result.skillDirectories?.length ? result.skillDirectories : [result.skillDirectory]).join(', ');
  const mcpConfigsLabel = result.mcpConfigPaths?.length ? result.mcpConfigPaths.join(', ') : result.mcpConfigPath;

  const lines: string[] = [
    '',
    `${cyan}◆${reset}  ${bold}verity init v${packageMetadata.version}${reset}`,
    `${cyan}│${reset}  Target: ${bold}${cwd}${reset}`,
    `${cyan}│${reset}  AI Harness(es): ${bold}${selectedAgents.join(', ')}${reset} ${dim}(${skillDirsLabel})${reset}`,
    `${cyan}│${reset}`,
    `${cyan}◇${reset}  Workspace artifacts:`,
    `${cyan}│${reset}  ${statusTag(result.verityDirCreated, '.verity/ created', '.verity/ preserved')}`,
    `${cyan}│${reset}  ${statusTag(result.invariantsStarterCreated, '.verity/invariants.yml starter created', '.verity/invariants.yml preserved')}`,
    `${cyan}│${reset}  ${statusTag(result.skillsInstalled, 'Skill installed (use-verity)', 'Skill up to date')}`,
    ...(mcpConfigsLabel
      ? [`${cyan}│${reset}  ${statusTag(Boolean(result.mcpConfigUpdated), `${mcpConfigsLabel} configured`, `${mcpConfigsLabel} preserved`)}`]
      : []),
    ...(result.hookPaths?.length
      ? [`${cyan}│${reset}  ${green}✔${reset} Lifecycle hooks configured (${result.hookPaths.join(', ')})`]
      : []),
    ...(result.gitHookStatus === 'installed' || result.gitHookStatus === 'already_installed'
      ? [`${cyan}│${reset}  ${statusTag(result.gitHookStatus === 'installed', 'Git pre-commit gate installed (.git/hooks/pre-commit)', 'Git pre-commit gate already active')}`]
      : result.gitHookStatus === 'preserved_user_hook'
        ? [`${cyan}│${reset}  ${yellow}ℹ${reset} Preserved existing .git/hooks/pre-commit (add: verity hook verify-gate --git)`]
        : []),
    `${cyan}│${reset}  ${statusTag(result.gitignoreUpdated, '.gitignore updated', '.gitignore already configured')}`,
  ];

  const readiness = result.engineReadiness ?? [];
  if (readiness.length > 0) {
    lines.push(`${cyan}│${reset}`, `${cyan}◇${reset}  Verification engines:`);
    for (const item of readiness) {
      if (item.status === 'ready') {
        const ver = item.installed_version ? ` v${item.installed_version}` : '';
        const note = item.recommended_action ? ` ${dim}(${item.recommended_action})${reset}` : '';
        lines.push(`${cyan}│${reset}  ${green}✔${reset} ${bold}${item.engine.padEnd(8)}${reset} ready${ver} ${dim}(${item.binary_path ?? item.package_name})${reset}${note}`);
      } else if (item.status === 'needs_init') {
        const ver = item.installed_version ? ` v${item.installed_version}` : '';
        lines.push(`${cyan}│${reset}  ${yellow}▲${reset} ${bold}${item.engine.padEnd(8)}${reset} installed${ver}, needs init ${dim}(${item.index_path} missing)${reset}`);
        if (item.recommended_action) {
          lines.push(`${cyan}│${reset}             ${dim}Run:${reset} ${item.recommended_action}`);
        }
      } else if (item.status === 'missing') {
        const tag = item.relevant ? `${yellow}⚠${reset}` : `${dim}•${reset}`;
        const label = item.relevant ? `${yellow}missing (recommended)${reset}` : `${dim}not installed (optional)${reset}`;
        lines.push(`${cyan}│${reset}  ${tag} ${bold}${item.engine.padEnd(8)}${reset} ${label} ${dim}— ${item.relevance_reason}${reset}`);
        if (item.relevant && item.recommended_action) {
          const isWin = process.platform === 'win32';
          const pkgCmd = item.install.bun ?? item.install.npm;
          const pkgWithInit = pkgCmd && item.install.init
            ? `${pkgCmd}${isWin ? '; ' : ' && '}${item.install.init}`
            : pkgCmd;
          lines.push(`${cyan}│${reset}             ${dim}Install (${isWin ? 'PowerShell' : 'Linux/macOS'}):${reset} ${item.recommended_action}`);
          if (pkgWithInit) {
            lines.push(`${cyan}│${reset}             ${dim}Or via ${item.install.bun ? 'Bun' : 'npm'}:${reset} ${pkgWithInit}`);
          }
        }
      } else {
        lines.push(`${cyan}│${reset}  ${dim}• ${item.engine.padEnd(8)} disabled in .verity/config.json${reset}`);
      }
      if (item.compatibility_warning) {
        lines.push(`${cyan}│${reset}             ${yellow}warning:${reset} ${item.compatibility_warning}`);
      }
    }
  }

  if (result.profile) {
    const integrityFlags = result.profile === 'backend-prod' || result.profile === 'fullstack-prod'
      ? 'integrity.strict: true, flag_console_log: true'
      : 'integrity.strict: true';
    lines.push(
      `${cyan}│${reset}`,
      `${cyan}◇${reset}  ${bold}Production Profile:${reset} ${green}${result.profile}${reset} (${integrityFlags})`,
    );
    if (result.skippedExisting?.length) {
      lines.push(`${cyan}│${reset}  ${yellow}Skipped existing (preserved):${reset} ${result.skippedExisting.join(', ')}`);
    }
    if (result.missingRecommendedTools?.length) {
      lines.push(`${cyan}│${reset}  ${dim}Optional tools not installed (skipped safely): ${result.missingRecommendedTools.join(', ')}${reset}`);
    }
  }

  if (hasAntigravity) {
    lines.push(
      `${cyan}│${reset}`,
      `${cyan}◇${reset}  ${yellow}${bold}Antigravity Global Scope Notice (IDE & CLI):${reset}`,
      `${cyan}│${reset}  • Skills (${dim}.agents/skills/${reset}) and rules (${dim}.agents/rules/${reset}) work per project.`,
      `${cyan}│${reset}  • Hooks do NOT run per project: copy ${dim}.agents/hooks/${reset} & ${dim}.agents/hooks.json${reset} entries to global Antigravity config (${dim}~/.gemini/antigravity/${reset} or ${dim}~/.gemini/antigravity-cli/${reset}).`,
      `${cyan}│${reset}  • MCP servers do NOT run per project: register manually in ${dim}~/.gemini/antigravity/mcp_config.json${reset} (IDE) or ${dim}~/.gemini/antigravity-cli/mcp_config.json${reset} (CLI):`,
      `${cyan}│${reset}    ${dim}{${reset}`,
      `${cyan}│${reset}      ${dim}"mcpServers": {${reset}`,
      `${cyan}│${reset}        ${dim}"verity":      { "command": "verity", "args": ["mcp"] },${reset}`,
      `${cyan}│${reset}        ${dim}"septum":      { "command": "septum", "args": ["serve"] },${reset}`,
      `${cyan}│${reset}        ${dim}"strata":      { "command": "strata", "args": ["serve"] },${reset}`,
      `${cyan}│${reset}        ${dim}"openapi-mcp": { "command": "openapi-mcp", "args": ["serve"] },${reset}`,
      `${cyan}│${reset}        ${dim}"spector":     { "command": "spector", "args": ["serve"] }${reset}`,
      `${cyan}│${reset}      ${dim}}${reset}`,
      `${cyan}│${reset}    ${dim}}${reset}`,
    );
  }

  const harnessLabel = selectedAgents
    .map((id) => HARNESS_CHOICES.find((item) => item.id === id)?.tipName ?? id)
    .join(' / ');
  lines.push(
    `${cyan}│${reset}`,
    `${cyan}◇${reset}  ${yellow}${bold}Tip — Paste this prompt to ${harnessLabel}:${reset}`,
    `${cyan}│${reset}  "${result.recommendedPrompt}"`,
    `${cyan}└${reset}  ${green}Ready.${reset} Run ${bold}verity verify${reset} on any git diff with zero .md files required.`,
    '',
  );
  return lines.join('\n');
}

export function parseYesNoAnswer(raw: string, defaultYes: boolean): boolean {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return defaultYes;
  return normalized === 'y' || normalized === 'yes';
}

export async function promptAndProvisionEngines(
  cwd: string,
  readiness: EngineReadinessEntry[],
  deps: {
    agents?: AgentTarget[];
    askFn?: (question: string) => Promise<string>;
    updateDeps?: VerityUpdateDeps;
    runEngineInitFn?: (bin: string, args: string[], cwd: string) => { status: number; stdout?: string; stderr?: string };
    recheckReadinessFn?: (cwd: string) => EngineReadinessEntry[];
    logFn?: (msg: string) => void;
  } = {},
): Promise<boolean> {
  const log = deps.logFn ?? console.log;
  let changed = false;

  const ask =
    deps.askFn ??
    (async (question: string) => {
      const rl = readline.createInterface({ input, output });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
        if (typeof input.pause === 'function') input.pause();
      }
    });

  const runCmd =
    deps.updateDeps?.runCommandFn ??
    ((bin: string, args: string[]) => {
      const res = spawnSync(bin, args, { encoding: 'utf8' });
      return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    });

  const runEngineInit =
    deps.runEngineInitFn ??
    ((bin: string, args: string[], targetCwd: string) => {
      const res = spawnSync(bin, args, { cwd: targetCwd, encoding: 'utf8' });
      return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    });

  // Fase 1: Install missing engines from standalone release
  const missingEngines = readiness.filter((e) => e.status === 'missing');
  if (missingEngines.length > 0) {
    log('\n?  Missing MCP Verification Engines:');
    for (const entry of missingEngines) {
      const spec = ENGINE_CATALOG.find((c) => c.engine === entry.engine);
      if (!spec) continue;
      const defaultYes = entry.relevant;
      const hint = defaultYes ? '[Y/n]' : '[y/N]';
      const tag = entry.relevant ? 'recommended' : 'optional';
      const answer = await ask(`   Install ${entry.engine} (${tag} — ${entry.role}) from standalone repo? ${hint}: `);
      if (parseYesNoAnswer(answer, defaultYes)) {
        log(`   Installing ${entry.engine} from standalone release...`);
        const res = await installEngineFromStandalone(spec, null, {
          fetchFn: deps.updateDeps?.fetchFn,
          fsOps: deps.updateDeps?.fsOps,
          platform: deps.updateDeps?.platform,
          arch: deps.updateDeps?.arch,
          installDir: deps.updateDeps?.installDir,
        });
        if (res.status === 0) {
          log(`   ✔ Installed ${entry.engine}`);
          changed = true;
        } else {
          log(`   ⚠ Failed to install ${entry.engine}: ${res.stderr || res.stdout || `exit ${res.status}`}`);
        }
      }
    }
  }

  // Fase 2: Check already-installed engines for available compatible updates
  const preExistingBinaries = new Set(
    readiness.filter((e) => e.status !== 'missing' && e.status !== 'disabled').map((e) => e.engine),
  );
  if (preExistingBinaries.size > 0) {
    const checkReport = await executeVerityUpdate(
      { engines: true, check: true, rootDir: cwd },
      deps.updateDeps,
    );
    const outdatedEngines = (checkReport.engines ?? []).filter(
      (e) => preExistingBinaries.has(e.engine) && e.status === 'update_available',
    );
    if (outdatedEngines.length > 0) {
      log('\n?  Outdated MCP Verification Engines:');
      for (const eng of outdatedEngines) {
        const answer = await ask(
          `   Update ${eng.engine} from v${eng.installed_version ?? '?'} to v${eng.target_version}? [Y/n]: `,
        );
        if (parseYesNoAnswer(answer, true)) {
          const spec = ENGINE_CATALOG.find((c) => c.engine === eng.engine);
          const readyEntry = readiness.find((r) => r.engine === eng.engine);
          if (!spec || !readyEntry?.binary_path) continue;

          log(`   Updating ${eng.engine} to v${eng.target_version}...`);
          const delegated = runCmd(readyEntry.binary_path, ['update', eng.target_version!]);
          if (delegated.status === 0) {
            log(`   ✔ Updated ${eng.engine} to v${eng.target_version}`);
            changed = true;
            continue;
          }

          const channel = detectBinaryChannel(readyEntry.binary_path);
          const fallback =
            channel === 'standalone'
              ? await installEngineFromStandalone(spec, eng.target_version, {
                  fetchFn: deps.updateDeps?.fetchFn,
                  fsOps: deps.updateDeps?.fsOps,
                  platform: deps.updateDeps?.platform,
                  arch: deps.updateDeps?.arch,
                  targetPath: readyEntry.binary_path,
                  installDir: deps.updateDeps?.installDir,
                })
              : runCmd(
                  channel === 'bun-global' ? 'bun' : 'npm',
                  channel === 'bun-global'
                    ? ['add', '-g', `${eng.package_name}@${eng.target_version}`]
                    : ['install', '-g', `${eng.package_name}@${eng.target_version}`],
                );

          if (fallback.status === 0) {
            log(`   ✔ Updated ${eng.engine} to v${eng.target_version}`);
            changed = true;
          } else {
            log(`   ⚠ Failed to update ${eng.engine}: ${fallback.stderr || delegated.stderr || 'unknown error'}`);
          }
        }
      }
    }
  }

  // Fase 3: Workspace Init for installed engines needing per-project initialization
  // (openapi-mcp is zero-init and intentionally skipped)
  const latestReadiness = deps.recheckReadinessFn
    ? deps.recheckReadinessFn(cwd)
    : changed
      ? inspectEngineReadiness({ workspaceRoot: cwd, probeVersions: false })
      : readiness;

  const engineHarnesses = mapAgentsToEngineHarnesses(deps.agents ?? ['antigravity']);
  const harnessFlag = engineHarnesses.join(',');
  const spectorSkillPaths = getSpectorSkillPathsForHarnesses(cwd, engineHarnesses);

  const initCandidates = latestReadiness.filter((entry) => {
    if (entry.status === 'missing' || entry.status === 'disabled' || !entry.binary_path) return false;
    if (entry.engine === 'openapi') return false;
    if (entry.engine === 'septum') return !existsSync(join(cwd, '.septum/septum.db'));
    if (entry.engine === 'strata') return entry.relevant && !existsSync(join(cwd, '.strata/graph.db'));
    if (entry.engine === 'spector') return entry.relevant && spectorSkillPaths.some((p) => !existsSync(p));
    return false;
  });

  if (initCandidates.length > 0) {
    log('\n?  Project Initialization for Installed Engines:');
    for (const entry of initCandidates) {
      if (!entry.binary_path) continue;
      const defaultYes = entry.relevant;
      const hint = defaultYes ? '[Y/n]' : '[y/N]';
      const label = entry.engine === 'septum'
        ? 'Initialize septum boundary DB & hooks in this project (septum init)'
        : entry.engine === 'strata'
          ? 'Initialize strata frontend graph & hooks in this project (strata init)'
          : 'Install spector skill in this project (spector init)';
      const answer = await ask(`   ${label}? ${hint}: `);
      if (!parseYesNoAnswer(answer, defaultYes)) continue;

      log(`   Running ${entry.engine} init...`);
      let res: { status: number; stdout?: string; stderr?: string };
      if (entry.engine === 'septum') {
        res = runEngineInit(entry.binary_path, ['init', '--yes', '--harness', harnessFlag], cwd);
      } else if (entry.engine === 'strata') {
        res = runEngineInit(entry.binary_path, ['init', '--yes', '--harness', harnessFlag, '--path', cwd], cwd);
      } else {
        // spector: try --harness first; older versions without --harness fall back to bare `spector init`
        res = runEngineInit(entry.binary_path, ['init', '--harness', harnessFlag], cwd);
        if (res.status !== 0) {
          res = runEngineInit(entry.binary_path, ['init'], cwd);
        }
      }

      if (res.status === 0) {
        log(`   ✔ Initialized ${entry.engine} in workspace`);
        changed = true;
      } else {
        log(`   ⚠ Failed to initialize ${entry.engine}: ${res.stderr || res.stdout || `exit ${res.status}`}`);
      }
    }
  }

  return changed;
}

export async function handleInitCliCommand(options: InitCliOptions = {}): Promise<void> {
  const cwd = resolve(options.cwd || process.cwd());
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.BUN_TEST);
  const isCI = Boolean(process.env.CI || process.env.CONTINUOUS_INTEGRATION);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.json && !options.yes && !isTest && !isCI);

  let agents = options.agents && options.agents.length > 0
    ? options.agents
    : options.agent
      ? [options.agent]
      : undefined;

  if (!agents && interactive) {
    agents = await promptHarnessChoices(cwd);
  }

  const result = await initializeWorkspace({ cwd, agents, profile: options.profile });
  if (interactive) {
    const changed = await promptAndProvisionEngines(cwd, result.engineReadiness, {
      agents: result.agents,
    });
    if (changed) {
      result.engineReadiness = inspectEngineReadiness({ workspaceRoot: cwd, probeVersions: true });
    }
  }

  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(formatInitSummary(cwd, result));
}
