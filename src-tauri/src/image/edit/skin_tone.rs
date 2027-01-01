//! Skin-tone hue equalization and redness reduction in Oklab polar coordinates (`op: "skinTone"`,
//! `A54`, `A81`, Design 011 §3.2 & §4.3).
//!
//! Operates point-wise (0 extra FBO slots, allowed both top-level and inside `masked.ops`).
//! Every constant and formula is mirrored verbatim in `src/app/features/editor/edit-math.ts` and
//! `src/app/features/editor/gl-pipeline.ts` so Rust, WebGL2 and Canvas2D agree to `<= 1/255`.

use super::color::smoothstep;
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};

/// Default reference skin hue angle in radians (~44.7° in Oklab, Design 011 §3.2).
pub const DEFAULT_SKIN_TONE_TARGET_HUE_RAD: f32 = 0.78;
/// Default reference skin chroma in Oklab (Design 011 §3.2).
pub const DEFAULT_SKIN_TONE_TARGET_CHROMA: f32 = 0.085;

/// Scaling constants (Design 011 §4.3).
pub const SKIN_TONE_UNIFORMITY_SCALE: f32 = 0.65;
pub const SKIN_TONE_REDNESS_SCALE: f32 = 0.60;

// Soft skin-sector window bounds in Oklab polar coordinates (Design 011 §4.3).
pub const SKIN_SECTOR_THETA_LO_0: f32 = 0.05;
pub const SKIN_SECTOR_THETA_LO_1: f32 = 0.20;
pub const SKIN_SECTOR_THETA_HI_0: f32 = 1.30;
pub const SKIN_SECTOR_THETA_HI_1: f32 = 1.50;

pub const SKIN_SECTOR_CHROMA_LO_0: f32 = 0.010;
pub const SKIN_SECTOR_CHROMA_LO_1: f32 = 0.025;
pub const SKIN_SECTOR_CHROMA_HI_0: f32 = 0.18;
pub const SKIN_SECTOR_CHROMA_HI_1: f32 = 0.25;

pub const SKIN_SECTOR_LUMA_LO_0: f32 = 0.08;
pub const SKIN_SECTOR_LUMA_LO_1: f32 = 0.16;
pub const SKIN_SECTOR_LUMA_HI_0: f32 = 0.90;
pub const SKIN_SECTOR_LUMA_HI_1: f32 = 0.97;

// Lip protection smoothstep over Oklab `+a` (Design 011 §4.3).
pub const SKIN_LIP_PROTECT_LO: f32 = 0.09;
pub const SKIN_LIP_PROTECT_HI: f32 = 0.16;

/// Precomputed parameters for [`apply_skin_tone`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreparedSkinTone {
    /// `(uniformity / 100.0) * SKIN_TONE_UNIFORMITY_SCALE`
    pub uniformity_factor: f32,
    /// `(redness_reduce / 100.0) * SKIN_TONE_REDNESS_SCALE`
    pub redness_factor: f32,
    /// `target_hue_rad + hue_shift * (PI / 180.0)`
    pub theta_star: f32,
    /// `target_chroma * cos(theta_star)`
    pub a_ref: f32,
    pub protect_lips: bool,
}

impl PreparedSkinTone {
    /// Prepares normalized factors, returning `None` when the op is an exact identity no-op.
    pub fn from_params(
        uniformity: f32,
        redness_reduce: f32,
        target_hue_rad: f32,
        target_chroma: f32,
        hue_shift: f32,
        protect_lips: bool,
    ) -> Option<Self> {
        if uniformity == 0.0 && redness_reduce == 0.0 {
            return None;
        }
        let theta_star = target_hue_rad + hue_shift * (std::f32::consts::PI / 180.0);
        let a_ref = target_chroma * theta_star.cos();
        Some(Self {
            uniformity_factor: (uniformity / 100.0) * SKIN_TONE_UNIFORMITY_SCALE,
            redness_factor: (redness_reduce / 100.0) * SKIN_TONE_REDNESS_SCALE,
            theta_star,
            a_ref,
            protect_lips,
        })
    }
}

