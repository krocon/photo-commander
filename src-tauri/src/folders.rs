//! What of the file system is shown: which folders and files are left out (A10), one level of
//! folders for the tree (A9), and the guard that keeps links inside the roots (A8).
//!
//! Paths stay opaque strings for the frontend; every path comes back exactly as the file system
//! has it. From comic-commander-tauri `folders.rs` (MIT, same author); links to folders are not
//! followed here, and photos are never counted for a listing.

use crate::error::{FsError, FsErrorCode};
use crate::paths;
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

/// Folders listed at most.
pub const MAX_FOLDERS: usize = 2000;
/// Entries looked at at most – a folder with a million files must not take minutes.
pub const MAX_ENTRIES: usize = 100_000;

/// Folders of NAS systems and file systems (compared without case).
const SYSTEM_FOLDERS: [&str; 6] = [
    "@eaDir",
    "#recycle",
    "#snapshot",
    "$RECYCLE.BIN",
    "System Volume Information",
    "lost+found",
];
/// Libraries of other programs, folders with an extension (compared without case).
const PACKAGES: [&str; 5] = [
    "photoslibrary",
    "photolibrary",
    "aplibrary",
    "lrdata",
    "lrlibrary",
];

/// `.name`, `._name` (AppleDouble).
pub fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// A folder that is neither shown nor scanned (A10).
pub fn is_left_out(name: &str) -> bool {
    is_hidden(name)
        || SYSTEM_FOLDERS.iter().any(|s| s.eq_ignore_ascii_case(name))
        || name
            .rsplit_once('.')
            .is_some_and(|(_, ext)| PACKAGES.iter().any(|p| p.eq_ignore_ascii_case(ext)))
}

/// Natural order: digit runs compare by value (`Tour 2` < `Tour 10`), the rest without case;
/// equal under that order → byte order (total). The display order of the photos is the frontend's.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let n = take_digits(&mut x);
                let m = take_digits(&mut y);
                let (n, m) = (n.trim_start_matches('0'), m.trim_start_matches('0'));
                let o = n.len().cmp(&m.len()).then_with(|| n.cmp(m));
                if o != Ordering::Equal {
                    return o;
                }
            }
            (Some(c), Some(d)) => {
                let o = c.to_lowercase().cmp(d.to_lowercase());
                if o != Ordering::Equal {
                    return o;
                }
                x.next();
                y.next();
            }
        }
    }
}

fn take_digits(it: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
    let mut s = String::new();
    while let Some(c) = it.peek().copied().filter(char::is_ascii_digit) {
        s.push(c);
        it.next();
    }
    s
}

/// Keeps files behind links inside the roots (A8): followed blindly, a link named like a photo
/// would hand out any file we can read. Shares the roots with the [`crate::library::Library`] –
/// on the desktop they change.
#[derive(Clone, Default)]
pub struct LinkGuard {
    roots: Arc<RwLock<Vec<PathBuf>>>,
}

impl LinkGuard {
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self {
            roots: Arc::new(RwLock::new(roots)),
        }
    }

    pub fn set(&self, roots: Vec<PathBuf>) {
        *self.roots.write().unwrap_or_else(|e| e.into_inner()) = roots;
    }

    pub fn roots(&self) -> Vec<PathBuf> {
        self.roots.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// `path` – with every link on the way resolved – lies inside a root. A path that cannot be
    /// resolved (gone, a broken link) is refused: there is nothing to read.
    pub fn allows(&self, path: &Path) -> bool {
        fs::canonicalize(path).is_ok_and(|real| self.contains(&real))
    }

    /// The same for a path without links.
    pub fn contains(&self, real: &Path) -> bool {
        self.roots()
            .iter()
            .any(|root| fs::canonicalize(root).is_ok_and(|r| real.starts_with(r)))
    }
}

/// `path` is a folder we can read. The error of an unusable folder is the answer of a command.
pub fn check_folder(path: &Path) -> Result<(), FsError> {
    open_folder(path).map(|_| ())
}

