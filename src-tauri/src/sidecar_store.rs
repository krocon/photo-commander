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
use crate::model::{BatchOpMode, EditOpTemplate, ItemState, PhotoSidecar, PhotoTagsPatch};
use crate::paths;
use crate::presets;
use crate::scan;
use crate::sidecar::{
    self, EditOp, FOLDER_INDEX_NAME, FolderIndex, MAX_FILE_BYTES, PhotoSidecarFile, SidecarKind,
    SidecarTags,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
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
        Self::for_item(photo_path, item_id, None)
    }

    /// Target for a base photo (`variant: None`) or a development variant (`variant: Some("01")`).
    pub fn for_item(
        photo_path: PathBuf,
        item_id: String,
        variant: Option<&str>,
    ) -> Result<Self, FsError> {
        let name = photo_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
            .to_owned();
        if let Some(v) = variant
            && !sidecar::is_valid_variant_id(v)
        {
            return Err(FsError::new(
                FsErrorCode::UnknownVariant,
                "invalid variant id",
                None,
            ));
        }
        let sidecar_path = photo_path.with_file_name(sidecar::sidecar_filename(&name, variant));
        Ok(Self {
            photo_path,
            item_id,
            index_key: sidecar::index_key(&name, variant),
            sidecar_path,
        })
    }
}

/// Creates a new development variant (`<photo>.<nn>.json`), optionally copying `ops` and `tags`
/// from an existing base or variant sidecar (`from_variant`). Never touches the original photo.
pub fn create_variant(
    locks: &FolderLocks,
    photo_path: &Path,
    from_variant: Option<&str>,
    copy_from: bool,
    label: Option<String>,
    guard: &LinkGuard,
) -> Result<(String, PhotoSidecarFile), FsError> {
    let label = sidecar::validate_label(label)?;
    let photo_name = photo_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
        .to_owned();
    let dir = photo_path
        .parent()
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?;
    let index_path = dir.join(FOLDER_INDEX_NAME);
    check_sidecar_target(&index_path, guard)?;

    let dir_lock = locks.for_dir(dir);
    let _guard_lock = lock(&dir_lock);

    // Find all existing `<photo>.<nn>.json` variants in this folder.
    let mut existing = Vec::new();
    for entry in fs::read_dir(dir)
        .map_err(|e| FsError::from_io(&e, dir))?
        .flatten()
    {
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if let Some(SidecarKind::Variant {
            photo_name: p,
            variant,
        }) = sidecar::sidecar_kind(name)
            && p == photo_name
        {
            existing.push(variant);
        }
    }
    let nn = sidecar::next_variant_id(&existing)?;
    let sc_name = sidecar::sidecar_filename(&photo_name, Some(&nn));
    let sc_path = dir.join(&sc_name);
    check_sidecar_target(&sc_path, guard)?;
    if fs::symlink_metadata(&sc_path).is_ok() {
        return Err(FsError::new(
            FsErrorCode::VariantExists,
            "variant sidecar already exists",
            Some(&sc_path),
        ));
    }

    let now = sidecar::now_iso8601_utc();
    let (existing_index, _) = read_folder_index(dir, guard);
    let mut index = existing_index.unwrap_or_else(FolderIndex::new);
    index.schema = Some(sidecar::FOLDER_INDEX_SCHEMA.into());

    let mut sc = PhotoSidecarFile::new(photo_name.clone(), Some(nn.clone()));
    sc.label = label.clone();
    sc.updated_at = Some(now.clone());

    if copy_from {
        let src_sc_path = dir.join(sidecar::sidecar_filename(&photo_name, from_variant));
        let src_sc = match read_sidecar(&src_sc_path, guard) {
            Ok(s) => s,
            Err(e) if e.code == FsErrorCode::OutsideLibrary => return Err(e),
            Err(_) => None,
        };
        let src_idx_key = sidecar::index_key(&photo_name, from_variant);
        let src_idx_tags = index.items.get(&src_idx_key).map(|i| i.to_photo_tags());
        let src_sc_tags = src_sc
            .as_ref()
            .and_then(|s| s.tags.as_ref())
            .map(|t| t.to_photo_tags());
        let copied_tags = sidecar::reconcile_tags(src_idx_tags.as_ref(), src_sc_tags.as_ref());
        if !copied_tags.is_empty() {
            let mut stamped = copied_tags;
            stamped.updated_at = Some(now.clone());
            sc.tags = Some(SidecarTags::from_photo_tags(&stamped, Default::default()));
        }
        if let Some(src) = src_sc {
            sc.ops = src.ops;
        }
    }

    let bytes = sidecar::to_pretty_json(&sc)?;
    write_sidecar_bytes(&sc_path, &bytes, guard)?;

    // Mirror variant label and copied tags into `.photo-commander.json`.
    let mut item = index.items.remove(&sc_name).unwrap_or_default();
    item.label = label;
    if let Some(tags) = &sc.tags {
        item.apply_tags(&tags.to_photo_tags());
    } else if item.label.is_some() {
        item.updated_at = Some(now);
    }
    if !item.is_removable() {
        index.items.insert(sc_name, item);
        let idx_bytes = sidecar::to_pretty_json(&index)?;
        write_sidecar_bytes(&index_path, &idx_bytes, guard)?;
    }

    Ok((nn, sc))
}

