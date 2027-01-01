//! Local skin-smoothing (`MaskTarget::Skin`) and under-eye circle reduction
//! (`MaskTarget::UnderEyes`) detectors (`A69`, `A71`, `A73`, `A77`, Design 010 M3).
//!
//! - Auto mode (`face-detect` feature): uses [`super::faces::extract_faces`] to build face-oval
//!   skin masks with eye/eyebrow/lip subtract cutouts and an adaptive Oklab skin-tone gate across
//!   Fitzpatrick I–VI (no hardcoded RGB skin thresholds), plus cheek-calibrated under-eye crescent
//!   polygons directly below each lower eyelid.
//! - Seed mode (pure Rust, 0 new crates): builds an adaptive radial skin or under-eye mask
//!   calibrated around the clicked seed point.

use super::{median_f32, round4};
#[cfg(feature = "face-detect")]
use super::{point_in_polygon, polygon_bounds};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
#[cfg(feature = "face-detect")]
use crate::image::edit::ops::MAX_MASK_SHAPES;
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Default subtle skin-smoothing values (Design 010 M3).
pub const DEFAULT_SKIN_SMOOTHNESS: f32 = 32.0;
pub const DEFAULT_SKIN_TEXTURE_PRESERVE: f32 = 72.0;
pub const DEFAULT_SKIN_COLOR_EVENNESS: f32 = 25.0;
pub const DEFAULT_SKIN_SHINE_REDUCE: f32 = 18.0;
pub const DEFAULT_SKIN_RADIUS: f32 = 1.5;
pub const DEFAULT_SKIN_EDGE_PROTECT: f32 = 65.0;

/// Default subtle skin-tone equalization values (`A81`, Design 011 M2).
pub const DEFAULT_SKIN_TONE_UNIFORMITY: f32 = 35.0;
pub const DEFAULT_SKIN_TONE_REDNESS_REDUCE: f32 = 30.0;

/// Default subtle under-eye reduction values (Design 010 M3).
pub const DEFAULT_UNDER_EYE_SMOOTHNESS: f32 = 24.0;
pub const DEFAULT_UNDER_EYE_TEXTURE_PRESERVE: f32 = 75.0;
pub const DEFAULT_UNDER_EYE_COLOR_EVENNESS: f32 = 35.0;
pub const DEFAULT_UNDER_EYE_RADIUS: f32 = 1.3;
pub const DEFAULT_UNDER_EYE_EDGE_PROTECT: f32 = 60.0;
pub const DEFAULT_UNDER_EYE_SHADOWS: f32 = 22.0;
pub const DEFAULT_UNDER_EYE_LIFT: f32 = 18.0;
pub const DEFAULT_UNDER_EYE_RED_REDUCE: f32 = 15.0;

/// Lower eyelid indices along MediaPipe 468 right & left eye contours (outer -> inner).
#[cfg(feature = "face-detect")]
const RIGHT_LOWER_LID: [usize; 9] = [33, 7, 163, 144, 145, 153, 154, 155, 133];
#[cfg(feature = "face-detect")]
const LEFT_LOWER_LID: [usize; 9] = [263, 249, 390, 373, 374, 380, 381, 382, 362];

/// Automatic face-oval skin mask detector with feature cutouts & adaptive Oklab skin gate (`A71`).
#[cfg(feature = "face-detect")]
pub fn detect_skin_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    use super::faces::extract_faces;
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let faces = extract_faces(img)?;
    let (regions, shapes, range) = build_skin_for_faces(img, &faces);
    let suggested_op = build_suggested_skin_op_from_parts(&shapes, &range);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    Ok(DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    })
}

