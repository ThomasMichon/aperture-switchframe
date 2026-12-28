import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, rmSync, statSync, watch as fsWatch, writeFileSync,
} from 'node:fs';
import { createConnection, createServer as createNetServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  fetchBranch, fetchCommit, hasCommittedFile, listCommittedTree,
  readCommittedFile, resolveLocalCheckoutRef, validateBranch, validateRepoUrl,
} from './git.mjs';
import {
  CATALOG_LIMIT, DEFAULT_CONFIG_POLL_MS, FILE_LIMIT, MANAGER_FEATURES, MANIFEST_LIMIT, STAGE_BUDGETS,
  activeSuitePolicies, assertLedgerCompatible, assertRollbackStateCompatible, assertSafeRelPath, buildMinimalEnv, checkCatalogNames, currentPlatform,
  decodeCatalog, decodeFootprint, decodeLocalOverrides, decodeSuiteManifest, decodeTrackedLoadout,
  defaultRoot, defaultSuiteInstallRoot, digest, ensureDir, installImmutableSlot, isProcessAlive,
  loadoutDir, loadoutPointerPath, localOverridesPath, mergeVersionedState, normalizeLocalPath, publishEffectiveLoadout,
  readAppliedLedger, readEffectiveLoadout, readInstalledSuiteSlot, readJson, readRegular, readVersionedState,
  reconcileDesiredStateLedger, replaceFile,
  resolveCachePaths, resolveContainedPath, resolveEffectiveLoadout, resolveSuiteDir,
  setBelowNormalPriority, sharedBinDir, supervisorPipePath, verifyManagerSlot, withSingleFlightLock,
  withSingleFlightLockSync, writeJson,
} from './store.mjs';
import {
  findHostExecutable, linkSlotEnvironments, provisionSuiteEnvironments, resolveAppLaunch, runGarbageCollection,
} from './suite-app.mjs';
import {
  queryLaunchdAgent, querySystemdUserService, registerLaunchdAgent, registerSystemdUserService,
  resolveSyncRoot, triggerLaunchdAgent, triggerSystemdUserService,
  unregisterLaunchdAgent, unregisterSystemdUserService,
} from './os-supervisor.mjs';

export const CORE_RUNTIME_FILES = ['cli.mjs', 'git.mjs', 'manager.mjs', 'store.mjs', 'suite-app.mjs'];
export const RUNTIME_FILES = ['cli.mjs', 'git.mjs', 'manager.mjs', 'os-supervisor.mjs', 'store.mjs', 'suite-app.mjs'];
const SUITE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const TASK_NAME_RE = /^[A-Za-z0-9._-]{1,80}$/u;
const OID_RE = /^[0-9a-f]{40}$/u;
const DEDUPE_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

// --- Explicit Sequenced Gates Ledger (<root>/gates.json) ---
// Routine updates apply automatically. Suites may declare sequenced gates for elevated (UAC),
// loadout-altering, or work-disrupting changes; staged slots accumulate behind unmet gates
// until explicitly released in order by an operator or authorized agent.

function gatesLedgerPath(root) {
  return join(root, 'gates.json');
}

function emptyGateLedger() {
  return { format: 1, completed: {}, pending: {}, pendingLoadout: null, completedLoadouts: [], dedupe: {} };
}

function readGateLedger(root) {
  const path = gatesLedgerPath(root);
  if (!existsSync(path)) return emptyGateLedger();
  const parsed = readVersionedState(path, { limit: FILE_LIMIT, label: 'gates.json' });
  if (!parsed || typeof parsed !== 'object' || parsed.format !== 1) {
    throw new Error(`Invalid gates.json ledger at ${path}`);
  }
  return {
    schemaVersion: parsed.schemaVersion ?? 1,
    format: 1,
    completed: parsed.completed && typeof parsed.completed === 'object' ? { ...parsed.completed } : {},
    pending: parsed.pending && typeof parsed.pending === 'object' ? { ...parsed.pending } : {},
    pendingLoadout: parsed.pendingLoadout && typeof parsed.pendingLoadout === 'object' ? { ...parsed.pendingLoadout } : null,
    completedLoadouts: Array.isArray(parsed.completedLoadouts) ? [...parsed.completedLoadouts] : [],
    dedupe: parsed.dedupe && typeof parsed.dedupe === 'object' ? { ...parsed.dedupe } : {},
  };
}

function writeGateLedger(root, ledger) {
  // Bound retained dedupe keys & completed loadout history and validate serialized size <= FILE_LIMIT!
  const keys = Object.keys(ledger.dedupe || {});
  if (keys.length > 200) {
    const trimmed = {};
    for (const k of keys.slice(keys.length - 200)) trimmed[k] = ledger.dedupe[k];
    ledger.dedupe = trimmed;
  }
  if (Array.isArray(ledger.completedLoadouts) && ledger.completedLoadouts.length > 100) {
    ledger.completedLoadouts = ledger.completedLoadouts.slice(ledger.completedLoadouts.length - 100);
  }
  const serializedBytes = Buffer.byteLength(`${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  if (serializedBytes > FILE_LIMIT) {
    throw new Error(`Refusing to write oversized gates.json ledger (${serializedBytes} bytes > ${FILE_LIMIT} byte limit)`);
  }
  writeJson(gatesLedgerPath(root), ledger);
}

// --- Applied Loadout Durable State (<root>/loadout/applied.json & src/<sha>.json) ---

function appliedLoadoutPath(root) {
  return join(loadoutDir(root), 'applied.json');
}

function trackedSourceSlotPath(root, normalizedSha) {
  return join(loadoutDir(root), 'src', `${normalizedSha}.json`);
}

function readAppliedLoadoutState(root) {
  const path = appliedLoadoutPath(root);
  if (!existsSync(path)) {
    return {
      format: 1,
      machineId: null,
      epoch: 0,
      appliedTrackedSuites: [],
      appliedPolicies: {},
      retiredSuites: {},
      bindings: {},
      trackedNormalizedSha: null,
      trackedSourceMeta: null,
      lastLocalOverrides: null,
      updatedAt: null,
    };
  }
  const parsed = readJson(path, FILE_LIMIT);
  if (!parsed || typeof parsed !== 'object' || parsed.format !== 1) {
    throw new Error(`Invalid applied loadout state at ${path}`);
  }
  return {
    format: 1,
    machineId: typeof parsed.machineId === 'string' ? parsed.machineId : null,
    epoch: Number.isSafeInteger(parsed.epoch) && parsed.epoch >= 0 ? parsed.epoch : 0,
    appliedTrackedSuites: Array.isArray(parsed.appliedTrackedSuites) ? [...parsed.appliedTrackedSuites] : [],
    appliedPolicies: parsed.appliedPolicies && typeof parsed.appliedPolicies === 'object' ? { ...parsed.appliedPolicies } : {},
    retiredSuites: parsed.retiredSuites && typeof parsed.retiredSuites === 'object' ? { ...parsed.retiredSuites } : {},
    bindings: parsed.bindings && typeof parsed.bindings === 'object' ? { ...parsed.bindings } : {},
    trackedNormalizedSha: typeof parsed.trackedNormalizedSha === 'string' ? parsed.trackedNormalizedSha : null,
    trackedSourceMeta: parsed.trackedSourceMeta && typeof parsed.trackedSourceMeta === 'object' ? { ...parsed.trackedSourceMeta } : null,
    lastLocalOverrides: parsed.lastLocalOverrides && typeof parsed.lastLocalOverrides === 'object' ? parsed.lastLocalOverrides : null,
    updatedAt: parsed.updatedAt || null,
  };
}

function writeAppliedLoadoutState(root, state) {
  const payload = {
    format: 1,
    machineId: state.machineId ?? null,
    epoch: state.epoch ?? 0,
    appliedTrackedSuites: [...new Set(state.appliedTrackedSuites || [])].sort(),
    appliedPolicies: state.appliedPolicies || {},
    retiredSuites: state.retiredSuites || {},
    bindings: state.bindings || {},
    trackedNormalizedSha: state.trackedNormalizedSha ?? null,
    trackedSourceMeta: state.trackedSourceMeta ?? null,
    lastLocalOverrides: state.lastLocalOverrides ?? null,
    updatedAt: new Date().toISOString(),
  };
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  if (bytes.length > FILE_LIMIT) {
    throw new Error(`Refusing to write oversized applied.json (${bytes.length} bytes > ${FILE_LIMIT} byte limit)`);
  }
  replaceFile(appliedLoadoutPath(root), bytes);
}

function loadoutSourceDigest(source, cfg = null) {
  if (!source) return null;
  if (source.mode === 'sync-folder') {
    const sr = resolveSyncRoot({ configuredSyncRoot: source.syncRoot !== undefined ? source.syncRoot : (cfg?.syncRoot ?? null) });
    return digest(Buffer.from(JSON.stringify({ ...source, effectiveSyncRoot: sr.path || null }), 'utf8'));
  }
  return digest(Buffer.from(JSON.stringify(source), 'utf8'));
}

function stageTrackedSourceDoc(root, decoded) {
  const srcDir = ensureDir(join(loadoutDir(root), 'src'));
  const target = join(srcDir, `${decoded.normalizedSha}.json`);
  if (!existsSync(target)) {
    replaceFile(target, decoded.canonicalBytes);
  }
  return target;
}

function readStagedTrackedDoc(root, normalizedSha) {
  if (!normalizedSha) return null;
  const p = trackedSourceSlotPath(root, normalizedSha);
  if (!existsSync(p)) return null;
  const parsed = readJson(p, FILE_LIMIT);
  return { ...parsed, normalizedSha };
}

function suiteBindingDigest(policy) {
  return digest(Buffer.from(JSON.stringify(policy), 'utf8'));
}

function computeLoadoutBindingsHash(cfg, suiteIds) {
  const allowed = cfg.loadout?.allowedSuites || {};
  const map = {};
  for (const sid of [...suiteIds].sort()) {
    map[sid] = allowed[sid] ? suiteBindingDigest(allowed[sid]) : null;
  }
  return digest(Buffer.from(JSON.stringify(map), 'utf8'));
}

function shouldPublishLoadoutSnapshot(root, cfg, appliedState, policies) {
  if (cfg.loadout) return true;
  if (cfg.harnessOverlays && Object.keys(cfg.harnessOverlays).length > 0) return true;
  if (existsSync(localOverridesPath(root)) || appliedState.lastLocalOverrides) return true;
  if (existsSync(loadoutPointerPath(root))) return true;
  for (const [sid, pol] of Object.entries(policies)) {
    try {
      const snap = readInstalledSuiteSlot(resolveSuiteDir(root, sid, pol));
      if (snap?.configDefaults && Object.keys(snap.configDefaults).length > 0) return true;
      if (snap?.configOverlays && Object.keys(snap.configOverlays).length > 0) return true;
    } catch { /* Ignore unreadable slot here. */ }
  }
  return false;
}

function readEffectiveLocalOverrides(root, appliedState) {
  const p = localOverridesPath(root);
  if (existsSync(p)) {
    try {
      const decoded = decodeLocalOverrides(readRegular(p, FILE_LIMIT));
      return { overrides: decoded, event: 'loaded', error: null };
    } catch (err) {
      return { overrides: appliedState.lastLocalOverrides || null, event: 'rejected', error: err.message };
    }
  }
  // Transient disappearance of a previously applied local-overrides.json is NOT a reset;
  // operators reset explicitly with `{"format": 1, "apps": {}}`.
  return { overrides: appliedState.lastLocalOverrides || null, event: appliedState.lastLocalOverrides ? 'retained-missing' : 'absent', error: null };
}

function publishCurrentLoadoutSnapshot(root, cfg, appliedState = null) {
  const applied = appliedState || readAppliedLoadoutState(root);
  const policies = activeSuitePolicies(cfg, applied);
  if (!shouldPublishLoadoutSnapshot(root, cfg, applied, policies)) return null;
  const trackedDoc = readStagedTrackedDoc(root, applied.trackedNormalizedSha);
  const localRes = readEffectiveLocalOverrides(root, applied);
  // Build & publish snapshot FIRST (validating FILE_LIMIT before advancing applied.json!).
  const snapshot = resolveEffectiveLoadout({
    root,
    cfg,
    epoch: applied.epoch,
    appliedTrackedSuites: applied.appliedTrackedSuites,
    appliedPolicies: applied.appliedPolicies,
    trackedDoc,
    trackedSourceMeta: applied.trackedSourceMeta,
    localOverrides: localRes.overrides,
  });
  const pub = publishEffectiveLoadout(root, snapshot);
  if (localRes.event === 'loaded' && localRes.overrides?.hash !== applied.lastLocalOverrides?.hash) {
    applied.lastLocalOverrides = localRes.overrides;
    writeAppliedLoadoutState(root, applied);
  }
  return { ...pub, snapshot, localOverridesEvent: localRes.event, localOverridesError: localRes.error };
}

function gateCompletionKey(suiteId, gateId) {
  return `${suiteId}:${String(gateId).toLowerCase()}`;
}

function unmetGatesForSuite(ledger, suiteId, declaredGates = []) {
  if (!Array.isArray(declaredGates) || !declaredGates.length) return [];
  return declaredGates.filter(g => !ledger.completed[gateCompletionKey(suiteId, g.id)]);
}

function clearPendingGateForSuite(root, suiteId) {
  if (!existsSync(gatesLedgerPath(root))) return false;
  const ledger = readGateLedger(root);
  if (!ledger.pending[suiteId]) return false;
  delete ledger.pending[suiteId];
  writeGateLedger(root, ledger);
  return true;
}

function verifyStagedSlotIntegrity(suiteDir, pendingRec) {
  const slotDir = join(suiteDir, 'v', pendingRec.slotId);
  if (!existsSync(slotDir)) {
    throw new Error(`Staged slot missing for ${pendingRec.suiteId}: ${slotDir}`);
  }
  const suiteBytes = readRegular(join(slotDir, 'suite.json'), FILE_LIMIT);
  const decoded = decodeSuiteManifest(suiteBytes, (rel, optional) => {
    const full = resolveContainedPath(slotDir, rel);
    if (!existsSync(full)) {
      if (optional) return null;
      throw new Error(`Missing staged manifest file: ${rel}`);
    }
    return readRegular(full, MANIFEST_LIMIT);
  });
  if (decoded.suiteId !== pendingRec.suiteId) {
    throw new Error(`Staged slot suiteId mismatch: expected ${pendingRec.suiteId}, got ${decoded.suiteId}`);
  }
  if (decoded.revision !== pendingRec.revision) {
    throw new Error(`Staged slot revision mismatch for ${pendingRec.suiteId}: expected ${pendingRec.revision}, got ${decoded.revision}`);
  }
  for (const [rel, expectedSha] of Object.entries(decoded.slotFiles)) {
    const actual = digest(readFileSync(resolveContainedPath(slotDir, rel)));
    if (actual !== expectedSha) {
      throw new Error(`Staged slot tampered (${rel}): expected ${expectedSha}, got ${actual}`);
    }
  }
  // Verify declared entrypoints exist and referenced shared environments still match their sealed envHash!
  for (const app of decoded.apps) {
    const ep = resolveContainedPath(slotDir, app.entrypoint);
    if (!existsSync(ep)) throw new Error(`Missing entrypoint "${app.entrypoint}" in staged slot ${pendingRec.slotId}`);
  }
  const meta = existsSync(join(slotDir, 'metadata.json')) ? readJson(join(slotDir, 'metadata.json'), 32768) : {};
  const envDirs = meta.envDirs ?? pendingRec.envDirs ?? {};
  for (const [envName, envSpec] of Object.entries(decoded.environments)) {
    const envDir = envDirs[envName];
    if (!envDir || !existsSync(join(envDir, '.ready.json'))) {
      throw new Error(`Missing prepared shared environment "${envName}" for staged slot ${pendingRec.slotId}`);
    }
    const ready = readJson(join(envDir, '.ready.json'), 32768);
    if (ready.envHash !== envSpec.envHash) {
      throw new Error(`Shared environment "${envName}" envHash mismatch for staged slot ${pendingRec.slotId}`);
    }
  }
  return { slotDir, decoded, envDirs };
}

function buildActivatedSlotsHistory(beforePtr, newSlotId) {
  const prev = Array.isArray(beforePtr?.activatedSlots)
    ? beforePtr.activatedSlots.filter(s => typeof s === 'string' && s)
    : [];
  const seeded = new Set(prev);
  if (beforePtr?.slotId) seeded.add(beforePtr.slotId);
  if (beforePtr?.previousSlotId) seeded.add(beforePtr.previousSlotId);
  if (beforePtr?.lastKnownGood) seeded.add(beforePtr.lastKnownGood);
  seeded.add(newSlotId);
  const arr = [...seeded];
  return arr.length > 32 ? arr.slice(arr.length - 32) : arr;
}

// Crash-recovery helper: if a prior `gate release` crashed after flipping current.json but
// before finalizing gates.json (or vice versa), complete the transition idempotently without
// bumping generation a second time.
function recoverPendingReleases(root, cfg) {
  if (!existsSync(gatesLedgerPath(root))) return;
  const ledger = readGateLedger(root);
  const applied = readAppliedLoadoutState(root);
  let dirty = false;

  // Crash-recovery for an in-flight `--loadout` gate release!
  if (ledger.pendingLoadout?.releasing) {
    const rel = ledger.pendingLoadout.releasing;
    const pend = ledger.pendingLoadout;
    if (rel.nextAppliedState) {
      writeAppliedLoadoutState(root, rel.nextAppliedState);
      const pub = publishCurrentLoadoutSnapshot(root, cfg, rel.nextAppliedState);
      ledger.completedLoadouts.push({
        revision: pend.revision,
        machineId: pend.machineId,
        epoch: rel.nextAppliedState.epoch,
        add: pend.add,
        remove: pend.remove,
        releasedAt: rel.startedAt || new Date().toISOString(),
        releasedBy: rel.releasedBy || 'recovery',
        ...(rel.dedupeKey ? { dedupeKey: rel.dedupeKey } : {}),
      });
      if (rel.dedupeKey && rel.requestSig && !ledger.dedupe[rel.dedupeKey]) {
        ledger.dedupe[rel.dedupeKey] = {
          requestSig: rel.requestSig,
          recordedAt: rel.startedAt || new Date().toISOString(),
          result: {
            event: 'loadout-released',
            machineId: pend.machineId,
            epoch: rel.nextAppliedState.epoch,
            revision: pend.revision,
            added: pend.add,
            removed: pend.remove,
            activatedSuites: rel.activatedSuites || {},
            snapshotHash: pub?.snapshotHash ?? null,
            dedupeKey: rel.dedupeKey,
          },
        };
      }
      ledger.pendingLoadout = null;
      dirty = true;
    }
  }

  const freshApplied = dirty ? readAppliedLoadoutState(root) : applied;
  const allKnownPolicies = {
    ...(cfg.suites || {}),
    ...(cfg.loadout?.allowedSuites || {}),
    ...(freshApplied.appliedPolicies || {}),
  };
  const activePolicies = activeSuitePolicies(cfg, freshApplied);
  const pendingAdditionIds = new Set(ledger.pendingLoadout?.add || []);
  for (const [suiteId, rec] of Object.entries({ ...ledger.pending })) {
    const isActive = Boolean(activePolicies[suiteId]);
    const isPendingAddition = pendingAdditionIds.has(suiteId) && Boolean(allKnownPolicies[suiteId]);
    if (!isActive && !isPendingAddition) {
      delete ledger.pending[suiteId];
      dirty = true;
      continue;
    }
    const policy = allKnownPolicies[suiteId];
    if (!rec?.releasing) continue;
    const suiteDir = resolveSuiteDir(root, suiteId, policy);
    const curPtr = existsSync(join(suiteDir, 'current.json')) ? readJson(join(suiteDir, 'current.json'), 16384) : null;
    if (curPtr && curPtr.revision === rec.releasing.revision) {
      const releasedIds = [];
      for (const g of (rec.releasing.gates || [])) {
        releasedIds.push(g.id);
        ledger.completed[gateCompletionKey(suiteId, g.id)] = {
          gateId: g.id,
          kind: g.kind,
          title: g.title,
          revision: rec.releasing.revision,
          releasedAt: rec.releasing.startedAt,
          releasedBy: rec.releasing.releasedBy || 'recovered',
          ...(rec.releasing.dedupeKey ? { dedupeKey: rec.releasing.dedupeKey } : {}),
        };
      }
      if (rec.releasing.dedupeKey && rec.releasing.requestSig) {
        ledger.dedupe[rec.releasing.dedupeKey] = {
          requestSig: rec.releasing.requestSig,
          recordedAt: rec.releasing.startedAt,
          result: {
            event: 'released',
            dedupeKey: rec.releasing.dedupeKey,
            releasedSuites: {
              [suiteId]: {
                event: 'released-and-activated',
                releasedGates: releasedIds,
                generation: curPtr.generation,
                slotId: rec.releasing.slotId,
                revision: rec.releasing.revision,
                commit: curPtr.commit ?? null,
              },
            },
          },
        };
      }
      delete ledger.pending[suiteId];
      dirty = true;
    } else {
      delete rec.releasing;
      dirty = true;
    }
  }
  if (dirty) writeGateLedger(root, ledger);
}

// Bootstrap-only environment variable parameter resolution.
// Persistent Switchframe and suite configuration never reads environment variables.
export function resolveBootstrapParams(positional, flags, env = process.env) {
  const boolEnv = name => /^(1|true|yes)$/iu.test(String(env[name] || '').trim());
  const configPath = positional[0] || flags.config || env.SWITCHFRAME_BOOTSTRAP_CONFIG || null;
  const root = flags.root
    ? normalizeLocalPath(flags.root)
    : (env.SWITCHFRAME_BOOTSTRAP_ROOT ? normalizeLocalPath(env.SWITCHFRAME_BOOTSTRAP_ROOT) : defaultRoot());
  const registerSchedule = flags['no-schedule'] !== undefined
    ? !flags['no-schedule']
    : !boolEnv('SWITCHFRAME_BOOTSTRAP_NO_SCHEDULE');
  const allowUac = flags['no-uac'] !== undefined
    ? !flags['no-uac']
    : !boolEnv('SWITCHFRAME_BOOTSTRAP_NO_UAC');
  const attended = flags.unattended !== undefined
    ? !flags.unattended
    : !boolEnv('SWITCHFRAME_BOOTSTRAP_UNATTENDED');
  const versionLabel = typeof flags.version === 'string'
    ? flags.version
    : (env.SWITCHFRAME_BOOTSTRAP_VERSION || null);
  return { configPath, root, registerSchedule, allowUac, attended, versionLabel };
}

export function buildVersionId(filesMap) {
  const names = Object.keys(filesMap).sort();
  const composite = names.map(n => `${n}:${digest(filesMap[n])}`).join('\n');
  return `sf-${digest(Buffer.from(composite)).slice(0, 12)}`;
}

function validateSuitePolicy(id, policy) {
  if (!SUITE_ID_RE.test(id)) throw new Error(`Invalid suite ID: ${id}`);
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error(`Invalid policy for suite ${id}`);
  const installRoot = policy.installRoot ? { installRoot: normalizeLocalPath(policy.installRoot) } : {};
  const mode = policy.mode;
  if (mode === 'git-main') {
    return { mode, repo: validateRepoUrl(policy.repo), branch: validateBranch(policy.branch ?? 'main'), ...installRoot };
  }
  if (mode === 'git-pin') {
    if (!policy.pin || typeof policy.pin !== 'object') throw new Error(`Suite ${id} git-pin requires "pin" object`);
    return {
      mode,
      repo: validateRepoUrl(policy.repo),
      pin: {
        repo: validateRepoUrl(policy.pin.repo),
        branch: validateBranch(policy.pin.branch ?? 'main'),
        file: typeof policy.pin.file === 'string' && /^[a-z0-9._/-]{1,128}$/iu.test(policy.pin.file) ? policy.pin.file : 'suite-commit.txt',
      },
      ...installRoot,
    };
  }
  if (mode === 'local-pin') {
    if (!policy.pinCheckout) throw new Error(`Suite ${id} local-pin requires "pinCheckout" path`);
    return {
      mode,
      repo: validateRepoUrl(policy.repo),
      pinCheckout: normalizeLocalPath(policy.pinCheckout),
      pinBranch: policy.pinBranch === 'HEAD' || !policy.pinBranch ? 'HEAD' : validateBranch(policy.pinBranch),
      pinFile: typeof policy.pinFile === 'string' && /^[a-z0-9._/-]{1,128}$/iu.test(policy.pinFile) ? policy.pinFile : 'suite-commit.txt',
      readWorkingTree: Boolean(policy.readWorkingTree),
      ...installRoot,
    };
  }
  if (mode === 'local-dev') {
    return {
      mode,
      ...(policy.repo ? { repo: validateRepoUrl(policy.repo) } : {}),
      lane: 'dev',
      ...(policy.folder ? { folder: normalizeLocalPath(policy.folder) } : {}),
      ...installRoot,
    };
  }
  if (mode === 'local-folder') {
    return { mode, folder: normalizeLocalPath(policy.folder), ...installRoot };
  }
  throw new Error(`Unsupported suite mode "${mode}" for ${id}`);
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Config must be a JSON object');
  const suites = raw.suites;
  if (!suites || typeof suites !== 'object' || Array.isArray(suites) || !Object.keys(suites).length) {
    throw new Error('Config must declare at least one suite under "suites"');
  }
  const validatedSuites = {};
  for (const [id, policy] of Object.entries(suites)) {
    validatedSuites[id] = validateSuitePolicy(id, policy);
  }

  let loadout = null;
  if (raw.loadout !== undefined && raw.loadout !== null) {
    const lo = raw.loadout;
    if (!lo || typeof lo !== 'object' || Array.isArray(lo)) {
      throw new Error('Config "loadout" must be a JSON object');
    }
    const resolvedMachineId = lo.machineId === undefined || lo.machineId === null
      ? (String(hostname() || 'local').toLowerCase().replace(/[^a-z0-9._-]/gu, '-').replace(/^[^a-z0-9]+/u, '').slice(0, 64) || 'local')
      : lo.machineId;
    if (typeof resolvedMachineId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(resolvedMachineId)) {
      throw new Error(`Invalid loadout.machineId: "${lo.machineId}"`);
    }
    const src = lo.source;
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      throw new Error('Config loadout requires a "source" object');
    }
    const file = src.file === undefined ? 'loadout.json' : assertSafeRelPath(src.file);
    let validatedSource;
    if (src.mode === 'git-main') {
      validatedSource = { mode: 'git-main', repo: validateRepoUrl(src.repo), branch: validateBranch(src.branch ?? 'main'), file };
    } else if (src.mode === 'local-folder') {
      validatedSource = { mode: 'local-folder', folder: normalizeLocalPath(src.folder), file };
    } else if (src.mode === 'sync-folder') {
      validatedSource = {
        mode: 'sync-folder',
        ...(src.syncRoot ? { syncRoot: normalizeLocalPath(src.syncRoot) } : {}),
        file,
      };
    } else {
      throw new Error(`Unsupported loadout.source.mode "${src.mode}" (expected git-main, local-folder, or sync-folder)`);
    }
    const allowedSuites = {};
    if (lo.allowedSuites !== undefined) {
      if (!lo.allowedSuites || typeof lo.allowedSuites !== 'object' || Array.isArray(lo.allowedSuites)) {
        throw new Error('Config loadout.allowedSuites must be an object keyed by suiteId');
      }
      for (const [id, policy] of Object.entries(lo.allowedSuites)) {
        if (Object.prototype.hasOwnProperty.call(validatedSuites, id)) {
          throw new Error(`Suite "${id}" cannot appear in both baseline "suites" and "loadout.allowedSuites"`);
        }
        allowedSuites[id] = validateSuitePolicy(id, policy);
      }
    }
    loadout = { machineId: resolvedMachineId, source: validatedSource, allowedSuites };
  }

  const harnessOverlays = {};
  if (raw.harnessOverlays !== undefined && raw.harnessOverlays !== null) {
    if (!raw.harnessOverlays || typeof raw.harnessOverlays !== 'object' || Array.isArray(raw.harnessOverlays)) {
      throw new Error('Config "harnessOverlays" must be an object mapping targetSuiteId -> harnessSuiteId');
    }
    for (const [targetId, harnessId] of Object.entries(raw.harnessOverlays)) {
      if (!SUITE_ID_RE.test(targetId) || typeof harnessId !== 'string' || !SUITE_ID_RE.test(harnessId)) {
        throw new Error(`Invalid harnessOverlays entry: "${targetId}" -> "${harnessId}"`);
      }
      harnessOverlays[targetId] = harnessId;
    }
  }

  let product = null;
  if (raw.product) {
    const p = raw.product;
    if (p.mode === 'git-main') {
      product = { mode: 'git-main', repo: validateRepoUrl(p.repo), branch: validateBranch(p.branch ?? 'main') };
    } else if (p.mode === 'git-pin') {
      if (!p.pin || typeof p.pin !== 'object') throw new Error('Product git-pin requires "pin" object');
      product = {
        mode: 'git-pin',
        repo: validateRepoUrl(p.repo),
        pin: {
          repo: validateRepoUrl(p.pin.repo),
          branch: validateBranch(p.pin.branch ?? 'main'),
          file: typeof p.pin.file === 'string' && /^[a-z0-9._/-]{1,128}$/iu.test(p.pin.file) ? p.pin.file : 'product-commit.txt',
        },
      };
    } else if (p.mode === 'local-folder') {
      product = { mode: 'local-folder', folder: normalizeLocalPath(p.folder) };
    } else {
      throw new Error(`Unsupported product mode: ${p.mode}`);
    }
  }

  const rawCadence = raw.cadenceMinutes ?? 240;
  if (!Number.isSafeInteger(rawCadence) || rawCadence < 1 || rawCadence > 1440) {
    throw new Error('cadenceMinutes must be an integer between 60 (1 hour) and 1440 (24 hours); default is 240 (4 hours)');
  }
  const cadenceMinutes = Math.max(60, rawCadence);
  const configPollMinutes = raw.configPollMinutes === undefined ? 30 : raw.configPollMinutes;
  if (!Number.isSafeInteger(configPollMinutes) || configPollMinutes < 1 || configPollMinutes > 1440) {
    throw new Error('configPollMinutes must be an integer between 1 and 1440 (default 30)');
  }
  const taskName = raw.taskName ?? 'Aperture-Switchframe-Supervisor';
  if (typeof taskName !== 'string' || !TASK_NAME_RE.test(taskName)) {
    throw new Error(`Invalid taskName: ${taskName}`);
  }
  const taskMode = raw.taskMode === 'reconcile' ? 'reconcile' : 'supervisor';

  let cache = { autoGc: true };
  if (raw.cache && typeof raw.cache === 'object' && !Array.isArray(raw.cache)) {
    cache = {
      autoGc: raw.cache.autoGc !== false,
      ...(raw.cache.blobsDir ? { blobsDir: normalizeLocalPath(raw.cache.blobsDir) } : {}),
      ...(raw.cache.envsDir ? { envsDir: normalizeLocalPath(raw.cache.envsDir) } : {}),
      ...(Array.isArray(raw.cache.readOnlyDirs) ? { readOnlyDirs: raw.cache.readOnlyDirs.map(normalizeLocalPath) } : {}),
      ...(raw.cache.simulatedReleasesDir ? { simulatedReleasesDir: normalizeLocalPath(raw.cache.simulatedReleasesDir) } : {}),
      ...(Number.isSafeInteger(raw.cache.maxBlobBytes) && raw.cache.maxBlobBytes > 0 ? { maxBlobBytes: raw.cache.maxBlobBytes } : {}),
      ...(Number.isSafeInteger(raw.cache.maxBlobAgeDays) && raw.cache.maxBlobAgeDays >= 0 ? { maxBlobAgeDays: raw.cache.maxBlobAgeDays } : {}),
      ...(Number.isSafeInteger(raw.cache.keepSlots) && raw.cache.keepSlots >= 1 ? { keepSlots: raw.cache.keepSlots } : {}),
      ...(Number.isSafeInteger(raw.cache.keepManagerSlots) && raw.cache.keepManagerSlots >= 1 ? { keepManagerSlots: raw.cache.keepManagerSlots } : {}),
      ...(Number.isSafeInteger(raw.cache.tempMaxAgeMs) && raw.cache.tempMaxAgeMs >= 0 ? { tempMaxAgeMs: raw.cache.tempMaxAgeMs } : {}),
      ...(Number.isSafeInteger(raw.cache.gitGcIntervalMs) && raw.cache.gitGcIntervalMs >= 0 ? { gitGcIntervalMs: raw.cache.gitGcIntervalMs } : {}),
    };
  }

  const commandNamespaces = {};
  if (raw.commandNamespaces !== undefined && raw.commandNamespaces !== null) {
    if (typeof raw.commandNamespaces !== 'object' || Array.isArray(raw.commandNamespaces)) {
      throw new Error('Config "commandNamespaces" must be an object mapping suiteId -> namespacePrefix');
    }
    for (const [sid, ns] of Object.entries(raw.commandNamespaces)) {
      if (!SUITE_ID_RE.test(sid) || typeof ns !== 'string' || !SUITE_ID_RE.test(ns)) {
        throw new Error(`Invalid commandNamespaces entry: "${sid}" -> "${ns}"`);
      }
      commandNamespaces[sid] = ns;
    }
  }
  const registerPath = raw.registerPath === undefined ? undefined : Boolean(raw.registerPath);
  let syncRoot;
  if (raw.syncRoot === false) {
    syncRoot = false;
  } else if (typeof raw.syncRoot === 'string' && raw.syncRoot.trim()) {
    syncRoot = normalizeLocalPath(raw.syncRoot.trim());
  }

  return {
    format: 1,
    product,
    suites: validatedSuites,
    loadout,
    harnessOverlays,
    ...(Object.keys(commandNamespaces).length > 0 ? { commandNamespaces } : {}),
    ...(registerPath !== undefined ? { registerPath } : {}),
    ...(syncRoot !== undefined ? { syncRoot } : {}),
    cadenceMinutes,
    configPollMinutes,
    taskName,
    taskMode,
    cache,
  };
}

function posixShellQuote(arg) {
  return `'${String(arg).replaceAll("'", "'\\''")}'`;
}

function writeStableEntryStubs(root, nodeExe) {
  const binDir = ensureDir(join(root, 'bin'));
  const dispatchPath = join(binDir, 'dispatch.mjs');
  const srcDispatch = fileURLToPath(new URL('./dispatch.mjs', import.meta.url));
  if (!existsSync(dispatchPath)) {
    replaceFile(dispatchPath, readRegular(srcDispatch, FILE_LIMIT));
  }
  const ps1Path = join(binDir, 'switchframe.ps1');
  if (!existsSync(ps1Path)) {
    const ps1 = [
      '$ErrorActionPreference = "Stop"',
      `$node = "${nodeExe.replaceAll('"', '`"')}"`,
      '$dispatch = Join-Path $PSScriptRoot "dispatch.mjs"',
      '& $node $dispatch @args',
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n');
    replaceFile(ps1Path, Buffer.from(ps1, 'utf8'));
  }
  const cmdPath = join(binDir, 'switchframe.cmd');
  if (!existsSync(cmdPath)) {
    const cmd = `@echo off\r\n"${nodeExe}" "%~dp0dispatch.mjs" %*\r\n`;
    replaceFile(cmdPath, Buffer.from(cmd, 'utf8'));
  }
  if (process.platform !== 'win32') {
    const shPath = join(binDir, 'switchframe');
    if (!existsSync(shPath)) {
      const sh = `#!/bin/sh\nexec ${posixShellQuote(nodeExe)} ${posixShellQuote(dispatchPath)} "$@"\n`;
      replaceFile(shPath, Buffer.from(sh, 'utf8'));
      try { chmodSync(shPath, 0o755); } catch {}
    }
  }
}

