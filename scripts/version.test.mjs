import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  cargoLockVersion,
  cargoTomlVersion,
  checkVersions,
  CRATE,
  isSemver,
  MCP_CRATE,
  readAll,
  SERVER_CRATE,
  setCargoLockVersion,
  setCargoTomlVersion,
  setVersion,
} from './version.mjs';

const toml = (name) => `[package]
name = "${name}"
version = "0.1.0"

[dependencies]
serde = { version = "1.0" }
foo = "2"
`;
const LOCK = `[[package]]
name = "foo"
version = "2.0.0"

[[package]]
name = "${CRATE}"
version = "0.1.0"
dependencies = []

[[package]]
name = "${SERVER_CRATE}"
version = "0.1.0"

[[package]]
name = "${MCP_CRATE}"
version = "0.1.0"
`;
const GOOD = {
  pkg: { version: '0.1.0' },
  tauriConf: { version: '../package.json' },
  cargoToml: toml(CRATE),
  serverToml: toml(SERVER_CRATE),
  mcpToml: toml(MCP_CRATE),
  cargoLock: LOCK,
};

test('the repository is consistent', () => {
  assert.deepEqual(checkVersions(readAll()), []);
});

test('semver', () => {
  assert.ok(isSemver('1.2.3'));
  assert.ok(isSemver('1.2.3-beta.1'));
  assert.ok(!isSemver('1.2'));
  assert.ok(!isSemver('v1.2.3'));
});

test('Cargo.toml: reads and writes only the package version', () => {
  assert.equal(cargoTomlVersion(GOOD.cargoToml), '0.1.0');
  const next = setCargoTomlVersion(GOOD.cargoToml, '0.2.0');
  assert.equal(cargoTomlVersion(next), '0.2.0');
  assert.match(next, /serde = \{ version = "1.0" \}/);
});

test('Cargo.lock: only the crate asked for, also with CRLF line ends', () => {
  const next = setCargoLockVersion(LOCK, '0.2.0', CRATE);
  assert.equal(cargoLockVersion(next, CRATE), '0.2.0');
  assert.equal(cargoLockVersion(next, SERVER_CRATE), '0.1.0');
  assert.equal(cargoLockVersion(next, MCP_CRATE), '0.1.0');
  assert.equal(cargoLockVersion(next, 'foo'), '2.0.0');
  assert.equal(cargoLockVersion(LOCK.replaceAll('\n', '\r\n'), SERVER_CRATE), '0.1.0');
});

test('mismatches are reported per file', () => {
  assert.deepEqual(checkVersions(GOOD), []);
  const problems = checkVersions({
    ...GOOD,
    pkg: { version: '0.2.0' },
    tauriConf: { version: '0.1.0' },
  });
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    [
      'tauri.conf.json',
      'Cargo.toml',
      'server/Cargo.toml',
      'mcp/Cargo.toml',
      'Cargo.lock',
      'Cargo.lock',
      'Cargo.lock',
    ],
  );
  // a crate cargo has not locked yet
  const missing = checkVersions({
    ...GOOD,
    cargoLock: LOCK.split(`\n[[package]]\nname = "${MCP_CRATE}"`)[0],
  });
  assert.equal(missing.length, 1);
  assert.match(missing[0], new RegExp(MCP_CRATE));
});

test('set writes every file and leaves the rest of them alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'pc-version-'));
  try {
    mkdirSync(join(root, 'src-tauri', 'server'), { recursive: true });
    mkdirSync(join(root, 'src-tauri', 'mcp'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n');
    writeFileSync(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify(GOOD.tauriConf));
    writeFileSync(join(root, 'src-tauri/Cargo.toml'), GOOD.cargoToml);
    writeFileSync(join(root, 'src-tauri/server/Cargo.toml'), GOOD.serverToml);
    writeFileSync(join(root, 'src-tauri/mcp/Cargo.toml'), GOOD.mcpToml);
    writeFileSync(join(root, 'src-tauri/Cargo.lock'), LOCK);
    setVersion('1.0.0-beta.1', root);
    assert.deepEqual(checkVersions(readAll(root)), []);
    assert.equal(readAll(root).pkg.version, '1.0.0-beta.1');
    assert.equal(
      readFileSync(join(root, 'src-tauri/Cargo.lock'), 'utf8'),
      LOCK.replaceAll('0.1.0', '1.0.0-beta.1'),
    );
    assert.throws(() => setVersion('1.0', root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
