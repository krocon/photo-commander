//! Client proofing pick store under `<config>/proofing/<galleryId>.json` (`A38`, `A88`).
//!
//! Strictly writes ONLY via [`crate::fs_atomic::write_atomic`] inside `<config>/proofing/`
//! (audited by `write_guard.rs` under `OWN_FILES`). Never writes inside photo roots.

use crate::error::{FsError, FsErrorCode};
use crate::fs_atomic::{is_real_dir, write_atomic};
use crate::listener::lock;
use crate::model::{ProofingGalleryPicks, ProofingPick};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const PROOFING_DIR: &str = "proofing";
pub const PROOFING_FORMAT: &str = "photo-commander-proofing";
pub const VERSION: u32 = 1;
pub const MAX_GALLERY_ID_LEN: usize = 64;
pub const MAX_PHOTO_ID_LEN: usize = 64;
pub const MAX_COMMENT_CHARS: usize = 500;
pub const MAX_FILE_BYTES: u64 = 2 << 20;
const MAX_GALLERIES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProofingFile {
    format: String,
    version: u32,
    gallery_id: String,
    updated_at: String,
    #[serde(default)]
    picks: BTreeMap<String, ProofingPick>,
}

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Validates a proofing gallery ID strictly against `^[a-z0-9_-]{1,64}$`.
pub fn is_valid_gallery_id(id: &str) -> bool {
    (1..=MAX_GALLERY_ID_LEN).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

/// Validates a photo ID stored as a proofing pick key (no separators, no `..`, 1..=64 safe chars).
pub fn is_valid_photo_id(id: &str) -> bool {
    (1..=MAX_PHOTO_ID_LEN).contains(&id.len())
        && !id.starts_with('.')
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Validates and trims a client proofing comment (`<= 500` Unicode chars, no control chars other
/// than `\n`).
pub fn validate_comment(raw: &str) -> Result<String, FsError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_COMMENT_CHARS {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            format!("proofing comment must be at most {MAX_COMMENT_CHARS} characters"),
            None,
        ));
    }
    if trimmed.chars().any(|c| c.is_control() && c != '\n') {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "proofing comment contains invalid control characters",
            None,
        ));
    }
    Ok(trimmed.to_owned())
}

fn proofing_dir(config_dir: &Path) -> PathBuf {
    config_dir.join(PROOFING_DIR)
}

fn check_proofing_dir(dir: &Path) -> Result<(), FsError> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_symlink() => Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "proofing directory must not be a symbolic link",
            Some(dir),
        )),
        Ok(m) if !m.is_dir() => Err(FsError::new(
            FsErrorCode::NotADirectory,
            "proofing path is not a directory",
            Some(dir),
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(FsError::from_io(&e, dir)),
    }
}

fn read_gallery_file(path: &Path) -> Option<ProofingFile> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.is_symlink() || !meta.is_file() {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > MAX_FILE_BYTES {
        return None;
    }
    let text = String::from_utf8(buf).ok()?;
    let parsed: ProofingFile = serde_json::from_str(&text).ok()?;
    if parsed.format != PROOFING_FORMAT || parsed.version != VERSION {
        return None;
    }
    if !is_valid_gallery_id(&parsed.gallery_id) {
        return None;
    }
    Some(parsed)
}

/// Reads picks for one gallery from `<config>/proofing/<galleryId>.json`.
pub fn get_gallery(config_dir: &Path, gallery_id: &str) -> Result<ProofingGalleryPicks, FsError> {
    if !is_valid_gallery_id(gallery_id) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "invalid proofing gallery id",
            None,
        ));
    }
    let path = proofing_dir(config_dir).join(format!("{gallery_id}.json"));
    let picks = read_gallery_file(&path)
        .map(|f| f.picks)
        .unwrap_or_default();
    Ok(ProofingGalleryPicks {
        gallery_id: gallery_id.to_owned(),
        picks,
    })
}

