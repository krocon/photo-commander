//! Reads the short metadata of a whole folder (E3: sorting by the date taken): one pass per scan
//! in the background with a few threads, at most [`MAX_PASSES`] at once. What is known – read
//! before, and the file is still the same – comes at once, the rest every [`ITEMS_INTERVAL`].
//! A pass ends when its last listener leaves; what was read until then is kept. Photos the scan
//! lists while it runs are read as well: who joins it later is told of them too.
//!
//! The metadata pass of comic-commander-tauri `scan_hub.rs` (MIT, same author), as a run of its own.

use crate::error::{FsError, FsErrorCode};
use crate::image;
use crate::listener::{ALIVE_INTERVAL, Listener, Slots, lock};
use crate::model::{MetaEvent, MetaItem, PhotoMeta};
use crate::photo_registry::{Listed, PhotoRegistry};
use crate::scan_cache::{self, KnownMeta, MetaCache};
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

pub const MAX_PASSES: usize = 2;
/// Threads of one pass: enough for an SSD, no storm for a NAS.
pub const THREADS: usize = 4;
pub const ITEMS_INTERVAL: Duration = Duration::from_millis(500);
/// The cache is written this often – a crash loses at most this.
const WRITE_INTERVAL: Duration = Duration::from_secs(30);
/// Items in one event at most.
const MESSAGE_ITEMS: usize = 2000;

pub type MetaListener = Arc<Listener<MetaEvent>>;

/// Reads the metadata of one photo (tests bring their own).
type Reader = dyn Fn(&Listed) -> Result<PhotoMeta, FsError> + Send + Sync;

/// Size and time of a photo.
type Version = (u64, Option<i64>);

struct Running {
    listeners: Vec<MetaListener>,
    cancelled: bool,
    /// Everything sent so far – a late listener gets it at once.
    sent: Vec<MetaItem>,
    done: u64,
    total: u64,
}

struct Inner {
    cache_dir: PathBuf,
    registry: Arc<PhotoRegistry>,
    reader: Box<Reader>,
    running: Mutex<HashMap<String, Running>>,
    /// A pass is gone.
    gone: Condvar,
    slots: Slots,
    threads: AtomicUsize,
}

#[derive(Clone)]
pub struct MetaHub {
    inner: Arc<Inner>,
}

impl MetaHub {
    pub fn new(cache_dir: PathBuf, registry: Arc<PhotoRegistry>) -> Self {
        let files = registry.clone();
        Self::with_reader(cache_dir, registry, move |p| {
            image::read_meta(&files.open_file(p)?)
        })
    }

