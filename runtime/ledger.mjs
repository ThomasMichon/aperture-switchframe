import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  FILE_LIMIT, SUPPORTED_STATE_SCHEMA_VERSION, VALID_RETIREMENT_ACTIONS,
  VALID_RETIREMENT_KINDS, VALID_STATE_DIR_CLASSES, VALID_STATE_DIR_SCOPES,
  VALID_SYSTEM_DEP_KINDS, activeSuitePolicies, decodeSuiteResourcesAndRetirements,
  digest, mergeVersionedState, readInstalledSuiteSlot, readVersionedState,
  resolveContainedPath, resolveSuiteDir, writeJson,
} from './store.mjs';

export {
  VALID_RETIREMENT_ACTIONS, VALID_RETIREMENT_KINDS, VALID_STATE_DIR_CLASSES,
  VALID_STATE_DIR_SCOPES, VALID_SYSTEM_DEP_KINDS, decodeSuiteResourcesAndRetirements,
};
export const LEDGER_SCHEMA_VERSION = SUPPORTED_STATE_SCHEMA_VERSION;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function appliedLedgerPath(root) {
  return join(root, 'applied-ledger.json');
}

export function emptyAppliedLedger(nowIso = new Date().toISOString()) {
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    updatedAt: nowIso,
    active: {},
    orphaned: {},
    systemDepRefcounts: {},
    pendingMaintenance: [],
    completedRetirements: {},
  };
}

/**
 * Reads `<root>/applied-ledger.json` under the cross-release state contract:
 * - Missing file -> returns empty v1 ledger.
 * - Unversioned N-1 record -> defaults to schemaVersion 1.
 * - N+1 unknown fields -> tolerated and preserved on write.
 * - Breaking v2+ record -> refused before activation.
 */
export function readAppliedLedger(root) {
  const path = appliedLedgerPath(root);
  if (!existsSync(path)) return emptyAppliedLedger();
  const doc = readVersionedState(path, {
    limit: FILE_LIMIT,
    supportedVersion: LEDGER_SCHEMA_VERSION,
    label: 'applied-ledger.json',
  });
  return {
    ...doc,
    schemaVersion: doc.schemaVersion ?? LEDGER_SCHEMA_VERSION,
    active: isPlainObject(doc.active) ? { ...doc.active } : {},
    orphaned: isPlainObject(doc.orphaned) ? { ...doc.orphaned } : {},
    systemDepRefcounts: isPlainObject(doc.systemDepRefcounts) ? { ...doc.systemDepRefcounts } : {},
    pendingMaintenance: Array.isArray(doc.pendingMaintenance) ? [...doc.pendingMaintenance] : [],
    completedRetirements: isPlainObject(doc.completedRetirements) ? { ...doc.completedRetirements } : {},
  };
}

export function writeAppliedLedger(root, prevDoc, nextPatch) {
  const merged = mergeVersionedState(prevDoc || emptyAppliedLedger(), nextPatch, {
    supportedVersion: LEDGER_SCHEMA_VERSION,
    label: 'applied-ledger.json',
  });
  // Replace exact collection maps/arrays wholesale so pruned/retired keys are actually removed,
  // while still preserving unknown top-level N+1 fields on prevDoc!
  if (nextPatch.active !== undefined) merged.active = nextPatch.active;
  if (nextPatch.orphaned !== undefined) merged.orphaned = nextPatch.orphaned;
  if (nextPatch.systemDepRefcounts !== undefined) merged.systemDepRefcounts = nextPatch.systemDepRefcounts;
  if (nextPatch.pendingMaintenance !== undefined) merged.pendingMaintenance = nextPatch.pendingMaintenance;
  if (nextPatch.completedRetirements !== undefined) merged.completedRetirements = nextPatch.completedRetirements;
  writeJson(appliedLedgerPath(root), merged);
  return merged;
}

function defaultScopeForStateDirClass(cls) {
  if (cls === 'cache') return 'suite-cache';
  if (cls === 'runtime') return 'suite-runtime';
  return 'suite-state';
}

function resourceKey(suiteId, kind, id) {
  return `${suiteId}:${kind}:${id}`;
}

function specHashOf(spec) {
  return digest(Buffer.from(JSON.stringify(spec), 'utf8')).slice(0, 16);
}

