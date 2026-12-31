# Automatic updates without an application updater

Part of the [suite installer vision](README.md).

## One local management entry

An operator can update, inspect, hold, recover or uninstall a suite even if its application cannot start, its `bin` is withdrawn, or its source checkout has disappeared. A stable management command reaches a verified **local installer** and identifies the installation. It is not a launcher for a script in the original clone, a URL that is downloaded and executed, or a command in the outgoing application. The saved source is an input to an update, not the implementation of the updater.

The installer has its own identity, version and recovery path. An application can declare the installer capabilities it requires. If the installed manager lacks one, it reports the mismatch before changing the application. An application update does not silently replace the manager, change its trust policy, or upgrade unrelated suites.

## One registration across manager versions

Initial machine registration establishes the product update policy once. With automatic updates enabled, a promoted product release must reach the machine and take over without a person or agent running its bootstrap again. Registered suites continue to follow their own release policies. An agent-triggered update round or a manually started successor is not evidence that this automatic path worked.

The stable management entry belongs to the installation, not to the manager version that first registered it. A compatible bootstrap from a newer authorized **product** release can install the new manager alongside the old one. Before takeover it must establish that it can interpret the existing registrations, sources, pins, holds and pending work without losing or broadening them. If it cannot, leave the prior manager in charge and report why.

The original registration describes the update operation and its scope. It must not enumerate future manager versions, paths or hashes. Permission to run a new product build comes from the product's separate update authority; a compatible registration or a queued suite request cannot grant it.

After takeover, the same management entry and the next configured update request reach the new manager. An older invocation cannot commit a conflicting suite change after it loses authority. Retrying the new bootstrap must not duplicate registrations or reapply an already committed update. Keep the prior slot intact; a failed preparation must not strand the installation between managers. Confirm takeover by observing which manager actually applied a subsequent suite update, not by reading the product version marker alone.

## Qualify storage before enrollment or takeover

The incoming manager must be able to commit and recover installation state using the runtime, identity, permissions and filesystem it will actually use. Test the first write, commit and read from a fresh process in an isolated location governed by the same policy. Creating a directory or opening a file is not proof that the full transaction works. Test the suite's first real request under its own execution policy as well.

State the guarantee for each store. Publishing a complete file so readers see the old or the new version is not the same as preserving an acknowledged commit through loss of power. If the required guarantee is unavailable, name the failed operation and leave enrollment incomplete or the prior manager in charge. Do not retry with broader permissions or silently substitute a weaker store.

For private sources, qualify the acquisition role in its actual noninteractive context too. Before reporting enrollment ready, Git must fetch the configured ref and the updater must read and verify an allowed suite file under the enrolled local user. A forge identity query is not required. A successful interactive read or a `gh` login alone does not establish that the registered updater can perform that Git fetch. On failure, retain the last verified selection without prompting, switching accounts or falling back to an API.

During attended setup, let Git use the user's existing credential helper and terminal to sign in if needed. Perform that fetch in Switchframe's own checkout at its final path, not in the caller's repository: local helpers and path-conditional Git settings can differ. If Git is missing or the fetch fails with an authentication or authorization error (such as HTTP 401 or 403), diagnose the repository source and guide recovery before giving up:

- If `git` is not installed, install or prompt to install Git first.
- For GitHub (`github.com` or GitHub Enterprise), ensure `gh` CLI and Git Credential Manager (or a URL-scoped `gh` credential helper) are installed, walk the user through interactive sign-in, and bind the repository's account without switching unrelated global defaults.
- For Azure DevOps (`dev.azure.com` or `*.visualstudio.com`), ensure `az` CLI and Git Credential Manager integration are installed and walk through authentication.
- For an unrecognized Git host (such as a self-hosted forge), prompt the operator to configure the required credential helper or authentication method.

Once authentication succeeds, resume bootstrap in that same checkout and repeat the fetch with prompting disabled for that invocation. Verify the selected content before committing enrollment. Routine updates use the noninteractive mode only and never install tools or prompt for sign-in. Neither mode copies credentials from another checkout or overrides unrelated global accounts.

## Operator-owned registration

