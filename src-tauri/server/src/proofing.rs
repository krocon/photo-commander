//! Hardened Unraid client proofing endpoints (`A88`, Design 011 §2 & §5).
//!
//! Strictly isolated from the photographer's main `/api/*`, `/photo/*` and `/download/*` routes:
//! - Disabled (`404`) unless `PC_PROOFING=true` + `PC_PROOFING_PASSWORD` is configured.
//! - Authenticated exclusively via `PC_PROOFING_PASSWORD` in `guard.rs`.
//! - Never reveals filesystem paths, EXIF/GPS metadata or original photo files.
//! - Thumbnails (`512 px`) and previews (`<= 1600 px`) are EXIF-stripped sRGB JPEGs with active
//!   non-destructive edits and optional `PC_PROOFING_WATERMARK` burned in server-side.
//! - Client favorites, ratings and comments (`<= 500` chars) are written atomically ONLY under
//!   `<config>/proofing/<galleryId>.json` via `AppCore::set_proofing_pick` — never to `/photos`.

use crate::server::Server;
use crate::web;
use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use pc_lib::error::FsErrorCode;
use pc_lib::folders::{self, LinkGuard};
use pc_lib::model::ProofingPick;
use pc_lib::{paths, presets, proofing_store, scan};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Strict body cap for `POST /api/proofing/pick` (8 KiB).
const MAX_PICK_BODY: usize = 8 * 1024;
const PICK_TIMEOUT: Duration = Duration::from_secs(10);
const PROOFING_THUMB_SIDE: u32 = 512;
const PROOFING_PREVIEW_SIDE: u32 = 1600;
const MAX_GALLERY_PHOTOS: usize = 2000;

#[derive(Debug, Clone)]
struct IndexedPhoto {
    id: String,
    name: String,
    path: PathBuf,
}

