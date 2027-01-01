//! Bounded-parallelism batch export coordinator and short-lived download token registry (A56).
//!
//! All filesystem writes and cleanup are delegated to [`crate::export_writer`] so this module
//! never performs raw file writes (`write_guard.rs`).

use crate::error::{FsError, FsErrorCode};
use crate::export_writer::{self, ExportDownload, ProtectedOriginals, StoreZipWriter, TargetPlan};
use crate::folders::LinkGuard;
use crate::fs_atomic::is_hex_name;
use crate::image::budget::Budget;
use crate::listener::{Listener, lock};
use crate::model::{
    ExportDestination, ExportEvent, ExportFormat, ExportRequest, ExportStarted, PhotoFormat,
};
use crate::photo_registry::RegisteredEntry;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub type ExportListener = Arc<Listener<ExportEvent>>;

/// Lifetime of a generated `GET /export/<token>` download file.
pub const DOWNLOAD_TTL: Duration = Duration::from_secs(5 * 60);
/// Maximum pending download tokens kept in the cache directory at once.
pub const MAX_PENDING_DOWNLOADS: usize = 4;

struct StoredDownload {
    path: PathBuf,
    file_name: String,
    content_type: &'static str,
    expires_at: Instant,
}

#[derive(Clone)]
pub struct ExportHub {
    cache_dir: PathBuf,
    budget: Budget,
    downloads: Arc<Mutex<HashMap<String, StoredDownload>>>,
    active: Arc<AtomicUsize>,
    download_ttl: Duration,
}

/// All validated inputs needed to execute an export job on background threads.
pub struct ExportJob {
    pub request: ExportRequest,
    pub entries: Vec<RegisteredEntry>,
    pub protected: ProtectedOriginals,
    pub guard: LinkGuard,
    pub app_dirs: Vec<PathBuf>,
    pub restrict_folder_to_guard: bool,
}

struct ActiveGuard(Arc<AtomicUsize>);

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

enum DownloadSink {
    Single {
        token: String,
        ext: &'static str,
        content_type: &'static str,
        written: Option<(PathBuf, String)>,
    },
    Zip {
        token: String,
        writer: Option<StoreZipWriter>,
        file_name: String,
    },
}

impl DownloadSink {
    fn abort(&mut self) {
        match self {
            Self::Single { written, .. } => {
                if let Some((path, _)) = written.take() {
                    export_writer::remove_export_temp(&path);
                }
            }
            Self::Zip { writer, .. } => {
                // Dropping unfinished StoreZipWriter automatically removes its temp file.
                writer.take();
            }
        }
    }
}

struct Counters {
    done: usize,
    written: usize,
    skipped: usize,
    failed: usize,
}

impl ExportHub {
    pub fn new(cache_dir: PathBuf, budget: Budget) -> Self {
        Self::with_ttl(cache_dir, budget, DOWNLOAD_TTL)
    }

    pub fn with_ttl(cache_dir: PathBuf, budget: Budget, download_ttl: Duration) -> Self {
        Self {
            cache_dir,
            budget,
            downloads: Arc::new(Mutex::new(HashMap::new())),
            active: Arc::new(AtomicUsize::new(0)),
            download_ttl,
        }
    }

    pub fn is_idle(&self) -> bool {
        self.active.load(Ordering::SeqCst) == 0
    }

    pub fn budget(&self) -> &Budget {
        &self.budget
    }

    /// Cleans leftover temp export files on startup.
    pub fn tidy_up(&self) {
        self.purge_expired();
        if lock(&self.downloads).is_empty() {
            export_writer::prune_exports_dir(&self.cache_dir);
        }
    }