/// Updates the human-readable `label` of an existing variant in both `<photo>.<nn>.json` and
/// `.photo-commander.json`.
pub fn rename_variant(
    locks: &FolderLocks,
    photo_path: &Path,
    variant: &str,
    item_id: &str,
    label: Option<String>,
    guard: &LinkGuard,
) -> Result<ItemState, FsError> {
    if !sidecar::is_valid_variant_id(variant) {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "invalid variant id",
            None,
        ));
    }
    let label = sidecar::validate_label(label)?;
    let photo_name = photo_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
        .to_owned();
    let dir = photo_path
        .parent()
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?;
    let sc_name = sidecar::sidecar_filename(&photo_name, Some(variant));
    let sc_path = dir.join(&sc_name);
    let index_path = dir.join(FOLDER_INDEX_NAME);
    check_sidecar_target(&sc_path, guard)?;
    check_sidecar_target(&index_path, guard)?;

    let dir_lock = locks.for_dir(dir);
    let _guard_lock = lock(&dir_lock);

    let Some(mut sc) = read_sidecar(&sc_path, guard)? else {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "variant sidecar does not exist",
            Some(&sc_path),
        ));
    };
    let now = sidecar::now_iso8601_utc();
    sc.label = label.clone();
    sc.updated_at = Some(now.clone());
    let sc_bytes = sidecar::to_pretty_json(&sc)?;
    write_sidecar_bytes(&sc_path, &sc_bytes, guard)?;

    let (existing_index, _) = read_folder_index(dir, guard);
    let mut index = existing_index.unwrap_or_else(FolderIndex::new);
    index.schema = Some(sidecar::FOLDER_INDEX_SCHEMA.into());
    let idx_tags = index.items.get(&sc_name).map(|i| i.to_photo_tags());
    let sc_tags = sc.tags.as_ref().map(|t| t.to_photo_tags());
    let effective_tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags.as_ref());

    let mut item = index.items.remove(&sc_name).unwrap_or_default();
    item.label = label.clone();
    if !effective_tags.is_empty() {
        item.apply_tags(&effective_tags);
    } else if item.label.is_some() {
        item.updated_at = Some(now);
    }
    if !item.is_removable() {
        index.items.insert(sc_name, item);
    }
    if index.is_empty() {
        remove_sidecar_file(&index_path, guard)?;
    } else {
        let idx_bytes = sidecar::to_pretty_json(&index)?;
        write_sidecar_bytes(&index_path, &idx_bytes, guard)?;
    }

    Ok(ItemState {
        id: item_id.to_owned(),
        tags: effective_tags,
        edit_hash: sc.edit_hash(),
        op_count: sc.active_op_count(),
        variant_label: label,
    })
}

