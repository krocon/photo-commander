//! What scans leave behind in the app's cache folder (`<cache>/scans/`), never in a photo folder:
//! - `<scanId>.json` – the photos of a folder (A12), so that it is there at once next time;
//! - `<scanId>.meta.json` – the short metadata read for sorting (E3).
//!
//! A broken file is moved aside (`.bad`); one of another version or folder counts as missing.
//! From comic-commander-tauri `scan_cache.rs` (MIT, same author).

use crate::config_file;
use crate::fs_atomic::{is_hex_name, write_atomic};
use crate::model::{ItemState, PhotoEntry, PhotoMeta, PhotoTags, ScanStats};
use crate::paths;
use crate::scan::scan_id;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub const VERSION: u32 = 2;
/// Largest cache file read (250 000 photos need about a quarter of this).
pub const MAX_BYTES: u64 = 256 << 20;
pub const DIR_NAME: &str = "scans";
/// Files kept at most: looking through a large archive leaves one per folder.
pub const MAX_FILES: usize = 5000;

/// Cached summary of one `<photo>.json` / `<photo>.<nn>.json` file, reused while `(size, modified_ms)`
/// stay unchanged (A62).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedSidecar {
    pub size: u64,
    pub modified_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<PhotoTags>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_hash: Option<String>,
    #[serde(default)]
    pub op_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanCache {
    pub version: u32,
    pub folder: String,
    pub recursive: bool,
    pub scanned_at: i64,
    /// In the order of `scan::sort_photos`.
    pub photos: Vec<PhotoEntry>,
    pub stats: ScanStats,
    /// Non-default tag/edit states for cached photos (A48, A62).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub states: Vec<ItemState>,
    /// Sidecar fingerprints keyed by relative path (`<rel>.json`), so unchanged sidecars are not
    /// re-read from disk on rescan (A62).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub sidecars: HashMap<String, CachedSidecar>,
}

/// The metadata of one photo, valid as long as the file is the same.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownMeta {
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub meta: PhotoMeta,
}

/// Photo id → metadata.
pub type MetaCache = HashMap<String, KnownMeta>;

#[derive(Serialize, Deserialize)]
struct MetaFile<T> {
    version: u32,
    photos: T,
}

pub fn dir(cache_dir: &Path) -> PathBuf {
    cache_dir.join(DIR_NAME)
}

fn scan_file(cache_dir: &Path, id: &str) -> PathBuf {
    dir(cache_dir).join(format!("{id}.json"))
}

fn meta_file(cache_dir: &Path, id: &str) -> PathBuf {
    dir(cache_dir).join(format!("{id}.meta.json"))
}

/// The cache of this folder, if there is a valid one.
pub fn read(cache_dir: &Path, folder: &Path, recursive: bool) -> Option<ScanCache> {
    let file = scan_file(cache_dir, &scan_id(folder, recursive));
    let folder = paths::text(folder);
    config_file::read_config(
        &file,
        MAX_BYTES,
        || None,
        |text| {
            let c: ScanCache = serde_json::from_str(text).map_err(|e| e.to_string())?;
            let ours = c.version == VERSION && c.folder == folder && c.recursive == recursive;
            Ok(ours.then_some(c))
        },
    )
    .value
}

/// Writes the cache atomically (compact JSON).
pub fn write(cache_dir: &Path, cache: &ScanCache) -> io::Result<()> {
    let id = scan_id(Path::new(&cache.folder), cache.recursive);
    let json = serde_json::to_vec(cache).map_err(io::Error::other)?;
    write_atomic(&scan_file(cache_dir, &id), &json)
}

pub fn read_meta(cache_dir: &Path, scan_id: &str) -> MetaCache {
    config_file::read_config(
        &meta_file(cache_dir, scan_id),
        MAX_BYTES,
        MetaCache::default,
        |text| {
            let f: MetaFile<MetaCache> = serde_json::from_str(text).map_err(|e| e.to_string())?;
            Ok(if f.version == VERSION {
                f.photos
            } else {
                MetaCache::default()
            })
        },
    )
    .value
}

pub fn write_meta(cache_dir: &Path, scan_id: &str, photos: &MetaCache) -> io::Result<()> {
    let file = MetaFile {
        version: VERSION,
        photos,
    };
    let json = serde_json::to_vec(&file).map_err(io::Error::other)?;
    write_atomic(&meta_file(cache_dir, scan_id), &json)
}

/// Removes the oldest files of this module until `keep` are left. Returns how many went.
pub fn prune(cache_dir: &Path, keep: usize) -> usize {
    let Ok(entries) = fs::read_dir(dir(cache_dir)) else {
        return 0;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            let id = name.to_str().and_then(|n| n.split('.').next());
            id.is_some_and(|id| is_hex_name(id, 16)) && e.file_type().is_ok_and(|t| t.is_file())
        })
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= keep {
        return 0;
    }
    files.sort_by(|a, b| b.cmp(a));
    files[keep..]
        .iter()
        .filter(|(_, path)| fs::remove_file(path).is_ok())
        .count()
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Diff {
    pub added: Vec<PhotoEntry>,
    /// Ids.
    pub removed: Vec<String>,
    /// Same path, other size or modification time.
    pub changed: Vec<PhotoEntry>,
}