    /// Starts an already-validated export batch on a coordinator thread and returns immediately.
    pub fn start(
        &self,
        job: ExportJob,
        listener: ExportListener,
    ) -> Result<ExportStarted, FsError> {
        let total = job.entries.len();
        self.purge_expired();

        if total == 0 {
            listener.send(ExportEvent::Started { total: 0 });
            listener.send(ExportEvent::Done {
                written: 0,
                skipped: 0,
                failed: 0,
                duration_ms: 0,
                download_token: None,
            });
            return Ok(ExportStarted { total: 0 });
        }

        let hub = self.clone();
        self.active.fetch_add(1, Ordering::SeqCst);
        std::thread::Builder::new()
            .name("pc-export".into())
            .spawn(move || {
                let _active = ActiveGuard(hub.active.clone());
                hub.run(job, listener);
            })
            .map_err(|e| {
                self.active.fetch_sub(1, Ordering::SeqCst);
                FsError::new(
                    FsErrorCode::Io,
                    format!("could not start export thread: {e}"),
                    None,
                )
            })?;

        Ok(ExportStarted { total })
    }

    /// Consumes a one-time short-lived download token and opens its backing file for streaming.
    /// Expired or unknown tokens return [`FsErrorCode::NotFound`].
    pub fn take_download(&self, token: &str) -> Result<ExportDownload, FsError> {
        if !is_hex_name(token, 32) {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                "unknown export download token",
                None,
            ));
        }
        let now = Instant::now();
        let removed = {
            let mut map = lock(&self.downloads);
            purge_expired_locked(&mut map, now);
            map.remove(token)
        };
        let Some(entry) = removed else {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                "export download expired or not found",
                None,
            ));
        };
        if now >= entry.expires_at {
            export_writer::remove_export_temp(&entry.path);
            return Err(FsError::new(
                FsErrorCode::NotFound,
                "export download expired",
                None,
            ));
        }
        ExportDownload::open(entry.path, entry.file_name, entry.content_type)
    }

    fn register_download(
        &self,
        token: String,
        path: PathBuf,
        file_name: String,
        content_type: &'static str,
    ) {
        let now = Instant::now();
        let mut map = lock(&self.downloads);
        purge_expired_locked(&mut map, now);
        while map.len() >= MAX_PENDING_DOWNLOADS {
            let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, v)| v.expires_at)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(evicted) = map.remove(&oldest_key) {
                export_writer::remove_export_temp(&evicted.path);
            }
        }
        map.insert(
            token,
            StoredDownload {
                path,
                file_name,
                content_type,
                expires_at: now + self.download_ttl,
            },
        );
    }

    fn purge_expired(&self) {
        let mut map = lock(&self.downloads);
        purge_expired_locked(&mut map, Instant::now());
    }

    fn run(&self, job: ExportJob, listener: ExportListener) {
        let started_at = Instant::now();
        let total = job.entries.len();
        listener.send(ExportEvent::Started { total });

        let is_download = matches!(job.request.destination, ExportDestination::Download);
        let download_sink: Option<Mutex<DownloadSink>> = if is_download {
            let token = generate_token();
            if total == 1 {
                Some(Mutex::new(DownloadSink::Single {
                    token,
                    ext: job.request.format.ext(),
                    content_type: job.request.format.content_type(),
                    written: None,
                }))
            } else {
                match StoreZipWriter::create(&self.cache_dir, &token) {
                    Ok(writer) => Some(Mutex::new(DownloadSink::Zip {
                        token,
                        writer: Some(writer),
                        file_name: "photo-commander-export.zip".into(),
                    })),
                    Err(error) => {
                        listener.send(ExportEvent::FileFailed {
                            id: job.entries[0].id.clone(),
                            error,
                            done: total,
                            total,
                        });
                        listener.send(ExportEvent::Done {
                            written: 0,
                            skipped: 0,
                            failed: total,
                            duration_ms: started_at.elapsed().as_millis() as u64,
                            download_token: None,
                        });
                        return;
                    }
                }
            }
        } else {
            None
        };

        let has_raw = job.entries.iter().any(|e| e.format == PhotoFormat::Raw);
        let workers = worker_count(has_raw, total);
        let queue: Mutex<VecDeque<(usize, RegisteredEntry)>> =
            Mutex::new(job.entries.into_iter().enumerate().collect());
        let reserved_folder: Mutex<HashSet<(PathBuf, String)>> = Mutex::new(HashSet::new());
        let reserved_download: Mutex<HashSet<String>> = Mutex::new(HashSet::new());
        let counters = Mutex::new(Counters {
            done: 0,
            written: 0,
            skipped: 0,
            failed: 0,
        });
        let cancelled = AtomicBool::new(false);

        let request = &job.request;
        let protected = &job.protected;
        let guard = &job.guard;
        let app_dirs = &job.app_dirs;
        let restrict_folder = job.restrict_folder_to_guard;
        let budget = &self.budget;
        let cache_dir = &self.cache_dir;

        std::thread::scope(|scope| {
            for _ in 0..workers {
                let listener = listener.clone();
                let queue = &queue;
                let reserved_folder = &reserved_folder;
                let reserved_download = &reserved_download;
                let counters = &counters;
                let cancelled = &cancelled;
                let download_sink = download_sink.as_ref();

                scope.spawn(move || {
                    loop {
                        if !listener.is_alive() || cancelled.load(Ordering::Relaxed) {
                            cancelled.store(true, Ordering::Relaxed);
                            return;
                        }
                        let next = lock(queue).pop_front();
                        let Some((idx, entry)) = next else {
                            return;
                        };
                        if !listener.is_alive() {
                            cancelled.store(true, Ordering::Relaxed);
                            return;
                        }

                        let photo_name = entry
                            .path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("photo");
                        let variant_label = export_writer::variant_label_for(&entry, guard);
                        let base_stem = export_writer::render_output_stem(
                            photo_name,
                            entry.variant.as_deref(),
                            variant_label.as_deref(),
                            request.name_template.as_deref(),
                            idx,
                        );
                        let ext = request.format.ext();

                        // For folder exports, resolve & validate destination BEFORE expensive RAW
                        // development so `Skip` and `WouldOverwriteOriginal` resolve immediately.
                        let folder_plan = if !is_download {
                            match export_writer::plan_folder_target(
                                &entry.path,
                                &request.destination,
                                request.conflict,
                                &base_stem,
                                ext,
                                restrict_folder,
                                guard,
                                app_dirs,
                                protected,
                                reserved_folder,
                            ) {
                                Ok(TargetPlan::Skip { reason }) => {
                                    let done = {
                                        let mut c = lock(counters);
                                        c.done += 1;
                                        c.skipped += 1;
                                        c.done
                                    };
                                    listener.send(ExportEvent::FileSkipped {
                                        id: entry.id,
                                        reason,
                                        done,
                                        total,
                                    });
                                    continue;
                                }
                                Ok(plan @ TargetPlan::Write { .. }) => Some(plan),
                                Err(error) => {
                                    let done = {
                                        let mut c = lock(counters);
                                        c.done += 1;
                                        c.failed += 1;
                                        c.done
                                    };
                                    listener.send(ExportEvent::FileFailed {
                                        id: entry.id,
                                        error,
                                        done,
                                        total,
                                    });
                                    continue;
                                }
                            }
                        } else {
                            None
                        };

                        let alive = || listener.is_alive() && !cancelled.load(Ordering::Relaxed);
                        let rendered = match export_writer::render_photo(
                            &entry, request, guard, budget, &alive,
                        ) {
                            Ok(Some(r)) => r,
                            Ok(None) => {
                                cancelled.store(true, Ordering::Relaxed);
                                return;
                            }
                            Err(error) => {
                                let done = {
                                    let mut c = lock(counters);
                                    c.done += 1;
                                    c.failed += 1;
                                    c.done
                                };
                                listener.send(ExportEvent::FileFailed {
                                    id: entry.id,
                                    error,
                                    done,
                                    total,
                                });
                                continue;
                            }
                        };

                        if !alive() {
                            cancelled.store(true, Ordering::Relaxed);
                            return;
                        }

                        let write_res: Result<String, FsError> = if let Some(sink_mtx) =
                            download_sink
                        {
                            let entry_name = export_writer::reserve_download_name(
                                &base_stem,
                                ext,
                                reserved_download,
                            );
                            match entry_name {
                                Ok(out_name) => {
                                    let mut sink = lock(sink_mtx);
                                    match &mut *sink {
                                        DownloadSink::Single {
                                            token,
                                            ext,
                                            written,
                                            ..
                                        } => export_writer::write_download_file(
                                            cache_dir,
                                            token,
                                            ext,
                                            &rendered.bytes,
                                        )
                                        .map(|path| {
                                            *written = Some((path, out_name.clone()));
                                            out_name
                                        }),
                                        DownloadSink::Zip { writer, .. } => match writer.as_mut() {
                                            Some(zw) => zw
                                                .add_entry(&out_name, &rendered.bytes)
                                                .map(|()| out_name),
                                            None => Err(FsError::new(
                                                FsErrorCode::Io,
                                                "download archive closed",
                                                None,
                                            )),
                                        },
                                    }
                                }
                                Err(e) => Err(e),
                            }
                        } else if let Some(TargetPlan::Write {
                            target_dir,
                            target_path,
                            output_name,
                            restrict_to_guard,
                        }) = folder_plan
                        {
                            export_writer::write_export_file(
                                &target_dir,
                                &target_path,
                                &entry.path,
                                &rendered.bytes,
                                restrict_to_guard,
                                guard,
                                protected,
                            )
                            .map(|()| output_name)
                        } else {
                            continue;
                        };

                        match write_res {
                            Ok(output_name) => {
                                let done = {
                                    let mut c = lock(counters);
                                    c.done += 1;
                                    c.written += 1;
                                    c.done
                                };
                                listener.send(ExportEvent::FileDone {
                                    id: entry.id,
                                    output_name,
                                    done,
                                    total,
                                });
                            }
                            Err(error) => {
                                let done = {
                                    let mut c = lock(counters);
                                    c.done += 1;
                                    c.failed += 1;
                                    c.done
                                };
                                listener.send(ExportEvent::FileFailed {
                                    id: entry.id,
                                    error,
                                    done,
                                    total,
                                });
                            }
                        }
                    }
                });
            }
        });

        let c = lock(&counters);
        let was_cancelled = cancelled.load(Ordering::Relaxed) || !listener.is_alive();
        if was_cancelled {
            if let Some(sink_mtx) = download_sink {
                lock(&sink_mtx).abort();
            }
            listener.send(ExportEvent::Cancelled { written: c.written });
            return;
        }

        let download_token = if let Some(sink_mtx) = download_sink {
            let mut sink = lock(&sink_mtx);
            if c.written == 0 {
                sink.abort();
                None
            } else {
                match &mut *sink {
                    DownloadSink::Single {
                        token,
                        content_type,
                        written,
                        ..
                    } => written.take().map(|(path, file_name)| {
                        self.register_download(token.clone(), path, file_name, content_type);
                        token.clone()
                    }),
                    DownloadSink::Zip {
                        token,
                        writer,
                        file_name,
                    } => match writer.take().map(StoreZipWriter::finish) {
                        Some(Ok(path)) => {
                            self.register_download(
                                token.clone(),
                                path,
                                file_name.clone(),
                                "application/zip",
                            );
                            Some(token.clone())
                        }
                        _ => None,
                    },
                }
            }
        } else {
            None
        };

        listener.send(ExportEvent::Done {
            written: c.written,
            skipped: c.skipped,
            failed: c.failed,
            duration_ms: started_at.elapsed().as_millis() as u64,
            download_token,
        });
    }
}

