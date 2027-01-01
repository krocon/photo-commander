//! The commands of the app over HTTP (A5): `POST /api/<command>` with the arguments as a JSON
//! object – the same names and arguments as the Tauri commands of the desktop app, so the
//! frontend calls both hosts alike. Thin: check the arguments, run [`AppCore`] on a blocking
//! thread, turn an `FsError` into a status.
//!
//! Commands that report events (`open_folder`, `read_metadata`) answer with an event stream
//! ([`crate::events`]); closing the connection is how a listener leaves. What needs a window or a
//! desktop (the folder dialog and its recent folders, the file manager, other programs, full
//! screen, the menu, quitting) does not exist here – nor a command that ends somebody's scan, nor
//! one that writes a file besides `settings.json`: a browser downloads its export (A43).
//!
//! From comic-commander-tauri `server/src/api.rs` (MIT, same author).

use crate::events::{self, Outbox};
use crate::server::{MAX_BODY, NAME, Server, VERSION};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use pc_lib::app::AppCore;
use pc_lib::error::{FsError, FsErrorCode};
use pc_lib::listener::Listener;
use pc_lib::model::{
    AnalyzeQualityRequest, BatchOpMode, CacheKind, DetectMasksRequest, EditOpTemplate,
    ExportRequest, HeadshotFramingRequest, PhotoTagsPatch, PortraitProfileRequest,
    SaveExportProfileRequest, SeriesMatchRequest,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

/// The HTTP status of a failed command. The body is the `FsError` – the frontend goes by its
/// `code`, the status is for people with a network tab.
pub fn status_of(code: FsErrorCode) -> StatusCode {
    use FsErrorCode as C;
    match code {
        C::NotFound | C::UnknownScan | C::UnknownPhoto | C::UnknownVariant => StatusCode::NOT_FOUND,
        C::VariantExists | C::WouldOverwriteOriginal => StatusCode::CONFLICT,
        C::InvalidPath
        | C::NotADirectory
        | C::OutsideLibrary
        | C::OverlapsAppData
        | C::InPhotoFolder
        | C::InvalidMenu
        | C::InvalidSettings
        | C::InvalidArgument => StatusCode::BAD_REQUEST,
        C::PermissionDenied | C::ReadOnly => StatusCode::FORBIDDEN,
        C::UnsupportedFormat | C::UnsupportedImage | C::ImageTooLarge | C::InvalidSidecar => {
            StatusCode::UNPROCESSABLE_ENTITY
        }
        C::Busy => StatusCode::SERVICE_UNAVAILABLE,
        C::DetectionUnavailable => StatusCode::NOT_IMPLEMENTED,
        C::NoHomeDirectory | C::Io | C::ProgramNotFound => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn failure(error: FsError) -> Response {
    (status_of(error.code), Json(error)).into_response()
}

/// An answer for a request that is wrong in itself (unknown command, arguments that do not
/// fit). No `FsError` code of the app – the frontend shows it as "something went wrong".
fn refused(status: StatusCode, code: &str, message: String) -> Response {
    (
        status,
        Json(serde_json::json!({ "code": code, "message": message })),
    )
        .into_response()
}

/// Runs blocking work off the async runtime.
async fn blocking<T, F>(f: F) -> Result<T, FsError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, FsError> + Send + 'static,
{
    // a panic in the work: its text (paths, internals) is not for the client
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| FsError::new(FsErrorCode::Io, "the command failed", None))?
}

/// The arguments of a command must have arrived by then. hyper's own timer only covers the
/// request head: without this, a client that announces a body and never sends it would keep
/// its connection for ever.
const BODY_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(300)
} else {
    Duration::from_secs(30)
};

/// The body of a command: at most [`MAX_BODY`] bytes, within [`BODY_TIMEOUT`].
async fn read_body(request: Request) -> Result<Bytes, Box<Response>> {
    let body = axum::body::to_bytes(request.into_body(), MAX_BODY);
    match tokio::time::timeout(BODY_TIMEOUT, body).await {
        Err(_) => Err(Box::new(refused(
            StatusCode::REQUEST_TIMEOUT,
            "timeout",
            "the request body did not arrive in time".into(),
        ))),
        Ok(Err(_)) => Err(Box::new(refused(
            StatusCode::PAYLOAD_TOO_LARGE,
            "bad_request",
            "the request body is too big".into(),
        ))),
        Ok(Ok(bytes)) => Ok(bytes),
    }
}

/// A command with a plain answer.
async fn run<T, F>(f: F) -> Response
where
    T: Serialize + Send + 'static,
    F: FnOnce() -> Result<T, FsError> + Send + 'static,
{
    match blocking(f).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}

/// The browser as a listener: until its connection is gone.
fn listener<E: Serialize + 'static>(outbox: Arc<Outbox>) -> Arc<Listener<E>> {
    let stream = outbox.clone();
    Listener::new(move |e: E| outbox.send(&e), move || stream.is_open())
}

/// A command that reports events: `f` gets the queue of its stream. A command that fails
/// answers like any other (status + `FsError`).
async fn stream<T, F>(server: &Server, f: F) -> Response
where
    T: Serialize + Send + 'static,
    F: FnOnce(Arc<Outbox>) -> Result<T, FsError> + Send + 'static,
{
    let Some(permit) = server.stream_permit() else {
        return failure(FsError::new(
            FsErrorCode::Busy,
            "too many event streams",
            None,
        ));
    };
    let (outbox, mut stream) = events::channel(permit);
    match blocking(move || f(outbox)).await {
        Ok(value) => {
            stream.result(&value);
            events::response(stream)
        }
        Err(e) => failure(e),
    }
}

