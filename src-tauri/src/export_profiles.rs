//! Reusable export profiles stored under `<config>/export-profiles/<slug>.json` (`A38`, `A87`).
//!
//! Ships three read-only built-in templates (*Web / Social*, *Print (16-Bit TIFF)*, *Client
//! Preview*) alongside user-saved custom profiles stored strictly inside `<config>` (audited by
//! `write_guard.rs` under `OWN_FILES` + `MAY_WRITE`). Never touches photo folders.

use crate::error::{FsError, FsErrorCode};
use crate::export_writer;
use crate::folders::natural_cmp;
use crate::fs_atomic::{is_real_dir, write_atomic};
use crate::image::watermark;
use crate::model::{
    ExportColorSpace, ExportFormat, ExportProfile, SaveExportProfileRequest, WatermarkPosition,
    WatermarkSpec,
};
use crate::presets::{is_valid_slug, slugify, validate_name};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub const PROFILES_DIR: &str = "export-profiles";
pub const PROFILE_FORMAT: &str = "photo-commander-export-profile";
pub const VERSION: u32 = 1;
pub const MAX_FILE_BYTES: u64 = 1 << 20;
const MAX_PROFILES: usize = 256;

const BUILTIN_SLUGS: [&str; 3] = ["web-social", "print-original", "client-preview"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileFile {
    format: String,
    version: u32,
    name: String,
    export_format: ExportFormat,
    quality: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bit_depth: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_side: Option<u32>,
    color_space: ExportColorSpace,
    keep_exif: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    output_sharpen: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    watermark: Option<WatermarkSpec>,
    updated_at: String,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

/// Returns the 3 read-only built-in export profiles (`A87`).
pub fn builtins() -> Vec<ExportProfile> {
    vec![
        ExportProfile {
            slug: "web-social".into(),
            name: "Web / Social".into(),
            builtin: true,
            format: ExportFormat::Jpeg,
            quality: 88,
            bit_depth: None,
            max_side: Some(2048),
            color_space: ExportColorSpace::Srgb,
            keep_exif: false,
            name_template: None,
            output_sharpen: Some(30.0),
            watermark: None,
            updated_at: "2026-01-01T00:00:00Z".into(),
        },
        ExportProfile {
            slug: "print-original".into(),
            name: "Print (16-Bit TIFF)".into(),
            builtin: true,
            format: ExportFormat::Tiff,
            quality: 100,
            bit_depth: Some(16),
            max_side: None,
            color_space: ExportColorSpace::Original,
            keep_exif: true,
            name_template: None,
            output_sharpen: None,
            watermark: None,
            updated_at: "2026-01-01T00:00:00Z".into(),
        },
        ExportProfile {
            slug: "client-preview".into(),
            name: "Client Preview".into(),
            builtin: true,
            format: ExportFormat::Jpeg,
            quality: 82,
            bit_depth: None,
            max_side: Some(1600),
            color_space: ExportColorSpace::Srgb,
            keep_exif: false,
            name_template: None,
            output_sharpen: Some(20.0),
            watermark: Some(WatermarkSpec {
                text: "PREVIEW".into(),
                position: WatermarkPosition::BottomRight,
                opacity: 60.0,
                scale: 1.0,
            }),
            updated_at: "2026-01-01T00:00:00Z".into(),
        },
    ]
}

fn profiles_dir(config_dir: &Path) -> PathBuf {
    config_dir.join(PROFILES_DIR)
}

fn check_profiles_dir(dir: &Path) -> Result<(), FsError> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_symlink() => Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "export-profiles directory must not be a symbolic link",
            Some(dir),
        )),
        Ok(m) if !m.is_dir() => Err(FsError::new(
            FsErrorCode::NotADirectory,
            "export-profiles path is not a directory",
            Some(dir),
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(FsError::from_io(&e, dir)),
    }
}

