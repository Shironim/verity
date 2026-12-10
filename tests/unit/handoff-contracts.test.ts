import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJUnitLayer } from '../../src/core/verification/junit';

test.each([
  ['<testcase name="skip"><skipped/></testcase>', 'UNKNOWN', 0, 0, 1],
  ['<testcase name="skip"><skipped/></testcase><testcase name="ok"/>', 'PASS', 1, 1, 1],
  ['<testcase name="bad"><failure/></testcase>', 'FAIL', 1, 0, 0],
  ['', 'UNKNOWN', undefined, undefined, undefined],
])('JUnit execution evidence for %s', async (cases, status, executed, passed, skipped) => {
  const dir = await mkdtemp(join(tmpdir(), 'verity-junit-'));
  try {
    const xml = JSON.stringify('<testsuite>' + cases + '</testsuite>');
    const result = await runJUnitLayer(dir, {
      command: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], ' + xml + ')', '{junit_report}'],
      timeout_ms: 5000,
      cwd: dir,
      env: {},
      config_sha256: '0'.repeat(64),
    });
    expect(result.status).toBe(status);
    expect(result.metadata?.executed_cases).toBe(executed);
    expect(result.metadata?.passed_cases).toBe(passed);
    expect(result.metadata?.skipped_cases).toBe(skipped);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
