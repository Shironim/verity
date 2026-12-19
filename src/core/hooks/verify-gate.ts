import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { collectGitDiff, getUnstagedDiffPaths } from '../foundation/git-diff';
import {
  filterNonExemptPaths,
  loadInvariantsDocument,
  matchInvariantsForPaths,
  type MatchedInvariant,
} from '../foundation/invariants';
import { loadLatestRun, loadRunByFingerprint } from '../verification/evidence-store';
import { isWithin, normalizeWorkspaceRelPath } from '../foundation/workspace-files';

export interface PreEditHookResult {
  workspace_root: string;
  target_path: string;
  exempt: boolean;
  matched_invariants: MatchedInvariant[];
  context_message?: string;
}

export interface VerifyGateHookResult {
  decision: 'allow' | 'allow_with_warning' | 'block';
  code:
    | 'CLEAN_DIFF'
    | 'EXEMPT_ONLY'
    | 'VERIFIED_ALLOW'
    | 'UNVERIFIED_STOP_LOOP_ESCAPE'
    | 'NO_VERIFICATION_RUN'
    | 'STALE_VERIFICATION_RUN'
    | 'GATE_BLOCKED';
  run_id?: string;
  message: string;
}

export async function evaluatePreEditHook(options: {
  rootDir?: string;
  targetPath?: string;
}): Promise<PreEditHookResult> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const rawTarget = options.targetPath?.trim() ?? '';
  if (!rawTarget) {
    return { workspace_root: workspaceRoot, target_path: '', exempt: true, matched_invariants: [] };
  }

  const absTarget = resolve(workspaceRoot, rawTarget);
  if (!isWithin(workspaceRoot, absTarget)) {
    return { workspace_root: workspaceRoot, target_path: rawTarget, exempt: true, matched_invariants: [] };
  }

  const relPath = normalizeWorkspaceRelPath(workspaceRoot, absTarget);
  const doc = await loadInvariantsDocument(workspaceRoot);
  const nonExempt = filterNonExemptPaths([relPath], doc.exempt_paths);
  if (nonExempt.length === 0) {
    return { workspace_root: workspaceRoot, target_path: relPath, exempt: true, matched_invariants: [] };
  }

  const matched = matchInvariantsForPaths(doc.invariants, [relPath], doc.exempt_paths);
  if (matched.length === 0) {
    return { workspace_root: workspaceRoot, target_path: relPath, exempt: false, matched_invariants: [] };
  }

  const lines = [
    `[Verity Pre-Edit Invariants for ${relPath}]`,
    ...matched.map((inv) => {
      const extras = [
        inv.required_engines.length > 0 ? `engines=${inv.required_engines.join(',')}` : '',
        inv.co_change_paths?.length ? `co_change=${inv.co_change_paths.join(',')}` : '',
        inv.require_checks?.length ? `checks=${inv.require_checks.join(',')}` : '',
        inv.require_spector ? 'spector=required' : '',
      ].filter(Boolean).join('; ');
      return `- [${inv.severity.toUpperCase()}] ${inv.id}: ${inv.rule}${extras ? ` (${extras})` : ''}`;
    }),
    'Run verity_verify before committing or finishing edits.',
  ];

  return {
    workspace_root: workspaceRoot,
    target_path: relPath,
    exempt: false,
    matched_invariants: matched,
    context_message: lines.join('\n'),
  };
}

