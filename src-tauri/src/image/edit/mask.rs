//! Analytical resolution-independent SDF masks, Oklab range gating, bounding-box clipping and
//! masked sub-op blending (`A54`, `A63`, `A64`, `A67`, `A70`, Design 009 §4.2–§4.3).
//!
//! Every SDF and gating formula is closed-form and mirrored verbatim in
//! `src/app/features/editor/edit-math.ts` and `src/app/features/editor/gl-pipeline.ts`.

use super::color::{PreparedPointOp, smoothstep};
use super::oklab::linear_rgb_to_oklab;
use super::ops::{
    MaskCombineMode, MaskDefinition, MaskShape, MaskShapeKind, OklabRange, OklabRangeBand,
    ParsedOp, TypedOp, active_known_ops,
};
use super::sharpen;
use super::smooth::{self, SkinSmoothParams};
use super::wrinkle::{self, WrinkleReduceParams};
use super::{MAX_THREADS, PARALLEL_THRESHOLD, WorkingImage};
use std::sync::Mutex;

const MASK_STRIP_ROWS: usize = 64;

/// Aspect-space axis-aligned bounding box `[min_x, max_x] × [min_y, max_y]`.
#[derive(Debug, Clone, Copy)]
struct AspectBox {
    min_x: f32,
    max_x: f32,
    min_y: f32,
    max_y: f32,
}

impl AspectBox {
    #[inline]
    fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.min_x && px <= self.max_x && py >= self.min_y && py <= self.max_y
    }

    fn union(self, other: Self) -> Self {
        Self {
            min_x: self.min_x.min(other.min_x),
            max_x: self.max_x.max(other.max_x),
            min_y: self.min_y.min(other.min_y),
            max_y: self.max_y.max(other.max_y),
        }
    }
}

/// Inclusive-exclusive pixel bounding box `[x0..x1) × [y0..y1)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelBounds {
    pub x0: usize,
    pub y0: usize,
    pub x1: usize,
    pub y1: usize,
}

impl PixelBounds {
    pub fn is_empty(&self) -> bool {
        self.x0 >= self.x1 || self.y0 >= self.y1
    }

