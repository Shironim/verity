#!/usr/bin/env bun
/**
 * Self-contained stub CLI implementing the `openapi-mcp` `check` and `diff`
 * subcommand JSON contracts for deterministic E2E tests without depending on
 * an external sibling repository.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

interface SchemaObj {
  required?: unknown[];
  properties?: Record<string, unknown>;
}

interface SpecDoc {
  openapi?: string;
  paths?: Record<string, Record<string, { responses?: Record<string, { content?: Record<string, { schema?: SchemaObj }> }> }>>;
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function parseYamlFile(filePath: string): SpecDoc {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid YAML document: ${filePath}`);
  }
  return parsed as SpecDoc;
}

const args = process.argv.slice(2);
const subcommand = args[0];

if (subcommand === 'check') {
  const root = getFlag(args, '--root') ?? process.cwd();
  const spec = getFlag(args, '--spec');
  if (!spec) {
    console.error('Missing --spec');
    process.exit(2);
  }
  try {
    const doc = parseYamlFile(join(root, spec));
    const issues = doc.openapi ? [] : [{ severity: 'error', code: 'MISSING_OPENAPI', message: 'Missing openapi field' }];
    console.log(JSON.stringify({ issues }));
    process.exit(issues.length > 0 ? 1 : 0);
  } catch (err) {
    console.log(
      JSON.stringify({
        issues: [{ severity: 'error', code: 'PARSE_ERROR', message: err instanceof Error ? err.message : String(err) }],
      }),
    );
    process.exit(1);
  }
}

if (subcommand === 'diff') {
  const baseRel = args[1];
  const targetRel = args[2];
  const root = getFlag(args, '--root') ?? process.cwd();
  const failOnBreaking = args.includes('--fail-on-breaking');
  if (!baseRel || !targetRel) {
    console.error('Missing base or target spec path');
    process.exit(2);
  }

  const baseDoc = parseYamlFile(join(root, baseRel));
  const targetDoc = parseYamlFile(join(root, targetRel));

  const breaking: Array<{ method: string; path: string; code: string; message: string }> = [];
  const nonBreaking: Array<{ method: string; path: string; code: string; message: string }> = [];

  const basePaths = baseDoc.paths ?? {};
  const targetPaths = targetDoc.paths ?? {};

  for (const [pathKey, methods] of Object.entries(basePaths)) {
    const targetMethods = targetPaths[pathKey];
    for (const [methodKey, op] of Object.entries(methods ?? {})) {
      const method = methodKey.toUpperCase();
      const targetOp = targetMethods?.[methodKey];
      if (!targetOp) {
        breaking.push({ method, path: pathKey, code: 'ENDPOINT_REMOVED', message: `Removed ${method} ${pathKey}` });
        continue;
      }

      const baseSchema = op?.responses?.['200']?.content?.['application/json']?.schema;
      const targetSchema = targetOp?.responses?.['200']?.content?.['application/json']?.schema;
      const baseRequired = new Set((baseSchema?.required ?? []).map(String));
      const targetRequired = new Set((targetSchema?.required ?? []).map(String));
      const baseProps = Object.keys(baseSchema?.properties ?? {});
      const targetProps = Object.keys(targetSchema?.properties ?? {});

      for (const reqField of baseRequired) {
        if (!targetRequired.has(reqField) || !targetProps.includes(reqField)) {
          breaking.push({
            method,
            path: pathKey,
            code: 'RESPONSE_REQUIRED_PROPERTY_REMOVED',
            message: `Required response property '${reqField}' removed from ${method} ${pathKey}`,
          });
        }
      }

      for (const prop of targetProps) {
        if (!baseProps.includes(prop)) {
          nonBreaking.push({
            method,
            path: pathKey,
            code: 'RESPONSE_PROPERTY_ADDED',
            message: `Response property '${prop}' added to ${method} ${pathKey}`,
          });
        }
      }
    }
  }

  console.log(JSON.stringify({ breaking, nonBreaking }));
  process.exit(failOnBreaking && breaking.length > 0 ? 1 : 0);
}

console.error(`Unsupported subcommand: ${subcommand ?? ''}`);
process.exit(2);