export async function evaluateVerifyGateHook(options: {
  rootDir?: string;
  stagedOnly?: boolean;
  stopHookActive?: boolean;
}): Promise<VerifyGateHookResult> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const stagedOnly = Boolean(options.stagedOnly);
  let diff;
  try {
    diff = await collectGitDiff(workspaceRoot, 'HEAD', stagedOnly ? 'staged' : 'working-tree');
  } catch (error) {
    if (error instanceof Error && /not a git repository/i.test(error.message)) {
      return {
        decision: 'allow',
        code: 'CLEAN_DIFF',
        message: 'Directory is not a Git repository; skipping verify-gate.',
      };
    }
    return {
      decision: 'block',
      code: 'STALE_VERIFICATION_RUN',
      message: `Unable to collect Git diff for verify-gate: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (diff.changed_files.length === 0) {
    return {
      decision: 'allow',
      code: 'CLEAN_DIFF',
      message: 'No changed files detected.',
    };
  }

  const doc = await loadInvariantsDocument(workspaceRoot);
  const changedPaths = diff.changed_files.map((c) => c.path);
  const nonExemptPaths = filterNonExemptPaths(changedPaths, doc.exempt_paths);
  if (nonExemptPaths.length === 0) {
    return {
      decision: 'allow',
      code: 'EXEMPT_ONLY',
      message: 'All changed files match .verity/invariants.yml exempt_paths.',
    };
  }

  const candidateName = stagedOnly ? 'staged' : 'working-tree';
  const byFingerprint = await loadRunByFingerprint(workspaceRoot, diff.diff_fingerprint, candidateName);
  let latest = byFingerprint;
  let fingerprintFresh = byFingerprint !== 'NOT_FOUND' && byFingerprint !== 'INVALID';
  if (!fingerprintFresh) {
    latest = await loadLatestRun(workspaceRoot);
  }
  if (latest === 'NOT_FOUND' || latest === 'INVALID') {
    return {
      decision: 'block',
      code: 'NO_VERIFICATION_RUN',
      message:
        'Verity verification has not been run for the current changes. Run `verity_verify` (MCP) or `verity verify` (CLI) before finishing or committing.',
    };
  }

  if (!fingerprintFresh) {
    fingerprintFresh = latest.diff_fingerprint === diff.diff_fingerprint;
  }
  if (!fingerprintFresh && stagedOnly && latest.candidate === 'working-tree') {
    if (latest.content_fingerprint && diff.content_fingerprint) {
      if (latest.content_fingerprint === diff.content_fingerprint) {
        const unstaged = await getUnstagedDiffPaths(workspaceRoot, changedPaths);
        if (unstaged.length === 0) {
          fingerprintFresh = true;
        }
      }
    } else {
      const workingDiff = await collectGitDiff(workspaceRoot, 'HEAD', 'working-tree');
      const stagedPathSet = new Set(changedPaths);
      const workingPathsMatch =
        workingDiff.changed_files.length === changedPaths.length &&
        workingDiff.changed_files.every((c) => stagedPathSet.has(c.path));
      if (workingPathsMatch && workingDiff.diff_fingerprint === latest.diff_fingerprint) {
        const unstaged = await getUnstagedDiffPaths(workspaceRoot, changedPaths);
        if (unstaged.length === 0) {
          fingerprintFresh = true;
        }
      }
    }
  }

  if (!fingerprintFresh) {
    return {
      decision: 'block',
      code: 'STALE_VERIFICATION_RUN',
      run_id: latest.run_id,
      message: `Verity run '${latest.run_id}' is STALE (workspace changed after verification). Re-run \`verity_verify\` (or \`verity verify${stagedOnly ? ' --candidate staged' : ''}\`).`,
    };
  }

  if (latest.gate.gate === 'BLOCK') {
    if (options.stopHookActive && latest.gate.verification === 'UNVERIFIED') {
      return {
        decision: 'allow_with_warning',
        code: 'UNVERIFIED_STOP_LOOP_ESCAPE',
        run_id: latest.run_id,
        message: `Warning: Verity run '${latest.run_id}' is UNVERIFIED (no active verification engines available in this environment). Allowing stop to avoid infinite loop.`,
      };
    }

    const topIssues = latest.gate.unwaived_blocking
      .slice(0, 3)
      .map((f) => `${f.id} (${f.title})`)
      .join('; ');
    const detail = topIssues
      ? `Blocking findings: ${topIssues}.`
      : `Verification status: ${latest.gate.verification}.`;
    return {
      decision: 'block',
      code: 'GATE_BLOCKED',
      run_id: latest.run_id,
      message: `Verity gate is BLOCK (${latest.gate.verification}) for run '${latest.run_id}'. ${detail} Fix the findings or record a justified waiver via \`verity_record_evidence\`.`,
    };
  }

  return {
    decision: 'allow',
    code: 'VERIFIED_ALLOW',
    run_id: latest.run_id,
    message: `Verity gate verified (ALLOW, run ${latest.run_id}).`,
  };
}
