//! Local blemish auto-source finder (1-click seed) and automatic facial blemish scanner
//! (`MaskTarget::Blemishes`, `A69`, `A71`, `A72`, Design 010 M2).
//!
//! - Seed mode (pure Rust, works with or without `face-detect`): given 1..=16 target click
//!   coordinates, estimates local blemish radius and searches clean neighbor patches around each
//!   target to choose an optimal healing source with matching skin tone and low gradient energy.
//! - Auto mode (`face-detect` feature): uses [`super::faces::extract_faces`] to scan skin areas
//!   inside each face oval while excluding eyes, eyebrows, nostrils and lips, detecting isolated
//!   red or dark spot anomalies and pairing each with a clean skin patch source.

use super::round4;
#[cfg(feature = "face-detect")]
use super::{point_in_polygon, polygon_bounds};
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::image::edit::ops::{DEFAULT_SPOT_FEATHER, DEFAULT_SPOT_OPACITY, MAX_SPOT_HEAL_SPOTS};
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const DEFAULT_SEED_SPOT_RADIUS: f32 = 0.014;
#[cfg(feature = "face-detect")]
const MIN_AUTO_SPOT_RADIUS: f32 = 0.006;
const MAX_AUTO_SPOT_RADIUS: f32 = 0.028;
#[cfg(feature = "face-detect")]
const MAX_AUTO_SPOTS_PER_FACE: usize = 20;

/// Finds an optimal clean-texture neighbor source for a 1-click target seed `(tx, ty)`.
pub fn detect_blemish_from_seed(
    img: &WorkingImage,
    seed_norm: (f32, f32),
    index: usize,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 8 || h < 8 || img.data.len() != w * h {
        return None;
    }

    let tx = seed_norm.0.clamp(0.0, 1.0);
    let ty = seed_norm.1.clamp(0.0, 1.0);
    let radius = estimate_seed_radius(img, tx, ty);
    let (sx, sy) = find_best_source(img, tx, ty, radius, &[]);
    Some(build_blemish_region(
        img,
        [tx, ty],
        [sx, sy],
        radius,
        0.90,
        index,
    ))
}

