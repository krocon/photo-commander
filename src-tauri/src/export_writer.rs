//! Controlled photo export rendering, encoding, colour management, EXIF sanitisation,
//! original-protection enforcement and Store-ZIP packaging (A46, A56, A57, E33).
//!
//! This module is the second audited photo-folder writer registered in `write_guard.rs`
//! (`MAY_WRITE` + `PHOTO_FOLDER_WRITERS`). It guarantees:
//! 1. **Ironclad original protection (`A46`, `E33`)**: no source original photo, scanned library
//!    original, or existing photo inside a source folder is ever overwritten or touched
//!    (checked canonically, case-insensitively across OS/NAS filesystems, and by Unix inode).
//! 2. **No symlink traversal**: target folders and files that are symbolic links are refused;
//!    server-mode folder targets remain strictly inside [`LinkGuard`].
//! 3. **Atomic writes**: finished files and download archives are written to temp files and
//!    renamed atomically; cancelled or failed runs leave zero orphaned temp files.

use crate::error::{FsError, FsErrorCode};
use crate::folders::{self, LinkGuard};
use crate::fs_atomic::{is_real_dir, write_atomic};
use crate::image::budget::Budget;
use crate::image::decode::{self, Kind, Source};
use crate::image::develop;
use crate::image::edit::{self, RenderQuality, WorkingImage, linear_to_srgb};
use crate::image::raw;
use crate::image::render;
use crate::listener::lock;
use crate::model::{
    ConflictPolicy, ExportColorSpace, ExportDestination, ExportFormat, ExportRequest,
};
use crate::paths;
use crate::photo_file::PhotoFile;
use crate::photo_registry::RegisteredEntry;
use crate::scan;
use crate::sidecar_store;
use craft_cms::{Builtin, ColorSpace, Intent, Profile, Transform};
use craft_image_codecs::{
    ChannelLayout, EncodeOptions, Format, Image, Metadata, PngCompression, SampleType,
    TiffCompression,
};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub const EXPORTS_DIR_NAME: &str = "exports";
const MAX_SUBFOLDER_LEN: usize = 120;
const MAX_TEMPLATE_LEN: usize = 120;
const MAX_VARIANT_SLUG_LEN: usize = 48;
const MAX_STEM_LEN: usize = 180;
const MAX_UNIQUE_ATTEMPTS: u32 = 9999;
const MAX_EXIF_BYTES: usize = 2 << 20;
const DEFAULT_NAME_TEMPLATE: &str = "{stem}{variantSuffix}";

/// Precomputed set of immutable original photo paths for an export batch (A46, E33).
#[derive(Debug, Default)]
pub struct ProtectedOriginals {
    canonical: HashSet<PathBuf>,
    folded: HashSet<(PathBuf, String)>,
}

impl ProtectedOriginals {
    pub fn from_paths<I, P>(paths_iter: I) -> Self
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        let mut set = Self::default();
        for p in paths_iter {
            set.insert(p.as_ref());
        }
        set
    }

    pub fn insert(&mut self, path: &Path) {
        let real = paths::real(path);
        if let (Some(parent), Some(name)) =
            (real.parent(), real.file_name().and_then(|n| n.to_str()))
        {
            self.folded
                .insert((parent.to_path_buf(), name.to_lowercase()));
        }
        self.canonical.insert(real);
    }

    /// Returns `true` if writing to `target` would touch `source_photo`, any scanned library
    /// original, or any existing photo inside `source_photo`'s folder (case-insensitively and
    /// across symlinks / hard links / bind mounts).
    pub fn is_protected(&self, target: &Path, source_photo: &Path) -> bool {
        let target_real = paths::real(target);
        let source_real = paths::real(source_photo);
        if target_real == source_real || self.canonical.contains(&target_real) {
            return true;
        }
        if let (Some(tp), Some(tn)) = (
            target_real.parent(),
            target_real.file_name().and_then(|n| n.to_str()),
        ) {
            let lower = tn.to_lowercase();
            if self.folded.contains(&(tp.to_path_buf(), lower.clone())) {
                return true;
            }
            if let (Some(sp), Some(sn)) = (
                source_real.parent(),
                source_real.file_name().and_then(|n| n.to_str()),
            ) {
                if tp == sp && lower == sn.to_lowercase() {
                    return true;
                }
                // Refuse overwriting ANY existing photo file inside the source photo's folder.
                if same_directory(tp, sp)
                    && fs::symlink_metadata(target).is_ok()
                    && scan::format_of(tn).is_some()
                {
                    return true;
                }
            }
            // Extra defense in depth: if an existing file has its own Photo Commander sidecar,
            // treat it as an original photo in a library folder.
            if fs::symlink_metadata(target).is_ok()
                && scan::format_of(tn).is_some()
                && fs::symlink_metadata(tp.join(format!("{tn}.json"))).is_ok()
            {
                return true;
            }
        }
        #[cfg(unix)]
        {
            same_inode(target, source_photo)
        }
        #[cfg(not(unix))]
        {
            false
        }
    }
}

#[cfg(unix)]
fn same_inode(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(ma), Ok(mb)) => (ma.dev(), ma.ino()) == (mb.dev(), mb.ino()),
        _ => false,
    }
}

fn same_directory(a: &Path, b: &Path) -> bool {
    let same_path = a == b || paths::real(a) == paths::real(b);
    #[cfg(unix)]
    {
        same_path || same_inode(a, b)
    }
    #[cfg(not(unix))]
    {
        same_path
    }
}

/// Validates a single-segment export subfolder name (no `/`, `\`, `..`, `.`, leading `.` or
/// control characters).
pub fn validate_subfolder_name(raw: &str) -> Result<String, FsError> {
    let invalid = |msg: &str| FsError::new(FsErrorCode::InvalidPath, msg, None);
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SUBFOLDER_LEN {
        return Err(invalid("export subfolder name must be 1..=120 characters"));
    }
    if trimmed.starts_with('.')
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', '\0', ':'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(invalid(
            "export subfolder must be a single safe folder name",
        ));
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_owned()),
        _ => Err(invalid("export subfolder must be a single path segment")),
    }
}

/// Validates an optional export filename template.
pub fn validate_name_template(raw: &str) -> Result<(), FsError> {
    let invalid = |msg: &str| FsError::new(FsErrorCode::InvalidPath, msg, None);
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TEMPLATE_LEN {
        return Err(invalid("name template must be 1..=120 characters"));
    }
    if trimmed.contains(['/', '\\', '\0'])
        || trimmed.contains("..")
        || trimmed.chars().any(char::is_control)
    {
        return Err(invalid("name template contains invalid path characters"));
    }
    Ok(())
}

/// Validates an `ExportDestination::Folder` path against app dirs, symlinks, and (on server)
/// `LinkGuard`.
pub fn validate_folder_destination(
    raw: &str,
    restrict_to_guard: bool,
    guard: &LinkGuard,
    app_dirs: &[PathBuf],
) -> Result<PathBuf, FsError> {
    let path = paths::validate(raw)?;
    if app_dirs.iter().any(|own| paths::overlap(own, &path)) {
        return Err(FsError::new(
            FsErrorCode::OverlapsAppData,
            "export folder must not overlap app data folders",
            Some(&path),
        ));
    }
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_symlink() => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "export folder must not be a symbolic link",
                Some(&path),
            ));
        }
        Ok(meta) if !meta.is_dir() => {
            return Err(FsError::new(
                FsErrorCode::NotADirectory,
                "export destination is not a folder",
                Some(&path),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(FsError::from_io(&e, &path)),
    }
    let real = paths::real(&path);
    if app_dirs.iter().any(|own| paths::overlap(own, &real)) {
        return Err(FsError::new(
            FsErrorCode::OverlapsAppData,
            "export folder must not overlap app data folders",
            Some(&path),
        ));
    }
    if restrict_to_guard {
        if !guard.contains(&real) {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "export folder is outside allowed roots",
                Some(&path),
            ));
        }
        let no_link = guard.roots().iter().any(|root| {
            let root_real = paths::real(root);
            real.starts_with(&root_real) && folders::without_links(&root_real, &path)
        });
        if !no_link {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "export folder path contains a symbolic link",
                Some(&path),
            ));
        }
    }
    Ok(path)
}