/// Validates request parameters that don't depend on registry lookup.
pub fn validate_request_params(req: &ExportRequest) -> Result<(), FsError> {
    let bad = |msg: &str| FsError::new(FsErrorCode::InvalidSettings, msg, None);
    if matches!(req.format, ExportFormat::Jpeg | ExportFormat::Webp)
        && !(60..=100).contains(&req.quality)
    {
        return Err(bad("export quality must be between 60 and 100"));
    }
    if req.quality > 100 {
        return Err(bad("export quality must be at most 100"));
    }
    if let Some(depth) = req.bit_depth
        && depth != 8
        && depth != 16
    {
        return Err(bad("export bitDepth must be 8 or 16"));
    }
    if let Some(side) = req.max_side
        && (side == 0 || side > crate::image::decode::MAX_SIDE)
    {
        return Err(bad("export maxSide out of range"));
    }
    if let Some(tpl) = req.name_template.as_deref() {
        export_writer::validate_name_template(tpl)?;
    }
    if let Some(s) = req.output_sharpen
        && (!s.is_finite() || !(0.0..=100.0).contains(&s))
    {
        return Err(bad("export outputSharpen must be finite in 0..=100"));
    }
    if let Some(wm) = req.watermark.as_ref() {
        let _ = crate::image::watermark::validate_watermark(wm)?;
    }
    Ok(())
}

