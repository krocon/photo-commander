//! Which photos the scans listed (A14): `scan id` → `photo id` → file. Only what is found here is
//! read, shown or handed out – the frontend never names a file. The last scans are kept; a scan
//! pushed out is opened again by the frontend.
//! From comic-commander-tauri `book_registry.rs` (MIT, same author).

use crate::error::{FsError, FsErrorCode};
use crate::folders::LinkGuard;
use crate::fs_atomic::is_hex_name;
use crate::image::PhotoSource;
use crate::listener::lock;
use crate::model::{PhotoEntry, PhotoFormat};
use crate::paths;
use crate::photo_file::PhotoFile;
use crate::scan;
use crate::sidecar;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

struct Known {
    rel: Box<str>,
    source_id: u64,
    variant: Option<Box<str>>,
    edit_hash: Option<Box<str>>,
    format: PhotoFormat,
    size: u64,
    modified_ms: Option<i64>,
}

struct Scan {
    folder: PathBuf,
    photos: HashMap<u64, Known>,
    used: u64,
}

/// Full details of a listed photo or variant entry in [`PhotoRegistry`].
#[derive(Debug, Clone)]
pub struct RegisteredEntry {
    pub id: String,
    pub source_id: String,
    pub variant: Option<String>,
    pub path: PathBuf,
    pub rel: String,
    pub format: PhotoFormat,
    pub size: u64,
    pub modified_ms: Option<i64>,
}

/// Minimal sibling info for listing all variants of the same original in a scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SiblingEntry {
    pub id: String,
    pub variant: Option<String>,
    pub edit_hash: Option<String>,
}

/// A photo as `read_metadata` needs it.
#[derive(Debug, Clone)]
pub struct Listed {
    pub id: String,
    pub source_id: String,
    pub path: PathBuf,
    pub format: PhotoFormat,
    pub size: u64,
    pub modified_ms: Option<i64>,
}

pub struct PhotoRegistry {
    scans: Mutex<(u64, HashMap<String, Scan>)>,
    max_scans: usize,
    /// Asked every time a path is handed out, and again when it is opened (A8): a photo whose path
    /// was turned into a link out of the library since the scan is not there any more.
    guard: LinkGuard,
}

fn key(id: &str) -> Option<u64> {
    is_hex_name(id, 16)
        .then(|| u64::from_str_radix(id, 16).ok())
        .flatten()
}

fn unknown_scan() -> FsError {
    FsError::new(FsErrorCode::UnknownScan, "this folder is not open", None)
}

fn unknown_photo() -> FsError {
    FsError::new(FsErrorCode::UnknownPhoto, "not listed", None)
}

fn insert(folder: &std::path::Path, photos: &mut HashMap<u64, Known>, list: &[PhotoEntry]) {
    for p in list {
        // the id is the hash of the path (or path + "\0" + variant) – an entry that says otherwise
        // (a tampered scan cache) is none of ours (A14, A49)
        let Some(path) = paths::from_rel(folder, &p.rel) else {
            continue;
        };
        let source_id = paths::short_hash_u64(path.as_os_str().as_encoded_bytes());
        if key(&p.source_id) != Some(source_id) {
            continue;
        }
        let expected_id = match &p.variant {
            None => source_id,
            Some(v) => {
                if !sidecar::is_valid_variant_id(v) {
                    continue;
                }
                scan::variant_id_u64(&path, v)
            }
        };
        if key(&p.id) == Some(expected_id) {
            photos.insert(
                expected_id,
                Known {
                    rel: p.rel.as_str().into(),
                    source_id,
                    variant: p.variant.as_deref().map(Into::into),
                    edit_hash: p.edit_hash.as_deref().map(Into::into),
                    format: p.format,
                    size: p.size,
                    modified_ms: p.modified_ms,
                },
            );
        }
    }
}

fn sidecar_path_of(photo_path: &std::path::Path, variant: Option<&str>) -> Option<PathBuf> {
    let name = photo_path.file_name()?.to_str()?;
    Some(photo_path.with_file_name(sidecar::sidecar_filename(name, variant)))
}

impl PhotoRegistry {
    pub fn new(max_scans: usize, guard: LinkGuard) -> Self {
        Self {
            scans: Mutex::default(),
            max_scans: max_scans.max(1),
            guard,
        }
    }

