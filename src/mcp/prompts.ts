export interface VerityPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface VerityPromptDefinition {
  name: 'plan-safe-change' | 'verify-before-commit' | 'record-ui-evidence';
  title: string;
  description: string;
  arguments: readonly VerityPromptArgument[];
  render: (args: Record<string, string | undefined>) => {
    description: string;
    messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
  };
}

function cleanArg(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export const VERITY_PROMPTS: readonly VerityPromptDefinition[] = [
  {
    name: 'plan-safe-change',
    title: 'Plan Safe Change (Pre-Edit Triage)',
    description: 'Inspect matched .verity/invariants.yml, duplicate/clone risks, and blast-radius consumers before editing code.',
    arguments: [
      {
        name: 'files',
        description: 'Optional comma-separated file paths planned for editing (defaults to current diff).',
        required: false,
      },
      {
        name: 'query',
        description: 'Optional symbol or feature hint to include in pre-edit triage.',
        required: false,
      },
    ],
    render(args) {
      const filesRaw = cleanArg(args.files);
      const query = cleanArg(args.query);
      const files = filesRaw ? filesRaw.split(',').map((f) => f.trim()).filter(Boolean) : undefined;
      const planArgs = JSON.stringify({
        ...(files?.length ? { files } : {}),
        ...(query ? { query } : {}),
      });
      return {
        description: 'Run Verity pre-edit invariant, clone, and blast-radius triage.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                'Run pre-edit triage before modifying source files:',
                `1. Call \`verity_plan\` with \`${planArgs}\` to inspect matched \`.verity/invariants.yml\` rules, duplicate/template clone risks, and blast-radius consumers.`,
                '2. Review `required_checks`, `co_change_paths`, and blocking invariants before writing code.',
                '3. Do not treat an empty pre-edit triage as verification; run `verity_verify` after editing.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  },
  {
    name: 'verify-before-commit',
    title: 'Verify Before Commit (Diff-First Gate)',
    description: 'Run verity_verify across active engines, check UI verification routes, and produce a verity_dossier summary.',
    arguments: [
      {
        name: 'candidate',
        description: "Diff candidate target: 'working-tree' (default), 'staged', or a Git ref/SHA.",
        required: false,
      },
      {
        name: 'base',
        description: 'Git base ref/SHA (defaults to HEAD).',
        required: false,
      },
    ],
    render(args) {
      const candidate = cleanArg(args.candidate) ?? 'working-tree';
      const base = cleanArg(args.base) ?? 'HEAD';
      const verifyArgs = JSON.stringify({
        base,
        candidate,
        ...(candidate === 'staged' ? { verbosity: 'summary' } : {}),
      });
      return {
        description: 'Execute diff-first verification and generate review dossier.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                'Verify the current change diff before committing or handing off:',
                `1. Call \`verity_verify\` with \`${verifyArgs}\` (use \`verbosity: "summary"\` for large diffs or atomic-commit batches) to run active engines (septum, strata, openapi, checks, junit), correlate cross-engine drift, and persist an atomic run.`,
                '2. Inspect `gate.gate` (`ALLOW` vs `BLOCK`), `gate.verification` (`PASS` / `FAIL` / `UNKNOWN` / `UNVERIFIED`), `gate.unwaived_blocking`, and `gate.limitations`.',
                '3. If `ui_plan` lists affected routes, verify them with Spector MCP (`spector_diagnose`, `spector_capture_screenshot`) and attach results via `verity_record_evidence`.',
                '4. Call `verity_dossier({ format: "markdown" })` to summarize verified evidence and confirm `stale: false`.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  },
  {
    name: 'record-ui-evidence',
    title: 'Record Live UI Evidence (Spector)',
    description: 'Verify affected ui_plan routes with Spector MCP and attach diff_fingerprint-bound evidence via verity_record_evidence.',
    arguments: [
      {
        name: 'run_id',
        description: 'Run UUID returned by verity_verify.',
        required: true,
      },
      {
        name: 'route',
        description: 'Target route path from ui_plan to verify (e.g. "/checkout").',
        required: false,
      },
    ],
    render(args) {
      const runId = cleanArg(args.run_id) ?? '<run_id>';
      const route = cleanArg(args.route) ?? '<route-from-ui_plan>';
      return {
        description: 'Attach live Spector verification evidence to a Verity run.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Verify UI route \`${route}\` and record evidence on run \`${runId}\`:`,
                `1. Open the target in Chrome via Spector (\`spector_tabs\` -> \`spector_diagnose\` -> \`spector_capture_screenshot\`). For a target such as \`/products/[sku]\`, choose a concrete URL such as \`http://localhost:3000/products/mug\`.`,
                `2. Call \`verity_record_evidence\` with \`run_id: "${runId}"\`, \`spector.route\` and \`spector.status\` (\`PASS\` or \`FAIL\`). For a dynamic route, set \`spector.route\` to the observed Chrome URL and \`spector.planned_route\` to the exact \`ui_plan\` target \`${route}\`. Include the diagnosis and screenshot paths.`,
                '3. If workspace files changed since `verity_verify` (`DIFF_FINGERPRINT_MISMATCH`), re-run `verity_verify` before recording evidence.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  },
] as const;

export function listVerityPrompts() {
  return {
    prompts: VERITY_PROMPTS.map(({ name, title, description, arguments: args }) => ({
      name,
      title,
      description,
      arguments: [...args],
    })),
  };
}

export function getVerityPrompt(name: string, args: Record<string, string | undefined> = {}) {
  const prompt = VERITY_PROMPTS.find((entry) => entry.name === name);
  if (!prompt) {
    throw new Error(`Unknown prompt: ${name}`);
  }
  return prompt.render(args);
}
