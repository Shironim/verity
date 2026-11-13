import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceFreshness, VerificationStatus } from '../verification/types';

export interface FeatureRecord {
  feature_id: string;
  contract_path: string;
  revision: string | number;
  status: VerificationStatus;
  contract_sha256: string;
  last_verified_at?: string;
  freshness_status: EvidenceFreshness;
}

export interface FeatureFileRecord {
  feature_id: string;
  file_path: string;
  role: 'key_file' | 'transitive_dep' | 'test_file' | 'domain_rule';
  hop_distance: number;
  imported_by?: string;
  content_sha256: string;
  mtime_ms: number;
}

export interface VerificationRunRecord {
  execution_id: string;
  feature_id: string;
  contract_revision: string | number;
  status: VerificationStatus;
  business_status: VerificationStatus;
  started_at?: string;
  completed_at: string;
  evidence_path: string;
}

export interface DocBaselineRecord {
  feature_id: string;
  file_path: string;
  doc_kind: 'contract' | 'domain';
  raw_sha256: string;
  normative_sha256: string;
  context_sha256: string;
  baseline_text: string;
  updated_at: string;
}

export function verityDbPath(rootDir: string): string {
  return join(rootDir, '.verity', 'verity.db');
}

export function openVerityDbReadOnly(rootDir: string): Database | undefined {
  const dbPath = verityDbPath(rootDir);
  if (!existsSync(dbPath)) return undefined;
  try {
    return new Database(dbPath, { readonly: true });
  } catch {
    return undefined;
  }
}

