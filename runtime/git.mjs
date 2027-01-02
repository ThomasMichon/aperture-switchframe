import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FILE_LIMIT, buildMinimalEnv, ensureDir, publishNewFolder, readJson } from './store.mjs';

const OID_RE = /^[0-9a-f]{40}$/u;

export function resolveGitExecutable() {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    for (const c of [
      join(pf, 'Git', 'cmd', 'git.exe'),
      join(pf86, 'Git', 'cmd', 'git.exe'),
      localAppData ? join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe') : '',
    ]) {
      if (c && existsSync(c)) return c;
    }
    for (const dir of (process.env.PATH || '').split(';').filter(Boolean)) {
      const cand = join(dir, 'git.exe');
      if (existsSync(cand)) return cand;
    }
    return null;
  }
  for (const c of ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']) {
    if (existsSync(c)) return c;
  }
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    const cand = join(dir, 'git');
    if (existsSync(cand)) return cand;
  }
  return null;
}

export function validateBranch(name) {
  if (typeof name !== 'string' || !name || name.length > 200 || name.includes('..') ||
      !name.split('/').every(p => /^[a-z0-9][a-z0-9._-]*$/iu.test(p) && !p.endsWith('.') && !p.endsWith('.lock'))) {
    throw new Error(`Invalid Git branch name: ${name}`);
  }
  return name;
}

export function validateRepoUrl(urlText) {
  if (typeof urlText !== 'string' || !urlText || urlText.length > 1024) {
    throw new Error('Expected a Git repository URL or local path');
  }
  if (/^https?:\/\//iu.test(urlText)) {
    const parsed = new URL(urlText);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('Repository URL must not embed credentials or query parameters');
    }
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1') {
      throw new Error('Use HTTPS (or loopback HTTP for tests)');
    }
    return parsed.href;
  }
  if (!lstatSync(urlText, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Local Git repository not found: ${urlText}`);
  }
  return urlText;
}

export function classifyRemote(urlText) {
  if (!/^https?:\/\//iu.test(urlText)) return { hostKind: 'local', host: 'localhost', owner: null };
  const parsed = new URL(urlText);
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (host === 'github.com' || host.endsWith('.ghe.com')) {
    return { hostKind: 'github', host, owner: segments[0] ?? null };
  }
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
    return { hostKind: 'ado', host, owner: segments[0] ?? null };
  }
  return { hostKind: 'unknown', host, owner: segments[0] ?? null };
}

export function detectMissingTools(hostKind, probe = candidates => candidates.some(p => p && existsSync(p))) {
  const pf = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const missing = [];
  const gitCandidates = process.platform === 'win32'
    ? [join(pf, 'Git', 'cmd', 'git.exe'), join(pf86, 'Git', 'cmd', 'git.exe')]
    : ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
  if (!probe(gitCandidates)) missing.push('git');
  if (hostKind === 'github') {
    if (!probe([join(pf, 'GitHub CLI', 'gh.exe'), join(pf86, 'GitHub CLI', 'gh.exe')])) missing.push('gh');
    if (!probe([join(pf, 'Git', 'mingw64', 'bin', 'git-credential-manager.exe'), join(pf, 'Git', 'cmd', 'git-credential-manager.exe')])) missing.push('gcm');
  } else if (hostKind === 'ado') {
    if (!probe([join(pf, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin', 'az.cmd'), join(pf86, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin', 'az.cmd')])) missing.push('az');
    if (!probe([join(pf, 'Git', 'mingw64', 'bin', 'git-credential-manager.exe'), join(pf, 'Git', 'cmd', 'git-credential-manager.exe')])) missing.push('gcm');
  }
  return missing;
}

export function buildAuthRemediation(urlText, checkout, reason, probe) {
  const { hostKind, host, owner } = classifyRemote(urlText);
  const missingTools = detectMissingTools(hostKind, probe);
  const steps = [];
  if (missingTools.includes('git')) steps.push('Install Git for Windows (winget install --id Git.Git -e).');
  if (hostKind === 'github') {
    if (missingTools.includes('gh')) steps.push('Install GitHub CLI (winget install --id GitHub.cli -e).');
    if (missingTools.includes('gcm')) steps.push('Install Git Credential Manager (bundled with Git for Windows).');
    if (owner) {
      steps.push(`Authenticate GitHub as "${owner}" (gh auth login --hostname ${host}) and configure URL-scoped global Git credential rule for https://${host}/${owner}.`);
    } else {
      steps.push(`Authenticate GitHub (gh auth login --hostname ${host} or git credential-manager github login).`);
    }
  } else if (hostKind === 'ado') {
    if (missingTools.includes('az')) steps.push('Install Azure CLI (winget install --id Microsoft.AzureCLI -e).');
    if (missingTools.includes('gcm')) steps.push('Install Git Credential Manager for Azure Repos.');
    steps.push('Run "az login" and verify Git Credential Manager Azure Repos integration.');
  } else if (hostKind === 'unknown') {
    steps.push(`Unrecognized Git host "${host}". Configure a Git credential helper or authenticate for ${urlText} in ${checkout}.`);
  }
  steps.push('Resume Switchframe bootstrap to verify unattended fetch from the same checkout.');
  return { code: missingTools.includes('git') ? 'git-missing' : 'auth-required', hostKind, host, owner, url: urlText, checkout, reason, missingTools, steps };
}