/// Builds skin regions, combined add+subtract shapes and union Oklab skin range for `faces`.
#[cfg(feature = "face-detect")]
pub(crate) fn build_skin_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> (Vec<DetectedMaskRegion>, Vec<Value>, Value) {
    use super::faces::{FACE_OVAL, LEFT_EYE, LEFT_EYEBROW, OUTER_LIPS, RIGHT_EYE, RIGHT_EYEBROW};

    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let long_side = wf.max(hf);

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();
    let mut shapes: Vec<Value> = Vec::new();
    let mut skin_refs: Vec<[f32; 3]> = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        // Reserve 1 add + up to 5 subtract shapes per face within MAX_MASK_SHAPES (32).
        if shapes.len() >= MAX_MASK_SHAPES {
            break;
        }
        let oval_px: Vec<[f32; 2]> = FACE_OVAL.iter().map(|&i| face.landmarks[i]).collect();
        let Some((min_x, min_y, max_x, max_y)) =
            polygon_bounds(&oval_px, img.width as usize, img.height as usize)
        else {
            continue;
        };
        let face_w = (face.box_px[2] - face.box_px[0]).max(16.0);
        let feather = round4((0.025 * face_w / long_side).clamp(0.006, 0.022));
        let cutout_feather = round4((0.012 * face_w / long_side).clamp(0.003, 0.012));

        let oval_norm = normalize_poly(&oval_px, wf, hf);
        let add_shape = json!({
            "id": format!("sh_skin_{}", face_idx + 1),
            "kind": "polygon",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "feather": feather,
            "points": oval_norm,
        });
        shapes.push(add_shape.clone());

        let skin_ref = face.skin_ref.unwrap_or([0.62, 0.06, 0.08]);
        skin_refs.push(skin_ref);
        let face_range = skin_range_from_refs(&[skin_ref]);

        let label = if faces.len() == 1 {
            "Skin".to_owned()
        } else {
            format!("Skin {}", face_idx + 1)
        };
        regions.push(DetectedMaskRegion {
            id: format!("skin_{}", face_idx + 1),
            label,
            confidence: round4(face.score.clamp(0.65, 0.96)),
            bounds: DetectedMaskBounds {
                x: round4(min_x as f32 / wf),
                y: round4(min_y as f32 / hf),
                width: round4(((max_x + 1 - min_x) as f32 / wf).clamp(0.001, 1.0)),
                height: round4(((max_y + 1 - min_y) as f32 / hf).clamp(0.001, 1.0)),
            },
            shape: add_shape,
            range: face_range,
            floor_b: 0.0,
        });

        // Subtract eyes, eyebrows and outer lips so lashes, brows and lips stay razor-sharp.
        let cutouts: [(&str, Vec<[f32; 2]>, f32); 5] = [
            (
                "reye",
                RIGHT_EYE.iter().map(|&i| face.landmarks[i]).collect(),
                1.32,
            ),
            (
                "leye",
                LEFT_EYE.iter().map(|&i| face.landmarks[i]).collect(),
                1.32,
            ),
            (
                "rbrow",
                RIGHT_EYEBROW.iter().map(|&i| face.landmarks[i]).collect(),
                1.20,
            ),
            (
                "lbrow",
                LEFT_EYEBROW.iter().map(|&i| face.landmarks[i]).collect(),
                1.20,
            ),
            (
                "lips",
                OUTER_LIPS.iter().map(|&i| face.landmarks[i]).collect(),
                1.15,
            ),
        ];
        for (tag, poly, scale) in cutouts {
            if shapes.len() >= MAX_MASK_SHAPES {
                break;
            }
            let expanded = scale_polygon(&poly, scale);
            shapes.push(json!({
                "id": format!("sh_skin_{}_{}", face_idx + 1, tag),
                "kind": "polygon",
                "mode": "subtract",
                "enabled": true,
                "strength": 1.0,
                "feather": cutout_feather,
                "points": normalize_poly(&expanded, wf, hf),
            }));
        }
    }

    let combined_range = skin_range_from_refs(&skin_refs);
    (regions, shapes, combined_range)
}