/// Lists all galleries with saved client proofing picks under `<config>/proofing/`.
pub fn list_all(config_dir: &Path) -> Vec<ProofingGalleryPicks> {
    let dir = proofing_dir(config_dir);
    if !is_real_dir(&dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten().take(MAX_GALLERIES) {
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        let Some(slug) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_valid_gallery_id(slug) {
            continue;
        }
        let Some(file) = read_gallery_file(&entry.path()) else {
            continue;
        };
        out.push(ProofingGalleryPicks {
            gallery_id: slug.to_owned(),
            picks: file.picks,
        });
    }
    out.sort_by(|a, b| a.gallery_id.cmp(&b.gallery_id));
    out
}

/// Atomically updates one client's pick in `<config>/proofing/<galleryId>.json`.
pub fn set_pick(
    config_dir: &Path,
    gallery_id: &str,
    photo_id: &str,
    favorite: bool,
    rating: u8,
    comment: &str,
) -> Result<ProofingPick, FsError> {
    if !is_valid_gallery_id(gallery_id) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "invalid proofing gallery id",
            None,
        ));
    }
    if !is_valid_photo_id(photo_id) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "invalid proofing photo id",
            None,
        ));
    }
    if rating > 5 {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "proofing rating must be in 0..=5",
            None,
        ));
    }
    let comment = validate_comment(comment)?;
    let _guard = lock(store_lock());

    let dir = proofing_dir(config_dir);
    check_proofing_dir(&dir)?;
    let path = dir.join(format!("{gallery_id}.json"));
    if let Ok(meta) = fs::symlink_metadata(&path)
        && (meta.is_symlink() || !meta.is_file())
    {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "refusing to write proofing file through a non-regular file",
            Some(&path),
        ));
    }

    let now = sidecar::now_iso8601_utc();
    let mut picks = read_gallery_file(&path)
        .map(|f| f.picks)
        .unwrap_or_default();
    let pick = ProofingPick {
        favorite,
        rating,
        comment,
        updated_at: now.clone(),
    };
    if !pick.favorite && pick.rating == 0 && pick.comment.is_empty() {
        picks.remove(photo_id);
    } else {
        picks.insert(photo_id.to_owned(), pick.clone());
    }

    let file = ProofingFile {
        format: PROOFING_FORMAT.into(),
        version: VERSION,
        gallery_id: gallery_id.to_owned(),
        updated_at: now,
        picks,
    };
    let bytes = sidecar::to_pretty_json(&file)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "proofing file exceeds maximum size",
            None,
        ));
    }
    write_atomic(&path, &bytes).map_err(|e| FsError::from_io(&e, &path))?;
    Ok(pick)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_picks_atomically_under_config_proofing() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();
        assert!(list_all(cfg).is_empty());

        let p = set_pick(
            cfg,
            "wedding_2026",
            "0123456789abcdef",
            true,
            5,
            "  Great shot!  ",
        )
        .unwrap();
        assert!(p.favorite);
        assert_eq!(p.rating, 5);
        assert_eq!(p.comment, "Great shot!");
        assert!(cfg.join("proofing/wedding_2026.json").is_file());

        let loaded = get_gallery(cfg, "wedding_2026").unwrap();
        assert_eq!(loaded.picks.len(), 1);
        assert_eq!(loaded.picks["0123456789abcdef"].comment, "Great shot!");

        // Clearing favorite, rating and comment removes the pick entry cleanly.
        set_pick(cfg, "wedding_2026", "0123456789abcdef", false, 0, "").unwrap();
        assert!(get_gallery(cfg, "wedding_2026").unwrap().picks.is_empty());
    }

    #[test]
    fn rejects_traversal_long_comments_and_invalid_ratings() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();

        for bad_gid in [
            "",
            "..",
            "../escape",
            "a/b",
            "UPPER",
            "has space",
            "dot.json",
        ] {
            assert_eq!(
                set_pick(cfg, bad_gid, "0123456789abcdef", true, 0, "")
                    .unwrap_err()
                    .code,
                FsErrorCode::InvalidPath,
                "{bad_gid}"
            );
        }
        let too_long = "x".repeat(MAX_COMMENT_CHARS + 1);
        assert_eq!(
            set_pick(cfg, "gal1", "0123456789abcdef", true, 0, &too_long)
                .unwrap_err()
                .code,
            FsErrorCode::InvalidSettings
        );
        assert_eq!(
            set_pick(cfg, "gal1", "0123456789abcdef", true, 6, "")
                .unwrap_err()
                .code,
            FsErrorCode::InvalidSettings
        );
    }
}
