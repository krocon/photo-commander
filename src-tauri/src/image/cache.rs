//! Finished JPEGs on disk (A24–A26; from files-and-folders-tauri `image_overview/thumbs.rs` and
//! comic-commander-tauri `cover/cache.rs`, MIT, same author).
//!
//! `<app cache>/<thumbs|previews>/<xx>/<key>.jpg`. The key covers path, size, modification time
//! and step, so a changed photo gets a new file by itself. Each folder is kept below a byte
//! limit, oldest first; a file that is served is "touched" at most once a day, which makes that a
//! coarse LRU. Nothing here is precious: whatever cannot be read or written is made again.

use crate::error::FsError;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Goes into every key. Count up whenever the same photo has to look different from now on.
const PIPELINE: u32 = 2;
/// Hex digits of a key.
const KEY_LEN: usize = 32;
/// Served files are touched when older than this.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 3600);
/// A temp file this old was left behind by a crash.
const STALE_TEMP: Duration = Duration::from_secs(3600);

/// The key of `path` as it is on disk now (`meta`) in `step`.
pub fn key(path: &Path, meta: &fs::Metadata, step: u32) -> String {
    key_with(path, meta, step, None)
}

/// The key of an edited rendering of `path` with active recipe hash `edit_hash` (A55).
pub fn key_edited(path: &Path, meta: &fs::Metadata, step: u32, edit_hash: &str) -> String {
    key_with(path, meta, step, Some(edit_hash))
}

fn key_with(path: &Path, meta: &fs::Metadata, step: u32, edit_hash: Option<&str>) -> String {
    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
    let (sign, age) = match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => (0u8, d),
        Err(e) => (1u8, e.duration()),
    };
    let path = path.as_os_str().as_encoded_bytes();
    let mut h = Sha256::new();
    h.update(PIPELINE.to_le_bytes());
    h.update((path.len() as u64).to_le_bytes());
    h.update(path);
    h.update(meta.len().to_le_bytes());
    h.update([sign]);
    h.update(age.as_nanos().to_le_bytes());
    h.update(step.to_le_bytes());
    if let Some(eh) = edit_hash {
        h.update(b":edit:");
        h.update(eh.as_bytes());
    }
    h.finalize()[..KEY_LEN / 2]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct Cache {
    dir: PathBuf,
    limit: AtomicU64,
    /// Bytes written since the last trim.
    since: AtomicU64,
    trimming: AtomicBool,
}

struct Entry {
    modified: SystemTime,
    len: u64,
    path: PathBuf,
}

impl Cache {
    pub fn new(dir: PathBuf, limit: u64) -> Self {
        Self {
            dir,
            limit: AtomicU64::new(limit),
            // the first file written looks after what earlier runs left
            since: AtomicU64::new(limit),
            trimming: AtomicBool::new(false),
        }
    }

