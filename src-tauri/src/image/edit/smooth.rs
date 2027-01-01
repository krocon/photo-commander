//! 2-band Oklab frequency separation via separable cross-bilateral filtering (`op: "skinSmooth"`,
//! `A54`, `A73`, Design 010 §4.2).
//!
//! Also exports the shared separable cross-bilateral kernel [`cross_bilateral_pair_oklab`] reused
//! by `wrinkleReduce` (`A74`, Design 010 §4.3) so both operations maintain exact `<= 1/255` pixel
//! parity across Rust, WebGL2 and Canvas2D.

use super::color::smoothstep;
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};
use super::{MAX_THREADS, PARALLEL_THRESHOLD, WorkingImage};
use std::sync::Mutex;

pub const SKIN_REF_SIDE: f32 = 2000.0;
pub const SKIN_MIN_SIGMA: f32 = 0.8;
pub const SKIN_MAX_SIGMA: f32 = 24.0;
pub const SKIN_FINE_RATIO: f32 = 0.25;
pub const SKIN_MIN_FINE_SIGMA: f32 = 0.5;
pub const SKIN_RANGE_LO: f32 = 0.22;
pub const SKIN_RANGE_HI: f32 = 0.045;
pub const SKIN_SHINE_LO: f32 = 0.72;
pub const SKIN_SHINE_HI: f32 = 0.90;
pub const SKIN_SHINE_MAX: f32 = 0.65;
pub const BILATERAL_RADIUS_MULT: f32 = 2.5;
pub const MAX_BILATERAL_HALF: usize = 60;

pub const DEFAULT_SKIN_TEXTURE_PRESERVE: f32 = 65.0;
pub const DEFAULT_SKIN_RADIUS: f32 = 1.5;
pub const DEFAULT_SKIN_EDGE_PROTECT: f32 = 60.0;

const STRIP_ROWS: usize = 32;

/// Scales `radius` relative to `ref_long_side = 2000` into coarse & fine spatial sigmas
/// `(sigma_c, sigma_f)` (Design 010 §4.2).
#[inline]
pub fn bilateral_sigmas(radius: f32, ref_width: u32, ref_height: u32) -> (f32, f32) {
    let long_side = ref_width.max(ref_height) as f32;
    let sigma_c =
        (radius * 3.0 * (long_side / SKIN_REF_SIDE)).clamp(SKIN_MIN_SIGMA, SKIN_MAX_SIGMA);
    let sigma_f = (SKIN_FINE_RATIO * sigma_c).max(SKIN_MIN_FINE_SIGMA);
    (sigma_c, sigma_f)
}

/// Computes the Oklab range sigma from `edge_protect` in `[0, 100]`.
#[inline]
pub fn bilateral_range_sigma(edge_protect: f32) -> f32 {
    let t = (edge_protect / 100.0).clamp(0.0, 1.0);
    SKIN_RANGE_LO + (SKIN_RANGE_HI - SKIN_RANGE_LO) * t
}

/// Kernel half-width `ceil(2.5 * sigma)` clamped to [`MAX_BILATERAL_HALF`].
#[inline]
pub fn bilateral_half_width(sigma: f32) -> usize {
    ((sigma * BILATERAL_RADIUS_MULT).ceil() as usize).clamp(1, MAX_BILATERAL_HALF)
}

/// Conservative ROI padding needed by [`skin_smooth_ref_dims`] for masked execution (`A67`, `A73`).
#[inline]
pub fn bilateral_padding(radius: f32, ref_width: u32, ref_height: u32) -> usize {
    let (sigma_c, _) = bilateral_sigmas(radius, ref_width, ref_height);
    bilateral_half_width(sigma_c)
}

/// Precomputed 1D spatial Gaussian weights `exp(-(k^2) / (2 * sigma^2))` for `k = 0..=half`.
fn spatial_weights(sigma: f32) -> Vec<f32> {
    let half = bilateral_half_width(sigma);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    (0..=half)
        .map(|k| (-((k * k) as f32) * inv_2s2).exp())
        .collect()
}

