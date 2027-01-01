//! Series Look Matching ("Match Exposure & Skin", `A84`, Design 011 §2).
//!
//! Calibrates target portraits against a chosen reference portrait by measuring the reference's
//! cheek skin-tone Oklab `(L, a, b)` and linear luminance (with central 50% median fallback for
//! semi-profiles or face-less scenes) and computing deterministic clamped `exposure` (`±2.0 EV`)
//! and `whiteBalance` (`±45`) sidecar steps.

use super::median_f32;
use crate::image::edit::WorkingImage;
use crate::image::edit::color::luma;
use crate::image::edit::oklab::linear_rgb_to_oklab;
#[cfg(feature = "face-detect")]
use crate::image::edit::oklab::oklab_to_linear_rgb;
use crate::sidecar::EditOp;
use serde_json::json;
use std::collections::BTreeMap;

pub const DEFAULT_SERIES_STRENGTH: f32 = 85.0;
pub const MAX_SERIES_BATCH: usize = 200;
pub const MAX_SERIES_EV_DELTA: f32 = 2.0;
pub const MAX_SERIES_WB_DELTA: f32 = 45.0;
const WB_TEMP_PER_OKLAB_B: f32 = 450.0;
const WB_TINT_PER_OKLAB_A: f32 = 550.0;

/// Reserved deterministic IDs for series-match ops so re-running is idempotent while staying
/// 100% standard `exposure` / `whiteBalance` ops in v1.2.0 / v2.0.0 sidecars (`A50`).
pub const SERIES_EXPOSURE_OP_ID: &str = "op_series_exp";
pub const SERIES_WB_OP_ID: &str = "op_series_wb";

/// Measured tonal & chromatic reference of a portrait preview.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LookSample {
    pub luma_lin: f32,
    pub lab: [f32; 3],
    pub from_face: bool,
}

/// Clamped exposure and white-balance deltas to align a target photo to a reference.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SeriesDeltas {
    pub ev: f32,
    pub temperature: f32,
    pub tint: f32,
}

impl SeriesDeltas {
    pub fn has_exposure(&self) -> bool {
        self.ev.abs() >= 0.01
    }

    pub fn has_white_balance(&self) -> bool {
        self.temperature.abs() >= 0.5 || self.tint.abs() >= 0.5
    }
}

/// Extracts the calibrated cheek skin reference `(luma_lin, Oklab)` of the largest detected face,
/// falling back cleanly to the central 50% image region median when no face is found (`A84`).
pub fn measure_look(img: &WorkingImage) -> Option<LookSample> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w == 0 || h == 0 || img.data.len() != w * h {
        return None;
    }

    #[cfg(feature = "face-detect")]
    if w >= 16
        && h >= 16
        && let Ok(faces) = super::faces::extract_faces(img)
    {
        let best = faces
            .iter()
            .filter(|f| f.skin_ref.is_some())
            .max_by(|a, b| {
                let aa =
                    (a.box_px[2] - a.box_px[0]).max(0.0) * (a.box_px[3] - a.box_px[1]).max(0.0);
                let ab =
                    (b.box_px[2] - b.box_px[0]).max(0.0) * (b.box_px[3] - b.box_px[1]).max(0.0);
                aa.total_cmp(&ab)
            });
        if let Some(face) = best
            && let Some(lab) = face.skin_ref
        {
            let rgb = oklab_to_linear_rgb(lab);
            let lum = luma(rgb);
            if lum.is_finite() && lum > 1e-5 {
                return Some(LookSample {
                    luma_lin: lum,
                    lab,
                    from_face: true,
                });
            }
        }
    }

    // Central 50% median fallback (x in [25%..75%], y in [25%..75%]).
    let x0 = w / 4;
    let x1 = (w - w / 4).max(x0 + 1);
    let y0 = h / 4;
    let y1 = (h - h / 4).max(y0 + 1);
    let rw = x1 - x0;
    let rh = y1 - y0;
    let total = rw * rh;
    let stride = ((total as f32 / 1600.0).sqrt().ceil() as usize).max(1);

    let mut lumas = Vec::new();
    let mut ls = Vec::new();
    let mut as_ = Vec::new();
    let mut bs = Vec::new();
    for y in (y0..y1).step_by(stride) {
        let row = y * w;
        for x in (x0..x1).step_by(stride) {
            let rgb = img.data[row + x];
            let y_lin = luma(rgb);
            if !y_lin.is_finite() {
                continue;
            }
            let lab = linear_rgb_to_oklab(rgb);
            lumas.push(y_lin.max(0.0));
            ls.push(lab[0]);
            as_.push(lab[1]);
            bs.push(lab[2]);
        }
    }
    if lumas.is_empty() {
        return None;
    }

    let luma_lin = median_f32(&mut lumas);
    if luma_lin < 1e-5 {
        return None;
    }
    let lab = [
        median_f32(&mut ls),
        median_f32(&mut as_),
        median_f32(&mut bs),
    ];
    Some(LookSample {
        luma_lin,
        lab,
        from_face: false,
    })
}

