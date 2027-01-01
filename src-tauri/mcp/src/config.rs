//! Fail-closed CLI and environment configuration for `photo-commander-mcp` (`A38`, `A60`).
//!
//! Never logs user photo filenames; only reports flag/env names and validation reasons.

use pc_lib::library;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transport {
    Stdio,
    Http(SocketAddr),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Run(McpConfig),
    Help,
    Version,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpConfig {
    pub roots: Vec<PathBuf>,
    pub config_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub writable: bool,
    pub transport: Transport,
}

pub const HELP_TEXT: &str = "\
photo-commander-mcp – Model Context Protocol (MCP 2025-03-26) server for Photo Commander

USAGE:
  photo-commander-mcp --roots <PATH1>[:<PATH2>...] [OPTIONS]

OPTIONS:
  --roots <PATHS>        Photo root folders (required, or set PC_PHOTOS_ROOTS).
                         Must be absolute paths without \"..\".
  --config-dir <PATH>    Config folder (default: OS app config dir, or PC_CONFIG_DIR).
  --cache-dir <PATH>     Cache folder (default: OS app cache dir, or PC_CACHE_DIR).
  --writable             Enable non-destructive sidecar/variant/export writes
                         (default: read-only, or set PC_WRITABLE=true).
  --transport stdio      JSON-RPC 2.0 over stdin/stdout (default).
  --http <IP:PORT>       Streamable HTTP transport at POST /mcp (loopback recommended).
  -h, --help             Print help and exit.
  -V, --version          Print version and exit.

Original photo files are NEVER modified or deleted.
";

fn validate_abs(name: &str, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{name}: path must not be empty"));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("{name}: path must be absolute"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("{name}: path must not contain \"..\""));
    }
    Ok(path.components().collect())
}

fn parse_roots(name: &str, raw: &str) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    for part in std::env::split_paths(raw) {
        let Some(text) = part.to_str().filter(|t| !t.trim().is_empty()) else {
            continue;
        };
        let p = validate_abs(name, text)?;
        if !out.contains(&p) {
            out.push(p);
        }
    }
    if out.is_empty() {
        return Err(format!("{name}: at least one absolute folder is required"));
    }
    Ok(out)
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

/// Platform-standard Photo Commander config and cache folders (matching Tauri app identifier).
fn default_app_dirs(
    get_env: &dyn Fn(&str) -> Option<String>,
) -> Result<(PathBuf, PathBuf), String> {
    const ID: &str = "io.github.krocon.photocommander";
    #[cfg(target_os = "macos")]
    {
        let home = get_env("HOME")
            .filter(|v| !v.trim().is_empty())
            .ok_or("HOME is not set; specify --config-dir and --cache-dir explicitly")?;
        let base = PathBuf::from(home).join("Library");
        Ok((
            base.join("Application Support").join(ID),
            base.join("Caches").join(ID),
        ))
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = get_env("APPDATA")
            .filter(|v| !v.trim().is_empty())
            .ok_or("APPDATA is not set; specify --config-dir and --cache-dir explicitly")?;
        let local = get_env("LOCALAPPDATA")
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| appdata.clone());
        Ok((
            PathBuf::from(appdata).join(ID),
            PathBuf::from(local).join(ID).join("cache"),
        ))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = get_env("HOME").filter(|v| !v.trim().is_empty());
        let config_base = get_env("XDG_CONFIG_HOME")
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| PathBuf::from(h).join(".config")))
            .ok_or("HOME/XDG_CONFIG_HOME is not set; specify --config-dir explicitly")?;
        let cache_base = get_env("XDG_CACHE_HOME")
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| PathBuf::from(h).join(".cache")))
            .ok_or("HOME/XDG_CACHE_HOME is not set; specify --cache-dir explicitly")?;
        Ok((config_base.join(ID), cache_base.join(ID)))
    }
}

