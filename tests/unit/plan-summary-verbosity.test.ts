import { describe, expect, test } from 'bun:test';
import { formatPlanReport } from '../../src/core/verification/formatters';

describe('formatPlanReport summary verbosity', () => {
  test('omits full flow arrays and preserves total_flows_count in summary mode', () => {
    const plan = {
      target_files: ['app/composables/useAnalytics.ts'],
      layers: [
        {
          engine: 'strata' as const,
          status: 'PASS' as const,
          duration_ms: 100,
          findings: [],
          limitations: [],
          metadata: {
            flows: [
              { file: 'app/a.vue', url: '/api/a' },
              { file: 'app/b.vue', url: '/api/b' },
            ],
          },
        },
      ],
    };
    const formatted = formatPlanReport(plan, 'summary');
    const meta = formatted.layers[0]?.metadata ?? {};
    expect(meta.flows).toBeUndefined();
    expect(meta.total_flows_count).toBe(2);
    expect(meta.flows_truncated).toBe(true);
  });
});