/// Computes deterministic clamped exposure & white-balance correction deltas (`A84`).
pub fn compute_series_deltas(
    reference: LookSample,
    target: LookSample,
    match_exposure: bool,
    match_white_balance: bool,
    strength: f32,
) -> SeriesDeltas {
    let s = (strength.clamp(0.0, 100.0)) / 100.0;
    let ev = if match_exposure && reference.luma_lin > 1e-5 && target.luma_lin > 1e-5 {
        let raw = (reference.luma_lin / target.luma_lin).log2() * s;
        ((raw.clamp(-MAX_SERIES_EV_DELTA, MAX_SERIES_EV_DELTA)) * 100.0).round() / 100.0
    } else {
        0.0
    };
    let (temperature, tint) = if match_white_balance {
        let db = reference.lab[2] - target.lab[2];
        let da = reference.lab[1] - target.lab[1];
        let t_raw = (db * WB_TEMP_PER_OKLAB_B * s).clamp(-MAX_SERIES_WB_DELTA, MAX_SERIES_WB_DELTA);
        let m_raw = (da * WB_TINT_PER_OKLAB_A * s).clamp(-MAX_SERIES_WB_DELTA, MAX_SERIES_WB_DELTA);
        ((t_raw * 10.0).round() / 10.0, (m_raw * 10.0).round() / 10.0)
    } else {
        (0.0, 0.0)
    };
    SeriesDeltas {
        ev,
        temperature,
        tint,
    }
}

/// Strips prior series-match ops before measuring a target photo so repeated runs stay idempotent.
pub fn strip_series_match_ops(ops: &[EditOp]) -> Vec<EditOp> {
    ops.iter()
        .filter(|o| o.id != SERIES_EXPOSURE_OP_ID && o.id != SERIES_WB_OP_ID)
        .cloned()
        .collect()
}

/// Merges computed series-match `whiteBalance` and `exposure` ops before local retouch / crop ops,
/// preserving all other user and unknown future ops (`A50`, `A84`).
pub fn merge_series_match_ops(base_ops: &[EditOp], deltas: SeriesDeltas) -> Vec<EditOp> {
    let mut out = strip_series_match_ops(base_ops);
    let insert_at = out
        .iter()
        .position(|o| {
            matches!(
                o.op.as_str(),
                "spotHeal" | "lineHeal" | "masked" | "faceContour" | "crop"
            )
        })
        .unwrap_or(out.len());

    let mut pos = insert_at;
    if deltas.has_white_balance() {
        out.insert(
            pos,
            EditOp {
                id: SERIES_WB_OP_ID.into(),
                op: "whiteBalance".into(),
                enabled: true,
                label: Some("Series match".into()),
                params: json!({
                    "temperature": deltas.temperature,
                    "tint": deltas.tint,
                }),
                extra: BTreeMap::new(),
            },
        );
        pos += 1;
    }
    if deltas.has_exposure() {
        out.insert(
            pos,
            EditOp {
                id: SERIES_EXPOSURE_OP_ID.into(),
                op: "exposure".into(),
                enabled: true,
                label: Some("Series match".into()),
                params: json!({ "ev": deltas.ev }),
                extra: BTreeMap::new(),
            },
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::ops::parse_ops;
    use crate::image::edit::{RenderQuality, apply_parsed_ops};

    fn solid_img(rgb: [f32; 3]) -> WorkingImage {
        WorkingImage {
            width: 32,
            height: 32,
            data: vec![rgb; 32 * 32],
            icc: None,
            was_gray: false,
        }
    }

    #[test]
    fn underexposed_target_converges_to_reference_luminance() {
        // Warm skin-like reference vs -1.0 EV underexposed and cooler target.
        let ref_img = solid_img([0.48, 0.32, 0.22]);
        let tgt_img = solid_img([0.22, 0.16, 0.14]);

        let ref_sample = measure_look(&ref_img).expect("ref look");
        let tgt_sample = measure_look(&tgt_img).expect("tgt look");
        let deltas = compute_series_deltas(ref_sample, tgt_sample, true, true, 100.0);

        assert!(
            deltas.ev > 0.8 && deltas.ev < 1.3,
            "expected ~+1 EV delta, got {deltas:?}"
        );
        assert!(
            deltas.temperature > 0.0,
            "cooler target should receive positive warmth delta, got {deltas:?}"
        );

        let ops = merge_series_match_ops(&[], deltas);
        let parsed = parse_ops(&ops).expect("parse ops");
        let corrected = apply_parsed_ops(tgt_img, &parsed, RenderQuality::High);
        let after = measure_look(&corrected).expect("after look");

        let err_before = (ref_sample.luma_lin - tgt_sample.luma_lin).abs();
        let err_after = (ref_sample.luma_lin - after.luma_lin).abs();
        assert!(
            err_after < err_before * 0.15,
            "luminance should converge: before={err_before} after={err_after}"
        );
    }

    #[test]
    fn deltas_clamp_strictly_and_strip_is_idempotent() {
        let ref_s = LookSample {
            luma_lin: 0.9,
            lab: [0.95, 0.25, 0.25],
            from_face: true,
        };
        let tgt_s = LookSample {
            luma_lin: 0.01,
            lab: [0.1, -0.25, -0.25],
            from_face: true,
        };
        let d = compute_series_deltas(ref_s, tgt_s, true, true, 100.0);
        assert_eq!(d.ev, MAX_SERIES_EV_DELTA);
        assert_eq!(d.temperature, MAX_SERIES_WB_DELTA);
        assert_eq!(d.tint, MAX_SERIES_WB_DELTA);

        let first = merge_series_match_ops(&[], d);
        assert_eq!(first.len(), 2);
        let second = merge_series_match_ops(&first, d);
        assert_eq!(second.len(), 2);
    }
}
