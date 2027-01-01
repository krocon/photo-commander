//! Local foreground/background subject segmentation (`A86`, Design 011 §2 & §3.6).
//!
//! Runs the bundled Apache-2.0 MediaPipe Selfie Segmentation model (`selfie_segmentation.onnx`,
//! 452 KB) 100% locally and offline via pure-Rust `tract-onnx` behind the Cargo feature
//! `face-detect`. Produces:
//! - A compact aspect-preserving `BokehMatte` (`16 <= w, h <= 64`, `w * h <= 4096`, base64 R8)
//!   for `op: "portraitBokeh"` (`MaskTarget::PortraitBokeh`).
//! - A simplified closed polygon contour (`3..=48` vertices) for 100% v2.0.0-compatible
//!   `op: "masked"` (`MaskTarget::Subject` and `MaskTarget::Background` with `retouchRole`).

use super::round4;
#[cfg(feature = "face-detect")]
use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
use crate::image::edit::bokeh::{
    BokehMatte, DEFAULT_BOKEH_EDGE_FEATHER, DEFAULT_BOKEH_RADIUS, MAX_MATTE_SIDE, MIN_MATTE_SIDE,
};
#[cfg(feature = "face-detect")]
use crate::image::edit::linear_to_srgb;
use crate::image::edit::oklab::linear_rgb_to_oklab;
use crate::model::{
    DetectMasksMethod, DetectMasksResponse, DetectedMaskBounds, DetectedMaskRegion, MaskSeedPoint,
};
use crate::sidecar::EditOp;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};

#[cfg(feature = "face-detect")]
use std::io::Cursor;
#[cfg(feature = "face-detect")]
use std::sync::OnceLock;
#[cfg(feature = "face-detect")]
use tract_onnx::prelude::*;

#[cfg(feature = "face-detect")]
const SELFIE_SEG_ONNX: &[u8] = include_bytes!("models/selfie_segmentation.onnx");
#[cfg(feature = "face-detect")]
const SEG_DIM: usize = 256;

/// Target long side for the compact serialized R8 matte (`<= 48 × 48 = 2304 B`, `<= 4096 B` JSON).
const MATTE_LONG_SIDE: u32 = 48;
/// Default subtle background bokeh preset for `MaskTarget::PortraitBokeh`.
pub const DEFAULT_PORTRAIT_BOKEH_BLUR: f32 = 40.0;
pub const DEFAULT_PORTRAIT_BOKEH_BG_EXPOSURE: f32 = -0.35;
pub const DEFAULT_PORTRAIT_BOKEH_BG_SATURATION: f32 = -15.0;

#[cfg(feature = "face-detect")]
type RunnableSegModel = std::sync::Arc<TypedRunnableModel>;

#[cfg(feature = "face-detect")]
static SEG_MODEL: OnceLock<Result<RunnableSegModel, String>> = OnceLock::new();

