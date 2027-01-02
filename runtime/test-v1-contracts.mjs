import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { currentPlatform, digest, isProcessAlive, readJson } from './store.mjs';

const RUNTIME_DIR = fileURLToPath(new URL('.', import.meta.url));
const CLI = join(RUNTIME_DIR, 'cli.mjs');

function runNode(script, args, cwd, env = process.env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`Timeout running ${script} ${args.join(' ')}: ${stderr}`));
    }, 60_000);
    child.once('error', err => { clearTimeout(timer); rejectPromise(err); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`${script} ${args.join(' ')} failed (${code}): ${stderr}\nstdout: ${stdout}`));
        return;
      }
      try { resolvePromise(JSON.parse(stdout.trim())); }
      catch (err) { rejectPromise(new Error(`Invalid JSON from ${args.join(' ')}: ${stdout}\n${err.message}`)); }
    });
  });
}

// Minimal deterministic USTAR .tgz builder for locked host archive footprints.
function buildArchiveTgz(files) {
  const blocks = [];
  for (const [name, contentStr] of Object.entries(files)) {
    const content = Buffer.from(contentStr, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    const pad = (512 - (content.length % 512)) % 512;
    blocks.push(content);
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeSuiteDraft(draftDir, {
  version,
  platform,
  auxPkg,
  jsPkg,
  auxGreeting,
  jsGreeting,
  diffMarkerFile = null,
}) {
  rmSync(draftDir, { recursive: true, force: true });
  mkdirSync(join(draftDir, 'manifest', 'envs'), { recursive: true });
  mkdirSync(join(draftDir, 'apps', 'aux-app'), { recursive: true });
  mkdirSync(join(draftDir, 'apps', 'js-app'), { recursive: true });

  const apps = [
    { id: 'aux-cli', kind: 'command', runtime: 'node', environment: 'aux-env', entrypoint: 'apps/aux-app/cli.mjs', commands: ['aux-demo'] },
    { id: 'js-cli', kind: 'command', runtime: 'node', environment: 'js-env', entrypoint: 'apps/js-app/cli.mjs', commands: ['js-demo'] },
    { id: 'js-svc', kind: 'service', runtime: 'node', environment: 'js-env', entrypoint: 'apps/js-app/service.mjs', service: { switchoverMode: 'peer-restart', drainGraceSec: 5 } },
    { id: 'aux-svc', kind: 'service', runtime: 'node', environment: 'aux-env', entrypoint: 'apps/aux-app/service.mjs', service: { switchoverMode: 'peer-restart', drainGraceSec: 5 } },
  ];
  if (diffMarkerFile) {
    apps.push({
      id: 'slot-diff-job',
      kind: 'job',
      runtime: 'node',
      entrypoint: 'apps/js-app/slot-diff-job.mjs',
      job: { intervalSec: 3600, onSlotChange: 'self', timeoutSec: 30 },
    });
  }

  // Compact top-level suite.json (< 5 KB!) with locked archive assets split under manifest/
  writeFileSync(join(draftDir, 'suite.json'), JSON.stringify({
    schemaVersion: 1,
    suiteId: 'multi-demo',
    manifestDir: 'manifest',
    release: { version },
    budgets: { maxFileCount: 500 },
    apps,
  }, null, 2));

  writeFileSync(join(draftDir, 'manifest', 'runtimes.json'), JSON.stringify({
    node: { kind: 'node', version: process.versions.node },
  }, null, 2));

  writeFileSync(join(draftDir, 'manifest', 'envs', `aux-env.${platform}.json`), JSON.stringify({
    kind: 'archive',
    platform,
    runtime: 'node',
    packages: [auxPkg],
  }, null, 2));

  writeFileSync(join(draftDir, 'manifest', 'envs', `js-env.${platform}.json`), JSON.stringify({
    kind: 'archive',
    platform,
    runtime: 'node',
    packages: [jsPkg],
  }, null, 2));

  const makeCliCode = (appId, greeting) => `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
let envDir = null;
const extra = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--env-dir' && args[i + 1]) { envDir = args[++i]; }
  else if (args[i].startsWith('--') && ['--slot-dir','--data-dir','--runtime-dir','--selection-file','--generation','--loadout-file'].includes(args[i])) { i++; }
  else extra.push(args[i]);
}
const meta = JSON.parse(readFileSync(join(envDir, 'archive', 'meta.json'), 'utf8'));
const leaked = Object.keys(process.env).filter(k => /^(SSH_|COPILOT_|SWITCHFRAME_)/u.test(k) || ['VIRTUAL_ENV', 'PYTHONPATH', 'NODE_OPTIONS', 'NODE_PATH'].includes(k));
console.log(JSON.stringify({
  app: '${appId}',
  version: '${version}',
  greeting: '${greeting}',
  pkg: meta.label,
  leakedEnv: leaked,
  programData: process.env.ProgramData || null,
  argv: extra,
}));
`.trimStart();

  const makeSvcCode = appId => `
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const map = {};
for (let i = 2; i < process.argv.length; i += 2) map[process.argv[i]] = process.argv[i + 1];
const gen = Number(map['--generation']);
const rtDir = map['--runtime-dir'];
const selFile = map['--selection-file'];
const envDir = map['--env-dir'];
const meta = JSON.parse(readFileSync(join(envDir, 'archive', 'meta.json'), 'utf8'));
const peersDir = join(rtDir, 'peers');
mkdirSync(peersDir, { recursive: true });
const peerPath = join(peersDir, \`${appId}-gen\${gen}.json\`);
const leaked = Object.keys(process.env).filter(k => /^(SSH_|COPILOT_|SWITCHFRAME_)/u.test(k) || ['VIRTUAL_ENV', 'PYTHONPATH', 'NODE_OPTIONS', 'NODE_PATH'].includes(k));

function writePeer(status) {
  const tmp = \`\${peerPath}.tmp.\${process.pid}\`;
  writeFileSync(tmp, JSON.stringify({
    appId: '${appId}',
    generation: gen,
    version: '${version}',
    pkg: meta.label,
    pid: process.pid,
    status,
    leakedEnv: leaked,
    observedAt: new Date().toISOString(),
  }));
  renameSync(tmp, peerPath);
}

writePeer('ready');
const timer = setInterval(() => {
  try {
    const cur = JSON.parse(readFileSync(selFile, 'utf8'));
    if (Number(cur.generation) !== gen) {
      writePeer('retired');
      clearInterval(timer);
      process.exit(0);
    }
  } catch {}
}, 80);
setTimeout(() => { clearInterval(timer); writePeer('retired'); process.exit(0); }, 60_000).unref();
`.trimStart();

  writeFileSync(join(draftDir, 'apps', 'aux-app', 'cli.mjs'), makeCliCode('aux-cli', auxGreeting));
  writeFileSync(join(draftDir, 'apps', 'aux-app', 'service.mjs'), makeSvcCode('aux-svc'));
  writeFileSync(join(draftDir, 'apps', 'js-app', 'cli.mjs'), makeCliCode('js-cli', jsGreeting));
  writeFileSync(join(draftDir, 'apps', 'js-app', 'service.mjs'), makeSvcCode('js-svc'));
  if (diffMarkerFile) {
    writeFileSync(join(draftDir, 'apps', 'js-app', 'slot-diff-job.mjs'), `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(diffMarkerFile)}, JSON.stringify({
  version: ${JSON.stringify(version)},
  trigger: process.env.SWITCHFRAME_TRIGGER || null,
  diffSuite: process.env.SWITCHFRAME_DIFF_SUITE || null,
  diffRevision: process.env.SWITCHFRAME_DIFF_REVISION || null,
  prevRevision: process.env.SWITCHFRAME_DIFF_PREVIOUS_REVISION || null,
}) + '\\n');
`.trimStart());
  }
}

async function exercise(root) {
  const platform = currentPlatform();
  const localCacheDir = join(root, 'shared-readonly-cache');
  const simReleaseDir = join(root, 'simulated-releases');
  const httpServeDir = join(root, 'artifact-server');
  const draftDir = join(root, 'suite-draft');
  const stagingDir = join(root, 'suite-staging');
  mkdirSync(localCacheDir, { recursive: true });
  mkdirSync(simReleaseDir, { recursive: true });
  mkdirSync(httpServeDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });

  // Build locked host archive footprints (local cache v1/v2 + HTTP v1 + simulated gh-release v2).
  const auxV1Name = 'aperture-aux-1.0.0.tgz';
  const auxV1Bytes = buildArchiveTgz({ 'meta.json': JSON.stringify({ label: 'aux-archive-1.0.0' }) });
  writeFileSync(join(localCacheDir, auxV1Name), auxV1Bytes);
  const auxV1Sha = digest(auxV1Bytes);

  const auxV2Name = 'aperture-aux-2.0.0.tgz';
  const auxV2Bytes = buildArchiveTgz({ 'meta.json': JSON.stringify({ label: 'aux-archive-2.0.0' }) });
  writeFileSync(join(localCacheDir, auxV2Name), auxV2Bytes);
  const auxV2Sha = digest(auxV2Bytes);

  const jsV1Name = 'aperture-js-1.0.0.tgz';
  const jsV1Bytes = buildArchiveTgz({ 'meta.json': JSON.stringify({ label: 'js-archive-1.0.0' }) });
  const jsV1Sha = digest(jsV1Bytes);
  writeFileSync(join(httpServeDir, jsV1Name), jsV1Bytes);

  const jsV2SimName = 'aperture-js-2.0.0.tgz';
  const jsV2SimBytes = buildArchiveTgz({ 'meta.json': JSON.stringify({ label: 'js-archive-2.0.0-sim-release' }) });
  const jsV2SimSha = digest(jsV2SimBytes);

  // Start local loopback HTTP artifact server for the locked archive download test.
  const artifactServer = createServer((req, res) => {
    const file = join(httpServeDir, req.url.replace(/^\/+/u, ''));
    if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise(r => artifactServer.listen(0, '127.0.0.1', r));
  const httpPort = artifactServer.address().port;

  const installRoot = join(root, 'sf-root');
  const configPath = join(root, 'v1-config.json');
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    suites: {
      'multi-demo': { mode: 'local-folder', folder: stagingDir },
    },
    cadenceMinutes: 240,
    configPollMinutes: 30,
    cache: {
      readOnlyDirs: [localCacheDir],
      simulatedReleasesDir: simReleaseDir,
      keepSlots: 2,
      maxBlobAgeDays: 14,
      maxBlobBytes: 64 * 1024 * 1024,
      autoGc: true,
    },
    taskName: `Aperture-SF-V1Test-${Date.now().toString(36)}`,
  }, null, 2));

  const auxPkgV1 = { name: 'aperture-aux', version: '1.0.0', filename: auxV1Name, sha256: auxV1Sha, sources: ['https://127.0.0.1:1/never-needed'] };
  const auxPkgV2 = { name: 'aperture-aux', version: '2.0.0', filename: auxV2Name, sha256: auxV2Sha, sources: ['https://127.0.0.1:1/never-needed'] };
  const jsPkgV1 = { name: 'aperture-js', version: '1.0.0', filename: jsV1Name, sha256: jsV1Sha, sources: [`http://127.0.0.1:${httpPort}/${jsV1Name}`] };

  let supChild = null;
  try {
    // 1. Promote v1 modular footprint (verify suite.json stays tiny < 5 KB!)
    makeSuiteDraft(draftDir, { version: '1.0.0', platform, auxPkg: auxPkgV1, jsPkg: jsPkgV1, auxGreeting: 'hello-aux-1', jsGreeting: 'hello-js-1' });
    const promo1 = await runNode(CLI, ['promote', draftDir, stagingDir], root);
    assert.equal(promo1.format, 'suite-v1');
    assert.ok(statSync(join(stagingDir, 'suite.json')).size < 5 * 1024, 'suite.json must remain compact');

    // 2. Bootstrap using BOOTSTRAP-ONLY env vars + poisoned SSH/Copilot caller env!
    // Also registers the single RunLevel=Limited, InteractiveToken Supervisor Scheduled Task via schtasks /XML!
    const poisonedEnv = {
      ...process.env,
      SWITCHFRAME_BOOTSTRAP_CONFIG: configPath,
      SWITCHFRAME_BOOTSTRAP_ROOT: installRoot,
      SWITCHFRAME_BOOTSTRAP_NO_UAC: '1',
      SSH_CLIENT: '192.0.2.1 55555 22',
      SSH_CONNECTION: '192.0.2.1 55555 192.0.2.2 22',
      COPILOT_TEST_SECRET: 'must-never-leak',
      VIRTUAL_ENV: 'C:\\fake\\venv',
      NODE_OPTIONS: '--max-old-space-size=4096',
    };
    const boot = await runNode(CLI, ['bootstrap'], root, poisonedEnv);
    assert.equal(boot.event, 'bootstrapped');
    assert.equal(boot.root, installRoot);
    assert.equal(boot.schedule.registered, true);
    assert.equal(boot.schedule.taskMode, 'supervisor');
    assert.equal(boot.schedule.runLevel, 'Limited');
    assert.equal(boot.schedule.logonType, 'Interactive');
    const suiteRoot = boot.suiteRoots['multi-demo'];
    assert.equal(suiteRoot.startsWith(installRoot), false, `Suite must live outside switchframe root: ${suiteRoot}`);
    assert.equal(suiteRoot, join(dirname(installRoot), 'multi-demo'));

    const r1 = boot.reconcile.suites['multi-demo'];
    assert.equal(r1.event, 'updated');
    assert.equal(r1.generation, 1);
    assert.equal(r1.depStats.envBuilds, 2, 'Expected both locked archive envs built');
    assert.equal(r1.withinBudgets.download, true);
    assert.equal(r1.withinBudgets.prepare, true);
    assert.equal(r1.withinBudgets.activate, true);

    // Verify outer CLI stubs for BOTH zero-dep Node apps with poisoned caller env!
    const auxStub = join(suiteRoot, 'bin', 'aux-demo.ps1');
    const jsStub = join(suiteRoot, 'bin', 'js-demo.ps1');
    assert.ok(existsSync(auxStub), 'Missing aux-demo outer stub');
    assert.ok(existsSync(jsStub), 'Missing js-demo outer stub');

    const auxOut = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-File', auxStub, 'extra-arg'], {
      env: poisonedEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(auxOut.pkg, 'aux-archive-1.0.0');
    assert.equal(auxOut.greeting, 'hello-aux-1');
    assert.deepEqual(auxOut.leakedEnv, [], `Aux CLI leaked env: ${JSON.stringify(auxOut.leakedEnv)}`);

    const jsOut = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-File', jsStub, 'extra-arg'], {
      env: poisonedEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(jsOut.pkg, 'js-archive-1.0.0');
    assert.equal(jsOut.greeting, 'hello-js-1');
    assert.deepEqual(jsOut.leakedEnv, [], `Node CLI leaked env: ${JSON.stringify(jsOut.leakedEnv)}`);
    if (process.platform === 'win32' && process.env.ProgramData) {
      assert.equal(jsOut.programData, process.env.ProgramData, 'Minimal env must preserve Windows ProgramData (required by OpenSSH)');
    }

    // 3. Start Switchframe Supervisor (with fast 300ms backup config poll for test verification)
    const dispatch = join(installRoot, 'bin', 'dispatch.mjs');
    supChild = spawn(process.execPath, [dispatch, 'supervisor', '--skip-initial-reconcile', '--config-poll-ms', '300'], {
      cwd: installRoot, env: poisonedEnv, windowsHide: true, shell: false, stdio: 'ignore',
    });

    const peerWaitMs = 15_000;
    const waitPeer = async (appId, gen, expectedStatus = 'ready') => {
      const p = join(suiteRoot, 'runtime', 'peers', `${appId}-gen${gen}.json`);
      const t0 = performance.now();
      while (performance.now() - t0 < peerWaitMs) {
        if (existsSync(p)) {
          try {
            const j = readJson(p, 8192);
            if (j.status === expectedStatus && (expectedStatus !== 'retired' || !isProcessAlive(j.pid))) return j;
          } catch {}
        }
        await sleep(60);
      }
      throw new Error(`Timed out waiting for ${appId} gen ${gen} status=${expectedStatus}`);
    };
    const waitForPeerExit = async (pid) => {
      const deadline = performance.now() + peerWaitMs;
      while (isProcessAlive(pid)) {
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for peer PID ${pid} to exit`);
        await sleep(60);
      }
    };

    const jsGen1 = await waitPeer('js-svc', 1, 'ready');
    const auxGen1 = await waitPeer('aux-svc', 1, 'ready');
    assert.equal(jsGen1.pkg, 'js-archive-1.0.0');
    assert.equal(auxGen1.pkg, 'aux-archive-1.0.0');
    assert.deepEqual(jsGen1.leakedEnv, [], `Node service leaked env: ${JSON.stringify(jsGen1.leakedEnv)}`);
    assert.deepEqual(auxGen1.leakedEnv, [], `Aux service leaked env: ${JSON.stringify(auxGen1.leakedEnv)}`);

    // Verify local Named Pipe CLI control (zero TCP ports!)
    const ping = await runNode(dispatch, ['service', 'ping'], installRoot);
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, supChild.pid);

    // 4. Code-only update (1.0.0 -> 1.1.0, SAME locked archives): verify <1s envHash reuse + near-instant peer switchover!
    makeSuiteDraft(draftDir, { version: '1.1.0', platform, auxPkg: auxPkgV1, jsPkg: jsPkgV1, auxGreeting: 'hello-aux-2', jsGreeting: 'hello-js-2' });
    await runNode(CLI, ['promote', draftDir, stagingDir], root);
    const tSwitch = performance.now();
    const r2 = await runNode(dispatch, ['check'], installRoot, poisonedEnv);
    const u2 = r2.suites['multi-demo'];
    assert.equal(u2.event, 'updated');
    assert.equal(u2.generation, 2);
    assert.equal(u2.depStats.envHits, 2, 'Code-only update must hit shared envHash cache for both envs');
    assert.equal(u2.depStats.envBuilds, 0, 'Code-only update must not rebuild unchanged envs');
    assert.ok(u2.timingsMs.prepare < 5000, `Expected fast prepare on warm envHash, got ${u2.timingsMs.prepare}ms`);

    const jsGen2 = await waitPeer('js-svc', 2, 'ready');
    const auxGen2 = await waitPeer('aux-svc', 2, 'ready');
    const switchMs = Math.round(performance.now() - tSwitch);
    assert.ok(switchMs < 5000, `Switchover exceeded 5s budget: ${switchMs}ms`);
    assert.equal(jsGen2.version, '1.1.0');
    assert.equal(auxGen2.version, '1.1.0');
    const jsGen1Retired = await waitPeer('js-svc', 1, 'retired');
    const auxGen1Retired = await waitPeer('aux-svc', 1, 'retired');
    assert.equal(jsGen1Retired.status, 'retired');
    assert.equal(auxGen1Retired.status, 'retired');
    await waitForPeerExit(jsGen1.pid);
    await waitForPeerExit(auxGen1.pid);

    // Verify Named Pipe service restart replaces PID cleanly.
    const restarted = await runNode(dispatch, ['service', 'restart', 'multi-demo/js-svc'], installRoot);
    assert.equal(restarted.ok, true);
    assert.notEqual(restarted.pid, jsGen2.pid);
    await waitForPeerExit(jsGen2.pid);

    // 5. Verify backup config poll updates configPolls & reloads config live without restart.
    const cfgBefore = readJson(join(installRoot, 'config.json'));
    cfgBefore.cadenceMinutes = 180;
    writeFileSync(join(installRoot, 'config.json'), JSON.stringify(cfgBefore, null, 2));
    await sleep(700);
    const supSt = await runNode(dispatch, ['service', 'status'], installRoot);
    assert.equal(supSt.ok, true);
    assert.ok(supSt.configPolls >= 1, 'Backup config poll did not run');
    assert.ok(supSt.configReloads >= 1, 'Config live reload did not apply');

    // 6. Verify simulated pushed release during promote (gh-release: source) + automatic cache & slot GC across Gen 3 and Gen 4
    const staleBlobPath = join(dirname(installRoot), '.aperture', 'c', 'a'.repeat(64));
    writeFileSync(staleBlobPath, 'old-unused-blob');
    const oldTime = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(staleBlobPath, oldTime, oldTime);

    const jsPkgV2SimDraft = { name: 'aperture-js', version: '2.0.0', filename: jsV2SimName, sha256: jsV2SimSha, sources: [] };
    makeSuiteDraft(draftDir, { version: '2.0.0', platform, auxPkg: auxPkgV2, jsPkg: jsPkgV2SimDraft, auxGreeting: 'hello-aux-3', jsGreeting: 'hello-js-3' });
    mkdirSync(join(draftDir, 'release-assets'), { recursive: true });
    writeFileSync(join(draftDir, 'release-assets', jsV2SimName), jsV2SimBytes);
    const simPromo = await runNode(CLI, [
      'promote', draftDir, stagingDir,
      '--simulate-release', simReleaseDir,
      '--release-repo', 'acme/multi-demo',
      '--release-tag', 'v2.0.0',
    ], root);
    assert.equal(simPromo.simulatedRelease.assetCount, 1);
    assert.ok(existsSync(join(stagingDir, '.gitattributes')), 'promote must emit .gitattributes (* -text)');
    assert.equal(readFileSync(join(stagingDir, '.gitattributes'), 'utf8').trim(), '* -text');
    assert.ok(existsSync(join(simReleaseDir, 'acme', 'multi-demo', 'v2.0.0', jsV2SimName)), 'Simulated release asset missing');
    assert.ok(existsSync(join(simReleaseDir, 'acme', 'multi-demo', 'v2.0.0', 'release-manifest.json')), 'Simulated release manifest missing');
    assert.equal(existsSync(join(stagingDir, 'release-assets')), false, 'release-assets/ should stay out of promoted slot');
    const promotedJsEnv = readJson(join(stagingDir, 'manifest', 'envs', `js-env.${platform}.json`));
    assert.equal(promotedJsEnv.packages[0].sources[0], `gh-release:acme/multi-demo@v2.0.0/${jsV2SimName}`);

    await runNode(dispatch, ['check'], installRoot);
    const auxGen3 = await waitPeer('aux-svc', 3, 'ready');
    const jsGen3 = await waitPeer('js-svc', 3, 'ready');
    assert.equal(jsGen3.pkg, 'js-archive-2.0.0-sim-release', 'Simulated gh-release asset was not consumed');
    await waitPeer('aux-svc', 2, 'retired');
    await waitForPeerExit(auxGen2.pid);
    await waitForPeerExit(restarted.pid);

    const jsPkgV2Ref = { name: 'aperture-js', version: '2.0.0', filename: jsV2SimName, sha256: jsV2SimSha, sources: [`gh-release:acme/multi-demo@v2.0.0/${jsV2SimName}`] };
    makeSuiteDraft(draftDir, { version: '2.1.0', platform, auxPkg: auxPkgV2, jsPkg: jsPkgV2Ref, auxGreeting: 'hello-aux-4', jsGreeting: 'hello-js-4' });
    await runNode(CLI, ['promote', draftDir, stagingDir], root);
    const r4 = await runNode(dispatch, ['check'], installRoot);
    await waitPeer('aux-svc', 4, 'ready');
    await waitPeer('js-svc', 4, 'ready');
    await waitPeer('aux-svc', 3, 'retired');
    await waitForPeerExit(auxGen3.pid);
    await waitForPeerExit(jsGen3.pid);

    // Trigger explicit GC once old peers finished draining; verify obsolete slots (Gen 1 & 2),
    // old v1 envHashes, and expired stale blob are purged while active + keepSlots=2 remain!
    const gcRes = await runNode(dispatch, ['gc'], installRoot);
    const remainingSlots = readdirSync(join(suiteRoot, 'v')).filter(n => !n.startsWith('.'));
    assert.equal(remainingSlots.length, 2, `Expected keepSlots=2 retained slots, got ${remainingSlots.length}: ${remainingSlots}`);
    assert.equal(existsSync(staleBlobPath), false, 'Expired unreferenced blob was not purged by GC');
    const remainingEnvs = readdirSync(join(dirname(installRoot), '.aperture', 'e')).filter(n => !n.startsWith('.'));
    assert.equal(remainingEnvs.length, 2, `Expected only active js-env-v2 + aux-env-v2 retained, got ${remainingEnvs.length}`);

    const auxOut4 = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-File', auxStub], {
      env: poisonedEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(auxOut4.pkg, 'aux-archive-2.0.0');
    const jsOut4 = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-File', jsStub], {
      env: poisonedEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(jsOut4.pkg, 'js-archive-2.0.0-sim-release');

    // 7. Verify bounded-disk guarantees:
    const pruneStage = join(root, 'promote-prune-stage');
    const pruneSim = join(root, 'promote-prune-sim');
    mkdirSync(join(pruneStage, 'apps', 'old-sub'), { recursive: true });
    writeFileSync(join(pruneStage, 'apps', 'old-sub', 'obsolete.txt'), 'leftover-from-older-promotion');
    const cleanPromo = await runNode(CLI, ['promote', draftDir, pruneStage], root);
    assert.equal(existsSync(join(pruneStage, 'apps', 'old-sub', 'obsolete.txt')), false, 'promote must prune obsolete files');
    assert.equal(existsSync(join(pruneStage, 'apps', 'old-sub')), false, 'promote must prune empty leftover dirs');
    assert.ok(cleanPromo.prunedStaleFiles.includes('apps/old-sub/obsolete.txt'));
    for (const t of ['v1', 'v2', 'v3']) {
      await runNode(CLI, ['promote', draftDir, pruneStage, '--simulate-release', pruneSim, '--release-repo', 'acme/sim', '--release-tag', t, '--keep-releases', '2'], root);
      await sleep(30);
    }
    const keptSimTags = readdirSync(join(pruneSim, 'acme', 'sim')).filter(n => !n.startsWith('.'));
    assert.equal(keptSimTags.length, 2, `Expected --keep-releases 2 to retain 2 tags, got ${keptSimTags}`);

    const orphanPending = join(suiteRoot, 'v', '.pending-crashed-123');
    mkdirSync(orphanPending, { recursive: true });
    writeFileSync(join(orphanPending, 'partial.bin'), 'partial');
    const orphanEnvTmp = join(dirname(installRoot), '.aperture', 'e', '.tmp-env-crashed');
    mkdirSync(orphanEnvTmp, { recursive: true });
    const freshTmp = join(installRoot, '.tmp-in-flight-fresh');
    writeFileSync(freshTmp, 'live');
    const orphanSource = join(installRoot, 'sources', 'suite-de-enrolled');
    mkdirSync(orphanSource, { recursive: true });
    writeFileSync(join(orphanSource, 'dummy'), 'old');
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(orphanPending, twoHoursAgo, twoHoursAgo);
    utimesSync(orphanEnvTmp, twoHoursAgo, twoHoursAgo);

    const gcBound = await runNode(dispatch, ['gc'], installRoot);
    assert.equal(existsSync(orphanPending), false, 'GC must reap aged .pending-* orphan directory');
    assert.equal(existsSync(orphanEnvTmp), false, 'GC must reap aged .tmp-env-* orphan directory');
    assert.equal(existsSync(freshTmp), true, 'GC must preserve fresh in-flight temp files');
    assert.equal(existsSync(orphanSource), false, 'GC must remove orphaned source store for de-enrolled suite');
    rmSync(freshTmp, { force: true });

    assert.equal(existsSync(join(suiteRoot, 'runtime', 'peers', 'aux-svc-gen1.json')), false, 'Expected GC to prune Gen 1 dead peer file');
    const rb = await runNode(dispatch, ['rollback', '--suite', 'multi-demo'], installRoot);
    assert.equal(rb.event, 'rolled-back');
    assert.equal(rb.generation, 5);
    const auxGen5 = await waitPeer('aux-svc', 5, 'ready');
    assert.equal(auxGen5.version, '2.0.0', 'Rollback peer must serve retained v2.0.0 slot');
    await waitPeer('aux-svc', 4, 'retired');

    const doc = await runNode(dispatch, ['doctor'], installRoot);
    assert.equal(doc.healthy, true);
    assert.equal(doc.supervisor.pipeOk, true);
    assert.equal(doc.suites['multi-demo'].outsideSwitchframe, true);

    // 8. Explicit Sequenced Gates (staging behind unmet gates, deferred new stubs, GC protection,
    //    unapproved-slot rollback refusal, strict sequential release, dedupe, pin reversal & crash recovery)!
    const curBeforeGates = JSON.parse(readFileSync(join(suiteRoot, 'current.json'), 'utf8'));
    mkdirSync(join(draftDir, 'apps'), { recursive: true });
    writeFileSync(join(draftDir, 'apps', 'newcmd.mjs'), 'console.log(JSON.stringify({ cmd: "newcmd", version: "4.0.0" }));\n');
    const savedSuiteJson = readFileSync(join(draftDir, 'suite.json'), 'utf8');
    const gatedSuiteJson = JSON.parse(savedSuiteJson);
    gatedSuiteJson.release = { version: '4.0.0' };
    gatedSuiteJson.gates = [
      { id: 'uac-host-step', kind: 'elevated', title: 'One-time elevated host step' },
      { id: 'loadout-shift', kind: 'loadout', title: 'Apply machine loadout change' },
    ];
    gatedSuiteJson.apps.push({ id: 'newcmd', kind: 'command', runtime: 'node', entrypoint: 'apps/newcmd.mjs', commands: ['newcmd'] });
    writeFileSync(join(draftDir, 'suite.json'), JSON.stringify(gatedSuiteJson, null, 2));
    await runNode(CLI, ['promote', draftDir, stagingDir], root);
    const rGate = await runNode(dispatch, ['check'], installRoot);
    assert.equal(rGate.suites['multi-demo'].event, 'gated');
    assert.equal(rGate.suites['multi-demo'].pendingGates.length, 2);
    const gatedSlotId = rGate.suites['multi-demo'].stagedSlotId;
    const gatedRev = rGate.suites['multi-demo'].stagedRevision;
    // Active selection MUST remain unchanged and brand-new command stub MUST be deferred until release!
    assert.equal(JSON.parse(readFileSync(join(suiteRoot, 'current.json'), 'utf8')).revision, curBeforeGates.revision);
    assert.equal(existsSync(join(suiteRoot, 'bin', 'newcmd.ps1')), false, 'New outer stub must wait until gate release');
    // GC must preserve the staged gated slot AND previousSlotId!
    await runNode(dispatch, ['gc'], installRoot);
    assert.equal(existsSync(join(suiteRoot, 'v', gatedSlotId)), true, 'GC must protect staged gated slot');
    // Rollback must REFUSE rolling back into the unapproved staged slot!
    const badRb = spawnSync(process.execPath, [dispatch, 'rollback', '--suite', 'multi-demo', '--slot', gatedSlotId], {
      cwd: installRoot, encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(badRb.status, 0, 'Rollback must reject unapproved staged slot');
    assert.match(badRb.stderr, /unapproved staged slot/iu);
    // Bare `gate release` without explicit --suite or --all, and missing selector flag values / `--all false`, must fail closed!
    const bareRel = spawnSync(process.execPath, [dispatch, 'gate', 'release'], { cwd: installRoot, encoding: 'utf8', windowsHide: true });
    assert.notEqual(bareRel.status, 0, 'gate release must require explicit --suite or --all');
    const missingGateVal = spawnSync(process.execPath, [dispatch, 'gate', 'release', '--suite', 'multi-demo', '--gate'], { cwd: installRoot, encoding: 'utf8', windowsHide: true });
    assert.notEqual(missingGateVal.status, 0, 'Missing --gate value must fail closed instead of releasing all gates');
    const allFalse = spawnSync(process.execPath, [dispatch, 'gate', 'release', '--all', 'false'], { cwd: installRoot, encoding: 'utf8', windowsHide: true });
    assert.notEqual(allFalse.status, 0, '--all false must be rejected');
    // Out-of-order release of gate #2 before gate #1 must fail closed!
    const oooRel = spawnSync(process.execPath, [dispatch, 'gate', 'release', '--suite', 'multi-demo', '--gate', 'loadout-shift'], {
      cwd: installRoot, encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(oooRel.status, 0, 'Out-of-order gate release must be rejected');
    assert.match(oooRel.stderr, /out of sequence/iu);
    // Release gate #1 -> stays gated with 1 remaining gate.
    const rel1 = await runNode(dispatch, ['gate', 'release', '--suite', 'multi-demo', '--gate', 'uac-host-step', '--revision', gatedRev, '--dedupe-key', 'dk-1'], installRoot);
    assert.equal(rel1.releasedSuites['multi-demo'].event, 'gate-released');
    assert.equal(rel1.releasedSuites['multi-demo'].remainingGates.length, 1);
    assert.equal(JSON.parse(readFileSync(join(suiteRoot, 'current.json'), 'utf8')).revision, curBeforeGates.revision);
    // Repeat with same dedupe-key -> idempotent already-released; different args -> rejected!
    const rel1Dup = await runNode(dispatch, ['gate', 'release', '--suite', 'multi-demo', '--gate', 'uac-host-step', '--revision', gatedRev, '--dedupe-key', 'dk-1'], installRoot);
    assert.equal(rel1Dup.event, 'already-released');
    const rel1BadDup = spawnSync(process.execPath, [dispatch, 'gate', 'release', '--suite', 'multi-demo', '--gate', 'loadout-shift', '--dedupe-key', 'dk-1'], {
      cwd: installRoot, encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(rel1BadDup.status, 0, 'Reusing dedupeKey with different args must fail');
    // Release final gate #2 -> activates Gen 6 and creates newcmd outer stub!
    const rel2 = await runNode(dispatch, ['gate', 'release', '--suite', 'multi-demo', '--gate', 'loadout-shift', '--revision', gatedRev], installRoot);
    assert.equal(rel2.releasedSuites['multi-demo'].event, 'released-and-activated');
    assert.equal(rel2.releasedSuites['multi-demo'].generation, 6);
    assert.equal(existsSync(join(suiteRoot, 'bin', 'newcmd.ps1')), true, 'Outer stub must be created upon final gate release');
    assert.equal(JSON.parse(readFileSync(join(suiteRoot, 'current.json'), 'utf8')).revision, gatedRev);
    const gateListAfter = await runNode(dispatch, ['gate', 'list', '--suite', 'multi-demo'], installRoot);
    assert.equal(gateListAfter.pendingCount, 0);
    // Restore draftDir suite.json cleanly.
    writeFileSync(join(draftDir, 'suite.json'), savedSuiteJson);

    // 7. Dynamic config/loadout tracking, 4-layer merge, app self-election (enabled <-> dormant),
    //    tracked suite add/withdraw gates, stale revision rejection, corrupt-candidate resilience,
    //    and fail-closed withdrawn command stub!
    const loadoutSrcDir = join(root, 'loadout-source');
    const extraDraft = join(root, 'extra-draft');
    const extraStaging = join(root, 'extra-staging');
    mkdirSync(loadoutSrcDir, { recursive: true });
    mkdirSync(join(extraDraft, 'apps'), { recursive: true });
    mkdirSync(extraStaging, { recursive: true });
    writeFileSync(join(extraDraft, 'apps', 'extra-cli.mjs'), `
import { readFileSync } from 'node:fs';
const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  if (process.argv[i].startsWith('--')) args[process.argv[i]] = process.argv[i + 1];
}
const lo = args['--loadout-file'] ? JSON.parse(readFileSync(args['--loadout-file'], 'utf8')) : null;
console.log(JSON.stringify({ ok: true, loadoutHash: lo?.snapshotHash || null, settings: lo?.apps?.['extra-suite']?.['extra-cli']?.settings || null }));
`.trimStart());
    writeFileSync(join(extraDraft, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'extra-suite',
      release: { version: '1.0.0' },
      gates: [{ id: 'extra-elevated', kind: 'elevated', title: 'Extra suite host prerequisite' }],
      configDefaults: { 'extra-cli': { settings: { tier: 'base', keep: 'base-only' } } },
      configOverlays: { 'multi-demo': { 'js-svc': { settings: { overlayFrom: 'extra-suite' } } } },
      apps: [
        { id: 'extra-cli', kind: 'command', runtime: 'node', entrypoint: 'apps/extra-cli.mjs', commands: ['extra-cli'] },
      ],
    }, null, 2));
    await runNode(CLI, ['promote', extraDraft, extraStaging], root);

    // Write initial tracked loadout proposing addition of extra-suite + app settings
    const loadoutFile = join(loadoutSrcDir, 'loadout.json');
    writeFileSync(loadoutFile, JSON.stringify({
      format: 1,
      defaults: {
        apps: {
          'extra-suite': { 'extra-cli': { settings: { tier: 'tracked-default' } } },
        },
      },
      machines: {
        'test-box-1': {
          suites: ['extra-suite'],
          apps: {
            'extra-suite': { 'extra-cli': { settings: { tier: 'tracked-machine' } } },
            'multi-demo': { 'js-svc': { enabled: false } },
          },
        },
      },
    }, null, 2));

    // Attach loadout + allowedSuites + harnessOverlays in config.json (disjoint from baseline suites)
    const cfgObj = JSON.parse(readFileSync(join(installRoot, 'config.json'), 'utf8'));
    cfgObj.loadout = {
      machineId: 'test-box-1',
      source: { mode: 'local-folder', folder: loadoutSrcDir },
      allowedSuites: {
        'extra-suite': { mode: 'local-folder', folder: extraStaging },
      },
    };
    cfgObj.harnessOverlays = { 'multi-demo': 'extra-suite' };
    writeFileSync(join(installRoot, 'config.json'), JSON.stringify(cfgObj, null, 2));

    const rLo1 = await runNode(dispatch, ['check'], installRoot);
    assert.equal(rLo1.loadout.event, 'gated');
    assert.deepEqual(rLo1.loadout.add, ['extra-suite']);
    const firstLoadoutRev = rLo1.loadout.revision;
    const extraSuiteDir = join(dirname(installRoot), 'extra-suite');
    assert.equal(existsSync(join(extraSuiteDir, 'bin', 'extra-cli.ps1')), false, 'Added suite stub must wait for loadout gate');

    // `gate release --all` MUST NOT release a loadout membership gate!
    const allGateRes = await runNode(dispatch, ['gate', 'release', '--all'], installRoot);
    assert.equal(allGateRes.releasedSuites['extra-suite'].event, 'suite-gates-satisfied-awaiting-loadout');
    assert.equal(existsSync(join(extraSuiteDir, 'current.json')), false, 'Suite gate alone must not activate pending loadout addition');
    const gatesStillPending = await runNode(dispatch, ['gate', 'list'], installRoot);
    assert.ok(gatesStillPending.pendingLoadout && gatesStillPending.pendingLoadout.revision === firstLoadoutRev);

    // Superseding loadout.json invalidates the previous loadout revision digest!
    writeFileSync(loadoutFile, JSON.stringify({
      format: 1,
      defaults: { apps: { 'extra-suite': { 'extra-cli': { settings: { tier: 'tracked-default' } } } } },
      machines: {
        'test-box-1': {
          suites: ['extra-suite'],
          apps: {
            'extra-suite': { 'extra-cli': { settings: { tier: 'tracked-machine-v2' } } },
            'multi-demo': { 'js-svc': { enabled: false } },
          },
        },
      },
    }, null, 2));
    const rLo2 = await runNode(dispatch, ['check'], installRoot);
    assert.equal(rLo2.loadout.event, 'gated');
    assert.notEqual(rLo2.loadout.revision, firstLoadoutRev);
    const staleRel = spawnSync(process.execPath, [dispatch, 'gate', 'release', '--loadout', '--revision', firstLoadoutRev], {
      cwd: installRoot, encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(staleRel.status, 0, 'Stale loadout revision approval must fail closed');

    // Release the exact current loadout revision -> activates extra-suite, emits stub, commits single selection!
    const relLo = await runNode(dispatch, ['gate', 'release', '--loadout', '--revision', rLo2.loadout.revision], installRoot);
    assert.equal(relLo.event, 'loadout-released');
    assert.equal(relLo.epoch, 1);
    assert.equal(existsSync(join(extraSuiteDir, 'bin', 'extra-cli.ps1')), true);

    // Verify 4-layer merge + local-overrides.json + transient missing preservation!
    const localOvPath = join(installRoot, 'local-overrides.json');
    writeFileSync(localOvPath, JSON.stringify({
      format: 1,
      apps: { 'extra-suite': { 'extra-cli': { settings: { localFlag: 'yes' } } } },
    }, null, 2));
    await runNode(dispatch, ['check'], installRoot);
    const extraOut = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(extraSuiteDir, 'bin', 'extra-cli.ps1')], {
      env: poisonedEnv, windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(extraOut.settings.keep, 'base-only');
    assert.equal(extraOut.settings.tier, 'tracked-machine-v2');
    assert.equal(extraOut.settings.localFlag, 'yes');
    // Removing local-overrides.json transiently preserves last-applied overrides until explicit empty reset!
    rmSync(localOvPath, { force: true });
    await runNode(dispatch, ['check'], installRoot);
    const extraRetained = JSON.parse(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(extraSuiteDir, 'bin', 'extra-cli.ps1')], {
      env: poisonedEnv, windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim());
    assert.equal(extraRetained.settings.localFlag, 'yes');

    const waitFor = async (predicate, timeoutMs, label) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await predicate()) return;
        await sleep(100);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    // Verify Supervisor retired `multi-demo/js-svc` cleanly to dormant (enabled: false, crashes: 0, not paused)!
    await waitFor(async () => {
      const st = await runNode(dispatch, ['service', 'status'], installRoot);
      return st.services['multi-demo/js-svc']?.dormant === true && st.services['multi-demo/js-svc']?.alive === false;
    }, 10_000, 'js-svc dormant transition');
    const stDormant = await runNode(dispatch, ['service', 'status'], installRoot);
    assert.equal(stDormant.services['multi-demo/js-svc'].crashes, 0, 'Intentional dormant stop must not count as a crash');
    assert.equal(stDormant.services['multi-demo/js-svc'].paused, false, 'Dormant must remain distinct from manual paused');

    // Re-enable js-svc via local-overrides.json -> Supervisor starts it cleanly!
    writeFileSync(localOvPath, JSON.stringify({
      format: 1,
      apps: { 'multi-demo': { 'js-svc': { enabled: true } } },
    }, null, 2));
    await runNode(dispatch, ['check'], installRoot);
    await waitFor(async () => {
      const st = await runNode(dispatch, ['service', 'status'], installRoot);
      return st.services['multi-demo/js-svc']?.dormant === false && st.services['multi-demo/js-svc']?.alive === true;
    }, 10_000, 'js-svc re-enabled transition');

    // Corrupt tracked loadout candidate -> rejected while keeping last-known-good applied loadout intact!
    writeFileSync(loadoutFile, '{ bad json');
    const rBadLo = await runNode(dispatch, ['check'], installRoot);
    assert.equal(rBadLo.loadout.event, 'rejected');
    assert.deepEqual(rBadLo.loadout.appliedTrackedSuites, ['extra-suite']);

    // Withdraw extra-suite cleanly (empty suites: []) -> gated -> released -> stale command stub fails closed!
    writeFileSync(loadoutFile, JSON.stringify({
      format: 1,
      machines: { 'test-box-1': { suites: [] } },
    }, null, 2));
    const rWithdraw = await runNode(dispatch, ['check'], installRoot);
    assert.equal(rWithdraw.loadout.event, 'gated');
    assert.deepEqual(rWithdraw.loadout.remove, ['extra-suite']);
    const relW = await runNode(dispatch, ['gate', 'release', '--loadout', '--revision', rWithdraw.loadout.revision], installRoot);
    assert.equal(relW.event, 'loadout-released');
    assert.deepEqual(relW.removed, ['extra-suite']);
    await runNode(dispatch, ['gc'], installRoot);
    const staleStubRun = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(extraSuiteDir, 'bin', 'extra-cli.ps1')], {
      env: poisonedEnv, windowsHide: true, encoding: 'utf8', timeout: 20_000,
    });
    assert.notEqual(staleStubRun.status, 0, 'Withdrawn suite outer stub must fail closed');
    assert.match(staleStubRun.stderr, /not currently enrolled/iu);

    // Verify Supervisor IPC `service reconcile` nudge + immediate `onSlotChange` slot-diff job trigger!
    const unknownNudge = await runNode(dispatch, ['service', 'reconcile', '--suite', 'not-enrolled'], installRoot);
    assert.equal(unknownNudge.ok, true);
    assert.equal(unknownNudge.accepted, false);
    assert.equal(unknownNudge.reason, 'suite-not-enrolled');

    const diffMarkerFile = join(root, 'slot-diff-events.jsonl');
    const draftV5 = join(root, 'draft-v5-slotdiff');
    makeSuiteDraft(draftV5, {
      version: '5.0.0',
      platform,
      auxPkg: auxPkgV2,
      jsPkg: jsPkgV1,
      auxGreeting: 'hello-aux-v5',
      jsGreeting: 'hello-js-v5',
      diffMarkerFile,
    });
    const promV5 = await runNode(CLI, ['promote', draftV5, stagingDir], root);
    const nudgeOk = await runNode(dispatch, ['service', 'reconcile', '--suite', 'multi-demo', '--local-only'], installRoot);
    assert.equal(nudgeOk.ok, true);
    assert.equal(nudgeOk.accepted, true);
    await waitFor(() => existsSync(diffMarkerFile) && readFileSync(diffMarkerFile, 'utf8').trim().length > 0, 10_000, 'onSlotChange slot-diff job trigger');
    const diffRecords = readFileSync(diffMarkerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(diffRecords[0].trigger, 'slot-change');
    assert.equal(diffRecords[0].diffSuite, 'multi-demo');
    assert.equal(diffRecords[0].diffRevision, promV5.revision);
    assert.equal(diffRecords[0].version, '5.0.0');
    await waitFor(async () => {
      const st = await runNode(dispatch, ['service', 'status'], installRoot);
      return st.nudgeTriggers >= 1 && st.slotDiffTriggers >= 1;
    }, 10_000, 'nudgeTriggers and slotDiffTriggers counters');

    // 9. CI perf bar: 150-file git-main suite install on Windows must finish within budgets.json maxBatchedPrepareMs!
    const sfBudgets = readJson(join(dirname(RUNTIME_DIR), 'budgets.json'));
    const perfCount = sfBudgets.gitCommitReadBudget.sampleFileCount;
    const perfPrepareBudgetMs = sfBudgets.gitCommitReadBudget.maxBatchedPrepareMs.win32;
    const perfDraft = join(root, 'perf-150-draft');
    const perfRepo = join(root, 'perf-150-repo');
    const perfSuiteRoot = join(root, 'perf-150-suite');
    mkdirSync(join(perfDraft, 'modules'), { recursive: true });
    for (let i = 0; i < perfCount; i++) {
      writeFileSync(join(perfDraft, 'modules', `mod-${String(i).padStart(3, '0')}.mjs`), `export const idx = ${i};\n`);
    }
    writeFileSync(join(perfDraft, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'perf-150',
      manifestDir: 'manifest',
      release: { version: '1.0.0' },
      apps: [],
    }, null, 2));
    await runNode(CLI, ['promote', perfDraft, perfRepo], root);
    const gitPerfEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Switchframe CI',
      GIT_AUTHOR_EMAIL: 'ci@example.invalid',
      GIT_COMMITTER_NAME: 'Switchframe CI',
      GIT_COMMITTER_EMAIL: 'ci@example.invalid',
    };
    execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: perfRepo, env: gitPerfEnv, windowsHide: true });
    execFileSync('git', ['add', '--all'], { cwd: perfRepo, env: gitPerfEnv, windowsHide: true });
    execFileSync('git', ['commit', '--quiet', '-m', 'seed 150-file suite'], { cwd: perfRepo, env: gitPerfEnv, windowsHide: true });
    const cfgPerf = readJson(join(installRoot, 'config.json'));
    cfgPerf.suites['perf-150'] = { mode: 'git-main', repo: perfRepo, branch: 'main', installRoot: perfSuiteRoot };
    writeFileSync(join(installRoot, 'config.json'), JSON.stringify(cfgPerf, null, 2));
    const perfCheck = await runNode(dispatch, ['check'], installRoot);
    const perfSuiteRes = perfCheck.suites['perf-150'];
    assert.equal(perfSuiteRes.event, 'updated');
    assert.equal(perfSuiteRes.withinBudgets.prepare, true);
    assert.ok(
      perfSuiteRes.timingsMs.prepare <= perfPrepareBudgetMs,
      `150-file Windows git-main prepare took ${perfSuiteRes.timingsMs.prepare}ms > budget ${perfPrepareBudgetMs}ms`,
    );

    // Cleanly shut down Supervisor via Named Pipe!
    const shut = await runNode(dispatch, ['service', 'shutdown'], installRoot);
    assert.equal(shut.ok, true);
    await sleep(300);

    console.log(JSON.stringify({
      passed: true,
      flatSuiteRootOutsideSwitchframe: true,
      bootstrapOnlyEnvVarsVerified: true,
      cleanMinimalEnvVerified: true,
      zeroDepHostArchiveVerified: true,
      simulatedReleasePromotionVerified: true,
      gitattributesEmitted: true,
      rollbackToNewPeerVerified: true,
      sequencedGatesVerified: true,
      doctorHealthy: doc.healthy,
      warmEnvHashPrepareMs: u2.timingsMs.prepare,
      peerSwitchoverMs: switchMs,
      namedPipeControlVerified: true,
      backupConfigPollVerified: true,
      gcVerified: { remainingSlots: remainingSlots.length, remainingEnvs: remainingEnvs.length, peerFilesPruned: gcRes.removed.peerFiles.length, staleBlobPurged: true, reclaimedBytes: gcRes.reclaimedBytes + (r4.gc?.reclaimedBytes ?? 0) },
    }));
  } finally {
    artifactServer.close();
    if (supChild && supChild.exitCode === null) {
      try { supChild.kill(); } catch {}
    }
    if (existsSync(installRoot)) {
      try { await runNode(CLI, ['uninstall', '--root', installRoot, '--remove-files', '--remove-suites'], root); } catch {}
    }
  }
}

const [parent, ...extra] = process.argv.slice(2);
assert.ok(parent && !extra.length && isAbsolute(parent) && !/^[\\/]{2}/u.test(parent), 'Usage: node test-v1-contracts.mjs ABSOLUTE_PRIVATE_PARENT');
const root = mkdtempSync(join(parent, 'sf-v1-'));
try { await exercise(root); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
