#!/usr/bin/env node
/**
 * Switchframe stable-track upgrade & rollback compatibility gate (`N-1 -> N -> N+1 -> rollback to N`).
 *
 * Proves that an incoming `current` release candidate (`N+1`) can:
 *   1. Spin up real persisted Switchframe state at `N-1` (config, applied-ledger, gates, loadout, suite-v1).
 *   2. Self-update cleanly `N-1 -> N` via real local Git `stable` track (`git-main`).
 *   3. Self-update cleanly `N -> N+1` (incoming candidate) while preserving state, ledger, loadout, and suite slots.
 *   4. Roll back `N+1 -> N` (`rollback --manager` + `rollback --suite`) and prove `N` cleanly executes
 *      `self-check`, `status`, `doctor`, `ledger`, `gate list`, `suite-cmd`, and `reconcile` against
 *      all durable state files written by `N+1` (with default `keepSlots`/`keepManagerSlots` GC retention).
 *   5. Fail closed when durable state contains an unsupported `schemaVersion` above `N`'s support.
 *
 * If ANY step fails, this script exits non-zero so `promote-stable` refuses the release and `stable` remains at `N`.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_RUNTIME_FALLBACK = ['cli.mjs', 'dispatch.mjs', 'git.mjs', 'manager.mjs', 'store.mjs', 'suite-app.mjs'];

function parseArgs(argv) {
  const opts = {
    repo: REPO_ROOT,
    nMinus1: null,
    n: null,
    nPlus1: null,
    bootstrapCandidate: null,
    resolveFromGit: false,
    tempRoot: null,
    keepTemp: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo' && argv[i + 1]) opts.repo = resolve(argv[++i]);
    else if (a === '--n-minus-1' && argv[i + 1]) opts.nMinus1 = argv[++i];
    else if (a === '--n' && argv[i + 1]) opts.n = argv[++i];
    else if (a === '--n-plus-1' && argv[i + 1]) opts.nPlus1 = argv[++i];
    else if (a === '--bootstrap-candidate' && argv[i + 1]) opts.bootstrapCandidate = argv[++i];
    else if (a === '--resolve-from-git') opts.resolveFromGit = true;
    else if (a === '--temp-root' && argv[i + 1]) opts.tempRoot = resolve(argv[++i]);
    else if (a === '--keep-temp') opts.keepTemp = true;
    else if (a === '--json') opts.json = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function runCmd(exe, args, { cwd, env, timeoutMs = 120_000, allowFail = false } = {}) {
  const res = spawnSync(exe, args, {
    cwd,
    env: env || process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(
      `Command failed (exit ${res.status}): ${exe} ${args.join(' ')}\n` +
      `STDOUT:\n${(res.stdout || '').trim()}\nSTDERR:\n${(res.stderr || '').trim()}`,
    );
  }
  return res;
}

function git(repoDir, args, opts = {}) {
  return runCmd('git', ['-C', repoDir, ...args], opts);
}

function revParse(repoDir, ref) {
  return git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).stdout.trim();
}

export function resolveStableChainFromGit(repoDir, candidateRef = 'HEAD') {
  const nPlus1 = revParse(repoDir, candidateRef);
  const stableRef = (() => {
    for (const ref of ['refs/remotes/origin/stable', 'refs/heads/stable']) {
      const r = git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`], { allowFail: true });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    }
    return null;
  })();
  if (!stableRef) {
    throw new Error('Could not resolve origin/stable or local stable branch');
  }
  const tagLines = git(repoDir, ['tag', '-l', 'promoted/stable/*']).stdout
    .split(/\r?\n/u)
    .map(s => s.trim())
    .filter(Boolean)
    .map(tag => {
      const base = tag.slice('promoted/stable/'.length);
      const epoch = Number(base.split('-')[0]);
      const sha = git(repoDir, ['rev-parse', `${tag}^{commit}`], { allowFail: true }).stdout.trim();
      return { tag, epoch: Number.isFinite(epoch) ? epoch : 0, sha };
    })
    .filter(t => /^[0-9a-f]{40}$/u.test(t.sha))
    .sort((a, b) => a.epoch - b.epoch);

  // Deduplicate chronologically so we find the distinct stable release immediately preceding N.
  const distinct = [];
  for (const item of tagLines) {
    if (!distinct.some(d => d.sha === item.sha)) distinct.push(item);
  }
  const n = stableRef;
  let nMinus1 = null;
  let nMinus1Source = 'promoted-stable-tag';
  for (let i = distinct.length - 1; i >= 0; i--) {
    if (distinct[i].sha !== n) {
      nMinus1 = distinct[i].sha;
      break;
    }
  }
  if (!nMinus1) {
    // Explicit initial bootstrap policy when only 1 promoted/stable/* tag exists: run N -> N+1 -> N
    // without fabricating an N-1 release claim.
    nMinus1Source = 'bootstrap-single-stable';
  } else if (process.platform !== 'win32') {
    // Pre-Linux-parity stable releases hardcoded `C:\Program Files\Git\cmd\git.exe` in runtime/git.mjs;
    // those are verified end-to-end by the mandatory windows-latest job while POSIX verifies N -> N+1 -> N.
    const nm1Git = git(repoDir, ['show', `${nMinus1}:runtime/git.mjs`], { allowFail: true });
    if (nm1Git.status === 0 && !nm1Git.stdout.includes('resolveGitExecutable')) {
      nMinus1 = null;
      nMinus1Source = 'pre-posix-n-minus-1-verified-on-windows';
    }
  }
  return { nMinus1, nMinus1Source, n, nPlus1 };
}

function buildIsolatedEnv(workRoot) {
  const home = join(workRoot, 'home');
  const localAppData = join(workRoot, 'localappdata');
  const appData = join(workRoot, 'appdata');
  const tmp = join(workRoot, 'tmp');
  const gitConfig = join(workRoot, 'gitconfig');
  for (const d of [home, localAppData, appData, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(gitConfig, '[core]\n  autocrlf = false\n[user]\n  name = compat-test\n  email = compat@example.invalid\n');
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function extractRuntimeForCommit(repoDir, commit, destDir) {
  mkdirSync(destDir, { recursive: true });
  let files = [...CORE_RUNTIME_FALLBACK];
  const rfRes = git(repoDir, ['show', `${commit}:runtime/runtime-files.json`], { allowFail: true });
  if (rfRes.status === 0) {
    const parsed = JSON.parse(rfRes.stdout);
    files = [...new Set([...parsed, 'dispatch.mjs', 'runtime-files.json'])];
  } else {
    const osSup = git(repoDir, ['cat-file', '-e', `${commit}:runtime/os-supervisor.mjs`], { allowFail: true });
    if (osSup.status === 0) files.push('os-supervisor.mjs');
  }
  for (const name of files) {
    const res = git(repoDir, ['show', `${commit}:runtime/${name}`], { allowFail: true });
    if (res.status !== 0) {
      if (name === 'runtime-files.json') continue;
      throw new Error(`Missing runtime/${name} at commit ${commit}`);
    }
    writeFileSync(join(destDir, name), res.stdout, 'utf8');
  }
  return destDir;
}

function pushCommitToBare(repoDir, bareDir, commit, branch = 'stable') {
  git(repoDir, ['push', '--force', bareDir, `${commit}:refs/heads/${branch}`]);
}

function commitMockSuiteVersion({ promoterCli, suiteBareDir, suiteWorkDir, env, versionTag, extraSetting, gates = [] }) {
  const draftDir = join(suiteWorkDir, `draft-${versionTag}`);
  const promotedDir = join(suiteWorkDir, `promoted-${versionTag}`);
  rmSync(draftDir, { recursive: true, force: true });
  rmSync(promotedDir, { recursive: true, force: true });
  mkdirSync(join(draftDir, 'apps', 'demo'), { recursive: true });

  writeFileSync(join(draftDir, 'apps', 'demo', 'cli.mjs'), [
    '#!/usr/bin/env node',
    `const VERSION = ${JSON.stringify(versionTag)};`,
    'const args = process.argv.slice(2);',
    'console.log(JSON.stringify({ ok: true, version: VERSION, args }));',
    '',
  ].join('\n'));

  writeFileSync(join(draftDir, 'suite.json'), JSON.stringify({
    schemaVersion: 1,
    suiteId: 'compat-suite',
    rootCommand: 'compat',
    manifestDir: 'manifest',
    configDefaults: {
      demo: {
        settings: { channel: 'stable', suiteVersion: versionTag, ...extraSetting },
      },
    },
    ...(gates.length ? { gates } : {}),
    resources: {
      stateDirs: [{ id: 'compat-cache', path: 'compat-cache', class: 'cache' }],
    },
    apps: [{
      id: 'demo',
      kind: 'command',
      entrypoint: 'apps/demo/cli.mjs',
      commands: ['ping'],
      runtime: 'node',
    }],
  }, null, 2));

  runCmd(process.execPath, [promoterCli, 'promote', draftDir, promotedDir], { cwd: suiteWorkDir, env });

  const checkoutDir = join(suiteWorkDir, 'repo');
  if (!existsSync(join(checkoutDir, '.git'))) {
    mkdirSync(checkoutDir, { recursive: true });
    git(checkoutDir, ['init', '-b', 'stable'], { env });
    git(checkoutDir, ['remote', 'add', 'origin', suiteBareDir], { env });
  }
  // Clear working tree except .git and copy promoted footprint.
  for (const name of ['suite.json', 'manifest', 'apps']) {
    rmSync(join(checkoutDir, name), { recursive: true, force: true });
  }
  cpSync(promotedDir, checkoutDir, { recursive: true });
  git(checkoutDir, ['add', '--all'], { env });
  git(checkoutDir, ['commit', '-m', `Promote compat-suite ${versionTag}`], { env });
  const sha = git(checkoutDir, ['rev-parse', 'HEAD'], { env }).stdout.trim();
  git(checkoutDir, ['push', '--force', 'origin', 'HEAD:refs/heads/stable'], { env });
  return sha;
}

function runDispatchJson(sfRoot, args, env, { allowFail = false } = {}) {
  const dispatch = join(sfRoot, 'bin', 'dispatch.mjs');
  const res = runCmd(process.execPath, [dispatch, ...args], { cwd: sfRoot, env, allowFail });
  if (allowFail) return res;
  const text = (res.stdout || '').trim();
  const lastLine = text.split(/\r?\n/u).filter(Boolean).pop() || '';
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(lastLine);
  }
}

export function runCompatibilityGate(opts) {
  const steps = [];
  const t0 = Date.now();
  let nMinus1;
  let nMinus1Source = 'explicit';
  let n;
  let nPlus1;
  if (opts.bootstrapCandidate) {
    nMinus1 = null;
    nMinus1Source = 'bootstrap-initial-stable';
    n = revParse(opts.repo, opts.bootstrapCandidate);
    nPlus1 = n;
  } else if (opts.resolveFromGit) {
    const resolved = resolveStableChainFromGit(opts.repo, opts.nPlus1 || 'HEAD');
    nMinus1 = resolved.nMinus1;
    nMinus1Source = resolved.nMinus1Source;
    n = resolved.n;
    nPlus1 = resolved.nPlus1;
  } else {
    nMinus1 = revParse(opts.repo, opts.nMinus1);
    n = revParse(opts.repo, opts.n);
    nPlus1 = revParse(opts.repo, opts.nPlus1);
  }

  const workRoot = opts.tempRoot
    ? (mkdirSync(opts.tempRoot, { recursive: true }), mkdtempSync(join(opts.tempRoot, 'sf-stable-compat-')))
    : mkdtempSync(join(tmpdir(), 'sf-stable-compat-'));

  const env = buildIsolatedEnv(workRoot);
  const productBare = join(workRoot, 'product.git');
  const suiteBare = join(workRoot, 'suite.git');
  const suiteWork = join(workRoot, 'suite-work');
  const loadoutDir = join(workRoot, 'loadout-src');
  const sfRoot = join(workRoot, '.aperture', 'switchframe');

  try {
    mkdirSync(productBare, { recursive: true });
    mkdirSync(suiteBare, { recursive: true });
    mkdirSync(suiteWork, { recursive: true });
    mkdirSync(loadoutDir, { recursive: true });
    git(productBare, ['init', '--bare'], { env });
    git(suiteBare, ['init', '--bare'], { env });

    const initialCommit = nMinus1 || n;
    const rtNm1 = extractRuntimeForCommit(opts.repo, initialCommit, join(workRoot, 'rt-n-1'));
    const rtN = extractRuntimeForCommit(opts.repo, n, join(workRoot, 'rt-n'));
    const rtNp1 = extractRuntimeForCommit(opts.repo, nPlus1, join(workRoot, 'rt-n+1'));

    writeFileSync(join(loadoutDir, 'loadout.json'), JSON.stringify({
      format: 1,
      defaults: {
        apps: {
          'compat-suite': {
            demo: { settings: { overrideMarker: 'from-n-minus-1' } },
          },
        },
      },
      machines: {
        'compat-host': {
          suites: [],
          apps: {
            'compat-suite': {
              demo: { settings: { hostMarker: 'compat-host' } },
            },
          },
        },
      },
    }, null, 2));

    function readEffectiveDemoSettings() {
      const ptr = JSON.parse(readFileSync(join(sfRoot, 'loadout', 'current.json'), 'utf8'));
      const snapPath = ptr.path || join(sfRoot, 'loadout', 'v', ptr.snapshotHash, 'effective-loadout.json');
      const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
      return snap?.apps?.['compat-suite']?.demo?.settings || {};
    }

    // Phase 1: Seed state at N-1 (or N directly in single-stable/initial bootstrap mode).
    pushCommitToBare(opts.repo, productBare, initialCommit, 'stable');
    const suiteV1Sha = commitMockSuiteVersion({
      promoterCli: join(rtNm1, 'cli.mjs'),
      suiteBareDir: suiteBare,
      suiteWorkDir: suiteWork,
      env,
      versionTag: 'v1',
      extraSetting: { step: 1 },
      gates: [{ id: 'compat-gate-v1', kind: 'disruptive', title: 'Initial compat gate' }],
    });

    const seedCfgPath = join(workRoot, 'seed-config.json');
    writeFileSync(seedCfgPath, JSON.stringify({
      schemaVersion: 1,
      registerPath: false,
      cadenceMinutes: 30,
      product: { mode: 'git-main', repo: productBare, branch: 'stable' },
      suites: {
        'compat-suite': { mode: 'git-main', repo: suiteBare, branch: 'stable' },
      },
      loadout: {
        machineId: 'compat-host',
        source: { mode: 'local-folder', folder: loadoutDir, file: 'loadout.json' },
        allowedSuites: {},
      },
    }, null, 2));

    runCmd(process.execPath, [
      join(rtNm1, 'cli.mjs'), 'bootstrap', seedCfgPath, '--root', sfRoot, '--no-schedule', '--no-uac',
    ], { cwd: workRoot, env });

    // Reconcile once so active manager transitions from seed snapshot to real git-<initialCommit> slot.
    const recInit = runDispatchJson(sfRoot, ['reconcile'], env);
    // Release v1's initial gate if staged, seeding real completed gate history!
    const gatesNm1 = runDispatchJson(sfRoot, ['gate', 'list'], env);
    if (gatesNm1.pending?.['compat-suite']) {
      runDispatchJson(sfRoot, ['gate', 'release', '--suite', 'compat-suite', '--gate', 'compat-gate-v1'], env);
      runDispatchJson(sfRoot, ['reconcile'], env);
    }
    const curNm1 = JSON.parse(readFileSync(join(sfRoot, 'current-manager.json'), 'utf8'));
    assert.equal(
      curNm1.version,
      `git-${initialCommit.slice(0, 12)}`,
      `Initial active manager version mismatch (reconcile manager result: ${JSON.stringify(recInit.manager)})`,
    );
    const docNm1 = runDispatchJson(sfRoot, ['doctor'], env);
    assert.equal(docNm1.healthy, true, `Initial doctor unhealthy: ${JSON.stringify(docNm1.findings)}`);
    const pingV1 = runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env);
    assert.equal(pingV1.version, 'v1', 'Initial suite-cmd should execute v1');
    assert.equal(readEffectiveDemoSettings().overrideMarker, 'from-n-minus-1');
    assert.equal(readEffectiveDemoSettings().suiteVersion, 'v1');
    assert.ok(existsSync(join(sfRoot, 'applied-ledger.json')), 'Initial manager must create applied-ledger.json');
    steps.push({ phase: nMinus1 ? 'seed-N-1' : 'seed-N-bootstrap', ok: true, source: nMinus1Source, managerVersion: curNm1.version, suiteVersion: 'v1', suiteCommit: suiteV1Sha });

    // Phase 2: Upgrade N-1 -> N (declaring a sequenced gate on v2).
    pushCommitToBare(opts.repo, productBare, n, 'stable');
    const suiteV2Sha = commitMockSuiteVersion({
      promoterCli: join(rtN, 'cli.mjs'),
      suiteBareDir: suiteBare,
      suiteWorkDir: suiteWork,
      env,
      versionTag: 'v2',
      extraSetting: { step: 2 },
      gates: [
        { id: 'compat-gate-v1', kind: 'disruptive', title: 'Initial compat gate' },
        { id: 'compat-gate-v2', kind: 'disruptive', title: 'Approve v2 upgrade' },
      ],
    });
    const recN = runDispatchJson(sfRoot, ['reconcile'], env);
    const curN = JSON.parse(readFileSync(join(sfRoot, 'current-manager.json'), 'utf8'));
    assert.equal(curN.version, `git-${n.slice(0, 12)}`, 'N active manager version mismatch after N-1 -> N upgrade');
    assert.equal(curN.commit, n, 'N active manager commit mismatch');
    if (nMinus1 && nMinus1 !== n) {
      assert.equal(recN.manager?.event, 'updated', `Expected manager updated on N-1 -> N, got ${JSON.stringify(recN.manager)}`);
    }
    // Verify v2 gate is staged as pending, then release it to activate v2 and persist completed gate history!
    const gatesN = runDispatchJson(sfRoot, ['gate', 'list'], env);
    assert.ok(gatesN.pending?.['compat-suite'], 'Expected v2 compat-gate-v2 to be staged pending on N');
    runDispatchJson(sfRoot, ['gate', 'release', '--suite', 'compat-suite', '--gate', 'compat-gate-v2'], env);
    runDispatchJson(sfRoot, ['reconcile'], env);
    const docN = runDispatchJson(sfRoot, ['doctor'], env);
    assert.equal(docN.healthy, true, `N doctor unhealthy: ${JSON.stringify(docN.findings)}`);
    const pingV2 = runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env);
    assert.equal(pingV2.version, 'v2', 'N suite-cmd should execute v2');
    assert.equal(readEffectiveDemoSettings().overrideMarker, 'from-n-minus-1');
    assert.equal(readEffectiveDemoSettings().suiteVersion, 'v2');
    steps.push({ phase: 'upgrade-N-1-to-N', ok: true, managerVersion: curN.version, suiteVersion: 'v2', suiteCommit: suiteV2Sha });

    // Phase 3: Upgrade N -> N+1 (incoming candidate, with a new v3 gate drained via gate export/drain!).
    pushCommitToBare(opts.repo, productBare, nPlus1, 'stable');
    const suiteV3Sha = commitMockSuiteVersion({
      promoterCli: join(rtNp1, 'cli.mjs'),
      suiteBareDir: suiteBare,
      suiteWorkDir: suiteWork,
      env,
      versionTag: 'v3',
      extraSetting: { step: 3 },
      gates: [
        { id: 'compat-gate-v1', kind: 'disruptive', title: 'Initial compat gate' },
        { id: 'compat-gate-v2', kind: 'disruptive', title: 'Approve v2 upgrade' },
        { id: 'compat-gate-v3', kind: 'disruptive', title: 'Approve v3 upgrade' },
      ],
    });
    const recNp1 = runDispatchJson(sfRoot, ['reconcile'], env);
    const curNp1 = JSON.parse(readFileSync(join(sfRoot, 'current-manager.json'), 'utf8'));
    assert.equal(curNp1.version, `git-${nPlus1.slice(0, 12)}`, 'N+1 active manager version mismatch after N -> N+1 upgrade');
    assert.equal(curNp1.commit, nPlus1, 'N+1 active manager commit mismatch');
    if (n !== nPlus1) {
      assert.equal(recNp1.manager?.event, 'updated', `Expected manager updated on N -> N+1, got ${JSON.stringify(recNp1.manager)}`);
      assert.equal(curNp1.previousVersion, `git-${n.slice(0, 12)}`, 'N+1 must record N as previousVersion');
    }
    const gateExpNp1 = runDispatchJson(sfRoot, ['gate', 'export'], env);
    assert.equal(gateExpNp1.schemaVersion, 1);
    assert.equal(gateExpNp1.pendingCount, 1, 'Expected v3 gate pending before drain on N+1');
    assert.equal(gateExpNp1.items[0].gateId, 'compat-gate-v3');
    const drainedNp1 = runDispatchJson(sfRoot, ['gate', 'drain', '--plan-hash', gateExpNp1.planHash], env);
    assert.equal(drainedNp1.event, 'drained');
    runDispatchJson(sfRoot, ['reconcile'], env);

    const stNp1 = runDispatchJson(sfRoot, ['status'], env);
    assert.equal(stNp1.manager?.activeVersion, `git-${nPlus1.slice(0, 12)}`);
    assert.equal(stNp1.health?.overall, 'healthy', `Expected N+1 health.overall=healthy, got ${JSON.stringify(stNp1.health)}`);
    assert.equal(stNp1.health?.manager?.track, 'stable');
    if (n !== nPlus1) {
      assert.equal(stNp1.health?.manager?.rollbackReady, true, 'Default GC must retain verified N slot for manager rollback');
      assert.equal(stNp1.health?.manager?.rollbackTargetVersion, `git-${n.slice(0, 12)}`);
    }
    assert.equal(stNp1.health?.suites?.['compat-suite']?.rollbackReady, true, 'Default GC must retain verified v2 slot for suite rollback');

    const docNp1 = runDispatchJson(sfRoot, ['doctor'], env);
    assert.equal(docNp1.healthy, true, `N+1 doctor unhealthy: ${JSON.stringify(docNp1.findings)}`);
    const ledgerNp1 = runDispatchJson(sfRoot, ['ledger'], env);
    assert.equal(ledgerNp1.schemaVersion, 1);
    const pingV3 = runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env);
    assert.equal(pingV3.version, 'v3', 'N+1 suite-cmd should execute v3');
    assert.equal(readEffectiveDemoSettings().overrideMarker, 'from-n-minus-1');
    assert.equal(readEffectiveDemoSettings().hostMarker, 'compat-host');
    assert.equal(readEffectiveDemoSettings().suiteVersion, 'v3');

    // Verify N+1 suite rollback v3 -> v2 and re-reconcile back to v3.
    const suiteRbNp1 = runDispatchJson(sfRoot, ['rollback', '--suite', 'compat-suite'], env);
    assert.equal(suiteRbNp1.event, 'rolled-back');
    assert.equal(runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env).version, 'v2');
    runDispatchJson(sfRoot, ['reconcile'], env);
    assert.equal(runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env).version, 'v3');

    // Real-world gauntlet on N+1:
    // 1. Execute real shared peer binstub (`compat` / `compat.cmd`) directly as an operator would.
    const peerBinDir = join(workRoot, '.aperture', 'bin');
    const peerStub = join(peerBinDir, process.platform === 'win32' ? 'compat.cmd' : 'compat');
    assert.ok(existsSync(peerStub), `Missing shared peer binstub at ${peerStub}`);
    const peerOut = process.platform === 'win32'
      ? runCmd(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', peerStub, 'ping'], { cwd: workRoot, env }).stdout
      : runCmd(peerStub, ['ping'], { cwd: workRoot, env }).stdout;
    const peerParsed = JSON.parse(peerOut.trim().split(/\r?\n/u).filter(Boolean).pop());
    assert.equal(peerParsed.version, 'v3', 'Shared peer binstub must execute active v3 suite');

    // 2. Exercise live-fleet squawk command when N+1 supports it (checked via cli.mjs capability, never silently skipping real errors!).
    if (readFileSync(join(rtNp1, 'cli.mjs'), 'utf8').includes("command === 'squawk'")) {
      const sqList = runDispatchJson(sfRoot, ['squawk', '--list'], env);
      assert.equal(sqList.schemaVersion, 1);
      const sqRec = runDispatchJson(sfRoot, ['squawk', '--reason', 'gauntlet-probe-squawk', '--severity', 'block'], env);
      assert.equal(sqRec.event, 'squawk-recorded');
      const stSquawk = runDispatchJson(sfRoot, ['status'], env);
      assert.equal(stSquawk.health?.squawk?.squawking, true);
      assert.equal(stSquawk.health?.squawk?.severity, 'block');
      const sqClr = runDispatchJson(sfRoot, ['squawk', '--clear'], env);
      assert.equal(sqClr.event, 'squawks-cleared');
      assert.equal(runDispatchJson(sfRoot, ['status'], env).health?.squawk?.squawking, false);
    }

    // 3. Boot a real live Supervisor process on N+1, verify IPC `service ping` & `doctor().supervisor.pipeOk`, and confirm clean exit on shutdown!
    const supChild = spawn(process.execPath, [
      join(sfRoot, 'bin', 'dispatch.mjs'), 'supervisor', '--local-only', '--skip-initial-reconcile',
    ], { cwd: sfRoot, env, stdio: 'ignore', windowsHide: true });
    let supExited = false;
    let supExitCode = null;
    supChild.on('exit', code => { supExited = true; supExitCode = code; });
    try {
      let pingOk = false;
      const pingDeadline = Date.now() + 15_000;
      while (Date.now() < pingDeadline) {
        const pRes = runDispatchJson(sfRoot, ['service', 'ping'], env, { allowFail: true });
        if (pRes.status === 0 && (pRes.stdout || '').includes('"ok":true')) {
          pingOk = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
      assert.equal(pingOk, true, 'Live Supervisor IPC pipe did not respond to service ping within 15s');
      const docLiveSup = runDispatchJson(sfRoot, ['doctor'], env);
      assert.equal(docLiveSup.healthy, true);
      assert.equal(docLiveSup.supervisor?.pipeOk, true, 'doctor must observe live Supervisor pipeOk=true');
      const sdRes = runDispatchJson(sfRoot, ['service', 'shutdown'], env, { allowFail: true });
      assert.equal(sdRes.status, 0, 'Live Supervisor service shutdown failed');
      // Wait for clean Supervisor process exit instead of relying solely on CLI exit code.
      const exitDeadline = Date.now() + 10_000;
      while (!supExited && Date.now() < exitDeadline) {
        const probe = runDispatchJson(sfRoot, ['service', 'ping'], env, { allowFail: true });
        if (probe.status !== 0) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
      assert.notEqual(runDispatchJson(sfRoot, ['service', 'ping'], env, { allowFail: true }).status, 0, 'Supervisor pipe must close cleanly after service shutdown');
      if (supExited && supExitCode !== null) {
        assert.equal(supExitCode, 0, `Supervisor exited with non-zero code ${supExitCode}`);
      }
    } finally {
      try { supChild.kill(); } catch {}
    }

    steps.push({ phase: 'upgrade-N-to-N+1', ok: true, managerVersion: curNp1.version, suiteVersion: 'v3', suiteCommit: suiteV3Sha });

    // Phase 4: Roll back N+1 -> N while upstream product.git STILL advertises N+1, proving rollbackHold
    // prevents even an older retained manager (N) from bouncing back onto N+1 on its next reconcile!
    git(join(suiteWork, 'repo'), ['push', '--force', 'origin', `${suiteV2Sha}:refs/heads/stable`], { env });

    let mgrRb = null;
    if (n !== nPlus1) {
      mgrRb = runDispatchJson(sfRoot, ['rollback', '--manager', '--slot', `git-${n.slice(0, 12)}`], env);
      assert.equal(mgrRb.event, 'rolled-back', `Manager rollback failed: ${JSON.stringify(mgrRb)}`);
      assert.equal(mgrRb.version, `git-${n.slice(0, 12)}`);
    }
    const curBackN = JSON.parse(readFileSync(join(sfRoot, 'current-manager.json'), 'utf8'));
    assert.equal(curBackN.version, `git-${n.slice(0, 12)}`, 'current-manager.json must point back to N after rollback');

    const scBackN = runDispatchJson(sfRoot, ['self-check'], env);
    assert.equal(scBackN.event, 'self-check-ok', 'N self-check failed on state written by N+1');
    const stBackN = runDispatchJson(sfRoot, ['status'], env);
    assert.equal(stBackN.manager?.activeVersion, `git-${n.slice(0, 12)}`);
    const docBackN = runDispatchJson(sfRoot, ['doctor'], env);
    assert.equal(docBackN.healthy, true, `N doctor unhealthy after rollback from N+1: ${JSON.stringify(docBackN.findings)}`);
    const ledgerBackN = runDispatchJson(sfRoot, ['ledger'], env);
    assert.equal(ledgerBackN.schemaVersion, 1);
    const gatesBackN = runDispatchJson(sfRoot, ['gate', 'list'], env);
    assert.ok(gatesBackN.completed?.['compat-suite:compat-gate-v2'], 'Completed gate history from N must survive N+1 -> N rollback');
    assert.ok(gatesBackN.completed?.['compat-suite:compat-gate-v3'], 'Completed gate history from N+1 must survive rollback cleanly');

    const suiteRbBackN = runDispatchJson(sfRoot, ['rollback', '--suite', 'compat-suite'], env);
    assert.equal(suiteRbBackN.event, 'rolled-back');
    const pingBackV2 = runDispatchJson(sfRoot, ['suite-cmd', '--suite', 'compat-suite', '--', 'ping'], env);
    assert.equal(pingBackV2.version, 'v2', 'N must execute v2 cleanly after suite rollback');
    assert.equal(readEffectiveDemoSettings().overrideMarker, 'from-n-minus-1');
    assert.equal(readEffectiveDemoSettings().suiteVersion, 'v2');

    function assertReconcileClean(rec, label) {
      assert.notEqual(rec.manager?.event, 'rejected', `${label} rejected manager: ${JSON.stringify(rec.manager)}`);
      assert.notEqual(rec.loadout?.event, 'rejected', `${label} rejected loadout: ${JSON.stringify(rec.loadout)}`);
      assert.notEqual(rec.effectiveLoadout?.event, 'error', `${label} effectiveLoadout error: ${JSON.stringify(rec.effectiveLoadout)}`);
      assert.ok(!rec.effectiveLoadout?.localOverridesError, `${label} localOverridesError: ${JSON.stringify(rec.effectiveLoadout)}`);
      assert.notEqual(rec.ledger?.event, 'ledger-error', `${label} ledger error: ${JSON.stringify(rec.ledger)}`);
      for (const [sid, sres] of Object.entries(rec.suites || {})) {
        assert.notEqual(sres?.event, 'rejected', `${label} rejected suite ${sid}: ${JSON.stringify(sres)}`);
      }
    }

    // Run N reconcile with upstream product.git STILL at N+1: rollback hold must keep manager at N!
    const recBackN = runDispatchJson(sfRoot, ['reconcile'], env);
    assertReconcileClean(recBackN, 'rollback-N reconcile');
    assert.equal(JSON.parse(readFileSync(join(sfRoot, 'current-manager.json'), 'utf8')).version, `git-${n.slice(0, 12)}`, 'Rolled-back N must NOT bounce back to N+1 while upstream still advertises N+1');
    // Verify hold release works even after rolling back to an older CLI via the recorded releaseHoldCommand!
    if (mgrRb?.releaseHoldCommand) {
      const [exe, ...cmdArgs] = mgrRb.releaseHoldCommand;
      const relRes = JSON.parse(runCmd(exe, cmdArgs, { cwd: sfRoot, env }).stdout.trim());
      assert.equal(relRes.event, 'hold-released', `releaseHoldCommand failed: ${JSON.stringify(relRes)}`);
      assert.ok(JSON.parse(readFileSync(join(sfRoot, 'config.json'), 'utf8')).product, 'config.json.product must be restored after hold release');
    }
    const docAfterRecN = runDispatchJson(sfRoot, ['doctor'], env);
    assert.equal(docAfterRecN.healthy, true, `N doctor unhealthy after reconcile: ${JSON.stringify(docAfterRecN.findings)}`);
    steps.push({ phase: 'rollback-N+1-to-N', ok: true, managerVersion: curBackN.version, suiteVersion: 'v2' });

    // Phase 5: Fail-closed negative check — verify N rejects breaking schemaVersion 99 written by a hypothetical incompatible N+1.
    const negRoot = join(workRoot, '.aperture', 'switchframe-neg');
    cpSync(sfRoot, negRoot, { recursive: true });
    const negLedger = JSON.parse(readFileSync(join(negRoot, 'applied-ledger.json'), 'utf8'));
    negLedger.schemaVersion = 99;
    writeFileSync(join(negRoot, 'applied-ledger.json'), `${JSON.stringify(negLedger, null, 2)}\n`);
    const negRes = runDispatchJson(negRoot, ['reconcile'], env, { allowFail: true });
    assert.notEqual(negRes.status, 0, 'N must fail closed on unsupported schemaVersion 99');
    assert.match(`${negRes.stderr}\n${negRes.stdout}`, /Unsupported schemaVersion 99/u);
    steps.push({ phase: 'fail-closed-schema-check', ok: true });

    return {
      ok: true,
      durationMs: Date.now() - t0,
      commits: { nMinus1, nMinus1Source, n, nPlus1 },
      steps,
    };
  } finally {
    if (!opts.keepTemp) {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.resolveFromGit && !opts.bootstrapCandidate && (!opts.nMinus1 || !opts.n || !opts.nPlus1)) {
    console.error('Usage: node tools/verify-stable-compat.mjs (--resolve-from-git [--n-plus-1 <ref>] | --bootstrap-candidate <ref> | --n-minus-1 <ref> --n <ref> --n-plus-1 <ref>) [--repo <dir>] [--temp-root <dir>] [--json]');
    process.exit(2);
  }
  const result = runCompatibilityGate(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const nm1Label = result.commits.nMinus1 ? `${result.commits.nMinus1.slice(0, 12)} [${result.commits.nMinus1Source}]` : `(none: ${result.commits.nMinus1Source})`;
    console.log(`Switchframe stable compatibility gate PASSED (${result.durationMs} ms)`);
    console.log(`  N-1: ${nm1Label} -> N: ${result.commits.n.slice(0, 12)} -> N+1: ${result.commits.nPlus1.slice(0, 12)} -> rollback N: OK`);
    for (const s of result.steps) {
      console.log(`  [PASS] ${s.phase}${s.managerVersion ? ` (${s.managerVersion})` : ''}`);
    }
  }
}