    fn file(&self, key: &str) -> PathBuf {
        self.dir.join(&key[..2]).join(format!("{key}.jpg"))
    }

    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        let file = self.file(key);
        let data = fs::read(&file).ok()?;
        if !complete_jpeg(&data) {
            let _ = fs::remove_file(&file);
            return None;
        }
        let old = fs::metadata(&file)
            .and_then(|m| m.modified())
            .is_ok_and(|t| older_than(t, TOUCH_AFTER));
        if old && let Ok(f) = fs::File::options().write(true).open(&file) {
            let _ = f.set_modified(SystemTime::now());
        }
        Some(data)
    }

    /// Keeps `data`. `false`: the folder cannot be written, the image is shown all the same.
    pub fn put(self: &Arc<Self>, key: &str, data: &[u8]) -> bool {
        if self.store(&self.file(key), data).is_err() {
            return false;
        }
        let len = data.len() as u64;
        let since = self
            .since
            .fetch_add(len, Ordering::Relaxed)
            .saturating_add(len);
        if since > self.limit.load(Ordering::Relaxed) / 10 {
            self.trim_soon();
        }
        true
    }

    /// Writes next to the file and renames, so nobody ever reads half a file. The temp name is
    /// unique: two workers may make the same image.
    fn store(&self, file: &Path, data: &[u8]) -> io::Result<()> {
        static N: AtomicU64 = AtomicU64::new(0);
        let bucket = file
            .parent()
            .ok_or_else(|| io::Error::other("no cache folder"))?;
        fs::create_dir_all(bucket)?;
        if !is_real_dir(&self.dir) {
            return Err(io::Error::other("the cache folder is a link"));
        }
        let n = N.fetch_add(1, Ordering::Relaxed);
        let tmp = file.with_extension(format!("tmp{}-{n}", std::process::id()));
        let written = fs::File::create_new(&tmp)
            .and_then(|mut f| f.write_all(data))
            .and_then(|()| fs::rename(&tmp, file));
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        written
    }

    pub fn set_limit(self: &Arc<Self>, limit: u64) {
        self.limit.store(limit, Ordering::Relaxed);
        self.trim_soon();
    }

    /// Trims in the background, one at a time.
    fn trim_soon(self: &Arc<Self>) {
        if self.trimming.swap(true, Ordering::AcqRel) {
            return;
        }
        let cache = self.clone();
        let started = std::thread::Builder::new()
            .name("image-cache-trim".into())
            .spawn(move || {
                cache.trim();
                cache.trimming.store(false, Ordering::Release);
            });
        if started.is_err() {
            self.trimming.store(false, Ordering::Release);
        }
    }

    /// Above the limit: deletes the oldest files until 90 % of it are left.
    fn trim(&self) {
        self.since.store(0, Ordering::Relaxed);
        let limit = self.limit.load(Ordering::Relaxed);
        let mut files = self.files();
        let mut total: u64 = files.iter().map(|f| f.len).sum();
        if total <= limit {
            return;
        }
        files.sort_by_key(|f| f.modified);
        let target = limit / 10 * 9;
        for f in files {
            if total <= target {
                break;
            }
            if fs::remove_file(&f.path).is_ok() {
                total -= f.len;
            }
        }
    }

    /// (files, bytes)
    pub fn usage(&self) -> (u64, u64) {
        let files = self.files();
        (files.len() as u64, files.iter().map(|f| f.len).sum())
    }

    /// Removes every file; goes on after a failure and reports the first one.
    pub fn clear(&self) -> Result<(), FsError> {
        let mut failed = None;
        for f in self.files() {
            match fs::remove_file(&f.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    failed.get_or_insert_with(|| FsError::from_io(&e, &f.path));
                }
                _ => {}
            }
        }
        failed.map_or(Ok(()), Err)
    }

    /// Only what this cache wrote itself: files with our names directly inside folders named by
    /// two hex digits, never through a link. Whatever else lies there is not ours to count or
    /// delete.
    fn files(&self) -> Vec<Entry> {
        let mut files = Vec::new();
        if !is_real_dir(&self.dir) {
            return files;
        }
        for bucket in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let ours = bucket.file_type().is_ok_and(|t| t.is_dir())
                && bucket.file_name().to_str().is_some_and(|n| is_hex(n, 2));
            if !ours {
                continue;
            }
            for f in fs::read_dir(bucket.path()).into_iter().flatten().flatten() {
                let name = f.file_name();
                let Some((stem, ext)) = name.to_str().and_then(|n| n.split_once('.')) else {
                    continue;
                };
                let temp = ext.starts_with("tmp");
                if !is_hex(stem, KEY_LEN) || !(temp || ext == "jpg") {
                    continue;
                }
                // `DirEntry::metadata` does not follow links
                let Some(m) = f.metadata().ok().filter(fs::Metadata::is_file) else {
                    continue;
                };
                let modified = m.modified().unwrap_or(UNIX_EPOCH);
                if !temp || older_than(modified, STALE_TEMP) {
                    files.push(Entry {
                        modified,
                        len: m.len(),
                        path: f.path(),
                    });
                }
            }
        }
        files
    }
}