export function openVerityDb(rootDir: string): Database {
  const verityDir = join(rootDir, '.verity');
  if (!existsSync(verityDir)) {
    mkdirSync(verityDir, { recursive: true });
  }
  const dbPath = join(verityDir, 'verity.db');
  const db = new Database(dbPath);

  try {
    db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS features (
      feature_id TEXT PRIMARY KEY,
      contract_path TEXT NOT NULL,
      revision TEXT NOT NULL,
      status TEXT NOT NULL,
      contract_sha256 TEXT NOT NULL,
      last_verified_at TEXT,
      freshness_status TEXT NOT NULL DEFAULT 'NOT_RUN'
    );

    CREATE TABLE IF NOT EXISTS feature_files (
      feature_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      role TEXT NOT NULL,
      hop_distance INTEGER NOT NULL DEFAULT 0,
      imported_by TEXT,
      content_sha256 TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (feature_id, file_path),
      FOREIGN KEY (feature_id) REFERENCES features(feature_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_feature_files_path ON feature_files(file_path);

    CREATE TABLE IF NOT EXISTS verification_runs (
      execution_id TEXT PRIMARY KEY,
      feature_id TEXT NOT NULL,
      contract_revision TEXT NOT NULL,
      status TEXT NOT NULL,
      business_status TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      evidence_path TEXT NOT NULL,
      FOREIGN KEY (feature_id) REFERENCES features(feature_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_verification_runs_feature ON verification_runs(feature_id, completed_at DESC);

    CREATE TABLE IF NOT EXISTS doc_baselines (
      feature_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      doc_kind TEXT NOT NULL,
      raw_sha256 TEXT NOT NULL,
      normative_sha256 TEXT NOT NULL,
      context_sha256 TEXT NOT NULL,
      baseline_text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (feature_id, file_path),
      FOREIGN KEY (feature_id) REFERENCES features(feature_id) ON DELETE CASCADE
    );
  `);

    db.transaction(() => {
      const columns = db.query('PRAGMA table_info(verification_runs)').all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'started_at')) db.exec("ALTER TABLE verification_runs ADD COLUMN started_at TEXT NOT NULL DEFAULT ''");
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function upsertFeature(db: Database, feature: FeatureRecord): void {
  const query = db.prepare(`
    INSERT INTO features (feature_id, contract_path, revision, status, contract_sha256, last_verified_at, freshness_status)
    VALUES ($feature_id, $contract_path, $revision, $status, $contract_sha256, $last_verified_at, $freshness_status)
    ON CONFLICT(feature_id) DO UPDATE SET
      contract_path = excluded.contract_path,
      revision = excluded.revision,
      status = excluded.status,
      contract_sha256 = excluded.contract_sha256,
      last_verified_at = coalesce(excluded.last_verified_at, features.last_verified_at),
      freshness_status = excluded.freshness_status
  `);
  query.run({
    $feature_id: feature.feature_id,
    $contract_path: feature.contract_path,
    $revision: String(feature.revision),
    $status: feature.status,
    $contract_sha256: feature.contract_sha256,
    $last_verified_at: feature.last_verified_at ?? null,
    $freshness_status: feature.freshness_status,
  });
}

export function getFeature(db: Database, featureId: string): FeatureRecord | undefined {
  const query = db.prepare('SELECT * FROM features WHERE feature_id = ?');
  return (query.get(featureId) as FeatureRecord) ?? undefined;
}

export function syncFeatureFiles(db: Database, featureId: string, files: FeatureFileRecord[]): void {
  const deleteQuery = db.prepare('DELETE FROM feature_files WHERE feature_id = ?');
  const insertQuery = db.prepare(`
    INSERT INTO feature_files (feature_id, file_path, role, hop_distance, imported_by, content_sha256, mtime_ms)
    VALUES ($feature_id, $file_path, $role, $hop_distance, $imported_by, $content_sha256, $mtime_ms)
  `);

  db.transaction(() => {
    deleteQuery.run(featureId);
    for (const file of files) {
      insertQuery.run({
        $feature_id: featureId,
        $file_path: file.file_path,
        $role: file.role,
        $hop_distance: file.hop_distance,
        $imported_by: file.imported_by ?? null,
        $content_sha256: file.content_sha256,
        $mtime_ms: file.mtime_ms,
      });
    }
  })();
}

export function getFeatureFiles(db: Database, featureId: string): FeatureFileRecord[] {
  const query = db.prepare('SELECT * FROM feature_files WHERE feature_id = ? ORDER BY hop_distance ASC, file_path ASC');
  return query.all(featureId) as FeatureFileRecord[];
}

export function recordVerificationRun(db: Database, run: VerificationRunRecord): void {
  const query = db.prepare(`
    INSERT INTO verification_runs (execution_id, feature_id, contract_revision, status, business_status, started_at, completed_at, evidence_path)
    VALUES ($execution_id, $feature_id, $contract_revision, $status, $business_status, $started_at, $completed_at, $evidence_path)
    ON CONFLICT(execution_id) DO UPDATE SET
      status = excluded.status,
      business_status = excluded.business_status,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at,
      evidence_path = excluded.evidence_path
  `);
  query.run({
    $execution_id: run.execution_id,
    $feature_id: run.feature_id,
    $contract_revision: String(run.contract_revision),
    $status: run.status,
    $business_status: run.business_status,
    $started_at: run.started_at ?? '',
    $completed_at: run.completed_at,
    $evidence_path: run.evidence_path,
  });
}

export function getLatestVerificationRun(db: Database, featureId: string): VerificationRunRecord | undefined {
  const query = db.prepare('SELECT * FROM verification_runs WHERE feature_id = ? ORDER BY completed_at DESC, started_at DESC, execution_id DESC LIMIT 1');
  return (query.get(featureId) as VerificationRunRecord) ?? undefined;
}

export function syncDocBaselines(db: Database, featureId: string, baselines: DocBaselineRecord[]): void {
  const deleteQuery = db.prepare('DELETE FROM doc_baselines WHERE feature_id = ?');
  const insertQuery = db.prepare(`
    INSERT INTO doc_baselines (feature_id, file_path, doc_kind, raw_sha256, normative_sha256, context_sha256, baseline_text, updated_at)
    VALUES ($feature_id, $file_path, $doc_kind, $raw_sha256, $normative_sha256, $context_sha256, $baseline_text, $updated_at)
  `);

  db.transaction(() => {
    deleteQuery.run(featureId);
    for (const row of baselines) {
      insertQuery.run({
        $feature_id: featureId,
        $file_path: row.file_path,
        $doc_kind: row.doc_kind,
        $raw_sha256: row.raw_sha256,
        $normative_sha256: row.normative_sha256,
        $context_sha256: row.context_sha256,
        $baseline_text: row.baseline_text,
        $updated_at: row.updated_at,
      });
    }
  })();
}

export function getDocBaselines(db: Database, featureId: string): DocBaselineRecord[] {
  try {
    const query = db.prepare('SELECT * FROM doc_baselines WHERE feature_id = ? ORDER BY file_path ASC');
    return query.all(featureId) as DocBaselineRecord[];
  } catch (error) {
    // Older .verity/verity.db opened read-only may predate doc_baselines.
    if (error instanceof Error && error.message.includes('no such table: doc_baselines')) return [];
    throw error;
  }
}
