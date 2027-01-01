//! Thin Tauri command layer of the desktop app: turns an `AppHandle` into the app's folders and a
//! `Channel` into a listener, runs the blocking work of [`crate::app::AppCore`] on
//! `spawn_blocking`, returns `FsError` on failure. What the app does lives in `app.rs`; only what
//! needs a window or the desktop is here: the dialogs of the system, the menu, full screen, quitting,
//! other programs.
//!
//! **Commands are never synchronous**: a synchronous command runs on the main thread in Tauri 2
//! and freezes the window on every slow disk. The test [`command_rules`] checks this.
//!
//! From comic-commander-tauri `commands.rs` (MIT, same author).

use crate::app::{AppCore, Dirs, ImageKind, Options};
use crate::app_menu::MenuSpec;
use crate::error::{FsError, FsErrorCode};
use crate::image::ImageReply;
use crate::keymap_file::KeymapOverrides;
use crate::library::Roots;
use crate::listener::Listener;
use crate::model::{
    AnalyzeQualityRequest, AnalyzeQualityResponse, AppInfo, BatchOpMode, CacheKind, CacheUsage,
    CreatedVariant, DetectMasksRequest, DetectMasksResponse, EditOpTemplate, EditPreset,
    ExportEvent, ExportProfile, ExportRequest, ExportStarted, FolderListing,
    HeadshotFramingRequest, HeadshotFramingResult, ItemState, LibraryState, MetaEvent,
    OpenedFolder, PhotoInfo, PhotoSidecar, PhotoTagsPatch, PortraitProfileBatchResult,
    PortraitProfileRequest, ProofingGalleryPicks, SaveExportProfileRequest, ScanEvent,
    SeriesMatchRequest, SeriesMatchResult,
};
use crate::paths;
use crate::settings::{LoadedSettings, SettingsWarning};
use crate::streams::{Alive, Streams};
use crate::{about, opener, platform, settings_export};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tauri::ipc::{Channel, IpcResponse};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// Scans whose photos the window may still ask for (A14).
const MAX_SCANS: usize = 16;

/// App-wide state: the core, created on first use (it needs the app's folders).
#[derive(Default)]
pub struct AppState {
    core: OnceLock<Arc<AppCore>>,
    streams: Arc<Streams>,
}

/// Runs blocking work off the async runtime.
async fn blocking<T, F>(f: F) -> Result<T, FsError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, FsError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_error)?
}

fn io_error(e: impl std::fmt::Display) -> FsError {
    FsError::new(FsErrorCode::Io, e.to_string(), None)
}

/// The app core with the folders of this installation.
pub fn core(app: &AppHandle) -> Result<Arc<AppCore>, FsError> {
    let state = app.state::<AppState>();
    if let Some(c) = state.core.get() {
        return Ok(c.clone());
    }
    let dirs = Dirs {
        config: app.path().app_config_dir().map_err(io_error)?,
        cache: app.path().app_cache_dir().map_err(io_error)?,
    };
    let make = || {
        AppCore::new(
            dirs,
            Options {
                roots: Roots::Chosen {
                    pictures: app.path().picture_dir().ok(),
                },
                max_scans: MAX_SCANS,
                writable: true,
            },
        )
    };
    Ok(state.core.get_or_init(make).clone())
}

/// The window as a listener: until `cancel_stream`, its last event or a closed channel.
fn listener<E>(
    streams: Arc<Streams>,
    stream_id: u32,
    alive: Alive,
    channel: Channel<E>,
    is_last: fn(&E) -> bool,
) -> Arc<Listener<E>>
where
    E: IpcResponse + Send + Sync + 'static,
{
    let flag = alive.clone();
    Listener::new(
        move |event: E| {
            if !alive.is_alive() {
                return;
            }
            let last = is_last(&event);
            if channel.send(event).is_err() {
                streams.cancel(stream_id);
            } else if last {
                streams.end(stream_id, &alive);
            }
        },
        move || flag.is_alive(),
    )
}

#[tauri::command]
pub async fn get_app_info(app: AppHandle) -> Result<AppInfo, FsError> {
    let pkg = app.package_info();
    let name = app.config().product_name.as_deref().unwrap_or(&pkg.name);
    Ok(about::app_info(name, &pkg.version.to_string()))
}

