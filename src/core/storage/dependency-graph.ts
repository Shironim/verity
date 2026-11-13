import { isWithin, hasSymlinkSegment, readBoundedWorkspaceFile } from '../workspace-files';
import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { moduleCandidates, loadWorkspaceAliases, importTargetBases } from '../parser/module-resolution';
import { analyzeSource } from '../parser/tree-sitter';

export interface FeatureDependencyNode {
  file_path: string;
  role: 'key_file' | 'transitive_dep';
  hop_distance: number;
  imported_by?: string;
  content_sha256: string;
  mtime_ms: number;
}

export interface DependencyDiagnostic {
  path: string;
  code: 'INPUT_UNAVAILABLE' | 'IMPORT_UNRESOLVED' | 'PARSER_PARTIAL' | 'HOP_LIMIT' | 'RESOURCE_LIMIT';
  specifier?: string;
  blocking: boolean;
}

export interface DependencyGraphResult {
  nodes: Map<string, FeatureDependencyNode>;
  diagnostics: DependencyDiagnostic[];
  truncated: boolean;
  config_paths: string[];
}

function normalizePath(root: string, path: string): string {
  const abs = isAbsolute(path) ? resolve(path) : resolve(root, path);
  return relative(root, abs).split(sep).join('/');
}

export async function resolveFeatureDependencyGraph(
  rootDir: string,
  keyFiles: string[],
  maxHops = 3,
): Promise<DependencyGraphResult> {
  const graph = new Map<string, FeatureDependencyNode>();
  const diagnostics: DependencyDiagnostic[] = [];
  let truncated = false;
  let totalBytes = 0;
  const queue: Array<{ relPath: string; hop: number }> = [];
  const aliases = await loadWorkspaceAliases(rootDir);

  for (const rawKeyFile of keyFiles) {
    const keyRel = normalizePath(rootDir, rawKeyFile);
    if (!keyRel || graph.has(keyRel)) continue;
    const absPath = resolve(rootDir, keyRel);
    try {
      if (!isWithin(rootDir, absPath) || await hasSymlinkSegment(rootDir, absPath)) throw new Error('Ineligible input');
      const fileLstat = await lstat(absPath);
      if (fileLstat.isSymbolicLink() || !fileLstat.isFile() || fileLstat.size > 5_000_000) throw new Error('Ineligible input');
      if (graph.size >= 500 || totalBytes + fileLstat.size > 50_000_000) { truncated = true; diagnostics.push({ path: keyRel, code: 'RESOURCE_LIMIT', blocking: true }); break; }
      const fileStat = await stat(absPath);
      const content = await readBoundedWorkspaceFile(absPath, rootDir, 5_000_000);
      totalBytes += content.byteLength;
      const sha256 = createHash('sha256').update(content).digest('hex');
      const node: FeatureDependencyNode = {
        file_path: keyRel,
        role: 'key_file',
        hop_distance: 0,
        content_sha256: sha256,
        mtime_ms: Math.round(fileStat.mtimeMs),
      };
      graph.set(keyRel, node);
      queue.push({ relPath: keyRel, hop: 0 });
    } catch {
      diagnostics.push({ path: keyRel, code: 'INPUT_UNAVAILABLE', blocking: true });
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    if (current.hop >= maxHops) {
      truncated = true;
      diagnostics.push({ path: current.relPath, code: 'HOP_LIMIT', blocking: false });
      continue;
    }

    const currentAbs = resolve(rootDir, current.relPath);
    let content: string;
    try {
      content = (await readBoundedWorkspaceFile(currentAbs, rootDir, 5_000_000)).toString('utf8');
    } catch {
      diagnostics.push({ path: current.relPath, code: 'INPUT_UNAVAILABLE', blocking: true });
      continue;
    }

    try {
      const analysis = await analyzeSource(current.relPath, content);
      if (analysis.status !== 'parsed' && !/\.(?:md|json|ya?ml|sql|txt)$/.test(current.relPath)) {
        diagnostics.push({ path: current.relPath, code: 'PARSER_PARTIAL', blocking: analysis.status === 'degraded' });
      } else if (!/\.[cm]?[jt]sx?$/.test(current.relPath) && analysis.status === 'parsed') {
        diagnostics.push({ path: current.relPath, code: 'PARSER_PARTIAL', blocking: false });
      }
      for (const item of new Map(analysis.imports.map((entry) => [entry.source, entry])).values()) {
        const targetBases = importTargetBases(rootDir, currentAbs, item.source, aliases);
        if (targetBases.length === 0) {
          if (item.source.startsWith('.') || item.source.startsWith('#')) diagnostics.push({ path: current.relPath, specifier: item.source, code: 'IMPORT_UNRESOLVED', blocking: true });
          continue;
        }

        let matched = false;
        for (const targetBase of targetBases) {
          if (matched) break;
          if (!isWithin(rootDir, targetBase)) continue;

          const candidates = moduleCandidates(targetBase);
          for (const candidate of candidates) {
            try {
              if (!isWithin(rootDir, candidate) || await hasSymlinkSegment(rootDir, candidate)) continue;
              const candLstat = await lstat(candidate);
              if (candLstat.isSymbolicLink() || !candLstat.isFile() || candLstat.size > 5_000_000) continue;

              const candRel = normalizePath(rootDir, candidate);
              if (candRel.split('/').includes('node_modules')) continue;
              if (!graph.has(candRel)) {
                if (graph.size >= 500 || totalBytes + candLstat.size > 50_000_000) { truncated = true; diagnostics.push({ path: candRel, code: 'RESOURCE_LIMIT', blocking: true }); break; }
                const candContent = await readBoundedWorkspaceFile(candidate, rootDir, 5_000_000);
                totalBytes += candContent.byteLength;
                const candStat = await stat(candidate);
                const sha256 = createHash('sha256').update(candContent).digest('hex');
                const node: FeatureDependencyNode = {
                  file_path: candRel,
                  role: 'transitive_dep',
                  hop_distance: current.hop + 1,
                  imported_by: current.relPath,
                  content_sha256: sha256,
                  mtime_ms: Math.round(candStat.mtimeMs),
                };
                graph.set(candRel, node);
                queue.push({ relPath: candRel, hop: current.hop + 1 });
              }
              matched = true;
              break; // Matched first eligible candidate for this import
            } catch {
              // Probing candidates
            }
          }
        }
        if (!matched && (item.source.startsWith('.') || item.source.startsWith('#') || aliases.paths.some((rule) => item.source.startsWith(rule.prefix)))) {
          diagnostics.push({ path: current.relPath, specifier: item.source, code: 'IMPORT_UNRESOLVED', blocking: true });
        }
      }
    } catch {
      diagnostics.push({ path: current.relPath, code: 'PARSER_PARTIAL', blocking: true });
    }
  }

  return { nodes: graph, diagnostics, truncated, config_paths: aliases.config_paths };
}

