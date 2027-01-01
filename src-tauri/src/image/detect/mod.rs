//! Pure-Rust local portrait mask detectors (`A65`, `A68`, `A71`, Design 009 §5, Design 010 §2).
//!
//! Strict separation from rendering (`A65`): detectors run once on a `<= 1600 px` preview
//! [`WorkingImage`] and return pure vector polygon/radial shapes + calibrated Oklab range &
//! `floorB` values that live inside the sidecar JSON. Thumbnails, WebGL2 preview and 61 MP
//! exports never invoke any detector.

pub mod beauty;
pub mod blemish;
pub mod contour;
pub mod eyes;
#[cfg(feature = "face-detect")]
pub mod faces;
pub mod framing;
pub mod quality;
pub mod series_match;
pub mod skin;
pub mod subject;
pub mod teeth_seed;
pub mod wrinkles;

use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
use crate::model::{
    DetectMasksMethod, DetectMasksResponse, DetectedMaskRegion, MaskSeedPoint, MaskTarget,
};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Maximum working edge for local detection (`A65`, Design 009 §5.1).
pub const DETECT_MAX_SIDE: u32 = 1600;
/// Maximum number of explicit click seeds accepted in one request (Design 009 §6.4).
pub const MAX_SEED_POINTS: usize = 16;

/// Default teeth whitening slider values (Design 009 §2 E36, tuned for visible natural whitening).
pub const DEFAULT_TEETH_YELLOW_REDUCE: f32 = 65.0;
pub const DEFAULT_TEETH_RED_REDUCE: f32 = 20.0;
pub const DEFAULT_TEETH_LIFT: f32 = 45.0;
pub const DEFAULT_TEETH_WARMTH_PRESERVE: f32 = 20.0;
pub const DEFAULT_TEETH_EXPOSURE: f32 = 0.29;

/// Runs portrait mask detection on `img` (`<= 1600 px`, after any `opsBefore`).
///
/// - When `seeds` is `Some` and non-empty: runs Stage B (`teeth_seed`) on every seed point.
/// - When `seeds` is `None` or empty: runs Stage A automatic face/landmark detection (M4) when
///   compiled with feature `face-detect`, otherwise returns [`FsErrorCode::DetectionUnavailable`].
pub fn detect_portrait_masks(
    img: &WorkingImage,
    target: MaskTarget,
    seeds: Option<&[MaskSeedPoint]>,
) -> Result<DetectMasksResponse, FsError> {
    detect_portrait_masks_with_options(img, target, seeds, beauty::DetectOptions::default())
}

