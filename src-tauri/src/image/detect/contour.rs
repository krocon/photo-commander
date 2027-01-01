//! Landmark-rig detector for `op: "faceContour"` (`MaskTarget::FaceContour`, `A69`, `A71`, `A75`,
//! Design 010 M5).
//!
//! - Auto mode (`face-detect` feature): extracts the 16 canonical normalized facial anchors,
//!   aspect-space `faceWidth` and in-plane `rollRad` for every detected face (up to 16) using
//!   [`super::faces::extract_faces`].
//! - Seed mode (pure Rust, 0 new crates): builds a centered upright 16-point canonical face anchor
//!   rig around the clicked point so `--no-default-features` and MCP seed calls work seamlessly.

use super::round4;
use crate::image::edit::WorkingImage;
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[cfg(feature = "face-detect")]
use super::faces::{DetectedFace, LEFT_EYE, RIGHT_EYE};
#[cfg(feature = "face-detect")]
use crate::image::edit::contour::MAX_CONTOUR_FACES;
#[cfg(feature = "face-detect")]
use crate::model::{DetectMasksMethod, DetectMasksResponse};

/// Automatic zero-click face anchor extraction (`A71`, `A75`, Design 010 M5).
#[cfg(feature = "face-detect")]
pub fn detect_face_contour_auto(
    img: &WorkingImage,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_face_contour_for_faces(img, &faces))
}

/// Builds a ready-to-sculpt `faceContour` op from pre-extracted [`DetectedFace`] results (`A71`).
#[cfg(feature = "face-detect")]
pub fn build_face_contour_for_faces(
    img: &WorkingImage,
    faces: &[DetectedFace],
) -> DetectMasksResponse {
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let long_side = wf.max(hf);
    let sx = wf / long_side;
    let sy = hf / long_side;

    let mut regions = Vec::new();
    let mut face_entries = Vec::new();

    for (fi, face) in faces.iter().take(MAX_CONTOUR_FACES).enumerate() {
        if face.landmarks.len() < 468 {
            continue;
        }
        let lm = &face.landmarks;
        let norm = |idx: usize| -> [f32; 2] {
            [
                round4((lm[idx][0] / wf).clamp(-0.2, 1.2)),
                round4((lm[idx][1] / hf).clamp(-0.2, 1.2)),
            ]
        };
        let avg_norm = |indices: &[usize]| -> [f32; 2] {
            let n = indices.len().max(1) as f32;
            let mut x = 0.0f32;
            let mut y = 0.0f32;
            for &idx in indices {
                x += lm[idx][0];
                y += lm[idx][1];
            }
            [
                round4(((x / n) / wf).clamp(-0.2, 1.2)),
                round4(((y / n) / hf).clamp(-0.2, 1.2)),
            ]
        };

        let cheek_left = norm(454);
        let cheek_right = norm(234);
        let dist_aspect =
            ((cheek_left[0] - cheek_right[0]) * sx).hypot((cheek_left[1] - cheek_right[1]) * sy);
        let box_fw = ((face.box_px[2] - face.box_px[0]).max(1.0)) / long_side;
        let face_width = round4(dist_aspect.max(box_fw * 0.75).clamp(0.02, 2.0));

        let anchors = json!({
            "foreheadTop": norm(10),
            "chinTip": norm(152),
            "jawLeft": norm(365),
            "jawRight": norm(136),
            "cheekLeft": cheek_left,
            "cheekRight": cheek_right,
            "eyeLeft": avg_norm(&LEFT_EYE),
            "eyeRight": avg_norm(&RIGHT_EYE),
            "eyeLeftOuter": norm(263),
            "eyeRightOuter": norm(33),
            "noseBridge": norm(6),
            "noseTip": norm(1),
            "noseLeft": norm(279),
            "noseRight": norm(49),
            "mouthLeft": norm(291),
            "mouthRight": norm(61),
            "faceWidth": face_width,
            "rollRad": round4(face.roll_rad.clamp(-std::f32::consts::PI, std::f32::consts::PI)),
        });

        let face_id = format!("face_{}", fi + 1);
        let bx0 = (face.box_px[0] / wf).clamp(0.0, 1.0);
        let by0 = (face.box_px[1] / hf).clamp(0.0, 1.0);
        let bx1 = (face.box_px[2] / wf).clamp(0.0, 1.0);
        let by1 = (face.box_px[3] / hf).clamp(0.0, 1.0);

        regions.push(DetectedMaskRegion {
            id: face_id.clone(),
            label: format!("Face {}", fi + 1),
            confidence: round4(face.score.clamp(0.0, 1.0)),
            bounds: DetectedMaskBounds {
                x: round4(bx0),
                y: round4(by0),
                width: round4((bx1 - bx0).max(0.01)),
                height: round4((by1 - by0).max(0.01)),
            },
            shape: json!({
                "id": face_id,
                "enabled": true,
                "anchors": anchors,
                "sliders": {}
            }),
            range: json!({}),
            floor_b: 0.0,
        });
        face_entries.push(regions.last().unwrap().shape.clone());
    }

    let suggested_op = build_suggested_face_contour_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    let _ = face_entries;

    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

/// Stage B seed fallback: places a canonical upright 16-point face rig centered at `seed`.
pub fn detect_face_contour_from_seed(
    img: &WorkingImage,
    seed: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    if img.width < 4 || img.height < 4 || img.data.is_empty() {
        return None;
    }
    let cx = seed.0.clamp(0.0, 1.0);
    let cy = seed.1.clamp(0.0, 1.0);
    let wf = img.width as f32;
    let hf = img.height as f32;
    let long_side = wf.max(hf);
    let inv_sx = long_side / wf;
    let inv_sy = long_side / hf;
    let fw = 0.24f32;
    let pt = |dx_fw: f32, dy_fw: f32| -> [f32; 2] {
        [
            round4((cx + dx_fw * fw * inv_sx).clamp(-0.2, 1.2)),
            round4((cy + dy_fw * fw * inv_sy).clamp(-0.2, 1.2)),
        ]
    };

    let anchors = json!({
        "foreheadTop": pt(0.0, -0.62),
        "chinTip": pt(0.0, 0.65),
        "jawLeft": pt(0.38, 0.36),
        "jawRight": pt(-0.38, 0.36),
        "cheekLeft": pt(0.50, 0.02),
        "cheekRight": pt(-0.50, 0.02),
        "eyeLeft": pt(0.24, -0.18),
        "eyeRight": pt(-0.24, -0.18),
        "eyeLeftOuter": pt(0.38, -0.18),
        "eyeRightOuter": pt(-0.38, -0.18),
        "noseBridge": pt(0.0, -0.10),
        "noseTip": pt(0.0, 0.14),
        "noseLeft": pt(0.12, 0.14),
        "noseRight": pt(-0.12, 0.14),
        "mouthLeft": pt(0.22, 0.35),
        "mouthRight": pt(-0.22, 0.35),
        "faceWidth": fw,
        "rollRad": 0.0,
    });

    let id = format!("face_{}", index + 1);
    let half_w = (0.55 * fw * inv_sx).min(0.5);
    let half_h = (0.70 * fw * inv_sy).min(0.5);
    Some(DetectedMaskRegion {
        id: id.clone(),
        label: format!("Face {}", index + 1),
        confidence: 0.75,
        bounds: DetectedMaskBounds {
            x: round4((cx - half_w).clamp(0.0, 1.0)),
            y: round4((cy - half_h).clamp(0.0, 1.0)),
            width: round4((half_w * 2.0).min(1.0)),
            height: round4((half_h * 2.0).min(1.0)),
        },
        shape: json!({
            "id": id,
            "enabled": true,
            "anchors": anchors,
            "sliders": {}
        }),
        range: json!({}),
        floor_b: 0.0,
    })
}

/// Builds a validated `faceContour` [`EditOp`] from detected face anchor regions (`A75`).
pub fn build_suggested_face_contour_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    build_suggested_face_contour_op_with_sliders(regions, None)
}

