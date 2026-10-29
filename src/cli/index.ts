#!/usr/bin/env bun
import { runMcpCommand } from './commands/mcp';
import { runInitCommand } from './commands/init';
import { runContractCheckCommand } from './commands/contract';
import { runVerifyCommand } from './commands/verify';
import { runSourceInspectCommand } from './commands/source';
import packageMetadata from '../../package.json';

const args = process.argv.slice(2);
const command = args[0];

function printHelp() {
  console.log(`
Verity — Cross-Language Verification Engine

Usage:
  verity init [--yes, -y] [--skills]
    Create a feature contract template and agent instructions.
    --skills installs the feature-contract skill; --yes includes it.

  verity contract check <feature-file.md> [--json]
    Check contract structure and verification relationships without executing tests.

  verity verify <feature-file.md>
    Execute the configured runner and record fresh JUnit evidence.

  verity source inspect <source-file>
    Inspect available Tree-sitter symbols, relations, and support limits.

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
    const unsupported = args.slice(1).filter((arg) => !['--yes', '-y', '--skills'].includes(arg));
    if (unsupported.length > 0) {
      console.error(`Unknown init options: ${unsupported.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    const result = await runInitCommand({
      yes: args.includes('--yes') || args.includes('-y'),
      skills: args.includes('--skills'),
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
    if (subcommand !== 'check' || !filePath) {
      console.error('Usage: verity contract check <feature-file.md> [--json]');
      process.exitCode = 1;
      return;
    }
    runContractCheckCommand(filePath, { json: args.includes('--json') });
    return;
  }

  if (command === 'verify') {
    const filePath = args[1];
    if (!filePath) {
      console.error('Usage: verity verify <feature-file.md>');
      process.exitCode = 1;
      return;
    }
    await runVerifyCommand(filePath);
    return;
  }

  if (command === 'source') {
    const subcommand = args[1];
    const filePath = args[2];
    if (subcommand !== 'inspect' || !filePath) {
      console.error('Usage: verity source inspect <source-file>');
      process.exitCode = 1;
      return;
    }
    await runSourceInspectCommand(filePath);
    return;
  }

  console.error(`Error: Perintah '${command}' tidak dikenali.`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Error:', err);
  process.exit(1);
});
