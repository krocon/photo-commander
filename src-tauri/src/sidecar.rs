//! Pure sidecar data structures, JSON serialisation, validation and hybrid-sync merge (A48, A50,
//! A61). No file-system I/O lives here – all reads and writes go through [`crate::sidecar_store`].

use crate::error::{FsError, FsErrorCode};
use crate::model::{ColorLabel, PhotoTags, PhotoTagsPatch};
use crate::scan;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub const FOLDER_INDEX_NAME: &str = ".photo-commander.json";
pub const FOLDER_INDEX_SCHEMA: &str =
    "https://krocon.de/schemas/photo-commander/folder-index-v1.json";
pub const FOLDER_INDEX_FORMAT: &str = "photo-commander-folder";

pub const SIDECAR_SCHEMA: &str = "https://krocon.de/schemas/photo-commander/sidecar-v1.json";
pub const SIDECAR_FORMAT: &str = "photo-commander-sidecar";

pub const VERSION: u32 = 1;
pub const MAX_RATING: u8 = 5;
pub const MAX_LABEL_LEN: usize = 80;
/// Safety cap on a single sidecar or folder-index JSON file (4 MiB).
pub const MAX_FILE_BYTES: u64 = 4 << 20;

fn default_true() -> bool {
    true
}

fn is_zero(n: &u8) -> bool {
    *n == 0
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// What a `.json` file inside a photo folder belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarKind {
    /// `<photo>.json` (base photo edits + mirrored tags).
    Base { photo_name: String },
    /// `<photo>.<nn>.json` (development variant, e.g. `DSC01510.ARW.01.json`).
    Variant { photo_name: String, variant: String },
}

/// `^[0-9]{2,4}$` (E24).
pub fn is_valid_variant_id(s: &str) -> bool {
    (2..=4).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

/// Validates and trims an optional human-readable variant label (max [`MAX_LABEL_LEN`] chars, no
/// control characters). Empty/whitespace-only labels become `None`.
pub fn validate_label(raw: Option<String>) -> Result<Option<String>, FsError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_LABEL_LEN || trimmed.chars().any(char::is_control) {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("label must be at most {MAX_LABEL_LEN} printable characters"),
            None,
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

/// File name of a photo or variant sidecar (`<photo>.json` or `<photo>.<nn>.json`).
pub fn sidecar_filename(photo_name: &str, variant: Option<&str>) -> String {
    match variant {
        Some(v) => format!("{photo_name}.{v}.json"),
        None => format!("{photo_name}.json"),
    }
}

/// Key inside `.photo-commander.json` (`<photo>` for base, `<photo>.<nn>.json` for variant).
pub fn index_key(photo_name: &str, variant: Option<&str>) -> String {
    match variant {
        Some(v) => format!("{photo_name}.{v}.json"),
        None => photo_name.to_owned(),
    }
}

/// Deterministic next variant id: `max(existing) + 1`, formatted with at least 2 digits
/// (`"01"`, `"02"`, ..., `"99"`, `"100"`), so deleted lower numbers are never confusingly reused.
pub fn next_variant_id<S: AsRef<str>>(existing: &[S]) -> Result<String, FsError> {
    let max = existing
        .iter()
        .filter_map(|s| {
            let s = s.as_ref();
            is_valid_variant_id(s).then(|| s.parse::<u32>().ok())?
        })
        .max()
        .unwrap_or(0);
    let next = max + 1;
    if next > 9999 {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "maximum number of variants reached for this photo",
            None,
        ));
    }
    Ok(format!("{next:02}"))
}

/// Classifies a file name inside a photo folder as a base or variant sidecar.
pub fn sidecar_kind(name: &str) -> Option<SidecarKind> {
    let rest = name.strip_suffix(".json")?;
    if rest.is_empty() || rest.starts_with('.') {
        return None;
    }
    if scan::format_of(rest).is_some() {
        return Some(SidecarKind::Base {
            photo_name: rest.to_owned(),
        });
    }
    let (base, variant) = rest.rsplit_once('.')?;
    if is_valid_variant_id(variant) && scan::format_of(base).is_some() {
        return Some(SidecarKind::Variant {
            photo_name: base.to_owned(),
            variant: variant.to_owned(),
        });
    }
    None
}

