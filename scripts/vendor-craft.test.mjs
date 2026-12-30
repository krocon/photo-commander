import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CRATES, droppedFeatures, JXL, PIN, table, trimManifest, workspaceManifest } from './vendor-craft.mjs';

const COPY = join(dirname(fileURLToPath(import.meta.url)), '../src-tauri/vendor/craft');

const MANIFEST = `[package]
name = "craft-x"

[features]
avif = ["image/avif", "dep:craft-video"]
tiff = ["image/tiff"]

[dependencies]
craft-png = { workspace = true }
craft-video = { workspace = true, optional = true }
rayon.workspace = true

[dev-dependencies]
craft-testkit = { workspace = true }

[target.'cfg(unix)'.dev-dependencies]
libc = "0.2"

[[bench]]
name = "decode"

[lints]
workspace = true

`;

test('trimManifest: no test-only tables, no crate that is not copied', () => {
  assert.equal(
    trimManifest(MANIFEST),
    `[package]
name = "craft-x"

[features]
tiff = ["image/tiff"]

[dependencies]
craft-png = { workspace = true }
rayon.workspace = true

[lints]
workspace = true
`,
  );
  // a comment about it may stay
  assert.match(trimManifest('# AVIF: craft-video\n'), /craft-video/);
});

test('droppedFeatures: the features the copy loses, which its code still asks for', () => {
  assert.deepEqual(droppedFeatures(MANIFEST), ['avif']);
  assert.deepEqual(droppedFeatures(trimManifest(MANIFEST)), []);
});

test('workspaceManifest: the compiler knows the features the copy lost', () => {
  const out = (dropped) => table(workspaceManifest('', [], dropped), 'workspace.lints.rust').filter(Boolean);
  assert.deepEqual(out([]), ['unsafe_code = "forbid"']);
  assert.deepEqual(out(['avif-decode', 'b']), [
    'unsafe_code = "forbid"',
    `unexpected_cfgs = { level = "warn", check-cfg = ['cfg(feature, values("avif-decode", "b"))'] }`,
  ]);
});

test('table: the lines of one table, up to the next', () => {
  assert.deepEqual(table(MANIFEST, 'features').filter(Boolean), [
    'avif = ["image/avif", "dep:craft-video"]',
    'tiff = ["image/tiff"]',
  ]);
  assert.deepEqual(table(MANIFEST, 'nothing'), []);
});

test('workspaceManifest: only the dependencies the copied crates name', () => {
  const root = `[workspace.package]
version = "0.1.0"
rust-version = "1.95"

[workspace.dependencies]
craft-png = { path = "crates/png" }
rayon = "1"
wgpu = "28"
`;
  const out = workspaceManifest(root, [trimManifest(MANIFEST)]);
  assert.deepEqual(table(out, 'workspace.dependencies').filter(Boolean), [
    'craft-png = { path = "crates/png" }',
    'rayon = "1"',
  ]);
  assert.deepEqual(table(out, 'workspace.package').filter(Boolean), [
    'version = "0.1.0"',
    'rust-version = "1.95"',
  ]);
  assert.match(out, /members = \["crates\/\*"\]/);
});

test('the copy in the repository is complete and of the pinned commit', () => {
  for (const c of CRATES) assert.ok(existsSync(join(COPY, 'crates', c, 'Cargo.toml')), c);
  for (const c of JXL) assert.ok(existsSync(join(COPY, 'vendor', c, 'Cargo.toml')), c);
  assert.ok(readFileSync(join(COPY, 'SOURCE.md'), 'utf8').includes(PIN));
});
