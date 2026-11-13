import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function hasSymlinkSegment(rootDir: string, absPath: string): Promise<boolean> {
  return (async () => {
    const rel = relative(rootDir, absPath);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    let cursor = rootDir;
    for (const part of rel.split(sep).filter(Boolean)) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) return true;
    }
    return false;
  })();
}

export async function readBoundedWorkspaceFile(path: string, root: string, maxBytes: number): Promise<Buffer> {
  const expectedPath = await realpath(path);
  if (isAbsolute(relative(root, expectedPath)) || relative(root, expectedPath).split(sep).includes('..')) throw new Error('Input file resolves outside its allowed root.');
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Expected a regular file.');
    if (info.size > maxBytes) throw new Error(`Input file exceeds its ${maxBytes}-byte limit.`);
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const result = await file.read(buffer, offset, buffer.byteLength - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const finalInfo = await file.stat();
    const actualPath = await realpath(path);
    if (offset !== info.size || finalInfo.size !== info.size || actualPath !== expectedPath) {
      throw new Error('Input file changed while it was being fingerprinted.');
    }
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}