/// Compact, forward-compatible tag block on disk (inside `.photo-commander.json` or `*.json`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SidecarTags {
    #[serde(skip_serializing_if = "is_zero")]
    pub rating: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<ColorLabel>,
    #[serde(skip_serializing_if = "is_false")]
    pub rejected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl SidecarTags {
    pub fn to_photo_tags(&self) -> PhotoTags {
        PhotoTags {
            rating: self.rating.min(MAX_RATING),
            color: self.color,
            rejected: self.rejected,
            updated_at: self.updated_at.clone(),
        }
    }

    pub fn from_photo_tags(tags: &PhotoTags, extra: BTreeMap<String, Value>) -> Self {
        Self {
            rating: tags.rating,
            color: tags.color,
            rejected: tags.rejected,
            updated_at: tags.updated_at.clone(),
            extra,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rating == 0 && self.color.is_none() && !self.rejected && self.extra.is_empty()
    }
}

/// One entry in `.photo-commander.json`'s `items` map.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderIndexItem {
    #[serde(skip_serializing_if = "is_zero")]
    pub rating: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<ColorLabel>,
    #[serde(skip_serializing_if = "is_false")]
    pub rejected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl FolderIndexItem {
    pub fn to_photo_tags(&self) -> PhotoTags {
        PhotoTags {
            rating: self.rating.min(MAX_RATING),
            color: self.color,
            rejected: self.rejected,
            updated_at: self.updated_at.clone(),
        }
    }

    pub fn apply_tags(&mut self, tags: &PhotoTags) {
        self.rating = tags.rating;
        self.color = tags.color;
        self.rejected = tags.rejected;
        self.updated_at = tags.updated_at.clone();
    }

    /// True when the item carries no tags, no variant label and no preserved future fields.
    pub fn is_removable(&self) -> bool {
        self.rating == 0
            && self.color.is_none()
            && !self.rejected
            && self.label.is_none()
            && self.extra.is_empty()
    }
}

/// `.photo-commander.json` – per-folder tag & variant metadata index (A48).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderIndex {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub items: BTreeMap<String, FolderIndexItem>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for FolderIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl FolderIndex {
    pub fn new() -> Self {
        Self {
            schema: Some(FOLDER_INDEX_SCHEMA.into()),
            format: FOLDER_INDEX_FORMAT.into(),
            version: VERSION,
            items: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && self.extra.is_empty()
    }
}

/// A single edit operation in the ordered action chain (A50, A52).
/// Unknown `op` names and unknown fields are kept intact on roundtrip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOp {
    pub id: String,
    pub op: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub params: Value,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// `<photo>.json` or `<photo>.<nn>.json` – non-destructive edit chain + mirrored tags (A48).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoSidecarFile {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub format: String,
    pub version: u32,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<SidecarTags>,
    #[serde(default)]
    pub ops: Vec<EditOp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl PhotoSidecarFile {
    pub fn new(source: String, variant: Option<String>) -> Self {
        Self {
            schema: Some(SIDECAR_SCHEMA.into()),
            format: SIDECAR_FORMAT.into(),
            version: VERSION,
            source,
            variant,
            label: None,
            tags: None,
            ops: Vec::new(),
            updated_at: None,
            extra: BTreeMap::new(),
        }
    }

    pub fn active_op_count(&self) -> usize {
        self.ops.iter().filter(|op| op.enabled).count()
    }

    pub fn edit_hash(&self) -> Option<String> {
        canonical_edit_hash(&self.ops)
    }
}

/// First 12 hex digits of SHA-256 over the active (`enabled: true`) ops in canonical JSON order.
/// Returns `None` when no active ops exist.
pub fn canonical_edit_hash(ops: &[EditOp]) -> Option<String> {
    let active: Vec<&EditOp> = ops.iter().filter(|o| o.enabled).collect();
    if active.is_empty() {
        return None;
    }
    let bytes = serde_json::to_vec(&active).ok()?;
    let digest = Sha256::digest(&bytes);
    let mut out = String::with_capacity(12);
    for b in &digest[..6] {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Some(out)
}

/// Validates and applies a tag patch onto `current`, stamping `updated_at`.
pub fn apply_patch(
    current: &PhotoTags,
    patch: &PhotoTagsPatch,
    now: &str,
) -> Result<PhotoTags, FsError> {
    if let Some(rating) = patch.rating
        && rating > MAX_RATING
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("rating must be between 0 and {MAX_RATING}"),
            None,
        ));
    }
    let mut next = current.clone();
    if let Some(rating) = patch.rating {
        next.rating = rating;
    }
    if let Some(color) = patch.color {
        next.color = color;
    }
    if let Some(rejected) = patch.rejected {
        next.rejected = rejected;
    }
    next.updated_at = Some(now.to_owned());
    Ok(next)
}

