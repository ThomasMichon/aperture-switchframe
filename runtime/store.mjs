import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
  watch as fsWatch, writeFileSync,
} from 'node:fs';
import { constants as osConstants, homedir, setPriority } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const FILE_LIMIT = 256 * 1024;
export const CATALOG_LIMIT = 65536;
export const MANIFEST_LIMIT = 1024 * 1024;
export const DEFAULT_CONFIG_POLL_MS = 30 * 60 * 1000;
export const SUPPORTED_STATE_SCHEMA_VERSION = 1;
export const STAGE_BUDGETS = Object.freeze({
  checkMaxMs: 10_000,
  downloadMaxMs: 5 * 60 * 1000,
  prepareMaxMs: 60 * 1000,
  activateMaxMs: 1_000,
  switchoverMaxMs: 5_000,
  maxDefaultFileCount: 5_000,
});

const OS_ENV_ALLOWLIST = [
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'HOME', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN',
  'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'ProgramFiles', 'ProgramFiles(x86)',
  'ProgramW6432', 'ProgramData', 'CommonProgramFiles', 'SystemDrive', 'PATHEXT', 'NUMBER_OF_PROCESSORS',
  'LANG', 'LC_ALL', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR',
];

export function currentPlatform() {
  return `${process.platform}-${process.arch}`;
}

// Explicit minimal environment for every process-to-process launch:
// never inherits caller SSH_*, COPILOT_*, GH_TOKEN, VIRTUAL_ENV, NODE_OPTIONS, or SWITCHFRAME_* vars.
export function buildMinimalEnv({ extraPath = [], extraEnv = {}, includeSystemPath = true } = {}) {
  const env = {};
  for (const key of OS_ENV_ALLOWLIST) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      env[key] = process.env[key];
    }
  }
  const pathParts = [];
  for (const dir of extraPath) {
    if (typeof dir === 'string' && dir.trim()) pathParts.push(dir);
  }
  if (includeSystemPath) {
    if (process.platform === 'win32') {
      const sysRoot = env.SYSTEMROOT || env.WINDIR || 'C:\\Windows';
      pathParts.push(
        join(sysRoot, 'System32'),
        sysRoot,
        join(sysRoot, 'System32', 'Wbem'),
        join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      );
    } else {
      pathParts.push('/usr/local/bin', '/usr/bin', '/bin');
    }
  }
  const deduped = [];
  const seen = new Set();
  for (const p of pathParts) {
    const k = process.platform === 'win32' ? p.toLowerCase() : p;
    if (!seen.has(k)) { seen.add(k); deduped.push(p); }
  }
  env.PATH = deduped.join(process.platform === 'win32' ? ';' : ':');
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

export function setBelowNormalPriority(pid = process.pid) {
  // On Windows (especially ARM64 / hybrid laptops), BELOW_NORMAL_PRIORITY_CLASS can place
  // Node and child MSYS2 git.exe processes into starved low-power scheduling queues, causing
  // local `git init` / `git fetch` calls to stall past timeouts. Rely on single-flight locking,
  // bounded worker concurrency, and Git pack memory/thread caps on Windows; keep nice on POSIX.
  if (process.platform === 'win32') return false;
  try {
    setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch {
    return false;
  }
}

function tryReclaimStaleLockSerialized(lockPath) {
  const guardPath = `${lockPath}.reclaim-guard`;
  let guardFd;
  try {
    guardFd = openSync(guardPath, 'wx');
    try { writeFileSync(guardFd, `${process.pid}\n`); } finally { closeSync(guardFd); }
  } catch (err) {
    if (err.code === 'EEXIST') {
      try {
        const gst = lstatSync(guardPath, { throwIfNoEntry: false });
        if (gst && Date.now() - gst.mtimeMs > 10_000) rmSync(guardPath, { force: true });
      } catch {}
    }
    return;
  }
  try {
    try {
      const holder = readJson(lockPath, 2048);
      if (holder && Number.isSafeInteger(holder.pid) && !isProcessAlive(holder.pid)) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      try {
        const st = lstatSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > 10_000) rmSync(lockPath, { force: true });
      } catch {}
    }
  } finally {
    try { rmSync(guardPath, { force: true }); } catch {}
  }
}

function tryAcquireLockOnce(lockPath, token) {
  try {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() })}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    tryReclaimStaleLockSerialized(lockPath);
    return false;
  }
}

function releaseLockIfOwned(lockPath, token) {
  try {
    const holder = readJson(lockPath, 2048);
    if (holder && holder.token === token && holder.pid === process.pid) {
      rmSync(lockPath, { force: true });
    }
  } catch { /* Already cleaned or unreadable. */ }
}

function assertInheritedLockValid(lockPath) {
  if (!existsSync(lockPath)) {
    throw new Error(`Expected inherited single-flight lock at ${lockPath}`);
  }
  const holder = readJson(lockPath, 2048);
  if (!holder || !Number.isSafeInteger(holder.pid) || holder.pid !== process.ppid || !isProcessAlive(holder.pid)) {
    throw new Error(`Inherited single-flight lock must be held by direct parent process (${process.ppid}): ${lockPath}`);
  }
}

export async function withSingleFlightLock(lockPath, fn, { timeoutMs = 15_000, pollMs = 50, inheritLock = false } = {}) {
  if (inheritLock) {
    assertInheritedLockValid(lockPath);
    return await fn();
  }
  ensureDir(dirname(lockPath));
  const token = randomUUID();
  const deadline = performance.now() + timeoutMs;
  let acquired = false;
  for (;;) {
    if (tryAcquireLockOnce(lockPath, token)) {
      acquired = true;
      break;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for single-flight lock: ${lockPath}`);
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  try {
    return await fn();
  } finally {
    if (acquired) releaseLockIfOwned(lockPath, token);
  }
}

export function withSingleFlightLockSync(lockPath, fn, { timeoutMs = 15_000, pollMs = 50, inheritLock = false } = {}) {
  if (inheritLock) {
    assertInheritedLockValid(lockPath);
    return fn();
  }
  ensureDir(dirname(lockPath));
  const token = randomUUID();
  const deadline = performance.now() + timeoutMs;
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;
  for (;;) {
    if (tryAcquireLockOnce(lockPath, token)) {
      acquired = true;
      break;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for single-flight lock: ${lockPath}`);
    }
    Atomics.wait(waitBuf, 0, 0, pollMs);
  }
  try {
    return fn();
  } finally {
    if (acquired) releaseLockIfOwned(lockPath, token);
  }
}

export function defaultApertureBase(root) {
  const norm = normalizeLocalPath(root);
  const parent = dirname(norm);
  if (parent.toLowerCase().endsWith(`${sep}.aperture`)) return parent;
  return join(parent, '.aperture');
}

export function resolveCachePaths(root, cfg = null) {
  const base = defaultApertureBase(root);
  const blobsDir = cfg?.cache?.blobsDir ? normalizeLocalPath(cfg.cache.blobsDir) : join(base, 'c');
  const envsDir = cfg?.cache?.envsDir ? normalizeLocalPath(cfg.cache.envsDir) : join(base, 'e');
  const readOnlyDirs = Array.isArray(cfg?.cache?.readOnlyDirs)
    ? cfg.cache.readOnlyDirs.map(normalizeLocalPath)
    : [];
  const simulatedReleasesDir = cfg?.cache?.simulatedReleasesDir
    ? normalizeLocalPath(cfg.cache.simulatedReleasesDir)
    : null;
  const maxBlobBytes = Number.isSafeInteger(cfg?.cache?.maxBlobBytes) ? cfg.cache.maxBlobBytes : 1024 * 1024 * 1024;
  const maxBlobAgeDays = Number.isSafeInteger(cfg?.cache?.maxBlobAgeDays) ? cfg.cache.maxBlobAgeDays : 14;
  const keepSlots = Number.isSafeInteger(cfg?.cache?.keepSlots) ? cfg.cache.keepSlots : 2;
  const keepManagerSlots = Number.isSafeInteger(cfg?.cache?.keepManagerSlots) ? cfg.cache.keepManagerSlots : 2;
  const tempMaxAgeMs = Number.isSafeInteger(cfg?.cache?.tempMaxAgeMs) && cfg.cache.tempMaxAgeMs >= 0 ? cfg.cache.tempMaxAgeMs : 60 * 60 * 1000;
  const gitGcIntervalMs = Number.isSafeInteger(cfg?.cache?.gitGcIntervalMs) && cfg.cache.gitGcIntervalMs >= 0 ? cfg.cache.gitGcIntervalMs : 24 * 60 * 60 * 1000;
  return { blobsDir, envsDir, readOnlyDirs, simulatedReleasesDir, maxBlobBytes, maxBlobAgeDays, keepSlots, keepManagerSlots, tempMaxAgeMs, gitGcIntervalMs };
}

// Flat per-suite roots directly under %LOCALAPPDATA%\<suiteId> (outside switchframe\)
// to prevent Windows MAX_PATH exhaustion, while preserving legacy <root>\suites\<id>
// paths for already-enrolled pilot suites.
export function defaultSuiteInstallRoot(root, suiteId) {
  const norm = normalizeLocalPath(root);
  const legacyDir = join(norm, 'suites', suiteId);
  if (existsSync(legacyDir)) return legacyDir;
  const parent = dirname(norm);
  if (parent.toLowerCase().endsWith(`${sep}.aperture`)) {
    return join(dirname(parent), suiteId);
  }
  return join(parent, suiteId);
}

export function resolveSuiteDir(root, suiteId, policy = null) {
  if (policy?.installRoot) return normalizeLocalPath(policy.installRoot);
  return defaultSuiteInstallRoot(root, suiteId);
}

export function supervisorPipePath(root) {
  const norm = normalizeLocalPath(root);
  const key = digest(Buffer.from(process.platform === 'win32' ? norm.toLowerCase() : norm)).slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\aperture-sf-${key}`;
  return join(norm, 'runtime', `sf-${key}.sock`);
}

export function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 240 || rel.includes('\0') || isAbsolute(rel)) {
    throw new Error(`Unsafe relative path: ${rel}`);
  }
  const normalized = rel.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/u.test(normalized)) {
    throw new Error(`Path must be relative: ${rel}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new Error(`Invalid path segment in: ${rel}`);
  }
  return normalized;
}

export function resolveContainedPath(baseDir, relPath) {
  const safe = assertSafeRelPath(relPath);
  const base = resolve(baseDir);
  const full = resolve(base, ...safe.split('/'));
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes base directory: ${relPath}`);
  }
  return full;
}

const MARKETPLACE_STABLE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const MARKETPLACE_INSTALLER = 'aperture-switchframe';

function isMarketplaceStableId(value) {
  return typeof value === 'string' && MARKETPLACE_STABLE_ID_RE.test(value) && !WINDOWS_DEVICE_NAME_RE.test(value);
}

function decodeSuiteMarketplace(marketplace) {
  if (marketplace === undefined) return null;
  if (!isPlainObject(marketplace)) throw new Error('suite.json marketplace must be a plain object');
  const { path, stableId } = marketplace;
  if (typeof path !== 'string' || /[\\:\u0000-\u001f\u007f-\u009f]/u.test(path)) {
    throw new Error('suite.json marketplace.path must be a relative POSIX path inside the slot');
  }
  try { assertSafeRelPath(path); }
  catch { throw new Error('suite.json marketplace.path must be a relative POSIX path inside the slot'); }
  if (stableId !== undefined && !isMarketplaceStableId(stableId)) {
    throw new Error('suite.json marketplace.stableId must be a lowercase slug and not a reserved Windows device name');
  }
  return marketplace;
}

export function resolveSuiteMarketplace(slotDir, marketplace) {
  if (!marketplace) return null;
  const base = realpathSync.native(slotDir);
  const path = resolveContainedPath(slotDir, marketplace.path);
  let target;
  try { target = realpathSync.native(path); }
  catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    throw new Error(`Marketplace target is not an installed directory: ${path}`, { cause: err });
  }
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing marketplace target outside the slot: ${path}`);
  }
  if (!statSync(target).isDirectory()) throw new Error(`Marketplace target is not an installed directory: ${path}`);
  return { target, stableId: marketplace.stableId ?? null, relativePath: marketplace.path };
}

export function unlinkMarketplaceLink(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  unlinkSync(path);
  return true;
}

export function checkMarketplaceDestination(path, target) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (target && existing && !existing.isSymbolicLink()) {
    throw new Error(`Refusing to replace non-link marketplace path ${path}; it may contain user files`);
  }
  return existing;
}

