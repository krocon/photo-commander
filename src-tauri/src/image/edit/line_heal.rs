//! Strip/polyline patch healing and cloning for stray hairs and lint (`op: "lineHeal"`, `A54`,
//! `A80`, Design 011 §3.1 & §4.2).
//!
//! For each enabled stroke in array order, `heal` fits a 2D linear illumination plane `(c0, cx, cy)`
//! per Oklab channel `(L, a, b)` from 16 deterministic parallel flank samples (`1.25 * width` on
//! both sides of the polyline, target vs. source + `offset`). The centroid-shifted normal equations
//! reduce to a block-diagonal constant + 2×2 symmetric system with an ill-conditioning fallback to
//! a constant Oklab offset, guaranteeing `<= 1/255` pixel parity with WebGL2 and Canvas2D.

use super::WorkingImage;
use super::color::smoothstep;
use super::heal::sample_bilinear_uv;
use super::oklab::{linear_rgb_to_oklab, oklab_to_linear_rgb};
use super::ops::{LineHealStroke, SpotHealMode};

pub const LINE_FLANK_PAIRS: usize = 8;
pub const LINE_FLANK_SAMPLES: usize = LINE_FLANK_PAIRS * 2;
pub const LINE_FLANK_DIST_SCALE: f32 = 1.25;
pub const LINE_AUTO_OFFSET_SCALE: f32 = 2.2;

/// Precomputed geometry for fitting the 2D illumination plane along a polyline's flanks.
#[derive(Debug, Clone)]
pub(crate) struct FlankGeometry {
    pub flank_pts: [[f32; 2]; LINE_FLANK_SAMPLES],
    pub ref_center: [f32; 2],
    /// Symmetric inverse of the 2×2 centered covariance matrix `(inv_xx, inv_xy, inv_yy)` or zeros
    /// when degenerate (clean fallback to constant Oklab offset `c0`).
    pub inv_mat: [f32; 3],
}

