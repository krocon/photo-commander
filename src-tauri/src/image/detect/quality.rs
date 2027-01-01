//! Local portrait quality analysis (blink EAR & Laplacian eye sharpness, `A79`, Design 011 §4.1).
//!
//! Runs strictly read-only on the 468-point MediaPipe FaceMesh extracted once per `<= 1600 px`
//! preview — zero extra ML models and zero writes to the photo folder (`A46`, `A69`).

#[cfg(feature = "face-detect")]
use super::round4;
use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
#[cfg(feature = "face-detect")]
use crate::model::{DetectedMaskBounds, FaceQualityReport};
use crate::model::{EyeBlinkState, PhotoQualityReport};

/// Maximum number of photos accepted in one `analyze_portrait_quality` request (`012` §2.1).
pub const MAX_QUALITY_BATCH: usize = 200;

/// Eye Aspect Ratio thresholds (Design 011 §4.1).
pub const EAR_CLOSED_THR: f32 = 0.17;
pub const EAR_SQUINT_THR: f32 = 0.23;

/// Exponential scaling constant mapping normalized Laplacian eye energy into `0..=100`.
const SHARPNESS_K: f32 = 1.6;

/// Computes the Eye Aspect Ratio from 6 eye landmarks (`p1`/`p4` horizontal corners,
/// `(p2, p6)` and `(p3, p5)` vertical eyelid pairs, Design 011 §4.1).
pub fn compute_ear(
    p1: [f32; 2],
    p2: [f32; 2],
    p3: [f32; 2],
    p4: [f32; 2],
    p5: [f32; 2],
    p6: [f32; 2],
) -> f32 {
    for pt in [p1, p2, p3, p4, p5, p6] {
        if !pt[0].is_finite() || !pt[1].is_finite() {
            return 0.0;
        }
    }
    let horiz = (p4[0] - p1[0]).hypot(p4[1] - p1[1]);
    if !horiz.is_finite() || horiz < 1e-4 {
        return 0.0;
    }
    let v1 = (p2[0] - p6[0]).hypot(p2[1] - p6[1]);
    let v2 = (p3[0] - p5[0]).hypot(p3[1] - p5[1]);
    let ear = (v1 + v2) / (2.0 * horiz);
    if ear.is_finite() {
        ear.clamp(0.0, 2.0)
    } else {
        0.0
    }
}

/// Classifies eye openness from Eye Aspect Ratio (`A79`, Design 011 §4.1).
pub fn classify_blink(ear: f32) -> EyeBlinkState {
    if !ear.is_finite() || ear < EAR_CLOSED_THR {
        EyeBlinkState::Closed
    } else if ear < EAR_SQUINT_THR {
        EyeBlinkState::Squinting
    } else {
        EyeBlinkState::Open
    }
}

#[inline]
fn perceptual_luma(rgb: [f32; 3]) -> f32 {
    let y = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]).clamp(0.0, 1.0);
    if y <= 0.003_130_8 {
        y * 12.92
    } else {
        1.055 * y.powf(1.0 / 2.4) - 0.055
    }
}