    pub fn pixel_count(&self) -> usize {
        if self.is_empty() {
            0
        } else {
            (self.x1 - self.x0) * (self.y1 - self.y0)
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PreparedAutoMask {
    strength_t: f32,
    ref_lab: [f32; 3],
    inv_2_tol_sq: f32,
}

enum PreparedShapeKind {
    Polygon {
        points: Vec<[f32; 2]>,
        feather: f32,
    },
    Brush {
        points: Vec<[f32; 2]>,
        radius: f32,
        r_in: f32,
        auto_mask: Option<PreparedAutoMask>,
    },
    Radial {
        center: [f32; 2],
        inv_ax: f32,
        inv_ay: f32,
        cos_t: f32,
        sin_t: f32,
        feather: f32,
    },
    Linear {
        a: [f32; 2],
        ab: [f32; 2],
        inv_ab_len_sq: f32,
    },
}

struct PreparedShape {
    mode: MaskCombineMode,
    strength: f32,
    bounds: Option<AspectBox>,
    kind: PreparedShapeKind,
}

impl PreparedShape {
    fn prepare(shape: &MaskShape, sx: f32, sy: f32) -> Self {
        let (kind, bounds) = match &shape.kind {
            MaskShapeKind::Polygon { points, feather } => {
                let mut min_x = f32::INFINITY;
                let mut max_x = f32::NEG_INFINITY;
                let mut min_y = f32::INFINITY;
                let mut max_y = f32::NEG_INFINITY;
                let scaled: Vec<[f32; 2]> = points
                    .iter()
                    .map(|&[x, y]| {
                        let qx = x * sx;
                        let qy = y * sy;
                        min_x = min_x.min(qx);
                        max_x = max_x.max(qx);
                        min_y = min_y.min(qy);
                        max_y = max_y.max(qy);
                        [qx, qy]
                    })
                    .collect();
                let pad = *feather + 1e-5;
                (
                    PreparedShapeKind::Polygon {
                        points: scaled,
                        feather: *feather,
                    },
                    Some(AspectBox {
                        min_x: min_x - pad,
                        max_x: max_x + pad,
                        min_y: min_y - pad,
                        max_y: max_y + pad,
                    }),
                )
            }
            MaskShapeKind::Brush {
                points,
                radius,
                softness,
                auto_mask,
            } => {
                let mut min_x = f32::INFINITY;
                let mut max_x = f32::NEG_INFINITY;
                let mut min_y = f32::INFINITY;
                let mut max_y = f32::NEG_INFINITY;
                let scaled: Vec<[f32; 2]> = points
                    .iter()
                    .map(|&[x, y]| {
                        let qx = x * sx;
                        let qy = y * sy;
                        min_x = min_x.min(qx);
                        max_x = max_x.max(qx);
                        min_y = min_y.min(qy);
                        max_y = max_y.max(qy);
                        [qx, qy]
                    })
                    .collect();
                let pad = *radius + 1e-5;
                let prepared_am = auto_mask.and_then(|am| {
                    if am.strength > 0.0 {
                        Some(PreparedAutoMask {
                            strength_t: (am.strength / 100.0).clamp(0.0, 1.0),
                            ref_lab: am.ref_lab,
                            inv_2_tol_sq: 1.0 / (2.0 * am.tolerance * am.tolerance),
                        })
                    } else {
                        None
                    }
                });
                (
                    PreparedShapeKind::Brush {
                        points: scaled,
                        radius: *radius,
                        r_in: *radius * (1.0 - *softness),
                        auto_mask: prepared_am,
                    },
                    Some(AspectBox {
                        min_x: min_x - pad,
                        max_x: max_x + pad,
                        min_y: min_y - pad,
                        max_y: max_y + pad,
                    }),
                )
            }
            MaskShapeKind::Radial {
                cx,
                cy,
                rx,
                ry,
                angle,
                feather,
            } => {
                let center = [*cx * sx, *cy * sy];
                let ax = (*rx * sx).max(1e-6);
                let ay = (*ry * sy).max(1e-6);
                let theta = angle.to_radians();
                let (sin_t, cos_t) = theta.sin_cos();
                let half_x = (ax * cos_t).hypot(ay * sin_t) + 1e-5;
                let half_y = (ax * sin_t).hypot(ay * cos_t) + 1e-5;
                (
                    PreparedShapeKind::Radial {
                        center,
                        inv_ax: 1.0 / ax,
                        inv_ay: 1.0 / ay,
                        cos_t,
                        sin_t,
                        feather: *feather,
                    },
                    Some(AspectBox {
                        min_x: center[0] - half_x,
                        max_x: center[0] + half_x,
                        min_y: center[1] - half_y,
                        max_y: center[1] + half_y,
                    }),
                )
            }
            MaskShapeKind::Linear { x0, y0, x1, y1 } => {
                let a = [*x0 * sx, *y0 * sy];
                let ab = [(*x1 - *x0) * sx, (*y1 - *y0) * sy];
                let len_sq = (ab[0] * ab[0] + ab[1] * ab[1]).max(1e-12);
                (
                    PreparedShapeKind::Linear {
                        a,
                        ab,
                        inv_ab_len_sq: 1.0 / len_sq,
                    },
                    None,
                )
            }
        };
        Self {
            mode: shape.mode,
            strength: shape.strength,
            bounds,
            kind,
        }
    }

    #[inline]
    fn eval(&self, px: f32, py: f32, pixel_lab: Option<[f32; 3]>) -> f32 {
        if let Some(b) = self.bounds
            && !b.contains(px, py)
        {
            return 0.0;
        }
        match &self.kind {
            PreparedShapeKind::Polygon { points, feather } => {
                eval_polygon_sdf(points, *feather, px, py)
            }
            PreparedShapeKind::Brush {
                points,
                radius,
                r_in,
                auto_mask,
            } => {
                let mut s = eval_brush_sdf(points, *radius, *r_in, px, py);
                if s > 0.0
                    && let (Some(am), Some(lab)) = (auto_mask, pixel_lab)
                {
                    let dl = lab[0] - am.ref_lab[0];
                    let da = lab[1] - am.ref_lab[1];
                    let db = lab[2] - am.ref_lab[2];
                    let dist_sq = dl * dl + da * da + db * db;
                    let edge_w = (-dist_sq * am.inv_2_tol_sq).exp();
                    s *= 1.0 + (edge_w - 1.0) * am.strength_t;
                }
                s
            }
            PreparedShapeKind::Radial {
                center,
                inv_ax,
                inv_ay,
                cos_t,
                sin_t,
                feather,
            } => {
                let dx = px - center[0];
                let dy = py - center[1];
                let vx = cos_t * dx + sin_t * dy;
                let vy = -sin_t * dx + cos_t * dy;
                let ex = vx * inv_ax;
                let ey = vy * inv_ay;
                let e = (ex * ex + ey * ey).sqrt();
                if *feather <= 1e-6 {
                    if e <= 1.0 { 1.0 } else { 0.0 }
                } else {
                    1.0 - smoothstep(1.0 - *feather, 1.0, e)
                }
            }
            PreparedShapeKind::Linear {
                a,
                ab,
                inv_ab_len_sq,
            } => {
                let t = ((px - a[0]) * ab[0] + (py - a[1]) * ab[1]) * inv_ab_len_sq;
                1.0 - smoothstep(0.0, 1.0, t)
            }
        }
    }
}

/// Precomputed mask geometry + Oklab range ready for per-pixel evaluation.
pub struct PreparedMask {
    width: usize,
    height: usize,
    inv_long_side: f32,
    shapes: Vec<PreparedShape>,
    has_auto_mask: bool,
    invert: bool,
    opacity_scale: f32,
    range: Option<OklabRange>,
    bounds: PixelBounds,
}

impl PreparedMask {
    /// Prepares a mask for an image of `width × height`. Returns `None` if the mask has zero
    /// possible effect (`opacity <= 0`, or neither active shapes nor active range, or empty BBox).
    pub fn prepare(
        mask: &MaskDefinition,
        opacity: f32,
        invert: bool,
        width: u32,
        height: u32,
    ) -> Option<Self> {
        if width == 0 || height == 0 || opacity <= 0.0 {
            return None;
        }
        let w = width as usize;
        let h = height as usize;
        let long_side = width.max(height) as f32;
        let sx = width as f32 / long_side;
        let sy = height as f32 / long_side;

        let shapes: Vec<PreparedShape> = mask
            .shapes
            .iter()
            .filter(|s| s.enabled)
            .map(|s| PreparedShape::prepare(s, sx, sy))
            .collect();
        let active_range = mask.range.clone().filter(OklabRange::is_active);

        if shapes.is_empty() && active_range.is_none() {
            return None;
        }

        let bounds = compute_pixel_bounds(&shapes, invert, w, h, long_side);
        if bounds.is_empty() {
            return None;
        }

        let has_auto_mask = shapes.iter().any(|s| {
            matches!(
                s.kind,
                PreparedShapeKind::Brush {
                    auto_mask: Some(_),
                    ..
                }
            )
        });

        Some(Self {
            width: w,
            height: h,
            inv_long_side: 1.0 / long_side,
            shapes,
            has_auto_mask,
            invert,
            opacity_scale: (opacity / 100.0).clamp(0.0, 1.0),
            range: active_range,
            bounds,
        })
    }

    pub fn bounds(&self) -> PixelBounds {
        self.bounds
    }

    /// Evaluates the geometric mask `m` at pixel `(x, y)` in `[0.0, 1.0]`.
    #[inline]
    pub fn eval_geo(&self, x: usize, y: usize) -> f32 {
        self.eval_geo_with_lab(x, y, None)
    }

    #[inline]
    fn eval_geo_with_lab(&self, x: usize, y: usize, pixel_lab: Option<[f32; 3]>) -> f32 {
        let px = (x as f32 + 0.5) * self.inv_long_side;
        let py = (y as f32 + 0.5) * self.inv_long_side;
        let mut m: f32 = if self.shapes.is_empty() { 1.0 } else { 0.0 };
        for shape in &self.shapes {
            let s = shape.eval(px, py, pixel_lab);
            let v = (s * shape.strength).clamp(0.0, 1.0);
            match shape.mode {
                MaskCombineMode::Add => m = m.max(v),
                MaskCombineMode::Subtract => m *= 1.0 - v,
                MaskCombineMode::Intersect => m *= v,
            }
        }
        if self.invert { 1.0 - m } else { m }
    }

    /// Evaluates the effective mask weight `w_eff = m * w_range * (opacity / 100)` at pixel
    /// `(x, y)` with input linear RGB pixel `c_in` (Design 009 §4.3, Design 011 §3.3).
    #[inline]
    pub fn eval_weight(&self, x: usize, y: usize, c_in: [f32; 3]) -> f32 {
        let lab = if self.has_auto_mask {
            Some(linear_rgb_to_oklab(c_in))
        } else {
            None
        };
        let m = self.eval_geo_with_lab(x, y, lab);
        if m <= 0.0 {
            return 0.0;
        }
        let w_range = match &self.range {
            Some(r) => eval_oklab_range_lab(lab.unwrap_or_else(|| linear_rgb_to_oklab(c_in)), r),
            None => 1.0,
        };
        m * w_range * self.opacity_scale
    }
}

/// Evaluates `OklabRange` gating weight `w_range` in `[0.0, 1.0]` for input linear RGB `c_in`.
#[inline]
pub fn eval_oklab_range(c_in: [f32; 3], range: &OklabRange) -> f32 {
    eval_oklab_range_lab(linear_rgb_to_oklab(c_in), range)
}

#[inline]
fn eval_oklab_range_lab(lab: [f32; 3], range: &OklabRange) -> f32 {
    let [ok_l, ok_a, ok_b] = lab;
    let mut w = 1.0f32;
    if let Some(band) = &range.l {
        w *= eval_range_band(ok_l, band);
    }
    if let Some(band) = &range.a {
        w *= eval_range_band(ok_a, band);
    }
    if let Some(band) = &range.b {
        w *= eval_range_band(ok_b, band);
    }
    w
}

#[inline]
fn eval_range_band(x: f32, band: &OklabRangeBand) -> f32 {
    let f = band.feather.max(1e-5);
    let mut w = 1.0f32;
    if let Some(lo) = band.min {
        w *= smoothstep(lo - f, lo + f, x);
    }
    if let Some(hi) = band.max {
        w *= 1.0 - smoothstep(hi - f, hi + f, x);
    }
    w
}

#[inline]
fn eval_polygon_sdf(points: &[[f32; 2]], feather: f32, px: f32, py: f32) -> f32 {
    let n = points.len();
    if n < 3 {
        return 0.0;
    }
    let mut d_sq = f32::INFINITY;
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let qi = points[i];
        let qj = points[j];
        let ex = qi[0] - qj[0];
        let ey = qi[1] - qj[1];
        let wx = px - qj[0];
        let wy = py - qj[1];
        let denom = ex * ex + ey * ey;
        let t = if denom > 1e-12 {
            ((wx * ex + wy * ey) / denom).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let bx = wx - ex * t;
        let by = wy - ey * t;
        let seg_sq = bx * bx + by * by;
        if seg_sq < d_sq {
            d_sq = seg_sq;
        }
        let cond_a = py >= qj[1];
        let cond_b = py < qi[1];
        let cond_c = ex * wy > ey * wx;
        if (cond_a && cond_b && cond_c) || (!cond_a && !cond_b && !cond_c) {
            inside = !inside;
        }
        j = i;
    }
    let d = if inside { -d_sq.sqrt() } else { d_sq.sqrt() };
    if feather <= 1e-6 {
        if d <= 0.0 { 1.0 } else { 0.0 }
    } else {
        1.0 - smoothstep(-feather, feather, d)
    }
}

#[inline]
fn eval_brush_sdf(points: &[[f32; 2]], radius: f32, r_in: f32, px: f32, py: f32) -> f32 {
    let n = points.len();
    if n == 0 {
        return 0.0;
    }
    let d_sq = if n == 1 {
        let dx = px - points[0][0];
        let dy = py - points[0][1];
        dx * dx + dy * dy
    } else {
        let mut best = f32::INFINITY;
        for i in 0..(n - 1) {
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
            let bx = wx - ex * t;
            let by = wy - ey * t;
            let seg_sq = bx * bx + by * by;
            if seg_sq < best {
                best = seg_sq;
            }
        }
        best
    };
    let d = d_sq.sqrt();
    if radius - r_in <= 1e-6 {
        if d <= radius { 1.0 } else { 0.0 }
    } else {
        1.0 - smoothstep(r_in, radius, d)
    }
}

fn compute_pixel_bounds(
    shapes: &[PreparedShape],
    invert: bool,
    w: usize,
    h: usize,
    long_side: f32,
) -> PixelBounds {
    let full = PixelBounds {
        x0: 0,
        y0: 0,
        x1: w,
        y1: h,
    };
    if invert || shapes.is_empty() {
        return full;
    }

    // With invert == false and m starting at 0, only `Add` shapes can lift m above 0.
    // The union of all `Add` shapes' bounding boxes is a conservative superset of support(m).
    let mut acc: Option<AspectBox> = None;
    for shape in shapes {
        if shape.mode != MaskCombineMode::Add {
            continue;
        }
        let Some(b) = shape.bounds else {
            // Unbounded `Add` shape (e.g. `Linear`): full image required.
            return full;
        };
        acc = Some(match acc {
            None => b,
            Some(prev) => prev.union(b),
        });
    }

    let Some(b) = acc else {
        // No `Add` shape exists and invert == false -> mask is identically 0 everywhere.
        return PixelBounds {
            x0: 0,
            y0: 0,
            x1: 0,
            y1: 0,
        };
    };

    let x0 = ((b.min_x * long_side).floor() as isize - 1).clamp(0, w as isize) as usize;
    let y0 = ((b.min_y * long_side).floor() as isize - 1).clamp(0, h as isize) as usize;
    let x1 = ((b.max_x * long_side).ceil() as isize + 1).clamp(0, w as isize) as usize;
    let y1 = ((b.max_y * long_side).ceil() as isize + 1).clamp(0, h as isize) as usize;

    PixelBounds { x0, y0, x1, y1 }
}

/// Applies a validated [`TypedOp::Masked`] operation in-place with bounding-box clipping (`A67`).
///
/// - When all active sub-ops are point-wise, processes pixels strictly within `bounds` with zero
///   full-image allocation.
/// - When an active `Sharpen` sub-op is present, copies only a padded ROI around `bounds`, runs
///   the inner sub-ops using the full image's reference dimensions for `sharpen`'s sigma, and
///   blends back using `w_eff` evaluated on the original input pixels.
pub fn apply_masked(
    mut img: WorkingImage,
    opacity: f32,
    invert: bool,
    mask_def: &MaskDefinition,
    sub_ops: &[ParsedOp],
) -> WorkingImage {
    let active_subs = active_known_ops(sub_ops);
    if active_subs.is_empty() {
        return img;
    }

    let Some(mask) = PreparedMask::prepare(mask_def, opacity, invert, img.width, img.height) else {
        return img;
    };

    let has_active_spatial = active_subs.iter().any(|op| match op {
        TypedOp::Sharpen { amount, .. } => *amount > 0.0,
        TypedOp::SkinSmooth {
            smoothness,
            color_evenness,
            shine_reduce,
            ..
        } => *smoothness > 0.0 || *color_evenness > 0.0 || *shine_reduce > 0.0,
        TypedOp::WrinkleReduce { strength, .. } => *strength > 0.0,
        _ => false,
    });

    if !has_active_spatial {
        let mut prepared_points: Vec<PreparedPointOp> = Vec::with_capacity(active_subs.len());
        for op in &active_subs {
            if let Some(Some(prep)) = PreparedPointOp::from_typed(op) {
                prepared_points.push(prep);
            }
        }
        if prepared_points.is_empty() {
            return img;
        }
        apply_masked_points(&mut img, &mask, &prepared_points);
        return img;
    }

    apply_masked_with_spatial(&mut img, &mask, &active_subs);
    img
}

fn apply_masked_points(img: &mut WorkingImage, mask: &PreparedMask, ops: &[PreparedPointOp]) {
    let bounds = mask.bounds;
    let w = mask.width;
    let row_slice_start = bounds.y0 * w;
    let row_slice_end = bounds.y1 * w;
    let active_rows = &mut img.data[row_slice_start..row_slice_end];

    let process_row = |y: usize, row: &mut [[f32; 3]]| {
        for (x, px) in row.iter_mut().enumerate().take(bounds.x1).skip(bounds.x0) {
            let c_in = *px;
            let w_eff = mask.eval_weight(x, y, c_in);
            if w_eff <= 0.0 {
                continue;
            }
            let mut c_inner = c_in;
            for op in ops {
                c_inner = op.apply_pixel(c_inner);
            }
            let inv = 1.0 - w_eff;
            *px = [
                c_in[0] * inv + c_inner[0] * w_eff,
                c_in[1] * inv + c_inner[1] * w_eff,
                c_in[2] * inv + c_inner[2] * w_eff,
            ];
        }
    };

    if bounds.pixel_count() >= PARALLEL_THRESHOLD {
        let strips = Mutex::new(active_rows.chunks_mut(MASK_STRIP_ROWS * w).enumerate());
        let threads = std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(MAX_THREADS);
        let work = || loop {
            let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
            let Some((strip_idx, buf)) = next else {
                return;
            };
            let base_y = bounds.y0 + strip_idx * MASK_STRIP_ROWS;
            for (dy, row) in buf.chunks_exact_mut(w).enumerate() {
                process_row(base_y + dy, row);
            }
        };
        std::thread::scope(|s| {
            for _ in 1..threads {
                s.spawn(work);
            }
            work();
        });
    } else {
        for (dy, row) in active_rows.chunks_exact_mut(w).enumerate() {
            process_row(bounds.y0 + dy, row);
        }
    }
}

fn apply_masked_with_spatial(img: &mut WorkingImage, mask: &PreparedMask, active_subs: &[TypedOp]) {
    let bounds = mask.bounds;
    let full_w = img.width;
    let full_h = img.height;
    let w = mask.width;
    let h = mask.height;

    // Sum spatial filter half-widths across all spatial sub-ops so ROI border taps match full-image.
    let mut pad: usize = 0;
    for op in active_subs {
        match op {
            TypedOp::Sharpen { amount, radius } if *amount > 0.0 => {
                let sigma = sharpen::effective_sigma(*radius, full_w, full_h);
                pad = pad.saturating_add((sigma * 3.0).ceil() as usize);
            }
            TypedOp::SkinSmooth {
                smoothness,
                color_evenness,
                shine_reduce,
                radius,
                ..
            } if *smoothness > 0.0 || *color_evenness > 0.0 || *shine_reduce > 0.0 => {
                pad = pad.saturating_add(smooth::bilateral_padding(*radius, full_w, full_h));
            }
            TypedOp::WrinkleReduce {
                strength, radius, ..
            } if *strength > 0.0 => {
                pad = pad.saturating_add(smooth::bilateral_padding(*radius, full_w, full_h));
            }
            _ => {}
        }
    }

    let rx0 = bounds.x0.saturating_sub(pad);
    let ry0 = bounds.y0.saturating_sub(pad);
    let rx1 = (bounds.x1 + pad).min(w);
    let ry1 = (bounds.y1 + pad).min(h);
    let rw = rx1 - rx0;
    let rh = ry1 - ry0;

    let mut roi_data = Vec::with_capacity(rw * rh);
    for y in ry0..ry1 {
        let src_start = y * w + rx0;
        roi_data.extend_from_slice(&img.data[src_start..src_start + rw]);
    }
    let mut roi = WorkingImage {
        width: rw as u32,
        height: rh as u32,
        data: roi_data,
        icc: None,
        was_gray: false,
    };

    // Run inner sub-ops on the padded ROI in exact array order.
    let mut point_batch: Vec<PreparedPointOp> = Vec::new();
    for op in active_subs {
        if let Some(maybe_prep) = PreparedPointOp::from_typed(op) {
            if let Some(prep) = maybe_prep {
                point_batch.push(prep);
            }
            continue;
        }
        if !point_batch.is_empty() {
            super::run_point_batch(&mut roi.data, &point_batch);
            point_batch.clear();
        }
        match op {
            TypedOp::Sharpen { amount, radius } => {
                roi = sharpen::sharpen_ref_dims(roi, *amount, *radius, full_w, full_h);
            }
            TypedOp::SkinSmooth {
                smoothness,
                texture_preserve,
                color_evenness,
                shine_reduce,
                radius,
                edge_protect,
            } => {
                roi = smooth::skin_smooth_ref_dims(
                    roi,
                    SkinSmoothParams {
                        smoothness: *smoothness,
                        texture_preserve: *texture_preserve,
                        color_evenness: *color_evenness,
                        shine_reduce: *shine_reduce,
                        radius: *radius,
                        edge_protect: *edge_protect,
                    },
                    full_w,
                    full_h,
                );
            }
            TypedOp::WrinkleReduce {
                strength,
                radius,
                depth_protect,
                texture_preserve,
                color_even,
            } => {
                roi = wrinkle::wrinkle_reduce_ref_dims(
                    roi,
                    WrinkleReduceParams {
                        strength: *strength,
                        radius: *radius,
                        depth_protect: *depth_protect,
                        texture_preserve: *texture_preserve,
                        color_even: *color_even,
                    },
                    full_w,
                    full_h,
                );
            }
            _ => {}
        }
    }
    if !point_batch.is_empty() {
        super::run_point_batch(&mut roi.data, &point_batch);
    }

    // Blend ROI pixels within `bounds` back into `img`, evaluating OklabRange on original pixels.
    for y in bounds.y0..bounds.y1 {
        let img_row = y * w;
        let roi_row = (y - ry0) * rw;
        for x in bounds.x0..bounds.x1 {
            let c_in = img.data[img_row + x];
            let w_eff = mask.eval_weight(x, y, c_in);
            if w_eff <= 0.0 {
                continue;
            }
            let c_inner = roi.data[roi_row + (x - rx0)];
            let inv = 1.0 - w_eff;
            img.data[img_row + x] = [
                c_in[0] * inv + c_inner[0] * w_eff,
                c_in[1] * inv + c_inner[1] * w_eff,
                c_in[2] * inv + c_inner[2] * w_eff,
            ];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::ops::{OklabRange, OklabRangeBand};

    #[test]
    fn small_polygon_bbox_clips_to_under_five_percent_and_matches_full_eval() {
        let (w, h) = (400u32, 300u32);
        let mask_def = MaskDefinition {
            shapes: vec![MaskShape {
                id: "s1".into(),
                enabled: true,
                mode: MaskCombineMode::Add,
                strength: 1.0,
                kind: MaskShapeKind::Polygon {
                    points: vec![[0.45, 0.45], [0.55, 0.45], [0.55, 0.55], [0.45, 0.55]],
                    feather: 0.005,
                },
            }],
            range: None,
        };
        let prepared = PreparedMask::prepare(&mask_def, 100.0, false, w, h).unwrap();
        let ratio = prepared.bounds().pixel_count() as f32 / (w * h) as f32;
        assert!(
            ratio < 0.03,
            "expected < 3% of pixels, got {:.2}%",
            ratio * 100.0
        );

        // Verify every pixel outside bounds evaluates to exactly 0.0.
        let b = prepared.bounds();
        for y in 0..(h as usize) {
            for x in 0..(w as usize) {
                if x < b.x0 || x >= b.x1 || y < b.y0 || y >= b.y1 {
                    assert_eq!(
                        prepared.eval_geo(x, y),
                        0.0,
                        "non-zero mask outside bbox at ({x}, {y})"
                    );
                }
            }
        }
    }

    #[test]
    fn brush_subtract_and_range_protect_dark_crevices_and_red_lips() {
        let range = OklabRange {
            l: Some(OklabRangeBand {
                min: Some(0.24),
                max: Some(0.94),
                feather: 0.08,
            }),
            a: Some(OklabRangeBand {
                min: None,
                max: Some(0.072),
                feather: 0.025,
            }),
            b: None,
        };
        // Warm bright tooth: passes gate strongly.
        let tooth = [0.65, 0.52, 0.30];
        assert!(eval_oklab_range(tooth, &range) > 0.9);
        // Dark crevice (L < 0.12): blocked.
        let dark = [0.003, 0.002, 0.002];
        assert!(eval_oklab_range(dark, &range) < 0.01);
        // Red lip (high +a): blocked.
        let red_lip = [0.55, 0.06, 0.06];
        assert!(eval_oklab_range(red_lip, &range) < 0.01);
    }

    #[test]
    fn padded_roi_sharpen_inside_mask_matches_full_image_sharpen_blend() {
        let (w, h) = (32u32, 24u32);
        let data: Vec<[f32; 3]> = (0..(w * h) as usize)
            .map(|i| {
                let x = i % w as usize;
                let y = i / w as usize;
                if (x + y).is_multiple_of(3) {
                    [0.7, 0.5, 0.3]
                } else {
                    [0.2, 0.25, 0.3]
                }
            })
            .collect();
        let src = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let mask_def = MaskDefinition {
            shapes: vec![MaskShape {
                id: "s1".into(),
                enabled: true,
                mode: MaskCombineMode::Add,
                strength: 1.0,
                kind: MaskShapeKind::Radial {
                    cx: 0.5,
                    cy: 0.5,
                    rx: 0.2,
                    ry: 0.2,
                    angle: 0.0,
                    feather: 0.4,
                },
            }],
            range: None,
        };
        let sub = vec![ParsedOp {
            id: "sub1".into(),
            enabled: true,
            label: None,
            kind: TypedOp::Sharpen {
                amount: 60.0,
                radius: 1.5,
            },
        }];

        let masked = apply_masked(src.clone(), 80.0, false, &mask_def, &sub);

        // Reference: sharpen full image, then blend manually with mask weights.
        let full_sharp = sharpen::sharpen(src.clone(), 60.0, 1.5);
        let prep = PreparedMask::prepare(&mask_def, 80.0, false, w, h).unwrap();
        for y in 0..h as usize {
            for x in 0..w as usize {
                let idx = y * w as usize + x;
                let w_eff = prep.eval_weight(x, y, src.data[idx]);
                for c in 0..3 {
                    let expected =
                        src.data[idx][c] * (1.0 - w_eff) + full_sharp.data[idx][c] * w_eff;
                    assert!(
                        (masked.data[idx][c] - expected).abs() < 1e-6,
                        "mismatch at ({x},{y}) ch {c}: got {} expected {}",
                        masked.data[idx][c],
                        expected
                    );
                }
            }
        }
    }

    #[test]
    fn padded_roi_skin_smooth_inside_mask_matches_full_image_blend() {
        let (w, h) = (32u32, 24u32);
        let data: Vec<[f32; 3]> = (0..(w * h) as usize)
            .map(|i| {
                let x = i % w as usize;
                let y = i / w as usize;
                let v = 0.35 + 0.08 * ((x % 3) as f32) + 0.05 * ((y % 4) as f32);
                [v, v * 0.72, v * 0.55]
            })
            .collect();
        let src = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let mask_def = MaskDefinition {
            shapes: vec![MaskShape {
                id: "s1".into(),
                enabled: true,
                mode: MaskCombineMode::Add,
                strength: 1.0,
                kind: MaskShapeKind::Radial {
                    cx: 0.5,
                    cy: 0.5,
                    rx: 0.22,
                    ry: 0.22,
                    angle: 0.0,
                    feather: 0.4,
                },
            }],
            range: None,
        };
        let sub = vec![ParsedOp {
            id: "sub1".into(),
            enabled: true,
            label: None,
            kind: TypedOp::SkinSmooth {
                smoothness: 45.0,
                texture_preserve: 70.0,
                color_evenness: 30.0,
                shine_reduce: 20.0,
                radius: 1.5,
                edge_protect: 65.0,
            },
        }];

        let masked = apply_masked(src.clone(), 85.0, false, &mask_def, &sub);
        let full = smooth::skin_smooth(
            src.clone(),
            SkinSmoothParams {
                smoothness: 45.0,
                texture_preserve: 70.0,
                color_evenness: 30.0,
                shine_reduce: 20.0,
                radius: 1.5,
                edge_protect: 65.0,
            },
        );
        let prep = PreparedMask::prepare(&mask_def, 85.0, false, w, h).unwrap();
        for y in 0..h as usize {
            for x in 0..w as usize {
                let idx = y * w as usize + x;
                let w_eff = prep.eval_weight(x, y, src.data[idx]);
                for c in 0..3 {
                    let expected = src.data[idx][c] * (1.0 - w_eff) + full.data[idx][c] * w_eff;
                    assert!(
                        (masked.data[idx][c] - expected).abs() < 1e-5,
                        "skinSmooth ROI mismatch at ({x},{y}) ch {c}: got {} expected {}",
                        masked.data[idx][c],
                        expected
                    );
                }
            }
        }
    }

    #[test]
    fn padded_roi_wrinkle_reduce_matches_full_image_blend() {
        let (w, h) = (32u32, 24u32);
        let mut data = vec![[0.52f32, 0.35, 0.25]; (w * h) as usize];
        for x in 6..26 {
            data[11 * w as usize + x] = [0.38, 0.25, 0.17];
            data[12 * w as usize + x] = [0.36, 0.24, 0.16];
        }
        let src = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let mask_def = MaskDefinition {
            shapes: vec![MaskShape {
                id: "sh_wr_forehead_1".into(),
                enabled: true,
                mode: MaskCombineMode::Add,
                strength: 1.0,
                kind: MaskShapeKind::Radial {
                    cx: 0.5,
                    cy: 0.5,
                    rx: 0.24,
                    ry: 0.2,
                    angle: 0.0,
                    feather: 0.4,
                },
            }],
            range: None,
        };
        let sub = vec![ParsedOp {
            id: "sub1".into(),
            enabled: true,
            label: None,
            kind: TypedOp::WrinkleReduce {
                strength: 55.0,
                radius: 1.8,
                depth_protect: 65.0,
                texture_preserve: 75.0,
                color_even: 25.0,
            },
        }];

        let masked = apply_masked(src.clone(), 85.0, false, &mask_def, &sub);
        let full = wrinkle::wrinkle_reduce(
            src.clone(),
            WrinkleReduceParams {
                strength: 55.0,
                radius: 1.8,
                depth_protect: 65.0,
                texture_preserve: 75.0,
                color_even: 25.0,
            },
        );
        let prep = PreparedMask::prepare(&mask_def, 85.0, false, w, h).unwrap();
        for y in 0..h as usize {
            for x in 0..w as usize {
                let idx = y * w as usize + x;
                let w_eff = prep.eval_weight(x, y, src.data[idx]);
                for c in 0..3 {
                    let expected = src.data[idx][c] * (1.0 - w_eff) + full.data[idx][c] * w_eff;
                    assert!(
                        (masked.data[idx][c] - expected).abs() < 1e-5,
                        "wrinkleReduce ROI mismatch at ({x},{y}) ch {c}: got {} expected {}",
                        masked.data[idx][c],
                        expected
                    );
                }
            }
        }
    }

    #[test]
    fn brush_auto_mask_protects_contrasting_hair_edge() {
        let skin_rgb = [0.62f32, 0.38, 0.25];
        let hair_rgb = [0.02f32, 0.015, 0.012];
        let ref_lab = linear_rgb_to_oklab(skin_rgb);

        let mask_def = MaskDefinition {
            shapes: vec![MaskShape {
                id: "b_am".into(),
                enabled: true,
                mode: MaskCombineMode::Add,
                strength: 1.0,
                kind: MaskShapeKind::Brush {
                    points: vec![[0.2, 0.5], [0.8, 0.5]],
                    radius: 0.2,
                    softness: 0.2,
                    auto_mask: Some(super::super::ops::BrushAutoMask {
                        strength: 100.0,
                        ref_lab,
                        tolerance: 0.14,
                    }),
                },
            }],
            range: None,
        };
        let prep = PreparedMask::prepare(&mask_def, 100.0, false, 32, 32).unwrap();
        let w_skin = prep.eval_weight(16, 16, skin_rgb);
        let w_hair = prep.eval_weight(16, 16, hair_rgb);
        assert!(
            w_skin > 0.99,
            "matching skin color must get full brush weight, got {w_skin}"
        );
        assert!(
            w_hair < 0.05,
            "contrasting dark hair must be protected by autoMask, got {w_hair}"
        );
    }
}
