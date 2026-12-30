//! The one way from a file to pixels (A16; the idea of looking at the header first is from
//! files-and-folders-tauri `duplicates/images.rs`, MIT, same author).
//!
//! What a file is read with is decided by its first bytes, never by its name. The size is known
//! and checked before any pixel is decoded, and a decoder that panics is an error, not a crash.
//! The result is always the same: 8 bits, upright, no transparency, gray or RGB, and a colour
//! profile if the picture is not plain sRGB.

use super::budget::{self, Lease};
use super::{headers, raw};
use crate::error::{FsError, FsErrorCode};
use crate::photo_file::PhotoFile;
use craft_cms::{Builtin, ColorSpace, Profile, TransformOptions, builtin};
use craft_image_codecs::{
    ChannelLayout, CodecError, DecodeOptions, Format, Image, Limits, SampleType, cicp::Cicp,
};
use craft_psd::{ColorMode, PsdError, PsdFile};
use std::io::{Read, Seek, SeekFrom};
use std::panic::{AssertUnwindSafe, catch_unwind};

/// Largest side and number of pixels that are decoded.
pub const MAX_SIDE: u32 = 16_384;
pub const MAX_PIXELS: u64 = 100_000_000;
/// Largest file that is read.
pub const MAX_FILE: u64 = 256 << 20;
/// A larger colour profile is applied instead of kept.
const MAX_ICC: usize = 64 << 10;
/// Shines through transparent pixels (`#1c1f26`).
const GROUND: [u8; 3] = [0x1C, 0x1F, 0x26];
/// Read first, to see what a file is.
const HEAD: usize = 64 << 10;

/// Upright pixels, one byte per sample.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    /// One sample per pixel instead of three (RGB).
    pub gray: bool,
    pub data: Vec<u8>,
    /// Fits `gray`. `None`: sRGB.
    pub icc: Option<Vec<u8>>,
}

impl Picture {
    pub fn channels(&self) -> usize {
        if self.gray { 1 } else { 3 }
    }
}

/// What a file is, by its content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A camera raw: shown through its embedded preview, or developed (`develop.rs`).
    Raw,
    Psd,
    Image(Format),
}

pub fn fail(code: FsErrorCode, message: impl Into<String>) -> FsError {
    FsError::new(code, message, None)
}

/// Runs a decoder; a panic in it becomes an error.
pub fn guarded<T>(f: impl FnOnce() -> Result<T, FsError>) -> Result<T, FsError> {
    catch_unwind(AssertUnwindSafe(f))
        .unwrap_or_else(|_| Err(fail(FsErrorCode::Io, "the decoder failed")))
}

/// `None`: nothing we know.
pub fn kind_of(bytes: &[u8]) -> Option<Kind> {
    if craft_psd::head::sniff(bytes) {
        return Some(Kind::Psd);
    }
    if craft_raw::probe(bytes).is_some() {
        return Some(Kind::Raw);
    }
    craft_image_codecs::detect(bytes).map(Kind::Image)
}

/// A file read into memory, a raw possibly without its sensor data.
pub struct Source {
    pub kind: Kind,
    pub bytes: Vec<u8>,
    /// Bytes really read; less than `bytes.len()` when the rest is zeros.
    read: u64,
    /// `bytes` in the pot for files.
    lease: Option<Lease>,
}

/// The first bytes of a file that is not too large, and its length. The handle stands behind
/// them.
pub fn head(photo: &PhotoFile) -> Result<(Vec<u8>, usize), FsError> {
    let len = photo.size();
    if len > MAX_FILE {
        return Err(fail(FsErrorCode::ImageTooLarge, "the file is too large"));
    }
    let mut head = Vec::with_capacity(HEAD.min(len as usize));
    let mut file = photo.file();
    file.seek(SeekFrom::Start(0))
        .and_then(|_| file.take(HEAD as u64).read_to_end(&mut head))
        .map_err(|e| FsError::from_io(&e, photo.path()))?;
    Ok((head, len as usize))
}

impl Source {
    /// Reads the file, once there is room for it in the pot for files (A17).
    pub fn read(photo: &PhotoFile) -> Result<Self, FsError> {
        Self::leased(photo, true)
    }

    /// The same with the sensor data of a raw.
    pub fn read_whole(photo: &PhotoFile) -> Result<Self, FsError> {
        Self::leased(photo, false)
    }

    fn leased(photo: &PhotoFile, sparse: bool) -> Result<Self, FsError> {
        let lease = budget::files().take(photo.size().min(MAX_FILE));
        let mut source = Self::load(photo, sparse)?;
        source.lease = Some(lease);
        Ok(source)
    }

    fn load(photo: &PhotoFile, sparse: bool) -> Result<Self, FsError> {
        let io = |e: std::io::Error| FsError::from_io(&e, photo.path());
        let (mut bytes, len) = head(photo)?;
        let file = photo.file();
        let mut read = bytes.len() as u64;
        if sparse && raw::may_be_sparse(&bytes) && bytes.len() < len {
            let sparse = || Ok(raw::read_sparse(file, len, &bytes));
            (bytes, read) = guarded(sparse)?.map_err(io)?;
        } else {
            bytes.reserve_exact(len.saturating_sub(bytes.len()));
            // a file that grows meanwhile stays as long as it was
            let rest = file.take(len as u64 - read).read_to_end(&mut bytes);
            read += rest.map_err(io)? as u64;
        }
        Self::new(bytes, read)
    }