/// Separable cross-bilateral filter in Oklab returning `(lab_coarse, l_fine)` for every pixel,
/// using `guide_lab` in both horizontal and vertical passes (shared by `skinSmooth` and
/// `wrinkleReduce`, `A73`, `A74`, `A76`).
pub(crate) fn cross_bilateral_pair_oklab(
    guide_lab: &[[f32; 3]],
    w: usize,
    h: usize,
    sigma_c: f32,
    sigma_f: f32,
    sigma_r: f32,
) -> (Vec<[f32; 3]>, Vec<f32>) {
    let n = w * h;
    let wc = spatial_weights(sigma_c);
    let wf = spatial_weights(sigma_f);
    let inv_2sr2 = 1.0 / (2.0 * sigma_r * sigma_r);

    // Pass 1 (Horizontal): store [L_c, a_c, b_c, L_f] packed per pixel (mirrors GPU RGBA pass 0).
    let mut horiz = vec![[0.0f32; 4]; n];
    let run_horiz_row = |y: usize, dst: &mut [[f32; 4]]| {
        let row = &guide_lab[y * w..(y + 1) * w];
        let max_x = (w - 1) as isize;
        for (x, out) in dst.iter_mut().enumerate() {
            let g0 = row[x];
            let xi = x as isize;

            let mut sc = g0;
            let mut wsum_c = 1.0f32;
            let mut sf_l = g0[0];
            let mut wsum_f = 1.0f32;

            for (k, &wsk_c) in wc.iter().enumerate().skip(1) {
                let ki = k as isize;
                let xl = (xi - ki).max(0) as usize;
                let xr = (xi + ki).min(max_x) as usize;
                let gl = row[xl];
                let gr = row[xr];

                let dl0 = gl[0] - g0[0];
                let dl1 = gl[1] - g0[1];
                let dl2 = gl[2] - g0[2];
                let wr_l = (-(dl0 * dl0 + dl1 * dl1 + dl2 * dl2) * inv_2sr2).exp();

                let dr0 = gr[0] - g0[0];
                let dr1 = gr[1] - g0[1];
                let dr2 = gr[2] - g0[2];
                let wr_r = (-(dr0 * dr0 + dr1 * dr1 + dr2 * dr2) * inv_2sr2).exp();

                let wl_c = wsk_c * wr_l;
                let wr_c = wsk_c * wr_r;
                sc[0] += gl[0] * wl_c + gr[0] * wr_c;
                sc[1] += gl[1] * wl_c + gr[1] * wr_c;
                sc[2] += gl[2] * wl_c + gr[2] * wr_c;
                wsum_c += wl_c + wr_c;

                if k < wf.len() {
                    let wsk_f = wf[k];
                    let wl_f = wsk_f * wr_l;
                    let wr_f = wsk_f * wr_r;
                    sf_l += gl[0] * wl_f + gr[0] * wr_f;
                    wsum_f += wl_f + wr_f;
                }
            }

            let inv_c = 1.0 / wsum_c;
            *out = [sc[0] * inv_c, sc[1] * inv_c, sc[2] * inv_c, sf_l / wsum_f];
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_rows_4(&mut horiz, w, run_horiz_row);
    } else {
        for (y, dst) in horiz.chunks_exact_mut(w).enumerate() {
            run_horiz_row(y, dst);
        }
    }

    // Pass 2 (Vertical): guide is still `guide_lab`; outputs packed [L_c, a_c, b_c, L_f].
    let mut vert = vec![[0.0f32; 4]; n];
    let run_vert_row = |y: usize, dst: &mut [[f32; 4]]| {
        let max_y = (h - 1) as isize;
        let yi = y as isize;
        let g_row = &guide_lab[y * w..(y + 1) * w];
        let h_row = &horiz[y * w..(y + 1) * w];
        for (x, out) in dst.iter_mut().enumerate() {
            let g0 = g_row[x];
            let h0 = h_row[x];

            let mut sc = [h0[0], h0[1], h0[2]];
            let mut wsum_c = 1.0f32;
            let mut sf_l = h0[3];
            let mut wsum_f = 1.0f32;

            for (k, &wsk_c) in wc.iter().enumerate().skip(1) {
                let ki = k as isize;
                let yu = (yi - ki).max(0) as usize;
                let yd = (yi + ki).min(max_y) as usize;
                let gu = guide_lab[yu * w + x];
                let gd = guide_lab[yd * w + x];
                let hu = horiz[yu * w + x];
                let hd = horiz[yd * w + x];

                let du0 = gu[0] - g0[0];
                let du1 = gu[1] - g0[1];
                let du2 = gu[2] - g0[2];
                let wr_u = (-(du0 * du0 + du1 * du1 + du2 * du2) * inv_2sr2).exp();

                let dd0 = gd[0] - g0[0];
                let dd1 = gd[1] - g0[1];
                let dd2 = gd[2] - g0[2];
                let wr_d = (-(dd0 * dd0 + dd1 * dd1 + dd2 * dd2) * inv_2sr2).exp();

                let wu_c = wsk_c * wr_u;
                let wd_c = wsk_c * wr_d;
                sc[0] += hu[0] * wu_c + hd[0] * wd_c;
                sc[1] += hu[1] * wu_c + hd[1] * wd_c;
                sc[2] += hu[2] * wu_c + hd[2] * wd_c;
                wsum_c += wu_c + wd_c;

                if k < wf.len() {
                    let wsk_f = wf[k];
                    let wu_f = wsk_f * wr_u;
                    let wd_f = wsk_f * wr_d;
                    sf_l += hu[3] * wu_f + hd[3] * wd_f;
                    wsum_f += wu_f + wd_f;
                }
            }

            let inv_c = 1.0 / wsum_c;
            *out = [sc[0] * inv_c, sc[1] * inv_c, sc[2] * inv_c, sf_l / wsum_f];
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_rows_4(&mut vert, w, run_vert_row);
    } else {
        for (y, dst) in vert.chunks_exact_mut(w).enumerate() {
            run_vert_row(y, dst);
        }
    }

    let mut coarse = Vec::with_capacity(n);
    let mut fine_l = Vec::with_capacity(n);
    for v in vert {
        coarse.push([v[0], v[1], v[2]]);
        fine_l.push(v[3]);
    }
    (coarse, fine_l)
}

/// Parameters for [`skin_smooth`] / [`skin_smooth_ref_dims`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SkinSmoothParams {
    pub smoothness: f32,
    pub texture_preserve: f32,
    pub color_evenness: f32,
    pub shine_reduce: f32,
    pub radius: f32,
    pub edge_protect: f32,
}

impl SkinSmoothParams {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.smoothness > 0.0 || self.color_evenness > 0.0 || self.shine_reduce > 0.0
    }
}

