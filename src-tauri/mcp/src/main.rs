//! Binary entry point for `photo-commander-mcp` (`A59`, `A60`).
//!
//! Writes JSON-RPC replies ONLY to stdout (in `stdio` mode); diagnostics go exclusively to stderr
//! and never include user photo filenames.

use pc_lib::app::{AppCore, Dirs, Options};
use pc_lib::library::Roots;
use pc_mcp::config::{Action, HELP_TEXT, Transport, VERSION, check_root_exists, parse_args};
use pc_mcp::http;
use pc_mcp::protocol::{McpHandler, serve_stdio};
use std::process::ExitCode;
use tokio::io::BufReader;
use tokio::net::TcpListener;

const MAX_SCANS: usize = 32;

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cfg = match parse_args(&args, &|k| std::env::var(k).ok()) {
        Ok(Action::Help) => {
            eprint!("{HELP_TEXT}");
            return ExitCode::SUCCESS;
        }
        Ok(Action::Version) => {
            println!("photo-commander-mcp {VERSION}");
            return ExitCode::SUCCESS;
        }
        Ok(Action::Run(cfg)) => cfg,
        Err(msg) => {
            eprintln!("photo-commander-mcp: {msg}");
            return ExitCode::from(2);
        }
    };

    if let Err(msg) = check_root_exists(&cfg.roots) {
        eprintln!("photo-commander-mcp: {msg}");
        return ExitCode::from(2);
    }

    let core = AppCore::new(
        Dirs {
            config: cfg.config_dir.clone(),
            cache: cfg.cache_dir.clone(),
        },
        Options {
            roots: Roots::Fixed(cfg.roots.clone()),
            max_scans: MAX_SCANS,
            writable: cfg.writable,
        },
    );
    let tidy = core.clone();
    tokio::task::spawn_blocking(move || tidy.tidy_up());

    let handler = McpHandler::new(core);
    let mode = if cfg.writable {
        "writable"
    } else {
        "read-only"
    };

    match cfg.transport {
        Transport::Stdio => {
            eprintln!(
                "photo-commander-mcp {VERSION} ({mode}, {} root(s)) ready on stdio",
                cfg.roots.len()
            );
            let stdin = BufReader::new(tokio::io::stdin());
            let stdout = tokio::io::stdout();
            if let Err(e) = serve_stdio(handler, stdin, stdout).await {
                eprintln!("photo-commander-mcp: stdio error: {e}");
                return ExitCode::FAILURE;
            }
        }
        Transport::Http(addr) => {
            let listener = match TcpListener::bind(addr).await {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("photo-commander-mcp: cannot listen on {addr}: {e}");
                    return ExitCode::FAILURE;
                }
            };
            eprintln!(
                "photo-commander-mcp {VERSION} ({mode}, {} root(s)) listening on http://{addr}/mcp",
                cfg.roots.len()
            );
            http::serve(listener, handler, shutdown_signal()).await;
        }
    }

    ExitCode::SUCCESS
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}