fn worker_count(has_raw: bool, total: usize) -> usize {
    let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
    let limit = if has_raw {
        (cores / 2).clamp(1, 2)
    } else {
        cores.clamp(1, 4)
    };
    limit.min(total.max(1))
}

fn purge_expired_locked(map: &mut HashMap<String, StoredDownload>, now: Instant) {
    let expired: Vec<String> = map
        .iter()
        .filter(|(_, v)| now >= v.expires_at)
        .map(|(k, _)| k.clone())
        .collect();
    for key in expired {
        if let Some(entry) = map.remove(&key) {
            export_writer::remove_export_temp(&entry.path);
        }
    }
}

fn generate_token() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0u128, |d| d.as_nanos());
    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(format!("{:?}", Instant::now()).as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg;
    use crate::model::{ConflictPolicy, ExportColorSpace};
    use crate::scan;
    use std::fs;
    use std::path::Path;
    use std::sync::mpsc;

    fn make_entries(dir: &Path, names: &[&str]) -> Vec<RegisteredEntry> {
        let bytes = testimg::jpeg(&testimg::motif(64, 48), None, None);
        names
            .iter()
            .map(|name| {
                let p = dir.join(name);
                fs::write(&p, &bytes).unwrap();
                let id = scan::photo_id(&p);
                RegisteredEntry {
                    source_id: id.clone(),
                    id,
                    variant: None,
                    path: p,
                    rel: (*name).into(),
                    format: PhotoFormat::Jpeg,
                    size: bytes.len() as u64,
                    modified_ms: None,
                }
            })
            .collect()
    }

    fn collect_events(
        hub: &ExportHub,
        job: ExportJob,
        cancel_after: Option<usize>,
    ) -> Vec<ExportEvent> {
        let (tx, rx) = mpsc::channel();
        let alive = Arc::new(AtomicBool::new(true));
        let seen = Arc::new(AtomicUsize::new(0));
        let alive_sink = alive.clone();
        let alive_check = alive.clone();
        let listener = Listener::new(
            move |e: ExportEvent| {
                if let Some(limit) = cancel_after
                    && matches!(e, ExportEvent::FileDone { .. })
                    && seen.fetch_add(1, Ordering::SeqCst) + 1 >= limit
                {
                    alive_sink.store(false, Ordering::SeqCst);
                }
                let _ = tx.send(e);
            },
            move || alive_check.load(Ordering::SeqCst),
        );
        hub.start(job, listener).unwrap();
        let mut events = Vec::new();
        while let Ok(e) = rx.recv_timeout(Duration::from_secs(30)) {
            events.push(e);
        }
        events
    }

    #[test]
    fn mid_batch_cancellation_stops_cleanly_and_leaves_no_temp_files() {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let lib = base.join("lib");
        let cache = base.join("cache");
        fs::create_dir(&lib).unwrap();
        let names: Vec<String> = (0..12).map(|i| format!("img_{i:02}.jpg")).collect();
        let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let entries = make_entries(&lib, &name_refs);
        let guard = LinkGuard::new(vec![lib.clone()]);
        let protected = ProtectedOriginals::from_paths(entries.iter().map(|e| &e.path));

        // Cancel mid-batch in Download (ZIP) mode -> temp ZIP must be cleaned up!
        let hub = ExportHub::new(cache.clone(), Budget::new(128 << 20));
        let job = ExportJob {
            request: ExportRequest {
                scan_id: "0123456789abcdef".into(),
                photo_ids: entries.iter().map(|e| e.id.clone()).collect(),
                format: ExportFormat::Jpeg,
                quality: 85,
                bit_depth: None,
                max_side: None,
                color_space: ExportColorSpace::Srgb,
                keep_exif: false,
                destination: ExportDestination::Download,
                conflict: ConflictPolicy::Unique,
                name_template: None,
                output_sharpen: None,
                watermark: None,
            },
            entries: entries.clone(),
            protected,
            guard: guard.clone(),
            app_dirs: vec![cache.clone()],
            restrict_folder_to_guard: true,
        };
        let events = collect_events(&hub, job, Some(1));
        assert!(
            matches!(events.last(), Some(ExportEvent::Cancelled { .. })),
            "expected Cancelled, got {:?}",
            events.last()
        );
        let exports_dir = export_writer::exports_dir(&cache);
        if exports_dir.is_dir() {
            assert_eq!(
                fs::read_dir(&exports_dir).unwrap().count(),
                0,
                "no leftover temp ZIP files after cancel"
            );
        }

        // Cancel mid-batch in Subfolder mode -> no `.tmp-` files left in target folder!
        let protected2 = ProtectedOriginals::from_paths(entries.iter().map(|e| &e.path));
        let job2 = ExportJob {
            request: ExportRequest {
                scan_id: "0123456789abcdef".into(),
                photo_ids: entries.iter().map(|e| e.id.clone()).collect(),
                format: ExportFormat::Jpeg,
                quality: 85,
                bit_depth: None,
                max_side: None,
                color_space: ExportColorSpace::Srgb,
                keep_exif: false,
                destination: ExportDestination::Subfolder { name: "out".into() },
                conflict: ConflictPolicy::Unique,
                name_template: None,
                output_sharpen: None,
                watermark: None,
            },
            entries,
            protected: protected2,
            guard,
            app_dirs: vec![cache],
            restrict_folder_to_guard: true,
        };
        let events2 = collect_events(&hub, job2, Some(1));
        assert!(matches!(
            events2.last(),
            Some(ExportEvent::Cancelled { .. })
        ));
        let out_dir = lib.join("out");
        if out_dir.is_dir() {
            for e in fs::read_dir(&out_dir).unwrap() {
                let name = e.unwrap().file_name().to_string_lossy().into_owned();
                assert!(!name.contains(".tmp-"), "leftover temp file {name}");
            }
        }
    }

    #[test]
    fn download_tokens_serve_single_and_zip_and_expire() {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let lib = base.join("lib");
        let cache = base.join("cache");
        fs::create_dir(&lib).unwrap();
        let entries = make_entries(&lib, &["a.jpg", "b.jpg"]);
        let guard = LinkGuard::new(vec![lib.clone()]);

        // 1-file download -> single JPEG
        let hub = ExportHub::new(cache.clone(), Budget::new(128 << 20));
        let job1 = ExportJob {
            request: ExportRequest {
                scan_id: "0123456789abcdef".into(),
                photo_ids: vec![entries[0].id.clone()],
                format: ExportFormat::Jpeg,
                quality: 90,
                bit_depth: None,
                max_side: None,
                color_space: ExportColorSpace::Srgb,
                keep_exif: false,
                destination: ExportDestination::Download,
                conflict: ConflictPolicy::Unique,
                name_template: None,
                output_sharpen: None,
                watermark: None,
            },
            entries: vec![entries[0].clone()],
            protected: ProtectedOriginals::from_paths([&entries[0].path]),
            guard: guard.clone(),
            app_dirs: vec![cache.clone()],
            restrict_folder_to_guard: true,
        };
        let evs1 = collect_events(&hub, job1, None);
        let Some(ExportEvent::Done {
            written: 1,
            download_token: Some(tok1),
            ..
        }) = evs1.last().cloned()
        else {
            panic!("expected single download token: {evs1:?}");
        };
        let dl1 = hub.take_download(&tok1).unwrap();
        assert_eq!(dl1.file_name, "a.jpg");
        assert_eq!(dl1.content_type, "image/jpeg");
        let bytes1 = dl1.read_all().unwrap();
        assert_eq!(
            craft_image_codecs::decode(&bytes1).unwrap().dimensions(),
            (64, 48)
        );
        // One-time token: second fetch returns NotFound
        assert_eq!(
            hub.take_download(&tok1).unwrap_err().code,
            FsErrorCode::NotFound
        );
        drop(dl1);
        assert_eq!(
            fs::read_dir(export_writer::exports_dir(&cache))
                .unwrap()
                .count(),
            0,
            "backing file cleaned up on drop"
        );

        // 2-file download -> Store-ZIP
        let job2 = ExportJob {
            request: ExportRequest {
                scan_id: "0123456789abcdef".into(),
                photo_ids: entries.iter().map(|e| e.id.clone()).collect(),
                format: ExportFormat::Png,
                quality: 90,
                bit_depth: Some(8),
                max_side: None,
                color_space: ExportColorSpace::Srgb,
                keep_exif: false,
                destination: ExportDestination::Download,
                conflict: ConflictPolicy::Unique,
                name_template: None,
                output_sharpen: None,
                watermark: None,
            },
            entries: entries.clone(),
            protected: ProtectedOriginals::from_paths(entries.iter().map(|e| &e.path)),
            guard: guard.clone(),
            app_dirs: vec![cache.clone()],
            restrict_folder_to_guard: true,
        };
        let evs2 = collect_events(&hub, job2, None);
        let Some(ExportEvent::Done {
            written: 2,
            download_token: Some(tok2),
            ..
        }) = evs2.last().cloned()
        else {
            panic!("expected zip download token: {evs2:?}");
        };
        let dl2 = hub.take_download(&tok2).unwrap();
        assert_eq!(dl2.content_type, "application/zip");
        assert!(dl2.file_name.ends_with(".zip"));
        let zip_bytes = dl2.read_all().unwrap();
        assert!(zip_bytes.starts_with(b"PK\x03\x04"));
        drop(dl2);

        // Unknown / malformed token -> NotFound
        assert_eq!(
            hub.take_download("not-a-valid-token").unwrap_err().code,
            FsErrorCode::NotFound
        );
        assert_eq!(
            hub.take_download(&"0".repeat(32)).unwrap_err().code,
            FsErrorCode::NotFound
        );

        // Expired token -> NotFound and backing file cleaned up
        let short_hub = ExportHub::with_ttl(
            cache.clone(),
            Budget::new(64 << 20),
            Duration::from_millis(10),
        );
        let job3 = ExportJob {
            request: ExportRequest {
                scan_id: "0123456789abcdef".into(),
                photo_ids: vec![entries[0].id.clone()],
                format: ExportFormat::Jpeg,
                quality: 90,
                bit_depth: None,
                max_side: None,
                color_space: ExportColorSpace::Srgb,
                keep_exif: false,
                destination: ExportDestination::Download,
                conflict: ConflictPolicy::Unique,
                name_template: None,
                output_sharpen: None,
                watermark: None,
            },
            entries: vec![entries[0].clone()],
            protected: ProtectedOriginals::from_paths([&entries[0].path]),
            guard,
            app_dirs: vec![cache.clone()],
            restrict_folder_to_guard: true,
        };
        let evs3 = collect_events(&short_hub, job3, None);
        let Some(ExportEvent::Done {
            download_token: Some(tok3),
            ..
        }) = evs3.last().cloned()
        else {
            panic!("expected token: {evs3:?}");
        };
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(
            short_hub.take_download(&tok3).unwrap_err().code,
            FsErrorCode::NotFound
        );
        assert_eq!(
            fs::read_dir(export_writer::exports_dir(&cache))
                .unwrap()
                .count(),
            0
        );
    }
}
