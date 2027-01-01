//! Pure-Rust deterministic text watermark renderer (`A41`, `A87`, Design 011 §2).
//!
//! Zero C/C++ dependencies, zero external binaries, zero system font requirements: embeds a
//! compact 5×7 bitmap glyph set covering printable ASCII plus German umlauts and common studio
//! typography (`ÄÖÜäöüß©·–—`), rendered with bilinear anti-aliasing and a soft contrast drop
//! shadow directly onto temporary export / proofing [`WorkingImage`] buffers. Originals and
//! sidecars are never touched.

use crate::error::{FsError, FsErrorCode};
use crate::image::edit::WorkingImage;
use crate::model::{WatermarkPosition, WatermarkSpec};

pub const MAX_WATERMARK_TEXT_LEN: usize = 80;
pub const MIN_WATERMARK_OPACITY: f32 = 5.0;
pub const MAX_WATERMARK_OPACITY: f32 = 100.0;
pub const MIN_WATERMARK_SCALE: f32 = 0.5;
pub const MAX_WATERMARK_SCALE: f32 = 2.0;

const GLYPH_W: usize = 5;
const GLYPH_H: usize = 7;
const GLYPH_ADVANCE: f32 = 6.0;

/// Validates a [`WatermarkSpec`] and returns its trimmed text.
pub fn validate_watermark(spec: &WatermarkSpec) -> Result<String, FsError> {
    let bad = |msg: &str| FsError::new(FsErrorCode::InvalidSettings, msg, None);
    let trimmed = spec.text.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_WATERMARK_TEXT_LEN
        || trimmed.chars().any(char::is_control)
    {
        return Err(bad(
            "watermark text must be 1..=80 printable characters without control characters",
        ));
    }
    if !spec.opacity.is_finite()
        || !(MIN_WATERMARK_OPACITY..=MAX_WATERMARK_OPACITY).contains(&spec.opacity)
    {
        return Err(bad("watermark opacity must be between 5 and 100"));
    }
    if !spec.scale.is_finite() || !(MIN_WATERMARK_SCALE..=MAX_WATERMARK_SCALE).contains(&spec.scale)
    {
        return Err(bad("watermark scale must be between 0.5 and 2.0"));
    }
    Ok(trimmed.to_owned())
}

/// Applies `spec` directly onto `img` in linear-light `f32` RGB.
/// Safe for arbitrarily small images (including `1×1` and `32×32`) — never panics or writes out
/// of bounds.
pub fn apply_watermark(img: &mut WorkingImage, spec: &WatermarkSpec) {
    let text = spec.text.trim();
    if text.is_empty() || img.width < 4 || img.height < 4 || img.data.is_empty() {
        return;
    }
    let glyphs: Vec<[u8; GLYPH_H]> = text
        .chars()
        .take(MAX_WATERMARK_TEXT_LEN)
        .map(glyph_5x7)
        .collect();
    if glyphs.is_empty() {
        return;
    }

    let w = img.width as usize;
    let h = img.height as usize;
    let short_side = w.min(h) as f32;
    let scale = spec.scale.clamp(MIN_WATERMARK_SCALE, MAX_WATERMARK_SCALE);
    let base_opacity = (spec
        .opacity
        .clamp(MIN_WATERMARK_OPACITY, MAX_WATERMARK_OPACITY)
        / 100.0)
        .clamp(0.05, 1.0);

    // Compute glyph pixel height proportionally to the short side, clamped to fit the frame.
    let target_h = (short_side * 0.042 * scale).clamp(5.0, (h as f32 * 0.35).max(5.0));
    let mut px_scale = target_h / GLYPH_H as f32;
    let raw_units_w = (glyphs.len() as f32) * GLYPH_ADVANCE - 1.0;
    let max_text_w = (w as f32 * 0.88).max(4.0);
    if raw_units_w * px_scale > max_text_w {
        px_scale = (max_text_w / raw_units_w).max(0.5);
    }

    let text_w = raw_units_w * px_scale;
    let text_h = GLYPH_H as f32 * px_scale;
    let pad = (short_side * 0.032).clamp(2.0, 64.0);

    match spec.position {
        WatermarkPosition::BottomRight => {
            let x0 = (w as f32 - pad - text_w).max(1.0);
            let y0 = (h as f32 - pad - text_h).max(1.0);
            draw_run(img, &glyphs, x0, y0, px_scale, base_opacity);
        }
        WatermarkPosition::BottomLeft => {
            let x0 = pad.min((w as f32 - text_w).max(1.0));
            let y0 = (h as f32 - pad - text_h).max(1.0);
            draw_run(img, &glyphs, x0, y0, px_scale, base_opacity);
        }
        WatermarkPosition::Center => {
            let x0 = ((w as f32 - text_w) * 0.5).max(0.0);
            let y0 = ((h as f32 - text_h) * 0.5).max(0.0);
            draw_run(img, &glyphs, x0, y0, px_scale, base_opacity);
        }
        WatermarkPosition::Tiled => {
            let tile_opacity = (base_opacity * 0.55).clamp(0.04, 0.75);
            let step_x = (text_w + (w as f32 * 0.14).max(text_h * 1.6)).max(text_w + 4.0);
            let step_y = (text_h * 4.2).max(h as f32 * 0.22).max(text_h + 4.0);
            let mut row = 0usize;
            let mut y = step_y * 0.35;
            while y < h as f32 - 1.0 && row < 32 {
                let offset_x = if row.is_multiple_of(2) {
                    pad
                } else {
                    pad + step_x * 0.45
                };
                let mut x = offset_x - step_x;
                let mut col = 0usize;
                while x < w as f32 && col < 32 {
                    if x + text_w > 0.0 {
                        draw_run(img, &glyphs, x, y, px_scale, tile_opacity);
                    }
                    x += step_x;
                    col += 1;
                }
                y += step_y;
                row += 1;
            }
        }
    }
}

