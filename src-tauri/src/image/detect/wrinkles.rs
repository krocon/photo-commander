//! Wrinkle-zone detector (`MaskTarget::Wrinkles`, `A69`, `A71`, `A74`, `E44`, Design 010 M4).
//!
//! - Auto mode (`face-detect` feature): uses [`super::faces::extract_faces`] to place **5 named,
//!   individually toggleable facial wrinkle zones** per detected face:
//!   1. Forehead (`sh_wr_forehead_*`)
//!   2. Frown / glabella (`sh_wr_frown_*`)
//!   3. Crow's feet (`sh_wr_crows_r_*`, `sh_wr_crows_l_*`)
//!   4. Nasolabial folds (`sh_wr_nasolabial_r_*`, `sh_wr_nasolabial_l_*`)
//!   5. Marionette lines (`sh_wr_marionette_r_*`, `sh_wr_marionette_l_*`)
//!
//!   Combined with the Fitzpatrick-adaptive Oklab skin gate from [`super::skin::skin_range_from_refs`]
//!   so hair, eyebrows, eyes, glasses and beards stay untouched.
//! - Seed mode (pure Rust, 0 new crates): creates a calibrated radial wrinkle zone around the
//!   clicked point.

use super::skin::skin_range_from_refs;
use super::{median_f32, round4};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::image::edit::wrinkle::{
    DEFAULT_WRINKLE_COLOR_EVEN, DEFAULT_WRINKLE_DEPTH_PROTECT, DEFAULT_WRINKLE_RADIUS,
    DEFAULT_WRINKLE_TEXTURE_PRESERVE,
};
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[cfg(feature = "face-detect")]
use crate::image::edit::ops::MAX_MASK_SHAPES;
#[cfg(feature = "face-detect")]
use crate::model::{DetectMasksMethod, DetectMasksResponse};

/// Conservative natural default strength for auto-detected wrinkle masks (`E44`, Design 010 M4).
pub const DEFAULT_WRINKLE_STRENGTH: f32 = 38.0;

#[cfg(feature = "face-detect")]
const FOREHEAD_TOP_ARC: [usize; 7] = [103, 67, 109, 10, 338, 297, 332];
#[cfg(feature = "face-detect")]
const FOREHEAD_BROW_ARC: [usize; 7] = [293, 334, 296, 9, 66, 105, 63];
#[cfg(feature = "face-detect")]
const FROWN_POLY: [usize; 6] = [107, 9, 336, 285, 168, 55];
#[cfg(feature = "face-detect")]
const CROWS_RIGHT_POLY: [usize; 6] = [70, 156, 35, 143, 127, 21];
#[cfg(feature = "face-detect")]
const CROWS_LEFT_POLY: [usize; 6] = [300, 251, 356, 372, 265, 383];
#[cfg(feature = "face-detect")]
const NASOLABIAL_RIGHT_POLY: [usize; 6] = [49, 209, 203, 206, 57, 205];
#[cfg(feature = "face-detect")]
const NASOLABIAL_LEFT_POLY: [usize; 6] = [279, 425, 287, 426, 423, 429];
#[cfg(feature = "face-detect")]
const MARIONETTE_RIGHT_POLY: [usize; 6] = [57, 43, 170, 169, 210, 212];
#[cfg(feature = "face-detect")]
const MARIONETTE_LEFT_POLY: [usize; 6] = [287, 432, 430, 394, 395, 273];

/// Automatic zero-click wrinkle-zone detection using shared FaceMesh analysis (`A71`, `A74`, `E44`).
#[cfg(feature = "face-detect")]
pub fn detect_wrinkles_auto(
    img: &WorkingImage,
) -> Result<DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_wrinkles_for_faces(img, &faces))
}