/// Builds a validated `faceContour` [`EditOp`] with optional preset slider values applied to every face.
pub fn build_suggested_face_contour_op_with_sliders(
    regions: &[DetectedMaskRegion],
    sliders_override: Option<&Value>,
) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let faces: Vec<Value> = regions
        .iter()
        .map(|r| {
            let mut face = r.shape.clone();
            if let Some(sl) = sliders_override
                && let Some(obj) = face.as_object_mut()
            {
                obj.insert("sliders".into(), sl.clone());
            }
            face
        })
        .collect();
    let op = EditOp {
        id: "op_face_contour_1".into(),
        op: "faceContour".into(),
        enabled: true,
        label: Some("Face contours".into()),
        params: json!({ "faces": faces }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::detect_portrait_masks;
    use crate::image::edit::ops::parse_op;
    use crate::model::{DetectMasksMethod, MaskSeedPoint, MaskTarget};

    #[test]
    fn seed_face_contour_produces_valid_16_anchor_rig() {
        let img = WorkingImage {
            width: 80,
            height: 60,
            data: vec![[0.5, 0.35, 0.25]; 80 * 60],
            icc: None,
            was_gray: false,
        };
        let seeds = [MaskSeedPoint { x: 0.5, y: 0.5 }];
        let res = detect_portrait_masks(&img, MaskTarget::FaceContour, Some(&seeds))
            .expect("faceContour seed detection");
        assert_eq!(res.method, DetectMasksMethod::Seed);
        assert_eq!(res.regions.len(), 1);
        let op = res.suggested_op.expect("suggested faceContour op");
        assert_eq!(op.op, "faceContour");
        parse_op(&op).expect("faceContour op validates");
    }

    #[cfg(feature = "face-detect")]
    #[test]
    fn auto_face_contour_extracts_anchors_from_detected_faces() {
        let img = WorkingImage {
            width: 120,
            height: 120,
            data: vec![[0.5, 0.35, 0.25]; 120 * 120],
            icc: None,
            was_gray: false,
        };
        let mut lms = vec![[60.0f32, 60.0f32]; 468];
        lms[454] = [84.0, 60.0];
        lms[234] = [36.0, 60.0];
        let face = DetectedFace {
            box_px: [32.0, 20.0, 88.0, 100.0],
            score: 0.95,
            roll_rad: 0.05,
            landmarks: lms,
            sclera_ref: None,
            skin_ref: None,
        };
        let res = build_face_contour_for_faces(&img, &[face]);
        assert_eq!(res.method, DetectMasksMethod::AutoFace);
        assert_eq!(res.regions.len(), 1);
        let op = res.suggested_op.expect("suggested op");
        assert_eq!(op.op, "faceContour");
        parse_op(&op).expect("auto faceContour op validates");
    }
}