/// Scans all detected faces for isolated facial blemishes (pimples / red or dark spots) while
/// excluding eyes, eyebrows, lips and nostrils (`A71`, Design 010 M2).
#[cfg(feature = "face-detect")]
pub fn detect_blemishes_auto(
    img: &WorkingImage,
) -> Result<crate::model::DetectMasksResponse, crate::error::FsError> {
    let faces = super::faces::extract_faces(img)?;
    Ok(build_blemishes_for_faces(img, &faces))
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_blemishes_for_faces(
    img: &WorkingImage,
    faces: &[super::faces::DetectedFace],
) -> crate::model::DetectMasksResponse {
    use super::faces::{FACE_OVAL, LEFT_EYE, LEFT_EYEBROW, OUTER_LIPS, RIGHT_EYE, RIGHT_EYEBROW};
    use crate::model::{DetectMasksMethod, DetectMasksResponse};

    let w = img.width as usize;
    let h = img.height as usize;
    let wf = w as f32;
    let hf = h as f32;
    let long_side = wf.max(hf);

    let mut regions: Vec<DetectedMaskRegion> = Vec::new();

    for face in faces {
        if regions.len() >= MAX_SPOT_HEAL_SPOTS {
            break;
        }
        let face_oval: Vec<[f32; 2]> = FACE_OVAL.iter().map(|&i| face.landmarks[i]).collect();
        let inset_oval = scale_polygon(&face_oval, 0.92);
        let right_eye = scale_polygon(&RIGHT_EYE.map(|i| face.landmarks[i]), 1.38);
        let left_eye = scale_polygon(&LEFT_EYE.map(|i| face.landmarks[i]), 1.38);
        let right_brow = scale_polygon(&RIGHT_EYEBROW.map(|i| face.landmarks[i]), 1.35);
        let left_brow = scale_polygon(&LEFT_EYEBROW.map(|i| face.landmarks[i]), 1.35);
        let lips = scale_polygon(&OUTER_LIPS.map(|i| face.landmarks[i]), 1.25);

        let nose_tip = face.landmarks[1];
        let nose_w = (face.landmarks[358][0] - face.landmarks[129][0])
            .hypot(face.landmarks[358][1] - face.landmarks[129][1]);
        let nostril_r = (nose_w * 0.48).max(4.0);

        let Some((min_x, min_y, max_x, max_y)) = polygon_bounds(&inset_oval, w, h) else {
            continue;
        };
        let face_w = (face.box_px[2] - face.box_px[0]).max(16.0);
        if face_w < 48.0 {
            continue;
        }

        // Grid step scaled to face width (~1.5% of face width, at least 2 px).
        let step = ((face_w * 0.016).round() as usize).clamp(2, 12);
        let inner_r = ((face_w * 0.014).round() as isize).clamp(2, 14);
        let outer_r = ((face_w * 0.036).round() as isize).clamp(5, 32);

        let skin_ref = face.skin_ref.unwrap_or([0.62, 0.06, 0.08]);

        let mut candidates: Vec<(f32, f32, f32, f32)> = Vec::new(); // (score, px, py, radius_px)
        let mut y = min_y + outer_r as usize;
        while y + (outer_r as usize) <= max_y {
            let py = y as f32 + 0.5;
            let mut x = min_x + outer_r as usize;
            while x + (outer_r as usize) <= max_x {
                let px = x as f32 + 0.5;
                if !point_in_polygon(px, py, &inset_oval)
                    || point_in_polygon(px, py, &right_eye)
                    || point_in_polygon(px, py, &left_eye)
                    || point_in_polygon(px, py, &right_brow)
                    || point_in_polygon(px, py, &left_brow)
                    || point_in_polygon(px, py, &lips)
                    || (px - nose_tip[0]).hypot(py - (nose_tip[1] + nostril_r * 0.25)) < nostril_r
                {
                    x += step;
                    continue;
                }

                // Sample center disk vs clean surrounding annulus.
                let center_lab = mean_disk_oklab(img, x as isize, y as isize, inner_r);
                let (ring_lab, ring_var) = ring_stats_oklab(img, x as isize, y as isize, outer_r);

                // Surrounding ring must look like smooth, clean skin near the face's skin reference.
                let ring_skin_dist = (ring_lab[0] - skin_ref[0]).abs() * 0.6
                    + (ring_lab[1] - skin_ref[1]).abs() * 2.5
                    + (ring_lab[2] - skin_ref[2]).abs() * 1.5;
                if ring_var > 0.0022 || ring_skin_dist > 0.35 {
                    x += step;
                    continue;
                }

                let delta_a = center_lab[1] - ring_lab[1];
                let delta_l = ring_lab[0] - center_lab[0]; // positive when center is darker
                // Blemish: noticeably redder OR darker isolated spot on clean skin.
                let red_score = (delta_a - 0.022).max(0.0) * 14.0;
                let dark_score = (delta_l - 0.055).max(0.0) * 8.0;
                let score = red_score + dark_score;
                if score >= 0.28 {
                    let spot_r_px = (inner_r as f32 * 1.75).clamp(3.0, face_w * 0.045);
                    candidates.push((score, px, py, spot_r_px));
                }
                x += step;
            }
            y += step;
        }

        // Non-maximum suppression: keep strongest isolated blemishes.
        candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut kept: Vec<(f32, f32, f32, f32)> = Vec::new();
        for cand in candidates {
            if kept.len() >= MAX_AUTO_SPOTS_PER_FACE {
                break;
            }
            let too_close = kept.iter().any(|k| {
                let min_d = 2.2 * k.3.max(cand.3);
                (k.1 - cand.1).hypot(k.2 - cand.2) < min_d
            });
            if !too_close {
                kept.push(cand);
            }
        }

        let avoid_polys = [&right_eye, &left_eye, &right_brow, &left_brow, &lips];
        for (score, px, py, r_px) in kept {
            if regions.len() >= MAX_SPOT_HEAL_SPOTS {
                break;
            }
            let tx = (px / wf).clamp(0.0, 1.0);
            let ty = (py / hf).clamp(0.0, 1.0);
            let radius = (r_px / long_side).clamp(MIN_AUTO_SPOT_RADIUS, MAX_AUTO_SPOT_RADIUS);
            let (sx, sy) = find_best_source(img, tx, ty, radius, &avoid_polys);
            let conf = (0.58 + 0.35 * (score / 1.5).min(1.0)).clamp(0.55, 0.95);
            let idx = regions.len();
            regions.push(build_blemish_region(
                img,
                [tx, ty],
                [sx, sy],
                radius,
                conf,
                idx,
            ));
        }
    }

    let suggested_op = build_suggested_spot_heal_op(&regions);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method: DetectMasksMethod::AutoFace,
        regions,
        suggested_op,
        suggested_ops,
    }
}