/// Parses a folder index JSON string and validates its format, version and items.
pub fn parse_folder_index(text: &str) -> Result<FolderIndex, FsError> {
    let index: FolderIndex = serde_json::from_str(text).map_err(|e| {
        FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("invalid folder index JSON: {e}"),
            None,
        )
    })?;
    if index.format != FOLDER_INDEX_FORMAT || index.version != VERSION {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "unsupported folder index format or version",
            None,
        ));
    }
    for item in index.items.values() {
        if item.rating > MAX_RATING {
            return Err(FsError::new(
                FsErrorCode::InvalidSidecar,
                "folder index rating out of range",
                None,
            ));
        }
    }
    Ok(index)
}

/// Parses a photo/variant sidecar JSON string and validates its format, version and tags.
pub fn parse_sidecar(text: &str) -> Result<PhotoSidecarFile, FsError> {
    let sidecar: PhotoSidecarFile = serde_json::from_str(text).map_err(|e| {
        FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("invalid sidecar JSON: {e}"),
            None,
        )
    })?;
    if sidecar.format != SIDECAR_FORMAT || sidecar.version != VERSION {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "unsupported sidecar format or version",
            None,
        ));
    }
    if sidecar.source.is_empty() {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "sidecar source is empty",
            None,
        ));
    }
    if let Some(v) = &sidecar.variant
        && !is_valid_variant_id(v)
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "invalid variant id",
            None,
        ));
    }
    if let Some(tags) = &sidecar.tags
        && tags.rating > MAX_RATING
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "sidecar rating out of range",
            None,
        ));
    }
    Ok(sidecar)
}

/// Canonical pretty JSON (2 spaces, deterministic sorted keys, trailing newline).
pub fn to_pretty_json<T: Serialize>(value: &T) -> Result<Vec<u8>, FsError> {
    let mut out = serde_json::to_vec_pretty(value).map_err(|e| {
        FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("could not serialise sidecar: {e}"),
            None,
        )
    })?;
    out.push(b'\n');
    Ok(out)
}

/// Hybrid-Sync merge (A48):
/// - If both index and sidecar have tags, the strictly newer UTC `updatedAt` wins; on a tie the
///   folder index wins.
/// - If only one exists (e.g. a copied photo + `.json` without a folder index), that one wins.
pub fn reconcile_tags(index: Option<&PhotoTags>, sidecar: Option<&PhotoTags>) -> PhotoTags {
    match (index, sidecar) {
        (Some(i), Some(s)) => {
            if is_strictly_newer(s.updated_at.as_deref(), i.updated_at.as_deref()) {
                s.clone()
            } else {
                i.clone()
            }
        }
        (Some(i), None) => i.clone(),
        (None, Some(s)) => s.clone(),
        (None, None) => PhotoTags::default(),
    }
}

fn is_strictly_newer(candidate: Option<&str>, baseline: Option<&str>) -> bool {
    match (candidate, baseline) {
        (Some(c), Some(b)) => match (parse_iso8601_utc_ms(c), parse_iso8601_utc_ms(b)) {
            (Some(cm), Some(bm)) => cm > bm,
            _ => c > b,
        },
        (Some(_), None) => true,
        _ => false,
    }
}

/// Current UTC timestamp as `YYYY-MM-DDTHH:MM:SS.sssZ`.
pub fn now_iso8601_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_iso8601_utc_ms(dur.as_millis() as i64)
}

