import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildMinimalEnv, normalizeLocalPath, replaceFile } from './store.mjs';

// Cross-platform OS Supervisor registration (macOS launchd, Linux systemd --user)
// and optional user file-sync root resolution (OneDrive / equivalent sync folder).
// Zero-sudo silent updates; minimal clean environment with no caller secret leakage.

function sanitizeIdentifier(name, fallback = 'default') {
  const clean = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  return clean || fallback;
}

function xmlEscape(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function systemdQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:@=-]+$/u.test(s)) return s;
  return `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

// --- User File-Sync Root Resolution (OneDrive / configured sync folder) ---

export function resolveSyncRoot({
  configuredSyncRoot = null,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  subPath = join('Apps', 'Aperture'),
} = {}) {
  if (configuredSyncRoot === false) {
    return { found: false, path: null, source: 'disabled' };
  }
  if (typeof configuredSyncRoot === 'string' && configuredSyncRoot.trim()) {
    const p = normalizeLocalPath(configuredSyncRoot.trim());
    return { found: existsSync(p), path: p, source: 'config' };
  }

  if (platform === 'win32') {
    for (const key of ['OneDriveCommercial', 'OneDrive', 'OneDriveConsumer']) {
      const val = env?.[key];
      if (typeof val === 'string' && val.trim() && existsSync(val.trim())) {
        const candidate = join(normalizeLocalPath(val.trim()), subPath);
        return { found: existsSync(candidate), path: candidate, source: `env:${key}` };
      }
    }
    try {
      const entries = readdirSync(homeDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && /^OneDrive/iu.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (entries.length > 0) {
        const candidate = join(homeDir, entries[0].name, subPath);
        return { found: existsSync(candidate), path: candidate, source: 'homedir:onedrive' };
      }
    } catch { /* No OneDrive directory in homedir. */ }
    return { found: false, path: null, source: null };
  }

  if (platform === 'darwin') {
    const cloudStorage = join(homeDir, 'Library', 'CloudStorage');
    try {
      if (existsSync(cloudStorage)) {
        const entries = readdirSync(cloudStorage, { withFileTypes: true })
          .filter(e => e.isDirectory() && /^OneDrive/iu.test(e.name))
          .sort((a, b) => a.name.localeCompare(b.name));
        if (entries.length > 0) {
          const candidate = join(cloudStorage, entries[0].name, subPath);
          return { found: existsSync(candidate), path: candidate, source: 'darwin:cloudstorage' };
        }
      }
    } catch { /* Ignore unreadable CloudStorage. */ }
  }

  const generic = join(homeDir, 'OneDrive', subPath);
  if (existsSync(join(homeDir, 'OneDrive'))) {
    return { found: existsSync(generic), path: generic, source: 'homedir:onedrive' };
  }
  return { found: false, path: null, source: null };
}

// --- macOS launchd (per-user ~/Library/LaunchAgents, zero sudo) ---

export function launchdLabel(taskName) {
  return `io.aperture.switchframe.${sanitizeIdentifier(taskName, 'supervisor')}`;
}

export function launchdPlistPath(taskName, homeDir = homedir()) {
  return join(homeDir, 'Library', 'LaunchAgents', `${launchdLabel(taskName)}.plist`);
}

export function renderLaunchdPlist({
  root,
  taskName,
  nodeExe = process.execPath,
  taskMode = 'supervisor',
  cadenceMinutes = 240,
  homeDir = homedir(),
}) {
  const label = launchdLabel(taskName);
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const subcmd = taskMode === 'supervisor' ? 'supervisor' : 'reconcile';
  const runtimeDir = join(root, 'runtime');
  const minPath = `${dirname(nodeExe)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const intervalSec = Math.max(3600, Number(cadenceMinutes || 240) * 60);

  const scheduleBlock = taskMode === 'supervisor'
    ? [
        '  <key>KeepAlive</key>',
        '  <dict>',
        '    <key>SuccessfulExit</key>',
        '    <false/>',
        '  </dict>',
        '  <key>ThrottleInterval</key>',
        '  <integer>30</integer>',
      ]
    : [
        '  <key>StartInterval</key>',
        `  <integer>${intervalSec}</integer>`,
      ];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/usr/bin/env</string>',
    '    <string>-i</string>',
    `    <string>HOME=${xmlEscape(homeDir)}</string>`,
    `    <string>PATH=${xmlEscape(minPath)}</string>`,
    '    <string>LANG=en_US.UTF-8</string>',
    `    <string>${xmlEscape(nodeExe)}</string>`,
    `    <string>${xmlEscape(dispatch)}</string>`,
    `    <string>${xmlEscape(subcmd)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(root)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    ...scheduleBlock,
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>LowPriorityIO</key>',
    '  <true/>',
    '  <key>Nice</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    '  <string>/dev/null</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>/dev/null</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function launchdDomain(uid = typeof process.getuid === 'function' ? process.getuid() : 501) {
  return `gui/${uid}`;
}

export function registerLaunchdAgent(root, taskName, cadenceMinutes, nodeExe, {
  taskMode = 'supervisor',
  homeDir = homedir(),
  runner = null,
} = {}) {
  const label = launchdLabel(taskName);
  const plistPath = launchdPlistPath(taskName, homeDir);
  mkdirSync(dirname(plistPath), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'runtime'), { recursive: true, mode: 0o700 });
  const xml = renderLaunchdPlist({ root, taskName, nodeExe, taskMode, cadenceMinutes, homeDir });
  replaceFile(plistPath, Buffer.from(xml, 'utf8'));

  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 15_000,
  }));
  const domain = launchdDomain();
  // Best-effort bootout of any prior registration before bootstrapping updated plist.
  exec('launchctl', ['bootout', `${domain}/${label}`]);
  const r = exec('launchctl', ['bootstrap', domain, plistPath]);
  if (r.error || r.status !== 0) {
    return {
      registered: false,
      backend: 'launchd',
      label,
      plistPath,
      wrotePlist: true,
      error: (r.stderr || r.stdout || r.error?.message || 'launchctl bootstrap failed').trim(),
    };
  }
  return { registered: true, backend: 'launchd', label, plistPath, taskMode, cadenceMinutes };
}

export function unregisterLaunchdAgent(taskName, { homeDir = homedir(), runner = null } = {}) {
  const label = launchdLabel(taskName);
  const plistPath = launchdPlistPath(taskName, homeDir);
  const existed = existsSync(plistPath);
  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));
  exec('launchctl', ['bootout', `${launchdDomain()}/${label}`]);
  if (existed) rmSync(plistPath, { force: true });
  return { removed: existed, backend: 'launchd', label, plistPath };
}

export function queryLaunchdAgent(taskName, { homeDir = homedir(), runner = null } = {}) {
  const label = launchdLabel(taskName);
  const plistPath = launchdPlistPath(taskName, homeDir);
  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));
  const r = exec('launchctl', ['print', `${launchdDomain()}/${label}`]);
  const loaded = !r.error && r.status === 0;
  const stateMatch = /\bstate\s*=\s*([^\n]+)/u.exec(r.stdout || '');
  return {
    checked: true,
    backend: 'launchd',
    name: label,
    plistPath,
    registered: loaded || existsSync(plistPath),
    loaded,
    state: stateMatch ? stateMatch[1].trim() : (existsSync(plistPath) ? 'installed-unloaded' : null),
  };
}

export function triggerLaunchdAgent(taskName, { runner = null } = {}) {
  const label = launchdLabel(taskName);
  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));
  const r = exec('launchctl', ['kickstart', '-k', `${launchdDomain()}/${label}`]);
  return { ok: !r.error && r.status === 0, backend: 'launchd', label };
}

// --- Linux systemd --user (per-user ~/.config/systemd/user, zero sudo) ---

export function systemdUnitBase(taskName) {
  const clean = sanitizeIdentifier(taskName, 'supervisor');
  if (clean === 'aperture-switchframe' || clean.startsWith('aperture-switchframe-')) {
    return clean;
  }
  return `aperture-switchframe-${clean}`;
}

function legacyDoubledSystemdUnitBase(taskName) {
  const clean = sanitizeIdentifier(taskName, 'supervisor');
  if (clean === 'aperture-switchframe' || clean.startsWith('aperture-switchframe-')) {
    return `aperture-switchframe-${clean}`;
  }
  return null;
}

function resolveExistingSystemdUnitBase(taskName, unitDir, exts = ['.service']) {
  const list = Array.isArray(exts) ? exts : [exts];
  const primary = systemdUnitBase(taskName);
  if (list.some(ext => existsSync(join(unitDir, `${primary}${ext}`)))) return primary;
  const legacy = legacyDoubledSystemdUnitBase(taskName);
  if (legacy && list.some(ext => existsSync(join(unitDir, `${legacy}${ext}`)))) return legacy;
  return primary;
}

export function systemdUserDir(homeDir = homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME) {
  const cfgBase = (typeof xdgConfigHome === 'string' && xdgConfigHome.trim())
    ? resolve(xdgConfigHome.trim())
    : join(homeDir, '.config');
  return join(cfgBase, 'systemd', 'user');
}

export function renderSystemdUserService({
  root,
  taskName,
  nodeExe = process.execPath,
  taskMode = 'supervisor',
  homeDir = homedir(),
}) {
  const dispatch = join(root, 'bin', 'dispatch.mjs');
  const subcmd = taskMode === 'supervisor' ? 'supervisor' : 'reconcile';
  const minPath = `${dirname(nodeExe)}:/usr/local/bin:/usr/bin:/bin`;
  const execParts = [
    systemdQuote('/usr/bin/env'),
    '-i',
    systemdQuote(`HOME=${homeDir}`),
    systemdQuote(`PATH=${minPath}`),
    'XDG_RUNTIME_DIR=%t',
    'LANG=C.UTF-8',
    systemdQuote(nodeExe),
    systemdQuote(dispatch),
    systemdQuote(subcmd),
  ].join(' ');
  const lines = [
    '[Unit]',
    `Description=Aperture Switchframe ${taskMode === 'supervisor' ? 'Supervisor' : 'Reconciler'} (${taskName})`,
    'After=network-online.target',
    '',
    '[Service]',
    `Type=${taskMode === 'supervisor' ? 'simple' : 'oneshot'}`,
    `WorkingDirectory=${systemdQuote(root)}`,
    `ExecStart=${execParts}`,
    // KillMode=process ensures Supervisor restarts/upgrades never kill detached suite peers awaiting adoption.
    ...(taskMode === 'supervisor' ? ['KillMode=process', 'Restart=on-failure', 'RestartSec=5'] : []),
    'Nice=10',
    '',
  ];
  if (taskMode === 'supervisor') {
    lines.push('[Install]', 'WantedBy=default.target', '');
  }
  return lines.join('\n');
}

export function renderSystemdUserTimer({ taskName, cadenceMinutes = 240 }) {
  const base = systemdUnitBase(taskName);
  const mins = Math.max(60, Number(cadenceMinutes || 240));
  return [
    '[Unit]',
    `Description=Aperture Switchframe Reconcile Timer (${taskName})`,
    '',
    '[Timer]',
    'OnBootSec=2min',
    `OnUnitActiveSec=${mins}min`,
    'Persistent=true',
    `Unit=${base}.service`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export function registerSystemdUserService(root, taskName, cadenceMinutes, nodeExe, {
  taskMode = 'supervisor',
  homeDir = homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  runner = null,
} = {}) {
  const unitDir = systemdUserDir(homeDir, xdgConfigHome);
  const base = systemdUnitBase(taskName);
  const serviceName = `${base}.service`;
  const timerName = `${base}.timer`;
  const servicePath = join(unitDir, serviceName);
  const timerPath = join(unitDir, timerName);

  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  replaceFile(servicePath, Buffer.from(renderSystemdUserService({ root, taskName, nodeExe, taskMode, homeDir }), 'utf8'));
  if (taskMode !== 'supervisor') {
    replaceFile(timerPath, Buffer.from(renderSystemdUserTimer({ taskName, cadenceMinutes }), 'utf8'));
  } else if (existsSync(timerPath)) {
    rmSync(timerPath, { force: true });
  }

  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 15_000,
  }));

  const reload = exec('systemctl', ['--user', 'daemon-reload']);
  if (reload.error || reload.status !== 0) {
    return {
      registered: false,
      backend: 'systemd-user',
      unit: taskMode === 'supervisor' ? serviceName : timerName,
      servicePath,
      ...(taskMode !== 'supervisor' ? { timerPath } : {}),
      wroteUnit: true,
      systemdAvailable: false,
      hint: 'systemd --user bus unavailable (e.g., container or non-systemd session); start Supervisor directly via `switchframe start-supervisor`.',
      error: (reload.stderr || reload.stdout || reload.error?.message || '').trim(),
    };
  }
  // Stop and disable any obsolete mode unit before enabling the replacement mode!
  const obsoleteUnit = taskMode === 'supervisor' ? timerName : serviceName;
  exec('systemctl', ['--user', 'disable', '--now', obsoleteUnit]);

  const targetUnit = taskMode === 'supervisor' ? serviceName : timerName;
  const en = exec('systemctl', ['--user', 'enable', '--now', targetUnit]);
  if (en.error || en.status !== 0) {
    return {
      registered: false,
      backend: 'systemd-user',
      unit: targetUnit,
      servicePath,
      wroteUnit: true,
      systemdAvailable: true,
      error: (en.stderr || en.stdout || en.error?.message || 'systemctl enable failed').trim(),
    };
  }
  // Remove any obsolete legacy double-prefixed unit only AFTER replacement activation succeeds!
  const legacyBase = legacyDoubledSystemdUnitBase(taskName);
  if (legacyBase && legacyBase !== base) {
    const legacySvc = `${legacyBase}.service`;
    const legacyTmr = `${legacyBase}.timer`;
    const legacySvcPath = join(unitDir, legacySvc);
    const legacyTmrPath = join(unitDir, legacyTmr);
    if (existsSync(legacySvcPath) || existsSync(legacyTmrPath)) {
      exec('systemctl', ['--user', 'disable', '--now', legacyTmr]);
      exec('systemctl', ['--user', 'disable', '--now', legacySvc]);
      if (existsSync(legacyTmrPath)) rmSync(legacyTmrPath, { force: true });
      if (existsSync(legacySvcPath)) rmSync(legacySvcPath, { force: true });
      exec('systemctl', ['--user', 'daemon-reload']);
    }
  }
  return {
    registered: true,
    backend: 'systemd-user',
    unit: targetUnit,
    servicePath,
    ...(taskMode !== 'supervisor' ? { timerPath } : {}),
    taskMode,
    cadenceMinutes,
  };
}

export function unregisterSystemdUserService(taskName, {
  homeDir = homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  runner = null,
} = {}) {
  const unitDir = systemdUserDir(homeDir, xdgConfigHome);
  const primaryBase = systemdUnitBase(taskName);
  const legacyBase = legacyDoubledSystemdUnitBase(taskName);
  const bases = legacyBase && legacyBase !== primaryBase ? [primaryBase, legacyBase] : [primaryBase];
  const serviceName = `${resolveExistingSystemdUnitBase(taskName, unitDir, ['.service', '.timer'])}.service`;
  const servicePath = join(unitDir, serviceName);

  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));

  let removed = false;
  for (const b of bases) {
    const svc = `${b}.service`;
    const tmr = `${b}.timer`;
    const svcPath = join(unitDir, svc);
    const tmrPath = join(unitDir, tmr);
    const existed = existsSync(svcPath) || existsSync(tmrPath);
    if (!existed && b !== primaryBase) continue;
    exec('systemctl', ['--user', 'disable', '--now', tmr]);
    exec('systemctl', ['--user', 'disable', '--now', svc]);
    if (existsSync(tmrPath)) rmSync(tmrPath, { force: true });
    if (existsSync(svcPath)) rmSync(svcPath, { force: true });
    if (existed) removed = true;
  }
  if (removed) exec('systemctl', ['--user', 'daemon-reload']);
  return { removed, backend: 'systemd-user', unit: serviceName, servicePath };
}

const VALID_KILL_MODES = new Set(['control-group', 'process', 'mixed', 'none']);

function inspectServiceSectionKillMode(raw) {
  const lines = String(raw || '').split(/\r?\n/u);
  let hasService = false;
  let inService = false;
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[[^\]]+\]$/u.test(trimmed)) {
      inService = trimmed === '[Service]';
      if (inService) hasService = true;
      continue;
    }
    if (!inService) continue;
    const m = /^KillMode\s*=\s*(\S+)\s*$/u.exec(trimmed);
    if (m) matches.push({ lineIndex: i, value: m[1] });
  }
  if (!hasService) return { hasService: false, matches, effective: null };
  const last = matches.length > 0 ? matches[matches.length - 1].value : null;
  const effective = last && VALID_KILL_MODES.has(last) ? last : (last ? last : 'control-group');
  return { hasService: true, matches, effective };
}

function readKillModeFromUnitFile(unitPath) {
  if (!existsSync(unitPath)) return null;
  try {
    const info = inspectServiceSectionKillMode(readFileSync(unitPath, 'utf8'));
    return info.hasService ? info.effective : null;
  } catch {
    return null;
  }
}

export function ensureSystemdUserKillMode(taskName, {
  homeDir = homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  runner = null,
} = {}) {
  const unitDir = systemdUserDir(homeDir, xdgConfigHome);
  const serviceName = `${resolveExistingSystemdUnitBase(taskName, unitDir, '.service')}.service`;
  const servicePath = join(unitDir, serviceName);
  if (!existsSync(servicePath)) {
    return { ok: true, changed: false, reason: 'unit-missing', unit: serviceName, servicePath };
  }
  const st = lstatSync(servicePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, changed: false, reason: 'non-regular-unit', unit: serviceName, servicePath };
  }
  const raw = readFileSync(servicePath, 'utf8');
  const parsed = inspectServiceSectionKillMode(raw);
  if (!parsed.hasService) {
    return { ok: false, changed: false, reason: 'missing-service-section', unit: serviceName, servicePath };
  }

  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 15_000,
  }));

  const needsFileRewrite = parsed.effective !== 'process'
    || parsed.matches.length !== 1
    || raw.split(/\r?\n/u)[parsed.matches[0].lineIndex] !== 'KillMode=process';

  let changed = false;
  if (needsFileRewrite) {
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/u);
    const out = [];
    let inService = false;
    let wroteKillMode = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^\[[^\]]+\]$/u.test(trimmed)) {
        inService = trimmed === '[Service]';
        out.push(line);
        if (inService && parsed.matches.length === 0 && !wroteKillMode) {
          out.push('KillMode=process');
          wroteKillMode = true;
        }
        continue;
      }
      if (inService && /^KillMode\s*=/u.test(trimmed)) {
        if (!wroteKillMode) {
          out.push('KillMode=process');
          wroteKillMode = true;
        }
        continue;
      }
      out.push(line);
    }
    const updated = out.join(eol);
    if (updated !== raw) {
      replaceFile(servicePath, Buffer.from(updated, 'utf8'));
      changed = true;
    }
  }

  let needsReload = changed;
  if (!needsReload) {
    const km = exec('systemctl', ['--user', 'show', '-p', 'KillMode', '--value', serviceName]);
    const liveKm = !km.error && km.status === 0 ? (km.stdout || '').trim() : '';
    if (VALID_KILL_MODES.has(liveKm) && liveKm !== 'process') {
      needsReload = true;
    }
  }

  if (!needsReload) {
    return { ok: true, changed: false, reloaded: false, killMode: 'process', unit: serviceName, servicePath };
  }

  const reload = exec('systemctl', ['--user', 'daemon-reload']);
  const reloaded = !reload.error && reload.status === 0;
  return {
    ok: reloaded,
    changed,
    reloaded,
    killMode: 'process',
    unit: serviceName,
    servicePath,
    ...(reloaded ? {} : { error: (reload.stderr || reload.stdout || reload.error?.message || 'daemon-reload failed').trim() }),
  };
}

export function querySystemdUserService(taskName, {
  taskMode = 'supervisor',
  homeDir = homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  runner = null,
} = {}) {
  const unitDir = systemdUserDir(homeDir, xdgConfigHome);
  const ext = taskMode === 'supervisor' ? '.service' : '.timer';
  const base = resolveExistingSystemdUnitBase(taskName, unitDir, ext);
  const unit = `${base}${ext}`;
  const unitPath = join(unitDir, unit);
  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));
  const r = exec('systemctl', ['--user', 'is-active', unit]);
  const state = (r.stdout || '').trim() || null;
  const active = !r.error && r.status === 0 && state === 'active';
  let killMode = null;
  if (taskMode === 'supervisor' && (active || existsSync(unitPath))) {
    const km = exec('systemctl', ['--user', 'show', '-p', 'KillMode', '--value', unit]);
    const liveKm = !km.error && km.status === 0 ? (km.stdout || '').trim() : '';
    killMode = VALID_KILL_MODES.has(liveKm) ? liveKm : readKillModeFromUnitFile(unitPath);
  }
  return {
    checked: true,
    backend: 'systemd-user',
    name: unit,
    unitPath,
    registered: active || existsSync(unitPath),
    active,
    state: state || (existsSync(unitPath) ? 'unit-present' : null),
    ...(killMode !== null ? { killMode } : {}),
  };
}

export function triggerSystemdUserService(taskName, {
  homeDir = homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  runner = null,
  noBlock = true,
} = {}) {
  const unitDir = systemdUserDir(homeDir, xdgConfigHome);
  const unit = `${resolveExistingSystemdUnitBase(taskName, unitDir, '.service')}.service`;
  const exec = runner || ((cmd, args) => spawnSync(cmd, args, {
    env: buildMinimalEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  }));
  const args = noBlock ? ['--user', 'restart', '--no-block', unit] : ['--user', 'restart', unit];
  const r = exec('systemctl', args);
  return { ok: !r.error && r.status === 0, backend: 'systemd-user', unit };
}