fn draw_run(
    img: &mut WorkingImage,
    glyphs: &[[u8; GLYPH_H]],
    x0: f32,
    y0: f32,
    px_scale: f32,
    opacity: f32,
) {
    let w = img.width as usize;
    let h = img.height as usize;
    let total_w = ((glyphs.len() as f32) * GLYPH_ADVANCE - 1.0) * px_scale;
    let total_h = GLYPH_H as f32 * px_scale;
    let shadow_off = (px_scale * 0.45).clamp(0.75, 3.0);

    let min_x = (x0.floor() as isize - 1).clamp(0, w as isize) as usize;
    let min_y = (y0.floor() as isize - 1).clamp(0, h as isize) as usize;
    let max_x = ((x0 + total_w + shadow_off).ceil() as isize + 1).clamp(0, w as isize) as usize;
    let max_y = ((y0 + total_h + shadow_off).ceil() as isize + 1).clamp(0, h as isize) as usize;

    if min_x >= max_x || min_y >= max_y {
        return;
    }

    let inv_scale = 1.0 / px_scale;
    let shadow_strength = opacity * 0.60;
    let fg_linear = 0.92f32; // crisp sRGB ~245 in linear light

    for py in min_y..max_y {
        let row_base = py * w;
        let fy = (py as f32 + 0.5 - y0) * inv_scale;
        let fy_s = (py as f32 + 0.5 - y0 - shadow_off) * inv_scale;
        for px in min_x..max_x {
            let fx = (px as f32 + 0.5 - x0) * inv_scale;
            let fx_s = (px as f32 + 0.5 - x0 - shadow_off) * inv_scale;
            let cov_fg = sample_run(glyphs, fx, fy);
            let cov_sh = sample_run(glyphs, fx_s, fy_s);
            if cov_fg <= 1e-4 && cov_sh <= 1e-4 {
                continue;
            }
            let c = &mut img.data[row_base + px];
            // Soft dark shadow first for guaranteed legibility on bright skies/highlights.
            if cov_sh > 1e-4 {
                let a = (cov_sh * shadow_strength).clamp(0.0, 1.0);
                let keep = 1.0 - a;
                c[0] *= keep;
                c[1] *= keep;
                c[2] *= keep;
            }
            // Bright white glyph foreground on top.
            if cov_fg > 1e-4 {
                let a = (cov_fg * opacity).clamp(0.0, 1.0);
                c[0] += (fg_linear - c[0]) * a;
                c[1] += (fg_linear - c[1]) * a;
                c[2] += (fg_linear - c[2]) * a;
            }
        }
    }
}

