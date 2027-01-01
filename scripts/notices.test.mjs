import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  alternatives,
  crateLabel,
  fillMissing,
  group,
  licenceFiles,
  modelComponents,
  normalise,
  render,
  shippedCrates,
  specialNotes,
  upToDate,
  vendored,
} from './notices.mjs';

const CRAFT = join(dirname(fileURLToPath(import.meta.url)), '../src-tauri/vendor/craft');
const dep = (pkg, kinds) => ({ pkg, dep_kinds: kinds.map((kind) => ({ kind })) });

test('only normal dependencies reachable from our crates ship', () => {
  const meta = {
    workspace_members: ['app', 'server'],
    packages: ['app', 'server', 'a', 'b', 'c', 'build', 'dev', 'via-build'].map((id) => ({
      id,
      name: id,
      version: '1.0.0',
      license: 'MIT',
      authors: [],
      manifest_path: `/reg/${id}/Cargo.toml`,
    })),
    resolve: {
      nodes: [
        { id: 'app', deps: [dep('a', [null]), dep('build', ['build']), dep('dev', ['dev'])] },
        { id: 'server', deps: [dep('app', [null]), dep('c', [null])] },
        { id: 'a', deps: [dep('b', [null, 'build'])] },
        { id: 'build', deps: [dep('via-build', [null])] },
        { id: 'b', deps: [] },
        { id: 'c', deps: [] },
        { id: 'dev', deps: [] },
        { id: 'via-build', deps: [] },
      ],
    },
  };
  assert.deepEqual(
    shippedCrates(meta)
      .map((p) => p.name)
      .sort(),
    ['a', 'b', 'c'],
  );
});

test('licence files: every spelling at the root of a package, no folders', () => {
  const files = ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE', 'README.md', 'license.txt', 'licenses', 'COPYING'];
  const fs = {
    readdirSync: () => files,
    statSync: (f) => ({ isFile: () => !f.endsWith('licenses') }),
  };
  assert.deepEqual(
    licenceFiles('/reg/x-1.0.0', fs),
    ['COPYING', 'LICENSE-APACHE', 'LICENSE-MIT', 'NOTICE', 'license.txt'].map((f) =>
      join('/reg/x-1.0.0', f),
    ),
  );
});

test('the copied decoders: licences and NOTICE of craft-libs, taken from the root of the copy', () => {
  assert.equal(vendored(join(CRAFT, 'crates/cms')), 'craft');
  assert.equal(vendored(join(CRAFT, 'vendor/jxl-oxide')), 'patched');
  assert.equal(vendored('C:\\x\\src-tauri\\vendor\\craft\\crates\\cms'), 'craft');
  assert.equal(vendored('/home/x/.cargo/registry/src/index/serde-1.0.0'), null);

  const root = ['LICENSE-APACHE', 'LICENSE-MIT', 'NOTICE'].map((f) => join(CRAFT, f));
  assert.deepEqual(licenceFiles(join(CRAFT, 'crates/cms')), root);
  // a crate with a NOTICE of its own (jpeg-encoder) keeps it
  assert.deepEqual(licenceFiles(join(CRAFT, 'crates/image-codecs')), [
    join(CRAFT, 'crates/image-codecs/NOTICE'),
    ...root,
  ]);
  // the patched jxl crates bring theirs along
  assert.deepEqual(licenceFiles(join(CRAFT, 'vendor/jxl-oxide')), [
    join(CRAFT, 'vendor/jxl-oxide/LICENSE-APACHE'),
    join(CRAFT, 'vendor/jxl-oxide/LICENSE-MIT'),
  ]);
});

test('labels say where a component differs from crates.io', () => {
  const crate = { name: 'x', version: '1.0.0', license: 'MIT', dir: '/reg/x' };
  assert.equal(crateLabel(crate), 'x 1.0.0 (MIT)');
  assert.equal(crateLabel({ ...crate, license: null }), 'x 1.0.0 (no licence declared)');
  assert.equal(
    crateLabel({ ...crate, dir: '/r/vendor/craft/crates/x' }),
    'x 1.0.0 (MIT, from craft-libs)',
  );
  assert.equal(
    crateLabel({ ...crate, dir: '/r/vendor/craft/vendor/x' }),
    'x 1.0.0 (MIT, patched by craft-libs)',
  );
});