/// Parses CLI arguments and environment variables fail-closed (`A38`, `A60`).
pub fn parse_args(
    args: &[String],
    get_env: &dyn Fn(&str) -> Option<String>,
) -> Result<Action, String> {
    let var = |name: &str| get_env(name).filter(|v| !v.trim().is_empty());
    let mut roots_raw: Vec<String> = Vec::new();
    let mut config_raw: Option<String> = None;
    let mut cache_raw: Option<String> = None;
    let mut writable_flag = false;
    let mut transport = Transport::Stdio;
    let mut saw_stdio = false;
    let mut saw_http = false;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "-h" | "--help" => return Ok(Action::Help),
            "-V" | "--version" => return Ok(Action::Version),
            "--writable" => {
                writable_flag = true;
                i += 1;
            }
            "--roots" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--roots requires a value (absolute path or PATH-separated list)")?;
                roots_raw.push(val.clone());
                i += 2;
            }
            "--config-dir" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--config-dir requires an absolute path")?;
                config_raw = Some(val.clone());
                i += 2;
            }
            "--cache-dir" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--cache-dir requires an absolute path")?;
                cache_raw = Some(val.clone());
                i += 2;
            }
            "--transport" => {
                let val = args.get(i + 1).ok_or("--transport requires a value")?;
                match val.as_str() {
                    "stdio" => {
                        saw_stdio = true;
                        transport = Transport::Stdio;
                    }
                    other => {
                        return Err(format!(
                            "--transport: unsupported value {other:?} (use \"stdio\" or --http <ip:port>)"
                        ));
                    }
                }
                i += 2;
            }
            "--http" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--http requires an address like 127.0.0.1:8765")?;
                let addr: SocketAddr = val.trim().parse().map_err(|_| {
                    format!("--http: {val:?} is not a valid ip:port socket address")
                })?;
                if addr.port() == 0 {
                    return Err("--http: port must be 1–65535".into());
                }
                saw_http = true;
                transport = Transport::Http(addr);
                i += 2;
            }
            other => {
                if let Some(val) = other.strip_prefix("--roots=") {
                    roots_raw.push(val.to_owned());
                } else if let Some(val) = other.strip_prefix("--config-dir=") {
                    config_raw = Some(val.to_owned());
                } else if let Some(val) = other.strip_prefix("--cache-dir=") {
                    cache_raw = Some(val.to_owned());
                } else if let Some(val) = other.strip_prefix("--http=") {
                    let addr: SocketAddr = val.trim().parse().map_err(|_| {
                        format!("--http: {val:?} is not a valid ip:port socket address")
                    })?;
                    if addr.port() == 0 {
                        return Err("--http: port must be 1–65535".into());
                    }
                    saw_http = true;
                    transport = Transport::Http(addr);
                } else if let Some(val) = other.strip_prefix("--transport=") {
                    if val != "stdio" {
                        return Err(format!("--transport: unsupported value {val:?}"));
                    }
                    saw_stdio = true;
                    transport = Transport::Stdio;
                } else {
                    return Err(format!("unknown argument {other:?} (try --help)"));
                }
                i += 1;
            }
        }
    }

    if saw_stdio && saw_http {
        return Err("choose either --transport stdio or --http <ip:port>, not both".into());
    }

    let roots = if !roots_raw.is_empty() {
        let mut all = Vec::new();
        for raw in &roots_raw {
            for r in parse_roots("--roots", raw)? {
                if !all.contains(&r) {
                    all.push(r);
                }
            }
        }
        all
    } else if let Some(env_roots) = var("PC_PHOTOS_ROOTS") {
        parse_roots("PC_PHOTOS_ROOTS", &env_roots)?
    } else {
        return Err(
            "missing photo roots: specify --roots <path> or set PC_PHOTOS_ROOTS (try --help)"
                .into(),
        );
    };

    let (config_dir, cache_dir) = match (
        config_raw.or_else(|| var("PC_CONFIG_DIR")),
        cache_raw.or_else(|| var("PC_CACHE_DIR")),
    ) {
        (Some(cfg), Some(cache)) => (
            validate_abs("--config-dir/PC_CONFIG_DIR", &cfg)?,
            validate_abs("--cache-dir/PC_CACHE_DIR", &cache)?,
        ),
        (Some(cfg), None) => {
            let cfg_dir = validate_abs("--config-dir/PC_CONFIG_DIR", &cfg)?;
            let cache_dir = cfg_dir.join("cache");
            (cfg_dir, cache_dir)
        }
        (None, Some(cache)) => {
            let (def_cfg, _) = default_app_dirs(get_env)?;
            (def_cfg, validate_abs("--cache-dir/PC_CACHE_DIR", &cache)?)
        }
        (None, None) => default_app_dirs(get_env)?,
    };

    // Enforce A38: config/cache folders must never overlap with photo roots (also via symlinks).
    for (name, dir) in [("--config-dir", &config_dir), ("--cache-dir", &cache_dir)] {
        if library::overlapping(&roots, std::slice::from_ref(dir)).is_some() {
            return Err(format!(
                "{name} overlaps with photo roots: settings and cache must lie outside photo folders"
            ));
        }
    }

    let writable = writable_flag || parse_bool("PC_WRITABLE", var("PC_WRITABLE"))?;

    Ok(Action::Run(McpConfig {
        roots,
        config_dir,
        cache_dir,
        writable,
        transport,
    }))
}

pub fn check_root_exists(roots: &[PathBuf]) -> Result<(), String> {
    for root in roots {
        if !Path::new(root).is_dir() {
            return Err("a configured photo root does not exist or is not a folder".into());
        }
    }
    Ok(())
}