fn open_folder(path: &Path) -> Result<fs::ReadDir, FsError> {
    let meta = fs::metadata(path).map_err(|e| FsError::from_io(&e, path))?;
    if !meta.is_dir() {
        return Err(FsError::new(
            FsErrorCode::NotADirectory,
            "not a folder",
            Some(path),
        ));
    }
    fs::read_dir(path).map_err(|e| FsError::from_io(&e, path))
}

/// A folder below `root` that is reached without any link (A8: links to folders are never
/// followed). What is not there is no link.
pub fn without_links(root: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    let mut at = root.to_path_buf();
    for c in rel.components() {
        at.push(c);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.is_symlink() => return false,
            Ok(_) => {}
            Err(_) => return true,
        }
    }
    true
}

/// One folder below another one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubFolder {
    pub name: String,
    pub path: PathBuf,
}

/// The folders in `dir` in natural order – one `read_dir`, nothing below is touched. `true`: there
/// are more than we list.
pub fn read(dir: &Path) -> Result<(Vec<SubFolder>, bool), FsError> {
    let entries = open_folder(dir)?;
    let mut out = Vec::new();
    let mut truncated = false;
    for (seen, entry) in entries.enumerate() {
        if seen >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        // names that are no UTF-8 cannot round-trip through JSON; links are no folders here
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str().filter(|n| !is_left_out(n)) else {
            continue;
        };
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            out.push(SubFolder {
                name: name.to_owned(),
                path: entry.path(),
            });
        }
    }
    out.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    if out.len() > MAX_FOLDERS {
        out.truncate(MAX_FOLDERS);
        truncated = true;
    }
    Ok((out, truncated))
}