/// Runs portrait mask detection on `img` (`<= 1600 px`, after any `opsBefore`) with optional
/// face filtering, master intensity scaling and beauty style (`A71`, `A77`, `A78`).
pub fn detect_portrait_masks_with_options(
    img: &WorkingImage,
    target: MaskTarget,
    seeds: Option<&[MaskSeedPoint]>,
    opts: beauty::DetectOptions<'_>,
) -> Result<DetectMasksResponse, FsError> {
    if img.width == 0 || img.height == 0 || img.data.is_empty() {
        return Err(FsError::new(
            FsErrorCode::UnsupportedImage,
            "cannot detect masks on an empty image",
            None,
        ));
    }
    if !opts.intensity.is_finite() || !(0.0..=100.0).contains(&opts.intensity) {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            "intensity must be finite in 0..=100",
            None,
        ));
    }
    if let Some(indices) = opts.face_indices
        && indices.len() > MAX_SEED_POINTS
    {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("faceIndices may contain at most {MAX_SEED_POINTS} entries"),
            None,
        ));
    }

    if let Some(pts) = seeds
        && !pts.is_empty()
    {
        validate_seeds(pts)?;
        let scale = opts.intensity / beauty::DEFAULT_PORTRAIT_INTENSITY;
        let (regions, suggested_ops) = match target {
            MaskTarget::Teeth => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        teeth_seed::detect_teeth_from_seed(img, (seed.x, seed.y), idx, None)
                    {
                        regions.push(region);
                    }
                }
                let ops = build_suggested_teeth_op(&regions).into_iter().collect();
                (regions, ops)
            }
            MaskTarget::Eyes => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) = eyes::detect_eye_from_seed(img, (seed.x, seed.y), idx) {
                        regions.push(region);
                    }
                }
                let ops = eyes::build_suggested_eyes_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::Iris => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) = eyes::detect_iris_from_seed(img, (seed.x, seed.y), idx) {
                        regions.push(region);
                    }
                }
                let ops = eyes::build_suggested_iris_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::Glasses => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) = eyes::detect_glasses_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops: Vec<EditOp> = eyes::build_suggested_glasses_op(&regions)
                    .into_iter()
                    .map(|o| beauty::scale_op_intensity(&o, scale))
                    .collect();
                (regions, ops)
            }
            MaskTarget::Catchlight => {
                let mut regions = Vec::with_capacity(pts.len() * 2);
                for (idx, seed) in pts.iter().enumerate() {
                    regions.extend(eyes::detect_catchlight_from_seed(
                        img,
                        (seed.x, seed.y),
                        idx,
                    ));
                }
                let ops: Vec<EditOp> = eyes::build_suggested_catchlight_op(&regions)
                    .into_iter()
                    .map(|o| beauty::scale_op_intensity(&o, scale))
                    .collect();
                (regions, ops)
            }
            MaskTarget::Blemishes => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        blemish::detect_blemish_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops = blemish::build_suggested_spot_heal_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::Skin => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) = skin::detect_skin_from_seed(img, (seed.x, seed.y), idx) {
                        regions.push(region);
                    }
                }
                let ops = skin::build_suggested_skin_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::SkinTone => {
                let mut regions = Vec::with_capacity(pts.len());
                let mut sum_hue = 0.0f32;
                let mut sum_chroma = 0.0f32;
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some((region, hue, chroma)) =
                        skin::detect_skin_tone_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                        sum_hue += hue;
                        sum_chroma += chroma;
                    }
                }
                let n = regions.len().max(1) as f32;
                let ops: Vec<EditOp> =
                    skin::build_suggested_skin_tone_op(&regions, sum_hue / n, sum_chroma / n)
                        .into_iter()
                        .map(|o| beauty::scale_op_intensity(&o, scale))
                        .collect();
                (regions, ops)
            }
            MaskTarget::UnderEyes => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        skin::detect_under_eye_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops =
                    skin::build_suggested_under_eyes_op(&regions, skin::DEFAULT_UNDER_EYE_SHADOWS)
                        .into_iter()
                        .collect();
                (regions, ops)
            }
            MaskTarget::Wrinkles => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        wrinkles::detect_wrinkles_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops = wrinkles::build_suggested_wrinkles_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::FaceContour => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        contour::detect_face_contour_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops = contour::build_suggested_face_contour_op(&regions)
                    .into_iter()
                    .collect();
                (regions, ops)
            }
            MaskTarget::Lips => {
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) = beauty::detect_lips_from_seed(img, (seed.x, seed.y), idx)
                    {
                        regions.push(region);
                    }
                }
                let ops: Vec<EditOp> = beauty::build_suggested_lips_op(&regions)
                    .into_iter()
                    .map(|o| beauty::scale_op_intensity(&o, scale))
                    .collect();
                (regions, ops)
            }
            MaskTarget::DodgeBurn => {
                let (regions, ops) = beauty::detect_dodge_burn_from_seed(img, pts);
                let ops = ops
                    .into_iter()
                    .map(|o| beauty::scale_op_intensity(&o, scale))
                    .collect();
                (regions, ops)
            }
            MaskTarget::QuickPortrait => beauty::detect_quick_portrait_from_seed(img, pts, opts),
            MaskTarget::BeautySuite => beauty::detect_beauty_suite_from_seed(img, pts, opts),
            MaskTarget::Subject => {
                let res = subject::detect_subject_mask_from_seed(img, pts, false, opts.intensity);
                (res.regions, res.suggested_ops)
            }
            MaskTarget::Background => {
                let res = subject::detect_subject_mask_from_seed(img, pts, true, opts.intensity);
                (res.regions, res.suggested_ops)
            }
            MaskTarget::PortraitBokeh => {
                let res = subject::detect_portrait_bokeh_from_seed(img, pts, opts.intensity);
                (res.regions, res.suggested_ops)
            }
        };
        let suggested_op = suggested_ops.first().cloned();
        return Ok(DetectMasksResponse {
            method: DetectMasksMethod::Seed,
            regions,
            suggested_op,
            suggested_ops,
        });
    }

    #[cfg(feature = "face-detect")]
    {
        match target {
            MaskTarget::Teeth => faces::detect_teeth_auto(img),
            MaskTarget::Eyes => eyes::detect_eyes_auto(img),
            MaskTarget::Iris => eyes::detect_iris_auto(img),
            MaskTarget::Glasses => eyes::detect_glasses_auto(img),
            MaskTarget::Catchlight => eyes::detect_catchlight_auto(img),
            MaskTarget::Blemishes => blemish::detect_blemishes_auto(img),
            MaskTarget::Skin => skin::detect_skin_auto(img),
            MaskTarget::SkinTone => skin::detect_skin_tone_auto(img),
            MaskTarget::UnderEyes => skin::detect_under_eyes_auto(img),
            MaskTarget::Wrinkles => wrinkles::detect_wrinkles_auto(img),
            MaskTarget::FaceContour => contour::detect_face_contour_auto(img),
            MaskTarget::Lips => beauty::detect_lips_auto(img, opts),
            MaskTarget::DodgeBurn => beauty::detect_dodge_burn_auto(img, opts),
            MaskTarget::QuickPortrait => beauty::detect_quick_portrait_auto(img, opts),
            MaskTarget::BeautySuite => beauty::detect_beauty_suite_auto(img, opts),
            MaskTarget::Subject => subject::detect_subject_mask_auto(img, false, opts.intensity),
            MaskTarget::Background => subject::detect_subject_mask_auto(img, true, opts.intensity),
            MaskTarget::PortraitBokeh => subject::detect_portrait_bokeh_auto(img, opts.intensity),
        }
    }
    #[cfg(not(feature = "face-detect"))]
    {
        let _ = (target, opts);
        Err(FsError::new(
            FsErrorCode::DetectionUnavailable,
            "automatic face detection requires the face-detect feature; provide seed points",
            None,
        ))
    }
}