/// Builds a 5-zone wrinkle mask (`forehead`, `frown`, `crowsFeet`, `nasolabial`, `marionette`)
/// from pre-extracted [`super::faces::DetectedFace`] results (`A71`, `E44`).
#[cfg(feature = "face-detect")]
pub fn build_wrinkles_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> DetectMasksResponse {
    let wf = img.width as f32;
    let hf = img.height as f32;
    let mut regions = Vec::new();
    let mut skin_refs: Vec<[f32; 3]> = Vec::new();

    for (fi, face) in faces.iter().enumerate() {
        if face.landmarks.len() < 468 {
            continue;
        }
        if let Some(sr) = face.skin_ref {
            skin_refs.push(sr);
        }
        let face_idx = fi + 1;
        let face_w = (face.box_px[2] - face.box_px[0]).max(1.0);
        let feather = round4((face_w * 0.045 / wf.max(hf)).clamp(0.004, 0.03));
        let range = skin_range_from_refs(face.skin_ref.as_slice());

        // 1. Forehead band (shifted slightly above eyebrows so brow hairs stay clean)
        let mut forehead_px: Vec<[f32; 2]> = FOREHEAD_TOP_ARC
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        let top_y = face.landmarks[10][1];
        let brow_y = face.landmarks[9][1];
        let lift_y = (brow_y - top_y) * 0.22;
        for &i in &FOREHEAD_BROW_ARC {
            let p = face.landmarks[i];
            forehead_px.push([p[0], p[1] - lift_y]);
        }
        push_zone_region(
            &mut regions,
            &format!("sh_wr_forehead_{face_idx}"),
            &format!("Forehead ({face_idx})"),
            &forehead_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );

        // 2. Frown / glabella ("11" lines between inner eyebrows)
        let frown_px: Vec<[f32; 2]> = FROWN_POLY.iter().map(|&i| face.landmarks[i]).collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_frown_{face_idx}"),
            &format!("Frown ({face_idx})"),
            &frown_px,
            round4((feather * 0.85).max(0.003)),
            face.score,
            &range,
            wf,
            hf,
        );

        // 3. Crow's feet (outer eye corners, right & left)
        let crows_r_px: Vec<[f32; 2]> = CROWS_RIGHT_POLY
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_crows_r_{face_idx}"),
            &format!("Crow's feet R ({face_idx})"),
            &crows_r_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );
        let crows_l_px: Vec<[f32; 2]> =
            CROWS_LEFT_POLY.iter().map(|&i| face.landmarks[i]).collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_crows_l_{face_idx}"),
            &format!("Crow's feet L ({face_idx})"),
            &crows_l_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );

        // 4. Nasolabial folds (nose wing to mouth corner, right & left)
        let naso_r_px: Vec<[f32; 2]> = NASOLABIAL_RIGHT_POLY
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_nasolabial_r_{face_idx}"),
            &format!("Nasolabial R ({face_idx})"),
            &naso_r_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );
        let naso_l_px: Vec<[f32; 2]> = NASOLABIAL_LEFT_POLY
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_nasolabial_l_{face_idx}"),
            &format!("Nasolabial L ({face_idx})"),
            &naso_l_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );

        // 5. Marionette lines (below mouth corners toward chin sides, right & left)
        let mar_r_px: Vec<[f32; 2]> = MARIONETTE_RIGHT_POLY
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_marionette_r_{face_idx}"),
            &format!("Marionette R ({face_idx})"),
            &mar_r_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );
        let mar_l_px: Vec<[f32; 2]> = MARIONETTE_LEFT_POLY
            .iter()
            .map(|&i| face.landmarks[i])
            .collect();
        push_zone_region(
            &mut regions,
            &format!("sh_wr_marionette_l_{face_idx}"),
            &format!("Marionette L ({face_idx})"),
            &mar_l_px,
            feather,
            face.score,
            &range,
            wf,
            hf,
        );
    }

    regions.truncate(MAX_MASK_SHAPES);
    let combined_range = skin_range_from_refs(&skin_refs);
    let suggested_op = build_suggested_wrinkles_op_with_range(&regions, Some(combined_range));
    let suggested_ops = suggested_op.clone().into_iter().collect();

    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

#[cfg(feature = "face-detect")]
#[allow(clippy::too_many_arguments)]
fn push_zone_region(
    out: &mut Vec<DetectedMaskRegion>,
    shape_id: &str,
    label: &str,
    poly_px: &[[f32; 2]],
    feather: f32,
    score: f32,
    range: &Value,
    wf: f32,
    hf: f32,
) {
    if poly_px.len() < 3 || out.len() >= MAX_MASK_SHAPES {
        return;
    }
    let norm: Vec<[f32; 2]> = poly_px
        .iter()
        .map(|&[x, y]| {
            [
                round4((x / wf).clamp(-0.2, 1.2)),
                round4((y / hf).clamp(-0.2, 1.2)),
            ]
        })
        .collect();
    let mut min_x = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &[x, y] in &norm {
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }
    let bounds = DetectedMaskBounds {
        x: round4(min_x.clamp(0.0, 1.0)),
        y: round4(min_y.clamp(0.0, 1.0)),
        width: round4((max_x - min_x).clamp(0.0, 1.0)),
        height: round4((max_y - min_y).clamp(0.0, 1.0)),
    };
    out.push(DetectedMaskRegion {
        id: shape_id.to_string(),
        label: label.to_string(),
        confidence: round4(score.clamp(0.0, 1.0)),
        bounds,
        shape: json!({
            "id": shape_id,
            "kind": "polygon",
            "mode": "add",
            "enabled": true,
            "strength": 1.0,
            "points": norm,
            "feather": feather
        }),
        range: range.clone(),
        floor_b: 0.0,
    });
}

