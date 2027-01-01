//! Model Context Protocol (MCP 2025-03-26) server for Photo Commander (`A59`, `A60`).
//!
//! Built directly on `pc_lib` without Tauri or WebKit. Exposes read-only library inspection and
//! vision-ready JPEG previews by default; mutating sidecar/variant/export tools are hidden and
//! refused with `read_only` unless explicitly enabled via `--writable` / `PC_WRITABLE=true`.
//! Original photo files are strictly immutable (`A46`).

pub mod config;
pub mod http;
pub mod protocol;
pub mod resources;
pub mod tools;

#[cfg(test)]
mod tests;
