//! What the address handlers of both hosts call (A15, A24, A25): thumbnails and large images,
//! from the disk cache or made now, always on a worker thread.

use super::budget::{self, Budget};
use super::cache::{self, Cache};
use super::decode::{Header, Kind, Picture, Source, Still, guarded};
use super::develop::{self, Sensor};
use super::edit::{self, RenderQuality, WorkingImage, ops::TypedOp};
use super::pool::{self, Outcome, Pool, Waiter};
use super::render::{self, FULL_QUALITY, PREVIEW_QUALITY, THUMB_QUALITY};
use crate::error::{FsError, FsErrorCode};
use crate::folders::LinkGuard;
use crate::model::{CacheKind, CacheUsage, PhotoFormat};
use crate::photo_file::PhotoFile;
use crate::sidecar_store;
use craft_image_codecs::Format;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Long sides of thumbnails in pixels.
const THUMBS: [u32; 3] = [256, 512, 1024];
/// These two come out of one decode.
const SMALL_THUMBS: [u32; 2] = [512, 256];
/// Long sides of large images; 0 = as large as it is.
const PREVIEWS: [u32; 4] = [0, 1600, 2560, 3840];
/// More waiting jobs than this, and the oldest are turned away.
const MAX_WAITING: usize = 1000;
/// Large images never wait behind thumbnails.
const PHOTO_THREADS: usize = 2;
/// Memory for the small picture inside a HEIC.
const EMBEDDED_NEED: u64 = 32 << 20;

const JPEG: &str = "image/jpeg";

pub struct ImageOptions {
    /// Threads for thumbnails; 0 = min(4, cores − 1).
    pub workers: usize,
    /// Bytes on disk.
    pub thumbs_limit: u64,
    pub previews_limit: u64,
}

/// What the registry knows of a photo or development variant.
pub struct PhotoSource {
    pub path: PathBuf,
    /// Always the base photo's 16-hex id (A49).
    pub source_id: String,
    /// `None` for base photos, `Some("01")` etc. for variants.
    pub variant: Option<String>,
    /// Sidecar file path (`<photo>.json` for base, `<photo>.<nn>.json` for variant).
    pub sidecar_path: Option<PathBuf>,
    /// Canonical hash of active known ops, or `None` when unedited (A55).
    pub edit_hash: Option<String>,
    pub format: PhotoFormat,
    pub size: u64,
    pub modified_ms: Option<i64>,
    /// The roots it has to lie in.
    pub guard: LinkGuard,
}

impl PhotoSource {
    pub fn open(&self) -> Result<PhotoFile, FsError> {
        PhotoFile::open(&self.path, &self.guard)
    }
}

/// An HTTP answer. An error has no body.
#[derive(Debug)]
pub struct ImageReply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: ImageBody,
}

#[derive(Debug)]
pub enum ImageBody {
    Bytes(Vec<u8>),
    /// The photo as it is. It may be large and the receiver slow, so it is not kept in memory.
    File(PhotoFile),
}

impl ImageBody {
    pub fn into_bytes(self) -> io::Result<Vec<u8>> {
        match self {
            Self::Bytes(bytes) => Ok(bytes),
            Self::File(photo) => photo.read_all(),
        }
    }
}

/// A finished image, shared by everyone who asked for it.
#[derive(Clone)]
enum Shown {
    Jpeg(Arc<Vec<u8>>),
    Original(&'static str, PhotoFile),
}

impl Shown {
    fn jpeg(body: Vec<u8>) -> Self {
        Self::Jpeg(Arc::new(body))
    }
}

impl ImageReply {
    /// No image; the status says why.
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            content_type: "text/plain",
            body: ImageBody::Bytes(Vec::new()),
        }
    }

    fn error(code: FsErrorCode) -> Self {
        let status = match code {
            FsErrorCode::NotFound | FsErrorCode::NotADirectory => 404,
            FsErrorCode::UnsupportedFormat => 415,
            FsErrorCode::UnsupportedImage | FsErrorCode::ImageTooLarge => 422,
            FsErrorCode::Busy => 503,
            _ => 500,
        };
        Self::empty(status)
    }

    fn from(outcome: Outcome<Shown>) -> Self {
        let (content_type, body) = match outcome {
            Ok(Shown::Jpeg(bytes)) => {
                let bytes = Arc::try_unwrap(bytes).unwrap_or_else(|shared| (*shared).clone());
                (JPEG, ImageBody::Bytes(bytes))
            }
            Ok(Shown::Original(content_type, photo)) => (content_type, ImageBody::File(photo)),
            Err(code) => return Self::error(code),
        };
        Self {
            status: 200,
            content_type,
            body,
        }
    }
}

/// What the jobs need. They never hold the pools: those end when the service goes.
struct Shared {
    thumbs: Arc<Cache>,
    previews: Arc<Cache>,
    budget: Budget,
}

struct Inner {
    shared: Arc<Shared>,
    thumb_pool: Pool<Shown>,
    photo_pool: Pool<Shown>,
    /// Developing a raw takes long and uses every core anyway: one at a time, and never in the
    /// way of the pictures that come at once (A42).
    raw_pool: Pool<Shown>,
}

#[derive(Clone)]
pub struct ImageService {
    inner: Arc<Inner>,
}

