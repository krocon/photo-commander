//! Photo Commander – the Rust backend.
//!
//! One core, two hosts (docs/architecture.md A2): the desktop app (Tauri, feature `desktop`, on by
//! default) and the windowless HTTP server for a NAS (crate `server/`, built without that feature).

pub mod error;
pub mod image;
pub mod model;

/// Starts the desktop app.
#[cfg(feature = "desktop")]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Photo Commander");
}