    fn new(bytes: Vec<u8>, read: u64) -> Result<Self, FsError> {
        let kind = guarded(|| {
            kind_of(&bytes).ok_or_else(|| fail(FsErrorCode::UnsupportedImage, "not an image"))
        })?;
        Ok(Self {
            kind,
            bytes,
            read,
            lease: None,
        })
    }

    #[cfg(test)]
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self, FsError> {
        let read = bytes.len() as u64;
        Self::new(bytes, read)
    }

    /// The content type under which any browser shows the file as it is, the right way up.
    pub fn browser_type(&self) -> Option<&'static str> {
        let Kind::Image(format) = self.kind else {
            return None;
        };
        // browsers do not agree on the EXIF orientation outside of JPEG
        let upright = || {
            let blocks = craft_metadata::embedded_ref(&self.bytes);
            let turn = blocks.exif().map(craft_metadata::edit::exif_orientation);
            turn.unwrap_or(1) == 1
        };
        match format {
            Format::Jpeg => {
                // 12 bits, arithmetic coding, lossless: only we can read those
                let rare = craft_image_codecs::jpeg_info(&self.bytes)
                    .is_some_and(|info| info.whole_coefficients);
                (!rare).then_some("image/jpeg")
            }
            Format::Png => upright().then_some("image/png"),
            Format::WebP => upright().then_some("image/webp"),
            Format::Gif => Some("image/gif"),
            Format::Bmp => Some("image/bmp"),
            Format::Ico => Some("image/x-icon"),
            Format::Avif => Some("image/avif"),
            _ => None,
        }
    }

    /// What there is to decode; for a raw a preview of at least `min_side`, or the largest one.
    pub fn still(self, min_side: Option<u32>) -> Result<Still, FsError> {
        guarded(|| Still::new(self, min_side))
    }

    /// The small picture a HEIC carries, if it is a small version of the whole one with a long
    /// side of at least `min_side`. Any doubt or damage: `None`.
    pub fn heic_thumbnail(&self, min_side: u32) -> Option<Picture> {
        if self.kind != Kind::Image(Format::Heif) {
            return None;
        }
        guarded(|| {
            let whole = craft_heif::probe(&self.bytes).map_err(heif_error)?;
            let options = craft_heif::Options {
                max_pixels: 4_000_000,
                chroma: craft_heif::Chroma::Apple,
                ..Default::default()
            };
            let Some(small) = craft_heif::decode_thumbnail(&self.bytes, min_side, &options)
                .map_err(heif_error)?
            else {
                return Ok(None);
            };
            let (w, h) = (f64::from(small.width), f64::from(small.height));
            let shape = f64::from(whole.width) / f64::from(whole.height);
            if small.width.max(small.height) < min_side || (w / h / shape - 1.0).abs() > 0.02 {
                return Ok(None);
            }
            let layout = if small.has_alpha {
                ChannelLayout::Rgba
            } else {
                ChannelLayout::Rgb
            };
            let mut img = Image::from_u16(small.width, small.height, layout, &small.data)
                .map_err(codec_error)?;
            img.icc = small.icc;
            img.cicp = Some(Cicp {
                primaries: small.colour.primaries,
                transfer: small.colour.transfer,
                matrix: small.colour.matrix,
                full_range: small.colour.full_range,
            });
            finish(img).map(Some)
        })
        .ok()
        .flatten()
    }
}

/// What gets decoded: a file, or the preview inside a raw.
pub struct Still {
    kind: Kind,
    bytes: Vec<u8>,
    /// Orientation from outside; the picture's own one is ignored then.
    turn: Option<u16>,
    adobe_rgb: bool,
    /// As displayed.
    pub width: u32,
    pub height: u32,
    /// Estimate of the memory decoding takes, without the file (A17).
    pub need: u64,
    /// The file in its pot.
    lease: Option<Lease>,
}

impl Still {
    fn new(source: Source, min_side: Option<u32>) -> Result<Self, FsError> {
        let mut still = Self {
            kind: source.kind,
            bytes: source.bytes,
            turn: None,
            adobe_rgb: false,
            width: 0,
            height: 0,
            need: 0,
            lease: source.lease,
        };
        if still.kind == Kind::Raw {
            if let Some(preview) = raw::preview(&still.bytes, min_side) {
                still.kind = match craft_image_codecs::detect(&preview.bytes) {
                    Some(f @ (Format::Jpeg | Format::Jxl | Format::Tiff)) => Kind::Image(f),
                    _ => return Err(fail(FsErrorCode::UnsupportedFormat, "unknown preview")),
                };
                still.bytes = preview.bytes;
                if let Some(lease) = &mut still.lease {
                    lease.shrink(still.bytes.len() as u64);
                }
                still.turn = Some(preview.turn);
                still.adobe_rgb = preview.adobe_rgb;
            } else if source.read == still.bytes.len() as u64
                && craft_image_codecs::detect(&still.bytes) == Some(Format::Tiff)
            {
                // looks like a raw, but may be a picture all the same
                still.kind = Kind::Image(Format::Tiff);
            } else {
                return Err(fail(
                    FsErrorCode::UnsupportedFormat,
                    "a raw without a preview",
                ));
            }
        }
        let header = Header::read(still.kind, &still.bytes)?;
        (still.width, still.height) = (header.width, header.height);
        if let Some(turn) = still.turn {
            let own = match still.kind {
                Kind::Image(Format::Jpeg) => jpeg_orientation(&still.bytes),
                Kind::Image(Format::Tiff) => craft_image_codecs::tiff_orientation(&still.bytes),
                _ => 1,
            };
            if swaps(own) != swaps(turn) {
                (still.width, still.height) = (header.height, header.width);
            }
        }
        still.need = header.decoding;
        Ok(still)
    }

