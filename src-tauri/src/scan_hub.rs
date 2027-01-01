//! Running scans (A11): at most one per target (folder + with or without everything below); who
//! opens the same target joins the running one. Every scan has a thread of its own – never the
//! async runtime –, at most [`MAX_PARALLEL`] walk at once. **A scan ends when its last listener
//! leaves**: clicking through many folders must not keep a NAS busy.
//!
//! The events of one listener:
//! - with a cache:  `cached` → `cachedMore`* → `started{firstScan:false}` → `progress`* →
//!   `diff`* → `counts`* → `done`
//! - without cache: `started{firstScan:true}` → (`batch` | `progress`)* → `counts`* → `done`
//! - errors:        … → `failed{cacheKept}` | `cancelled`
//!
//! What is listed goes into the [`PhotoRegistry`] before anybody hears of it: an image can be
//! asked for as soon as its photo is known.
//!
//! From comic-commander-tauri `scan_hub.rs` (MIT, same author).

use crate::counts::Counts;
use crate::error::{FsError, FsErrorCode};
use crate::folders::LinkGuard;
use crate::listener::{ALIVE_INTERVAL, Listener, Slots, lock};
use crate::model::{FolderCount, ItemState, PhotoEntry, ScanEvent, ScanStats};
use crate::paths;
use crate::photo_registry::PhotoRegistry;
use crate::scan::{self, FoundSidecar, WalkEvent, WalkOptions};
use crate::scan_cache::{self, CachedSidecar, Diff, ScanCache};
use crate::sidecar::{self, FolderIndex, SidecarKind};
use crate::sidecar_store;
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_PARALLEL: usize = 4;
/// Photos (or numbers) in one event at most: a message of many megabytes blocks a WebView for
/// minutes, and every later one waits behind it.
pub const MESSAGE_PHOTOS: usize = 2000;
pub const BATCH_INTERVAL: Duration = Duration::from_millis(50);
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

pub type ScanListener = Arc<Listener<ScanEvent>>;

/// What is scanned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub folder: PathBuf,
    pub recursive: bool,
}

struct Running {
    listeners: Vec<ScanListener>,
    /// Nobody listened any more: the walk is about to stop.
    cancelled: bool,
    /// Openers that came after that: they get a new scan when this one is gone.
    queued: Vec<ScanListener>,
    /// What the scan started from, once it is read (`Some(None)`: there is no cache).
    base: Option<Option<Arc<ScanCache>>>,
    /// Photos already sent in batches (first scan) – a late listener gets them at once.
    sent: Vec<PhotoEntry>,
}

impl Running {
    fn new(listeners: Vec<ScanListener>) -> Self {
        Self {
            listeners,
            cancelled: false,
            queued: Vec::new(),
            base: None,
            sent: Vec::new(),
        }
    }
}

struct Inner {
    cache_dir: PathBuf,
    guard: LinkGuard,
    registry: Arc<PhotoRegistry>,
    counts: Arc<Counts>,
    running: Mutex<HashMap<String, Running>>,
    slots: Slots,
    dir_delay: Duration,
    walks: AtomicUsize,
    /// Scan threads alive (also while they deliver their last events).
    threads: AtomicUsize,
}

#[derive(Clone)]
pub struct ScanHub {
    inner: Arc<Inner>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

impl ScanHub {
    pub fn new(
        cache_dir: PathBuf,
        guard: LinkGuard,
        registry: Arc<PhotoRegistry>,
        counts: Arc<Counts>,
    ) -> Self {
        Self::with_options(
            cache_dir,
            guard,
            registry,
            counts,
            MAX_PARALLEL,
            Duration::ZERO,
        )
    }

