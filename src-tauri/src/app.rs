//! The app without a host (A2): the library, scans, registry, metadata, images, settings. The
//! desktop app (`commands.rs`) and the HTTP server (crate `server/`) are thin layers around
//! [`AppCore`]; both behave the same, and everything here is tested without a window.
//!
//! Everything blocks (file system, caches): call it off the async runtime.
//! From comic-commander-tauri `app.rs` (MIT, same author).

use crate::counts::Counts;
use crate::error::{FsError, FsErrorCode};
use crate::export_hub::{self, ExportHub, ExportJob, ExportListener};
use crate::export_writer::{self, ExportDownload, ProtectedOriginals};
use crate::image::{self, ImageOptions, ImageReply, ImageService};
use crate::keymap_file::{self, KeymapOverrides};
use crate::library::{self, Library, Roots};
use crate::listener::lock;
use crate::meta_hub::{MetaHub, MetaListener};
use crate::model::{
    AnalyzeQualityRequest, AnalyzeQualityResponse, BatchOpMode, CacheKind, CacheUsage,
    CreatedVariant, DetectMasksRequest, DetectMasksResponse, EditOpTemplate, EditPreset,
    ExportDestination, ExportProfile, ExportRequest, ExportStarted, FolderListing, FolderNode,
    HeadshotFramingItem, HeadshotFramingRequest, HeadshotFramingResult, ItemState, LibraryState,
    MaskTarget, OpenedFolder, PhotoEntry, PhotoInfo, PhotoQualityReport, PhotoSidecar,
    PhotoTagsPatch, PortraitProfileBatchResult, PortraitProfileRequest, PortraitStyle,
    ProofingGalleryPicks, ProofingPick, SaveExportProfileRequest, SeriesMatchRequest,
    SeriesMatchResult,
};
use crate::photo_file::PhotoFile;
use crate::photo_registry::{PhotoRegistry, SiblingEntry};
use crate::presets;
use crate::scan_hub::{ScanHub, ScanListener, Target};
use crate::settings::{self, LoadedSettings, SettingsWarning};
use crate::sidecar_store::{self, BatchTarget, FolderLocks, TagTarget};
use crate::{folders, opener, paths, scan, scan_cache, settings_export};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Maximum cached portrait quality reports kept in memory (`A79`).
const MAX_QUALITY_CACHE: usize = 2_000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct QualityCacheKey {
    path_hash: String,
    modified_ms: Option<i64>,
    size: u64,
    edit_hash: Option<String>,
}

#[derive(Default)]
struct QualityCache {
    clock: u64,
    entries: HashMap<QualityCacheKey, (u64, PhotoQualityReport)>,
}

impl QualityCache {
    fn get(&mut self, key: &QualityCacheKey, photo_id: &str) -> Option<PhotoQualityReport> {
        self.clock = self.clock.wrapping_add(1);
        let (used, report) = self.entries.get_mut(key)?;
        *used = self.clock;
        let mut out = report.clone();
        out.photo_id = photo_id.to_owned();
        Some(out)
    }

    fn insert(&mut self, key: QualityCacheKey, report: PhotoQualityReport) {
        self.clock = self.clock.wrapping_add(1);
        if !self.entries.contains_key(&key)
            && self.entries.len() >= MAX_QUALITY_CACHE
            && let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(k, _)| k.clone())
        {
            self.entries.remove(&oldest);
        }
        self.entries.insert(key, (self.clock, report));
    }
}

/// The app's own folders – the only ones it writes to.
#[derive(Debug, Clone)]
pub struct Dirs {
    /// `settings.json`, `keymap.json`, `library.json`.
    pub config: PathBuf,
    /// `scans/`, `thumbs/`, `previews/`.
    pub cache: PathBuf,
}

impl Dirs {
    pub fn all(&self) -> Vec<PathBuf> {
        vec![self.config.clone(), self.cache.clone()]
    }
}

pub struct Options {
    pub roots: Roots,
    /// Scans whose photos are kept (A14): 16 for one window, 64 for a server.
    pub max_scans: usize,
    /// Whether writing sidecars/exports into photo folders is allowed (A47).
    pub writable: bool,
}

/// The two kinds of images (A15).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Thumb,
    Photo,
}

impl ImageKind {
    /// The sizes the frontend may ask for; `0` = full resolution.
    fn sizes(self) -> &'static [u32] {
        match self {
            Self::Thumb => &[256, 512, 1024],
            Self::Photo => &[0, 1600, 2560, 3840],
        }
    }
}

pub struct AppCore {
    dirs: Dirs,
    writable: bool,
    library: Library,
    registry: Arc<PhotoRegistry>,
    counts: Arc<Counts>,
    hub: ScanHub,
    meta: MetaHub,
    images: ImageService,
    exports: ExportHub,
    folder_locks: FolderLocks,
    /// In-memory LRU cache of read-only portrait eye-quality reports (`A79`).
    quality_cache: Mutex<QualityCache>,
    /// One reader or writer of `settings.json`, `keymap.json` or presets at a time.
    settings_lock: Mutex<()>,
}

impl AppCore {
    pub fn new(dirs: Dirs, options: Options) -> Arc<Self> {
        let library = Library::new(options.roots, &dirs.config, dirs.all(), options.writable);
        let guard = library.guard();
        let registry = Arc::new(PhotoRegistry::new(options.max_scans, guard.clone()));
        let counts = Arc::new(Counts::load(&dirs.cache));
        let hub = ScanHub::new(dirs.cache.clone(), guard, registry.clone(), counts.clone());
        let meta = MetaHub::new(dirs.cache.clone(), registry.clone());
        let limits = settings::effective(&settings::load(&settings_file(&dirs)).settings);
        let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
        let images = ImageService::new(
            &dirs.cache,
            ImageOptions {
                workers: (cores - 1).clamp(1, 4),
                thumbs_limit: limits.thumbs_limit,
                previews_limit: limits.previews_limit,
            },
        );
        let exports = ExportHub::new(dirs.cache.clone(), images.budget());
        Arc::new(Self {
            dirs,
            writable: options.writable,
            library,
            registry,
            counts,
            hub,
            meta,
            images,
            exports,
            folder_locks: FolderLocks::default(),
            quality_cache: Mutex::default(),
            settings_lock: Mutex::new(()),
        })
    }

    /// Once per start, in the background.
    pub fn tidy_up(&self) {
        scan_cache::prune(&self.dirs.cache, scan_cache::MAX_FILES);
        self.exports.tidy_up();
    }

    // --- library and folders ----------------------------------------------------------------

    pub fn load_library(&self) -> LibraryState {
        self.library.state()
    }

    /// A folder from the native dialog becomes the start folder.
    pub fn choose_start_folder(&self, folder: &Path) -> Result<LibraryState, FsError> {
        self.library.choose(folder)
    }

    pub fn use_recent_folder(&self, id: &str) -> Result<LibraryState, FsError> {
        self.library.use_recent(id)
    }

    /// The folders in `path`; `None` = the roots.
    pub fn list_folders(&self, path: Option<&str>) -> Result<FolderListing, FsError> {
        let node = |path: &Path, name: String| {
            let path = paths::text(path);
            FolderNode {
                photos: self.counts.get(&path),
                path,
                name,
            }
        };
        let Some(raw) = path else {
            let tops = self.library.tops();
            return Ok(FolderListing {
                path: String::new(),
                location: String::new(),
                parent: None,
                folders: tops.iter().map(|p| node(p, folders::name_of(p))).collect(),
                truncated: false,
            });
        };
        let place = self.library.place(raw)?;
        let (list, truncated) = folders::read(&place.path)?;
        Ok(FolderListing {
            path: paths::text(&place.path),
            location: self.library.location(&place.path),
            parent: place.parent(),
            folders: list.into_iter().map(|f| node(&f.path, f.name)).collect(),
            truncated,
        })
    }

    // --- photos -----------------------------------------------------------------------------

    /// Starts or joins the scan of a folder; the photos go to `listener`. A folder that is not
    /// there now is reported there, too – its cache may still be shown.
    pub fn open_folder(
        &self,
        path: &str,
        recursive: bool,
        listener: ScanListener,
    ) -> Result<OpenedFolder, FsError> {
        let place = self.library.place(path)?;
        let scan_id = self.hub.open(
            Target {
                folder: place.path.clone(),
                recursive,
            },
            listener,
        );
        Ok(OpenedFolder {
            scan_id,
            folder: library::folder_ref(&place.path),
            crumbs: place.crumbs(),
            parent: place.parent(),
            recursive,
        })
    }

    /// Reads the metadata a scan does not have yet; returns how many photos that are.
    pub fn read_metadata(&self, scan_id: &str, listener: MetaListener) -> Result<u64, FsError> {
        self.meta.read(scan_id, listener)
    }

    pub fn is_writable(&self) -> bool {
        self.writable
    }

    pub fn photo_info(&self, scan_id: &str, photo_id: &str) -> Result<PhotoInfo, FsError> {
        let photo = self.registry.source(scan_id, photo_id)?;
        let mut info = image::read_info(&photo.open()?)?;
        info.location = self.library.location(&photo.path);
        Ok(info)
    }

    /// Lists all entries in `scan_id` belonging to the same original photo (base + variants).
    pub fn photo_siblings(
        &self,
        scan_id: &str,
        photo_id: &str,
    ) -> Result<Vec<SiblingEntry>, FsError> {
        self.registry.siblings(scan_id, photo_id)
    }

    /// Updates rating, colour label and/or rejected flag for one or more listed photos or variants
    /// (A46–A51).
    pub fn set_tags(
        &self,
        scan_id: &str,
        photo_ids: &[String],
        patch: PhotoTagsPatch,
    ) -> Result<Vec<ItemState>, FsError> {
        self.require_writable()?;
        if photo_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut targets = Vec::with_capacity(photo_ids.len());
        for id in photo_ids {
            let source = self.registry.source(scan_id, id)?;
            targets.push(TagTarget::for_item(
                source.path,
                id.clone(),
                source.variant.as_deref(),
            )?);
        }
        sidecar_store::set_tags(&self.folder_locks, &targets, &patch, &self.library.guard())
    }