test('what a licence wants said: IJG and Fogra, only when the parts are inside', () => {
  assert.deepEqual(specialNotes([{ name: 'serde', label: 'serde 1', license: 'MIT' }]), []);
  const text = specialNotes([
    { name: 'jpeg-encoder', label: 'jpeg-encoder 1', license: '(MIT OR Apache-2.0) AND IJG' },
    { name: 'craft-cms', label: 'craft-cms 1 (MIT, from craft-libs)', license: 'MIT' },
  ]).join('\n');
  assert.match(text, /based in part on the work of the Independent JPEG Group/);
  assert.match(text, /Source: Fogra/);
  assert.match(text, /storytold\/craft-libs/);
});

test('equal texts group together, whatever the line ends', () => {
  const { groups, without } = group([
    { label: 'b 1', texts: ['MIT text\r\n'] },
    { label: 'a 1', texts: ['\uFEFFMIT text  \n\n'] },
    { label: 'c 1', texts: ['other'] },
    { label: 'd 1', license: 'MIT', texts: [] },
  ]);
  assert.deepEqual(
    groups.map((g) => g.labels),
    [['a 1', 'b 1'], ['c 1']],
  );
  assert.equal(groups[0].text, 'MIT text\n');
  assert.deepEqual(
    without.map((c) => c.label),
    ['d 1'],
  );
  assert.match(
    render({ groups, without }, { crates: 3, npm: 0 }),
    /npm packages: 0\.[\s\S]*without a licence file[\s\S]*d 1/,
  );
  // written without node_modules: the file says so itself
  assert.match(render({ groups, without }, { crates: 3, npm: null }), /npm packages: MISSING/);
});

test('SPDX alternatives', () => {
  assert.deepEqual(alternatives('MIT OR Apache-2.0'), ['MIT', 'Apache-2.0']);
  assert.deepEqual(alternatives('MIT/Apache-2.0'), ['MIT', 'Apache-2.0']);
  assert.deepEqual(alternatives('(MIT OR Apache-2.0) AND Unicode-3.0'), []);
  assert.deepEqual(alternatives(null), []);
});

test('a crate without a licence file gets the standard text of a licence it offers', () => {
  const apache = 'Apache License\n                           Version 2.0, January 2004\n…terms…';
  const mit = 'Copyright (c) Someone Else\n\nPermission is hereby granted, free of charge, …';
  // a NOTICE that quotes the MIT licence among other things is no standard text
  const notice = `Many parts\n\n${mit}\n\n${'More parts.\n'.repeat(300)}`;
  const out = fillMissing([
    { label: 'a-notice', license: 'MIT', texts: [notice] },
    { label: 'has-apache', license: 'Apache-2.0', texts: [apache] },
    { label: 'has-mit', license: 'MIT', texts: [mit] },
    { label: 'either', license: 'MIT OR Apache-2.0', authors: [], texts: [] },
    {
      label: 'mit-only',
      name: 'mit-only',
      license: 'MIT',
      authors: ['Ann <ann@x.org>', 'Bo'],
      texts: [],
    },
    { label: 'gpl', license: 'GPL-3.0', texts: [] },
  ]);
  // Apache-2.0 is preferred: the unchanged text another crate ships
  assert.equal(out[3].texts[0], normalise(apache));
  // MIT: the standard body, the crate's authors as copyright holders (no e-mail)
  assert.equal(
    out[4].texts[0],
    'Copyright (c) Ann, Bo\n\nPermission is hereby granted, free of charge, …\n',
  );
  // nothing to offer: stays without text (listed apart)
  assert.deepEqual(out[5].texts, []);
});

test('notices --check: a CRLF checkout (git autocrlf on Windows) is still up to date', () => {
  const generated = 'A\n\nB text\n';
  assert.ok(upToDate(generated, generated));
  assert.ok(upToDate('A\r\n\r\nB text\r\n', generated));
  assert.ok(!upToDate('A\r\n\r\nB other\r\n', generated));
  assert.ok(!upToDate('', generated));
});

test('bundled ONNX models ship their licence files and special note', () => {
  const models = modelComponents();
  assert.equal(models.length, 3);
  for (const m of models) {
    assert.ok(m.texts.length === 1 && m.texts[0].length > 100, m.label);
  }
  const notes = specialNotes(models).join('\n');
  assert.match(notes, /src-tauri\/src\/image\/detect\/models/);
});
