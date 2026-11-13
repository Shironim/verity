export function printRootHelp(): void {
  console.log(`
Verity — Cross-Language Verification Engine

Usage:
  verity <command> [options]
  verity <command> --help        Show options for a specific command

Commands:
  verity init [--agent agents|claude-code|codex|opencode|antigravity] [-p, --path <dir>]
    Create feature/domain templates, agent instructions, skills, and MCP client config.
    Default: agents. Existing files are preserved.

  verity contract check <feature-file.md> [--json]
    Check contract structure and verification relationships without executing tests.

  verity verify <feature-file.md> [--json]
    Execute configured command checks and business tests; record fresh evidence.

  verity source inspect <source-file> [--json]
    Inspect available Tree-sitter symbols, relations, and support limits.

  verity discover [root] [-p, --path <dir>] [--ignore <patterns>] [--max-files <n>] [--no-gitignore] [--json]
    Inventory project context and tests together without executing project commands.

  verity gate evaluate <feature-file.md> [--json]
    Evaluate current contract obligations against fresh persisted evidence.

  verity mcp (or serve)
    Start the MCP server over stdio.

Global Options:
  -h, --help                     Show this help
  -v, --version                  Show the package version
`);
}

export function printCommandHelp(command: string): boolean {
  switch (command) {
    case 'init':
      console.log(`
Usage: verity init [target-dir] [options]

Create feature/domain templates, agent instructions, and the feature-contract skill.
Existing files are preserved; no runner or client config is written.

Options:
  --agent <target>               agents | claude-code | codex | opencode | antigravity (default: agents)
  -p, --path <dir>               Target workspace directory (default: .)
  --json                         Output raw JSON report
  -h, --help                     Show this help
`);
      return true;

    case 'contract':
      console.log(`
Usage: verity contract check <feature-file.md> [options]

Check contract structure and verification relationships without executing tests.

Options:
  --json                         Output raw JSON report
  -h, --help                     Show this help
`);
      return true;

    case 'verify':
      console.log(`
Usage: verity verify <feature-file.md> [options]
       verity verify --all [options]

Execute configured command checks and business tests; record fresh evidence.

Options:
  --all                          Verify all active contracts in one shared runner/checks pass
  --json                         Output raw JSON report (default)
  -h, --help                     Show this help
`);
      return true;

    case 'source':
      console.log(`
Usage: verity source inspect <source-file> [options]

Inspect available Tree-sitter symbols, relations, and support limits.

Options:
  --json                         Output raw JSON report (default)
  -h, --help                     Show this help
`);
      return true;

    case 'discover':
      console.log(`
Usage: verity discover [root] [options]

Inventory project context and tests together without executing project commands.
Automatically excludes dot-directories, language/framework build & vendor folders, and .gitignore rules.

Options:
  -p, --path <dir>               Target workspace directory (default: .)
  --ignore <patterns>            Comma-separated glob patterns to exclude
  --max-files <n>                Maximum files to inventory (default: 10000)
  --no-gitignore                 Disable .gitignore / .verityignore filtering
  --summary                      Omit inline source_slice payloads for compact output
  --json                         Output raw JSON report (default)
  -h, --help                     Show this help
`);
      return true;

    case 'gate':
      console.log(`
Usage: verity gate evaluate <feature-file.md> [options]

Evaluate current contract obligations against fresh persisted evidence.

Options:
  --json                         Output raw JSON report (default)
  -h, --help                     Show this help
`);
      return true;

    case 'mcp':
    case 'serve':
      console.log(`
Usage: verity mcp

Start the Model Context Protocol (MCP) server over stdio.

Options:
  -h, --help                     Show this help
`);
      return true;

    default:
      return false;
  }
}
