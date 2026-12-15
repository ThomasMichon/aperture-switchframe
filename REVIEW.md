# Review Guidance — Aperture Switchframe

This file guides automated (Copilot) and human pull-request reviews for `aperture-switchframe`. Apply standard high-signal code-review rigor (logic bugs, concurrency races, security/injection flaws, resource leaks, error paths) **and** enforce the system invariants below with a strong hand.

## 1. Branch & governance checks

- **Target branch:** Flag any human/feature PR targeting `main` directly. Routine changes must target `dev`; `main` is updated automatically by `.github/workflows/validate-and-promote.yml`.
- **Workflow & CODEOWNERS lockdown:** Changes to `.github/workflows/`, `.github/actions/`, or `.github/CODEOWNERS` are restricted to `@ThomasMichon`.

## 2. Guard fiercely against over-engineering

Push every change toward **simplicity, clarity, and minimal moving parts**:

- **Reject unnecessary ceremony:** Flag and push back on qualification receipts, provenance chains, custody ledgers, capability-negotiation matrices, lock-supervision frameworks, or multi-layer preflight verifiers where an atomic rename, SHA-256 verification, or simple retry suffices.
- **No unnecessary dependencies or indirection:** Keep `runtime/` zero-dependency inspectable JS running on official signed Node. Reject new third-party packages, wrapper abstractions with one caller, or extra background daemons when the single Supervisor already owns that loop.
- **Prefer deletion and consolidation:** If a bug stems from duplicated state or fragile coordination, prefer eliminating the duplicate state over adding another guard or repair script.

## 3. Enforce repeat-safe, idempotent designs

- **Repeat CLI calls must be clear and safe:** Re-running `bootstrap`, `reconcile`, `check`, `promote`, `gc`, `rollback`, `start-supervisor`, or `uninstall` must never duplicate Scheduled Tasks, `PATH` stubs, or registrations. The output must clearly report what happened (`unchanged`, `alreadyRunning`, `rolled-back`, etc.).
- **Consumer-side deduplication:** Protocols, IPC messages, and state transitions must handle duplicate deliveries, overlapping triggers, or retries safely at the consumer (via generation numbers, atomic pointers, single-flight locks, or caller-supplied deduplication keys) rather than assuming exactly-once delivery.

## 4. Protect performance and resource budgets

- **Hard operational ceilings:** Flag any change that threatens:
  - No-op check ≤ 10 s (target < 1 s)
  - Download ≤ 5 min (shallow single-ref Git `--no-tags`, streaming HTTP, SHA-256 blob cache)
  - Prepare ≤ 1 min (target < 1 s on warm `envHash`; prebuilt artifacts only — never solve graphs, compile, or run `postinstall` on target machines)
  - Activation ≤ 1 s and switchover ≤ 5 s (target < 1 s via OS `fs.watch`)
  - Idle Supervisor ~0% CPU (no tight polling loops)
- **Polite execution:** Reject unbounded parallelism, uncapped Git pack memory, unbuffered large-archive reads in RAM, or slow repeated shell-outs (such as spawning `powershell.exe` in a loop) on hot paths.
- **Disk hygiene (zero unbounded accumulation):** Verify every Switchframe-owned directory stays disk-bounded over long unattended runs: `promote` removes stale files/objects from previous staged promotions and bounds simulated releases; GC reclaims obsolete manager/suite slots, unreferenced envs, expired/LRU blobs, older retired peer heartbeats, orphaned crash temp files/dirs, and removed-suite Git source stores, and compacts active Git stores periodically — while preserving active, last-known-good, and live-attested footprints.

## 5. Keep Visions pure should-be for write-fresh-in-place revisions

- **`visions/*.md` are the authoritative formal requirements.** Any PR that introduces or changes a contract, invariant, or user-visible behavior must update the matching vision in place so the codebase can be rewritten fresh from its visions without reconstructing old PR history.
- **No execution logs in `visions/`:** Reject progress checklists, gap lists, session notes, or private effort plans inside `visions/` (execution tracking lives outside public repos in the operator's private knowledge repo).

## 6. Protect auto-update compatibility & process boundaries

- **Single-hop live upgrade & schema tolerance:** Check that an already-running Switchframe manager on `main` can self-update cleanly to the new commit in one hop without re-bootstrapping, breaking existing `config.json` / `current.json` / `current-manager.json` files, mutating immutable slots, or modifying outer `PATH` stubs. Config and manifest parsers must tolerate unknown fields from newer companion suites cleanly.
- **Clean process isolation & `PATH` restraint:** Verify `reconcile`/`check` never spawns suite services directly, every child process uses `buildMinimalEnv` (zero caller/SSH env inheritance, no persistent config env vars), Windows Job breakaway is never blocked, host runtimes (such as Python 3.9) and global `PATH` are left unencumbered beyond outer suite `bin\` stubs, and silent updates never trigger UAC.
- **Short paths & sequenced gates:** Verify new suite installations stay outside `switchframe\` (`%LOCALAPPDATA%\<suiteId>`) for Windows `MAX_PATH` safety, and that elevated (UAC), loadout-altering, or work-disrupting changes sit behind explicit sequenced gates rather than running silently.

## 7. Cleanliness, hygiene, and focused tests

- **Public hygiene:** Reject any hardcoded local user paths, machine names, internal org references, credentials, private LAN IPs, or literal private-identifier denylists.
- **Focused tests:** Require targeted regression tests for new behavior or fixed bugs (not coverage padding). Verify cleanup in `finally` blocks so tests never leave stray Scheduled Tasks, processes, or temp files behind.
