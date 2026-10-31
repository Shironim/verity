#!/usr/bin/env bun
import { runMcpCommand } from './commands/mcp';
import { runInitCommand } from './commands/init';
import type { AgentTarget } from '../core/init';
import { runContractCheckCommand } from './commands/contract';
import { runVerifyCommand } from './commands/verify';
import { runDiscoveryCommand } from './commands/discovery';
import { runGateCommand } from './commands/gate';
import { runSourceInspectCommand } from './commands/source';
import packageMetadata from '../../package.json';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';

const args = process.argv.slice(2);
const command = args[0];

function printHelp() {
  console.log(`
Verity — Cross-Language Verification Engine

Usage:
  verity init [--agent agents|claude-code|codex|opencode|antigravity]
    Create feature/domain templates, agent instructions, and the feature-contract skill.
    Default: agents. Existing files are preserved; no runner or client config is written.

  verity contract check <feature-file.md> [--json]
    Check contract structure and verification relationships without executing tests.

  verity verify <feature-file.md>
    Execute configured command checks and business tests; record fresh evidence.

  verity source inspect <source-file>
    Inspect available Tree-sitter symbols, relations, and support limits.

  verity discover [root]
    Inventory project context and tests together without executing project commands.

  verity gate evaluate <feature-file.md>
    Evaluate current contract obligations against fresh persisted evidence.

  verity mcp
    Start the MCP server over stdio.

Options:
  --help, -h       Show this help
  --version, -v    Show the package version
`);
}

async function main() {
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    printHelp();
    return;
  }

  if (command === '--version' || command === '-v') {
    console.log(`verity v${packageMetadata.version}`);
    return;
  }

  if (command === 'init') {
    if (args.length !== 1 && !(args.length === 3 && args[1] === '--agent' && args[2])) {
      throw new AdapterInputError('Unknown init options. Usage: verity init [--agent agents|claude-code|codex|opencode|antigravity]');
    }
    const result = await runInitCommand({
      agent: args[2] as AgentTarget | undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'mcp') {
    await runMcpCommand();
    return;
  }

  if (command === 'contract') {
    const subcommand = args[1];
    const filePath = args[2];
    const extraArgs = args.slice(3).filter((arg) => arg !== '--json');
    if (subcommand !== 'check' || !filePath || extraArgs.length > 0 || args.slice(3).filter((arg) => arg === '--json').length > 1) {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError('Usage: verity contract check <feature-file.md> [--json]'))));
      process.exitCode = 1;
      return;
    }
    runContractCheckCommand(filePath, { json: args.includes('--json') });
    return;
  }

  if (command === 'verify') {
    const filePath = args[1];
    if (!filePath || args.length > 2) {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError('Usage: verity verify <feature-file.md>'))));
      process.exitCode = 1;
      return;
    }
    await runVerifyCommand(filePath);
    return;
  }

  if (command === 'source') {
    const subcommand = args[1];
    const filePath = args[2];
    if (subcommand !== 'inspect' || !filePath || args.length > 3) {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError('Usage: verity source inspect <source-file>'))));
      process.exitCode = 1;
      return;
    }
    await runSourceInspectCommand(filePath);
    return;
  }

  if (command === 'discover') {
    const rootDir = args[1] || process.cwd();
    if (args.length > 2 || rootDir.startsWith('-')) {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError('Usage: verity discover [root]'))));
      process.exitCode = 1;
      return;
    }
    await runDiscoveryCommand(rootDir);
    return;
  }

  if (command === 'gate') {
    const subcommand = args[1];
    const filePath = args[2];
    if (subcommand !== 'evaluate' || !filePath || args.length > 3) {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError('Usage: verity gate evaluate <feature-file.md>'))));
      process.exitCode = 1;
      return;
    }
    await runGateCommand(filePath);
    return;
  }

  console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError(`Error: Perintah '${command}' tidak dikenali.`))));
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify(toAdapterErrorReport(err)));
  process.exit(1);
});
