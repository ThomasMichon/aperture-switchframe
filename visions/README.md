# Aperture Switchframe: an independent suite installer

Last revised: 2026-12-18

An operator can install, pin, switch, recover or withdraw a **suite** without an agent, administrator rights or a running manager. **Aperture** is the vendor namespace; `aperture-switchframe` is the installer and `switchframe` is its command. A suite releases independently of the installer. Each operation concerns one installation, for one owner, in one environment.

## Bootstrap once, update within that configuration

A user or an agent registers Switchframe once on a machine. That registration covers automatic updates of Switchframe from its configured product source. Each target suite has its own source and update policy. Adding a suite does not register another copy of Switchframe. The same bootstrap can change an existing configuration; routine product and suite releases require neither a repeat bootstrap by the operator nor a new registration.

The suite configuration names its repository or local checkout and where to obtain the branch, revision or pin to follow. That selection can come from a different repository than the suite.

Git is the normal transport for Switchframe, suite and pin repositories. A private Git repository is sufficient: ordinary ref and file reads must not require a separate package feed, a forge API, a `gh` login or a Switchframe account. Use the invoking OS user's existing Git configuration and credential helper. Switchframe does not collect, issue or store Git credentials. When a release explicitly uses GitHub release assets, `gh` may download those assets using its own configured credentials; that is optional, not the path for ordinary Git content.

Switchframe resolves that configuration, installs the initial version and sets up automatic updates. The updater handles Git sync, release assets or the result of local source promotion, as configured. Enrollment authorizes routine updates from that source; a new revision does not need another user approval. A failed update leaves the last working version installed.

Switchframe owns its per-installation source store. It keeps a local registration for each suite: suite identity, upstream source, target release track and refspec, and any source override. The default is the suite's configured release track (`stable` or `current`; legacy `main` maps to `current`). An installation can also name several pin sources, such as harness repositories. A pin source can describe multiple suites and their sources and targets. A pin specifies whether its commit represents a promoted release track (`stable`/`current`/`main`) or `dev`; a commit ID alone does not determine the install procedure. Conflicting declarations must not silently select a different source. Record the revision resolved for each update without converting a followed branch into a permanent pin.

## One promotion contract, two uses of the same snapshot

Switchframe provides a common `promote` operation that any suite can invoke on development source. Give it one resolved `dev` revision and an output folder. Its output is install-ready without the dev checkout. The producer may use that folder directly or commit its contents to a release channel. A new commit on `dev` alone does not change a release channel; publishing promotion output need not rewrite branch history or reproduce that output with a second build.

**Two-track release train (`current` and `stable`).** Both Switchframe and managed suites support two release tracks delivered through the exact same immutable slot mechanism with no extra updaters:
- **`current`** (legacy alias: `main`): Promoted automatically from validated `dev` for dogfood and pilot installations.
- **`stable`:** Cut on a calm weekly cadence (plus qualified hotfixes) from a soaked `current` revision for everyday installations.

| Suite target | Source selected locally | Install from |
|---|---|---|
| Follow `stable` or `current` (legacy `main`) | Current upstream release track | The checkout directly |
| Pin from a release track | Exact promoted commit | The checkout directly |
| Follow `dev` | A per-suite staging folder on this machine | The complete footprint a user or agent publishes there, on their cadence |
| Pin from `dev` | A staging folder for the requested dev commit | The footprint prepared there by the user or agent; a pin change does not reuse an old target's staging folder |

**Promotion prepares; deployment consumes.** Scheduled deployment never builds or promotes a suite. For `dev`, create the staging folder empty, report where to publish, and leave the installed version alone until a ready footprint appears. An upstream dev commit is not itself a deployment event. If the user points a suite at an existing local folder, treat that folder as authoritative and do not populate it, pull it or merge files into it. The user or their agent can prepare a release, a dev snapshot or a deliberate mixture. Identify local installs by the bytes actually staged; do not claim a mixed footprint came wholly from a Git revision. Local staging does not publish to an upstream release track.