    /// `dir_delay` slows every folder down – only for tests of concurrent scans.
    fn with_options(
        cache_dir: PathBuf,
        guard: LinkGuard,
        registry: Arc<PhotoRegistry>,
        counts: Arc<Counts>,
        max_parallel: usize,
        dir_delay: Duration,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                cache_dir,
                guard,
                registry,
                counts,
                running: Mutex::default(),
                slots: Slots::new(max_parallel),
                dir_delay,
                walks: AtomicUsize::new(0),
                threads: AtomicUsize::new(0),
            }),
        }
    }

    /// Starts a scan or joins the running one; returns the scan id. Reads no file itself.
    pub fn open(&self, target: Target, listener: ScanListener) -> String {
        let inner = &self.inner;
        let id = scan::scan_id(&target.folder, target.recursive);
        let is_new = inner.registry.open(&id, target.folder.clone());
        // live events wait until the listener has what the others had already
        let _gate = listener.hold();
        let mut map = lock(&inner.running);
        if let Some(run) = map.get_mut(&id) {
            if run.cancelled {
                run.queued.push(listener.clone());
                return id;
            }
            run.listeners.push(listener.clone());
            let so_far = run.base.clone().map(|base| (base, run.sent.clone()));
            drop(map);
            // before the cache is read there is nothing to catch up on
            if let Some((base, sent)) = so_far {
                if is_new {
                    if let Some(c) = &base {
                        inner.registry.add(&id, &c.photos);
                    }
                    inner.registry.add(&id, &sent);
                }
                for e in opening_events(base.as_deref()) {
                    listener.deliver(e);
                }
                for part in sent.chunks(MESSAGE_PHOTOS) {
                    listener.deliver(ScanEvent::Batch {
                        photos: part.to_vec(),
                    });
                }
            }
            return id;
        }
        map.insert(id.clone(), Running::new(vec![listener.clone()]));
        drop(map);
        inner.threads.fetch_add(1, Ordering::SeqCst);
        let (inner, key) = (inner.clone(), id.clone());
        std::thread::spawn(move || {
            while inner.run(&key, &target) {}
            inner.threads.fetch_sub(1, Ordering::SeqCst);
        });
        id
    }

    /// No scan registered and no scan thread still delivering events.
    pub fn is_idle(&self) -> bool {
        lock(&self.inner.running).is_empty() && self.inner.threads.load(Ordering::SeqCst) == 0
    }

    /// Number of walks started so far.
    pub fn walks(&self) -> usize {
        self.inner.walks.load(Ordering::Relaxed)
    }
}

impl Inner {
    /// One scan from cache to `done`. `true`: somebody came while it was given up – once more.
    fn run(&self, key: &str, target: &Target) -> bool {
        let base =
            scan_cache::read(&self.cache_dir, &target.folder, target.recursive).map(Arc::new);
        if let Some(c) = &base {
            self.registry.add(key, &c.photos);
        }
        let first: Vec<ScanListener> = {
            let mut map = lock(&self.running);
            let Some(run) = map.get_mut(key) else {
                return false;
            };
            // who joins from here on is told by `open`
            run.base = Some(base.clone());
            run.listeners.clone()
        };
        let opening = opening_events(base.as_deref());
        for l in &first {
            for e in &opening {
                l.send(e.clone());
            }
        }
        drop(opening);

        let finals = match self.slots.take(|| self.abandoned(key)) {
            None => vec![ScanEvent::Cancelled],
            Some(_slot) => {
                self.walks.fetch_add(1, Ordering::Relaxed);
                // a panic must not keep the slot and the entry forever
                catch_unwind(AssertUnwindSafe(|| {
                    self.scan_once(key, target, base.as_deref())
                }))
                .unwrap_or_else(|_| {
                    vec![ScanEvent::Failed {
                        error: FsError::new(FsErrorCode::Io, "scan failed", None),
                        cache_kept: base.is_some(),
                    }]
                })
            }
        };

        let (listeners, again) = {
            let mut map = lock(&self.running);
            let Some(run) = map.remove(key) else {
                return false;
            };
            let again = !run.queued.is_empty();
            if again {
                map.insert(key.to_owned(), Running::new(run.queued));
            }
            (run.listeners, again)
        };
        for l in &listeners {
            for e in &finals {
                l.send(e.clone());
            }
        }
        again
    }

    /// Nobody listens any more. Once `true`, it stays so for this scan: later openers queue.
    fn abandoned(&self, key: &str) -> bool {
        let mut map = lock(&self.running);
        let Some(run) = map.get_mut(key) else {
            return true;
        };
        run.listeners.retain(|l| l.is_alive());
        run.cancelled |= run.listeners.is_empty();
        run.cancelled
    }

    /// Sends `event` to everybody who listens now.
    fn broadcast(&self, key: &str, event: ScanEvent) {
        let listeners = {
            let mut map = lock(&self.running);
            let Some(run) = map.get_mut(key) else { return };
            if let ScanEvent::Batch { photos } = &event {
                run.sent.extend_from_slice(photos);
            }
            run.listeners.clone()
        };
        for l in &listeners {
            l.send(event.clone());
        }
    }

