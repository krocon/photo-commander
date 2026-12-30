//! Made-up pictures for the tests: no private photo ever gets into the repository.
//!
//! The motif is always the same: four quarters in four colours, so a turned or mirrored picture
//! is told from an upright one by looking at four pixels.

use super::decode::Picture;
use crate::folders::LinkGuard;
use crate::photo_file::PhotoFile;
use craft_heif::testdata::{Prop, Spec, build};
use craft_image_codecs::{ChannelLayout, EncodeOptions, Format, Image, encode};
use image::{DynamicImage, Rgb, RgbImage, imageops};

/// A test file, open.
pub fn opened(path: &std::path::Path) -> PhotoFile {
    let guard = LinkGuard::new(vec![path.parent().unwrap().to_path_buf()]);
    PhotoFile::open(path, &guard).unwrap()
}

pub const RED: [u8; 3] = [220, 30, 30];
pub const GREEN: [u8; 3] = [30, 200, 40];
pub const BLUE: [u8; 3] = [40, 50, 210];
pub const WHITE: [u8; 3] = [240, 240, 240];
/// Top left, top right, bottom left, bottom right.
pub const UPRIGHT: [[u8; 3]; 4] = [RED, GREEN, BLUE, WHITE];

fn quarter(x: u32, y: u32, w: u32, h: u32) -> [u8; 3] {
    UPRIGHT[usize::from(x >= w / 2) + 2 * usize::from(y >= h / 2)]
}

pub fn motif(w: u32, h: u32) -> RgbImage {
    RgbImage::from_fn(w, h, |x, y| Rgb(quarter(x, y, w, h)))
}

/// The colours in the middle of the four quarters.
pub fn corners(p: &Picture) -> [[u8; 3]; 4] {
    [(1, 1), (3, 1), (1, 3), (3, 3)].map(|(x, y)| {
        let at = ((p.height * y / 4) * p.width + p.width * x / 4) as usize;
        if p.gray {
            [p.data[at]; 3]
        } else {
            [p.data[at * 3], p.data[at * 3 + 1], p.data[at * 3 + 2]]
        }
    })
}

#[track_caller]
pub fn assert_near(a: [u8; 3], b: [u8; 3], tolerance: u8) {
    let near = a.iter().zip(b).all(|(a, b)| a.abs_diff(b) <= tolerance);
    assert!(near, "{a:?} is not {b:?}");
}

#[track_caller]
pub fn assert_upright(p: &Picture, tolerance: u8) {
    for (seen, wanted) in corners(p).into_iter().zip(UPRIGHT) {
        assert_near(seen, wanted, tolerance);
    }
}

/// What JPEG bytes show, read by another decoder than ours.
pub fn look(jpeg: &[u8]) -> Picture {
    let img = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg).unwrap();
    let gray = img.color() == image::ColorType::L8;
    Picture {
        width: img.width(),
        height: img.height(),
        gray,
        data: if gray {
            img.into_luma8().into_raw()
        } else {
            img.into_rgb8().into_raw()
        },
        icc: craft_metadata::embedded(jpeg).icc,
    }
}

/// How a camera held this way stores the upright `img`: turning it by the EXIF `orientation`
/// gives `img` again.
pub fn stored(img: &RgbImage, orientation: u16) -> RgbImage {
    match orientation {
        2 => imageops::flip_horizontal(img),
        3 => imageops::rotate180(img),
        4 => imageops::flip_vertical(img),
        5 => imageops::flip_horizontal(&imageops::rotate90(img)),
        6 => imageops::rotate270(img),
        7 => imageops::flip_horizontal(&imageops::rotate270(img)),
        8 => imageops::rotate90(img),
        _ => img.clone(),
    }
}

/// A little-endian TIFF, put together from the inside out.
pub struct Tiff(Vec<u8>);

pub struct Entry(u16, u16, u32, Vec<u8>);

pub fn short(tag: u16, v: &[u16]) -> Entry {
    let data = v.iter().flat_map(|v| v.to_le_bytes()).collect();
    Entry(tag, 3, v.len() as u32, data)
}

pub fn long(tag: u16, v: &[u32]) -> Entry {
    let data = v.iter().flat_map(|v| v.to_le_bytes()).collect();
    Entry(tag, 4, v.len() as u32, data)
}

