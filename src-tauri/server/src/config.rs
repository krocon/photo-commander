//! The settings of the server: read once from the environment, checked strictly – a container
//! that starts with a typo in a variable should say so instead of running open. The messages go
//! to the log and name the variable, never a folder.
//! From comic-commander-tauri `server/src/config.rs` (MIT, same author).

use pc_lib::library;
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};

pub const DEFAULT_PORT: u16 = 8080;

/// Host names the server answers to (DNS rebinding).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllowedHosts {
    /// Addresses, `localhost`, names without a dot and private suffixes – plus these names.
    Private(Vec<String>),
    /// `PC_ALLOWED_HOSTS=*`: no check.
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub bind: IpAddr,
    pub port: u16,
    /// `settings.json`, `keymap.json`.
    pub config_dir: PathBuf,
    /// Scans, thumbnails, scaled photos.
    pub cache_dir: PathBuf,
    /// The built frontend.
    pub web_dir: PathBuf,
    /// Only what lies in these folders is shown; empty only when listening on loopback – there
    /// is nothing to see then.
    pub photos_roots: Vec<PathBuf>,
    pub password: Option<String>,
    pub allowed_hosts: AllowedHosts,
    /// Allow writing JSON sidecars and folder exports under photo roots (A47, default `false`).
    pub writable: bool,
    /// Expose MCP Streamable HTTP endpoint at `POST /mcp` behind the server guard (A59, default `false`).
    pub mcp_enabled: bool,
    /// Enable isolated read-only client proofing UI under `/proofing` (A88, default `false`).
    pub proofing: bool,
    /// Required password for `/proofing` & `/api/proofing/*` when `proofing == true` (fail closed).
    pub proofing_password: Option<String>,
    /// Optional studio watermark text burned server-side onto proofing previews (A88).
    pub proofing_watermark: Option<String>,
    /// Allowed photo folders visible in proofing mode (subset of `photos_roots`, A88).
    pub proofing_roots: Vec<PathBuf>,
}

fn absolute(name: &str, value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.trim());
    if !path.is_absolute() {
        return Err(format!("{name} is not an absolute path"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("{name} must not contain \"..\""));
    }
    // no trailing separator, no `.` segments
    Ok(path.components().collect())
}

