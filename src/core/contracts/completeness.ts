import type { ContractCatalog } from './catalog';
import type { AssessmentReasonCode } from '../results';
import type {
  ContractCompleteness,
  ContractIssue,
  FeatureContract,
  ObligationAssessmentReport,
  ContractObligationStatus,
  ObligationState,
  ObligationTestEvidence,
  ObligationVerifierAssessment,
  RequirementObligationAssessment,
  ScopeObligationAssessment,
} from './types';

function duplicateIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates];
}

export function inspectContractCompleteness(contract: FeatureContract): ContractCompleteness {
  const issues: ContractIssue[] = [];
  const requirementIds = new Set(contract.requirements.map((item) => item.id));
  const invariantById = new Map(contract.invariants.map((item) => [item.id, item]));
  const scenarioById = new Map(contract.scenarios.map((item) => [item.id, item]));
  for (const [kind, entities] of [
    ['requirement', contract.requirements], ['invariant', contract.invariants], ['scenario', contract.scenarios],
  ] as const) {
    for (const entity of entities) {
      if (!entity.id.trim()) issues.push({ code: 'DECLARATION_MISSING', message: `${kind} has no explicit ID.` });
    }
  }
  for (const requirement of contract.requirements) {
    if (!requirement.statement.trim() || !requirement.source.trim()) issues.push({ code: 'DECLARATION_MISSING', message: 'Requirement must declare its statement and decision source.', entity_id: requirement.id });
  }

  for (const [kind, ids] of [
    ['requirement', contract.requirements.map((item) => item.id)],
    ['invariant', contract.invariants.map((item) => item.id)],
    ['scenario', contract.scenarios.map((item) => item.id)],
    ['verification', contract.verifications.map((item) => item.id)],
    ['open question', contract.open_questions.map((item) => item.id)],
    ['scope exclusion', contract.scope.excludes.map((item) => item.id)],
    ['non-applicability decision', contract.requirements.flatMap((item) => item.non_applicability ? [item.non_applicability.id] : [])],
  ] as const) {
    for (const id of duplicateIds(ids)) {
      issues.push({ code: 'DUPLICATE_ID', message: `Duplicate ${kind} ID '${id}'.`, entity_id: id });
    }
  }

  if (contract.invariants.length === 0) {
    issues.push({ code: 'NO_INVARIANTS', message: 'The contract defines no invariant to verify.' });
  }
  if (contract.status === 'approved' && !contract.approval_review) {
    issues.push({ code: 'APPROVAL_RECORD_MISSING', message: 'An approved contract must include a review record.' });
  }

  const linkedRequirementIds = new Set<string>();
  for (const invariant of contract.invariants) {
    if (!invariant.statement.trim() || !invariant.applies_when.trim() || invariant.scope_cases.some((item) => !item.id.trim() || !item.description.trim())) {
      issues.push({ code: 'DECLARATION_MISSING', message: 'Invariant must explicitly declare its statement, applicability and scope-case descriptions.', entity_id: invariant.id });
    }
    if (invariant.requirement_ids.length === 0) {
      issues.push({ code: 'INVARIANT_WITHOUT_REQUIREMENT', message: 'Invariant has no linked requirement.', entity_id: invariant.id });
    }
    for (const requirementId of invariant.requirement_ids) {
      linkedRequirementIds.add(requirementId);
      if (!requirementIds.has(requirementId)) {
        issues.push({ code: 'UNKNOWN_REQUIREMENT', message: `Invariant refers to unknown requirement '${requirementId}'.`, entity_id: invariant.id });
      }
    }

    if (invariant.scope_cases.length === 0) {
      issues.push({ code: 'SCOPE_CASE_MISSING', message: 'Invariant has no explicit scope case.', entity_id: invariant.id });
    }
    for (const scopeCaseId of duplicateIds(invariant.scope_cases.map((scopeCase) => scopeCase.id))) {
      issues.push({ code: 'DUPLICATE_ID', message: `Duplicate scope case ID '${scopeCaseId}' for invariant '${invariant.id}'.`, entity_id: invariant.id });
    }
    for (const scopeCase of invariant.scope_cases) {
      const scenarioExists = contract.scenarios.some((scenario) => scenario.coverage.some((coverage) =>
        coverage.invariant_id === invariant.id && coverage.scope_case_ids.includes(scopeCase.id)
      ));
      if (!scenarioExists) {
        issues.push({ code: 'SCENARIO_MISSING', message: `Scope case '${scopeCase.id}' has no linked scenario.`, entity_id: invariant.id });
      }
    }
  }

  for (const requirement of contract.requirements) {
    if (requirement.non_applicability) {
      if (linkedRequirementIds.has(requirement.id)) {
        issues.push({
          code: 'REQUIREMENT_DISPOSITION_CONFLICT',
          message: 'A requirement marked not applicable is also linked to a verification invariant.',
          entity_id: requirement.id,
        });
      }
      continue;
    }
    if (!linkedRequirementIds.has(requirement.id)) {
      issues.push({ code: 'REQUIREMENT_WITHOUT_INVARIANT', message: 'Requirement has no linked invariant.', entity_id: requirement.id });
    }
  }

  for (const scenario of contract.scenarios) {
    if (!scenario.given.trim() || !scenario.then.trim()) issues.push({ code: 'DECLARATION_MISSING', message: 'Scenario must declare its condition and expected result.', entity_id: scenario.id });
    if (!scenario.oracle) {
      issues.push({ code: 'SCENARIO_ORACLE_MISSING', message: 'Scenario has no oracle record.', entity_id: scenario.id });
    } else {
      if (!scenario.oracle.reference) {
        issues.push({ code: 'SCENARIO_ORACLE_REFERENCE_MISSING', message: 'Scenario oracle has no reference to an independent decision or rule.', entity_id: scenario.id });
      }
      if (!scenario.oracle.expected_result_source) {
        issues.push({ code: 'SCENARIO_EXPECTED_RESULT_SOURCE_MISSING', message: 'Scenario oracle does not identify the source of its expected result.', entity_id: scenario.id });
      }
    }
    if (scenario.coverage.length === 0) {
      issues.push({ code: 'SCENARIO_COVERAGE_MISSING', message: 'Scenario is not linked to an invariant scope case.', entity_id: scenario.id });
    }
    for (const coverage of scenario.coverage) {
      const invariant = invariantById.get(coverage.invariant_id);
      if (!invariant) {
        issues.push({ code: 'UNKNOWN_INVARIANT', message: `Scenario refers to unknown invariant '${coverage.invariant_id}'.`, entity_id: scenario.id });
        continue;
      }
      if (coverage.scope_case_ids.length === 0) {
        issues.push({ code: 'SCENARIO_COVERAGE_MISSING', message: `Scenario has no scope case for invariant '${coverage.invariant_id}'.`, entity_id: scenario.id });
      }
      const knownScopeCaseIds = new Set(invariant.scope_cases.map((scopeCase) => scopeCase.id));
      for (const scopeCaseId of coverage.scope_case_ids) {
        if (!knownScopeCaseIds.has(scopeCaseId)) {
          issues.push({ code: 'UNKNOWN_SCOPE_CASE', message: `Scenario refers to unknown scope case '${scopeCaseId}' for invariant '${coverage.invariant_id}'.`, entity_id: scenario.id });
        }
      }
    }

    const requiredVerifierExists = contract.verifications.some((verification) =>
      verification.required && verification.covers_scenarios.includes(scenario.id)
    );
    if (!requiredVerifierExists) {
      issues.push({ code: 'SCENARIO_VERIFIER_MISSING', message: 'Scenario has no required verifier.', entity_id: scenario.id });
    }
  }

  for (const verification of contract.verifications) {
    for (const scenarioId of verification.covers_scenarios) {
      if (!scenarioById.has(scenarioId)) {
        issues.push({ code: 'VERIFICATION_SCENARIO_MISSING', message: `Verification refers to unknown scenario '${scenarioId}'.`, entity_id: verification.id });
      }
    }
    if (verification.required && verification.kind === 'junit' && verification.test_case_ids.length === 0) {
      issues.push({ code: 'TEST_CASE_MAPPING_MISSING', message: 'Required JUnit verifier has no exact test case IDs.', entity_id: verification.id });
    }
    if (verification.covers_scenarios.length === 0) {
      issues.push({ code: 'VERIFICATION_COVERS_NOTHING', message: 'Verification is not linked to a scenario.', entity_id: verification.id });
    }
  }

  for (const question of contract.open_questions) {
    if (question.blocks_verification) {
      issues.push({ code: 'OPEN_BLOCKING_QUESTION', message: question.question, entity_id: question.id });
    }
  }

  return { status: issues.length === 0 ? 'COMPLETE' : 'INCOMPLETE', issues };
}

