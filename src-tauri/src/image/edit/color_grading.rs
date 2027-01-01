//! 3-way Color Grading (`op: "colorGrading"`, `A85`, Design 011 §4.4).
//!
//! Applies separate hue/saturation/luminance adjustments across **Shadows**, **Midtones**, and
//! **Highlights** with smooth $C^1$ Rec.709 luminance weights, `balance` pivot shift, `blending`
//! zone overlap, and smooth black-/white-point rolloff in Oklab space.
//!
//! Replicated bit-for-bit (`<= 1/255`) in WebGL2 (`gl-pipeline.ts`) and Canvas2D (`edit-math.ts`).

use super::color::{luma, smoothstep};
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};
use super::ops::ColorGradeZone;

pub const DEFAULT_COLOR_GRADING_BLENDING: f32 = 50.0;
pub const COLOR_GRADING_CHROMA_SCALE: f32 = 0.10;
pub const COLOR_GRADING_LUMA_SCALE: f32 = 0.15;
pub const COLOR_GRADING_ROLLOFF_LO: f32 = 0.08;
pub const COLOR_GRADING_ROLLOFF_HI: f32 = 0.92;

/// Precomputed per-op parameters for fused point-wise 3-way color grading.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreparedColorGrading {
    pub a_s: f32,
    pub b_s: f32,
    pub dl_s: f32,
    pub a_m: f32,
    pub b_m: f32,
    pub dl_m: f32,
    pub a_h: f32,
    pub b_h: f32,
    pub dl_h: f32,
    pub s_lo: f32,
    pub mid: f32,
    pub h_hi: f32,
}

impl PreparedColorGrading {
    /// Returns `None` when all three zones are an exact identity no-op (`sat == 0 && lum == 0`).
    pub fn from_params(
        shadows: ColorGradeZone,
        midtones: ColorGradeZone,
        highlights: ColorGradeZone,
        balance: f32,
        blending: f32,
    ) -> Option<Self> {
        if shadows.is_neutral() && midtones.is_neutral() && highlights.is_neutral() {
            return None;
        }
        let zone_vec = |z: ColorGradeZone| -> (f32, f32, f32) {
            let rad = z.hue.to_radians();
            let (sin_h, cos_h) = rad.sin_cos();
            let amp = (z.sat.clamp(0.0, 100.0) / 100.0) * COLOR_GRADING_CHROMA_SCALE;
            let dl = (z.lum.clamp(-100.0, 100.0) / 100.0) * COLOR_GRADING_LUMA_SCALE;
            (cos_h * amp, sin_h * amp, dl)
        };
        let (a_s, b_s, dl_s) = zone_vec(shadows);
        let (a_m, b_m, dl_m) = zone_vec(midtones);
        let (a_h, b_h, dl_h) = zone_vec(highlights);

        let bal = balance.clamp(-100.0, 100.0) / 100.0;
        let bld = blending.clamp(0.0, 100.0) / 100.0;
        let mid = 0.5 - 0.25 * bal;
        let bw = 0.15 + 0.35 * bld;
        let s_lo = (mid - bw).max(0.0);
        let h_hi = (mid + bw).min(1.0);

        Some(Self {
            a_s,
            b_s,
            dl_s,
            a_m,
            b_m,
            dl_m,
            a_h,
            b_h,
            dl_h,
            s_lo,
            mid,
            h_hi,
        })
    }
}

/// Applies precomputed 3-way color grading to one linear RGB pixel (`A54`, `A85`).
#[inline]
pub fn apply_color_grading(c: [f32; 3], p: &PreparedColorGrading) -> [f32; 3] {
    let y = luma(c).clamp(0.0, 1.0);
    let w_s = 1.0 - smoothstep(p.s_lo, p.mid, y);
    let w_h = smoothstep(p.mid, p.h_hi, y);
    let w_m = (1.0 - w_s - w_h).max(0.0);

    let [ok_l, ok_a, ok_b] = linear_rgb_to_oklab(c);
    let rolloff = smoothstep(0.0, COLOR_GRADING_ROLLOFF_LO, ok_l)
        * (1.0 - smoothstep(COLOR_GRADING_ROLLOFF_HI, 1.0, ok_l));
    if rolloff <= 0.0 {
        return c;
    }

    let da = (w_s * p.a_s + w_m * p.a_m + w_h * p.a_h) * rolloff;
    let db = (w_s * p.b_s + w_m * p.b_m + w_h * p.b_h) * rolloff;
    let dl = (w_s * p.dl_s + w_m * p.dl_m + w_h * p.dl_h) * rolloff;

    let l_out = (ok_l + dl).max(0.0);
    oklab_to_linear_rgb([l_out, ok_a + da, ok_b + db])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_is_none_and_zero_deviation() {
        let z = ColorGradeZone::default();
        assert!(PreparedColorGrading::from_params(z, z, z, 0.0, 50.0).is_none());
        assert!(PreparedColorGrading::from_params(z, z, z, -80.0, 90.0).is_none());
    }

    #[test]
    fn teal_shadows_and_warm_highlights_shift_respective_tones() {
        let shadows = ColorGradeZone {
            hue: 210.0, // cool cyan/blue in Oklab angle
            sat: 60.0,
            lum: -10.0,
        };
        let midtones = ColorGradeZone::default();
        let highlights = ColorGradeZone {
            hue: 45.0, // warm orange/gold in Oklab angle
            sat: 50.0,
            lum: 10.0,
        };
        let prep = PreparedColorGrading::from_params(shadows, midtones, highlights, 0.0, 50.0)
            .expect("active grading");

        let dark_in = [0.06, 0.06, 0.06];
        let dark_out = apply_color_grading(dark_in, &prep);
        let dark_lab_in = linear_rgb_to_oklab(dark_in);
        let dark_lab_out = linear_rgb_to_oklab(dark_out);
        assert!(
            dark_lab_out[2] < dark_lab_in[2] - 0.01,
            "shadows should cool toward -b: in={dark_lab_in:?} out={dark_lab_out:?}"
        );
        assert!(
            dark_lab_out[0] < dark_lab_in[0],
            "negative shadow lum should darken"
        );

        let bright_in = [0.65, 0.65, 0.65];
        let bright_out = apply_color_grading(bright_in, &prep);
        let bright_lab_in = linear_rgb_to_oklab(bright_in);
        let bright_lab_out = linear_rgb_to_oklab(bright_out);
        assert!(
            bright_lab_out[2] > bright_lab_in[2] + 0.01,
            "highlights should warm toward +b: in={bright_lab_in:?} out={bright_lab_out:?}"
        );
        assert!(
            bright_lab_out[0] > bright_lab_in[0],
            "positive highlight lum should brighten"
        );
    }

    #[test]
    fn extremes_stay_finite_and_protect_pure_black_and_white() {
        let ext = ColorGradeZone {
            hue: 359.0,
            sat: 100.0,
            lum: 100.0,
        };
        let prep = PreparedColorGrading::from_params(ext, ext, ext, 100.0, 100.0).unwrap();

        assert_eq!(apply_color_grading([0.0, 0.0, 0.0], &prep), [0.0, 0.0, 0.0]);
        assert_eq!(apply_color_grading([1.0, 1.0, 1.0], &prep), [1.0, 1.0, 1.0]);

        for ch in [0.0f32, 0.01, 0.18, 0.5, 0.9, 1.5] {
            let out = apply_color_grading([ch, ch * 0.8, ch * 0.5], &prep);
            for v in out {
                assert!(v.is_finite() && v >= 0.0, "non-finite or negative: {out:?}");
            }
        }
    }
}