    fn with_reader(
        cache_dir: PathBuf,
        registry: Arc<PhotoRegistry>,
        reader: impl Fn(&Listed) -> Result<PhotoMeta, FsError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                cache_dir,
                registry,
                reader: Box::new(reader),
                running: Mutex::default(),
                gone: Condvar::new(),
                slots: Slots::new(MAX_PASSES),
                threads: AtomicUsize::new(0),
            }),
        }
    }

    /// Starts a pass or joins the running one; returns how many photos are still to be read.
    /// Blocking (reads the cache): call it off the async runtime.
    pub fn read(&self, scan_id: &str, listener: MetaListener) -> Result<u64, FsError> {
        let inner = &self.inner;
        let photos = inner.registry.all(scan_id)?;
        let _gate = listener.hold();
        let mut map = lock(&inner.running);
        // one that is just being given up: wait until it has written what it read
        while map.get(scan_id).is_some_and(|r| r.cancelled) {
            map = inner.gone.wait(map).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(run) = map.get_mut(scan_id) {
            run.listeners.push(listener.clone());
            let (sent, done, total) = (run.sent.clone(), run.done, run.total);
            drop(map);
            deliver_items(&listener, &sent);
            listener.deliver(MetaEvent::Progress { done, total });
            return Ok(total - done);
        }
        // under the lock: the next caller joins instead of reading the same file
        // Group listed items by `source_id` so variants share their original's metadata without
        // reading the original file more than once (A49).
        let mut known = scan_cache::read_meta(&inner.cache_dir, scan_id);
        let mut groups: Vec<(Listed, Vec<String>)> = Vec::new();
        let mut by_source: HashMap<String, usize> = HashMap::new();
        for p in photos {
            match by_source.get(&p.source_id) {
                Some(&idx) => groups[idx].1.push(p.id),
                None => {
                    let idx = groups.len();
                    by_source.insert(p.source_id.clone(), idx);
                    let id = p.id.clone();
                    groups.push((p, vec![id]));
                }
            }
        }
        let mut todo: Vec<(Listed, Vec<String>)> = Vec::new();
        let mut sent = Vec::new();
        let mut kept = MetaCache::with_capacity(known.len());
        for (rep, ids) in groups {
            match known.remove(&rep.source_id) {
                Some(k) if k.size == rep.size && k.modified_ms == rep.modified_ms => {
                    for id in ids {
                        sent.push(MetaItem {
                            id,
                            meta: k.meta.clone(),
                        });
                    }
                    kept.insert(rep.source_id, k);
                }
                _ => todo.push((rep, ids)),
            }
        }
        let total = todo.len() as u64;
        map.insert(
            scan_id.to_owned(),
            Running {
                listeners: vec![listener.clone()],
                cancelled: false,
                sent: sent.clone(),
                done: 0,
                total,
            },
        );
        drop(map);
        deliver_items(&listener, &sent);
        listener.deliver(MetaEvent::Progress { done: 0, total });
        inner.threads.fetch_add(1, Ordering::SeqCst);
        let (inner, key) = (inner.clone(), scan_id.to_owned());
        std::thread::spawn(move || {
            inner.run(&key, todo, kept);
            inner.threads.fetch_sub(1, Ordering::SeqCst);
        });
        Ok(total)
    }

    /// No pass is running and none is delivering its last events.
    pub fn is_idle(&self) -> bool {
        lock(&self.inner.running).is_empty() && self.inner.threads.load(Ordering::SeqCst) == 0
    }
}

fn deliver_items(listener: &Listener<MetaEvent>, items: &[MetaItem]) {
    for part in items.chunks(MESSAGE_ITEMS) {
        listener.deliver(MetaEvent::Items {
            items: part.to_vec(),
        });
    }
}

impl Inner {
    fn run(&self, key: &str, mut todo: Vec<(Listed, Vec<String>)>, mut known: MetaCache) {
        // looked at, whatever came of it (keyed by source_id)
        let mut seen: HashMap<String, Version> = known
            .iter()
            .map(|(id, k)| (id.clone(), (k.size, k.modified_ms)))
            .collect();
        let mut before = 0;
        let (run, cancelled) = loop {
            let pass = || self.pass(key, &todo, before, &mut known);
            let complete = matches!(catch_unwind(AssertUnwindSafe(pass)), Ok(true));
            if !todo.is_empty() {
                let _ = scan_cache::write_meta(&self.cache_dir, key, &known);
            }
            before += todo.len() as u64;
            seen.extend(
                todo.drain(..)
                    .map(|(p, _)| (p.source_id, (p.size, p.modified_ms))),
            );
            // under the lock: nobody can join between the last look and the end
            let mut map = lock(&self.running);
            if complete {
                let listed = self.registry.all(key).unwrap_or_default();
                let mut by_source: HashMap<String, usize> = HashMap::new();
                for p in listed {
                    if seen.get(&p.source_id) == Some(&(p.size, p.modified_ms)) {
                        continue;
                    }
                    match by_source.get(&p.source_id) {
                        Some(&idx) => todo[idx].1.push(p.id),
                        None => {
                            let idx = todo.len();
                            by_source.insert(p.source_id.clone(), idx);
                            let id = p.id.clone();
                            todo.push((p, vec![id]));
                        }
                    }
                }
            }
            match map.get_mut(key) {
                Some(run) if !todo.is_empty() && !run.cancelled => {
                    run.total += todo.len() as u64;
                }
                _ => break (map.remove(key), !complete),
            }
        };
        self.gone.notify_all();
        for l in run.map(|r| r.listeners).unwrap_or_default() {
            l.send(MetaEvent::Done { cancelled });
        }
    }

