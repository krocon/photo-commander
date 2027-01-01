//! Structured, serialisable errors (from comic-commander-tauri `error.rs`, MIT, same author).

use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;

/// Machine-readable error codes. Serialised as `snake_case` strings so the frontend can map
/// them to user-facing texts (`src/app/core/errors/fs-error.ts`). A new code goes into both files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsErrorCode {
    NotFound,
    PermissionDenied,
    NotADirectory,
    InvalidPath,
    NoHomeDirectory,
    /// Any other I/O error (message carries the details).
    Io,
    /// The folder (or the target of a link) is not inside the allowed roots (A7, A8).
    OutsideLibrary,
    /// The chosen start folder contains the app's own folders, or lies in them (A38).
    OverlapsAppData,
    /// A file somebody wants to write lies in a photo folder: refused (A43).
    InPhotoFolder,
    /// A scan id the registry does not know (any more): open the folder again (A14).
    UnknownScan,
    /// A photo id that scan did not list.
    UnknownPhoto,
    /// The format is not supported, or the file has no preview we can show.
    UnsupportedFormat,
    /// The image is broken.
    UnsupportedImage,
    /// The image exceeds the safety limits (pixels, file size).
    ImageTooLarge,
    /// Too much work waiting – ask again later.
    Busy,
    /// An OS program (file manager) is missing.
    ProgramNotFound,
    /// The menu sent to `set_app_menu` is not valid.
    InvalidMenu,
    /// The settings sent or imported are not valid.
    InvalidSettings,
    /// A write command was called while the server is in read-only mode (A47).
    ReadOnly,
    /// A sidecar or edit recipe is invalid or corrupt (A50).
    InvalidSidecar,
    /// The requested photo is not a known development variant (A49).
    UnknownVariant,
    /// A development variant with that identifier already exists.
    VariantExists,
    /// An export target would overwrite an existing original photo file (A46, E33).
    WouldOverwriteOriginal,
    /// Automatic face/landmark detection was requested without seeds, but `face-detect` is unavailable (A68).
    DetectionUnavailable,
    /// A command received invalid or out-of-range arguments.
    InvalidArgument,
}

/// The one error type every command returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FsError {
    pub code: FsErrorCode,
    pub message: String,
    pub path: Option<String>,
}

impl FsError {
    pub fn new(code: FsErrorCode, message: impl Into<String>, path: Option<&Path>) -> Self {
        Self {
            code,
            message: message.into(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
        }
    }

    /// Maps an `io::Error` to a code; the path is the one the operation was about.
    pub fn from_io(err: &io::Error, path: &Path) -> Self {
        let code = match err.kind() {
            io::ErrorKind::NotFound => FsErrorCode::NotFound,
            io::ErrorKind::PermissionDenied => FsErrorCode::PermissionDenied,
            io::ErrorKind::NotADirectory => FsErrorCode::NotADirectory,
            _ => FsErrorCode::Io,
        };
        Self::new(code, err.to_string(), Some(path))
    }
}

impl std::fmt::Display for FsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for FsError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_serialise_as_snake_case() {
        let e = FsError::new(FsErrorCode::OverlapsAppData, "x", Some(Path::new("/a")));
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"code":"overlaps_app_data","message":"x","path":"/a"}"#
        );
    }

    #[test]
    fn io_errors_map_to_codes() {
        let p = Path::new("/x");
        let nf = io::Error::from(io::ErrorKind::NotFound);
        assert_eq!(FsError::from_io(&nf, p).code, FsErrorCode::NotFound);
        let pd = io::Error::from(io::ErrorKind::PermissionDenied);
        assert_eq!(FsError::from_io(&pd, p).code, FsErrorCode::PermissionDenied);
        assert_eq!(
            FsError::from_io(&io::Error::other("boom"), p).code,
            FsErrorCode::Io
        );
    }
}
