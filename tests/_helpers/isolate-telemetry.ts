import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.VERITY_LOG_PATH) {
  const dir = mkdtempSync(join(tmpdir(), 'verity-test-telemetry-'));
  process.env.VERITY_LOG_PATH = join(dir, 'verity.log');
}