    /// Within the limits for decoding?
    pub fn check(&self) -> Result<(), FsError> {
        let pixels = u64::from(self.width) * u64::from(self.height);
        if self.width.max(self.height) > MAX_SIDE || pixels > MAX_PIXELS {
            return Err(fail(FsErrorCode::ImageTooLarge, "too many pixels"));
        }
        if pixels == 0 {
            return Err(fail(FsErrorCode::UnsupportedImage, "no pixels"));
        }
        Ok(())
    }

    /// The pixels. Take `need` bytes out of the budget before.
    pub fn decode(self) -> Result<Picture, FsError> {
        self.check()?;
        guarded(|| match self.kind {
            Kind::Image(_) => self.decode_image(),
            Kind::Psd => decode_psd(self.bytes),
            // replaced by its preview in `new`
            Kind::Raw => Err(fail(FsErrorCode::UnsupportedFormat, "a raw in a raw")),
        })
    }

    fn decode_image(self) -> Result<Picture, FsError> {
        let options = DecodeOptions {
            limits: limits(),
            keep_orientation: self.turn.is_some(),
        };
        let mut img =
            craft_image_codecs::decode_with(&self.bytes, &options).map_err(codec_error)?;
        drop(self.bytes);
        if let Some(turn) = self.turn {
            img = img.oriented(turn).map_err(codec_error)?;
        }
        if self.adobe_rgb && img.icc.is_none() && img.layout() == ChannelLayout::Rgb {
            img.icc = Some(Builtin::AdobeRgbCompat.profile().to_bytes().to_vec());
        }
        finish(img)
    }
}

fn limits() -> Limits {
    // four 32-bit samples per pixel at most
    Limits::new(MAX_SIDE, MAX_SIDE, MAX_PIXELS, MAX_PIXELS * 16)
}

fn swaps(orientation: u16) -> bool {
    (5..=8).contains(&orientation)
}

fn jpeg_orientation(bytes: &[u8]) -> u16 {
    craft_metadata::inspect_jpeg(bytes)
        .and_then(|j| j.exif)
        .map_or(1, |exif| craft_metadata::edit::exif_orientation(&exif))
}

/// Size as displayed and memory for decoding, from the header alone.
pub struct Header {
    pub width: u32,
    pub height: u32,
    decoding: u64,
}

impl Header {
    /// `bytes` may be the start of a file for JPEG and PSD.
    pub fn read(kind: Kind, bytes: &[u8]) -> Result<Self, FsError> {
        let broken = || fail(FsErrorCode::UnsupportedImage, "no readable header");
        let probe = || craft_image_codecs::probe_size(bytes).map_err(codec_error);
        // bytes per pixel at the peak: the decoder's buffers and what they are converted into,
        // measured with 12 megapixel files
        let ((width, height), per_pixel, extra) = match kind {
            Kind::Raw => return Err(broken()),
            Kind::Psd => {
                let h = craft_psd::Header::from_bytes(bytes).map_err(psd_error)?;
                let planes = u64::from(h.channels) * u64::from(h.depth.div_ceil(8));
                ((h.width, h.height), planes * 2 + 4, 0)
            }
            Kind::Image(format) => match format {
                Format::Jpeg => {
                    let info = craft_image_codecs::jpeg_info(bytes).ok_or_else(broken)?;
                    let per_pixel = match info.layout {
                        ChannelLayout::Gray => 1,
                        ChannelLayout::Rgb => 3,
                        _ => 8,
                    };
                    let size = probe()?;
                    let turned = jpeg_orientation(bytes) != 1;
                    let per_pixel = if turned { per_pixel * 2 } else { per_pixel };
                    (size, per_pixel, info.held_coefficients)
                }
                Format::Heif => {
                    let info = craft_heif::probe(bytes).map_err(heif_error)?;
                    let coded = u64::from(info.coded_width) * u64::from(info.coded_height);
                    let turned =
                        (info.width > info.height) != (info.coded_width > info.coded_height);
                    let per_pixel = if turned { 22 } else { 16 };
                    ((info.width, info.height), 0, coded * per_pixel)
                }
                Format::Jxl => (headers::jxl_size(bytes).ok_or_else(broken)?, 40, 0),
                Format::Avif => {
                    let size = headers::heif_info(bytes).and_then(|i| i.size);
                    (size.ok_or_else(broken)?, 4, 0)
                }
                Format::Pnm => {
                    let (w, h, deep) = headers::pnm_size(bytes).ok_or_else(broken)?;
                    ((w, h), if deep { 18 } else { 4 }, 0)
                }
                Format::Tiff => {
                    let info = craft_image_codecs::tiff_info(bytes).map_err(codec_error)?;
                    let page = info.default_page().and_then(|i| info.pages.get(i));
                    let deep = page.map_or(16, |p| u64::from(p.bits_per_sample.div_ceil(8)));
                    let samples = page.map_or(4, |p| u64::from(p.samples_per_pixel));
                    (probe()?, deep * samples + 6, 0)
                }
                Format::Png => {
                    let deep = bytes.get(24).is_some_and(|&bits| bits > 8);
                    (probe()?, if deep { 12 } else { 4 }, 0)
                }
                Format::Hdr => (probe()?, 18, 0),
                Format::Gif | Format::WebP => (probe()?, 8, 0),
                _ => (probe()?, 4, 0),
            },
        };
        let pixels = u64::from(width) * u64::from(height);
        Ok(Self {
            width,
            height,
            decoding: pixels.saturating_mul(per_pixel).saturating_add(extra),
        })
    }
}

