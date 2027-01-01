//! DTOs shared with the frontend (prompts/001-mvp.design.md §4.1). Keep in sync by hand with
//! `src/app/core/library/library.models.ts`, `src/app/core/photos/photos.models.ts` and
//! `src/app/core/about/about.models.ts`: every change on both sides plus a test.

use crate::error::FsError;
use serde::{Deserialize, Serialize};

/// A folder. `path` is opaque for the frontend: never split or joined there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRef {
    pub path: String,
    pub name: String,
}

/// A start folder used before (desktop only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFolder {
    pub id: String,
    pub name: String,
    /// The path for display, e.g. `~/Pictures`.
    pub display: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// Desktop: `true`; Server: `PC_WRITABLE` (default `false`, A47).
    pub writable: bool,
    /// A native folder dialog exists.
    pub can_pick: bool,
    /// Desktop: `true`; Server: `PC_WRITABLE`.
    pub can_export_to_folder: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryState {
    /// The top nodes of the tree.
    pub roots: Vec<FolderRef>,
    pub recent: Vec<RecentFolder>,
    /// A native folder dialog exists.
    pub can_pick: bool,
    pub capabilities: Capabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderNode {
    pub path: String,
    pub name: String,
    /// Photos in the whole subtree; `None` = not known yet (A9), never counted for this.
    pub photos: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderListing {
    pub path: String,
    /// Where the folder lies, for display; empty for the list of the roots.
    pub location: String,
    pub parent: Option<String>,
    pub folders: Vec<FolderNode>,
    pub truncated: bool,
}

/// The answer of `open_folder`; the photos follow as [`ScanEvent`]s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFolder {
    pub scan_id: String,
    pub folder: FolderRef,
    /// From the root down to the folder itself.
    pub crumbs: Vec<FolderRef>,
    pub parent: Option<String>,
    pub recursive: bool,
}

/// The kind of a photo **by extension**: it decides what is listed. What a file is read with is
/// decided by its content (`image::decode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PhotoFormat {
    Jpeg,
    Png,
    Gif,
    Webp,
    Bmp,
    Tiff,
    Heic,
    Avif,
    Raw,
    Jxl,
    Psd,
    Hdr,
    Tga,
    Ico,
    Qoi,
    Pnm,
}

impl PhotoFormat {
    /// `ext` without the dot, any case. `None`: not a photo (SVG on purpose, A27).
    pub fn from_ext(ext: &str) -> Option<Self> {
        Some(match ext.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" | "jpe" | "jfif" => Self::Jpeg,
            "png" => Self::Png,
            "gif" => Self::Gif,
            "webp" => Self::Webp,
            "bmp" | "dib" => Self::Bmp,
            "tif" | "tiff" => Self::Tiff,
            "heic" | "heif" | "hif" => Self::Heic,
            "avif" => Self::Avif,
            "dng" | "cr2" | "cr3" | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2" | "raf"
            | "orf" | "rw2" | "rwl" | "pef" | "srw" | "mrw" | "erf" | "mef" | "3fr" | "fff"
            | "x3f" => Self::Raw,
            "jxl" => Self::Jxl,
            "psd" | "psb" => Self::Psd,
            "hdr" => Self::Hdr,
            "tga" => Self::Tga,
            "ico" => Self::Ico,
            "qoi" => Self::Qoi,
            "pbm" | "pgm" | "ppm" | "pam" | "pfm" | "pnm" => Self::Pnm,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoEntry {
    /// SHA-256 of the path (base) or `path + "\0" + variant`, first 16 hex digits (A13, A49).
    pub id: String,
    /// Always the base photo's 16-hex id (equals `id` when `variant` is `None`, A49).
    pub source_id: String,
    /// `None` for the base photo; `"01"`, `"02"`, ... for development variants (E24).
    pub variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_label: Option<String>,
    pub name: String,
    /// Path below the opened folder, segments joined with `/`: display, filter and sort only.
    pub rel: String,
    /// Upper case extension, the text of the badge (`NEF`).
    pub ext: String,
    pub format: PhotoFormat,
    pub size: u64,
    pub modified_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_hash: Option<String>,
}

/// Answer of `create_variant`: the new grid entry and its initial state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedVariant {
    pub entry: PhotoEntry,
    pub state: ItemState,
}

/// Full sidecar payload returned by `get_sidecar` and `save_sidecar` (A48, A52).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoSidecar {
    pub source: String,
    pub variant: Option<String>,
    pub label: Option<String>,
    pub tags: PhotoTags,
    pub ops: Vec<crate::sidecar::EditOp>,
    pub edit_hash: Option<String>,
    pub updated_at: Option<String>,
}

fn default_true() -> bool {
    true
}

/// Reusable edit operation without a photo-local `id` (presets and `batch_apply_ops`, A58).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOpTemplate {
    pub op: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub params: serde_json::Value,
}

