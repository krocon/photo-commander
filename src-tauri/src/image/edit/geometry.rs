//! Geometric operations (`rotate`, `flip`, `crop` with straightening) plus EXIF orientation and
//! `f32` Catmull-Rom downscaling for linear working images.
//!
//! Coordinate convention (shared with M4 WebGL2/TS, `A54`):
//! - Image axes have `+x` pointing right and `+y` pointing down, pixel `(x, y)` centered at
//!   `(x + 0.5, y + 0.5)`.
//! - Positive `angle` (degrees) rotates the image **clockwise** around its center `(W/2, H/2)`.
//! - Out-of-bounds samples during angled rotation clamp to image edges (matching WebGL
//!   `CLAMP_TO_EDGE`).
//! - Normalized crop rectangle `[x, y, width, height]` is applied after rotation and always
//!   clamped to at least `1 × 1` pixel.

use super::{MAX_THREADS, PARALLEL_THRESHOLD, RenderQuality, WorkingImage};
use crate::image::render;
use std::sync::Mutex;

const GEOM_STRIP_ROWS: usize = 64;

/// Lossless 90° / 180° / 270° clockwise pixel rotation.
pub fn rotate(img: WorkingImage, degrees: u16) -> WorkingImage {
    let turn = match degrees {
        90 => 6,
        180 => 3,
        270 => 8,
        _ => return img,
    };
    orient_exif(img, turn)
}

/// Horizontal and/or vertical pixel mirror.
pub fn flip(img: WorkingImage, horizontal: bool, vertical: bool) -> WorkingImage {
    if !horizontal && !vertical {
        return img;
    }
    let turn = match (horizontal, vertical) {
        (true, false) => 2,
        (false, true) => 4,
        (true, true) => 3,
        (false, false) => return img,
    };
    orient_exif(img, turn)
}

/// Applies an EXIF orientation (`1..=8`) losslessly to a [`WorkingImage`], matching
/// `craft_image_codecs::Image::oriented(turn)`.
pub fn orient_exif(img: WorkingImage, turn: u16) -> WorkingImage {
    let (w, h) = (img.width as usize, img.height as usize);
    if w == 0 || h == 0 || !matches!(turn, 2..=8) {
        return img;
    }
    let (out_w, out_h) = if turn >= 5 { (h, w) } else { (w, h) };
    let mut out = vec![[0.0f32; 3]; out_w * out_h];
    let src = &img.data;

    let map_row = |dy: usize, dst_row: &mut [[f32; 3]]| {
        for (dx, px) in dst_row.iter_mut().enumerate() {
            let (sx, sy) = match turn {
                2 => (w - 1 - dx, dy),
                3 => (w - 1 - dx, h - 1 - dy),
                4 => (dx, h - 1 - dy),
                5 => (dy, dx),
                6 => (dy, h - 1 - dx),
                7 => (w - 1 - dy, h - 1 - dx),
                8 => (w - 1 - dy, dx),
                _ => (dx, dy),
            };
            *px = src[sy * w + sx];
        }
    };

    if out_w * out_h >= PARALLEL_THRESHOLD {
        parallel_rows(&mut out, out_w, map_row);
    } else {
        for (dy, dst_row) in out.chunks_exact_mut(out_w).enumerate() {
            map_row(dy, dst_row);
        }
    }

    WorkingImage {
        width: out_w as u32,
        height: out_h as u32,
        data: out,
        icc: img.icc,
        was_gray: img.was_gray,
    }
}