/// Sanitizes a variant label into a filename-safe lowercase ASCII slug (e.g. `"S/W 16:9"` ->
/// `"s-w-16-9"`). Returns `None` if no alphanumeric characters survive.
pub fn sanitize_variant_slug(label: &str) -> Option<String> {
    let mut out = String::with_capacity(label.len().min(MAX_VARIANT_SLUG_LEN));
    let mut prev_dash = true;
    let push_ascii = |s: &mut String, prev: &mut bool, text: &str| {
        for b in text.bytes() {
            if s.len() >= MAX_VARIANT_SLUG_LEN {
                break;
            }
            s.push(b as char);
            *prev = false;
        }
    };
    for ch in label.chars() {
        if out.len() >= MAX_VARIANT_SLUG_LEN {
            break;
        }
        match ch {
            'ä' | 'Ä' => push_ascii(&mut out, &mut prev_dash, "ae"),
            'ö' | 'Ö' => push_ascii(&mut out, &mut prev_dash, "oe"),
            'ü' | 'Ü' => push_ascii(&mut out, &mut prev_dash, "ue"),
            'ß' => push_ascii(&mut out, &mut prev_dash, "ss"),
            c if c.is_ascii_alphanumeric() => {
                out.push(c.to_ascii_lowercase());
                prev_dash = false;
            }
            _ => {
                if !prev_dash && out.len() + 1 < MAX_VARIANT_SLUG_LEN {
                    out.push('-');
                    prev_dash = true;
                }
            }
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    (!out.is_empty()).then_some(out)
}

/// Builds the output filename stem (without extension) from photo name, optional variant id and
/// optional variant label according to `name_template` (default `"{stem}{variantSuffix}"`).
pub fn render_output_stem(
    photo_name: &str,
    variant: Option<&str>,
    variant_label: Option<&str>,
    name_template: Option<&str>,
    index: usize,
) -> String {
    let stem = Path::new(photo_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("photo");
    let variant_suffix = match variant {
        None => String::new(),
        Some(nn) => match variant_label.and_then(sanitize_variant_slug) {
            Some(slug) => format!("-{slug}"),
            None => format!("-{nn}"),
        },
    };
    let template = name_template
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(DEFAULT_NAME_TEMPLATE);
    let rendered = template
        .replace("{stem}", stem)
        .replace("{variantSuffix}", &variant_suffix)
        .replace("{variant}", variant.unwrap_or(""))
        .replace("{index}", &(index + 1).to_string());
    let mut clean: String = rendered
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    while clean.starts_with('.') || clean.starts_with(' ') {
        clean.remove(0);
    }
    clean = clean.trim_end().to_owned();
    if clean.chars().count() > MAX_STEM_LEN {
        clean = clean.chars().take(MAX_STEM_LEN).collect();
    }
    if clean.is_empty() || clean == "." || clean == ".." {
        "export".into()
    } else {
        clean
    }
}

/// Outcome of reserving a target file path before rendering/writing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetPlan {
    Write {
        target_dir: PathBuf,
        target_path: PathBuf,
        output_name: String,
        restrict_to_guard: bool,
    },
    Skip {
        reason: String,
    },
}

/// Resolves and reserves a non-colliding, original-safe output path in a target folder.
/// Checked both before rendering (fast rejection / skip) and again before writing.
#[allow(clippy::too_many_arguments)]
pub fn plan_folder_target(
    source_photo: &Path,
    destination: &ExportDestination,
    conflict: ConflictPolicy,
    base_stem: &str,
    ext: &str,
    restrict_folder_to_guard: bool,
    guard: &LinkGuard,
    app_dirs: &[PathBuf],
    protected: &ProtectedOriginals,
    reserved: &Mutex<HashSet<(PathBuf, String)>>,
) -> Result<TargetPlan, FsError> {
    let (target_dir, must_be_in_guard) = match destination {
        ExportDestination::Subfolder { name } => {
            let safe = validate_subfolder_name(name)?;
            let parent = source_photo.parent().ok_or_else(|| {
                FsError::new(FsErrorCode::InvalidPath, "photo has no parent folder", None)
            })?;
            if !guard.allows(parent) {
                return Err(FsError::new(
                    FsErrorCode::OutsideLibrary,
                    "source folder is outside allowed roots",
                    Some(parent),
                ));
            }
            let dir = parent.join(safe);
            match fs::symlink_metadata(&dir) {
                Ok(m) if m.is_symlink() => {
                    return Err(FsError::new(
                        FsErrorCode::OutsideLibrary,
                        "export subfolder must not be a symbolic link",
                        Some(&dir),
                    ));
                }
                Ok(m) if !m.is_dir() => {
                    return Err(FsError::new(
                        FsErrorCode::NotADirectory,
                        "export subfolder path is not a directory",
                        Some(&dir),
                    ));
                }
                Ok(_) if !guard.allows(&dir) => {
                    return Err(FsError::new(
                        FsErrorCode::OutsideLibrary,
                        "export subfolder resolves outside allowed roots",
                        Some(&dir),
                    ));
                }
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(FsError::from_io(&e, &dir)),
            }
            (dir, true)
        }
        ExportDestination::Folder { path } => (
            validate_folder_destination(path, restrict_folder_to_guard, guard, app_dirs)?,
            restrict_folder_to_guard,
        ),
        ExportDestination::Download => {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                "download destination does not write to a folder",
                None,
            ));
        }
    };

    let dir_key = paths::real(&target_dir);
    let mut lock_set = lock(reserved);

    let candidate_name = format!("{base_stem}.{ext}");
    let candidate_path = target_dir.join(&candidate_name);

    match conflict {
        ConflictPolicy::Overwrite => {
            if protected.is_protected(&candidate_path, source_photo) {
                return Err(FsError::new(
                    FsErrorCode::WouldOverwriteOriginal,
                    "refusing to overwrite original photo file",
                    Some(&candidate_path),
                ));
            }
            if fs::symlink_metadata(&candidate_path).is_ok_and(|m| m.is_symlink()) {
                return Err(FsError::new(
                    FsErrorCode::OutsideLibrary,
                    "refusing to overwrite a symbolic link",
                    Some(&candidate_path),
                ));
            }
            lock_set.insert((dir_key, candidate_name.to_lowercase()));
            Ok(TargetPlan::Write {
                target_dir,
                target_path: candidate_path,
                output_name: candidate_name,
                restrict_to_guard: must_be_in_guard,
            })
        }
        ConflictPolicy::Skip => {
            let exists = fs::symlink_metadata(&candidate_path).is_ok();
            let already_reserved =
                lock_set.contains(&(dir_key.clone(), candidate_name.to_lowercase()));
            if exists || already_reserved || protected.is_protected(&candidate_path, source_photo) {
                return Ok(TargetPlan::Skip {
                    reason: "already_exists".into(),
                });
            }
            lock_set.insert((dir_key, candidate_name.to_lowercase()));
            Ok(TargetPlan::Write {
                target_dir,
                target_path: candidate_path,
                output_name: candidate_name,
                restrict_to_guard: must_be_in_guard,
            })
        }
        ConflictPolicy::Unique => {
            for attempt in 0..=MAX_UNIQUE_ATTEMPTS {
                let name = if attempt == 0 {
                    candidate_name.clone()
                } else {
                    format!("{base_stem}_{attempt}.{ext}")
                };
                let path = target_dir.join(&name);
                let key = (dir_key.clone(), name.to_lowercase());
                if !lock_set.contains(&key)
                    && fs::symlink_metadata(&path).is_err()
                    && !protected.is_protected(&path, source_photo)
                {
                    lock_set.insert(key);
                    return Ok(TargetPlan::Write {
                        target_dir,
                        target_path: path,
                        output_name: name,
                        restrict_to_guard: must_be_in_guard,
                    });
                }
            }
            Err(FsError::new(
                FsErrorCode::Io,
                "could not find a unique export filename",
                Some(&target_dir),
            ))
        }
    }
}

/// Allocates a unique entry name for a download archive so colliding stems across folders never
/// create duplicate ZIP entries.
pub fn reserve_download_name(
    base_stem: &str,
    ext: &str,
    reserved: &Mutex<HashSet<String>>,
) -> Result<String, FsError> {
    let mut set = lock(reserved);
    for attempt in 0..=MAX_UNIQUE_ATTEMPTS {
        let name = if attempt == 0 {
            format!("{base_stem}.{ext}")
        } else {
            format!("{base_stem}_{attempt}.{ext}")
        };
        if set.insert(name.to_lowercase()) {
            return Ok(name);
        }
    }
    Err(FsError::new(
        FsErrorCode::Io,
        "could not allocate unique archive entry name",
        None,
    ))
}

