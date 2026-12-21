# Aperture Switchframe Roadmap

Last updated: 2026-12-18

Authoritative intent lives in [visions/README.md](visions/README.md). This roadmap describes what is already shipped on `current` (and `main`), the standing engineering gates every contributor and agent must preserve, and the upcoming build-out phases.

---

## Shipped Foundation (Live on `current` / `main`)

- **Per-user atomic installer & single Supervisor:** Immutable version slots, flat `%LOCALAPPDATA%\<suiteId>` suite roots (Windows `MAX_PATH`-safe), stable outer `PATH` stubs, native Windows `schtasks.exe /Create /XML` (`RunLevel = Limited`, `InteractiveToken`, `Priority = 4`), `fs.watch` + 30-minute backup config poll, Named Pipe / Unix socket IPC, and live peer adoption across restarts.
- **Zero-dependency host suites:** Enforces zero-dependency host-native apps (inspectable Node ESM on the bundled runtime or single binaries) and rejects retired host Python wheel / npm `.tgz` provisioning at manifest decode.
- **4-layer dynamic loadout & per-suite fault isolation:** Resolves base suite defaults → bound consuming-harness overlay → tracked operator `loadout.json` → `local-overrides.json`, with per-suite slot-read fault isolation (`skippedSuites`) and shared committed-loadout guards across `reconcileSuiteRuntime`, crash-backoff retries, and `spawnServicePeer`.
- **Cross-release state contract & budgets:** Explicit `schemaVersion` + unknown-field preservation on read/modify/write, checked-in `N-1`/`N+1` compatibility fixtures, pre-selection rollback refusal for breaking schema bumps, `budgets.json` timed unit runner, and `dev -> current -> stable` promotion pipelines.
- **Bounded automatic GC & Desired-State Ledger:** Reconciles every enrolled suite's complete declared footprint (`apps`, `resources.stateDirs`, `resources.systemDeps`, `resources.containers`, and `retirements[]`) against `applied-ledger.json` (`switchframe ledger`) using three retention classes—auto-retiring removed Class A commands/daemons/jobs, two-phase mark-and-sweep GC of orphaned Class B `cache`/`runtime` directories after `keepSlots` eviction, cross-suite refcounting of Class C `systemDeps` into `pendingMaintenance`, and rollback-safe preservation/archiving of Class C `durable` state—alongside obsolete slot/env/blob pruning.

---

## Standing Engineering Gates

1. **Zero-UAC silent updates:** Only initial bootstrap or explicit operator-invoked gate/maintenance runs may prompt elevation. Routine manager self-updates and suite updates never trigger UAC.
2. **Hard budgets (`budgets.json`):** CI `≤ 3 min/OS`, CLI warm startup `≤ 150 ms` on Linux/macOS (`≤ 400 ms` on Windows), idle Supervisor `≤ 100 MiB RSS` / `≤ 1%` of 1 CPU core.
3. **Two-tier test isolation:** Every test is either **Tier 1 pure unit** (`< 1 s` per leaf test, sandboxed env, zero host mutation) or **Tier 2 containerized** (disposable rootless OCI container). Keep host-E2E checks narrow and deliberate.
4. **Cross-release compatibility:** Never break `N-1`/`N+1` state reads without a `schemaVersion` bump, atomic backed-up migration, and rollback refusal. No per-bugfix `DISABLE_*_FIX` env-var killswitches.
5. **Guard real harm only:** Every refusal names the concrete harm it prevents (wrong installation, unverified bytes, OS user boundary violation, deleting unowned files).

---

## Upcoming Phases

### Phase 1 — Unified Gate Handoff for Sync-Backed Machine Maintenance *(Next)*
- Expose a clean machine-readable gate export/execution contract so `aperture-harness`'s single-command `maintain` runner drains pending Switchframe sequenced gates inside the exact same reviewable plan and **single batched UAC/`sudo` elevation** as host maintenance tasks.
- Support resolving an optional configured user file-sync root (OneDrive on Windows by default, or equivalent sync folder on macOS/Linux) for offline-tolerant bootstrap configs, status receipts, and tracked loadouts.

### Phase 2 — First-Class `stable` Release Cuts & Multi-Day Soak Qualification
- Qualify the weekly `current -> stable` promotion workflow (`promote-stable.yml`) and hotfix lane across x64 and ARM64 Windows hosts.
- Add automated idle-footprint regression checks (RSS, CPU ms/min, retained heap growth over 50 cycles) against `budgets.json`.

### Phase 3 — Native macOS & Linux Supervisor Parity
- Complete native `launchd` (macOS, Apple Silicon + x64) and `systemd --user` (Linux) Supervisor registration and qualification suites matching the Windows Scheduled Task contract (`RunLevel=Limited`, clean minimal env, zero-`sudo` silent updates).
- Add containerized Tier 2 Linux qualification runs in CI.

### Phase 4 — Signed Release Attestation & Offline Fleet Distribution
- Optional publisher-signed promotion manifests and local read-only mirror / air-gapped cache verification while keeping inspectable unsigned source fully supported for local development.
