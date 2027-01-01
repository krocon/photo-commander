//! Selective wrinkle valley lifting / Auto-Micro-Dodge (`op: "wrinkleReduce"`, `A74`, Design 010 §4.3).
//!
//! Shares the separable 2-band cross-bilateral filter in Oklab with [`super::smooth`] (`A73`):
//! - Isolates only dark wrinkle valleys `v = max(0, L_coarse - L_fine)` while leaving flat skin
//!   (`v == 0`) completely untouched.
//! - Protects deep anatomical contours (eyes, nostrils, lip borders, glasses) via `depthProtect`.
//! - Hard-caps valley lift at `0.75 * v` so creases can never invert into bright ridges.
//! - Preserves fine skin pores via `texturePreserve` (`100` keeps 100% of fine pore detail `H_L`).
//! - Gently evens chromatic cast inside wrinkle shadows (`colorEven`).
//!
//! Mirrored verbatim in `src/app/features/editor/edit-math.ts` and `gl-pipeline.ts` (`A54`).

use super::WorkingImage;
use super::color::smoothstep;
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};
use super::smooth::{bilateral_range_sigma, bilateral_sigmas, cross_bilateral_pair_oklab};

/// Default wrinkle-reduction parameters (Design 010 §3.4).
pub const DEFAULT_WRINKLE_RADIUS: f32 = 1.8;
pub const DEFAULT_WRINKLE_DEPTH_PROTECT: f32 = 65.0;
pub const DEFAULT_WRINKLE_TEXTURE_PRESERVE: f32 = 75.0;
pub const DEFAULT_WRINKLE_COLOR_EVEN: f32 = 25.0;

/// Fixed bilateral edge-protection strength used by `wrinkleReduce` (`A74`).
pub const WRINKLE_EDGE_PROTECT: f32 = 65.0;
/// Hard ceiling on valley lift (`0.75 * v`, prevents valley inversion).
pub const WRINKLE_LIFT_MAX: f32 = 0.75;
/// Valley depth threshold range for structural protection (`depthProtect = 0..100`).
pub const WRINKLE_DEPTH_LO: f32 = 0.28;
pub const WRINKLE_DEPTH_HI: f32 = 0.08;
/// Normalization scale for valley weight used by `colorEven` and micro-roughness blending.
pub const WRINKLE_VALLEY_SCALE: f32 = 0.08;

/// Validated parameters for [`wrinkle_reduce`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WrinkleReduceParams {
    pub strength: f32,
    pub radius: f32,
    pub depth_protect: f32,
    pub texture_preserve: f32,
    pub color_even: f32,
}

impl WrinkleReduceParams {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.strength > 0.0
    }
}

/// Applies selective wrinkle valley lifting (`A74`, Design 010 §4.3).
pub fn wrinkle_reduce(img: WorkingImage, params: WrinkleReduceParams) -> WorkingImage {
    let (w, h) = (img.width, img.height);
    wrinkle_reduce_ref_dims(img, params, w, h)
}

