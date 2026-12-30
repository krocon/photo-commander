//! Writes the settings file somebody exports (A42). It is the only file of the app that does not
//! go into the folders of [`crate::app::Dirs`] but where a person chose in the save dialog – so
//! this is where "never below a photo folder" is checked for it, after resolving links.
//! What is in the file is the business of the frontend (`core/settings/settings-file.ts`), which
//! reads it again, too.

use crate::error::{FsError, FsErrorCode};
use crate::fs_atomic::write_atomic;
use crate::paths;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// What a settings file calls itself, = `SETTINGS_FORMAT` of the frontend.
const FORMAT: &str = "photo-commander-settings";
/// = `MAX_SETTINGS_FILE`: more would not be read again.
const MAX_BYTES: u64 = 1024 * 1024;

fn invalid(message: &str) -> FsError {
    FsError::new(FsErrorCode::InvalidSettings, message, None)
}

/// The frontend can have a settings file written and nothing else.
pub fn check(text: &str) -> Result<(), FsError> {
    if text.len() as u64 > MAX_BYTES {
        return Err(invalid("the file is too large"));
    }
    let value: Value = serde_json::from_str(text).map_err(|_| invalid("the file is no JSON"))?;
    if value.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(invalid("the file is no settings file"));
    }
    Ok(())
}

/// The name the save dialog suggests: a plain one, no way to a folder.
pub fn file_name(name: &str) -> Result<&str, FsError> {
    let plain = |stem: &str| {
        (1..=80).contains(&stem.len())
            && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    match name.strip_suffix(".json") {
        Some(stem) if plain(stem) => Ok(name),
        _ => Err(FsError::new(
            FsErrorCode::InvalidPath,
            "not a name for a settings file",
            None,
        )),
    }
}

/// Writes `text` to `target` unless that lies in one of the `photo_folders`.
pub fn write(target: &Path, text: &str, photo_folders: &[PathBuf]) -> Result<(), FsError> {
    check(text)?;
    if photo_folders.iter().any(|dir| paths::inside(dir, target)) {
        return Err(FsError::new(
            FsErrorCode::InPhotoFolder,
            "nothing is written into a photo folder",
            Some(target),
        ));
    }
    // the place that was checked: a link on the way is not followed a second time
    let target = paths::real(target);
    write_atomic(&target, text.as_bytes()).map_err(|e| FsError::from_io(&e, &target))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const TEXT: &str = r#"{"format":"photo-commander-settings","version":1,"settings":{}}"#;

    struct Fixture {
        _tmp: tempfile::TempDir,
        base: PathBuf,
    }

    /// `<tmp>/{Fotos/2025,Docs}`
    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        fs::create_dir_all(base.join("Fotos/2025")).unwrap();
        fs::create_dir(base.join("Docs")).unwrap();
        Fixture { _tmp: tmp, base }
    }

    impl Fixture {
        fn write(&self, target: &str) -> Result<(), FsErrorCode> {
            write(&self.base.join(target), TEXT, &[self.base.join("Fotos")]).map_err(|e| e.code)
        }

        fn names(&self, dir: &str) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(self.base.join(dir))
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    #[test]
    fn the_file_is_written_where_it_was_wanted() {
        let f = fixture();
        f.write("Docs/größe.json").unwrap();
        // the system has asked before a file is replaced
        fs::write(f.base.join("Docs/old.json"), "old").unwrap();
        f.write("Docs/old.json").unwrap();
        assert_eq!(f.names("Docs"), ["größe.json", "old.json"]);
        for name in ["größe.json", "old.json"] {
            let text = fs::read_to_string(f.base.join("Docs").join(name)).unwrap();
            assert_eq!(text, TEXT);
        }
        // a folder in its place
        assert!(f.write("Docs").is_err());
    }

    #[test]
    fn never_below_a_photo_folder() {
        let f = fixture();
        for target in ["Fotos/x.json", "Fotos/2025/x.json", "Fotos/new/x.json"] {
            assert_eq!(f.write(target), Err(FsErrorCode::InPhotoFolder), "{target}");
        }
        assert_eq!(f.names("Fotos"), ["2025"]);
        assert!(f.names("Fotos/2025").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn links_do_not_lead_into_a_photo_folder() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        fs::write(f.base.join("Fotos/a.jpg"), "photo").unwrap();
        symlink(f.base.join("Fotos/2025"), f.base.join("Docs/year")).unwrap();
        symlink(f.base.join("Fotos/a.jpg"), f.base.join("Docs/a.json")).unwrap();
        for target in ["Docs/year/x.json", "Docs/a.json"] {
            assert_eq!(f.write(target), Err(FsErrorCode::InPhotoFolder), "{target}");
        }
        assert_eq!(f.names("Fotos"), ["2025", "a.jpg"]);
        assert!(f.names("Fotos/2025").is_empty());
        assert_eq!(
            fs::read(f.base.join("Fotos/a.jpg")).unwrap(),
            b"photo".as_slice()
        );
        // a link to a file elsewhere stays a link
        fs::write(f.base.join("real.json"), "old").unwrap();
        symlink(f.base.join("real.json"), f.base.join("Docs/ok.json")).unwrap();
        f.write("Docs/ok.json").unwrap();
        assert!(f.base.join("Docs/ok.json").is_symlink());
        assert_eq!(fs::read_to_string(f.base.join("real.json")).unwrap(), TEXT);
    }

    #[test]
    fn only_a_settings_file_is_written() {
        let big = format!(
            r#"{{"format":"{FORMAT}","x":"{}"}}"#,
            "x".repeat(MAX_BYTES as usize)
        );
        for text in ["", "[]", "#!/bin/sh", "{}", r#"{"format":"other"}"#, &big] {
            let e = check(text).unwrap_err();
            assert_eq!(e.code, FsErrorCode::InvalidSettings);
        }
        check(TEXT).unwrap();
        let f = fixture();
        assert!(write(&f.base.join("Docs/x.json"), "{}", &[]).is_err());
        assert!(f.names("Docs").is_empty());
    }

    #[test]
    fn the_name_for_the_dialog_is_a_name() {
        let good = "photo-commander-settings-2026-12-30.json";
        assert_eq!(file_name(good).unwrap(), good);
        let long = format!("{}.json", "a".repeat(100));
        for bad in [
            "",
            ".json",
            "../x.json",
            "a/b.json",
            "x.sh",
            "ä.json",
            &long,
        ] {
            assert!(file_name(bad).is_err(), "{bad}");
        }
    }
}