pub fn ascii(tag: u16, s: &str) -> Entry {
    let mut data = s.as_bytes().to_vec();
    data.push(0);
    Entry(tag, 2, data.len() as u32, data)
}

pub fn rational(tag: u16, n: u32, d: u32) -> Entry {
    Entry(tag, 5, 1, [n.to_le_bytes(), d.to_le_bytes()].concat())
}

pub fn srational(tag: u16, n: i32, d: i32) -> Entry {
    Entry(tag, 10, 1, [n.to_le_bytes(), d.to_le_bytes()].concat())
}

pub fn bytes(tag: u16, v: &[u8]) -> Entry {
    Entry(tag, 1, v.len() as u32, v.to_vec())
}

impl Tiff {
    pub fn new() -> Self {
        Self(b"II*\0\0\0\0\0".to_vec())
    }

    /// Returns where the data lies.
    pub fn blob(&mut self, data: &[u8]) -> u32 {
        if !self.0.len().is_multiple_of(2) {
            self.0.push(0);
        }
        let at = self.0.len() as u32;
        self.0.extend_from_slice(data);
        at
    }

    /// Returns where the directory lies.
    pub fn ifd(&mut self, mut entries: Vec<Entry>, next: u32) -> u32 {
        entries.sort_by_key(|e| e.0);
        let mut table = (entries.len() as u16).to_le_bytes().to_vec();
        for Entry(tag, kind, count, mut data) in entries {
            if data.len() > 4 {
                data = self.blob(&data).to_le_bytes().to_vec();
            }
            data.resize(4, 0);
            table.extend(tag.to_le_bytes());
            table.extend(kind.to_le_bytes());
            table.extend(count.to_le_bytes());
            table.extend(data);
        }
        table.extend(next.to_le_bytes());
        self.blob(&table)
    }

    pub fn finish(mut self, first: u32) -> Vec<u8> {
        self.0[4..8].copy_from_slice(&first.to_le_bytes());
        self.0
    }
}

pub fn exif(ifd0: Vec<Entry>, sub: Vec<Entry>) -> Vec<u8> {
    let mut t = Tiff::new();
    let mut ifd0 = ifd0;
    if !sub.is_empty() {
        let at = t.ifd(sub, 0);
        ifd0.push(long(0x8769, &[at]));
    }
    let first = t.ifd(ifd0, 0);
    t.finish(first)
}

pub fn turned(orientation: u16) -> Vec<u8> {
    exif(vec![short(0x0112, &[orientation])], vec![])
}

/// One marker segment.
pub fn segment(marker: u8, data: &[u8]) -> Vec<u8> {
    let mut s = vec![0xFF, marker];
    s.extend(((data.len() + 2) as u16).to_be_bytes());
    s.extend(data);
    s
}

pub fn jpeg(img: &RgbImage, exif: Option<&[u8]>, icc: Option<&[u8]>) -> Vec<u8> {
    jpeg_of(&DynamicImage::ImageRgb8(img.clone()), exif, icc)
}

pub fn jpeg_of(img: &DynamicImage, exif: Option<&[u8]>, icc: Option<&[u8]>) -> Vec<u8> {
    let mut plain = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut plain, 92);
    img.write_with_encoder(encoder).unwrap();
    let mut out = plain[..2].to_vec();
    if let Some(exif) = exif {
        out.extend(segment(0xE1, &[b"Exif\0\0", exif].concat()));
    }
    let chunks: Vec<&[u8]> = icc.unwrap_or_default().chunks(65_000).collect();
    for (i, chunk) in chunks.iter().enumerate() {
        let head = [&b"ICC_PROFILE\0"[..], &[i as u8 + 1, chunks.len() as u8]].concat();
        out.extend(segment(0xE2, &[&head, *chunk].concat()));
    }
    out.extend(&plain[2..]);
    out
}

/// The motif through craft's encoder.
pub fn encoded(format: Format, w: u32, h: u32) -> Vec<u8> {
    let img = Image::from_u8(w, h, ChannelLayout::Rgb, motif(w, h).into_raw()).unwrap();
    encode(&img, format, &EncodeOptions::default()).unwrap()
}

