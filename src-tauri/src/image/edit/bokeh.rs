//! Foreground-aware separable background blur, background exposure and background saturation
//! (`op: "portraitBokeh"`, `A54`, `A86`, Design 011 §3.6 & §4.5).
//!
//! Uses a compact bilinearly upsampled `w × h` R8 matte (`16 <= w, h <= 64`, `w * h <= 4096`)
//! where `1.0` = foreground subject and `0.0` = background.
//!
//! Separable 2-pass normalized convolution weighted by `w_bg = 1.0 - shaped_alpha`:
//! - Pass 1 (horizontal): stores `H.rgb = sum(w_s * w_bg * C) / sum_w`, `H.a = sum_w / norm_w`.
//! - Pass 2 (vertical): weights by `w_s * H.a`, producing the exact 2D normalized foreground-aware
//!   Gaussian blur without any foreground color bleeding into the background.
//! - Foreground pixels (`w_bg <= 1e-6`) are returned bit-for-bit unchanged.
//! - Mirrored verbatim in `src/app/features/editor/edit-math.ts` and `gl-pipeline.ts` (`<= 1/255`).

use super::color::{luma, smoothstep};
use super::{MAX_THREADS, PARALLEL_THRESHOLD, WorkingImage};
use std::sync::Mutex;

pub const BOKEH_REF_SIDE: f32 = 2000.0;
pub const BOKEH_MIN_SIGMA: f32 = 0.6;
pub const BOKEH_MAX_SIGMA: f32 = 24.0;
pub const BOKEH_RADIUS_MULT: f32 = 2.5;
pub const MAX_BOKEH_HALF: usize = 60;

pub const MIN_MATTE_SIDE: u32 = 16;
pub const MAX_MATTE_SIDE: u32 = 64;
pub const MAX_MATTE_BYTES: usize = 4096;

pub const DEFAULT_BOKEH_RADIUS: f32 = 3.0;
pub const DEFAULT_BOKEH_EDGE_FEATHER: f32 = 0.35;

const STRIP_ROWS: usize = 32;

/// Compact bilinearly interpolated foreground alpha matte (`1.0` = subject, `0.0` = background).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BokehMatte {
    pub w: u32,
    pub h: u32,
    /// Raw R8 alpha bytes (`w * h`, `255` = subject, `0` = background).
    pub alpha: Vec<u8>,
}

impl BokehMatte {
    pub fn to_base64(&self) -> String {
        encode_base64(&self.alpha)
    }

    pub fn from_base64(w: u32, h: u32, encoded: &str) -> Result<Self, String> {
        if !(MIN_MATTE_SIDE..=MAX_MATTE_SIDE).contains(&w)
            || !(MIN_MATTE_SIDE..=MAX_MATTE_SIDE).contains(&h)
        {
            return Err(format!(
                "portraitBokeh.matte dimensions must be in {MIN_MATTE_SIDE}..={MAX_MATTE_SIDE}"
            ));
        }
        let expected = (w as usize) * (h as usize);
        if expected > MAX_MATTE_BYTES {
            return Err(format!(
                "portraitBokeh.matte pixel count exceeds {MAX_MATTE_BYTES}"
            ));
        }
        let bytes = decode_base64(encoded.trim())
            .ok_or_else(|| "portraitBokeh.matte.alpha must be valid standard base64".to_owned())?;
        if bytes.len() != expected {
            return Err(format!(
                "portraitBokeh.matte.alpha decoded to {} bytes, expected {expected} ({w}x{h})",
                bytes.len()
            ));
        }
        Ok(Self { w, h, alpha: bytes })
    }

    /// Texel-centered bilinear matte sample matching WebGL2 `GL_LINEAR` + `GL_CLAMP_TO_EDGE`
    /// at normalized UV `(u, v) = ((x + 0.5) / W, (y + 0.5) / H)`.
    #[inline]
    pub fn sample_raw(&self, u: f32, v: f32) -> f32 {
        let mw = self.w as usize;
        let mh = self.h as usize;
        let fx = (u * mw as f32 - 0.5).clamp(0.0, (mw - 1) as f32);
        let fy = (v * mh as f32 - 0.5).clamp(0.0, (mh - 1) as f32);
        let x0 = fx.floor() as usize;
        let y0 = fy.floor() as usize;
        let x1 = (x0 + 1).min(mw - 1);
        let y1 = (y0 + 1).min(mh - 1);
        let tx = fx - x0 as f32;
        let ty = fy - y0 as f32;
        let a00 = f32::from(self.alpha[y0 * mw + x0]) / 255.0;
        let a10 = f32::from(self.alpha[y0 * mw + x1]) / 255.0;
        let a01 = f32::from(self.alpha[y1 * mw + x0]) / 255.0;
        let a11 = f32::from(self.alpha[y1 * mw + x1]) / 255.0;
        let top = a00 + (a10 - a00) * tx;
        let bot = a01 + (a11 - a01) * tx;
        top + (bot - top) * ty
    }
}