/// Deletes ONLY a variant sidecar file (`<photo>.<nn>.json`) and cleans its entry from
/// `.photo-commander.json`. Refuses base photos, non-variant paths and symlinks unconditionally.
pub fn delete_variant(
    locks: &FolderLocks,
    photo_path: &Path,
    variant: &str,
    guard: &LinkGuard,
) -> Result<(), FsError> {
    if !sidecar::is_valid_variant_id(variant) {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "invalid variant id",
            None,
        ));
    }
    let photo_name = photo_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
        .to_owned();
    let dir = photo_path
        .parent()
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?;
    let sc_name = sidecar::sidecar_filename(&photo_name, Some(variant));
    if !matches!(
        sidecar::sidecar_kind(&sc_name),
        Some(SidecarKind::Variant { .. })
    ) {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "refusing to delete non-variant file",
            None,
        ));
    }
    let sc_path = dir.join(&sc_name);
    let index_path = dir.join(FOLDER_INDEX_NAME);
    check_sidecar_target(&sc_path, guard)?;
    check_sidecar_target(&index_path, guard)?;

    let dir_lock = locks.for_dir(dir);
    let _guard_lock = lock(&dir_lock);

    match fs::symlink_metadata(&sc_path) {
        Ok(m) if m.is_file() => {}
        Ok(_) => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "refusing to delete non-regular variant file",
                Some(&sc_path),
            ));
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(FsError::new(
                FsErrorCode::UnknownVariant,
                "variant sidecar does not exist",
                Some(&sc_path),
            ));
        }
        Err(e) => return Err(FsError::from_io(&e, &sc_path)),
    }

    remove_sidecar_file(&sc_path, guard)?;

    if let (Some(mut index), _) = read_folder_index(dir, guard)
        && index.items.remove(&sc_name).is_some()
    {
        if index.is_empty() {
            remove_sidecar_file(&index_path, guard)?;
        } else {
            let idx_bytes = sidecar::to_pretty_json(&index)?;
            write_sidecar_bytes(&index_path, &idx_bytes, guard)?;
        }
    }
    Ok(())
}

/// Reads the full reconciled [`PhotoSidecar`] (tags from hybrid sync + ordered edit `ops`) for a
/// base photo (`variant: None`) or development variant (`variant: Some("01")`). Read-only.
pub fn get_sidecar(
    photo_path: &Path,
    variant: Option<&str>,
    guard: &LinkGuard,
) -> Result<PhotoSidecar, FsError> {
    if let Some(v) = variant
        && !sidecar::is_valid_variant_id(v)
    {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "invalid variant id",
            None,
        ));
    }
    let photo_name = photo_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
        .to_owned();
    let dir = photo_path
        .parent()
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?;
    let sc_name = sidecar::sidecar_filename(&photo_name, variant);
    let sc_path = dir.join(&sc_name);
    let idx_key = sidecar::index_key(&photo_name, variant);

    let (index, _) = read_folder_index(dir, guard);
    let idx_item = index.as_ref().and_then(|i| i.items.get(&idx_key));
    let sc = match read_sidecar(&sc_path, guard) {
        Ok(s) => s,
        Err(e) if e.code == FsErrorCode::OutsideLibrary => return Err(e),
        Err(e) => return Err(e),
    };

    if variant.is_some() && sc.is_none() {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "variant sidecar does not exist",
            Some(&sc_path),
        ));
    }

    let idx_tags = idx_item.map(|i| i.to_photo_tags());
    let sc_tags = sc
        .as_ref()
        .and_then(|s| s.tags.as_ref())
        .map(|t| t.to_photo_tags());
    let tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags.as_ref());

    match sc {
        Some(file) => {
            let edit_hash = file.edit_hash();
            let label = file
                .label
                .or_else(|| idx_item.and_then(|i| i.label.clone()));
            Ok(PhotoSidecar {
                source: photo_name,
                variant: variant.map(str::to_owned),
                label,
                tags,
                ops: file.ops,
                edit_hash,
                updated_at: file.updated_at,
            })
        }
        None => Ok(PhotoSidecar {
            source: photo_name,
            variant: None,
            label: None,
            tags,
            ops: Vec::new(),
            edit_hash: None,
            updated_at: idx_item.and_then(|i| i.updated_at.clone()),
        }),
    }
}

