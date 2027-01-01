//! Strongly-typed edit operations, strict validation and canonical hashing (A50, A52).
//!
//! Every known operation matches `prompts/002-lightroom-evolution.design.md` §4 and
//! `docs/schemas/sidecar-v1.schema.json`. Unknown operation names are preserved as
//! [`TypedOp::Unknown`] for forward compatibility (`A50`) and skipped during rendering.

pub use super::bokeh::{
    BokehMatte, DEFAULT_BOKEH_EDGE_FEATHER, DEFAULT_BOKEH_RADIUS, PortraitBokehParams,
};
use super::color_grading::DEFAULT_COLOR_GRADING_BLENDING;
pub use super::contour::{
    FaceContourAnchors, FaceContourFace, FaceContourSliders, MAX_CONTOUR_FACES,
};
use super::oklab::DEFAULT_NEUTRALIZE_WARMTH_PRESERVE;
use super::skin_tone::{DEFAULT_SKIN_TONE_TARGET_CHROMA, DEFAULT_SKIN_TONE_TARGET_HUE_RAD};
use super::smooth::{
    DEFAULT_SKIN_EDGE_PROTECT, DEFAULT_SKIN_RADIUS, DEFAULT_SKIN_TEXTURE_PRESERVE,
};
use super::wrinkle::{
    DEFAULT_WRINKLE_COLOR_EVEN, DEFAULT_WRINKLE_DEPTH_PROTECT, DEFAULT_WRINKLE_RADIUS,
    DEFAULT_WRINKLE_TEXTURE_PRESERVE,
};
use crate::error::{FsError, FsErrorCode};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;

/// Default Rec.601/luma-inspired monochrome channel mixer weights.
pub const DEFAULT_MONO_RED: f32 = 0.30;
pub const DEFAULT_MONO_GREEN: f32 = 0.59;
pub const DEFAULT_MONO_BLUE: f32 = 0.11;

pub const MIN_CURVE_POINTS: usize = 2;
pub const MAX_CURVE_POINTS: usize = 16;

/// Validation limits for [`TypedOp::Masked`] (Design 009 §3.3).
pub const MAX_MASK_SHAPES: usize = 32;
pub const MAX_MASK_SUB_OPS: usize = 32;
pub const MIN_POLYGON_POINTS: usize = 3;
pub const MAX_POLYGON_POINTS: usize = 64;
pub const MIN_BRUSH_POINTS: usize = 1;
pub const MAX_BRUSH_POINTS: usize = 256;
pub const DEFAULT_POLYGON_FEATHER: f32 = 0.004;
pub const DEFAULT_BRUSH_SOFTNESS: f32 = 0.5;
pub const DEFAULT_RADIAL_FEATHER: f32 = 0.5;
pub const DEFAULT_RANGE_FEATHER: f32 = 0.05;

/// Validation limits for [`TypedOp::SpotHeal`] (Design 010 §3.2).
pub const MAX_SPOT_HEAL_SPOTS: usize = 64;
pub const DEFAULT_SPOT_FEATHER: f32 = 0.35;
pub const DEFAULT_SPOT_OPACITY: f32 = 100.0;

/// Validation limits for [`TypedOp::LineHeal`] (`A80`, Design 011 §3.1).
pub const MAX_LINE_HEAL_STROKES: usize = 64;
pub const MIN_LINE_HEAL_POINTS: usize = 2;
pub const MAX_LINE_HEAL_POINTS: usize = 64;
pub const DEFAULT_LINE_HEAL_FEATHER: f32 = 0.4;
pub const DEFAULT_LINE_HEAL_OPACITY: f32 = 100.0;

/// Default Oklab tolerance for edge-aware [`BrushAutoMask`] (`A82`, Design 011 §3.3).
pub const DEFAULT_AUTO_MASK_TOLERANCE: f32 = 0.14;

/// Patch reconstruction mode for [`SpotHealEntry`] (`A72`, Design 010 §3.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SpotHealMode {
    Heal,
    Clone,
}

impl SpotHealMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "heal" => Some(Self::Heal),
            "clone" => Some(Self::Clone),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Heal => "heal",
            Self::Clone => "clone",
        }
    }
}

/// Single spot-healing or cloning patch entry inside [`TypedOp::SpotHeal`].
#[derive(Debug, Clone, PartialEq)]
pub struct SpotHealEntry {
    pub id: String,
    pub enabled: bool,
    pub mode: SpotHealMode,
    pub target: [f32; 2],
    pub source: [f32; 2],
    pub radius: f32,
    pub feather: f32,
    pub opacity: f32,
}

/// Single polyline healing or cloning stroke inside [`TypedOp::LineHeal`] (`A80`, Design 011 §3.1).
#[derive(Debug, Clone, PartialEq)]
pub struct LineHealStroke {
    pub id: String,
    pub enabled: bool,
    pub mode: SpotHealMode,
    pub points: Vec<[f32; 2]>,
    pub offset: [f32; 2],
    pub width: f32,
    pub feather: f32,
    pub opacity: f32,
}

/// Optional Oklab edge-aware auto-mask weighting on [`MaskShapeKind::Brush`] (`A82`, Design 011 §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushAutoMask {
    pub strength: f32,
    pub ref_lab: [f32; 3],
    pub tolerance: f32,
}

/// Single tonal zone vector inside [`TypedOp::ColorGrading`] (`A85`, Design 011 §3.5).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorGradeZone {
    pub hue: f32,
    pub sat: f32,
    pub lum: f32,
}

impl ColorGradeZone {
    pub fn is_neutral(self) -> bool {
        self.sat == 0.0 && self.lum == 0.0
    }
}

/// Optional UI workflow role attached to a [`TypedOp::Masked`] (`E36`; excluded from `editHash`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MaskRole {
    Teeth,
    Eyes,
    Sky,
    Custom,
}

impl MaskRole {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "teeth" => Some(Self::Teeth),
            "eyes" => Some(Self::Eyes),
            "sky" => Some(Self::Sky),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Teeth => "teeth",
            Self::Eyes => "eyes",
            Self::Sky => "sky",
            Self::Custom => "custom",
        }
    }
}

/// How a [`MaskShape`] combines with the accumulated geometric mask (Design 009 §4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MaskCombineMode {
    Add,
    Subtract,
    Intersect,
}

impl MaskCombineMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "add" => Some(Self::Add),
            "subtract" => Some(Self::Subtract),
            "intersect" => Some(Self::Intersect),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Subtract => "subtract",
            Self::Intersect => "intersect",
        }
    }
}

/// Geometry payload of a single analytical [`MaskShape`] (`A64`, Design 009 §3.3 & §4.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MaskShapeKind {
    Polygon {
        points: Vec<[f32; 2]>,
        feather: f32,
    },
    Brush {
        points: Vec<[f32; 2]>,
        radius: f32,
        softness: f32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto_mask: Option<BrushAutoMask>,
    },
    Radial {
        cx: f32,
        cy: f32,
        rx: f32,
        ry: f32,
        angle: f32,
        feather: f32,
    },
    Linear {
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
    },
}

/// A single analytical shape entry inside [`MaskDefinition::shapes`].
#[derive(Debug, Clone, PartialEq)]
pub struct MaskShape {
    pub id: String,
    pub enabled: bool,
    pub mode: MaskCombineMode,
    pub strength: f32,
    pub kind: MaskShapeKind,
}

/// Soft-feathered Oklab range band along one axis (`L`, `a` or `b`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OklabRangeBand {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f32>,
    pub feather: f32,
}

impl OklabRangeBand {
    pub fn is_active(&self) -> bool {
        self.min.is_some() || self.max.is_some()
    }
}

/// Optional Oklab `(L, a, b)` range gate evaluated on input pixels (Design 009 §4.3).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OklabRange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub l: Option<OklabRangeBand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub a: Option<OklabRangeBand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub b: Option<OklabRangeBand>,
}

impl OklabRange {
    pub fn is_active(&self) -> bool {
        self.l.as_ref().is_some_and(OklabRangeBand::is_active)
            || self.a.as_ref().is_some_and(OklabRangeBand::is_active)
            || self.b.as_ref().is_some_and(OklabRangeBand::is_active)
    }
}

/// Geometric shapes plus optional Oklab colour/luminance gate inside [`TypedOp::Masked`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct MaskDefinition {
    pub shapes: Vec<MaskShape>,
    pub range: Option<OklabRange>,
}

impl MaskDefinition {
    pub fn has_active_shape(&self) -> bool {
        self.shapes.iter().any(|s| s.enabled)
    }

    pub fn has_active_range(&self) -> bool {
        self.range.as_ref().is_some_and(OklabRange::is_active)
    }
}

/// Allowed aspect-ratio labels stored alongside a [`TypedOp::Crop`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CropAspect {
    #[serde(rename = "free")]
    Free,
    #[serde(rename = "original")]
    Original,
    #[serde(rename = "1:1")]
    R1x1,
    #[serde(rename = "3:2")]
    R3x2,
    #[serde(rename = "4:3")]
    R4x3,
    #[serde(rename = "16:9")]
    R16x9,
    #[serde(rename = "5:4")]
    R5x4,
}

impl CropAspect {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "free" => Some(Self::Free),
            "original" => Some(Self::Original),
            "1:1" => Some(Self::R1x1),
            "3:2" => Some(Self::R3x2),
            "4:3" => Some(Self::R4x3),
            "16:9" => Some(Self::R16x9),
            "5:4" => Some(Self::R5x4),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Original => "original",
            Self::R1x1 => "1:1",
            Self::R3x2 => "3:2",
            Self::R4x3 => "4:3",
            Self::R16x9 => "16:9",
            Self::R5x4 => "5:4",
        }
    }
}

/// Strongly-typed representation of all 18 known edit operations plus [`TypedOp::Unknown`] for
/// forward compatibility (`A50`, `A63`, `A66`).
#[derive(Debug, Clone, PartialEq)]
pub enum TypedOp {
    WhiteBalance {
        temperature: f32,
        tint: f32,
    },
    Exposure {
        ev: f32,
    },
    Brightness {
        value: f32,
    },
    Contrast {
        value: f32,
    },
    Highlights {
        value: f32,
    },
    Shadows {
        value: f32,
    },
    Whites {
        value: f32,
    },
    Blacks {
        value: f32,
    },
    Curves {
        master: Option<Vec<[f32; 2]>>,
        red: Option<Vec<[f32; 2]>>,
        green: Option<Vec<[f32; 2]>>,
        blue: Option<Vec<[f32; 2]>>,
    },
    Saturation {
        value: f32,
    },
    Vibrance {
        value: f32,
    },
    Monochrome {
        red: f32,
        green: f32,
        blue: f32,
    },
    Neutralize {
        yellow_reduce: f32,
        red_reduce: f32,
        floor_b: f32,
        warmth_preserve: f32,
        lift: f32,
    },
    ColorGrading {
        shadows: ColorGradeZone,
        midtones: ColorGradeZone,
        highlights: ColorGradeZone,
        balance: f32,
        blending: f32,
    },
    Rotate {
        degrees: u16,
    },
    Flip {
        horizontal: bool,
        vertical: bool,
    },
    Crop {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        angle: f32,
        aspect: Option<CropAspect>,
    },
    Sharpen {
        amount: f32,
        radius: f32,
    },
    SpotHeal {
        spots: Vec<SpotHealEntry>,
    },
    LineHeal {
        strokes: Vec<LineHealStroke>,
    },
    SkinTone {
        uniformity: f32,
        redness_reduce: f32,
        target_hue_rad: f32,
        target_chroma: f32,
        hue_shift: f32,
        protect_lips: bool,
    },
    SkinSmooth {
        smoothness: f32,
        texture_preserve: f32,
        color_evenness: f32,
        shine_reduce: f32,
        radius: f32,
        edge_protect: f32,
    },
    WrinkleReduce {
        strength: f32,
        radius: f32,
        depth_protect: f32,
        texture_preserve: f32,
        color_even: f32,
    },
    FaceContour {
        faces: Vec<FaceContourFace>,
    },
    PortraitBokeh(PortraitBokehParams),
    Masked {
        role: Option<MaskRole>,
        retouch_role: Option<String>,
        opacity: f32,
        invert: bool,
        mask: MaskDefinition,
        ops: Vec<ParsedOp>,
    },
    /// Unknown future operation preserved verbatim (`A50`), skipped at render time.
    Unknown(sidecar::EditOp),
}

/// A parsed, validated entry from a sidecar's `ops` array.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedOp {
    pub id: String,
    pub enabled: bool,
    pub label: Option<String>,
    pub kind: TypedOp,
}

impl TypedOp {
    /// Returns `true` for the 18 known operations, `false` for [`TypedOp::Unknown`].
    pub fn is_known(&self) -> bool {
        !matches!(self, Self::Unknown(_))
    }

    /// Canonical `op` name as written in JSON sidecars.
    pub fn op_name(&self) -> &str {
        match self {
            Self::WhiteBalance { .. } => "whiteBalance",
            Self::Exposure { .. } => "exposure",
            Self::Brightness { .. } => "brightness",
            Self::Contrast { .. } => "contrast",
            Self::Highlights { .. } => "highlights",
            Self::Shadows { .. } => "shadows",
            Self::Whites { .. } => "whites",
            Self::Blacks { .. } => "blacks",
            Self::Curves { .. } => "curves",
            Self::Saturation { .. } => "saturation",
            Self::Vibrance { .. } => "vibrance",
            Self::Monochrome { .. } => "monochrome",
            Self::Neutralize { .. } => "neutralize",
            Self::ColorGrading { .. } => "colorGrading",
            Self::Rotate { .. } => "rotate",
            Self::Flip { .. } => "flip",
            Self::Crop { .. } => "crop",
            Self::Sharpen { .. } => "sharpen",
            Self::SpotHeal { .. } => "spotHeal",
            Self::LineHeal { .. } => "lineHeal",
            Self::SkinTone { .. } => "skinTone",
            Self::SkinSmooth { .. } => "skinSmooth",
            Self::WrinkleReduce { .. } => "wrinkleReduce",
            Self::FaceContour { .. } => "faceContour",
            Self::PortraitBokeh(_) => "portraitBokeh",
            Self::Masked { .. } => "masked",
            Self::Unknown(raw) => &raw.op,
        }
    }

