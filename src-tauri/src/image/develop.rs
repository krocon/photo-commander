//! The sensor data of a camera raw as a picture (A42): for the sharp large view, when the JPEG
//! inside the raw is much smaller than the sensor.
//!
//! No table of cameras and no taste of our own: how the light of this photo has to look is
//! learned from the JPEG the camera put into the same file. A colour matrix and a tone curve are
//! fitted to a small version of both, then every pixel goes through them. So the picture keeps
//! its colours when the sharp version replaces the embedded one. What the camera does in single
//! places only (noise reduction, lens correction, local contrast) is not repeated.

use super::decode::{MAX_PIXELS, MAX_SIDE, Picture, fail};
use super::edit::{WorkingImage, color::smoothstep, geometry, srgb_to_linear};
use super::raw;
use super::render;
use crate::error::{FsError, FsErrorCode};
use craft_image_codecs::{ChannelLayout, Image};
use craft_raw::{Cfa, LensMetadata, RawData, RawImage, Rect};
use std::sync::Mutex;

/// Cells along the long side of the small versions that are compared.
const GRID: usize = 320;
/// The embedded picture does not have to be larger than this to learn from it.
pub const LOOK_SIDE: u32 = 4 * GRID as u32;
/// Rounds of fitting the matrix and the curve in turn.
const ROUNDS: usize = 6;
/// Nodes of the tone curve, evenly spaced over the square root of the light.
const NODES: usize = 129;
/// Rows a thread takes at a time.
const STRIP: usize = 64;
/// Rows and columns a pixel looks at in each direction.
const REACH: usize = 3;
const MAX_THREADS: usize = 8;

type Matrix = [[f32; 3]; 3];
type Rgb = [f32; 3];

/// Balanced camera colours to sRGB primaries, about right for any camera: where the photo has
/// too few colours to tell.
const USUAL: Matrix = [[1.6, -0.5, -0.1], [-0.2, 1.5, -0.3], [0.0, -0.5, 1.5]];
const USUAL_GRAY: Matrix = [[0.3, 0.6, 0.1]; 3];

/// What developing would give.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sensor {
    /// Upright.
    pub width: u32,
    pub height: u32,
    /// Estimate of the memory it takes, without the file (A17).
    pub need: u64,
}

fn limits() -> craft_raw::Limits {
    let mut limits = craft_raw::Limits::default();
    // three samples per pixel, and the borders around the picture
    limits.max_samples = MAX_PIXELS as usize * 4;
    limits
}

/// Reads the headers only, so the sensor data may be missing in `bytes`. `None`: a raw we cannot
/// develop, or one with too many pixels.
pub fn sensor(bytes: &[u8]) -> Option<Sensor> {
    let info = craft_raw::probe_info_with(bytes, &limits()).ok()?;
    let square = (info.pixel_aspect - 1.0).abs() < 0.01;
    if !square || !matches!((info.cpp, &info.cfa), (1, _) | (3, None)) {
        return None;
    }
    let picture = frame(info.active_area, info.crop, lens_frame(&info.lens_metadata));
    let (w, h) = (
        u32::try_from(picture.width).ok()?,
        u32::try_from(picture.height).ok()?,
    );
    let pixels = u64::from(w) * u64::from(h);
    if w.min(h) < 16 || w.max(h) > MAX_SIDE || pixels > MAX_PIXELS {
        return None;
    }
    let turn = raw::orientation(bytes).unwrap_or(1);
    let samples = info.width as u64 * info.height as u64 * info.cpp as u64;
    let turned = if turn == 1 { 1 } else { 2 };
    let (width, height) = if turn >= 5 { (h, w) } else { (w, h) };
    Some(Sensor {
        width,
        height,
        need: samples * if info.bits > 16 { 4 } else { 2 } + pixels * 3 * turned + (16 << 20),
    })
}

/// Does the sensor show more than an embedded JPEG of `width` × `height` (upright)? A JPEG of
/// another shape has bars or shows a cut-out: we could not tell which place is which.
pub fn is_worth_it(sensor: Sensor, (width, height): (u32, u32)) -> bool {
    let [w, h, sw, sh] = [width, height, sensor.width, sensor.height].map(f64::from);
    let same_shape = (sw * h / (sh * w) - 1.0).abs() < 0.02;
    same_shape && sw.max(sh) * 0.9 > w.max(h)
}

/// Sony names two frames of one size; the camera's JPEG shows the one the lens is centred on
/// (measured on an ILCE-7RM4: 32 columns further right).
fn lens_frame(lens: &LensMetadata) -> Option<Rect> {
    lens.sony.as_ref().map(|s| s.geometry.reference)
}

/// The part of the whole sensor that is the picture.
fn frame(active: Rect, crop: Rect, sony: Option<Rect>) -> Rect {
    let crop = sony
        .filter(|r| (r.width, r.height) == (crop.width, crop.height))
        .unwrap_or(crop)
        .clipped(active.width, active.height);
    if crop.width == 0 || crop.height == 0 {
        return active;
    }
    Rect::new(
        active.x + crop.x,
        active.y + crop.y,
        crop.width,
        crop.height,
    )
}

/// Develops the whole file `bytes` to look like `look`, the upright embedded JPEG; with a long
/// side of `side`, 0 for every pixel of the sensor.
pub fn develop(bytes: Vec<u8>, look: &Picture, side: u32) -> Result<Picture, FsError> {
    let broken = |e: String| fail(FsErrorCode::UnsupportedImage, e);
    let turn = raw::orientation(&bytes).unwrap_or(1);
    let mut raw = craft_raw::decode_with(&bytes, &limits()).map_err(|e| broken(e.to_string()))?;
    drop(bytes);
    if raw.linearization_table.is_some() && !raw.linearized {
        raw.apply_linearization();
    }
    let field = Field::new(&raw)?;
    let style = Style::fit(&field.small(), look, turn);
    let long = field.width.max(field.height);
    let half = field.bayer.is_some() && side != 0 && side as usize <= long / 2;
    let (w, h, data) = field.render(&style, look.gray, half);
    drop(raw);
    let layout = if look.gray {
        ChannelLayout::Gray
    } else {
        ChannelLayout::Rgb
    };
    let img = Image::from_u8(w as u32, h as u32, layout, data)
        .and_then(|img| img.oriented(turn))
        .map_err(|e| broken(e.to_string()))?;
    let (width, height) = img.dimensions();
    let picture = Picture {
        width,
        height,
        gray: look.gray,
        data: img.into_data(),
        icc: look.icc.clone(),
    };
    Ok(match side {
        0 => picture,
        _ => render::scale(&picture, side).into_owned(),
    })
}