/// Rotates around the image center by `angle` degrees (clockwise in `+x` right, `+y` down image
/// coordinates) and crops to the normalized rectangle `[x, y, width, height]` (clamped to
/// `>= 1 × 1` px).
///
/// Resampling when `angle != 0`:
/// - [`RenderQuality::Fast`]: bilinear (matches WebGL2 `gl.LINEAR`).
/// - [`RenderQuality::High`]: 4×4 Catmull-Rom bicubic (clamped `>= 0.0`, preserving HDR `> 1.0`).
pub fn crop(
    img: WorkingImage,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    angle: f32,
    quality: RenderQuality,
) -> WorkingImage {
    let (w, h) = (img.width, img.height);
    if w == 0 || h == 0 {
        return img;
    }

    let x0 = ((x * w as f32).round() as u32).min(w.saturating_sub(1));
    let y0 = ((y * h as f32).round() as u32).min(h.saturating_sub(1));
    let x1 = (((x + width) * w as f32).round() as u32).clamp(x0 + 1, w);
    let y1 = (((y + height) * h as f32).round() as u32).clamp(y0 + 1, h);
    let out_w = (x1 - x0) as usize;
    let out_h = (y1 - y0) as usize;

    // Exact axis-aligned fast path (zero resampling blur).
    if angle.abs() < 1e-6 {
        if x0 == 0 && y0 == 0 && out_w == w as usize && out_h == h as usize {
            return img;
        }
        let src_w = w as usize;
        let x0_u = x0 as usize;
        let y0_u = y0 as usize;
        let mut out = Vec::with_capacity(out_w * out_h);
        for row in 0..out_h {
            let start = (y0_u + row) * src_w + x0_u;
            out.extend_from_slice(&img.data[start..start + out_w]);
        }
        return WorkingImage {
            width: out_w as u32,
            height: out_h as u32,
            data: out,
            icc: img.icc,
            was_gray: img.was_gray,
        };
    }

    let (src_w, src_h) = (w as usize, h as usize);
    let cx = src_w as f32 * 0.5;
    let cy = src_h as f32 * 0.5;
    // Positive angle = clockwise in (+x right, +y down).
    // Inverse transform from rotated canvas (ux, uy) back to source (sx, sy):
    //   sx = cx + cos(theta) * ux + sin(theta) * uy - 0.5
    //   sy = cy - sin(theta) * ux + cos(theta) * uy - 0.5
    let theta = angle.to_radians();
    let (sin_t, cos_t) = theta.sin_cos();
    let src = &img.data;
    let mut out = vec![[0.0f32; 3]; out_w * out_h];

    let render_row = |oy: usize, dst_row: &mut [[f32; 3]]| {
        let uy = (y0 as usize + oy) as f32 + 0.5 - cy;
        for (ox, px) in dst_row.iter_mut().enumerate() {
            let ux = (x0 as usize + ox) as f32 + 0.5 - cx;
            let sx = cx + cos_t * ux + sin_t * uy - 0.5;
            let sy = cy - sin_t * ux + cos_t * uy - 0.5;
            *px = match quality {
                RenderQuality::Fast => sample_bilinear(src, src_w, src_h, sx, sy),
                RenderQuality::High => sample_catmull_rom(src, src_w, src_h, sx, sy),
            };
        }
    };

    if out_w * out_h >= PARALLEL_THRESHOLD {
        parallel_rows(&mut out, out_w, render_row);
    } else {
        for (oy, dst_row) in out.chunks_exact_mut(out_w).enumerate() {
            render_row(oy, dst_row);
        }
    }

    WorkingImage {
        width: out_w as u32,
        height: out_h as u32,
        data: out,
        icc: img.icc,
        was_gray: img.was_gray,
    }
}

/// Downscales a [`WorkingImage`] in linear `f32` space so its long side is at most `side`,
/// preserving highlight headroom `> 1.0` (never upscales).
pub fn scale(img: WorkingImage, side: u32) -> WorkingImage {
    if side == 0 || img.width == 0 || img.height == 0 {
        return img;
    }
    let (dw, dh) = render::fit(img.width, img.height, side);
    if (dw, dh) == (img.width, img.height) {
        return img;
    }
    let (w, h) = (img.width as usize, img.height as usize);
    let (dw_u, dh_u) = (dw as usize, dh as usize);
    let block = (w / (2 * dw_u)).min(h / (2 * dh_u));
    let data = if block >= 2 {
        let (small, sw, sh) = average_f32(&img.data, w, h, block);
        resample_f32(&small, sw, sh, dw_u, dh_u)
    } else {
        resample_f32(&img.data, w, h, dw_u, dh_u)
    };
    WorkingImage {
        width: dw,
        height: dh,
        data,
        icc: img.icc,
        was_gray: img.was_gray,
    }
}

#[inline]
fn at_clamped(src: &[[f32; 3]], w: usize, h: usize, x: isize, y: isize) -> [f32; 3] {
    let cx = x.clamp(0, (w - 1) as isize) as usize;
    let cy = y.clamp(0, (h - 1) as isize) as usize;
    src[cy * w + cx]
}

