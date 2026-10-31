import { extname } from 'node:path';

export interface TreeSitterCapability {
  language: string;
  grammar: string;
  extractor: 'typescript-javascript' | 'python' | null;
}

const CAPABILITIES: Record<string, TreeSitterCapability> = {
  '.ts': { language: 'typescript', grammar: 'typescript', extractor: 'typescript-javascript' },
  '.mts': { language: 'typescript', grammar: 'typescript', extractor: 'typescript-javascript' },
  '.cts': { language: 'typescript', grammar: 'typescript', extractor: 'typescript-javascript' },
  '.tsx': { language: 'typescript', grammar: 'tsx', extractor: 'typescript-javascript' },
  '.js': { language: 'javascript', grammar: 'javascript', extractor: 'typescript-javascript' },
  '.mjs': { language: 'javascript', grammar: 'javascript', extractor: 'typescript-javascript' },
  '.cjs': { language: 'javascript', grammar: 'javascript', extractor: 'typescript-javascript' },
  '.jsx': { language: 'javascript', grammar: 'javascript', extractor: 'typescript-javascript' },
  '.php': { language: 'php', grammar: 'php', extractor: null },
  '.py': { language: 'python', grammar: 'python', extractor: 'python' },
  '.go': { language: 'go', grammar: 'go', extractor: null },
  '.rs': { language: 'rust', grammar: 'rust', extractor: null },
  '.java': { language: 'java', grammar: 'java', extractor: null },
  '.cs': { language: 'csharp', grammar: 'c_sharp', extractor: null },
  '.rb': { language: 'ruby', grammar: 'ruby', extractor: null },
};

export function getTreeSitterCapability(filePath: string): TreeSitterCapability | null {
  return CAPABILITIES[extname(filePath).toLowerCase()] ?? null;
}

export function listTreeSitterCapabilities(): TreeSitterCapability[] {
  return Object.values(CAPABILITIES).map((capability) => ({ ...capability }));
}
