import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverWorkspaceTests } from '../src/core/discovery';
import { evaluateContractGate, runVerification } from '../src/core/verification';
import { getFeature, getFeatureFiles, getLatestVerificationRun, openVerityDb, openVerityDbReadOnly } from '../src/core/storage/db';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; contractPath: string; keyPath: string; helperPath: string; utilPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'verity-transitive-'));
  roots.push(root);

  await mkdir(join(root, '.verity/contracts'), { recursive: true });
  await mkdir(join(root, '.verity/domains'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'tests'), { recursive: true });

  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'transitive-fixture' }));

  // Key file A imports helper B, which imports util C
  const utilPath = join(root, 'src/util.ts');
  await writeFile(utilPath, 'export function formatName(n: string) { return n.trim(); }');

  const helperPath = join(root, 'src/helper.ts');
  await writeFile(helperPath, 'import { formatName } from "./util";\nexport function compute(a: string) { return formatName(a).toUpperCase(); }');

  const keyPath = join(root, 'src/service.ts');
  await writeFile(keyPath, 'import { compute } from "./helper";\nexport function run(a: string) { return compute(a); }');

  await writeFile(join(root, 'tests/service.test.ts'), 'test("run", () => {});');

  const contractPath = join(root, '.verity/contracts/feature.md');
  const contractContent = `---
contract_schema: verity.feature.v2
feature_id: service.compute
domain: core-domain
owner: team
status: approved
approval_review:
  reviewer: lead
  reviewed_at: "2026-11-12T00:00:00.000Z"
  reference: docs/adr-01.md
revision: 1
scope:
  includes:
    - Service compute behavior.
  excludes: []
integrations:
  entry_points: []
  dependencies: []
  shared_rules: []
implementation:
  key_files:
    - src/service.ts
  test_files:
    - tests/service.test.ts
verifications:
  - id: VER-01
    covers_scenarios:
      - SCN-01
      - SCN-02
    kind: junit
    test_case_ids: ["Service::run"]
    required: true
---

# Service Compute

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| REQ-01 | Runs compute and returns formatted uppercase string. | spec-01.md |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| INV-01 | REQ-01 | Output must be trimmed uppercase. | On run |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | INV-01 | happy | Valid input "hello" | Returns "HELLO". |
| SCN-02 | INV-01 | unhappy | Empty string | Returns empty string. |
`;

  await writeFile(contractPath, contractContent);

  await writeFile(
    join(root, '.verity/domains/core.md'),
    `---\ndomain_schema: verity.domain.v1\ndomain_id: core-domain\nowner: team\nterms: []\nfeatures:\n  - service.compute\nshared_rules: []\n---\n`,
  );

  const runner = 'await Bun.write(process.argv[1], "<testsuites><testsuite><testcase classname=\\"Service\\" name=\\"run\\" /></testsuite></testsuites>");';
  await writeFile(
    join(root, '.verity/config.json'),
    JSON.stringify({ runner: { command: [process.execPath, '-e', runner, '{junit_report}'], timeout_ms: 5000 } }),
  );

  return { root, contractPath, keyPath, helperPath, utilPath };
}

