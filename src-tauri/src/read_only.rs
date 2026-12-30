//! Rule 5 (docs/architecture.md): Photo Commander never writes below a photo folder. This looks
//! for writing file system calls in the source: they may only stand in the few modules that
//! handle the app's own files, and those get their folders from `Dirs`. One file goes elsewhere,
//! the exported settings ([`EXPORTS`]).

use std::path::{Path, PathBuf};

/// Below `src-tauri/`.
const MAY_WRITE: [&str; 4] = [
    "src/fs_atomic.rs",
    "src/config_file.rs",
    "src/scan_cache.rs",
    "src/image/cache.rs",
];

/// Who has `fs_atomic` write a file into a folder of `Dirs`.
const OWN_FILES: [&str; 5] = [
    "src/counts.rs",
    "src/keymap_file.rs",
    "src/library.rs",
    "src/scan_cache.rs",
    "src/settings.rs",
];

/// The one exception (A42): the settings file somebody exports goes where they chose in the save
/// dialog – in our own folder nobody would find it. So this module checks the place itself: it
/// refuses every photo folder, links resolved, right before it writes (its tests and
/// `app::tests::nothing_is_written_below_the_photos`). It stands apart from the list above so that
/// it stays the only one: nothing else may write outside `Dirs`, and only `AppCore`, which knows
/// the photo folders, may call it.
const EXPORTS: &str = "src/settings_export.rs";
const MAY_EXPORT: &str = "src/app.rs";

/// Opens photos with options of its own, for reading.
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
    assert!(files.len() > 25, "{files:?}");
    let named = files.into_iter().map(|file| {
        let rel = file.strip_prefix(root).unwrap();
        let name = rel.to_string_lossy().replace('\\', "/");
        // Git may check out with other line ends on Windows
        let source = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        (name, source)
    });
    named
        .filter(|(name, _)| {
            let tests = name.ends_with("read_only.rs") || name.ends_with("tests.rs");
            !tests && !name.contains("/tests/")
        })
        .collect()
}

#[test]
fn only_the_modules_for_our_own_files_write() {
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
fn only_the_export_writes_outside_our_own_folders() {
    let who = |call: &str| -> Vec<String> {
        all_sources()
            .into_iter()
            .filter(|(_, source)| code(source).contains(call))
            .map(|(name, _)| name)
            .collect()
    };
    let mut writers = who("write_atomic");
    writers.retain(|name| name != "src/fs_atomic.rs" && !OWN_FILES.contains(&name.as_str()));
    assert_eq!(writers, [EXPORTS]);
    assert_eq!(who("settings_export::write"), [MAY_EXPORT]);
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