/// Applies the Oklab `skinTone` point-op to a single linear RGB pixel (`A81`, Design 011 §4.3).
#[inline]
pub fn apply_skin_tone(c: [f32; 3], p: PreparedSkinTone) -> [f32; 3] {
    let [ok_l, ok_a, ok_b] = linear_rgb_to_oklab(c);
    let chroma = ok_a.hypot(ok_b);
    if chroma <= 1e-6 {
        return c;
    }

    let theta = ok_b.atan2(ok_a);
    let w_theta = smoothstep(SKIN_SECTOR_THETA_LO_0, SKIN_SECTOR_THETA_LO_1, theta)
        * (1.0 - smoothstep(SKIN_SECTOR_THETA_HI_0, SKIN_SECTOR_THETA_HI_1, theta));
    let w_chroma = smoothstep(SKIN_SECTOR_CHROMA_LO_0, SKIN_SECTOR_CHROMA_LO_1, chroma)
        * (1.0 - smoothstep(SKIN_SECTOR_CHROMA_HI_0, SKIN_SECTOR_CHROMA_HI_1, chroma));
    let w_luma = smoothstep(SKIN_SECTOR_LUMA_LO_0, SKIN_SECTOR_LUMA_LO_1, ok_l)
        * (1.0 - smoothstep(SKIN_SECTOR_LUMA_HI_0, SKIN_SECTOR_LUMA_HI_1, ok_l));
    let w_skin = w_theta * w_chroma * w_luma;
    if w_skin <= 0.0 {
        return c;
    }

    let w_lip = if p.protect_lips {
        1.0 - smoothstep(SKIN_LIP_PROTECT_LO, SKIN_LIP_PROTECT_HI, ok_a)
    } else {
        1.0
    };
    let w = w_skin * w_lip;
    if w <= 0.0 {
        return c;
    }

    let raw_d = p.theta_star - theta;
    let d_theta = raw_d
        - std::f32::consts::TAU * ((raw_d + std::f32::consts::PI) / std::f32::consts::TAU).floor();
    let theta_p = theta + p.uniformity_factor * w * d_theta;
    let (sin_t, cos_t) = theta_p.sin_cos();
    let a_p = chroma * cos_t;
    let b_p = chroma * sin_t;

    let excess_a = (a_p - p.a_ref).max(0.0);
    let a_out = a_p - p.redness_factor * w * excess_a;

    oklab_to_linear_rgb([ok_l, a_out, b_p])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::srgb_to_linear;

    #[test]
    fn skin_tone_reduces_redness_while_protecting_lips_and_neutrals() {
        let p = PreparedSkinTone::from_params(
            60.0,
            60.0,
            DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
            DEFAULT_SKIN_TONE_TARGET_CHROMA,
            0.0,
            true,
        )
        .unwrap();

        // Flushed reddish skin pixel -> +a drops and hue moves closer to 0.78 rad.
        let flushed = [
            srgb_to_linear(215.0 / 255.0),
            srgb_to_linear(148.0 / 255.0),
            srgb_to_linear(132.0 / 255.0),
        ];
        let lab_in = linear_rgb_to_oklab(flushed);
        let out = apply_skin_tone(flushed, p);
        let lab_out = linear_rgb_to_oklab(out);
        assert!(
            lab_out[1] < lab_in[1],
            "redness a should decrease: {lab_in:?} -> {lab_out:?}"
        );

        // Saturated red lip -> strongly protected when protect_lips = true.
        let lip = [
            srgb_to_linear(195.0 / 255.0),
            srgb_to_linear(55.0 / 255.0),
            srgb_to_linear(60.0 / 255.0),
        ];
        let lip_lab = linear_rgb_to_oklab(lip);
        assert!(lip_lab[1] > 0.16, "synthetic lip should have high +a");
        let lip_protected = apply_skin_tone(lip, p);
        assert_eq!(lip_protected, lip, "lips must stay protected");

        // Neutral gray -> untouched.
        let gray = [0.35, 0.35, 0.35];
        assert_eq!(apply_skin_tone(gray, p), gray);

        // Blue sky -> outside skin sector, untouched.
        let blue = [0.1, 0.3, 0.75];
        assert_eq!(apply_skin_tone(blue, p), blue);
    }

    #[test]
    fn skin_tone_identity_returns_none() {
        assert_eq!(
            PreparedSkinTone::from_params(0.0, 0.0, 0.78, 0.085, 10.0, true),
            None
        );
    }
}
