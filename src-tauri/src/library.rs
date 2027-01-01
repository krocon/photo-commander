//! Which folders may be looked at (A7). The server has the fixed roots of `PC_PHOTOS_ROOTS`; the
//! desktop app has a start folder and the ones used before (`library.json`). A new root comes
//! from Rust only – from the native dialog or the system's picture folder –, never from a path
//! the frontend sends. Everything outside is `outside_library`.
//!
//! A root never overlaps the app's own folders (A38): only then "nothing is written below a photo
//! folder" and "settings and caches live where the system wants them" hold at the same time.

use crate::config_file;
use crate::error::{FsError, FsErrorCode};
use crate::folders::{self, LinkGuard};
use crate::fs_atomic::write_atomic;
use crate::listener::lock;
use crate::model::{Capabilities, FolderRef, LibraryState, RecentFolder};
use crate::paths;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const FILE_NAME: &str = "library.json";
const VERSION: u32 = 1;
const MAX_BYTES: u64 = 1 << 20;
/// Start folders remembered besides the current one.
pub const MAX_RECENT: usize = 10;

/// Where the roots come from.
#[derive(Debug, Clone)]
pub enum Roots {
    /// The server: exactly these.
    Fixed(Vec<PathBuf>),
    /// The desktop app: chosen by the user; at the first start the system's picture folder.
    Chosen { pictures: Option<PathBuf> },
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LibraryFile {
    version: u32,
    /// The start folder first, then the ones before it.
    folders: Vec<String>,
}

/// A folder the frontend named, checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub root: PathBuf,
    pub path: PathBuf,
}

pub struct Library {
    /// `None`: fixed roots.
    file: Option<PathBuf>,
    /// The app's own folders.
    own: Vec<PathBuf>,
    /// Whether writing sidecars / exports into photo folders is enabled (A47).
    writable: bool,
    /// Desktop: the start folder first, then the ones before it.
    roots: Mutex<Vec<PathBuf>>,
    guard: LinkGuard,
}

/// The first root that overlaps one of the app's `own` folders.
pub fn overlapping<'a>(roots: &'a [PathBuf], own: &[PathBuf]) -> Option<&'a PathBuf> {
    roots
        .iter()
        .find(|root| own.iter().any(|o| paths::overlap(root, o)))
}

impl Library {
    pub fn new(roots: Roots, config_dir: &Path, own: Vec<PathBuf>, writable: bool) -> Self {
        let (file, roots) = match roots {
            Roots::Fixed(roots) => (None, roots),
            Roots::Chosen { pictures } => {
                let file = config_dir.join(FILE_NAME);
                let stored = read(&file)
                    .into_iter()
                    // edited by hand, or the app's folders have moved since
                    .filter(|p| overlapping(std::slice::from_ref(p), &own).is_none())
                    .take(MAX_RECENT + 1)
                    .collect::<Vec<_>>();
                let roots = if stored.is_empty() {
                    pictures
                        .filter(|p| p.is_dir() && p.to_str().is_some())
                        .filter(|p| overlapping(std::slice::from_ref(p), &own).is_none())
                        .into_iter()
                        .collect()
                } else {
                    stored
                };
                (Some(file), roots)
            }
        };
        Self {
            file,
            own,
            writable,
            guard: LinkGuard::new(roots.clone()),
            roots: Mutex::new(roots),
        }
    }

    /// Shares the roots with everything that reads files.
    pub fn guard(&self) -> LinkGuard {
        self.guard.clone()
    }

    fn is_fixed(&self) -> bool {
        self.file.is_none()
    }

    /// The top nodes of the tree.
    pub fn tops(&self) -> Vec<PathBuf> {
        let roots = lock(&self.roots);
        let n = if self.is_fixed() { roots.len() } else { 1 };
        roots.iter().take(n).cloned().collect()
    }

