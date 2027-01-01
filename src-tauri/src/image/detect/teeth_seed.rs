//! Stage B pure-Rust Smart-Seed teeth detector (`A65`, `A68`, Design 009 §5.1).
//!
//! Zero external crates, zero ML:
//! 1. Adaptive ROI around `(seedX, seedY)`
//! 2. Oklab conversion of ROI
//! 3. Robust 9×9 enamel seed-snap (`L - 2.5 * max(a, 0)`)
//! 4. Local lip/gum redness & oral-cavity dark statistics
//! 5. Geodesic region growing with lip-gradient stop & narrow crevice bridging + horizontal closing
//! 6. Hole fill, Moore-Neighbor contour, 1× Chaikin smoothing, Douglas-Peucker (14–28 points)
//! 7. Automatic photo calibration of `range.l.min`, `range.l.feather`, `range.a.max`, `floorB`,
//!    `feather`, and `confidence`.

use super::round4;
use crate::image::edit::WorkingImage;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::model::{DetectedMaskBounds, DetectedMaskRegion};
use serde_json::json;
use std::collections::VecDeque;

/// Optional anatomical prior supplied by Stage A face/landmark detection (M4).
#[derive(Debug, Clone, Copy)]
pub struct TeethPrior {
    /// Normalized inner-mouth bounding box `(x0, y0, x1, y1)` in `[0, 1]²`.
    pub mouth_box: [f32; 4],
    /// Optional sclera reference `(L_sclera, b_sclera)` from the same face's eyes.
    pub sclera_ref: Option<(f32, f32)>,
}