/// Re-verifies original-protection and symlink invariants, creates `target_dir` if needed, and
/// atomically writes `bytes` to `target_path`.
pub fn write_export_file(
    target_dir: &Path,
    target_path: &Path,
    source_photo: &Path,
    bytes: &[u8],
    restrict_to_guard: bool,
    guard: &LinkGuard,
    protected: &ProtectedOriginals,
) -> Result<(), FsError> {
    // Hard re-check against originals right before disk write (A46, E33).
    if protected.is_protected(target_path, source_photo) {
        return Err(FsError::new(
            FsErrorCode::WouldOverwriteOriginal,
            "refusing to overwrite original photo file",
            Some(target_path),
        ));
    }
    match fs::symlink_metadata(target_dir) {
        Ok(m) if m.is_symlink() => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "export folder must not be a symbolic link",
                Some(target_dir),
            ));
        }
        Ok(m) if !m.is_dir() => {
            return Err(FsError::new(
                FsErrorCode::NotADirectory,
                "export destination is not a folder",
                Some(target_dir),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if restrict_to_guard && !guard.contains(&paths::real(target_dir)) {
                return Err(FsError::new(
                    FsErrorCode::OutsideLibrary,
                    "export folder is outside allowed roots",
                    Some(target_dir),
                ));
            }
            fs::create_dir_all(target_dir).map_err(|e| FsError::from_io(&e, target_dir))?;
        }
        Err(e) => return Err(FsError::from_io(&e, target_dir)),
    }
    if restrict_to_guard && !guard.allows(target_dir) {
        return Err(FsError::new(
            FsErrorCode::OutsideLibrary,
            "export folder resolves outside allowed roots",
            Some(target_dir),
        ));
    }
    match fs::symlink_metadata(target_path) {
        Ok(m) if m.is_symlink() => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "refusing to overwrite a symbolic link",
                Some(target_path),
            ));
        }
        Ok(m) if !m.is_file() => {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                "export target exists and is not a regular file",
                Some(target_path),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(FsError::from_io(&e, target_path)),
    }
    write_atomic(target_path, bytes).map_err(|e| FsError::from_io(&e, target_path))
}

// ---------------------------------------------------------------------------
// Full-resolution rendering, colour management, EXIF handling and encoding
// ---------------------------------------------------------------------------