/// The PNG with another size in its header.
pub fn png_claiming(mut png: Vec<u8>, w: u32, h: u32) -> Vec<u8> {
    png[16..20].copy_from_slice(&w.to_be_bytes());
    png[20..24].copy_from_slice(&h.to_be_bytes());
    let crc = crc32(&png[12..29]);
    png[29..33].copy_from_slice(&crc.to_be_bytes());
    png
}

/// The PNG with an EXIF block right behind its header.
pub fn png_with_exif(png: &[u8], exif: &[u8]) -> Vec<u8> {
    let body = [&b"eXIf"[..], exif].concat();
    let len = (exif.len() as u32).to_be_bytes();
    let crc = crc32(&body).to_be_bytes();
    [&png[..33], &len, &body, &crc, &png[33..]].concat()
}

fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(!0u32, |crc, &b| {
        (0..8).fold(crc ^ u32::from(b), |c, _| {
            c >> 1 ^ if c & 1 == 1 { 0xEDB8_8320 } else { 0 }
        })
    })
}

/// The simple WebP file in an extended one, with an EXIF block.
pub fn webp_with_exif(webp: &[u8], w: u32, h: u32, exif: &[u8]) -> Vec<u8> {
    let chunk = |kind: &[u8; 4], data: &[u8]| {
        let mut c = [&kind[..], &(data.len() as u32).to_le_bytes(), data].concat();
        c.resize(c.len().next_multiple_of(2), 0);
        c
    };
    let mut head = vec![0x08, 0, 0, 0];
    head.extend(&(w - 1).to_le_bytes()[..3]);
    head.extend(&(h - 1).to_le_bytes()[..3]);
    let body = [
        b"WEBP".to_vec(),
        chunk(b"VP8X", &head),
        webp[12..].to_vec(),
        chunk(b"EXIF", exif),
    ]
    .concat();
    chunk(b"RIFF", &body)
}

pub fn encoded_from(img: &Image, format: Format) -> Vec<u8> {
    encode(img, format, &EncodeOptions::default()).unwrap()
}

pub fn tiff16(w: u32, h: u32) -> Vec<u8> {
    let data: Vec<u16> = motif(w, h).iter().map(|&v| u16::from(v) * 257).collect();
    let img = Image::from_u16(w, h, ChannelLayout::Rgb, &data).unwrap();
    encoded_from(&img, Format::Tiff)
}

/// Linear light, as Radiance and PFM files hold it.
pub fn linear(w: u32, h: u32) -> Image {
    let lin = |v: &u8| {
        let v = f32::from(*v) / 255.0;
        if v <= 0.040_45 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    let data: Vec<f32> = motif(w, h).iter().map(lin).collect();
    Image::from_f32(w, h, ChannelLayout::Rgb, &data).unwrap()
}

pub fn jxl(w: u32, h: u32, orientation: Option<u16>) -> Vec<u8> {
    let pixels = motif(w, h).into_raw();
    let image = craft_jxl::ImageRef {
        width: w,
        height: h,
        layout: craft_jxl::Layout::Rgb,
        samples: craft_jxl::Samples::U8(&pixels),
    };
    let metadata = craft_jxl::Metadata {
        exif: orientation.map(turned),
        ..Default::default()
    };
    craft_jxl::encode(&image, craft_jxl::EncodeOptions::default(), &metadata).unwrap()
}

/// Full range, BT.601.
fn ycc([r, g, b]: [u8; 3]) -> [u16; 3] {
    let [r, g, b] = [r, g, b].map(f64::from);
    let y = 0.299 * r + 0.587 * g + 0.114 * b;
    [y, (b - y) / 1.772 + 128.0, (r - y) / 1.402 + 128.0]
        .map(|v| v.round().clamp(0.0, 255.0) as u16)
}

/// Lossless, stored as given: a turn in `props` really turns the motif. Without an `nclx` box in
/// `props` an sRGB one is added.
pub fn heic(w: u32, h: u32, props: Vec<Prop>, exif: Option<Vec<u8>>) -> Vec<u8> {
    heic_of(&motif(w, h), props, exif, None)
}

pub fn heic_of(
    img: &RgbImage,
    mut props: Vec<Prop>,
    exif: Option<Vec<u8>>,
    thumbnail: Option<&RgbImage>,
) -> Vec<u8> {
    let sample = |x: u32, y: u32| {
        ycc(img
            .get_pixel(x.min(img.width() - 1), y.min(img.height() - 1))
            .0)
    };
    if !props.iter().any(|p| matches!(p, Prop::Nclx(..))) {
        props.push(Prop::Nclx(1, 13, 6, true));
    }
    let mut spec = Spec::new(img.width(), img.height(), &sample);
    spec.props = props;
    spec.exif = exif;
    let small = thumbnail.map(|t| {
        move |x: u32, y: u32| ycc(t.get_pixel(x.min(t.width() - 1), y.min(t.height() - 1)).0)
    });
    if let Some(small) = &small {
        spec.thumbnail = Some(small);
    }
    build(&spec)
}

fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let body = parts.concat();
    let mut b = (body.len() as u32 + 8).to_be_bytes().to_vec();
    b.extend(kind);
    b.extend(body);
    b
}