    /// Returns `true` when this op is allowed inside `masked.ops` (Design 009 §3.3, Design 010 §3.2).
    pub fn is_allowed_in_mask(&self) -> bool {
        !matches!(
            self,
            Self::Crop { .. }
                | Self::Rotate { .. }
                | Self::Flip { .. }
                | Self::Masked { .. }
                | Self::SpotHeal { .. }
                | Self::LineHeal { .. }
                | Self::FaceContour { .. }
                | Self::PortraitBokeh(_)
        )
    }

    /// Validates all numeric bounds and invariants of a known op.
    /// [`TypedOp::Unknown`] always passes validation (forward compatibility).
    pub fn validate(&self) -> Result<(), FsError> {
        match self {
            Self::WhiteBalance { temperature, tint } => {
                check_range("whiteBalance.temperature", *temperature, -100.0, 100.0)?;
                check_range("whiteBalance.tint", *tint, -100.0, 100.0)?;
            }
            Self::Exposure { ev } => check_range("exposure.ev", *ev, -5.0, 5.0)?,
            Self::Brightness { value } => check_range("brightness.value", *value, -100.0, 100.0)?,
            Self::Contrast { value } => check_range("contrast.value", *value, -100.0, 100.0)?,
            Self::Highlights { value } => check_range("highlights.value", *value, -100.0, 100.0)?,
            Self::Shadows { value } => check_range("shadows.value", *value, -100.0, 100.0)?,
            Self::Whites { value } => check_range("whites.value", *value, -100.0, 100.0)?,
            Self::Blacks { value } => check_range("blacks.value", *value, -100.0, 100.0)?,
            Self::Curves {
                master,
                red,
                green,
                blue,
            } => {
                for (name, pts) in [
                    ("curves.master", master),
                    ("curves.red", red),
                    ("curves.green", green),
                    ("curves.blue", blue),
                ] {
                    if let Some(points) = pts {
                        validate_curve_points(name, points)?;
                    }
                }
            }
            Self::Saturation { value } => check_range("saturation.value", *value, -100.0, 100.0)?,
            Self::Vibrance { value } => check_range("vibrance.value", *value, -100.0, 100.0)?,
            Self::Monochrome { red, green, blue } => {
                for (name, v) in [
                    ("monochrome.red", *red),
                    ("monochrome.green", *green),
                    ("monochrome.blue", *blue),
                ] {
                    if !v.is_finite() {
                        return Err(invalid(format!("{name} must be finite")));
                    }
                }
                let sum = *red + *green + *blue;
                if !sum.is_finite() || sum <= 0.0 {
                    return Err(invalid("monochrome channel weights must sum to > 0"));
                }
            }
            Self::Neutralize {
                yellow_reduce,
                red_reduce,
                floor_b,
                warmth_preserve,
                lift,
            } => {
                check_range("neutralize.yellowReduce", *yellow_reduce, 0.0, 100.0)?;
                check_range("neutralize.redReduce", *red_reduce, 0.0, 100.0)?;
                check_range("neutralize.floorB", *floor_b, 0.0, 0.25)?;
                check_range("neutralize.warmthPreserve", *warmth_preserve, 0.0, 100.0)?;
                check_range("neutralize.lift", *lift, -100.0, 100.0)?;
            }
            Self::ColorGrading {
                shadows,
                midtones,
                highlights,
                balance,
                blending,
            } => {
                for (zone_name, zone) in [
                    ("shadows", shadows),
                    ("midtones", midtones),
                    ("highlights", highlights),
                ] {
                    check_range(
                        &format!("colorGrading.{zone_name}.hue"),
                        zone.hue,
                        0.0,
                        360.0,
                    )?;
                    check_range(
                        &format!("colorGrading.{zone_name}.sat"),
                        zone.sat,
                        0.0,
                        100.0,
                    )?;
                    check_range(
                        &format!("colorGrading.{zone_name}.lum"),
                        zone.lum,
                        -100.0,
                        100.0,
                    )?;
                }
                check_range("colorGrading.balance", *balance, -100.0, 100.0)?;
                check_range("colorGrading.blending", *blending, 0.0, 100.0)?;
            }
            Self::Rotate { degrees } => {
                if !matches!(degrees, 90 | 180 | 270) {
                    return Err(invalid(format!(
                        "rotate.degrees must be 90, 180, or 270 (got {degrees})"
                    )));
                }
            }
            Self::Flip { .. } => {}
            Self::Crop {
                x,
                y,
                width,
                height,
                angle,
                ..
            } => {
                check_range("crop.x", *x, 0.0, 1.0)?;
                check_range("crop.y", *y, 0.0, 1.0)?;
                check_range("crop.width", *width, 0.01, 1.0)?;
                check_range("crop.height", *height, 0.01, 1.0)?;
                check_range("crop.angle", *angle, -45.0, 45.0)?;
            }
            Self::Sharpen { amount, radius } => {
                check_range("sharpen.amount", *amount, 0.0, 100.0)?;
                check_range("sharpen.radius", *radius, 0.5, 3.0)?;
            }
            Self::SpotHeal { spots } => {
                if spots.len() > MAX_SPOT_HEAL_SPOTS {
                    return Err(invalid(format!(
                        "spotHeal.spots may contain at most {MAX_SPOT_HEAL_SPOTS} entries (got {})",
                        spots.len()
                    )));
                }
                for (i, spot) in spots.iter().enumerate() {
                    let ctx = format!("spotHeal.spots[{i}]");
                    if spot.id.trim().is_empty() {
                        return Err(invalid(format!("{ctx}.id must not be empty")));
                    }
                    check_range(&format!("{ctx}.target[0]"), spot.target[0], -0.25, 1.25)?;
                    check_range(&format!("{ctx}.target[1]"), spot.target[1], -0.25, 1.25)?;
                    check_range(&format!("{ctx}.source[0]"), spot.source[0], -0.25, 1.25)?;
                    check_range(&format!("{ctx}.source[1]"), spot.source[1], -0.25, 1.25)?;
                    check_range(&format!("{ctx}.radius"), spot.radius, 0.001, 0.15)?;
                    check_range(&format!("{ctx}.feather"), spot.feather, 0.0, 1.0)?;
                    check_range(&format!("{ctx}.opacity"), spot.opacity, 0.0, 100.0)?;
                }
            }
            Self::LineHeal { strokes } => {
                if strokes.len() > MAX_LINE_HEAL_STROKES {
                    return Err(invalid(format!(
                        "lineHeal.strokes may contain at most {MAX_LINE_HEAL_STROKES} entries (got {})",
                        strokes.len()
                    )));
                }
                for (i, st) in strokes.iter().enumerate() {
                    let ctx = format!("lineHeal.strokes[{i}]");
                    if st.id.trim().is_empty() {
                        return Err(invalid(format!("{ctx}.id must not be empty")));
                    }
                    if !(MIN_LINE_HEAL_POINTS..=MAX_LINE_HEAL_POINTS).contains(&st.points.len()) {
                        return Err(invalid(format!(
                            "{ctx}.points must have between {MIN_LINE_HEAL_POINTS} and {MAX_LINE_HEAL_POINTS} points (got {})",
                            st.points.len()
                        )));
                    }
                    for (pi, &[x, y]) in st.points.iter().enumerate() {
                        check_range(&format!("{ctx}.points[{pi}][0]"), x, -0.25, 1.25)?;
                        check_range(&format!("{ctx}.points[{pi}][1]"), y, -0.25, 1.25)?;
                    }
                    check_range(&format!("{ctx}.offset[0]"), st.offset[0], -0.5, 0.5)?;
                    check_range(&format!("{ctx}.offset[1]"), st.offset[1], -0.5, 0.5)?;
                    check_range(&format!("{ctx}.width"), st.width, 0.001, 0.06)?;
                    check_range(&format!("{ctx}.feather"), st.feather, 0.0, 1.0)?;
                    check_range(&format!("{ctx}.opacity"), st.opacity, 0.0, 100.0)?;
                }
            }
            Self::SkinTone {
                uniformity,
                redness_reduce,
                target_hue_rad,
                target_chroma,
                hue_shift,
                ..
            } => {
                check_range("skinTone.uniformity", *uniformity, 0.0, 100.0)?;
                check_range("skinTone.rednessReduce", *redness_reduce, 0.0, 100.0)?;
                check_range(
                    "skinTone.targetHueRad",
                    *target_hue_rad,
                    -std::f32::consts::PI - 1e-4,
                    std::f32::consts::PI + 1e-4,
                )?;
                check_range("skinTone.targetChroma", *target_chroma, 0.0, 0.25)?;
                check_range("skinTone.hueShift", *hue_shift, -30.0, 30.0)?;
            }
            Self::SkinSmooth {
                smoothness,
                texture_preserve,
                color_evenness,
                shine_reduce,
                radius,
                edge_protect,
            } => {
                check_range("skinSmooth.smoothness", *smoothness, 0.0, 100.0)?;
                check_range("skinSmooth.texturePreserve", *texture_preserve, 0.0, 100.0)?;
                check_range("skinSmooth.colorEvenness", *color_evenness, 0.0, 100.0)?;
                check_range("skinSmooth.shineReduce", *shine_reduce, 0.0, 100.0)?;
                check_range("skinSmooth.radius", *radius, 0.5, 4.0)?;
                check_range("skinSmooth.edgeProtect", *edge_protect, 0.0, 100.0)?;
            }
            Self::WrinkleReduce {
                strength,
                radius,
                depth_protect,
                texture_preserve,
                color_even,
            } => {
                check_range("wrinkleReduce.strength", *strength, 0.0, 100.0)?;
                check_range("wrinkleReduce.radius", *radius, 0.8, 3.5)?;
                check_range("wrinkleReduce.depthProtect", *depth_protect, 0.0, 100.0)?;
                check_range(
                    "wrinkleReduce.texturePreserve",
                    *texture_preserve,
                    0.0,
                    100.0,
                )?;
                check_range("wrinkleReduce.colorEven", *color_even, 0.0, 100.0)?;
            }
            Self::FaceContour { faces } => {
                if faces.len() > MAX_CONTOUR_FACES {
                    return Err(invalid(format!(
                        "faceContour.faces may contain at most {MAX_CONTOUR_FACES} entries (got {})",
                        faces.len()
                    )));
                }
                for (i, face) in faces.iter().enumerate() {
                    let ctx = format!("faceContour.faces[{i}]");
                    if face.id.trim().is_empty() {
                        return Err(invalid(format!("{ctx}.id must not be empty")));
                    }
                    for (name, pt) in face.anchors.named_points() {
                        check_range(&format!("{ctx}.anchors.{name}[0]"), pt[0], -0.25, 1.25)?;
                        check_range(&format!("{ctx}.anchors.{name}[1]"), pt[1], -0.25, 1.25)?;
                    }
                    check_range(
                        &format!("{ctx}.anchors.faceWidth"),
                        face.anchors.face_width,
                        0.02,
                        2.0,
                    )?;
                    check_range(
                        &format!("{ctx}.anchors.rollRad"),
                        face.anchors.roll_rad,
                        -std::f32::consts::PI - 1e-4,
                        std::f32::consts::PI + 1e-4,
                    )?;
                    for (name, val) in face.sliders.named_values() {
                        check_range(&format!("{ctx}.sliders.{name}"), val, -100.0, 100.0)?;
                    }
                }
            }
            Self::PortraitBokeh(p) => {
                check_range("portraitBokeh.blur", p.blur, 0.0, 100.0)?;
                check_range("portraitBokeh.radius", p.radius, 0.5, 8.0)?;
                check_range("portraitBokeh.bgExposure", p.bg_exposure, -2.0, 1.0)?;
                check_range("portraitBokeh.bgSaturation", p.bg_saturation, -100.0, 100.0)?;
                check_range("portraitBokeh.edgeFeather", p.edge_feather, 0.0, 1.0)?;
                if !(super::bokeh::MIN_MATTE_SIDE..=super::bokeh::MAX_MATTE_SIDE)
                    .contains(&p.matte.w)
                    || !(super::bokeh::MIN_MATTE_SIDE..=super::bokeh::MAX_MATTE_SIDE)
                        .contains(&p.matte.h)
                    || p.matte.alpha.len() != (p.matte.w as usize) * (p.matte.h as usize)
                    || p.matte.alpha.len() > super::bokeh::MAX_MATTE_BYTES
                {
                    return Err(invalid("portraitBokeh.matte dimensions or payload invalid"));
                }
            }
            Self::Masked {
                retouch_role,
                opacity,
                mask,
                ops,
                ..
            } => {
                if let Some(rr) = retouch_role
                    && (rr.trim().is_empty()
                        || rr.chars().count() > 40
                        || rr.chars().any(char::is_control))
                {
                    return Err(invalid(
                        "masked.retouchRole must be 1..=40 printable characters",
                    ));
                }
                check_range("masked.opacity", *opacity, 0.0, 100.0)?;
                validate_mask_definition(mask)?;
                if ops.len() > MAX_MASK_SUB_OPS {
                    return Err(invalid(format!(
                        "masked.ops may contain at most {MAX_MASK_SUB_OPS} entries (got {})",
                        ops.len()
                    )));
                }
                for (i, sub) in ops.iter().enumerate() {
                    if sub.id.trim().is_empty() {
                        return Err(invalid(format!("masked.ops[{i}].id must not be empty")));
                    }
                    if !sub.kind.is_allowed_in_mask() {
                        return Err(invalid(format!(
                            "masked.ops[{i}]: op {:?} is not allowed inside a mask",
                            sub.kind.op_name()
                        )));
                    }
                    sub.kind.validate()?;
                }
            }
            Self::Unknown(_) => {}
        }
        Ok(())
    }

