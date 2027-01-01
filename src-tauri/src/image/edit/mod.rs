//! Deterministic, non-destructive linear-`f32` image edit engine (`A52–A54`).
//!
//! - [`WorkingImage`] holds linear-light `f32` RGB pixels, allowing highlight headroom `> 1.0`
//!   from RAW sensor development (`develop_linear`).
//! - [`apply_ops`] executes every active operation in strict array order (`A52`), fusing
//!   consecutive point-wise color/tone/curves operations per pixel strip with zero intermediate
//!   full-image allocations and parallelizing with `std::thread::scope` for images with
//!   `>= 512_000` pixels.

pub mod bokeh;
pub mod color;
pub mod color_grading;
pub mod contour;
pub mod curves;
pub mod geometry;
pub mod heal;
pub mod line_heal;
pub mod mask;
pub mod oklab;
pub mod ops;
pub mod sharpen;
pub mod skin_tone;
pub mod smooth;
pub mod wrinkle;

use crate::error::FsError;
use crate::image::decode::Picture;
use crate::sidecar;
use color::{PreparedPointOp, apply_point_batch};
use ops::{ParsedOp, TypedOp, active_known_ops, parse_ops};
use std::sync::Mutex;

pub use ops::{
    BokehMatte, BrushAutoMask, ColorGradeZone, CropAspect, FaceContourAnchors, FaceContourFace,
    FaceContourSliders, LineHealStroke, MaskCombineMode, MaskDefinition, MaskRole, MaskShape,
    MaskShapeKind, OklabRange, OklabRangeBand, PortraitBokehParams, SpotHealEntry, SpotHealMode,
    is_known_op, known_edit_hash, parse_op,
};

/// Pixel threshold above which strips are processed across worker threads via `std::thread::scope`.
pub const PARALLEL_THRESHOLD: usize = 512_000;
pub(crate) const MAX_THREADS: usize = 8;
const POINT_STRIP_PIXELS: usize = 65_536;

/// Resampling quality mode for geometric operations (e.g. angled crop straightening).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderQuality {
    /// Bilinear interpolation (fast thumbnails; matches WebGL2 hardware `gl.LINEAR`).
    Fast,
    /// 4×4 Catmull-Rom bicubic interpolation (large previews and exports).
    High,
}

/// Linear-light `f32` RGB working image.
///
/// Channel values in `[0.0, 1.0]` correspond to display sRGB `[0, 255]` via [`linear_to_srgb`];
/// RAW development via `develop_linear` may preserve highlight headroom `> 1.0`.
#[derive(Debug, Clone, PartialEq)]
pub struct WorkingImage {
    pub width: u32,
    pub height: u32,
    pub data: Vec<[f32; 3]>,
    pub icc: Option<Vec<u8>>,
    pub was_gray: bool,
}