/// Automatic cheek-calibrated under-eye tear-trough detector (`A71`, `A73`, Design 010 M3).
#[cfg(feature = "face-detect")]
pub fn detect_under_eyes_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    use super::faces::extract_faces;
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let faces = extract_faces(img)?;
    let (regions, shadows_val) = build_under_eyes_for_faces(img, &faces);
    let suggested_op = build_suggested_under_eyes_op(&regions, shadows_val);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    Ok(DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    })
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_under_eyes_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> (Vec<DetectedMaskRegion>, f32) {
    use super::faces::{LEFT_EYE, RIGHT_EYE};

    let w = img.width as usize;
    let h = img.height as usize;
    let wf = w.max(1) as f32;
    let hf = h.max(1) as f32;
    let long_side = wf.max(hf);

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();
    let mut deficits: Vec<f32> = Vec::new();

    for (face_idx, face) in faces.iter().enumerate() {
        let down_x = -face.roll_rad.sin();
        let down_y = face.roll_rad.cos();
        let skin_ref = face.skin_ref.unwrap_or([0.62, 0.06, 0.08]);

        for (side_name, eye_indices, lid_indices) in [
            ("Right under-eye", RIGHT_EYE, RIGHT_LOWER_LID),
            ("Left under-eye", LEFT_EYE, LEFT_LOWER_LID),
        ] {
            if regions.len() >= MAX_MASK_SHAPES {
                break;
            }
            let eye_w = (face.landmarks[eye_indices[8]][0] - face.landmarks[eye_indices[0]][0])
                .hypot(face.landmarks[eye_indices[8]][1] - face.landmarks[eye_indices[0]][1]);
            let eye_h = (face.landmarks[eye_indices[12]][0] - face.landmarks[eye_indices[4]][0])
                .hypot(face.landmarks[eye_indices[12]][1] - face.landmarks[eye_indices[4]][1]);
            if eye_w < 8.0 {
                continue;
            }
            let band_h = eye_h.max(eye_w * 0.28);

            // Build crescent polygon below lower eyelid: upper edge clears eyelashes, lower edge
            // dips softly into the tear trough and tapers toward eye corners.
            let n = lid_indices.len();
            let mut poly_px: Vec<[f32; 2]> = Vec::with_capacity(n * 2);
            for (k, &idx) in lid_indices.iter().enumerate() {
                let p = face.landmarks[idx];
                let top_off = 0.24 * band_h;
                let _ = k;
                poly_px.push([p[0] + down_x * top_off, p[1] + down_y * top_off]);
            }
            for (k, &idx) in lid_indices.iter().enumerate().rev() {
                let p = face.landmarks[idx];
                let u = k as f32 / (n - 1) as f32; // 0..1 across eye width
                let arch = (u * std::f32::consts::PI).sin(); // 0 at corners, 1 at center
                let bot_off = band_h * (0.65 + 0.95 * arch);
                poly_px.push([p[0] + down_x * bot_off, p[1] + down_y * bot_off]);
            }

            let Some((min_x, min_y, max_x, max_y)) = polygon_bounds(&poly_px, w, h) else {
                continue;
            };

            // Measure median luminance inside the tear trough relative to cheek skin_ref.
            let mut ls = Vec::new();
            for y in min_y..=max_y {
                let py = y as f32 + 0.5;
                for x in min_x..=max_x {
                    let px = x as f32 + 0.5;
                    if point_in_polygon(px, py, &poly_px) {
                        let [l, _, _] = linear_rgb_to_oklab(img.data[y * w + x]);
                        if (0.08..=0.92).contains(&l) {
                            ls.push(l);
                        }
                    }
                }
            }
            let deficit = if ls.len() >= 4 {
                let under_l = median_f32(&mut ls);
                (skin_ref[0] - under_l).clamp(0.0, 0.22)
            } else {
                0.04
            };
            deficits.push(deficit);

            let feather = round4((0.55 * band_h / long_side).clamp(0.004, 0.018));
            let idx = regions.len();
            let label = if faces.len() == 1 {
                side_name.to_owned()
            } else {
                format!("{side_name} {}", face_idx + 1)
            };
            let shape = json!({
                "id": format!("sh_ue_{}", idx + 1),
                "kind": "polygon",
                "mode": "add",
                "enabled": true,
                "strength": 1.0,
                "feather": feather,
                "points": normalize_poly(&poly_px, wf, hf),
            });
            let range = skin_range_from_refs(&[skin_ref]);

            regions.push(DetectedMaskRegion {
                id: format!("under_eye_{}", idx + 1),
                label,
                confidence: round4(face.score.clamp(0.65, 0.94)),
                bounds: DetectedMaskBounds {
                    x: round4(min_x as f32 / wf),
                    y: round4(min_y as f32 / hf),
                    width: round4(((max_x + 1 - min_x) as f32 / wf).clamp(0.001, 1.0)),
                    height: round4(((max_y + 1 - min_y) as f32 / hf).clamp(0.001, 1.0)),
                },
                shape,
                range,
                floor_b: 0.02,
            });
        }
    }

    let avg_deficit = if deficits.is_empty() {
        0.04
    } else {
        deficits.iter().sum::<f32>() / deficits.len() as f32
    };
    let shadows_val = (16.0 + avg_deficit * 140.0).round().clamp(16.0, 38.0);
    (regions, shadows_val)
}