    /// `scan_id` is wanted (again). `true`: it was not here, its photos have to be added.
    pub fn open(&self, scan_id: &str, folder: PathBuf) -> bool {
        let mut scans = lock(&self.scans);
        let (clock, map) = &mut *scans;
        *clock += 1;
        if let Some(scan) = map.get_mut(scan_id) {
            scan.used = *clock;
            return false;
        }
        while map.len() >= self.max_scans {
            let Some(oldest) = map.iter().min_by_key(|(_, s)| s.used) else {
                break;
            };
            let oldest = oldest.0.clone();
            map.remove(&oldest);
        }
        map.insert(
            scan_id.to_owned(),
            Scan {
                folder,
                photos: HashMap::new(),
                used: *clock,
            },
        );
        true
    }

    /// More photos of a scan that is open.
    pub fn add(&self, scan_id: &str, photos: &[PhotoEntry]) {
        if let Some(scan) = lock(&self.scans).1.get_mut(scan_id) {
            insert(&scan.folder, &mut scan.photos, photos);
        }
    }

    /// The scan is complete: these and no others.
    pub fn replace(&self, scan_id: &str, photos: &[PhotoEntry]) {
        let Some(folder) = lock(&self.scans).1.get(scan_id).map(|s| s.folder.clone()) else {
            return;
        };
        let mut all = HashMap::with_capacity(photos.len());
        insert(&folder, &mut all, photos);
        if let Some(scan) = lock(&self.scans).1.get_mut(scan_id) {
            scan.photos = all;
        }
    }

    /// Removes a single entry (e.g. a deleted variant) from an open scan.
    pub fn remove(&self, scan_id: &str, photo_id: &str) {
        if let Some(id) = key(photo_id)
            && let Some(scan) = lock(&self.scans).1.get_mut(scan_id)
        {
            scan.photos.remove(&id);
        }
    }

    /// Updates the cached `edit_hash` of a listed entry right after `save_sidecar` / `batch_apply_ops`
    /// so the very next image URL serves the newly developed version immediately (A55).
    pub fn set_edit_hash(&self, scan_id: &str, photo_id: &str, edit_hash: Option<String>) {
        if let Some(id) = key(photo_id)
            && let Some(scan) = lock(&self.scans).1.get_mut(scan_id)
            && let Some(known) = scan.photos.get_mut(&id)
        {
            known.edit_hash = edit_hash.as_deref().map(Into::into);
        }
    }

    /// Full metadata of a listed entry, checked against `LinkGuard`.
    pub fn entry(&self, scan_id: &str, photo_id: &str) -> Result<RegisteredEntry, FsError> {
        let entry = {
            let mut scans = lock(&self.scans);
            let (clock, map) = &mut *scans;
            let scan = map.get_mut(scan_id).ok_or_else(unknown_scan)?;
            *clock += 1;
            scan.used = *clock;
            let id = key(photo_id).ok_or_else(unknown_photo)?;
            let known = scan.photos.get(&id).ok_or_else(unknown_photo)?;
            RegisteredEntry {
                id: format!("{id:016x}"),
                source_id: format!("{:016x}", known.source_id),
                variant: known.variant.as_deref().map(str::to_owned),
                path: paths::from_rel(&scan.folder, &known.rel).ok_or_else(unknown_photo)?,
                rel: known.rel.to_string(),
                format: known.format,
                size: known.size,
                modified_ms: known.modified_ms,
            }
        };
        std::fs::metadata(&entry.path).map_err(|e| FsError::from_io(&e, &entry.path))?;
        if !self.guard.allows(&entry.path) {
            return Err(unknown_photo());
        }
        Ok(entry)
    }

    /// The file behind the ids, checked now.
    pub fn source(&self, scan_id: &str, photo_id: &str) -> Result<PhotoSource, FsError> {
        let source = {
            let mut scans = lock(&self.scans);
            let (clock, map) = &mut *scans;
            let scan = map.get_mut(scan_id).ok_or_else(unknown_scan)?;
            *clock += 1;
            scan.used = *clock;
            let known = key(photo_id)
                .and_then(|id| scan.photos.get(&id))
                .ok_or_else(unknown_photo)?;
            let path = paths::from_rel(&scan.folder, &known.rel).ok_or_else(unknown_photo)?;
            let variant = known.variant.as_deref().map(str::to_owned);
            let sidecar_path = sidecar_path_of(&path, variant.as_deref());
            PhotoSource {
                path,
                source_id: format!("{:016x}", known.source_id),
                variant,
                sidecar_path,
                edit_hash: known.edit_hash.as_deref().map(str::to_owned),
                format: known.format,
                size: known.size,
                modified_ms: known.modified_ms,
                guard: self.guard.clone(),
            }
        };
        std::fs::metadata(&source.path).map_err(|e| FsError::from_io(&e, &source.path))?;
        if !self.guard.allows(&source.path) {
            return Err(unknown_photo());
        }
        Ok(source)
    }