/// Saved edit preset stored in `<config>/presets/<slug>.json` (A58).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditPreset {
    pub slug: String,
    pub name: String,
    pub ops: Vec<EditOpTemplate>,
    pub updated_at: String,
}

/// Strategy for `batch_apply_ops` when combining templates with existing photo ops (E32).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchOpMode {
    Append,
    ReplaceTypes,
    ReplaceAll,
}

/// Output image format for photo export (A57, E33).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Jpeg,
    Png,
    Webp,
    Tiff,
}

impl ExportFormat {
    pub fn ext(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
            Self::Tiff => "tiff",
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
            Self::Tiff => "image/tiff",
        }
    }
}

/// Target colour space for exported pixels and embedded ICC profile (A57).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExportColorSpace {
    Srgb,
    DisplayP3,
    Original,
}

/// Handling of filename collisions at the export destination (E33).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictPolicy {
    Unique,
    Skip,
    Overwrite,
}

/// Where exported photos are written (E33).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportDestination {
    Subfolder { name: String },
    Folder { path: String },
    Download,
}

/// Placement of a pure-Rust export text watermark (`A87`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WatermarkPosition {
    #[default]
    BottomRight,
    BottomLeft,
    Center,
    Tiled,
}

fn default_watermark_opacity() -> f32 {
    65.0
}

fn default_watermark_scale() -> f32 {
    1.0
}

/// Optional text watermark applied only to temporary exported images (`A87`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkSpec {
    pub text: String,
    #[serde(default)]
    pub position: WatermarkPosition,
    #[serde(default = "default_watermark_opacity")]
    pub opacity: f32,
    #[serde(default = "default_watermark_scale")]
    pub scale: f32,
}

/// Parameters for `export_photos` (A56, A57, A87, E33).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub scan_id: String,
    pub photo_ids: Vec<String>,
    pub format: ExportFormat,
    pub quality: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_depth: Option<u8>,
    #[serde(default)]
    pub max_side: Option<u32>,
    pub color_space: ExportColorSpace,
    pub keep_exif: bool,
    pub destination: ExportDestination,
    pub conflict: ConflictPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_sharpen: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark: Option<WatermarkSpec>,
}

/// Reusable export recipe stored under `<config>/export-profiles/<slug>.json` or built in (`A87`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProfile {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub builtin: bool,
    pub format: ExportFormat,
    pub quality: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_depth: Option<u8>,
    #[serde(default)]
    pub max_side: Option<u32>,
    pub color_space: ExportColorSpace,
    pub keep_exif: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_sharpen: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark: Option<WatermarkSpec>,
    pub updated_at: String,
}

/// Request payload for `save_export_profile` (`A87`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveExportProfileRequest {
    pub name: String,
    pub format: ExportFormat,
    pub quality: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_depth: Option<u8>,
    #[serde(default)]
    pub max_side: Option<u32>,
    pub color_space: ExportColorSpace,
    pub keep_exif: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_sharpen: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark: Option<WatermarkSpec>,
}

