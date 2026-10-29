---
name: feature-contract
description: Define and maintain a reviewed business contract for a feature, including invariants, scenarios, and exact verification obligations.
---

# Feature Contract

Use this skill when defining a new feature, narrowing business scope, or changing the expected behavior of an existing feature. The feature contract is the durable source of truth after implementation work ends.

## Workflow

1. **Find the current owner.** Inspect the project's contract directory and relevant architecture documents, implementation entry points, and existing tests. Use `verity_source_inspect` for supported source files and `verity_contract_check` for candidate contracts. Treat parser output and behavior inferred from code as evidence about the current implementation, not as business approval.
2. **Use the domain owner.** Resolve the stable domain ID against the active domain catalog (by default `.verity/domains/<domain>.md`; additional roots are configured with `domains.roots`). Put domain terms, feature IDs, and shared rule definitions in that domain record; feature contracts link shared rules as `domain-id#rule-id` and keep their own requirements local. Use the [domain template](../../domains/domain-template.md) when a domain record needs to be created or edited; catalog discovery itself is read-only.
3. **Reuse the active feature contract.** Match by behavior and domain, not just filename. Update the existing contract for changes to the same feature and preserve its `feature_id`. Create a new contract only when the behavior has no current owner.
4. **Describe the intended business behavior.** State actors, purpose, preconditions, inputs, outputs, access rules, expected effects, failure effects, scope, integrations, and exclusions when relevant. Separate observed current behavior from desired behavior.
5. **Resolve consequential ambiguity.** Ask the user when uncertainty changes the expected result or scope. Record unresolved questions in `open_questions`; set `blocks_verification: true` when the uncertainty prevents a reliable verifier. Do not approve an assumption on the user's behalf.
6. **Connect requirements to invariants and scenarios.** Give each item a stable ID. Link every applicable requirement to its invariants, add scenarios for relevant conditions and edge cases, and include meaningful failure paths. If a requirement is explicitly non-applicable, record `non_applicability` with an ID, reason, and decision source; this is a traceable declaration, not a PASS or proof that the source has authority. Do not require every input combination or every testing technique when irrelevant.
7. **Propose exact verification obligations.** Derive expected results from decisions the user has accepted, not from the implementation alone. Read existing tests before proposing new ones. A JUnit verifier must name exact IDs in `classname::test-name` form (or `test-name` when XML has no classname); names that merely look similar are not a mapping. Identify manual or unsupported verifiers honestly.
8. **Keep contract state distinct from execution.** Use `status: draft` while the contract awaits review. Set `status: approved` only with explicit user approval and record `approval_review.reviewer`, `approval_review.reviewed_at` (UTC ISO timestamp), and `approval_review.reference`. This record supports audit in a personal workflow; it is not an authorization boundary because an agent can edit the same file. Team enforcement must use an external policy authority. A complete contract is not evidence that its tests ran; a PASS report is not contract approval.
9. **Validate the edited contract.** Run `verity contract check <contract.md> --json`. Run `verity verify <contract.md>` only when a project-owned `.verity/config.json` runner is configured and the user has asked to execute verification. Report incomplete relationships and UNKNOWN evidence without relabeling them as PASS.

## Contract format

Use one YAML frontmatter block with `contract_schema: verity.feature.v2` as the machine-readable authority. Narrative below the frontmatter may explain rationale but must not define competing rules. Version 2 is intentionally incompatible with version 1; migrate the same owning contract and retain its `feature_id`.

The v2 reader validates structure, while contract completeness checks whether each declared scope case has a scenario, each scenario has oracle provenance, and each scenario is linked to a required verifier. Every scope exclusion has a stable ID and cites the accepted decision that establishes it; exclusions do not waive verification obligations automatically. The catalog resolves `domain` against domain records, `shared_rules` against one domain-owned rule ID, and implementation/test paths against the workspace. These checks do not infer parser or test-framework support; unsupported analysis remains a separate limitation.

```yaml
---
contract_schema: verity.feature.v2
feature_id: catalog.search-product
domain: catalog
owner: catalog-team
status: draft
revision: 1
purpose: Find products a user is allowed to view.
scope:
  includes: [SKU search]
  excludes: []
requirements:
  - id: REQ-1
    statement: Search returns matching visible products.
    source: User decision, 2026-10-29
invariants:
  - id: INV-1
    statement: Results never include products outside the caller's tenant.
    applies_when: A caller searches the catalog.
    requirement_ids: [REQ-1]
    scope_cases:
      - id: CASE-1
        description: The matching SKU exists in the caller's tenant.
preconditions: [The caller has an authenticated tenant context.]
postconditions: [Every returned product is visible to the caller's tenant.]
failure_effects: [A failed search returns no partial result set.]
scenarios:
  - id: SCN-1
    coverage:
      - invariant_id: INV-1
        scope_case_ids: [CASE-1]
    oracle:
      reference: User decision recorded in the feature review.
      expected_result_source: Tenant isolation requirement in the approved domain rule.
    given: Products exist in two tenants.
    when: A caller searches by a matching SKU.
    then: Only the caller's tenant product is returned.
integrations:
  entry_points: [Catalog search endpoint]
  dependencies: [Tenant context]
  shared_rules: [catalog#tenant-visibility]
implementation:
  key_files: [src/catalog/search.ts]
  test_files: [tests/catalog/search.test.ts]
verifications:
  - id: VER-1
    covers_scenarios: [SCN-1]
    kind: junit
    test_case_ids: [CatalogSearch::search_scopes_results_to_tenant]
    required: true
open_questions: []
---

## Decision notes

Record only the rationale needed to understand accepted scope and expected behavior.
```

Replace every example with project evidence and user decisions before presenting the contract as approved. The sample names and test ID are illustrative, not verified against a real project.

## Boundaries

- Do not turn code behavior, existing test expectations, parser inference, or a green run into business authority by itself.
- Do not create a second active contract to avoid revising the current owner.
- Do not add implementation task lists, line-number promises, Git SHA seals, or transient completion status to the contract.
- Do not claim complete invariant discovery. Explain the scope and relevant limitations.
- Do not change a user's accepted expected behavior without asking them.