/// Parameters for [`portrait_bokeh`].
#[derive(Debug, Clone, PartialEq)]
pub struct PortraitBokehParams {
    pub blur: f32,
    pub radius: f32,
    pub bg_exposure: f32,
    pub bg_saturation: f32,
    pub edge_feather: f32,
    pub matte: BokehMatte,
}

impl PortraitBokehParams {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.blur > 0.0 || self.bg_exposure.abs() > 1e-4 || self.bg_saturation.abs() > 1e-4
    }
}

/// Shapes raw matte alpha `[0, 1]` using `edge_feather ∈ [0, 1]` while keeping exact endpoints
/// (`0.0 -> 0.0`, `1.0 -> 1.0`).
#[inline]
pub fn shape_matte_alpha(raw: f32, edge_feather: f32) -> f32 {
    let half = 0.02 + 0.48 * edge_feather.clamp(0.0, 1.0);
    let lo = 0.5 - half;
    let hi = 0.5 + half;
    smoothstep(lo, hi, raw.clamp(0.0, 1.0))
}

/// Scales `radius` relative to `BOKEH_REF_SIDE = 2000` into a Gaussian sigma in pixels.
#[inline]
pub fn bokeh_sigma(radius: f32, width: u32, height: u32) -> f32 {
    let long_side = width.max(height) as f32;
    (radius * 2.5 * (long_side / BOKEH_REF_SIDE)).clamp(BOKEH_MIN_SIGMA, BOKEH_MAX_SIGMA)
}

/// Kernel half-width `ceil(2.5 * sigma)` clamped to [`MAX_BOKEH_HALF`].
#[inline]
pub fn bokeh_half_width(sigma: f32) -> usize {
    ((sigma * BOKEH_RADIUS_MULT).ceil() as usize).clamp(1, MAX_BOKEH_HALF)
}

fn spatial_weights(sigma: f32) -> (Vec<f32>, f32) {
    let half = bokeh_half_width(sigma);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    let mut weights = Vec::with_capacity(half + 1);
    let mut norm = 0.0f32;
    for k in 0..=half {
        let w = (-((k * k) as f32) * inv_2s2).exp();
        weights.push(w);
        norm += if k == 0 { w } else { 2.0 * w };
    }
    (weights, norm)
}

