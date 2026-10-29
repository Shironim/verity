import { describe, expect, it } from 'bun:test';
import { createMcpServer } from '../src/mcp/server';
import { VERITY_TOOLS, findTool } from '../src/mcp/tools';

describe('verification MCP surface', () => {
  it('registers only the current product tools', () => {
    expect(VERITY_TOOLS.map((tool) => tool.name).sort()).toEqual([
      'verity_contract_check', 'verity_init', 'verity_source_inspect', 'verity_verify',
    ]);
    expect(createMcpServer()).toBeDefined();
    for (const name of ['verity_check', 'verity_link', 'verity_status', 'verity_diff', 'verity_reconcile_diff', 'verity_preflight', 'verity_sync_manifest', 'verity_find', 'unknown_tool']) {
      expect(findTool(name)).toBeUndefined();
    }
    expect(findTool('verity_contract_check')?.inputSchema.required).toEqual(['filePath']);
    expect(findTool('verity_init')?.inputSchema.properties).not.toHaveProperty('hook');
    expect(findTool('verity_init')?.inputSchema.properties).not.toHaveProperty('agentHooks');
  });

  it('returns explicit errors for missing contracts and invalid source input', async () => {
    const contract = await findTool('verity_contract_check')!.handler({ filePath: '' });
    expect(contract.isError).toBe(true);
    const source = await findTool('verity_source_inspect')!.handler({ filePath: '' });
    expect(source.isError).toBe(true);
  });
});