impl Config {
    /// Reads the settings. `get` returns a variable (unset or empty = `None`), `exe_dir` is the
    /// folder of the program (the frontend lies next to it unless `PC_WEB_DIR` says otherwise).
    pub fn from_env(
        get: &dyn Fn(&str) -> Option<String>,
        exe_dir: Option<&Path>,
    ) -> Result<Config, String> {
        let var = |name: &str| get(name).filter(|v| !v.trim().is_empty());
        let config_dir = absolute(
            "PC_CONFIG_DIR",
            &var("PC_CONFIG_DIR")
                .ok_or("PC_CONFIG_DIR is not set (the folder for the settings and the cache)")?,
        )?;
        let cache_dir = match var("PC_CACHE_DIR") {
            Some(v) => absolute("PC_CACHE_DIR", &v)?,
            None => config_dir.join("cache"),
        };
        let web_dir = match var("PC_WEB_DIR") {
            Some(v) => absolute("PC_WEB_DIR", &v)?,
            None => exe_dir
                .map(|d| d.join("web"))
                .ok_or("PC_WEB_DIR is not set (the folder of the built frontend)")?,
        };
        let bind: IpAddr = match var("PC_BIND") {
            Some(v) => v
                .trim()
                .parse()
                .map_err(|_| format!("PC_BIND: {v:?} is not an IP address"))?,
            None => IpAddr::from([127, 0, 0, 1]),
        };
        let port = match var("PC_PORT") {
            Some(v) => v
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|p| *p != 0)
                .ok_or_else(|| format!("PC_PORT: {v:?} is not a port (1–65535)"))?,
            None => DEFAULT_PORT,
        };
        let photos_roots = roots(var("PC_PHOTOS_ROOTS"))?;
        // the server deletes in its own folders (cache limits, "clear cache") and never writes
        // below the photos: the two must not lie in each other (A38)
        for (name, dir) in [("PC_CONFIG_DIR", &config_dir), ("PC_CACHE_DIR", &cache_dir)] {
            if library::overlapping(&photos_roots, std::slice::from_ref(dir)).is_some() {
                return Err(format!(
                    "{name} and a folder of PC_PHOTOS_ROOTS overlap: settings and cache need a folder of their own"
                ));
            }
        }
        // fail closed: a server on the network says which folders it is for
        if photos_roots.is_empty() && !bind.is_loopback() {
            return Err(format!(
                "PC_PHOTOS_ROOTS is not set: listening on {bind} needs the photo folders (e.g. /photos)"
            ));
        }
        let proofing = parse_bool("PC_PROOFING", var("PC_PROOFING"))?;
        let proofing_password = get("PC_PROOFING_PASSWORD").filter(|p| !p.is_empty());
        if proofing && proofing_password.is_none() {
            return Err(
                "PC_PROOFING_PASSWORD is required when PC_PROOFING=true (fail closed)".into(),
            );
        }
        let proofing_watermark = match var("PC_PROOFING_WATERMARK") {
            Some(v) => {
                let trimmed = v.trim().to_owned();
                if trimmed.chars().count() > 80 || trimmed.chars().any(char::is_control) {
                    return Err("PC_PROOFING_WATERMARK must be 1..=80 printable characters".into());
                }
                Some(trimmed)
            }
            None => None,
        };
        let proofing_roots = match var("PC_PROOFING_ROOTS") {
            Some(v) => {
                let list = roots_for("PC_PROOFING_ROOTS", Some(v))?;
                for pr in &list {
                    let pr_real = pc_lib::paths::real(pr);
                    let inside = photos_roots
                        .iter()
                        .any(|r| pr_real.starts_with(pc_lib::paths::real(r)));
                    if !inside {
                        return Err("PC_PROOFING_ROOTS must be a subset of PC_PHOTOS_ROOTS".into());
                    }
                }
                list
            }
            None => photos_roots.clone(),
        };
        Ok(Config {
            bind,
            port,
            config_dir,
            cache_dir,
            web_dir,
            photos_roots,
            // not trimmed: a password may begin or end with a blank
            password: get("PC_PASSWORD").filter(|p| !p.is_empty()),
            allowed_hosts: allowed_hosts(var("PC_ALLOWED_HOSTS"))?,
            writable: parse_bool("PC_WRITABLE", var("PC_WRITABLE"))?,
            mcp_enabled: parse_bool("PC_MCP_ENABLED", var("PC_MCP_ENABLED"))?,
            proofing,
            proofing_password,
            proofing_watermark,
            proofing_roots,
        })
    }
}

fn parse_bool(name: &str, value: Option<String>) -> Result<bool, String> {
    let Some(v) = value else {
        return Ok(false);
    };
    match v.trim().to_ascii_lowercase().as_str() {
        "true" | "1" => Ok(true),
        "false" | "0" => Ok(false),
        _ => Err(format!(
            "{name}: {v:?} is not a boolean (true, false, 1, 0)"
        )),
    }
}

/// Folders separated like `PATH`; doubles count once.
fn roots(value: Option<String>) -> Result<Vec<PathBuf>, String> {
    roots_for("PC_PHOTOS_ROOTS", value)
}

fn roots_for(name: &str, value: Option<String>) -> Result<Vec<PathBuf>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let mut roots = Vec::new();
    for part in std::env::split_paths(&value) {
        let Some(text) = part.to_str().filter(|t| !t.trim().is_empty()) else {
            continue;
        };
        let root = absolute(name, text)?;
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    if roots.is_empty() {
        return Err(format!("{name}: no folder given"));
    }
    Ok(roots)
}

fn allowed_hosts(value: Option<String>) -> Result<AllowedHosts, String> {
    let names: Vec<String> = value
        .unwrap_or_default()
        .split([',', ' ', ';'])
        .map(|n| n.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|n| !n.is_empty())
        .collect();
    if names.iter().any(|n| n == "*") {
        return Ok(AllowedHosts::Any);
    }
    match names.iter().find(|n| !valid_host_name(n)) {
        Some(bad) => Err(format!(
            "PC_ALLOWED_HOSTS: {bad:?} is not a host name (no scheme, no port, no path)"
        )),
        None => Ok(AllowedHosts::Private(names)),
    }
}

/// Letters, digits, `-` and `.` – what a DNS name is made of.
pub fn valid_host_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 253
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !name.starts_with(['.', '-'])
        && !name.contains("..")
}

