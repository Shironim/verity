import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import type { FeatureContract } from '../contracts/types';
import type { ContractCatalog } from '../contracts/catalog';
import { analyzeDocumentZonesSafe, computeDocumentDiff, type AdvisorySignal, type ContractDocumentDiff } from '../contracts/diff';
import { getDocBaselines, openVerityDbReadOnly, verityDbPath, type DocBaselineRecord } from '../storage/db';
import type { AssessmentReasonCode } from '../results';
import { checkedContractPath, loadLatestEvidence, type LatestEvidenceMdChange } from './evidence-store';
import { sameExecutionContext, executionContext, type ExecutionContext } from './context';
import { buildVerificationInputs, readBoundedWorkspaceFile } from './inputs';
import { readVerificationConfig } from './config';
import type { EvidenceFreshness, VerificationRunEvidence, VerificationConfig, VerificationDiagnostic } from './types';

interface EvidenceAssessment {
  evidence?: VerificationRunEvidence;
  freshness: EvidenceFreshness;
  reasonCodes: AssessmentReasonCode[];
  mdChanges?: LatestEvidenceMdChange[];
  changedPaths?: string[];
  staleReasons?: string[];
}

async function compareEvidence(root: string, parsed: VerificationRunEvidence, contractRevision: string | number,
  requiredInputPaths: string[], context?: ExecutionContext): Promise<EvidenceAssessment> {
  const invalid: EvidenceAssessment = { freshness: 'INVALID', reasonCodes: ['EVIDENCE_INVALID'] };
  const stale = (evidence: VerificationRunEvidence, staleReasons: string[], mdChanges?: LatestEvidenceMdChange[]): EvidenceAssessment => ({
    evidence, freshness: 'STALE', reasonCodes: ['EVIDENCE_STALE'], staleReasons, mdChanges,
  });
  try {
    if (parsed.contract_revision !== contractRevision) return stale(parsed, ['CONTRACT_REVISION_MISMATCH']);
    if (!sameExecutionContext(parsed.execution_context, context)) return stale(parsed, ['EXECUTION_CONTEXT_CHANGED']);
    const snapshot = parsed.input_snapshot;
    if (!snapshot) return { ...invalid, evidence: parsed };
    if (!snapshot.complete || snapshot.changed_paths.length || snapshot.unavailable_paths.length) return stale(parsed, ['SNAPSHOT_INCOMPLETE']);
    if (requiredInputPaths.some((path) => !snapshot.paths.includes(path))) return stale(parsed, ['INPUT_SCOPE_CHANGED']);
    const changedPaths: string[] = [];
    let totalBytes = 0;
    let isStale = false;
    const mdChanges: LatestEvidenceMdChange[] = [];
    for (const path of snapshot.paths) {
      let absolute: string;
      let info: Stats;
      try {
        absolute = await checkedContractPath(root, path);
        info = await lstat(absolute);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          isStale = true;
          changedPaths.push(path);
          continue;
        }
        return { ...invalid, evidence: parsed };
      }
      totalBytes += info.size;
      if (info.size > 5_000_000 || totalBytes > 50_000_000) {
        isStale = true;
        continue;
      }
      let fileBytes: Buffer;
      try {
        fileBytes = await readBoundedWorkspaceFile(absolute, root, 5_000_000);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          isStale = true;
          changedPaths.push(path);
          continue;
        }
        return { ...invalid, evidence: parsed };
      }
      const hash = createHash('sha256').update(fileBytes).digest('hex');
      if (snapshot.after_sha256[path] !== hash || snapshot.before_sha256[path] !== hash) {
        changedPaths.push(path);
        const recordedMd = parsed.md_snapshots?.[path];
        if (recordedMd && snapshot.after_sha256[path] === snapshot.before_sha256[path]) {
          const analyzed = analyzeDocumentZonesSafe(recordedMd.kind, fileBytes.toString('utf8'));
          if (!analyzed.ok) {
            isStale = true;
            mdChanges.push({
              path,
              kind: recordedMd.kind,
              classification: 'NORMATIVE_CHANGED',
              recorded: recordedMd,
              parseError: analyzed.error,
            });
          } else if (analyzed.analysis.normative_sha256 !== recordedMd.normative_sha256) {
            isStale = true;
            mdChanges.push({
              path,
              kind: recordedMd.kind,
              classification: 'NORMATIVE_CHANGED',
              recorded: recordedMd,
              current: analyzed.analysis,
            });
          } else {
            mdChanges.push({
              path,
              kind: recordedMd.kind,
              classification: analyzed.analysis.context_sha256 !== recordedMd.context_sha256
                ? 'CONTEXT_PROSE_CHANGED'
                : 'FORMAT_ONLY_CHANGED',
              recorded: recordedMd,
              current: analyzed.analysis,
            });
          }
        } else {
          isStale = true;
        }
      }
    }
    if (isStale) return { ...stale(parsed, ['INPUT_FILES_CHANGED'], mdChanges), changedPaths };
    return { evidence: parsed, freshness: 'CURRENT', changedPaths, reasonCodes: [], ...(mdChanges.length > 0 ? { mdChanges } : {}) };
  } catch { return { ...invalid, evidence: parsed }; }
}

