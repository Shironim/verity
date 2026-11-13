import { describe, expect, it } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkFeatureContractFile, readFeatureContract } from '../src/core/contracts';
import { evaluateContractGate, runVerification } from '../src/core/verification';
import { createDogfoodingWorkspace, internalFeatureFiles } from './dogfooding-workspace';

describe('internal dogfooding execution', () => {
  it('executes all implemented draft contracts with fresh evidence and blocks stale source, tests and contracts', async () => {
    const root = await createDogfoodingWorkspace();
    const summaries: unknown[] = [];
    try {
      for (const path of internalFeatureFiles) {
        const absolutePath = join(root, path);
        expect(checkFeatureContractFile(absolutePath).completeness.status).toBe('COMPLETE');
        const execution = await runVerification(path, root);
        const gate = await evaluateContractGate(absolutePath, root);
        summaries.push({ path, execution_id: execution.execution_id, status: execution.status, business_status: execution.business_status,
          reason_codes: execution.reason_codes, required_tests: execution.required_tests, checks: execution.checks?.map(({ id, status }) => ({ id, status })),
          gate });
        await writeFile(join(root, 'dogfooding-summary.json'), JSON.stringify(summaries, null, 2));
        expect(execution.reason_codes).toEqual([]);
        expect(execution).toMatchObject({ status: 'PASS', business_status: 'PASS', evidence_persisted: true });
        expect(execution.required_tests.length).toBeGreaterThan(0);
        expect(execution.required_tests.every((test) => test.status === 'PASSED')).toBe(true);
        expect(execution.checks?.map(({ id, status }) => ({ id, status }))).toEqual([
          { id: 'typecheck', status: 'PASS' }, { id: 'build', status: 'PASS' },
        ]);
        // Gate reflects the contract's approval status: approved contracts ALLOW, drafts BLOCK.
        const { contract: parsed } = readFeatureContract(absolutePath);
        if (parsed.status === 'approved' && parsed.approval_review) {
          expect(gate).toMatchObject({ gate: 'ALLOW', evidence_freshness: 'CURRENT', business_verification: 'PASS', check_status: 'PASS' });
          expect(gate.reason_codes).toEqual([]);
        } else {
          expect(gate).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'CURRENT', business_verification: 'PASS', check_status: 'PASS' });
          expect(gate.reason_codes).toContain('CONTRACT_NOT_APPROVED');
        }
      }

      const path = internalFeatureFiles[0]!;
      const absolutePath = join(root, path);
      const { contract } = readFeatureContract(absolutePath);
      for (const input of [contract.implementation.key_files[0]!, contract.implementation.test_files[0]!]) {
        const inputPath = join(root, input);
        const original = await readFile(inputPath);
        try {
          await writeFile(inputPath, Buffer.concat([original, Buffer.from('\n')]));
          expect(await evaluateContractGate(absolutePath, root)).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
        } finally { await writeFile(inputPath, original); }
        expect((await evaluateContractGate(absolutePath, root)).evidence_freshness).toBe('CURRENT');
      }

      // Contract .md file: non-normative prose edit stays CURRENT + emits advisory diff;
      // normative table edit triggers STALE + NORMATIVE_CHANGED diff.
      const originalContract = await readFile(absolutePath, 'utf8');
      try {
        await writeFile(
          absolutePath,
          originalContract + '\n## Catatan Manusia\n\nClarifying prose context note without changing rules.\n',
        );
        const proseGate = await evaluateContractGate(absolutePath, root);
        expect(proseGate.evidence_freshness).toBe('CURRENT');
        expect(proseGate.reason_codes).not.toContain('EVIDENCE_STALE');
        expect(proseGate.advisory_signals).toContainEqual(
          expect.objectContaining({ code: 'PROSE_CONTEXT_CHANGED', path }),
        );
        expect(proseGate.document_diffs).toContainEqual(
          expect.objectContaining({ file_path: path, classification: 'CONTEXT_PROSE_CHANGED', requires_reverification: false }),
        );
      } finally { await writeFile(absolutePath, originalContract); }
      expect((await evaluateContractGate(absolutePath, root)).evidence_freshness).toBe('CURRENT');

      try {
        const reqId = contract.requirements[0]!.id;
        const mutatedContract = originalContract.replace(`| ${reqId} |`, `| ${reqId} | (mutated)`);
        expect(mutatedContract).not.toBe(originalContract);
        await writeFile(absolutePath, mutatedContract);
        const normGate = await evaluateContractGate(absolutePath, root);
        expect(normGate).toMatchObject({ gate: 'BLOCK', evidence_freshness: 'STALE' });
        expect(normGate.reason_codes).toContain('EVIDENCE_STALE');
        expect(normGate.document_diffs).toContainEqual(
          expect.objectContaining({ file_path: path, classification: 'NORMATIVE_CHANGED', requires_reverification: true }),
        );
      } finally { await writeFile(absolutePath, originalContract); }
      expect((await evaluateContractGate(absolutePath, root)).evidence_freshness).toBe('CURRENT');
    } finally {
      if (process.env.VERITY_DOGFOOD_KEEP === '1') console.log(`Dogfooding evidence: ${root}`);
      else await rm(root, { recursive: true, force: true });
    }
  }, 300_000);
});
