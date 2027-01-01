#!/usr/bin/env node
// Version: one source of truth (taken over from comic-commander-tauri).
//
//   package.json                 "version"            ← the source
//   src-tauri/tauri.conf.json    "version": "../package.json"  (Tauri reads package.json)
//   src-tauri/Cargo.toml         [package] version    ← kept in sync by this script
//   src-tauri/server/Cargo.toml  [package] version    ← kept in sync by this script
//   src-tauri/mcp/Cargo.toml     [package] version    ← kept in sync by this script
//   src-tauri/Cargo.lock         our three packages   ← kept in sync by this script
//
//   node scripts/version.mjs check        exit 1 if anything differs
//   node scripts/version.mjs set 0.2.0    writes package.json, all Cargo.toml, Cargo.lock
//
// No tags, no commits – that stays a manual, approved step (docs/release.md).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CRATE = 'photo-commander';
/** The windowless server for a NAS: a second crate in the same workspace and lock file. */
export const SERVER_CRATE = 'photo-commander-server';
/** The MCP server binary: a third crate in the same workspace and lock file. */
export const MCP_CRATE = 'photo-commander-mcp';
export const TAURI_VERSION_REF = '../package.json';

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isSemver(v) {
  return typeof v === 'string' && SEMVER.test(v);
}

/** `version` of the `[package]` table (not of a dependency). */
export function cargoTomlVersion(toml) {
  const pkg = /^\[package\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(toml);
  const m = pkg && /^version\s*=\s*"([^"]*)"/m.exec(pkg[1]);
  return m ? m[1] : null;
}

export function setCargoTomlVersion(toml, version) {
  return toml.replace(/^(\[package\]\s*$[\s\S]*?^version\s*=\s*")[^"]*(")/m, `$1${version}$2`);
}

// `\r?\n`: git checks the lock file out with CRLF on Windows (core.autocrlf)
const lockEntry = (name) =>
  new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${name}"\\r?\\nversion = ")([^"]*)(")`);

export function cargoLockVersion(lock, name) {
  const m = lockEntry(name).exec(lock);
  return m ? m[2] : null;
}

export function setCargoLockVersion(lock, version, name) {
  return lock.replace(lockEntry(name), `$1${version}$3`);
}

/** Problems as readable lines; empty = consistent. */
export function checkVersions({ pkg, tauriConf, cargoToml, serverToml, mcpToml, cargoLock }) {
  const problems = [];
  const v = pkg.version;
  if (!isSemver(v)) problems.push(`package.json: "${v}" is not a semantic version`);
  if (tauriConf.version !== TAURI_VERSION_REF && tauriConf.version !== v) {
    problems.push(
      `tauri.conf.json: version "${tauriConf.version}" – expected "${TAURI_VERSION_REF}" (or "${v}")`,
    );
  }
  const app = cargoTomlVersion(cargoToml);
  if (app !== v) problems.push(`Cargo.toml: version "${app}" ≠ package.json "${v}"`);
  const server = cargoTomlVersion(serverToml);
  if (server !== v) problems.push(`server/Cargo.toml: version "${server}" ≠ package.json "${v}"`);
  const mcp = cargoTomlVersion(mcpToml);
  if (mcp !== v) problems.push(`mcp/Cargo.toml: version "${mcp}" ≠ package.json "${v}"`);
  for (const name of [CRATE, SERVER_CRATE, MCP_CRATE]) {
    const locked = cargoLockVersion(cargoLock, name);
    if (locked !== v) problems.push(`Cargo.lock: ${name} "${locked}" ≠ package.json "${v}"`);
  }
  return problems;
}

function paths(root) {
  return {
    pkg: join(root, 'package.json'),
    tauriConf: join(root, 'src-tauri', 'tauri.conf.json'),
    cargoToml: join(root, 'src-tauri', 'Cargo.toml'),
    serverToml: join(root, 'src-tauri', 'server', 'Cargo.toml'),
    mcpToml: join(root, 'src-tauri', 'mcp', 'Cargo.toml'),
    cargoLock: join(root, 'src-tauri', 'Cargo.lock'),
  };
}

export function readAll(root = ROOT) {
  const p = paths(root);
  return {
    pkg: JSON.parse(readFileSync(p.pkg, 'utf8')),
    tauriConf: JSON.parse(readFileSync(p.tauriConf, 'utf8')),
    cargoToml: readFileSync(p.cargoToml, 'utf8'),
    serverToml: readFileSync(p.serverToml, 'utf8'),
    mcpToml: readFileSync(p.mcpToml, 'utf8'),
    cargoLock: readFileSync(p.cargoLock, 'utf8'),
  };
}

export function setVersion(version, root = ROOT) {
  if (!isSemver(version)) throw new Error(`"${version}" is not a semantic version`);
  const p = paths(root);
  const all = readAll(root);
  const pkgText = readFileSync(p.pkg, 'utf8');
  writeFileSync(p.pkg, pkgText.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`));
  writeFileSync(p.cargoToml, setCargoTomlVersion(all.cargoToml, version));
  writeFileSync(p.serverToml, setCargoTomlVersion(all.serverToml, version));
  writeFileSync(p.mcpToml, setCargoTomlVersion(all.mcpToml, version));
  let lock = all.cargoLock;
  for (const name of [CRATE, SERVER_CRATE, MCP_CRATE]) lock = setCargoLockVersion(lock, version, name);
  writeFileSync(p.cargoLock, lock);
}

function main(argv) {
  const [cmd, arg] = argv;
  if (cmd === 'check' || cmd === undefined) {
    const all = readAll();
    const problems = checkVersions(all);
    if (problems.length) {
      console.error('Version mismatch:\n  ' + problems.join('\n  '));
      console.error('Fix: node scripts/version.mjs set <version>');
      return 1;
    }
    console.log(
      `version ${all.pkg.version} – package.json, tauri.conf.json, Cargo.toml (app + server + mcp), Cargo.lock agree`,
    );
    return 0;
  }
  if (cmd === 'set' && arg) {
    setVersion(arg);
    console.log(
      `version set to ${arg} (package.json, Cargo.toml of app, server and mcp, Cargo.lock); tauri.conf.json follows package.json`,
    );
    return 0;
  }
  console.error('usage: node scripts/version.mjs check | set <x.y.z>');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
