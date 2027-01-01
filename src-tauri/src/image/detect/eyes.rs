//! Local eye-brightening (sclera + clarity) and iris-pop mask detectors (`A71`, Design 010 M1).
//!
//! - Auto mode (`face-detect` feature): consumes [`super::faces::extract_faces`] to extract
//!   eyelash-inset eye polygons (for `MaskTarget::Eyes`) and dark-centroid radial iris circles
//!   (for `MaskTarget::Iris`) calibrated against each face's sclera white-point and skin tone.
//! - Seed mode (pure Rust, 0 new crates): accepts normalized click coordinates on one or more
//!   eyes and fits an almond eye polygon or radial iris region from local Oklab luminance & chroma.

use super::{median_f32, round4};
#[cfg(feature = "face-detect")]
use super::{point_in_polygon, polygon_bounds};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Default subtle eye-brightening slider values (Design 010 §2 E42).
pub const DEFAULT_EYES_RED_REDUCE: f32 = 35.0;
pub const DEFAULT_EYES_YELLOW_REDUCE: f32 = 20.0;
pub const DEFAULT_EYES_LIFT: f32 = 15.0;
pub const DEFAULT_EYES_WARMTH_PRESERVE: f32 = 45.0;
pub const DEFAULT_EYES_SHARPEN_AMOUNT: f32 = 25.0;
pub const DEFAULT_EYES_SHARPEN_RADIUS: f32 = 0.7;

/// Default glasses glare suppression values (Design 011 M2, `E51`).
pub const DEFAULT_GLASSES_HIGHLIGHTS: f32 = -45.0;
pub const DEFAULT_GLASSES_YELLOW_REDUCE: f32 = 25.0;
pub const DEFAULT_GLASSES_RED_REDUCE: f32 = 25.0;
pub const DEFAULT_GLASSES_CONTRAST: f32 = -10.0;

/// Default subtle eye catchlight values (Design 011 M2, `E51`).
pub const DEFAULT_CATCHLIGHT_EXPOSURE: f32 = 0.55;
pub const DEFAULT_CATCHLIGHT_WHITES: f32 = 25.0;
pub const DEFAULT_CATCHLIGHT_OPACITY: f32 = 55.0;

/// Default subtle iris clarity/vibrance slider values (`target: "iris"`).
pub const DEFAULT_IRIS_SHARPEN_AMOUNT: f32 = 30.0;
pub const DEFAULT_IRIS_SHARPEN_RADIUS: f32 = 0.7;
pub const DEFAULT_IRIS_SHADOWS: f32 = 14.0;
pub const DEFAULT_IRIS_VIBRANCE: f32 = 12.0;

#[cfg(feature = "face-detect")]
pub fn detect_eyes_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_eyes_for_faces(img, &faces))
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_eyes_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> crate::model::DetectMasksResponse {
    use super::faces::{LEFT_EYE, RIGHT_EYE};
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        for (side_name, indices) in [("Right eye", RIGHT_EYE), ("Left eye", LEFT_EYE)] {
            let contour: [[f32; 2]; 16] = indices.map(|i| face.landmarks[i]);
            let idx = regions.len();
            let label = if faces.len() == 1 {
                side_name.to_owned()
            } else {
                format!("{side_name} {}", face_idx + 1)
            };
            if let Some(region) =
                region_from_eye_contour(img, &contour, face.sclera_ref, face.skin_ref, idx, &label)
            {
                regions.push(region);
            }
        }
    }

    let suggested_op = build_suggested_eyes_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

#[cfg(feature = "face-detect")]
pub fn detect_iris_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_iris_for_faces(img, &faces))
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_iris_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> crate::model::DetectMasksResponse {
    use super::faces::{LEFT_EYE, RIGHT_EYE};
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        for (side_name, indices) in [("Right iris", RIGHT_EYE), ("Left iris", LEFT_EYE)] {
            let contour: [[f32; 2]; 16] = indices.map(|i| face.landmarks[i]);
            let idx = regions.len();
            let label = if faces.len() == 1 {
                side_name.to_owned()
            } else {
                format!("{side_name} {}", face_idx + 1)
            };
            if let Some(region) =
                iris_region_from_eye_contour(img, &contour, face.sclera_ref, idx, &label)
            {
                regions.push(region);
            }
        }
    }

    let suggested_op = build_suggested_iris_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