function catalogIssuesForContract(contract: FeatureContract, catalog: ContractCatalog): {
  status: ObligationAssessmentReport['contract_status'];
  issues: ContractIssue[];
} {
  const candidates = catalog.contracts.filter((entry) => entry.contract.feature_id === contract.feature_id);
  const exactRevision = candidates.filter((entry) => entry.contract.revision === contract.revision);
  const active = candidates.filter((entry) => entry.active);
  if (active.length === 1 && active[0].contract.revision === contract.revision) return { status: 'VALID', issues: [] };

  if (candidates.length === 0) {
    return {
      status: 'NOT_FOUND',
      issues: [{ code: 'CONTRACT_NOT_FOUND', entity_id: contract.feature_id, message: `Feature '${contract.feature_id}' has no catalog owner.` }],
    };
  }
  if (active.length === 1 || exactRevision.length === 0) {
    return {
      status: 'INVALID',
      issues: [{
        code: 'CONTRACT_REVISION_MISMATCH',
        entity_id: contract.feature_id,
        message: `Revision '${contract.revision}' is not the active catalog revision for feature '${contract.feature_id}'.`,
      }],
    };
  }

  const candidatePaths = new Set(candidates.map((entry) => entry.file_path));
  const issues = catalog.diagnostics
    .filter((diagnostic) => diagnostic.entity_id === contract.feature_id ||
      (diagnostic.file_path !== undefined && candidatePaths.has(diagnostic.file_path)))
    .map(({ code, message, entity_id }) => ({ code, message, entity_id: entity_id ?? contract.feature_id }));
  if (issues.length === 0) {
    issues.push({
      code: 'CONTRACT_INVALID',
      entity_id: contract.feature_id,
      message: `Feature '${contract.feature_id}' has no unique active catalog owner.`,
    });
  }
  return { status: 'INVALID', issues };
}

