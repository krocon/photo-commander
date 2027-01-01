//! Controlled sidecar I/O inside photo folders (A46, A48, A51, A61).
//!
//! This module is one of the strictly whitelisted photo-folder writers audited by
//! `write_guard.rs`. It may ONLY read, atomically write, or clean up:
//! - `.photo-commander.json` (per-folder tag & variant index)
//! - `<photo>.json` (base photo sidecar)
//! - `<photo>.<nn>.json` (variant sidecar)
//!
//! Every target path is verified against [`LinkGuard`], symlink targets are rejected, and any file
//! whose extension matches [`crate::model::PhotoFormat::from_ext`] is refused unconditionally so
//! original photos can never be touched.

use crate::error::{FsError, FsErrorCode};
use crate::folders::LinkGuard;
use crate::fs_atomic::write_atomic;
use crate::listener::lock;
use crate::model::{ItemState, PhotoTagsPatch};
use crate::paths;
use crate::scan;
use crate::sidecar::{
    self, FOLDER_INDEX_NAME, FolderIndex, MAX_FILE_BYTES, PhotoSidecarFile, SidecarTags,
};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Per-folder lock table serialising concurrent sidecar writes within the same folder (A51).
#[derive(Default)]
pub struct FolderLocks {
    locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl FolderLocks {
    pub fn for_dir(&self, dir: &Path) -> Arc<Mutex<()>> {
        let key = paths::real(dir);
        let mut map = lock(&self.locks);
        map.entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

/// Validates that `path` is a safe sidecar target inside an allowed photo root.
/// Refuses original photo extensions, symlinks, paths outside `guard` and unknown file names.
pub fn check_sidecar_target(path: &Path, guard: &LinkGuard) -> Result<(), FsError> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "sidecar has no valid file name",
            Some(path),
        ));
    };
    // Hard original-protection invariant (A46): never allow a photo file extension.
    if scan::format_of(name).is_some() {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "refusing to write to a photo file",
            Some(path),
        ));
    }
    let allowed_name = name == FOLDER_INDEX_NAME || sidecar::sidecar_kind(name).is_some();
    if !allowed_name {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "not a valid sidecar file name",
            Some(path),
        ));
    }
    let Some(parent) = path.parent() else {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "sidecar has no parent folder",
            Some(path),
        ));
    };
    let parent_meta = fs::symlink_metadata(parent).map_err(|e| FsError::from_io(&e, parent))?;
    if !parent_meta.is_dir() {
        return Err(FsError::new(
            FsErrorCode::NotADirectory,
            "sidecar parent is not a real folder",
            Some(parent),
        ));
    }
    if !guard.allows(parent) {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "sidecar parent is outside allowed roots",
            Some(parent),
        ));
    }
    // Never write through or delete a symlink.
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_symlink() => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "refusing to write through a symbolic link",
                Some(path),
            ));
        }
        Ok(m) if !m.is_file() => {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                "sidecar target is not a regular file",
                Some(path),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(FsError::from_io(&e, path)),
    }
    if !guard.contains(&paths::real(path)) {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "resolved sidecar target is outside allowed roots",
            Some(path),
        ));
    }
    Ok(())
}

/// Reads a bounded UTF-8 text file if it is a regular file inside `guard`.
fn read_bounded(path: &Path, guard: &LinkGuard) -> Result<Option<String>, FsError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(FsError::from_io(&e, path)),
    };
    if meta.is_symlink() || !meta.is_file() {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "sidecar is not a regular file",
            Some(path),
        ));
    }
    if !guard.allows(path) {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "sidecar is outside allowed roots",
            Some(path),
        ));
    }
    let file = fs::File::open(path).map_err(|e| FsError::from_io(&e, path))?;
    let mut buf = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| FsError::from_io(&e, path))?;
    if buf.len() as u64 > MAX_FILE_BYTES {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "sidecar file exceeds size limit",
            Some(path),
        ));
    }
    let text = String::from_utf8(buf).map_err(|_| {
        FsError::new(
            FsErrorCode::InvalidSidecar,
            "sidecar file is not valid UTF-8",
            Some(path),
        )
    })?;
    Ok(Some(text))
}

