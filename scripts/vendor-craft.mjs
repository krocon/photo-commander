#!/usr/bin/env node
// Copies the decoders of storytold/craft-libs into src-tauri/vendor/craft (docs/architecture.md A40/A41).
//
//   node scripts/vendor-craft.mjs                   the pinned commit again
//   node scripts/vendor-craft.mjs <commit>          another commit (then change PIN below)
//   node scripts/vendor-craft.mjs <commit> --from <clone>   from a local clone, without network
//
// Never edit the copy by hand: put a change into src-tauri/vendor/patches/*.patch (`git diff` format, paths
// relative to src-tauri/vendor/craft); this script applies them after copying.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PIN = 'a69b65ca77a0aa437159b80dd63e21fbedf9aee0';
const REPO = 'https://github.com/storytold/craft-libs.git';
/** What the app uses, then what those crates need. */
export const CRATES = [
  'image-codecs', 'heif', 'raw', 'metadata', 'psd', 'jxl',
  'tiff', 'xml', 'crw', 'jpeg', 'png', 'dds', 'color', 'color-transform', 'cms',
];
/** Patched copies craft-libs keeps of jxl-oxide; the root Cargo.toml redirects to them. */
export const JXL = ['jxl-color', 'jxl-frame', 'jxl-oxide', 'jxl-render'];
/** Files a crate includes at compile time besides src/. */
const EXTRA = { cms: ['data', 'profiles'] };
/** Optional dependencies we do not copy (AVIF decoding: another 121 000 lines). */
const DROPPED = /^[^#]*craft-video/;

const isDevTable = (line) => line.includes('dev-dependencies') || /^\[\[(example|test|bench)/.test(line);

/** A crate's manifest without test-only tables and without the crates that are not copied. */
export function trimManifest(toml) {
  let skip = false;
  const out = [];
  for (const line of toml.split('\n')) {
    if (line.startsWith('[')) skip = isDevTable(line);
    if (!skip && !DROPPED.test(line)) out.push(line);
  }
  return out.join('\n').trimEnd() + '\n';
}

/** The lines of one table of a manifest. */
export function table(toml, name) {
  const out = [];
  let on = false;
  for (const line of toml.split('\n')) {
    if (line.startsWith('[')) on = line.trim() === `[${name}]`;
    else if (on) out.push(line);
  }
  return out;
}

/** Features that go with the crates that are not copied. The code still asks for them. */
export function droppedFeatures(toml) {
  return table(toml, 'features')
    .filter((l) => DROPPED.test(l))
    .map((l) => /^([\w-]+)\s*=/.exec(l)?.[1])
    .filter(Boolean);
}

/**
 * The workspace manifest the copied crates inherit from: only the dependencies they name, and the
 * `dropped` features made known to the compiler, or it warns about each place that asks for one.
 */
export function workspaceManifest(root, manifests, dropped = []) {
  const used = new Set();
  for (const m of manifests)
    for (const line of m.split('\n')) {
      const hit = /^([\w-]+)\s*=\s*\{[^}]*workspace\s*=\s*true/.exec(line) ?? /^([\w-]+)\.workspace/.exec(line);
      if (hit) used.add(hit[1]);
    }
  const deps = table(root, 'workspace.dependencies').filter((l) => used.has(/^([\w-]+)\s*=/.exec(l)?.[1] ?? ''));
  const values = dropped.map((f) => `"${f}"`).join(', ');
  const known = values ? [`unexpected_cfgs = { level = "warn", check-cfg = ['cfg(feature, values(${values}))'] }`] : [];
  return [
    '# Written by scripts/vendor-craft.mjs', '[workspace]', 'resolver = "3"', 'members = ["crates/*"]',
    'exclude = ["vendor/*"]', '', '[workspace.package]',
    ...table(root, 'workspace.package').filter(Boolean), '', '[workspace.dependencies]', ...deps, '',
    '[workspace.lints.rust]', 'unsafe_code = "forbid"', ...known, '', '[workspace.lints.clippy]', '',
  ].join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const from = args.includes('--from') ? args[args.indexOf('--from') + 1] : null;
  const commit = args[0] && !args[0].startsWith('--') ? args[0] : PIN;
  const vendor = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'vendor');
  const target = join(vendor, 'craft');
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const tmp = from ? null : mkdtempSync(join(tmpdir(), 'craft-libs-'));
  const src = from ?? tmp;
  if (tmp) {
    git(tmp, 'init', '-q');
    git(tmp, 'fetch', '-q', '--depth', '1', REPO, commit);
    git(tmp, 'checkout', '-q', 'FETCH_HEAD');
  }
  const head = git(src, 'rev-parse', 'HEAD');
  if (head !== commit) throw new Error(`the source is at ${head}, not at ${commit}`);

  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, 'crates'), { recursive: true });
  const manifests = [];
  const dropped = [];
  for (const c of CRATES) {
    const to = join(target, 'crates', c);
    mkdirSync(to);
    for (const d of ['src', ...(EXTRA[c] ?? [])]) cpSync(join(src, 'crates', c, d), join(to, d), { recursive: true });
    for (const f of ['README.md', 'NOTICE']) if (existsSync(join(src, 'crates', c, f))) cpSync(join(src, 'crates', c, f), join(to, f));
    const original = readFileSync(join(src, 'crates', c, 'Cargo.toml'), 'utf8');
    dropped.push(...droppedFeatures(original));
    const manifest = trimManifest(original);
    writeFileSync(join(to, 'Cargo.toml'), manifest);
    manifests.push(manifest);
  }
  for (const c of JXL) cpSync(join(src, 'vendor', c), join(target, 'vendor', c), { recursive: true });
  for (const f of ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE', 'ATTRIBUTION.md']) cpSync(join(src, f), join(target, f));
  writeFileSync(join(target, 'Cargo.toml'), workspaceManifest(readFileSync(join(src, 'Cargo.toml'), 'utf8'), manifests, dropped));

  const patches = join(vendor, 'patches');
  const applied = existsSync(patches) ? readdirSync(patches).filter((f) => f.endsWith('.patch')).sort() : [];
  for (const p of applied) execFileSync('git', ['apply', '--directory=src-tauri/vendor/craft', join(patches, p)], { cwd: join(vendor, '..', '..'), stdio: 'inherit' });
  writeFileSync(join(target, 'SOURCE.md'), `# Copied from storytold/craft-libs

Repository: <https://github.com/storytold/craft-libs> (MIT OR Apache-2.0)
Commit: \`${commit}\`

Written by \`scripts/vendor-craft.mjs\` – do not edit by hand. Changes against the original: test-only
dependencies and the optional \`craft-video\` (AVIF) are left out of the manifests; the workspace manifest holds
only what these crates name. Patches: ${applied.length ? applied.join(', ') : 'none'}.
`);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  console.log(`vendored ${CRATES.length} crates of ${commit}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