#[derive(Debug, Clone)]
struct IndexedGallery {
    id: String,
    name: String,
    photos: Vec<IndexedPhoto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GallerySummaryDto {
    id: String,
    name: String,
    photo_count: usize,
    favorite_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProofingPhotoDto {
    id: String,
    name: String,
    thumb_url: String,
    preview_url: String,
    pick: ProofingPick,
}

fn query_gallery(req: &Request) -> Option<String> {
    let q = req.uri().query()?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "gallery"
        {
            return percent_encoding::percent_decode_str(v)
                .decode_utf8()
                .ok()
                .map(|s| s.into_owned());
        }
    }
    None
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PickInput {
    gallery_id: String,
    photo_id: String,
    #[serde(default)]
    favorite: bool,
    #[serde(default)]
    rating: u8,
    #[serde(default)]
    comment: String,
}

/// Deterministic safe gallery ID (`^[a-z0-9_-]{1,64}$`), never leaking paths.
fn gallery_slug(dir: &FsPath, used: &mut HashSet<String>) -> String {
    let base_name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("gallery");
    let mut slug = presets::slugify(base_name);
    if !proofing_store::is_valid_gallery_id(&slug) {
        slug = format!("gallery-{}", &paths::short_hash(base_name.as_bytes())[..8]);
    }
    if used.insert(slug.clone()) {
        return slug;
    }
    let suffix = &paths::short_hash(dir.to_string_lossy().as_bytes())[..6];
    let prefix_max = proofing_store::MAX_GALLERY_ID_LEN.saturating_sub(suffix.len() + 1);
    let trimmed: String = slug.chars().take(prefix_max).collect();
    let unique = format!("{trimmed}-{suffix}");
    used.insert(unique.clone());
    unique
}

fn list_direct_photos(dir: &FsPath, guard: &LinkGuard) -> Vec<IndexedPhoto> {
    if !guard.allows(dir) {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if out.len() >= MAX_GALLERY_PHOTOS {
            break;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if name.starts_with('.') || scan::format_of(name).is_none() {
            continue;
        }
        let path = entry.path();
        if !guard.allows(&path) {
            continue;
        }
        out.push(IndexedPhoto {
            id: scan::photo_id(&path),
            name: name.to_owned(),
            path,
        });
    }
    out.sort_by(|a, b| folders::natural_cmp(&a.name, &b.name).then_with(|| a.id.cmp(&b.id)));
    out
}

fn scan_galleries(roots: &[PathBuf]) -> (Vec<IndexedGallery>, LinkGuard) {
    let guard = LinkGuard::new(roots.to_vec());
    let mut galleries = Vec::new();
    let mut used = HashSet::new();

    for root in roots {
        if !guard.allows(root) {
            continue;
        }
        let direct = list_direct_photos(root, &guard);
        if !direct.is_empty() {
            let name = root
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Gallery")
                .to_owned();
            galleries.push(IndexedGallery {
                id: gallery_slug(root, &mut used),
                name,
                photos: direct,
            });
        }
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        let mut subdirs: Vec<PathBuf> = entries
            .flatten()
            .filter(|e| {
                let is_real_dir = e
                    .file_type()
                    .is_ok_and(|ft| ft.is_dir() && !ft.is_symlink());
                let visible = e.file_name().to_str().is_some_and(|n| !n.starts_with('.'));
                is_real_dir && visible
            })
            .map(|e| e.path())
            .collect();
        subdirs.sort_by(|a, b| {
            let na = a.file_name().and_then(|n| n.to_str()).unwrap_or("");
            let nb = b.file_name().and_then(|n| n.to_str()).unwrap_or("");
            folders::natural_cmp(na, nb)
        });
        for sub in subdirs {
            if !guard.allows(&sub) {
                continue;
            }
            let photos = list_direct_photos(&sub, &guard);
            if photos.is_empty() {
                continue;
            }
            let name = sub
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Gallery")
                .to_owned();
            galleries.push(IndexedGallery {
                id: gallery_slug(&sub, &mut used),
                name,
                photos,
            });
        }
    }

    (galleries, guard)
}

/// `GET /proofing`: serves the Angular SPA `index.html` scoped to `/proofing/assets/` so assets
/// load within the isolated proofing auth scope without touching `/`.
pub async fn page(State(server): State<Arc<Server>>) -> Response {
    let index_path = server.config.web_dir.join("index.html");
    let html = tokio::task::spawn_blocking(move || std::fs::read_to_string(&index_path)).await;
    let Ok(Ok(raw)) = html else {
        return (StatusCode::NOT_FOUND, "Not found.\n").into_response();
    };
    let rewritten = raw
        .replace("<base href=\"/\" />", "<base href=\"/proofing/assets/\" />")
        .replace("<base href=\"/\">", "<base href=\"/proofing/assets/\">");
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONTENT_LENGTH, rewritten.len())
        .body(Body::from(rewritten))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `GET /proofing/assets/{*path}`: serves compiled frontend JS/CSS/font assets strictly from
/// `web_dir` under the proofing auth boundary.
pub async fn asset(
    State(server): State<Arc<Server>>,
    Path(rel): Path<String>,
    headers: HeaderMap,
) -> Response {
    if rel.is_empty() || rel.eq_ignore_ascii_case("index.html") {
        return (StatusCode::NOT_FOUND, "Not found.\n").into_response();
    }
    let Some(file) = web::resolve(&server.config.web_dir, &format!("/{rel}")) else {
        return (StatusCode::NOT_FOUND, "Not found.\n").into_response();
    };
    let gzip = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .any(|e| e.split(';').next().is_some_and(|n| n.trim() == "gzip"))
        });
    let read = tokio::task::spawn_blocking(move || {
        if !file.is_file() {
            return None;
        }
        let name = file.to_string_lossy().into_owned();
        if gzip {
            let mut packed = file.clone().into_os_string();
            packed.push(".gz");
            if let Ok(bytes) = std::fs::read(&packed) {
                return Some((name, bytes, true));
            }
        }
        std::fs::read(&file).ok().map(|bytes| (name, bytes, false))
    })
    .await;
    let Ok(Some((name, bytes, packed))) = read else {
        return (StatusCode::NOT_FOUND, "Not found.\n").into_response();
    };
    let cache = if web::is_hashed(&name) {
        "private, max-age=31536000, immutable"
    } else {
        "private, max-age=3600"
    };
    let mut resp = Response::builder()
        .header(header::CONTENT_TYPE, web::mime_of(&name))
        .header(header::CACHE_CONTROL, cache)
        .header(header::VARY, "Accept-Encoding")
        .header(header::CONTENT_LENGTH, bytes.len());
    if packed {
        resp = resp.header(header::CONTENT_ENCODING, "gzip");
    }
    resp.body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `GET /api/proofing/galleries`: lists available client galleries with photo & favorite counts.
pub async fn galleries(State(server): State<Arc<Server>>) -> Response {
    let roots = server.config.proofing_roots.clone();
    let core = server.core.clone();
    let watermarked = server.config.proofing_watermark.is_some();
    let res = tokio::task::spawn_blocking(move || {
        let (list, _) = scan_galleries(&roots);
        let summaries: Vec<GallerySummaryDto> = list
            .into_iter()
            .map(|g| {
                let picks = core
                    .get_proofing_picks(&g.id)
                    .map(|p| p.picks)
                    .unwrap_or_default();
                let favs = g
                    .photos
                    .iter()
                    .filter(|p| picks.get(&p.id).is_some_and(|pk| pk.favorite))
                    .count();
                GallerySummaryDto {
                    id: g.id,
                    name: g.name,
                    photo_count: g.photos.len(),
                    favorite_count: favs,
                }
            })
            .collect();
        summaries
    })
    .await;
    match res {
        Ok(list) => Json(serde_json::json!({
            "galleries": list,
            "watermarked": watermarked,
        }))
        .into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// `GET /api/proofing/photos?gallery=<id>`: lists photos and current client picks for one gallery.
/// Never exposes filesystem paths, EXIF or GPS metadata.
pub async fn photos(State(server): State<Arc<Server>>, req: Request) -> Response {
    let Some(gid) = query_gallery(&req) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "code": "invalid_path", "message": "missing gallery query parameter" })),
        )
            .into_response();
    };
    if !proofing_store::is_valid_gallery_id(&gid) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "code": "invalid_path", "message": "invalid gallery id" })),
        )
            .into_response();
    }
    let roots = server.config.proofing_roots.clone();
    let core = server.core.clone();
    let res = tokio::task::spawn_blocking(move || {
        let (list, _) = scan_galleries(&roots);
        let gallery = list.into_iter().find(|g| g.id == gid)?;
        let picks: BTreeMap<String, ProofingPick> = core
            .get_proofing_picks(&gallery.id)
            .map(|p| p.picks)
            .unwrap_or_default();
        let items: Vec<ProofingPhotoDto> = gallery
            .photos
            .into_iter()
            .map(|p| {
                let pick = picks.get(&p.id).cloned().unwrap_or_default();
                let key = format!("{}.{}", gallery.id, p.id);
                ProofingPhotoDto {
                    id: p.id,
                    name: p.name,
                    thumb_url: format!("/proofing/thumb/{key}"),
                    preview_url: format!("/proofing/preview/{key}"),
                    pick,
                }
            })
            .collect();
        Some((gallery.id, gallery.name, items))
    })
    .await;
    match res {
        Ok(Some((gallery_id, gallery_name, items))) => Json(serde_json::json!({
            "galleryId": gallery_id,
            "galleryName": gallery_name,
            "photos": items,
        }))
        .into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn render_image(server: Arc<Server>, id: String, max_side: u32) -> Response {
    let Some((gallery_id, photo_id)) = id.split_once('.') else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !proofing_store::is_valid_gallery_id(gallery_id)
        || !proofing_store::is_valid_photo_id(photo_id)
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let gallery_id = gallery_id.to_owned();
    let photo_id = photo_id.to_owned();
    let roots = server.config.proofing_roots.clone();
    let watermark = server.config.proofing_watermark.clone();
    let core = server.core.clone();

    let rendered = tokio::task::spawn_blocking(move || {
        let (list, guard) = scan_galleries(&roots);
        let gallery = list.into_iter().find(|g| g.id == gallery_id)?;
        let photo = gallery.photos.into_iter().find(|p| p.id == photo_id)?;
        Some(core.render_proofing_preview(&photo.path, &guard, max_side, watermark.as_deref()))
    })
    .await;

    match rendered {
        Ok(Some(Ok(bytes))) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .header(header::CONTENT_LENGTH, bytes.len())
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Ok(Some(Err(e))) => crate::api::status_of(e.code).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// `GET /proofing/thumb/{id}`: EXIF-stripped `512 px` JPEG thumbnail.
pub async fn thumb(State(server): State<Arc<Server>>, Path(id): Path<String>) -> Response {
    render_image(server, id, PROOFING_THUMB_SIDE).await
}

/// `GET /proofing/preview/{id}`: EXIF-stripped `<= 1600 px` JPEG preview with optional watermark.
pub async fn preview(State(server): State<Arc<Server>>, Path(id): Path<String>) -> Response {
    render_image(server, id, PROOFING_PREVIEW_SIDE).await
}

/// `POST /api/proofing/pick`: updates favorite, rating (`0..=5`) and comment (`<= 500` chars)
/// strictly inside `<config>/proofing/<galleryId>.json`.
pub async fn pick(State(server): State<Arc<Server>>, req: Request) -> Response {
    let body = match tokio::time::timeout(
        PICK_TIMEOUT,
        axum::body::to_bytes(req.into_body(), MAX_PICK_BODY),
    )
    .await
    {
        Err(_) => {
            return (
                StatusCode::REQUEST_TIMEOUT,
                Json(serde_json::json!({ "code": "timeout", "message": "request body timed out" })),
            )
                .into_response();
        }
        Ok(Err(_)) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(serde_json::json!({ "code": "bad_request", "message": "pick payload too large" })),
            )
                .into_response();
        }
        Ok(Ok(b)) => b,
    };

    let input: PickInput = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "code": "bad_request", "message": e.to_string() })),
            )
                .into_response();
        }
    };

    let roots = server.config.proofing_roots.clone();
    let core = server.core.clone();
    let res = tokio::task::spawn_blocking(move || {
        let (list, _) = scan_galleries(&roots);
        let exists = list
            .iter()
            .find(|g| g.id == input.gallery_id)
            .is_some_and(|g| g.photos.iter().any(|p| p.id == input.photo_id));
        if !exists {
            return Err(pc_lib::error::FsError::new(
                FsErrorCode::UnknownPhoto,
                "photo not found in proofing gallery",
                None,
            ));
        }
        core.set_proofing_pick(
            &input.gallery_id,
            &input.photo_id,
            input.favorite,
            input.rating,
            &input.comment,
        )
    })
    .await;

    match res {
        Ok(Ok(saved)) => Json(serde_json::json!({ "ok": true, "pick": saved })).into_response(),
        Ok(Err(e)) => (crate::api::status_of(e.code), Json(e)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use crate::guard::REQUEST_HEADER;
    use crate::server::testing::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use base64::Engine;
    use serde_json::json;

    fn auth_header(pass: &str) -> String {
        let encoded = base64::engine::general_purpose::STANDARD.encode(format!("client:{pass}"));
        format!("Basic {encoded}")
    }

    #[tokio::test]
    async fn proofing_routes_return_404_when_disabled() {
        let t = server();
        for path in [
            "/proofing",
            "/api/proofing/galleries",
            "/api/proofing/photos?gallery=lib",
            "/proofing/thumb/lib.0123456789abcdef",
            "/proofing/preview/lib.0123456789abcdef",
        ] {
            assert_eq!(t.fetch(get(path)).await.0, StatusCode::NOT_FOUND, "{path}");
        }
        let pick_req = Request::post("/api/proofing/pick")
            .header("host", "tower:8080")
            .header("content-type", "application/json")
            .header(REQUEST_HEADER, "1")
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(t.fetch(pick_req).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn proofing_isolates_auth_watermarks_previews_and_keeps_photos_untouched() {
        let t = server_with_index(
            "<!doctype html><head><base href=\"/\" /></head><body><app-root></app-root></body>",
            |c| {
                c.password = Some("admin-secret".into());
                c.proofing = true;
                c.proofing_password = Some("client-pass".into());
                c.proofing_watermark = Some("PREVIEW · Studio".into());
            },
        );
        let photo_path = t.lib.join("portrait_01.jpg");
        let orig_bytes = jpeg(80, 60, 7);
        std::fs::write(&photo_path, &orig_bytes).unwrap();
        let pid = pc_lib::scan::photo_id(&photo_path);

        // 1. Without auth -> 401 with Proofing realm.
        let unauth = t.send(get("/proofing")).await;
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
        assert!(
            unauth.headers()["www-authenticate"]
                .to_str()
                .unwrap()
                .contains("Proofing")
        );

        // 2. Admin password MUST NOT open /proofing.
        let admin_on_proofing = Request::get("/api/proofing/galleries")
            .header("host", "tower:8080")
            .header("authorization", auth_header("admin-secret"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(t.fetch(admin_on_proofing).await.0, StatusCode::UNAUTHORIZED);

        // 3. Proofing password MUST receive 401 on normal /api/* endpoints & /download/*!
        let client_on_api = Request::post("/api/load_library")
            .header("host", "tower:8080")
            .header("content-type", "application/json")
            .header(REQUEST_HEADER, "1")
            .header("authorization", auth_header("client-pass"))
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(t.fetch(client_on_api).await.0, StatusCode::UNAUTHORIZED);

        let client_on_download = Request::get("/download/0123456789abcdef.0123456789abcdef")
            .header("host", "tower:8080")
            .header("authorization", auth_header("client-pass"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            t.fetch(client_on_download).await.0,
            StatusCode::UNAUTHORIZED
        );

        // 4. Proofing password accesses /proofing HTML (with rewritten <base>), galleries, photos, preview & pick.
        let (st_page, body_page) = t
            .fetch(
                Request::get("/proofing")
                    .header("host", "tower:8080")
                    .header("authorization", auth_header("client-pass"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(st_page, StatusCode::OK);
        let html = String::from_utf8(body_page).unwrap();
        assert!(html.contains("/proofing/assets/"), "{html}");

        let (st_gal, body_gal) = t
            .fetch(
                Request::get("/api/proofing/galleries")
                    .header("host", "tower:8080")
                    .header("authorization", auth_header("client-pass"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(st_gal, StatusCode::OK);
        let gal_json: serde_json::Value = serde_json::from_slice(&body_gal).unwrap();
        assert_eq!(gal_json["galleries"].as_array().unwrap().len(), 1);
        let gid = gal_json["galleries"][0]["id"].as_str().unwrap().to_owned();
        // Never leaks absolute filesystem paths!
        assert!(!String::from_utf8_lossy(&body_gal).contains(t.lib.to_str().unwrap()));

        let (st_photos, body_photos) = t
            .fetch(
                Request::get(format!("/api/proofing/photos?gallery={gid}"))
                    .header("host", "tower:8080")
                    .header("authorization", auth_header("client-pass"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(st_photos, StatusCode::OK);
        let photos_json: serde_json::Value = serde_json::from_slice(&body_photos).unwrap();
        assert_eq!(photos_json["photos"][0]["id"], pid);

        let (st_prev, prev_bytes) = t
            .fetch(
                Request::get(format!("/proofing/preview/{gid}.{pid}"))
                    .header("host", "tower:8080")
                    .header("authorization", auth_header("client-pass"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(st_prev, StatusCode::OK);
        assert!(prev_bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        // Preview is re-encoded with watermark and never equal to original bytes.
        assert_ne!(prev_bytes, orig_bytes);

        // 5. Submit favorite + comment -> stored under <config>/proofing/<gid>.json, /photos untouched!
        let (st_pick, pick_body) = t
            .fetch(
                Request::post("/api/proofing/pick")
                    .header("host", "tower:8080")
                    .header("content-type", "application/json")
                    .header(REQUEST_HEADER, "1")
                    .header("authorization", auth_header("client-pass"))
                    .body(Body::from(
                        json!({
                            "galleryId": gid,
                            "photoId": pid,
                            "favorite": true,
                            "rating": 5,
                            "comment": "Love this one!"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await;
        assert_eq!(
            st_pick,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&pick_body)
        );
        assert!(
            t.server
                .config
                .config_dir
                .join("proofing")
                .join(format!("{gid}.json"))
                .is_file()
        );
        // Photo folder must remain 100% untouched (A46)!
        assert_eq!(std::fs::read(&photo_path).unwrap(), orig_bytes);
        let dir_files: Vec<String> = std::fs::read_dir(&t.lib)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(dir_files, vec!["portrait_01.jpg"]);

        // 6. Photographer can read incoming proofing picks via normal admin API!
        let (st_admin, admin_picks) = t
            .fetch(
                Request::post("/api/list_proofing_picks")
                    .header("host", "tower:8080")
                    .header("content-type", "application/json")
                    .header(REQUEST_HEADER, "1")
                    .header("authorization", auth_header("admin-secret"))
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await;
        assert_eq!(st_admin, StatusCode::OK);
        let picks_json: serde_json::Value = serde_json::from_slice(&admin_picks).unwrap();
        assert_eq!(picks_json[0]["picks"][&pid]["favorite"], true);
        assert_eq!(picks_json[0]["picks"][&pid]["comment"], "Love this one!");
    }

    #[tokio::test]
    async fn proofing_credentials_are_refused_on_api_even_without_pc_password() {
        let t = server_with(|c| {
            c.password = None;
            c.proofing = true;
            c.proofing_password = Some("client-only".into());
        });
        let req = Request::post("/api/load_library")
            .header("host", "tower:8080")
            .header("content-type", "application/json")
            .header(REQUEST_HEADER, "1")
            .header("authorization", auth_header("client-only"))
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(t.fetch(req).await.0, StatusCode::FORBIDDEN);
    }
}