/// Computes the 16 deterministic flank sample positions in aspect space and the centered 2×2
/// inverse covariance matrix (pure geometry, identical in Rust, WebGL2 and Canvas2D).
pub(crate) fn compute_flank_geometry(points: &[[f32; 2]], width: f32) -> FlankGeometry {
    let n = points.len();
    let mut seg_lens = Vec::with_capacity(n.saturating_sub(1));
    let mut total_len = 0.0f32;
    for i in 0..n.saturating_sub(1) {
        let l = (points[i + 1][0] - points[i][0]).hypot(points[i + 1][1] - points[i][1]);
        seg_lens.push(l);
        total_len += l;
    }

    let flank_dist = LINE_FLANK_DIST_SCALE * width;
    let mut flank_pts = [[0.0f32; 2]; LINE_FLANK_SAMPLES];
    let mut sum_x = 0.0f32;
    let mut sum_y = 0.0f32;

    for j in 0..LINE_FLANK_PAIRS {
        let (cx, cy, tx, ty) = if total_len <= 1e-6 || seg_lens.is_empty() {
            let p0 = points.first().copied().unwrap_or([0.0, 0.0]);
            (p0[0], p0[1], 1.0, 0.0)
        } else {
            let target_s = ((j as f32) + 0.5) / (LINE_FLANK_PAIRS as f32) * total_len;
            let mut acc = 0.0f32;
            let mut seg_idx = seg_lens.len() - 1;
            for (i, &l) in seg_lens.iter().enumerate() {
                if acc + l >= target_s || i == seg_lens.len() - 1 {
                    seg_idx = i;
                    break;
                }
                acc += l;
            }
            let l = seg_lens[seg_idx];
            let a = points[seg_idx];
            let b = points[seg_idx + 1];
            let local_t = if l > 1e-7 {
                ((target_s - acc) / l).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let cx = a[0] + (b[0] - a[0]) * local_t;
            let cy = a[1] + (b[1] - a[1]) * local_t;
            let (tx, ty) = if l > 1e-7 {
                ((b[0] - a[0]) / l, (b[1] - a[1]) / l)
            } else {
                (1.0, 0.0)
            };
            (cx, cy, tx, ty)
        };

        let nx = -ty;
        let ny = tx;
        let p_plus = [cx + nx * flank_dist, cy + ny * flank_dist];
        let p_minus = [cx - nx * flank_dist, cy - ny * flank_dist];
        flank_pts[j * 2] = p_plus;
        flank_pts[j * 2 + 1] = p_minus;
        sum_x += p_plus[0] + p_minus[0];
        sum_y += p_plus[1] + p_minus[1];
    }

    let inv_n = 1.0 / (LINE_FLANK_SAMPLES as f32);
    let ref_x = sum_x * inv_n;
    let ref_y = sum_y * inv_n;

    let mut s_xx = 0.0f32;
    let mut s_xy = 0.0f32;
    let mut s_yy = 0.0f32;
    for &[fx, fy] in &flank_pts {
        let rx = fx - ref_x;
        let ry = fy - ref_y;
        s_xx += rx * rx;
        s_xy += rx * ry;
        s_yy += ry * ry;
    }

    let det = s_xx * s_yy - s_xy * s_xy;
    let trace = s_xx + s_yy;
    let inv_mat = if det > 1e-10 * trace * trace + 1e-12 {
        let inv_det = 1.0 / det;
        [s_yy * inv_det, -s_xy * inv_det, s_xx * inv_det]
    } else {
        [0.0, 0.0, 0.0]
    };

    FlankGeometry {
        flank_pts,
        ref_center: [ref_x, ref_y],
        inv_mat,
    }
}

/// Minimum Euclidean distance from aspect-space point `(px, py)` to polyline `points`.
#[inline]
pub(crate) fn polyline_dist(points: &[[f32; 2]], px: f32, py: f32) -> f32 {
    let mut best_sq = f32::INFINITY;
    for i in 0..points.len().saturating_sub(1) {
        let a = points[i];
        let b = points[i + 1];
        let ex = b[0] - a[0];
        let ey = b[1] - a[1];
        let wx = px - a[0];
        let wy = py - a[1];
        let denom = ex * ex + ey * ey;
        let t = if denom > 1e-12 {
            ((wx * ex + wy * ey) / denom).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let dx = wx - ex * t;
        let dy = wy - ey * t;
        let d_sq = dx * dx + dy * dy;
        if d_sq < best_sq {
            best_sq = d_sq;
        }
    }
    best_sq.sqrt()
}

/// Suggests a clean parallel source `offset` (`[dx, dy]` in normalized image coordinates) by
/// comparing local Oklab variance on both normal sides of the polyline at distance `2.2 * width`.
pub fn suggest_line_heal_offset(img: &WorkingImage, points: &[[f32; 2]], width: f32) -> [f32; 2] {
    let w = img.width as usize;
    let h = img.height as usize;
    if w == 0 || h == 0 || img.data.is_empty() || points.len() < 2 || width <= 0.0 {
        return [0.0, 0.0];
    }

    let long_side = w.max(h) as f32;
    let sx = w as f32 / long_side;
    let sy = h as f32 / long_side;

    // Average tangent along the polyline in aspect space.
    let mut tx = 0.0f32;
    let mut ty = 0.0f32;
    for i in 0..points.len() - 1 {
        tx += (points[i + 1][0] - points[i][0]) * sx;
        ty += (points[i + 1][1] - points[i][1]) * sy;
    }
    let t_len = tx.hypot(ty);
    let (nx, ny) = if t_len > 1e-6 {
        (-ty / t_len, tx / t_len)
    } else {
        (0.0, 1.0)
    };

    let dist = LINE_AUTO_OFFSET_SCALE * width;
    let cand_pos = [
        (nx * dist / sx).clamp(-0.5, 0.5),
        (ny * dist / sy).clamp(-0.5, 0.5),
    ];
    let cand_neg = [-cand_pos[0], -cand_pos[1]];

    let score = |off: [f32; 2]| -> f32 {
        let mut labs: Vec<[f32; 3]> = Vec::with_capacity(LINE_FLANK_PAIRS);
        let mut oob_penalty = 0.0f32;
        let last = points.len() - 1;
        for j in 0..LINE_FLANK_PAIRS {
            let idx = (j * last) / (LINE_FLANK_PAIRS - 1).max(1);
            let u = points[idx][0] + off[0];
            let v = points[idx][1] + off[1];
            if !(0.02..=0.98).contains(&u) || !(0.02..=0.98).contains(&v) {
                oob_penalty += 1.0;
            }
            let rgb = sample_bilinear_uv(&img.data, w, h, u, v);
            labs.push(linear_rgb_to_oklab(rgb));
        }
        let inv = 1.0 / labs.len().max(1) as f32;
        let mut mean = [0.0f32; 3];
        for l in &labs {
            mean[0] += l[0] * inv;
            mean[1] += l[1] * inv;
            mean[2] += l[2] * inv;
        }
        let mut var = 0.0f32;
        for l in &labs {
            let dl = l[0] - mean[0];
            let da = l[1] - mean[1];
            let db = l[2] - mean[2];
            var += dl * dl + da * da + db * db;
        }
        var * inv + oob_penalty
    };

    if score(cand_pos) <= score(cand_neg) {
        cand_pos
    } else {
        cand_neg
    }
}

/// Applies all active [`LineHealStroke`] entries sequentially on `img`, touching only each
/// stroke's padded bounding box (`A80`, Design 011 §4.2).
pub fn apply_line_heal(mut img: WorkingImage, strokes: &[LineHealStroke]) -> WorkingImage {
    let w = img.width as usize;
    let h = img.height as usize;
    if w == 0 || h == 0 || img.data.is_empty() || strokes.is_empty() {
        return img;
    }

    let long_side = w.max(h) as f32;
    let inv_long = 1.0 / long_side;
    let sx = w as f32 * inv_long;
    let sy = h as f32 * inv_long;
    let inv_sx = 1.0 / sx;
    let inv_sy = 1.0 / sy;

    for stroke in strokes {
        if !stroke.enabled
            || stroke.opacity <= 0.0
            || stroke.width <= 0.0
            || stroke.points.len() < 2
        {
            continue;
        }

        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let q: Vec<[f32; 2]> = stroke
            .points
            .iter()
            .map(|&[x, y]| {
                let ax = x * sx;
                let ay = y * sy;
                min_x = min_x.min(ax);
                max_x = max_x.max(ax);
                min_y = min_y.min(ay);
                max_y = max_y.max(ay);
                [ax, ay]
            })
            .collect();

        let width = stroke.width;
        let x0 = ((min_x - width) * long_side).floor().max(0.0) as usize;
        let y0 = ((min_y - width) * long_side).floor().max(0.0) as usize;
        let x1 = (((max_x + width) * long_side).ceil() as isize + 1).clamp(0, w as isize) as usize;
        let y1 = (((max_y + width) * long_side).ceil() as isize + 1).clamp(0, h as isize) as usize;
        if x0 >= x1 || y0 >= y1 {
            continue;
        }

        let off_ax = stroke.offset[0] * sx;
        let off_ay = stroke.offset[1] * sy;

        // Fit 2D Oklab linear illumination plane along both flanks for `heal` mode.
        let mut c0 = [0.0f32; 3];
        let mut cx = [0.0f32; 3];
        let mut cy = [0.0f32; 3];
        let mut ref_center = [0.0f32; 2];

        if stroke.mode == SpotHealMode::Heal {
            let geom = compute_flank_geometry(&q, width);
            ref_center = geom.ref_center;
            let mut sum_d = [0.0f32; 3];
            let mut rhs_x = [0.0f32; 3];
            let mut rhs_y = [0.0f32; 3];
            for &[fx, fy] in &geom.flank_pts {
                let t_rgb = sample_bilinear_uv(&img.data, w, h, fx * inv_sx, fy * inv_sy);
                let s_rgb = sample_bilinear_uv(
                    &img.data,
                    w,
                    h,
                    (fx + off_ax) * inv_sx,
                    (fy + off_ay) * inv_sy,
                );
                let t_lab = linear_rgb_to_oklab(t_rgb);
                let s_lab = linear_rgb_to_oklab(s_rgb);
                let rx = fx - ref_center[0];
                let ry = fy - ref_center[1];
                for ch in 0..3 {
                    let d = t_lab[ch] - s_lab[ch];
                    sum_d[ch] += d;
                    rhs_x[ch] += d * rx;
                    rhs_y[ch] += d * ry;
                }
            }
            let inv_n = 1.0 / (LINE_FLANK_SAMPLES as f32);
            let [inv_xx, inv_xy, inv_yy] = geom.inv_mat;
            for ch in 0..3 {
                c0[ch] = sum_d[ch] * inv_n;
                cx[ch] = inv_xx * rhs_x[ch] + inv_xy * rhs_y[ch];
                cy[ch] = inv_xy * rhs_x[ch] + inv_yy * rhs_y[ch];
            }
        }

        // Write into a compact ROI buffer so overlapping source/target strips read unmodified
        // pixels for the current stroke (exact parity with WebGL2 fragment shader).
        let bw = x1 - x0;
        let bh = y1 - y0;
        let mut roi = vec![[0.0f32; 3]; bw * bh];
        let op_scale = (stroke.opacity / 100.0).clamp(0.0, 1.0);
        let f = stroke.feather.clamp(0.0, 1.0);
        let w_inner = width * (1.0 - f);

        for dy in 0..bh {
            let y = y0 + dy;
            let py = (y as f32 + 0.5) * inv_long;
            let src_row = y * w;
            let roi_row = dy * bw;
            for dx in 0..bw {
                let x = x0 + dx;
                let orig = img.data[src_row + x];
                let px = (x as f32 + 0.5) * inv_long;
                let dist = polyline_dist(&q, px, py);
                if dist >= width {
                    roi[roi_row + dx] = orig;
                    continue;
                }

                let src_rgb = sample_bilinear_uv(
                    &img.data,
                    w,
                    h,
                    (px + off_ax) * inv_sx,
                    (py + off_ay) * inv_sy,
                );
                let patch_rgb = match stroke.mode {
                    SpotHealMode::Clone => src_rgb,
                    SpotHealMode::Heal => {
                        let slab = linear_rgb_to_oklab(src_rgb);
                        let rx = px - ref_center[0];
                        let ry = py - ref_center[1];
                        let l_out = (slab[0] + c0[0] + cx[0] * rx + cy[0] * ry).max(0.0);
                        let a_out = slab[1] + c0[1] + cx[1] * rx + cy[1] * ry;
                        let b_out = slab[2] + c0[2] + cx[2] * rx + cy[2] * ry;
                        oklab_to_linear_rgb([l_out, a_out, b_out])
                    }
                };

                let falloff = if f <= 1e-6 {
                    1.0
                } else {
                    1.0 - smoothstep(w_inner, width, dist)
                };
                let w_eff = (falloff * op_scale).clamp(0.0, 1.0);
                let inv_w = 1.0 - w_eff;
                roi[roi_row + dx] = [
                    (orig[0] * inv_w + patch_rgb[0] * w_eff).max(0.0),
                    (orig[1] * inv_w + patch_rgb[1] * w_eff).max(0.0),
                    (orig[2] * inv_w + patch_rgb[2] * w_eff).max(0.0),
                ];
            }
        }

        for dy in 0..bh {
            let dst_start = (y0 + dy) * w + x0;
            let roi_start = dy * bw;
            img.data[dst_start..dst_start + bw].copy_from_slice(&roi[roi_start..roi_start + bw]);
        }
    }

    img
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_heal_removes_dark_hair_across_illumination_gradient() {
        let (w, h) = (64u32, 64u32);
        let mut data = vec![[0.0f32; 3]; (w * h) as usize];
        // Smooth illumination gradient across skin tone.
        for y in 0..h as usize {
            for x in 0..w as usize {
                let g = 0.25 + 0.35 * (x as f32 / w as f32) + 0.20 * (y as f32 / h as f32);
                data[y * w as usize + x] = [g, g * 0.72, g * 0.54];
            }
        }
        // Paint a dark stray hair diagonally from (12, 20) to (52, 44).
        for i in 0..=40 {
            let t = i as f32 / 40.0;
            let x = (12.0 + 40.0 * t).round() as usize;
            let y = (20.0 + 24.0 * t).round() as usize;
            data[y * w as usize + x] = [0.02, 0.015, 0.01];
        }
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let stroke = LineHealStroke {
            id: "lh_1".into(),
            enabled: true,
            mode: SpotHealMode::Heal,
            points: vec![[12.0 / 64.0, 20.0 / 64.0], [52.0 / 64.0, 44.0 / 64.0]],
            offset: [0.0, -0.15], // Shift upward onto darker part of gradient -> plane fit matches!
            width: 0.04,
            feather: 0.4,
            opacity: 100.0,
        };
        let healed = apply_line_heal(img, &[stroke]);
        let mid = healed.data[32 * 64 + 32];
        // Expected clean skin at (32, 32): g ≈ 0.25 + 0.175 + 0.10 = 0.525 -> [0.525, 0.378, 0.2835]
        assert!((mid[0] - 0.525).abs() < 0.05, "got {mid:?}");
        assert!((mid[1] - 0.378).abs() < 0.05, "got {mid:?}");
        assert!((mid[2] - 0.2835).abs() < 0.05, "got {mid:?}");
    }

    #[test]
    fn line_heal_clone_mode_and_auto_offset_choose_smooth_side() {
        let (w, h) = (64u32, 64u32);
        let mut data = vec![[0.50f32, 0.36, 0.26]; (w * h) as usize];
        // Bottom half noisy checkerboard -> auto offset for horizontal line at y=0.5 must pick top (dy < 0).
        for y in 34..h as usize {
            for x in 0..w as usize {
                data[y * w as usize + x] = if (x + y).is_multiple_of(2) {
                    [0.05, 0.05, 0.05]
                } else {
                    [0.9, 0.2, 0.1]
                };
            }
        }
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let off = suggest_line_heal_offset(&img, &[[0.2, 0.5], [0.8, 0.5]], 0.03);
        assert!(off[1] < 0.0, "expected smoother upper side, got {off:?}");

        // Clone mode copies exact pixels from upper smooth region into noisy row.
        let stroke = LineHealStroke {
            id: "lh_clone".into(),
            enabled: true,
            mode: SpotHealMode::Clone,
            points: vec![[0.2, 0.75], [0.8, 0.75]],
            offset: [0.0, -0.5],
            width: 0.05,
            feather: 0.0,
            opacity: 100.0,
        };
        let cloned = apply_line_heal(img, &[stroke]);
        let px = cloned.data[48 * 64 + 32];
        assert!((px[0] - 0.50).abs() < 1e-4);
        assert!((px[1] - 0.36).abs() < 1e-4);
    }
}