/// Detects a dental arch around normalized `seed = (x, y)` and returns a calibrated
/// [`DetectedMaskRegion`] with a closed polygon of `3..=64` normalized points.
pub fn detect_teeth_from_seed(
    img: &WorkingImage,
    seed: (f32, f32),
    region_index: usize,
    prior: Option<TeethPrior>,
) -> Option<DetectedMaskRegion> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 4 || h < 4 || img.data.len() != w * h {
        return None;
    }

    // 1. Adaptive ROI around seed (Design 009 §5.1 step 1).
    let seed_px = ((seed.0 * w as f32).floor() as isize).clamp(0, w as isize - 1) as usize;
    let seed_py = ((seed.1 * h as f32).floor() as isize).clamp(0, h as isize - 1) as usize;

    let (rx0, ry0, rx1, ry1) = compute_roi(w, h, seed_px, seed_py, prior);
    let rw = rx1 - rx0;
    let rh = ry1 - ry0;
    if rw < 3 || rh < 3 {
        return None;
    }
    let sx0 = seed_px - rx0;
    let sy0 = seed_py - ry0;

    // 2. Oklab conversion of ROI.
    let n = rw * rh;
    let mut ok_l = Vec::with_capacity(n);
    let mut ok_a = Vec::with_capacity(n);
    let mut ok_b = Vec::with_capacity(n);
    for y in ry0..ry1 {
        let row = y * w;
        for x in rx0..rx1 {
            let [l, a, b] = linear_rgb_to_oklab(img.data[row + x]);
            ok_l.push(l);
            ok_a.push(a);
            ok_b.push(b);
        }
    }

    // Optional hard spatial guard from M4 mouth prior (with small tolerance margin).
    let prior_roi_box = prior.map(|p| {
        let pad_x = (p.mouth_box[2] - p.mouth_box[0]) * 0.12;
        let pad_y = (p.mouth_box[3] - p.mouth_box[1]) * 0.16;
        let px0 = (((p.mouth_box[0] - pad_x) * w as f32).floor() as isize - rx0 as isize)
            .clamp(0, rw as isize - 1) as usize;
        let py0 = (((p.mouth_box[1] - pad_y) * h as f32).floor() as isize - ry0 as isize)
            .clamp(0, rh as isize - 1) as usize;
        let px1 = (((p.mouth_box[2] + pad_x) * w as f32).ceil() as isize - rx0 as isize)
            .clamp(1, rw as isize) as usize;
        let py1 = (((p.mouth_box[3] + pad_y) * h as f32).ceil() as isize - ry0 as isize)
            .clamp(1, rh as isize) as usize;
        (px0, py0, px1, py1)
    });

    // 3. Robust 9×9 seed-snap to brightest, least-red tooth enamel pixel.
    let snap_rad = 4isize.min((rw.min(rh) / 2) as isize);
    let (mut snap_x, mut snap_y) = (sx0, sy0);
    let mut best_score = f32::NEG_INFINITY;
    for dy in -snap_rad..=snap_rad {
        let ny = sy0 as isize + dy;
        if ny < 0 || ny >= rh as isize {
            continue;
        }
        for dx in -snap_rad..=snap_rad {
            let nx = sx0 as isize + dx;
            if nx < 0 || nx >= rw as isize {
                continue;
            }
            let (nxu, nyu) = (nx as usize, ny as usize);
            if let Some((px0, py0, px1, py1)) = prior_roi_box
                && (nxu < px0 || nxu >= px1 || nyu < py0 || nyu >= py1)
            {
                continue;
            }
            let idx = nyu * rw + nxu;
            let dist_penalty = 0.0015 * ((dx * dx + dy * dy) as f32).sqrt();
            let score = ok_l[idx] - 2.5 * ok_a[idx].max(0.0) - dist_penalty;
            if score > best_score {
                best_score = score;
                snap_x = nxu;
                snap_y = nyu;
            }
        }
    }

    // Robust enamel seed reference: average of top 3 enamel-score pixels in 3×3 around snap.
    let mut patch: Vec<(f32, f32, f32, f32)> = Vec::with_capacity(9);
    for dy in -1isize..=1 {
        let ny = snap_y as isize + dy;
        if ny < 0 || ny >= rh as isize {
            continue;
        }
        for dx in -1isize..=1 {
            let nx = snap_x as isize + dx;
            if nx < 0 || nx >= rw as isize {
                continue;
            }
            let idx = (ny as usize) * rw + (nx as usize);
            let score = ok_l[idx] - 2.5 * ok_a[idx].max(0.0);
            patch.push((score, ok_l[idx], ok_a[idx], ok_b[idx]));
        }
    }
    patch.sort_by(|a, b| b.0.total_cmp(&a.0));
    let k = patch.len().clamp(1, 3);
    let l_seed = patch[..k].iter().map(|p| p.1).sum::<f32>() / k as f32;
    let a_seed = patch[..k].iter().map(|p| p.2).sum::<f32>() / k as f32;
    let b_seed = patch[..k].iter().map(|p| p.3).sum::<f32>() / k as f32;

    // 4. Local tissue statistics in ROI (lip/gum reference + oral cavity threshold).
    let mut mid_a: Vec<f32> = Vec::with_capacity(n / 2);
    for i in 0..n {
        if (0.20..=0.75).contains(&ok_l[i]) {
            mid_a.push(ok_a[i]);
        }
    }
    let a_lip_raw = if mid_a.is_empty() {
        a_seed + 0.06
    } else {
        percentile(&mut mid_a, 0.80)
    };
    let a_lip = a_lip_raw.max(a_seed + 0.025);
    let a_delta = (a_lip - a_seed).clamp(0.025, 0.16);
    let a_mid = a_seed + 0.45 * a_delta;
    let l_dark = (l_seed * 0.52).max(0.10);

    let is_enamel_like = |idx: usize| -> bool {
        let l = ok_l[idx];
        let a = ok_a[idx];
        let b = ok_b[idx];
        if l <= l_dark || a >= a_mid {
            return false;
        }
        let da = a - a_seed;
        let db = b - b_seed;
        if da > a_delta * 0.55 {
            return false;
        }
        if db.abs() > 0.085 {
            return false;
        }
        da.hypot(0.6 * db) < 0.095
    };

    // 5. Geodesic BFS region growing with lip-gradient stop + horizontal inter-tooth gap bridge.
    let mut visited = vec![false; n];
    let mut mask = vec![false; n];
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();
    let max_area = ((n as f32) * 0.45).max(16.0) as usize;
    let mut area = 0usize;

    let start_idx = snap_y * rw + snap_x;
    visited[start_idx] = true;
    mask[start_idx] = true;
    area += 1;
    queue.push_back((snap_x, snap_y));

    let bridge_span = ((rw.min(rh) as f32) / 45.0).round().clamp(2.0, 5.0) as isize;
    let lip_grad_stop = (a_delta * 0.42).clamp(0.022, 0.055);
    let in_prior = |x: usize, y: usize| -> bool {
        match prior_roi_box {
            Some((px0, py0, px1, py1)) => x >= px0 && x < px1 && y >= py0 && y < py1,
            None => true,
        }
    };

    while let Some((cx, cy)) = queue.pop_front() {
        if area >= max_area {
            break;
        }
        let c_idx = cy * rw + cx;
        let c_a = ok_a[c_idx];

        // 8-connected standard expansion.
        for dy in -1isize..=1 {
            let ny_i = cy as isize + dy;
            if ny_i < 0 || ny_i >= rh as isize {
                continue;
            }
            let ny = ny_i as usize;
            for dx in -1isize..=1 {
                if dx == 0 && dy == 0 {
                    continue;
                }
                let nx_i = cx as isize + dx;
                if nx_i < 0 || nx_i >= rw as isize {
                    continue;
                }
                let nx = nx_i as usize;
                let n_idx = ny * rw + nx;
                if visited[n_idx] || !in_prior(nx, ny) {
                    continue;
                }
                // Stop sharply at lip/gum redness gradient.
                if ok_a[n_idx] - c_a > lip_grad_stop && ok_a[n_idx] > a_seed + 0.012 {
                    continue;
                }
                if is_enamel_like(n_idx) {
                    visited[n_idx] = true;
                    mask[n_idx] = true;
                    area += 1;
                    queue.push_back((nx, ny));
                    if area >= max_area {
                        break;
                    }
                }
            }
            if area >= max_area {
                break;
            }
        }

        // Narrow horizontal bridge across dark inter-tooth gaps (never bridging across red lips!).
        if area < max_area {
            for dir in [-1isize, 1] {
                for step in 2..=bridge_span {
                    let tx_i = cx as isize + dir * step;
                    if tx_i < 0 || tx_i >= rw as isize {
                        break;
                    }
                    let tx = tx_i as usize;
                    let t_idx = cy * rw + tx;
                    if !in_prior(tx, cy) {
                        break;
                    }
                    // Abort bridge immediately if intervening pixel is red lip/gum tissue.
                    if ok_a[t_idx] >= a_mid + 0.010 {
                        break;
                    }
                    if !visited[t_idx] && is_enamel_like(t_idx) {
                        visited[t_idx] = true;
                        mask[t_idx] = true;
                        area += 1;
                        queue.push_back((tx, cy));
                        break;
                    }
                }
            }
        }
    }

    // Horizontal morphological closing (adaptive kernel width 3..=7 px, height 2..=3 px)
    // smooths narrow vertical tooth gaps into one cohesive dental arch (Design 009 §5.1).
    let close_rx = ((rw as f32) / 55.0).round().clamp(1.0, 3.0) as usize; // width = 2*rx+1 in 3..=7
    let close_ry = if rh >= 120 { 1 } else { 0 }; // height 1..=3
    let closed = morphological_close(&mask, rw, rh, close_rx, close_ry);

    // Keep largest connected component containing snap (or overall largest if snap fell outside).
    let comp = keep_seed_component(&closed, rw, rh, snap_x, snap_y);
    let filled = fill_internal_holes(&comp, rw, rh);

    let arch_indices: Vec<usize> = filled
        .iter()
        .enumerate()
        .filter_map(|(i, &on)| on.then_some(i))
        .collect();

    // Bounding box in ROI pixel coords.
    let (mut min_x, mut max_x, mut min_y, mut max_y) = (rw, 0usize, rh, 0usize);
    for &idx in &arch_indices {
        let x = idx % rw;
        let y = idx / rw;
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }

    // 6. Contour extraction -> 1× Chaikin smoothing -> Douglas-Peucker (14–28 pts, guaranteed 3..=64).
    let raw_contour = if arch_indices.len() >= 4 {
        moore_neighbor_contour(&filled, rw, rh)
    } else {
        Vec::new()
    };

    let poly_roi: Vec<[f32; 2]> = if raw_contour.len() >= 4 {
        let smoothed = chaikin_closed(&raw_contour);
        simplify_closed_polygon(&smoothed, 14, 28, 3, 64)
    } else {
        // Safe octagonal fallback around snapped enamel seed.
        let r_fallback = (rw.min(rh) as f32 * 0.08).clamp(2.0, 10.0);
        (0..8)
            .map(|i| {
                let ang = (i as f32) * std::f32::consts::TAU / 8.0;
                [
                    (snap_x as f32 + r_fallback * 1.4 * ang.cos()).clamp(0.0, (rw - 1) as f32),
                    (snap_y as f32 + r_fallback * 0.7 * ang.sin()).clamp(0.0, (rh - 1) as f32),
                ]
            })
            .collect()
    };

    let poly_norm: Vec<[f32; 2]> = poly_roi
        .iter()
        .map(|&[px, py]| {
            [
                round4(((rx0 as f32 + px + 0.5) / w as f32).clamp(0.0, 1.0)),
                round4(((ry0 as f32 + py + 0.5) / h as f32).clamp(0.0, 1.0)),
            ]
        })
        .collect();

    // Normalized bounds from polygon points.
    let mut b_min_x = 1.0f32;
    let mut b_max_x = 0.0f32;
    let mut b_min_y = 1.0f32;
    let mut b_max_y = 0.0f32;
    for &[nx, ny] in &poly_norm {
        b_min_x = b_min_x.min(nx);
        b_max_x = b_max_x.max(nx);
        b_min_y = b_min_y.min(ny);
        b_max_y = b_max_y.max(ny);
    }
    let bounds = DetectedMaskBounds {
        x: round4(b_min_x),
        y: round4(b_min_y),
        width: round4((b_max_x - b_min_x).max(0.001)),
        height: round4((b_max_y - b_min_y).max(0.001)),
    };

    // 7. Automatic photo calibration (Design 009 §5.1 step 7).
    let mut arch_l: Vec<f32> = arch_indices.iter().map(|&i| ok_l[i]).collect();
    let mut arch_a: Vec<f32> = arch_indices.iter().map(|&i| ok_a[i]).collect();
    if arch_l.is_empty() {
        arch_l.push(l_seed);
        arch_a.push(a_seed);
    }
    let l_p18 = percentile(&mut arch_l.clone(), 0.18);
    let l_p90 = percentile(&mut arch_l, 0.90);
    // Offset `l.min` cleanly below lit teeth (`l_p18`) so `eval_range_band`'s symmetric
    // `smoothstep(lo - f, lo + f, L)` reaches full weight 1.0 across enamel while still blocking
    // dark crevices and oral-cavity shadows (`L <= ~0.25`).
    let range_l_feather = round4(((l_p90 - l_p18) * 0.16).clamp(0.04, 0.07));
    let range_l_min = round4((l_p18 - 0.18).clamp(0.18, 0.55));
    // Sclera white-point upper luminance guard when available (Design 009 §5.2): protect specular
    // highlights without attenuating normal bright enamel.
    let range_l_max = match prior.and_then(|p| p.sclera_ref) {
        Some((l_sclera, _)) => {
            let sclera_cap = l_sclera + 0.20;
            let enamel_floor = (l_p90 + 0.08).max(0.92);
            round4(
                sclera_cap
                    .max(enamel_floor)
                    .clamp((range_l_min + 0.10).min(0.95), 0.97),
            )
        }
        None => 0.97f32,
    };

    let a_teeth_med = percentile(&mut arch_a.clone(), 0.50);
    let a_teeth_p90 = percentile(&mut arch_a, 0.90);

    // Outer lip/gum ring (6..=10 px dilation, scaled down on tiny images).
    let ring_r = ((rw.min(rh) as f32) / 16.0).round().clamp(2.0, 10.0) as usize;
    let dilated = dilate_box(&filled, rw, rh, ring_r, ring_r);
    let mut ring_a: Vec<f32> = Vec::new();
    for i in 0..n {
        if dilated[i] && !filled[i] {
            ring_a.push(ok_a[i]);
        }
    }
    let (a_ring_p25, a_ring_med) = if ring_a.is_empty() {
        (a_lip, a_lip)
    } else {
        let mut copy = ring_a.clone();
        (percentile(&mut ring_a, 0.25), percentile(&mut copy, 0.50))
    };

    let range_a_max = round4(
        (0.45 * a_teeth_p90 + 0.55 * a_ring_p25)
            .max(a_teeth_p90 + 0.016)
            .clamp(-0.20, 0.25),
    );
    let range_a_feather = 0.02f32;

    // Median Oklab `b` on lit enamel pixels (L >= l_p18) -> ambient floorB.
    let mut enamel_b: Vec<f32> = arch_indices
        .iter()
        .filter(|&&i| ok_l[i] >= l_p18)
        .map(|&i| ok_b[i])
        .collect();
    if enamel_b.is_empty() {
        enamel_b.push(b_seed);
    }
    let median_b_teeth = percentile(&mut enamel_b, 0.50);
    // Keep a gentle ambient warmth floor without locking yellow enamel stains in place.
    let mut floor_b = (median_b_teeth * 0.45).clamp(0.0, 0.045);
    if let Some((_, b_sclera)) = prior.and_then(|p| p.sclera_ref) {
        // Prefer the face's sclera white-point reference over stained enamel.
        let sclera_floor = b_sclera.clamp(0.0, 0.045);
        floor_b = (0.35 * floor_b + 0.65 * sclera_floor).clamp(0.0, 0.045);
    }
    let floor_b = round4(floor_b);

    let mouth_h_px = if max_y >= min_y {
        (max_y - min_y + 1) as f32
    } else {
        4.0
    };
    let mouth_w_px = if max_x >= min_x {
        (max_x - min_x + 1) as f32
    } else {
        8.0
    };
    let long_side = w.max(h) as f32;
    let feather = round4((0.0025 + 0.002 * (mouth_h_px / long_side)).clamp(0.002, 0.008));

    // Confidence in [0.0, 1.0]: combines lip-vs-tooth redness separation, plausible area and aspect.
    let contrast_score = ((a_ring_med - a_teeth_med) / 0.06).clamp(0.0, 1.0);
    let area_frac = arch_indices.len() as f32 / n as f32;
    let area_score = if arch_indices.len() < 4 {
        0.15
    } else if area_frac > 0.42 {
        0.35
    } else {
        1.0
    };
    let aspect = mouth_w_px / mouth_h_px.max(1.0);
    let aspect_score = if (0.5..=8.0).contains(&aspect) {
        1.0
    } else {
        0.6
    };
    let confidence =
        round4((0.55 * contrast_score + 0.30 * area_score + 0.15 * aspect_score).clamp(0.05, 0.99));

    let shape_id = format!("sh_teeth_{}", region_index + 1);
    let label = if region_index == 0 {
        "Teeth".to_owned()
    } else {
        format!("Teeth {}", region_index + 1)
    };

    let shape = json!({
        "id": shape_id,
        "kind": "polygon",
        "mode": "add",
        "enabled": true,
        "strength": 1.0,
        "feather": feather,
        "points": poly_norm
    });

    let range = json!({
        "l": { "min": range_l_min, "max": range_l_max, "feather": range_l_feather },
        "a": { "max": range_a_max, "feather": range_a_feather }
    });

    Some(DetectedMaskRegion {
        id: format!("teeth_{}", region_index + 1),
        label,
        confidence,
        bounds,
        shape,
        range,
        floor_b,
    })
}

