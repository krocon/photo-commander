//! Small helpers for the files the app writes into its own folders: atomic replace and keeping a
//! broken file aside instead of overwriting it. With the caches the only code that writes at all
//! (rule 5, checked by `read_only.rs`).
//! From comic-commander-tauri `fs_atomic.rs` (MIT, same author).

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Writes `bytes` atomically: temp file in the target directory, flush,
/// rename. Creates the directory if needed. On error the old file is untouched.
pub fn write_atomic(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = file
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file has no directory"))?;
    fs::create_dir_all(dir)?;
    let mut tmp_name = file.file_name().unwrap_or_default().to_os_string();
    // unique per call: two threads writing the same file must not share a temp file
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tmp_name.push(format!(".tmp-{}-{n}", std::process::id()));
    let tmp = file.with_file_name(tmp_name);
    let result = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Renames `file` to `<name>.bad` (replacing an older one). `None` if that failed.
pub fn keep_broken_file(file: &Path) -> Option<PathBuf> {
    let mut name = file.file_name()?.to_os_string();
    name.push(".bad");
    let bad = file.with_file_name(name);
    fs::rename(file, &bad).ok().map(|_| bad)
}

/// Creates one of the app's own folders if needed and makes sure that it can be written to.
pub fn ensure_writable(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let probe = dir.join(format!(".write-test-{}", std::process::id()));
    fs::write(&probe, b"")?;
    fs::remove_file(&probe)
}

/// `path` is a folder itself – not a link to one: the caches delete below their folders, and a
/// link there must never lead them into foreign files.
pub fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

/// `name` is `len` lower-case hex digits (the shape of our ids and of the names the caches make).
pub fn is_hex_name(name: &str, len: usize) -> bool {
    name.len() == len
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn writes_atomically_and_creates_the_directory() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("a b/ü.json");
        write_atomic(&file, b"1").unwrap();
        write_atomic(&file, b"2").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"2");
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn concurrent_writes_never_tear_the_file() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("c.json");
        let threads: Vec<_> = (0..4)
            .map(|t| {
                let file = file.clone();
                std::thread::spawn(move || {
                    let body = vec![b'a' + t as u8; 200_000];
                    for _ in 0..30 {
                        write_atomic(&file, &body).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let data = fs::read(&file).unwrap();
        assert_eq!(data.len(), 200_000);
        assert!(data.iter().all(|b| *b == data[0]));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn keeps_a_broken_file() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("x.json");
        fs::write(&file, "bad").unwrap();
        let bad = keep_broken_file(&file).unwrap();
        assert_eq!(fs::read_to_string(bad).unwrap(), "bad");
        assert!(!file.exists());
        assert!(keep_broken_file(&file).is_none());
    }
    #[test]
    fn a_folder_is_made_and_probed() {
        let dir = tempdir().unwrap();
        let own = dir.path().join("a/b");
        ensure_writable(&own).unwrap();
        assert_eq!(fs::read_dir(&own).unwrap().count(), 0);
        fs::write(dir.path().join("file"), b"").unwrap();
        assert!(ensure_writable(&dir.path().join("file")).is_err());
    }
}
