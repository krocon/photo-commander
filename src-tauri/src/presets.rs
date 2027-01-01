//! Reusable edit presets stored as JSON files under `<config>/presets/<slug>.json` (A50, A58).
//!
//! Presets live strictly inside the app's own configuration folder (audited by `write_guard.rs`
//! under `OWN_FILES` + `MAY_WRITE` for deleting preset files). Every preset name, slug and edit
//! operation is strictly validated before writing or deleting.

use crate::error::{FsError, FsErrorCode};
use crate::folders::natural_cmp;
use crate::fs_atomic::{is_real_dir, write_atomic};
use crate::model::{EditOpTemplate, EditPreset};
use crate::paths;
use crate::sidecar;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub const PRESETS_DIR: &str = "presets";
pub const PRESET_SCHEMA: &str = "https://krocon.de/schemas/photo-commander/preset-v1.json";
pub const PRESET_FORMAT: &str = "photo-commander-preset";
pub const VERSION: u32 = 1;
pub const MAX_NAME_LEN: usize = 80;
pub const MAX_SLUG_LEN: usize = 64;
/// Safety cap on a single preset JSON file (1 MiB).
pub const MAX_FILE_BYTES: u64 = 1 << 20;
const MAX_PRESETS: usize = 512;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresetFile {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    schema: Option<String>,
    format: String,
    version: u32,
    name: String,
    #[serde(default)]
    ops: Vec<EditOpTemplate>,
    updated_at: String,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

/// Validates and trims a preset display name (non-empty, max [`MAX_NAME_LEN`] chars, no control
/// characters).
pub fn validate_name(raw: &str) -> Result<String, FsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_NAME_LEN
        || trimmed.chars().any(char::is_control)
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("preset name must be 1..={MAX_NAME_LEN} printable characters"),
            None,
        ));
    }
    Ok(trimmed.to_owned())
}

/// Returns `true` iff `slug` is a safe single filename stem (`[a-z0-9-]`, 1..=64 chars, never
/// starting or ending with `-`, never `.` or `..`, never containing separators).
pub fn is_valid_slug(slug: &str) -> bool {
    (1..=MAX_SLUG_LEN).contains(&slug.len())
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Converts a validated display name into a safe filesystem slug (`a-z0-9-`, max 64 chars).
pub fn slugify(name: &str) -> String {
    let mut slug = String::with_capacity(name.len().min(MAX_SLUG_LEN));
    let mut prev_dash = true;
    let push_ascii = |s: &mut String, prev: &mut bool, text: &str| {
        for b in text.bytes() {
            if s.len() >= MAX_SLUG_LEN {
                break;
            }
            s.push(b as char);
            *prev = false;
        }
    };
    for ch in name.chars() {
        if slug.len() >= MAX_SLUG_LEN {
            break;
        }
        match ch {
            'ä' | 'Ä' => push_ascii(&mut slug, &mut prev_dash, "ae"),
            'ö' | 'Ö' => push_ascii(&mut slug, &mut prev_dash, "oe"),
            'ü' | 'Ü' => push_ascii(&mut slug, &mut prev_dash, "ue"),
            'ß' => push_ascii(&mut slug, &mut prev_dash, "ss"),
            c if c.is_ascii_alphanumeric() => {
                slug.push(c.to_ascii_lowercase());
                prev_dash = false;
            }
            _ => {
                if !prev_dash && slug.len() + 1 < MAX_SLUG_LEN {
                    slug.push('-');
                    prev_dash = true;
                }
            }
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if is_valid_slug(&slug) {
        slug
    } else {
        format!("preset-{}", &paths::short_hash(name.as_bytes())[..8])
    }
}

/// Validates every template op via `image::edit::ops::parse_ops` (with synthetic temporary IDs)
/// and checks optional per-op labels.
pub fn validate_op_templates(ops: &[EditOpTemplate]) -> Result<(), FsError> {
    let mut synthetic = Vec::with_capacity(ops.len());
    for (idx, t) in ops.iter().enumerate() {
        let label = sidecar::validate_label(t.label.clone())?;
        synthetic.push(sidecar::EditOp {
            id: format!("tpl_{idx}"),
            op: t.op.clone(),
            enabled: t.enabled,
            label,
            params: t.params.clone(),
            extra: BTreeMap::new(),
        });
    }
    let _ = crate::image::edit::ops::parse_ops(&synthetic)?;
    Ok(())
}

fn presets_dir(config_dir: &Path) -> PathBuf {
    config_dir.join(PRESETS_DIR)
}

fn check_presets_dir(dir: &Path) -> Result<(), FsError> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_symlink() => Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "presets directory must not be a symbolic link",
            Some(dir),
        )),
        Ok(m) if !m.is_dir() => Err(FsError::new(
            FsErrorCode::NotADirectory,
            "presets path is not a directory",
            Some(dir),
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(FsError::from_io(&e, dir)),
    }
}

fn read_preset_file(path: &Path) -> Option<PresetFile> {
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
    let parsed: PresetFile = serde_json::from_str(&text).ok()?;
    if parsed.format != PRESET_FORMAT || parsed.version != VERSION {
        return None;
    }
    validate_name(&parsed.name).ok()?;
    validate_op_templates(&parsed.ops).ok()?;
    Some(parsed)
}

/// Lists all valid presets stored under `<config_dir>/presets/`, sorted naturally by name.
pub fn list(config_dir: &Path) -> Vec<EditPreset> {
    let dir = presets_dir(config_dir);
    if !is_real_dir(&dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut presets = Vec::new();
    for entry in entries.flatten().take(MAX_PRESETS) {
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        let Some(slug) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_valid_slug(slug) {
            continue;
        }
        let Some(file) = read_preset_file(&entry.path()) else {
            continue;
        };
        presets.push(EditPreset {
            slug: slug.to_owned(),
            name: file.name,
            ops: file.ops,
            updated_at: file.updated_at,
        });
    }
    presets.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.slug.cmp(&b.slug)));
    presets
}