#[inline]
pub(crate) fn sample_bilinear(src: &[[f32; 3]], w: usize, h: usize, sx: f32, sy: f32) -> [f32; 3] {
    let x0 = sx.floor() as isize;
    let y0 = sy.floor() as isize;
    let fx = sx - x0 as f32;
    let fy = sy - y0 as f32;
    let p00 = at_clamped(src, w, h, x0, y0);
    let p10 = at_clamped(src, w, h, x0 + 1, y0);
    let p01 = at_clamped(src, w, h, x0, y0 + 1);
    let p11 = at_clamped(src, w, h, x0 + 1, y0 + 1);
    let w00 = (1.0 - fx) * (1.0 - fy);
    let w10 = fx * (1.0 - fy);
    let w01 = (1.0 - fx) * fy;
    let w11 = fx * fy;
    [
        (p00[0] * w00 + p10[0] * w10 + p01[0] * w01 + p11[0] * w11).max(0.0),
        (p00[1] * w00 + p10[1] * w10 + p01[1] * w01 + p11[1] * w11).max(0.0),
        (p00[2] * w00 + p10[2] * w10 + p01[2] * w01 + p11[2] * w11).max(0.0),
    ]
}

#[inline]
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

#[inline]
pub(crate) fn sample_catmull_rom(
    src: &[[f32; 3]],
    w: usize,
    h: usize,
    sx: f32,
    sy: f32,
) -> [f32; 3] {
    let ix = sx.floor() as isize;
    let iy = sy.floor() as isize;
    let tx = sx - ix as f32;
    let ty = sy - iy as f32;
    let wx = [
        catmull_rom(-1.0 - tx),
        catmull_rom(-tx),
        catmull_rom(1.0 - tx),
        catmull_rom(2.0 - tx),
    ];
    let wy = [
        catmull_rom(-1.0 - ty),
        catmull_rom(-ty),
        catmull_rom(1.0 - ty),
        catmull_rom(2.0 - ty),
    ];
    let mut sum = [0.0f32; 3];
    for (j, &wj) in wy.iter().enumerate() {
        let row_y = iy + j as isize - 1;
        let mut row_sum = [0.0f32; 3];
        for (k, &wk) in wx.iter().enumerate() {
            let p = at_clamped(src, w, h, ix + k as isize - 1, row_y);
            row_sum[0] += p[0] * wk;
            row_sum[1] += p[1] * wk;
            row_sum[2] += p[2] * wk;
        }
        sum[0] += row_sum[0] * wj;
        sum[1] += row_sum[1] * wj;
        sum[2] += row_sum[2] * wj;
    }
    [sum[0].max(0.0), sum[1].max(0.0), sum[2].max(0.0)]
}

fn average_f32(src: &[[f32; 3]], w: usize, h: usize, f: usize) -> (Vec<[f32; 3]>, usize, usize) {
    let (dw, dh) = (w.div_ceil(f), h.div_ceil(f));
    let mut out = vec![[0.0f32; 3]; dw * dh];
    let mut sums = vec![[0.0f32; 3]; w];
    for (dst, rows) in out.chunks_exact_mut(dw).zip(src.chunks(w * f)) {
        sums.fill([0.0; 3]);
        let n_rows = rows.len() / w;
        for row in rows.chunks_exact(w) {
            for (s, &px) in sums.iter_mut().zip(row) {
                s[0] += px[0];
                s[1] += px[1];
                s[2] += px[2];
            }
        }
        for (px, block) in dst.iter_mut().zip(sums.chunks(f)) {
            let inv = 1.0 / (block.len() * n_rows) as f32;
            let mut total = [0.0f32; 3];
            for s in block {
                total[0] += s[0];
                total[1] += s[1];
                total[2] += s[2];
            }
            *px = [total[0] * inv, total[1] * inv, total[2] * inv];
        }
    }
    (out, dw, dh)
}

