//! Luminance Unsharp Mask via separable Gaussian blur in linear `f32` RGB.
//!
//! Exact specification shared with M4 WebGL2/TS (`A54`):
//! - Effective Gaussian sigma scales proportionally to the image's long side so thumbnails,
//!   live previews and full-resolution exports exhibit consistent perceived sharpness:
//!   `sigma = clamp(radius * (max(width, height) / SHARPEN_REF_SIDE), SHARPEN_MIN_SIGMA, SHARPEN_MAX_SIGMA)`
//!   with `SHARPEN_REF_SIDE = 2000.0`, `SHARPEN_MIN_SIGMA = 0.5`, `SHARPEN_MAX_SIGMA = 16.0`.
//! - Kernel half-width: `half = ceil(3.0 * sigma)` with normalized 1D Gaussian weights
//!   `w[k] = exp(-(k^2) / (2 * sigma^2))` for `k = 0..=half`, edge pixels clamped to `[0, dim - 1]`.
//! - Luminance: Rec.709 `Y = 0.2126*R + 0.7152*G + 0.0722*B`.
//! - Unsharp mask: `strength = (amount / 100.0) * SHARPEN_MAX_STRENGTH` (`1.5`),
//!   `delta = (Y - blur(Y)) * strength`, `c'[ch] = max(c[ch] + delta, 0.0)` (preserving HDR `> 1.0`).

use super::color::luma;
use super::{MAX_THREADS, PARALLEL_THRESHOLD, WorkingImage};
use std::sync::Mutex;

pub const SHARPEN_REF_SIDE: f32 = 2000.0;
pub const SHARPEN_MIN_SIGMA: f32 = 0.5;
pub const SHARPEN_MAX_SIGMA: f32 = 16.0;
pub const SHARPEN_MAX_STRENGTH: f32 = 1.5;

const SHARPEN_STRIP_ROWS: usize = 64;

/// Effective Gaussian sigma in pixels for an image of size `width × height`.
#[inline]
pub fn effective_sigma(radius: f32, width: u32, height: u32) -> f32 {
    let long_side = width.max(height) as f32;
    (radius * (long_side / SHARPEN_REF_SIDE)).clamp(SHARPEN_MIN_SIGMA, SHARPEN_MAX_SIGMA)
}

/// Builds half-symmetric normalized 1D Gaussian kernel weights `w[0..=half]`.
pub fn gaussian_half_kernel(sigma: f32) -> Vec<f32> {
    let half = (sigma * 3.0).ceil() as usize;
    let inv_two_sigma_sq = 1.0 / (2.0 * sigma * sigma);
    let mut weights = Vec::with_capacity(half + 1);
    let mut sum = 0.0f32;
    for k in 0..=half {
        let w = (-((k * k) as f32) * inv_two_sigma_sq).exp();
        weights.push(w);
        sum += if k == 0 { w } else { 2.0 * w };
    }
    let inv_sum = 1.0 / sum;
    for w in &mut weights {
        *w *= inv_sum;
    }
    weights
}

/// Applies luminance-only separable Gaussian unsharp masking to `img`.
pub fn sharpen(img: WorkingImage, amount: f32, radius: f32) -> WorkingImage {
    let (w, h) = (img.width, img.height);
    sharpen_ref_dims(img, amount, radius, w, h)
}