Switchframe itself has a narrower policy: each maintenance round checks the installation's selected upstream release track (`stable` or `current`, with legacy `main` mapping to `current`) or an explicitly configured **release-equivalent** local checkout recorded in Switchframe's installation config file. Neither local source is pulled or promoted automatically; a user or agent must promote Switchframe's own `dev`. Distinguish the offered product revision from the program actually running; a source lookup is not activation.

**No environment variables for persistent configuration.** Persistent settings for Switchframe and every installed suite—sources, pins, local overrides, cadences, cache directories, and registrations—live in file-based installation configuration, never in user or machine environment variables. Environment variables may be accepted **during bootstrap execution only** as an optional alternative to passing CLI parameters when seeding that file-based configuration. (Standard OS profile variables such as `LOCALAPPDATA` or `HOME` are used only to locate default user directories.) A running Switchframe Supervisor watches its configuration file (`fs.watch`) and runs an independent backup config check (default 30 minutes) separate from remote update intervals, applying valid changes live without requiring a manual restart.

Switchframe is itself versioned software. Under the machine's product update policy, a promoted compatible product release is acquired and activated automatically in a new immutable slot. The new manager takes responsibility for subsequent suite updates through the original management entry, without editing `PATH`, re-enrolling suites, or triggering UAC. A suite publication cannot select a manager. [Manager succession](automatic-updates.md#one-registration-across-manager-versions) describes what happens when the new manager cannot take over.

## Separate delivery, activation and execution

By default, installation writes the invoking user's files and every command, scheduled job, and resident service runs as that same normal (non-elevated) OS user—never as Administrator or a separate Switchframe service account. Minimize host-machine changes, especially anything requiring Windows UAC (which is finicky on developer VMs; Linux `sudo` is far cleaner). On Windows, an explicit user-invoked `switchframe bootstrap` may show a **one-time UAC prompt** solely to register the single Switchframe Supervisor Scheduled Task (`RunLevel = Limited`, `LogonType = InteractiveToken`, `AtLogOn` + watchdog + restart-on-failure, pointing to the stable outer launcher). Silent Switchframe self-updates, routine suite updates, and adding or removing suites **never** trigger UAC; a non-admin `--no-uac` fallback remains available.

