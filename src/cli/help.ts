export function printRootHelp(): void {
  console.log(`
Verity — Diff-First Verification Orchestrator & Cross-Engine Evidence Ledger

Usage:
  verity <command> [options]

Commands:
  plan        Pre-edit triage: invariants, clones, and blast-radius consumers.
  verify      Diff-first verification across septum, strata, openapi, checks, and junit.
  record      Attach live Spector UI evidence or a structured waiver to a run.
  dossier     Render a 60-second human review dossier (Markdown or JSON).
  init        Install agent skill, instructions, and MCP configuration.
  mcp         Start the Verity MCP server over stdio.
  hook        Run O(1) lifecycle guardrails (pre-edit, verify-gate).
  stats       Show Verity telemetry, hooks, runs, and connected MCP ecosystem stats.
  update      Update verity and/or compatible ecosystem engines (--check, --engines, --all).

Options:
  -h, --help      Show help
  -v, --version   Show version
`);
}

export function printCommandHelp(command: string): boolean {
  switch (command) {
    case 'plan':
      console.log(`
Usage:
  verity plan [--files <a,b>] [--query <text>] [--root <dir>] [--json]
`);
      return true;

    case 'verify':
      console.log(`
Usage:
  verity verify [--base <ref>] [--candidate <ref|working-tree|staged>] [--engines <list>] [--root <dir>] [--summary] [--json]

Exit codes:
  0  ALLOW (PASS)
  1  BLOCK (FAIL / unwaived blocking finding)
  2  BLOCK (UNKNOWN / engine error or incomplete verification)
`);
      return true;

    case 'record':
      console.log(`
Usage:
  verity record --run-id <uuid> [--spector-file <path> | --spector-json <json>]
                [--finding-id <id> --reason <text> --reviewer <name>] [--root <dir>] [--json]
`);
      return true;

    case 'dossier':
      console.log(`
Usage:
  verity dossier [--run-id <uuid>] [--root <dir>] [--json]
`);
      return true;

    case 'init':
      console.log(`
Usage:
  verity init [--agent antigravity,claude-code,codex,opencode] [-p, --path <dir>] [--force] [--json]
`);
      return true;

    case 'mcp':
    case 'serve':
      console.log(`
Usage:
  verity mcp
`);
      return true;

    case 'hook':
      console.log(`
Usage:
  verity hook <pre-edit|verify-gate> [--claude|--codex|--opencode|--git] [--staged] [--file <path>] [--root <dir>]
`);
      return true;

    case 'update':
      console.log(`
Usage:
  verity update [version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]
`);
      return true;

    case 'stats':
      console.log(`
Usage:
  verity stats [--root <dir>] [--days <N>] [--json]
`);
      return true;

    default:
      return false;
  }
}