fn compute_roi(
    w: usize,
    h: usize,
    seed_x: usize,
    seed_y: usize,
    prior: Option<TeethPrior>,
) -> (usize, usize, usize, usize) {
    if let Some(p) = prior {
        let bw = ((p.mouth_box[2] - p.mouth_box[0]) * w as f32).max(16.0);
        let bh = ((p.mouth_box[3] - p.mouth_box[1]) * h as f32).max(12.0);
        let pad_x = (bw * 0.65).clamp(16.0, 120.0);
        let pad_y = (bh * 0.90).clamp(16.0, 120.0);
        let rx0 = ((p.mouth_box[0] * w as f32 - pad_x).floor() as isize).clamp(0, w as isize - 1)
            as usize;
        let ry0 = ((p.mouth_box[1] * h as f32 - pad_y).floor() as isize).clamp(0, h as isize - 1)
            as usize;
        let rx1 = ((p.mouth_box[2] * w as f32 + pad_x).ceil() as isize)
            .clamp(rx0 as isize + 1, w as isize) as usize;
        let ry1 = ((p.mouth_box[3] * h as f32 + pad_y).ceil() as isize)
            .clamp(ry0 as isize + 1, h as isize) as usize;
        return (rx0, ry0, rx1, ry1);
    }

    let side = (0.18 * (w.min(h) as f32)).clamp(96.0, 320.0).round() as usize;
    let half_w = (side / 2).min(w / 2).max(1);
    let half_h = (side / 2).min(h / 2).max(1);
    let rx0 = seed_x.saturating_sub(half_w);
    let ry0 = seed_y.saturating_sub(half_h);
    let rx1 = (seed_x + half_w).min(w).max(rx0 + 1);
    let ry1 = (seed_y + half_h).min(h).max(ry0 + 1);
    (rx0, ry0, rx1, ry1)
}