#[cfg(feature = "face-detect")]
pub fn detect_glasses_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_glasses_for_faces(img, &faces))
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_glasses_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> crate::model::DetectMasksResponse {
    use super::faces::{LEFT_EYE, RIGHT_EYE};
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let w = img.width as usize;
    let h = img.height as usize;
    let wf = w.max(1) as f32;
    let hf = h.max(1) as f32;
    let long_side = wf.max(hf);
    let mut regions = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        let cos_r = face.roll_rad.cos();
        let sin_r = face.roll_rad.sin();
        let ex = [cos_r, sin_r];
        let ey = [-sin_r, cos_r];

        for (side_name, indices, sign_out) in [
            ("Right lens", RIGHT_EYE, -1.0f32),
            ("Left lens", LEFT_EYE, 1.0f32),
        ] {
            let contour: [[f32; 2]; 16] = indices.map(|i| face.landmarks[i]);
            let eye_w = (contour[8][0] - contour[0][0]).hypot(contour[8][1] - contour[0][1]);
            if eye_w < 8.0 {
                continue;
            }
            let (ecx, ecy) = polygon_centroid(&contour);
            // Center slightly below pupil and shifted outward from nose bridge.
            let lcx = ecx + ex[0] * (sign_out * 0.08 * eye_w) + ey[0] * (0.14 * eye_w);
            let lcy = ecy + ex[1] * (sign_out * 0.08 * eye_w) + ey[1] * (0.14 * eye_w);
            let rx_px = 0.98 * eye_w;
            let ry_px = 0.72 * eye_w;

            // 12-point rounded rectangular lens contour (superellipse n=2.6).
            let mut poly_px = Vec::with_capacity(12);
            for k in 0..12 {
                let theta = (k as f32) * std::f32::consts::TAU / 12.0;
                let ct = theta.cos();
                let st = theta.sin();
                let lx = ct.signum() * ct.abs().powf(0.78) * rx_px;
                let ly = st.signum() * st.abs().powf(0.78) * ry_px;
                poly_px.push([lcx + ex[0] * lx + ey[0] * ly, lcy + ex[1] * lx + ey[1] * ly]);
            }

            let Some((min_x, min_y, max_x, max_y)) = polygon_bounds(&poly_px, w, h) else {
                continue;
            };
            let norm_pts: Vec<[f32; 2]> = poly_px
                .iter()
                .map(|&[x, y]| {
                    [
                        round4((x / wf).clamp(-0.2, 1.2)),
                        round4((y / hf).clamp(-0.2, 1.2)),
                    ]
                })
                .collect();
            let feather = round4((0.06 * eye_w / long_side).clamp(0.003, 0.015));
            let idx = regions.len();
            let label = if faces.len() == 1 {
                side_name.to_owned()
            } else {
                format!("{side_name} {}", face_idx + 1)
            };
            let shape = json!({
                "id": format!("sh_glasses_{}", idx + 1),
                "kind": "polygon",
                "mode": "add",
                "enabled": true,
                "strength": 1.0,
                "feather": feather,
                "points": norm_pts,
            });
            let range = json!({
                "l": { "min": 0.72, "max": 1.0, "feather": 0.08 }
            });
            regions.push(DetectedMaskRegion {
                id: format!("glasses_{}", idx + 1),
                label,
                confidence: round4(face.score.clamp(0.65, 0.94)),
                bounds: DetectedMaskBounds {
                    x: round4(min_x as f32 / wf),
                    y: round4(min_y as f32 / hf),
                    width: round4(((max_x + 1 - min_x) as f32 / wf).clamp(0.002, 1.0)),
                    height: round4(((max_y + 1 - min_y) as f32 / hf).clamp(0.002, 1.0)),
                },
                shape,
                range,
                floor_b: 0.02,
            });
        }
    }

    let suggested_op = build_suggested_glasses_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

#[cfg(feature = "face-detect")]
pub fn detect_catchlight_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_catchlight_for_faces(img, &faces))
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_catchlight_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> crate::model::DetectMasksResponse {
    use super::faces::{LEFT_EYE, RIGHT_EYE};
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let mut regions = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        let cos_r = face.roll_rad.cos();
        let sin_r = face.roll_rad.sin();
        let ex = [cos_r, sin_r];
        let ey = [-sin_r, cos_r];

        for (side_name, indices) in [("Right eye", RIGHT_EYE), ("Left eye", LEFT_EYE)] {
            let contour: [[f32; 2]; 16] = indices.map(|i| face.landmarks[i]);
            let Some(iris) =
                iris_region_from_eye_contour(img, &contour, face.sclera_ref, 0, side_name)
            else {
                continue;
            };
            let icx = iris.shape["cx"].as_f64().unwrap_or(0.5) as f32 * wf;
            let icy = iris.shape["cy"].as_f64().unwrap_or(0.5) as f32 * hf;
            let r_px = (iris.shape["rx"].as_f64().unwrap_or(0.01) as f32 * wf).max(2.0);

            // Two tiny soft radial catchlights in the upper quadrant (10:30 primary & 1:30 fill).
            for (tag, ox_f, oy_f, r_scale, strength, feather) in [
                ("1030", -0.36f32, -0.36f32, 0.26f32, 1.0f32, 0.75f32),
                ("0130", 0.34f32, -0.34f32, 0.18f32, 0.55f32, 0.80f32),
            ] {
                let cx = icx + ex[0] * (ox_f * r_px) + ey[0] * (oy_f * r_px);
                let cy = icy + ex[1] * (ox_f * r_px) + ey[1] * (oy_f * r_px);
                let cl_r = (r_scale * r_px).max(1.2);
                let cx_n = round4((cx / wf).clamp(0.0, 1.0));
                let cy_n = round4((cy / hf).clamp(0.0, 1.0));
                let rx = round4((cl_r / wf).clamp(0.001, 0.10));
                let ry = round4((cl_r / hf).clamp(0.001, 0.10));
                let idx = regions.len();
                let label = if faces.len() == 1 {
                    format!("{side_name} catchlight ({tag})")
                } else {
                    format!("{side_name} {} catchlight ({tag})", face_idx + 1)
                };
                let shape = json!({
                    "id": format!("sh_catchlight_{}", idx + 1),
                    "kind": "radial",
                    "mode": "add",
                    "enabled": true,
                    "strength": strength,
                    "cx": cx_n,
                    "cy": cy_n,
                    "rx": rx,
                    "ry": ry,
                    "angle": 0.0,
                    "feather": feather,
                });
                regions.push(DetectedMaskRegion {
                    id: format!("catchlight_{}", idx + 1),
                    label,
                    confidence: iris.confidence,
                    bounds: DetectedMaskBounds {
                        x: round4((cx_n - rx).clamp(0.0, 1.0)),
                        y: round4((cy_n - ry).clamp(0.0, 1.0)),
                        width: round4((rx * 2.0).min(1.0)),
                        height: round4((ry * 2.0).min(1.0)),
                    },
                    shape,
                    range: json!({}),
                    floor_b: 0.0,
                });
            }
        }
    }

    let suggested_op = build_suggested_catchlight_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

