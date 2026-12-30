//! How many photos lie in and below a folder (A9). The numbers come from scans that ran anyway –
//! nothing is ever counted for them – and are kept in `<cache>/scans/counts.json`.

use crate::config_file;
use crate::fs_atomic::write_atomic;
use crate::listener::lock;
use crate::model::FolderCount;
use crate::paths;
use crate::scan_cache;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const VERSION: u32 = 1;
const MAX_BYTES: u64 = 64 << 20;
/// Folders remembered at most; above this everything is forgotten once.
const MAX_FOLDERS: usize = 200_000;

#[derive(Default, Serialize, Deserialize)]
struct File {
    version: u32,
    folders: HashMap<String, u64>,
}

pub struct Counts {
    file: PathBuf,
    folders: Mutex<HashMap<String, u64>>,
}

impl Counts {
    pub fn load(cache_dir: &Path) -> Self {
        let file = scan_cache::dir(cache_dir).join("counts.json");
        let read: File = config_file::read_config(&file, MAX_BYTES, File::default, |text| {
            serde_json::from_str(text).map_err(|e| e.to_string())
        })
        .value;
        let folders = match read.version {
            VERSION => read.folders,
            _ => HashMap::new(),
        };
        Self {
            file,
            folders: Mutex::new(folders),
        }
    }

    pub fn get(&self, folder: &str) -> Option<u64> {
        lock(&self.folders).get(folder).copied()
    }

    /// A scan knows `root` completely: `found` are the photos that lie directly in each folder
    /// (`root` is one of them). Returns the new numbers – also those of the folders above `root`
    /// that had one: what changed here changed there, too.
    pub fn scanned(&self, root: &Path, found: &[(PathBuf, u64)]) -> Vec<FolderCount> {
        let mut sums: HashMap<&Path, u64> = HashMap::with_capacity(found.len());
        for (folder, photos) in found {
            for at in folder.ancestors().take_while(|a| a.starts_with(root)) {
                *sums.entry(at).or_default() += photos;
            }
        }
        let mut items: Vec<FolderCount> = sums
            .iter()
            .map(|(path, photos)| FolderCount {
                path: paths::text(path),
                photos: *photos,
            })
            .collect();

        let mut map = lock(&self.folders);
        let before = map.clone();
        let new = sums.get(root).copied().unwrap_or(0);
        // unknown below a known folder: it was not there when that one was read
        let old = map.get(&paths::text(root)).copied().unwrap_or(0);
        for above in root.ancestors().skip(1).map(paths::text) {
            if let Some(n) = map.get(&above) {
                let photos = (*n + new).saturating_sub(old);
                items.push(FolderCount {
                    path: above,
                    photos,
                });
            }
        }
        map.retain(|path, _| !Path::new(path).starts_with(root));
        if map.len() + items.len() > MAX_FOLDERS {
            map.clear();
        }
        map.extend(items.iter().map(|i| (i.path.clone(), i.photos)));
        if *map != before {
            let file = File {
                version: VERSION,
                folders: map.clone(),
            };
            // numbers that cannot be written are only missing at the next start
            if let Ok(json) = serde_json::to_vec(&file) {
                let _ = write_atomic(&self.file, &json);
            }
        }
        items.sort_by(|a, b| a.path.cmp(&b.path));
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(list: &[(&str, u64)]) -> Vec<(PathBuf, u64)> {
        list.iter().map(|(p, n)| (PathBuf::from(p), *n)).collect()
    }

    fn shown(items: &[FolderCount]) -> Vec<(&str, u64)> {
        items.iter().map(|i| (i.path.as_str(), i.photos)).collect()
    }

    #[test]
    fn a_folder_counts_everything_below() {
        let d = tempfile::tempdir().unwrap();
        let c = Counts::load(d.path());
        assert_eq!(c.get("/p"), None);
        let items = c.scanned(
            Path::new("/p"),
            &found(&[
                ("/p", 0),
                ("/p/a", 38),
                ("/p/a/x", 0),
                ("/p/b/c", 22),
                ("/p/b", 0),
            ]),
        );
        assert_eq!(
            shown(&items),
            [
                ("/p", 60),
                ("/p/a", 38),
                ("/p/a/x", 0),
                ("/p/b", 22),
                ("/p/b/c", 22)
            ]
        );
        // still there after a restart
        let c = Counts::load(d.path());
        assert_eq!((c.get("/p"), c.get("/p/b")), (Some(60), Some(22)));
        assert_eq!(c.get("/"), None);
    }

    #[test]
    fn a_later_scan_corrects_the_folders_above_and_forgets_what_is_gone() {
        let d = tempfile::tempdir().unwrap();
        let c = Counts::load(d.path());
        c.scanned(
            Path::new("/p"),
            &found(&[("/p", 1), ("/p/a", 5), ("/p/a/old", 4), ("/p/ab", 7)]),
        );
        let items = c.scanned(Path::new("/p/a"), &found(&[("/p/a", 6)]));
        assert_eq!(shown(&items), [("/p", 14), ("/p/a", 6)]);
        assert_eq!((c.get("/p/a/old"), c.get("/p/ab")), (None, Some(7)));
        // a new folder in a known one
        let items = c.scanned(Path::new("/p/new"), &found(&[("/p/new", 3)]));
        assert_eq!(shown(&items), [("/p", 17), ("/p/new", 3)]);
    }

    #[test]
    fn a_broken_file_is_no_problem() {
        let d = tempfile::tempdir().unwrap();
        Counts::load(d.path()).scanned(Path::new("/p"), &found(&[("/p", 1)]));
        std::fs::write(scan_cache::dir(d.path()).join("counts.json"), "nope").unwrap();
        assert_eq!(Counts::load(d.path()).get("/p"), None);
    }
}
