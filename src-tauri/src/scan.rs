//! Finding the photos of a folder.
//!
//! Pure `std`, no Tauri. Rules:
//! - iterative (no stack overflow in deep trees), can be stopped between two entries;
//! - a file counts when its extension is one of [`PhotoFormat::from_ext`];
//! - links to **folders** are not followed (no cycles), links to **files** only where the guard
//!   allows it (A8);
//! - hidden entries, folders of NAS systems and libraries of other programs are left out (A10);
//! - names that are no valid UTF-8 are skipped: they cannot round-trip through JSON;
//! - unreadable folders are counted and the scan goes on; only an unusable *root* is an error;
//! - at most [`MAX_PHOTOS`] photos, then `truncated` (A12).
//!
//! From comic-commander-tauri `scan.rs` (MIT, same author).

use crate::error::{FsError, FsErrorCode};
use crate::folders::{LinkGuard, is_hidden, is_left_out, natural_cmp};
use crate::model::{PhotoEntry, PhotoFormat, ScanStats};
use crate::paths;
use crate::sidecar::{self, SidecarKind};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// Upper bound of photos per scan.
pub const MAX_PHOTOS: usize = 250_000;

/// The id of what is listed: a folder, with or without everything below (A13).
pub fn scan_id(folder: &Path, recursive: bool) -> String {
    let mut bytes = folder.as_os_str().as_encoded_bytes().to_vec();
    bytes.extend_from_slice(&[0, u8::from(recursive)]);
    paths::short_hash(&bytes)
}

/// The id of a photo (A13).
pub fn photo_id(path: &Path) -> String {
    paths::short_hash(path.as_os_str().as_encoded_bytes())
}

/// The id of a development variant (`SHA-256(path + "\0" + variant)[..16]`, A49).
pub fn variant_id(path: &Path, variant: &str) -> String {
    format!("{:016x}", variant_id_u64(path, variant))
}

/// [`variant_id`] as a number.
pub fn variant_id_u64(path: &Path, variant: &str) -> u64 {
    let mut bytes = path.as_os_str().as_encoded_bytes().to_vec();
    bytes.push(0);
    bytes.extend_from_slice(variant.as_bytes());
    paths::short_hash_u64(&bytes)
}

/// Format and badge text of a file name; `None`: not a photo.
pub fn format_of(name: &str) -> Option<(PhotoFormat, String)> {
    let (stem, ext) = name.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    Some((PhotoFormat::from_ext(ext)?, ext.to_ascii_uppercase()))
}

/// The order of the cache: natural, by the path below the folder, with variants directly after
/// their base photo in natural variant order (`None`, `"01"`, `"02"`, ..., `"100"`).
pub fn sort_photos(photos: &mut [PhotoEntry]) {
    photos.sort_by(|a, b| {
        natural_cmp(&a.rel, &b.rel).then_with(|| match (&a.variant, &b.variant) {
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Less,
            (Some(_), None) => std::cmp::Ordering::Greater,
            (Some(va), Some(vb)) => natural_cmp(va, vb),
        })
    });
}

/// Milliseconds since 1970 – `None` for a time before (or a file system without times).
pub fn modified_ms(meta: &fs::Metadata) -> Option<i64> {
    let since = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

/// A sidecar file discovered during `walk` in the same `read_dir` pass (A62).
#[derive(Debug, Clone)]
pub struct FoundSidecar {
    pub path: PathBuf,
    pub rel: String,
    pub kind: SidecarKind,
    pub size: u64,
    pub modified_ms: Option<i64>,
}

/// What the walk reports while it runs.
pub enum WalkEvent<'a> {
    Photo(PhotoEntry),
    /// `.photo-commander.json` in the current folder (A48, A62).
    FolderIndex {
        dir: &'a Path,
        path: PathBuf,
        size: u64,
        modified_ms: Option<i64>,
    },
    /// `<photo>.json` or `<photo>.<nn>.json` in the current folder (A62).
    Sidecar(FoundSidecar),
    /// A folder was read completely; `photos` lie directly in it.
    Folder {
        path: &'a Path,
        photos: u64,
    },
}

pub struct WalkOptions {
    pub recursive: bool,
    pub max_photos: usize,
    /// Pause after every folder – only for tests of concurrent scans.
    pub dir_delay: Duration,
    pub guard: LinkGuard,
}

impl WalkOptions {
    pub fn new(recursive: bool, guard: LinkGuard) -> Self {
        Self {
            recursive,
            max_photos: MAX_PHOTOS,
            dir_delay: Duration::ZERO,
            guard,
        }
    }
}

#[derive(Debug)]
pub struct WalkOutcome {
    pub stats: ScanStats,
    pub cancelled: bool,
    /// The root has folders in it (a flat scan did not look into them).
    pub has_folders: bool,
}