/// Applies foreground-aware separable background blur, background exposure and background
/// saturation (`op: "portraitBokeh"`, `A86`, Design 011 §4.5).
pub fn portrait_bokeh(mut img: WorkingImage, params: &PortraitBokehParams) -> WorkingImage {
    if !params.is_active() || img.width == 0 || img.height == 0 || img.data.is_empty() {
        return img;
    }

    let w = img.width as usize;
    let h = img.height as usize;
    let n = w * h;
    let inv_w = 1.0 / w as f32;
    let inv_h = 1.0 / h as f32;
    let edge_feather = params.edge_feather.clamp(0.0, 1.0);

    // Precompute per-pixel background weight `w_bg = 1.0 - shaped_alpha`.
    let mut w_bg = vec![0.0f32; n];
    for y in 0..h {
        let v = (y as f32 + 0.5) * inv_h;
        let row = &mut w_bg[y * w..(y + 1) * w];
        for (x, slot) in row.iter_mut().enumerate() {
            let u = (x as f32 + 0.5) * inv_w;
            let raw = params.matte.sample_raw(u, v);
            *slot = 1.0 - shape_matte_alpha(raw, edge_feather);
        }
    }

    let blur_t = (params.blur / 100.0).clamp(0.0, 1.0);
    let exp_mult = 2.0_f32.powf(params.bg_exposure);
    let sat_factor = (1.0 + params.bg_saturation / 100.0).max(0.0);

    // Fast path: background exposure / saturation only (no spatial blur passes).
    if blur_t <= 0.0 {
        for i in 0..n {
            let wb = w_bg[i];
            if wb <= 1e-6 {
                continue;
            }
            let src = img.data[i];
            let bg = apply_bg_grade(src, exp_mult, sat_factor);
            img.data[i] = [
                src[0] + (bg[0] - src[0]) * wb,
                src[1] + (bg[1] - src[1]) * wb,
                src[2] + (bg[2] - src[2]) * wb,
            ];
        }
        return img;
    }

    let sigma = bokeh_sigma(params.radius, img.width, img.height);
    let (weights, norm_w) = spatial_weights(sigma);
    let inv_norm_w = 1.0 / norm_w;
    let src_data = &img.data;

    // Pass 1 (Horizontal): store [rgb_norm, sum_w / norm_w].
    let mut horiz = vec![[0.0f32; 4]; n];
    let run_horiz = |y: usize, dst: &mut [[f32; 4]]| {
        let base = y * w;
        let max_x = (w - 1) as isize;
        for (x, out) in dst.iter_mut().enumerate() {
            let xi = x as isize;
            let c0 = src_data[base + x];
            let wb0 = w_bg[base + x];
            let mut sr = c0[0] * wb0;
            let mut sg = c0[1] * wb0;
            let mut sb = c0[2] * wb0;
            let mut sw = wb0;

            for (k, &wk) in weights.iter().enumerate().skip(1) {
                let ki = k as isize;
                let xl = (xi - ki).max(0) as usize;
                let xr = (xi + ki).min(max_x) as usize;
                let cl = src_data[base + xl];
                let cr = src_data[base + xr];
                let wl = wk * w_bg[base + xl];
                let wr = wk * w_bg[base + xr];
                sr += cl[0] * wl + cr[0] * wr;
                sg += cl[1] * wl + cr[1] * wr;
                sb += cl[2] * wl + cr[2] * wr;
                sw += wl + wr;
            }

            if sw > 1e-5 {
                let inv_sw = 1.0 / sw;
                *out = [sr * inv_sw, sg * inv_sw, sb * inv_sw, sw * inv_norm_w];
            } else {
                *out = [c0[0], c0[1], c0[2], 0.0];
            }
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_rows_4(&mut horiz, w, run_horiz);
    } else {
        for (y, dst) in horiz.chunks_exact_mut(w).enumerate() {
            run_horiz(y, dst);
        }
    }

    // Pass 2 (Vertical) + exposure/saturation + exact foreground composite.
    let mut out_data = vec![[0.0f32; 3]; n];
    let run_vert = |y: usize, dst: &mut [[f32; 3]]| {
        let base = y * w;
        let max_y = (h - 1) as isize;
        let yi = y as isize;
        for (x, out) in dst.iter_mut().enumerate() {
            let src = src_data[base + x];
            let wb = w_bg[base + x];
            if wb <= 1e-6 {
                *out = src;
                continue;
            }
            let h0 = horiz[base + x];
            let mut sr = h0[0] * h0[3];
            let mut sg = h0[1] * h0[3];
            let mut sb = h0[2] * h0[3];
            let mut sw = h0[3];

            for (k, &wk) in weights.iter().enumerate().skip(1) {
                let ki = k as isize;
                let yu = (yi - ki).max(0) as usize;
                let yd = (yi + ki).min(max_y) as usize;
                let hu = horiz[yu * w + x];
                let hd = horiz[yd * w + x];
                let wu = wk * hu[3];
                let wd = wk * hd[3];
                sr += hu[0] * wu + hd[0] * wd;
                sg += hu[1] * wu + hd[1] * wd;
                sb += hu[2] * wu + hd[2] * wd;
                sw += wu + wd;
            }

            let blurred = if sw > 1e-5 {
                let inv_sw = 1.0 / sw;
                [sr * inv_sw, sg * inv_sw, sb * inv_sw]
            } else {
                src
            };
            let mixed = [
                src[0] + (blurred[0] - src[0]) * blur_t,
                src[1] + (blurred[1] - src[1]) * blur_t,
                src[2] + (blurred[2] - src[2]) * blur_t,
            ];
            let bg = apply_bg_grade(mixed, exp_mult, sat_factor);
            *out = [
                src[0] + (bg[0] - src[0]) * wb,
                src[1] + (bg[1] - src[1]) * wb,
                src[2] + (bg[2] - src[2]) * wb,
            ];
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_rows_3(&mut out_data, w, run_vert);
    } else {
        for (y, dst) in out_data.chunks_exact_mut(w).enumerate() {
            run_vert(y, dst);
        }
    }

    img.data = out_data;
    img
}

#[inline]
fn apply_bg_grade(c: [f32; 3], exp_mult: f32, sat_factor: f32) -> [f32; 3] {
    let r = c[0] * exp_mult;
    let g = c[1] * exp_mult;
    let b = c[2] * exp_mult;
    let y = luma([r, g, b]);
    [
        (y + (r - y) * sat_factor).max(0.0),
        (y + (g - y) * sat_factor).max(0.0),
        (y + (b - y) * sat_factor).max(0.0),
    ]
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_b64_char(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for (i, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (i + 1) * 4 == bytes.len();
        let v0 = decode_b64_char(chunk[0])?;
        let v1 = decode_b64_char(chunk[1])?;
        match (chunk[2], chunk[3]) {
            (b'=', b'=') if is_last => {
                out.push((v0 << 2) | (v1 >> 4));
            }
            (c2, b'=') if is_last => {
                let v2 = decode_b64_char(c2)?;
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
            }
            (c2, c3) => {
                let v2 = decode_b64_char(c2)?;
                let v3 = decode_b64_char(c3)?;
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
                out.push((v2 << 6) | v3);
            }
        }
    }
    Some(out)
}

fn parallel_rows_4<F>(out: &mut [[f32; 4]], row_w: usize, f: F)
where
    F: Fn(usize, &mut [[f32; 4]]) + Sync,
{
    let strips = Mutex::new(out.chunks_mut(STRIP_ROWS * row_w).enumerate());
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some((strip_idx, buf)) = next else {
            return;
        };
        let base_y = strip_idx * STRIP_ROWS;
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

fn parallel_rows_3<F>(out: &mut [[f32; 3]], row_w: usize, f: F)
where
    F: Fn(usize, &mut [[f32; 3]]) + Sync,
{
    let strips = Mutex::new(out.chunks_mut(STRIP_ROWS * row_w).enumerate());
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some((strip_idx, buf)) = next else {
            return;
        };
        let base_y = strip_idx * STRIP_ROWS;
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

    fn center_matte() -> BokehMatte {
        let (mw, mh) = (16u32, 16u32);
        let mut alpha = vec![0u8; (mw * mh) as usize];
        for y in 4..12 {
            for x in 4..12 {
                alpha[y * mw as usize + x] = 255;
            }
        }
        BokehMatte {
            w: mw,
            h: mh,
            alpha,
        }
    }

    #[test]
    fn foreground_pixels_at_alpha_one_are_pixel_exact_invariant_and_do_not_bleed() {
        let (w, h) = (32u32, 32u32);
        let mut data = vec![[0.05, 0.08, 0.12]; (w * h) as usize];
        // Bright red foreground square in center (x, y in 10..22 — solidly inside matte = 255).
        for y in 10..22 {
            for x in 10..22 {
                data[y * w as usize + x] = [0.95, 0.05, 0.05];
            }
        }
        // Background checkerboard spike far from foreground to confirm blur softens background.
        for y in 0..8 {
            for x in 0..8 {
                if (x + y) % 2 == 0 {
                    data[y * w as usize + x] = [0.40, 0.45, 0.50];
                }
            }
        }
        let orig = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let params = PortraitBokehParams {
            blur: 80.0,
            radius: 4.0,
            bg_exposure: -0.5,
            bg_saturation: -40.0,
            edge_feather: 0.3,
            matte: center_matte(),
        };
        let out = portrait_bokeh(orig.clone(), &params);

        // 1. Interior foreground pixels must be bit-for-bit identical!
        for y in 11..21 {
            for x in 11..21 {
                let idx = y * w as usize + x;
                assert_eq!(out.data[idx], orig.data[idx], "fg drifted at ({x},{y})");
            }
        }

        // 2. Background pixels adjacent to the bright red foreground must NOT turn red!
        let near_bg = out.data[16 * w as usize + 5];
        assert!(
            near_bg[0] < 0.15,
            "red foreground bled into background: {near_bg:?}"
        );

        // 3. Background checkerboard contrast must be blurred and darkened.
        let bg_a = out.data[3 * w as usize + 3][0];
        let bg_b = out.data[3 * w as usize + 4][0];
        assert!(
            (bg_a - bg_b).abs() < 0.12,
            "expected blurred bg: {bg_a} vs {bg_b}"
        );
    }

    #[test]
    fn identity_params_return_exact_copy() {
        let orig = WorkingImage {
            width: 16,
            height: 16,
            data: vec![[0.3, 0.4, 0.5]; 256],
            icc: None,
            was_gray: false,
        };
        let params = PortraitBokehParams {
            blur: 0.0,
            radius: 3.0,
            bg_exposure: 0.0,
            bg_saturation: 0.0,
            edge_feather: 0.35,
            matte: center_matte(),
        };
        assert_eq!(portrait_bokeh(orig.clone(), &params).data, orig.data);
    }
}