function evidenceIssuesForContract(
  contract: FeatureContract,
  evidence: ObligationTestEvidence | undefined,
): AssessmentReasonCode[] {
  if (!evidence) return [];
  if (evidence.feature_id === undefined || evidence.contract_revision === undefined) return ['EVIDENCE_INVALID'];
  if (evidence.feature_id !== contract.feature_id || evidence.contract_revision !== contract.revision) return ['EVIDENCE_STALE'];
  return [];
}

function assessVerifier(
  scenarioId: string,
  verification: FeatureContract['verifications'][number],
  evidence: ObligationTestEvidence | undefined,
  invalidEvidence: AssessmentReasonCode[],
): ObligationVerifierAssessment {
  const assessment: ObligationVerifierAssessment = {
    scenario_id: scenarioId,
    verifier_id: verification.id,
    kind: verification.kind,
    required: verification.required,
    test_case_ids: [...verification.test_case_ids],
    status: 'NOT_RUN',
    reason_codes: [],
  };

  if (verification.kind !== 'junit') {
    assessment.status = 'UNKNOWN';
    assessment.reason_codes.push('VERIFIER_UNSUPPORTED');
    return assessment;
  }
  if (verification.required && verification.test_case_ids.length === 0) {
    assessment.status = 'UNKNOWN';
    assessment.reason_codes.push('TEST_CASE_MAPPING_MISSING');
    return assessment;
  }
  if (!evidence) {
    assessment.reason_codes.push('VERIFIER_NOT_RUN');
    return assessment;
  }
  if (invalidEvidence.length > 0) {
    assessment.status = 'UNKNOWN';
    assessment.reason_codes.push(...invalidEvidence);
    return assessment;
  }

  const mappedResults = verification.test_case_ids.map((testId) => {
    const matches = evidence.required_tests.filter((result) => result.id === testId);
    if (matches.length === 0) return { status: 'MISSING' as const };
    if (matches.length > 1) return { status: 'AMBIGUOUS' as const };
    return { status: matches[0].status };
  });
  if (mappedResults.some((result) => result.status === 'FAILED')) {
    assessment.status = 'FAIL';
    assessment.reason_codes.push('REQUIRED_TEST_FAILED');
  } else {
    if (mappedResults.some((result) => result.status === 'SKIPPED')) assessment.reason_codes.push('REQUIRED_TEST_SKIPPED');
    if (mappedResults.some((result) => result.status === 'MISSING')) assessment.reason_codes.push('REQUIRED_TEST_NOT_FOUND');
    if (mappedResults.some((result) => result.status === 'AMBIGUOUS')) assessment.reason_codes.push('REQUIRED_TEST_AMBIGUOUS');
    assessment.status = assessment.reason_codes.length > 0 ? 'UNKNOWN' : 'PASS';
  }
  return assessment;
}