/// Bilinearly samples the bitmap glyph strip at continuous glyph-grid coordinates `(gx, gy)`.
#[inline]
fn sample_run(glyphs: &[[u8; GLYPH_H]], gx: f32, gy: f32) -> f32 {
    if gy < -0.5 || gy > GLYPH_H as f32 - 0.5 {
        return 0.0;
    }
    let max_gx = (glyphs.len() as f32) * GLYPH_ADVANCE;
    if gx < -0.5 || gx > max_gx {
        return 0.0;
    }
    let fx = gx - 0.5;
    let fy = gy - 0.5;
    let ix0 = fx.floor() as isize;
    let iy0 = fy.floor() as isize;
    let tx = fx - ix0 as f32;
    let ty = fy - iy0 as f32;
    let s00 = sample_cell(glyphs, ix0, iy0);
    let s10 = sample_cell(glyphs, ix0 + 1, iy0);
    let s01 = sample_cell(glyphs, ix0, iy0 + 1);
    let s11 = sample_cell(glyphs, ix0 + 1, iy0 + 1);
    let top = s00 + (s10 - s00) * tx;
    let bot = s01 + (s11 - s01) * tx;
    let v = top + (bot - top) * ty;
    // Slight contrast curve keeps strokes crisp when scaled up.
    ((v - 0.15) / 0.70).clamp(0.0, 1.0)
}

#[inline]
fn sample_cell(glyphs: &[[u8; GLYPH_H]], ix: isize, iy: isize) -> f32 {
    if ix < 0 || iy < 0 || iy >= GLYPH_H as isize {
        return 0.0;
    }
    let adv = GLYPH_ADVANCE as usize;
    let ux = ix as usize;
    let g_idx = ux / adv;
    let col = ux % adv;
    if g_idx >= glyphs.len() || col >= GLYPH_W {
        return 0.0;
    }
    let bits = glyphs[g_idx][iy as usize];
    if (bits >> (GLYPH_W - 1 - col)) & 1 == 1 {
        1.0
    } else {
        0.0
    }
}

