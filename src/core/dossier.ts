import {
  isBracketRouteTemplate,
  isUnmappedUiPlaceholder,
  spectorEvidenceTarget,
  type NormalizedSpectorEvidence,
} from './adapters/spector';
import { formatEngineReadinessMarkdown } from './readiness/engine-readiness';
import type { VerityRunRecord } from './verification/evidence-store';

function formatStaleReason(
  run: VerityRunRecord,
  options: { currentDiffFingerprint?: string; currentBaseSha?: string },
): string | null {
  const fpChanged = Boolean(
    options.currentDiffFingerprint && options.currentDiffFingerprint !== run.diff_fingerprint,
  );
  const headChanged = Boolean(options.currentBaseSha && options.currentBaseSha !== run.base_sha);
  if (!fpChanged && !headChanged) return null;
  if (headChanged && fpChanged) {
    return `HEAD shifted (${run.base_sha.slice(0, 8)} -> ${options.currentBaseSha!.slice(0, 8)}) and diff fingerprint changed`;
  }
  if (headChanged) {
    return `HEAD shifted (${run.base_sha.slice(0, 8)} -> ${options.currentBaseSha!.slice(0, 8)})`;
  }
  return 'diff fingerprint changed after this run';
}

export function renderDossierMarkdown(
  run: VerityRunRecord,
  options: { currentDiffFingerprint?: string; currentBaseSha?: string } = {},
): string {
  const staleReason = formatStaleReason(run, options);
  const stale = staleReason !== null;
  const lines: string[] = [];

  lines.push(`# Verity Verification Dossier`);
  lines.push('');
  lines.push(
    `- **Gate:** \`${run.gate.gate}\` (Verification: \`${run.gate.verification}\`${stale ? ` · **STALE: workspace changed after this run (${staleReason})**` : ''})`,
  );
  lines.push(`- **Run ID:** \`${run.run_id}\``);
  if (run.verity_version) {
    lines.push(`- **Verity Version:** \`${run.verity_version}\``);
  }
  if (run.created_at) {
    lines.push(`- **Created At:** \`${run.created_at}\``);
  }
  if (run.coverage_summary) {
    const active = run.coverage_summary.enhancers_active?.join(', ') || 'none';
    lines.push(`- **Coverage:** \`${run.coverage_summary.provenance}\` (active enhancers: ${active})`);
  }
  lines.push(`- **Diff Scope:** \`${run.base_ref}\` (\`${run.base_sha.slice(0, 8)}\`) -> \`${run.candidate}\``);
  lines.push(`- **Diff Fingerprint:** \`${run.diff_fingerprint.slice(0, 12)}\``);
  lines.push(`- **Changed Files:** ${run.changed_files.length}`);
  lines.push('');

  let section = 1;
  lines.push(`## ${section++}. Layer Matrix`);
  lines.push('');
  lines.push('| Engine | Status | Duration | Findings | Notes |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const layer of run.layers) {
    const note = layer.limitations.slice(0, 2).join(', ') || '-';
    lines.push(`| \`${layer.engine}\` | \`${layer.status}\` | ${layer.duration_ms}ms | ${layer.findings.length} | ${note} |`);
  }
  lines.push('');

  const checksLayer = run.layers.find((l) => l.engine === 'checks');
  const checkEntries = Array.isArray(checksLayer?.metadata?.checks)
    ? (checksLayer.metadata.checks as Array<{ id?: string; status?: string; required?: boolean }>)
    : [];
  if (checkEntries.length > 0) {
    lines.push('### Runtime Checks');
    lines.push('');
    lines.push('| Check | Status | Required |');
    lines.push('| --- | --- | --- |');
    for (const c of checkEntries) {
      lines.push(`| \`${c.id ?? 'unknown'}\` | \`${c.status ?? 'UNKNOWN'}\` | ${c.required ? 'yes' : 'no'} |`);
    }
    lines.push('');
  }

  const pushDetailLines = (detail: string) => {
    if (detail.includes('\n')) {
      lines.push('  ```text');
      for (const line of detail.split('\n')) {
        lines.push(`  ${line}`);
      }
      lines.push('  ```');
    } else {
      lines.push(`  - ${detail}`);
    }
  };

  if (run.gate.unwaived_blocking.length > 0) {
    lines.push(`## ${section++}. Blocking Findings`);
    lines.push('');
    for (const f of run.gate.unwaived_blocking) {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
      lines.push(`- **[${f.code}]** \`${f.engine}\`${loc}: ${f.title}`);
      lines.push(`  - *ID:* \`${f.id}\``);
      pushDetailLines(f.detail);
      if (f.remediation) lines.push(`  - *Fix:* ${f.remediation}`);
    }
    lines.push('');
  }

  if (run.gate.warnings.length > 0) {
    lines.push(`## ${section++}. Drift, Clone & Consumer Warnings`);
    lines.push('');
    for (const w of run.gate.warnings) {
      const loc = w.file ? ` (${w.file})` : '';
      lines.push(`- **[${w.code}]** \`${w.engine}\`${loc}: ${w.title}`);
      pushDetailLines(w.detail);
      if (w.remediation) lines.push(`  - *Action:* ${w.remediation}`);
    }
    lines.push('');
  }

  if (run.engine_readiness?.length) {
    lines.push(...formatEngineReadinessMarkdown(run.engine_readiness));
  }

  if (run.ui_plan.length > 0 || run.spector_evidence.length > 0) {
    lines.push(`## ${section++}. Live UI Verification (\`spector\`)`);
    lines.push('');
    const evidenceByTarget = new Map<string, NormalizedSpectorEvidence[]>();
    for (const evidence of run.spector_evidence) {
      const target = spectorEvidenceTarget(evidence);
      if (target === undefined) continue;
      const samples = evidenceByTarget.get(target);
      if (samples) samples.push(evidence);
      else evidenceByTarget.set(target, [evidence]);
    }
    for (const target of run.ui_plan) {
      const samples = evidenceByTarget.get(target.route);
      if (!samples) {
        lines.push(`- \`${target.route}\` -> **PENDING** (files: ${target.source_files.join(', ')})`);
        const checks = target.suggested_checks.join(' -> ');
        lines.push(
          isUnmappedUiPlaceholder(target.route)
            ? `  - Next: open the concrete local URL in Chrome, capture a screenshot via ${checks}, and record with \`planned_route: "${target.route}"\` (or record an explicit waiver).`
            : isBracketRouteTemplate(target.route)
              ? `  - Next: open a concrete URL, run ${checks} via Spector MCP and record it with this \`planned_route\`.`
              : `  - Next: run ${checks} via Spector MCP, then record with \`verity_record_evidence\`.`,
        );
        continue;
      }
      const status = samples.some((sample) => sample.status === 'FAIL') ? 'FAIL' : 'PASS';
      lines.push(`- \`${target.route}\` -> **${status}** (${target.source_files.join(', ')})`);
      for (const sample of samples) {
        const provenance = sample.provenance ?? (sample.screenshot_paths?.length ? 'browser_artifact' : 'agent_assertion');
        if (sample.planned_route) lines.push(`  - Observed URL: \`${sample.route}\` (**${sample.status}**, ${provenance})`);
        if (sample.screenshot_paths?.length) lines.push(`  - Screenshots: ${sample.screenshot_paths.join(', ')}`);
      }
    }
    lines.push('');
  }

  if (run.matched_invariants.length > 0) {
    lines.push(`## ${section++}. Matched Repo Invariants`);
    lines.push('');
    for (const inv of run.matched_invariants) {
      lines.push(`- \`${inv.id}\` (${inv.severity}) [${inv.matched_files.join(', ')}]: ${inv.rule}`);
    }
    lines.push('');
  }

  if (run.gate.waived_findings.length > 0) {
    lines.push(`## ${section++}. Applied Waivers`);
    lines.push('');
    for (const w of run.gate.waived_findings) {
      const sourceLabel = w.waiver.source ? ` [${w.waiver.source}]` : '';
      const expiryLabel = w.waiver.expires_at ? ` (expires: ${w.waiver.expires_at})` : '';
      lines.push(`- \`${w.finding.id}\` waived by **${w.waiver.reviewer}**${sourceLabel}${expiryLabel}: ${w.waiver.reason}`);
    }
    lines.push('');
  }

  lines.push('## Limitations');
  lines.push('');
  for (const lim of run.gate.limitations) {
    lines.push(`- \`${lim}\``);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * Renders a compact, PR-comment-ready Markdown verification receipt bound to the git diff fingerprint.
 */
export function renderPrDossierMarkdown(
  run: VerityRunRecord,
  options: { currentDiffFingerprint?: string; currentBaseSha?: string } = {},
): string {
  const staleReason = formatStaleReason(run, options);
  const stale = staleReason !== null;
  const lines: string[] = [];
  const badge = run.gate.gate === 'ALLOW' && !stale ? 'PASS' : 'BLOCK';
  const cov = run.coverage_summary;

  lines.push(`### Verity Verification Receipt: \`${badge}\``);
  lines.push('');
  lines.push(
    `**Gate:** \`${run.gate.gate}\` (${run.gate.verification}${stale ? ` · **STALE: workspace changed after run (${staleReason})**` : ''}) · `
    + (run.created_at ? `**Created:** \`${run.created_at}\` · ` : '')
    + `**Diff:** \`${run.base_ref}\` (\`${run.base_sha.slice(0, 8)}\`) -> \`${run.candidate}\` · `
    + `**Fingerprint:** \`${run.diff_fingerprint.slice(0, 12)}\` · `
    + `**Mode:** \`${cov?.provenance ?? 'standalone'}\``,
  );
  lines.push('');

  if (cov) {
    lines.push('| Coverage Dimension | Result |');
    lines.push('| --- | --- |');
    lines.push(`| Runtime Checks | ${cov.runtime_checks_passed} passed, ${cov.runtime_checks_failed} failed, ${cov.runtime_checks_skipped} skipped |`);
    lines.push(`| Anti-Theater Audit | ${cov.anti_theater_findings} finding(s) |`);
    lines.push(`| Cross-Layer Contracts | ${cov.cross_layer_findings} finding(s) |`);
    lines.push(`| Active Enhancers | ${cov.enhancers_active.length > 0 ? cov.enhancers_active.map((e) => `\`${e}\``).join(', ') : 'none (standalone)'} |`);
    lines.push('');
  }

  if (run.gate.unwaived_blocking.length > 0) {
    lines.push('<details open>');
    lines.push(`<summary>Blocking Findings (${run.gate.unwaived_blocking.length})</summary>`);
    lines.push('');
    for (const f of run.gate.unwaived_blocking) {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
      lines.push(`- **[${f.code}]** \`${f.engine}\`${loc}: ${f.title}`);
      if (f.remediation) lines.push(`  - *Fix:* ${f.remediation}`);
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  if (run.gate.warnings.length > 0) {
    lines.push('<details>');
    lines.push(`<summary>Warnings, Integrity &amp; Drift Signals (${run.gate.warnings.length})</summary>`);
    lines.push('');
    for (const w of run.gate.warnings) {
      const loc = w.file ? ` (${w.file})` : '';
      lines.push(`- **[${w.code}]** \`${w.engine}\`${loc}: ${w.title}`);
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  const unverifiedAreas: string[] = [];
  if (run.gate.skipped_engines.length > 0) {
    unverifiedAreas.push(`Skipped engines: ${run.gate.skipped_engines.map((e) => `\`${e}\``).join(', ')}`);
  }
  if (run.ui_plan.length > 0 && run.spector_evidence.length === 0) {
    unverifiedAreas.push(`Live UI targets pending Spector evidence: ${run.ui_plan.map((t) => `\`${t.route}\``).join(', ')}`);
  }
  if (unverifiedAreas.length > 0) {
    lines.push(`**Unverified / Gaps:** ${unverifiedAreas.join(' · ')}`);
    lines.push('');
  }

  lines.push(`<sub>Run ID: \`${run.run_id}\` · Changed files: ${run.changed_files.length}</sub>`);
  lines.push('');

  return lines.join('\n');
}