/// Validates and saves `ops` (and optional `label` for variants) atomically for a photo or
/// development variant (A48, A50, A51, A61).
///
/// - Validates all known ops via `image::edit::ops::parse_ops` (unknown future ops pass through).
/// - Mirrors current reconciled tags into the sidecar file.
/// - For a base photo (`variant: None`): if `ops` is empty and no preserved `extra` fields exist,
///   deletes the empty `<photo>.json` while keeping tags intact in `.photo-commander.json` (A61).
/// - Never touches the original photo.
pub fn save_sidecar(
    locks: &FolderLocks,
    photo_path: &Path,
    variant: Option<&str>,
    ops: Vec<EditOp>,
    label: Option<String>,
    guard: &LinkGuard,
) -> Result<PhotoSidecar, FsError> {
    if let Some(v) = variant
        && !sidecar::is_valid_variant_id(v)
    {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "invalid variant id",
            None,
        ));
    }
    // Strict validation of every known op (unknown ops pass through for forward compatibility).
    let _ = crate::image::edit::ops::parse_ops(&ops)?;
    let validated_label = match label {
        Some(raw) => Some(sidecar::validate_label(Some(raw))?),
        None => None,
    };

    let photo_name = photo_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
        .to_owned();
    let dir = photo_path
        .parent()
        .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "photo has no folder", None))?;
    let sc_name = sidecar::sidecar_filename(&photo_name, variant);
    let sc_path = dir.join(&sc_name);
    let index_path = dir.join(FOLDER_INDEX_NAME);
    let idx_key = sidecar::index_key(&photo_name, variant);
    check_sidecar_target(&sc_path, guard)?;
    check_sidecar_target(&index_path, guard)?;

    let dir_lock = locks.for_dir(dir);
    let _guard_lock = lock(&dir_lock);

    let (existing_index, _) = read_folder_index(dir, guard);
    let existing_sc = match read_sidecar(&sc_path, guard) {
        Ok(s) => s,
        Err(e) if e.code == FsErrorCode::OutsideLibrary => return Err(e),
        Err(_) => None,
    };
    if variant.is_some() && existing_sc.is_none() {
        return Err(FsError::new(
            FsErrorCode::UnknownVariant,
            "variant sidecar does not exist",
            Some(&sc_path),
        ));
    }

    let idx_tags = existing_index
        .as_ref()
        .and_then(|i| i.items.get(&idx_key))
        .map(|it| it.to_photo_tags());
    let sc_tags = existing_sc
        .as_ref()
        .and_then(|s| s.tags.as_ref())
        .map(|t| t.to_photo_tags());
    let effective_tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags.as_ref());
    let now = sidecar::now_iso8601_utc();

    let mut sc = existing_sc
        .unwrap_or_else(|| PhotoSidecarFile::new(photo_name.clone(), variant.map(str::to_owned)));
    sc.schema = Some(sidecar::SIDECAR_SCHEMA.into());
    sc.source = photo_name.clone();
    sc.variant = variant.map(str::to_owned);
    if let Some(new_label) = validated_label {
        sc.label = if variant.is_some() { new_label } else { None };
    }
    let tag_extra = sc.tags.take().map(|t| t.extra).unwrap_or_default();
    let mirrored_tags = SidecarTags::from_photo_tags(&effective_tags, tag_extra);
    sc.tags = if mirrored_tags.is_empty() {
        None
    } else {
        Some(mirrored_tags)
    };
    sc.ops = ops;
    sc.updated_at = Some(now.clone());

    let edit_hash = sc.edit_hash();

    // Base sidecar cleanup (A61): remove `<photo>.json` when no ops and no unknown extra fields remain.
    if variant.is_none() && sc.ops.is_empty() && sc.extra.is_empty() {
        remove_sidecar_file(&sc_path, guard)?;
        return Ok(PhotoSidecar {
            source: photo_name,
            variant: None,
            label: None,
            tags: effective_tags,
            ops: Vec::new(),
            edit_hash: None,
            updated_at: Some(now),
        });
    }

    let bytes = sidecar::to_pretty_json(&sc)?;
    write_sidecar_bytes(&sc_path, &bytes, guard)?;

    // If a variant's label changed, mirror it into `.photo-commander.json`.
    if variant.is_some() {
        let mut index = existing_index.unwrap_or_else(FolderIndex::new);
        index.schema = Some(sidecar::FOLDER_INDEX_SCHEMA.into());
        let mut item = index.items.remove(&idx_key).unwrap_or_default();
        let label_changed = item.label != sc.label;
        if label_changed {
            item.label = sc.label.clone();
            if !effective_tags.is_empty() {
                item.apply_tags(&effective_tags);
            } else if item.label.is_some() {
                item.updated_at = Some(now.clone());
            }
            if !item.is_removable() {
                index.items.insert(idx_key, item);
            }
            if index.is_empty() {
                remove_sidecar_file(&index_path, guard)?;
            } else {
                let idx_bytes = sidecar::to_pretty_json(&index)?;
                write_sidecar_bytes(&index_path, &idx_bytes, guard)?;
            }
        }
    }

    Ok(PhotoSidecar {
        source: photo_name,
        variant: variant.map(str::to_owned),
        label: sc.label,
        tags: effective_tags,
        ops: sc.ops,
        edit_hash,
        updated_at: Some(now),
    })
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

