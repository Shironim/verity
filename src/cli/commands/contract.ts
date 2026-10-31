import { checkFeatureContractFile } from '../../core/contracts';
import { toAdapterErrorReport } from '../../core/adapter-error';

export interface ContractCheckOptions {
  json?: boolean;
}

export function runContractCheckCommand(filePath: string, options: ContractCheckOptions = {}): void {
  try {
    const result = checkFeatureContractFile(filePath);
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
