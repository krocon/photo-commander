//! Pure-Rust local portrait mask detectors (`A65`, `A68`, Design 009 §5).
//!
//! Strict separation from rendering (`A65`): detectors run once on a `<= 1600 px` preview
//! [`WorkingImage`] and return pure vector polygon shapes + calibrated Oklab range & `floorB`
//! values that live inside the sidecar JSON. Thumbnails, WebGL2 preview and 61 MP exports never
//! invoke any detector.

#[cfg(feature = "face-detect")]
pub mod faces;
pub mod teeth_seed;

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

/// Default subtle teeth whitening slider values (Design 009 §2 E36).
pub const DEFAULT_TEETH_YELLOW_REDUCE: f32 = 35.0;
pub const DEFAULT_TEETH_LIFT: f32 = 15.0;
pub const DEFAULT_TEETH_WARMTH_PRESERVE: f32 = 40.0;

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
    if img.width == 0 || img.height == 0 || img.data.is_empty() {
        return Err(FsError::new(
            FsErrorCode::UnsupportedImage,
            "cannot detect masks on an empty image",
            None,
        ));
    }

    match target {
        MaskTarget::Teeth => match seeds {
            Some(pts) if !pts.is_empty() => {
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
                let mut regions = Vec::with_capacity(pts.len());
                for (idx, seed) in pts.iter().enumerate() {
                    if let Some(region) =
                        teeth_seed::detect_teeth_from_seed(img, (seed.x, seed.y), idx, None)
                    {
                        regions.push(region);
                    }
                }
                let suggested_op = build_suggested_teeth_op(&regions);
                Ok(DetectMasksResponse {
                    method: DetectMasksMethod::Seed,
                    regions,
                    suggested_op,
                })
            }
            _ => {
                #[cfg(feature = "face-detect")]
                {
                    faces::detect_teeth_auto(img)
                }
                #[cfg(not(feature = "face-detect"))]
                {
                    Err(FsError::new(
                        FsErrorCode::DetectionUnavailable,
                        "automatic face detection requires the face-detect feature; provide seed points",
                        None,
                    ))
                }
            }
        },
    }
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
    let mut l_max = 0.94f32;
    let mut l_feather = 0.08f32;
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
    let l_feather = round4(l_feather.clamp(0.05, 0.12));
    let a_max = if a_max.is_finite() {
        round4(a_max.clamp(-0.20, 0.25))
    } else {
        0.072
    };
    let a_feather = round4(a_feather.clamp(0.01, 0.08));
    let floor_b = round4((floor_sum / weight_sum.max(1e-6)).clamp(0.0, 0.08));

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
                    "op": "neutralize",
                    "enabled": true,
                    "params": {
                        "yellowReduce": DEFAULT_TEETH_YELLOW_REDUCE,
                        "redReduce": 0,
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