/// Reads `.photo-commander.json` for a folder. Never panics on corrupt JSON; returns `(None, Some(warning))`
/// without modifying the file on disk.
pub fn read_folder_index(dir: &Path, guard: &LinkGuard) -> (Option<FolderIndex>, Option<String>) {
    let path = dir.join(FOLDER_INDEX_NAME);
    match read_bounded(&path, guard) {
        Ok(None) => (None, None),
        Ok(Some(text)) => match sidecar::parse_folder_index(&text) {
            Ok(index) => (Some(index), None),
            Err(e) => (None, Some(e.message)),
        },
        Err(e) => (None, Some(e.message)),
    }
}

/// Reads a single `<photo>.json` or `<photo>.<nn>.json` sidecar strictly.
pub fn read_sidecar(path: &Path, guard: &LinkGuard) -> Result<Option<PhotoSidecarFile>, FsError> {
    let Some(text) = read_bounded(path, guard)? else {
        return Ok(None);
    };
    sidecar::parse_sidecar(&text).map(Some)
}

/// Lenient reader for scanning: corrupt sidecars produce a warning instead of failing the scan.
pub fn read_sidecar_lenient(
    path: &Path,
    guard: &LinkGuard,
) -> (Option<PhotoSidecarFile>, Option<String>) {
    match read_sidecar(path, guard) {
        Ok(s) => (s, None),
        Err(e) => (None, Some(e.message)),
    }
}

/// Writes a validated sidecar or folder-index file atomically.
pub fn write_sidecar_bytes(path: &Path, bytes: &[u8], guard: &LinkGuard) -> Result<(), FsError> {
    check_sidecar_target(path, guard)?;
    write_atomic(path, bytes).map_err(|e| FsError::from_io(&e, path))
}

/// Removes an empty/obsolete sidecar or folder index after validating it is not a photo or symlink.
pub fn remove_sidecar_file(path: &Path, guard: &LinkGuard) -> Result<(), FsError> {
    check_sidecar_target(path, guard)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(FsError::from_io(&e, path)),
    }
}

/// Target of a tag update: photo file path, stable item id, index key and optional sidecar path.
#[derive(Debug, Clone)]
pub struct TagTarget {
    pub photo_path: PathBuf,
    pub item_id: String,
    /// Key inside `.photo-commander.json` (`<photo>` for base, `<photo>.<nn>.json` for variant).
    pub index_key: String,
    /// Path to `<photo>.json` (base) or `<photo>.<nn>.json` (variant).
    pub sidecar_path: PathBuf,
}

impl TagTarget {
    /// Target for a base photo (no variant).
    pub fn base(photo_path: PathBuf, item_id: String) -> Result<Self, FsError> {
        let name = photo_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
            .to_owned();
        let sidecar_path = photo_path.with_file_name(format!("{name}.json"));
        Ok(Self {
            photo_path,
            item_id,
            index_key: name,
            sidecar_path,
        })
    }
}