/// Client selection record stored exclusively under `<config>/proofing/<galleryId>.json` (`A88`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofingPick {
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub rating: u8,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub updated_at: String,
}

/// Summary of client proofing picks for one gallery (`A88`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofingGalleryPicks {
    pub gallery_id: String,
    pub picks: std::collections::BTreeMap<String, ProofingPick>,
}

/// Immediate return value of `export_photos` before progress events stream (A56).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportStarted {
    pub total: usize,
}

/// Progress and completion events of `export_photos` (A56).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportEvent {
    Started {
        total: usize,
    },
    FileDone {
        id: String,
        output_name: String,
        done: usize,
        total: usize,
    },
    FileSkipped {
        id: String,
        reason: String,
        done: usize,
        total: usize,
    },
    FileFailed {
        id: String,
        error: FsError,
        done: usize,
        total: usize,
    },
    Done {
        written: usize,
        skipped: usize,
        failed: usize,
        duration_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        download_token: Option<String>,
    },
    Cancelled {
        written: usize,
    },
}

/// Short metadata: status bar and sorting.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoMeta {
    /// Upright size in pixels.
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// The clock of the camera without a time zone, as if it were UTC.
    pub taken_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focal_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aperture: Option<f64>,
    /// Ready for display: `1/250`, `2.5`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exposure: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iso: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WhiteBalance {
    Auto,
    Manual,
}

/// Everything the inspector shows.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoInfo {
    #[serde(flatten)]
    pub meta: PhotoMeta,
    /// Desktop: the full path; server: name of the root + `rel`.
    pub location: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub make: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens: Option<String>,
    #[serde(rename = "focal35Mm", skip_serializing_if = "Option::is_none")]
    pub focal35_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bias: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub white_balance: Option<WhiteBalance>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flash: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orientation: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_space: Option<String>,
    /// Of a raw whose sensor data can be developed: the picture the camera put into it. Then
    /// `width` and `height` are those of the sensor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<PixelSize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PixelSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStats {
    pub photos: u64,
    pub dirs: u64,
    pub unreadable_dirs: u64,
    pub skipped: u64,
    /// The scan stopped at the limit (A12).
    pub truncated: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorLabel {
    Red,
    Yellow,
    Green,
    Blue,
}

/// Tags attached to a photo or development variant (E21–E23).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoTags {
    pub rating: u8,
    pub color: Option<ColorLabel>,
    pub rejected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

impl PhotoTags {
    pub fn is_empty(&self) -> bool {
        self.rating == 0 && self.color.is_none() && !self.rejected
    }
}

fn deserialize_some_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Partial tag update sent by `set_tags`: omitted fields stay unchanged, `color: null` clears it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoTagsPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<u8>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some_option"
    )]
    pub color: Option<Option<ColorLabel>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<bool>,
}

/// Per-item tag and edit status, kept beside [`PhotoEntry`] so the grid keeps entry identity (A30).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemState {
    pub id: String,
    pub tags: PhotoTags,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit_hash: Option<String>,
    pub op_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCount {
    pub path: String,
    pub photos: u64,
}

/// Events of `open_folder`; at most 2 000 photos each.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ScanEvent {
    Cached {
        photos: Vec<PhotoEntry>,
        scanned_at: i64,
        complete: bool,
    },
    CachedMore {
        photos: Vec<PhotoEntry>,
        complete: bool,
    },
    Started {
        first_scan: bool,
    },
    Batch {
        photos: Vec<PhotoEntry>,
    },
    Progress {
        photos: u64,
        dirs: u64,
    },
    Diff {
        added: Vec<PhotoEntry>,
        removed: Vec<String>,
        changed: Vec<PhotoEntry>,
    },
    /// Numbers for the tree (A9).
    Counts {
        items: Vec<FolderCount>,
    },
    /// Tag and edit states for photos of this scan (A48, A62).
    States {
        items: Vec<ItemState>,
    },
    Done {
        scanned_at: i64,
        stats: ScanStats,
    },
    Cancelled,
    Failed {
        error: FsError,
        cache_kept: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaItem {
    pub id: String,
    pub meta: PhotoMeta,
}

/// Events of `read_metadata`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MetaEvent {
    Progress { done: u64, total: u64 },
    Items { items: Vec<MetaItem> },
    Done { cancelled: bool },
}