/// Develops the raw sensor data into a linear-`f32` [`WorkingImage`] preserving highlight
/// headroom `> 1.0` for non-destructive editing (`A53`).
///
/// The fitted colour matrix and camera tone curve match [`develop`] on display-range tones
/// (`<= 1.0`), while sensor values exceeding the embedded JPEG's highlight clip knee or white-
/// balanced `1.0` are retained linearly above `1.0` so negative `exposure` and `highlights`
/// edits recover genuine RAW highlight detail.
pub fn develop_linear(bytes: Vec<u8>, look: &Picture, side: u32) -> Result<WorkingImage, FsError> {
    let broken = |e: String| fail(FsErrorCode::UnsupportedImage, e);
    let turn = raw::orientation(&bytes).unwrap_or(1);
    let mut raw = craft_raw::decode_with(&bytes, &limits()).map_err(|e| broken(e.to_string()))?;
    drop(bytes);
    if raw.linearization_table.is_some() && !raw.linearized {
        raw.apply_linearization();
    }
    let mut field = Field::new(&raw)?;
    // Fit the camera look against `[0, 1]` light cells identically to `develop()`.
    let style = Style::fit(&field.small(), look, turn);
    // Keep unclipped sensor headroom `> 1.0` for the full linear render pass.
    field.clip = false;
    let long = field.width.max(field.height);
    let half = field.bayer.is_some() && side != 0 && side as usize <= long / 2;
    let (w, h, data) = field.render_linear(&style, look.gray, half);
    drop(raw);
    let img = WorkingImage {
        width: w as u32,
        height: h as u32,
        data,
        icc: look.icc.clone(),
        was_gray: look.gray,
    };
    let upright = geometry::orient_exif(img, turn);
    Ok(match side {
        0 => upright,
        _ => geometry::scale(upright, side),
    })
}

/// Linear light of the scene in cells of equal size, as it lies on the sensor.
struct Small {
    width: usize,
    height: usize,
    cells: Vec<Rgb>,
}

/// The samples of the sensor, read as light: 0 = black, 1 = as bright as the sensor can tell,
/// white-balanced.
struct Field<'a> {
    raw: &'a RawImage,
    /// The picture inside the sensor.
    left: usize,
    top: usize,
    width: usize,
    height: usize,
    /// Where the red and the blue sample of a 2 × 2 cell lie, seen from the picture's corner.
    bayer: Option<[(usize, usize); 2]>,
    /// The filter seen from the picture's corner.
    cfa: Option<Cfa>,
    /// White balance, at least 1: what the sensor could not tell any more stays white.
    gain: Rgb,
    /// When `true` (`develop`), samples clamp to `1.0`; when `false` (`develop_linear`),
    /// unclipped sensor headroom above `1.0` is preserved.
    clip: bool,
}

impl<'a> Field<'a> {
    fn new(raw: &'a RawImage) -> Result<Self, FsError> {
        let odd = || fail(FsErrorCode::UnsupportedFormat, "an unknown sensor");
        let area = frame(raw.active_area, raw.crop, lens_frame(&raw.lens_metadata));
        let samples = raw.width * raw.height * raw.cpp;
        let inside = area.x + area.width <= raw.width && area.y + area.height <= raw.height;
        if !inside || raw.data.len() < samples || area.width < 16 || area.height < 16 {
            return Err(odd());
        }
        if !matches!((raw.cpp, &raw.cfa), (1, _) | (3, None)) {
            return Err(odd());
        }
        let cfa = raw.cfa.as_ref().map(|c| c.shifted(area.x, area.y));
        let bayer = cfa.as_ref().filter(|c| c.is_bayer()).and_then(|c| {
            let at = |colour| {
                let i = c.pattern.iter().position(|&p| p == colour)?;
                Some((i % 2, i / 2))
            };
            let (red, blue) = (at(0)?, at(2)?);
            // the greens touch at their corners
            (red.0 != blue.0 && red.1 != blue.1).then_some([red, blue])
        });
        Ok(Self {
            raw,
            left: area.x,
            top: area.y,
            width: area.width,
            height: area.height,
            bayer,
            cfa,
            gain: gains(raw),
            clip: true,
        })
    }

    /// Row `y` of the picture from column `x` on, light per sample. Outside of the picture's
    /// frame come the sensor's real neighbours, outside of the sensor mirrored ones; both keep
    /// the pattern of the filter.
    fn row(&self, y: isize, x: isize, out: &mut [f32]) {
        let raw = self.raw;
        let active = raw.active_area;
        let mirror = |v: isize, start: usize, len: usize| {
            let (v, len) = (v - start as isize, len as isize);
            let v = if v < 0 { -v } else { v };
            let v = if v >= len { 2 * (len - 1) - v } else { v };
            v.clamp(0, len - 1) as usize
        };
        let cpp = raw.cpp;
        let row = mirror(y + self.top as isize, active.y, active.height);
        let line = (active.y + row) * raw.width;
        // black level and scale repeat after a few columns
        let period = raw.black.repeat_cols.max(1) * self.cfa.as_ref().map_or(1, |c| c.width);
        let sites: Vec<(f32, f32)> = (0..period * cpp)
            .map(|i| {
                let (column, s) = (i / cpp, i % cpp);
                let colour = match &raw.cfa {
                    Some(c) => usize::from(c.color_at(active.x + column, active.y + row)),
                    None => s,
                };
                let black = raw.black.at(column, row, s, cpp)
                    - raw.black.delta_h.get(column).copied().unwrap_or(0.0);
                let range = (raw.white_at(s) - black).max(1e-6);
                (black, self.gain[colour.min(2)] / range)
            })
            .collect();
        let fill = |out: &mut [f32], get: &dyn Fn(usize) -> f32| {
            for (i, px) in out.chunks_exact_mut(cpp).enumerate() {
                let column = mirror(x + i as isize + self.left as isize, active.x, active.width);
                let shift = raw.black.delta_h.get(column).copied().unwrap_or(0.0);
                let at = (line + active.x + column) * cpp;
                for (s, v) in px.iter_mut().enumerate() {
                    let (black, scale) = sites[(column % period) * cpp + s];
                    let val = (get(at + s) - black - shift) * scale;
                    *v = if self.clip {
                        val.min(1.0)
                    } else {
                        val.max(0.0)
                    };
                }
            }
        };
        match &raw.data {
            RawData::U16(data) => {
                let start = x + self.left as isize - active.x as isize;
                let end = start + (out.len() / cpp) as isize;
                let plain = raw.black.delta_h.is_empty() && cpp == 1;
                if plain && start >= 0 && end <= active.width as isize {
                    // nearly every row: no mirror
                    let start = start as usize;
                    let from = line + active.x + start;
                    let samples = &data[from..from + out.len()];
                    for (i, (v, &s)) in out.iter_mut().zip(samples).enumerate() {
                        let (black, scale) = sites[(start + i) % period];
                        let val = (f32::from(s) - black) * scale;
                        *v = if self.clip {
                            val.min(1.0)
                        } else {
                            val.max(0.0)
                        };
                    }
                } else {
                    fill(out, &|i| f32::from(data[i]));
                }
            }
            RawData::F32(data) => fill(out, &|i| {
                let v = data[i];
                if v.is_finite() { v } else { 0.0 }
            }),
        }
    }

    fn colour(&self, x: usize, y: usize) -> usize {
        match &self.cfa {
            Some(c) => usize::from(c.pattern[y % c.height * c.width + x % c.width]).min(2),
            None => 0,
        }
    }

