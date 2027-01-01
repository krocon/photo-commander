//! Diffeomorphic compactly-supported $C^2$ landmark-based facial contouring (`op: "faceContour"`,
//! `A75`, Design 010 §3.5 & §4.4).
//!
//! - Compiles each enabled face's 16 canonical anchors and 14 semantic sliders deterministically
//!   into at most 24 compactly-supported Push/Scale $C^2$ warp kernels with falloff
//!   `w(q) = (1 - q^2)^3` (`w = 0` for `q >= 1`).
//! - Enforces diffeomorphic fold-freedom bounds (`|d| <= 0.35 * R`, `|k| <= 0.25`).
//! - Evaluates face-by-face within the strict union bounding box of each face's active kernel
//!   disks so background pixels outside the face remain 100% mathematically untouched (`A75`).
//! - Resamples via bilinear (`RenderQuality::Fast`, matches WebGL2 `gl.LINEAR`) or 4×4 Catmull-Rom
//!   bicubic (`RenderQuality::High`, exports).
//!
//! Mirrored verbatim in `src/app/features/editor/edit-math.ts` and `gl-pipeline.ts` (`A54`).

use super::geometry::{sample_bilinear, sample_catmull_rom};
use super::{MAX_THREADS, PARALLEL_THRESHOLD, RenderQuality, WorkingImage};
use std::sync::Mutex;

/// Maximum faces in a single `faceContour` op (Design 010 §3.5).
pub const MAX_CONTOUR_FACES: usize = 16;
/// Maximum compiled kernels emitted for a single face (14 sliders -> <= 24 kernels).
pub const MAX_CONTOUR_KERNELS_PER_FACE: usize = 24;

/// Diffeomorphism safety clamps (`A75`, Design 010 §4.4).
pub const MAX_PUSH_RATIO: f32 = 0.35;
pub const MAX_SCALE_K: f32 = 0.25;

const CONTOUR_STRIP_ROWS: usize = 64;

/// 16 canonical normalized facial anchors `[x, y]` in `[-0.25, 1.25]` plus face width and roll.
#[derive(Debug, Clone, PartialEq)]
pub struct FaceContourAnchors {
    pub forehead_top: [f32; 2],
    pub chin_tip: [f32; 2],
    pub jaw_left: [f32; 2],
    pub jaw_right: [f32; 2],
    pub cheek_left: [f32; 2],
    pub cheek_right: [f32; 2],
    pub eye_left: [f32; 2],
    pub eye_right: [f32; 2],
    pub eye_left_outer: [f32; 2],
    pub eye_right_outer: [f32; 2],
    pub nose_bridge: [f32; 2],
    pub nose_tip: [f32; 2],
    pub nose_left: [f32; 2],
    pub nose_right: [f32; 2],
    pub mouth_left: [f32; 2],
    pub mouth_right: [f32; 2],
    /// Normalized face width in aspect-corrected units (`0.02..=2.0`).
    pub face_width: f32,
    /// In-plane eye-line roll angle in radians (`-π..=π`).
    pub roll_rad: f32,
}

impl FaceContourAnchors {
    /// Returns all 16 anchor points with their JSON field names for validation & serialization.
    pub fn named_points(&self) -> [(&'static str, [f32; 2]); 16] {
        [
            ("foreheadTop", self.forehead_top),
            ("chinTip", self.chin_tip),
            ("jawLeft", self.jaw_left),
            ("jawRight", self.jaw_right),
            ("cheekLeft", self.cheek_left),
            ("cheekRight", self.cheek_right),
            ("eyeLeft", self.eye_left),
            ("eyeRight", self.eye_right),
            ("eyeLeftOuter", self.eye_left_outer),
            ("eyeRightOuter", self.eye_right_outer),
            ("noseBridge", self.nose_bridge),
            ("noseTip", self.nose_tip),
            ("noseLeft", self.nose_left),
            ("noseRight", self.nose_right),
            ("mouthLeft", self.mouth_left),
            ("mouthRight", self.mouth_right),
        ]
    }
}

/// 14 semantic facial contour sliders in `-100.0..=100.0` (Design 010 §3.5).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FaceContourSliders {
    pub jaw_slim: f32,
    pub cheek_width: f32,
    pub chin_length: f32,
    pub chin_width: f32,
    pub forehead_height: f32,
    pub eye_size: f32,
    pub eye_spacing: f32,
    pub eye_tilt: f32,
    pub nose_width: f32,
    pub nose_bridge: f32,
    pub nose_lift: f32,
    pub mouth_width: f32,
    pub lip_fullness: f32,
    pub smile: f32,
}

