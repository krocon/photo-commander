//! Original-protection audit (A46, replacing `read_only.rs`):
//!
//! Original photo files are strictly immutable. This static source check verifies that:
//! 1. Raw writing file-system calls only exist in the small set of audited low-level modules
//!    ([`MAY_WRITE`]).
//! 2. `write_atomic` is called only by modules writing into the app's own [`Dirs`] ([`OWN_FILES`]),
//!    the user-chosen settings export ([`EXPORTS`], which refuses photo folders), and the strictly
//!    audited photo-folder writers ([`PHOTO_FOLDER_WRITERS`]: `sidecar_store.rs`, later
//!    `export_writer.rs`).
//! 3. Only `AppCore` (`src/app.rs`) invokes settings export or sidecar writes.

use std::path::{Path, PathBuf};

/// Below `src-tauri/`: modules allowed to contain raw writing `std::fs` calls.
const MAY_WRITE: [&str; 8] = [
    "src/fs_atomic.rs",
    "src/config_file.rs",
    "src/scan_cache.rs",
    "src/image/cache.rs",
    // Needs `remove_file` for cleaning up empty `.photo-commander.json` / base sidecars (A61);
    // every path is checked by `check_sidecar_target` which refuses photo extensions and symlinks.
    "src/sidecar_store.rs",
    // Needs `remove_file` to delete `<config>/presets/<slug>.json` after slug & symlink checks.
    "src/presets.rs",
    // Needs `remove_file` to delete `<config>/export-profiles/<slug>.json` after slug & symlink checks (A87).
    "src/export_profiles.rs",
    // Controlled export writer (A46): creates target subfolders/archives and deletes temp export
    // files; refuses overwriting originals (`WouldOverwriteOriginal`) and symlinks.
    "src/export_writer.rs",
];

/// Who has `fs_atomic` write a file into a folder of `Dirs`.
const OWN_FILES: [&str; 8] = [
    "src/counts.rs",
    "src/export_profiles.rs",
    "src/keymap_file.rs",
    "src/library.rs",
    "src/presets.rs",
    "src/proofing_store.rs",
    "src/scan_cache.rs",
    "src/settings.rs",
];

/// Controlled writers allowed to write non-original files inside photo folders (A46).
/// Originals are never touched.
const PHOTO_FOLDER_WRITERS: [&str; 2] = ["src/sidecar_store.rs", "src/export_writer.rs"];

/// Settings file export (A43): writes where the user chose, refusing every photo folder.
const EXPORTS: &str = "src/settings_export.rs";
const MAY_EXPORT: &str = "src/app.rs";

/// Opens photos with options of its own, for reading only.
const OPENS: &str = "src/photo_file.rs";

const WRITING: [&str; 26] = [
    "fs::write",
    "File::create",
    "File::options",
    "OpenOptions",
    ".write(true",
    ".append(true",
    ".truncate(true",
    ".create(true",
    ".create_new(true",
    "create_dir",
    "DirBuilder",
    "remove_file",
    "remove_dir",
    "fs::rename",
    "fs::copy",
    "hard_link",
    "::symlink(",
    "symlink_file",
    "symlink_dir",
    "set_permissions",
    "set_modified",
    "set_times",
    "set_len",
    "NamedTempFile",
    "tempfile(",
    "trash::",
];

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// The program without its test modules (they stand at the end of a file).
fn program(source: &str) -> &str {
    let is_mod = |rest: &str| rest.lines().next().is_some_and(|l| l.contains("mod "));
    ["#[cfg(test)]\n", "#[cfg(all(test, unix))]\n"]
        .into_iter()
        .flat_map(|marker| source.match_indices(marker))
        .filter(|(i, m)| is_mod(&source[i + m.len()..]))
        .map(|(i, _)| i)
        .min()
        .map_or(source, |i| &source[..i])
}

/// The program without comments either.
fn code(source: &str) -> String {
    program(source)
        .lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The writing calls in a source file; tests and comments do not count.
fn writing_calls(source: &str) -> Vec<&'static str> {
    let code = code(source);
    WRITING
        .into_iter()
        .filter(|call| code.contains(call))
        .collect()
}

/// Name (below `src-tauri/`, with `/`) and text of every source file of the app and the server;
/// this list itself, and files that hold tests only, are left out.
fn all_sources() -> Vec<(String, String)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    sources(&root.join("src"), &mut files);
    let server = root.join("server/src");
    if server.is_dir() {
        sources(&server, &mut files);
    }
    let mcp = root.join("mcp/src");
    if mcp.is_dir() {
        sources(&mcp, &mut files);
    }
    assert!(files.len() > 25, "{files:?}");
    let named = files.into_iter().map(|file| {
        let rel = file.strip_prefix(root).unwrap();
        let name = rel.to_string_lossy().replace('\\', "/");
        let source = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        (name, source)
    });
    named
        .filter(|(name, _)| {
            let tests = name.ends_with("write_guard.rs") || name.ends_with("tests.rs");
            !tests && !name.contains("/tests/")
        })
        .collect()
}

#[test]
fn only_the_audited_modules_write() {
    for (name, source) in all_sources() {
        if MAY_WRITE.contains(&name.as_str()) {
            continue;
        }
        let mut calls = writing_calls(&source);
        calls.retain(|&call| name != OPENS || call != "OpenOptions");
        assert!(calls.is_empty(), "{name} writes: {calls:?}");
    }
}

#[test]
fn only_the_audited_writers_call_write_atomic_outside_own_folders() {
    let who = |call: &str| -> Vec<String> {
        let mut list: Vec<String> = all_sources()
            .into_iter()
            .filter(|(_, source)| code(source).contains(call))
            .map(|(name, _)| name)
            .collect();
        list.sort();
        list
    };
    let mut writers = who("write_atomic");
    writers.retain(|name| name != "src/fs_atomic.rs" && !OWN_FILES.contains(&name.as_str()));
    let mut expected: Vec<String> = vec![EXPORTS.to_owned()];
    expected.extend(PHOTO_FOLDER_WRITERS.iter().map(|s| (*s).to_owned()));
    expected.sort();
    assert_eq!(writers, expected);
    assert_eq!(who("settings_export::write"), [MAY_EXPORT]);
    for call in [
        "sidecar_store::set_tags",
        "sidecar_store::create_variant",
        "sidecar_store::rename_variant",
        "sidecar_store::delete_variant",
        "sidecar_store::save_sidecar",
        "sidecar_store::batch_apply_ops",
        "presets::save",
        "presets::delete",
        "export_profiles::save",
        "export_profiles::delete",
        "proofing_store::set_pick",
    ] {
        assert_eq!(who(call), [MAY_EXPORT], "{call}");
    }
}

#[test]
fn the_search_finds_calls_and_leaves_out_tests() {
    assert_eq!(
        writing_calls("fn a() { std::fs::write(p, b\"\"); }"),
        ["fs::write"]
    );
    assert!(writing_calls("// fs::write\nfn a() {}").is_empty());
    for tests in ["mod tests", "pub(crate) mod tests"] {
        let source = format!("fn a() {{}}\n#[cfg(test)]\n{tests} {{ fs::write }}");
        assert!(writing_calls(&source).is_empty());
    }
    assert_eq!(
        writing_calls("#[cfg(test)]\nuse x;\nfn a() { fs::copy(a, b) }"),
        ["fs::copy"]
    );
}
