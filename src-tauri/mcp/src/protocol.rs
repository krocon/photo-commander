//! MCP 2025-03-26 JSON-RPC 2.0 protocol handler and newline-delimited `stdio` transport (`A59`).

use crate::{resources, tools};
use pc_lib::app::AppCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL_VERSION: &str = "2025-03-26";
pub const SERVER_NAME: &str = "photo-commander-mcp";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Maximum single JSON-RPC line / request payload (4 MiB).
pub const MAX_MESSAGE_BYTES: usize = 4 << 20;

pub const ERR_PARSE: i64 = -32700;
pub const ERR_INVALID_REQUEST: i64 = -32600;
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL: i64 = -32603;

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcResponse {
    pub fn ok(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Option<Value>, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

/// Shared MCP JSON-RPC dispatcher backed by [`AppCore`].
#[derive(Clone)]
pub struct McpHandler {
    core: Arc<AppCore>,
}

impl McpHandler {
    pub fn new(core: Arc<AppCore>) -> Self {
        Self { core }
    }

    pub fn core(&self) -> &Arc<AppCore> {
        &self.core
    }

    /// Parses and handles one JSON-RPC 2.0 message. Returns `None` for notifications (no `id`).
    pub async fn handle_text(&self, raw: &str) -> Option<JsonRpcResponse> {
        if raw.len() > MAX_MESSAGE_BYTES {
            return Some(JsonRpcResponse::err(
                None,
                ERR_INVALID_REQUEST,
                "request exceeds maximum size",
            ));
        }
        let req: JsonRpcRequest = match serde_json::from_str(raw) {
            Ok(r) => r,
            Err(_) => {
                return Some(JsonRpcResponse::err(
                    None,
                    ERR_PARSE,
                    "invalid JSON-RPC payload",
                ));
            }
        };
        self.handle_request(req).await
    }

    pub async fn handle_request(&self, req: JsonRpcRequest) -> Option<JsonRpcResponse> {
        if req.jsonrpc != "2.0" {
            return Some(JsonRpcResponse::err(
                req.id,
                ERR_INVALID_REQUEST,
                "jsonrpc must be \"2.0\"",
            ));
        }
        // Notifications have no `id` and expect no reply per JSON-RPC 2.0 / MCP.
        let id = Some(req.id?);
        let params = req.params.unwrap_or_else(|| json!({}));

        match req.method.as_str() {
            "initialize" => Some(JsonRpcResponse::ok(
                id,
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    },
                    "instructions": if self.core.is_writable() {
                        "Photo Commander MCP server (writable sidecars & export enabled). Original photo files are strictly immutable."
                    } else {
                        "Photo Commander MCP server (read-only mode). Original photo files are strictly immutable."
                    }
                }),
            )),
            "ping" => Some(JsonRpcResponse::ok(id, json!({}))),
            "tools/list" => Some(JsonRpcResponse::ok(
                id,
                tools::list(self.core.is_writable()),
            )),
            "tools/call" => {
                let Some(name) = params
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    return Some(JsonRpcResponse::err(
                        id,
                        ERR_INVALID_PARAMS,
                        "tools/call requires string field \"name\"",
                    ));
                };
                let arguments = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if !arguments.is_object() {
                    return Some(JsonRpcResponse::err(
                        id,
                        ERR_INVALID_PARAMS,
                        "tools/call \"arguments\" must be a JSON object",
                    ));
                }
                let core = self.core.clone();
                let outcome =
                    tokio::task::spawn_blocking(move || tools::call(&core, &name, arguments)).await;
                match outcome {
                    Ok(Ok(result)) => Some(JsonRpcResponse::ok(id, result)),
                    Ok(Err(err)) => Some(JsonRpcResponse::err(id, err.code, err.message)),
                    Err(_) => Some(JsonRpcResponse::err(
                        id,
                        ERR_INTERNAL,
                        "tool execution failed unexpectedly",
                    )),
                }
            }
            "resources/list" => Some(JsonRpcResponse::ok(id, resources::list())),
            "resources/read" => {
                let Some(uri) = params.get("uri").and_then(Value::as_str).map(str::to_owned) else {
                    return Some(JsonRpcResponse::err(
                        id,
                        ERR_INVALID_PARAMS,
                        "resources/read requires string field \"uri\"",
                    ));
                };
                let core = self.core.clone();
                let outcome =
                    tokio::task::spawn_blocking(move || resources::read(&core, &uri)).await;
                match outcome {
                    Ok(Ok(val)) => Some(JsonRpcResponse::ok(id, val)),
                    Ok(Err(msg)) => Some(JsonRpcResponse::err(id, ERR_INVALID_PARAMS, msg)),
                    Err(_) => Some(JsonRpcResponse::err(
                        id,
                        ERR_INTERNAL,
                        "resource read failed unexpectedly",
                    )),
                }
            }
            _ => Some(JsonRpcResponse::err(
                id,
                ERR_METHOD_NOT_FOUND,
                format!("unknown method: {}", req.method),
            )),
        }
    }
}

/// Runs newline-delimited JSON-RPC 2.0 over any async reader/writer (stdio or test duplex).
pub async fn serve_stdio<R, W>(
    handler: McpHandler,
    mut reader: R,
    mut writer: W,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(resp) = handler.handle_text(trimmed).await {
            let mut out = serde_json::to_string(&resp).map_err(std::io::Error::other)?;
            out.push('\n');
            writer.write_all(out.as_bytes()).await?;
            writer.flush().await?;
        }
    }
    Ok(())
}
