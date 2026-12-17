# A local installer that a fleet can use

Part of the [suite installer vision](README.md).

## One release decision, many local results

A publisher can identify one qualified suite release and the exact artifacts for each supported OS, architecture and role. A controller can resolve a moving channel **once for a rollout** and give each installation its applicable pin. Hosts do not independently reinterpret “latest” halfway through that rollout. The lock identifies the suite root within the source snapshot; a cache hit for a sibling suite in the same commit is not a match. An installation under a local source override reports that divergence, not successful fleet convergence. A component or shared runtime must match the declared release; updating one suite must not change another suite's pin or remove bytes it still needs.

The install contract must tolerate version differences: a workstation that has slept for a week need not upgrade in lockstep with the Gateway. Every persisted state file, manifest, configuration file, and protocol message carries an explicit `schemaVersion`, decouples contract schema version from software release version, tolerates unknown fields at every level, and preserves unknown fields on read/modify/write without treating them as authority. Release `N` reads both `N-1` and `N+1` records within the same schema version; breaking bumps require a backed-up migration under lock and refuse incompatible rollbacks **before** slot selection. A release declares the installer and peer capabilities it needs. Missing capabilities produce a specific incompatibility result, not a partially activated suite. The installer checks what it can establish locally; the controller decides when interdependent roles can roll forward.

Installations choose between **`stable`** (weekly baseline plus qualified hotfixes) and **`current`** (auto-promoted from validated `dev` for pilot machines) using the same immutable slot contract, so broad fleets adopt changes calmly without lockstep coordination.

When a machine's desired suite loadout or config/knowledge repository updates upstream, Switchframe reconciles suite enrollments atomically and signals active apps/services so they reflect the updated configuration dynamically. Changes that require Windows UAC, alter machine loadouts disruptively, or might interrupt active work queue behind an explicit sequenced gate until an authorized agent or operator activates the gate and releases everything queued behind it.

The installer can report what would change, what is already available locally, and what is missing without activating anything. A controller can stage verified bytes before requesting activation. Repeated or competing requests for one installation have a recoverable identity and an observable winner. Status distinguishes **desired, staged, selected, healthy, deferred and withdrawn**; a disconnected machine's last report is dated evidence, not current fleet health. Results expose release identity and failure reasons, not credentials, session transcripts or user files.

## Commands, services and images

Selecting a command set establishes where the **next invocation** runs. It does not establish that a long-running service is serving that release. A suite can declare a readiness check; the installer or an authorized service owner can report the result for that exact installation and generation. A rollback of binaries must not imply a rollback of durable state. If state compatibility makes recovery uncertain, report it rather than silently starting an incompatible version.

The same release contract serves a mutable user installation and an immutable container image. An image build can consume a pinned, self-contained payload offline. For an image-owned runtime, an update means **replace the image through its owner**, not mutate a running container, register a host schedule from the image, or reach through to the host's container engine. Installation identity, local registrations, credentials and user history must not be baked into an image layer. Replacing the container must leave separately owned persistent volumes alone.

## Trust and ownership boundaries

Verify the incoming source, audience, target and bytes against authenticated publisher evidence and a separate installation grant. A mirror, cache or file transfer can supply bytes, not authority to select them. A known revocation still applies to cached and last-known-good bytes. Local developer preparation is publisher work, separate from the installed updater. Different suites may use different providers and accounts on the same machine. Only the acquisition role uses the configured credential provider for the selected source; never persist reusable secrets in a release manifest, trigger or status record, or fall back to another identity.

An operator can delegate release selection for a particular installation to an organization without changing who publishes the upstream software. If competing instructions have no established order of authority, keep the current selection and report the conflict. Message timing, a larger sequence number from another controller and possession of a cache do not confer authority.

**The fleet controller** owns machine discovery, connections, rollout order, canaries, fleet-wide pauses and aggregation. **The service or container owner** owns process supervision, traffic routing, container replacement and drain. **The application** owns data migrations, session history, transaction IDs and replay. `switchframe` owns the verified local footprint, approved user registrations, update policy, committed selection and truthful local evidence. It may ask an owner to start, check or retire an exact app generation; an accepted request is not proof that the service is ready or the predecessor has exited. It must remain useful without a fleet controller.

## A fleet-level acceptance scenario

Two installations receive the same release intent. One is awake and activates its verified target; the other sleeps through two notifications and an update hold. On wake it reports its actual selection and the hold, without prompting or claiming success. When authorized to proceed it converges directly to the intended release. Repeating the notification does nothing. An image-based instance reports replacement through its image owner instead. A failed health check on one instance never marks that instance good or rolls back another. No user's history moves in any of these operations.
