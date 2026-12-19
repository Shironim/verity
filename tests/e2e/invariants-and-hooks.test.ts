import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectGitDiff } from '../../src/core/foundation/git-diff';
import { resolveGitHooksDir } from '../../src/core/hooks/scaffold';
import { evaluatePreEditHook, evaluateVerifyGateHook } from '../../src/core/hooks/verify-gate';
import { initializeWorkspace } from '../../src/core/init';
import { loadInvariantsDocument } from '../../src/core/foundation/invariants';
import { publishRunRecord, RUN_SCHEMA, type VerityRunRecord } from '../../src/core/verification/evidence-store';
import { evaluateStackedGate } from '../../src/core/verification/policy';
import { runHookCommand } from '../../src/cli/commands/hook';

const cliEntry = resolve(import.meta.dir, '../../src/cli/index.ts');
const tempDirs: string[] = [];

function createGitProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-hooks-test-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src/routes'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.verity/runs/\n.verity/locks/\n');
  writeFileSync(join(dir, 'src/routes/orders.ts'), 'export const orders = 1;\n');
  writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.1.0\ninfo:\n  title: Test\n  version: 1.0.0\npaths: {}\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Extended invariants schema & O(1) lifecycle hooks', () => {
  test('loads exempt_paths, co_change_paths, require_checks, require_spector and rejects invalid shapes', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      [
        'exempt_paths:',
        '  - "**/*.md"',
        'invariants:',
        '  - id: INV-API-SYNC',
        '    paths: ["src/routes/**"]',
        '    co_change_paths: ["openapi.yml"]',
        '    require_checks: ["typecheck"]',
        '    require_spector: true',
        '    rule: "API routes must sync openapi.yml, pass typecheck, and verify UI."',
        '    severity: blocking',
        '    required_engines: ["septum"]',
      ].join('\n'),
    );

    const doc = await loadInvariantsDocument(dir);
    expect(doc.exempt_paths).toEqual(['**/*.md']);
    expect(doc.invariants[0]?.co_change_paths).toEqual(['openapi.yml']);
    expect(doc.invariants[0]?.require_checks).toEqual(['typecheck']);
    expect(doc.invariants[0]?.require_spector).toBe(true);

    writeFileSync(join(dir, '.verity/invariants.yml'), 'exempt_paths: "bad"\ninvariants: []\n');
    await expect(loadInvariantsDocument(dir)).rejects.toThrow(/exempt_paths/);
  });

  test('evaluateStackedGate enforces co_change_paths, require_checks, and require_spector with waiver support', () => {
    const fp = 'a'.repeat(64);
    const inv = {
      id: 'INV-API-SYNC',
      paths: ['src/routes/**'],
      co_change_paths: ['openapi.yml'],
      require_checks: ['typecheck'],
      require_spector: true,
      rule: 'Sync API and checks',
      severity: 'blocking' as const,
      required_engines: [],
      matched_files: ['src/routes/orders.ts'],
    };

    const blocked = evaluateStackedGate({
      diff_fingerprint: fp,
      layers: [
        { engine: 'septum', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
        { engine: 'checks', status: 'PASS', duration_ms: 1, findings: [], limitations: [], metadata: { checks: [{ id: 'lint', status: 'PASS' }] } },
        { engine: 'spector', status: 'PENDING', duration_ms: 0, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [inv],
      waivers: [],
      ui_plan: [],
      changed_file_paths: ['src/routes/orders.ts'],
      changed_files_count: 1,
    });

    expect(blocked.gate).toBe('BLOCK');
    expect(blocked.unwaived_blocking.map((f) => f.id)).toEqual([
      'invariant:co-change:INV-API-SYNC',
      'invariant:check:INV-API-SYNC:typecheck',
      'invariant:spector:INV-API-SYNC',
    ]);

    const passed = evaluateStackedGate({
      diff_fingerprint: fp,
      layers: [
        { engine: 'septum', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
        { engine: 'checks', status: 'PASS', duration_ms: 1, findings: [], limitations: [], metadata: { checks: [{ id: 'typecheck', status: 'PASS' }] } },
        { engine: 'spector', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [inv],
      waivers: [],
      ui_plan: [],
      changed_file_paths: ['src/routes/orders.ts', 'openapi.yml'],
      changed_files_count: 2,
    });
    expect(passed.gate).toBe('ALLOW');

    // Waivers bound to fingerprint satisfy co-change/check/spector requirements
    const waived = evaluateStackedGate({
      diff_fingerprint: fp,
      layers: [
        { engine: 'septum', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [inv],
      waivers: [
        { id: 'w1', finding_id: 'invariant:co-change:INV-API-SYNC', diff_fingerprint: fp, reason: 'Internal refactor', reviewer: 'dev', created_at: '2026-01-01T00:00:00Z' },
        { id: 'w2', finding_id: 'invariant:check:INV-API-SYNC:typecheck', diff_fingerprint: fp, reason: 'Checked manually', reviewer: 'dev', created_at: '2026-01-01T00:00:00Z' },
        { id: 'w3', finding_id: 'invariant:spector:INV-API-SYNC', diff_fingerprint: fp, reason: 'Headless API', reviewer: 'dev', created_at: '2026-01-01T00:00:00Z' },
      ],
      ui_plan: [],
      changed_file_paths: ['src/routes/orders.ts'],
      changed_files_count: 1,
    });
    expect(waived.gate).toBe('ALLOW');
  });

  test('pre-edit and verify-gate hooks enforce O(1) proof check across exempt, missing, stale, allow, and git staged flows', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      [
        'exempt_paths: ["**/*.md", "docs/**"]',
        'invariants:',
        '  - id: INV-ROUTES',
        '    paths: ["src/routes/**"]',
        '    rule: "Check OpenAPI sync before changing routes."',
        '    severity: blocking',
        '    required_engines: ["septum"]',
      ].join('\n'),
    );

    // 1. Pre-edit hook injects invariant context for matching file, exempts docs
    const preEditHit = await evaluatePreEditHook({ rootDir: dir, targetPath: 'src/routes/orders.ts' });
    expect(preEditHit.exempt).toBe(false);
    expect(preEditHit.matched_invariants.length).toBe(1);
    expect(preEditHit.context_message).toContain('INV-ROUTES');

    const preEditDoc = await evaluatePreEditHook({ rootDir: dir, targetPath: 'README.md' });
    expect(preEditDoc.exempt).toBe(true);

    // 2. Exempt-only diff allows verify-gate immediately
    writeFileSync(join(dir, 'README.md'), '# Updated docs\n');
    const docsOnly = await evaluateVerifyGateHook({ rootDir: dir });
    expect(docsOnly.decision).toBe('allow');
    expect(docsOnly.code).toBe('EXEMPT_ONLY');

    // 3. Code edit without verification run blocks
    writeFileSync(join(dir, 'src/routes/orders.ts'), 'export const orders = 2;\n');
    const missingRun = await evaluateVerifyGateHook({ rootDir: dir });
    expect(missingRun.decision).toBe('block');
    expect(missingRun.code).toBe('NO_VERIFICATION_RUN');

    // 4. Non-commit Bash command skips gate immediately
    const lsGate = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'claude',
      rootDir: dir,
      payload: { tool_name: 'Bash', tool_input: { command: 'bun test' } },
    });
    expect(lsGate).toBe(0);

    // 5. Commit Bash command without run blocks with exit 2
    const commitGateBlocked = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'claude',
      rootDir: dir,
      payload: { tool_name: 'Bash', tool_input: { command: 'git commit -m "wip"' } },
    });
    expect(commitGateBlocked).toBe(2);

    // 6. Publish ALLOW run matching working-tree fingerprint -> working-tree gate & staged git pre-commit allow!
    const workingDiff = await collectGitDiff(dir, 'HEAD', 'working-tree');
    const allowRecord: VerityRunRecord = {
      schema: RUN_SCHEMA,
      run_id: '11111111-1111-4111-8111-111111111111',
      verity_version: '0.3.0',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      workspace_root: dir,
      base_ref: 'HEAD',
      base_sha: workingDiff.base_sha,
      candidate: 'working-tree',
      candidate_sha: null,
      diff_fingerprint: workingDiff.diff_fingerprint,
      content_fingerprint: workingDiff.content_fingerprint,
      changed_files: workingDiff.changed_files,
      matched_invariants: [],
      layers: [{ engine: 'septum', status: 'PASS', duration_ms: 1, findings: [], limitations: [] }],
      correlated_findings: [],
      ui_plan: [],
      spector_evidence: [],
      waivers: [],
      gate: {
        gate: 'ALLOW',
        verification: 'PASS',
        enforcement: 'advisory',
        unwaived_blocking: [],
        warnings: [],
        waived_findings: [],
        failed_engines: [],
        unknown_engines: [],
        skipped_engines: [],
        limitations: [],
      },
      evidence_path: '.verity/runs/11111111-1111-4111-8111-111111111111.json',
    };
    await publishRunRecord(dir, allowRecord);

    const allowedWorking = await evaluateVerifyGateHook({ rootDir: dir });
    expect(allowedWorking.decision).toBe('allow');

    // Stage all verified changes -> git pre-commit (--git) passes
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    const gitGateAllowed = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(gitGateAllowed.decision).toBe('allow');

    // 7. Subsequent edit makes run STALE -> both working-tree and partial-staged pre-commit fail closed
    writeFileSync(join(dir, 'src/routes/orders.ts'), 'export const orders = 3;\n');
    const staleWorking = await evaluateVerifyGateHook({ rootDir: dir });
    expect(staleWorking.decision).toBe('block');
    expect(staleWorking.code).toBe('STALE_VERIFICATION_RUN');

    const staleStaged = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(staleStaged.decision).toBe('block');
    expect(staleStaged.code).toBe('STALE_VERIFICATION_RUN');

    // 8. Stop hook loop escape when UNVERIFIED and stop_hook_active is true
    const newWorking = await collectGitDiff(dir, 'HEAD', 'working-tree');
    await publishRunRecord(dir, {
      ...allowRecord,
      run_id: '22222222-2222-4222-8222-222222222222',
      diff_fingerprint: newWorking.diff_fingerprint,
      evidence_path: '.verity/runs/22222222-2222-4222-8222-222222222222.json',
      gate: {
        ...allowRecord.gate,
        gate: 'BLOCK',
        verification: 'UNVERIFIED',
      },
    });
    const firstStop = await evaluateVerifyGateHook({ rootDir: dir, stopHookActive: false });
    expect(firstStop.decision).toBe('block');
    const secondStop = await evaluateVerifyGateHook({ rootDir: dir, stopHookActive: true });
    expect(secondStop.decision).toBe('allow_with_warning');
    expect(secondStop.code).toBe('UNVERIFIED_STOP_LOOP_ESCAPE');
  });

  test('initializeWorkspace scaffolds harness & git hooks idempotently while preserving user hooks and malformed JSON', async () => {
    const dir = createGitProject();
    // Pre-create malformed .codex/hooks.json and custom user pre-commit hook
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.codex/hooks.json'), '{broken json');
    writeFileSync(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho custom-user-hook\n');
    chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);

    const first = await initializeWorkspace({ cwd: dir, agents: ['antigravity', 'claude-code', 'codex', 'opencode'] });
    expect(existsSync(join(dir, '.agents/hooks.json'))).toBe(true);
    expect(existsSync(join(dir, '.agents/hooks/verity-pre-edit.sh'))).toBe(true);
    expect(existsSync(join(dir, '.agents/hooks/verity-gate.sh'))).toBe(true);
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(true);
    const claudeSettings = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'));
    expect(claudeSettings.hooks?.PreToolUse?.length).toBe(2);
    expect(claudeSettings.hooks?.Stop?.length).toBe(1);
    expect(existsSync(join(dir, '.opencode/plugins/verity-guard.ts'))).toBe(true);
    expect(existsSync(join(dir, '.opencode/skills/use-verity/SKILL.md'))).toBe(true);

    // Malformed .codex/hooks.json and user pre-commit hook must be preserved untouched
    expect(readFileSync(join(dir, '.codex/hooks.json'), 'utf8')).toBe('{broken json');
    expect(readFileSync(join(dir, '.git/hooks/pre-commit'), 'utf8')).toContain('custom-user-hook');
    expect(first.gitHookStatus).toBe('preserved_user_hook');

    // Second run on a clean repo with no user pre-commit installs git hook idempotently
    const dir2 = createGitProject();
    const res1 = await initializeWorkspace({ cwd: dir2, agents: ['antigravity', 'codex'] });
    expect(res1.gitHookStatus).toBe('installed');
    expect(existsSync(join(dir2, '.codex/hooks.json'))).toBe(true);
    expect(readFileSync(join(dir2, '.git/hooks/pre-commit'), 'utf8')).toContain('verity hook verify-gate --git');

    const res2 = await initializeWorkspace({ cwd: dir2, agents: ['antigravity', 'codex'] });
    expect(res2.gitHookStatus).toBe('already_installed');

    // Real CLI subprocess smoke for `verity hook pre-edit --claude`
    writeFileSync(
      join(dir2, '.verity/invariants.yml'),
      'invariants:\n  - id: INV-CLI\n    paths: ["src/routes/**"]\n    rule: "Route rule"\n    severity: blocking\n    required_engines: []\n',
    );
    const cliProc = spawnSync(process.execPath, ['run', cliEntry, 'hook', 'pre-edit', '--claude', '--root', dir2], {
      input: JSON.stringify({ tool_input: { file_path: 'src/routes/orders.ts' } }),
      encoding: 'utf8',
    });
    expect(cliProc.status).toBe(0);
    const parsedOut = JSON.parse(cliProc.stdout);
    expect(parsedOut.hookSpecificOutput?.additionalContext).toContain('INV-CLI');
  });

  test('verify-gate supports atomic-commit staged batching with git commit commands and --staged flag', async () => {
    const dir = createGitProject();
    writeFileSync(join(dir, 'src/routes/orders.ts'), 'export const orders = 2;\n');
    writeFileSync(join(dir, 'src/routes/extra-unstaged.ts'), 'export const extra = 1;\n');
    execFileSync('git', ['add', 'src/routes/orders.ts'], { cwd: dir, stdio: 'ignore' });

    const stagedDiff = await collectGitDiff(dir, 'HEAD', 'staged');
    await publishRunRecord(dir, {
      schema: RUN_SCHEMA,
      run_id: '33333333-3333-4333-8333-333333333333',
      verity_version: '1.0.0',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      workspace_root: dir,
      base_ref: 'HEAD',
      base_sha: stagedDiff.base_sha,
      candidate: 'staged',
      candidate_sha: null,
      diff_fingerprint: stagedDiff.diff_fingerprint,
      changed_files: stagedDiff.changed_files,
      matched_invariants: [],
      layers: [{ engine: 'septum', status: 'PASS', duration_ms: 1, findings: [], limitations: [] }],
      correlated_findings: [],
      ui_plan: [],
      spector_evidence: [],
      waivers: [],
      gate: {
        gate: 'ALLOW',
        verification: 'PASS',
        enforcement: 'advisory',
        unwaived_blocking: [],
        warnings: [],
        waived_findings: [],
        failed_engines: [],
        unknown_engines: [],
        skipped_engines: [],
        limitations: [],
      },
      evidence_path: '.verity/runs/33333333-3333-4333-8333-333333333333.json',
    });

    // Harness hook executing `git commit -m "..."` must check staged-only and allow despite unstaged file remaining
    const commitExit = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'codex',
      rootDir: dir,
      payload: {
        tool_name: 'exec_command',
        tool_input: { command: 'git commit -m "feat: update orders"' },
      },
    });
    expect(commitExit).toBe(0);

    // Antigravity generic hook executing `run_command` with `CommandLine` must also detect staged git commit and skip non-git commands
    const agyCommitExit = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'generic',
      rootDir: dir,
      payload: {
        tool_name: 'run_command',
        tool_input: { CommandLine: 'git commit -m "feat: update orders"' },
      },
    });
    expect(agyCommitExit).toBe(0);

    const agyNonGitExit = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'generic',
      rootDir: dir,
      payload: {
        tool_name: 'run_command',
        tool_input: { CommandLine: 'bun test' },
      },
    });
    expect(agyNonGitExit).toBe(0);

    // Antigravity toolCall.args shape for pre-edit and verify-gate
    const agyToolCallPreEdit = await runHookCommand({
      subcommand: 'pre-edit',
      mode: 'generic',
      rootDir: dir,
      payload: {
        toolCall: { name: 'write_to_file', args: { TargetFile: 'src/routes/orders.ts' } },
      },
    });
    expect(agyToolCallPreEdit).toBe(0);
    const agyToolCallCommit = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'generic',
      rootDir: dir,
      payload: {
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: update orders"' } },
      },
    });
    expect(agyToolCallCommit).toBe(0);

    // Explicit --staged CLI flag also uses staged-only
    const stagedFlagProc = spawnSync(process.execPath, ['run', cliEntry, 'hook', 'verify-gate', '--staged', '--root', dir], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: orders"' } }),
      encoding: 'utf8',
    });
    expect(stagedFlagProc.status).toBe(0);

    // `git commit -am` stages all tracked files, so it must NOT treat as staged-only and should flag stale working-tree
    const commitAllExit = await runHookCommand({
      subcommand: 'verify-gate',
      mode: 'codex',
      rootDir: dir,
      payload: {
        tool_name: 'exec_command',
        tool_input: { command: 'git commit -am "feat: all"' },
      },
    });
    expect(commitAllExit).toBe(2);
  });

  test('validates auto_waivers expires_at and max_scope_files and refuses expired waivers in gate', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      [
        'auto_waivers:',
        '  - id: active-rule',
        '    finding_id: "integrity:bypass:**"',
        '    reason: "temporary migration"',
        '    expires_at: "2099-12-31"',
        '    max_scope_files: 2',
        '  - id: expired-rule',
        '    finding_id: "integrity:empty-catch:**"',
        '    reason: "old waiver"',
        '    expires_at: "2020-01-01"',
        '',
      ].join('\n'),
    );

    const { loadInvariantsDocument } = await import('../../src/core/foundation/invariants');
    const { evaluateStackedGate } = await import('../../src/core/verification/policy');
    const doc = await loadInvariantsDocument(dir);
    expect(doc.auto_waivers).toHaveLength(2);

    const gate = evaluateStackedGate({
      diff_fingerprint: 'a'.repeat(64),
      layers: [
        {
          engine: 'integrity',
          status: 'FAIL',
          duration_ms: 1,
          findings: [
            {
              id: 'integrity:bypass:src/a.ts',
              engine: 'integrity',
              severity: 'blocking',
              code: 'TYPE_OR_LINT_BYPASS_ADDED',
              title: 'bypass',
              file: 'src/a.ts',
              detail: 'added any',
            },
            {
              id: 'integrity:empty-catch:src/a.ts',
              engine: 'integrity',
              severity: 'blocking',
              code: 'EMPTY_CATCH_BLOCK_ADDED',
              title: 'empty catch',
              file: 'src/a.ts',
              detail: 'empty catch',
            },
          ],
          limitations: [],
        },
        { engine: 'checks', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [],
      auto_waivers: doc.auto_waivers,
      ui_plan: [],
      changed_file_paths: ['src/a.ts'],
      changed_files_count: 1,
    });

    expect(gate.waived_findings.some((w) => w.finding.id === 'integrity:bypass:src/a.ts' && w.waiver.source === 'auto_waiver')).toBe(true);
    expect(gate.unwaived_blocking.some((f) => f.id === 'integrity:empty-catch:src/a.ts')).toBe(true);
    expect(gate.warnings.some((w) => w.id.startsWith('waiver:expired:expired-rule:'))).toBe(true);
    expect(gate.gate).toBe('BLOCK');

    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      ['auto_waivers:', '  - id: bad-date', '    finding_id: "*"', '    reason: "test"', '    expires_at: "not-a-date"'].join('\n'),
    );
    await expect(loadInvariantsDocument(dir)).rejects.toThrow(/expires_at/i);

    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      ['auto_waivers:', '  - id: narrow', '    finding_id: "integrity:bypass:**"', '    reason: "narrow"', '    max_scope_files: 1'].join('\n'),
    );
    const narrowDoc = await loadInvariantsDocument(dir);
    const wideGate = evaluateStackedGate({
      diff_fingerprint: 'a'.repeat(64),
      layers: [
        {
          engine: 'integrity',
          status: 'FAIL',
          duration_ms: 1,
          findings: [
            {
              id: 'integrity:bypass:src/a.ts',
              engine: 'integrity',
              severity: 'blocking',
              code: 'TYPE_OR_LINT_BYPASS_ADDED',
              title: 'bypass',
              file: 'src/a.ts',
              detail: 'added any',
            },
          ],
          limitations: [],
        },
        { engine: 'checks', status: 'PASS', duration_ms: 1, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [],
      auto_waivers: narrowDoc.auto_waivers,
      ui_plan: [],
      changed_file_paths: ['src/a.ts', 'src/b.ts'],
      changed_files_count: 2,
    });
    expect(wideGate.unwaived_blocking).toHaveLength(1);
    expect(wideGate.gate).toBe('BLOCK');
  });

  test('resolves git hooks dir for linked worktrees and returns structured decision on non-git dirs', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'verity-wt-repo-'));
    const wt = mkdtempSync(join(tmpdir(), 'verity-wt-link-'));
    const nonGit = mkdtempSync(join(tmpdir(), 'verity-non-git-'));
    try {
      const commonGitDir = join(repo, '.git');
      const wtGitDir = join(commonGitDir, 'worktrees', 'linked');
      mkdirSync(join(commonGitDir, 'hooks'), { recursive: true });
      mkdirSync(wtGitDir, { recursive: true });
      writeFileSync(join(wtGitDir, 'commondir'), '../..\n');
      writeFileSync(join(wt, '.git'), `gitdir: ${wtGitDir}\n`);

      expect(resolveGitHooksDir(wt)).toBe(join(commonGitDir, 'hooks'));

      const decision = await evaluateVerifyGateHook({ rootDir: nonGit });
      expect(decision.decision).toBe('allow');
      expect(decision.code).toBe('CLEAN_DIFF');
      expect(decision.message).toContain('not a Git repository');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
      rmSync(nonGit, { recursive: true, force: true });
    }
  });
});
