//! Point-wise color and tonal operations in linear `f32` RGB (with sRGB transfer where
//! perceptually defined in `prompts/002-lightroom-evolution.design.md` §4).
//!
//! Every constant and formula is documented explicitly so M4's WebGL2 GLSL shader and TypeScript
//! fallback replicate these operations to `<= 1/255` (`A54`).

use super::color_grading::{PreparedColorGrading, apply_color_grading};
use super::curves::PreparedCurves;
use super::oklab::{PreparedNeutralize, apply_neutralize};
use super::ops::TypedOp;
use super::skin_tone::{PreparedSkinTone, apply_skin_tone};
use super::{linear_to_srgb, srgb_to_linear};

/// Rec.709 / sRGB linear luminance coefficients.
pub const LUMA_R: f32 = 0.2126;
pub const LUMA_G: f32 = 0.7152;
pub const LUMA_B: f32 = 0.0722;

// White balance exponential scaling constants (Design §4):
//   kr = 2^(WB_TEMP_COEFF * T + WB_TINT_RB_COEFF * M)
//   kg = 2^(WB_TINT_G_COEFF * M)
//   kb = 2^(-WB_TEMP_COEFF * T + WB_TINT_RB_COEFF * M)
// normalized by Rec.709 luminance so neutral gray retains constant luminance.
pub const WB_TEMP_COEFF: f32 = 0.006;
pub const WB_TINT_RB_COEFF: f32 = 0.002;
pub const WB_TINT_G_COEFF: f32 = -0.004;

// Brightness (perceptual sRGB space, Design §4):
//   t = value / 100
//   v' = clamp(v + BRIGHTNESS_BELL * t * (1 - (2v - 1)^2) + BRIGHTNESS_SHIFT * t, 0, 1)
pub const BRIGHTNESS_BELL: f32 = 0.25;
pub const BRIGHTNESS_SHIFT: f32 = 0.15;

// Contrast (perceptual sRGB space around midpoint 0.5, Design §4):
//   k = tan(PI/4 * (1 + CONTRAST_SCALE * (value / 100)))
//   v' = clamp((v - 0.5) * k + 0.5, 0, 1)
pub const CONTRAST_SCALE: f32 = 0.85;

// Tonal zones (Highlights, Shadows, Whites, Blacks):
// Weight `w` is evaluated via GLSL `smoothstep` on perceptual luminance `yp = linear_to_srgb(luma(c))`,
// giving symmetric perceptual bands around mid-gray 0.5 while scaling linear RGB directly so RAW
// highlight headroom > 1.0 is preserved and recoverable without solarization:
//   Highlights: w = smoothstep(0.45, 1.0, yp);      c' = c * 2^(w * HIGHLIGHTS_EV_PER_UNIT * h)
//   Shadows:    w = 1 - smoothstep(0.0, 0.55, yp);  c' = c * 2^(w * SHADOWS_EV_PER_UNIT * s)
//   Whites:     w = smoothstep(0.65, 1.0, yp);      c' = c * 2^(w * WHITES_EV_PER_UNIT * val)
//   Blacks:     w = 1 - smoothstep(0.0, 0.35, yp);  sRGB black-point shift by w * BLACKS_SHIFT * (val / 100)
pub const HIGHLIGHTS_LO: f32 = 0.45;
pub const HIGHLIGHTS_HI: f32 = 1.0;
pub const HIGHLIGHTS_EV_PER_UNIT: f32 = 0.015;

pub const SHADOWS_LO: f32 = 0.0;
pub const SHADOWS_HI: f32 = 0.55;
pub const SHADOWS_EV_PER_UNIT: f32 = 0.015;

pub const WHITES_LO: f32 = 0.65;
pub const WHITES_HI: f32 = 1.0;
pub const WHITES_EV_PER_UNIT: f32 = 0.008;

pub const BLACKS_LO: f32 = 0.0;
pub const BLACKS_HI: f32 = 0.35;
pub const BLACKS_SHIFT: f32 = 0.15;

// Vibrance skin-tone protection:
//   skin = smoothstep(0.0, VIBRANCE_SKIN_EDGE, sr - sg) * smoothstep(0.0, VIBRANCE_SKIN_EDGE, sg - sb)
//   weight = (1 - sat) * (value > 0 ? 1 - VIBRANCE_SKIN_PROTECT * skin : 1)
pub const VIBRANCE_SKIN_EDGE: f32 = 0.15;
pub const VIBRANCE_SKIN_PROTECT: f32 = 0.55;

/// Rec.709 luminance of a linear RGB pixel.
#[inline]
pub fn luma(c: [f32; 3]) -> f32 {
    LUMA_R * c[0] + LUMA_G * c[1] + LUMA_B * c[2]
}

