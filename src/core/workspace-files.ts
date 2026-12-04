import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function normalizeWorkspaceRelPath(rootDir: string, targetPath: string): string {
  const abs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootDir, targetPath);
  return relative(rootDir, abs).split(sep).join('/');
}

/**
 * Checks every existing path segment under `rootDir` for symbolic links.
 * Returns `true` if a symlink is found or if `absPath` escapes `rootDir`.
 */
export async function hasSymlinkSegment(rootDir: string, absPath: string): Promise<boolean> {
  const rel = relative(rootDir, absPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return true;
  if (!rel) return (await lstat(rootDir)).isSymbolicLink();

  let cursor = rootDir;
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part);
    try {
      if ((await lstat(cursor)).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

export async function readBoundedWorkspaceFile(path: string, root: string, maxBytes: number): Promise<Buffer> {
  if (await hasSymlinkSegment(root, path)) {
    throw new Error('Input file path must not contain a symbolic link or escape the workspace.');
  }
  const expectedPath = await realpath(path);
  if (!isWithin(root, expectedPath)) {
    throw new Error('Input file resolves outside its allowed root.');
  }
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