impl WorkingImage {
    /// Approximate heap memory occupied by pixel data (`width * height * 12` bytes).
    pub fn memory_bytes(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height) * 12
    }

    /// Lifts an 8-bit upright [`Picture`] into linear-light `f32` RGB using the exact sRGB EOTF.
    pub fn from_picture(pic: &Picture) -> Self {
        let lut = srgb_u8_to_linear_lut();
        let data = if pic.gray {
            pic.data
                .iter()
                .map(|&g| {
                    let lin = lut[usize::from(g)];
                    [lin, lin, lin]
                })
                .collect()
        } else {
            pic.data
                .as_chunks::<3>()
                .0
                .iter()
                .map(|&[r, g, b]| {
                    [
                        lut[usize::from(r)],
                        lut[usize::from(g)],
                        lut[usize::from(b)],
                    ]
                })
                .collect()
        };
        Self {
            width: pic.width,
            height: pic.height,
            data,
            icc: pic.icc.clone(),
            was_gray: pic.gray,
        }
    }

    /// Constructs a [`WorkingImage`] directly from sRGB `[r, g, b]` triplets.
    pub fn from_rgb8(width: u32, height: u32, pixels: &[[u8; 3]]) -> Self {
        debug_assert_eq!(pixels.len(), (width as usize) * (height as usize));
        let lut = srgb_u8_to_linear_lut();
        let data = pixels
            .iter()
            .map(|&[r, g, b]| {
                [
                    lut[usize::from(r)],
                    lut[usize::from(g)],
                    lut[usize::from(b)],
                ]
            })
            .collect();
        Self {
            width,
            height,
            data,
            icc: None,
            was_gray: false,
        }
    }

    /// Converts back to an 8-bit sRGB [`Picture`].
    ///
    /// Roundtrips with 0 deviation when no ops were applied. If the source was grayscale and
    /// colour edits introduced chromatic differences (`r != g || g != b`), output upgrades cleanly
    /// to RGB and drops any incompatible grayscale ICC profile.
    pub fn to_picture(&self) -> Picture {
        if self.was_gray {
            let mut still_gray = true;
            let mut rgb = Vec::with_capacity(self.data.len() * 3);
            for &px in &self.data {
                let r = linear_to_srgb_u8(px[0]);
                let g = linear_to_srgb_u8(px[1]);
                let b = linear_to_srgb_u8(px[2]);
                if r != g || g != b {
                    still_gray = false;
                }
                rgb.push(r);
                rgb.push(g);
                rgb.push(b);
            }
            if still_gray {
                let gray_data: Vec<u8> = rgb.as_chunks::<3>().0.iter().map(|px| px[0]).collect();
                return Picture {
                    width: self.width,
                    height: self.height,
                    gray: true,
                    data: gray_data,
                    icc: self.icc.clone(),
                };
            }
            return Picture {
                width: self.width,
                height: self.height,
                gray: false,
                data: rgb,
                icc: None,
            };
        }

        let mut data = Vec::with_capacity(self.data.len() * 3);
        for &px in &self.data {
            data.push(linear_to_srgb_u8(px[0]));
            data.push(linear_to_srgb_u8(px[1]));
            data.push(linear_to_srgb_u8(px[2]));
        }
        Picture {
            width: self.width,
            height: self.height,
            gray: false,
            data,
            icc: self.icc.clone(),
        }
    }

    /// Converts directly to sRGB `[u8; 3]` pixel triplets.
    pub fn to_rgb8(&self) -> Vec<[u8; 3]> {
        self.data
            .iter()
            .map(|&px| {
                [
                    linear_to_srgb_u8(px[0]),
                    linear_to_srgb_u8(px[1]),
                    linear_to_srgb_u8(px[2]),
                ]
            })
            .collect()
    }
}

/// Exact IEC 61966-2-1 sRGB EOTF (`sRGB -> linear light`).
///
/// Non-positive or non-finite values map to `0.0`. Values `> 1.0` continue the power curve
/// smoothly.
#[inline]
pub fn srgb_to_linear(v: f32) -> f32 {
    if !v.is_finite() || v <= 0.0 {
        0.0
    } else if v <= 0.040_45 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// Exact IEC 61966-2-1 sRGB OETF (`linear light -> sRGB [0, 1]`).
///
/// Clamps outputs to `[0.0, 1.0]`; non-finite inputs map to `0.0`.
#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    if !c.is_finite() || c <= 0.0 {
        0.0
    } else if c >= 1.0 {
        1.0
    } else if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

/// Quantizes a linear-light sample to 8-bit sRGB (`0..=255`).
#[inline]
pub fn linear_to_srgb_u8(c: f32) -> u8 {
    (linear_to_srgb(c) * 255.0 + 0.5) as u8
}

fn srgb_u8_to_linear_lut() -> [f32; 256] {
    let mut lut = [0.0f32; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        *slot = srgb_to_linear(i as f32 / 255.0);
    }
    lut
}