/// Target of a `batch_apply_ops` update (base photo or development variant).
#[derive(Debug, Clone)]
pub struct BatchTarget {
    pub photo_path: PathBuf,
    pub item_id: String,
    pub variant: Option<String>,
}

fn fresh_op_id(used: &mut HashSet<String>) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    loop {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0u128, |d| d.as_nanos());
        let seed = format!("{seq}:{nanos}:{}", std::process::id());
        let id = format!("op_{}", &paths::short_hash(seed.as_bytes())[..8]);
        if used.insert(id.clone()) {
            return id;
        }
    }
}

fn make_op(template: &EditOpTemplate, used_ids: &mut HashSet<String>) -> EditOp {
    EditOp {
        id: fresh_op_id(used_ids),
        op: template.op.clone(),
        enabled: template.enabled,
        label: template.label.clone(),
        params: template.params.clone(),
        extra: BTreeMap::new(),
    }
}

fn merge_ops(
    existing: Vec<EditOp>,
    templates: &[EditOpTemplate],
    mode: BatchOpMode,
) -> Vec<EditOp> {
    let mut used_ids: HashSet<String> = existing.iter().map(|op| op.id.clone()).collect();
    match mode {
        BatchOpMode::Append => {
            let mut ops = existing;
            for t in templates {
                ops.push(make_op(t, &mut used_ids));
            }
            ops
        }
        BatchOpMode::ReplaceTypes => {
            let mut ops = existing;
            let original_len = ops.len();
            let mut replaced = vec![false; original_len];
            for t in templates {
                let found = (0..original_len)
                    .rev()
                    .find(|&i| !replaced[i] && ops[i].op == t.op);
                let next = make_op(t, &mut used_ids);
                if let Some(pos) = found {
                    ops[pos] = next;
                    replaced[pos] = true;
                } else {
                    ops.push(next);
                }
            }
            ops
        }
        BatchOpMode::ReplaceAll => {
            let preserved_unknown: Vec<EditOp> = existing
                .into_iter()
                .filter(|op| !crate::image::edit::is_known_op(&op.op))
                .collect();
            let mut ops = Vec::with_capacity(templates.len() + preserved_unknown.len());
            for t in templates {
                ops.push(make_op(t, &mut used_ids));
            }
            ops.extend(preserved_unknown);
            ops
        }
    }
}