    pub fn state(&self) -> LibraryState {
        let roots = lock(&self.roots).clone();
        let recent = if self.is_fixed() {
            &[]
        } else {
            roots.get(1..).unwrap_or_default()
        };
        let can_pick = !self.is_fixed();
        LibraryState {
            roots: self.tops().iter().map(|p| folder_ref(p)).collect(),
            recent: recent
                .iter()
                .map(|p| RecentFolder {
                    id: recent_id(p),
                    name: folders::name_of(p),
                    display: paths::display(p),
                })
                .collect(),
            can_pick,
            capabilities: Capabilities {
                writable: self.writable,
                can_pick,
                can_export_to_folder: self.writable,
            },
        }
    }

    /// Checks a path of the frontend: below a root, and no link on the way (A8). A folder that is
    /// not there passes – what reads it says so.
    pub fn place(&self, raw: &str) -> Result<Place, FsError> {
        let path = paths::validate(raw)?;
        // desktop: the start folder comes first, then the ones before it
        let root = lock(&self.roots)
            .iter()
            .find(|root| path.starts_with(root))
            .cloned();
        match root {
            Some(root) if folders::without_links(&root, &path) => Ok(Place { root, path }),
            _ => Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "not in the library",
                Some(&path),
            )),
        }
    }

    /// Makes `folder` the start folder. Only for paths that come from the native dialog.
    pub fn choose(&self, folder: &Path) -> Result<LibraryState, FsError> {
        let text = folder.to_str().ok_or_else(|| {
            FsError::new(
                FsErrorCode::InvalidPath,
                "the name is not valid Unicode",
                Some(folder),
            )
        })?;
        let folder = paths::validate(text)?;
        folders::check_folder(&folder)?;
        if overlapping(std::slice::from_ref(&folder), &self.own).is_some() {
            return Err(FsError::new(
                FsErrorCode::OverlapsAppData,
                "the app keeps its settings and caches there",
                Some(&folder),
            ));
        }
        let Some(file) = &self.file else {
            return Err(FsError::new(
                FsErrorCode::OutsideLibrary,
                "the roots are fixed",
                None,
            ));
        };
        {
            let mut roots = lock(&self.roots);
            roots.retain(|r| *r != folder);
            roots.insert(0, folder);
            roots.truncate(MAX_RECENT + 1);
            self.guard.set(roots.clone());
            let stored = LibraryFile {
                version: VERSION,
                folders: roots.iter().map(|p| paths::text(p)).collect(),
            };
            // the choice holds for this session even if it cannot be written
            if let Err(e) = serde_json::to_vec_pretty(&stored)
                .map_err(std::io::Error::other)
                .and_then(|json| write_atomic(file, &json))
            {
                eprintln!("{FILE_NAME} was not written: {e}");
            }
        }
        Ok(self.state())
    }

    /// One of [`LibraryState::recent`].
    pub fn use_recent(&self, id: &str) -> Result<LibraryState, FsError> {
        let folder = lock(&self.roots)
            .iter()
            .find(|p| !self.is_fixed() && recent_id(p) == id)
            .cloned()
            .ok_or_else(|| FsError::new(FsErrorCode::NotFound, "no recent folder", None))?;
        self.choose(&folder)
    }

    /// Where a photo or a folder lies, for display: the full path; on a server the name of the root
    /// and the way below it – how the folders are mounted there is nobody's business.
    pub fn location(&self, path: &Path) -> String {
        if !self.is_fixed() {
            return paths::text(path);
        }
        let roots = lock(&self.roots);
        roots
            .iter()
            .find_map(|root| {
                let rel = paths::rel_display(root, path)?;
                let name = folders::name_of(root);
                Some(if rel.is_empty() {
                    name
                } else {
                    format!("{name}/{rel}")
                })
            })
            .unwrap_or_else(|| folders::name_of(path))
    }
}

impl Place {
    /// From the root down to the folder itself.
    pub fn crumbs(&self) -> Vec<FolderRef> {
        let mut crumbs: Vec<FolderRef> = self
            .path
            .ancestors()
            .take_while(|a| a.starts_with(&self.root))
            .map(folder_ref)
            .collect();
        crumbs.reverse();
        crumbs
    }

