import { createHash } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { AdapterInputError } from '../foundation/adapter-error';
import { isWithin, readBoundedWorkspaceFile } from '../foundation/workspace-files';
import type {
  CommandCheckConfig,
  CommandCheckKind,
  EnginePreferenceConfig,
  IntegrityConfig,
  OpenApiEngineConfig,
  RunnerConfig,
  VerificationConfig,
} from '../foundation/types';

const RUNNER_CONFIG_PATH = '.verity/config.json';
const JUNIT_REPORT_TOKEN = '{junit_report}';
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_CONFIG_BYTES = 256_000;
const MAX_COMMAND_ARGS = 128;
const MAX_ARGUMENT_LENGTH = 4_096;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_VALUE_LENGTH = 16_384;

const SUPPORTED_CHECK_KINDS: readonly CommandCheckKind[] = [
  'syntax',
  'lint',
  'typecheck',
  'test',
  'build',
  'integration',
  'security',
  'custom',
];

function parseEngineConfig(raw: unknown, name: string): EnginePreferenceConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdapterInputError(`engines.${name} must be an object.`);
  }
  const row = raw as Record<string, unknown>;
  if (row.enabled !== undefined && typeof row.enabled !== 'boolean') {
    throw new AdapterInputError(`engines.${name}.enabled must be a boolean.`);
  }
  if (row.command !== undefined && (!Array.isArray(row.command) || row.command.length === 0 || row.command.some((c) => typeof c !== 'string' || !c.trim()))) {
    throw new AdapterInputError(`engines.${name}.command must be a non-empty array of strings.`);
  }
  if (row.timeout_ms !== undefined && (typeof row.timeout_ms !== 'number' || !Number.isInteger(row.timeout_ms) || row.timeout_ms < 500 || row.timeout_ms > MAX_TIMEOUT_MS)) {
    throw new AdapterInputError(`engines.${name}.timeout_ms must be an integer between 500 and ${MAX_TIMEOUT_MS}.`);
  }
  return {
    ...(row.enabled !== undefined ? { enabled: row.enabled } : {}),
    ...(row.command !== undefined ? { command: row.command as string[] } : {}),
    ...(row.timeout_ms !== undefined ? { timeout_ms: row.timeout_ms } : {}),
  };
}

function parseOpenApiEngineConfig(raw: unknown): OpenApiEngineConfig | undefined {
  const base = parseEngineConfig(raw, 'openapi');
  if (!base) return undefined;
  const row = raw as Record<string, unknown>;
  let serviceOrigins: string[] | undefined;
  if (row.service_origins !== undefined) {
    if (!Array.isArray(row.service_origins) || row.service_origins.some((o) => typeof o !== 'string' || !o.trim())) {
      throw new AdapterInputError('engines.openapi.service_origins must be an array of non-empty http(s) URL strings.');
    }
    serviceOrigins = row.service_origins.map((rawOrigin) => {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawOrigin.trim());
      } catch {
        throw new AdapterInputError(`engines.openapi.service_origins entry '${rawOrigin}' must be a valid http(s) URL.`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new AdapterInputError(`engines.openapi.service_origins entry '${rawOrigin}' must use http: or https: protocol.`);
      }
      return parsedUrl.origin.toLowerCase();
    });
  }
  return {
    ...base,
    ...(serviceOrigins !== undefined ? { service_origins: [...new Set(serviceOrigins)] } : {}),
  };
}

export async function readOptionalVerificationConfig(rootDir: string): Promise<VerificationConfig | undefined> {
  return readVerificationConfigInternal(rootDir, true);
}

export async function readVerificationConfig(rootDir: string): Promise<VerificationConfig> {
  return (await readVerificationConfigInternal(rootDir, false))!;
}

