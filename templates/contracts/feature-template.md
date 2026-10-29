---
contract_schema: verity.feature.v2
feature_id: replace.with.stable-feature-id
domain: replace-with-domain-id
owner: replace-with-owner
status: draft
# On explicit user approval, add approval_review with reviewer, UTC timestamp, and review reference.
revision: 1
purpose: Describe the intended business outcome.
scope:
  includes:
    - Describe included behavior.
  excludes: []
# Each exclusion must be an accepted decision, not an automatic waiver:
# excludes:
#   - id: EXC-1
#     statement: Describe behavior explicitly excluded by a decision.
#     source: Cite the user decision or authoritative policy.
requirements:
  - id: REQ-1
    statement: State one expected business behavior.
    source: Identify the user decision or authoritative domain rule.
    # If a decision makes this requirement non-applicable, record it explicitly:
    # non_applicability:
    #   id: N/A-REQ-1
    #   reason: Explain the accepted non-applicability decision.
    #   source: Cite the decision or authoritative policy.
invariants:
  - id: INV-1
    statement: State a property that must remain true.
    applies_when: State the relevant conditions.
    requirement_ids:
      - REQ-1
    scope_cases:
      - id: CASE-1
        description: Name one explicit case within this invariant's scope.
preconditions:
  - State conditions required before the behavior begins.
postconditions:
  - State expected effects after successful completion.
failure_effects:
  - State externally visible effects for meaningful failures.
scenarios:
  - id: SCN-1
    coverage:
      - invariant_id: INV-1
        scope_case_ids:
          - CASE-1
    oracle:
      reference: Link to the authoritative rule or decision.
      expected_result_source: Explain where the expected result comes from.
    given: Describe the initial condition.
    when: Describe the action.
    then: Describe the expected result.
integrations:
  entry_points:
    - Identify the user-facing or system entry point.
  dependencies:
    - Identify relevant external or internal dependencies.
  shared_rules:
    - domain-id#rule-id
implementation:
  key_files:
    - Identify files that implement this behavior.
  test_files:
    - Identify relevant existing test files.
verifications:
  - id: VER-1
    covers_scenarios:
      - SCN-1
    kind: junit
    test_case_ids: []
    required: true
open_questions:
  - id: Q-1
    question: Replace with an unresolved question, or remove this entry.
    blocks_verification: true
---

## Decision notes

Record concise rationale for accepted scope and expected behavior. `domain` must identify an active domain record; each `shared_rules` item uses `domain-id#rule-id`, or leave the list empty when no shared rule applies. Each `scope.excludes` entry cites a decision source, but does not automatically waive a verification obligation. `key_files` and `test_files` are workspace-relative file paths. The YAML frontmatter remains the machine-readable contract authority.
