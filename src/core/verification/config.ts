import { createHash } from 'node:crypto';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  CommandCheckConfig,
  CommandCheckKind,
  EnginePreferenceConfig,
  RunnerConfig,
  VerificationConfig,
} from './types';

const RUNNER_CONFIG_PATH = '.verity/config.json';
const JUNIT_REPORT_TOKEN = '{junit_report}';
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_CONFIG_BYTES = 256_000;
const MAX_COMMAND_ARGS = 128;
const MAX_ARGUMENT_LENGTH = 4_096;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_VALUE_LENGTH = 16_384;

function parseEngineConfig(raw: unknown, name: string): EnginePreferenceConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`engines.${name} must be an object.`);
  }
  const row = raw as Record<string, unknown>;
  if (row.enabled !== undefined && typeof row.enabled !== 'boolean') {
    throw new Error(`engines.${name}.enabled must be a boolean.`);
  }
  if (row.command !== undefined && (!Array.isArray(row.command) || row.command.length === 0 || row.command.some((c) => typeof c !== 'string' || !c.trim()))) {
    throw new Error(`engines.${name}.command must be a non-empty array of strings.`);
  }
  if (row.timeout_ms !== undefined && (typeof row.timeout_ms !== 'number' || !Number.isInteger(row.timeout_ms) || row.timeout_ms < 500 || row.timeout_ms > MAX_TIMEOUT_MS)) {
    throw new Error(`engines.${name}.timeout_ms must be an integer between 500 and ${MAX_TIMEOUT_MS}.`);
  }
  return {
    ...(row.enabled !== undefined ? { enabled: row.enabled } : {}),
    ...(row.command !== undefined ? { command: row.command as string[] } : {}),
    ...(row.timeout_ms !== undefined ? { timeout_ms: row.timeout_ms } : {}),
  };
}

