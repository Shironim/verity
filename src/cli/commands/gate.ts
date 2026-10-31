import { evaluateContractGate } from '../../core/verification';

export async function runGateCommand(filePath: string): Promise<void> {
  const result = await evaluateContractGate(filePath, process.cwd());
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.verification === 'FAIL' ? 1 : result.gate === 'ALLOW' ? 0 : 2;
}
