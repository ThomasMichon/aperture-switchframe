import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { pruneGitStore } from './git.mjs';
import {
  FILE_LIMIT, MANIFEST_LIMIT, activeSuitePolicies, assertSafeRelPath, buildMinimalEnv,
  currentPlatform, decodeSuiteManifest, digest, ensureDir, followSlot, isProcessAlive,
  loadoutDir, loadoutPointerPath, publishNewFolder, readEffectiveLoadout,
  readInstalledSuiteSlot, readJson, readRegular, reconcileDesiredStateLedger,
  resolveCachePaths, resolveContainedPath, resolveSuiteDir, setBelowNormalPriority,
  sharedBinDir, sweepOrphanedLedgerResources, unlinkMarketplaceLink, writeJson,
} from './store.mjs';

const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

// Pure-JS safe .tgz extractor (USTAR/PAX): zero subprocesses, zero postinstall scripts,
// strict path-containment checks against traversal and symlink escape.
export function extractTgzSafe(tgzBytesOrPath, destDir, { stripPrefix = 'package/' } = {}) {
  const gz = Buffer.isBuffer(tgzBytesOrPath) ? tgzBytesOrPath : readFileSync(tgzBytesOrPath);
  const tar = gunzipSync(gz);
  ensureDir(destDir);
  let offset = 0;
  let paxPath = null;
  let extractedFiles = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(b => b === 0)) break;

    const readStr = (start, len) => {
      const slice = header.subarray(start, start + len);
      const zero = slice.indexOf(0);
      return slice.subarray(0, zero === -1 ? len : zero).toString('utf8');
    };
    const nameField = readStr(0, 100);
    const sizeOct = readStr(124, 12).trim();
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = readStr(345, 155);
    const size = sizeOct ? parseInt(sizeOct, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`Invalid tar entry size for ${nameField}`);
    }
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      // PAX extended header: extract "path=" if present.
      const text = content.toString('utf8');
      for (const line of text.split('\n')) {
        const m = /^\d+ path=(.+)$/u.exec(line);
        if (m) paxPath = m[1];
      }
      continue;
    }
    if (typeFlag === 'g') continue;

    let entryPath = paxPath ?? (prefix ? `${prefix}/${nameField}` : nameField);
    paxPath = null;
    entryPath = entryPath.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (stripPrefix && entryPath.startsWith(stripPrefix)) {
      entryPath = entryPath.slice(stripPrefix.length);
    }
    entryPath = entryPath.replace(/\/+$/u, '');
    if (!entryPath) continue;

    if (typeFlag === '5') {
      ensureDir(resolveContainedPath(destDir, entryPath));
      continue;
    }
    if (typeFlag === '2' || typeFlag === '1') {
      throw new Error(`Symlinks/hardlinks are not permitted in prebuilt package archive: ${entryPath}`);
    }
    if (typeFlag === '0' || typeFlag === '\0') {
      const target = resolveContainedPath(destDir, entryPath);
      ensureDir(dirname(target));
      writeFileSync(target, content);
      extractedFiles++;
    }
  }
  return { extractedFiles };
}

function downloadAndVerifyBlob(urlText, expectedSha, destBlobPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(urlText);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1')) {
      rejectPromise(new Error(`Refusing non-HTTPS remote artifact URL: ${urlText}`));
      return;
    }
    const getter = parsed.protocol === 'https:' ? httpsGet : httpGet;
    const tmp = `${destBlobPath}.dl-${process.pid}-${Date.now()}`;
    const req = getter(parsed, { timeout: 60_000 }, res => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        downloadAndVerifyBlob(new URL(res.headers.location, parsed).href, expectedSha, destBlobPath)
          .then(resolvePromise, rejectPromise);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        rejectPromise(new Error(`Artifact download failed (${res.statusCode}): ${urlText}`));
        return;
      }
      const hash = createHash('sha256');
      let bytes = 0;
      const out = createWriteStream(tmp, { flags: 'wx' });
      const fail = err => {
        out.destroy();
        rmSync(tmp, { force: true });
        rejectPromise(err);
      };
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_ARTIFACT_BYTES) {
          res.destroy();
          fail(new Error(`Artifact exceeds max allowed size: ${urlText}`));
          return;
        }
        hash.update(chunk);
      });
      res.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => {
        const actual = hash.digest('hex');
        if (actual !== expectedSha) {
          rmSync(tmp, { force: true });
          rejectPromise(new Error(`Downloaded artifact SHA-256 mismatch for ${urlText}: expected ${expectedSha}, got ${actual}`));
          return;
        }
        try {
          if (!existsSync(destBlobPath)) renameSync(tmp, destBlobPath);
          else rmSync(tmp, { force: true });
          resolvePromise({ bytes, source: urlText });
        } catch (err) {
          rmSync(tmp, { force: true });
          rejectPromise(err);
        }
      });
      res.pipe(out);
    });
    req.on('error', err => { rmSync(tmp, { force: true }); rejectPromise(err); });
    req.on('timeout', () => { req.destroy(new Error(`Artifact download timeout: ${urlText}`)); });
  });
}

function verifyFileSha256(filePath, expectedSha) {
  const bytes = readFileSync(filePath);
  return { ok: digest(bytes) === expectedSha, bytes };
}