export function resolveStateDirBase(suiteDir, stateDirSpec) {
  const scope = stateDirSpec.scope || defaultScopeForStateDirClass(stateDirSpec.class);
  if (scope === 'user-home') return join(homedir(), '.aperture');
  const sub = scope === 'suite-cache' ? 'cache' : (scope === 'suite-runtime' ? 'runtime' : 'state');
  return join(suiteDir, sub);
}

/**
 * Resolves a declared `stateDir` to its exact, strictly contained absolute path on disk.
 * Refuses any path escaping its designated base directory.
 */
export function resolveStateDirPath(suiteDir, stateDirSpec) {
  return resolveContainedPath(resolveStateDirBase(suiteDir, stateDirSpec), stateDirSpec.path);
}

function normPathKey(p) {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function pathsOverlap(a, b) {
  const ka = normPathKey(a);
  const kb = normPathKey(b);
  if (ka === kb) return true;
  const pa = ka.endsWith(sep) ? ka : `${ka}${sep}`;
  const pb = kb.endsWith(sep) ? kb : `${kb}${sep}`;
  return ka.startsWith(pb) || kb.startsWith(pa);
}

/**
 * Verifies every existing ancestor segment from `anchorDir` down to `targetPath` is free of
 * symlinks/Windows junctions AND contained within `realpathSync(anchorDir)`.
 * Returns `{ safe, exists, isSymlink }` without ever calling `existsSync` (so dangling symlinks are caught!).
 */
function inspectContainedNoSymlinkPath(anchorDir, targetPath) {
  const absAnchor = resolve(anchorDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absAnchor, absTarget);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(absAnchor, rel) !== absTarget) {
    return { safe: false, exists: false, isSymlink: false, reason: 'path-outside-anchor' };
  }
  const anchorSt = lstatSync(absAnchor, { throwIfNoEntry: false });
  if (!anchorSt) return { safe: true, exists: false, isSymlink: false };
  if (anchorSt.isSymbolicLink()) return { safe: false, exists: true, isSymlink: true, reason: 'anchor-is-symlink' };

  const realAnchor = realpathSync(absAnchor);
  const segments = rel ? rel.split(/[\\/]+/u).filter(Boolean) : [];
  let cur = absAnchor;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      return { safe: true, exists: false, isSymlink: false };
    }
    if (st.isSymbolicLink()) {
      return { safe: false, exists: true, isSymlink: true, reason: 'symlink-in-path' };
    }
    const realCur = realpathSync(cur);
    if (!pathsOverlap(realCur, realAnchor) || !normPathKey(realCur).startsWith(normPathKey(realAnchor))) {
      return { safe: false, exists: true, isSymlink: false, reason: 'realpath-escape' };
    }
  }
  return { safe: true, exists: true, isSymlink: false };
}

/**
 * Collects the complete normalized Desired resource map across all enrolled suites.
 * Fault-isolates transiently unreadable enrolled suites in `unreadableSuites` so
 * temporary disk locks never mass-orphan active resources or zero systemDep refcounts!
 */
