import { describe, expect, it } from 'bun:test';
import type {
  AssessmentFailure,
  ContractAssessmentStatus,
  DiscoveryAssessmentStatus,
  ExecutionAssessmentStatus,
  GateAssessmentStatus,
  VerificationAssessmentResult,
} from '../src/core/results';

describe('verification assessment result shape', () => {
  it('represents an explicitly allowed assessment after all required checks pass', () => {
    const result = {
      contract: { status: 'VALID', details: [] },
      discovery: { status: 'COMPLETE', details: [] },
      execution: { status: 'PASS', details: [] },
      gate: { status: 'ALLOW', details: [] },
      reason_codes: [],
    } satisfies VerificationAssessmentResult;

    expect(result.execution.status).toBe('PASS');
    expect(result.gate.status).toBe('ALLOW');
  });

  it('keeps contract, discovery, execution, and unevaluated gate states independent', () => {
    const result = {
      contract: { status: 'VALID', details: [] },
      discovery: { status: 'NOT_RUN', details: [] },
      execution: { status: 'NOT_RUN', details: [] },
      gate: { status: 'NOT_EVALUATED', details: [] },
      reason_codes: [],
    } satisfies VerificationAssessmentResult;

    expect(result.contract.status).toBe('VALID');
    expect(result.discovery.status).toBe('NOT_RUN');
    expect(result.execution.status).toBe('NOT_RUN');
    expect(result.gate.status).toBe('NOT_EVALUATED');
  });

  it('preserves a proven failure alongside missing evidence', () => {
    const result = {
      contract: { status: 'VALID', details: [] },
      discovery: { status: 'INCOMPLETE', details: [] },
      execution: {
        status: 'FAIL',
        details: [{ entity_id: 'INV-1', status: 'FAIL', reason_codes: ['REQUIRED_TEST_FAILED'] }],
      },
      gate: {
        status: 'BLOCK',
        details: [{ entity_id: 'INV-2', status: 'UNKNOWN', reason_codes: ['REQUIRED_TEST_NOT_FOUND'] }],
      },
      reason_codes: ['REQUIRED_TEST_FAILED', 'REQUIRED_TEST_NOT_FOUND'],
    } satisfies VerificationAssessmentResult;

    expect(result.reason_codes).toEqual(['REQUIRED_TEST_FAILED', 'REQUIRED_TEST_NOT_FOUND']);
  });

  it('covers each contract, discovery, execution, and gate status explicitly', () => {
    const contractStatuses: ContractAssessmentStatus[] = ['VALID', 'INVALID', 'INCOMPLETE', 'NOT_FOUND'];
    const discoveryStatuses: DiscoveryAssessmentStatus[] = ['COMPLETE', 'INCOMPLETE', 'UNSUPPORTED', 'NOT_RUN'];
    const executionStatuses: ExecutionAssessmentStatus[] = ['NOT_RUN', 'PASS', 'FAIL', 'UNKNOWN'];
    const gateStatuses: GateAssessmentStatus[] = ['NOT_EVALUATED', 'ALLOW', 'BLOCK'];

    expect(contractStatuses).toHaveLength(4);
    expect(discoveryStatuses).toHaveLength(4);
    expect(executionStatuses).toHaveLength(4);
    expect(gateStatuses).toHaveLength(3);
    const unevaluatedGate = { status: 'NOT_EVALUATED', details: [] } satisfies VerificationAssessmentResult['gate'];
    expect(unevaluatedGate.status).toBe('NOT_EVALUATED');
    expect(unevaluatedGate.status).not.toBe('ALLOW');
  });

  it('models input and I/O errors separately from proven business failures', () => {
    const invalidInput: AssessmentFailure = {
      kind: 'INPUT',
      message: 'Contract YAML is malformed.',
      path: 'contracts/search.md',
    };
    const unreadableFile: AssessmentFailure = {
      kind: 'IO',
      message: 'Contract file could not be read.',
      path: 'contracts/search.md',
    };
    const unreadableContract = {
      status: 'NOT_FOUND',
      reason_codes: ['CONTRACT_READ_FAILED'],
      failure: unreadableFile,
    } satisfies VerificationAssessmentResult['contract']['details'][number];
    const businessViolation = {
      entity_id: 'INV-1',
      status: 'FAIL',
      reason_codes: ['REQUIRED_TEST_FAILED'],
    } satisfies VerificationAssessmentResult['execution']['details'][number];

    expect(invalidInput.kind).toBe('INPUT');
    expect(unreadableFile.kind).toBe('IO');
    expect(unreadableContract.failure?.kind).toBe('IO');
    expect(businessViolation.reason_codes).toEqual(['REQUIRED_TEST_FAILED']);
    expect('failure' in businessViolation).toBe(false);
  });

  it('does not turn empty, unsupported, or invalid inputs into PASS or ALLOW', () => {
    const blockedResults = [
      {
        contract: { status: 'NOT_FOUND', details: [{ status: 'NOT_FOUND', reason_codes: ['CONTRACT_NOT_FOUND'], failure: { kind: 'INPUT', message: 'Contract path does not exist.' } }] },
        discovery: { status: 'NOT_RUN', details: [] },
        execution: { status: 'NOT_RUN', details: [] },
        gate: { status: 'BLOCK', details: [{ status: 'BLOCK', reason_codes: ['CONTRACT_NOT_FOUND'] }] },
        reason_codes: ['CONTRACT_NOT_FOUND'],
      },
      {
        contract: { status: 'INCOMPLETE', details: [{ status: 'INCOMPLETE', reason_codes: ['NO_INVARIANTS'] }] },
        discovery: { status: 'NOT_RUN', details: [] },
        execution: { status: 'NOT_RUN', details: [] },
        gate: { status: 'BLOCK', details: [{ status: 'BLOCK', reason_codes: ['CONTRACT_INCOMPLETE'] }] },
        reason_codes: ['NO_INVARIANTS', 'CONTRACT_INCOMPLETE'],
      },
      {
        contract: { status: 'VALID', details: [] },
        discovery: { status: 'UNSUPPORTED', details: [{ status: 'UNSUPPORTED', reason_codes: ['DISCOVERY_UNSUPPORTED'] }] },
        execution: { status: 'UNKNOWN', details: [{ status: 'UNKNOWN', reason_codes: ['VERIFIER_UNSUPPORTED'] }] },
        gate: { status: 'BLOCK', details: [{ status: 'BLOCK', reason_codes: ['VERIFIER_UNSUPPORTED'] }] },
        reason_codes: ['DISCOVERY_UNSUPPORTED', 'VERIFIER_UNSUPPORTED'],
      },
      {
        contract: { status: 'INVALID', details: [{ status: 'INVALID', reason_codes: ['CONTRACT_INVALID'], failure: { kind: 'INPUT', message: 'Malformed YAML.' } }] },
        discovery: { status: 'NOT_RUN', details: [] },
        execution: { status: 'NOT_RUN', details: [] },
        gate: { status: 'BLOCK', details: [{ status: 'BLOCK', reason_codes: ['CONTRACT_INVALID'] }] },
        reason_codes: ['CONTRACT_INVALID'],
      },
    ] satisfies VerificationAssessmentResult[];

    expect(blockedResults.every((result) => result.gate.status !== 'ALLOW')).toBe(true);
    expect(blockedResults.every((result) => result.execution.status !== 'PASS')).toBe(true);
  });
});