async function readVerificationConfigInternal(rootDir: string, optional: boolean): Promise<VerificationConfig | undefined> {
  const workspaceRoot = await realpath(rootDir);
  const settingsDirectory = resolve(workspaceRoot, '.verity');
  try {
    const settingsDirectoryInfo = await lstat(settingsDirectory);
    if (settingsDirectoryInfo.isSymbolicLink() || !settingsDirectoryInfo.isDirectory()) {
      throw new Error('.verity must be a regular directory inside the project root.');
    }
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  const configPath = resolve(workspaceRoot, RUNNER_CONFIG_PATH);
  let sourceBytes: Buffer;
  try {
    sourceBytes = await readBoundedWorkspaceFile(configPath, workspaceRoot, MAX_CONFIG_BYTES);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const source = sourceBytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new AdapterInputError(`Invalid JSON in ${RUNNER_CONFIG_PATH}.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdapterInputError(`${RUNNER_CONFIG_PATH} must contain a JSON object.`);
  }
  const settings = parsed as Record<string, unknown>;
  const configHash = createHash('sha256').update(sourceBytes).digest('hex');
  const runner = settings.runner !== undefined ? await normalizeCommand(workspaceRoot, settings.runner, configHash, true) : undefined;
  const rawChecks = settings.checks === undefined ? [] : settings.checks;
  if (!Array.isArray(rawChecks) || rawChecks.length > 16) throw new AdapterInputError('checks must be an array of at most 16 command checks.');
  const checks: CommandCheckConfig[] = [];
  const ids = new Set<string>();
  for (const raw of rawChecks) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AdapterInputError('Each check must be an object.');
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(row.id) || ids.has(row.id)) {
      throw new AdapterInputError('Each check requires a unique "id" string beginning with a letter (e.g. { "id": "lint", "command": ["bun", "run", "lint"], "required": true }).');
    }
    ids.add(row.id);
    const kind = row.kind === undefined ? 'custom' : row.kind;
    if (typeof kind !== 'string' || !SUPPORTED_CHECK_KINDS.includes(kind as CommandCheckKind)) {
      throw new AdapterInputError(`Check '${row.id}' has unsupported kind '${String(kind)}'. Supported kinds: ${SUPPORTED_CHECK_KINDS.join(', ')}.`);
    }
    if (typeof row.required !== 'boolean') throw new AdapterInputError(`Check '${row.id}' must declare "required" as a boolean.`);
    const checkInputs = row.inputs === undefined ? ['.'] : row.inputs;
    if (!Array.isArray(checkInputs) || checkInputs.length === 0 || checkInputs.some((p) => typeof p !== 'string' || !p.trim())) {
      throw new AdapterInputError(`Check '${row.id}' inputs must be non-empty workspace-relative file or directory paths.`);
    }
    if (row.tier !== undefined && row.tier !== 'fast' && row.tier !== 'full') {
      throw new AdapterInputError(`Check '${row.id}' tier must be 'fast' or 'full'.`);
    }
    let normalized: RunnerConfig;
    try { normalized = await normalizeCommand(workspaceRoot, row, configHash, false); }
    catch (error) { throw new AdapterInputError(`Check '${row.id}': ` + (error instanceof Error ? error.message.replaceAll('runner.', 'check.') : 'Invalid command configuration.')); }
    checks.push({
      ...normalized,
      id: row.id,
      kind: kind as CommandCheckKind,
      required: row.required,
      inputs: checkInputs as string[],
      ...(row.tier !== undefined ? { tier: row.tier } : {}),
    });
  }

  let engines: VerificationConfig['engines'];
  if (settings.engines !== undefined) {
    if (!settings.engines || typeof settings.engines !== 'object' || Array.isArray(settings.engines)) {
      throw new AdapterInputError('engines must be an object.');
    }
    const rawEngines = settings.engines as Record<string, unknown>;
    const spectorRaw = rawEngines.spector;
    let spectorCfg: { enabled?: boolean; required_for_ui?: boolean; base_url?: string } | undefined;
    if (spectorRaw !== undefined) {
      if (!spectorRaw || typeof spectorRaw !== 'object' || Array.isArray(spectorRaw)) {
        throw new AdapterInputError('engines.spector must be an object.');
      }
      const s = spectorRaw as Record<string, unknown>;
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') throw new AdapterInputError('engines.spector.enabled must be a boolean.');
      if (s.required_for_ui !== undefined && typeof s.required_for_ui !== 'boolean') throw new AdapterInputError('engines.spector.required_for_ui must be a boolean.');
      let baseUrl: string | undefined;
      if (s.base_url !== undefined) {
        if (typeof s.base_url !== 'string' || !s.base_url.trim()) {
          throw new AdapterInputError('engines.spector.base_url must be a non-empty http(s) URL string.');
        }
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(s.base_url.trim());
        } catch {
          throw new AdapterInputError('engines.spector.base_url must be a valid http(s) URL.');
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new AdapterInputError('engines.spector.base_url must use http: or https: protocol.');
        }
        baseUrl = s.base_url.trim().replace(/\/+$/, '');
      }
      spectorCfg = {
        ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
        ...(s.required_for_ui !== undefined ? { required_for_ui: s.required_for_ui } : {}),
        ...(baseUrl !== undefined ? { base_url: baseUrl } : {}),
      };
    }
    engines = {
      septum: parseEngineConfig(rawEngines.septum, 'septum'),
      strata: parseEngineConfig(rawEngines.strata, 'strata'),
      openapi: parseOpenApiEngineConfig(rawEngines.openapi),
      spector: spectorCfg,
    };
  }

  let checkConcurrency: number | undefined;
  if (settings.check_concurrency !== undefined) {
    if (typeof settings.check_concurrency !== 'number' || !Number.isInteger(settings.check_concurrency) || settings.check_concurrency < 1 || settings.check_concurrency > 4) {
      throw new AdapterInputError('check_concurrency must be an integer between 1 and 4.');
    }
    checkConcurrency = settings.check_concurrency;
  }

  let integrity: IntegrityConfig | undefined;
  if (settings.integrity !== undefined) {
    if (!settings.integrity || typeof settings.integrity !== 'object' || Array.isArray(settings.integrity)) {
      throw new AdapterInputError('integrity must be an object.');
    }
    const rawInt = settings.integrity as Record<string, unknown>;
    if (rawInt.enabled !== undefined && typeof rawInt.enabled !== 'boolean') {
      throw new AdapterInputError('integrity.enabled must be a boolean.');
    }
    if (rawInt.strict !== undefined && typeof rawInt.strict !== 'boolean') {
      throw new AdapterInputError('integrity.strict must be a boolean.');
    }
    if (rawInt.require_test_delta !== undefined && typeof rawInt.require_test_delta !== 'boolean') {
      throw new AdapterInputError('integrity.require_test_delta must be a boolean.');
    }
    if (rawInt.flag_console_log !== undefined && typeof rawInt.flag_console_log !== 'boolean') {
      throw new AdapterInputError('integrity.flag_console_log must be a boolean.');
    }
    if (
      rawInt.ignore_paths !== undefined
      && (!Array.isArray(rawInt.ignore_paths) || rawInt.ignore_paths.some((p) => typeof p !== 'string' || !p.trim()))
    ) {
      throw new AdapterInputError('integrity.ignore_paths must be an array of non-empty glob strings.');
    }
    let rules: IntegrityConfig['rules'];
    if (rawInt.rules !== undefined) {
      if (!rawInt.rules || typeof rawInt.rules !== 'object' || Array.isArray(rawInt.rules)) {
        throw new AdapterInputError('integrity.rules must be an object mapping reason codes to "off", "warning", or "blocking".');
      }
      const parsedRules: NonNullable<IntegrityConfig['rules']> = {};
      for (const [code, rawSev] of Object.entries(rawInt.rules as Record<string, unknown>)) {
        if (rawSev !== 'off' && rawSev !== 'warning' && rawSev !== 'blocking') {
          throw new AdapterInputError(`integrity.rules.${code} must be 'off', 'warning', or 'blocking'.`);
        }
        parsedRules[code as keyof NonNullable<IntegrityConfig['rules']>] = rawSev;
      }
      rules = parsedRules;
    }
    integrity = {
      ...(rawInt.enabled !== undefined ? { enabled: rawInt.enabled } : {}),
      ...(rawInt.strict !== undefined ? { strict: rawInt.strict } : {}),
      ...(rawInt.require_test_delta !== undefined ? { require_test_delta: rawInt.require_test_delta } : {}),
      ...(rawInt.flag_console_log !== undefined ? { flag_console_log: rawInt.flag_console_log } : {}),
      ...(rawInt.ignore_paths !== undefined ? { ignore_paths: rawInt.ignore_paths as string[] } : {}),
      ...(rules !== undefined ? { rules } : {}),
    };
  }

  return {
    ...(runner ? { runner } : {}),
    checks,
    ...(checkConcurrency !== undefined ? { check_concurrency: checkConcurrency } : {}),
    ...(integrity ? { integrity } : {}),
    ...(engines ? { engines } : {}),
  };
}

async function normalizeCommand(workspaceRoot: string, runner: unknown, configHash: string, requiresJUnit: boolean): Promise<RunnerConfig> {
  if (!runner || typeof runner !== 'object' || Array.isArray(runner)) {
    throw new AdapterInputError(`${RUNNER_CONFIG_PATH} must define a runner object.`);
  }

  const config = runner as Record<string, unknown>;
  if (!Array.isArray(config.command) || config.command.length === 0 || config.command.length > MAX_COMMAND_ARGS ||
      config.command.some((part) => typeof part !== 'string' || !part.trim() || part.length > MAX_ARGUMENT_LENGTH || part.includes('\0'))) {
    throw new AdapterInputError(`runner.command must contain 1 to ${MAX_COMMAND_ARGS} bounded command arguments without NUL bytes.`);
  }
  const command = config.command as string[];
  const tokenCount = command.reduce((total, part) => total + part.split(JUNIT_REPORT_TOKEN).length - 1, 0);
  if (requiresJUnit ? tokenCount !== 1 : tokenCount !== 0) {
    throw new AdapterInputError(requiresJUnit ? `runner.command must contain ${JUNIT_REPORT_TOKEN} exactly once.` : 'Command checks must not contain a JUnit report token.');
  }

  const timeout = config.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : config.timeout_ms;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new AdapterInputError(`runner.timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
  }

  const configuredCwd = config.cwd === undefined ? '.' : config.cwd;
  if (typeof configuredCwd !== 'string' || !configuredCwd.trim() || isAbsolute(configuredCwd)) {
    throw new AdapterInputError('runner.cwd must be a non-empty path relative to the project root.');
  }
  const requestedCwd = resolve(workspaceRoot, configuredCwd);
  let cwd: string;
  try {
    cwd = await realpath(requestedCwd);
  } catch {
    throw new AdapterInputError('runner.cwd must identify an existing directory inside the project root.');
  }
  if (!isWithin(workspaceRoot, cwd) || !(await stat(cwd)).isDirectory()) {
    throw new AdapterInputError('runner.cwd must stay inside the project root.');
  }

  const configuredEnvironment = config.env === undefined ? {} : config.env;
  if (!configuredEnvironment || typeof configuredEnvironment !== 'object' || Array.isArray(configuredEnvironment) || Object.keys(configuredEnvironment).length > MAX_ENV_ENTRIES) {
    throw new AdapterInputError('runner.env must be an object of explicit environment overrides.');
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(configuredEnvironment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.length > MAX_ENV_VALUE_LENGTH || /[\0]/.test(value)) {
      throw new AdapterInputError(`runner.env must contain valid environment names and string values no longer than ${MAX_ENV_VALUE_LENGTH} characters.`);
    }
    env[name] = value;
  }

  const version = config.version;
  if (version !== undefined && (typeof version !== 'string' || !version.trim() || version.length > 128 || /[\0\r\n]/.test(version))) {
    throw new AdapterInputError('runner.version must be a bounded, non-empty version string when provided.');
  }

  const inputs = config.inputs;
  if (inputs !== undefined && (!Array.isArray(inputs) || inputs.length > 128 || inputs.some((path) =>
    typeof path !== 'string' || !path.trim() || path.length > MAX_ARGUMENT_LENGTH || path.includes('\0') ||
    isAbsolute(path) || !isWithin(workspaceRoot, resolve(workspaceRoot, path))))) {
    throw new AdapterInputError('runner.inputs must contain bounded workspace-relative paths.');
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
