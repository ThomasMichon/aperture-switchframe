#!/usr/bin/env node
/**
 * Tier 2 POSIX/Linux OS-boundary qualification suite for aperture-switchframe.
 * Verifies native bootstrap, systemd --user unit authoring, detached/systemd Supervisor
 * lifecycle over Unix domain sockets, gate export + planHash-bound drain, doctor, and uninstall
 * inside an isolated temporary root (zero writes to host user config).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bootstrap, doctor, drainGates, exportGates, promote, reconcile, sendSupervisorCommand,
  startSupervisor, status, uninstall,
} from './manager.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sampleLinuxProcUsage(pid) {
  try {
    const statusTxt = readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssMatch = /^VmRSS:\s+(\d+)\s+kB/mu.exec(statusTxt);
    const statTxt = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterComm = statTxt.slice(statTxt.lastIndexOf(')') + 2).split(' ');
    // utime (idx 11) + stime (idx 12) in clock ticks (usually 100 Hz on Linux -> 10 ms/tick)
    const ticks = Number(afterComm[11] || 0) + Number(afterComm[12] || 0);
    return {
      rssMb: rssMatch ? Number(rssMatch[1]) / 1024 : null,
      cpuMs: ticks * 10,
    };
  } catch {
    return null;
  }
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function run() {
  if (process.platform === 'win32') {
    console.log(JSON.stringify({ skipped: true, reason: 'POSIX-only qualification suite' }));
    return;
  }

  const baseDir = process.argv[2] ? resolve(process.argv[2]) : tmpdir();
  const workDir = mkdtempSync(join(baseDir, 'sf-posix-qual-'));
  const origHome = process.env.HOME;
  const origXdg = process.env.XDG_CONFIG_HOME;
  const isoHome = join(workDir, 'home');
  const xdgCfg = join(isoHome, '.config');
  mkdirSync(xdgCfg, { recursive: true });
  process.env.HOME = isoHome;
  process.env.XDG_CONFIG_HOME = xdgCfg;

  const root = join(workDir, 'sf-root');
  const suiteRoot = join(workDir, 'demo-suite');
  const draftDir = join(workDir, 'draft');
  const stagingDir = join(workDir, 'staging');
  const syncDir = join(workDir, 'sync-root');

  try {
    mkdirSync(join(draftDir, 'apps'), { recursive: true });
    mkdirSync(syncDir, { recursive: true });
    writeFileSync(join(draftDir, 'apps', 'hello.mjs'), 'console.log(JSON.stringify({ ok: true }));\n');
    writeFileSync(join(draftDir, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'demo',
      rootCommand: 'demo',
      manifestDir: 'manifest',
      release: { version: '1.0.0' },
      apps: [{ id: 'hello', kind: 'command', runtime: 'node', entrypoint: 'apps/hello.mjs', commands: ['hello'] }],
    }, null, 2));

    promote(draftDir, stagingDir);

    const cfgPath = join(workDir, 'bootstrap.json');
    writeFileSync(cfgPath, JSON.stringify({
      schemaVersion: 1,
      taskName: 'SfPosixQual',
      taskMode: 'supervisor',
      cadenceMinutes: 240,
      syncRoot: syncDir,
      suites: {
        demo: { mode: 'local-folder', folder: stagingDir, installRoot: suiteRoot },
      },
    }, null, 2));

    // 1. Bootstrap registers systemd --user unit on Linux (or launchd plist on macOS) and installs suite.
    const boot = await bootstrap(cfgPath, root, { registerSchedule: true, allowUac: false, attended: false });
    assert.equal(boot.event, 'bootstrapped');
    assert.equal(existsSync(join(root, 'bin', 'switchframe')), true, 'POSIX outer switchframe stub must exist');
    if (process.platform === 'linux') {
      assert.equal(boot.schedule.backend, 'systemd-user');
      assert.ok(boot.schedule.servicePath && existsSync(boot.schedule.servicePath), 'systemd --user unit file must be authored');
      const unitBody = readFileSync(boot.schedule.servicePath, 'utf8');
      assert.match(unitBody, /ExecStart=\/usr\/bin\/env -i /u);
      assert.match(unitBody, /KillMode=process/u);
      assert.match(unitBody, /Restart=on-failure/u);
    }

    // 2. Doctor runs cleanly on POSIX (portable git discovery + OS task inspection).
    const doc = await doctor(root);
    assert.equal(doc.tools.git.ok, true, 'Portable git check must succeed on POSIX');
    assert.equal(doc.task.checked, true);

    // 3. Stage a gated release, verify `exportGates` + `drainGates` planHash drift refusal & batch drain.
    writeFileSync(join(draftDir, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'demo',
      rootCommand: 'demo',
      manifestDir: 'manifest',
      release: { version: '2.0.0' },
      gates: [{ id: 'elev-step', kind: 'elevated', title: 'Install host prerequisite' }],
      apps: [{ id: 'hello', kind: 'command', runtime: 'node', entrypoint: 'apps/hello.mjs', commands: ['hello'] }],
    }, null, 2));
    promote(draftDir, stagingDir);
    const recGated = await reconcile(root, {}, { skipSelfUpdate: true });
    assert.equal(recGated.suites.demo.event, 'gated');

    const exported = exportGates(root);
    assert.equal(exported.schemaVersion, 1);
    assert.equal(exported.pendingCount, 1);
    assert.equal(exported.requiresElevation, true);
    assert.equal(exported.items[0].gateId, 'elev-step');

    assert.throws(
      () => drainGates(root, { planHash: '0'.repeat(64) }),
      /Gate plan drift detected/u,
    );
    const drained = drainGates(root, { planHash: exported.planHash, dedupeKey: 'posix-qual-1' });
    assert.equal(drained.event, 'drained');
    assert.equal(drained.releasedCount, 1);
    assert.equal(exportGates(root).pendingCount, 0);

    // 4. If native registration already started a Supervisor, verify IPC ping and shut it down
    //    cleanly before starting our short-poll budget-sampling instance!
    if (boot.schedule.registered) {
      for (let i = 0; i < 20; i++) {
        try {
          const nativePing = await sendSupervisorCommand(root, { cmd: 'ping' }, { timeoutMs: 500 });
          if (nativePing?.ok) {
            await sendSupervisorCommand(root, { cmd: 'shutdown' }, { timeoutMs: 2000 });
            await sleep(300);
            break;
          }
        } catch { /* Not bound yet or already exited. */ }
        await sleep(100);
      }
    }

    // Start isolated short-poll Supervisor over Unix domain socket, exercise live maintenance polls,
    // and sample actual Supervisor RSS & normalized per-minute CPU rate against budgets.json!
    const started = startSupervisor(root, { localWatchOnly: true, configPollMs: 150 });
    assert.equal(started.started, true, 'Short-poll isolated Supervisor must launch cleanly');
    let ping = null;
    for (let i = 0; i < 40; i++) {
      try {
        ping = await sendSupervisorCommand(root, { cmd: 'ping' }, { timeoutMs: 500 });
        if (ping?.ok) break;
      } catch { /* Wait for socket bind. */ }
      await sleep(100);
    }
    assert.equal(ping?.ok, true, 'POSIX Supervisor Unix-socket IPC ping must succeed');

    const budgets = JSON.parse(readFileSync(join(REPO_ROOT, 'budgets.json'), 'utf8'));
    // Let initial startup settle, then sample steady-state idle RSS and normalized CPU ms/min.
    await sleep(300);
    const t0 = Date.now();
    const beforeSample = process.platform === 'linux' ? sampleLinuxProcUsage(ping.pid) : null;
    await sleep(1500);
    const elapsedMs = Math.max(1, Date.now() - t0);
    const supSt = await sendSupervisorCommand(root, { cmd: 'status' }, { timeoutMs: 2000 });
    assert.equal(supSt.ok, true);
    assert.ok(supSt.configPolls >= 3, `Expected live Supervisor maintenance polls >= 3, got ${supSt.configPolls}`);
    const afterSample = process.platform === 'linux' ? sampleLinuxProcUsage(ping.pid) : null;
    if (beforeSample && afterSample && afterSample.rssMb !== null) {
      assert.ok(
        afterSample.rssMb <= budgets.idleBudget.supervisorMaxRssMb,
        `Live Supervisor RSS ${afterSample.rssMb.toFixed(1)} MiB > ${budgets.idleBudget.supervisorMaxRssMb} MiB`,
      );
      const cpuDeltaMs = Math.max(0, afterSample.cpuMs - beforeSample.cpuMs);
      const cpuMsPerMin = (cpuDeltaMs * 60_000) / elapsedMs;
      // Steady-state check at 150ms aggressive test poll (12000x faster than 30m production poll);
      // scale against ceiling so runaway busy-loops fail immediately.
      assert.ok(
        cpuMsPerMin <= budgets.idleBudget.supervisorMaxCpuMsPerMin * 2,
        `Live Supervisor normalized CPU ${cpuMsPerMin.toFixed(1)} ms/min exceeded budget`,
      );
    }

    const st = status(root);
    assert.equal(st.syncRoot.found, true);
    assert.equal(st.syncRoot.path, syncDir);

    // 4b. CI perf bar: 150-file git-main suite install must finish within budgets.json maxBatchedPrepareMs.
    const perfCount = budgets.gitCommitReadBudget.sampleFileCount;
    const perfPrepareBudgetMs = budgets.gitCommitReadBudget.maxBatchedPrepareMs[process.platform] ?? 2000;
    const perfDraft = join(workDir, 'perf-150-draft');
    const perfRepo = join(workDir, 'perf-150-repo');
    const perfSuiteRoot = join(workDir, 'perf-150-suite');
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
    promote(perfDraft, perfRepo);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Switchframe CI',
      GIT_AUTHOR_EMAIL: 'ci@example.invalid',
      GIT_COMMITTER_NAME: 'Switchframe CI',
      GIT_COMMITTER_EMAIL: 'ci@example.invalid',
    };
    execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: perfRepo, env: gitEnv });
    execFileSync('git', ['add', '--all'], { cwd: perfRepo, env: gitEnv });
    execFileSync('git', ['commit', '--quiet', '-m', 'seed 150-file suite'], { cwd: perfRepo, env: gitEnv });

    const cfgNow = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
    cfgNow.suites['perf-150'] = { mode: 'git-main', repo: perfRepo, branch: 'main', installRoot: perfSuiteRoot };
    writeFileSync(join(root, 'config.json'), JSON.stringify(cfgNow, null, 2));
    const perfRec = await reconcile(root, {}, { skipSelfUpdate: true });
    const perfSuiteRes = perfRec.suites['perf-150'];
    assert.equal(perfSuiteRes.event, 'updated');
    assert.equal(perfSuiteRes.withinBudgets.prepare, true);
    assert.ok(
      perfSuiteRes.timingsMs.prepare <= perfPrepareBudgetMs,
      `150-file git-main prepare took ${perfSuiteRes.timingsMs.prepare}ms > budget ${perfPrepareBudgetMs}ms`,
    );

    const shut = await sendSupervisorCommand(root, { cmd: 'shutdown' }, { timeoutMs: 3000 });
    assert.equal(shut.ok, true);
    await sleep(200);

    // 5. Uninstall removes OS unit/plist and cleans up root cleanly.
    const un = uninstall(root, { removeFiles: true, removeSuiteFiles: true });
    assert.equal(un.event, 'uninstalled');
    if (process.platform === 'linux') {
      assert.equal(un.task.backend, 'systemd-user');
      assert.equal(un.task.removed, true);
    }
    console.log(JSON.stringify({
      ok: true,
      platform: process.platform,
      nativeSystemdAvailable: Boolean(boot.schedule.registered),
      liveSupervisorRssMb: afterSample?.rssMb ?? null,
      liveSupervisorPolls: supSt.configPolls,
    }));
  } finally {
    try { uninstall(root, { removeFiles: true, removeSuiteFiles: true }); } catch {}
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = origXdg;
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