fn validate_profile_request(req: &SaveExportProfileRequest) -> Result<(), FsError> {
    let bad = |msg: &str| FsError::new(FsErrorCode::InvalidSettings, msg, None);
    let _ = validate_name(&req.name)?;
    if matches!(req.format, ExportFormat::Jpeg | ExportFormat::Webp)
        && !(60..=100).contains(&req.quality)
    {
        return Err(bad("export quality must be between 60 and 100"));
    }
    if req.quality > 100 {
        return Err(bad("export quality must be at most 100"));
    }
    if let Some(depth) = req.bit_depth
        && depth != 8
        && depth != 16
    {
        return Err(bad("export bitDepth must be 8 or 16"));
    }
    if let Some(side) = req.max_side
        && (side == 0 || side > crate::image::decode::MAX_SIDE)
    {
        return Err(bad("export maxSide out of range"));
    }
    if let Some(tpl) = req.name_template.as_deref() {
        export_writer::validate_name_template(tpl)?;
    }
    if let Some(s) = req.output_sharpen
        && (!s.is_finite() || !(0.0..=100.0).contains(&s))
    {
        return Err(bad("export outputSharpen must be finite in 0..=100"));
    }
    if let Some(wm) = req.watermark.as_ref() {
        let _ = watermark::validate_watermark(wm)?;
    }
    Ok(())
}

fn read_profile_file(path: &Path) -> Option<ProfileFile> {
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
    let parsed: ProfileFile = serde_json::from_str(&text).ok()?;
    if parsed.format != PROFILE_FORMAT || parsed.version != VERSION {
        return None;
    }
    let check = SaveExportProfileRequest {
        name: parsed.name.clone(),
        format: parsed.export_format,
        quality: parsed.quality,
        bit_depth: parsed.bit_depth,
        max_side: parsed.max_side,
        color_space: parsed.color_space,
        keep_exif: parsed.keep_exif,
        name_template: parsed.name_template.clone(),
        output_sharpen: parsed.output_sharpen,
        watermark: parsed.watermark.clone(),
    };
    validate_profile_request(&check).ok()?;
    Some(parsed)
}

/// Lists built-in export profiles followed by all valid user profiles stored under
/// `<config>/export-profiles/`.
pub fn list(config_dir: &Path) -> Vec<ExportProfile> {
    let mut out = builtins();
    let dir = profiles_dir(config_dir);
    if !is_real_dir(&dir) {
        return out;
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return out;
    };
    let mut custom = Vec::new();
    for entry in entries.flatten().take(MAX_PROFILES) {
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        let Some(slug) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_valid_slug(slug) || BUILTIN_SLUGS.contains(&slug) {
            continue;
        }
        let Some(file) = read_profile_file(&entry.path()) else {
            continue;
        };
        custom.push(ExportProfile {
            slug: slug.to_owned(),
            name: file.name,
            builtin: false,
            format: file.export_format,
            quality: file.quality,
            bit_depth: file.bit_depth,
            max_side: file.max_side,
            color_space: file.color_space,
            keep_exif: file.keep_exif,
            name_template: file.name_template,
            output_sharpen: file.output_sharpen,
            watermark: file.watermark,
            updated_at: file.updated_at,
        });
    }
    custom.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.slug.cmp(&b.slug)));
    out.extend(custom);
    out
}

/// Finds a built-in or user export profile by slug.
pub fn find(config_dir: &Path, slug: &str) -> Option<ExportProfile> {
    list(config_dir).into_iter().find(|p| p.slug == slug)
}

/// Validates and atomically saves a custom export profile under
/// `<config_dir>/export-profiles/<slug>.json`.
pub fn save(
    config_dir: &Path,
    mut req: SaveExportProfileRequest,
) -> Result<ExportProfile, FsError> {
    validate_profile_request(&req)?;
    let name = validate_name(&req.name)?;
    if let Some(wm) = req.watermark.as_mut() {
        wm.text = watermark::validate_watermark(wm)?;
    }
    let mut slug = slugify(&name);
    if BUILTIN_SLUGS.contains(&slug.as_str()) {
        slug = format!("{slug}-custom");
    }
    if !is_valid_slug(&slug) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "could not build a valid export profile slug",
            None,
        ));
    }

    let dir = profiles_dir(config_dir);
    check_profiles_dir(&dir)?;
    let path = dir.join(format!("{slug}.json"));
    if let Ok(meta) = fs::symlink_metadata(&path)
        && (meta.is_symlink() || !meta.is_file())
    {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "refusing to write export profile through a non-regular file",
            Some(&path),
        ));
    }

    let updated_at = sidecar::now_iso8601_utc();
    let file = ProfileFile {
        format: PROFILE_FORMAT.into(),
        version: VERSION,
        name: name.clone(),
        export_format: req.format,
        quality: req.quality,
        bit_depth: req.bit_depth,
        max_side: req.max_side,
        color_space: req.color_space,
        keep_exif: req.keep_exif,
        name_template: req.name_template.clone(),
        output_sharpen: req.output_sharpen,
        watermark: req.watermark.clone(),
        updated_at: updated_at.clone(),
        extra: BTreeMap::new(),
    };
    let bytes = sidecar::to_pretty_json(&file)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "export profile exceeds maximum file size",
            None,
        ));
    }
    write_atomic(&path, &bytes).map_err(|e| FsError::from_io(&e, &path))?;

    Ok(ExportProfile {
        slug,
        name,
        builtin: false,
        format: req.format,
        quality: req.quality,
        bit_depth: req.bit_depth,
        max_side: req.max_side,
        color_space: req.color_space,
        keep_exif: req.keep_exif,
        name_template: req.name_template,
        output_sharpen: req.output_sharpen,
        watermark: req.watermark,
        updated_at,
    })
}

