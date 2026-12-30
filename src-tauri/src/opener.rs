//! A listed photo outside the app: "open with the default app" and, on the server, the download.
//! The path comes from the [`crate::photo_registry::PhotoRegistry`]; opening goes through the
//! `open` crate (argument array, no shell) and exists only in the desktop app.
//! From comic-commander-tauri `opener.rs` (MIT, same author).

use crate::error::{FsError, FsErrorCode};
use std::path::Path;

/// `path` still is a regular file, and none the OS would run.
pub fn check(path: &Path) -> Result<(), FsError> {
    let meta = std::fs::metadata(path).map_err(|e| FsError::from_io(&e, path))?;
    let refuse = |code, message: &str| Err(FsError::new(code, message, Some(path)));
    if !meta.is_file() {
        return refuse(FsErrorCode::NotFound, "no file any more");
    }
    if is_program(path, &meta) {
        return refuse(FsErrorCode::UnsupportedFormat, "a program");
    }
    Ok(())
}

/// Executable with a shebang or ELF/Mach-O header – photos never are: the OS could
/// run it instead of opening a viewer.
#[cfg(unix)]
fn is_program(path: &Path, meta: &std::fs::Metadata) -> bool {
    use std::io::Read;
    use std::os::unix::fs::PermissionsExt;
    if meta.permissions().mode() & 0o111 == 0 {
        return false;
    }
    let mut head = [0u8; 4];
    let n = std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .unwrap_or(0);
    let head = &head[..n];
    head.starts_with(b"#!")
        || head.starts_with(b"\x7fELF")
        || [
            [0xFE, 0xED, 0xFA, 0xCE],
            [0xFE, 0xED, 0xFA, 0xCF],
            [0xCE, 0xFA, 0xED, 0xFE],
            [0xCF, 0xFA, 0xED, 0xFE],
            [0xCA, 0xFE, 0xBA, 0xBE],
        ]
        .iter()
        .any(|m| head == m)
}

/// Windows decides by extension; a listed photo has one of a photo.
#[cfg(not(unix))]
fn is_program(_path: &Path, _meta: &std::fs::Metadata) -> bool {
    false
}

/// Opens with the system's default application, detached from this process.
#[cfg(feature = "desktop")]
pub fn open_with_default_app(path: &Path) -> Result<(), FsError> {
    open::that_detached(path).map_err(|e| FsError::from_io(&e, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_existing_files() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("Hüttentour 🦸.jpg");
        assert_eq!(check(&f).unwrap_err().code, FsErrorCode::NotFound);
        std::fs::write(&f, b"x").unwrap();
        check(&f).unwrap();
        assert_eq!(check(d.path()).unwrap_err().code, FsErrorCode::NotFound);
    }

    /// A "photo" that is a program (e.g. a link `x.jpg` to an executable) is never handed to the OS.
    #[cfg(unix)]
    #[test]
    fn programs_are_not_opened() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        for head in [&b"\x7fELF\x02"[..], &b"#!/bin/sh"[..]] {
            let f = d.path().join("x.jpg");
            std::fs::write(&f, head).unwrap();
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(check(&f).unwrap_err().code, FsErrorCode::UnsupportedFormat);
            // the same bytes without the exec bit: a broken photo, fine to open
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
            check(&f).unwrap();
        }
    }
}
