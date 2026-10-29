import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { RunnerConfig } from './types';

const RUNNER_CONFIG_PATH = '.verity/config.json';
const JUNIT_REPORT_TOKEN = '{junit_report}';
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 3_600_000;

export async function readRunnerConfig(rootDir: string): Promise<RunnerConfig> {
  const workspaceRoot = await realpath(rootDir);
  const configPath = resolve(workspaceRoot, RUNNER_CONFIG_PATH);
  const source = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`Invalid JSON in ${RUNNER_CONFIG_PATH}.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${RUNNER_CONFIG_PATH} must contain a JSON object.`);
  }
  const runner = (parsed as Record<string, unknown>).runner;
  if (!runner || typeof runner !== 'object' || Array.isArray(runner)) {
    throw new Error(`${RUNNER_CONFIG_PATH} must define a runner object.`);
  }

  const config = runner as Record<string, unknown>;
  if (!Array.isArray(config.command) || config.command.length === 0 ||
      config.command.some((part) => typeof part !== 'string' || !part.trim())) {
    throw new Error('runner.command must be a non-empty array of command arguments.');
  }
  const command = config.command as string[];
  const tokenCount = command.reduce((total, part) => total + part.split(JUNIT_REPORT_TOKEN).length - 1, 0);
  if (tokenCount !== 1) {
    throw new Error(`runner.command must contain ${JUNIT_REPORT_TOKEN} exactly once.`);
  }

  const timeout = config.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : config.timeout_ms;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new Error(`runner.timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
  }

  const configuredCwd = config.cwd === undefined ? '.' : config.cwd;
  if (typeof configuredCwd !== 'string' || !configuredCwd.trim() || isAbsolute(configuredCwd)) {
    throw new Error('runner.cwd must be a non-empty path relative to the project root.');
  }
  const requestedCwd = resolve(workspaceRoot, configuredCwd);
  let cwd: string;
  try {
    cwd = await realpath(requestedCwd);
  } catch {
    throw new Error('runner.cwd must identify an existing directory inside the project root.');
  }
  const cwdFromRoot = relative(workspaceRoot, cwd);
  if (cwdFromRoot === '..' || cwdFromRoot.startsWith(`..${sep}`) || isAbsolute(cwdFromRoot)) {
    throw new Error('runner.cwd must stay inside the project root.');
  }

  const configuredEnvironment = config.env === undefined ? {} : config.env;
  if (!configuredEnvironment || typeof configuredEnvironment !== 'object' || Array.isArray(configuredEnvironment)) {
    throw new Error('runner.env must be an object of explicit environment overrides.');
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(configuredEnvironment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') {
      throw new Error('runner.env must contain valid environment variable names and string values.');
    }
    env[name] = value;
  }

  return { command, timeout_ms: timeout, cwd, env };
}

export function materializeRunnerCommand(command: string[], junitReportPath: string): string[] {
  return command.map((part) => part.replace(JUNIT_REPORT_TOKEN, junitReportPath));
}
