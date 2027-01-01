//! Deterministic Auto-Headshot Framing & Eye-Line Straightening (`A83`, Design 011 §2).
//!
//! Uses eye-line roll angle (`roll_rad`), face width, and eye midpoint from `extract_faces()` to
//! compute an inscribed `op: "crop"` (`x, y, width, height, angle, aspect`) guaranteed to lie
//! strictly inside `[0, 1] × [0, 1]` and inside the unrotated source image with zero black corners.

use super::round4;
use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
use crate::model::HeadshotPreset;
use crate::sidecar::EditOp;
use serde_json::json;
use std::collections::BTreeMap;

pub const DEFAULT_HEADSHOT_EYE_LINE: f32 = 0.36;
pub const DEFAULT_HEADSHOT_FACE_SCALE: f32 = 0.34;
pub const MIN_HEADSHOT_EYE_LINE: f32 = 0.25;
pub const MAX_HEADSHOT_EYE_LINE: f32 = 0.50;
pub const MIN_HEADSHOT_FACE_SCALE: f32 = 0.18;
pub const MAX_HEADSHOT_FACE_SCALE: f32 = 0.55;
pub const MAX_HEADSHOT_STRAIGHTEN_DEG: f32 = 15.0;
pub const MAX_HEADSHOT_BATCH: usize = 200;

/// Validated framing parameters shared across single-photo dry runs and batches.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HeadshotFramingParams {
    pub preset: HeadshotPreset,
    pub eye_line: f32,
    pub face_scale: f32,
    pub straighten: bool,
}

impl HeadshotFramingParams {
    pub fn validate(&self) -> Result<(), FsError> {
        if !self.eye_line.is_finite()
            || !(MIN_HEADSHOT_EYE_LINE..=MAX_HEADSHOT_EYE_LINE).contains(&self.eye_line)
        {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                format!(
                    "eyeLine must be finite in [{MIN_HEADSHOT_EYE_LINE}, {MAX_HEADSHOT_EYE_LINE}]"
                ),
                None,
            ));
        }
        if !self.face_scale.is_finite()
            || !(MIN_HEADSHOT_FACE_SCALE..=MAX_HEADSHOT_FACE_SCALE).contains(&self.face_scale)
        {
            return Err(FsError::new(
                FsErrorCode::InvalidArgument,
                format!(
                    "faceScale must be finite in [{MIN_HEADSHOT_FACE_SCALE}, {MAX_HEADSHOT_FACE_SCALE}]"
                ),
                None,
            ));
        }
        Ok(())
    }
}

/// Target pixel aspect ratio (`width / height`) and v1.2/v2.0 forward-compatible crop aspect label.
pub fn preset_aspect(preset: HeadshotPreset) -> (f32, &'static str) {
    match preset {
        HeadshotPreset::Square1x1 => (1.0, "1:1"),
        HeadshotPreset::Portrait4x5 => (4.0 / 5.0, "free"),
        HeadshotPreset::Classic2x3 => (2.0 / 3.0, "free"),
        HeadshotPreset::Passport => (35.0 / 45.0, "free"),
    }
}

/// Minimal geometric face summary used to compute a headshot crop deterministically.
#[derive(Debug, Clone, Copy)]
pub struct FaceFramingAnchor {
    pub eye_mid_px: [f32; 2],
    pub face_width_px: f32,
    pub roll_rad: f32,
}

/// Detects the most prominent (largest) face in `img` and computes a validated `op: "crop"`.
/// Returns `Ok(None)` if no face was detected.
pub fn detect_headshot_crop(
    img: &WorkingImage,
    params: HeadshotFramingParams,
) -> Result<Option<EditOp>, FsError> {
    params.validate()?;
    if img.width < 16 || img.height < 16 || img.data.is_empty() {
        return Ok(None);
    }

    #[cfg(feature = "face-detect")]
    {
        let faces = super::faces::extract_faces(img)?;
        let Some(anchor) = prominent_face_anchor(&faces) else {
            return Ok(None);
        };
        Ok(Some(compute_headshot_crop(
            img.width, img.height, anchor, params,
        )))
    }
    #[cfg(not(feature = "face-detect"))]
    {
        let _ = img;
        Err(FsError::new(
            FsErrorCode::DetectionUnavailable,
            "automatic headshot framing requires the face-detect feature",
            None,
        ))
    }
}

