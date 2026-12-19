import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sanitizeErrorMessage, VerityTelemetry } from '../../src/core/telemetry/telemetry';

describe('VerityTelemetry redaction and test isolation', () => {
  test('isolates VERITY_LOG_PATH outside the repository during bun test', () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    const logPath = process.env.VERITY_LOG_PATH ?? '';
    expect(logPath.length).toBeGreaterThan(0);
    expect(logPath.startsWith(repoRoot)).toBe(false);
  });

  test('sanitizeErrorMessage masks bearer tokens, credentials, and URL passwords while preserving diagnostics', () => {
    const raw =
      'INVALID_ARGUMENT at src/mcp/server.ts:42 auth=Bearer eyJhbGciOiJIUzI1NiJ9.abc api_key=sk-live-12345 password=mySecretValue postgres://admin:s3cr3t@db.local:5432/app';
    const sanitized = sanitizeErrorMessage(raw);
    expect(sanitized).toContain('INVALID_ARGUMENT at src/mcp/server.ts:42');
    expect(sanitized).toContain('Bearer [REDACTED]');
    expect(sanitized).toContain('api_key=[REDACTED]');
    expect(sanitized).toContain('password=[REDACTED]');
    expect(sanitized).toContain('postgres://admin:[REDACTED]@db.local:5432/app');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9.abc');
    expect(sanitized).not.toContain('sk-live-12345');
    expect(sanitized).not.toContain('mySecretValue');
    expect(sanitized).not.toContain('s3cr3t');
  });

  test('recordToolResponse writes sanitized error messages to the isolated test log', () => {
    const logPath = process.env.VERITY_LOG_PATH!;
    VerityTelemetry.recordToolResponse(
      {
        tool: 'verity_verify',
        durationMs: 1,
        workspaceRoot: resolve(import.meta.dir, '../..'),
        errorCode: 'INVALID_ARGUMENT',
        errorMessage: 'Bad token Bearer secret-tok-999',
      },
      { isError: true, content: [{ type: 'text', text: 'error' }] }
    );
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]!);
    expect(last.error.message).toBe('Bad token Bearer [REDACTED]');
  });

  test('withTrace propagates trace_id across async boundaries into logged events', async () => {
    const logPath = process.env.VERITY_LOG_PATH!;
    await VerityTelemetry.withTrace('trace-phase3-001', async () => {
      await Promise.resolve();
      expect(VerityTelemetry.getActiveTraceId()).toBe('trace-phase3-001');
      VerityTelemetry.recordToolResponse(
        {
          tool: 'verity_plan',
          durationMs: 2,
          workspaceRoot: resolve(import.meta.dir, '../..'),
        },
        { content: [{ type: 'text', text: '{}' }] }
      );
    });
    expect(VerityTelemetry.getActiveTraceId()).toBeUndefined();
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]!);
    expect(last.trace_id).toBe('trace-phase3-001');
  });
});
