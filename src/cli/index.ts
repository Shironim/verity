#!/usr/bin/env bun
import packageMetadata from '../../package.json';
import { AdapterInputError, toAdapterErrorReport } from '../core/foundation/adapter-error';
import { closeInProcessBridges } from '../core/adapters/in-process-bridge';
import { closePooledMcpSessions } from '../core/adapters/mcp-stdio-client';
import {
  hasDisallowedFlags,
  hasEmptyStringFlags,
  parseArgs,
  parseStringFlag,
  parseStringList,
} from './arguments';
import { runDoctorCommand } from './commands/doctor';
import { runDossierCommand } from './commands/dossier';
import { runHookCommand, type HookMode } from './commands/hook';
import { SUPPORTED_INIT_PROFILES, type InitProfile } from '../core/init';
import { handleInitCliCommand, parseHarnessChoices } from './commands/init';
import { runMcpCommand } from './commands/mcp';
import { runPlanCommand } from './commands/plan';
import { runRecordCommand } from './commands/record';
import { runStatsCommand } from './commands/stats';
import { runUpdateCommand } from './commands/update';
import { runVerifyReceiptCommand } from './commands/verify-receipt';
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
      const badFlag = hasDisallowedFlags(flags, new Set(['agent', 'harness', 'profile', 'path', 'p', 'root', 'yes', 'y', 'json', 'help', 'h']));
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2) {
        failInput(`Unknown init options. Usage: verity init [--agent|--harness antigravity,claude-code,codex,opencode] [--profile ${SUPPORTED_INIT_PROFILES.join('|')}] [-p, --path <dir>] [-y, --yes] [--json]`);
      }
      const emptyOpt = hasEmptyStringFlags(flags, ['agent', 'harness', 'profile', 'path', 'p', 'root']);
      if (emptyOpt) {
        failInput(`Flag --${emptyOpt} requires a non-empty value.`);
      }
      const cwd = positional[1] ?? parseStringFlag(flags.path ?? flags.root);
      const rawAgent = parseStringFlag(flags.agent ?? flags.harness);
      const agents = rawAgent ? parseHarnessChoices(rawAgent) : undefined;
      const rawProfile = parseStringFlag(flags.profile);
      if (rawProfile !== undefined && !(SUPPORTED_INIT_PROFILES as readonly string[]).includes(rawProfile)) {
        failInput(`Flag --profile must be one of: ${SUPPORTED_INIT_PROFILES.join(', ')}.`);
      }
      await handleInitCliCommand({
        cwd,
        agents,
        profile: rawProfile as InitProfile | undefined,
        yes: Boolean(flags.yes || flags.y),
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
      const stringOpts = ['base', 'candidate', 'engines', 'tier', 'root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'onlyFailed', 'carryForwardPassed', 'json', 'summary', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity verify [--base <ref>] [--candidate <ref|working-tree|staged>] [--engines <list>] [--only-failed] [--carry-forward-passed] [--tier <fast|full>] [--root <dir>] [--summary] [--json]');
      }
      const rawTier = parseStringFlag(flags.tier);
      if (rawTier !== undefined && rawTier !== 'fast' && rawTier !== 'full') {
        failInput("Flag --tier must be 'fast' or 'full'.");
      }
      try {
        await runVerifyCommand({
          rootDir: parseStringFlag(flags.root),
          base: parseStringFlag(flags.base),
          candidate: parseStringFlag(flags.candidate),
          engines: parseStringList(flags.engines),
          onlyFailed: Boolean(flags.onlyFailed),
          carryForwardPassed: Boolean(flags.carryForwardPassed),
          tier: rawTier,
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
      const stringOpts = ['run-id', 'runId', 'root', 'format'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      const rawFormat = parseStringFlag(flags.format);
      if (rawFormat !== undefined && rawFormat !== 'markdown' && rawFormat !== 'pr-markdown' && rawFormat !== 'json') {
        failInput(`Unsupported dossier format '${rawFormat}'. Choose: markdown, pr-markdown, json.`);
      }
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity dossier [--run-id <uuid>] [--root <dir>] [--format <markdown|pr-markdown|json>] [--json]');
      }
      await runDossierCommand({
        rootDir: parseStringFlag(flags.root),
        runId: parseStringFlag(flags.runId),
        json: Boolean(flags.json),
        format: rawFormat as 'markdown' | 'pr-markdown' | 'json' | undefined,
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

    case 'doctor': {
      const stringOpts = ['root'];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'strict', 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 2 || emptyOpt) {
        failInput('Usage: verity doctor [--root <dir>] [--strict] [--json]');
      }
      await runDoctorCommand({
        rootDir: positional[1] ?? parseStringFlag(flags.root),
        strict: Boolean(flags.strict),
        json: Boolean(flags.json),
      });
      return;
    }

    case 'verify-receipt': {
      const stringOpts = [
        'run-id',
        'runId',
        'run-file',
        'runFile',
        'base',
        'candidate',
        'root',
        'max-age-minutes',
        'maxAgeMinutes',
        'expect-base-sha',
        'expectBaseSha',
        'expect-agent',
        'expectAgent',
      ];
      const badFlag = hasDisallowedFlags(flags, new Set([...stringOpts, 'fail-on-waived', 'failOnWaived', 'json', 'help', 'h']));
      const emptyOpt = hasEmptyStringFlags(flags, stringOpts);
      if (badFlag || duplicateFlags.size > 0 || positional.length > 1 || emptyOpt) {
        failInput('Usage: verity verify-receipt [--run-id <uuid> | --run-file <path>] [--base <ref>] [--candidate <ref>] [--fail-on-waived] [--max-age-minutes <N>] [--expect-base-sha <sha>] [--expect-agent <id>] [--root <dir>] [--json]');
      }
      const rawMaxAge = parseStringFlag(flags.maxAgeMinutes ?? flags['max-age-minutes']);
      let maxAgeMinutes: number | undefined;
      if (rawMaxAge !== undefined) {
        const parsedAge = Number(rawMaxAge);
        if (!Number.isFinite(parsedAge) || parsedAge <= 0) {
          failInput('Flag --max-age-minutes must be a positive number.');
        }
        maxAgeMinutes = parsedAge;
      }
      await runVerifyReceiptCommand({
        rootDir: parseStringFlag(flags.root),
        runId: parseStringFlag(flags.runId),
        runFile: parseStringFlag(flags.runFile),
        base: parseStringFlag(flags.base),
        candidate: parseStringFlag(flags.candidate),
        failOnWaived: Boolean(flags.failOnWaived || flags['fail-on-waived']),
        maxAgeMinutes,
        expectBaseSha: parseStringFlag(flags.expectBaseSha ?? flags['expect-base-sha']),
        expectAgent: parseStringFlag(flags.expectAgent ?? flags['expect-agent']),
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