    /// Means over cells; a few rows of each are enough.
    fn small(&self) -> Small {
        let cell = (self.width.max(self.height) as f32 / GRID as f32).max(1.0);
        // at least one whole pattern of the filter in every cell
        let pattern = self.cfa.as_ref().map_or(1, |c| c.width.max(c.height));
        let cell = cell.max(pattern as f32);
        let width = ((self.width as f32 / cell) as usize).max(1);
        let height = ((self.height as f32 / cell) as usize).max(1);
        let mut sums = vec![[(0f32, 0u32); 3]; width * height];
        let mut line = vec![0f32; self.width * self.raw.cpp];
        let rows = cell as usize;
        let step = (rows / 8 / pattern).max(1) * pattern;
        for y in 0..self.height {
            if !(y / pattern * pattern).is_multiple_of(step) {
                continue;
            }
            let row = (y * height / self.height).min(height - 1);
            self.row(y as isize, 0, &mut line);
            for (x, px) in line.chunks_exact(self.raw.cpp).enumerate() {
                let sum = &mut sums[row * width + x * width / self.width];
                if let [r, g, b] = px {
                    for (s, v) in sum.iter_mut().zip([r, g, b]) {
                        *s = (s.0 + v, s.1 + 1);
                    }
                } else if self.cfa.is_some() {
                    let s = &mut sum[self.colour(x, y)];
                    *s = (s.0 + px[0], s.1 + 1);
                } else {
                    for s in sum {
                        *s = (s.0 + px[0], s.1 + 1);
                    }
                }
            }
        }
        let mean = |(sum, n): (f32, u32)| {
            if n == 0 {
                0.0
            } else {
                (sum / n as f32).max(0.0)
            }
        };
        Small {
            width,
            height,
            cells: sums.into_iter().map(|c| c.map(mean)).collect(),
        }
    }

    /// All pixels, or with `half` one for each 2 × 2 cell, through `style`.
    fn render(&self, style: &Style, gray: bool, half: bool) -> (usize, usize, Vec<u8>) {
        let (w, h) = if half {
            (self.width / 2, self.height / 2)
        } else {
            (self.width, self.height)
        };
        let ch = if gray { 1 } else { 3 };
        let mut data = vec![0u8; w * h * ch];
        let strips = Mutex::new(data.chunks_mut(STRIP * w * ch).enumerate());
        let threads = std::thread::available_parallelism().map_or(1, usize::from);
        let work = || {
            let mut light = Vec::new();
            loop {
                let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
                let Some((i, out)) = next else { return };
                let (top, rows) = (i * STRIP, out.len() / (w * ch));
                light.clear();
                light.resize(rows * w, [0f32; 3]);
                match (self.bayer, half) {
                    (Some(sites), true) => self.halved(sites, top, w, &mut light),
                    (Some(sites), false) => self.bayer(sites, top, &mut light),
                    _ if self.raw.cpp == 3 => self.plain(top, &mut light),
                    _ if self.cfa.is_none() => self.mono(top, &mut light),
                    _ => self.any_filter(top, &mut light),
                }
                style.apply(&light, ch, out);
            }
        };
        std::thread::scope(|s| {
            for _ in 1..threads.min(MAX_THREADS) {
                s.spawn(work);
            }
            work();
        });
        (w, h, data)
    }

    /// Demosaics every pixel (or 2 × 2 half-res) into linear `f32` RGB with highlight headroom
    /// `> 1.0` preserved (`A53`).
    fn render_linear(&self, style: &Style, gray: bool, half: bool) -> (usize, usize, Vec<Rgb>) {
        let (w, h) = if half {
            (self.width / 2, self.height / 2)
        } else {
            (self.width, self.height)
        };
        let mut data = vec![[0f32; 3]; w * h];
        let strips = Mutex::new(data.chunks_mut(STRIP * w).enumerate());
        let threads = std::thread::available_parallelism().map_or(1, usize::from);
        let work = || {
            let mut light = Vec::new();
            loop {
                let next = strips.lock().unwrap_or_else(|e| e.into_inner()).next();
                let Some((i, out)) = next else { return };
                let (top, rows) = (i * STRIP, out.len() / w);
                light.clear();
                light.resize(rows * w, [0f32; 3]);
                match (self.bayer, half) {
                    (Some(sites), true) => self.halved(sites, top, w, &mut light),
                    (Some(sites), false) => self.bayer(sites, top, &mut light),
                    _ if self.raw.cpp == 3 => self.plain(top, &mut light),
                    _ if self.cfa.is_none() => self.mono(top, &mut light),
                    _ => self.any_filter(top, &mut light),
                }
                style.apply_linear(&light, self.gain, gray, out);
            }
        };
        std::thread::scope(|s| {
            for _ in 1..threads.min(MAX_THREADS) {
                s.spawn(work);
            }
            work();
        });
        (w, h, data)
    }

    /// Three samples per pixel already.
    fn plain(&self, top: usize, out: &mut [Rgb]) {
        for (y, line) in out.chunks_exact_mut(self.width).enumerate() {
            self.row((top + y) as isize, 0, line.as_flattened_mut());
        }
    }

    /// A sensor without a colour filter.
    fn mono(&self, top: usize, out: &mut [Rgb]) {
        let mut row = vec![0f32; self.width];
        for (y, line) in out.chunks_exact_mut(self.width).enumerate() {
            self.row((top + y) as isize, 0, &mut row);
            for (px, &v) in line.iter_mut().zip(&row) {
                *px = [v; 3];
            }
        }
    }

    /// The rows around `top..top + rows`, `REACH` more on every side, and their width.
    fn window(&self, top: usize, rows: usize) -> (Vec<f32>, usize) {
        let width = self.width + 2 * REACH;
        let mut light = vec![0f32; width * (rows + 2 * REACH)];
        for (i, line) in light.chunks_exact_mut(width).enumerate() {
            let y = (top + i) as isize - REACH as isize;
            self.row(y, -(REACH as isize), line);
        }
        (light, width)
    }

    /// One pixel per 2 × 2 cell: each colour as it is in the middle of the cell.
    fn halved(&self, sites: [(usize, usize); 2], top: usize, w: usize, out: &mut [Rgb]) {
        let rows = out.len() / w;
        let (light, stride) = self.window(top * 2, rows * 2);
        let [red, blue] = sites;
        for (y, line) in out.chunks_exact_mut(w).enumerate() {
            for (x, px) in line.iter_mut().enumerate() {
                let corner = (y * 2 + REACH) * stride + x * 2 + REACH;
                // the nearest sample is half a pixel away, the next one one and a half
                let middle = |(sx, sy): (usize, usize)| {
                    let near = corner + sy * stride + sx;
                    let far_x = if sx == 0 { near + 2 } else { near - 2 };
                    let by_y = 2 * stride;
                    let far = |i: usize| if sy == 0 { i + by_y } else { i - by_y };
                    (light[near] * 9.0
                        + (light[far_x] + light[far(near)]) * 3.0
                        + light[far(far_x)])
                        / 16.0
                };
                let green = |(sx, sy): (usize, usize)| light[corner + sy * stride + (1 - sx)];
                *px = [middle(red), (green(red) + green(blue)) / 2.0, middle(blue)];
            }
        }
    }