impl ImageService {
    /// Writes nothing yet: `thumbs/` and `previews/` appear with their first file.
    pub fn new(cache_dir: &Path, options: ImageOptions) -> Self {
        let threads = match options.workers {
            0 => pool::default_threads(std::thread::available_parallelism().map_or(1, usize::from)),
            n => n,
        };
        let cache = |name, limit| Arc::new(Cache::new(cache_dir.join(name), limit));
        Self {
            inner: Arc::new(Inner {
                shared: Arc::new(Shared {
                    thumbs: cache("thumbs", options.thumbs_limit),
                    previews: cache("previews", options.previews_limit),
                    budget: Budget::new(budget::TOTAL),
                }),
                thumb_pool: Pool::new("thumbs", threads, MAX_WAITING),
                photo_pool: Pool::new("photos", PHOTO_THREADS, MAX_WAITING),
                raw_pool: Pool::new("raws", 1, MAX_WAITING),
            }),
        }
    }

    /// A thumbnail with a long side of 256, 512 or 1024 pixels. `reply` is called exactly once,
    /// on a worker thread or, when there is nothing to do, on this one. What nobody has `wanted`
    /// any more when its turn comes is not made.
    pub fn thumb(
        &self,
        src: PhotoSource,
        size: u32,
        wanted: impl Fn() -> bool + Send + 'static,
        reply: impl FnOnce(ImageReply) + Send + 'static,
    ) {
        if !THUMBS.contains(&size) {
            return reply(ImageReply::error(FsErrorCode::NotFound));
        }
        let shared = self.inner.shared.clone();
        let waiter = waiter(wanted, reply);
        submit(
            &self.inner.thumb_pool,
            src,
            size,
            false,
            waiter,
            move |src| shared.thumb(src, size),
        );
    }

    /// The large image for a stage with a long side of `width` pixels, 0 for every pixel: the
    /// file itself if a browser shows it and it is not much too large, else a JPEG. Of a raw that
    /// is the picture the camera put into it; its sensor data is developed for every pixel, and
    /// for a stage if it has to be `sharp` (A42). When `unedited` is `true` (`1600u`/`2560u`, A54),
    /// active sidecar ops are bypassed and the crisp unedited working image is returned for the
    /// live editor.
    pub fn photo(
        &self,
        src: PhotoSource,
        width: u32,
        sharp: bool,
        unedited: bool,
        wanted: impl Fn() -> bool + Send + 'static,
        reply: impl FnOnce(ImageReply) + Send + 'static,
    ) {
        if !PREVIEWS.contains(&width) {
            return reply(ImageReply::error(FsErrorCode::NotFound));
        }
        let shared = self.inner.shared.clone();
        let waiter = waiter(wanted, reply);
        let effective_sharp = sharp || unedited;
        let step = step(width, effective_sharp);
        let has_edits = !unedited && src.edit_hash.is_some();
        let pool = if src.format == PhotoFormat::Raw && (effective_sharp || width == 0 || has_edits)
        {
            &self.inner.raw_pool
        } else {
            &self.inner.photo_pool
        };
        submit(pool, src, step, unedited, waiter, move |src| {
            shared.photo(src, width, sharp, unedited)
        });
    }

    /// New limits in bytes; what is too much goes in the background.
    pub fn set_limits(&self, thumbs: u64, previews: u64) {
        self.inner.shared.thumbs.set_limit(thumbs);
        self.inner.shared.previews.set_limit(previews);
    }

    pub fn usage(&self) -> CacheUsage {
        let (thumb_files, thumb_bytes) = self.inner.shared.thumbs.usage();
        let (preview_files, preview_bytes) = self.inner.shared.previews.usage();
        CacheUsage {
            thumb_files,
            thumb_bytes,
            preview_files,
            preview_bytes,
        }
    }

    /// Shared decoding memory budget (`A17`), reused by [`crate::export_hub::ExportHub`] (`A56`).
    pub(crate) fn budget(&self) -> Budget {
        self.inner.shared.budget.clone()
    }

    /// Decodes a read-only linear working preview (`<= max_side` px) with optional `ops` applied,
    /// respecting the shared memory budget (`A17`, `A65`). Writes nothing to disk or cache.
    pub fn working_preview(
        &self,
        src: &PhotoSource,
        max_side: u32,
        ops: &[TypedOp],
    ) -> Result<WorkingImage, FsError> {
        let shared = &self.inner.shared;
        let photo = src.open()?;
        let source = Source::read(&photo)?;
        let has_crop = ops.iter().any(|op| matches!(op, TypedOp::Crop { .. }));
        let decode_side = if has_crop { 0 } else { max_side };
        let mut work = if source.kind == Kind::Raw {
            shared.raw_linear(&photo, source, decode_side)?
        } else {
            let pic = shared.decode(source.still(None)?, decode_side)?;
            let need = u64::from(pic.width) * u64::from(pic.height) * 12;
            let _lease = shared.budget.take(need);
            WorkingImage::from_picture(&pic)
        };
        if !ops.is_empty() {
            let _lease = shared.budget.take(work.memory_bytes());
            work = edit::apply_ops(work, ops, RenderQuality::Fast);
        }
        if max_side > 0 && work.width.max(work.height) > max_side {
            let pic = work.to_picture();
            let scaled = render::scale(&pic, max_side);
            work = WorkingImage::from_picture(scaled.as_ref());
        }
        Ok(work)
    }

    /// Returns what is left.
    pub fn clear(&self, what: CacheKind) -> Result<CacheUsage, FsError> {
        if matches!(what, CacheKind::Thumbs | CacheKind::All) {
            self.inner.shared.thumbs.clear()?;
        }
        if matches!(what, CacheKind::Previews | CacheKind::All) {
            self.inner.shared.previews.clear()?;
        }
        Ok(self.usage())
    }
}