/// Data for the About dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub os: String,
    pub arch: String,
}

/// What the image caches hold (settings dialog).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheUsage {
    pub thumb_files: u64,
    pub thumb_bytes: u64,
    pub preview_files: u64,
    pub preview_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheKind {
    Thumbs,
    Previews,
    All,
}

/// Target anatomical/semantic region for local mask detection (Design 009 §6.1, Design 010 §5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MaskTarget {
    Teeth,
    Eyes,
    Iris,
    Glasses,
    Catchlight,
    Blemishes,
    Skin,
    SkinTone,
    UnderEyes,
    Wrinkles,
    FaceContour,
    Lips,
    DodgeBurn,
    QuickPortrait,
    BeautySuite,
    Subject,
    Background,
    PortraitBokeh,
}

/// Beauty style preset for `MaskTarget::BeautySuite` and Smart Portrait Profiles (`A78`, `E45`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PortraitStyle {
    #[default]
    Natural,
    Studio,
    Editorial,
}

/// Normalized seed click coordinate `[0, 1]²` for Smart-Seed detection (Design 009 §5.1, §6.1).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskSeedPoint {
    pub x: f32,
    pub y: f32,
}

/// Request payload for `detect_portrait_masks` (Design 009 §6.1, Design 010 §5.2, A69).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectMasksRequest {
    pub scan_id: String,
    pub photo_id: String,
    pub target: MaskTarget,
    /// Optional edit ops preceding the target position in the chain; omitted -> uses saved sidecar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops_before: Option<Vec<crate::sidecar::EditOp>>,
    /// 1..=16 click seeds (Stage B); omitted -> automatic zero-click face detection (Stage A).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seeds: Option<Vec<MaskSeedPoint>>,
    /// Optional 0-based face indices for group-photo person selection (Design 010 §5.2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub face_indices: Option<Vec<usize>>,
    /// Optional master intensity `0..=100` (default `60`) scaling generated retouch strengths.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intensity: Option<f32>,
    /// Optional beauty style template (`natural | studio | editorial`) for `beautySuite`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<PortraitStyle>,
}

/// Request payload for `apply_portrait_profile` (Smart Portrait Batch, `A78`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortraitProfileRequest {
    pub scan_id: String,
    pub photo_ids: Vec<String>,
    /// `"quickPortrait"` (default) or `"beautySuite"`.
    #[serde(default = "default_portrait_profile_target")]
    pub target: MaskTarget,
    #[serde(default)]
    pub style: PortraitStyle,
    /// Master intensity `0..=100` (default `60`).
    #[serde(default = "default_portrait_intensity")]
    pub intensity: f32,
}

fn default_portrait_profile_target() -> MaskTarget {
    MaskTarget::QuickPortrait
}

fn default_portrait_intensity() -> f32 {
    60.0
}

/// Summary returned by `apply_portrait_profile` (`A78`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortraitProfileBatchResult {
    pub items: Vec<ItemState>,
    pub applied: usize,
    pub skipped: usize,
}

/// Standardized headshot aspect presets (`A83`, `E53`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HeadshotPreset {
    #[default]
    Square1x1,
    Portrait4x5,
    Classic2x3,
    Passport,
}

fn default_headshot_eye_line() -> f32 {
    0.36
}

fn default_headshot_face_scale() -> f32 {
    0.34
}

fn default_series_strength() -> f32 {
    85.0
}

