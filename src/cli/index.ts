#!/usr/bin/env bun
import packageMetadata from '../../package.json';
import { AdapterInputError, toAdapterErrorReport } from '../core/adapter-error';
import { closeInProcessBridges } from '../core/adapters/in-process-bridge';
import { closePooledMcpSessions } from '../core/adapters/mcp-stdio-client';
import type { AgentTarget } from '../core/init';
import {
  hasDisallowedFlags,
  hasEmptyStringFlags,
  parseArgs,
  parseStringFlag,
  parseStringList,
} from './arguments';
import { runDossierCommand } from './commands/dossier';
import { runHookCommand, type HookMode } from './commands/hook';
import { handleInitCliCommand, parseHarnessChoices } from './commands/init';
import { runMcpCommand } from './commands/mcp';
import { runPlanCommand } from './commands/plan';
import { runRecordCommand } from './commands/record';
import { runStatsCommand } from './commands/stats';
import { runUpdateCommand } from './commands/update';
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
      const badFlag = hasDisallowedFlags(flags, new Set(['agent', 'path', 'p', 'force', 'f', 'json', 'help', 'h']));
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2) {
        failInput('Unknown init options. Usage: verity init [--agent antigravity,claude-code,codex,opencode] [-p, --path <dir>] [--force] [--json]');
      }
      const emptyOpt = hasEmptyStringFlags(flags, ['agent', 'path', 'p']);
      if (emptyOpt) {
        failInput(`Flag --${emptyOpt} requires a non-empty value.`);
      }
      const cwd = positional[1] ?? parseStringFlag(flags.path);
      const rawAgent = parseStringFlag(flags.agent);
      const agents = rawAgent ? parseHarnessChoices(rawAgent) : undefined;
      await handleInitCliCommand({
        cwd,
        agents,
        force: Boolean(flags.force || flags.f),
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
      try {
        await runPlanCommand({
          rootDir: parseStringFlag(flags.root),
          files: parseStringList(flags.files),
          query: parseStringFlag(flags.query),
          json: Boolean(flags.json),
        });
      } finally {
        await closePooledMcpSessions();
        await closeInProcessBridges();
      }
      return;
    }

    case 'verify': {
      const stringOpts = ['base', 'candidate', 'engines', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'summary', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity verify [--base <ref>] [--candidate <ref|working-tree|staged>] [--engines <list>] [--root <dir>] [--summary] [--json]');
      }
      try {
        await runVerifyCommand({
          rootDir: parseStringFlag(flags.root),
          base: parseStringFlag(flags.base),
          candidate: parseStringFlag(flags.candidate),
          engines: parseStringList(flags.engines),
          json: Boolean(flags.json),
          summary: Boolean(flags.summary),
        });
      } finally {
        await closePooledMcpSessions();
        await closeInProcessBridges();
      }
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

    case 'update': {
      const stringOpts = ['root'];
      const badFlag = hasDisallowedFlags(
        flags,
        new Set([...stringOpts, 'check', 'engines', 'all', 'latest', 'json', 'help', 'h']),
      );
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2 || emptyOpt) {
        failInput('Usage: verity update [version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]');
      }
      await runUpdateCommand({
        version: positional[1],
        check: Boolean(flags.check),
        engines: Boolean(flags.engines),
        all: Boolean(flags.all),
        latest: Boolean(flags.latest),
        rootDir: parseStringFlag(flags.root),
        json: Boolean(flags.json),
      });
      return;
    }

    case 'stats': {
      const stringOpts = ['root', 'days'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2 || emptyOpt) {
        failInput('Usage: verity stats [--root <dir>] [--days <N>] [--json]');
      }
      const rawDays = parseStringFlag(flags.days);
      let days: number | undefined;
      if (rawDays !== undefined) {
        const parsedDays = Number(rawDays);
        if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
          failInput('Flag --days must be a positive number.');
        }
        days = parsedDays;
      }
      runStatsCommand({
        rootDir: positional[1] ?? parseStringFlag(flags.root),
        days,
        json: Boolean(flags.json),
      });
      return;
    }

    case 'hook': {
      const subcommand = positional[1];
      const stringOpts = ['root', 'file'];
      const badFlag = hasDisallowedFlags(
        flags,
        new Set([...stringOpts, 'claude', 'codex', 'opencode', 'git', 'staged', 'help', 'h']),
      );
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (!subcommand || badFlag || duplicateFlags.size > 0 || positional.length > 2 || emptyOpt) {
        failInput('Usage: verity hook <pre-edit|verify-gate> [--claude|--codex|--opencode|--git] [--staged] [--file <path>] [--root <dir>]');
      }
      const mode: HookMode = flags.claude
        ? 'claude'
        : flags.codex
          ? 'codex'
          : flags.opencode
            ? 'opencode'
            : flags.git
              ? 'git'
              : 'generic';
      const exitCode = await runHookCommand({
        subcommand,
        mode,
        rootDir: parseStringFlag(flags.root),
        file: parseStringFlag(flags.file),
        staged: Boolean(flags.staged),
      });
      if (exitCode !== 0) process.exit(exitCode);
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
