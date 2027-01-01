//! Streamable HTTP transport (`POST /mcp`) for standalone `--http <ip:port>` and for reuse inside
//! `photo-commander-server` (`PC_MCP_ENABLED=true`, `A59`).

use crate::protocol::{MAX_MESSAGE_BYTES, McpHandler};
use axum::Router;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};
use tower::ServiceExt;

const MAX_CONNECTIONS: usize = 64;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// Handles a single JSON-RPC `POST /mcp` body, returning HTTP 200 JSON for requests or HTTP 202
/// Accepted for JSON-RPC notifications (per MCP Streamable HTTP 2025-03-26).
pub async fn handle_http_body(handler: &McpHandler, body: &str) -> Response {
    match handler.handle_text(body).await {
        Some(resp) => match serde_json::to_string(&resp) {
            Ok(json) => (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                json,
            )
                .into_response(),
            Err(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                "serialization error",
            )
                .into_response(),
        },
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// Checks `Host` and optional `Origin` for standalone `--http` mode (DNS rebinding & CSRF defense).
pub fn standalone_headers_allowed(headers: &HeaderMap) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .trim();
    if !is_loopback_or_private_host(host) {
        return false;
    }
    let content_ok = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|c| {
            c.split(';')
                .next()
                .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
        });
    if !content_ok {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let Some((_, authority)) = origin.split_once("://") else {
            return false;
        };
        if !authority.eq_ignore_ascii_case(host) {
            return false;
        }
    }
    true
}

fn is_loopback_or_private_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    if let Some(rest) = host.strip_prefix('[') {
        let Some((addr, _)) = rest.split_once(']') else {
            return false;
        };
        return addr.parse::<Ipv6Addr>().is_ok();
    }
    let name = match host.rsplit_once(':') {
        Some((n, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => n,
        Some(_) => return false,
        None => host,
    };
    let lower = name.trim_end_matches('.').to_ascii_lowercase();
    lower == "localhost" || lower.parse::<Ipv4Addr>().is_ok()
}

async fn post_mcp(
    State(handler): State<Arc<McpHandler>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !standalone_headers_allowed(&headers) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            "Forbidden: invalid Host, Origin or Content-Type\n",
        )
            .into_response();
    }
    let mut response = handle_http_body(&handler, &body).await;
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}

pub fn standalone_router(handler: McpHandler) -> Router {
    Router::new()
        .route("/mcp", post(post_mcp))
        .layer(DefaultBodyLimit::max(MAX_MESSAGE_BYTES))
        .with_state(Arc::new(handler))
}

/// Serves standalone HTTP `/mcp` until `stop` resolves.
pub async fn serve(listener: TcpListener, handler: McpHandler, stop: impl Future<Output = ()>) {
    let router = standalone_router(handler);
    let mut http = hyper::server::conn::http1::Builder::new();
    http.timer(TokioTimer::new());
    let places = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let (stopping_tx, stopping_rx) = watch::channel(false);
    let (done_tx, mut done_rx) = tokio::sync::mpsc::channel::<()>(1);
    let mut stop = pin!(stop);

    loop {
        let place = tokio::select! {
            p = places.clone().acquire_owned() => match p {
                Ok(p) => p,
                Err(_) => break,
            },
            () = &mut stop => break,
        };
        let accepted = tokio::select! {
            a = listener.accept() => a,
            () = &mut stop => break,
        };
        let stream = match accepted {
            Ok((stream, _)) => stream,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let router = router.clone();
        let service =
            hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                router.clone().oneshot(req.map(axum::body::Body::new))
            });
        let connection = http.serve_connection(TokioIo::new(stream), service);
        let mut stopping = stopping_rx.clone();
        let done = done_tx.clone();
        tokio::spawn(async move {
            let mut connection = pin!(connection);
            loop {
                tokio::select! {
                    _ = connection.as_mut() => break,
                    Ok(()) = stopping.changed() => connection.as_mut().graceful_shutdown(),
                }
            }
            drop((place, done));
        });
    }

    drop(listener);
    let _ = stopping_tx.send(true);
    drop(done_tx);
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, done_rx.recv()).await;
}