// --- library and folders --------------------------------------------------------------------

#[tauri::command]
pub async fn load_library(app: AppHandle) -> Result<LibraryState, FsError> {
    blocking(move || Ok(core(&app)?.load_library())).await
}

/// Native folder dialog: the Rust API of the plugin, the WebView has no permission for it.
/// `null`: closed without a choice.
#[tauri::command]
pub async fn pick_start_folder(app: AppHandle) -> Result<Option<LibraryState>, FsError> {
    blocking(move || {
        let core = core(&app)?;
        let mut dialog = app.dialog().file();
        if let Some(now) = core.load_library().roots.first() {
            dialog = dialog.set_directory(&now.path);
        }
        let Some(picked) = dialog.blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| FsError::new(FsErrorCode::InvalidPath, "not a local folder", None))?;
        core.choose_start_folder(&path).map(Some)
    })
    .await
}

#[tauri::command]
pub async fn use_recent_folder(app: AppHandle, id: String) -> Result<LibraryState, FsError> {
    blocking(move || core(&app)?.use_recent_folder(&id)).await
}

#[tauri::command]
pub async fn list_folders(app: AppHandle, path: Option<String>) -> Result<FolderListing, FsError> {
    blocking(move || core(&app)?.list_folders(path.as_deref())).await
}

// --- photos ---------------------------------------------------------------------------------

/// Lists a folder; the photos come as events until the end or `cancel_stream`.
#[tauri::command]
pub async fn open_folder(
    app: AppHandle,
    path: String,
    recursive: bool,
    stream_id: u32,
    on_event: Channel<ScanEvent>,
) -> Result<OpenedFolder, FsError> {
    let streams = app.state::<AppState>().streams.clone();
    let alive = streams.begin(stream_id);
    let ear = listener(streams.clone(), stream_id, alive.clone(), on_event, |e| {
        matches!(
            e,
            ScanEvent::Done { .. } | ScanEvent::Cancelled | ScanEvent::Failed { .. }
        )
    });
    blocking(move || core(&app)?.open_folder(&path, recursive, ear))
        .await
        .inspect_err(|_| streams.end(stream_id, &alive))
}

/// Reads the metadata of all photos of a scan; answers with the number still to be read.
#[tauri::command]
pub async fn read_metadata(
    app: AppHandle,
    scan_id: String,
    stream_id: u32,
    on_event: Channel<MetaEvent>,
) -> Result<u64, FsError> {
    let streams = app.state::<AppState>().streams.clone();
    let alive = streams.begin(stream_id);
    let ear = listener(streams.clone(), stream_id, alive.clone(), on_event, |e| {
        matches!(e, MetaEvent::Done { .. })
    });
    blocking(move || core(&app)?.read_metadata(&scan_id, ear))
        .await
        .inspect_err(|_| streams.end(stream_id, &alive))
}

/// The window does not listen to this stream any more (A5). Never ends anybody else's.
#[tauri::command]
pub async fn cancel_stream(app: AppHandle, stream_id: u32) -> Result<(), FsError> {
    app.state::<AppState>().streams.cancel(stream_id);
    Ok(())
}

#[tauri::command]
pub async fn photo_info(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
) -> Result<PhotoInfo, FsError> {
    blocking(move || core(&app)?.photo_info(&scan_id, &photo_id)).await
}

/// Updates tags (rating, colour label, rejected) for one or more listed photos.
#[tauri::command]
pub async fn set_tags(
    app: AppHandle,
    scan_id: String,
    photo_ids: Vec<String>,
    patch: PhotoTagsPatch,
) -> Result<Vec<ItemState>, FsError> {
    blocking(move || core(&app)?.set_tags(&scan_id, &photo_ids, patch)).await
}

/// Creates a new development variant (`<photo>.<nn>.json`).
#[tauri::command]
pub async fn create_variant(
    app: AppHandle,
    scan_id: String,
    source_photo_id: String,
    from_photo_id: Option<String>,
    label: Option<String>,
) -> Result<CreatedVariant, FsError> {
    blocking(move || {
        core(&app)?.create_variant(&scan_id, &source_photo_id, from_photo_id.as_deref(), label)
    })
    .await
}

