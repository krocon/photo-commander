//! Single-pass Portrait Studio & Professional Beauty orchestrator (`MaskTarget::{Lips, DodgeBurn,
//! QuickPortrait, BeautySuite}`, `A71`, `A77`, `A78`, `E41`, `E45`, Design 010 M6).
//!
//! - Runs `extract_faces()` **once** per request (`A71`) and shares the filtered face landmarks
//!   and per-face Oklab references across every retouch stage with zero redundant ONNX inference.
//! - Generates v2.0.0-compatible `masked` ops (`role: "custom" | "eyes" | "teeth"`, specialized UI
//!   roles in `retouchRole`) in canonical `E41` order (`spotHeal` -> `masked` stages -> `faceContour`).
//! - Supports `faceIndices` group-photo filtering, `intensity` (`0..=100`, default `60`) scaling,
//!   and style presets (`Natural`, `Studio`, `Editorial`).

use super::skin::skin_range_from_refs;
use super::{blemish, contour, eyes, round4, skin, wrinkles};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::image::edit::ops::parse_op;
#[cfg(feature = "face-detect")]
use crate::model::{DetectMasksMethod, DetectMasksResponse};
use crate::model::{DetectedMaskBounds, DetectedMaskRegion, MaskSeedPoint, PortraitStyle};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[cfg(feature = "face-detect")]
use super::faces::{DetectedFace, INNER_LIPS, OUTER_LIPS, extract_faces};
#[cfg(feature = "face-detect")]
use crate::image::edit::ops::MAX_MASK_SHAPES;

/// Default master intensity (`60 %` = 1.0× canonical conservative strength).
pub const DEFAULT_PORTRAIT_INTENSITY: f32 = 60.0;

/// Options controlling face selection, master intensity and beauty style.
#[derive(Debug, Clone, Copy)]
pub struct DetectOptions<'a> {
    pub face_indices: Option<&'a [usize]>,
    pub intensity: f32,
    pub style: PortraitStyle,
}

impl Default for DetectOptions<'_> {
    fn default() -> Self {
        Self {
            face_indices: None,
            intensity: DEFAULT_PORTRAIT_INTENSITY,
            style: PortraitStyle::Natural,
        }
    }
}

/// Scales an [`EditOp`]'s effect strength proportionally by `scale` (`intensity / 60.0`), clamping
/// every field strictly within `ops.rs` validation limits.
pub fn scale_op_intensity(op: &EditOp, scale: f32) -> EditOp {
    let s = scale.clamp(0.0, 2.0);
    let mut out = op.clone();
    if (s - 1.0).abs() < 1e-3 {
        return out;
    }

    match out.op.as_str() {
        "spotHeal" => {
            if let Some(arr) = out.params.get_mut("spots").and_then(Value::as_array_mut) {
                for spot in arr {
                    if let Some(obj) = spot.as_object_mut() {
                        let base =
                            obj.get("opacity").and_then(Value::as_f64).unwrap_or(100.0) as f32;
                        let next = (base * s.min(1.0)).clamp(0.0, 100.0);
                        obj.insert("opacity".into(), json!(round2(next)));
                    }
                }
            }
        }
        "lineHeal" => {
            if let Some(arr) = out.params.get_mut("strokes").and_then(Value::as_array_mut) {
                for stroke in arr {
                    if let Some(obj) = stroke.as_object_mut() {
                        let base =
                            obj.get("opacity").and_then(Value::as_f64).unwrap_or(100.0) as f32;
                        let next = (base * s.min(1.0)).clamp(0.0, 100.0);
                        obj.insert("opacity".into(), json!(round2(next)));
                    }
                }
            }
        }
        "skinTone" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "uniformity", s, 0.0, 100.0);
                scale_field(obj, "rednessReduce", s, 0.0, 100.0);
            }
        }
        "skinSmooth" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "smoothness", s, 0.0, 100.0);
                scale_field(obj, "colorEvenness", s, 0.0, 100.0);
                scale_field(obj, "shineReduce", s, 0.0, 100.0);
            }
        }
        "wrinkleReduce" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "strength", s, 0.0, 100.0);
                scale_field(obj, "colorEven", s, 0.0, 100.0);
            }
        }
        "neutralize" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "yellowReduce", s, 0.0, 100.0);
                scale_field(obj, "redReduce", s, 0.0, 100.0);
                scale_field(obj, "lift", s, -100.0, 100.0);
            }
        }
        "exposure" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "ev", s, -5.0, 5.0);
            }
        }
        "shadows" | "highlights" | "contrast" | "vibrance" | "saturation" | "brightness" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "value", s, -100.0, 100.0);
            }
        }
        "sharpen" => {
            if let Some(obj) = out.params.as_object_mut() {
                scale_field(obj, "amount", s, 0.0, 100.0);
            }
        }
        "faceContour" => {
            if let Some(faces) = out.params.get_mut("faces").and_then(Value::as_array_mut) {
                for face in faces {
                    if let Some(sliders) = face.get_mut("sliders").and_then(Value::as_object_mut) {
                        for val in sliders.values_mut() {
                            if let Some(n) = val.as_f64() {
                                let scaled = (n as f32 * s).clamp(-100.0, 100.0);
                                *val = json!(round2(scaled));
                            }
                        }
                    }
                }
            }
        }
        "masked" => {
            if let Some(subs) = out.params.get_mut("ops").and_then(Value::as_array_mut) {
                for sub_val in subs.iter_mut() {
                    if let Ok(sub_op) = serde_json::from_value::<EditOp>(sub_val.clone()) {
                        let scaled = scale_op_intensity(&sub_op, s);
                        if let Ok(v) = serde_json::to_value(&scaled) {
                            *sub_val = v;
                        }
                    }
                }
            }
        }
        _ => {}
    }

    if parse_op(&out).is_ok() {
        out
    } else {
        op.clone()
    }
}