    /// Creates a new development variant (`<photo>.<nn>.json`) and registers it immediately in the
    /// open scan (A49, E24). Never touches the original photo.
    pub fn create_variant(
        &self,
        scan_id: &str,
        source_photo_id: &str,
        from_photo_id: Option<&str>,
        label: Option<String>,
    ) -> Result<CreatedVariant, FsError> {
        self.require_writable()?;
        let base = self.registry.entry(scan_id, source_photo_id)?;
        let (copy_from, from_variant) = match from_photo_id {
            Some(from_id) => {
                let src = self.registry.entry(scan_id, from_id)?;
                if src.source_id != base.source_id {
                    return Err(FsError::new(
                        FsErrorCode::InvalidPath,
                        "source and template photo must share the same original",
                        None,
                    ));
                }
                (true, src.variant)
            }
            None => (false, None),
        };
        let (nn, sc) = sidecar_store::create_variant(
            &self.folder_locks,
            &base.path,
            from_variant.as_deref(),
            copy_from,
            label,
            &self.library.guard(),
        )?;
        let id = scan::variant_id(&base.path, &nn);
        let name = base
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        let ext = scan::format_of(&name).map(|(_, e)| e).unwrap_or_default();
        let edit_hash = sc.edit_hash();
        let entry = PhotoEntry {
            id: id.clone(),
            source_id: base.source_id,
            variant: Some(nn),
            variant_label: sc.label.clone(),
            name,
            rel: base.rel,
            ext,
            format: base.format,
            size: base.size,
            modified_ms: base.modified_ms,
            edit_hash: edit_hash.clone(),
        };
        self.registry.add(scan_id, std::slice::from_ref(&entry));
        let state = ItemState {
            id,
            tags: sc
                .tags
                .as_ref()
                .map(|t| t.to_photo_tags())
                .unwrap_or_default(),
            edit_hash,
            op_count: sc.active_op_count(),
            variant_label: sc.label,
        };
        Ok(CreatedVariant { entry, state })
    }

    /// Renames a development variant (`label` in `<photo>.<nn>.json` and `.photo-commander.json`).
    pub fn rename_variant(
        &self,
        scan_id: &str,
        photo_id: &str,
        label: Option<String>,
    ) -> Result<ItemState, FsError> {
        self.require_writable()?;
        let entry = self.registry.entry(scan_id, photo_id)?;
        let Some(variant) = entry.variant else {
            return Err(FsError::new(
                FsErrorCode::UnknownVariant,
                "only development variants can be renamed",
                None,
            ));
        };
        sidecar_store::rename_variant(
            &self.folder_locks,
            &entry.path,
            &variant,
            &entry.id,
            label,
            &self.library.guard(),
        )
    }

    /// Deletes ONLY a development variant sidecar (`<photo>.<nn>.json`). Base photos are refused
    /// unconditionally with `unknown_variant`.
    pub fn delete_variant(&self, scan_id: &str, photo_id: &str) -> Result<(), FsError> {
        self.require_writable()?;
        let entry = self.registry.entry(scan_id, photo_id)?;
        let Some(variant) = entry.variant else {
            return Err(FsError::new(
                FsErrorCode::UnknownVariant,
                "cannot delete original photo; only development variants can be deleted",
                None,
            ));
        };
        sidecar_store::delete_variant(
            &self.folder_locks,
            &entry.path,
            &variant,
            &self.library.guard(),
        )?;
        self.registry.remove(scan_id, photo_id);
        Ok(())
    }

    /// Reads the reconciled sidecar (tags + ordered edit ops) for a photo or variant (A48, A52).
    pub fn get_sidecar(&self, scan_id: &str, photo_id: &str) -> Result<PhotoSidecar, FsError> {
        let entry = self.registry.entry(scan_id, photo_id)?;
        sidecar_store::get_sidecar(&entry.path, entry.variant.as_deref(), &self.library.guard())
    }

    /// Validates and atomically saves edit `ops` (and optional variant `label`), updating the
    /// registry's `edit_hash` immediately so the next image URL serves the developed result (A55).
    pub fn save_sidecar(
        &self,
        scan_id: &str,
        photo_id: &str,
        ops: Vec<crate::sidecar::EditOp>,
        label: Option<String>,
    ) -> Result<PhotoSidecar, FsError> {
        self.require_writable()?;
        let entry = self.registry.entry(scan_id, photo_id)?;
        let saved = sidecar_store::save_sidecar(
            &self.folder_locks,
            &entry.path,
            entry.variant.as_deref(),
            ops,
            label,
            &self.library.guard(),
        )?;
        self.registry
            .set_edit_hash(scan_id, photo_id, saved.edit_hash.clone());
        Ok(saved)
    }

    /// Batch-applies edit operation templates onto one or more listed photos/variants (A58, E32).
    pub fn batch_apply_ops(
        &self,
        scan_id: &str,
        photo_ids: &[String],
        ops: Vec<EditOpTemplate>,
        mode: BatchOpMode,
    ) -> Result<Vec<ItemState>, FsError> {
        self.require_writable()?;
        presets::validate_op_templates(&ops)?;
        if photo_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut targets = Vec::with_capacity(photo_ids.len());
        for id in photo_ids {
            let entry = self.registry.entry(scan_id, id)?;
            targets.push(BatchTarget {
                photo_path: entry.path,
                item_id: entry.id,
                variant: entry.variant,
            });
        }
        let states = sidecar_store::batch_apply_ops(
            &self.folder_locks,
            &targets,
            &ops,
            mode,
            &self.library.guard(),
        )?;
        for state in &states {
            self.registry
                .set_edit_hash(scan_id, &state.id, state.edit_hash.clone());
        }
        Ok(states)
    }

    /// Lists all reusable edit presets stored in `<config>/presets/` (A58). Always allowed.
    pub fn list_presets(&self) -> Vec<EditPreset> {
        let _one = lock(&self.settings_lock);
        presets::list(&self.dirs.config)
    }

    /// Validates and atomically saves a reusable edit preset (A58).
    pub fn save_preset(&self, name: &str, ops: Vec<EditOpTemplate>) -> Result<EditPreset, FsError> {
        self.require_writable()?;
        let _one = lock(&self.settings_lock);
        presets::save(&self.dirs.config, name, ops)
    }

    /// Deletes a saved edit preset by slug (A58).
    pub fn delete_preset(&self, slug: &str) -> Result<(), FsError> {
        self.require_writable()?;
        let _one = lock(&self.settings_lock);
        presets::delete(&self.dirs.config, slug)
    }

    /// Lists built-in and user-saved export profiles from `<config>/export-profiles/` (`A87`).
    pub fn list_export_profiles(&self) -> Vec<ExportProfile> {
        let _one = lock(&self.settings_lock);
        crate::export_profiles::list(&self.dirs.config)
    }

    /// Finds an export profile by slug (`A87`).
    pub fn find_export_profile(&self, slug: &str) -> Option<ExportProfile> {
        let _one = lock(&self.settings_lock);
        crate::export_profiles::find(&self.dirs.config, slug)
    }

    /// Validates and atomically saves a custom export profile under `<config>/export-profiles/`
    /// (`A38`, `A87`). Never touches photo folders.
    pub fn save_export_profile(
        &self,
        request: SaveExportProfileRequest,
    ) -> Result<ExportProfile, FsError> {
        let _one = lock(&self.settings_lock);
        crate::export_profiles::save(&self.dirs.config, request)
    }

    /// Deletes a user-saved export profile under `<config>/export-profiles/` (`A38`, `A87`).
    pub fn delete_export_profile(&self, slug: &str) -> Result<(), FsError> {
        let _one = lock(&self.settings_lock);
        crate::export_profiles::delete(&self.dirs.config, slug)
    }

    /// Lists all client proofing pick galleries stored under `<config>/proofing/` (`A88`).
    pub fn list_proofing_picks(&self) -> Vec<ProofingGalleryPicks> {
        crate::proofing_store::list_all(&self.dirs.config)
    }

    /// Reads client proofing picks for one gallery (`A88`).
    pub fn get_proofing_picks(&self, gallery_id: &str) -> Result<ProofingGalleryPicks, FsError> {
        crate::proofing_store::get_gallery(&self.dirs.config, gallery_id)
    }

    /// Atomically updates one client proofing pick under `<config>/proofing/<galleryId>.json`
    /// (`A38`, `A88`). Never touches photo roots.
    pub fn set_proofing_pick(
        &self,
        gallery_id: &str,
        photo_id: &str,
        favorite: bool,
        rating: u8,
        comment: &str,
    ) -> Result<ProofingPick, FsError> {
        crate::proofing_store::set_pick(
            &self.dirs.config,
            gallery_id,
            photo_id,
            favorite,
            rating,
            comment,
        )
    }

    /// Renders an EXIF-stripped sRGB preview (`<= 1600 px`) with active sidecar ops and optional
    /// watermark for the isolated client proofing endpoints (`A88`).
    pub fn render_proofing_preview(
        &self,
        path: &Path,
        guard: &crate::folders::LinkGuard,
        max_side: u32,
        watermark_text: Option<&str>,
    ) -> Result<Vec<u8>, FsError> {
        export_writer::render_proofing_preview(
            path,
            guard,
            self.exports.budget(),
            max_side,
            watermark_text,
        )
    }