function assessmentState(
  status: ContractObligationStatus,
  reasonCodes: AssessmentReasonCode[],
): ObligationState {
  if (status === 'FAIL') return 'FAIL';
  if (reasonCodes.includes('REQUIRED_TEST_SKIPPED')) return 'SKIPPED';
  if (reasonCodes.includes('SCENARIO_MISSING')) return 'SCENARIO_MISSING';
  if (reasonCodes.some((code) => [
    'SCENARIO_ORACLE_MISSING',
    'SCENARIO_ORACLE_REFERENCE_MISSING',
    'SCENARIO_EXPECTED_RESULT_SOURCE_MISSING',
  ].includes(code))) return 'ORACLE_MISSING';
  if (reasonCodes.includes('SCENARIO_VERIFIER_MISSING') || reasonCodes.includes('TEST_CASE_MAPPING_MISSING')) return 'VERIFIER_MISSING';
  if (reasonCodes.includes('REQUIRED_TEST_NOT_FOUND') || reasonCodes.includes('REQUIRED_TEST_AMBIGUOUS')) return 'TEST_RESULT_MISSING';
  if (status === 'NOT_RUN') return 'NOT_RUN';
  if (status === 'PASS') return 'PASS';
  return 'UNKNOWN';
}

function aggregateStatus(statuses: ContractObligationStatus[]): ContractObligationStatus {
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.length === 0) return 'UNKNOWN';
  if (statuses.includes('UNKNOWN')) return 'UNKNOWN';
  if (statuses.includes('NOT_RUN')) return 'NOT_RUN';
  return 'PASS';
}