function commitBlobBytes(blobsDir, expectedSha, bytes) {
  ensureDir(blobsDir);
  const actual = digest(bytes);
  if (actual !== expectedSha) {
    throw new Error(`Artifact SHA-256 mismatch: expected ${expectedSha}, got ${actual}`);
  }
  const dest = join(blobsDir, expectedSha);
  if (existsSync(dest)) return dest;
  const tmp = join(blobsDir, `.tmp-${expectedSha.slice(0, 12)}-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' });
    if (!existsSync(dest)) renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  return dest;
}

function parseGhReleaseSource(src) {
  // Format: gh-release:<owner>/<repo>@<tag>/<assetName>
  const m = /^gh-release:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@([A-Za-z0-9._+-]+)\/([^/\\]+)$/u.exec(src);
  if (!m) throw new Error(`Invalid gh-release source syntax: ${src}`);
  return { owner: m[1], repo: m[2], fullRepo: `${m[1]}/${m[2]}`, tag: m[3], asset: m[4] };
}

function downloadGhReleaseAsset(spec, expectedSha, blobsDir) {
  const ghExe = findHostExecutable('gh');
  if (!ghExe) throw new Error(`gh CLI not found for gh-release download (${spec.fullRepo}@${spec.tag}/${spec.asset})`);
  const tmpDir = mkdtempSync(join(blobsDir, '.gh-rel-'));
  try {
    const baseEnv = buildMinimalEnv({ extraPath: [dirname(ghExe)] });
    const dlArgs = ['release', 'download', spec.tag, '--repo', spec.fullRepo, '--pattern', spec.asset, '--dir', tmpDir, '--clobber'];
    let r = spawnSync(ghExe, dlArgs, { env: baseEnv, windowsHide: true, shell: false, encoding: 'utf8', timeout: 120_000 });
    if (r.error || r.status !== 0) {
      // Retry with owner-scoped gh auth token without ever switching the machine's global active gh account.
      const tok = spawnSync(ghExe, ['auth', 'token', '--hostname', 'github.com', '--user', spec.owner], {
        env: baseEnv, windowsHide: true, shell: false, encoding: 'utf8', timeout: 10_000,
      });
      const tokenVal = (!tok.error && tok.status === 0) ? tok.stdout.trim() : '';
      if (tokenVal) {
        r = spawnSync(ghExe, dlArgs, {
          env: buildMinimalEnv({ extraPath: [dirname(ghExe)], extraEnv: { GH_TOKEN: tokenVal } }),
          windowsHide: true, shell: false, encoding: 'utf8', timeout: 120_000,
        });
      }
    }
    if (r.error || r.status !== 0) {
      throw new Error(`gh release download failed (${r.error?.code ?? r.status}): ${(r.stderr || r.error?.message || '').trim()}`);
    }
    const downloaded = join(tmpDir, spec.asset);
    if (!existsSync(downloaded)) throw new Error(`gh release download did not produce expected asset: ${spec.asset}`);
    const bytes = readFileSync(downloaded);
    const blobPath = commitBlobBytes(blobsDir, expectedSha, bytes);
    return { blobPath, bytes: bytes.length };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}

async function acquireArtifactBlob(pkg, cachePaths, loadFootprintBytes) {
  const { blobsDir, readOnlyDirs, simulatedReleasesDir } = cachePaths;
  ensureDir(blobsDir);
  const blobPath = join(blobsDir, pkg.sha256);

  // 1. Local content-addressed blob cache
  if (existsSync(blobPath)) {
    return { blobPath, hit: 'blob-cache', bytesDownloaded: 0 };
  }

  // 2. Operator-configured read-only local/shared cacheDirs (verified by SHA-256)
  for (const dir of readOnlyDirs) {
    for (const candidate of [join(dir, pkg.sha256), join(dir, pkg.filename)]) {
      if (existsSync(candidate) && lstatSync(candidate).isFile()) {
        const { ok, bytes } = verifyFileSha256(candidate, pkg.sha256);
        if (ok) {
          commitBlobBytes(blobsDir, pkg.sha256, bytes);
          return { blobPath, hit: 'local-cache-dir', bytesDownloaded: 0 };
        }
      }
    }
  }

  // 3. Declared sources in order (footprint:..., gh-release:... [simulated dir first, then gh CLI], https:// / loopback http://)
  const errors = [];
  for (const src of pkg.sources) {
    if (typeof src !== 'string') continue;
    try {
      if (src.startsWith('footprint:')) {
        const rel = assertSafeRelPath(src.slice('footprint:'.length));
        const bytes = loadFootprintBytes(rel);
        commitBlobBytes(blobsDir, pkg.sha256, bytes);
        return { blobPath, hit: 'footprint', bytesDownloaded: 0 };
      }
      if (src.startsWith('gh-release:')) {
        const spec = parseGhReleaseSource(src);
        if (simulatedReleasesDir) {
          const simCandidates = [
            join(simulatedReleasesDir, spec.owner, spec.repo, spec.tag, spec.asset),
            join(simulatedReleasesDir, spec.tag, spec.asset),
          ];
          for (const simPath of simCandidates) {
            if (existsSync(simPath) && lstatSync(simPath).isFile()) {
              const { ok, bytes } = verifyFileSha256(simPath, pkg.sha256);
              if (!ok) throw new Error(`Simulated release asset SHA-256 mismatch: ${simPath}`);
              commitBlobBytes(blobsDir, pkg.sha256, bytes);
              return { blobPath, hit: 'simulated-release', bytesDownloaded: 0 };
            }
          }
        }
        const dl = downloadGhReleaseAsset(spec, pkg.sha256, blobsDir);
        return { blobPath: dl.blobPath, hit: 'gh-release', bytesDownloaded: dl.bytes };
      }
      if (/^https?:\/\//iu.test(src)) {
        const dl = await downloadAndVerifyBlob(src, pkg.sha256, blobPath);
        return { blobPath, hit: 'remote', bytesDownloaded: dl.bytes };
      }
    } catch (err) {
      errors.push(`${src}: ${err.message}`);
    }
  }
  throw new Error(`Unable to acquire artifact ${pkg.name} (${pkg.filename}, ${pkg.sha256.slice(0, 12)}): ${errors.join('; ') || 'no valid sources'}`);
}

function findOnPath(exeNames) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    const d = dir.trim().replace(/^"|"$/gu, '');
    if (!d) continue;
    for (const name of exeNames) {
      const full = join(d, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function findHostExecutable(kind) {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || process.env.HOME || '';
  const pf = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  if (kind === 'node') return process.execPath;
  if (kind === 'git') {
    const candidates = process.platform === 'win32' ? [
      join(pf, 'Git', 'cmd', 'git.exe'),
      join(pf86, 'Git', 'cmd', 'git.exe'),
      join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'),
    ] : ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
    for (const c of candidates) { if (c && existsSync(c)) return c; }
    return findOnPath(process.platform === 'win32' ? ['git.exe'] : ['git']);
  }
  if (kind === 'gh') {
    const candidates = process.platform === 'win32' ? [
      join(pf, 'GitHub CLI', 'gh.exe'),
      join(pf86, 'GitHub CLI', 'gh.exe'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'gh.exe'),
    ] : ['/usr/local/bin/gh', '/usr/bin/gh'];
    for (const c of candidates) { if (c && existsSync(c)) return c; }
    return findOnPath(process.platform === 'win32' ? ['gh.exe'] : ['gh']);
  }
  if (kind === 'uv') {
    const candidates = process.platform === 'win32' ? [
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'uv.exe'),
      join(userProfile, '.local', 'bin', 'uv.exe'),
      join(userProfile, '.cargo', 'bin', 'uv.exe'),
    ] : ['/usr/local/bin/uv', '/usr/bin/uv', join(userProfile, '.local', 'bin', 'uv')];
    for (const c of candidates) { if (c && existsSync(c)) return c; }
    return findOnPath(process.platform === 'win32' ? ['uv.exe'] : ['uv']);
  }
  if (kind === 'python') {
    const candidates = process.platform === 'win32' ? [
      join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
      join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
      join(pf, 'Python311', 'python.exe'),
      join(pf, 'Python312', 'python.exe'),
    ] : ['/usr/bin/python3', '/usr/local/bin/python3'];
    for (const c of candidates) { if (c && existsSync(c)) return c; }
    if (process.platform === 'win32' && process.env.APPDATA) {
      const uvPyRoot = join(process.env.APPDATA, 'uv', 'python');
      if (existsSync(uvPyRoot)) {
        for (const entry of readdirSync(uvPyRoot)) {
          const p = join(uvPyRoot, entry, 'python.exe');
          if (existsSync(p)) return p;
        }
      }
    }
    return findOnPath(process.platform === 'win32' ? ['python.exe'] : ['python3', 'python']);
  }
  return null;
}

export async function provisionSuiteEnvironments(root, cfg, decodedSuite, loadFootprintBytes, platform = currentPlatform()) {
  const t0 = performance.now();
  const cachePaths = resolveCachePaths(root, cfg);
  ensureDir(cachePaths.blobsDir);
  ensureDir(cachePaths.envsDir);

  const envDirs = {};
  const blobShas = new Set();
  const stats = { envHits: 0, envBuilds: 0, blobHits: 0, blobMisses: 0, bytesDownloaded: 0, durationMs: 0 };

  for (const [envName, envSpec] of Object.entries(decodedSuite.environments || {})) {
    const envDir = join(cachePaths.envsDir, envSpec.shortHash);
    const readyPath = join(envDir, '.ready.json');
    if (existsSync(readyPath)) {
      try {
        const ready = readJson(readyPath, 32768);
        if (ready && ready.envHash === envSpec.envHash) {
          envDirs[envName] = envDir;
          stats.envHits++;
          for (const sha of (ready.blobShas || [])) blobShas.add(sha);
          continue;
        }
      } catch { /* Rebuild if marker is unreadable. */ }
    }

    // Acquire locked blobs with bounded concurrency (max 3 workers).
    const acquired = [];
    const queue = [...envSpec.packages];
    const workerCount = Math.min(3, Math.max(1, queue.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const pkg = queue.shift();
        const res = await acquireArtifactBlob(pkg, cachePaths, loadFootprintBytes);
        if (res.hit === 'blob-cache' || res.hit === 'local-cache-dir') stats.blobHits++;
        else stats.blobMisses++;
        stats.bytesDownloaded += res.bytesDownloaded;
        blobShas.add(pkg.sha256);
        acquired.push({ pkg, blobPath: res.blobPath });
      }
    }));

    const pending = mkdtempSync(join(cachePaths.envsDir, '.tmp-env-'));
    try {
      setBelowNormalPriority();
      if (envSpec.kind !== 'archive') {
        throw new Error(`Unsupported host environment kind "${envSpec.kind}" (only locked "archive" footprints are provisioned on host)`);
      }
      const out = ensureDir(join(pending, 'archive'));
      for (const { blobPath } of acquired) extractTgzSafe(blobPath, out, { stripPrefix: '' });
      const details = { archiveDir: out };
      writeJson(join(pending, '.ready.json'), {
        schemaVersion: 1,
        format: 1,
        envHash: envSpec.envHash,
        shortHash: envSpec.shortHash,
        kind: envSpec.kind,
        platform,
        createdAt: new Date().toISOString(),
        blobShas: acquired.map(a => a.pkg.sha256),
        packages: acquired.map(a => ({ name: a.pkg.name, version: a.pkg.version ?? null, sha256: a.pkg.sha256 })),
        details,
      });
      publishNewFolder(pending, envDir);
      envDirs[envName] = envDir;
      stats.envBuilds++;
    } finally {
      rmSync(pending, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  }

  stats.durationMs = Math.round(performance.now() - t0);
  return { envDirs, blobShas: [...blobShas], stats };
}

export function linkSlotEnvironments(slotDir, decodedSuite, envDirs) {
  // Attach read-only archive environment junctions/symlinks at <slotDir>/.envs/<envName>
  // so zero-dependency host suites can consume locked static assets or pinned runtimes directly.
  const archiveEnvNames = new Set(
    decodedSuite.apps
      .filter(a => a.environment && decodedSuite.environments[a.environment]?.kind === 'archive')
      .map(a => a.environment),
  );
  for (const envName of archiveEnvNames) {
    const envDir = envDirs[envName];
    if (!envDir) continue;
    const archSource = join(envDir, 'archive');
    if (!existsSync(archSource)) continue;
    const slotLink = join(slotDir, '.envs', envName);
    ensureDir(dirname(slotLink));
    if (!existsSync(slotLink)) {
      symlinkSync(archSource, slotLink, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
}

function safeRemovePath(target, deferred) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
    return true;
  } catch (err) {
    deferred.push({ path: target, reason: err.code || err.message });
    return false;
  }
}

function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += dirSizeBytes(full);
      else if (entry.isFile()) total += statSync(full).size;
    }
  } catch { /* Best-effort accounting. */ }
  return total;
}

// Automatic safe garbage collection: purges obsolete manager/suite slots outside the
// recovery window, unreferenced shared environments, and expired/LRU-exceeded blobs,
// while strictly preserving active, last-known-good, and live-attested in-use footprints.
export function runGarbageCollection(root, cfg, { homeDir } = {}) {
  const cachePaths = resolveCachePaths(root, cfg);
  const protectedEnvs = new Set();
  const protectedBlobs = new Set();
  const protectedRevisionsBySuite = new Map();
  const protectedSlotDirsBySuite = new Map();
  const liveSuiteAppKeys = new Set();
  const removed = { managerSlots: [], suiteSlots: [], envs: [], blobs: [], peerFiles: [], orphanTemps: [], orphanSources: [], ledgerStateDirs: [] };
  const archivedLedgerStateDirs = [];
  const reapedLedgerEphemeral = [];
  const compactedSources = [];
  const deferred = [];
  let reclaimedBytes = 0;

  // 1. Prune obsolete Switchframe manager slots (keep active + keepManagerSlots newest).
  const mgrVersionsDir = join(root, 'versions');
  if (existsSync(mgrVersionsDir)) {
    const currentMgr = existsSync(join(root, 'current-manager.json'))
      ? readJson(join(root, 'current-manager.json'), 8192)
      : null;
    const entries = readdirSync(mgrVersionsDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => ({ name: e.name, full: join(mgrVersionsDir, e.name), mtimeMs: statSync(join(mgrVersionsDir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = new Set([currentMgr?.version, currentMgr?.previousVersion].filter(Boolean));
    for (const e of entries.slice(0, Math.max(1, cachePaths.keepManagerSlots))) keep.add(e.name);
    for (const e of entries) {
      if (keep.has(e.name)) continue;
      const bytes = dirSizeBytes(e.full);
      if (safeRemovePath(e.full, deferred)) {
        removed.managerSlots.push(e.name);
        reclaimedBytes += bytes;
      }
    }
  }

  // Read pending sequenced-gate ledger (fail closed on corrupt ledger so staged slots are never swept!).
  const gatesPath = join(root, 'gates.json');
  let gateLedger = null;
  if (existsSync(gatesPath)) {
    gateLedger = readJson(gatesPath, FILE_LIMIT);
    if (!gateLedger || typeof gateLedger !== 'object' || gateLedger.format !== 1) {
      throw new Error(`Refusing GC: invalid gates.json ledger at ${gatesPath}`);
    }
  }

  // Read committed loadout & applied membership (fail closed if loadout current.json is corrupt).
  let effectiveLoadout = null;
  if (existsSync(loadoutPointerPath(root))) {
    effectiveLoadout = readEffectiveLoadout(root);
  }
  const appliedLoadoutFile = join(loadoutDir(root), 'applied.json');
  const appliedLoadout = existsSync(appliedLoadoutFile) ? readJson(appliedLoadoutFile, FILE_LIMIT) : null;
  const activePolicies = activeSuitePolicies(cfg, effectiveLoadout?.snapshot || appliedLoadout);

  // Seed slot protection from BOTH the committed effectiveLoadout snapshot AND live CLI/job pins
  // BEFORE collecting suite slots so committed selections and running commands/jobs never lose code or envs!
  const rootKey = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const pinnedSnapshots = new Set();
  const pinnedSlotsByRoot = new Map();
  const recordProtectedSuiteSelections = snapObj => {
    for (const sInfo of Object.values(snapObj?.suites || {})) {
      if (!sInfo?.installRoot) continue;
      const rk = rootKey(sInfo.installRoot);
      if (!pinnedSlotsByRoot.has(rk)) pinnedSlotsByRoot.set(rk, new Set());
      if (sInfo.slotId) pinnedSlotsByRoot.get(rk).add(sInfo.slotId);
      if (sInfo.revision) {
        pinnedSlotsByRoot.get(rk).add(sInfo.revision);
        pinnedSlotsByRoot.get(rk).add(sInfo.revision.slice(0, 16));
      }
    }
  };
  if (effectiveLoadout?.snapshot) {
    recordProtectedSuiteSelections(effectiveLoadout.snapshot);
  }
  const loPinsDir = join(loadoutDir(root), 'pins');
  if (existsSync(loPinsDir)) {
    for (const entry of readdirSync(loPinsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const full = join(loPinsDir, entry.name);
      try {
        const pin = readJson(full, 4096);
        if (pin && Number.isSafeInteger(pin.pid) && isProcessAlive(pin.pid)) {
          if (typeof pin.snapshotHash === 'string' && pin.snapshotHash) {
            pinnedSnapshots.add(pin.snapshotHash);
            const snapPath = join(loadoutDir(root), 'v', pin.snapshotHash, 'effective-loadout.json');
            if (existsSync(snapPath)) {
              recordProtectedSuiteSelections(readJson(snapPath, FILE_LIMIT));
            }
          }
          if (pin.suiteDir && (pin.slotId || pin.revision)) {
            const rk = rootKey(pin.suiteDir);
            if (!pinnedSlotsByRoot.has(rk)) pinnedSlotsByRoot.set(rk, new Set());
            if (pin.slotId) pinnedSlotsByRoot.get(rk).add(pin.slotId);
            if (pin.revision) {
              pinnedSlotsByRoot.get(rk).add(pin.revision);
              pinnedSlotsByRoot.get(rk).add(pin.revision.slice(0, 16));
            }
          }
        } else {
          safeRemovePath(full, deferred);
        }
      } catch {
        safeRemovePath(full, deferred);
      }
    }
  }

  // Include active suites, staged loadout additions, withdrawn allowedSuites, AND durably recorded
  // retiredSuites — deduplicated by physical installRoot (not suite ID!) so re-enrolling a suite at
  // a different root never hides a retired root's live draining peers from GC!
  const gcSuiteEntries = [];
  const seenGcRoots = new Set();
  const addGcEntry = (id, policy, meta) => {
    const suiteDir = resolveSuiteDir(root, id, policy);
    const rk = rootKey(suiteDir);
    if (seenGcRoots.has(rk)) return;
    seenGcRoots.add(rk);
    gcSuiteEntries.push({ id, policy, suiteDir, ...meta });
  };
  for (const [sid, pol] of Object.entries(activePolicies)) {
    addGcEntry(sid, pol, { active: true, pendingAdd: false, retiredKey: null });
  }
  for (const [sid, pol] of Object.entries(cfg.loadout?.allowedSuites || {})) {
    const isPendingAdd = Boolean(gateLedger?.pendingLoadout?.stagedAdditions?.[sid]);
    const suiteDir = resolveSuiteDir(root, sid, pol);
    if (isPendingAdd || existsSync(suiteDir)) {
      addGcEntry(sid, pol, { active: false, pendingAdd: isPendingAdd, retiredKey: null });
    }
  }
  for (const [rKey, info] of Object.entries(appliedLoadout?.retiredSuites || {})) {
    if (info?.installRoot) {
      addGcEntry(rKey.split('@')[0], { installRoot: info.installRoot }, { active: false, pendingAdd: false, retiredKey: rKey });
    }
  }

  // 2. Per-suite slot retention & live peer attestation scan.
  const retiredRootsWithLivePeers = new Set();
  for (const entryMeta of gcSuiteEntries) {
    const { id, suiteDir } = entryMeta;
    if (!existsSync(suiteDir)) continue;
    const keepSlotNames = new Set();
    const ptrPath = join(suiteDir, 'current.json');
    let activePtrGen = null;
    if (entryMeta.active && existsSync(ptrPath)) {
      try {
        const ptr = readJson(ptrPath, 16384);
        if (Number.isSafeInteger(ptr.generation)) activePtrGen = ptr.generation;
        if (ptr.slotId) keepSlotNames.add(ptr.slotId);
        if (ptr.previousSlotId) keepSlotNames.add(ptr.previousSlotId);
        if (ptr.previousRevision) {
          keepSlotNames.add(ptr.previousRevision);
          keepSlotNames.add(ptr.previousRevision.slice(0, 16));
        }
        if (ptr.revision) {
          keepSlotNames.add(ptr.revision);
          keepSlotNames.add(ptr.revision.slice(0, 16));
        }
        if (ptr.lastKnownGood) keepSlotNames.add(ptr.lastKnownGood);
      } catch { /* Keep scanning. */ }
    }
    // Pin any staged release awaiting a sequenced gate (suite gate or pending loadout addition).
    const pendingGate = gateLedger?.pending?.[id];
    if (pendingGate && typeof pendingGate === 'object') {
      if (pendingGate.slotId) keepSlotNames.add(pendingGate.slotId);
      if (pendingGate.revision) {
        keepSlotNames.add(pendingGate.revision);
        keepSlotNames.add(pendingGate.revision.slice(0, 16));
      }
      if (pendingGate.releasing?.slotId) keepSlotNames.add(pendingGate.releasing.slotId);
      if (pendingGate.releasing?.revision) {
        keepSlotNames.add(pendingGate.releasing.revision);
        keepSlotNames.add(pendingGate.releasing.revision.slice(0, 16));
      }
    }
    const stagedAdd = gateLedger?.pendingLoadout?.stagedAdditions?.[id];
    if (stagedAdd && typeof stagedAdd === 'object') {
      if (stagedAdd.slotId) keepSlotNames.add(stagedAdd.slotId);
      if (stagedAdd.revision) {
        keepSlotNames.add(stagedAdd.revision);
        keepSlotNames.add(stagedAdd.revision.slice(0, 16));
      }
    }
    const cliPinned = pinnedSlotsByRoot.get(rootKey(suiteDir));
    if (cliPinned) {
      for (const name of cliPinned) keepSlotNames.add(name);
    }
    // Protect any slot attested by a live peer heartbeat, and prune obsolete dead retired peer files.
    let hasUnidentifiedLivePeer = false;
    const peersDir = join(suiteDir, 'runtime', 'peers');
    if (existsSync(peersDir)) {
      const deadPeersByApp = new Map();
      for (const file of readdirSync(peersDir)) {
        if (!file.endsWith('.json')) continue;
        const fullPeer = join(peersDir, file);
        try {
          const peer = readJson(fullPeer, 16384);
          if (peer && isProcessAlive(peer.pid)) {
            if (peer.appId) liveSuiteAppKeys.add(`${id}/${peer.appId}`);
            if (entryMeta.retiredKey) retiredRootsWithLivePeers.add(entryMeta.retiredKey);
            let identified = false;
            if (peer.slotId) { keepSlotNames.add(peer.slotId); identified = true; }
            if (peer.revision) {
              keepSlotNames.add(peer.revision);
              keepSlotNames.add(peer.revision.slice(0, 16));
              identified = true;
            }
            // On an active suite, a live peer matching the active pointer's generation is already
            // protected via ptr.slotId; only unidentified retired or non-current draining peers retain all slots!
            if (!identified && (!entryMeta.active || !Number.isSafeInteger(peer.generation) || peer.generation !== activePtrGen)) {
              hasUnidentifiedLivePeer = true;
            }
          } else if (peer) {
            const appKey = peer.appId || 'unknown';
            if (!deadPeersByApp.has(appKey)) deadPeersByApp.set(appKey, []);
            deadPeersByApp.get(appKey).push({ file, full: fullPeer, gen: Number(peer.generation || 0), size: statSync(fullPeer).size });
          }
        } catch { /* Ignore unreadable peer file. */ }
      }
      // Keep the newest 2 retired/dead peer records per app for diagnostics; prune older ones.
      for (const list of deadPeersByApp.values()) {
        list.sort((a, b) => b.gen - a.gen);
        for (const stale of list.slice(2)) {
          if (safeRemovePath(stale.full, deferred)) {
            removed.peerFiles.push(`${id}/${stale.file}`);
            reclaimedBytes += stale.size;
          }
        }
      }
    }
    const legacyHb = join(suiteDir, 'runtime', 'heartbeat.json');
    if (existsSync(legacyHb)) {
      try {
        const hb = readJson(legacyHb, 16384);
        if (hb && isProcessAlive(hb.pid) && hb.servingRevision) {
          keepSlotNames.add(hb.servingRevision);
          keepSlotNames.add(hb.servingRevision.slice(0, 16));
        }
      } catch { /* Ignore. */ }
    }

    for (const container of ['v', 'versions']) {
      const vDir = join(suiteDir, container);
      if (!existsSync(vDir)) continue;
      const slots = readdirSync(vDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => ({ name: e.name, full: join(vDir, e.name), mtimeMs: statSync(join(vDir, e.name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      // Only apply recent-slot retention to active or staged-addition roots; withdrawn/retired roots
      // keep only live peer/CLI-pinned/pending-release slots so they reclaim cleanly once drained!
      if (entryMeta.active || entryMeta.pendingAdd) {
        for (const s of slots.slice(0, Math.max(1, cachePaths.keepSlots))) keepSlotNames.add(s.name);
      }
      if (hasUnidentifiedLivePeer) {
        // A live peer whose heartbeat only records PID/generation protects all retained footprints until exit.
        for (const s of slots) keepSlotNames.add(s.name);
      }
      for (const s of slots) {
        if (keepSlotNames.has(s.name)) {
          if (!protectedRevisionsBySuite.has(id)) protectedRevisionsBySuite.set(id, new Set());
          protectedRevisionsBySuite.get(id).add(s.name);
          if (!protectedSlotDirsBySuite.has(id)) protectedSlotDirsBySuite.set(id, []);
          protectedSlotDirsBySuite.get(id).push({ slotDir: s.full, suiteDir });
          // Record referenced shared environments and blobs from this protected slot.
          const metaPath = join(s.full, 'metadata.json');
          if (existsSync(metaPath)) {
            try {
              const meta = readJson(metaPath, 32768);
              for (const dir of Object.values(meta.envDirs || {})) {
                protectedEnvs.add(resolve(dir).toLowerCase());
              }
              for (const sha of (meta.blobShas || [])) protectedBlobs.add(sha);
            } catch { /* Ignore. */ }
          }
          continue;
        }
        const bytes = dirSizeBytes(s.full);
        if (safeRemovePath(s.full, deferred)) {
          removed.suiteSlots.push(`${id}/${container}/${s.name}`);
          reclaimedBytes += bytes;
        }
      }
    }
  }

  // 3. Purge unreferenced shared environments under envsDir.
  if (existsSync(cachePaths.envsDir)) {
    for (const entry of readdirSync(cachePaths.envsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = join(cachePaths.envsDir, entry.name);
      if (protectedEnvs.has(resolve(full).toLowerCase())) {
        const readyPath = join(full, '.ready.json');
        if (existsSync(readyPath)) {
          try {
            const ready = readJson(readyPath, 32768);
            for (const sha of (ready.blobShas || [])) protectedBlobs.add(sha);
          } catch { /* Ignore. */ }
        }
        continue;
      }
      const bytes = dirSizeBytes(full);
      if (safeRemovePath(full, deferred)) {
        removed.envs.push(entry.name);
        reclaimedBytes += bytes;
      }
    }
  }

  // 4. Purge expired and LRU-exceeded unreferenced blobs under blobsDir.
  if (existsSync(cachePaths.blobsDir)) {
    const cutoffMs = Date.now() - cachePaths.maxBlobAgeDays * 86_400_000;
    const allBlobs = [];
    let totalBytes = 0;
    for (const entry of readdirSync(cachePaths.blobsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const full = join(cachePaths.blobsDir, entry.name);
      const st = statSync(full);
      totalBytes += st.size;
      allBlobs.push({ name: entry.name, full, size: st.size, mtimeMs: st.mtimeMs, protected: protectedBlobs.has(entry.name) });
    }
    // Age-based purge of unreferenced blobs first.
    const remaining = [];
    for (const b of allBlobs) {
      if (!b.protected && b.mtimeMs < cutoffMs) {
        if (safeRemovePath(b.full, deferred)) {
          removed.blobs.push(b.name);
          reclaimedBytes += b.size;
          totalBytes -= b.size;
          continue;
        }
      }
      remaining.push(b);
    }
    // LRU eviction of unreferenced blobs if still over maxBlobBytes.
    if (totalBytes > cachePaths.maxBlobBytes) {
      const evictable = remaining.filter(b => !b.protected).sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const b of evictable) {
        if (totalBytes <= cachePaths.maxBlobBytes) break;
        if (safeRemovePath(b.full, deferred)) {
          removed.blobs.push(b.name);
          reclaimedBytes += b.size;
          totalBytes -= b.size;
        }
      }
    }
  }

  // 5. Sweep orphaned Switchframe temp entries left behind by interrupted/crashed operations.
  const orphanTempRe = /^(?:\.pending-|\.tmp-|\.tmp-env-|\.gh-rel-|\.git-init-|\.git-fp-|\.selfcheck-|\.uac-reg-)|\.dl-\d+-\d+$|\.tmp\.\d+$/u;
  const tempCutoffMs = Date.now() - cachePaths.tempMaxAgeMs;
  const marketplaceTempRoots = new Set(gcSuiteEntries.map(({ suiteDir }) => suiteDir));
  const tempScanDirs = new Set([
    root,
    join(root, 'bin'),
    sharedBinDir(root),
    join(root, 'versions'),
    join(root, 'sources'),
    loadoutDir(root),
    join(loadoutDir(root), 'v'),
    join(loadoutDir(root), 'src'),
    join(loadoutDir(root), 'pins'),
    cachePaths.blobsDir,
    cachePaths.envsDir,
  ]);
  for (const entryMeta of gcSuiteEntries) {
    const suiteDir = entryMeta.suiteDir;
    tempScanDirs.add(suiteDir);
    tempScanDirs.add(join(suiteDir, 'bin'));
    tempScanDirs.add(join(suiteDir, 'v'));
    tempScanDirs.add(join(suiteDir, 'versions'));
    tempScanDirs.add(join(suiteDir, 'runtime', 'peers'));
  }
  for (const dir of tempScanDirs) {
    if (!existsSync(dir)) continue;
    try {
      // Never follow symlinked/junctioned directories when sweeping orphan temp files.
      const dirSt = lstatSync(dir, { throwIfNoEntry: false });
      if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const marketplaceTemp = marketplaceTempRoots.has(dir) && entry.name.startsWith('marketplace.tmp-');
        if (!marketplaceTemp && !orphanTempRe.test(entry.name)) continue;
        const full = join(dir, entry.name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (!st || st.mtimeMs > tempCutoffMs) continue;
        if (marketplaceTemp) {
          try {
            if (unlinkMarketplaceLink(full)) removed.orphanTemps.push(entry.name);
          } catch (err) {
            deferred.push({ path: full, reason: err.code || err.message });
          }
          continue;
        }
        const bytes = st.isDirectory() ? dirSizeBytes(full) : st.size;
        if (safeRemovePath(full, deferred)) {
          removed.orphanTemps.push(entry.name);
          reclaimedBytes += bytes;
        }
      }
    } catch { /* Best-effort sweep. */ }
  }

  // 6. Remove orphaned Git source stores for de-enrolled suites & compact active Git stores periodically.
  const sourcesDir = join(root, 'sources');
  if (existsSync(sourcesDir)) {
    const activeSources = new Set();
    if (cfg.product && cfg.product.mode !== 'local-folder') activeSources.add('product');
    if (cfg.product?.mode === 'git-pin') activeSources.add('pin-product');
    if (cfg.loadout?.source?.mode === 'git-main') activeSources.add('loadout');
    for (const entryMeta of gcSuiteEntries) {
      if (!entryMeta.active && !entryMeta.pendingAdd) continue;
      const { id, policy } = entryMeta;
      if (['git-main', 'git-pin', 'local-pin'].includes(policy.mode)) activeSources.add(`suite-${id}`);
      if (policy.mode === 'git-pin') activeSources.add(`pin-${id}`);
    }
    for (const entry of readdirSync(sourcesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = join(sourcesDir, entry.name);
      if (!activeSources.has(entry.name)) {
        const bytes = dirSizeBytes(full);
        if (safeRemovePath(full, deferred)) {
          removed.orphanSources.push(entry.name);
          reclaimedBytes += bytes;
        }
        continue;
      }
      try {
        const packDir = join(full, '.git', 'objects', 'pack');
        const packCount = existsSync(packDir) ? readdirSync(packDir).filter(f => f.endsWith('.pack')).length : 0;
        const res = pruneGitStore(full, { intervalMs: cachePaths.gitGcIntervalMs, force: packCount > 8 });
        if (res.pruned) compactedSources.push(entry.name);
      } catch { /* Non-fatal; retry on next pass. */ }
    }
  }

  // 6. Prune obsolete immutable loadout snapshots & staged tracked loadout sources (respecting live CLI pins!).
  const loVDir = join(loadoutDir(root), 'v');
  if (existsSync(loVDir)) {
    const keepSnapshots = new Set([
      effectiveLoadout?.pointer?.snapshotHash,
      effectiveLoadout?.pointer?.previousSnapshotHash,
      ...pinnedSnapshots,
    ].filter(Boolean));
    for (const entry of readdirSync(loVDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || keepSnapshots.has(entry.name)) continue;
      const full = join(loVDir, entry.name);
      const bytes = dirSizeBytes(full);
      if (safeRemovePath(full, deferred)) reclaimedBytes += bytes;
    }
  }
  const loSrcDir = join(loadoutDir(root), 'src');
  if (existsSync(loSrcDir)) {
    const keepSrc = new Set([
      effectiveLoadout?.pointer?.trackedNormalizedSha,
      appliedLoadout?.trackedNormalizedSha,
      gateLedger?.pendingLoadout?.candidateTrackedSha,
    ].filter(Boolean).map(s => `${s}.json`));
    for (const entry of readdirSync(loSrcDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.') || keepSrc.has(entry.name)) continue;
      const full = join(loSrcDir, entry.name);
      const bytes = statSync(full).size;
      if (safeRemovePath(full, deferred)) reclaimedBytes += bytes;
    }
  }

  // 7. Inside locked GC, prune retiredSuites entries only after zero live peers AND zero deferred removals remain!
  if (appliedLoadout && appliedLoadout.retiredSuites && Object.keys(appliedLoadout.retiredSuites).length > 0) {
    let retiredChanged = false;
    const activeRootSet = new Set(gcSuiteEntries.filter(e => e.active).map(e => rootKey(e.suiteDir)));
    for (const [rKey, info] of Object.entries({ ...appliedLoadout.retiredSuites })) {
      if (retiredRootsWithLivePeers.has(rKey)) continue;
      const rRoot = info?.installRoot;
      if (!rRoot || !existsSync(rRoot) || activeRootSet.has(rootKey(rRoot))) {
        delete appliedLoadout.retiredSuites[rKey];
        retiredChanged = true;
        continue;
      }
      const normRetired = rootKey(rRoot);
      const hasDeferred = deferred.some(d => rootKey(d.path).startsWith(normRetired));
      if (hasDeferred) continue;
      // Only retire record once no retained v/ or versions/ slots remain at the withdrawn root.
      const vDir = join(rRoot, 'v');
      const remSlots = existsSync(vDir) ? readdirSync(vDir).filter(n => !n.startsWith('.')).length : 0;
      if (remSlots === 0) {
        delete appliedLoadout.retiredSuites[rKey];
        retiredChanged = true;
      }
    }
    if (retiredChanged) {
      writeJson(appliedLoadoutFile, { ...appliedLoadout, updatedAt: new Date().toISOString() });
    }
  }

  // 8. Reconcile Desired-State Ledger against current selections FIRST (so gate releases / rollbacks
  // never leave a stale orphan), then run two-phase mark-and-sweep GC for orphaned Class A/B/C resources!
  const ledgerPath = join(root, 'applied-ledger.json');
  try {
    if (existsSync(ledgerPath)) {
      const ledger = reconcileDesiredStateLedger(root, cfg, { appliedState: effectiveLoadout?.snapshot || appliedLoadout, homeDir });
      if (ledger.event === 'ledger-error') deferred.push({ path: ledgerPath, reason: ledger.reason });
    }
    const ledgerSweep = sweepOrphanedLedgerResources(root, {
      protectedRevisionsBySuite,
      protectedSlotDirsBySuite,
      liveSuiteKeys: liveSuiteAppKeys,
      deferred,
    });
    removed.ledgerStateDirs.push(...ledgerSweep.sweptStateDirs);
    archivedLedgerStateDirs.push(...ledgerSweep.archivedStateDirs);
    reapedLedgerEphemeral.push(...ledgerSweep.reapedEphemeral);
  } catch (err) {
    deferred.push({ path: ledgerPath, reason: err.message });
  }

  return {
    event: 'gc-complete',
    ranAt: new Date().toISOString(),
    removed,
    ...(archivedLedgerStateDirs.length ? { archivedLedgerStateDirs } : {}),
    ...(reapedLedgerEphemeral.length ? { reapedLedgerEphemeral } : {}),
    compactedSources,
    deferred,
    reclaimedBytes,
    protectedEnvCount: protectedEnvs.size,
    protectedBlobCount: protectedBlobs.size,
  };
}

export function resolveAppLaunch(suiteDir, snap, app, extraArgs = [], { root = null, loadoutSnapshotPath = null } = {}) {
  const dataDir = ensureDir(join(suiteDir, 'state', app.dataSubdir || app.id));
  const runtimeDir = ensureDir(join(suiteDir, 'runtime'));
  const entrypoint = resolveContainedPath(snap.slotDir, app.entrypoint);
  const envDir = app.environment ? (snap.envDirs?.[app.environment] ?? null) : null;
  const envSpec = app.environment ? snap.environments?.[app.environment] : null;

  let exe = process.execPath;
  if (app.runtime === 'node' || !app.runtime) {
    exe = process.execPath;
  } else {
    throw new Error(`Unsupported host runtime "${app.runtime}" for app ${app.id} (host suites use zero-dep "node" or single binaries; run heavy toolchains in OCI containers)`);
  }

  let effectiveLoadoutArg = null;
  if (loadoutSnapshotPath) {
    effectiveLoadoutArg = loadoutSnapshotPath;
  } else if (root && (app.kind === 'service' || existsSync(loadoutPointerPath(root)))) {
    // Always supply the stable loadout pointer path to resident services so already-running peers
    // watching the parent directory receive the very first loadout commit without needing a restart!
    effectiveLoadoutArg = loadoutPointerPath(root);
  }

  const launchArgs = [
    entrypoint,
    ...app.args,
    '--slot-dir', snap.slotDir,
    '--data-dir', dataDir,
    '--runtime-dir', runtimeDir,
    '--selection-file', join(suiteDir, 'current.json'),
    '--generation', String(snap.generation ?? 1),
    ...(effectiveLoadoutArg ? ['--loadout-file', effectiveLoadoutArg] : []),
    ...(envDir ? ['--env-dir', envDir] : []),
    ...extraArgs,
  ];
  const env = buildMinimalEnv({ extraPath: [dirname(exe)] });
  return { exe, args: launchArgs, env, dataDir, runtimeDir, envDir };
}

function readSuiteSlotBySelection(suiteDir, selection) {
  if (!selection || selection.format !== 'suite-v1' || !selection.slotId) return null;
  const slotDir = join(suiteDir, 'v', selection.slotId);
  if (!existsSync(join(slotDir, 'suite.json'))) return null;
  const suiteBytes = readRegular(join(slotDir, 'suite.json'), FILE_LIMIT);
  const decoded = decodeSuiteManifest(suiteBytes, (rel, optional) => {
    const full = resolveContainedPath(slotDir, rel);
    if (!existsSync(full)) {
      if (optional) return null;
      throw new Error(`Missing installed manifest file: ${rel}`);
    }
    return readRegular(full, MANIFEST_LIMIT);
  });
  if (decoded.revision !== selection.revision) {
    throw new Error('Committed loadout suite slot bytes do not match selected revision');
  }
  const meta = existsSync(join(slotDir, 'metadata.json')) ? readJson(join(slotDir, 'metadata.json'), 32768) : {};
  return Object.freeze({
    suiteId: decoded.suiteId,
    generation: Number.isSafeInteger(selection.generation) ? selection.generation : 1,
    revision: decoded.revision,
    shortSlotId: decoded.shortSlotId,
    slotDir,
    format: 'suite-v1',
    release: decoded.release,
    apps: decoded.apps,
    configDefaults: decoded.configDefaults,
    configOverlays: decoded.configOverlays,
    runtimes: decoded.runtimes,
    environments: decoded.environments,
    envDirs: meta.envDirs ?? {},
    items: decoded.items,
    catalogs: null,
  });
}

export function runSuiteAppCommand(suiteDir, appId, extraArgs = [], { cwd = process.cwd(), root = null } = {}) {
  let pinPath = null;
  let loadoutSnapshotPath = null;
  let snap = null;

  const captureAndPin = () => {
    let capturedLoadout = null;
    if (root && existsSync(loadoutPointerPath(root))) {
      capturedLoadout = readEffectiveLoadout(root);
      loadoutSnapshotPath = capturedLoadout.snapshotPath;
    }
    if (capturedLoadout?.snapshot?.suites) {
      const normDir = process.platform === 'win32' ? resolve(suiteDir).toLowerCase() : resolve(suiteDir);
      const matched = Object.values(capturedLoadout.snapshot.suites).find(s =>
        s?.installRoot && (process.platform === 'win32' ? resolve(s.installRoot).toLowerCase() : resolve(s.installRoot)) === normDir,
      );
      if (!matched) {
        throw new Error(`Suite at "${suiteDir}" is not enrolled in committed loadout snapshot ${capturedLoadout.pointer.snapshotHash}`);
      }
      if (matched.format === 'suite-v1') {
        snap = readSuiteSlotBySelection(suiteDir, matched);
        if (!snap) {
          throw new Error(`Committed loadout slot "${matched.slotId}" is missing for suite at "${suiteDir}"`);
        }
      } else {
        snap = readInstalledSuiteSlot(suiteDir);
      }
    } else {
      snap = readInstalledSuiteSlot(suiteDir);
    }
    if (root && (capturedLoadout || snap)) {
      const pinsDir = ensureDir(join(loadoutDir(root), 'pins'));
      const pinId = capturedLoadout ? capturedLoadout.pointer.snapshotHash : (snap.shortSlotId || snap.revision.slice(0, 16));
      pinPath = join(pinsDir, `cli-${process.pid}-${pinId}.json`);
      writeJson(pinPath, {
        pid: process.pid,
        snapshotHash: capturedLoadout?.pointer?.snapshotHash ?? null,
        suiteDir,
        slotId: snap?.shortSlotId ?? null,
        revision: snap?.revision ?? null,
        createdAt: new Date().toISOString(),
      });
    }
  };

  try {
    // Non-blocking capture -> pin -> re-verify (retries up to 3x if concurrent GC swept the
    // captured slot before pin publication) so CLI invocations never stall behind long reconciles!
    for (let attempt = 0; attempt < 3; attempt++) {
      if (pinPath) { try { rmSync(pinPath, { force: true }); } catch {} pinPath = null; }
      loadoutSnapshotPath = null;
      snap = null;
      captureAndPin();
      const snapStillExists = !loadoutSnapshotPath || existsSync(loadoutSnapshotPath);
      const slotStillExists = !snap || existsSync(snap.slotDir);
      if (snapStillExists && slotStillExists) break;
      if (attempt === 2) {
        throw new Error(`Captured suite selection for "${suiteDir}" was reclaimed concurrently before launch`);
      }
    }
    if (!snap) {
      return { status: 'awaiting-footprint', suiteDir, exitCode: 1 };
    }
    if (snap.format !== 'suite-v1') {
      return { status: 'ready', exitCode: 0, legacy: runSuiteCommand(suiteDir) };
    }
    const app = snap.apps.find(a => a.id === appId || a.commands.includes(appId));
    if (!app) throw new Error(`Unknown command or app "${appId}" in suite ${snap.suiteId}`);
    const launch = resolveAppLaunch(suiteDir, snap, app, extraArgs, { root, loadoutSnapshotPath });
    const r = spawnSync(launch.exe, launch.args, {
      cwd,
      env: launch.env,
      windowsHide: true,
      shell: false,
      stdio: 'inherit',
    });
    if (r.error) throw r.error;
    return { status: 'executed', appId: app.id, generation: snap.generation, revision: snap.revision, exitCode: r.status ?? 0 };
  } finally {
    if (pinPath) { try { rmSync(pinPath, { force: true }); } catch {} }
  }
}

// Fixed, inspectable suite application using Switchframe's shared followSlot helper.
// Automatically observes immutable suite slot changes without user or agent prodding,
// serves live HTTP queries on loopback, and writes a dated serving heartbeat.
export async function serveSuiteApp(suiteDir, { intervalMs = 10000, heartbeatMs = 60000, maxLifetimeMs = 0 } = {}) {
  const runtimeDir = ensureDir(join(suiteDir, 'runtime'));
  const heartbeatPath = join(runtimeDir, 'heartbeat.json');
  const portPath = join(runtimeDir, 'port.json');
  const startedAt = new Date().toISOString();
  let requestsServed = 0;
  let switches = 0;

  const snapshotPayload = (snap, err) => ({
    pid: process.pid,
    startedAt,
    observedAt: new Date().toISOString(),
    suiteId: snap?.suiteId ?? null,
    servingRevision: snap?.revision ?? null,
    commit: snap?.commit ?? null,
    installedByManager: snap?.installedByManager ?? null,
    slotDir: snap?.slotDir ?? null,
    format: snap?.format ?? null,
    items: snap?.items ?? [],
    switches,
    requestsServed,
    error: err,
  });

  function writeHeartbeat(snap, err) {
    try { writeJson(heartbeatPath, snapshotPayload(snap, err)); } catch { /* Best-effort heartbeat. */ }
  }

  const feed = followSlot(suiteDir, {
    intervalMs,
    onUpdate(next, prev) {
      if (prev && prev.revision !== next.revision) switches++;
      writeHeartbeat(next, null);
    },
  });

  const server = createServer((req, res) => {
    const snap = feed.current;
    requestsServed++;
    const body = JSON.stringify(snapshotPayload(snap, feed.error));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });

  const port = server.address().port;
  writeJson(portPath, { pid: process.pid, host: '127.0.0.1', port, startedAt });
  writeHeartbeat(feed.current, feed.error);

  const hbTimer = setInterval(() => writeHeartbeat(feed.current, feed.error), heartbeatMs);
  hbTimer.unref();

  const stop = () => new Promise(resolvePromise => {
    clearInterval(hbTimer);
    feed.close();
    server.close(() => resolvePromise());
  });

  if (maxLifetimeMs > 0) {
    const endTimer = setTimeout(() => { stop().then(() => process.exit(0)); }, maxLifetimeMs);
    endTimer.unref();
  }

  process.on('SIGTERM', () => { stop().then(() => process.exit(0)); });
  process.on('SIGINT', () => { stop().then(() => process.exit(0)); });

  return { port, stop, feed };
}

export function canRunInProcessNodeApp(app, entrypoint) {
  if (!app || (app.runtime && app.runtime !== 'node') || app.inProcess === false) return false;
  if (typeof entrypoint !== 'string' || !entrypoint.endsWith('.mjs') || !existsSync(entrypoint)) return false;
  try {
    // Strip block comments and line comments before checking for a top-level column-0 `export [async] function main(`
    // so comment/string mentions never trigger an unsafe import followed by duplicate execution.
    const raw = readFileSync(entrypoint, 'utf8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
    return /^export\s+(?:async\s+)?function\s+main\s*\(/mu.test(stripped);
  } catch {
    return false;
  }
}

function applySanitizedProcessEnv(targetEnv) {
  const previous = { ...process.env };
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  for (const [k, v] of Object.entries(targetEnv)) {
    if (v !== undefined) process.env[k] = v;
  }
  return () => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [k, v] of Object.entries(previous)) {
      if (v !== undefined) process.env[k] = v;
    }
  };
}

/**
 * Single-process async dispatcher for `suite-cmd` / `run-app`:
 * Executes `runtime: "node"` `.mjs` apps exporting `main(argv)` directly in-process
 * (eliminating the second Node spawn and 68 MB resident wrapper process) while keeping
 * sanitized environment isolation and GC slot pinning intact. Falls back cleanly to
 * `spawnSync` for non-ESM or non-`main` entrypoints.
 */
export async function runSuiteAppCommandAsync(suiteDir, appId, extraArgs = [], {
  cwd = process.cwd(),
  root = null,
  forceSubprocess = false,
  preserveProcessEnv = false,
} = {}) {
  let pinPath = null;
  let loadoutSnapshotPath = null;
  let snap = null;

  const captureAndPin = () => {
    let capturedLoadout = null;
    if (root && existsSync(loadoutPointerPath(root))) {
      capturedLoadout = readEffectiveLoadout(root);
      loadoutSnapshotPath = capturedLoadout.snapshotPath;
    }
    if (capturedLoadout?.snapshot?.suites) {
      const normDir = process.platform === 'win32' ? resolve(suiteDir).toLowerCase() : resolve(suiteDir);
      const matched = Object.values(capturedLoadout.snapshot.suites).find(s =>
        s?.installRoot && (process.platform === 'win32' ? resolve(s.installRoot).toLowerCase() : resolve(s.installRoot)) === normDir,
      );
      if (!matched) {
        throw new Error(`Suite at "${suiteDir}" is not enrolled in committed loadout snapshot ${capturedLoadout.pointer.snapshotHash}`);
      }
      if (matched.format === 'suite-v1') {
        snap = readSuiteSlotBySelection(suiteDir, matched);
        if (!snap) {
          throw new Error(`Committed loadout slot "${matched.slotId}" is missing for suite at "${suiteDir}"`);
        }
      } else {
        snap = readInstalledSuiteSlot(suiteDir);
      }
    } else {
      snap = readInstalledSuiteSlot(suiteDir);
    }
    if (root && (capturedLoadout || snap)) {
      const pinsDir = ensureDir(join(loadoutDir(root), 'pins'));
      const pinId = capturedLoadout ? capturedLoadout.pointer.snapshotHash : (snap.shortSlotId || snap.revision.slice(0, 16));
      pinPath = join(pinsDir, `cli-${process.pid}-${pinId}.json`);
      writeJson(pinPath, {
        pid: process.pid,
        snapshotHash: capturedLoadout?.pointer?.snapshotHash ?? null,
        suiteDir,
        slotId: snap?.shortSlotId ?? null,
        revision: snap?.revision ?? null,
        createdAt: new Date().toISOString(),
      });
    }
  };

  let deferPinCleanupToExit = false;
  const cleanupPin = () => {
    if (pinPath) {
      try { rmSync(pinPath, { force: true }); } catch {}
      pinPath = null;
    }
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      cleanupPin();
      loadoutSnapshotPath = null;
      snap = null;
      captureAndPin();
      const snapStillExists = !loadoutSnapshotPath || existsSync(loadoutSnapshotPath);
      const slotStillExists = !snap || existsSync(snap.slotDir);
      if (snapStillExists && slotStillExists) break;
      if (attempt === 2) {
        throw new Error(`Captured suite selection for "${suiteDir}" was reclaimed concurrently before launch`);
      }
    }
    if (!snap) {
      return { status: 'awaiting-footprint', suiteDir, exitCode: 1 };
    }
    if (snap.format !== 'suite-v1') {
      return { status: 'ready', exitCode: 0, legacy: runSuiteCommand(suiteDir) };
    }
    const app = snap.apps.find(a => a.id === appId || a.commands.includes(appId));
    if (!app) throw new Error(`Unknown command or app "${appId}" in suite ${snap.suiteId}`);
    const launch = resolveAppLaunch(suiteDir, snap, app, extraArgs, { root, loadoutSnapshotPath });
    const entrypoint = launch.args[0];

    const sameCwd = process.platform === 'win32'
      ? resolve(cwd).toLowerCase() === resolve(process.cwd()).toLowerCase()
      : resolve(cwd) === resolve(process.cwd());

    if (!forceSubprocess && sameCwd && canRunInProcessNodeApp(app, entrypoint)) {
      // Keep GC pin alive until actual process exit for long-lived in-process commands (e.g. UI proxy, allocator).
      if (pinPath) {
        deferPinCleanupToExit = true;
        process.once('exit', cleanupPin);
      }
      const restoreEnv = applySanitizedProcessEnv(launch.env);
      try {
        const mod = await import(pathToFileURL(entrypoint).href);
        if (typeof mod.main !== 'function') {
          throw new Error(`In-process ESM entrypoint "${entrypoint}" does not export a callable main() function`);
        }
        await mod.main(launch.args.slice(1));
        return {
          status: 'executed',
          inProcess: true,
          appId: app.id,
          generation: snap.generation,
          revision: snap.revision,
          exitCode: typeof process.exitCode === 'number' ? process.exitCode : 0,
        };
      } finally {
        if (preserveProcessEnv) restoreEnv();
      }
    }

    const r = spawnSync(launch.exe, launch.args, {
      cwd,
      env: launch.env,
      windowsHide: true,
      shell: false,
      stdio: 'inherit',
    });
    if (r.error) throw r.error;
    return { status: 'executed', inProcess: false, appId: app.id, generation: snap.generation, revision: snap.revision, exitCode: r.status ?? 0 };
  } finally {
    if (!deferPinCleanupToExit) cleanupPin();
  }
}

export async function runSuiteCommandAsync(suiteDir, subArgs = [], opts = {}) {
  const snap = readInstalledSuiteSlot(suiteDir);
  if (!snap) {
    return { status: 'awaiting-footprint', suiteDir, servingRevision: null, items: [] };
  }
  const args = Array.isArray(subArgs) ? subArgs.map(String) : [];
  if (args.length > 0 && snap.format === 'suite-v1') {
    const [first, ...rest] = args;
    if (first === '--help' || first === '-h' || first === 'help') {
      const rootCmd = snap.rootCommand || snap.suiteId;
      const cmds = (snap.apps || []).filter(a => a.kind === 'command').flatMap(a => a.commands?.length ? a.commands : [a.id]);
      const aliasNames = Object.keys(snap.aliases || {}).sort();
      const lines = [
        `Usage: ${rootCmd} <command> [args...]`,
        `Suite: ${snap.suiteId} (gen ${snap.generation ?? 1})`,
        `Commands: ${cmds.join(', ') || '(none)'}`,
        ...(aliasNames.length ? [`Aliases: ${aliasNames.map(a => `${a} -> ${snap.aliases[a].join(' ')}`).join(', ')}`] : []),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      return { status: 'help', exitCode: 0, dispatched: true };
    }
    const aliasTarget = snap.aliases && Object.prototype.hasOwnProperty.call(snap.aliases, first)
      ? snap.aliases[first]
      : null;
    if (aliasTarget) {
      const [targetApp, ...prefix] = aliasTarget;
      const r = await runSuiteAppCommandAsync(suiteDir, targetApp, [...prefix, ...rest], opts);
      return { ...r, dispatched: true };
    }
    const r = await runSuiteAppCommandAsync(suiteDir, first, rest, opts);
    return { ...r, dispatched: true };
  }
  return {
    status: 'ready',
    suiteId: snap.suiteId,
    rootCommand: snap.rootCommand || snap.suiteId,
    aliases: snap.aliases || {},
    generation: snap.generation ?? 1,
    servingRevision: snap.revision,
    commit: snap.commit,
    installedByManager: snap.installedByManager,
    slotDir: snap.slotDir,
    format: snap.format,
    apps: snap.apps?.map(a => ({ id: a.id, kind: a.kind, commands: a.commands })) ?? [],
    items: snap.items,
  };
}

export function runSuiteCommand(suiteDir, subArgs = [], opts = {}) {
  const snap = readInstalledSuiteSlot(suiteDir);
  if (!snap) {
    return { status: 'awaiting-footprint', suiteDir, servingRevision: null, items: [] };
  }
  const args = Array.isArray(subArgs) ? subArgs.map(String) : [];
  if (args.length > 0 && snap.format === 'suite-v1') {
    const [first, ...rest] = args;
    if (first === '--help' || first === '-h' || first === 'help') {
      const rootCmd = snap.rootCommand || snap.suiteId;
      const cmds = (snap.apps || []).filter(a => a.kind === 'command').flatMap(a => a.commands?.length ? a.commands : [a.id]);
      const aliasNames = Object.keys(snap.aliases || {}).sort();
      const lines = [
        `Usage: ${rootCmd} <command> [args...]`,
        `Suite: ${snap.suiteId} (gen ${snap.generation ?? 1})`,
        `Commands: ${cmds.join(', ') || '(none)'}`,
        ...(aliasNames.length ? [`Aliases: ${aliasNames.map(a => `${a} -> ${snap.aliases[a].join(' ')}`).join(', ')}`] : []),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      return { status: 'help', exitCode: 0, dispatched: true };
    }
    const aliasTarget = snap.aliases && Object.prototype.hasOwnProperty.call(snap.aliases, first)
      ? snap.aliases[first]
      : null;
    if (aliasTarget) {
      const [targetApp, ...prefix] = aliasTarget;
      const r = runSuiteAppCommand(suiteDir, targetApp, [...prefix, ...rest], opts);
      return { ...r, dispatched: true };
    }
    const r = runSuiteAppCommand(suiteDir, first, rest, opts);
    return { ...r, dispatched: true };
  }
  return {
    status: 'ready',
    suiteId: snap.suiteId,
    rootCommand: snap.rootCommand || snap.suiteId,
    aliases: snap.aliases || {},
    generation: snap.generation ?? 1,
    servingRevision: snap.revision,
    commit: snap.commit,
    installedByManager: snap.installedByManager,
    slotDir: snap.slotDir,
    format: snap.format,
    apps: snap.apps?.map(a => ({ id: a.id, kind: a.kind, commands: a.commands })) ?? [],
    items: snap.items,
  };
}

