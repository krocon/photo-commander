//! Illumination-matched patch healing and cloning (`op: "spotHeal"`, `A54`, `A72`, Design 010 §4.1).
//!
//! For each enabled spot in array order, `heal` fits a closed-form 2D linear illumination plane
//! `(c0, cx, cy)` per Oklab channel `(L, a, b)` from 16 equidistant ring samples on `r = 1.05 * R`
//! around the target and source disks. Because the 16 samples lie uniformly on a circle, the
//! normal equations are orthogonal (zero matrix inversion needed), preserving real skin pore
//! texture across curved illumination gradients while guaranteeing `<= 1/255` pixel parity with
//! WebGL2 and Canvas2D.

use super::WorkingImage;
use super::color::smoothstep;
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};
use super::ops::{SpotHealEntry, SpotHealMode};

pub const SPOT_RING_SAMPLES: usize = 16;
pub const SPOT_RING_RADIUS_SCALE: f32 = 1.05;

/// Bilinear clamped sampling of linear-light RGB at normalized image coordinates `(u, v) in [0, 1]²`.
///
/// Mirrors WebGL2 `CLAMP_TO_EDGE` linear sampling (`sampleLinear` in `gl-pipeline.ts`) and
/// `sampleLinearBilinear` in `edit-math.ts`.
#[inline]
pub(crate) fn sample_bilinear_uv(
    data: &[[f32; 3]],
    w: usize,
    h: usize,
    u: f32,
    v: f32,
) -> [f32; 3] {
    let uc = u.clamp(0.0, 1.0);
    let vc = v.clamp(0.0, 1.0);
    let fx = uc * w as f32 - 0.5;
    let fy = vc * h as f32 - 0.5;
    let x0 = fx.floor() as isize;
    let y0 = fy.floor() as isize;
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;

    let max_x = (w - 1) as isize;
    let max_y = (h - 1) as isize;
    let ix0 = x0.clamp(0, max_x) as usize;
    let ix1 = (x0 + 1).clamp(0, max_x) as usize;
    let iy0 = y0.clamp(0, max_y) as usize;
    let iy1 = (y0 + 1).clamp(0, max_y) as usize;

    let p00 = data[iy0 * w + ix0];
    let p10 = data[iy0 * w + ix1];
    let p01 = data[iy1 * w + ix0];
    let p11 = data[iy1 * w + ix1];

    let w00 = (1.0 - tx) * (1.0 - ty);
    let w10 = tx * (1.0 - ty);
    let w01 = (1.0 - tx) * ty;
    let w11 = tx * ty;

    [
        (p00[0] * w00 + p10[0] * w10 + p01[0] * w01 + p11[0] * w11).max(0.0),
        (p00[1] * w00 + p10[1] * w10 + p01[1] * w01 + p11[1] * w11).max(0.0),
        (p00[2] * w00 + p10[2] * w10 + p01[2] * w01 + p11[2] * w11).max(0.0),
    ]
}