/// Request payload for `apply_headshot_framing` (`A83`, `E53`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadshotFramingRequest {
    pub scan_id: String,
    pub photo_ids: Vec<String>,
    #[serde(default)]
    pub preset: HeadshotPreset,
    #[serde(default = "default_headshot_eye_line")]
    pub eye_line: f32,
    #[serde(default = "default_headshot_face_scale")]
    pub face_scale: f32,
    #[serde(default = "default_true")]
    pub straighten: bool,
    #[serde(default)]
    pub dry_run: bool,
}

/// Per-photo suggested `crop` op returned by `apply_headshot_framing` (`A83`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadshotFramingItem {
    pub photo_id: String,
    pub crop_op: crate::sidecar::EditOp,
}

/// Response payload of `apply_headshot_framing` (`A83`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadshotFramingResult {
    pub applied: usize,
    pub skipped: usize,
    pub items: Vec<ItemState>,
    pub suggested_ops: Vec<HeadshotFramingItem>,
}

/// Request payload for `match_series_look` (`A84`, `E54`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesMatchRequest {
    pub scan_id: String,
    pub reference_photo_id: String,
    pub target_photo_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub match_exposure: bool,
    #[serde(default = "default_true")]
    pub match_white_balance: bool,
    #[serde(default = "default_series_strength")]
    pub strength: f32,
}

/// Response payload of `match_series_look` (`A84`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesMatchResult {
    pub applied: usize,
    pub skipped: usize,
    pub items: Vec<ItemState>,
}

/// Normalized bounding box of a detected mask region in `[0, 1]²`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedMaskBounds {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// One detected semantic region with ready-to-use polygon shape and Oklab calibration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedMaskRegion {
    pub id: String,
    pub label: String,
    pub confidence: f32,
    pub bounds: DetectedMaskBounds,
    pub shape: serde_json::Value,
    pub range: serde_json::Value,
    pub floor_b: f32,
}

/// Detection pipeline method that produced a [`DetectMasksResponse`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetectMasksMethod {
    Seed,
    AutoFace,
}

/// Response payload of `detect_portrait_masks` (Design 009 §6.1, Design 010 §5.2, A69, A77).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectMasksResponse {
    pub method: DetectMasksMethod,
    pub regions: Vec<DetectedMaskRegion>,
    pub suggested_op: Option<crate::sidecar::EditOp>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggested_ops: Vec<crate::sidecar::EditOp>,
}

/// Eye openness classification derived from FaceMesh Eye Aspect Ratio (`A79`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EyeBlinkState {
    Open,
    Squinting,
    Closed,
}

/// Per-face eye sharpness and blink analysis report (`A79`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FaceQualityReport {
    pub face_index: usize,
    pub bounds: DetectedMaskBounds,
    pub left_eye: [f32; 2],
    pub right_eye: [f32; 2],
    pub best_eye: [f32; 2],
    pub ear: f32,
    pub blink: EyeBlinkState,
    pub sharpness: f32,
}

/// Per-photo portrait quality summary for fast culling and eye zoom (`A79`, `E47`, `E49`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoQualityReport {
    pub photo_id: String,
    pub face_count: usize,
    pub any_closed: bool,
    pub any_squinting: bool,
    pub best_sharpness: f32,
    pub primary_eye: Option<[f32; 2]>,
    pub faces: Vec<FaceQualityReport>,
}

/// Request payload for `analyze_portrait_quality` (`A79`, strictly read-only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeQualityRequest {
    pub scan_id: String,
    pub photo_ids: Vec<String>,
}

