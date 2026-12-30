//! What a photo says about itself (A22, A23): size, date, camera, exposure, colour space.

use super::budget;
use super::decode::{self, Header, Kind, Source, fail, guarded};
use super::{develop, headers, raw};
use crate::error::{FsError, FsErrorCode};
use crate::model::{PhotoInfo, PhotoMeta, PixelSize, WhiteBalance};
use crate::photo_file::PhotoFile;
use craft_cms::Profile;
use craft_image_codecs::Format;
use craft_metadata::{Embedded, Metadata, edit};
use craft_psd::{Head, resources};
use craft_raw::{PreviewColorSpace, RawFormat};
use std::io::Read;

/// Read without asking the pot for files.
const SMALL: u64 = 1 << 20;
/// Enough of a JPEG for most cameras: everything in front of the pixels.
const JPEG_START: usize = 256 << 10;

/// Size, date, camera and exposure of one photo.
pub fn read_meta(photo: &PhotoFile) -> Result<PhotoMeta, FsError> {
    Ok(summary(&read(photo)?))
}

/// All the inspector shows. `location` stays empty: only the caller knows how to show it.
pub fn read_info(photo: &PhotoFile) -> Result<PhotoInfo, FsError> {
    let facts = read(photo)?;
    let m = &facts.metadata;
    Ok(PhotoInfo {
        meta: summary(&facts),
        location: String::new(),
        make: text(&m.make),
        model: text(&m.model),
        lens: text(&m.lens_model).or_else(|| m.lens_spec.and_then(craft_metadata::lens_spec_name)),
        focal35_mm: positive(m.focal_length_35mm),
        bias: m.exposure_bias.filter(|v| v.is_finite()).map(round),
        white_balance: match m.white_balance {
            Some(0) => Some(WhiteBalance::Auto),
            Some(1) => Some(WhiteBalance::Manual),
            _ => None,
        },
        flash: m.flash.as_ref().map(|f| f.fired),
        orientation: m.orientation.map(|o| o.to_exif() as u8),
        color_space: facts.color_space.clone(),
        preview: facts.preview,
    })
}

struct Facts {
    metadata: Metadata,
    /// As displayed.
    size: Option<(u32, u32)>,
    color_space: Option<String>,
    /// Of a raw that is shown through its sensor data when it has to be sharp.
    preview: Option<PixelSize>,
}

fn read(photo: &PhotoFile) -> Result<Facts, FsError> {
    // the extension only decided that the file is listed; the content says how to read it
    guarded(|| facts(photo)).map_err(|mut e| {
        e.path = Some(photo.path().to_string_lossy().into_owned());
        e
    })
}

fn facts(photo: &PhotoFile) -> Result<Facts, FsError> {
    let io = |e: std::io::Error| FsError::from_io(&e, photo.path());
    let (head, len) = decode::head(photo)?;
    if craft_psd::head::sniff(&head) {
        // read once and copied once
        let _lease = leased(psd_head_len(&head, len as u64).saturating_mul(2));
        return psd_facts(photo.file().try_clone().map_err(io)?);
    }
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return jpeg_facts(photo.file(), head, len).map_err(io)?;
    }
    drop(head);
    let source = Source::read(photo)?;
    let bytes = &source.bytes;
    let mut metadata = craft_metadata::extract(bytes);
    let color = match source.kind {
        Kind::Raw => {
            raw_blocks(bytes, &mut metadata);
            let named = craft_raw::embedded_preview_color_space(bytes).map(|space| {
                match space {
                    PreviewColorSpace::Srgb => "sRGB",
                    PreviewColorSpace::AdobeRgb => "Adobe RGB",
                    PreviewColorSpace::ProPhoto => "ProPhoto RGB",
                }
                .to_owned()
            });
            let preview = raw::preview(bytes, None).map(|p| craft_metadata::embedded(&p.bytes));
            if let Some(blocks) = &preview {
                // an X3F has its EXIF only there
                metadata.fill_missing(&craft_metadata::from_embedded(blocks));
            }
            named.or_else(|| color_space(&preview?))
        }
        Kind::Image(Format::Heif | Format::Avif) => {
            let (exif, xmp) = craft_heif::read_metadata(bytes).unwrap_or_default();
            let info = headers::heif_info(bytes).unwrap_or_default();
            let blocks = Embedded {
                exif,
                xmp,
                icc: info.icc.map(<[u8]>::to_vec),
                ..Default::default()
            };
            metadata = craft_metadata::from_embedded(&blocks);
            profile_name(blocks.icc.as_deref())
                .or_else(|| {
                    let name = match info.primaries? {
                        1 => "sRGB",
                        9 => "Rec. 2020",
                        12 => "Display P3",
                        _ => return None,
                    };
                    Some(name.to_owned())
                })
                .or_else(|| color_space(&blocks))
        }
        _ => {
            let blocks = craft_metadata::embedded_ref(bytes);
            profile_name(blocks.icc()).or_else(|| exif_color_space(blocks.exif()))
        }
    };
    if source.kind != Kind::Raw {
        let size = Header::read(source.kind, bytes).map(|h| (h.width, h.height));
        return sized(metadata, size, color);
    }
    let sensor = develop::sensor(bytes);
    let shown = source.still(None).map(|s| (s.width, s.height));
    let larger = |s: &develop::Sensor| {
        let embedded = shown.as_ref().ok();
        embedded.is_some_and(|&size| develop::is_worth_it(*s, size))
    };
    if let Some(sensor) = sensor.filter(larger)
        && let Ok((width, height)) = shown
    {
        let mut facts = sized(metadata, Ok((sensor.width, sensor.height)), color)?;
        facts.preview = Some(PixelSize { width, height });
        return Ok(facts);
    }
    // what is shown is the embedded picture, so that is the size to name
    sized(metadata, shown, color)
}