/// The container of an AVIF file around pixels that are none.
pub fn avif(w: u32, h: u32, quarter_turn: bool) -> Vec<u8> {
    let full = [0u8; 4];
    let ispe = boxed(b"ispe", &[&full, &w.to_be_bytes(), &h.to_be_bytes()]);
    let irot = boxed(b"irot", &[&[u8::from(quarter_turn)]]);
    let ipco = boxed(b"ipco", &[&ispe, &irot]);
    let ipma = boxed(
        b"ipma",
        &[&full, &1u32.to_be_bytes(), &[0, 1, 2, 1, 0x80 | 2]],
    );
    let meta = boxed(
        b"meta",
        &[
            &full,
            &boxed(b"pitm", &[&full, &[0, 1]]),
            &boxed(b"iprp", &[&ipco, &ipma]),
        ],
    );
    [
        boxed(b"ftyp", &[b"avif\0\0\0\0avifmif1miaf"]),
        meta,
        boxed(b"mdat", &[&[0x55; 64]]),
    ]
    .concat()
}

pub fn psd(w: u32, h: u32, icc: Option<&[u8]>, exif: Option<&[u8]>) -> Vec<u8> {
    let pixels = motif(w, h).into_raw();
    let samples = craft_psd::flat::Samples::U8(&pixels);
    let metadata = craft_psd::flat::Metadata {
        icc,
        exif,
        ..Default::default()
    };
    craft_psd::flat::write(w, h, 3, samples, metadata).unwrap()
}

/// What lies in front of the sensor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Filter {
    /// Colours of a 2 × 2 cell.
    Bayer([u8; 4]),
    XTrans,
    None,
    /// Three samples per pixel.
    Linear,
}

/// The light of a made-up scene at a place from 0 to 1: every colour from dark to bright, and
/// fine vertical lines in the middle that only the sensor can tell apart.
pub fn scene(u: f32, v: f32) -> [f32; 3] {
    let line = ((u * SENSOR.0 as f32 / 2.0) as u32).is_multiple_of(2);
    if (0.4..0.6).contains(&u) && (0.4..0.6).contains(&v) {
        return [if line { 0.25 } else { 0.04 }; 3];
    }
    let bright = 0.02 + 0.78 * (u * 3.0).fract();
    let hue = (v * 6.0) as usize;
    let tint = [
        [1.0, 1.0, 1.0],
        [1.0, 0.35, 0.3],
        [0.3, 1.0, 0.4],
        [0.3, 0.45, 1.0],
        [1.0, 0.9, 0.35],
        [0.8, 0.5, 0.4],
    ][hue.min(5)];
    tint.map(|t| t * bright)
}

/// How the camera of [`sensor_dng`] shows light.
pub fn developed(light: [f32; 3]) -> [u8; 3] {
    let m = [
        [1.7, -0.5, -0.2],
        [-0.25, 1.55, -0.3],
        [0.05, -0.6, 1.55f32],
    ];
    m.map(|row| toned(row, light))
}

/// The same, set to black and white.
fn developed_gray(light: [f32; 3]) -> [u8; 3] {
    [toned([0.25, 0.65, 0.1], light); 3]
}

fn toned(row: [f32; 3], light: [f32; 3]) -> u8 {
    let z = row.iter().zip(light).map(|(r, l)| r * l).sum::<f32>();
    let y = z.clamp(0.0, 1.0).powf(1.0 / 2.2);
    // a little contrast on top
    ((y + 0.35 * (y * y * (3.0 - 2.0 * y) - y)) * 255.0).round() as u8
}