fn scale_field(obj: &mut serde_json::Map<String, Value>, key: &str, scale: f32, lo: f32, hi: f32) {
    if let Some(n) = obj.get(key).and_then(Value::as_f64) {
        let next = ((n as f32) * scale).clamp(lo, hi);
        obj.insert(key.into(), json!(round2(next)));
    }
}

#[inline]
fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}

#[cfg(feature = "face-detect")]
fn select_faces(faces: &[DetectedFace], indices: Option<&[usize]>) -> Vec<DetectedFace> {
    match indices {
        Some(list) if !list.is_empty() => list
            .iter()
            .filter_map(|&idx| faces.get(idx).cloned())
            .collect(),
        _ => faces.to_vec(),
    }
}

#[cfg(feature = "face-detect")]
fn face_summary_regions(img: &WorkingImage, faces: &[DetectedFace]) -> Vec<DetectedMaskRegion> {
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    faces
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let x0 = (f.box_px[0] / wf).clamp(0.0, 1.0);
            let y0 = (f.box_px[1] / hf).clamp(0.0, 1.0);
            let x1 = (f.box_px[2] / wf).clamp(0.0, 1.0);
            let y1 = (f.box_px[3] / hf).clamp(0.0, 1.0);
            DetectedMaskRegion {
                id: format!("face_{}", i + 1),
                label: format!("Face {}", i + 1),
                confidence: round4(f.score.clamp(0.0, 1.0)),
                bounds: DetectedMaskBounds {
                    x: round4(x0),
                    y: round4(y0),
                    width: round4((x1 - x0).max(0.01)),
                    height: round4((y1 - y0).max(0.01)),
                },
                shape: json!({
                    "id": format!("sh_face_{}", i + 1),
                    "kind": "radial",
                    "mode": "add",
                    "enabled": true,
                    "strength": 1.0,
                    "cx": round4(0.5 * (x0 + x1)),
                    "cy": round4(0.5 * (y0 + y1)),
                    "rx": round4(0.5 * (x1 - x0).max(0.02)),
                    "ry": round4(0.5 * (y1 - y0).max(0.02)),
                    "angle": 0.0,
                    "feather": 0.5
                }),
                range: json!({}),
                floor_b: 0.0,
            }
        })
        .collect()
}

// ---- Lips (`MaskTarget::Lips`) -------------------------------------------------------------

/// Auto lip-care mask detector (`retouchRole: "lips"`, `role: "custom"`).
#[cfg(feature = "face-detect")]
pub fn detect_lips_auto(
    img: &WorkingImage,
    opts: DetectOptions<'_>,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let all = extract_faces(img)?;
    let selected = select_faces(&all, opts.face_indices);
    let mut resp = build_lips_for_faces(img, &selected);
    let scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    resp.suggested_op = resp.suggested_op.map(|o| scale_op_intensity(&o, scale));
    resp.suggested_ops = resp
        .suggested_ops
        .into_iter()
        .map(|o| scale_op_intensity(&o, scale))
        .collect();
    Ok(resp)
}