/// Whatever a decoder returned, as a [`Picture`].
fn finish(mut img: Image) -> Result<Picture, FsError> {
    let layout = img.layout();
    let (width, height) = img.dimensions();
    let fits = |icc: &[u8]| {
        Profile::parse(icc).is_ok_and(|p| match p.color_space {
            ColorSpace::Gray => layout.is_gray(),
            ColorSpace::Rgb => layout.is_rgb(),
            ColorSpace::Cmyk => layout.is_cmyk(),
            ColorSpace::Lab => layout.is_lab(),
            _ => false,
        })
    };
    if !img.icc.as_deref().is_none_or(fits) {
        img.icc = None;
    }
    let float = img.sample_type().is_float();
    let hdr = img.icc.is_none() && img.cicp.is_some_and(Cicp::is_hdr);
    let huge_icc = img.icc.as_ref().is_some_and(|icc| icc.len() > MAX_ICC);
    // gray over a coloured ground is no longer gray, and its profile no longer fits
    let see_through = layout.has_alpha() && img.has_translucency();
    let gray_on_ground = layout == ChannelLayout::GrayA && see_through && img.icc.is_some();
    let convert = !(layout.is_gray() || layout.is_rgb());

    if convert || float || hdr || huge_icc || gray_on_ground {
        if float && img.icc.is_none() && (img.cicp.is_none() || layout.is_gray()) {
            // plain numbers are linear light
            let rgb = if layout.has_alpha() {
                ChannelLayout::Rgba
            } else {
                ChannelLayout::Rgb
            };
            if layout != rgb {
                img = img.convert(rgb, SampleType::F32);
            }
            img.cicp = Some(Cicp {
                primaries: 1,
                transfer: Cicp::TRANSFER_LINEAR,
                matrix: 0,
                full_range: true,
            });
        }
        let options = TransformOptions {
            precise_float: false,
            ..Default::default()
        };
        let rgba = img
            .to_display_rgba8(builtin::srgb(), options, &limits())
            .map_err(codec_error)?;
        drop(img);
        let gray = layout.is_gray() && !see_through;
        return Ok(Picture {
            width,
            height,
            gray,
            data: if gray {
                every_fourth(rgba)
            } else {
                on_ground(rgba)
            },
            icc: None,
        });
    }

    if img.icc.is_none() && layout.is_rgb() {
        // a HEIC or PNG may say "Display P3" with a number instead of a profile
        img.icc = match img.cicp.map(|c| c.primaries) {
            Some(12) => Some(Builtin::DisplayP3),
            Some(9) => Some(Builtin::Rec2020),
            _ => None,
        }
        .map(|p| p.profile().to_bytes().to_vec());
    }
    if img.sample_type() != SampleType::U8 {
        let small = img.convert(layout, SampleType::U8);
        img = small.with_icc(img.icc.take());
    }
    let mut icc = img.icc.take();
    let gray = layout.is_gray() && !see_through;
    let data = match layout {
        ChannelLayout::Gray | ChannelLayout::Rgb => img.into_data(),
        ChannelLayout::GrayA if gray => {
            let ga = img.into_data();
            ga.as_chunks::<2>().0.iter().map(|px| px[0]).collect()
        }
        ChannelLayout::GrayA => {
            icc = None;
            on_ground(img.convert(ChannelLayout::Rgba, SampleType::U8).into_data())
        }
        _ => on_ground(img.into_data()),
    };
    Ok(Picture {
        width,
        height,
        gray,
        data,
        icc,
    })
}

/// RGBA over [`GROUND`], as RGB in the same buffer.
fn on_ground(mut data: Vec<u8>) -> Vec<u8> {
    let pixels = data.len() / 4;
    for i in 0..pixels {
        let alpha = u32::from(data[i * 4 + 3]);
        for c in 0..3 {
            let v = u32::from(data[i * 4 + c]);
            data[i * 3 + c] = match alpha {
                255 => v as u8,
                a => ((v * a + u32::from(GROUND[c]) * (255 - a) + 127) / 255) as u8,
            };
        }
    }
    data.truncate(pixels * 3);
    data.shrink_to_fit();
    data
}

/// The red samples of RGBA pixels that are gray anyway.
fn every_fourth(data: Vec<u8>) -> Vec<u8> {
    data.as_chunks::<4>().0.iter().map(|px| px[0]).collect()
}

/// The merged image of a Photoshop file; layers are not put together.
fn decode_psd(bytes: Vec<u8>) -> Result<Picture, FsError> {
    // reads the layers' pixels only when asked for them
    let psd = PsdFile::from_source(craft_psd::Source::new(bytes)).map_err(psd_error)?;
    if psd.has_real_merged_data() == Some(false) {
        return Err(fail(FsErrorCode::UnsupportedFormat, "no merged image"));
    }
    let h = psd.header.clone();
    let n = h.width as usize * h.height as usize;
    let opaque = !psd.merged_has_alpha();
    let icc = psd.icc_profile().map(<[u8]>::to_vec);
    let image = |layout, data| Image::from_u8(h.width, h.height, layout, data).map_err(codec_error);
    let max = limits().max_alloc;

    if h.color_mode == ColorMode::Cmyk && opaque && matches!(h.depth, 8 | 16) {
        // stored as light, not as ink, and the most significant byte first
        let planes = psd.decode_merged_within(max).map_err(psd_error)?;
        drop(psd);
        let step = usize::from(h.depth / 8);
        let mut inks = vec![0u8; n * 4];
        for (c, plane) in planes.chunks_exact(n * step).take(4).enumerate() {
            for (px, v) in inks
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(plane.chunks_exact(step))
            {
                px[c] = 255 - v[0];
            }
        }
        return finish(image(ChannelLayout::Cmyk, inks)?.with_icc(icc));
    }
    let rgba = if h.depth == 32 {
        // linear light, comes out with the sRGB curve
        let float = psd.composite_f32_within(max * 2).map_err(psd_error)?;
        let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        float.data.iter().flat_map(|px| px.map(to_u8)).collect()
    } else {
        psd.composite_rgba8_within(max).map_err(psd_error)?.data
    };
    drop(psd);
    let gray = matches!(
        h.color_mode,
        ColorMode::Bitmap | ColorMode::Grayscale | ColorMode::Duotone
    );
    let icc = icc.filter(|_| {
        h.depth != 32 && (gray || matches!(h.color_mode, ColorMode::Rgb | ColorMode::Indexed))
    });
    if gray && opaque {
        return finish(image(ChannelLayout::Gray, every_fourth(rgba))?.with_icc(icc));
    }
    finish(image(ChannelLayout::Rgba, rgba)?.with_icc(icc))
}