fn percentile(vals: &mut [f32], q: f32) -> f32 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(f32::total_cmp);
    let pos = (q.clamp(0.0, 1.0) * (vals.len() - 1) as f32).round() as usize;
    vals[pos.min(vals.len() - 1)]
}

fn dilate_box(src: &[bool], w: usize, h: usize, rx: usize, ry: usize) -> Vec<bool> {
    if rx == 0 && ry == 0 {
        return src.to_vec();
    }
    // Separable horizontal then vertical box dilation.
    let mut tmp = vec![false; w * h];
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let x0 = x.saturating_sub(rx);
            let x1 = (x + rx).min(w - 1);
            let mut any = false;
            for xx in x0..=x1 {
                if src[row + xx] {
                    any = true;
                    break;
                }
            }
            tmp[row + x] = any;
        }
    }
    if ry == 0 {
        return tmp;
    }
    let mut out = vec![false; w * h];
    for y in 0..h {
        let y0 = y.saturating_sub(ry);
        let y1 = (y + ry).min(h - 1);
        for x in 0..w {
            let mut any = false;
            for yy in y0..=y1 {
                if tmp[yy * w + x] {
                    any = true;
                    break;
                }
            }
            out[y * w + x] = any;
        }
    }
    out
}

fn erode_box(src: &[bool], w: usize, h: usize, rx: usize, ry: usize) -> Vec<bool> {
    if rx == 0 && ry == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![false; w * h];
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let x0 = x.saturating_sub(rx);
            let x1 = (x + rx).min(w - 1);
            let mut all = true;
            for xx in x0..=x1 {
                if !src[row + xx] {
                    all = false;
                    break;
                }
            }
            tmp[row + x] = all;
        }
    }
    if ry == 0 {
        return tmp;
    }
    let mut out = vec![false; w * h];
    for y in 0..h {
        let y0 = y.saturating_sub(ry);
        let y1 = (y + ry).min(h - 1);
        for x in 0..w {
            let mut all = true;
            for yy in y0..=y1 {
                if !tmp[yy * w + x] {
                    all = false;
                    break;
                }
            }
            out[y * w + x] = all;
        }
    }
    out
}