/// Deletes a user-saved export profile `<config_dir>/export-profiles/<slug>.json`.
/// Built-in profiles cannot be deleted.
pub fn delete(config_dir: &Path, slug: &str) -> Result<(), FsError> {
    if !is_valid_slug(slug) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "invalid export profile slug",
            None,
        ));
    }
    if BUILTIN_SLUGS.contains(&slug) {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "built-in export profiles cannot be deleted",
            None,
        ));
    }
    let dir = profiles_dir(config_dir);
    if !is_real_dir(&dir) {
        return Err(FsError::new(
            FsErrorCode::NotFound,
            "export profile not found",
            Some(&dir.join(format!("{slug}.json"))),
        ));
    }
    let path = dir.join(format!("{slug}.json"));
    let meta = fs::symlink_metadata(&path).map_err(|e| FsError::from_io(&e, &path))?;
    if meta.is_symlink() || !meta.is_file() {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "refusing to delete non-regular export profile file",
            Some(&path),
        ));
    }
    fs::remove_file(&path).map_err(|e| FsError::from_io(&e, &path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req(name: &str) -> SaveExportProfileRequest {
        SaveExportProfileRequest {
            name: name.into(),
            format: ExportFormat::Jpeg,
            quality: 86,
            bit_depth: None,
            max_side: Some(1800),
            color_space: ExportColorSpace::Srgb,
            keep_exif: false,
            name_template: None,
            output_sharpen: Some(25.0),
            watermark: Some(WatermarkSpec {
                text: "© Studio".into(),
                position: WatermarkPosition::BottomRight,
                opacity: 60.0,
                scale: 1.0,
            }),
        }
    }

    #[test]
    fn lists_builtins_and_roundtrips_custom_profiles() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();
        let initial = list(cfg);
        assert_eq!(initial.len(), 3);
        assert!(initial.iter().all(|p| p.builtin));

        let saved = save(cfg, sample_req("Hochzeit Vorschau")).unwrap();
        assert_eq!(saved.slug, "hochzeit-vorschau");
        assert!(!saved.builtin);
        assert!(cfg.join("export-profiles/hochzeit-vorschau.json").is_file());

        let all = list(cfg);
        assert_eq!(all.len(), 4);
        assert_eq!(all[3].slug, "hochzeit-vorschau");
        assert_eq!(all[3].output_sharpen, Some(25.0));

        // Built-ins cannot be deleted.
        assert_eq!(
            delete(cfg, "web-social").unwrap_err().code,
            FsErrorCode::InvalidSettings
        );
        delete(cfg, "hochzeit-vorschau").unwrap();
        assert_eq!(list(cfg).len(), 3);
    }

    #[test]
    fn rejects_traversal_slugs_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();
        for bad in ["../secret", "a/b", "", "..", "UPPER", "with.dot"] {
            assert_eq!(
                delete(cfg, bad).unwrap_err().code,
                FsErrorCode::InvalidPath,
                "{bad}"
            );
        }
        let p = save(cfg, sample_req("../etc/passwd")).unwrap();
        assert!(!p.slug.contains('/') && !p.slug.contains(".."));
        assert!(
            cfg.join("export-profiles")
                .join(format!("{}.json", p.slug))
                .is_file()
        );
    }
}