/** Projects the contract graph and already-read test evidence into per-requirement and per-scope results. */
export function assessObligations(
  contract: FeatureContract,
  catalog: ContractCatalog,
  evidence?: ObligationTestEvidence,
): ObligationAssessmentReport {
  const completeness = inspectContractCompleteness(contract);
  const catalogResult = catalogIssuesForContract(contract, catalog);
  const invalidEvidence = evidenceIssuesForContract(contract, evidence);
  const issues = [...completeness.issues, ...catalogResult.issues];
  if (invalidEvidence.length > 0) {
    issues.push({
      code: invalidEvidence[0],
      entity_id: contract.feature_id,
      message: invalidEvidence.includes('EVIDENCE_STALE')
        ? 'Execution evidence does not match this feature revision.'
        : 'Execution evidence has no feature or revision identity.',
    });
  }

  const obligations: ScopeObligationAssessment[] = [];
  for (const invariant of contract.invariants) {
    for (const scopeCase of invariant.scope_cases) {
      const scenarios = contract.scenarios.filter((scenario) => scenario.coverage.some((coverage) =>
        coverage.invariant_id === invariant.id && coverage.scope_case_ids.includes(scopeCase.id)
      ));
      const verifiers = scenarios.flatMap((scenario) => contract.verifications
        .filter((verification) => verification.covers_scenarios.includes(scenario.id))
        .map((verification) => assessVerifier(scenario.id, verification, evidence, invalidEvidence)));
      const reasonCodes = new Set<AssessmentReasonCode>();
      if (scenarios.length === 0) reasonCodes.add('SCENARIO_MISSING');
      for (const scenario of scenarios) {
        if (!scenario.oracle) {
          reasonCodes.add('SCENARIO_ORACLE_MISSING');
        } else {
          if (!scenario.oracle.reference) reasonCodes.add('SCENARIO_ORACLE_REFERENCE_MISSING');
          if (!scenario.oracle.expected_result_source) reasonCodes.add('SCENARIO_EXPECTED_RESULT_SOURCE_MISSING');
        }
        if (!verifiers.some((verifier) => verifier.scenario_id === scenario.id && verifier.required)) {
          reasonCodes.add('SCENARIO_VERIFIER_MISSING');
        }
      }
      for (const verifier of verifiers) {
        if (!verifier.required) continue;
        for (const reasonCode of verifier.reason_codes) reasonCodes.add(reasonCode);
      }
      const requiredVerifierStatuses = verifiers.filter((verifier) => verifier.required).map((verifier) => verifier.status);
      let status = aggregateStatus(requiredVerifierStatuses);
      if (scenarios.length === 0 || reasonCodes.has('SCENARIO_ORACLE_MISSING') ||
        reasonCodes.has('SCENARIO_ORACLE_REFERENCE_MISSING') || reasonCodes.has('SCENARIO_EXPECTED_RESULT_SOURCE_MISSING') ||
        reasonCodes.has('SCENARIO_VERIFIER_MISSING')) {
        if (status !== 'FAIL') status = 'UNKNOWN';
      }
      if (catalogResult.status !== 'VALID' || invalidEvidence.length > 0) {
        if (status !== 'FAIL') status = 'UNKNOWN';
        for (const issue of catalogResult.issues) reasonCodes.add(issue.code);
        for (const reasonCode of invalidEvidence) reasonCodes.add(reasonCode);
      }
      const resolvedReasonCodes = [...reasonCodes].sort();
      obligations.push({
        obligation_id: `${contract.feature_id}:${invariant.id}:${scopeCase.id}`,
        requirement_ids: [...invariant.requirement_ids],
        invariant_id: invariant.id,
        scope_case_id: scopeCase.id,
        scenario_ids: scenarios.map((scenario) => scenario.id),
        verifiers,
        required: true,
        status,
        state: assessmentState(status, resolvedReasonCodes),
        reason_codes: resolvedReasonCodes,
      });
    }
  }

  const requirements: RequirementObligationAssessment[] = contract.requirements.map((requirement) => {
    const invariantIds = contract.invariants
      .filter((invariant) => invariant.requirement_ids.includes(requirement.id))
      .map((invariant) => invariant.id);
    if (requirement.non_applicability && invariantIds.length === 0) {
      return {
        requirement_id: requirement.id,
        invariant_ids: [],
        obligation_ids: [],
        status: 'NOT_APPLICABLE',
        reason_codes: ['REQUIREMENT_NOT_APPLICABLE'],
        non_applicability: requirement.non_applicability,
      };
    }
    const linkedObligations = obligations.filter((obligation) => obligation.requirement_ids.includes(requirement.id));
    const reasonCodes = new Set<AssessmentReasonCode>();
    if (requirement.non_applicability && invariantIds.length > 0) reasonCodes.add('REQUIREMENT_DISPOSITION_CONFLICT');
    if (invariantIds.length === 0 && !requirement.non_applicability) reasonCodes.add('REQUIREMENT_WITHOUT_INVARIANT');
    if (invariantIds.length > 0 && linkedObligations.length === 0) reasonCodes.add('SCOPE_CASE_MISSING');
    for (const obligation of linkedObligations) {
      for (const reasonCode of obligation.reason_codes) reasonCodes.add(reasonCode);
    }
    let status = aggregateStatus(linkedObligations.map((obligation) => obligation.status));
    if (reasonCodes.size > 0 && status !== 'FAIL') status = 'UNKNOWN';
    return {
      requirement_id: requirement.id,
      invariant_ids: invariantIds,
      obligation_ids: linkedObligations.map((obligation) => obligation.obligation_id),
      status,
      reason_codes: [...reasonCodes].sort(),
      ...(requirement.non_applicability ? { non_applicability: requirement.non_applicability } : {}),
    };
  });

  const requiredObligations = obligations.filter((obligation) => obligation.required);
  const reasonCodes = new Set<AssessmentReasonCode>([
    ...issues.map((issue) => issue.code),
    ...requiredObligations.flatMap((obligation) => obligation.reason_codes),
  ]);
  if (requiredObligations.length === 0) reasonCodes.add('NO_OBLIGATIONS');
  const status = requiredObligations.some((obligation) => obligation.status === 'FAIL')
    ? 'FAIL'
    : requiredObligations.length > 0 && requiredObligations.every((obligation) => obligation.status === 'PASS') &&
      completeness.status === 'COMPLETE' && catalogResult.status === 'VALID' && invalidEvidence.length === 0
      ? 'PASS'
      : 'UNKNOWN';

  return {
    status,
    contract_status: catalogResult.status,
    completeness,
    requirements,
    obligations,
    issues,
    reason_codes: [...reasonCodes].sort(),
  };
}