fn morphological_close(src: &[bool], w: usize, h: usize, rx: usize, ry: usize) -> Vec<bool> {
    let dilated = dilate_box(src, w, h, rx, ry);
    erode_box(&dilated, w, h, rx, ry)
}

fn keep_seed_component(
    src: &[bool],
    w: usize,
    h: usize,
    seed_x: usize,
    seed_y: usize,
) -> Vec<bool> {
    let n = w * h;
    let mut out = vec![false; n];
    let seed_idx = seed_y * w + seed_x;
    if src[seed_idx] {
        flood_component(src, w, h, seed_x, seed_y, &mut out);
        return out;
    }
    // Find largest connected component if closing eroded the seed pixel.
    let mut seen = vec![false; n];
    let mut best_coords: Vec<usize> = Vec::new();
    let mut q = VecDeque::new();
    for i in 0..n {
        if !src[i] || seen[i] {
            continue;
        }
        seen[i] = true;
        q.push_back((i % w, i / w));
        let mut cur = vec![i];
        while let Some((cx, cy)) = q.pop_front() {
            for (dx, dy) in [(-1isize, 0), (1, 0), (0, -1), (0, 1)] {
                let nx = cx as isize + dx;
                let ny = cy as isize + dy;
                if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                    let ni = ny as usize * w + nx as usize;
                    if src[ni] && !seen[ni] {
                        seen[ni] = true;
                        cur.push(ni);
                        q.push_back((nx as usize, ny as usize));
                    }
                }
            }
        }
        if cur.len() > best_coords.len() {
            best_coords = cur;
        }
    }
    for idx in best_coords {
        out[idx] = true;
    }
    out
}

fn flood_component(src: &[bool], w: usize, h: usize, sx: usize, sy: usize, out: &mut [bool]) {
    let mut q = VecDeque::new();
    out[sy * w + sx] = true;
    q.push_back((sx, sy));
    while let Some((cx, cy)) = q.pop_front() {
        for (dx, dy) in [(-1isize, 0), (1, 0), (0, -1), (0, 1)] {
            let nx = cx as isize + dx;
            let ny = cy as isize + dy;
            if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                let ni = ny as usize * w + nx as usize;
                if src[ni] && !out[ni] {
                    out[ni] = true;
                    q.push_back((nx as usize, ny as usize));
                }
            }
        }
    }
}