impl FaceContourSliders {
    /// Returns all 14 slider values with their canonical camelCase JSON names.
    pub fn named_values(&self) -> [(&'static str, f32); 14] {
        [
            ("jawSlim", self.jaw_slim),
            ("cheekWidth", self.cheek_width),
            ("chinLength", self.chin_length),
            ("chinWidth", self.chin_width),
            ("foreheadHeight", self.forehead_height),
            ("eyeSize", self.eye_size),
            ("eyeSpacing", self.eye_spacing),
            ("eyeTilt", self.eye_tilt),
            ("noseWidth", self.nose_width),
            ("noseBridge", self.nose_bridge),
            ("noseLift", self.nose_lift),
            ("mouthWidth", self.mouth_width),
            ("lipFullness", self.lip_fullness),
            ("smile", self.smile),
        ]
    }

    #[inline]
    pub fn is_neutral(&self) -> bool {
        self.named_values().iter().all(|(_, v)| v.abs() < 1e-4)
    }
}

/// Single face entry inside [`super::ops::TypedOp::FaceContour`].
#[derive(Debug, Clone, PartialEq)]
pub struct FaceContourFace {
    pub id: String,
    pub enabled: bool,
    pub anchors: FaceContourAnchors,
    pub sliders: FaceContourSliders,
}

impl FaceContourFace {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.enabled && !self.sliders.is_neutral()
    }
}

/// Compactly-supported $C^2$ warp kernel in aspect-corrected coordinates (`A75`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WarpKernel {
    pub cx: f32,
    pub cy: f32,
    pub radius: f32,
    pub inv_radius: f32,
    pub is_scale: bool,
    /// Push displacement `(dx, dy)` in aspect space (`0` for scale kernels).
    pub dx: f32,
    pub dy: f32,
    /// Scale strength `k` (`0` for push kernels).
    pub k: f32,
}

impl WarpKernel {
    fn push(center: [f32; 2], radius: f32, mut delta: [f32; 2]) -> Option<Self> {
        let r = radius.max(1e-4);
        let max_d = MAX_PUSH_RATIO * r;
        let len = delta[0].hypot(delta[1]);
        if len < 1e-7 {
            return None;
        }
        if len > max_d {
            let s = max_d / len;
            delta[0] *= s;
            delta[1] *= s;
        }
        Some(Self {
            cx: center[0],
            cy: center[1],
            radius: r,
            inv_radius: 1.0 / r,
            is_scale: false,
            dx: delta[0],
            dy: delta[1],
            k: 0.0,
        })
    }

    fn scale(center: [f32; 2], radius: f32, k: f32) -> Option<Self> {
        let r = radius.max(1e-4);
        let kc = k.clamp(-MAX_SCALE_K, MAX_SCALE_K);
        if kc.abs() < 1e-6 {
            return None;
        }
        Some(Self {
            cx: center[0],
            cy: center[1],
            radius: r,
            inv_radius: 1.0 / r,
            is_scale: true,
            dx: 0.0,
            dy: 0.0,
            k: kc,
        })
    }
}

