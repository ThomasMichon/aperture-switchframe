import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { validateBranch, validateRepoUrl, classifyRemote } from './git.mjs';
import { validateConfig } from './manager.mjs';
import {
  assertSafeRelPath, buildMinimalEnv, decodeLocalOverrides, decodeTrackedLoadout,
  digest, readJson, resolveContainedPath, resolveEffectiveLoadout, writeJson,
} from './store.mjs';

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
});
