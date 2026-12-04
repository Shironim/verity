import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import * as readline from 'node:readline/promises';
import packageMetadata from '../../../package.json';
import { AdapterInputError } from '../../core/adapter-error';
import { initializeWorkspace, type AgentTarget, type InitResult } from '../../core/init';

export { initializeWorkspace as runInitCommand } from '../../core/init';
export type { InitOptions } from '../../core/init';

export interface InitCliOptions {
  cwd?: string;
  agent?: AgentTarget;
  json?: boolean;
}

const HARNESS_CHOICES: Array<{ number: string; id: AgentTarget; label: string; tipName: string; paths: string }> = [
  { number: '1', id: 'agents', label: 'AI Agent Harness (General)', tipName: 'your AI Agent Harness', paths: '.agents/skills/, .agents/mcp.json, AGENTS.md' },
  { number: '2', id: 'claude-code', label: 'Claude Code', tipName: 'Claude Code', paths: '.claude/skills/, .mcp.json, CLAUDE.md' },
  { number: '3', id: 'codex', label: 'OpenAI Codex', tipName: 'OpenAI Codex', paths: '.codex/skills/, .codex/config.toml, AGENTS.md' },
  { number: '4', id: 'opencode', label: 'OpenCode', tipName: 'OpenCode', paths: 'opencode/skills/, opencode.json, AGENTS.md' },
  { number: '5', id: 'antigravity', label: 'Google Antigravity', tipName: 'Google Antigravity', paths: '.gemini/skills/, .gemini/mcp_config.json, AGENTS.md' },
];

export function detectExistingHarnesses(cwd: string): AgentTarget[] {
  const detected: AgentTarget[] = [];
  if (existsSync(join(cwd, '.claude')) || existsSync(join(cwd, 'CLAUDE.md'))) detected.push('claude-code');
  if (existsSync(join(cwd, '.codex'))) detected.push('codex');
  if (existsSync(join(cwd, 'opencode.json')) || existsSync(join(cwd, '.opencode'))) detected.push('opencode');
  if (existsSync(join(cwd, '.gemini')) || existsSync(join(cwd, '.antigravity'))) detected.push('antigravity');
  if (existsSync(join(cwd, '.agents'))) detected.push('agents');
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
    `Unsupported agent '${raw}'. Choose: 1-5 or ${HARNESS_CHOICES.map((h) => h.id).join(', ')}.`,
  );
}

async function promptHarnessChoice(cwd: string): Promise<AgentTarget> {
  const detected = detectExistingHarnesses(cwd);
  const firstDetected = detected.find((item) => item !== 'agents') ?? detected[0];
  const defaultChoice = firstDetected
    ? (HARNESS_CHOICES.find((item) => item.id === firstDetected)?.number ?? '1')
    : '1';

  console.log('\n?  Select AI Agent Harness for Verity:');
  for (const item of HARNESS_CHOICES) {
    const tag = detected.includes(item.id) ? ' [detected]' : '';
    console.log(`   [${item.number}] ${item.label.padEnd(27)} (${item.paths})${tag}`);
  }
  console.log('');

  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`Enter choice [1-5] (default: ${defaultChoice}): `);
    return parseHarnessChoice(answer.trim() || defaultChoice);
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

  const instructionsFile = result.agent === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md';
  const lines: string[] = [
    '',
    `${cyan}◆${reset}  ${bold}verity init v${packageMetadata.version}${reset}`,
    `${cyan}│${reset}  Target: ${bold}${cwd}${reset}`,
    `${cyan}│${reset}  AI Harness: ${bold}${result.agent}${reset} ${dim}(${result.skillDirectory})${reset}`,
    `${cyan}│${reset}`,
    `${cyan}◇${reset}  Workspace artifacts:`,
    `${cyan}│${reset}  ${statusTag(result.verityDirCreated, '.verity/ created', '.verity/ preserved')}`,
    `${cyan}│${reset}  ${statusTag(result.invariantsStarterCreated, '.verity/invariants.yml starter created', '.verity/invariants.yml preserved')}`,
    `${cyan}│${reset}  ${statusTag(result.instructionsInstalled, `${instructionsFile} updated`, `${instructionsFile} preserved`)}`,
    `${cyan}│${reset}  ${statusTag(result.skillsInstalled, 'Skill installed (use-verity)', 'Skill preserved')}`,
    ...(result.mcpConfigPath
      ? [`${cyan}│${reset}  ${statusTag(Boolean(result.mcpConfigUpdated), `${result.mcpConfigPath} configured`, `${result.mcpConfigPath} preserved`)}`]
      : []),
    `${cyan}│${reset}  ${statusTag(result.gitignoreUpdated, '.gitignore updated', '.gitignore already configured')}`,
  ];

  const harnessLabel = HARNESS_CHOICES.find((item) => item.id === result.agent)?.tipName ?? 'your AI Agent Harness';
  lines.push(
    `${cyan}│${reset}`,
    `${cyan}◇${reset}  ${yellow}${bold}Tip — Paste this prompt to ${harnessLabel}:${reset}`,
    `${cyan}│${reset}  "${result.recommendedPrompt}"`,
    `${cyan}└${reset}  ${green}Ready.${reset} Run ${bold}verity verify${reset} on any git diff with zero .md files required.`,
    '',
  );
  return lines.join('\n');
}

export async function handleInitCliCommand(options: InitCliOptions = {}): Promise<void> {
  const cwd = resolve(options.cwd || process.cwd());
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.BUN_TEST);
  const isCI = Boolean(process.env.CI || process.env.CONTINUOUS_INTEGRATION);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.json && !isTest && !isCI);

  let agent = options.agent;
  if (!agent && interactive) {
    agent = await promptHarnessChoice(cwd);
  }

  const result = await initializeWorkspace({ cwd, agent });
  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(formatInitSummary(cwd, result));
}