/// Pure-Rust Stage B seed glasses-glare detector (manual click fallback).
pub fn detect_glasses_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    if img.width < 8 || img.height < 8 || img.data.is_empty() {
        return None;
    }
    let sx = seed_norm.0.clamp(0.0, 1.0);
    let sy = seed_norm.1.clamp(0.0, 1.0);
    let rx = 0.075f32;
    let ry = 0.055f32;
    let shape = json!({
        "id": format!("sh_glasses_{}", index + 1),
        "kind": "radial",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "cx": round4(sx),
        "cy": round4(sy),
        "rx": rx,
        "ry": ry,
        "angle": 0.0,
        "feather": 0.35,
    });
    let range = json!({
        "l": { "min": 0.72, "max": 1.0, "feather": 0.08 }
    });
    Some(DetectedMaskRegion {
        id: format!("glasses_{}", index + 1),
        label: format!("Lens {}", index + 1),
        confidence: 0.80,
        bounds: DetectedMaskBounds {
            x: round4((sx - rx).clamp(0.0, 1.0)),
            y: round4((sy - ry).clamp(0.0, 1.0)),
            width: round4((rx * 2.0).min(1.0)),
            height: round4((ry * 2.0).min(1.0)),
        },
        shape,
        range,
        floor_b: 0.02,
    })
}

/// Pure-Rust Stage B seed catchlight detector (places 10:30 + 1:30 catchlights on clicked eye).
pub fn detect_catchlight_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Vec<DetectedMaskRegion> {
    let Some(fit) = fit_eye_around_seed(img, seed_norm) else {
        return Vec::new();
    };
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let r_px = (0.85 * fit.hy).clamp(0.32 * fit.hx, 0.56 * fit.hx).max(2.0);
    let mut out = Vec::with_capacity(2);
    for (sub_i, (ox_f, oy_f, r_scale, strength, feather)) in [
        (-0.36f32, -0.36f32, 0.26f32, 1.0f32, 0.75f32),
        (0.34f32, -0.34f32, 0.18f32, 0.55f32, 0.80f32),
    ]
    .into_iter()
    .enumerate()
    {
        let cl_r = (r_scale * r_px).max(1.2);
        let cx_n = round4(((fit.cx + ox_f * r_px) / wf).clamp(0.0, 1.0));
        let cy_n = round4(((fit.cy + oy_f * r_px) / hf).clamp(0.0, 1.0));
        let rx = round4((cl_r / wf).clamp(0.001, 0.10));
        let ry = round4((cl_r / hf).clamp(0.001, 0.10));
        let seq = index * 2 + sub_i + 1;
        let shape = json!({
            "id": format!("sh_catchlight_{seq}"),
            "kind": "radial",
            "mode": "add",
            "enabled": true,
            "strength": strength,
            "cx": cx_n,
            "cy": cy_n,
            "rx": rx,
            "ry": ry,
            "angle": 0.0,
            "feather": feather,
        });
        out.push(DetectedMaskRegion {
            id: format!("catchlight_{seq}"),
            label: format!("Catchlight {seq}"),
            confidence: round4(fit.confidence),
            bounds: DetectedMaskBounds {
                x: round4((cx_n - rx).clamp(0.0, 1.0)),
                y: round4((cy_n - ry).clamp(0.0, 1.0)),
                width: round4((rx * 2.0).min(1.0)),
                height: round4((ry * 2.0).min(1.0)),
            },
            shape,
            range: json!({}),
            floor_b: 0.0,
        });
    }
    out
}