function syncMarketplaceLink(suiteDir, target) {
  if (target === null) {
    const root = normalizeLocalPath(suiteDir);
    const check = inspectContainedNoSymlinkPath(parse(root).root, root);
    if (!check.safe) throw new Error(`Refusing marketplace retirement through unsafe suite path ${root}: ${check.reason}`);
    if (!check.exists) return undefined;
  }
  const path = join(suiteDir, 'marketplace');
  const existing = checkMarketplaceDestination(path, target);
  if (target === null && !existing?.isSymbolicLink()) return undefined;
  const previous = existing ? readlinkSync(path) : null;
  if (target === null) {
    unlinkMarketplaceLink(path);
    return previous;
  }
  if (previous !== null && relative(resolve(suiteDir, previous), resolve(suiteDir, target)) === '') return undefined;

  const tmp = `${path}.tmp-${randomUUID()}`;
  symlinkSync(target, tmp, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    try {
      renameSync(tmp, path);
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EEXIST', 'ENOTEMPTY', 'EACCES'].includes(err.code)
        || !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
      // Windows cannot rename over a junction. Keep the old link until the replacement succeeds.
      const backup = `${tmp}-old`;
      renameSync(path, backup);
      try { renameSync(tmp, path); }
      catch (swapError) {
        renameSync(backup, path);
        throw swapError;
      }
      try { unlinkMarketplaceLink(backup); } catch { /* GC retries orphaned links. */ }
    }
  } finally {
    unlinkMarketplaceLink(tmp);
  }
  return previous;
}

function ownsSuiteMarketplace(root, suiteDir, suiteId) {
  try {
    const selected = readInstalledSuiteSlot(suiteDir);
    if (selected?.suiteId === suiteId && selected?.marketplace) return true;
  } catch { /* An unreadable selection cannot establish ownership. */ }
  const { active, orphaned } = readAppliedLedger(root);
  const rootKey = normPathKey(suiteDir);
  return [active, orphaned].some(records => Object.values(records).some(item =>
    isOwnedMarketplace(item) && item.suiteId === suiteId && normPathKey(item.suiteDir) === rootKey,
  ));
}

export function selectSuiteSlot(root, suiteDir, pointer, marketplace) {
  const target = marketplace?.target ?? null;
  const removeOwned = target === null
    && lstatSync(join(suiteDir, 'marketplace'), { throwIfNoEntry: false })?.isSymbolicLink()
    && ownsSuiteMarketplace(root, suiteDir, pointer.suiteId);
  const previous = target !== null || removeOwned ? syncMarketplaceLink(suiteDir, target) : undefined;
  try { writeJson(join(suiteDir, 'current.json'), pointer); }
  catch (err) {
    if (previous !== undefined) syncMarketplaceLink(suiteDir, previous);
    throw err;
  }
}

function marketplaceDropinPath(stableId, homeDir) {
  if (!isMarketplaceStableId(stableId)) {
    throw new Error('Invalid marketplace drop-in stable ID');
  }
  const home = homeDir ?? homedir();
  return join(normalizeLocalPath(home), '.copilot-extensions', 'local-marketplaces.d', `${stableId}.json`);
}

function checkDropinDirectories(path, create = false) {
  const registry = dirname(path);
  const extensions = dirname(registry);
  const home = dirname(extensions);
  let realHome;
  for (const dir of [extensions, registry]) {
    let st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st && create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
      st = lstatSync(dir);
    }
    if (!st) return false;
    if (!st.isDirectory() || st.isSymbolicLink()
      || relative(join(realHome ??= realpathSync.native(home), relative(home, dir)), realpathSync.native(dir)) !== '') {
      throw new Error(`Refusing marketplace drop-in through a symlink or non-ordinary directory: ${dir}`);
    }
  }
  return true;
}

function readOwnedDropin(path, stableId, suiteId) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink()
    || relative(join(realpathSync.native(dirname(path)), `${stableId}.json`), realpathSync.native(path)) !== '') {
    throw new Error(`Refusing marketplace drop-in symlink or non-ordinary file: ${path}`);
  }
  let record;
  try { record = readJson(path); }
  catch (err) { throw new Error(`Refusing unreadable marketplace drop-in ${path}: ${err.message}`, { cause: err }); }
  if (record?.owner?.installer !== MARKETPLACE_INSTALLER || record.owner.suiteId !== suiteId) {
    throw new Error(`Refusing marketplace drop-in ${path}: not owned by ${MARKETPLACE_INSTALLER} suite ${suiteId}`);
  }
  if (record.schemaVersion !== 1 || record.id !== stableId) {
    throw new Error(`Refusing marketplace drop-in ${path}: unsupported schema or mismatched ID`);
  }
  if (typeof record.path !== 'string' || !isAbsolute(record.path)) {
    throw new Error(`Refusing marketplace drop-in ${path}: expected an absolute marketplace path`);
  }
  return { record, mode: st.mode };
}

function syncMarketplaceDropin(path, stableId, suiteId, {
  projectedPath, nowIso, retire = false, previousPaths = [], recordOwnership,
}) {
  if (!checkDropinDirectories(path, !retire)) return;
  // Different Switchframe roots still share this registry, so lock per ID, not per install root.
  withSingleFlightLockSync(join(dirname(path), `.${MARKETPLACE_INSTALLER}-${stableId}.lock`), () => {
    if (!checkDropinDirectories(path)) throw new Error(`Marketplace drop-in directory disappeared: ${dirname(path)}`);
    const existing = readOwnedDropin(path, stableId, suiteId);
    const record = existing?.record;
    const sameProjection = record && normPathKey(record.path) === normPathKey(projectedPath);
    if (retire) {
      if (sameProjection) unlinkSync(path);
      return;
    }
    if (record && !sameProjection && !previousPaths.includes(normPathKey(record.path))) {
      throw new Error(`Refusing marketplace drop-in ${path}: it points to another installation at ${record.path}`);
    }
    const mode = process.platform === 'win32' ? undefined : 0o600;
    if (record?.path === projectedPath && typeof record.updatedAt === 'string'
      && (mode === undefined || (existing.mode & 0o7777) === mode)) {
      recordOwnership();
      return;
    }
    const bytes = Buffer.from(`${JSON.stringify({
      ...record, schemaVersion: 1, id: stableId, path: projectedPath,
      owner: { ...record?.owner, installer: MARKETPLACE_INSTALLER, suiteId }, updatedAt: nowIso,
    }, null, 2)}\n`, 'utf8');
    if (bytes.length > FILE_LIMIT) throw new Error(`Marketplace drop-in exceeds the file size limit: ${path}`);
    recordOwnership();
    replaceFile(path, bytes, { mode });
  }, { timeoutMs: 250 });
}

export function inspectSuiteMarketplace(suiteDir, slot, { homeDir } = {}) {
  if (!slot?.marketplace) return null;
  const path = join(suiteDir, 'marketplace');
  let projection;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    const { stableId, target } = resolveSuiteMarketplace(slot.slotDir, slot.marketplace);
    if (relative(target, realpathSync.native(path)) !== '') return null;
    projection = { path, stableId, target };
  } catch { return null; }
  if (projection.stableId) {
    try {
      const dropinPath = marketplaceDropinPath(projection.stableId, homeDir);
      if (checkDropinDirectories(dropinPath)) {
        const existing = readOwnedDropin(dropinPath, projection.stableId, slot.suiteId);
        if (existing && normPathKey(existing.record.path) === normPathKey(path)) projection.dropinPath = dropinPath;
      }
    } catch { /* An absent or unsafe descriptor does not invalidate the link. */ }
  }
  return projection;
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error(`Expected directory, not link: ${dir}`);
  return dir;
}

export function readRegular(path, limit = FILE_LIMIT) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > limit) throw new Error(`Invalid file type or size: ${path}`);
  const fd = openSync(path, 'r');
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > limit) throw new Error(`File changed or too large: ${path}`);
    const buf = Buffer.alloc(fst.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== fst.size) throw new Error(`File changed during read: ${path}`);
    return buf;
  } finally {
    closeSync(fd);
  }
}

export function readJson(path, limit = FILE_LIMIT) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readRegular(path, limit)));
}

export function replaceFile(path, bytes, { mode } = {}) {
  ensureDir(dirname(path));
  const staging = join(dirname(path), `.tmp-${randomUUID()}`);
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  const fd = openSync(staging, 'wx', mode);
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, data);
    } finally { closeSync(fd); }
    const end = performance.now() + 800;
    for (;;) {
      try { renameSync(staging, path); return; }
      catch (err) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(err.code) || performance.now() >= end) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

export function writeJson(path, value) {
  replaceFile(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'));
}

export function readVersionedState(path, { supportedVersion = SUPPORTED_STATE_SCHEMA_VERSION, limit = FILE_LIMIT, label = null } = {}) {
  const doc = readJson(path, limit);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`Invalid JSON object in ${label || path}`);
  }
  const rawVer = doc.schemaVersion;
  if (rawVer === undefined || rawVer === null) {
    // Legacy unversioned (N-1) records are read as schemaVersion 1 and stamped on next write.
    return { ...doc, schemaVersion: 1 };
  }
  if (!Number.isInteger(rawVer) || rawVer < 1) {
    throw new Error(`Invalid schemaVersion (${String(rawVer)}) in ${label || path}`);
  }
  if (rawVer > supportedVersion) {
    throw new Error(
      `Unsupported schemaVersion ${rawVer} in ${label || path} (this Switchframe supports <= ${supportedVersion}); upgrade Switchframe or restore a pre-migration backup before continuing`,
    );
  }
  return doc;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMergePreservingUnknown(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMergePreservingUnknown(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function mergeVersionedState(existing, patch, { supportedVersion = SUPPORTED_STATE_SCHEMA_VERSION, label = 'state' } = {}) {
  const base = isPlainObject(existing) ? existing : {};
  const existingVer = base.schemaVersion ?? 1;
  if (!Number.isInteger(existingVer) || existingVer < 1 || existingVer > supportedVersion) {
    throw new Error(
      `Refusing write over incompatible schemaVersion ${String(existingVer)} in ${label} (this Switchframe supports <= ${supportedVersion})`,
    );
  }
  // Recursively preserve unknown fields from N+1 writers at every object level while stamping supportedVersion.
  return { ...deepMergePreservingUnknown(base, patch), schemaVersion: supportedVersion };
}

export function assertRollbackStateCompatible(current, targetSlotMeta, { supportedVersion = SUPPORTED_STATE_SCHEMA_VERSION, suiteId = 'suite' } = {}) {
  const curVer = current?.schemaVersion ?? 1;
  if (!Number.isInteger(curVer) || curVer > supportedVersion) {
    throw new Error(
      `Refusing rollback for ${suiteId} before selection: current.json has unsupported schemaVersion ${String(curVer)} (supports <= ${supportedVersion}); restore pre-migration backup first`,
    );
  }
  const curStateVer = current?.stateSchemaVersion ?? 1;
  const targetMaxVer = targetSlotMeta?.maxStateSchemaVersion ?? targetSlotMeta?.stateSchemaVersion ?? 1;
  if (Number.isInteger(curStateVer) && Number.isInteger(targetMaxVer) && curStateVer > targetMaxVer) {
    throw new Error(
      `Refusing rollback for ${suiteId} before selection: active durable state uses stateSchemaVersion ${curStateVer}, but target slot supports <= ${targetMaxVer}; restore pre-migration backup first`,
    );
  }
}

export function publishNewFolder(from, to) {
  const end = performance.now() + 800;
  for (;;) {
    if (lstatSync(to, { throwIfNoEntry: false })) return false;
    try { renameSync(from, to); return true; }
    catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(err.code) || performance.now() >= end) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function checkCatalogNames(names) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 16 || new Set(names).size !== names.length ||
      !names.every(n => typeof n === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(n) &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|suite-files)$/u.test(n))) {
    throw new Error('Expected 1 to 16 distinct portable catalog names');
  }
}

export function decodeCatalog(bytes) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (data === null || typeof data !== 'object' || Array.isArray(data) ||
      !Array.isArray(data.items) || data.items.length > 256 ||
      !data.items.every(item => typeof item === 'string' && item.length > 0 &&
        item.length <= 128 && !/[\u0000-\u001f\u007f-\u009f]/u.test(item))) {
    throw new Error('Invalid catalog: expected items array of non-empty short strings');
  }
  const extraKeys = Object.keys(data).filter(k => !['items', 'version', 'label'].includes(k));
  if (extraKeys.length) throw new Error(`Unexpected catalog fields: ${extraKeys.join(', ')}`);
  return Object.freeze({
    revision: digest(bytes),
    items: Object.freeze([...data.items]),
    ...(typeof data.version === 'string' ? { version: data.version } : {}),
    ...(typeof data.label === 'string' ? { label: data.label } : {}),
  });
}

