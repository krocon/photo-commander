//! From pixels to a JPEG: scaling and writing. No decoder here, see `decode.rs`.

use super::decode::Picture;
use crate::error::{FsError, FsErrorCode};
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use std::borrow::Cow;

pub const THUMB_QUALITY: u8 = 82;
pub const PREVIEW_QUALITY: u8 = 90;
pub const FULL_QUALITY: u8 = 92;

/// The size of `width` × `height` with a long side of at most `side`; never larger than before.
pub fn fit(width: u32, height: u32, side: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= side {
        return (width, height);
    }
    let scaled = |v: u32| {
        let v = (u64::from(v) * u64::from(side) + u64::from(long) / 2) / u64::from(long);
        (v as u32).max(1)
    };
    (scaled(width), scaled(height))
}

/// `pic` with a long side of at most `side`.
///
/// Large reductions average whole blocks of pixels first, down to twice the final size; a
/// Catmull-Rom filter, widened by the remaining factor, does the rest. That is as sharp as the
/// filter alone and several times faster.
pub fn scale(pic: &Picture, side: u32) -> Cow<'_, Picture> {
    let (width, height) = fit(pic.width, pic.height, side);
    if (width, height) == (pic.width, pic.height) {
        return Cow::Borrowed(pic);
    }
    let ch = pic.channels();
    let (w, h) = (pic.width as usize, pic.height as usize);
    let (dw, dh) = (width as usize, height as usize);
    let block = (w / (2 * dw)).min(h / (2 * dh));
    let data = if block >= 2 {
        let (small, sw, sh) = average(&pic.data, w, h, ch, block);
        resample(&small, sw, sh, ch, dw, dh)
    } else {
        resample(&pic.data, w, h, ch, dw, dh)
    };
    Cow::Owned(Picture {
        width,
        height,
        gray: pic.gray,
        data,
        icc: pic.icc.clone(),
    })
}

/// Averages blocks of `f` × `f` pixels; the last ones in a row or column may be smaller.
fn average(src: &[u8], w: usize, h: usize, ch: usize, f: usize) -> (Vec<u8>, usize, usize) {
    let (dw, dh) = (w.div_ceil(f), h.div_ceil(f));
    let mut out = vec![0u8; dw * dh * ch];
    let mut sums = vec![0u32; w * ch];
    let rows_of_blocks = src.chunks(w * ch * f);
    for (dst, rows) in out.chunks_exact_mut(dw * ch).zip(rows_of_blocks) {
        sums.fill(0);
        let n_rows = rows.len() / (w * ch);
        for row in rows.chunks_exact(w * ch) {
            for (sum, &v) in sums.iter_mut().zip(row) {
                *sum += u32::from(v);
            }
        }
        for (px, block) in dst.chunks_exact_mut(ch).zip(sums.chunks(f * ch)) {
            let n = (block.len() / ch * n_rows) as u32;
            for (c, v) in px.iter_mut().enumerate() {
                let sum: u32 = block.iter().skip(c).step_by(ch).sum();
                *v = ((sum + n / 2) / n) as u8;
            }
        }
    }
    (out, dw, dh)
}

/// For every output position the first input position and the weights of `n` inputs from there.
struct Taps {
    first: Vec<usize>,
    weights: Vec<f32>,
    n: usize,
}

fn catmull_rom(x: f32) -> f32 {
    let x = x.abs();
    if x < 1.0 {
        (1.5 * x - 2.5) * x * x + 1.0
    } else if x < 2.0 {
        ((-0.5 * x + 2.5) * x - 4.0) * x + 2.0
    } else {
        0.0
    }
}

impl Taps {
    fn new(src: usize, dst: usize) -> Self {
        let ratio = src as f32 / dst as f32;
        let widen = ratio.max(1.0);
        let reach = 2.0 * widen;
        let n = ((2.0 * reach).ceil() as usize + 1).min(src);
        let mut first = Vec::with_capacity(dst);
        let mut weights = Vec::with_capacity(dst * n);
        for i in 0..dst {
            let centre = (i as f32 + 0.5) * ratio - 0.5;
            let lo = ((centre - reach).ceil().max(0.0) as usize).min(src - n);
            let at = weights.len();
            weights.extend((lo..lo + n).map(|k| catmull_rom((k as f32 - centre) / widen)));
            let sum: f32 = weights[at..].iter().sum();
            for w in &mut weights[at..] {
                *w /= sum;
            }
            first.push(lo);
        }
        Self { first, weights, n }
    }

    fn at(&self, i: usize) -> (usize, &[f32]) {
        (self.first[i], &self.weights[i * self.n..(i + 1) * self.n])
    }
}

/// One output row at a time: first down the columns, then along the row.
fn resample(src: &[u8], w: usize, h: usize, ch: usize, dw: usize, dh: usize) -> Vec<u8> {
    let (across, down) = (Taps::new(w, dw), Taps::new(h, dh));
    let mut out = vec![0u8; dw * dh * ch];
    let mut line = vec![0f32; w * ch];
    for (y, dst) in out.chunks_exact_mut(dw * ch).enumerate() {
        line.fill(0.0);
        let (top, weights) = down.at(y);
        for (row, &weight) in src[top * w * ch..].chunks_exact(w * ch).zip(weights) {
            if weight != 0.0 {
                for (sum, &v) in line.iter_mut().zip(row) {
                    *sum += weight * f32::from(v);
                }
            }
        }
        if ch == 3 {
            for (x, px) in dst.as_chunks_mut::<3>().0.iter_mut().enumerate() {
                let (left, weights) = across.at(x);
                let mut sum = [0f32; 3];
                for (v, &weight) in line[left * 3..].as_chunks::<3>().0.iter().zip(weights) {
                    sum[0] += v[0] * weight;
                    sum[1] += v[1] * weight;
                    sum[2] += v[2] * weight;
                }
                for (v, s) in px.iter_mut().zip(sum) {
                    *v = to_u8(s);
                }
            }
        } else {
            for (x, px) in dst.iter_mut().enumerate() {
                let (left, weights) = across.at(x);
                let sum = line[left..].iter().zip(weights).map(|(v, w)| v * w).sum();
                *px = to_u8(sum);
            }
        }
    }
    out
}

