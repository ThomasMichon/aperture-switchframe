import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FILE_LIMIT, MANIFEST_LIMIT, assertLedgerCompatible, assertRollbackStateCompatible,
  buildMinimalEnv, decodeSuiteManifest, loadoutPointerPath, mergeVersionedState,
  normalizeLocalPath, readInstalledSuiteSlot, readJson, readRegular, readVersionedState,
  resolveContainedPath, resolveSuiteDir, verifyManagerSlot, withSingleFlightLockSync, writeJson,
} from './store.mjs';

export function classifyReleaseTrack(policy) {
  if (!policy || typeof policy !== 'object') return 'none';
  if (policy.mode === 'git-main') {
    if (policy.branch === 'stable') return 'stable';
    if (policy.branch === 'current' || policy.branch === 'main') return 'current';
    return `branch:${policy.branch || 'unknown'}`;
  }
  if (policy.mode === 'git-pin') return 'pin';
  if (policy.mode === 'local-folder') return 'local-folder';
  return String(policy.mode || 'unknown');
}

function listRetainedManagerSlots(root) {
  const versionsDir = join(root, 'versions');
  if (!existsSync(versionsDir)) return [];
  const out = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const slotPath = join(versionsDir, entry.name);
    let mtimeMs = 0;
    try { mtimeMs = statSync(slotPath).mtimeMs; } catch { continue; }
    let commit = null;
    try {
      const m = readJson(join(slotPath, 'manifest.json'), 16384);
      commit = m?.commit ?? null;
    } catch {}
    out.push({ version: entry.name, slotPath, commit, mtimeMs });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readCandidateManagerFeatures(slotPath) {
  try {
    const storeSrc = readFileSync(join(slotPath, 'store.mjs'), 'utf8');
    const m = /MANAGER_FEATURES\s*=\s*Object\.freeze\(\[([^\]]*)\]\)/u.exec(storeSrc);
    if (!m) return [];
    const out = [];
    for (const tok of m[1].matchAll(/['"]([a-z0-9._-]+)['"]/giu)) out.push(tok[1]);
    return out;
  } catch {
    return [];
  }
}

function isManagerSlotPassivelyEligible(root, cfg, gateLedger, candidate, emptyGateLedger) {
  const manifestPath = join(candidate.slotPath, 'manifest.json');
  if (!existsSync(manifestPath)) return false;
  let manifest;
  try { manifest = readJson(manifestPath, 16384); } catch { return false; }
  if (!manifest || manifest.format !== 1 || manifest.version !== candidate.version || !manifest.files || typeof manifest.files !== 'object') {
    return false;
  }
  for (const name of Object.keys(manifest.files)) {
    if (!/^[a-z0-9._-]+\.mjs$/u.test(name) || !existsSync(join(candidate.slotPath, name))) return false;
  }
  const features = readCandidateManagerFeatures(candidate.slotPath);
  const ledger = gateLedger || emptyGateLedger();
  if (Object.keys(ledger.pending || {}).length > 0 && !features.includes('sequenced-gates')) return false;
  if ((cfg?.loadout || ledger.pendingLoadout || existsSync(loadoutPointerPath(root))) && !features.includes('dynamic-loadout-v1')) return false;
  return true;
}

export function createHealthRollbackOps({
  validateConfig,
  recoverPendingReleases,
  readGateLedger,
  emptyGateLedger,
  unmetGatesForSuite,
}) {
  function findManagerRollbackTarget(root, currentManager, cfg = null, gateLedger = null) {
    const activeVersion = currentManager?.version ?? currentManager?.versionId ?? null;
    const slots = listRetainedManagerSlots(root).filter(s => s.version !== activeVersion);
    if (slots.length === 0) return null;
    const ordered = [];
    if (currentManager?.previousVersion) {
      const prev = slots.find(s => s.version === currentManager.previousVersion);
      if (prev) ordered.push(prev);
    }
    for (const s of slots) {
      if (!ordered.includes(s)) ordered.push(s);
    }
    for (const candidate of ordered) {
      if (isManagerSlotPassivelyEligible(root, cfg, gateLedger, candidate, emptyGateLedger)) return candidate.version;
    }
    return null;
  }

  function findSuiteRollbackTarget(suiteDir, currentSlotId, gateLedger, suiteId) {
    const pointerPath = join(suiteDir, 'current.json');
    if (!existsSync(pointerPath)) return null;
    let current = null;
    try { current = readVersionedState(pointerPath, { limit: 16384, label: `${suiteId}/current.json` }); } catch { return null; }
    const isV1 = current?.format === 'suite-v1' || current?.slotLayout === 'v';
    const vDir = join(suiteDir, isV1 ? 'v' : 'versions');
    if (!existsSync(vDir)) return null;
    const pendingSlotId = gateLedger?.pending?.[suiteId]?.slotId || null;
    const approvedSet = Array.isArray(current?.activatedSlots) && current.activatedSlots.length
      ? new Set(current.activatedSlots)
      : null;
    const activeId = currentSlotId || current?.slotId || (isV1 ? current?.revision?.slice(0, 16) : current?.revision);
    const dirs = [];
    for (const e of readdirSync(vDir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === activeId || e.name === pendingSlotId) continue;
      const full = join(vDir, e.name);
      let mtimeMs;
      try { mtimeMs = statSync(full).mtimeMs; } catch { continue; }
      dirs.push({ name: e.name, full, mtimeMs });
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dirs.length === 0) return null;

    const ordered = [];
    if (current?.previousSlotId) {
      const prev = dirs.find(d => d.name === current.previousSlotId);
      if (prev) ordered.push(prev);
    }
    for (const d of dirs) {
      if (!ordered.includes(d)) ordered.push(d);
    }

    for (const cand of ordered) {
      if (approvedSet && !approvedSet.has(cand.name)) continue;
      try {
        const metaPath = join(cand.full, 'metadata.json');
        const meta = existsSync(metaPath)
          ? readVersionedState(metaPath, { limit: 32768, label: `${suiteId}/${cand.name}/metadata.json` })
          : {};
        if (isV1) {
          const suitePath = join(cand.full, 'suite.json');
          const sb = readRegular(suitePath, FILE_LIMIT);
          const dec = decodeSuiteManifest(sb, (rel, opt) => {
            const f = resolveContainedPath(cand.full, rel);
            if (!existsSync(f)) {
              if (opt) return null;
              throw new Error(`Missing manifest file: ${rel}`);
            }
            return readRegular(f, MANIFEST_LIMIT);
          });
          if (unmetGatesForSuite(gateLedger || emptyGateLedger(), suiteId, dec.gates || []).length > 0) continue;
          const targetSuiteRaw = JSON.parse(sb.toString('utf8'));
          assertRollbackStateCompatible(current, {
            stateSchemaVersion: meta.stateSchemaVersion ?? targetSuiteRaw.stateSchemaVersion ?? 1,
            maxStateSchemaVersion: meta.maxStateSchemaVersion ?? targetSuiteRaw.maxStateSchemaVersion ?? meta.stateSchemaVersion ?? targetSuiteRaw.stateSchemaVersion ?? 1,
          }, { suiteId });
          // Passive readiness checks file presence without hashing large payloads; rollbackSuite performs full SHA-256 verification.
          let allPresent = true;
          for (const rel of Object.keys(dec.slotFiles)) {
            if (!existsSync(resolveContainedPath(cand.full, rel))) {
              allPresent = false;
              break;
            }
          }
          if (!allPresent) continue;
        } else {
          assertRollbackStateCompatible(current, {
            stateSchemaVersion: meta.stateSchemaVersion ?? 1,
            maxStateSchemaVersion: meta.maxStateSchemaVersion ?? meta.stateSchemaVersion ?? 1,
          }, { suiteId });
          if (!existsSync(join(cand.full, 'catalog.json'))) continue;
        }
        return cand.name;
      } catch { /* Slot ineligible or corrupted. */ }
    }
    return null;
  }

  function computeReconcileHealth({
    root,
    cfg,
    currentManager,
    prevState,
    managerResult,
    managerAttempted = false,
    suiteResults,
    attemptedSuites = new Set(),
    loadoutResult = null,
    effectiveLoadoutResult = null,
    ledgerResult = null,
    enrolledPolicies,
    nowIso,
  }) {
    const prevHealthRaw = prevState?.health && typeof prevState.health === 'object' ? prevState.health : {};
    const prevMgr = prevHealthRaw.manager && typeof prevHealthRaw.manager === 'object' ? prevHealthRaw.manager : {};
    const effectiveProduct = cfg.product || currentManager?.rollbackHold?.savedProductPolicy || null;
    const mgrFailed = managerAttempted && managerResult?.event === 'rejected';
    const managerHealthPatch = managerAttempted
      ? {
          track: classifyReleaseTrack(effectiveProduct),
          branch: effectiveProduct?.branch ?? null,
          activeVersion: currentManager?.version ?? null,
          commit: managerResult?.commit ?? currentManager?.commit ?? null,
          lastEvent: managerResult?.event ?? 'unchanged',
          lastSuccessAt: mgrFailed ? (prevMgr.lastSuccessAt ?? null) : nowIso,
          lastFailureAt: mgrFailed ? nowIso : (prevMgr.lastFailureAt ?? null),
          consecutiveFailures: mgrFailed ? ((prevMgr.consecutiveFailures || 0) + 1) : 0,
          lastError: mgrFailed ? (managerResult?.reason || 'unknown manager error') : null,
        }
      : {
          track: classifyReleaseTrack(effectiveProduct),
          branch: effectiveProduct?.branch ?? null,
          activeVersion: currentManager?.version ?? null,
          commit: currentManager?.commit ?? null,
          lastEvent: managerResult?.event === 'rollback-held' ? 'rollback-held' : (prevMgr.lastEvent ?? managerResult?.event ?? null),
          lastSuccessAt: prevMgr.lastSuccessAt ?? null,
          lastFailureAt: prevMgr.lastFailureAt ?? null,
          consecutiveFailures: prevMgr.consecutiveFailures ?? 0,
          lastError: prevMgr.lastError ?? null,
        };

    let gateLedger = null;
    try { gateLedger = readGateLedger(root); } catch {}

    const suitesHealth = {};
    let anySuiteFailed = false;
    for (const [id, policy] of Object.entries(enrolledPolicies || {})) {
      const wasAttempted = attemptedSuites.has(id);
      const res = suiteResults?.[id] || null;
      const prevSuite = prevHealthRaw.suites?.[id] && typeof prevHealthRaw.suites[id] === 'object' ? prevHealthRaw.suites[id] : {};
      const suiteFailed = wasAttempted && res?.event === 'rejected';
      if (suiteFailed) anySuiteFailed = true;
      const consecutiveFailures = wasAttempted
        ? (suiteFailed ? ((prevSuite.consecutiveFailures || 0) + 1) : 0)
        : (prevSuite.consecutiveFailures ?? 0);
      const suiteDir = resolveSuiteDir(root, id, policy);
      let installed = null;
      try { installed = readInstalledSuiteSlot(suiteDir); } catch {}
      const rollbackTargetSlot = findSuiteRollbackTarget(suiteDir, installed?.slotId ?? null, gateLedger, id);
      suitesHealth[id] = {
        ...prevSuite,
        track: classifyReleaseTrack(policy),
        branch: policy?.branch ?? null,
        generation: installed?.generation ?? null,
        revision: installed?.revision ?? null,
        lastEvent: wasAttempted ? (res?.event ?? null) : (prevSuite.lastEvent ?? res?.event ?? null),
        lastSuccessAt: wasAttempted ? (suiteFailed ? (prevSuite.lastSuccessAt ?? null) : nowIso) : (prevSuite.lastSuccessAt ?? null),
        lastFailureAt: suiteFailed ? nowIso : (prevSuite.lastFailureAt ?? null),
        consecutiveFailures,
        lastError: wasAttempted ? (suiteFailed ? (res?.reason || 'unknown suite error') : null) : (prevSuite.lastError ?? null),
        rollbackReady: Boolean(rollbackTargetSlot),
        rollbackTargetSlot,
        pendingGatesCount: gateLedger?.pending?.[id]?.gates?.length ?? 0,
      };
    }

    const prevRec = prevHealthRaw.reconcile && typeof prevHealthRaw.reconcile === 'object' ? prevHealthRaw.reconcile : {};
    const prevPhaseErrors = prevRec.phaseErrors && typeof prevRec.phaseErrors === 'object' ? { ...prevRec.phaseErrors } : {};
    if (loadoutResult) {
      if (loadoutResult.event === 'rejected') prevPhaseErrors.loadout = loadoutResult.reason || 'rejected';
      else delete prevPhaseErrors.loadout;
    } else if (!cfg.loadout) {
      delete prevPhaseErrors.loadout;
    }
    if (effectiveLoadoutResult) {
      if (effectiveLoadoutResult.event === 'error') {
        prevPhaseErrors.effectiveLoadout = effectiveLoadoutResult.reason || 'error';
      } else if (effectiveLoadoutResult.localOverridesError) {
        prevPhaseErrors.effectiveLoadout = `local-overrides: ${effectiveLoadoutResult.localOverridesError}`;
      } else {
        delete prevPhaseErrors.effectiveLoadout;
      }
    }
    if (ledgerResult) {
      if (ledgerResult.event === 'ledger-error') prevPhaseErrors.ledger = ledgerResult.reason || 'ledger-error';
      else delete prevPhaseErrors.ledger;
    }

    const outstandingPhaseErrors = Object.entries(prevPhaseErrors).map(([k, v]) => `${k}: ${v}`);
    const anyAttempted = managerAttempted || attemptedSuites.size > 0 || Boolean(loadoutResult) || Boolean(effectiveLoadoutResult) || Boolean(ledgerResult);
    const unresolvedSuiteOrMgr = managerHealthPatch.consecutiveFailures > 0
      || Object.values(suitesHealth).some(s => (s.consecutiveFailures || 0) > 0);
    const reconcileFailed = mgrFailed || anySuiteFailed || outstandingPhaseErrors.length > 0 || unresolvedSuiteOrMgr;
    const staleAfterMinutes = Math.max((Number(cfg.cadenceMinutes) || 30) * 3, 60);

    const reconcilePatch = anyAttempted
      ? {
          lastAttemptAt: nowIso,
          lastSuccessAt: reconcileFailed ? (prevRec.lastSuccessAt ?? null) : nowIso,
          consecutiveFailures: reconcileFailed ? ((prevRec.consecutiveFailures || 0) + 1) : 0,
          lastError: outstandingPhaseErrors.length ? outstandingPhaseErrors.join('; ') : (reconcileFailed ? (prevRec.lastError ?? null) : null),
          phaseErrors: prevPhaseErrors,
          staleAfterMinutes,
        }
      : {
          lastAttemptAt: prevRec.lastAttemptAt ?? null,
          lastSuccessAt: prevRec.lastSuccessAt ?? null,
          consecutiveFailures: prevRec.consecutiveFailures ?? 0,
          lastError: prevRec.lastError ?? null,
          phaseErrors: prevPhaseErrors,
          staleAfterMinutes,
        };

    const baseForMerge = { ...prevHealthRaw };
    delete baseForMerge.suites;
    if (baseForMerge.reconcile && typeof baseForMerge.reconcile === 'object') {
      baseForMerge.reconcile = { ...baseForMerge.reconcile };
      delete baseForMerge.reconcile.phaseErrors;
    }
    const merged = mergeVersionedState(baseForMerge, {
      reconcile: reconcilePatch,
      manager: managerHealthPatch,
    }, { label: 'state.json#health' });
    return { ...merged, suites: suitesHealth };
  }

  function buildHealthSnapshot(root, cfg, currentManager, lastState, enrolledPolicies, gateLedger, { nowMs = Date.now(), mgrVerified = true, gateLedgerError = null, appliedLedgerError = null } = {}) {
    const stored = lastState?.health && typeof lastState.health === 'object' ? lastState.health : {};
    const storedMgr = stored.manager && typeof stored.manager === 'object' ? stored.manager : {};
    const storedRec = stored.reconcile && typeof stored.reconcile === 'object' ? stored.reconcile : {};
    const staleAfterMinutes = Number.isFinite(storedRec.staleAfterMinutes)
      ? storedRec.staleAfterMinutes
      : Math.max((Number(cfg.cadenceMinutes) || 30) * 3, 60);
    const hasExplicitLastSuccess = Object.prototype.hasOwnProperty.call(storedRec, 'lastSuccessAt');
    const lastSuccessAt = hasExplicitLastSuccess
      ? storedRec.lastSuccessAt
      : (lastState?.checkedAt && lastState?.manager?.event !== 'rejected' ? lastState.checkedAt : null);
    const lastAttemptAt = Object.prototype.hasOwnProperty.call(storedRec, 'lastAttemptAt')
      ? storedRec.lastAttemptAt
      : (lastState?.checkedAt ?? null);
    const ageMinutes = lastSuccessAt && Number.isFinite(Date.parse(lastSuccessAt))
      ? Math.max(0, Math.round((nowMs - Date.parse(lastSuccessAt)) / 60_000))
      : null;
    const stale = ageMinutes !== null && ageMinutes > staleAfterMinutes;

    const sharedLedgerInvalid = Boolean(gateLedgerError || appliedLedgerError);
    const rollbackTargetVersion = sharedLedgerInvalid ? null : findManagerRollbackTarget(root, currentManager, cfg, gateLedger);
    const effectiveProduct = cfg.product || currentManager?.rollbackHold?.savedProductPolicy || null;
    const mgrFailures = Number.isSafeInteger(storedMgr.consecutiveFailures)
      ? storedMgr.consecutiveFailures
      : (lastState?.manager?.event === 'rejected' ? 1 : 0);
    const manager = {
      track: classifyReleaseTrack(effectiveProduct),
      branch: effectiveProduct?.branch ?? null,
      activeVersion: currentManager?.version ?? currentManager?.versionId ?? null,
      commit: currentManager?.commit ?? null,
      lastEvent: storedMgr.lastEvent ?? lastState?.manager?.event ?? null,
      lastSuccessAt: Object.prototype.hasOwnProperty.call(storedMgr, 'lastSuccessAt')
        ? storedMgr.lastSuccessAt
        : (lastState?.manager?.event !== 'rejected' ? (lastState?.manager?.checkedAt ?? null) : null),
      lastFailureAt: storedMgr.lastFailureAt ?? (lastState?.manager?.event === 'rejected' ? (lastState?.manager?.checkedAt ?? null) : null),
      consecutiveFailures: mgrFailures,
      lastError: storedMgr.lastError ?? (lastState?.manager?.event === 'rejected' ? (lastState?.manager?.reason ?? null) : null),
      rollbackReady: Boolean(rollbackTargetVersion),
      rollbackTargetVersion,
      rollbackHoldActive: Boolean(currentManager?.rollbackHold?.active && currentManager.rollbackHold.heldVersion === currentManager.version),
    };

    const suites = {};
    const trackSummary = { manager: manager.track, suites: {} };
    let maxFailures = mgrFailures;
    let totalPendingGates = gateLedger?.pendingLoadout ? 1 : 0;
    let hasCorruptActiveSuite = false;

    for (const [id, policy] of Object.entries(enrolledPolicies || {})) {
      const suiteDir = resolveSuiteDir(root, id, policy);
      let installed = null;
      let slotError = null;
      try { installed = readInstalledSuiteSlot(suiteDir); }
      catch (err) {
        slotError = err?.message || 'Active suite slot unreadable or corrupt';
        hasCorruptActiveSuite = true;
      }
      const sStored = stored.suites?.[id] && typeof stored.suites[id] === 'object' ? stored.suites[id] : {};
      const lastSuiteRec = lastState?.suites?.[id] ?? null;
      const failures = Number.isSafeInteger(sStored.consecutiveFailures)
        ? sStored.consecutiveFailures
        : (lastSuiteRec?.event === 'rejected' ? 1 : 0);
      if (failures > maxFailures) maxFailures = failures;
      const pendingGatesCount = gateLedger?.pending?.[id]?.gates?.length ?? 0;
      totalPendingGates += pendingGatesCount;
      const rollbackTargetSlot = sharedLedgerInvalid ? null : findSuiteRollbackTarget(suiteDir, installed?.slotId ?? null, gateLedger, id);
      const track = classifyReleaseTrack(policy);
      trackSummary.suites[id] = track;
      suites[id] = {
        track,
        branch: policy?.branch ?? null,
        generation: installed?.generation ?? null,
        revision: installed?.revision ?? null,
        lastEvent: sStored.lastEvent ?? lastSuiteRec?.event ?? null,
        lastSuccessAt: Object.prototype.hasOwnProperty.call(sStored, 'lastSuccessAt')
          ? sStored.lastSuccessAt
          : (lastSuiteRec && lastSuiteRec.event !== 'rejected' ? (lastSuiteRec.checkedAt ?? null) : null),
        lastFailureAt: sStored.lastFailureAt ?? (lastSuiteRec?.event === 'rejected' ? (lastSuiteRec.checkedAt ?? null) : null),
        consecutiveFailures: failures,
        lastError: slotError || sStored.lastError || (lastSuiteRec?.event === 'rejected' ? (lastSuiteRec.reason ?? null) : null),
        slotValid: Boolean(installed) && !slotError,
        rollbackReady: Boolean(rollbackTargetSlot),
        rollbackTargetSlot,
        pendingGatesCount,
      };
    }

    const hasLegacyPhaseError = lastState?.loadout?.event === 'rejected'
      || lastState?.effectiveLoadout?.event === 'error'
      || Boolean(lastState?.effectiveLoadout?.localOverridesError)
      || lastState?.ledger?.event === 'ledger-error';
    const storedPhaseErrorCount = storedRec.phaseErrors && typeof storedRec.phaseErrors === 'object'
      ? Object.keys(storedRec.phaseErrors).length
      : 0;
    const reconcileFailures = Number.isSafeInteger(storedRec.consecutiveFailures)
      ? Math.max(storedRec.consecutiveFailures, storedPhaseErrorCount > 0 ? 1 : 0)
      : (maxFailures > 0 || hasLegacyPhaseError ? 1 : 0);
    const aggregateFailures = Math.max(maxFailures, reconcileFailures);

    let overall = 'healthy';
    if (!mgrVerified || hasCorruptActiveSuite || Boolean(gateLedgerError) || Boolean(appliedLedgerError) || aggregateFailures >= 3) overall = 'failing';
    else if (aggregateFailures >= 1 || stale || totalPendingGates > 0) overall = 'degraded';

    // Compute live-fleet squawk signal from automatic failure/rollback-hold detections + explicit squawks.json entries.
    const squawkReasons = [];
    const addSquawkReason = (sev, code, component, detail, extra = {}) => {
      squawkReasons.push({ severity: sev, code, component, detail, ...extra });
    };
    if (manager.rollbackHoldActive) {
      addSquawkReason('block', 'rollback-hold-active', 'manager', `Rolled back from ${currentManager.rollbackHold.rolledBackFrom || 'unknown'}`, {
        blockedVersion: currentManager.rollbackHold.rolledBackFrom ?? null,
        activeVersion: manager.activeVersion,
        track: manager.track,
      });
    }
    if (!mgrVerified) {
      addSquawkReason('block', 'manager-slot-invalid', 'manager', 'Active manager slot failed integrity verification', {
        activeVersion: manager.activeVersion,
        commit: manager.commit,
        track: manager.track,
      });
    }
    if (mgrFailures >= 3) {
      addSquawkReason('block', 'manager-consecutive-failures', 'manager', manager.lastError || `${mgrFailures} consecutive manager failures`, {
        count: mgrFailures,
        commit: manager.commit,
        track: manager.track,
      });
    } else if (mgrFailures >= 1) {
      addSquawkReason('warn', 'manager-update-failure', 'manager', manager.lastError || 'Manager update failed', {
        count: mgrFailures,
        commit: manager.commit,
        track: manager.track,
      });
    }
    if (gateLedgerError) addSquawkReason('block', 'gates-ledger-invalid', 'manager', gateLedgerError);
    if (appliedLedgerError) addSquawkReason('block', 'applied-ledger-invalid', 'manager', appliedLedgerError);
    for (const [sid, sh] of Object.entries(suites)) {
      if (!sh.slotValid && sh.lastError) {
        addSquawkReason('block', 'suite-slot-invalid', `suite:${sid}`, sh.lastError, { suiteId: sid, track: sh.track, revision: sh.revision });
      }
      if (sh.consecutiveFailures >= 3) {
        addSquawkReason('block', 'suite-consecutive-failures', `suite:${sid}`, sh.lastError || `${sh.consecutiveFailures} consecutive suite failures`, {
          suiteId: sid,
          count: sh.consecutiveFailures,
          track: sh.track,
          revision: sh.revision,
        });
      } else if (sh.consecutiveFailures >= 1) {
        addSquawkReason('warn', 'suite-update-failure', `suite:${sid}`, sh.lastError || 'Suite update failed', {
          suiteId: sid,
          count: sh.consecutiveFailures,
          track: sh.track,
          revision: sh.revision,
        });
      }
    }
    if (stale) {
      addSquawkReason('warn', 'reconcile-stale', 'reconcile', `Last successful reconcile was ${ageMinutes}m ago (> ${staleAfterMinutes}m)`);
    }
    if (reconcileFailures >= 3) {
      addSquawkReason('block', 'reconcile-consecutive-failures', 'reconcile', storedRec.lastError || `${reconcileFailures} consecutive reconcile failures`, { count: reconcileFailures });
    } else if (reconcileFailures >= 1 && squawkReasons.length === 0) {
      addSquawkReason('warn', 'reconcile-failure', 'reconcile', storedRec.lastError || 'Reconcile phase failure', { count: reconcileFailures });
    }
    // Include active explicit squawks from <root>/squawks.json (fail closed with a block squawk if unreadable/unsupported!).
    const { entries: explicitSquawks, error: squawkLedgerError } = readActiveExplicitSquawks(root, manager, suites);
    if (squawkLedgerError) {
      addSquawkReason('block', 'squawks-ledger-invalid', 'manager', squawkLedgerError);
      overall = 'failing';
    }
    for (const sq of explicitSquawks) {
      addSquawkReason(sq.severity === 'warn' ? 'warn' : 'block', 'explicit-squawk', sq.component, sq.reason, {
        ...(sq.suiteId ? { suiteId: sq.suiteId } : {}),
        commit: sq.commit ?? null,
        version: sq.version ?? null,
        track: sq.track ?? null,
        reportedAt: sq.reportedAt ?? null,
        source: sq.source ?? 'operator',
      });
    }
    const squawkSeverity = squawkReasons.some(r => r.severity === 'block')
      ? 'block'
      : (squawkReasons.some(r => r.severity === 'warn') ? 'warn' : 'none');

    return {
      schemaVersion: 1,
      overall,
      trackSummary,
      squawk: {
        squawking: squawkReasons.length > 0,
        severity: squawkSeverity,
        reasons: squawkReasons,
      },
      ...(gateLedgerError ? { gateLedgerError } : {}),
      ...(appliedLedgerError ? { appliedLedgerError } : {}),
      reconcile: {
        lastAttemptAt,
        lastSuccessAt,
        ageMinutes,
        staleAfterMinutes,
        stale,
        consecutiveFailures: reconcileFailures,
        ...(storedRec.lastError ? { lastError: storedRec.lastError } : {}),
        ...(storedPhaseErrorCount > 0 ? { phaseErrors: storedRec.phaseErrors } : {}),
      },
      manager,
      suites,
    };
  }

  function writeManagerPointerBounded(pointerPath, doc) {
    const bytes = Buffer.byteLength(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    if (bytes > 8192) {
      throw new Error(`Refusing to write oversized current-manager.json (${bytes} bytes > 8192 byte limit)`);
    }
    writeJson(pointerPath, doc);
  }

  function rollbackManager(rootInput, { targetVersion = null, releaseHold = false, selfCheckFn = null } = {}) {
    const root = normalizeLocalPath(rootInput);
    return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
      const cfgPath = join(root, 'config.json');
      const rawCfg = readVersionedState(cfgPath, { limit: FILE_LIMIT, label: 'config.json' });
      const cfg = validateConfig(rawCfg);
      recoverPendingReleases(root, cfg);
      assertLedgerCompatible(root);
      const curLedger = readGateLedger(root);
      const pointerPath = join(root, 'current-manager.json');
      const currentManager = readVersionedState(pointerPath, { limit: 8192, label: 'current-manager.json' });
      const activeVersion = currentManager?.version;
      if (!activeVersion) throw new Error('current-manager.json is missing active version');

      if (releaseHold) {
        if (!currentManager.rollbackHold?.active && !currentManager.rollbackHold?.pendingSuspension) {
          return { event: 'unchanged', scope: 'manager', holdReleased: false, version: activeVersion };
        }
        // Crash-safe order: restore config.json.product FIRST, then clear rollbackHold in current-manager.json!
        if (currentManager.rollbackHold.savedProductPolicy) {
          writeJson(cfgPath, mergeVersionedState(rawCfg, { product: currentManager.rollbackHold.savedProductPolicy }, { label: 'config.json' }));
        }
        const nextManager = mergeVersionedState(currentManager, { rollbackHold: null }, { label: 'current-manager.json' });
        writeManagerPointerBounded(pointerPath, nextManager);
        return { event: 'hold-released', scope: 'manager', holdReleased: true, version: activeVersion };
      }

      if (targetVersion && targetVersion === activeVersion) {
        if (currentManager.rollbackHold?.active && rawCfg.product !== undefined) {
          const heldCfg = mergeVersionedState(rawCfg, {}, { label: 'config.json' });
          delete heldCfg.product;
          writeJson(cfgPath, heldCfg);
        }
        return {
          event: 'unchanged',
          scope: 'manager',
          previousVersion: currentManager.previousVersion ?? null,
          version: activeVersion,
          commit: currentManager.commit ?? null,
          slotPath: currentManager.slotPath,
        };
      }

      if (!targetVersion && currentManager.rollbackHold?.active && currentManager.rollbackHold.heldVersion === activeVersion) {
        if (rawCfg.product !== undefined) {
          const heldCfg = mergeVersionedState(rawCfg, {}, { label: 'config.json' });
          delete heldCfg.product;
          writeJson(cfgPath, heldCfg);
        }
        return {
          event: 'unchanged',
          scope: 'manager',
          reason: 'already-held',
          previousVersion: currentManager.previousVersion ?? null,
          version: activeVersion,
          commit: currentManager.commit ?? null,
          slotPath: currentManager.slotPath,
          rollbackHold: currentManager.rollbackHold,
        };
      }

      const candidates = listRetainedManagerSlots(root).filter(s => s.version !== activeVersion);
      const validateCandidate = cand => {
        const manifest = verifyManagerSlot(cand.slotPath);
        if (manifest.version !== cand.version) {
          throw new Error(`Rollback target manager manifest version "${manifest.version}" does not match slot "${cand.version}"`);
        }
        let checkInfo = null;
        if (typeof selfCheckFn === 'function') {
          checkInfo = selfCheckFn(cand.slotPath, root);
        } else {
          const cleanEnv = buildMinimalEnv({ extraPath: [dirname(process.execPath)] });
          const check = spawnSync(process.execPath, [join(cand.slotPath, 'cli.mjs'), 'self-check', '--root', root], {
            cwd: root,
            env: cleanEnv,
            windowsHide: true,
            shell: false,
            encoding: 'utf8',
            timeout: 15_000,
          });
          if (check.error || check.status !== 0) {
            throw new Error(`Rollback target manager ${cand.version} self-check failed: ${(check.stderr || check.error?.message || '').trim()}`);
          }
          try { checkInfo = JSON.parse((check.stdout || '').trim()); } catch {}
        }
        const features = Array.isArray(checkInfo?.features) ? checkInfo.features : [];
        if (Object.keys(curLedger.pending).length > 0 && !features.includes('sequenced-gates')) {
          throw new Error(`Refusing manager rollback to ${cand.version}: target manager lacks sequenced-gates support while gates are pending`);
        }
        if ((cfg.loadout || curLedger.pendingLoadout || existsSync(loadoutPointerPath(root))) && !features.includes('dynamic-loadout-v1')) {
          throw new Error(`Refusing manager rollback to ${cand.version}: target manager lacks dynamic-loadout-v1 support while loadout state is active`);
        }
        return { manifest, features };
      };

      let chosen = null;
      if (targetVersion) {
        chosen = candidates.find(s => s.version === targetVersion);
        if (!chosen) {
          throw new Error(`Requested manager rollback slot "${targetVersion}" not found in ${join(root, 'versions')}`);
        }
        validateCandidate(chosen);
      } else {
        const ordered = [];
        if (currentManager.previousVersion) {
          const prev = candidates.find(s => s.version === currentManager.previousVersion);
          if (prev) ordered.push(prev);
        }
        for (const c of candidates) {
          if (!ordered.includes(c)) ordered.push(c);
        }
        let lastErr = null;
        for (const cand of ordered) {
          try {
            validateCandidate(cand);
            chosen = cand;
            break;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!chosen) {
          if (lastErr) throw lastErr;
          throw new Error(`No alternate verified manager slot available to roll back from ${activeVersion}`);
        }
      }

      const nowIso = new Date().toISOString();
      const savedProductPolicy = rawCfg.product ?? currentManager.rollbackHold?.savedProductPolicy ?? null;
      const releaseHoldCli = currentManager.rollbackHold?.releaseHoldCli && existsSync(currentManager.rollbackHold.releaseHoldCli)
        ? currentManager.rollbackHold.releaseHoldCli
        : (currentManager.slotPath && existsSync(join(currentManager.slotPath, 'cli.mjs'))
          ? join(currentManager.slotPath, 'cli.mjs')
          : null);
      const holdRecord = {
        active: true,
        heldVersion: chosen.version,
        rolledBackFrom: activeVersion,
        heldAt: nowIso,
        savedProductPolicy,
        releaseHoldCli,
      };
      const nextManager = mergeVersionedState(currentManager, {
        version: chosen.version,
        commit: chosen.commit ?? null,
        slotPath: chosen.slotPath,
        previousVersion: activeVersion,
        rolledBackFrom: activeVersion,
        rollbackHold: holdRecord,
        selectedAt: nowIso,
      }, { label: 'current-manager.json' });
      // Pre-validate final pointer size <= 8192 bytes BEFORE mutating either current-manager.json or config.json!
      const finalPointerBytes = Buffer.byteLength(`${JSON.stringify(nextManager, null, 2)}\n`, 'utf8');
      if (finalPointerBytes > 8192) {
        throw new Error(`Refusing rollback: updated current-manager.json would exceed 8192 byte limit (${finalPointerBytes} bytes)`);
      }
      // 3-step crash-safe WAL order:
      //  1. Durably persist savedProductPolicy & releaseHoldCli in current-manager.json while activeVersion is still selected.
      //  2. Suspend product in config.json (before older target manager can ever execute).
      //  3. Atomically flip current-manager.json to chosen.version with rollbackHold active.
      if (rawCfg.product !== undefined) {
        writeManagerPointerBounded(pointerPath, mergeVersionedState(currentManager, {
          rollbackHold: { ...holdRecord, active: false, pendingSuspension: true },
        }, { label: 'current-manager.json' }));
        const heldCfg = mergeVersionedState(rawCfg, {}, { label: 'config.json' });
        delete heldCfg.product;
        writeJson(cfgPath, heldCfg);
      }
      writeManagerPointerBounded(pointerPath, nextManager);
      return {
        event: 'rolled-back',
        scope: 'manager',
        previousVersion: activeVersion,
        version: chosen.version,
        commit: nextManager.commit,
        slotPath: chosen.slotPath,
        rollbackHold: nextManager.rollbackHold,
        ...(releaseHoldCli ? { releaseHoldCommand: [process.execPath, releaseHoldCli, 'rollback', '--manager', '--release-hold', '--root', root] } : {}),
      };
    });
  }

  function squawksPath(root) {
    return join(root, 'squawks.json');
  }

  function readSquawkDoc(root) {
    const p = squawksPath(root);
    if (!existsSync(p)) return { schemaVersion: 1, entries: [] };
    const doc = readVersionedState(p, { limit: FILE_LIMIT, label: 'squawks.json' });
    if (!Array.isArray(doc.entries)) {
      throw new Error(`Invalid squawks.json at ${p}: "entries" must be an array`);
    }
    for (const e of doc.entries) {
      if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.reason !== 'string' || !e.reason.trim()) {
        throw new Error(`Invalid entry in squawks.json at ${p}: expected object with non-empty "reason"`);
      }
    }
    return { ...doc, entries: doc.entries };
  }

  function readActiveExplicitSquawks(root, managerHealth, suitesHealth) {
    let doc;
    try { doc = readSquawkDoc(root); }
    catch (err) { return { entries: [], error: err?.message || 'Invalid or unsupported squawks.json' }; }
    const entries = doc.entries.filter(e => {
      if (!e || typeof e !== 'object' || typeof e.reason !== 'string' || !e.reason.trim()) return false;
      if (e.suiteId) {
        const sh = suitesHealth?.[e.suiteId];
        if (!sh) return false;
        if (e.revision && sh.revision && e.revision !== sh.revision) return false;
        return true;
      }
      if (e.commit && managerHealth?.commit && e.commit !== managerHealth.commit) return false;
      if (e.version && managerHealth?.activeVersion && e.version !== managerHealth.activeVersion) return false;
      return true;
    });
    return { entries, error: null };
  }

  function recordSquawk(rootInput, { suiteId = null, reason, severity = 'block', source = 'operator' } = {}) {
    const root = normalizeLocalPath(rootInput);
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason || cleanReason.length > 512) {
      throw new Error('squawk requires a non-empty --reason (1..512 chars)');
    }
    if (!['block', 'warn'].includes(severity)) {
      throw new Error(`Invalid squawk severity "${severity}" (expected: block | warn)`);
    }
    return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
      const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
      const currentManager = readVersionedState(join(root, 'current-manager.json'), { limit: 8192, label: 'current-manager.json' });
      let entry;
      if (suiteId) {
        const policy = cfg.suites?.[suiteId] || cfg.loadout?.allowedSuites?.[suiteId];
        if (!policy) throw new Error(`Unknown suite for squawk: ${suiteId}`);
        const suiteDir = resolveSuiteDir(root, suiteId, policy);
        let installed = null;
        try { installed = readInstalledSuiteSlot(suiteDir); } catch {}
        entry = {
          component: `suite:${suiteId}`,
          suiteId,
          track: classifyReleaseTrack(policy),
          revision: installed?.revision ?? null,
          commit: installed?.commit ?? null,
          severity,
          reason: cleanReason,
          source: String(source || 'operator').slice(0, 64),
          reportedAt: new Date().toISOString(),
        };
      } else {
        const effProd = cfg.product || currentManager?.rollbackHold?.savedProductPolicy || null;
        entry = {
          component: 'manager',
          suiteId: null,
          track: classifyReleaseTrack(effProd),
          version: currentManager?.version ?? null,
          commit: currentManager?.commit ?? null,
          severity,
          reason: cleanReason,
          source: String(source || 'operator').slice(0, 64),
          reportedAt: new Date().toISOString(),
        };
      }
      const existing = readSquawkDoc(root);
      const retained = existing.entries
        .filter(e => !(e.component === entry.component && e.reason === entry.reason))
        .slice(-49);
      retained.push(entry);
      const next = mergeVersionedState(existing, { entries: retained }, { label: 'squawks.json' });
      const bytes = Buffer.byteLength(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
      if (bytes > FILE_LIMIT) {
        throw new Error(`Refusing to write oversized squawks.json (${bytes} bytes > ${FILE_LIMIT} byte limit)`);
      }
      writeJson(squawksPath(root), next);
      return { event: 'squawk-recorded', entry, activeCount: retained.length };
    });
  }

  function clearSquawks(rootInput, { suiteId = null } = {}) {
    const root = normalizeLocalPath(rootInput);
    return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
      const existing = readSquawkDoc(root);
      const before = existing.entries.length;
      const retained = suiteId
        ? existing.entries.filter(e => e.suiteId !== suiteId)
        : [];
      const next = mergeVersionedState(existing, { entries: retained }, { label: 'squawks.json' });
      writeJson(squawksPath(root), next);
      return { event: 'squawks-cleared', clearedCount: before - retained.length, remainingCount: retained.length };
    });
  }

  function listSquawks(rootInput) {
    const root = normalizeLocalPath(rootInput);
    const doc = readSquawkDoc(root);
    return { schemaVersion: doc.schemaVersion ?? 1, root, entries: doc.entries };
  }

  return { computeReconcileHealth, buildHealthSnapshot, rollbackManager, recordSquawk, clearSquawks, listSquawks };
}