/// Applies `patch` to one or more items, serialised per folder (A48, A51, A61).
///
/// - Always updates `.photo-commander.json` atomically (and deletes it when completely empty).
/// - If a sidecar file (`<photo>.json` or `<photo>.<nn>.json`) ALREADY exists, mirrors the
///   updated `tags` block with the same UTC `updatedAt` (leaving `ops` and unknown fields intact).
/// - Never creates a new `<photo>.json` for an unedited base photo.
pub fn set_tags(
    locks: &FolderLocks,
    targets: &[TagTarget],
    patch: &PhotoTagsPatch,
    guard: &LinkGuard,
) -> Result<Vec<ItemState>, FsError> {
    if let Some(r) = patch.rating
        && r > sidecar::MAX_RATING
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("rating must be between 0 and {}", sidecar::MAX_RATING),
            None,
        ));
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    // Group target indices by parent directory while preserving deterministic output order.
    let mut groups: Vec<(PathBuf, Vec<usize>)> = Vec::new();
    let mut dir_pos: HashMap<PathBuf, usize> = HashMap::new();
    for (idx, t) in targets.iter().enumerate() {
        let dir = t
            .photo_path
            .parent()
            .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?
            .to_path_buf();
        let pos = match dir_pos.get(&dir) {
            Some(&p) => p,
            None => {
                let p = groups.len();
                dir_pos.insert(dir.clone(), p);
                groups.push((dir, Vec::new()));
                p
            }
        };
        groups[pos].1.push(idx);
    }

    let now = sidecar::now_iso8601_utc();
    let mut results: Vec<Option<ItemState>> = vec![None; targets.len()];

    for (dir, indices) in groups {
        let index_path = dir.join(FOLDER_INDEX_NAME);
        check_sidecar_target(&index_path, guard)?;
        let dir_lock = locks.for_dir(&dir);
        let _guard_lock = lock(&dir_lock);

        let (existing_index, _) = read_folder_index(&dir, guard);
        let mut index = existing_index.unwrap_or_else(FolderIndex::new);
        index.schema = Some(sidecar::FOLDER_INDEX_SCHEMA.into());

        for idx in indices {
            let target = &targets[idx];
            let existing_sidecar = match read_sidecar(&target.sidecar_path, guard) {
                Ok(s) => s,
                Err(e) if e.code == FsErrorCode::OutsideLibrary => return Err(e),
                Err(_) => None,
            };

            let index_tags = index
                .items
                .get(&target.index_key)
                .map(|it| it.to_photo_tags());
            let sidecar_tags = existing_sidecar
                .as_ref()
                .and_then(|s| s.tags.as_ref())
                .map(|t| t.to_photo_tags());
            let current_tags = sidecar::reconcile_tags(index_tags.as_ref(), sidecar_tags.as_ref());
            let next_tags = sidecar::apply_patch(&current_tags, patch, &now)?;

            // Update folder index entry (or prune if empty and no label/extra).
            let mut item = index.items.remove(&target.index_key).unwrap_or_default();
            if item.label.is_none()
                && let Some(label) = existing_sidecar.as_ref().and_then(|s| s.label.clone())
            {
                item.label = Some(label);
            }
            item.apply_tags(&next_tags);
            if !item.is_removable() {
                index.items.insert(target.index_key.clone(), item.clone());
            }

            // Mirror tags into existing sidecar file (never create a new one for tagging alone).
            let (edit_hash, op_count, variant_label) = if let Some(mut sc) = existing_sidecar {
                let extra = sc.tags.take().map(|t| t.extra).unwrap_or_default();
                let next_sc_tags = SidecarTags::from_photo_tags(&next_tags, extra);
                sc.tags = if next_sc_tags.is_empty() {
                    None
                } else {
                    Some(next_sc_tags)
                };
                sc.updated_at = Some(now.clone());
                let bytes = sidecar::to_pretty_json(&sc)?;
                write_sidecar_bytes(&target.sidecar_path, &bytes, guard)?;
                (
                    sc.edit_hash(),
                    sc.active_op_count(),
                    sc.label.or(item.label),
                )
            } else {
                (None, 0, item.label)
            };

            let returned_tags = if next_tags.is_empty() {
                crate::model::PhotoTags::default()
            } else {
                next_tags
            };
            results[idx] = Some(ItemState {
                id: target.item_id.clone(),
                tags: returned_tags,
                edit_hash,
                op_count,
                variant_label,
            });
        }

        if index.is_empty() {
            remove_sidecar_file(&index_path, guard)?;
        } else {
            let bytes = sidecar::to_pretty_json(&index)?;
            write_sidecar_bytes(&index_path, &bytes, guard)?;
        }
    }

    Ok(results.into_iter().flatten().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ColorLabel;
    use serde_json::json;

    fn setup(photos: &[&str]) -> (tempfile::TempDir, PathBuf, LinkGuard) {
        let tmp = tempfile::tempdir().unwrap();
        let lib = fs::canonicalize(tmp.path()).unwrap().join("lib");
        fs::create_dir(&lib).unwrap();
        for p in photos {
            let full = lib.join(p);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, b"original-photo-bytes").unwrap();
        }
        let guard = LinkGuard::new(vec![lib.clone()]);
        (tmp, lib, guard)
    }

    #[test]
    fn refuses_photo_extensions_and_unknown_names() {
        let (_tmp, lib, guard) = setup(&["a.jpg", "b.ARW"]);
        for bad in ["a.jpg", "b.ARW", "notes.txt", "random.json", "a.jpg.bak"] {
            let err = check_sidecar_target(&lib.join(bad), &guard).unwrap_err();
            assert_eq!(err.code, FsErrorCode::InvalidPath, "{bad}");
        }
        assert!(check_sidecar_target(&lib.join(FOLDER_INDEX_NAME), &guard).is_ok());
        assert!(check_sidecar_target(&lib.join("a.jpg.json"), &guard).is_ok());
        assert!(check_sidecar_target(&lib.join("b.ARW.01.json"), &guard).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_targets_and_outside_library() {
        use std::os::unix::fs::symlink;
        let (tmp, lib, guard) = setup(&["a.jpg"]);
        let outside = fs::canonicalize(tmp.path()).unwrap().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.json"), b"{}").unwrap();
        symlink(outside.join("secret.json"), lib.join("a.jpg.json")).unwrap();

        let err = check_sidecar_target(&lib.join("a.jpg.json"), &guard).unwrap_err();
        assert_eq!(err.code, FsErrorCode::OutsideLibrary);
        let err = check_sidecar_target(&outside.join(FOLDER_INDEX_NAME), &guard).unwrap_err();
        assert_eq!(err.code, FsErrorCode::OutsideLibrary);
    }

    #[test]
    fn tagging_writes_index_only_and_cleans_up_when_empty() {
        let (_tmp, lib, guard) = setup(&["a.jpg"]);
        let locks = FolderLocks::default();
        let photo = lib.join("a.jpg");
        let target = TagTarget::base(photo.clone(), scan::photo_id(&photo)).unwrap();

        let states = set_tags(
            &locks,
            std::slice::from_ref(&target),
            &PhotoTagsPatch {
                rating: Some(5),
                color: Some(Some(ColorLabel::Green)),
                rejected: None,
            },
            &guard,
        )
        .unwrap();
        assert_eq!(states.len(), 1);
        assert_eq!(states[0].tags.rating, 5);
        assert_eq!(states[0].tags.color, Some(ColorLabel::Green));
        assert!(lib.join(FOLDER_INDEX_NAME).is_file());
        // No individual sidecar created for unedited photo!
        assert!(!lib.join("a.jpg.json").exists());
        // Original untouched
        assert_eq!(fs::read(&photo).unwrap(), b"original-photo-bytes");

        // Reset back to default -> `.photo-commander.json` is deleted (A61)
        let cleared = set_tags(
            &locks,
            std::slice::from_ref(&target),
            &PhotoTagsPatch {
                rating: Some(0),
                color: Some(None),
                rejected: Some(false),
            },
            &guard,
        )
        .unwrap();
        assert!(cleared[0].tags.is_empty());
        assert!(!lib.join(FOLDER_INDEX_NAME).exists());
        assert_eq!(fs::read(&photo).unwrap(), b"original-photo-bytes");
    }

    #[test]
    fn tagging_mirrors_into_existing_sidecar_and_preserves_ops() {
        let (_tmp, lib, guard) = setup(&["a.jpg"]);
        let locks = FolderLocks::default();
        let photo = lib.join("a.jpg");
        let mut sc = PhotoSidecarFile::new("a.jpg".into(), None);
        sc.ops.push(sidecar::EditOp {
            id: "op_1".into(),
            op: "exposure".into(),
            enabled: true,
            label: None,
            params: json!({ "ev": 0.5 }),
            extra: Default::default(),
        });
        let sc_path = lib.join("a.jpg.json");
        write_sidecar_bytes(&sc_path, &sidecar::to_pretty_json(&sc).unwrap(), &guard).unwrap();

        let target = TagTarget::base(photo.clone(), scan::photo_id(&photo)).unwrap();
        let states = set_tags(
            &locks,
            std::slice::from_ref(&target),
            &PhotoTagsPatch {
                rating: Some(4),
                color: Some(Some(ColorLabel::Blue)),
                rejected: Some(false),
            },
            &guard,
        )
        .unwrap();
        assert_eq!(states[0].op_count, 1);
        assert!(states[0].edit_hash.is_some());

        let saved_sc = read_sidecar(&sc_path, &guard).unwrap().unwrap();
        assert_eq!(saved_sc.ops.len(), 1);
        assert_eq!(saved_sc.tags.as_ref().unwrap().rating, 4);
        assert_eq!(
            saved_sc.tags.as_ref().unwrap().color,
            Some(ColorLabel::Blue)
        );
        let (idx, _) = read_folder_index(&lib, &guard);
        assert_eq!(
            saved_sc.tags.as_ref().unwrap().updated_at,
            idx.unwrap().items["a.jpg"].updated_at
        );

        // Clearing tags removes tags from both index and sidecar without losing ops
        set_tags(
            &locks,
            &[target],
            &PhotoTagsPatch {
                rating: Some(0),
                color: Some(None),
                rejected: Some(false),
            },
            &guard,
        )
        .unwrap();
        let saved_sc = read_sidecar(&sc_path, &guard).unwrap().unwrap();
        assert!(saved_sc.tags.is_none());
        assert_eq!(saved_sc.ops.len(), 1);
        assert!(!lib.join(FOLDER_INDEX_NAME).exists());
    }

    #[test]
    fn corrupt_folder_index_does_not_crash_read() {
        let (_tmp, lib, guard) = setup(&["a.jpg"]);
        fs::write(lib.join(FOLDER_INDEX_NAME), b"{ broken json").unwrap();
        let (idx, warn) = read_folder_index(&lib, &guard);
        assert!(idx.is_none());
        assert!(warn.is_some());
        // Still intact on disk until explicit write
        assert_eq!(
            fs::read_to_string(lib.join(FOLDER_INDEX_NAME)).unwrap(),
            "{ broken json"
        );
    }

    #[test]
    fn concurrent_tagging_in_same_folder_never_loses_updates() {
        let (_tmp, lib, guard) = setup(&["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
        let locks = Arc::new(FolderLocks::default());
        let handles: Vec<_> = ["a.jpg", "b.jpg", "c.jpg", "d.jpg"]
            .into_iter()
            .enumerate()
            .map(|(i, name)| {
                let locks = locks.clone();
                let guard = guard.clone();
                let photo = lib.join(name);
                std::thread::spawn(move || {
                    let target = TagTarget::base(photo.clone(), scan::photo_id(&photo)).unwrap();
                    for _ in 0..10 {
                        set_tags(
                            &locks,
                            std::slice::from_ref(&target),
                            &PhotoTagsPatch {
                                rating: Some((i as u8) + 1),
                                color: None,
                                rejected: None,
                            },
                            &guard,
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let (idx, warn) = read_folder_index(&lib, &guard);
        assert!(warn.is_none());
        let idx = idx.unwrap();
        assert_eq!(idx.items.len(), 4);
        assert_eq!(idx.items["a.jpg"].rating, 1);
        assert_eq!(idx.items["b.jpg"].rating, 2);
        assert_eq!(idx.items["c.jpg"].rating, 3);
        assert_eq!(idx.items["d.jpg"].rating, 4);
    }
}