export function collectDesiredResources(root, cfg, appliedState = null) {
  const policies = activeSuitePolicies(cfg, appliedState);
  const desired = {};
  const declaredRetirements = {}; // `${suiteId}:${kind}:${id}` -> retirement spec + suiteDir + revision
  const systemDepOwners = new Map(); // depId -> Set<suiteId>
  const suiteRevisions = {};
  const unreadableSuites = new Set();

  for (const [suiteId, policy] of Object.entries(policies)) {
    const suiteDir = resolveSuiteDir(root, suiteId, policy);
    let snap = null;
    try {
      snap = readInstalledSuiteSlot(suiteDir);
    } catch {
      unreadableSuites.add(suiteId);
      continue;
    }
    if (!snap || snap.format !== 'suite-v1') continue;

    suiteRevisions[suiteId] = { revision: snap.revision, slotId: snap.shortSlotId, suiteDir };

    // 1. Root command stub (Class A — ephemeral)
    if (snap.rootCommand) {
      const spec = { rootCommand: snap.rootCommand, aliases: snap.aliases || {} };
      const k = resourceKey(suiteId, 'stub', snap.rootCommand);
      desired[k] = {
        key: k, suiteId, kind: 'stub', id: snap.rootCommand,
        retentionClass: 'ephemeral', suiteDir, revision: snap.revision,
        specHash: specHashOf(spec), spec,
      };
    }

    // 2. Apps: commands, services, jobs (Class A — ephemeral)
    for (const app of snap.apps || []) {
      const spec = {
        kind: app.kind,
        entrypoint: app.entrypoint,
        commands: app.commands || [],
        args: app.args || [],
      };
      const k = resourceKey(suiteId, app.kind, app.id);
      desired[k] = {
        key: k, suiteId, kind: app.kind, id: app.id,
        retentionClass: 'ephemeral', suiteDir, revision: snap.revision,
        specHash: specHashOf(spec), spec,
      };
    }

    // 3. Declared resources: stateDirs (Class B cache/runtime or Class C durable), systemDeps (Class C), containers (Class A)
    const res = snap.resources || { stateDirs: [], systemDeps: [], containers: [] };
    for (const sd of res.stateDirs || []) {
      const k = resourceKey(suiteId, 'stateDir', sd.id);
      desired[k] = {
        key: k, suiteId, kind: 'stateDir', id: sd.id,
        retentionClass: sd.class, // 'cache' | 'runtime' | 'durable'
        suiteDir, revision: snap.revision,
        specHash: specHashOf(sd), spec: sd,
      };
    }
    for (const dep of res.systemDeps || []) {
      const k = resourceKey(suiteId, 'systemDep', dep.id);
      desired[k] = {
        key: k, suiteId, kind: 'systemDep', id: dep.id,
        retentionClass: 'durable', suiteDir, revision: snap.revision,
        specHash: specHashOf(dep), spec: dep,
      };
      if (!systemDepOwners.has(dep.id)) systemDepOwners.set(dep.id, new Set());
      systemDepOwners.get(dep.id).add(suiteId);
    }
    for (const ctr of res.containers || []) {
      const k = resourceKey(suiteId, 'container', ctr.id);
      desired[k] = {
        key: k, suiteId, kind: 'container', id: ctr.id,
        retentionClass: 'ephemeral', suiteDir, revision: snap.revision,
        specHash: specHashOf(ctr), spec: ctr,
      };
    }

    // 4. Explicit retirements declared by this suite release
    for (const ret of snap.retirements || []) {
      const rk = resourceKey(suiteId, ret.kind, ret.id);
      declaredRetirements[rk] = { ...ret, suiteId, suiteDir, revision: snap.revision };
    }
  }

  return { desired, declaredRetirements, systemDepOwners, suiteRevisions, unreadableSuites };
}

function stripOrphanFields(rec) {
  if (!isPlainObject(rec)) return {};
  const copy = { ...rec };
  delete copy.state;
  delete copy.orphanedAt;
  delete copy.orphanedFromRevision;
  delete copy.retirementAction;
  return copy;
}

/**
 * Pure level-triggered reconciliation: `diff(Desired(G_new), OwnedLedger)`.
 * Handles upgrades, multi-version jumps, rollbacks, and suite withdrawals identically.
 */