/// Formats UTC epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.sssZ`.
pub fn format_iso8601_utc_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Parses an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.fff...]Z` or `+00:00`) into epoch ms.
pub fn parse_iso8601_utc_ms(s: &str) -> Option<i64> {
    let s = s
        .strip_suffix('Z')
        .or_else(|| s.strip_suffix('z'))
        .or_else(|| s.strip_suffix("+00:00"))?;
    let (date, time) = s.split_once('T').or_else(|| s.split_once('t'))?;
    let mut d = date.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: u32 = d.next()?.parse().ok()?;
    let day: u32 = d.next()?.parse().ok()?;
    if d.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hms, frac) = match time.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (time, None),
    };
    let mut t = hms.split(':');
    let hour: i64 = t.next()?.parse().ok()?;
    let minute: i64 = t.next()?.parse().ok()?;
    let second: i64 = t.next()?.parse().ok()?;
    if t.next().is_some()
        || !(0..24).contains(&hour)
        || !(0..60).contains(&minute)
        || !(0..60).contains(&second)
    {
        return None;
    }
    let millis: i64 = match frac {
        None => 0,
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            let mut val: i64 = 0;
            let bytes = f.as_bytes();
            for i in 0..3 {
                let digit = bytes.get(i).map_or(0, |b| i64::from(b - b'0'));
                val = val * 10 + digit;
            }
            val
        }
        Some(_) => return None,
    };
    let days = days_from_civil(year, month, day);
    let total_secs = days * 86_400 + hour * 3600 + minute * 60 + second;
    Some(total_secs * 1000 + millis)
}

/// Howard Hinnant's civil-from-days algorithm (proleptic Gregorian calendar).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = u64::from(m);
    let d = u64::from(d);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_base_and_variant_sidecars() {
        assert_eq!(
            sidecar_kind("DSC01510.ARW.json"),
            Some(SidecarKind::Base {
                photo_name: "DSC01510.ARW".into()
            })
        );
        assert_eq!(
            sidecar_kind("DSC01510.ARW.01.json"),
            Some(SidecarKind::Variant {
                photo_name: "DSC01510.ARW".into(),
                variant: "01".into()
            })
        );
        assert_eq!(
            sidecar_kind("IMG.1.nef.100.json"),
            Some(SidecarKind::Variant {
                photo_name: "IMG.1.nef".into(),
                variant: "100".into()
            })
        );
        for bad in [
            ".photo-commander.json",
            "notes.txt.json",
            "DSC01510.ARW",
            "DSC01510.ARW.1.json",
            "DSC01510.ARW.12345.json",
            "DSC01510.ARW.ab.json",
            ".hidden.jpg.json",
            "plain.json",
        ] {
            assert_eq!(sidecar_kind(bad), None, "{bad}");
        }
    }

    #[test]
    fn round_trip_preserves_unknown_fields_and_ops() {
        let raw = r#"{
  "$schema": "https://krocon.de/schemas/photo-commander/sidecar-v1.json",
  "format": "photo-commander-sidecar",
  "version": 1,
  "source": "DSC01510.ARW",
  "tags": {
    "rating": 4,
    "color": "blue",
    "futureTag": "keep-me",
    "updatedAt": "2027-01-01T11:25:00Z"
  },
  "ops": [
    {
      "id": "op_01",
      "op": "futureMagicAi",
      "enabled": true,
      "params": { "strength": 0.5 },
      "vendorMeta": 42
    }
  ],
  "futureTop": { "nested": true }
}"#;
        let parsed = parse_sidecar(raw).unwrap();
        assert_eq!(parsed.source, "DSC01510.ARW");
        assert_eq!(parsed.extra["futureTop"], json!({ "nested": true }));
        assert_eq!(parsed.ops[0].op, "futureMagicAi");
        assert_eq!(parsed.ops[0].extra["vendorMeta"], json!(42));
        let bytes = to_pretty_json(&parsed).unwrap();
        assert!(bytes.ends_with(b"\n"));
        let again = parse_sidecar(std::str::from_utf8(&bytes).unwrap()).unwrap();
        assert_eq!(again, parsed);
    }

    #[test]
    fn folder_index_round_trip_and_unknown_fields() {
        let raw = r#"{
  "format": "photo-commander-folder",
  "version": 1,
  "items": {
    "b.jpg": { "rating": 5, "color": "green", "updatedAt": "2027-01-01T10:00:00Z", "custom": 1 },
    "a.jpg": { "rejected": true, "updatedAt": "2027-01-01T10:00:00Z" }
  },
  "extraRoot": "ok"
}"#;
        let parsed = parse_folder_index(raw).unwrap();
        let pretty = String::from_utf8(to_pretty_json(&parsed).unwrap()).unwrap();
        // deterministic sorted key order: a.jpg before b.jpg
        assert!(pretty.find("\"a.jpg\"").unwrap() < pretty.find("\"b.jpg\"").unwrap());
        assert!(pretty.ends_with('\n'));
        let again = parse_folder_index(&pretty).unwrap();
        assert_eq!(again, parsed);
    }

    #[test]
    fn hybrid_sync_prefers_newer_timestamp_and_handles_missing_index() {
        let older = PhotoTags {
            rating: 2,
            color: Some(ColorLabel::Red),
            rejected: false,
            updated_at: Some("2027-01-01T10:00:00Z".into()),
        };
        let newer = PhotoTags {
            rating: 5,
            color: Some(ColorLabel::Green),
            rejected: false,
            updated_at: Some("2027-01-01T10:00:00.500Z".into()),
        };
        assert_eq!(reconcile_tags(Some(&older), Some(&newer)), newer);
        assert_eq!(reconcile_tags(Some(&newer), Some(&older)), newer);
        // tie: folder index wins
        let same_time = PhotoTags {
            rating: 3,
            color: None,
            rejected: true,
            updated_at: Some("2027-01-01T10:00:00.000Z".into()),
        };
        assert_eq!(reconcile_tags(Some(&older), Some(&same_time)), older);
        // copied photo + sidecar without index
        assert_eq!(reconcile_tags(None, Some(&newer)), newer);
        assert_eq!(reconcile_tags(Some(&older), None), older);
        assert_eq!(reconcile_tags(None, None), PhotoTags::default());
    }

    #[test]
    fn patch_distinguishes_absent_color_from_clear_color() {
        let start = PhotoTags {
            rating: 3,
            color: Some(ColorLabel::Yellow),
            rejected: false,
            updated_at: None,
        };
        let p1: PhotoTagsPatch = serde_json::from_str(r#"{"rating":5}"#).unwrap();
        let after1 = apply_patch(&start, &p1, "2027-01-01T12:00:00.000Z").unwrap();
        assert_eq!(after1.rating, 5);
        assert_eq!(after1.color, Some(ColorLabel::Yellow));

        let p2: PhotoTagsPatch = serde_json::from_str(r#"{"color":null}"#).unwrap();
        let after2 = apply_patch(&after1, &p2, "2027-01-01T12:01:00.000Z").unwrap();
        assert_eq!(after2.rating, 5);
        assert_eq!(after2.color, None);

        let bad: PhotoTagsPatch = serde_json::from_str(r#"{"rating":6}"#).unwrap();
        assert_eq!(
            apply_patch(&start, &bad, "2027-01-01T12:00:00.000Z")
                .unwrap_err()
                .code,
            FsErrorCode::InvalidSidecar
        );
    }

    #[test]
    fn iso8601_round_trip() {
        for (iso, expected_ms) in [
            ("1970-01-01T00:00:00.000Z", 0i64),
            ("2027-01-01T11:20:00Z", 1_798_802_400_000),
            ("2027-01-01T11:20:00.500Z", 1_798_802_400_500),
            ("2024-02-29T23:59:59.999Z", 1_709_251_199_999),
        ] {
            let parsed = parse_iso8601_utc_ms(iso).unwrap();
            assert_eq!(parsed, expected_ms, "{iso}");
            let formatted = format_iso8601_utc_ms(parsed);
            assert_eq!(parse_iso8601_utc_ms(&formatted), Some(expected_ms));
        }
        assert!(now_iso8601_utc().ends_with('Z'));
    }

    #[test]
    fn edit_hash_ignores_disabled_ops() {
        let op = |id: &str, enabled: bool| EditOp {
            id: id.into(),
            op: "exposure".into(),
            enabled,
            label: None,
            params: json!({ "ev": 0.5 }),
            extra: BTreeMap::new(),
        };
        assert_eq!(canonical_edit_hash(&[]), None);
        assert_eq!(canonical_edit_hash(&[op("1", false)]), None);
        let h1 = canonical_edit_hash(&[op("1", true)]).unwrap();
        assert_eq!(h1.len(), 12);
        let h2 = canonical_edit_hash(&[op("1", true), op("2", false)]).unwrap();
        assert_eq!(h1, h2);
    }

    #[test]
    fn next_variant_id_increments_from_max_and_validates_labels() {
        assert_eq!(next_variant_id::<&str>(&[]).unwrap(), "01");
        assert_eq!(next_variant_id(&["01"]).unwrap(), "02");
        assert_eq!(next_variant_id(&["02"]).unwrap(), "03");
        assert_eq!(next_variant_id(&["01", "05"]).unwrap(), "06");
        assert_eq!(next_variant_id(&["99"]).unwrap(), "100");
        assert_eq!(validate_label(None).unwrap(), None);
        assert_eq!(validate_label(Some("   ".into())).unwrap(), None);
        assert_eq!(
            validate_label(Some(" S/W 16:9 ".into())).unwrap(),
            Some("S/W 16:9".into())
        );
        assert_eq!(
            validate_label(Some("a".repeat(MAX_LABEL_LEN + 1)))
                .unwrap_err()
                .code,
            FsErrorCode::InvalidSidecar
        );
        assert_eq!(
            validate_label(Some("bad\nline".into())).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );
    }
}
