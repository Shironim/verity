import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyChangedFiles } from '../../src/core/foundation/git-diff';
import { VerityTelemetry } from '../../src/core/telemetry/telemetry';

describe('Frontend diff buckets and .verity/.gitignore generation', () => {
  test('classifies frontend TS/JS files under UI paths into ui_files', () => {
    const buckets = classifyChangedFiles([
      { path: 'web/ui/mantine-ui/src/api/api.ts', status: 'M', added_lines: 1, removed_lines: 1 },
      { path: 'promql/engine.go', status: 'M', added_lines: 2, removed_lines: 0 },
      { path: 'src/server/handler.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);

    expect(buckets.ui_files).toEqual(['web/ui/mantine-ui/src/api/api.ts']);
    expect(buckets.backend_files).toContain('promql/engine.go');
    expect(buckets.backend_files).toContain('src/server/handler.ts');
    expect(buckets.backend_files).not.toContain('web/ui/mantine-ui/src/api/api.ts');
    expect(buckets.ui_files).not.toContain('promql/engine.go');
    expect(buckets.ui_files).not.toContain('src/server/handler.ts');
  });

  test('excludes Angular frontend components from backend_files while keeping API routes', () => {
    const buckets = classifyChangedFiles([
      {
        path: 'frontend/src/app/product-details/product-details.component.ts',
        status: 'M',
        added_lines: 3,
        removed_lines: 1,
      },
      { path: 'frontend/src/pages/api/users.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);

    expect(buckets.ui_files).toContain('frontend/src/app/product-details/product-details.component.ts');
    expect(buckets.backend_files).not.toContain('frontend/src/app/product-details/product-details.component.ts');
    expect(buckets.backend_files).toContain('frontend/src/pages/api/users.ts');
  });

  test('auto-creates .verity/.gitignore ignoring runtime files while keeping invariants.yml trackable', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'verity-gitignore-'));
    const prevEnv = process.env.VERITY_LOG_PATH;
    try {
      mkdirSync(join(tmp, '.verity'), { recursive: true });
      delete process.env.VERITY_LOG_PATH;
      VerityTelemetry.recordToolResponse(
        {
          tool: 'verity_verify',
          durationMs: 10,
          workspaceRoot: tmp,
        },
        { content: [{ type: 'text', text: 'ok' }] },
      );

      const gitignore = join(tmp, '.verity', '.gitignore');
      expect(existsSync(gitignore)).toBe(true);
      const content = readFileSync(gitignore, 'utf8');
      expect(content).toContain('*');
      expect(content).toContain('!invariants.yml');
      expect(content).toContain('!config.yml');
    } finally {
      if (prevEnv === undefined) delete process.env.VERITY_LOG_PATH;
      else process.env.VERITY_LOG_PATH = prevEnv;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