/// Applies 2-band Oklab frequency-separation skin smoothing (`A73`, Design 010 §4.2).
pub fn skin_smooth(img: WorkingImage, params: SkinSmoothParams) -> WorkingImage {
    let (w, h) = (img.width, img.height);
    skin_smooth_ref_dims(img, params, w, h)
}

/// Applies `skinSmooth` using `(ref_width, ref_height)` for sigma scaling so padded ROI masks
/// produce pixel-identical output to full-image execution (`A67`, `A73`).
pub fn skin_smooth_ref_dims(
    mut img: WorkingImage,
    params: SkinSmoothParams,
    ref_width: u32,
    ref_height: u32,
) -> WorkingImage {
    if !params.is_active() || img.width == 0 || img.height == 0 || img.data.is_empty() {
        return img;
    }

    let w = img.width as usize;
    let h = img.height as usize;
    let (sigma_c, sigma_f) = bilateral_sigmas(params.radius, ref_width, ref_height);
    let sigma_r = bilateral_range_sigma(params.edge_protect);

    let guide_lab: Vec<[f32; 3]> = img.data.iter().map(|&c| linear_rgb_to_oklab(c)).collect();
    let (coarse, fine_l) = cross_bilateral_pair_oklab(&guide_lab, w, h, sigma_c, sigma_f, sigma_r);

    let smooth_t = (params.smoothness / 100.0).clamp(0.0, 1.0);
    let tex_t = (params.texture_preserve / 100.0).clamp(0.0, 1.0);
    let shine_t = (params.shine_reduce / 100.0).clamp(0.0, 1.0) * SKIN_SHINE_MAX;
    let chroma_t = (params.smoothness.max(params.color_evenness) / 100.0).clamp(0.0, 1.0);

    for (i, dst) in img.data.iter_mut().enumerate() {
        let [l_in, a_in, b_in] = guide_lab[i];
        let [l_c, a_c, b_c] = coarse[i];
        let l_f = fine_l[i];

        let h_l = l_in - l_f;
        let l_smooth = l_c + tex_t * h_l;
        let l1 = l_in + (l_smooth - l_in) * smooth_t;

        let w_shine = smoothstep(SKIN_SHINE_LO, SKIN_SHINE_HI, l_in) * shine_t;
        let l_out = (l1 + (l1.min(l_c) - l1) * w_shine).max(0.0);

        let a_out = a_in + (a_c - a_in) * chroma_t;
        let b_out = b_in + (b_c - b_in) * chroma_t;
        *dst = oklab_to_linear_rgb([l_out, a_out, b_out]);
    }

    img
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_image_is_unchanged_and_zero_params_are_exact_noop() {
        let flat = WorkingImage {
            width: 12,
            height: 12,
            data: vec![[0.45, 0.30, 0.22]; 144],
            icc: None,
            was_gray: false,
        };
        let p = SkinSmoothParams {
            smoothness: 60.0,
            texture_preserve: 70.0,
            color_evenness: 40.0,
            shine_reduce: 30.0,
            radius: 1.5,
            edge_protect: 65.0,
        };
        let out = skin_smooth(flat.clone(), p);
        for (a, b) in out.data.iter().zip(&flat.data) {
            for ch in 0..3 {
                assert!((a[ch] - b[ch]).abs() < 1e-4, "drift: {a:?} vs {b:?}");
            }
        }

        let noop = SkinSmoothParams {
            smoothness: 0.0,
            texture_preserve: 65.0,
            color_evenness: 0.0,
            shine_reduce: 0.0,
            radius: 1.5,
            edge_protect: 60.0,
        };
        assert_eq!(skin_smooth(flat.clone(), noop).data, flat.data);
    }

    #[test]
    fn skin_smooth_preserves_high_contrast_edge_and_dampens_shine() {
        let (w, h) = (24u32, 24u32);
        let mut data = vec![[0.45, 0.30, 0.22]; (w * h) as usize];
        // High-contrast dark eyelash border on left half (x < 8)
        for y in 0..h as usize {
            for x in 0..8 {
                data[y * w as usize + x] = [0.02, 0.015, 0.01];
            }
        }
        // Specular forehead shine highlight patch (softly brighter than surrounding skin)
        for dy in -1i32..=1 {
            for dx in -1i32..=1 {
                let fall = if dx == 0 && dy == 0 { 1.0 } else { 0.55 };
                let idx = (12 + dy) as usize * w as usize + (16 + dx) as usize;
                data[idx] = [0.45 + 0.38 * fall, 0.30 + 0.45 * fall, 0.22 + 0.50 * fall];
            }
        }
        let orig_shine = data[12 * w as usize + 16][0];
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let out = skin_smooth(
            img,
            SkinSmoothParams {
                smoothness: 50.0,
                texture_preserve: 70.0,
                color_evenness: 40.0,
                shine_reduce: 85.0,
                radius: 2.0,
                edge_protect: 65.0,
            },
        );
        // Dark border stayed dark (edge_protect stopped bleeding across high-contrast jump)
        assert!(
            out.data[12 * 24 + 7][0] < 0.05,
            "got {:?}",
            out.data[12 * 24 + 7]
        );
        // Shine highlight was noticeably attenuated
        assert!(
            out.data[12 * 24 + 16][0] < orig_shine - 0.05,
            "expected shine reduction below {}, got {:?}",
            orig_shine - 0.05,
            out.data[12 * 24 + 16]
        );
    }
}