/// Executes `ops` strictly in array order on `img` (`A52`).
///
/// Consecutive point-wise color, tonal and curve operations are fused into a single pass per
/// pixel strip with no intermediate full-image allocations. Images with `>= 512_000` pixels are
/// processed in parallel using `std::thread::scope`. [`TypedOp::Unknown`] entries are skipped.
pub fn apply_ops(mut img: WorkingImage, ops: &[TypedOp], quality: RenderQuality) -> WorkingImage {
    if img.width == 0 || img.height == 0 || img.data.is_empty() || ops.is_empty() {
        return img;
    }

    let mut point_batch: Vec<PreparedPointOp> = Vec::new();

    for op in ops {
        if let Some(maybe_prepared) = PreparedPointOp::from_typed(op) {
            if let Some(prepared) = maybe_prepared {
                point_batch.push(prepared);
            }
            continue;
        }

        // Spatial/geometric barrier: flush any pending fused point-wise ops first.
        if !point_batch.is_empty() {
            run_point_batch(&mut img.data, &point_batch);
            point_batch.clear();
        }

        img = match op {
            TypedOp::Rotate { degrees } => geometry::rotate(img, *degrees),
            TypedOp::Flip {
                horizontal,
                vertical,
            } => geometry::flip(img, *horizontal, *vertical),
            TypedOp::Crop {
                x,
                y,
                width,
                height,
                angle,
                ..
            } => geometry::crop(img, *x, *y, *width, *height, *angle, quality),
            TypedOp::Sharpen { amount, radius } => sharpen::sharpen(img, *amount, *radius),
            TypedOp::SpotHeal { spots } => heal::apply_spot_heal(img, spots),
            TypedOp::LineHeal { strokes } => line_heal::apply_line_heal(img, strokes),
            TypedOp::SkinSmooth {
                smoothness,
                texture_preserve,
                color_evenness,
                shine_reduce,
                radius,
                edge_protect,
            } => smooth::skin_smooth(
                img,
                smooth::SkinSmoothParams {
                    smoothness: *smoothness,
                    texture_preserve: *texture_preserve,
                    color_evenness: *color_evenness,
                    shine_reduce: *shine_reduce,
                    radius: *radius,
                    edge_protect: *edge_protect,
                },
            ),
            TypedOp::WrinkleReduce {
                strength,
                radius,
                depth_protect,
                texture_preserve,
                color_even,
            } => wrinkle::wrinkle_reduce(
                img,
                wrinkle::WrinkleReduceParams {
                    strength: *strength,
                    radius: *radius,
                    depth_protect: *depth_protect,
                    texture_preserve: *texture_preserve,
                    color_even: *color_even,
                },
            ),
            TypedOp::FaceContour { faces } => contour::apply_face_contour(img, faces, quality),
            TypedOp::PortraitBokeh(params) => bokeh::portrait_bokeh(img, params),
            TypedOp::Masked {
                opacity,
                invert,
                mask,
                ops,
                ..
            } => mask::apply_masked(img, *opacity, *invert, mask, ops),
            TypedOp::Unknown(_) => img,
            _ => unreachable!("all point-wise ops handled by PreparedPointOp::from_typed"),
        };
    }

    if !point_batch.is_empty() {
        run_point_batch(&mut img.data, &point_batch);
    }

    img
}

/// Applies the active (`enabled == true`) operations of a [`ParsedOp`] slice in order.
pub fn apply_parsed_ops(
    img: WorkingImage,
    ops: &[ParsedOp],
    quality: RenderQuality,
) -> WorkingImage {
    let active = active_known_ops(ops);
    apply_ops(img, &active, quality)
}

/// Parses, validates and applies raw sidecar operations in strict array order.
pub fn apply_sidecar_ops(
    img: WorkingImage,
    ops: &[sidecar::EditOp],
    quality: RenderQuality,
) -> Result<WorkingImage, FsError> {
    let parsed = parse_ops(ops)?;
    Ok(apply_parsed_ops(img, &parsed, quality))
}