function isAuthError(stderr) {
  return /(?:401|403|authentication failed|could not read username|unable to get password|terminal prompts disabled|cannot prompt|interactiv.*disabled|repository not found|permission denied|access denied|logon failed)/iu.test(stderr);
}

function runGit(cwd, args, { attended = false, url = null, timeoutMs = 60000, maxBuffer = 4 * 1024 * 1024, binary = false, input = null } = {}) {
  const gitExe = resolveGitExecutable();
  if (!gitExe) {
    const err = new Error('Git executable not found on host');
    if (url) err.remediation = buildAuthRemediation(url, cwd, 'git executable missing');
    throw err;
  }
  const extraPath = [dirname(gitExe)];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
    const ghDir = join(pf, 'GitHub CLI');
    if (existsSync(ghDir)) extraPath.push(ghDir);
  }
  const extraEnv = attended ? {} : {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'Never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
  const env = buildMinimalEnv({ extraPath, extraEnv });
  const opts = [
    '--no-pager',
    '-c', 'core.longpaths=true',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'pack.windowMemory=128m',
    '-c', 'core.packedGitLimit=128m',
    '-c', 'pack.threads=2',
  ];
  if (url) {
    const proto = /^https?:/iu.test(url) ? new URL(url).protocol.slice(0, -1) : 'file';
    opts.push('-c', 'protocol.allow=never', '-c', `protocol.${proto}.allow=always`);
    if (/^http:/iu.test(url)) opts.push('-c', 'http.followRedirects=false');
  }
  if (!attended) {
    opts.push('-c', 'core.askPass=', '-c', 'credential.interactive=false');
    if (url && /^https?:/iu.test(url)) opts.push('-c', `credential.${url}.interactive=false`);
  }
  const useTTY = attended && input == null && process.stdin.isTTY && process.stderr.isTTY;
  const r = spawnSync(gitExe, [...opts, ...args], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    timeout: attended ? Math.max(timeoutMs, 180000) : timeoutMs,
    maxBuffer,
    input: input ?? undefined,
    stdio: useTTY ? ['inherit', 'pipe', 'inherit'] : [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    encoding: binary ? null : 'utf8',
  });
  if (r.error || r.status !== 0) {
    const stderr = (binary ? r.stderr?.toString('utf8') : r.stderr) || '';
    const detail = stderr.trim();
    const err = new Error(`Git ${args[0]} failed (${r.error?.code ?? r.status})${detail ? `: ${detail.split(/\r?\n/u)[0]}` : ''}`);
    if (url && (r.error?.code === 'ENOENT' || isAuthError(detail))) {
      err.remediation = buildAuthRemediation(url, cwd, detail || r.error?.code || `exit ${r.status}`);
    }
    throw err;
  }
  return r.stdout;
}

