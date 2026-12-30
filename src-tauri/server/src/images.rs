//! Images and downloads. The desktop app serves images through its own URI schemes (`pcthumb`,
//! `pcphoto`); here the same paths are plain routes:
//!
//! - `GET /thumb/<scan>.<photo>.<256|512|1024>?v=<mtime>`
//! - `GET /photo/<scan>.<photo>.<0|1600|2560|3840>?v=<mtime>`
//! - `GET /download/<scan>.<photo>` – the file itself, as an attachment
//!
//! No path of the file system ever comes from the browser: ids of photos a scan listed, only.
//! From comic-commander-tauri `server/src/images.rs` (MIT, same author).

use crate::server::Server;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use pc_lib::app::ImageKind;
use pc_lib::error::{FsError, FsErrorCode};
use pc_lib::image::ImageReply;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use std::sync::Arc;
use tokio_util::io::ReaderStream;

/// Characters RFC 5987 allows unescaped in `filename*` (attr-char).
const ATTR_CHAR: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'!')
    .remove(b'#')
    .remove(b'$')
    .remove(b'&')
    .remove(b'+')
    .remove(b'-')
    .remove(b'.')
    .remove(b'^')
    .remove(b'_')
    .remove(b'`')
    .remove(b'|')
    .remove(b'~');