// the settings of a Linux container: `/config` is no absolute path on Windows
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(vars: &[(&str, &str)]) -> Result<Config, String> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        Config::from_env(&|name| map.get(name).cloned(), Some(Path::new("/app")))
    }

    /// The settings of the container image.
    const IMAGE: &[(&str, &str)] = &[
        ("PC_CONFIG_DIR", "/config"),
        ("PC_BIND", "0.0.0.0"),
        ("PC_PHOTOS_ROOTS", "/photos"),
        ("PC_WEB_DIR", "/app/web"),
    ];

    fn with(extra: &[(&str, &str)]) -> Result<Config, String> {
        let mut vars: Vec<(&str, &str)> = IMAGE
            .iter()
            .filter(|(k, _)| !extra.iter().any(|(e, _)| e == k))
            .copied()
            .collect();
        vars.extend_from_slice(extra);
        config(&vars)
    }

    #[test]
    fn the_image_defaults() {
        let c = config(IMAGE).unwrap();
        assert_eq!(c.bind.to_string(), "0.0.0.0");
        assert_eq!(c.port, 8080);
        assert_eq!(c.config_dir, Path::new("/config"));
        assert_eq!(c.cache_dir, Path::new("/config/cache"));
        assert_eq!(c.web_dir, Path::new("/app/web"));
        assert_eq!(c.photos_roots, [PathBuf::from("/photos")]);
        assert_eq!(c.password, None);
        assert_eq!(c.allowed_hosts, AllowedHosts::Private(vec![]));
        assert!(!c.writable);
        assert!(!c.mcp_enabled);
        assert!(!c.proofing);
        assert_eq!(c.proofing_password, None);
        assert_eq!(c.proofing_watermark, None);
        assert_eq!(c.proofing_roots, [PathBuf::from("/photos")]);
    }

    #[test]
    fn proofing_is_fail_closed_and_validates_password_watermark_and_roots() {
        // PC_PROOFING=true without PC_PROOFING_PASSWORD fails closed!
        let err = with(&[("PC_PROOFING", "true")]).unwrap_err();
        assert!(err.contains("PC_PROOFING_PASSWORD"), "{err}");

        // Valid config with password, watermark and subset root
        let c = with(&[
            ("PC_PROOFING", "true"),
            ("PC_PROOFING_PASSWORD", "client-pass"),
            ("PC_PROOFING_WATERMARK", "PREVIEW · Studio"),
            ("PC_PROOFING_ROOTS", "/photos/clients"),
        ])
        .unwrap();
        assert!(c.proofing);
        assert_eq!(c.proofing_password.as_deref(), Some("client-pass"));
        assert_eq!(c.proofing_watermark.as_deref(), Some("PREVIEW · Studio"));
        assert_eq!(c.proofing_roots, [PathBuf::from("/photos/clients")]);

        // Root outside PC_PHOTOS_ROOTS is rejected
        let err_root = with(&[
            ("PC_PROOFING", "true"),
            ("PC_PROOFING_PASSWORD", "client-pass"),
            ("PC_PROOFING_ROOTS", "/etc"),
        ])
        .unwrap_err();
        assert!(err_root.contains("PC_PROOFING_ROOTS"), "{err_root}");
    }

    #[test]
    fn writable_defaults_to_false_and_rejects_typos() {
        assert!(!with(&[]).unwrap().writable);
        for yes in ["true", "TRUE", "1", " true "] {
            assert!(with(&[("PC_WRITABLE", yes)]).unwrap().writable, "{yes}");
        }
        for no in ["false", "FALSE", "0", "  "] {
            assert!(!with(&[("PC_WRITABLE", no)]).unwrap().writable, "{no}");
        }
        for bad in ["yes", "no", "2", "on"] {
            let err = with(&[("PC_WRITABLE", bad)]).unwrap_err();
            assert!(err.contains("PC_WRITABLE"), "{bad}: {err}");
        }
    }

    #[test]
    fn a_bare_binary_listens_on_loopback_only() {
        let c = config(&[("PC_CONFIG_DIR", "/tmp/pc")]).unwrap();
        assert!(c.bind.is_loopback());
        assert!(c.photos_roots.is_empty());
        assert_eq!(c.web_dir, Path::new("/app/web"), "next to the program");
        // on the network only with photo folders (fail closed)
        let err = config(&[("PC_CONFIG_DIR", "/tmp/pc"), ("PC_BIND", "0.0.0.0")]).unwrap_err();
        assert!(err.contains("PC_PHOTOS_ROOTS"), "{err}");
        assert!(config(&[("PC_CONFIG_DIR", "/tmp/pc"), ("PC_BIND", "::1")]).is_ok());
        assert!(config(&[]).unwrap_err().contains("PC_CONFIG_DIR"));
    }

    #[test]
    fn paths_are_absolute_and_plain() {
        for (name, value, hint) in [
            ("PC_CONFIG_DIR", "config", "absolute"),
            ("PC_CACHE_DIR", "/config/../secret", ".."),
            ("PC_PHOTOS_ROOTS", "secret", "absolute"),
            ("PC_PHOTOS_ROOTS", "/photos/../secret", ".."),
            ("PC_PHOTOS_ROOTS", "::", "no folder"),
        ] {
            let e = with(&[(name, value)]).unwrap_err();
            assert!(e.contains(name) && e.contains(hint), "{e}");
            assert!(!e.contains("secret"), "no folder in the log: {e}");
        }
        let c = with(&[
            ("PC_CACHE_DIR", "/cache/"),
            ("PC_PHOTOS_ROOTS", "/photos/:/mnt/family:/photos"),
        ])
        .unwrap();
        assert_eq!(c.cache_dir, Path::new("/cache"));
        assert_eq!(
            c.photos_roots,
            [PathBuf::from("/photos"), PathBuf::from("/mnt/family")],
            "normalised, without the double"
        );
        // an empty value counts as not set
        assert_eq!(
            with(&[("PC_CACHE_DIR", "  ")]).unwrap().cache_dir,
            Path::new("/config/cache")
        );
    }

    #[test]
    fn numbers_and_addresses_are_checked() {
        for bad in ["0", "65536", "http", "-1", "80 80"] {
            assert!(with(&[("PC_PORT", bad)]).is_err(), "{bad}");
        }
        assert_eq!(with(&[("PC_PORT", " 4200 ")]).unwrap().port, 4200);
        assert!(with(&[("PC_BIND", "tower")]).is_err());
    }

    #[test]
    fn hosts_and_password() {
        let hosts = |value: &str| with(&[("PC_ALLOWED_HOSTS", value)]).map(|c| c.allowed_hosts);
        assert_eq!(
            hosts("Photos.Example.com, tower.fritz.box.").unwrap(),
            AllowedHosts::Private(vec!["photos.example.com".into(), "tower.fritz.box".into()])
        );
        assert_eq!(hosts("a.example, *").unwrap(), AllowedHosts::Any);
        for bad in ["https://photos.example.com", "tower:8080", "a/b"] {
            assert!(hosts(bad).is_err(), "{bad}");
        }
        let password = |value: &str| with(&[("PC_PASSWORD", value)]).unwrap().password;
        assert_eq!(password(" s3cret: ").as_deref(), Some(" s3cret: "));
        assert_eq!(password(""), None);
    }

    #[test]
    fn the_folders_of_the_server_and_the_photos_never_overlap() {
        for var in [
            ("PC_CACHE_DIR", "/photos/cache"),
            ("PC_CACHE_DIR", "/photos"),
            ("PC_CONFIG_DIR", "/photos/.pc"),
            ("PC_PHOTOS_ROOTS", "/config/cache/photos"),
            ("PC_PHOTOS_ROOTS", "/config"),
            ("PC_PHOTOS_ROOTS", "/family:/"),
        ] {
            let e = with(&[var]).unwrap_err();
            assert!(e.contains("overlap"), "{var:?}: {e}");
        }
        // names that only begin alike are other folders
        assert!(with(&[("PC_CACHE_DIR", "/photos-cache")]).is_ok());
    }

    #[test]
    fn links_do_not_hide_an_overlap() {
        let d = tempfile::tempdir().unwrap();
        let text = |rel: &str| d.path().join(rel).to_str().unwrap().to_owned();
        std::fs::create_dir(d.path().join("photos")).unwrap();
        std::os::unix::fs::symlink(d.path().join("photos"), d.path().join("config")).unwrap();
        let e = config(&[
            ("PC_CONFIG_DIR", &text("config")),
            ("PC_PHOTOS_ROOTS", &text("photos")),
        ])
        .unwrap_err();
        assert!(e.contains("overlap"), "{e}");
    }
}