describe('transitive dependency staleness & sqlite tracking', () => {
  it('detects changes in non-key files imported transitively (hop 1 and hop 2)', async () => {
    const { root, contractPath, helperPath, utilPath } = await fixture();

    // Initial run
    const execution = await runVerification(contractPath, root);
    expect(execution.status).toBe('PASS');
    expect(execution.business_status).toBe('PASS');

    // SQLite records should exist
    const db = openVerityDb(root);
    let files;
    let latestRun;
    try {
      files = getFeatureFiles(db, 'service.compute');
      latestRun = getLatestVerificationRun(db, 'service.compute');
    } finally {
      db.close();
    }
    expect(files.some((f) => f.file_path === 'src/service.ts' && f.role === 'key_file' && f.hop_distance === 0)).toBe(true);
    expect(files.some((f) => f.file_path === 'src/helper.ts' && f.role === 'transitive_dep' && f.hop_distance === 1)).toBe(true);
    expect(files.some((f) => f.file_path === 'src/util.ts' && f.role === 'transitive_dep' && f.hop_distance === 2)).toBe(true);
    expect(files.some((f) => f.file_path === 'tests/service.test.ts' && f.role === 'test_file' && f.mtime_ms > 0)).toBe(true);
    expect(files.some((f) => f.file_path === '.verity/domains/core.md' && f.role === 'domain_rule')).toBe(true);
    expect(latestRun?.status).toBe('PASS');

    // Initial gate check
    const initialGate = await evaluateContractGate(contractPath, root);
    expect(initialGate.gate).toBe('ALLOW');
    expect(initialGate.evidence_freshness).toBe('CURRENT');

    // Mutate hop-2 transitive file (src/util.ts)
    const originalUtil = await readFile(utilPath, 'utf8');
    try {
      await writeFile(utilPath, originalUtil + '\n// modified comment');

      // Read-only discovery must report STALE & TRANSITIVE_DEPENDENCY_CHANGED without mutating verity.db
      const discoverStale = await discoverWorkspaceTests(root);
      const discoverFeature = discoverStale.review_context.features.find((f) => f.business_context.feature_id === 'service.compute')!;
      expect(discoverFeature.freshness_status).toBe('STALE');
      expect(discoverFeature.reason_codes).toContain('EVIDENCE_STALE');
      expect(discoverFeature.reason_codes).toContain('TRANSITIVE_DEPENDENCY_CHANGED');
      expect(discoverFeature.changed_transitive_files).toEqual([
        { path: 'src/util.ts', imported_by: 'src/helper.ts', hop: 2 },
      ]);
      const roBeforeGate = openVerityDbReadOnly(root)!;
      try {
        expect(getFeature(roBeforeGate, 'service.compute')?.freshness_status).toBe('CURRENT');
      } finally {
        roBeforeGate.close();
      }

      const gateAfterUtilChange = await evaluateContractGate(contractPath, root);
      expect(gateAfterUtilChange.gate).toBe('BLOCK');
      expect(gateAfterUtilChange.evidence_freshness).toBe('STALE');
      expect(gateAfterUtilChange.reason_codes).toContain('TRANSITIVE_DEPENDENCY_CHANGED');
      expect(gateAfterUtilChange.changed_transitive_files).toEqual([
        { path: 'src/util.ts', imported_by: 'src/helper.ts', hop: 2 },
      ]);
    } finally {
      await writeFile(utilPath, originalUtil);
    }

    // Restoring util returns gate to CURRENT
    const gateRestored = await evaluateContractGate(contractPath, root);
    expect(gateRestored.gate).toBe('ALLOW');
    expect(gateRestored.evidence_freshness).toBe('CURRENT');

    // Mutate hop-1 transitive file (src/helper.ts)
    const originalHelper = await readFile(helperPath, 'utf8');
    try {
      await writeFile(helperPath, originalHelper + '\n// modified helper');

      const gateAfterHelperChange = await evaluateContractGate(contractPath, root);
      expect(gateAfterHelperChange.gate).toBe('BLOCK');
      expect(gateAfterHelperChange.evidence_freshness).toBe('STALE');
      expect(gateAfterHelperChange.reason_codes).toContain('TRANSITIVE_DEPENDENCY_CHANGED');
      expect(gateAfterHelperChange.changed_transitive_files).toEqual([
        { path: 'src/helper.ts', imported_by: 'src/service.ts', hop: 1 },
      ]);
    } finally {
      await writeFile(helperPath, originalHelper);
    }

    // Restoring helper returns gate to CURRENT
    const gateRestored2 = await evaluateContractGate(contractPath, root);
    expect(gateRestored2.gate).toBe('ALLOW');
    expect(gateRestored2.evidence_freshness).toBe('CURRENT');

    // Deleting transitive file reports STALE + TRANSITIVE_DEPENDENCY_CHANGED (never INVALID)
    await unlink(utilPath);
    const gateAfterDelete = await evaluateContractGate(contractPath, root);
    expect(gateAfterDelete.gate).toBe('BLOCK');
    expect(gateAfterDelete.evidence_freshness).toBe('STALE');
    expect(gateAfterDelete.reason_codes).toContain('TRANSITIVE_DEPENDENCY_CHANGED');
    expect(gateAfterDelete.changed_transitive_files).toEqual([
      { path: 'src/util.ts', imported_by: 'src/helper.ts', hop: 2 },
    ]);
  });

  it('persists string revisions, deduplicates test_files, keeps FAIL CURRENT, and tracks tsconfig aliases and re-exports', async () => {
    const { root, contractPath, helperPath, utilPath, keyPath } = await fixture();
    await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
        },
      },
    }));
    await writeFile(join(root, 'src/barrel.ts'), 'export { formatName } from "./util";');
    await writeFile(helperPath, 'export { formatName } from "./barrel";\nexport function compute(a: string) { return a.trim().toUpperCase(); }');
    await writeFile(keyPath, 'import { compute } from "@/helper";\nexport function run(a: string) { return compute(a); }');

    const rawContract = await readFile(contractPath, 'utf8');
    const updatedContract = rawContract
      .replace('revision: 1', 'revision: "v2"')
      .replace('    - tests/service.test.ts', '    - tests/service.test.ts\n    - ./tests/service.test.ts');
    await writeFile(contractPath, updatedContract);

    // First verify FAIL run records CURRENT freshness (inputs are current)
    const failingRunner = 'await Bun.write(process.argv[1], "<testsuites><testsuite><testcase classname=\\"Service\\" name=\\"run\\"><failure message=\\"boom\\"/></testcase></testsuite></testsuites>");';
    await writeFile(
      join(root, '.verity/config.json'),
      JSON.stringify({ runner: { command: [process.execPath, '-e', failingRunner, '{junit_report}'], timeout_ms: 5000 } }),
    );

    const failedRun = await runVerification(contractPath, root);
    expect(failedRun.status).toBe('FAIL');
    const db = openVerityDbReadOnly(root)!;
    try {
      const featureRow = getFeature(db, 'service.compute');
      expect(featureRow?.revision).toBe('v2');
      expect(featureRow?.freshness_status).toBe('CURRENT');
      const runRow = getLatestVerificationRun(db, 'service.compute');
      expect(runRow?.contract_revision).toBe('v2');
      const storedFiles = getFeatureFiles(db, 'service.compute');
      expect(storedFiles.filter((f) => f.file_path === 'tests/service.test.ts')).toHaveLength(1);
      expect(storedFiles.some((f) => f.file_path === 'src/barrel.ts' && f.role === 'transitive_dep' && f.hop_distance === 2)).toBe(true);
      expect(storedFiles.some((f) => f.file_path === 'src/util.ts' && f.role === 'transitive_dep' && f.hop_distance === 3)).toBe(true);
    } finally {
      db.close();
    }

    // Mutate hop-3 re-exported transitive file resolved via @/* alias + barrel re-export
    await writeFile(utilPath, (await readFile(utilPath, 'utf8')) + '\nexport const extra = 1;');
    const staleGate = await evaluateContractGate(contractPath, root);
    expect(staleGate.evidence_freshness).toBe('STALE');
    expect(staleGate.reason_codes).toContain('TRANSITIVE_DEPENDENCY_CHANGED');
    expect(staleGate.changed_transitive_files).toEqual([
      { path: 'src/util.ts', imported_by: 'src/barrel.ts', hop: 3 },
    ]);

    const dbAfterGate = openVerityDbReadOnly(root)!;
    try {
      // Gate reports live freshness without mutating the last indexed execution.
      expect(getFeature(dbAfterGate, 'service.compute')?.freshness_status).toBe('CURRENT');
    } finally {
      dbAfterGate.close();
    }
  });
});
