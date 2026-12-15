import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RUNTIME_FILES } from './manager.mjs';
import { digest, readJson } from './store.mjs';

const GIT_EXE = 'C:\\Program Files\\Git\\cmd\\git.exe';
const RUNTIME_DIR = fileURLToPath(new URL('.', import.meta.url));
const CLI = join(RUNTIME_DIR, 'cli.mjs');

function runGit(cwd, ...args) {
  return execFileSync(GIT_EXE, ['--no-pager', '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
    '-c', 'user.name=PilotTest', '-c', 'user.email=pilot@example.invalid', ...args], {
    cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000,
  }).trim();
}

function initRepo(dir, branch = 'main') {
  mkdirSync(dir, { recursive: true });
  runGit(dir, 'init', '--quiet', '--template=', '-b', branch);
  return dir;
}

function commitFiles(dir, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  runGit(dir, 'add', '--all');
  runGit(dir, 'commit', '--quiet', '-m', message);
  return runGit(dir, 'rev-parse', 'HEAD');
}

function runNode(script, args, cwd) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: 45000,
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0, `${script} ${args.join(' ')} failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

function queryHttp(port) {
  return new Promise((resolve, reject) => {
    const req = httpGet(`http://127.0.0.1:${port}/`, res => {
      let body = '';
      res.setEncoding('utf8').on('data', d => { body += d; }).on('end', () => resolve(JSON.parse(body)));
    });
    req.once('error', reject);
    req.setTimeout(3000, () => { req.destroy(new Error('HTTP query timeout')); });
  });
}

function stamp(path) {
  const st = statSync(path, { bigint: true });
  return `${st.ino}:${st.mtimeNs}:${digest(readFileSync(path))}`;
}