export function decodeFootprint(bytes, baseFolder) {
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (parsed?.format === 'catalog-set-v1') {
    const { files } = parsed;
    if (Object.keys(parsed).length !== 2 || !files || typeof files !== 'object' || Array.isArray(files)) {
      throw new Error('Invalid catalog-set-v1 manifest');
    }
    checkCatalogNames(Object.keys(files));
    const objects = new Map();
    const catalogs = Object.create(null);
    for (const [name, id] of Object.entries(files)) {
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id)) throw new Error(`Invalid object digest for ${name}`);
      let data = objects.get(id);
      if (!data) {
        data = readRegular(join(baseFolder, 'objects', `${id}.json`), CATALOG_LIMIT);
        objects.set(id, data);
      }
      const catalog = decodeCatalog(data);
      if (catalog.revision !== id) throw new Error(`Object digest mismatch for ${name}`);
      catalogs[name] = catalog;
    }
    const items = Object.keys(catalogs).sort().flatMap(k => catalogs[k].items.map(v => `${k}:${v}`));
    return {
      format: 'catalog-set-v1',
      revision: digest(bytes),
      bytes,
      objects,
      catalogs: Object.freeze(catalogs),
      items: Object.freeze(items),
    };
  }
  const catalog = decodeCatalog(bytes);
  return {
    format: 'catalog-v1',
    revision: catalog.revision,
    bytes,
    objects: null,
    catalogs: null,
    items: catalog.items,
    ...(catalog.version ? { version: catalog.version } : {}),
    ...(catalog.label ? { label: catalog.label } : {}),
  };
}

export const MANAGER_FEATURES = Object.freeze(['suite-v1', 'sequenced-gates', 'flat-roots', 'bounded-gc', 'dynamic-loadout-v1']);
const GATE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/iu;
const VALID_GATE_KINDS = new Set(['elevated', 'loadout', 'disruptive']);
const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const SAFE_MACHINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const SAFE_SETTING_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeJsonValue(val, depth = 0) {
  if (depth > 8) throw new Error('Config setting value exceeds max nesting depth (8)');
  if (val === null || typeof val === 'boolean' || typeof val === 'string') return val;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error('Config setting number must be finite');
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length > 256) throw new Error('Config setting array exceeds max length (256)');
    return val.map(item => sanitizeJsonValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out = Object.create(null);
    const entries = Object.entries(val);
    if (entries.length > 128) throw new Error('Config setting object exceeds max keys (128)');
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || !SAFE_SETTING_KEY_RE.test(k)) {
        throw new Error(`Invalid config setting key: "${k}"`);
      }
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return { ...out };
  }
  throw new Error(`Unsupported config setting value type: ${typeof val}`);
}

function validateAppConfigEntry(raw, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid app config entry at ${label}: expected object`);
  }
  const out = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden key "${key}" in ${label}`);
    }
    // Unknown extension fields are ignored gracefully for forward schema compatibility.
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new Error(`Field "enabled" in ${label} must be strictly boolean`);
    }
    out.enabled = raw.enabled;
  }
  if (raw.settings !== undefined) {
    if (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)) {
      throw new Error(`Field "settings" in ${label} must be a JSON object`);
    }
    const clean = {};
    const entries = Object.entries(raw.settings);
    if (entries.length > 64) throw new Error(`Too many setting keys in ${label} (max 64)`);
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || !SAFE_SETTING_KEY_RE.test(k)) {
        throw new Error(`Invalid setting key "${k}" in ${label}`);
      }
      clean[k] = sanitizeJsonValue(v, 0);
    }
    out.settings = clean;
  }
  return out;
}