    /// Reads `todo` after `before` others. `true`: everything was read.
    fn pass(
        &self,
        key: &str,
        todo: &[(Listed, Vec<String>)],
        before: u64,
        known: &mut MetaCache,
    ) -> bool {
        if todo.is_empty() {
            return true;
        }
        let Some(_slot) = self.slots.take(|| self.abandoned(key)) else {
            return false;
        };
        let next = AtomicUsize::new(0);
        let stop = AtomicBool::new(false);
        let (tx, rx) = mpsc::channel::<(usize, Option<PhotoMeta>)>();
        std::thread::scope(|scope| {
            for _ in 0..THREADS.min(todo.len()) {
                let (tx, next, stop) = (tx.clone(), &next, &stop);
                scope.spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some((photo, _)) = todo.get(i) else { break };
                        if tx.send((i, self.read_one(photo))).is_err() {
                            break;
                        }
                    }
                });
            }
            drop(tx);
            let mut done = 0;
            let mut fresh: Vec<MetaItem> = Vec::new();
            let mut last_sent = Instant::now();
            let mut last_write = Instant::now();
            loop {
                let more = match rx.recv_timeout(ALIVE_INTERVAL) {
                    Ok((i, meta)) => {
                        done += 1;
                        if let Some(meta) = meta {
                            let (photo, ids) = &todo[i];
                            for id in ids {
                                fresh.push(MetaItem {
                                    id: id.clone(),
                                    meta: meta.clone(),
                                });
                            }
                            known.insert(
                                photo.source_id.clone(),
                                KnownMeta {
                                    size: photo.size,
                                    modified_ms: photo.modified_ms,
                                    meta,
                                },
                            );
                        }
                        true
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => true,
                    // every reader is through
                    Err(mpsc::RecvTimeoutError::Disconnected) => false,
                };
                if !more || last_sent.elapsed() >= ITEMS_INTERVAL || fresh.len() >= MESSAGE_ITEMS {
                    self.report(key, std::mem::take(&mut fresh), before + done);
                    last_sent = Instant::now();
                    if more && self.abandoned(key) {
                        stop.store(true, Ordering::Relaxed);
                        return false;
                    }
                }
                if !more {
                    return done == todo.len() as u64;
                }
                if last_write.elapsed() >= WRITE_INTERVAL {
                    let _ = scan_cache::write_meta(&self.cache_dir, key, known);
                    last_write = Instant::now();
                }
            }
        })
    }

    /// `None`: not readable now – asked again next time. A file that is broken or has no
    /// metadata has empty ones.
    fn read_one(&self, photo: &Listed) -> Option<PhotoMeta> {
        match catch_unwind(AssertUnwindSafe(|| (self.reader)(photo))) {
            Ok(Ok(meta)) => Some(meta),
            Ok(Err(e)) => matches!(
                e.code,
                FsErrorCode::UnsupportedFormat
                    | FsErrorCode::UnsupportedImage
                    | FsErrorCode::ImageTooLarge
            )
            .then(PhotoMeta::default),
            Err(_) => Some(PhotoMeta::default()),
        }
    }

    fn report(&self, key: &str, items: Vec<MetaItem>, done: u64) {
        let (listeners, total) = {
            let mut map = lock(&self.running);
            let Some(run) = map.get_mut(key) else { return };
            run.sent.extend_from_slice(&items);
            run.done = done;
            (run.listeners.clone(), run.total)
        };
        for l in &listeners {
            let _gate = l.hold();
            deliver_items(l, &items);
            l.deliver(MetaEvent::Progress { done, total });
        }
    }

    fn abandoned(&self, key: &str) -> bool {
        let mut map = lock(&self.running);
        let Some(run) = map.get_mut(key) else {
            return true;
        };
        run.listeners.retain(|l| l.is_alive());
        run.cancelled |= run.listeners.is_empty();
        run.cancelled
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folders::LinkGuard;
    use crate::model::PhotoEntry;
    use crate::scan;

    struct Fixture {
        tmp: tempfile::TempDir,
        lib: PathBuf,
        registry: Arc<PhotoRegistry>,
        reads: Arc<AtomicUsize>,
        hub: MetaHub,
    }

    const SCAN: &str = "00000000000000aa";

    fn hub(f: (&std::path::Path, &Arc<PhotoRegistry>), delay: u64) -> (MetaHub, Arc<AtomicUsize>) {
        let reads = Arc::new(AtomicUsize::new(0));
        let r = reads.clone();
        let hub = MetaHub::with_reader(f.0.join("cache"), f.1.clone(), move |p| {
            r.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(delay));
            let name = p.path.file_name().unwrap().to_str().unwrap();
            match name {
                "panic.jpg" => panic!("bad file"),
                "broken.jpg" => Err(FsError::new(FsErrorCode::UnsupportedImage, "", None)),
                "offline.jpg" => Err(FsError::new(FsErrorCode::Io, "", None)),
                _ => Ok(PhotoMeta {
                    iso: Some(100),
                    ..Default::default()
                }),
            }
        });
        (hub, reads)
    }

    fn fixture(names: &[String], delay: u64) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let lib = std::fs::canonicalize(tmp.path()).unwrap().join("lib");
        std::fs::create_dir(&lib).unwrap();
        let registry = Arc::new(PhotoRegistry::new(4, LinkGuard::new(vec![lib.clone()])));
        let (hub, reads) = hub((tmp.path(), &registry), delay);
        let f = Fixture {
            tmp,
            lib,
            registry,
            reads,
            hub,
        };
        for n in names {
            std::fs::write(f.lib.join(n), b"x").unwrap();
        }
        f.list(names, 1);
        f
    }

    impl Fixture {
        fn list(&self, names: &[String], size: u64) {
            let photos: Vec<PhotoEntry> = names
                .iter()
                .map(|n| {
                    let id = self.id(n);
                    PhotoEntry {
                        source_id: id.clone(),
                        id,
                        variant: None,
                        variant_label: None,
                        name: n.clone(),
                        rel: n.clone(),
                        ext: "JPG".into(),
                        format: crate::model::PhotoFormat::Jpeg,
                        size,
                        modified_ms: Some(1),
                        edit_hash: None,
                    }
                })
                .collect();
            self.registry.open(SCAN, self.lib.clone());
            self.registry.replace(SCAN, &photos);
        }

        fn id(&self, name: &str) -> String {
            scan::photo_id(&self.lib.join(name))
        }

        fn wait(&self) {
            let end = Instant::now() + Duration::from_secs(20);
            while !self.hub.is_idle() {
                assert!(Instant::now() < end, "timed out");
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }

    type Log = Arc<Mutex<Vec<MetaEvent>>>;

    fn ear() -> (MetaListener, Log, Arc<AtomicBool>) {
        let log: Log = Arc::default();
        let here = Arc::new(AtomicBool::new(true));
        let (l, h) = (log.clone(), here.clone());
        let listener = Listener::new(move |e| lock(&l).push(e), move || h.load(Ordering::Relaxed));
        (listener, log, here)
    }

    fn items(log: &Log) -> HashMap<String, PhotoMeta> {
        lock(log)
            .iter()
            .filter_map(|e| match e {
                MetaEvent::Items { items } => Some(items.clone()),
                _ => None,
            })
            .flatten()
            .map(|i| (i.id, i.meta))
            .collect()
    }

    fn names(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("{i}.jpg")).collect()
    }

    #[test]
    fn reads_everything_once_and_again_only_what_changed() {
        let mut all = names(20);
        all.extend(["panic.jpg", "broken.jpg", "offline.jpg"].map(String::from));
        let f = fixture(&all, 0);
        let (l, log, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 23);
        f.wait();
        let read = items(&log);
        assert_eq!(read.len(), 22, "all but the one that could not be read now");
        assert_eq!(read[&f.id("3.jpg")].iso, Some(100));
        assert_eq!(read[&f.id("broken.jpg")], PhotoMeta::default());
        assert_eq!(
            lock(&log).last(),
            Some(&MetaEvent::Done { cancelled: false })
        );
        assert!(lock(&log).contains(&MetaEvent::Progress {
            done: 23,
            total: 23
        }));

        // the same files: from the cache, except the one missing
        f.reads.store(0, Ordering::SeqCst);
        let (l, log, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 1);
        f.wait();
        assert_eq!(items(&log).len(), 22);
        assert_eq!(f.reads.load(Ordering::SeqCst), 1);

        // other files under the same names
        f.list(&names(2), 7);
        let (l, log, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 2);
        f.wait();
        assert_eq!(items(&log).len(), 2);
    }

    #[test]
    fn nothing_to_read_is_done_at_once() {
        let f = fixture(&[], 0);
        let (l, log, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 0);
        f.wait();
        assert_eq!(
            *lock(&log),
            [
                MetaEvent::Progress { done: 0, total: 0 },
                MetaEvent::Done { cancelled: false }
            ]
        );
        let (l, _, _) = ear();
        assert_eq!(
            f.hub.read("00000000000000bb", l).unwrap_err().code,
            FsErrorCode::UnknownScan
        );
    }

    #[test]
    fn a_pass_goes_on_for_the_second_listener() {
        let f = fixture(&names(200), 15);
        let (l, first, here) = ear();
        f.hub.read(SCAN, l).unwrap();
        while items(&first).is_empty() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let (l, second, _) = ear();
        assert!(f.hub.read(SCAN, l).unwrap() < 200);
        assert!(!items(&second).is_empty(), "what was read comes at once");
        here.store(false, Ordering::Relaxed);
        f.wait();
        assert_eq!(items(&second).len(), 200);
        assert_eq!(f.reads.load(Ordering::SeqCst), 200);
    }

    #[test]
    fn what_a_scan_adds_during_a_pass_is_read_too() {
        // still running when the first report comes
        let f = fixture(&names(300), 15);
        let (l, first, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 300);
        while items(&first).is_empty() {
            std::thread::sleep(Duration::from_millis(5));
        }
        // one more, and one that cannot be read: asked once, not for ever
        let mut more = names(301);
        more.push("offline.jpg".into());
        for n in &more[300..] {
            std::fs::write(f.lib.join(n), b"x").unwrap();
        }
        f.list(&more, 1);
        let (l, second, _) = ear();
        f.hub.read(SCAN, l).unwrap();
        f.wait();
        for log in [&first, &second] {
            assert_eq!(items(log).len(), 301);
            let end = [
                MetaEvent::Progress {
                    done: 302,
                    total: 302,
                },
                MetaEvent::Done { cancelled: false },
            ];
            assert!(lock(log).ends_with(&end));
        }
        assert_eq!(f.reads.load(Ordering::SeqCst), 302);
    }

    #[test]
    fn leaving_ends_the_pass_and_keeps_what_was_read() {
        let f = fixture(&names(400), 15);
        let (l, log, here) = ear();
        f.hub.read(SCAN, l).unwrap();
        while items(&log).is_empty() {
            std::thread::sleep(Duration::from_millis(5));
        }
        here.store(false, Ordering::Relaxed);
        f.wait();
        let read = f.reads.load(Ordering::SeqCst);
        assert!(read < 400, "stopped early");
        assert_eq!(
            lock(&log)
                .iter()
                .filter(|e| matches!(e, MetaEvent::Done { .. }))
                .count(),
            0,
            "nobody is told who left"
        );
        // a new process goes on with the rest
        let (hub, _) = hub((f.tmp.path(), &f.registry), 0);
        let (l, _, _) = ear();
        let missing = hub.read(SCAN, l).unwrap();
        assert!(missing > 0 && missing < 400, "{missing}");
    }

    #[test]
    fn variants_share_original_metadata_with_single_read() {
        let f = fixture(&["a.jpg".into()], 0);
        let path = f.lib.join("a.jpg");
        let base_id = scan::photo_id(&path);
        let v1_id = scan::variant_id(&path, "01");
        let v2_id = scan::variant_id(&path, "02");
        let make = |id: String, variant: Option<&str>| PhotoEntry {
            id,
            source_id: base_id.clone(),
            variant: variant.map(str::to_owned),
            variant_label: None,
            name: "a.jpg".into(),
            rel: "a.jpg".into(),
            ext: "JPG".into(),
            format: crate::model::PhotoFormat::Jpeg,
            size: 1,
            modified_ms: Some(1),
            edit_hash: None,
        };
        f.registry.replace(
            SCAN,
            &[
                make(base_id.clone(), None),
                make(v1_id.clone(), Some("01")),
                make(v2_id.clone(), Some("02")),
            ],
        );
        let (l, log, _) = ear();
        assert_eq!(f.hub.read(SCAN, l).unwrap(), 1);
        f.wait();
        assert_eq!(f.reads.load(Ordering::SeqCst), 1, "original read only once");
        let got = items(&log);
        assert_eq!(got.len(), 3);
        assert_eq!(got[&base_id].iso, Some(100));
        assert_eq!(got[&v1_id].iso, Some(100));
        assert_eq!(got[&v2_id].iso, Some(100));
    }
}