/// Response payload of `analyze_portrait_quality` (`A79`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeQualityResponse {
    pub items: Vec<PhotoQualityReport>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_have_the_shape_the_frontend_expects() {
        let e = ScanEvent::CachedMore {
            photos: vec![],
            complete: true,
        };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"cachedMore","photos":[],"complete":true}"#
        );
        let e = ScanEvent::Started { first_scan: true };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"started","firstScan":true}"#
        );
        assert_eq!(
            serde_json::to_string(&ScanEvent::Cancelled).unwrap(),
            r#"{"kind":"cancelled"}"#
        );
        let exp = ExportEvent::Done {
            written: 2,
            skipped: 1,
            failed: 0,
            duration_ms: 42,
            download_token: Some("abc".into()),
        };
        assert_eq!(
            serde_json::to_string(&exp).unwrap(),
            r#"{"kind":"done","written":2,"skipped":1,"failed":0,"durationMs":42,"downloadToken":"abc"}"#
        );
        let dest = ExportDestination::Subfolder {
            name: "jpg-out".into(),
        };
        assert_eq!(
            serde_json::to_string(&dest).unwrap(),
            r#"{"kind":"subfolder","name":"jpg-out"}"#
        );
        assert_eq!(
            serde_json::to_string(&ExportDestination::Download).unwrap(),
            r#"{"kind":"download"}"#
        );
    }

    #[test]
    fn info_carries_the_short_metadata_flat() {
        let info = PhotoInfo {
            meta: PhotoMeta {
                width: Some(3),
                iso: Some(100),
                ..Default::default()
            },
            location: "/a".into(),
            focal35_mm: Some(35.0),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&info).unwrap(),
            r#"{"width":3,"height":null,"takenMs":null,"iso":100,"location":"/a","focal35Mm":35.0}"#
        );
    }

    #[test]
    fn extensions_decide_what_is_listed() {
        assert_eq!(PhotoFormat::from_ext("JPG"), Some(PhotoFormat::Jpeg));
        assert_eq!(PhotoFormat::from_ext("cr3"), Some(PhotoFormat::Raw));
        assert_eq!(PhotoFormat::from_ext("heif"), Some(PhotoFormat::Heic));
        assert_eq!(PhotoFormat::from_ext("svg"), None);
        assert_eq!(PhotoFormat::from_ext("xmp"), None);
    }

    #[test]
    fn portrait_quality_dtos_serialise_in_camel_case() {
        let resp = AnalyzeQualityResponse {
            items: vec![PhotoQualityReport {
                photo_id: "0123456789abcdef".into(),
                face_count: 1,
                any_closed: false,
                any_squinting: true,
                best_sharpness: 82.5,
                primary_eye: Some([0.45, 0.35]),
                faces: vec![FaceQualityReport {
                    face_index: 0,
                    bounds: DetectedMaskBounds {
                        x: 0.3,
                        y: 0.2,
                        width: 0.4,
                        height: 0.5,
                    },
                    left_eye: [0.45, 0.35],
                    right_eye: [0.55, 0.35],
                    best_eye: [0.45, 0.35],
                    ear: 0.21,
                    blink: EyeBlinkState::Squinting,
                    sharpness: 82.5,
                }],
            }],
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["items"][0]["photoId"], "0123456789abcdef");
        assert_eq!(v["items"][0]["faceCount"], 1);
        assert_eq!(v["items"][0]["anyClosed"], false);
        assert_eq!(v["items"][0]["anySquinting"], true);
        assert_eq!(v["items"][0]["bestSharpness"], 82.5);
        assert_eq!(v["items"][0]["faces"][0]["blink"], "squinting");
        assert_eq!(v["items"][0]["faces"][0]["faceIndex"], 0);
    }

    #[test]
    fn headshot_and_series_dtos_serialise_in_camel_case() {
        let req: HeadshotFramingRequest = serde_json::from_value(serde_json::json!({
            "scanId": "s1",
            "photoIds": ["p1"],
            "preset": "portrait4x5",
            "dryRun": true
        }))
        .unwrap();
        assert_eq!(req.preset, HeadshotPreset::Portrait4x5);
        assert!(req.dry_run);
        assert!(req.straighten);
        assert!((req.eye_line - 0.36).abs() < 1e-6);

        let sreq: SeriesMatchRequest = serde_json::from_value(serde_json::json!({
            "scanId": "s1",
            "referencePhotoId": "p1",
            "targetPhotoIds": ["p2"]
        }))
        .unwrap();
        assert!(sreq.match_exposure);
        assert!(sreq.match_white_balance);
        assert!((sreq.strength - 85.0).abs() < 1e-6);
    }
}
