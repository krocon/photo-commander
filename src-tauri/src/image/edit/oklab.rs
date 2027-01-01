//! Björn Ottosson's Oklab colour space and ambient-aware [`apply_neutralize`] point op (`A54`,
//! `A66`, Design 009 §4.1 & §4.4).
//!
//! Every constant and formula is mirrored verbatim in `src/app/features/editor/edit-math.ts` and
//! `src/app/features/editor/gl-pipeline.ts` so Rust, WebGL2 and Canvas2D agree to `<= 1/255`.

use super::color::smoothstep;

/// Neutralize scaling constants (Design 009 §4.4).
pub const NEUTRALIZE_YELLOW_SCALE: f32 = 0.85;
pub const NEUTRALIZE_RED_SCALE: f32 = 0.70;
pub const NEUTRALIZE_LIFT_SCALE: f32 = 0.12;
pub const NEUTRALIZE_LO_0: f32 = 0.05;
pub const NEUTRALIZE_LO_1: f32 = 0.25;
pub const NEUTRALIZE_HI_0: f32 = 0.76;
pub const NEUTRALIZE_HI_1: f32 = 0.96;

/// Default `warmthPreserve` when omitted in sidecar JSON.
pub const DEFAULT_NEUTRALIZE_WARMTH_PRESERVE: f32 = 40.0;

/// Precomputed parameters for [`apply_neutralize`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreparedNeutralize {
    /// `yellow_reduce / 100.0 * NEUTRALIZE_YELLOW_SCALE`
    pub yellow_factor: f32,
    /// `red_reduce / 100.0 * NEUTRALIZE_RED_SCALE`
    pub red_factor: f32,
    /// `floor_b * (warmth_preserve / 100.0)`
    pub b_target: f32,
    /// `lift / 100.0 * NEUTRALIZE_LIFT_SCALE`
    pub lift_factor: f32,
}

impl PreparedNeutralize {
    /// Prepares normalized factors, returning `None` when the op is an exact identity no-op.
    pub fn from_params(
        yellow_reduce: f32,
        red_reduce: f32,
        floor_b: f32,
        warmth_preserve: f32,
        lift: f32,
    ) -> Option<Self> {
        if yellow_reduce == 0.0 && red_reduce == 0.0 && lift == 0.0 {
            return None;
        }
        Some(Self {
            yellow_factor: (yellow_reduce / 100.0) * NEUTRALIZE_YELLOW_SCALE,
            red_factor: (red_reduce / 100.0) * NEUTRALIZE_RED_SCALE,
            b_target: floor_b * (warmth_preserve / 100.0),
            lift_factor: (lift / 100.0) * NEUTRALIZE_LIFT_SCALE,
        })
    }
}

/// Converts linear-light sRGB `[r, g, b]` into Oklab `[L, a, b]` (Design 009 §4.1).
///
/// Negative input channels are clamped to `0.0`; HDR values `> 1.0` stay monotone.
#[inline]
#[allow(clippy::excessive_precision)]
pub fn linear_rgb_to_oklab(c: [f32; 3]) -> [f32; 3] {
    let r = c[0].max(0.0);
    let g = c[1].max(0.0);
    let b = c[2].max(0.0);

    let l = 0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b;
    let m = 0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b;
    let s = 0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b;

    let lp = l.max(0.0).cbrt();
    let mp = m.max(0.0).cbrt();
    let sp = s.max(0.0).cbrt();

    [
        0.210_454_255_3 * lp + 0.793_617_785_0 * mp - 0.004_072_046_8 * sp,
        1.977_998_495_1 * lp - 2.428_592_205_0 * mp + 0.450_593_709_9 * sp,
        0.025_904_037_1 * lp + 0.782_771_766_2 * mp - 0.808_675_766_0 * sp,
    ]
}

/// Converts Oklab `[L, a, b]` back into linear-light sRGB `[r, g, b]` (Design 009 §4.1).
#[inline]
#[allow(clippy::excessive_precision)]
pub fn oklab_to_linear_rgb(lab: [f32; 3]) -> [f32; 3] {
    let [ok_l, ok_a, ok_b] = lab;
    let lp = ok_l + 0.396_337_777_4 * ok_a + 0.215_803_757_3 * ok_b;
    let mp = ok_l - 0.105_561_345_8 * ok_a - 0.063_854_172_8 * ok_b;
    let sp = ok_l - 0.089_484_177_5 * ok_a - 1.291_485_548_0 * ok_b;

    let l = lp * lp * lp;
    let m = mp * mp * mp;
    let s = sp * sp * sp;

    [
        (4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s).max(0.0),
        (-1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s).max(0.0),
        (-0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701_0 * s).max(0.0),
    ]
}