#[cfg(feature = "face-detect")]
pub fn build_lips_for_faces(img: &WorkingImage, faces: &[DetectedFace]) -> DetectMasksResponse {
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let mut regions = Vec::new();
    let mut shapes = Vec::new();

    for (fi, face) in faces.iter().enumerate() {
        if face.landmarks.len() < 468 || shapes.len() + 2 > MAX_MASK_SHAPES {
            continue;
        }
        let outer: Vec<[f32; 2]> = OUTER_LIPS
            .iter()
            .map(|&idx| {
                [
                    round4((face.landmarks[idx][0] / wf).clamp(-0.2, 1.2)),
                    round4((face.landmarks[idx][1] / hf).clamp(-0.2, 1.2)),
                ]
            })
            .collect();
        let inner: Vec<[f32; 2]> = INNER_LIPS
            .iter()
            .map(|&idx| {
                [
                    round4((face.landmarks[idx][0] / wf).clamp(-0.2, 1.2)),
                    round4((face.landmarks[idx][1] / hf).clamp(-0.2, 1.2)),
                ]
            })
            .collect();
        let bounds = bounds_from_norm(&outer);
        let feather = round4(((bounds.width.max(bounds.height)) * 0.08).clamp(0.003, 0.015));

        let outer_shape = json!({
            "id": format!("sh_lips_outer_{}", fi + 1),
            "kind": "polygon",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "points": outer,
            "feather": feather
        });
        shapes.push(outer_shape.clone());

        // Subtract inner mouth cavity if mouth is visibly open
        let mouth_h = (face.landmarks[14][1] - face.landmarks[13][1]).abs();
        let mouth_w = (face.landmarks[291][0] - face.landmarks[61][0])
            .hypot(face.landmarks[291][1] - face.landmarks[61][1])
            .max(1.0);
        if mouth_h / mouth_w > 0.09 {
            shapes.push(json!({
                "id": format!("sh_lips_inner_{}", fi + 1),
                "kind": "polygon",
                "mode": "subtract",
                "enabled": true,
                "strength": 1.0,
                "points": inner,
                "feather": round4((feather * 0.7).max(0.002))
            }));
        }

        regions.push(DetectedMaskRegion {
            id: format!("lips_{}", fi + 1),
            label: format!("Lips {}", fi + 1),
            confidence: round4(face.score.clamp(0.0, 1.0)),
            bounds,
            shape: outer_shape,
            range: json!({}),
            floor_b: 0.0,
        });
    }

    let suggested_op = build_lips_op_from_shapes(&shapes);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

pub fn detect_lips_from_seed(
    img: &WorkingImage,
    seed: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    if img.width < 4 || img.height < 4 || img.data.is_empty() {
        return None;
    }
    let sx = seed.0.clamp(0.0, 1.0);
    let sy = seed.1.clamp(0.0, 1.0);
    let rx = 0.055f32;
    let ry = 0.025f32;
    let id = format!("sh_lips_seed_{}", index + 1);
    Some(DetectedMaskRegion {
        id: id.clone(),
        label: format!("Lips {}", index + 1),
        confidence: 0.8,
        bounds: DetectedMaskBounds {
            x: round4((sx - rx).clamp(0.0, 1.0)),
            y: round4((sy - ry).clamp(0.0, 1.0)),
            width: round4((rx * 2.0).min(1.0)),
            height: round4((ry * 2.0).min(1.0)),
        },
        shape: json!({
            "id": id,
            "kind": "radial",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "cx": round4(sx),
            "cy": round4(sy),
            "rx": rx,
            "ry": ry,
            "angle": 0.0,
            "feather": 0.45
        }),
        range: json!({}),
        floor_b: 0.0,
    })
}

pub fn build_suggested_lips_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    build_lips_op_from_shapes(&shapes)
}

fn build_lips_op_from_shapes(shapes: &[Value]) -> Option<EditOp> {
    if shapes.is_empty() {
        return None;
    }
    let op = EditOp {
        id: "op_lips_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Lip care".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "lips",
            "opacity": 80,
            "invert": false,
            "mask": { "shapes": shapes },
            "ops": [
                { "id": "sub_1", "op": "vibrance", "enabled": true, "params": { "value": 14 } },
                { "id": "sub_2", "op": "contrast", "enabled": true, "params": { "value": 8 } },
                { "id": "sub_3", "op": "highlights", "enabled": true, "params": { "value": 8 } }
            ]
        }),
        extra: BTreeMap::new(),
    };
    parse_op(&op).ok()?;
    Some(op)
}

// ---- 3D Studio Dodge & Burn (`MaskTarget::DodgeBurn`) --------------------------------------

#[cfg(feature = "face-detect")]
pub fn detect_dodge_burn_auto(
    img: &WorkingImage,
    opts: DetectOptions<'_>,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let all = extract_faces(img)?;
    let selected = select_faces(&all, opts.face_indices);
    let mut resp = build_dodge_burn_for_faces(img, &selected);
    let scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    resp.suggested_op = resp.suggested_op.map(|o| scale_op_intensity(&o, scale));
    resp.suggested_ops = resp
        .suggested_ops
        .into_iter()
        .map(|o| scale_op_intensity(&o, scale))
        .collect();
    Ok(resp)
}