Manual update works without registration. A suite may **recommend** a channel, interval or event; only the operator or their established management policy can enable it. Through `switchframe` the operator can register, inspect, pause or remove a schedule or event trigger for a particular installation, or invoke an on-demand `switchframe check` whenever they want an immediate check without accelerating background polling. On Windows, explicit user-invoked `bootstrap` may prompt UAC **at most once** to register the single **Switchframe Supervisor** Scheduled Task (`RunLevel = Limited`, `LogonType = InteractiveToken`, `AtLogOn` + watchdog + restart-on-failure, headless launch pointing to the stable outer entry). Because that single task targets the stable outer entry and runs as the normal user, silent Switchframe self-updates (which hand off by releasing the supervisor lock and re-triggering the task via `schtasks /Run`), routine suite updates, and adding or removing suites **never** trigger UAC. A non-UAC fallback (`--no-uac` or non-admin host) remains supported via a standard per-user task and logon entry. No suite-specific updater, incoming port, machine-wide service or elevated runtime is required.

Background remote polling should stay infrequent—defaulting to every few hours (such as every 4 hours) and no more frequent than hourly for routine checks. When faster reactivity is needed, react to events rather than tight polling: use OS file-watchers for local staging folders and local pin checkouts, user logon/wake triggers, local Supervisor IPC reconcile nudges (`service reconcile`) driven by an upstream event listener or push channel, or an optional upstream event subscription for remote repositories. The running Supervisor watches `config.json` via OS `fs.watch` **and** runs a **30-minute backup config poll** independent of remote update intervals, applying cadence, suite, cache-dir, and watcher changes live without requiring a manual restart.

Automatic updates and repeated promotions must stay strictly disk-bounded over time — nothing owned by Switchframe may accumulate unboundedly. Re-promoting into a staging directory removes obsolete files and unreferenced object blobs from earlier promotions (and bounds simulated release tags). After reconciles, Switchframe automatically purges obsolete manager and suite slots outside the recovery window, unreferenced shared environments, expired/LRU-exceeded cached blobs, older retired peer heartbeats, orphaned temp files/folders left by interrupted runs, and orphaned Git source stores for de-enrolled suites, and periodically compacts active Git source stores — while preserving active, last-known-good, and live-attested in-use footprints.

When the user or agent configures a source to follow, the bootstrap sets up its update flow during the initial install, including for a suite with no apps. Routine updates use the saved configuration without asking again. An invalid package leaves both the current version and the update flow intact, so the next good release can be installed. An app timer or service declaration cannot replace the suite's update flow.

A timer, login, resume, or release notification means **reconcile this installation**. It does not carry a shell command, choose an account, change a pin, or authorize a different source. Manual and automatic calls check the same recorded policy. A held update does not activate; a launch block stays in force; an uninstalled suite stays withdrawn even if an old notification arrives. Uninstall cancels installer-owned registrations, without deleting another owner's schedule.

For a dev or local-folder suite, reconciliation consumes what the user or agent staged; it never invokes promotion. Waiting for the first footprint is a normal outcome, not a reason to use `main` as a fallback. Once a version is installed, an empty or invalid staging folder does not uninstall it.

## Running apps follow complete releases

Select the suite as a whole. A missing file must not expose part of a new release alongside files from the previous one. For a shell change, start a separate process from the new slot. An app whose shell stays compatible can instead use the shared helper to follow business-logic or data releases between requests. In both cases work already admitted keeps the version it started with.

Measure from publication to each running app serving the new release, not just to the installer selecting it. Apps need not change at the same instant, but each must meet the configured time budget while the machine and update flow are available. The installer does not launch an app to prove that it switched.

## Sleeping and disconnected machines

Overlapping triggers share work for the same desired release. After sleep or a lost reply, inspect the current selection and newest authorized request; do not replay every missed tick. A stale event cannot undo a later change, including an intentional rollback to an older release. An offline machine can keep running verified local bytes. It must not report a moving channel as current when it cannot check the source.

An unattended check never opens a sign-in prompt, requests elevation or switches identities. A change in an inbox, local directory or network share is a candidate, not an instruction to select it. Verify the publisher's decision and the installation's enrollment independently. Missing proof keeps the current selection; the operator can see why and what can unblock it. Retries back off; no-op checks should be cheap. Download, storage and activation budgets must leave capacity for the user's foreground work.
