//! Strongly-typed edit operations, strict validation and canonical hashing (A50, A52).
//!
//! Every known operation matches `prompts/002-lightroom-evolution.design.md` §4 and
//! `docs/schemas/sidecar-v1.schema.json`. Unknown operation names are preserved as
//! [`TypedOp::Unknown`] for forward compatibility (`A50`) and skipped during rendering.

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

/// Strongly-typed representation of all 16 known edit operations plus [`TypedOp::Unknown`] for
/// forward compatibility (`A50`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", content = "params", rename_all = "camelCase")]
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        master: Option<Vec<[f32; 2]>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        red: Option<Vec<[f32; 2]>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        green: Option<Vec<[f32; 2]>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        aspect: Option<CropAspect>,
    },
    Sharpen {
        amount: f32,
        radius: f32,
    },
    /// Unknown future operation preserved verbatim (`A50`), skipped at render time.
    #[serde(skip)]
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
    /// Returns `true` for the 16 known operations, `false` for [`TypedOp::Unknown`].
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
            Self::Rotate { .. } => "rotate",
            Self::Flip { .. } => "flip",
            Self::Crop { .. } => "crop",
            Self::Sharpen { .. } => "sharpen",
            Self::Unknown(raw) => &raw.op,
        }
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
            Self::Unknown(_) => {}
        }
        Ok(())
    }

    /// Normalizes `-0.0` floats to `0.0` for deterministic hashing.
    fn canonicalized(self) -> Self {
        let z = |v: f32| if v == 0.0 { 0.0 } else { v };
        let z_pts = |pts: Option<Vec<[f32; 2]>>| {
            pts.map(|v| v.into_iter().map(|[x, y]| [z(x), z(y)]).collect())
        };
        match self {
            Self::WhiteBalance { temperature, tint } => Self::WhiteBalance {
                temperature: z(temperature),
                tint: z(tint),
            },
            Self::Exposure { ev } => Self::Exposure { ev: z(ev) },
            Self::Brightness { value } => Self::Brightness { value: z(value) },
            Self::Contrast { value } => Self::Contrast { value: z(value) },
            Self::Highlights { value } => Self::Highlights { value: z(value) },
            Self::Shadows { value } => Self::Shadows { value: z(value) },
            Self::Whites { value } => Self::Whites { value: z(value) },
            Self::Blacks { value } => Self::Blacks { value: z(value) },
            Self::Curves {
                master,
                red,
                green,
                blue,
            } => Self::Curves {
                master: z_pts(master),
                red: z_pts(red),
                green: z_pts(green),
                blue: z_pts(blue),
            },
            Self::Saturation { value } => Self::Saturation { value: z(value) },
            Self::Vibrance { value } => Self::Vibrance { value: z(value) },
            Self::Monochrome { red, green, blue } => Self::Monochrome {
                red: z(red),
                green: z(green),
                blue: z(blue),
            },
            Self::Rotate { degrees } => Self::Rotate { degrees },
            Self::Flip {
                horizontal,
                vertical,
            } => Self::Flip {
                horizontal,
                vertical,
            },
            Self::Crop {
                x,
                y,
                width,
                height,
                angle,
                aspect,
            } => Self::Crop {
                x: z(x),
                y: z(y),
                width: z(width),
                height: z(height),
                angle: z(angle),
                aspect,
            },
            Self::Sharpen { amount, radius } => Self::Sharpen {
                amount: z(amount),
                radius: z(radius),
            },
            Self::Unknown(raw) => Self::Unknown(raw),
        }
    }
}

/// Returns `true` if `name` is one of the 16 operations implemented by this engine.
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
            | "rotate"
            | "flip"
            | "crop"
            | "sharpen"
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
        _ => unreachable!("is_known_op matched all 16 operations"),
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
        let item = match parse_op(raw) {
            Ok(parsed) => serde_json::to_value(parsed.kind.canonicalized()).ok()?,
            Err(_) => serde_json::json!({
                "op": raw.op,
                "params": raw.params,
            }),
        };
        canonical.push(item);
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
}
