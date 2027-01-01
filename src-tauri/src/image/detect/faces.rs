//! Stage A zero-click local face & facial-landmark detector (`A65`, `A68`, `A71`, Design 009 §5.2,
//! Design 010 §2).
//!
//! Runs two bundled, permissively licensed ONNX models 100% locally via pure-Rust `tract-onnx`:
//! 1. **YuNet** (`face_detection_yunet_2023mar.onnx`, MIT, 227 KB): multi-scale face boxes +
//!    5 facial keypoints (eyes, nose, mouth corners) across single portraits and group shots.
//! 2. **MediaPipe Face Mesh** (`face_mesh_Nx3x192x192.onnx`, Apache-2.0, 2.35 MB): 468 3D facial
//!    landmarks per face, supplying exact lip, eye, eyebrow, nose, cheek, jawline and forehead
//!    contours in a single inference pass (`extract_faces`, `A71`).

use super::{
    MAX_SEED_POINTS, build_suggested_teeth_op, median_f32, point_in_polygon, polygon_bounds,
    teeth_seed,
};
use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::model::{DetectMasksMethod, DetectMasksResponse, DetectedMaskRegion};
use std::io::Cursor;
use std::sync::OnceLock;
use tract_onnx::prelude::*;

const YUNET_ONNX: &[u8] = include_bytes!("models/face_detection_yunet_2023mar.onnx");
const FACE_MESH_ONNX: &[u8] = include_bytes!("models/face_mesh_Nx3x192x192.onnx");

const YUNET_DIM: usize = 640;
const MESH_DIM: usize = 192;

const YUNET_SCORE_THR: f32 = 0.55;
const YUNET_NMS_THR: f32 = 0.30;
const MIN_FACE_SIDE_PX: f32 = 24.0;
const MESH_PRESENCE_THR: f32 = 0.50;

// MediaPipe 468-point canonical topology indices.
pub(crate) const INNER_LIPS: [usize; 20] = [
    78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95,
];
pub(crate) const OUTER_LIPS: [usize; 20] = [
    61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146,
];
pub(crate) const RIGHT_EYE: [usize; 16] = [
    33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7,
];
pub(crate) const LEFT_EYE: [usize; 16] = [
    263, 466, 388, 387, 386, 385, 384, 398, 362, 382, 381, 380, 374, 373, 390, 249,
];
pub(crate) const FACE_OVAL: [usize; 36] = [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152,
    148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
];
pub(crate) const RIGHT_EYEBROW: [usize; 10] = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46];
pub(crate) const LEFT_EYEBROW: [usize; 10] = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276];
/// Clean cheek & mid-forehead landmarks used to calibrate per-face Oklab skin tone (`A71`).
const SKIN_SAMPLE_INDICES: [usize; 24] = [
    116, 117, 118, 123, 50, 101, 205, 187, // right cheek
    345, 346, 347, 352, 280, 330, 425, 411, // left cheek
    151, 108, 337, 109, 338, 69, 299, 9, // forehead
];

/// Single detected face with 468 MediaPipe landmarks and per-face Oklab references (`A71`).
#[derive(Debug, Clone)]
pub struct DetectedFace {
    /// Face bounding box in pixel coordinates `[x1, y1, x2, y2]`.
    pub box_px: [f32; 4],
    /// YuNet detection confidence score.
    pub score: f32,
    /// In-plane eye-line roll angle in radians.
    pub roll_rad: f32,
    /// 468 canonical 2D facial landmarks in image pixel coordinates.
    pub landmarks: Vec<[f32; 2]>,
    /// Per-face eye-white (sclera) `(L_sclera, b_sclera)` reference when estimable.
    pub sclera_ref: Option<(f32, f32)>,
    /// Per-face cheek/forehead skin-tone Oklab median `[L, a, b]` when estimable.
    pub skin_ref: Option<[f32; 3]>,
}

type RunnableModel = std::sync::Arc<TypedRunnableModel>;

struct Models {
    yunet: RunnableModel,
    mesh: RunnableModel,
}