/// Pure-Rust seed skin detector (manual fallback without `face-detect`).
pub fn detect_skin_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 8 || h < 8 || img.data.len() != w * h {
        return None;
    }
    let sx = seed_norm.0.clamp(0.0, 1.0);
    let sy = seed_norm.1.clamp(0.0, 1.0);
    let skin_ref = sample_seed_oklab(img, sx, sy, 6);
    let range = skin_range_from_refs(&[skin_ref]);
    let rx = 0.14f32;
    let ry = 0.18f32;
    let shape = json!({
        "id": format!("sh_skin_{}", index + 1),
        "kind": "radial",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "cx": round4(sx),
        "cy": round4(sy),
        "rx": rx,
        "ry": ry,
        "angle": 0.0,
        "feather": 0.45,
    });
    Some(DetectedMaskRegion {
        id: format!("skin_{}", index + 1),
        label: if index == 0 {
            "Skin".to_owned()
        } else {
            format!("Skin {}", index + 1)
        },
        confidence: 0.78,
        bounds: DetectedMaskBounds {
            x: round4((sx - rx).clamp(0.0, 1.0)),
            y: round4((sy - ry).clamp(0.0, 1.0)),
            width: round4((rx * 2.0).min(1.0)),
            height: round4((ry * 2.0).min(1.0)),
        },
        shape,
        range,
        floor_b: 0.0,
    })
}

/// Pure-Rust seed under-eye detector (manual fallback without `face-detect`).
pub fn detect_under_eye_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 8 || h < 8 || img.data.len() != w * h {
        return None;
    }
    let sx = seed_norm.0.clamp(0.0, 1.0);
    let sy = seed_norm.1.clamp(0.0, 1.0);
    let skin_ref = sample_seed_oklab(img, sx, sy, 4);
    let range = skin_range_from_refs(&[skin_ref]);
    let rx = 0.042f32;
    let ry = 0.016f32;
    let shape = json!({
        "id": format!("sh_ue_{}", index + 1),
        "kind": "radial",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "cx": round4(sx),
        "cy": round4(sy),
        "rx": rx,
        "ry": ry,
        "angle": 0.0,
        "feather": 0.65,
    });
    Some(DetectedMaskRegion {
        id: format!("under_eye_{}", index + 1),
        label: if index == 0 {
            "Under-eye".to_owned()
        } else {
            format!("Under-eye {}", index + 1)
        },
        confidence: 0.78,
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

/// Automatic cheek-calibrated skin-tone equalization detector (`MaskTarget::SkinTone`, `A81`).
#[cfg(feature = "face-detect")]
pub fn detect_skin_tone_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    use super::faces::extract_faces;
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let faces = extract_faces(img)?;
    let (regions, shapes, range) = build_skin_for_faces(img, &faces);
    let mut sum_a = 0.0f32;
    let mut sum_b = 0.0f32;
    let mut count = 0usize;
    for f in &faces {
        if let Some([_, a, b]) = f.skin_ref {
            sum_a += a;
            sum_b += b;
            count += 1;
        }
    }
    let (target_hue_rad, target_chroma) = if count > 0 {
        let avg_a = sum_a / count as f32;
        let avg_b = sum_b / count as f32;
        (
            round4(
                avg_b
                    .atan2(avg_a)
                    .clamp(-std::f32::consts::PI, std::f32::consts::PI),
            ),
            round4(avg_a.hypot(avg_b).clamp(0.0, 0.25)),
        )
    } else {
        (
            crate::image::edit::skin_tone::DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
            crate::image::edit::skin_tone::DEFAULT_SKIN_TONE_TARGET_CHROMA,
        )
    };
    let suggested_op =
        build_suggested_skin_tone_op_from_parts(&shapes, &range, target_hue_rad, target_chroma);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    Ok(DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    })
}

