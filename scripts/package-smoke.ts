import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dir, '..');
const disposableRoot = mkdtempSync(join(tmpdir(), 'verity-package-smoke-'));
const commandEnv = { ...process.env, NPM_CONFIG_CACHE: join(disposableRoot, 'npm-cache') };
const fixtureRoot = join(repositoryRoot, 'tests/fixtures/verification-project');
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { name: string; version: string };

function run(command: string, args: string[], cwd: string): string {
  try {
    return execFileSync(command, args, { cwd, env: commandEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const result = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? 'unknown'}):\n${String(result.stderr ?? '')}\n${String(result.stdout ?? '')}`);
  }
}

function runWithExit(command: string, args: string[], cwd: string, expectedExit: number): string {
  const result = spawnSync(command, args, { cwd, env: commandEnv, encoding: 'utf8' });
  if (result.status !== expectedExit) {
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}; expected ${expectedExit}.\n${result.stderr}\n${result.stdout}`);
  }
  return result.stdout;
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
  const fixtureProject = join(consumerRoot, 'project');
  run('mkdir', ['-p', packDir, fixtureProject], disposableRoot);
  const packOutput = run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir, '--json'], repositoryRoot);
  const [packResult] = JSON.parse(packOutput) as Array<{ filename: string; files: Array<{ path: string }> }>;
  assert(packResult?.filename, 'npm pack did not report a tarball.');
  const packedPaths = new Set(packResult.files.map((file) => file.path));
  for (const required of ['dist/index.js', 'dist/verity.js', 'dist/types/index.d.ts', 'templates/instructions.md', 'templates/contracts/feature-template.md', 'templates/skills/feature-contract/SKILL.md', 'templates/skills/feature-contract/assets/domain-template.md']) {
    assert(packedPaths.has(required), `Package is missing ${required}.`);
  }
  assert(![...packedPaths].some((path) => path.startsWith('src/') || path.startsWith('tests/')), 'Package unexpectedly contains source checkout or test files.');
  const tarball = join(packDir, packResult.filename);

  run('cp', ['-R', `${fixtureRoot}/.`, fixtureProject], disposableRoot);
  const fixtureTestsPath = join(fixtureProject, 'tests/search.test.ts');
  writeFileSync(fixtureTestsPath, readFileSync(fixtureTestsPath, 'utf8').replace("from '../src/search'", "from '../src/search.js'"));
  run('cp', [join(repositoryRoot, 'tests/fixtures/parser/python/catalog.py'), join(fixtureProject, 'src/catalog.py')], disposableRoot);
  writeFileSync(join(consumerRoot, 'package.json'), JSON.stringify({ name: 'verity-package-consumer', private: true, type: 'module' }, null, 2));
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], consumerRoot);

  const binary = join(consumerRoot, 'node_modules/.bin/verity');
  const installedManifestPath = join(consumerRoot, 'node_modules', packageJson.name, 'package.json');
  const installedManifest = JSON.parse(readFileSync(installedManifestPath, 'utf8')) as { types?: string; main?: string };
  assert(installedManifest.types === 'dist/types/index.d.ts', 'Installed package does not point to shipped declaration files.');
  assert(existsSync(join(consumerRoot, 'node_modules/web-tree-sitter/tree-sitter.wasm')), 'web-tree-sitter runtime WASM asset is missing after install.');
  assert(existsSync(join(consumerRoot, 'node_modules/tree-sitter-wasms/out/tree-sitter-typescript.wasm')), 'TypeScript grammar WASM asset is missing after install.');
  assert(existsSync(join(consumerRoot, 'node_modules/tree-sitter-wasms/out/tree-sitter-python.wasm')), 'Python grammar WASM asset is missing after install.');

  const versionOutput = run(binary, ['--version'], fixtureProject).trim();
  assert(versionOutput === `verity v${packageJson.version}`, `Installed CLI reported unexpected version: ${versionOutput}`);
  const originalContract = readFileSync(join(fixtureProject, '.verity/contracts/catalog-search.md'), 'utf8');
  run(binary, ['init'], fixtureProject);
  assert(existsSync(join(fixtureProject, '.verity/contracts/feature-template.md')), 'Packaged contract template was not installed.');
  assert(existsSync(join(fixtureProject, '.agents/skills/feature-contract/SKILL.md')), 'Packaged skill was not installed.');
  assert(readFileSync(join(fixtureProject, '.agents/skills/feature-contract/SKILL.md'), 'utf8').includes('discover.review_context'), 'Packaged skill omitted the test assessment handoff workflow.');
  const skillText = readFileSync(join(fixtureProject, '.agents/skills/feature-contract/SKILL.md'), 'utf8');
  const domainLink = skillText.match(/\[domain template\]\(([^)]+)\)/)?.[1];
  assert(domainLink, 'Installed skill has no domain template reference.');
  const domainAsset = resolve(fixtureProject, '.agents/skills/feature-contract', domainLink);
  assert(readFileSync(domainAsset, 'utf8') === readFileSync(join(fixtureProject, '.verity/domains/domain-template.md'), 'utf8'), 'Installed skill domain template is missing or differs from the workspace template.');
  assert(readFileSync(join(fixtureProject, '.verity/contracts/catalog-search.md'), 'utf8') === originalContract, 'Initialization changed the existing feature contract.');
  run(binary, ['init', '--agent', 'claude-code'], fixtureProject);
  assert(readFileSync(join(fixtureProject, '.claude/skills/feature-contract/SKILL.md'), 'utf8') === skillText, 'Packaged Claude skill differs from the shared template.');
  assert(existsSync(join(fixtureProject, 'CLAUDE.md')), 'Packaged Claude instructions were not installed.');

  const testInventory = JSON.parse(run(binary, ['discover', fixtureProject], fixtureProject)) as { project: { status: string; packages: unknown[] }; tests: { packages: unknown[]; status: string; diagnostics: Array<{ code: string }> } };
  const projectDiscovery = testInventory.project;
  assert(projectDiscovery.status === 'complete' && projectDiscovery.packages.length > 0, 'Installed project discovery did not return the fixture package.');
  assert(testInventory.tests.packages.length > 0, 'Installed test discovery did not return the fixture package.');
  assert(!testInventory.tests.diagnostics.some((item) => item.code === 'UNRESOLVED_HELPER'), 'Installed discovery did not resolve runtime .js imports to TypeScript source.');
  const contractCheck = JSON.parse(run(binary, ['contract', 'check', '.verity/contracts/catalog-search.md', '--json'], fixtureProject)) as { completeness: { status: string }; verification_status: string };
  assert(contractCheck.completeness.status === 'COMPLETE' && contractCheck.verification_status === 'NOT_RUN', 'Contract check did not preserve the distinction between completeness and execution.');

  const sourceInspection = JSON.parse(run(binary, ['source', 'inspect', 'src/search.ts'], fixtureProject)) as { status: string; symbols?: Array<{ name: string }> };
  assert(sourceInspection.status === 'parsed' && sourceInspection.symbols?.some((symbol) => symbol.name === 'searchCatalog'), 'Installed source inspection failed to locate the packaged parser runtime and grammar WASM.');
  const pythonInspection = JSON.parse(run(binary, ['source', 'inspect', 'src/catalog.py'], fixtureProject)) as { status: string; symbols?: Array<{ qualified_name: string }>; relations?: Array<{ resolution: string; target_name: string }> };
  assert(pythonInspection.status === 'parsed' && pythonInspection.symbols?.some((symbol) => symbol.qualified_name === 'Catalog.lookup') && pythonInspection.relations?.some((relation) => relation.target_name === '_normalize' && relation.resolution === 'resolved'), 'Installed source inspection did not execute the packaged Python grammar and extractor.');
  const execution = JSON.parse(run(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject)) as { status: string; evidence_persisted: boolean };
  assert(execution.status === 'PASS' && execution.evidence_persisted, 'Installed runner did not produce a passing persisted JUnit run.');
  const gate = JSON.parse(run(binary, ['gate', 'evaluate', '.verity/contracts/catalog-search.md'], fixtureProject)) as { gate: string; verification: string; scope: { invariant_ids: string[] } };
  assert(gate.gate === 'ALLOW' && gate.verification === 'PASS' && gate.scope.invariant_ids.includes('INV-SEARCH'), 'Installed gate did not evaluate the current fixture evidence.');

  const importSource = `import { analyzeSource, type SourceAnalysis } from ${JSON.stringify(packageJson.name)};\nconst result: Promise<SourceAnalysis> = analyzeSource('example.ts', 'export function packaged() {}');\nvoid result;\n`;
  writeFileSync(join(consumerRoot, 'type-smoke.ts'), importSource);
  run(join(repositoryRoot, 'node_modules/.bin/tsc'), ['--noEmit', '--target', 'ESNext', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', 'type-smoke.ts'], consumerRoot);
  const importOutput = run('bun', ['-e', `import { analyzeSource } from ${JSON.stringify(packageJson.name)}; const result = await analyzeSource('import.ts', 'export const packaged = 1'); if (result.status !== 'parsed' || !result.symbols.some((symbol) => symbol.name === 'packaged')) process.exit(1); console.log('library import parsed');`], consumerRoot);
  assert(importOutput.includes('library import parsed'), 'Installed library entry did not execute successfully.');
  const reviewOutput = run('bun', ['-e', `import { discoverWorkspaceTests } from ${JSON.stringify(packageJson.name)}; const r = await discoverWorkspaceTests(${JSON.stringify(fixtureProject)}); const f = r.review_context.features.find(f => f.business_context.feature_id === 'FIXTURE-CATALOG-SEARCH'); if (r.review_context.scope !== 'known_declared_invariants' || r.review_context.invariant_discovery !== 'NOT_EXHAUSTIVE' || f?.review_status !== 'UNREVIEWED' || !f.test_candidates.length) process.exit(1); console.log('packaged review context passed');`], consumerRoot);
  assert(reviewOutput.includes('packaged review context passed'), 'Installed library omitted business expectations or unreviewed test candidates.');

  const clientScript = `import { Client } from ${JSON.stringify(join(consumerRoot, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'))};\nimport { StdioClientTransport } from ${JSON.stringify(join(consumerRoot, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'))};\nconst client = new Client({ name: 'verity-package-smoke', version: '1.0.0' });\nconst transport = new StdioClientTransport({ command: ${JSON.stringify(binary)}, args: ['mcp'], cwd: ${JSON.stringify(fixtureProject)}, stderr: 'pipe' });\ntry { await client.connect(transport); const tools = await client.listTools(); if (tools.tools.length !== 7 || !tools.tools.some((tool) => tool.name === 'verity_discover') || !tools.tools.some((tool) => tool.name === 'verity_scaffold_contract') || tools.tools.some((tool) => ['verity_project_discover', 'verity_test_discover'].includes(tool.name))) throw new Error('Packaged MCP surface is not the expected product tools'); const inventoryResult = await client.callTool({ name: 'verity_discover', arguments: { rootDir: ${JSON.stringify(fixtureProject)} } }); if (inventoryResult.isError) throw new Error('Packaged discovery failed'); const inventory = JSON.parse(inventoryResult.content[0].text); if (!inventory.project.packages.length || !inventory.tests.packages.length) throw new Error('Packaged discovery omitted project/test context'); if (inventory.tests.diagnostics.some((item) => item.code === 'UNRESOLVED_HELPER')) throw new Error('Packaged MCP did not resolve runtime extension imports'); const runResult = await client.callTool({ name: 'verity_verify', arguments: { filePath: '.verity/contracts/catalog-search.md', rootDir: ${JSON.stringify(fixtureProject)} } }); const execution = JSON.parse(runResult.content[0].text); const gateResult = await client.callTool({ name: 'verity_gate_evaluate', arguments: { filePath: '.verity/contracts/catalog-search.md', rootDir: ${JSON.stringify(fixtureProject)} } }); const report = JSON.parse(gateResult.content[0].text); if (execution.status !== process.argv[2] || report.gate !== process.argv[3]) throw new Error('Unexpected packaged MCP result: ' + execution.status + '/' + report.gate); if (report.reason_codes.includes('REQUIRED_TEST_SKIPPED') && (report.reason_codes.includes('REQUIRED_TEST_NOT_FOUND') || report.obligations.find((item) => item.scope_case_id === 'CASE-TENANT')?.status !== 'PASS')) throw new Error('Packaged MCP changed passed mappings to missing'); console.log('packaged MCP scenario passed'); } finally { await client.close(); }`;
  writeFileSync(join(consumerRoot, 'mcp-smoke.ts'), clientScript);
  const mcpScenario = (status: string, gateStatus: string) => {
    const output = run('bun', ['run', 'mcp-smoke.ts', status, gateStatus], consumerRoot);
    assert(output.includes('packaged MCP scenario passed'), `Installed MCP process did not complete the ${status}/${gateStatus} scenario.`);
  };
  mcpScenario('PASS', 'ALLOW');

  const implementationPath = join(fixtureProject, 'src/search.ts');
  const implementation = readFileSync(implementationPath, 'utf8');
  writeFileSync(implementationPath, implementation.replace(
    "product.tenantId === tenantId && product.name.toLocaleLowerCase('en').includes(normalizedQuery)",
    'product.tenantId === tenantId && product.name.includes(query)',
  ));
  const cliFailure = JSON.parse(runWithExit(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject, 1)) as { status: string };
  const cliFailureGate = JSON.parse(runWithExit(binary, ['gate', 'evaluate', '.verity/contracts/catalog-search.md'], fixtureProject, 1)) as { gate: string; verification: string };
  assert(cliFailure.status === 'FAIL' && cliFailureGate.gate === 'BLOCK' && cliFailureGate.verification === 'FAIL', 'Packaged CLI did not preserve a proven required failure.');
  mcpScenario('FAIL', 'BLOCK');

  writeFileSync(implementationPath, implementation);
  const testsPath = join(fixtureProject, 'tests/search.test.ts');
  const testsSource = readFileSync(testsPath, 'utf8');
  writeFileSync(testsPath, testsSource.replace("test('returns matching products case-insensitively'", "test.skip('returns matching products case-insensitively'"));
  const cliUnknown = JSON.parse(runWithExit(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject, 2)) as { status: string };
  const cliUnknownGate = JSON.parse(runWithExit(binary, ['gate', 'evaluate', '.verity/contracts/catalog-search.md'], fixtureProject, 2)) as { gate: string; verification: string; reason_codes: string[]; obligations: Array<{ scope_case_id: string; status: string }> };
  assert(cliUnknown.status === 'UNKNOWN' && cliUnknownGate.gate === 'BLOCK' && cliUnknownGate.verification === 'UNKNOWN' && cliUnknownGate.reason_codes.includes('REQUIRED_TEST_SKIPPED'), 'Packaged CLI did not block an explicitly skipped required test.');
  assert(!cliUnknownGate.reason_codes.includes('REQUIRED_TEST_NOT_FOUND') && cliUnknownGate.obligations.find((item) => item.scope_case_id === 'CASE-TENANT')?.status === 'PASS', 'Packaged CLI changed passed mappings to missing after another required test was skipped.');
  mcpScenario('UNKNOWN', 'BLOCK');

  // Green business tests must not conceal a separate required compiler failure.
  writeFileSync(testsPath, testsSource);
  const unimportedPath = join(fixtureProject, 'src/unimported.ts');
  writeFileSync(unimportedPath, 'export const valid = 1;');
  const configPath = join(fixtureProject, '.verity/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.checks = [{ id: 'syntax', kind: 'syntax', required: true, inputs: ['src'], command: [process.execPath, 'build', 'src/unimported.ts', '--target=bun', '--outdir=build'], timeout_ms: 5000 }];
  writeFileSync(configPath, JSON.stringify(config));
  const withChecks = JSON.parse(run(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject));
  assert(withChecks.status === 'PASS' && withChecks.checks[0].status === 'PASS', 'Installed command checks did not pass for valid source.');
  mcpScenario('PASS', 'ALLOW');
  writeFileSync(unimportedPath, 'export const invalid = ;');
  const syntaxFailure = JSON.parse(runWithExit(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject, 1));
  const syntaxGate = JSON.parse(runWithExit(binary, ['gate', 'evaluate', '.verity/contracts/catalog-search.md'], fixtureProject, 1));
  assert(syntaxFailure.status === 'FAIL' && syntaxFailure.business_status === 'PASS' && syntaxGate.check_status === 'FAIL' && syntaxGate.gate === 'BLOCK', 'Installed gate let green business tests conceal a required syntax failure.');
  mcpScenario('FAIL', 'BLOCK');
  config.checks[0].command = ['/missing/verity-command-check'];
  writeFileSync(configPath, JSON.stringify(config));
  const checkUnknown = JSON.parse(runWithExit(binary, ['verify', '.verity/contracts/catalog-search.md'], fixtureProject, 2));
  assert(checkUnknown.status === 'UNKNOWN' && checkUnknown.business_status === 'PASS' && checkUnknown.checks[0].reason_codes.includes('CHECK_START_FAILED'), 'Installed check startup failure was not kept separate from business results.');
  mcpScenario('UNKNOWN', 'BLOCK');

  console.log(JSON.stringify({ status: 'PASS', version: packageJson.version, packaged_files: packResult.files.length, cli: versionOutput, source: sourceInspection.status, python_source: pythonInspection.status, passing_flow: `${execution.status}/${gate.gate}`, regression_flow: `${cliFailure.status}/${cliFailureGate.gate}`, skipped_flow: `${cliUnknown.status}/${cliUnknownGate.gate}`, syntax_flow: `${syntaxFailure.status}/${syntaxGate.gate}`, command_infrastructure_flow: checkUnknown.status, mcp: 'client handshake, verify, and gate passed for business and command-check flows' }, null, 2));
} finally {
  rmSync(disposableRoot, { recursive: true, force: true });
}
