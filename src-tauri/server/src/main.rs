//! Photo Commander without a window (A2): the photo viewer as an HTTP server for a NAS – one
//! container, one process. The same Rust core as the desktop app (`pc_lib`, built without its
//! `desktop` feature: no Tauri, no WebKit) behind HTTP instead of Tauri's IPC, the same Angular
//! frontend in a browser.
//!
//! - [`config`]  the settings from the environment (`PC_*`), checked strictly
//! - [`server`]  state, routes, the accept loop with limits and a clean stop
//! - [`guard`]   who may talk to the server: host names, password, same origin; answer headers
//! - [`api`]     `POST /api/<command>` – the commands of the app, thin around `AppCore`
//! - [`events`]  the events of a command as the answer stream of its request
//! - [`images`]  thumbnails, photos, downloads – by id, never by path
//! - [`web`]     the built frontend
//!
//! Rules as in the desktop app: blocking work only on blocking threads, no logic in this host,
//! no shell, no external programs, nothing is written into the photo folders. The log names no
//! file and no folder: whose photos lie where is nobody's business who reads it.
//!
//! From comic-commander-tauri `server/` (MIT, same author).

mod api;
mod config;
mod events;
mod guard;
mod images;
mod proofing;
mod server;
mod web;

use config::{AllowedHosts, Config};
use pc_lib::fs_atomic::ensure_writable;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

const HELP: &str = "\
Photo Commander server – the read-only photo viewer for a NAS (Docker, Unraid)

Usage: photo-commander-server [--healthcheck | --version | --help]

Settings come from the environment:
  PC_CONFIG_DIR      folder for the settings (required)
  PC_CACHE_DIR       folder for thumbnails, scaled photos and folder lists
                     (default: <PC_CONFIG_DIR>/cache)
  PC_PHOTOS_ROOTS    the photo folders, separated like PATH; only read, and never above or
                     below the two folders before
                     (required unless the server listens on 127.0.0.1)
  PC_BIND, PC_PORT   address and port to listen on (default: 127.0.0.1, 8080)
  PC_WEB_DIR         the built frontend (default: web/ next to the program)
  PC_PASSWORD        ask for this password (HTTP Basic, any user name)
  PC_ALLOWED_HOSTS   further host names to answer to (a reverse proxy's domain), * = any
  PC_WRITABLE            allow writing JSON sidecars and folder exports (true/false, default: false)
  PC_MCP_ENABLED         expose MCP Streamable HTTP endpoint at POST /mcp (true/false, default: false)
  PC_PROOFING            enable isolated client proofing view at /proofing (true/false, default: false)
  PC_PROOFING_PASSWORD   required HTTP Basic password when PC_PROOFING=true (fail closed)
  PC_PROOFING_WATERMARK  optional text watermark burned onto proofing previews (max 80 chars)
  PC_PROOFING_ROOTS      optional subset of PC_PHOTOS_ROOTS visible in proofing mode
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None => run(),
        Some("--healthcheck") => healthcheck(),
        Some("--version" | "-V") => {
            println!("{} server {}", server::NAME, server::VERSION);
            ExitCode::SUCCESS
        }
        Some("--help" | "-h") => {
            print!("{HELP}");
            ExitCode::SUCCESS
        }
        Some(other) => {
            eprintln!("unknown argument {other:?}\n\n{HELP}");
            ExitCode::from(2)
        }
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Everything that can be wrong is found out before the server listens, not when the first
/// thumbnail fails.
fn prepare() -> Result<Config, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let config = Config::from_env(&env, exe_dir.as_deref())?;
    for (what, dir) in [
        ("settings (PC_CONFIG_DIR)", &config.config_dir),
        ("cache (PC_CACHE_DIR)", &config.cache_dir),
    ] {
        ensure_writable(dir).map_err(|e| {
            format!(
                "the folder of the {what} cannot be written ({}) – check the mapping and its owner (PUID/PGID)",
                e.kind()
            )
        })?;
    }
    if !config.web_dir.join("index.html").is_file() {
        return Err("no frontend: there is no index.html in PC_WEB_DIR".into());
    }
    Ok(config)
}

