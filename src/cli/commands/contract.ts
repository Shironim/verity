import { checkFeatureContractWithAudit } from '../../core/contracts';
import { toAdapterErrorReport } from '../../core/adapter-error';

export interface ContractCheckOptions {
  json?: boolean;
}

export async function runContractCheckCommand(filePath: string, options: ContractCheckOptions = {}): Promise<void> {
  try {
    const result = await checkFeatureContractWithAudit(filePath);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Feature: ${result.contract.feature_id} (${result.contract.status})`);
      console.log(`Completeness: ${result.completeness.status}`);
      console.log(`Verification execution: ${result.verification_status}`);
      for (const issue of result.completeness.issues) {
        const entity = issue.entity_id ? ` [${issue.entity_id}]` : '';
        console.log(`- ${issue.code}${entity}: ${issue.message}`);
      }
      for (const warning of result.warnings ?? []) {
        const entity = warning.entity_id ? ` [${warning.entity_id}]` : '';
        console.log(`- [WARNING] ${warning.code}${entity}: ${warning.message}`);
      }
      for (const diff of result.document_diffs ?? []) {
        const sections = diff.changed_sections.map((s) => `${s.zone}:${s.section}`).join(', ') || 'metadata';
        console.log(`- [DIFF] ${diff.classification} [${diff.file_path}]: ${sections}`);
      }
      for (const diagnostic of result.diagnostics ?? []) {
        console.log(`- [DIAGNOSTIC] ${diagnostic.code}: ${diagnostic.message}`);
      }
    }
    if (result.completeness.status !== 'COMPLETE') process.exitCode = 2;
  } catch (error) {
    const report = toAdapterErrorReport(error);
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.error(JSON.stringify(report));
    }
    process.exitCode = 1;
  }
}
