import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FILE_LIMIT, activeSuitePolicies, defaultRoot, loadoutDir, loadoutPointerPath,
  normalizeLocalPath, readEffectiveLoadout, readJson, resolveSuiteDir,
} from './store.mjs';
import { runSuiteAppCommandAsync, runSuiteCommandAsync, serveSuiteApp } from './suite-app.mjs';

let managerModPromise = null;
function loadManager() {
  if (!managerModPromise) managerModPromise = import('./manager.mjs');
  return managerModPromise;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const multiFlags = {};
  let passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      let val;
      if (!next || next.startsWith('--')) val = true;
      else { val = next; i++; }
      flags[key] = val;
      if (!multiFlags[key]) multiFlags[key] = [];
      multiFlags[key].push(val);
    } else {
      positional.push(token);
    }
  }
  return { positional, flags, multiFlags, passthrough };
}

function getSuiteDirFromConfig(root, suiteId) {
  if (typeof suiteId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(suiteId)) {
    throw new Error(`Invalid suite ID: "${suiteId}"`);
  }
  const cfgPath = join(root, 'config.json');
  if (!existsSync(cfgPath)) {
    if (existsSync(join(root, 'current-manager.json'))) {
      throw new Error(`Managed Switchframe root is missing config.json: ${cfgPath}`);
    }
    return resolveSuiteDir(root, suiteId, null);
  }
  const cfg = readJson(cfgPath, FILE_LIMIT);
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || !cfg.suites || typeof cfg.suites !== 'object') {
    throw new Error(`Invalid config.json at ${cfgPath}`);
  }
  let applied = null;
  if (existsSync(loadoutPointerPath(root))) {
    applied = readEffectiveLoadout(root).snapshot;
  } else if (existsSync(join(loadoutDir(root), 'applied.json'))) {
    applied = readJson(join(loadoutDir(root), 'applied.json'), FILE_LIMIT);
  }
  const enrolled = activeSuitePolicies(cfg, applied);
  if (Object.prototype.hasOwnProperty.call(enrolled, suiteId)) {
    return resolveSuiteDir(root, suiteId, enrolled[suiteId]);
  }
  // Fail closed for withdrawn or still-pending loadout suites so stale outer command stubs never bypass withdrawal!
  if (cfg.loadout?.allowedSuites && Object.prototype.hasOwnProperty.call(cfg.loadout.allowedSuites, suiteId)) {
    throw new Error(`Suite "${suiteId}" is not currently enrolled (withdrawn or awaiting loadout gate release)`);
  }
  throw new Error(`Suite "${suiteId}" is not enrolled in ${cfgPath}`);
}