fn run() -> ExitCode {
    let config = match prepare() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Photo Commander cannot start: {e}");
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("Photo Commander cannot start: {e}");
            return ExitCode::FAILURE;
        }
    };
    let code = runtime.block_on(async move {
        let addr = SocketAddr::new(config.bind, config.port);
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("Photo Commander cannot start: cannot listen on {addr} ({e})");
                return ExitCode::FAILURE;
            }
        };
        for line in announcement(&config, addr) {
            println!("{line}");
        }
        let server = server::Server::new(config);
        let core = server.core.clone();
        std::thread::spawn(move || core.tidy_up());
        server::serve(listener, server::router(server), stop_signal()).await;
        println!("stopped");
        ExitCode::SUCCESS
    });
    // threads still at work (a scan, a thumbnail) are not waited for: every file is written
    // atomically
    runtime.shutdown_background();
    code
}

/// What the log says at the start.
fn announcement(config: &Config, addr: SocketAddr) -> Vec<String> {
    let mut lines = vec![
        format!("{} server {}", server::NAME, server::VERSION),
        format!("  listening on http://{addr}"),
    ];
    let roots = &config.photos_roots;
    let mode = if config.writable {
        "writable (sidecars)"
    } else {
        "read only"
    };
    lines.push(match roots.len() {
        0 => "  photos:   none – set PC_PHOTOS_ROOTS to the photo folders".into(),
        1 => format!("  photos:   1 folder, {mode}"),
        n => format!("  photos:   {n} folders, {mode}"),
    });
    for (i, _) in roots.iter().enumerate().filter(|(_, r)| !r.is_dir()) {
        lines.push(format!(
            "  warning:  folder {} of PC_PHOTOS_ROOTS is not there – is it mapped?",
            i + 1
        ));
    }
    let password = if config.password.is_some() {
        "on"
    } else {
        "off"
    };
    lines.push(format!("  password: {password}"));
    lines.push(format!(
        "  proofing: {}",
        if config.proofing { "on" } else { "off" }
    ));
    lines.push(match &config.allowed_hosts {
        AllowedHosts::Any => "  hosts:    any (PC_ALLOWED_HOSTS=*)".into(),
        AllowedHosts::Private(extra) if extra.is_empty() => {
            "  hosts:    addresses and local names".into()
        }
        AllowedHosts::Private(extra) => {
            format!("  hosts:    addresses, local names, {}", extra.join(", "))
        }
    });
    lines
}

/// Resolves on SIGTERM (`docker stop`) or Ctrl+C.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// `--healthcheck` (the container's `HEALTHCHECK`): asks the running server for
/// `/api/health` – the image needs no curl for it.
fn healthcheck() -> ExitCode {
    let port = env("PC_PORT")
        .and_then(|p| p.trim().parse::<u16>().ok())
        .unwrap_or(config::DEFAULT_PORT);
    // a server that listens on every address is asked on loopback
    let ip = env("PC_BIND")
        .and_then(|b| b.trim().parse::<IpAddr>().ok())
        .map(|ip| match ip {
            IpAddr::V4(v4) if v4.is_unspecified() => IpAddr::from([127, 0, 0, 1]),
            IpAddr::V6(v6) if v6.is_unspecified() => IpAddr::from([0, 0, 0, 0, 0, 0, 0, 1]),
            ip => ip,
        })
        .unwrap_or_else(|| IpAddr::from([127, 0, 0, 1]));
    let timeout = Duration::from_secs(3);
    let answer = (|| -> std::io::Result<String> {
        let mut stream = TcpStream::connect_timeout(&SocketAddr::new(ip, port), timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        stream.write_all(
            b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )?;
        let mut head = [0u8; 64];
        let n = stream.read(&mut head)?;
        Ok(String::from_utf8_lossy(&head[..n]).into_owned())
    })();
    match answer {
        Ok(a) if a.starts_with("HTTP/1.1 200") => ExitCode::SUCCESS,
        Ok(a) => {
            eprintln!("unhealthy: {}", a.lines().next().unwrap_or_default());
            ExitCode::FAILURE
        }
        Err(e) => {
            eprintln!("unhealthy: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_message_names_no_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = server::testing::config(tmp.path());
        config.photos_roots = vec![
            tmp.path().to_path_buf(),
            tmp.path().join("Familie Beispiel"),
        ];
        config.password = Some("geheim".into());
        let text = announcement(&config, SocketAddr::from(([127, 0, 0, 1], 8080))).join("\n");
        assert!(text.contains("folder 2 of PC_PHOTOS_ROOTS"), "{text}");
        let base = tmp.path().to_str().unwrap();
        for secret in [base, "Beispiel", "geheim"] {
            assert!(!text.contains(secret), "{text}");
        }
    }
}
