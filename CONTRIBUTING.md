# Contributing to Aperture Switchframe

## Branch model

- **`dev`** is the default integration branch for all pull requests.
- **`main`** holds promoted, verified releases consumed by enrolled Switchframe installations. Do not push unverified changes directly to `main`.

## Bring one complete outcome to review

Before implementing a non-trivial change, check the owning [vision](visions/README.md). Name the consumer, intended behavior, design choice, invariant and acceptance test. Keep the implementation, caller wiring, focused tests and affected docs together. Split at independently useful, testable and revertible boundaries or necessary compatibility stages, not at every helper or local fix. Keep unfinished wiring local or in draft.

Self-review the proposed diff against [REVIEW.md](REVIEW.md). Trace a real caller through success and a plausible failure. For example, selecting a slot does not prove the Supervisor started the intended generation or that rollback works. For a fix, run the same reproducer before and after. Use in-process fakes for logic and the appropriate test tier for real boundaries. Explain the result, tradeoff, what was simulated and what remains unverified in the PR description. Scale the evidence to the change; no new form or raw logs are needed.

On follow-up, read all open threads, not just the overview. Reply with the revision and evidence or explain a disagreement. Check sibling callers and batch related fixes before pushing. If a problem recurs, revisit the design. Zero new findings is not zero open issues; the review and CI rules in [AGENTS.md](AGENTS.md) still apply.

## Validation before opening a pull request

Run the unit tier locally, including hygiene, syntax and CLI startup checks:

```bash
node tools/run-tests.mjs --tier unit
```

The Windows OS-boundary suites (`test-pilot-runtime.mjs` and `test-v1-contracts.mjs`) run on disposable CI runners, as described in [AGENTS.md](AGENTS.md). Local unit results do not replace them.

## Public repository hygiene

Keep all code, documentation, tests, and fixtures organization-neutral and portable:
- No hardcoded local user paths, machine names, credentials, tokens, or private infrastructure references.
- Use RFC 5737 (`192.0.2.0/24`) and `example.org` / `example.invalid` placeholders in tests and examples.
