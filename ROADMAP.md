# Aperture Switchframe Roadmap

Last updated: 2026-12-27

Authoritative intent lives in [visions/README.md](visions/README.md). This roadmap describes what is already shipped on `stable` / `current` / `main`, the standing engineering gates every contributor and agent must preserve, and the remaining build-out phases.

---

## Shipped Foundation (Live on `current` / `main` and `stable` baseline)

- **Per-user atomic installer, single-process ESM dispatch & zero-tolerance peer drain:** Immutable version slots, flat `%LOCALAPPDATA%\<suiteId>` suite roots (Windows `MAX_PATH`-safe), stable outer `PATH` stubs, in-process ESM CLI dispatch (eliminating wrapper child overhead), zero-tolerance superseded-peer draining (reaping idle old peers promptly while honoring active-work drain ceilings), native Windows `schtasks.exe /Create /XML` (`RunLevel = Limited`, `InteractiveToken`, `Priority = 4`), native macOS `launchd` (`~/Library/LaunchAgents`) & Linux `systemd --user` (`~/.config/systemd/user`) registration with zero-`sudo` silent updates, `fs.watch` + 30-minute backup config poll, Named Pipe / Unix socket IPC, and live peer adoption across restarts.
- **Interactive cold GitHub README onboarding (`switchframe init`):** Guided interactive bootstrap prompting only for canonical machine ID (with opaque hostname detection), optional knowledge/loadout repo, baseline/allowed suites, and sync root (with persisted `syncRoot: false` opt-out), rendering a Final Confirmation Summary before mutating disk, closing `readline` and preserving `--attended` + inherited terminal stdio across initial manager handoff, and supporting `--yes` (non-interactive prompt skipping), `--unattended` (disabling attended bootstrap/UAC prompts), and `--dry-run` automation.
- **Zero-dependency host suites:** Enforces zero-dependency host-native apps (inspectable Node ESM on the bundled runtime or single binaries) and rejects retired host Python wheel / npm `.tgz` provisioning at manifest decode.
- **4-layer dynamic loadout, sync-root support & per-suite fault isolation:** Resolves base suite defaults → bound consuming-harness overlay → tracked operator `loadout.json` (Git, local folder, or offline-tolerant file-sync root such as OneDrive) → `local-overrides.json`, with per-suite slot-read fault isolation (`skippedSuites`) and shared committed-loadout guards across `reconcileSuiteRuntime`, crash-backoff retries, and `spawnServicePeer`.
- **Unified sequenced gate handoff (`gate export` / `gate drain`):** Machine-readable SHA-256 `planHash`-bound gate export and fail-closed batch drain contract so `aperture maintain` drains pending Switchframe sequenced gates inside a single reviewable plan and single batched UAC/`sudo` elevation.
- **Cross-release state contract, idle-footprint budgets & two-track release train:** Explicit `schemaVersion` + unknown-field preservation on read/modify/write, checked-in `N-1`/`N+1`/`v2` compatibility fixtures, pre-selection rollback refusal for breaking schema bumps, `budgets.json` timed unit + 50-cycle idle-footprint regression checks, `dev -> current` auto-promotion, and post-soak `stable` release baseline verified across Windows x64 + ARM64 and Tier 2 Linux CI.
- **Bounded automatic GC & Desired-State Ledger:** Reconciles every enrolled suite's complete declared footprint (`apps`, `resources.stateDirs`, `resources.systemDeps`, `resources.containers`, and `retirements[]`) against `applied-ledger.json` (`switchframe ledger`) using three retention classes—auto-retiring removed Class A commands/daemons/jobs, two-phase mark-and-sweep GC of orphaned Class B `cache`/`runtime` directories after `keepSlots` eviction, cross-suite refcounting of Class C `systemDeps` into `pendingMaintenance`, and rollback-safe preservation/archiving of Class C `durable` state—alongside obsolete slot/env/blob pruning.

---

## Standing Engineering Gates

1. **Zero-UAC silent updates:** Only initial bootstrap or explicit operator-invoked gate/maintenance runs may prompt elevation. Routine manager self-updates and suite updates never trigger UAC or `sudo`.
2. **Hard budgets (`budgets.json`):** CI `≤ 3 min/OS`, CLI warm startup `≤ 150 ms` on Linux/macOS (`≤ 400 ms` on Windows), idle Supervisor `≤ 100 MiB RSS` / `≤ 1%` of 1 CPU core (`600 ms/min`) / `≤ 1 MiB` retained heap growth per 50 cycles.
3. **Two-tier test isolation:** Every test is either **Tier 1 pure unit** (`< 1 s` per leaf test, sandboxed env, zero host mutation) or **Tier 2 containerized / isolated OS qualification**. Keep host-E2E checks narrow and deliberate.
4. **Cross-release compatibility:** Never break `N-1`/`N+1` state reads without a `schemaVersion` bump, atomic backed-up migration, and rollback refusal. No per-bugfix `DISABLE_*_FIX` env-var killswitches.
5. **Guard real harm only:** Every refusal names the concrete harm it prevents (wrong installation, unverified bytes, OS user boundary violation, deleting unowned files).

---

## Upcoming Phases

### Phase 3.5 — Long-Term Update Reliability, Health Monitoring & `stable` Upgrade/Rollback Gate *(Active Next)*
- **Automated `N-1 -> N -> N+1 -> rollback to N` `stable` promotion gate:** Gate `promote-stable.yml` on an automated multi-version compatibility harness that initializes real persisted state on `N-1` (previous stable), upgrades to `N` (current stable), upgrades to `N+1` (incoming `current` candidate), verifies health and ledger/state integrity, and rolls back cleanly to `N`—rejecting promotion and staying on `N` if any transition fails.
- **Continuous update health monitoring:** Expose structured update-track health telemetry (active track, last successful reconcile, consecutive failure count, peer drain/restart health, and rollback readiness) so silent regressions on `current` are surfaced before `stable` cut.

### Phase 4 — Signed Release Attestation & Offline Fleet Distribution
- Optional publisher-signed promotion manifests and local read-only mirror / air-gapped cache verification while keeping inspectable unsigned source fully supported for local development.