/// The number a large image has in the queue and the cache.
fn step(width: u32, sharp: bool) -> u32 {
    // 0 is as sharp as it gets anyway; the steps lie far apart
    if sharp && width != 0 {
        width + 1
    } else {
        width
    }
}

fn waiter(
    wanted: impl Fn() -> bool + Send + 'static,
    reply: impl FnOnce(ImageReply) + Send + 'static,
) -> Waiter<Shown> {
    Waiter {
        wanted: Box::new(wanted),
        reply: Box::new(move |outcome| reply(ImageReply::from(outcome))),
    }
}

fn submit(
    pool: &Pool<Shown>,
    src: PhotoSource,
    size: u32,
    unedited: bool,
    waiter: Waiter<Shown>,
    job: impl FnOnce(&PhotoSource) -> Result<Shown, FsError> + Send + 'static,
) {
    // equal photo, equal version, equal recipe, equal size: one job for all who ask
    let edit_tag = if unedited {
        "u"
    } else {
        src.edit_hash.as_deref().unwrap_or("")
    };
    let key = format!(
        "{size}/{edit_tag}/{}/{:?}/{:?}",
        src.size, src.modified_ms, src.path
    );
    pool.submit(key, Box::new(move || job(&src).map_err(|e| e.code)), waiter);
}

/// Loads active known edit operations from the photo/variant sidecar when `src.edit_hash` is set.
fn load_active_ops(src: &PhotoSource) -> Option<(String, Vec<TypedOp>)> {
    let hash = src.edit_hash.as_deref()?;
    let sc_path = src.sidecar_path.as_deref()?;
    let (Some(sc), _) = sidecar_store::read_sidecar_lenient(sc_path, &src.guard) else {
        return None;
    };
    let parsed = edit::ops::parse_ops(&sc.ops).ok()?;
    let active = edit::ops::active_known_ops(&parsed);
    if active.is_empty() {
        return None;
    }
    Some((hash.to_owned(), active))
}

fn cache_key(path: &Path, meta: &fs::Metadata, step: u32, edit_hash: Option<&str>) -> String {
    match edit_hash {
        Some(h) => cache::key_edited(path, meta, step, h),
        None => cache::key(path, meta, step),
    }
}

impl Shared {
    fn thumb(&self, src: &PhotoSource, size: u32) -> Result<Shown, FsError> {
        let path = &src.path;
        // the file as it is now, not as the scan saw it
        let meta = fs::metadata(path).map_err(|e| FsError::from_io(&e, path))?;
        let active_edits = load_active_ops(src);
        let edit_hash = active_edits.as_ref().map(|(h, _)| h.as_str());
        if let Some(jpeg) = self.thumbs.get(&cache_key(path, &meta, size, edit_hash)) {
            return Ok(Shown::jpeg(jpeg));
        }
        let small = SMALL_THUMBS.contains(&size);
        let photo = src.open()?;
        let source = Source::read(&photo)?;
        if let Some((hash, ops)) = active_edits {
            let steps = if small { &SMALL_THUMBS[..] } else { &[size] };
            let has_crop = ops.iter().any(|op| matches!(op, TypedOp::Crop { .. }));
            let still = source.still(if has_crop { None } else { Some(steps[0]) })?;
            let pic = self.decode(still, if has_crop { 0 } else { steps[0] })?;
            let edited = self.apply_picture_edits(pic, &ops, RenderQuality::Fast);
            return self.keep_thumbs(&photo, edited, steps, size, Some(&hash));
        }
        if small && let Some(pic) = self.embedded(&source, size) {
            let long = pic.width.max(pic.height);
            let steps: Vec<u32> = SMALL_THUMBS.into_iter().filter(|&s| s <= long).collect();
            return self.keep_thumbs(&photo, pic, &steps, size, None);
        }
        let steps = if small { &SMALL_THUMBS[..] } else { &[size] };
        let still = source.still(Some(steps[0]))?;
        let pic = self.decode(still, steps[0])?;
        self.keep_thumbs(&photo, pic, steps, size, None)
    }

    fn embedded(&self, source: &Source, size: u32) -> Option<Picture> {
        if source.kind != Kind::Image(Format::Heif) {
            return None;
        }
        let _lease = self.budget.take(EMBEDDED_NEED);
        source.heic_thumbnail(size)
    }

    /// Writes `steps` (largest first, each made from the one before) and returns `wanted`.
    fn keep_thumbs(
        &self,
        photo: &PhotoFile,
        mut pic: Picture,
        steps: &[u32],
        wanted: u32,
        edit_hash: Option<&str>,
    ) -> Result<Shown, FsError> {
        let mut shown = Err(FsError::new(FsErrorCode::Io, "no thumbnail made", None));
        for &step in steps {
            pic = render::scale(&pic, step).into_owned();
            let jpeg = render::jpeg(&pic, THUMB_QUALITY)?;
            let key = cache_key(photo.path(), photo.metadata(), step, edit_hash);
            self.thumbs.put(&key, &jpeg);
            if step == wanted {
                shown = Ok(Shown::jpeg(jpeg));
            }
        }
        shown
    }

    /// Decodes within the memory budget; `side` 0 keeps every pixel.
    fn decode(&self, still: Still, side: u32) -> Result<Picture, FsError> {
        still.check()?;
        let _lease = self.budget.take(still.need);
        let pic = still.decode()?;
        Ok(match side {
            0 => pic,
            _ => render::scale(&pic, side).into_owned(),
        })
    }