/// Applies all active [`SpotHealEntry`] spots sequentially on `img`, touching only each spot's
/// pixel bounding box (`< 2 ms` even on 61 MP photos, `A72`).
pub fn apply_spot_heal(mut img: WorkingImage, spots: &[SpotHealEntry]) -> WorkingImage {
    let w = img.width as usize;
    let h = img.height as usize;
    if w == 0 || h == 0 || img.data.is_empty() || spots.is_empty() {
        return img;
    }

    let long_side = w.max(h) as f32;
    let inv_long = 1.0 / long_side;
    let sx = w as f32 * inv_long;
    let sy = h as f32 * inv_long;
    let inv_sx = 1.0 / sx;
    let inv_sy = 1.0 / sy;

    // Precompute unit circle directions for the 16 orthogonal ring samples.
    let mut ring_cos = [0.0f32; SPOT_RING_SAMPLES];
    let mut ring_sin = [0.0f32; SPOT_RING_SAMPLES];
    for k in 0..SPOT_RING_SAMPLES {
        let theta = (k as f32) * std::f32::consts::TAU / (SPOT_RING_SAMPLES as f32);
        let (s, c) = theta.sin_cos();
        ring_cos[k] = c;
        ring_sin[k] = s;
    }

    for spot in spots {
        if !spot.enabled || spot.opacity <= 0.0 || spot.radius <= 0.0 {
            continue;
        }

        let tx = spot.target[0] * sx;
        let ty = spot.target[1] * sy;
        let src_x = spot.source[0] * sx;
        let src_y = spot.source[1] * sy;
        let r = spot.radius;

        let x0 = ((tx - r) * long_side).floor().max(0.0) as usize;
        let y0 = ((ty - r) * long_side).floor().max(0.0) as usize;
        let x1 = (((tx + r) * long_side).ceil() as isize + 1).clamp(0, w as isize) as usize;
        let y1 = (((ty + r) * long_side).ceil() as isize + 1).clamp(0, h as isize) as usize;
        if x0 >= x1 || y0 >= y1 {
            continue;
        }

        // Fit 2D illumination plane in Oklab for `heal` mode.
        let mut c0 = [0.0f32; 3];
        let mut cx = [0.0f32; 3];
        let mut cy = [0.0f32; 3];
        if spot.mode == SpotHealMode::Heal {
            let ring_r = SPOT_RING_RADIUS_SCALE * r;
            for k in 0..SPOT_RING_SAMPLES {
                let ox = ring_r * ring_cos[k];
                let oy = ring_r * ring_sin[k];
                let t_rgb =
                    sample_bilinear_uv(&img.data, w, h, (tx + ox) * inv_sx, (ty + oy) * inv_sy);
                let s_rgb = sample_bilinear_uv(
                    &img.data,
                    w,
                    h,
                    (src_x + ox) * inv_sx,
                    (src_y + oy) * inv_sy,
                );
                let t_lab = linear_rgb_to_oklab(t_rgb);
                let s_lab = linear_rgb_to_oklab(s_rgb);
                let cos_k = ring_cos[k];
                let sin_k = ring_sin[k];
                for ch in 0..3 {
                    let d = t_lab[ch] - s_lab[ch];
                    c0[ch] += d;
                    cx[ch] += d * cos_k;
                    cy[ch] += d * sin_k;
                }
            }
            let inv_n = 1.0 / (SPOT_RING_SAMPLES as f32);
            let grad_scale = 2.0 / ((SPOT_RING_SAMPLES as f32) * ring_r);
            for ch in 0..3 {
                c0[ch] *= inv_n;
                cx[ch] *= grad_scale;
                cy[ch] *= grad_scale;
            }
        }

        // Write modified pixels into a compact ROI buffer so overlapping source/target disks read
        // unmodified pixels for the current spot (exact parity with WebGL2 fragment shader).
        let bw = x1 - x0;
        let bh = y1 - y0;
        let mut roi = vec![[0.0f32; 3]; bw * bh];
        let op_scale = (spot.opacity / 100.0).clamp(0.0, 1.0);
        let f = spot.feather.clamp(0.0, 1.0);
        let r_inner = r * (1.0 - f);

        for dy in 0..bh {
            let y = y0 + dy;
            let py = (y as f32 + 0.5) * inv_long;
            let dpy = py - ty;
            let src_row = y * w;
            let roi_row = dy * bw;
            for dx in 0..bw {
                let x = x0 + dx;
                let orig = img.data[src_row + x];
                let px = (x as f32 + 0.5) * inv_long;
                let dpx = px - tx;
                let dist = dpx.hypot(dpy);
                if dist >= r {
                    roi[roi_row + dx] = orig;
                    continue;
                }

                let src_rgb = sample_bilinear_uv(
                    &img.data,
                    w,
                    h,
                    (src_x + dpx) * inv_sx,
                    (src_y + dpy) * inv_sy,
                );
                let patch_rgb = match spot.mode {
                    SpotHealMode::Clone => src_rgb,
                    SpotHealMode::Heal => {
                        let slab = linear_rgb_to_oklab(src_rgb);
                        let l_out = (slab[0] + c0[0] + cx[0] * dpx + cy[0] * dpy).max(0.0);
                        let a_out = slab[1] + c0[1] + cx[1] * dpx + cy[1] * dpy;
                        let b_out = slab[2] + c0[2] + cx[2] * dpx + cy[2] * dpy;
                        oklab_to_linear_rgb([l_out, a_out, b_out])
                    }
                };

                let falloff = if f <= 1e-6 {
                    1.0
                } else {
                    1.0 - smoothstep(r_inner, r, dist)
                };
                let w_eff = (falloff * op_scale).clamp(0.0, 1.0);
                let inv_w = 1.0 - w_eff;
                roi[roi_row + dx] = [
                    (orig[0] * inv_w + patch_rgb[0] * w_eff).max(0.0),
                    (orig[1] * inv_w + patch_rgb[1] * w_eff).max(0.0),
                    (orig[2] * inv_w + patch_rgb[2] * w_eff).max(0.0),
                ];
            }
        }

        for dy in 0..bh {
            let dst_start = (y0 + dy) * w + x0;
            let roi_start = dy * bw;
            img.data[dst_start..dst_start + bw].copy_from_slice(&roi[roi_start..roi_start + bw]);
        }
    }

    img
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::{linear_to_srgb_u8, srgb_to_linear};

    #[test]
    fn heal_matches_linear_illumination_gradient_and_removes_blemish() {
        let (w, h) = (64u32, 64u32);
        let mut data = vec![[0.0f32; 3]; (w * h) as usize];
        // Smooth illumination gradient across skin tone.
        for y in 0..h as usize {
            for x in 0..w as usize {
                let g = 0.25 + 0.35 * (x as f32 / w as f32) + 0.15 * (y as f32 / h as f32);
                data[y * w as usize + x] = [g, g * 0.72, g * 0.54];
            }
        }
        // Paint a red blemish at center (32, 32).
        for y in 29..=35usize {
            for x in 29..=35usize {
                if ((x as isize - 32).pow(2) + (y as isize - 32).pow(2)) <= 9 {
                    data[y * w as usize + x] = [0.65, 0.12, 0.10];
                }
            }
        }
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let spot = SpotHealEntry {
            id: "sp_1".into(),
            enabled: true,
            mode: SpotHealMode::Heal,
            target: [0.5, 0.5],
            source: [0.25, 0.5], // Darker side of the gradient -> plane match compensates!
            radius: 0.08,
            feather: 0.35,
            opacity: 100.0,
        };
        let healed = apply_spot_heal(img, &[spot]);
        let center = healed.data[32 * 64 + 32];
        // Expected clean skin at (32, 32): g ≈ 0.25 + 0.175 + 0.075 = 0.50 -> [0.50, 0.36, 0.27].
        assert!((center[0] - 0.50).abs() < 0.05, "got {center:?}");
        assert!((center[1] - 0.36).abs() < 0.05, "got {center:?}");
        assert!((center[2] - 0.27).abs() < 0.05, "got {center:?}");
        // Outside spot radius: completely untouched.
        assert_eq!(
            linear_to_srgb_u8(healed.data[0][0]),
            linear_to_srgb_u8(0.25)
        );
    }

    #[test]
    fn clone_copies_source_color_directly_and_disabled_is_noop() {
        let mut data = vec![[srgb_to_linear(0.2); 3]; 16 * 16];
        for y in 0..8 {
            for x in 0..8 {
                data[y * 16 + x] = [
                    srgb_to_linear(0.8),
                    srgb_to_linear(0.4),
                    srgb_to_linear(0.2),
                ];
            }
        }
        let img = WorkingImage {
            width: 16,
            height: 16,
            data,
            icc: None,
            was_gray: false,
        };
        let disabled = SpotHealEntry {
            id: "s0".into(),
            enabled: false,
            mode: SpotHealMode::Clone,
            target: [0.75, 0.75],
            source: [0.25, 0.25],
            radius: 0.12,
            feather: 0.0,
            opacity: 100.0,
        };
        assert_eq!(apply_spot_heal(img.clone(), &[disabled]).data, img.data);

        let active = SpotHealEntry {
            enabled: true,
            ..SpotHealEntry {
                id: "s1".into(),
                enabled: true,
                mode: SpotHealMode::Clone,
                target: [0.75, 0.75],
                source: [0.25, 0.25],
                radius: 0.12,
                feather: 0.0,
                opacity: 100.0,
            }
        };
        let out = apply_spot_heal(img, &[active]);
        let dst = out.data[12 * 16 + 12];
        assert!((dst[0] - srgb_to_linear(0.8)).abs() < 1e-4);
        assert!((dst[1] - srgb_to_linear(0.4)).abs() < 1e-4);
    }
}