/// Embedded clean 5×7 pixel font covering printable ASCII `0x20..=0x7E` plus `ÄÖÜäöüß©·–—`.
fn glyph_5x7(ch: char) -> [u8; GLYPH_H] {
    match ch {
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        '!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        '"' => [0x0A, 0x0A, 0x00, 0x00, 0x00, 0x00, 0x00],
        '#' => [0x0A, 0x1F, 0x0A, 0x0A, 0x1F, 0x0A, 0x00],
        '$' => [0x04, 0x0F, 0x14, 0x0E, 0x05, 0x1E, 0x04],
        '%' => [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
        '&' => [0x0C, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0D],
        '\'' => [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
        '(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        ')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        '*' => [0x00, 0x0A, 0x04, 0x1F, 0x04, 0x0A, 0x00],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x08],
        '-' | '–' | '—' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
        '/' => [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        ':' => [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
        ';' => [0x00, 0x06, 0x06, 0x00, 0x06, 0x04, 0x08],
        '<' => [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
        '=' => [0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00],
        '>' => [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
        '?' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
        '@' => [0x0E, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0E],
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        '\\' => [0x10, 0x10, 0x08, 0x04, 0x02, 0x01, 0x01],
        ']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        '^' => [0x04, 0x0A, 0x11, 0x00, 0x00, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        '`' => [0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
        'a' => [0x00, 0x00, 0x0E, 0x01, 0x0F, 0x11, 0x0F],
        'b' => [0x10, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x1E],
        'c' => [0x00, 0x00, 0x0E, 0x10, 0x10, 0x11, 0x0E],
        'd' => [0x01, 0x01, 0x0F, 0x11, 0x11, 0x11, 0x0F],
        'e' => [0x00, 0x00, 0x0E, 0x11, 0x1F, 0x10, 0x0E],
        'f' => [0x06, 0x08, 0x1E, 0x08, 0x08, 0x08, 0x08],
        'g' => [0x00, 0x00, 0x0F, 0x11, 0x0F, 0x01, 0x0E],
        'h' => [0x10, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x11],
        'i' => [0x04, 0x00, 0x0C, 0x04, 0x04, 0x04, 0x0E],
        'j' => [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0C],
        'k' => [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
        'l' => [0x0C, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'm' => [0x00, 0x00, 0x1A, 0x15, 0x15, 0x11, 0x11],
        'n' => [0x00, 0x00, 0x1E, 0x11, 0x11, 0x11, 0x11],
        'o' => [0x00, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E],
        'p' => [0x00, 0x00, 0x1E, 0x11, 0x1E, 0x10, 0x10],
        'q' => [0x00, 0x00, 0x0F, 0x11, 0x0F, 0x01, 0x01],
        'r' => [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
        's' => [0x00, 0x00, 0x0F, 0x10, 0x0E, 0x01, 0x1E],
        't' => [0x08, 0x08, 0x1E, 0x08, 0x08, 0x09, 0x06],
        'u' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0D],
        'v' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'w' => [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0A],
        'x' => [0x00, 0x00, 0x11, 0x0A, 0x04, 0x0A, 0x11],
        'y' => [0x00, 0x00, 0x11, 0x11, 0x0F, 0x01, 0x0E],
        'z' => [0x00, 0x00, 0x1F, 0x02, 0x04, 0x08, 0x1F],
        '{' => [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
        '|' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        '}' => [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
        '~' => [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
        // German umlauts & common watermark symbols
        'Ä' => [0x0A, 0x00, 0x0E, 0x11, 0x1F, 0x11, 0x11],
        'Ö' => [0x0A, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E],
        'Ü' => [0x0A, 0x00, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'ä' => [0x0A, 0x00, 0x0E, 0x01, 0x0F, 0x11, 0x0F],
        'ö' => [0x0A, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E],
        'ü' => [0x0A, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0D],
        'ß' => [0x0C, 0x12, 0x14, 0x12, 0x11, 0x12, 0x1C],
        '©' => [0x0E, 0x11, 0x17, 0x14, 0x17, 0x11, 0x0E],
        '·' => [0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00],
        _ => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dark_image(w: u32, h: u32) -> WorkingImage {
        WorkingImage {
            width: w,
            height: h,
            data: vec![[0.08, 0.08, 0.08]; (w * h) as usize],
            icc: None,
            was_gray: false,
        }
    }

    #[test]
    fn renders_ascii_and_umlauts_across_all_positions_deterministically() {
        for pos in [
            WatermarkPosition::BottomRight,
            WatermarkPosition::BottomLeft,
            WatermarkPosition::Center,
            WatermarkPosition::Tiled,
        ] {
            let spec = WatermarkSpec {
                text: "© Studio ÄÖÜäöüß · 2026 – Proof".into(),
                position: pos,
                opacity: 70.0,
                scale: 1.0,
            };
            validate_watermark(&spec).unwrap();
            let mut a = dark_image(320, 200);
            let mut b = dark_image(320, 200);
            apply_watermark(&mut a, &spec);
            apply_watermark(&mut b, &spec);
            assert_eq!(a.data, b.data, "deterministic render for {pos:?}");
            let changed = a.data.iter().filter(|px| px[0] > 0.15).count();
            assert!(changed > 20, "watermark painted visible pixels for {pos:?}");
        }
    }

    #[test]
    fn safe_on_tiny_32x32_images_and_rejects_invalid_specs() {
        for pos in [
            WatermarkPosition::BottomRight,
            WatermarkPosition::BottomLeft,
            WatermarkPosition::Center,
            WatermarkPosition::Tiled,
        ] {
            let mut tiny = dark_image(32, 32);
            apply_watermark(
                &mut tiny,
                &WatermarkSpec {
                    text: "Very Long Studio Name © 2026".into(),
                    position: pos,
                    opacity: 80.0,
                    scale: 2.0,
                },
            );
            assert!(tiny.data.iter().all(|px| px.iter().all(|v| v.is_finite())));
        }

        let bad_empty = WatermarkSpec {
            text: "   ".into(),
            position: WatermarkPosition::BottomRight,
            opacity: 50.0,
            scale: 1.0,
        };
        assert_eq!(
            validate_watermark(&bad_empty).unwrap_err().code,
            FsErrorCode::InvalidSettings
        );
        let bad_opacity = WatermarkSpec {
            text: "Studio".into(),
            position: WatermarkPosition::Center,
            opacity: 1.0,
            scale: 1.0,
        };
        assert_eq!(
            validate_watermark(&bad_opacity).unwrap_err().code,
            FsErrorCode::InvalidSettings
        );
    }
}