fn fill_internal_holes(src: &[bool], w: usize, h: usize) -> Vec<bool> {
    let n = w * h;
    let mut exterior = vec![false; n];
    let mut q = VecDeque::new();

    for x in 0..w {
        for y in [0, h - 1] {
            let idx = y * w + x;
            if !src[idx] && !exterior[idx] {
                exterior[idx] = true;
                q.push_back((x, y));
            }
        }
    }
    for y in 0..h {
        for x in [0, w - 1] {
            let idx = y * w + x;
            if !src[idx] && !exterior[idx] {
                exterior[idx] = true;
                q.push_back((x, y));
            }
        }
    }
    while let Some((cx, cy)) = q.pop_front() {
        for (dx, dy) in [(-1isize, 0), (1, 0), (0, -1), (0, 1)] {
            let nx = cx as isize + dx;
            let ny = cy as isize + dy;
            if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                let ni = ny as usize * w + nx as usize;
                if !src[ni] && !exterior[ni] {
                    exterior[ni] = true;
                    q.push_back((nx as usize, ny as usize));
                }
            }
        }
    }
    exterior.into_iter().map(|ext| !ext).collect()
}

/// Traces the outer boundary of a single 4-connected binary region using Moore-Neighbor tracing.
fn moore_neighbor_contour(mask: &[bool], w: usize, h: usize) -> Vec<[f32; 2]> {
    // 8 clockwise offsets starting from West (-1, 0).
    const DIRS: [(isize, isize); 8] = [
        (-1, 0),
        (-1, -1),
        (0, -1),
        (1, -1),
        (1, 0),
        (1, 1),
        (0, 1),
        (-1, 1),
    ];

    let is_on = |x: isize, y: isize| -> bool {
        x >= 0 && x < w as isize && y >= 0 && y < h as isize && mask[y as usize * w + x as usize]
    };

    // Find top-most, then left-most foreground pixel (its West neighbor is guaranteed background).
    let mut start: Option<(isize, isize)> = None;
    'find: for y in 0..h {
        for x in 0..w {
            if mask[y * w + x] {
                start = Some((x as isize, y as isize));
                break 'find;
            }
        }
    }
    let Some((sx, sy)) = start else {
        return Vec::new();
    };

    let mut contour = vec![[sx as f32, sy as f32]];
    let mut cur = (sx, sy);
    let mut back_dir: usize = 0; // came from West
    let max_steps = (w + h) * 8 + 64;

    for _ in 0..max_steps {
        let mut found: Option<((isize, isize), usize)> = None;
        for step in 1..=8 {
            let d = (back_dir + step) % 8;
            let nx = cur.0 + DIRS[d].0;
            let ny = cur.1 + DIRS[d].1;
            if is_on(nx, ny) {
                // New backtrack pixel is the direction before `d`, viewed from `(nx, ny)`.
                let prev_d = (d + 7) % 8;
                let prev_x = cur.0 + DIRS[prev_d].0;
                let prev_y = cur.1 + DIRS[prev_d].1;
                let back_dx = prev_x - nx;
                let back_dy = prev_y - ny;
                let next_back = DIRS
                    .iter()
                    .position(|&(ox, oy)| ox == back_dx && oy == back_dy)
                    .unwrap_or((d + 4) % 8);
                found = Some(((nx, ny), next_back));
                break;
            }
        }
        let Some((next_pt, next_back)) = found else {
            break;
        };
        if next_pt == (sx, sy) && contour.len() > 2 {
            break;
        }
        contour.push([next_pt.0 as f32, next_pt.1 as f32]);
        cur = next_pt;
        back_dir = next_back;
    }

    contour
}

/// One iteration of closed-loop Chaikin corner-cutting smoothing.
fn chaikin_closed(pts: &[[f32; 2]]) -> Vec<[f32; 2]> {
    let n = pts.len();
    if n < 3 {
        return pts.to_vec();
    }
    let mut out = Vec::with_capacity(n * 2);
    for i in 0..n {
        let p0 = pts[i];
        let p1 = pts[(i + 1) % n];
        out.push([0.75 * p0[0] + 0.25 * p1[0], 0.75 * p0[1] + 0.25 * p1[1]]);
        out.push([0.25 * p0[0] + 0.75 * p1[0], 0.25 * p0[1] + 0.75 * p1[1]]);
    }
    out
}

