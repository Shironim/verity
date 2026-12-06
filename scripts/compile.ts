#!/usr/bin/env bun
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const targets = [
  { target: 'bun-linux-x64', outfile: 'dist/verity-linux-x64' },
  { target: 'bun-linux-arm64', outfile: 'dist/verity-linux-arm64' },
  { target: 'bun-darwin-x64', outfile: 'dist/verity-darwin-x64' },
  { target: 'bun-darwin-arm64', outfile: 'dist/verity-darwin-arm64' },
  { target: 'bun-windows-x64', outfile: 'dist/verity-windows-x64.exe' },
] as const;

const requestedTarget = process.argv[2];
const targetsToBuild = requestedTarget
  ? targets.filter((t) => t.target === requestedTarget || t.target === `bun-${requestedTarget}`)
  : targets;

if (targetsToBuild.length === 0) {
  console.error(`Unknown target: ${requestedTarget}`);
  process.exit(1);
}

const root = resolve(import.meta.dir, '..');
const instructionsMd = readFileSync(resolve(root, 'templates/instructions.md'), 'utf8');
const skillMd = readFileSync(resolve(root, 'templates/skills/use-verity/SKILL.md'), 'utf8');

mkdirSync(resolve(root, 'dist'), { recursive: true });

for (const { target, outfile } of targetsToBuild) {
  console.log(`Compiling ${target} -> ${outfile}...`);
  const result = await Bun.build({
    entrypoints: [resolve(root, 'src/cli/index.ts')],
    target: 'bun',
    compile: {
      target: target as any,
      outfile: resolve(root, outfile),
    },
    define: {
      VERITY_EMBEDDED_INSTRUCTIONS_MD: JSON.stringify(instructionsMd),
      VERITY_EMBEDDED_SKILL_MD: JSON.stringify(skillMd),
    },
  });

  if (!result.success) {
    console.error(`Failed to compile ${target}:`, result.logs);
    process.exit(1);
  }
}

console.log('Compilation completed successfully.');
