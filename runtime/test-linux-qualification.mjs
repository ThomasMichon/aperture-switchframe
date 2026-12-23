#!/usr/bin/env node
/**
 * Tier 2 POSIX/Linux OS-boundary qualification suite for aperture-switchframe.
 * Verifies native bootstrap, systemd --user unit authoring, detached/systemd Supervisor
 * lifecycle over Unix domain sockets, gate export + planHash-bound drain, doctor, and uninstall
 * inside an isolated temporary root (zero writes to host user config).
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  bootstrap, doctor, drainGates, exportGates, promote, reconcile, sendSupervisorCommand,
  startSupervisor, status, uninstall,
} from './manager.mjs';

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
      assert.match(unitBody, /ExecStart=/u);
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

    // 4. Start Supervisor over Unix domain socket, ping, inspect status, and shut down cleanly.
    const started = startSupervisor(root, { localWatchOnly: true, configPollMs: 60000 });
    assert.equal(started.started, true);
    let ping = null;
    for (let i = 0; i < 40; i++) {
      try {
        ping = await sendSupervisorCommand(root, { cmd: 'ping' }, { timeoutMs: 500 });
        if (ping?.ok) break;
      } catch { /* Wait for socket bind. */ }
      await sleep(100);
    }
    assert.equal(ping?.ok, true, 'POSIX Supervisor Unix-socket IPC ping must succeed');

    const st = status(root);
    assert.equal(st.syncRoot.found, true);
    assert.equal(st.syncRoot.path, syncDir);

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
    console.log(JSON.stringify({ ok: true, platform: process.platform }));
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
