import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dir, '..');
const disposableRoot = mkdtempSync(join(tmpdir(), 'verity-package-smoke-'));
const commandEnv = { ...process.env, NPM_CONFIG_CACHE: join(disposableRoot, 'npm-cache') };
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { name: string; version: string };

function run(command: string, args: string[], cwd: string): string {
  try {
    return execFileSync(command, args, { cwd, env: commandEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const result = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? 'unknown'}):\n${String(result.stderr ?? '')}\n${String(result.stdout ?? '')}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

try {
  const distEntry = join(repositoryRoot, 'dist/index.js');
  const declarationEntry = join(repositoryRoot, 'dist/types/index.d.ts');
  assert(existsSync(distEntry), 'Run `bun run build` first: dist/index.js is missing.');
  assert(existsSync(declarationEntry), 'Run `bun run build` first: dist/types/index.d.ts is missing.');

  const packDir = join(disposableRoot, 'pack');
  const consumerRoot = join(disposableRoot, 'consumer');
  const projectDir = join(consumerRoot, 'project');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(join(projectDir, 'src'), { recursive: true });

  const packOutput = run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir, '--json'], repositoryRoot);
  const [packResult] = JSON.parse(packOutput) as Array<{ filename: string; files: Array<{ path: string }> }>;
  assert(packResult?.filename, 'npm pack did not report a tarball.');
  const packedPaths = new Set(packResult.files.map((file) => file.path));
  for (const required of [
    'dist/index.js',
    'dist/verity.js',
    'dist/types/index.d.ts',
    'templates/skills/use-verity/SKILL.md',
  ]) {
    assert(packedPaths.has(required), `Package is missing ${required}.`);
  }
  assert(![...packedPaths].some((path) => path.startsWith('src/') || path.startsWith('tests/')), 'Package unexpectedly contains source or test files.');

  const tarball = join(packDir, packResult.filename);
  writeFileSync(join(consumerRoot, 'package.json'), JSON.stringify({ name: 'verity-package-consumer', private: true, type: 'module' }, null, 2));
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], consumerRoot);

  // Initialize disposable git repo in projectDir
  run('git', ['init'], projectDir);
  run('git', ['config', 'user.email', 'smoke@example.com'], projectDir);
  run('git', ['config', 'user.name', 'Smoke Test'], projectDir);
  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify({ name: 'smoke-project', private: true, scripts: { typecheck: 'bun --version' } }, null, 2),
  );
  writeFileSync(join(projectDir, 'bun.lock'), '');
  writeFileSync(join(projectDir, 'src/app.ts'), 'export const version = 1;\n');
  run('git', ['add', '.'], projectDir);
  run('git', ['commit', '-m', 'init'], projectDir);
  writeFileSync(join(projectDir, 'src/app.ts'), 'export const version = 2;\n');

  const binary = join(consumerRoot, 'node_modules/.bin/verity');
  const versionOutput = run(binary, ['--version'], projectDir).trim();
  assert(versionOutput === `verity v${packageJson.version}`, `Unexpected version: ${versionOutput}`);

  const initOut = run(binary, ['init', '--agent', 'antigravity', '--json'], projectDir);
  assert(existsSync(join(projectDir, '.verity/invariants.yml')), 'Starter invariants.yml was not created.');
  assert(existsSync(join(projectDir, '.verity/config.json')), 'Starter config.json was not created.');
  assert(existsSync(join(projectDir, '.agents/skills/use-verity/SKILL.md')), 'use-verity skill was not installed.');
  assert(initOut.includes('mcp_config.json'), 'MCP config was not configured by verity init.');
  assert(!existsSync(join(projectDir, 'AGENTS.md')), 'AGENTS.md should not be created.');

  const verifyOut = JSON.parse(run(binary, ['verify', '--base', 'HEAD', '--json'], projectDir)) as {
    run_id: string;
    gate: { gate: string };
    changed_files: Array<{ path: string }>;
  };
  assert(verifyOut.gate.gate === 'ALLOW', `Expected ALLOW gate, got ${verifyOut.gate.gate}`);
  assert(verifyOut.changed_files.some((c) => c.path === 'src/app.ts'), 'Expected src/app.ts in changed_files.');

  const dossierMd = run(binary, ['dossier', '--run-id', verifyOut.run_id], projectDir);
  assert(dossierMd.includes('# Verity Verification Dossier') && dossierMd.includes(verifyOut.run_id), 'Dossier markdown missing expected header or run_id.');

  const importSource = `import { runDiffVerification, collectGitDiff, type VerityRunRecord } from ${JSON.stringify(packageJson.name)};\nconst fn: typeof runDiffVerification = runDiffVerification;\nvoid fn;\nvoid collectGitDiff;\nexport type Check = VerityRunRecord;\n`;
  writeFileSync(join(consumerRoot, 'type-smoke.ts'), importSource);
  run(join(repositoryRoot, 'node_modules/.bin/tsc'), ['--noEmit', '--target', 'ESNext', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', 'type-smoke.ts'], consumerRoot);

  const clientScript = `
import { Client } from ${JSON.stringify(join(consumerRoot, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'))};
import { StdioClientTransport } from ${JSON.stringify(join(consumerRoot, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'))};
const client = new Client({ name: 'verity-package-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({ command: ${JSON.stringify(binary)}, args: ['mcp'], cwd: ${JSON.stringify(projectDir)}, stderr: 'pipe' });
try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(['verity_dossier', 'verity_plan', 'verity_record_evidence', 'verity_verify'])) {
    throw new Error('Unexpected MCP tools: ' + names.join(','));
  }
  const verifyRes = await client.callTool({ name: 'verity_verify', arguments: { workspace_path: ${JSON.stringify(projectDir)}, base: 'HEAD' } });
  if (verifyRes.isError) throw new Error('verity_verify MCP call failed: ' + verifyRes.content[0].text);
  const run = JSON.parse(verifyRes.content[0].text);
  const dossierRes = await client.callTool({ name: 'verity_dossier', arguments: { workspace_path: ${JSON.stringify(projectDir)}, run_id: run.run_id, format: 'markdown' } });
  if (dossierRes.isError || !dossierRes.content[0].text.includes(run.run_id)) throw new Error('verity_dossier MCP call failed');
  console.log('packaged MCP scenario passed');
} finally {
  await client.close();
}
`;
  writeFileSync(join(consumerRoot, 'mcp-smoke.ts'), clientScript);
  const mcpOut = run('bun', ['run', 'mcp-smoke.ts'], consumerRoot);
  assert(mcpOut.includes('packaged MCP scenario passed'), 'MCP smoke script failed.');

  console.log('Package smoke passed.');
} finally {
  rmSync(disposableRoot, { recursive: true, force: true });
}