    /// Every pixel of a Bayer sensor: green along the weaker change (Hamilton and Adams), then
    /// red and blue by their difference to green.
    fn bayer(&self, sites: [(usize, usize); 2], top: usize, out: &mut [Rgb]) {
        let w = self.width;
        let rows = out.len() / w;
        let (light, stride) = self.window(top, rows);
        let [red, _] = sites;
        let mut green = light.clone();
        let mut diff = vec![0f32; light.len()];
        for i in REACH - 1..rows + REACH + 1 {
            // the sample that is not green in this row starts at this column of the window
            let red_row = (top + i + REACH + red.1).is_multiple_of(2);
            let column = if red_row { red.0 } else { 1 - red.0 };
            let first = REACH - 1 + (REACH - 1 + REACH + column) % 2;
            let at = i * stride;
            for x in (first..w + REACH + 1).step_by(2) {
                let p = at + x;
                let c = light[p];
                let (l, r) = (light[p - 1], light[p + 1]);
                let (u, d) = (light[p - stride], light[p + stride]);
                let across = 2.0 * c - light[p - 2] - light[p + 2];
                let down = 2.0 * c - light[p - 2 * stride] - light[p + 2 * stride];
                let along_x = (l - r).abs() + across.abs() + 1e-5;
                let along_y = (u - d).abs() + down.abs() + 1e-5;
                let (wx, wy) = (along_y * along_y, along_x * along_x);
                let gx = (l + r) / 2.0 + across / 4.0;
                let gy = (u + d) / 2.0 + down / 4.0;
                let g = (gx * wx + gy * wy) / (wx + wy);
                // no brighter or darker than the greens around by more than half their distance
                let (low, high) = (l.min(r).min(u).min(d), l.max(r).max(u).max(d));
                let room = (high - low) / 2.0;
                let g = g.clamp(low - room, high + room);
                green[p] = g;
                diff[p] = c - g;
            }
        }
        for (y, line) in out.chunks_exact_mut(w).enumerate() {
            let i = y + REACH;
            let red_row = (top + y + red.1).is_multiple_of(2);
            let column = if red_row { red.0 } else { 1 - red.0 };
            let at = i * stride + REACH;
            for (x, px) in line.iter_mut().enumerate() {
                let p = at + x;
                let g = green[p];
                let (own, other) = if x % 2 == column {
                    let (u, d) = (p - stride, p + stride);
                    let corners = diff[u - 1] + diff[u + 1] + diff[d - 1] + diff[d + 1];
                    (light[p], g + corners / 4.0)
                } else {
                    (
                        g + (diff[p - 1] + diff[p + 1]) / 2.0,
                        g + (diff[p - stride] + diff[p + stride]) / 2.0,
                    )
                };
                *px = if red_row {
                    [own, g, other]
                } else {
                    [other, g, own]
                };
            }
        }
    }

    /// Any other filter (X-Trans): what is missing is the mean of the samples around, the
    /// nearer the heavier. Softer than for a Bayer sensor.
    fn any_filter(&self, top: usize, out: &mut [Rgb]) {
        let w = self.width;
        let rows = out.len() / w;
        let (light, stride) = self.window(top, rows);
        let Some(cfa) = &self.cfa else { return };
        let (pw, ph) = (cfa.width, cfa.height);
        // for each place in the pattern: offset, colour and weight of the samples around
        let around: Vec<Vec<(isize, usize, f32)>> = (0..pw * ph)
            .map(|site| {
                let reach = REACH as isize;
                let mut taps = Vec::new();
                let mut sums = [0f32; 3];
                for dy in -reach..=reach {
                    for dx in -reach..=reach {
                        let x = (site % pw + 16 * pw).wrapping_add_signed(dx);
                        let y = (site / pw + 16 * ph).wrapping_add_signed(dy);
                        let colour = self.colour(x, y);
                        let far = (dx * dx + dy * dy) as f32;
                        let own = self.colour(site % pw, site / pw) == colour;
                        if (own && far > 0.0) || far > 9.0 {
                            continue;
                        }
                        let weight = (-far / 2.0).exp();
                        sums[colour] += weight;
                        taps.push((dy * stride as isize + dx, colour, weight));
                    }
                }
                for t in &mut taps {
                    t.2 /= sums[t.1];
                }
                taps
            })
            .collect();
        for (y, line) in out.chunks_exact_mut(w).enumerate() {
            for (x, px) in line.iter_mut().enumerate() {
                let p = (y + REACH) * stride + x + REACH;
                for &(offset, colour, weight) in &around[(top + y) % ph * pw + x % pw] {
                    px[colour] += light[p.wrapping_add_signed(offset)] * weight;
                }
            }
        }
    }
}

/// The camera's white balance, its smallest value 1.
fn gains(raw: &RawImage) -> Rgb {
    let gains = raw.wb_multipliers.or_else(|| {
        let neutral = raw.color.as_shot_neutral?;
        Some(neutral.map(|n| (1.0 / n) as f32))
    });
    let usable = |g: &Rgb| g.iter().all(|v| v.is_finite() && *v > 0.01 && *v < 100.0);
    let gains = gains.filter(usable).unwrap_or([1.0; 3]);
    let least = gains[0].min(gains[1]).min(gains[2]);
    gains.map(|g| g / least)
}

/// How light becomes a picture: the colours mixed, then a curve for each of them.
struct Style {
    matrix: Matrix,
    /// The curve for 65 536 steps of light, as the bytes of the picture.
    table: Vec<u8>,
    /// Fitted sRGB tone curve retained for continuous `f32` linear evaluation.
    curve: Curve,
    /// Camera-light threshold where the embedded JPEG curve reaches display white (`~0.985`).
    z_white: f32,
    /// Linear sRGB output at `z_white`, used to extend highlight headroom continuously above `1.0`.
    lin_white: f32,
}

impl Style {
    /// Learns from `small`, the light, and `look`, what the camera made of it.
    fn fit(small: &Small, look: &Picture, turn: u16) -> Self {
        let pairs = pairs(small, look, turn);
        let gray = pairs
            .iter()
            .all(|p| p.shown.iter().all(|v| (v - p.shown[1]).abs() < 0.02));
        let usual = if gray { USUAL_GRAY } else { USUAL };
        let mut matrix = usual;
        let mut curve = Curve::fit(&pairs, &matrix);
        for _ in 0..ROUNDS {
            matrix = fit_matrix(&pairs, &matrix, &curve, &usual);
            curve = Curve::fit(&pairs, &matrix);
        }
        let table = (0..=u16::MAX)
            .map(|i| (curve.at(f32::from(i) / 65535.0) * 255.0).round() as u8)
            .collect();
        let knee_idx = curve
            .nodes
            .iter()
            .position(|&y| y >= 0.985)
            .unwrap_or(NODES - 1);
        let u = knee_idx as f32 / (NODES - 1) as f32;
        let z_white = (u * u).max(0.15);
        let lin_white = srgb_to_linear(curve.at(z_white)).max(0.5);
        Self {
            matrix,
            table,
            curve,
            z_white,
            lin_white,
        }
    }

