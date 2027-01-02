import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { copyFileSync, cpSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import { main as cliMain } from './cli.mjs';
import { validateBranch, validateRepoUrl, classifyRemote, createCommitReader, parseCatFileBatchOutput } from './git.mjs';
import {
  RUNTIME_FILES, buildInteractiveInitConfig, buildWindowsTaskXml, classifyReleaseTrack, clearSquawks,
  createJobDispatchCoordinator, drainGates, exportGates,
  formatInitConfirmationSummary, installSuiteFootprint, ledger as readLedgerFromManager, listSquawks, parseSuiteFlagEntry,
  promote, readGitFootprint, readManagerFilesFromCommit, reconcile, recordSquawk, releaseGates, rollbackManager, rollbackSuite, runInteractiveInit, selfCheck, sendSupervisorCommand, shouldAllowCommittedServiceLaunch, status,
  suggestDefaultMachineId, sweepSupersededServicePeers, syncSharedPeerBin, uninstall, validateConfig,
} from './manager.mjs';
import {
  ensureSystemdUserKillMode, launchdLabel, launchdPlistPath, queryLaunchdAgent, querySystemdUserService,
  registerLaunchdAgent, registerSystemdUserService, renderLaunchdPlist, renderSystemdUserService,
  renderSystemdUserTimer, resolveSyncRoot, systemdUnitBase, triggerLaunchdAgent,
  triggerSystemdUserService, unregisterLaunchdAgent, unregisterSystemdUserService,
} from './os-supervisor.mjs';
import {
  appliedLedgerPath, assertLedgerCompatible, assertRollbackStateCompatible, assertSafeRelPath, buildMinimalEnv,
  decodeLocalOverrides, decodeSuiteManifest, decodeTrackedLoadout, digest, jobMatchesSlotChange, mergeVersionedState,
  normalizeJobOnSlotChange, readAppliedLedger, readJson, readVersionedState, reconcileDesiredStateLedger, resolveContainedPath,
  resolveEffectiveLoadout, resolveStateDirPath, sharedBinDir, sweepOrphanedLedgerResources, writeJson,
} from './store.mjs';
import { canRunInProcessNodeApp, runGarbageCollection, runSuiteAppCommandAsync, runSuiteCommand } from './suite-app.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMPAT_FIXTURES = join(REPO_ROOT, 'fixtures', 'state-compat');

describe('switchframe pure unit contracts', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'sf-unit-'));
  after(() => rmSync(workDir, { recursive: true, force: true }));

  test('buildMinimalEnv strips caller SSH and Copilot vars while keeping OS essentials', () => {
    const prev = { SSH_CONNECTION: process.env.SSH_CONNECTION, COPILOT_TEST: process.env.COPILOT_TEST };
    process.env.SSH_CONNECTION = '1.2.3.4 1 2 3';
    process.env.COPILOT_TEST = 'leak';
    try {
      const env = buildMinimalEnv({ extraEnv: { APERTURE_UNIT: 'ok' } });
      assert.equal(env.SSH_CONNECTION, undefined);
      assert.equal(env.COPILOT_TEST, undefined);
      assert.equal(env.APERTURE_UNIT, 'ok');
      if (process.platform === 'win32') {
        assert.ok(env.SystemRoot || env.SYSTEMROOT);
        assert.ok(env.ProgramData || env.PROGRAMDATA);
      }
    } finally {
      if (prev.SSH_CONNECTION === undefined) delete process.env.SSH_CONNECTION; else process.env.SSH_CONNECTION = prev.SSH_CONNECTION;
      if (prev.COPILOT_TEST === undefined) delete process.env.COPILOT_TEST; else process.env.COPILOT_TEST = prev.COPILOT_TEST;
    }
  });

  test('path containment and safe relative path checks reject traversal', () => {
    assert.equal(assertSafeRelPath('modules/app.mjs'), 'modules/app.mjs');
    assert.throws(() => assertSafeRelPath('../escape.mjs'));
    assert.throws(() => assertSafeRelPath('/abs/path'));
    assert.throws(() => resolveContainedPath(workDir, '../outside'));
    assert.equal(resolveContainedPath(workDir, 'a/b.json'), join(workDir, 'a', 'b.json'));
  });

  test('atomic writeJson/readJson roundtrip and SHA-256 digest determinism', () => {
    const p = join(workDir, 'state.json');
    const payload = { schemaVersion: 1, slot: 'v1', unknownFutureKey: { nested: true } };
    writeJson(p, payload);
    const read = readJson(p);
    assert.deepEqual(read, payload);
    assert.equal(digest(Buffer.from('switchframe')), digest(Buffer.from('switchframe')));
    assert.equal(digest(Buffer.from('switchframe')).length, 64);
  });

  test('git branch, repo URL validation, and remote classification', () => {
    assert.equal(validateBranch('main'), 'main');
    assert.equal(validateBranch('current'), 'current');
    assert.equal(validateBranch('stable'), 'stable');
    assert.throws(() => validateBranch('bad..branch'));
    assert.equal(classifyRemote('https://github.com/example/repo.git').hostKind, 'github');
    assert.equal(classifyRemote('https://dev.azure.com/org/proj/_git/repo').hostKind, 'ado');
    assert.throws(() => validateRepoUrl('--upload-pack=evil'));
  });

  test('4-layer dynamic loadout resolution precedence and validateConfig defaults', () => {
    const cfg = validateConfig({
      schemaVersion: 1,
      product: { mode: 'git-main', repo: 'https://github.com/example/sf.git', branch: 'current' },
      suites: {
        'suite-a': { mode: 'git-main', repo: 'https://github.com/example/suite-a.git', branch: 'current' },
      },
    });
    assert.equal(cfg.product.branch, 'current');

    const trackedDoc = decodeTrackedLoadout(Buffer.from(JSON.stringify({
      format: 1,
      defaults: { apps: { 'suite-a': { svc: { enabled: true, settings: { level: 'info' } } } } },
      machines: { m1: { suites: ['suite-a'], apps: { 'suite-a': { svc: { enabled: true, settings: { region: 'west' } } } } } },
    })), 'm1');
    const localOverrides = decodeLocalOverrides(Buffer.from(JSON.stringify({
      format: 1,
      apps: { 'suite-a': { svc: { enabled: false, settings: { level: 'debug' } } } },
    })));
    const eff = resolveEffectiveLoadout({
      root: workDir,
      cfg,
      trackedDoc,
      localOverrides,
      suiteSnapshots: {
        'suite-a': {
          format: 'suite-v1',
          revision: 'rev1234567890abcdef',
          slotDir: workDir,
          apps: [{ id: 'svc', kind: 'service' }],
          configDefaults: { svc: { enabled: true, settings: { base: 1 } } },
        },
      },
    });
    assert.equal(eff.apps['suite-a'].svc.enabled, false);
    assert.deepEqual(eff.apps['suite-a'].svc.settings, { base: 1, level: 'debug', region: 'west' });
  });

  test('cross-release state contract: N-1 legacy read, N+1 unknown-field preservation, and v2 rollback refusal', () => {
    // 1. N-1 legacy unversioned config reads cleanly as schemaVersion 1.
    const legacyCfg = readVersionedState(join(COMPAT_FIXTURES, 'n-minus-1-legacy-config.json'));
    assert.equal(legacyCfg.schemaVersion, 1);
    const validatedLegacy = validateConfig(legacyCfg);
    assert.equal(validatedLegacy.cadenceMinutes, 60);

  // 2. N+1 config with unknown fields (top-level AND nested) reads cleanly, never grants authority, and preserves unknown fields on RMW.
    const futureCfgCopy = join(workDir, 'future-config.json');
    const futureSrc = readJson(join(COMPAT_FIXTURES, 'n-plus-1-future-config.json'));
    futureSrc.product = { ...futureSrc.product, futureProductHint: 'keep-me' };
    writeJson(futureCfgCopy, futureSrc);
    const futureCfg = readVersionedState(futureCfgCopy);
    assert.equal(futureCfg.schemaVersion, 1);
    const validatedFuture = validateConfig(futureCfg);
    assert.equal(validatedFuture.futureFlag, undefined, 'Unknown N+1 fields must never become active config authority');
    const mergedCfg = mergeVersionedState(futureCfg, { cadenceMinutes: 120, product: { branch: 'stable' } }, { label: 'config.json' });
    writeJson(futureCfgCopy, mergedCfg);
    const rereadCfg = readVersionedState(futureCfgCopy);
    assert.equal(rereadCfg.cadenceMinutes, 120);
    assert.equal(rereadCfg.product.branch, 'stable');
    assert.equal(rereadCfg.product.futureProductHint, 'keep-me', 'Unknown nested N+1 fields must be preserved on RMW');
    assert.deepEqual(rereadCfg.futureFlag, futureCfg.futureFlag, 'Unknown top-level N+1 fields must be preserved verbatim on RMW');

    // 3. N+1 current.json preserves unknown metadata on RMW.
    const futureCur = readVersionedState(join(COMPAT_FIXTURES, 'n-plus-1-future-current.json'));
    const updatedCur = mergeVersionedState(futureCur, { generation: 5 }, { label: 'current.json' });
    assert.deepEqual(updatedCur.futureSelectionMetadata, futureCur.futureSelectionMetadata);

    // 4. Breaking schemaVersion 2 is refused BEFORE selection/rollback, naming the file.
    const v2Path = join(COMPAT_FIXTURES, 'breaking-v2-current.json');
    assert.throws(() => readVersionedState(v2Path, { label: 'demo/current.json' }), /Unsupported schemaVersion 2 in demo\/current\.json/u);
    const v2Raw = readJson(v2Path);
    assert.throws(() => assertRollbackStateCompatible(v2Raw, null, { suiteId: 'demo' }), /Refusing rollback for demo before selection/u);
    assert.throws(
      () => assertRollbackStateCompatible({ schemaVersion: 1, stateSchemaVersion: 2 }, {}, { suiteId: 'demo' }),
      /stateSchemaVersion 2, but target slot supports <= 1/u,
    );
  });

  test('retired host python-wheels, node-packages, and non-Node runtimes are rejected during manifest decode', () => {
    const suiteBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      suiteId: 'bad-suite',
      manifestDir: 'manifest',
      release: { version: '1.0.0' },
      apps: [{ id: 'a', kind: 'command', runtime: 'node', environment: 'deps', entrypoint: 'a.mjs', commands: ['a'] }],
    }));
    for (const retiredKind of ['python-wheels', 'node-packages']) {
      assert.throws(
        () => decodeSuiteManifest(suiteBytes, rel => {
          if (rel.includes('manifest/envs/deps.')) {
            return Buffer.from(JSON.stringify({ kind: retiredKind, packages: [] }));
          }
          if (rel === 'manifest/files.json') return Buffer.from(JSON.stringify({ files: { 'a.mjs': '0'.repeat(64) } }));
          return null;
        }, 'win32-x64'),
        new RegExp(`Host-side "${retiredKind}" provisioning is retired`, 'u'),
      );
    }
    const pySuiteBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      suiteId: 'py-suite',
      manifestDir: 'manifest',
      release: { version: '1.0.0' },
      apps: [{ id: 'py', kind: 'command', runtime: 'python', entrypoint: 'a.py', commands: ['py'] }],
    }));
    assert.throws(
      () => decodeSuiteManifest(pySuiteBytes, rel => (rel === 'manifest/files.json' ? Buffer.from(JSON.stringify({ files: { 'a.py': '0'.repeat(64) } })) : null), 'win32-x64'),
      /Unsupported host app runtime "python"/u,
    );
  });

  test('buildWindowsTaskXml produces LeastPrivilege InteractiveToken Priority-4 XML with safe escaping', () => {
    const xml = buildWindowsTaskXml({
      args: '--headless "C:\\Program Files\\node.exe" "C:\\a&b\\dispatch.mjs" supervisor',
      userId: 'DOMAIN\\alice',
      repeatMinutes: 30,
      includeLogon: true,
      executionTimeLimit: 'PT0S',
      priority: 4,
    });
    assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/u);
    assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/u);
    assert.match(xml, /<Priority>4<\/Priority>/u);
    assert.match(xml, /<Command>conhost\.exe<\/Command>/u);
    assert.match(xml, /C:\\a&amp;b\\dispatch\.mjs/u);
    assert.match(xml, /<UserId>DOMAIN\\alice<\/UserId>/u);
  });

  test('resolveEffectiveLoadout fault-isolates invalid or retired suite slots so healthy suites still publish', () => {
    const sfRoot = join(workDir, 'fault-iso-sf');
    const brokenDir = join(sfRoot, 'suites', 'legacy-py');
    const brokenSlot = join(brokenDir, 'v', 'slot-py');
    mkdirSync(join(brokenSlot, 'manifest'), { recursive: true });
    writeFileSync(join(brokenDir, 'current.json'), JSON.stringify({
      format: 'suite-v1', slotLayout: 'v', generation: 1, slotId: 'slot-py', revision: '1'.repeat(64),
    }));
    writeFileSync(join(brokenSlot, 'manifest', 'files.json'), JSON.stringify({ files: { 'a.py': '0'.repeat(64) } }));
    writeFileSync(join(brokenSlot, 'suite.json'), JSON.stringify({
      schemaVersion: 1, suiteId: 'legacy-py', manifestDir: 'manifest', release: { version: '1.0.0' },
      apps: [{ id: 'py', kind: 'command', runtime: 'python', entrypoint: 'a.py', commands: ['py'] }],
    }));

    const okDir = join(sfRoot, 'suites', 'healthy-node');
    const okSuiteBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, suiteId: 'healthy-node', manifestDir: 'manifest', release: { version: '1.0.0' },
      apps: [{ id: 'svc', kind: 'service', runtime: 'node', entrypoint: 'a.mjs' }],
    }));
    const okFilesBytes = Buffer.from(JSON.stringify({ files: { 'a.mjs': '0'.repeat(64) } }));
    const okDecoded = decodeSuiteManifest(okSuiteBytes, rel => (rel === 'manifest/files.json' ? okFilesBytes : null));
    const okSlot = join(okDir, 'v', okDecoded.shortSlotId);
    mkdirSync(join(okSlot, 'manifest'), { recursive: true });
    writeFileSync(join(okDir, 'current.json'), JSON.stringify({
      format: 'suite-v1', slotLayout: 'v', generation: 2, slotId: okDecoded.shortSlotId, revision: okDecoded.revision,
    }));
    writeFileSync(join(okSlot, 'manifest', 'files.json'), okFilesBytes);
    writeFileSync(join(okSlot, 'suite.json'), okSuiteBytes);

    const cfg = {
      suites: {
        'legacy-py': { mode: 'git-main', installRoot: brokenDir },
        'healthy-node': { mode: 'git-main', installRoot: okDir },
        'bound-target': { mode: 'git-main', installRoot: okDir },
      },
      harnessOverlays: {
        'bound-target': 'legacy-py',
      },
    };
    const snap = resolveEffectiveLoadout({ root: sfRoot, cfg });
    assert.ok(snap.suites['healthy-node'], 'Independent healthy suite must still publish in effective loadout');
    assert.equal(snap.suites['healthy-node'].generation, 2);
    assert.equal(snap.suites['legacy-py'], undefined);
    assert.match(snap.skippedSuites['legacy-py'], /Unsupported host app runtime "python"/u);
    assert.equal(snap.suites['bound-target'], undefined, 'Dependent target must defer when its bound harness overlay is unreadable');
    assert.match(snap.skippedSuites['bound-target'], /Bound harness "legacy-py" unreadable/u);
    // Pending crash-retry guard must refuse launching skipped, mismatched, or corrupt-loadout suites.
    assert.equal(shouldAllowCommittedServiceLaunch({ snapshot: snap }, 'bound-target', okDecoded.revision), false);
    assert.equal(shouldAllowCommittedServiceLaunch({ snapshot: snap }, 'healthy-node', okDecoded.revision), true);
    assert.equal(shouldAllowCommittedServiceLaunch({ snapshot: snap }, 'healthy-node', 'f'.repeat(64)), false);
    assert.equal(shouldAllowCommittedServiceLaunch({ corrupt: true }, 'healthy-node', okDecoded.revision), false);
  });

  test('shared peer bin emits switchframe alongside per-suite rootCommand stubs, rejects collisions, and resolves via commandNamespaces', () => {
    const sfRoot = join(workDir, 'peer-bin-test', 'switchframe');
    mkdirSync(join(sfRoot, 'bin'), { recursive: true });
    writeFileSync(join(sfRoot, 'bin', 'dispatch.mjs'), '// dispatch stub\n');

    const makeSuite = (suiteId, rootCommand, aliases = {}, marker = 'ok') => {
      const sDir = join(workDir, 'peer-bin-test', suiteId);
      const entryBytes = Buffer.from(`import { writeFileSync } from 'node:fs'; const i = process.argv.indexOf('--out'); writeFileSync(process.argv[i + 1], JSON.stringify(process.argv.slice(2)));\n`);
      const entrySha = digest(entryBytes);
      const suiteBytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        suiteId,
        rootCommand,
        aliases,
        manifestDir: 'manifest',
        release: { version: '1.0.0' },
        apps: [{ id: 'gantry', kind: 'command', runtime: 'node', entrypoint: 'cli.mjs', commands: ['gantry'] }],
      }));
      const filesBytes = Buffer.from(JSON.stringify({ files: { 'cli.mjs': entrySha } }));
      const decoded = decodeSuiteManifest(suiteBytes, rel => (rel === 'manifest/files.json' ? filesBytes : null));
      const slotDir = join(sDir, 'v', decoded.shortSlotId);
      mkdirSync(join(slotDir, 'manifest'), { recursive: true });
      writeFileSync(join(sDir, 'current.json'), JSON.stringify({
        format: 'suite-v1', slotLayout: 'v', suiteId, generation: 1, slotId: decoded.shortSlotId, revision: decoded.revision,
      }));
      writeFileSync(join(slotDir, 'manifest', 'files.json'), filesBytes);
      writeFileSync(join(slotDir, 'suite.json'), suiteBytes);
      writeFileSync(join(slotDir, 'cli.mjs'), entryBytes);
      return { sDir, decoded, marker };
    };

    const s1 = makeSuite('aperture-harness', 'aperture', { maintain: ['gantry', 'maintain'] });
    const s2 = makeSuite('citadel-harness', 'citadel');
    const sConflict = makeSuite('other-harness', 'aperture');
    const sReserved = makeSuite('bad-reserved', 'switchframe');

    // 1. Clean peers: switchframe + aperture + citadel all live in sharedBinDir(sfRoot).
    const cfgClean = validateConfig({
      suites: {
        'aperture-harness': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: s1.sDir },
        'citadel-harness': { mode: 'git-main', repo: 'https://github.com/example/c', installRoot: s2.sDir },
      },
    });
    const peerDir = sharedBinDir(sfRoot);
    mkdirSync(peerDir, { recursive: true });
    writeFileSync(join(peerDir, 'foreign-tool.cmd'), '@echo foreign\r\n');
    const r1 = syncSharedPeerBin(sfRoot, cfgClean, process.execPath, { registerUserPath: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.conflicts.length, 0);
    assert.ok(r1.stubs.switchframe && r1.stubs.aperture && r1.stubs.citadel);
    const ext = process.platform === 'win32' ? '.cmd' : '';
    assert.ok(existsSync(join(peerDir, `switchframe${ext}`)));
    assert.ok(existsSync(join(peerDir, `aperture${ext}`)));
    assert.ok(existsSync(join(peerDir, `citadel${ext}`)));
    assert.ok(existsSync(join(peerDir, 'foreign-tool.cmd')), 'Non-Switchframe files in shared bin must never be deleted');

    // 2. Binstub collision + reserved `switchframe` claim balk & reject with remediation!
    const cfgCollide = validateConfig({
      suites: {
        'aperture-harness': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: s1.sDir },
        'other-harness': { mode: 'git-main', repo: 'https://github.com/example/o', installRoot: sConflict.sDir },
        'bad-reserved': { mode: 'git-main', repo: 'https://github.com/example/r', installRoot: sReserved.sDir },
      },
    });
    const r2 = syncSharedPeerBin(sfRoot, cfgCollide, process.execPath, { registerUserPath: false });
    assert.equal(r2.ok, false);
    assert.equal(r2.conflicts.length, 2);
    assert.ok(r2.conflicts.some(c => c.kind === 'binstub-collision' && c.command === 'aperture' && c.suites.length === 2));
    assert.ok(r2.conflicts.some(c => c.kind === 'reserved-command' && c.command === 'switchframe'));
    assert.equal(r2.stubs.aperture, undefined, 'Colliding binstub must be rejected rather than silently overwritten');

    // 3. Explicit commandNamespaces resolves collision cleanly and prunes obsolete stubs!
    const cfgResolved = validateConfig({
      suites: {
        'aperture-harness': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: s1.sDir },
        'other-harness': { mode: 'git-main', repo: 'https://github.com/example/o', installRoot: sConflict.sDir },
      },
      commandNamespaces: { 'other-harness': 'alt' },
    });
    const r3 = syncSharedPeerBin(sfRoot, cfgResolved, process.execPath, { registerUserPath: false });
    assert.equal(r3.ok, true);
    assert.ok(r3.stubs.aperture && r3.stubs['alt-aperture']);
    assert.ok(existsSync(join(peerDir, `alt-aperture${ext}`)));
    assert.equal(existsSync(join(peerDir, `citadel${ext}`)), false, 'Withdrawn suite stub must be pruned');

    // 4. suite-cmd dispatches both direct subcommands (`aperture gantry ...`) and aliases (`aperture maintain ...`).
    const outDirect = join(workDir, 'suite-cmd-direct.json');
    const outAlias = join(workDir, 'suite-cmd-alias.json');
    const dRes = runSuiteCommand(s1.sDir, ['gantry', 'status', '--out', outDirect], { root: sfRoot });
    assert.equal(dRes.dispatched, true);
    assert.equal(dRes.exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(outDirect, 'utf8')).slice(-3), ['status', '--out', outDirect]);

    const aRes = runSuiteCommand(s1.sDir, ['maintain', '--dry-run', '--out', outAlias], { root: sfRoot });
    assert.equal(aRes.dispatched, true);
    assert.equal(aRes.exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(outAlias, 'utf8')).slice(-4), ['maintain', '--dry-run', '--out', outAlias]);
  });

  test('validateConfig defaults omitted loadout.machineId to sanitized hostname while still rejecting invalid explicit values', () => {
    const cfg = validateConfig({
      suites: { 'aperture-harness': { mode: 'git-main', repo: 'https://github.com/example/a' } },
      loadout: {
        source: { mode: 'git-main', repo: 'https://github.com/example/k', branch: 'main', file: 'config/aperture/loadout.json' },
      },
    });
    assert.match(cfg.loadout.machineId, /^[a-z0-9][a-z0-9._-]{0,63}$/iu);
    assert.throws(
      () => validateConfig({
        suites: { 'aperture-harness': { mode: 'git-main', repo: 'https://github.com/example/a' } },
        loadout: {
          machineId: 'bad id!',
          source: { mode: 'git-main', repo: 'https://github.com/example/k', branch: 'main', file: 'config/aperture/loadout.json' },
        },
      }),
      /Invalid loadout\.machineId/u,
    );
  });

  test('Desired-State Ledger: N-1/N+1/v2 state contract and suite.json resources/retirements validation', () => {
    const legRoot = join(workDir, 'ledger-n-1');
    mkdirSync(legRoot, { recursive: true });
    copyFileSync(join(COMPAT_FIXTURES, 'n-minus-1-legacy-ledger.json'), appliedLedgerPath(legRoot));
    const legacy = readAppliedLedger(legRoot);
    assert.equal(legacy.schemaVersion, 1);
    assert.ok(legacy.active['demo-suite:command:demo']);

    const futRoot = join(workDir, 'ledger-n-plus-1');
    mkdirSync(futRoot, { recursive: true });
    copyFileSync(join(COMPAT_FIXTURES, 'n-plus-1-future-ledger.json'), appliedLedgerPath(futRoot));
    const future = readAppliedLedger(futRoot);
    assert.deepEqual(future.futureTopLevelLedgerMeta, { reconcilerEpoch: 9 });
    // Reconciling over an N+1 ledger must preserve unknown top-level N+1 fields!
    const dummyCfg = validateConfig({ suites: { 'demo-suite': { mode: 'git-main', repo: 'https://github.com/example/d' } } });
    reconcileDesiredStateLedger(futRoot, dummyCfg);
    const afterWrite = readJson(appliedLedgerPath(futRoot));
    assert.deepEqual(afterWrite.futureTopLevelLedgerMeta, { reconcilerEpoch: 9 });

    const v2Root = join(workDir, 'ledger-v2');
    mkdirSync(v2Root, { recursive: true });
    copyFileSync(join(COMPAT_FIXTURES, 'breaking-v2-ledger.json'), appliedLedgerPath(v2Root));
    assert.throws(() => readLedgerFromManager(v2Root), /Unsupported schemaVersion 2/);

    // suite.json resources/retirements validation guards against traversal and unsafe user-home non-durable dirs.
    const makeBytes = obj => Buffer.from(JSON.stringify({
      schemaVersion: 1, suiteId: 'demo', manifestDir: 'manifest', apps: [], ...obj,
    }));
    const filesJson = Buffer.from(JSON.stringify({ files: {} }));
    assert.throws(
      () => decodeSuiteManifest(makeBytes({ resources: { stateDirs: [{ id: 'bad', path: '../escape', class: 'cache' }] } }), () => filesJson),
      /escape|relative|Invalid/i,
    );
    assert.throws(
      () => decodeSuiteManifest(makeBytes({ resources: { stateDirs: [{ id: 'bad-home', path: 'tmp', class: 'cache', scope: 'user-home' }] } }), () => filesJson),
      /user-home.*durable/i,
    );
    assert.throws(
      () => decodeSuiteManifest(makeBytes({ retirements: [{ id: 'bad-ret', kind: 'stateDir', action: 'drain-and-delete', scope: 'user-home', target: 'x' }] }), () => filesJson),
      /user-home.*drain-and-delete/i,
    );
    assert.throws(
      () => decodeSuiteManifest(makeBytes({ retirements: [{ id: 'bad-scope', kind: 'stateDir', action: 'archive', scope: 'typo-scope', target: 'x' }] }), () => filesJson),
      /Invalid retirement scope/i,
    );
    // runtime/runtime-files.json MUST match RUNTIME_FILES and every runtime module MUST stay under FILE_LIMIT (256 KiB)!
    const runtimeFilesJson = JSON.parse(readFileSync(join(REPO_ROOT, 'runtime', 'runtime-files.json'), 'utf8'));
    assert.deepEqual(runtimeFilesJson, RUNTIME_FILES);
    for (const modName of RUNTIME_FILES) {
      const sz = readFileSync(join(REPO_ROOT, 'runtime', modName)).length;
      assert.ok(sz < 256 * 1024, `runtime/${modName} (${sz} bytes) must stay strictly below FILE_LIMIT (262144 bytes) so existing hosts can self-update`);
    }
    const validDecoded = decodeSuiteManifest(makeBytes({
      resources: {
        stateDirs: [{ id: 'gw-cache', path: 'gw-cache', class: 'cache' }],
        systemDeps: [{ id: 'win32-openssh', kind: 'service' }],
        containers: [{ id: 'gateway', name: 'aperture-gateway' }],
      },
      retirements: [{ id: 'old-db', kind: 'stateDir', action: 'archive', target: 'old-db' }],
    }), () => filesJson);
    assert.equal(validDecoded.resources.stateDirs.length, 1);
    assert.equal(validDecoded.resources.systemDeps[0].id, 'win32-openssh');
    assert.equal(validDecoded.retirements[0].action, 'archive');
  });

  test('Desired-State Ledger: multi-version jump, rollback restore, cross-suite systemDep refcount, and 2-phase GC', () => {
    const sfRoot = join(workDir, 'ledger-e2e');
    mkdirSync(sfRoot, { recursive: true });
    const suiteADir = join(sfRoot, 'suite-a');
    const suiteBDir = join(sfRoot, 'suite-b');

    const installMockSlot = (sDir, suiteId, suiteDoc, gen = 1) => {
      const entryBytes = Buffer.from('console.log("ok");\n');
      const filesBytes = Buffer.from(JSON.stringify({ files: { 'cli.mjs': digest(entryBytes) } }));
      const suiteBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId, manifestDir: 'manifest', ...suiteDoc }));
      const decoded = decodeSuiteManifest(suiteBytes, rel => (rel === 'manifest/files.json' ? filesBytes : null));
      const slotDir = join(sDir, 'v', decoded.shortSlotId);
      mkdirSync(join(slotDir, 'manifest'), { recursive: true });
      writeFileSync(join(slotDir, 'manifest', 'files.json'), filesBytes);
      writeFileSync(join(slotDir, 'suite.json'), suiteBytes);
      writeFileSync(join(slotDir, 'cli.mjs'), entryBytes);
      writeFileSync(join(sDir, 'current.json'), JSON.stringify({
        format: 'suite-v1', slotLayout: 'v', suiteId, generation: gen, slotId: decoded.shortSlotId, revision: decoded.revision,
      }));
      return decoded;
    };

    const aV1Doc = {
      rootCommand: 'alpha',
      apps: [
        { id: 'svc-old', kind: 'service', runtime: 'node', entrypoint: 'cli.mjs' },
      ],
      resources: {
        stateDirs: [
          { id: 'old-cache', path: 'old-cache', class: 'cache' },
          { id: 'user-db', path: 'user-db', class: 'durable' },
        ],
        systemDeps: [{ id: 'win32-openssh', kind: 'service' }],
      },
    };
    const aV3Doc = {
      rootCommand: 'alpha',
      apps: [
        { id: 'svc-new', kind: 'service', runtime: 'node', entrypoint: 'cli.mjs' },
      ],
      resources: {
        stateDirs: [],
        systemDeps: [],
      },
      retirements: [
        { id: 'user-db', kind: 'stateDir', action: 'archive' },
      ],
    };
    const bV1Doc = {
      rootCommand: 'beta',
      apps: [],
      resources: {
        systemDeps: [{ id: 'win32-openssh', kind: 'service' }],
      },
    };

    const aV1 = installMockSlot(suiteADir, 'suite-a', aV1Doc, 1);
    installMockSlot(suiteBDir, 'suite-b', bV1Doc, 1);
    const cacheDirPath = resolveStateDirPath(suiteADir, { path: 'old-cache', class: 'cache' });
    const durableDirPath = resolveStateDirPath(suiteADir, { path: 'user-db', class: 'durable' });
    mkdirSync(cacheDirPath, { recursive: true });
    mkdirSync(durableDirPath, { recursive: true });
    writeFileSync(join(cacheDirPath, 'tmp.bin'), 'cache-bytes');
    writeFileSync(join(durableDirPath, 'important.json'), '{"keep":true}');

    const cfgBoth = validateConfig({
      suites: {
        'suite-a': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: suiteADir },
        'suite-b': { mode: 'git-main', repo: 'https://github.com/example/b', installRoot: suiteBDir },
      },
    });

    // 1. Initial reconcile: win32-openssh refcount = 2 across suite-a & suite-b.
    const r1 = reconcileDesiredStateLedger(sfRoot, cfgBoth);
    assert.equal(r1.systemDepRefcounts['win32-openssh'].count, 2);
    assert.equal(r1.pendingMaintenanceCount, 0);

    // 2. Jump suite-a v1 -> v3: svc-old retired, old-cache & user-db orphaned, refcount drops 2 -> 1.
    const aV3 = installMockSlot(suiteADir, 'suite-a', aV3Doc, 3);
    const r2 = reconcileDesiredStateLedger(sfRoot, cfgBoth);
    assert.ok(r2.retired.includes('suite-a:service:svc-old'));
    assert.ok(r2.orphaned.includes('suite-a:stateDir:old-cache'));
    assert.ok(r2.orphaned.includes('suite-a:stateDir:user-db'));
    assert.equal(r2.systemDepRefcounts['win32-openssh'].count, 1);
    assert.equal(r2.pendingMaintenanceCount, 0, 'Still owned by suite-b, must not queue removal');

    // 3. Two-phase GC while v1 is still protected in keepSlots: disk dirs MUST remain intact for rollback!
    const protectedStill = new Map([['suite-a', new Set([aV1.revision, aV1.shortSlotId, aV3.revision, aV3.shortSlotId])]]);
    const sw1 = sweepOrphanedLedgerResources(sfRoot, {
      protectedRevisionsBySuite: protectedStill,
      liveSuiteKeys: new Set(['suite-a/svc-old']),
    });
    assert.equal(sw1.sweptStateDirs.length, 0);
    assert.equal(sw1.archivedStateDirs.length, 0);
    assert.equal(sw1.reapedEphemeral.length, 0, 'Live svc-old peer must not be reaped yet');
    assert.ok(existsSync(cacheDirPath) && existsSync(durableDirPath));

    // 4. Rollback suite-a v3 -> v1 restores previously orphaned resources cleanly!
    installMockSlot(suiteADir, 'suite-a', aV1Doc, 4);
    const rRollback = reconcileDesiredStateLedger(sfRoot, cfgBoth);
    assert.ok(rRollback.restored.includes('suite-a:stateDir:old-cache'));
    assert.ok(rRollback.restored.includes('suite-a:stateDir:user-db'));
    assert.equal(rRollback.systemDepRefcounts['win32-openssh'].count, 2);

    // 5. Re-advance to v3 & withdraw suite-b -> win32-openssh refcount drops to 0 (pendingMaintenance)!
    installMockSlot(suiteADir, 'suite-a', aV3Doc, 5);
    const cfgOnlyA = validateConfig({
      suites: {
        'suite-a': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: suiteADir },
      },
    });
    const r3 = reconcileDesiredStateLedger(sfRoot, cfgOnlyA);
    assert.equal(r3.systemDepRefcounts['win32-openssh'].count, 0);
    assert.ok(r3.pendingMaintenance.some(m => m.resourceId === 'win32-openssh' && m.action === 'queue-maintain-remove'));

    // 6. Once v1 ages out of keepSlots and svc-old exits: old-cache swept, user-db safely archived, svc-old reaped!
    const protectedAfterEvict = new Map([['suite-a', new Set([aV3.revision, aV3.shortSlotId])]]);
    const sw2 = sweepOrphanedLedgerResources(sfRoot, {
      protectedRevisionsBySuite: protectedAfterEvict,
      liveSuiteKeys: new Set(),
    });
    assert.ok(sw2.sweptStateDirs.includes('suite-a:stateDir:old-cache'));
    assert.ok(sw2.archivedStateDirs.includes('suite-a:stateDir:user-db'));
    assert.ok(sw2.reapedEphemeral.includes('suite-a:service:svc-old'));
    assert.equal(existsSync(cacheDirPath), false, 'Orphaned Class B cache dir must be swept after keepSlots eviction');
    assert.equal(existsSync(durableDirPath), false, 'Archived Class C durable dir moved out of active state path');
    const finalLedger = readAppliedLedger(sfRoot);
    const archivePath = finalLedger.completedRetirements['suite-a:stateDir:user-db']?.archivePath;
    assert.ok(archivePath && existsSync(join(archivePath, 'important.json')), 'Durable user data must survive intact in archive');
  });

  test('Desired-State Ledger: rename/move safety, Class B retirement actions, preserved-child veto, stub cleanup, and fault isolation', () => {
    const installMockSlot = (sDir, suiteId, suiteDoc, gen = 1) => {
      const entryBytes = Buffer.from('console.log("ok");\n');
      const filesBytes = Buffer.from(JSON.stringify({ files: { 'cli.mjs': digest(entryBytes) } }));
      const suiteBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId, manifestDir: 'manifest', ...suiteDoc }));
      const decoded = decodeSuiteManifest(suiteBytes, rel => (rel === 'manifest/files.json' ? filesBytes : null));
      const slotDir = join(sDir, 'v', decoded.shortSlotId);
      mkdirSync(join(slotDir, 'manifest'), { recursive: true });
      writeFileSync(join(slotDir, 'manifest', 'files.json'), filesBytes);
      writeFileSync(join(slotDir, 'suite.json'), suiteBytes);
      writeFileSync(join(slotDir, 'cli.mjs'), entryBytes);
      writeFileSync(join(sDir, 'current.json'), JSON.stringify({
        format: 'suite-v1', slotLayout: 'v', suiteId, generation: gen, slotId: decoded.shortSlotId, revision: decoded.revision,
      }));
      return decoded;
    };

    // 7. Renamed stateDir ID at the same path NEVER deletes live state; explicit systemDep retirement honors refcount; unreadable suite fault-isolates!
    const rRoot = join(workDir, 'ledger-edge-cases');
    mkdirSync(rRoot, { recursive: true });
    const sADir = join(rRoot, 'suite-a');
    const sBDir = join(rRoot, 'suite-b');
    installMockSlot(sADir, 'suite-a', {
      apps: [],
      resources: {
        stateDirs: [{ id: 'cache-v1', path: 'shared-cache', class: 'cache' }],
        systemDeps: [{ id: 'podman', kind: 'tool' }],
      },
    }, 1);
    installMockSlot(sBDir, 'suite-b', {
      apps: [],
      resources: { systemDeps: [{ id: 'podman', kind: 'tool' }] },
    }, 1);
    const renamedCachePath = resolveStateDirPath(sADir, { path: 'shared-cache', class: 'cache' });
    mkdirSync(renamedCachePath, { recursive: true });
    writeFileSync(join(renamedCachePath, 'live.dat'), 'active-bytes');
    const edgeCfg = validateConfig({
      suites: {
        'suite-a': { mode: 'git-main', repo: 'https://github.com/example/a', installRoot: sADir },
        'suite-b': { mode: 'git-main', repo: 'https://github.com/example/b', installRoot: sBDir },
      },
    });
    reconcileDesiredStateLedger(rRoot, edgeCfg);
    // Inject a nested N+1 field on active entry and verify it survives suite-a revision bump!
    const seededLedger = readAppliedLedger(rRoot);
    seededLedger.active['suite-b:systemDep:podman'].futureHint = 'keep-me';
    writeJson(appliedLedgerPath(rRoot), seededLedger);

    // Rename stateDir ID cache-v1 -> cache-v2 at SAME path, and explicitly retire podman while suite-b still owns it!
    const aV2 = installMockSlot(sADir, 'suite-a', {
      apps: [],
      resources: { stateDirs: [{ id: 'cache-v2', path: 'shared-cache', class: 'cache' }] },
      retirements: [{ id: 'podman', kind: 'systemDep', action: 'queue-maintain-remove' }],
    }, 2);
    const rEdge = reconcileDesiredStateLedger(rRoot, edgeCfg);
    assert.equal(rEdge.systemDepRefcounts.podman.count, 1);
    assert.equal(rEdge.pendingMaintenance.some(m => m.resourceId === 'podman'), false, 'Explicit systemDep retirement must not queue while another suite still owns it');
    assert.equal(readAppliedLedger(rRoot).active['suite-b:systemDep:podman'].futureHint, 'keep-me', 'Nested N+1 field preserved');

    // Sweep after v1 ages out: live.dat at shared-cache MUST survive because cache-v2 owns that path!
    sweepOrphanedLedgerResources(rRoot, { protectedRevisionsBySuite: new Map([['suite-a', new Set([aV2.revision, aV2.shortSlotId])]]) });
    assert.ok(existsSync(join(renamedCachePath, 'live.dat')), 'Renamed stateDir at same path must never be deleted');

    // Transiently unreadable OR missing current.json on enrolled suite-b must carry forward suite-b resources & refcount!
    writeFileSync(join(sBDir, 'current.json'), '{not-valid-json');
    const rFault = reconcileDesiredStateLedger(rRoot, edgeCfg);
    assert.ok(rFault.unreadableSuites.includes('suite-b'));
    assert.equal(rFault.systemDepRefcounts.podman.count, 1, 'Unreadable suite must not zero shared systemDep refcount');
    rmSync(join(sBDir, 'current.json'));
    const rMissing = reconcileDesiredStateLedger(rRoot, edgeCfg);
    assert.ok(rMissing.unreadableSuites.includes('suite-b'));
    assert.equal(rMissing.systemDepRefcounts.podman.count, 1, 'Missing selection on enrolled suite must not zero refcount');

    // 8. Additional review regressions: Class B archive/queue-maintain-purge honored, moved stateDir path retained as orphan,
    //    preserved orphan child vetoes parent cache sweep, and obsolete <suiteDir>/bin stubs removed before reaping command!
    const advRoot = join(workDir, 'ledger-adv');
    mkdirSync(advRoot, { recursive: true });
    const sAdv = join(advRoot, 'suite-adv');
    const advCfg = validateConfig({ suites: { 'suite-adv': { mode: 'git-main', repo: 'https://github.com/example/adv', installRoot: sAdv } } });
    installMockSlot(sAdv, 'suite-adv', {
      apps: [{ id: 'old-cli', kind: 'command', runtime: 'node', entrypoint: 'cli.mjs', commands: ['old-tool'] }],
      resources: {
        stateDirs: [
          { id: 'b-archive', path: 'b-arch', class: 'cache' },
          { id: 'b-purge', path: 'b-purge', class: 'cache' },
          { id: 'movable', path: 'loc-a', class: 'cache' },
          { id: 'parent-cache', path: 'shared-root', class: 'cache', scope: 'suite-state' },
          { id: 'child-durable', path: 'shared-root/keep', class: 'durable', scope: 'suite-state' },
        ],
      },
    }, 1);
    mkdirSync(join(sAdv, 'bin'), { recursive: true });
    writeFileSync(join(sAdv, 'bin', 'old-tool.cmd'), '@echo old\r\n');
    reconcileDesiredStateLedger(advRoot, advCfg);
    const bArchPath = resolveStateDirPath(sAdv, { path: 'b-arch', class: 'cache' });
    const bPurgePath = resolveStateDirPath(sAdv, { path: 'b-purge', class: 'cache' });
    const locAPath = resolveStateDirPath(sAdv, { path: 'loc-a', class: 'cache' });
    const childKeepPath = resolveStateDirPath(sAdv, { path: 'shared-root/keep', class: 'durable', scope: 'suite-state' });
    assert.ok(existsSync(bArchPath) && existsSync(locAPath) && existsSync(childKeepPath), 'Managed suite stateDirs materialized on add');
    writeFileSync(join(bArchPath, 'keep.txt'), 'archive-me');
    writeFileSync(join(bPurgePath, 'wait.txt'), 'wait-for-operator');
    writeFileSync(join(childKeepPath, 'precious.json'), '{"ok":true}');

    // Move `movable` from loc-a -> loc-b; retire b-archive (archive) & b-purge (queue-maintain-purge); drop old-cli & parent/child.
    const advV2 = installMockSlot(sAdv, 'suite-adv', {
      apps: [],
      resources: { stateDirs: [{ id: 'movable', path: 'loc-b', class: 'cache' }] },
      retirements: [
        { id: 'b-archive', kind: 'stateDir', action: 'archive' },
        { id: 'b-purge', kind: 'stateDir', action: 'queue-maintain-purge' },
      ],
    }, 2);
    const advDiff = reconcileDesiredStateLedger(advRoot, advCfg);
    assert.ok(advDiff.orphaned.some(k => k.startsWith('suite-adv:stateDir:movable@prev:')), 'Replaced stateDir path must enter orphaned');

    const advSweep = sweepOrphanedLedgerResources(advRoot, {
      protectedRevisionsBySuite: new Map([['suite-adv', new Set([advV2.revision, advV2.shortSlotId])]]),
      liveSuiteKeys: new Set(),
    });
    assert.ok(advSweep.archivedStateDirs.includes('suite-adv:stateDir:b-archive'), 'Class B with action=archive must be archived, not deleted');
    assert.ok(existsSync(join(bPurgePath, 'wait.txt')), 'Class B with action=queue-maintain-purge must not be auto-deleted');
    assert.equal(existsSync(locAPath), false, 'Old moved stateDir path reclaimed after keepSlots eviction');
    assert.ok(existsSync(join(childKeepPath, 'precious.json')), 'Preserved durable child orphan must veto parent cache sweep');
    assert.equal(existsSync(join(sAdv, 'bin', 'old-tool.cmd')), false, 'Removed command stub cleaned before reaping');

    // v2 ledger compatibility gate rejects before activation.
    const v2CheckRoot = join(workDir, 'ledger-v2-gate');
    mkdirSync(v2CheckRoot, { recursive: true });
    copyFileSync(join(COMPAT_FIXTURES, 'breaking-v2-ledger.json'), appliedLedgerPath(v2CheckRoot));
    assert.throws(() => assertLedgerCompatible(v2CheckRoot), /Unsupported schemaVersion 2/);
  });

  test('Unified gate handoff (exportGates / drainGates) enforces planHash drift guard and ordered drain', () => {
    const gRoot = join(workDir, 'gate-handoff-root');
    const sDir = join(workDir, 'gate-handoff-suite');
    const draft = join(workDir, 'gate-handoff-draft');
    const stage = join(workDir, 'gate-handoff-stage');
    mkdirSync(join(gRoot, 'bin'), { recursive: true });
    mkdirSync(join(draft, 'apps'), { recursive: true });
    writeFileSync(join(draft, 'apps', 'cli.mjs'), 'console.log("hi");\n');
    writeFileSync(join(draft, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'demo',
      rootCommand: 'demo',
      manifestDir: 'manifest',
      release: { version: '2.0.0' },
      gates: [
        { id: 'host-uac', kind: 'elevated', title: 'Install system prerequisite' },
        { id: 'restart-svc', kind: 'disruptive', title: 'Restart worker' },
      ],
      apps: [{ id: 'cli', kind: 'command', runtime: 'node', entrypoint: 'apps/cli.mjs', commands: ['demo'] }],
    }, null, 2));
    const prom = promote(draft, stage);

    // Stage immutable slot directly (pure Tier 1 unit, zero subprocess overhead).
    const slotDir = join(sDir, 'v', prom.shortSlotId);
    mkdirSync(join(slotDir, 'apps'), { recursive: true });
    mkdirSync(join(slotDir, 'manifest'), { recursive: true });
    copyFileSync(join(stage, 'suite.json'), join(slotDir, 'suite.json'));
    copyFileSync(join(stage, 'apps', 'cli.mjs'), join(slotDir, 'apps', 'cli.mjs'));
    copyFileSync(join(stage, 'manifest', 'files.json'), join(slotDir, 'manifest', 'files.json'));
    writeJson(join(slotDir, 'metadata.json'), { schemaVersion: 1, revision: prom.revision, envDirs: {} });
    writeJson(join(gRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      suites: { demo: { mode: 'local-folder', folder: stage, installRoot: sDir } },
    });
    writeJson(join(gRoot, 'current-manager.json'), { version: 'unit-1', commit: null, slotPath: gRoot });
    writeJson(join(gRoot, 'gates.json'), {
      format: 1,
      completed: {},
      pending: {
        demo: {
          suiteId: 'demo',
          slotId: prom.shortSlotId,
          revision: prom.revision,
          commit: null,
          gates: [
            { id: 'host-uac', kind: 'elevated', title: 'Install system prerequisite' },
            { id: 'restart-svc', kind: 'disruptive', title: 'Restart worker' },
          ],
          queuedAt: new Date().toISOString(),
        },
      },
      pendingLoadout: null,
      completedLoadouts: [],
      dedupe: {},
    });

    const exp1 = exportGates(gRoot);
    const exp2 = exportGates(gRoot);
    assert.equal(exp1.schemaVersion, 1);
    assert.equal(exp1.pendingCount, 2);
    assert.equal(exp1.requiresElevation, true);
    assert.equal(exp1.planHash, exp2.planHash);
    assert.deepEqual(exp1.items.map(i => i.gateId), ['host-uac', 'restart-svc']);
    assert.equal(exp1.items[0].requiresElevation, true);
    assert.equal(exp1.items[1].requiresElevation, false);

    // Fail closed if planHash does not match (protects against drift between review and UAC).
    assert.throws(() => drainGates(gRoot, { planHash: 'f'.repeat(64) }), /Gate plan drift detected/u);

    // 128-char dedupeKey must derive collision-free per-suite keys and support idempotent retry!
    const longDedupe = 'k'.repeat(128);
    const drained = drainGates(gRoot, { planHash: exp1.planHash, dedupeKey: longDedupe, releasedBy: 'maintain' });
    assert.equal(drained.event, 'drained');
    assert.equal(drained.releasedCount, 2);
    const retryDrained = drainGates(gRoot, { planHash: exp1.planHash, dedupeKey: longDedupe, releasedBy: 'maintain' });
    assert.equal(retryDrained.event, 'already-drained');
    assert.throws(
      () => drainGates(gRoot, { planHash: '0'.repeat(64), dedupeKey: longDedupe }),
      /different drain arguments/u,
    );
    assert.equal(exportGates(gRoot).pendingCount, 0);
    assert.equal(drainGates(gRoot).event, 'unchanged');
  });

  test('Sync-root resolution and sync-folder loadout config contract', () => {
    const fakeHome = join(workDir, 'sync-home');
    const odDir = join(fakeHome, 'OneDrive - Contoso', 'Apps', 'Aperture');
    mkdirSync(odDir, { recursive: true });

    const explicit = resolveSyncRoot({ configuredSyncRoot: odDir });
    assert.equal(explicit.found, true);
    assert.equal(explicit.source, 'config');
    assert.equal(explicit.path, odDir);

    const fromEnv = resolveSyncRoot({
      platform: 'win32',
      env: { OneDriveCommercial: join(fakeHome, 'OneDrive - Contoso') },
      homeDir: fakeHome,
    });
    assert.equal(fromEnv.found, true);
    assert.equal(fromEnv.source, 'env:OneDriveCommercial');
    assert.equal(fromEnv.path, odDir);

    const fromHome = resolveSyncRoot({ platform: 'win32', env: {}, homeDir: fakeHome });
    assert.equal(fromHome.found, true);
    assert.equal(fromHome.source, 'homedir:onedrive');

    const macHome = join(workDir, 'mac-home');
    const macOd = join(macHome, 'Library', 'CloudStorage', 'OneDrive-Personal', 'Apps', 'Aperture');
    mkdirSync(macOd, { recursive: true });
    const fromMac = resolveSyncRoot({ platform: 'darwin', env: {}, homeDir: macHome });
    assert.equal(fromMac.found, true);
    assert.equal(fromMac.source, 'darwin:cloudstorage');

    const cfg = validateConfig({
      syncRoot: odDir,
      suites: { core: { mode: 'git-main', repo: 'https://github.com/example/core.git' } },
      loadout: {
        machineId: 'host-a',
        source: { mode: 'sync-folder', file: 'loadout.json' },
      },
    });
    assert.equal(cfg.syncRoot, odDir);
    assert.equal(cfg.loadout.source.mode, 'sync-folder');
    assert.equal(cfg.loadout.source.file, 'loadout.json');
  });

  test('Native macOS launchd and Linux systemd --user Supervisor rendering and lifecycle', () => {
    const posixHome = join(workDir, 'posix-sup-home');
    const sfRoot = join(posixHome, '.aperture', 'switchframe');
    mkdirSync(sfRoot, { recursive: true });

    // macOS launchd plist (supervisor + reconcile modes, minimal clean env, XML escaping).
    const label = launchdLabel('Aperture-Switchframe-Supervisor');
    assert.equal(label, 'io.aperture.switchframe.aperture-switchframe-supervisor');
    const plist = renderLaunchdPlist({
      root: sfRoot,
      taskName: 'Aperture-Switchframe-Supervisor',
      nodeExe: '/usr/local/bin/node',
      taskMode: 'supervisor',
      homeDir: posixHome,
    });
    assert.match(plist, /<key>KeepAlive<\/key>/u);
    assert.match(plist, /<key>ProcessType<\/key>\s*<string>Background<\/string>/u);
    assert.match(plist, /<string>\/usr\/bin\/env<\/string>\s*<string>-i<\/string>/u);
    assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/dev\/null<\/string>/u);
    assert.doesNotMatch(plist, /SSH_CONNECTION|COPILOT_/u);

    const recPlist = renderLaunchdPlist({
      root: sfRoot,
      taskName: 'Aperture-Switchframe-Reconcile',
      nodeExe: '/usr/local/bin/node',
      taskMode: 'reconcile',
      cadenceMinutes: 120,
      homeDir: posixHome,
    });
    assert.match(recPlist, /<key>StartInterval<\/key>\s*<integer>7200<\/integer>/u);

    const lcCalls = [];
    const mockLaunchctl = (cmd, args) => {
      lcCalls.push([cmd, ...args]);
      if (args[0] === 'print') return { status: 0, stdout: 'state = running\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const regMac = registerLaunchdAgent(sfRoot, 'SfMacTest', 240, '/usr/local/bin/node', {
      homeDir: posixHome, runner: mockLaunchctl,
    });
    assert.equal(regMac.registered, true);
    assert.equal(existsSync(launchdPlistPath('SfMacTest', posixHome)), true);
    const qMac = queryLaunchdAgent('SfMacTest', { homeDir: posixHome, runner: mockLaunchctl });
    assert.equal(qMac.registered, true);
    assert.equal(qMac.state, 'running');
    assert.equal(triggerLaunchdAgent('SfMacTest', { runner: mockLaunchctl }).ok, true);
    const unMac = unregisterLaunchdAgent('SfMacTest', { homeDir: posixHome, runner: mockLaunchctl });
    assert.equal(unMac.removed, true);
    assert.equal(existsSync(launchdPlistPath('SfMacTest', posixHome)), false);

    // Linux systemd --user service + timer rendering, success path, and no-systemd container fallback.
    assert.equal(systemdUnitBase('SfLinuxTest'), 'aperture-switchframe-sflinuxtest');
    assert.equal(systemdUnitBase('aperture-switchframe'), 'aperture-switchframe');
    assert.equal(systemdUnitBase('Aperture-Switchframe-Reconcile'), 'aperture-switchframe-reconcile');
    const svc = renderSystemdUserService({
      root: sfRoot, taskName: 'SfLinuxTest', nodeExe: '/usr/bin/node', taskMode: 'supervisor', homeDir: posixHome,
    });
    assert.match(svc, /Type=simple/u);
    assert.match(svc, /KillMode=process/u);
    assert.match(svc, /ExecStart=\/usr\/bin\/env -i /u);
    assert.match(svc, /Restart=on-failure/u);
    assert.match(svc, /Nice=10/u);
    const tmr = renderSystemdUserTimer({ taskName: 'SfLinuxTest', cadenceMinutes: 180 });
    assert.match(tmr, /OnUnitActiveSec=180min/u);

    const xdg = join(posixHome, '.config');
    const regLinNoBus = registerSystemdUserService(sfRoot, 'SfLinuxTest', 240, '/usr/bin/node', {
      homeDir: posixHome,
      xdgConfigHome: xdg,
      runner: () => ({ status: 1, stdout: '', stderr: 'Failed to connect to bus' }),
    });
    assert.equal(regLinNoBus.registered, false);
    assert.equal(regLinNoBus.wroteUnit, true);
    assert.equal(regLinNoBus.systemdAvailable, false);
    assert.equal(existsSync(regLinNoBus.servicePath), true);

    const scCalls = [];
    const mockSystemctl = (_cmd, args) => {
      scCalls.push(args);
      if (args.includes('is-active')) return { status: 0, stdout: 'active\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const regLin = registerSystemdUserService(sfRoot, 'SfLinuxTest', 240, '/usr/bin/node', {
      homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl,
    });
    assert.equal(regLin.registered, true);
    assert.ok(scCalls.some(a => a.includes('disable') && a.some(x => x.endsWith('.timer'))), 'Must disable obsolete timer when registering supervisor');
    const qLin = querySystemdUserService('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(qLin.active, true);
    assert.equal(qLin.killMode, 'process');
    assert.equal(triggerSystemdUserService('SfLinuxTest', { runner: mockSystemctl }).ok, true);
    assert.ok(scCalls.some(a => a.includes('--no-block')), 'systemd restart trigger must pass --no-block to avoid self-deadlock');

    // Legacy systemd unit with indented/repeated KillMode overrides is detected (last wins) and normalized idempotently,
    // and daemon-reload is retried when live systemd KillMode still reports control-group.
    writeFileSync(regLin.servicePath, '[Unit]\nDescription=Legacy\n\n[Service]\nType=simple\n  KillMode=process\n  KillMode=control-group\nExecStart=/usr/bin/node /tmp/dispatch.mjs supervisor\nRestart=always\n');
    const qLegacy = querySystemdUserService('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(qLegacy.killMode, 'control-group');
    const healed = ensureSystemdUserKillMode('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(healed.ok, true);
    assert.equal(healed.changed, true);
    assert.equal(healed.reloaded, true);
    assert.equal(healed.killMode, 'process');
    const healedText = readFileSync(regLin.servicePath, 'utf8');
    assert.equal((healedText.match(/KillMode=/gu) || []).length, 1);
    assert.match(healedText, /^KillMode=process$/mu);
    const healedAgain = ensureSystemdUserKillMode('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(healedAgain.ok, true);
    assert.equal(healedAgain.changed, false);
    assert.equal(healedAgain.reloaded, false);
    let reloadRetried = 0;
    const staleLoadedRunner = (_cmd, args) => {
      if (args.includes('show')) return { status: 0, stdout: 'control-group\n', stderr: '' };
      if (args.includes('daemon-reload')) { reloadRetried++; return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: 'active\n', stderr: '' };
    };
    const retried = ensureSystemdUserKillMode('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: staleLoadedRunner });
    assert.equal(retried.ok, true);
    assert.equal(retried.changed, false);
    assert.equal(retried.reloaded, true);
    assert.equal(reloadRetried, 1);

    const unLin = unregisterSystemdUserService('SfLinuxTest', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(unLin.removed, true);
    assert.equal(existsSync(regLin.servicePath), false);

    // Legacy double-prefixed unit on disk is still discovered by query/heal/trigger/unregister, and avoided on new registration.
    const legacyDoublePath = join(xdg, 'systemd', 'user', 'aperture-switchframe-aperture-switchframe-reconcile.service');
    writeFileSync(legacyDoublePath, '[Unit]\nDescription=LegacyDouble\n\n[Service]\nType=simple\nExecStart=/usr/bin/node /tmp/dispatch.mjs supervisor\n');
    const qDouble = querySystemdUserService('Aperture-Switchframe-Reconcile', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(qDouble.name, 'aperture-switchframe-aperture-switchframe-reconcile.service');
    assert.equal(qDouble.killMode, 'control-group');
    const healDouble = ensureSystemdUserKillMode('Aperture-Switchframe-Reconcile', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(healDouble.ok, true);
    assert.equal(healDouble.changed, true);
    assert.equal(healDouble.unit, 'aperture-switchframe-aperture-switchframe-reconcile.service');
    const trigDouble = triggerSystemdUserService('Aperture-Switchframe-Reconcile', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(trigDouble.unit, 'aperture-switchframe-aperture-switchframe-reconcile.service');
    const unDouble = unregisterSystemdUserService('Aperture-Switchframe-Reconcile', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(unDouble.removed, true);
    assert.equal(existsSync(legacyDoublePath), false);

    // When canonical and legacy units coexist, unregister removes both; and failed re-registration preserves legacy unit.
    const canonicalPath = join(xdg, 'systemd', 'user', 'aperture-switchframe-reconcile.service');
    writeFileSync(legacyDoublePath, '[Unit]\nDescription=LegacyDouble\n\n[Service]\nType=simple\nExecStart=/usr/bin/node /tmp/dispatch.mjs supervisor\n');
    const failEnableRunner = (_cmd, args) => {
      if (args.includes('enable')) return { status: 1, stdout: '', stderr: 'enable failed' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const failedReg = registerSystemdUserService(sfRoot, 'Aperture-Switchframe-Reconcile', 240, '/usr/bin/node', {
      homeDir: posixHome, xdgConfigHome: xdg, runner: failEnableRunner,
    });
    assert.equal(failedReg.registered, false);
    assert.equal(existsSync(legacyDoublePath), true, 'legacy unit must stay intact when replacement enable fails');
    assert.equal(existsSync(canonicalPath), true);
    const unBoth = unregisterSystemdUserService('Aperture-Switchframe-Reconcile', { homeDir: posixHome, xdgConfigHome: xdg, runner: mockSystemctl });
    assert.equal(unBoth.removed, true);
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(existsSync(legacyDoublePath), false);
  });

  test('Idle-footprint regression check enforces budgets.json RSS and 50-cycle retained heap limits', () => {
    const budgets = JSON.parse(readFileSync(join(REPO_ROOT, 'budgets.json'), 'utf8'));
    assert.ok(budgets.idleBudget, 'budgets.json must declare idleBudget');
    const maxRssBytes = budgets.idleBudget.supervisorMaxRssMb * 1024 * 1024;
    const maxHeapDeltaBytes = budgets.idleBudget.heapGrowthMaxMbPer50Cycles * 1024 * 1024;

    const idleRoot = join(workDir, 'idle-budget-root');
    mkdirSync(idleRoot, { recursive: true });
    writeJson(join(idleRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      syncRoot: idleRoot,
      suites: { core: { mode: 'git-main', repo: 'https://github.com/example/core.git' } },
    });
    writeJson(join(idleRoot, 'current-manager.json'), { version: 'unit-idle', commit: null, slotPath: idleRoot });

    v8.setFlagsFromString('--expose_gc');
    const gcFn = vm.runInNewContext('gc');
    for (let i = 0; i < 10; i++) { status(idleRoot); exportGates(idleRoot); }
    gcFn();
    const before = process.memoryUsage();
    for (let i = 0; i < 50; i++) { status(idleRoot); exportGates(idleRoot); }
    gcFn();
    const after = process.memoryUsage();
    const metrics = {
      rssBytes: after.rss,
      heapDeltaBytes: after.heapUsed - before.heapUsed,
    };
    assert.ok(
      metrics.rssBytes <= maxRssBytes,
      `RSS ${(metrics.rssBytes / 1048576).toFixed(2)} MiB exceeded budget ${budgets.idleBudget.supervisorMaxRssMb} MiB`,
    );
    assert.ok(
      metrics.heapDeltaBytes <= maxHeapDeltaBytes,
      `50-cycle retained heap growth ${(metrics.heapDeltaBytes / 1048576).toFixed(2)} MiB exceeded budget ${budgets.idleBudget.heapGrowthMaxMbPer50Cycles} MiB`,
    );
  });

  test('Single-process ESM dispatch executes node CLI apps exporting main() in-process without wrapper child', async () => {
    const suiteDir = join(workDir, 'inproc-suite');
    const outFile = join(workDir, 'inproc-out.json');
    const esmSrc = `import { writeFileSync } from 'node:fs';\nexport async function main(argv) {\n  const outIdx = argv.indexOf('--out');\n  writeFileSync(argv[outIdx + 1], JSON.stringify({ pid: process.pid, hasSsh: Boolean(process.env.SSH_CONNECTION) }));\n}\n`;
    const subSrc = `import { writeFileSync } from 'node:fs';\nconst outIdx = process.argv.indexOf('--out');\nwriteFileSync(process.argv[outIdx + 1], JSON.stringify({ pid: process.pid }));\n`;
    const esmBytes = Buffer.from(esmSrc);
    const subBytes = Buffer.from(subSrc);
    const filesBytes = Buffer.from(JSON.stringify({ files: { 'inproc.mjs': digest(esmBytes), 'sub.mjs': digest(subBytes) } }));
    const suiteBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      suiteId: 'inproc-demo',
      rootCommand: 'inproc-demo',
      manifestDir: 'manifest',
      apps: [
        { id: 'fast', kind: 'command', runtime: 'node', entrypoint: 'inproc.mjs', commands: ['fast'] },
        { id: 'legacy', kind: 'command', runtime: 'node', entrypoint: 'sub.mjs', commands: ['legacy'] },
      ],
    }));
    const decoded = decodeSuiteManifest(suiteBytes, rel => (rel === 'manifest/files.json' ? filesBytes : null));
    const slotDir = join(suiteDir, 'v', decoded.shortSlotId);
    mkdirSync(join(slotDir, 'manifest'), { recursive: true });
    writeFileSync(join(slotDir, 'manifest', 'files.json'), filesBytes);
    writeFileSync(join(slotDir, 'suite.json'), suiteBytes);
    writeFileSync(join(slotDir, 'inproc.mjs'), esmBytes);
    writeFileSync(join(slotDir, 'sub.mjs'), subBytes);
    writeFileSync(join(suiteDir, 'current.json'), JSON.stringify({
      format: 'suite-v1', slotLayout: 'v', suiteId: 'inproc-demo', generation: 1, slotId: decoded.shortSlotId, revision: decoded.revision,
    }));

    assert.equal(canRunInProcessNodeApp({ runtime: 'node' }, join(slotDir, 'inproc.mjs')), true);
    assert.equal(canRunInProcessNodeApp({ runtime: 'node' }, join(slotDir, 'sub.mjs')), false);

    process.env.SSH_CONNECTION = '192.0.2.1 1 2 3';
    try {
      const rFast = await runSuiteAppCommandAsync(suiteDir, 'fast', ['--out', outFile], { preserveProcessEnv: true });
      assert.equal(rFast.inProcess, true);
      assert.equal(rFast.exitCode, 0);
      const fastData = JSON.parse(readFileSync(outFile, 'utf8'));
      assert.equal(fastData.pid, process.pid, 'In-process dispatch must run in the exact same Node PID');
      assert.equal(fastData.hasSsh, false, 'In-process dispatch must still strip caller SSH_CONNECTION');

      const outSub = join(workDir, 'sub-out.json');
      const rSub = await runSuiteAppCommandAsync(suiteDir, 'legacy', ['--out', outSub]);
      assert.equal(rSub.inProcess, false);
      assert.equal(rSub.exitCode, 0);
      const subData = JSON.parse(readFileSync(outSub, 'utf8'));
      assert.notEqual(subData.pid, process.pid, 'Non-main script must fall back to subprocess');
    } finally {
      delete process.env.SSH_CONNECTION;
    }
  });

  test('Zero-tolerance sweepSupersededServicePeers signals, reaps idle old peers quickly, and respects active-work ceiling', () => {
    const sDir = join(workDir, 'zero-idle-suite');
    const peersDir = join(sDir, 'runtime', 'peers');
    mkdirSync(peersDir, { recursive: true });

    // Gen 10 (idle, activeWork=0), Gen 11 (busy, activeWork=2), Gen 12 (active winner)
    writeJson(join(peersDir, 'gateway-connector-gen10.json'), { appId: 'gateway-connector', generation: 10, pid: 10010, activeWork: 0 });
    writeJson(join(peersDir, 'gateway-connector-gen11.json'), { appId: 'gateway-connector', generation: 11, pid: 10011, activeWork: 2 });
    writeJson(join(peersDir, 'gateway-connector-gen12.json'), { appId: 'gateway-connector', generation: 12, pid: 10012, activeWork: 0 });

    const alive = new Set([10010, 10011, 10012]);
    const killed = [];
    const tracker = new Map();
    const isAliveFn = pid => alive.has(pid);
    const killFn = (pid, sig) => { killed.push({ pid, sig }); alive.delete(pid); };

    // t=0: both old generations receive .drain signal files; neither is killed immediately; active gen 12 untouched!
    const sw0 = sweepSupersededServicePeers(sDir, {
      appId: 'gateway-connector', activeGen: 12, activePid: 10012,
      drainGraceSec: 15, maxDrainSec: 60, idleReapGraceMs: 2000,
      nowMs: 1000, drainTracker: tracker, isAliveFn, killFn,
    });
    assert.equal(sw0.signaled.length, 2);
    assert.equal(sw0.reaped.length, 0);
    assert.equal(existsSync(join(peersDir, 'gateway-connector-gen10.drain')), true);
    assert.equal(existsSync(join(peersDir, 'gateway-connector-gen11.drain')), true);
    assert.equal(existsSync(join(peersDir, 'gateway-connector-gen12.drain')), false);

    // t=3.5s: idle gen 10 (activeWork=0) is reaped immediately (>2s), while busy gen 11 continues draining!
    const sw1 = sweepSupersededServicePeers(sDir, {
      appId: 'gateway-connector', activeGen: 12, activePid: 10012,
      drainGraceSec: 15, maxDrainSec: 60, idleReapGraceMs: 2000,
      nowMs: 4500, drainTracker: tracker, isAliveFn, killFn,
    });
    assert.deepEqual(sw1.reaped.map(r => r.pid), [10010]);
    assert.deepEqual(sw1.draining.map(d => d.pid), [10011]);

    // t=65s: busy gen 11 hits maxDrainSec hard ceiling and is reaped; dead gen 10's .drain file is cleaned!
    const sw2 = sweepSupersededServicePeers(sDir, {
      appId: 'gateway-connector', activeGen: 12, activePid: 10012,
      drainGraceSec: 15, maxDrainSec: 60, idleReapGraceMs: 2000,
      nowMs: 65_000, drainTracker: tracker, isAliveFn, killFn,
    });
    assert.deepEqual(sw2.reaped.map(r => r.pid), [10011]);
    assert.ok(sw2.cleaned.includes('gateway-connector-gen10.drain'));
    assert.equal(alive.has(10012), true, 'Active winner peer must never be killed');
  });

  test('Interactive cold-README init derives config, requires confirmation, and supports non-interactive flags', async () => {
    const normalHint = suggestDefaultMachineId('Workstation-Alpha');
    assert.equal(normalHint.suggested, 'workstation-alpha');
    assert.equal(normalHint.isOpaqueHostname, false);

    const opaqueHint = suggestDefaultMachineId('CPC-abcde-12345');
    assert.equal(opaqueHint.isOpaqueHostname, true);

    const parsedBare = parseSuiteFlagEntry('https://github.com/example/extra-harness.git');
    assert.deepEqual(parsedBare, {
      id: 'extra-harness',
      repo: 'https://github.com/example/extra-harness.git',
      branch: 'main',
    });
    const parsedExplicit = parseSuiteFlagEntry('custom=https://github.com/example/repo@feature/setup');
    assert.deepEqual(parsedExplicit, {
      id: 'custom',
      repo: 'https://github.com/example/repo',
      branch: 'feature/setup',
    });
    assert.throws(() => parseSuiteFlagEntry('https://user:pass@example.com/example/repo'), /credential|Embedded/iu);
    assert.throws(() => parseSuiteFlagEntry('bad id=https://github.com/example/repo'), /Invalid|valid suite ID/u);

    // --no-default-suite with no additional suites fails closed rather than silently enrolling aperture-harness.
    assert.throws(
      () => buildInteractiveInitConfig({ machineId: 'devbox-1', includeDefaultSuite: false, suites: [] }),
      /at least one suite/u,
    );

    const cfg = buildInteractiveInitConfig({
      machineId: 'devbox-1',
      knowledgeRepo: 'https://github.com/example/knowledge',
      knowledgeFile: 'config/aperture/loadout.json',
      suites: ['https://github.com/example/extra-harness'],
      allowedSuites: ['tracked=https://github.com/example/tracked-suite@release/v2'],
      syncRoot: join(workDir, 'sync-init'),
    });
    assert.equal(cfg.loadout.machineId, 'devbox-1');
    assert.equal(cfg.loadout.source.repo, 'https://github.com/example/knowledge');
    assert.ok(cfg.suites['aperture-harness']);
    assert.ok(cfg.suites['extra-harness']);
    assert.equal(cfg.loadout.allowedSuites.tracked.branch, 'release/v2');
    assert.equal(cfg.syncRoot, join(workDir, 'sync-init'));

    // Overlapping baseline + allowedSuite is rejected by validateConfig.
    assert.throws(
      () => buildInteractiveInitConfig({
        machineId: 'devbox-1',
        knowledgeRepo: 'https://github.com/example/knowledge',
        allowedSuites: ['aperture-harness=https://github.com/ThomasMichon/aperture-harness'],
      }),
      /cannot appear in both/u,
    );

    // Explicit syncRoot: false persists disabled sync-root selection across resolveSyncRoot & summary.
    const cfgNoSync = buildInteractiveInitConfig({ machineId: 'devbox-1', syncRoot: false });
    assert.equal(cfgNoSync.syncRoot, false);
    assert.deepEqual(
      resolveSyncRoot({ configuredSyncRoot: cfgNoSync.syncRoot, env: { OneDriveCommercial: join(workDir, 'od') } }),
      { found: false, path: null, source: 'disabled' },
    );
    const noSyncSummary = formatInitConfirmationSummary({
      config: cfgNoSync,
      root: join(workDir, 'sf-init-root'),
      machineId: 'devbox-1',
      detectedSyncRoot: join(workDir, 'od', 'Apps', 'Aperture'),
    });
    assert.match(noSyncSummary, /Sync root:\s+\(disabled\)/);

    const summary = formatInitConfirmationSummary({
      config: cfg,
      root: join(workDir, 'sf-init-root'),
      machineId: 'devbox-1',
    });
    assert.match(summary, /Machine ID:\s+devbox-1/);
    assert.match(summary, /extra-harness/);
    assert.match(summary, /Loadout-allowed suites:/);
    assert.match(summary, /tracked:/);
    assert.match(summary, /https:\/\/github\.com\/example\/knowledge/);

    // Declining confirmation aborts cleanly and NEVER invokes bootstrapFn.
    let called = 0;
    const answersDecline = ['devbox-1', 'https://github.com/example/knowledge', '', '', '', 'none', 'n'];
    const outDecline = [];
    const declined = await runInteractiveInit({
      root: join(workDir, 'sf-init-decline'),
      osHostname: 'CPC-opaque-99',
      env: {},
      promptFn: async () => answersDecline.shift() ?? '',
      writeOut: t => outDecline.push(t),
      bootstrapFn: async () => { called++; return { event: 'bootstrapped' }; },
    });
    assert.equal(declined.event, 'init-cancelled');
    assert.equal(declined.confirmed, false);
    assert.equal(declined.config.syncRoot, false);
    assert.equal(called, 0);
    assert.ok(outDecline.some(line => line.includes('Final Confirmation Summary')));

    // Confirming ('y') writes a validated temp config, invokes bootstrapFn with attended:true, and cleans up temp config.
    let seenConfigPath = null;
    let seenConfigObj = null;
    let seenAttended = null;
    const answersAccept = ['', 'https://github.com/example/knowledge', 'custom/loadout.json', 'https://github.com/example/team-suite', 'opt=https://github.com/example/opt-suite', 'none', 'y'];
    const accepted = await runInteractiveInit({
      root: join(workDir, 'sf-init-accept'),
      osHostname: 'laptop-7',
      env: {},
      promptFn: async () => answersAccept.shift() ?? '',
      writeOut: () => {},
      bootstrapFn: async (cfgPath, rootDir, opts) => {
        seenConfigPath = cfgPath;
        seenConfigObj = readJson(cfgPath, 65536);
        seenAttended = opts.attended;
        assert.equal(rootDir, join(workDir, 'sf-init-accept'));
        assert.equal(opts.registerSchedule, true);
        return { event: 'bootstrapped', root: rootDir };
      },
    });
    assert.equal(accepted.event, 'init-complete');
    assert.equal(accepted.confirmed, true);
    assert.equal(seenAttended, true);
    assert.equal(seenConfigObj.loadout.machineId, 'laptop-7');
    assert.equal(seenConfigObj.loadout.source.file, 'custom/loadout.json');
    assert.ok(seenConfigObj.suites['team-suite']);
    assert.ok(seenConfigObj.loadout.allowedSuites.opt);
    assert.equal(seenConfigObj.syncRoot, false);
    assert.equal(existsSync(seenConfigPath), false, 'Temp init config must be removed after bootstrap');

    // Conflicting duplicate suite IDs are rejected rather than silently overwritten.
    assert.throws(
      () => buildInteractiveInitConfig({
        machineId: 'devbox-1',
        suites: ['aperture-harness=https://github.com/example/other-repo'],
      }),
      /Conflicting suite binding/u,
    );

    // Scripted --yes run passes attended:false AND allowUac:false so unattended onboarding never blocks on prompts/UAC.
    let autoOpts = null;
    await runInteractiveInit({
      root: join(workDir, 'sf-init-auto'),
      flags: { machine: 'box-auto', 'knowledge-repo': 'https://github.com/example/k', 'allowed-suite': 'opt=https://github.com/example/opt@feat/one', 'sync-root': 'none', yes: true },
      env: {},
      writeOut: () => {},
      bootstrapFn: async (_cfgPath, _rootDir, opts) => {
        autoOpts = opts;
        return { event: 'bootstrapped' };
      },
    });
    assert.equal(autoOpts.attended, false);
    assert.equal(autoOpts.allowUac, false);

    // Non-TTY --dry-run without --yes succeeds using optional defaults and never calls bootstrapFn.
    const dryNoTty = await runInteractiveInit({
      root: join(workDir, 'sf-init-dry-notty'),
      flags: { machine: 'box-dry-notty', 'dry-run': true },
      isTTY: false,
      env: {},
      writeOut: () => {},
      bootstrapFn: async () => { throw new Error('dry-run must not call bootstrapFn'); },
    });
    assert.equal(dryNoTty.event, 'init-dry-run');
    assert.equal(dryNoTty.machineId, 'box-dry-notty');

    // Dry-run renders summary without touching bootstrapFn.
    const dry = await runInteractiveInit({
      root: join(workDir, 'sf-init-dry'),
      flags: { machine: 'box-dry', 'knowledge-repo': 'https://github.com/example/k', 'dry-run': true, yes: true },
      env: {},
      writeOut: () => {},
      bootstrapFn: async () => { throw new Error('dry-run must not call bootstrapFn'); },
    });
    assert.equal(dry.event, 'init-dry-run');
    assert.equal(dry.machineId, 'box-dry');

    // Non-TTY without --yes fails closed.
    await assert.rejects(
      () => runInteractiveInit({ root: join(workDir, 'sf-init-notty'), isTTY: false, env: {} }),
      /requires a terminal \(TTY\)/u,
    );
  });

  test('Update-track health telemetry reports track classification, consecutive failures, staleness, and rollback readiness', () => {
    assert.equal(classifyReleaseTrack({ mode: 'git-main', branch: 'stable' }), 'stable');
    assert.equal(classifyReleaseTrack({ mode: 'git-main', branch: 'current' }), 'current');
    assert.equal(classifyReleaseTrack({ mode: 'git-main', branch: 'main' }), 'current');
    assert.equal(classifyReleaseTrack({ mode: 'git-main', branch: 'dev' }), 'branch:dev');
    assert.equal(classifyReleaseTrack({ mode: 'git-pin' }), 'pin');
    assert.equal(classifyReleaseTrack({ mode: 'local-folder' }), 'local-folder');
    assert.equal(classifyReleaseTrack(null), 'none');

    const hRoot = join(workDir, 'health-telemetry-root');
    const sDir = join(hRoot, 'demo-suite');
    const vPrev = join(hRoot, 'versions', 'git-111111111111');
    const vCur = join(hRoot, 'versions', 'git-222222222222');
    for (const dir of [vPrev, vCur]) {
      mkdirSync(dir, { recursive: true });
      const files = {};
      for (const [name, content] of [
        ['cli.mjs', '// stub cli\n'],
        ['store.mjs', "export const MANAGER_FEATURES = Object.freeze(['suite-v1', 'sequenced-gates', 'flat-roots', 'bounded-gc', 'dynamic-loadout-v1']);\n"],
      ]) {
        const bytes = Buffer.from(content, 'utf8');
        writeFileSync(join(dir, name), bytes);
        files[name] = digest(bytes);
      }
      writeJson(join(dir, 'manifest.json'), {
        format: 1,
        version: dir.endsWith('111111111111') ? 'git-111111111111' : 'git-222222222222',
        commit: null,
        files,
      });
    }
    const entryBytes = Buffer.from('console.log("ok");\n');
    const filesBytes = Buffer.from(JSON.stringify({ files: { 'cli.mjs': digest(entryBytes) } }));
    const suiteBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId: 'demo', manifestDir: 'manifest', apps: [] }));
    const dec = decodeSuiteManifest(suiteBytes, rel => (rel === 'manifest/files.json' ? filesBytes : null));
    for (const slotName of ['slot-a', 'slot-b']) {
      mkdirSync(join(sDir, 'v', slotName, 'manifest'), { recursive: true });
      writeFileSync(join(sDir, 'v', slotName, 'manifest', 'files.json'), filesBytes);
      writeFileSync(join(sDir, 'v', slotName, 'suite.json'), suiteBytes);
      writeFileSync(join(sDir, 'v', slotName, 'cli.mjs'), entryBytes);
    }
    writeJson(join(sDir, 'current.json'), {
      schemaVersion: 1, format: 'suite-v1', slotLayout: 'v', suiteId: 'demo',
      generation: 2, slotId: 'slot-b', previousSlotId: 'slot-a',
      activatedSlots: ['slot-a', 'slot-b'], revision: dec.revision,
    });
    writeJson(join(hRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      cadenceMinutes: 30,
      product: { mode: 'git-main', repo: 'https://github.com/example/sf.git', branch: 'stable' },
      suites: { demo: { mode: 'git-main', repo: 'https://github.com/example/demo.git', branch: 'current', installRoot: sDir } },
    });
    writeJson(join(hRoot, 'current-manager.json'), {
      version: 'git-222222222222', commit: null, slotPath: vCur, previousVersion: 'git-111111111111', selectedAt: new Date().toISOString(),
    });

    // Simulate stale reconcile (>90m old) + 1 suite failure -> degraded status.
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000).toISOString();
    writeJson(join(hRoot, 'state.json'), {
      checkedAt: twoHoursAgo,
      manager: { event: 'unchanged', checkedAt: twoHoursAgo },
      suites: { demo: { event: 'rejected', reason: 'network timeout', checkedAt: twoHoursAgo } },
      health: {
        schemaVersion: 1,
        reconcile: { lastAttemptAt: twoHoursAgo, lastSuccessAt: twoHoursAgo, consecutiveFailures: 1, staleAfterMinutes: 90 },
        manager: { track: 'stable', consecutiveFailures: 0, lastSuccessAt: twoHoursAgo, lastError: null },
        suites: { demo: { track: 'current', consecutiveFailures: 1, lastSuccessAt: twoHoursAgo, lastError: 'network timeout' } },
      },
    });

    const st = status(hRoot);
    assert.equal(st.health.overall, 'degraded');
    assert.deepEqual(st.health.trackSummary, { manager: 'stable', suites: { demo: 'current' } });
    assert.equal(st.health.manager.rollbackReady, true);
    assert.equal(st.health.manager.rollbackTargetVersion, 'git-111111111111');
    assert.equal(st.health.suites.demo.rollbackReady, true);
    assert.equal(st.health.suites.demo.rollbackTargetSlot, 'slot-a');
    assert.equal(st.health.reconcile.stale, true);

    // Explicit null lastSuccessAt after initial failure must be preserved (never overwritten by checkedAt)!
    writeJson(join(hRoot, 'state.json'), {
      checkedAt: twoHoursAgo,
      manager: { event: 'unchanged', checkedAt: twoHoursAgo },
      suites: { demo: { event: 'rejected', reason: 'initial fetch failed', checkedAt: twoHoursAgo } },
      health: {
        schemaVersion: 1,
        reconcile: { lastAttemptAt: twoHoursAgo, lastSuccessAt: null, consecutiveFailures: 1, staleAfterMinutes: 90 },
        manager: { track: 'stable', consecutiveFailures: 0, lastSuccessAt: twoHoursAgo, lastError: null },
        suites: { demo: { track: 'current', consecutiveFailures: 1, lastSuccessAt: null, lastError: 'initial fetch failed' } },
      },
    });
    assert.equal(status(hRoot).health.reconcile.lastSuccessAt, null);
    assert.equal(status(hRoot).health.overall, 'degraded');

    // 3+ consecutive failures escalate overall status to 'failing'.
    writeJson(join(hRoot, 'state.json'), {
      checkedAt: twoHoursAgo,
      manager: { event: 'rejected', reason: 'fetch failed', checkedAt: twoHoursAgo },
      suites: {},
      health: {
        schemaVersion: 1,
        reconcile: { lastAttemptAt: twoHoursAgo, lastSuccessAt: twoHoursAgo, consecutiveFailures: 3, staleAfterMinutes: 90 },
        manager: { track: 'stable', consecutiveFailures: 3, lastSuccessAt: twoHoursAgo, lastError: 'fetch failed' },
        suites: {},
      },
    });
    assert.equal(status(hRoot).health.overall, 'failing');
  });

  test('rollbackManager atomically restores verified previous slot, enforces rollbackHold, and rejects tampered or incompatible slots', async () => {
    const rRoot = join(workDir, 'mgr-rollback-root');
    const vPrev = join(rRoot, 'versions', 'git-111111111111');
    const vCur = join(rRoot, 'versions', 'git-222222222222');
    for (const dir of [vPrev, vCur]) {
      mkdirSync(dir, { recursive: true });
      const files = {};
      for (const [name, content] of [
        ['cli.mjs', '// stub cli\n'],
        ['store.mjs', "export const MANAGER_FEATURES = Object.freeze(['suite-v1', 'sequenced-gates', 'flat-roots', 'bounded-gc', 'dynamic-loadout-v1']);\n"],
      ]) {
        const bytes = Buffer.from(content, 'utf8');
        writeFileSync(join(dir, name), bytes);
        files[name] = digest(bytes);
      }
      writeJson(join(dir, 'manifest.json'), {
        format: 1,
        version: dir.endsWith('111111111111') ? 'git-111111111111' : 'git-222222222222',
        commit: null,
        files,
      });
    }
    const localProdDir = join(rRoot, 'local-prod');
    const localSuiteDir = join(rRoot, 'local-suite');
    mkdirSync(localProdDir, { recursive: true });
    mkdirSync(localSuiteDir, { recursive: true });
    writeJson(join(rRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      product: { mode: 'local-folder', folder: localProdDir },
      suites: { demo: { mode: 'local-folder', folder: localSuiteDir } },
    });
    writeJson(join(rRoot, 'current-manager.json'), {
      schemaVersion: 1,
      version: 'git-222222222222', commit: null, slotPath: vCur, previousVersion: 'git-111111111111',
      futurePointerMeta: { canary: true },
      selectedAt: new Date().toISOString(),
    });

    const rb = rollbackManager(rRoot, { selfCheckFn: (_slot, root) => selfCheck(root) });
    assert.equal(rb.event, 'rolled-back');
    assert.equal(rb.scope, 'manager');
    assert.equal(rb.previousVersion, 'git-222222222222');
    assert.equal(rb.version, 'git-111111111111');
    const afterRb = readJson(join(rRoot, 'current-manager.json'));
    assert.equal(afterRb.version, 'git-111111111111');
    assert.equal(afterRb.schemaVersion, 1);
    assert.deepEqual(afterRb.futurePointerMeta, { canary: true }, 'Unknown N+1 pointer fields must survive rollback');

    // Retrying explicit rollback to the already-active slot is repeat-safe (unchanged).
    const retrySame = rollbackManager(rRoot, { targetVersion: 'git-111111111111', selfCheckFn: (_slot, root) => selfCheck(root) });
    assert.equal(retrySame.event, 'unchanged');
    assert.equal(retrySame.version, 'git-111111111111');

    // Mismatched manifest.version inside target slot is rejected before flipping pointer!
    const badManifest = readJson(join(vCur, 'manifest.json'));
    badManifest.version = 'git-wrongversion';
    writeJson(join(vCur, 'manifest.json'), badManifest);
    assert.throws(
      () => rollbackManager(rRoot, { targetVersion: 'git-222222222222', selfCheckFn: (_slot, root) => selfCheck(root) }),
      /does not match slot/u,
    );
    assert.equal(status(rRoot).health.manager.rollbackReady, false, 'Mismatched alternate manager slot must not report rollbackReady');

    // Tampered target slot is rejected with full SHA-256 verification before flipping pointer!
    badManifest.version = 'git-222222222222';
    writeJson(join(vCur, 'manifest.json'), badManifest);
    writeFileSync(join(vCur, 'cli.mjs'), '// tampered\n');
    assert.throws(() => rollbackManager(rRoot, { targetVersion: 'git-222222222222', selfCheckFn: (_slot, root) => selfCheck(root) }), /mismatch|tampered|Invalid|digest/iu);
    assert.equal(readJson(join(rRoot, 'current-manager.json')).version, 'git-111111111111');
    // Missing declared file marks passive rollbackReady false without full-file hashing!
    rmSync(join(vCur, 'cli.mjs'));
    assert.equal(status(rRoot).health.manager.rollbackReady, false, 'Incomplete alternate manager slot must not report rollbackReady');

    // Unsupported pointer schemaVersion fails closed before selection!
    writeJson(join(rRoot, 'current-manager.json'), { ...afterRb, schemaVersion: 2 });
    assert.throws(() => rollbackManager(rRoot, { selfCheckFn: (_slot, root) => selfCheck(root) }), /Unsupported schemaVersion 2/u);

    // Unsupported gates.json schemaVersion also fails closed before manager rollback!
    writeJson(join(rRoot, 'current-manager.json'), afterRb);
    writeJson(join(rRoot, 'gates.json'), { format: 1, schemaVersion: 99, completed: {}, pending: {}, dedupe: {} });
    assert.throws(() => rollbackManager(rRoot, { selfCheckFn: (_slot, root) => selfCheck(root) }), /Unsupported schemaVersion 99/u);
    assert.equal(status(rRoot).health.overall, 'failing');
    assert.match(status(rRoot).health.gateLedgerError, /Unsupported schemaVersion 99/u);
    rmSync(join(rRoot, 'gates.json'), { force: true });
  });

  test('rollbackManager enforces persistent rollbackHold and restores saved product policy on releaseHold', async () => {
    const rRoot = join(workDir, 'mgr-rollback-hold-root');
    const vPrev = join(rRoot, 'versions', 'git-111111111111');
    const vCur = join(rRoot, 'versions', 'git-222222222222');
    for (const dir of [vPrev, vCur]) {
      mkdirSync(dir, { recursive: true });
      const files = {};
      for (const [name, content] of [
        ['cli.mjs', '// stub cli\n'],
        ['store.mjs', "export const MANAGER_FEATURES = Object.freeze(['suite-v1', 'sequenced-gates', 'flat-roots', 'bounded-gc', 'dynamic-loadout-v1']);\n"],
      ]) {
        const bytes = Buffer.from(content, 'utf8');
        writeFileSync(join(dir, name), bytes);
        files[name] = digest(bytes);
      }
      writeJson(join(dir, 'manifest.json'), {
        format: 1,
        version: dir.endsWith('111111111111') ? 'git-111111111111' : 'git-222222222222',
        commit: null,
        files,
      });
    }
    const localProdDir = join(rRoot, 'local-prod');
    const localSuiteDir = join(rRoot, 'local-suite');
    mkdirSync(localProdDir, { recursive: true });
    mkdirSync(localSuiteDir, { recursive: true });
    writeJson(join(rRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      product: { mode: 'local-folder', folder: localProdDir },
      suites: { demo: { mode: 'local-folder', folder: localSuiteDir } },
    });
    writeJson(join(rRoot, 'current-manager.json'), {
      schemaVersion: 1,
      version: 'git-222222222222', commit: null, slotPath: vCur, previousVersion: 'git-111111111111',
      selectedAt: new Date().toISOString(),
    });

    rollbackManager(rRoot, { selfCheckFn: (_slot, root) => selfCheck(root) });
    const afterRb = readJson(join(rRoot, 'current-manager.json'));
    assert.equal(afterRb.rollbackHold?.active, true);
    assert.equal(afterRb.rollbackHold?.heldVersion, 'git-111111111111');
    assert.equal(readJson(join(rRoot, 'config.json')).product, undefined, 'config.json.product must be suspended while rollbackHold is active');
    const defaultRetry = rollbackManager(rRoot, { selfCheckFn: (_slot, root) => selfCheck(root) });
    assert.equal(defaultRetry.event, 'unchanged');
    assert.equal(defaultRetry.reason, 'already-held');
    const recHeld = await reconcile(rRoot, {}, { localOnly: false });
    assert.equal(readJson(join(rRoot, 'current-manager.json')).version, 'git-111111111111');
    assert.notEqual(recHeld.manager.event, 'updated');
    const rel = rollbackManager(rRoot, { releaseHold: true });
    assert.equal(rel.event, 'hold-released');
    assert.equal(readJson(join(rRoot, 'current-manager.json')).rollbackHold, null);
    assert.deepEqual(readJson(join(rRoot, 'config.json')).product, { mode: 'local-folder', folder: localProdDir }, '--release-hold must restore saved product policy');
  });

  test('Live-fleet squawk telemetry records explicit squawks, auto-squawks rollback holds, and auto-expires on version change', () => {
    const sqRoot = join(workDir, 'squawk-root');
    const v1 = join(sqRoot, 'versions', 'git-111111111111');
    mkdirSync(v1, { recursive: true });
    const storeBytes = Buffer.from("export const MANAGER_FEATURES = Object.freeze(['suite-v1', 'sequenced-gates', 'flat-roots', 'bounded-gc', 'dynamic-loadout-v1']);\n");
    writeFileSync(join(v1, 'store.mjs'), storeBytes);
    writeJson(join(v1, 'manifest.json'), { format: 1, version: 'git-111111111111', commit: '1'.repeat(40), files: { 'store.mjs': digest(storeBytes) } });
    writeJson(join(sqRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      product: { mode: 'git-main', repo: 'https://github.com/example/sf.git', branch: 'current' },
      suites: { demo: { mode: 'git-main', repo: 'https://github.com/example/demo.git', branch: 'current' } },
    });
    writeJson(join(sqRoot, 'current-manager.json'), {
      schemaVersion: 1,
      version: 'git-111111111111',
      commit: '1'.repeat(40),
      slotPath: v1,
      selectedAt: new Date().toISOString(),
    });

    assert.equal(status(sqRoot).health.squawk.squawking, false);
    const rec = recordSquawk(sqRoot, { reason: 'crash on reconcile', severity: 'block', source: 'watchdog' });
    assert.equal(rec.event, 'squawk-recorded');
    assert.equal(listSquawks(sqRoot).entries.length, 1);

    const stSq = status(sqRoot);
    assert.equal(stSq.health.squawk.squawking, true);
    assert.equal(stSq.health.squawk.severity, 'block');
    assert.ok(stSq.health.squawk.reasons.some(r => r.code === 'explicit-squawk' && r.detail === 'crash on reconcile'));

    // Updating manager to a new commit automatically expires the old commit's explicit squawk!
    const v2 = join(sqRoot, 'versions', 'git-222222222222');
    mkdirSync(v2, { recursive: true });
    writeFileSync(join(v2, 'store.mjs'), storeBytes);
    writeJson(join(v2, 'manifest.json'), { format: 1, version: 'git-222222222222', commit: '2'.repeat(40), files: { 'store.mjs': digest(storeBytes) } });
    writeJson(join(sqRoot, 'current-manager.json'), {
      schemaVersion: 1,
      version: 'git-222222222222',
      commit: '2'.repeat(40),
      slotPath: v2,
      selectedAt: new Date().toISOString(),
    });
    assert.equal(status(sqRoot).health.squawk.squawking, false);

    // Explicit clear removes persisted entries cleanly.
    const clr = clearSquawks(sqRoot);
    assert.equal(clr.event, 'squawks-cleared');
    assert.equal(clr.clearedCount, 1);
    assert.equal(listSquawks(sqRoot).entries.length, 0);
  });

  function marketplaceFixture(name, suitePath = 'demo') {
    const dir = join(realpathSync(workDir), name);
    const root = join(dir, 'sf');
    const homeDir = join(dir, 'home');
    const registry = join(homeDir, '.copilot-extensions', 'local-marketplaces.d');
    const suiteDir = join(dir, suitePath);
    const outer = join(suiteDir, 'marketplace');
    const configPath = join(root, 'config.json');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    mkdirSync(root, { recursive: true });
    mkdirSync(homeDir);
    writeJson(join(root, 'current-manager.json'), { schemaVersion: 1, version: 'unit', slotPath: root });
    const setSource = (folder, mode = 'local-folder') => writeJson(configPath, {
      schemaVersion: 1,
      registerPath: false,
      syncRoot: false,
      cache: { autoGc: false },
      suites: folder
        ? { demo: { mode, folder, installRoot: suiteDir } }
        : { other: { mode: 'local-dev' } },
    });
    const release = (version, fields, path = 'plugins') => {
      const stage = join(dir, `stage-${version}`);
      mkdirSync(join(stage, 'manifest'), { recursive: true });
      const files = {};
      if (path) {
        const plugin = Buffer.from(JSON.stringify({ version }));
        mkdirSync(join(stage, path), { recursive: true });
        writeFileSync(join(stage, path, 'plugin.json'), plugin);
        files[`${path}/plugin.json`] = digest(plugin);
      }
      writeJson(join(stage, 'manifest', 'files.json'), { files });
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId: 'demo', apps: [], ...fields }));
      writeFileSync(join(stage, 'suite.json'), manifest);
      const { shortSlotId, revision } = decodeSuiteManifest(manifest, (_, optional) => (
        optional ? null : readFileSync(join(stage, 'manifest', 'files.json'))
      ));
      return { stage, slot: join(suiteDir, 'v', shortSlotId), shortSlotId, revision };
    };
    const select = ({ stage, slot, shortSlotId, revision }) => {
      setSource(stage);
      cpSync(stage, slot, { recursive: true });
      writeJson(join(suiteDir, 'current.json'), { schemaVersion: 1, suiteId: 'demo', format: 'suite-v1', slotId: shortSlotId, revision });
    };
    const cfg = () => validateConfig(readJson(configPath));
    const applyLedger = () => reconcileDesiredStateLedger(root, cfg(), { homeDir });
    const check = () => reconcile(root, { managerVersion: 'unit', managerSlot: root }, { skipSelfUpdate: true, homeDir });
    return { dir, root, homeDir, registry, suiteDir, outer, linkType, setSource, release, select, cfg, applyLedger, check };
  }

  test('marketplace follows selection through upgrade and rollback', async (t) => {
    const { root, homeDir, registry, outer, setSource, release, select, applyLedger, check } = marketplaceFixture('market-life');
    const key = 'demo:marketplace:marketplace';
    const dropin = join(registry, 'demo-local.json');
    const one = release('one', { marketplace: { path: 'plugins', stableId: 'demo-local', future: { enabled: true } } });
    const two = release('two', { marketplace: { path: 'nested/plugins', stableId: 'demo-local' } }, 'nested/plugins');
    const expectMarketplace = (version, slot, relativePath, stableId) => {
      const target = realpathSync(join(slot, relativePath));
      assert.equal(lstatSync(outer).isSymbolicLink(), true);
      assert.equal(realpathSync(outer), target);
      assert.deepEqual(JSON.parse(readFileSync(join(outer, 'plugin.json'), 'utf8')), { version });
      const entry = readAppliedLedger(root).active[key];
      assert.equal(entry.retentionClass, 'A');
      assert.deepEqual(entry.spec, { target, stableId, relativePath });
    };

    await t.test('activation publishes the descriptor and CLI status reads it', async (t) => {
      setSource(one.stage);
      assert.equal((await check()).suites.demo.event, 'updated');
      expectMarketplace('one', one.slot, 'plugins', 'demo-local');
      const descriptor = readJson(dropin);
      assert.deepEqual(descriptor, {
        schemaVersion: 1, id: 'demo-local', path: outer,
        owner: { installer: 'aperture-switchframe', suiteId: 'demo' }, updatedAt: new Date(descriptor.updatedAt).toISOString(),
      });
      assert.equal(readAppliedLedger(root).active[key].dropinStableId, 'demo-local');
      assert.equal(readAppliedLedger(root).active[key].dropinPath, dropin);
      if (process.platform !== 'win32') assert.equal(lstatSync(dropin).mode & 0o777, 0o600);
      let cliStatus;
      t.mock.method(console, 'log', text => { cliStatus = JSON.parse(text); });
      const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
      const previousHome = process.env[homeKey];
      process.env[homeKey] = homeDir;
      try { await cliMain(['status', '--json', '--root', root]); }
      finally {
        if (previousHome === undefined) delete process.env[homeKey]; else process.env[homeKey] = previousHome;
      }
      assert.deepEqual(cliStatus.suites.demo.marketplace, {
        path: outer, stableId: 'demo-local', target: realpathSync(join(one.slot, 'plugins')), dropinPath: dropin,
      });
      assert.deepEqual(readJson(dropin), descriptor);
      assert.deepEqual(readJson(join(one.slot, 'suite.json')).marketplace.future, { enabled: true });
    });
    await t.test('upgrade and rollback keep the version-blind path and preserve additive fields', async () => {
      const descriptor = readJson(dropin);
      const unnormalized = `${dirname(outer)}${sep}.${sep}marketplace`;
      writeJson(dropin, { ...descriptor, path: unnormalized, future: true, owner: { ...descriptor.owner, future: 'keep' } });
      assert.equal(status(root, { homeDir }).suites.demo.marketplace.dropinPath, dropin);
      assert.equal(readJson(dropin).path, unnormalized, 'status must not rewrite the descriptor');
      setSource(two.stage, 'local-dev');
      assert.equal((await check()).suites.demo.event, 'updated');
      expectMarketplace('two', two.slot, 'nested/plugins', 'demo-local');
      const repaired = readJson(dropin);
      assert.equal(repaired.path, outer);
      assert.equal(repaired.future, true);
      assert.equal(repaired.owner.future, 'keep');
      assert.equal(rollbackSuite(root, 'demo', { homeDir }).event, 'rolled-back');
      expectMarketplace('one', one.slot, 'plugins', 'demo-local');
      assert.deepEqual(readJson(dropin), repaired);
      assert.deepEqual(readJson(join(two.slot, 'nested', 'plugins', 'plugin.json')), { version: 'two' });
    });
    await t.test('changing or removing the ID retires the old descriptor', () => {
      select(release('three', { marketplace: { path: 'plugins', stableId: 'demo-renamed' } }));
      assert.equal(applyLedger().event, undefined);
      const renamed = join(registry, 'demo-renamed.json');
      assert.equal(existsSync(dropin), false);
      assert.equal(readJson(renamed).path, outer);
      assert.equal(readAppliedLedger(root).active[key].dropinPath, renamed);

      select(release('four', { marketplace: { path: 'plugins' } }));
      assert.equal(applyLedger().event, undefined);
      assert.equal(existsSync(renamed), false);
      assert.equal(status(root, { homeDir }).suites.demo.marketplace.dropinPath, undefined);
      assert.equal(readAppliedLedger(root).active[key].dropinPath, null);
    });
  });

  test('marketplace drop-ins refuse takeover and preserve another installation when the old ledger retires', () => {
    const a = marketplaceFixture('market-install-a');
    const b = marketplaceFixture('market-install-b');
    const stableId = 'shared';
    const fields = { marketplace: { path: 'plugins', stableId } };
    a.select(a.release('one', fields));
    b.select(b.release('two', fields));
    assert.equal(a.applyLedger().event, undefined);
    const dropin = join(a.registry, `${stableId}.json`);
    const aDescriptor = readJson(dropin);
    const checkB = () => reconcileDesiredStateLedger(b.root, b.cfg(), { homeDir: a.homeDir });
    const conflict = checkB();
    assert.equal(conflict.event, 'ledger-error');
    assert.match(conflict.marketplaceErrors.demo, /another installation/u);
    assert.deepEqual(readJson(dropin), aDescriptor);

    // Simulate a descriptor already reassigned by an older manager that allowed takeover.
    const bDescriptor = { ...aDescriptor, path: b.outer };
    writeJson(dropin, bDescriptor);
    assert.equal(checkB().event, undefined);
    const bPublished = readFileSync(dropin, 'utf8');
    assert.match(a.applyLedger().marketplaceErrors.demo, /another installation/u);
    a.setSource(null);
    const retirement = a.applyLedger();
    assert.equal(retirement.event, undefined);
    assert.ok(retirement.retired.includes('demo:marketplace:marketplace'));
    assert.equal(readFileSync(dropin, 'utf8'), bPublished);
    assert.equal(status(b.root, { homeDir: a.homeDir }).suites.demo.marketplace.dropinPath, dropin);

    writeJson(dropin, { ...bDescriptor, path: `${b.suiteDir}${sep}.${sep}marketplace` });
    b.setSource(null);
    assert.equal(checkB().event, undefined);
    assert.equal(existsSync(dropin), false, 'retirement compares normalized paths');
  });

  test('marketplace registry uses the same home in the CLI and its sanitized child', () => {
    const { dir, root, homeDir, registry, release, select, cfg } = marketplaceFixture('market-os-home');
    const alternate = join(dir, 'agent-home');
    mkdirSync(alternate);
    const windows = process.platform === 'win32';
    const env = { HOME: windows ? alternate : homeDir, USERPROFILE: windows ? homeDir : alternate, AGENT_HOME: alternate };
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, env);
      select(release('one', { marketplace: { path: 'plugins', stableId: 'original' } }));
      assert.equal(reconcileDesiredStateLedger(root, cfg()).event, undefined);
      const original = join(registry, 'original.json');
      assert.ok(existsSync(original));
      assert.equal(existsSync(join(alternate, '.copilot-extensions')), false);

      const childEnv = buildMinimalEnv();
      assert.equal(childEnv.AGENT_HOME, undefined);
      delete process.env.AGENT_HOME;
      if (windows) delete process.env.HOME;
      select(release('two', { marketplace: { path: 'plugins', stableId: 'replacement' } }));
      assert.equal(reconcileDesiredStateLedger(root, cfg()).event, undefined);
      assert.equal(existsSync(original), false);
      assert.ok(existsSync(join(registry, 'replacement.json')));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  function interruptMarketplaceLedgerCommit(t, fixture, descriptor) {
    const atomicRename = fs.renameSync;
    const ledgerFile = appliedLedgerPath(fixture.root);
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === ledgerFile && existsSync(descriptor)) throw new Error('injected final ledger commit failure');
      return atomicRename(from, to);
    });
    syncBuiltinESMExports();
    try { assert.throws(fixture.applyLedger, /injected final ledger commit failure/u); }
    finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readJson(descriptor).path, fixture.outer);
  }

  test('marketplace withdrawal retires a descriptor after the final ledger commit fails', (t) => {
    const fixture = marketplaceFixture('market-interrupted');
    const { registry, root, release, select, setSource, applyLedger } = fixture;
    const descriptor = join(registry, 'interrupted.json');
    select(release('one', { marketplace: { path: 'plugins', stableId: 'interrupted' } }));
    interruptMarketplaceLedgerCommit(t, fixture, descriptor);
    assert.equal(readAppliedLedger(root).active['demo:marketplace:marketplace'], undefined);
    setSource(null);
    assert.equal(applyLedger().event, undefined);
    assert.equal(existsSync(descriptor), false);
    assert.equal(lstatSync(fixture.outer, { throwIfNoEntry: false }), undefined);
  });

  test('destructive uninstall preserves the marketplace ledger on failure and cleans up on retry', (t) => {
    const fixture = marketplaceFixture('market-uninstall');
    const { root, homeDir, registry, suiteDir, release, select } = fixture;
    select(release('one', { marketplace: { path: 'plugins', stableId: 'uninstall' } }));
    const descriptor = join(registry, 'uninstall.json');
    interruptMarketplaceLedgerCommit(t, fixture, descriptor);
    const owned = readFileSync(descriptor, 'utf8');
    const ledgerFile = appliedLedgerPath(root);
    const ledger = readFileSync(ledgerFile, 'utf8');
    writeFileSync(descriptor, '{}');
    const mock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
    syncBuiltinESMExports();
    try {
      const options = { removeFiles: true, removeSuiteFiles: true, homeDir };
      const failed = uninstall(root, options);
      assert.equal(failed.event, 'uninstall-incomplete');
      assert.equal(failed.filesRemoved, false);
      assert.deepEqual(failed.suitesRemoved, []);
      assert.equal(failed.pendingCleanup[0]?.path, descriptor);
      assert.match(failed.pendingCleanup[0]?.reason, /not owned/u);
      assert.equal(readFileSync(descriptor, 'utf8'), '{}');
      assert.equal(readFileSync(ledgerFile, 'utf8'), ledger);
      assert.ok(existsSync(join(suiteDir, 'current.json')));

      writeFileSync(descriptor, owned);
      const retried = uninstall(root, options);
      assert.equal(retried.event, 'uninstalled');
      assert.equal(existsSync(descriptor), false);
      assert.equal(existsSync(root), false);
      assert.equal(existsSync(suiteDir), false);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test('marketplace ledger tracks a relocated link when the descriptor operation fails', async (t) => {
    for (const [operation, nextId] of [['publication', 'old-id'], ['retirement', 'new-id']]) {
      await t.test(`marketplace relocation survives a descriptor ${operation} failure`, () => {
        const old = marketplaceFixture(`market-move-old-${operation}`);
        const next = marketplaceFixture(`market-move-new-${operation}`);
        old.select(old.release('one', { marketplace: { path: 'plugins', stableId: 'old-id' } }));
        const selected = next.release('two', { marketplace: { path: 'plugins', stableId: nextId } });
        next.select(selected);
        assert.equal(old.applyLedger().event, undefined);
        const dropin = join(old.registry, 'old-id.json');
        const owned = readFileSync(dropin, 'utf8');
        writeFileSync(dropin, '{}');
        writeJson(join(old.root, 'config.json'), next.cfg());

        assert.equal(old.applyLedger().event, 'ledger-error');
        assert.equal(realpathSync(next.outer), realpathSync(join(selected.slot, 'plugins')));
        const ledger = readAppliedLedger(old.root);
        assert.equal(ledger.active['demo:marketplace:marketplace'].suiteDir, next.suiteDir);
        assert.ok(Object.values(ledger.orphaned).some(item => item.suiteDir === old.suiteDir && item.dropinPath === dropin));

        old.setSource(null);
        assert.equal(old.applyLedger().event, 'ledger-error');
        assert.equal(lstatSync(next.outer, { throwIfNoEntry: false }), undefined);
        writeFileSync(dropin, owned);
        assert.equal(old.applyLedger().event, undefined);
        assert.equal(existsSync(dropin), false);
        assert.ok(!Object.values(readAppliedLedger(old.root).orphaned).some(item => item.kind === 'marketplace'));
      });
    }
  });

  test('marketplace drop-in refuses linked registry directories and entries', async (t) => {
    const { dir, root, homeDir, registry, outer, linkType, select, release, applyLedger, check } = marketplaceFixture('market-dropin-links');
    const extensions = dirname(registry);
    const dropin = join(registry, 'linked.json');
    const outside = join(dir, 'outside');
    const target = join(outside, 'linked.json');
    mkdirSync(outside);
    writeJson(target, {
      schemaVersion: 1, id: 'linked', path: join(dir, 'stale'),
      owner: { installer: 'aperture-switchframe', suiteId: 'demo' }, updatedAt: 'old',
    });
    const original = readFileSync(target, 'utf8');
    select(release('one', { marketplace: { path: 'plugins', stableId: 'linked' } }));

    const fileTarget = process.platform === 'win32' ? outside : target;
    const fileLinkType = process.platform === 'win32' ? 'junction' : 'file';
    for (const [label, path, destination, type] of [
      ['extensions directory', extensions, outside, linkType],
      ['registry directory', registry, outside, linkType],
      ['descriptor', dropin, fileTarget, fileLinkType],
    ]) {
      await t.test(`marketplace drop-in publication refuses a linked ${label}`, async () => {
        symlinkSync(destination, path, type);
        const ledger = applyLedger();
        assert.equal(ledger.event, 'ledger-error');
        assert.match(ledger.marketplaceErrors.demo, /symlink/u);
        if (path === registry) assert.equal((await check()).health.reconcile.phaseErrors.ledger, ledger.reason);
        assert.equal(status(root, { homeDir }).suites.demo.marketplace.dropinPath, undefined);
        assert.equal(lstatSync(path).isSymbolicLink(), true);
        assert.equal(readFileSync(target, 'utf8'), original);
        unlinkSync(path);
        if (path !== dropin) mkdirSync(path);
      });
    }
    await t.test('marketplace drop-in retirement refuses a linked descriptor', () => {
      assert.equal(applyLedger().event, undefined);
      assert.equal(readJson(dropin).path, outer);

      unlinkSync(dropin);
      symlinkSync(fileTarget, dropin, fileLinkType);
      select(release('two', {}, null));
      const retirement = applyLedger();
      assert.equal(retirement.event, 'ledger-error');
      assert.match(retirement.marketplaceErrors.demo, /symlink/u);
      assert.equal(lstatSync(dropin).isSymbolicLink(), true);
      assert.equal(readFileSync(target, 'utf8'), original);
    });
  });

  test('marketplace drop-in preserves foreign and corrupt files on publication and retirement', () => {
    const { root, homeDir, registry, outer, setSource, release, select, cfg, applyLedger } = marketplaceFixture('market-dropin-owners');
    const dropin = join(registry, 'claimed.json');
    const key = 'demo:marketplace:marketplace';
    mkdirSync(registry, { recursive: true });
    const first = release('one', { marketplace: { path: 'plugins', stableId: 'claimed' } });
    const blockers = [
      [JSON.stringify({ owner: { installer: 'other', suiteId: 'demo' } }), /not owned/u],
      [JSON.stringify({ owner: { installer: 'aperture-switchframe', suiteId: 'other' } }), /not owned/u],
      ['{', /unreadable/u],
    ];
    select(first);
    for (const [bytes, reason] of blockers) {
      writeFileSync(dropin, bytes);
      const ledger = applyLedger();
      assert.equal(ledger.event, 'ledger-error');
      assert.match(ledger.marketplaceErrors.demo, reason);
      assert.equal(readFileSync(dropin, 'utf8'), bytes);
      assert.equal(readAppliedLedger(root).active[key].dropinPath, null);
    }
    setSource(null);
    assert.ok(applyLedger().retired.includes(key));
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(dropin, 'utf8'), '{');
    unlinkSync(dropin);

    setSource(first.stage);
    assert.equal(applyLedger().event, undefined);
    const owned = readFileSync(dropin, 'utf8');
    select(release('two', { marketplace: { path: 'plugins', stableId: 'replacement' } }));
    for (const [bytes, reason] of blockers) {
      writeFileSync(dropin, bytes);
      const ledger = applyLedger();
      assert.equal(ledger.event, 'ledger-error');
      assert.match(ledger.marketplaceErrors.demo, reason);
      assert.equal(readFileSync(dropin, 'utf8'), bytes);
      assert.ok(Object.values(readAppliedLedger(root).orphaned).some(item => item.dropinPath === dropin));
      assert.equal(existsSync(join(registry, 'replacement.json')), false);
      if (bytes === '{') assert.ok(runGarbageCollection(root, cfg(), { homeDir }).deferred.some(entry => entry.reason === ledger.reason));
    }
    writeFileSync(dropin, owned);
    assert.equal(applyLedger().event, undefined);
    assert.equal(existsSync(dropin), false);
    assert.equal(readJson(join(registry, 'replacement.json')).path, outer);
  });

  test('marketplace refuses malformed paths, an escaping slot link, and a user directory without changing selection', async () => {
    const invalid = [
      null, [], 'plugins', {}, { path: '' }, { path: '../outside' }, { path: '/plugins' },
      { path: 'C:plugins' }, { path: 'nested\\plugins' }, { path: 'plugins\u0000' }, { path: 'plugins\n' },
      { path: 'plugins', stableId: '' }, { path: 'plugins', stableId: 'Upper' }, { path: 'plugins', stableId: null },
    ];
    for (const marketplace of invalid) {
      assert.throws(() => decodeSuiteManifest(
        Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId: 'demo', apps: [], marketplace })),
        (_rel, optional) => optional ? null : Buffer.from('{"files":{}}'),
      ), /marketplace/u);
    }

    const { dir, root, suiteDir, outer, linkType, release, setSource, check } = marketplaceFixture('market-safe');
    const candidate = release('gated', {
      marketplace: { path: 'plugins' },
      gates: [{ id: 'confirm', kind: 'disruptive', title: 'Confirm activation' }],
    });
    setSource(candidate.stage);
    const staged = await check();
    assert.equal(staged.suites.demo.event, 'gated', staged.suites.demo.reason);
    assert.equal(status(root).suites.demo.marketplace, null);
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'plugin.json'), 'keep');
    const target = join(candidate.slot, 'plugins');
    rmSync(target, { recursive: true });
    symlinkSync(outside, target, linkType);
    const activate = () => releaseGates(root, { suiteId: 'demo', gateId: 'confirm', expectedRevision: staged.suites.demo.stagedRevision });
    assert.throws(activate, /outside the slot/u);
    assert.equal(existsSync(join(suiteDir, 'current.json')), false);
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(outside, 'plugin.json'), 'utf8'), 'keep');

    unlinkSync(target);
    assert.throws(activate, /not an installed directory/u);
    mkdirSync(target);
    copyFileSync(join(candidate.stage, 'plugins', 'plugin.json'), join(target, 'plugin.json'));
    mkdirSync(outer);
    writeFileSync(join(outer, 'keep.txt'), 'user data');
    assert.throws(activate, /non-link marketplace path/u);
    assert.equal(existsSync(join(suiteDir, 'current.json')), false);
    assert.equal(readFileSync(join(outer, 'keep.txt'), 'utf8'), 'user data');
    rmSync(outer, { recursive: true });
    assert.equal(activate().releasedSuites.demo.event, 'released-and-activated');
    assert.equal(realpathSync(outer), realpathSync(target));

    rmSync(target, { recursive: true });
    symlinkSync(outside, target, linkType);
    const config = validateConfig(readJson(join(root, 'config.json')));
    assert.match(reconcileDesiredStateLedger(root, config).marketplaceErrors.demo, /outside the slot/u);
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(outside, 'plugin.json'), 'utf8'), 'keep');
  });

  test('marketplace stable IDs reject Windows device names on every platform', () => {
    const decodeId = stableId => decodeSuiteManifest(
      Buffer.from(JSON.stringify({ schemaVersion: 1, suiteId: 'demo', apps: [], marketplace: { path: 'plugins', stableId } })),
      (_rel, optional) => optional ? null : Buffer.from('{"files":{}}'),
    );
    for (const stableId of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9']) {
      assert.throws(() => decodeId(stableId), /reserved Windows device name/u);
    }
    for (const stableId of ['con-local', 'com0', 'com10', 'lpt0', 'lpt10']) {
      assert.equal(decodeId(stableId).marketplace.stableId, stableId);
    }
  });

  test('marketplace reconciliation repairs links and sweeps only stale temp links', async () => {
    const { root, suiteDir, outer, linkType, release, setSource, check } = marketplaceFixture('market-repeat');
    const { stage, slot } = release('one', { marketplace: { path: 'plugins' } });
    setSource(stage);
    await check();
    const target = join(slot, 'plugins');
    const initial = lstatSync(outer, { bigint: true });
    assert.equal((await check()).suites.demo.event, 'unchanged');
    assert.equal(lstatSync(outer, { bigint: true }).ino, initial.ino);
    unlinkSync(outer);
    const oldLink = join(suiteDir, 'marketplace.tmp-orphan');
    const userDir = join(suiteDir, 'marketplace.tmp-user');
    symlinkSync(target, oldLink, linkType);
    mkdirSync(userDir);
    const past = new Date(Date.now() - 48 * 3600_000);
    lutimesSync(oldLink, past, past);
    utimesSync(userDir, past, past);

    assert.equal(status(root).suites.demo.marketplace, null);
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined, 'status must not repair the link');
    runGarbageCollection(root, validateConfig(readJson(join(root, 'config.json'))));
    assert.equal(realpathSync(outer), realpathSync(target));
    assert.equal(lstatSync(oldLink, { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(userDir), true);
    assert.deepEqual(readJson(join(target, 'plugin.json')), { version: 'one' });
  });

  test('marketplace omission and suite withdrawal retire the link and Class A entry', async () => {
    const { root, registry, outer, release, select, setSource, applyLedger, check } = marketplaceFixture('market-retire');
    const installed = release('one', { marketplace: { path: 'plugins', stableId: 'retired' } });
    const { stage, slot } = installed;
    const dropin = join(registry, 'retired.json');
    const target = join(slot, 'plugins');
    select(installed);
    const key = 'demo:marketplace:marketplace';
    assert.ok(applyLedger().added.includes(key));
    setSource(null);
    assert.ok(applyLedger().retired.includes(key));
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(dropin), false);
    assert.equal(readAppliedLedger(root).active[key], undefined);
    assert.deepEqual(readJson(join(target, 'plugin.json')), { version: 'one' });

    setSource(stage);
    assert.ok(applyLedger().added.includes(key));
    assert.equal(readJson(dropin).path, outer);
    setSource(release('empty', {}, null).stage);
    const omitted = await check();
    assert.equal(omitted.suites.demo.event, 'updated');
    assert.equal(status(root).suites.demo.marketplace, null);
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(dropin), false);
    assert.deepEqual(omitted.ledger.retired, [key]);
    assert.equal(readAppliedLedger(root).active[key], undefined);

    assert.deepEqual(readJson(join(target, 'plugin.json')), { version: 'one' });
  });

  test('marketplace activation and reconciliation preserve an unowned link without a declaration', async () => {
    const { dir, root, suiteDir, outer, linkType, release, setSource, check } = marketplaceFixture('market-unowned');
    const target = join(dir, 'user-plugins');
    mkdirSync(target);
    mkdirSync(suiteDir);
    symlinkSync(target, outer, linkType);
    setSource(release('plain', {}, null).stage);

    assert.equal((await check()).suites.demo.event, 'updated');
    assert.equal(realpathSync(outer), realpathSync(target));
    assert.equal((await check()).suites.demo.event, 'unchanged');
    assert.equal(realpathSync(outer), realpathSync(target));
    assert.equal(readAppliedLedger(root).active['demo:marketplace:marketplace'], undefined);
  });

  test('marketplace repair failures keep reconcile unhealthy until repair succeeds', async () => {
    const { outer, release, setSource, check } = marketplaceFixture('market-health');
    setSource(release('one', { marketplace: { path: 'plugins' } }).stage);
    const success = (await check()).health.reconcile.lastSuccessAt;
    assert.ok(success);
    unlinkSync(outer);
    mkdirSync(outer);

    for (const failures of [1, 2]) {
      const { ledger, health, suites } = await check();
      assert.equal(suites.demo.event, 'unchanged');
      assert.equal(ledger.event, 'ledger-error');
      assert.match(ledger.marketplaceErrors.demo, /non-link marketplace path/u);
      assert.ok(ledger.reason.includes(ledger.marketplaceErrors.demo));
      assert.equal(health.reconcile.phaseErrors.ledger, ledger.reason);
      assert.equal(health.reconcile.lastSuccessAt, success);
      assert.equal(health.reconcile.consecutiveFailures, failures);
    }

    rmdirSync(outer);
    const recovered = (await check()).health.reconcile;
    assert.equal(recovered.phaseErrors.ledger, undefined);
    assert.equal(recovered.consecutiveFailures, 0);
    assert.notEqual(recovered.lastSuccessAt, success);
  });

  test('marketplace retirement defers withdrawn roots and ancestors that redirect to unrelated files', async () => {
    const { dir, root, suiteDir, outer, linkType, release, setSource, check } = marketplaceFixture('market-redirect', 'nested/demo');
    setSource(release('one', { marketplace: { path: 'plugins' } }).stage);
    await check();
    setSource(null);
    const cfg = validateConfig(readJson(join(root, 'config.json')));
    const key = 'demo:marketplace:marketplace';
    const owned = readAppliedLedger(root).active[key];
    const unrelated = join(dir, 'unrelated');
    const unrelatedSuite = join(unrelated, 'demo');
    const unrelatedLink = join(unrelatedSuite, 'marketplace');
    mkdirSync(unrelatedSuite, { recursive: true });
    const target = join(dir, 'user-plugins');
    mkdirSync(target);
    symlinkSync(target, unrelatedLink, linkType);

    for (const [redirected, destination] of [[suiteDir, unrelatedSuite], [dirname(suiteDir), unrelated]]) {
      renameSync(redirected, `${redirected}-saved`);
      symlinkSync(destination, redirected, linkType);
      try {
        const result = reconcileDesiredStateLedger(root, cfg);
        assert.equal(result.event, 'ledger-error');
        assert.match(result.marketplaceErrors.demo, /symlink/u);
        assert.deepEqual(readAppliedLedger(root).active[key], owned);
        const gc = runGarbageCollection(root, cfg);
        assert.ok(gc.deferred.some(entry => entry.path === appliedLedgerPath(root) && entry.reason === result.reason));
        assert.equal(realpathSync(unrelatedLink), realpathSync(target));
      } finally {
        unlinkSync(redirected);
        renameSync(`${redirected}-saved`, redirected);
      }
    }

    assert.ok(reconcileDesiredStateLedger(root, cfg).retired.includes(key));
    assert.equal(lstatSync(outer, { throwIfNoEntry: false }), undefined);
  });

  test('marketplace drop-in failures cross transition boundaries', async (t) => {
    const { dir, root, homeDir, registry, release, select, applyLedger, check } = marketplaceFixture('market-transition');
    select(release('one', { marketplace: { path: 'plugins', stableId: 'transition' } }));
    assert.equal(applyLedger().event, undefined);
    writeFileSync(join(registry, 'transition.json'), '{}');

    const extra = release('extra', { suiteId: 'extra' }, null);
    const tracked = join(dir, 'tracked');
    mkdirSync(tracked);
    writeJson(join(tracked, 'loadout.json'), { format: 1, machines: { 'test-box': { suites: ['extra'] } } });
    const cfgPath = join(root, 'config.json');
    const cfg = readJson(cfgPath);
    cfg.loadout = {
      machineId: 'test-box',
      source: { mode: 'local-folder', folder: tracked },
      allowedSuites: { extra: { mode: 'local-folder', folder: extra.stage } },
    };
    writeJson(cfgPath, cfg);

    let failure;
    await t.test('loadout release and replay surface the marketplace drop-in error', async () => {
      const { loadout } = await check();
      assert.equal(loadout.event, 'gated', loadout.reason);
      const loadoutArgs = { loadout: true, expectedRevision: loadout.revision, dedupeKey: 'loadout-release', homeDir };
      const added = releaseGates(root, loadoutArgs);
      assert.equal(added.event, 'loadout-released');
      failure = added.ledger;
      assert.equal(failure?.event, 'ledger-error');
      assert.match(failure.marketplaceErrors.demo, /not owned/u);
      assert.deepEqual(releaseGates(root, loadoutArgs), { ...added, event: 'already-released' });
    });
    await t.test('suite release and replay surface the marketplace drop-in error', async () => {
      const update = release('extra-update', {
        suiteId: 'extra', gates: [{ id: 'confirm', kind: 'disruptive', title: 'Confirm activation' }],
      }, null);
      copyFileSync(join(update.stage, 'suite.json'), join(extra.stage, 'suite.json'));
      const staged = (await check()).suites.extra;
      assert.equal(staged.event, 'gated', staged.reason);
      const suiteArgs = { suiteId: 'extra', expectedRevision: staged.stagedRevision, dedupeKey: 'suite-release', homeDir };
      const released = releaseGates(root, suiteArgs);
      assert.equal(released.releasedSuites.extra.event, 'released-and-activated');
      assert.deepEqual(released.ledger, failure);
      assert.deepEqual(releaseGates(root, suiteArgs), { ...released, event: 'already-released' });
    });
    await t.test('rollback surfaces the marketplace drop-in error', () => {
      const rolledBack = rollbackSuite(root, 'extra', { homeDir });
      assert.equal(rolledBack.event, 'rolled-back');
      assert.deepEqual(rolledBack.ledger, failure);
    });
  });

  test('reconcile refreshes outer dispatch.mjs, prunes removed per-suite command stubs, and GC sweeps bin/ orphan temps', async () => {
    const bRoot = join(workDir, 'binstub-refresh-root');
    const sDir = join(workDir, 'binstub-refresh-suite');
    const draft = join(workDir, 'binstub-refresh-draft');
    const stage = join(workDir, 'binstub-refresh-stage');
    mkdirSync(join(bRoot, 'bin'), { recursive: true });
    mkdirSync(join(sDir, 'bin'), { recursive: true });
    mkdirSync(join(draft, 'apps'), { recursive: true });
    writeFileSync(join(draft, 'apps', 'cli.mjs'), 'export async function main() {}\n');
    writeFileSync(join(draft, 'suite.json'), JSON.stringify({
      schemaVersion: 1,
      suiteId: 'demo',
      rootCommand: 'demo',
      manifestDir: 'manifest',
      release: { version: '1.0.0' },
      apps: [{ id: 'cli', kind: 'command', runtime: 'node', entrypoint: 'apps/cli.mjs', commands: ['gantry'] }],
    }, null, 2));
    const prom = promote(draft, stage);

    const slotDir = join(sDir, 'v', prom.shortSlotId);
    mkdirSync(join(slotDir, 'apps'), { recursive: true });
    mkdirSync(join(slotDir, 'manifest'), { recursive: true });
    copyFileSync(join(stage, 'suite.json'), join(slotDir, 'suite.json'));
    copyFileSync(join(stage, 'apps', 'cli.mjs'), join(slotDir, 'apps', 'cli.mjs'));
    copyFileSync(join(stage, 'manifest', 'files.json'), join(slotDir, 'manifest', 'files.json'));
    writeJson(join(slotDir, 'metadata.json'), { schemaVersion: 1, revision: prom.revision, envDirs: {} });
    writeJson(join(sDir, 'current.json'), {
      format: 'suite-v1',
      slotLayout: 'v',
      suiteId: 'demo',
      generation: 1,
      slotId: prom.shortSlotId,
      revision: prom.revision,
      activatedSlots: [prom.shortSlotId],
      selectedAt: new Date().toISOString(),
    });
    writeJson(join(bRoot, 'config.json'), {
      schemaVersion: 1,
      registerPath: false,
      suites: { demo: { mode: 'local-folder', folder: stage, installRoot: sDir } },
    });
    writeJson(join(bRoot, 'current-manager.json'), { schemaVersion: 1, version: 'unit-1', commit: null, slotPath: bRoot });

    // Seed stale outer dispatch.mjs, obsolete per-suite command stub (legacy template targeting this root),
    // foreign script invoking a different dispatcher, and old .tmp-* files in bin/.
    writeFileSync(join(bRoot, 'bin', 'dispatch.mjs'), '// stale outer dispatch\n');
    const rootDispatch = join(bRoot, 'bin', 'dispatch.mjs');
    writeFileSync(join(sDir, 'bin', 'oldcmd.cmd'), `@echo off\r\n"node" "${rootDispatch}" run-app --suite "demo" --app "oldcmd" -- %*\r\n`);
    writeFileSync(join(sDir, 'bin', 'foreign.cmd'), '@echo off\r\n"node" "C:\\other\\dispatch.mjs" suite-cmd --suite "demo" -- %*\r\n');
    writeFileSync(join(sDir, 'bin', 'foreign.txt'), 'keep me\n');
    const oldTmpSuite = join(sDir, 'bin', '.tmp-deadbeef-1234');
    const oldTmpRoot = join(bRoot, 'bin', '.tmp-cafebabe-5678');
    writeFileSync(oldTmpSuite, 'stale');
    writeFileSync(oldTmpRoot, 'stale');
    const past = new Date(Date.now() - 48 * 3600_000);
    utimesSync(oldTmpSuite, past, past);
    utimesSync(oldTmpRoot, past, past);

    await reconcile(bRoot, { managerVersion: 'unit-1', managerSlot: bRoot }, { skipSelfUpdate: true });

    const expectedDispatch = readFileSync(join(REPO_ROOT, 'runtime', 'dispatch.mjs'), 'utf8');
    assert.equal(readFileSync(join(bRoot, 'bin', 'dispatch.mjs'), 'utf8'), expectedDispatch, 'outer dispatch.mjs must refresh on reconcile');
    assert.equal(existsSync(join(sDir, 'bin', 'gantry.cmd')), true, 'declared command stub must exist');
    assert.equal(existsSync(join(sDir, 'bin', 'oldcmd.cmd')), false, 'obsolete Switchframe-generated stub must be pruned');
    assert.equal(existsSync(join(sDir, 'bin', 'foreign.cmd')), true, 'user script targeting another root dispatcher must never be pruned');
    assert.equal(existsSync(join(sDir, 'bin', 'foreign.txt')), true, 'foreign file in suite bin/ must never be pruned');
    assert.equal(existsSync(oldTmpSuite), false, 'stale .tmp-* in suite bin/ must be swept by GC');
    assert.equal(existsSync(oldTmpRoot), false, 'stale .tmp-* in root bin/ must be swept by GC');

    // Direct runGarbageCollection also sweeps bin/ temps.
    const tmpAgain = join(sDir, 'bin', '.tmp-second-9999');
    writeFileSync(tmpAgain, 'stale2');
    utimesSync(tmpAgain, past, past);
    const gcOut = runGarbageCollection(bRoot, validateConfig(readJson(join(bRoot, 'config.json'))));
    assert.ok(gcOut.removed.orphanTemps.includes('.tmp-second-9999'));
    assert.equal(existsSync(tmpAgain), false);
  });

  test('job.onSlotChange normalizes boolean, self, any, and suite allowlists and rejects invalid declarations', () => {
    assert.equal(normalizeJobOnSlotChange(undefined, 'j'), false);
    assert.equal(normalizeJobOnSlotChange(false, 'j'), false);
    assert.equal(normalizeJobOnSlotChange(true, 'j'), 'self');
    assert.equal(normalizeJobOnSlotChange('self', 'j'), 'self');
    assert.equal(normalizeJobOnSlotChange('any', 'j'), 'any');
    assert.deepEqual(normalizeJobOnSlotChange(['alpha', 'beta', 'alpha'], 'j'), ['alpha', 'beta']);
    assert.equal(normalizeJobOnSlotChange([], 'j'), false);
    assert.throws(() => normalizeJobOnSlotChange('invalid-mode', 'j'), /onSlotChange/u);
    assert.throws(() => normalizeJobOnSlotChange(['../bad'], 'j'), /onSlotChange/u);

    assert.equal(jobMatchesSlotChange(false, 'alpha', 'alpha'), false);
    assert.equal(jobMatchesSlotChange('self', 'alpha', 'alpha'), true);
    assert.equal(jobMatchesSlotChange('self', 'alpha', 'beta'), false);
    assert.equal(jobMatchesSlotChange('any', 'alpha', 'beta'), true);
    assert.equal(jobMatchesSlotChange(['beta'], 'alpha', 'beta'), true);
    assert.equal(jobMatchesSlotChange(['beta'], 'alpha', 'gamma'), false);

    const decoded = decodeSuiteManifest(
      Buffer.from(JSON.stringify({
        schemaVersion: 1,
        suiteId: 'demo',
        apps: [{ id: 'sync', kind: 'job', runtime: 'node', entrypoint: 'job.mjs', job: { intervalSec: 1800, onSlotChange: 'any' } }],
      })),
      (_rel, optional) => optional ? null : Buffer.from('{"files":{"job.mjs":"' + 'a'.repeat(64) + '"}}'),
    );
    assert.equal(decoded.apps[0].job.intervalSec, 1800);
    assert.equal(decoded.apps[0].job.onSlotChange, 'any');
  });

  test('createJobDispatchCoordinator coalesces active-job slot-diffs, retries lock contention, and releases reservations on cancel', async () => {
    const launches = [];
    let releaseFirst = null;
    let contendCount = 0;
    const coord = createJobDispatchCoordinator({
      retryDelayMs: 10,
      maxRetries: 3,
      runOnce: async (key, triggerInfo, attempt) => {
        launches.push({ key, trigger: triggerInfo?.trigger || 'interval', rev: triggerInfo?.revision || null, attempt });
        if (triggerInfo?.revision === 'rev-1') {
          return { launched: true, retryable: false, onComplete: done => { releaseFirst = done; } };
        }
        if (triggerInfo?.revision === 'rev-contend' && contendCount < 1) {
          contendCount++;
          return { launched: false, retryable: true };
        }
        if (triggerInfo?.revision === 'rev-cancel') {
          return { launched: false, retryable: true };
        }
        return { launched: true, retryable: false, onComplete: done => done() };
      },
    });

    const waitUntil = async (pred, timeoutMs = 1500) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise(r => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for coordinator condition');
    };

    // 1. Active-job coalescing: two slot-change triggers while running collapse to one trailing run with latest diff metadata.
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-1' });
    assert.equal(coord.isRunning('demo/j'), true);
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-2' });
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-3' });
    assert.equal(coord.hasPending('demo/j'), true);
    releaseFirst();
    await waitUntil(() => !coord.isRunning('demo/j'));
    assert.equal(coord.hasPending('demo/j'), false);
    assert.deepEqual(launches.map(l => l.rev), ['rev-1', 'rev-3']);

    // 2. Lock-contention retry runs bounded retry and eventually releases reservation.
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-contend' });
    assert.equal(coord.hasRetry('demo/j'), true);
    assert.equal(coord.isRunning('demo/j'), true);
    await waitUntil(() => !coord.isRunning('demo/j'));
    assert.equal(coord.hasRetry('demo/j'), false);
    assert.equal(launches.filter(l => l.rev === 'rev-contend').length, 2);

    // 3. Cancel during pending retry immediately releases reservation so restored job key executes cleanly.
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-cancel' });
    assert.equal(coord.hasRetry('demo/j'), true);
    assert.equal(coord.isRunning('demo/j'), true);
    coord.cancel('demo/j');
    assert.equal(coord.hasRetry('demo/j'), false);
    assert.equal(coord.isRunning('demo/j'), false);
    await coord.trigger('demo/j', { trigger: 'slot-change', revision: 'rev-restored' });
    assert.equal(coord.isRunning('demo/j'), false);
    assert.equal(launches.at(-1).rev, 'rev-restored');
  });

  test('parseCatFileBatchOutput verifies OID, blob type, size, framing, and SHA-1 integrity', () => {
    const blobOid = b => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
    const aBytes = Buffer.from('hello world\n', 'utf8');
    const bBytes = Buffer.from([0x00, 0x01, 0xff, 0x0a, 0x42]);
    const aOid = blobOid(aBytes);
    const bOid = blobOid(bBytes);
    const makeBatch = parts => Buffer.concat(parts.map(({ oid, type = 'blob', size, body, nl = true }) => Buffer.concat([
      Buffer.from(`${oid} ${type} ${size ?? body.length}\n`, 'utf8'),
      body,
      nl ? Buffer.from('\n', 'utf8') : Buffer.alloc(0),
    ])));

    const valid = makeBatch([{ oid: aOid, body: aBytes }, { oid: bOid, body: bBytes }]);
    const parsed = parseCatFileBatchOutput(valid, [
      { oid: aOid, size: aBytes.length, samplePath: 'a.txt' },
      { oid: bOid, size: bBytes.length, samplePath: 'b.bin' },
    ]);
    assert.deepEqual(parsed.get(aOid), aBytes);
    assert.deepEqual(parsed.get(bOid), bBytes);

    assert.throws(
      () => parseCatFileBatchOutput(makeBatch([{ oid: aOid, type: 'tree', body: aBytes }]), [{ oid: aOid, size: aBytes.length, samplePath: 'a.txt' }]),
      /Unexpected git cat-file --batch header/u,
    );
    assert.throws(
      () => parseCatFileBatchOutput(makeBatch([{ oid: aOid, body: Buffer.from('tampered!!\n\n') }]), [{ oid: aOid, size: aBytes.length, samplePath: 'a.txt' }]),
      /OID mismatch/u,
    );
    assert.throws(
      () => parseCatFileBatchOutput(makeBatch([{ oid: aOid, body: aBytes, nl: false }]), [{ oid: aOid, size: aBytes.length, samplePath: 'a.txt' }]),
      /Truncated git cat-file --batch payload/u,
    );
    assert.throws(
      () => parseCatFileBatchOutput(Buffer.concat([valid, Buffer.from('extra')]), [
        { oid: aOid, size: aBytes.length, samplePath: 'a.txt' },
        { oid: bOid, size: bBytes.length, samplePath: 'b.bin' },
      ]),
      /Unexpected trailing bytes/u,
    );
  });

  test('createCommitReader streams bounded batches, deduplicates blobs, ignores non-regular modes, and enforces guards', () => {
    const blobOid = b => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
    const sharedBytes = Buffer.from('shared-content\n', 'utf8');
    const binBytes = Buffer.from([0x00, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const thirdBytes = Buffer.from('third-file-payload', 'utf8');
    const sharedOid = blobOid(sharedBytes);
    const binOid = blobOid(binBytes);
    const thirdOid = blobOid(thirdBytes);
    const blobs = new Map([
      [sharedOid, sharedBytes],
      [binOid, binBytes],
      [thirdOid, thirdBytes],
    ]);
    const lsTreeOut = [
      `100644 blob ${sharedOid} ${String(sharedBytes.length).padStart(7)}\talpha.txt`,
      `100644 blob ${sharedOid} ${String(sharedBytes.length).padStart(7)}\tnested/dup.txt`,
      `100644 blob ${binOid} ${String(binBytes.length).padStart(7)}\tnested/blob.bin`,
      `100644 blob ${thirdOid} ${String(thirdBytes.length).padStart(7)}\tthird.txt`,
      `120000 blob ${sharedOid} ${String(sharedBytes.length).padStart(7)}\tsymlink.txt`,
      `100755 blob ${sharedOid} ${String(sharedBytes.length).padStart(7)}\texec.sh`,
    ].join('\0') + '\0';

    const batchCalls = [];
    const directCalls = [];
    const mockRunGit = (_cwd, args, opts = {}) => {
      if (args[0] === 'ls-tree') return lsTreeOut;
      if (args[0] === 'cat-file' && args[1] === '--batch') {
        const oids = String(opts.input || '').trim().split('\n').filter(Boolean);
        batchCalls.push(oids);
        return Buffer.concat(oids.map(oid => {
          const body = blobs.get(oid);
          return Buffer.concat([Buffer.from(`${oid} blob ${body.length}\n`, 'utf8'), body, Buffer.from('\n', 'utf8')]);
        }));
      }
      if (args[0] === 'cat-file' && args[1] === 'blob') {
        directCalls.push(args[2]);
        return Buffer.from(blobs.get(args[2]));
      }
      throw new Error(`Unexpected git args: ${args.join(' ')}`);
    };

    const sha = 'a'.repeat(40);
    const reader = createCommitReader('/virtual/store', sha, { runGitFn: mockRunGit, maxBatchItems: 2 });
    assert.equal(reader.hasFile('alpha.txt'), true);
    assert.equal(reader.hasFile('nested/dup.txt'), true);
    assert.equal(reader.hasFile('symlink.txt'), false, 'symlinks (120000) must be excluded');
    assert.equal(reader.hasFile('exec.sh'), false, 'executable files (100755) must be excluded');
    assert.equal(reader.hasFile('missing.txt'), false);

    // 4 paths covering 3 unique OIDs with maxBatchItems=2 -> exactly 2 cat-file --batch calls (2 + 1).
    const visited = [];
    reader.visitFiles(['alpha.txt', 'nested/dup.txt', 'nested/blob.bin', 'third.txt'], (rel, bytes) => {
      visited.push([rel, Buffer.from(bytes)]);
    });
    assert.equal(batchCalls.length, 2);
    assert.deepEqual(batchCalls[0], [sharedOid, binOid]);
    assert.deepEqual(batchCalls[1], [thirdOid]);
    const visitedMap = new Map(visited);
    assert.deepEqual(visitedMap.get('alpha.txt'), sharedBytes);
    assert.deepEqual(visitedMap.get('nested/dup.txt'), sharedBytes);
    assert.deepEqual(visitedMap.get('nested/blob.bin'), binBytes);
    assert.deepEqual(visitedMap.get('third.txt'), thirdBytes);
    assert.deepEqual(reader.readFile('nested/blob.bin'), binBytes);

    // A single blob exceeding maxBatchBytes (while <= per-file limit) routes directly to cat-file blob without exceeding batch ceiling.
    const tightReader = createCommitReader('/virtual/store', sha, { runGitFn: mockRunGit, maxBatchBytes: 75 });
    const tightVisited = new Map();
    tightReader.visitFiles(['nested/blob.bin', 'third.txt'], (rel, bytes) => {
      tightVisited.set(rel, Buffer.from(bytes));
    }, 1024);
    assert.deepEqual(directCalls, [thirdOid]);
    assert.deepEqual(tightVisited.get('nested/blob.bin'), binBytes);
    assert.deepEqual(tightVisited.get('third.txt'), thirdBytes);

    assert.throws(() => reader.readFile('missing.txt'), /Committed regular file not found/u);
    assert.throws(() => reader.readFiles(['alpha.txt'], 4), /exceeds size limit/u);
  });

  test('CI perf bar: 150-file suite install and manager self-update stay within budgets.json Git spawn ceilings', async () => {
    const budgets = JSON.parse(readFileSync(join(REPO_ROOT, 'budgets.json'), 'utf8'));
    const gitBudget = budgets.gitCommitReadBudget;
    assert.ok(gitBudget, 'budgets.json must declare gitCommitReadBudget');
    const blobOid = b => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

    const makeMockCommit = fileMap => {
      const blobs = new Map();
      const rows = [];
      for (const [rel, bytes] of Object.entries(fileMap)) {
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
        const oid = blobOid(buf);
        blobs.set(oid, buf);
        rows.push(`100644 blob ${oid} ${String(buf.length).padStart(7)}\t${rel}`);
      }
      const lsTreeOut = `${rows.join('\0')}\0`;
      let spawns = 0;
      const runGitFn = (_cwd, args, opts = {}) => {
        spawns++;
        if (args[0] === 'ls-tree') return lsTreeOut;
        if (args[0] === 'cat-file' && args[1] === '--batch') {
          const oids = String(opts.input || '').trim().split('\n').filter(Boolean);
          return Buffer.concat(oids.map(oid => {
            const body = blobs.get(oid);
            return Buffer.concat([Buffer.from(`${oid} blob ${body.length}\n`, 'utf8'), body, Buffer.from('\n', 'utf8')]);
          }));
        }
        if (args[0] === 'cat-file' && args[1] === 'blob') return Buffer.from(blobs.get(args[2]));
        throw new Error(`Unexpected git args: ${args.join(' ')}`);
      };
      return { runGitFn, getSpawns: () => spawns };
    };

    // 1. 150-file suite-v1 commit install must stay within O(1) Git spawn ceiling (never O(N)).
    const suiteFiles = {};
    const manifestHashes = {};
    for (let i = 0; i < gitBudget.sampleFileCount; i++) {
      const rel = `modules/mod-${String(i).padStart(3, '0')}.mjs`;
      const content = Buffer.from(`export const id = ${i};\n`, 'utf8');
      suiteFiles[rel] = content;
      manifestHashes[rel] = digest(content);
    }
    suiteFiles['suite.json'] = JSON.stringify({
      schemaVersion: 1,
      suiteId: 'perf-bar-suite',
      manifestDir: 'manifest',
      apps: [],
    });
    suiteFiles['manifest/files.json'] = JSON.stringify({ files: manifestHashes });

    const suiteMock = makeMockCommit(suiteFiles);
    const sha = 'b'.repeat(40);
    const candidate = readGitFootprint('/virtual/suite-store', sha, { runGitFn: suiteMock.runGitFn });
    const perfRoot = join(workDir, 'perf-bar-sf-root');
    const perfSuiteDir = join(workDir, 'perf-bar-suite-dir');
    mkdirSync(perfRoot, { recursive: true });
    const perfPolicy = { mode: 'git-main', repo: 'https://github.com/example/perf-bar-suite.git', branch: 'main', installRoot: perfSuiteDir };
    const perfCfg = validateConfig({ schemaVersion: 1, registerPath: false, suites: { 'perf-bar-suite': perfPolicy } });
    const installed = await installSuiteFootprint(perfRoot, perfCfg, 'perf-bar-suite', candidate, perfPolicy, 'unit-1', null);
    assert.equal(installed.gated, false);
    assert.equal(installed.fileCount, gitBudget.sampleFileCount + 2);
    assert.ok(
      suiteMock.getSpawns() <= gitBudget.maxGitSpawnsForSuiteInstall,
      `150-file suite install spawned ${suiteMock.getSpawns()} git processes > budget ${gitBudget.maxGitSpawnsForSuiteInstall}`,
    );

    // 2. 15-file manager self-update must stay within O(1) Git spawn ceiling.
    const mgrNames = Array.from({ length: 15 }, (_, i) => `mod${i}.mjs`);
    const mgrFiles = { 'runtime/runtime-files.json': JSON.stringify(mgrNames) };
    for (const name of mgrNames) mgrFiles[`runtime/${name}`] = `export const name = '${name}';\n`;
    const mgrMock = makeMockCommit(mgrFiles);
    const loadedMgr = readManagerFilesFromCommit('/virtual/mgr-store', sha, { runGitFn: mgrMock.runGitFn });
    assert.equal(Object.keys(loadedMgr).length, mgrNames.length);
    assert.ok(
      mgrMock.getSpawns() <= gitBudget.maxGitSpawnsForManagerUpdate,
      `15-file manager update spawned ${mgrMock.getSpawns()} git processes > budget ${gitBudget.maxGitSpawnsForManagerUpdate}`,
    );
  });
});