export function resolveLocalCheckoutRef(checkoutDir, refSpec) {
  const out = runGit(checkoutDir, ['rev-parse', '--verify', refSpec], { attended: false, timeoutMs: 10000 }).trim();
  if (!OID_RE.test(out)) throw new Error(`Invalid commit in local checkout ${checkoutDir}: ${out}`);
  return out;
}

export function hasCommittedFile(storeDir, commitSha, filePath) {
  try {
    const entry = runGit(storeDir, ['ls-tree', '--full-tree', '-lz', commitSha, '--', filePath]).toString();
    return /^100644 blob [0-9a-f]{40} +[0-9]+\t/u.test(entry);
  } catch {
    return false;
  }
}

export function ensureGitStore(storeDir, repoUrl) {
  const url = validateRepoUrl(repoUrl);
  ensureDir(dirname(storeDir));
  if (!lstatSync(storeDir, { throwIfNoEntry: false })) {
    const tmp = mkdtempSync(join(dirname(storeDir), '.git-init-'));
    try {
      runGit(tmp, ['init', '--quiet', '--template=', '-b', 'unborn'], { attended: false });
      writeFileSync(join(tmp, '.git', 'switchframe-source.json'), JSON.stringify({ repository: url }), { flag: 'wx' });
      publishNewFolder(tmp, storeDir);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
  const binding = readJson(join(storeDir, '.git', 'switchframe-source.json'), 8192);
  if (binding.repository !== url) {
    throw new Error(`Git store ${storeDir} belongs to ${binding.repository}, not ${url}`);
  }
  return storeDir;
}

export function fetchBranch(storeDir, repoUrl, branch, { attended = false, remediate } = {}) {
  const url = validateRepoUrl(repoUrl);
  const validBranch = validateBranch(branch);
  ensureGitStore(storeDir, url);
  const localRef = `refs/switchframe/${validBranch}`;
  const args = ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--depth=1', '--', url, `+refs/heads/${validBranch}:${localRef}`];
  if (attended) {
    let recovered = false;
    for (;;) {
      try {
        runGit(storeDir, args, { attended: true, url });
        break;
      } catch (err) {
        if (!recovered && err.remediation && typeof remediate === 'function') {
          recovered = true;
          if (remediate(err.remediation) === true) continue;
        }
        throw err;
      }
    }
  }
  runGit(storeDir, args, { attended: false, url });
  const commit = runGit(storeDir, ['rev-parse', '--verify', `${localRef}^{commit}`]).trim();
  if (!OID_RE.test(commit)) throw new Error(`Invalid commit resolved for ${validBranch}`);
  return commit;
}

export function fetchCommit(storeDir, repoUrl, commitSha, { attended = false, remediate } = {}) {
  const url = validateRepoUrl(repoUrl);
  if (typeof commitSha !== 'string' || !OID_RE.test(commitSha)) {
    throw new Error(`Expected full 40-char commit SHA, got: ${commitSha}`);
  }
  ensureGitStore(storeDir, url);
  try {
    const existing = runGit(storeDir, ['rev-parse', '--verify', `${commitSha}^{commit}`]).trim();
    if (existing === commitSha) return commitSha;
  } catch { /* Fetch below. */ }

  const args = ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--depth=1', '--', url, commitSha];
  const tryFetch = isAttended => {
    try {
      runGit(storeDir, args, { attended: isAttended, url });
    } catch {
      runGit(storeDir, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', url, '+refs/heads/*:refs/switchframe/heads/*'], { attended: isAttended, url });
    }
  };
  if (attended) {
    let recovered = false;
    for (;;) {
      try { tryFetch(true); break; }
      catch (err) {
        if (!recovered && err.remediation && typeof remediate === 'function') {
          recovered = true;
          if (remediate(err.remediation) === true) continue;
        }
        throw err;
      }
    }
  }
  tryFetch(false);
  const resolved = runGit(storeDir, ['rev-parse', '--verify', `${commitSha}^{commit}`]).trim();
  if (resolved !== commitSha) throw new Error(`Commit ${commitSha} not found in ${url}`);
  return commitSha;
}

const CAT_FILE_BATCH_MAX_BYTES = 32 * 1024 * 1024;
const CAT_FILE_BATCH_MAX_ITEMS = 512;

export function parseCatFileBatchOutput(buf, expectedItems, { onItem = null } = {}) {
  const bytesByOid = onItem ? null : new Map();
  let offset = 0;
  for (const item of expectedItems) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) throw new Error(`Truncated git cat-file --batch header for ${item.samplePath}`);
    const header = buf.subarray(offset, nl).toString('utf8');
    const match = /^([0-9a-f]{40}) blob ([0-9]+)$/u.exec(header);
    if (!match || match[1] !== item.oid) {
      throw new Error(`Unexpected git cat-file --batch header for ${item.samplePath}: ${header}`);
    }
    const respSize = Number(match[2]);
    if (respSize !== item.size) {
      throw new Error(`Committed blob size mismatch for ${item.samplePath}`);
    }
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + respSize;
    if (bodyEnd >= buf.length || buf[bodyEnd] !== 0x0a) {
      throw new Error(`Truncated git cat-file --batch payload for ${item.samplePath}`);
    }
    const view = buf.subarray(bodyStart, bodyEnd);
    const actualOid = createHash('sha1').update(`blob ${view.length}\0`).update(view).digest('hex');
    if (actualOid !== item.oid) {
      throw new Error(`Committed blob OID mismatch for ${item.samplePath}`);
    }
    if (onItem) {
      onItem(item, view);
    } else {
      bytesByOid.set(item.oid, Buffer.from(view));
    }
    offset = bodyEnd + 1;
  }
  if (offset !== buf.length) {
    throw new Error(`Unexpected trailing bytes (${buf.length - offset}) in git cat-file --batch output`);
  }
  return bytesByOid;
}

export function createCommitReader(storeDir, commitSha, {
  runGitFn = runGit,
  maxBatchBytes = CAT_FILE_BATCH_MAX_BYTES,
  maxBatchItems = CAT_FILE_BATCH_MAX_ITEMS,
} = {}) {
  if (typeof commitSha !== 'string' || !OID_RE.test(commitSha)) {
    throw new Error(`Expected full 40-char commit SHA, got: ${commitSha}`);
  }
  const raw = runGitFn(storeDir, ['ls-tree', '--full-tree', '-r', '-l', '-z', commitSha], {
    maxBuffer: 32 * 1024 * 1024,
  }).toString();
  const entries = new Map();
  for (const row of raw.split('\0')) {
    if (!row) continue;
    const tabIdx = row.indexOf('\t');
    if (tabIdx === -1) continue;
    const header = row.slice(0, tabIdx);
    const filePath = row.slice(tabIdx + 1);
    const match = /^100644 blob ([0-9a-f]{40}) +([0-9]+)$/u.exec(header);
    if (!match) continue;
    entries.set(filePath, { oid: match[1], size: Number(match[2]) });
  }

  function visitFiles(filePaths, onFile, limit = FILE_LIMIT) {
    if (!filePaths.length) return;
    const uniqueByOid = new Map();
    const pathsByOid = new Map();
    for (const filePath of filePaths) {
      const entry = entries.get(filePath);
      if (!entry) throw new Error(`Committed regular file not found: ${filePath} at ${commitSha}`);
      if (entry.size > limit) throw new Error(`Committed file exceeds size limit: ${filePath} (${entry.size} bytes)`);
      if (!uniqueByOid.has(entry.oid)) {
        uniqueByOid.set(entry.oid, { oid: entry.oid, size: entry.size, samplePath: filePath });
        pathsByOid.set(entry.oid, [filePath]);
      } else {
        pathsByOid.get(entry.oid).push(filePath);
      }
    }

    const allItems = [...uniqueByOid.values()];
    let i = 0;
    while (i < allItems.length) {
      // Single blobs exceeding maxBatchBytes (up to per-file limit) bypass --batch via direct cat-file blob.
      if (allItems[i].size + 64 > maxBatchBytes) {
        const item = allItems[i++];
        const bytes = runGitFn(storeDir, ['cat-file', 'blob', item.oid], {
          binary: true,
          maxBuffer: item.size + 1024,
        });
        if (bytes.length !== item.size) throw new Error(`Committed blob size mismatch for ${item.samplePath}`);
        const actualOid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (actualOid !== item.oid) throw new Error(`Committed blob OID mismatch for ${item.samplePath}`);
        for (const filePath of pathsByOid.get(item.oid)) {
          onFile(filePath, bytes);
        }
        continue;
      }
      const batch = [];
      let batchBytes = 0;
      while (i < allItems.length && batch.length < maxBatchItems) {
        const item = allItems[i];
        const estimated = item.size + 64;
        if (batchBytes + estimated > maxBatchBytes) break;
        batch.push(item);
        batchBytes += estimated;
        i++;
      }
      const input = `${batch.map(b => b.oid).join('\n')}\n`;
      const out = runGitFn(storeDir, ['cat-file', '--batch'], {
        input,
        binary: true,
        maxBuffer: batchBytes + 128 * 1024,
      });
      parseCatFileBatchOutput(out, batch, {
        onItem(item, view) {
          for (const filePath of pathsByOid.get(item.oid)) {
            onFile(filePath, view);
          }
        },
      });
    }
  }

  function readFiles(filePaths, limit = FILE_LIMIT) {
    const result = new Map();
    visitFiles(filePaths, (filePath, bytes) => { result.set(filePath, Buffer.from(bytes)); }, limit);
    return result;
  }

  return {
    commitSha,
    hasFile(filePath) {
      return entries.has(filePath);
    },
    readFile(filePath, limit = FILE_LIMIT) {
      return readFiles([filePath], limit).get(filePath);
    },
    readFiles,
    visitFiles,
  };
}

export function readCommittedFile(storeDir, commitSha, filePath, limit = FILE_LIMIT) {
  const entry = runGit(storeDir, ['ls-tree', '--full-tree', '-lz', commitSha, '--', filePath]).toString();
  const [header, name] = entry.split('\t');
  const match = /^100644 blob ([0-9a-f]{40}) +([0-9]+)$/u.exec(header || '');
  if (!match || name !== `${filePath}\0`) throw new Error(`Committed regular file not found: ${filePath} at ${commitSha}`);
  const size = Number(match[2]);
  if (size > limit) throw new Error(`Committed file exceeds size limit: ${filePath} (${size} bytes)`);
  const bytes = runGit(storeDir, ['cat-file', 'blob', match[1]], { binary: true, maxBuffer: limit + 1024 });
  if (bytes.length !== size) throw new Error(`Committed blob size mismatch for ${filePath}`);
  const actualOid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (actualOid !== match[1]) throw new Error(`Committed blob OID mismatch for ${filePath}`);
  return bytes;
}

export function listCommittedTree(storeDir, commitSha, prefix) {
  const raw = runGit(storeDir, ['ls-tree', '-rz', commitSha, '--', prefix]).toString();
  const entries = [];
  for (const row of raw.split('\0').filter(Boolean)) {
    const match = /^100644 blob ([0-9a-f]{40})\t([^\t]+)$/u.exec(row);
    if (!match) continue;
    entries.push({ oid: match[1], path: match[2] });
  }
  return entries;
}

// Reclaims unreachable objects and coalesces packfiles inside a Switchframe-owned source store.
// Runs at most once per intervalMs (default 24h) unless packfile count exceeds 8 or force=true.
export function pruneGitStore(storeDir, { intervalMs = 24 * 60 * 60 * 1000, force = false } = {}) {
  const gitDir = join(storeDir, '.git');
  if (!existsSync(join(gitDir, 'switchframe-source.json'))) return { pruned: false, reason: 'not-switchframe-store' };
  const stampPath = join(gitDir, '.sf-last-gc');
  if (!force && existsSync(stampPath)) {
    try {
      const ageMs = Date.now() - lstatSync(stampPath).mtimeMs;
      if (ageMs < intervalMs) return { pruned: false, reason: 'recent' };
    } catch { /* Proceed to prune. */ }
  }
  runGit(storeDir, ['gc', '--prune=now', '--quiet'], { attended: false, timeoutMs: 60_000 });
  writeFileSync(stampPath, `${new Date().toISOString()}\n`);
  return { pruned: true };
}
