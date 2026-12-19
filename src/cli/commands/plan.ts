import { formatEngineReadinessMarkdown } from '../../core/readiness/engine-readiness';
import { planVerification } from '../../core/verification';

export async function runPlanCommand(options: {
  rootDir?: string;
  files?: string[];
  query?: string;
  json?: boolean;
}): Promise<void> {
  const report = await planVerification(options);
  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const lines: string[] = [
    `# Verity Pre-Edit Plan`,
    `- Workspace: ${report.workspace_root}`,
    `- Target Files (${report.target_files.length}): ${report.target_files.join(', ') || '(none)'}`,
    `- Matched Invariants: ${report.matched_invariants.length}`,
  ];
  for (const inv of report.matched_invariants) {
    lines.push(`  - [${inv.severity}] ${inv.id}: ${inv.rule}`);
  }
  for (const layer of report.layers) {
    lines.push(`- Layer ${layer.engine}: ${layer.status} (${layer.findings.length} findings)`);
  }
  const readinessLines = formatEngineReadinessMarkdown(report.engine_readiness);
  if (readinessLines.length > 0) {
    lines.push('', ...readinessLines);
  }
  console.log(lines.join('\n'));
}