/// Renames a development variant (`label`).
#[tauri::command]
pub async fn rename_variant(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
    label: Option<String>,
) -> Result<ItemState, FsError> {
    blocking(move || core(&app)?.rename_variant(&scan_id, &photo_id, label)).await
}

/// Deletes a development variant sidecar (`<photo>.<nn>.json`); never touches originals.
#[tauri::command]
pub async fn delete_variant(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
) -> Result<(), FsError> {
    blocking(move || core(&app)?.delete_variant(&scan_id, &photo_id)).await
}

/// Reads the reconciled sidecar (tags + ordered edit ops) for a photo or variant.
#[tauri::command]
pub async fn get_sidecar(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
) -> Result<PhotoSidecar, FsError> {
    blocking(move || core(&app)?.get_sidecar(&scan_id, &photo_id)).await
}

/// Validates and atomically saves the ordered edit ops (and optional variant label).
#[tauri::command]
pub async fn save_sidecar(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
    ops: Vec<crate::sidecar::EditOp>,
    label: Option<String>,
) -> Result<PhotoSidecar, FsError> {
    blocking(move || core(&app)?.save_sidecar(&scan_id, &photo_id, ops, label)).await
}

/// Runs read-only local portrait mask detection (`A65`, `A68`, `A69`).
#[tauri::command]
pub async fn detect_portrait_masks(
    app: AppHandle,
    request: DetectMasksRequest,
) -> Result<DetectMasksResponse, FsError> {
    blocking(move || core(&app)?.detect_portrait_masks(request)).await
}

/// Runs read-only local portrait eye sharpness and blink analysis (`A79`).
#[tauri::command]
pub async fn analyze_portrait_quality(
    app: AppHandle,
    request: AnalyzeQualityRequest,
) -> Result<AnalyzeQualityResponse, FsError> {
    blocking(move || core(&app)?.analyze_portrait_quality(request)).await
}

/// Applies a Smart Portrait Profile individually onto a batch of photos (`A78`).
#[tauri::command]
pub async fn apply_portrait_profile(
    app: AppHandle,
    request: PortraitProfileRequest,
) -> Result<PortraitProfileBatchResult, FsError> {
    blocking(move || core(&app)?.apply_portrait_profile(request)).await
}

/// Computes and optionally saves auto-headshot framing crops (`A83`, `E53`).
#[tauri::command]
pub async fn apply_headshot_framing(
    app: AppHandle,
    request: HeadshotFramingRequest,
) -> Result<HeadshotFramingResult, FsError> {
    blocking(move || core(&app)?.apply_headshot_framing(request)).await
}

/// Matches exposure and white balance of target photos to a reference portrait (`A84`, `E54`).
#[tauri::command]
pub async fn match_series_look(
    app: AppHandle,
    request: SeriesMatchRequest,
) -> Result<SeriesMatchResult, FsError> {
    blocking(move || core(&app)?.match_series_look(request)).await
}

/// Applies edit op templates onto one or more photos/variants (E32).
#[tauri::command]
pub async fn batch_apply_ops(
    app: AppHandle,
    scan_id: String,
    photo_ids: Vec<String>,
    ops: Vec<EditOpTemplate>,
    mode: BatchOpMode,
) -> Result<Vec<ItemState>, FsError> {
    blocking(move || core(&app)?.batch_apply_ops(&scan_id, &photo_ids, ops, mode)).await
}

/// Lists all saved edit presets (A58).
#[tauri::command]
pub async fn list_presets(app: AppHandle) -> Result<Vec<EditPreset>, FsError> {
    blocking(move || Ok(core(&app)?.list_presets())).await
}

/// Validates and atomically saves an edit preset (A58).
#[tauri::command]
pub async fn save_preset(
    app: AppHandle,
    name: String,
    ops: Vec<EditOpTemplate>,
) -> Result<EditPreset, FsError> {
    blocking(move || core(&app)?.save_preset(&name, ops)).await
}

/// Deletes a saved edit preset by slug (A58).
#[tauri::command]
pub async fn delete_preset(app: AppHandle, slug: String) -> Result<(), FsError> {
    blocking(move || core(&app)?.delete_preset(&slug)).await
}

/// Lists built-in and saved export profiles (`A87`).
#[tauri::command]
pub async fn list_export_profiles(app: AppHandle) -> Result<Vec<ExportProfile>, FsError> {
    blocking(move || Ok(core(&app)?.list_export_profiles())).await
}