/// A file without a readable size may still know its date; one that knows nothing is an error.
fn sized(
    metadata: Metadata,
    size: Result<(u32, u32), FsError>,
    color_space: Option<String>,
) -> Result<Facts, FsError> {
    let size = match size {
        Ok(size) => Some(size),
        Err(e) if e.code == FsErrorCode::UnsupportedFormat => None,
        Err(_) if metadata.capture_time.is_some() || metadata.model.is_some() => None,
        Err(e) => return Err(e),
    };
    Ok(Facts {
        metadata,
        size,
        color_space,
        preview: None,
    })
}

/// Room in the pot for files; the usual small reads do not queue behind the large ones.
fn leased(bytes: u64) -> Option<budget::Lease> {
    (bytes > SMALL).then(|| budget::files().take(bytes))
}

/// Everything of interest lies in front of the pixels: reads on until the frame header is there.
fn jpeg_facts(
    file: &std::fs::File,
    mut bytes: Vec<u8>,
    len: usize,
) -> std::io::Result<Result<Facts, FsError>> {
    let mut wanted = JPEG_START;
    let mut lease = None;
    loop {
        // the smaller one of the last round goes back before we ask for the larger one
        drop(lease.take());
        lease = leased(wanted.min(len) as u64);
        let missing = wanted.min(len).saturating_sub(bytes.len());
        let got = file.take(missing as u64).read_to_end(&mut bytes)?;
        let header = Header::read(Kind::Image(Format::Jpeg), &bytes);
        if header.is_ok() || bytes.len() >= len || got < missing {
            let blocks = craft_metadata::embedded(&bytes);
            let color = color_space(&blocks);
            let size = header.map(|h| (h.width, h.height));
            return Ok(sized(craft_metadata::from_embedded(&blocks), size, color));
        }
        wanted = wanted.saturating_mul(4);
    }
}

/// Length of what [`psd_facts`] reads: the colours and the resources. Their lengths are at the
/// start of the file; if not, it may be anything.
fn psd_head_len(head: &[u8], len: u64) -> u64 {
    let at = |offset: usize| {
        let bytes = head.get(offset..offset.checked_add(4)?)?;
        Some(u32::from_be_bytes(bytes.try_into().ok()?))
    };
    let both = at(26).and_then(|colors| Some((colors, at(30 + colors as usize)?)));
    both.map_or(len, |(colors, resources)| {
        len.min(u64::from(colors) + u64::from(resources))
    })
}

