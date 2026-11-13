import { describe, expect, it } from 'bun:test';
import { createMcpServer } from '../src/mcp/server';
import { VERITY_TOOLS, findTool } from '../src/mcp/tools';
import { fileURLToPath } from 'node:url';

describe('verification MCP surface', () => {
  it('registers only the current product tools', () => {
    expect(VERITY_TOOLS.map((tool) => tool.name).sort()).toEqual([
      'verity_check', 'verity_discover', 'verity_verify',
    ]);
    expect(createMcpServer()).toBeDefined();
    for (const name of [
      'verity_contract_check', 'verity_gate_evaluate', 'verity_init', 'verity_source_inspect', 'verity_scaffold_contract',
      'verity_project_discover', 'verity_test_discover', 'verity_link', 'verity_status',
      'verity_diff', 'verity_reconcile_diff', 'verity_preflight', 'verity_sync_manifest', 'verity_find', 'unknown_tool',
    ]) {
      expect(findTool(name)).toBeUndefined();
    }
    expect(findTool('verity_check')?.inputSchema.required).toEqual(['filePath']);
  });

  it('returns explicit errors for missing contracts and malformed arguments', async () => {
    const contract = await findTool('verity_check')!.handler({ filePath: '' });
    expect(contract.isError).toBe(true);
    const malformed = await findTool('verity_check')!.handler({ filePath: { nested: 'path' } });
    expect(malformed.isError).toBe(true);
    expect(malformed.content[0].text).toContain("Argument 'filePath' must be a non-empty string.");
    const malformedFilter = await findTool('verity_discover')!.handler({ featureId: '' });
    expect(malformedFilter.isError).toBe(true);
    expect(malformedFilter.content[0].text).toContain("Argument 'featureId' must be a non-empty string.");
  });

  it('keeps stdio stdout parseable as JSON-RPC and sends startup diagnostics to stderr', async () => {
    const entry = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
    const child = Bun.spawn([process.execPath, entry, 'mcp'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const stdoutPromise = new Response(child.stdout).text();
    const stderrPromise = new Response(child.stderr).text();
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'verity-mcp-surface-test', version: '1.0.0' },
      },
    })}\n`);
    child.stdin.end();
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, stdoutPromise, stderrPromise]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain('starting in stdio mode');
    const frames = stdout.trim().split('\n').map((line) => JSON.parse(line));
    expect(frames.some((frame) => frame.id === 1 && frame.result?.serverInfo?.name === 'verity-mcp')).toBe(true);
  });
});