    /// Serializes a known op into canonical hash JSON (normalizing `-0.0` to `0.0` and omitting
    /// UI-only metadata such as `role`, `label`, `shape.id`, `subOp.id`).
    /// Returns `None` for unknown ops or inactive `masked` ops (Design 009 §3.3).
    fn canonical_hash_value(&self) -> Option<Value> {
        let z = |v: f32| if v == 0.0 { 0.0 } else { v };
        let z_pts = |pts: &Option<Vec<[f32; 2]>>| -> Option<Vec<[f32; 2]>> {
            pts.as_ref()
                .map(|v| v.iter().map(|&[x, y]| [z(x), z(y)]).collect())
        };
        let obj = match self {
            Self::WhiteBalance { temperature, tint } => serde_json::json!({
                "op": "whiteBalance",
                "params": { "temperature": z(*temperature), "tint": z(*tint) }
            }),
            Self::Exposure { ev } => serde_json::json!({
                "op": "exposure",
                "params": { "ev": z(*ev) }
            }),
            Self::Brightness { value } => serde_json::json!({
                "op": "brightness",
                "params": { "value": z(*value) }
            }),
            Self::Contrast { value } => serde_json::json!({
                "op": "contrast",
                "params": { "value": z(*value) }
            }),
            Self::Highlights { value } => serde_json::json!({
                "op": "highlights",
                "params": { "value": z(*value) }
            }),
            Self::Shadows { value } => serde_json::json!({
                "op": "shadows",
                "params": { "value": z(*value) }
            }),
            Self::Whites { value } => serde_json::json!({
                "op": "whites",
                "params": { "value": z(*value) }
            }),
            Self::Blacks { value } => serde_json::json!({
                "op": "blacks",
                "params": { "value": z(*value) }
            }),
            Self::Curves {
                master,
                red,
                green,
                blue,
            } => {
                let mut params = Map::new();
                if let Some(m) = z_pts(master) {
                    params.insert("master".into(), serde_json::to_value(m).ok()?);
                }
                if let Some(r) = z_pts(red) {
                    params.insert("red".into(), serde_json::to_value(r).ok()?);
                }
                if let Some(g) = z_pts(green) {
                    params.insert("green".into(), serde_json::to_value(g).ok()?);
                }
                if let Some(b) = z_pts(blue) {
                    params.insert("blue".into(), serde_json::to_value(b).ok()?);
                }
                serde_json::json!({ "op": "curves", "params": Value::Object(params) })
            }
            Self::Saturation { value } => serde_json::json!({
                "op": "saturation",
                "params": { "value": z(*value) }
            }),
            Self::Vibrance { value } => serde_json::json!({
                "op": "vibrance",
                "params": { "value": z(*value) }
            }),
            Self::Monochrome { red, green, blue } => serde_json::json!({
                "op": "monochrome",
                "params": { "red": z(*red), "green": z(*green), "blue": z(*blue) }
            }),
            Self::Neutralize {
                yellow_reduce,
                red_reduce,
                floor_b,
                warmth_preserve,
                lift,
            } => serde_json::json!({
                "op": "neutralize",
                "params": {
                    "yellowReduce": z(*yellow_reduce),
                    "redReduce": z(*red_reduce),
                    "floorB": z(*floor_b),
                    "warmthPreserve": z(*warmth_preserve),
                    "lift": z(*lift)
                }
            }),
            Self::ColorGrading {
                shadows,
                midtones,
                highlights,
                balance,
                blending,
            } => {
                if shadows.is_neutral() && midtones.is_neutral() && highlights.is_neutral() {
                    return None;
                }
                let z_zone = |zone: &ColorGradeZone| {
                    serde_json::json!({
                        "hue": z(zone.hue),
                        "sat": z(zone.sat),
                        "lum": z(zone.lum),
                    })
                };
                serde_json::json!({
                    "op": "colorGrading",
                    "params": {
                        "shadows": z_zone(shadows),
                        "midtones": z_zone(midtones),
                        "highlights": z_zone(highlights),
                        "balance": z(*balance),
                        "blending": z(*blending),
                    }
                })
            }
            Self::Rotate { degrees } => serde_json::json!({
                "op": "rotate",
                "params": { "degrees": degrees }
            }),
            Self::Flip {
                horizontal,
                vertical,
            } => serde_json::json!({
                "op": "flip",
                "params": { "horizontal": horizontal, "vertical": vertical }
            }),
            Self::Crop {
                x,
                y,
                width,
                height,
                angle,
                aspect,
            } => {
                let mut params = Map::new();
                params.insert("x".into(), serde_json::to_value(z(*x)).ok()?);
                params.insert("y".into(), serde_json::to_value(z(*y)).ok()?);
                params.insert("width".into(), serde_json::to_value(z(*width)).ok()?);
                params.insert("height".into(), serde_json::to_value(z(*height)).ok()?);
                params.insert("angle".into(), serde_json::to_value(z(*angle)).ok()?);
                if let Some(a) = aspect {
                    params.insert("aspect".into(), Value::String(a.as_str().into()));
                }
                serde_json::json!({ "op": "crop", "params": Value::Object(params) })
            }
            Self::Sharpen { amount, radius } => serde_json::json!({
                "op": "sharpen",
                "params": { "amount": z(*amount), "radius": z(*radius) }
            }),
            Self::SpotHeal { spots } => {
                let active: Vec<Value> = spots
                    .iter()
                    .filter(|s| s.enabled && s.opacity > 0.0)
                    .map(|s| {
                        serde_json::json!({
                            "mode": s.mode.as_str(),
                            "target": [z(s.target[0]), z(s.target[1])],
                            "source": [z(s.source[0]), z(s.source[1])],
                            "radius": z(s.radius),
                            "feather": z(s.feather),
                            "opacity": z(s.opacity),
                        })
                    })
                    .collect();
                if active.is_empty() {
                    return None;
                }
                serde_json::json!({
                    "op": "spotHeal",
                    "params": { "spots": active }
                })
            }
            Self::LineHeal { strokes } => {
                let active: Vec<Value> = strokes
                    .iter()
                    .filter(|s| s.enabled && s.opacity > 0.0 && s.points.len() >= 2)
                    .map(|s| {
                        let pts: Vec<[f32; 2]> =
                            s.points.iter().map(|&[x, y]| [z(x), z(y)]).collect();
                        serde_json::json!({
                            "mode": s.mode.as_str(),
                            "points": pts,
                            "offset": [z(s.offset[0]), z(s.offset[1])],
                            "width": z(s.width),
                            "feather": z(s.feather),
                            "opacity": z(s.opacity),
                        })
                    })
                    .collect();
                if active.is_empty() {
                    return None;
                }
                serde_json::json!({
                    "op": "lineHeal",
                    "params": { "strokes": active }
                })
            }
            Self::SkinTone {
                uniformity,
                redness_reduce,
                target_hue_rad,
                target_chroma,
                hue_shift,
                protect_lips,
            } => {
                if *uniformity == 0.0 && *redness_reduce == 0.0 {
                    return None;
                }
                serde_json::json!({
                    "op": "skinTone",
                    "params": {
                        "uniformity": z(*uniformity),
                        "rednessReduce": z(*redness_reduce),
                        "targetHueRad": z(*target_hue_rad),
                        "targetChroma": z(*target_chroma),
                        "hueShift": z(*hue_shift),
                        "protectLips": protect_lips,
                    }
                })
            }
            Self::SkinSmooth {
                smoothness,
                texture_preserve,
                color_evenness,
                shine_reduce,
                radius,
                edge_protect,
            } => {
                if *smoothness == 0.0 && *color_evenness == 0.0 && *shine_reduce == 0.0 {
                    return None;
                }
                serde_json::json!({
                    "op": "skinSmooth",
                    "params": {
                        "smoothness": z(*smoothness),
                        "texturePreserve": z(*texture_preserve),
                        "colorEvenness": z(*color_evenness),
                        "shineReduce": z(*shine_reduce),
                        "radius": z(*radius),
                        "edgeProtect": z(*edge_protect),
                    }
                })
            }
            Self::WrinkleReduce {
                strength,
                radius,
                depth_protect,
                texture_preserve,
                color_even,
            } => {
                if *strength == 0.0 {
                    return None;
                }
                serde_json::json!({
                    "op": "wrinkleReduce",
                    "params": {
                        "strength": z(*strength),
                        "radius": z(*radius),
                        "depthProtect": z(*depth_protect),
                        "texturePreserve": z(*texture_preserve),
                        "colorEven": z(*color_even),
                    }
                })
            }
            Self::FaceContour { faces } => {
                let active: Vec<Value> = faces
                    .iter()
                    .filter(|f| f.is_active())
                    .map(|f| {
                        let mut a_map = Map::new();
                        for (name, pt) in f.anchors.named_points() {
                            a_map.insert(name.into(), serde_json::json!([z(pt[0]), z(pt[1])]));
                        }
                        a_map.insert(
                            "faceWidth".into(),
                            serde_json::to_value(z(f.anchors.face_width)).unwrap_or(Value::Null),
                        );
                        a_map.insert(
                            "rollRad".into(),
                            serde_json::to_value(z(f.anchors.roll_rad)).unwrap_or(Value::Null),
                        );
                        let mut s_map = Map::new();
                        for (name, val) in f.sliders.named_values() {
                            if val.abs() >= 1e-4 {
                                s_map.insert(
                                    name.into(),
                                    serde_json::to_value(z(val)).unwrap_or(Value::Null),
                                );
                            }
                        }
                        serde_json::json!({
                            "anchors": Value::Object(a_map),
                            "sliders": Value::Object(s_map),
                        })
                    })
                    .collect();
                if active.is_empty() {
                    return None;
                }
                serde_json::json!({
                    "op": "faceContour",
                    "params": { "faces": active }
                })
            }
            Self::PortraitBokeh(p) => {
                if !p.is_active() {
                    return None;
                }
                serde_json::json!({
                    "op": "portraitBokeh",
                    "params": {
                        "blur": z(p.blur),
                        "radius": z(p.radius),
                        "bgExposure": z(p.bg_exposure),
                        "bgSaturation": z(p.bg_saturation),
                        "edgeFeather": z(p.edge_feather),
                        "matte": {
                            "w": p.matte.w,
                            "h": p.matte.h,
                            "alpha": p.matte.to_base64(),
                        }
                    }
                })
            }
            Self::Masked {
                opacity,
                invert,
                mask,
                ops,
                ..
            } => {
                if *opacity <= 0.0 {
                    return None;
                }
                if !mask.has_active_shape() && !mask.has_active_range() {
                    return None;
                }
                let active_sub_values: Vec<Value> = ops
                    .iter()
                    .filter(|sub| sub.enabled && sub.kind.is_known())
                    .filter_map(|sub| sub.kind.canonical_hash_value())
                    .collect();
                if active_sub_values.is_empty() {
                    return None;
                }
                let shapes: Vec<Value> = mask
                    .shapes
                    .iter()
                    .filter(|s| s.enabled)
                    .map(|s| canonical_shape_value(s, z))
                    .collect();
                let mut mask_obj = Map::new();
                mask_obj.insert("shapes".into(), Value::Array(shapes));
                if let Some(r) = mask.range.as_ref().filter(|r| r.is_active()) {
                    mask_obj.insert("range".into(), canonical_range_value(r, z));
                }
                serde_json::json!({
                    "op": "masked",
                    "params": {
                        "opacity": z(*opacity),
                        "invert": invert,
                        "mask": Value::Object(mask_obj),
                        "ops": active_sub_values,
                    }
                })
            }
            Self::Unknown(_) => return None,
        };
        Some(obj)
    }
}

/// Returns `true` if `name` is one of the 18 operations implemented by this engine.
pub fn is_known_op(name: &str) -> bool {
    matches!(
        name,
        "whiteBalance"
            | "exposure"
            | "brightness"
            | "contrast"
            | "highlights"
            | "shadows"
            | "whites"
            | "blacks"
            | "curves"
            | "saturation"
            | "vibrance"
            | "monochrome"
            | "neutralize"
            | "colorGrading"
            | "rotate"
            | "flip"
            | "crop"
            | "sharpen"
            | "spotHeal"
            | "lineHeal"
            | "skinTone"
            | "skinSmooth"
            | "wrinkleReduce"
            | "faceContour"
            | "portraitBokeh"
            | "masked"
    )
}