#[cfg(feature = "face-detect")]
fn prominent_face_anchor(faces: &[super::faces::DetectedFace]) -> Option<FaceFramingAnchor> {
    let best = faces.iter().max_by(|a, b| {
        let area_a = (a.box_px[2] - a.box_px[0]).max(0.0) * (a.box_px[3] - a.box_px[1]).max(0.0);
        let area_b = (b.box_px[2] - b.box_px[0]).max(0.0) * (b.box_px[3] - b.box_px[1]).max(0.0);
        area_a.total_cmp(&area_b)
    })?;

    let mut ex = 0.0f32;
    let mut ey = 0.0f32;
    let mut count = 0.0f32;
    for &idx in super::faces::RIGHT_EYE
        .iter()
        .chain(super::faces::LEFT_EYE.iter())
    {
        if let Some(&[x, y]) = best.landmarks.get(idx) {
            ex += x;
            ey += y;
            count += 1.0;
        }
    }
    let eye_mid_px = if count > 0.0 {
        [ex / count, ey / count]
    } else {
        [
            0.5 * (best.box_px[0] + best.box_px[2]),
            best.box_px[1] + 0.38 * (best.box_px[3] - best.box_px[1]),
        ]
    };

    // Measure cheek-to-cheek facial width from FaceMesh landmarks 234 (right) & 454 (left) if present.
    let face_width_px = match (best.landmarks.get(234), best.landmarks.get(454)) {
        (Some(&a), Some(&b)) => (b[0] - a[0]).hypot(b[1] - a[1]).max(8.0),
        _ => (best.box_px[2] - best.box_px[0]).max(8.0),
    };

    Some(FaceFramingAnchor {
        eye_mid_px,
        face_width_px,
        roll_rad: best.roll_rad,
    })
}

/// Computes an exact inscribed `op: "crop"` for a face anchor on an `img_w × img_h` image (`A83`).
///
/// Guarantees:
/// - Normalized `x, y, width, height` lie strictly within `[0, 1] × [0, 1]`.
/// - When `angle != 0`, all 4 crop corners map back strictly inside `[0, img_w] × [0, img_h]`
///   in source coordinates (zero black/clamped corners).
pub fn compute_headshot_crop(
    img_w: u32,
    img_h: u32,
    anchor: FaceFramingAnchor,
    params: HeadshotFramingParams,
) -> EditOp {
    let w = (img_w.max(1)) as f32;
    let h = (img_h.max(1)) as f32;
    let cx = w * 0.5;
    let cy = h * 0.5;

    // Positive roll_rad = right eye lower (head tilted clockwise) -> straighten by rotating CCW
    // (negative angle in geometry::crop where positive angle is clockwise).
    let raw_angle = if params.straighten {
        (-anchor.roll_rad.to_degrees())
            .clamp(-MAX_HEADSHOT_STRAIGHTEN_DEG, MAX_HEADSHOT_STRAIGHTEN_DEG)
    } else {
        0.0
    };
    let angle = if raw_angle.abs() < 0.15 {
        0.0
    } else {
        (raw_angle * 100.0).round() / 100.0
    };

    let theta = angle.to_radians();
    let (sin_t, cos_t) = theta.sin_cos();
    let abs_cos = cos_t.abs();
    let abs_sin = sin_t.abs();

    // Forward-rotate eye midpoint into the straightened canvas coordinates.
    let edx = anchor.eye_mid_px[0] - cx;
    let edy = anchor.eye_mid_px[1] - cy;
    let eye_rx = cx + cos_t * edx - sin_t * edy;
    let eye_ry = cy + sin_t * edx + cos_t * edy;

    let (target_aspect, aspect_label) = preset_aspect(params.preset);

    // Maximum axis-aligned crop width with ratio `target_aspect` that fits BOTH inside [0, W]×[0, H]
    // AND inside the rotated source image diamond when centered.
    let cw_max_canvas = w.min(h * target_aspect);
    let cw_max_rot_w = w / (abs_cos + abs_sin / target_aspect).max(1e-6);
    let cw_max_rot_h = h / (abs_sin + abs_cos / target_aspect).max(1e-6);
    let safety = if angle.abs() > 1e-4 { 0.996 } else { 1.0 };
    let cw_max = (cw_max_canvas.min(cw_max_rot_w).min(cw_max_rot_h) * safety).max(w * 0.05);

    let min_cw = (w * 0.05).max(h * 0.05 * target_aspect).min(cw_max);
    let desired_cw = anchor.face_width_px / params.face_scale.max(0.05);
    let mut cw = desired_cw.clamp(min_cw, cw_max);
    let mut ch = cw / target_aspect;

    // Desired top-left placing eye midpoint horizontally centered and vertically at `eye_line`.
    let mut x = (eye_rx - 0.5 * cw).clamp(0.0, (w - cw).max(0.0));
    let mut y = (eye_ry - params.eye_line * ch).clamp(0.0, (h - ch).max(0.0));

    // When rotated, project crop center (x_c, y_c) into the exact feasible diamond so all 4
    // corners map strictly inside [0, W] × [0, H] in unrotated source space.
    if angle.abs() > 1e-4 {
        for _ in 0..4 {
            let hw = cw * 0.5;
            let hh = ch * 0.5;
            let lx = (cx - (abs_cos * hw + abs_sin * hh)).max(0.0);
            let ly = (cy - (abs_sin * hw + abs_cos * hh)).max(0.0);

            let xc = x + hw - cx;
            let yc = y + hh - cy;
            let u = (cos_t * xc + sin_t * yc).clamp(-lx, lx);
            let v = (-sin_t * xc + cos_t * yc).clamp(-ly, ly);

            let xc2 = cos_t * u - sin_t * v;
            let yc2 = sin_t * u + cos_t * v;
            let nx = cx + xc2 - hw;
            let ny = cy + yc2 - hh;

            if nx >= -1e-4 && ny >= -1e-4 && nx + cw <= w + 1e-4 && ny + ch <= h + 1e-4 {
                x = nx.clamp(0.0, (w - cw).max(0.0));
                y = ny.clamp(0.0, (h - ch).max(0.0));
                break;
            }
            // Clamp to canvas and tighten slightly if canvas edge intersects the rotated diamond.
            x = nx.clamp(0.0, (w - cw).max(0.0));
            y = ny.clamp(0.0, (h - ch).max(0.0));
            cw = (cw * 0.96).max(min_cw);
            ch = cw / target_aspect;
        }
    }

    let x_n = round4((x / w).clamp(0.0, 0.95));
    let y_n = round4((y / h).clamp(0.0, 0.95));
    let w_n = round4((cw / w).clamp(0.05, 1.0 - x_n));
    let h_n = round4((ch / h).clamp(0.05, 1.0 - y_n));

    EditOp {
        id: "op_headshot_crop".into(),
        op: "crop".into(),
        enabled: true,
        label: Some("Headshot framing".into()),
        params: json!({
            "x": x_n,
            "y": y_n,
            "width": w_n,
            "height": h_n,
            "angle": angle,
            "aspect": aspect_label,
        }),
        extra: BTreeMap::new(),
    }
}

