# Switchframe Pilot Runtime

Per-user Windows runtime for Aperture Switchframe using Node.js 26 and Git for Windows with zero external npm packages and no code-signing requirement.

## Layout

- `<root>\bin\switchframe.ps1`, `switchframe.cmd`, `dispatch.mjs` — stable outer entry created once at bootstrap; resolves `current-manager.json` and verifies `versions\<id>\manifest.json` before invoking `<slot>\cli.mjs`.
- `<root>\versions\<id>\` — immutable Switchframe manager slots. Never edited in place.
- `<root>\runtime\supervisor.json` — Supervisor state and local Named Pipe (`\\.\pipe\aperture-sf-<hash>`) status.
- `%LOCALAPPDATA%\.aperture\c\<sha256>` — shared content-addressed prebuilt artifact blob cache (`.whl`, `.tgz`, runtimes).
- `%LOCALAPPDATA%\.aperture\e\<shortHash>\` — shared immutable prepared dependency environments (`venv`, `node_modules`), deduplicated by `envHash` and sealed with `.ready.json`.
- `%LOCALAPPDATA%\<suiteId>\` — flat per-suite root directly under `%LOCALAPPDATA%` (outside `switchframe\`) to avoid Windows `MAX_PATH` exhaustion:
  - `bin\<cmd>.ps1`, `<cmd>.cmd` — stable outer command stubs created once.
  - `marketplace\` — optional directory link to the selected slot's local plugin marketplace.
  - `v\<shortSlotId>\` — immutable `suite-v1` slots (`suite.json`, split `manifest\`, verified app files, `node_modules` junction when applicable, `metadata.json`). Legacy `versions\<revision>\` slots remain supported for already-enrolled suites.
  - `state\<appId>\` — durable per-app user data.
  - `runtime\peers\` — dated per-generation peer heartbeats (`starting` / `ready` / `retired`).
  - `staging\` — empty local staging folder provisioned for `local-dev` suites.

## Commands

```powershell
# Interactive cold-start onboarding (prompts for machine ID, optional knowledge repo, suites, sync root + Final Confirmation Summary)
node .\runtime\cli.mjs init

# Initial one-time machine registration from an explicit config file (accepts SWITCHFRAME_BOOTSTRAP_* env vars ONLY here)
node .\runtime\cli.mjs bootstrap .\pilot-config.json --root "$env:LOCALAPPDATA\.aperture\switchframe"

# Passive, read-only status (never fetches, updates, or starts apps) and Desired-State Ledger inspection
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" status
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" ledger

# Inspect, export (planHash-bound), drain, or release sequenced gates
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" gate list
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" gate export

# On-demand check anytime (optional --suite <id> or --local-only); never spawns suite services directly
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" check

# Manual reconciliation pass + automatic safe cache/slot GC (normally driven on a 1–4h schedule, default 4h / 240 min)
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" reconcile

# On-demand cache, environment, obsolete slot, and retired peer-file garbage collection
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" gc

# Read-only prerequisite, Supervisor Named Pipe, Scheduled Task, slot, and path-length audit
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" doctor

# Roll back a suite to its previous (or named --slot) verified slot as a fresh peer generation
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" rollback --suite <suite-id>

# Start or control the local Switchframe Supervisor (watches current.json, config.json + 30-min backup poll, local Named Pipe IPC)
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" start-supervisor
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" service status
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" service restart <suite-id>/<app-id>

# Promote a modular suite-v1 (suite.json + manifest\) or legacy catalog draft into a staging/local target
# (add --simulate-release <dir> [--release-repo <owner/repo>] [--release-tag <tag>] to simulate pushed GitHub Releases locally)
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" promote .\draft .\staging

# Cleanly remove the Scheduled Task, stop Supervisor/peers, and remove software files
& "$env:LOCALAPPDATA\.aperture\switchframe\bin\switchframe.ps1" uninstall --remove-files
```

## Suite policies

- `git-main`: automatically follows `refs/heads/main` (or configured branch) via ambient Git (clean minimal env, low pack memory).
- `git-pin`: follows only the 40-character commit SHA in an independent remote pin repository (`suite-commit.txt`). Never falls back to `main` or `dev`.
- `local-pin`: follows only the 40-character commit SHA in a pin file owned by **another local repository checkout** (`pinCheckout`, `pinBranch` defaulting to `HEAD`, `pinFile` defaulting to `suite-commit.txt`, optional `readWorkingTree`). Never mutates or fetches that checkout.
- `local-dev`: provisions an empty local staging folder; updates only when a user or agent promotes a footprint there.
- `local-folder`: updates only when the configured local folder's footprint changes.

## Local plugin marketplace

To publish a local plugin marketplace, include its files in the release and add this optional declaration to `suite.json`:

```json
"marketplace": {
  "path": "plugins",
  "stableId": "demo-local"
}
```

`path` uses forward slashes and names a directory inside the installed slot. Switchframe projects it at `<suiteDir>/marketplace`, which stays at the same path through upgrades and rollbacks.

With an optional `stableId`, Switchframe also writes `~/.copilot-extensions/local-marketplaces.d/<stableId>.json`, outside `~/.copilot/`. The CLI and Supervisor use the same OS user home. Use a lowercase slug and avoid Windows device names such as `con`, `aux`, and `com1`. A local resolver can read the descriptor without knowing the suite's installation root. The descriptor has `schemaVersion: 1`, `id` (the stable ID), `path` (the absolute `<suiteDir>/marketplace` path), `owner: { installer: "aperture-switchframe", suiteId }`, and `updatedAt` (an ISO timestamp). Without a stable ID, Switchframe projects the link but writes no descriptor.

`switchframe status --json` reports the path, stable ID, current target, and `dropinPath` when a matching owned descriptor exists, under `suites.<suiteId>.marketplace`. It reports `null` when there is no active projection. Status never creates or repairs the descriptor.

The Class A marketplace ledger tracks the link and records descriptor ownership before publication, so it can clean up after an interrupted update. When a suite moves, the ledger tracks the new link even if cleanup of the old location is blocked. Switchframe removes the owned descriptor when the ID changes or is removed, the declaration is omitted, or the suite is withdrawn. It refuses symbolic links or junctions in the registry and leaves unreadable files, files owned by another installer or suite, and descriptors pointing to another installation untouched. Reconcile, gate release, and rollback report blocked marketplace changes in `ledger`; garbage collection lists them in `deferred`.

File-removing uninstall retires the external descriptors before deleting installation files. If cleanup is blocked, uninstall exits with code 1, reports `uninstall-incomplete` and `pendingCleanup`, and preserves the installation files and ledger for retry.

## Qualification

```powershell
node .\runtime\test-pilot-runtime.mjs "$privateParent"
node .\runtime\test-v1-contracts.mjs "$privateParent"
```

