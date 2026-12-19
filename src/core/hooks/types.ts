export const SUPPORTED_AGENTS = ['antigravity', 'claude-code', 'codex', 'opencode'] as const;
export type AgentTarget = typeof SUPPORTED_AGENTS[number];