/// Inserts or replaces the active `crop` op while keeping all other ops untouched (`A50`, `A83`).
pub fn merge_headshot_crop_op(existing: &[EditOp], mut crop_op: EditOp) -> Vec<EditOp> {
    if let Some(pos) = existing.iter().rposition(|o| o.op == "crop") {
        let mut out = existing.to_vec();
        crop_op.id = existing[pos].id.clone();
        out[pos] = crop_op;
        return out;
    }
    let mut out = existing.to_vec();
    let mut seq = 1usize;
    while out.iter().any(|o| o.id == crop_op.id) {
        crop_op.id = format!("op_crop_{seq}");
        seq += 1;
    }
    out.push(crop_op);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::ops::parse_op;

    fn assert_all_corners_in_source(op: &EditOp, w: f32, h: f32) {
        let x = op.params["x"].as_f64().unwrap() as f32 * w;
        let y = op.params["y"].as_f64().unwrap() as f32 * h;
        let cw = op.params["width"].as_f64().unwrap() as f32 * w;
        let ch = op.params["height"].as_f64().unwrap() as f32 * h;
        let angle = op.params["angle"].as_f64().unwrap() as f32;

        assert!(x >= -1e-2 && y >= -1e-2, "negative origin: ({x}, {y})");
        assert!(
            x + cw <= w + 0.5 && y + ch <= h + 0.5,
            "exceeds canvas: ({}, {}) > ({w}, {h})",
            x + cw,
            y + ch
        );

        let theta = angle.to_radians();
        let (sin_t, cos_t) = theta.sin_cos();
        let cx = w * 0.5;
        let cy = h * 0.5;
        for (px, py) in [(x, y), (x + cw, y), (x, y + ch), (x + cw, y + ch)] {
            let ux = px - cx;
            let uy = py - cy;
            let sx = cx + cos_t * ux + sin_t * uy;
            let sy = cy - sin_t * ux + cos_t * uy;
            assert!(
                sx >= -1.0 && sx <= w + 1.0 && sy >= -1.0 && sy <= h + 1.0,
                "rotated corner ({px}, {py}) maps outside source ({sx}, {sy}) for {w}x{h} angle={angle}"
            );
        }
    }

    #[test]
    fn all_four_presets_produce_valid_crops_with_exact_ratios() {
        let anchor = FaceFramingAnchor {
            eye_mid_px: [800.0, 420.0],
            face_width_px: 260.0,
            roll_rad: 0.0,
        };
        for (preset, expected_ratio) in [
            (HeadshotPreset::Square1x1, 1.0f32),
            (HeadshotPreset::Portrait4x5, 4.0 / 5.0),
            (HeadshotPreset::Classic2x3, 2.0 / 3.0),
            (HeadshotPreset::Passport, 35.0 / 45.0),
        ] {
            let params = HeadshotFramingParams {
                preset,
                eye_line: DEFAULT_HEADSHOT_EYE_LINE,
                face_scale: DEFAULT_HEADSHOT_FACE_SCALE,
                straighten: true,
            };
            let op = compute_headshot_crop(1600, 1067, anchor, params);
            parse_op(&op).expect("crop op must pass strict sidecar validation");
            assert_all_corners_in_source(&op, 1600.0, 1067.0);

            let cw = op.params["width"].as_f64().unwrap() as f32 * 1600.0;
            let ch = op.params["height"].as_f64().unwrap() as f32 * 1067.0;
            let ratio = cw / ch;
            assert!(
                (ratio - expected_ratio).abs() < 0.015,
                "preset {preset:?}: expected ratio {expected_ratio}, got {ratio}"
            );
        }
    }

    #[test]
    fn roll_straightening_clamps_to_15_deg_and_inscribes_without_black_corners() {
        // Off-center face with strong tilt (+22° clockwise -> straightened by -15° clamp).
        let anchor = FaceFramingAnchor {
            eye_mid_px: [220.0, 180.0],
            face_width_px: 400.0,
            roll_rad: 22.0f32.to_radians(),
        };
        let params = HeadshotFramingParams {
            preset: HeadshotPreset::Portrait4x5,
            eye_line: 0.36,
            face_scale: 0.34,
            straighten: true,
        };
        let op = compute_headshot_crop(1200, 900, anchor, params);
        parse_op(&op).expect("valid rotated crop");
        let angle = op.params["angle"].as_f64().unwrap() as f32;
        assert!((angle - (-15.0)).abs() < 1e-3, "got {angle}");
        assert_all_corners_in_source(&op, 1200.0, 900.0);

        // Straighten disabled -> angle == 0.
        let op_no_rot = compute_headshot_crop(
            1200,
            900,
            anchor,
            HeadshotFramingParams {
                straighten: false,
                ..params
            },
        );
        assert_eq!(op_no_rot.params["angle"].as_f64().unwrap(), 0.0);
    }

    #[test]
    fn merge_replaces_existing_crop_and_preserves_unknown_ops() {
        let existing = vec![
            EditOp {
                id: "op_1".into(),
                op: "exposure".into(),
                enabled: true,
                label: None,
                params: json!({ "ev": 0.4 }),
                extra: BTreeMap::new(),
            },
            EditOp {
                id: "op_future".into(),
                op: "futureWarp99".into(),
                enabled: true,
                label: None,
                params: json!({ "foo": 1 }),
                extra: BTreeMap::new(),
            },
            EditOp {
                id: "op_crop_old".into(),
                op: "crop".into(),
                enabled: true,
                label: None,
                params: json!({ "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.8, "angle": 0.0 }),
                extra: BTreeMap::new(),
            },
        ];
        let anchor = FaceFramingAnchor {
            eye_mid_px: [500.0, 350.0],
            face_width_px: 220.0,
            roll_rad: 0.05,
        };
        let crop = compute_headshot_crop(
            1000,
            1000,
            anchor,
            HeadshotFramingParams {
                preset: HeadshotPreset::Square1x1,
                eye_line: 0.36,
                face_scale: 0.34,
                straighten: true,
            },
        );
        let merged = merge_headshot_crop_op(&existing, crop);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[1].op, "futureWarp99");
        assert_eq!(merged[2].id, "op_crop_old");
        assert_eq!(merged[2].params["aspect"], "1:1");
    }
}