**Short, flat suite roots outside the Switchframe folder (Windows `MAX_PATH` hygiene).** To keep Windows `MAX_PATH` safe without forcing global registry or OS policy changes, Switchframe does **not** nest managed suites inside the `switchframe` folder. Each managed suite gets its own short directory directly under the user-local app data root (such as `%LOCALAPPDATA%\<suiteId>\` on Windows, or an operator-configured `installRoot`), with compact internal segments. Shared content-addressed artifact blobs and deduplicated prepared environments also live under short sibling directories (such as `%LOCALAPPDATA%\.aperture\`).

**Host runtime, zero-dependency suites, and `PATH` restraint.** Developer machines carry pre-installed runtimes and carefully configured `PATH` values. Switchframe registers only its own stable outer suite binstub directories on `PATH` (once, without duplication) and isolates its bundled runtime inside Switchframe-managed footprints—never replacing host runtimes and never forcing other apps or agents to mutate `PATH` or environment variables when invoking suite tools. Host-native suites stay strictly **zero-dependency** (inspectable scripts on the bundled signed runtime or single self-contained binaries); heavy language runtimes, Python virtual environments, and npm package trees belong in OCI containers, not host-side package provisioning.

**Cross-release runtime state contract.** Every Switchframe-owned persisted JSON record (`config.json`, `current.json`, `current-manager.json`, `gates.json`, `local-overrides.json`, peer heartbeats) carries an explicit `schemaVersion`. Within a schema version, readers validate known fields, tolerate unknown fields at every object level, and preserve them on read/modify/write; unknown fields never grant authority or enable features an older reader does not understand. Release `N` must read both `N-1` and `N+1` records cleanly, guarded in CI by checked-in fixtures. A breaking state change requires a `schemaVersion` bump, an atomic backed-up migration under the single-flight lock, and a **pre-selection rollback refusal** naming the affected records and backup recovery path. Rollback selects a prior immutable slot—never accumulating per-bugfix legacy-behavior environment variable flags.

**Guard real harm only.** Every refusal or check must name the concrete harm it prevents (acting on the wrong installation, executing unverified bytes, crossing OS user boundaries, or deleting unowned files). Prefer running the operation and reporting the native failure cause over chains of brittle preemptive assertions.

**Atomic whole-suite install with config-driven app self-election.** Switchframe installs and selects complete suites atomically—keeping packaging, verification, and rollback simple with no partial-suite install states. Individual apps and services within a suite elect whether to run or stay dormant based on layered machine/harness/knowledge-repo configuration; changing which **suites** are enrolled on a machine is reconciled cleanly at the Switchframe layer.

**Explicit sequenced gates unified with sync-backed machine maintenance.** Most updates (routine suite slots, bug fixes, non-disruptive refreshes) apply automatically with no user prompt. On-machine updates that require Windows UAC (or Linux `sudo`), alter a machine's enrolled loadout, or risk shutting down or disrupting active work sit behind **explicit, sequenced gates**. Switchframe assumes a personal file-sync engine (OneDrive on Windows by default, or an equivalent configured sync root on macOS/Linux) is available for cross-machine desired state, bootstrap/recovery queues, and receipts. Downstream work accumulates cleanly behind pending gates without being lost; when the operator sits down at that machine, a **single non-admin local maintenance command** (provided by the enrolled harness or Switchframe's gate runner) presents all pending gates and host maintenance together, runs non-admin steps directly, and executes the entire elevated batch under **at most one UAC/`sudo` prompt**.

**End-to-end performance and resource budgets.** Switchframe and every compatible suite must meet strict operational ceilings so busy fleet machines never time out or suffer memory-induced process-spawn cancellations:
- **CLI startup:** ≤ 150 ms on Linux/macOS (≤ 400 ms on Windows, reflecting Windows Node process spawn overhead).
- **Idle Supervisor footprint:** ≤ 100 MiB RSS, ≤ 1% of 1 CPU core (600 ms/min), and ≤ 1 MiB retained heap growth across 50 maintenance cycles.
- **No-op check:** ≤ 5 seconds (hard ceiling 10 s; target < 1 s).
- **Download / acquire:** **≤ 5 minutes** hard ceiling (warm-cache target < 15 s), using shallow single-ref Git fetches (`--no-tags`), streaming downloads, and a SHA-256 local blob cache.
- **Prepare install footprint (runtime + verification):** **≤ 30 seconds** (hard ceiling 1 min; warm-cache target < 5 s; < 1 s when `envHash` is unchanged), using prebuilt artifacts only—no on-target dependency solving, compilation, or package lifecycle scripts.
- **Atomic selection:** ≤ 1 second (target < 50 ms).
- **Switchover (once detected):** **near-instant** (≤ 5 seconds cold start; target < 1 s via OS `fs.watch`).
- **Polite background execution:** single-flight locking (one reconcile/prepare at a time), below-normal CPU priority for background child processes, bounded worker concurrency (2–4), low Git pack memory caps, and Defender-friendly file-count budgets enforced during `promote`.

**Bounded disk usage — nothing accumulates unboundedly.** As auto-updates and repeated local promotions progress over months, every Switchframe-owned directory must stay disk-bounded:
- `promote` prunes obsolete files and unreferenced object blobs from previous promotions inside the target staging directory (and caps retained tag folders under `--simulate-release`).
- Automatic GC removes obsolete manager and suite version slots outside the recovery window, unreferenced prepared environments, expired/LRU-exceeded cached blobs, older retired peer heartbeats, orphaned temporary staging directories/files left by interrupted operations, and orphaned Git source stores for removed suites, while periodically compacting active Git stores (`git gc --prune=now`).
- GC never removes the active selection, the recovery window (recent verified slots plus last-known-good), or any slot/environment attested in use by a live process; open Windows handles defer cleanup cleanly to the next pass.

Switchframe starts as inspectable source using host-permitted tools such as uv with Python, or Node. The toolset carries the runtime version it needs for the target OS and architecture. It locates that runtime in its own footprint, not through the user's global `PATH`, and does not replace the machine's Node or Python. It does not require a project-signed executable, certificate or signed product records. Project-owned signed binaries are an option later, not a prerequisite for the private trials or a subsequent public release. The product must work without the operator's private harness, account names or machine layout.

On Windows, the same source, dependencies and data used at runtime must be available to Microsoft Defender for normal inspection. No exclusions, policy changes or opaque executable payloads are prerequisites. If the host blocks the files or the invocation, report that result and leave the installation unchanged. Changing interpreters is not a remedy for a host policy block.

Each installed suite version has its own **immutable slot**: a dedicated location for that complete release. When a publisher releases a new version, each installation configured to follow it downloads or checks out the selected revision, or copies the published footprint from its configured local folder. Switchframe verifies the new slot before selecting it. It never updates an installed slot in place, even when idle, and never overwrites a running executable. Writable app state belongs outside the slot.

Cutover starts a new process from the selected slot; it does not replace code inside a running process. A command starts on invocation. For an app configured to stay running, its service owner starts the new version automatically when the selection changes. Neither launch depends on an older process exiting, acknowledging the change or handing over state. The bootstrap and updater do not execute suite payloads, even as a health check. An incomplete slot leaves the old selection intact; a successful installation alone does not prove that the new process is live.

Show which version is current and what update configuration is in effect. A suite revision cannot change that configuration or give itself new startup permissions.

The installer itself can be built, qualified on local `dev` and promoted to local `main` with the exact tested deliverables. Support Windows, Linux and macOS on AMD64 and ARM64, including native Apple Silicon. Windows starts from inbox PowerShell 5.1. Qualify targets natively; no particular implementation language or storage technology is required.

## Switch commands without waiting for cleanup

Switchframe maintains **one shared peer `bin` directory** on User `PATH` (such as `%LOCALAPPDATA%\.aperture\bin` on Windows), registered once without duplication. Inside that directory, `switchframe` lives as a peer alongside **one root command stub per enrolled suite** (declared via `rootCommand`, such as `aperture` for `aperture-harness` or `citadel` for `citadel-harness`, with optional suite-declared shorthand aliases like `aperture maintain`). Never add version directories or per-suite bin directories to `PATH` or edit `PATH` to update or roll back a suite. If two enrolled suites claim the same binstub name (or reserved `switchframe`), Switchframe balks and rejects the colliding stub rather than silently overwriting it, offering to namespace one or both suites via configuration (`commandNamespaces`).

One selection determines the complete public command set, direct invocation and status. Each public command is a stub, not a copy of the versioned app. Whether it exposes an EXE, PS1, CMD or SH command, it resolves the selection once per invocation and runs its counterpart from that physical slot. The caller keeps its intended working directory, arguments, streams and exit status. After cutover, the next caller in the same shell gets B; a caller already using A keeps A's files until it has finished. If cut off, a caller can return with the application's recovery ID; the installer never repeats an external effect.

This file-level cutover also replaces the app's outer shell on its next start. A long-running shell can optionally switch compatible WebAssembly business logic between requests to avoid a restart. That is an app optimization, not a prerequisite for suite updates or a substitute for updating the shell.

A bad candidate leaves the current selection alone. A verified, authorized candidate does not need the old version's fingerprint, cooperation, exit or successful cleanup to take over. After interruption or competing updates, the operator can identify the winner. **Selected software is not proof of a ready service, a safe data writer or a retired predecessor.** The app and service owner establish those facts.

## Preserve the operator's work and controls

Keep replaceable per-user software separate from persistent application data. Respect explicit placement and isolate installations. A launch block prevents new calls, not existing work; an update hold prevents ordinary activation, not use. Neither disappears during recovery. Last-known-good means an exact verified release confirmed by the operator or a successful installed health check, not simply the previous release. Rolling back software does not roll back data.

Withdrawal stops new calls and ordinary updates cannot undo it. Keep independent management available. Retain in-use, modified or unaccounted-for files and explain why; reclaim only demonstrably owned, unused software. Never move or delete user work to finish an update.

## Related visions

- [Suites and applications](suites-and-apps.md): enrollment, isolated development instances, app homes and service handover.
- [Automatic updates](automatic-updates.md): explicit policy, independent management and unattended recovery.
- [Fleet and container consumption](fleet-consumption.md): who selects a release, what a machine can attest, and when the image or service owner must act.