/// Walks `root`; every photo goes to `on`. `stop` is asked before every entry. Errors only for an
/// unusable root.
pub fn walk(
    root: &Path,
    opts: &WalkOptions,
    stop: &mut dyn FnMut() -> bool,
    on: &mut dyn FnMut(WalkEvent<'_>, &ScanStats),
) -> Result<WalkOutcome, FsError> {
    let started = Instant::now();
    let meta = fs::metadata(root).map_err(|e| FsError::from_io(&e, root))?;
    if !meta.is_dir() {
        return Err(FsError::new(
            FsErrorCode::NotADirectory,
            "not a folder",
            Some(root),
        ));
    }
    // the root itself must be readable – below it, unreadable folders are only counted
    let first = fs::read_dir(root).map_err(|e| FsError::from_io(&e, root))?;

    let mut out = WalkOutcome {
        stats: ScanStats::default(),
        cancelled: false,
        has_folders: false,
    };
    let stats = &mut out.stats;
    let mut pending: Vec<PathBuf> = Vec::new();
    let mut current = Some((root.to_path_buf(), first));

    'walk: loop {
        let (dir, entries) = match current.take() {
            Some(first) => first,
            None => match pending.pop() {
                Some(dir) => match fs::read_dir(&dir) {
                    Ok(entries) => (dir, entries),
                    Err(_) => {
                        stats.unreadable_dirs += 1;
                        continue;
                    }
                },
                None => break,
            },
        };
        stats.dirs += 1;
        let before = stats.photos;
        for entry in entries {
            if stop() {
                out.cancelled = true;
                break 'walk;
            }
            let Ok(entry) = entry else {
                stats.skipped += 1;
                continue;
            };
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                stats.skipped += 1;
                continue;
            };
            if name == sidecar::FOLDER_INDEX_NAME {
                if let Ok(kind) = entry.file_type()
                    && !kind.is_symlink()
                    && kind.is_file()
                    && let Ok(meta) = entry.metadata()
                {
                    on(
                        WalkEvent::FolderIndex {
                            dir: &dir,
                            path: entry.path(),
                            size: meta.len(),
                            modified_ms: modified_ms(&meta),
                        },
                        stats,
                    );
                }
                continue;
            }
            if is_hidden(name) {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                stats.skipped += 1;
                continue;
            };
            if kind.is_dir() {
                if !is_left_out(name) {
                    out.has_folders = true;
                    if opts.recursive {
                        pending.push(entry.path());
                    }
                }
                continue;
            }
            // asked first: a folder may hold thousands of files that are no photos
            let Some((format, ext)) = format_of(name) else {
                if let Some(sc_kind) = sidecar::sidecar_kind(name)
                    && !kind.is_symlink()
                    && kind.is_file()
                    && let Ok(meta) = entry.metadata()
                {
                    let path = entry.path();
                    if let Some(rel) = paths::rel_display(root, &path) {
                        on(
                            WalkEvent::Sidecar(FoundSidecar {
                                path,
                                rel,
                                kind: sc_kind,
                                size: meta.len(),
                                modified_ms: modified_ms(&meta),
                            }),
                            stats,
                        );
                    }
                }
                continue;
            };
            let path = entry.path();
            let meta = if kind.is_symlink() {
                // out of the library, broken, or a folder named like a photo
                match fs::metadata(&path) {
                    Ok(m) if m.is_file() && opts.guard.allows(&path) => m,
                    _ => {
                        stats.skipped += 1;
                        continue;
                    }
                }
            } else {
                match entry.metadata() {
                    Ok(m) if m.is_file() => m,
                    // a pipe, a socket, or gone since
                    _ => {
                        stats.skipped += 1;
                        continue;
                    }
                }
            };
            let Some(rel) = paths::rel_display(root, &path) else {
                stats.skipped += 1;
                continue;
            };
            if stats.photos as usize >= opts.max_photos {
                stats.truncated = true;
                break 'walk;
            }
            stats.photos += 1;
            let id = photo_id(&path);
            let photo = PhotoEntry {
                source_id: id.clone(),
                id,
                variant: None,
                variant_label: None,
                name: name.to_owned(),
                rel,
                ext,
                format,
                size: meta.len(),
                modified_ms: modified_ms(&meta),
                edit_hash: None,
            };
            on(WalkEvent::Photo(photo), stats);
        }
        let photos = stats.photos - before;
        on(WalkEvent::Folder { path: &dir, photos }, stats);
        if !opts.dir_delay.is_zero() {
            std::thread::sleep(opts.dir_delay);
        }
    }
    stats.duration_ms = started.elapsed().as_millis() as u64;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{File, create_dir_all};

    fn touch(root: &Path, rel: &str) {
        let p = root.join(rel);
        create_dir_all(p.parent().unwrap()).unwrap();
        File::create(p).unwrap();
    }

    fn scan_with(
        root: &Path,
        opts: &WalkOptions,
    ) -> Result<(Vec<PhotoEntry>, WalkOutcome), FsError> {
        let mut photos = Vec::new();
        let outcome = walk(root, opts, &mut || false, &mut |e, _| {
            if let WalkEvent::Photo(p) = e {
                photos.push(p);
            }
        })?;
        sort_photos(&mut photos);
        Ok((photos, outcome))
    }

    fn scan(root: &Path, recursive: bool) -> (Vec<PhotoEntry>, WalkOutcome) {
        let guard = LinkGuard::new(vec![root.to_path_buf()]);
        scan_with(root, &WalkOptions::new(recursive, guard)).unwrap()
    }

    fn rels(photos: &[PhotoEntry]) -> Vec<&str> {
        photos.iter().map(|p| p.rel.as_str()).collect()
    }

    #[test]
    fn the_extension_decides() {
        let f = |name: &str| format_of(name).map(|(f, e)| (f, e.to_owned()));
        assert_eq!(f("a.JPG"), Some((PhotoFormat::Jpeg, "JPG".into())));
        assert_eq!(f("IMG.1.nef"), Some((PhotoFormat::Raw, "NEF".into())));
        assert_eq!(f("Bild.heic"), Some((PhotoFormat::Heic, "HEIC".into())));
        for name in ["a", ".jpg", "a.svg", "a.xmp", "a.jpg.txt", "a."] {
            assert_eq!(f(name), None, "{name}");
        }
    }

    #[test]
    fn ids_depend_on_the_path_and_the_depth() {
        let p = Path::new("/lib/2025");
        assert_ne!(scan_id(p, true), scan_id(p, false));
        assert_ne!(scan_id(p, true), scan_id(Path::new("/lib/2024"), true));
        assert_eq!(scan_id(p, true), scan_id(p, true));
        assert_eq!(scan_id(p, true).len(), 16);
        assert_eq!(photo_id(&p.join("a.jpg")).len(), 16);
    }

    #[test]
    fn finds_photos_with_and_without_the_folders_below() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        touch(root, "Tour/IMG 10.jpg");
        touch(root, "Tour/IMG 2.NEF");
        touch(root, "Tour/IMG 2.xmp");
        touch(root, "Einzel.PNG");
        touch(root, "notes.txt");
        touch(root, "Tiefe/a/b/c/d/e/f/g/h/Tief.heic");
        let (photos, out) = scan(root, true);
        assert_eq!(
            rels(&photos),
            [
                "Einzel.PNG",
                "Tiefe/a/b/c/d/e/f/g/h/Tief.heic",
                "Tour/IMG 2.NEF",
                "Tour/IMG 10.jpg",
            ]
        );
        assert_eq!(photos[0].name, "Einzel.PNG");
        assert_eq!(photos[0].id, photo_id(&root.join("Einzel.PNG")));
        assert!(photos[0].modified_ms.is_some());
        assert_eq!((out.stats.photos, out.stats.dirs), (4, 11));
        assert!(!out.stats.truncated && out.has_folders);

        let (photos, out) = scan(root, false);
        assert_eq!(rels(&photos), ["Einzel.PNG"]);
        assert_eq!((out.stats.photos, out.stats.dirs), (1, 1));
        assert!(out.has_folders, "there is more below");
        assert!(!scan(&root.join("Tour"), false).1.has_folders);
    }

    #[test]
    fn every_folder_is_reported_with_its_own_photos() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "a/1.jpg");
        touch(dir.path(), "a/2.jpg");
        touch(dir.path(), "a/b/3.jpg");
        create_dir_all(dir.path().join("empty")).unwrap();
        let mut seen = Vec::new();
        walk(
            dir.path(),
            &WalkOptions::new(true, LinkGuard::default()),
            &mut || false,
            &mut |e, _| {
                if let WalkEvent::Folder { path, photos } = e {
                    seen.push((paths::rel_display(dir.path(), path).unwrap(), photos));
                }
            },
        )
        .unwrap();
        seen.sort();
        let expected = [("", 0), ("a", 2), ("a/b", 1), ("empty", 0)];
        assert_eq!(seen, expected.map(|(p, n)| (p.to_owned(), n)));
    }

    #[test]
    fn unicode_nfc_and_nfd() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "Hüttentour/Gipfel 01 🦸 .jpg");
        // the same letter in NFD (u + U+0308) – on Linux a second file
        touch(dir.path(), "Hu\u{308}gel.jpg");
        touch(dir.path(), "H\u{fc}gel 2.jpg");
        let (photos, _) = scan(dir.path(), true);
        assert_eq!(photos.len(), 3);
        assert!(rels(&photos).contains(&"Hu\u{308}gel.jpg"));
        // every entry leads back to its file
        for p in &photos {
            let path = paths::from_rel(dir.path(), &p.rel).unwrap();
            assert!(path.is_file(), "{:?}", p.rel);
            assert_eq!(photo_id(&path), p.id);
        }
    }

    #[test]
    fn hidden_and_foreign_folders_are_left_out() {
        let dir = tempfile::tempdir().unwrap();
        for rel in [
            "._IMG.jpg",
            ".thumbs/IMG.jpg",
            "@eaDir/IMG.jpg/SYNOPHOTO_THUMB_M.jpg",
            "#recycle/alt.jpg",
            "Fotos.photoslibrary/originals/1.jpg",
            "Previews.lrdata/1.jpg",
            "IMG.jpg",
        ] {
            touch(dir.path(), rel);
        }
        let (photos, out) = scan(dir.path(), true);
        assert_eq!(rels(&photos), ["IMG.jpg"]);
        assert_eq!((out.stats.dirs, out.has_folders), (1, false));
    }

    #[test]
    fn errors_for_unusable_root() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "file.jpg");
        let code = |name: &str| {
            let opts = WalkOptions::new(true, LinkGuard::default());
            scan_with(&dir.path().join(name), &opts).unwrap_err().code
        };
        assert_eq!(code("missing"), FsErrorCode::NotFound);
        assert_eq!(code("file.jpg"), FsErrorCode::NotADirectory);
    }

    #[test]
    fn stops_at_limit() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..5 {
            touch(dir.path(), &format!("b{i}.jpg"));
        }
        let mut opts = WalkOptions::new(true, LinkGuard::default());
        opts.max_photos = 3;
        let (photos, out) = scan_with(dir.path(), &opts).unwrap();
        assert_eq!(photos.len(), 3);
        assert!(out.stats.truncated);
        opts.max_photos = 5;
        let (photos, out) = scan_with(dir.path(), &opts).unwrap();
        assert_eq!((photos.len(), out.stats.truncated), (5, false));
    }

    #[test]
    fn stop_ends_the_walk() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..50 {
            touch(dir.path(), &format!("d{i}/b.jpg"));
        }
        let n = std::cell::Cell::new(0);
        let out = walk(
            dir.path(),
            &WalkOptions::new(true, LinkGuard::default()),
            &mut || n.get() == 5,
            &mut |e, _| {
                if matches!(e, WalkEvent::Photo(_)) {
                    n.set(n.get() + 1);
                }
            },
        )
        .unwrap();
        assert!(out.cancelled);
        assert_eq!(n.get(), 5);
    }

    #[cfg(unix)]
    #[test]
    fn links_to_files_inside_only_and_never_to_folders() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("lib");
        touch(&root, "a/Foto.jpg");
        touch(dir.path(), "outside/Fremd.jpg");
        symlink(&root, root.join("loop")).unwrap();
        symlink(dir.path().join("outside"), root.join("ext")).unwrap();
        symlink(dir.path().join("outside"), root.join("ext.jpg")).unwrap();
        symlink(root.join("a/Foto.jpg"), root.join("link.jpg")).unwrap();
        symlink(dir.path().join("outside/Fremd.jpg"), root.join("leak.jpg")).unwrap();
        symlink(root.join("gone.jpg"), root.join("broken.jpg")).unwrap();
        let (photos, out) = scan(&root, true);
        assert_eq!(rels(&photos), ["a/Foto.jpg", "link.jpg"]);
        assert_eq!(out.stats.skipped, 3, "{:?}", out.stats);
    }

    #[cfg(unix)]
    #[test]
    fn counts_unreadable_folders() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "ok/Foto.jpg");
        touch(dir.path(), "locked/Geheim.jpg");
        let locked = dir.path().join("locked");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let readable_anyway = fs::read_dir(&locked).is_ok(); // root ignores permissions
        let (photos, out) = scan(dir.path(), true);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        if !readable_anyway {
            assert_eq!(rels(&photos), ["ok/Foto.jpg"]);
            assert_eq!(out.stats.unreadable_dirs, 1);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn skips_non_utf8_names() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        File::create(dir.path().join(OsStr::from_bytes(b"bad\xff.jpg"))).unwrap();
        touch(dir.path(), "good.jpg");
        let (photos, out) = scan(dir.path(), true);
        assert_eq!(rels(&photos), ["good.jpg"]);
        assert_eq!(out.stats.skipped, 1);
    }
}
