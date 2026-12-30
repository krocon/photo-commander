//! The user's shortcut overrides: `<app config>/keymap.json`
//! `{ "version": 1, "bindings": { "<action id>": ["Mod+Shift+X", …] } }`. Written by hand, or by an
//! import of settings on the desktop (A43).
//! Bad ids and chords that are no text are dropped here; unknown actions and the chord syntax are
//! the frontend's business – it knows the catalog and normalises.
//! From comic-commander-tauri `keymap_file.rs` (MIT, same author).

use crate::app_menu::valid_id;
use crate::config_file::{ConfigWarning, Loaded, read_config};
use crate::error::{FsError, FsErrorCode};
use crate::fs_atomic::write_atomic;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

pub const FILE_NAME: &str = "keymap.json";
const VERSION: u32 = 1;
const MAX_FILE: u64 = 64 << 10;
const MAX_ACTIONS: usize = 500;
const MAX_CHORDS: usize = 8;

#[derive(Debug, Clone, Default, Deserialize)]
struct File {
    #[serde(default)]
    bindings: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeymapOverrides {
    pub bindings: BTreeMap<String, Vec<String>>,
    pub warning: Option<ConfigWarning>,
}

/// A chord is plain text of reasonable length; its syntax is checked by `normalizeChord` (TS).
fn chord_text(c: &str) -> bool {
    !c.is_empty() && c.len() <= 40 && !c.chars().any(char::is_control)
}

fn read(config_dir: &Path) -> Loaded<File> {
    read_config(
        &config_dir.join(FILE_NAME),
        MAX_FILE,
        File::default,
        |text| serde_json::from_str::<File>(text).map_err(|e| e.to_string()),
    )
}

/// Known shapes within the limits; the rest is dropped.
fn clean(bindings: BTreeMap<String, Vec<String>>) -> BTreeMap<String, Vec<String>> {
    bindings
        .into_iter()
        .filter(|(id, _)| valid_id(id))
        .take(MAX_ACTIONS)
        .map(|(id, chords)| {
            let chords: Vec<String> = chords
                .into_iter()
                .filter(|c| chord_text(c))
                .take(MAX_CHORDS)
                .collect();
            (id, chords)
        })
        .collect()
}

pub fn load(config_dir: &Path) -> KeymapOverrides {
    let loaded = read(config_dir);
    KeymapOverrides {
        bindings: clean(loaded.value.bindings),
        warning: loaded.warning,
    }
}

/// Replaces the file; one that is there but could not be read stays.
pub fn save(config_dir: &Path, bindings: BTreeMap<String, Vec<String>>) -> Result<(), FsError> {
    let file = config_dir.join(FILE_NAME);
    if !read(config_dir).persist {
        return Err(FsError::new(
            FsErrorCode::PermissionDenied,
            "the file there cannot be read",
            Some(&file),
        ));
    }
    let stored = serde_json::json!({ "version": VERSION, "bindings": clean(bindings) });
    let json = serde_json::to_vec_pretty(&stored)
        .map_err(|e| FsError::new(FsErrorCode::Io, e.to_string(), None))?;
    if json.len() as u64 > MAX_FILE {
        return Err(FsError::new(
            FsErrorCode::InvalidSettings,
            "too many shortcuts",
            None,
        ));
    }
    write_atomic(&file, &json).map_err(|e| FsError::from_io(&e, &file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_is_no_override() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(load(d.path()), KeymapOverrides::default());
    }

    #[test]
    fn entries_are_checked() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join(FILE_NAME),
            r#"{"version":1,"bindings":{"viewer.next":["j","Mod++","Shift+Cmd+p","","a\nb"],"../x":["a"],"app.palette":[]}}"#,
        )
        .unwrap();
        let o = load(d.path());
        assert_eq!(o.bindings.len(), 2);
        // the frontend normalises `Shift+Cmd+p`; only what is no chord text goes here
        assert_eq!(o.bindings["viewer.next"], ["j", "Mod++", "Shift+Cmd+p"]);
        assert!(o.bindings["app.palette"].is_empty());
        assert!(o.warning.is_none());
    }

    fn bindings(of: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
        of.iter()
            .map(|(id, chords)| {
                let chords = chords.iter().map(|c| (*c).to_owned()).collect();
                ((*id).to_owned(), chords)
            })
            .collect()
    }

    #[test]
    fn saved_shortcuts_are_the_ones_loaded() {
        let d = tempfile::tempdir().unwrap();
        let config = d.path().join("not there yet");
        let own = bindings(&[("viewer.next", &["j", "Mod+ö"]), ("app.palette", &[])]);
        save(&config, own.clone()).unwrap();
        assert_eq!(load(&config).bindings, own);
        let text = std::fs::read_to_string(config.join(FILE_NAME)).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            serde_json::json!({ "version": 1, "bindings": own })
        );
        // the same checks as for a file written by hand
        save(
            &config,
            bindings(&[("viewer.next", &["k", "a\nb", ""]), ("../x", &["a"])]),
        )
        .unwrap();
        assert_eq!(load(&config).bindings, bindings(&[("viewer.next", &["k"])]));
    }

    #[test]
    fn a_file_we_could_not_read_is_not_replaced() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join(FILE_NAME)).unwrap();
        let e = save(d.path(), bindings(&[("viewer.next", &["j"])])).unwrap_err();
        assert_eq!(e.code, FsErrorCode::PermissionDenied);
        assert!(d.path().join(FILE_NAME).is_dir());
    }

    #[test]
    fn shortcuts_that_could_not_be_loaded_again_are_refused() {
        let d = tempfile::tempdir().unwrap();
        let long = "x".repeat(40);
        let many: BTreeMap<_, _> = (0..MAX_ACTIONS)
            .map(|i| (format!("a.{i}"), vec![long.clone(); MAX_CHORDS]))
            .collect();
        let e = save(d.path(), many).unwrap_err();
        assert_eq!(e.code, FsErrorCode::InvalidSettings);
        assert!(!d.path().join(FILE_NAME).exists());
    }

    #[test]
    fn broken_file_gives_a_warning() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE_NAME), b"{ nope").unwrap();
        let o = load(d.path());
        assert!(o.bindings.is_empty());
        assert_eq!(
            serde_json::to_value(o.warning).unwrap(),
            serde_json::json!({ "code": "broken", "file": "keymap.json.bad" })
        );
    }
}