static MODELS: OnceLock<Result<Models, String>> = OnceLock::new();

fn load_models() -> Result<&'static Models, FsError> {
    let res = MODELS.get_or_init(|| {
        let mut yunet_cur = Cursor::new(YUNET_ONNX);
        let yunet = tract_onnx::onnx()
            .model_for_read(&mut yunet_cur)
            .and_then(|m| {
                m.with_input_fact(
                    0,
                    InferenceFact::dt_shape(f32::datum_type(), tvec!(1, 3, YUNET_DIM, YUNET_DIM)),
                )
            })
            .and_then(|m| m.into_optimized())
            .and_then(|m| m.into_runnable())
            .map_err(|e| format!("failed to initialize face detector model: {e}"))?;

        let mut mesh_cur = Cursor::new(FACE_MESH_ONNX);
        let mesh = tract_onnx::onnx()
            .model_for_read(&mut mesh_cur)
            .and_then(|m| {
                m.with_input_fact(
                    0,
                    InferenceFact::dt_shape(f32::datum_type(), tvec!(1, 3, MESH_DIM, MESH_DIM)),
                )
            })
            .and_then(|m| m.into_optimized())
            .and_then(|m| m.into_runnable())
            .map_err(|e| format!("failed to initialize face landmark model: {e}"))?;

        Ok(Models { yunet, mesh })
    });

    match res {
        Ok(m) => Ok(m),
        Err(msg) => Err(FsError::new(
            FsErrorCode::DetectionUnavailable,
            msg.clone(),
            None,
        )),
    }
}

#[derive(Debug, Clone, Copy)]
struct FaceBox {
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    /// Person's right eye (viewer's left in frontal view).
    re: (f32, f32),
    /// Person's left eye (viewer's right in frontal view).
    le: (f32, f32),
    score: f32,
}

/// Runs YuNet + MediaPipe Face Mesh once on `img` and returns all detected faces sorted
/// left-to-right with 468 landmarks, sclera reference and cheek/forehead skin reference (`A71`).
pub fn extract_faces(img: &WorkingImage) -> Result<Vec<DetectedFace>, FsError> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 16 || h < 16 || img.data.len() != w * h {
        return Ok(Vec::new());
    }

    let models = load_models()?;
    let srgb = working_to_srgb_f32(img);

    let boxes = run_yunet(&models.yunet, &srgb, w, h)
        .map_err(|e| FsError::new(FsErrorCode::Io, format!("face detection failed: {e}"), None))?;

    let mut out = Vec::with_capacity(boxes.len().min(MAX_SEED_POINTS));
    for face in boxes.into_iter().take(MAX_SEED_POINTS) {
        let roll_rad = face_roll_rad(&face);
        let Some(landmarks) =
            run_face_mesh(&models.mesh, &srgb, w, h, &face, roll_rad).map_err(|e| {
                FsError::new(
                    FsErrorCode::Io,
                    format!("face landmark inference failed: {e}"),
                    None,
                )
            })?
        else {
            continue;
        };

        let right_eye: [[f32; 2]; 16] = RIGHT_EYE.map(|idx| landmarks[idx]);
        let left_eye: [[f32; 2]; 16] = LEFT_EYE.map(|idx| landmarks[idx]);
        let sclera_ref = estimate_sclera_ref(img, &right_eye, &left_eye);
        let skin_ref = estimate_skin_ref(img, &landmarks);

        out.push(DetectedFace {
            box_px: [face.x1, face.y1, face.x2, face.y2],
            score: face.score,
            roll_rad,
            landmarks,
            sclera_ref,
            skin_ref,
        });
    }

    Ok(out)
}

/// Runs zero-click Stage A + Stage B teeth detection across all smiling faces in `img`.
pub fn detect_teeth_auto(img: &WorkingImage) -> Result<DetectMasksResponse, FsError> {
    let faces = extract_faces(img)?;
    Ok(build_teeth_for_faces(img, &faces))
}

