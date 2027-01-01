//! Monotone cubic Hermite tone curves (Fritsch-Carlson 1980) in sRGB `[0, 1]` space.
//!
//! Each channel curve is pre-baked into a 1024-sample [`CurveLut`] and evaluated with linear
//! interpolation between adjacent entries. The Fritsch-Carlson slope clamping (`alpha^2 + beta^2 <= 9`)
//! guarantees zero overshoot between control points and strict monotonicity on monotonic control
//! polygons, matching WebGL2 1D LUT textures in M4 (`A54`).

use super::{linear_to_srgb, srgb_to_linear};

pub const CURVE_LUT_LEN: usize = 1024;
const LAST_IDX: f32 = (CURVE_LUT_LEN - 1) as f32;

/// Pre-baked 1024-entry `[0, 1] -> [0, 1]` tone curve lookup table.
#[derive(Debug, Clone)]
pub struct CurveLut {
    samples: [f32; CURVE_LUT_LEN],
}

impl CurveLut {
    /// Builds a 1024-entry LUT from `points` (`2..=16`, strictly increasing `x`, values in `[0, 1]`)
    /// using Fritsch-Carlson monotone cubic Hermite interpolation.
    pub fn from_points(points: &[[f32; 2]]) -> Self {
        debug_assert!(points.len() >= 2);
        let n = points.len();
        let mut h = Vec::with_capacity(n - 1);
        let mut delta = Vec::with_capacity(n - 1);
        for k in 0..n - 1 {
            let dx = (points[k + 1][0] - points[k][0]).max(1e-7);
            let dy = points[k + 1][1] - points[k][1];
            h.push(dx);
            delta.push(dy / dx);
        }

        // Initial tangents (arithmetic mean of adjacent secants, zero at extrema).
        let mut m = vec![0.0f32; n];
        m[0] = delta[0];
        m[n - 1] = delta[n - 2];
        for k in 1..n - 1 {
            if delta[k - 1] * delta[k] <= 0.0 {
                m[k] = 0.0;
            } else {
                m[k] = 0.5 * (delta[k - 1] + delta[k]);
            }
        }

        // Fritsch-Carlson monotonicity clamp: alpha^2 + beta^2 <= 9 on every segment.
        for k in 0..n - 1 {
            if delta[k].abs() < 1e-12 {
                m[k] = 0.0;
                m[k + 1] = 0.0;
            } else {
                let alpha = (m[k] / delta[k]).max(0.0);
                let beta = (m[k + 1] / delta[k]).max(0.0);
                let norm_sq = alpha * alpha + beta * beta;
                if norm_sq > 9.0 {
                    let tau = 3.0 / norm_sq.sqrt();
                    m[k] = tau * alpha * delta[k];
                    m[k + 1] = tau * beta * delta[k];
                }
            }
        }

        let mut samples = [0.0f32; CURVE_LUT_LEN];
        let mut seg = 0usize;
        for (i, slot) in samples.iter_mut().enumerate() {
            let x = i as f32 / LAST_IDX;
            if x <= points[0][0] {
                *slot = points[0][1].clamp(0.0, 1.0);
                continue;
            }
            if x >= points[n - 1][0] {
                *slot = points[n - 1][1].clamp(0.0, 1.0);
                continue;
            }
            while seg + 1 < n - 1 && x > points[seg + 1][0] {
                seg += 1;
            }
            let t = ((x - points[seg][0]) / h[seg]).clamp(0.0, 1.0);
            let t2 = t * t;
            let t3 = t2 * t;
            let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
            let h10 = t3 - 2.0 * t2 + t;
            let h01 = -2.0 * t3 + 3.0 * t2;
            let h11 = t3 - t2;
            let y = h00 * points[seg][1]
                + h10 * h[seg] * m[seg]
                + h01 * points[seg + 1][1]
                + h11 * h[seg] * m[seg + 1];
            *slot = y.clamp(0.0, 1.0);
        }

        Self { samples }
    }

    /// Evaluates the LUT at sRGB `v` with linear interpolation between samples.
    #[inline]
    pub fn sample(&self, v: f32) -> f32 {
        let pos = v.clamp(0.0, 1.0) * LAST_IDX;
        let idx = (pos as usize).min(CURVE_LUT_LEN - 2);
        let frac = pos - idx as f32;
        self.samples[idx] + (self.samples[idx + 1] - self.samples[idx]) * frac
    }

    /// Raw 1024-sample array (useful for tests or uploading to a 1D GPU texture).
    pub fn samples(&self) -> &[f32; CURVE_LUT_LEN] {
        &self.samples
    }
}

/// Prepared per-channel LUTs for a single `curves` operation.
#[derive(Debug, Clone)]
pub struct PreparedCurves {
    master: Option<CurveLut>,
    red: Option<CurveLut>,
    green: Option<CurveLut>,
    blue: Option<CurveLut>,
}