/// Reads the head only; the layers of a large file stay on the disk.
fn psd_facts(file: std::fs::File) -> Result<Facts, FsError> {
    let broken = |e: String| fail(FsErrorCode::UnsupportedImage, e);
    let source = craft_psd::FileSource::new(file).map_err(|e| broken(e.to_string()))?;
    let head =
        Head::from_source(&craft_psd::Source::new(source)).map_err(|e| broken(e.to_string()))?;
    let (exif, xmp) = resources::unique_exif_xmp(&head.resources).unwrap_or_default();
    let blocks = Embedded {
        exif: exif.map(<[u8]>::to_vec),
        xmp: xmp.map(str::to_owned),
        icc: head
            .resource(resources::ids::ICC_PROFILE)
            .map(|r| r.data.clone()),
        ..Default::default()
    };
    let metadata = craft_metadata::from_embedded(&blocks);
    let size = (head.header.width, head.header.height);
    sized(metadata, Ok(size), color_space(&blocks))
}

/// Two old raw formats keep their EXIF where the common reader does not look.
fn raw_blocks(bytes: &[u8], metadata: &mut Metadata) {
    match craft_raw::probe(bytes) {
        Some(RawFormat::Mrw) => {
            let block = craft_raw::mrw::parse(bytes).and_then(|m| m.block(b"TTW"));
            if let Some(tiff) = block {
                metadata.fill_missing(&craft_metadata::extract(tiff));
            }
        }
        Some(RawFormat::Crw) => {
            let Ok(info) = craft_raw::probe_info(bytes) else {
                return;
            };
            metadata.fill_missing(&Metadata {
                make: info.camera.make,
                model: info.camera.model,
                capture_time: info.camera.capture_unix.and_then(civil),
                orientation: Some(craft_metadata::Orientation::from_exif(
                    info.orientation.to_exif(),
                )),
                ..Default::default()
            });
        }
        _ => {}
    }
}

/// The date of a clock that counted `seconds` since 1970.
fn civil(seconds: i64) -> Option<craft_metadata::DateTime> {
    let (days, rest) = (seconds.div_euclid(86_400), seconds.rem_euclid(86_400));
    // days since 0000-03-01, in cycles of 400 years (H. Hinnant, "chrono-compatible algorithms")
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    Some(craft_metadata::DateTime {
        year: u16::try_from(yoe + era * 400 + i64::from(month <= 2)).ok()?,
        month: month as u8,
        day: (doy - (153 * mp + 2) / 5 + 1) as u8,
        hour: (rest / 3600) as u8,
        minute: (rest / 60 % 60) as u8,
        second: (rest % 60) as u8,
        ..Default::default()
    })
}

fn summary(facts: &Facts) -> PhotoMeta {
    let m = &facts.metadata;
    PhotoMeta {
        width: facts.size.map(|s| s.0),
        height: facts.size.map(|s| s.1),
        // the clock on the camera, whatever time zone it was in; a scan dated "1983" has none
        taken_ms: m.capture_time.filter(|t| t.is_full()).map(|t| {
            let clock = craft_metadata::DateTime {
                offset_minutes: None,
                ..t
            };
            clock.unix_seconds() * 1000 + i64::from(clock.millis)
        }),
        camera: camera(text(&m.make), text(&m.model)),
        focal_mm: positive(m.focal_length),
        aperture: positive(m.f_number),
        exposure: m
            .exposure_time
            .and_then(craft_metadata::format_exposure_time),
        iso: m.iso.filter(|&v| v > 0),
    }
}

/// "Canon" and "Canon EOS R5" are one name, "Apple" and "iPhone 15" are two.
fn camera(make: Option<String>, model: Option<String>) -> Option<String> {
    /// Company forms nobody says.
    const NOISE: [&str; 10] = [
        "corporation",
        "corp",
        "company",
        "co",
        "ltd",
        "inc",
        "ag",
        "gmbh",
        "imaging",
        "camera",
    ];
    let (make, model) = match (make, model) {
        (Some(make), Some(model)) => (make, model),
        (make, model) => return model.or(make),
    };
    let plain = |word: &str| {
        word.trim_matches(|c: char| !c.is_alphanumeric())
            .to_lowercase()
    };
    let first = plain(model.split_whitespace().next().unwrap_or_default());
    if make.split_whitespace().any(|word| plain(word) == first) {
        return Some(model);
    }
    let mut words = make.split_whitespace();
    let mut name = words.next().unwrap_or_default().to_owned();
    for word in words.take_while(|w| !NOISE.contains(&plain(w).as_str())) {
        name.push(' ');
        name.push_str(word);
    }
    Some(format!("{} {model}", name.trim_end_matches(',')))
}

