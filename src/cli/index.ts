#!/usr/bin/env bun
import { runMcpCommand } from './commands/mcp';
import { handleInitCliCommand } from './commands/init';
import type { AgentTarget } from '../core/init';
import { runContractCheckCommand } from './commands/contract';
import { runVerifyCommand, runVerifyAllCommand } from './commands/verify';
import { runDiscoveryCommand } from './commands/discovery';
import { runGateCommand } from './commands/gate';
import { runSourceInspectCommand } from './commands/source';
import packageMetadata from '../../package.json';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';
import {
  hasDisallowedFlags,
  parseArgs,
  parsePositiveIntFlag,
  parseStringFlag,
  parseStringList,
} from './arguments';
import { printCommandHelp, printRootHelp } from './help';

function failInput(message: string): never {
  console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError(message))));
  process.exit(1);
}

async function main(): Promise<void> {
  const { flags, duplicateFlags, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (flags.version) {
    console.log(`verity v${packageMetadata.version}`);
    return;
  }

  if (flags.help || !command || command === 'help') {
    const helpTarget = command === 'help' ? positional[1] : command;
    if (helpTarget && printCommandHelp(helpTarget)) {
      return;
    }
    printRootHelp();
    return;
  }

  switch (command) {
    case 'init': {
      const badFlag = hasDisallowedFlags(flags, new Set(['agent', 'path', 'p', 'json', 'help', 'h']));
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2) {
        throw new AdapterInputError('Unknown init options. Usage: verity init [--agent agents|claude-code|codex|opencode|antigravity] [-p, --path <dir>] [--json]');
      }
      if ('agent' in flags && !parseStringFlag(flags.agent)) {
        throw new AdapterInputError('Unknown init options. Flag --agent requires a non-empty target.');
      }
      const cwd = positional[1] ?? parseStringFlag(flags.path);
      if (('path' in flags || 'p' in flags) && !parseStringFlag(flags.path)) {
        throw new AdapterInputError('Unknown init options. Flag --path requires a non-empty directory.');
      }
      await handleInitCliCommand({
        cwd,
        agent: parseStringFlag(flags.agent) as AgentTarget | undefined,
        json: Boolean(flags.json),
      });
      return;
    }

    case 'mcp':
    case 'serve': {
      const badFlag = hasDisallowedFlags(flags, new Set(['help', 'h']));
      if (badFlag || positional.length > 1) {
        failInput('Usage: verity mcp');
      }
      await runMcpCommand();
      return;
    }

    case 'contract': {
      const badFlag = hasDisallowedFlags(flags, new Set(['json', 'help', 'h']));
      const subcommand = positional[1];
      const filePath = positional[2];
      if (badFlag || subcommand !== 'check' || !filePath || positional.length > 3) {
        failInput('Usage: verity contract check <feature-file.md> [--json]');
      }
      await runContractCheckCommand(filePath, { json: Boolean(flags.json) });
      return;
    }

    case 'verify': {
      const badFlag = hasDisallowedFlags(flags, new Set(['json', 'all', 'help', 'h']));
      const filePath = positional[1];
      const verifyAll = flags.all === true;
      if (badFlag || positional.length > 2 || (verifyAll && filePath) || (!verifyAll && !filePath)) {
        failInput('Usage: verity verify <feature-file.md> [--json] | verity verify --all [--json]');
      }
      if (verifyAll) {
        await runVerifyAllCommand(process.cwd());
      } else {
        await runVerifyCommand(filePath!);
      }
      return;
    }

    case 'source': {
      const badFlag = hasDisallowedFlags(flags, new Set(['json', 'help', 'h']));
      const subcommand = positional[1];
      const filePath = positional[2];
      if (badFlag || subcommand !== 'inspect' || !filePath || positional.length > 3) {
        failInput('Usage: verity source inspect <source-file> [--json]');
      }
      await runSourceInspectCommand(filePath);
      return;
    }

    case 'discover': {
      const badFlag = hasDisallowedFlags(
        flags,
        new Set(['json', 'summary', 'path', 'p', 'ignore', 'max-files', 'maxFiles', 'gitignore', 'no-gitignore', 'noGitignore', 'help', 'h']),
      );
      if (badFlag || positional.length > 2) {
        failInput('Usage: verity discover [root] [-p, --path <dir>] [--ignore <patterns>] [--max-files <n>] [--no-gitignore] [--summary] [--json]');
      }
      if (('path' in flags || 'p' in flags) && !parseStringFlag(flags.path)) {
        failInput('Flag --path requires a non-empty directory.');
      }
      const rootDir = positional[1] ?? parseStringFlag(flags.path) ?? process.cwd();
      const ignorePatterns = parseStringList(flags.ignore);
      const maxFiles = parsePositiveIntFlag(flags['max-files'] ?? flags.maxFiles, 'max-files');
      const respectGitignore = flags.gitignore === false || flags['no-gitignore'] === true ? false : undefined;
      await runDiscoveryCommand(rootDir, {
        ...(ignorePatterns ? { ignore_patterns: ignorePatterns } : {}),
        ...(maxFiles !== undefined ? { max_files: maxFiles } : {}),
        ...(respectGitignore !== undefined ? { respect_gitignore: respectGitignore } : {}),
        ...(flags.summary === true ? { summary: true } : {}),
      });
      return;
    }

    case 'gate': {
      const badFlag = hasDisallowedFlags(flags, new Set(['json', 'help', 'h']));
      const subcommand = positional[1];
      const filePath = positional[2];
      if (badFlag || subcommand !== 'evaluate' || !filePath || positional.length > 3) {
        failInput('Usage: verity gate evaluate <feature-file.md> [--json]');
      }
      await runGateCommand(filePath);
      return;
    }

    default: {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError(`Error: Perintah '${command}' tidak dikenali.`))));
      printRootHelp();
      process.exit(1);
    }
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(JSON.stringify(toAdapterErrorReport(err)));
    process.exit(1);
  });
}