/// Deterministically compiles one face's 16 anchors and 14 semantic sliders into compactly-supported
/// $C^2$ Push/Scale kernels in aspect-corrected coordinates (`sx = w / long`, `sy = h / long`).
pub fn compile_face_kernels(face: &FaceContourFace, sx: f32, sy: f32) -> Vec<WarpKernel> {
    if !face.is_active() {
        return Vec::new();
    }
    let a = &face.anchors;
    let sl = &face.sliders;
    let fw = a.face_width.clamp(0.02, 2.0);
    let (sin_r, cos_r) = a.roll_rad.sin_cos();
    let ex = [cos_r, sin_r];
    let ey = [-sin_r, cos_r];

    let pt = |p: [f32; 2]| [p[0] * sx, p[1] * sy];
    let add = |p: [f32; 2], v: [f32; 2]| [p[0] + v[0], p[1] + v[1]];
    let mul = |v: [f32; 2], s: f32| [v[0] * s, v[1] * s];

    let forehead = pt(a.forehead_top);
    let chin = pt(a.chin_tip);
    let jaw_l = pt(a.jaw_left);
    let jaw_r = pt(a.jaw_right);
    let cheek_l = pt(a.cheek_left);
    let cheek_r = pt(a.cheek_right);
    let eye_l = pt(a.eye_left);
    let eye_r = pt(a.eye_right);
    let eye_l_out = pt(a.eye_left_outer);
    let eye_r_out = pt(a.eye_right_outer);
    let nose_br = pt(a.nose_bridge);
    let nose_tip = pt(a.nose_tip);
    let nose_l = pt(a.nose_left);
    let nose_r = pt(a.nose_right);
    let mouth_l = pt(a.mouth_left);
    let mouth_r = pt(a.mouth_right);
    let mouth_c = [
        0.5 * (mouth_l[0] + mouth_r[0]),
        0.5 * (mouth_l[1] + mouth_r[1]),
    ];

    let mut out = Vec::with_capacity(MAX_CONTOUR_KERNELS_PER_FACE);
    let mut emit = |k: Option<WarpKernel>| {
        if let Some(kernel) = k {
            out.push(kernel);
        }
    };

    // 1. Face shape
    if sl.jaw_slim.abs() >= 1e-4 {
        let s = sl.jaw_slim / 100.0;
        let r = 0.42 * fw;
        let mag = 0.095 * fw * s;
        emit(WarpKernel::push(jaw_l, r, mul(ex, -mag)));
        emit(WarpKernel::push(jaw_r, r, mul(ex, mag)));
    }
    if sl.cheek_width.abs() >= 1e-4 {
        let s = sl.cheek_width / 100.0;
        let r = 0.40 * fw;
        let mag = 0.085 * fw * s;
        emit(WarpKernel::push(cheek_l, r, mul(ex, mag)));
        emit(WarpKernel::push(cheek_r, r, mul(ex, -mag)));
    }
    if sl.chin_length.abs() >= 1e-4 {
        let s = sl.chin_length / 100.0;
        emit(WarpKernel::push(chin, 0.40 * fw, mul(ey, 0.09 * fw * s)));
    }
    if sl.chin_width.abs() >= 1e-4 {
        let s = sl.chin_width / 100.0;
        let r = 0.30 * fw;
        let mag = 0.065 * fw * s;
        let up = mul(ey, -0.04 * fw);
        let c_l = add(add(chin, mul(ex, 0.14 * fw)), up);
        let c_r = add(add(chin, mul(ex, -0.14 * fw)), up);
        emit(WarpKernel::push(c_l, r, mul(ex, mag)));
        emit(WarpKernel::push(c_r, r, mul(ex, -mag)));
    }
    if sl.forehead_height.abs() >= 1e-4 {
        let s = sl.forehead_height / 100.0;
        emit(WarpKernel::push(
            forehead,
            0.46 * fw,
            mul(ey, -0.095 * fw * s),
        ));
    }

    // 2. Eyes
    if sl.eye_size.abs() >= 1e-4 {
        let s = sl.eye_size / 100.0;
        let r = 0.24 * fw;
        let k = 0.18 * s;
        emit(WarpKernel::scale(eye_l, r, k));
        emit(WarpKernel::scale(eye_r, r, k));
    }
    if sl.eye_spacing.abs() >= 1e-4 {
        let s = sl.eye_spacing / 100.0;
        let r = 0.26 * fw;
        let mag = 0.045 * fw * s;
        emit(WarpKernel::push(eye_l, r, mul(ex, mag)));
        emit(WarpKernel::push(eye_r, r, mul(ex, -mag)));
    }
    if sl.eye_tilt.abs() >= 1e-4 {
        let s = sl.eye_tilt / 100.0;
        let r = 0.20 * fw;
        let d = mul(ey, -0.042 * fw * s);
        emit(WarpKernel::push(eye_l_out, r, d));
        emit(WarpKernel::push(eye_r_out, r, d));
    }

    // 3. Nose
    if sl.nose_width.abs() >= 1e-4 {
        let s = sl.nose_width / 100.0;
        let r = 0.22 * fw;
        let mag = 0.045 * fw * s;
        emit(WarpKernel::push(nose_l, r, mul(ex, mag)));
        emit(WarpKernel::push(nose_r, r, mul(ex, -mag)));
    }
    if sl.nose_bridge.abs() >= 1e-4 {
        let s = sl.nose_bridge / 100.0;
        let r = 0.20 * fw;
        let mag = 0.036 * fw * s;
        emit(WarpKernel::push(
            add(nose_br, mul(ex, 0.06 * fw)),
            r,
            mul(ex, mag),
        ));
        emit(WarpKernel::push(
            add(nose_br, mul(ex, -0.06 * fw)),
            r,
            mul(ex, -mag),
        ));
    }
    if sl.nose_lift.abs() >= 1e-4 {
        let s = sl.nose_lift / 100.0;
        emit(WarpKernel::push(
            nose_tip,
            0.24 * fw,
            mul(ey, -0.052 * fw * s),
        ));
    }

    // 4. Mouth
    if sl.mouth_width.abs() >= 1e-4 {
        let s = sl.mouth_width / 100.0;
        let r = 0.24 * fw;
        let mag = 0.052 * fw * s;
        emit(WarpKernel::push(mouth_l, r, mul(ex, mag)));
        emit(WarpKernel::push(mouth_r, r, mul(ex, -mag)));
    }
    if sl.lip_fullness.abs() >= 1e-4 {
        let s = sl.lip_fullness / 100.0;
        emit(WarpKernel::scale(mouth_c, 0.24 * fw, 0.16 * s));
    }
    if sl.smile.abs() >= 1e-4 {
        let s = sl.smile / 100.0;
        let r = 0.20 * fw;
        let up = mul(ey, -0.048 * fw * s);
        let out_l = mul(ex, 0.015 * fw * s);
        let out_r = mul(ex, -0.015 * fw * s);
        emit(WarpKernel::push(mouth_l, r, add(up, out_l)));
        emit(WarpKernel::push(mouth_r, r, add(up, out_r)));
    }

    out
}