/// Builds teeth whitening masks from pre-extracted [`DetectedFace`] results (`A71`).
pub(crate) fn build_teeth_for_faces(
    img: &WorkingImage,
    faces: &[DetectedFace],
) -> DetectMasksResponse {
    let w = img.width as usize;
    let h = img.height as usize;

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();
    for face in faces {
        let inner_lips: [[f32; 2]; 20] = INNER_LIPS.map(|idx| face.landmarks[idx]);
        let outer_lips: [[f32; 2]; 20] = OUTER_LIPS.map(|idx| face.landmarks[idx]);
        let Some((seed_px, mouth_box)) =
            inspect_open_mouth(img, &face.landmarks, &inner_lips, &outer_lips)
        else {
            continue;
        };

        let seed_norm = (
            (seed_px[0] / w as f32).clamp(0.0, 1.0),
            (seed_px[1] / h as f32).clamp(0.0, 1.0),
        );
        let prior = teeth_seed::TeethPrior {
            mouth_box,
            sclera_ref: face.sclera_ref,
        };

        let idx = regions.len();
        if let Some(region) = teeth_seed::detect_teeth_from_seed(img, seed_norm, idx, Some(prior)) {
            regions.push(region);
        }
    }

    let suggested_op = build_suggested_teeth_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

fn run_yunet(
    model: &RunnableModel,
    srgb: &[[f32; 3]],
    w: usize,
    h: usize,
) -> TractResult<Vec<FaceBox>> {
    // Letterbox top-left anchored into YUNET_DIM × YUNET_DIM, zero-padded right/bottom, BGR [0..255].
    let scale = (YUNET_DIM as f32 / w as f32).min(YUNET_DIM as f32 / h as f32);
    let rw = ((w as f32 * scale).round() as usize).clamp(1, YUNET_DIM);
    let rh = ((h as f32 * scale).round() as usize).clamp(1, YUNET_DIM);

    let plane = YUNET_DIM * YUNET_DIM;
    let mut blob = vec![0f32; 3 * plane];
    let inv_scale = 1.0 / scale;
    for dy in 0..rh {
        let sy = ((dy as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (h - 1) as f32);
        let row_off = dy * YUNET_DIM;
        for dx in 0..rw {
            let sx = ((dx as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (w - 1) as f32);
            let rgb = sample_bilinear_clamp(srgb, w, h, sx, sy);
            let idx = row_off + dx;
            // YuNet expects BGR in 0..255.
            blob[idx] = rgb[2] * 255.0;
            blob[plane + idx] = rgb[1] * 255.0;
            blob[2 * plane + idx] = rgb[0] * 255.0;
        }
    }

    let input = Tensor::from_shape(&[1, 3, YUNET_DIM, YUNET_DIM], &blob)?;
    let outputs = model.run(tvec!(input.into()))?;
    decode_yunet(&outputs, scale, w as f32, h as f32)
}

fn decode_yunet(
    outputs: &TVec<TValue>,
    scale: f32,
    orig_w: f32,
    orig_h: f32,
) -> TractResult<Vec<FaceBox>> {
    if outputs.len() < 12 {
        return Ok(Vec::new());
    }
    let strides = [8usize, 16, 32];
    let mut raw = Vec::new();
    for (i, &stride) in strides.iter().enumerate() {
        let cols = YUNET_DIM / stride;
        let rows = YUNET_DIM / stride;
        let cls_v = outputs[i].to_plain_array_view::<f32>()?;
        let obj_v = outputs[i + 3].to_plain_array_view::<f32>()?;
        let bbox_v = outputs[i + 6].to_plain_array_view::<f32>()?;
        let kps_v = outputs[i + 9].to_plain_array_view::<f32>()?;
        let (Some(cls), Some(obj), Some(bbox), Some(kps)) = (
            cls_v.as_slice(),
            obj_v.as_slice(),
            bbox_v.as_slice(),
            kps_v.as_slice(),
        ) else {
            continue;
        };

        let s = stride as f32;
        let inv_scale = 1.0 / scale;
        for r in 0..rows {
            for c in 0..cols {
                let idx = r * cols + c;
                let cs = cls[idx].clamp(0.0, 1.0);
                let os = obj[idx].clamp(0.0, 1.0);
                let score = (cs * os).sqrt();
                if score < YUNET_SCORE_THR {
                    continue;
                }
                let cx = (c as f32 + bbox[idx * 4]) * s;
                let cy = (r as f32 + bbox[idx * 4 + 1]) * s;
                let bw = bbox[idx * 4 + 2].exp() * s;
                let bh = bbox[idx * 4 + 3].exp() * s;
                let x1 = ((cx - bw * 0.5) * inv_scale).clamp(0.0, orig_w);
                let y1 = ((cy - bh * 0.5) * inv_scale).clamp(0.0, orig_h);
                let x2 = ((cx + bw * 0.5) * inv_scale).clamp(0.0, orig_w);
                let y2 = ((cy + bh * 0.5) * inv_scale).clamp(0.0, orig_h);
                if (x2 - x1).max(y2 - y1) < MIN_FACE_SIDE_PX {
                    continue;
                }
                let re = (
                    ((kps[idx * 10] + c as f32) * s * inv_scale).clamp(0.0, orig_w),
                    ((kps[idx * 10 + 1] + r as f32) * s * inv_scale).clamp(0.0, orig_h),
                );
                let le = (
                    ((kps[idx * 10 + 2] + c as f32) * s * inv_scale).clamp(0.0, orig_w),
                    ((kps[idx * 10 + 3] + r as f32) * s * inv_scale).clamp(0.0, orig_h),
                );
                raw.push(FaceBox {
                    x1,
                    y1,
                    x2,
                    y2,
                    re,
                    le,
                    score,
                });
            }
        }
    }

    raw.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<FaceBox> = Vec::new();
    for cand in raw {
        if kept.iter().all(|k| box_iou(k, &cand) <= YUNET_NMS_THR) {
            kept.push(cand);
        }
    }
    // Sort left-to-right for deterministic region ordering on group photos (E39).
    kept.sort_by(|a, b| a.x1.total_cmp(&b.x1));
    Ok(kept)
}

fn box_iou(a: &FaceBox, b: &FaceBox) -> f32 {
    let ix1 = a.x1.max(b.x1);
    let iy1 = a.y1.max(b.y1);
    let ix2 = a.x2.min(b.x2);
    let iy2 = a.y2.min(b.y2);
    let inter = (ix2 - ix1).max(0.0) * (iy2 - iy1).max(0.0);
    let ua = (a.x2 - a.x1).max(0.0) * (a.y2 - a.y1).max(0.0);
    let ub = (b.x2 - b.x1).max(0.0) * (b.y2 - b.y1).max(0.0);
    let denom = ua + ub - inter;
    if denom <= 1e-6 { 0.0 } else { inter / denom }
}

fn face_roll_rad(face: &FaceBox) -> f32 {
    let fw = (face.x2 - face.x1).max(1.0);
    let dx = face.le.0 - face.re.0;
    let dy = face.le.1 - face.re.1;
    let eye_dist = dx.hypot(dy);
    // Guard against collapsed eye keypoints on near-profiles: keep crop upright if degenerate.
    if eye_dist >= 0.15 * fw && dx > -0.1 * fw {
        dy.atan2(dx).clamp(-1.2, 1.2)
    } else {
        0.0
    }
}

fn run_face_mesh(
    model: &RunnableModel,
    srgb: &[[f32; 3]],
    w: usize,
    h: usize,
    face: &FaceBox,
    angle: f32,
) -> TractResult<Option<Vec<[f32; 2]>>> {
    // MediaPipe detection_to_roi rule: square 1.5x max side, rotated to level the eye line.
    let cx = 0.5 * (face.x1 + face.x2);
    let cy = 0.5 * (face.y1 + face.y2);
    let fw = (face.x2 - face.x1).max(1.0);
    let fh = (face.y2 - face.y1).max(1.0);
    let side = 1.5 * fw.max(fh);

    let (blob, inv) = warp_roi_rgb(srgb, w, h, cx, cy, side, angle, MESH_DIM);
    let input = Tensor::from_shape(&[1, 3, MESH_DIM, MESH_DIM], &blob)?;
    let outputs = model.run(tvec!(input.into()))?;
    if outputs.len() < 2 {
        return Ok(None);
    }

    let lm_view = outputs[0].to_plain_array_view::<f32>()?;
    let logit_view = outputs[1].to_plain_array_view::<f32>()?;
    let logit = logit_view
        .iter()
        .next()
        .copied()
        .unwrap_or(f32::NEG_INFINITY);
    let prob: f32 = 1.0 / (1.0 + (-logit).exp());
    if !prob.is_finite() || prob < MESH_PRESENCE_THR {
        return Ok(None);
    }

    let Some(lm_slice) = lm_view.as_slice() else {
        return Ok(None);
    };
    if lm_slice.len() < 468 * 3 {
        return Ok(None);
    }

    let mut pts = Vec::with_capacity(468);
    for i in 0..468 {
        let lx = lm_slice[i * 3];
        let ly = lm_slice[i * 3 + 1];
        pts.push([
            inv[0] * lx + inv[1] * ly + inv[2],
            inv[3] * lx + inv[4] * ly + inv[5],
        ]);
    }
    Ok(Some(pts))
}

/// Evaluates whether the face's inner lip contour represents an open smiling mouth with visible
/// teeth, returning the best enamel seed pixel `(px, py)` and normalized inner-mouth bounding box.
fn inspect_open_mouth(
    img: &WorkingImage,
    landmarks: &[[f32; 2]],
    inner_lips: &[[f32; 2]; 20],
    outer_lips: &[[f32; 2]; 20],
) -> Option<([f32; 2], [f32; 4])> {
    let w = img.width as usize;
    let h = img.height as usize;

    let p78 = landmarks[78];
    let p308 = landmarks[308];
    let mouth_w = (p308[0] - p78[0]).hypot(p308[1] - p78[1]);
    if mouth_w < 8.0 {
        return None;
    }

    // Measure vertical opening across central inner lip pairs to catch asymmetric smiles too.
    let h_center = (landmarks[14][0] - landmarks[13][0]).hypot(landmarks[14][1] - landmarks[13][1]);
    let h_left = (landmarks[87][0] - landmarks[82][0]).hypot(landmarks[87][1] - landmarks[82][1]);
    let h_right =
        (landmarks[317][0] - landmarks[312][0]).hypot(landmarks[317][1] - landmarks[312][1]);
    let mouth_h = h_center.max(0.85 * h_left.max(h_right));
    let open_ratio = mouth_h / mouth_w;
    if mouth_h < 1.8 || open_ratio < 0.075 {
        return None;
    }

    let (min_x, min_y, max_x, max_y) = polygon_bounds(inner_lips, w, h)?;
    let (omin_x, omin_y, omax_x, omax_y) = polygon_bounds(outer_lips, w, h)?;

    // Sample lip redness reference from outer lip band (inside outer_lips, outside inner_lips).
    let mut lip_a: Vec<f32> = Vec::new();
    for y in omin_y..=omax_y {
        let py = y as f32 + 0.5;
        for x in omin_x..=omax_x {
            let px = x as f32 + 0.5;
            if point_in_polygon(px, py, outer_lips) && !point_in_polygon(px, py, inner_lips) {
                let [l, a, _] = linear_rgb_to_oklab(img.data[y * w + x]);
                if (0.15..=0.80).contains(&l) {
                    lip_a.push(a);
                }
            }
        }
    }
    let a_lip = if lip_a.is_empty() {
        0.08
    } else {
        median_f32(&mut lip_a)
    };
    let is_monochrome = a_lip.abs() < 0.025;

    // Inspect pixels inside the inner-lip polygon: count bright, non-red tooth enamel pixels and
    // find the optimal seed pixel (biased gently toward upper-center teeth).
    let cx = 0.5 * (landmarks[78][0] + landmarks[308][0]);
    let cy = 0.65 * landmarks[13][1] + 0.35 * landmarks[14][1];

    let mut total_in = 0usize;
    let mut enamel_in = 0usize;
    let mut best_seed: Option<([f32; 2], f32)> = None;
    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            if !point_in_polygon(px, py, inner_lips) {
                continue;
            }
            total_in += 1;
            let [l, a, _] = linear_rgb_to_oklab(img.data[y * w + x]);
            let is_enamel = if is_monochrome {
                l >= 0.30 && a.abs() <= 0.035
            } else {
                l >= 0.24 && a <= (a_lip - 0.010).max(0.035)
            };
            if is_enamel {
                enamel_in += 1;
                let dist_norm = ((px - cx) / mouth_w).hypot((py - cy) / mouth_h.max(2.0));
                let score = l - 2.5 * a.max(0.0) - 0.04 * dist_norm;
                if best_seed.is_none_or(|(_, best)| score > best) {
                    best_seed = Some(([px, py], score));
                }
            }
        }
    }

    // Require enough pixels inside mouth opening and at least 12% enamel-like pixels so dark open
    // mouths or tongue-only frames are skipped reliably (Design 009 §5.2).
    if total_in < 6 || (enamel_in as f32 / total_in as f32) < 0.12 {
        return None;
    }

    let (seed_px, _) = best_seed?;
    let mouth_box = [
        (min_x as f32 / w as f32).clamp(0.0, 1.0),
        (min_y as f32 / h as f32).clamp(0.0, 1.0),
        ((max_x + 1) as f32 / w as f32).clamp(0.0, 1.0),
        ((max_y + 1) as f32 / h as f32).clamp(0.0, 1.0),
    ];
    Some((seed_px, mouth_box))
}

/// Estimates per-face eye-white (sclera) `(L_sclera, b_sclera)` from both eye contours.
fn estimate_sclera_ref(
    img: &WorkingImage,
    right_eye: &[[f32; 2]; 16],
    left_eye: &[[f32; 2]; 16],
) -> Option<(f32, f32)> {
    let w = img.width as usize;
    let h = img.height as usize;
    let mut candidates: Vec<(f32, f32)> = Vec::new();

    for eye in [right_eye, left_eye] {
        let Some((min_x, min_y, max_x, max_y)) = polygon_bounds(eye, w, h) else {
            continue;
        };
        for y in min_y..=max_y {
            let py = y as f32 + 0.5;
            for x in min_x..=max_x {
                let px = x as f32 + 0.5;
                if !point_in_polygon(px, py, eye) {
                    continue;
                }
                let [l, a, b] = linear_rgb_to_oklab(img.data[y * w + x]);
                if l >= 0.35 && a <= 0.06 && b.abs() <= 0.14 {
                    candidates.push((l, b));
                }
            }
        }
    }

    if candidates.len() < 6 {
        return None;
    }

    // Keep brightest 35% inside eye contours to exclude dark pupil/iris/eyelashes.
    candidates.sort_by(|x, y| y.0.total_cmp(&x.0));
    let keep = ((candidates.len() as f32) * 0.35).ceil() as usize;
    let keep = keep.clamp(3, candidates.len());
    let mut ls: Vec<f32> = candidates[..keep].iter().map(|c| c.0).collect();
    let mut bs: Vec<f32> = candidates[..keep].iter().map(|c| c.1).collect();
    Some((median_f32(&mut ls), median_f32(&mut bs)))
}

/// Estimates per-face cheek/forehead skin-tone Oklab median `[L, a, b]` across Fitzpatrick I–VI
/// without hardcoded RGB skin thresholds (`A71`).
fn estimate_skin_ref(img: &WorkingImage, landmarks: &[[f32; 2]]) -> Option<[f32; 3]> {
    let w = img.width as isize;
    let h = img.height as isize;
    let uw = img.width as usize;
    let mut ls = Vec::with_capacity(SKIN_SAMPLE_INDICES.len());
    let mut as_ = Vec::with_capacity(SKIN_SAMPLE_INDICES.len());
    let mut bs = Vec::with_capacity(SKIN_SAMPLE_INDICES.len());

    for &idx in &SKIN_SAMPLE_INDICES {
        let Some(&[px, py]) = landmarks.get(idx) else {
            continue;
        };
        if !px.is_finite() || !py.is_finite() {
            continue;
        }
        let cx = px.round() as isize;
        let cy = py.round() as isize;
        if cx < 0 || cx >= w || cy < 0 || cy >= h {
            continue;
        }
        let mut sum = [0.0f32; 3];
        let mut count = 0u32;
        for dy in -1..=1 {
            let y = (cy + dy).clamp(0, h - 1) as usize;
            for dx in -1..=1 {
                let x = (cx + dx).clamp(0, w - 1) as usize;
                let c = img.data[y * uw + x];
                sum[0] += c[0];
                sum[1] += c[1];
                sum[2] += c[2];
                count += 1;
            }
        }
        if count == 0 {
            continue;
        }
        let inv = 1.0 / count as f32;
        let [l, a, b] = linear_rgb_to_oklab([sum[0] * inv, sum[1] * inv, sum[2] * inv]);
        if (0.12..=0.94).contains(&l) {
            ls.push(l);
            as_.push(a);
            bs.push(b);
        }
    }

    if ls.len() < 4 {
        return None;
    }
    Some([
        median_f32(&mut ls),
        median_f32(&mut as_),
        median_f32(&mut bs),
    ])
}

fn working_to_srgb_f32(img: &WorkingImage) -> Vec<[f32; 3]> {
    img.data
        .iter()
        .map(|&[r, g, b]| [linear_to_srgb(r), linear_to_srgb(g), linear_to_srgb(b)])
        .collect()
}

#[inline]
fn linear_to_srgb(v: f32) -> f32 {
    let x = v.clamp(0.0, 1.0);
    if x <= 0.003_130_8 {
        x * 12.92
    } else {
        1.055 * x.powf(1.0 / 2.4) - 0.055
    }
}

fn sample_bilinear_clamp(srgb: &[[f32; 3]], w: usize, h: usize, x: f32, y: f32) -> [f32; 3] {
    let x0 = (x.floor() as isize).clamp(0, w as isize - 1) as usize;
    let y0 = (y.floor() as isize).clamp(0, h as isize - 1) as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = (x - x.floor()).clamp(0.0, 1.0);
    let fy = (y - y.floor()).clamp(0.0, 1.0);

    let c00 = srgb[y0 * w + x0];
    let c10 = srgb[y0 * w + x1];
    let c01 = srgb[y1 * w + x0];
    let c11 = srgb[y1 * w + x1];

    let w00 = (1.0 - fx) * (1.0 - fy);
    let w10 = fx * (1.0 - fy);
    let w01 = (1.0 - fx) * fy;
    let w11 = fx * fy;
    [
        c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
        c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
        c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
    ]
}

fn sample_bilinear_zero(srgb: &[[f32; 3]], w: usize, h: usize, x: f32, y: f32) -> [f32; 3] {
    let x0 = x.floor() as isize;
    let y0 = y.floor() as isize;
    let fx = x - x0 as f32;
    let fy = y - y0 as f32;
    let wi = w as isize;
    let hi = h as isize;
    let get = |px: isize, py: isize| -> [f32; 3] {
        if px >= 0 && px < wi && py >= 0 && py < hi {
            srgb[py as usize * w + px as usize]
        } else {
            [0.0, 0.0, 0.0]
        }
    };
    let c00 = get(x0, y0);
    let c10 = get(x0 + 1, y0);
    let c01 = get(x0, y0 + 1);
    let c11 = get(x0 + 1, y0 + 1);
    let w00 = (1.0 - fx) * (1.0 - fy);
    let w10 = fx * (1.0 - fy);
    let w01 = (1.0 - fx) * fy;
    let w11 = fx * fy;
    [
        c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
        c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
        c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
    ]
}

/// Bilinear rotated square crop -> NCHW RGB `[0..1]` + inverse affine `[a, b, tx, c, d, ty]`
/// mapping crop `(u, v)` back to full-image pixel coordinates `(x, y)`.
#[allow(clippy::too_many_arguments)]
fn warp_roi_rgb(
    srgb: &[[f32; 3]],
    w: usize,
    h: usize,
    cx: f32,
    cy: f32,
    side: f32,
    angle: f32,
    out: usize,
) -> (Vec<f32>, [f32; 6]) {
    let step = side / out as f32;
    let cos = angle.cos() * step;
    let sin = angle.sin() * step;
    let half = out as f32 * 0.5;
    let tx = cx - cos * half + sin * half;
    let ty = cy - sin * half - cos * half;
    let inv = [cos, -sin, tx, sin, cos, ty];

    let plane = out * out;
    let mut blob = vec![0f32; 3 * plane];
    for v in 0..out {
        let vf = v as f32;
        let row_off = v * out;
        for u in 0..out {
            let uf = u as f32;
            let sx = inv[0] * uf + inv[1] * vf + inv[2];
            let sy = inv[3] * uf + inv[4] * vf + inv[5];
            let rgb = sample_bilinear_zero(srgb, w, h, sx, sy);
            let idx = row_off + u;
            blob[idx] = rgb[0];
            blob[plane + idx] = rgb[1];
            blob[2 * plane + idx] = rgb[2];
        }
    }
    (blob, inv)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn onnx_models_load_and_run_cleanly_on_blank_image() {
        let img = WorkingImage {
            width: 128,
            height: 96,
            data: vec![[0.2, 0.25, 0.3]; 128 * 96],
            icc: None,
            was_gray: false,
        };
        let resp = detect_teeth_auto(&img).expect("auto detection succeeds");
        assert_eq!(resp.method, DetectMasksMethod::AutoFace);
        assert!(resp.regions.is_empty());
        assert!(resp.suggested_op.is_none());
    }

    #[test]
    fn sclera_estimator_extracts_bright_low_red_eye_white() {
        let w = 64u32;
        let h = 48u32;
        // Dark skin surround
        let mut data = vec![[0.08, 0.05, 0.04]; (w * h) as usize];
        // Paint warm eye whites inside both eye boxes, with a dark pupil in the center.
        for (cx, cy) in [(20i32, 24i32), (44i32, 24i32)] {
            for y in (cy - 4)..=(cy + 4) {
                for x in (cx - 6)..=(cx + 6) {
                    let dark_iris = (x - cx).abs() <= 2 && (y - cy).abs() <= 2;
                    data[(y as u32 * w + x as u32) as usize] = if dark_iris {
                        [0.02, 0.015, 0.01]
                    } else {
                        [0.55, 0.50, 0.42]
                    };
                }
            }
        }
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let rect = |cx: f32, cy: f32| -> [[f32; 2]; 16] {
            let mut pts = [[0.0; 2]; 16];
            for (i, p) in pts.iter_mut().enumerate() {
                let ang = (i as f32) * std::f32::consts::TAU / 16.0;
                *p = [cx + 6.0 * ang.cos(), cy + 4.0 * ang.sin()];
            }
            pts
        };
        let sclera = estimate_sclera_ref(&img, &rect(20.0, 24.0), &rect(44.0, 24.0))
            .expect("sclera estimated");
        assert!(
            sclera.0 > 0.70,
            "expected bright sclera L, got {}",
            sclera.0
        );
        assert!(
            sclera.1 > 0.01 && sclera.1 < 0.08,
            "expected slightly warm b, got {}",
            sclera.1
        );
    }

    #[test]
    fn linear_to_srgb_matches_endpoints_and_midtone() {
        assert_eq!(linear_to_srgb(0.0), 0.0);
        assert!((linear_to_srgb(1.0) - 1.0).abs() < 1e-6);
        assert!((linear_to_srgb(0.214041) - 0.5).abs() < 1e-3);
    }
}