    fn apply(&self, light: &[Rgb], channels: usize, out: &mut [u8]) {
        let m = &self.matrix;
        for (px, &c) in out.chunks_exact_mut(channels).zip(light) {
            for (v, row) in px.iter_mut().zip(m) {
                // negative and NaN become 0
                let z = dot(row, &c) * 65535.0 + 0.5;
                *v = self.table[(z as usize).min(65535)];
            }
        }
    }

    /// Applies colour matrix and fitted tone curve in linear `f32` space without clipping
    /// highlight headroom `> 1.0`. Clipped sensor channels (e.g. green at `gain[1] = 1.0` while
    /// red/blue remain unclipped up to `gain[0]`/`gain[2]`) are reconstructed smoothly toward the
    /// highest unclipped channel to avoid magenta highlights.
    fn apply_linear(&self, light: &[Rgb], gain: Rgb, gray: bool, out: &mut [Rgb]) {
        let m = &self.matrix;
        let eval = |z: f32| -> f32 {
            if !z.is_finite() || z <= 0.0 {
                0.0
            } else if z <= self.z_white {
                srgb_to_linear(self.curve.at(z))
            } else {
                self.lin_white * (z / self.z_white)
            }
        };
        for (px, &raw_c) in out.iter_mut().zip(light) {
            let mut c = raw_c;
            let hi = c[0].max(c[1]).max(c[2]);
            if hi > 1.0 {
                for ch in 0..3 {
                    let ceil = gain[ch].max(1.0);
                    if c[ch] >= 0.95 * ceil && hi > c[ch] {
                        let t = smoothstep(0.95 * ceil, 0.995 * ceil, c[ch]);
                        c[ch] += t * (hi - c[ch]);
                    }
                }
            }
            if gray {
                let v = eval(dot(&m[0], &c));
                *px = [v, v, v];
            } else {
                *px = [
                    eval(dot(&m[0], &c)),
                    eval(dot(&m[1], &c)),
                    eval(dot(&m[2], &c)),
                ];
            }
        }
    }
}

fn dot(a: &Rgb, b: &Rgb) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// The same place of the scene as light and as the camera shows it (0 to 1).
#[derive(Debug, Clone, Copy)]
struct Pair {
    light: Rgb,
    shown: Rgb,
}

/// Where a stored pixel lies in the upright picture; everything from 0 to 1.
fn upright(turn: u16, x: f32, y: f32) -> (f32, f32) {
    match turn {
        2 => (1.0 - x, y),
        3 => (1.0 - x, 1.0 - y),
        4 => (x, 1.0 - y),
        5 => (y, x),
        6 => (1.0 - y, x),
        7 => (1.0 - y, 1.0 - x),
        8 => (y, 1.0 - x),
        _ => (x, y),
    }
}

fn pairs(small: &Small, look: &Picture, turn: u16) -> Vec<Pair> {
    let look = render::scale(look, LOOK_SIDE);
    let (lw, lh, ch) = (look.width as f32, look.height as f32, look.channels());
    let (sw, sh) = (small.width as f32, small.height as f32);
    // a camera set to 16:9 shows the middle of the sensor only
    let wide = if turn >= 5 { sh / sw } else { sw / sh };
    let (part_x, part_y) = ((lw / lh / wide).min(1.0), (wide / (lw / lh)).min(1.0));
    let place = |v: f32, part: f32| (v - (1.0 - part) / 2.0) / part;
    let mut out = Vec::with_capacity(small.cells.len());
    for (i, &light) in small.cells.iter().enumerate() {
        let (x, y) = ((i % small.width) as f32, (i / small.width) as f32);
        let a = upright(turn, x / sw, y / sh);
        let b = upright(turn, (x + 1.0) / sw, (y + 1.0) / sh);
        let span = |a: f32, b: f32, part: f32, size: f32| {
            let (from, to) = (place(a.min(b), part), place(a.max(b), part));
            let inside = from >= -0.001 && to <= 1.001;
            let from = (from.max(0.0) * size) as usize;
            let to = ((to * size) as usize).min(size as usize).max(from + 1);
            (inside && to <= size as usize).then_some(from..to)
        };
        let (Some(xs), Some(ys)) = (span(a.0, b.0, part_x, lw), span(a.1, b.1, part_y, lh)) else {
            continue;
        };
        let n = (xs.len() * ys.len()) as f32 * 255.0;
        let mut sum = [0u32; 3];
        for y in ys {
            let row = y * look.width as usize;
            for px in look.data[(row + xs.start) * ch..(row + xs.end) * ch].chunks_exact(ch) {
                for (c, s) in sum.iter_mut().enumerate() {
                    *s += u32::from(px[c.min(ch - 1)]);
                }
            }
        }
        out.push(Pair {
            light,
            shown: sum.map(|s| s as f32 / n),
        });
    }
    out
}

/// From light to the shown value; never falls.
struct Curve {
    nodes: [f32; NODES],
}

impl Curve {
    /// The curve that gives the mixed light of all cells the distribution the shown values
    /// have. Does not depend on the two lying exactly over each other.
    fn fit(pairs: &[Pair], matrix: &Matrix) -> Self {
        let mut light: Vec<f32> = pairs
            .iter()
            .flat_map(|p| matrix.map(|row| dot(&row, &p.light).clamp(0.0, 1.0)))
            .collect();
        let mut shown: Vec<f32> = pairs.iter().flat_map(|p| p.shown).collect();
        light.sort_unstable_by(f32::total_cmp);
        shown.sort_unstable_by(f32::total_cmp);
        let last = light.len().saturating_sub(1);
        // black is black, and what blinds the sensor is white
        let mut knots = vec![(0f32, 0f32)];
        for k in 1..500 {
            let i = last * k / 500;
            let (Some(z), Some(&y)) = (light.get(i).map(|z| z.sqrt()), shown.get(i)) else {
                break;
            };
            match knots.last_mut() {
                Some(before) if z - before.0 < 1e-4 => before.1 = before.1.max(y),
                _ => knots.push((z, y)),
            }
        }
        // a last step close to white would be a wall
        while knots.len() > 1 && knots.last().is_some_and(|k| k.0 > 0.995) {
            knots.pop();
        }
        knots.push((1.0, 1.0));
        let mut nodes = [0f32; NODES];
        let mut k = 0;
        for (i, node) in nodes.iter_mut().enumerate() {
            let u = i as f32 / (NODES - 1) as f32;
            while k + 2 < knots.len() && knots[k + 1].0 < u {
                k += 1;
            }
            let ((x0, y0), (x1, y1)) = (knots[k], knots[k + 1]);
            let t = ((u - x0) / (x1 - x0)).clamp(0.0, 1.0);
            *node = y0 + (y1 - y0) * t;
        }
        for _ in 0..3 {
            let before = nodes;
            for i in 1..NODES - 1 {
                nodes[i] = (before[i - 1] + 2.0 * before[i] + before[i + 1]) / 4.0;
            }
        }
        Self { nodes }
    }