/// Evaluates the inverse warp `(px, py) -> (src_px, src_py)` for a set of compactly-supported
/// $C^2$ kernels. Returns `None` when `(px, py)` lies outside every kernel disk (exact identity).
#[inline]
fn eval_inverse_warp(px: f32, py: f32, kernels: &[WarpKernel]) -> Option<[f32; 2]> {
    let mut off_x = 0.0f32;
    let mut off_y = 0.0f32;
    let mut touched = false;
    for k in kernels {
        let vx = px - k.cx;
        let vy = py - k.cy;
        let q2 = (vx * vx + vy * vy) * (k.inv_radius * k.inv_radius);
        if q2 >= 1.0 {
            continue;
        }
        let u = 1.0 - q2;
        let w = u * u * u;
        touched = true;
        if k.is_scale {
            let s = k.k * w;
            off_x += s * vx;
            off_y += s * vy;
        } else {
            off_x += w * k.dx;
            off_y += w * k.dy;
        }
    }
    if touched {
        Some([px - off_x, py - off_y])
    } else {
        None
    }
}

/// Applies `op: "faceContour"` face-by-face with per-face BBox clipping (`A75`).
pub fn apply_face_contour(
    mut img: WorkingImage,
    faces: &[FaceContourFace],
    quality: RenderQuality,
) -> WorkingImage {
    if img.width == 0 || img.height == 0 || img.data.is_empty() || faces.is_empty() {
        return img;
    }

    let w = img.width as usize;
    let h = img.height as usize;
    let long_side = (w.max(h)) as f32;
    let sx = w as f32 / long_side;
    let sy = h as f32 / long_side;
    let inv_long = 1.0 / long_side;

    for face in faces {
        let kernels = compile_face_kernels(face, sx, sy);
        if kernels.is_empty() {
            continue;
        }

        // Strict union bounding box of all active kernel disks in pixel coordinates.
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for k in &kernels {
            min_x = min_x.min(k.cx - k.radius);
            max_x = max_x.max(k.cx + k.radius);
            min_y = min_y.min(k.cy - k.radius);
            max_y = max_y.max(k.cy + k.radius);
        }

        let x0 = ((min_x * long_side).floor() as isize).clamp(0, w as isize) as usize;
        let y0 = ((min_y * long_side).floor() as isize).clamp(0, h as isize) as usize;
        let x1 = ((max_x * long_side).ceil() as isize + 1).clamp(0, w as isize) as usize;
        let y1 = ((max_y * long_side).ceil() as isize + 1).clamp(0, h as isize) as usize;
        if x0 >= x1 || y0 >= y1 {
            continue;
        }

        let bw = x1 - x0;
        let bh = y1 - y0;
        let src = &img.data;
        let mut roi = vec![[0.0f32; 3]; bw * bh];

        let render_row = |dy: usize, dst_row: &mut [[f32; 3]]| {
            let y = y0 + dy;
            let py = (y as f32 + 0.5) * inv_long;
            let src_row_off = y * w;
            for (dx, px_out) in dst_row.iter_mut().enumerate() {
                let x = x0 + dx;
                let px = (x as f32 + 0.5) * inv_long;
                let Some([sp_x, sp_y]) = eval_inverse_warp(px, py, &kernels) else {
                    *px_out = src[src_row_off + x];
                    continue;
                };
                // Convert aspect-space source coord back to pixel-center sample coord:
                //   u = sp_x / sx, sample_x = u * w - 0.5 = sp_x * long_side - 0.5
                let sample_x = sp_x * long_side - 0.5;
                let sample_y = sp_y * long_side - 0.5;
                *px_out = match quality {
                    RenderQuality::Fast => sample_bilinear(src, w, h, sample_x, sample_y),
                    RenderQuality::High => sample_catmull_rom(src, w, h, sample_x, sample_y),
                };
            }
        };

        if bw * bh >= PARALLEL_THRESHOLD {
            let strips = Mutex::new(roi.chunks_mut(CONTOUR_STRIP_ROWS * bw).enumerate());
            let threads = std::thread::available_parallelism()
                .map_or(1, usize::from)
                .min(MAX_THREADS);
            let work = || loop {
                let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
                let Some((strip_idx, buf)) = next else {
                    return;
                };
                let base_dy = strip_idx * CONTOUR_STRIP_ROWS;
                for (row_i, row) in buf.chunks_exact_mut(bw).enumerate() {
                    render_row(base_dy + row_i, row);
                }
            };
            std::thread::scope(|s| {
                for _ in 1..threads {
                    s.spawn(work);
                }
                work();
            });
        } else {
            for (dy, row) in roi.chunks_exact_mut(bw).enumerate() {
                render_row(dy, row);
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

    fn test_anchors() -> FaceContourAnchors {
        FaceContourAnchors {
            forehead_top: [0.5, 0.25],
            chin_tip: [0.5, 0.72],
            jaw_left: [0.62, 0.63],
            jaw_right: [0.38, 0.63],
            cheek_left: [0.64, 0.50],
            cheek_right: [0.36, 0.50],
            eye_left: [0.58, 0.42],
            eye_right: [0.42, 0.42],
            eye_left_outer: [0.63, 0.42],
            eye_right_outer: [0.37, 0.42],
            nose_bridge: [0.50, 0.46],
            nose_tip: [0.50, 0.54],
            nose_left: [0.54, 0.54],
            nose_right: [0.46, 0.54],
            mouth_left: [0.56, 0.62],
            mouth_right: [0.44, 0.62],
            face_width: 0.28,
            roll_rad: 0.0,
        }
    }

    #[test]
    fn neutral_sliders_are_exact_identity() {
        let src = WorkingImage::from_rgb8(
            16,
            16,
            &(0..256)
                .map(|i| [(i * 3) as u8, (i * 5) as u8, (i * 7) as u8])
                .collect::<Vec<_>>(),
        );
        let face = FaceContourFace {
            id: "f1".into(),
            enabled: true,
            anchors: test_anchors(),
            sliders: FaceContourSliders::default(),
        };
        let out = apply_face_contour(src.clone(), &[face], RenderQuality::High);
        assert_eq!(out.data, src.data);
    }

    #[test]
    fn background_outside_kernel_disks_is_100_percent_untouched() {
        let (w, h) = (48u32, 48u32);
        let mut data = Vec::with_capacity((w * h) as usize);
        for y in 0..h {
            for x in 0..w {
                // High-frequency background stripe pattern to detect even tiny subpixel warp
                let stripe = if (x + y) % 2 == 0 { 0.85 } else { 0.15 };
                data.push([stripe, x as f32 / w as f32, y as f32 / h as f32]);
            }
        }
        let src = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let face = FaceContourFace {
            id: "f1".into(),
            enabled: true,
            anchors: test_anchors(),
            sliders: FaceContourSliders {
                jaw_slim: 80.0,
                eye_size: 65.0,
                smile: 50.0,
                ..Default::default()
            },
        };
        let out = apply_face_contour(src.clone(), &[face], RenderQuality::High);

        // Corners and top/bottom borders lie well outside every kernel disk -> exact bit equality!
        for &(x, y) in &[
            (0usize, 0usize),
            (47, 0),
            (0, 47),
            (47, 47),
            (2, 24),
            (45, 24),
        ] {
            let idx = y * w as usize + x;
            assert_eq!(
                out.data[idx], src.data[idx],
                "background pixel ({x},{y}) must remain untouched"
            );
        }

        // Pixels inside the warped face region actually moved
        let mut changed = 0usize;
        for y in 16..34 {
            for x in 16..34 {
                let idx = y * w as usize + x;
                if (out.data[idx][0] - src.data[idx][0]).abs() > 1e-3 {
                    changed += 1;
                }
            }
        }
        assert!(
            changed > 20,
            "expected face region to warp, changed={changed}"
        );
    }

    #[test]
    fn compiled_kernels_respect_diffeomorphic_bounds() {
        let face = FaceContourFace {
            id: "f1".into(),
            enabled: true,
            anchors: test_anchors(),
            sliders: FaceContourSliders {
                jaw_slim: 100.0,
                cheek_width: -100.0,
                chin_length: 100.0,
                chin_width: 100.0,
                forehead_height: 100.0,
                eye_size: 100.0,
                eye_spacing: 100.0,
                eye_tilt: 100.0,
                nose_width: -100.0,
                nose_bridge: 100.0,
                nose_lift: 100.0,
                mouth_width: 100.0,
                lip_fullness: 100.0,
                smile: 100.0,
            },
        };
        let kernels = compile_face_kernels(&face, 1.0, 0.75);
        assert!(kernels.len() <= MAX_CONTOUR_KERNELS_PER_FACE);
        assert_eq!(kernels.len(), 24);
        for k in kernels {
            if k.is_scale {
                assert!(k.k.abs() <= MAX_SCALE_K + 1e-6);
            } else {
                assert!(k.dx.hypot(k.dy) <= MAX_PUSH_RATIO * k.radius + 1e-6);
            }
        }
    }
}
