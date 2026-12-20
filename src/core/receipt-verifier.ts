import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { collectGitDiff } from './foundation/git-diff';
import { isAutoWaiverExpired } from './foundation/invariants';
import { isWithin, readBoundedWorkspaceFile } from './foundation/workspace-files';
import {
  isValidRunId,
  loadLatestRun,
  loadRunByFingerprint,
  loadRunById,
  MAX_RUN_BYTES,
  validRunRecord,
  type RunProvenance,
  type VerityRunRecord,
} from './verification/evidence-store';

export interface VerifyReceiptOptions {
  rootDir?: string;
  runId?: string;
  runFile?: string;
  base?: string;
  candidate?: string;
  failOnWaived?: boolean;
  maxAgeMinutes?: number;
  expectBaseSha?: string;
  expectAgent?: string;
  now?: Date;
}

export interface VerifyReceiptResult {
  valid: boolean;
  status: 'PASS' | 'FAIL' | 'NOT_FOUND';
  run_id?: string;
  base_ref?: string;
  base_sha?: string;
  candidate?: string;
  expected_fingerprint?: string;
  actual_fingerprint?: string;
  provenance?: RunProvenance;
  reasons: string[];
}

export async function verifyReceipt(options: VerifyReceiptOptions = {}): Promise<VerifyReceiptResult> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const now = options.now ?? new Date();

  let record: VerityRunRecord | 'NOT_FOUND' | 'INVALID';
  let precomputedLiveDiff: Awaited<ReturnType<typeof collectGitDiff>> | undefined;
  if (options.runFile) {
    const filePath = resolve(workspaceRoot, options.runFile);
    if (!isWithin(workspaceRoot, filePath)) {
      record = 'INVALID';
    } else {
      try {
        const buffer = await readBoundedWorkspaceFile(filePath, workspaceRoot, MAX_RUN_BYTES);
        const parsed: unknown = JSON.parse(buffer.toString('utf8'));
        record = validRunRecord(parsed) ? parsed : 'INVALID';
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        record = code === 'ENOENT' ? 'NOT_FOUND' : 'INVALID';
      }
    }
  } else if (options.runId) {
    if (!isValidRunId(options.runId)) {
      return {
        valid: false,
        status: 'NOT_FOUND',
        reasons: [`Invalid runId format '${options.runId}'; expected UUID.`],
      };
    }
    record = await loadRunById(workspaceRoot, options.runId);
  } else {
    // Prefer fingerprint-indexed lookup so concurrent runs on other diffs do not mask the active receipt.
    const probeBase = options.base ?? 'HEAD';
    const probeCandidate = options.candidate ?? 'working-tree';
    precomputedLiveDiff = await collectGitDiff(workspaceRoot, probeBase, probeCandidate);
    const byFp = await loadRunByFingerprint(workspaceRoot, precomputedLiveDiff.diff_fingerprint, probeCandidate);
    record = byFp === 'NOT_FOUND' || byFp === 'INVALID' ? await loadLatestRun(workspaceRoot) : byFp;
  }

  if (record === 'NOT_FOUND') {
    return {
      valid: false,
      status: 'NOT_FOUND',
      reasons: ['Verification run record was not found.'],
    };
  }
  if (record === 'INVALID') {
    return {
      valid: false,
      status: 'NOT_FOUND',
      reasons: ['Verification run record failed schema validation.'],
    };
  }

  const baseRef = options.base ?? record.base_ref ?? 'HEAD';
  const candidate = options.candidate ?? record.candidate ?? 'working-tree';
  const liveDiff =
    precomputedLiveDiff && precomputedLiveDiff.base_ref === baseRef && precomputedLiveDiff.candidate === candidate
      ? precomputedLiveDiff
      : await collectGitDiff(workspaceRoot, baseRef, candidate);

  const reasons: string[] = [];
  if (record.diff_fingerprint !== liveDiff.diff_fingerprint) {
    reasons.push(
      `DIFF_FINGERPRINT_MISMATCH: receipt=${record.diff_fingerprint.slice(0, 12)} actual=${liveDiff.diff_fingerprint.slice(0, 12)}.`,
    );
  }
  if (options.expectBaseSha) {
    const expected = options.expectBaseSha.trim().toLowerCase();
    const actual = record.base_sha.toLowerCase();
    if (expected.length < 7) {
      reasons.push(`BASE_SHA_MISMATCH: --expect-base-sha prefix '${expected}' must be at least 7 hex characters.`);
    } else if (!actual.startsWith(expected)) {
      reasons.push(`BASE_SHA_MISMATCH: expected=${expected.slice(0, 12)} receipt=${actual.slice(0, 12)}.`);
    }
  }
  if (options.expectAgent) {
    const actualAgent = record.provenance?.agent_id ?? '';
    if (actualAgent !== options.expectAgent) {
      reasons.push(`AGENT_ATTRIBUTION_MISMATCH: expected='${options.expectAgent}' receipt='${actualAgent || 'none'}'.`);
    }
  }
  if (record.gate.gate !== 'ALLOW' || record.gate.verification !== 'PASS') {
    reasons.push(`GATE_NOT_ALLOW: gate=${record.gate.gate} verification=${record.gate.verification}.`);
  }
  if (record.gate.unwaived_blocking.length > 0) {
    reasons.push(`UNWAIVED_BLOCKING: ${record.gate.unwaived_blocking.length} blocking finding(s) remain unwaived.`);
  }

  if (options.maxAgeMinutes !== undefined) {
    const createdAtMs = Date.parse(record.created_at);
    if (!Number.isFinite(createdAtMs)) {
      reasons.push(`RECEIPT_AGE_UNKNOWN: created_at '${record.created_at}' is not a valid timestamp.`);
    } else {
      const ageMinutes = (now.getTime() - createdAtMs) / 60_000;
      if (ageMinutes < -5) {
        reasons.push(`RECEIPT_FUTURE_TIMESTAMP: created_at '${record.created_at}' is ${Math.round(-ageMinutes)}m in the future.`);
      } else if (ageMinutes > options.maxAgeMinutes) {
        reasons.push(`RECEIPT_EXPIRED: age ${Math.round(ageMinutes)}m exceeds --max-age-minutes=${options.maxAgeMinutes}m.`);
      }
    }
  }

  if (options.failOnWaived && (record.waivers.length > 0 || record.gate.waived_findings.length > 0)) {
    const count = Math.max(record.waivers.length, record.gate.waived_findings.length);
    reasons.push(`WAIVED_FINDINGS_DISALLOWED: ${count} waiver(s) applied while --fail-on-waived is enabled.`);
  }

  // Check both recorded waivers and applied auto-waivers for expiration.
  const allWaivers = [
    ...record.waivers,
    ...record.gate.waived_findings.map((wf) => wf.waiver),
  ];
  const seenExpired = new Set<string>();
  for (const waiver of allWaivers) {
    if (!waiver.expires_at) continue;
    if (isAutoWaiverExpired({ expires_at: waiver.expires_at }, now)) {
      const key = `${waiver.id}:${waiver.finding_id}`;
      if (!seenExpired.has(key)) {
        seenExpired.add(key);
        reasons.push(`EXPIRED_WAIVER: '${waiver.id}' for '${waiver.finding_id}' expired on ${waiver.expires_at}.`);
      }
    }
  }

  const valid = reasons.length === 0;
  return {
    valid,
    status: valid ? 'PASS' : 'FAIL',
    run_id: record.run_id,
    base_ref: baseRef,
    base_sha: record.base_sha,
    candidate,
    expected_fingerprint: record.diff_fingerprint,
    actual_fingerprint: liveDiff.diff_fingerprint,
    ...(record.provenance ? { provenance: record.provenance } : {}),
    reasons,
  };
}

export function formatVerifyReceiptMarkdown(result: VerifyReceiptResult): string {
  const lines = [`# Verity Verify Receipt: \`${result.status}\``];
  if (result.run_id) lines.push(`- **Run ID:** \`${result.run_id}\``);
  if (result.expected_fingerprint) lines.push(`- **Expected Fingerprint:** \`${result.expected_fingerprint.slice(0, 12)}\``);
  if (result.actual_fingerprint) lines.push(`- **Actual Fingerprint:** \`${result.actual_fingerprint.slice(0, 12)}\``);
  if (result.reasons.length > 0) {
    lines.push('', '## Reasons', ...result.reasons.map((r) => `- ${r}`));
  }
  return lines.join('\n');
}
