import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { getDocBaselines, getFeature, getFeatureFiles, getLatestVerificationRun, openVerityDb } from '../src/core/storage/db';
import { syncVerificationProjection, type VerificationProjection } from '../src/core/storage/projection';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
function projection(id: string, started: string): VerificationProjection {
  return {
    feature: { feature_id: 'feature', contract_path: 'feature.md', revision: id, status: 'PASS', contract_sha256: id, freshness_status: 'CURRENT' },
    files: [{ feature_id: 'feature', file_path: `${id}.ts`, role: 'key_file', hop_distance: 0, content_sha256: id, mtime_ms: 1 }],
    baselines: [{ feature_id: 'feature', file_path: 'feature.md', doc_kind: 'contract', raw_sha256: id, normative_sha256: id,
      context_sha256: id, baseline_text: id, updated_at: started }],
    run: { feature_id: 'feature', execution_id: id, contract_revision: id, status: 'PASS', business_status: 'PASS',
      started_at: started, completed_at: '2026-11-13T02:00:00.000Z', evidence_path: `${id}.json` },
  };
}
describe('atomic execution projections', () => {
  it('rolls back feature, file and document writes when the run insert fails', async () => {
    const root = await mkdtemp('/tmp/verity-projection-'); roots.push(root);
    const db = openVerityDb(root);
    try {
      syncVerificationProjection(db, projection('old', '2026-11-13T00:00:00.000Z'));
      db.exec("CREATE TRIGGER fail_run BEFORE INSERT ON verification_runs WHEN NEW.execution_id = 'new' BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END");
      expect(() => syncVerificationProjection(db, projection('new', '2026-11-13T01:00:00.000Z'))).toThrow('injected insert failure');
      expect(getFeature(db, 'feature')?.revision).toBe('old');
      expect(getFeatureFiles(db, 'feature').map((row) => row.file_path)).toEqual(['old.ts']);
      expect(getDocBaselines(db, 'feature')[0].baseline_text).toBe('old');
      expect(getLatestVerificationRun(db, 'feature')?.execution_id).toBe('old');
    } finally { db.close(); }
  });
  it('records late history without replacing a newer execution projection', async () => {
    const root = await mkdtemp('/tmp/verity-projection-'); roots.push(root);
    const db = openVerityDb(root);
    try {
      syncVerificationProjection(db, projection('new', '2026-11-13T01:00:00.000Z'));
      syncVerificationProjection(db, projection('old', '2026-11-13T00:00:00.000Z'));
      expect(getFeature(db, 'feature')?.revision).toBe('new');
      expect(getFeatureFiles(db, 'feature').map((row) => row.file_path)).toEqual(['new.ts']);
      expect(getDocBaselines(db, 'feature')[0].baseline_text).toBe('new');
      expect(getLatestVerificationRun(db, 'feature')?.execution_id).toBe('new');
      expect(db.query('SELECT COUNT(*) AS n FROM verification_runs').get()).toEqual({ n: 2 });
    } finally { db.close(); }
  });
});