#[cfg(feature = "face-detect")]
pub fn build_dodge_burn_for_faces(
    img: &WorkingImage,
    faces: &[DetectedFace],
) -> DetectMasksResponse {
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let mut dodge_shapes = Vec::new();
    let mut burn_shapes = Vec::new();
    let mut regions = Vec::new();
    let mut skin_refs = Vec::new();

    for (fi, face) in faces.iter().enumerate() {
        if face.landmarks.len() < 468 {
            continue;
        }
        if let Some(sr) = face.skin_ref {
            skin_refs.push(sr);
        }
        let lm = &face.landmarks;
        let fw = ((face.box_px[2] - face.box_px[0]).max(1.0)) / wf;
        let fh = ((face.box_px[3] - face.box_px[1]).max(1.0)) / hf;
        let pt = |idx: usize| -> [f32; 2] {
            [
                round4((lm[idx][0] / wf).clamp(0.0, 1.0)),
                round4((lm[idx][1] / hf).clamp(0.0, 1.0)),
            ]
        };
        let rad = |id: String, c: [f32; 2], rx: f32, ry: f32, angle: f32| {
            json!({
                "id": id,
                "kind": "radial",
                "mode": "add",
                "enabled": true,
                "strength": 1.0,
                "cx": c[0],
                "cy": c[1],
                "rx": round4(rx.clamp(0.01, 0.35)),
                "ry": round4(ry.clamp(0.01, 0.35)),
                "angle": round2(angle),
                "feather": 0.78
            })
        };
        let roll_deg = face.roll_rad.to_degrees();
        let n = fi + 1;

        // 3D Dodge zones: forehead center (151), nose bridge (6..1), upper cheekbones (50, 280), chin (199)
        let dodge_items = [
            (
                format!("sh_dodge_forehead_{n}"),
                pt(151),
                fw * 0.22,
                fh * 0.09,
                roll_deg,
            ),
            (
                format!("sh_dodge_nose_{n}"),
                pt(195),
                fw * 0.055,
                fh * 0.16,
                roll_deg,
            ),
            (
                format!("sh_dodge_cheek_r_{n}"),
                pt(118),
                fw * 0.13,
                fh * 0.06,
                roll_deg - 15.0,
            ),
            (
                format!("sh_dodge_cheek_l_{n}"),
                pt(347),
                fw * 0.13,
                fh * 0.06,
                roll_deg + 15.0,
            ),
            (
                format!("sh_dodge_chin_{n}"),
                pt(199),
                fw * 0.10,
                fh * 0.05,
                roll_deg,
            ),
        ];
        for (id, c, rx, ry, ang) in dodge_items {
            if dodge_shapes.len() < MAX_MASK_SHAPES {
                dodge_shapes.push(rad(id, c, rx, ry, ang));
            }
        }

        // 3D Burn zones: cheek hollows (187, 411), jawline sides (172, 397), temples (127, 356)
        let burn_items = [
            (
                format!("sh_burn_hollow_r_{n}"),
                pt(187),
                fw * 0.11,
                fh * 0.08,
                roll_deg + 20.0,
            ),
            (
                format!("sh_burn_hollow_l_{n}"),
                pt(411),
                fw * 0.11,
                fh * 0.08,
                roll_deg - 20.0,
            ),
            (
                format!("sh_burn_jaw_r_{n}"),
                pt(172),
                fw * 0.10,
                fh * 0.12,
                roll_deg,
            ),
            (
                format!("sh_burn_jaw_l_{n}"),
                pt(397),
                fw * 0.10,
                fh * 0.12,
                roll_deg,
            ),
            (
                format!("sh_burn_temple_r_{n}"),
                pt(127),
                fw * 0.08,
                fh * 0.11,
                roll_deg,
            ),
            (
                format!("sh_burn_temple_l_{n}"),
                pt(356),
                fw * 0.08,
                fh * 0.11,
                roll_deg,
            ),
        ];
        for (id, c, rx, ry, ang) in burn_items {
            if burn_shapes.len() < MAX_MASK_SHAPES {
                burn_shapes.push(rad(id, c, rx, ry, ang));
            }
        }

        let x0 = (face.box_px[0] / wf).clamp(0.0, 1.0);
        let y0 = (face.box_px[1] / hf).clamp(0.0, 1.0);
        let x1 = (face.box_px[2] / wf).clamp(0.0, 1.0);
        let y1 = (face.box_px[3] / hf).clamp(0.0, 1.0);
        regions.push(DetectedMaskRegion {
            id: format!("dodge_burn_{n}"),
            label: format!("3D Dodge & Burn {n}"),
            confidence: round4(face.score.clamp(0.0, 1.0)),
            bounds: DetectedMaskBounds {
                x: round4(x0),
                y: round4(y0),
                width: round4((x1 - x0).max(0.01)),
                height: round4((y1 - y0).max(0.01)),
            },
            shape: dodge_shapes[0].clone(),
            range: skin_range_from_refs(face.skin_ref.as_slice()),
            floor_b: 0.0,
        });
    }

    let range = skin_range_from_refs(&skin_refs);
    let ops = build_dodge_burn_ops(&dodge_shapes, &burn_shapes, &range);
    let suggested_op = ops.first().cloned();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops: ops,
    }
}