/// GLSL-identical Hermite `smoothstep(edge0, edge1, x)`.
#[inline]
pub fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Precomputed per-op parameters for a fused point-wise execution strip.
#[derive(Debug, Clone)]
pub enum PreparedPointOp {
    WhiteBalance([f32; 3]),
    Exposure(f32),
    Brightness(f32),
    Contrast(f32),
    Highlights(f32),
    Shadows(f32),
    Whites(f32),
    Blacks(f32),
    Curves(Box<PreparedCurves>),
    Saturation(f32),
    Vibrance(f32),
    Monochrome([f32; 3]),
    Neutralize(PreparedNeutralize),
    ColorGrading(PreparedColorGrading),
    SkinTone(PreparedSkinTone),
}

impl PreparedPointOp {
    /// Converts a point-wise [`TypedOp`] into a precomputed [`PreparedPointOp`].
    /// Returns:
    /// - `Some(Some(op))` for an active point-wise op,
    /// - `Some(None)` for a point-wise op whose parameters are an exact identity no-op,
    /// - `None` for spatial/geometric/unknown ops (which act as fusion boundaries or are skipped).
    pub fn from_typed(op: &TypedOp) -> Option<Option<Self>> {
        match op {
            TypedOp::WhiteBalance { temperature, tint } => {
                if *temperature == 0.0 && *tint == 0.0 {
                    return Some(None);
                }
                let kr = (WB_TEMP_COEFF * temperature + WB_TINT_RB_COEFF * tint).exp2();
                let kg = (WB_TINT_G_COEFF * tint).exp2();
                let kb = (-WB_TEMP_COEFF * temperature + WB_TINT_RB_COEFF * tint).exp2();
                let norm = (LUMA_R * kr + LUMA_G * kg + LUMA_B * kb).max(1e-6);
                Some(Some(Self::WhiteBalance([kr / norm, kg / norm, kb / norm])))
            }
            TypedOp::Exposure { ev } => {
                if *ev == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Exposure(ev.exp2())))
                }
            }
            TypedOp::Brightness { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Brightness(*value / 100.0)))
                }
            }
            TypedOp::Contrast { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    let angle =
                        std::f32::consts::FRAC_PI_4 * (1.0 + CONTRAST_SCALE * (*value / 100.0));
                    Some(Some(Self::Contrast(angle.tan())))
                }
            }
            TypedOp::Highlights { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Highlights(*value * HIGHLIGHTS_EV_PER_UNIT)))
                }
            }
            TypedOp::Shadows { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Shadows(*value * SHADOWS_EV_PER_UNIT)))
                }
            }
            TypedOp::Whites { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Whites(*value * WHITES_EV_PER_UNIT)))
                }
            }
            TypedOp::Blacks { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Blacks((*value / 100.0) * BLACKS_SHIFT)))
                }
            }
            TypedOp::Curves {
                master,
                red,
                green,
                blue,
            } => Some(
                PreparedCurves::prepare(
                    master.as_deref(),
                    red.as_deref(),
                    green.as_deref(),
                    blue.as_deref(),
                )
                .map(|c| Self::Curves(Box::new(c))),
            ),
            TypedOp::Saturation { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Saturation(1.0 + *value / 100.0)))
                }
            }
            TypedOp::Vibrance { value } => {
                if *value == 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Vibrance(*value / 100.0)))
                }
            }
            TypedOp::Monochrome { red, green, blue } => {
                let sum = red + green + blue;
                if !sum.is_finite() || sum <= 0.0 {
                    Some(None)
                } else {
                    Some(Some(Self::Monochrome([red / sum, green / sum, blue / sum])))
                }
            }
            TypedOp::Neutralize {
                yellow_reduce,
                red_reduce,
                floor_b,
                warmth_preserve,
                lift,
            } => Some(
                PreparedNeutralize::from_params(
                    *yellow_reduce,
                    *red_reduce,
                    *floor_b,
                    *warmth_preserve,
                    *lift,
                )
                .map(Self::Neutralize),
            ),
            TypedOp::ColorGrading {
                shadows,
                midtones,
                highlights,
                balance,
                blending,
            } => Some(
                PreparedColorGrading::from_params(
                    *shadows,
                    *midtones,
                    *highlights,
                    *balance,
                    *blending,
                )
                .map(Self::ColorGrading),
            ),
            TypedOp::SkinTone {
                uniformity,
                redness_reduce,
                target_hue_rad,
                target_chroma,
                hue_shift,
                protect_lips,
            } => Some(
                PreparedSkinTone::from_params(
                    *uniformity,
                    *redness_reduce,
                    *target_hue_rad,
                    *target_chroma,
                    *hue_shift,
                    *protect_lips,
                )
                .map(Self::SkinTone),
            ),
            TypedOp::Rotate { .. }
            | TypedOp::Flip { .. }
            | TypedOp::Crop { .. }
            | TypedOp::Sharpen { .. }
            | TypedOp::SpotHeal { .. }
            | TypedOp::LineHeal { .. }
            | TypedOp::SkinSmooth { .. }
            | TypedOp::WrinkleReduce { .. }
            | TypedOp::FaceContour { .. }
            | TypedOp::PortraitBokeh(_)
            | TypedOp::Masked { .. }
            | TypedOp::Unknown(_) => None,
        }
    }

    /// Applies this operation to a single linear RGB pixel.
    #[inline]
    pub fn apply_pixel(&self, c: [f32; 3]) -> [f32; 3] {
        match self {
            Self::WhiteBalance(g) => [
                (c[0] * g[0]).max(0.0),
                (c[1] * g[1]).max(0.0),
                (c[2] * g[2]).max(0.0),
            ],
            Self::Exposure(mult) => [
                (c[0] * mult).max(0.0),
                (c[1] * mult).max(0.0),
                (c[2] * mult).max(0.0),
            ],
            Self::Brightness(t) => c.map(|ch| {
                let v = linear_to_srgb(ch);
                let u = 2.0 * v - 1.0;
                let bell = 1.0 - u * u;
                let v_out = (v + BRIGHTNESS_BELL * t * bell + BRIGHTNESS_SHIFT * t).clamp(0.0, 1.0);
                srgb_to_linear(v_out)
            }),
            Self::Contrast(k) => c.map(|ch| {
                let v = linear_to_srgb(ch);
                let v_out = ((v - 0.5) * k + 0.5).clamp(0.0, 1.0);
                srgb_to_linear(v_out)
            }),
            Self::Highlights(ev_scale) => {
                let yp = linear_to_srgb(luma(c));
                let w = smoothstep(HIGHLIGHTS_LO, HIGHLIGHTS_HI, yp);
                if w == 0.0 {
                    c
                } else {
                    let mult = (w * ev_scale).exp2();
                    [
                        (c[0] * mult).max(0.0),
                        (c[1] * mult).max(0.0),
                        (c[2] * mult).max(0.0),
                    ]
                }
            }
            Self::Shadows(ev_scale) => {
                let yp = linear_to_srgb(luma(c));
                let w = 1.0 - smoothstep(SHADOWS_LO, SHADOWS_HI, yp);
                if w == 0.0 {
                    c
                } else {
                    let mult = (w * ev_scale).exp2();
                    [
                        (c[0] * mult).max(0.0),
                        (c[1] * mult).max(0.0),
                        (c[2] * mult).max(0.0),
                    ]
                }
            }
            Self::Whites(ev_scale) => {
                let yp = linear_to_srgb(luma(c));
                let w = smoothstep(WHITES_LO, WHITES_HI, yp);
                if w == 0.0 {
                    c
                } else {
                    let mult = (w * ev_scale).exp2();
                    [
                        (c[0] * mult).max(0.0),
                        (c[1] * mult).max(0.0),
                        (c[2] * mult).max(0.0),
                    ]
                }
            }
            Self::Blacks(max_shift) => {
                let yp = linear_to_srgb(luma(c));
                let w = 1.0 - smoothstep(BLACKS_LO, BLACKS_HI, yp);
                if w == 0.0 {
                    c
                } else {
                    let shift = w * max_shift;
                    c.map(|ch| {
                        // Preserve any HDR channel > 1.0 untouched.
                        if ch > 1.0 {
                            ch
                        } else {
                            let v = (linear_to_srgb(ch) + shift).clamp(0.0, 1.0);
                            srgb_to_linear(v)
                        }
                    })
                }
            }
            Self::Curves(curves) => curves.apply_pixel(c),
            Self::Saturation(factor) => {
                let y = luma(c);
                [
                    (y + (c[0] - y) * factor).max(0.0),
                    (y + (c[1] - y) * factor).max(0.0),
                    (y + (c[2] - y) * factor).max(0.0),
                ]
            }
            Self::Vibrance(amount) => {
                let sr = linear_to_srgb(c[0]);
                let sg = linear_to_srgb(c[1]);
                let sb = linear_to_srgb(c[2]);
                let max_c = sr.max(sg).max(sb);
                let min_c = sr.min(sg).min(sb);
                let sat = if max_c > 1e-6 {
                    (max_c - min_c) / max_c
                } else {
                    0.0
                };
                let skin = smoothstep(0.0, VIBRANCE_SKIN_EDGE, sr - sg)
                    * smoothstep(0.0, VIBRANCE_SKIN_EDGE, sg - sb);
                let skin_factor = if *amount > 0.0 {
                    1.0 - VIBRANCE_SKIN_PROTECT * skin
                } else {
                    1.0
                };
                let factor = (1.0 + amount * (1.0 - sat) * skin_factor).max(0.0);
                let y = luma(c);
                [
                    (y + (c[0] - y) * factor).max(0.0),
                    (y + (c[1] - y) * factor).max(0.0),
                    (y + (c[2] - y) * factor).max(0.0),
                ]
            }
            Self::Monochrome(w) => {
                let sr = linear_to_srgb(c[0]);
                let sg = linear_to_srgb(c[1]);
                let sb = linear_to_srgb(c[2]);
                let y = (w[0] * sr + w[1] * sg + w[2] * sb).clamp(0.0, 1.0);
                let lin = srgb_to_linear(y);
                [lin, lin, lin]
            }
            Self::Neutralize(p) => apply_neutralize(c, *p),
            Self::ColorGrading(p) => apply_color_grading(c, p),
            Self::SkinTone(p) => apply_skin_tone(c, *p),
        }
    }
}