/// Computes a deterministic `0..=100` Laplacian eye sharpness score on `box_px = [x0, y0, x1, y1]`
/// expanded by 15% margin on each side (`A79`, Design 011 §4.1). Never returns NaN or Inf.
pub fn eye_laplacian_sharpness(img: &WorkingImage, box_px: [f32; 4]) -> f32 {
    let w = img.width as usize;
    let h = img.height as usize;
    if w < 3 || h < 3 || img.data.len() != w * h {
        return 0.0;
    }
    if box_px.iter().any(|v| !v.is_finite()) {
        return 0.0;
    }

    let min_x = box_px[0].min(box_px[2]);
    let max_x = box_px[0].max(box_px[2]);
    let min_y = box_px[1].min(box_px[3]);
    let max_y = box_px[1].max(box_px[3]);
    let bw = (max_x - min_x).max(2.0);
    let bh = (max_y - min_y).max(2.0);
    let mx = 0.15 * bw;
    let my = 0.15 * bh;

    let x0 = ((min_x - mx).floor() as isize).clamp(1, (w - 2) as isize) as usize;
    let y0 = ((min_y - my).floor() as isize).clamp(1, (h - 2) as isize) as usize;
    let x1 = ((max_x + mx).ceil() as isize).clamp(x0 as isize, (w - 2) as isize) as usize;
    let y1 = ((max_y + my).ceil() as isize).clamp(y0 as isize, (h - 2) as isize) as usize;

    let rw = x1 - x0 + 1;
    let rh = y1 - y0 + 1;
    let count = rw * rh;
    if count == 0 {
        return 0.0;
    }

    // Precompute perceptual luminance on `(x0 - 1 ..= x1 + 1) x (y0 - 1 ..= y1 + 1)`.
    let pw = rw + 2;
    let ph = rh + 2;
    let mut luma = Vec::with_capacity(pw * ph);
    for sy in (y0 - 1)..=(y1 + 1) {
        let row = sy * w;
        for sx in (x0 - 1)..=(x1 + 1) {
            luma.push(perceptual_luma(img.data[row + sx]));
        }
    }

    let mut laps = Vec::with_capacity(count);
    let mut sum_y = 0.0f64;
    let mut sum_y_sq = 0.0f64;
    let mut sum_lap_sq = 0.0f64;

    for dy in 1..=rh {
        let r_prev = (dy - 1) * pw;
        let r_curr = dy * pw;
        let r_next = (dy + 1) * pw;
        for dx in 1..=rw {
            let yc = luma[r_curr + dx];
            let yl = luma[r_curr + dx - 1];
            let yr = luma[r_curr + dx + 1];
            let yu = luma[r_prev + dx];
            let yd = luma[r_next + dx];
            let lap = (-4.0 * yc + yl + yr + yu + yd).abs();
            laps.push(lap);
            let y64 = yc as f64;
            sum_y += y64;
            sum_y_sq += y64 * y64;
            let l64 = lap as f64;
            sum_lap_sq += l64 * l64;
        }
    }

    let n = count as f64;
    let mean_y = sum_y / n;
    let var_y = (sum_y_sq / n - mean_y * mean_y).max(0.0);
    let std_y = var_y.sqrt() as f32;
    let rms_lap = (sum_lap_sq / n).sqrt() as f32;

    laps.sort_by(|a, b| a.total_cmp(b));
    let p90_idx = ((laps.len() - 1) * 90) / 100;
    let p90_lap = laps[p90_idx];

    // Normalize robust Laplacian energy by local contrast (with noise floor) and damp flat regions.
    let contrast_gate = std_y / (std_y + 0.02);
    let sigma_lap = ((0.60 * p90_lap + 0.40 * rms_lap) / (std_y + 0.05)) * contrast_gate;
    if !sigma_lap.is_finite() || sigma_lap <= 0.0 {
        return 0.0;
    }
    let score = 100.0 * (1.0 - (-SHARPNESS_K * sigma_lap).exp());
    if score.is_finite() {
        (score.clamp(0.0, 100.0) * 10.0).round() / 10.0
    } else {
        0.0
    }
}

/// Runs read-only portrait eye-sharpness and blink analysis on `img` (`<= 1600 px`, `A79`).
pub fn analyze_portrait_quality(
    img: &WorkingImage,
    photo_id: &str,
) -> Result<PhotoQualityReport, FsError> {
    if img.width == 0 || img.height == 0 || img.data.is_empty() {
        return Err(FsError::new(
            FsErrorCode::UnsupportedImage,
            "cannot analyze quality on an empty image",
            None,
        ));
    }

    #[cfg(feature = "face-detect")]
    {
        let faces = super::faces::extract_faces(img)?;
        Ok(build_quality_report(img, photo_id, &faces))
    }
    #[cfg(not(feature = "face-detect"))]
    {
        let _ = photo_id;
        Err(FsError::new(
            FsErrorCode::DetectionUnavailable,
            "portrait quality analysis requires the face-detect feature",
            None,
        ))
    }
}

