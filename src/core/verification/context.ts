import { createHash } from 'node:crypto';
import packageMetadata from '../../../package.json';
import type { VerificationConfig } from './types';

export const EVIDENCE_SCHEMA = 'verity.run.v2';
/** Bump when evaluator/parser/policy semantics make persisted assessments incompatible. */
export const EVALUATION_REVISION = '3';

export interface ExecutionContext {
  evaluation_revision: string;
  verity_version: string;
  bun_version: string;
  environment_sha256: string;
}

const VOLATILE_ENV_KEYS = new Set(['_', 'SHLVL', 'OLDPWD', 'ANTIGRAVITY_SOURCE_METADATA']);

/** Bind the effective inherited environment, including overrides, without persisting values. */
export function executionContext(settings: VerificationConfig): ExecutionContext {
  const commands = [settings.runner, ...settings.checks];
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key, value]) => value !== undefined && !VOLATILE_ENV_KEYS.has(key)),
  );
  const effective = commands.map((command) => Object.entries({ ...baseEnv, ...command.env })
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)));
  return {
    evaluation_revision: EVALUATION_REVISION, verity_version: packageMetadata.version, bun_version: process.versions.bun,
    environment_sha256: createHash('sha256').update(JSON.stringify(effective)).digest('hex'),
  };
}

export function sameExecutionContext(a: ExecutionContext | undefined, b: ExecutionContext | undefined): boolean {
  return Boolean(a && b && a.evaluation_revision === b.evaluation_revision && a.verity_version === b.verity_version &&
    a.bun_version === b.bun_version && a.environment_sha256 === b.environment_sha256);
}