/// Builds a validated glasses-glare reduction `masked` [`EditOp`] (`role: "custom"`,
/// `retouchRole: "glasses"`, `A77`, `E51`).
pub fn build_suggested_glasses_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let op = EditOp {
        id: "op_glasses_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Glasses glare".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "glasses",
            "opacity": 85,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": {
                    "l": { "min": 0.72, "max": 1.0, "feather": 0.08 }
                }
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "highlights",
                    "enabled": true,
                    "params": { "value": DEFAULT_GLASSES_HIGHLIGHTS }
                },
                {
                    "id": "sub_2",
                    "op": "neutralize",
                    "enabled": true,
                    "params": {
                        "yellowReduce": DEFAULT_GLASSES_YELLOW_REDUCE,
                        "redReduce": DEFAULT_GLASSES_RED_REDUCE,
                        "floorB": 0.02,
                        "warmthPreserve": 30,
                        "lift": 0
                    }
                },
                {
                    "id": "sub_3",
                    "op": "contrast",
                    "enabled": true,
                    "params": { "value": DEFAULT_GLASSES_CONTRAST }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a validated eye-catchlight `masked` [`EditOp`] (`role: "eyes"`,
/// `retouchRole: "catchlight"`, `A77`, `E51`).
pub fn build_suggested_catchlight_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let op = EditOp {
        id: "op_catchlight_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Eye catchlights".into()),
        params: json!({
            "role": "eyes",
            "retouchRole": "catchlight",
            "opacity": DEFAULT_CATCHLIGHT_OPACITY,
            "invert": false,
            "mask": {
                "shapes": shapes
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "exposure",
                    "enabled": true,
                    "params": { "ev": DEFAULT_CATCHLIGHT_EXPOSURE }
                },
                {
                    "id": "sub_2",
                    "op": "whites",
                    "enabled": true,
                    "params": { "value": DEFAULT_CATCHLIGHT_WHITES }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a calibrated eye polygon region from a 16-point eye contour (MediaPipe topology).
#[cfg(feature = "face-detect")]
fn region_from_eye_contour(
    img: &WorkingImage,
    contour: &[[f32; 2]; 16],
    sclera_ref: Option<(f32, f32)>,
    skin_ref: Option<[f32; 3]>,
    index: usize,
    label: &str,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    let wf = w as f32;
    let hf = h as f32;
    let long_side = wf.max(hf);

    // Corner-to-corner width (indices 0 & 8) and lid-center opening height (indices 4 & 12).
    let eye_w = (contour[8][0] - contour[0][0]).hypot(contour[8][1] - contour[0][1]);
    let eye_h = (contour[12][0] - contour[4][0]).hypot(contour[12][1] - contour[4][1]);
    if eye_w < 8.0 || eye_h < 2.2 || (eye_h / eye_w) < 0.13 {
        return None;
    }

    let (cx, cy) = polygon_centroid(contour);
    // Inset slightly toward eye center to keep eyelashes and eyelid rims cleanly protected.
    let inset: Vec<[f32; 2]> = contour
        .iter()
        .map(|&[x, y]| [cx + (x - cx) * 0.94, cy + (y - cy) * 0.92])
        .collect();

    let (min_x, min_y, max_x, max_y) = polygon_bounds(&inset, w, h)?;
    let (sclera_l, sclera_a, sclera_b, sclera_count, total_count) =
        measure_eye_oklab(img, &inset, min_x, min_y, max_x, max_y);
    if total_count < 6 {
        return None;
    }

    let b_ref = sclera_ref
        .map(|(_, b)| b)
        .or(sclera_b)
        .unwrap_or(0.025)
        .clamp(0.0, 0.10);
    let floor_b = round4((b_ref * 0.85).clamp(0.0, 0.07));

    // Calibrate red protection between sclera `a` and surrounding eyelid/skin `a`.
    let a_sclera = sclera_a.unwrap_or(0.015);
    let a_skin = skin_ref.map(|s| s[1]).unwrap_or(0.075);
    let a_max = if a_skin > a_sclera + 0.015 {
        (a_sclera * 0.35 + a_skin * 0.65).clamp(0.045, 0.115)
    } else {
        0.075
    };
    let l_min = sclera_l
        .map(|l| (l * 0.24).clamp(0.12, 0.20))
        .unwrap_or(0.14);

    let feather = round4((0.0015 + 0.08 * (eye_h / long_side)).clamp(0.0015, 0.006));
    let norm_pts: Vec<[f32; 2]> = inset
        .iter()
        .map(|&[x, y]| {
            [
                round4((x / wf).clamp(0.0, 1.0)),
                round4((y / hf).clamp(0.0, 1.0)),
            ]
        })
        .collect();

    let bx = round4(min_x as f32 / wf);
    let by = round4(min_y as f32 / hf);
    let bw = round4(((max_x + 1 - min_x) as f32 / wf).clamp(0.001, 1.0));
    let bh = round4(((max_y + 1 - min_y) as f32 / hf).clamp(0.001, 1.0));
    let sclera_ratio = (sclera_count as f32 / total_count as f32).clamp(0.0, 1.0);
    let confidence = round4((0.60 + 0.35 * sclera_ratio).clamp(0.55, 0.96));

    let id = format!("eye_{}", index + 1);
    let shape = json!({
        "id": format!("sh_eye_{}", index + 1),
        "kind": "polygon",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "feather": feather,
        "points": norm_pts,
    });
    let range = json!({
        "l": { "min": round4(l_min), "max": 0.94, "feather": 0.06 },
        "a": { "max": round4(a_max), "feather": 0.025 }
    });

    Some(DetectedMaskRegion {
        id,
        label: label.to_owned(),
        confidence,
        bounds: DetectedMaskBounds {
            x: bx,
            y: by,
            width: bw,
            height: bh,
        },
        shape,
        range,
        floor_b,
    })
}

/// Estimates the iris circle inside a detected 16-point eye contour by locating the weighted
/// dark-to-midtone centroid across the central 65% of the eye opening.
#[cfg(feature = "face-detect")]
fn iris_region_from_eye_contour(
    img: &WorkingImage,
    contour: &[[f32; 2]; 16],
    sclera_ref: Option<(f32, f32)>,
    index: usize,
    label: &str,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    let wf = w as f32;
    let hf = h as f32;

    let dx = contour[8][0] - contour[0][0];
    let dy = contour[8][1] - contour[0][1];
    let eye_w = dx.hypot(dy);
    let eye_h = (contour[12][0] - contour[4][0]).hypot(contour[12][1] - contour[4][1]);
    if eye_w < 8.0 || eye_h < 2.5 || (eye_h / eye_w) < 0.14 {
        return None;
    }

    let (mid_x, mid_y) = polygon_centroid(contour);
    let ux = dx / eye_w;
    let uy = dy / eye_w;
    let (min_x, min_y, max_x, max_y) = polygon_bounds(contour, w, h)?;

    let sclera_l = sclera_ref.map(|(l, _)| l).unwrap_or(0.68);
    let mut w_sum = 0.0f32;
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut count = 0usize;

    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            if !point_in_polygon(px, py, contour) {
                continue;
            }
            // Stay within the central 65% along the eye's horizontal axis to ignore corner shadows.
            let proj = (px - mid_x) * ux + (py - mid_y) * uy;
            if proj.abs() > 0.325 * eye_w {
                continue;
            }
            let [l, _, _] = linear_rgb_to_oklab(img.data[y * w + x]);
            if l < sclera_l - 0.08 {
                let weight = (sclera_l - l).max(0.02);
                sx += px * weight;
                sy += py * weight;
                w_sum += weight;
                count += 1;
            }
        }
    }

    let (icx, icy) = if count >= 4 && w_sum > 1e-4 {
        (sx / w_sum, sy / w_sum)
    } else {
        (mid_x, mid_y)
    };
    let r_px = (0.46 * eye_h).clamp(0.15 * eye_w, 0.28 * eye_w).max(2.0);
    let rx = round4((r_px / wf).clamp(0.002, 0.25));
    let ry = round4((r_px / hf).clamp(0.002, 0.25));
    let cx_n = round4((icx / wf).clamp(0.0, 1.0));
    let cy_n = round4((icy / hf).clamp(0.0, 1.0));
    let floor_b = round4(
        sclera_ref
            .map(|(_, b)| (b * 0.85).clamp(0.0, 0.07))
            .unwrap_or(0.02),
    );

    let id = format!("iris_{}", index + 1);
    let shape = json!({
        "id": format!("sh_iris_{}", index + 1),
        "kind": "radial",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "cx": cx_n,
        "cy": cy_n,
        "rx": rx,
        "ry": ry,
        "angle": 0.0,
        "feather": 0.35,
    });
    let range = json!({
        "l": { "min": 0.08, "max": 0.80, "feather": 0.06 }
    });

    Some(DetectedMaskRegion {
        id,
        label: label.to_owned(),
        confidence: if count >= 4 { 0.88 } else { 0.72 },
        bounds: DetectedMaskBounds {
            x: round4((cx_n - rx).clamp(0.0, 1.0)),
            y: round4((cy_n - ry).clamp(0.0, 1.0)),
            width: round4((rx * 2.0).min(1.0)),
            height: round4((ry * 2.0).min(1.0)),
        },
        shape,
        range,
        floor_b,
    })
}

/// Pure-Rust Stage B smart-seed eye detector for manual click fallback (0 new crates).
pub fn detect_eye_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    let fit = fit_eye_around_seed(img, seed_norm)?;
    let wf = img.width as f32;
    let hf = img.height as f32;
    let long_side = wf.max(hf);

    // 12-point almond contour centered at (cx, cy) with half-axes (hx, hy).
    let mut pts = Vec::with_capacity(12);
    for i in 0..12 {
        let theta = (i as f32) * std::f32::consts::TAU / 12.0;
        let cos_t = theta.cos();
        let sin_t = theta.sin();
        // Almond taper: pinch vertical height smoothly toward the outer/inner corners.
        let y_scale = 1.0 - 0.25 * cos_t * cos_t;
        let x = ((fit.cx + cos_t * fit.hx) / wf).clamp(0.0, 1.0);
        let y = ((fit.cy + sin_t * fit.hy * y_scale) / hf).clamp(0.0, 1.0);
        pts.push([round4(x), round4(y)]);
    }

    let feather = round4((0.0015 + 0.08 * ((2.0 * fit.hy) / long_side)).clamp(0.0015, 0.006));
    let id = format!("eye_{}", index + 1);
    let label = if index == 0 {
        "Eye".to_owned()
    } else {
        format!("Eye {}", index + 1)
    };
    let shape = json!({
        "id": format!("sh_eye_{}", index + 1),
        "kind": "polygon",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "feather": feather,
        "points": pts,
    });
    let range = json!({
        "l": { "min": round4(fit.l_min), "max": 0.94, "feather": 0.06 },
        "a": { "max": round4(fit.a_max), "feather": 0.025 }
    });

    Some(DetectedMaskRegion {
        id,
        label,
        confidence: round4(fit.confidence),
        bounds: DetectedMaskBounds {
            x: round4(((fit.cx - fit.hx) / wf).clamp(0.0, 1.0)),
            y: round4(((fit.cy - fit.hy) / hf).clamp(0.0, 1.0)),
            width: round4(((2.0 * fit.hx) / wf).clamp(0.002, 1.0)),
            height: round4(((2.0 * fit.hy) / hf).clamp(0.002, 1.0)),
        },
        shape,
        range,
        floor_b: round4(fit.floor_b),
    })
}

/// Pure-Rust Stage B smart-seed iris detector for manual click fallback (0 new crates).
pub fn detect_iris_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    let fit = fit_eye_around_seed(img, seed_norm)?;
    let wf = img.width as f32;
    let hf = img.height as f32;
    let r_px = (0.85 * fit.hy).clamp(0.32 * fit.hx, 0.56 * fit.hx).max(2.0);
    let cx_n = round4((fit.cx / wf).clamp(0.0, 1.0));
    let cy_n = round4((fit.cy / hf).clamp(0.0, 1.0));
    let rx = round4((r_px / wf).clamp(0.002, 0.25));
    let ry = round4((r_px / hf).clamp(0.002, 0.25));

    let id = format!("iris_{}", index + 1);
    let label = if index == 0 {
        "Iris".to_owned()
    } else {
        format!("Iris {}", index + 1)
    };
    let shape = json!({
        "id": format!("sh_iris_{}", index + 1),
        "kind": "radial",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "cx": cx_n,
        "cy": cy_n,
        "rx": rx,
        "ry": ry,
        "angle": 0.0,
        "feather": 0.35,
    });
    let range = json!({
        "l": { "min": 0.08, "max": 0.80, "feather": 0.06 }
    });

    Some(DetectedMaskRegion {
        id,
        label,
        confidence: round4(fit.confidence),
        bounds: DetectedMaskBounds {
            x: round4((cx_n - rx).clamp(0.0, 1.0)),
            y: round4((cy_n - ry).clamp(0.0, 1.0)),
            width: round4((rx * 2.0).min(1.0)),
            height: round4((ry * 2.0).min(1.0)),
        },
        shape,
        range,
        floor_b: round4(fit.floor_b),
    })
}

/// Builds a validated, ready-to-save `masked` [`EditOp`] (`role: "eyes"`) from detected eye regions.
pub fn build_suggested_eyes_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }

    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let mut l_min = f32::INFINITY;
    let mut l_max = 0.94f32;
    let mut l_feather = 0.06f32;
    let mut a_max = f32::NEG_INFINITY;
    let mut a_feather = 0.025f32;
    let mut floor_sum = 0.0f32;
    let mut weight_sum = 0.0f32;

    for r in regions {
        if let Some(l) = r.range.get("l") {
            if let Some(v) = l.get("min").and_then(Value::as_f64) {
                l_min = l_min.min(v as f32);
            }
            if let Some(v) = l.get("max").and_then(Value::as_f64) {
                l_max = l_max.max(v as f32);
            }
            if let Some(v) = l.get("feather").and_then(Value::as_f64) {
                l_feather = l_feather.max(v as f32);
            }
        }
        if let Some(a) = r.range.get("a") {
            if let Some(v) = a.get("max").and_then(Value::as_f64) {
                a_max = a_max.max(v as f32);
            }
            if let Some(v) = a.get("feather").and_then(Value::as_f64) {
                a_feather = a_feather.max(v as f32);
            }
        }
        let w = r.confidence.max(0.1);
        floor_sum += r.floor_b * w;
        weight_sum += w;
    }

    let l_min = if l_min.is_finite() {
        round4(l_min.clamp(0.08, 0.45))
    } else {
        0.14
    };
    let l_max = round4(l_max.clamp(l_min, 0.98));
    let l_feather = round4(l_feather.clamp(0.04, 0.12));
    let a_max = if a_max.is_finite() {
        round4(a_max.clamp(0.03, 0.15))
    } else {
        0.075
    };
    let a_feather = round4(a_feather.clamp(0.01, 0.08));
    let floor_b = round4((floor_sum / weight_sum.max(1e-6)).clamp(0.0, 0.07));

    let op = EditOp {
        id: "op_eyes_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Eye brightening".into()),
        params: json!({
            "role": "eyes",
            "opacity": 100,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": {
                    "l": { "min": l_min, "max": l_max, "feather": l_feather },
                    "a": { "max": a_max, "feather": a_feather }
                }
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "neutralize",
                    "enabled": true,
                    "params": {
                        "yellowReduce": DEFAULT_EYES_YELLOW_REDUCE,
                        "redReduce": DEFAULT_EYES_RED_REDUCE,
                        "floorB": floor_b,
                        "warmthPreserve": DEFAULT_EYES_WARMTH_PRESERVE,
                        "lift": DEFAULT_EYES_LIFT
                    }
                },
                {
                    "id": "sub_2",
                    "op": "sharpen",
                    "enabled": true,
                    "params": {
                        "amount": DEFAULT_EYES_SHARPEN_AMOUNT,
                        "radius": DEFAULT_EYES_SHARPEN_RADIUS
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };

    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a validated, ready-to-save iris clarity/pop `masked` [`EditOp`] (`role: "eyes"`,
/// `retouchRole: "iris"`, `A77`).
pub fn build_suggested_iris_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }

    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let op = EditOp {
        id: "op_iris_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Iris clarity".into()),
        params: json!({
            "role": "eyes",
            "retouchRole": "iris",
            "opacity": 100,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": {
                    "l": { "min": 0.08, "max": 0.80, "feather": 0.06 }
                }
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "sharpen",
                    "enabled": true,
                    "params": {
                        "amount": DEFAULT_IRIS_SHARPEN_AMOUNT,
                        "radius": DEFAULT_IRIS_SHARPEN_RADIUS
                    }
                },
                {
                    "id": "sub_2",
                    "op": "shadows",
                    "enabled": true,
                    "params": { "value": DEFAULT_IRIS_SHADOWS }
                },
                {
                    "id": "sub_3",
                    "op": "vibrance",
                    "enabled": true,
                    "params": { "value": DEFAULT_IRIS_VIBRANCE }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };

    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

struct SeedEyeFit {
    cx: f32,
    cy: f32,
    hx: f32,
    hy: f32,
    l_min: f32,
    a_max: f32,
    floor_b: f32,
    confidence: f32,
}

fn fit_eye_around_seed(img: &WorkingImage, seed_norm: (f32, f32)) -> Option<SeedEyeFit> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 8 || h < 8 || img.data.len() != w * h {
        return None;
    }

    let min_side = w.min(h) as f32;
    let roi_half = ((0.06 * min_side).clamp(16.0, 96.0)).round() as isize;
    let sx0 = (seed_norm.0 * w as f32).clamp(0.0, (w - 1) as f32);
    let sy0 = (seed_norm.1 * h as f32).clamp(0.0, (h - 1) as f32);
    let sxi = sx0.round() as isize;
    let syi = sy0.round() as isize;

    let x0 = (sxi - roi_half).clamp(0, w as isize - 1) as usize;
    let y0 = (syi - roi_half).clamp(0, h as isize - 1) as usize;
    let x1 = (sxi + roi_half).clamp(0, w as isize - 1) as usize;
    let y1 = (syi + roi_half).clamp(0, h as isize - 1) as usize;
    let rw = x1 - x0 + 1;
    let rh = y1 - y0 + 1;
    if rw < 6 || rh < 6 {
        return None;
    }

    // Snap toward local dark pupil/iris center within 35% of the ROI radius.
    let snap_r = ((roi_half as f32) * 0.35).max(3.0);
    let mut best_cx = sx0;
    let mut best_cy = sy0;
    let mut best_dark_w = 0.0f32;
    let mut dark_x = 0.0f32;
    let mut dark_y = 0.0f32;

    let mut sclera_ls = Vec::new();
    let mut sclera_as = Vec::new();
    let mut sclera_bs = Vec::new();
    let mut skin_as = Vec::new();

    for y in y0..=y1 {
        let py = y as f32 + 0.5;
        for x in x0..=x1 {
            let px = x as f32 + 0.5;
            let dist = (px - sx0).hypot(py - sy0);
            let [l, a, b] = linear_rgb_to_oklab(img.data[y * w + x]);
            if dist <= snap_r && l < 0.38 {
                let w_dark = (0.40 - l) * (1.0 - 0.5 * dist / snap_r);
                dark_x += px * w_dark;
                dark_y += py * w_dark;
                best_dark_w += w_dark;
            }
            if dist <= roi_half as f32 * 0.75 && l >= 0.38 && a <= 0.065 && b.abs() <= 0.14 {
                sclera_ls.push(l);
                sclera_as.push(a);
                sclera_bs.push(b);
            } else if dist >= roi_half as f32 * 0.65 && (0.20..=0.82).contains(&l) {
                skin_as.push(a);
            }
        }
    }

    if best_dark_w > 0.25 {
        best_cx = dark_x / best_dark_w;
        best_cy = dark_y / best_dark_w;
    }

    // Measure horizontal and vertical eye opening from sclera + iris cluster around snapped center.
    let mut min_ex = best_cx;
    let mut max_ex = best_cx;
    let mut min_ey = best_cy;
    let mut max_ey = best_cy;
    let sclera_l_thr = if sclera_ls.len() >= 6 {
        median_f32(&mut sclera_ls)
    } else {
        0.58
    };
    let a_sclera = if sclera_as.len() >= 6 {
        median_f32(&mut sclera_as)
    } else {
        0.015
    };
    let b_sclera = if sclera_bs.len() >= 6 {
        median_f32(&mut sclera_bs)
    } else {
        0.025
    };
    let a_skin = if skin_as.len() >= 8 {
        median_f32(&mut skin_as)
    } else {
        0.075
    };

    let mut eye_pixels = 0usize;
    let max_hx = (roi_half as f32 * 0.80).max(5.0);
    let max_hy = (roi_half as f32 * 0.45).max(3.0);
    for y in y0..=y1 {
        let py = y as f32 + 0.5;
        if (py - best_cy).abs() > max_hy {
            continue;
        }
        for x in x0..=x1 {
            let px = x as f32 + 0.5;
            if (px - best_cx).abs() > max_hx {
                continue;
            }
            let [l, a, _] = linear_rgb_to_oklab(img.data[y * w + x]);
            let is_eye_interior = (l < sclera_l_thr * 0.55 && (px - best_cx).abs() <= max_hy * 1.3)
                || (l >= sclera_l_thr * 0.72 && a <= (a_sclera + 0.035).min(a_skin - 0.008));
            if is_eye_interior {
                min_ex = min_ex.min(px);
                max_ex = max_ex.max(px);
                min_ey = min_ey.min(py);
                max_ey = max_ey.max(py);
                eye_pixels += 1;
            }
        }
    }

    let default_hx = (0.024 * min_side).clamp(6.0, 48.0);
    let default_hy = (default_hx * 0.40).max(3.0);
    let (cx, cy, hx, hy, confidence) = if eye_pixels >= 10 {
        let raw_hx = (0.5 * (max_ex - min_ex)).clamp(4.0, max_hx);
        let raw_hy = (0.5 * (max_ey - min_ey)).clamp(raw_hx * 0.24, raw_hx * 0.55);
        let cx = 0.5 * (min_ex + max_ex);
        let cy = 0.5 * (min_ey + max_ey);
        (cx, cy, raw_hx, raw_hy, 0.80)
    } else {
        (best_cx, best_cy, default_hx, default_hy, 0.60)
    };

    let a_max = if a_skin > a_sclera + 0.015 {
        (a_sclera * 0.35 + a_skin * 0.65).clamp(0.045, 0.115)
    } else {
        0.075
    };
    let l_min = (sclera_l_thr * 0.24).clamp(0.12, 0.20);
    let floor_b = (b_sclera * 0.85).clamp(0.0, 0.07);

    Some(SeedEyeFit {
        cx,
        cy,
        hx,
        hy,
        l_min,
        a_max,
        floor_b,
        confidence,
    })
}

