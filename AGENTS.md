# Aperture Switchframe — Development Guide

Aperture Switchframe is a reusable, per-user auto-installer and local Supervisor that maintains every installable provided by a software **suite** (CLI commands, resident services, recurring jobs, and locked prebuilt dependencies).

## Core principles

1. **Simplicity over ceremony.** Keep the runtime small, inspectable, and zero-dependency. Never add qualification receipts, provenance chains, custody ledgers, or multi-step preflight frameworks where a direct atomic file write, SHA-256 check, or idempotent operation suffices.
2. **Repeat-safe, idempotent operations.** Every CLI command and protocol step must be safe to call repeatedly: report existing state clearly (`unchanged`, `alreadyRunning`, `alreadyRegistered`) instead of duplicating tasks/stubs or failing cryptically. Accept caller-supplied deduplication keys wherever an operation can be retried across a disconnect, sleep, or cutover.
3. **Hard performance & resource ceilings.** No-op check ≤ 10 s (< 1 s target), download ≤ 5 min, prepare ≤ 1 min (< 1 s warm `envHash`), activation ≤ 1 s, switchover ≤ 5 s (< 1 s warm via `fs.watch`), idle Supervisor ~0% CPU. Never solve dependency graphs, compile packages, or run `postinstall` scripts on target machines. Avoid slow cold shell-outs (such as per-item `powershell.exe`) on hot paths.
4. **Auto-update compatibility & clean boundaries.**
   - Never mutate an installed version slot or running binary in place; keep outer `PATH` stubs version-blind.
   - Install suites in flat per-suite roots outside `switchframe\` (`%LOCALAPPDATA%\<suiteId>` on Windows) to prevent `MAX_PATH` exhaustion.
   - Keep installer (`reconcile`/`check`) decoupled from service launches; the `RunLevel = Limited`, `InteractiveToken` Supervisor owns resident services outside SSH process trees.
   - Pass explicit minimal environments on every child launch; never use env vars for persistent config (`SWITCHFRAME_BOOTSTRAP_*` is bootstrap-only) and never block Windows Job breakaway.
   - Silent self-updates and routine suite updates must never prompt UAC.
5. **Public hygiene & portability.** Keep every file organization-neutral, with zero hardcoded user paths, machine names, credentials, private IPs, or literal private-identifier denylists.
6. **Formal requirements live in pure should-be `visions/`.** Keep `visions/*.md` accurate, timeless, and implementation-neutral so any module can be rewritten fresh in place from its vision. Revise visions in place when behavior or invariants change; never commit execution logs, gap lists, or personal effort tracking into public repos.

## Workflow & validation

- All pull requests target **`dev`** (squash-merged). `.github/workflows/validate-and-promote.yml` promotes validated `dev` commits to **`current`** (atomically aliasing `main`), and `.github/workflows/promote-stable.yml` reflects soaked `current` releases onto **`stable`** weekly (or via explicit hotfix dispatch) with zero second build.
- Sole Maintainer: `@ThomasMichon`. Changes under `.github/workflows/`, `.github/actions/`, and `.github/CODEOWNERS` are restricted to `@ThomasMichon`.
- **Two-tier test isolation & host E2E rule:**
  - **Tier 1 (`node tools/run-tests.mjs --tier unit`, default):** Fast pure-unit tests, hygiene lint, syntax checks, and CLI startup probe in a sandboxed per-run environment reporting exact leaf-test wall times against `budgets.json` (never touching host globals).
  - **Tier 2 (`node tools/run-tests.mjs --tier container`):** Runs Tier 1 inside a disposable rootless Podman container (repo mounted read-only; zero writes to host checkout or user state).
  - **OS-boundary (`node tools/run-tests.mjs --tier os-boundary`):** Windows-native qualification suites (`test-pilot-runtime.mjs`, `test-v1-contracts.mjs`) run on disposable Windows CI runners.
  - **Host E2E:** Reproduce issues as Tier 1 or Tier 2 test cases by default. Run live host E2E checks only when you already have high confidence a local change works and must verify a specific local OS situation, using Switchframe's temporary local-override lease pointing at the local worktree.
- **Copilot Code Review & sole-maintainer merge rule (`dev`):** Wait for all required CI checks and Copilot Code Review, and fix every concrete issue Copilot flags. Because Copilot Code Review only reads static diffs and cannot observe live GitHub Actions runs or Windows-native runtime behavior (such as Task Scheduler, NTFS ACLs, or process trees), it may return `COMMENTED` (`Needs a closer look`) with **0 open issues**. Once **all required CI checks pass** and **0 concrete issues remain**, the sole maintainer (or an authorized agent using the maintainer's account) may squash-merge via the repository's configured `dev branch policy: maintainer review (sole maintainer bypass)` ruleset (`gh pr merge --squash --admin --delete-branch`). Never bypass failing CI or unresolved concrete review findings.
- Validate locally before pushing:
  ```bash
  node tools/run-tests.mjs --tier unit
  ```