/// Applies edit `templates` to a batch of base photos and/or development variants according to
/// `mode`, serialised per folder (A48, A51, A58, A61, E32).
///
/// - Validates every template up front via `image::edit::ops::parse_ops`.
/// - Mirrors reconciled tags into every written sidecar file.
/// - Cleans up an empty base sidecar `<photo>.json` when `ReplaceAll` with empty templates leaves
///   no ops or unknown extra fields (A61).
/// - Never touches original photos.
pub fn batch_apply_ops(
    locks: &FolderLocks,
    targets: &[BatchTarget],
    templates: &[EditOpTemplate],
    mode: BatchOpMode,
    guard: &LinkGuard,
) -> Result<Vec<ItemState>, FsError> {
    presets::validate_op_templates(templates)?;
    let normalized_templates: Vec<EditOpTemplate> = templates
        .iter()
        .map(|t| {
            Ok(EditOpTemplate {
                op: t.op.clone(),
                enabled: t.enabled,
                label: sidecar::validate_label(t.label.clone())?,
                params: t.params.clone(),
            })
        })
        .collect::<Result<_, FsError>>()?;

    if targets.is_empty() {
        return Ok(Vec::new());
    }

    // Group target indices by parent folder while preserving caller order in the output.
    let mut groups: Vec<(PathBuf, Vec<usize>)> = Vec::new();
    let mut dir_pos: HashMap<PathBuf, usize> = HashMap::new();
    for (idx, t) in targets.iter().enumerate() {
        if let Some(v) = t.variant.as_deref()
            && !sidecar::is_valid_variant_id(v)
        {
            return Err(FsError::new(
                FsErrorCode::UnknownVariant,
                "invalid variant id",
                None,
            ));
        }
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
        let dir_lock = locks.for_dir(&dir);
        let _guard_lock = lock(&dir_lock);

        let (existing_index, _) = read_folder_index(&dir, guard);

        for idx in indices {
            let target = &targets[idx];
            let photo_name = target
                .photo_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| FsError::new(FsErrorCode::InvalidPath, "invalid photo name", None))?
                .to_owned();
            let variant = target.variant.as_deref();
            let sc_name = sidecar::sidecar_filename(&photo_name, variant);
            let sc_path = dir.join(&sc_name);
            let idx_key = sidecar::index_key(&photo_name, variant);
            check_sidecar_target(&sc_path, guard)?;

            let existing_sc = match read_sidecar(&sc_path, guard) {
                Ok(s) => s,
                Err(e) if e.code == FsErrorCode::OutsideLibrary => return Err(e),
                Err(_) => None,
            };
            if variant.is_some() && existing_sc.is_none() {
                return Err(FsError::new(
                    FsErrorCode::UnknownVariant,
                    "variant sidecar does not exist",
                    Some(&sc_path),
                ));
            }

            let idx_item = existing_index.as_ref().and_then(|i| i.items.get(&idx_key));
            let idx_tags = idx_item.map(|it| it.to_photo_tags());
            let sc_tags = existing_sc
                .as_ref()
                .and_then(|s| s.tags.as_ref())
                .map(|t| t.to_photo_tags());
            let effective_tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags.as_ref());

            let mut sc = existing_sc.unwrap_or_else(|| {
                PhotoSidecarFile::new(photo_name.clone(), variant.map(str::to_owned))
            });
            sc.schema = Some(sidecar::SIDECAR_SCHEMA.into());
            sc.source = photo_name;
            sc.variant = variant.map(str::to_owned);
            let tag_extra = sc.tags.take().map(|t| t.extra).unwrap_or_default();
            let mirrored_tags = SidecarTags::from_photo_tags(&effective_tags, tag_extra);
            sc.tags = if mirrored_tags.is_empty() {
                None
            } else {
                Some(mirrored_tags)
            };
            let existing_ops = std::mem::take(&mut sc.ops);
            sc.ops = merge_ops(existing_ops, &normalized_templates, mode);
            sc.updated_at = Some(now.clone());

            let edit_hash = sc.edit_hash();
            let op_count = sc.active_op_count();
            let variant_label = sc
                .label
                .clone()
                .or_else(|| idx_item.and_then(|i| i.label.clone()));

            if variant.is_none() && sc.ops.is_empty() && sc.extra.is_empty() {
                remove_sidecar_file(&sc_path, guard)?;
            } else {
                let bytes = sidecar::to_pretty_json(&sc)?;
                write_sidecar_bytes(&sc_path, &bytes, guard)?;
            }

            results[idx] = Some(ItemState {
                id: target.item_id.clone(),
                tags: effective_tags,
                edit_hash,
                op_count,
                variant_label,
            });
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

    #[test]
    fn variant_lifecycle_never_reuses_deleted_numbers_or_touches_original() {
        let (_tmp, lib, guard) = setup(&["DSC01510.ARW"]);
        let locks = FolderLocks::default();
        let photo = lib.join("DSC01510.ARW");

        // Create 01
        let (v1, sc1) =
            create_variant(&locks, &photo, None, false, Some("S/W 16:9".into()), &guard).unwrap();
        assert_eq!(v1, "01");
        assert_eq!(sc1.label.as_deref(), Some("S/W 16:9"));
        assert!(lib.join("DSC01510.ARW.01.json").is_file());
        assert!(lib.join(FOLDER_INDEX_NAME).is_file());

        // Tag 01, then duplicate 01 -> 02 inherits tags
        let v1_id = scan::variant_id(&photo, "01");
        let t1 = TagTarget::for_item(photo.clone(), v1_id.clone(), Some("01")).unwrap();
        set_tags(
            &locks,
            &[t1],
            &PhotoTagsPatch {
                rating: Some(5),
                color: Some(Some(ColorLabel::Blue)),
                rejected: None,
            },
            &guard,
        )
        .unwrap();

        let (v2, sc2) = create_variant(
            &locks,
            &photo,
            Some("01"),
            true,
            Some("Warm".into()),
            &guard,
        )
        .unwrap();
        assert_eq!(v2, "02");
        assert_eq!(sc2.tags.as_ref().unwrap().rating, 5);
        assert_eq!(sc2.tags.as_ref().unwrap().color, Some(ColorLabel::Blue));

        // Rename 01
        let renamed =
            rename_variant(&locks, &photo, "01", &v1_id, Some("Mono".into()), &guard).unwrap();
        assert_eq!(renamed.variant_label.as_deref(), Some("Mono"));
        assert_eq!(renamed.tags.rating, 5);

        // Delete 01 -> next created variant is 03 (max + 1, not 01!)
        delete_variant(&locks, &photo, "01", &guard).unwrap();
        assert!(!lib.join("DSC01510.ARW.01.json").exists());
        let (v3, _) = create_variant(&locks, &photo, None, false, None, &guard).unwrap();
        assert_eq!(v3, "03");

        // Deleting a non-variant id fails hard
        assert_eq!(
            delete_variant(&locks, &photo, "", &guard).unwrap_err().code,
            FsErrorCode::UnknownVariant
        );
        assert_eq!(
            delete_variant(&locks, &photo, "99", &guard)
                .unwrap_err()
                .code,
            FsErrorCode::UnknownVariant
        );

        // Original is completely untouched
        assert_eq!(fs::read(&photo).unwrap(), b"original-photo-bytes");
    }
}
