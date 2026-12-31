# Review Guidance — Aperture Switchframe

This file guides automated (Copilot) and human pull-request reviews for `aperture-switchframe`. Apply standard high-signal code-review rigor (logic bugs, concurrency races, security/injection flaws, resource leaks, error paths) **and** enforce the system invariants below with a strong hand.

## 0. Review the outcome and converge

- **First pass:** Check the [intended outcome](CONTRIBUTING.md#bring-one-complete-outcome-to-review) against the owning vision. Trace the actual caller, failure behavior and tests. For a handover, distinguish slot selection from the running generation and recovery behavior. Group all known in-scope defects by cause across affected callers. Give the location, trigger, impact and smallest useful correction or proof. Avoid speculative redesign or style churn.
- **Follow-up:** Recheck every prior finding against the current head and tests, not just the overview. A moved line or outdated thread alone proves nothing. Continue the same discussion for the same cause and remedy where supported. Focus on the delta and affected callers; report material regressions and earlier misses, explaining why each matters now.
- **Verdict:** Distinguish fixed, still blocking, newly blocking and optional items. Zero new findings does not mean zero open issues. Do not force a clean verdict, or spend another round on wording when the existing review requirements are met.

## 1. Branch & governance checks

- **Target branch:** Flag any human/feature PR targeting `main`, `current`, or `stable` directly. Routine changes must target `dev`; `.github/workflows/validate-and-promote.yml` promotes validated `dev` commits to `current` (atomically aliasing `main`), and `.github/workflows/promote-stable.yml` reflects soaked `current` releases onto `stable` weekly (or via explicit hotfix dispatch) with zero rebuild.
- **Workflow & CODEOWNERS lockdown:** Changes to `.github/workflows/`, `.github/actions/`, or `.github/CODEOWNERS` are restricted to `@ThomasMichon`.

## 2. Guard fiercely against over-engineering & guard real harm only

Push every change toward **simplicity, clarity, and minimal moving parts**:

- **Reject unnecessary ceremony:** Flag and push back on qualification receipts, provenance chains, custody ledgers, capability-negotiation matrices, lock-supervision frameworks, or multi-layer preflight verifiers where an atomic rename, SHA-256 verification, or simple retry suffices.
- **Guard real harm only:** Every refusal or check must name the concrete harm it prevents (wrong installation, unverified bytes, crossing OS user boundaries, deleting unowned files). Prefer executing the operation and reporting the native failure cause over chains of brittle preemptive assertions.
- **No per-bugfix killswitch env-var flags:** Rollback happens by selecting an immutable Switchframe slot, never by accumulating `DISABLE_*_FIX` legacy-behavior environment variables.
- **Zero-dependency host suites & lean modules:** Keep `runtime/` zero-dependency inspectable JS on official signed Node. Reject new third-party dependencies, host-side Python/npm package provisioning creep (heavy runtimes belong in containers), wrapper abstractions with one caller, or extra background daemons. Flag new monolith growth (files exceeding ~1,000 LOC) for cohesive decomposition.
- **Prefer deletion and consolidation:** Removing code, flags, or redundant tests that no longer earn their cost is a first-class improvement.

## 3. Enforce repeat-safe, idempotent designs

- **Repeat CLI calls must be clear and safe:** Re-running `bootstrap`, `reconcile`, `check`, `promote`, `gc`, `rollback`, `start-supervisor`, or `uninstall` must never duplicate Scheduled Tasks, `PATH` stubs, or registrations. The output must clearly report what happened (`unchanged`, `alreadyRunning`, `rolled-back`, etc.).
- **Consumer-side deduplication:** Protocols, IPC messages, and state transitions must handle duplicate deliveries, overlapping triggers, or retries safely at the consumer (via generation numbers, atomic pointers, single-flight locks, or caller-supplied deduplication keys) rather than assuming exactly-once delivery.

## 4. Protect performance, CI, and resource budgets

- **Hard operational ceilings (enforced by `budgets.json` via `tools/run-tests.mjs`, matching `visions/README.md`):** Flag any change that threatens:
  - CI wall-clock **≤ 3 min per OS** (`suiteMaxMs` in `budgets.json`; if tests grow slow, consolidate or delete slow tests instead of raising budgets)
  - CLI startup within `cliStartupMaxMs` (`150 ms` Linux/macOS; `400 ms` Windows measured baseline)
  - Idle Supervisor **≤ 100 MiB RSS**, **≤ 1% of 1 CPU core** (600 ms/min), and **≤ 1 MiB retained heap growth** across 50 maintenance cycles
  - No-op check ≤ 5 s (hard ceiling 10 s, target < 1 s)
  - Download ≤ 5 min (shallow single-ref Git `--no-tags`, streaming HTTP, SHA-256 blob cache)
  - Prepare ≤ 30 s (hard ceiling 1 min; target < 1 s on warm `envHash`; zero on-target solving, compilation, or `postinstall`)
  - Activation ≤ 1 s and switchover ≤ 5 s (target < 1 s via OS `fs.watch`)
- **Hang guards vs. measured deadlines:** Use one generous shared hang-guard constant to stop stuck operations; never tune a flaky timeout by guessing a larger number. Explicit latency assertions require measured runner baselines.
- **Polite execution:** Reject unbounded parallelism, uncapped Git pack memory, unbuffered large-archive reads in RAM, or slow repeated shell-outs (such as spawning `powershell.exe` in a loop) on hot paths.
- **Disk hygiene (zero unbounded accumulation):** Verify every Switchframe-owned directory stays disk-bounded over long unattended runs: `promote` removes stale files/objects from previous staged promotions and bounds simulated releases; GC reclaims obsolete manager/suite slots, unreferenced runtime footprints, expired/LRU blobs, older retired peer heartbeats, orphaned crash temp files/dirs, and removed-suite Git source stores, and compacts active Git stores periodically — while preserving active, last-known-good, and live-attested footprints.

## 5. Keep Visions pure should-be for write-fresh-in-place revisions

- **`visions/*.md` are the authoritative formal requirements.** Any PR that introduces or changes a contract, invariant, or user-visible behavior must update the matching vision in place so the codebase can be rewritten fresh from its visions without reconstructing old PR history. Reject silent weakening of a vision invariant or non-goal.
- **No execution logs in `visions/`:** Reject progress checklists, gap lists, session notes, or private effort plans inside `visions/` (execution tracking lives outside public repos in the operator's private knowledge repo).

## 6. Protect cross-release state compatibility & process boundaries

- **Cross-release state contract (`schemaVersion` + `N-1`/`N+1` fixtures):** Every persisted JSON record (`config.json`, `current*.json`, `gates.json`, `local-overrides.json`) must carry `schemaVersion`, tolerate and preserve unknown fields on read/modify/write, and never treat unknown fields as authority. Changes to persistent state must pass checked-in `N-1` / `N+1` compatibility fixtures; breaking bumps require a locked, backed-up migration and a pre-selection rollback refusal naming affected records.
- **Single-hop live upgrade:** Check that an already-running Switchframe manager can self-update cleanly to the new commit in one hop without re-bootstrapping, mutating immutable slots, or modifying outer `PATH` stubs.
- **Clean process isolation & `PATH` restraint:** Verify `reconcile`/`check` never spawns suite services directly, every child process uses `buildMinimalEnv` (zero caller/SSH env inheritance, no persistent config env vars), Windows Job breakaway is never blocked, host runtimes and global `PATH` are left unencumbered beyond outer suite `bin\` stubs, and silent updates never trigger UAC.
- **Short paths & sequenced gates:** Verify new suite installations stay outside `switchframe\` (`%LOCALAPPDATA%\<suiteId>`) for Windows `MAX_PATH` safety, and that elevated (UAC), loadout-altering, or work-disrupting changes sit behind explicit sequenced gates rather than running silently.
- **Interactive onboarding, terminal handoff & disabled-setting preservation:** Verify interactive onboarding (`init`) closes `readline` before spawning Git/bootstrap child commands, preserves `--attended` and inherited terminal `stdin`/`stderr` across manager self-update handoffs during attended runs, disables attended prompts and UAC for `--yes`/`--unattended`/non-TTY runs, normalizes relative local repository paths before saving config, rejects conflicting duplicate suite/allowed-suite IDs and embedded URL credentials, and preserves explicit disabled settings (`syncRoot: false`) across config validation, change detection (`??`, not `||`), status, and sync-folder watchers. Copy-pasteable Bash README snippets must run inside a subshell `( tmp="$(mktemp -d)" && trap ... )` so temp cleanup happens immediately without clobbering the caller's shell trap.

## 7. Cleanliness, hygiene, and justified tests

- **Actionable review focus:** Keep findings grounded in concrete bugs, security flaws, broken cross-repo references, or invariant violations with exact impact; avoid speculative ceremony or redundant advisory prose when zero concrete issues remain.

- **Public hygiene:** Reject any hardcoded local user paths, machine names, internal org references, credentials, private LAN IPs, or literal private-identifier denylists.
- **Everything earns its cost — including tests (two-tier isolation):** Tests must be either **Tier 1 pure unit** (`node tools/run-tests.mjs --tier unit`, fast `< 1 s` per leaf test, sandboxed env, zero host-global mutation, enforced by `budgets.json`), **Tier 2 containerized** (`--tier container` in disposable rootless Podman), or explicitly justified **OS-boundary** Windows qualification tests run on disposable CI runners. Agents reproduce bugs as unit or containerized tests and run live host E2E checks only when high confidence already exists for a specific local OS situation (using Switchframe's temporary local-override lease). Every added test must fail without the fix; reject tests of constants, re-exports, types, or prose, and delete redundant tests. Verify cleanup in `finally` blocks so tests never leave stray Scheduled Tasks, processes, or temp files behind.