export function reconcileDesiredStateLedger(root, cfg, { appliedState = null, nowIso = new Date().toISOString() } = {}) {
  const prev = readAppliedLedger(root);
  const { desired, declaredRetirements, systemDepOwners, unreadableSuites } = collectDesiredResources(root, cfg, appliedState);

  const nextActive = {};
  const nextOrphaned = { ...prev.orphaned };
  const nextCompletedRetirements = { ...prev.completedRetirements };

  const added = [];
  const updated = [];
  const restored = [];
  const retired = [];
  const orphaned = [];

  // Step 1: Reconcile every currently desired resource (preserving nested N+1 unknown fields!).
  for (const [k, item] of Object.entries(desired)) {
    const existedActive = prev.active[k];
    const existedOrphan = nextOrphaned[k];
    if (existedOrphan) {
      // Rollback or re-enrollment restored a previously orphaned resource before GC swept it!
      delete nextOrphaned[k];
      restored.push(k);
    }
    if (!existedActive) {
      if (!existedOrphan) added.push(k);
      nextActive[k] = {
        ...stripOrphanFields(existedOrphan),
        ...item,
        firstSeenAt: existedOrphan?.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
      };
    } else if (existedActive.specHash !== item.specHash || existedActive.revision !== item.revision) {
      updated.push(k);
      nextActive[k] = {
        ...existedActive,
        ...item,
        firstSeenAt: existedActive.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
      };
    } else {
      nextActive[k] = {
        ...existedActive,
        lastSeenAt: nowIso,
      };
    }
  }

  // Step 2: Carry forward active resources of transiently unreadable enrolled suites; otherwise retire/orphan!
  for (const [k, prevItem] of Object.entries(prev.active)) {
    if (Object.hasOwn(desired, k)) continue;
    if (unreadableSuites.has(prevItem.suiteId)) {
      nextActive[k] = { ...prevItem };
      if (prevItem.kind === 'systemDep') {
        if (!systemDepOwners.has(prevItem.id)) systemDepOwners.set(prevItem.id, new Set());
        systemDepOwners.get(prevItem.id).add(prevItem.suiteId);
      }
      continue;
    }
    const explicitRet = declaredRetirements[k] || null;
    if (prevItem.retentionClass === 'ephemeral') {
      retired.push(k);
      nextOrphaned[k] = {
        ...prevItem,
        state: 'retired',
        orphanedAt: nowIso,
        orphanedFromRevision: prevItem.revision || null,
        retirementAction: explicitRet?.action || 'drain-and-delete',
      };
    } else {
      orphaned.push(k);
      nextOrphaned[k] = {
        ...prevItem,
        state: 'orphaned',
        orphanedAt: nowIso,
        orphanedFromRevision: prevItem.revision || null,
        retirementAction: explicitRet?.action || (prevItem.retentionClass === 'durable' ? 'preserve' : 'sweep-after-keepSlots'),
      };
    }
  }

  // Step 3: Attach explicit retirement actions to any already-orphaned entries if a newer release declared one.
  for (const [k, ret] of Object.entries(declaredRetirements)) {
    if (Object.hasOwn(nextActive, k)) continue; // Still active; ignore retirement.
    if (nextOrphaned[k]) {
      nextOrphaned[k] = { ...nextOrphaned[k], retirementAction: ret.action };
    } else if (!nextCompletedRetirements[k]) {
      const legacyClass = ret.kind === 'stateDir' && ret.action === 'drain-and-delete' ? 'cache' : 'durable';
      const legacyScope = ret.scope || defaultScopeForStateDirClass(legacyClass);
      nextOrphaned[k] = {
        key: k,
        suiteId: ret.suiteId,
        kind: ret.kind,
        id: ret.id,
        retentionClass: legacyClass,
        suiteDir: ret.suiteDir,
        revision: ret.revision,
        orphanedAt: nowIso,
        orphanedFromRevision: null, // Legacy pre-ledger artifact; no rollback slot needed.
        state: 'orphaned',
        retirementAction: ret.action,
        spec: ret.target ? { id: ret.id, path: ret.target, class: legacyClass, scope: legacyScope } : { id: ret.id },
      };
      orphaned.push(k);
    }
  }

  // Step 4: Cross-suite refcounting for Class C `systemDeps` (preserving nested N+1 unknown fields!) and `pendingMaintenance[]`.
  const nextRefcounts = {};
  const allDepIds = new Set([
    ...Object.keys(prev.systemDepRefcounts || {}),
    ...systemDepOwners.keys(),
  ]);
  const pendingMaintenance = [];

  for (const depId of [...allDepIds].sort()) {
    const prevRef = isPlainObject(prev.systemDepRefcounts?.[depId]) ? prev.systemDepRefcounts[depId] : {};
    const owners = systemDepOwners.has(depId) ? [...systemDepOwners.get(depId)].sort() : [];
    const count = owners.length;
    if (count > 0) {
      const nextEntry = { ...prevRef, owners, count, updatedAt: nowIso };
      delete nextEntry.zeroedAt;
      nextRefcounts[depId] = nextEntry;
    } else {
      nextRefcounts[depId] = {
        ...prevRef,
        owners: [],
        count: 0,
        zeroedAt: prevRef.zeroedAt || nowIso,
        updatedAt: nowIso,
      };
      pendingMaintenance.push({
        id: `remove-systemDep:${depId}`,
        kind: 'systemDep',
        resourceId: depId,
        action: 'queue-maintain-remove',
        reason: 'refcount-zero',
        since: nextRefcounts[depId].zeroedAt,
      });
    }
  }

  // Surface explicit `queue-maintain-remove` / `queue-maintain-purge` retirements ONLY when not still refcounted!
  for (const [k, item] of Object.entries(nextOrphaned)) {
    if (item.retirementAction === 'queue-maintain-remove' || item.retirementAction === 'queue-maintain-purge') {
      if (item.kind === 'systemDep' && ((nextRefcounts[item.id]?.count || 0) > 0 || pendingMaintenance.some(m => m.resourceId === item.id))) {
        continue;
      }
      pendingMaintenance.push({
        id: `${item.retirementAction}:${k}`,
        suiteId: item.suiteId,
        kind: item.kind,
        resourceId: item.id,
        action: item.retirementAction,
        reason: 'declared-retirement',
        since: item.orphanedAt || nowIso,
      });
    }
  }

  writeAppliedLedger(root, prev, {
    updatedAt: nowIso,
    active: nextActive,
    orphaned: nextOrphaned,
    systemDepRefcounts: nextRefcounts,
    pendingMaintenance,
    completedRetirements: nextCompletedRetirements,
  });

  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    activeCount: Object.keys(nextActive).length,
    orphanedCount: Object.keys(nextOrphaned).length,
    ...(unreadableSuites.size ? { unreadableSuites: [...unreadableSuites].sort() } : {}),
    added,
    updated,
    restored,
    retired,
    orphaned,
    pendingMaintenanceCount: pendingMaintenance.length,
    pendingMaintenance,
    systemDepRefcounts: nextRefcounts,
  };
}