/// Applies `wrinkleReduce` using `(ref_width, ref_height)` for sigma scaling so padded ROI masks
/// produce pixel-identical output to full-image execution (`A67`, `A74`).
pub fn wrinkle_reduce_ref_dims(
    mut img: WorkingImage,
    params: WrinkleReduceParams,
    ref_width: u32,
    ref_height: u32,
) -> WorkingImage {
    if !params.is_active() || img.width == 0 || img.height == 0 || img.data.is_empty() {
        return img;
    }

    let w = img.width as usize;
    let h = img.height as usize;
    let (sigma_c, sigma_f) = bilateral_sigmas(params.radius, ref_width, ref_height);
    let sigma_r = bilateral_range_sigma(WRINKLE_EDGE_PROTECT);

    let guide_lab: Vec<[f32; 3]> = img.data.iter().map(|&c| linear_rgb_to_oklab(c)).collect();
    let (coarse, fine_l) = cross_bilateral_pair_oklab(&guide_lab, w, h, sigma_c, sigma_f, sigma_r);

    let strength_t = (params.strength / 100.0).clamp(0.0, 1.0);
    let depth_t = (params.depth_protect / 100.0).clamp(0.0, 1.0);
    let tex_t = (params.texture_preserve / 100.0).clamp(0.0, 1.0);
    let color_t = (params.color_even / 100.0).clamp(0.0, 1.0);
    let t_hi = WRINKLE_DEPTH_LO + (WRINKLE_DEPTH_HI - WRINKLE_DEPTH_LO) * depth_t;
    let t_lo = 0.5 * t_hi;

    for (i, dst) in img.data.iter_mut().enumerate() {
        let [l_in, a_in, b_in] = guide_lab[i];
        let [l_c, a_c, b_c] = coarse[i];
        let l_f = fine_l[i];

        let v = (l_c - l_f).max(0.0);
        if v <= 0.0 {
            continue;
        }
        let w_struct = 1.0 - smoothstep(t_lo, t_hi, v);
        let l_lift = v * w_struct * strength_t * WRINKLE_LIFT_MAX;

        let w_valley = (v / WRINKLE_VALLEY_SCALE).clamp(0.0, 1.0) * w_struct;
        let h_l = l_in - l_f;
        let tex_damp = (1.0 - tex_t) * w_valley * strength_t;
        let l_out = (l_in + l_lift - tex_damp * h_l).max(0.0);

        let w_c = w_valley * color_t;
        let a_out = a_in + (a_c - a_in) * w_c;
        let b_out = b_in + (b_c - b_in) * w_c;
        *dst = oklab_to_linear_rgb([l_out, a_out, b_out]);
    }

    img
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neutral_wrinkle_reduce_is_exact_identity() {
        let src = WorkingImage::from_rgb8(
            6,
            6,
            &(0..36)
                .map(|i| [(i * 7) as u8, (i * 5 + 20) as u8, (i * 3 + 40) as u8])
                .collect::<Vec<_>>(),
        );
        let out = wrinkle_reduce(
            src.clone(),
            WrinkleReduceParams {
                strength: 0.0,
                radius: DEFAULT_WRINKLE_RADIUS,
                depth_protect: DEFAULT_WRINKLE_DEPTH_PROTECT,
                texture_preserve: DEFAULT_WRINKLE_TEXTURE_PRESERVE,
                color_even: DEFAULT_WRINKLE_COLOR_EVEN,
            },
        );
        assert_eq!(out.data, src.data);
    }

    #[test]
    fn lifts_shallow_crease_valley_while_keeping_flat_skin_and_deep_edges_intact() {
        let (w, h) = (32u32, 32u32);
        let skin = [0.46f32, 0.31, 0.22];
        let mut data = vec![skin; (w * h) as usize];

        // Gentle 1px-wide horizontal forehead wrinkle valley at y = 12 (ΔL ≈ 0.05)
        for x in 4..28 {
            data[12 * w as usize + x] = [0.35, 0.23, 0.16];
        }
        // Deep anatomical dark eyelash line at y = 24..=25 (ΔL > 0.35)
        for y in 24..=25 {
            for x in 4..28 {
                data[y * w as usize + x] = [0.02, 0.015, 0.01];
            }
        }

        let img = WorkingImage {
            width: w,
            height: h,
            data: data.clone(),
            icc: None,
            was_gray: false,
        };
        let out = wrinkle_reduce(
            img,
            WrinkleReduceParams {
                strength: 75.0,
                radius: 2.0,
                depth_protect: 70.0,
                texture_preserve: 100.0,
                color_even: 30.0,
            },
        );

        // Flat skin far from wrinkle is unchanged
        let flat = out.data[2 * 32 + 16];
        assert!(
            (flat[0] - skin[0]).abs() < 1e-5,
            "flat skin should remain untouched, got {flat:?}"
        );

        // Wrinkle valley is lifted toward surrounding skin, never brighter than skin
        let lifted = out.data[12 * 32 + 16];
        assert!(
            lifted[0] > data[12 * 32 + 16][0] + 0.005 && lifted[0] <= skin[0],
            "wrinkle valley should lift gently without inverting: orig {:?}, out {:?}",
            data[12 * 32 + 16],
            lifted
        );

        // Deep anatomical border stays dark
        let deep = out.data[24 * 32 + 16];
        assert!(
            deep[0] < 0.04,
            "deep anatomical edge must be protected by depthProtect, got {deep:?}"
        );
    }
}