    fn batch(&self, key: &str, photos: Vec<PhotoEntry>) {
        self.registry.add(key, &photos);
        self.broadcast(key, ScanEvent::Batch { photos });
    }

    /// One walk with batches and progress; writes the cache and returns the final events.
    fn scan_once(&self, key: &str, target: &Target, base: Option<&ScanCache>) -> Vec<ScanEvent> {
        let first_scan = base.is_none();
        let opts = WalkOptions {
            dir_delay: self.dir_delay,
            ..WalkOptions::new(target.recursive, self.guard.clone())
        };
        let mut all: Vec<PhotoEntry> = Vec::new();
        let mut folders: Vec<(PathBuf, u64)> = Vec::new();
        let mut folder_indices: Vec<PathBuf> = Vec::new();
        let mut found_sidecars: Vec<FoundSidecar> = Vec::new();
        let mut pending: Vec<PhotoEntry> = Vec::new();
        let mut last_batch = Instant::now();
        let mut last_progress = Instant::now();
        let mut last_look = Instant::now();
        let mut gone = false;
        let result = scan::walk(
            &target.folder,
            &opts,
            &mut || {
                if !gone && last_look.elapsed() >= ALIVE_INTERVAL {
                    gone = self.abandoned(key);
                    last_look = Instant::now();
                }
                gone
            },
            &mut |event, stats: &ScanStats| {
                match event {
                    WalkEvent::Photo(p) => {
                        if first_scan {
                            pending.push(p.clone());
                        }
                        all.push(p);
                    }
                    WalkEvent::FolderIndex { dir, .. } => {
                        folder_indices.push(dir.to_path_buf());
                    }
                    WalkEvent::Sidecar(sc) => {
                        found_sidecars.push(sc);
                    }
                    WalkEvent::Folder { path, photos } => {
                        folders.push((path.to_path_buf(), photos));
                    }
                }
                if !pending.is_empty()
                    && (pending.len() >= MESSAGE_PHOTOS || last_batch.elapsed() >= BATCH_INTERVAL)
                {
                    self.batch(key, std::mem::take(&mut pending));
                    last_batch = Instant::now();
                }
                if last_progress.elapsed() >= PROGRESS_INTERVAL {
                    self.broadcast(
                        key,
                        ScanEvent::Progress {
                            photos: stats.photos,
                            dirs: stats.dirs,
                        },
                    );
                    last_progress = Instant::now();
                }
            },
        );
        let outcome = match result {
            Err(error) => {
                return vec![ScanEvent::Failed {
                    error,
                    cache_kept: !first_scan,
                }];
            }
            Ok(o) if o.cancelled => return vec![ScanEvent::Cancelled],
            Ok(o) => o,
        };
        if !pending.is_empty() {
            self.batch(key, pending);
        }

        // Reconcile folder indices (.photo-commander.json) and individual sidecars (<photo>.json &
        // <photo>.<nn>.json), materialising variant entries whose original exists in the same
        // folder (A48, A49, A62).
        let (variant_entries, all_states, new_sidecars) = self.collect_variants_and_states(
            &target.folder,
            &mut all,
            &folder_indices,
            &found_sidecars,
            base.map(|c| &c.sidecars),
        );
        if first_scan && !variant_entries.is_empty() {
            for part in variant_entries.chunks(MESSAGE_PHOTOS) {
                self.batch(key, part.to_vec());
            }
        }
        all.extend(variant_entries);
        scan::sort_photos(&mut all);
        self.registry.replace(key, &all);

        let mut events = Vec::new();
        if let Some(old) = base {
            events.extend(diff_events(scan_cache::diff(&old.photos, &all)));
        }
        let states_to_emit = diff_states(base.map(|c| c.states.as_slice()), &all, &all_states);
        if !states_to_emit.is_empty() {
            events.extend(
                states_to_emit
                    .chunks(MESSAGE_PHOTOS)
                    .map(|part| ScanEvent::States {
                        items: part.to_vec(),
                    }),
            );
        }

        // a flat scan knows the whole subtree only when there is nothing below (A9)
        let whole = target.recursive || !outcome.has_folders;
        if whole && !outcome.stats.truncated {
            let items = self.counts.scanned(&target.folder, &folders);
            events.extend(items.chunks(MESSAGE_PHOTOS).map(|part| ScanEvent::Counts {
                items: Vec::<FolderCount>::from(part),
            }));
        }
        let scanned_at = now_ms();
        let cache = ScanCache {
            version: scan_cache::VERSION,
            folder: paths::text(&target.folder),
            recursive: target.recursive,
            scanned_at,
            photos: all,
            stats: outcome.stats.clone(),
            states: all_states,
            sidecars: new_sidecars,
        };
        // a cache that cannot be written only costs speed next time
        let _ = scan_cache::write(&self.cache_dir, &cache);
        events.push(ScanEvent::Done {
            scanned_at,
            stats: outcome.stats,
        });
        events
    }

