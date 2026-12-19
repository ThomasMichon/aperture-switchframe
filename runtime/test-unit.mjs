import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateBranch, validateRepoUrl, classifyRemote } from './git.mjs';
import { buildWindowsTaskXml, shouldAllowCommittedServiceLaunch, syncSharedPeerBin, validateConfig } from './manager.mjs';
import {
  assertRollbackStateCompatible, assertSafeRelPath, buildMinimalEnv, decodeLocalOverrides,
  decodeSuiteManifest, decodeTrackedLoadout, digest, mergeVersionedState, readJson,
  readVersionedState, resolveContainedPath, resolveEffectiveLoadout, sharedBinDir, writeJson,
} from './store.mjs';
import { runSuiteCommand } from './suite-app.mjs';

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
});
