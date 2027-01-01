//! Images and downloads. The desktop app serves images through its own URI schemes (`pcthumb`,
//! `pcphoto`); here the same paths are plain routes:
//!
//! - `GET /thumb/<scan>.<photo>.<256|512|1024>?v=<mtime>-<size>`
//! - `GET /photo/<scan>.<photo>.<0|1600|2560|3840>?v=<mtime>-<size>`
//! - `GET /download/<scan>.<photo>` – the file itself, as an attachment
//!
//! No path of the file system ever comes from the browser: ids of photos a scan listed, only.
//! From comic-commander-tauri `server/src/images.rs` (MIT, same author).

use crate::events::Permit;
use crate::server::Server;
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use pc_lib::app::ImageKind;
use pc_lib::error::FsErrorCode;
use pc_lib::export_writer::ExportDownload;
use pc_lib::image::{ImageBody, ImageReply};
use pc_lib::photo_file::PhotoFile;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, ready};
use tokio::task::JoinHandle;

/// Read from a photo at once.
const CHUNK: usize = 256 << 10;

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

/// An image as an HTTP answer. It never changes under its URL (which holds the time and the size
/// of the photo), so the browser may keep it – and only the browser (`private`: with a password a shared
/// cache must not hand it out). `nosniff` comes with every answer (`guard::security_headers`).
fn answer(reply: ImageReply) -> Response {
    let cache = if reply.status == 200 {
        "private, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    let (len, body) = match reply.body {
        ImageBody::Bytes(bytes) => (bytes.len() as u64, Body::from(bytes)),
        ImageBody::File(photo) => (
            photo.size(),
            Body::from_stream(FileStream::new(photo, None)),
        ),
    };
    Response::builder()
        .status(reply.status)
        .header(header::CONTENT_TYPE, reply.content_type)
        .header(header::CONTENT_LENGTH, len)
        .header(header::CACHE_CONTROL, cache)
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Says when it is dropped: the browser closed the connection, or has its answer.
struct Here(Arc<AtomicBool>);

impl Drop for Here {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

async fn image(server: Arc<Server>, kind: ImageKind, file: String) -> Response {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let core = server.core.clone();
    let here = Here(Arc::new(AtomicBool::new(true)));
    let still_here = here.0.clone();
    // the lookup reads files; the answer comes at once or when the image is ready
    tokio::task::spawn_blocking(move || {
        let wanted = move || still_here.load(Ordering::Relaxed);
        core.serve_image(kind, &file, wanted, move |reply| {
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
    let opened = tokio::task::spawn_blocking(move || core.open_photo(&scan, &photo)).await;
    let photo = match opened {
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
    let len = photo.size();
    let name = photo.path().file_name().map(|n| n.to_string_lossy());
    let name = content_disposition(name.as_deref().unwrap_or("photo"));
    // the place is free again when the body was sent (or the client left)
    let body = Body::from_stream(FileStream::new(photo, Some(permit)));
    let disposition =
        HeaderValue::from_str(&name).unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, len)
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `GET /export/{token}`: streams a one-time short-lived exported photo or Store-ZIP archive
/// (A47, A56), deleting the temporary cache file automatically when the response finishes.
pub async fn export_download(
    State(server): State<Arc<Server>>,
    Path(token): Path<String>,
) -> Response {
    let Some(permit) = server.export_download_permit() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let core = server.core.clone();
    let opened = tokio::task::spawn_blocking(move || core.take_export_download(&token)).await;
    let download = match opened {
        Ok(Ok(found)) => found,
        Ok(Err(e)) => {
            let status = match e.code {
                FsErrorCode::NotFound | FsErrorCode::InvalidPath => StatusCode::NOT_FOUND,
                code => crate::api::status_of(code),
            };
            return status.into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let len = download.size();
    let content_type = download.content_type;
    let name = content_disposition(&download.file_name);
    let disposition =
        HeaderValue::from_str(&name).unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    let body = Body::from_stream(ExportStream::new(download, permit));
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, len)
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

struct ExportStream {
    download: ExportDownload,
    at: u64,
    reading: Option<JoinHandle<io::Result<Vec<u8>>>>,
    _permit: Permit,
}

impl ExportStream {
    fn new(download: ExportDownload, permit: Permit) -> Self {
        Self {
            download,
            at: 0,
            reading: None,
            _permit: permit,
        }
    }
}

fn read_export_piece(download: &ExportDownload, at: u64) -> io::Result<Vec<u8>> {
    let left = download.size() - at;
    let mut piece = vec![0; left.min(CHUNK as u64) as usize];
    let n = loop {
        match download.read_at(&mut piece, at) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            n => break n?,
        }
    };
    if n == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    piece.truncate(n);
    Ok(piece)
}

impl futures_core::Stream for ExportStream {
    type Item = io::Result<Bytes>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.at >= this.download.size() {
            return Poll::Ready(None);
        }
        let reading = this.reading.get_or_insert_with(|| {
            let (download, at) = (this.download.clone(), this.at);
            tokio::task::spawn_blocking(move || read_export_piece(&download, at))
        });
        let piece = ready!(Pin::new(reading).poll(cx)).unwrap_or_else(|e| Err(io::Error::other(e)));
        this.reading = None;
        this.at = match &piece {
            Ok(piece) => this.at + piece.len() as u64,
            Err(_) => u64::MAX,
        };
        Poll::Ready(Some(piece.map(Bytes::from)))
    }
}

/// A photo in pieces, as fast as the client takes them: only one is in memory. As long as the
/// file was when it was opened; one that got shorter breaks off.
struct FileStream {
    photo: PhotoFile,
    at: u64,
    reading: Option<JoinHandle<io::Result<Vec<u8>>>>,
    _permit: Option<Permit>,
}

impl FileStream {
    fn new(photo: PhotoFile, permit: Option<Permit>) -> Self {
        Self {
            photo,
            at: 0,
            reading: None,
            _permit: permit,
        }
    }
}

fn read_piece(photo: &PhotoFile, at: u64) -> io::Result<Vec<u8>> {
    let left = photo.size() - at;
    let mut piece = vec![0; left.min(CHUNK as u64) as usize];
    let n = loop {
        match photo.read_at(&mut piece, at) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            n => break n?,
        }
    };
    if n == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    piece.truncate(n);
    Ok(piece)
}

impl futures_core::Stream for FileStream {
    type Item = io::Result<Bytes>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.at >= this.photo.size() {
            return Poll::Ready(None);
        }
        let reading = this.reading.get_or_insert_with(|| {
            let (photo, at) = (this.photo.clone(), this.at);
            tokio::task::spawn_blocking(move || read_piece(&photo, at))
        });
        let piece = ready!(Pin::new(reading).poll(cx)).unwrap_or_else(|e| Err(io::Error::other(e)));
        this.reading = None;
        // after an error there is nothing more to come
        this.at = match &piece {
            Ok(piece) => this.at + piece.len() as u64,
            Err(_) => u64::MAX,
        };
        Poll::Ready(Some(piece.map(Bytes::from)))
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
    async fn an_original_comes_in_pieces_and_whole() {
        let t = server();
        let path = t.lib.join("a.png");
        // larger than two pieces; what follows the picture does not matter to anyone
        let mut bytes = Vec::new();
        image::DynamicImage::new_rgb8(30, 20)
            .write_to(&mut io::Cursor::new(&mut bytes), image::ImageFormat::Png)
            .unwrap();
        bytes.extend((0..CHUNK * 2 + 77).map(|i| i as u8));
        std::fs::write(&path, &bytes).unwrap();
        let folder = json!({ "path": t.lib, "recursive": true });
        t.fetch(post("open_folder", folder)).await;
        let id = format!(
            "{}.{}",
            pc_lib::scan::scan_id(&t.lib, true),
            pc_lib::scan::photo_id(&path)
        );
        for url in [format!("/photo/{id}.0"), format!("/download/{id}")] {
            let response = t.send(get(&url)).await;
            assert_eq!(
                response.headers()["content-length"],
                bytes.len().to_string().as_str()
            );
            let (status, body) = t.fetch(get(&url)).await;
            assert_eq!((status, body == bytes), (StatusCode::OK, true), "{url}");
        }
        // shorter than promised: broken off, not filled up
        let response = t.send(get(&format!("/download/{id}"))).await;
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(10)
            .unwrap();
        let whole = axum::body::to_bytes(response.into_body(), usize::MAX).await;
        assert!(whole.is_err());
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
