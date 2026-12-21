# Suites and applications

Part of the [suite installer vision](README.md).

## Enroll a suite, not a repository

A suite has a stable identity and a small, fast-to-parse top-level `suite.json` manifest at its selected source root. The root may be a folder inside a Git repository. To prevent `suite.json` from growing unwieldy when a suite contains many packages and SHA-256 hashes, bulky per-platform dependency locklists, runtime catalogs, and file integrity lists split into a companion `manifest\` directory (for example `manifest\runtimes.json` and `manifest\envs\<env>.<os>-<arch>.json`), so each target machine reads only the files for its own OS and architecture. A repository can therefore contain unrelated suites or alternative implementations of one suite. A Git commit alone does not identify which one to install.

An empty repository or a selected folder with no manifest is not a suite: refuse without leaving a footprint. A valid suite with no applications **is** installable. It has a management entry, an observable empty selection and, if approved, an update registration. It needs no dummy executable. A later bad candidate leaves the last accepted selection and registration intact, even if the last accepted selection was empty. Once a valid candidate appears, the existing installation can adopt it without another bootstrap.

## Zero-dependency host suites & content-addressed runtime caching

Host-native suites remain **zero-dependency**: inspectable source running on Switchframe's bundled signed runtime (such as Node ESM) or single self-contained binaries. Switchframe does **not** provision host-side Python virtual environments, Python wheels, or npm package trees—anything requiring heavy package ecosystems or toolchains belongs inside an OCI container managed by the container layer rather than unpacked onto the host OS.

- **Supported host artifact classes:** pinned signed runtime archives (such as Node for the target OS/architecture), single self-contained binaries, and static/bundled suite files.
- **No on-target solving or building:** `promote` resolves exact OS/architecture-specific artifacts and records their SHA-256 hashes. Target machines never run dependency solvers, compilers, `setup.py`, or `postinstall` lifecycle scripts.
- **Local-first, hash-verified cache lookup:** Switchframe resolves each artifact by SHA-256 in order: its local content-addressed blob cache (under a short sibling directory such as `%LOCALAPPDATA%\.aperture\`), optional operator-configured read-only local/shared `cacheDirs`, artifacts bundled inside the promoted footprint, and finally configured remote URLs or release assets (streamed and hashed on the fly). A cache supplies bytes only; the authenticated manifest hash governs trust.
- **Deduplicated immutable runtime footprints (`envHash`):** Each pinned runtime footprint hashes `(kind + runtime SHA-256 + platform)` into an immutable shared directory sealed atomically upon completion. When a new suite version changes only application code and keeps the same `envHash`, preparation is an instant cache hit (< 1 s) and avoids unpacking thousands of files that trigger Windows Defender scan storms.
- **Automatic safe cache & slot purging:** Switchframe automatically purges unreferenced runtime footprints, expired/LRU-exceeded cached blobs, and old slots outside the recovery window after updates—never deleting active, last-known-good, or live-attested in-use footprints, and deferring locked Windows files to the next pass.

## Coexistence and local development

Installation identity is independent of the suite's current source revision. One operator can have multiple suites, or independent instances of one suite, on the same machine. Each has a distinct footprint, policy, registrations and application data by default. An installation must not silently take over another's resources, even when both declare an application or command with the same name.

An operator can temporarily use a working directory, including uncommitted changes, or a fork and selected subfolder for **one** installation on **one** machine. The registered source and its pin or follow policy remain intact. Display both the registered and effective sources and the identity of the bytes tested. Wakes respect the override; they cannot switch it back or promote a development build. Clearing it restores the registered policy without erasing data or overwriting another installation. An override does not grant new build, account, startup or publication permissions.

## Running versions are peers

Five versions of one installation can be alive together. Each running generation owns its private runtime state. One machine-local selection names the winner for new work; older generations stop taking new work and wind down only the transactions and resources they still own. The winner need not get four acknowledgments to start.

Shared user state outlives every peer. If concurrent changes are safe, the peers need no global lock. Otherwise the state owner keeps write authority with the data, not in a version's private directory, and rejects a former owner's late write or release. A blocked or incompatible resource reports its own condition and recovery path; it does not prevent an otherwise healthy generation from starting or serving unrelated work.

The installer **only** acquires, prepares, verifies, and atomically flips `current.json`; it never spawns suite services directly. Running an install or update over SSH therefore never passes an SSH environment, terminal, or SSH Job Object to any running service. A `PATH` redirect suffices for an on-demand command (`kind: "command"`), but it does nothing until someone calls it. For resident services (`kind: "service"`) and recurring app jobs (`kind: "job"`), the independently launched local **Switchframe Supervisor** (started cleanly by the OS user-session scheduler—Windows Task Scheduler with `RunLevel = Limited` and `InteractiveToken`, or `launchd`/`systemd --user`) watches `current.json` via OS `fs.watch`, immediately spawns the new generation from the new slot, and lets the older generation detect the flip, stop admitting new work, drain, and exit on its own. Apps with a compatible outer shell may alternatively opt into `in-process` reload via `fs.watch`. Passive CLI status (`switchframe status`) remains purely read-only file inspection; active service control (`service restart` / `stop`) uses a local per-user Named Pipe / Unix domain socket with zero TCP ports.

**Clean process boundaries and job-breakaway.** All process-to-process launches—in both the installer and the Supervisor—must construct an explicit, minimal environment (OS essentials plus declared runtime paths only, passing slot/env/data/generation locations via CLI arguments or per-generation launch files, never inheriting caller or SSH env vars), and must never trap independently owned long-running services inside a restrictive or kill-on-close Windows Job Object that blocks Job breakaway.

Show which generation actually started and can answer for itself. Show separately which resources it can serve. A new process can be live while an old process still owns a database write or finishes a request. Peers use the switchover helper to stop admitting obsolete work, transfer resources safely and retire; those steps do not gate startup. If startup fails or the new process never answers within its start budget, report that condition rather than inferring success from a selected slot or a process ID. A stale response cannot confirm a later selection of the same version.

When an operator rolls back, the older release returns as a **new peer**. If it understands the authoritative user files, it must recover from those files, rebuild its own indexes and resume transactions. A newer peer's cache format, stale grant or missing scratch is not incompatible user data. If the files themselves use an unsupported format, identify that resource without rewriting it.

## Declare integration; keep application semantics with the app

Suites name their desired user-level resources: public commands, recurring jobs, login starts and background service entries. The installer plans the changes, reconciles supported declarations through the appropriate platform owner, records exactly what this installation owns, and withdraws only those resources. Declarations do not claim arbitrary global names or create machine-wide privileges. A suite's **update timer** checks its source; an app's **scheduled job** performs app work. They are separate resources with separate lifetimes.

The incoming release owns migration of its application data. A lock, damaged old state or slow migration cannot veto installing verified bytes and selecting the new generation for new calls. Selection is not a claim that the new worker is ready to write. An app that cannot safely open its state reports migration or readiness failure and does not corrupt or recreate data. The app or its service owner reports readiness for the selected version through the separate switchover utility. The bootstrap and updater never invoke the app to obtain a health result; failed health never silently rolls back binaries or data.

Retain a recovery window of recent versions as well as known-good and genuinely in-use slots. A background service or a resource owner can attest which installation, generation and physical slot it uses and when it released them. An unknown lifetime is reason to defer collection, not a license to kill a process. For applications that need uninterrupted service, the installer makes old and new slots available together; the app or its service owner handles readiness, state-writer handover, traffic and drain. A simple scheduled app should not need a handover protocol to install.

## Desired-State Ledger and cruft-free evolution

As suites evolve across months and years—adding and removing commands, resident daemons, recurring jobs, state directories, replaceable containers, and host prerequisites—imperative `v1 → v2 → v3` migration scripts become brittle whenever an offline host jumps across many releases, rolls back, or recovers from an interrupted update.

Instead, Switchframe uses **level-triggered desired-state reconciliation backed by an Owned-Resource Ledger (`applied-ledger.json`)**:

1. **Complete per-generation declaration:** Each release's `suite.json` declares the complete resource set that generation owns—`apps` (commands, services, jobs), `rootCommand`/`aliases`, optional `resources` (`stateDirs`, `systemDeps`, `containers`), and optional `retirements[]` strictly for pre-ledger legacy artifacts or explicit durable state transitions.
2. **Single pure diff on every transition:** Switchframe persists `applied-ledger.json` (`schemaVersion: 1`, `N-1`/`N+1` compatible) recording every resource it has created, keyed by `(suiteId, kind, id)` with its `retentionClass`. Upgrades, arbitrary multi-version jumps, rollbacks, and suite withdrawals all run the same pure diff `diff(Desired(G_new), OwnedLedger)`:
   - In `Desired`, absent from `Ledger` → create/start.
   - In both, hash changed → reconcile/switchover.
   - In `Ledger`, absent from `Desired` → retire/reclaim strictly according to retention class.
3. **Three explicit retention classes:**
   - **Class A — Ephemeral / Derived (`command`, `service`, `job`, `stub`, managed `container`):** Retired and removed automatically once absent from `Desired` and its retiring peer drains. Removing a daemon from `suite.json` requires zero migration code.
   - **Class B — Reproducible Cache / Runtime (`stateDirs` with `class: "cache"` or `"runtime"`):** Two-phase **mark-and-sweep**. Marked `orphanedAt` with `orphanedFromRevision` when absent from `Desired`; preserved while that revision remains in the `keepSlots` rollback window (so rollback restores it cleanly), then automatically swept by GC once evicted and no live process references it.
   - **Class C — Durable User State & System Dependencies (`stateDirs` with `class: "durable"`, `systemDeps`):** Never silently deleted on activation. Shared `systemDeps` are **reference-counted across all enrolled suites** in `applied-ledger.json`; when a dependency's refcount reaches `0`, Switchframe records a reviewable removal item in `pendingMaintenance` for the batched maintenance runner (`aperture maintain`). Durable `stateDirs` stay preserved by default unless an explicit `retirements[]` entry declares `archive` (moved safely into `<suiteDir>/state/archive/` once `keepSlots` ages out) or `queue-maintain-purge` (surfaced to the operator in `pendingMaintenance`).