pub fn detect_dodge_burn_from_seed(
    img: &WorkingImage,
    seeds: &[MaskSeedPoint],
) -> (Vec<DetectedMaskRegion>, Vec<EditOp>) {
    if img.width < 4 || img.height < 4 || img.data.is_empty() || seeds.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let mut dodge_shapes = Vec::new();
    let mut burn_shapes = Vec::new();
    let mut regions = Vec::new();
    let mut refs = Vec::new();
    for (idx, s) in seeds.iter().enumerate() {
        let sx = s.x.clamp(0.0, 1.0);
        let sy = s.y.clamp(0.0, 1.0);
        let px = ((sx * img.width as f32).round() as usize).min(img.width as usize - 1);
        let py = ((sy * img.height as f32).round() as usize).min(img.height as usize - 1);
        refs.push(linear_rgb_to_oklab(img.data[py * img.width as usize + px]));
        let d_shape = json!({
            "id": format!("sh_dodge_seed_{}", idx + 1),
            "kind": "radial",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "cx": round4(sx),
            "cy": round4(sy),
            "rx": 0.08,
            "ry": 0.12,
            "angle": 0.0,
            "feather": 0.8
        });
        let b_shape = json!({
            "id": format!("sh_burn_seed_{}", idx + 1),
            "kind": "radial",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "cx": round4((sx + 0.1).clamp(0.0, 1.0)),
            "cy": round4((sy + 0.05).clamp(0.0, 1.0)),
            "rx": 0.07,
            "ry": 0.10,
            "angle": 0.0,
            "feather": 0.8
        });
        dodge_shapes.push(d_shape.clone());
        burn_shapes.push(b_shape);
        regions.push(DetectedMaskRegion {
            id: format!("dodge_burn_seed_{}", idx + 1),
            label: format!("3D Dodge & Burn {}", idx + 1),
            confidence: 0.78,
            bounds: DetectedMaskBounds {
                x: round4((sx - 0.1).clamp(0.0, 1.0)),
                y: round4((sy - 0.12).clamp(0.0, 1.0)),
                width: 0.2,
                height: 0.24,
            },
            shape: d_shape,
            range: skin_range_from_refs(&refs),
            floor_b: 0.0,
        });
    }
    let range = skin_range_from_refs(&refs);
    let ops = build_dodge_burn_ops(&dodge_shapes, &burn_shapes, &range);
    (regions, ops)
}

fn build_dodge_burn_ops(
    dodge_shapes: &[Value],
    burn_shapes: &[Value],
    range: &Value,
) -> Vec<EditOp> {
    let mut ops = Vec::new();
    if !dodge_shapes.is_empty() {
        let dodge = EditOp {
            id: "op_dodge_1".into(),
            op: "masked".into(),
            enabled: true,
            label: Some("3D Dodge (Highlights)".into()),
            params: json!({
                "role": "custom",
                "retouchRole": "dodge",
                "opacity": 75,
                "invert": false,
                "mask": { "shapes": dodge_shapes, "range": range },
                "ops": [{ "id": "sub_1", "op": "exposure", "enabled": true, "params": { "ev": 0.18 } }]
            }),
            extra: BTreeMap::new(),
        };
        if parse_op(&dodge).is_ok() {
            ops.push(dodge);
        }
    }
    if !burn_shapes.is_empty() {
        let burn = EditOp {
            id: "op_burn_1".into(),
            op: "masked".into(),
            enabled: true,
            label: Some("3D Burn (Contour)".into()),
            params: json!({
                "role": "custom",
                "retouchRole": "burn",
                "opacity": 75,
                "invert": false,
                "mask": { "shapes": burn_shapes, "range": range },
                "ops": [{ "id": "sub_1", "op": "exposure", "enabled": true, "params": { "ev": -0.18 } }]
            }),
            extra: BTreeMap::new(),
        };
        if parse_op(&burn).is_ok() {
            ops.push(burn);
        }
    }
    ops
}

