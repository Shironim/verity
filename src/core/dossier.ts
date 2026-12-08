import {
  isBracketRouteTemplate,
  isUnmappedUiPlaceholder,
  spectorEvidenceTarget,
  type NormalizedSpectorEvidence,
} from './adapters/spector';
import { formatEngineReadinessMarkdown } from './engine-readiness';
import type { VerityRunRecord } from './verification/evidence-store';

export function renderDossierMarkdown(
  run: VerityRunRecord,
  options: { currentDiffFingerprint?: string } = {},
): string {
  const stale = Boolean(
    options.currentDiffFingerprint && options.currentDiffFingerprint !== run.diff_fingerprint,
  );
  const lines: string[] = [];

  lines.push(`# Verity Verification Dossier`);
  lines.push('');
  lines.push(
    `- **Gate:** \`${run.gate.gate}\` (Verification: \`${run.gate.verification}\`${stale ? ' · **STALE: workspace changed after this run**' : ''})`,
  );
  lines.push(`- **Run ID:** \`${run.run_id}\``);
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

  if (run.gate.unwaived_blocking.length > 0) {
    lines.push(`## ${section++}. Blocking Findings`);
    lines.push('');
    for (const f of run.gate.unwaived_blocking) {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
      lines.push(`- **[${f.code}]** \`${f.engine}\`${loc}: ${f.title}`);
      lines.push(`  - *ID:* \`${f.id}\``);
      lines.push(`  - ${f.detail}`);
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
      lines.push(`  - ${w.detail}`);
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
      lines.push(`- \`${w.finding.id}\` waived by **${w.waiver.reviewer}**: ${w.waiver.reason}`);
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