/// Applies luminance-only separable Gaussian unsharp masking using `(ref_width, ref_height)` for
/// sigma scaling so padded ROI masks produce identical sharpness to full-image sharpening (`A67`).
pub fn sharpen_ref_dims(
    mut img: WorkingImage,
    amount: f32,
    radius: f32,
    ref_width: u32,
    ref_height: u32,
) -> WorkingImage {
    if amount <= 0.0 || img.width == 0 || img.height == 0 {
        return img;
    }
    let (w, h) = (img.width as usize, img.height as usize);
    let n = w * h;
    let sigma = effective_sigma(radius, ref_width, ref_height);
    let kernel = gaussian_half_kernel(sigma);
    let strength = (amount / 100.0) * SHARPEN_MAX_STRENGTH;

    // 1. Extract Rec.709 linear luminance plane.
    let y_plane: Vec<f32> = img.data.iter().map(|&px| luma(px)).collect();

    // 2. Horizontal separable pass (edge-clamped).
    let mut horiz = vec![0.0f32; n];
    let blur_horiz_row = |row_idx: usize, dst: &mut [f32]| {
        let src = &y_plane[row_idx * w..(row_idx + 1) * w];
        let max_x = (w - 1) as isize;
        for (x, out) in dst.iter_mut().enumerate() {
            let mut acc = src[x] * kernel[0];
            let xi = x as isize;
            for (k, &wk) in kernel.iter().enumerate().skip(1) {
                let ki = k as isize;
                let left = (xi - ki).max(0) as usize;
                let right = (xi + ki).min(max_x) as usize;
                acc += (src[left] + src[right]) * wk;
            }
            *out = acc;
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_f32_rows(&mut horiz, w, blur_horiz_row);
    } else {
        for (row_idx, dst) in horiz.chunks_exact_mut(w).enumerate() {
            blur_horiz_row(row_idx, dst);
        }
    }

    // 3. Vertical separable pass + fuse unsharp mask directly into `img.data`.
    let apply_vert_row = |row_idx: usize, dst_pixels: &mut [[f32; 3]]| {
        let max_y = (h - 1) as isize;
        let yi = row_idx as isize;
        let orig_y_row = &y_plane[row_idx * w..(row_idx + 1) * w];
        for (x, px) in dst_pixels.iter_mut().enumerate() {
            let mut blurred = horiz[row_idx * w + x] * kernel[0];
            for (k, &wk) in kernel.iter().enumerate().skip(1) {
                let ki = k as isize;
                let up = (yi - ki).max(0) as usize;
                let down = (yi + ki).min(max_y) as usize;
                blurred += (horiz[up * w + x] + horiz[down * w + x]) * wk;
            }
            let delta = (orig_y_row[x] - blurred) * strength;
            px[0] = (px[0] + delta).max(0.0);
            px[1] = (px[1] + delta).max(0.0);
            px[2] = (px[2] + delta).max(0.0);
        }
    };

    if n >= PARALLEL_THRESHOLD {
        parallel_rgb_rows(&mut img.data, w, apply_vert_row);
    } else {
        for (row_idx, dst) in img.data.chunks_exact_mut(w).enumerate() {
            apply_vert_row(row_idx, dst);
        }
    }

    img
}

fn parallel_f32_rows<F>(out: &mut [f32], row_w: usize, f: F)
where
    F: Fn(usize, &mut [f32]) + Sync,
{
    let strips = Mutex::new(out.chunks_mut(SHARPEN_STRIP_ROWS * row_w).enumerate());
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some((strip_idx, buf)) = next else {
            return;
        };
        let base_y = strip_idx * SHARPEN_STRIP_ROWS;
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

fn parallel_rgb_rows<F>(out: &mut [[f32; 3]], row_w: usize, f: F)
where
    F: Fn(usize, &mut [[f32; 3]]) + Sync,
{
    let strips = Mutex::new(out.chunks_mut(SHARPEN_STRIP_ROWS * row_w).enumerate());
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some((strip_idx, buf)) = next else {
            return;
        };
        let base_y = strip_idx * SHARPEN_STRIP_ROWS;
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
    fn flat_image_is_unchanged_and_edge_contrast_increases() {
        let flat = WorkingImage {
            width: 8,
            height: 8,
            data: vec![[0.25, 0.5, 0.75]; 64],
            icc: None,
            was_gray: false,
        };
        let out = sharpen(flat.clone(), 80.0, 1.5);
        for (a, b) in out.data.iter().zip(&flat.data) {
            for c in 0..3 {
                assert!((a[c] - b[c]).abs() < 1e-6);
            }
        }

        // Vertical step edge: left dark (0.2), right bright (0.6).
        let mut edge = WorkingImage {
            width: 8,
            height: 8,
            data: vec![[0.2; 3]; 64],
            icc: None,
            was_gray: false,
        };
        for y in 0..8 {
            for x in 4..8 {
                edge.data[y * 8 + x] = [0.6; 3];
            }
        }
        let sharp = sharpen(edge, 70.0, 1.0);
        // Right side of edge should brighten, left side should darken.
        assert!(
            sharp.data[4 * 8 + 4][0] > 0.64,
            "got {}",
            sharp.data[4 * 8 + 4][0]
        );
        assert!(
            sharp.data[4 * 8 + 3][0] < 0.16,
            "got {}",
            sharp.data[4 * 8 + 3][0]
        );
    }

    #[test]
    fn effective_sigma_scales_with_long_side_and_clamps() {
        assert!((effective_sigma(1.0, 8, 8) - SHARPEN_MIN_SIGMA).abs() < 1e-6);
        assert!((effective_sigma(1.5, 2000, 1000) - 1.5).abs() < 1e-6);
        assert!((effective_sigma(1.5, 4000, 2000) - 3.0).abs() < 1e-6);
        assert!((effective_sigma(3.0, 16_000, 12_000) - SHARPEN_MAX_SIGMA).abs() < 1e-6);
    }

    #[test]
    fn zero_amount_is_exact_noop() {
        let img = WorkingImage {
            width: 4,
            height: 4,
            data: (0..16).map(|i| [i as f32 * 0.05; 3]).collect(),
            icc: None,
            was_gray: false,
        };
        assert_eq!(sharpen(img.clone(), 0.0, 2.0).data, img.data);
    }
}
