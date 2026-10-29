import { inspectWorkspaceSource } from '../../core/parser/tree-sitter';

export async function runSourceInspectCommand(filePath: string): Promise<void> {
  const result = await inspectWorkspaceSource(filePath);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === 'parsed' ? 0 : 2;
}
