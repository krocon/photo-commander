#!/usr/bin/env node
// THIRD-PARTY-NOTICES.txt: the licence texts of everything that ships inside the app (taken over
// from comic-commander-tauri). No extra tools: Rust via `cargo metadata` (normal dependencies
// reachable from our two crates, every target platform – an upper bound), npm via
// `pnpm licenses list --prod`. The decoders copied from craft-libs (docs/architecture.md A40) are
// path dependencies, so cargo lists them too; their licence texts lie at the root of the copy.
// Identical licence texts are printed once, with every component that uses them.
//
//   pnpm notices                          writes THIRD-PARTY-NOTICES.txt
//   pnpm notices:check                    fails if the file is out of date
//   node scripts/notices.mjs --no-npm     without node_modules: the Rust side only (incomplete)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'THIRD-PARTY-NOTICES.txt');

/** File names that hold a licence or a notice the licence asks to keep (NOTICE of Apache-2.0). */
const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense|copyright)([-._].*)?$/i;

/** The licence texts of craft-libs: once for all its crates, at the root of the copy. */
const CRAFT_FILES = ['LICENSE-APACHE', 'LICENSE-MIT', 'NOTICE'];

/** Bundled local ONNX models embedded into `pc_lib` behind feature `face-detect` (`A68`). */
const MODELS_DIR = join(ROOT, 'src-tauri/src/image/detect/models');
const BUNDLED_MODELS = [
  {
    name: 'yunet-face-detection',
    label: 'YuNet Face Detector (face_detection_yunet_2023mar.onnx, MIT, ONNX model)',
    license: 'MIT',
    licenceFile: 'LICENSE-YUNET',
  },
  {
    name: 'mediapipe-face-mesh',
    label: 'MediaPipe Face Mesh 468pt (face_mesh_Nx3x192x192.onnx, Apache-2.0, ONNX model)',
    license: 'Apache-2.0',
    licenceFile: 'LICENSE-FACEMESH',
  },
  {
    name: 'mediapipe-selfie-segmentation',
    label: 'MediaPipe Selfie Segmentation (selfie_segmentation.onnx, Apache-2.0, ONNX model)',
    license: 'Apache-2.0',
    licenceFile: 'LICENSE-SELFIE-SEG',
  },
];

/**
 * Packages reachable from the workspace members over normal (not build/dev) dependencies,
 * for every target platform. `meta` is the output of `cargo metadata`.
 */
export function shippedCrates(meta) {
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
  const own = new Set(meta.workspace_members);
  const seen = new Set();
  const todo = [...own];
  while (todo.length > 0) {
    const id = todo.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (dep.dep_kinds.some((k) => k.kind === null)) todo.push(dep.pkg);
    }
  }
  return [...seen]
    .filter((id) => !own.has(id))
    .map((id) => pkgs.get(id))
    .map((p) => ({
      name: p.name,
      version: p.version,
      license: p.license ?? null,
      authors: p.authors ?? [],
      dir: dirname(p.manifest_path),
    }));
}

/**
 * Where a crate comes from, read off its folder: `craft` = a crate of craft-libs, `patched` = a
 * crate craft-libs keeps with changes of its own (jxl-*), `null` = crates.io.
 */
export function vendored(dir) {
  const path = dir.replaceAll('\\', '/');
  if (/\/vendor\/craft\/crates\/[^/]+$/.test(path)) return 'craft';
  if (/\/vendor\/craft\/vendor\/[^/]+$/.test(path)) return 'patched';
  return null;
}

/** Licence files of a package directory (sorted, so the output is stable), as full paths. */
export function licenceFiles(dir, fs = { readdirSync, statSync }) {
  const own = fs
    .readdirSync(dir)
    .filter((f) => LICENCE_FILE.test(f) && fs.statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => join(dir, f));
  if (vendored(dir) !== 'craft') return own;
  const root = dirname(dirname(dir));
  // not optional: a new copy without them must not pass unnoticed
  return [...own, ...CRAFT_FILES.map((f) => join(root, f))];
}

/** One line per component: name, version, licence, and where it differs from crates.io. */
export function crateLabel({ name, version, license, dir }) {
  const origin = { craft: ', from craft-libs', patched: ', patched by craft-libs' }[vendored(dir)];
  return `${name} ${version} (${license ?? 'no licence declared'}${origin ?? ''})`;
}

/** Normalised text (line ends, trailing blanks) – so equal licences group together. */
export function normalise(text) {
  return (
    text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .join('\n')
      .trim() + '\n'
  );
}