#[cfg(feature = "face-detect")]
pub(crate) fn build_quality_report(
    img: &WorkingImage,
    photo_id: &str,
    faces: &[super::faces::DetectedFace],
) -> PhotoQualityReport {
    use super::faces::{LEFT_EYE, RIGHT_EYE};

    let wf = (img.width as f32).max(1.0);
    let hf = (img.height as f32).max(1.0);
    let mut reports = Vec::with_capacity(faces.len());

    for (face_index, face) in faces.iter().enumerate() {
        if face.landmarks.len() < 468 {
            continue;
        }
        let lm = &face.landmarks;

        // MediaPipe 468 EAR indices (Design 011 §4.1):
        // Viewer-left eye: horizontal (33, 133), vertical (160, 144) & (158, 153)
        // Viewer-right eye: horizontal (362, 263), vertical (385, 380) & (387, 373)
        let ear_left = compute_ear(lm[33], lm[160], lm[158], lm[133], lm[153], lm[144]);
        let ear_right = compute_ear(lm[362], lm[385], lm[387], lm[263], lm[373], lm[380]);
        let ear = round4(ear_left.min(ear_right));
        let blink = classify_blink(ear);

        let face_cx = (0.5 * (face.box_px[0] + face.box_px[2]) / wf).clamp(0.0, 1.0);
        let face_cy = (0.5 * (face.box_px[1] + face.box_px[3]) / hf).clamp(0.0, 1.0);
        let fallback_center = [round4(face_cx), round4(face_cy)];

        let (left_center, left_box) = eye_center_and_box(lm, &RIGHT_EYE, wf, hf, fallback_center);
        let (right_center, right_box) = eye_center_and_box(lm, &LEFT_EYE, wf, hf, fallback_center);

        let sharp_left = eye_laplacian_sharpness(img, left_box);
        let sharp_right = eye_laplacian_sharpness(img, right_box);
        let (best_eye, sharpness) = if sharp_right > sharp_left {
            (right_center, sharp_right)
        } else {
            (left_center, sharp_left)
        };

        let bx0 = (face.box_px[0] / wf).clamp(0.0, 1.0);
        let by0 = (face.box_px[1] / hf).clamp(0.0, 1.0);
        let bx1 = (face.box_px[2] / wf).clamp(bx0, 1.0);
        let by1 = (face.box_px[3] / hf).clamp(by0, 1.0);

        reports.push(FaceQualityReport {
            face_index,
            bounds: DetectedMaskBounds {
                x: round4(bx0),
                y: round4(by0),
                width: round4((bx1 - bx0).max(0.001)),
                height: round4((by1 - by0).max(0.001)),
            },
            left_eye: left_center,
            right_eye: right_center,
            best_eye,
            ear,
            blink,
            sharpness,
        });
    }

    let face_count = reports.len();
    let any_closed = reports.iter().any(|f| f.blink == EyeBlinkState::Closed);
    let any_squinting = reports.iter().any(|f| f.blink == EyeBlinkState::Squinting);
    let best_face = reports.iter().max_by(|a, b| {
        a.sharpness.total_cmp(&b.sharpness).then_with(|| {
            let area_a = a.bounds.width * a.bounds.height;
            let area_b = b.bounds.width * b.bounds.height;
            area_a.total_cmp(&area_b)
        })
    });
    let best_sharpness = best_face.map_or(0.0, |f| f.sharpness);
    let primary_eye = best_face.map(|f| f.best_eye);

    PhotoQualityReport {
        photo_id: photo_id.to_owned(),
        face_count,
        any_closed,
        any_squinting,
        best_sharpness,
        primary_eye,
        faces: reports,
    }
}

