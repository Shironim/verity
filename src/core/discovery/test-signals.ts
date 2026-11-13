export function uniqueMatches(source: string, patterns: Array<[string, RegExp]>): string[] {
  const found: string[] = [];
  for (const [label, pattern] of patterns) if (pattern.test(source)) found.push(label);
  return found;
}