/// Simplifies a closed polygon via Douglas-Peucker, adapting epsilon to target `[target_min, target_max]`
/// vertices and guaranteeing the returned length lies in `[hard_min, hard_max]`.
fn simplify_closed_polygon(
    pts: &[[f32; 2]],
    target_min: usize,
    target_max: usize,
    hard_min: usize,
    hard_max: usize,
) -> Vec<[f32; 2]> {
    if pts.len() <= target_max {
        return pts.to_vec();
    }

    // Split the closed loop at the pair of antipodal-ish vertices (leftmost & rightmost) so DP
    // preserves both corners of the mouth symmetrically.
    let mut idx_a = 0usize;
    let mut idx_b = 0usize;
    for (i, &[x, _]) in pts.iter().enumerate() {
        if x < pts[idx_a][0] {
            idx_a = i;
        }
        if x > pts[idx_b][0] {
            idx_b = i;
        }
    }
    if idx_a == idx_b {
        idx_b = (idx_a + pts.len() / 2) % pts.len();
    }

    let (chain1, chain2) = split_loop(pts, idx_a, idx_b);

    let run_dp = |eps: f32| -> Vec<[f32; 2]> {
        let s1 = douglas_peucker(&chain1, eps);
        let s2 = douglas_peucker(&chain2, eps);
        let mut combined = Vec::with_capacity(s1.len() + s2.len());
        combined.extend_from_slice(&s1);
        if s2.len() > 2 {
            combined.extend_from_slice(&s2[1..s2.len() - 1]);
        }
        combined
    };

    // Binary search epsilon for target range.
    let mut lo = 0.05f32;
    let mut hi = 24.0f32;
    let mut best = run_dp(1.0);
    for _ in 0..18 {
        let mid = 0.5 * (lo + hi);
        let cand = run_dp(mid);
        let len = cand.len();
        if (target_min..=target_max).contains(&len) {
            return cand;
        }
        if (hard_min..=hard_max).contains(&len)
            && (len.abs_diff(20) < best.len().abs_diff(20) || best.len() > hard_max)
        {
            best = cand;
        }
        if len > target_max {
            lo = mid;
        } else {
            hi = mid;
        }
    }

    if best.len() > hard_max {
        // Uniform decimation guarantee <= hard_max.
        let step = best.len() as f32 / target_max as f32;
        best = (0..target_max)
            .map(|i| best[((i as f32) * step).floor() as usize % best.len()])
            .collect();
    }
    if best.len() < hard_min {
        let mut res = pts.to_vec();
        if res.len() > hard_max {
            let step = res.len() as f32 / target_max as f32;
            res = (0..target_max)
                .map(|i| res[((i as f32) * step).floor() as usize % res.len()])
                .collect();
        }
        return res;
    }
    best
}

fn split_loop(pts: &[[f32; 2]], a: usize, b: usize) -> (Vec<[f32; 2]>, Vec<[f32; 2]>) {
    let n = pts.len();
    let mut c1 = Vec::new();
    let mut i = a;
    loop {
        c1.push(pts[i]);
        if i == b {
            break;
        }
        i = (i + 1) % n;
    }
    let mut c2 = Vec::new();
    i = b;
    loop {
        c2.push(pts[i]);
        if i == a {
            break;
        }
        i = (i + 1) % n;
    }
    (c1, c2)
}

fn douglas_peucker(pts: &[[f32; 2]], eps: f32) -> Vec<[f32; 2]> {
    if pts.len() <= 2 {
        return pts.to_vec();
    }
    let a = pts[0];
    let b = pts[pts.len() - 1];
    let mut max_dist = -1.0f32;
    let mut max_idx = 0usize;
    for (i, &p) in pts.iter().enumerate().take(pts.len() - 1).skip(1) {
        let d = point_line_dist(p, a, b);
        if d > max_dist {
            max_dist = d;
            max_idx = i;
        }
    }
    if max_dist > eps {
        let mut left = douglas_peucker(&pts[..=max_idx], eps);
        let right = douglas_peucker(&pts[max_idx..], eps);
        left.pop();
        left.extend_from_slice(&right);
        left
    } else {
        vec![a, b]
    }
}