function validateSuiteAppConfigMap(raw, label) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${label}: expected object keyed by suiteId`);
  }
  const out = {};
  for (const [suiteId, appMap] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(suiteId) || !SAFE_ID_RE.test(suiteId)) {
      throw new Error(`Invalid suiteId "${suiteId}" in ${label}`);
    }
    if (!appMap || typeof appMap !== 'object' || Array.isArray(appMap)) {
      throw new Error(`Invalid app map for suite "${suiteId}" in ${label}`);
    }
    const cleanApps = {};
    for (const [appId, entry] of Object.entries(appMap)) {
      if (FORBIDDEN_KEYS.has(appId) || !SAFE_ID_RE.test(appId)) {
        throw new Error(`Invalid appId "${appId}" in ${label}.${suiteId}`);
      }
      cleanApps[appId] = validateAppConfigEntry(entry, `${label}.${suiteId}.${appId}`);
    }
    out[suiteId] = cleanApps;
  }
  return out;
}

export const VALID_STATE_DIR_CLASSES = new Set(['cache', 'runtime', 'durable']);
export const VALID_STATE_DIR_SCOPES = new Set(['suite-state', 'suite-runtime', 'suite-cache', 'user-home']);
export const VALID_SYSTEM_DEP_KINDS = new Set(['package', 'service', 'tool', 'config']);
export const VALID_RETIREMENT_KINDS = new Set(['stateDir', 'service', 'job', 'stub', 'systemDep', 'container']);
export const VALID_RETIREMENT_ACTIONS = new Set(['drain-and-delete', 'archive', 'queue-maintain-remove', 'queue-maintain-purge']);

function defaultScopeForStateDirClass(cls) {
  if (cls === 'cache') return 'suite-cache';
  if (cls === 'runtime') return 'suite-runtime';
  return 'suite-state';
}

export function decodeSuiteResourcesAndRetirements(suite) {
  const resources = { stateDirs: [], systemDeps: [], containers: [] };
  if (suite.resources !== undefined) {
    if (!suite.resources || typeof suite.resources !== 'object' || Array.isArray(suite.resources)) {
      throw new Error('suite.json "resources" must be an object when present');
    }
    if (suite.resources.stateDirs !== undefined) {
      if (!Array.isArray(suite.resources.stateDirs)) {
        throw new Error('suite.json "resources.stateDirs" must be an array');
      }
      const seen = new Set();
      for (const sd of suite.resources.stateDirs) {
        if (!sd || typeof sd !== 'object' || Array.isArray(sd)) {
          throw new Error('Invalid stateDir entry in suite.json resources.stateDirs');
        }
        if (typeof sd.id !== 'string' || FORBIDDEN_KEYS.has(sd.id) || !SAFE_ID_RE.test(sd.id)) {
          throw new Error(`Invalid resources.stateDirs[].id: "${String(sd.id)}"`);
        }
        if (seen.has(sd.id)) throw new Error(`Duplicate stateDir id "${sd.id}" in suite.json resources.stateDirs`);
        seen.add(sd.id);
        const cls = sd.class || 'durable';
        if (!VALID_STATE_DIR_CLASSES.has(cls)) {
          throw new Error(`Invalid stateDir class "${String(cls)}" for "${sd.id}" (expected: cache | runtime | durable)`);
        }
        const scope = sd.scope || defaultScopeForStateDirClass(cls);
        if (!VALID_STATE_DIR_SCOPES.has(scope)) {
          throw new Error(`Invalid stateDir scope "${String(scope)}" for "${sd.id}"`);
        }
        if (scope === 'user-home' && cls !== 'durable') {
          throw new Error(`stateDir "${sd.id}" with scope "user-home" must use class "durable" (never auto-deleted by Switchframe GC)`);
        }
        const relPath = assertSafeRelPath(sd.path);
        resources.stateDirs.push({
          id: sd.id,
          path: relPath,
          class: cls,
          scope,
          ...(typeof sd.description === 'string' && sd.description.trim() ? { description: sd.description.trim() } : {}),
        });
      }
    }
    if (suite.resources.systemDeps !== undefined) {
      if (!Array.isArray(suite.resources.systemDeps)) {
        throw new Error('suite.json "resources.systemDeps" must be an array');
      }
      const seen = new Set();
      for (const dep of suite.resources.systemDeps) {
        if (!dep || typeof dep !== 'object' || Array.isArray(dep)) {
          throw new Error('Invalid systemDep entry in suite.json resources.systemDeps');
        }
        if (typeof dep.id !== 'string' || FORBIDDEN_KEYS.has(dep.id) || !SAFE_ID_RE.test(dep.id)) {
          throw new Error(`Invalid resources.systemDeps[].id: "${String(dep.id)}"`);
        }
        if (seen.has(dep.id)) throw new Error(`Duplicate systemDep id "${dep.id}" in suite.json resources.systemDeps`);
        seen.add(dep.id);
        const kind = dep.kind || 'package';
        if (!VALID_SYSTEM_DEP_KINDS.has(kind)) {
          throw new Error(`Invalid systemDep kind "${String(kind)}" for "${dep.id}"`);
        }
        resources.systemDeps.push({
          id: dep.id,
          kind,
          ...(typeof dep.description === 'string' && dep.description.trim() ? { description: dep.description.trim() } : {}),
        });
      }
    }
    if (suite.resources.containers !== undefined) {
      if (!Array.isArray(suite.resources.containers)) {
        throw new Error('suite.json "resources.containers" must be an array');
      }
      const seen = new Set();
      for (const ctr of suite.resources.containers) {
        if (!ctr || typeof ctr !== 'object' || Array.isArray(ctr)) {
          throw new Error('Invalid container entry in suite.json resources.containers');
        }
        if (typeof ctr.id !== 'string' || FORBIDDEN_KEYS.has(ctr.id) || !SAFE_ID_RE.test(ctr.id)) {
          throw new Error(`Invalid resources.containers[].id: "${String(ctr.id)}"`);
        }
        if (seen.has(ctr.id)) throw new Error(`Duplicate container id "${ctr.id}" in suite.json resources.containers`);
        seen.add(ctr.id);
        const name = typeof ctr.name === 'string' && SAFE_ID_RE.test(ctr.name) ? ctr.name : ctr.id;
        resources.containers.push({
          id: ctr.id,
          name,
          ...(typeof ctr.image === 'string' && ctr.image.trim() ? { image: ctr.image.trim() } : {}),
          ...(typeof ctr.description === 'string' && ctr.description.trim() ? { description: ctr.description.trim() } : {}),
        });
      }
    }
  }

  const retirements = [];
  if (suite.retirements !== undefined) {
    if (!Array.isArray(suite.retirements)) {
      throw new Error('suite.json "retirements" must be an array when present');
    }
    const seen = new Set();
    for (const r of suite.retirements) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        throw new Error('Invalid entry in suite.json retirements');
      }
      if (typeof r.id !== 'string' || FORBIDDEN_KEYS.has(r.id) || !SAFE_ID_RE.test(r.id)) {
        throw new Error(`Invalid retirements[].id: "${String(r.id)}"`);
      }
      if (!VALID_RETIREMENT_KINDS.has(r.kind)) {
        throw new Error(`Invalid retirement kind "${String(r.kind)}" for "${r.id}"`);
      }
      if (!VALID_RETIREMENT_ACTIONS.has(r.action)) {
        throw new Error(`Invalid retirement action "${String(r.action)}" for "${r.id}"`);
      }
      if (r.scope !== undefined && !VALID_STATE_DIR_SCOPES.has(r.scope)) {
        throw new Error(`Invalid retirement scope "${String(r.scope)}" for "${r.id}"`);
      }
      if (r.scope === 'user-home' && r.action === 'drain-and-delete') {
        throw new Error(`Retirement "${r.id}" with scope "user-home" cannot use action "drain-and-delete" (use "archive" or "queue-maintain-purge")`);
      }
      const key = `${r.kind}:${r.id}`;
      if (seen.has(key)) throw new Error(`Duplicate retirement "${key}" in suite.json`);
      seen.add(key);
      retirements.push({
        id: r.id,
        kind: r.kind,
        action: r.action,
        ...(typeof r.target === 'string' && r.target.trim() ? { target: assertSafeRelPath(r.target.trim()) } : {}),
        ...(r.scope !== undefined ? { scope: r.scope } : {}),
        ...(typeof r.sinceVersion === 'string' && r.sinceVersion.trim() ? { sinceVersion: r.sinceVersion.trim() } : {}),
        ...(typeof r.description === 'string' && r.description.trim() ? { description: r.description.trim() } : {}),
      });
    }
  }
  return { resources, retirements };
}

export function normalizeJobOnSlotChange(raw, appId = 'job') {
  if (raw === undefined || raw === null || raw === false) return false;
  if (raw === true || raw === 'self') return 'self';
  if (raw === 'any') return 'any';
  if (Array.isArray(raw)) {
    const out = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || !SAFE_ID_RE.test(entry)) {
        throw new Error(`Invalid suite ID "${entry}" in job.onSlotChange for app ${appId}`);
      }
      if (!out.includes(entry)) out.push(entry);
    }
    return out.length > 0 ? out : false;
  }
  throw new Error(`Invalid job.onSlotChange for app ${appId}: expected boolean, "self", "any", or array of suite IDs`);
}

export function jobMatchesSlotChange(onSlotChange, jobSuiteId, changedSuiteId) {
  if (!onSlotChange || !changedSuiteId) return false;
  if (onSlotChange === 'any') return true;
  if (onSlotChange === true || onSlotChange === 'self') return jobSuiteId === changedSuiteId;
  if (Array.isArray(onSlotChange)) return onSlotChange.includes(changedSuiteId);
  return false;
}

export function decodeSuiteManifest(suiteBytes, loadRelFile, platform = currentPlatform()) {
  const suite = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(suiteBytes));
  if (!suite || typeof suite !== 'object' || Array.isArray(suite) || suite.schemaVersion !== 1) {
    throw new Error('Invalid suite.json: expected schemaVersion 1');
  }
  if (typeof suite.suiteId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(suite.suiteId)) {
    throw new Error(`Invalid suite.json suiteId: ${suite.suiteId}`);
  }
  if (Array.isArray(suite.requiredManagerFeatures)) {
    const missing = suite.requiredManagerFeatures.filter(f => !MANAGER_FEATURES.includes(f));
    if (missing.length) {
      throw new Error(`Suite ${suite.suiteId} requires unsupported manager features: ${missing.join(', ')}`);
    }
  }
  const gates = [];
  if (suite.gates !== undefined) {
    if (!Array.isArray(suite.gates)) throw new Error('suite.json "gates" must be an array when present');
    if (suite.gates.length > 32) throw new Error(`suite.json declares too many gates (${suite.gates.length}, max 32)`);
    const seenGateIds = new Set();
    for (const g of suite.gates) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error('Invalid gate entry in suite.json');
      if (typeof g.id !== 'string' || !GATE_ID_RE.test(g.id)) {
        throw new Error(`Invalid gate id in suite.json: "${g.id}"`);
      }
      const normId = g.id.toLowerCase();
      if (seenGateIds.has(normId)) {
        throw new Error(`Duplicate gate id in suite.json: "${g.id}"`);
      }
      seenGateIds.add(normId);
      if (!VALID_GATE_KINDS.has(g.kind)) {
        throw new Error(`Invalid gate kind "${g.kind}" for gate "${g.id}" (expected elevated|loadout|disruptive)`);
      }
      if (typeof g.title !== 'string' || !g.title.trim() || g.title.trim().length > 200) {
        throw new Error(`Gate "${g.id}" must declare a non-empty string title (<= 200 chars)`);
      }
      const summary = typeof g.summary === 'string' && g.summary.trim() ? g.summary.trim() : null;
      if (summary && summary.length > 1000) {
        throw new Error(`Gate "${g.id}" summary exceeds 1000 characters`);
      }
      gates.push({
        id: g.id,
        kind: g.kind,
        title: g.title.trim(),
        summary,
      });
    }
  }
  const manifestDir = suite.manifestDir ? assertSafeRelPath(suite.manifestDir) : 'manifest';
  let rootCommand = suite.suiteId;
  if (suite.rootCommand !== undefined && suite.rootCommand !== null) {
    if (typeof suite.rootCommand !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(suite.rootCommand)) {
      throw new Error(`Invalid suite.json rootCommand: "${suite.rootCommand}"`);
    }
    rootCommand = suite.rootCommand;
  }
  const aliases = {};
  if (suite.aliases !== undefined && suite.aliases !== null) {
    if (typeof suite.aliases !== 'object' || Array.isArray(suite.aliases)) {
      throw new Error('suite.json "aliases" must be an object mapping alias -> [appOrCommand, ...prefixArgs]');
    }
    for (const [aliasName, target] of Object.entries(suite.aliases)) {
      if (FORBIDDEN_KEYS.has(aliasName) || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(aliasName)) {
        throw new Error(`Invalid alias name "${aliasName}" in suite.json`);
      }
      if (!Array.isArray(target) || target.length === 0 || target.some(t => typeof t !== 'string' || !t.trim())) {
        throw new Error(`Alias "${aliasName}" in suite.json must map to a non-empty string array`);
      }
      aliases[aliasName] = target.map(String);
    }
  }
  if (!Array.isArray(suite.apps)) throw new Error('suite.json must declare an "apps" array (may be empty)');

  const apps = [];
  const seenAppIds = new Set();
  const neededEnvs = new Set();
  const neededRuntimes = new Set();
  for (const app of suite.apps) {
    if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Error('Invalid app entry in suite.json');
    if (typeof app.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(app.id) || seenAppIds.has(app.id)) {
      throw new Error(`Invalid or duplicate app id: ${app.id}`);
    }
    seenAppIds.add(app.id);
    if (!['command', 'service', 'job'].includes(app.kind)) {
      throw new Error(`Unsupported app kind "${app.kind}" for app ${app.id}`);
    }
    const entrypoint = assertSafeRelPath(app.entrypoint);
    const runtime = typeof app.runtime === 'string' && app.runtime ? app.runtime : 'node';
    if (runtime !== 'node') {
      throw new Error(
        `Unsupported host app runtime "${runtime}" for app "${app.id}" in suite.json (host suites use zero-dep "node"; run other language toolchains in OCI containers)`,
      );
    }
    neededRuntimes.add(runtime);
    const environment = typeof app.environment === 'string' && app.environment ? app.environment : null;
    if (environment) neededEnvs.add(environment);
    const args = Array.isArray(app.args) ? app.args.map(String) : [];
    const commands = Array.isArray(app.commands)
      ? app.commands.map(c => {
          if (typeof c !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(c)) {
            throw new Error(`Invalid public command name "${c}" for app ${app.id}`);
          }
          return c;
        })
      : (app.kind === 'command' ? [app.id] : []);
    const service = app.kind === 'service' ? {
      switchoverMode: app.service?.switchoverMode === 'in-process' ? 'in-process' : 'peer-restart',
      readinessTimeoutSec: Number.isSafeInteger(app.service?.readiness?.timeoutSec) ? app.service.readiness.timeoutSec : 15,
      drainGraceSec: Number.isSafeInteger(app.service?.drainGraceSec) && app.service.drainGraceSec >= 1 ? app.service.drainGraceSec : 30,
      maxDrainSec: Number.isSafeInteger(app.service?.maxDrainSec) && app.service.maxDrainSec >= 1 ? app.service.maxDrainSec : 120,
      forceTerminateAfterDrain: Boolean(app.service?.forceTerminateAfterDrain),
      minBackoffSec: Number.isSafeInteger(app.service?.restartPolicy?.minBackoffSec) ? app.service.restartPolicy.minBackoffSec : 2,
      maxBackoffSec: Number.isSafeInteger(app.service?.restartPolicy?.maxBackoffSec) ? app.service.restartPolicy.maxBackoffSec : 300,
      crashLoopThreshold: Number.isSafeInteger(app.service?.restartPolicy?.crashLoopThreshold) ? app.service.restartPolicy.crashLoopThreshold : 5,
    } : null;
    const job = app.kind === 'job' ? {
      intervalSec: Number.isSafeInteger(app.job?.intervalSec) && app.job.intervalSec >= 5 ? app.job.intervalSec : 300,
      overlap: app.job?.overlap === 'queue' ? 'queue' : 'skip',
      timeoutSec: Number.isSafeInteger(app.job?.timeoutSec) ? app.job.timeoutSec : 60,
      onSlotChange: normalizeJobOnSlotChange(app.job?.onSlotChange, app.id),
    } : null;
    apps.push({
      id: app.id,
      kind: app.kind,
      runtime,
      environment,
      entrypoint,
      args,
      commands,
      dataSubdir: app.dataSubdir ? assertSafeRelPath(app.dataSubdir) : app.id,
      service,
      job,
    });
  }

  // Load split manifest files on demand so suite.json stays small and only current-platform lockfiles are parsed.
  const manifestBlobs = new Map();
  const readOptional = rel => {
    const data = loadRelFile(rel, true);
    if (data) manifestBlobs.set(rel, data);
    return data;
  };
  const readRequired = rel => {
    const data = loadRelFile(rel, false);
    if (!data) throw new Error(`Missing required manifest file: ${rel}`);
    manifestBlobs.set(rel, data);
    return data;
  };

  let runtimes = {};
  const runtimesRel = `${manifestDir}/runtimes.json`;
  const runtimesBytes = readOptional(runtimesRel);
  if (runtimesBytes) {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(runtimesBytes));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) runtimes = parsed;
  }

  const environments = {};
  for (const envName of [...neededEnvs].sort()) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(envName)) throw new Error(`Invalid environment name: ${envName}`);
    const platformRel = `${manifestDir}/envs/${envName}.${platform}.json`;
    const anyRel = `${manifestDir}/envs/${envName}.any.json`;
    let envBytes = readOptional(platformRel);
    let chosenRel = platformRel;
    if (!envBytes) {
      envBytes = readOptional(anyRel);
      chosenRel = anyRel;
    }
    if (!envBytes) throw new Error(`Missing environment lock manifest for "${envName}" (${platform})`);
    const envSpec = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(envBytes));
    if (!envSpec || typeof envSpec !== 'object') {
      throw new Error(`Invalid environment manifest ${chosenRel}`);
    }
    if (envSpec.kind === 'python-wheels' || envSpec.kind === 'node-packages') {
      throw new Error(
        `Host-side "${envSpec.kind}" provisioning is retired in ${chosenRel}; keep host suites zero-dependency or run package toolchains in OCI containers (supported host env kind: "archive")`,
      );
    }
    if (envSpec.kind !== 'archive') {
      throw new Error(`Invalid environment manifest ${chosenRel}: unsupported kind "${envSpec.kind}" (expected "archive")`);
    }
    if (!Array.isArray(envSpec.packages)) throw new Error(`Environment ${chosenRel} must declare a packages array`);
    for (const pkg of envSpec.packages) {
      if (!pkg || typeof pkg.name !== 'string' || typeof pkg.filename !== 'string' ||
          typeof pkg.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pkg.sha256)) {
        throw new Error(`Invalid locked package entry in ${chosenRel}`);
      }
      if (!Array.isArray(pkg.sources) || !pkg.sources.length) {
        throw new Error(`Package ${pkg.name} in ${chosenRel} must declare at least one source`);
      }
    }
    const computedEnvHash = digest(Buffer.from(JSON.stringify({
      kind: envSpec.kind,
      platform: envSpec.platform ?? platform,
      runtime: envSpec.runtime ?? null,
      packages: [...envSpec.packages].sort((a, b) => a.name.localeCompare(b.name) || a.filename.localeCompare(b.filename))
        .map(p => ({ name: p.name, version: p.version ?? '', filename: p.filename, sha256: p.sha256 })),
    })));
    if (envSpec.envHash && envSpec.envHash !== computedEnvHash) {
      throw new Error(`Environment envHash mismatch in ${chosenRel}`);
    }
    environments[envName] = {
      ...envSpec,
      name: envName,
      relPath: chosenRel,
      envHash: computedEnvHash,
      shortHash: computedEnvHash.slice(0, 16),
    };
  }

  const filesRel = `${manifestDir}/files.json`;
  const filesBytes = readRequired(filesRel);
  const filesParsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(filesBytes));
  if (!filesParsed || typeof filesParsed !== 'object' || Array.isArray(filesParsed) || !filesParsed.files || typeof filesParsed.files !== 'object') {
    throw new Error(`Invalid ${filesRel}: expected { files: { relPath: sha256 } }`);
  }
  const slotFiles = {};
  for (const [rel, expectedSha] of Object.entries(filesParsed.files)) {
    const safeRel = assertSafeRelPath(rel);
    if (typeof expectedSha !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedSha)) {
      throw new Error(`Invalid SHA-256 for slot file ${safeRel}`);
    }
    slotFiles[safeRel] = expectedSha;
  }

  const revisionParts = [`suite.json:${digest(suiteBytes)}`];
  for (const rel of [...manifestBlobs.keys()].sort()) {
    revisionParts.push(`${rel}:${digest(manifestBlobs.get(rel))}`);
  }
  const revision = digest(Buffer.from(revisionParts.join('\n')));

  const configDefaults = {};
  if (suite.configDefaults !== undefined) {
    if (!suite.configDefaults || typeof suite.configDefaults !== 'object' || Array.isArray(suite.configDefaults)) {
      throw new Error('suite.json "configDefaults" must be an object keyed by appId');
    }
    for (const [appId, entry] of Object.entries(suite.configDefaults)) {
      if (FORBIDDEN_KEYS.has(appId) || !SAFE_ID_RE.test(appId)) {
        throw new Error(`Invalid appId "${appId}" in suite.json configDefaults`);
      }
      configDefaults[appId] = validateAppConfigEntry(entry, `configDefaults.${appId}`);
    }
  }
  const configOverlays = validateSuiteAppConfigMap(suite.configOverlays, 'suite.json configOverlays');
  const { resources, retirements } = decodeSuiteResourcesAndRetirements(suite);
  const marketplace = decodeSuiteMarketplace(suite.marketplace);

  return {
    format: 'suite-v1',
    suiteId: suite.suiteId,
    rootCommand,
    aliases,
    revision,
    shortSlotId: revision.slice(0, 16),
    release: suite.release ?? {},
    budgets: suite.budgets ?? {},
    manifestDir,
    suiteBytes,
    manifestBlobs,
    runtimes,
    environments,
    slotFiles,
    apps,
    gates,
    marketplace,
    resources,
    retirements,
    configDefaults,
    configOverlays,
    items: Object.freeze(apps.map(a => `${a.kind}:${a.id}`)),
  };
}

export function readInstalledSuiteSlot(suiteDir) {
  const pointerPath = join(suiteDir, 'current.json');
  if (!existsSync(pointerPath)) return null;
  const pointer = readJson(pointerPath, 16384);
  if (!pointer || typeof pointer.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(pointer.revision)) {
    throw new Error('Invalid suite current.json selection');
  }
  if (pointer.format === 'suite-v1' || pointer.slotLayout === 'v') {
    const slotRel = pointer.slotId || pointer.revision.slice(0, 16);
    const slotDir = join(suiteDir, 'v', slotRel);
    const suiteBytes = readRegular(join(slotDir, 'suite.json'), FILE_LIMIT);
    const decoded = decodeSuiteManifest(suiteBytes, (rel, optional) => {
      const full = resolveContainedPath(slotDir, rel);
      if (!existsSync(full)) {
        if (optional) return null;
        throw new Error(`Missing installed manifest file: ${rel}`);
      }
      return readRegular(full, MANIFEST_LIMIT);
    });
    if (decoded.revision !== pointer.revision) {
      throw new Error('Installed suite-v1 slot bytes do not match selected revision');
    }
    const meta = existsSync(join(slotDir, 'metadata.json')) ? readJson(join(slotDir, 'metadata.json'), 32768) : {};
    return Object.freeze({
      suiteId: pointer.suiteId,
      generation: Number.isSafeInteger(pointer.generation) ? pointer.generation : 1,
      revision: decoded.revision,
      shortSlotId: decoded.shortSlotId,
      commit: pointer.commit ?? null,
      pinCommit: pointer.pinCommit ?? null,
      policy: pointer.policy ?? null,
      installedByManager: pointer.installedByManager ?? null,
      selectedAt: pointer.selectedAt ?? null,
      slotDir,
      format: 'suite-v1',
      rootCommand: decoded.rootCommand,
      aliases: decoded.aliases,
      release: decoded.release,
      apps: decoded.apps,
      marketplace: decoded.marketplace,
      resources: decoded.resources,
      retirements: decoded.retirements,
      configDefaults: decoded.configDefaults,
      configOverlays: decoded.configOverlays,
      runtimes: decoded.runtimes,
      environments: decoded.environments,
      envDirs: meta.envDirs ?? pointer.envDirs ?? {},
      items: decoded.items,
      catalogs: null,
    });
  }
  const slotDir = join(suiteDir, 'versions', pointer.revision);
  const catalogBytes = readRegular(join(slotDir, 'catalog.json'), CATALOG_LIMIT);
  const footprint = decodeFootprint(catalogBytes, slotDir);
  if (footprint.revision !== pointer.revision) {
    throw new Error('Installed suite slot bytes do not match selected revision');
  }
  return Object.freeze({
    suiteId: pointer.suiteId,
    generation: Number.isSafeInteger(pointer.generation) ? pointer.generation : 1,
    revision: footprint.revision,
    commit: pointer.commit ?? null,
    pinCommit: pointer.pinCommit ?? null,
    policy: pointer.policy ?? null,
    installedByManager: pointer.installedByManager ?? null,
    selectedAt: pointer.selectedAt ?? null,
    slotDir,
    format: footprint.format,
    apps: [],
    envDirs: {},
    items: footprint.items,
    catalogs: footprint.catalogs,
  });
}

export function verifyManagerSlot(slotDir) {
  const manifest = readJson(join(slotDir, 'manifest.json'), 16384);
  if (!manifest || manifest.format !== 1 || typeof manifest.version !== 'string' || !manifest.files || typeof manifest.files !== 'object') {
    throw new Error(`Invalid manager manifest in ${slotDir}`);
  }
  for (const [name, expected] of Object.entries(manifest.files)) {
    if (!/^[a-z0-9._-]+\.mjs$/u.test(name) || typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) {
      throw new Error(`Invalid manager manifest entry: ${name}`);
    }
    const actual = digest(readRegular(join(slotDir, name), FILE_LIMIT));
    if (actual !== expected) throw new Error(`Manager slot file integrity mismatch: ${name}`);
  }
  return manifest;
}

// Shared app helper: start once at app startup. Uses OS fs.watch for instant switchover
// with near-zero idle CPU, plus a stat-gated fallback timer in case an OS event is missed.
export function followSlot(suiteDir, { intervalMs = 10000, onUpdate } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 20 || intervalMs > 60000) {
    throw new Error('intervalMs must be between 20 and 60000');
  }
  let current = null;
  let error = null;
  let lastPointerHash = null;
  let lastStatSig = null;

  function observe(force = false) {
    try {
      const pointerPath = join(suiteDir, 'current.json');
      const st = lstatSync(pointerPath, { throwIfNoEntry: false });
      if (!st) {
        error = null;
        return;
      }
      const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
      if (!force && sig === lastStatSig) {
        error = null;
        return;
      }
      const raw = readRegular(pointerPath, 8192);
      const ptrHash = digest(raw);
      lastStatSig = sig;
      if (ptrHash !== lastPointerHash) {
        const next = readInstalledSuiteSlot(suiteDir);
        const prev = current;
        current = next;
        lastPointerHash = ptrHash;
        if (next && typeof onUpdate === 'function') {
          try { onUpdate(next, prev); } catch { /* App callback errors must not break observation. */ }
        }
      }
      error = null;
    } catch (err) {
      error = err.code ?? err.message;
    }
  }

  observe(true);
  let watcher = null;
  let debounce = null;
  try {
    ensureDir(suiteDir);
    watcher = fsWatch(suiteDir, { persistent: false }, (_event, filename) => {
      if (filename && filename !== 'current.json') return;
      if (debounce) return;
      debounce = setTimeout(() => { debounce = null; observe(true); }, 30);
      debounce.unref();
    });
    watcher.on('error', () => { /* Fallback timer keeps observing. */ });
  } catch { /* Fallback timer keeps observing if fs.watch is unavailable. */ }

  const timer = setInterval(() => observe(false), intervalMs);
  timer.unref();
  return Object.freeze({
    get current() { return current; },
    get error() { return error; },
    refresh: () => observe(true),
    close() {
      clearInterval(timer);
      if (debounce) clearTimeout(debounce);
      try { watcher?.close(); } catch { /* Ignore close errors. */ }
    },
  });
}

export function normalizeLocalPath(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Expected a non-empty local path');
  const full = resolve(input);
  if (!isAbsolute(full) || /^[\\/]{2}/u.test(full)) throw new Error(`Expected an ordinary local path: ${input}`);
  return full;
}

export function defaultRoot() {
  const base = process.env.LOCALAPPDATA || process.env.HOME || process.env.USERPROFILE;
  if (!base) throw new Error('Cannot resolve default Switchframe root');
  return join(base, '.aperture', 'switchframe');
}

// Single shared peer bin directory on User PATH (`%LOCALAPPDATA%\.aperture\bin` on Windows,
// `~/.aperture/bin` on POSIX) where `switchframe` lives as a peer to per-suite root stubs.
export function sharedBinDir(root) {
  return join(dirname(normalizeLocalPath(root)), 'bin');
}

export function installImmutableSlot(versionsDir, id, writer) {
  ensureDir(versionsDir);
  const target = join(versionsDir, id);
  if (lstatSync(target, { throwIfNoEntry: false })) {
    if (!lstatSync(target).isDirectory()) throw new Error(`Slot path is not a directory: ${target}`);
    return { slotDir: target, created: false };
  }
  const pending = mkdtempSync(join(versionsDir, '.pending-'));
  try {
    writer(pending);
    const published = publishNewFolder(pending, target);
    return { slotDir: target, created: published };
  } finally {
    rmSync(pending, { recursive: true, force: true });
  }
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function safeReadText(path) {
  return readFileSync(path, 'utf8');
}

// --- Dynamic Config / Loadout Single-Selection Storage & 4-Layer Resolver ---
// Precedence (lowest to highest):
//   1. Base suite defaults (`suite.json` configDefaults of the verified selected slot)
//   2. Consuming harness overlay (`suite.json` configOverlays of a locally bound active harness)
//   3. Tracked operator loadout (`loadout.json` defaults.apps, then machines[machineId].apps)
//   4. Machine-local overrides (`<root>/local-overrides.json` apps)
// Later layers replace a whole value at a setting key (no deep recursive merge).

export function loadoutDir(root) {
  return join(normalizeLocalPath(root), 'loadout');
}

export function loadoutPointerPath(root) {
  return join(loadoutDir(root), 'current.json');
}

export function localOverridesPath(root) {
  return join(normalizeLocalPath(root), 'local-overrides.json');
}

export function decodeTrackedLoadout(bytes, machineId) {
  if (typeof machineId !== 'string' || !SAFE_MACHINE_ID_RE.test(machineId)) {
    throw new Error(`Invalid loadout machineId: "${machineId}"`);
  }
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== 1) {
    throw new Error('Invalid tracked loadout.json: expected object with format 1');
  }
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden top-level key "${key}" in tracked loadout.json`);
    }
  }
  const defaultApps = parsed.defaults !== undefined
    ? (() => {
        if (!parsed.defaults || typeof parsed.defaults !== 'object' || Array.isArray(parsed.defaults)) {
          throw new Error('Tracked loadout.json "defaults" must be an object');
        }
        for (const k of Object.keys(parsed.defaults)) {
          if (FORBIDDEN_KEYS.has(k)) {
            throw new Error(`Forbidden key "${k}" in tracked loadout.json defaults`);
          }
        }
        return validateSuiteAppConfigMap(parsed.defaults.apps, 'loadout.defaults.apps');
      })()
    : {};

  if (!parsed.machines || typeof parsed.machines !== 'object' || Array.isArray(parsed.machines)) {
    throw new Error('Tracked loadout.json must declare a "machines" object');
  }
  if (!Object.prototype.hasOwnProperty.call(parsed.machines, machineId)) {
    throw new Error(`Tracked loadout.json is missing required entry for machine "${machineId}"`);
  }
  const machineEntry = parsed.machines[machineId];
  if (!machineEntry || typeof machineEntry !== 'object' || Array.isArray(machineEntry)) {
    throw new Error(`Tracked loadout.json entry for machine "${machineId}" must be an object`);
  }
  for (const k of Object.keys(machineEntry)) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new Error(`Forbidden key "${k}" in tracked loadout.json machines.${machineId}`);
    }
  }
  if (!Array.isArray(machineEntry.suites)) {
    throw new Error(`Tracked loadout.json machines.${machineId} must declare an explicit "suites" array`);
  }
  const seenSuites = new Set();
  const suites = [];
  for (const sid of machineEntry.suites) {
    if (typeof sid !== 'string' || !SAFE_ID_RE.test(sid)) {
      throw new Error(`Invalid suiteId "${sid}" in tracked loadout.json machines.${machineId}.suites`);
    }
    if (!seenSuites.has(sid)) {
      seenSuites.add(sid);
      suites.push(sid);
    }
  }
  suites.sort();
  const machineApps = validateSuiteAppConfigMap(machineEntry.apps, `loadout.machines.${machineId}.apps`);
  const normalized = {
    format: 1,
    machineId,
    suites,
    defaults: { apps: defaultApps },
    machineApps,
  };
  const canonicalBytes = Buffer.from(`${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  if (canonicalBytes.length > FILE_LIMIT) {
    throw new Error(`Normalized tracked loadout.json exceeds ${FILE_LIMIT} byte limit (${canonicalBytes.length} bytes)`);
  }
  return {
    ...normalized,
    normalizedSha: digest(canonicalBytes),
    canonicalBytes,
  };
}

export function decodeLocalOverrides(bytes) {
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== 1) {
    throw new Error('Invalid local-overrides.json: expected object with format 1');
  }
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden key "${key}" in local-overrides.json`);
    }
    if (['suites', 'loadout', 'allowedSuites', 'product'].includes(key)) {
      throw new Error(`Unsupported membership/policy key "${key}" in local-overrides.json`);
    }
  }
  const apps = validateSuiteAppConfigMap(parsed.apps, 'local-overrides.apps');
  const normalized = { format: 1, apps };
  return {
    ...normalized,
    hash: digest(Buffer.from(JSON.stringify(normalized), 'utf8')),
  };
}