    fn collect_variants_and_states(
        &self,
        root: &std::path::Path,
        photos: &mut [PhotoEntry],
        folder_indices: &[PathBuf],
        found_sidecars: &[FoundSidecar],
        cached_sidecars: Option<&HashMap<String, CachedSidecar>>,
    ) -> (
        Vec<PhotoEntry>,
        Vec<ItemState>,
        HashMap<String, CachedSidecar>,
    ) {
        if folder_indices.is_empty() && found_sidecars.is_empty() {
            return (Vec::new(), Vec::new(), HashMap::new());
        }
        let mut indices: HashMap<PathBuf, FolderIndex> =
            HashMap::with_capacity(folder_indices.len());
        for dir in folder_indices {
            if let (Some(idx), _) = sidecar_store::read_folder_index(dir, &self.guard) {
                indices.insert(dir.clone(), idx);
            }
        }
        let mut sidecars: HashMap<String, CachedSidecar> = HashMap::new();
        for sc in found_sidecars {
            if let Some(prev) = cached_sidecars.and_then(|m| m.get(&sc.rel))
                && prev.size == sc.size
                && prev.modified_ms == sc.modified_ms
            {
                sidecars.insert(sc.rel.clone(), prev.clone());
                continue;
            }
            if let (Some(parsed), _) = sidecar_store::read_sidecar_lenient(&sc.path, &self.guard) {
                sidecars.insert(
                    sc.rel.clone(),
                    CachedSidecar {
                        size: sc.size,
                        modified_ms: sc.modified_ms,
                        tags: parsed.tags.as_ref().map(|t| t.to_photo_tags()),
                        edit_hash: parsed.edit_hash(),
                        op_count: parsed.active_op_count(),
                        label: parsed.label,
                    },
                );
            }
        }

        // Index base photos by `(parent_dir, file_name)` so variants attach only when their
        // original photo exists in the same folder (orphaned variants are ignored safely).
        let mut base_by_dir_name: HashMap<(PathBuf, String), usize> =
            HashMap::with_capacity(photos.len());
        let mut states = Vec::new();
        for (i, p) in photos.iter_mut().enumerate() {
            let Some(photo_path) = paths::from_rel(root, &p.rel) else {
                continue;
            };
            let Some(parent) = photo_path.parent().map(PathBuf::from) else {
                continue;
            };
            base_by_dir_name.insert((parent.clone(), p.name.clone()), i);

            let idx_item = indices.get(&parent).and_then(|idx| idx.items.get(&p.name));
            let sc_key = format!("{}.json", p.rel);
            let sc_entry = sidecars.get(&sc_key);
            if idx_item.is_none() && sc_entry.is_none() {
                continue;
            }
            let idx_tags = idx_item.map(|i| i.to_photo_tags());
            let sc_tags = sc_entry.and_then(|s| s.tags.as_ref());
            let tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags);
            let edit_hash = sc_entry.and_then(|s| s.edit_hash.clone());
            let op_count = sc_entry.map_or(0, |s| s.op_count);
            p.edit_hash = edit_hash.clone();
            if !tags.is_empty() || edit_hash.is_some() || op_count > 0 {
                states.push(ItemState {
                    id: p.id.clone(),
                    tags,
                    edit_hash,
                    op_count,
                    variant_label: None,
                });
            }
        }