    fn at(&self, light: f32) -> f32 {
        let u = light.clamp(0.0, 1.0).sqrt() * (NODES - 1) as f32;
        let i = (u as usize).min(NODES - 2);
        let t = u - i as f32;
        self.nodes[i] + (self.nodes[i + 1] - self.nodes[i]) * t
    }

    /// The light that is shown as `value`, and how steep the curve is there.
    fn back(&self, value: f32) -> (f32, f32) {
        let i = self
            .nodes
            .partition_point(|&n| n < value)
            .clamp(1, NODES - 1);
        let (low, high) = (self.nodes[i - 1], self.nodes[i]);
        let rise = (high - low).max(1e-5);
        let t = ((value - low) / rise).clamp(0.0, 1.0);
        let u = (i as f32 - 1.0 + t) / (NODES - 1) as f32;
        let slope = rise * (NODES - 1) as f32 / (2.0 * u.max(0.03));
        (u * u, slope)
    }
}

/// Least squares for each row of the matrix, in steps of what is shown; cells that do not fit
/// (something moved, a lens was corrected) count less, and where the photo does not tell, the
/// `usual` matrix does.
fn fit_matrix(pairs: &[Pair], now: &Matrix, curve: &Curve, usual: &Matrix) -> Matrix {
    let mut out = *now;
    for (c, row) in out.iter_mut().enumerate() {
        let (mut a, mut b) = ([[0f64; 3]; 3], [0f64; 3]);
        for p in pairs {
            let brightest = p.light[0].max(p.light[1]).max(p.light[2]);
            let shown = p.shown[c];
            if brightest > 0.95 || !(0.015..0.975).contains(&shown) {
                continue;
            }
            let (target, slope) = curve.back(shown);
            let off = (curve.at(dot(&now[c], &p.light)) - shown) / 0.03;
            let weight = f64::from(slope * slope / (1.0 + off * off));
            for i in 0..3 {
                b[i] += weight * f64::from(p.light[i] * target);
                for j in 0..3 {
                    a[i][j] += weight * f64::from(p.light[i] * p.light[j]);
                }
            }
        }
        let hold = (a[0][0] + a[1][1] + a[2][2]) / 3.0 * 0.002 + 1e-9;
        for i in 0..3 {
            a[i][i] += hold;
            b[i] += hold * f64::from(usual[c][i]);
        }
        if let Some(solved) = solve(&a, &b) {
            *row = solved;
        }
    }
    // white light is white: the curve holds the brightness
    let white = out.iter().flatten().sum::<f32>() / 3.0;
    if white.is_finite() && white > 0.1 {
        for v in out.iter_mut().flatten() {
            *v /= white;
        }
        out
    } else {
        *usual
    }
}

