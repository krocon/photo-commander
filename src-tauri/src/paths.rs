//! Paths that come from the frontend are opaque strings: they go back exactly as Rust gave them
//! out – never trimmed, expanded or normalised (macOS NFD, Linux NFC). All path logic lives here.
//! From comic-commander-tauri `paths.rs` (MIT, same author), without the paths a user types.

use crate::error::{FsError, FsErrorCode};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Longest path string accepted from the frontend.
pub const MAX_PATH_LEN: usize = 4096;

/// Checks a path that came back from the frontend: absolute, no NUL, no `..`, not too long.
pub fn validate(raw: &str) -> Result<PathBuf, FsError> {
    let invalid = |msg: &str| FsError::new(FsErrorCode::InvalidPath, msg, None);
    if raw.is_empty() {
        return Err(invalid("empty path"));
    }
    if raw.len() > MAX_PATH_LEN {
        return Err(invalid("path too long"));
    }
    if raw.contains('\0') {
        return Err(invalid("path contains NUL"));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(invalid("path is not absolute"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid("path contains \"..\""));
    }
    // one spelling per folder: no trailing separator, no `.`
    Ok(path.components().collect())
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Segments of `path` below `root`, joined with `/`. `None` if `path` is not below `root` or a
/// segment is not valid UTF-8.
pub fn rel_display(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut out = String::new();
    for (i, c) in rel.components().enumerate() {
        if i > 0 {
            out.push('/');
        }
        out.push_str(c.as_os_str().to_str()?);
    }
    Some(out)
}

/// The way back from [`rel_display`]. `None` for anything that is no plain way down – a scan
/// cache is a file on disk and could say `../..`.
pub fn from_rel(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for segment in rel.split('/') {
        let mut parts = Path::new(segment).components();
        match (parts.next(), parts.next()) {
            (Some(Component::Normal(name)), None) => path.push(name),
            _ => return None,
        }
    }
    Some(path)
}

/// Where `path` really is: links resolved as far as it exists, the rest appended.
pub fn real(path: &Path) -> PathBuf {
    let mut rest: Vec<OsString> = Vec::new();
    let mut at = path;
    loop {
        if let Ok(found) = fs::canonicalize(at) {
            return rest.iter().rev().fold(found, |p, name| p.join(name));
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                at = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// One lies in the other, or they are the same – by their text or by where they really are.
pub fn overlap(a: &Path, b: &Path) -> bool {
    let touch = |a: &Path, b: &Path| a.starts_with(b) || b.starts_with(a);
    touch(a, b) || touch(&real(a), &real(b))
}

/// `path` (it need not exist yet) lies in the folder `dir` or is that folder: by its text, by
/// where it really is, or because a folder above it is the same one – a bind mount or a firmlink
/// of macOS gives a folder a second path without being a link.
pub fn inside(dir: &Path, path: &Path) -> bool {
    let at = real(path);
    path.starts_with(dir)
        || at.starts_with(real(dir))
        || at.ancestors().any(|above| same_folder(above, dir))
}

#[cfg(unix)]
fn same_folder(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

/// `real` is all there is: the standard library knows no identity of a folder here.
#[cfg(not(unix))]
fn same_folder(_: &Path, _: &Path) -> bool {
    false
}

/// First 16 hex digits of the SHA-256 of `bytes` (A13).
pub fn short_hash(bytes: &[u8]) -> String {
    format!("{:016x}", short_hash_u64(bytes))
}

/// [`short_hash`] as a number.
pub fn short_hash_u64(bytes: &[u8]) -> u64 {
    let digest = Sha256::digest(bytes);
    digest[..8].iter().fold(0, |n, b| (n << 8) | u64::from(*b))
}

/// The path for display, the home folder as `~`.
pub fn display(path: &Path) -> String {
    let home = std::env::home_dir().filter(|h| !h.as_os_str().is_empty());
    match home.and_then(|h| path.strip_prefix(h).ok().map(Path::to_path_buf)) {
        Some(rest) if rest.as_os_str().is_empty() => "~".into(),
        Some(rest) => text(&Path::new("~").join(rest)),
        None => text(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_what_rust_never_gave_out() {
        let long = format!("/{}", "a".repeat(MAX_PATH_LEN));
        for raw in ["", "relative/dir", "~/Pictures", "a\0b", &long] {
            let e = validate(raw).unwrap_err();
            assert_eq!(e.code, FsErrorCode::InvalidPath, "{raw:?}");
        }
        #[cfg(unix)]
        for raw in ["/a/../b", "/a\0b", ".."] {
            assert!(validate(raw).is_err(), "{raw:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn names_stay_as_they_are() {
        // a trailing blank belongs to the name, NFD stays NFD
        for raw in ["/p/Urlaub ", "/p/Bu\u{308}cher 🦸", "/p/a\\b"] {
            assert_eq!(validate(raw).unwrap().to_str(), Some(raw));
        }
        assert_eq!(validate("/p//x/./y/").unwrap(), Path::new("/p/x/y"));
    }

    #[test]
    fn rel_and_back() {
        let root = Path::new("/lib");
        let p = root.join("Tour").join("IMG 1.jpg");
        assert_eq!(rel_display(root, &p).as_deref(), Some("Tour/IMG 1.jpg"));
        assert_eq!(from_rel(root, "Tour/IMG 1.jpg"), Some(p));
        assert_eq!(rel_display(root, Path::new("/other/x.jpg")), None);
        for bad in ["", "..", "../x", "a/../../x", "/etc/passwd", "a//b"] {
            assert_eq!(from_rel(root, bad), None, "{bad}");
        }
    }

    #[test]
    fn folders_overlap_when_one_holds_the_other() {
        let o = |a: &str, b: &str| overlap(Path::new(a), Path::new(b));
        assert!(o("/x/photos", "/x/photos"));
        assert!(o("/x", "/x/photos/a"));
        assert!(o("/x/photos/a", "/x"));
        assert!(!o("/x/photos", "/x/photos2"));
    }

    #[cfg(unix)]
    #[test]
    fn links_do_not_hide_an_overlap() {
        let d = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(d.path()).unwrap();
        fs::create_dir(base.join("app")).unwrap();
        std::os::unix::fs::symlink(base.join("app"), base.join("photos")).unwrap();
        // the cache folder does not exist yet
        assert!(overlap(&base.join("photos"), &base.join("app/cache/x")));
        assert_eq!(real(&base.join("photos/new/y")), base.join("app/new/y"));
    }

    #[test]
    fn inside_goes_one_way_only() {
        let i = |a: &str, b: &str| inside(Path::new(a), Path::new(b));
        assert!(i("/x/photos", "/x/photos/a/b.json"));
        assert!(i("/x/photos", "/x/photos"));
        assert!(!i("/x/photos", "/x/photos2/b.json"));
        assert!(!i("/x/photos", "/x/b.json"));
    }

    #[cfg(unix)]
    #[test]
    fn neither_a_link_nor_a_second_way_leads_inside() {
        let d = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(d.path()).unwrap();
        fs::create_dir_all(base.join("photos/2025")).unwrap();
        fs::create_dir(base.join("other")).unwrap();
        std::os::unix::fs::symlink(base.join("photos/2025"), base.join("link")).unwrap();
        std::os::unix::fs::symlink(base.join("photos"), base.join("root")).unwrap();
        std::os::unix::fs::symlink(base.join("other"), base.join("photos/out")).unwrap();
        let photos = base.join("photos");
        assert!(inside(&photos, &base.join("link/new.json")));
        assert!(inside(&base.join("root"), &base.join("link/new.json")));
        // named below the folder, though it lies elsewhere
        assert!(inside(&photos, &photos.join("out/new.json")));
        assert!(!inside(&photos, &base.join("other/new.json")));
        // a macOS firmlink: two paths without any link, one folder
        #[cfg(target_os = "macos")]
        {
            let second = Path::new("/System/Volumes/Data")
                .join(base.strip_prefix("/").unwrap())
                .join("photos/new.json");
            assert!(second.parent().unwrap().is_dir());
            assert!(inside(&photos, &second));
        }
    }

    #[test]
    fn ids_are_the_start_of_the_sha256() {
        assert_eq!(short_hash(b"abc"), "ba7816bf8f01cfea");
        assert_eq!(short_hash_u64(b"abc"), 0xba78_16bf_8f01_cfea);
    }

    #[test]
    fn home_is_shown_as_a_tilde() {
        let home = std::env::home_dir().unwrap();
        assert_eq!(display(&home), "~");
        assert_eq!(
            display(&home.join("Pictures")),
            text(&Path::new("~").join("Pictures"))
        );
        assert_eq!(display(Path::new("/zzz/x")), text(Path::new("/zzz/x")));
    }
}