fn validate_seeds(pts: &[MaskSeedPoint]) -> Result<(), FsError> {
    if pts.len() > MAX_SEED_POINTS {
        return Err(FsError::new(
            FsErrorCode::InvalidSidecar,
            format!("at most {MAX_SEED_POINTS} seed points are allowed"),
            None,
        ));
    }
    for (i, s) in pts.iter().enumerate() {
        if !s.x.is_finite()
            || !s.y.is_finite()
            || !(0.0..=1.0).contains(&s.x)
            || !(0.0..=1.0).contains(&s.y)
        {
            return Err(FsError::new(
                FsErrorCode::InvalidSidecar,
                format!("seeds[{i}] coordinates must be finite in [0, 1]"),
                None,
            ));
        }
    }
    Ok(())
}

/// Builds a validated, ready-to-save `masked` [`EditOp`] from one or more detected teeth regions.
pub fn build_suggested_teeth_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }

    let shapes: Vec<Value> = regions.iter().map(|r| r.shape.clone()).collect();

    // Combine range gates conservatively across detected mouths (widest l.min..l.max and a.max)
    // and average floorB weighted by confidence so group photos stay natural.
    let mut l_min = f32::INFINITY;
    let mut l_max = 0.97f32;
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
        round4(l_min.clamp(0.10, 0.90))
    } else {
        0.24
    };
    let l_max = round4(l_max.clamp(l_min, 0.98));
    let l_feather = round4(l_feather.clamp(0.04, 0.08));
    let a_max = if a_max.is_finite() {
        round4(a_max.clamp(-0.20, 0.25))
    } else {
        0.072
    };
    let a_feather = round4(a_feather.clamp(0.01, 0.08));
    let floor_b = round4((floor_sum / weight_sum.max(1e-6)).clamp(0.0, 0.045));

    let op = EditOp {
        id: "op_teeth_1".into(),
        op: "masked".into(),
        enabled: true,
        label: Some("Teeth whitening".into()),
        params: json!({
            "role": "teeth",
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
                    "op": "exposure",
                    "enabled": true,
                    "params": {
                        "ev": DEFAULT_TEETH_EXPOSURE
                    }
                },
                {
                    "id": "sub_2",
                    "op": "neutralize",
                    "enabled": true,
                    "params": {
                        "yellowReduce": DEFAULT_TEETH_YELLOW_REDUCE,
                        "redReduce": DEFAULT_TEETH_RED_REDUCE,
                        "floorB": floor_b,
                        "warmthPreserve": DEFAULT_TEETH_WARMTH_PRESERVE,
                        "lift": DEFAULT_TEETH_LIFT
                    }
                }
            ]
        }),
        extra: BTreeMap::new(),
    };

    // Guarantee the suggested op passes strict sidecar validation.
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

#[inline]
pub(crate) fn round4(v: f32) -> f32 {
    (v * 10_000.0).round() / 10_000.0
}

#[cfg(feature = "face-detect")]
pub(crate) fn polygon_bounds(
    pts: &[[f32; 2]],
    w: usize,
    h: usize,
) -> Option<(usize, usize, usize, usize)> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &[x, y] in pts {
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    if max_x < 0.0 || max_y < 0.0 || min_x >= w as f32 || min_y >= h as f32 {
        return None;
    }
    let x0 = (min_x.floor() as isize).clamp(0, w as isize - 1) as usize;
    let y0 = (min_y.floor() as isize).clamp(0, h as isize - 1) as usize;
    let x1 = (max_x.ceil() as isize).clamp(x0 as isize, w as isize - 1) as usize;
    let y1 = (max_y.ceil() as isize).clamp(y0 as isize, h as isize - 1) as usize;
    Some((x0, y0, x1, y1))
}

#[cfg(feature = "face-detect")]
pub(crate) fn point_in_polygon(px: f32, py: f32, poly: &[[f32; 2]]) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = (poly[i][0], poly[i][1]);
        let (xj, yj) = (poly[j][0], poly[j][1]);
        let intersect = ((yi > py) != (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

pub(crate) fn median_f32(values: &mut [f32]) -> f32 {
    values.sort_by(|a, b| a.total_cmp(b));
    let mid = values.len() / 2;
    if values.len().is_multiple_of(2) {
        0.5 * (values[mid - 1] + values[mid])
    } else {
        values[mid]
    }
}