/// Validates and atomically saves a preset to `<config_dir>/presets/<slug>.json`.
pub fn save(
    config_dir: &Path,
    name: &str,
    mut ops: Vec<EditOpTemplate>,
) -> Result<EditPreset, FsError> {
    let name = validate_name(name)?;
    validate_op_templates(&ops)?;
    for op in &mut ops {
        op.label = sidecar::validate_label(op.label.take())?;
    }
    let slug = slugify(&name);
    if !is_valid_slug(&slug) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "could not build a valid preset slug",
            None,
        ));
    }
    let dir = presets_dir(config_dir);
    check_presets_dir(&dir)?;
    let path = dir.join(format!("{slug}.json"));
    if let Ok(meta) = fs::symlink_metadata(&path)
        && (meta.is_symlink() || !meta.is_file())
    {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "refusing to write preset through a non-regular file",
            Some(&path),
        ));
    }

    let updated_at = sidecar::now_iso8601_utc();
    let file = PresetFile {
        schema: Some(PRESET_SCHEMA.into()),
        format: PRESET_FORMAT.into(),
        version: VERSION,
        name: name.clone(),
        ops: ops.clone(),
        updated_at: updated_at.clone(),
        extra: BTreeMap::new(),
    };
    let bytes = sidecar::to_pretty_json(&file)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "preset exceeds maximum file size",
            None,
        ));
    }
    write_atomic(&path, &bytes).map_err(|e| FsError::from_io(&e, &path))?;

    Ok(EditPreset {
        slug,
        name,
        ops,
        updated_at,
    })
}