/// Width and height of the picture on the sensor of [`sensor_dng`].
pub const SENSOR: (u32, u32) = (1800, 1200);
/// What the sensor sees of white light.
const NEUTRAL: [f32; 3] = [0.5, 1.0, 0.625];
const BLACK: f32 = 512.0;
const WHITE_LEVEL: f32 = 15_000.0;
/// Dark rows and columns around the picture.
const BORDER: (u32, u32) = (6, 4);

/// The picture inside [`sensor_dng`], upright.
pub const EMBEDDED: (u32, u32) = (450, 300);

/// The scene as an upright picture, as the camera shows it.
pub fn shown_scene(w: u32, h: u32, gray: bool) -> RgbImage {
    let show = if gray { developed_gray } else { developed };
    // several looks per pixel, like a camera that scales its picture down
    RgbImage::from_fn(w, h, |x, y| {
        let mut sum = [0f32; 3];
        for i in 0..4 {
            let u = (x as f32 + (i as f32 + 0.5) / 4.0) / w as f32;
            let c = show(scene(u, (y as f32 + 0.5) / h as f32));
            for (s, c) in sum.iter_mut().zip(c) {
                *s += f32::from(c) / 4.0;
            }
        }
        Rgb(sum.map(|s| s.round() as u8))
    })
}

/// A camera raw with a small embedded picture and a sensor full of light.
pub fn sensor_dng(orientation: u16, filter: Filter, gray: bool) -> Vec<u8> {
    let turned = orientation >= 5;
    let (w, h) = if turned { (SENSOR.1, SENSOR.0) } else { SENSOR };
    let (full_w, full_h) = (w + 2 * BORDER.0, h + 2 * BORDER.1);
    let mut samples = Vec::new();
    for y in 0..full_h {
        for x in 0..full_w {
            let inside = x.checked_sub(BORDER.0).zip(y.checked_sub(BORDER.1));
            let light = match inside.filter(|&(x, y)| x < w && y < h) {
                Some((x, y)) => {
                    let (u, v) = ((x as f32 + 0.5) / w as f32, (y as f32 + 0.5) / h as f32);
                    let (u, v) = match orientation {
                        3 => (1.0 - u, 1.0 - v),
                        6 => (1.0 - v, u),
                        8 => (v, 1.0 - u),
                        _ => (u, v),
                    };
                    scene(u, v)
                }
                None => [0.0; 3],
            };
            let sample = |c: usize| {
                let v = light[c] * NEUTRAL[c] * (WHITE_LEVEL - BLACK) + BLACK;
                (v.round() as u16).to_le_bytes()
            };
            match filter {
                Filter::Bayer(cell) => {
                    samples.extend(sample(cell[(x % 2 + y % 2 * 2) as usize].into()))
                }
                Filter::XTrans => samples.extend(sample(
                    craft_raw::Cfa::xtrans()
                        .color_at(
                            (x + 6 - BORDER.0 % 6) as usize,
                            (y + 6 - BORDER.1 % 6) as usize,
                        )
                        .into(),
                )),
                Filter::None => samples.extend(sample(1)),
                Filter::Linear => samples.extend((0..3).flat_map(sample)),
            }
        }
    }
    let per_pixel = if filter == Filter::Linear { 3 } else { 1 };
    let mut sensor = vec![
        long(0x00FE, &[0]),
        long(0x0100, &[full_w]),
        long(0x0101, &[full_h]),
        short(0x0102, &[16u16, 16, 16][..per_pixel]),
        short(0x0103, &[1]),
        short(
            0x0106,
            &[if per_pixel == 3 || filter == Filter::None {
                34892
            } else {
                32803
            }],
        ),
        short(0x0115, &[per_pixel as u16]),
        long(0x0116, &[full_h]),
        long(0x0117, &[samples.len() as u32]),
    ];
    match filter {
        Filter::Bayer(cell) => sensor.extend([short(0x828D, &[2, 2]), bytes(0x828E, &cell)]),
        Filter::XTrans => sensor.extend([
            short(0x828D, &[6, 6]),
            bytes(0x828E, &craft_raw::Cfa::xtrans().pattern),
        ]),
        Filter::None | Filter::Linear => {}
    }
    sensor.extend([
        short(0xC61A, &[BLACK as u16; 3][..per_pixel]),
        short(0xC61D, &[WHITE_LEVEL as u16; 3][..per_pixel]),
        long(0xC68D, &[BORDER.1, BORDER.0, BORDER.1 + h, BORDER.0 + w]),
        long(0xC61F, &[0, 0]),
        long(0xC620, &[w, h]),
    ]);
    let mut t = Tiff::new();
    let picture = jpeg(
        &stored(&shown_scene(EMBEDDED.0, EMBEDDED.1, gray), orientation),
        None,
        None,
    );
    let at = t.blob(&picture);
    let (pw, ph) = if turned {
        (EMBEDDED.1, EMBEDDED.0)
    } else {
        EMBEDDED
    };
    let light = t.blob(&samples);
    sensor.push(long(0x0111, &[light]));
    let sensor = t.ifd(sensor, 0);
    let neutral = NEUTRAL.map(|n| [((n * 1000.0) as u32).to_le_bytes(), 1000u32.to_le_bytes()]);
    let first = t.ifd(
        vec![
            long(0x00FE, &[1]),
            long(0x0100, &[pw]),
            long(0x0101, &[ph]),
            short(0x0102, &[8, 8, 8]),
            short(0x0103, &[7]),
            short(0x0106, &[6]),
            long(0x0111, &[at]),
            short(0x0115, &[3]),
            long(0x0116, &[ph]),
            long(0x0117, &[picture.len() as u32]),
            short(0x0112, &[orientation]),
            long(0x014A, &[sensor]),
            bytes(0xC612, &[1, 4, 0, 0]),
            bytes(0xC613, &[1, 1, 0, 0]),
            Entry(0xC628, 5, 3, neutral.concat().concat()),
        ],
        0,
    );
    t.finish(first)
}