export async function readOptionalVerificationConfig(rootDir: string): Promise<VerificationConfig | undefined> {
  const workspaceRoot = await realpath(rootDir);
  const settingsDirectory = resolve(workspaceRoot, '.verity');
  try {
    const settingsDirectoryInfo = await lstat(settingsDirectory);
    if (settingsDirectoryInfo.isSymbolicLink() || !settingsDirectoryInfo.isDirectory()) {
      throw new Error('.verity must be a regular directory inside the project root.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  const configPath = resolve(workspaceRoot, RUNNER_CONFIG_PATH);
  try {
    const info = await lstat(configPath);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${RUNNER_CONFIG_PATH} must be a regular, non-symlink file.`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${RUNNER_CONFIG_PATH} must not exceed ${MAX_CONFIG_BYTES} bytes.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  return readVerificationConfig(rootDir);
}

export async function readVerificationConfig(rootDir: string): Promise<VerificationConfig> {
  const workspaceRoot = await realpath(rootDir);
  const settingsDirectory = resolve(workspaceRoot, '.verity');
  const settingsDirectoryInfo = await lstat(settingsDirectory);
  if (settingsDirectoryInfo.isSymbolicLink() || !settingsDirectoryInfo.isDirectory()) {
    throw new Error('.verity must be a regular directory inside the project root.');
  }
  const configPath = resolve(workspaceRoot, RUNNER_CONFIG_PATH);
  const info = await lstat(configPath);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${RUNNER_CONFIG_PATH} must be a regular, non-symlink file.`);
  if (info.size > MAX_CONFIG_BYTES) throw new Error(`${RUNNER_CONFIG_PATH} must not exceed ${MAX_CONFIG_BYTES} bytes.`);
  const configFile = await open(configPath, 'r');
  let source: string;
  let sourceBytes: Buffer;
  try {
    const openedInfo = await configFile.stat();
    if (!openedInfo.isFile() || openedInfo.size > MAX_CONFIG_BYTES) throw new Error(`${RUNNER_CONFIG_PATH} changed or exceeded its size limit while being read.`);
    const bytes = Buffer.alloc(openedInfo.size + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = await configFile.read(bytes, offset, bytes.byteLength - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const finalInfo = await configFile.stat();
    if (offset !== openedInfo.size || finalInfo.size !== openedInfo.size) throw new Error(`${RUNNER_CONFIG_PATH} changed while being read.`);
    sourceBytes = bytes.subarray(0, offset);
    source = sourceBytes.toString('utf8');
  } finally {
    await configFile.close();
  }
  const actualConfigPath = await realpath(configPath);
  const configFromRoot = relative(workspaceRoot, actualConfigPath);
  if (configFromRoot === '..' || configFromRoot.startsWith(`..${sep}`) || isAbsolute(configFromRoot)) {
    throw new Error(`${RUNNER_CONFIG_PATH} must resolve inside the project root.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`Invalid JSON in ${RUNNER_CONFIG_PATH}.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${RUNNER_CONFIG_PATH} must contain a JSON object.`);
  }
  const settings = parsed as Record<string, unknown>;
  const configHash = createHash('sha256').update(sourceBytes).digest('hex');
  const runner = settings.runner !== undefined ? await normalizeCommand(workspaceRoot, settings.runner, configHash, true) : undefined;
  const rawChecks = settings.checks === undefined ? [] : settings.checks;
  if (!Array.isArray(rawChecks) || rawChecks.length > 16) throw new Error('checks must be an array of at most 16 command checks.');
  const checks: CommandCheckConfig[] = [];
  const ids = new Set<string>();
  for (const raw of rawChecks) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each check must be an object.');
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(row.id) || ids.has(row.id)) {
      throw new Error('checks require unique bounded IDs beginning with a letter.');
    }
    ids.add(row.id);
    if (!['syntax', 'typecheck', 'build', 'integration', 'security', 'custom'].includes(row.kind as string)) {
      throw new Error('Check ' + row.id + ' has an unsupported kind.');
    }
    if (typeof row.required !== 'boolean') throw new Error('Check ' + row.id + ' must declare required as a boolean.');
    const checkInputs = row.inputs === undefined ? ['.'] : row.inputs;
    if (!Array.isArray(checkInputs) || checkInputs.length === 0 || checkInputs.some((p) => typeof p !== 'string' || !p.trim())) {
      throw new Error('Check ' + row.id + ' inputs must be non-empty workspace-relative file or directory paths.');
    }
    let normalized: RunnerConfig;
    try { normalized = await normalizeCommand(workspaceRoot, row, configHash, false); }
    catch (error) { throw new Error('Check ' + row.id + ': ' + (error instanceof Error ? error.message.replaceAll('runner.', 'check.') : 'Invalid command configuration.')); }
    checks.push({ ...normalized, id: row.id, kind: row.kind as CommandCheckKind, required: row.required, inputs: checkInputs as string[] });
  }

  let engines: VerificationConfig['engines'];
  if (settings.engines !== undefined) {
    if (!settings.engines || typeof settings.engines !== 'object' || Array.isArray(settings.engines)) {
      throw new Error('engines must be an object.');
    }
    const rawEngines = settings.engines as Record<string, unknown>;
    const spectorRaw = rawEngines.spector;
    let spectorCfg: { enabled?: boolean; required_for_ui?: boolean } | undefined;
    if (spectorRaw !== undefined) {
      if (!spectorRaw || typeof spectorRaw !== 'object' || Array.isArray(spectorRaw)) {
        throw new Error('engines.spector must be an object.');
      }
      const s = spectorRaw as Record<string, unknown>;
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') throw new Error('engines.spector.enabled must be a boolean.');
      if (s.required_for_ui !== undefined && typeof s.required_for_ui !== 'boolean') throw new Error('engines.spector.required_for_ui must be a boolean.');
      spectorCfg = {
        ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
        ...(s.required_for_ui !== undefined ? { required_for_ui: s.required_for_ui } : {}),
      };
    }
    engines = {
      septum: parseEngineConfig(rawEngines.septum, 'septum'),
      strata: parseEngineConfig(rawEngines.strata, 'strata'),
      openapi: parseEngineConfig(rawEngines.openapi, 'openapi'),
      spector: spectorCfg,
    };
  }

  return { ...(runner ? { runner } : {}), checks, ...(engines ? { engines } : {}) };
}

async function normalizeCommand(workspaceRoot: string, runner: unknown, configHash: string, requiresJUnit: boolean): Promise<RunnerConfig> {
  if (!runner || typeof runner !== 'object' || Array.isArray(runner)) {
    throw new Error(`${RUNNER_CONFIG_PATH} must define a runner object.`);
  }

  const config = runner as Record<string, unknown>;
  if (!Array.isArray(config.command) || config.command.length === 0 || config.command.length > MAX_COMMAND_ARGS ||
      config.command.some((part) => typeof part !== 'string' || !part.trim() || part.length > MAX_ARGUMENT_LENGTH || part.includes('\0'))) {
    throw new Error(`runner.command must contain 1 to ${MAX_COMMAND_ARGS} bounded command arguments without NUL bytes.`);
  }
  const command = config.command as string[];
  const tokenCount = command.reduce((total, part) => total + part.split(JUNIT_REPORT_TOKEN).length - 1, 0);
  if (requiresJUnit ? tokenCount !== 1 : tokenCount !== 0) {
    throw new Error(requiresJUnit ? `runner.command must contain ${JUNIT_REPORT_TOKEN} exactly once.` : 'Command checks must not contain a JUnit report token.');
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
  if (cwdFromRoot === '..' || cwdFromRoot.startsWith(`..${sep}`) || isAbsolute(cwdFromRoot) || !(await stat(cwd)).isDirectory()) {
    throw new Error('runner.cwd must stay inside the project root.');
  }

  const configuredEnvironment = config.env === undefined ? {} : config.env;
  if (!configuredEnvironment || typeof configuredEnvironment !== 'object' || Array.isArray(configuredEnvironment) || Object.keys(configuredEnvironment).length > MAX_ENV_ENTRIES) {
    throw new Error('runner.env must be an object of explicit environment overrides.');
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(configuredEnvironment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.length > MAX_ENV_VALUE_LENGTH || /[\0]/.test(value)) {
      throw new Error(`runner.env must contain valid environment names and string values no longer than ${MAX_ENV_VALUE_LENGTH} characters.`);
    }
    env[name] = value;
  }

  const version = config.version;
  if (version !== undefined && (typeof version !== 'string' || !version.trim() || version.length > 128 || /[\0\r\n]/.test(version))) {
    throw new Error('runner.version must be a bounded, non-empty version string when provided.');
  }

  const inputs = config.inputs;
  if (inputs !== undefined && (!Array.isArray(inputs) || inputs.length > 128 || inputs.some((path) =>
    typeof path !== 'string' || !path.trim() || path.length > MAX_ARGUMENT_LENGTH || path.includes('\0') ||
    isAbsolute(path) || relative(workspaceRoot, resolve(workspaceRoot, path)).split(sep).includes('..')))) {
    throw new Error('runner.inputs must contain bounded workspace-relative paths.');
  }

  return {
    command,
    timeout_ms: timeout,
    cwd,
    env,
    config_sha256: configHash,
    ...(typeof version === 'string' ? { version: version.trim() } : {}),
    ...(inputs !== undefined ? { inputs: inputs as string[] } : {}),
  };
}

export function materializeRunnerCommand(command: string[], junitReportPath: string): string[] {
  return command.map((part) => part.replace(JUNIT_REPORT_TOKEN, junitReportPath));
}