export async function describeDocumentChanges(root: string, contract: FeatureContract, contractPath: string, latest: EvidenceAssessment) {
  const diagnostics: VerificationDiagnostic[] = [];
  let docBaselines: DocBaselineRecord[] = [];
  const dbPath = verityDbPath(root);
  let db: ReturnType<typeof openVerityDbReadOnly>;
  try {
    if (existsSync(dbPath) && (await lstat(dbPath)).isSymbolicLink()) throw new Error('Database is a symbolic link.');
    db = openVerityDbReadOnly(root);
    if (db) docBaselines = getDocBaselines(db, contract.feature_id);
    else if (existsSync(dbPath)) throw new Error('Database could not be opened.');
  } catch (error) {
    diagnostics.push({ code: 'INDEX_UNAVAILABLE', message: error instanceof Error ? error.message : 'Document baseline index unavailable.' });
  } finally { db?.close(); }
  const documentDiffsByPath = new Map<string, ContractDocumentDiff>();
  const advisorySignals: AdvisorySignal[] = [];
  const baselineByPath = new Map<string, DocBaselineRecord>();
  for (const row of docBaselines) {
    if (createHash('sha256').update(row.baseline_text).digest('hex') === row.raw_sha256) {
      baselineByPath.set(row.file_path, row);
    }
  }

  const readSafeMdText = async (relPath: string): Promise<string | null> => {
    try {
      const abs = await checkedContractPath(root, relPath);
      const bytes = await readBoundedWorkspaceFile(abs, root, 2_000_000);
      return bytes.toString('utf8');
    } catch {
      return null;
    }
  };

  for (const mdChange of latest.mdChanges ?? []) {
    if (mdChange.classification === 'FORMAT_ONLY_CHANGED') continue;
    const baseline = baselineByPath.get(mdChange.path);
    const currentText = await readSafeMdText(mdChange.path);
    if (baseline && baseline.raw_sha256 === mdChange.recorded.raw_sha256 && currentText !== null) {
      const diff = computeDocumentDiff(mdChange.path, mdChange.kind, baseline.baseline_text, currentText);
      documentDiffsByPath.set(mdChange.path, diff);
    } else {
      documentDiffsByPath.set(mdChange.path, {
        file_path: mdChange.path,
        doc_kind: mdChange.kind,
        classification: mdChange.classification,
        normative_changed: mdChange.classification === 'NORMATIVE_CHANGED',
        context_changed: mdChange.classification === 'CONTEXT_PROSE_CHANGED',
        requires_reverification: mdChange.classification === 'NORMATIVE_CHANGED',
        changed_sections: [],
        baseline_text_unavailable: true,
      });
    }
  }

  for (const [path, baseline] of baselineByPath.entries()) {
    if (documentDiffsByPath.has(path)) continue;
    const recordedSnapshot = latest.evidence?.md_snapshots?.[path];
    if (!recordedSnapshot || recordedSnapshot.raw_sha256 !== baseline.raw_sha256) continue;
    const currentText = await readSafeMdText(path);
    if (currentText === null) {
      documentDiffsByPath.set(path, {
        file_path: path,
        doc_kind: baseline.doc_kind,
        classification: 'NORMATIVE_CHANGED',
        normative_changed: true,
        context_changed: false,
        requires_reverification: true,
        changed_sections: [{ section: baseline.doc_kind === 'contract' ? 'YAML Frontmatter' : 'Domain YAML', zone: 'normative', added: [], removed: ['<file missing or unreadable>'] }],
      });
      continue;
    }
    if (createHash('sha256').update(currentText).digest('hex') === baseline.raw_sha256) continue;
    const diff = computeDocumentDiff(path, baseline.doc_kind, baseline.baseline_text, currentText);
    if (diff.classification !== 'FORMAT_ONLY_CHANGED') {
      documentDiffsByPath.set(path, diff);
    }
  }

  const contractRel = relative(root, contractPath).split(sep).join('/');
  const liveContractText = await readSafeMdText(contractRel);
  if (liveContractText !== null) {
    const analyzedLive = analyzeDocumentZonesSafe('contract', liveContractText);
    if (analyzedLive.ok && analyzedLive.analysis.notes_in_normative_sections.length > 0) {
      const sectionNames = analyzedLive.analysis.notes_in_normative_sections.map((n) => n.section).join(', ');
      advisorySignals.push({
        code: 'SECTION_NOTES_OUTSIDE_TABLE',
        path: contractRel,
        message: `Non-table prose or bullet notes found under normative section(s) (${sectionNames}); review whether any implied rule should be promoted to the table.`,
      });
    }
  }

  const documentDiffs = [...documentDiffsByPath.values()].sort((a, b) => a.file_path.localeCompare(b.file_path));
  for (const diff of documentDiffs) {
    if (diff.classification === 'CONTEXT_PROSE_CHANGED') {
      advisorySignals.push({
        code: 'PROSE_CONTEXT_CHANGED',
        path: diff.file_path,
        message: `Non-normative context in '${diff.file_path}' changed since the verified baseline without modifying normative rules; inspect document_diffs to confirm no implicit rule needs table promotion.`,
      });
    }
  }

  return { documentDiffs, advisorySignals, diagnostics };
}