/// Rounds; the cast itself stops at 0 and 255.
fn to_u8(v: f32) -> u8 {
    (v + 0.5) as u8
}

/// A baseline JPEG with the colour profile and no other metadata: the pixels are upright already,
/// an EXIF orientation would turn them again (A20, A21).
pub fn jpeg(pic: &Picture, quality: u8) -> Result<Vec<u8>, FsError> {
    let failed = |e: jpeg_encoder::EncodingError| {
        FsError::new(FsErrorCode::Io, format!("no JPEG written: {e}"), None)
    };
    let too_large = |_| FsError::new(FsErrorCode::ImageTooLarge, "too large for a JPEG", None);
    let width = u16::try_from(pic.width).map_err(too_large)?;
    let height = u16::try_from(pic.height).map_err(too_large)?;
    let mut out = Vec::new();
    let mut encoder = Encoder::new(&mut out, quality);
    let color = if pic.gray {
        ColorType::Luma
    } else {
        encoder.set_sampling_factor(SamplingFactor::F_2_2);
        ColorType::Rgb
    };
    if let Some(icc) = &pic.icc {
        encoder.add_icc_profile(icc).map_err(failed)?;
    }
    encoder
        .encode(&pic.data, width, height, color)
        .map_err(failed)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picture(w: u32, h: u32, gray: bool, f: impl Fn(u32, u32) -> [u8; 3]) -> Picture {
        let mut data = Vec::new();
        for y in 0..h {
            for x in 0..w {
                data.extend_from_slice(&f(x, y)[..if gray { 1 } else { 3 }]);
            }
        }
        Picture {
            width: w,
            height: h,
            gray,
            data,
            icc: None,
        }
    }

    #[test]
    fn the_long_side_is_the_step() {
        assert_eq!(fit(4032, 3024, 512), (512, 384));
        assert_eq!(fit(3024, 4032, 512), (384, 512));
        assert_eq!(fit(400, 300, 512), (400, 300));
        assert_eq!(fit(512, 512, 512), (512, 512));
        assert_eq!(fit(16_384, 3, 256), (256, 1));
        assert_eq!(fit(1, 1, 256), (1, 1));
    }

    #[test]
    fn a_flat_colour_stays_exactly_that_colour() {
        for (w, h, side) in [
            (300, 200, 256),
            (1031, 777, 100),
            (999, 7, 50),
            (5, 900, 64),
        ] {
            for gray in [false, true] {
                let p = picture(w, h, gray, |_, _| [200, 100, 7]);
                let s = scale(&p, side);
                assert_eq!((s.width, s.height), fit(w, h, side));
                assert_eq!(s.gray, gray);
                let expected: &[u8] = if gray { &[200] } else { &[200, 100, 7] };
                assert_eq!(s.data.len(), (s.width * s.height) as usize * expected.len());
                assert!(s.data.chunks_exact(expected.len()).all(|px| px == expected));
            }
        }
    }

    #[test]
    fn nothing_moves_and_nothing_flickers() {
        // left red, right blue, with a one-pixel checkerboard in green: it must become an even mean
        let p = picture(1200, 800, false, |x, y| {
            let g = if (x + y) % 2 == 0 { 200 } else { 0 };
            if x < 600 { [250, g, 0] } else { [0, g, 250] }
        });
        for side in [300, 101] {
            let s = scale(&p, side);
            let at = |x: u32, y: u32| {
                let i = ((y * s.width + x) * 3) as usize;
                [s.data[i], s.data[i + 1], s.data[i + 2]]
            };
            let near = |a: [u8; 3], b: [u8; 3]| a.iter().zip(b).all(|(a, b)| a.abs_diff(b) <= 3);
            let half = s.width / 2;
            for y in [0, s.height / 2, s.height - 1] {
                for x in [0, half - 4] {
                    assert!(near(at(x, y), [250, 100, 0]), "{:?}", at(x, y));
                }
                for x in [half + 4, s.width - 1] {
                    assert!(near(at(x, y), [0, 100, 250]), "{:?}", at(x, y));
                }
            }
        }
    }

    #[test]
    fn the_jpeg_carries_the_profile_and_no_exif() {
        let mut p = picture(40, 30, false, |x, _| [(x * 6) as u8, 100, 50]);
        // larger than one JPEG segment can hold
        p.icc = Some((0..70_000u32).map(|i| i as u8).collect());
        let bytes = jpeg(&p, THUMB_QUALITY).unwrap();
        let seen = craft_metadata::embedded(&bytes);
        assert_eq!(seen.icc, p.icc);
        assert_eq!(seen.exif, None);
        let back = image::load_from_memory(&bytes).unwrap();
        assert_eq!((back.width(), back.height()), (40, 30));
        assert_eq!(back.color(), image::ColorType::Rgb8);

        let gray = picture(40, 30, true, |x, _| [(x * 6) as u8; 3]);
        let back = image::load_from_memory(&jpeg(&gray, FULL_QUALITY).unwrap()).unwrap();
        assert_eq!(back.color(), image::ColorType::L8);
    }
}