/// A camera raw: a 320 px and a 1200 px preview, stored as `orientation` says, and `sensor`
/// bytes of sensor data nobody should read.
pub fn dng(orientation: u16, sensor: usize) -> Vec<u8> {
    let preview = |t: &mut Tiff, w, h| {
        let img = stored(&motif(w, h), orientation);
        let data = jpeg(&img, None, None);
        let at = t.blob(&data);
        vec![
            long(0x00FE, &[1]),
            long(0x0100, &[img.width()]),
            long(0x0101, &[img.height()]),
            short(0x0102, &[8, 8, 8]),
            short(0x0103, &[7]),
            short(0x0106, &[6]),
            long(0x0111, &[at]),
            short(0x0115, &[3]),
            long(0x0116, &[img.height()]),
            long(0x0117, &[data.len() as u32]),
        ]
    };
    let mut t = Tiff::new();
    let small = preview(&mut t, 320, 240);
    let large = preview(&mut t, 1200, 900);
    let large = t.ifd(large, 0);
    let side = ((sensor / 2) as f64).sqrt() as u32;
    let sensor = t.blob(&vec![0x11; (side * side * 2) as usize]);
    let sensor = t.ifd(
        vec![
            long(0x00FE, &[0]),
            long(0x0100, &[side]),
            long(0x0101, &[side]),
            short(0x0102, &[16]),
            short(0x0103, &[1]),
            short(0x0106, &[32803]),
            long(0x0111, &[sensor]),
            short(0x0115, &[1]),
            long(0x0116, &[side]),
            long(0x0117, &[side * side * 2]),
            short(0x828D, &[2, 2]),
            bytes(0x828E, &[0, 1, 1, 2]),
        ],
        0,
    );
    let exif = t.ifd(
        vec![
            rational(0x829A, 1, 250),
            ascii(0x9003, "2024:05:06 07:08:09"),
        ],
        0,
    );
    let mut ifd0 = small;
    ifd0.extend([
        ascii(0x010F, "Testmaker"),
        ascii(0x0110, "Model 1"),
        short(0x0112, &[orientation]),
        long(0x014A, &[sensor, large]),
        long(0x8769, &[exif]),
        bytes(0xC612, &[1, 4, 0, 0]),
        bytes(0xC613, &[1, 1, 0, 0]),
    ]);
    let first = t.ifd(ifd0, 0);
    t.finish(first)
}