/// The name of a folder for display.
pub fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| paths::text(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(l: &[SubFolder]) -> Vec<&str> {
        l.iter().map(|f| f.name.as_str()).collect()
    }

    /// The real place of a temp folder (macOS: `/var` is a link to `/private/var`).
    fn real(dir: &tempfile::TempDir) -> PathBuf {
        fs::canonicalize(dir.path()).unwrap()
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["IMG 10.jpg", "img 2.jpg", "IMG 1.jpg", "IMG 02.jpg"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["IMG 1.jpg", "IMG 02.jpg", "img 2.jpg", "IMG 10.jpg"]);
    }

    #[test]
    fn hidden_system_and_package_folders_are_left_out() {
        for name in [
            ".thumbs",
            "._x",
            "@eaDir",
            "#recycle",
            "#Snapshot",
            "$Recycle.Bin",
            "System Volume Information",
            "lost+found",
            "Fotos-Mediathek.photoslibrary",
            "Alt.PhotoLibrary",
            "Aperture.aplibrary",
            "Catalog Previews.lrdata",
            "Lightroom.lrlibrary",
        ] {
            assert!(is_left_out(name), "{name}");
        }
        for name in ["2025", "Berg.Tour", "eaDir", "photoslibrary", "recycle"] {
            assert!(!is_left_out(name), "{name}");
        }
    }

    #[test]
    fn lists_folders_in_natural_order_without_files() {
        let d = tempfile::tempdir().unwrap();
        let root = real(&d);
        for name in ["Tour 10", "Tour 2", "alpen", ".git", "Zoo 🦸", "@eaDir"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        fs::write(root.join("Tour 3.jpg"), b"x").unwrap();
        let (list, truncated) = read(&root).unwrap();
        assert_eq!(names(&list), ["alpen", "Tour 2", "Tour 10", "Zoo 🦸"]);
        assert_eq!(list[1].path, root.join("Tour 2"));
        assert!(!truncated);
    }

    /// A name in NFD stays NFD (typing it on a keyboard gives NFC, which Linux does not find).
    #[test]
    fn names_keep_their_unicode_form() {
        let d = tempfile::tempdir().unwrap();
        let root = real(&d);
        fs::create_dir(root.join("Bu\u{308}cher")).unwrap();
        let on_disk = fs::read_dir(&root).unwrap().next().unwrap().unwrap();
        let (list, _) = read(&root).unwrap();
        assert_eq!(list[0].path, on_disk.path());
        assert_eq!(names(&list), [on_disk.file_name().to_str().unwrap()]);
        assert!(read(&list[0].path).is_ok());
    }

    #[test]
    fn long_lists_are_cut() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..MAX_FOLDERS + 5 {
            fs::create_dir(d.path().join(format!("f{i:05}"))).unwrap();
        }
        let (list, truncated) = read(d.path()).unwrap();
        assert_eq!((list.len(), truncated), (MAX_FOLDERS, true));
        assert_eq!(list[0].name, "f00000");
    }

    #[test]
    fn files_and_missing_folders_are_errors() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("a.jpg"), b"x").unwrap();
        let code = |name: &str| read(&d.path().join(name)).unwrap_err().code;
        assert_eq!(code("a.jpg"), FsErrorCode::NotADirectory);
        assert_eq!(code("gone"), FsErrorCode::NotFound);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_without_rights_is_an_error() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let locked = d.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let result = check_folder(&locked);
        let root_ignores_rights = fs::read_dir(&locked).is_ok();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        if !root_ignores_rights {
            assert_eq!(result.unwrap_err().code, FsErrorCode::PermissionDenied);
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_to_folders_are_neither_listed_nor_entered() {
        use std::os::unix::fs::symlink;
        let d = tempfile::tempdir().unwrap();
        let base = real(&d);
        let lib = base.join("lib");
        fs::create_dir_all(lib.join("inside/deep")).unwrap();
        fs::create_dir(base.join("out")).unwrap();
        symlink(base.join("out"), lib.join("out")).unwrap();
        symlink(lib.join("inside"), lib.join("in")).unwrap();
        assert_eq!(names(&read(&lib).unwrap().0), ["inside"]);
        assert!(without_links(&lib, &lib));
        assert!(without_links(&lib, &lib.join("inside/deep")));
        assert!(without_links(&lib, &lib.join("not there/yet")));
        assert!(!without_links(&lib, &lib.join("out")));
        assert!(!without_links(&lib, &lib.join("in/deep")));
        assert!(!without_links(&lib, &base.join("out")));
        // the root itself may be a link: the user chose it
        symlink(&lib, base.join("root")).unwrap();
        assert!(without_links(&base.join("root"), &base.join("root/inside")));
    }

    #[cfg(unix)]
    #[test]
    fn the_link_guard_follows_links_only_inside_the_roots() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let base = real(&dir);
        let lib = base.join("lib");
        fs::create_dir_all(lib.join("sub")).unwrap();
        fs::create_dir(base.join("out")).unwrap();
        fs::write(lib.join("sub/a.jpg"), b"a").unwrap();
        fs::write(base.join("out/secret"), b"s").unwrap();
        symlink(lib.join("sub/a.jpg"), lib.join("in.jpg")).unwrap();
        symlink(base.join("out/secret"), lib.join("leak.jpg")).unwrap();
        symlink(base.join("out"), lib.join("dir")).unwrap();
        symlink(lib.join("gone"), lib.join("broken.jpg")).unwrap();
        // the root as the user wrote it – here through a link (macOS: the temp folder)
        let guard = LinkGuard::new(vec![dir.path().join("lib")]);
        assert!(guard.allows(&lib.join("sub/a.jpg")));
        assert!(guard.allows(&lib.join("in.jpg")));
        for bad in [
            "leak.jpg",
            "dir/secret",
            "broken.jpg",
            "sub/../../out/secret",
        ] {
            assert!(!guard.allows(&lib.join(bad)), "{bad}");
        }
        // the roots change on the desktop; without roots nothing is allowed
        let shared = guard.clone();
        guard.set(vec![base.join("out")]);
        assert!(shared.allows(&lib.join("leak.jpg")));
        assert!(!shared.allows(&lib.join("sub/a.jpg")));
        assert!(!LinkGuard::default().allows(&lib.join("sub/a.jpg")));
    }
}