async function exercise(root) {
  const productRepo = initRepo(join(root, 'product-repo'));
  const suiteRepo = initRepo(join(root, 'suite-repo'));
  const pinRepo = initRepo(join(root, 'pin-repo'));
  const localFolder = join(root, 'local-footprint');
  const draftDir = join(root, 'draft');
  mkdirSync(localFolder, { recursive: true });
  mkdirSync(draftDir, { recursive: true });

  // Commit Product v1 into product-repo/runtime/*
  const v1Files = {};
  for (const name of RUNTIME_FILES) v1Files[`runtime/${name}`] = readFileSync(join(RUNTIME_DIR, name));
  const prodV1 = commitFiles(productRepo, v1Files, 'Product v1');

  // Commit Suite A into suite-repo/main and pin-repo/main
  const suiteA = commitFiles(suiteRepo, { 'catalog.json': JSON.stringify({ items: ['Alpha-1'] }) }, 'Suite A');
  commitFiles(pinRepo, { 'suite-commit.txt': `${suiteA}\n` }, 'Pin A');

  // Seed local-folder with initial footprint L1
  writeFileSync(join(localFolder, 'catalog.json'), JSON.stringify({ items: ['Local-1'] }));

  const installRoot = join(root, 'switchframe-install');
  const taskName = `Aperture-Switchframe-Test-${Date.now().toString(36)}`;
  const configPath = join(root, 'pilot-config.json');
  writeFileSync(configPath, JSON.stringify({
    product: { mode: 'git-main', repo: productRepo, branch: 'main' },
    suites: {
      'main-suite': { mode: 'git-main', repo: suiteRepo, branch: 'main' },
      'pinned-suite': { mode: 'git-pin', repo: suiteRepo, pin: { repo: pinRepo, branch: 'main', file: 'suite-commit.txt' } },
      'dev-suite': { mode: 'local-dev', repo: suiteRepo, lane: 'dev' },
      'folder-suite': { mode: 'local-folder', folder: localFolder },
    },
    cadenceMinutes: 60,
    taskName,
    taskMode: 'reconcile',
  }, null, 2));

  let appChild = null;
  try {
    // 1. One-time bootstrap WITH real Windows Scheduled Task registration
    const boot = runNode(CLI, ['bootstrap', configPath, '--root', installRoot], root);
    assert.equal(boot.event, 'bootstrapped');
    assert.equal(boot.schedule.registered, true);
    assert.equal(boot.schedule.taskName, taskName);
    const v1ManagerId = boot.managerVersion;
    assert.equal(v1ManagerId, `git-${prodV1.slice(0, 12)}`);
    assert.equal(boot.reconcile.suites['main-suite'].commit, suiteA, JSON.stringify(boot.reconcile.suites['main-suite']));
    assert.equal(boot.reconcile.suites['pinned-suite'].commit, suiteA, JSON.stringify(boot.reconcile.suites['pinned-suite']));
    assert.equal(boot.reconcile.suites['dev-suite'].event, 'awaiting-footprint');
    assert.equal(boot.reconcile.suites['folder-suite'].event, 'updated');

    const dispatch = join(installRoot, 'bin', 'dispatch.mjs');
    const entryPs1 = join(installRoot, 'bin', 'switchframe.ps1');
    const mainSuiteRoot = boot.suiteRoots['main-suite'];
    assert.equal(mainSuiteRoot.startsWith(installRoot), false, 'Managed suite must live outside switchframe folder');
    const mainStubPs1 = join(mainSuiteRoot, 'bin', 'main-suite.ps1');
    const v1SlotManifest = join(installRoot, 'versions', v1ManagerId, 'manifest.json');
    const entryStamp = stamp(entryPs1);
    const stubStamp = stamp(mainStubPs1);
    const v1Stamp = stamp(v1SlotManifest);

    // Start a resident serving app for main-suite (invoked once; must auto-switch with zero prodding)
    appChild = spawn(process.execPath, [dispatch, 'serve-app', '--suite', 'main-suite', '--interval-ms', '50', '--heartbeat-ms', '200', '--max-lifetime-ms', '180000'], {
      cwd: installRoot, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let appErr = '';
    appChild.stderr.setEncoding('utf8').on('data', s => { appErr += s; });
    appChild.once('close', (code, sig) => { appErr += `\n[exit ${code}/${sig}]`; });
    const appReady = await new Promise((resolve, reject) => {
      const rl = createInterface({ input: appChild.stdout });
      rl.once('line', line => { rl.close(); resolve(JSON.parse(line)); });
      appChild.once('error', reject);
      appChild.once('close', code => reject(new Error(`App exited early (${code}): ${appErr}`)));
    });

    const liveA = await queryHttp(appReady.port).catch(e => { throw new Error(`liveA failed (${e.message}), appErr=${appErr}, exit=${appChild.exitCode}`); });
    assert.deepEqual(liveA.items, ['Alpha-1']);
    assert.equal(liveA.commit, suiteA);

    // 2. Advance suite `main` to B -> main-suite auto-updates; pinned-suite STAYS on A; dev-suite & folder-suite untouched!
    const suiteB = commitFiles(suiteRepo, { 'catalog.json': JSON.stringify({ items: ['Beta-2'] }) }, 'Suite B');
    const r1 = runNode(dispatch, ['reconcile'], installRoot);
    assert.equal(r1.suites['main-suite'].event, 'updated');
    assert.equal(r1.suites['main-suite'].commit, suiteB);
    assert.equal(r1.suites['pinned-suite'].event, 'unchanged');
    assert.equal(r1.suites['pinned-suite'].commit, suiteA);
    assert.equal(r1.suites['dev-suite'].event, 'awaiting-footprint');
    assert.equal(r1.suites['folder-suite'].event, 'unchanged');

    // Wait for already-running app to switch over automatically (no prodding!)
    const t0 = performance.now();
    let liveB;
    while (performance.now() - t0 < 5000) {
      liveB = await queryHttp(appReady.port).catch(e => { throw new Error(`liveB failed (${e.message}), exit=${appChild.exitCode}, appErr=${appErr}`); });
      if (liveB.commit === suiteB) break;
      await sleep(50);
    }
    assert.equal(liveB.commit, suiteB, 'Resident app did not auto-switch to B');
    assert.deepEqual(liveB.items, ['Beta-2']);
    assert.equal(liveB.pid, liveA.pid);

    // Outer stub cutover check via unchanged main-suite.ps1
    const stubOut = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', mainStubPs1], {
      windowsHide: true, encoding: 'utf8', timeout: 15000,
    });
    const stubJson = JSON.parse(stubOut.trim());
    assert.equal(stubJson.commit, suiteB);
    assert.deepEqual(stubJson.items, ['Beta-2']);

    // 3. Product self-update: promote Product v2 into product-repo/main, plus Suite C!
    // Verify Switchframe installs v2 into a new immutable slot, runs self-check, switches current-manager.json,
    // and hands off immediately so v2 is the manager that installs Suite C!
    const v2Files = { ...v1Files };
    v2Files['runtime/cli.mjs'] = Buffer.concat([v1Files['runtime/cli.mjs'], Buffer.from('\n// Product v2 release marker\n')]);
    const prodV2 = commitFiles(productRepo, v2Files, 'Product v2');
    const expectedV2Id = `git-${prodV2.slice(0, 12)}`;
    const suiteC = commitFiles(suiteRepo, { 'catalog.json': JSON.stringify({ items: ['Cedar-3'] }) }, 'Suite C');

    const r2 = runNode(dispatch, ['reconcile'], installRoot);
    assert.equal(r2.manager.event, 'updated');
    assert.equal(r2.manager.previousVersion, v1ManagerId);
    assert.equal(r2.manager.activeVersion, expectedV2Id);
    assert.equal(r2.suites['main-suite'].event, 'updated');
    assert.equal(r2.suites['main-suite'].commit, suiteC);
    assert.equal(r2.suites['main-suite'].installedByManager, expectedV2Id, 'New manager v2 must perform the suite update');
    assert.equal(r2.suites['pinned-suite'].commit, suiteA, 'Pinned suite must STILL remain at A');

    // 4. Move the independent pin to C, promote a multi-file footprint into dev-suite staging, and rev localFolder
    commitFiles(pinRepo, { 'suite-commit.txt': `${suiteC}\n` }, 'Pin C');
    writeFileSync(join(draftDir, 'suite-files.json'), JSON.stringify(['shared', 'app']));
    writeFileSync(join(draftDir, 'shared.json'), JSON.stringify({ items: ['DevShared'] }));
    writeFileSync(join(draftDir, 'app.json'), JSON.stringify({ items: ['DevApp'] }));
    const devStaging = boot.stagingFolders['dev-suite'];
    const promo = runNode(dispatch, ['promote', draftDir, devStaging], installRoot);
    assert.equal(promo.format, 'catalog-set-v1');
    writeFileSync(join(localFolder, 'catalog.json'), JSON.stringify({ items: ['Local-2'] }));

    const r3 = runNode(dispatch, ['reconcile'], installRoot);
    assert.equal(r3.suites['pinned-suite'].event, 'updated');
    assert.equal(r3.suites['pinned-suite'].commit, suiteC);
    assert.equal(r3.suites['dev-suite'].event, 'updated');
    assert.equal(r3.suites['folder-suite'].event, 'updated');

    // 5. Reject bad suite release without harming C, then verify passive status --json
    commitFiles(suiteRepo, { 'catalog.json': JSON.stringify({ items: [12345] }) }, 'Bad Suite');
    const rBad = runNode(dispatch, ['reconcile'], installRoot);
    assert.equal(rBad.suites['main-suite'].event, 'rejected');

    // Wait briefly so resident app shows C
    const t1 = performance.now();
    let liveC;
    while (performance.now() - t1 < 5000) {
      liveC = await queryHttp(appReady.port).catch(e => { throw new Error(`liveC failed (${e.message}), exit=${appChild.exitCode}, appErr=${appErr}`); });
      if (liveC.commit === suiteC) break;
      await sleep(50);
    }
    assert.equal(liveC.commit, suiteC);

    // Passive read-only status check
    const st = runNode(dispatch, ['status'], installRoot);
    assert.equal(st.manager.activeVersion, expectedV2Id);
    assert.equal(st.suites['main-suite'].installed.commit, suiteC);
    assert.equal(st.suites['main-suite'].serving.alive, true);
    assert.equal(st.suites['main-suite'].serving.servingRevision, st.suites['main-suite'].installed.revision);
    assert.deepEqual(st.suites['pinned-suite'].installed.items, ['Cedar-3']);
    assert.deepEqual(st.suites['dev-suite'].installed.items, ['app:DevApp', 'shared:DevShared']);
    assert.deepEqual(st.suites['folder-suite'].installed.items, ['Local-2']);

    // Verify stable stubs & prior immutable v1 manager slot were NEVER edited
    assert.equal(stamp(entryPs1), entryStamp, 'Stable entry was unexpectedly modified');
    assert.equal(stamp(mainStubPs1), stubStamp, 'Stable suite stub was unexpectedly modified');
    assert.equal(stamp(v1SlotManifest), v1Stamp, 'Immutable v1 manager slot was unexpectedly modified');

    // Verify Windows Scheduled Task actually runs reconcile cleanly without error and updates state.json
    const beforeTaskState = readJson(join(installRoot, 'state.json')).checkedAt;
    const taskStart = performance.now();
    execFileSync('schtasks.exe', ['/Run', '/TN', taskName], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    let taskState = 'Running';
    let lastResult = null;
    while (performance.now() - taskStart < 60000) {
      await sleep(300);
      const q = execFileSync('schtasks.exe', ['/Query', '/TN', taskName, '/FO', 'LIST', '/V'], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
      const sm = /^Status:\s+(.+)$/mu.exec(q);
      const lm = /^Last Result:\s+(.+)$/mu.exec(q);
      taskState = sm ? sm[1].trim() : '';
      lastResult = lm ? Number(lm[1].trim()) : null;
      const curAt = readJson(join(installRoot, 'state.json')).checkedAt;
      if (taskState !== 'Running' && curAt !== beforeTaskState) break;
    }
    const taskMs = Math.ceil(performance.now() - taskStart);
    assert.equal(taskState, 'Ready', `Scheduled task did not finish in ${taskMs}ms: ${taskState} (lastResult=${lastResult})`);
    assert.equal(lastResult, 0, `Scheduled task failed with code ${lastResult}`);
    const afterTaskState = readJson(join(installRoot, 'state.json')).checkedAt;
    assert.notEqual(afterTaskState, beforeTaskState, 'Scheduled task did not execute a new reconcile cycle');

    // Verify start-app registers a Windows Scheduled Task for a resident app, starts it headless,
    // and produces a live serving heartbeat without keeping the caller alive.
    const appTaskRes = runNode(dispatch, ['start-app', '--suite', 'pinned-suite'], installRoot);
    assert.equal(appTaskRes.started, true);
    const t2 = performance.now();
    let pinStatus;
    while (performance.now() - t2 < 15000) {
      await sleep(500);
      pinStatus = runNode(dispatch, ['status'], installRoot).suites['pinned-suite'];
      if (pinStatus.serving?.alive && pinStatus.serving?.servingRevision === pinStatus.installed.revision) break;
    }
    assert.equal(pinStatus.serving?.alive, true, 'Scheduled-task resident app did not report alive');
    assert.equal(pinStatus.serving?.servingRevision, pinStatus.installed.revision);

    console.log(JSON.stringify({
      passed: true,
      managerTransition: `${v1ManagerId} -> ${expectedV2Id}`,
      policiesVerified: ['git-main', 'git-pin', 'local-dev (multi-file)', 'local-folder'],
      residentAppAutoSwitch: true,
      scheduledResidentAppAlive: true,
      outerStubCutover: true,
      scheduledTaskExit: lastResult,
      scheduledTaskMs: taskMs,
      immutableSlotsAndStubsUnchanged: true,
    }));
  } finally {
    if (appChild && appChild.exitCode === null) {
      const appExit = new Promise(r => appChild.once('close', r));
      try { appChild.kill(); } catch { /* Already exited. */ }
      await Promise.race([appExit, sleep(2000)]);
    }
    if (existsSync(installRoot)) {
      const un = runNode(CLI, ['uninstall', '--root', installRoot, '--remove-files', '--remove-suites'], root);
      assert.equal(existsSync(installRoot), false, 'Install root was not cleanly removed');
    }
  }
}

const [parent, ...extra] = process.argv.slice(2);
assert.ok(parent && !extra.length && isAbsolute(parent) && !/^[\\/]{2}/u.test(parent), 'Usage: node test-pilot-runtime.mjs ABSOLUTE_PRIVATE_PARENT');
const root = mkdtempSync(join(parent, 'sf-pilot-rt-'));
try { await exercise(root); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
