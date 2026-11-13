import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { inspectContractCompleteness } from './completeness';
import type { ContractDocumentDiff } from './diff';
import { readFeatureContract } from './reader';
import { inspectDeclaredTestFiles } from '../discovery/tests';
import { computeCandidateQualityWarnings, matchJUnitIdToTestCases } from '../discovery/review';
import { loadLatestEvidence } from '../verification/evidence-store';
import { describeDocumentChanges } from '../verification/freshness';
import type { VerificationDiagnostic } from '../verification/types';
import type { DiscoveredTestCase, DiscoveredTestSuite } from '../discovery/types';
import type { ContractIssue, FeatureContractCheck } from './types';

function inferWorkspaceRoot(contractFilePath: string): string {
  let cursor = dirname(resolve(contractFilePath));
  while (true) {
    if (
      existsSync(resolve(cursor, '.verity'))
      || existsSync(resolve(cursor, 'package.json'))
      || existsSync(resolve(cursor, '.git'))
    ) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const cwd = resolve(process.cwd());
  const rel = relative(cwd, contractFilePath);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return cwd;
  }
  return dirname(resolve(contractFilePath));
}

export function checkFeatureContractFile(
  filePath: string,
  rootDir: string = process.cwd()
): FeatureContractCheck {
  const { filePath: resolvedPath, contract } = readFeatureContract(filePath, rootDir);
  return {
    file_path: resolvedPath,
    contract,
    completeness: inspectContractCompleteness(contract),
    verification_status: 'NOT_RUN',
  };
}

export async function checkFeatureContractWithAudit(
  filePath: string,
  rootDir?: string,
): Promise<FeatureContractCheck> {
  const result = checkFeatureContractFile(filePath, rootDir ?? process.cwd());
  const warnings: ContractIssue[] = [];
  const documentDiffs: ContractDocumentDiff[] = [];
  const diagnostics: VerificationDiagnostic[] = [];

  try {
    const candidateRoot = rootDir ? resolve(rootDir) : inferWorkspaceRoot(result.file_path);
    const realRoot = await realpath(candidateRoot);
    const realContract = await realpath(result.file_path);
    const rel = relative(realRoot, realContract);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return result;
    }

    const selected = await loadLatestEvidence(realRoot, result.contract.feature_id, realContract);
    const documents = await describeDocumentChanges(realRoot, result.contract, realContract, {
      ...(typeof selected === 'string' ? {} : { evidence: selected }),
      freshness: typeof selected === 'string' ? selected : 'CURRENT', reasonCodes: [],
    });
    documentDiffs.push(...documents.documentDiffs);
    diagnostics.push(...documents.diagnostics);
    for (const signal of documents.advisorySignals) {
      warnings.push({ code: signal.code, entity_id: signal.code === 'SECTION_NOTES_OUTSIDE_TABLE' ? result.contract.feature_id : signal.path, message: signal.message });
    }
    for (const diff of documents.documentDiffs.filter((item) => item.requires_reverification)) {
      warnings.push({ code: 'EVIDENCE_STALE', entity_id: diff.file_path,
        message: `Normative rules in '${diff.file_path}' changed since the recorded baseline; re-verification is required.` });
    }

    const testFiles = result.contract.implementation.test_files;
    if (testFiles.length > 0) {
      const { files, diagnostics: testDiagnostics } = await inspectDeclaredTestFiles(realRoot, testFiles);
      if (testDiagnostics.length) diagnostics.push({ code: 'AUDIT_INCOMPLETE', message: testDiagnostics.map((item) => item.message).join('; ').slice(0, 1_000) });
      const candidates = files.flatMap((file) => file.cases);
      if (candidates.length > 0) {
        const suitesById = new Map<string, DiscoveredTestSuite>(
          files.flatMap((file) => file.suites.map((suite) => [suite.id, suite] as const)),
        );

        for (const scenario of result.contract.scenarios) {
          const junitIds = [...new Set(
            result.contract.verifications
              .filter((verifier) => verifier.covers_scenarios.includes(scenario.id) && verifier.kind === 'junit')
              .flatMap((verifier) => verifier.test_case_ids),
          )];
          if (junitIds.length === 0) continue;

          const matched = new Map<string, DiscoveredTestCase>();
          for (const junitId of junitIds) {
            for (const testCase of matchJUnitIdToTestCases(junitId, candidates, suitesById)) {
              matched.set(testCase.id, testCase);
            }
          }
          if (matched.size === 0) continue;

          const weakDescriptions: string[] = [];
          for (const testCase of matched.values()) {
            const caseWarnings = computeCandidateQualityWarnings(testCase);
            const isZero = caseWarnings.includes('ZERO_ASSERTIONS');
            const isSkipped = caseWarnings.includes('SKIPPED_OR_TODO');
            if (isZero || isSkipped) {
              const reasons = [
                ...(isZero ? ['zero AST assertions'] : []),
                ...(isSkipped ? [`declared_disposition=${testCase.declared_disposition}`] : []),
              ].join(', ');
              weakDescriptions.push(`'${testCase.name ?? testCase.id}' (${reasons})`);
            }
          }
          if (weakDescriptions.length > 0) {
            warnings.push({
              code: 'WEAK_TEST_ORACLE_SUSPECTED',
              entity_id: scenario.id,
              message: `Scenario '${scenario.id}' maps to weak test candidate(s): ${weakDescriptions.join('; ')}.`,
            });
          }
        }
      }
    }

  } catch (error) {
    diagnostics.push({ code: 'AUDIT_INCOMPLETE', message: error instanceof Error ? error.message.slice(0, 1_000) : 'Supplementary contract audit unavailable.' });
  }
  return {
    ...result,
    ...(warnings.length ? { warnings } : {}),
    ...(documentDiffs.length ? { document_diffs: documentDiffs } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}