    /// Runs `edit::apply_ops` on a decoded [`Picture`] while reserving its `WorkingImage` buffer
    /// (`w * h * 12` bytes) from the shared memory budget (A17).
    fn apply_picture_edits(
        &self,
        pic: Picture,
        ops: &[TypedOp],
        quality: RenderQuality,
    ) -> Picture {
        let need = u64::from(pic.width) * u64::from(pic.height) * 12;
        let _lease = self.budget.take(need);
        let work = WorkingImage::from_picture(&pic);
        drop(pic);
        edit::apply_ops(work, ops, quality).to_picture()
    }

    fn photo(
        &self,
        src: &PhotoSource,
        width: u32,
        sharp: bool,
        unedited: bool,
    ) -> Result<Shown, FsError> {
        let path = &src.path;
        let effective_sharp = sharp || unedited;
        let step = step(width, effective_sharp);
        let meta = fs::metadata(path).map_err(|e| FsError::from_io(&e, path))?;
        let active_edits = if unedited { None } else { load_active_ops(src) };
        let edit_hash = active_edits.as_ref().map(|(h, _)| h.as_str());
        if let Some(jpeg) = self.previews.get(&cache_key(path, &meta, step, edit_hash)) {
            return Ok(Shown::jpeg(jpeg));
        }
        let photo = src.open()?;
        let source = Source::read(&photo)?;
        if let Some((hash, ops)) = active_edits {
            // Never bypass the edit pipeline with unedited original bytes when active ops exist (A55).
            let has_crop = ops.iter().any(|op| matches!(op, TypedOp::Crop { .. }));
            let work_side = if has_crop { 0 } else { width };
            let pic = if source.kind == Kind::Raw {
                let work = self.raw_linear(&photo, source, work_side)?;
                let _lease = self.budget.take(work.memory_bytes());
                edit::apply_ops(work, &ops, RenderQuality::High).to_picture()
            } else {
                let decoded = self.decode(source.still(None)?, work_side)?;
                self.apply_picture_edits(decoded, &ops, RenderQuality::High)
            };
            let pic = match width {
                0 => pic,
                _ => render::scale(&pic, width).into_owned(),
            };
            let quality = if width == 0 {
                FULL_QUALITY
            } else {
                PREVIEW_QUALITY
            };
            let jpeg = render::jpeg(&pic, quality)?;
            drop(pic);
            self.previews.put(
                &cache::key_edited(path, photo.metadata(), step, &hash),
                &jpeg,
            );
            return Ok(Shown::jpeg(jpeg));
        }
        if let Some(content_type) = source.browser_type()
            && serve_original(&source, width)?
        {
            return Ok(Shown::Original(content_type, photo));
        }
        let pic = if source.kind == Kind::Raw && (effective_sharp || width == 0) {
            self.raw(&photo, source, width)?
        } else {
            self.decode(source.still(None)?, width)?
        };
        let quality = if width == 0 {
            FULL_QUALITY
        } else {
            PREVIEW_QUALITY
        };
        let jpeg = render::jpeg(&pic, quality)?;
        drop(pic);
        self.previews
            .put(&cache::key(path, photo.metadata(), step), &jpeg);
        Ok(Shown::jpeg(jpeg))
    }

    /// Linear-`f32` RAW development with highlight headroom `> 1.0` for edited views (A53); falls
    /// back to the embedded preview lifted to `WorkingImage` if sensor data cannot be developed.
    fn raw_linear(
        &self,
        photo: &PhotoFile,
        source: Source,
        width: u32,
    ) -> Result<WorkingImage, FsError> {
        let sensor = guarded(|| Ok(develop::sensor(&source.bytes)))
            .ok()
            .flatten();
        let still = source.still(None)?;
        let Some(sensor) = sensor.filter(|s| develop::is_worth_it(*s, (still.width, still.height)))
        else {
            let pic = self.decode(still, width)?;
            return Ok(WorkingImage::from_picture(&pic));
        };
        let look = self.decode(still, develop::LOOK_SIDE)?;
        if let Ok(work) = self.develop_linear(photo, sensor, &look, width) {
            return Ok(work);
        }
        let pic = self.decode(Source::read(photo)?.still(None)?, width)?;
        Ok(WorkingImage::from_picture(&pic))
    }

    fn develop_linear(
        &self,
        photo: &PhotoFile,
        sensor: Sensor,
        look: &Picture,
        width: u32,
    ) -> Result<WorkingImage, FsError> {
        let source = Source::read_whole(photo)?;
        let _lease = self.budget.take(sensor.need);
        guarded(|| develop::develop_linear(source.bytes, look, width))
    }

    /// The sensor data of a raw, if there is more in it than in its embedded picture and we can
    /// read it; else that picture.
    fn raw(&self, photo: &PhotoFile, source: Source, width: u32) -> Result<Picture, FsError> {
        let sensor = guarded(|| Ok(develop::sensor(&source.bytes)))
            .ok()
            .flatten();
        let still = source.still(None)?;
        let Some(sensor) = sensor.filter(|s| develop::is_worth_it(*s, (still.width, still.height)))
        else {
            return self.decode(still, width);
        };
        let look = self.decode(still, develop::LOOK_SIDE)?;
        if let Ok(pic) = self.develop(photo, sensor, &look, width) {
            return Ok(pic);
        }
        self.decode(Source::read(photo)?.still(None)?, width)
    }

    fn develop(
        &self,
        photo: &PhotoFile,
        sensor: Sensor,
        look: &Picture,
        width: u32,
    ) -> Result<Picture, FsError> {
        let source = Source::read_whole(photo)?;
        let _lease = self.budget.take(sensor.need);
        guarded(|| develop::develop(source.bytes, look, width))
    }
}

