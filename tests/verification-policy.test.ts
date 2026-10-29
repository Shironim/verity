import { describe, expect, it } from 'bun:test';
import { evaluateGate, type GatePolicyInput } from '../src/core/verification';

function approvedInput(): GatePolicyInput {
  return {
    contract_status: 'VALID',
    contract_state: 'approved',
    approval_review_present: true,
    completeness: { status: 'COMPLETE', issues: [] },
    evidence_freshness: 'CURRENT',
    obligations: [{
      obligation_id: 'VER-1:SCN-1',
      invariant_id: 'INV-1',
      scope_case_id: 'CASE-1',
      required: true,
      status: 'PASS',
      reason_codes: [],
    }],
  };
}

describe('verification gate policy', () => {
  it('allows a complete, approved, current required assessment as advisory only', () => {
    const result = evaluateGate(approvedInput());

    expect(result.gate).toBe('ALLOW');
    expect(result.verification).toBe('PASS');
    expect(result.enforcement).toBe('advisory');
    expect(result.scope).toEqual({ invariant_ids: ['INV-1'], scope_case_ids: ['CASE-1'] });
  });

  it('preserves a proven failure with other required evidence gaps', () => {
    const input = approvedInput();
    input.obligations.push({
      obligation_id: 'VER-2:SCN-2',
      invariant_id: 'INV-2',
      scope_case_id: 'CASE-2',
      required: true,
      status: 'UNKNOWN',
      reason_codes: ['REQUIRED_TEST_NOT_FOUND'],
    });
    input.obligations[0].status = 'FAIL';
    input.obligations[0].reason_codes = ['REQUIRED_TEST_FAILED'];

    const result = evaluateGate(input);

    expect(result.gate).toBe('BLOCK');
    expect(result.verification).toBe('FAIL');
    expect(result.reason_codes).toContain('REQUIRED_TEST_FAILED');
    expect(result.reason_codes).toContain('REQUIRED_TEST_NOT_FOUND');
    expect(result.unresolved).toHaveLength(2);
  });

  it('blocks NOT_RUN, stale evidence, draft contracts, and missing approval records', () => {
    const notRun = approvedInput();
    notRun.obligations[0].status = 'NOT_RUN';
    notRun.evidence_freshness = 'NOT_RUN';
    const stale = approvedInput();
    stale.evidence_freshness = 'STALE';
    const draft = approvedInput();
    draft.contract_state = 'draft';
    draft.approval_review_present = false;

    expect(evaluateGate(notRun).reason_codes).toEqual(expect.arrayContaining(['EVIDENCE_MISSING', 'REQUIRED_VERIFIER_NOT_RUN']));
    expect(evaluateGate(stale).reason_codes).toContain('EVIDENCE_STALE');
    expect(evaluateGate(draft).reason_codes).toEqual(expect.arrayContaining(['CONTRACT_NOT_APPROVED', 'APPROVAL_RECORD_MISSING']));
  });

  it('blocks empty required obligations and does not let optional failure change required PASS', () => {
    const empty = approvedInput();
    empty.obligations = [];
    const optionalFailure = approvedInput();
    optionalFailure.obligations.push({
      obligation_id: 'VER-OPTIONAL:SCN-2',
      invariant_id: 'INV-1',
      scope_case_id: 'CASE-2',
      required: false,
      status: 'FAIL',
      reason_codes: [],
    });

    expect(evaluateGate(empty).reason_codes).toContain('NO_OBLIGATIONS');
    expect(evaluateGate(optionalFailure).gate).toBe('ALLOW');
    expect(evaluateGate(optionalFailure).obligations).toHaveLength(2);
  });
});