    /// The folder above; `None` at a root.
    pub fn parent(&self) -> Option<String> {
        let above = self.path.parent().filter(|p| p.starts_with(&self.root))?;
        Some(paths::text(above))
    }
}

pub fn folder_ref(path: &Path) -> FolderRef {
    FolderRef {
        path: paths::text(path),
        name: folders::name_of(path),
    }
}

fn recent_id(path: &Path) -> String {
    paths::short_hash(path.as_os_str().as_encoded_bytes())
}

fn read(file: &Path) -> Vec<PathBuf> {
    let stored: LibraryFile = config_file::read_config(file, MAX_BYTES, Default::default, |t| {
        serde_json::from_str(t).map_err(|e| e.to_string())
    })
    .value;
    let mut out: Vec<PathBuf> = Vec::new();
    for folder in stored
        .folders
        .iter()
        .filter_map(|f| paths::validate(f).ok())
    {
        if !out.contains(&folder) {
            out.push(folder);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Fixture {
        _tmp: tempfile::TempDir,
        base: PathBuf,
    }

    /// `<tmp>/{app/config,app/cache,Pictures/2025,Tour}`
    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        for d in ["app/config", "app/cache", "Pictures/2025", "Tour"] {
            fs::create_dir_all(base.join(d)).unwrap();
        }
        Fixture { _tmp: tmp, base }
    }

    impl Fixture {
        fn own(&self) -> Vec<PathBuf> {
            vec![self.base.join("app/config"), self.base.join("app/cache")]
        }

        fn desktop(&self, pictures: Option<&str>) -> Library {
            Library::new(
                Roots::Chosen {
                    pictures: pictures.map(|p| self.base.join(p)),
                },
                &self.base.join("app/config"),
                self.own(),
                true,
            )
        }

        fn server(&self, roots: &[&str]) -> Library {
            Library::new(
                Roots::Fixed(roots.iter().map(|r| self.base.join(r)).collect()),
                &self.base.join("app/config"),
                self.own(),
                false,
            )
        }

        fn text(&self, rel: &str) -> String {
            paths::text(&self.base.join(rel))
        }
    }

    fn names(l: &Library) -> (Vec<String>, Vec<String>) {
        let s = l.state();
        (
            s.roots.into_iter().map(|r| r.name).collect(),
            s.recent.into_iter().map(|r| r.name).collect(),
        )
    }

    #[test]
    fn the_first_start_takes_the_picture_folder() {
        let f = fixture();
        let l = f.desktop(Some("Pictures"));
        assert_eq!(names(&l), (vec!["Pictures".into()], vec![]));
        assert!(l.state().can_pick);
        assert!(!f.base.join("app/config").join(FILE_NAME).exists());
        // not there, or above the app's folders (some Linux systems set it to `~`)
        assert!(f.desktop(Some("gone")).state().roots.is_empty());
        assert!(f.desktop(Some("")).state().roots.is_empty());
        assert!(f.desktop(None).state().roots.is_empty());
    }

    #[test]
    fn chosen_folders_are_remembered() {
        let f = fixture();
        let l = f.desktop(Some("Pictures"));
        l.choose(&f.base.join("Tour")).unwrap();
        assert_eq!(names(&l), (vec!["Tour".into()], vec!["Pictures".into()]));
        // after a restart, too – and the older one is still allowed
        let l = f.desktop(None);
        assert_eq!(names(&l), (vec!["Tour".into()], vec!["Pictures".into()]));
        assert!(l.place(&f.text("Pictures/2025")).is_ok());
        let id = l.state().recent[0].id.clone();
        l.use_recent(&id).unwrap();
        assert_eq!(names(&l), (vec!["Pictures".into()], vec!["Tour".into()]));
        assert_eq!(l.use_recent("x").unwrap_err().code, FsErrorCode::NotFound);
        for i in 0..MAX_RECENT + 3 {
            let dir = f.base.join(format!("d{i}"));
            fs::create_dir(&dir).unwrap();
            l.choose(&dir).unwrap();
        }
        assert_eq!(l.state().recent.len(), MAX_RECENT);
        assert_eq!(
            l.place(&f.text("Tour")).unwrap_err().code,
            FsErrorCode::OutsideLibrary,
            "forgotten"
        );
    }

    #[test]
    fn start_folders_that_do_not_work_change_nothing() {
        let f = fixture();
        fs::write(f.base.join("a.jpg"), b"x").unwrap();
        fs::create_dir(f.base.join("app/cache/x")).unwrap();
        let l = f.desktop(Some("Pictures"));
        let code = |rel: &str| l.choose(&f.base.join(rel)).unwrap_err().code;
        assert_eq!(code("gone"), FsErrorCode::NotFound);
        assert_eq!(code("a.jpg"), FsErrorCode::NotADirectory);
        // above, exactly at, and below the app's own folders
        for rel in ["", "app", "app/config", "app/cache/x"] {
            assert_eq!(code(rel), FsErrorCode::OverlapsAppData, "{rel:?}");
        }
        assert_eq!(names(&l), (vec!["Pictures".into()], vec![]));
        // nor does an entry somebody wrote into the file
        let json = serde_json::json!({ "version": 1, "folders": [f.base, f.text("Tour"), "../x"] });
        fs::write(f.base.join("app/config").join(FILE_NAME), json.to_string()).unwrap();
        assert_eq!(
            names(&f.desktop(Some("Pictures"))),
            (vec!["Tour".into()], vec![])
        );
    }

    #[test]
    fn only_folders_below_a_root_are_places() {
        let f = fixture();
        let l = f.server(&["Pictures", "Tour"]);
        let state = l.state();
        assert_eq!((state.roots.len(), state.recent.len()), (2, 0));
        assert!(!state.can_pick);
        let place = l.place(&f.text("Pictures/2025")).unwrap();
        let crumbs: Vec<String> = place.crumbs().into_iter().map(|c| c.name).collect();
        assert_eq!(crumbs, ["Pictures", "2025"]);
        assert_eq!(place.parent(), Some(f.text("Pictures")));
        assert_eq!(l.place(&f.text("Tour")).unwrap().parent(), None);
        let code = |raw: &str| l.place(raw).unwrap_err().code;
        for rel in ["app/config", "", "Pictures2"] {
            assert_eq!(code(&f.text(rel)), FsErrorCode::OutsideLibrary, "{rel}");
        }
        // as text: joining would resolve the ".." of a Windows path
        let sep = std::path::MAIN_SEPARATOR;
        let up = format!("{}{sep}..{sep}app", f.text("Tour"));
        assert_eq!(code(&up), FsErrorCode::InvalidPath);
        assert_eq!(code("Tour"), FsErrorCode::InvalidPath);
        assert_eq!(
            l.choose(&f.base.join("Tour")).unwrap_err().code,
            FsErrorCode::OutsideLibrary
        );
        assert!(f.server(&[]).place("/").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_leads_nowhere() {
        let f = fixture();
        std::os::unix::fs::symlink(f.base.join("app"), f.base.join("Tour/app")).unwrap();
        let l = f.server(&["Tour"]);
        assert_eq!(
            l.place(&f.text("Tour/app/config")).unwrap_err().code,
            FsErrorCode::OutsideLibrary
        );
    }

    #[test]
    fn a_server_does_not_say_where_its_folders_are() {
        let f = fixture();
        let photo = f.base.join("Tour/a/1.jpg");
        let server = f.server(&["Tour"]);
        assert_eq!(server.location(&photo), "Tour/a/1.jpg");
        assert_eq!(server.location(&f.base.join("Tour/a")), "Tour/a");
        assert_eq!(server.location(&f.base.join("Tour")), "Tour");
        let l = f.desktop(Some("Tour"));
        assert_eq!(l.location(&photo), paths::text(&photo));
    }
}