#[derive(Deserialize)]
struct ListFolders {
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
struct OpenFolder {
    path: String,
    recursive: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scan {
    scan_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Photo {
    scan_id: String,
    photo_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetTags {
    scan_id: String,
    photo_ids: Vec<String>,
    patch: PhotoTagsPatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateVariant {
    scan_id: String,
    source_photo_id: String,
    #[serde(default)]
    from_photo_id: Option<String>,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameVariant {
    scan_id: String,
    photo_id: String,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveSidecar {
    scan_id: String,
    photo_id: String,
    ops: Vec<pc_lib::sidecar::EditOp>,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchApplyOps {
    scan_id: String,
    photo_ids: Vec<String>,
    ops: Vec<EditOpTemplate>,
    mode: BatchOpMode,
}

#[derive(Deserialize)]
struct SavePreset {
    name: String,
    ops: Vec<EditOpTemplate>,
}

#[derive(Deserialize)]
struct DeletePreset {
    slug: String,
}

#[derive(Deserialize)]
struct ExportPhotos {
    request: ExportRequest,
}

#[derive(Deserialize)]
struct DetectPortraitMasks {
    request: DetectMasksRequest,
}

#[derive(Deserialize)]
struct AnalyzePortraitQuality {
    request: AnalyzeQualityRequest,
}

#[derive(Deserialize)]
struct ApplyPortraitProfile {
    request: PortraitProfileRequest,
}

#[derive(Deserialize)]
struct ApplyHeadshotFraming {
    request: HeadshotFramingRequest,
}

#[derive(Deserialize)]
struct MatchSeriesLook {
    request: SeriesMatchRequest,
}

#[derive(Deserialize)]
struct SaveExportProfile {
    request: SaveExportProfileRequest,
}

#[derive(Deserialize)]
struct DeleteExportProfile {
    slug: String,
}

#[derive(Deserialize)]
struct SaveSettings {
    settings: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
struct ClearCache {
    what: CacheKind,
}

/// The arguments of a command; no body = no arguments.
fn args<T: DeserializeOwned>(body: &Bytes) -> Result<T, Box<Response>> {
    let bytes: &[u8] = if body.is_empty() { b"{}" } else { body };
    serde_json::from_slice(bytes).map_err(|e| {
        Box::new(refused(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("arguments do not fit: {e}"),
        ))
    })
}

/// Optional `POST /mcp` Streamable HTTP endpoint (A59): returns 404 unless `PC_MCP_ENABLED=true`,
/// and runs behind `guard.rs` (host, password, origin checks) on the shared `AppCore`.
pub async fn mcp(State(server): State<Arc<Server>>, request: Request) -> Response {
    if !server.config.mcp_enabled {
        return StatusCode::NOT_FOUND.into_response();
    }
    let body = match read_body(request).await {
        Ok(b) => b,
        Err(resp) => return *resp,
    };
    let Ok(text) = std::str::from_utf8(&body) else {
        return refused(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "MCP request body must be UTF-8 JSON".into(),
        );
    };
    let handler = pc_mcp::protocol::McpHandler::new(server.core.clone());
    pc_mcp::http::handle_http_body(&handler, text).await
}

/// `GET /api/health`: for the container's health check and for pages that want to know whether
/// the server was started again. No password, nothing about the photos.
pub async fn health(State(server): State<Arc<Server>>) -> Response {
    Json(serde_json::json!({
        "status": "ok",
        "version": VERSION,
        "instance": server.instance,
    }))
    .into_response()
}

/// `POST /api/<command>`.
pub async fn command(
    State(server): State<Arc<Server>>,
    Path(name): Path<String>,
    request: Request,
) -> Response {
    let body = match read_body(request).await {
        Ok(body) => body,
        Err(response) => return *response,
    };
    let core: Arc<AppCore> = server.core.clone();
    macro_rules! args {
        ($t:ty) => {
            match args::<$t>(&body) {
                Ok(a) => a,
                Err(response) => return *response,
            }
        };
    }
    match name.as_str() {
        "get_app_info" => Json(pc_lib::about::app_info(NAME, VERSION)).into_response(),
        "load_library" => run(move || Ok(core.load_library())).await,
        "list_folders" => {
            let a = args!(ListFolders);
            run(move || core.list_folders(a.path.as_deref())).await
        }
        "open_folder" => {
            let a = args!(OpenFolder);
            stream(&server, move |out| {
                core.open_folder(&a.path, a.recursive, listener(out))
            })
            .await
        }
        "read_metadata" => {
            let a = args!(Scan);
            stream(&server, move |out| {
                core.read_metadata(&a.scan_id, listener(out))
            })
            .await
        }
        "photo_info" => {
            let a = args!(Photo);
            run(move || core.photo_info(&a.scan_id, &a.photo_id)).await
        }
        "set_tags" => {
            let a = args!(SetTags);
            run(move || core.set_tags(&a.scan_id, &a.photo_ids, a.patch)).await
        }
        "create_variant" => {
            let a = args!(CreateVariant);
            run(move || {
                core.create_variant(
                    &a.scan_id,
                    &a.source_photo_id,
                    a.from_photo_id.as_deref(),
                    a.label,
                )
            })
            .await
        }
        "rename_variant" => {
            let a = args!(RenameVariant);
            run(move || core.rename_variant(&a.scan_id, &a.photo_id, a.label)).await
        }
        "delete_variant" => {
            let a = args!(Photo);
            run(move || core.delete_variant(&a.scan_id, &a.photo_id)).await
        }
        "get_sidecar" => {
            let a = args!(Photo);
            run(move || core.get_sidecar(&a.scan_id, &a.photo_id)).await
        }
        "save_sidecar" => {
            let a = args!(SaveSidecar);
            run(move || core.save_sidecar(&a.scan_id, &a.photo_id, a.ops, a.label)).await
        }
        "detect_portrait_masks" => {
            let a = args!(DetectPortraitMasks);
            run(move || core.detect_portrait_masks(a.request)).await
        }
        "analyze_portrait_quality" => {
            let a = args!(AnalyzePortraitQuality);
            run(move || core.analyze_portrait_quality(a.request)).await
        }
        "apply_portrait_profile" => {
            let a = args!(ApplyPortraitProfile);
            run(move || core.apply_portrait_profile(a.request)).await
        }
        "apply_headshot_framing" => {
            let a = args!(ApplyHeadshotFraming);
            run(move || core.apply_headshot_framing(a.request)).await
        }
        "match_series_look" => {
            let a = args!(MatchSeriesLook);
            run(move || core.match_series_look(a.request)).await
        }
        "batch_apply_ops" => {
            let a = args!(BatchApplyOps);
            run(move || core.batch_apply_ops(&a.scan_id, &a.photo_ids, a.ops, a.mode)).await
        }
        "list_presets" => run(move || Ok(core.list_presets())).await,
        "save_preset" => {
            let a = args!(SavePreset);
            run(move || core.save_preset(&a.name, a.ops)).await
        }
        "delete_preset" => {
            let a = args!(DeletePreset);
            run(move || core.delete_preset(&a.slug)).await
        }
        "list_export_profiles" => run(move || Ok(core.list_export_profiles())).await,
        "save_export_profile" => {
            let a = args!(SaveExportProfile);
            run(move || core.save_export_profile(a.request)).await
        }
        "delete_export_profile" => {
            let a = args!(DeleteExportProfile);
            run(move || core.delete_export_profile(&a.slug)).await
        }
        "list_proofing_picks" => run(move || Ok(core.list_proofing_picks())).await,
        "export_photos" => {
            let a = args!(ExportPhotos);
            stream(&server, move |out| {
                core.export_photos(a.request, listener(out))
            })
            .await
        }
        "load_settings" => run(move || Ok(core.load_settings())).await,
        "save_settings" => {
            let a = args!(SaveSettings);
            run(move || core.save_settings(a.settings)).await
        }
        "cache_usage" => run(move || Ok(core.cache_usage())).await,
        "clear_cache" => {
            let a = args!(ClearCache);
            run(move || core.clear_cache(a.what)).await
        }
        "load_keymap_overrides" => run(move || Ok(core.load_keymap_overrides())).await,
        other => refused(
            StatusCode::NOT_FOUND,
            "unknown_command",
            format!("no command {other:?}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::testing::*;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use serde_json::{Value, json};

    /// The frames of an event stream, read until it ends: `(event, data)`.
    async fn frames(response: Response) -> Vec<(String, Value)> {
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        assert_eq!(response.headers()["x-accel-buffering"], "no");
        let body = tokio::time::timeout(Duration::from_secs(60), response.into_body().collect())
            .await
            .expect("the stream ends")
            .unwrap()
            .to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        text.split("\n\n")
            .filter(|f| !f.trim().is_empty() && !f.starts_with(':'))
            .map(|frame| {
                let (mut event, mut data) = (String::new(), String::new());
                for line in frame.lines() {
                    if let Some(v) = line.strip_prefix("event: ") {
                        event = v.to_owned();
                    } else if let Some(v) = line.strip_prefix("data: ") {
                        data.push_str(v);
                    }
                }
                (event, serde_json::from_str(&data).unwrap_or(Value::Null))
            })
            .collect()
    }

    fn kinds(frames: &[(String, Value)]) -> Vec<String> {
        frames
            .iter()
            .filter(|(e, _)| e == "message")
            .map(|(_, d)| d["kind"].as_str().unwrap_or_default().to_owned())
            .collect()
    }

    #[tokio::test]
    async fn the_way_of_a_photo_from_folder_to_image() {
        let t = server();
        std::fs::create_dir(t.lib.join("Sommer 2025")).unwrap();
        let path = t.lib.join("Sommer 2025").join("Hütte 🦸 01.jpg");
        std::fs::write(&path, jpeg(40, 60, 1)).unwrap();
        let (status, info) = t.call("get_app_info", json!({})).await;
        assert_eq!(
            (status, info["name"].as_str()),
            (StatusCode::OK, Some("Photo Commander"))
        );
        assert_eq!(info["version"], VERSION);

        let (_, library) = t.call("load_library", Value::Null).await;
        assert_eq!(
            library,
            json!({
                "roots": [{ "path": t.lib, "name": "lib" }],
                "recent": [],
                "canPick": false,
                "capabilities": {
                    "writable": false,
                    "canPick": false,
                    "canExportToFolder": false
                }
            })
        );
        // before the scan nobody knows how many photos there are
        let (_, tree) = t.call("list_folders", json!({ "path": null })).await;
        assert_eq!(
            tree,
            json!({ "path": "", "location": "", "parent": null, "truncated": false,
                "folders": [{ "path": t.lib, "name": "lib", "photos": null }] })
        );

        // scan: result first, the events of the walk, `end` when it is over
        let args = json!({ "path": t.lib, "recursive": true });
        let scan = frames(t.send(post("open_folder", args)).await).await;
        let (event, opened) = &scan[0];
        assert_eq!(event, "result");
        assert_eq!(opened["folder"]["name"], "lib");
        assert_eq!(opened["crumbs"].as_array().unwrap().len(), 1);
        assert_eq!(opened["parent"], Value::Null);
        assert_eq!(scan.last().unwrap().0, "end");
        assert_eq!(kinds(&scan), ["started", "batch", "counts", "done"]);
        let photo = &scan[2].1["photos"][0];
        assert_eq!(photo["name"], "Hütte 🦸 01.jpg");
        assert_eq!(photo["rel"], "Sommer 2025/Hütte 🦸 01.jpg");
        assert_eq!(
            (&photo["ext"], &photo["format"]),
            (&json!("JPG"), &json!("jpeg"))
        );
        let (scan_id, photo_id) = (&opened["scanId"], &photo["id"]);

        // now the tree has its numbers
        let (_, tree) = t.call("list_folders", json!({ "path": t.lib })).await;
        assert_eq!(tree["folders"][0]["photos"], 1);
        let sub = tree["folders"][0]["path"].clone();
        let (_, inner) = t.call("list_folders", json!({ "path": sub })).await;
        assert_eq!(inner["parent"], json!(t.lib));
        // for "copy path": the name of the root, not where it is mounted
        assert_eq!(tree["location"], "lib");
        assert_eq!(inner["location"], "lib/Sommer 2025");

        // metadata of all photos as events, details of one
        let args = json!({ "scanId": scan_id });
        let meta = frames(t.send(post("read_metadata", args)).await).await;
        assert_eq!(meta[0], ("result".to_owned(), json!(1)));
        assert_eq!(meta.last().unwrap().0, "end");
        assert_eq!(kinds(&meta).last().unwrap(), "done");
        let args = json!({ "scanId": scan_id, "photoId": photo_id });
        let (status, info) = t.call("photo_info", args).await;
        assert_eq!(status, StatusCode::OK, "{info}");
        // not where the folder is mounted
        assert_eq!(info["location"], "lib/Sommer 2025/Hütte 🦸 01.jpg");

        // the second time the list comes from the cache; every answer has the security headers
        let args = json!({ "path": t.lib, "recursive": true });
        let again = t.send(post("open_folder", args)).await;
        assert!(again.headers().contains_key("content-security-policy"));
        assert_eq!(again.headers()["x-content-type-options"], "nosniff");
        assert_eq!(
            again.headers()["cross-origin-resource-policy"],
            "same-origin"
        );
        assert_eq!(
            kinds(&frames(again).await),
            ["cached", "started", "counts", "done"]
        );
    }

    /// Two browsers look at the same folder; one tab is closed.
    #[tokio::test]
    async fn a_closed_connection_ends_only_its_own_listening() {
        let t = server();
        for i in 0..300 {
            let dir = t.lib.join(format!("d{i}"));
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("a.jpg"), b"x").unwrap();
        }
        let args = json!({ "path": t.lib, "recursive": true });
        let leaves = t.send(post("open_folder", args.clone())).await;
        let stays = t.send(post("open_folder", args)).await;
        drop(leaves);
        assert!(kinds(&frames(stays).await).contains(&"done".to_owned()));
        for _ in 0..200 {
            if t.server.core.is_idle() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("a scan is left over");
    }

    #[tokio::test]
    async fn errors_have_a_status_and_the_fs_error() {
        let t = server();
        std::fs::write(t.lib.join("a.jpg"), b"x").unwrap();
        let above = t.lib.parent().unwrap();
        // as text: joining would resolve the ".." of a Windows path
        let sep = std::path::MAIN_SEPARATOR;
        let up = format!("{}{sep}..{sep}web", t.lib.display());
        let unknown = json!({ "scanId": "0123456789abcdef", "photoId": "0123456789abcdef" });
        for (command, args, status, code) in [
            (
                "list_folders",
                json!({ "path": above }),
                400,
                "outside_library",
            ),
            (
                "list_folders",
                json!({ "path": "relative" }),
                400,
                "invalid_path",
            ),
            ("list_folders", json!({ "path": up }), 400, "invalid_path"),
            (
                "list_folders",
                json!({ "path": t.lib.join("gone") }),
                404,
                "not_found",
            ),
            (
                "list_folders",
                json!({ "path": t.lib.join("a.jpg") }),
                400,
                "not_a_directory",
            ),
            (
                "open_folder",
                json!({ "path": above, "recursive": true }),
                400,
                "outside_library",
            ),
            ("read_metadata", unknown.clone(), 404, "unknown_scan"),
            ("photo_info", unknown, 404, "unknown_scan"),
            // wrong in itself
            ("open_folder", json!({}), 400, "bad_request"),
            (
                "save_settings",
                json!({ "settings": 7 }),
                400,
                "bad_request",
            ),
            ("clear_cache", json!({ "what": "/etc" }), 400, "bad_request"),
        ] {
            let (got, e) = t.call(command, args.clone()).await;
            assert_eq!(
                (got.as_u16(), e["code"].as_str()),
                (status, Some(code)),
                "{command} {args}"
            );
        }
        // what needs a desktop does not exist here
        for desktop in [
            "pick_start_folder",
            "pick_export_folder",
            "use_recent_folder",
            "cancel_stream",
            "reveal_photo",
            "open_photo_external",
            "toggle_fullscreen",
            "is_fullscreen",
            "set_app_menu",
            "set_window_theme",
            "quit_app",
            // a server writes nothing but its own files (A43)
            "export_settings",
            "save_keymap_overrides",
            "nonsense",
        ] {
            let (status, e) = t.call(desktop, json!({ "id": "x" })).await;
            assert_eq!(
                (status, e["code"].as_str()),
                (StatusCode::NOT_FOUND, Some("unknown_command")),
                "{desktop}"
            );
        }
        // commands are POST
        let (status, _) = t.fetch(get("/api/load_library")).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "no command without our header"
        );
    }

    /// Links that lead out of the photo folder: neither listed nor entered.
    #[cfg(unix)]
    #[tokio::test]
    async fn links_lead_nowhere() {
        use std::os::unix::fs::symlink;
        let t = server();
        let outside = t.lib.parent().unwrap().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.jpg"), b"s").unwrap();
        symlink(&outside, t.lib.join("dir")).unwrap();
        symlink(outside.join("secret.jpg"), t.lib.join("leak.jpg")).unwrap();
        let args = json!({ "path": t.lib, "recursive": true });
        let scan = frames(t.send(post("open_folder", args)).await).await;
        assert_eq!(kinds(&scan), ["started", "counts", "done"]);
        let (_, tree) = t.call("list_folders", json!({ "path": t.lib })).await;
        assert_eq!(tree["folders"], json!([]));
        let (_, e) = t
            .call("list_folders", json!({ "path": t.lib.join("dir") }))
            .await;
        assert_eq!(e["code"], "outside_library");
        let scan_id = pc_lib::scan::scan_id(&t.lib, true);
        let leak = pc_lib::scan::photo_id(&t.lib.join("leak.jpg"));
        for url in [
            format!("/thumb/{scan_id}.{leak}.256"),
            format!("/download/{scan_id}.{leak}"),
        ] {
            assert_eq!(t.fetch(get(&url)).await.0, StatusCode::NOT_FOUND);
        }
    }

    /// A body that is announced but never arrives does not hold its place.
    #[tokio::test]
    async fn a_body_that_never_arrives_is_given_up() {
        use std::pin::Pin;
        use std::task::{Context, Poll};
        /// One byte, then silence.
        struct Stalled(bool);
        impl futures_core::Stream for Stalled {
            type Item = Result<Bytes, std::io::Error>;
            fn poll_next(
                mut self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Option<Self::Item>> {
                if std::mem::replace(&mut self.0, true) {
                    Poll::Pending
                } else {
                    Poll::Ready(Some(Ok(Bytes::from_static(b"{"))))
                }
            }
        }
        let t = server();
        let mut request = post("load_library", json!({}));
        *request.body_mut() = Body::from_stream(Stalled(false));
        let started = std::time::Instant::now();
        let (status, body) = t.fetch(request).await;
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
        assert!(started.elapsed() < Duration::from_secs(10));
        let e: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(e["code"], "timeout");
    }

    /// What a panic says stays in the server.
    #[tokio::test]
    async fn a_panic_in_a_command_tells_the_client_nothing() {
        let e = blocking::<(), _>(|| panic!("secret /config/path"))
            .await
            .unwrap_err();
        assert_eq!(e.code, FsErrorCode::Io);
        assert!(
            !e.message.contains("secret") && !e.message.contains("panic"),
            "{}",
            e.message
        );
    }

    #[tokio::test]
    async fn a_body_that_is_too_big_is_refused() {
        let t = server();
        let path = "x".repeat(MAX_BODY + 1);
        let (status, _) = t.fetch(post("list_folders", json!({ "path": path }))).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn settings_and_caches_of_the_server() {
        let t = server();
        let (status, loaded) = t.call("load_settings", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            loaded,
            json!({ "settings": {}, "warnings": [], "persist": true })
        );
        let settings = json!({ "cache.thumbsGiB": 5, "cache.previewsGiB": 999 });
        let (status, warnings) = t
            .call("save_settings", json!({ "settings": settings }))
            .await;
        assert_eq!(status, StatusCode::OK, "{warnings}");
        assert_eq!(
            warnings,
            json!([{ "code": "invalid_value", "key": "cache.previewsGiB", "file": null }])
        );
        let (_, loaded) = t.call("load_settings", json!({})).await;
        assert_eq!(loaded["settings"], json!({ "cache.thumbsGiB": 5 }));
        let (status, usage) = t.call("cache_usage", json!({})).await;
        assert_eq!((status, &usage["thumbFiles"]), (StatusCode::OK, &json!(0)));
        for what in ["thumbs", "previews", "all"] {
            let (status, usage) = t.call("clear_cache", json!({ "what": what })).await;
            assert_eq!(
                (status, &usage["previewBytes"]),
                (StatusCode::OK, &json!(0))
            );
        }
        let (_, keymap) = t.call("load_keymap_overrides", json!({})).await;
        assert_eq!(keymap, json!({ "bindings": {}, "warning": null }));
    }

    #[tokio::test]
    async fn event_streams_are_limited() {
        let t = server();
        let held: Vec<_> = (0..events::MAX_STREAMS)
            .map(|_| t.server.stream_permit().unwrap())
            .collect();
        let args = json!({ "path": t.lib, "recursive": false });
        let (status, e) = t.call("open_folder", args.clone()).await;
        assert_eq!(
            (status, e["code"].as_str()),
            (StatusCode::SERVICE_UNAVAILABLE, Some("busy"))
        );
        drop(held);
        assert_eq!(t.fetch(post("open_folder", args)).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn health_needs_nothing() {
        let t = server_with(|c| c.password = Some("s3cret".into()));
        let (status, body) = t.fetch(get("/api/health")).await;
        assert_eq!(status, StatusCode::OK);
        let health: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(health["status"], "ok");
        assert_eq!(health["version"], VERSION);
        assert_eq!(health["instance"].as_str().unwrap().len(), 16);
        // everything else asks for the password
        let response = t.send(post("load_library", json!({}))).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(
            response.headers()["www-authenticate"]
                .to_str()
                .unwrap()
                .starts_with("Basic ")
        );
        let (status, _) = t.fetch(get("/")).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let login = |password: &str| {
            use base64::Engine;
            let token =
                base64::engine::general_purpose::STANDARD.encode(format!("marc:{password}"));
            let mut req = post("load_library", json!({}));
            req.headers_mut()
                .insert("authorization", format!("Basic {token}").parse().unwrap());
            req
        };
        let (status, _) = t.fetch(login("wrong")).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = t.fetch(login("s3cret")).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn foreign_hosts_and_pages_are_refused() {
        let t = server();
        let with = |name: &'static str, value: &'static str| {
            let mut req = post("load_library", json!({}));
            req.headers_mut().insert(name, value.parse().unwrap());
            req
        };
        // DNS rebinding: the attacker's name points at the NAS
        let (status, body) = t.fetch(with("host", "evil.example.com:8080")).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(
            String::from_utf8(body)
                .unwrap()
                .contains("PC_ALLOWED_HOSTS=evil.example.com")
        );
        let (status, _) = t
            .fetch(
                Request::get("/")
                    .header("host", "evil.example.com")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "not even the page");
        let (status, _) = t
            .fetch(Request::get("/").body(Body::empty()).unwrap())
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "no host at all");
        // another page sends a command or embeds an image
        for (name, value) in [
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
            ("origin", "http://evil.example.com"),
        ] {
            let (status, _) = t.fetch(with(name, value)).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{name}: {value}");
        }
        let mut plain = post("load_library", json!({}));
        plain.headers_mut().remove(crate::guard::REQUEST_HEADER);
        assert_eq!(t.fetch(plain).await.0, StatusCode::FORBIDDEN);
        let image = Request::get("/thumb/0123456789abcdef.0123456789abcdef.256")
            .header("host", "tower:8080")
            .header("sec-fetch-site", "cross-site")
            .body(Body::empty())
            .unwrap();
        assert_eq!(t.fetch(image).await.0, StatusCode::FORBIDDEN);
        // an allowed name works
        let allowed = server_with(|c| {
            c.allowed_hosts =
                crate::config::AllowedHosts::Private(vec!["photos.example.com".into()]);
        });
        let mut req = post("load_library", json!({}));
        req.headers_mut()
            .insert("host", "photos.example.com".parse().unwrap());
        req.headers_mut()
            .insert("origin", "https://photos.example.com".parse().unwrap());
        assert_eq!(allowed.fetch(req).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn set_tags_respects_pc_writable() {
        // Default: read-only -> 403 read_only
        let ro = server();
        std::fs::write(ro.lib.join("a.jpg"), jpeg(20, 20, 1)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();
        let (status, err) = ro
            .call(
                "set_tags",
                json!({ "scanId": scan_id, "photoIds": [photo_id], "patch": { "rating": 5 } }),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(err["code"], "read_only");
        assert!(!ro.lib.join(".photo-commander.json").exists());

        // PC_WRITABLE=true -> 200 and writes `.photo-commander.json`, original unchanged
        let rw = server_with(|c| c.writable = true);
        let original = jpeg(20, 20, 2);
        std::fs::write(rw.lib.join("a.jpg"), &original).unwrap();
        let (_, lib_state) = rw.call("load_library", Value::Null).await;
        assert_eq!(lib_state["capabilities"]["writable"], true);
        let scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();
        let (status, states) = rw
            .call(
                "set_tags",
                json!({
                    "scanId": scan_id,
                    "photoIds": [photo_id],
                    "patch": { "rating": 4, "color": "blue", "rejected": false }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{states}");
        assert_eq!(states[0]["tags"]["rating"], 4);
        assert_eq!(states[0]["tags"]["color"], "blue");
        assert!(rw.lib.join(".photo-commander.json").is_file());
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);
    }

    #[tokio::test]
    async fn variants_respect_pc_writable_and_protect_originals() {
        let ro = server();
        std::fs::write(ro.lib.join("a.jpg"), jpeg(20, 20, 1)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();
        let (status, err) = ro
            .call(
                "create_variant",
                json!({ "scanId": scan_id, "sourcePhotoId": photo_id }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        let rw = server_with(|c| c.writable = true);
        let original = jpeg(20, 20, 3);
        std::fs::write(rw.lib.join("a.jpg"), &original).unwrap();
        let scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();
        let (status, created) = rw
            .call(
                "create_variant",
                json!({ "scanId": scan_id, "sourcePhotoId": photo_id, "label": "Warm" }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let vid = created["entry"]["id"].as_str().unwrap().to_owned();
        assert_eq!(created["entry"]["variant"], "01");
        assert_eq!(created["entry"]["sourceId"], photo_id);

        let (status, renamed) = rw
            .call(
                "rename_variant",
                json!({ "scanId": scan_id, "photoId": vid, "label": "Cool" }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(renamed["variantLabel"], "Cool");

        // Deleting base photo fails with 404 unknown_variant
        let (status, err) = rw
            .call(
                "delete_variant",
                json!({ "scanId": scan_id, "photoId": photo_id }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("unknown_variant"))
        );

        let (status, _) = rw
            .call(
                "delete_variant",
                json!({ "scanId": scan_id, "photoId": vid }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(!rw.lib.join("a.jpg.01.json").exists());
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);
    }

    #[tokio::test]
    async fn sidecar_endpoints_respect_pc_writable_and_validate_ops() {
        let ro = server();
        std::fs::write(ro.lib.join("a.jpg"), jpeg(20, 20, 4)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        // get_sidecar works in read-only mode
        let (status, sc) = ro
            .call(
                "get_sidecar",
                json!({ "scanId": scan_id, "photoId": photo_id }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(sc["ops"], json!([]));

        // save_sidecar refused in read-only mode
        let (status, err) = ro
            .call(
                "save_sidecar",
                json!({
                    "scanId": scan_id,
                    "photoId": photo_id,
                    "ops": [{ "id": "1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        // PC_WRITABLE=true validates and writes sidecar, cleans up empty base sidecar
        let rw = server_with(|c| c.writable = true);
        let original = jpeg(20, 20, 5);
        std::fs::write(rw.lib.join("a.jpg"), &original).unwrap();
        let scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        // Invalid op value -> 422 invalid_sidecar
        let (status, err) = rw
            .call(
                "save_sidecar",
                json!({
                    "scanId": scan_id,
                    "photoId": photo_id,
                    "ops": [{ "id": "1", "op": "exposure", "enabled": true, "params": { "ev": 99.0 } }]
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, Some("invalid_sidecar"))
        );

        let (status, saved) = rw
            .call(
                "save_sidecar",
                json!({
                    "scanId": scan_id,
                    "photoId": photo_id,
                    "ops": [{ "id": "1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert!(saved["editHash"].is_string());
        assert!(rw.lib.join("a.jpg.json").is_file());

        // Clearing ops deletes empty base sidecar (A61)
        let (status, cleared) = rw
            .call(
                "save_sidecar",
                json!({ "scanId": scan_id, "photoId": photo_id, "ops": [] }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cleared["editHash"], Value::Null);
        assert!(!rw.lib.join("a.jpg.json").exists());
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);
    }

    #[tokio::test]
    async fn presets_and_batch_apply_ops_respect_pc_writable() {
        let ro = server();
        std::fs::write(ro.lib.join("a.jpg"), jpeg(24, 16, 1)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        // list_presets works in read-only; save/delete/batch_apply_ops return 403 read_only
        let (status, list) = ro.call("list_presets", json!({})).await;
        assert_eq!((status, list), (StatusCode::OK, json!([])));

        let op = json!({ "op": "exposure", "enabled": true, "params": { "ev": 0.5 } });
        let (status, err) = ro
            .call("save_preset", json!({ "name": "Bright", "ops": [op] }))
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );
        let (status, err) = ro
            .call(
                "batch_apply_ops",
                json!({
                    "scanId": scan_id,
                    "photoIds": [photo_id],
                    "ops": [op],
                    "mode": "replaceTypes"
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        // PC_WRITABLE=true allows presets CRUD and batch_apply_ops
        let rw = server_with(|c| c.writable = true);
        let original = jpeg(24, 16, 2);
        std::fs::write(rw.lib.join("a.jpg"), &original).unwrap();
        let scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        let (status, saved) = rw
            .call("save_preset", json!({ "name": "Bright", "ops": [op] }))
            .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["slug"], "bright");
        let (status, list) = rw.call("list_presets", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list.as_array().unwrap().len(), 1);

        let (status, states) = rw
            .call(
                "batch_apply_ops",
                json!({
                    "scanId": scan_id,
                    "photoIds": [photo_id],
                    "ops": [op],
                    "mode": "replaceTypes"
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{states}");
        assert_eq!(states[0]["opCount"], 1);
        assert!(states[0]["editHash"].is_string());

        let (status, _) = rw.call("delete_preset", json!({ "slug": "bright" })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(rw.call("list_presets", json!({})).await.1, json!([]));
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);
    }

    #[tokio::test]
    async fn export_download_works_read_only_and_subfolder_requires_pc_writable() {
        // Read-only server (`PC_WRITABLE=false`):
        // - Subfolder export returns 403 read_only
        // - Download export (1 file + 2 files ZIP) succeeds and serves GET /export/<token>
        // - Unknown / already-consumed token returns 404
        // - Concurrent export downloads limited to MAX_EXPORT_DOWNLOADS (4) -> 503
        let ro = server();
        std::fs::write(ro.lib.join("a.jpg"), jpeg(40, 30, 1)).unwrap();
        std::fs::write(ro.lib.join("b.jpg"), jpeg(40, 30, 2)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photos = scan[2].1["photos"].as_array().unwrap();
        let id_a = photos[0]["id"].as_str().unwrap().to_owned();
        let id_b = photos[1]["id"].as_str().unwrap().to_owned();

        // Subfolder refused in read-only mode
        let (status, err) = ro
            .call(
                "export_photos",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [id_a],
                        "format": "jpeg",
                        "quality": 90,
                        "maxSide": null,
                        "colorSpace": "srgb",
                        "keepExif": false,
                        "destination": { "kind": "subfolder", "name": "jpg-out" },
                        "conflict": "unique"
                    }
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );
        assert!(!ro.lib.join("jpg-out").exists());

        // Single-file browser download works in read-only mode!
        let evs = frames(
            ro.send(post(
                "export_photos",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [id_a],
                        "format": "jpeg",
                        "quality": 90,
                        "maxSide": 20,
                        "colorSpace": "srgb",
                        "keepExif": false,
                        "destination": { "kind": "download" },
                        "conflict": "unique"
                    }
                }),
            ))
            .await,
        )
        .await;
        assert_eq!(evs[0], ("result".into(), json!({ "total": 1 })));
        assert_eq!(evs.last().unwrap().0, "end");
        let done = evs
            .iter()
            .find(|(e, d)| e == "message" && d["kind"] == "done")
            .unwrap();
        let token = done.1["downloadToken"].as_str().unwrap().to_owned();
        assert_eq!(token.len(), 32);

        let resp = ro.send(get(&format!("/export/{token}"))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["content-type"], "image/jpeg");
        assert_eq!(resp.headers()["cache-control"], "no-store");
        assert!(
            resp.headers()["content-disposition"]
                .to_str()
                .unwrap()
                .starts_with("attachment; filename=")
        );
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let decoded = image::load_from_memory(&body).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (20, 15));

        // Token is one-time: second fetch returns 404; unknown token returns 404
        assert_eq!(
            ro.fetch(get(&format!("/export/{token}"))).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            ro.fetch(get(&format!("/export/{}", "0".repeat(32))))
                .await
                .0,
            StatusCode::NOT_FOUND
        );

        // Multi-file browser download yields a Store-ZIP archive!
        let evs_zip = frames(
            ro.send(post(
                "export_photos",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [id_a, id_b],
                        "format": "png",
                        "quality": 90,
                        "bitDepth": 8,
                        "maxSide": null,
                        "colorSpace": "srgb",
                        "keepExif": false,
                        "destination": { "kind": "download" },
                        "conflict": "unique"
                    }
                }),
            ))
            .await,
        )
        .await;
        let done_zip = evs_zip
            .iter()
            .find(|(e, d)| e == "message" && d["kind"] == "done")
            .unwrap();
        let zip_tok = done_zip.1["downloadToken"].as_str().unwrap().to_owned();
        let resp_zip = ro.send(get(&format!("/export/{zip_tok}"))).await;
        assert_eq!(resp_zip.status(), StatusCode::OK);
        assert_eq!(resp_zip.headers()["content-type"], "application/zip");
        let zip_bytes = resp_zip.into_body().collect().await.unwrap().to_bytes();
        assert!(zip_bytes.starts_with(b"PK\x03\x04"));

        // Concurrent export download limit (MAX_EXPORT_DOWNLOADS = 4) -> 503
        let held: Vec<_> = (0..crate::server::MAX_EXPORT_DOWNLOADS)
            .map(|_| ro.server.export_download_permit().unwrap())
            .collect();
        assert_eq!(
            ro.fetch(get(&format!("/export/{}", "a".repeat(32))))
                .await
                .0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        drop(held);

        // Writable server (`PC_WRITABLE=true`): subfolder export succeeds, original untouched,
        // and overwriting source original fails with `would_overwrite_original`!
        let rw = server_with(|c| c.writable = true);
        let original = jpeg(40, 30, 3);
        std::fs::write(rw.lib.join("a.jpg"), &original).unwrap();
        let scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        let evs_sub = frames(
            rw.send(post(
                "export_photos",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [photo_id],
                        "format": "jpeg",
                        "quality": 90,
                        "maxSide": null,
                        "colorSpace": "srgb",
                        "keepExif": false,
                        "destination": { "kind": "subfolder", "name": "jpg-out" },
                        "conflict": "unique"
                    }
                }),
            ))
            .await,
        )
        .await;
        let done_sub = evs_sub
            .iter()
            .find(|(e, d)| e == "message" && d["kind"] == "done")
            .unwrap();
        assert_eq!(done_sub.1["written"], 1);
        assert!(rw.lib.join("jpg-out/a.jpg").is_file());
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);

        // Trying to overwrite original in-place via `folder` destination -> would_overwrite_original
        let evs_overwrite = frames(
            rw.send(post(
                "export_photos",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [photo_id],
                        "format": "jpeg",
                        "quality": 90,
                        "maxSide": null,
                        "colorSpace": "srgb",
                        "keepExif": false,
                        "destination": { "kind": "folder", "path": rw.lib },
                        "conflict": "overwrite"
                    }
                }),
            ))
            .await,
        )
        .await;
        let failed = evs_overwrite
            .iter()
            .find(|(e, d)| e == "message" && d["kind"] == "fileFailed")
            .unwrap();
        assert_eq!(failed.1["error"]["code"], "would_overwrite_original");
        assert_eq!(std::fs::read(rw.lib.join("a.jpg")).unwrap(), original);
        assert_eq!(
            status_of(FsErrorCode::WouldOverwriteOriginal),
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn mcp_endpoint_defaults_off_and_respects_guard_and_writable() {
        let mcp_req = |body: serde_json::Value| {
            Request::post("/mcp")
                .header("host", "tower:8080")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };

        // Default PC_MCP_ENABLED=false -> 404
        let off = server();
        assert_eq!(
            off.fetch(mcp_req(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })
            ))
            .await
            .0,
            StatusCode::NOT_FOUND
        );

        // Enabled with password & read-only: requires Basic auth, hides write tools, refuses cross-origin
        let guarded = server_with(|c| {
            c.mcp_enabled = true;
            c.password = Some("s3cret".into());
            c.writable = false;
        });
        assert_eq!(
            guarded
                .fetch(mcp_req(
                    json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })
                ))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );

        let basic = format!(
            "Basic {}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "u:s3cret")
        );
        let evil_origin = Request::post("/mcp")
            .header("host", "tower:8080")
            .header("authorization", &basic)
            .header("content-type", "application/json")
            .header("origin", "http://evil.example")
            .body(Body::from(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string(),
            ))
            .unwrap();
        assert_eq!(guarded.fetch(evil_origin).await.0, StatusCode::FORBIDDEN);

        let list_req = Request::post("/mcp")
            .header("host", "tower:8080")
            .header("authorization", &basic)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }).to_string(),
            ))
            .unwrap();
        let (status, body) = guarded.fetch(list_req).await;
        assert_eq!(status, StatusCode::OK);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["result"]["tools"].as_array().unwrap().len(), 8);

        // Writable + MCP enabled exposes all 14 tools
        let rw = server_with(|c| {
            c.mcp_enabled = true;
            c.writable = true;
        });
        let (status, body) = rw
            .fetch(mcp_req(
                json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
            ))
            .await;
        assert_eq!(status, StatusCode::OK);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["result"]["tools"].as_array().unwrap().len(), 14);
    }

    #[tokio::test]
    async fn detect_portrait_masks_works_read_only_and_reports_501_without_seeds() {
        let ro = server();
        std::fs::write(ro.lib.join("portrait.jpg"), jpeg(64, 48, 5)).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        // Read-only seed detection succeeds even when PC_WRITABLE=false (A69).
        let (status, resp) = ro
            .call(
                "detect_portrait_masks",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoId": photo_id,
                        "target": "teeth",
                        "seeds": [{ "x": 0.5, "y": 0.5 }]
                    }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{resp}");
        assert_eq!(resp["method"], "seed");
        assert_eq!(resp["regions"].as_array().unwrap().len(), 1);
        assert_eq!(resp["suggestedOp"]["op"], "masked");

        // Auto-face without seeds runs Stage A when `face-detect` is active, else returns 501.
        let (status, body) = ro
            .call(
                "detect_portrait_masks",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoId": photo_id,
                        "target": "teeth"
                    }
                }),
            )
            .await;
        #[cfg(feature = "face-detect")]
        {
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["method"], "autoFace");
            assert!(body["regions"].is_array());
        }
        #[cfg(not(feature = "face-detect"))]
        assert_eq!(
            (status, body["code"].as_str()),
            (StatusCode::NOT_IMPLEMENTED, Some("detection_unavailable"))
        );

        // Smart Portrait Profile batch endpoint respects PC_WRITABLE (A47, A78).
        let (status, ro_err) = ro
            .call(
                "apply_portrait_profile",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [photo_id],
                        "target": "quickPortrait",
                        "style": "natural",
                        "intensity": 60
                    }
                }),
            )
            .await;
        assert_eq!(
            (status, ro_err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        let rw = server_with(|c| c.writable = true);
        let original = jpeg(64, 48, 5);
        std::fs::write(rw.lib.join("portrait.jpg"), &original).unwrap();
        let rw_scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let rw_scan_id = rw_scan[0].1["scanId"].as_str().unwrap().to_owned();
        let rw_photo_id = rw_scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();
        let (status, rw_body) = rw
            .call(
                "apply_portrait_profile",
                json!({
                    "request": {
                        "scanId": rw_scan_id,
                        "photoIds": [rw_photo_id],
                        "target": "beautySuite",
                        "style": "studio",
                        "intensity": 65
                    }
                }),
            )
            .await;
        #[cfg(feature = "face-detect")]
        {
            assert_eq!(status, StatusCode::OK, "{rw_body}");
            assert_eq!(
                rw_body["applied"].as_u64().unwrap() + rw_body["skipped"].as_u64().unwrap(),
                1
            );
        }
        #[cfg(not(feature = "face-detect"))]
        assert_eq!(
            (status, rw_body["code"].as_str()),
            (StatusCode::NOT_IMPLEMENTED, Some("detection_unavailable"))
        );
        // Original stays byte-for-byte untouched (A46).
        assert_eq!(
            std::fs::read(rw.lib.join("portrait.jpg")).unwrap(),
            original
        );
    }

    #[tokio::test]
    async fn analyze_portrait_quality_works_read_only_and_validates_limits() {
        let ro = server();
        let original = jpeg(64, 48, 7);
        std::fs::write(ro.lib.join("portrait.jpg"), &original).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photo_id = scan[2].1["photos"][0]["id"].as_str().unwrap().to_owned();

        // Empty list and > 200 entries return 400 invalid_argument.
        let (status, err) = ro
            .call(
                "analyze_portrait_quality",
                json!({ "request": { "scanId": scan_id, "photoIds": [] } }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_argument"))
        );
        let too_many: Vec<&str> = vec![photo_id.as_str(); 201];
        let (status, err) = ro
            .call(
                "analyze_portrait_quality",
                json!({ "request": { "scanId": scan_id, "photoIds": too_many } }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_argument"))
        );

        let (status, body) = ro
            .call(
                "analyze_portrait_quality",
                json!({ "request": { "scanId": scan_id, "photoIds": [photo_id] } }),
            )
            .await;
        #[cfg(feature = "face-detect")]
        {
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"].as_array().unwrap().len(), 1);
            assert_eq!(body["items"][0]["photoId"], photo_id);
        }
        #[cfg(not(feature = "face-detect"))]
        assert_eq!(
            (status, body["code"].as_str()),
            (StatusCode::NOT_IMPLEMENTED, Some("detection_unavailable"))
        );
        assert_eq!(
            std::fs::read(ro.lib.join("portrait.jpg")).unwrap(),
            original
        );
    }

    #[tokio::test]
    async fn headshot_framing_and_series_match_respect_writable_and_protect_originals() {
        let ro = server();
        let orig_ref = jpeg(64, 48, 200);
        let orig_dark = jpeg(64, 48, 70);
        std::fs::write(ro.lib.join("ref.jpg"), &orig_ref).unwrap();
        std::fs::write(ro.lib.join("dark.jpg"), &orig_dark).unwrap();
        let scan = frames(
            ro.send(post(
                "open_folder",
                json!({ "path": ro.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let scan_id = scan[0].1["scanId"].as_str().unwrap().to_owned();
        let photos = scan[2].1["photos"].as_array().unwrap();
        let ref_id = photos.iter().find(|p| p["name"] == "ref.jpg").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let dark_id = photos.iter().find(|p| p["name"] == "dark.jpg").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();

        // Read-only: apply_headshot_framing without dryRun -> 403 read_only
        let (status, err) = ro
            .call(
                "apply_headshot_framing",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [ref_id],
                        "preset": "square1x1",
                        "dryRun": false
                    }
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        // Read-only: apply_headshot_framing WITH dryRun=true is allowed (A69)
        let (status, dry_body) = ro
            .call(
                "apply_headshot_framing",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "photoIds": [ref_id],
                        "preset": "portrait4x5",
                        "dryRun": true
                    }
                }),
            )
            .await;
        #[cfg(feature = "face-detect")]
        assert_eq!(status, StatusCode::OK, "{dry_body}");
        #[cfg(not(feature = "face-detect"))]
        assert_eq!(
            (status, dry_body["code"].as_str()),
            (StatusCode::NOT_IMPLEMENTED, Some("detection_unavailable"))
        );

        // Read-only: match_series_look -> 403 read_only
        let (status, err) = ro
            .call(
                "match_series_look",
                json!({
                    "request": {
                        "scanId": scan_id,
                        "referencePhotoId": ref_id,
                        "targetPhotoIds": [dark_id]
                    }
                }),
            )
            .await;
        assert_eq!(
            (status, err["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("read_only"))
        );

        // Writable: match_series_look lifts dark target via sidecar while keeping originals untouched (A46, A84)
        let rw = server_with(|c| c.writable = true);
        std::fs::write(rw.lib.join("ref.jpg"), &orig_ref).unwrap();
        std::fs::write(rw.lib.join("dark.jpg"), &orig_dark).unwrap();
        let rw_scan = frames(
            rw.send(post(
                "open_folder",
                json!({ "path": rw.lib, "recursive": false }),
            ))
            .await,
        )
        .await;
        let rw_scan_id = rw_scan[0].1["scanId"].as_str().unwrap().to_owned();
        let rw_photos = rw_scan[2].1["photos"].as_array().unwrap();
        let rw_ref_id = rw_photos.iter().find(|p| p["name"] == "ref.jpg").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let rw_dark_id = rw_photos.iter().find(|p| p["name"] == "dark.jpg").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let (status, res) = rw
            .call(
                "match_series_look",
                json!({
                    "request": {
                        "scanId": rw_scan_id,
                        "referencePhotoId": rw_ref_id,
                        "targetPhotoIds": [rw_ref_id, rw_dark_id],
                        "strength": 100
                    }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["applied"], 1);
        assert_eq!(res["skipped"], 1);

        let (sc_status, dark_sc) = rw
            .call(
                "get_sidecar",
                json!({ "scanId": rw_scan_id, "photoId": rw_dark_id }),
            )
            .await;
        assert_eq!(sc_status, StatusCode::OK);
        let exp_op = dark_sc["ops"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["op"] == "exposure")
            .expect("dark photo should receive exposure boost");
        assert!(
            exp_op["params"]["ev"].as_f64().unwrap() > 0.5,
            "got {exp_op}"
        );
        assert_eq!(std::fs::read(rw.lib.join("ref.jpg")).unwrap(), orig_ref);
        assert_eq!(std::fs::read(rw.lib.join("dark.jpg")).unwrap(), orig_dark);
    }
}