/// Applies a batch of consecutive point-wise ops in strict order across a pixel slice in place.
pub fn apply_point_batch(pixels: &mut [[f32; 3]], ops: &[PreparedPointOp]) {
    for px in pixels {
        let mut c = *px;
        for op in ops {
            c = op.apply_pixel(c);
        }
        *px = c;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tonal_ops_are_monotone_even_at_extremes() {
        for op in [
            TypedOp::Brightness { value: 100.0 },
            TypedOp::Brightness { value: -100.0 },
            TypedOp::Contrast { value: 100.0 },
            TypedOp::Contrast { value: -100.0 },
            TypedOp::Highlights { value: -100.0 },
            TypedOp::Highlights { value: 100.0 },
            TypedOp::Shadows { value: 100.0 },
            TypedOp::Shadows { value: -100.0 },
            TypedOp::Whites { value: -100.0 },
            TypedOp::Whites { value: 100.0 },
            TypedOp::Blacks { value: 100.0 },
            TypedOp::Blacks { value: -100.0 },
        ] {
            let prep = PreparedPointOp::from_typed(&op).unwrap().unwrap();
            let mut prev = -1.0f32;
            for i in 0..=200 {
                // Sweep from 0.0 to 2.0 (including RAW headroom > 1.0).
                let x = i as f32 / 100.0;
                let y = prep.apply_pixel([x, x, x])[0];
                assert!(y.is_finite() && y >= 0.0, "{op:?} at {x}: {y}");
                assert!(y >= prev - 1e-5, "{op:?} inverted at x={x}: {y} < {prev}");
                prev = y;
            }
        }
    }

    #[test]
    fn white_balance_preserves_neutral_luminance() {
        let prep = PreparedPointOp::from_typed(&TypedOp::WhiteBalance {
            temperature: 60.0,
            tint: -35.0,
        })
        .unwrap()
        .unwrap();
        let gray = [0.4, 0.4, 0.4];
        let out = prep.apply_pixel(gray);
        assert!((luma(out) - luma(gray)).abs() < 1e-6);
        assert!(out[0] > out[2], "warm temperature boosts red over blue");
    }

    #[test]
    fn highlights_and_exposure_recover_linear_headroom() {
        let bright_a = [1.3, 1.3, 1.3];
        let bright_b = [2.1, 2.1, 2.1];

        let exp = PreparedPointOp::from_typed(&TypedOp::Exposure { ev: -1.5 })
            .unwrap()
            .unwrap();
        let ea = exp.apply_pixel(bright_a)[0];
        let eb = exp.apply_pixel(bright_b)[0];
        assert!(ea < 0.9 && eb < 0.9 && eb - ea > 0.2);

        let hi = PreparedPointOp::from_typed(&TypedOp::Highlights { value: -80.0 })
            .unwrap()
            .unwrap();
        let ha = hi.apply_pixel(bright_a)[0];
        let hb = hi.apply_pixel(bright_b)[0];
        assert!(ha < 0.98 && hb < 0.98 && hb - ha > 0.2);
    }

    #[test]
    fn vibrance_protects_skin_and_saturated_colors() {
        let vib = PreparedPointOp::from_typed(&TypedOp::Vibrance { value: 80.0 })
            .unwrap()
            .unwrap();
        let sat = PreparedPointOp::from_typed(&TypedOp::Saturation { value: 80.0 })
            .unwrap()
            .unwrap();

        // Typical skin tone (sRGB ~215, 165, 130)
        let skin = [
            srgb_to_linear(215.0 / 255.0),
            srgb_to_linear(165.0 / 255.0),
            srgb_to_linear(130.0 / 255.0),
        ];
        let skin_vib = vib.apply_pixel(skin);
        let skin_sat = sat.apply_pixel(skin);
        let chroma = |c: [f32; 3]| c[0].max(c[1]).max(c[2]) - c[0].min(c[1]).min(c[2]);
        assert!(
            chroma(skin_vib) < chroma(skin_sat),
            "vibrance should boost skin chroma less than saturation"
        );
        assert!(chroma(skin_vib) > chroma(skin));
    }
}
