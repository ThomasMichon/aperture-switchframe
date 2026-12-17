#!/usr/bin/env node
/**
 * Two-tier timed test runner for aperture-switchframe.
 * - Tier 1 (`--tier unit`, default): fast pure-unit tests, hygiene lint, runtime syntax check,
 *   and CLI startup probe in a sandboxed per-run env (enforcing budgets.json).
 * - Tier 2 (`--tier container`): runs Tier 1 inside a disposable rootless Podman container
 *   with the repo mounted read-only (zero writes to host checkout or user state).
 * - OS boundary (`--tier os-boundary`): runs Windows-native qualification suites
 *   (test-pilot-runtime.mjs, test-v1-contracts.mjs) in an isolated temp root with wall-time reporting.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { run as runNodeTests } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HYGIENE_SCRIPT = join(REPO_ROOT, 'tools', 'hygiene-lint.mjs');
const CLI_ENTRY = join(REPO_ROOT, 'runtime', 'cli.mjs');
const UNIT_FILES = [join(REPO_ROOT, 'runtime', 'test-unit.mjs')];
const OS_BOUNDARY_FILES = [
  join(REPO_ROOT, 'runtime', 'test-pilot-runtime.mjs'),
  join(REPO_ROOT, 'runtime', 'test-v1-contracts.mjs'),
];

function parseArgs(argv) {
  const opts = { tier: 'unit', ci: false, report: null, skipStartup: false, inContainer: false, tempRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tier' && argv[i + 1]) opts.tier = argv[++i];
    else if (a === '--ci') opts.ci = true;
    else if (a === '--report' && argv[i + 1]) opts.report = argv[++i];
    else if (a === '--temp-root' && argv[i + 1]) opts.tempRoot = argv[++i];
    else if (a === '--no-startup-check') opts.skipStartup = true;
    else if (a === '--in-container') opts.inContainer = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const ALLOWED_OS_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'LANG', 'LC_ALL', 'TERM', 'TZ', 'CI', 'GITHUB_ACTIONS',
]);

function buildSandboxedEnv(sandboxRoot) {
  const home = join(sandboxRoot, 'home');
  const localAppData = join(sandboxRoot, 'localappdata');
  const appData = join(sandboxRoot, 'appdata');
  const runtimeDir = join(sandboxRoot, 'run');
  const tmp = join(sandboxRoot, 'tmp');
  const gitConfig = join(sandboxRoot, 'gitconfig');
  for (const d of [home, localAppData, appData, runtimeDir, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(gitConfig, '[core]\n  autocrlf = false\n');

  const overrides = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: runtimeDir,
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    APERTURE_TEST_SANDBOX: sandboxRoot,
  };

  // Inherit only required OS runtime variables so caller credentials (AZURE_CONFIG_DIR, SSH_AUTH_SOCK, etc.) never leak.
  const overrideUpper = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (!ALLOWED_OS_ENV_KEYS.has(upper) || overrideUpper.has(upper)) continue;
    env[k] = v;
  }
  Object.assign(env, overrides);
  return env;
}

function runSubprocessCheck(name, fileRel, args, env, timeoutMs, tier = 'unit') {
  const t0 = performance.now();
  const spawnOpts = {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
  };
  if (timeoutMs != null) spawnOpts.timeout = timeoutMs;
  const res = spawnSync(process.execPath, args, spawnOpts);
  const ms = Number((performance.now() - t0).toFixed(2));
  const ok = !res.error && res.status === 0;
  return {
    name,
    file: fileRel,
    tier,
    status: ok ? 'pass' : 'fail',
    durationMs: ms,
    error: ok ? null : (res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 600)),
  };
}

function measureCliStartup(env, sandboxRoot, runs = 3) {
  const fakeRoot = join(sandboxRoot, 'sf-startup-root');
  mkdirSync(fakeRoot, { recursive: true });
  writeFileSync(join(fakeRoot, 'config.json'), JSON.stringify({
    schemaVersion: 1,
    product: { mode: 'git-main', repo: 'https://github.com/example/sf.git', branch: 'current' },
    suites: {
      demo: { mode: 'git-main', repo: 'https://github.com/example/demo.git', branch: 'current' },
    },
  }));
  writeFileSync(join(fakeRoot, 'current-manager.json'), JSON.stringify({ versionId: 'unit-probe', slot: 'v0' }));
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const res = spawnSync(process.execPath, [CLI_ENTRY, 'status', '--root', fakeRoot], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    const ms = Number((performance.now() - t0).toFixed(2));
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`CLI startup probe failed (exit=${res.status}): ${res.stderr || res.stdout}`);
    }
    samples.push(ms);
  }
  return { bestMs: Math.min(...samples), samples };
}

function runInContainer(opts) {
  if (opts.report) {
    throw new Error('--report is not supported with --tier container (read-only workspace mount)');
  }
  const args = [
    'run', '--rm', '--network=none',
    '-v', `${REPO_ROOT}:/workspace:ro`,
    '--tmpfs', '/tmp:rw,size=256m',
    '-e', 'HOME=/tmp/home',
    '-e', 'TMPDIR=/tmp',
    '-w', '/workspace',
    'node:22-alpine',
    'node', 'tools/run-tests.mjs', '--tier', 'unit', '--in-container',
    ...(opts.ci ? ['--ci'] : []),
    ...(opts.skipStartup ? ['--no-startup-check'] : []),
  ];
  const res = spawnSync('podman', args, { stdio: 'inherit', windowsHide: true });
  if (res.error) {
    console.error(`Container tier requires rootless Podman: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.tier === 'container') {
    runInContainer(opts);
    return;
  }
  if (opts.tier !== 'unit' && opts.tier !== 'os-boundary' && opts.tier !== 'all') {
    throw new Error(`Unsupported --tier "${opts.tier}" (expected: unit | container | os-boundary | all)`);
  }

  const budgets = JSON.parse(readFileSync(join(REPO_ROOT, 'budgets.json'), 'utf8'));
  const sandboxRoot = mkdtempSync(join(opts.tempRoot ? resolve(opts.tempRoot) : tmpdir(), 'switchframe-sandbox-'));
  const sandboxEnv = buildSandboxedEnv(sandboxRoot);
  const savedEnv = { ...process.env };
  const startedAt = performance.now();

  try {
    const leafCases = [];
    const suiteFailures = [];
    const runUnit = opts.tier === 'unit' || opts.tier === 'all';
    const runOsBoundary = opts.tier === 'os-boundary' || opts.tier === 'all';

    if (runUnit) {
      leafCases.push(runSubprocessCheck('public hygiene lint', 'tools/hygiene-lint.mjs', [HYGIENE_SCRIPT], sandboxEnv, 15000));
      const runtimeFiles = readdirSync(join(REPO_ROOT, 'runtime')).filter(f => f.endsWith('.mjs')).sort();
      for (const rf of runtimeFiles) {
        leafCases.push(runSubprocessCheck(`syntax check ${rf}`, `runtime/${rf}`, ['--check', join(REPO_ROOT, 'runtime', rf)], sandboxEnv, 10000));
      }

      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, sandboxEnv);

      const expectedFiles = new Map(UNIT_FILES.map(f => [relative(REPO_ROOT, f).replaceAll('\\', '/'), 0]));
      const activeStacks = new Map();
      const stream = runNodeTests({ files: UNIT_FILES, timeout: budgets.suiteMaxMs });
      for await (const ev of stream) {
        if (ev.type === 'test:start') {
          const fKey = ev.data.file || '(unknown)';
          const stack = activeStacks.get(fKey) || [];
          const top = stack[stack.length - 1];
          if (top && ev.data.nesting > top.nesting) top.hasSubtests = true;
          stack.push({ name: ev.data.name, nesting: ev.data.nesting, hasSubtests: false });
          activeStacks.set(fKey, stack);
        } else if (ev.type === 'test:pass' || ev.type === 'test:fail') {
          const fKey = ev.data.file || '(unknown)';
          const stack = activeStacks.get(fKey) || [];
          let entry = null;
          for (let idx = stack.length - 1; idx >= 0; idx--) {
            if (stack[idx].name === ev.data.name && stack[idx].nesting === ev.data.nesting) {
              entry = stack.splice(idx, 1)[0];
              break;
            }
          }
          const isSuite = ev.data.details?.type === 'suite' || Boolean(entry?.hasSubtests);
          const isFileWrapper = ev.data.file && ev.data.name === ev.data.file;
          const ms = Number((ev.data.details?.duration_ms ?? 0).toFixed(2));
          const fileRel = ev.data.file ? relative(REPO_ROOT, ev.data.file).replaceAll('\\', '/') : '(unknown)';
          if (isSuite || isFileWrapper) {
            if (ev.type === 'test:fail') {
              suiteFailures.push({ name: ev.data.name, file: fileRel, error: ev.data.details?.error?.message || 'suite/file failed' });
            }
            continue;
          }
          if (!ev.data.skip && !ev.data.todo && expectedFiles.has(fileRel)) {
            expectedFiles.set(fileRel, expectedFiles.get(fileRel) + 1);
          }
          leafCases.push({
            name: ev.data.name,
            file: fileRel,
            tier: 'unit',
            status: ev.type === 'test:pass' ? 'pass' : 'fail',
            durationMs: ms,
            error: ev.type === 'test:fail' ? (ev.data.details?.error?.message || 'failed') : null,
          });
        } else if (ev.type === 'test:stderr' && ev.data?.message) {
          process.stderr.write(ev.data.message);
        }
      }
      for (const [fRel, count] of expectedFiles.entries()) {
        if (count === 0) suiteFailures.push({ name: fRel, file: fRel, error: 'executed 0 real non-skipped leaf tests' });
      }
    }

    if (runOsBoundary) {
      // OS-boundary tier: runs real Windows qualification suites directly inside --temp-root
      // (avoiding extra nested directories that push schtasks /TR over Windows' 261-char limit).
      // Omit subprocess hard-kill timeout so child finally blocks always unregister Scheduled Tasks;
      // post-exit osBoundaryTestMaxMs budget and CI job timeout-minutes enforce bounds.
      if (!runUnit) {
        leafCases.push(runSubprocessCheck('public hygiene lint', 'tools/hygiene-lint.mjs', [HYGIENE_SCRIPT], savedEnv, 15000, 'unit'));
      }
      const qualDir = opts.tempRoot ? resolve(opts.tempRoot) : sandboxRoot;
      mkdirSync(qualDir, { recursive: true });
      for (const f of OS_BOUNDARY_FILES) {
        const rel = relative(REPO_ROOT, f).replaceAll('\\', '/');
        leafCases.push(runSubprocessCheck(rel, rel, [f, qualDir], savedEnv, null, 'os-boundary'));
      }
    }

    const startup = (runUnit && !opts.skipStartup) ? measureCliStartup(sandboxEnv, sandboxRoot, 3) : null;
    const totalMs = Number((performance.now() - startedAt).toFixed(2));
    const startupLimit = budgets.cliStartupMaxMs?.[process.platform] ?? 400;
    const osBoundaryMax = budgets.osBoundaryTestMaxMs ?? 90000;

    const violations = [];
    if (leafCases.length === 0) violations.push('No test cases were discovered/executed.');
    for (const sf of suiteFailures) violations.push(`Suite error in ${sf.file} (${sf.name}): ${sf.error}`);
    for (const tc of leafCases) {
      if (tc.status !== 'pass') violations.push(`Test failed: [${tc.file}] ${tc.name} (${tc.error})`);
      const limit = tc.tier === 'os-boundary' ? osBoundaryMax : budgets.unitTestMaxMs;
      if (tc.durationMs > limit) {
        violations.push(`Per-test budget exceeded (${tc.tier}): [${tc.file}] ${tc.name} took ${tc.durationMs} ms > ${limit} ms`);
      }
    }
    if (totalMs > budgets.suiteMaxMs) {
      violations.push(`Suite budget exceeded: total ${totalMs} ms > ${budgets.suiteMaxMs} ms`);
    }
    if (startup && startup.bestMs > startupLimit) {
      violations.push(`CLI startup budget exceeded (${process.platform}): best ${startup.bestMs} ms > ${startupLimit} ms (samples: ${startup.samples.join(', ')})`);
    }

    console.log(`\n=== aperture-switchframe test timings (${opts.tier}, ${process.platform}${opts.inContainer ? ', container' : ''}) ===`);
    for (const tc of leafCases) {
      const icon = tc.status === 'pass' ? 'PASS' : 'FAIL';
      console.log(`  [${icon}] ${String(tc.durationMs.toFixed(1)).padStart(7)} ms  ${tc.file} :: ${tc.name}`);
    }
    console.log(`Total: ${totalMs} ms / ${budgets.suiteMaxMs} ms (${leafCases.length} checks)`);
    if (startup) {
      console.log(`CLI warm startup (best of ${startup.samples.length}): ${startup.bestMs} ms / ${startupLimit} ms (samples: ${startup.samples.join(', ')} ms)`);
    }

    const report = {
      schemaVersion: 1,
      suite: 'aperture-switchframe',
      tier: opts.tier,
      platform: process.platform,
      inContainer: opts.inContainer,
      passed: violations.length === 0,
      totalMs,
      suiteMaxMs: budgets.suiteMaxMs,
      unitTestMaxMs: budgets.unitTestMaxMs,
      startup: startup ? { ...startup, limitMs: startupLimit } : null,
      tests: leafCases,
      violations,
    };

    if (opts.report) {
      mkdirSync(dirname(resolve(opts.report)), { recursive: true });
      writeFileSync(resolve(opts.report), `${JSON.stringify(report, null, 2)}\n`);
    }

    if (opts.ci && savedEnv.GITHUB_STEP_SUMMARY && existsSync(dirname(savedEnv.GITHUB_STEP_SUMMARY))) {
      const lines = [
        `### aperture-switchframe timings (\`${process.platform}\`, \`${opts.tier}\`)`,
        '',
        '| Status | Tier | Duration (ms) | File | Test |',
        '|---|---|---:|---|---|',
        ...leafCases.map(tc => `| ${tc.status === 'pass' ? 'PASS' : 'FAIL'} | \`${tc.tier}\` | ${tc.durationMs.toFixed(1)} | \`${tc.file}\` | ${tc.name} |`),
        '',
        `**Total:** ${totalMs} ms (budget: ${budgets.suiteMaxMs} ms)` +
          (startup ? ` · **CLI startup:** ${startup.bestMs} ms (budget: ${startupLimit} ms)` : ''),
        '',
      ];
      appendFileSync(savedEnv.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
    }

    if (violations.length > 0) {
      console.error('\nBudget / test failures:');
      for (const v of violations) console.error(`  - ${v}`);
      process.exitCode = 1;
    }
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