/// Deletes `<config_dir>/presets/<slug>.json` after validating `slug` and checking no symlinks.
pub fn delete(config_dir: &Path, slug: &str) -> Result<(), FsError> {
    if !is_valid_slug(slug) {
        return Err(FsError::new(
            FsErrorCode::InvalidPath,
            "invalid preset slug",
            None,
        ));
    }
    let dir = presets_dir(config_dir);
    if !is_real_dir(&dir) {
        return Err(FsError::new(
            FsErrorCode::NotFound,
            "preset not found",
            Some(&dir.join(format!("{slug}.json"))),
        ));
    }
    let path = dir.join(format!("{slug}.json"));
    let meta = fs::symlink_metadata(&path).map_err(|e| FsError::from_io(&e, &path))?;
    if meta.is_symlink() || !meta.is_file() {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "refusing to delete non-regular preset file",
            Some(&path),
        ));
    }
    fs::remove_file(&path).map_err(|e| FsError::from_io(&e, &path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_ops() -> Vec<EditOpTemplate> {
        vec![
            EditOpTemplate {
                op: "contrast".into(),
                enabled: true,
                label: None,
                params: json!({ "value": 20 }),
            },
            EditOpTemplate {
                op: "monochrome".into(),
                enabled: true,
                label: Some("Warm B&W".into()),
                params: json!({ "red": 0.35, "green": 0.55, "blue": 0.10 }),
            },
        ]
    }

    #[test]
    fn crud_round_trip_and_sorted_listing() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();
        assert!(list(cfg).is_empty());

        let saved = save(cfg, "  Warmes Schwarzweiß  ", sample_ops()).unwrap();
        assert_eq!(saved.slug, "warmes-schwarzweiss");
        assert_eq!(saved.name, "Warmes Schwarzweiß");
        assert_eq!(saved.ops.len(), 2);
        let file = cfg.join("presets/warmes-schwarzweiss.json");
        assert!(file.is_file());
        let raw = fs::read_to_string(&file).unwrap();
        assert!(raw.contains("\"photo-commander-preset\""));
        assert!(raw.ends_with('\n'));

        save(cfg, "Alpha Look", vec![]).unwrap();
        let all = list(cfg);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].name, "Alpha Look");
        assert_eq!(all[1].name, "Warmes Schwarzweiß");

        delete(cfg, "warmes-schwarzweiss").unwrap();
        assert!(!file.exists());
        assert_eq!(list(cfg).len(), 1);
        assert_eq!(
            delete(cfg, "warmes-schwarzweiss").unwrap_err().code,
            FsErrorCode::NotFound
        );
    }

    #[test]
    fn slug_safety_rejects_traversal_and_special_names() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();

        for bad_slug in [
            "",
            ".",
            "..",
            "../secret",
            "a/b",
            "a\\b",
            "-leading",
            "trailing-",
            "UPPER",
            "has space",
            "with.dot",
            &"a".repeat(MAX_SLUG_LEN + 1),
        ] {
            assert!(!is_valid_slug(bad_slug), "{bad_slug}");
            assert_eq!(
                delete(cfg, bad_slug).unwrap_err().code,
                FsErrorCode::InvalidPath,
                "{bad_slug}"
            );
        }

        // Names containing traversal or symbols become safe slugs and stay inside presets/
        let p = save(cfg, "../etc/passwd", sample_ops()).unwrap();
        assert!(is_valid_slug(&p.slug));
        assert!(!p.slug.contains('/') && !p.slug.contains(".."));
        assert!(
            cfg.join("presets")
                .join(format!("{}.json", p.slug))
                .is_file()
        );

        let emoji = save(cfg, "📷✨", sample_ops()).unwrap();
        assert!(emoji.slug.starts_with("preset-"));
        assert!(is_valid_slug(&emoji.slug));
    }

    #[test]
    fn rejects_invalid_names_and_invalid_ops() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();

        for bad_name in ["", "   ", "a\nb", &"x".repeat(MAX_NAME_LEN + 1)] {
            assert_eq!(
                save(cfg, bad_name, sample_ops()).unwrap_err().code,
                FsErrorCode::InvalidSidecar,
                "{bad_name:?}"
            );
        }

        let bad_ops = vec![EditOpTemplate {
            op: "exposure".into(),
            enabled: true,
            label: None,
            params: json!({ "ev": 99.0 }),
        }];
        assert_eq!(
            save(cfg, "Bad Exposure", bad_ops).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );
        assert!(list(cfg).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_preset_files() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path();
        let dir = cfg.join("presets");
        fs::create_dir_all(&dir).unwrap();
        let outside = cfg.join("secret.json");
        fs::write(&outside, b"keep").unwrap();
        symlink(&outside, dir.join("evil.json")).unwrap();

        assert_eq!(
            save(cfg, "evil", sample_ops()).unwrap_err().code,
            FsErrorCode::OutsideLibrary
        );
        assert_eq!(
            delete(cfg, "evil").unwrap_err().code,
            FsErrorCode::OutsideLibrary
        );
        assert_eq!(fs::read(&outside).unwrap(), b"keep");
    }
}