#[inline]
fn point_line_dist(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let len_sq = dx * dx + dy * dy;
    if len_sq <= 1e-12 {
        return (p[0] - a[0]).hypot(p[1] - a[1]);
    }
    let t = (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len_sq).clamp(0.0, 1.0);
    let proj_x = a[0] + t * dx;
    let proj_y = a[1] + t * dy;
    (p[0] - proj_x).hypot(p[1] - proj_y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::detect::{build_suggested_teeth_op, detect_portrait_masks};
    use crate::image::edit::ops::{MaskShapeKind, TypedOp, parse_op};
    use crate::model::{MaskSeedPoint, MaskTarget};

    /// Synthesizes a candlelight portrait mouth (warm skin, red lips, warm-yellow teeth with
    /// vertical dark tooth crevices) to verify Smart-Seed accuracy, gap snap, and calibration.
    fn synthetic_candlelight_portrait(w: u32, h: u32) -> WorkingImage {
        let mut pixels = vec![[195u8, 148, 118]; (w * h) as usize]; // warm skin background
        let cx = w as f32 * 0.50;
        let cy = h as f32 * 0.52;
        let lip_rx = w as f32 * 0.12;
        let lip_ry = h as f32 * 0.055;
        let mouth_rx = w as f32 * 0.085;
        let mouth_ry = h as f32 * 0.028;

        for y in 0..h {
            for x in 0..w {
                let dx = x as f32 - cx;
                let dy = y as f32 - cy;
                let idx = (y * w + x) as usize;
                let lip_e = (dx / lip_rx).powi(2) + (dy / lip_ry).powi(2);
                let mouth_e = (dx / mouth_rx).powi(2) + (dy / mouth_ry).powi(2);
                if mouth_e <= 1.0 {
                    // Warm yellowish teeth with 1-px dark vertical gaps every 10 px
                    let tooth_gap = ((x as i32 - cx as i32).rem_euclid(10)) == 0;
                    pixels[idx] = if tooth_gap {
                        [34, 24, 18] // dark tooth crevice
                    } else {
                        [218, 194, 148] // candlelight-warm teeth
                    };
                } else if lip_e <= 1.0 {
                    pixels[idx] = [175, 76, 70]; // warm red lips
                }
            }
        }
        WorkingImage::from_rgb8(w, h, &pixels)
    }

    #[test]
    fn smart_seed_snaps_off_crevice_produces_valid_polygon_and_calibrates_candlelight() {
        let img = synthetic_candlelight_portrait(400, 300);
        // Click directly on the central vertical dark crevice at (0.50, 0.52)
        let resp = detect_portrait_masks(
            &img,
            MaskTarget::Teeth,
            Some(&[MaskSeedPoint { x: 0.50, y: 0.52 }]),
        )
        .unwrap();

        assert_eq!(resp.regions.len(), 1);
        let region = &resp.regions[0];
        assert!(region.confidence >= 0.6, "confidence={}", region.confidence);
        assert!(
            region.floor_b > 0.01 && region.floor_b <= 0.08,
            "candlelight floorB should stay warm: {}",
            region.floor_b
        );
        // Bounds should closely match the mouth ellipse (width ~0.17, height ~0.056) without leaking onto skin.
        assert!(
            region.bounds.width > 0.10 && region.bounds.width < 0.24,
            "width={}",
            region.bounds.width
        );
        assert!(
            region.bounds.height > 0.03 && region.bounds.height < 0.10,
            "height={}",
            region.bounds.height
        );

        let op = resp.suggested_op.expect("suggestedOp must be present");
        let parsed = parse_op(&op).expect("suggestedOp must pass strict parse_op");
        let TypedOp::Masked { mask, .. } = parsed.kind else {
            panic!("expected masked op");
        };
        assert_eq!(mask.shapes.len(), 1);
        let MaskShapeKind::Polygon { points, feather } = &mask.shapes[0].kind else {
            panic!("expected polygon");
        };
        assert!((3..=64).contains(&points.len()), "pts={}", points.len());
        assert!((0.002..=0.008).contains(feather), "feather={feather}");

        let range = mask.range.expect("range must be calibrated");
        let l_band = range.l.expect("range.l calibrated");
        let a_band = range.a.expect("range.a calibrated");
        assert!(l_band.min.unwrap() >= 0.10 && l_band.min.unwrap() <= 0.88);
        assert!(a_band.max.unwrap() > -0.1 && a_band.max.unwrap() < 0.18);

        // Applying the default suggested op must visibly brighten & neutralize yellow enamel
        // while keeping dark crevices and red lips protected.
        let before = img.clone();
        let typed = parse_op(&op).unwrap().kind;
        let after =
            crate::image::edit::apply_ops(img, &[typed], crate::image::edit::RenderQuality::High);
        let tooth_idx = (156usize * 400) + 195; // lit tooth enamel (x=190 is a dark vertical crevice)
        let crevice_idx = (156usize * 400) + 190;
        let lip_idx = (146usize * 400) + 200;
        let lab_before = crate::image::edit::oklab::linear_rgb_to_oklab(before.data[tooth_idx]);
        let lab_after = crate::image::edit::oklab::linear_rgb_to_oklab(after.data[tooth_idx]);
        assert!(
            lab_after[2] < lab_before[2] - 0.02,
            "expected clear yellow reduction: before={} after={}",
            lab_before[2],
            lab_after[2]
        );
        assert!(
            lab_after[0] > lab_before[0] + 0.035,
            "expected visible brightness lift: before={} after={}",
            lab_before[0],
            lab_after[0]
        );
        let crevice_diff = (after.data[crevice_idx][0] - before.data[crevice_idx][0]).abs();
        assert!(
            crevice_diff < 1e-4,
            "dark crevice should stay protected: diff={crevice_diff}"
        );
        let lip_diff = (after.data[lip_idx][0] - before.data[lip_idx][0]).abs();
        assert!(
            lip_diff < 0.02,
            "red lips should stay protected: diff={lip_diff}"
        );
    }

    #[test]
    fn smart_seed_validates_bounds_and_multi_seed_group_photo() {
        let img = synthetic_candlelight_portrait(320, 240);
        // Out of range seed rejected.
        let err = detect_portrait_masks(
            &img,
            MaskTarget::Teeth,
            Some(&[MaskSeedPoint { x: 1.5, y: 0.5 }]),
        )
        .unwrap_err();
        assert_eq!(err.code, crate::error::FsErrorCode::InvalidSidecar);

        // Auto-face without seeds runs Stage A when `face-detect` is enabled, else returns 501.
        #[cfg(feature = "face-detect")]
        {
            let auto = detect_portrait_masks(&img, MaskTarget::Teeth, None).unwrap();
            assert_eq!(auto.method, crate::model::DetectMasksMethod::AutoFace);
        }
        #[cfg(not(feature = "face-detect"))]
        {
            let err_auto = detect_portrait_masks(&img, MaskTarget::Teeth, None).unwrap_err();
            assert_eq!(
                err_auto.code,
                crate::error::FsErrorCode::DetectionUnavailable
            );
        }

        // Two seeds produce 2 regions and a single multi-shape suggested op.
        let multi = detect_portrait_masks(
            &img,
            MaskTarget::Teeth,
            Some(&[
                MaskSeedPoint { x: 0.48, y: 0.52 },
                MaskSeedPoint { x: 0.52, y: 0.52 },
            ]),
        )
        .unwrap();
        assert_eq!(multi.regions.len(), 2);
        let op = build_suggested_teeth_op(&multi.regions).unwrap();
        parse_op(&op).unwrap();
    }
}