/// Returns `true` if a control-point list is an exact identity line (`y == x` for all points
/// spanning `0.0..=1.0`, e.g. `[[0, 0], [1, 1]]`).
fn is_identity_points(points: &[[f32; 2]]) -> bool {
    points.first().is_some_and(|p| p[0] == 0.0)
        && points.last().is_some_and(|p| p[0] == 1.0)
        && points.iter().all(|&[x, y]| (x - y).abs() < 1e-6)
}

impl PreparedCurves {
    /// Builds LUTs for all non-identity channels. Returns `None` when the op is a no-op.
    pub fn prepare(
        master: Option<&[[f32; 2]]>,
        red: Option<&[[f32; 2]]>,
        green: Option<&[[f32; 2]]>,
        blue: Option<&[[f32; 2]]>,
    ) -> Option<Self> {
        let build = |pts: Option<&[[f32; 2]]>| -> Option<CurveLut> {
            let pts = pts?;
            if pts.len() < 2 || is_identity_points(pts) {
                return None;
            }
            Some(CurveLut::from_points(pts))
        };
        let master = build(master);
        let red = build(red);
        let green = build(green);
        let blue = build(blue);
        if master.is_none() && red.is_none() && green.is_none() && blue.is_none() {
            None
        } else {
            Some(Self {
                master,
                red,
                green,
                blue,
            })
        }
    }

    /// Applies `master` then `red`/`green`/`blue` curves in sRGB `[0, 1]` space.
    #[inline]
    pub fn apply_pixel(&self, rgb: [f32; 3]) -> [f32; 3] {
        let mut s = [
            linear_to_srgb(rgb[0]),
            linear_to_srgb(rgb[1]),
            linear_to_srgb(rgb[2]),
        ];
        if let Some(m) = &self.master {
            s[0] = m.sample(s[0]);
            s[1] = m.sample(s[1]);
            s[2] = m.sample(s[2]);
        }
        if let Some(r) = &self.red {
            s[0] = r.sample(s[0]);
        }
        if let Some(g) = &self.green {
            s[1] = g.sample(s[1]);
        }
        if let Some(b) = &self.blue {
            s[2] = b.sample(s[2]);
        }
        [
            srgb_to_linear(s[0]),
            srgb_to_linear(s[1]),
            srgb_to_linear(s[2]),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_curve_is_skipped_and_lut_is_exact() {
        let pts = [[0.0, 0.0], [1.0, 1.0]];
        assert!(PreparedCurves::prepare(Some(&pts), None, None, None).is_none());
        let lut = CurveLut::from_points(&pts);
        for i in 0..=255 {
            let v = i as f32 / 255.0;
            assert!((lut.sample(v) - v).abs() < 1e-6);
        }
    }

    #[test]
    fn fritsch_carlson_is_strictly_monotone_with_no_overshoot() {
        // Steep step-like monotonic curve that cubic splines without clamping overshoot wildly.
        let steep = [
            [0.0, 0.0],
            [0.2, 0.01],
            [0.4, 0.02],
            [0.5, 0.95],
            [0.7, 0.98],
            [1.0, 1.0],
        ];
        let lut = CurveLut::from_points(&steep);
        let s = lut.samples();
        for i in 1..CURVE_LUT_LEN {
            assert!(
                s[i] >= s[i - 1] - 1e-6,
                "non-monotone at {i}: {} < {}",
                s[i],
                s[i - 1]
            );
            assert!((0.0..=1.0).contains(&s[i]));
        }
        // Passes through control points
        for &[x, y] in &steep {
            assert!(
                (lut.sample(x) - y).abs() < 2e-3,
                "at x={x}: got {}, want {y}",
                lut.sample(x)
            );
        }
    }

    #[test]
    fn non_monotone_curve_stays_bounded_within_segment_extrema() {
        let tent = [[0.0, 0.0], [0.5, 0.8], [1.0, 0.2]];
        let lut = CurveLut::from_points(&tent);
        for &v in lut.samples() {
            assert!((0.0..=0.8 + 1e-6).contains(&v), "overshoot: {v}");
        }
    }

    #[test]
    fn clamps_flat_outside_endpoint_x_range() {
        let pts = [[0.2, 0.1], [0.8, 0.9]];
        let lut = CurveLut::from_points(&pts);
        assert!((lut.sample(0.0) - 0.1).abs() < 1e-6);
        assert!((lut.sample(0.15) - 0.1).abs() < 1e-6);
        assert!((lut.sample(0.95) - 0.9).abs() < 1e-6);
        assert!((lut.sample(1.0) - 0.9).abs() < 1e-6);
    }
}