#[cfg(feature = "face-detect")]
fn eye_center_and_box(
    landmarks: &[[f32; 2]],
    indices: &[usize; 16],
    wf: f32,
    hf: f32,
    fallback: [f32; 2],
) -> ([f32; 2], [f32; 4]) {
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut count = 0usize;

    for &idx in indices {
        let [x, y] = landmarks[idx];
        if !x.is_finite() || !y.is_finite() {
            continue;
        }
        sx += x;
        sy += y;
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
        count += 1;
    }

    if count == 0 {
        return (fallback, [0.0, 0.0, 0.0, 0.0]);
    }
    let cx = round4((sx / count as f32 / wf).clamp(0.0, 1.0));
    let cy = round4((sy / count as f32 / hf).clamp(0.0, 1.0));
    ([cx, cy], [min_x, min_y, max_x, max_y])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ear_classifies_open_squinting_and_closed_eyes() {
        // Horizontal span = 20 px
        let p1 = [10.0, 50.0];
        let p4 = [30.0, 50.0];

        // Open: vertical ~ 6.4 px -> EAR = 0.32
        let open_ear = compute_ear(
            p1,
            [16.0, 46.8],
            [24.0, 46.8],
            p4,
            [24.0, 53.2],
            [16.0, 53.2],
        );
        assert!((open_ear - 0.32).abs() < 1e-4, "{open_ear}");
        assert_eq!(classify_blink(open_ear), EyeBlinkState::Open);

        // Squinting: vertical ~ 4.0 px -> EAR = 0.20
        let squint_ear = compute_ear(
            p1,
            [16.0, 48.0],
            [24.0, 48.0],
            p4,
            [24.0, 52.0],
            [16.0, 52.0],
        );
        assert!((squint_ear - 0.20).abs() < 1e-4, "{squint_ear}");
        assert_eq!(classify_blink(squint_ear), EyeBlinkState::Squinting);

        // Closed: vertical ~ 2.0 px -> EAR = 0.10
        let closed_ear = compute_ear(
            p1,
            [16.0, 49.0],
            [24.0, 49.0],
            p4,
            [24.0, 51.0],
            [16.0, 51.0],
        );
        assert!((closed_ear - 0.10).abs() < 1e-4, "{closed_ear}");
        assert_eq!(classify_blink(closed_ear), EyeBlinkState::Closed);

        // Degenerate / NaN inputs never panic or produce NaN
        assert_eq!(
            compute_ear(p1, p1, p1, p1, p1, p1),
            0.0,
            "zero width yields 0.0"
        );
        assert_eq!(
            compute_ear([f32::NAN, 0.0], p1, p1, p4, p1, p1),
            0.0,
            "NaN yields 0.0"
        );
        assert_eq!(classify_blink(f32::NAN), EyeBlinkState::Closed);
    }

    fn box_blur_once(img: &WorkingImage) -> WorkingImage {
        let w = img.width as usize;
        let h = img.height as usize;
        let mut out = vec![[0.0f32; 3]; w * h];
        for y in 0..h {
            for x in 0..w {
                let mut sum = [0.0f32; 3];
                let mut n = 0.0f32;
                for dy in -1isize..=1 {
                    let ny = (y as isize + dy).clamp(0, h as isize - 1) as usize;
                    for dx in -1isize..=1 {
                        let nx = (x as isize + dx).clamp(0, w as isize - 1) as usize;
                        let p = img.data[ny * w + nx];
                        sum[0] += p[0];
                        sum[1] += p[1];
                        sum[2] += p[2];
                        n += 1.0;
                    }
                }
                out[y * w + x] = [sum[0] / n, sum[1] / n, sum[2] / n];
            }
        }
        WorkingImage {
            width: img.width,
            height: img.height,
            data: out,
            icc: None,
            was_gray: false,
        }
    }

    #[test]
    fn laplacian_sharpness_ranks_crisp_edge_above_blurred_and_flat() {
        let w = 64u32;
        let h = 64u32;
        let mut sharp_data = vec![[0.08, 0.08, 0.08]; (w * h) as usize];
        // Draw crisp synthetic iris ring + pupil + catchlight inside [16..48, 20..44].
        for y in 20..44 {
            for x in 16..48 {
                let dx = x as f32 - 32.0;
                let dy = y as f32 - 32.0;
                let r = dx.hypot(dy);
                let v = if r < 3.0 {
                    0.90 // bright specular catchlight
                } else if r < 6.0 {
                    0.02 // dark pupil
                } else if r < 11.0 {
                    0.22 // textured iris
                } else {
                    0.72 // bright sclera
                };
                sharp_data[(y * w + x) as usize] = [v, v, v];
            }
        }
        let sharp = WorkingImage {
            width: w,
            height: h,
            data: sharp_data,
            icc: None,
            was_gray: false,
        };
        let blurred = box_blur_once(&box_blur_once(&box_blur_once(&sharp)));
        let flat = WorkingImage {
            width: w,
            height: h,
            data: vec![[0.3, 0.3, 0.3]; (w * h) as usize],
            icc: None,
            was_gray: false,
        };

        let roi = [16.0, 20.0, 48.0, 44.0];
        let s_sharp = eye_laplacian_sharpness(&sharp, roi);
        let s_blur = eye_laplacian_sharpness(&blurred, roi);
        let s_flat = eye_laplacian_sharpness(&flat, roi);

        assert!(s_sharp.is_finite() && (0.0..=100.0).contains(&s_sharp));
        assert!(s_blur.is_finite() && (0.0..=100.0).contains(&s_blur));
        assert_eq!(s_flat, 0.0);
        assert!(
            s_sharp > s_blur + 10.0,
            "expected sharp ({s_sharp}) significantly higher than blurred ({s_blur})"
        );
        // Deterministic
        assert_eq!(s_sharp, eye_laplacian_sharpness(&sharp, roi));
    }

    #[test]
    fn edge_and_out_of_bounds_bboxes_never_panic_or_produce_nan() {
        let img = WorkingImage {
            width: 8,
            height: 8,
            data: vec![[0.5, 0.4, 0.3]; 64],
            icc: None,
            was_gray: false,
        };
        for bbox in [
            [0.0, 0.0, 0.0, 0.0],
            [-50.0, -50.0, 200.0, 200.0],
            [7.0, 7.0, 8.0, 8.0],
            [f32::NAN, 0.0, 4.0, 4.0],
            [f32::INFINITY, 0.0, 4.0, 4.0],
        ] {
            let s = eye_laplacian_sharpness(&img, bbox);
            assert!(
                s.is_finite() && (0.0..=100.0).contains(&s),
                "{bbox:?} -> {s}"
            );
        }
        let tiny = WorkingImage {
            width: 2,
            height: 2,
            data: vec![[0.5, 0.5, 0.5]; 4],
            icc: None,
            was_gray: false,
        };
        assert_eq!(eye_laplacian_sharpness(&tiny, [0.0, 0.0, 2.0, 2.0]), 0.0);
    }
}
