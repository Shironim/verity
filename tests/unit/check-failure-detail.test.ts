import { describe, expect, test } from 'bun:test';
import { extractCheckFailureDetail } from '../../src/core/verification/checks';

describe('extractCheckFailureDetail', () => {
  test('prioritizes error lines and summary over trailing warning noise', () => {
    const warnings = Array.from(
      { length: 40 },
      (_, i) => `  ${i + 1}:5  warning  Unexpected any  @typescript-eslint/no-explicit-any`,
    ).join('\n');
    const stdout = [
      '/repo/src/critical.ts',
      '  12:3  error  Missing return type  @typescript-eslint/explicit-function-return-type',
      '',
      '/repo/sdk/src/noisy.ts',
      warnings,
      '',
      '✖ 41 problems (1 error, 40 warnings)',
    ].join('\n');

    const detail = extractCheckFailureDetail(stdout, '', 400);
    expect(detail).toContain('/repo/src/critical.ts');
    expect(detail).toContain('12:3  error  Missing return type');
    expect(detail).toContain('✖ 41 problems (1 error, 40 warnings)');
  });
});