/// From the profile, else from the EXIF block.
fn color_space(blocks: &Embedded) -> Option<String> {
    profile_name(blocks.icc.as_deref()).or_else(|| exif_color_space(blocks.exif.as_deref()))
}

fn profile_name(icc: Option<&[u8]>) -> Option<String> {
    let name = text(&Some(Profile::parse(icc?).ok()?.description))?;
    // "sRGB IEC61966-2.1" and its many relatives
    Some(if name.starts_with("sRGB") {
        "sRGB".to_owned()
    } else {
        name
    })
}

fn exif_color_space(exif: Option<&[u8]>) -> Option<String> {
    (edit::exif_color_space(exif?) == Some(1)).then(|| "sRGB".to_owned())
}

/// Foreign text for one line on the screen.
fn text(s: &Option<String>) -> Option<String> {
    let clean: String = s
        .as_deref()?
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let short: String = clean.chars().take(120).collect();
    (!short.is_empty()).then_some(short)
}

fn positive(v: Option<f64>) -> Option<f64> {
    v.filter(|v| v.is_finite() && *v > 0.0).map(round)
}

/// Two digits after the point: 1.779999971 is f/1.78.
fn round(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg::*;
    use craft_cms::Builtin;
    use craft_heif::testdata::Prop;
    use std::fs;

    /// 2024-05-06 07:08:09 on the camera's clock.
    const TAKEN: i64 = 1_714_979_289_000;

    fn camera_exif(orientation: u16) -> Vec<u8> {
        exif(
            vec![
                ascii(0x010F, "Canon"),
                ascii(0x0110, "Canon EOS R5"),
                short(0x0112, &[orientation]),
            ],
            vec![
                rational(0x829A, 1, 250),
                rational(0x829D, 178, 100),
                short(0x8827, &[400]),
                ascii(0x9003, "2024:05:06 07:08:09"),
                ascii(0x9011, "+02:00"),
                srational(0x9204, -1, 3),
                short(0x9209, &[0x10]),
                rational(0x920A, 1500, 100),
                short(0xA001, &[1]),
                short(0xA403, &[1]),
                short(0xA405, &[24]),
                ascii(0xA434, "RF15-35mm\0\0"),
            ],
        )
    }

    fn info(bytes: &[u8]) -> Result<PhotoInfo, FsError> {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x");
        fs::write(&p, bytes).unwrap();
        let photo = opened(&p);
        let info = read_info(&photo);
        if let Ok(info) = &info {
            assert_eq!(read_meta(&photo).unwrap(), info.meta);
        }
        info
    }

    #[track_caller]
    fn size(bytes: &[u8]) -> (u32, u32) {
        let m = info(bytes).unwrap().meta;
        (m.width.unwrap(), m.height.unwrap())
    }

    #[test]
    fn everything_the_inspector_shows() {
        let img = stored(&motif(120, 80), 6);
        let i = info(&jpeg(&img, Some(&camera_exif(6)), None)).unwrap();
        assert_eq!((i.meta.width, i.meta.height), (Some(120), Some(80)));
        assert_eq!(i.meta.taken_ms, Some(TAKEN), "whatever the time zone");
        assert_eq!(i.meta.camera.as_deref(), Some("Canon EOS R5"));
        assert_eq!(i.meta.focal_mm, Some(15.0));
        assert_eq!(i.meta.aperture, Some(1.78));
        assert_eq!(i.meta.exposure.as_deref(), Some("1/250"));
        assert_eq!(i.meta.iso, Some(400));
        assert_eq!(i.location, "");
        assert_eq!(i.make.as_deref(), Some("Canon"));
        assert_eq!(i.model.as_deref(), Some("Canon EOS R5"));
        assert_eq!(i.lens.as_deref(), Some("RF15-35mm"));
        assert_eq!(i.focal35_mm, Some(24.0));
        assert_eq!(i.bias, Some(-0.33));
        assert_eq!(i.white_balance, Some(WhiteBalance::Manual));
        assert_eq!(i.flash, Some(false));
        assert_eq!(i.orientation, Some(6));
        assert_eq!(i.color_space.as_deref(), Some("sRGB"));
    }

    #[test]
    fn exposure_times() {
        for (n, d, wanted) in [
            (1, 250, Some("1/250")),
            (5, 2, Some("2.5")),
            (30, 1, Some("30")),
            (10, 80, Some("1/8")),
            (0, 1, None),
            (1, 0, None),
        ] {
            let e = exif(vec![], vec![rational(0x829A, n, d)]);
            let i = info(&jpeg(&motif(8, 8), Some(&e), None)).unwrap();
            assert_eq!(i.meta.exposure.as_deref(), wanted, "{n}/{d}");
        }
    }

    #[test]
    fn upright_sizes_of_every_format() {
        let (w, h) = (120, 80);
        for format in [
            Format::Png,
            Format::WebP,
            Format::Gif,
            Format::Bmp,
            Format::Ico,
            Format::Tiff,
            Format::Tga,
            Format::Qoi,
            Format::Pnm,
        ] {
            assert_eq!(size(&encoded(format, w, h)), (w, h), "{format:?}");
        }
        assert_eq!(size(&encoded_from(&linear(w, h), Format::Hdr)), (w, h));
        assert_eq!(size(&jxl(w, h, None)), (w, h));
        assert_eq!(size(&avif(w, h, true)), (h, w));
        for o in 1..=8 {
            let img = stored(&motif(w, h), o);
            assert_eq!(size(&jpeg(&img, Some(&turned(o)), None)), (w, h), "{o}");
            assert_eq!(size(&dng(o, 1 << 20)), (1200, 900), "raw {o}");
        }
    }

    #[test]
    fn heic_and_photoshop_blocks() {
        let e = camera_exif(6);
        let heic_info = |prop| info(&heic(96, 64, vec![prop], Some(e.clone()))).unwrap();
        let i = heic_info(Prop::Nclx(12, 13, 6, true));
        // the container turns, not EXIF
        assert_eq!((i.meta.width, i.meta.height), (Some(96), Some(64)));
        assert_eq!(i.meta.taken_ms, Some(TAKEN));
        assert_eq!(i.color_space.as_deref(), Some("Display P3"));
        let icc = Builtin::AdobeRgbCompat.profile().to_bytes().to_vec();
        let name = Profile::parse(&icc).unwrap().description;
        assert_eq!(
            heic_info(Prop::Icc(icc.clone())).color_space,
            Some(name.clone())
        );
        let srgb = Builtin::Srgb.profile().to_bytes().to_vec();
        let i = heic_info(Prop::Icc(srgb));
        assert_eq!(i.color_space.as_deref(), Some("sRGB"));
        let turned = info(&heic(96, 64, vec![Prop::Irot(1)], None)).unwrap();
        assert_eq!(
            (turned.meta.width, turned.meta.height),
            (Some(64), Some(96))
        );

        let i = info(&psd(90, 60, Some(&icc), Some(&e))).unwrap();
        assert_eq!((i.meta.width, i.meta.height), (Some(90), Some(60)));
        assert_eq!(i.meta.camera.as_deref(), Some("Canon EOS R5"));
        assert_eq!(i.color_space, Some(name));
    }

    #[test]
    fn a_raw_tells_its_own_story() {
        let i = info(&dng(8, 2 << 20)).unwrap();
        assert_eq!(i.meta.camera.as_deref(), Some("Testmaker Model 1"));
        assert_eq!(i.meta.taken_ms, Some(TAKEN));
        assert_eq!(i.meta.exposure.as_deref(), Some("1/250"));
        assert_eq!(i.orientation, Some(8));
    }

    #[test]
    fn a_raw_has_the_size_of_what_can_be_shown() {
        let i = info(&dng(8, 2 << 20)).unwrap();
        assert_eq!((i.meta.width, i.preview), (Some(1200), None));
        let i = info(&sensor_dng(6, Filter::Bayer([0, 1, 1, 2]), false)).unwrap();
        assert_eq!((i.meta.width, i.meta.height), (Some(1800), Some(1200)));
        let (width, height) = EMBEDDED;
        assert_eq!(i.preview, Some(PixelSize { width, height }));
    }

    #[test]
    fn nothing_known_is_no_error() {
        let i = info(&jpeg(&motif(8, 8), None, None)).unwrap();
        let wanted = PhotoMeta {
            width: Some(8),
            height: Some(8),
            ..Default::default()
        };
        assert_eq!(i.meta, wanted);
        assert_eq!((i.color_space, i.orientation, i.flash), (None, None, None));
    }

    #[test]
    fn broken_files() {
        let e = info(b"no picture at all").unwrap_err();
        assert_eq!(e.code, FsErrorCode::UnsupportedImage);
        assert!(e.path.is_some());
        assert!(info(b"").is_err());
        // cut anywhere: an answer or an error, and what is there counts
        let whole = jpeg(&motif(64, 64), Some(&camera_exif(1)), None);
        for cut in 0..whole.len().min(900) {
            let _ = info(&whole[..cut]);
        }
        let frame = whole.windows(2).position(|m| m == [0xFF, 0xC0]).unwrap();
        let i = info(&whole[..frame]).unwrap();
        assert_eq!(i.meta.camera.as_deref(), Some("Canon EOS R5"));
        assert_eq!(i.meta.width, None);
        // a directory that names itself
        let mut t = Tiff::new();
        let at = t.ifd(vec![long(0x8769, &[8]), short(0x0112, &[6])], 8);
        let circle = t.finish(at);
        let i = info(&jpeg(&stored(&motif(12, 8), 6), Some(&circle), None)).unwrap();
        assert_eq!((i.meta.width, i.meta.height), (Some(12), Some(8)));
    }

    #[test]
    fn a_header_far_behind_the_start() {
        let mut file = jpeg(&motif(40, 20), Some(&camera_exif(1)), None);
        let filler = segment(0xEF, &[0x20; 65_000]);
        let tail = file.split_off(2);
        for _ in 0..20 {
            file.extend(&filler);
        }
        file.extend(tail);
        assert!(file.len() > 4 * JPEG_START);
        assert_eq!(size(&file), (40, 20));
        assert_eq!(info(&file).unwrap().meta.taken_ms, Some(TAKEN));
    }

    #[test]
    fn dates_that_are_none() {
        for (text, wanted) in [
            ("2024:05:06 07:08:09", Some(TAKEN)),
            ("0000:00:00 00:00:00", None),
            ("2024", None),
            ("    :  :     :  :  ", None),
            ("1969:12:31 23:59:59", Some(-1000)),
        ] {
            let e = exif(vec![], vec![ascii(0x9003, text)]);
            let i = info(&jpeg(&motif(8, 8), Some(&e), None)).unwrap();
            assert_eq!(i.meta.taken_ms, wanted, "{text}");
        }
        for seconds in [0, 951_782_400, 1_714_979_289, 4_102_444_799] {
            assert_eq!(civil(seconds).unwrap().unix_seconds(), seconds);
        }
    }

    #[test]
    fn camera_names() {
        let name = |make: &str, model: &str| {
            let some = |s: &str| (!s.is_empty()).then(|| s.to_owned());
            camera(some(make), some(model)).unwrap_or_default()
        };
        for (make, model, wanted) in [
            ("Canon", "Canon EOS R5", "Canon EOS R5"),
            ("Apple", "iPhone 15 Pro", "Apple iPhone 15 Pro"),
            ("NIKON CORPORATION", "NIKON Z 6", "NIKON Z 6"),
            (
                "RICOH IMAGING COMPANY, LTD.",
                "PENTAX K-3",
                "RICOH PENTAX K-3",
            ),
            ("OLYMPUS IMAGING CORP.", "E-M5", "OLYMPUS E-M5"),
            ("Leica Camera AG", "LEICA Q2", "LEICA Q2"),
            ("SONY", "ILCE-7M4", "SONY ILCE-7M4"),
            ("HP", "hp psc 1200", "hp psc 1200"),
            ("SONY", "", "SONY"),
            ("", "ILCE-7M4", "ILCE-7M4"),
            ("", "", ""),
        ] {
            assert_eq!(name(make, model), wanted);
        }
    }

    #[test]
    fn foreign_text_is_one_short_line() {
        let clean = |s: &str| text(&Some(s.to_owned()));
        assert_eq!(clean(" a\n\tb\0 "), Some("a b".into()));
        assert_eq!(clean(" \0 "), None);
        assert_eq!(clean(&"x".repeat(999)).unwrap().len(), 120);
    }
}