function writeSuiteCommandStub(root, suiteDir, suiteId, cmdName, nodeExe, mode = 'suite-cmd') {
  const binDir = ensureDir(join(suiteDir, 'bin'));
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const ps1Path = join(binDir, `${cmdName}.ps1`);
  if (!existsSync(ps1Path)) {
    const invoke = mode === 'run-app'
      ? `& $node $dispatch run-app --suite "${suiteId}" --app "${cmdName}" -- @args`
      : `& $node $dispatch suite-cmd --suite "${suiteId}" -- @args`;
    const ps1 = [
      '$ErrorActionPreference = "Stop"',
      `$node = "${nodeExe.replaceAll('"', '`"')}"`,
      `$dispatch = "${dispatch.replaceAll('"', '`"')}"`,
      invoke,
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n');
    replaceFile(ps1Path, Buffer.from(ps1, 'utf8'));
  }
  const cmdPath = join(binDir, `${cmdName}.cmd`);
  if (!existsSync(cmdPath)) {
    const invoke = mode === 'run-app'
      ? `"${nodeExe}" "${dispatch}" run-app --suite "${suiteId}" --app "${cmdName}" -- %*`
      : `"${nodeExe}" "${dispatch}" suite-cmd --suite "${suiteId}" -- %*`;
    replaceFile(cmdPath, Buffer.from(`@echo off\r\n${invoke}\r\n`, 'utf8'));
  }
  if (process.platform !== 'win32') {
    const shPath = join(binDir, cmdName);
    if (!existsSync(shPath)) {
      const shInvoke = mode === 'run-app'
        ? `exec ${posixShellQuote(nodeExe)} ${posixShellQuote(dispatch)} run-app --suite ${posixShellQuote(suiteId)} --app ${posixShellQuote(cmdName)} -- "$@"`
        : `exec ${posixShellQuote(nodeExe)} ${posixShellQuote(dispatch)} suite-cmd --suite ${posixShellQuote(suiteId)} -- "$@"`;
      replaceFile(shPath, Buffer.from(`#!/bin/sh\n${shInvoke}\n`, 'utf8'));
      try { chmodSync(shPath, 0o755); } catch {}
    }
  }
}

const PEER_STUB_MARKER = 'switchframe-managed-peer-stub';

function writeManagedPeerStub(binDir, cmdName, nodeExe, dispatchPath, suiteId = null) {
  const written = [];
  if (process.platform === 'win32') {
    const ps1Path = join(binDir, `${cmdName}.ps1`);
    const psInvoke = suiteId
      ? `& $node $dispatch suite-cmd --suite "${suiteId}" -- @args`
      : '& $node $dispatch @args';
    const ps1 = [
      `# ${PEER_STUB_MARKER} suite=${suiteId || 'switchframe'}`,
      '$ErrorActionPreference = "Stop"',
      `$node = "${nodeExe.replaceAll('"', '`"')}"`,
      `$dispatch = "${dispatchPath.replaceAll('"', '`"')}"`,
      psInvoke,
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n');
    replaceFile(ps1Path, Buffer.from(ps1, 'utf8'));
    const cmdPath = join(binDir, `${cmdName}.cmd`);
    const cmdInvoke = suiteId
      ? `"${nodeExe}" "${dispatchPath}" suite-cmd --suite "${suiteId}" -- %*`
      : `"${nodeExe}" "${dispatchPath}" %*`;
    const cmd = `@echo off\r\n@rem ${PEER_STUB_MARKER} suite=${suiteId || 'switchframe'}\r\n${cmdInvoke}\r\n`;
    replaceFile(cmdPath, Buffer.from(cmd, 'utf8'));
    written.push(cmdPath, ps1Path);
  } else {
    const shPath = join(binDir, cmdName);
    const shInvoke = suiteId
      ? `exec ${posixShellQuote(nodeExe)} ${posixShellQuote(dispatchPath)} suite-cmd --suite ${posixShellQuote(suiteId)} -- "$@"`
      : `exec ${posixShellQuote(nodeExe)} ${posixShellQuote(dispatchPath)} "$@"`;
    const sh = `#!/bin/sh\n# ${PEER_STUB_MARKER} suite=${suiteId || 'switchframe'}\n${shInvoke}\n`;
    replaceFile(shPath, Buffer.from(sh, 'utf8'));
    try { chmodSync(shPath, 0o755); } catch {}
    written.push(shPath);
  }
  return written;
}

export function ensureSharedBinOnUserPath(binDir) {
  if (process.platform !== 'win32') {
    return { registered: false, platform: process.platform, binDir };
  }
  const normTarget = normalizeLocalPath(binDir);
  const ps = `
    $ErrorActionPreference = 'Stop'
    $target = '${normTarget.replaceAll("'", "''")}'
    $cur = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($cur) { $parts = @($cur -split ';' | Where-Object { $_ -and $_.Trim().Length -gt 0 }) }
    $exists = $false
    foreach ($p in $parts) {
      if ($p.Trim().TrimEnd('\\').Equals($target.TrimEnd('\\'), [StringComparison]::OrdinalIgnoreCase)) { $exists = $true; break }
    }
    if (-not $exists) {
      $next = (@($target) + $parts) -join ';'
      [Environment]::SetEnvironmentVariable('Path', $next, 'User')
      Write-Output 'ADDED'
    } else {
      Write-Output 'ALREADY_PRESENT'
    }
  `;
  const psExe = join(process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  const r = spawnSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
    env: buildMinimalEnv({ extraPath: [dirname(psExe)] }),
    windowsHide: true,
    shell: false,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (r.error || r.status !== 0) {
    return { registered: false, error: (r.stderr || r.stdout || r.error?.message || 'PATH update failed').trim(), binDir: normTarget };
  }
  return { registered: true, event: (r.stdout || '').trim() || 'OK', binDir: normTarget };
}

// Reconciles the single shared peer `bin/` directory (`%LOCALAPPDATA%\.aperture\bin` on Windows)
// where `switchframe` lives as a peer to each active suite's root command (e.g. `aperture`, `citadel`).
// If two suites claim the same binstub name (or reserved `switchframe`), Switchframe balks and
// rejects the colliding stub(s) with explicit `commandNamespaces` remediation options.
export function syncSharedPeerBin(rootInput, cfg, nodeExe = process.execPath, { appliedState = null, registerUserPath = null } = {}) {
  const root = normalizeLocalPath(rootInput);
  const binDir = ensureDir(sharedBinDir(root));
  const dispatchPath = join(root, 'bin', 'dispatch.mjs');
  const policies = activeSuitePolicies(cfg, appliedState);
  const namespaces = cfg.commandNamespaces || {};

  // Group suites by their effective peer command name so collisions fail closed before writing.
  const claims = new Map(); // cmdName -> [{ suiteId, baseCommand, namespace }]
  for (const sid of Object.keys(policies).sort()) {
    const suiteDir = resolveSuiteDir(root, sid, policies[sid]);
    let snap = null;
    try { snap = readInstalledSuiteSlot(suiteDir); } catch { continue; }
    const baseCommand = (snap?.format === 'suite-v1' && snap.rootCommand) ? snap.rootCommand : sid;
    const ns = namespaces[sid] || null;
    const effective = ns ? `${ns}-${baseCommand}` : baseCommand;
    if (!claims.has(effective)) claims.set(effective, []);
    claims.get(effective).push({ suiteId: sid, baseCommand, namespace: ns });
  }

  const conflicts = [];
  const stubs = { switchframe: { suiteId: 'switchframe', command: 'switchframe' } };
  const expectedFiles = new Set();

  for (const f of writeManagedPeerStub(binDir, 'switchframe', nodeExe, dispatchPath, null)) {
    expectedFiles.add(f.toLowerCase());
  }

  for (const [cmdName, claimants] of claims.entries()) {
    if (cmdName === 'switchframe') {
      conflicts.push({
        kind: 'reserved-command',
        command: cmdName,
        suites: claimants.map(c => c.suiteId),
        remediation: `Command "${cmdName}" is reserved for Switchframe itself. Namespace the suite in config.json via "commandNamespaces": { "${claimants[0].suiteId}": "<prefix>" }.`,
      });
      continue;
    }
    if (claimants.length > 1) {
      const sids = claimants.map(c => c.suiteId);
      const nsExample = Object.fromEntries(sids.map(s => [s, s]));
      conflicts.push({
        kind: 'binstub-collision',
        command: cmdName,
        suites: sids,
        remediation: `Multiple suites claim binstub "${cmdName}" (${sids.join(', ')}). Rejecting colliding stub; namespace one or both in config.json via "commandNamespaces": ${JSON.stringify(nsExample)}.`,
      });
      continue;
    }
    const { suiteId } = claimants[0];
    stubs[cmdName] = { suiteId, command: cmdName };
    for (const f of writeManagedPeerStub(binDir, cmdName, nodeExe, dispatchPath, suiteId)) {
      expectedFiles.add(f.toLowerCase());
    }
  }

  // Prune stale Switchframe-managed peer stubs for withdrawn/renamed suites without touching foreign files.
  const pruned = [];
  if (existsSync(binDir)) {
    for (const name of readdirSync(binDir)) {
      const full = join(binDir, name);
      if (expectedFiles.has(full.toLowerCase())) continue;
      try {
        const st = lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) continue;
        const head = readFileSync(full, 'utf8');
        if (head.includes(PEER_STUB_MARKER)) {
          rmSync(full, { force: true });
          pruned.push(name);
        }
      } catch { /* Ignore unreadable entries. */ }
    }
  }

  let pathResult = { registered: false, skipped: true, binDir };
  const isDefaultInstall = (() => {
    try { return normalizeLocalPath(root).toLowerCase() === normalizeLocalPath(defaultRoot()).toLowerCase(); }
    catch { return false; }
  })();
  const shouldRegister = registerUserPath === true
    || (registerUserPath === null && cfg.registerPath !== false && isDefaultInstall);
  if (shouldRegister) {
    pathResult = ensureSharedBinOnUserPath(binDir);
  }

  return {
    ok: conflicts.length === 0,
    binDir,
    stubs,
    conflicts,
    pruned,
    pathRegistration: pathResult,
  };
}

function writeSuiteStubs(root, suiteId, policy, nodeExe) {
  const suiteDir = ensureDir(resolveSuiteDir(root, suiteId, policy));
  writeSuiteCommandStub(root, suiteDir, suiteId, suiteId, nodeExe, 'suite-cmd');
  return suiteDir;
}

function stageManagerFiles(root, versionId, commit, filesMap) {
  const names = Object.keys(filesMap).sort();
  // Require only the universal core runtime files so switching back to an older
  // compatible release (whose own runtime-files.json omits newer optional modules) succeeds.
  for (const required of CORE_RUNTIME_FILES) {
    if (!filesMap[required]) throw new Error(`Missing required manager file: ${required}`);
  }
  const hashes = {};
  for (const name of names) {
    if (!/^[a-z0-9._-]+\.mjs$/u.test(name)) throw new Error(`Invalid runtime module name: ${name}`);
    hashes[name] = digest(filesMap[name]);
  }
  const manifest = { format: 1, version: versionId, commit: commit ?? null, files: hashes };
  const { slotDir } = installImmutableSlot(join(root, 'versions'), versionId, pending => {
    for (const name of names) {
      writeFileSync(join(pending, name), filesMap[name], { flag: 'wx' });
    }
    writeFileSync(join(pending, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  });
  verifyManagerSlot(slotDir);
  return { slotDir, manifest };
}

export function selfCheck(root) {
  const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
  assertLedgerCompatible(root);
  readGateLedger(root);
  const probePath = join(root, `.selfcheck-${process.pid}.json`);
  const nonce = `${process.pid}-${Date.now()}`;
  try {
    writeJson(probePath, { nonce });
    const back = readJson(probePath, 4096);
    if (back.nonce !== nonce) throw new Error('Storage readback mismatch');
  } finally {
    rmSync(probePath, { force: true });
  }
  return { event: 'self-check-ok', suites: Object.keys(cfg.suites), cadenceMinutes: cfg.cadenceMinutes, features: [...MANAGER_FEATURES] };
}

function xmlEscape(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function resolveWindowsTaskUserId() {
  const user = process.env.USERNAME || '';
  const dom = process.env.USERDOMAIN || '';
  return dom && user ? `${dom}\\${user}` : user;
}

export function buildWindowsTaskXml({
  command = 'conhost.exe',
  args,
  userId = resolveWindowsTaskUserId(),
  includeRepeat = true,
  repeatMinutes = 30,
  includeLogon = true,
  executionTimeLimit = 'PT0S',
  restartOnFailure = true,
  priority = 4,
}) {
  const startBoundary = new Date(Date.now() + Math.max(1, repeatMinutes) * 60_000).toISOString().slice(0, 19) + 'Z';
  const triggers = [];
  if (includeRepeat) {
    triggers.push(`    <TimeTrigger>
      <Repetition>
        <Interval>PT${Math.max(1, Math.round(repeatMinutes))}M</Interval>
        <Duration>P365D</Duration>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${xmlEscape(startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>`);
  }
  if (includeLogon) {
    triggers.push(`    <LogonTrigger>
      <Enabled>true</Enabled>${userId ? `\n      <UserId>${xmlEscape(userId)}</UserId>` : ''}
    </LogonTrigger>`);
  }
  const restartBlock = restartOnFailure
    ? `\n    <RestartOnFailure>\n      <Interval>PT1M</Interval>\n      <Count>3</Count>\n    </RestartOnFailure>`
    : '';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Aperture Switchframe user task</Description>
  </RegistrationInfo>
  <Triggers>
${triggers.join('\n')}
  </Triggers>
  <Principals>
    <Principal id="Author">${userId ? `\n      <UserId>${xmlEscape(userId)}</UserId>` : ''}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>${xmlEscape(executionTimeLimit)}</ExecutionTimeLimit>
    <Priority>${priority}</Priority>${restartBlock}
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(command)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function registerTaskXmlWithSchtasks(root, taskName, xmlContent) {
  ensureDir(root);
  const xmlPath = join(root, `.task-${process.pid}-${Date.now().toString(36)}.xml`);
  // UTF-16LE with BOM is required by schtasks.exe /Create /XML.
  const bom = Buffer.from([0xff, 0xfe]);
  writeFileSync(xmlPath, Buffer.concat([bom, Buffer.from(xmlContent, 'utf16le')]));
  try {
    return spawnSync('schtasks.exe', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F'], {
      env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000,
    });
  } finally {
    rmSync(xmlPath, { force: true });
  }
}

function registerFallbackNoUacTask(root, taskName, cadenceMinutes, nodeExe, taskMode) {
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const commandArg = taskMode === 'reconcile' ? 'reconcile' : 'supervisor';
  const watchdogMins = taskMode === 'reconcile' ? cadenceMinutes : 30;
  const taskArgs = `--headless "${nodeExe}" "${dispatch}" ${commandArg}`;
  const xml = buildWindowsTaskXml({
    args: taskArgs,
    includeRepeat: true,
    repeatMinutes: watchdogMins,
    includeLogon: false,
    executionTimeLimit: taskMode === 'reconcile' ? 'PT5M' : 'PT0S',
    restartOnFailure: false,
    priority: 4,
  });
  const r = registerTaskXmlWithSchtasks(root, taskName, xml);
  if (r.error || r.status !== 0) {
    throw new Error(`Fallback non-UAC task registration failed (${r.error?.code ?? r.status}): ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  }
  const cmdLine = `conhost.exe ${taskArgs}`;
  const regRes = spawnSync('reg.exe', [
    'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', taskName, '/t', 'REG_SZ', '/d', cmdLine, '/f',
  ], { env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 5000 });
  if (regRes.error || regRes.status !== 0) {
    throw new Error(`Fallback HKCU Run key registration failed (${regRes.error?.code ?? regRes.status}): ${(regRes.stderr || regRes.stdout || regRes.error?.message || '').trim()}`);
  }
  return { registered: true, taskName, taskMode, runLevel: 'Limited', logonType: 'Interactive', mode: 'fallback-no-uac', state: 'Ready' };
}

// Registers ONE non-elevated (RunLevel=Limited, InteractiveToken) Scheduled Task pointing to the
// stable outer launcher via native schtasks.exe /Create /XML (~100ms, zero PowerShell CIM cold start).
// Only explicit user-invoked bootstrap may prompt UAC once if AtLogOn requires elevation; silent updates never trigger UAC.
function registerWindowsTask(root, taskName, cadenceMinutes, nodeExe, { taskMode = 'supervisor', allowUac = true, attended = true } = {}) {
  if (process.platform !== 'win32') return { registered: false, reason: 'non-windows' };
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const commandArg = taskMode === 'reconcile' ? 'reconcile' : 'supervisor';
  const watchdogMins = taskMode === 'reconcile' ? cadenceMinutes : 30;
  const xml = buildWindowsTaskXml({
    args: `--headless "${nodeExe}" "${dispatch}" ${commandArg}`,
    includeRepeat: true,
    repeatMinutes: watchdogMins,
    includeLogon: true,
    executionTimeLimit: taskMode === 'reconcile' ? 'PT5M' : 'PT0S',
    restartOnFailure: true,
    priority: 4,
  });
  const r = registerTaskXmlWithSchtasks(root, taskName, xml);
  if (!r.error && r.status === 0) {
    return { registered: true, taskName, taskMode, runLevel: 'Limited', logonType: 'Interactive', state: 'Ready' };
  }
  const errText = (r.stderr || r.stdout || r.error?.message || '').trim();
  const isAccessDenied = /access is denied|0x80070005|permission/iu.test(errText);
  if (isAccessDenied && allowUac && attended) {
    // One-time bounded UAC prompt strictly to register the RunLevel=Limited task via schtasks.exe /XML.
    const xmlPath = join(root, `.uac-task-${process.pid}.xml`);
    const bom = Buffer.from([0xff, 0xfe]);
    writeFileSync(xmlPath, Buffer.concat([bom, Buffer.from(xml, 'utf16le')]));
    try {
      const escXml = xmlPath.replaceAll('"', '\\"').replaceAll("'", "''");
      const escTn = taskName.replaceAll('"', '\\"').replaceAll("'", "''");
      const argLine = `/Create /TN "${escTn}" /XML "${escXml}" /F`;
      const launcher = `$p = Start-Process -FilePath 'schtasks.exe' -Verb RunAs -Wait -PassThru -ArgumentList '${argLine}'; exit $p.ExitCode`;
      const u = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', launcher], {
        env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 120_000,
      });
      if (!u.error && u.status === 0) {
        return { registered: true, taskName, taskMode, runLevel: 'Limited', logonType: 'Interactive', uacUsed: true, state: 'Ready' };
      }
    } finally {
      rmSync(xmlPath, { force: true });
    }
  }
  if (isAccessDenied) {
    return registerFallbackNoUacTask(root, taskName, cadenceMinutes, nodeExe, taskMode);
  }
  throw new Error(`Scheduled task registration failed (${r.error?.code ?? r.status}): ${errText}`);
}

export function unregisterWindowsTask(taskName) {
  if (process.platform !== 'win32') return { removed: false };
  if (!TASK_NAME_RE.test(taskName)) throw new Error(`Invalid taskName: ${taskName}`);
  const env = buildMinimalEnv();
  // Remove optional HKCU Run fallback entry quickly via reg.exe (avoids slow cold PowerShell startup per suite).
  spawnSync('reg.exe', [
    'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', taskName, '/f',
  ], { env, windowsHide: true, shell: false, encoding: 'utf8', timeout: 5000 });

  const q = spawnSync('schtasks.exe', ['/Query', '/TN', taskName], { env, windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000 });
  if (q.status !== 0) return { removed: false };
  spawnSync('schtasks.exe', ['/End', '/TN', taskName], { env, windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000 });
  const d = spawnSync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], { env, windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000 });
  if (d.error || d.status !== 0) throw new Error(`Failed to remove task ${taskName}: ${(d.stderr || '').trim()}`);
  return { removed: true };
}

function resolveProductCandidate(root, productPolicy, currentManager, { attended = false, remediate } = {}) {
  if (!productPolicy) return null;
  if (productPolicy.mode === 'local-folder') {
    const dir = existsSync(join(productPolicy.folder, 'runtime', 'cli.mjs'))
      ? join(productPolicy.folder, 'runtime')
      : productPolicy.folder;
    let moduleNames = RUNTIME_FILES;
    const rfPath = join(dir, 'runtime-files.json');
    if (existsSync(rfPath)) {
      const parsed = JSON.parse(readRegular(rfPath, 8192).toString('utf8'));
      if (Array.isArray(parsed) && parsed.every(n => typeof n === 'string' && /^[a-z0-9._-]+\.mjs$/u.test(n))) {
        moduleNames = parsed;
      }
    }
    const filesMap = {};
    for (const name of moduleNames) filesMap[name] = readRegular(join(dir, name), FILE_LIMIT);
    const version = buildVersionId(filesMap);
    return { version, commit: null, filesMap, source: dir };
  }
  const storeDir = join(root, 'sources', 'product');
  let commit;
  if (productPolicy.mode === 'git-main') {
    commit = fetchBranch(storeDir, productPolicy.repo, productPolicy.branch, { attended, remediate });
  } else {
    const pinStore = join(root, 'sources', 'pin-product');
    const pinCommit = fetchBranch(pinStore, productPolicy.pin.repo, productPolicy.pin.branch, { attended, remediate });
    const pinText = readCommittedFile(pinStore, pinCommit, productPolicy.pin.file, 128).toString('utf8').trim();
    if (!OID_RE.test(pinText)) throw new Error(`Invalid product pin commit in ${productPolicy.pin.file}`);
    commit = fetchCommit(storeDir, productPolicy.repo, pinText, { attended, remediate });
  }
  const version = `git-${commit.slice(0, 12)}`;
  if (currentManager && currentManager.version === version && currentManager.commit === commit) {
    return { unchanged: true, version, commit, source: productPolicy.repo };
  }
  // Support dynamic runtime-files.json discovery for future modules while staying compatible with 5 core files.
  let moduleNames = RUNTIME_FILES;
  if (hasCommittedFile(storeDir, commit, 'runtime/runtime-files.json')) {
    const parsed = JSON.parse(readCommittedFile(storeDir, commit, 'runtime/runtime-files.json', 8192).toString('utf8'));
    if (Array.isArray(parsed) && parsed.every(n => typeof n === 'string' && /^[a-z0-9._-]+\.mjs$/u.test(n))) {
      moduleNames = parsed;
    }
  }
  const filesMap = {};
  for (const name of moduleNames) {
    filesMap[name] = readCommittedFile(storeDir, commit, `runtime/${name}`, FILE_LIMIT);
  }
  return { version, commit, filesMap, source: productPolicy.repo };
}

function readFolderFootprint(folder) {
  ensureDir(folder);
  const suiteJsonPath = join(folder, 'suite.json');
  if (lstatSync(suiteJsonPath, { throwIfNoEntry: false })) {
    const suiteBytes = readRegular(suiteJsonPath, FILE_LIMIT);
    const loadRelFile = (rel, optional) => {
      const full = resolveContainedPath(folder, rel);
      if (!existsSync(full)) {
        if (optional) return null;
        throw new Error(`Missing manifest file in local footprint: ${rel}`);
      }
      return readRegular(full, MANIFEST_LIMIT);
    };
    const decoded = decodeSuiteManifest(suiteBytes, loadRelFile);
    const loadArtifact = rel => readFileSync(resolveContainedPath(folder, rel));
    return { waiting: false, footprint: decoded, loadArtifact, commit: null, source: folder };
  }
  const file = join(folder, 'catalog.json');
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    return { waiting: true, folder };
  }
  const bytes = readRegular(file, CATALOG_LIMIT);
  return { waiting: false, footprint: decodeFootprint(bytes, folder), commit: null, source: folder };
}

function readGitFootprint(storeDir, commit) {
  if (hasCommittedFile(storeDir, commit, 'suite.json')) {
    const suiteBytes = readCommittedFile(storeDir, commit, 'suite.json', FILE_LIMIT);
    const loadRelFile = (rel, optional) => {
      if (!hasCommittedFile(storeDir, commit, rel)) {
        if (optional) return null;
        throw new Error(`Missing committed manifest file: ${rel}`);
      }
      return readCommittedFile(storeDir, commit, rel, MANIFEST_LIMIT);
    };
    const decoded = decodeSuiteManifest(suiteBytes, loadRelFile);
    const loadArtifact = rel => readCommittedFile(storeDir, commit, rel, 64 * 1024 * 1024);
    return { waiting: false, footprint: decoded, loadArtifact, commit };
  }
  const bytes = readCommittedFile(storeDir, commit, 'catalog.json', CATALOG_LIMIT);
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (parsed?.format === 'catalog-set-v1') {
    const tmp = mkdtempSync(join(storeDir, '.git-fp-'));
    try {
      mkdirSync(join(tmp, 'objects'));
      for (const id of Object.values(parsed.files || {})) {
        if (typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id)) {
          const objBytes = readCommittedFile(storeDir, commit, `objects/${id}.json`, CATALOG_LIMIT);
          writeFileSync(join(tmp, 'objects', `${id}.json`), objBytes, { flag: 'wx' });
        }
      }
      return { waiting: false, footprint: decodeFootprint(bytes, tmp), commit };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { waiting: false, footprint: decodeFootprint(bytes, storeDir), commit };
}

function resolveSuiteCandidate(root, suiteId, policy, before, { attended = false, remediate } = {}) {
  const suiteDir = resolveSuiteDir(root, suiteId, policy);
  if (policy.mode === 'local-dev') {
    const folder = policy.folder ?? join(suiteDir, 'staging');
    return readFolderFootprint(folder);
  }
  if (policy.mode === 'local-folder') {
    return readFolderFootprint(policy.folder);
  }
  const suiteStore = join(root, 'sources', `suite-${suiteId}`);
  if (policy.mode === 'git-main') {
    const commit = fetchBranch(suiteStore, policy.repo, policy.branch, { attended, remediate });
    if (before && before.commit === commit) return { unchanged: true, commit, source: policy.repo };
    return { ...readGitFootprint(suiteStore, commit), source: policy.repo };
  }
  if (policy.mode === 'git-pin') {
    const pinStore = join(root, 'sources', `pin-${suiteId}`);
    const pinBranchCommit = fetchBranch(pinStore, policy.pin.repo, policy.pin.branch, { attended, remediate });
    if (before && before.pinCommit === pinBranchCommit) {
      return { unchanged: true, commit: before.commit, pinCommit: pinBranchCommit, source: policy.repo };
    }
    const pinRaw = readCommittedFile(pinStore, pinBranchCommit, policy.pin.file, 128).toString('utf8').trim();
    if (!OID_RE.test(pinRaw)) throw new Error(`Invalid suite pin in ${policy.pin.file}: expected 40-char commit SHA`);
    const commit = fetchCommit(suiteStore, policy.repo, pinRaw, { attended, remediate });
    if (before && before.commit === commit) {
      return { unchanged: true, commit, pinCommit: pinBranchCommit, source: policy.repo };
    }
    return { ...readGitFootprint(suiteStore, commit), pinCommit: pinBranchCommit, source: policy.repo };
  }
  if (policy.mode === 'local-pin') {
    const checkout = policy.pinCheckout;
    let pinRaw;
    let pinRefCommit = null;
    if (policy.readWorkingTree) {
      pinRaw = readRegular(join(checkout, ...policy.pinFile.split('/')), 128).toString('utf8').trim();
    } else {
      const refSpec = policy.pinBranch === 'HEAD' ? 'HEAD^{commit}' : `refs/heads/${policy.pinBranch}^{commit}`;
      pinRefCommit = resolveLocalCheckoutRef(checkout, refSpec);
      if (before && before.pinCommit === pinRefCommit) {
        return { unchanged: true, commit: before.commit, pinCommit: pinRefCommit, source: policy.repo };
      }
      pinRaw = readCommittedFile(checkout, pinRefCommit, policy.pinFile, 128).toString('utf8').trim();
    }
    if (!OID_RE.test(pinRaw)) throw new Error(`Invalid suite pin in ${policy.pinFile}: expected 40-char commit SHA`);
    const commit = fetchCommit(suiteStore, policy.repo, pinRaw, { attended, remediate });
    if (before && before.commit === commit) {
      return { unchanged: true, commit, pinCommit: pinRefCommit, source: policy.repo };
    }
    return { ...readGitFootprint(suiteStore, commit), pinCommit: pinRefCommit, source: policy.repo };
  }
  throw new Error(`Unsupported suite mode: ${policy.mode}`);
}

async function installSuiteFootprint(root, cfg, suiteId, candidate, policy, managerVersion, before, { stageOnly = false, deferLedgerWrite = false } = {}) {
  const suiteDir = ensureDir(resolveSuiteDir(root, suiteId, policy));
  const fp = candidate.footprint;
  const nextGeneration = (before?.generation ?? 0) + 1;
  const tPrepareStart = performance.now();

  if (fp.format === 'suite-v1') {
    const prov = await provisionSuiteEnvironments(root, cfg, fp, candidate.loadArtifact);
    const { slotDir } = installImmutableSlot(join(suiteDir, 'v'), fp.shortSlotId, pending => {
      writeFileSync(join(pending, 'suite.json'), fp.suiteBytes, { flag: 'wx' });
      for (const [rel, bytes] of fp.manifestBlobs) {
        const dest = resolveContainedPath(pending, rel);
        ensureDir(dirname(dest));
        writeFileSync(dest, bytes, { flag: 'wx' });
      }
      for (const [rel, expectedSha] of Object.entries(fp.slotFiles)) {
        const bytes = candidate.loadArtifact(rel);
        const actualSha = digest(bytes);
        if (actualSha !== expectedSha) {
          throw new Error(`Suite file SHA-256 mismatch for ${rel}: expected ${expectedSha}, got ${actualSha}`);
        }
        const dest = resolveContainedPath(pending, rel);
        ensureDir(dirname(dest));
        writeFileSync(dest, bytes, { flag: 'wx' });
      }
      linkSlotEnvironments(pending, fp, prov.envDirs);
      writeFileSync(join(pending, 'metadata.json'), `${JSON.stringify({
        format: 'suite-v1',
        suiteId,
        slotId: fp.shortSlotId,
        revision: fp.revision,
        commit: candidate.commit ?? null,
        pinCommit: candidate.pinCommit ?? null,
        policy: policy.mode,
        installedByManager: managerVersion,
        envDirs: prov.envDirs,
        blobShas: prov.blobShas,
        installedAt: new Date().toISOString(),
      }, null, 2)}\n`, { flag: 'wx' });
    });

    const prepareMs = Math.round(performance.now() - tPrepareStart);

    // Check explicit sequenced gates: routine updates (zero unmet gates) activate immediately.
    // Releases with unmet gates remain staged in the verified immutable slot until released!
    const ledger = readGateLedger(root);
    const unmetGates = unmetGatesForSuite(ledger, suiteId, fp.gates || []);
    if (unmetGates.length > 0 || stageOnly) {
      const pendingGateRecord = unmetGates.length > 0
        ? {
            suiteId,
            slotId: fp.shortSlotId,
            revision: fp.revision,
            commit: candidate.commit ?? null,
            pinCommit: candidate.pinCommit ?? null,
            policy: policy.mode,
            source: policy.repo || policy.folder || null,
            envDirs: prov.envDirs,
            blobShas: prov.blobShas,
            fileCount: Object.keys(fp.slotFiles).length + fp.manifestBlobs.size + 1,
            depStats: prov.stats,
            managerVersion,
            stagedForLoadout: Boolean(stageOnly),
            queuedAt: new Date().toISOString(),
            gates: unmetGates,
          }
        : null;
      if (pendingGateRecord && !deferLedgerWrite) {
        ledger.pending[suiteId] = pendingGateRecord;
        writeGateLedger(root, ledger);
      }
      return {
        gated: unmetGates.length > 0,
        stagedOnly: Boolean(stageOnly),
        pendingGateRecord,
        slotDir,
        pointer: null,
        pendingGates: unmetGates,
        revision: fp.revision,
        slotId: fp.shortSlotId,
        commit: candidate.commit ?? null,
        pinCommit: candidate.pinCommit ?? null,
        envDirs: prov.envDirs,
        blobShas: prov.blobShas,
        prepareMs,
        activateMs: 0,
        fileCount: Object.keys(fp.slotFiles).length + fp.manifestBlobs.size + 1,
        depStats: prov.stats,
      };
    }

    // Ensure stable outer command stubs exist for every declared public command (created right before activation).
    for (const app of fp.apps) {
      if (app.kind === 'command') {
        for (const cmdName of app.commands) {
          writeSuiteCommandStub(root, suiteDir, suiteId, cmdName, process.execPath, 'run-app');
        }
      }
    }

    const tActivateStart = performance.now();
    const beforePtr = existsSync(join(suiteDir, 'current.json')) ? readJson(join(suiteDir, 'current.json'), 16384) : null;
    const pointer = {
      format: 'suite-v1',
      slotLayout: 'v',
      suiteId,
      generation: nextGeneration,
      slotId: fp.shortSlotId,
      revision: fp.revision,
      previousSlotId: before?.shortSlotId ?? (before?.revision ? before.revision.slice(0, 16) : null),
      previousRevision: before?.revision ?? null,
      activatedSlots: buildActivatedSlotsHistory(beforePtr, fp.shortSlotId),
      commit: candidate.commit ?? null,
      pinCommit: candidate.pinCommit ?? null,
      policy: policy.mode,
      installedByManager: managerVersion,
      envDirs: prov.envDirs,
      selectedAt: new Date().toISOString(),
    };
    writeJson(join(suiteDir, 'current.json'), pointer);
    const verified = readInstalledSuiteSlot(suiteDir);
    if (!verified || verified.revision !== fp.revision) throw new Error(`Suite verification failed for ${suiteId}`);
    // Clear any obsolete pending gated release now that an ungated/satisfied release activated cleanly.
    clearPendingGateForSuite(root, suiteId);
    const activateMs = Math.round(performance.now() - tActivateStart);
    return {
      gated: false,
      slotDir,
      pointer,
      prepareMs,
      activateMs,
      fileCount: Object.keys(fp.slotFiles).length + fp.manifestBlobs.size + 1,
      depStats: prov.stats,
    };
  }

  // Legacy catalog-v1 / catalog-set-v1 slot installation (backward compatible with existing pilot suites).
  const { slotDir } = installImmutableSlot(join(suiteDir, 'versions'), fp.revision, pending => {
    if (fp.objects) {
      const objDir = join(pending, 'objects');
      mkdirSync(objDir);
      for (const [id, bytes] of fp.objects) {
        writeFileSync(join(objDir, `${id}.json`), bytes, { flag: 'wx' });
      }
    }
    writeFileSync(join(pending, 'catalog.json'), fp.bytes, { flag: 'wx' });
    writeFileSync(join(pending, 'metadata.json'), `${JSON.stringify({
      suiteId,
      revision: fp.revision,
      commit: candidate.commit ?? null,
      pinCommit: candidate.pinCommit ?? null,
      policy: policy.mode,
      installedByManager: managerVersion,
      installedAt: new Date().toISOString(),
    }, null, 2)}\n`, { flag: 'wx' });
  });
  const prepareMs = Math.round(performance.now() - tPrepareStart);
  const tActivateStart = performance.now();
  const pointer = {
    format: 1,
    suiteId,
    generation: nextGeneration,
    revision: fp.revision,
    commit: candidate.commit ?? null,
    pinCommit: candidate.pinCommit ?? null,
    policy: policy.mode,
    installedByManager: managerVersion,
    selectedAt: new Date().toISOString(),
  };
  writeJson(join(suiteDir, 'current.json'), pointer);
  const verified = readInstalledSuiteSlot(suiteDir);
  if (!verified || verified.revision !== fp.revision) throw new Error(`Suite verification failed for ${suiteId}`);
  clearPendingGateForSuite(root, suiteId);
  const activateMs = Math.round(performance.now() - tActivateStart);
  return { gated: false, slotDir, pointer, prepareMs, activateMs, fileCount: 2 + (fp.objects?.size ?? 0), depStats: null };
}

export async function bootstrap(configPath, rootInput, { registerSchedule = true, allowUac = true, versionLabel = null, attended = true, remediate } = {}) {
  const root = normalizeLocalPath(rootInput);
  const cfg = validateConfig(readJson(normalizeLocalPath(configPath), FILE_LIMIT));
  ensureDir(root);
  const nodeExe = process.execPath;

  // Materialize explicit flat per-suite installRoot paths into config.json so suites live outside switchframe\
  // (e.g. %LOCALAPPDATA%\<suiteId>) and every later command resolves the exact same path.
  for (const [id, policy] of Object.entries(cfg.suites)) {
    if (!policy.installRoot) {
      policy.installRoot = defaultSuiteInstallRoot(root, id);
    }
  }

  const srcDir = dirname(fileURLToPath(import.meta.url));
  const filesMap = {};
  for (const name of RUNTIME_FILES) filesMap[name] = readRegular(join(srcDir, name), FILE_LIMIT);
  const versionId = versionLabel || buildVersionId(filesMap);

  const { slotDir } = stageManagerFiles(root, versionId, null, filesMap);
  writeStableEntryStubs(root, nodeExe);
  writeJson(join(root, 'config.json'), cfg);
  writeJson(join(root, 'current-manager.json'), {
    version: versionId,
    commit: null,
    slotPath: slotDir,
    selectedAt: new Date().toISOString(),
  });

  const stagingFolders = {};
  const suiteRoots = {};
  for (const [id, policy] of Object.entries(cfg.suites)) {
    const suiteDir = writeSuiteStubs(root, id, policy, nodeExe);
    suiteRoots[id] = suiteDir;
    if (policy.mode === 'local-dev') {
      const staging = ensureDir(policy.folder ?? join(suiteDir, 'staging'));
      stagingFolders[id] = staging;
    }
  }

  // Qualify storage under the installed manager slot with a clean minimal environment.
  const check = spawnSync(nodeExe, [join(slotDir, 'cli.mjs'), 'self-check', '--root', root], {
    cwd: root, env: buildMinimalEnv({ extraPath: [dirname(nodeExe)] }), windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000,
  });
  if (check.error || check.status !== 0) {
    throw new Error(`Initial manager self-check failed: ${(check.stderr || check.error?.message || '').trim()}`);
  }

  const initialReconcile = await reconcile(root, { managerVersion: versionId, managerSlot: slotDir }, { attended, remediate });
  let schedule;
  if (!registerSchedule) {
    schedule = { registered: false, skipped: true };
  } else if (process.platform === 'win32') {
    schedule = registerWindowsTask(root, cfg.taskName, cfg.cadenceMinutes, nodeExe, { taskMode: cfg.taskMode, allowUac, attended });
  } else if (process.platform === 'darwin') {
    schedule = registerLaunchdAgent(root, cfg.taskName, cfg.cadenceMinutes, nodeExe, { taskMode: cfg.taskMode });
  } else if (process.platform === 'linux') {
    schedule = registerSystemdUserService(root, cfg.taskName, cfg.cadenceMinutes, nodeExe, { taskMode: cfg.taskMode });
  } else {
    schedule = { registered: false, unsupportedPlatform: process.platform };
  }

  return {
    event: 'bootstrapped',
    root,
    managerVersion: initialReconcile.manager.activeVersion,
    entry: join(root, 'bin', 'switchframe.ps1'),
    suiteRoots,
    stagingFolders,
    schedule,
    reconcile: initialReconcile,
  };
}

export async function reconcile(rootInput, context, { attended = false, skipSelfUpdate = false, localOnly = false, onlySuite = null, inheritLock = false, remediate } = {}) {
  const root = normalizeLocalPath(rootInput);
  return withSingleFlightLock(join(root, '.reconcile.lock'), async () => {
    setBelowNormalPriority();
    const totalStart = performance.now();
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    recoverPendingReleases(root, cfg);
    // Validate Desired-State Ledger schema compatibility BEFORE flipping any suite selection!
    assertLedgerCompatible(root);
    const currentManager = readJson(join(root, 'current-manager.json'), 8192);
    const activeVersion = context?.managerVersion ?? currentManager.version;
    const now = new Date().toISOString();
    const prevState = existsSync(join(root, 'state.json')) ? readJson(join(root, 'state.json'), FILE_LIMIT) : null;

    let managerResult = localOnly && prevState?.manager ? prevState.manager : {
      event: 'unchanged',
      activeVersion,
      commit: currentManager.commit ?? null,
      checkedAt: now,
    };

    // Step 1: Product self-update (skipped during local-only file-watcher events or active rollback hold)
    let managerAttempted = false;
    const activeRollbackHold = currentManager?.rollbackHold?.active === true
      && currentManager.rollbackHold.heldVersion === currentManager.version;
    if (cfg.product && !skipSelfUpdate && activeRollbackHold) {
      managerResult = {
        event: 'rollback-held',
        activeVersion: currentManager.version,
        commit: currentManager.commit ?? null,
        heldFromVersion: currentManager.rollbackHold.rolledBackFrom ?? null,
        checkedAt: now,
      };
    } else if (cfg.product && !skipSelfUpdate && (!localOnly || cfg.product.mode === 'local-folder')) {
      managerAttempted = true;
      try {
        const prod = resolveProductCandidate(root, cfg.product, currentManager, { attended, remediate });
        if (prod && !prod.unchanged && prod.version !== currentManager.version) {
          const { slotDir } = stageManagerFiles(root, prod.version, prod.commit, prod.filesMap);
          const cleanEnv = buildMinimalEnv({ extraPath: [dirname(process.execPath)] });
          const check = spawnSync(process.execPath, [join(slotDir, 'cli.mjs'), 'self-check', '--root', root], {
            cwd: root, env: cleanEnv, windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000,
          });
          if (check.error || check.status !== 0) {
            throw new Error(`Incoming manager ${prod.version} self-check failed: ${(check.stderr || check.error?.message || '').trim()}`);
          }
          // Never downgrade to a manager lacking required active state support!
          const curLedger = readGateLedger(root);
          let checkInfo = null;
          try { checkInfo = JSON.parse((check.stdout || '').trim()); } catch {}
          const features = Array.isArray(checkInfo?.features) ? checkInfo.features : [];
          if (Object.keys(curLedger.pending).length > 0 && !features.includes('sequenced-gates')) {
            throw new Error(`Refusing manager transition to ${prod.version}: incoming manager lacks sequenced-gates support while gates are pending`);
          }
          if ((cfg.loadout || curLedger.pendingLoadout || existsSync(loadoutPointerPath(root))) && !features.includes('dynamic-loadout-v1')) {
            throw new Error(`Refusing manager transition to ${prod.version}: incoming manager lacks dynamic-loadout-v1 support while loadout state is active`);
          }
          writeJson(join(root, 'current-manager.json'), mergeVersionedState(currentManager, {
            version: prod.version,
            commit: prod.commit,
            slotPath: slotDir,
            previousVersion: currentManager.version,
            rollbackHold: null,
            selectedAt: new Date().toISOString(),
          }, { label: 'current-manager.json' }));
          // Release lock temporarily before handing off to newly active manager? No: pass --inner-handoff
          // or invoke directly without double-locking.
          const handoffArgs = [
            join(root, 'bin', 'dispatch.mjs'), 'reconcile', '--skip-self-update', '--unlocked',
            ...(attended ? ['--attended'] : []),
          ];
          const handoff = spawnSync(process.execPath, handoffArgs, {
            cwd: root,
            env: cleanEnv,
            stdio: attended ? ['inherit', 'pipe', 'inherit'] : 'pipe',
            windowsHide: !attended,
            shell: false,
            encoding: 'utf8',
            timeout: 120_000,
          });
          if (handoff.error || handoff.status !== 0) {
            throw new Error(`Handoff to ${prod.version} failed: ${(handoff.stderr || handoff.error?.message || '').trim()}`);
          }
          const delegated = JSON.parse(handoff.stdout.trim());
          delegated.manager = {
            event: 'updated',
            previousVersion: currentManager.version,
            activeVersion: prod.version,
            commit: prod.commit,
            checkedAt: now,
          };
          if (delegated.health && typeof delegated.health === 'object') {
            const effectiveProduct = cfg.product || currentManager?.rollbackHold?.savedProductPolicy || null;
            const prevRec = delegated.health.reconcile && typeof delegated.health.reconcile === 'object' ? delegated.health.reconcile : {};
            const hasRemainingPhaseErrors = prevRec.phaseErrors && Object.keys(prevRec.phaseErrors).length > 0;
            const hasRemainingSuiteFailures = delegated.health.suites && Object.values(delegated.health.suites).some(s => (s?.consecutiveFailures || 0) > 0);
            const hasRemainingErrors = hasRemainingPhaseErrors || hasRemainingSuiteFailures;
            delegated.health = {
              ...delegated.health,
              reconcile: {
                ...prevRec,
                lastAttemptAt: now,
                lastSuccessAt: hasRemainingErrors ? (prevRec.lastSuccessAt ?? null) : now,
                consecutiveFailures: hasRemainingErrors ? (prevRec.consecutiveFailures || 1) : 0,
                lastError: hasRemainingErrors ? (prevRec.lastError ?? null) : null,
              },
              manager: {
                ...(delegated.health.manager || {}),
                track: classifyReleaseTrack(effectiveProduct),
                branch: effectiveProduct?.branch ?? null,
                activeVersion: prod.version,
                commit: prod.commit ?? null,
                lastEvent: 'updated',
                lastSuccessAt: now,
                consecutiveFailures: 0,
                lastError: null,
              },
            };
          }
          writeJson(join(root, 'state.json'), delegated);
          return delegated;
        }
        managerResult = {
          event: 'unchanged',
          activeVersion: currentManager.version,
          commit: prod?.commit ?? currentManager.commit ?? null,
          checkedAt: now,
        };
      } catch (err) {
        if (attended && err.remediation) throw err;
        managerResult = {
          event: 'rejected',
          activeVersion: currentManager.version,
          commit: currentManager.commit ?? null,
          reason: err.message,
          checkedAt: now,
        };
      }
    }

    // Step 1.5: Tracked loadout evaluation (staging + membership gate).
    // Failures never wipe last-known-good applied loadout or block updates to enrolled suites.
    const appliedState = readAppliedLoadoutState(root);
    let loadoutResult = null;
    if (cfg.loadout) {
      if (appliedState.machineId && appliedState.machineId !== cfg.loadout.machineId) {
        loadoutResult = {
          event: 'rejected',
          reason: `Loadout machineId changed from "${appliedState.machineId}" to "${cfg.loadout.machineId}"; reset loadout state explicitly before retargeting`,
          checkedAt: now,
        };
      } else {
        // Guard against silent local policy retargeting of an already-applied tracked suite.
        let bindingMismatch = null;
        for (const sid of appliedState.appliedTrackedSuites) {
          const curPol = cfg.loadout.allowedSuites[sid];
          const prevHash = appliedState.bindings?.[sid];
          if (!curPol || (prevHash && suiteBindingDigest(curPol) !== prevHash)) {
            bindingMismatch = `Local policy binding for active tracked suite "${sid}" changed; withdraw and re-enroll it before retargeting`;
            break;
          }
        }
        if (bindingMismatch) {
          loadoutResult = { event: 'rejected', reason: bindingMismatch, checkedAt: now };
        } else if (!localOnly || cfg.loadout.source.mode === 'local-folder' || cfg.loadout.source.mode === 'sync-folder') {
          try {
            const src = cfg.loadout.source;
            let rawBytes;
            let sourceMeta;
            if (src.mode === 'git-main') {
              const store = join(root, 'sources', 'loadout');
              const commit = fetchBranch(store, src.repo, src.branch, { attended, remediate });
              rawBytes = readCommittedFile(store, commit, src.file, FILE_LIMIT);
              sourceMeta = { mode: 'git-main', repo: src.repo, branch: src.branch, file: src.file, commit };
            } else if (src.mode === 'sync-folder') {
              const sr = resolveSyncRoot({ configuredSyncRoot: src.syncRoot !== undefined ? src.syncRoot : (cfg.syncRoot !== undefined ? cfg.syncRoot : null) });
              if (!sr.path || !sr.found) {
                throw new Error(`Sync-folder loadout root is unavailable (source: ${sr.source || 'none'}, path: ${sr.path || 'unresolved'})`);
              }
              const full = resolveContainedPath(sr.path, src.file);
              if (!existsSync(full)) throw new Error(`Tracked loadout file not found in sync root: ${full}`);
              rawBytes = readRegular(full, FILE_LIMIT);
              sourceMeta = { mode: 'sync-folder', folder: sr.path, syncSource: sr.source, file: src.file, commit: null };
            } else {
              const full = resolveContainedPath(src.folder, src.file);
              if (!existsSync(full)) throw new Error(`Tracked loadout file not found: ${full}`);
              rawBytes = readRegular(full, FILE_LIMIT);
              sourceMeta = { mode: 'local-folder', folder: src.folder, file: src.file, commit: null };
            }
            const decoded = decodeTrackedLoadout(rawBytes, cfg.loadout.machineId);
            for (const sid of decoded.suites) {
              if (!Object.prototype.hasOwnProperty.call(cfg.loadout.allowedSuites, sid)) {
                throw new Error(`Tracked loadout requested disallowed suite "${sid}" (not declared in config.json loadout.allowedSuites)`);
              }
            }
            stageTrackedSourceDoc(root, decoded);

            const appliedSet = new Set(appliedState.appliedTrackedSuites);
            const candidateSet = new Set(decoded.suites);
            const add = decoded.suites.filter(s => !appliedSet.has(s));
            const remove = appliedState.appliedTrackedSuites.filter(s => !candidateSet.has(s));

            if (add.length === 0 && remove.length === 0) {
              const changed = appliedState.trackedNormalizedSha !== decoded.normalizedSha;
              // Pre-validate prospective merged snapshot size BEFORE advancing durable applied.json!
              const localResCheck = readEffectiveLocalOverrides(root, appliedState);
              const prospectiveSnap = resolveEffectiveLoadout({
                root,
                cfg,
                epoch: appliedState.epoch,
                appliedTrackedSuites: appliedState.appliedTrackedSuites,
                appliedPolicies: appliedState.appliedPolicies,
                trackedDoc: decoded,
                trackedSourceMeta: sourceMeta,
                localOverrides: localResCheck.overrides,
              });
              const prospectiveSize = Buffer.byteLength(`${JSON.stringify(prospectiveSnap, null, 2)}\n`, 'utf8');
              if (prospectiveSize > FILE_LIMIT) {
                throw new Error(`Merged effective-loadout.json would exceed ${FILE_LIMIT} byte limit (${prospectiveSize} bytes)`);
              }
              appliedState.machineId = cfg.loadout.machineId;
              appliedState.trackedNormalizedSha = decoded.normalizedSha;
              appliedState.trackedSourceMeta = sourceMeta;
              writeAppliedLoadoutState(root, appliedState);
              const ledger = readGateLedger(root);
              if (ledger.pendingLoadout) {
                ledger.pendingLoadout = null;
                writeGateLedger(root, ledger);
              }
              loadoutResult = {
                event: changed ? 'updated' : 'unchanged',
                machineId: cfg.loadout.machineId,
                epoch: appliedState.epoch,
                trackedNormalizedSha: decoded.normalizedSha,
                appliedTrackedSuites: appliedState.appliedTrackedSuites,
                checkedAt: now,
              };
            } else {
              // Membership change (add or remove): stage added suites behind an explicit loadout gate!
              const bindingsHash = computeLoadoutBindingsHash(cfg, decoded.suites);
              const sourceHash = loadoutSourceDigest(cfg.loadout.source, cfg);
              const loadoutRevision = digest(Buffer.from(JSON.stringify({
                machineId: cfg.loadout.machineId,
                epoch: appliedState.epoch,
                candidateSuites: decoded.suites,
                candidateTrackedSha: decoded.normalizedSha,
                bindingsHash,
                sourceHash,
              }), 'utf8'));

              const stagedAdditions = {};
              const deferredSuiteGates = {};
              for (const addId of add) {
                const addPol = cfg.loadout.allowedSuites[addId];
                const addDir = resolveSuiteDir(root, addId, addPol);
                let addBefore = null;
                try { addBefore = readInstalledSuiteSlot(addDir); } catch {}
                const addCand = resolveSuiteCandidate(root, addId, addPol, addBefore, { attended, remediate });
                if (addCand.waiting) {
                  throw new Error(`Proposed tracked suite "${addId}" is awaiting footprint in ${addCand.folder}`);
                }
                if (addCand.unchanged && addBefore) {
                  if (addBefore.format !== 'suite-v1') {
                    throw new Error(`Tracked loadout additions require suite-v1 format (got ${addBefore.format} for "${addId}")`);
                  }
                  stagedAdditions[addId] = {
                    suiteId: addId,
                    slotId: addBefore.shortSlotId,
                    revision: addBefore.revision,
                    commit: addBefore.commit ?? null,
                    pinCommit: addBefore.pinCommit ?? null,
                    envDirs: addBefore.envDirs ?? {},
                    pendingSuiteGates: [],
                  };
                } else {
                  if (addCand.footprint.format !== 'suite-v1') {
                    throw new Error(`Tracked loadout additions require suite-v1 format (got ${addCand.footprint.format} for "${addId}")`);
                  }
                  const staged = await installSuiteFootprint(root, cfg, addId, addCand, addPol, activeVersion, addBefore, {
                    stageOnly: true,
                    deferLedgerWrite: true,
                  });
                  if (staged.pendingGateRecord) deferredSuiteGates[addId] = staged.pendingGateRecord;
                  stagedAdditions[addId] = {
                    suiteId: addId,
                    slotId: staged.slotId,
                    revision: staged.revision,
                    commit: staged.commit ?? null,
                    pinCommit: staged.pinCommit ?? null,
                    envDirs: staged.envDirs ?? {},
                    pendingSuiteGates: staged.pendingGates || [],
                  };
                }
              }

              // Commit the pending loadout AND all matching staged suite gate records in ONE atomic ledger write!
              const ledger = readGateLedger(root);
              const prevPendingAddIds = new Set(ledger.pendingLoadout?.add || []);
              for (const oldAddId of prevPendingAddIds) {
                if (!add.includes(oldAddId) && ledger.pending[oldAddId]?.stagedForLoadout) {
                  delete ledger.pending[oldAddId];
                }
              }
              for (const [sid, gateRec] of Object.entries(deferredSuiteGates)) {
                ledger.pending[sid] = gateRec;
              }
              ledger.pendingLoadout = {
                kind: 'loadout',
                revision: loadoutRevision,
                machineId: cfg.loadout.machineId,
                epoch: appliedState.epoch,
                add,
                remove,
                candidateSuites: decoded.suites,
                candidateTrackedSha: decoded.normalizedSha,
                bindingsHash,
                sourceHash,
                sourceMeta,
                stagedAdditions,
                queuedAt: now,
              };
              writeGateLedger(root, ledger);
              loadoutResult = {
                event: 'gated',
                kind: 'loadout',
                revision: loadoutRevision,
                machineId: cfg.loadout.machineId,
                epoch: appliedState.epoch,
                add,
                remove,
                stagedAdditions,
                checkedAt: now,
              };
            }
          } catch (err) {
            if (attended && err.remediation) throw err;
            loadoutResult = {
              event: 'rejected',
              machineId: cfg.loadout.machineId,
              epoch: appliedState.epoch,
              appliedTrackedSuites: appliedState.appliedTrackedSuites,
              reason: err.message,
              checkedAt: now,
            };
          }
        }
      }
    }

    // Step 2: Reconcile enrolled suites (baseline + APPLIED tracked suites only; never unapproved candidates!)
    const enrolledPolicies = activeSuitePolicies(cfg, appliedState);
    const suiteResults = localOnly && prevState?.suites ? { ...prevState.suites } : {};
    const attemptedSuites = new Set();
    for (const [id, policy] of Object.entries(enrolledPolicies)) {
      if (onlySuite && id !== onlySuite) {
        if (prevState?.suites?.[id]) suiteResults[id] = prevState.suites[id];
        continue;
      }
      const isLocalSource = ['local-dev', 'local-folder', 'local-pin'].includes(policy.mode);
      if (localOnly && !isLocalSource) continue;
      attemptedSuites.add(id);
      const suiteDir = resolveSuiteDir(root, id, policy);
      let before = null;
      try { before = readInstalledSuiteSlot(suiteDir); } catch { /* Unverified state is not usable. */ }
      const tDownloadStart = performance.now();
      try {
        const candidate = resolveSuiteCandidate(root, id, policy, before, { attended, remediate });
        const downloadMs = Math.round(performance.now() - tDownloadStart);
        if (candidate.waiting) {
          suiteResults[id] = {
            event: 'awaiting-footprint',
            policy: policy.mode,
            installRoot: suiteDir,
            folder: candidate.folder,
            installedRevision: before?.revision ?? null,
            timingsMs: { download: downloadMs },
            checkedAt: now,
          };
          continue;
        }
        if (candidate.unchanged) {
          // If desired source matches the active revision (e.g. a pin reverted), clear any stale pending gate!
          clearPendingGateForSuite(root, id);
          suiteResults[id] = {
            event: 'unchanged',
            policy: policy.mode,
            installRoot: suiteDir,
            generation: before.generation ?? 1,
            revision: before.revision,
            commit: before.commit,
            installedByManager: before.installedByManager,
            timingsMs: { check: downloadMs },
            checkedAt: now,
          };
          continue;
        }
        const same = before && before.revision === candidate.footprint.revision && (before.commit ?? null) === (candidate.commit ?? null);
        if (same) {
          clearPendingGateForSuite(root, id);
          suiteResults[id] = {
            event: 'unchanged',
            policy: policy.mode,
            installRoot: suiteDir,
            generation: before.generation ?? 1,
            revision: before.revision,
            commit: before.commit,
            installedByManager: before.installedByManager,
            timingsMs: { check: downloadMs },
            checkedAt: now,
          };
        } else {
          const installed = await installSuiteFootprint(root, cfg, id, candidate, policy, activeVersion, before);
          const timingsMs = {
            download: downloadMs,
            prepare: installed.prepareMs,
            activate: installed.activateMs,
            total: downloadMs + installed.prepareMs + installed.activateMs,
          };
          const withinBudgets = {
            download: timingsMs.download <= STAGE_BUDGETS.downloadMaxMs,
            prepare: timingsMs.prepare <= STAGE_BUDGETS.prepareMaxMs,
            activate: timingsMs.activate <= STAGE_BUDGETS.activateMaxMs,
          };
          if (installed.gated) {
            suiteResults[id] = {
              event: 'gated',
              policy: policy.mode,
              format: 'suite-v1',
              installRoot: suiteDir,
              installedRevision: before?.revision ?? null,
              stagedSlotId: installed.slotId,
              stagedRevision: installed.revision,
              commit: installed.commit,
              pinCommit: installed.pinCommit,
              pendingGates: installed.pendingGates,
              fileCount: installed.fileCount,
              depStats: installed.depStats,
              timingsMs,
              withinBudgets,
              checkedAt: now,
            };
          } else {
            suiteResults[id] = {
              event: 'updated',
              policy: policy.mode,
              format: installed.pointer.format,
              installRoot: suiteDir,
              generation: installed.pointer.generation,
              previousRevision: before?.revision ?? null,
              revision: installed.pointer.revision,
              commit: installed.pointer.commit,
              pinCommit: installed.pointer.pinCommit,
              installedByManager: activeVersion,
              fileCount: installed.fileCount,
              depStats: installed.depStats,
              timingsMs,
              withinBudgets,
              checkedAt: now,
            };
          }
        }
      } catch (err) {
        if (attended && err.remediation) throw err;
        suiteResults[id] = {
          event: 'rejected',
          policy: policy.mode,
          installRoot: suiteDir,
          reason: err.message,
          installedRevision: before?.revision ?? null,
          checkedAt: now,
        };
      }
    }

    // Step 2.5: Atomically publish the single committed loadout/config selection snapshot!
    let effectiveLoadoutResult = null;
    try {
      const pub = publishCurrentLoadoutSnapshot(root, cfg, appliedState);
      if (pub) {
        effectiveLoadoutResult = {
          snapshotHash: pub.snapshotHash,
          changed: pub.changed,
          epoch: pub.snapshot.epoch,
          appliedTrackedSuites: pub.snapshot.appliedTrackedSuites,
          localOverrides: pub.localOverridesEvent,
          ...(pub.localOverridesError ? { localOverridesError: pub.localOverridesError } : {}),
        };
      }
    } catch (err) {
      effectiveLoadoutResult = { event: 'error', reason: err.message };
    }

    // Step 2.6: Reconcile single shared peer bin directory (`switchframe` + per-suite root stubs).
    let peerBinResult = null;
    try {
      peerBinResult = syncSharedPeerBin(root, cfg, process.execPath, { appliedState });
    } catch (err) {
      peerBinResult = { ok: false, error: err.message };
    }

    // Step 2.7: Reconcile level-triggered Desired-State Ledger (`applied-ledger.json`).
    let ledgerResult = null;
    try {
      ledgerResult = reconcileDesiredStateLedger(root, cfg, { appliedState, nowIso: now });
    } catch (err) {
      if (/Unsupported schemaVersion/u.test(err?.message || '')) throw err;
      ledgerResult = { event: 'ledger-error', reason: err.message };
    }

    // Step 3: Automatic safe cache & slot purging as auto-updates progress.
    let gcResult = null;
    if (cfg.cache?.autoGc !== false) {
      try { gcResult = runGarbageCollection(root, cfg); } catch (err) {
        gcResult = { event: 'gc-error', reason: err.message };
      }
    }

    const health = computeReconcileHealth({
      root,
      cfg,
      currentManager,
      prevState,
      managerResult,
      managerAttempted,
      suiteResults,
      attemptedSuites,
      loadoutResult,
      effectiveLoadoutResult,
      ledgerResult,
      enrolledPolicies,
      nowIso: now,
    });

    const summary = {
      checkedAt: now,
      root,
      totalMs: Math.round(performance.now() - totalStart),
      manager: managerResult,
      ...(loadoutResult ? { loadout: loadoutResult } : {}),
      ...(effectiveLoadoutResult ? { effectiveLoadout: effectiveLoadoutResult } : {}),
      ...(peerBinResult ? { peerBin: peerBinResult } : {}),
      ...(ledgerResult ? { ledger: ledgerResult } : {}),
      suites: suiteResults,
      gc: gcResult,
      health,
    };
    writeJson(join(root, 'state.json'), summary);
    return summary;
  }, { timeoutMs: 15_000, inheritLock: Boolean(inheritLock || context?.unlocked) });
}

export async function reconcileUnlocked(rootInput, context, opts) {
  // Used strictly by inner manager self-update handoff while direct parent holds .reconcile.lock.
  // Requires skipSelfUpdate so arbitrary callers cannot chain or bypass single-flight locking.
  if (!opts?.skipSelfUpdate) {
    throw new Error('reconcileUnlocked requires --skip-self-update and an active parent lock');
  }
  return await reconcile(rootInput, { ...context, unlocked: true }, { ...opts, inheritLock: true });
}

export function gc(rootInput) {
  const root = normalizeLocalPath(rootInput);
  return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    recoverPendingReleases(root, cfg);
    return runGarbageCollection(root, cfg);
  });
}

export function ledger(rootInput) {
  const root = normalizeLocalPath(rootInput);
  return readAppliedLedger(root);
}

export async function gcAsync(rootInput, { timeoutMs = 2000 } = {}) {
  const root = normalizeLocalPath(rootInput);
  return await withSingleFlightLock(join(root, '.reconcile.lock'), () => {
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    recoverPendingReleases(root, cfg);
    return runGarbageCollection(root, cfg);
  }, { timeoutMs });
}

// Read-only view of pending and completed sequenced gates (suite gates + loadout membership gate).
export function listGates(rootInput, { suiteId = null } = {}) {
  const root = normalizeLocalPath(rootInput);
  const ledger = readGateLedger(root);
  const pending = suiteId
    ? (ledger.pending[suiteId] ? { [suiteId]: ledger.pending[suiteId] } : {})
    : ledger.pending;
  const completed = suiteId
    ? Object.fromEntries(Object.entries(ledger.completed).filter(([k]) => k.startsWith(`${suiteId}:`)))
    : ledger.completed;
  const pendingLoadout = suiteId ? null : ledger.pendingLoadout;
  return {
    root,
    pendingCount: Object.keys(pending).length + (pendingLoadout ? 1 : 0),
    pending,
    ...(pendingLoadout ? { pendingLoadout } : {}),
    completed,
    ...(ledger.completedLoadouts?.length && !suiteId ? { completedLoadouts: ledger.completedLoadouts } : {}),
  };
}

// Machine-readable gate handoff contract for unified sync-backed maintenance runners
// (`aperture maintain`). Produces a canonical ordered item list and a SHA-256 `planHash`
// so an elevation batch can review once and fail closed if pending gates drift before drain.
export function exportGates(rootInput, { suiteId = null, includeLoadout = true } = {}) {
  const root = normalizeLocalPath(rootInput);
  const ledger = readGateLedger(root);
  const items = [];

  const suiteIds = suiteId
    ? (ledger.pending[suiteId] ? [suiteId] : [])
    : Object.keys(ledger.pending).sort();

  for (const sid of suiteIds) {
    const rec = ledger.pending[sid];
    if (!rec) continue;
    const unmet = unmetGatesForSuite(ledger, sid, rec.gates || []);
    for (const g of unmet) {
      items.push({
        kind: 'suite-gate',
        suiteId: sid,
        gateId: g.id,
        gateKind: g.kind || 'disruptive',
        title: g.title || `${sid}: ${g.id}`,
        requiresElevation: g.kind === 'elevated',
        revision: rec.revision || null,
        slotId: rec.slotId || null,
        releaseArgs: [
          'gate', 'release', '--suite', sid, '--gate', g.id,
          ...(rec.revision ? ['--revision', rec.revision] : []),
        ],
      });
    }
  }

  if (includeLoadout && !suiteId && ledger.pendingLoadout) {
    const pl = ledger.pendingLoadout;
    items.push({
      kind: 'loadout-gate',
      suiteId: null,
      gateId: 'loadout-membership',
      gateKind: 'loadout',
      title: `Loadout membership change (add: ${(pl.add || []).join(', ') || 'none'}; remove: ${(pl.remove || []).join(', ') || 'none'})`,
      requiresElevation: false,
      revision: pl.revision,
      slotId: null,
      add: pl.add || [],
      remove: pl.remove || [],
      releaseArgs: ['gate', 'release', '--loadout', '--revision', pl.revision],
    });
  }

  const canonical = items.map(it => ({
    kind: it.kind,
    suiteId: it.suiteId,
    gateId: it.gateId,
    gateKind: it.gateKind,
    revision: it.revision,
  }));
  const planHash = digest(Buffer.from(JSON.stringify(canonical), 'utf8'));
  const requiresElevation = items.some(it => it.requiresElevation);

  return {
    schemaVersion: 1,
    root,
    exportedAt: new Date().toISOString(),
    pendingCount: items.length,
    requiresElevation,
    planHash,
    items,
  };
}

// Fail-closed batch drain for `exportGates()`. Verifies `planHash` (when supplied) before
// releasing all pending suite gates in declared sequence and, when `--include-loadout` is
// explicitly requested, releasing the pending loadout membership gate once suite gates clear.
// Supports idempotent retry via `dedupeKey` (returns `already-drained` for identical retries
// and fails closed if reused with different arguments).
export function drainGates(rootInput, {
  planHash = null,
  includeLoadout = false,
  dedupeKey = null,
  releasedBy = 'maintain',
} = {}) {
  if (dedupeKey !== null && (typeof dedupeKey !== 'string' || !DEDUPE_KEY_RE.test(dedupeKey))) {
    throw new Error(`Invalid dedupeKey: "${dedupeKey}"`);
  }
  const root = normalizeLocalPath(rootInput);
  const batchDedupeKey = dedupeKey ? `drain:${digest(Buffer.from(dedupeKey, 'utf8')).slice(0, 48)}` : null;
  const batchSig = JSON.stringify({ drain: true, planHash: planHash || null, includeLoadout: Boolean(includeLoadout) });

  // Hold the single-flight reconcile lock across plan verification, all suite/loadout gate releases,
  // and batch dedupe persistence so concurrent reconciliation cannot mutate pending gates mid-drain.
  return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
    if (batchDedupeKey) {
      const preLedger = readGateLedger(root);
      const prior = preLedger.dedupe?.[batchDedupeKey];
      if (prior) {
        if (prior.requestSig !== batchSig) {
          throw new Error(`dedupeKey "${dedupeKey}" was already used with different drain arguments`);
        }
        return { ...prior.result, event: 'already-drained', dedupeKey };
      }
    }

    const currentPlan = exportGates(root, { includeLoadout });
    if (planHash && currentPlan.planHash !== planHash) {
      throw new Error(`Gate plan drift detected: expected planHash ${planHash}, current pending planHash is ${currentPlan.planHash}`);
    }
    if (currentPlan.items.length === 0) {
      const emptyRes = {
        event: 'unchanged',
        schemaVersion: 1,
        root,
        planHash: currentPlan.planHash,
        releasedCount: 0,
        results: [],
        ...(dedupeKey ? { dedupeKey } : {}),
      };
      if (batchDedupeKey) {
        const l = readGateLedger(root);
        l.dedupe[batchDedupeKey] = { requestSig: batchSig, recordedAt: new Date().toISOString(), result: emptyRes };
        writeGateLedger(root, l);
      }
      return emptyRes;
    }

    const results = [];
    const suiteItems = currentPlan.items.filter(it => it.kind === 'suite-gate');
    const seenSuites = [];
    for (const it of suiteItems) {
      if (!seenSuites.includes(it.suiteId)) seenSuites.push(it.suiteId);
    }
    for (const sid of seenSuites) {
      const rev = suiteItems.find(it => it.suiteId === sid)?.revision || null;
      const dk = dedupeKey ? `d-${digest(Buffer.from(`${dedupeKey}:suite:${sid}`, 'utf8')).slice(0, 48)}` : null;
      const res = releaseGatesLocked(root, {
        suiteId: sid,
        expectedRevision: rev,
        dedupeKey: dk,
        releasedBy,
      });
      results.push({ kind: 'suite-gate', suiteId: sid, revision: rev, result: res });
    }

    const loadoutItem = includeLoadout ? currentPlan.items.find(it => it.kind === 'loadout-gate') : null;
    if (loadoutItem) {
      const dk = dedupeKey ? `d-${digest(Buffer.from(`${dedupeKey}:loadout`, 'utf8')).slice(0, 48)}` : null;
      const res = releaseGatesLocked(root, {
        loadout: true,
        expectedRevision: loadoutItem.revision,
        dedupeKey: dk,
        releasedBy,
      });
      results.push({ kind: 'loadout-gate', revision: loadoutItem.revision, result: res });
    }

    const summary = {
      event: 'drained',
      schemaVersion: 1,
      root,
      planHash: currentPlan.planHash,
      releasedCount: currentPlan.items.length,
      results,
      ...(dedupeKey ? { dedupeKey } : {}),
    };
    if (batchDedupeKey) {
      const l = readGateLedger(root);
      l.dedupe[batchDedupeKey] = { requestSig: batchSig, recordedAt: new Date().toISOString(), result: summary };
      writeGateLedger(root, l);
    }
    return summary;
  });
}

// Releases one sequenced gate (or all pending suite gates for an explicit suite / --all), OR
// releases an explicit loadout membership gate (`--loadout --revision <digest>`).
// `--all` intentionally NEVER releases a loadout membership gate.
export function releaseGates(rootInput, opts = {}) {
  const root = normalizeLocalPath(rootInput);
  return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => releaseGatesLocked(root, opts));
}

function releaseGatesLocked(root, {
  suiteId = null,
  gateId = null,
  all = false,
  loadout = false,
  expectedRevision = null,
  dedupeKey = null,
  releasedBy = 'operator',
} = {}) {
  if (loadout && (suiteId || gateId || all)) {
    throw new Error('--loadout cannot be combined with --suite, --gate, or --all');
  }
  if (loadout && !expectedRevision) {
    throw new Error('--loadout requires an exact --revision <digest>');
  }
  if (!loadout && !suiteId && !all) {
    throw new Error('Explicit scope required: pass --suite <suite-id>, --all, or --loadout --revision <digest>');
  }
  if (gateId && !suiteId) {
    throw new Error('--gate <gate-id> requires --suite <suite-id>');
  }
  if (!loadout && expectedRevision && !suiteId) {
    throw new Error('--revision <sha> requires --suite <suite-id> or --loadout');
  }
  if (dedupeKey !== null && (typeof dedupeKey !== 'string' || !DEDUPE_KEY_RE.test(dedupeKey))) {
    throw new Error(`Invalid dedupeKey: "${dedupeKey}"`);
  }

  {
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    assertLedgerCompatible(root);
    recoverPendingReleases(root, cfg);
    const ledger = readGateLedger(root);
    const appliedState = readAppliedLoadoutState(root);

    // Preserve pre-upgrade 4-field signature for suite-gate dedupe keys; add loadout flag only for loadout releases.
    const requestSig = loadout
      ? JSON.stringify({
          loadout: true,
          suiteId: null,
          gateId: null,
          all: false,
          expectedRevision: expectedRevision || null,
        })
      : JSON.stringify({
          suiteId: suiteId || null,
          gateId: gateId ? String(gateId).toLowerCase() : null,
          all: Boolean(all),
          expectedRevision: expectedRevision || null,
        });
    if (dedupeKey && ledger.dedupe[dedupeKey]) {
      const prior = ledger.dedupe[dedupeKey];
      if (prior.requestSig !== requestSig) {
        throw new Error(`dedupeKey "${dedupeKey}" was already used with different release arguments`);
      }
      return { ...prior.result, event: 'already-released', dedupeKey };
    }

    const now = new Date().toISOString();

    if (loadout) {
      if (!cfg.loadout) throw new Error('No tracked loadout is configured in config.json');
      const pend = ledger.pendingLoadout;
      if (!pend) throw new Error('No pending loadout membership gate to release');
      if (pend.revision !== expectedRevision) {
        throw new Error(`Pending loadout revision is ${pend.revision}, does not match expected ${expectedRevision}`);
      }
      if (pend.machineId !== cfg.loadout.machineId) {
        throw new Error(`Pending loadout machineId "${pend.machineId}" does not match configured "${cfg.loadout.machineId}"`);
      }
      if (pend.epoch !== appliedState.epoch) {
        throw new Error(`Pending loadout epoch ${pend.epoch} is stale (current applied epoch is ${appliedState.epoch})`);
      }
      const curBindingsHash = computeLoadoutBindingsHash(cfg, pend.candidateSuites || []);
      if (curBindingsHash !== pend.bindingsHash) {
        throw new Error('Local loadout.allowedSuites bindings changed since this loadout candidate was staged; run check again');
      }
      const curSourceHash = loadoutSourceDigest(cfg.loadout.source, cfg);
      if (pend.sourceHash && curSourceHash !== pend.sourceHash) {
        throw new Error('Configured loadout.source changed since this loadout candidate was staged; run check again');
      }
      const trackedDoc = readStagedTrackedDoc(root, pend.candidateTrackedSha);
      if (!trackedDoc) {
        throw new Error(`Staged tracked loadout document ${pend.candidateTrackedSha} is missing`);
      }

      // Verify every addition is staged, intact, AND has zero unmet suite-level gates!
      const verifiedAdditions = [];
      for (const addId of pend.add || []) {
        const addPol = cfg.loadout.allowedSuites[addId];
        if (!addPol) throw new Error(`Proposed addition "${addId}" is no longer in loadout.allowedSuites`);
        const suitePend = ledger.pending[addId];
        if (suitePend) {
          const unmet = unmetGatesForSuite(ledger, addId, suitePend.gates || []);
          if (unmet.length > 0) {
            throw new Error(`Cannot release loadout: suite "${addId}" has unmet suite gate(s) [${unmet.map(g => g.id).join(', ')}]; release those suite gates first`);
          }
        }
        const stagedRec = pend.stagedAdditions?.[addId];
        if (!stagedRec) throw new Error(`Missing staged slot record for loadout addition "${addId}"`);
        const addDir = resolveSuiteDir(root, addId, addPol);
        const { decoded, envDirs } = verifyStagedSlotIntegrity(addDir, stagedRec);
        const unmetOnSlot = unmetGatesForSuite(ledger, addId, decoded.gates || []);
        if (unmetOnSlot.length > 0) {
          throw new Error(`Cannot release loadout: suite "${addId}" has unmet suite gate(s) [${unmetOnSlot.map(g => g.id).join(', ')}]; release those suite gates first`);
        }
        verifiedAdditions.push({ addId, addPol, addDir, stagedRec, decoded, envDirs });
      }

      // Prepare next applied state & pre-validate the merged snapshot size BEFORE activating additions
      // or journaling release intent (so an oversized merged snapshot fails cleanly without mutating state!).
      const nextBindings = {};
      const nextAppliedPolicies = {};
      for (const sid of pend.candidateSuites) {
        const pol = appliedState.appliedPolicies?.[sid] || cfg.loadout.allowedSuites[sid];
        nextAppliedPolicies[sid] = pol;
        nextBindings[sid] = suiteBindingDigest(pol);
      }
      const nextRetiredSuites = { ...(appliedState.retiredSuites || {}) };
      for (const addId of pend.add || []) {
        const oldRetired = nextRetiredSuites[addId];
        const newAddRoot = resolveSuiteDir(root, addId, nextAppliedPolicies[addId]);
        if (oldRetired && oldRetired.installRoot.toLowerCase() === newAddRoot.toLowerCase()) {
          delete nextRetiredSuites[addId];
        } else if (oldRetired) {
          // Preserve a distinct physical retired root under its own key so GC still protects its live peers!
          nextRetiredSuites[`${addId}@${digest(Buffer.from(oldRetired.installRoot.toLowerCase())).slice(0, 8)}`] = oldRetired;
          delete nextRetiredSuites[addId];
        }
      }
      for (const remId of pend.remove || []) {
        const remPol = appliedState.appliedPolicies?.[remId] || cfg.loadout.allowedSuites?.[remId] || null;
        const remRoot = resolveSuiteDir(root, remId, remPol);
        nextRetiredSuites[remId] = { installRoot: remRoot, retiredAt: now };
      }
      const nextAppliedState = {
        ...appliedState,
        machineId: cfg.loadout.machineId,
        epoch: appliedState.epoch + 1,
        appliedTrackedSuites: [...pend.candidateSuites].sort(),
        appliedPolicies: nextAppliedPolicies,
        retiredSuites: nextRetiredSuites,
        bindings: nextBindings,
        trackedNormalizedSha: pend.candidateTrackedSha,
        trackedSourceMeta: pend.sourceMeta,
      };
      const prospectiveSnapshots = {};
      for (const { addId, addDir, stagedRec, decoded, envDirs } of verifiedAdditions) {
        prospectiveSnapshots[addId] = {
          suiteId: addId,
          generation: 1,
          revision: stagedRec.revision,
          shortSlotId: stagedRec.slotId,
          slotDir: join(addDir, 'v', stagedRec.slotId),
          format: 'suite-v1',
          apps: decoded.apps,
          configDefaults: decoded.configDefaults,
          configOverlays: decoded.configOverlays,
          envDirs,
        };
      }
      const localResPre = readEffectiveLocalOverrides(root, nextAppliedState);
      const prospectiveLoadout = resolveEffectiveLoadout({
        root,
        cfg,
        epoch: nextAppliedState.epoch,
        appliedTrackedSuites: nextAppliedState.appliedTrackedSuites,
        appliedPolicies: nextAppliedState.appliedPolicies,
        trackedDoc,
        trackedSourceMeta: nextAppliedState.trackedSourceMeta,
        localOverrides: localResPre.overrides,
        suiteSnapshots: prospectiveSnapshots,
      });
      const prospectiveBytes = Buffer.byteLength(`${JSON.stringify(prospectiveLoadout, null, 2)}\n`, 'utf8');
      if (prospectiveBytes > FILE_LIMIT) {
        throw new Error(`Refusing loadout release: merged effective-loadout.json exceeds ${FILE_LIMIT} byte limit (${prospectiveBytes} bytes)`);
      }

      // Activate every verified added suite (emit outer stubs + flip suite current.json).
      const activatedSuites = {};
      const currentManager = existsSync(join(root, 'current-manager.json'))
        ? readJson(join(root, 'current-manager.json'), 8192)
        : null;
      for (const { addId, addPol, addDir, stagedRec, decoded, envDirs } of verifiedAdditions) {
        for (const app of decoded.apps) {
          if (app.kind === 'command') {
            for (const cmdName of app.commands) {
              writeSuiteCommandStub(root, addDir, addId, cmdName, process.execPath, 'run-app');
            }
          }
        }
        const before = existsSync(join(addDir, 'current.json')) ? (() => { try { return readInstalledSuiteSlot(addDir); } catch { return null; } })() : null;
        const beforePtr = existsSync(join(addDir, 'current.json')) ? (() => { try { return readJson(join(addDir, 'current.json'), 16384); } catch { return null; } })() : null;
        const nextGeneration = (before?.generation ?? 0) + 1;
        const pointer = {
          format: 'suite-v1',
          slotLayout: 'v',
          suiteId: addId,
          generation: nextGeneration,
          slotId: stagedRec.slotId,
          revision: stagedRec.revision,
          previousSlotId: before?.shortSlotId ?? null,
          previousRevision: before?.revision ?? null,
          activatedSlots: buildActivatedSlotsHistory(beforePtr, stagedRec.slotId),
          commit: stagedRec.commit ?? null,
          pinCommit: stagedRec.pinCommit ?? null,
          policy: addPol.mode,
          installedByManager: currentManager?.version ?? null,
          envDirs,
          selectedAt: now,
        };
        writeJson(join(addDir, 'current.json'), pointer);
        delete ledger.pending[addId];
        activatedSuites[addId] = { generation: nextGeneration, slotId: stagedRec.slotId, revision: stagedRec.revision };
      }

      // Journal release intent BEFORE mutating applied.json / current.json so crashes recover idempotently!
      ledger.pendingLoadout.releasing = {
        targetEpoch: nextAppliedState.epoch,
        nextAppliedState,
        activatedSuites,
        startedAt: now,
        releasedBy,
        ...(dedupeKey ? { dedupeKey, requestSig } : {}),
      };
      writeGateLedger(root, ledger);

      writeAppliedLoadoutState(root, nextAppliedState);
      const pub = publishCurrentLoadoutSnapshot(root, cfg, nextAppliedState);
      reconcileDesiredStateLedger(root, cfg, { appliedState: nextAppliedState, nowIso: now });

      ledger.pendingLoadout = null;
      ledger.completedLoadouts.push({
        revision: pend.revision,
        machineId: pend.machineId,
        epoch: nextAppliedState.epoch,
        add: pend.add,
        remove: pend.remove,
        releasedAt: now,
        releasedBy,
        ...(dedupeKey ? { dedupeKey } : {}),
      });
      const result = {
        event: 'loadout-released',
        machineId: pend.machineId,
        epoch: nextAppliedState.epoch,
        revision: pend.revision,
        added: pend.add,
        removed: pend.remove,
        activatedSuites,
        snapshotHash: pub?.snapshotHash ?? null,
        ...(dedupeKey ? { dedupeKey } : {}),
      };
      if (dedupeKey) {
        ledger.dedupe[dedupeKey] = { requestSig, recordedAt: now, result };
      }
      writeGateLedger(root, ledger);
      return result;
    }

    const activePolicies = activeSuitePolicies(cfg, appliedState);
    const pendingLoadoutAddSet = new Set(ledger.pendingLoadout?.add || []);
    const targetSuiteIds = suiteId ? [suiteId] : Object.keys(ledger.pending).sort();
    if (!targetSuiteIds.length) {
      const res = { event: 'unchanged', releasedSuites: {} };
      if (dedupeKey) {
        ledger.dedupe[dedupeKey] = { requestSig, recordedAt: now, result: res };
        writeGateLedger(root, ledger);
      }
      return res;
    }

    const results = {};
    let anyChanged = false;

    for (const sid of targetSuiteIds) {
      const isPendingLoadoutAddition = !activePolicies[sid] && pendingLoadoutAddSet.has(sid) && Boolean(cfg.loadout?.allowedSuites?.[sid]);
      const policy = activePolicies[sid] || (isPendingLoadoutAddition ? cfg.loadout.allowedSuites[sid] : null);
      if (!policy) throw new Error(`Suite "${sid}" is no longer enrolled in config.json`);
      const rec = ledger.pending[sid];
      if (!rec) {
        results[sid] = { event: 'unchanged', reason: 'no-pending-gates' };
        continue;
      }
      if (expectedRevision && rec.revision !== expectedRevision) {
        throw new Error(`Pending revision for "${sid}" is ${rec.revision}, does not match expected ${expectedRevision}`);
      }
      const remaining = unmetGatesForSuite(ledger, sid, rec.gates || []);
      if (!remaining.length) {
        delete ledger.pending[sid];
        writeGateLedger(root, ledger);
        results[sid] = { event: 'unchanged', reason: 'already-satisfied' };
        continue;
      }

      let toRelease;
      if (gateId) {
        // Strict sequential enforcement: only the next unmet gate in declared order may be released!
        if (remaining[0].id.toLowerCase() !== String(gateId).toLowerCase()) {
          throw new Error(`Gate "${gateId}" is out of sequence for "${sid}"; next required gate is "${remaining[0].id}"`);
        }
        toRelease = [remaining[0]];
      } else {
        toRelease = remaining;
      }

      const stillUnmet = remaining.slice(toRelease.length);
      if (stillUnmet.length > 0 || isPendingLoadoutAddition) {
        for (const g of toRelease) {
          ledger.completed[gateCompletionKey(sid, g.id)] = {
            gateId: g.id,
            kind: g.kind,
            title: g.title,
            revision: rec.revision,
            releasedAt: now,
            releasedBy,
            ...(dedupeKey ? { dedupeKey } : {}),
          };
        }
        if (stillUnmet.length > 0) {
          rec.gates = stillUnmet;
        } else {
          // Pending loadout addition satisfied its suite gates, but stays staged until `--loadout` is released!
          delete ledger.pending[sid];
        }
        anyChanged = true;
        results[sid] = {
          event: isPendingLoadoutAddition && stillUnmet.length === 0 ? 'suite-gates-satisfied-awaiting-loadout' : 'gate-released',
          releasedGates: toRelease.map(g => g.id),
          remainingGates: stillUnmet,
          stagedRevision: rec.revision,
        };
        if (dedupeKey && targetSuiteIds.length === 1) {
          ledger.dedupe[dedupeKey] = {
            requestSig,
            recordedAt: now,
            result: { event: 'released', releasedSuites: { ...results }, dedupeKey },
          };
        }
        writeGateLedger(root, ledger);
        continue;
      }

      // Final gate(s) for this suite are being released: verify staged slot & envs, emit stubs,
      // journal releasing intent (including dedupeKey for crash recovery), flip current.json, and commit.
      const suiteDir = resolveSuiteDir(root, sid, policy);
      const { decoded, envDirs } = verifyStagedSlotIntegrity(suiteDir, rec);
      const before = readInstalledSuiteSlot(suiteDir);
      const beforePtr = existsSync(join(suiteDir, 'current.json')) ? readJson(join(suiteDir, 'current.json'), 16384) : null;
      const nextGeneration = (before?.generation ?? 0) + 1;

      // Emit outer command stubs only after full verification and right before selection flip!
      for (const app of decoded.apps) {
        if (app.kind === 'command') {
          for (const cmdName of app.commands) {
            writeSuiteCommandStub(root, suiteDir, sid, cmdName, process.execPath, 'run-app');
          }
        }
      }

      rec.releasing = {
        slotId: rec.slotId,
        revision: rec.revision,
        targetGeneration: nextGeneration,
        gates: toRelease,
        startedAt: now,
        releasedBy,
        ...(dedupeKey && targetSuiteIds.length === 1 ? { dedupeKey, requestSig } : {}),
      };
      writeGateLedger(root, ledger);

      const pointer = {
        format: 'suite-v1',
        slotLayout: 'v',
        suiteId: sid,
        generation: nextGeneration,
        slotId: rec.slotId,
        revision: rec.revision,
        previousSlotId: before?.shortSlotId ?? (before?.revision ? before.revision.slice(0, 16) : null),
        previousRevision: before?.revision ?? null,
        activatedSlots: buildActivatedSlotsHistory(beforePtr, rec.slotId),
        commit: rec.commit ?? null,
        pinCommit: rec.pinCommit ?? null,
        policy: policy.mode,
        installedByManager: rec.managerVersion ?? null,
        envDirs,
        selectedAt: now,
      };
      writeJson(join(suiteDir, 'current.json'), pointer);
      const verified = readInstalledSuiteSlot(suiteDir);
      if (!verified || verified.revision !== rec.revision) {
        throw new Error(`Post-release verification failed for ${sid}`);
      }

      for (const g of toRelease) {
        ledger.completed[gateCompletionKey(sid, g.id)] = {
          gateId: g.id,
          kind: g.kind,
          title: g.title,
          revision: rec.revision,
          releasedAt: now,
          releasedBy,
          ...(dedupeKey ? { dedupeKey } : {}),
        };
      }
      delete ledger.pending[sid];
      anyChanged = true;
      results[sid] = {
        event: 'released-and-activated',
        releasedGates: toRelease.map(g => g.id),
        generation: nextGeneration,
        slotId: rec.slotId,
        revision: rec.revision,
        commit: rec.commit ?? null,
      };
      if (dedupeKey && targetSuiteIds.length === 1) {
        ledger.dedupe[dedupeKey] = {
          requestSig,
          recordedAt: now,
          result: { event: 'released', releasedSuites: { ...results }, dedupeKey },
        };
      }
      writeGateLedger(root, ledger);
    }

    if (anyChanged) {
      try { publishCurrentLoadoutSnapshot(root, cfg, appliedState); } catch { /* Best-effort snapshot refresh. */ }
      reconcileDesiredStateLedger(root, cfg, { appliedState, nowIso: now });
    }

    const summary = {
      event: anyChanged ? 'released' : 'unchanged',
      releasedSuites: results,
      ...(dedupeKey ? { dedupeKey } : {}),
    };
    if (dedupeKey) {
      ledger.dedupe[dedupeKey] = { requestSig, recordedAt: now, result: summary };
      writeGateLedger(root, ledger);
    }
    return summary;
  }
}

// Roll back a suite to a retained verified slot. Per vision, the rolled-back release
// returns as a NEW peer with a higher generation number (never mutating user data)
// and NEVER selects an unapproved staged/gated slot.
export function rollbackSuite(rootInput, suiteId, { targetSlot = null } = {}) {
  const root = normalizeLocalPath(rootInput);
  return withSingleFlightLockSync(join(root, '.reconcile.lock'), () => {
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    recoverPendingReleases(root, cfg);
    const appliedState = readAppliedLoadoutState(root);
    assertLedgerCompatible(root);
    const enrolled = activeSuitePolicies(cfg, appliedState);
    const policy = enrolled[suiteId];
    if (!policy) throw new Error(`Unknown or withdrawn suite: ${suiteId}`);
    const suiteDir = resolveSuiteDir(root, suiteId, policy);
    const pointerPath = join(suiteDir, 'current.json');
    if (!existsSync(pointerPath)) throw new Error(`Suite ${suiteId} has no current selection to roll back`);
    const current = readVersionedState(pointerPath, { limit: 16384, label: `${suiteId}/current.json` });
    const isV1 = current.format === 'suite-v1' || current.slotLayout === 'v';
    const container = isV1 ? 'v' : 'versions';
    const vDir = join(suiteDir, container);
    if (!existsSync(vDir)) throw new Error(`No retained slots directory found for ${suiteId}`);

    const ledger = readGateLedger(root);
    const pendingSlotId = ledger.pending[suiteId]?.slotId || null;
    const approvedSet = Array.isArray(current.activatedSlots) && current.activatedSlots.length
      ? new Set(current.activatedSlots)
      : null;

    const currentSlotId = current.slotId || (isV1 ? current.revision.slice(0, 16) : current.revision);
    const allDirs = readdirSync(vDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => ({ name: e.name, full: join(vDir, e.name), mtimeMs: statSync(join(vDir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Filter strictly to approved/previously-activated slots (even on upgraded legacy pointers without activatedSlots!).
    const slotHasUnmetGates = slotDir => {
      if (!isV1) return false;
      try {
        const sb = readRegular(join(slotDir, 'suite.json'), FILE_LIMIT);
        const dec = decodeSuiteManifest(sb, (rel, opt) => {
          const f = resolveContainedPath(slotDir, rel);
          return existsSync(f) ? readRegular(f, MANIFEST_LIMIT) : (opt ? null : null);
        });
        return unmetGatesForSuite(ledger, suiteId, dec.gates || []).length > 0;
      } catch {
        return true;
      }
    };
    const candidates = allDirs.filter(c => {
      if (pendingSlotId && c.name === pendingSlotId) return false;
      if (approvedSet) return approvedSet.has(c.name) && !slotHasUnmetGates(c.full);
      return !slotHasUnmetGates(c.full);
    });

    let chosen = null;
    if (targetSlot) {
      chosen = candidates.find(c => c.name === targetSlot);
      if (!chosen) {
        const existsUnapproved = allDirs.some(c => c.name === targetSlot);
        throw new Error(existsUnapproved
          ? `Refusing rollback to unapproved staged slot "${targetSlot}" for ${suiteId}`
          : `Requested rollback slot "${targetSlot}" not found in ${vDir}`);
      }
    } else if (current.previousSlotId && candidates.some(c => c.name === current.previousSlotId)) {
      chosen = candidates.find(c => c.name === current.previousSlotId);
    } else {
      chosen = candidates.find(c => c.name !== currentSlotId);
    }
    if (!chosen) throw new Error(`No alternate previously-activated slot available to roll back ${suiteId}`);

    const meta = existsSync(join(chosen.full, 'metadata.json')) ? readVersionedState(join(chosen.full, 'metadata.json'), { limit: 32768, label: `${suiteId}/${chosen.name}/metadata.json` }) : {};
    const targetSuiteRaw = isV1 && existsSync(join(chosen.full, 'suite.json')) ? readJson(join(chosen.full, 'suite.json'), FILE_LIMIT) : {};
    assertRollbackStateCompatible(current, {
      stateSchemaVersion: meta.stateSchemaVersion ?? targetSuiteRaw.stateSchemaVersion ?? 1,
      maxStateSchemaVersion: meta.maxStateSchemaVersion ?? targetSuiteRaw.maxStateSchemaVersion ?? meta.stateSchemaVersion ?? targetSuiteRaw.stateSchemaVersion ?? 1,
    }, { suiteId });
    const nextGeneration = (Number.isSafeInteger(current.generation) ? current.generation : 1) + 1;

    // Verify target slot integrity before flipping current.json!
    let revision;
    if (isV1) {
      const suiteBytes = readRegular(join(chosen.full, 'suite.json'), FILE_LIMIT);
      const decoded = decodeSuiteManifest(suiteBytes, (rel, optional) => {
        const full = resolveContainedPath(chosen.full, rel);
        if (!existsSync(full)) {
          if (optional) return null;
          throw new Error(`Missing manifest file in rollback slot: ${rel}`);
        }
        return readRegular(full, MANIFEST_LIMIT);
      });
      for (const [rel, expectedSha] of Object.entries(decoded.slotFiles)) {
        const actual = digest(readFileSync(resolveContainedPath(chosen.full, rel)));
        if (actual !== expectedSha) throw new Error(`Rollback slot tampered (${rel})`);
      }
      revision = decoded.revision;
    } else {
      const catBytes = readRegular(join(chosen.full, 'catalog.json'), CATALOG_LIMIT);
      revision = decodeFootprint(catBytes, chosen.full).revision;
    }

    const nextPointer = mergeVersionedState(current, {
      generation: nextGeneration,
      ...(isV1 ? { slotId: chosen.name, envDirs: meta.envDirs ?? current.envDirs ?? {} } : {}),
      revision,
      previousSlotId: currentSlotId,
      previousRevision: current.revision,
      activatedSlots: buildActivatedSlotsHistory(current, chosen.name),
      commit: meta.commit ?? null,
      pinCommit: meta.pinCommit ?? null,
      rolledBackFrom: current.revision,
      selectedAt: new Date().toISOString(),
    }, { label: `${suiteId}/current.json` });
    writeJson(pointerPath, nextPointer);
    const verified = readInstalledSuiteSlot(suiteDir);
    if (!verified || verified.revision !== revision) throw new Error(`Rollback verification failed for ${suiteId}`);
    const pub = publishCurrentLoadoutSnapshot(root, cfg, appliedState);
    reconcileDesiredStateLedger(root, cfg, { appliedState });
    return {
      event: 'rolled-back',
      suiteId,
      generation: nextGeneration,
      previousSlotId: currentSlotId,
      slotId: chosen.name,
      revision,
      commit: nextPointer.commit,
      ...(pub ? { loadoutSnapshotHash: pub.snapshotHash } : {}),
    };
  });
}

// --- Structured Update-Track Health Telemetry & Manager Rollback ---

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
    try { mtimeMs = statSync(slotPath).mtimeMs; } catch {}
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

function isManagerSlotPassivelyEligible(root, cfg, gateLedger, candidate) {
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
    if (isManagerSlotPassivelyEligible(root, cfg, gateLedger, candidate)) return candidate.version;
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
    try { mtimeMs = statSync(full).mtimeMs; } catch { continue; } // Skip slots evicted concurrently by GC.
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
  // Track phase-specific errors independently so a `--local-only` reconcile skipping Git loadout
  // never clears an unresolved Git loadout failure until that phase actually succeeds.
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

  // Preserve unknown N+1 top-level and nested fields while explicitly pruning withdrawn suites.
  const baseForMerge = { ...prevHealthRaw };
  delete baseForMerge.suites;
  const merged = mergeVersionedState(baseForMerge, {
    reconcile: reconcilePatch,
    manager: managerHealthPatch,
  }, { label: 'state.json#health' });
  return { ...merged, suites: suitesHealth };
}

function buildHealthSnapshot(root, cfg, currentManager, lastState, enrolledPolicies, gateLedger, { nowMs = Date.now(), mgrVerified = true, gateLedgerError = null } = {}) {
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

  const rollbackTargetVersion = findManagerRollbackTarget(root, currentManager, cfg, gateLedger);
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
    const rollbackTargetSlot = findSuiteRollbackTarget(suiteDir, installed?.slotId ?? null, gateLedger, id);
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
      slotValid: !slotError,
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
  if (!mgrVerified || hasCorruptActiveSuite || Boolean(gateLedgerError) || aggregateFailures >= 3) overall = 'failing';
  else if (aggregateFailures >= 1 || stale || totalPendingGates > 0) overall = 'degraded';

  return {
    schemaVersion: 1,
    overall,
    trackSummary,
    ...(gateLedgerError ? { gateLedgerError } : {}),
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

// Atomically roll back the Switchframe manager itself to a retained verified slot.
// Verifies target slot integrity and manifest version, runs target `self-check --root <root>`
// (proving config, ledger, and gates.json schema compatibility), verifies required feature support,
// and suspends `config.json.product` (saving it in `rollbackHold.savedProductPolicy`) so even
// older retained managers predating `rollbackHold` stay on the rolled-back version until `--release-hold`.
export function rollbackManager(rootInput, { targetVersion = null, releaseHold = false, selfCheckFn = null } = {}) {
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
      if (!currentManager.rollbackHold?.active) {
        return { event: 'unchanged', scope: 'manager', holdReleased: false, version: activeVersion };
      }
      // Crash-safe order: restore config.json.product FIRST, then clear rollbackHold in current-manager.json!
      if (currentManager.rollbackHold.savedProductPolicy) {
        writeJson(cfgPath, mergeVersionedState(rawCfg, { product: currentManager.rollbackHold.savedProductPolicy }, { label: 'config.json' }));
      }
      const nextManager = mergeVersionedState(currentManager, { rollbackHold: null }, { label: 'current-manager.json' });
      writeJson(pointerPath, nextManager);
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

    // Default rollback against an already-held rollback version is idempotent rather than reversing the rollback!
    if (!targetVersion && currentManager.rollbackHold?.active && currentManager.rollbackHold.heldVersion === activeVersion) {
      // Ensure config.json.product suspension completed if a prior attempt was interrupted after pointer write.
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
      // Match health eligibility order: try previousVersion first, falling through to newest verified & self-check-passing slot!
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
    // Preserve an already-verified hold-release CLI across repeated rollbacks so a second explicit
    // rollback can never replace it with an older slot that predates `--release-hold`.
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
    // 3-step crash-safe WAL order:
    //  1. Durably persist savedProductPolicy & releaseHoldCli in current-manager.json while activeVersion is still selected.
    //  2. Suspend product in config.json (before older target manager can ever execute).
    //  3. Atomically flip current-manager.json to chosen.version with rollbackHold active.
    if (rawCfg.product !== undefined) {
      writeJson(pointerPath, mergeVersionedState(currentManager, {
        rollbackHold: { ...holdRecord, active: false, pendingSuspension: true },
      }, { label: 'current-manager.json' }));
      const heldCfg = mergeVersionedState(rawCfg, {}, { label: 'config.json' });
      delete heldCfg.product;
      writeJson(cfgPath, heldCfg);
    }
    const nextManager = mergeVersionedState(currentManager, {
      version: chosen.version,
      commit: chosen.commit ?? null,
      slotPath: chosen.slotPath,
      previousVersion: activeVersion,
      rolledBackFrom: activeVersion,
      rollbackHold: holdRecord,
      selectedAt: nowIso,
    }, { label: 'current-manager.json' });
    writeJson(pointerPath, nextManager);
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

// Strictly read-only health & prerequisite audit for Switchframe.
export async function doctor(rootInput) {
  const root = normalizeLocalPath(rootInput);
  const findings = [];
  const gitExe = process.platform === 'win32'
    ? (existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : findHostExecutable('git'))
    : findHostExecutable('git');
  const ghExe = findHostExecutable('gh');
  const tools = {
    node: { ok: true, path: process.execPath, version: process.versions.node },
    git: { ok: Boolean(gitExe && existsSync(gitExe)), path: gitExe || null },
    gh: { ok: Boolean(ghExe), path: ghExe, optional: true },
  };
  if (!tools.git.ok) {
    findings.push({
      severity: 'error',
      code: 'git-missing',
      hint: process.platform === 'win32' ? 'winget install --id Git.Git -e' : 'Install git via your OS package manager',
    });
  }

  const cfgPath = join(root, 'config.json');
  if (!existsSync(cfgPath)) {
    findings.push({ severity: 'error', code: 'not-bootstrapped', hint: `No config.json at ${root}` });
    return { healthy: false, checkedAt: new Date().toISOString(), root, tools, findings };
  }
  const cfg = validateConfig(readVersionedState(cfgPath, { limit: FILE_LIMIT, label: 'config.json' }));
  const curMgr = readJson(join(root, 'current-manager.json'), 8192);
  let mgrVerified = false;
  try { verifyManagerSlot(curMgr.slotPath); mgrVerified = true; }
  catch (err) { findings.push({ severity: 'error', code: 'manager-slot-invalid', detail: err.message }); }

  let pipeOk = false;
  let pipePid = null;
  try {
    const ping = await sendSupervisorCommand(root, { cmd: 'ping' }, { timeoutMs: 1500 });
    pipeOk = Boolean(ping?.ok);
    pipePid = ping?.pid ?? null;
  } catch { /* Supervisor may be stopped. */ }

  let taskInfo = { checked: false };
  if (process.platform === 'win32') {
    const q = spawnSync('schtasks.exe', ['/Query', '/TN', cfg.taskName, '/FO', 'LIST'], {
      env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 10_000,
    });
    const statusMatch = /^Status:\s+(.+)$/mu.exec(q.stdout || '');
    taskInfo = { checked: true, backend: 'schtasks', name: cfg.taskName, registered: !q.error && q.status === 0, state: statusMatch ? statusMatch[1].trim() : null };
  } else if (process.platform === 'darwin') {
    taskInfo = queryLaunchdAgent(cfg.taskName);
  } else if (process.platform === 'linux') {
    taskInfo = querySystemdUserService(cfg.taskName, { taskMode: cfg.taskMode });
  }

  const cachePaths = resolveCachePaths(root, cfg);
  const countDir = d => (existsSync(d) ? readdirSync(d).filter(n => !n.startsWith('.')).length : 0);
  const cache = {
    blobsDir: cachePaths.blobsDir,
    envsDir: cachePaths.envsDir,
    blobCount: countDir(cachePaths.blobsDir),
    envCount: countDir(cachePaths.envsDir),
  };

  const docApplied = readAppliedLoadoutState(root);
  const docPolicies = activeSuitePolicies(cfg, docApplied);
  const suites = {};
  for (const [id, policy] of Object.entries(docPolicies)) {
    const suiteDir = resolveSuiteDir(root, id, policy);
    const outsideSwitchframe = !suiteDir.toLowerCase().startsWith(root.toLowerCase());
    let slotOk = false;
    let generation = null;
    let format = null;
    try {
      const snap = readInstalledSuiteSlot(suiteDir);
      slotOk = Boolean(snap);
      generation = snap?.generation ?? null;
      format = snap?.format ?? null;
    } catch (err) {
      findings.push({ severity: 'error', code: 'suite-slot-invalid', suiteId: id, detail: err.message });
    }
    suites[id] = { installRoot: suiteDir, outsideSwitchframe, rootPathLength: suiteDir.length, slotOk, format, generation };
  }

  const lastState = existsSync(join(root, 'state.json')) ? readJson(join(root, 'state.json'), FILE_LIMIT) : null;
  let docGateLedger = null;
  let docGateLedgerError = null;
  if (existsSync(gatesLedgerPath(root))) {
    try { docGateLedger = readGateLedger(root); }
    catch (err) {
      docGateLedgerError = err?.message || 'Invalid gates.json ledger';
      findings.push({ severity: 'error', code: 'gates-ledger-invalid', detail: docGateLedgerError });
    }
  }
  const health = buildHealthSnapshot(root, cfg, curMgr, lastState, docPolicies, docGateLedger, { mgrVerified, gateLedgerError: docGateLedgerError });
  if (health.manager.consecutiveFailures >= 1) {
    findings.push({
      severity: 'warning',
      code: 'manager-update-failures',
      count: health.manager.consecutiveFailures,
      detail: health.manager.lastError || 'Consecutive manager self-update failures detected',
    });
  }
  for (const [sid, sh] of Object.entries(health.suites)) {
    if (sh.consecutiveFailures >= 1) {
      findings.push({
        severity: 'warning',
        code: 'suite-update-failures',
        suiteId: sid,
        count: sh.consecutiveFailures,
        detail: sh.lastError || `Consecutive update failures detected for suite "${sid}"`,
      });
    }
  }
  if (health.reconcile.stale) {
    findings.push({
      severity: 'warning',
      code: 'reconcile-stale',
      ageMinutes: health.reconcile.ageMinutes,
      staleAfterMinutes: health.reconcile.staleAfterMinutes,
      hint: 'Last successful reconcile is older than expected cadence; inspect supervisor or OS scheduled task',
    });
  }

  const healthy = !findings.some(f => f.severity === 'error');
  return {
    healthy,
    checkedAt: new Date().toISOString(),
    root,
    tools,
    manager: { activeVersion: curMgr.version, verified: mgrVerified },
    supervisor: { pipe: supervisorPipePath(root), pipeOk, pid: pipePid },
    task: taskInfo,
    cache,
    suites,
    health,
    findings,
  };
}

// Strictly read-only passive observation: never fetches, installs, or starts an app.
export function status(rootInput) {
  const root = normalizeLocalPath(rootInput);
  const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
  const currentManager = readJson(join(root, 'current-manager.json'), 8192);
  const lastState = existsSync(join(root, 'state.json')) ? readJson(join(root, 'state.json'), FILE_LIMIT) : null;
  const supPath = join(root, 'runtime', 'supervisor.json');
  const legacyDaemonPath = join(root, 'daemon.json');
  let supervisor = null;
  for (const p of [supPath, legacyDaemonPath]) {
    if (existsSync(p)) {
      try {
        const info = readJson(p, 16384);
        supervisor = { ...info, alive: isProcessAlive(info.pid) };
        break;
      } catch { /* Try next. */ }
    }
  }

  const applied = readAppliedLoadoutState(root);
  const enrolledPolicies = activeSuitePolicies(cfg, applied);
  const suites = {};
  for (const [id, policy] of Object.entries(enrolledPolicies)) {
    const suiteDir = resolveSuiteDir(root, id, policy);
    let installed = null;
    try { installed = readInstalledSuiteSlot(suiteDir); } catch { /* Corrupted or absent. */ }
    let heartbeat = null;
    const hbPath = join(suiteDir, 'runtime', 'heartbeat.json');
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!existsSync(hbPath)) break;
      try {
        const hb = readJson(hbPath, 16384);
        heartbeat = { ...hb, alive: isProcessAlive(hb.pid) };
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
    }
    const peers = [];
    const peersDir = join(suiteDir, 'runtime', 'peers');
    if (existsSync(peersDir)) {
      for (const file of readdirSync(peersDir).sort()) {
        if (!file.endsWith('.json')) continue;
        try {
          const peer = readJson(join(peersDir, file), 16384);
          peers.push({ ...peer, alive: isProcessAlive(peer.pid) });
        } catch { /* Skip mid-write peer file. */ }
      }
    }
    suites[id] = {
      policy: policy.mode,
      installRoot: suiteDir,
      installed: installed ? {
        format: installed.format,
        generation: installed.generation ?? 1,
        revision: installed.revision,
        commit: installed.commit,
        installedByManager: installed.installedByManager,
        selectedAt: installed.selectedAt,
        slotDir: installed.slotDir,
        envDirs: installed.envDirs,
        apps: installed.apps?.map(a => ({ id: a.id, kind: a.kind, commands: a.commands })) ?? [],
        items: installed.items,
      } : null,
      serving: heartbeat,
      peers,
      lastReconcile: lastState?.suites?.[id] ?? null,
    };
  }

  let gateLedger = null;
  let gateLedgerError = null;
  if (existsSync(gatesLedgerPath(root))) {
    try { gateLedger = readGateLedger(root); }
    catch (err) { gateLedgerError = err?.message || 'Invalid gates.json ledger'; }
  }
  let effectiveLoadout = null;
  try { effectiveLoadout = readEffectiveLoadout(root)?.pointer ?? null; } catch { /* Report null if unreadable. */ }
  let appliedLedger = null;
  try {
    const l = readAppliedLedger(root);
    appliedLedger = {
      schemaVersion: l.schemaVersion,
      updatedAt: l.updatedAt,
      activeCount: Object.keys(l.active || {}).length,
      orphanedCount: Object.keys(l.orphaned || {}).length,
      pendingMaintenanceCount: Array.isArray(l.pendingMaintenance) ? l.pendingMaintenance.length : 0,
      systemDepRefcounts: l.systemDepRefcounts || {},
    };
  } catch { /* Report null if unreadable. */ }

  const health = buildHealthSnapshot(root, cfg, currentManager, lastState, enrolledPolicies, gateLedger, { gateLedgerError });

  return {
    observedAt: new Date().toISOString(),
    root,
    cachePaths: resolveCachePaths(root, cfg),
    taskName: cfg.taskName,
    taskMode: cfg.taskMode,
    cadenceMinutes: cfg.cadenceMinutes,
    configPollMinutes: cfg.configPollMinutes,
    syncRoot: resolveSyncRoot({ configuredSyncRoot: cfg.syncRoot !== undefined ? cfg.syncRoot : null }),
    supervisor,
    manager: {
      activeVersion: currentManager.version,
      commit: currentManager.commit ?? null,
      slotPath: currentManager.slotPath,
      selectedAt: currentManager.selectedAt,
      lastReconcile: lastState?.manager ?? null,
    },
    loadout: effectiveLoadout,
    ledger: appliedLedger,
    pendingGates: gateLedger ? gateLedger.pending : null,
    pendingLoadout: gateLedger ? gateLedger.pendingLoadout : null,
    lastGc: lastState?.gc ?? null,
    health,
    suites,
  };
}

function collectFilesRecursive(baseDir, currentDir, ignoreTop = new Set(), out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);
    const rel = full.slice(baseDir.length + 1).replaceAll('\\', '/');
    const top = rel.split('/')[0];
    if (ignoreTop.has(top) || entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) collectFilesRecursive(baseDir, full, ignoreTop, out);
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out;
}

function pruneEmptyDirs(baseDir, currentDir) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.git') continue;
    const full = join(currentDir, entry.name);
    pruneEmptyDirs(baseDir, full);
    try {
      if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
    } catch { /* Ignore. */ }
  }
}

export function promote(inputDir, targetDir, { simulateReleaseDir = null, releaseRepo = null, releaseTag = null, keepSimulatedReleases = 5 } = {}) {
  const src = normalizeLocalPath(inputDir);
  const dst = normalizeLocalPath(targetDir);
  ensureDir(dst);

  // Modular suite-v1 promotion: keeps suite.json tiny, writes split per-platform lock files under manifest/,
  // and prunes obsolete files from previous promotions so staging folders never accumulate stale bytes.
  const suiteSrcPath = join(src, 'suite.json');
  if (existsSync(suiteSrcPath)) {
    const suiteRaw = readJson(suiteSrcPath, FILE_LIMIT);
    const manifestDir = suiteRaw.manifestDir ? assertSafeRelPath(suiteRaw.manifestDir) : 'manifest';
    const simDir = simulateReleaseDir ? normalizeLocalPath(simulateReleaseDir) : null;
    const tag = releaseTag || (suiteRaw.release?.version ? `v${suiteRaw.release.version}` : 'v0.0.0-sim');
    const repoSlug = releaseRepo || suiteRaw.release?.repository || `local/${suiteRaw.suiteId}`;
    if (simDir && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repoSlug)) {
      throw new Error(`Invalid releaseRepo for simulated release: ${repoSlug}`);
    }
    const ignoreTop = new Set(['.git', 'node_modules', '.venv', ...(simDir ? ['release-assets'] : [])]);
    const allFiles = collectFilesRecursive(src, src, ignoreTop);
    const slotFiles = {};
    const keepRelPaths = new Set(['suite.json', `${manifestDir}/files.json`]);
    let totalBytes = 0;

    for (const { rel, full } of allFiles) {
      const bytes = readFileSync(full);
      totalBytes += bytes.length;
      const destFull = resolveContainedPath(dst, rel);
      ensureDir(dirname(destFull));
      replaceFile(destFull, bytes);
      keepRelPaths.add(rel);
      if (rel !== 'suite.json' && !rel.startsWith(`${manifestDir}/`)) {
        slotFiles[rel] = digest(bytes);
      }
    }

    let simulatedRelease = null;
    if (simDir) {
      const [owner, repo] = repoSlug.split('/');
      const repoReleasesRoot = ensureDir(join(simDir, owner, repo));
      const releaseOutDir = ensureDir(join(repoReleasesRoot, tag));
      const publishedAssets = [];
      const envsDir = join(dst, ...manifestDir.split('/'), 'envs');
      if (existsSync(envsDir)) {
        for (const entry of readdirSync(envsDir).sort()) {
          if (!entry.endsWith('.json')) continue;
          const envPath = join(envsDir, entry);
          const envSpec = readJson(envPath, MANIFEST_LIMIT);
          let mutated = false;
          for (const pkg of (envSpec.packages || [])) {
            const candidatePaths = [];
            if (pkg.localFile) candidatePaths.push(resolve(src, pkg.localFile));
            candidatePaths.push(join(src, 'release-assets', pkg.filename));
            const found = candidatePaths.find(p => existsSync(p) && lstatSync(p).isFile());
            if (!found) continue;
            const assetBytes = readFileSync(found);
            const assetSha = digest(assetBytes);
            replaceFile(join(releaseOutDir, pkg.filename), assetBytes);
            publishedAssets.push({ name: pkg.filename, bytes: assetBytes.length, sha256: assetSha });
            pkg.sha256 = assetSha;
            pkg.bytes = assetBytes.length;
            const ghRef = `gh-release:${repoSlug}@${tag}/${pkg.filename}`;
            const existingSources = Array.isArray(pkg.sources) ? pkg.sources.filter(s => s !== ghRef) : [];
            pkg.sources = [ghRef, ...existingSources];
            delete pkg.localFile;
            mutated = true;
          }
          if (mutated) {
            delete envSpec.envHash;
            writeJson(envPath, envSpec);
          }
        }
      }
      const releaseManifest = {
        format: 1,
        simulated: true,
        repository: repoSlug,
        tag,
        publishedAt: new Date().toISOString(),
        assets: publishedAssets,
      };
      writeJson(join(releaseOutDir, 'release-manifest.json'), releaseManifest);

      // Prune older simulated release tag directories beyond keepSimulatedReleases so local simulation stays bounded.
      const prunedTags = [];
      if (Number.isSafeInteger(keepSimulatedReleases) && keepSimulatedReleases >= 1) {
        const tagDirs = readdirSync(repoReleasesRoot, { withFileTypes: true })
          .filter(e => e.isDirectory() && !e.name.startsWith('.'))
          .map(e => ({ name: e.name, full: join(repoReleasesRoot, e.name), mtimeMs: statSync(join(repoReleasesRoot, e.name)).mtimeMs }))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        const keepTags = new Set([tag, ...tagDirs.slice(0, keepSimulatedReleases).map(t => t.name)]);
        for (const t of tagDirs) {
          if (keepTags.has(t.name)) continue;
          try { rmSync(t.full, { recursive: true, force: true }); prunedTags.push(t.name); } catch {}
        }
      }
      simulatedRelease = { directory: releaseOutDir, repository: repoSlug, tag, assetCount: publishedAssets.length, prunedTags };
    }

    const fileCount = allFiles.length + 1;
    const maxFiles = suiteRaw.budgets?.maxFileCount ?? STAGE_BUDGETS.maxDefaultFileCount;
    if (fileCount > maxFiles) {
      throw new Error(`Promoted suite exceeds file-count budget (${fileCount} > ${maxFiles}); bundle or compact assets to avoid Defender scan storms`);
    }

    const filesManifestRel = `${manifestDir}/files.json`;
    writeJson(resolveContainedPath(dst, filesManifestRel), {
      format: 1,
      fileCount: Object.keys(slotFiles).length,
      totalBytes,
      files: slotFiles,
    });

    const suiteOut = {
      ...suiteRaw,
      schemaVersion: 1,
      manifestDir,
      release: {
        ...(suiteRaw.release || {}),
        ...(simDir ? { repository: repoSlug, tag } : {}),
        promotedAt: suiteRaw.release?.promotedAt ?? new Date().toISOString(),
      },
      budgets: {
        ...(suiteRaw.budgets || {}),
        totalBytes,
        fileCount,
      },
    };
    writeJson(join(dst, 'suite.json'), suiteOut);
    if (!existsSync(join(dst, '.gitattributes'))) {
      replaceFile(join(dst, '.gitattributes'), Buffer.from('* -text\n', 'utf8'));
    }

    // Prune stale files from previous promotions inside dst (skipping .git and hidden dotfiles).
    const prunedStaleFiles = [];
    for (const { rel, full } of collectFilesRecursive(dst, dst, new Set(['.git']))) {
      if (!keepRelPaths.has(rel)) {
        rmSync(full, { force: true });
        prunedStaleFiles.push(rel);
      }
    }
    if (prunedStaleFiles.length) pruneEmptyDirs(dst, dst);

    const verified = readFolderFootprint(dst);
    return {
      event: 'promoted',
      format: 'suite-v1',
      suiteId: verified.footprint.suiteId,
      revision: verified.footprint.revision,
      shortSlotId: verified.footprint.shortSlotId,
      fileCount,
      totalBytes,
      prunedStaleFiles,
      folder: dst,
      ...(simulatedRelease ? { simulatedRelease } : {}),
    };
  }

  // Legacy catalog-v1 / catalog-set-v1 promotion.
  const listPath = join(src, 'suite-files.json');
  if (!existsSync(listPath)) {
    const bytes = readRegular(join(src, 'catalog.json'), CATALOG_LIMIT);
    const catalog = decodeCatalog(bytes);
    replaceFile(join(dst, 'catalog.json'), bytes);
    return { event: 'promoted', format: 'catalog-v1', revision: catalog.revision, folder: dst };
  }
  const names = readJson(listPath, 4096);
  checkCatalogNames(names);
  const files = Object.create(null);
  const objectsDir = ensureDir(join(dst, 'objects'));
  const keepObjectFiles = new Set();
  for (const name of [...names].sort()) {
    const data = readRegular(join(src, `${name}.json`), CATALOG_LIMIT);
    const rev = decodeCatalog(data).revision;
    files[name] = rev;
    keepObjectFiles.add(`${rev}.json`);
    replaceFile(join(objectsDir, `${rev}.json`), data);
  }
  const manifestBytes = Buffer.from(JSON.stringify({ format: 'catalog-set-v1', files }), 'utf8');
  replaceFile(join(dst, 'catalog.json'), manifestBytes);
  // Prune obsolete object blobs left behind in staging\objects\ from earlier promotions.
  for (const entry of readdirSync(objectsDir)) {
    if (entry.endsWith('.json') && !keepObjectFiles.has(entry)) {
      rmSync(join(objectsDir, entry), { force: true });
    }
  }
  return { event: 'promoted', format: 'catalog-set-v1', revision: digest(manifestBytes), folder: dst };
}

function launchViaWmi(commandLine) {
  if (process.platform !== 'win32') throw new Error('WMI launch requires Windows');
  const escaped = commandLine.replaceAll("'", "''");
  const script = `
    $ErrorActionPreference = 'Stop'
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escaped}' }
    if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed with code $($res.ReturnValue)" }
    [pscustomobject]@{ pid = [int]$res.ProcessId; returnValue = [int]$res.ReturnValue } | ConvertTo-Json -Compress
  `;
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', enc], {
    env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 45000,
  });
  if (r.error || r.status !== 0) throw new Error(`WMI launch failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return JSON.parse(r.stdout.trim());
}

export function sendSupervisorCommand(rootInput, payload, { timeoutMs = 5000 } = {}) {
  const root = normalizeLocalPath(rootInput);
  const pipe = supervisorPipePath(root);
  return new Promise((resolvePromise, rejectPromise) => {
    const sock = createConnection(pipe);
    let data = '';
    const timer = setTimeout(() => {
      sock.destroy();
      rejectPromise(new Error(`Supervisor IPC timeout on ${pipe}`));
    }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => { sock.write(`${JSON.stringify(payload)}\n`); });
    sock.on('data', chunk => {
      data += chunk;
      const nl = data.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        sock.end();
        try { resolvePromise(JSON.parse(data.slice(0, nl))); }
        catch (err) { rejectPromise(err); }
      }
    });
    sock.on('error', err => { clearTimeout(timer); rejectPromise(err); });
  });
}

// Switchframe Supervisor: clean user-session daemon owning fs.watch + 30-min backup config polling,
// remote reconcile timer, peer-restart service switchover, crash backoff, recurring jobs,
// manager self-switchover, and local Named Pipe CLI control (zero TCP ports).
/**
 * Zero-tolerance proactive retirement of superseded old-generation service peers:
 * - Writes a per-peer `.drain` signal file when any live peer has `generation !== activeGen`.
 * - Reaps explicitly idle peers (`activeWork === 0`) after a brief 2s grace period so old
 *   generations with zero work never linger in memory.
 * - Allows actively draining peers (`activeWork > 0`) up to `maxDrainSec` (default 120s),
 *   and peers without an explicit `activeWork` counter up to `drainGraceSec` (default 15s).
 * - Cleans up `.drain` signal files once the superseded PID exits.
 */
export function sweepSupersededServicePeers(suiteDir, {
  appId,
  activeGen,
  activePid = null,
  drainGraceSec = 15,
  maxDrainSec = 120,
  idleReapGraceMs = 2000,
  nowMs = Date.now(),
  drainTracker = new Map(),
  isAliveFn = isProcessAlive,
  killFn = (pid, sig) => {
    try { process.kill(pid, sig); } catch {
      try { process.kill(pid); } catch {}
    }
  },
} = {}) {
  const result = { signaled: [], reaped: [], draining: [], cleaned: [] };
  const peersDir = join(suiteDir, 'runtime', 'peers');
  if (!existsSync(peersDir) || !appId || !Number.isSafeInteger(activeGen)) return result;

  const escapedAppId = String(appId).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const peerFileRe = new RegExp(`^${escapedAppId}-gen(\\d+)\\.(json|drain)$`, 'u');
  const activeTrackKeys = new Set();

  for (const file of readdirSync(peersDir)) {
    const m = peerFileRe.exec(file);
    if (!m) continue;
    const ext = m[2];

    // Clean up orphaned `.drain` files whose peer JSON is missing or dead.
    if (ext === 'drain') {
      const jsonFile = `${file.slice(0, -'.drain'.length)}.json`;
      const jsonPath = join(peersDir, jsonFile);
      let stillAlive = false;
      if (existsSync(jsonPath)) {
        try {
          const p = readJson(jsonPath, 16384);
          if (p && p.appId === appId && Number.isSafeInteger(p.pid) && isAliveFn(p.pid) && p.generation !== activeGen) stillAlive = true;
        } catch {}
      }
      if (!stillAlive) {
        try { rmSync(join(peersDir, file), { force: true }); result.cleaned.push(file); } catch {}
      }
      continue;
    }

    let peer;
    try { peer = readJson(join(peersDir, file), 16384); } catch { continue; }
    if (!peer || !Number.isSafeInteger(peer.pid) || !Number.isSafeInteger(peer.generation)) continue;
    if (peer.appId && peer.appId !== appId) continue;
    if (peer.generation === activeGen || (activePid !== null && peer.pid === activePid)) continue;
    if (!isAliveFn(peer.pid)) continue;

    const trackKey = `${suiteDir}\0${appId}\0${peer.generation}\0${peer.pid}`;
    activeTrackKeys.add(trackKey);
    const drainFile = join(peersDir, `${appId}-gen${peer.generation}.drain`);

    let firstSeenMs = drainTracker.get(trackKey);
    if (firstSeenMs === undefined) {
      firstSeenMs = nowMs;
      drainTracker.set(trackKey, firstSeenMs);
      try {
        writeJson(drainFile, {
          appId,
          generation: peer.generation,
          pid: peer.pid,
          supersededByGen: activeGen,
          requestedAt: new Date(nowMs).toISOString(),
          reason: 'superseded',
        });
      } catch {}
      result.signaled.push({ pid: peer.pid, generation: peer.generation });
    }

    const elapsedMs = Math.max(0, nowMs - firstSeenMs);
    const hasExplicitWork = typeof peer.activeWork === 'number' && Number.isFinite(peer.activeWork);
    const effectiveDeadlineMs = hasExplicitWork
      ? (peer.activeWork <= 0 ? idleReapGraceMs : maxDrainSec * 1000)
      : (drainGraceSec * 1000);

    if (elapsedMs >= effectiveDeadlineMs) {
      // Graceful retirement was already requested via `.drain`; enforce the hard ceiling with SIGKILL on POSIX.
      killFn(peer.pid, 'SIGKILL');
      result.reaped.push({
        pid: peer.pid,
        generation: peer.generation,
        activeWork: hasExplicitWork ? peer.activeWork : null,
        elapsedMs,
      });
    } else {
      result.draining.push({
        pid: peer.pid,
        generation: peer.generation,
        activeWork: hasExplicitWork ? peer.activeWork : null,
        elapsedMs,
        deadlineMs: effectiveDeadlineMs,
      });
    }
  }

  for (const k of [...drainTracker.keys()]) {
    if (k.startsWith(`${suiteDir}\0${appId}\0`) && !activeTrackKeys.has(k)) {
      drainTracker.delete(k);
    }
  }
  return result;
}

export async function runSupervisor(rootInput, { localWatchOnly = false, configPollMs = null, skipInitialReconcile = false } = {}) {
  const root = normalizeLocalPath(rootInput);
  const runtimeDir = ensureDir(join(root, 'runtime'));
  const lockPath = join(runtimeDir, 'supervisor.lock');
  const supFile = join(runtimeDir, 'supervisor.json');
  const legacyDaemonFile = join(root, 'daemon.json');
  const configPath = join(root, 'config.json');
  const mgrPtrPath = join(root, 'current-manager.json');
  const dispatch = join(root, 'bin', 'dispatch.mjs');

  // Single-instance Supervisor lock (recover stale lock if previous PID died).
  let lockAcquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try { writeFileSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`); }
      finally { closeSync(fd); }
      lockAcquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const holder = readJson(lockPath, 2048);
        if (holder && isProcessAlive(holder.pid) && holder.pid !== process.pid) {
          return { event: 'already-running', pid: holder.pid };
        }
      } catch { /* Stale or unreadable. */ }
      rmSync(lockPath, { force: true });
    }
  }
  if (!lockAcquired) throw new Error(`Could not acquire Supervisor lock: ${lockPath}`);

  const startedAt = new Date().toISOString();
  let cycles = 0;
  let localTriggers = 0;
  let configReloads = 0;
  let configPolls = 0;
  let reconciling = false;
  let shuttingDown = false;
  let activeCfg = validateConfig(readJson(configPath, FILE_LIMIT));
  let activeMgrVersion = existsSync(mgrPtrPath) ? readJson(mgrPtrPath, 8192).version : null;
  let lastConfigHash = digest(readRegular(configPath, FILE_LIMIT));
  let intervalMs = Math.max(60 * 60 * 1000, activeCfg.cadenceMinutes * 60 * 1000);
  const effectiveConfigPollMs = Number.isSafeInteger(configPollMs) && configPollMs >= 50
    ? configPollMs
    : (activeCfg.configPollMinutes ? activeCfg.configPollMinutes * 60 * 1000 : DEFAULT_CONFIG_POLL_MS);
  let lastCycleAt = null;
  let sourceWatchers = [];
  let suiteWatchers = new Map();
  let loadoutWatcher = null;
  let remoteTimer = null;
  let configPollTimer = null;
  let peerSweepTimer = null;
  let localDebounce = null;
  let cfgDebounce = null;
  let loadoutDebounce = null;
  let ipcServer = null;
  let reconcilePending = null;
  let nextLaunchSeq = 0;

  // Managed service state keyed by `${suiteId}/${appId}`.
  // Tracks desired eligibility (`desiredEnabled`), manual IPC pause (`paused`), crash backoff,
  // per-launch identity (`launchId`), and retiring peer (`retiringPid`) independently so
  // disable -> enable during drain or backoff never miscounts crashes or overlaps two instances.
  const managedServices = new Map();
  const supersededDrainTracker = new Map();
  const jobTimers = new Map();
  const runningJobs = new Set();

  function readCommittedLoadoutSafe() {
    if (!existsSync(loadoutPointerPath(root))) return null;
    try { return readEffectiveLoadout(root); } catch (err) { return { corrupt: true, error: err.message }; }
  }

  function currentActivePolicies(cfg = activeCfg) {
    const lo = readCommittedLoadoutSafe();
    if (lo?.snapshot) return activeSuitePolicies(cfg, lo.snapshot);
    try { return activeSuitePolicies(cfg, readAppliedLoadoutState(root)); } catch { return { ...(cfg.suites || {}) }; }
  }

  function isServiceDesiredEnabled(suiteId, appId, committedLoadout = null, snap = null) {
    const lo = committedLoadout ?? readCommittedLoadoutSafe();
    const loSuite = lo?.snapshot?.suites?.[suiteId];
    const entry = lo?.snapshot?.apps?.[suiteId]?.[appId];
    // If loadout snapshot matches this slot revision (or no snap supplied), trust committed snapshot.
    if (entry && typeof entry.enabled === 'boolean' && (!snap || !loSuite || loSuite.revision === snap.revision)) {
      return entry.enabled;
    }
    // In loadout-managed mode, if a suite slot flipped ahead of loadout/current.json, defer launching
    // newly introduced or previously disabled services until the matching committed loadout publishes!
    if (lo?.snapshot && snap && loSuite && loSuite.revision !== snap.revision) {
      if (!entry || entry.enabled === false) return false;
      // Known existing service that was already enabled: still honor a newly declared default-dormant flag.
      if (snap.configDefaults?.[appId]?.enabled === false) return false;
      return true;
    }
    if (entry && entry.enabled === false) return false;
    if (snap?.configDefaults?.[appId] && typeof snap.configDefaults[appId].enabled === 'boolean') {
      return snap.configDefaults[appId].enabled;
    }
    if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
    return true;
  }

  function retirePeersInSuiteDir(suiteDir) {
    const peersDir = join(suiteDir, 'runtime', 'peers');
    if (!existsSync(peersDir)) return 0;
    let aliveCount = 0;
    for (const file of readdirSync(peersDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const peer = readJson(join(peersDir, file), 16384);
        if (peer && isProcessAlive(peer.pid)) {
          aliveCount++;
          try { process.kill(peer.pid, 'SIGTERM'); } catch {
            try { process.kill(peer.pid); } catch {}
          }
        }
      } catch { /* Ignore unreadable peer file. */ }
    }
    return aliveCount;
  }

  function findLiveAdoptedPeerPid(suiteDir, appId, gen) {
    const peerPath = join(suiteDir, 'runtime', 'peers', `${appId}-gen${gen}.json`);
    if (!existsSync(peerPath)) return null;
    try {
      const p = readJson(peerPath, 16384);
      if (p && p.status !== 'retired' && isProcessAlive(p.pid)) return p.pid;
    } catch { /* Ignore unreadable peer file. */ }
    return null;
  }

  const saveSupervisorState = () => {
    const lo = readCommittedLoadoutSafe();
    const payload = {
      pid: process.pid,
      startedAt,
      managerVersion: activeMgrVersion,
      cadenceMinutes: activeCfg.cadenceMinutes,
      configPollMs: effectiveConfigPollMs,
      intervalMs,
      localWatchOnly,
      pipe: supervisorPipePath(root),
      loadoutSnapshotHash: lo?.pointer?.snapshotHash ?? null,
      lastCycleAt,
      cycles,
      localTriggers,
      configReloads,
      configPolls,
      services: Object.fromEntries([...managedServices.entries()].map(([k, v]) => [k, {
        activeGen: v.activeGen,
        activeRevision: v.activeRevision,
        pid: v.pid,
        retiringPid: v.retiringPid,
        alive: isProcessAlive(v.pid),
        desiredEnabled: v.desiredEnabled,
        dormant: !v.desiredEnabled,
        crashes: v.crashes,
        paused: v.paused,
      }])),
    };
    try { writeJson(supFile, payload); } catch { /* Best-effort. */ }
    try { writeJson(legacyDaemonFile, payload); } catch { /* Legacy compat. */ }
  };

  function retireServicePeer(state, { onRetired = null } = {}) {
    if (state.backoffTimer) { clearTimeout(state.backoffTimer); state.backoffTimer = null; }
    if (state.adoptPollTimer) { clearInterval(state.adoptPollTimer); state.adoptPollTimer = null; }
    if (state.retirePollTimer) { clearInterval(state.retirePollTimer); state.retirePollTimer = null; }
    const pidToStop = state.pid || state.retiringPid;
    state.pid = null;
    state.launchId = ++nextLaunchSeq; // Invalidate any pending exit/backoff callbacks from prior launch!
    if (!pidToStop || !isProcessAlive(pidToStop)) {
      state.retiringPid = null;
      saveSupervisorState();
      if (onRetired) onRetired();
      return;
    }
    state.retiringPid = pidToStop;
    try { process.kill(pidToStop, 'SIGTERM'); } catch {
      try { process.kill(pidToStop); } catch {}
    }
    saveSupervisorState();
    const poll = setInterval(() => {
      if (shuttingDown) { clearInterval(poll); return; }
      if (!isProcessAlive(pidToStop)) {
        clearInterval(poll);
        if (state.retirePollTimer === poll) state.retirePollTimer = null;
        if (state.retiringPid === pidToStop) state.retiringPid = null;
        saveSupervisorState();
        if (onRetired) {
          onRetired();
        } else if (state.pendingRelaunch && state.desiredEnabled && !state.paused) {
          // Process queued relaunch for adopted peers (which have no owned child `exit` listener)!
          const pending = state.pendingRelaunch;
          state.pendingRelaunch = null;
          const pol = currentActivePolicies()[pending.suiteId];
          if (pol) reconcileSuiteRuntime(pending.suiteId, pol);
        }
      }
    }, 60);
    poll.unref();
    state.retirePollTimer = poll;
  }

  function spawnServicePeer(suiteId, suiteDir, snap, app, state) {
    // Re-verify committed loadout eligibility in the shared spawn path so deferred restarts
    // (pending crash-backoff retries or restart-service retirement callbacks) cannot bypass it.
    if (!shouldAllowCommittedServiceLaunch(readCommittedLoadoutSafe(), suiteId, snap.revision)) {
      state.pendingRelaunch = null;
      return;
    }
    // Wait until any retiring peer finishes exiting before spawning a replacement so two instances never overlap.
    if (state.retiringPid && isProcessAlive(state.retiringPid)) {
      state.pendingRelaunch = { suiteId, suiteDir, appId: app.id };
      return;
    }
    state.retiringPid = null;
    state.pendingRelaunch = null;

    const launch = resolveAppLaunch(suiteDir, snap, app, [], { root });
    const child = spawn(launch.exe, launch.args, {
      cwd: launch.dataDir,
      env: launch.env,
      windowsHide: true,
      shell: false,
      detached: true,
      stdio: 'ignore',
    });
    const gen = snap.generation ?? 1;
    const rev = snap.revision;
    const myLaunchId = ++nextLaunchSeq;
    state.launchId = myLaunchId;
    state.activeGen = gen;
    state.activeRevision = rev;
    state.pid = child.pid;
    state.startedAt = new Date().toISOString();
    saveSupervisorState();

    child.once('exit', () => {
      if (shuttingDown) return;
      // Ignore exits from superseded/retired/dormant/paused launches (never count intentional retirement as a crash!).
      if (state.launchId !== myLaunchId || !state.desiredEnabled || state.paused || state.activeGen !== gen || state.activeRevision !== rev) {
        if (state.retiringPid === child.pid) {
          state.retiringPid = null;
          if (state.retirePollTimer) { clearInterval(state.retirePollTimer); state.retirePollTimer = null; }
        }
        saveSupervisorState();
        if (state.pendingRelaunch && state.desiredEnabled && !state.paused) {
          const pending = state.pendingRelaunch;
          state.pendingRelaunch = null;
          const pol = currentActivePolicies()[pending.suiteId];
          if (pol) reconcileSuiteRuntime(pending.suiteId, pol);
        }
        return;
      }
      state.pid = null;
      state.crashes++;
      const threshold = app.service?.crashLoopThreshold ?? 5;
      if (state.crashes > threshold) {
        saveSupervisorState();
        return;
      }
      const minSec = app.service?.minBackoffSec ?? 2;
      const maxSec = app.service?.maxBackoffSec ?? 300;
      const delayMs = Math.min(maxSec, minSec * (2 ** (state.crashes - 1))) * 1000;
      if (state.backoffTimer) clearTimeout(state.backoffTimer);
      state.backoffTimer = setTimeout(() => {
        state.backoffTimer = null;
        if (shuttingDown || state.launchId !== myLaunchId || state.paused || !state.desiredEnabled || state.activeGen !== gen) return;
        const activePols = currentActivePolicies();
        if (!activePols[suiteId] || !isServiceDesiredEnabled(suiteId, app.id)) return;
        const lo = readCommittedLoadoutSafe();
        if (!shouldAllowCommittedServiceLaunch(lo, suiteId, rev)) return;
        try {
          const latest = readInstalledSuiteSlot(suiteDir);
          if (latest && latest.generation === gen && latest.revision === rev) {
            const latestApp = latest.apps.find(a => a.id === app.id);
            if (latestApp) spawnServicePeer(suiteId, suiteDir, latest, latestApp, state);
          }
        } catch { /* Will retry on next reconcile/watch. */ }
      }, delayMs);
      state.backoffTimer.unref();
      saveSupervisorState();
    });
    child.unref();
  }

  function reconcileSuiteRuntime(suiteId, policy, committedLoadout = null) {
    const suiteDir = resolveSuiteDir(root, suiteId, policy);
    let snap = null;
    try { snap = readInstalledSuiteSlot(suiteDir); } catch { return; }
    if (!snap || snap.format !== 'suite-v1') return;

    const lo = committedLoadout ?? readCommittedLoadoutSafe();
    // Fail closed if loadout/current.json exists but failed integrity verification or omits/mismatches
    // this suite (e.g. skipped because its bound harness overlay was unreadable) — cancel any pending
    // crash-backoff retry so a deferred/skipped target cannot respawn behind the loadout gate.
    if (!shouldAllowCommittedServiceLaunch(lo, suiteId, snap.revision)) {
      for (const [, state] of managedServices.entries()) {
        if (state.suiteId === suiteId && state.backoffTimer) {
          clearTimeout(state.backoffTimer);
          state.backoffTimer = null;
        }
      }
      return;
    }
    const activeAppKeys = new Set();
    for (const app of snap.apps) {
      if (app.kind === 'service') {
        const key = `${suiteId}/${app.id}`;
        activeAppKeys.add(key);
        let state = managedServices.get(key);
        if (!state) {
          state = {
            suiteId, appId: app.id, activeGen: null, activeRevision: null,
            launchId: 0, pid: null, retiringPid: null, pendingRelaunch: null,
            retirePollTimer: null, desiredEnabled: true, crashes: 0, backoffTimer: null, paused: false,
          };
          managedServices.set(key, state);
        }
        const gen = snap.generation ?? 1;
        const enabled = isServiceDesiredEnabled(suiteId, app.id, lo, snap);
        const wasEnabled = state.desiredEnabled;
        state.desiredEnabled = enabled;

        if (!enabled) {
          // App elected dormant: cancel retries and retire cleanly without marking paused or crashed!
          if (state.backoffTimer) { clearTimeout(state.backoffTimer); state.backoffTimer = null; }
          state.pendingRelaunch = null;
          if (state.pid && isProcessAlive(state.pid)) {
            retireServicePeer(state);
          } else {
            const adoptedPid = findLiveAdoptedPeerPid(suiteDir, app.id, gen);
            if (adoptedPid) {
              state.pid = adoptedPid;
              retireServicePeer(state);
            } else {
              state.pid = null;
              state.activeGen = gen;
              state.activeRevision = snap.revision;
              saveSupervisorState();
            }
          }
          continue;
        }

        // App is desired-enabled!
        if (!wasEnabled) {
          // Transitioning dormant -> enabled resets crash budget.
          state.crashes = 0;
        }
        if (state.paused && state.activeGen === gen) continue;

        // If a prior retirement is still draining, schedule relaunch right after it exits!
        if (state.retiringPid && isProcessAlive(state.retiringPid)) {
          state.pendingRelaunch = { suiteId, suiteDir, appId: app.id };
          if (!state.retirePollTimer) {
            retireServicePeer(state, {
              onRetired: () => {
                if (state.desiredEnabled && !state.paused) {
                  const pol = currentActivePolicies()[suiteId];
                  if (pol) reconcileSuiteRuntime(suiteId, pol);
                }
              },
            });
          }
          continue;
        }

        // On Supervisor restart/handoff, adopt an already-running live peer for the exact active gen
        // and monitor its liveness so crashes still follow restartPolicy/backoff!
        if (!state.pid && state.activeGen === null) {
          const adopted = findLiveAdoptedPeerPid(suiteDir, app.id, gen);
          if (adopted) {
            const myLaunchId = ++nextLaunchSeq;
            state.launchId = myLaunchId;
            state.pid = adopted;
            state.activeGen = gen;
            state.activeRevision = snap.revision;
            if (state.adoptPollTimer) clearInterval(state.adoptPollTimer);
            const adoptPoll = setInterval(() => {
              if (shuttingDown || state.launchId !== myLaunchId || state.pid !== adopted) {
                clearInterval(adoptPoll);
                if (state.adoptPollTimer === adoptPoll) state.adoptPollTimer = null;
                return;
              }
              if (!isProcessAlive(adopted)) {
                clearInterval(adoptPoll);
                if (state.adoptPollTimer === adoptPoll) state.adoptPollTimer = null;
                state.pid = null;
                if (!state.desiredEnabled || state.paused || state.activeGen !== gen || state.activeRevision !== snap.revision) {
                  saveSupervisorState();
                  return;
                }
                state.crashes++;
                const thr = app.service?.crashLoopThreshold ?? 5;
                if (state.crashes > thr) { saveSupervisorState(); return; }
                const minSec = app.service?.minBackoffSec ?? 2;
                const maxSec = app.service?.maxBackoffSec ?? 300;
                const delayMs = Math.min(maxSec, minSec * (2 ** (state.crashes - 1))) * 1000;
                if (state.backoffTimer) clearTimeout(state.backoffTimer);
                state.backoffTimer = setTimeout(() => {
                  state.backoffTimer = null;
                  if (shuttingDown || state.launchId !== myLaunchId || state.paused || !state.desiredEnabled) return;
                  const pol = currentActivePolicies()[suiteId];
                  if (pol && isServiceDesiredEnabled(suiteId, app.id)) reconcileSuiteRuntime(suiteId, pol);
                }, delayMs);
                state.backoffTimer.unref();
                saveSupervisorState();
              }
            }, 2000);
            adoptPoll.unref();
            state.adoptPollTimer = adoptPoll;
            saveSupervisorState();
            continue;
          }
        }

        const sameSelection = state.activeGen === gen && state.activeRevision === snap.revision;
        const threshold = app.service?.crashLoopThreshold ?? 5;
        // Honor active crash backoff and crash-loop suppression for the same generation during periodic polls!
        if (sameSelection && (state.backoffTimer !== null || state.crashes > threshold)) {
          continue;
        }
        const needLaunch = !sameSelection || !isProcessAlive(state.pid);
        if (needLaunch) {
          if (state.activeGen !== gen) {
            state.crashes = 0;
            state.paused = false;
            if (state.backoffTimer) { clearTimeout(state.backoffTimer); state.backoffTimer = null; }
          }
          if (app.service?.switchoverMode === 'in-process' && isProcessAlive(state.pid)) {
            state.activeGen = gen;
            state.activeRevision = snap.revision;
            saveSupervisorState();
          } else {
            spawnServicePeer(suiteId, suiteDir, snap, app, state);
          }
        }
        // Zero-tolerance sweep: signal and reap any superseded old-generation peers once idle or past drainGraceSec.
        sweepSupersededServicePeers(suiteDir, {
          appId: app.id,
          activeGen: gen,
          activePid: state.pid,
          drainGraceSec: app.service?.drainGraceSec ?? 15,
          maxDrainSec: app.service?.maxDrainSec ?? 120,
          drainTracker: supersededDrainTracker,
        });
      } else if (app.kind === 'job') {
        const jKey = `${suiteId}/${app.id}`;
        activeAppKeys.add(jKey);
        const enabled = isServiceDesiredEnabled(suiteId, app.id, lo, snap);
        if (!enabled) {
          if (jobTimers.has(jKey)) { clearInterval(jobTimers.get(jKey)); jobTimers.delete(jKey); }
          continue;
        }
        if (!jobTimers.has(jKey)) {
          const runJobOnce = async () => {
            if (shuttingDown) return;
            if (!currentActivePolicies()[suiteId] || !isServiceDesiredEnabled(suiteId, app.id)) return;
            if (runningJobs.has(jKey) && app.job.overlap === 'skip') return;
            runningJobs.add(jKey);
            let jobPinPath = null;
            const releaseJob = () => {
              if (jobPinPath) { try { rmSync(jobPinPath, { force: true }); } catch {} jobPinPath = null; }
              runningJobs.delete(jKey);
            };
            try {
              let latest = null;
              let latestApp = null;
              let jobLoadoutSnapPath = null;
              let jobSnapshotHash = null;
              await withSingleFlightLock(join(root, '.reconcile.lock'), () => {
                const jobLo = readCommittedLoadoutSafe();
                if (jobLo?.corrupt) return;
                if (!activeSuitePolicies(activeCfg, jobLo?.snapshot || readAppliedLoadoutState(root))[suiteId]) return;
                latest = readInstalledSuiteSlot(suiteDir);
                if (!latest) return;
                if (jobLo?.snapshot) {
                  const committedS = jobLo.snapshot.suites?.[suiteId];
                  if (!committedS || committedS.revision !== latest.revision) { latest = null; return; }
                  jobLoadoutSnapPath = jobLo.snapshotPath;
                  jobSnapshotHash = jobLo.pointer.snapshotHash;
                }
                latestApp = latest.apps?.find(a => a.id === app.id) || null;
                if (!latestApp || !isServiceDesiredEnabled(suiteId, app.id, jobLo, latest)) { latestApp = null; return; }
                const pinsDir = ensureDir(join(loadoutDir(root), 'pins'));
                const pinSeq = ++nextLaunchSeq;
                jobPinPath = join(pinsDir, `job-${process.pid}-${pinSeq}.json`);
                writeJson(jobPinPath, {
                  pid: process.pid,
                  snapshotHash: jobSnapshotHash,
                  suiteDir,
                  slotId: latest.shortSlotId ?? null,
                  revision: latest.revision ?? null,
                  createdAt: new Date().toISOString(),
                });
              }, { timeoutMs: 5_000 });
              if (latest && latestApp) {
                const launch = resolveAppLaunch(suiteDir, latest, latestApp, [], { root, loadoutSnapshotPath: jobLoadoutSnapPath });
                const jChild = spawn(launch.exe, launch.args, {
                  cwd: launch.dataDir, env: launch.env, windowsHide: true, shell: false, stdio: 'ignore',
                });
                if (jobPinPath && Number.isSafeInteger(jChild.pid)) {
                  // Tie pin liveness to the actual job child PID so GC protects its files even across Supervisor handoff!
                  try {
                    writeJson(jobPinPath, {
                      pid: jChild.pid,
                      snapshotHash: jobSnapshotHash,
                      suiteDir,
                      slotId: latest.shortSlotId ?? null,
                      revision: latest.revision ?? null,
                      createdAt: new Date().toISOString(),
                    });
                  } catch { /* Keep Supervisor-PID pin if update fails. */ }
                }
                const killT = setTimeout(() => { try { jChild.kill(); } catch {} }, (latestApp.job?.timeoutSec ?? 60) * 1000);
                killT.unref();
                jChild.once('exit', () => { clearTimeout(killT); releaseJob(); });
                jChild.once('error', () => { clearTimeout(killT); releaseJob(); });
              } else {
                releaseJob();
              }
            } catch { releaseJob(); }
          };
          const t = setInterval(runJobOnce, app.job.intervalSec * 1000);
          t.unref();
          jobTimers.set(jKey, t);
        }
      }
    }
    // Retire any managed services removed from this suite's app list
    for (const [sKey, st] of [...managedServices.entries()]) {
      if (sKey.startsWith(`${suiteId}/`) && !activeAppKeys.has(sKey)) {
        st.desiredEnabled = false;
        retireServicePeer(st);
        managedServices.delete(sKey);
      }
    }
    // Clear timers for removed jobs of this suite
    for (const [jKey, t] of [...jobTimers.entries()]) {
      if (jKey.startsWith(`${suiteId}/`) && !activeAppKeys.has(jKey)) {
        clearInterval(t);
        jobTimers.delete(jKey);
      }
    }
  }

  let lastWatchedSourceKey = '';

  function refreshSourceWatchers(cfg, policies) {
    const watchDirs = new Set();
    if (cfg.loadout?.source?.mode === 'local-folder') {
      const fDir = cfg.loadout.source.folder;
      watchDirs.add(fDir);
      try { watchDirs.add(dirname(resolveContainedPath(fDir, cfg.loadout.source.file))); } catch {}
    } else if (cfg.loadout?.source?.mode === 'sync-folder') {
      const sr = resolveSyncRoot({ configuredSyncRoot: cfg.loadout.source.syncRoot !== undefined ? cfg.loadout.source.syncRoot : (cfg.syncRoot !== undefined ? cfg.syncRoot : null) });
      if (sr.found && sr.path) {
        watchDirs.add(sr.path);
        try { watchDirs.add(dirname(resolveContainedPath(sr.path, cfg.loadout.source.file))); } catch {}
      }
    }
    for (const [id, policy] of Object.entries(policies)) {
      const suiteDir = ensureDir(resolveSuiteDir(root, id, policy));
      if (policy.mode === 'local-dev') watchDirs.add(policy.folder ?? join(suiteDir, 'staging'));
      else if (policy.mode === 'local-folder') watchDirs.add(policy.folder);
      else if (policy.mode === 'local-pin') {
        watchDirs.add(policy.pinCheckout);
        if (existsSync(join(policy.pinCheckout, '.git'))) watchDirs.add(join(policy.pinCheckout, '.git'));
        if (existsSync(join(policy.pinCheckout, '.git', 'refs', 'heads'))) watchDirs.add(join(policy.pinCheckout, '.git', 'refs', 'heads'));
      }
    }
    const key = [...watchDirs].sort().join('|');
    if (key === lastWatchedSourceKey) return;
    lastWatchedSourceKey = key;
    for (const w of sourceWatchers) { try { w.close(); } catch {} }
    sourceWatchers = [];
    for (const dir of watchDirs) {
      try {
        if (existsSync(dir)) {
          const w = fsWatch(dir, { persistent: true }, (_ev, name) => {
            if (name && name.startsWith('.tmp-')) return;
            onLocalChange();
          });
          w.on('error', () => {});
          sourceWatchers.push(w);
        }
      } catch { /* Scheduled reconcile remains as fallback. */ }
    }
  }

  function reconcileAllEnrolledRuntimes() {
    const lo = readCommittedLoadoutSafe();
    const policies = currentActivePolicies();
    const activeIds = new Set(Object.keys(policies));

    // Retire services & jobs belonging to suites withdrawn from active membership!
    for (const [sKey, st] of [...managedServices.entries()]) {
      if (!activeIds.has(st.suiteId)) {
        st.desiredEnabled = false;
        retireServicePeer(st);
        managedServices.delete(sKey);
      }
    }
    // Also discover & signal any surviving detached peers of withdrawn suites across Supervisor restarts!
    // Read-only on applied.json: locked GC removes retiredSuites entries only after reclaiming their roots.
    try {
      const appState = readAppliedLoadoutState(root);
      const activeRoots = new Set(Object.entries(policies).map(([sid, p]) => resolveSuiteDir(root, sid, p).toLowerCase()));
      for (const info of Object.values(appState.retiredSuites || {})) {
        if (info?.installRoot && !activeRoots.has(info.installRoot.toLowerCase()) && existsSync(info.installRoot)) {
          retirePeersInSuiteDir(info.installRoot);
        }
      }
    } catch { /* Best-effort retired peer signaling. */ }
    for (const [jKey, t] of [...jobTimers.entries()]) {
      const sid = jKey.split('/')[0];
      if (!activeIds.has(sid)) {
        clearInterval(t);
        jobTimers.delete(jKey);
      }
    }
    // Sync suite watchers & local source watchers for newly enrolled / withdrawn suites
    for (const [sid, w] of [...suiteWatchers.entries()]) {
      if (!activeIds.has(sid)) {
        try { w.close(); } catch {}
        suiteWatchers.delete(sid);
      }
    }
    refreshSourceWatchers(activeCfg, policies);
    for (const [id, policy] of Object.entries(policies)) {
      const suiteDir = ensureDir(resolveSuiteDir(root, id, policy));
      if (!suiteWatchers.has(id)) {
        try {
          let sDebounce = null;
          const sw = fsWatch(suiteDir, { persistent: true }, (_ev, name) => {
            if (name && name !== 'current.json') return;
            if (sDebounce) clearTimeout(sDebounce);
            sDebounce = setTimeout(() => {
              sDebounce = null;
              const curPol = currentActivePolicies()[id];
              if (curPol) reconcileSuiteRuntime(id, curPol);
            }, 40);
          });
          sw.on('error', () => {});
          suiteWatchers.set(id, sw);
        } catch { /* Fallback sweep still checks. */ }
      }
      reconcileSuiteRuntime(id, policy, lo);
    }
    saveSupervisorState();
  }

  // Asynchronous reconcile child with single coalesced follow-up so Named Pipe IPC stays responsive!
  const runReconcileChild = (extraArgs, isLocal) => {
    if (shuttingDown) return;
    if (reconciling) {
      // Coalesce at most one follow-up; a full reconcile supersedes a local-only one.
      if (!reconcilePending || (reconcilePending.isLocal && !isLocal)) {
        reconcilePending = { extraArgs, isLocal };
      }
      return;
    }
    reconciling = true;
    const child = spawn(process.execPath, [dispatch, 'reconcile', ...extraArgs], {
      cwd: root,
      env: buildMinimalEnv({ extraPath: [dirname(process.execPath)] }),
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
    });
    const killTimer = setTimeout(() => { try { child.kill(); } catch {} }, 360_000);
    killTimer.unref();
    const finish = () => {
      clearTimeout(killTimer);
      reconciling = false;
      if (shuttingDown) return;
      if (isLocal) localTriggers++; else cycles++;
      lastCycleAt = new Date().toISOString();
      reconcileAllEnrolledRuntimes();
      checkConfigAndManager(false);
      if (reconcilePending) {
        const next = reconcilePending;
        reconcilePending = null;
        runReconcileChild(next.extraArgs, next.isLocal);
      }
    };
    child.once('exit', finish);
    child.once('error', finish);
  };

  const onLocalChange = () => {
    if (localDebounce) clearTimeout(localDebounce);
    localDebounce = setTimeout(() => { localDebounce = null; runReconcileChild(['--local-only'], true); }, 200);
  };

  function closeWatchers() {
    for (const w of sourceWatchers) { try { w.close(); } catch {} }
    sourceWatchers = [];
    lastWatchedSourceKey = '';
    for (const w of suiteWatchers.values()) { try { w.close(); } catch {} }
    suiteWatchers.clear();
    if (loadoutWatcher) { try { loadoutWatcher.close(); } catch {} loadoutWatcher = null; }
  }

  function applyConfig(cfg, isReload) {
    activeCfg = cfg;
    intervalMs = Math.max(60 * 60 * 1000, cfg.cadenceMinutes * 60 * 1000);
    closeWatchers();

    // Watch <root>/loadout for atomic current.json commits (gate release, config-only update, rollback).
    try {
      const loDir = ensureDir(loadoutDir(root));
      loadoutWatcher = fsWatch(loDir, { persistent: true }, (_ev, name) => {
        if (name && name !== 'current.json') return;
        if (loadoutDebounce) clearTimeout(loadoutDebounce);
        loadoutDebounce = setTimeout(() => {
          loadoutDebounce = null;
          reconcileAllEnrolledRuntimes();
        }, 50);
      });
      loadoutWatcher.on('error', () => {});
    } catch { /* Backup poll still refreshes committed loadout. */ }

    reconcileAllEnrolledRuntimes();

    if (remoteTimer) { clearInterval(remoteTimer); remoteTimer = null; }
    if (!localWatchOnly) {
      remoteTimer = setInterval(() => runReconcileChild([], false), intervalMs);
    }
    if (isReload) configReloads++;
    saveSupervisorState();
  }

  let lastLocalOverridesSig = existsSync(localOverridesPath(root))
    ? (() => { try { return digest(readRegular(localOverridesPath(root), FILE_LIMIT)); } catch { return null; } })()
    : null;

  function checkConfigAndManager(fromPoll = false) {
    if (fromPoll) configPolls++;
    try {
      const rawBytes = readRegular(configPath, FILE_LIMIT);
      const nextHash = digest(rawBytes);
      if (nextHash !== lastConfigHash) {
        const nextCfg = validateConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)));
        const overlaysOrLoadoutChanged =
          JSON.stringify(nextCfg.harnessOverlays || {}) !== JSON.stringify(activeCfg.harnessOverlays || {})
          || JSON.stringify(nextCfg.loadout || null) !== JSON.stringify(activeCfg.loadout || null)
          || (nextCfg.syncRoot ?? null) !== (activeCfg.syncRoot ?? null);
        lastConfigHash = nextHash;
        applyConfig(nextCfg, true);
        if (overlaysOrLoadoutChanged) onLocalChange();
      } else if (fromPoll) {
        reconcileAllEnrolledRuntimes();
      }
    } catch { /* Keep previous valid config active while an edit is transient or invalid. */ }

    // Detect local-overrides.json edits (live fs.watch or 30-min backup poll) and refresh committed snapshot!
    try {
      const loPath = localOverridesPath(root);
      if (existsSync(loPath)) {
        const sig = digest(readRegular(loPath, FILE_LIMIT));
        if (sig !== lastLocalOverridesSig) {
          lastLocalOverridesSig = sig;
          onLocalChange();
        }
      }
    } catch { /* Ignore transient mid-edit read errors. */ }

    // Check for Switchframe manager self-switchover (zero UAC!)
    try {
      if (existsSync(mgrPtrPath)) {
        const ptr = readJson(mgrPtrPath, 8192);
        if (activeMgrVersion && ptr.version && ptr.version !== activeMgrVersion) {
          handoffToNewSupervisor();
        }
      }
    } catch { /* Ignore transient read errors. */ }
  }

  function cleanupAndExit(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (remoteTimer) clearInterval(remoteTimer);
    if (configPollTimer) clearInterval(configPollTimer);
    if (peerSweepTimer) clearInterval(peerSweepTimer);
    if (localDebounce) clearTimeout(localDebounce);
    if (cfgDebounce) clearTimeout(cfgDebounce);
    if (loadoutDebounce) clearTimeout(loadoutDebounce);
    for (const t of jobTimers.values()) clearInterval(t);
    for (const s of managedServices.values()) {
      if (s.backoffTimer) clearTimeout(s.backoffTimer);
      if (s.adoptPollTimer) clearInterval(s.adoptPollTimer);
      if (s.retirePollTimer) clearInterval(s.retirePollTimer);
    }
    closeWatchers();
    try { cfgWatcher?.close(); } catch {}
    try { ipcServer?.close(); } catch {}
    if (process.platform !== 'win32') {
      try { rmSync(supervisorPipePath(root), { force: true }); } catch {}
    }
    try { rmSync(lockPath, { force: true }); } catch {}
    process.exit(code);
  }

  function handoffToNewSupervisor() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (remoteTimer) clearInterval(remoteTimer);
    if (configPollTimer) clearInterval(configPollTimer);
    if (peerSweepTimer) clearInterval(peerSweepTimer);
    closeWatchers();
    try { cfgWatcher?.close(); } catch {}
    try { ipcServer?.close(); } catch {}
    try { rmSync(lockPath, { force: true }); } catch {}
    // Re-trigger the registered RunLevel=Limited task (zero UAC) only when that task actually runs supervisor;
    // otherwise (legacy reconcile-mode tasks or --local-only) spawn a clean detached successor supervisor directly.
    const env = buildMinimalEnv({ extraPath: [dirname(process.execPath)] });
    let triggered = false;
    if (!localWatchOnly && activeCfg.taskName && activeCfg.taskMode === 'supervisor') {
      if (process.platform === 'win32' && !/reconcile/iu.test(activeCfg.taskName)) {
        const q = spawnSync('schtasks.exe', ['/Run', '/TN', activeCfg.taskName], { env, windowsHide: true, shell: false, timeout: 10_000 });
        triggered = !q.error && q.status === 0;
      } else if (process.platform === 'darwin') {
        triggered = triggerLaunchdAgent(activeCfg.taskName).ok;
      } else if (process.platform === 'linux') {
        triggered = triggerSystemdUserService(activeCfg.taskName).ok;
      }
    }
    if (!triggered) {
      const child = spawn(process.execPath, [dispatch, 'supervisor', ...(localWatchOnly ? ['--local-only'] : [])], {
        cwd: root, env, windowsHide: true, shell: false, detached: true, stdio: 'ignore',
      });
      child.unref();
    }
    process.exit(0);
  }

  // Local-only per-user Named Pipe (Windows) / Unix domain socket (POSIX) for CLI control.
  const pipePath = supervisorPipePath(root);
  if (process.platform !== 'win32') rmSync(pipePath, { force: true });
  ipcServer = createNetServer(socket => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let response;
      try {
        const req = JSON.parse(line);
        if (req.cmd === 'ping') {
          response = { ok: true, pid: process.pid, managerVersion: activeMgrVersion, startedAt };
        } else if (req.cmd === 'status') {
          response = { ok: true, pid: process.pid, configReloads, configPolls, cycles, localTriggers, services: Object.fromEntries([...managedServices.entries()].map(([k, v]) => [k, { activeGen: v.activeGen, pid: v.pid, retiringPid: v.retiringPid, alive: isProcessAlive(v.pid), desiredEnabled: v.desiredEnabled, dormant: !v.desiredEnabled, crashes: v.crashes, paused: v.paused }])) };
        } else if (req.cmd === 'reload-config') {
          checkConfigAndManager(false);
          response = { ok: true, configReloads };
        } else if (req.cmd === 'restart-service') {
          const key = `${req.suiteId}/${req.appId}`;
          const st = managedServices.get(key);
          const restartLo = readCommittedLoadoutSafe();
          if (restartLo?.corrupt) {
            throw new Error(`Refusing restart for ${key}: committed loadout verification failed (${restartLo.error})`);
          }
          const pol = currentActivePolicies()[req.suiteId];
          if (!pol) throw new Error(`Unknown or withdrawn suite: ${req.suiteId}`);
          if (!isServiceDesiredEnabled(req.suiteId, req.appId, restartLo)) {
            throw new Error(`Service ${key} is currently dormant by effective loadout configuration`);
          }
          const sDir = resolveSuiteDir(root, req.suiteId, pol);
          const snap = readInstalledSuiteSlot(sDir);
          if (restartLo?.snapshot) {
            const committedS = restartLo.snapshot.suites?.[req.suiteId];
            if (!committedS || committedS.revision !== snap?.revision) {
              throw new Error(`Refusing restart for ${key}: suite selection is not yet committed in effective loadout`);
            }
          }
          const app = snap?.apps?.find(a => a.id === req.appId && a.kind === 'service');
          if (!app) throw new Error(`Unknown service ${key}`);
          const nextState = st || {
            suiteId: req.suiteId, appId: req.appId, activeGen: null, activeRevision: null,
            launchId: 0, pid: null, retiringPid: null, pendingRelaunch: null,
            retirePollTimer: null, desiredEnabled: true, crashes: 0, backoffTimer: null, paused: false,
          };
          nextState.desiredEnabled = true;
          nextState.paused = false;
          nextState.crashes = 0;
          // Queue relaunch BEFORE retiring so both owned-child exit handler and poll path restart cleanly!
          nextState.pendingRelaunch = { suiteId: req.suiteId, suiteDir: sDir, appId: req.appId };
          managedServices.set(key, nextState);
          retireServicePeer(nextState, {
            onRetired: () => {
              if (nextState.pendingRelaunch && nextState.desiredEnabled && !nextState.paused && currentActivePolicies()[req.suiteId]) {
                nextState.pendingRelaunch = null;
                const latest = readInstalledSuiteSlot(sDir);
                const latestApp = latest?.apps?.find(a => a.id === req.appId && a.kind === 'service');
                if (latest && latestApp) spawnServicePeer(req.suiteId, sDir, latest, latestApp, nextState);
              }
            },
          });
          response = { ok: true, service: key, pid: nextState.pid, retiringPid: nextState.retiringPid, generation: nextState.activeGen };
        } else if (req.cmd === 'stop-service') {
          const key = `${req.suiteId}/${req.appId}`;
          const st = managedServices.get(key);
          if (st) {
            st.paused = true;
            retireServicePeer(st);
          }
          response = { ok: true, service: key, stopped: true };
        } else if (req.cmd === 'gc') {
          try {
            response = { ok: true, gc: await gcAsync(root, { timeoutMs: 2000 }) };
          } catch (err) {
            response = { ok: false, busy: /Timed out waiting for single-flight lock/u.test(err.message), error: err.message };
          }
        } else if (req.cmd === 'shutdown') {
          socket.end(`${JSON.stringify({ ok: true, shuttingDown: true })}\n`, () => cleanupAndExit(0));
          return;
        } else {
          response = { ok: false, error: `Unknown command: ${req.cmd}` };
        }
      } catch (err) {
        response = { ok: false, error: err.message };
      }
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  ipcServer.on('error', () => { /* Continue without IPC if pipe is unavailable. */ });
  ipcServer.listen(pipePath);

  applyConfig(activeCfg, false);

  // Watch config.json, current-manager.json, and local-overrides.json via OS fs.watch
  let cfgWatcher = null;
  try {
    cfgWatcher = fsWatch(root, { persistent: true }, (_ev, name) => {
      if (name && name !== 'config.json' && name !== 'current-manager.json' && name !== 'local-overrides.json') return;
      if (cfgDebounce) clearTimeout(cfgDebounce);
      cfgDebounce = setTimeout(() => { cfgDebounce = null; checkConfigAndManager(false); }, 150);
    });
    cfgWatcher.on('error', () => {});
  } catch { /* Backup config poll guarantees reload even if fs.watch fails. */ }

  // Guaranteed 30-minute backup config poll, independent of remote polling interval!
  configPollTimer = setInterval(() => checkConfigAndManager(true), effectiveConfigPollMs);

  // Zero-tolerance superseded-peer sweep (5s): proactively signals and reaps idle old-generation daemons.
  peerSweepTimer = setInterval(() => {
    if (shuttingDown) return;
    const lo = readCommittedLoadoutSafe();
    const pols = currentActivePolicies();
    for (const [sid, pol] of Object.entries(pols)) {
      const sDir = resolveSuiteDir(root, sid, pol);
      let snap = null;
      try { snap = readInstalledSuiteSlot(sDir); } catch { continue; }
      if (!snap || snap.format !== 'suite-v1') continue;
      if (!shouldAllowCommittedServiceLaunch(lo, sid, snap.revision)) continue;
      const gen = snap.generation ?? 1;
      for (const app of (snap.apps || [])) {
        if (app.kind !== 'service') continue;
        const st = managedServices.get(`${sid}/${app.id}`);
        sweepSupersededServicePeers(sDir, {
          appId: app.id,
          activeGen: gen,
          activePid: st?.pid ?? null,
          drainGraceSec: app.service?.drainGraceSec ?? 15,
          maxDrainSec: app.service?.maxDrainSec ?? 120,
          drainTracker: supersededDrainTracker,
        });
      }
    }
  }, 5000);
  peerSweepTimer.unref();

  if (!localWatchOnly && !skipInitialReconcile) {
    runReconcileChild([], false);
  }

  process.on('SIGTERM', () => cleanupAndExit(0));
  process.on('SIGINT', () => cleanupAndExit(0));
}

export const runDaemon = runSupervisor;

export function shouldAllowCommittedServiceLaunch(lo, suiteId, rev) {
  if (lo?.corrupt) return false;
  if (lo?.snapshot) {
    const committedSuite = lo.snapshot.suites?.[suiteId];
    if (!committedSuite || committedSuite.revision !== rev) return false;
  }
  return true;
}

export function startSupervisor(rootInput, { localWatchOnly = false, configPollMs = null } = {}) {
  const root = normalizeLocalPath(rootInput);
  const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
  for (const p of [join(root, 'runtime', 'supervisor.json'), join(root, 'daemon.json')]) {
    if (existsSync(p)) {
      try {
        const existing = readJson(p, 8192);
        if (isProcessAlive(existing.pid)) return { started: false, alreadyRunning: true, pid: existing.pid };
      } catch { /* Launch fresh below. */ }
    }
  }
  const env = buildMinimalEnv({ extraPath: [dirname(process.execPath)] });
  // Prefer triggering the registered OS supervisor service so launch is born cleanly outside SSH.
  if (!localWatchOnly && !configPollMs && cfg.taskMode === 'supervisor') {
    if (process.platform === 'win32') {
      const q = spawnSync('schtasks.exe', ['/Query', '/TN', cfg.taskName], { env, windowsHide: true, shell: false, timeout: 10_000 });
      if (!q.error && q.status === 0) {
        const r = spawnSync('schtasks.exe', ['/Run', '/TN', cfg.taskName], { env, windowsHide: true, shell: false, timeout: 10_000 });
        if (!r.error && r.status === 0) return { started: true, via: 'scheduled-task', taskName: cfg.taskName };
      }
    } else if (process.platform === 'darwin') {
      const r = triggerLaunchdAgent(cfg.taskName);
      if (r.ok) return { started: true, via: 'launchd', label: r.label };
    } else if (process.platform === 'linux') {
      const r = triggerSystemdUserService(cfg.taskName);
      if (r.ok) return { started: true, via: 'systemd-user', unit: r.unit };
    }
  }
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  if (process.platform !== 'win32') {
    const args = [dispatch, 'supervisor'];
    if (localWatchOnly) args.push('--local-only');
    if (configPollMs) args.push('--config-poll-ms', String(configPollMs));
    const child = spawn(process.execPath, args, {
      cwd: root,
      env,
      shell: false,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { started: true, via: 'detached-posix', pid: child.pid };
  }
  const flag = localWatchOnly ? ' --local-only' : '';
  const pollFlag = configPollMs ? ` --config-poll-ms ${configPollMs}` : '';
  const cmd = `conhost.exe --headless "${process.execPath}" "${dispatch}" supervisor${flag}${pollFlag}`;
  const launched = launchViaWmi(cmd);
  return { started: true, via: 'wmi', localWatchOnly, launcherPid: launched.pid };
}

export const startDaemon = startSupervisor;

export function startResidentApp(rootInput, suiteId) {
  const root = normalizeLocalPath(rootInput);
  const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
  if (!Object.hasOwn(cfg.suites, suiteId)) throw new Error(`Unknown suite: ${suiteId}`);
  if (process.platform !== 'win32') throw new Error('Resident app launch requires Windows');
  const suiteDir = resolveSuiteDir(root, suiteId, cfg.suites[suiteId]);
  const portPath = join(suiteDir, 'runtime', 'port.json');
  if (existsSync(portPath)) {
    try {
      const info = readJson(portPath, 4096);
      if (isProcessAlive(info.pid)) return { started: false, alreadyRunning: true, suiteId, pid: info.pid };
    } catch { /* Launch fresh below. */ }
  }
  const appTask = `${cfg.taskName}-App-${suiteId}`;
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const nodeExe = process.execPath;
  const xml = buildWindowsTaskXml({
    args: `--headless "${nodeExe}" "${dispatch}" serve-app --suite "${suiteId}"`,
    includeRepeat: false,
    includeLogon: true,
    executionTimeLimit: 'P30D',
    restartOnFailure: false,
    priority: 4,
  });
  const r = registerTaskXmlWithSchtasks(root, appTask, xml);
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim();
    throw new Error(`Failed to register resident app task: ${detail}`);
  }
  const runRes = spawnSync('schtasks.exe', ['/Run', '/TN', appTask], {
    env: buildMinimalEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000,
  });
  if (runRes.error || runRes.status !== 0) {
    const detail = (runRes.stderr || runRes.stdout || runRes.error?.message || `exit ${runRes.status}`).trim();
    throw new Error(`Failed to launch resident app task: ${detail}`);
  }
  return { started: true, taskName: appTask, suiteId };
}

export function uninstall(rootInput, { removeFiles = false, removeSuiteFiles = false } = {}) {
  const root = normalizeLocalPath(rootInput);
  let taskResult = { removed: false };
  const removedAppTasks = [];
  const stoppedPids = [];
  const suiteDirsToClean = [];

  for (const p of [join(root, 'runtime', 'supervisor.json'), join(root, 'daemon.json')]) {
    if (existsSync(p)) {
      try {
        const info = readJson(p, 16384);
        if (isProcessAlive(info.pid)) {
          process.kill(info.pid);
          stoppedPids.push(info.pid);
        }
      } catch { /* Already exited. */ }
    }
  }

  if (existsSync(join(root, 'config.json'))) {
    const cfg = validateConfig(readVersionedState(join(root, 'config.json'), { limit: FILE_LIMIT, label: 'config.json' }));
    if (process.platform === 'win32') taskResult = unregisterWindowsTask(cfg.taskName);
    else if (process.platform === 'darwin') taskResult = unregisterLaunchdAgent(cfg.taskName);
    else if (process.platform === 'linux') taskResult = unregisterSystemdUserService(cfg.taskName);
    else taskResult = { removed: false, platform: process.platform };
    let applied = null;
    try { applied = readAppliedLoadoutState(root); } catch {}
    const enrolled = activeSuitePolicies(cfg, applied);
    const seenRoots = new Set();
    const suitesToStop = [];
    for (const [id, policy] of Object.entries(enrolled)) {
      const sDir = resolveSuiteDir(root, id, policy);
      const rk = process.platform === 'win32' ? sDir.toLowerCase() : sDir;
      if (!seenRoots.has(rk)) { seenRoots.add(rk); suitesToStop.push({ id, suiteDir: sDir }); }
    }
    for (const [id, info] of Object.entries(applied?.retiredSuites || {})) {
      if (!info?.installRoot) continue;
      const rk = process.platform === 'win32' ? info.installRoot.toLowerCase() : info.installRoot;
      if (!seenRoots.has(rk)) { seenRoots.add(rk); suitesToStop.push({ id, suiteDir: info.installRoot }); }
    }
    for (const { id, suiteDir } of suitesToStop) {
      if (removeSuiteFiles) suiteDirsToClean.push(suiteDir);
      if (process.platform === 'win32') {
        try {
          const appRes = unregisterWindowsTask(`${cfg.taskName}-App-${id}`);
          if (appRes.removed) removedAppTasks.push(`${cfg.taskName}-App-${id}`);
        } catch { /* App task may not exist. */ }
      }
      const portPath = join(suiteDir, 'runtime', 'port.json');
      if (existsSync(portPath)) {
        try {
          const info = readJson(portPath, 4096);
          if (isProcessAlive(info.pid)) {
            process.kill(info.pid);
            stoppedPids.push(info.pid);
          }
        } catch { /* Already exited. */ }
      }
      const peersDir = join(suiteDir, 'runtime', 'peers');
      if (existsSync(peersDir)) {
        for (const f of readdirSync(peersDir)) {
          if (!f.endsWith('.json')) continue;
          try {
            const peer = readJson(join(peersDir, f), 16384);
            if (peer && isProcessAlive(peer.pid)) {
              process.kill(peer.pid);
              stoppedPids.push(peer.pid);
            }
          } catch { /* Already exited. */ }
        }
      }
    }
  }

  if (stoppedPids.length) {
    const until = performance.now() + 3000;
    while (performance.now() < until && stoppedPids.some(pid => isProcessAlive(pid))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (removeFiles && existsSync(root)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const sDir of suiteDirsToClean) {
    if (existsSync(sDir)) {
      rmSync(sDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  return { event: 'uninstalled', root, task: taskResult, removedAppTasks, stoppedPids, filesRemoved: removeFiles, suitesRemoved: suiteDirsToClean };
}

// --- Interactive Cold-README Bootstrap (`switchframe init`) ---
// Lets an operator "come in cold" from the GitHub README in a normal shell, answer only the
// minimal required prompts (canonical machine name, target knowledge/loadout repo, optional extra
// suites & sync root), review a clear Final Confirmation Summary, and confirm before writing.

export const DEFAULT_PRODUCT_REPO = 'https://github.com/ThomasMichon/aperture-switchframe';
export const DEFAULT_HARNESS_SUITE = Object.freeze({
  id: 'aperture-harness',
  repo: 'https://github.com/ThomasMichon/aperture-harness',
  branch: 'main',
});
const INIT_MACHINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const OPAQUE_HOSTNAME_RE = /^cpc-[a-z0-9]+/iu;

export function suggestDefaultMachineId(osHostname = hostname()) {
  const raw = String(osHostname || '').trim();
  const isOpaqueHostname = OPAQUE_HOSTNAME_RE.test(raw);
  const sanitized = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '')
    .replace(/-+$/u, '')
    .slice(0, 64);
  return {
    suggested: sanitized && INIT_MACHINE_ID_RE.test(sanitized) ? sanitized : 'workstation-1',
    isOpaqueHostname,
    rawHostname: raw,
  };
}

export function parseSuiteFlagEntry(entry) {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error('Suite entry must be a non-empty string (<repoUrl> or <suiteId>=<repoUrl>[@<branch>])');
  }
  const trimmed = entry.trim();
  let explicitId = null;
  let repoPart = trimmed;
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx > 0 && !trimmed.slice(0, eqIdx).includes('://')) {
    explicitId = trimmed.slice(0, eqIdx).trim().toLowerCase();
    repoPart = trimmed.slice(eqIdx + 1).trim();
  }
  let branch = 'main';
  const schemeIdx = repoPart.indexOf('://');
  if (schemeIdx !== -1) {
    // Only split `@<branch>` after the URL authority (`scheme://host/...`) so embedded
    // `user:pass@host` credentials are never mistaken for a branch suffix and remain rejected
    // by `validateRepoUrl`, while slash-containing branch names (`@feature/setup`) work cleanly.
    const pathStart = repoPart.indexOf('/', schemeIdx + 3);
    const atIdx = pathStart !== -1 ? repoPart.indexOf('@', pathStart + 1) : -1;
    if (atIdx !== -1 && atIdx < repoPart.length - 1) {
      branch = repoPart.slice(atIdx + 1).trim();
      repoPart = repoPart.slice(0, atIdx).trim();
    }
  } else if (!existsSync(repoPart)) {
    // Local checkout path with optional `@<branch>` suffix (when full path does not exist literally).
    const atIdx = repoPart.lastIndexOf('@');
    if (atIdx > 0 && atIdx < repoPart.length - 1 && !repoPart.slice(atIdx + 1).includes(':') && !repoPart.slice(atIdx + 1).includes('\\')) {
      branch = repoPart.slice(atIdx + 1).trim();
      repoPart = repoPart.slice(0, atIdx).trim();
    }
  }
  const rawValidatedRepo = validateRepoUrl(repoPart);
  const validatedRepo = rawValidatedRepo.includes('://') ? rawValidatedRepo : normalizeLocalPath(rawValidatedRepo);
  const validatedBranch = validateBranch(branch);
  let suiteId = explicitId;
  if (!suiteId) {
    const cleanUrl = validatedRepo.replace(/[/\\]+$/u, '').replace(/\.git$/iu, '');
    const tail = cleanUrl.split(/[/\\]/u).pop() || '';
    suiteId = tail
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '-')
      .replace(/^[^a-z0-9]+/u, '')
      .replace(/-+$/u, '')
      .slice(0, 64);
  }
  if (!suiteId || !SUITE_ID_RE.test(suiteId)) {
    throw new Error(`Could not derive a valid suite ID from "${entry}"; pass <suiteId>=<repoUrl>`);
  }
  return { id: suiteId, repo: validatedRepo, branch: validatedBranch };
}

export function buildInteractiveInitConfig({
  machineId,
  knowledgeRepo = null,
  knowledgeBranch = 'main',
  knowledgeFile = 'config/aperture/loadout.json',
  suites = [],
  allowedSuites = [],
  includeDefaultSuite = true,
  syncRoot = null,
  productRepo = DEFAULT_PRODUCT_REPO,
  productBranch = 'main',
  cadenceMinutes = 60,
  configPollMinutes = 30,
  taskName = 'Aperture-Switchframe-Supervisor',
} = {}) {
  const normalizeRepoRef = raw => {
    const v = validateRepoUrl(raw);
    return v.includes('://') ? v : normalizeLocalPath(v);
  };
  const cleanMachine = typeof machineId === 'string' ? machineId.trim().toLowerCase() : '';
  if (!cleanMachine || !INIT_MACHINE_ID_RE.test(cleanMachine)) {
    throw new Error(`Invalid canonical machine name: "${machineId}" (expected lowercase alphanumeric, ., _, or -)`);
  }

  const registerSuite = (targetMap, parsed, kindLabel) => {
    if (Object.prototype.hasOwnProperty.call(targetMap, parsed.id)) {
      const existing = targetMap[parsed.id];
      if (existing.repo !== parsed.repo || existing.branch !== parsed.branch) {
        throw new Error(`Conflicting ${kindLabel} binding for "${parsed.id}": already bound to ${existing.repo}@${existing.branch}`);
      }
      return;
    }
    targetMap[parsed.id] = { mode: 'git-main', repo: parsed.repo, branch: parsed.branch };
  };

  const suiteMap = {};
  if (includeDefaultSuite) {
    suiteMap[DEFAULT_HARNESS_SUITE.id] = {
      mode: 'git-main',
      repo: DEFAULT_HARNESS_SUITE.repo,
      branch: DEFAULT_HARNESS_SUITE.branch,
    };
  }
  for (const item of (Array.isArray(suites) ? suites : [])) {
    const parsed = typeof item === 'string' ? parseSuiteFlagEntry(item) : {
      id: String(item.id || '').trim().toLowerCase(),
      repo: normalizeRepoRef(item.repo),
      branch: validateBranch(item.branch || 'main'),
    };
    if (!SUITE_ID_RE.test(parsed.id)) throw new Error(`Invalid suite ID: "${parsed.id}"`);
    registerSuite(suiteMap, parsed, 'suite');
  }

  const allowedSuiteMap = {};
  for (const item of (Array.isArray(allowedSuites) ? allowedSuites : [])) {
    const parsed = typeof item === 'string' ? parseSuiteFlagEntry(item) : {
      id: String(item.id || '').trim().toLowerCase(),
      repo: normalizeRepoRef(item.repo),
      branch: validateBranch(item.branch || 'main'),
    };
    if (!SUITE_ID_RE.test(parsed.id)) throw new Error(`Invalid allowed suite ID: "${parsed.id}"`);
    registerSuite(allowedSuiteMap, parsed, 'allowed-suite');
  }

  const cleanKnowledgeRepo = typeof knowledgeRepo === 'string' && knowledgeRepo.trim()
    ? normalizeRepoRef(knowledgeRepo.trim())
    : null;
  if (!cleanKnowledgeRepo && Object.keys(allowedSuiteMap).length > 0) {
    throw new Error('allowedSuites requires a knowledgeRepo loadout source');
  }
  const cleanKnowledgeFile = typeof knowledgeFile === 'string' && knowledgeFile.trim()
    ? assertSafeRelPath(knowledgeFile.trim())
    : 'config/aperture/loadout.json';

  let syncRootField = {};
  if (syncRoot === false) {
    syncRootField = { syncRoot: false };
  } else if (typeof syncRoot === 'string' && syncRoot.trim()) {
    syncRootField = { syncRoot: normalizeLocalPath(syncRoot.trim()) };
  }

  const raw = {
    format: 1,
    product: {
      mode: 'git-main',
      repo: normalizeRepoRef(productRepo),
      branch: validateBranch(productBranch),
    },
    suites: suiteMap,
    ...(cleanKnowledgeRepo ? {
      loadout: {
        machineId: cleanMachine,
        source: {
          mode: 'git-main',
          repo: cleanKnowledgeRepo,
          branch: validateBranch(knowledgeBranch || 'main'),
          file: cleanKnowledgeFile,
        },
        allowedSuites: allowedSuiteMap,
      },
    } : {}),
    ...syncRootField,
    harnessOverlays: {},
    cadenceMinutes,
    configPollMinutes,
    taskName,
    taskMode: 'supervisor',
    cache: { autoGc: true },
  };
  return validateConfig(raw);
}

export function formatInitConfirmationSummary({
  config,
  root,
  machineId,
  registerSchedule = true,
  allowUac = true,
  detectedSyncRoot = null,
}) {
  const syncLine = config.syncRoot === false
    ? '(disabled)'
    : (config.syncRoot || detectedSyncRoot || '(none detected)');
  const suiteLines = Object.entries(config.suites || {}).map(([id, pol]) => {
    const loc = pol.repo ? `${pol.repo} (${pol.branch || 'main'})` : (pol.folder || pol.mode);
    return `    - ${id}: ${loc}`;
  });
  const allowedEntries = Object.entries(config.loadout?.allowedSuites || {});
  const allowedLines = allowedEntries.length > 0
    ? [
        '  Loadout-allowed suites:',
        ...allowedEntries.map(([id, pol]) => {
          const loc = pol.repo ? `${pol.repo} (${pol.branch || 'main'})` : (pol.folder || pol.mode);
          return `    - ${id}: ${loc}`;
        }),
      ]
    : [];
  const loadoutLine = config.loadout?.source?.repo
    ? `${config.loadout.source.repo} (${config.loadout.source.branch || 'main'}:${config.loadout.source.file})`
    : '(none — standalone Switchframe + suites)';
  const schedLine = !registerSchedule
    ? 'disabled (--no-schedule)'
    : (allowUac ? 'enabled (OS Supervisor task; at most one limited-task registration prompt on Windows)' : 'enabled (--no-uac)');

  return [
    'Switchframe Bootstrap — Final Confirmation Summary',
    '--------------------------------------------------',
    `  Machine ID:       ${machineId}`,
    `  Install root:     ${root}`,
    `  Switchframe repo: ${config.product?.repo || DEFAULT_PRODUCT_REPO} (${config.product?.branch || 'main'})`,
    '  Enrolled suites:',
    ...suiteLines,
    `  Knowledge repo:   ${loadoutLine}`,
    ...allowedLines,
    `  Sync root:        ${syncLine}`,
    `  OS Supervisor:    ${schedLine}`,
    '--------------------------------------------------',
  ].join('\n');
}

export async function runInteractiveInit({
  root: rootInput = defaultRoot(),
  flags = {},
  multiFlags = {},
  promptFn = null,
  writeOut = text => process.stderr.write(`${text}\n`),
  bootstrapFn = bootstrap,
  osHostname = hostname(),
  env = process.env,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  const root = normalizeLocalPath(rootInput);
  const autoConfirm = Boolean(flags.yes || flags.y);
  const dryRun = Boolean(flags['dry-run']);
  const nonInteractive = autoConfirm || (dryRun && !promptFn && !isTTY);
  const registerSchedule = !flags['no-schedule'];
  const attended = !autoConfirm && !flags.unattended && Boolean(isTTY || promptFn);
  const allowUac = !flags['no-uac'] && attended;

  let rl = null;
  const ask = async question => {
    if (promptFn) return String((await promptFn(question)) ?? '');
    if (!isTTY) {
      throw new Error('Interactive init requires a terminal (TTY). For non-interactive runs, pass --yes --machine <id> [--knowledge-repo <url>].');
    }
    if (!rl) rl = createInterface({ input: process.stdin, output: process.stderr });
    return await rl.question(question);
  };

  try {
    // 1. Canonical machine name
    const hint = suggestDefaultMachineId(osHostname);
    let machineId = typeof flags.machine === 'string' && flags.machine.trim() ? flags.machine.trim().toLowerCase() : '';
    if (!machineId) {
      if (nonInteractive) {
        machineId = hint.suggested;
      } else if (hint.isOpaqueHostname) {
        const answer = (await ask(
          `Expected canonical machine name (detected opaque hostname "${hint.rawHostname}", e.g. workstation-1): `,
        )).trim().toLowerCase();
        machineId = answer;
      } else {
        const answer = (await ask(`Expected canonical machine name [${hint.suggested}]: `)).trim().toLowerCase();
        machineId = answer || hint.suggested;
      }
    }
    if (!machineId || !INIT_MACHINE_ID_RE.test(machineId)) {
      throw new Error(`Invalid canonical machine name: "${machineId}" (use lowercase letters, digits, ".", "_", or "-")`);
    }

    // 2. Target knowledge / loadout repository
    let knowledgeRepo = typeof flags['knowledge-repo'] === 'string' ? flags['knowledge-repo'].trim() : null;
    let knowledgeBranch = typeof flags['knowledge-branch'] === 'string' && flags['knowledge-branch'].trim()
      ? flags['knowledge-branch'].trim()
      : 'main';
    let knowledgeFile = typeof flags['knowledge-file'] === 'string' && flags['knowledge-file'].trim()
      ? flags['knowledge-file'].trim()
      : 'config/aperture/loadout.json';

    if (knowledgeRepo === null && !nonInteractive) {
      const answer = (await ask('Target knowledge / loadout repository URL (optional, press Enter to skip): ')).trim();
      knowledgeRepo = answer || '';
      if (knowledgeRepo && typeof flags['knowledge-file'] !== 'string') {
        const fileAns = (await ask(`Loadout file path in knowledge repo [${knowledgeFile}]: `)).trim();
        if (fileAns) knowledgeFile = fileAns;
      }
    }

    // 3. Baseline suites & optional loadout-allowed suites
    const includeDefaultSuite = !flags['no-default-suite'];
    const rawSuites = [];
    const flagSuiteList = Array.isArray(multiFlags.suite)
      ? multiFlags.suite
      : (typeof flags.suite === 'string' ? [flags.suite] : []);
    for (const s of flagSuiteList) {
      for (const part of String(s).split(',')) {
        if (part.trim()) rawSuites.push(part.trim());
      }
    }
    if (rawSuites.length === 0 && !nonInteractive) {
      const answer = (await ask('Additional baseline suite repository URLs (comma-separated, Enter for default only): ')).trim();
      if (answer) {
        for (const part of answer.split(',')) {
          if (part.trim()) rawSuites.push(part.trim());
        }
      }
    }

    const rawAllowedSuites = [];
    const flagAllowedList = Array.isArray(multiFlags['allowed-suite'])
      ? multiFlags['allowed-suite']
      : (typeof flags['allowed-suite'] === 'string' ? [flags['allowed-suite']] : []);
    for (const s of flagAllowedList) {
      for (const part of String(s).split(',')) {
        if (part.trim()) rawAllowedSuites.push(part.trim());
      }
    }
    if (knowledgeRepo && rawAllowedSuites.length === 0 && !nonInteractive) {
      const answer = (await ask('Loadout-allowed suite repository URLs (optional, comma-separated, Enter to skip): ')).trim();
      if (answer) {
        for (const part of answer.split(',')) {
          if (part.trim()) rawAllowedSuites.push(part.trim());
        }
      }
    }

    // 4. Sync root (auto-detected via OneDrive / configured sync folder; explicit "none" persists syncRoot: false)
    const detected = resolveSyncRoot({ env });
    let syncRoot;
    if (flags['no-sync-root']) {
      syncRoot = false;
    } else if (typeof flags['sync-root'] === 'string') {
      const trimmed = flags['sync-root'].trim();
      syncRoot = trimmed.toLowerCase() === 'none' ? false : (trimmed || null);
    } else if (!nonInteractive) {
      const defLabel = detected.path || 'none';
      const answer = (await ask(`Trusted sync root folder [${defLabel}] (type "none" to disable): `)).trim();
      if (!answer) syncRoot = detected.path || null;
      else if (answer.toLowerCase() === 'none') syncRoot = false;
      else syncRoot = answer;
    } else {
      syncRoot = detected.path || null;
    }

    const config = buildInteractiveInitConfig({
      machineId,
      knowledgeRepo: knowledgeRepo || null,
      knowledgeBranch,
      knowledgeFile,
      suites: rawSuites,
      allowedSuites: rawAllowedSuites,
      includeDefaultSuite,
      syncRoot,
      productRepo: typeof flags['product-repo'] === 'string' ? flags['product-repo'] : DEFAULT_PRODUCT_REPO,
      productBranch: typeof flags['product-branch'] === 'string' ? flags['product-branch'] : 'main',
    });

    const summary = formatInitConfirmationSummary({
      config,
      root,
      machineId,
      registerSchedule,
      allowUac,
      detectedSyncRoot: detected.path,
    });
    writeOut('');
    writeOut(summary);
    writeOut('');

    if (dryRun) {
      return { event: 'init-dry-run', confirmed: false, machineId, root, config, summary };
    }

    if (!autoConfirm) {
      const confirmAns = (await ask('Proceed with Switchframe bootstrap using these details? [y/N]: ')).trim();
      if (!/^y(?:es)?$/iu.test(confirmAns)) {
        return { event: 'init-cancelled', confirmed: false, machineId, root, config };
      }
    }

    // Release stdin readline before handing the terminal to bootstrap/Git credential prompts.
    if (rl) {
      rl.close();
      rl = null;
    }

    const tmpDir = mkdtempSync(join(tmpdir(), 'switchframe-init-'));
    try {
      const tmpCfg = join(tmpDir, 'config.json');
      writeJson(tmpCfg, config);
      const result = await bootstrapFn(tmpCfg, root, {
        registerSchedule,
        allowUac,
        attended,
      });
      return { event: 'init-complete', confirmed: true, machineId, root, config, bootstrap: result };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (rl) rl.close();
  }
}