    /// Lists all entries in `scan_id` that share the same original (`source_id`) as `photo_id`,
    /// base photo first, followed by variants in numeric order.
    pub fn siblings(&self, scan_id: &str, photo_id: &str) -> Result<Vec<SiblingEntry>, FsError> {
        let scans = lock(&self.scans);
        let scan = scans.1.get(scan_id).ok_or_else(unknown_scan)?;
        let id = key(photo_id).ok_or_else(unknown_photo)?;
        let target = scan.photos.get(&id).ok_or_else(unknown_photo)?;
        let source_id = target.source_id;
        let mut out: Vec<SiblingEntry> = scan
            .photos
            .iter()
            .filter(|(_, k)| k.source_id == source_id)
            .map(|(entry_id, k)| SiblingEntry {
                id: format!("{entry_id:016x}"),
                variant: k.variant.as_deref().map(str::to_owned),
                edit_hash: k.edit_hash.as_deref().map(str::to_owned),
            })
            .collect();
        out.sort_by(|a, b| a.variant.cmp(&b.variant));
        Ok(out)
    }

    /// Everything a scan listed so far, by path (a disk reads neighbours faster).
    pub fn all(&self, scan_id: &str) -> Result<Vec<Listed>, FsError> {
        let mut list: Vec<Listed> = {
            let scans = lock(&self.scans);
            let scan = scans.1.get(scan_id).ok_or_else(unknown_scan)?;
            scan.photos
                .iter()
                .filter_map(|(id, k)| {
                    Some(Listed {
                        id: format!("{id:016x}"),
                        source_id: format!("{:016x}", k.source_id),
                        path: paths::from_rel(&scan.folder, &k.rel)?,
                        format: k.format,
                        size: k.size,
                        modified_ms: k.modified_ms,
                    })
                })
                .collect()
        };
        list.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.id.cmp(&b.id)));
        Ok(list)
    }

    /// Opens a photo of [`Self::all`].
    pub fn open_file(&self, photo: &Listed) -> Result<PhotoFile, FsError> {
        PhotoFile::open(&photo.path, &self.guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::photo_id;
    use std::path::Path;

    /// A folder with these photos, and their entries.
    fn library(names: &[&str]) -> (tempfile::TempDir, PathBuf, Vec<PhotoEntry>) {
        let d = tempfile::tempdir().unwrap();
        let lib = std::fs::canonicalize(d.path()).unwrap().join("lib");
        std::fs::create_dir(&lib).unwrap();
        let photos = names.iter().map(|n| entry(&lib, n)).collect();
        for n in names {
            std::fs::write(lib.join(n), b"x").unwrap();
        }
        (d, lib, photos)
    }

    fn entry(folder: &Path, rel: &str) -> PhotoEntry {
        let id = photo_id(&folder.join(rel));
        PhotoEntry {
            source_id: id.clone(),
            id,
            variant: None,
            variant_label: None,
            name: rel.into(),
            rel: rel.into(),
            ext: "JPG".into(),
            format: PhotoFormat::Jpeg,
            size: 1,
            modified_ms: None,
            edit_hash: None,
        }
    }

    fn variant_entry(folder: &Path, rel: &str, variant: &str) -> PhotoEntry {
        let path = folder.join(rel);
        PhotoEntry {
            id: scan::variant_id(&path, variant),
            source_id: photo_id(&path),
            variant: Some(variant.into()),
            variant_label: Some("Mono".into()),
            name: rel.into(),
            rel: rel.into(),
            ext: "JPG".into(),
            format: PhotoFormat::Jpeg,
            size: 1,
            modified_ms: None,
            edit_hash: None,
        }
    }

    fn code(r: Result<PhotoSource, FsError>) -> FsErrorCode {
        match r {
            Ok(s) => panic!("found {:?}", s.path),
            Err(e) => e.code,
        }
    }

    #[test]
    fn follows_the_scan() {
        let (_d, lib, p) = library(&["a.jpg", "b.jpg"]);
        let r = PhotoRegistry::new(4, LinkGuard::new(vec![lib.clone()]));
        assert_eq!(code(r.source("s", &p[0].id)), FsErrorCode::UnknownScan);
        assert!(r.open("s", lib.clone()));
        assert_eq!(code(r.source("s", &p[0].id)), FsErrorCode::UnknownPhoto);
        r.add("s", &p[..1]);
        assert_eq!(r.source("s", &p[0].id).unwrap().path, lib.join("a.jpg"));
        assert!(!r.open("s", lib.clone()), "open again: nothing is lost");
        assert!(r.source("s", &p[0].id).is_ok());
        r.replace("s", &p[1..]);
        assert_eq!(code(r.source("s", &p[0].id)), FsErrorCode::UnknownPhoto);
        assert_eq!(r.all("s").unwrap().len(), 1);
        for bad in ["", "..", "+123456789abcdef", "0123456789ABCDEF"] {
            assert_eq!(code(r.source("s", bad)), FsErrorCode::UnknownPhoto);
        }
        std::fs::remove_file(lib.join("b.jpg")).unwrap();
        assert_eq!(code(r.source("s", &p[1].id)), FsErrorCode::NotFound);
    }

    #[test]
    fn the_scan_used_longest_ago_goes_first() {
        let (_d, lib, p) = library(&["a.jpg"]);
        let r = PhotoRegistry::new(2, LinkGuard::new(vec![lib.clone()]));
        for s in ["1", "2"] {
            r.open(s, lib.clone());
            r.add(s, &p);
        }
        // looking at a photo counts as use
        r.source("1", &p[0].id).unwrap();
        r.open("3", lib.clone());
        assert!(r.source("1", &p[0].id).is_ok());
        assert_eq!(code(r.source("2", &p[0].id)), FsErrorCode::UnknownScan);
        assert!(r.open("2", lib));
    }

    /// A scan cache is a file on disk: what it says is checked.
    #[test]
    fn forged_entries_are_not_listed() {
        let (_d, lib, p) = library(&["a.jpg"]);
        let r = PhotoRegistry::new(2, LinkGuard::new(vec![lib.clone()]));
        r.open("s", lib.clone());
        let mut forged = p[0].clone();
        forged.id = photo_id(Path::new("/etc/passwd"));
        let up = entry(&lib, "../secret.jpg");
        r.add("s", &[forged.clone(), up.clone()]);
        assert_eq!(code(r.source("s", &forged.id)), FsErrorCode::UnknownPhoto);
        assert_eq!(code(r.source("s", &up.id)), FsErrorCode::UnknownPhoto);
        assert!(r.all("s").unwrap().is_empty());

        // Variants: valid variant_id accepted, forged variant_id or bad suffix rejected
        let v_ok = variant_entry(&lib, "a.jpg", "01");
        let mut v_forged_id = v_ok.clone();
        v_forged_id.id = photo_id(Path::new("/etc/passwd"));
        let mut v_bad_suffix = v_ok.clone();
        v_bad_suffix.variant = Some("../01".into());
        r.add("s", &[v_ok.clone(), v_forged_id.clone(), v_bad_suffix]);
        let src = r.source("s", &v_ok.id).unwrap();
        assert_eq!(src.path, lib.join("a.jpg"));
        assert_eq!(src.variant.as_deref(), Some("01"));
        assert_eq!(src.sidecar_path, Some(lib.join("a.jpg.01.json")));
        assert_eq!(
            code(r.source("s", &v_forged_id.id)),
            FsErrorCode::UnknownPhoto
        );
        r.remove("s", &v_ok.id);
        assert_eq!(code(r.source("s", &v_ok.id)), FsErrorCode::UnknownPhoto);
    }

    /// A listed photo is replaced by a link out of the library after the scan.
    #[cfg(unix)]
    #[test]
    fn a_link_turned_around_after_the_scan_is_refused() {
        let (d, lib, p) = library(&["a.jpg"]);
        let secret = d.path().join("secret");
        std::fs::write(&secret, b"s").unwrap();
        let r = PhotoRegistry::new(2, LinkGuard::new(vec![lib.clone()]));
        r.open("s", lib.clone());
        r.add("s", &p);
        assert!(r.source("s", &p[0].id).is_ok());
        std::fs::remove_file(lib.join("a.jpg")).unwrap();
        std::os::unix::fs::symlink(&secret, lib.join("a.jpg")).unwrap();
        assert_eq!(code(r.source("s", &p[0].id)), FsErrorCode::UnknownPhoto);
        assert!(r.open_file(&r.all("s").unwrap()[0]).is_err());
    }
}