/// Applies the Oklab `neutralize` point-op to a single linear RGB pixel (`A66`, Design 009 §4.4).
#[inline]
pub fn apply_neutralize(c: [f32; 3], p: PreparedNeutralize) -> [f32; 3] {
    let [ok_l, ok_a, ok_b] = linear_rgb_to_oklab(c);

    let b_out = ok_b - (ok_b - p.b_target).max(0.0) * p.yellow_factor;
    let a_out = ok_a - ok_a.max(0.0) * p.red_factor;

    let w_lo = smoothstep(NEUTRALIZE_LO_0, NEUTRALIZE_LO_1, ok_l);
    let w_hi = 1.0 - smoothstep(NEUTRALIZE_HI_0, NEUTRALIZE_HI_1, ok_l);
    let l_out = (ok_l + p.lift_factor * w_lo * w_hi * (1.0 - ok_l.min(1.0))).max(0.0);

    oklab_to_linear_rgb([l_out, a_out, b_out])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::{linear_to_srgb_u8, srgb_to_linear};

    #[test]
    fn oklab_roundtrip_is_accurate_across_gamut_and_hdr() {
        let samples = [
            [0.0, 0.0, 0.0],
            [1.0, 1.0, 1.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
            [0.5, 0.3, 0.1],
            [0.85, 0.72, 0.55],
            [1.6, 1.3, 1.1], // RAW HDR highlight headroom > 1.0
        ];
        for c in samples {
            let lab = linear_rgb_to_oklab(c);
            assert!(
                lab.iter().all(|v| v.is_finite()),
                "non-finite lab for {c:?}"
            );
            let back = oklab_to_linear_rgb(lab);
            for ch in 0..3 {
                assert!(
                    (back[ch] - c[ch]).abs() < 1e-4,
                    "roundtrip mismatch for {c:?}: got {back:?}"
                );
            }
        }
    }

    #[test]
    fn neutralize_reduces_warm_yellow_above_ambient_floor_without_blue_cast() {
        // Warm candlelight tooth pixel (sRGB ~218, 194, 152)
        let tooth = [
            srgb_to_linear(218.0 / 255.0),
            srgb_to_linear(194.0 / 255.0),
            srgb_to_linear(152.0 / 255.0),
        ];
        let lab_in = linear_rgb_to_oklab(tooth);
        assert!(lab_in[2] > 0.04, "warm tooth should have positive b");

        let p = PreparedNeutralize::from_params(35.0, 0.0, 0.041, 40.0, 15.0).unwrap();
        let out = apply_neutralize(tooth, p);
        let lab_out = linear_rgb_to_oklab(out);

        // Yellow reduced, still warm (above b_target > 0, never blue-shifted), gently lifted.
        assert!(lab_out[2] < lab_in[2]);
        assert!(lab_out[2] > p.b_target);
        assert!(lab_out[0] > lab_in[0]);

        // Neutral gray (b ~ 0) gets zero blue shift.
        let gray = [0.4, 0.4, 0.4];
        let gray_out = apply_neutralize(gray, p);
        assert!(
            (gray_out[0] - gray_out[2]).abs() < 1e-5,
            "neutral gray stayed neutral: {gray_out:?}"
        );

        // Very deep shadow (L <= 0.05) and specular highlights (L >= 0.96) stay untouched;
        // dark crevices lift far less than midtones.
        let deep_black = [srgb_to_linear(1.0 / 255.0); 3];
        let dark = [srgb_to_linear(4.0 / 255.0); 3];
        let mid_gray = [srgb_to_linear(128.0 / 255.0); 3];
        let specular = [srgb_to_linear(250.0 / 255.0); 3];
        let p_lift_only = PreparedNeutralize::from_params(0.0, 0.0, 0.0, 40.0, 50.0).unwrap();
        assert_eq!(
            linear_to_srgb_u8(apply_neutralize(deep_black, p_lift_only)[0]),
            1
        );
        assert_eq!(
            linear_to_srgb_u8(apply_neutralize(specular, p_lift_only)[0]),
            250
        );
        let dark_delta = linear_rgb_to_oklab(apply_neutralize(dark, p_lift_only))[0]
            - linear_rgb_to_oklab(dark)[0];
        let mid_delta = linear_rgb_to_oklab(apply_neutralize(mid_gray, p_lift_only))[0]
            - linear_rgb_to_oklab(mid_gray)[0];
        assert!(dark_delta > 0.0 && dark_delta < mid_delta * 0.6);

        let hdr = [1.5, 1.4, 1.2];
        let hdr_out = apply_neutralize(hdr, p);
        assert!(hdr_out.iter().all(|v| v.is_finite() && *v >= 0.0));
    }

    #[test]
    fn neutralize_identity_returns_none() {
        assert_eq!(
            PreparedNeutralize::from_params(0.0, 0.0, 0.04, 40.0, 0.0),
            None
        );
    }
}