export async function main(argv, context = {}) {
  const { positional, flags, multiFlags, passthrough } = parseArgs(argv);
  const [command, ...rest] = positional;
  const root = flags.root ? normalizeLocalPath(flags.root) : (context.root || defaultRoot());

  // Ultra-fast paths: execute suite commands without eagerly importing manager/git/os-supervisor (~4,500 LOC)!
  if (command === 'suite-cmd') {
    const suiteId = flags.suite || rest[0];
    if (!suiteId) throw new Error('Usage: suite-cmd --suite <suite-id> [-- <subcommand> [args...]]');
    const subArgs = passthrough.length > 0 ? passthrough : (flags.suite ? rest : rest.slice(1));
    const res = await runSuiteCommandAsync(getSuiteDirFromConfig(root, suiteId), subArgs, { root });
    if (res.dispatched) {
      if (res.exitCode !== undefined && res.exitCode !== 0) process.exitCode = res.exitCode;
    } else {
      console.log(JSON.stringify(res));
    }
    return;
  }

  if (command === 'run-app') {
    const suiteId = flags.suite || rest[0];
    const appId = flags.app || rest[1];
    if (!suiteId || !appId) throw new Error('Usage: run-app --suite <suite-id> --app <app-or-cmd> [-- args...]');
    const res = await runSuiteAppCommandAsync(getSuiteDirFromConfig(root, suiteId), appId, passthrough, { root });
    if (res.status === 'ready' && res.legacy) console.log(JSON.stringify(res.legacy));
    if (res.exitCode !== undefined && res.exitCode !== 0) process.exitCode = res.exitCode;
    return;
  }

  if (command === 'serve-app') {
    const suiteId = flags.suite || rest[0];
    if (!suiteId) throw new Error('Usage: serve-app --suite <suite-id> [--interval-ms 10000] [--heartbeat-ms 60000] [--max-lifetime-ms 0]');
    const intervalMs = flags['interval-ms'] ? Number(flags['interval-ms']) : 10000;
    const heartbeatMs = flags['heartbeat-ms'] ? Number(flags['heartbeat-ms']) : 60000;
    const maxLifetimeMs = flags['max-lifetime-ms'] ? Number(flags['max-lifetime-ms']) : 0;
    const { port } = await serveSuiteApp(getSuiteDirFromConfig(root, suiteId), { intervalMs, heartbeatMs, maxLifetimeMs });
    console.log(JSON.stringify({ event: 'serving', suiteId, pid: process.pid, port }));
    return;
  }

  const {
    bootstrap, clearSquawks, doctor, drainGates, exportGates, gc, ledger, listGates, listSquawks, promote,
    reconcile, reconcileUnlocked, recordSquawk, releaseGates, resolveBootstrapParams, rollbackManager, rollbackSuite,
    runInteractiveInit, runSupervisor, selfCheck, sendSupervisorCommand, startResidentApp, startSupervisor,
    status, uninstall,
  } = await loadManager();

  if (command === 'init') {
    const result = await runInteractiveInit({ root, flags, multiFlags });
    console.log(JSON.stringify(result));
    if (result.event === 'init-cancelled') process.exitCode = 1;
    return;
  }

  if (command === 'bootstrap') {
    // Env vars may supply optional bootstrap parameters ONLY here during bootstrap execution.
    const bp = resolveBootstrapParams(rest, flags, process.env);
    if (!bp.configPath) {
      throw new Error('Usage: bootstrap <config.json> [--root <dir>] [--no-schedule] [--no-uac]');
    }
    const result = await bootstrap(bp.configPath, bp.root, {
      registerSchedule: bp.registerSchedule,
      allowUac: bp.allowUac,
      versionLabel: bp.versionLabel,
      attended: bp.attended,
    });
    console.log(JSON.stringify(result));
    return;
  }

  if (command === 'reconcile' || command === 'check') {
    const fn = flags.unlocked ? reconcileUnlocked : reconcile;
    const result = await fn(root, context, {
      attended: Boolean(flags.attended),
      skipSelfUpdate: Boolean(flags['skip-self-update']),
      localOnly: Boolean(flags['local-only']),
      onlySuite: typeof flags.suite === 'string' ? flags.suite : null,
    });
    console.log(JSON.stringify(result));
    return;
  }

  if (command === 'gc') {
    console.log(JSON.stringify(gc(root)));
    return;
  }

  if (command === 'ledger') {
    console.log(JSON.stringify(ledger(root), null, 2));
    return;
  }

  if (command === 'doctor') {
    console.log(JSON.stringify(await doctor(root)));
    return;
  }

  if (command === 'rollback') {
    if (flags.manager) {
      console.log(JSON.stringify(rollbackManager(root, {
        targetVersion: typeof flags.slot === 'string' ? flags.slot : (typeof flags.version === 'string' ? flags.version : null),
        releaseHold: Boolean(flags['release-hold']),
      })));
      return;
    }
    const suiteId = flags.suite || rest[0];
    if (!suiteId) throw new Error('Usage: rollback (--suite <suite-id> [--slot <slot-id>] | --manager [--slot <version>] [--release-hold])');
    console.log(JSON.stringify(rollbackSuite(root, suiteId, {
      targetSlot: typeof flags.slot === 'string' ? flags.slot : null,
    })));
    return;
  }

  if (command === 'gate') {
    const [sub] = rest;
    const requireStringFlag = name => {
      if (flags[name] === undefined) return null;
      if (typeof flags[name] !== 'string' || !flags[name].trim()) {
        throw new Error(`Flag --${name} requires a non-empty value`);
      }
      return flags[name].trim();
    };
    if (!sub || sub === 'list' || sub === 'status') {
      console.log(JSON.stringify(listGates(root, {
        suiteId: requireStringFlag('suite'),
      })));
      return;
    }
    if (sub === 'export') {
      console.log(JSON.stringify(exportGates(root, {
        suiteId: requireStringFlag('suite'),
        includeLoadout: !flags['no-loadout'],
      })));
      return;
    }
    if (sub === 'drain') {
      if (flags['include-loadout'] !== undefined && flags['include-loadout'] !== true) {
        throw new Error('Flag --include-loadout does not accept a value (pass bare --include-loadout)');
      }
      const planHash = requireStringFlag('plan-hash');
      if (!planHash) {
        throw new Error('Flag --plan-hash <sha256> is required for `gate drain` (run `gate export` first)');
      }
      console.log(JSON.stringify(drainGates(root, {
        planHash,
        includeLoadout: flags['include-loadout'] === true,
        dedupeKey: requireStringFlag('dedupe-key'),
        releasedBy: requireStringFlag('by') || 'maintain',
      })));
      return;
    }
    if (sub === 'release') {
      if (flags.all !== undefined && flags.all !== true) {
        throw new Error('Flag --all does not accept a value (pass bare --all)');
      }
      if (flags.loadout !== undefined && flags.loadout !== true) {
        throw new Error('Flag --loadout does not accept a value (pass bare --loadout)');
      }
      console.log(JSON.stringify(releaseGates(root, {
        suiteId: requireStringFlag('suite'),
        gateId: requireStringFlag('gate'),
        all: flags.all === true,
        loadout: flags.loadout === true,
        expectedRevision: requireStringFlag('revision'),
        dedupeKey: requireStringFlag('dedupe-key'),
        releasedBy: requireStringFlag('by') || 'operator',
      })));
      return;
    }
    throw new Error('Usage: gate <list|export|drain|release> [--suite <id> | --all | --loadout --revision <digest>] [--gate <id>] [--plan-hash <sha256>] [--include-loadout] [--revision <sha>] [--dedupe-key <key>]');
  }

  if (command === 'status') {
    console.log(JSON.stringify(status(root)));
    return;
  }

  if (command === 'squawk') {
    if (flags.suite !== undefined && (typeof flags.suite !== 'string' || !flags.suite.trim())) {
      throw new Error('Flag --suite requires a non-empty suite ID');
    }
    const suiteId = typeof flags.suite === 'string' ? flags.suite.trim() : null;
    if (flags.clear) {
      console.log(JSON.stringify(clearSquawks(root, { suiteId })));
      return;
    }
    if (flags.list || (!flags.reason && rest.length === 0)) {
      console.log(JSON.stringify(listSquawks(root)));
      return;
    }
    const reason = typeof flags.reason === 'string' ? flags.reason : rest.join(' ');
    const severity = typeof flags.severity === 'string' ? flags.severity : 'block';
    const source = typeof flags.source === 'string' ? flags.source : 'operator';
    console.log(JSON.stringify(recordSquawk(root, { suiteId, reason, severity, source })));
    return;
  }

  if (command === 'self-check') {
    console.log(JSON.stringify(selfCheck(root)));
    return;
  }

  if (command === 'promote') {
    const [src, dst] = rest;
    if (!src || !dst) throw new Error('Usage: promote <input-dir> <target-staging-dir> [--simulate-release <dir>] [--release-repo <owner/repo>] [--release-tag <tag>] [--keep-releases <N>]');
    console.log(JSON.stringify(promote(src, dst, {
      simulateReleaseDir: typeof flags['simulate-release'] === 'string' ? flags['simulate-release'] : null,
      releaseRepo: typeof flags['release-repo'] === 'string' ? flags['release-repo'] : null,
      releaseTag: typeof flags['release-tag'] === 'string' ? flags['release-tag'] : null,
      ...(flags['keep-releases'] ? { keepSimulatedReleases: Number(flags['keep-releases']) } : {}),
    })));
    return;
  }

  if (command === 'supervisor' || command === 'daemon') {
    await runSupervisor(root, {
      localWatchOnly: Boolean(flags['local-only']),
      configPollMs: flags['config-poll-ms'] ? Number(flags['config-poll-ms']) : null,
      skipInitialReconcile: Boolean(flags['skip-initial-reconcile']),
    });
    return;
  }

  if (command === 'start-supervisor' || command === 'start-daemon') {
    console.log(JSON.stringify(startSupervisor(root, {
      localWatchOnly: Boolean(flags['local-only']),
      configPollMs: flags['config-poll-ms'] ? Number(flags['config-poll-ms']) : null,
    })));
    return;
  }

  if (command === 'service') {
    const [sub, target] = rest;
    if (!sub) throw new Error('Usage: service <ping|status|reload-config|reconcile|restart|stop|gc|shutdown> [suite/app]');
    if (sub === 'ping' || sub === 'status' || sub === 'reload-config' || sub === 'gc' || sub === 'shutdown') {
      console.log(JSON.stringify(await sendSupervisorCommand(root, { cmd: sub })));
      return;
    }
    if (sub === 'reconcile') {
      let suiteId = null;
      if (flags.suite !== undefined) {
        if (typeof flags.suite !== 'string' || !flags.suite.trim()) {
          throw new Error('Flag --suite requires a non-empty suite ID');
        }
        suiteId = flags.suite.trim();
      }
      console.log(JSON.stringify(await sendSupervisorCommand(root, {
        cmd: 'reconcile',
        ...(suiteId !== null ? { suiteId } : {}),
        ...(flags['local-only'] ? { localOnly: true } : {}),
        ...(typeof flags.reason === 'string' && flags.reason.trim() ? { reason: flags.reason.trim() } : {}),
      })));
      return;
    }
    if (sub === 'restart' || sub === 'stop') {
      const [suiteId, appId] = (target || '').split('/');
      if (!suiteId || !appId) throw new Error(`Usage: service ${sub} <suite-id>/<app-id>`);
      console.log(JSON.stringify(await sendSupervisorCommand(root, {
        cmd: sub === 'restart' ? 'restart-service' : 'stop-service',
        suiteId,
        appId,
      })));
      return;
    }
    throw new Error(`Unknown service subcommand: ${sub}`);
  }

  if (command === 'start-app') {
    const suiteId = flags.suite || rest[0];
    if (!suiteId) throw new Error('Usage: start-app --suite <suite-id>');
    console.log(JSON.stringify(startResidentApp(root, suiteId)));
    return;
  }

  if (command === 'uninstall') {
    const result = uninstall(root, {
      removeFiles: Boolean(flags['remove-files']),
      removeSuiteFiles: Boolean(flags['remove-suites']),
    });
    console.log(JSON.stringify(result));
    if (result.event === 'uninstall-incomplete') process.exitCode = 1;
    return;
  }

  throw new Error('Commands: init | bootstrap | check | reconcile | gc | gate | rollback | doctor | supervisor | start-supervisor | service | status | self-check | promote | suite-cmd | run-app | serve-app | start-app | uninstall');
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(normalizeLocalPath(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).catch(err => {
    console.error(err.message);
    if (err.remediation) console.error(JSON.stringify({ event: 'auth-remediation-required', ...err.remediation }));
    process.exitCode = 1;
  });
}