fn codec_error(e: CodecError) -> FsError {
    let code = match &e {
        CodecError::Unsupported { .. } => FsErrorCode::UnsupportedFormat,
        CodecError::LimitExceeded(_) => FsErrorCode::ImageTooLarge,
        _ => FsErrorCode::UnsupportedImage,
    };
    fail(code, e.to_string())
}

fn heif_error(e: craft_heif::Error) -> FsError {
    let code = match &e {
        craft_heif::Error::Unsupported(_) => FsErrorCode::UnsupportedFormat,
        craft_heif::Error::Limit(_) => FsErrorCode::ImageTooLarge,
        craft_heif::Error::Malformed(_) => FsErrorCode::UnsupportedImage,
    };
    fail(code, e.to_string())
}

fn psd_error(e: PsdError) -> FsError {
    let code = match &e {
        PsdError::Unsupported(_) | PsdError::UnsupportedVersion(_) => {
            FsErrorCode::UnsupportedFormat
        }
        PsdError::LimitExceeded(_) | PsdError::OutOfMemory(_) => FsErrorCode::ImageTooLarge,
        _ => FsErrorCode::UnsupportedImage,
    };
    fail(code, e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg::*;
    use craft_heif::testdata::Prop;
    use image::{DynamicImage, GrayImage, Luma};
    use std::fs;

    fn try_decode(bytes: &[u8]) -> Result<Picture, FsError> {
        Source::from_bytes(bytes.to_vec())?.still(None)?.decode()
    }

    #[track_caller]
    fn decode(bytes: &[u8]) -> Picture {
        try_decode(bytes).unwrap()
    }

    #[track_caller]
    fn code(bytes: &[u8]) -> FsErrorCode {
        try_decode(bytes).unwrap_err().code
    }

    fn p3() -> Vec<u8> {
        Builtin::DisplayP3.profile().to_bytes().to_vec()
    }

    fn rgb(w: u32, h: u32, layout: ChannelLayout, data: Vec<u8>) -> Image {
        Image::from_u8(w, h, layout, data).unwrap()
    }

    /// Every format of design §4.4 that is decoded, with the size of its picture.
    fn every_format() -> Vec<(&'static str, Vec<u8>, (u32, u32))> {
        let (w, h) = (120, 80);
        let mut files = vec![
            ("jpeg", jpeg(&motif(w, h), None, None), (w, h)),
            ("tiff16", tiff16(w, h), (w, h)),
            ("heic", heic(w, h, vec![], None), (w, h)),
            ("jxl", jxl(w, h, None), (w, h)),
            ("psd", psd(w, h, None, None), (w, h)),
            ("hdr", encoded_from(&linear(w, h), Format::Hdr), (w, h)),
            ("pfm", encoded_from(&linear(w, h), Format::Pnm), (w, h)),
            ("dng", dng(1, 1 << 20), (1200, 900)),
        ];
        for (name, format) in [
            ("png", Format::Png),
            ("webp", Format::WebP),
            ("gif", Format::Gif),
            ("bmp", Format::Bmp),
            ("ico", Format::Ico),
            ("tiff", Format::Tiff),
            ("tga", Format::Tga),
            ("qoi", Format::Qoi),
            ("ppm", Format::Pnm),
        ] {
            files.push((name, encoded(format, w, h), (w, h)));
        }
        files
    }

    #[test]
    fn every_format_whole_and_cut() {
        for (name, file, size) in every_format() {
            let source = Source::from_bytes(file.clone()).unwrap();
            let still = source.still(None).unwrap();
            assert_eq!((still.width, still.height), size, "{name}: size before");
            let pixels = u64::from(size.0) * u64::from(size.1);
            assert!(still.need >= pixels * 3, "{name}: {}", still.need);
            let p = still.decode().unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!((p.width, p.height), size, "{name}");
            assert_eq!(p.data.len(), (size.0 * size.1 * 3) as usize, "{name}");
            assert_upright(&p, 12);
            // a cut file is an error or, where the decoder is kind, a picture of the same size
            for part in [0, 1, 7, 40, 60, 95] {
                let cut = &file[..file.len() * part / 100];
                match try_decode(cut) {
                    Ok(p) => assert_eq!((p.width, p.height), size, "{name} at {part} %"),
                    Err(e) => assert!(
                        matches!(
                            e.code,
                            FsErrorCode::UnsupportedImage | FsErrorCode::UnsupportedFormat
                        ),
                        "{name} at {part} %: {e}"
                    ),
                }
            }
        }
    }

    #[test]
    fn exif_turns_exactly_once() {
        for o in 1..=8 {
            let img = stored(&motif(120, 80), o);
            let file = jpeg(&img, Some(&turned(o)), None);
            let still = Source::from_bytes(file).unwrap().still(None).unwrap();
            assert_eq!((still.width, still.height), (120, 80), "{o}");
            let p = still.decode().unwrap();
            assert_eq!((p.width, p.height), (120, 80), "{o}");
            assert_upright(&p, 12);

            let source = Source::from_bytes(dng(o, 1 << 20)).unwrap();
            assert_eq!(source.kind, Kind::Raw);
            let still = source.still(Some(256)).unwrap();
            assert_eq!((still.width, still.height), (320, 240), "raw {o}");
            assert_upright(&still.decode().unwrap(), 12);
        }
    }

    #[test]
    fn heic_and_jxl_ignore_the_exif_orientation() {
        // turned a quarter to the left by the container, and EXIF tells the same story again
        let upright = motif(96, 64);
        let img = image::imageops::rotate90(&upright);
        for exif in [None, Some(turned(6)), Some(turned(8))] {
            let file = heic_of(&img, vec![Prop::Irot(1)], exif, None);
            let still = Source::from_bytes(file).unwrap().still(None).unwrap();
            assert_eq!((still.width, still.height), (96, 64));
            assert_upright(&still.decode().unwrap(), 12);
        }
        assert_upright(&decode(&jxl(120, 80, Some(6))), 12);
    }

    #[test]
    fn the_colour_profile_stays() {
        let icc = p3();
        assert_eq!(
            decode(&jpeg(&motif(40, 40), None, Some(&icc))).icc,
            Some(icc.clone())
        );
        assert_eq!(decode(&jpeg(&motif(40, 40), None, None)).icc, None);
        let heic_icc = |props| decode(&heic(64, 32, props, None)).icc;
        assert_eq!(heic_icc(vec![Prop::Icc(icc.clone())]), Some(icc.clone()));
        assert_eq!(heic_icc(vec![]), None);
        assert_eq!(
            heic_icc(vec![Prop::Nclx(12, 13, 6, true)]),
            Some(icc.clone()),
            "Display P3 told by a number becomes a profile"
        );
        assert_eq!(decode(&psd(40, 40, Some(&icc), None)).icc, Some(icc));
        // nonsense and a profile for another kind of picture are dropped
        assert_eq!(
            decode(&jpeg(&motif(40, 40), None, Some(b"no profile"))).icc,
            None
        );
        let gray = Builtin::GrayGamma22.profile().to_bytes();
        assert_eq!(decode(&jpeg(&motif(40, 40), None, Some(&gray))).icc, None);
    }

    #[test]
    fn a_huge_profile_is_applied_instead() {
        let mut icc = p3();
        icc.resize(MAX_ICC + 4, 0);
        let len = (icc.len() as u32).to_be_bytes();
        icc[..4].copy_from_slice(&len);
        assert!(Profile::parse(&icc).is_ok());
        let p = decode(&jpeg(&motif(40, 40), None, Some(&icc)));
        assert_eq!(p.icc, None);
        // more vivid than its numbers said
        assert!(corners(&p)[1][1] > GREEN[1] + 3, "{:?}", corners(&p));
        assert_near(corners(&p)[3], WHITE, 6);
    }

    #[test]
    fn gray_stays_gray() {
        let img = GrayImage::from_fn(60, 40, |x, _| Luma([if x < 30 { 60 } else { 180 }]));
        let img = DynamicImage::ImageLuma8(img);
        let icc = Builtin::GrayGamma22.profile().to_bytes();
        let p = decode(&jpeg_of(&img, None, Some(&icc)));
        assert!(p.gray);
        assert_eq!(p.data.len(), 60 * 40);
        assert_eq!(p.icc.as_deref(), Some(&icc[..]));
        assert_near(corners(&p)[0], [60; 3], 3);
        assert_near(corners(&p)[1], [180; 3], 3);
        // 16 bits, opaque alpha, floating point
        let deep = Image::from_u16(
            2,
            1,
            ChannelLayout::GrayA,
            &[0x4000, 0xFFFF, 0xFFFF, 0xFFFF],
        );
        let p = decode(&encoded_from(&deep.unwrap(), Format::Png));
        assert!(p.gray);
        assert_eq!(p.data, [64, 255]);
        let float = Image::from_f32(3, 1, ChannelLayout::Gray, &[0.0, 0.2140, 7.0]).unwrap();
        let p = decode(&encoded_from(&float, Format::Pnm));
        assert!(p.gray);
        assert!(p.data[1].abs_diff(127) <= 1, "{:?}", p.data);
        assert_eq!((p.data[0], p.data[2]), (0, 255), "clipped above white");
    }

    #[test]
    fn cmyk_becomes_srgb() {
        // no ink, full cyan, full magenta, full black
        let inks = [0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 255];
        let img = rgb(4, 1, ChannelLayout::Cmyk, inks.to_vec());
        let plain = decode(&encoded_from(&img, Format::Tiff));
        assert!(!plain.gray);
        assert_eq!(plain.data[..3], [255; 3]);
        assert_near([plain.data[9], plain.data[10], plain.data[11]], [0; 3], 40);

        let icc = Builtin::CoatedFogra39.profile().to_bytes().to_vec();
        for format in [Format::Tiff, Format::Jpeg] {
            let big: Vec<u8> = inks.chunks(4).flat_map(|px| px.repeat(32)).collect();
            let img = rgb(128, 32, ChannelLayout::Cmyk, big.repeat(32));
            let p = decode(&encoded_from(&img.with_icc(Some(icc.clone())), format));
            assert_eq!(p.icc, None, "{format:?}");
            let at = |x: usize| [p.data[x * 3], p.data[x * 3 + 1], p.data[x * 3 + 2]];
            assert_near(at(16), [255; 3], 6);
            // printing cyan is no monitor cyan
            assert_near(at(48), [0, 158, 224], 30);
            assert_near(at(80), [228, 0, 124], 30);
        }
    }

    #[test]
    fn transparency_shows_the_ground() {
        // opaque red, half green, nothing at all
        let px = [255, 0, 0, 255, 0, 255, 0, 128, 9, 9, 9, 0];
        for format in [Format::Png, Format::WebP, Format::Tiff] {
            let img = rgb(3, 1, ChannelLayout::Rgba, px.to_vec());
            let p = decode(&encoded_from(&img, format));
            assert_eq!(p.data[..3], [255, 0, 0], "{format:?}");
            assert_near([p.data[3], p.data[4], p.data[5]], [14, 143, 19], 2);
            assert_eq!(p.data[6..], GROUND, "{format:?}");
        }
        let gray = rgb(2, 1, ChannelLayout::GrayA, vec![200, 255, 200, 0]);
        let icc = Builtin::GrayGamma22.profile().to_bytes().to_vec();
        for icc in [None, Some(icc)] {
            let p = decode(&encoded_from(&gray.clone().with_icc(icc), Format::Png));
            assert!(!p.gray, "the ground is not gray");
            assert_near([p.data[0], p.data[1], p.data[2]], [200; 3], 4);
            assert_eq!(p.data[3..], GROUND);
            assert_eq!(p.icc, None);
        }
    }

    #[test]
    fn photoshop_files() {
        // a file that says it has no merged image
        let mut b = craft_psd::PsdBuilder::new(8, 8);
        b.push_layer(craft_psd::LayerSpec::new(
            "a",
            0,
            0,
            8,
            8,
            craft_psd::PixelData::Rgba8(vec![200; 8 * 8 * 4]),
        ));
        let no_merged = b.to_bytes().unwrap();
        let file = PsdFile::from_bytes(&no_merged).unwrap();
        assert_eq!(file.has_real_merged_data(), Some(false));
        assert_eq!(code(&no_merged), FsErrorCode::UnsupportedFormat);

        // every colour mode and depth, whole and cut: a picture or an error, never a crash
        use craft_psd::testgen::{merged_only, mode_depths};
        for mode in [
            ColorMode::Bitmap,
            ColorMode::Grayscale,
            ColorMode::Indexed,
            ColorMode::Rgb,
            ColorMode::Cmyk,
            ColorMode::Lab,
            ColorMode::Duotone,
        ] {
            for &depth in mode_depths(mode) {
                let raw = craft_psd::Compression::Raw;
                let psd = merged_only(craft_psd::Version::Psd, mode, depth, raw, 20, 10);
                let file = psd.to_bytes().unwrap();
                let p = try_decode(&file).unwrap_or_else(|e| panic!("{mode:?} {depth}: {e}"));
                assert_eq!((p.width, p.height), (20, 10), "{mode:?} {depth}");
                let gray = matches!(
                    mode,
                    ColorMode::Bitmap | ColorMode::Grayscale | ColorMode::Duotone
                );
                assert_eq!(p.gray, gray, "{mode:?} {depth}");
                assert!(try_decode(&file[..file.len() - 20]).is_err());
            }
        }

        // inks are stored as light: 0 is full ink
        let mut psd = merged_only(
            craft_psd::Version::Psd,
            ColorMode::Cmyk,
            8,
            craft_psd::Compression::Raw,
            2,
            1,
        );
        let planes = [255, 0, 255, 255, 255, 255, 255, 255];
        psd.image_data =
            craft_psd::ImageData::encode(craft_psd::Compression::Raw, &planes, &psd.header)
                .unwrap();
        let p = decode(&psd.to_bytes().unwrap());
        assert_eq!(p.data[..3], [255; 3], "no ink is white");
        assert!(p.data[3] < 40 && p.data[4] > 120, "cyan: {:?}", p.data);
    }

    #[test]
    fn the_embedded_heic_thumbnail() {
        let big = motif(1024, 768);
        let small = motif(512, 384);
        let open =
            |img, props, thumb| Source::from_bytes(heic_of(img, props, None, thumb)).unwrap();
        let source = open(&big, vec![Prop::Icc(p3())], Some(&small));
        let p = source.heic_thumbnail(256).unwrap();
        assert_eq!((p.width, p.height), (512, 384));
        assert_upright(&p, 12);
        assert_eq!(p.icc, Some(p3()), "the profile of the whole picture");
        assert!(source.heic_thumbnail(512).is_some());
        assert!(source.heic_thumbnail(513).is_none(), "too small");
        assert!(open(&big, vec![], None).heic_thumbnail(256).is_none());
        // a crop the thumbnail knows nothing of
        let cropped = open(&big, vec![Prop::Clap(400, 700, 0, 0)], Some(&small));
        assert!(cropped.heic_thumbnail(256).is_none());
        let no_heic = Source::from_bytes(jpeg(&small, None, None)).unwrap();
        assert!(no_heic.heic_thumbnail(1).is_none());
    }

    #[test]
    fn the_content_decides_not_the_name() {
        assert_eq!(
            kind_of(&encoded(Format::Png, 8, 8)),
            Some(Kind::Image(Format::Png))
        );
        assert_eq!(kind_of(&dng(1, 1000)), Some(Kind::Raw));
        assert_eq!(kind_of(&tiff16(8, 8)), Some(Kind::Image(Format::Tiff)));
        assert_eq!(kind_of(&psd(8, 8, None, None)), Some(Kind::Psd));
        assert_eq!(kind_of(b"hello, not a picture"), None);
        assert_eq!(code(b"hello, not a picture"), FsErrorCode::UnsupportedImage);
        assert_eq!(code(b""), FsErrorCode::UnsupportedImage);
        // known, but not to be decoded here
        assert_eq!(code(&avif(80, 60, false)), FsErrorCode::UnsupportedFormat);
    }

    /// `jpeg` with another size in its frame header.
    fn claiming(mut jpeg: Vec<u8>, w: u16, h: u16) -> Vec<u8> {
        let sof = jpeg
            .windows(2)
            .position(|m| m == [0xFF, 0xC0])
            .expect("a baseline frame");
        jpeg[sof + 5..sof + 7].copy_from_slice(&h.to_be_bytes());
        jpeg[sof + 7..sof + 9].copy_from_slice(&w.to_be_bytes());
        jpeg
    }

    #[test]
    fn too_many_pixels_are_refused_before_decoding() {
        let small = jpeg(&motif(16, 16), None, None);
        for (w, h) in [
            (65_535, 65_535),
            (65_535, 1),
            (16_385, 10),
            (10_001, 10_001),
        ] {
            assert_eq!(
                code(&claiming(small.clone(), w, h)),
                FsErrorCode::ImageTooLarge
            );
            let png = png_claiming(encoded(Format::Png, 8, 8), w.into(), h.into());
            assert_eq!(code(&png), FsErrorCode::ImageTooLarge);
        }
        let ppm = b"P6 65535 65535 255\n123";
        assert_eq!(code(ppm), FsErrorCode::ImageTooLarge);
        assert!(try_decode(&heic(16_416, 32, vec![], None)).is_err());
    }

    #[test]
    fn directories_that_lead_in_circles() {
        for sub in [false, true] {
            let mut t = Tiff::new();
            // the directory will lie right behind the header: it names itself as the next one
            let mut entries = vec![long(0x0100, &[16]), long(0x0101, &[16])];
            if sub {
                entries.push(long(0x014A, &[8]));
                entries.push(long(0x8769, &[8]));
            }
            let at = t.ifd(entries, 8);
            assert_eq!(at, 8);
            let file = t.finish(at);
            assert!(try_decode(&file).is_err());
            let mut raw = file.clone();
            raw.truncate(raw.len() - 4);
            assert!(try_decode(&raw).is_err());
        }
    }

    #[test]
    fn what_a_browser_shows_itself() {
        let browser = |bytes: Vec<u8>| Source::from_bytes(bytes).unwrap().browser_type();
        let of = |format| browser(encoded(format, 8, 8));
        assert_eq!(of(Format::Jpeg), Some("image/jpeg"));
        assert_eq!(of(Format::Png), Some("image/png"));
        assert_eq!(of(Format::WebP), Some("image/webp"));
        assert_eq!(of(Format::Gif), Some("image/gif"));
        assert_eq!(of(Format::Bmp), Some("image/bmp"));
        assert_eq!(of(Format::Ico), Some("image/x-icon"));
        assert_eq!(browser(avif(8, 8, false)), Some("image/avif"));
        for other in [Format::Tiff, Format::Tga, Format::Qoi, Format::Pnm] {
            assert_eq!(of(other), None);
        }
        assert_eq!(browser(heic(32, 32, vec![], None)), None);
        assert_eq!(browser(dng(1, 1000)), None);
        // a turned JPEG is turned by every browser, a turned PNG or WebP is not
        let turned_jpeg = jpeg(&motif(8, 8), Some(&turned(6)), None);
        assert_eq!(browser(turned_jpeg), Some("image/jpeg"));
        for (format, stored) in stored_turned() {
            assert_eq!(browser(stored.clone()), None, "{format:?}");
            let p = decode(&stored);
            assert_eq!((p.width, p.height), (120, 80), "{format:?}");
            assert_upright(&p, 12);
        }
    }

    /// Files that only show the motif upright when their EXIF block is heard.
    fn stored_turned() -> [(Format, Vec<u8>); 2] {
        let img = stored(&motif(120, 80), 6);
        let img = rgb(80, 120, ChannelLayout::Rgb, img.into_raw());
        let png = encoded_from(&img, Format::Png);
        let webp = encoded_from(&img, Format::WebP);
        [
            (Format::Png, png_with_exif(&png, &turned(6))),
            (Format::WebP, webp_with_exif(&webp, 80, 120, &turned(6))),
        ]
    }

    #[test]
    fn a_file_that_is_too_large() {
        let d = tempfile::tempdir().unwrap();
        let huge = d.path().join("huge.jpg");
        // sparse: takes no room on the disk
        fs::File::create(&huge)
            .unwrap()
            .set_len(MAX_FILE + 1)
            .unwrap();
        let e = Source::read(&opened(&huge)).err().unwrap();
        assert_eq!(e.code, FsErrorCode::ImageTooLarge);
        let ok = d.path().join("larger than the head.tif");
        fs::write(&ok, tiff16(200, 100)).unwrap();
        let p = Source::read(&opened(&ok)).unwrap().still(None).unwrap();
        assert_upright(&p.decode().unwrap(), 2);
    }

    #[test]
    fn a_panic_is_an_error() {
        let r: Result<(), _> = guarded(|| std::panic::resume_unwind(Box::new("boom")));
        assert_eq!(r.unwrap_err().code, FsErrorCode::Io);
    }
}