/// From the start marker to the end marker: a cut or empty file is a miss.
fn complete_jpeg(data: &[u8]) -> bool {
    data.len() > 4 && data.starts_with(&[0xFF, 0xD8]) && data.ends_with(&[0xFF, 0xD9])
}

fn older_than(t: SystemTime, age: Duration) -> bool {
    t.elapsed().is_ok_and(|a| a > age)
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A folder and no link to one.
fn is_real_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(len: usize, fill: u8) -> Vec<u8> {
        let mut v = vec![fill; len];
        v[..2].copy_from_slice(&[0xFF, 0xD8]);
        v[len - 2..].copy_from_slice(&[0xFF, 0xD9]);
        v
    }

    fn name(n: u32) -> String {
        format!("{n:032x}")
    }

    fn set_age(file: &Path, seconds_after_epoch: u64) {
        fs::File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(seconds_after_epoch))
            .unwrap();
    }

    /// A cache whose own trimming never gets in the way of a test.
    fn quiet(dir: &Path, limit: u64) -> Arc<Cache> {
        let c = Arc::new(Cache::new(dir.join("thumbs"), limit));
        c.trimming.store(true, Ordering::Relaxed);
        c
    }

    #[test]
    fn the_key_changes_with_the_photo_and_the_step() {
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (d.path().join("a ä.jpg"), d.path().join("b.jpg"));
        fs::write(&a, "x").unwrap();
        fs::write(&b, "x").unwrap();
        set_age(&a, 1000);
        set_age(&b, 1000);
        let of = |p: &Path, step| key(p, &fs::metadata(p).unwrap(), step);
        let first = of(&a, 256);
        assert!(is_hex(&first, KEY_LEN));
        assert_eq!(first, of(&a, 256));
        assert_ne!(first, of(&a, 512));
        assert_ne!(first, of(&b, 256));
        set_age(&a, 1001);
        let second = of(&a, 256);
        assert_ne!(first, second);
        fs::write(&a, "xy").unwrap();
        set_age(&a, 1001);
        assert_ne!(second, of(&a, 256));
        let m = fs::metadata(&a).unwrap();
        let plain = key(&a, &m, 256);
        let edited1 = key_edited(&a, &m, 256, "0123456789ab");
        let edited2 = key_edited(&a, &m, 256, "fedcba987654");
        assert_ne!(plain, edited1);
        assert_ne!(edited1, edited2);
    }

    #[test]
    fn a_broken_file_is_a_miss() {
        let d = tempfile::tempdir().unwrap();
        let c = quiet(d.path(), 1 << 20);
        let (k, good) = (name(1), jpeg(100, 7));
        assert_eq!(c.get(&k), None);
        assert!(!d.path().join("thumbs").exists(), "made when first needed");
        assert!(c.put(&k, &good));
        assert_eq!(c.get(&k), Some(good.clone()));
        for broken in [&b""[..], &good[..50], &[0; 100]] {
            fs::write(c.file(&k), broken).unwrap();
            assert_eq!(c.get(&k), None);
            assert!(!c.file(&k).exists());
            assert!(c.put(&k, &good));
            assert_eq!(c.get(&k), Some(good.clone()));
        }
    }

    #[test]
    fn an_unwritable_folder_only_means_nothing_is_kept() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("thumbs"), "a file is in the way").unwrap();
        let c = quiet(d.path(), 1 << 20);
        assert!(!c.put(&name(1), &jpeg(100, 1)));
        assert_eq!(c.get(&name(1)), None);
        assert_eq!(c.usage(), (0, 0));
        assert!(c.clear().is_ok());
    }

    #[test]
    fn trimming_removes_the_oldest_down_to_ninety_percent() {
        let d = tempfile::tempdir().unwrap();
        let c = quiet(d.path(), 5000);
        for i in 0..5 {
            c.put(&name(i), &jpeg(1000, 1));
            set_age(&c.file(&name(i)), 1_000_000 + u64::from(i));
        }
        c.trim();
        assert_eq!(c.usage(), (5, 5000), "at the limit nothing happens");
        // served again: no longer the oldest
        assert!(c.get(&name(0)).is_some());
        c.put(&name(5), &jpeg(1000, 1));
        c.trim();
        // 6000 → 4500 at most: the two oldest go
        assert_eq!(c.usage(), (4, 4000));
        for (i, there) in [(0, true), (1, false), (2, false), (3, true), (5, true)] {
            assert_eq!(c.get(&name(i)).is_some(), there, "{i}");
        }
    }

    #[test]
    fn a_smaller_limit_and_many_new_files_trim_by_themselves() {
        let d = tempfile::tempdir().unwrap();
        let c = Arc::new(Cache::new(d.path().join("thumbs"), 1 << 20));
        let wait = |files: u64| {
            for _ in 0..500 {
                if c.usage().0 <= files && !c.trimming.load(Ordering::Acquire) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("not trimmed: {:?}", c.usage());
        };
        for i in 0..10 {
            c.put(&name(i), &jpeg(1000, 1));
        }
        wait(10);
        c.set_limit(5000);
        wait(4);
        for i in 10..30 {
            c.put(&name(i), &jpeg(1000, 1));
            wait(5);
        }
    }

    #[test]
    fn stale_temp_files_go_fresh_ones_stay() {
        let d = tempfile::tempdir().unwrap();
        let c = quiet(d.path(), 1 << 20);
        c.put(&name(1), &jpeg(100, 1));
        let stale = c.file(&name(1)).with_extension("tmp1-1");
        let fresh = c.file(&name(1)).with_extension("tmp1-2");
        fs::write(&stale, "x").unwrap();
        fs::write(&fresh, "x").unwrap();
        set_age(&stale, 1000);
        c.clear().unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists());
        assert_eq!(c.usage(), (0, 0));
    }

    #[test]
    fn foreign_files_are_neither_counted_nor_deleted() {
        let d = tempfile::tempdir().unwrap();
        let c = quiet(d.path(), 1);
        let k = name(1);
        c.put(&k, &jpeg(100, 1));
        let root = d.path().join("thumbs");
        fs::create_dir_all(root.join("Mein Ordner")).unwrap();
        let kept = [
            root.join("Mein Ordner").join("a.txt"),
            root.join("notes.txt"),
            root.join(&k[..2]).join("photo.jpg"),
            root.join(&k[..2]).join(format!("{}X.jpg", &k[..31])),
            root.join(&k[..2]).join(format!("{k}.png")),
        ];
        for f in &kept {
            fs::write(f, b"mine").unwrap();
        }
        assert_eq!(c.usage(), (1, 100));
        c.trim();
        assert_eq!(c.usage(), (0, 0));
        c.put(&k, &jpeg(100, 1));
        c.clear().unwrap();
        assert_eq!(c.usage(), (0, 0));
        for f in &kept {
            assert!(f.exists(), "{f:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_never_followed() {
        let d = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        // looks exactly like our files, but lies behind a link someone made
        let bucket = elsewhere.path().join("ab");
        fs::create_dir(&bucket).unwrap();
        let file = bucket.join(format!("{}.jpg", name(1)));
        fs::write(&file, [0u8; 50]).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), d.path().join("thumbs")).unwrap();
        let c = quiet(d.path(), 1);
        assert!(!c.put(&name(2), &jpeg(100, 1)));
        assert_eq!(c.usage(), (0, 0));
        c.trim();
        c.clear().unwrap();
        // the same for a linked bucket inside a real folder
        fs::remove_file(d.path().join("thumbs")).unwrap();
        fs::create_dir(d.path().join("thumbs")).unwrap();
        std::os::unix::fs::symlink(&bucket, d.path().join("thumbs").join("cd")).unwrap();
        assert_eq!(c.usage(), (0, 0));
        c.trim();
        c.clear().unwrap();
        assert!(file.exists());
    }
}