/// Strictly parses and validates a single [`sidecar::EditOp`].
/// Unknown `op` names succeed as [`TypedOp::Unknown`]; invalid params on known ops fail with
/// [`FsErrorCode::InvalidSidecar`].
pub fn parse_op(raw: &sidecar::EditOp) -> Result<ParsedOp, FsError> {
    if raw.id.trim().is_empty() {
        return Err(invalid("edit op id must not be empty"));
    }
    if raw.op.trim().is_empty() {
        return Err(invalid("edit op name must not be empty"));
    }
    if !is_known_op(&raw.op) {
        return Ok(ParsedOp {
            id: raw.id.clone(),
            enabled: raw.enabled,
            label: raw.label.clone(),
            kind: TypedOp::Unknown(raw.clone()),
        });
    }

    let obj = raw
        .params
        .as_object()
        .ok_or_else(|| invalid(format!("{}: params must be a JSON object", raw.op)))?;

    let kind = match raw.op.as_str() {
        "whiteBalance" => TypedOp::WhiteBalance {
            temperature: req_f32(obj, "whiteBalance", "temperature")?,
            tint: req_f32(obj, "whiteBalance", "tint")?,
        },
        "exposure" => TypedOp::Exposure {
            ev: req_f32(obj, "exposure", "ev")?,
        },
        "brightness" => TypedOp::Brightness {
            value: req_f32(obj, "brightness", "value")?,
        },
        "contrast" => TypedOp::Contrast {
            value: req_f32(obj, "contrast", "value")?,
        },
        "highlights" => TypedOp::Highlights {
            value: req_f32(obj, "highlights", "value")?,
        },
        "shadows" => TypedOp::Shadows {
            value: req_f32(obj, "shadows", "value")?,
        },
        "whites" => TypedOp::Whites {
            value: req_f32(obj, "whites", "value")?,
        },
        "blacks" => TypedOp::Blacks {
            value: req_f32(obj, "blacks", "value")?,
        },
        "curves" => TypedOp::Curves {
            master: opt_curve(obj, "master")?,
            red: opt_curve(obj, "red")?,
            green: opt_curve(obj, "green")?,
            blue: opt_curve(obj, "blue")?,
        },
        "saturation" => TypedOp::Saturation {
            value: req_f32(obj, "saturation", "value")?,
        },
        "vibrance" => TypedOp::Vibrance {
            value: req_f32(obj, "vibrance", "value")?,
        },
        "monochrome" => TypedOp::Monochrome {
            red: opt_f32(obj, "monochrome", "red", DEFAULT_MONO_RED)?,
            green: opt_f32(obj, "monochrome", "green", DEFAULT_MONO_GREEN)?,
            blue: opt_f32(obj, "monochrome", "blue", DEFAULT_MONO_BLUE)?,
        },
        "neutralize" => TypedOp::Neutralize {
            yellow_reduce: opt_f32(obj, "neutralize", "yellowReduce", 0.0)?,
            red_reduce: opt_f32(obj, "neutralize", "redReduce", 0.0)?,
            floor_b: opt_f32(obj, "neutralize", "floorB", 0.0)?,
            warmth_preserve: opt_f32(
                obj,
                "neutralize",
                "warmthPreserve",
                DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
            )?,
            lift: opt_f32(obj, "neutralize", "lift", 0.0)?,
        },
        "colorGrading" => TypedOp::ColorGrading {
            shadows: opt_color_grade_zone(obj, "shadows")?,
            midtones: opt_color_grade_zone(obj, "midtones")?,
            highlights: opt_color_grade_zone(obj, "highlights")?,
            balance: opt_f32(obj, "colorGrading", "balance", 0.0)?,
            blending: opt_f32(
                obj,
                "colorGrading",
                "blending",
                DEFAULT_COLOR_GRADING_BLENDING,
            )?,
        },
        "rotate" => TypedOp::Rotate {
            degrees: req_rotate_degrees(obj)?,
        },
        "flip" => TypedOp::Flip {
            horizontal: req_bool(obj, "flip", "horizontal")?,
            vertical: req_bool(obj, "flip", "vertical")?,
        },
        "crop" => TypedOp::Crop {
            x: req_f32(obj, "crop", "x")?,
            y: req_f32(obj, "crop", "y")?,
            width: req_f32(obj, "crop", "width")?,
            height: req_f32(obj, "crop", "height")?,
            angle: opt_f32(obj, "crop", "angle", 0.0)?,
            aspect: opt_aspect(obj)?,
        },
        "sharpen" => TypedOp::Sharpen {
            amount: req_f32(obj, "sharpen", "amount")?,
            radius: req_f32(obj, "sharpen", "radius")?,
        },
        "spotHeal" => parse_spot_heal_params(obj)?,
        "lineHeal" => parse_line_heal_params(obj)?,
        "skinTone" => TypedOp::SkinTone {
            uniformity: opt_f32(obj, "skinTone", "uniformity", 0.0)?,
            redness_reduce: opt_f32(obj, "skinTone", "rednessReduce", 0.0)?,
            target_hue_rad: opt_f32(
                obj,
                "skinTone",
                "targetHueRad",
                DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
            )?,
            target_chroma: opt_f32(
                obj,
                "skinTone",
                "targetChroma",
                DEFAULT_SKIN_TONE_TARGET_CHROMA,
            )?,
            hue_shift: opt_f32(obj, "skinTone", "hueShift", 0.0)?,
            protect_lips: opt_bool(obj, "skinTone", "protectLips", true)?,
        },
        "skinSmooth" => TypedOp::SkinSmooth {
            smoothness: opt_f32(obj, "skinSmooth", "smoothness", 0.0)?,
            texture_preserve: opt_f32(
                obj,
                "skinSmooth",
                "texturePreserve",
                DEFAULT_SKIN_TEXTURE_PRESERVE,
            )?,
            color_evenness: opt_f32(obj, "skinSmooth", "colorEvenness", 0.0)?,
            shine_reduce: opt_f32(obj, "skinSmooth", "shineReduce", 0.0)?,
            radius: opt_f32(obj, "skinSmooth", "radius", DEFAULT_SKIN_RADIUS)?,
            edge_protect: opt_f32(obj, "skinSmooth", "edgeProtect", DEFAULT_SKIN_EDGE_PROTECT)?,
        },
        "wrinkleReduce" => TypedOp::WrinkleReduce {
            strength: opt_f32(obj, "wrinkleReduce", "strength", 0.0)?,
            radius: opt_f32(obj, "wrinkleReduce", "radius", DEFAULT_WRINKLE_RADIUS)?,
            depth_protect: opt_f32(
                obj,
                "wrinkleReduce",
                "depthProtect",
                DEFAULT_WRINKLE_DEPTH_PROTECT,
            )?,
            texture_preserve: opt_f32(
                obj,
                "wrinkleReduce",
                "texturePreserve",
                DEFAULT_WRINKLE_TEXTURE_PRESERVE,
            )?,
            color_even: opt_f32(
                obj,
                "wrinkleReduce",
                "colorEven",
                DEFAULT_WRINKLE_COLOR_EVEN,
            )?,
        },
        "faceContour" => parse_face_contour_params(obj)?,
        "portraitBokeh" => parse_portrait_bokeh_params(obj)?,
        "masked" => parse_masked_params(obj)?,
        _ => unreachable!("is_known_op matched all known operations"),
    };

    kind.validate()?;

    Ok(ParsedOp {
        id: raw.id.clone(),
        enabled: raw.enabled,
        label: raw.label.clone(),
        kind,
    })
}

/// Strictly parses and validates a slice of [`sidecar::EditOp`]s in order.
pub fn parse_ops(raw: &[sidecar::EditOp]) -> Result<Vec<ParsedOp>, FsError> {
    raw.iter().map(parse_op).collect()
}

/// Extracts the active (`enabled == true`), known [`TypedOp`]s in exact execution order.
pub fn active_known_ops(parsed: &[ParsedOp]) -> Vec<TypedOp> {
    parsed
        .iter()
        .filter(|p| p.enabled && p.kind.is_known())
        .map(|p| p.kind.clone())
        .collect()
}

/// Computes the canonical edit hash: first 12 lowercase hex characters of SHA-256 over all active
/// (`enabled == true`) **known** ops in exact array order.
///
/// Returns `None` if there are no active known ops (empty list, all disabled, or only unknown
/// ops), ensuring unedited or purely-disabled recipes incur zero cache entries (`A55`).
pub fn known_edit_hash(ops: &[sidecar::EditOp]) -> Option<String> {
    let mut canonical: Vec<Value> = Vec::new();
    for raw in ops {
        if !raw.enabled || !is_known_op(&raw.op) {
            continue;
        }
        match parse_op(raw) {
            Ok(parsed) => {
                if let Some(val) = parsed.kind.canonical_hash_value() {
                    canonical.push(val);
                }
            }
            Err(_) => {
                canonical.push(serde_json::json!({
                    "op": raw.op,
                    "params": raw.params,
                }));
            }
        }
    }
    if canonical.is_empty() {
        return None;
    }
    let bytes = serde_json::to_vec(&canonical).ok()?;
    let digest = Sha256::digest(&bytes);
    let mut out = String::with_capacity(12);
    for b in &digest[..6] {
        let _ = write!(&mut out, "{b:02x}");
    }
    Some(out)
}

fn invalid(msg: impl Into<String>) -> FsError {
    FsError::new(FsErrorCode::InvalidSidecar, msg, None)
}

fn check_range(field: &str, v: f32, min: f32, max: f32) -> Result<(), FsError> {
    if !v.is_finite() || v < min || v > max {
        return Err(invalid(format!(
            "{field} must be finite in [{min}, {max}] (got {v})"
        )));
    }
    Ok(())
}

fn validate_curve_points(field: &str, points: &[[f32; 2]]) -> Result<(), FsError> {
    if !(MIN_CURVE_POINTS..=MAX_CURVE_POINTS).contains(&points.len()) {
        return Err(invalid(format!(
            "{field} must have between {MIN_CURVE_POINTS} and {MAX_CURVE_POINTS} points (got {})",
            points.len()
        )));
    }
    let mut prev_x: Option<f32> = None;
    for (i, &[x, y]) in points.iter().enumerate() {
        if !x.is_finite() || !(0.0..=1.0).contains(&x) {
            return Err(invalid(format!(
                "{field}[{i}].x must be finite in [0, 1] (got {x})"
            )));
        }
        if !y.is_finite() || !(0.0..=1.0).contains(&y) {
            return Err(invalid(format!(
                "{field}[{i}].y must be finite in [0, 1] (got {y})"
            )));
        }
        if let Some(px) = prev_x
            && x <= px
        {
            return Err(invalid(format!(
                "{field}[{i}].x ({x}) must be strictly greater than previous x ({px})"
            )));
        }
        prev_x = Some(x);
    }
    Ok(())
}

fn value_as_f32(v: &Value, op: &str, field: &str) -> Result<f32, FsError> {
    let f = v
        .as_f64()
        .ok_or_else(|| invalid(format!("{op}.{field} must be a number")))?;
    let out = f as f32;
    if !out.is_finite() {
        return Err(invalid(format!("{op}.{field} must be finite")));
    }
    Ok(out)
}

fn req_f32(obj: &Map<String, Value>, op: &str, field: &str) -> Result<f32, FsError> {
    let v = obj
        .get(field)
        .ok_or_else(|| invalid(format!("{op}.{field} is required")))?;
    value_as_f32(v, op, field)
}

fn opt_f32(obj: &Map<String, Value>, op: &str, field: &str, default: f32) -> Result<f32, FsError> {
    match obj.get(field) {
        None => Ok(default),
        Some(v) => value_as_f32(v, op, field),
    }
}

fn req_bool(obj: &Map<String, Value>, op: &str, field: &str) -> Result<bool, FsError> {
    let v = obj
        .get(field)
        .ok_or_else(|| invalid(format!("{op}.{field} is required")))?;
    v.as_bool()
        .ok_or_else(|| invalid(format!("{op}.{field} must be a boolean")))
}

fn req_rotate_degrees(obj: &Map<String, Value>) -> Result<u16, FsError> {
    let v = obj
        .get("degrees")
        .ok_or_else(|| invalid("rotate.degrees is required"))?;
    let Some(n) = v.as_u64() else {
        return Err(invalid(
            "rotate.degrees must be an integer (90, 180, or 270)",
        ));
    };
    u16::try_from(n).map_err(|_| invalid("rotate.degrees out of range"))
}

fn opt_aspect(obj: &Map<String, Value>) -> Result<Option<CropAspect>, FsError> {
    match obj.get("aspect") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => CropAspect::parse(s)
            .map(Some)
            .ok_or_else(|| invalid(format!("crop.aspect has unknown value {s:?}"))),
        Some(_) => Err(invalid("crop.aspect must be a string or null")),
    }
}

fn opt_curve(obj: &Map<String, Value>, field: &str) -> Result<Option<Vec<[f32; 2]>>, FsError> {
    let Some(v) = obj.get(field) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    let arr = v
        .as_array()
        .ok_or_else(|| invalid(format!("curves.{field} must be an array of [x, y] pairs")))?;
    let mut points = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let pair = item
            .as_array()
            .filter(|a| a.len() == 2)
            .ok_or_else(|| invalid(format!("curves.{field}[{i}] must be a [x, y] array")))?;
        let x = value_as_f32(&pair[0], "curves", field)?;
        let y = value_as_f32(&pair[1], "curves", field)?;
        points.push([x, y]);
    }
    Ok(Some(points))
}

fn opt_bool(
    obj: &Map<String, Value>,
    op: &str,
    field: &str,
    default: bool,
) -> Result<bool, FsError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid(format!("{op}.{field} must be a boolean"))),
    }
}

fn opt_color_grade_zone(obj: &Map<String, Value>, field: &str) -> Result<ColorGradeZone, FsError> {
    let Some(v) = obj.get(field) else {
        return Ok(ColorGradeZone::default());
    };
    if v.is_null() {
        return Ok(ColorGradeZone::default());
    }
    let zobj = v
        .as_object()
        .ok_or_else(|| invalid(format!("colorGrading.{field} must be an object")))?;
    let ctx = format!("colorGrading.{field}");
    Ok(ColorGradeZone {
        hue: opt_f32(zobj, &ctx, "hue", 0.0)?,
        sat: opt_f32(zobj, &ctx, "sat", 0.0)?,
        lum: opt_f32(zobj, &ctx, "lum", 0.0)?,
    })
}

fn opt_mask_role(obj: &Map<String, Value>) -> Result<Option<MaskRole>, FsError> {
    match obj.get("role") {
        None | Some(Value::Null) => Ok(None),
        // Forward-compatible: unknown future role strings degrade cleanly to `Custom` (A77).
        Some(Value::String(s)) => Ok(Some(MaskRole::parse(s).unwrap_or(MaskRole::Custom))),
        Some(_) => Err(invalid("masked.role must be a string or null")),
    }
}