/// Builds a validated `spotHeal` [`EditOp`] from detected blemish regions.
pub fn build_suggested_spot_heal_op(regions: &[DetectedMaskRegion]) -> Option<EditOp> {
    if regions.is_empty() {
        return None;
    }
    let spots: Vec<Value> = regions
        .iter()
        .take(MAX_SPOT_HEAL_SPOTS)
        .map(|r| r.shape.clone())
        .collect();
    let op = EditOp {
        id: "op_spot_heal_1".into(),
        op: "spotHeal".into(),
        enabled: true,
        label: Some("Spot heal".into()),
        params: json!({
            "spots": spots
        }),
        extra: BTreeMap::new(),
    };
    crate::image::edit::ops::parse_op(&op).ok()?;
    Some(op)
}

fn build_blemish_region(
    img: &WorkingImage,
    target: [f32; 2],
    source: [f32; 2],
    radius: f32,
    confidence: f32,
    index: usize,
) -> DetectedMaskRegion {
    let [tx, ty] = target;
    let [sx, sy] = source;
    let wf = img.width.max(1) as f32;
    let hf = img.height.max(1) as f32;
    let long_side = wf.max(hf);
    let rx_n = (radius * long_side / wf).clamp(0.002, 0.5);
    let ry_n = (radius * long_side / hf).clamp(0.002, 0.5);

    let spot_id = format!("sp_{}", index + 1);
    let label = if index == 0 {
        "Spot".to_owned()
    } else {
        format!("Spot {}", index + 1)
    };
    let shape = json!({
        "id": spot_id,
        "enabled": true,
        "mode": "heal",
        "target": [round4(tx), round4(ty)],
        "source": [round4(sx), round4(sy)],
        "radius": round4(radius.clamp(0.001, 0.15)),
        "feather": DEFAULT_SPOT_FEATHER,
        "opacity": DEFAULT_SPOT_OPACITY,
    });

    DetectedMaskRegion {
        id: format!("blemish_{}", index + 1),
        label,
        confidence: round4(confidence),
        bounds: DetectedMaskBounds {
            x: round4((tx - rx_n).clamp(0.0, 1.0)),
            y: round4((ty - ry_n).clamp(0.0, 1.0)),
            width: round4((rx_n * 2.0).min(1.0)),
            height: round4((ry_n * 2.0).min(1.0)),
        },
        shape,
        range: json!({}),
        floor_b: 0.0,
    }
}

/// Estimates a clean spot radius around a user click based on how far the local Oklab anomaly
/// extends before settling to the surrounding skin mean.
fn estimate_seed_radius(img: &WorkingImage, tx: f32, ty: f32) -> f32 {
    let wf = img.width as f32;
    let hf = img.height as f32;
    let long_side = wf.max(hf);
    let cx = (tx * wf).round() as isize;
    let cy = (ty * hf).round() as isize;

    let center_lab = mean_disk_oklab(img, cx, cy, 1);
    let ref_r = ((0.032 * long_side).round() as isize).clamp(6, 48);
    let (bg_lab, _) = ring_stats_oklab(img, cx, cy, ref_r);
    let center_diff = lab_dist(center_lab, bg_lab);
    if center_diff < 0.025 {
        return DEFAULT_SEED_SPOT_RADIUS;
    }

    let max_px = ((MAX_AUTO_SPOT_RADIUS * long_side).round() as isize).clamp(6, 40);
    let mut est_px = ((0.009 * long_side).round() as isize).clamp(3, max_px);
    for r in 2..=max_px {
        let (rlab, _) = ring_stats_oklab(img, cx, cy, r);
        if lab_dist(rlab, bg_lab) < center_diff * 0.30 {
            est_px = ((r as f32) * 1.45).round() as isize;
            break;
        }
    }
    (est_px as f32 / long_side).clamp(0.007, MAX_AUTO_SPOT_RADIUS)
}

