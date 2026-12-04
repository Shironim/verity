import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const tests = resolve(root, 'tests');
const files = readdirSync(tests, { recursive: true })
  .filter((path) => typeof path === 'string' && path.endsWith('.test.ts'))
  .sort()
  .map((path) => resolve(tests, path as string));
const result = spawnSync(process.execPath, ['test', ...files, ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