/// Rendered photo ready to be written to disk or packaged in a download archive.
pub struct RenderedExport {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Loads `entry`'s variant label from its sidecar (if any), for output filename computation.
pub fn variant_label_for(entry: &RegisteredEntry, guard: &LinkGuard) -> Option<String> {
    let variant = entry.variant.as_deref()?;
    sidecar_store::get_sidecar(&entry.path, Some(variant), guard)
        .ok()
        .and_then(|sc| sc.label)
}

/// Runs the full-resolution export pipeline for one photo or variant:
/// 1. Full sensor linear RAW development (`develop_linear(..., 0)`) or full decode.
/// 2. Active non-destructive `ops` in linear `f32` at [`RenderQuality::High`].
/// 3. Optional `max_side` Catmull-Rom downscaling in linear `f32`.
/// 4. Colour space conversion (`srgb` / `displayP3` / `original`) via `craft-cms`.
/// 5. EXIF extraction, Orientation=1 rewrite, IFD1 thumbnail removal & pixel-size update (or full
///    strip when `keep_exif == false`).
/// 6. Encoding into JPEG, PNG (8/16-bit), WebP or TIFF (8/16-bit).
///
/// Returns `Ok(None)` if `is_alive()` becomes `false` mid-pipeline.
pub fn render_photo(
    entry: &RegisteredEntry,
    req: &ExportRequest,
    guard: &LinkGuard,
    budget: &Budget,
    is_alive: &(dyn Fn() -> bool + Sync),
) -> Result<Option<RenderedExport>, FsError> {
    if !is_alive() {
        return Ok(None);
    }

    let sidecar = sidecar_store::get_sidecar(&entry.path, entry.variant.as_deref(), guard)?;
    let parsed_ops = edit::ops::parse_ops(&sidecar.ops)?;
    let active_ops = edit::ops::active_known_ops(&parsed_ops);

    let photo = PhotoFile::open(&entry.path, guard)?;
    let source = Source::read(&photo)?;
    let raw_exif = if req.keep_exif {
        extract_exif_bytes(&photo, &source)
    } else {
        None
    };

    if !is_alive() {
        return Ok(None);
    }

    let mut work = decode_full_working(&photo, source, budget, is_alive)?;
    let Some(mut img) = work.take() else {
        return Ok(None);
    };

    if !is_alive() {
        return Ok(None);
    }
    if !active_ops.is_empty() {
        let _lease = budget.take(img.memory_bytes());
        img = edit::apply_ops(img, &active_ops, RenderQuality::High);
    }

    if !is_alive() {
        return Ok(None);
    }
    if let Some(max_side) = req.max_side
        && max_side > 0
    {
        img = edit::geometry::scale(img, max_side);
    }

    if !is_alive() {
        return Ok(None);
    }
    if let Some(amount) = req.output_sharpen
        && amount > 0.0
    {
        img = edit::sharpen::sharpen(img, amount, 1.0);
    }
    if let Some(ref wm) = req.watermark {
        crate::image::watermark::apply_watermark(&mut img, wm);
    }

    if !is_alive() {
        return Ok(None);
    }

    let width = img.width;
    let height = img.height;
    let clean_exif = if req.keep_exif {
        raw_exif.and_then(|raw| sanitize_exif_for_export(&raw, (width, height)))
    } else {
        None
    };

    let bytes = encode_working(img, req, clean_exif)?;
    Ok(Some(RenderedExport {
        bytes,
        width,
        height,
    }))
}

/// Renders an EXIF-stripped sRGB JPEG preview (`<= 1600 px`) with active non-destructive edits
/// and optional studio watermark burned in for the isolated client proofing view (`A88`).
pub fn render_proofing_preview(
    path: &Path,
    guard: &LinkGuard,
    budget: &Budget,
    max_side: u32,
    watermark_text: Option<&str>,
) -> Result<Vec<u8>, FsError> {
    let clamped_side = max_side.clamp(128, 1600);
    let sidecar = sidecar_store::get_sidecar(path, None, guard)?;
    let parsed_ops = edit::ops::parse_ops(&sidecar.ops)?;
    let active_ops = edit::ops::active_known_ops(&parsed_ops);

    let photo = PhotoFile::open(path, guard)?;
    let source = Source::read(&photo)?;
    let alive = || true;
    let Some(mut img) = decode_full_working(&photo, source, budget, &alive)? else {
        return Err(FsError::new(
            FsErrorCode::Io,
            "proofing preview cancelled",
            None,
        ));
    };
    if !active_ops.is_empty() {
        let _lease = budget.take(img.memory_bytes());
        img = edit::apply_ops(img, &active_ops, RenderQuality::Fast);
    }
    img = edit::geometry::scale(img, clamped_side);
    if let Some(text) = watermark_text.map(str::trim).filter(|t| !t.is_empty()) {
        crate::image::watermark::apply_watermark(
            &mut img,
            &crate::model::WatermarkSpec {
                text: text.to_owned(),
                position: crate::model::WatermarkPosition::Tiled,
                opacity: 65.0,
                scale: 1.0,
            },
        );
    }
    let req = ExportRequest {
        scan_id: String::new(),
        photo_ids: Vec::new(),
        format: ExportFormat::Jpeg,
        quality: 84,
        bit_depth: None,
        max_side: Some(clamped_side),
        color_space: ExportColorSpace::Srgb,
        keep_exif: false,
        destination: ExportDestination::Download,
        conflict: ConflictPolicy::Unique,
        name_template: None,
        output_sharpen: None,
        watermark: None,
    };
    encode_working(img, &req, None)
}

fn decode_full_working(
    photo: &PhotoFile,
    source: Source,
    budget: &Budget,
    is_alive: &(dyn Fn() -> bool + Sync),
) -> Result<Option<WorkingImage>, FsError> {
    if source.kind == Kind::Raw {
        let sensor = decode::guarded(|| Ok(develop::sensor(&source.bytes)))
            .ok()
            .flatten();
        let still = source.still(None)?;
        if let Some(sensor) =
            sensor.filter(|s| develop::is_worth_it(*s, (still.width, still.height)))
        {
            still.check()?;
            let look = {
                let _lease = budget.take(still.need);
                let pic = still.decode()?;
                render::scale(&pic, develop::LOOK_SIDE).into_owned()
            };
            if !is_alive() {
                return Ok(None);
            }
            let whole = Source::read_whole(photo)?;
            let developed = {
                let _lease = budget.take(sensor.need);
                decode::guarded(|| develop::develop_linear(whole.bytes, &look, 0))
            };
            if let Ok(work) = developed {
                return Ok(Some(work));
            }
            if !is_alive() {
                return Ok(None);
            }
            let fallback_still = Source::read(photo)?.still(None)?;
            fallback_still.check()?;
            let _lease = budget.take(fallback_still.need);
            let pic = fallback_still.decode()?;
            return Ok(Some(WorkingImage::from_picture(&pic)));
        }
        still.check()?;
        let _lease = budget.take(still.need);
        let pic = still.decode()?;
        return Ok(Some(WorkingImage::from_picture(&pic)));
    }

    let still = source.still(None)?;
    still.check()?;
    let _lease = budget.take(still.need);
    let pic = still.decode()?;
    Ok(Some(WorkingImage::from_picture(&pic)))
}

/// Extracts the compact TIFF-structured EXIF block (without `Exif\0\0`) from any supported input
/// format without copying whole TIFF/RAW pixel payloads.
fn extract_exif_bytes(photo: &PhotoFile, source: &Source) -> Option<Vec<u8>> {
    let raw = match source.kind {
        Kind::Raw => {
            let is_tiff_based =
                source.bytes.starts_with(b"II*\0") || source.bytes.starts_with(b"MM\0*");
            if is_tiff_based {
                craft_image_codecs::raw_exif(&source.bytes).or_else(|| {
                    raw::preview(&source.bytes, None)
                        .and_then(|p| craft_metadata::embedded(&p.bytes).exif)
                })
            } else if craft_raw::probe(&source.bytes) == Some(craft_raw::RawFormat::Mrw) {
                craft_raw::mrw::parse(&source.bytes)
                    .and_then(|m| m.block(b"TTW"))
                    .and_then(craft_image_codecs::raw_exif)
            } else {
                craft_metadata::embedded_ref(&source.bytes)
                    .exif()
                    .map(<[u8]>::to_vec)
                    .or_else(|| {
                        raw::preview(&source.bytes, None)
                            .and_then(|p| craft_metadata::embedded(&p.bytes).exif)
                    })
            }
        }
        Kind::Image(Format::Tiff) => craft_image_codecs::raw_exif(&source.bytes),
        Kind::Image(Format::Heif | Format::Avif) => craft_heif::read_metadata(&source.bytes)
            .ok()
            .and_then(|(e, _)| e),
        Kind::Psd => {
            let file = photo.file().try_clone().ok()?;
            let src = craft_psd::FileSource::new(file).ok()?;
            let head = craft_psd::Head::from_source(&craft_psd::Source::new(src)).ok()?;
            let (exif, _) = craft_psd::resources::unique_exif_xmp(&head.resources)?;
            exif.map(<[u8]>::to_vec)
        }
        Kind::Image(_) => craft_metadata::embedded_ref(&source.bytes)
            .exif()
            .map(<[u8]>::to_vec),
    }?;
    (!raw.is_empty() && raw.len() <= MAX_EXIF_BYTES).then_some(raw)
}

/// Normalises an extracted EXIF block for upright, cropped/resized export (`A20`, `A57`):
/// - strips any leading JPEG `Exif\0\0` header
/// - sets Orientation = `1` (`upright_exif`)
/// - removes IFD1 pointer and embedded thumbnail (`export_exif`)
/// - updates `PixelXDimension` / `PixelYDimension` to the exported output size
fn sanitize_exif_for_export(raw: &[u8], (width, height): (u32, u32)) -> Option<Vec<u8>> {
    let body = craft_metadata::strip_exif_header(raw);
    if body.len() < 8 {
        return None;
    }
    let upright_no_thumb = craft_metadata::edit::export_exif(body, None);
    let sized = craft_metadata::edit::exif_with_pixel_size(&upright_no_thumb, (width, height));
    Some(sized.into_owned())
}

/// Converts `work` into the requested colour space and bit depth and encodes it using pure-Rust
/// `craft-image-codecs` encoders.
fn encode_working(
    work: WorkingImage,
    req: &ExportRequest,
    clean_exif: Option<Vec<u8>>,
) -> Result<Vec<u8>, FsError> {
    let (width, height) = (work.width, work.height);
    let bit_depth_16 =
        matches!(req.format, ExportFormat::Png | ExportFormat::Tiff) && req.bit_depth == Some(16);

    // Grayscale stays grayscale unless colour edits introduced chroma or Display P3 was chosen.
    let mut is_gray = work.was_gray && req.color_space != ExportColorSpace::DisplayP3;
    if is_gray {
        for &px in &work.data {
            if (px[0] - px[1]).abs() > 1e-4 || (px[1] - px[2]).abs() > 1e-4 {
                is_gray = false;
                break;
            }
        }
    }

    let valid_src_icc = work.icc.filter(|icc| {
        Profile::parse(icc).is_ok_and(|p| match p.color_space {
            ColorSpace::Gray => is_gray,
            ColorSpace::Rgb => !is_gray,
            _ => false,
        })
    });

    let layout = if is_gray {
        ChannelLayout::Gray
    } else {
        ChannelLayout::Rgb
    };
    let channels = layout.channels();

    let (sample_type, out_icc, data_bytes) = if bit_depth_16 {
        let mut samples = quantize_u16(&work.data, is_gray);
        drop(work.data);
        let icc = convert_color_u16(
            &mut samples,
            channels,
            is_gray,
            valid_src_icc,
            req.color_space,
        )?;
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for s in samples {
            bytes.extend_from_slice(&s.to_ne_bytes());
        }
        (SampleType::U16, icc, bytes)
    } else {
        let mut samples = quantize_u8(&work.data, is_gray);
        drop(work.data);
        let icc = convert_color_u8(
            &mut samples,
            channels,
            is_gray,
            valid_src_icc,
            req.color_space,
        )?;
        (SampleType::U8, icc, samples)
    };

    let mut image = Image::from_raw(width, height, layout, sample_type, data_bytes)
        .map_err(|e| FsError::new(FsErrorCode::Io, format!("export image error: {e}"), None))?;
    image.icc = out_icc;
    image.meta = Metadata {
        exif: clean_exif,
        ..Default::default()
    };

    let quality = req.quality.clamp(60, 100);
    let (codec_format, opts) = match req.format {
        ExportFormat::Jpeg => (
            Format::Jpeg,
            EncodeOptions {
                jpeg_quality: quality,
                jpeg_chroma_subsampling: quality < 95,
                embed_icc: true,
                embed_metadata: req.keep_exif,
                ..Default::default()
            },
        ),
        ExportFormat::Png => (
            Format::Png,
            EncodeOptions {
                png_compression: PngCompression::Default,
                embed_icc: true,
                embed_metadata: req.keep_exif,
                ..Default::default()
            },
        ),
        ExportFormat::Webp => (
            Format::WebP,
            EncodeOptions {
                webp_lossless: quality == 100,
                webp_quality: quality,
                embed_icc: true,
                embed_metadata: req.keep_exif,
                ..Default::default()
            },
        ),
        ExportFormat::Tiff => (
            Format::Tiff,
            EncodeOptions {
                tiff_compression: TiffCompression::Deflate,
                embed_icc: true,
                embed_metadata: req.keep_exif,
                ..Default::default()
            },
        ),
    };

    decode::guarded(|| {
        craft_image_codecs::encode(&image, codec_format, &opts)
            .map_err(|e| FsError::new(FsErrorCode::Io, format!("export encode failed: {e}"), None))
    })
}

fn quantize_u8(pixels: &[[f32; 3]], gray: bool) -> Vec<u8> {
    let q = |v: f32| (linear_to_srgb(v) * 255.0 + 0.5) as u8;
    if gray {
        pixels.iter().map(|px| q(px[0])).collect()
    } else {
        let mut out = Vec::with_capacity(pixels.len() * 3);
        for px in pixels {
            out.push(q(px[0]));
            out.push(q(px[1]));
            out.push(q(px[2]));
        }
        out
    }
}

fn quantize_u16(pixels: &[[f32; 3]], gray: bool) -> Vec<u16> {
    let q = |v: f32| (linear_to_srgb(v) * 65535.0 + 0.5) as u16;
    if gray {
        pixels.iter().map(|px| q(px[0])).collect()
    } else {
        let mut out = Vec::with_capacity(pixels.len() * 3);
        for px in pixels {
            out.push(q(px[0]));
            out.push(q(px[1]));
            out.push(q(px[2]));
        }
        out
    }
}

fn resolve_color_transform(
    is_gray: bool,
    src_icc: Option<Vec<u8>>,
    target: ExportColorSpace,
) -> Result<(Option<Transform>, Option<Vec<u8>>), FsError> {
    match target {
        ExportColorSpace::Original => Ok((None, src_icc)),
        ExportColorSpace::Srgb => {
            let dst_builtin = if is_gray {
                Builtin::SGray
            } else {
                Builtin::Srgb
            };
            let dst_profile = dst_builtin.profile();
            let dst_bytes = dst_profile.to_bytes().to_vec();
            let transform = match src_icc.as_deref().and_then(|b| Profile::parse(b).ok()) {
                Some(src_profile)
                    if src_icc.as_deref() != Some(dst_bytes.as_slice())
                        && !src_profile.description.starts_with("sRGB")
                        && !src_profile.description.starts_with("sGray") =>
                {
                    let t = Transform::new(
                        &src_profile,
                        dst_profile,
                        Intent::RelativeColorimetric,
                        true,
                    )
                    .map_err(|e| {
                        FsError::new(
                            FsErrorCode::Io,
                            format!("colour transform to sRGB failed: {e}"),
                            None,
                        )
                    })?;
                    Some(t)
                }
                _ => None,
            };
            Ok((transform, Some(dst_bytes)))
        }
        ExportColorSpace::DisplayP3 => {
            let dst_profile = Builtin::DisplayP3.profile();
            let dst_bytes = dst_profile.to_bytes().to_vec();
            let src_profile = src_icc
                .as_deref()
                .and_then(|b| Profile::parse(b).ok())
                .filter(|p| p.color_space == ColorSpace::Rgb);
            let same = src_icc.as_deref() == Some(dst_bytes.as_slice())
                || src_profile
                    .as_ref()
                    .is_some_and(|p| p.description.eq_ignore_ascii_case("Display P3"));
            let transform = if same {
                None
            } else {
                let src = src_profile
                    .as_ref()
                    .unwrap_or_else(|| Builtin::Srgb.profile());
                let t = Transform::new(src, dst_profile, Intent::RelativeColorimetric, true)
                    .map_err(|e| {
                        FsError::new(
                            FsErrorCode::Io,
                            format!("colour transform to Display P3 failed: {e}"),
                            None,
                        )
                    })?;
                Some(t)
            };
            Ok((transform, Some(dst_bytes)))
        }
    }
}

fn convert_color_u8(
    samples: &mut Vec<u8>,
    channels: usize,
    is_gray: bool,
    src_icc: Option<Vec<u8>>,
    target: ExportColorSpace,
) -> Result<Option<Vec<u8>>, FsError> {
    let (transform, out_icc) = resolve_color_transform(is_gray, src_icc, target)?;
    if let Some(t) = transform {
        let mut dst = vec![0u8; samples.len()];
        t.convert_u8(samples, channels, &mut dst, channels, false)
            .map_err(|e| {
                FsError::new(
                    FsErrorCode::Io,
                    format!("colour conversion failed: {e}"),
                    None,
                )
            })?;
        *samples = dst;
    }
    Ok(out_icc)
}

fn convert_color_u16(
    samples: &mut Vec<u16>,
    channels: usize,
    is_gray: bool,
    src_icc: Option<Vec<u8>>,
    target: ExportColorSpace,
) -> Result<Option<Vec<u8>>, FsError> {
    let (transform, out_icc) = resolve_color_transform(is_gray, src_icc, target)?;
    if let Some(t) = transform {
        let mut dst = vec![0u16; samples.len()];
        t.convert_u16(samples, channels, &mut dst, channels, false)
            .map_err(|e| {
                FsError::new(
                    FsErrorCode::Io,
                    format!("colour conversion failed: {e}"),
                    None,
                )
            })?;
        *samples = dst;
    }
    Ok(out_icc)
}

// ---------------------------------------------------------------------------
// Download staging files, cleanup & pure-Rust Store-ZIP archive writer
// ---------------------------------------------------------------------------

pub fn exports_dir(cache_dir: &Path) -> PathBuf {
    cache_dir.join(EXPORTS_DIR_NAME)
}

fn prepare_exports_dir(cache_dir: &Path) -> Result<PathBuf, FsError> {
    let dir = exports_dir(cache_dir);
    match fs::symlink_metadata(&dir) {
        Ok(m) if m.is_symlink() => {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "exports cache folder must not be a symbolic link",
                Some(&dir),
            ));
        }
        Ok(m) if !m.is_dir() => {
            return Err(FsError::new(
                FsErrorCode::NotADirectory,
                "exports cache path is not a directory",
                Some(&dir),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(&dir).map_err(|e| FsError::from_io(&e, &dir))?;
        }
        Err(e) => return Err(FsError::from_io(&e, &dir)),
    }
    Ok(dir)
}

/// Writes a single rendered download file atomically inside `<cache_dir>/exports/<token>.<ext>`.
pub fn write_download_file(
    cache_dir: &Path,
    token: &str,
    ext: &str,
    bytes: &[u8],
) -> Result<PathBuf, FsError> {
    let dir = prepare_exports_dir(cache_dir)?;
    let path = dir.join(format!("{token}.{ext}"));
    write_atomic(&path, bytes).map_err(|e| FsError::from_io(&e, &path))?;
    Ok(path)
}

/// Removes a temporary or expired export download file (regular files only, never symlinks).
pub fn remove_export_temp(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.is_file()
    {
        let _ = fs::remove_file(path);
    }
}

/// Cleans leftover temporary files inside `<cache_dir>/exports/` on startup (`tidy_up`).
pub fn prune_exports_dir(cache_dir: &Path) {
    let dir = exports_dir(cache_dir);
    if !is_real_dir(&dir) {
        return;
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        remove_export_temp(&entry.path());
    }
}

#[derive(Debug)]
struct DeleteOnDrop(PathBuf);

impl Drop for DeleteOnDrop {
    fn drop(&mut self) {
        remove_export_temp(&self.0);
    }
}

/// One-time open export download handle (single image or Store-ZIP). Automatically deletes its
/// backing cache file once all clones are dropped (after streaming completes or disconnects).
#[derive(Debug, Clone)]
pub struct ExportDownload {
    file: Arc<File>,
    size: u64,
    pub file_name: String,
    pub content_type: &'static str,
    _cleanup: Arc<DeleteOnDrop>,
}

impl ExportDownload {
    pub fn open(
        path: PathBuf,
        file_name: String,
        content_type: &'static str,
    ) -> Result<Self, FsError> {
        let meta = fs::symlink_metadata(&path).map_err(|e| FsError::from_io(&e, &path))?;
        if meta.is_symlink() || !meta.is_file() {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                "export download not found",
                Some(&path),
            ));
        }
        let file = File::open(&path).map_err(|e| FsError::from_io(&e, &path))?;
        let size = file
            .metadata()
            .map_err(|e| FsError::from_io(&e, &path))?
            .len();
        Ok(Self {
            file: Arc::new(file),
            size,
            file_name,
            content_type,
            _cleanup: Arc::new(DeleteOnDrop(path)),
        })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    #[cfg(unix)]
    pub fn read_at(&self, buf: &mut [u8], offset: u64) -> io::Result<usize> {
        use std::os::unix::fs::FileExt;
        self.file.read_at(buf, offset)
    }