/// Saves a custom export profile under `<config>/export-profiles/` (`A38`, `A87`).
#[tauri::command]
pub async fn save_export_profile(
    app: AppHandle,
    request: SaveExportProfileRequest,
) -> Result<ExportProfile, FsError> {
    blocking(move || core(&app)?.save_export_profile(request)).await
}

/// Deletes a user-saved export profile by slug (`A38`, `A87`).
#[tauri::command]
pub async fn delete_export_profile(app: AppHandle, slug: String) -> Result<(), FsError> {
    blocking(move || core(&app)?.delete_export_profile(&slug)).await
}

/// Lists all client proofing picks stored under `<config>/proofing/` (`A88`).
#[tauri::command]
pub async fn list_proofing_picks(app: AppHandle) -> Result<Vec<ProofingGalleryPicks>, FsError> {
    blocking(move || Ok(core(&app)?.list_proofing_picks())).await
}

/// Native folder picker for choosing a desktop export destination (E33).
#[tauri::command]
pub async fn pick_export_folder(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, FsError> {
    blocking(move || {
        let core = core(&app)?;
        let mut dialog = app.dialog().file();
        if let Some(raw) = default_path.as_deref()
            && let Ok(dir) = paths::validate(raw)
            && dir.is_dir()
        {
            dialog = dialog.set_directory(dir);
        } else if let Some(now) = core.load_library().roots.first() {
            dialog = dialog.set_directory(&now.path);
        }
        let Some(picked) = dialog.blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| FsError::new(FsErrorCode::InvalidPath, "not a local folder", None))?;
        Ok(Some(paths::text(&path)))
    })
    .await
}

/// Develops and exports one or more photos/variants, streaming progress events until done or
/// cancelled via `cancel_stream` (A56, A57, E33).
#[tauri::command]
pub async fn export_photos(
    app: AppHandle,
    request: ExportRequest,
    stream_id: u32,
    on_event: Channel<ExportEvent>,
) -> Result<ExportStarted, FsError> {
    let streams = app.state::<AppState>().streams.clone();
    let alive = streams.begin(stream_id);
    let ear = listener(streams.clone(), stream_id, alive.clone(), on_event, |e| {
        matches!(e, ExportEvent::Done { .. } | ExportEvent::Cancelled { .. })
    });
    blocking(move || core(&app)?.export_photos(request, ear))
        .await
        .inspect_err(|_| streams.end(stream_id, &alive))
}

/// Shows a listed photo in Finder / Explorer / the file manager.
#[tauri::command]
pub async fn reveal_photo(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
) -> Result<(), FsError> {
    blocking(move || platform::desktop::reveal(&core(&app)?.photo_file(&scan_id, &photo_id)?)).await
}

/// Opens a listed photo with the system's default app.
#[tauri::command]
pub async fn open_photo_external(
    app: AppHandle,
    scan_id: String,
    photo_id: String,
) -> Result<(), FsError> {
    blocking(move || opener::open_with_default_app(&core(&app)?.photo_file(&scan_id, &photo_id)?))
        .await
}

/// Handler of the image schemes: runs on a blocking thread, answers at once or when the image is
/// ready.
pub fn serve_image(
    app: &AppHandle,
    kind: ImageKind,
    url_path: &str,
    reply: impl FnOnce(ImageReply) + Send + 'static,
) {
    match core(app) {
        // the WebView does not tell when it no longer wants an image
        Ok(c) => c.serve_image(kind, url_path, || true, reply),
        Err(_) => reply(ImageReply::empty(500)),
    }
}

// --- settings and caches --------------------------------------------------------------------

#[tauri::command]
pub async fn load_settings(app: AppHandle) -> Result<LoadedSettings, FsError> {
    blocking(move || Ok(core(&app)?.load_settings())).await
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    settings: serde_json::Map<String, serde_json::Value>,
) -> Result<Vec<SettingsWarning>, FsError> {
    blocking(move || core(&app)?.save_settings(settings)).await
}

#[tauri::command]
pub async fn cache_usage(app: AppHandle) -> Result<CacheUsage, FsError> {
    blocking(move || Ok(core(&app)?.cache_usage())).await
}