// ---- Quick Portrait (`MaskTarget::QuickPortrait`) ------------------------------------------

/// Single-pass 1-click portrait optimizer (`A71`, `E41`, `E45`, Design 010 M6).
#[cfg(feature = "face-detect")]
pub fn detect_quick_portrait_auto(
    img: &WorkingImage,
    opts: DetectOptions<'_>,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let all_faces = extract_faces(img)?;
    Ok(build_quick_portrait_for_faces(img, &all_faces, opts))
}

#[cfg(feature = "face-detect")]
pub fn build_quick_portrait_for_faces(
    img: &WorkingImage,
    all_faces: &[DetectedFace],
    opts: DetectOptions<'_>,
) -> DetectMasksResponse {
    let regions = face_summary_regions(img, all_faces);
    let selected = select_faces(all_faces, opts.face_indices);
    if selected.is_empty() {
        return DetectMasksResponse {
            method: DetectMasksMethod::AutoFace,
            regions,
            suggested_op: None,
            suggested_ops: Vec::new(),
        };
    }

    let scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    let mut ops = Vec::new();

    // Canonical E41 order: spotHeal -> skin -> underEyes -> eyes -> teeth (if smiling)
    if let Some(op) = blemish::build_blemishes_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    let (_, skin_shapes, skin_range) = skin::build_skin_for_faces(img, &selected);
    if let Some(op) = skin::build_suggested_skin_op_from_parts(&skin_shapes, &skin_range) {
        ops.push(scale_op_intensity(&op, scale));
    }
    let (ue_regions, ue_shadows) = skin::build_under_eyes_for_faces(img, &selected);
    if let Some(op) = skin::build_suggested_under_eyes_op(&ue_regions, ue_shadows) {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = eyes::build_eyes_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = super::faces::build_teeth_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }

    let suggested_op = ops.first().cloned();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops: ops,
    }
}

pub fn detect_quick_portrait_from_seed(
    img: &WorkingImage,
    seeds: &[MaskSeedPoint],
    opts: DetectOptions<'_>,
) -> (Vec<DetectedMaskRegion>, Vec<EditOp>) {
    let scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    let mut skin_regions = Vec::new();
    let mut ue_regions = Vec::new();
    let mut eye_regions = Vec::new();
    for (idx, s) in seeds.iter().enumerate() {
        if let Some(r) = skin::detect_skin_from_seed(img, (s.x, s.y), idx) {
            skin_regions.push(r);
        }
        if let Some(r) = skin::detect_under_eye_from_seed(img, (s.x, (s.y + 0.05).min(1.0)), idx) {
            ue_regions.push(r);
        }
        if let Some(r) = eyes::detect_eye_from_seed(img, (s.x, (s.y - 0.05).max(0.0)), idx) {
            eye_regions.push(r);
        }
    }
    let mut ops = Vec::new();
    if let Some(op) = skin::build_suggested_skin_op(&skin_regions) {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) =
        skin::build_suggested_under_eyes_op(&ue_regions, skin::DEFAULT_UNDER_EYE_SHADOWS)
    {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = eyes::build_suggested_eyes_op(&eye_regions) {
        ops.push(scale_op_intensity(&op, scale));
    }
    (skin_regions, ops)
}

// ---- Professional 6-Stage Beauty Suite (`MaskTarget::BeautySuite`) -------------------------

fn style_multipliers(style: PortraitStyle) -> (f32, f32, Value) {
    match style {
        PortraitStyle::Natural => (0.85, 0.70, json!({ "jawSlim": 8, "eyeSize": 5 })),
        PortraitStyle::Studio => (
            1.0,
            1.0,
            json!({ "jawSlim": 14, "cheekWidth": -6, "eyeSize": 10, "noseWidth": -8, "smile": 8 }),
        ),
        PortraitStyle::Editorial => (
            1.2,
            1.25,
            json!({ "jawSlim": 18, "cheekWidth": -10, "eyeSize": 12, "eyeTilt": 8, "noseWidth": -10, "lipFullness": 10 }),
        ),
    }
}

/// Single-pass 6-stage Studio Beauty suite (`A71`, `A78`, `E41`, `E45`, Design 010 M6).
#[cfg(feature = "face-detect")]
pub fn detect_beauty_suite_auto(
    img: &WorkingImage,
    opts: DetectOptions<'_>,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let all_faces = extract_faces(img)?;
    Ok(build_beauty_suite_for_faces(img, &all_faces, opts))
}

#[cfg(feature = "face-detect")]
pub fn build_beauty_suite_for_faces(
    img: &WorkingImage,
    all_faces: &[DetectedFace],
    opts: DetectOptions<'_>,
) -> DetectMasksResponse {
    let regions = face_summary_regions(img, all_faces);
    let selected = select_faces(all_faces, opts.face_indices);
    if selected.is_empty() {
        return DetectMasksResponse {
            method: DetectMasksMethod::AutoFace,
            regions,
            suggested_op: None,
            suggested_ops: Vec::new(),
        };
    }

    let base_scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    let (style_mul, db_mul, contour_sliders) = style_multipliers(opts.style);
    let scale = base_scale * style_mul;
    let db_scale = base_scale * db_mul;
    let mut ops = Vec::new();

    // Stage 1: Blemishes (spotHeal)
    if let Some(op) = blemish::build_blemishes_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, base_scale));
    }
    // Stage 2: Skin & Under-eyes
    let (_, skin_shapes, skin_range) = skin::build_skin_for_faces(img, &selected);
    if let Some(op) = skin::build_suggested_skin_op_from_parts(&skin_shapes, &skin_range) {
        ops.push(scale_op_intensity(&op, scale));
    }
    let (ue_regions, ue_shadows) = skin::build_under_eyes_for_faces(img, &selected);
    if let Some(op) = skin::build_suggested_under_eyes_op(&ue_regions, ue_shadows) {
        ops.push(scale_op_intensity(&op, scale));
    }
    // Stage 3: Wrinkles (5 facial zones)
    if let Some(op) = wrinkles::build_wrinkles_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    // Stage 4: Eyes + Iris + Teeth (if open smile) + Lips
    if let Some(op) = eyes::build_eyes_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = eyes::build_iris_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = super::faces::build_teeth_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    if let Some(op) = build_lips_for_faces(img, &selected).suggested_op {
        ops.push(scale_op_intensity(&op, scale));
    }
    // Stage 5: 3D Studio Dodge & Burn
    for op in build_dodge_burn_for_faces(img, &selected).suggested_ops {
        ops.push(scale_op_intensity(&op, db_scale));
    }
    // Stage 6: Subtle Diffeomorphic Face Contours (always last so retouched masks co-warp, E41)
    let contour_res = contour::build_face_contour_for_faces(img, &selected);
    if let Some(op) = contour::build_suggested_face_contour_op_with_sliders(
        &contour_res.regions,
        Some(&contour_sliders),
    ) {
        ops.push(scale_op_intensity(&op, base_scale));
    }

    let suggested_op = ops.first().cloned();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops: ops,
    }
}

