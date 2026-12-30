//! Rule 5 (docs/architecture.md): Photo Commander never writes below a photo folder. This looks
//! for writing file system calls in the source: they may only stand in the few modules that
//! handle the app's own files, and those get their folders from `Dirs`.

use std::path::{Path, PathBuf};

/// Below `src-tauri/`.
const MAY_WRITE: [&str; 4] = [
    "src/fs_atomic.rs",
    "src/config_file.rs",
    "src/scan_cache.rs",
    "src/image/cache.rs",
];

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

/// The writing calls in a source file; tests and comments do not count.
fn writing_calls(source: &str) -> Vec<&'static str> {
    let code: String = program(source)
        .lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    WRITING
        .into_iter()
        .filter(|call| code.contains(call))
        .collect()
}

#[test]
fn only_the_modules_for_our_own_files_write() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    sources(&root.join("src"), &mut files);
    let server = root.join("server/src");
    if server.is_dir() {
        sources(&server, &mut files);
    }
    assert!(files.len() > 25, "{files:?}");
    for file in files {
        let rel = file.strip_prefix(root).unwrap();
        let name = rel.to_string_lossy().replace('\\', "/");
        // this list itself, and files that hold tests only
        let tests = name.ends_with("read_only.rs") || name.ends_with("tests.rs");
        if tests || name.contains("/tests/") || MAY_WRITE.contains(&name.as_str()) {
            continue;
        }
        // Git may check out with other line ends on Windows
        let source = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        let mut calls = writing_calls(&source);
        calls.retain(|&call| name != OPENS || call != "OpenOptions");
        assert!(calls.is_empty(), "{name} writes: {calls:?}");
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
