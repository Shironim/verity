import { rmSync } from 'node:fs';
import { join } from 'node:path';

rmSync(join(import.meta.dir, '../dist/types'), { recursive: true, force: true });