pub fn detect_beauty_suite_from_seed(
    img: &WorkingImage,
    seeds: &[MaskSeedPoint],
    opts: DetectOptions<'_>,
) -> (Vec<DetectedMaskRegion>, Vec<EditOp>) {
    let base_scale = opts.intensity / DEFAULT_PORTRAIT_INTENSITY;
    let (style_mul, db_mul, contour_sliders) = style_multipliers(opts.style);
    let scale = base_scale * style_mul;

    let (regions, mut ops) = detect_quick_portrait_from_seed(img, seeds, opts);
    let wr_regions: Vec<_> = seeds
        .iter()
        .enumerate()
        .filter_map(|(i, s)| wrinkles::detect_wrinkles_from_seed(img, (s.x, s.y), i))
        .collect();
    if let Some(op) = wrinkles::build_suggested_wrinkles_op(&wr_regions) {
        ops.push(scale_op_intensity(&op, scale));
    }
    let lip_regions: Vec<_> = seeds
        .iter()
        .enumerate()
        .filter_map(|(i, s)| detect_lips_from_seed(img, (s.x, (s.y + 0.1).min(1.0)), i))
        .collect();
    if let Some(op) = build_suggested_lips_op(&lip_regions) {
        ops.push(scale_op_intensity(&op, scale));
    }
    let (_, db_ops) = detect_dodge_burn_from_seed(img, seeds);
    for op in db_ops {
        ops.push(scale_op_intensity(&op, base_scale * db_mul));
    }
    let fc_regions: Vec<_> = seeds
        .iter()
        .enumerate()
        .filter_map(|(i, s)| contour::detect_face_contour_from_seed(img, (s.x, s.y), i))
        .collect();
    if let Some(op) =
        contour::build_suggested_face_contour_op_with_sliders(&fc_regions, Some(&contour_sliders))
    {
        ops.push(scale_op_intensity(&op, base_scale));
    }
    let _ = blemish::build_suggested_spot_heal_op(&[]);
    (regions, ops)
}