/// Small enough for a stage of `width` to be sent as it is: up to 1.25 times as large (A25).
fn serve_original(source: &Source, width: u32) -> Result<bool, FsError> {
    if source.kind == Kind::Image(Format::Avif) {
        // we cannot scale it
        return Ok(true);
    }
    // a file without a readable header is broken in any size
    let header = guarded(|| Header::read(source.kind, &source.bytes))?;
    let long = u64::from(header.width.max(header.height));
    Ok(width == 0 || long * 4 <= u64::from(width) * 5)
}

#[cfg(test)]
mod tests {
    use super::super::testimg::*;
    use super::*;
    use craft_heif::testdata::Prop;
    use std::collections::BTreeMap;
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime};

    struct Bench {
        /// Photos here, cache there.
        photos: tempfile::TempDir,
        cache: tempfile::TempDir,
        service: ImageService,
    }

    fn options() -> ImageOptions {
        ImageOptions {
            workers: 2,
            thumbs_limit: 1 << 30,
            previews_limit: 1 << 30,
        }
    }

    fn bench() -> Bench {
        let cache = tempfile::tempdir().unwrap();
        Bench {
            photos: tempfile::tempdir().unwrap(),
            service: ImageService::new(cache.path(), options()),
            cache,
        }
    }

    impl Bench {
        fn add(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.photos.path().join(name);
            fs::write(&path, bytes).unwrap();
            path
        }

        fn source(&self, path: &Path) -> PhotoSource {
            PhotoSource {
                path: path.to_path_buf(),
                source_id: crate::scan::photo_id(path),
                variant: None,
                sidecar_path: None,
                edit_hash: None,
                format: match path.extension() {
                    Some(ext) if ext == "dng" => PhotoFormat::Raw,
                    _ => PhotoFormat::Jpeg,
                },
                size: 0,
                modified_ms: None,
                guard: LinkGuard::new(vec![self.photos.path().to_path_buf()]),
            }
        }

        fn thumb(&self, path: &Path, size: u32) -> Reply {
            let (tx, rx) = mpsc::channel();
            let reply = move |r| tx.send(Reply::from(r)).unwrap();
            self.service.thumb(self.source(path), size, || true, reply);
            rx.recv_timeout(Duration::from_secs(60)).unwrap()
        }

        fn photo(&self, path: &Path, width: u32) -> Reply {
            self.photo_as(path, width, false)
        }

        fn photo_as(&self, path: &Path, width: u32, sharp: bool) -> Reply {
            let (tx, rx) = mpsc::channel();
            let reply = move |r| tx.send(Reply::from(r)).unwrap();
            self.service
                .photo(self.source(path), width, sharp, false, || true, reply);
            rx.recv_timeout(Duration::from_secs(60)).unwrap()
        }
    }

    /// An answer with everything in it.
    struct Reply {
        status: u16,
        content_type: &'static str,
        body: Vec<u8>,
    }

    impl From<ImageReply> for Reply {
        fn from(r: ImageReply) -> Self {
            Self {
                status: r.status,
                content_type: r.content_type,
                body: r.body.into_bytes().unwrap(),
            }
        }
    }

    #[track_caller]
    fn shown(reply: &Reply) -> Picture {
        assert_eq!((reply.status, reply.content_type), (200, "image/jpeg"));
        look(&reply.body)
    }

    #[track_caller]
    fn assert_status(reply: Reply, status: u16) {
        assert_eq!(reply.status, status);
        assert!(reply.body.is_empty());
    }

    #[test]
    fn one_decode_makes_both_small_thumbnails() {
        let b = bench();
        let p = b.add("a.jpg", &jpeg(&motif(900, 600), None, None));
        assert_eq!(b.service.usage(), CacheUsage::default());
        assert_eq!(fs::read_dir(b.cache.path()).unwrap().count(), 0);
        let small = shown(&b.thumb(&p, 256));
        assert_eq!((small.width, small.height), (256, 171));
        assert_upright(&small, 14);
        assert_eq!(b.service.usage().thumb_files, 2);
        let large = shown(&b.thumb(&p, 512));
        assert_eq!((large.width, large.height), (512, 341));
        assert_eq!(b.service.usage().thumb_files, 2, "it was there already");
        assert_eq!(shown(&b.thumb(&p, 1024)).width, 900, "never enlarged");
        let usage = b.service.usage();
        assert_eq!((usage.thumb_files, usage.preview_files), (3, 0));
        assert!(usage.thumb_bytes > 0);
    }

    #[test]
    fn thumbnails_of_a_raw_and_a_heic() {
        let b = bench();
        let raw = b.add("a.dng", &dng(6, 1 << 20));
        let p = shown(&b.thumb(&raw, 512));
        assert_eq!((p.width, p.height), (512, 384));
        assert_upright(&p, 14);

        // the small picture inside is blue and shows where a thumbnail comes from
        let mut blue = motif(320, 240);
        blue.pixels_mut().for_each(|p| p.0 = BLUE);
        let icc = craft_cms::Builtin::DisplayP3.profile().to_bytes().to_vec();
        let file = heic_of(
            &motif(640, 480),
            vec![Prop::Icc(icc.clone())],
            None,
            Some(&blue),
        );
        let heic = b.add("a.heic", &file);
        let p = shown(&b.thumb(&heic, 256));
        assert_eq!((p.width, p.height), (256, 192));
        assert_near(corners(&p)[0], BLUE, 14);
        assert_eq!(p.icc.as_deref(), Some(&icc[..]));
        let p = shown(&b.thumb(&heic, 512));
        assert_eq!((p.width, p.height), (512, 384), "too small for this one");
        assert_upright(&p, 14);
    }

    #[test]
    fn large_images() {
        let b = bench();
        let file = jpeg(&motif(2000, 100), None, None);
        let p = b.add("a.jpg", &file);
        // up to 1.25 times the wanted side the file goes out as it is
        for width in [0, 1600, 2560, 3840] {
            let r = b.photo(&p, width);
            assert_eq!((r.status, r.content_type), (200, "image/jpeg"));
            assert!(r.body == file, "{width}");
        }
        let p = b.add("b.jpg", &jpeg(&motif(2001, 100), None, None));
        let small = shown(&b.photo(&p, 1600));
        assert_eq!((small.width, small.height), (1600, 80));
        assert_eq!(b.service.usage().preview_files, 1);
        // the content names the type, not the extension
        let png = encoded(Format::Png, 90, 60);
        let r = b.photo(&b.add("c.jpg", &png), 1600);
        assert_eq!((r.content_type, r.body == png), ("image/png", true));
        // a browser shows AVIF, we cannot even make it smaller
        let avif = avif(9000, 6000, false);
        let p = b.add("d.avif", &avif);
        let r = b.photo(&p, 1600);
        assert_eq!((r.content_type, r.body == avif), ("image/avif", true));
        assert_status(b.thumb(&p, 256), 415);
        // no browser shows a TIFF, so every pixel comes as a JPEG
        let p = b.add("e.tif", &tiff16(700, 500));
        let full = shown(&b.photo(&p, 0));
        assert_eq!((full.width, full.height), (700, 500));
        assert_upright(&full, 8);
        assert_eq!(shown(&b.photo(&p, 2560)).width, 700);
        let p = b.add("f.dng", &dng(8, 1 << 20));
        assert_eq!(shown(&b.photo(&p, 0)).width, 1200);
        assert_eq!(b.service.usage().preview_files, 4);
        assert_eq!(b.service.usage().thumb_files, 0);
    }

    #[test]
    fn what_goes_wrong_has_a_number() {
        let b = bench();
        let ok = b.add("ok.jpg", &jpeg(&motif(16, 16), None, None));
        assert_status(b.thumb(&ok, 300), 404);
        assert_status(b.photo(&ok, 1), 404);
        let gone = b.photos.path().join("gone.jpg");
        assert_status(b.thumb(&gone, 256), 404);
        assert_status(b.photo(&gone, 0), 404);
        let text = b.add("text.jpg", b"I am no picture, I only look like one.");
        assert_status(b.thumb(&text, 512), 422);
        assert_status(b.photo(&text, 0), 422);
        let cut = b.add("cut.png", &encoded(Format::Png, 200, 200)[..60]);
        assert_status(b.thumb(&cut, 512), 422);
        let huge = png_claiming(encoded(Format::Png, 8, 8), 65_535, 65_535);
        let huge = b.add("huge.png", &huge);
        assert_status(b.thumb(&huge, 256), 422);
        assert_status(b.photo(&huge, 1600), 422);
        // too wide for us, but the browser may try
        let wide = png_claiming(encoded(Format::Png, 8, 8), 20_000, 10);
        let wide = b.add("wide.png", &wide);
        assert_status(b.photo(&wide, 1600), 422);
        assert_eq!(b.photo(&wide, 0).content_type, "image/png");
        assert_eq!(ImageReply::error(FsErrorCode::Busy).status, 503);
        assert_eq!(ImageReply::error(FsErrorCode::Io).status, 500);
        assert_eq!(b.service.usage(), CacheUsage::default());
        assert_eq!(b.thumb(&ok, 256).status, 200, "the workers live on");
    }

    #[cfg(unix)]
    #[test]
    fn a_photo_swapped_for_a_link_while_it_waits_is_not_shown() {
        let b = bench();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.png");
        fs::write(&secret, encoded(Format::Png, 90, 60)).unwrap();
        let p = b.add("a.png", &encoded(Format::Png, 40, 30));
        // checked and queued before, opened after
        let src = [b.source(&p), b.source(&p), b.source(&p)];
        fs::remove_file(&p).unwrap();
        std::os::unix::fs::symlink(&secret, &p).unwrap();
        for (src, width) in src.into_iter().zip([Some(0), Some(1600), None]) {
            let (tx, rx) = mpsc::channel();
            let reply = move |r: ImageReply| tx.send(Reply::from(r)).unwrap();
            match width {
                Some(width) => b.service.photo(src, width, false, false, || true, reply),
                None => b.service.thumb(src, 256, || true, reply),
            }
            assert_status(rx.recv_timeout(Duration::from_secs(60)).unwrap(), 404);
        }
        assert_eq!(b.service.usage(), CacheUsage::default());
    }

    #[test]
    fn originals_stay_on_the_disk() {
        let b = bench();
        let p = b.add("a.jpg", &jpeg(&motif(60, 40), None, None));
        let (tx, rx) = mpsc::channel();
        let reply = move |r: ImageReply| tx.send(r.body).unwrap();
        b.service
            .photo(b.source(&p), 0, false, false, || true, reply);
        let body = rx.recv_timeout(Duration::from_secs(60)).unwrap();
        assert!(matches!(body, ImageBody::File(photo) if photo.path() == p));
    }

    #[test]
    fn a_raw_is_developed_only_where_it_has_to_be_sharp() {
        let b = bench();
        let filter = Filter::Bayer([0, 1, 1, 2]);
        let p = b.add("a.dng", &sensor_dng(6, filter, false));
        let width = |r: Reply| shown(&r).width;
        assert_eq!(width(b.photo(&p, 1600)), EMBEDDED.0, "fast");
        assert_eq!(width(b.thumb(&p, 1024)), EMBEDDED.0);
        assert_eq!(width(b.photo_as(&p, 1600, true)), 1600);
        assert_eq!(width(b.photo_as(&p, 2560, true)), SENSOR.0);
        assert_eq!(width(b.photo(&p, 0)), SENSOR.0);
        assert_eq!(b.service.usage().preview_files, 4);
        // from the cache, each its own
        assert_eq!(width(b.photo(&p, 1600)), EMBEDDED.0);
        assert_eq!(width(b.photo_as(&p, 1600, true)), 1600);
        assert_eq!(b.service.usage().preview_files, 4);
    }

    #[test]
    fn paging_goes_on_while_raws_are_developed() {
        let b = bench();
        let raw = sensor_dng(1, Filter::Linear, false);
        let (go, wait) = mpsc::channel::<()>();
        let wait = Arc::new(std::sync::Mutex::new(wait));
        // more than there are threads for large images, and none of them gets done
        for i in 0..4 {
            let src = b.source(&b.add(&format!("{i}.dng"), &raw));
            let wait = wait.clone();
            let slow = move |_| {
                let _ = wait.lock().unwrap().recv();
            };
            b.service.photo(src, 0, false, false, || true, slow);
        }
        let (tx, rx) = mpsc::channel();
        let next = b.source(&b.add("next.dng", &raw));
        let reply = move |r| tx.send(Reply::from(r)).unwrap();
        b.service.photo(next, 1600, false, false, || true, reply);
        let next = rx.recv_timeout(Duration::from_secs(10));
        drop(go);
        assert_eq!(shown(&next.unwrap()).width, EMBEDDED.0);
    }

    #[test]
    fn a_raw_that_cannot_be_developed_shows_its_embedded_picture() {
        let b = bench();
        // as sharp as it gets already
        let full = b.add("a.dng", &dng(6, 1 << 20));
        assert_eq!(shown(&b.photo(&full, 0)).width, 1200);
        assert_eq!(shown(&b.photo_as(&full, 1600, true)).width, 1200);
        // the sensor data claims to be compressed in a way nobody knows
        let mut raw = sensor_dng(1, Filter::Bayer([0, 1, 1, 2]), false);
        let plain = [0x03, 0x01, 3, 0, 1, 0, 0, 0, 1, 0, 0, 0];
        let at = raw.windows(12).rposition(|w| w == plain).unwrap();
        raw[at + 8] = 0xEE;
        let odd = b.add("b.dng", &raw);
        assert_eq!(shown(&b.photo(&odd, 0)).width, EMBEDDED.0);
        // nothing but a raw has a sharper version
        let p = b.add("c.jpg", &jpeg(&motif(700, 400), None, None));
        assert_eq!(b.photo_as(&p, 1600, true).body, fs::read(&p).unwrap());
    }

    #[test]
    fn a_changed_file_gets_a_new_thumbnail() {
        let b = bench();
        let p = b.add("a.jpg", &jpeg(&motif(100, 80), None, None));
        assert_eq!(shown(&b.thumb(&p, 256)).width, 100);
        // the caller still knows the old size and date
        b.add("a.jpg", &jpeg(&motif(90, 80), None, None));
        assert_eq!(shown(&b.thumb(&p, 256)).width, 90);
    }

    #[test]
    fn a_damaged_cache_heals() {
        let b = bench();
        let p = b.add("a.jpg", &jpeg(&motif(100, 80), None, None));
        b.thumb(&p, 256);
        let mut files = Vec::new();
        list(b.cache.path(), &mut |path, _| {
            files.push(path.to_path_buf())
        });
        for f in files.iter().filter(|f| f.is_file()) {
            fs::write(f, b"").unwrap();
        }
        assert_eq!(shown(&b.thumb(&p, 256)).width, 100);
        // the folder gone, then in the way
        fs::remove_dir_all(b.cache.path().join("thumbs")).unwrap();
        assert_eq!(shown(&b.thumb(&p, 256)).width, 100);
        fs::remove_dir_all(b.cache.path().join("thumbs")).unwrap();
        fs::write(b.cache.path().join("thumbs"), b"a file").unwrap();
        assert_eq!(shown(&b.thumb(&p, 512)).width, 100);
    }

    #[test]
    fn clearing() {
        let b = bench();
        let p = b.add("a.tif", &tiff16(64, 48));
        b.thumb(&p, 256);
        b.photo(&p, 0);
        let left = b.service.clear(CacheKind::Thumbs).unwrap();
        assert_eq!((left.thumb_files, left.preview_files), (0, 1));
        b.thumb(&p, 256);
        let left = b.service.clear(CacheKind::Previews).unwrap();
        assert_eq!((left.thumb_files, left.preview_files), (2, 0));
        assert_eq!(
            b.service.clear(CacheKind::All).unwrap(),
            CacheUsage::default()
        );
        b.service.set_limits(1, 1);
        assert_eq!(b.thumb(&p, 256).status, 200);
    }

    fn list(dir: &Path, f: &mut impl FnMut(&Path, &fs::Metadata)) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let meta = fs::metadata(&path).unwrap();
            f(&path, &meta);
            if meta.is_dir() {
                list(&path, f);
            }
        }
    }

    #[test]
    fn nothing_is_written_next_to_the_photos() {
        let b = bench();
        let dir = b.photos.path().join("sub");
        fs::create_dir(&dir).unwrap();
        for (name, bytes) in [
            ("a.jpg", jpeg(&motif(900, 60), None, None)),
            ("b.dng", dng(6, 1 << 20)),
            ("g.dng", sensor_dng(6, Filter::Linear, false)),
            ("c.heic", heic(96, 64, vec![], None)),
            ("d.psd", psd(64, 64, None, None)),
            ("e.tif", tiff16(64, 64)),
            ("f.jpg", b"broken".to_vec()),
        ] {
            fs::write(dir.join(name), bytes).unwrap();
        }
        let tree = || {
            let mut all: BTreeMap<PathBuf, (u64, SystemTime)> = BTreeMap::new();
            list(b.photos.path(), &mut |path, meta| {
                all.insert(path.to_path_buf(), (meta.len(), meta.modified().unwrap()));
            });
            all
        };
        let before = tree();
        assert_eq!(before.len(), 8);
        for path in before.keys().filter(|p| p.is_file()) {
            for size in THUMBS {
                b.thumb(path, size);
            }
            for width in PREVIEWS {
                b.photo(path, width);
                b.photo_as(path, width, true);
            }
            let _ = crate::image::read_info(&opened(path));
        }
        assert!(b.service.usage().thumb_files > 0);
        assert_eq!(tree(), before);
    }

    #[test]
    fn everyone_is_answered_once() {
        let b = bench();
        let paths: Vec<_> = (0..6)
            .map(|i| b.add(&format!("{i}.jpg"), &jpeg(&motif(80 + i, 60), None, None)))
            .collect();
        let (tx, rx) = mpsc::channel();
        for n in 0..120 {
            let tx = tx.clone();
            let src = b.source(&paths[n % 6]);
            let reply = move |r: ImageReply| {
                let r = Reply::from(r);
                tx.send((n, r.status, look(&r.body).width)).unwrap();
            };
            match n % 4 {
                0 => b.service.thumb(src, 256, || true, reply),
                1 => b.service.thumb(src, 512, || true, reply),
                2 => b.service.thumb(src, 1024, || true, reply),
                _ => b.service.photo(src, 1600, false, false, || true, reply),
            }
        }
        drop(tx);
        let mut seen: Vec<_> = rx.iter().collect();
        seen.sort_unstable();
        assert_eq!(seen.len(), 120);
        for (n, (at, status, width)) in seen.into_iter().enumerate() {
            assert_eq!((at, status, width), (n, 200, 80 + n as u32 % 6));
        }
    }

    #[test]
    fn edited_photos_cache_separately_and_unedited_bypasses_ops() {
        let b = bench();
        let raw_bytes = sensor_dng(1, Filter::Bayer([0, 1, 1, 2]), false);
        let raw_path = b.add("a.dng", &raw_bytes);
        let sc_path = b.photos.path().join("a.dng.json");
        let sc_json = serde_json::json!({
            "format": "photo-commander-sidecar",
            "version": 1,
            "source": "a.dng",
            "ops": [
                { "id": "op_1", "op": "rotate", "enabled": true, "params": { "degrees": 90 } },
                { "id": "op_2", "op": "monochrome", "enabled": true, "params": { "red": 0.30, "green": 0.59, "blue": 0.11 } }
            ]
        });
        fs::write(&sc_path, serde_json::to_vec_pretty(&sc_json).unwrap()).unwrap();
        let parsed = crate::sidecar::parse_sidecar(&fs::read_to_string(&sc_path).unwrap()).unwrap();
        let hash = parsed.edit_hash().unwrap();

        let edited_src = || {
            let mut s = b.source(&raw_path);
            s.sidecar_path = Some(sc_path.clone());
            s.edit_hash = Some(hash.clone());
            s
        };

        // Unedited thumbnail & preview first
        let orig_thumb = shown(&b.thumb(&raw_path, 256));
        assert!(orig_thumb.width > orig_thumb.height);

        // Edited thumbnail is rotated 90° (portrait) and cached separately
        let (tx, rx) = mpsc::channel();
        b.service.thumb(
            edited_src(),
            256,
            || true,
            move |r| tx.send(Reply::from(r)).unwrap(),
        );
        let ed_thumb = shown(&rx.recv_timeout(Duration::from_secs(60)).unwrap());
        assert!(ed_thumb.height > ed_thumb.width, "rotated 90°");
        assert_eq!(b.service.usage().thumb_files, 4, "2 unedited + 2 edited");

        // Edited large RAW uses develop_linear + apply_ops (sensor resolution rotated 90°)
        let (tx, rx) = mpsc::channel();
        b.service.photo(
            edited_src(),
            1600,
            false,
            false,
            || true,
            move |r| tx.send(Reply::from(r)).unwrap(),
        );
        let ed_photo = shown(&rx.recv_timeout(Duration::from_secs(60)).unwrap());
        assert!(ed_photo.height > ed_photo.width);

        // Unedited (`1600u`) bypasses ops and returns landscape sensor-developed working image
        let (tx, rx) = mpsc::channel();
        b.service.photo(
            edited_src(),
            1600,
            false,
            true,
            || true,
            move |r| tx.send(Reply::from(r)).unwrap(),
        );
        let un_photo = shown(&rx.recv_timeout(Duration::from_secs(60)).unwrap());
        assert!(un_photo.width > un_photo.height);
        assert_eq!(un_photo.width, 1600);

        // Original DNG bytes completely untouched
        assert_eq!(fs::read(&raw_path).unwrap(), raw_bytes);
    }
}