/// An image as an HTTP answer. It never changes under its URL (which holds the time of the
/// photo), so the browser may keep it – and only the browser (`private`: with a password a shared
/// cache must not hand it out). `nosniff` comes with every answer (`guard::security_headers`).
fn answer(reply: ImageReply) -> Response {
    let cache = if reply.status == 200 {
        "private, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    Response::builder()
        .status(reply.status)
        .header(header::CONTENT_TYPE, reply.content_type)
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from(reply.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn image(server: Arc<Server>, kind: ImageKind, file: String) -> Response {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let core = server.core.clone();
    // the lookup reads files; the answer comes at once or when the image is ready
    tokio::task::spawn_blocking(move || {
        core.serve_image(kind, &file, move |reply| {
            let _ = tx.send(reply);
        });
    });
    match rx.await {
        Ok(reply) => answer(reply),
        Err(_) => {
            let mut response = StatusCode::INTERNAL_SERVER_ERROR.into_response();
            let no_store = HeaderValue::from_static("no-store");
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, no_store);
            response
        }
    }
}

pub async fn thumb(State(server): State<Arc<Server>>, Path(file): Path<String>) -> Response {
    image(server, ImageKind::Thumb, file).await
}

pub async fn photo(State(server): State<Arc<Server>>, Path(file): Path<String>) -> Response {
    image(server, ImageKind::Photo, file).await
}

/// `attachment` with the file name twice: plain ASCII for old clients, the real name after it
/// (RFC 6266 / RFC 5987).
pub fn content_disposition(name: &str) -> String {
    let ascii: String = name
        .chars()
        .map(|c| match c {
            '"' | '\\' | '/' | ';' | '%' => '_',
            c if c.is_ascii() && !c.is_ascii_control() => c,
            _ => '_',
        })
        .collect();
    format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{}",
        utf8_percent_encode(name, ATTR_CHAR)
    )
}

/// The photo as a file for the browser to save. Always `application/octet-stream` and
/// `attachment`: a "photo" with HTML inside is never shown in our origin.
pub async fn download(State(server): State<Arc<Server>>, Path(file): Path<String>) -> Response {
    let Some((scan, photo)) = file.split_once('.') else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (scan, photo) = (scan.to_owned(), photo.to_owned());
    let Some(permit) = server.download_permit() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let core = server.core.clone();
    let opened = tokio::task::spawn_blocking(move || {
        let path = core.photo_file(&scan, &photo)?;
        let failed = |e: std::io::Error| FsError::from_io(&e, &path);
        let file = std::fs::File::open(&path).map_err(failed)?;
        let len = file.metadata().map_err(failed)?.len();
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned());
        Ok::<_, FsError>((file, len, name.unwrap_or_else(|| "photo".to_owned())))
    })
    .await;
    let (file, len, name) = match opened {
        Ok(Ok(found)) => found,
        // no detail for the browser; an id of another form is only an unknown one
        Ok(Err(e)) => {
            let status = match e.code {
                FsErrorCode::UnknownScan | FsErrorCode::UnknownPhoto => StatusCode::NOT_FOUND,
                code => crate::api::status_of(code),
            };
            return status.into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let stream = ReaderStream::with_capacity(tokio::fs::File::from_std(file), 256 << 10);
    // the place is free again when the body was sent (or the client left)
    let body = Body::from_stream(Held {
        stream,
        _permit: permit,
    });
    let disposition = HeaderValue::from_str(&content_disposition(&name))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, len)
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// A stream that keeps its download place until it is dropped.
struct Held<S> {
    stream: S,
    _permit: crate::events::Permit,
}

impl<S: futures_core::Stream + Unpin> futures_core::Stream for Held<S> {
    type Item = S::Item;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::pin::Pin::new(&mut self.get_mut().stream).poll_next(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::MAX_DOWNLOADS;
    use crate::server::testing::*;
    use serde_json::json;

    #[test]
    fn file_names_survive_the_header() {
        assert_eq!(
            content_disposition("Hütte 🦸 01.jpg"),
            "attachment; filename=\"H_tte _ 01.jpg\"; filename*=UTF-8''H%C3%BCtte%20%F0%9F%A6%B8%2001.jpg"
        );
        // nothing that ends the quoted string or the header
        let odd = content_disposition("a\"b\\c;d\r\ne%f.jpg");
        assert!(
            odd.starts_with("attachment; filename=\"a_b_c_d__e_f.jpg\";"),
            "{odd}"
        );
        assert!(!odd.contains('\r') && !odd.contains('\n'));
        assert!(HeaderValue::from_str(&odd).is_ok());
    }

    #[tokio::test]
    async fn images_and_downloads_only_by_id() {
        let t = server();
        let path = t.lib.join("Hütte 🦸 01.jpg");
        let bytes = jpeg(40, 60, 1);
        std::fs::write(&path, &bytes).unwrap();
        let photo = pc_lib::scan::photo_id(&path);
        let scan = pc_lib::scan::scan_id(&t.lib, true);
        // not scanned yet: nothing is known
        for url in [
            format!("/download/{scan}.{photo}"),
            format!("/thumb/{scan}.{photo}.256"),
        ] {
            assert_eq!(t.fetch(get(&url)).await.0, StatusCode::NOT_FOUND);
        }
        let folder = json!({ "path": t.lib, "recursive": true });
        t.fetch(post("open_folder", folder)).await;

        let response = t.send(get(&format!("/download/{scan}.{photo}"))).await;
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers().clone();
        assert_eq!(headers["content-type"], "application/octet-stream");
        assert_eq!(headers["content-length"], bytes.len().to_string().as_str());
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(headers["x-content-type-options"], "nosniff");
        let disposition = headers["content-disposition"].to_str().unwrap();
        assert!(
            disposition.contains("filename*=UTF-8''H%C3%BCtte%20%F0%9F%A6%B8%2001.jpg"),
            "{disposition}"
        );
        let (_, body) = t.fetch(get(&format!("/download/{scan}.{photo}"))).await;
        assert_eq!(body, bytes);
        assert!(
            t.server.download_permit().is_some(),
            "the places are free again"
        );

        // known, whatever the image package makes of it; an error is never kept
        for url in [
            format!("/thumb/{scan}.{photo}.256?v=1"),
            format!("/photo/{scan}.{photo}.0?v=1"),
        ] {
            let response = t.send(get(&url)).await;
            assert_ne!(response.status(), StatusCode::NOT_FOUND, "{url}");
            let cache = if response.status() == StatusCode::OK {
                "private, max-age=31536000, immutable"
            } else {
                "no-store"
            };
            assert_eq!(response.headers()["cache-control"], cache);
        }

        // wrong shapes and sizes are not found – never a path
        for bad in [
            format!("/download/{scan}.{photo}.0"),
            format!("/download/{scan}"),
            "/download/..%2F..%2Fetc%2Fpasswd".to_owned(),
            format!("/download/{scan}.{}", "0".repeat(16)),
            format!("/thumb/{scan}.{photo}.99"),
            format!("/thumb/{scan}.{photo}.0"),
            format!("/thumb/{scan}.{photo}"),
            format!("/photo/{scan}.{photo}.256"),
            format!("/photo/{scan}.{photo}.-1"),
            format!("/thumb/{}.{photo}.256", "0".repeat(16)),
            "/thumb/x".to_owned(),
            "/photo/..%2F..%2Fetc%2Fpasswd".to_owned(),
        ] {
            let response = t.send(get(&bad)).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{bad}");
            assert!(
                !response
                    .headers()
                    .get("cache-control")
                    .is_some_and(|v| v.to_str().unwrap().contains("immutable")),
                "{bad}"
            );
        }
        std::fs::remove_file(&path).unwrap();
        let (status, _) = t.fetch(get(&format!("/download/{scan}.{photo}"))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "gone since the scan");
    }

    #[tokio::test]
    async fn downloads_are_limited() {
        let t = server();
        let held: Vec<_> = (0..MAX_DOWNLOADS)
            .map(|_| t.server.download_permit().unwrap())
            .collect();
        let url = "/download/0123456789abcdef.0123456789abcdef";
        let (status, _) = t.fetch(get(url)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        drop(held);
        assert_eq!(t.fetch(get(url)).await.0, StatusCode::NOT_FOUND);
    }
}