#[tauri::command]
pub async fn clear_cache(app: AppHandle, what: CacheKind) -> Result<CacheUsage, FsError> {
    blocking(move || core(&app)?.clear_cache(what)).await
}

/// The user's shortcut overrides (`keymap.json`).
#[tauri::command]
pub async fn load_keymap_overrides(app: AppHandle) -> Result<KeymapOverrides, FsError> {
    blocking(move || Ok(core(&app)?.load_keymap_overrides())).await
}

/// The shortcuts of an imported settings file replace the user's own.
#[tauri::command]
pub async fn save_keymap_overrides(
    app: AppHandle,
    bindings: BTreeMap<String, Vec<String>>,
) -> Result<(), FsError> {
    blocking(move || core(&app)?.save_keymap_overrides(bindings)).await
}

/// Save dialog, then the settings file the frontend made (A43). `null`: closed without a choice,
/// else the name of the file.
#[tauri::command]
pub async fn export_settings(
    app: AppHandle,
    file_name: String,
    text: String,
) -> Result<Option<String>, FsError> {
    blocking(move || {
        settings_export::check(&text)?;
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("JSON", &["json"])
            .set_file_name(settings_export::file_name(&file_name)?);
        // the system would start where a folder was chosen last – with the photos
        if let Ok(documents) = app.path().document_dir() {
            dialog = dialog.set_directory(documents);
        }
        let Some(picked) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| FsError::new(FsErrorCode::InvalidPath, "not a local file", None))?;
        core(&app)?.export_settings(&path, &text)?;
        Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()))
    })
    .await
}

// --- window ---------------------------------------------------------------------------------

/// Full screen on/off – a command instead of a window permission for the WebView.
#[tauri::command]
pub async fn toggle_fullscreen(window: WebviewWindow) -> Result<bool, FsError> {
    let on = !window.is_fullscreen().map_err(io_error)?;
    window.set_fullscreen(on).map_err(io_error)?;
    Ok(on)
}

#[tauri::command]
pub async fn is_fullscreen(window: WebviewWindow) -> Result<bool, FsError> {
    window.is_fullscreen().map_err(io_error)
}

/// The title bar follows the colour scheme: `light`, `dark`, else the system's.
#[tauri::command]
pub async fn set_window_theme(window: WebviewWindow, theme: String) -> Result<(), FsError> {
    let theme = match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    window.set_theme(theme).map_err(io_error)
}

/// The native menu bar: checked always, set on macOS only (Windows and Linux draw an HTML one).
#[tauri::command]
pub async fn set_app_menu(app: AppHandle, spec: MenuSpec) -> Result<(), FsError> {
    crate::app_menu::validate(&spec)?;
    apply_app_menu(app, spec).await
}

/// macOS: menus are built on the main thread; the answer is awaited off the async runtime.
#[cfg(target_os = "macos")]
async fn apply_app_menu(app: AppHandle, spec: MenuSpec) -> Result<(), FsError> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(crate::app_menu::apply(&handle, &spec));
    })
    .map_err(io_error)?;
    blocking(move || rx.recv().map_err(io_error)?.map_err(io_error)).await
}

/// Windows/Linux: the HTML menu bar needs nothing from the backend.
#[cfg(not(target_os = "macos"))]
async fn apply_app_menu(_app: AppHandle, _spec: MenuSpec) -> Result<(), FsError> {
    Ok(())
}

/// Ends the app (action `app.quit`).
#[tauri::command]
pub async fn quit_app(app: AppHandle) -> Result<(), FsError> {
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod command_rules {
    /// Every `#[tauri::command]` is an `async fn` and registered in `lib.rs`.
    #[test]
    fn commands_are_async_and_registered() {
        let host = include_str!("lib.rs");
        let mut lines = include_str!("commands.rs").lines();
        let mut count = 0;
        while let Some(line) = lines.next() {
            if line.trim() == "#[tauri::command]" {
                let next = lines.next().unwrap_or_default().trim();
                let rest = next.strip_prefix("pub async fn ");
                let name = rest.and_then(|r| r.split('(').next());
                let name = name.unwrap_or_else(|| panic!("synchronous command: {next}"));
                assert!(
                    host.contains(&format!("commands::{name},")),
                    "{name} is not registered"
                );
                count += 1;
            }
        }
        assert_eq!(count, 44);
    }
}