#[cfg(feature = "face-detect")]
fn load_seg_model() -> Result<&'static RunnableSegModel, FsError> {
    let res = SEG_MODEL.get_or_init(|| {
        let mut cur = Cursor::new(SELFIE_SEG_ONNX);
        tract_onnx::onnx()
            .with_ignore_output_shapes(true)
            .with_ignore_value_info(true)
            .model_for_read(&mut cur)
            .and_then(|m| {
                m.with_input_fact(
                    0,
                    InferenceFact::dt_shape(f32::datum_type(), tvec!(1, 3, SEG_DIM, SEG_DIM)),
                )
            })
            .and_then(|m| m.into_optimized())
            .and_then(|m| m.into_runnable())
            .map_err(|e| format!("failed to initialize subject segmentation model: {e:#}"))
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

/// Runs local MediaPipe Selfie Segmentation on `img` and returns the compact aspect-preserving
/// [`BokehMatte`] (`w, h ∈ 16..=64`) plus average foreground coverage ratio in `[0, 1]`.
#[cfg(feature = "face-detect")]
pub fn segment_subject_matte(img: &WorkingImage) -> Result<(BokehMatte, f32), FsError> {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 8 || h < 8 || img.data.len() != w * h {
        return Err(FsError::new(
            FsErrorCode::UnsupportedImage,
            "image too small for subject segmentation",
            None,
        ));
    }

    let model = load_seg_model()?;

    // Build NCHW [1, 3, 256, 256] sRGB float32 tensor in [0, 1] via bilinear resize.
    let plane = SEG_DIM * SEG_DIM;
    let mut input = vec![0.0f32; 3 * plane];
    for dy in 0..SEG_DIM {
        let sy = ((dy as f32 + 0.5) * (h as f32) / SEG_DIM as f32 - 0.5).clamp(0.0, (h - 1) as f32);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(h - 1);
        let ty = sy - y0 as f32;
        for dx in 0..SEG_DIM {
            let sx =
                ((dx as f32 + 0.5) * (w as f32) / SEG_DIM as f32 - 0.5).clamp(0.0, (w - 1) as f32);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(w - 1);
            let tx = sx - x0 as f32;

            let c00 = img.data[y0 * w + x0];
            let c10 = img.data[y0 * w + x1];
            let c01 = img.data[y1 * w + x0];
            let c11 = img.data[y1 * w + x1];
            let idx = dy * SEG_DIM + dx;
            for ch in 0..3 {
                let top = c00[ch] + (c10[ch] - c00[ch]) * tx;
                let bot = c01[ch] + (c11[ch] - c01[ch]) * tx;
                let lin = top + (bot - top) * ty;
                input[ch * plane + idx] = linear_to_srgb(lin);
            }
        }
    }

    let tensor = Tensor::from_shape(&[1, 3, SEG_DIM, SEG_DIM], &input).map_err(|e| {
        FsError::new(
            FsErrorCode::Io,
            format!("segmentation input error: {e}"),
            None,
        )
    })?;
    let outputs = model.run(tvec!(tensor.into())).map_err(|e| {
        FsError::new(
            FsErrorCode::Io,
            format!("subject segmentation failed: {e:#}"),
            None,
        )
    })?;
    let alpha_view = outputs[0].to_plain_array_view::<f32>().map_err(|e| {
        FsError::new(
            FsErrorCode::Io,
            format!("segmentation output error: {e}"),
            None,
        )
    })?;
    if alpha_view.len() < plane {
        return Err(FsError::new(
            FsErrorCode::Io,
            "unexpected subject segmentation output shape",
            None,
        ));
    }

    let alpha_256: Vec<f32> = alpha_view
        .iter()
        .take(plane)
        .map(|&v| {
            if v.is_finite() {
                v.clamp(0.0, 1.0)
            } else {
                0.0
            }
        })
        .collect();
    let coverage = alpha_256.iter().filter(|&&v| v >= 0.5).count() as f32 / plane as f32;
    let (mw, mh) = matte_dims(img.width, img.height);
    let matte = downsample_matte(&alpha_256, SEG_DIM, SEG_DIM, mw, mh);
    Ok((matte, coverage))
}

/// Computes compact aspect-preserving matte dimensions in `[MIN_MATTE_SIDE, MAX_MATTE_SIDE]`.
pub fn matte_dims(width: u32, height: u32) -> (u32, u32) {
    let long = width.max(height).max(1) as f32;
    let target = MATTE_LONG_SIDE.min(MAX_MATTE_SIDE) as f32;
    let mw = ((width as f32 / long) * target)
        .round()
        .clamp(MIN_MATTE_SIDE as f32, MAX_MATTE_SIDE as f32) as u32;
    let mh = ((height as f32 / long) * target)
        .round()
        .clamp(MIN_MATTE_SIDE as f32, MAX_MATTE_SIDE as f32) as u32;
    (mw, mh)
}

#[cfg(feature = "face-detect")]
fn downsample_matte(src: &[f32], sw: usize, sh: usize, dw: u32, dh: u32) -> BokehMatte {
    let dw_u = dw as usize;
    let dh_u = dh as usize;
    let mut alpha = vec![0u8; dw_u * dh_u];
    for y in 0..dh_u {
        let y0 = (y * sh) / dh_u;
        let y1 = (((y + 1) * sh) / dh_u).max(y0 + 1).min(sh);
        for x in 0..dw_u {
            let x0 = (x * sw) / dw_u;
            let x1 = (((x + 1) * sw) / dw_u).max(x0 + 1).min(sw);
            let mut sum = 0.0f32;
            let mut count = 0usize;
            for sy in y0..y1 {
                let row = sy * sw;
                for sx in x0..x1 {
                    sum += src[row + sx];
                    count += 1;
                }
            }
            let avg = if count > 0 { sum / count as f32 } else { 0.0 };
            alpha[y * dw_u + x] = (avg.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }
    BokehMatte {
        w: dw,
        h: dh,
        alpha,
    }
}

/// Seed-based fallback matte for explicit click seeds (works even without `face-detect`).
pub fn matte_from_seeds(img: &WorkingImage, seeds: &[MaskSeedPoint]) -> (BokehMatte, f32) {
    let (mw, mh) = matte_dims(img.width, img.height);
    let w = img.width as usize;
    let h = img.height as usize;
    let mut seed_labs = Vec::with_capacity(seeds.len());
    for s in seeds {
        let px = ((s.x * w as f32).floor() as usize).min(w.saturating_sub(1));
        let py = ((s.y * h as f32).floor() as usize).min(h.saturating_sub(1));
        seed_labs.push((s.x, s.y, linear_rgb_to_oklab(img.data[py * w + px])));
    }

    let mut alpha = vec![0u8; (mw * mh) as usize];
    let mut fg_count = 0usize;
    for y in 0..mh as usize {
        let v = (y as f32 + 0.5) / mh as f32;
        let py = ((v * h as f32).floor() as usize).min(h.saturating_sub(1));
        for x in 0..mw as usize {
            let u = (x as f32 + 0.5) / mw as f32;
            let px = ((u * w as f32).floor() as usize).min(w.saturating_sub(1));
            let lab = linear_rgb_to_oklab(img.data[py * w + px]);
            let mut best = 0.0f32;
            for &(sx, sy, ref slab) in &seed_labs {
                let dl = lab[0] - slab[0];
                let da = lab[1] - slab[1];
                let db = lab[2] - slab[2];
                let c_dist_sq = dl * dl + da * da + db * db;
                let s_dist_sq = (u - sx).powi(2) + (v - sy).powi(2);
                let score =
                    (-c_dist_sq / (2.0 * 0.22 * 0.22) - s_dist_sq / (2.0 * 0.35 * 0.35)).exp();
                best = best.max(score);
            }
            if best >= 0.45 {
                fg_count += 1;
            }
            alpha[y * mw as usize + x] = (best.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }
    let coverage = fg_count as f32 / (mw * mh) as f32;
    (
        BokehMatte {
            w: mw,
            h: mh,
            alpha,
        },
        coverage,
    )
}

#[cfg(feature = "face-detect")]
pub fn detect_portrait_bokeh_auto(
    img: &WorkingImage,
    intensity: f32,
) -> Result<DetectMasksResponse, FsError> {
    let (matte, coverage) = segment_subject_matte(img)?;
    Ok(build_bokeh_response(
        DetectMasksMethod::AutoFace,
        matte,
        coverage,
        intensity,
    ))
}

#[cfg(feature = "face-detect")]
pub fn detect_subject_mask_auto(
    img: &WorkingImage,
    background: bool,
    intensity: f32,
) -> Result<DetectMasksResponse, FsError> {
    let (matte, coverage) = segment_subject_matte(img)?;
    Ok(build_subject_mask_response(
        DetectMasksMethod::AutoFace,
        &matte,
        coverage,
        background,
        intensity,
    ))
}

pub fn detect_portrait_bokeh_from_seed(
    img: &WorkingImage,
    seeds: &[MaskSeedPoint],
    intensity: f32,
) -> DetectMasksResponse {
    let (matte, coverage) = matte_from_seeds(img, seeds);
    build_bokeh_response(DetectMasksMethod::Seed, matte, coverage, intensity)
}

pub fn detect_subject_mask_from_seed(
    img: &WorkingImage,
    seeds: &[MaskSeedPoint],
    background: bool,
    intensity: f32,
) -> DetectMasksResponse {
    let (matte, coverage) = matte_from_seeds(img, seeds);
    build_subject_mask_response(
        DetectMasksMethod::Seed,
        &matte,
        coverage,
        background,
        intensity,
    )
}

fn build_bokeh_response(
    method: DetectMasksMethod,
    matte: BokehMatte,
    coverage: f32,
    intensity: f32,
) -> DetectMasksResponse {
    let bounds = matte_bounds(&matte).unwrap_or(DetectedMaskBounds {
        x: 0.1,
        y: 0.1,
        width: 0.8,
        height: 0.8,
    });
    let scale = (intensity / 60.0).clamp(0.0, 2.0);
    let blur = round4((DEFAULT_PORTRAIT_BOKEH_BLUR * scale).clamp(0.0, 100.0));
    let bg_exposure = round4((DEFAULT_PORTRAIT_BOKEH_BG_EXPOSURE * scale).clamp(-2.0, 1.0));
    let bg_saturation = round4((DEFAULT_PORTRAIT_BOKEH_BG_SATURATION * scale).clamp(-100.0, 100.0));
    let encoded = matte.to_base64();

    let op = EditOp {
        id: "op_bokeh_1".into(),
        op: "portraitBokeh".into(),
        enabled: true,
        label: Some("Portrait Bokeh".into()),
        params: json!({
            "blur": blur,
            "radius": DEFAULT_BOKEH_RADIUS,
            "bgExposure": bg_exposure,
            "bgSaturation": bg_saturation,
            "edgeFeather": DEFAULT_BOKEH_EDGE_FEATHER,
            "matte": {
                "w": matte.w,
                "h": matte.h,
                "alpha": encoded,
            }
        }),
        extra: BTreeMap::new(),
    };

    let valid = crate::image::edit::ops::parse_op(&op).is_ok();
    let region = DetectedMaskRegion {
        id: "subject_1".into(),
        label: "Subject".into(),
        confidence: coverage.clamp(0.05, 1.0),
        bounds,
        shape: json!({
            "kind": "grid",
            "w": matte.w,
            "h": matte.h,
            "alpha": encoded,
        }),
        range: Value::Null,
        floor_b: 0.0,
    };

    let suggested_op = valid.then_some(op);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method,
        regions: vec![region],
        suggested_op,
        suggested_ops,
    }
}

fn build_subject_mask_response(
    method: DetectMasksMethod,
    matte: &BokehMatte,
    coverage: f32,
    background: bool,
    intensity: f32,
) -> DetectMasksResponse {
    let Some(bounds) = matte_bounds(matte) else {
        return DetectMasksResponse {
            method,
            regions: Vec::new(),
            suggested_op: None,
            suggested_ops: Vec::new(),
        };
    };
    let polygon = extract_matte_polygon(matte, bounds);
    let shape = json!({
        "id": if background { "background_1" } else { "subject_1" },
        "enabled": true,
        "mode": "add",
        "strength": 1.0,
        "kind": "polygon",
        "points": polygon,
        "feather": 0.015,
    });
    let scale = (intensity / 60.0).clamp(0.0, 2.0);
    let sub_ops = if background {
        json!([
            {
                "id": "sub_1",
                "op": "exposure",
                "enabled": true,
                "params": { "ev": round4((-0.40 * scale).clamp(-2.0, 1.0)) }
            },
            {
                "id": "sub_2",
                "op": "saturation",
                "enabled": true,
                "params": { "value": round4((-20.0 * scale).clamp(-100.0, 100.0)) }
            }
        ])
    } else {
        json!([
            {
                "id": "sub_1",
                "op": "exposure",
                "enabled": true,
                "params": { "ev": round4((0.25 * scale).clamp(-2.0, 2.0)) }
            }
        ])
    };

    let op = EditOp {
        id: if background {
            "op_background_1".into()
        } else {
            "op_subject_1".into()
        },
        op: "masked".into(),
        enabled: true,
        label: Some(if background {
            "Background".into()
        } else {
            "Subject".into()
        }),
        params: json!({
            "role": "custom",
            "retouchRole": if background { "background" } else { "subject" },
            "opacity": 100.0,
            "invert": background,
            "mask": {
                "shapes": [shape.clone()]
            },
            "ops": sub_ops
        }),
        extra: BTreeMap::new(),
    };
    let valid = crate::image::edit::ops::parse_op(&op).is_ok();
    let region = DetectedMaskRegion {
        id: if background {
            "background_1".into()
        } else {
            "subject_1".into()
        },
        label: if background {
            "Background".into()
        } else {
            "Subject".into()
        },
        confidence: coverage.clamp(0.05, 1.0),
        bounds,
        shape,
        range: Value::Null,
        floor_b: 0.0,
    };
    let suggested_op = valid.then_some(op);
    let suggested_ops = suggested_op.clone().into_iter().collect();
    DetectMasksResponse {
        method,
        regions: vec![region],
        suggested_op,
        suggested_ops,
    }
}

fn matte_bounds(matte: &BokehMatte) -> Option<DetectedMaskBounds> {
    let w = matte.w as usize;
    let h = matte.h as usize;
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any = false;
    for y in 0..h {
        for x in 0..w {
            if matte.alpha[y * w + x] >= 128 {
                any = true;
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
    }
    if !any {
        return None;
    }
    let x = round4(min_x as f32 / w as f32);
    let y = round4(min_y as f32 / h as f32);
    let bw = round4(((max_x + 1 - min_x) as f32 / w as f32).clamp(0.01, 1.0));
    let bh = round4(((max_y + 1 - min_y) as f32 / h as f32).clamp(0.01, 1.0));
    Some(DetectedMaskBounds {
        x,
        y,
        width: bw,
        height: bh,
    })
}

/// Extracts a clean, deterministic closed polygon (`3..=48` vertices in `[0, 1]²`) around the
/// largest foreground component of `matte` by radial silhouette sampling from the component's
/// centroid (always simple, non-self-intersecting, and 100% v2.0.0-compatible).
fn extract_matte_polygon(matte: &BokehMatte, bounds: DetectedMaskBounds) -> Vec<[f32; 2]> {
    let w = matte.w as usize;
    let h = matte.h as usize;
    let n = w * h;
    let mut comp = vec![0u32; n];
    let mut best_id = 0u32;
    let mut best_size = 0usize;
    let mut cur_id = 0u32;
    let mut queue = VecDeque::new();

    for start in 0..n {
        if matte.alpha[start] < 128 || comp[start] != 0 {
            continue;
        }
        cur_id += 1;
        comp[start] = cur_id;
        queue.push_back(start);
        let mut size = 0usize;
        while let Some(idx) = queue.pop_front() {
            size += 1;
            let x = idx % w;
            let y = idx / w;
            for (nx, ny) in [
                (x.wrapping_sub(1), y),
                (x + 1, y),
                (x, y.wrapping_sub(1)),
                (x, y + 1),
            ] {
                if nx < w && ny < h {
                    let ni = ny * w + nx;
                    if matte.alpha[ni] >= 128 && comp[ni] == 0 {
                        comp[ni] = cur_id;
                        queue.push_back(ni);
                    }
                }
            }
        }
        if size > best_size {
            best_size = size;
            best_id = cur_id;
        }
    }

    if best_size < 4 {
        return ellipse_polygon(bounds, 24);
    }

    let mut cx = 0.0f32;
    let mut cy = 0.0f32;
    for y in 0..h {
        for x in 0..w {
            if comp[y * w + x] == best_id {
                cx += (x as f32 + 0.5) / w as f32;
                cy += (y as f32 + 0.5) / h as f32;
            }
        }
    }
    cx /= best_size as f32;
    cy /= best_size as f32;

    const RAYS: usize = 36;
    let mut radii = [0.0f32; RAYS];
    let step = 0.5 / w.max(h) as f32;
    for (i, r_slot) in radii.iter_mut().enumerate() {
        let theta = (i as f32) * std::f32::consts::TAU / RAYS as f32;
        let dx = theta.cos();
        let dy = theta.sin();
        let mut last_fg = 0.02f32;
        let mut t = step;
        while t <= 1.5 {
            let ux = cx + dx * t;
            let uy = cy + dy * t;
            if !(0.0..=1.0).contains(&ux) || !(0.0..=1.0).contains(&uy) {
                break;
            }
            let gx = ((ux * w as f32).floor() as usize).min(w - 1);
            let gy = ((uy * h as f32).floor() as usize).min(h - 1);
            if comp[gy * w + gx] == best_id {
                last_fg = t;
            }
            t += step;
        }
        *r_slot = last_fg;
    }

    // 3-tap circular smoothing to keep silhouette edges natural.
    let mut pts = Vec::with_capacity(RAYS);
    for i in 0..RAYS {
        let prev = radii[(i + RAYS - 1) % RAYS];
        let curr = radii[i];
        let next = radii[(i + 1) % RAYS];
        let r = 0.25 * prev + 0.5 * curr + 0.25 * next;
        let theta = (i as f32) * std::f32::consts::TAU / RAYS as f32;
        let px = round4((cx + theta.cos() * r).clamp(0.0, 1.0));
        let py = round4((cy + theta.sin() * r).clamp(0.0, 1.0));
        pts.push([px, py]);
    }
    pts
}

fn ellipse_polygon(bounds: DetectedMaskBounds, n: usize) -> Vec<[f32; 2]> {
    let cx = bounds.x + bounds.width * 0.5;
    let cy = bounds.y + bounds.height * 0.5;
    let rx = (bounds.width * 0.5).max(0.02);
    let ry = (bounds.height * 0.5).max(0.02);
    (0..n)
        .map(|i| {
            let a = (i as f32) * std::f32::consts::TAU / n as f32;
            [
                round4((cx + a.cos() * rx).clamp(0.0, 1.0)),
                round4((cy + a.sin() * ry).clamp(0.0, 1.0)),
            ]
        })
        .collect()
}

#[cfg(all(test, feature = "face-detect"))]
mod tests {
    use super::*;

    #[test]
    fn selfie_segmentation_onnx_loads_and_runs_in_tract() {
        let (w, h) = (128u32, 160u32);
        let mut data = vec![[0.05, 0.12, 0.08]; (w * h) as usize];
        // Synthetic head-and-shoulders silhouette in center.
        for y in 24..160usize {
            for x in 32..96usize {
                let dx = (x as f32 - 64.0) / 32.0;
                let dy = (y as f32 - 60.0) / 36.0;
                if dx * dx + dy * dy <= 1.0 || (y >= 92 && (24..104).contains(&x)) {
                    data[y * w as usize + x] = [0.55, 0.38, 0.28];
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
        let (matte, coverage) = segment_subject_matte(&img).expect("tract-onnx inference");
        assert!((MIN_MATTE_SIDE..=MAX_MATTE_SIDE).contains(&matte.w));
        assert!((MIN_MATTE_SIDE..=MAX_MATTE_SIDE).contains(&matte.h));
        assert_eq!(matte.alpha.len(), (matte.w * matte.h) as usize);
        assert!(matte.alpha.len() <= 4096);
        assert!((0.0..=1.0).contains(&coverage));

        let bokeh_res = detect_portrait_bokeh_auto(&img, 60.0).unwrap();
        assert_eq!(bokeh_res.method, DetectMasksMethod::AutoFace);
        let op = bokeh_res.suggested_op.expect("suggested portraitBokeh op");
        assert_eq!(op.op, "portraitBokeh");
        crate::image::edit::ops::parse_op(&op).expect("valid portraitBokeh op");
    }
}