#[cfg(feature = "face-detect")]
fn polygon_centroid(pts: &[[f32; 2]]) -> (f32, f32) {
    let n = pts.len().max(1) as f32;
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    for &[x, y] in pts {
        sx += x;
        sy += y;
    }
    (sx / n, sy / n)
}

#[cfg(feature = "face-detect")]
fn measure_eye_oklab(
    img: &WorkingImage,
    poly: &[[f32; 2]],
    min_x: usize,
    min_y: usize,
    max_x: usize,
    max_y: usize,
) -> (Option<f32>, Option<f32>, Option<f32>, usize, usize) {
    let w = img.width as usize;
    let mut total = 0usize;
    let mut candidates: Vec<(f32, f32, f32)> = Vec::new();
    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            if !point_in_polygon(px, py, poly) {
                continue;
            }
            total += 1;
            let [l, a, b] = linear_rgb_to_oklab(img.data[y * w + x]);
            if l >= 0.30 && a <= 0.075 && b.abs() <= 0.15 {
                candidates.push((l, a, b));
            }
        }
    }
    if candidates.len() < 4 {
        return (None, None, None, candidates.len(), total);
    }
    candidates.sort_by(|x, y| y.0.total_cmp(&x.0));
    let keep = ((candidates.len() as f32) * 0.40).ceil() as usize;
    let keep = keep.clamp(3, candidates.len());
    let mut ls: Vec<f32> = candidates[..keep].iter().map(|c| c.0).collect();
    let mut as_: Vec<f32> = candidates[..keep].iter().map(|c| c.1).collect();
    let mut bs: Vec<f32> = candidates[..keep].iter().map(|c| c.2).collect();
    (
        Some(median_f32(&mut ls)),
        Some(median_f32(&mut as_)),
        Some(median_f32(&mut bs)),
        candidates.len(),
        total,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::detect_portrait_masks;
    use crate::image::edit::ops::parse_op;
    use crate::model::{DetectMasksMethod, MaskSeedPoint, MaskTarget};

    fn synthetic_eye_image() -> WorkingImage {
        let (w, h) = (160u32, 120u32);
        // Warm skin background
        let mut data = vec![[0.28, 0.14, 0.09]; (w * h) as usize];
        // Paint an almond-shaped eye centered at (80, 60) with warm sclera and dark iris/pupil.
        let (cx, cy) = (80.0f32, 60.0f32);
        for y in 48..=72 {
            for x in 56..=104 {
                let nx = (x as f32 - cx) / 20.0;
                let ny = (y as f32 - cy) / 9.0;
                if nx * nx + ny * ny <= 1.0 {
                    let iris_r = ((x as f32 - cx).hypot(y as f32 - cy)) / 7.5;
                    data[(y * w + x) as usize] = if iris_r <= 0.45 {
                        [0.01, 0.01, 0.01] // pupil
                    } else if iris_r <= 1.0 {
                        [0.07, 0.09, 0.14] // blue-gray iris
                    } else {
                        [0.58, 0.50, 0.42] // slightly warm/reddish sclera
                    };
                }
            }
        }
        WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        }
    }

    #[test]
    fn seed_eye_and_iris_detectors_produce_valid_calibrated_ops() {
        let img = synthetic_eye_image();
        let seeds = [MaskSeedPoint { x: 0.5, y: 0.5 }];

        let eye_resp = detect_portrait_masks(&img, MaskTarget::Eyes, Some(&seeds))
            .expect("eye seed detection succeeds");
        assert_eq!(eye_resp.method, DetectMasksMethod::Seed);
        assert_eq!(eye_resp.regions.len(), 1);
        assert!(eye_resp.regions[0].confidence >= 0.6);
        let op = eye_resp.suggested_op.expect("suggested eye op");
        assert_eq!(eye_resp.suggested_ops.len(), 1);
        assert_eq!(op.params["role"], "eyes");
        assert!(op.params.get("retouchRole").is_none());
        parse_op(&op).expect("suggested eye op validates");

        let iris_resp = detect_portrait_masks(&img, MaskTarget::Iris, Some(&seeds))
            .expect("iris seed detection succeeds");
        assert_eq!(iris_resp.method, DetectMasksMethod::Seed);
        assert_eq!(iris_resp.regions.len(), 1);
        let iris_op = iris_resp.suggested_op.expect("suggested iris op");
        assert_eq!(iris_op.params["role"], "eyes");
        assert_eq!(iris_op.params["retouchRole"], "iris");
        assert_eq!(iris_op.params["mask"]["shapes"][0]["kind"], "radial");
        parse_op(&iris_op).expect("suggested iris op validates");

        let glasses_resp = detect_portrait_masks(&img, MaskTarget::Glasses, Some(&seeds))
            .expect("glasses seed detection succeeds");
        let glasses_op = glasses_resp.suggested_op.expect("suggested glasses op");
        assert_eq!(glasses_op.params["role"], "custom");
        assert_eq!(glasses_op.params["retouchRole"], "glasses");
        parse_op(&glasses_op).expect("suggested glasses op validates");

        let cl_resp = detect_portrait_masks(&img, MaskTarget::Catchlight, Some(&seeds))
            .expect("catchlight seed detection succeeds");
        assert_eq!(cl_resp.regions.len(), 2);
        let cl_op = cl_resp.suggested_op.expect("suggested catchlight op");
        assert_eq!(cl_op.params["role"], "eyes");
        assert_eq!(cl_op.params["retouchRole"], "catchlight");
        assert_eq!(cl_op.params["opacity"], DEFAULT_CATCHLIGHT_OPACITY);
        parse_op(&cl_op).expect("suggested catchlight op validates");
    }

    #[cfg(feature = "face-detect")]
    #[test]
    fn auto_eyes_and_iris_run_cleanly_on_blank_image() {
        let img = WorkingImage {
            width: 128,
            height: 96,
            data: vec![[0.2, 0.25, 0.3]; 128 * 96],
            icc: None,
            was_gray: false,
        };
        let eyes = detect_eyes_auto(&img).expect("auto eyes succeeds");
        assert_eq!(eyes.method, DetectMasksMethod::AutoFace);
        assert!(eyes.regions.is_empty());
        assert!(eyes.suggested_op.is_none());
        assert!(eyes.suggested_ops.is_empty());

        let iris = detect_iris_auto(&img).expect("auto iris succeeds");
        assert_eq!(iris.method, DetectMasksMethod::AutoFace);
        assert!(iris.regions.is_empty());
        assert!(iris.suggested_op.is_none());
        assert!(iris.suggested_ops.is_empty());
    }
}