/**
 * `--check`: is the file on disk the generated text? Line ends do not count – git with
 * `core.autocrlf` (default on Windows, also on GitHub's runners) checks the file out with CRLF.
 */
export function upToDate(onDisk, generated) {
  return onDisk.replace(/\r\n/g, '\n') === generated;
}

/**
 * Groups components by identical licence text. `components`: { label, license, texts: string[] }.
 * Components without any text are listed apart (with their licence id).
 */
export function group(components) {
  const byHash = new Map();
  const without = [];
  for (const c of components) {
    if (c.texts.length === 0) {
      without.push(c);
      continue;
    }
    for (const t of c.texts) {
      const text = normalise(t);
      const h = createHash('sha256').update(text).digest('hex');
      const g = byHash.get(h) ?? { text, labels: [] };
      if (!g.labels.includes(c.label)) g.labels.push(c.label);
      byHash.set(h, g);
    }
  }
  const groups = [...byHash.values()];
  for (const g of groups) g.labels.sort((a, b) => a.localeCompare(b));
  groups.sort((a, b) => a.labels[0].localeCompare(b.labels[0]) || a.text.localeCompare(b.text));
  without.sort((a, b) => a.label.localeCompare(b.label));
  return { groups, without };
}

/** Licence ids offered by an SPDX expression ("MIT OR Apache-2.0", "MIT/Apache-2.0"). */
export function alternatives(expr) {
  // "A AND B" needs both texts – no single standard text fits; such crates are listed apart
  if (/\sAND\s/.test(expr ?? '')) return [];
  return (expr ?? '')
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+|\//)
    .map((a) => a.trim())
    .filter((a) => a !== '');
}

/**
 * Standard texts, preferred in this order when a component offers a choice. `max`: a longer text
 * is no plain licence but a NOTICE that quotes one among other things (craft-libs has such).
 */
const STANDARD = [
  { id: 'Apache-2.0', match: /^Apache License\s+Version 2\.0, January 2004/, from: null },
  { id: 'MPL-2.0', match: /^Mozilla Public License Version 2\.0/, from: null },
  {
    id: 'MIT',
    match: /Permission is hereby granted, free of charge/,
    from: 'Permission is hereby granted',
    max: 2000,
  },
  {
    id: 'BSD-3-Clause',
    match: /Neither the name of the copyright holder/,
    from: 'Redistribution and use',
    max: 2000,
  },
];

/**
 * Components without a licence file get the standard text of a licence they offer – the
 * unchanged text another component ships (Apache-2.0, MPL-2.0), or for MIT/BSD-3-Clause the
 * standard body with the crate's authors as copyright holders. Returns the text or null.
 */
export function standardTextFor(component, shipped) {
  for (const std of STANDARD) {
    if (!alternatives(component.license).includes(std.id)) continue;
    const base = shipped
      .map(normalise)
      .find((t) => t.length <= (std.max ?? Infinity) && std.match.test(t.trimStart()));
    if (!base) continue;
    if (std.from === null) return base;
    const holders = component.authors?.length
      ? component.authors.map((a) => a.replace(/\s*<[^>]*>/, '')).join(', ')
      : `the authors of ${component.name}`;
    return `Copyright (c) ${holders}\n\n${base.slice(base.indexOf(std.from))}`;
  }
  return null;
}

/** Fills in the standard texts for components that ship none (see standardTextFor). */
export function fillMissing(components) {
  const shipped = components
    .flatMap((c) => c.texts.map((t) => ({ label: c.label, t })))
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((x) => x.t);
  return components.map((c) => {
    if (c.texts.length > 0) return c;
    const text = standardTextFor(c, shipped);
    return text ? { ...c, texts: [text] } : c;
  });
}

/** The parts that need more than their licence text: said once, at the top. */
export function specialNotes(components) {
  const notes = [];
  if (components.some((c) => /\bIJG\b/.test(c.license ?? ''))) {
    notes.push(
      'This software is based in part on the work of the Independent JPEG Group.',
      '',
    );
  }
  if (components.some((c) => c.name === 'craft-cms')) {
    notes.push(
      'It contains the FOGRA51 and FOGRA52 characterisation data, unmodified. Source: Fogra',
      '(Fogra Forschungsinstitut für Medientechnologien e.V.), www.fogra.org. The names identify the',
      'reference data only and imply no certification, approval or endorsement by Fogra.',
      '',
    );
  }
  if (components.some((c) => c.label.includes('from craft-libs'))) {
    notes.push(
      'Components marked "from craft-libs" are copied from https://github.com/storytold/craft-libs;',
      'those marked "patched by craft-libs" are copies of the crates.io packages with changes listed',
      'in src-tauri/vendor/craft/vendor/*/SOURCE.json. The NOTICE of craft-libs is reproduced in full',
      'and therefore also names parts that Photo Commander does not contain.',
      '',
    );
  }
  if (components.some((c) => c.label.includes('ONNX model)'))) {
    notes.push(
      'Components marked "ONNX model" are bundled in src-tauri/src/image/detect/models/ for local',
      'offline portrait detection (see SOURCE.md in that directory for upstream URLs and SHA-256).',
      '',
    );
  }
  return notes;
}

