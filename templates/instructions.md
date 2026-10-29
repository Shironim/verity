# Verity Verification Workflow

Verity helps maintain feature contracts and records executable verification evidence. The contract is the authority for expected business behavior; implementation and existing tests describe the current system but do not approve business rules.

## Before changing feature behavior

1. Locate the active feature contract in `.verity/contracts/`. Reuse the existing contract when the behavior is already owned there.
2. Inspect relevant implementation and existing tests. Use `verity source inspect <path>` or MCP tool `verity_source_inspect` for supported TypeScript and JavaScript source. Treat unsupported parsers and unresolved relations as explicit gaps.
3. Clarify expected behavior and consequential edge cases with the user. Keep unresolved decisions in the contract's `open_questions`; do not turn inferred code behavior into approved requirements.
4. Update the contract's stable IDs, requirement-to-invariant links, explicit scope-case/scenario mappings, oracle provenance, and exact verification mappings. Keep `status: draft` until the user approves it; then record the review reference, reviewer, and UTC review time.

## Validate and execute

- Run `verity contract check <contract.md> --json` (or MCP tool `verity_contract_check`) to inspect structural and coverage gaps.
- Run `verity verify <contract.md>` (or MCP tool `verity_verify`) only after a project owner configures `.verity/config.json` and approves running that command. Each execution creates a new JSON evidence record and JUnit report under `.verity/runs/`.
- PASS means the required mapped JUnit cases were present and passed in that execution and the runner exited successfully. FAIL reports a failed required case. UNKNOWN means execution or evidence was insufficient; never treat UNKNOWN as PASS.

## Evidence limits

Parser output is partial source analysis, not proof of runtime behavior. A green test result does not prove that an assertion is a valid business oracle. A complete contract does not mean it is approved or that tests have run. Reports in `.verity/runs/` describe their recorded execution and are not reusable proof for later code states.