/// Cramer's rule.
fn solve(a: &[[f64; 3]; 3], b: &[f64; 3]) -> Option<Rgb> {
    let det = |m: &[[f64; 3]; 3]| {
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    };
    let whole = det(a);
    let mut out = [0f32; 3];
    for (i, v) in out.iter_mut().enumerate() {
        let mut m = *a;
        for (row, &b) in m.iter_mut().zip(b) {
            row[i] = b;
        }
        *v = (det(&m) / whole) as f32;
    }
    out.iter().all(|v| v.is_finite()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::super::decode::{Source, guarded};
    use super::super::testimg::{self, Filter, SENSOR, scene, sensor_dng, shown_scene};
    use super::*;

    const RGGB: Filter = Filter::Bayer([0, 1, 1, 2]);

    fn embedded(raw: &[u8]) -> Picture {
        let source = Source::from_bytes(raw.to_vec()).unwrap();
        source.still(None).unwrap().decode().unwrap()
    }

    fn made(raw: &[u8], side: u32) -> Picture {
        develop(raw.to_vec(), &embedded(raw), side).unwrap()
    }

    /// Mean difference to the scene as the camera shows it, in steps of 255.
    fn error(p: &Picture, gray: bool) -> f64 {
        let (w, h) = (300, 200);
        let wanted = shown_scene(w, h, gray).into_raw();
        let small = render::scale(p, w).into_owned();
        assert_eq!((small.width, small.height), (w, h));
        let ch = small.channels();
        let sum: u64 = wanted
            .as_chunks::<3>()
            .0
            .iter()
            .zip(small.data.chunks_exact(ch))
            .map(|(a, b)| {
                (0..3)
                    .map(|c| u64::from(a[c].abs_diff(b[c.min(ch - 1)])))
                    .sum::<u64>()
            })
            .sum();
        sum as f64 / f64::from(w * h * 3)
    }

    /// Difference between neighbouring lines in the middle of the scene.
    fn lines(p: &Picture) -> i32 {
        let y = p.height as usize / 2;
        let row = &p.data[y * p.width as usize * p.channels()..];
        let green = |x: usize| i32::from(row[x * p.channels() + p.channels() / 2]);
        let x = p.width as usize * 9 / 20;
        (x..x + 16).map(green).max().unwrap() - (x..x + 16).map(green).min().unwrap()
    }

    #[test]
    fn it_looks_like_the_embedded_picture_and_is_sharper() {
        for orientation in [1, 3, 6, 8] {
            let raw = sensor_dng(orientation, RGGB, false);
            let s = sensor(&raw).unwrap();
            assert_eq!((s.width, s.height), SENSOR, "{orientation}");
            let small = embedded(&raw);
            assert!(is_worth_it(s, (small.width, small.height)));
            let p = made(&raw, 0);
            assert_eq!((p.width, p.height), SENSOR);
            let e = error(&p, false);
            assert!(e < 3.0, "orientation {orientation}: {e}");
            assert!(lines(&small) < 40, "{}", lines(&small));
            assert!(lines(&p) > 70, "orientation {orientation}: {}", lines(&p));
        }
    }

    #[test]
    fn every_kind_of_sensor() {
        let bayer = [[1, 0, 2, 1], [1, 2, 0, 1], [2, 1, 1, 0]].map(Filter::Bayer);
        for filter in bayer.into_iter().chain([Filter::XTrans, Filter::Linear]) {
            let p = made(&sensor_dng(1, filter, false), 0);
            assert_eq!((p.width, p.height, p.gray), (1800, 1200, false));
            let e = error(&p, false);
            assert!(e < 3.0, "{filter:?}: {e}");
        }
        // sees no colours, so only its shape can be right
        let p = made(&sensor_dng(1, Filter::None, true), 0);
        assert_eq!((p.width, p.height), SENSOR);
        assert!(lines(&p) > 70);
    }

    #[test]
    fn a_stage_gets_its_size() {
        let raw = sensor_dng(6, RGGB, false);
        // the first is made of 2 × 2 cells
        for side in [900, 1600] {
            let p = made(&raw, side);
            assert_eq!((p.width, p.height), (side, (side * 2 + 1) / 3));
            let e = error(&p, false);
            assert!(e < 3.0, "{side}: {e}");
        }
        assert_eq!(made(&raw, 3840).width, SENSOR.0, "never larger than it is");
    }

    #[test]
    fn a_camera_set_to_black_and_white() {
        let p = made(&sensor_dng(1, RGGB, true), 0);
        let e = error(&p, true);
        assert!(e < 5.0, "{e}");
        let colour = p.data.as_chunks::<3>().0.iter().map(|c| {
            let (low, high) = (c.iter().min().unwrap(), c.iter().max().unwrap());
            u64::from(high - low)
        });
        assert!(colour.sum::<u64>() / u64::from(p.width * p.height) < 6);
    }

    #[test]
    fn the_headers_are_enough_for_the_size() {
        let mut raw = sensor_dng(1, RGGB, false);
        let whole = sensor(&raw).unwrap();
        // the sensor data starts behind the embedded picture and is by far the largest part
        let len = raw.len();
        raw[len / 4..len / 2].fill(0);
        assert_eq!(sensor(&raw), Some(whole));
        assert!(whole.need > 1800 * 1200 * 5);
        assert_eq!(sensor(&testimg::tiff16(900, 700)), None);
        assert_eq!(sensor(b"II*\0"), None);
    }

    #[test]
    fn when_the_sensor_is_worth_it() {
        let s = |width, height| Sensor {
            width,
            height,
            need: 0,
        };
        assert!(!is_worth_it(s(6000, 4000), (6000, 4000)));
        assert!(!is_worth_it(s(6048, 4032), (5760, 3840)));
        assert!(is_worth_it(s(9504, 6336), (1616, 1080)));
        assert!(is_worth_it(s(4000, 6000), (1080, 1620)));
        // bars, a cut-out, not turned like the photo
        assert!(!is_worth_it(s(6000, 4000), (1600, 1200)));
        assert!(!is_worth_it(s(6000, 4000), (1920, 1080)));
        assert!(!is_worth_it(s(4000, 6000), (1620, 1080)));
        assert!(!is_worth_it(s(6000, 4000), (0, 0)));
    }

    #[test]
    fn of_two_frames_the_one_of_the_lens_counts() {
        let (all, crop) = (Rect::new(0, 0, 6048, 4024), Rect::new(0, 20, 6000, 4000));
        let further = Rect::new(32, 20, 6000, 4000);
        assert_eq!(frame(all, crop, None), crop);
        assert_eq!(frame(all, crop, Some(further)), further);
        // another cut-out, like 16:9, is what the camera was set to
        assert_eq!(frame(all, crop, Some(Rect::new(32, 20, 5000, 4000))), crop);
    }

    #[test]
    fn a_strange_embedded_picture_does_no_harm() {
        let raw = sensor_dng(1, RGGB, false);
        let plain = |v: u8, w: u32, h: u32, gray: bool| Picture {
            width: w,
            height: h,
            gray,
            data: vec![v; (w * h) as usize * if gray { 1 } else { 3 }],
            icc: None,
        };
        for look in [
            plain(0, 600, 400, false),
            plain(255, 600, 400, false),
            plain(128, 600, 400, true),
            plain(90, 1, 1, false),
            plain(90, 600, 10, false),
            plain(90, 10, 600, false),
        ] {
            let p = develop(raw.clone(), &look, 0).unwrap();
            assert_eq!((p.width, p.height, p.gray), (1800, 1200, look.gray));
        }
    }

    #[test]
    fn broken_files_are_errors() {
        let raw = sensor_dng(1, RGGB, false);
        let small = embedded(&raw);
        for keep in [0, 100, raw.len() / 3, raw.len() - 5000] {
            let bytes = raw[..keep].to_vec();
            let done = guarded(|| develop(bytes, &small, 0));
            assert!(done.is_err(), "{keep} bytes");
        }
        // one byte wrong somewhere in the headers: whatever comes out, no crash
        for at in (raw.len() - 700..raw.len()).step_by(7) {
            let mut bytes = raw.clone();
            bytes[at] ^= 0x5A;
            let _ = sensor(&bytes);
            let _ = guarded(|| develop(bytes, &small, 900));
        }
    }

    #[test]
    fn upright_agrees_with_the_test_pictures() {
        // both ways to say how a camera was held must mean the same
        let scene_at = |u, v| testimg::developed(scene(u, v));
        for orientation in [1, 2, 3, 4, 5, 6, 7, 8] {
            let stored = testimg::stored(&shown_scene(600, 400, false), orientation);
            let (w, h) = stored.dimensions();
            let (x, y) = (w / 7, h / 9);
            let (u, v) = upright(
                orientation,
                (x as f32 + 0.5) / w as f32,
                (y as f32 + 0.5) / h as f32,
            );
            testimg::assert_near(stored.get_pixel(x, y).0, scene_at(u, v), 6);
        }
    }

    /// Synthetic bright Bayer DNG whose top third contains three distinct highlight bands above
    /// sensor clipping in green (`light = 1.05, 1.40, 1.80`) that the embedded 8-bit JPEG clips
    /// flat to 255, while red/blue sensor channels retain headroom (`NEUTRAL = [0.5, 1.0, 0.625]`).
    fn bright_highlight_dng() -> Vec<u8> {
        let (w, h) = (320u32, 240u32);
        let neutral = [0.5f32, 1.0, 0.625];
        let black = 512.0f32;
        let white = 15_000.0f32;
        let cell: [u8; 4] = [0, 1, 1, 2];

        let light_at = |x: u32, y: u32| -> [f32; 3] {
            let u = (x as f32 + 0.5) / w as f32;
            let v = (y as f32 + 0.5) / h as f32;
            if v < 0.35 {
                // Three highlight bands that clip to 255 in 8-bit JPEG but stay distinct on sensor
                let level = if u < 0.33 {
                    1.05
                } else if u < 0.66 {
                    1.40
                } else {
                    1.80
                };
                [level; 3]
            } else {
                // Midtone & shadow gradient so the tone curve & matrix fit normally
                let bright = 0.02 + 0.72 * u;
                let tint = if v < 0.55 {
                    [1.0, 1.0, 1.0]
                } else if v < 0.75 {
                    [1.0, 0.4, 0.3]
                } else {
                    [0.3, 0.5, 1.0]
                };
                tint.map(|t| t * bright)
            }
        };

        let mut samples = Vec::with_capacity((w * h * 2) as usize);
        for y in 0..h {
            for x in 0..w {
                let light = light_at(x, y);
                let c = usize::from(cell[(x % 2 + y % 2 * 2) as usize]);
                let raw_val = (light[c] * neutral[c]).min(1.0) * (white - black) + black;
                samples.extend((raw_val.round() as u16).to_le_bytes());
            }
        }

        let embedded_img =
            image::RgbImage::from_fn(w, h, |x, y| image::Rgb(testimg::developed(light_at(x, y))));
        let picture = testimg::jpeg(&embedded_img, None, None);

        // Minimal little-endian TIFF/DNG writer for this synthetic test sensor.
        let mut buf = b"II*\0\0\0\0\0".to_vec();
        let blob = |buf: &mut Vec<u8>, data: &[u8]| -> u32 {
            if !buf.len().is_multiple_of(2) {
                buf.push(0);
            }
            let at = buf.len() as u32;
            buf.extend_from_slice(data);
            at
        };
        let ifd = |buf: &mut Vec<u8>, mut entries: Vec<(u16, u16, u32, Vec<u8>)>| -> u32 {
            entries.sort_by_key(|e| e.0);
            let mut table = (entries.len() as u16).to_le_bytes().to_vec();
            for (tag, kind, count, mut data) in entries {
                if data.len() > 4 {
                    data = blob(buf, &data).to_le_bytes().to_vec();
                }
                data.resize(4, 0);
                table.extend(tag.to_le_bytes());
                table.extend(kind.to_le_bytes());
                table.extend(count.to_le_bytes());
                table.extend(data);
            }
            table.extend(0u32.to_le_bytes());
            blob(buf, &table)
        };
        let short = |tag: u16, v: &[u16]| -> (u16, u16, u32, Vec<u8>) {
            (
                tag,
                3,
                v.len() as u32,
                v.iter().flat_map(|n| n.to_le_bytes()).collect(),
            )
        };
        let long = |tag: u16, v: &[u32]| -> (u16, u16, u32, Vec<u8>) {
            (
                tag,
                4,
                v.len() as u32,
                v.iter().flat_map(|n| n.to_le_bytes()).collect(),
            )
        };
        let bytes = |tag: u16, v: &[u8]| -> (u16, u16, u32, Vec<u8>) {
            (tag, 1, v.len() as u32, v.to_vec())
        };

        let at_pic = blob(&mut buf, &picture);
        let at_sensor = blob(&mut buf, &samples);
        let sensor_ifd = ifd(
            &mut buf,
            vec![
                long(0x00FE, &[0]),
                long(0x0100, &[w]),
                long(0x0101, &[h]),
                short(0x0102, &[16]),
                short(0x0103, &[1]),
                short(0x0106, &[32803]),
                long(0x0111, &[at_sensor]),
                short(0x0115, &[1]),
                long(0x0116, &[h]),
                long(0x0117, &[samples.len() as u32]),
                short(0x828D, &[2, 2]),
                bytes(0x828E, &cell),
                short(0xC61A, &[black as u16]),
                short(0xC61D, &[white as u16]),
                long(0xC68D, &[0, 0, h, w]),
                long(0xC61F, &[0, 0]),
                long(0xC620, &[w, h]),
            ],
        );
        let neutral_rat =
            neutral.map(|n| [((n * 1000.0) as u32).to_le_bytes(), 1000u32.to_le_bytes()]);
        let first = ifd(
            &mut buf,
            vec![
                long(0x00FE, &[1]),
                long(0x0100, &[w]),
                long(0x0101, &[h]),
                short(0x0102, &[8, 8, 8]),
                short(0x0103, &[7]),
                short(0x0106, &[6]),
                long(0x0111, &[at_pic]),
                short(0x0115, &[3]),
                long(0x0116, &[h]),
                long(0x0117, &[picture.len() as u32]),
                short(0x0112, &[1]),
                long(0x014A, &[sensor_ifd]),
                bytes(0xC612, &[1, 4, 0, 0]),
                bytes(0xC613, &[1, 1, 0, 0]),
                (0xC628, 5, 3, neutral_rat.concat().concat()),
            ],
        );
        buf[4..8].copy_from_slice(&first.to_le_bytes());
        buf
    }

    #[test]
    fn develop_linear_matches_develop_across_orientations_and_scales() {
        for orientation in [1, 3, 6, 8] {
            let raw = sensor_dng(orientation, RGGB, false);
            let look = embedded(&raw);
            let lin = develop_linear(raw, &look, 900).unwrap();
            assert_eq!(
                (lin.width, lin.height),
                (900, 600),
                "orientation {orientation}"
            );
            let pic = lin.to_picture();
            let e = error(&pic, false);
            assert!(e < 3.5, "orientation {orientation}: mean error {e}");
        }
    }

    #[test]
    fn develop_linear_retains_highlight_headroom_and_recovers_detail() {
        use super::super::edit::{RenderQuality, apply_ops, ops::TypedOp};

        let raw = bright_highlight_dng();
        let look = embedded(&raw);
        let pic_8bit = develop(raw.clone(), &look, 0).unwrap();
        let lin = develop_linear(raw, &look, 0).unwrap();

        let band_centers = [(50u32, 40u32), (160, 40), (270, 40)];
        let sample_lin = |img: &WorkingImage, (x, y): (u32, u32)| -> f32 {
            let px = img.data[(y * img.width + x) as usize];
            (px[0] + px[1] + px[2]) / 3.0
        };
        let sample_u8 = |p: &Picture, (x, y): (u32, u32)| -> u8 {
            let i = ((y * p.width + x) * 3) as usize;
            ((u16::from(p.data[i]) + u16::from(p.data[i + 1]) + u16::from(p.data[i + 2])) / 3) as u8
        };

        // 1. In 8-bit `develop()`, all three highlight bands clip flat to 255.
        let flat_8 = band_centers.map(|pt| sample_u8(&pic_8bit, pt));
        assert_eq!(flat_8, [255, 255, 255], "8-bit develop clips highlights");

        // 2. `develop_linear` retains genuine headroom > 1.0 across the three bands.
        let head = band_centers.map(|pt| sample_lin(&lin, pt));
        assert!(
            head[0] > 1.0 && head[1] > head[0] + 0.2 && head[2] > head[1] + 0.2,
            "expected strictly increasing highlight headroom > 1.0, got {head:?}"
        );

        // 3. `Exposure { ev: -1.5 }` recovers distinct tonal variation on `develop_linear`,
        // whereas 8-bit `develop` stays completely flat!
        let exp_op = [TypedOp::Exposure { ev: -1.5 }];
        let exp_from_8 = apply_ops(
            WorkingImage::from_picture(&pic_8bit),
            &exp_op,
            RenderQuality::High,
        )
        .to_picture();
        let exp_from_lin = apply_ops(lin.clone(), &exp_op, RenderQuality::High).to_picture();
        let exp_8_vals = band_centers.map(|pt| sample_u8(&exp_from_8, pt));
        let exp_lin_vals = band_centers.map(|pt| sample_u8(&exp_from_lin, pt));
        assert_eq!(
            exp_8_vals[0], exp_8_vals[2],
            "8-bit cannot recover clipped bands"
        );
        assert!(
            exp_lin_vals[1] > exp_lin_vals[0] + 10 && exp_lin_vals[2] > exp_lin_vals[1] + 10,
            "linear exposure recovery should separate bands: {exp_lin_vals:?} vs 8-bit {exp_8_vals:?}"
        );

        // 4. `Highlights { value: -80 }` also recovers clearly distinguishable highlight steps.
        let hi_op = [TypedOp::Highlights { value: -80.0 }];
        let hi_from_lin = apply_ops(lin, &hi_op, RenderQuality::High).to_picture();
        let hi_lin_vals = band_centers.map(|pt| sample_u8(&hi_from_lin, pt));
        assert!(
            hi_lin_vals[1] > hi_lin_vals[0] + 10 && hi_lin_vals[2] > hi_lin_vals[1] + 10,
            "linear highlights recovery should separate bands: {hi_lin_vals:?}"
        );
    }
}