fn parse_face_contour_params(obj: &Map<String, Value>) -> Result<TypedOp, FsError> {
    let raw_faces = obj
        .get("faces")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("faceContour.faces must be an array"))?;
    let mut faces = Vec::with_capacity(raw_faces.len());
    for (i, item) in raw_faces.iter().enumerate() {
        let ctx = format!("faceContour.faces[{i}]");
        let f_obj = item
            .as_object()
            .ok_or_else(|| invalid(format!("{ctx} must be an object")))?;
        let id = f_obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid(format!("{ctx}.id is required")))?
            .to_owned();
        let enabled = opt_bool(f_obj, &ctx, "enabled", true)?;
        let a_ctx = format!("{ctx}.anchors");
        let a_obj = f_obj
            .get("anchors")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid(format!("{a_ctx} must be an object")))?;

        let pt = |field: &str| -> Result<[f32; 2], FsError> {
            let pair = a_obj
                .get(field)
                .and_then(Value::as_array)
                .filter(|a| a.len() == 2)
                .ok_or_else(|| invalid(format!("{a_ctx}.{field} must be a [x, y] array")))?;
            Ok([
                value_as_f32(&pair[0], &a_ctx, field)?,
                value_as_f32(&pair[1], &a_ctx, field)?,
            ])
        };

        let anchors = FaceContourAnchors {
            forehead_top: pt("foreheadTop")?,
            chin_tip: pt("chinTip")?,
            jaw_left: pt("jawLeft")?,
            jaw_right: pt("jawRight")?,
            cheek_left: pt("cheekLeft")?,
            cheek_right: pt("cheekRight")?,
            eye_left: pt("eyeLeft")?,
            eye_right: pt("eyeRight")?,
            eye_left_outer: pt("eyeLeftOuter")?,
            eye_right_outer: pt("eyeRightOuter")?,
            nose_bridge: pt("noseBridge")?,
            nose_tip: pt("noseTip")?,
            nose_left: pt("noseLeft")?,
            nose_right: pt("noseRight")?,
            mouth_left: pt("mouthLeft")?,
            mouth_right: pt("mouthRight")?,
            face_width: req_f32(a_obj, &a_ctx, "faceWidth")?,
            roll_rad: opt_f32(a_obj, &a_ctx, "rollRad", 0.0)?,
        };

        let s_ctx = format!("{ctx}.sliders");
        let empty_sliders = Map::new();
        let s_obj = match f_obj.get("sliders") {
            None | Some(Value::Null) => &empty_sliders,
            Some(Value::Object(m)) => m,
            Some(_) => return Err(invalid(format!("{s_ctx} must be an object"))),
        };
        let sliders = FaceContourSliders {
            jaw_slim: opt_f32(s_obj, &s_ctx, "jawSlim", 0.0)?,
            cheek_width: opt_f32(s_obj, &s_ctx, "cheekWidth", 0.0)?,
            chin_length: opt_f32(s_obj, &s_ctx, "chinLength", 0.0)?,
            chin_width: opt_f32(s_obj, &s_ctx, "chinWidth", 0.0)?,
            forehead_height: opt_f32(s_obj, &s_ctx, "foreheadHeight", 0.0)?,
            eye_size: opt_f32(s_obj, &s_ctx, "eyeSize", 0.0)?,
            eye_spacing: opt_f32(s_obj, &s_ctx, "eyeSpacing", 0.0)?,
            eye_tilt: opt_f32(s_obj, &s_ctx, "eyeTilt", 0.0)?,
            nose_width: opt_f32(s_obj, &s_ctx, "noseWidth", 0.0)?,
            nose_bridge: opt_f32(s_obj, &s_ctx, "noseBridge", 0.0)?,
            nose_lift: opt_f32(s_obj, &s_ctx, "noseLift", 0.0)?,
            mouth_width: opt_f32(s_obj, &s_ctx, "mouthWidth", 0.0)?,
            lip_fullness: opt_f32(s_obj, &s_ctx, "lipFullness", 0.0)?,
            smile: opt_f32(s_obj, &s_ctx, "smile", 0.0)?,
        };

        faces.push(FaceContourFace {
            id,
            enabled,
            anchors,
            sliders,
        });
    }
    Ok(TypedOp::FaceContour { faces })
}

fn parse_portrait_bokeh_params(obj: &Map<String, Value>) -> Result<TypedOp, FsError> {
    let blur = opt_f32(obj, "portraitBokeh", "blur", 0.0)?;
    let radius = opt_f32(obj, "portraitBokeh", "radius", DEFAULT_BOKEH_RADIUS)?;
    let bg_exposure = opt_f32(obj, "portraitBokeh", "bgExposure", 0.0)?;
    let bg_saturation = opt_f32(obj, "portraitBokeh", "bgSaturation", 0.0)?;
    let edge_feather = opt_f32(
        obj,
        "portraitBokeh",
        "edgeFeather",
        DEFAULT_BOKEH_EDGE_FEATHER,
    )?;
    let m_obj = obj
        .get("matte")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("portraitBokeh.matte must be an object"))?;
    let w = m_obj
        .get("w")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| invalid("portraitBokeh.matte.w must be an integer"))?;
    let h = m_obj
        .get("h")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| invalid("portraitBokeh.matte.h must be an integer"))?;
    let alpha_b64 = m_obj
        .get("alpha")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("portraitBokeh.matte.alpha must be a base64 string"))?;
    let matte = BokehMatte::from_base64(w, h, alpha_b64).map_err(invalid)?;
    Ok(TypedOp::PortraitBokeh(PortraitBokehParams {
        blur,
        radius,
        bg_exposure,
        bg_saturation,
        edge_feather,
        matte,
    }))
}

fn opt_retouch_role(obj: &Map<String, Value>) -> Result<Option<String>, FsError> {
    match obj.get("retouchRole") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(invalid("masked.retouchRole must be a string or null")),
    }
}

fn parse_points_array(
    obj: &Map<String, Value>,
    context: &str,
    field: &str,
) -> Result<Vec<[f32; 2]>, FsError> {
    let v = obj
        .get(field)
        .ok_or_else(|| invalid(format!("{context}.{field} is required")))?;
    let arr = v.as_array().ok_or_else(|| {
        invalid(format!(
            "{context}.{field} must be an array of [x, y] pairs"
        ))
    })?;
    let mut points = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let pair = item
            .as_array()
            .filter(|a| a.len() == 2)
            .ok_or_else(|| invalid(format!("{context}.{field}[{i}] must be a [x, y] array")))?;
        let x = value_as_f32(&pair[0], context, field)?;
        let y = value_as_f32(&pair[1], context, field)?;
        points.push([x, y]);
    }
    Ok(points)
}

fn parse_mask_shape(val: &Value, index: usize) -> Result<MaskShape, FsError> {
    let ctx = format!("masked.mask.shapes[{index}]");
    let obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} must be an object")))?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{ctx}.id is required")))?
        .to_owned();
    let enabled = opt_bool(obj, &ctx, "enabled", true)?;
    let mode = match obj.get("mode") {
        None | Some(Value::Null) => MaskCombineMode::Add,
        Some(Value::String(s)) => MaskCombineMode::parse(s)
            .ok_or_else(|| invalid(format!("{ctx}.mode has unknown value {s:?}")))?,
        Some(_) => return Err(invalid(format!("{ctx}.mode must be a string"))),
    };
    let strength = opt_f32(obj, &ctx, "strength", 1.0)?;
    let kind_name = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{ctx}.kind is required")))?;

    let kind = match kind_name {
        "polygon" => MaskShapeKind::Polygon {
            points: parse_points_array(obj, &ctx, "points")?,
            feather: opt_f32(obj, &ctx, "feather", DEFAULT_POLYGON_FEATHER)?,
        },
        "brush" => MaskShapeKind::Brush {
            points: parse_points_array(obj, &ctx, "points")?,
            radius: req_f32(obj, &ctx, "radius")?,
            softness: opt_f32(obj, &ctx, "softness", DEFAULT_BRUSH_SOFTNESS)?,
            auto_mask: parse_brush_auto_mask(obj, &ctx)?,
        },
        "radial" => MaskShapeKind::Radial {
            cx: req_f32(obj, &ctx, "cx")?,
            cy: req_f32(obj, &ctx, "cy")?,
            rx: req_f32(obj, &ctx, "rx")?,
            ry: req_f32(obj, &ctx, "ry")?,
            angle: opt_f32(obj, &ctx, "angle", 0.0)?,
            feather: opt_f32(obj, &ctx, "feather", DEFAULT_RADIAL_FEATHER)?,
        },
        "linear" => MaskShapeKind::Linear {
            x0: req_f32(obj, &ctx, "x0")?,
            y0: req_f32(obj, &ctx, "y0")?,
            x1: req_f32(obj, &ctx, "x1")?,
            y1: req_f32(obj, &ctx, "y1")?,
        },
        other => return Err(invalid(format!("{ctx}.kind has unknown value {other:?}"))),
    };

    Ok(MaskShape {
        id,
        enabled,
        mode,
        strength,
        kind,
    })
}

fn parse_range_band(
    obj: &Map<String, Value>,
    axis: &str,
) -> Result<Option<OklabRangeBand>, FsError> {
    let Some(val) = obj.get(axis) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let ctx = format!("masked.mask.range.{axis}");
    let band_obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} must be an object or null")))?;
    let min = match band_obj.get("min") {
        None | Some(Value::Null) => None,
        Some(v) => Some(value_as_f32(v, &ctx, "min")?),
    };
    let max = match band_obj.get("max") {
        None | Some(Value::Null) => None,
        Some(v) => Some(value_as_f32(v, &ctx, "max")?),
    };
    let feather = opt_f32(band_obj, &ctx, "feather", DEFAULT_RANGE_FEATHER)?;
    Ok(Some(OklabRangeBand { min, max, feather }))
}

fn parse_oklab_range(obj: &Map<String, Value>) -> Result<Option<OklabRange>, FsError> {
    let Some(val) = obj.get("range") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let range_obj = val
        .as_object()
        .ok_or_else(|| invalid("masked.mask.range must be an object or null"))?;
    Ok(Some(OklabRange {
        l: parse_range_band(range_obj, "l")?,
        a: parse_range_band(range_obj, "a")?,
        b: parse_range_band(range_obj, "b")?,
    }))
}

fn parse_point2(obj: &Map<String, Value>, ctx: &str, field: &str) -> Result<[f32; 2], FsError> {
    let pair = obj
        .get(field)
        .and_then(Value::as_array)
        .filter(|a| a.len() == 2)
        .ok_or_else(|| invalid(format!("{ctx}.{field} must be a [x, y] pair")))?;
    Ok([
        value_as_f32(&pair[0], ctx, field)?,
        value_as_f32(&pair[1], ctx, field)?,
    ])
}

fn parse_spot_heal_params(obj: &Map<String, Value>) -> Result<TypedOp, FsError> {
    let arr = obj
        .get("spots")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("spotHeal.spots must be an array"))?;
    if arr.len() > MAX_SPOT_HEAL_SPOTS {
        return Err(invalid(format!(
            "spotHeal.spots may contain at most {MAX_SPOT_HEAL_SPOTS} entries (got {})",
            arr.len()
        )));
    }
    let mut spots = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let ctx = format!("spotHeal.spots[{i}]");
        let s = item
            .as_object()
            .ok_or_else(|| invalid(format!("{ctx} must be an object")))?;
        let id = s
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid(format!("{ctx}.id is required")))?
            .to_owned();
        let enabled = opt_bool(s, &ctx, "enabled", true)?;
        let mode = match s.get("mode") {
            None | Some(Value::Null) => SpotHealMode::Heal,
            Some(Value::String(m)) => SpotHealMode::parse(m)
                .ok_or_else(|| invalid(format!("{ctx}.mode has unknown value {m:?}")))?,
            Some(_) => return Err(invalid(format!("{ctx}.mode must be a string"))),
        };
        let target = parse_point2(s, &ctx, "target")?;
        let source = parse_point2(s, &ctx, "source")?;
        let radius = req_f32(s, &ctx, "radius")?;
        let feather = opt_f32(s, &ctx, "feather", DEFAULT_SPOT_FEATHER)?;
        let opacity = opt_f32(s, &ctx, "opacity", DEFAULT_SPOT_OPACITY)?;
        spots.push(SpotHealEntry {
            id,
            enabled,
            mode,
            target,
            source,
            radius,
            feather,
            opacity,
        });
    }
    Ok(TypedOp::SpotHeal { spots })
}

fn parse_brush_auto_mask(
    obj: &Map<String, Value>,
    ctx: &str,
) -> Result<Option<BrushAutoMask>, FsError> {
    let Some(val) = obj.get("autoMask") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let am_ctx = format!("{ctx}.autoMask");
    let am_obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{am_ctx} must be an object or null")))?;
    let strength = opt_f32(am_obj, &am_ctx, "strength", 0.0)?;
    let lab_arr = am_obj
        .get("refLab")
        .and_then(Value::as_array)
        .filter(|a| a.len() == 3)
        .ok_or_else(|| invalid(format!("{am_ctx}.refLab must be a [L, a, b] array")))?;
    let ref_lab = [
        value_as_f32(&lab_arr[0], &am_ctx, "refLab[0]")?,
        value_as_f32(&lab_arr[1], &am_ctx, "refLab[1]")?,
        value_as_f32(&lab_arr[2], &am_ctx, "refLab[2]")?,
    ];
    let tolerance = opt_f32(am_obj, &am_ctx, "tolerance", DEFAULT_AUTO_MASK_TOLERANCE)?;
    Ok(Some(BrushAutoMask {
        strength,
        ref_lab,
        tolerance,
    }))
}

fn parse_line_heal_params(obj: &Map<String, Value>) -> Result<TypedOp, FsError> {
    let arr = obj
        .get("strokes")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("lineHeal.strokes must be an array"))?;
    if arr.len() > MAX_LINE_HEAL_STROKES {
        return Err(invalid(format!(
            "lineHeal.strokes may contain at most {MAX_LINE_HEAL_STROKES} entries (got {})",
            arr.len()
        )));
    }
    let mut strokes = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let ctx = format!("lineHeal.strokes[{i}]");
        let s = item
            .as_object()
            .ok_or_else(|| invalid(format!("{ctx} must be an object")))?;
        let id = s
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid(format!("{ctx}.id is required")))?
            .to_owned();
        let enabled = opt_bool(s, &ctx, "enabled", true)?;
        let mode = match s.get("mode") {
            None | Some(Value::Null) => SpotHealMode::Heal,
            Some(Value::String(m)) => SpotHealMode::parse(m)
                .ok_or_else(|| invalid(format!("{ctx}.mode has unknown value {m:?}")))?,
            Some(_) => return Err(invalid(format!("{ctx}.mode must be a string"))),
        };
        let points = parse_points_array(s, &ctx, "points")?;
        let offset = parse_point2(s, &ctx, "offset")?;
        let width = req_f32(s, &ctx, "width")?;
        let feather = opt_f32(s, &ctx, "feather", DEFAULT_LINE_HEAL_FEATHER)?;
        let opacity = opt_f32(s, &ctx, "opacity", DEFAULT_LINE_HEAL_OPACITY)?;
        strokes.push(LineHealStroke {
            id,
            enabled,
            mode,
            points,
            offset,
            width,
            feather,
            opacity,
        });
    }
    Ok(TypedOp::LineHeal { strokes })
}

