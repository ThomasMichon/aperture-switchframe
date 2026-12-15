import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Stable, version-blind outer dispatcher placed once in <root>\bin\dispatch.mjs.
// Resolves <root>\current-manager.json, verifies the immutable manager slot's manifest,
// and forwards execution to <slot>\cli.mjs without ever knowing future versions in advance.
function readRegular(path) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > 256 * 1024) throw new Error(`Invalid file: ${path}`);
  return readFileSync(path);
}

const binDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(binDir, '..');
const pointerPath = join(root, 'current-manager.json');
if (!existsSync(pointerPath)) {
  console.error(`No manager selected in ${root}`);
  process.exit(1);
}

try {
  const pointer = JSON.parse(readRegular(pointerPath).toString('utf8'));
  if (!pointer || typeof pointer.version !== 'string' || !/^[a-z0-9._-]+$/iu.test(pointer.version)) {
    throw new Error('Invalid current-manager.json');
  }
  const slotDir = join(root, 'versions', pointer.version);
  const manifest = JSON.parse(readRegular(join(slotDir, 'manifest.json')).toString('utf8'));
  if (!manifest || manifest.format !== 1 || manifest.version !== pointer.version || !manifest.files) {
    throw new Error(`Invalid manifest in manager slot ${pointer.version}`);
  }
  for (const [name, expected] of Object.entries(manifest.files)) {
    if (!/^[a-z0-9._-]+\.mjs$/u.test(name)) throw new Error(`Unexpected manifest member: ${name}`);
    const actual = createHash('sha256').update(readRegular(join(slotDir, name))).digest('hex');
    if (actual !== expected) throw new Error(`Manager slot tampered: ${name}`);
  }
  const cli = await import(pathToFileURL(join(slotDir, 'cli.mjs')).href);
  await cli.main(process.argv.slice(2), { root, managerVersion: pointer.version, managerSlot: slotDir });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