/// Searches 48 neighbor candidates (`1.8 R .. 3.5 R`, 16 angles × 3 distances) for the cleanest
/// patch whose surround matches the target's surround and has minimal internal texture roughness.
fn find_best_source(
    img: &WorkingImage,
    tx: f32,
    ty: f32,
    radius: f32,
    avoid_polys: &[&Vec<[f32; 2]>],
) -> (f32, f32) {
    let wf = img.width as f32;
    let hf = img.height as f32;
    let long_side = wf.max(hf);
    let sx_scale = wf / long_side;
    let sy_scale = hf / long_side;

    let t_ax = tx * sx_scale;
    let t_ay = ty * sy_scale;
    let r_px = (radius * long_side).round().clamp(2.0, 48.0) as isize;
    let (target_ring_lab, _) = ring_stats_oklab(
        img,
        (tx * wf).round() as isize,
        (ty * hf).round() as isize,
        (r_px + 2).max(3),
    );

    let mut best: Option<(f32, f32, f32)> = None; // (cost, sx_norm, sy_norm)
    let dist_mults = [2.15f32, 2.85, 3.6];
    let angles = 16usize;

    for &mult in &dist_mults {
        let dist = radius * mult;
        for k in 0..angles {
            let theta = (k as f32) * std::f32::consts::TAU / (angles as f32);
            let cand_ax = t_ax + dist * theta.cos();
            let cand_ay = t_ay + dist * theta.sin();
            let cand_u = cand_ax / sx_scale;
            let cand_v = cand_ay / sy_scale;

            // Keep candidate safely inside the image frame with margin for its own ring.
            let margin_u = (radius * 1.15) / sx_scale;
            let margin_v = (radius * 1.15) / sy_scale;
            if cand_u < margin_u
                || cand_u > 1.0 - margin_u
                || cand_v < margin_v
                || cand_v > 1.0 - margin_v
            {
                continue;
            }

            let px = cand_u * wf;
            let py = cand_v * hf;
            #[cfg(feature = "face-detect")]
            if avoid_polys.iter().any(|p| point_in_polygon(px, py, p)) {
                continue;
            }
            #[cfg(not(feature = "face-detect"))]
            let _ = avoid_polys;

            let (cand_mean, cand_var) =
                disk_stats_oklab(img, px.round() as isize, py.round() as isize, r_px);
            let ring_r = ((r_px as f32) * 1.15).ceil() as isize;
            let (cand_ring_mean, cand_ring_var) =
                ring_stats_oklab(img, px.round() as isize, py.round() as isize, ring_r.max(2));
            let color_cost = lab_dist(cand_mean, target_ring_lab)
                + 0.65 * lab_dist(cand_ring_mean, target_ring_lab);
            let var_cost = (cand_var.sqrt() + cand_ring_var.sqrt()) * 2.2;
            let dist_cost = (mult - dist_mults[0]) * 0.015;
            let total_cost = color_cost + var_cost + dist_cost;

            if best.is_none_or(|(best_c, _, _)| total_cost < best_c) {
                best = Some((total_cost, cand_u, cand_v));
            }
        }
    }

    if let Some((_, u, v)) = best {
        (u.clamp(0.01, 0.99), v.clamp(0.01, 0.99))
    } else {
        // Fallback offset toward center of image if target sits right on a corner.
        let step_u = (radius * 2.2) / sx_scale;
        let fallback_u = if tx > 0.5 { tx - step_u } else { tx + step_u };
        (fallback_u.clamp(0.01, 0.99), ty.clamp(0.01, 0.99))
    }
}

#[inline]
fn lab_dist(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dl = a[0] - b[0];
    let da = (a[1] - b[1]) * 1.6;
    let db = (a[2] - b[2]) * 1.3;
    (dl * dl + da * da + db * db).sqrt()
}

fn mean_disk_oklab(img: &WorkingImage, cx: isize, cy: isize, radius: isize) -> [f32; 3] {
    disk_stats_oklab(img, cx, cy, radius).0
}