fn parse_masked_params(obj: &Map<String, Value>) -> Result<TypedOp, FsError> {
    let role = opt_mask_role(obj)?;
    let retouch_role = opt_retouch_role(obj)?;
    let opacity = opt_f32(obj, "masked", "opacity", 100.0)?;
    let invert = opt_bool(obj, "masked", "invert", false)?;

    let mask_obj = obj
        .get("mask")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("masked.mask must be an object"))?;
    let shapes_arr = mask_obj
        .get("shapes")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("masked.mask.shapes must be an array"))?;
    if shapes_arr.len() > MAX_MASK_SHAPES {
        return Err(invalid(format!(
            "masked.mask.shapes may contain at most {MAX_MASK_SHAPES} entries (got {})",
            shapes_arr.len()
        )));
    }
    let mut shapes = Vec::with_capacity(shapes_arr.len());
    for (i, item) in shapes_arr.iter().enumerate() {
        shapes.push(parse_mask_shape(item, i)?);
    }
    let range = parse_oklab_range(mask_obj)?;

    let ops_arr = obj
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("masked.ops must be an array"))?;
    if ops_arr.len() > MAX_MASK_SUB_OPS {
        return Err(invalid(format!(
            "masked.ops may contain at most {MAX_MASK_SUB_OPS} entries (got {})",
            ops_arr.len()
        )));
    }
    let mut sub_ops = Vec::with_capacity(ops_arr.len());
    for (i, item) in ops_arr.iter().enumerate() {
        let raw_sub: sidecar::EditOp = serde_json::from_value(item.clone())
            .map_err(|e| invalid(format!("masked.ops[{i}] invalid edit op: {e}")))?;
        let parsed = parse_op(&raw_sub)?;
        if !parsed.kind.is_allowed_in_mask() {
            return Err(invalid(format!(
                "masked.ops[{i}]: op {:?} is not allowed inside a mask",
                parsed.kind.op_name()
            )));
        }
        sub_ops.push(parsed);
    }

    Ok(TypedOp::Masked {
        role,
        retouch_role,
        opacity,
        invert,
        mask: MaskDefinition { shapes, range },
        ops: sub_ops,
    })
}

fn validate_mask_definition(mask: &MaskDefinition) -> Result<(), FsError> {
    if mask.shapes.len() > MAX_MASK_SHAPES {
        return Err(invalid(format!(
            "masked.mask.shapes may contain at most {MAX_MASK_SHAPES} entries (got {})",
            mask.shapes.len()
        )));
    }
    for (i, shape) in mask.shapes.iter().enumerate() {
        let ctx = format!("masked.mask.shapes[{i}]");
        if shape.id.trim().is_empty() {
            return Err(invalid(format!("{ctx}.id must not be empty")));
        }
        check_range(&format!("{ctx}.strength"), shape.strength, 0.0, 1.0)?;
        match &shape.kind {
            MaskShapeKind::Polygon { points, feather } => {
                if !(MIN_POLYGON_POINTS..=MAX_POLYGON_POINTS).contains(&points.len()) {
                    return Err(invalid(format!(
                        "{ctx}.points must have between {MIN_POLYGON_POINTS} and {MAX_POLYGON_POINTS} points (got {})",
                        points.len()
                    )));
                }
                for (pi, &[x, y]) in points.iter().enumerate() {
                    check_range(&format!("{ctx}.points[{pi}].x"), x, -0.25, 1.25)?;
                    check_range(&format!("{ctx}.points[{pi}].y"), y, -0.25, 1.25)?;
                }
                check_range(&format!("{ctx}.feather"), *feather, 0.0, 0.25)?;
            }
            MaskShapeKind::Brush {
                points,
                radius,
                softness,
                auto_mask,
            } => {
                if !(MIN_BRUSH_POINTS..=MAX_BRUSH_POINTS).contains(&points.len()) {
                    return Err(invalid(format!(
                        "{ctx}.points must have between {MIN_BRUSH_POINTS} and {MAX_BRUSH_POINTS} points (got {})",
                        points.len()
                    )));
                }
                for (pi, &[x, y]) in points.iter().enumerate() {
                    check_range(&format!("{ctx}.points[{pi}].x"), x, -0.25, 1.25)?;
                    check_range(&format!("{ctx}.points[{pi}].y"), y, -0.25, 1.25)?;
                }
                check_range(&format!("{ctx}.radius"), *radius, 0.0005, 0.25)?;
                check_range(&format!("{ctx}.softness"), *softness, 0.0, 1.0)?;
                if let Some(am) = auto_mask {
                    check_range(&format!("{ctx}.autoMask.strength"), am.strength, 0.0, 100.0)?;
                    check_range(
                        &format!("{ctx}.autoMask.refLab[0]"),
                        am.ref_lab[0],
                        0.0,
                        1.0,
                    )?;
                    check_range(
                        &format!("{ctx}.autoMask.refLab[1]"),
                        am.ref_lab[1],
                        -0.5,
                        0.5,
                    )?;
                    check_range(
                        &format!("{ctx}.autoMask.refLab[2]"),
                        am.ref_lab[2],
                        -0.5,
                        0.5,
                    )?;
                    check_range(
                        &format!("{ctx}.autoMask.tolerance"),
                        am.tolerance,
                        0.04,
                        0.35,
                    )?;
                }
            }
            MaskShapeKind::Radial {
                cx,
                cy,
                rx,
                ry,
                angle,
                feather,
            } => {
                check_range(&format!("{ctx}.cx"), *cx, -0.5, 1.5)?;
                check_range(&format!("{ctx}.cy"), *cy, -0.5, 1.5)?;
                check_range(&format!("{ctx}.rx"), *rx, 0.001, 2.0)?;
                check_range(&format!("{ctx}.ry"), *ry, 0.001, 2.0)?;
                check_range(&format!("{ctx}.angle"), *angle, -180.0, 180.0)?;
                check_range(&format!("{ctx}.feather"), *feather, 0.0, 1.0)?;
            }
            MaskShapeKind::Linear { x0, y0, x1, y1 } => {
                check_range(&format!("{ctx}.x0"), *x0, -0.5, 1.5)?;
                check_range(&format!("{ctx}.y0"), *y0, -0.5, 1.5)?;
                check_range(&format!("{ctx}.x1"), *x1, -0.5, 1.5)?;
                check_range(&format!("{ctx}.y1"), *y1, -0.5, 1.5)?;
                let dist = (x1 - x0).hypot(y1 - y0);
                if !dist.is_finite() || dist < 1e-4 {
                    return Err(invalid(format!(
                        "{ctx} linear gradient endpoints must be at least 1e-4 apart (got {dist})"
                    )));
                }
            }
        }
    }
    if let Some(range) = &mask.range {
        if let Some(b) = &range.l {
            validate_range_band("masked.mask.range.l", b, 0.0, 2.0)?;
        }
        if let Some(b) = &range.a {
            validate_range_band("masked.mask.range.a", b, -0.5, 0.5)?;
        }
        if let Some(b) = &range.b {
            validate_range_band("masked.mask.range.b", b, -0.5, 0.5)?;
        }
    }
    Ok(())
}

fn validate_range_band(
    ctx: &str,
    band: &OklabRangeBand,
    lo_bound: f32,
    hi_bound: f32,
) -> Result<(), FsError> {
    if let Some(min) = band.min {
        check_range(&format!("{ctx}.min"), min, lo_bound, hi_bound)?;
    }
    if let Some(max) = band.max {
        check_range(&format!("{ctx}.max"), max, lo_bound, hi_bound)?;
    }
    if let (Some(min), Some(max)) = (band.min, band.max)
        && min > max
    {
        return Err(invalid(format!("{ctx}.min ({min}) must be <= max ({max})")));
    }
    check_range(&format!("{ctx}.feather"), band.feather, 0.0, 1.0)?;
    Ok(())
}

fn canonical_shape_value(shape: &MaskShape, z: fn(f32) -> f32) -> Value {
    let mut m = Map::new();
    m.insert("mode".into(), Value::String(shape.mode.as_str().into()));
    m.insert(
        "strength".into(),
        serde_json::to_value(z(shape.strength)).unwrap_or(Value::Null),
    );
    match &shape.kind {
        MaskShapeKind::Polygon { points, feather } => {
            let pts: Vec<[f32; 2]> = points.iter().map(|&[x, y]| [z(x), z(y)]).collect();
            m.insert("kind".into(), Value::String("polygon".into()));
            m.insert(
                "points".into(),
                serde_json::to_value(pts).unwrap_or(Value::Null),
            );
            m.insert(
                "feather".into(),
                serde_json::to_value(z(*feather)).unwrap_or(Value::Null),
            );
        }
        MaskShapeKind::Brush {
            points,
            radius,
            softness,
            auto_mask,
        } => {
            let pts: Vec<[f32; 2]> = points.iter().map(|&[x, y]| [z(x), z(y)]).collect();
            m.insert("kind".into(), Value::String("brush".into()));
            m.insert(
                "points".into(),
                serde_json::to_value(pts).unwrap_or(Value::Null),
            );
            m.insert(
                "radius".into(),
                serde_json::to_value(z(*radius)).unwrap_or(Value::Null),
            );
            m.insert(
                "softness".into(),
                serde_json::to_value(z(*softness)).unwrap_or(Value::Null),
            );
            if let Some(am) = auto_mask
                && am.strength > 0.0
            {
                m.insert(
                    "autoMask".into(),
                    serde_json::json!({
                        "strength": z(am.strength),
                        "refLab": [z(am.ref_lab[0]), z(am.ref_lab[1]), z(am.ref_lab[2])],
                        "tolerance": z(am.tolerance),
                    }),
                );
            }
        }
        MaskShapeKind::Radial {
            cx,
            cy,
            rx,
            ry,
            angle,
            feather,
        } => {
            m.insert("kind".into(), Value::String("radial".into()));
            m.insert(
                "cx".into(),
                serde_json::to_value(z(*cx)).unwrap_or(Value::Null),
            );
            m.insert(
                "cy".into(),
                serde_json::to_value(z(*cy)).unwrap_or(Value::Null),
            );
            m.insert(
                "rx".into(),
                serde_json::to_value(z(*rx)).unwrap_or(Value::Null),
            );
            m.insert(
                "ry".into(),
                serde_json::to_value(z(*ry)).unwrap_or(Value::Null),
            );
            m.insert(
                "angle".into(),
                serde_json::to_value(z(*angle)).unwrap_or(Value::Null),
            );
            m.insert(
                "feather".into(),
                serde_json::to_value(z(*feather)).unwrap_or(Value::Null),
            );
        }
        MaskShapeKind::Linear { x0, y0, x1, y1 } => {
            m.insert("kind".into(), Value::String("linear".into()));
            m.insert(
                "x0".into(),
                serde_json::to_value(z(*x0)).unwrap_or(Value::Null),
            );
            m.insert(
                "y0".into(),
                serde_json::to_value(z(*y0)).unwrap_or(Value::Null),
            );
            m.insert(
                "x1".into(),
                serde_json::to_value(z(*x1)).unwrap_or(Value::Null),
            );
            m.insert(
                "y1".into(),
                serde_json::to_value(z(*y1)).unwrap_or(Value::Null),
            );
        }
    }
    Value::Object(m)
}

fn canonical_range_band_value(band: &OklabRangeBand, z: fn(f32) -> f32) -> Value {
    let mut m = Map::new();
    if let Some(min) = band.min {
        m.insert(
            "min".into(),
            serde_json::to_value(z(min)).unwrap_or(Value::Null),
        );
    }
    if let Some(max) = band.max {
        m.insert(
            "max".into(),
            serde_json::to_value(z(max)).unwrap_or(Value::Null),
        );
    }
    m.insert(
        "feather".into(),
        serde_json::to_value(z(band.feather)).unwrap_or(Value::Null),
    );
    Value::Object(m)
}

