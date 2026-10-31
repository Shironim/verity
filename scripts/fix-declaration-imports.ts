import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

const declarationsRoot = join(import.meta.dir, '../dist/types');

function declarationFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? declarationFiles(path) : path.endsWith('.d.ts') ? [path] : [];
  });
}

for (const path of declarationFiles(declarationsRoot)) {
  const source = readFileSync(path, 'utf8');
  const fixed = source.replace(/((?:from\s+|import\s*)['"])(\.\.?\/[^'"]+)(['"])/g, (_whole, prefix: string, specifier: string, suffix: string) => {
    if (extname(specifier)) return `${prefix}${specifier}${suffix}`;
    const resolved = resolve(dirname(path), specifier);
    const outputSpecifier = statSync(`${resolved}.d.ts`, { throwIfNoEntry: false })?.isFile()
      ? `${specifier}.js`
      : statSync(join(resolved, 'index.d.ts'), { throwIfNoEntry: false })?.isFile()
        ? `${specifier}/index.js`
        : `${specifier}.js`;
    return `${prefix}${outputSpecifier}${suffix}`;
  });
  if (fixed !== source) writeFileSync(path, fixed);
}