    /// Develops and exports 1 or N listed photos/variants (A46, A56, A57, E33).
    ///
    /// - `destination: Download` is always allowed, even when `PC_WRITABLE=false` (A47).
    /// - `destination: Subfolder | Folder` requires `writable == true`.
    /// - Never overwrites an original photo (`FsErrorCode::WouldOverwriteOriginal`).
    pub fn export_photos(
        &self,
        request: ExportRequest,
        listener: ExportListener,
    ) -> Result<ExportStarted, FsError> {
        if !matches!(request.destination, ExportDestination::Download) {
            self.require_writable()?;
        }
        export_hub::validate_request_params(&request)?;

        let guard = self.library.guard();
        let restrict_folder = !self.library.state().can_pick;
        let app_dirs = self.dirs.all();
        match &request.destination {
            ExportDestination::Subfolder { name } => {
                export_writer::validate_subfolder_name(name)?;
            }
            ExportDestination::Folder { path } => {
                export_writer::validate_folder_destination(
                    path,
                    restrict_folder,
                    &guard,
                    &app_dirs,
                )?;
            }
            ExportDestination::Download => {}
        }

        // Snapshot all original photo paths in this scan so no export target can ever overwrite
        // an original in the folder (A46, E33).
        let listed = self.registry.all(&request.scan_id)?;
        let mut protected = ProtectedOriginals::from_paths(listed.iter().map(|item| &item.path));

        let mut entries = Vec::with_capacity(request.photo_ids.len());
        for id in &request.photo_ids {
            let entry = self.registry.entry(&request.scan_id, id)?;
            protected.insert(&entry.path);
            entries.push(entry);
        }

        self.exports.start(
            ExportJob {
                request,
                entries,
                protected,
                guard,
                app_dirs,
                restrict_folder_to_guard: restrict_folder,
            },
            listener,
        )
    }

    /// Consumes a one-time short-lived download token produced by `export_photos` (`Download`).
    pub fn take_export_download(&self, token: &str) -> Result<ExportDownload, FsError> {
        self.exports.take_download(token)
    }

    /// Runs local portrait mask detection on a `<= 1600 px` working preview (`A65`, `A68`, `A69`).
    /// Strictly read-only: works even when `writable == false` and writes nothing to disk.
    pub fn detect_portrait_masks(
        &self,
        request: DetectMasksRequest,
    ) -> Result<DetectMasksResponse, FsError> {
        let src = self.registry.source(&request.scan_id, &request.photo_id)?;
        let raw_ops = match request.ops_before {
            Some(ops) => ops,
            None => self.get_sidecar(&request.scan_id, &request.photo_id)?.ops,
        };
        let parsed = image::edit::ops::parse_ops(&raw_ops)?;
        let active_ops = image::edit::ops::active_known_ops(&parsed);
        let work =
            self.images
                .working_preview(&src, image::detect::DETECT_MAX_SIDE, &active_ops)?;
        let opts = image::detect::beauty::DetectOptions {
            face_indices: request.face_indices.as_deref(),
            intensity: request
                .intensity
                .unwrap_or(image::detect::beauty::DEFAULT_PORTRAIT_INTENSITY),
            style: request.style.unwrap_or(PortraitStyle::Natural),
        };
        image::detect::detect_portrait_masks_with_options(
            &work,
            request.target,
            request.seeds.as_deref(),
            opts,
        )
    }

