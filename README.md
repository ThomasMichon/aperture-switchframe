# Aperture Switchframe

An independent, reusable auto-installer and local Supervisor that maintains every installable provided by a **suite** — CLI commands, resident services, recurring jobs, and locked prebuilt dependencies — without an agent, administrator runtime privileges, or manual repair loops.

## Quick start — coming in cold from GitHub

On a brand-new machine with **Node.js (v22+)** and **Git** installed, run the interactive bootstrap command directly from a normal (non-elevated) shell. `init` prompts only for your canonical machine name, target knowledge/loadout repository, and optional extra suites or sync folder, prints a **Final Confirmation Summary**, and waits for explicit `y/N` confirmation before writing anything to disk.

### Windows (PowerShell)

```powershell
$tmp = Join-Path $env:TEMP ("switchframe-init-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
git clone --depth 1 --branch main https://github.com/ThomasMichon/aperture-switchframe $tmp
try { node (Join-Path $tmp 'runtime\cli.mjs') init } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
```

### macOS / Linux (bash)

```bash
(
  tmp="$(mktemp -d)" && trap 'rm -rf "$tmp"' EXIT
  git clone --depth 1 --branch main https://github.com/ThomasMichon/aperture-switchframe "$tmp"
  node "$tmp/runtime/cli.mjs" init
)
```

For unattended or scripted runs, pass explicit flags and `--yes` (or `--dry-run` to preview the summary without writing):

```bash
node runtime/cli.mjs init --machine workstation-1 --knowledge-repo https://github.com/example/knowledge --suite https://github.com/example/my-harness --allowed-suite opt=https://github.com/example/optional-suite --no-uac --yes
```

## Core capabilities

- **Bootstrap once, update silently:** Explicit user-invoked `bootstrap` registers Switchframe once (with an optional one-time Windows UAC prompt solely to register a single non-elevated `RunLevel = Limited`, `InteractiveToken` Supervisor task, plus a `--no-uac` fallback). Silent Switchframe self-updates and routine suite updates never prompt UAC.
- **Immutable version slots & flat suite roots:** Each managed suite lives directly under `%LOCALAPPDATA%\<suiteId>\` (outside `switchframe\`) to avoid Windows `MAX_PATH` exhaustion, behind stable outer `PATH` stubs that never change across updates or rollbacks.
- **Modular manifests & rote prebuilt dependencies:** Compact `suite.json` plus split per-platform `manifest\` lockfiles. Supports `uv`-managed Python virtual environments (`.whl` offline hardlink install), pure-JS npm `.tgz` extraction (zero `postinstall` scripts, zero `NODE_PATH`), local read-only cache directories, `gh-release:` assets, `--simulate-release`, and shared deduplicated `<envHash>` environments.
- **Decoupled installer vs. Supervisor:** `reconcile` / `check` only acquires, verifies, and atomically flips `current.json` (so SSH installs never leak caller env or Job Objects into services). The Supervisor watches `current.json` and `config.json` (`fs.watch` + 30-minute backup poll), manages peer switchover + self-draining old generations, and exposes local Named Pipe / Unix socket CLI control with zero TCP ports.
- **Operational discipline:** Single-flight locking, below-normal CPU priority, Git pack memory caps, hard stage budgets (≤ 5 min download, ≤ 1 min prepare, near-instant switchover), `switchframe doctor`, `switchframe rollback`, and automatic safe cache/slot garbage collection.

## Qualification

```bash
node tools/hygiene-lint.mjs
node runtime/test-pilot-runtime.mjs /absolute/temp/dir
node runtime/test-v1-contracts.mjs /absolute/temp/dir
```

## Documentation

- [Roadmap](ROADMAP.md)
- [Switchframe Vision](visions/README.md)
- [Suites and Applications](visions/suites-and-apps.md)
- [Automatic Updates](visions/automatic-updates.md)
- [Fleet and Container Consumption](visions/fleet-consumption.md)
- [Runtime Commands & Layout](runtime/README.md)
- [Contributing](CONTRIBUTING.md)