function safeRemoveDirStrict(anchorDir, target, deferred) {
  const check = inspectContainedNoSymlinkPath(anchorDir, target);
  if (!check.safe) {
    if (deferred) deferred.push({ path: target, reason: check.reason || 'unsafe-symlink' });
    return false;
  }
  if (!check.exists) return true;
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (deferred) deferred.push({ path: target, reason: err.code || err.message });
    return false;
  }
}

/**
 * Two-phase mark-and-sweep GC for orphaned ledger resources:
 * - Class A (`ephemeral`): reaped from `orphaned` once its service/job is no longer live.
 * - Class B (`cache` / `runtime` stateDirs): swept ONLY once `orphanedFromRevision` is no
 *   longer in `protectedRevisionsBySuite` (i.e. aged out of `keepSlots`), never deletes
 *   `user-home` or any path overlapping an active `stateDir` (handles ID renames safely!).
 * - Class C (`durable` stateDirs): NEVER silently deleted; archived into `<suiteDir>/state/archive/`
 *   ONLY when `retirementAction === 'archive'` and `orphanedFromRevision` is out of `keepSlots`.
 */
export function sweepOrphanedLedgerResources(root, {
  protectedRevisionsBySuite = new Map(),
  liveSuiteKeys = new Set(),
  deferred = [],
  nowIso = new Date().toISOString(),
} = {}) {
  const path = appliedLedgerPath(root);
  if (!existsSync(path)) {
    return { sweptStateDirs: [], archivedStateDirs: [], reapedEphemeral: [] };
  }
  const ledger = readAppliedLedger(root);
  const nextOrphaned = { ...ledger.orphaned };
  const nextCompleted = { ...ledger.completedRetirements };
  const sweptStateDirs = [];
  const archivedStateDirs = [];
  const reapedEphemeral = [];
  let changed = false;

  // Build list of active stateDir paths so renaming a stateDir ID at the same path NEVER deletes/archives live state!
  const activeStateDirPaths = [];
  for (const act of Object.values(ledger.active || {})) {
    if (act?.kind === 'stateDir' && act.suiteDir && act.spec?.path) {
      try { activeStateDirPaths.push(resolveStateDirPath(act.suiteDir, act.spec)); }
      catch { /* Ignore invalid path. */ }
    }
  }
  const overlapsActiveStateDir = candidatePath => activeStateDirPaths.some(p => pathsOverlap(candidatePath, p));

  for (const [k, item] of Object.entries(ledger.orphaned)) {
    // 1. Class A ephemeral entries: reap once no live process/service holds the app.
    if (item.retentionClass === 'ephemeral') {
      const appLiveKey = `${item.suiteId}/${item.id}`;
      if (!liveSuiteKeys.has(appLiveKey)) {
        delete nextOrphaned[k];
        reapedEphemeral.push(k);
        changed = true;
      }
      continue;
    }

    // 2. Class B (`cache` / `runtime`) stateDirs: sweep after rollback slot ages out of keepSlots.
    if (item.kind === 'stateDir' && (item.retentionClass === 'cache' || item.retentionClass === 'runtime')) {
      // Defense-in-depth: never auto-delete under user-home (~/.aperture)!
      if (item.spec?.scope === 'user-home') continue;
      const protectedSet = protectedRevisionsBySuite.get(item.suiteId);
      const rev = item.orphanedFromRevision;
      const stillInRollbackWindow = Boolean(rev && protectedSet && (protectedSet.has(rev) || protectedSet.has(rev.slice(0, 16))));
      if (stillInRollbackWindow) continue;

      if (item.suiteDir && item.spec?.path) {
        let targetPath;
        let anchorDir;
        try {
          anchorDir = resolveStateDirBase(item.suiteDir, item.spec);
          targetPath = resolveStateDirPath(item.suiteDir, item.spec);
        } catch { continue; }
        if (overlapsActiveStateDir(targetPath)) {
          // Path is still owned under a renamed active stateDir ID; retire only the old ledger key!
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'reassigned-to-active-path', completedAt: nowIso, path: targetPath };
          reapedEphemeral.push(k);
          changed = true;
          continue;
        }
        if (safeRemoveDirStrict(anchorDir, targetPath, deferred)) {
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'swept', completedAt: nowIso, path: targetPath };
          sweptStateDirs.push(k);
          changed = true;
        }
      } else {
        delete nextOrphaned[k];
        sweptStateDirs.push(k);
        changed = true;
      }
      continue;
    }

    // 3. Class C (`durable`) stateDirs: ONLY archive when explicitly declared `action: "archive"` AND past keepSlots.
    if (item.kind === 'stateDir' && item.retentionClass === 'durable' && item.retirementAction === 'archive') {
      const protectedSet = protectedRevisionsBySuite.get(item.suiteId);
      const rev = item.orphanedFromRevision;
      const stillInRollbackWindow = Boolean(rev && protectedSet && (protectedSet.has(rev) || protectedSet.has(rev.slice(0, 16))));
      if (stillInRollbackWindow) continue;

      if (item.suiteDir && item.spec?.path) {
        let targetPath;
        let anchorDir;
        try {
          anchorDir = resolveStateDirBase(item.suiteDir, item.spec);
          targetPath = resolveStateDirPath(item.suiteDir, item.spec);
        } catch { continue; }
        if (overlapsActiveStateDir(targetPath)) {
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'reassigned-to-active-path', completedAt: nowIso, path: targetPath };
          reapedEphemeral.push(k);
          changed = true;
          continue;
        }
        const check = inspectContainedNoSymlinkPath(anchorDir, targetPath);
        if (!check.safe) {
          deferred.push({ path: targetPath, reason: check.reason || 'unsafe-symlink' });
          continue;
        }
        if (!check.exists) {
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'archived-absent', completedAt: nowIso };
          archivedStateDirs.push(k);
          changed = true;
          continue;
        }
        const stamp = nowIso.replaceAll(/[:.]/gu, '-');
        const stateRoot = join(item.suiteDir, 'state');
        const archiveBase = resolveContainedPath(stateRoot, 'archive');
        const archiveDest = resolveContainedPath(archiveBase, `${item.id}-${stamp}`);
        const archiveCheck = inspectContainedNoSymlinkPath(item.suiteDir, archiveBase);
        if (!archiveCheck.safe) {
          deferred.push({ path: archiveBase, reason: archiveCheck.reason || 'unsafe-archive-symlink' });
          continue;
        }
        try {
          mkdirSync(dirname(archiveDest), { recursive: true });
          renameSync(targetPath, archiveDest);
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'archived', completedAt: nowIso, archivePath: archiveDest };
          archivedStateDirs.push(k);
          changed = true;
        } catch (err) {
          deferred.push({ path: targetPath, reason: err.code || err.message });
        }
      }
    }
  }

  if (changed) {
    writeAppliedLedger(root, ledger, {
      updatedAt: nowIso,
      orphaned: nextOrphaned,
      completedRetirements: nextCompleted,
    });
  }

  return { sweptStateDirs, archivedStateDirs, reapedEphemeral };
}