export function activeSuitePolicies(cfg, effectiveLoadout = null) {
  const policies = Object.create(null);
  for (const [id, pol] of Object.entries(cfg?.suites || {})) {
    if (!FORBIDDEN_KEYS.has(id)) policies[id] = pol;
  }
  const allowed = cfg?.loadout?.allowedSuites || {};
  const appliedPolicies = effectiveLoadout?.appliedPolicies && typeof effectiveLoadout.appliedPolicies === 'object'
    ? effectiveLoadout.appliedPolicies
    : null;
  const applied = Array.isArray(effectiveLoadout?.appliedTrackedSuites)
    ? effectiveLoadout.appliedTrackedSuites
    : [];
  for (const sid of applied) {
    if (FORBIDDEN_KEYS.has(sid) || Object.prototype.hasOwnProperty.call(policies, sid)) continue;
    // Always prefer the durable approved policy snapshot recorded at enrollment so a local
    // edit to allowedSuites never silently retargets an active suite without withdrawal!
    if (appliedPolicies && Object.prototype.hasOwnProperty.call(appliedPolicies, sid)) {
      policies[sid] = appliedPolicies[sid];
    } else if (Object.prototype.hasOwnProperty.call(allowed, sid)) {
      policies[sid] = allowed[sid];
    }
  }
  return policies;
}