fn canonical_range_value(range: &OklabRange, z: fn(f32) -> f32) -> Value {
    let mut m = Map::new();
    if let Some(b) = range.l.as_ref().filter(|b| b.is_active()) {
        m.insert("l".into(), canonical_range_band_value(b, z));
    }
    if let Some(b) = range.a.as_ref().filter(|b| b.is_active()) {
        m.insert("a".into(), canonical_range_band_value(b, z));
    }
    if let Some(b) = range.b.as_ref().filter(|b| b.is_active()) {
        m.insert("b".into(), canonical_range_band_value(b, z));
    }
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;

    fn raw_op(id: &str, op: &str, enabled: bool, params: Value) -> sidecar::EditOp {
        sidecar::EditOp {
            id: id.into(),
            op: op.into(),
            enabled,
            label: None,
            params,
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn parses_all_sixteen_known_ops() {
        let ops = vec![
            raw_op(
                "1",
                "whiteBalance",
                true,
                json!({"temperature": 12, "tint": -5}),
            ),
            raw_op("2", "exposure", true, json!({"ev": 0.5})),
            raw_op("3", "brightness", true, json!({"value": 10})),
            raw_op("4", "contrast", true, json!({"value": -15})),
            raw_op("5", "highlights", true, json!({"value": -50})),
            raw_op("6", "shadows", true, json!({"value": 40})),
            raw_op("7", "whites", true, json!({"value": 25})),
            raw_op("8", "blacks", true, json!({"value": -20})),
            raw_op(
                "9",
                "curves",
                true,
                json!({"master": [[0.0, 0.0], [0.5, 0.6], [1.0, 1.0]]}),
            ),
            raw_op("10", "saturation", true, json!({"value": 30})),
            raw_op("11", "vibrance", true, json!({"value": 45})),
            raw_op("12", "monochrome", true, json!({})),
            raw_op("13", "rotate", true, json!({"degrees": 90})),
            raw_op(
                "14",
                "flip",
                true,
                json!({"horizontal": true, "vertical": false}),
            ),
            raw_op(
                "15",
                "crop",
                true,
                json!({"x": 0.1, "y": 0.2, "width": 0.8, "height": 0.6, "aspect": "16:9"}),
            ),
            raw_op("16", "sharpen", true, json!({"amount": 50, "radius": 1.2})),
        ];
        let parsed = parse_ops(&ops).unwrap();
        assert_eq!(parsed.len(), 16);
        assert!(parsed.iter().all(|p| p.kind.is_known()));
        assert_eq!(
            parsed[11].kind,
            TypedOp::Monochrome {
                red: DEFAULT_MONO_RED,
                green: DEFAULT_MONO_GREEN,
                blue: DEFAULT_MONO_BLUE,
            }
        );
        assert_eq!(
            parsed[14].kind,
            TypedOp::Crop {
                x: 0.1,
                y: 0.2,
                width: 0.8,
                height: 0.6,
                angle: 0.0,
                aspect: Some(CropAspect::R16x9),
            }
        );
    }

    #[test]
    fn preserves_unknown_ops_and_ignores_them_in_hash() {
        let unknown = raw_op("u1", "futureSuperRes", true, json!({"scale": 4}));
        let parsed = parse_op(&unknown).unwrap();
        assert!(!parsed.kind.is_known());
        assert_eq!(parsed.kind, TypedOp::Unknown(unknown.clone()));
        assert_eq!(known_edit_hash(std::slice::from_ref(&unknown)), None);

        let exp = raw_op("e1", "exposure", true, json!({"ev": 1.0}));
        let h_only_exp = known_edit_hash(std::slice::from_ref(&exp)).unwrap();
        let h_with_unknown = known_edit_hash(&[exp.clone(), unknown]).unwrap();
        assert_eq!(h_only_exp.len(), 12);
        assert_eq!(h_only_exp, h_with_unknown);

        let exp_disabled = raw_op("e2", "exposure", false, json!({"ev": 2.0}));
        assert_eq!(known_edit_hash(&[exp, exp_disabled]).unwrap(), h_only_exp);
    }

    #[test]
    fn rejects_invalid_params_and_non_finite_values() {
        let bad_cases = [
            raw_op("", "exposure", true, json!({"ev": 0.0})),
            raw_op("1", "", true, json!({})),
            raw_op("1", "exposure", true, json!({})),
            raw_op("1", "exposure", true, json!({"ev": 5.5})),
            raw_op("1", "exposure", true, json!({"ev": 1e50})),
            raw_op("1", "whiteBalance", true, json!({"temperature": 10})),
            raw_op(
                "1",
                "whiteBalance",
                true,
                json!({"temperature": 101, "tint": 0}),
            ),
            raw_op("1", "contrast", true, json!({"value": -101})),
            raw_op("1", "curves", true, json!({"master": [[0.0, 0.0]]})),
            raw_op(
                "1",
                "curves",
                true,
                json!({"master": [[0.0, 0.0], [0.5, 0.5], [0.5, 0.7]]}),
            ),
            raw_op(
                "1",
                "curves",
                true,
                json!({"red": [[0.0, 0.0], [1.1, 1.0]]}),
            ),
            raw_op(
                "1",
                "monochrome",
                true,
                json!({"red": 0.0, "green": 0.0, "blue": 0.0}),
            ),
            raw_op("1", "rotate", true, json!({"degrees": 45})),
            raw_op("1", "rotate", true, json!({"degrees": 90.5})),
            raw_op("1", "flip", true, json!({"horizontal": true})),
            raw_op(
                "1",
                "crop",
                true,
                json!({"x": 0.0, "y": 0.0, "width": 0.001, "height": 0.5}),
            ),
            raw_op(
                "1",
                "crop",
                true,
                json!({"x": 0.0, "y": 0.0, "width": 0.5, "height": 0.5, "angle": 50.0}),
            ),
            raw_op(
                "1",
                "crop",
                true,
                json!({"x": 0.0, "y": 0.0, "width": 0.5, "height": 0.5, "aspect": "21:9"}),
            ),
            raw_op("1", "sharpen", true, json!({"amount": 50, "radius": 0.2})),
            raw_op("1", "sharpen", true, json!({"amount": 101, "radius": 1.0})),
            raw_op("1", "exposure", true, json!(123)),
        ];
        for bad in bad_cases {
            let err = parse_op(&bad).unwrap_err();
            assert_eq!(err.code, FsErrorCode::InvalidSidecar, "{bad:?}");
        }

        // Direct Rust NaN / Inf validation
        for op in [
            TypedOp::Exposure { ev: f32::NAN },
            TypedOp::Exposure { ev: f32::INFINITY },
            TypedOp::WhiteBalance {
                temperature: f32::NEG_INFINITY,
                tint: 0.0,
            },
            TypedOp::Monochrome {
                red: f32::NAN,
                green: 0.5,
                blue: 0.5,
            },
        ] {
            assert_eq!(op.validate().unwrap_err().code, FsErrorCode::InvalidSidecar);
        }
    }

    #[test]
    fn edit_hash_reflects_order_and_normalizes_numbers() {
        let a = raw_op("op_a", "exposure", true, json!({"ev": 1}));
        let b = raw_op("op_b", "contrast", true, json!({"value": 20}));
        let a_alt = raw_op("different_id", "exposure", true, json!({"ev": 1.0}));

        assert_eq!(
            known_edit_hash(std::slice::from_ref(&a)),
            known_edit_hash(&[a_alt])
        );
        assert_ne!(
            known_edit_hash(&[a.clone(), b.clone()]),
            known_edit_hash(&[b, a])
        );
    }

    #[test]
    fn parses_neutralize_and_masked_ops_with_defaults_and_forward_compat() {
        let neut = raw_op("n1", "neutralize", true, json!({ "yellowReduce": 35 }));
        let parsed_n = parse_op(&neut).unwrap();
        assert_eq!(
            parsed_n.kind,
            TypedOp::Neutralize {
                yellow_reduce: 35.0,
                red_reduce: 0.0,
                floor_b: 0.0,
                warmth_preserve: DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
                lift: 0.0,
            }
        );

        let masked = raw_op(
            "m1",
            "masked",
            true,
            json!({
                "role": "teeth",
                "mask": {
                    "shapes": [
                        {
                            "id": "sh_1",
                            "kind": "polygon",
                            "points": [[0.2, 0.2], [0.8, 0.2], [0.5, 0.8]]
                        },
                        {
                            "id": "sh_2",
                            "kind": "brush",
                            "mode": "subtract",
                            "radius": 0.01,
                            "points": [[0.5, 0.5]]
                        }
                    ],
                    "range": {
                        "l": { "min": 0.24, "max": 0.94, "feather": 0.08 },
                        "a": { "max": 0.072 }
                    }
                },
                "ops": [
                    {
                        "id": "sub_1",
                        "op": "neutralize",
                        "enabled": true,
                        "params": { "yellowReduce": 35, "floorB": 0.041, "lift": 15 }
                    },
                    {
                        "id": "sub_future",
                        "op": "futureLocalMagic",
                        "enabled": true,
                        "params": { "level": 3 }
                    }
                ]
            }),
        );
        let parsed_m = parse_op(&masked).unwrap();
        assert!(parsed_m.kind.is_known());
        if let TypedOp::Masked {
            role,
            retouch_role,
            opacity,
            invert,
            mask,
            ops,
        } = &parsed_m.kind
        {
            assert_eq!(*role, Some(MaskRole::Teeth));
            assert_eq!(*retouch_role, None);
            assert_eq!(*opacity, 100.0);
            assert!(!*invert);
            assert_eq!(mask.shapes.len(), 2);
            assert_eq!(ops.len(), 2);
            assert!(!ops[1].kind.is_known());
        } else {
            panic!("expected TypedOp::Masked");
        }
    }

    #[test]
    fn rejects_forbidden_sub_ops_and_invalid_mask_params() {
        let valid_mask = json!({
            "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }]
        });
        let forbidden = [
            json!({"id": "x", "op": "crop", "enabled": true, "params": {"x": 0, "y": 0, "width": 0.5, "height": 0.5}}),
            json!({"id": "x", "op": "rotate", "enabled": true, "params": {"degrees": 90}}),
            json!({"id": "x", "op": "flip", "enabled": true, "params": {"horizontal": true, "vertical": false}}),
            json!({"id": "x", "op": "masked", "enabled": true, "params": {"mask": {"shapes": []}, "ops": []}}),
        ];
        for bad_sub in forbidden {
            let op = raw_op(
                "m1",
                "masked",
                true,
                json!({ "mask": valid_mask, "ops": [bad_sub] }),
            );
            assert_eq!(parse_op(&op).unwrap_err().code, FsErrorCode::InvalidSidecar);
        }

        let bad_masks = [
            // polygon too few points
            json!({ "mask": { "shapes": [{ "id": "s", "kind": "polygon", "points": [[0.1, 0.1], [0.2, 0.2]] }] }, "ops": [] }),
            // polygon out-of-range coord
            json!({ "mask": { "shapes": [{ "id": "s", "kind": "polygon", "points": [[-0.5, 0.1], [0.2, 0.2], [0.3, 0.3]] }] }, "ops": [] }),
            // brush empty points
            json!({ "mask": { "shapes": [{ "id": "s", "kind": "brush", "radius": 0.01, "points": [] }] }, "ops": [] }),
            // brush radius too small
            json!({ "mask": { "shapes": [{ "id": "s", "kind": "brush", "radius": 0.0001, "points": [[0.5, 0.5]] }] }, "ops": [] }),
            // linear zero length
            json!({ "mask": { "shapes": [{ "id": "s", "kind": "linear", "x0": 0.5, "y0": 0.5, "x1": 0.5, "y1": 0.5 }] }, "ops": [] }),
            // range min > max
            json!({ "mask": { "shapes": [], "range": { "l": { "min": 0.8, "max": 0.2 } } }, "ops": [] }),
            // range a out of [-0.5, 0.5]
            json!({ "mask": { "shapes": [], "range": { "a": { "max": 0.9 } } }, "ops": [] }),
            // opacity out of range
            json!({ "opacity": 120, "mask": valid_mask, "ops": [] }),
            // non-string role
            json!({ "role": 123, "mask": valid_mask, "ops": [] }),
            // invalid retouchRole (non-string or empty)
            json!({ "retouchRole": 42, "mask": valid_mask, "ops": [] }),
            json!({ "retouchRole": "  ", "mask": valid_mask, "ops": [] }),
            // shape missing id
            json!({ "mask": { "shapes": [{ "id": " ", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }] }, "ops": [] }),
        ];
        for params in bad_masks {
            let op = raw_op("m_bad", "masked", true, params);
            assert_eq!(
                parse_op(&op).unwrap_err().code,
                FsErrorCode::InvalidSidecar,
                "{op:?}"
            );
        }

        // Unknown future role strings degrade cleanly to MaskRole::Custom (A77).
        let future_role = raw_op(
            "m_future_role",
            "masked",
            true,
            json!({ "role": "hair", "retouchRole": "skin", "mask": valid_mask, "ops": [] }),
        );
        let parsed_future = parse_op(&future_role).expect("unknown role must degrade cleanly");
        assert!(matches!(
            parsed_future.kind,
            TypedOp::Masked {
                role: Some(MaskRole::Custom),
                retouch_role: Some(ref rr),
                ..
            } if rr == "skin"
        ));

        // > 32 shapes rejected
        let many_shapes: Vec<Value> = (0..33)
            .map(|i| json!({"id": format!("s{i}"), "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.1, "ry": 0.1}))
            .collect();
        let too_many = raw_op(
            "m_many",
            "masked",
            true,
            json!({"mask": {"shapes": many_shapes}, "ops": []}),
        );
        assert_eq!(
            parse_op(&too_many).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );
    }

    #[test]
    fn masked_hash_ignores_ui_metadata_and_inactive_masks() {
        let make = |label: Option<&str>, role: &str, sid: &str, sub_id: &str| sidecar::EditOp {
            id: "m1".into(),
            op: "masked".into(),
            enabled: true,
            label: label.map(Into::into),
            params: json!({
                "role": role,
                "opacity": 100,
                "invert": false,
                "mask": {
                    "shapes": [{ "id": sid, "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }]
                },
                "ops": [{ "id": sub_id, "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
            }),
            extra: BTreeMap::new(),
        };
        let h1 = known_edit_hash(&[make(Some("Teeth"), "teeth", "s1", "sub1")]).unwrap();
        let h2 = known_edit_hash(&[make(Some("Renamed"), "custom", "s99", "sub99")]).unwrap();
        assert_eq!(h1, h2, "UI metadata must not invalidate edit hash");

        let mut with_retouch = make(Some("Skin"), "custom", "s1", "sub1");
        with_retouch
            .params
            .as_object_mut()
            .unwrap()
            .insert("retouchRole".into(), json!("skin"));
        assert_eq!(
            known_edit_hash(&[with_retouch]).unwrap(),
            h1,
            "retouchRole must not invalidate edit hash"
        );

        // Inactive masks (opacity 0, no active shapes & no range, no active sub-ops) -> None.
        let empty_mask = raw_op(
            "m_empty",
            "masked",
            true,
            json!({
                "opacity": 100,
                "mask": { "shapes": [] },
                "ops": [{ "id": "sub1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
            }),
        );
        assert_eq!(known_edit_hash(&[empty_mask]), None);

        let zero_opacity = raw_op(
            "m_zero",
            "masked",
            true,
            json!({
                "opacity": 0,
                "mask": { "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }] },
                "ops": [{ "id": "sub1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
            }),
        );
        assert_eq!(known_edit_hash(&[zero_opacity]), None);

        // Pure range mask (no shapes, active range) IS hashed!
        let pure_range = raw_op(
            "m_range",
            "masked",
            true,
            json!({
                "mask": { "shapes": [], "range": { "l": { "min": 0.65, "feather": 0.1 } } },
                "ops": [{ "id": "sub1", "op": "contrast", "enabled": true, "params": { "value": 20 } }]
            }),
        );
        assert!(known_edit_hash(&[pure_range]).is_some());
    }

    #[test]
    fn parses_validates_and_hashes_spot_heal_ops() {
        let valid = raw_op(
            "sh1",
            "spotHeal",
            true,
            json!({
                "spots": [
                    {
                        "id": "sp_1",
                        "target": [0.5, 0.5],
                        "source": [0.35, 0.5],
                        "radius": 0.02
                    },
                    {
                        "id": "sp_2",
                        "enabled": false,
                        "mode": "clone",
                        "target": [0.2, 0.2],
                        "source": [0.8, 0.8],
                        "radius": 0.05,
                        "feather": 0.5,
                        "opacity": 80
                    }
                ]
            }),
        );
        let parsed = parse_op(&valid).expect("valid spotHeal op");
        assert!(parsed.kind.is_known());
        assert!(!parsed.kind.is_allowed_in_mask());
        let h1 = known_edit_hash(std::slice::from_ref(&valid)).expect("active spot hashes");

        // Changing UI-only spot.id does not alter editHash; empty/disabled spots hash to None.
        let renamed = raw_op(
            "sh_other",
            "spotHeal",
            true,
            json!({
                "spots": [
                    {
                        "id": "different_id",
                        "mode": "heal",
                        "target": [0.5, 0.5],
                        "source": [0.35, 0.5],
                        "radius": 0.02,
                        "feather": 0.35,
                        "opacity": 100
                    }
                ]
            }),
        );
        assert_eq!(known_edit_hash(&[renamed]).unwrap(), h1);
        let empty = raw_op("sh0", "spotHeal", true, json!({ "spots": [] }));
        assert_eq!(known_edit_hash(&[empty]), None);

        // Forbidden inside masked.ops (Design 010 §3.2)
        let inside_mask = raw_op(
            "m_bad_spot",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }] },
                "ops": [{ "id": "sub1", "op": "spotHeal", "enabled": true, "params": { "spots": [] } }]
            }),
        );
        assert_eq!(
            parse_op(&inside_mask).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );

        // Reject invalid radius, mode, empty id, > 64 spots.
        let bad_cases = [
            json!({ "spots": [{ "id": "", "target": [0.5, 0.5], "source": [0.4, 0.4], "radius": 0.02 }] }),
            json!({ "spots": [{ "id": "s1", "mode": "magic", "target": [0.5, 0.5], "source": [0.4, 0.4], "radius": 0.02 }] }),
            json!({ "spots": [{ "id": "s1", "target": [0.5, 0.5], "source": [0.4, 0.4], "radius": 0.25 }] }),
            json!({ "spots": [{ "id": "s1", "target": [2.0, 0.5], "source": [0.4, 0.4], "radius": 0.02 }] }),
            json!({ "spots": [{ "id": "s1", "target": [0.5, 0.5], "source": [0.4, 0.4], "radius": 0.02, "opacity": 120 }] }),
        ];
        for p in bad_cases {
            assert_eq!(
                parse_op(&raw_op("bad", "spotHeal", true, p))
                    .unwrap_err()
                    .code,
                FsErrorCode::InvalidSidecar
            );
        }
        let too_many: Vec<Value> = (0..65)
            .map(|i| json!({ "id": format!("s{i}"), "target": [0.5, 0.5], "source": [0.4, 0.4], "radius": 0.02 }))
            .collect();
        assert_eq!(
            parse_op(&raw_op(
                "many",
                "spotHeal",
                true,
                json!({ "spots": too_many })
            ))
            .unwrap_err()
            .code,
            FsErrorCode::InvalidSidecar
        );
    }

    #[test]
    fn parses_validates_and_hashes_skin_smooth_ops() {
        let raw = raw_op(
            "op_sm",
            "skinSmooth",
            true,
            json!({
                "smoothness": 45,
                "texturePreserve": 80,
                "colorEvenness": 30,
                "shineReduce": 20,
                "radius": 1.6,
                "edgeProtect": 65
            }),
        );
        let parsed = parse_op(&raw).expect("valid skinSmooth op");
        assert!(parsed.kind.is_known());
        assert!(parsed.kind.is_allowed_in_mask());
        assert!(known_edit_hash(std::slice::from_ref(&raw)).is_some());

        // Neutral defaults skip hashing.
        let neutral = raw_op("op_sm_n", "skinSmooth", true, json!({}));
        assert!(parse_op(&neutral).is_ok());
        assert_eq!(known_edit_hash(&[neutral]), None);

        // Allowed inside masked.ops (Design 010 §3.3).
        let masked_sm = raw_op(
            "m_skin",
            "masked",
            true,
            json!({
                "role": "custom",
                "retouchRole": "skin",
                "mask": { "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.25, "ry": 0.25 }] },
                "ops": [{ "id": "sub1", "op": "skinSmooth", "enabled": true, "params": { "smoothness": 40, "shineReduce": 15 } }]
            }),
        );
        assert!(parse_op(&masked_sm).is_ok());

        // Reject out-of-range params.
        for bad in [
            json!({ "smoothness": -1 }),
            json!({ "smoothness": 101 }),
            json!({ "texturePreserve": 120 }),
            json!({ "colorEvenness": -5 }),
            json!({ "shineReduce": 105 }),
            json!({ "radius": 0.2 }),
            json!({ "radius": 4.5 }),
            json!({ "edgeProtect": 150 }),
        ] {
            assert_eq!(
                parse_op(&raw_op("bad", "skinSmooth", true, bad))
                    .unwrap_err()
                    .code,
                FsErrorCode::InvalidSidecar
            );
        }
    }

    #[test]
    fn parses_validates_and_hashes_wrinkle_reduce_ops() {
        let raw = raw_op(
            "op_wr",
            "wrinkleReduce",
            true,
            json!({
                "strength": 42,
                "radius": 2.0,
                "depthProtect": 65,
                "texturePreserve": 80,
                "colorEven": 30
            }),
        );
        let parsed = parse_op(&raw).expect("valid wrinkleReduce op");
        assert!(parsed.kind.is_known());
        assert!(parsed.kind.is_allowed_in_mask());
        assert!(known_edit_hash(std::slice::from_ref(&raw)).is_some());

        let neutral = raw_op("op_wr_n", "wrinkleReduce", true, json!({}));
        assert!(parse_op(&neutral).is_ok());
        assert_eq!(known_edit_hash(&[neutral]), None);

        let masked_wr = raw_op(
            "m_wr",
            "masked",
            true,
            json!({
                "role": "custom",
                "retouchRole": "wrinkles",
                "mask": { "shapes": [{ "id": "sh_wr_forehead_1", "kind": "radial", "cx": 0.5, "cy": 0.25, "rx": 0.2, "ry": 0.08 }] },
                "ops": [{ "id": "sub_1", "op": "wrinkleReduce", "enabled": true, "params": { "strength": 38 } }]
            }),
        );
        assert!(parse_op(&masked_wr).is_ok());

        for bad in [
            json!({ "strength": -1 }),
            json!({ "strength": 101 }),
            json!({ "radius": 0.5 }),
            json!({ "radius": 3.8 }),
            json!({ "depthProtect": 120 }),
            json!({ "texturePreserve": -2 }),
            json!({ "colorEven": 110 }),
        ] {
            assert_eq!(
                parse_op(&raw_op("bad_wr", "wrinkleReduce", true, bad))
                    .unwrap_err()
                    .code,
                FsErrorCode::InvalidSidecar
            );
        }
    }

    #[test]
    fn parses_validates_and_hashes_face_contour_ops() {
        let anchors = json!({
            "foreheadTop": [0.5, 0.2],
            "chinTip": [0.5, 0.8],
            "jawLeft": [0.64, 0.65],
            "jawRight": [0.36, 0.65],
            "cheekLeft": [0.66, 0.5],
            "cheekRight": [0.34, 0.5],
            "eyeLeft": [0.58, 0.42],
            "eyeRight": [0.42, 0.42],
            "eyeLeftOuter": [0.64, 0.42],
            "eyeRightOuter": [0.36, 0.42],
            "noseBridge": [0.5, 0.46],
            "noseTip": [0.5, 0.54],
            "noseLeft": [0.54, 0.54],
            "noseRight": [0.46, 0.54],
            "mouthLeft": [0.57, 0.64],
            "mouthRight": [0.43, 0.64],
            "faceWidth": 0.32,
            "rollRad": 0.0
        });
        let active = raw_op(
            "fc_1",
            "faceContour",
            true,
            json!({
                "faces": [{
                    "id": "face_1",
                    "enabled": true,
                    "anchors": anchors,
                    "sliders": { "jawSlim": 35, "eyeSize": 15, "smile": 20 }
                }]
            }),
        );
        let parsed = parse_op(&active).expect("valid faceContour op");
        assert!(parsed.kind.is_known());
        assert!(!parsed.kind.is_allowed_in_mask());
        assert!(known_edit_hash(std::slice::from_ref(&active)).is_some());

        // Neutral faceContour hashes to None
        let neutral = raw_op(
            "fc_n",
            "faceContour",
            true,
            json!({
                "faces": [{
                    "id": "face_1",
                    "anchors": anchors,
                    "sliders": {}
                }]
            }),
        );
        assert!(parse_op(&neutral).is_ok());
        assert_eq!(known_edit_hash(&[neutral]), None);

        // Forbidden inside masked.ops (Design 010 §3.5)
        let inside_mask = raw_op(
            "m_bad_fc",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }] },
                "ops": [{ "id": "sub1", "op": "faceContour", "enabled": true, "params": { "faces": [] } }]
            }),
        );
        assert_eq!(
            parse_op(&inside_mask).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );

        // Reject out-of-range slider or > 16 faces
        let bad_slider = raw_op(
            "fc_bad",
            "faceContour",
            true,
            json!({
                "faces": [{
                    "id": "face_1",
                    "anchors": anchors,
                    "sliders": { "jawSlim": 150 }
                }]
            }),
        );
        assert_eq!(
            parse_op(&bad_slider).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );
        let too_many: Vec<Value> = (0..17)
            .map(|i| json!({ "id": format!("f{i}"), "anchors": anchors, "sliders": {} }))
            .collect();
        assert_eq!(
            parse_op(&raw_op(
                "fc_many",
                "faceContour",
                true,
                json!({ "faces": too_many })
            ))
            .unwrap_err()
            .code,
            FsErrorCode::InvalidSidecar
        );
    }

    #[test]
    fn parses_validates_and_hashes_line_heal_skin_tone_and_brush_auto_mask() {
        // lineHeal valid, top-level only, UI-id excluded from hash
        let lh = raw_op(
            "lh_1",
            "lineHeal",
            true,
            json!({
                "strokes": [{
                    "id": "st_1",
                    "points": [[0.2, 0.2], [0.6, 0.5], [0.8, 0.7]],
                    "offset": [0.0, -0.08],
                    "width": 0.015
                }]
            }),
        );
        let parsed_lh = parse_op(&lh).expect("valid lineHeal");
        assert!(parsed_lh.kind.is_known());
        assert!(!parsed_lh.kind.is_allowed_in_mask());
        let h_lh = known_edit_hash(std::slice::from_ref(&lh)).expect("active lineHeal hashes");
        let lh_renamed = raw_op(
            "lh_other",
            "lineHeal",
            true,
            json!({
                "strokes": [{
                    "id": "different_st",
                    "mode": "heal",
                    "points": [[0.2, 0.2], [0.6, 0.5], [0.8, 0.7]],
                    "offset": [0.0, -0.08],
                    "width": 0.015,
                    "feather": 0.4,
                    "opacity": 100
                }]
            }),
        );
        assert_eq!(known_edit_hash(&[lh_renamed]).unwrap(), h_lh);
        assert_eq!(
            known_edit_hash(&[raw_op("lh0", "lineHeal", true, json!({"strokes": []}))]),
            None
        );

        // lineHeal forbidden inside masked.ops
        let lh_in_mask = raw_op(
            "m_lh",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "s1", "kind": "radial", "cx": 0.5, "cy": 0.5, "rx": 0.2, "ry": 0.2 }] },
                "ops": [{ "id": "sub1", "op": "lineHeal", "enabled": true, "params": { "strokes": [] } }]
            }),
        );
        assert_eq!(
            parse_op(&lh_in_mask).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );

        // lineHeal rejects invalid point counts, width, offset
        for bad in [
            json!({"strokes": [{"id": "s1", "points": [[0.5, 0.5]], "offset": [0.0, 0.1], "width": 0.01}]}),
            json!({"strokes": [{"id": "s1", "points": [[0.2, 0.2], [0.5, 0.5]], "offset": [0.8, 0.0], "width": 0.01}]}),
            json!({"strokes": [{"id": "s1", "points": [[0.2, 0.2], [0.5, 0.5]], "offset": [0.0, 0.1], "width": 0.12}]}),
        ] {
            assert_eq!(
                parse_op(&raw_op("bad_lh", "lineHeal", true, bad))
                    .unwrap_err()
                    .code,
                FsErrorCode::InvalidSidecar
            );
        }

        // skinTone valid top-level and inside masked.ops; neutral skips hash
        let st = raw_op(
            "st_1",
            "skinTone",
            true,
            json!({ "uniformity": 40, "rednessReduce": 35, "hueShift": -5, "protectLips": true }),
        );
        let parsed_st = parse_op(&st).expect("valid skinTone");
        assert!(parsed_st.kind.is_known());
        assert!(parsed_st.kind.is_allowed_in_mask());
        assert!(known_edit_hash(std::slice::from_ref(&st)).is_some());
        assert_eq!(
            known_edit_hash(&[raw_op("st_0", "skinTone", true, json!({}))]),
            None
        );

        let masked_st = raw_op(
            "m_st",
            "masked",
            true,
            json!({
                "role": "custom",
                "retouchRole": "skin",
                "mask": {
                    "shapes": [{
                        "id": "b1",
                        "kind": "brush",
                        "points": [[0.3, 0.3], [0.7, 0.7]],
                        "radius": 0.08,
                        "softness": 0.5,
                        "autoMask": { "strength": 75, "refLab": [0.68, 0.055, 0.072], "tolerance": 0.14 }
                    }]
                },
                "ops": [{ "id": "sub1", "op": "skinTone", "enabled": true, "params": { "uniformity": 35, "rednessReduce": 30 } }]
            }),
        );
        assert!(parse_op(&masked_st).is_ok());

        // Brush with strength=0 autoMask hashes identically to Brush without autoMask (v2.0.0 compat)
        let b_plain = raw_op(
            "m_b0",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "b1", "kind": "brush", "points": [[0.5, 0.5]], "radius": 0.05 }] },
                "ops": [{ "id": "sub1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
            }),
        );
        let b_zero_am = raw_op(
            "m_b1",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "b1", "kind": "brush", "points": [[0.5, 0.5]], "radius": 0.05, "autoMask": { "strength": 0, "refLab": [0.5, 0.0, 0.0], "tolerance": 0.14 } }] },
                "ops": [{ "id": "sub1", "op": "exposure", "enabled": true, "params": { "ev": 0.5 } }]
            }),
        );
        assert_eq!(
            known_edit_hash(&[b_plain]).unwrap(),
            known_edit_hash(&[b_zero_am]).unwrap()
        );

        // Invalid autoMask tolerance rejected
        let bad_am = raw_op(
            "m_bad_am",
            "masked",
            true,
            json!({
                "mask": { "shapes": [{ "id": "b1", "kind": "brush", "points": [[0.5, 0.5]], "radius": 0.05, "autoMask": { "strength": 80, "refLab": [0.5, 0.0, 0.0], "tolerance": 0.01 } }] },
                "ops": []
            }),
        );
        assert_eq!(
            parse_op(&bad_am).unwrap_err().code,
            FsErrorCode::InvalidSidecar
        );
    }
}