    /// Runs local eye-sharpness and blink detection on up to 200 listed photos (`A79`).
    /// Strictly read-only (`A69`): works even when `writable == false`, caches results in memory
    /// keyed by `(path_hash, modified_ms, size, edit_hash)`, and never writes to photo folders.
    pub fn analyze_portrait_quality(
        &self,
        request: AnalyzeQualityRequest,
    ) -> Result<AnalyzeQualityResponse, FsError> {
        let max = image::detect::quality::MAX_QUALITY_BATCH;
        if request.photo_ids.is_empty() || request.photo_ids.len() > max {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                format!("photoIds must contain between 1 and {max} entries"),
                None,
            ));
        }

        let mut items = Vec::with_capacity(request.photo_ids.len());
        for photo_id in &request.photo_ids {
            let src = self.registry.source(&request.scan_id, photo_id)?;
            let cache_key = QualityCacheKey {
                path_hash: paths::short_hash(src.path.as_os_str().as_encoded_bytes()),
                modified_ms: src.modified_ms,
                size: src.size,
                edit_hash: src.edit_hash.clone(),
            };
            if let Some(cached) = lock(&self.quality_cache).get(&cache_key, photo_id) {
                items.push(cached);
                continue;
            }

            let active_ops = if src.edit_hash.is_some() {
                let raw_ops = self.get_sidecar(&request.scan_id, photo_id)?.ops;
                let parsed = image::edit::ops::parse_ops(&raw_ops)?;
                image::edit::ops::active_known_ops(&parsed)
            } else {
                Vec::new()
            };
            let work =
                self.images
                    .working_preview(&src, image::detect::DETECT_MAX_SIDE, &active_ops)?;
            let report = image::detect::quality::analyze_portrait_quality(&work, photo_id)?;
            lock(&self.quality_cache).insert(cache_key, report.clone());
            items.push(report);
        }

        Ok(AnalyzeQualityResponse { items })
    }

    /// Applies a coordinate-free Smart Portrait Profile individually onto a batch of photos by
    /// running local face detection per target photo and saving its adapted sidecar (`A78`).
    pub fn apply_portrait_profile(
        &self,
        request: PortraitProfileRequest,
    ) -> Result<PortraitProfileBatchResult, FsError> {
        self.require_writable()?;
        if request.photo_ids.is_empty() || request.photo_ids.len() > 500 {
            return Err(FsError::new(
                FsErrorCode::InvalidSidecar,
                "photoIds must contain between 1 and 500 entries",
                None,
            ));
        }
        if !matches!(
            request.target,
            MaskTarget::QuickPortrait | MaskTarget::BeautySuite
        ) {
            return Err(FsError::new(
                FsErrorCode::InvalidSidecar,
                "portrait profile target must be quickPortrait or beautySuite",
                None,
            ));
        }
        if !request.intensity.is_finite() || !(0.0..=100.0).contains(&request.intensity) {
            return Err(FsError::new(
                FsErrorCode::InvalidSidecar,
                "intensity must be finite in 0..=100",
                None,
            ));
        }

        let mut items = Vec::with_capacity(request.photo_ids.len());
        let mut applied = 0usize;
        let mut skipped = 0usize;

        for photo_id in &request.photo_ids {
            let current = self.get_sidecar(&request.scan_id, photo_id)?;
            let detected = self.detect_portrait_masks(DetectMasksRequest {
                scan_id: request.scan_id.clone(),
                photo_id: photo_id.clone(),
                target: request.target,
                ops_before: Some(current.ops.clone()),
                seeds: None,
                face_indices: None,
                intensity: Some(request.intensity),
                style: Some(request.style),
            })?;
            if detected.suggested_ops.is_empty() {
                skipped += 1;
                continue;
            }
            let merged = merge_portrait_ops_canonical(&current.ops, &detected.suggested_ops);
            let saved = self.save_sidecar(&request.scan_id, photo_id, merged, None)?;
            let op_count = saved.ops.iter().filter(|o| o.enabled).count();
            items.push(ItemState {
                id: photo_id.clone(),
                tags: saved.tags,
                edit_hash: saved.edit_hash,
                op_count,
                variant_label: saved.label,
            });
            applied += 1;
        }

        Ok(PortraitProfileBatchResult {
            items,
            applied,
            skipped,
        })
    }

    /// Computes and optionally saves deterministic auto-headshot framing crops (`A83`, `E53`).
    ///
    /// - When `dry_run == true`: strictly read-only (`A69`), returns `suggestedOps` without writing.
    /// - When `dry_run == false`: requires `writable == true` and saves updated sidecars atomically.
    pub fn apply_headshot_framing(
        &self,
        request: HeadshotFramingRequest,
    ) -> Result<HeadshotFramingResult, FsError> {
        if !request.dry_run {
            self.require_writable()?;
        }
        let max = image::detect::framing::MAX_HEADSHOT_BATCH;
        if request.photo_ids.is_empty() || request.photo_ids.len() > max {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                format!("photoIds must contain between 1 and {max} entries"),
                None,
            ));
        }
        let params = image::detect::framing::HeadshotFramingParams {
            preset: request.preset,
            eye_line: request.eye_line,
            face_scale: request.face_scale,
            straighten: request.straighten,
        };
        params.validate()?;

        let mut applied = 0usize;
        let mut skipped = 0usize;
        let mut items = Vec::new();
        let mut suggested_ops = Vec::new();

        for photo_id in &request.photo_ids {
            let src = self.registry.source(&request.scan_id, photo_id)?;
            let current = self.get_sidecar(&request.scan_id, photo_id)?;
            // Strip any prior crop op before detecting faces so switching presets re-frames the full photo.
            let non_crop: Vec<crate::sidecar::EditOp> = current
                .ops
                .iter()
                .filter(|o| o.op != "crop")
                .cloned()
                .collect();
            let parsed = image::edit::ops::parse_ops(&non_crop)?;
            let active_ops = image::edit::ops::active_known_ops(&parsed);
            let work =
                self.images
                    .working_preview(&src, image::detect::DETECT_MAX_SIDE, &active_ops)?;

            let Some(crop_op) = image::detect::framing::detect_headshot_crop(&work, params)? else {
                skipped += 1;
                continue;
            };
            suggested_ops.push(HeadshotFramingItem {
                photo_id: photo_id.clone(),
                crop_op: crop_op.clone(),
            });

            if !request.dry_run {
                let merged = image::detect::framing::merge_headshot_crop_op(&current.ops, crop_op);
                let saved = self.save_sidecar(&request.scan_id, photo_id, merged, None)?;
                let op_count = saved.ops.iter().filter(|o| o.enabled).count();
                items.push(ItemState {
                    id: photo_id.clone(),
                    tags: saved.tags,
                    edit_hash: saved.edit_hash,
                    op_count,
                    variant_label: saved.label,
                });
            }
            applied += 1;
        }

        Ok(HeadshotFramingResult {
            applied,
            skipped,
            items,
            suggested_ops,
        })
    }

    /// Matches exposure and skin-tone white balance of target photos to a reference portrait (`A84`).
    /// Always requires `writable == true` and writes only sidecar JSONs (originals untouched, `A46`).
    pub fn match_series_look(
        &self,
        request: SeriesMatchRequest,
    ) -> Result<SeriesMatchResult, FsError> {
        self.require_writable()?;
        let max = image::detect::series_match::MAX_SERIES_BATCH;
        if request.target_photo_ids.is_empty() || request.target_photo_ids.len() > max {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                format!("targetPhotoIds must contain between 1 and {max} entries"),
                None,
            ));
        }
        if !request.strength.is_finite() || !(0.0..=100.0).contains(&request.strength) {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                "strength must be finite in [0, 100]",
                None,
            ));
        }

        let ref_src = self
            .registry
            .source(&request.scan_id, &request.reference_photo_id)?;
        let ref_sidecar = self.get_sidecar(&request.scan_id, &request.reference_photo_id)?;
        let ref_parsed = image::edit::ops::parse_ops(&ref_sidecar.ops)?;
        let ref_active = image::edit::ops::active_known_ops(&ref_parsed);
        let ref_work =
            self.images
                .working_preview(&ref_src, image::detect::DETECT_MAX_SIDE, &ref_active)?;
        let Some(ref_sample) = image::detect::series_match::measure_look(&ref_work) else {
            return Ok(SeriesMatchResult {
                applied: 0,
                skipped: request.target_photo_ids.len(),
                items: Vec::new(),
            });
        };

        let mut applied = 0usize;
        let mut skipped = 0usize;
        let mut items = Vec::with_capacity(request.target_photo_ids.len());

        for target_id in &request.target_photo_ids {
            if target_id == &request.reference_photo_id {
                skipped += 1;
                continue;
            }
            let src = self.registry.source(&request.scan_id, target_id)?;
            let current = self.get_sidecar(&request.scan_id, target_id)?;
            let stripped = image::detect::series_match::strip_series_match_ops(&current.ops);
            let parsed = image::edit::ops::parse_ops(&stripped)?;
            let active_ops = image::edit::ops::active_known_ops(&parsed);
            let work =
                self.images
                    .working_preview(&src, image::detect::DETECT_MAX_SIDE, &active_ops)?;
            let Some(cur_sample) = image::detect::series_match::measure_look(&work) else {
                skipped += 1;
                continue;
            };
            let deltas = image::detect::series_match::compute_series_deltas(
                ref_sample,
                cur_sample,
                request.match_exposure,
                request.match_white_balance,
                request.strength,
            );
            let merged = image::detect::series_match::merge_series_match_ops(&stripped, deltas);
            let saved = self.save_sidecar(&request.scan_id, target_id, merged, None)?;
            let op_count = saved.ops.iter().filter(|o| o.enabled).count();
            items.push(ItemState {
                id: target_id.clone(),
                tags: saved.tags,
                edit_hash: saved.edit_hash,
                op_count,
                variant_label: saved.label,
            });
            applied += 1;
        }

        Ok(SeriesMatchResult {
            applied,
            skipped,
            items,
        })
    }

    fn require_writable(&self) -> Result<(), FsError> {
        if self.writable {
            Ok(())
        } else {
            Err(FsError::new(
                FsErrorCode::ReadOnly,
                "writing sidecars is disabled in read-only mode",
                None,
            ))
        }
    }

    /// The file of a listed photo, to be handed to another program.
    pub fn photo_file(&self, scan_id: &str, photo_id: &str) -> Result<PathBuf, FsError> {
        let photo = self.registry.source(scan_id, photo_id)?;
        opener::check(&photo.path)?;
        Ok(photo.path)
    }

    /// A listed photo to be downloaded.
    pub fn open_photo(&self, scan_id: &str, photo_id: &str) -> Result<PhotoFile, FsError> {
        let photo = self.registry.source(scan_id, photo_id)?;
        opener::check(&photo.path)?;
        photo.open()
    }

    /// Answers `<scan>.<photo>.<size>[s|u]` – now or when the image is ready. An image nobody waits
    /// for any more (`wanted`) is not made; `wanted` must return at once.
    pub fn serve_image(
        &self,
        kind: ImageKind,
        url_path: &str,
        wanted: impl Fn() -> bool + Send + 'static,
        reply: impl FnOnce(ImageReply) + Send + 'static,
    ) {
        let url = image::url::parse(url_path.trim_start_matches('/')).filter(|u| {
            if u.unedited {
                kind == ImageKind::Photo && matches!(u.size, 1600 | 2560)
            } else {
                kind.sizes().contains(&u.size) && (kind == ImageKind::Photo || !u.sharp)
            }
        });
        let Some(url) = url else {
            return reply(ImageReply::empty(404));
        };
        match self.registry.source(&url.scan, &url.photo) {
            Ok(photo) => match kind {
                ImageKind::Thumb => self.images.thumb(photo, url.size, wanted, reply),
                ImageKind::Photo => {
                    self.images
                        .photo(photo, url.size, url.sharp, url.unedited, wanted, reply)
                }
            },
            Err(e) => reply(ImageReply::empty(match e.code {
                FsErrorCode::Io | FsErrorCode::PermissionDenied => 500,
                _ => 404,
            })),
        }
    }

    /// Renders a thumbnail JPEG (`256`, `512` or `1024` px) for internal callers such as MCP
    /// (`get_photo_preview`, A59), optionally bypassing active sidecar ops when `unedited` is true.
    pub fn render_preview(
        &self,
        scan_id: &str,
        photo_id: &str,
        size: u32,
        unedited: bool,
        wanted: impl Fn() -> bool + Send + 'static,
        reply: impl FnOnce(ImageReply) + Send + 'static,
    ) {
        if !ImageKind::Thumb.sizes().contains(&size) {
            return reply(ImageReply::empty(404));
        }
        match self.registry.source(scan_id, photo_id) {
            Ok(mut photo) => {
                if unedited {
                    photo.edit_hash = None;
                }
                self.images.thumb(photo, size, wanted, reply);
            }
            Err(e) => reply(ImageReply::empty(match e.code {
                FsErrorCode::Io | FsErrorCode::PermissionDenied => 500,
                _ => 404,
            })),
        }
    }

    // --- settings, caches, keymap -----------------------------------------------------------

    /// Reads `settings.json` (again).
    pub fn load_settings(&self) -> LoadedSettings {
        let _one = lock(&self.settings_lock);
        let loaded = settings::load(&settings_file(&self.dirs));
        self.apply(&loaded.settings);
        loaded
    }

    /// Sanitises, writes and applies the settings; the warnings name what was dropped.
    pub fn save_settings(
        &self,
        input: serde_json::Map<String, serde_json::Value>,
    ) -> Result<Vec<SettingsWarning>, FsError> {
        let _one = lock(&self.settings_lock);
        let file = settings_file(&self.dirs);
        let (stored, warnings) =
            settings::save(&file, input).map_err(|e| FsError::from_io(&e, &file))?;
        self.apply(&stored);
        Ok(warnings)
    }

    fn apply(&self, settings: &serde_json::Map<String, serde_json::Value>) {
        let limits = settings::effective(settings);
        self.images
            .set_limits(limits.thumbs_limit, limits.previews_limit);
    }

    pub fn cache_usage(&self) -> CacheUsage {
        self.images.usage()
    }

    /// Empties a cache; returns what is left.
    pub fn clear_cache(&self, what: CacheKind) -> Result<CacheUsage, FsError> {
        self.images.clear(what)
    }

    pub fn load_keymap_overrides(&self) -> KeymapOverrides {
        keymap_file::load(&self.dirs.config)
    }

    /// The shortcuts of an imported settings file become the user's own (A43).
    pub fn save_keymap_overrides(
        &self,
        bindings: BTreeMap<String, Vec<String>>,
    ) -> Result<(), FsError> {
        let _one = lock(&self.settings_lock);
        keymap_file::save(&self.dirs.config, bindings)
    }

    /// Writes a settings file to `target`, chosen by a person in the save dialog – refused below
    /// every folder whose photos may be shown (A43).
    pub fn export_settings(&self, target: &Path, text: &str) -> Result<(), FsError> {
        settings_export::write(target, text, &self.library.guard().roots())
    }

    /// No scan, metadata pass or export batch is running.
    pub fn is_idle(&self) -> bool {
        self.hub.is_idle() && self.meta.is_idle() && self.exports.is_idle()
    }
}

fn settings_file(dirs: &Dirs) -> PathBuf {
    dirs.config.join(settings::FILE_NAME)
}

/// Identifies a portrait retouch op slot so re-applying a Smart Portrait Profile replaces prior
/// portrait ops of the same role without disturbing tonal, crop or unknown future ops (`E41`, `A78`).
fn portrait_slot_key(op: &crate::sidecar::EditOp) -> Option<String> {
    match op.op.as_str() {
        "spotHeal" => Some("spotHeal".into()),
        "faceContour" => Some("faceContour".into()),
        "masked" => {
            if let Some(rr) = op.params.get("retouchRole").and_then(|v| v.as_str()) {
                return Some(format!("masked:rr:{rr}"));
            }
            if let Some(role) = op.params.get("role").and_then(|v| v.as_str())
                && matches!(role, "teeth" | "eyes")
            {
                return Some(format!("masked:role:{role}"));
            }
            None
        }
        _ => None,
    }
}