function mergeAppConfigLayers(layers, defaultEnabled) {
  let enabled = defaultEnabled;
  const settings = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (typeof layer.enabled === 'boolean') enabled = layer.enabled;
    if (layer.settings && typeof layer.settings === 'object') {
      for (const [k, v] of Object.entries(layer.settings)) {
        settings[k] = v;
      }
    }
  }
  return { enabled, settings };
}

export function resolveEffectiveLoadout({
  root,
  cfg,
  epoch = 0,
  appliedTrackedSuites = [],
  appliedPolicies = null,
  trackedDoc = null,
  trackedSourceMeta = null,
  localOverrides = null,
  suiteSnapshots = {},
}) {
  const machineId = cfg.loadout?.machineId || null;
  const applied = [...new Set(appliedTrackedSuites)].sort();
  const policies = activeSuitePolicies(cfg, { appliedTrackedSuites: applied, appliedPolicies });
  const suites = {};
  const apps = {};
  const skippedSuites = {};

  for (const sid of Object.keys(policies).sort()) {
    const policy = policies[sid];
    const suiteDir = resolveSuiteDir(root, sid, policy);
    let snap;
    try {
      snap = suiteSnapshots[sid] !== undefined ? suiteSnapshots[sid] : readInstalledSuiteSlot(suiteDir);
    } catch (err) {
      // Fault-isolate an unreadable or retired suite slot so healthy suites still publish and cut over.
      skippedSuites[sid] = err?.message || String(err);
      continue;
    }
    if (!snap) continue;
    suites[sid] = {
      installRoot: suiteDir,
      format: snap.format,
      generation: snap.generation ?? 1,
      revision: snap.revision,
      slotId: snap.shortSlotId ?? snap.revision.slice(0, 16),
      slotDir: snap.slotDir,
    };
    if (snap.format !== 'suite-v1') continue;

    // Layer 2: bound consuming harness overlay (only if that harness is actively enrolled and installed).
    const boundHarnessId = cfg.harnessOverlays?.[sid] || null;
    let harnessSnap = null;
    if (boundHarnessId && policies[boundHarnessId]) {
      try {
        harnessSnap = suiteSnapshots[boundHarnessId] !== undefined
          ? suiteSnapshots[boundHarnessId]
          : readInstalledSuiteSlot(resolveSuiteDir(root, boundHarnessId, policies[boundHarnessId]));
      } catch (err) {
        // Fail closed for dependent targets when their bound harness overlay is unreadable so
        // a corrupt harness never strips an `enabled: false` gate and starts disabled services.
        delete suites[sid];
        skippedSuites[sid] = `Bound harness "${boundHarnessId}" unreadable: ${err?.message || String(err)}`;
        continue;
      }
    }
    const harnessOverlayForSuite = harnessSnap?.configOverlays?.[sid] || {};

    const suiteApps = {};
    for (const app of snap.apps) {
      const layer1 = snap.configDefaults?.[app.id] || null;
      const layer2 = harnessOverlayForSuite[app.id] || null;
      const layer3a = trackedDoc?.defaults?.apps?.[sid]?.[app.id] || null;
      const layer3b = trackedDoc?.machineApps?.[sid]?.[app.id] || null;
      const layer4 = localOverrides?.apps?.[sid]?.[app.id] || null;
      suiteApps[app.id] = mergeAppConfigLayers([layer1, layer2, layer3a, layer3b, layer4], true);
    }
    apps[sid] = suiteApps;
  }

  const body = {
    format: 1,
    machineId,
    epoch,
    appliedTrackedSuites: applied,
    ...(appliedPolicies ? { appliedPolicies } : {}),
    trackedSource: trackedDoc
      ? {
          normalizedSha: trackedDoc.normalizedSha,
          ...(trackedSourceMeta || {}),
        }
      : null,
    localOverridesHash: localOverrides?.hash || null,
    ...(Object.keys(skippedSuites).length > 0 ? { skippedSuites } : {}),
    suites,
    apps,
  };
  const snapshotHash = digest(Buffer.from(JSON.stringify(body), 'utf8')).slice(0, 24);
  return { ...body, snapshotHash };
}