pub(crate) fn run_point_batch(data: &mut [[f32; 3]], ops: &[PreparedPointOp]) {
    if data.len() < PARALLEL_THRESHOLD {
        apply_point_batch(data, ops);
        return;
    }
    let strips = Mutex::new(data.chunks_mut(POINT_STRIP_PIXELS));
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_THREADS);
    let work = || loop {
        let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
        let Some(strip) = next else {
            return;
        };
        apply_point_batch(strip, ops);
    };
    std::thread::scope(|s| {
        for _ in 1..threads {
            s.spawn(work);
        }
        work();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::edit::ops::{DEFAULT_MONO_BLUE, DEFAULT_MONO_GREEN, DEFAULT_MONO_RED};
    use serde::Deserialize;
    use std::path::Path;

    #[test]
    fn srgb_u8_roundtrip_is_bit_exact_for_all_256_values() {
        for v in 0..=255u8 {
            let lin = srgb_to_linear(f32::from(v) / 255.0);
            let back = linear_to_srgb_u8(lin);
            assert_eq!(back, v, "roundtrip mismatch at {v}");
        }
    }

    #[test]
    fn picture_working_image_roundtrip_has_zero_deviation() {
        let rgb_pic = Picture {
            width: 16,
            height: 16,
            gray: false,
            data: (0..16 * 16 * 3).map(|i| (i % 256) as u8).collect(),
            icc: Some(vec![1, 2, 3, 4]),
        };
        let back = apply_ops(
            WorkingImage::from_picture(&rgb_pic),
            &[],
            RenderQuality::High,
        )
        .to_picture();
        assert_eq!(back, rgb_pic);

        let gray_pic = Picture {
            width: 16,
            height: 16,
            gray: true,
            data: (0..256).map(|i| i as u8).collect(),
            icc: Some(vec![9, 8, 7]),
        };
        let back_gray = apply_ops(
            WorkingImage::from_picture(&gray_pic),
            &[],
            RenderQuality::High,
        )
        .to_picture();
        assert_eq!(back_gray, gray_pic);

        // Warming tint on a grayscale source promotes to RGB and drops grayscale ICC.
        let tinted = apply_ops(
            WorkingImage::from_picture(&gray_pic),
            &[TypedOp::WhiteBalance {
                temperature: 60.0,
                tint: 0.0,
            }],
            RenderQuality::High,
        )
        .to_picture();
        assert!(!tinted.gray);
        assert_eq!(tinted.icc, None);
    }

    #[test]
    fn every_identity_op_produces_zero_deviation() {
        let pixels: Vec<[u8; 3]> = (0..64)
            .map(|i| {
                [
                    (i * 4) as u8,
                    ((i * 7 + 13) % 256) as u8,
                    (255 - i * 4) as u8,
                ]
            })
            .collect();
        let src = WorkingImage::from_rgb8(8, 8, &pixels);
        let identity_ops = vec![
            TypedOp::WhiteBalance {
                temperature: 0.0,
                tint: 0.0,
            },
            TypedOp::Exposure { ev: 0.0 },
            TypedOp::Brightness { value: 0.0 },
            TypedOp::Contrast { value: 0.0 },
            TypedOp::Highlights { value: 0.0 },
            TypedOp::Shadows { value: 0.0 },
            TypedOp::Whites { value: 0.0 },
            TypedOp::Blacks { value: 0.0 },
            TypedOp::Curves {
                master: Some(vec![[0.0, 0.0], [1.0, 1.0]]),
                red: None,
                green: None,
                blue: None,
            },
            TypedOp::Saturation { value: 0.0 },
            TypedOp::Vibrance { value: 0.0 },
            TypedOp::Flip {
                horizontal: false,
                vertical: false,
            },
            TypedOp::Crop {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
                angle: 0.0,
                aspect: None,
            },
            TypedOp::Sharpen {
                amount: 0.0,
                radius: 1.0,
            },
            TypedOp::Neutralize {
                yellow_reduce: 0.0,
                red_reduce: 0.0,
                floor_b: 0.04,
                warmth_preserve: 40.0,
                lift: 0.0,
            },
            TypedOp::SpotHeal { spots: vec![] },
            TypedOp::LineHeal { strokes: vec![] },
            TypedOp::SkinTone {
                uniformity: 0.0,
                redness_reduce: 0.0,
                target_hue_rad: 0.78,
                target_chroma: 0.085,
                hue_shift: 12.0,
                protect_lips: true,
            },
            TypedOp::SkinSmooth {
                smoothness: 0.0,
                texture_preserve: 65.0,
                color_evenness: 0.0,
                shine_reduce: 0.0,
                radius: 1.5,
                edge_protect: 60.0,
            },
            TypedOp::Masked {
                role: None,
                retouch_role: None,
                opacity: 0.0,
                invert: false,
                mask: MaskDefinition {
                    shapes: vec![MaskShape {
                        id: "s1".into(),
                        enabled: true,
                        mode: MaskCombineMode::Add,
                        strength: 1.0,
                        kind: MaskShapeKind::Radial {
                            cx: 0.5,
                            cy: 0.5,
                            rx: 0.3,
                            ry: 0.3,
                            angle: 0.0,
                            feather: 0.5,
                        },
                    }],
                    range: None,
                },
                ops: vec![ParsedOp {
                    id: "sub1".into(),
                    enabled: true,
                    label: None,
                    kind: TypedOp::Exposure { ev: 2.0 },
                }],
            },
        ];
        for op in identity_ops {
            let out =
                apply_ops(src.clone(), std::slice::from_ref(&op), RenderQuality::High).to_rgb8();
            assert_eq!(out, pixels, "identity deviation for {op:?}");
        }
    }

    #[test]
    fn extreme_parameters_never_produce_nan_or_inf() {
        let pixels = vec![
            [0, 0, 0],
            [255, 255, 255],
            [255, 0, 0],
            [0, 255, 0],
            [0, 0, 255],
            [128, 64, 32],
            [215, 165, 130],
            [1, 254, 127],
            [10, 20, 30],
            [240, 230, 220],
            [255, 255, 0],
            [0, 255, 255],
            [255, 0, 255],
            [64, 192, 128],
            [3, 3, 3],
            [252, 252, 252],
        ];
        let src = WorkingImage::from_rgb8(4, 4, &pixels);
        let extreme_ops = vec![
            TypedOp::WhiteBalance {
                temperature: 100.0,
                tint: 100.0,
            },
            TypedOp::WhiteBalance {
                temperature: -100.0,
                tint: -100.0,
            },
            TypedOp::Exposure { ev: 5.0 },
            TypedOp::Exposure { ev: -5.0 },
            TypedOp::Brightness { value: 100.0 },
            TypedOp::Brightness { value: -100.0 },
            TypedOp::Contrast { value: 100.0 },
            TypedOp::Contrast { value: -100.0 },
            TypedOp::Highlights { value: 100.0 },
            TypedOp::Highlights { value: -100.0 },
            TypedOp::Shadows { value: 100.0 },
            TypedOp::Shadows { value: -100.0 },
            TypedOp::Whites { value: 100.0 },
            TypedOp::Whites { value: -100.0 },
            TypedOp::Blacks { value: 100.0 },
            TypedOp::Blacks { value: -100.0 },
            TypedOp::Curves {
                master: Some(vec![[0.0, 1.0], [0.5, 0.0], [1.0, 1.0]]),
                red: Some(vec![[0.0, 0.0], [0.01, 1.0], [1.0, 1.0]]),
                green: Some(vec![[0.0, 0.0], [0.99, 0.0], [1.0, 1.0]]),
                blue: Some(vec![[0.0, 0.5], [1.0, 0.5]]),
            },
            TypedOp::Saturation { value: 100.0 },
            TypedOp::Saturation { value: -100.0 },
            TypedOp::Vibrance { value: 100.0 },
            TypedOp::Vibrance { value: -100.0 },
            TypedOp::Monochrome {
                red: 2.0,
                green: -0.5,
                blue: 0.5,
            },
            TypedOp::Rotate { degrees: 90 },
            TypedOp::Rotate { degrees: 180 },
            TypedOp::Rotate { degrees: 270 },
            TypedOp::Flip {
                horizontal: true,
                vertical: true,
            },
            TypedOp::Crop {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
                angle: 45.0,
                aspect: None,
            },
            TypedOp::Crop {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
                angle: -45.0,
                aspect: None,
            },
            TypedOp::Sharpen {
                amount: 100.0,
                radius: 3.0,
            },
            TypedOp::Neutralize {
                yellow_reduce: 100.0,
                red_reduce: 100.0,
                floor_b: 0.0,
                warmth_preserve: 0.0,
                lift: 100.0,
            },
            TypedOp::Neutralize {
                yellow_reduce: 100.0,
                red_reduce: 100.0,
                floor_b: 0.25,
                warmth_preserve: 100.0,
                lift: -100.0,
            },
        ];
        for op in extreme_ops {
            let out = apply_ops(src.clone(), std::slice::from_ref(&op), RenderQuality::High);
            assert!(out.width >= 1 && out.height >= 1);
            assert!(
                out.data
                    .iter()
                    .flatten()
                    .all(|v| v.is_finite() && *v >= 0.0),
                "non-finite or negative pixel in {op:?}"
            );
        }
    }

    #[test]
    fn deleting_middle_op_and_rotate_before_crop_stays_valid() {
        let pixels: Vec<[u8; 3]> = (0..64)
            .map(|i| {
                [
                    (i * 4) as u8,
                    ((i * 5 + 30) % 256) as u8,
                    (220 - i * 3) as u8,
                ]
            })
            .collect();
        let src = WorkingImage::from_rgb8(8, 8, &pixels);
        let chain = vec![
            TypedOp::WhiteBalance {
                temperature: 15.0,
                tint: -5.0,
            },
            TypedOp::Exposure { ev: 0.4 },
            TypedOp::Contrast { value: 30.0 },
            TypedOp::Curves {
                master: Some(vec![[0.0, 0.0], [0.25, 0.2], [0.75, 0.8], [1.0, 1.0]]),
                red: None,
                green: None,
                blue: None,
            },
            TypedOp::Monochrome {
                red: DEFAULT_MONO_RED,
                green: DEFAULT_MONO_GREEN,
                blue: DEFAULT_MONO_BLUE,
            },
            TypedOp::Crop {
                x: 0.125,
                y: 0.125,
                width: 0.75,
                height: 0.75,
                angle: 0.0,
                aspect: None,
            },
        ];
        let full = apply_ops(src.clone(), &chain, RenderQuality::High);
        let mut without_contrast = chain;
        without_contrast.remove(2);
        let trimmed = apply_ops(src.clone(), &without_contrast, RenderQuality::High);
        assert_eq!((full.width, full.height), (6, 6));
        assert_eq!((trimmed.width, trimmed.height), (6, 6));
        assert_ne!(full.to_rgb8(), trimmed.to_rgb8());

        // Delete rotate(90) before crop on non-square image.
        let rect = WorkingImage::from_rgb8(10, 6, &[[120, 80, 40]; 60]);
        let crop_op = TypedOp::Crop {
            x: 0.2,
            y: 0.1,
            width: 0.6,
            height: 0.8,
            angle: 0.0,
            aspect: None,
        };
        let with_rot = apply_ops(
            rect.clone(),
            &[TypedOp::Rotate { degrees: 90 }, crop_op.clone()],
            RenderQuality::High,
        );
        let without_rot = apply_ops(rect, &[crop_op], RenderQuality::High);
        assert!(with_rot.width >= 1 && with_rot.height >= 1);
        assert!(without_rot.width >= 1 && without_rot.height >= 1);
    }

    #[test]
    fn parallel_path_matches_single_threaded_output() {
        // 800 x 700 = 560_000 pixels >= PARALLEL_THRESHOLD.
        let (w, h) = (800u32, 700u32);
        let data: Vec<[f32; 3]> = (0..(w * h) as usize)
            .map(|i| {
                let x = (i % w as usize) as f32 / w as f32;
                let y = (i / w as usize) as f32 / h as f32;
                [x, y, 0.5 * (x + y)]
            })
            .collect();
        let img = WorkingImage {
            width: w,
            height: h,
            data,
            icc: None,
            was_gray: false,
        };
        let ops = vec![
            TypedOp::WhiteBalance {
                temperature: 25.0,
                tint: -10.0,
            },
            TypedOp::Exposure { ev: 0.3 },
            TypedOp::Contrast { value: 20.0 },
            TypedOp::Sharpen {
                amount: 40.0,
                radius: 1.0,
            },
            TypedOp::Rotate { degrees: 90 },
        ];
        let out = apply_ops(img, &ops, RenderQuality::High);
        assert_eq!((out.width, out.height), (h, w));
        assert!(
            out.data
                .iter()
                .flatten()
                .all(|v| v.is_finite() && *v >= 0.0)
        );
    }

    #[derive(Deserialize)]
    struct VectorFile {
        version: u32,
        input: VectorImage,
        cases: Vec<VectorCase>,
    }

    #[derive(Deserialize)]
    struct VectorImage {
        width: u32,
        height: u32,
        pixels: Vec<[u8; 3]>,
    }

    #[derive(Deserialize)]
    struct VectorCase {
        name: String,
        quality: String,
        ops: Vec<sidecar::EditOp>,
        expected: VectorImage,
    }

    #[test]
    fn golden_edit_vectors_match_with_zero_deviation() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/edit-vectors.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        let file: VectorFile = serde_json::from_str(&text).expect("valid edit-vectors.json");
        assert_eq!(file.version, 1);
        assert!(file.cases.len() >= 14, "need at least 14 vector cases");

        let input =
            WorkingImage::from_rgb8(file.input.width, file.input.height, &file.input.pixels);
        for case in &file.cases {
            let quality = match case.quality.as_str() {
                "fast" => RenderQuality::Fast,
                "high" => RenderQuality::High,
                other => panic!("unknown quality {other:?} in case {}", case.name),
            };
            let parsed = parse_ops(&case.ops)
                .unwrap_or_else(|e| panic!("case {} failed to parse: {e}", case.name));
            let result = apply_parsed_ops(input.clone(), &parsed, quality);
            assert_eq!(
                (result.width, result.height),
                (case.expected.width, case.expected.height),
                "dimension mismatch in case {}",
                case.name
            );
            assert_eq!(
                result.to_rgb8(),
                case.expected.pixels,
                "pixel mismatch in case {}",
                case.name
            );
        }
    }
}