struct Taps {
    first: Vec<usize>,
    weights: Vec<f32>,
    n: usize,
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

fn resample_f32(src: &[[f32; 3]], w: usize, h: usize, dw: usize, dh: usize) -> Vec<[f32; 3]> {
    let (across, down) = (Taps::new(w, dw), Taps::new(h, dh));
    let mut out = vec![[0.0f32; 3]; dw * dh];
    let mut line = vec![[0.0f32; 3]; w];
    for (y, dst) in out.chunks_exact_mut(dw).enumerate() {
        line.fill([0.0; 3]);
        let (top, weights) = down.at(y);
        for (row, &weight) in src[top * w..].chunks_exact(w).zip(weights) {
            if weight != 0.0 {
                for (sum, &v) in line.iter_mut().zip(row) {
                    sum[0] += weight * v[0];
                    sum[1] += weight * v[1];
                    sum[2] += weight * v[2];
                }
            }
        }
        for (x, px) in dst.iter_mut().enumerate() {
            let (left, weights) = across.at(x);
            let mut sum = [0.0f32; 3];
            for (v, &weight) in line[left..].iter().zip(weights) {
                sum[0] += v[0] * weight;
                sum[1] += v[1] * weight;
                sum[2] += v[2] * weight;
            }
            *px = [sum[0].max(0.0), sum[1].max(0.0), sum[2].max(0.0)];
        }
    }
    out
}

fn parallel_rows<F>(out: &mut [[f32; 3]], row_w: usize, f: F)
where
    F: Fn(usize, &mut [[f32; 3]]) + Sync,
{
    let strips = Mutex::new(out.chunks_mut(GEOM_STRIP_ROWS * row_w).enumerate());
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some((strip_idx, buf)) = next else {
            return;
        };
        let base_y = strip_idx * GEOM_STRIP_ROWS;
        for (dy, row) in buf.chunks_exact_mut(row_w).enumerate() {
            f(base_y + dy, row);
        }
    };
    std::thread::scope(|s| {
        for _ in 1..threads {
            s.spawn(work);
        }
        work();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_img() -> WorkingImage {
        // 4x2 image with distinct RGB pixels at each coordinate.
        let mut data = Vec::new();
        for y in 0..2u32 {
            for x in 0..4u32 {
                data.push([x as f32 * 0.25, y as f32 * 0.5, (x + y) as f32 * 0.1]);
            }
        }
        WorkingImage {
            width: 4,
            height: 2,
            data,
            icc: None,
            was_gray: false,
        }
    }

    #[test]
    fn rotate_roundtrips_and_turns_clockwise() {
        let img = sample_img();
        let r90 = rotate(img.clone(), 90);
        assert_eq!((r90.width, r90.height), (2, 4));
        // Top-left (0, 0) moves to top-right (1, 0) on 90° clockwise rotation.
        assert_eq!(r90.data[1], img.data[0]);
        assert_eq!(rotate(r90, 270).data, img.data);

        let r180 = rotate(img.clone(), 180);
        assert_eq!((r180.width, r180.height), (4, 2));
        assert_eq!(r180.data[7], img.data[0]);
        assert_eq!(rotate(r180, 180).data, img.data);
    }

    #[test]
    fn flip_is_involution_and_no_op_when_false() {
        let img = sample_img();
        assert_eq!(flip(img.clone(), false, false).data, img.data);
        let fh = flip(img.clone(), true, false);
        assert_eq!(fh.data[0], img.data[3]);
        assert_eq!(flip(fh, true, false).data, img.data);
        let fv = flip(img.clone(), false, true);
        assert_eq!(fv.data[0], img.data[4]);
        assert_eq!(flip(fv, false, true).data, img.data);
    }

    #[test]
    fn crop_clamps_to_at_least_1x1_and_matches_90_deg_direction() {
        let img = sample_img();
        let tiny = crop(img.clone(), 1.0, 1.0, 0.01, 0.01, 0.0, RenderQuality::High);
        assert_eq!((tiny.width, tiny.height), (1, 1));
        assert_eq!(tiny.data[0], img.data[7]);

        // Positive angle = clockwise: on a 4x4 square, +90° moves top-left corner toward top-right.
        let mut sq = vec![[0.0f32; 3]; 16];
        sq[0] = [1.0, 0.0, 0.0];
        let square = WorkingImage {
            width: 4,
            height: 4,
            data: sq,
            icc: None,
            was_gray: false,
        };
        let turned = crop(square, 0.0, 0.0, 1.0, 1.0, 90.0, RenderQuality::Fast);
        assert!(turned.data[3][0] > 0.99, "got {:?}", turned.data[3]);
    }

    #[test]
    fn linear_scale_preserves_hdr_headroom() {
        let hdr = WorkingImage {
            width: 64,
            height: 32,
            data: vec![[1.75, 1.25, 0.5]; 64 * 32],
            icc: None,
            was_gray: false,
        };
        let small = scale(hdr, 16);
        assert_eq!((small.width, small.height), (16, 8));
        for px in &small.data {
            assert!((px[0] - 1.75).abs() < 1e-4);
            assert!((px[1] - 1.25).abs() < 1e-4);
            assert!((px[2] - 0.5).abs() < 1e-4);
        }
    }
}
