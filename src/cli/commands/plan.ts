import { planVerification } from '../../core/verification';

export async function runPlanCommand(options: {
  rootDir?: string;
  files?: string[];
  query?: string;
}): Promise<void> {
  const report = await planVerification(options);
  console.log(JSON.stringify(report, null, 2));
}