#[cfg(feature = "face-detect")]
fn bounds_from_norm(pts: &[[f32; 2]]) -> DetectedMaskBounds {
    let mut min_x = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &[x, y] in pts {
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }
    DetectedMaskBounds {
        x: round4(min_x.clamp(0.0, 1.0)),
        y: round4(min_y.clamp(0.0, 1.0)),
        width: round4((max_x - min_x).clamp(0.01, 1.0)),
        height: round4((max_y - min_y).clamp(0.01, 1.0)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::detect_portrait_masks_with_options;
    use crate::model::MaskTarget;

    #[test]
    fn seed_lips_dodge_burn_quick_and_beauty_suite_validate_and_scale() {
        let img = WorkingImage {
            width: 64,
            height: 64,
            data: vec![[0.52, 0.36, 0.27]; 64 * 64],
            icc: None,
            was_gray: false,
        };
        let seeds = [MaskSeedPoint { x: 0.5, y: 0.5 }];

        let lips = detect_portrait_masks_with_options(
            &img,
            MaskTarget::Lips,
            Some(&seeds),
            DetectOptions::default(),
        )
        .expect("lips");
        assert_eq!(
            lips.suggested_op.as_ref().unwrap().params["retouchRole"],
            "lips"
        );
        parse_op(lips.suggested_op.as_ref().unwrap()).unwrap();

        let db = detect_portrait_masks_with_options(
            &img,
            MaskTarget::DodgeBurn,
            Some(&seeds),
            DetectOptions::default(),
        )
        .expect("dodgeBurn");
        assert_eq!(db.suggested_ops.len(), 2);
        assert_eq!(db.suggested_ops[0].params["retouchRole"], "dodge");
        assert_eq!(db.suggested_ops[1].params["retouchRole"], "burn");
        for op in &db.suggested_ops {
            parse_op(op).unwrap();
        }

        let quick = detect_portrait_masks_with_options(
            &img,
            MaskTarget::QuickPortrait,
            Some(&seeds),
            DetectOptions {
                face_indices: None,
                intensity: 90.0,
                style: PortraitStyle::Natural,
            },
        )
        .expect("quickPortrait");
        assert!(quick.suggested_ops.len() >= 3);
        for op in &quick.suggested_ops {
            parse_op(op).unwrap();
        }

        let beauty = detect_portrait_masks_with_options(
            &img,
            MaskTarget::BeautySuite,
            Some(&seeds),
            DetectOptions {
                face_indices: None,
                intensity: 75.0,
                style: PortraitStyle::Editorial,
            },
        )
        .expect("beautySuite");
        assert!(beauty.suggested_ops.len() >= 7);
        assert_eq!(beauty.suggested_ops.last().unwrap().op, "faceContour");
        for op in &beauty.suggested_ops {
            parse_op(op).unwrap();
        }
    }

    #[cfg(feature = "face-detect")]
    #[test]
    fn single_pass_beauty_suite_respects_face_indices_and_canonical_order() {
        let img = WorkingImage {
            width: 120,
            height: 120,
            data: vec![[0.50, 0.34, 0.24]; 120 * 120],
            icc: None,
            was_gray: false,
        };
        let mk_face = |cx: f32| {
            let mut lms = vec![[cx, 60.0f32]; 468];
            for (i, p) in lms.iter_mut().enumerate() {
                let a = (i as f32) * 0.13;
                *p = [cx + a.cos() * 18.0, 60.0 + a.sin() * 24.0];
            }
            lms[454] = [cx + 20.0, 60.0];
            lms[234] = [cx - 20.0, 60.0];
            lms[10] = [cx, 30.0];
            lms[9] = [cx, 44.0];
            DetectedFace {
                box_px: [cx - 22.0, 26.0, cx + 22.0, 94.0],
                score: 0.94,
                roll_rad: 0.0,
                landmarks: lms,
                sclera_ref: Some((0.82, 0.02)),
                skin_ref: Some([0.66, 0.06, 0.08]),
            }
        };
        let faces = [mk_face(36.0), mk_face(84.0)];
        let res = build_beauty_suite_for_faces(
            &img,
            &faces,
            DetectOptions {
                face_indices: Some(&[1]),
                intensity: 60.0,
                style: PortraitStyle::Studio,
            },
        );
        // Summary regions list both faces so UI keeps full person selector
        assert_eq!(res.regions.len(), 2);
        // Last op is faceContour with ONLY the selected 1 face (E41)
        let fc = res.suggested_ops.last().unwrap();
        assert_eq!(fc.op, "faceContour");
        assert_eq!(fc.params["faces"].as_array().unwrap().len(), 1);
        for op in &res.suggested_ops {
            parse_op(op).expect("all beauty ops validate");
        }
    }
}