    #[cfg(windows)]
    pub fn read_at(&self, buf: &mut [u8], offset: u64) -> io::Result<usize> {
        use std::os::windows::fs::FileExt;
        self.file.seek_read(buf, offset)
    }

    /// Reads the entire download file into memory (convenience helper for tests).
    pub fn read_all(&self) -> io::Result<Vec<u8>> {
        let mut out = vec![0u8; usize::try_from(self.size).unwrap_or(0)];
        let mut at = 0usize;
        while at < out.len() {
            let n = self.read_at(&mut out[at..], at as u64)?;
            if n == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            at += n;
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Pure-Rust Store-ZIP writer (PKWARE APPNOTE 6.3.3, Method 0 STORE, UTF-8)
// ---------------------------------------------------------------------------

struct ZipCentralEntry {
    name: Vec<u8>,
    crc: u32,
    size: u32,
    offset: u32,
    mod_time: u16,
    mod_date: u16,
}

/// Streaming pure-Rust Store-ZIP archive writer backed by a temporary file inside
/// `<cache_dir>/exports/`. Automatically removes its temp file if dropped before [`Self::finish`].
pub struct StoreZipWriter {
    tmp_path: PathBuf,
    final_path: PathBuf,
    writer: Option<BufWriter<File>>,
    offset: u64,
    entries: Vec<ZipCentralEntry>,
    mod_time: u16,
    mod_date: u16,
    finished: bool,
}

impl StoreZipWriter {
    pub fn create(cache_dir: &Path, token: &str) -> Result<Self, FsError> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = prepare_exports_dir(cache_dir)?;
        let final_path = dir.join(format!("{token}.zip"));
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = dir.join(format!("{token}.zip.tmp-{}-{seq}", std::process::id()));
        let file = File::create(&tmp_path).map_err(|e| FsError::from_io(&e, &tmp_path))?;
        let (mod_time, mod_date) = dos_now_utc();
        Ok(Self {
            tmp_path,
            final_path,
            writer: Some(BufWriter::new(file)),
            offset: 0,
            entries: Vec::new(),
            mod_time,
            mod_date,
            finished: false,
        })
    }

    pub fn add_entry(&mut self, name: &str, data: &[u8]) -> Result<(), FsError> {
        if self.entries.len() >= usize::from(u16::MAX) {
            return Err(FsError::new(
                FsErrorCode::ImageTooLarge,
                "ZIP archive entry limit exceeded",
                None,
            ));
        }
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len())
            .map_err(|_| FsError::new(FsErrorCode::InvalidPath, "ZIP entry name too long", None))?;
        let size = u32::try_from(data.len()).map_err(|_| {
            FsError::new(
                FsErrorCode::ImageTooLarge,
                "exported file exceeds ZIP32 size limit",
                None,
            )
        })?;
        let offset = u32::try_from(self.offset).map_err(|_| {
            FsError::new(
                FsErrorCode::ImageTooLarge,
                "ZIP archive exceeds 4 GiB limit",
                None,
            )
        })?;
        let crc = crc32(data);
        let w = self
            .writer
            .as_mut()
            .ok_or_else(|| FsError::new(FsErrorCode::Io, "ZIP writer closed", None))?;

        let io_err = |e: io::Error| FsError::from_io(&e, &self.tmp_path);
        // Local File Header (30 bytes + name + data)
        w.write_all(&0x0403_4b50u32.to_le_bytes()).map_err(io_err)?;
        w.write_all(&20u16.to_le_bytes()).map_err(io_err)?; // version needed: 2.0
        w.write_all(&0x0800u16.to_le_bytes()).map_err(io_err)?; // UTF-8 filename flag
        w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // method: STORE (0)
        w.write_all(&self.mod_time.to_le_bytes()).map_err(io_err)?;
        w.write_all(&self.mod_date.to_le_bytes()).map_err(io_err)?;
        w.write_all(&crc.to_le_bytes()).map_err(io_err)?;
        w.write_all(&size.to_le_bytes()).map_err(io_err)?;
        w.write_all(&size.to_le_bytes()).map_err(io_err)?;
        w.write_all(&name_len.to_le_bytes()).map_err(io_err)?;
        w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // extra field length
        w.write_all(name_bytes).map_err(io_err)?;
        w.write_all(data).map_err(io_err)?;

        self.offset = self
            .offset
            .checked_add(30 + u64::from(name_len) + u64::from(size))
            .ok_or_else(|| FsError::new(FsErrorCode::ImageTooLarge, "ZIP size overflow", None))?;
        self.entries.push(ZipCentralEntry {
            name: name_bytes.to_vec(),
            crc,
            size,
            offset,
            mod_time: self.mod_time,
            mod_date: self.mod_date,
        });
        Ok(())
    }

    pub fn finish(mut self) -> Result<PathBuf, FsError> {
        let cd_offset = u32::try_from(self.offset).map_err(|_| {
            FsError::new(
                FsErrorCode::ImageTooLarge,
                "ZIP archive exceeds 4 GiB limit",
                None,
            )
        })?;
        let mut w = self
            .writer
            .take()
            .ok_or_else(|| FsError::new(FsErrorCode::Io, "ZIP writer closed", None))?;
        let io_err = |e: io::Error| FsError::from_io(&e, &self.tmp_path);

        let mut cd_size: u64 = 0;
        for entry in &self.entries {
            let name_len = entry.name.len() as u16;
            // Central Directory File Header (46 bytes + name)
            w.write_all(&0x0201_4b50u32.to_le_bytes()).map_err(io_err)?;
            w.write_all(&((3u16 << 8) | 20).to_le_bytes())
                .map_err(io_err)?; // Unix + 2.0
            w.write_all(&20u16.to_le_bytes()).map_err(io_err)?;
            w.write_all(&0x0800u16.to_le_bytes()).map_err(io_err)?; // UTF-8
            w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // STORE
            w.write_all(&entry.mod_time.to_le_bytes()).map_err(io_err)?;
            w.write_all(&entry.mod_date.to_le_bytes()).map_err(io_err)?;
            w.write_all(&entry.crc.to_le_bytes()).map_err(io_err)?;
            w.write_all(&entry.size.to_le_bytes()).map_err(io_err)?;
            w.write_all(&entry.size.to_le_bytes()).map_err(io_err)?;
            w.write_all(&name_len.to_le_bytes()).map_err(io_err)?;
            w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // extra len
            w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // comment len
            w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // disk start
            w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // internal attrs
            w.write_all(&(0o100_644u32 << 16).to_le_bytes())
                .map_err(io_err)?; // external attrs (-rw-r--r--)
            w.write_all(&entry.offset.to_le_bytes()).map_err(io_err)?;
            w.write_all(&entry.name).map_err(io_err)?;
            cd_size += 46 + u64::from(name_len);
        }

        let cd_size_u32 = u32::try_from(cd_size).map_err(|_| {
            FsError::new(
                FsErrorCode::ImageTooLarge,
                "ZIP central directory too large",
                None,
            )
        })?;
        let count = self.entries.len() as u16;
        // End of Central Directory Record (22 bytes)
        w.write_all(&0x0605_4b50u32.to_le_bytes()).map_err(io_err)?;
        w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // disk #
        w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // cd disk #
        w.write_all(&count.to_le_bytes()).map_err(io_err)?;
        w.write_all(&count.to_le_bytes()).map_err(io_err)?;
        w.write_all(&cd_size_u32.to_le_bytes()).map_err(io_err)?;
        w.write_all(&cd_offset.to_le_bytes()).map_err(io_err)?;
        w.write_all(&0u16.to_le_bytes()).map_err(io_err)?; // comment len

        let file = w.into_inner().map_err(|e| io_err(e.into_error()))?;
        file.sync_all().map_err(io_err)?;
        drop(file);

        fs::rename(&self.tmp_path, &self.final_path)
            .map_err(|e| FsError::from_io(&e, &self.final_path))?;
        self.finished = true;
        Ok(self.final_path.clone())
    }
}

impl Drop for StoreZipWriter {
    fn drop(&mut self) {
        if !self.finished {
            self.writer.take();
            remove_export_temp(&self.tmp_path);
        }
    }
}

/// IEEE 802.3 CRC-32 (ZIP polynomial `0xEDB88320`).
pub(crate) fn crc32(data: &[u8]) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (i, slot) in t.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 {
                    (c >> 1) ^ 0xEDB8_8320
                } else {
                    c >> 1
                };
            }
            *slot = c;
        }
        t
    });
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc = table[((crc ^ u32::from(b)) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

fn dos_now_utc() -> (u16, u16) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs()) as i64;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400) as u32;
    let hour = (sod / 3600) as u16;
    let min = ((sod % 3600) / 60) as u16;
    let sec = (sod % 60) as u16;
    // Hinnant civil-from-days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u16;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u16;
    let year = (if month <= 2 { y + 1 } else { y }).clamp(1980, 2107) as u16;
    let mod_time = (hour << 11) | (min << 5) | (sec / 2);
    let mod_date = ((year - 1980) << 9) | (month << 5) | day;
    (mod_time, mod_date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg::{self, Filter};
    use crate::model::PhotoFormat;
    use crate::sidecar::{EditOp, PhotoSidecarFile};
    use serde_json::json;
    use std::collections::BTreeMap;

    fn camera_exif_with_thumb(orientation: u16) -> Vec<u8> {
        let mut t = testimg::Tiff::new();
        let fake_thumb = vec![0xFF, 0xD8, 0xAA, 0xBB, 0xCC, 0xDD, 0xFF, 0xD9];
        let thumb_off = t.blob(&fake_thumb);
        let ifd1 = t.ifd(
            vec![
                testimg::long(0x0201, &[thumb_off]),
                testimg::long(0x0202, &[fake_thumb.len() as u32]),
            ],
            0,
        );
        let sub = t.ifd(
            vec![
                testimg::rational(0x829A, 1, 250),
                testimg::short(0x8827, &[400]),
                testimg::ascii(0x9003, "2024:05:06 07:08:09"),
                testimg::long(0xA002, &[4000]),
                testimg::long(0xA003, &[3000]),
            ],
            0,
        );
        let ifd0 = t.ifd(
            vec![
                testimg::ascii(0x010F, "Canon"),
                testimg::ascii(0x0110, "Canon EOS R5"),
                testimg::short(0x0112, &[orientation]),
                testimg::long(0x8769, &[sub]),
            ],
            ifd1,
        );
        t.finish(ifd0)
    }

    fn base_req(format: ExportFormat) -> ExportRequest {
        ExportRequest {
            scan_id: "0123456789abcdef".into(),
            photo_ids: vec![],
            format,
            quality: 90,
            bit_depth: None,
            max_side: None,
            color_space: ExportColorSpace::Srgb,
            keep_exif: true,
            destination: ExportDestination::Subfolder {
                name: "jpg-out".into(),
            },
            conflict: ConflictPolicy::Unique,
            name_template: None,
            output_sharpen: None,
            watermark: None,
        }
    }

    fn entry_for(path: &Path, format: PhotoFormat) -> RegisteredEntry {
        let id = scan::photo_id(path);
        RegisteredEntry {
            source_id: id.clone(),
            id,
            variant: None,
            path: path.to_path_buf(),
            rel: path.file_name().unwrap().to_string_lossy().into_owned(),
            format,
            size: fs::metadata(path).unwrap().len(),
            modified_ms: None,
        }
    }

    fn write_crop_sidecar(photo: &Path) {
        let mut sc = PhotoSidecarFile::new(
            photo.file_name().unwrap().to_string_lossy().into_owned(),
            None,
        );
        sc.ops.push(EditOp {
            id: "op_1".into(),
            op: "crop".into(),
            enabled: true,
            label: None,
            params: json!({ "x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5, "angle": 0.0 }),
            extra: BTreeMap::new(),
        });
        let sc_path = photo.with_file_name(format!(
            "{}.json",
            photo.file_name().unwrap().to_str().unwrap()
        ));
        fs::write(sc_path, crate::sidecar::to_pretty_json(&sc).unwrap()).unwrap();
    }

    #[test]
    fn renders_edited_jpeg_across_all_formats_with_crop_resize_icc_and_exif() {
        let tmp = tempfile::tempdir().unwrap();
        let lib = fs::canonicalize(tmp.path()).unwrap();
        let guard = LinkGuard::new(vec![lib.clone()]);
        let budget = Budget::new(256 << 20);

        // 240x160 upright motif stored with EXIF orientation 6 + camera EXIF + IFD1 thumbnail
        let img = testimg::stored(&testimg::motif(240, 160), 6);
        let exif = camera_exif_with_thumb(6);
        let jpeg_path = lib.join("DSC01510.jpg");
        fs::write(&jpeg_path, testimg::jpeg(&img, Some(&exif), None)).unwrap();
        write_crop_sidecar(&jpeg_path);
        let entry = entry_for(&jpeg_path, PhotoFormat::Jpeg);

        // Crop 0.5x0.5 of 240x160 -> 120x80, then max_side 60 -> 60x40
        for (format, bit_depth, cs, expected_cs_prefix) in [
            (ExportFormat::Jpeg, None, ExportColorSpace::Srgb, "sRGB"),
            (
                ExportFormat::Png,
                Some(8),
                ExportColorSpace::DisplayP3,
                "Display P3",
            ),
            (ExportFormat::Png, Some(16), ExportColorSpace::Srgb, "sRGB"),
            (
                ExportFormat::Webp,
                None,
                ExportColorSpace::DisplayP3,
                "Display P3",
            ),
            (ExportFormat::Tiff, Some(8), ExportColorSpace::Srgb, "sRGB"),
            (
                ExportFormat::Tiff,
                Some(16),
                ExportColorSpace::DisplayP3,
                "Display P3",
            ),
        ] {
            let mut req = base_req(format);
            req.bit_depth = bit_depth;
            req.max_side = Some(60);
            req.color_space = cs;
            req.keep_exif = true;

            let rendered = render_photo(&entry, &req, &guard, &budget, &|| true)
                .unwrap()
                .unwrap();
            assert_eq!((rendered.width, rendered.height), (60, 40), "{format:?}");
            let decoded = craft_image_codecs::decode(&rendered.bytes).unwrap();
            assert_eq!(decoded.dimensions(), (60, 40), "{format:?}");
            if bit_depth == Some(16) {
                assert_eq!(decoded.sample_type(), SampleType::U16, "{format:?} 16-bit");
            } else {
                assert_eq!(decoded.sample_type(), SampleType::U8, "{format:?} 8-bit");
            }

            // ICC profile verified
            let icc = decoded.icc.as_deref().expect("embedded ICC profile");
            let profile = Profile::parse(icc).unwrap();
            assert!(
                profile.description.starts_with(expected_cs_prefix),
                "{format:?}: got {:?}",
                profile.description
            );

            // EXIF verified: camera preserved, orientation normalized to 1, thumbnail stripped
            let meta = craft_metadata::extract(&rendered.bytes);
            assert_eq!(meta.make.as_deref(), Some("Canon"), "{format:?}");
            assert_eq!(meta.model.as_deref(), Some("Canon EOS R5"), "{format:?}");
            if format != ExportFormat::Tiff {
                let embedded = craft_metadata::embedded(&rendered.bytes);
                let exif_out = embedded.exif.as_deref().expect("embedded EXIF");
                assert_eq!(
                    craft_metadata::edit::exif_orientation(exif_out),
                    1,
                    "{format:?}"
                );
                // IFD1 pointer was cleared -> no stale thumbnail!
                assert_eq!(
                    craft_metadata::edit::export_exif(exif_out, None).as_ref(),
                    exif_out,
                    "IFD1 thumbnail already stripped for {format:?}"
                );
            } else {
                assert_eq!(craft_image_codecs::tiff_orientation(&rendered.bytes), 1);
            }

            // Now with keep_exif: false -> ZERO EXIF/camera metadata
            req.keep_exif = false;
            let stripped = render_photo(&entry, &req, &guard, &budget, &|| true)
                .unwrap()
                .unwrap();
            let meta_stripped = craft_metadata::extract(&stripped.bytes);
            assert_eq!(meta_stripped.make, None, "{format:?} keep_exif=false");
            assert_eq!(meta_stripped.model, None, "{format:?} keep_exif=false");
            if format != ExportFormat::Tiff {
                assert!(
                    craft_metadata::embedded(&stripped.bytes).exif.is_none(),
                    "{format:?} must have no EXIF"
                );
            }
        }
    }

    #[test]
    fn renders_edited_sensor_dng_at_full_sensor_resolution_and_16_bit() {
        let tmp = tempfile::tempdir().unwrap();
        let lib = fs::canonicalize(tmp.path()).unwrap();
        let guard = LinkGuard::new(vec![lib.clone()]);
        let budget = Budget::new(256 << 20);

        // Synthetic sensor DNG (1800x1200 sensor, 450x300 embedded preview, orientation 6)
        let dng_path = lib.join("RAW0001.dng");
        fs::write(
            &dng_path,
            testimg::sensor_dng(6, Filter::Bayer([0, 1, 1, 2]), false),
        )
        .unwrap();
        write_crop_sidecar(&dng_path);
        let entry = entry_for(&dng_path, PhotoFormat::Raw);

        // Full sensor 1800x1200 cropped 0.5x0.5 -> 900x600 (proves full sensor was developed, not
        // the 450x300 preview!).
        let mut req = base_req(ExportFormat::Png);
        req.bit_depth = Some(16);
        req.max_side = None;
        let rendered = render_photo(&entry, &req, &guard, &budget, &|| true)
            .unwrap()
            .unwrap();
        assert_eq!((rendered.width, rendered.height), (900, 600));
        let decoded = craft_image_codecs::decode(&rendered.bytes).unwrap();
        assert_eq!(decoded.dimensions(), (900, 600));
        assert_eq!(decoded.sample_type(), SampleType::U16);

        // Also test a RAW with camera EXIF (Orientation 6 + Make/Model/ExposureTime) across
        // keep_exif: true (orientation normalized to 1, camera kept) and keep_exif: false (stripped)
        let exif_dng = lib.join("CAMERA.dng");
        fs::write(&exif_dng, testimg::dng(6, 1 << 18)).unwrap();
        let dng_entry = entry_for(&exif_dng, PhotoFormat::Raw);

        let mut jpg_req = base_req(ExportFormat::Jpeg);
        jpg_req.keep_exif = true;
        jpg_req.max_side = Some(300);
        let with_exif = render_photo(&dng_entry, &jpg_req, &guard, &budget, &|| true)
            .unwrap()
            .unwrap();
        assert_eq!((with_exif.width, with_exif.height), (300, 225));
        let meta = craft_metadata::extract(&with_exif.bytes);
        assert_eq!(meta.make.as_deref(), Some("Testmaker"));
        assert_eq!(meta.model.as_deref(), Some("Model 1"));
        let emb = craft_metadata::embedded(&with_exif.bytes);
        assert_eq!(
            craft_metadata::edit::exif_orientation(emb.exif.as_deref().unwrap()),
            1
        );

        jpg_req.keep_exif = false;
        let no_exif = render_photo(&dng_entry, &jpg_req, &guard, &budget, &|| true)
            .unwrap()
            .unwrap();
        assert!(craft_metadata::embedded(&no_exif.bytes).exif.is_none());
    }

    #[test]
    fn color_space_original_preserves_source_icc_and_srgb_converts_it() {
        let tmp = tempfile::tempdir().unwrap();
        let lib = fs::canonicalize(tmp.path()).unwrap();
        let guard = LinkGuard::new(vec![lib.clone()]);
        let budget = Budget::new(128 << 20);

        let adobe_icc = Builtin::AdobeRgbCompat.profile().to_bytes().to_vec();
        let jpeg_path = lib.join("adobe.jpg");
        fs::write(
            &jpeg_path,
            testimg::jpeg(&testimg::motif(64, 48), None, Some(&adobe_icc)),
        )
        .unwrap();
        let entry = entry_for(&jpeg_path, PhotoFormat::Jpeg);

        let mut orig_req = base_req(ExportFormat::Png);
        orig_req.color_space = ExportColorSpace::Original;
        let orig_out = render_photo(&entry, &orig_req, &guard, &budget, &|| true)
            .unwrap()
            .unwrap();
        let orig_dec = craft_image_codecs::decode(&orig_out.bytes).unwrap();
        assert_eq!(orig_dec.icc.as_deref(), Some(adobe_icc.as_slice()));

        let mut srgb_req = base_req(ExportFormat::Png);
        srgb_req.color_space = ExportColorSpace::Srgb;
        let srgb_out = render_photo(&entry, &srgb_req, &guard, &budget, &|| true)
            .unwrap()
            .unwrap();
        let srgb_dec = craft_image_codecs::decode(&srgb_out.bytes).unwrap();
        let srgb_desc = Profile::parse(srgb_dec.icc.as_deref().unwrap())
            .unwrap()
            .description;
        assert!(srgb_desc.starts_with("sRGB"), "{srgb_desc}");
        // Vivid green converted from wider Adobe RGB gamut to sRGB should change pixel values
        assert_ne!(orig_dec.data(), srgb_dec.data());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_export_target_and_symlink_subfolder() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let lib = base.join("lib");
        let outside = base.join("outside");
        fs::create_dir(&lib).unwrap();
        fs::create_dir(&outside).unwrap();

        let orig = lib.join("a.jpg");
        fs::write(&orig, b"orig").unwrap();
        let secret = outside.join("secret.jpg");
        fs::write(&secret, b"secret").unwrap();
        symlink(&outside, lib.join("evil-sub")).unwrap();

        let out_dir = lib.join("jpg-out");
        fs::create_dir(&out_dir).unwrap();
        symlink(&secret, out_dir.join("a.jpg")).unwrap();

        let guard = LinkGuard::new(vec![lib.clone()]);
        let protected = ProtectedOriginals::from_paths([&orig]);
        let reserved = Mutex::new(HashSet::new());

        // Symlink subfolder refused
        let err = plan_folder_target(
            &orig,
            &ExportDestination::Subfolder {
                name: "evil-sub".into(),
            },
            ConflictPolicy::Unique,
            "a",
            "jpg",
            true,
            &guard,
            &[],
            &protected,
            &reserved,
        )
        .unwrap_err();
        assert_eq!(err.code, FsErrorCode::OutsideLibrary);

        // Symlink target file refused under Overwrite
        let err = plan_folder_target(
            &orig,
            &ExportDestination::Subfolder {
                name: "jpg-out".into(),
            },
            ConflictPolicy::Overwrite,
            "a",
            "jpg",
            true,
            &guard,
            &[],
            &protected,
            &reserved,
        )
        .unwrap_err();
        assert_eq!(err.code, FsErrorCode::OutsideLibrary);
        assert_eq!(fs::read(&secret).unwrap(), b"secret");
    }

    #[test]
    fn original_protection_refuses_overwrite_and_case_collisions() {
        let tmp = tempfile::tempdir().unwrap();
        let lib = fs::canonicalize(tmp.path()).unwrap();
        let guard = LinkGuard::new(vec![lib.clone()]);
        let orig = lib.join("DSC01510.JPG");
        let original_bytes = b"sacred-original-photo-bytes";
        fs::write(&orig, original_bytes).unwrap();

        let protected = ProtectedOriginals::from_paths([&orig]);
        let reserved = Mutex::new(HashSet::new());

        // Attempting Overwrite into the source folder onto `DSC01510.jpg` (case collision!) fails!
        let err = plan_folder_target(
            &orig,
            &ExportDestination::Folder {
                path: paths::text(&lib),
            },
            ConflictPolicy::Overwrite,
            "DSC01510",
            "jpg",
            true,
            &guard,
            &[],
            &protected,
            &reserved,
        )
        .unwrap_err();
        assert_eq!(err.code, FsErrorCode::WouldOverwriteOriginal);
        assert_eq!(fs::read(&orig).unwrap(), original_bytes);

        // Direct write_export_file also refuses unconditionally
        let err = write_export_file(
            &lib,
            &lib.join("dsc01510.jpg"),
            &orig,
            b"evil",
            true,
            &guard,
            &protected,
        )
        .unwrap_err();
        assert_eq!(err.code, FsErrorCode::WouldOverwriteOriginal);
        assert_eq!(fs::read(&orig).unwrap(), original_bytes);

        // Exporting into a subfolder `jpg-out` with Overwrite SUCCEEDS and leaves original intact
        let plan = plan_folder_target(
            &orig,
            &ExportDestination::Subfolder {
                name: "jpg-out".into(),
            },
            ConflictPolicy::Overwrite,
            "DSC01510",
            "jpg",
            true,
            &guard,
            &[],
            &protected,
            &reserved,
        )
        .unwrap();
        let TargetPlan::Write {
            target_dir,
            target_path,
            output_name,
            restrict_to_guard,
        } = plan
        else {
            panic!("expected Write");
        };
        assert_eq!(output_name, "DSC01510.jpg");
        write_export_file(
            &target_dir,
            &target_path,
            &orig,
            b"exported-v1",
            restrict_to_guard,
            &guard,
            &protected,
        )
        .unwrap();
        write_export_file(
            &target_dir,
            &target_path,
            &orig,
            b"exported-v2",
            restrict_to_guard,
            &guard,
            &protected,
        )
        .unwrap();
        assert_eq!(fs::read(&target_path).unwrap(), b"exported-v2");
        assert_eq!(fs::read(&orig).unwrap(), original_bytes);
    }

    #[test]
    fn filename_templates_and_subfolder_validation() {
        assert_eq!(
            render_output_stem("DSC01510.ARW", None, None, None, 0),
            "DSC01510"
        );
        assert_eq!(
            render_output_stem("DSC01510.ARW", Some("01"), None, None, 0),
            "DSC01510-01"
        );
        assert_eq!(
            render_output_stem("DSC01510.ARW", Some("01"), Some("S/W 16:9"), None, 0),
            "DSC01510-s-w-16-9"
        );
        assert_eq!(
            render_output_stem("DSC01510.ARW", Some("02"), Some("!!!"), None, 0),
            "DSC01510-02"
        );
        assert_eq!(
            render_output_stem("IMG.1.jpg", None, None, Some("web_{stem}_{index}"), 4),
            "web_IMG.1_5"
        );

        for bad in ["", " ", ".", "..", ".hidden", "a/b", "a\\b", "a:b", "x\ny"] {
            assert_eq!(
                validate_subfolder_name(bad).unwrap_err().code,
                FsErrorCode::InvalidPath,
                "{bad:?}"
            );
        }
        assert_eq!(validate_subfolder_name("jpg-out").unwrap(), "jpg-out");
    }

    #[test]
    fn store_zip_writer_produces_valid_archive_and_cleans_up_on_drop() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);

        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path();

        // Dropped unfinished writer leaves no temp files
        {
            let mut aborted =
                StoreZipWriter::create(cache, "00000000000000000000000000000001").unwrap();
            aborted.add_entry("a.jpg", b"hello").unwrap();
        }
        assert_eq!(fs::read_dir(exports_dir(cache)).unwrap().count(), 0);

        // Finished archive contains exact Store-ZIP headers, CRC-32 and UTF-8 names
        let mut zw = StoreZipWriter::create(cache, "00000000000000000000000000000002").unwrap();
        zw.add_entry("Hütte.jpg", b"first-image-bytes").unwrap();
        zw.add_entry("b-01.png", b"second-image").unwrap();
        let zip_path = zw.finish().unwrap();
        let bytes = fs::read(&zip_path).unwrap();

        // Parse EOCD (last 22 bytes)
        let eocd = &bytes[bytes.len() - 22..];
        assert_eq!(&eocd[0..4], b"PK\x05\x06");
        assert_eq!(u16::from_le_bytes([eocd[8], eocd[9]]), 2);
        assert_eq!(u16::from_le_bytes([eocd[10], eocd[11]]), 2);
        let cd_size = u32::from_le_bytes([eocd[12], eocd[13], eocd[14], eocd[15]]) as usize;
        let cd_off = u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]]) as usize;
        assert_eq!(cd_off + cd_size + 22, bytes.len());

        // Walk Central Directory + Local Headers and verify every byte + CRC-32
        let mut pos = cd_off;
        let mut extracted = Vec::new();
        for _ in 0..2 {
            assert_eq!(&bytes[pos..pos + 4], b"PK\x01\x02");
            let flags = u16::from_le_bytes([bytes[pos + 8], bytes[pos + 9]]);
            assert_eq!(flags & 0x0800, 0x0800, "UTF-8 flag set");
            let method = u16::from_le_bytes([bytes[pos + 10], bytes[pos + 11]]);
            assert_eq!(method, 0, "STORE method");
            let crc = u32::from_le_bytes(bytes[pos + 16..pos + 20].try_into().unwrap());
            let sz = u32::from_le_bytes(bytes[pos + 20..pos + 24].try_into().unwrap()) as usize;
            let nlen = u16::from_le_bytes([bytes[pos + 28], bytes[pos + 29]]) as usize;
            let loc = u32::from_le_bytes(bytes[pos + 42..pos + 46].try_into().unwrap()) as usize;
            let name = std::str::from_utf8(&bytes[pos + 46..pos + 46 + nlen]).unwrap();
            pos += 46 + nlen;

            assert_eq!(&bytes[loc..loc + 4], b"PK\x03\x04");
            let loc_nlen = u16::from_le_bytes([bytes[loc + 26], bytes[loc + 27]]) as usize;
            let data = &bytes[loc + 30 + loc_nlen..loc + 30 + loc_nlen + sz];
            assert_eq!(crc32(data), crc);
            extracted.push((name.to_owned(), data.to_vec()));
        }
        assert_eq!(
            extracted,
            vec![
                ("Hütte.jpg".into(), b"first-image-bytes".to_vec()),
                ("b-01.png".into(), b"second-image".to_vec()),
            ]
        );
    }
}