/// Pure-Rust seed skin-tone detector calibrated from the clicked cheek/skin point (`A81`).
pub fn detect_skin_tone_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<(DetectedMaskRegion, f32, f32)> {
    let region = detect_skin_from_seed(img, seed_norm, index)?;
    let sx = seed_norm.0.clamp(0.0, 1.0);
    let sy = seed_norm.1.clamp(0.0, 1.0);
    let [_, a, b] = sample_seed_oklab(img, sx, sy, 6);
    let target_hue_rad = round4(
        b.atan2(a)
            .clamp(-std::f32::consts::PI, std::f32::consts::PI),
    );
    let target_chroma = round4(a.hypot(b).clamp(0.0, 0.25));
    Some((region, target_hue_rad, target_chroma))
}

/// Builds a validated `masked` (`role: "custom"`, `retouchRole: "skin"`) op containing `skinTone`.
pub fn build_suggested_skin_tone_op(
    regions: &[DetectedMaskRegion],
    target_hue_rad: f32,
    target_chroma: f32,
) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let range = regions[0].range.clone();
    build_suggested_skin_tone_op_from_parts(&shapes, &range, target_hue_rad, target_chroma)
}

pub(crate) fn build_suggested_skin_tone_op_from_parts(
    shapes: &[Value],
    range: &Value,
    target_hue_rad: f32,
    target_chroma: f32,
) -> Option<EditOp> {
    if shapes.is_empty() {
        return None;
    }
    let op = EditOp {
        id: "op_skin_tone_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Skin tone".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "skin",
            "opacity": 100,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": range,
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "skinTone",
                    "enabled": true,
                    "params": {
                        "uniformity": DEFAULT_SKIN_TONE_UNIFORMITY,
                        "rednessReduce": DEFAULT_SKIN_TONE_REDNESS_REDUCE,
                        "targetHueRad": round4(target_hue_rad.clamp(-std::f32::consts::PI, std::f32::consts::PI)),
                        "targetChroma": round4(target_chroma.clamp(0.0, 0.25)),
                        "hueShift": 0,
                        "protectLips": true
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a validated `masked` (`role: "custom"`, `retouchRole: "skin"`) op from seed regions.
pub fn build_suggested_skin_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let range = regions[0].range.clone();
    build_suggested_skin_op_from_parts(&shapes, &range)
}

pub(crate) fn build_suggested_skin_op_from_parts(
    shapes: &[Value],
    range: &Value,
) -> Option<EditOp> {
    if shapes.is_empty() {
        return None;
    }
    let op = EditOp {
        id: "op_skin_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Skin smoothing".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "skin",
            "opacity": 100,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": range,
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "skinSmooth",
                    "enabled": true,
                    "params": {
                        "smoothness": DEFAULT_SKIN_SMOOTHNESS,
                        "texturePreserve": DEFAULT_SKIN_TEXTURE_PRESERVE,
                        "colorEvenness": DEFAULT_SKIN_COLOR_EVENNESS,
                        "shineReduce": DEFAULT_SKIN_SHINE_REDUCE,
                        "radius": DEFAULT_SKIN_RADIUS,
                        "edgeProtect": DEFAULT_SKIN_EDGE_PROTECT
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a validated `masked` (`role: "custom"`, `retouchRole: "underEyes"`) op.
pub fn build_suggested_under_eyes_op(
    regions: &[DetectedMaskRegion],
    shadows_val: f32,
) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let range = regions[0].range.clone();
    let op = EditOp {
        id: "op_under_eyes_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Under-eye reduction".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "underEyes",
            "opacity": 100,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": range,
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "skinSmooth",
                    "enabled": true,
                    "params": {
                        "smoothness": DEFAULT_UNDER_EYE_SMOOTHNESS,
                        "texturePreserve": DEFAULT_UNDER_EYE_TEXTURE_PRESERVE,
                        "colorEvenness": DEFAULT_UNDER_EYE_COLOR_EVENNESS,
                        "shineReduce": 0,
                        "radius": DEFAULT_UNDER_EYE_RADIUS,
                        "edgeProtect": DEFAULT_UNDER_EYE_EDGE_PROTECT
                    }
                },
                {
                    "id": "sub_2",
                    "op": "shadows",
                    "enabled": true,
                    "params": { "value": shadows_val.clamp(0.0, 60.0) }
                },
                {
                    "id": "sub_3",
                    "op": "neutralize",
                    "enabled": true,
                    "params": {
                        "yellowReduce": 0,
                        "redReduce": DEFAULT_UNDER_EYE_RED_REDUCE,
                        "floorB": 0.02,
                        "warmthPreserve": 60,
                        "lift": DEFAULT_UNDER_EYE_LIFT
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

/// Builds a Fitzpatrick-adaptive Oklab range gate around one or more per-face `skin_ref` medians
/// (union across multiple faces in group photos, `A71`).
pub(crate) fn skin_range_from_refs(refs: &[[f32; 3]]) -> Value {
    if refs.is_empty() {
        return json!({
            "l": { "min": 0.14, "max": 0.94, "feather": 0.08 },
            "a": { "min": -0.04, "max": 0.22, "feather": 0.035 },
            "b": { "min": -0.05, "max": 0.24, "feather": 0.04 }
        });
    }
    let mut l_min = f32::INFINITY;
    let mut l_max = f32::NEG_INFINITY;
    let mut a_min = f32::INFINITY;
    let mut a_max = f32::NEG_INFINITY;
    let mut b_min = f32::INFINITY;
    let mut b_max = f32::NEG_INFINITY;

    for &[l, a, b] in refs {
        l_min = l_min.min((l - 0.34).clamp(0.08, 0.55));
        l_max = l_max.max((l + 0.30).clamp(0.55, 0.96));
        a_min = a_min.min((a - 0.09).clamp(-0.10, 0.10));
        a_max = a_max.max((a + 0.11).clamp(0.05, 0.28));
        b_min = b_min.min((b - 0.11).clamp(-0.12, 0.12));
        b_max = b_max.max((b + 0.12).clamp(0.05, 0.30));
    }
    if l_min > l_max {
        l_min = 0.14;
        l_max = 0.94;
    }
    if a_min > a_max {
        a_min = -0.04;
        a_max = 0.22;
    }
    if b_min > b_max {
        b_min = -0.05;
        b_max = 0.24;
    }

    json!({
        "l": { "min": round4(l_min), "max": round4(l_max), "feather": 0.08 },
        "a": { "min": round4(a_min), "max": round4(a_max), "feather": 0.035 },
        "b": { "min": round4(b_min), "max": round4(b_max), "feather": 0.04 }
    })
}

fn sample_seed_oklab(img: &WorkingImage, sx: f32, sy: f32, radius: isize) -> [f32; 3] {
    let w = img.width as isize;
    let h = img.height as isize;
    let uw = img.width as usize;
    let cx = (sx * w as f32).round() as isize;
    let cy = (sy * h as f32).round() as isize;
    let mut ls = Vec::new();
    let mut as_ = Vec::new();
    let mut bs = Vec::new();
    for dy in -radius..=radius {
        let y = (cy + dy).clamp(0, h - 1) as usize;
        for dx in -radius..=radius {
            let x = (cx + dx).clamp(0, w - 1) as usize;
            let [l, a, b] = linear_rgb_to_oklab(img.data[y * uw + x]);
            ls.push(l);
            as_.push(a);
            bs.push(b);
        }
    }
    if ls.is_empty() {
        return [0.62, 0.06, 0.08];
    }
    [
        median_f32(&mut ls),
        median_f32(&mut as_),
        median_f32(&mut bs),
    ]
}

#[cfg(feature = "face-detect")]
fn normalize_poly(pts: &[[f32; 2]], wf: f32, hf: f32) -> Vec<[f32; 2]> {
    pts.iter()
        .map(|&[x, y]| {
            [
                round4((x / wf).clamp(-0.2, 1.2)),
                round4((y / hf).clamp(-0.2, 1.2)),
            ]
        })
        .collect()
}

#[cfg(feature = "face-detect")]
fn scale_polygon(poly: &[[f32; 2]], factor: f32) -> Vec<[f32; 2]> {
    if poly.is_empty() {
        return Vec::new();
    }
    let n = poly.len() as f32;
    let mut cx = 0.0f32;
    let mut cy = 0.0f32;
    for &[x, y] in poly {
        cx += x;
        cy += y;
    }
    cx /= n;
    cy /= n;
    poly.iter()
        .map(|&[x, y]| [cx + (x - cx) * factor, cy + (y - cy) * factor])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::detect_portrait_masks;
    use crate::image::edit::ops::parse_op;
    use crate::model::{DetectMasksMethod, MaskSeedPoint, MaskTarget};

    #[test]
    fn seed_skin_and_under_eyes_produce_v2_compatible_masked_ops_across_skin_tones() {
        // Test both light (Fitzpatrick I) and deep (Fitzpatrick VI) skin tones.
        for rgb in [[0.78, 0.56, 0.44], [0.11, 0.06, 0.035]] {
            let img = WorkingImage {
                width: 64,
                height: 64,
                data: vec![rgb; 64 * 64],
                icc: None,
                was_gray: false,
            };
            let seeds = [MaskSeedPoint { x: 0.5, y: 0.5 }];

            let skin = detect_portrait_masks(&img, MaskTarget::Skin, Some(&seeds))
                .expect("skin seed detection");
            assert_eq!(skin.method, DetectMasksMethod::Seed);
            let op = skin.suggested_op.expect("suggested skin op");
            assert_eq!(op.op, "masked");
            assert_eq!(op.params["role"], "custom");
            assert_eq!(op.params["retouchRole"], "skin");
            parse_op(&op).expect("skin op validates");

            // Ensure adaptive Oklab range accepts the sampled skin tone strongly!
            let parsed = parse_op(&op).unwrap();
            if let crate::image::edit::ops::TypedOp::Masked { mask, .. } = parsed.kind {
                let w =
                    crate::image::edit::mask::eval_oklab_range(rgb, mask.range.as_ref().unwrap());
                assert!(w > 0.95, "skin gate must accept tone {rgb:?}, got {w}");
            }

            let ue = detect_portrait_masks(&img, MaskTarget::UnderEyes, Some(&seeds))
                .expect("under-eye seed detection");
            let ue_op = ue.suggested_op.expect("suggested under-eye op");
            assert_eq!(ue_op.params["role"], "custom");
            assert_eq!(ue_op.params["retouchRole"], "underEyes");
            parse_op(&ue_op).expect("under-eye op validates");

            let st = detect_portrait_masks(&img, MaskTarget::SkinTone, Some(&seeds))
                .expect("skinTone seed detection");
            let st_op = st.suggested_op.expect("suggested skinTone op");
            assert_eq!(st_op.params["role"], "custom");
            assert_eq!(st_op.params["retouchRole"], "skin");
            assert_eq!(st_op.params["ops"][0]["op"], "skinTone");
            parse_op(&st_op).expect("skinTone op validates");
        }
    }
}