/** `counts.npm === null`: the npm side is missing (`--no-npm`). */
export function render({ groups, without }, counts, notes = []) {
  const rule = '='.repeat(80);
  const npm =
    counts.npm === null ? 'npm packages: MISSING – run `pnpm notices`.' : `npm packages: ${counts.npm}.`;
  const modelsSuffix = counts.models ? `, ONNX models: ${counts.models}` : '';
  const out = [
    'THIRD-PARTY NOTICES – Photo Commander',
    '',
    'Photo Commander is licensed under the MIT License (see LICENSE). It contains the',
    'following third-party components. Generated by `pnpm notices` (scripts/notices.mjs).',
    `Rust crates: ${counts.crates} (all target platforms, so some are not part of every`,
    `build)${modelsSuffix}, ${npm}`,
    '',
    ...notes,
    'Components whose licence lets you choose (e.g. "MIT OR Apache-2.0") are used under',
    'any one of the offered licences; every licence text the component ships is reproduced.',
    'MPL-2.0 components are unmodified; their source code is available from crates.io.',
    'Crates that ship no licence file are listed with the standard text of their declared',
    'licence (for MIT/BSD-3-Clause with the authors from Cargo.toml as copyright holders).',
    '',
  ];
  for (const g of groups) {
    out.push(rule, ...g.labels, rule, '', g.text);
  }
  if (without.length > 0) {
    out.push(
      rule,
      'Components without a licence file in their package (licence as declared):',
      rule,
      '',
      ...without.map((c) => c.label),
      '',
    );
  }
  return out.join('\n');
}

function cargoComponents() {
  const out = execFileSync(
    'cargo',
    [
      'metadata',
      '--format-version',
      '1',
      '--manifest-path',
      join(ROOT, 'src-tauri/Cargo.toml'),
      '--locked',
    ],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  return shippedCrates(JSON.parse(out)).map((p) => ({
    label: crateLabel(p),
    name: p.name,
    license: p.license,
    authors: p.authors,
    texts: licenceFiles(p.dir).map((f) => readFileSync(f, 'utf8')),
  }));
}

function npmComponents() {
  const out = execFileSync('pnpm', ['licenses', 'list', '--json', '--prod'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  return Object.entries(JSON.parse(out)).flatMap(([license, list]) =>
    list.map((p) => ({
      label: `${p.name} ${p.versions.join(', ')} (${license}, npm)`,
      name: p.name,
      license,
      texts: licenceFiles(p.paths[0]).map((f) => readFileSync(f, 'utf8')),
    })),
  );
}

/** Bundled ONNX model weights & licence files shipped inside `pc_lib` (`A68`). */
export function modelComponents(dir = MODELS_DIR) {
  if (!existsSync(dir)) return [];
  return BUNDLED_MODELS.map((m) => ({
    label: m.label,
    name: m.name,
    license: m.license,
    texts: [readFileSync(join(dir, m.licenceFile), 'utf8')],
  }));
}

function main(args) {
  const crates = cargoComponents();
  const models = modelComponents();
  const npm = args.includes('--no-npm') ? null : npmComponents();
  const all = fillMissing([...crates, ...models, ...(npm ?? [])]);
  const counts = { crates: crates.length, models: models.length, npm: npm?.length ?? null };
  const text = render(group(all), counts, specialNotes(all));
  if (args.includes('--check')) {
    if (!upToDate(existsSync(OUT) ? readFileSync(OUT, 'utf8') : '', text)) {
      console.error(`${basename(OUT)} is out of date – run \`pnpm notices\`.`);
      return 1;
    }
    return 0;
  }
  writeFileSync(OUT, text);
  console.log(
    `${basename(OUT)}: ${crates.length} crates, ${models.length} ONNX models, ${npm?.length ?? 'no'} npm packages`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