fn merge_portrait_ops_canonical(
    existing: &[crate::sidecar::EditOp],
    generated: &[crate::sidecar::EditOp],
) -> Vec<crate::sidecar::EditOp> {
    use std::collections::HashSet;
    let incoming_keys: HashSet<String> = generated.iter().filter_map(portrait_slot_key).collect();
    let mut out: Vec<crate::sidecar::EditOp> = existing
        .iter()
        .filter(|o| {
            portrait_slot_key(o)
                .as_ref()
                .is_none_or(|k| !incoming_keys.contains(k))
        })
        .cloned()
        .collect();

    let mut used_ids: HashSet<String> = out.iter().map(|o| o.id.clone()).collect();
    let mut seq = 1usize;
    for raw in generated {
        let mut op = raw.clone();
        while used_ids.contains(&op.id) {
            op.id = format!("op_pr_{seq}");
            seq += 1;
        }
        used_ids.insert(op.id.clone());

        let insert_at = match op.op.as_str() {
            "spotHeal" => out
                .iter()
                .position(|o| matches!(o.op.as_str(), "masked" | "faceContour" | "crop"))
                .unwrap_or(out.len()),
            "masked" => out
                .iter()
                .position(|o| matches!(o.op.as_str(), "faceContour" | "crop"))
                .unwrap_or(out.len()),
            "faceContour" => out.iter().position(|o| o.op == "crop").unwrap_or(out.len()),
            _ => out.len(),
        };
        out.insert(insert_at, op);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listener::Listener;
    use crate::model::{MetaEvent, PhotoEntry, ScanEvent};
    use std::fs;
    use std::sync::mpsc;
    use std::time::Duration;

    /// `<tmp>/{Fotos,app/config,app/cache}`
    struct Fixture {
        _tmp: tempfile::TempDir,
        base: PathBuf,
        lib: PathBuf,
    }

    fn fixture(files: &[&str]) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let lib = base.join("Fotos");
        fs::create_dir(&lib).unwrap();
        let mut jpeg = std::io::Cursor::new(Vec::new());
        ::image::RgbImage::from_pixel(24, 16, ::image::Rgb([200, 80, 40]))
            .write_to(&mut jpeg, ::image::ImageFormat::Jpeg)
            .unwrap();
        for name in files {
            let path = lib.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, jpeg.get_ref()).unwrap();
        }
        Fixture {
            _tmp: tmp,
            base,
            lib,
        }
    }

    impl Fixture {
        fn dirs(&self) -> Dirs {
            Dirs {
                config: self.base.join("app/config"),
                cache: self.base.join("app/cache"),
            }
        }

        fn server(&self) -> Arc<AppCore> {
            self.server_with_writable(false)
        }

        fn server_with_writable(&self, writable: bool) -> Arc<AppCore> {
            let options = Options {
                roots: Roots::Fixed(vec![self.lib.clone()]),
                max_scans: 4,
                writable,
            };
            AppCore::new(self.dirs(), options)
        }
    }

    /// The events of a run until its listener is dropped.
    fn events<E: Send + 'static, T>(start: impl FnOnce(Arc<Listener<E>>) -> T) -> (T, Vec<E>) {
        let (tx, rx) = mpsc::channel();
        let out = start(Listener::new(
            move |e| {
                let _ = tx.send(e);
            },
            || true,
        ));
        let mut events = Vec::new();
        loop {
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(e) => events.push(e),
                Err(mpsc::RecvTimeoutError::Disconnected) => return (out, events),
                Err(e) => panic!("no end: {e}"),
            }
        }
    }

    fn scan(core: &AppCore, folder: &Path) -> (OpenedFolder, Vec<PhotoEntry>) {
        let (opened, events) =
            events(|l| core.open_folder(folder.to_str().unwrap(), true, l).unwrap());
        assert!(matches!(events.last(), Some(ScanEvent::Done { .. })));
        let mut by_id: BTreeMap<String, PhotoEntry> = BTreeMap::new();
        for e in events {
            match e {
                ScanEvent::Batch { photos }
                | ScanEvent::Cached { photos, .. }
                | ScanEvent::CachedMore { photos, .. } => {
                    for p in photos {
                        by_id.insert(p.id.clone(), p);
                    }
                }
                ScanEvent::Diff {
                    added,
                    removed,
                    changed,
                } => {
                    for id in removed {
                        by_id.remove(&id);
                    }
                    for p in added.into_iter().chain(changed) {
                        by_id.insert(p.id.clone(), p);
                    }
                }
                _ => {}
            }
        }
        (opened, by_id.into_values().collect())
    }

    fn status(core: &AppCore, kind: ImageKind, url: &str) -> u16 {
        let (tx, rx) = mpsc::channel();
        core.serve_image(kind, url, || true, move |r| tx.send(r.status).unwrap());
        rx.recv_timeout(Duration::from_secs(20)).unwrap()
    }

    /// Everything below a folder: names, kinds, sizes, times, content.
    fn snapshot(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let m = fs::symlink_metadata(&path).unwrap();
            let content = if m.is_file() {
                paths::short_hash(&fs::read(&path).unwrap())
            } else {
                String::new()
            };
            out.push(format!(
                "{} {} {:?} {content}",
                path.display(),
                m.len(),
                m.modified().unwrap()
            ));
            if m.is_dir() {
                out.extend(snapshot(&path));
            }
        }
        out.sort();
        out
    }

    #[test]
    fn nothing_is_written_below_the_photos() {
        let f = fixture(&["a.jpg", "2025/Köln/b.JPG", "2025/c.png"]);
        fs::write(f.lib.join("2025/broken.jpg"), b"no photo").unwrap();
        fs::write(f.lib.join("notes.txt"), b"text").unwrap();
        let before = snapshot(&f.lib);
        let core = f.server();
        core.tidy_up();
        core.load_library();
        core.list_folders(None).unwrap();
        for _ in 0..2 {
            let (opened, photos) = scan(&core, &f.lib);
            assert_eq!(photos.len(), 4);
            core.list_folders(Some(&opened.folder.path)).unwrap();
            let (n, meta) = events(|l| core.read_metadata(&opened.scan_id, l).unwrap());
            assert!(n <= 4);
            assert!(matches!(
                meta.last(),
                Some(MetaEvent::Done { cancelled: false })
            ));
            for p in &photos {
                let id = format!("{}.{}", opened.scan_id, p.id);
                status(&core, ImageKind::Thumb, &format!("{id}.256"));
                status(&core, ImageKind::Photo, &format!("{id}.1600"));
                status(&core, ImageKind::Photo, &format!("{id}.0"));
                let _ = core.photo_info(&opened.scan_id, &p.id);
                core.photo_file(&opened.scan_id, &p.id).unwrap();
            }
        }
        core.save_settings(serde_json::Map::new()).unwrap();
        core.clear_cache(CacheKind::All).unwrap();
        let export = r#"{"format":"photo-commander-settings","version":1,"settings":{}}"#;
        for target in ["x.json", "2025/x.json", "a.jpg"] {
            let e = core.export_settings(&f.lib.join(target), export);
            assert_eq!(e.unwrap_err().code, FsErrorCode::InPhotoFolder, "{target}");
        }
        assert_eq!(snapshot(&f.lib), before);
        // it did write – into its own folders
        assert!(
            f.base
                .join("app/config")
                .join(settings::FILE_NAME)
                .is_file()
        );
        assert!(f.base.join("app/cache/scans").is_dir());
        let mut own: Vec<_> = fs::read_dir(&f.base)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        own.sort();
        assert_eq!(own, ["Fotos", "app"]);
    }

    #[test]
    fn only_listed_photos_are_handed_out() {
        let f = fixture(&["a.jpg", "sub/b.jpg"]);
        fs::write(f.lib.join("notes.txt"), b"text").unwrap();
        let core = f.server();
        let a = crate::scan::photo_id(&f.lib.join("a.jpg"));
        let scan_id = crate::scan::scan_id(&f.lib, true);
        // nobody has listed it yet
        assert_eq!(
            status(&core, ImageKind::Thumb, &format!("{scan_id}.{a}.256")),
            404
        );
        assert_eq!(
            core.photo_file(&scan_id, &a).unwrap_err().code,
            FsErrorCode::UnknownScan
        );
        let (opened, _) = scan(&core, &f.lib);
        assert_eq!(opened.scan_id, scan_id);
        // the image package decides what it is worth; the photo is known
        for size in [256, 512, 1024] {
            let url = format!("/{scan_id}.{a}.{size}");
            assert_ne!(status(&core, ImageKind::Thumb, &url), 404, "{url}");
        }
        for size in ["0", "1600", "2560", "3840", "2560s"] {
            let url = format!("{scan_id}.{a}.{size}");
            assert_ne!(status(&core, ImageKind::Photo, &url), 404, "{url}");
        }
        assert_eq!(core.photo_file(&scan_id, &a).unwrap(), f.lib.join("a.jpg"));
        assert_eq!(
            core.photo_info(&scan_id, &a).unwrap().location,
            "Fotos/a.jpg"
        );
        // other sizes, other photos, other shapes
        let notes = crate::scan::photo_id(&f.lib.join("notes.txt"));
        for (kind, url) in [
            (ImageKind::Thumb, format!("{scan_id}.{a}.0")),
            (ImageKind::Thumb, format!("{scan_id}.{a}.257")),
            (ImageKind::Thumb, format!("{scan_id}.{a}.256s")),
            (ImageKind::Photo, format!("{scan_id}.{a}.256")),
            (ImageKind::Photo, format!("{scan_id}.{a}.256s")),
            (ImageKind::Photo, format!("{scan_id}.{a}.99999")),
            (ImageKind::Thumb, format!("{scan_id}.{notes}.256")),
            (ImageKind::Thumb, format!("{a}.{scan_id}.256")),
            (ImageKind::Photo, "../../etc/passwd".to_owned()),
            (ImageKind::Photo, String::new()),
        ] {
            assert_eq!(status(&core, kind, &url), 404, "{url}");
        }
        assert_eq!(
            core.photo_info(&scan_id, &notes).unwrap_err().code,
            FsErrorCode::UnknownPhoto
        );
        // gone since the scan
        fs::remove_file(f.lib.join("a.jpg")).unwrap();
        assert_eq!(
            status(&core, ImageKind::Photo, &format!("{scan_id}.{a}.1600")),
            404
        );
        assert!(core.photo_file(&scan_id, &a).is_err());
    }

    #[test]
    fn the_tree_shows_what_a_scan_counted() {
        let f = fixture(&["a.jpg", "2025/b.jpg", "2025/Mai/c.jpg"]);
        let core = f.server();
        let top = core.list_folders(None).unwrap();
        assert_eq!((top.path.as_str(), top.parent), ("", None));
        assert_eq!(top.folders[0].photos, None, "not counted yet");
        scan(&core, &f.lib);
        assert_eq!(core.list_folders(None).unwrap().folders[0].photos, Some(3));
        let inner = core.list_folders(Some(&top.folders[0].path)).unwrap();
        assert_eq!(inner.parent, None);
        assert_eq!(
            (inner.folders[0].name.as_str(), inner.folders[0].photos),
            ("2025", Some(2))
        );
        // after a restart, too
        let core = f.server();
        assert_eq!(core.list_folders(None).unwrap().folders[0].photos, Some(3));
        let (opened, _) = scan(&core, &f.lib.join("2025/Mai"));
        let crumbs: Vec<_> = opened.crumbs.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(crumbs, ["Fotos", "2025", "Mai"]);
        assert_eq!(opened.parent, Some(paths::text(&f.lib.join("2025"))));
    }

    #[test]
    fn folders_outside_the_library_are_refused() {
        let f = fixture(&["a.jpg"]);
        let core = f.server();
        for outside in [f.base.clone(), f.base.join("app"), f.base.join("Fotos2")] {
            let path = outside.to_str().unwrap();
            let e = core.list_folders(Some(path)).unwrap_err();
            assert_eq!(e.code, FsErrorCode::OutsideLibrary);
            let ear = Listener::new(|_| panic!("no event"), || true);
            let e = core.open_folder(path, false, ear).unwrap_err();
            assert_eq!(e.code, FsErrorCode::OutsideLibrary);
        }
        assert!(core.choose_start_folder(&f.base).is_err());
        assert!(core.is_idle());
    }

    #[test]
    fn the_desktop_moves_from_folder_to_folder() {
        let f = fixture(&["a.jpg"]);
        let tour = f.base.join("Tour");
        fs::create_dir(&tour).unwrap();
        fs::copy(f.lib.join("a.jpg"), tour.join("t.jpg")).unwrap();
        let core = AppCore::new(
            f.dirs(),
            Options {
                roots: Roots::Chosen {
                    pictures: Some(f.lib.clone()),
                },
                max_scans: 4,
                writable: true,
            },
        );
        let (fotos, photos) = scan(&core, &f.lib);
        assert_eq!(
            core.photo_info(&fotos.scan_id, &photos[0].id)
                .unwrap()
                .location,
            paths::text(&f.lib.join("a.jpg"))
        );
        let path = tour.to_str().unwrap();
        assert!(core.list_folders(Some(path)).is_err());
        // the settings folder is no photo folder
        assert_eq!(
            core.choose_start_folder(&f.base).unwrap_err().code,
            FsErrorCode::OverlapsAppData
        );
        let state = core.choose_start_folder(&tour).unwrap();
        assert_eq!(state.roots[0].name, "Tour");
        assert_eq!(scan(&core, &tour).1.len(), 1);
        // the folder before is still allowed: its photos may be on the screen
        assert!(core.photo_file(&fotos.scan_id, &photos[0].id).is_ok());
        let state = core.use_recent_folder(&state.recent[0].id).unwrap();
        assert_eq!(state.roots[0].name, "Fotos");
    }

    #[test]
    fn an_export_goes_anywhere_but_into_a_folder_with_photos() {
        let f = fixture(&["a.jpg"]);
        let old = f.base.join("Tour");
        fs::create_dir(&old).unwrap();
        let options = Options {
            roots: Roots::Chosen {
                pictures: Some(old.clone()),
            },
            max_scans: 4,
            writable: true,
        };
        let core = AppCore::new(f.dirs(), options);
        core.choose_start_folder(&f.lib).unwrap();
        let text = r#"{"format":"photo-commander-settings","version":1,"settings":{}}"#;
        // the start folder and the ones before it
        for folder in [&f.lib, &old] {
            let e = core.export_settings(&folder.join("x.json"), text);
            assert_eq!(e.unwrap_err().code, FsErrorCode::InPhotoFolder);
        }
        let target = f.base.join("x.json");
        core.export_settings(&target, text).unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), text);
    }

    #[test]
    fn settings_are_cleaned_and_kept() {
        let f = fixture(&[]);
        let core = f.server();
        let input = serde_json::json!({ "cache.thumbsGiB": 3, "cache.previewsGiB": -1, "x": 1 });
        let warnings = core
            .save_settings(input.as_object().unwrap().clone())
            .unwrap();
        assert!(!warnings.is_empty());
        let loaded = f.server().load_settings();
        assert_eq!(loaded.settings["cache.thumbsGiB"], 3);
        assert!(!loaded.settings.contains_key("cache.previewsGiB"));
        assert!(core.load_keymap_overrides().warning.is_none());
        assert_eq!(core.cache_usage(), CacheUsage::default());
    }

    /// Snapshot of only the original photo files (excluding sidecars and folder indices).
    fn photo_snapshot(dir: &Path) -> Vec<String> {
        snapshot(dir)
            .into_iter()
            .filter(|line| !line.contains(".json "))
            .collect()
    }

    #[test]
    fn read_only_refuses_tagging_and_writable_keeps_originals_unchanged() {
        let f = fixture(&["a.jpg", "sub/b.jpg"]);
        let orig_before = photo_snapshot(&f.lib);

        // Read-only server rejects set_tags
        let ro = f.server_with_writable(false);
        assert!(!ro.load_library().capabilities.writable);
        let (opened, photos) = scan(&ro, &f.lib);
        let err = ro
            .set_tags(
                &opened.scan_id,
                &[photos[0].id.clone()],
                PhotoTagsPatch {
                    rating: Some(5),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert_eq!(err.code, FsErrorCode::ReadOnly);
        assert!(!f.lib.join(crate::sidecar::FOLDER_INDEX_NAME).exists());

        // Writable mode updates `.photo-commander.json` without touching originals
        let rw = f.server_with_writable(true);
        assert!(rw.load_library().capabilities.writable);
        let (opened, photos) = scan(&rw, &f.lib);
        let a_id = photos
            .iter()
            .find(|p| p.name == "a.jpg")
            .unwrap()
            .id
            .clone();
        let states = rw
            .set_tags(
                &opened.scan_id,
                std::slice::from_ref(&a_id),
                PhotoTagsPatch {
                    rating: Some(4),
                    color: Some(Some(crate::model::ColorLabel::Red)),
                    rejected: Some(true),
                },
            )
            .unwrap();
        assert_eq!(states.len(), 1);
        assert_eq!(states[0].tags.rating, 4);
        assert_eq!(states[0].tags.color, Some(crate::model::ColorLabel::Red));
        assert!(states[0].tags.rejected);
        assert_eq!(photo_snapshot(&f.lib), orig_before);

        // Fresh scan reads the tags via `ScanEvent::States`
        let (_, evs) = events(|l| rw.open_folder(f.lib.to_str().unwrap(), true, l).unwrap());
        let delivered: Vec<_> = evs
            .into_iter()
            .filter_map(|e| match e {
                ScanEvent::States { items } => Some(items),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].id, a_id);
        assert_eq!(delivered[0].tags.rating, 4);
        assert_eq!(photo_snapshot(&f.lib), orig_before);
    }

    #[test]
    fn large_folder_with_index_loads_tags_without_touching_originals() {
        let f = fixture(&[]);
        for i in 0..1000 {
            fs::write(f.lib.join(format!("img_{i:04}.jpg")), b"fake").unwrap();
        }
        let orig_before = photo_snapshot(&f.lib);
        let idx = serde_json::json!({
            "format": "photo-commander-folder",
            "version": 1,
            "items": {
                "img_0000.jpg": { "rating": 5, "color": "green", "updatedAt": "2027-01-01T10:00:00Z" },
                "img_0999.jpg": { "rejected": true, "updatedAt": "2027-01-01T10:00:00Z" }
            }
        });
        fs::write(
            f.lib.join(crate::sidecar::FOLDER_INDEX_NAME),
            serde_json::to_vec_pretty(&idx).unwrap(),
        )
        .unwrap();

        let core = f.server();
        let (_, evs) = events(|l| core.open_folder(f.lib.to_str().unwrap(), false, l).unwrap());
        let states: Vec<_> = evs
            .into_iter()
            .filter_map(|e| match e {
                ScanEvent::States { items } => Some(items),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(states.len(), 2);
        assert_eq!(photo_snapshot(&f.lib), orig_before);
    }

    #[test]
    fn copied_photo_and_sidecar_reconcile_tags_without_folder_index() {
        let f = fixture(&["a.jpg"]);
        let sc = serde_json::json!({
            "format": "photo-commander-sidecar",
            "version": 1,
            "source": "a.jpg",
            "tags": {
                "rating": 3,
                "color": "yellow",
                "updatedAt": "2027-01-01T12:00:00Z"
            },
            "ops": []
        });
        fs::write(
            f.lib.join("a.jpg.json"),
            serde_json::to_vec_pretty(&sc).unwrap(),
        )
        .unwrap();
        let core = f.server();
        let (_, evs) = events(|l| core.open_folder(f.lib.to_str().unwrap(), false, l).unwrap());
        let states: Vec<_> = evs
            .into_iter()
            .filter_map(|e| match e {
                ScanEvent::States { items } => Some(items),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(states.len(), 1);
        assert_eq!(states[0].tags.rating, 3);
        assert_eq!(states[0].tags.color, Some(crate::model::ColorLabel::Yellow));
    }

    #[test]
    fn variant_lifecycle_and_orphaned_variant_safety() {
        let f = fixture(&["a.jpg"]);
        // Orphaned variant without original must be safely ignored, never deleted
        let orphan = f.lib.join("missing.jpg.01.json");
        fs::write(
            &orphan,
            r#"{"format":"photo-commander-sidecar","version":1,"source":"missing.jpg","variant":"01","ops":[]}"#,
        )
        .unwrap();
        let orig_before = photo_snapshot(&f.lib);

        // Read-only rejects create/rename/delete
        let ro = f.server_with_writable(false);
        let (opened, photos) = scan(&ro, &f.lib);
        assert_eq!(photos.len(), 1, "orphan not listed");
        assert!(orphan.is_file(), "orphan never deleted");
        let base_id = photos[0].id.clone();
        assert_eq!(
            ro.create_variant(&opened.scan_id, &base_id, None, None)
                .unwrap_err()
                .code,
            FsErrorCode::ReadOnly
        );

        // Writable lifecycle: create, tag, duplicate, rename, delete
        let rw = f.server_with_writable(true);
        let (opened, photos) = scan(&rw, &f.lib);
        let base_id = photos[0].id.clone();
        let v1 = rw
            .create_variant(&opened.scan_id, &base_id, None, Some("S/W".into()))
            .unwrap();
        assert_eq!(v1.entry.variant.as_deref(), Some("01"));
        assert_eq!(v1.entry.source_id, base_id);
        assert_eq!(v1.entry.variant_label.as_deref(), Some("S/W"));
        // Image serving works immediately without rescan
        assert_ne!(
            status(
                &rw,
                ImageKind::Thumb,
                &format!("{}.{}.256", opened.scan_id, v1.entry.id)
            ),
            404
        );

        // Tag variant + duplicate it
        rw.set_tags(
            &opened.scan_id,
            std::slice::from_ref(&v1.entry.id),
            PhotoTagsPatch {
                rating: Some(5),
                ..Default::default()
            },
        )
        .unwrap();
        let v2 = rw
            .create_variant(
                &opened.scan_id,
                &base_id,
                Some(&v1.entry.id),
                Some("Crop".into()),
            )
            .unwrap();
        assert_eq!(v2.entry.variant.as_deref(), Some("02"));
        assert_eq!(v2.state.tags.rating, 5);

        // Rescan sees base + 2 variants, while folder counts still report 1 original photo
        let (_, rescanned) = scan(&rw, &f.lib);
        assert_eq!(rescanned.len(), 3);
        assert_eq!(
            rw.list_folders(None).unwrap().folders[0].photos,
            Some(1),
            "tree counts reflect original photos"
        );

        // Rename & delete variant; deleting base photo fails hard
        let renamed = rw
            .rename_variant(&opened.scan_id, &v1.entry.id, Some("B&W".into()))
            .unwrap();
        assert_eq!(renamed.variant_label.as_deref(), Some("B&W"));
        assert_eq!(
            rw.delete_variant(&opened.scan_id, &base_id)
                .unwrap_err()
                .code,
            FsErrorCode::UnknownVariant
        );
        rw.delete_variant(&opened.scan_id, &v1.entry.id).unwrap();
        assert!(!f.lib.join("a.jpg.01.json").exists());
        assert_eq!(
            rw.photo_info(&opened.scan_id, &v1.entry.id)
                .unwrap_err()
                .code,
            FsErrorCode::UnknownPhoto
        );

        assert_eq!(photo_snapshot(&f.lib), orig_before);
    }

    #[test]
    fn save_sidecar_renders_edited_images_and_cleans_up_empty_base_sidecar() {
        let f = fixture(&["a.jpg"]);
        let orig_before = photo_snapshot(&f.lib);

        let rw = f.server_with_writable(true);
        let (opened, photos) = scan(&rw, &f.lib);
        let id = photos[0].id.clone();

        // Empty sidecar initially (readable even in read-only mode)
        let ro = f.server_with_writable(false);
        let (ro_opened, _) = scan(&ro, &f.lib);
        let empty = ro.get_sidecar(&ro_opened.scan_id, &id).unwrap();
        assert!(empty.ops.is_empty());
        assert!(empty.edit_hash.is_none());

        // Read-only refuses save_sidecar
        let op = crate::sidecar::EditOp {
            id: "op_1".into(),
            op: "monochrome".into(),
            enabled: true,
            label: None,
            params: serde_json::json!({ "red": 0.30, "green": 0.59, "blue": 0.11 }),
            extra: Default::default(),
        };
        assert_eq!(
            ro.save_sidecar(&ro_opened.scan_id, &id, vec![op.clone()], None)
                .unwrap_err()
                .code,
            FsErrorCode::ReadOnly
        );

        // Save monochrome edit on writable core -> serves grayscale photo, while 1600u stays original color!
        let saved = rw
            .save_sidecar(&opened.scan_id, &id, vec![op], None)
            .unwrap();
        assert!(saved.edit_hash.is_some());
        assert!(f.lib.join("a.jpg.json").is_file());

        let fetch = |kind: ImageKind, suffix: &str| {
            let (tx, rx) = mpsc::channel();
            rw.serve_image(
                kind,
                &format!("{}.{id}.{suffix}", opened.scan_id),
                || true,
                move |r| tx.send((r.status, r.body.into_bytes().unwrap())).unwrap(),
            );
            rx.recv_timeout(Duration::from_secs(20)).unwrap()
        };

        let (st, edited_bytes) = fetch(ImageKind::Photo, "1600");
        assert_eq!(st, 200);
        let edited_img = ::image::load_from_memory(&edited_bytes).unwrap().to_rgb8();
        let px_e = edited_img.get_pixel(12, 8).0;
        // Monochrome: R ≈ G ≈ B (whereas original fixture pixel is [200, 80, 40])
        assert!(
            px_e[0].abs_diff(px_e[1]) <= 3 && px_e[1].abs_diff(px_e[2]) <= 3,
            "{px_e:?}"
        );

        let (st_t, thumb_bytes) = fetch(ImageKind::Thumb, "256");
        assert_eq!(st_t, 200);
        let thumb_img = ::image::load_from_memory(&thumb_bytes).unwrap().to_rgb8();
        let px_t = thumb_img.get_pixel(12, 8).0;
        assert!(
            px_t[0].abs_diff(px_t[1]) <= 3 && px_t[1].abs_diff(px_t[2]) <= 3,
            "{px_t:?}"
        );

        // 1600u returns unedited original colours!
        let (st_u, unedited_bytes) = fetch(ImageKind::Photo, "1600u");
        assert_eq!(st_u, 200);
        let unedited_img = ::image::load_from_memory(&unedited_bytes)
            .unwrap()
            .to_rgb8();
        let px_u = unedited_img.get_pixel(12, 8).0;
        assert!(px_u[0] > px_u[2] + 80, "1600u must stay unedited: {px_u:?}");

        // Rejects invalid suffix (thumb u, 3840u)
        assert_eq!(fetch(ImageKind::Thumb, "256u").0, 404);
        assert_eq!(fetch(ImageKind::Photo, "3840u").0, 404);

        // Clearing ops on base photo deletes `<photo>.json` (A61) while keeping originals bit-identical
        let cleared = rw.save_sidecar(&opened.scan_id, &id, vec![], None).unwrap();
        assert!(cleared.edit_hash.is_none());
        assert!(!f.lib.join("a.jpg.json").exists());
        assert_eq!(photo_snapshot(&f.lib), orig_before);
    }

    #[test]
    fn batch_apply_ops_all_three_modes_on_base_and_variants_and_read_only() {
        let f = fixture(&["a.jpg", "b.jpg"]);
        let orig_before = photo_snapshot(&f.lib);

        let exp_tpl = |ev: f64| EditOpTemplate {
            op: "exposure".into(),
            enabled: true,
            label: None,
            params: serde_json::json!({ "ev": ev }),
        };
        let contrast_tpl = |val: i32| EditOpTemplate {
            op: "contrast".into(),
            enabled: true,
            label: None,
            params: serde_json::json!({ "value": val }),
        };

        // Read-only refuses batch_apply_ops and preset writes
        let ro = f.server_with_writable(false);
        let (ro_open, ro_photos) = scan(&ro, &f.lib);
        assert_eq!(
            ro.batch_apply_ops(
                &ro_open.scan_id,
                &[ro_photos[0].id.clone()],
                vec![exp_tpl(0.5)],
                BatchOpMode::Append
            )
            .unwrap_err()
            .code,
            FsErrorCode::ReadOnly
        );
        assert_eq!(
            ro.save_preset("Warm", vec![exp_tpl(0.5)]).unwrap_err().code,
            FsErrorCode::ReadOnly
        );
        assert!(ro.list_presets().is_empty());

        // Writable core: create a variant of a.jpg and seed a.jpg with an unknown future op
        let rw = f.server_with_writable(true);
        let (opened, photos) = scan(&rw, &f.lib);
        let a_id = photos
            .iter()
            .find(|p| p.name == "a.jpg")
            .unwrap()
            .id
            .clone();
        let b_id = photos
            .iter()
            .find(|p| p.name == "b.jpg")
            .unwrap()
            .id
            .clone();
        let v1 = rw
            .create_variant(&opened.scan_id, &a_id, None, Some("S/W 16:9".into()))
            .unwrap();
        let v1_id = v1.entry.id.clone();

        // Tag a.jpg so we verify tags are mirrored on batch_apply_ops
        rw.set_tags(
            &opened.scan_id,
            std::slice::from_ref(&a_id),
            PhotoTagsPatch {
                rating: Some(5),
                ..Default::default()
            },
        )
        .unwrap();

        // Seed a.jpg with exposure + unknown forward-compat op
        rw.save_sidecar(
            &opened.scan_id,
            &a_id,
            vec![
                crate::sidecar::EditOp {
                    id: "orig_exp".into(),
                    op: "exposure".into(),
                    enabled: true,
                    label: None,
                    params: serde_json::json!({ "ev": 0.2 }),
                    extra: Default::default(),
                },
                crate::sidecar::EditOp {
                    id: "future_1".into(),
                    op: "futureAiDen".into(),
                    enabled: true,
                    label: None,
                    params: serde_json::json!({ "strength": 0.7 }),
                    extra: Default::default(),
                },
            ],
            None,
        )
        .unwrap();

        let targets = vec![a_id.clone(), v1_id.clone(), b_id.clone()];

        // 1) Append: appends fresh op_ IDs onto base + variant + untouched photo
        let st_append = rw
            .batch_apply_ops(
                &opened.scan_id,
                &targets,
                vec![contrast_tpl(15)],
                BatchOpMode::Append,
            )
            .unwrap();
        assert_eq!(st_append.len(), 3);
        assert_eq!(st_append[0].tags.rating, 5);
        assert_eq!(st_append[0].op_count, 2); // exposure + contrast (unknown ignored in op_count)
        assert_eq!(st_append[1].variant_label.as_deref(), Some("S/W 16:9"));
        assert_eq!(st_append[1].op_count, 1);
        assert_eq!(st_append[2].op_count, 1);

        let sc_a = rw.get_sidecar(&opened.scan_id, &a_id).unwrap();
        assert_eq!(sc_a.ops.len(), 3);
        assert!(sc_a.ops[2].id.starts_with("op_"));

        // 2) ReplaceTypes: replaces existing exposure on a.jpg, appends exposure on v1 & b.jpg,
        //    and replaces contrast on all three
        let st_replace_types = rw
            .batch_apply_ops(
                &opened.scan_id,
                &targets,
                vec![exp_tpl(1.25), contrast_tpl(30)],
                BatchOpMode::ReplaceTypes,
            )
            .unwrap();
        assert_eq!(st_replace_types[0].op_count, 2);
        assert_eq!(st_replace_types[1].op_count, 2);
        assert_eq!(st_replace_types[2].op_count, 2);
        let sc_a = rw.get_sidecar(&opened.scan_id, &a_id).unwrap();
        assert_eq!(sc_a.ops.len(), 3); // exposure replaced in-place, unknown kept, contrast replaced
        assert_eq!(sc_a.ops[0].op, "exposure");
        assert_eq!(sc_a.ops[0].params["ev"], 1.25);
        assert_eq!(sc_a.ops[1].op, "futureAiDen");
        assert_eq!(sc_a.ops[2].op, "contrast");
        assert_eq!(sc_a.ops[2].params["value"], 30);

        // 3) ReplaceAll: replaces all known ops while preserving unknown future ops!
        let st_replace_all = rw
            .batch_apply_ops(
                &opened.scan_id,
                &targets,
                vec![EditOpTemplate {
                    op: "monochrome".into(),
                    enabled: true,
                    label: None,
                    params: serde_json::json!({ "red": 0.30, "green": 0.59, "blue": 0.11 }),
                }],
                BatchOpMode::ReplaceAll,
            )
            .unwrap();
        assert_eq!(st_replace_all[0].op_count, 1);
        assert_eq!(st_replace_all[1].op_count, 1);
        assert_eq!(st_replace_all[2].op_count, 1);
        let sc_a = rw.get_sidecar(&opened.scan_id, &a_id).unwrap();
        assert_eq!(sc_a.ops.len(), 2);
        assert_eq!(sc_a.ops[0].op, "monochrome");
        assert_eq!(sc_a.ops[1].op, "futureAiDen");

        // ReplaceAll with empty ops cleans up base sidecar b.jpg.json (A61), keeps v1 sidecar
        rw.batch_apply_ops(
            &opened.scan_id,
            &[b_id.clone(), v1_id.clone()],
            vec![],
            BatchOpMode::ReplaceAll,
        )
        .unwrap();
        assert!(!f.lib.join("b.jpg.json").exists());
        assert!(f.lib.join("a.jpg.01.json").is_file());

        // Invalid op fails atomically before modifying any sidecar
        assert_eq!(
            rw.batch_apply_ops(
                &opened.scan_id,
                &[b_id],
                vec![exp_tpl(99.0)],
                BatchOpMode::Append
            )
            .unwrap_err()
            .code,
            FsErrorCode::InvalidSidecar
        );

        // Presets CRUD on writable core
        let preset = rw
            .save_preset("Warm B&W", vec![exp_tpl(0.4), contrast_tpl(20)])
            .unwrap();
        assert_eq!(preset.slug, "warm-b-w");
        assert_eq!(ro.list_presets().len(), 1);
        rw.delete_preset(&preset.slug).unwrap();
        assert!(ro.list_presets().is_empty());

        assert_eq!(photo_snapshot(&f.lib), orig_before);
    }

    #[test]
    fn export_photos_respects_writable_protects_originals_and_supports_variants() {
        use crate::model::{
            ConflictPolicy, ExportColorSpace, ExportEvent, ExportFormat, ExportRequest,
        };

        let f = fixture(&["a.jpg"]);
        let orig_bytes = fs::read(f.lib.join("a.jpg")).unwrap();

        // Read-only server refuses Subfolder export, allows Download export!
        let ro = f.server_with_writable(false);
        let (ro_open, ro_photos) = scan(&ro, &f.lib);
        let a_id = ro_photos[0].id.clone();
        let make_req = |dest, conflict| ExportRequest {
            scan_id: ro_open.scan_id.clone(),
            photo_ids: vec![a_id.clone()],
            format: ExportFormat::Jpeg,
            quality: 90,
            bit_depth: None,
            max_side: Some(16),
            color_space: ExportColorSpace::Srgb,
            keep_exif: false,
            destination: dest,
            conflict,
            name_template: None,
            output_sharpen: None,
            watermark: None,
        };

        let err = ro
            .export_photos(
                make_req(
                    ExportDestination::Subfolder {
                        name: "jpg-out".into(),
                    },
                    ConflictPolicy::Unique,
                ),
                Listener::new(|_| {}, || true),
            )
            .unwrap_err();
        assert_eq!(err.code, FsErrorCode::ReadOnly);

        let (started, dl_events) = events(|l| {
            ro.export_photos(
                make_req(ExportDestination::Download, ConflictPolicy::Unique),
                l,
            )
            .unwrap()
        });
        assert_eq!(started.total, 1);
        let Some(ExportEvent::Done {
            written: 1,
            download_token: Some(tok),
            ..
        }) = dl_events.last().cloned()
        else {
            panic!("expected download token in read-only mode: {dl_events:?}");
        };
        let dl = ro.take_export_download(&tok).unwrap();
        assert_eq!(dl.file_name, "a.jpg");
        assert_eq!(
            craft_image_codecs::decode(&dl.read_all().unwrap())
                .unwrap()
                .dimensions(),
            (16, 11)
        );
        drop(dl);

        // Writable mode: export into source folder with Overwrite fails with WouldOverwriteOriginal
        let rw = f.server_with_writable(true);
        let (rw_open, _) = scan(&rw, &f.lib);
        let mut overwrite_orig = make_req(
            ExportDestination::Folder {
                path: paths::text(&f.lib),
            },
            ConflictPolicy::Overwrite,
        );
        overwrite_orig.scan_id = rw_open.scan_id.clone();
        let (_, evs) = events(|l| rw.export_photos(overwrite_orig, l).unwrap());
        assert!(
            evs.iter().any(|e| matches!(
                e,
                ExportEvent::FileFailed { error, .. } if error.code == FsErrorCode::WouldOverwriteOriginal
            )),
            "expected WouldOverwriteOriginal: {evs:?}"
        );
        assert_eq!(fs::read(f.lib.join("a.jpg")).unwrap(), orig_bytes);

        // Subfolder export with variant label produces sanitized suffix and respects Skip/Unique
        let v1 = rw
            .create_variant(&rw_open.scan_id, &a_id, None, Some("S/W 16:9".into()))
            .unwrap();
        let mut sub_req = make_req(
            ExportDestination::Subfolder {
                name: "jpg-out".into(),
            },
            ConflictPolicy::Unique,
        );
        sub_req.scan_id = rw_open.scan_id.clone();
        sub_req.photo_ids = vec![a_id.clone(), v1.entry.id.clone()];
        let (_, evs1) = events(|l| rw.export_photos(sub_req.clone(), l).unwrap());
        assert!(matches!(
            evs1.last(),
            Some(ExportEvent::Done {
                written: 2,
                skipped: 0,
                failed: 0,
                ..
            })
        ));
        assert!(f.lib.join("jpg-out/a.jpg").is_file());
        assert!(f.lib.join("jpg-out/a-s-w-16-9.jpg").is_file());

        // Second run with Skip skips both existing files
        sub_req.conflict = ConflictPolicy::Skip;
        let (_, evs2) = events(|l| rw.export_photos(sub_req.clone(), l).unwrap());
        assert!(matches!(
            evs2.last(),
            Some(ExportEvent::Done {
                written: 0,
                skipped: 2,
                failed: 0,
                ..
            })
        ));

        // Third run with Unique writes a_1.jpg and a-s-w-16-9_1.jpg
        sub_req.conflict = ConflictPolicy::Unique;
        let (_, evs3) = events(|l| rw.export_photos(sub_req, l).unwrap());
        assert!(matches!(
            evs3.last(),
            Some(ExportEvent::Done {
                written: 2,
                skipped: 0,
                failed: 0,
                ..
            })
        ));
        assert!(f.lib.join("jpg-out/a_1.jpg").is_file());
        assert!(f.lib.join("jpg-out/a-s-w-16-9_1.jpg").is_file());
        assert_eq!(fs::read(f.lib.join("a.jpg")).unwrap(), orig_bytes);
    }

    #[test]
    fn analyze_portrait_quality_is_read_only_validates_bounds_and_preserves_originals() {
        let f = fixture(&["a.jpg"]);
        let orig_before = snapshot(&f.lib);

        let ro = f.server_with_writable(false);
        let (opened, photos) = scan(&ro, &f.lib);
        let a_id = photos[0].id.clone();

        // Empty list and > 200 IDs fail with InvalidArgument.
        assert_eq!(
            ro.analyze_portrait_quality(AnalyzeQualityRequest {
                scan_id: opened.scan_id.clone(),
                photo_ids: vec![],
            })
            .unwrap_err()
            .code,
            FsErrorCode::InvalidArgument
        );
        assert_eq!(
            ro.analyze_portrait_quality(AnalyzeQualityRequest {
                scan_id: opened.scan_id.clone(),
                photo_ids: vec![a_id.clone(); image::detect::quality::MAX_QUALITY_BATCH + 1],
            })
            .unwrap_err()
            .code,
            FsErrorCode::InvalidArgument
        );

        let res = ro.analyze_portrait_quality(AnalyzeQualityRequest {
            scan_id: opened.scan_id.clone(),
            photo_ids: vec![a_id.clone()],
        });
        #[cfg(feature = "face-detect")]
        {
            let first = res.expect("read-only portrait quality succeeds");
            assert_eq!(first.items.len(), 1);
            assert_eq!(first.items[0].photo_id, a_id);
            // Second call hits in-memory LRU cache and returns identical result.
            let second = ro
                .analyze_portrait_quality(AnalyzeQualityRequest {
                    scan_id: opened.scan_id.clone(),
                    photo_ids: vec![a_id],
                })
                .expect("cached quality lookup succeeds");
            assert_eq!(second, first);
        }
        #[cfg(not(feature = "face-detect"))]
        assert_eq!(res.unwrap_err().code, FsErrorCode::DetectionUnavailable);

        // Zero writes anywhere in the photo folder (A46, A69).
        assert_eq!(snapshot(&f.lib), orig_before);
    }
}