export function publishEffectiveLoadout(root, snapshot) {
  const serializedSnap = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  if (serializedSnap.length > FILE_LIMIT) {
    throw new Error(`Refusing to publish oversized effective-loadout.json (${serializedSnap.length} bytes > ${FILE_LIMIT} byte limit)`);
  }
  const dir = ensureDir(loadoutDir(root));
  const versionsDir = ensureDir(join(dir, 'v'));
  const targetDir = join(versionsDir, snapshot.snapshotHash);
  const snapshotPath = join(targetDir, 'effective-loadout.json');
  const ptrPath = loadoutPointerPath(root);
  const existingPtr = existsSync(ptrPath) ? (() => { try { return readJson(ptrPath, 16384); } catch { return null; } })() : null;
  const pointer = {
    format: 1,
    snapshotHash: snapshot.snapshotHash,
    previousSnapshotHash: existingPtr?.snapshotHash || null,
    path: snapshotPath,
    machineId: snapshot.machineId,
    epoch: snapshot.epoch,
    appliedTrackedSuites: snapshot.appliedTrackedSuites,
    trackedNormalizedSha: snapshot.trackedSource?.normalizedSha || null,
    localOverridesHash: snapshot.localOverridesHash || null,
    publishedAt: new Date().toISOString(),
  };
  const serializedPtr = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`, 'utf8');
  if (serializedPtr.length > 16384) {
    throw new Error(`Refusing to publish oversized loadout current.json (${serializedPtr.length} bytes > 16384 byte limit)`);
  }
  if (!existsSync(snapshotPath)) {
    installImmutableSlot(versionsDir, snapshot.snapshotHash, pending => {
      writeFileSync(join(pending, 'effective-loadout.json'), serializedSnap, { flag: 'wx' });
    });
  }
  if (existingPtr?.snapshotHash === snapshot.snapshotHash && existsSync(snapshotPath)) {
    return { pointerPath: ptrPath, snapshotPath, snapshotHash: snapshot.snapshotHash, changed: false };
  }
  replaceFile(ptrPath, serializedPtr);
  return { pointerPath: ptrPath, snapshotPath, snapshotHash: snapshot.snapshotHash, changed: true };
}

export function readEffectiveLoadout(root) {
  const ptrPath = loadoutPointerPath(root);
  if (!existsSync(ptrPath)) return null;
  const ptr = readJson(ptrPath, 16384);
  if (!ptr || ptr.format !== 1 || typeof ptr.snapshotHash !== 'string' || !/^[a-f0-9]{16,64}$/u.test(ptr.snapshotHash)) {
    throw new Error(`Invalid loadout current.json at ${ptrPath}`);
  }
  const snapshotPath = join(loadoutDir(root), 'v', ptr.snapshotHash, 'effective-loadout.json');
  const snap = readJson(snapshotPath, FILE_LIMIT);
  if (!snap || typeof snap !== 'object' || snap.format !== 1 || snap.snapshotHash !== ptr.snapshotHash) {
    throw new Error(`Loadout snapshot hash mismatch at ${snapshotPath}`);
  }
  const { snapshotHash: _storedHash, ...body } = snap;
  const recomputed = digest(Buffer.from(JSON.stringify(body), 'utf8')).slice(0, 24);
  if (recomputed !== ptr.snapshotHash) {
    throw new Error(`Loadout snapshot content integrity mismatch at ${snapshotPath}: expected ${ptr.snapshotHash}, got ${recomputed}`);
  }
  return { pointer: ptr, snapshot: snap, pointerPath: ptrPath, snapshotPath };
}

// --- Desired-State Ledger (`<root>/applied-ledger.json`) ---

export const LEDGER_SCHEMA_VERSION = SUPPORTED_STATE_SCHEMA_VERSION;
const MAX_COMPLETED_RETIREMENTS = 128;

function isPlainObj(v) {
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
 * - Missing file -> empty v1 ledger.
 * - Unversioned N-1 record -> defaults to schemaVersion 1.
 * - N+1 unknown fields -> tolerated and preserved on write.
 * - Breaking v2+ record -> refused before selection/activation.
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
    active: isPlainObj(doc.active) ? { ...doc.active } : {},
    orphaned: isPlainObj(doc.orphaned) ? { ...doc.orphaned } : {},
    systemDepRefcounts: isPlainObj(doc.systemDepRefcounts) ? { ...doc.systemDepRefcounts } : {},
    pendingMaintenance: Array.isArray(doc.pendingMaintenance) ? [...doc.pendingMaintenance] : [],
    completedRetirements: isPlainObj(doc.completedRetirements) ? { ...doc.completedRetirements } : {},
  };
}

export function assertLedgerCompatible(root) {
  if (existsSync(appliedLedgerPath(root))) readAppliedLedger(root);
}

function pruneCompletedRetirements(map, maxEntries = MAX_COMPLETED_RETIREMENTS) {
  const entries = Object.entries(map || {});
  if (entries.length <= maxEntries) return { ...map };
  entries.sort((a, b) => String(b[1]?.completedAt || '').localeCompare(String(a[1]?.completedAt || '')));
  const out = {};
  for (const [k, v] of entries.slice(0, maxEntries)) out[k] = v;
  return out;
}

export function writeAppliedLedger(root, prevDoc, nextPatch) {
  const base = isPlainObj(prevDoc) ? prevDoc : emptyAppliedLedger();
  const merged = mergeVersionedState(base, nextPatch, {
    supportedVersion: LEDGER_SCHEMA_VERSION,
    label: 'applied-ledger.json',
  });
  // Replace collection maps wholesale so genuinely retired keys are removed, while callers
  // already recursively preserved nested N+1 unknown fields on surviving entries via deepMergePreservingUnknown.
  if (nextPatch.active !== undefined) merged.active = nextPatch.active;
  if (nextPatch.orphaned !== undefined) merged.orphaned = nextPatch.orphaned;
  if (nextPatch.systemDepRefcounts !== undefined) merged.systemDepRefcounts = nextPatch.systemDepRefcounts;
  if (nextPatch.pendingMaintenance !== undefined) merged.pendingMaintenance = nextPatch.pendingMaintenance;
  if (nextPatch.completedRetirements !== undefined) {
    merged.completedRetirements = pruneCompletedRetirements(nextPatch.completedRetirements);
  }
  const checkBytes = Buffer.byteLength(`${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  if (checkBytes > FILE_LIMIT) {
    merged.completedRetirements = pruneCompletedRetirements(merged.completedRetirements, 16);
    const trimmedBytes = Buffer.byteLength(`${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    if (trimmedBytes > FILE_LIMIT) {
      throw new Error(`Refusing to write oversized applied-ledger.json (${trimmedBytes} bytes > ${FILE_LIMIT} byte limit)`);
    }
  }
  writeJson(appliedLedgerPath(root), merged);
  return merged;
}

function resourceKey(suiteId, kind, id) {
  return `${suiteId}:${kind}:${id}`;
}

function isOwnedMarketplace(item) {
  return item?.kind === 'marketplace' && item.id === 'marketplace' && item.retentionClass === 'A'
    && item.ownershipMode === 'managed' && typeof item.suiteDir === 'string' && isAbsolute(item.suiteDir);
}

function marketplaceLocationKey(item) {
  return `${resourceKey(item.suiteId, 'marketplace', 'marketplace')}@${specHashOf([
    normPathKey(item.suiteDir), item.dropinPath ? normPathKey(item.dropinPath) : null,
  ])}`;
}

function retireMarketplaceDropin(item, homeDir) {
  const path = marketplaceDropinPath(item.dropinStableId, homeDir);
  if (!isAbsolute(item.dropinPath) || normPathKey(item.dropinPath) !== normPathKey(path)) {
    throw new Error(`Refusing marketplace drop-in retirement outside the current registry: ${item.dropinPath}`);
  }
  syncMarketplaceDropin(path, item.dropinStableId, item.suiteId, {
    projectedPath: resolve(item.suiteDir, 'marketplace'), retire: true,
  });
}

export function retireInstalledMarketplaceDropins(root, { homeDir, suiteDirs } = {}) {
  const { active, orphaned } = readAppliedLedger(root);
  const roots = suiteDirs && new Set(suiteDirs.map(normPathKey));
  const deferred = [];
  for (const item of [...Object.values(active), ...Object.values(orphaned)]) {
    if (!isOwnedMarketplace(item) || !item.dropinPath || (roots && !roots.has(normPathKey(item.suiteDir)))) continue;
    try { retireMarketplaceDropin(item, homeDir); }
    catch (err) { deferred.push({ suiteId: item.suiteId, path: item.dropinPath, reason: err.message }); }
  }
  return deferred;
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
 * Walks every existing ancestor segment from `anchorDir` down to `targetPath` using `lstatSync`
 * (never `existsSync`, so dangling symlinks are detected and rejected) plus `realpathSync` containment.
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
    if (!st) return { safe: true, exists: false, isSymlink: false };
    if (st.isSymbolicLink()) return { safe: false, exists: true, isSymlink: true, reason: 'symlink-in-path' };
    const realCur = realpathSync(cur);
    if (!pathsOverlap(realCur, realAnchor) || !normPathKey(realCur).startsWith(normPathKey(realAnchor))) {
      return { safe: false, exists: true, isSymlink: false, reason: 'realpath-escape' };
    }
  }
  return { safe: true, exists: true, isSymlink: false };
}

function stripOrphanFields(rec) {
  if (!isPlainObj(rec)) return {};
  const copy = { ...rec };
  delete copy.state;
  delete copy.orphanedAt;
  delete copy.orphanedFromRevision;
  delete copy.retirementAction;
  return copy;
}

export function collectDesiredResources(root, cfg, appliedState = null) {
  const policies = activeSuitePolicies(cfg, appliedState);
  const desired = {};
  const declaredRetirements = {};
  const systemDepOwners = new Map();
  const suiteRevisions = {};
  const unreadableSuites = new Set();
  const marketplaces = new Map();

  for (const [suiteId, policy] of Object.entries(policies)) {
    const suiteDir = resolveSuiteDir(root, suiteId, policy);
    let snap = null;
    try {
      snap = readInstalledSuiteSlot(suiteDir);
    } catch {
      unreadableSuites.add(suiteId);
      continue;
    }
    // Missing current.json on an enrolled suite is unavailable state (not withdrawal, which removes from policies).
    if (!snap) {
      unreadableSuites.add(suiteId);
      continue;
    }
    if (snap.marketplace) marketplaces.set(suiteId, { suiteDir, snap });
    if (snap.format !== 'suite-v1') continue;

    suiteRevisions[suiteId] = { revision: snap.revision, slotId: snap.shortSlotId, suiteDir };

    if (snap.rootCommand) {
      const spec = { rootCommand: snap.rootCommand, aliases: snap.aliases || {} };
      const k = resourceKey(suiteId, 'stub', snap.rootCommand);
      desired[k] = {
        key: k, suiteId, kind: 'stub', id: snap.rootCommand,
        retentionClass: 'ephemeral', ownershipMode: 'managed', suiteDir, revision: snap.revision,
        specHash: specHashOf(spec), spec,
      };
    }

    for (const app of snap.apps || []) {
      const spec = { kind: app.kind, entrypoint: app.entrypoint, commands: app.commands || [], args: app.args || [] };
      const k = resourceKey(suiteId, app.kind, app.id);
      desired[k] = {
        key: k, suiteId, kind: app.kind, id: app.id,
        retentionClass: 'ephemeral', ownershipMode: 'managed', suiteDir, revision: snap.revision,
        specHash: specHashOf(spec), spec,
      };
    }

    const res = snap.resources || { stateDirs: [], systemDeps: [], containers: [] };
    for (const sd of res.stateDirs || []) {
      const k = resourceKey(suiteId, 'stateDir', sd.id);
      desired[k] = {
        key: k, suiteId, kind: 'stateDir', id: sd.id,
        retentionClass: sd.class, ownershipMode: sd.scope === 'user-home' ? 'declared-external' : 'managed',
        suiteDir, revision: snap.revision, specHash: specHashOf(sd), spec: sd,
      };
    }
    for (const dep of res.systemDeps || []) {
      const k = resourceKey(suiteId, 'systemDep', dep.id);
      desired[k] = {
        key: k, suiteId, kind: 'systemDep', id: dep.id,
        retentionClass: 'durable', ownershipMode: 'refcounted', suiteDir, revision: snap.revision,
        specHash: specHashOf(dep), spec: dep,
      };
      if (!systemDepOwners.has(dep.id)) systemDepOwners.set(dep.id, new Set());
      systemDepOwners.get(dep.id).add(suiteId);
    }
    for (const ctr of res.containers || []) {
      const k = resourceKey(suiteId, 'container', ctr.id);
      desired[k] = {
        key: k, suiteId, kind: 'container', id: ctr.id,
        retentionClass: 'ephemeral', ownershipMode: 'declared-external', suiteDir, revision: snap.revision,
        specHash: specHashOf(ctr), spec: ctr,
      };
    }

    for (const ret of snap.retirements || []) {
      const rk = resourceKey(suiteId, ret.kind, ret.id);
      declaredRetirements[rk] = { ...ret, suiteId, suiteDir, revision: snap.revision };
    }
  }

  return { desired, declaredRetirements, systemDepOwners, suiteRevisions, unreadableSuites, marketplaces };
}

/**
 * Pure level-triggered reconciliation: `diff(Desired(G_new), OwnedLedger)`.
 */
export function reconcileDesiredStateLedger(root, cfg, { appliedState = null, nowIso = new Date().toISOString(), homeDir } = {}) {
  const prev = readAppliedLedger(root);
  const { desired, declaredRetirements, systemDepOwners, unreadableSuites, marketplaces } = collectDesiredResources(root, cfg, appliedState);

  const nextActive = {};
  const nextOrphaned = { ...prev.orphaned };
  const nextCompletedRetirements = { ...prev.completedRetirements };

  const added = [];
  const updated = [];
  const restored = [];
  const retired = [];
  const orphaned = [];
  const marketplaceErrors = {};
  const reportMarketplaceError = (suiteId, err) => {
    marketplaceErrors[suiteId] = [marketplaceErrors[suiteId], err.message].filter(Boolean).join('; ');
  };

  for (const [suiteId, { suiteDir, snap }] of marketplaces) {
    let spec;
    try {
      spec = resolveSuiteMarketplace(snap.slotDir, snap.marketplace);
      const k = resourceKey(suiteId, 'marketplace', 'marketplace');
      const dropinStableId = spec.stableId;
      const dropinPath = dropinStableId ? marketplaceDropinPath(dropinStableId, homeDir) : null;
      syncMarketplaceLink(suiteDir, spec.target);
      desired[k] = {
        key: k, suiteId, kind: 'marketplace', id: 'marketplace', retentionClass: 'A',
        ownershipMode: 'managed', suiteDir, revision: snap.revision, spec,
        specHash: specHashOf(dropinPath ? { ...spec, dropinPath } : spec), dropinStableId, dropinPath,
      };
    } catch (err) {
      marketplaceErrors[suiteId] = err.message;
      if (spec === undefined) {
        // A damaged slot can make a previously valid projection point outside the slot.
        try { syncMarketplaceLink(suiteDir, null); }
        catch (unlinkError) { marketplaceErrors[suiteId] += `; link removal failed: ${unlinkError.message}`; }
      }
    }
  }

  const previousMarketplaces = [...Object.entries(prev.orphaned), ...Object.entries(prev.active)]
    .filter(([, item]) => isOwnedMarketplace(item));
  const projectionFailures = new Set(Object.keys(marketplaceErrors));
  const pendingPublication = new Map();
  const blockedPublication = new Set();
  const failedRetirements = new Set();
  const projectedLocation = item => normPathKey(join(item.suiteDir, 'marketplace'));
  const projectedRoots = new Set(Object.values(desired).filter(isOwnedMarketplace).map(item => normPathKey(item.suiteDir)));
  for (const [k, item] of previousMarketplaces) {
    if (unreadableSuites.has(item.suiteId) || projectionFailures.has(item.suiteId)) continue;
    const suiteKey = resourceKey(item.suiteId, 'marketplace', 'marketplace');
    const next = desired[suiteKey];
    const sameDropin = item.dropinPath && next?.dropinPath && normPathKey(item.dropinPath) === normPathKey(next.dropinPath);
    try {
      if (!projectedRoots.has(normPathKey(item.suiteDir))) {
        syncMarketplaceLink(item.suiteDir, null);
      }
      if (sameDropin) {
        const pending = pendingPublication.get(suiteKey) ?? [];
        pending.push([k, item]);
        pendingPublication.set(suiteKey, pending);
        continue;
      }
      if (item.dropinPath) retireMarketplaceDropin(item, homeDir);
      delete nextOrphaned[k];
      if (!next) retired.push(k);
    } catch (err) {
      reportMarketplaceError(item.suiteId, err);
      if (next) {
        blockedPublication.add(suiteKey);
        const oldKey = marketplaceLocationKey(item);
        nextOrphaned[oldKey] = { ...item, key: oldKey };
        if (k !== oldKey) delete nextOrphaned[k];
      } else failedRetirements.add(k);
    }
  }

  // Keep the previous ledger intact until the final commit, adding only locations about to be published.
  let publicationIntents = { ...prev.orphaned };
  for (const [k, item] of Object.entries(desired)) {
    const existedActive = prev.active[k];
    const existedOrphan = nextOrphaned[k];
    if (isOwnedMarketplace(item) && item.dropinPath) {
      const previous = pendingPublication.get(k) ?? [];
      const previousPaths = previous.map(([, record]) => projectedLocation(record));
      const alreadyRecorded = previousPaths.includes(projectedLocation(item));
      let published = false;
      if (!blockedPublication.has(k)) {
        try {
          syncMarketplaceDropin(item.dropinPath, item.dropinStableId, item.suiteId, {
            projectedPath: resolve(item.suiteDir, 'marketplace'), nowIso, previousPaths,
            recordOwnership: () => {
              if (alreadyRecorded) return;
              const intentKey = marketplaceLocationKey(item);
              const intents = { ...publicationIntents, [intentKey]: { ...item, key: intentKey } };
              writeAppliedLedger(root, prev, { orphaned: intents });
              publicationIntents = intents;
            },
          });
          published = true;
        } catch (err) {
          reportMarketplaceError(item.suiteId, err);
        }
      }
      for (const [oldKey, old] of previous) {
        if (oldKey !== k) delete nextOrphaned[oldKey];
        if (!published && projectedLocation(old) !== projectedLocation(item)) {
          const retainedKey = marketplaceLocationKey(old);
          nextOrphaned[retainedKey] = { ...old, key: retainedKey };
        }
      }
      if (!published && !alreadyRecorded) {
        item.dropinStableId = null;
        item.dropinPath = null;
        item.specHash = specHashOf(item.spec);
      }
    }

    // Materialize managed suite-local stateDirs before recording them active (symlink-safe).
    if (item.kind === 'stateDir' && item.ownershipMode === 'managed' && item.suiteDir && item.spec?.path) {
      try {
        const anchorDir = resolveStateDirBase(item.suiteDir, item.spec);
        const targetPath = resolveStateDirPath(item.suiteDir, item.spec);
        const chk = inspectContainedNoSymlinkPath(anchorDir, targetPath);
        if (chk.safe && !chk.exists) mkdirSync(targetPath, { recursive: true });
      } catch { /* Non-fatal; app can also create its dir on launch. */ }
    }

    // If a stateDir changed physical path or scope while keeping its ID, retain the OLD physical path as an orphan!
    if (existedActive && existedActive.kind === 'stateDir' && item.kind === 'stateDir'
      && existedActive.suiteDir && existedActive.spec?.path && item.suiteDir && item.spec?.path) {
      try {
        const oldPath = resolveStateDirPath(existedActive.suiteDir, existedActive.spec);
        const newPath = resolveStateDirPath(item.suiteDir, item.spec);
        if (normPathKey(oldPath) !== normPathKey(newPath)) {
          const movedKey = `${k}@prev:${existedActive.specHash || specHashOf(existedActive.spec)}`;
          if (!nextOrphaned[movedKey]) {
            nextOrphaned[movedKey] = {
              ...existedActive,
              key: movedKey,
              state: 'orphaned',
              orphanedAt: nowIso,
              orphanedFromRevision: existedActive.revision || null,
              retirementAction: existedActive.retentionClass === 'durable' ? 'preserve' : 'sweep-after-keepSlots',
            };
            orphaned.push(movedKey);
          }
        }
      } catch { /* Ignore invalid path. */ }
    }

    if (existedOrphan) {
      delete nextOrphaned[k];
      restored.push(k);
    }

    if (!existedActive) {
      if (!existedOrphan) added.push(k);
      const baseRec = existedOrphan ? stripOrphanFields(existedOrphan) : {};
      nextActive[k] = deepMergePreservingUnknown(baseRec, {
        ...item,
        firstSeenAt: existedOrphan?.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
      });
    } else if (existedActive.specHash !== item.specHash || existedActive.revision !== item.revision
      || (isOwnedMarketplace(item) && normPathKey(existedActive.suiteDir) !== normPathKey(item.suiteDir))) {
      updated.push(k);
      nextActive[k] = deepMergePreservingUnknown(existedActive, {
        ...item,
        firstSeenAt: existedActive.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
      });
    } else {
      nextActive[k] = { ...existedActive, lastSeenAt: nowIso };
    }
  }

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
    if (isOwnedMarketplace(prevItem)) {
      if (projectionFailures.has(prevItem.suiteId) || failedRetirements.has(k)) nextActive[k] = prevItem;
      continue;
    }
    const explicitRet = declaredRetirements[k] || null;
    if (prevItem.retentionClass === 'ephemeral') {
      retired.push(k);
      const defaultEphemeralAction = prevItem.kind === 'container' ? 'queue-maintain-remove' : 'drain-and-delete';
      nextOrphaned[k] = {
        ...prevItem,
        state: 'retired',
        orphanedAt: nowIso,
        orphanedFromRevision: prevItem.revision || null,
        retirementAction: explicitRet?.action || defaultEphemeralAction,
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

  for (const [k, ret] of Object.entries(declaredRetirements)) {
    if (Object.hasOwn(nextActive, k)) continue;
    if (nextOrphaned[k]) {
      nextOrphaned[k] = { ...nextOrphaned[k], retirementAction: ret.action };
    } else if (!nextCompletedRetirements[k]) {
      const legacyClass = ret.kind === 'stateDir' && ret.action === 'drain-and-delete' ? 'cache' : 'durable';
      const legacyScope = ret.scope || defaultScopeForStateDirClass(legacyClass);
      nextOrphaned[k] = {
        key: k, suiteId: ret.suiteId, kind: ret.kind, id: ret.id,
        retentionClass: legacyClass, suiteDir: ret.suiteDir, revision: ret.revision,
        orphanedAt: nowIso, orphanedFromRevision: null,
        state: 'orphaned', retirementAction: ret.action,
        spec: ret.target ? { id: ret.id, path: ret.target, class: legacyClass, scope: legacyScope } : { id: ret.id },
      };
      orphaned.push(k);
    }
  }

  // Cross-suite refcounting for Class C systemDeps + pendingMaintenance (preserving nested N+1 fields).
  const prevMaintById = new Map();
  for (const m of prev.pendingMaintenance || []) {
    if (m && typeof m.id === 'string') prevMaintById.set(m.id, m);
  }
  const nextRefcounts = {};
  const allDepIds = new Set([...Object.keys(prev.systemDepRefcounts || {}), ...systemDepOwners.keys()]);
  const pendingMaintenance = [];

  for (const depId of [...allDepIds].sort()) {
    const prevRef = isPlainObj(prev.systemDepRefcounts?.[depId]) ? prev.systemDepRefcounts[depId] : {};
    const owners = systemDepOwners.has(depId) ? [...systemDepOwners.get(depId)].sort() : [];
    const count = owners.length;
    if (count > 0) {
      const nextEntry = { ...prevRef, owners, count, updatedAt: nowIso };
      delete nextEntry.zeroedAt;
      nextRefcounts[depId] = nextEntry;
    } else {
      const zeroedAt = prevRef.zeroedAt || nowIso;
      nextRefcounts[depId] = { ...prevRef, owners: [], count: 0, zeroedAt, updatedAt: nowIso };
      const mId = `remove-systemDep:${depId}`;
      pendingMaintenance.push(deepMergePreservingUnknown(prevMaintById.get(mId) || {}, {
        id: mId, kind: 'systemDep', resourceId: depId,
        action: 'queue-maintain-remove', reason: 'refcount-zero', since: zeroedAt,
      }));
    }
  }

  for (const [k, item] of Object.entries(nextOrphaned)) {
    if (item.retirementAction === 'queue-maintain-remove' || item.retirementAction === 'queue-maintain-purge') {
      if (item.kind === 'systemDep' && ((nextRefcounts[item.id]?.count || 0) > 0 || pendingMaintenance.some(m => m.resourceId === item.id))) {
        continue;
      }
      const mId = `${item.retirementAction}:${k}`;
      pendingMaintenance.push(deepMergePreservingUnknown(prevMaintById.get(mId) || {}, {
        id: mId, suiteId: item.suiteId, kind: item.kind, resourceId: item.id,
        action: item.retirementAction, reason: item.kind === 'container' ? 'container-retired' : 'declared-retirement',
        since: item.orphanedAt || nowIso,
      }));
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

  const marketplaceFailures = Object.entries(marketplaceErrors);
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    activeCount: Object.keys(nextActive).length,
    orphanedCount: Object.keys(nextOrphaned).length,
    ...(unreadableSuites.size ? { unreadableSuites: [...unreadableSuites].sort() } : {}),
    ...(marketplaceFailures.length ? {
      event: 'ledger-error',
      reason: `Marketplace reconciliation failed: ${marketplaceFailures.map(([id, error]) => `${id}: ${error}`).join('; ')}`,
      marketplaceErrors,
    } : {}),
    added, updated, restored, retired, orphaned,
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

function removeObsoleteSuiteBinStubs(suiteDir, commands, activeSuiteCommands, deferred) {
  const binDir = join(suiteDir, 'bin');
  const binSt = lstatSync(binDir, { throwIfNoEntry: false });
  if (!binSt || binSt.isSymbolicLink() || !binSt.isDirectory()) return true;
  let allRemoved = true;
  for (const cmd of commands || []) {
    if (activeSuiteCommands.has(cmd)) continue;
    for (const ext of ['', '.cmd', '.ps1']) {
      const stubPath = join(binDir, `${cmd}${ext}`);
      const st = lstatSync(stubPath, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) { allRemoved = false; continue; }
      try { rmSync(stubPath, { force: true }); }
      catch (err) {
        allRemoved = false;
        if (deferred) deferred.push({ path: stubPath, reason: err.code || err.message });
      }
    }
  }
  return allRemoved;
}

/**
 * Two-phase mark-and-sweep GC for orphaned Desired-State Ledger resources:
 * - Derives protected paths from ALL active entries, ALL retained/live slot manifests, and ALL
 *   preserved/queued/rollback-protected orphan entries so no sweep ever deletes or archives a
 *   path needed by an active, live, retained-rollback, or preserved resource.
 * - Honors `retirementAction` on Class B (`cache`/`runtime`) AND Class C (`durable`) paths:
 *   only `sweep-after-keepSlots`/`drain-and-delete` on Class B auto-deletes; `archive` archives
 *   safely into `<suiteDir>/state/archive/`; `preserve`/`queue-maintain-*` never auto-deletes.
 * - Cleans up removed per-app `<suiteDir>/bin` stubs before reaping Class A `command` orphans.
 */
export function sweepOrphanedLedgerResources(root, {
  protectedRevisionsBySuite = new Map(),
  protectedSlotDirsBySuite = new Map(),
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

  const suiteHasLivePeer = suiteId => {
    for (const k of liveSuiteKeys) {
      if (k.startsWith(`${suiteId}/`)) return true;
    }
    return false;
  };

  // 1. Collect active stateDir paths AND active per-suite commands.
  const activeStateDirPaths = [];
  const activeCommandsBySuite = new Map();
  for (const act of Object.values(ledger.active || {})) {
    if (act?.kind === 'stateDir' && act.suiteDir && act.spec?.path) {
      try { activeStateDirPaths.push(resolveStateDirPath(act.suiteDir, act.spec)); } catch {}
    }
    if (act?.kind === 'command' && Array.isArray(act.spec?.commands)) {
      if (!activeCommandsBySuite.has(act.suiteId)) activeCommandsBySuite.set(act.suiteId, new Set());
      for (const c of act.spec.commands) activeCommandsBySuite.get(act.suiteId).add(c);
    }
  }

  // 2. Collect stateDir paths declared by EVERY retained/live slot manifest on disk!
  const retainedSlotStateDirPaths = [];
  for (const [, slotDirs] of protectedSlotDirsBySuite.entries()) {
    for (const info of slotDirs || []) {
      const slotDir = typeof info === 'string' ? info : info.slotDir;
      const suiteDir = typeof info === 'string' ? dirname(dirname(slotDir)) : info.suiteDir;
      const sj = join(slotDir, 'suite.json');
      if (!existsSync(sj)) continue;
      try {
        const raw = JSON.parse(readFileSync(sj, 'utf8'));
        const { resources } = decodeSuiteResourcesAndRetirements(raw);
        for (const sd of resources.stateDirs || []) {
          retainedSlotStateDirPaths.push(resolveStateDirPath(suiteDir, sd));
        }
      } catch { /* Ignore unreadable slot manifest. */ }
    }
  }

  const isOrphanRollbackProtected = item => {
    const protectedSet = protectedRevisionsBySuite.get(item.suiteId);
    const rev = item.orphanedFromRevision;
    if (rev) {
      return Boolean(protectedSet && (protectedSet.has(rev) || protectedSet.has(rev.slice(0, 16))));
    }
    // Legacy pre-ledger retirement (orphanedFromRevision === null): defer while any live peer exists in the suite.
    return suiteHasLivePeer(item.suiteId);
  };

  // 3. Collect protected paths from OTHER orphans that are preserved, queued for maintenance, or rollback-protected!
  const protectedOrphanPathsByKey = new Map();
  for (const [k, item] of Object.entries(ledger.orphaned)) {
    if (item?.kind !== 'stateDir' || !item.suiteDir || !item.spec?.path) continue;
    const preservedOrQueued = item.retirementAction === 'preserve'
      || item.retirementAction === 'queue-maintain-purge'
      || item.retirementAction === 'queue-maintain-remove';
    if (preservedOrQueued || isOrphanRollbackProtected(item)) {
      try { protectedOrphanPathsByKey.set(k, resolveStateDirPath(item.suiteDir, item.spec)); } catch {}
    }
  }

  const overlapsActive = p => activeStateDirPaths.some(a => pathsOverlap(p, a));
  const overlapsProtected = (selfKey, p) => {
    if (retainedSlotStateDirPaths.some(r => pathsOverlap(p, r))) return true;
    for (const [ok, op] of protectedOrphanPathsByKey.entries()) {
      if (ok !== selfKey && pathsOverlap(p, op)) return true;
    }
    return false;
  };

  for (const [k, item] of Object.entries(ledger.orphaned)) {
    // 1. Class A ephemeral entries: perform kind-specific cleanup before reaping ownership!
    if (item.retentionClass === 'ephemeral') {
      if (item.kind === 'container' && item.retirementAction === 'queue-maintain-remove') {
        // Container Manager owns container removal; keep ownership record until reconciled/cleared!
        continue;
      }
      const appLiveKey = `${item.suiteId}/${item.id}`;
      if (liveSuiteKeys.has(appLiveKey)) continue;
      // Prune removed per-app stubs under `<suiteDir>/bin` when an enrolled suite drops a command;
      // withdrawn suites retain their fail-closed stubs under `<suiteDir>/bin` while shared peer bin is pruned.
      const suiteStillEnrolled = Object.values(ledger.active || {}).some(a => a.suiteId === item.suiteId);
      if (item.kind === 'command' && suiteStillEnrolled && item.suiteDir && Array.isArray(item.spec?.commands) && item.spec.commands.length) {
        const cleaned = removeObsoleteSuiteBinStubs(
          item.suiteDir, item.spec.commands, activeCommandsBySuite.get(item.suiteId) || new Set(), deferred,
        );
        if (!cleaned) continue;
      }
      delete nextOrphaned[k];
      reapedEphemeral.push(k);
      changed = true;
      continue;
    }

    if (item.kind !== 'stateDir') continue;
    const action = item.retirementAction || (item.retentionClass === 'durable' ? 'preserve' : 'sweep-after-keepSlots');

    // Never auto-delete or archive preserved or operator-queued items!
    if (action === 'preserve' || action === 'queue-maintain-purge' || action === 'queue-maintain-remove') {
      continue;
    }
    if (isOrphanRollbackProtected(item)) continue;

    // 2. Archive branch (honored for BOTH Class B and Class C when action === 'archive')!
    if (action === 'archive') {
      if (item.suiteDir && item.spec?.path) {
        let targetPath;
        let anchorDir;
        try {
          anchorDir = resolveStateDirBase(item.suiteDir, item.spec);
          targetPath = resolveStateDirPath(item.suiteDir, item.spec);
        } catch { continue; }
        if (overlapsActive(targetPath)) {
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'reassigned-to-active-path', completedAt: nowIso, path: targetPath };
          reapedEphemeral.push(k);
          changed = true;
          continue;
        }
        if (overlapsProtected(k, targetPath)) continue;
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
        const archiveBase = resolveContainedPath(join(item.suiteDir, 'state'), 'archive');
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
      continue;
    }

    // 3. Automatic sweep branch: STRICTLY Class B (`cache` / `runtime`) with sweep/delete action, never user-home!
    if ((item.retentionClass === 'cache' || item.retentionClass === 'runtime')
      && (action === 'sweep-after-keepSlots' || action === 'drain-and-delete')) {
      if (item.spec?.scope === 'user-home') continue;
      if (item.suiteDir && item.spec?.path) {
        let targetPath;
        let anchorDir;
        try {
          anchorDir = resolveStateDirBase(item.suiteDir, item.spec);
          targetPath = resolveStateDirPath(item.suiteDir, item.spec);
        } catch { continue; }
        if (overlapsActive(targetPath)) {
          delete nextOrphaned[k];
          nextCompleted[k] = { action: 'reassigned-to-active-path', completedAt: nowIso, path: targetPath };
          reapedEphemeral.push(k);
          changed = true;
          continue;
        }
        if (overlapsProtected(k, targetPath)) continue;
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