pub fn diff(old: &[PhotoEntry], new: &[PhotoEntry]) -> Diff {
    let before: HashMap<&str, &PhotoEntry> = old.iter().map(|p| (p.id.as_str(), p)).collect();
    let after: HashSet<&str> = new.iter().map(|p| p.id.as_str()).collect();
    let mut d = Diff::default();
    for p in new {
        match before.get(p.id.as_str()) {
            None => d.added.push(p.clone()),
            Some(o) if *o != p => d.changed.push(p.clone()),
            Some(_) => {}
        }
    }
    d.removed = old
        .iter()
        .filter(|p| !after.contains(p.id.as_str()))
        .map(|p| p.id.clone())
        .collect();
    d
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::model::PhotoFormat;
    use std::time::Duration;

    pub(crate) fn photo(rel: &str, size: u64) -> PhotoEntry {
        let id = crate::scan::photo_id(&Path::new("/lib").join(rel));
        PhotoEntry {
            source_id: id.clone(),
            id,
            variant: None,
            variant_label: None,
            name: rel.rsplit('/').next().unwrap().into(),
            rel: rel.into(),
            ext: "JPG".into(),
            format: PhotoFormat::Jpeg,
            size,
            modified_ms: Some(1),
            edit_hash: None,
        }
    }

    fn cache(folder: &str, recursive: bool) -> ScanCache {
        ScanCache {
            version: VERSION,
            folder: folder.into(),
            recursive,
            scanned_at: 42,
            photos: vec![photo("a.jpg", 1), photo("Hüttentour 🦸/b.jpg", 2)],
            stats: ScanStats::default(),
            states: Vec::new(),
            sidecars: HashMap::new(),
        }
    }

    #[test]
    fn round_trip_and_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let c = cache("/lib/ö", true);
        write(dir.path(), &c).unwrap();
        assert_eq!(read(dir.path(), Path::new("/lib/ö"), true), Some(c));
        assert_eq!(read(dir.path(), Path::new("/lib/ö"), false), None);
        assert_eq!(read(dir.path(), Path::new("/lib"), true), None);
    }

    #[test]
    fn other_version_folder_and_broken_files_count_as_missing() {
        let dir = tempfile::tempdir().unwrap();
        let lib = Path::new("/lib");
        let file = scan_file(dir.path(), &scan_id(lib, true));
        let mut c = cache("/lib", true);
        c.version = 99;
        write(dir.path(), &c).unwrap();
        assert_eq!(read(dir.path(), lib, true), None);
        // a file under the name of another folder
        write(dir.path(), &cache("/other", true)).unwrap();
        fs::rename(
            scan_file(dir.path(), &scan_id(Path::new("/other"), true)),
            &file,
        )
        .unwrap();
        assert_eq!(read(dir.path(), lib, true), None);
        fs::write(&file, "{ nope").unwrap();
        assert_eq!(read(dir.path(), lib, true), None);
        assert!(!file.exists(), "broken cache moved aside");
    }

    #[test]
    fn metadata_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let known = KnownMeta {
            size: 7,
            modified_ms: None,
            meta: PhotoMeta {
                width: Some(6000),
                taken_ms: Some(-5),
                camera: Some("Kämera".into()),
                focal_mm: Some(35.5),
                ..Default::default()
            },
        };
        let all: MetaCache = [("0123456789abcdef".to_owned(), known)].into();
        assert!(read_meta(dir.path(), "00000000000000aa").is_empty());
        write_meta(dir.path(), "00000000000000aa", &all).unwrap();
        assert_eq!(read_meta(dir.path(), "00000000000000aa"), all);
    }

    #[test]
    fn only_the_newest_files_stay() {
        let d = tempfile::tempdir().unwrap();
        for (i, folder) in ["/a", "/b", "/c"].iter().enumerate() {
            write(d.path(), &cache(folder, true)).unwrap();
            let file = scan_file(d.path(), &scan_id(Path::new(folder), true));
            let time = SystemTime::now() - Duration::from_secs(100 - i as u64);
            fs::File::options()
                .write(true)
                .open(file)
                .unwrap()
                .set_modified(time)
                .unwrap();
        }
        fs::write(dir(d.path()).join("counts.json"), "{}").unwrap();
        assert_eq!(prune(d.path(), 3), 0);
        assert_eq!(prune(d.path(), 1), 2);
        assert!(read(d.path(), Path::new("/c"), true).is_some());
        assert!(dir(d.path()).join("counts.json").exists());
        assert_eq!(prune(&d.path().join("none"), 0), 0);
    }

    #[test]
    fn diff_finds_added_removed_changed() {
        let old = vec![photo("a", 1), photo("b", 1), photo("c", 1)];
        let mut c2 = photo("c", 1);
        c2.modified_ms = Some(2);
        let new = vec![photo("a", 1), photo("b", 5), c2, photo("d", 1)];
        let d = diff(&old, &new);
        assert_eq!(d.added, vec![photo("d", 1)]);
        assert!(d.removed.is_empty());
        assert_eq!(d.changed.len(), 2);
        let d = diff(&new, &old[..1]);
        assert_eq!(d.removed, ["b", "c", "d"].map(|r| photo(r, 1).id));
        assert_eq!(diff(&old, &old), Diff::default());
    }
}
