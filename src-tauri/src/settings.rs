//! User settings (`settings.json` in the app config folder, A35). One schema for Rust and the
//! frontend: `settings-schema.json` here is a copy of `src/app/core/settings/settings-schema.json`
//! (the server is built from `src-tauri` alone), a test keeps both alike. Rust is the boundary:
//! known keys keep only valid values, unknown keys (a newer version) are kept within limits,
//! values equal to the default are dropped. Problems are codes – the frontend translates them.
//! From comic-commander-tauri `settings.rs` (MIT, same author), without export and import.
//! Keep in sync with `src/app/core/settings/settings.models.ts`.

use crate::fs_atomic::{keep_broken_file, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;

pub const FILE_NAME: &str = "settings.json";
pub const VERSION: u32 = 1;
/// Unknown keys kept from a newer version.
pub const MAX_UNKNOWN_KEYS: usize = 200;
pub const MAX_KEY_LEN: usize = 100;
/// Size limit of one unknown value (serialised).
pub const MAX_UNKNOWN_VALUE_BYTES: usize = 4096;
/// Size limit of `settings.json`.
pub const MAX_FILE_BYTES: u64 = 1024 * 1024;

const SCHEMA_JSON: &str = include_str!("settings-schema.json");

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Spec {
    Bool {
        default: bool,
    },
    Enum {
        values: Vec<String>,
        default: String,
    },
    Int {
        min: i64,
        max: i64,
        default: i64,
    },
    /// An opaque path or nothing: text without control characters.
    Path {
        default: String,
        #[serde(rename = "maxLength")]
        max_length: usize,
    },
    /// Non-empty short label/subfolder name: no control chars, path separators or `..`.
    String {
        default: String,
        #[serde(rename = "maxLength")]
        max_length: usize,
    },
}

impl Spec {
    pub fn default_value(&self) -> Value {
        match self {
            Spec::Bool { default } => Value::Bool(*default),
            Spec::Enum { default, .. } => Value::String(default.clone()),
            Spec::Int { default, .. } => Value::from(*default),
            Spec::Path { default, .. } | Spec::String { default, .. } => {
                Value::String(default.clone())
            }
        }
    }

    pub fn accepts(&self, v: &Value) -> bool {
        match self {
            Spec::Bool { .. } => v.is_boolean(),
            Spec::Enum { values, .. } => v.as_str().is_some_and(|s| values.iter().any(|x| x == s)),
            Spec::Int { min, max, .. } => v.as_i64().is_some_and(|n| n >= *min && n <= *max),
            Spec::Path { max_length, .. } => v.as_str().is_some_and(|s| {
                s.encode_utf16().count() <= *max_length && !s.chars().any(char::is_control)
            }),
            Spec::String { max_length, .. } => v.as_str().is_some_and(|s| {
                let trimmed = s.trim();
                !trimmed.is_empty()
                    && trimmed != "."
                    && trimmed != ".."
                    && !s.contains('/')
                    && !s.contains('\\')
                    && s.encode_utf16().count() <= *max_length
                    && !s.chars().any(char::is_control)
            }),
        }
    }
}

/// The settings schema (key → spec), parsed once.
pub static SCHEMA: LazyLock<BTreeMap<String, Spec>> = LazyLock::new(|| {
    serde_json::from_str(SCHEMA_JSON).expect("settings-schema.json is valid (tested)")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsWarning {
    /// `broken` | `unreadable` | `newer_version` | `invalid_value` | `unknown_dropped`
    pub code: String,
    pub key: Option<String>,
    /// Only the file name – never a full user path (the frontend shows it).
    pub file: Option<String>,
}

impl SettingsWarning {
    pub(crate) fn new(code: &str, key: Option<&str>, file: Option<&Path>) -> Self {
        Self {
            code: code.into(),
            key: key.map(Into::into),
            file: file
                .and_then(Path::file_name)
                .map(|n| n.to_string_lossy().into_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSettings {
    /// Only the values that differ from the defaults (plus unknown keys).
    pub settings: Map<String, Value>,
    pub warnings: Vec<SettingsWarning>,
    /// `false` = do not write the file (newer version, or a broken file stayed in place).
    pub persist: bool,
}

/// Keeps valid known values that differ from the default and bounded unknown keys.
pub fn sanitize(input: Map<String, Value>) -> (Map<String, Value>, Vec<SettingsWarning>) {
    let mut out = Map::new();
    let mut warnings = Vec::new();
    let mut unknown = 0usize;
    for (key, value) in input {
        match SCHEMA.get(&key) {
            Some(spec) if spec.accepts(&value) => {
                if value != spec.default_value() {
                    out.insert(key, value);
                }
            }
            Some(_) => warnings.push(SettingsWarning::new("invalid_value", Some(&key), None)),
            None => {
                let small = key.len() <= MAX_KEY_LEN
                    && !key.is_empty()
                    && !key.chars().any(char::is_control)
                    && serde_json::to_vec(&value).is_ok_and(|b| b.len() <= MAX_UNKNOWN_VALUE_BYTES);
                if small && unknown < MAX_UNKNOWN_KEYS {
                    unknown += 1;
                    out.insert(key, value);
                } else {
                    warnings.push(SettingsWarning::new("unknown_dropped", None, None));
                }
            }
        }
    }
    (out, warnings)
}

#[derive(Debug, Serialize, Deserialize)]
struct SettingsFile {
    version: u32,
    #[serde(default)]
    settings: Map<String, Value>,
}

fn parse(text: &str) -> Option<(u32, Map<String, Value>)> {
    match serde_json::from_str::<SettingsFile>(text) {
        Ok(f) if f.version >= 1 => Some((f.version, f.settings)),
        _ => None,
    }
}

fn nothing(warnings: Vec<SettingsWarning>, persist: bool) -> LoadedSettings {
    LoadedSettings {
        settings: Map::new(),
        warnings,
        persist,
    }
}

/// Loads `settings.json`. Missing → defaults; broken → defaults + warning, the file is kept as
/// `settings.json.bad`; newer version → its known values, not written.
pub fn load(file: &Path) -> LoadedSettings {
    let read = fs::File::open(file).and_then(|f| {
        let mut text = String::new();
        f.take(MAX_FILE_BYTES + 1).read_to_string(&mut text)?;
        Ok(text)
    });
    let text = match read {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return nothing(Vec::new(), true),
        // unreadable (rights): leave it alone, do not overwrite it
        Err(e) if e.kind() != io::ErrorKind::InvalidData => {
            return nothing(
                vec![SettingsWarning::new("unreadable", None, Some(file))],
                false,
            );
        }
        // not UTF-8: broken
        Err(_) => String::new(),
    };
    let parsed = if text.len() as u64 > MAX_FILE_BYTES {
        None
    } else {
        parse(&text)
    };
    match parsed {
        Some((version, raw)) => {
            let newer = version > VERSION;
            let (settings, mut warnings) = sanitize(raw);
            if newer {
                warnings.insert(0, SettingsWarning::new("newer_version", None, Some(file)));
            }
            LoadedSettings {
                settings,
                warnings,
                persist: !newer,
            }
        }
        None => match keep_broken_file(file) {
            Some(bad) => nothing(vec![SettingsWarning::new("broken", None, Some(&bad))], true),
            None => nothing(vec![SettingsWarning::new("broken", None, None)], false),
        },
    }
}

/// Sanitises and writes atomically; returns what is stored now and the warnings of the
/// sanitising.
pub fn save(
    file: &Path,
    settings: Map<String, Value>,
) -> io::Result<(Map<String, Value>, Vec<SettingsWarning>)> {
    let (settings, warnings) = sanitize(settings);
    let data = SettingsFile {
        version: VERSION,
        settings: settings.clone(),
    };
    let json = serde_json::to_vec_pretty(&data).map_err(io::Error::other)?;
    write_atomic(file, &json)?;
    Ok((settings, warnings))
}

// ---- what Rust itself reads ----

/// The settings the backend acts on, defaults filled in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Effective {
    pub thumbs_limit: u64,
    pub previews_limit: u64,
}

fn value_of<'a>(settings: &'a Map<String, Value>, key: &str) -> std::borrow::Cow<'a, Value> {
    use std::borrow::Cow;
    match (settings.get(key), SCHEMA.get(key)) {
        (Some(v), Some(spec)) if spec.accepts(v) => Cow::Borrowed(v),
        (_, Some(spec)) => Cow::Owned(spec.default_value()),
        (_, None) => Cow::Owned(Value::Null),
    }
}

pub fn effective(settings: &Map<String, Value>) -> Effective {
    let gib = |key: &str| value_of(settings, key).as_u64().unwrap_or(0) << 30;
    Effective {
        thumbs_limit: gib("cache.thumbsGiB"),
        previews_limit: gib("cache.previewsGiB"),
    }
}

impl Default for Effective {
    fn default() -> Self {
        effective(&Map::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn map(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn the_schema_is_valid_and_every_default_is_accepted() {
        assert_eq!(SCHEMA.len(), 30);
        for (key, spec) in SCHEMA.iter() {
            assert!(spec.accepts(&spec.default_value()), "{key}");
        }
    }

    #[test]
    fn the_schema_is_the_one_of_the_frontend() {
        let frontend = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/app/core/settings/settings-schema.json");
        let Ok(text) = fs::read_to_string(frontend) else {
            return; // built outside the repository
        };
        let a: Value = serde_json::from_str(&text).unwrap();
        let b: Value = serde_json::from_str(SCHEMA_JSON).unwrap();
        assert_eq!(
            a, b,
            "copy src/app/core/settings/settings-schema.json to src-tauri/src/"
        );
    }

    #[test]
    fn sanitize_keeps_valid_values_and_drops_defaults_and_nonsense() {
        let (out, warnings) = sanitize(map(json!({
            "general.language": "de",
            "appearance.theme": "dark",          // the default
            "cache.thumbsGiB": 8,
            "cache.previewsGiB": 101,             // out of range
            "grid.names": "yes",                  // wrong type
            "viewer.interval": "10",
            "library.lastFolder": "/photos/Bu\u{308}cher ",
            "future.key": { "a": 1 },             // a newer version
        })));
        assert_eq!(
            Value::Object(out),
            json!({
                "general.language": "de",
                "cache.thumbsGiB": 8,
                "viewer.interval": "10",
                "library.lastFolder": "/photos/Bu\u{308}cher ",
                "future.key": { "a": 1 },
            })
        );
        let codes: Vec<_> = warnings
            .iter()
            .map(|w| (w.code.as_str(), w.key.as_deref()))
            .collect();
        assert_eq!(
            codes,
            vec![
                ("invalid_value", Some("cache.previewsGiB")),
                ("invalid_value", Some("grid.names"))
            ]
        );
    }

    #[test]
    fn unknown_keys_are_bounded_in_number_and_size() {
        let mut input = Map::new();
        for i in 0..(MAX_UNKNOWN_KEYS + 5) {
            input.insert(format!("x.{i:04}"), json!(i));
        }
        input.insert("big".into(), json!("x".repeat(MAX_UNKNOWN_VALUE_BYTES + 1)));
        input.insert("k".repeat(MAX_KEY_LEN + 1), json!(1));
        input.insert("ctl\u{7}".into(), json!(1));
        let (out, warnings) = sanitize(input);
        assert_eq!(out.len(), MAX_UNKNOWN_KEYS);
        assert_eq!(warnings.len(), 5 + 3);
        assert!(
            warnings
                .iter()
                .all(|w| w.code == "unknown_dropped" && w.key.is_none())
        );
    }

    #[test]
    fn a_missing_file_gives_the_defaults() {
        let d = tempfile::tempdir().unwrap();
        let loaded = load(&d.path().join(FILE_NAME));
        assert!(loaded.settings.is_empty() && loaded.warnings.is_empty() && loaded.persist);
        assert_eq!(effective(&loaded.settings), Effective::default());
        assert_eq!(Effective::default().thumbs_limit, 2 << 30);
        assert_eq!(Effective::default().previews_limit, 2 << 30);
    }

    #[test]
    fn save_and_load_round_trip_with_umlauts_in_the_path() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("Größe 🦸").join(FILE_NAME);
        let (stored, warnings) = save(
            &file,
            map(json!({ "general.language": "de", "cache.thumbsGiB": 3, "grid.names": true })),
        )
        .unwrap();
        assert!(warnings.is_empty());
        assert_eq!(
            Value::Object(stored.clone()),
            json!({ "general.language": "de", "cache.thumbsGiB": 3 })
        );
        let loaded = load(&file);
        assert_eq!(loaded.settings, stored);
        assert!(loaded.persist);
        assert_eq!(effective(&loaded.settings).thumbs_limit, 3 << 30);
    }

    #[test]
    fn a_broken_file_is_set_aside() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join(FILE_NAME);
        for broken in [
            "{ not json",
            "[]",
            r#"{"version":0,"settings":{}}"#,
            "\u{0}",
        ] {
            fs::write(&file, broken).unwrap();
            let loaded = load(&file);
            assert!(loaded.settings.is_empty());
            assert_eq!(loaded.warnings[0].code, "broken");
            assert_eq!(
                loaded.warnings[0].file.as_deref(),
                Some("settings.json.bad")
            );
            assert!(loaded.persist);
            assert!(!file.exists());
            assert_eq!(
                fs::read_to_string(d.path().join("settings.json.bad")).unwrap(),
                broken
            );
        }
        // not UTF-8
        fs::write(&file, [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(load(&file).warnings[0].code, "broken");
        // too large
        fs::write(&file, vec![b' '; MAX_FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(load(&file).warnings[0].code, "broken");
    }

    #[test]
    fn a_newer_version_is_read_but_not_written() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join(FILE_NAME);
        fs::write(
            &file,
            r#"{"version":7,"settings":{"general.language":"de","new.thing":true}}"#,
        )
        .unwrap();
        let loaded = load(&file);
        assert_eq!(loaded.settings["general.language"], "de");
        assert_eq!(loaded.settings["new.thing"], true);
        assert_eq!(loaded.warnings[0].code, "newer_version");
        assert!(!loaded.persist);
    }
}