        let mut variants = Vec::new();
        for sc in found_sidecars {
            let SidecarKind::Variant {
                photo_name,
                variant,
            } = &sc.kind
            else {
                continue;
            };
            let Some(parent) = sc.path.parent().map(PathBuf::from) else {
                continue;
            };
            let Some(&base_idx) = base_by_dir_name.get(&(parent.clone(), photo_name.clone()))
            else {
                // Orphaned `<photo>.<nn>.json` without its original photo: ignore, never delete.
                continue;
            };
            let base = &photos[base_idx];
            let photo_path = parent.join(photo_name);
            let id = scan::variant_id(&photo_path, variant);
            let sc_name = sidecar::sidecar_filename(photo_name, Some(variant));
            let idx_item = indices.get(&parent).and_then(|idx| idx.items.get(&sc_name));
            let sc_entry = sidecars.get(&sc.rel);
            let idx_tags = idx_item.map(|i| i.to_photo_tags());
            let sc_tags = sc_entry.and_then(|s| s.tags.as_ref());
            let tags = sidecar::reconcile_tags(idx_tags.as_ref(), sc_tags);
            let edit_hash = sc_entry.and_then(|s| s.edit_hash.clone());
            let op_count = sc_entry.map_or(0, |s| s.op_count);
            let variant_label = sc_entry
                .and_then(|s| s.label.clone())
                .or_else(|| idx_item.and_then(|i| i.label.clone()));

            variants.push(PhotoEntry {
                id: id.clone(),
                source_id: base.id.clone(),
                variant: Some(variant.clone()),
                variant_label: variant_label.clone(),
                name: base.name.clone(),
                rel: base.rel.clone(),
                ext: base.ext.clone(),
                format: base.format,
                size: base.size,
                modified_ms: base.modified_ms,
                edit_hash: edit_hash.clone(),
            });
            if !tags.is_empty() || edit_hash.is_some() || op_count > 0 || variant_label.is_some() {
                states.push(ItemState {
                    id,
                    tags,
                    edit_hash,
                    op_count,
                    variant_label,
                });
            }
        }
        (variants, states, sidecars)
    }
}

fn diff_states(
    old_states: Option<&[ItemState]>,
    photos: &[PhotoEntry],
    new_states: &[ItemState],
) -> Vec<ItemState> {
    let Some(old) = old_states else {
        return new_states.to_vec();
    };
    let old_map: HashMap<&str, &ItemState> = old.iter().map(|s| (s.id.as_str(), s)).collect();
    let new_map: HashMap<&str, &ItemState> =
        new_states.iter().map(|s| (s.id.as_str(), s)).collect();
    let present: std::collections::HashSet<&str> = photos.iter().map(|p| p.id.as_str()).collect();
    let mut changed = Vec::new();
    for s in new_states {
        if old_map.get(s.id.as_str()) != Some(&s) {
            changed.push(s.clone());
        }
    }
    for s in old {
        if present.contains(s.id.as_str()) && !new_map.contains_key(s.id.as_str()) {
            changed.push(ItemState {
                id: s.id.clone(),
                ..Default::default()
            });
        }
    }
    changed
}

/// What a listener hears first: the cache in parts (if there is one) and `started`.
fn opening_events(base: Option<&ScanCache>) -> Vec<ScanEvent> {
    let mut events = Vec::new();
    if let Some(c) = base {
        let parts = c.photos.len().div_ceil(MESSAGE_PHOTOS).max(1);
        for i in 0..parts {
            let rest = &c.photos[i * MESSAGE_PHOTOS..];
            let photos = rest[..rest.len().min(MESSAGE_PHOTOS)].to_vec();
            let complete = i + 1 == parts;
            events.push(if i == 0 {
                ScanEvent::Cached {
                    photos,
                    scanned_at: c.scanned_at,
                    complete,
                }
            } else {
                ScanEvent::CachedMore { photos, complete }
            });
        }
        if !c.states.is_empty() {
            for part in c.states.chunks(MESSAGE_PHOTOS) {
                events.push(ScanEvent::States {
                    items: part.to_vec(),
                });
            }
        }
    }
    events.push(ScanEvent::Started {
        first_scan: base.is_none(),
    });
    events
}

