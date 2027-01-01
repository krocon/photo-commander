//! Photo Commander – the Rust backend.
//!
//! One core, two hosts (docs/architecture.md A2): the desktop app (Tauri, feature `desktop`, on by
//! default) and the windowless HTTP server for a NAS (crate `server/`, built without that feature).
//!
//! - [`app`]             the app without a host: everything below put together
//! - [`library`]         start folder and roots: what may be looked at (A7, A38)
//! - [`folders`]         one level of folders, what is left out (A10), links (A8)
//! - [`scan`], [`scan_hub`], [`scan_cache`], [`counts`]  photos of a folder (A9, A11–A13)
//! - [`listener`], [`streams`]  who gets the events of a run, and until when (A5)
//! - [`photo_registry`]  the photos that may be asked for (A14)
//! - [`meta_hub`]        metadata of a whole folder for sorting (E3)
//! - [`image`]           decoding, thumbnails, large images and their caches
//! - [`settings`], [`keymap_file`], [`config_file`], [`fs_atomic`]  the app's own files
//! - [`settings_export`] the settings as a file for somewhere else (A43)
//! - `commands`          (`desktop`) the thin Tauri layer

pub mod about;
pub mod app;
pub mod app_menu;
#[cfg(feature = "desktop")]
pub mod commands;
pub mod config_file;
pub mod counts;
pub mod error;
pub mod export_hub;
pub mod export_profiles;
pub mod export_writer;
pub mod folders;
pub mod fs_atomic;
pub mod image;
pub mod keymap_file;
pub mod library;
pub mod listener;
pub mod meta_hub;
pub mod model;
pub mod opener;
pub mod paths;
pub mod photo_file;
pub mod photo_registry;
pub mod platform;
pub mod presets;
pub mod proofing_store;
pub mod scan;
pub mod scan_cache;
pub mod scan_hub;
pub mod settings;
pub mod settings_export;
pub mod sidecar;
pub mod sidecar_store;
pub mod streams;
#[cfg(test)]
mod write_guard;

/// Where our own page comes from: only it may read the pixels of an image (A36, histogram).
#[cfg(feature = "desktop")]
fn page_origin() -> &'static str {
    if tauri::is_dev() {
        "http://localhost:1440"
    } else if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

/// The answer of the image schemes. The URL holds the time of the photo, so an image never
/// changes; errors are asked again.
#[cfg(feature = "desktop")]
fn http_reply(reply: image::ImageReply) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{Response, StatusCode, header};
    // the WebView takes bytes only, so an original is read here
    let (status, body) = match reply.body.into_bytes() {
        Ok(body) => (reply.status, body),
        Err(_) => (500, Vec::new()),
    };
    let cache = if status == 200 {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, reply.content_type)
        .header(header::CACHE_CONTROL, cache)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, page_origin())
        .body(body)
        .unwrap_or_else(|_| {
            let mut r = Response::new(Vec::new());
            *r.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
            r
        })
}

/// An image scheme: asynchronous, the work runs on blocking threads and in the image pools.
#[cfg(feature = "desktop")]
fn serve(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    kind: app::ImageKind,
    request: &tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let path = request.uri().path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        commands::serve_image(&app, kind, &path, move |reply| {
            responder.respond(http_reply(reply));
        });
    });
}

/// Starts the desktop app.
#[cfg(feature = "desktop")]
pub fn run() {
    tauri::Builder::default()
        // only its Rust API is used – the WebView gets no `dialog:` permission
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::AppState::default())
        .register_asynchronous_uri_scheme_protocol("pcthumb", |ctx, request, responder| {
            serve(ctx, app::ImageKind::Thumb, &request, responder);
        })
        .register_asynchronous_uri_scheme_protocol("pcphoto", |ctx, request, responder| {
            serve(ctx, app::ImageKind::Photo, &request, responder);
        })
        // native menu (macOS): a click is an action of the frontend
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            let id = event.id().0.clone();
            // Quit works even when the WebView hangs
            if id == "app.quit" {
                app.exit(0);
            } else if app_menu::valid_id(&id) {
                let _ = app.emit(app_menu::EVENT, app_menu::MenuAction { id });
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Ok(core) = commands::core(&handle) {
                    core.tidy_up();
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_info,
            commands::load_library,
            commands::pick_start_folder,
            commands::use_recent_folder,
            commands::list_folders,
            commands::open_folder,
            commands::read_metadata,
            commands::cancel_stream,
            commands::photo_info,
            commands::set_tags,
            commands::create_variant,
            commands::rename_variant,
            commands::delete_variant,
            commands::get_sidecar,
            commands::save_sidecar,
            commands::detect_portrait_masks,
            commands::analyze_portrait_quality,
            commands::apply_portrait_profile,
            commands::apply_headshot_framing,
            commands::match_series_look,
            commands::batch_apply_ops,
            commands::list_presets,
            commands::save_preset,
            commands::delete_preset,
            commands::list_export_profiles,
            commands::save_export_profile,
            commands::delete_export_profile,
            commands::list_proofing_picks,
            commands::pick_export_folder,
            commands::export_photos,
            commands::reveal_photo,
            commands::open_photo_external,
            commands::load_settings,
            commands::save_settings,
            commands::cache_usage,
            commands::clear_cache,
            commands::load_keymap_overrides,
            commands::save_keymap_overrides,
            commands::export_settings,
            commands::toggle_fullscreen,
            commands::is_fullscreen,
            commands::set_window_theme,
            commands::set_app_menu,
            commands::quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Photo Commander");
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use crate::folders::LinkGuard;
    use crate::image::{ImageBody, ImageReply};
    use crate::photo_file::PhotoFile;

    #[test]
    fn the_web_view_gets_the_whole_original_or_an_error() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("a.jpg");
        let bytes: Vec<u8> = (0..700_000).map(|i| i as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        let guard = LinkGuard::new(vec![d.path().to_path_buf()]);
        let photo = PhotoFile::open(&path, &guard).unwrap();
        let reply = || ImageReply {
            status: 200,
            content_type: "image/jpeg",
            body: ImageBody::File(photo.clone()),
        };
        let r = http_reply(reply());
        assert_eq!((r.status().as_u16(), r.body() == &bytes), (200, true));
        assert_eq!(r.headers()["content-type"], "image/jpeg");
        // shorter than when it was opened: an error that is asked again, nothing half
        std::fs::write(&path, b"short").unwrap();
        let r = http_reply(reply());
        assert_eq!((r.status().as_u16(), r.body().len()), (500, 0));
        assert_eq!(r.headers()["cache-control"], "no-store");
    }
}