export async function assessFeatureEvidence(root: string, contractPath: string, contract: FeatureContract, catalog: ContractCatalog) {
  let settings: VerificationConfig | undefined;
  const configReasons: AssessmentReasonCode[] = [];
  try { settings = await readVerificationConfig(root); }
  catch (error) { configReasons.push((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'RUNNER_CONFIG_MISSING' : 'RUNNER_CONFIG_INVALID'); }
  const scope = await buildVerificationInputs(root, contractPath, contract, catalog, settings);
  const selected = await loadLatestEvidence(root, contract.feature_id, contractPath);
  const latest: EvidenceAssessment = typeof selected === 'string'
    ? { freshness: selected, reasonCodes: [selected === 'NOT_RUN' ? 'EVIDENCE_MISSING' : 'EVIDENCE_INVALID'] }
    : await compareEvidence(root, selected, contract.revision, scope.paths, settings ? executionContext(settings) : undefined);
  const changed = new Set(latest.changedPaths ?? []);
  const dependencies = latest.evidence?.dependency_files ?? [...scope.graph.nodes.values()]
    .filter((node) => node.role === 'transitive_dep')
    .map((node) => ({ path: node.file_path, imported_by: node.imported_by, hop: node.hop_distance }));
  const changedTransitiveFiles = dependencies.filter((node) => changed.has(node.path))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const reasonCodes = new Set([...latest.reasonCodes, ...configReasons]);
  if (changedTransitiveFiles.length) reasonCodes.add('TRANSITIVE_DEPENDENCY_CHANGED');
  if (scope.graph.diagnostics.some((item) => item.blocking)) {
    reasonCodes.add('DISCOVERY_INCOMPLETE');
    if (latest.freshness === 'CURRENT') {
      latest.freshness = 'STALE';
      reasonCodes.add('EVIDENCE_STALE');
      latest.staleReasons = [...(latest.staleReasons ?? []), 'DISCOVERY_INCOMPLETE'];
    }
  }
  const documents = await describeDocumentChanges(root, contract, contractPath, latest);
  return { ...latest, reasonCodes: [...reasonCodes], ...documents, changedTransitiveFiles, settings, scope };
}
