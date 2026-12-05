#!/usr/bin/env bun
import packageMetadata from '../../package.json';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';
import type { AgentTarget } from '../core/init';
import {
  hasDisallowedFlags,
  hasEmptyStringFlags,
  parseArgs,
  parseStringFlag,
  parseStringList,
} from './arguments';
import { runDossierCommand } from './commands/dossier';
import { handleInitCliCommand } from './commands/init';
import { runMcpCommand } from './commands/mcp';
import { runPlanCommand } from './commands/plan';
import { runRecordCommand } from './commands/record';
import { runVerifyCommand } from './commands/verify';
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
        failInput('Unknown init options. Usage: verity init [--agent agents|claude-code|codex|opencode|antigravity] [-p, --path <dir>] [--json]');
      }
      const emptyOpt = hasEmptyStringFlags(flags, ['agent', 'path', 'p']);
      if (emptyOpt) {
        failInput(`Flag --${emptyOpt} requires a non-empty value.`);
      }
      const cwd = positional[1] ?? parseStringFlag(flags.path);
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

    case 'plan': {
      const stringOpts = ['files', 'query', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity plan [--files <a,b>] [--query <text>] [--root <dir>] [--json]');
      }
      await runPlanCommand({
        rootDir: parseStringFlag(flags.root),
        files: parseStringList(flags.files),
        query: parseStringFlag(flags.query),
        json: Boolean(flags.json),
      });
      return;
    }

    case 'verify': {
      const stringOpts = ['base', 'candidate', 'engines', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity verify [--base <ref>] [--candidate <ref|working-tree>] [--engines <list>] [--root <dir>] [--json]');
      }
      await runVerifyCommand({
        rootDir: parseStringFlag(flags.root),
        base: parseStringFlag(flags.base),
        candidate: parseStringFlag(flags.candidate),
        engines: parseStringList(flags.engines),
        json: Boolean(flags.json),
      });
      return;
    }

    case 'record': {
      const stringOpts = ['run-id', 'runId', 'spector-file', 'spectorFile', 'spector-json', 'spectorJson', 'finding-id', 'findingId', 'reason', 'reviewer', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      const runId = parseStringFlag(flags.runId);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt || !runId) {
        failInput('Usage: verity record --run-id <uuid> [--spector-file <path> | --spector-json <json>] [--finding-id <id> --reason <text> --reviewer <name>] [--root <dir>] [--json]');
      }
      await runRecordCommand({
        rootDir: parseStringFlag(flags.root),
        runId,
        spectorFile: parseStringFlag(flags.spectorFile),
        spectorJson: parseStringFlag(flags.spectorJson),
        waiverFindingId: parseStringFlag(flags.findingId),
        waiverReason: parseStringFlag(flags.reason),
        waiverReviewer: parseStringFlag(flags.reviewer),
        json: Boolean(flags.json),
      });
      return;
    }

    case 'dossier': {
      const stringOpts = ['run-id', 'runId', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity dossier [--run-id <uuid>] [--root <dir>] [--json]');
      }
      await runDossierCommand({
        rootDir: parseStringFlag(flags.root),
        runId: parseStringFlag(flags.runId),
        json: Boolean(flags.json),
      });
      return;
    }

    default: {
      console.error(JSON.stringify(toAdapterErrorReport(new AdapterInputError(`Error: Unknown command '${command}'.`))));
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