/// A diff in parts of at most [`MESSAGE_PHOTOS`] entries; nothing for no difference.
fn diff_events(diff: Diff) -> Vec<ScanEvent> {
    let Diff {
        added,
        removed,
        changed,
    } = diff;
    let n = added.len() + removed.len() + changed.len();
    if n == 0 {
        return Vec::new();
    }
    if n <= MESSAGE_PHOTOS {
        return vec![ScanEvent::Diff {
            added,
            removed,
            changed,
        }];
    }
    let part = |added: &[PhotoEntry], removed: &[String], changed: &[PhotoEntry]| ScanEvent::Diff {
        added: added.to_vec(),
        removed: removed.to_vec(),
        changed: changed.to_vec(),
    };
    let mut events = Vec::new();
    events.extend(added.chunks(MESSAGE_PHOTOS).map(|p| part(p, &[], &[])));
    events.extend(removed.chunks(MESSAGE_PHOTOS).map(|p| part(&[], p, &[])));
    events.extend(changed.chunks(MESSAGE_PHOTOS).map(|p| part(&[], &[], p)));
    events
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::AtomicBool;

    struct Fixture {
        _tmp: tempfile::TempDir,
        lib: PathBuf,
        cache: PathBuf,
        registry: Arc<PhotoRegistry>,
        counts: Arc<Counts>,
        hub: ScanHub,
    }

    fn fixture(max_parallel: usize, delay_ms: u64) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(tmp.path()).unwrap();
        let (lib, cache) = (base.join("lib"), base.join("cache"));
        std::fs::create_dir(&lib).unwrap();
        let guard = LinkGuard::new(vec![lib.clone()]);
        let registry = Arc::new(PhotoRegistry::new(8, guard.clone()));
        let counts = Arc::new(Counts::load(&cache));
        let hub = ScanHub::with_options(
            cache.clone(),
            guard,
            registry.clone(),
            counts.clone(),
            max_parallel,
            Duration::from_millis(delay_ms),
        );
        Fixture {
            _tmp: tmp,
            lib,
            cache,
            registry,
            counts,
            hub,
        }
    }

    /// Records its events until it is told to leave.
    struct Ear {
        log: Arc<Mutex<Vec<ScanEvent>>>,
        here: Arc<AtomicBool>,
        id: String,
    }

    impl Fixture {
        fn touch(&self, rel: &str) {
            let p = self.lib.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, rel).unwrap();
        }

        fn open(&self, folder: &Path, recursive: bool) -> Ear {
            let log = Arc::new(Mutex::new(Vec::new()));
            let here = Arc::new(AtomicBool::new(true));
            let (l, h) = (log.clone(), here.clone());
            let id = self.hub.open(
                Target {
                    folder: folder.to_path_buf(),
                    recursive,
                },
                Listener::new(move |e| lock(&l).push(e), move || h.load(Ordering::Relaxed)),
            );
            Ear { log, here, id }
        }

        fn wait(&self) {
            until("idle", || self.hub.is_idle());
        }

        /// Opens the library and waits for the end.
        fn scan(&self) -> Ear {
            let ear = self.open(&self.lib, true);
            self.wait();
            ear
        }
    }

    fn until(what: &str, mut done: impl FnMut() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < end, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    impl Ear {
        fn events(&self) -> Vec<ScanEvent> {
            lock(&self.log).clone()
        }

        /// The kinds in order, repeated ones once, without `progress`.
        fn kinds(&self) -> Vec<&'static str> {
            let mut kinds: Vec<&str> = self
                .events()
                .iter()
                .map(|e| match e {
                    ScanEvent::Cached { .. } => "cached",
                    ScanEvent::CachedMore { .. } => "cachedMore",
                    ScanEvent::Started { first_scan: true } => "first",
                    ScanEvent::Started { .. } => "started",
                    ScanEvent::Batch { .. } => "batch",
                    ScanEvent::Progress { .. } => "progress",
                    ScanEvent::Diff { .. } => "diff",
                    ScanEvent::Counts { .. } => "counts",
                    ScanEvent::States { .. } => "states",
                    ScanEvent::Done { .. } => "done",
                    ScanEvent::Cancelled => "cancelled",
                    ScanEvent::Failed {
                        cache_kept: true, ..
                    } => "failed, cache kept",
                    ScanEvent::Failed { .. } => "failed",
                })
                .filter(|k| *k != "progress")
                .collect();
            kinds.dedup();
            kinds
        }

        /// The list a frontend has after these events, sorted.
        fn list(&self) -> Vec<String> {
            let mut list: HashMap<String, String> = HashMap::new();
            for e in self.events() {
                let more = match e {
                    ScanEvent::Cached { photos, .. }
                    | ScanEvent::CachedMore { photos, .. }
                    | ScanEvent::Batch { photos } => photos,
                    ScanEvent::Diff {
                        added,
                        removed,
                        changed,
                    } => {
                        for id in removed {
                            list.remove(&id);
                        }
                        [added, changed].concat()
                    }
                    _ => continue,
                };
                assert!(more.len() <= MESSAGE_PHOTOS);
                list.extend(more.into_iter().map(|p| (p.id, p.rel)));
            }
            let mut rels: Vec<String> = list.into_values().collect();
            rels.sort();
            rels
        }
    }

    #[test]
    fn first_scan_then_the_cache_with_a_diff() {
        let f = fixture(4, 0);
        f.touch("a/1.jpg");
        f.touch("b.jpg");
        let ear = f.scan();
        assert_eq!(ear.kinds(), ["first", "batch", "counts", "done"]);
        assert_eq!(ear.list(), ["a/1.jpg", "b.jpg"]);
        let photo = scan::photo_id(&f.lib.join("b.jpg"));
        assert!(f.registry.source(&ear.id, &photo).is_ok());

        // nothing changed: no diff
        assert_eq!(f.scan().kinds(), ["cached", "started", "counts", "done"]);

        std::fs::remove_file(f.lib.join("b.jpg")).unwrap();
        f.touch("a/2.jpg");
        std::fs::write(f.lib.join("a/1.jpg"), "changed since").unwrap();
        let ear = f.scan();
        assert_eq!(ear.kinds(), ["cached", "started", "diff", "counts", "done"]);
        assert_eq!(ear.list(), ["a/1.jpg", "a/2.jpg"]);
        let diff = ear.events().into_iter().find_map(|e| match e {
            ScanEvent::Diff {
                added,
                removed,
                changed,
            } => Some((added.len(), removed, changed.len())),
            _ => None,
        });
        assert_eq!(diff, Some((1, vec![photo.clone()], 1)));
        assert_eq!(
            f.registry.source(&ear.id, &photo).err().map(|e| e.code),
            Some(FsErrorCode::UnknownPhoto)
        );
    }

    #[test]
    fn numbers_only_for_folders_known_completely() {
        let f = fixture(4, 0);
        for rel in ["1.jpg", "a/2.jpg", "a/3.jpg", "a/b/4.jpg"] {
            f.touch(rel);
        }
        let count = |rel: &str| f.counts.get(&paths::text(&f.lib.join(rel)));
        // flat, with folders below: not known
        let ear = f.open(&f.lib, false);
        f.wait();
        assert_eq!(ear.kinds(), ["first", "batch", "done"]);
        assert_eq!(f.counts.get(&paths::text(&f.lib)), None);
        // flat, nothing below
        let ear = f.open(&f.lib.join("a/b"), false);
        f.wait();
        assert_eq!(ear.kinds(), ["first", "batch", "counts", "done"]);
        assert_eq!((count("a/b"), count("a")), (Some(1), None));
        f.scan();
        assert_eq!(f.counts.get(&paths::text(&f.lib)), Some(4));
        assert_eq!((count("a/b"), count("a")), (Some(1), Some(3)));
    }

    #[test]
    fn large_caches_and_diffs_go_in_parts() {
        let n = 2 * MESSAGE_PHOTOS + 1;
        let photos: Vec<PhotoEntry> = (0..n)
            .map(|i| scan_cache::tests::photo(&format!("{i}.jpg"), 1))
            .collect();
        let cache = ScanCache {
            version: scan_cache::VERSION,
            folder: "/lib".into(),
            recursive: true,
            scanned_at: 1,
            photos: photos.clone(),
            stats: ScanStats::default(),
            states: Vec::new(),
            sidecars: HashMap::new(),
        };
        let sizes: Vec<(usize, bool)> = opening_events(Some(&cache))
            .iter()
            .filter_map(|e| match e {
                ScanEvent::Cached {
                    photos, complete, ..
                }
                | ScanEvent::CachedMore { photos, complete } => Some((photos.len(), *complete)),
                _ => None,
            })
            .collect();
        assert_eq!(sizes, [(2000, false), (2000, false), (1, true)]);
        let empty = ScanCache {
            photos: vec![],
            ..cache
        };
        assert!(matches!(
            &opening_events(Some(&empty))[..],
            [
                ScanEvent::Cached { complete: true, .. },
                ScanEvent::Started { first_scan: false }
            ]
        ));
        let events = diff_events(Diff {
            added: photos.clone(),
            removed: vec!["x".into()],
            changed: photos[..1].to_vec(),
        });
        assert_eq!(events.len(), 5);
        assert!(diff_events(Diff::default()).is_empty());
    }

    #[test]
    fn a_large_folder_arrives_in_parts() {
        let f = fixture(4, 0);
        for i in 0..MESSAGE_PHOTOS + 50 {
            std::fs::write(f.lib.join(format!("{i}.jpg")), b"").unwrap();
        }
        // `list` checks the size of every part
        assert_eq!(f.scan().list().len(), MESSAGE_PHOTOS + 50);
        assert_eq!(f.scan().list().len(), MESSAGE_PHOTOS + 50);
    }

    #[test]
    fn a_second_listener_joins_and_the_scan_survives_the_first() {
        let f = fixture(4, 25);
        for i in 0..20 {
            f.touch(&format!("d{i:02}/x.jpg"));
        }
        let first = f.open(&f.lib, true);
        until("a few batches", || first.list().len() >= 4);
        let second = f.open(&f.lib, true);
        assert!(second.list().len() >= 4, "the photos so far come at once");
        first.here.store(false, Ordering::Relaxed);
        f.wait();
        assert_eq!(f.hub.walks(), 1);
        assert_eq!(second.list().len(), 20);
        assert_eq!(second.kinds(), ["first", "batch", "counts", "done"]);
    }

    #[test]
    fn the_scan_ends_with_its_last_listener() {
        let f = fixture(4, 20);
        for i in 0..200 {
            f.touch(&format!("d{i:03}/x.jpg"));
        }
        let ear = f.open(&f.lib, true);
        until("the first photos", || !ear.list().is_empty());
        ear.here.store(false, Ordering::Relaxed);
        f.wait();
        assert!(ear.list().len() < 200, "stopped early");
        assert_eq!(scan_cache::read(&f.cache, &f.lib, true), None);
        assert_eq!(f.counts.get(&paths::text(&f.lib)), None);
    }

    #[test]
    fn opening_again_right_after_leaving_scans_again() {
        let f = fixture(4, 15);
        for i in 0..20 {
            f.touch(&format!("d{i:02}/x.jpg"));
        }
        let ear = f.open(&f.lib, true);
        until("the first photos", || !ear.list().is_empty());
        ear.here.store(false, Ordering::Relaxed);
        until("given up", || {
            lock(&f.hub.inner.running)
                .get(&ear.id)
                .is_none_or(|r| r.cancelled)
        });
        let again = f.open(&f.lib, true);
        f.wait();
        assert_eq!(again.kinds(), ["first", "batch", "counts", "done"]);
        assert_eq!(again.list().len(), 20);
    }

    #[test]
    fn a_waiting_scan_can_be_left_too() {
        let f = fixture(1, 30);
        for i in 0..10 {
            f.touch(&format!("a/{i}/x.jpg"));
            f.touch(&format!("b/{i}/x.jpg"));
        }
        let a = f.open(&f.lib.join("a"), true);
        until("a walks", || f.hub.walks() == 1);
        let b = f.open(&f.lib.join("b"), true);
        b.here.store(false, Ordering::Relaxed);
        f.wait();
        assert_eq!(f.hub.walks(), 1, "b never walked");
        assert_eq!(a.list().len(), 10);
        assert_eq!(b.kinds(), ["first"], "nobody is told who left");
    }

    #[test]
    fn a_missing_folder_with_and_without_cache() {
        let f = fixture(4, 0);
        assert_eq!(
            {
                let ear = f.open(&f.lib.join("gone"), false);
                f.wait();
                ear.kinds()
            },
            ["first", "failed"]
        );
        f.touch("sub/a.jpg");
        let sub = f.lib.join("sub");
        f.open(&sub, false);
        f.wait();
        std::fs::rename(&sub, f.lib.join("moved")).unwrap();
        let ear = f.open(&sub, false);
        f.wait();
        assert_eq!(ear.kinds(), ["cached", "started", "failed, cache kept"]);
        assert_eq!(ear.list(), ["a.jpg"], "a drive that is off keeps its list");
    }

    #[test]
    fn a_panicking_listener_does_not_block_the_target() {
        let f = fixture(4, 0);
        f.touch("a.jpg");
        f.hub.open(
            Target {
                folder: f.lib.clone(),
                recursive: true,
            },
            Listener::new(|_| panic!("bad listener"), || true),
        );
        f.wait();
        assert_eq!(f.scan().list(), ["a.jpg"]);
    }
}