/// Stage B click-seed fallback for wrinkle reduction (`MaskTarget::Wrinkles`).
pub fn detect_wrinkles_from_seed(
    img: &WorkingImage,
    seed: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    if img.width < 4 || img.height < 4 || img.data.is_empty() {
        return None;
    }
    let sx = seed.0.clamp(0.0, 1.0);
    let sy = seed.1.clamp(0.0, 1.0);
    let skin_ref = sample_seed_oklab(img, sx, sy, 3);
    let range = skin_range_from_refs(&[skin_ref]);
    let rx = 0.09f32;
    let ry = 0.06f32;
    let id = format!("sh_wr_seed_{}", index + 1);
    Some(DetectedMaskRegion {
        id: id.clone(),
        label: format!("Wrinkle zone {}", index + 1),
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
            "feather": 0.55
        }),
        range,
        floor_b: 0.0,
    })
}

/// Builds a validated, v2.0.0-compatible `masked` [`EditOp`] for wrinkle reduction (`A74`, `A77`).
pub fn build_suggested_wrinkles_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    build_suggested_wrinkles_op_with_range(regions, None)
}

fn build_suggested_wrinkles_op_with_range(
    regions: &[DetectedMaskRegion],
    override_range: Option<Value>,
) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();
    let range = override_range.unwrap_or_else(|| regions[0].range.clone());
    let op = EditOp {
        id: "op_wrinkles_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Wrinkles".into()),
        params: json!({
            "role": "custom",
            "retouchRole": "wrinkles",
            "opacity": 85,
            "invert": false,
            "mask": {
                "shapes": shapes,
                "range": range
            },
            "ops": [
                {
                    "id": "sub_1",
                    "op": "wrinkleReduce",
                    "enabled": true,
                    "params": {
                        "strength": DEFAULT_WRINKLE_STRENGTH,
                        "radius": DEFAULT_WRINKLE_RADIUS,
                        "depthProtect": DEFAULT_WRINKLE_DEPTH_PROTECT,
                        "texturePreserve": DEFAULT_WRINKLE_TEXTURE_PRESERVE,
                        "colorEven": DEFAULT_WRINKLE_COLOR_EVEN
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::detect_portrait_masks;
    use crate::image::edit::ops::parse_op;
    use crate::model::{DetectMasksMethod, MaskSeedPoint, MaskTarget};

    #[test]
    fn seed_wrinkles_produces_valid_v2_compatible_masked_op() {
        let img = WorkingImage {
            width: 64,
            height: 64,
            data: vec![[0.52, 0.36, 0.27]; 64 * 64],
            icc: None,
            was_gray: false,
        };
        let seeds = [MaskSeedPoint { x: 0.5, y: 0.35 }];
        let res = detect_portrait_masks(&img, MaskTarget::Wrinkles, Some(&seeds))
            .expect("wrinkle seed detection");
        assert_eq!(res.method, DetectMasksMethod::Seed);
        assert_eq!(res.regions.len(), 1);
        let op = res.suggested_op.expect("suggested wrinkle op");
        assert_eq!(op.op, "masked");
        assert_eq!(op.params["role"], "custom");
        assert_eq!(op.params["retouchRole"], "wrinkles");
        assert_eq!(op.params["ops"][0]["op"], "wrinkleReduce");
        parse_op(&op).expect("wrinkle op validates");
    }

    #[cfg(feature = "face-detect")]
    #[test]
    fn auto_wrinkles_builds_five_named_zones_for_detected_face() {
        let img = WorkingImage {
            width: 120,
            height: 120,
            data: vec![[0.48, 0.33, 0.24]; 120 * 120],
            icc: None,
            was_gray: false,
        };
        // Synthetic 468-landmark face placed in center
        let mut lms = vec![[60.0f32, 60.0f32]; 468];
        for (i, p) in lms.iter_mut().enumerate() {
            let angle = (i as f32) * 0.13;
            *p = [60.0 + angle.cos() * 24.0, 60.0 + angle.sin() * 28.0];
        }
        lms[10] = [60.0, 26.0];
        lms[9] = [60.0, 44.0];
        let face = crate::image::detect::faces::DetectedFace {
            box_px: [30.0, 20.0, 90.0, 100.0],
            score: 0.94,
            roll_rad: 0.0,
            landmarks: lms,
            sclera_ref: None,
            skin_ref: Some([0.68, 0.06, 0.08]),
        };
        let res = build_wrinkles_for_faces(&img, &[face]);
        assert_eq!(res.method, DetectMasksMethod::AutoFace);
        assert_eq!(res.regions.len(), 8);
        let ids: Vec<&str> = res.regions.iter().map(|r| r.id.as_str()).collect();
        assert!(ids.iter().any(|id| id.starts_with("sh_wr_forehead_")));
        assert!(ids.iter().any(|id| id.starts_with("sh_wr_frown_")));
        assert!(ids.iter().any(|id| id.starts_with("sh_wr_crows_")));
        assert!(ids.iter().any(|id| id.starts_with("sh_wr_nasolabial_")));
        assert!(ids.iter().any(|id| id.starts_with("sh_wr_marionette_")));
        let op = res.suggested_op.expect("suggested wrinkles op");
        assert_eq!(op.params["role"], "custom");
        assert_eq!(op.params["retouchRole"], "wrinkles");
        parse_op(&op).expect("auto wrinkle op validates");
    }
}