fn disk_stats_oklab(img: &WorkingImage, cx: isize, cy: isize, radius: isize) -> ([f32; 3], f32) {
    let w = img.width as isize;
    let h = img.height as isize;
    let uw = img.width as usize;
    let r = radius.max(1);
    let r2 = r * r;
    let step = (r / 3).max(1);

    let mut sum = [0.0f32; 3];
    let mut sum_sq = 0.0f32;
    let mut count = 0u32;

    let mut dy = -r;
    while dy <= r {
        let y = (cy + dy).clamp(0, h - 1) as usize;
        let mut dx = -r;
        while dx <= r {
            if dx * dx + dy * dy <= r2 {
                let x = (cx + dx).clamp(0, w - 1) as usize;
                let lab = linear_rgb_to_oklab(img.data[y * uw + x]);
                sum[0] += lab[0];
                sum[1] += lab[1];
                sum[2] += lab[2];
                sum_sq += lab[0] * lab[0] + lab[1] * lab[1] + lab[2] * lab[2];
                count += 1;
            }
            dx += step;
        }
        dy += step;
    }

    if count == 0 {
        return ([0.0; 3], 0.0);
    }
    let inv = 1.0 / count as f32;
    let mean = [sum[0] * inv, sum[1] * inv, sum[2] * inv];
    let mean_sq = mean[0] * mean[0] + mean[1] * mean[1] + mean[2] * mean[2];
    let var = (sum_sq * inv - mean_sq).max(0.0);
    (mean, var)
}

fn ring_stats_oklab(img: &WorkingImage, cx: isize, cy: isize, radius: isize) -> ([f32; 3], f32) {
    let w = img.width as isize;
    let h = img.height as isize;
    let uw = img.width as usize;
    let rf = radius.max(2) as f32;
    let mut sum = [0.0f32; 3];
    let mut sum_sq = 0.0f32;
    let n = 16usize;

    for k in 0..n {
        let theta = (k as f32) * std::f32::consts::TAU / (n as f32);
        let x = (cx as f32 + rf * theta.cos())
            .round()
            .clamp(0.0, (w - 1) as f32) as usize;
        let y = (cy as f32 + rf * theta.sin())
            .round()
            .clamp(0.0, (h - 1) as f32) as usize;
        let lab = linear_rgb_to_oklab(img.data[y * uw + x]);
        sum[0] += lab[0];
        sum[1] += lab[1];
        sum[2] += lab[2];
        sum_sq += lab[0] * lab[0] + lab[1] * lab[1] + lab[2] * lab[2];
    }
    let inv = 1.0 / n as f32;
    let mean = [sum[0] * inv, sum[1] * inv, sum[2] * inv];
    let mean_sq = mean[0] * mean[0] + mean[1] * mean[1] + mean[2] * mean[2];
    let var = (sum_sq * inv - mean_sq).max(0.0);
    (mean, var)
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
    fn seed_blemish_picks_clean_skin_source_avoiding_dark_edge() {
        let (w, h) = (128u32, 128u32);
        let mut data = vec![[0.52, 0.34, 0.25]; (w * h) as usize];
        // Make the entire right half dark/noisy background so the clean source MUST be chosen on the left!
        for y in 0..h as usize {
            for x in 72..w as usize {
                data[y * w as usize + x] = if (x + y).is_multiple_of(2) {
                    [0.04, 0.04, 0.04]
                } else {
                    [0.9, 0.1, 0.1]
                };
            }
        }
        // Small red blemish at (60, 64)
        for y in 61..=67usize {
            for x in 57..=63usize {
                if (x as isize - 60).pow(2) + (y as isize - 64).pow(2) <= 9 {
                    data[y * w as usize + x] = [0.68, 0.14, 0.12];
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
        let seeds = [MaskSeedPoint {
            x: 60.0 / 128.0,
            y: 64.0 / 128.0,
        }];
        let resp = detect_portrait_masks(&img, MaskTarget::Blemishes, Some(&seeds))
            .expect("seed blemish detection succeeds");
        assert_eq!(resp.method, DetectMasksMethod::Seed);
        assert_eq!(resp.regions.len(), 1);
        let op = resp.suggested_op.expect("suggested spotHeal op");
        assert_eq!(op.op, "spotHeal");
        assert_eq!(resp.suggested_ops.len(), 1);
        parse_op(&op).expect("suggested spotHeal op validates");

        let spot = &op.params["spots"][0];
        let src_x = spot["source"][0].as_f64().unwrap();
        let radius = spot["radius"].as_f64().unwrap();
        assert!(
            src_x + radius * 1.05 < 72.0 / 128.0,
            "expected clean source+ring away from dark noisy edge (< 0.5625), got src_x={src_x}, r={radius}"
        );
    }
}
