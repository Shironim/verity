import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import type { FeatureContract } from '../contracts/types';
import { hasSymlinkSegment } from '../workspace-files';
import type { VerificationRunEvidence } from '../verification/types';
import type { FeatureDependencyNode } from './dependency-graph';
import {
  getLatestVerificationRun, openVerityDb, recordVerificationRun, syncDocBaselines, syncFeatureFiles,
  upsertFeature, verityDbPath, type DocBaselineRecord, type FeatureFileRecord, type FeatureRecord, type VerificationRunRecord,
} from './db';

export interface VerificationProjection {
  feature: FeatureRecord;
  files: FeatureFileRecord[];
  baselines: DocBaselineRecord[];
  run: VerificationRunRecord;
}

/** All feature projections belong to one execution; late writers may add history only. */
export function syncVerificationProjection(db: Database, projection: VerificationProjection): void {
  db.transaction(() => {
    const latest = getLatestVerificationRun(db, projection.feature.feature_id);
    const order = (run: VerificationRunRecord) => [run.completed_at, run.started_at ?? '', run.execution_id].join('\0');
    if (!latest || order(projection.run) >= order(latest)) {
      upsertFeature(db, projection.feature);
      syncFeatureFiles(db, projection.feature.feature_id, projection.files);
      if (projection.feature.freshness_status === 'CURRENT') syncDocBaselines(db, projection.feature.feature_id, projection.baselines);
    }
    recordVerificationRun(db, projection.run);
  }).immediate();
}

export async function indexVerificationEvidence(root: string, evidence: VerificationRunEvidence,
  graph: Map<string, FeatureDependencyNode> | undefined, contract: FeatureContract | undefined,
  domainPaths: string[], baselines: DocBaselineRecord[]): Promise<void> {
  if (!evidence.feature_id) return;
  const featureId = evidence.feature_id;
  const normalize = (path: string) => relative(root, resolve(root, path)).split(sep).join('/');
  const files = new Map<string, FeatureFileRecord>();
  const add = async (path: string, role: FeatureFileRecord['role'], hop = 0, importedBy?: string) => {
    const filePath = normalize(path);
    let mtime = 0;
    try { if (!await hasSymlinkSegment(root, resolve(root, filePath))) mtime = Math.round((await lstat(resolve(root, filePath))).mtimeMs); }
    catch { /* Missing inputs already make the execution snapshot incomplete. */ }
    files.set(filePath, { feature_id: featureId, file_path: filePath, role, hop_distance: hop, imported_by: importedBy,
      content_sha256: evidence.input_snapshot?.after_sha256[filePath] ?? '', mtime_ms: mtime });
  };
  for (const path of domainPaths) await add(path, 'domain_rule');
  for (const node of graph?.values() ?? []) await add(node.file_path, 'transitive_dep', node.hop_distance, node.imported_by);
  for (const path of contract?.implementation.test_files ?? []) await add(path, 'test_file');
  for (const path of contract?.implementation.key_files ?? []) await add(path, 'key_file');
  const notExecuted = evidence.reason_codes.some((code) => ['CONTRACT_INCOMPLETE', 'RUNNER_CONFIG_MISSING', 'RUNNER_CONFIG_INVALID', 'RUNNER_START_FAILED'].includes(code));
  const feature: FeatureRecord = {
    feature_id: featureId, contract_path: normalize(evidence.contract_path), revision: String(evidence.contract_revision ?? 1),
    status: evidence.status, contract_sha256: evidence.contract_snapshot?.sha256 ?? '', last_verified_at: evidence.completed_at,
    freshness_status: !evidence.input_snapshot?.complete || evidence.reason_codes.includes('INPUT_CHANGED_DURING_RUN') ? 'STALE' : notExecuted ? 'NOT_RUN' : 'CURRENT',
  };
  const dbPath = verityDbPath(root);
  if (existsSync(dbPath) && (await lstat(dbPath)).isSymbolicLink()) throw new Error('Verity database path must not be a symlink.');
  const db = openVerityDb(root);
  try {
    syncVerificationProjection(db, { feature, files: [...files.values()], baselines,
      run: { execution_id: evidence.execution_id, feature_id: featureId, contract_revision: feature.revision,
        status: evidence.status, business_status: evidence.business_status ?? 'UNKNOWN', started_at: evidence.started_at,
        completed_at: evidence.completed_at, evidence_path: evidence.evidence_path } });
  } finally { db.close(); }
}
