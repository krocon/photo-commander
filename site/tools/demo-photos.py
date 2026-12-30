"""Renders the demo photos for the screenshots of the promo page. No people, no foreign material:
every picture is built from noise and simple geometry and rendered with Cycles.

  blender -b --factory-startup -P site/tools/demo-photos.py -- --out <folder> [--only a,b] [--preview]

The folder gets sub-folders such as "2026/Iceland". See site/README.md.
"""

import math
import os
import sys
import time

import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import demo_kit as k  # noqa: E402
from demo_kit import Mat, Shot, add, area, camera, develop, mesh, plain, rgb, sky, smooth, sun, sun_dir  # noqa: E402

SCENES = {}


def scene(folder, name, size=(2700, 1800), samples=96, **exif):
    def reg(fn):
        SCENES[name] = (folder, size, samples, exif, fn)
        return fn

    return reg


# --------------------------------------------------------------------------- mountains


def mountain(seed, size=120.0, n=1100, height=26.0, freq=2.6, warp=0.55, steps=220, valley=0.0, sharp=1.0, shape=None, talus=1.75):
    """A massif as a height field: ridged noise, bent, then carved by water."""
    a = np.linspace(-0.5, 0.5, n, dtype=np.float32)
    u, v = np.meshgrid(a, a)
    wx, wy = k.fbm(u * 3 + 5, v * 3, 4, seed + 1), k.fbm(u * 3, v * 3 + 9, 4, seed + 2)
    x, y = u * freq + wx * warp + 40, v * freq + wy * warp + 40
    z = k.ridged(x, y, 9, seed, sharp=sharp)
    z = z * (0.55 + 0.75 * smooth(-0.5, 0.6, k.fbm(u * 2 + 3, v * 2 + 1, 3, seed + 7)))
    if shape is not None:
        z = z * shape(u, v)
    z = z * height
    cell = size / n
    if steps:
        z = k.settle(k.erode(z, cell, steps, seed=seed), cell, talus)
    z = z - valley
    return u * size, v * size, z, cell


def rock_and_snow(x, y, z, cell, snowline, soft=4.0, steep=0.75, rock=(0.16, 0.15, 0.145), warm=(0.3, 0.24, 0.19), green=None, treeline=0.0,
                  seed=3, snow=(0.86, 0.9, 0.96)):
    gy, gx = np.gradient(z, cell)
    slope = 1 / np.sqrt(1 + gx * gx + gy * gy)
    lap = k.blur(z, 3) - z
    f = k.fbm(x * 0.35, y * 0.35, 6, seed)
    strata = k.fbm(z * 1.4 + f * 1.2, z * 0 + 3.3, 4, seed + 5)
    c = np.asarray(rock) * (1 + 0.5 * f[..., None]) + (np.asarray(warm) - np.asarray(rock)) * smooth(-0.2, 0.6, strata)[..., None]
    if green is not None:
        g = smooth(treeline + 1.5, treeline - 1.5, z + f * 3) * smooth(0.62, 0.8, slope)
        gc = np.asarray(green) * (1 + 0.9 * k.fbm(x * 1.7, y * 1.7, 5, seed + 9)[..., None])
        c = c * (1 - g[..., None]) + gc * g[..., None]
    s = smooth(snowline - soft, snowline + soft, z + f * 5 + lap * 6) * smooth(steep - 0.16, steep + 0.06, slope + lap * 0.5 + f * 0.09)
    return c.astype(np.float32), s.astype(np.float32)


def terrain_mat(name="terrain", bump=0.35, scale=6.0, snow=(0.86, 0.9, 0.96), rough=0.9):
    m = Mat(name)
    co = m.n("NewGeometry")
    fine = m.noise(scale, 10, 0.62, (co, "Position"))
    grit = m.noise(scale * 6, 8, 0.7, (co, "Position"))
    col = m.mix(m.math("MULTIPLY", fine, 0.75), (m.attr("tone"), "Color"), rgb(0.02, 0.02, 0.022), "MULTIPLY")
    base = m.mix((m.attr("snow"), "Fac"), col, rgb(*snow))
    b1 = m.n("Bump", Strength=bump, Distance=0.25, Height=fine)
    b2 = m.n("Bump", Strength=bump * 0.7, Distance=0.05, Height=grit, Normal=b1)
    p = m.n("BsdfPrincipled", Base_Color=base, Roughness=rough, Normal=b2)
    m.put(p, "Specular IOR Level", 0.2)
    return m.out(p)


def lay_terrain(x, y, z, cell, **kw):
    snow = kw.get("snow", (0.86, 0.9, 0.96))
    bump, scale = kw.pop("bump", 0.35), kw.pop("scale", 6.0)
    c, s = rock_and_snow(x, y, z, cell, **kw)
    return add(k.grid_mesh("terrain", x, y, z, terrain_mat(bump=bump, scale=scale, snow=snow), {"tone": c, "snow": s}))


def ground(x, y, z):
    """Height of the terrain at any place (for trees and for the camera)."""
    n = z.shape[0]
    s = x[0, -1] - x[0, 0]

    def at(px, py):
        return k.sample(z, (np.asarray(px) - x[0, 0]) / s * (n - 1), (np.asarray(py) - y[0, 0]) / s * (n - 1))

    return at


def conifer(seed, h=1.0, whorls=26, blades=11, width=0.17, mat=None, bare=0.08):
    """A spruce: whorls of drooping branches, each a few ragged needles wide."""
    rng = np.random.default_rng(seed)
    v, f, t = [], [], []
    for i in range(whorls):
        q = i / whorls
        z0 = h * (bare + (1 - bare) * q)
        r = h * width * (1 - q) ** 0.85 * rng.uniform(0.75, 1.15) + h * 0.006
        for b in range(blades):
            a = 2 * math.pi * (b + rng.uniform(-0.35, 0.35)) / blades + i * 0.7
            rr = r * rng.uniform(0.6, 1.15)
            d = np.array([math.cos(a), math.sin(a), 0])
            s = np.array([-d[1], d[0], 0]) * rr * rng.uniform(0.2, 0.34)
            droop = rr * rng.uniform(0.25, 0.6)
            up = h * 0.018
            p0 = np.array([0, 0, z0 + up])
            mid = d * rr * 0.55 + [0, 0, z0 - droop * 0.35]
            tip = d * rr + [0, 0, z0 - droop]
            o = len(v)
            v += [p0, mid - s, tip, mid + s, mid - s * 0.6 - [0, 0, rr * 0.22], mid + s * 0.6 - [0, 0, rr * 0.22]]
            f += [(o, o + 1, o + 2, o + 3), (o, o + 4, o + 2, o + 5)]
            t += [0.3, 0.8, 1.0, 0.8, 0.1, 0.1]
    o = len(v)
    w = h * 0.012
    v += [(-w, -w, 0), (w, -w, 0), (w, w, 0), (-w, w, 0), (0, 0, h), (0, 0, h), (0, 0, h), (0, 0, h)]
    f += [(o, o + 1, o + 5, o + 4), (o + 1, o + 2, o + 6, o + 5), (o + 2, o + 3, o + 7, o + 6), (o + 3, o, o + 4, o + 7)]
    t += [0.0] * 8
    return mesh(f"conifer{seed}", v, f, mat, False, {"lit": np.array(t)})


def leaf_mat(name, dark, bright, back=0.35, rough=0.55, vary=0.5):
    """Leaves: a colour that differs from plant to plant, light shining through."""
    m = Mat(name)
    info = m.n("ObjectInfo")
    c = m.mix(m.math("MULTIPLY", (info, "Random"), vary), rgb(*dark), rgb(*bright))
    c = m.mix((m.attr("lit"), "Fac"), m.mix(0.75, c, rgb(0, 0, 0)), c)
    p = m.n("BsdfPrincipled", Base_Color=c, Roughness=rough)
    tr = m.n("BsdfTranslucent", Color=c)
    mx = m.n("MixShader", **{"0": back, "1": p, "2": tr})
    return m.out(mx)


def crown(seed, r=1.0, blobs=14, leaves=5200, size=0.07, mat=None, tall=0.85, trunk=None):
    """A leafy tree: small leaves on a cluster of balls."""
    rng = np.random.default_rng(seed)
    c = rng.normal(0, 1, (blobs, 3))
    c = c / np.linalg.norm(c, axis=1)[:, None] * rng.uniform(0.2, 0.75, (blobs, 1)) * r
    c[:, 2] = np.abs(c[:, 2]) * tall
    br = rng.uniform(0.28, 0.5, blobs) * r
    i = rng.integers(0, blobs, leaves)
    d = rng.normal(0, 1, (leaves, 3))
    d /= np.linalg.norm(d, axis=1)[:, None]
    p = c[i] + d * br[i][:, None] * rng.uniform(0.75, 1.08, (leaves, 1))
    a, b = rng.normal(0, 1, (leaves, 3)), rng.normal(0, 1, (leaves, 3))
    a = (a - d * (a * d).sum(1)[:, None] * 0.7)
    a /= np.linalg.norm(a, axis=1)[:, None]
    b = np.cross(a, d + 0.5 * b)
    b /= np.linalg.norm(b, axis=1)[:, None]
    s = size * r * rng.uniform(0.6, 1.3, (leaves, 1))
    v = np.stack([p - a * s, p + b * s * 0.6, p + a * s, p - b * s * 0.6], 1).reshape(-1, 3)
    lit = np.repeat(np.clip(0.35 + 0.65 * (np.linalg.norm(p, axis=1) / r) + 0.25 * d[:, 2], 0, 1), 4)
    f = np.arange(leaves * 4).reshape(-1, 4)
    return mesh(f"crown{seed}", v, f, mat, False, {"lit": lit})


def forest(points, at, meshes, size, seed=0, lean=0.03, sink=0.0):
    rng = np.random.default_rng(seed)
    z = at(points[:, 0], points[:, 1])
    for (x, y), h in zip(points, z):
        me = meshes[rng.integers(len(meshes))]
        s = rng.uniform(*size)
        add(me, (x, y, h - sink * s), (rng.normal(0, lean), rng.normal(0, lean), rng.uniform(0, 6.3)), (s, s, s * rng.uniform(0.9, 1.15)))


def water(deep=(0.004, 0.012, 0.016), rough=0.015, ripple=0.02, scale=(1.2, 5.0), size=2000, loc=(0, 0, 0), detail=5):
    m = Mat("water")
    co = (m.n("NewGeometry"), "Position")
    p = m.n("Mapping", {"vector_type": "POINT"}, Vector=co, Scale=(scale[0], scale[1], 1))
    b = m.n("Bump", Strength=1.0, Distance=ripple, Height=m.noise(1.0, detail, 0.55, p, 0.3))
    s = m.n("BsdfPrincipled", Base_Color=rgb(*deep), Roughness=rough, IOR=1.333, Normal=b)
    return k.plane(size, m.out(s), loc)


def stars(r, img, count=5200, seed=5, bright=1.0, milky=None, trail=0.0, below=0.0):
    """Stars and, if wanted, the Milky Way, only where the render shows the sky."""
    rng = np.random.default_rng(seed)
    d = rng.normal(0, 1, (count * 6, 3))
    if milky is not None:
        n, dense, power, tint = np.asarray(milky["pole"], float), milky.get("dense", 0.5), milky.get("power", 1.0), milky.get("tint", (1, 0.86, 0.72))
        n = n / np.linalg.norm(n)
        m = int(count * 6 * dense)
        d[:m] -= n * (d[:m] @ n)[:, None] * rng.uniform(0.75, 1.0, (m, 1))
    d /= np.linalg.norm(d, axis=1)[:, None]
    cam = np.array(bpy.context.scene.camera.matrix_world)[:3, :3]
    lens = bpy.context.scene.camera.data
    c = d @ cam
    ok = c[:, 2] < -0.05
    c = c[ok]
    f = lens.lens / lens.sensor_width * r.w
    px, py = r.w / 2 + c[:, 0] / -c[:, 2] * f, r.h / 2 - c[:, 1] / -c[:, 2] * f
    ok = (px > 2) & (px < r.w - 3) & (py > 2) & (py < r.h - 3)
    px, py = px[ok], py[ok]
    mag = rng.pareto(1.55, len(px)) * 0.05 + 0.02
    mag = np.minimum(mag, 5.0)
    warm = rng.normal(0, 0.16, len(px))
    layer = np.zeros_like(img)
    col = np.stack([1 + warm, np.ones_like(warm), 1 - warm], -1) * mag[:, None]
    ix, iy = px.astype(int), py.astype(int)
    np.add.at(layer, (iy, ix), col)
    scale = r.w / 2700
    big = k.blur(layer, 0.85 * scale + 0.25) * (6.0 * scale * scale + 0.6)
    big += k.blur(np.where(layer > 0.6, layer, 0), 3.2 * scale) * 9 * scale * scale
    if milky is not None:
        lat = r.dir @ n
        e1 = np.cross(n, [0.3, 0.2, 0.93])
        e1 /= np.linalg.norm(e1)
        lon = np.arctan2(r.dir @ np.cross(n, e1), r.dir @ e1)
        u = lon.astype(np.float32) * 3
        v = lat.astype(np.float32) * 5
        cloud = k.fbm(u * 1.3 + 3, v * 1.3, 9, seed + 3, 0.66)
        dust = k.fbm(u * 1.5 + 11 + 0.3 * cloud, v * 2.0 + 5, 10, seed + 9, 0.68)
        core = np.exp(-((lat / 0.17) ** 2)) * (0.75 + 1.2 * cloud)
        lane = smooth(-0.12, 0.42, dust + 0.3 * np.exp(-(((lat + 0.02) / 0.05) ** 2)))
        glow = np.clip(core, 0, 2) * (1 - 0.74 * lane)
        big = big * (1 - 0.6 * lane * np.exp(-((lat / 0.2) ** 2)))[..., None]
        big += (glow[..., None] * np.asarray(tint, np.float32) + (np.exp(-((lat / 0.42) ** 2)) * 0.12)[..., None] * np.array([0.6, 0.75, 1.0])) * power * 0.09
    fade = smooth(below - 0.02, below + 0.34, r.dir[..., 2]) if below is not None else 1.0
    return img + big * (bright * fade * r.sky)[..., None]


# --------------------------------------------------------------------------- 2026 / Dolomites


@scene("2026/Dolomites", "sea-of-fog", exif="100|F8|1/125|70|2026-05-16 05:41:12")
def sea_of_fog(w, h, q):
    x, y, z, cell = mountain(23, height=17, freq=5.2, warp=0.8, steps=q(240))
    lay_terrain(x, y, z, cell, snowline=14, soft=3, green=(0.03, 0.05, 0.024), treeline=9)
    s = sun_dir(4, 24)
    sky(4, 24, 0.26, aerosol=1.6, clouds={"cover": 0.46, "stretch": 6, "light": (2.4, 1.15, 0.62), "dark": (0.5, 0.36, 0.46), "seed": 4})
    sun(4, 24, 4.0, (1, 0.56, 0.3), 1.2)
    camera((-4, -57, 15.5), (3, 10, 7.2), 38)
    r = Shot(w, h, q.samples)
    p = r.hit()
    wave = np.clip(1 + 1.6 * k.fbm(np.clip(p[..., 0], -900, 900) * 0.12, np.clip(p[..., 1], -900, 900) * 0.12, 5, 2), 0.25, 2.4)
    r.haze(1.5, (0.62, 0.6, 0.72), s, (0.8, 0.42, 0.2), 9, height=0.75, base=5.0, wave=wave, horizon=0.02)
    r.haze(0.006, (0.42, 0.42, 0.56), s, (0.8, 0.4, 0.2), 14)
    return develop(r.rgb, -0.1, temp=0.03, tint=0, sat=1.12, contrast=0.3, shadows=(-0.012, 0, 0.022))


@scene("2026/Dolomites", "alpenglow", exif="200|F8|1/60|135|2026-05-16 20:47:33")
def alpenglow(w, h, q):
    x, y, z, cell = mountain(15, size=100, height=24, freq=4.0, warp=0.7, steps=q(240), valley=0.55,
                             shape=lambda u, v: smooth(0.13, 0.5, np.hypot(u * 1.05, (v + 0.3) * 1.25)) * 1.25)
    lay_terrain(x, y, z, cell, snowline=8.5, soft=3, rock=(0.15, 0.13, 0.13), warm=(0.3, 0.2, 0.16))
    sky(2.5, 150, 0.3, aerosol=1.4, disc=False, clouds={"cover": 0.44, "stretch": 5, "light": (1.5, 0.72, 0.66), "dark": (0.5, 0.42, 0.56), "seed": 9})
    sun(7, 128, 5.4, (1, 0.4, 0.26), 0.8)
    camera((-1, -44, 2.5), (4.5, 10, 11.4), 58)
    r = Shot(w, h, q.samples)
    r.haze(0.0036, (0.6, 0.62, 0.86), horizon=0.02)
    return develop(r.rgb, -0.1, temp=0.0, tint=-0.01, sat=1.1, contrast=0.3, shadows=(-0.005, 0, 0.025))


@scene("2026/Dolomites", "amber-ridges", (2700, 1520), exif="100|F11|1/30|200|2026-05-17 05:12:48")
def amber_ridges(w, h, q):
    x, y, z, cell = mountain(31, height=11, freq=8.5, warp=1.0, steps=q(140))
    lay_terrain(x, y, z, cell, snowline=60, green=(0.02, 0.032, 0.022), treeline=40)
    s = sun_dir(1.5, 8)
    sky(1.5, 8, 0.3, aerosol=1.8, disc=False)
    camera((0, -59, 12.5), (1.5, 20, 6.4), 58)
    r = Shot(w, h, q.samples)
    r.haze(0.013, (0.5, 0.62, 0.86), s, (0.45, 0.24, 0.12), 22, horizon=0.03)
    r.haze(0.06, (0.55, 0.64, 0.86), s, (0.4, 0.2, 0.1), 16, height=0.9, base=2.6)
    return develop(r.rgb, -0.45, temp=-0.01, tint=0, sat=1.12, contrast=0.25, shadows=(-0.01, 0.0, 0.03))


@scene("2026/Dolomites", "north-face", (1800, 2700), exif="100|F8|1/500|85|2026-05-18 10:22:05")
def north_face(w, h, q):
    x, y, z, cell = mountain(47, height=27, freq=3.0, warp=0.6, steps=q(260), sharp=1.1)
    lay_terrain(x, y, z, cell, snowline=8, soft=4, steep=0.6, rock=(0.1, 0.1, 0.105), warm=(0.18, 0.165, 0.15))
    sky(32, 105, 0.12, clouds={"cover": 0.62, "stretch": 1.6, "light": (6, 6, 6), "dark": (1.1, 1.1, 1.2), "seed": 21, "soft": 0.3, "low": 0.1})
    sun(30, 105, 4.6, (1, 0.97, 0.92), 0.5)
    camera((6, -50, 15), (-4, 12, 16), 42)
    r = Shot(w, h, q.samples)
    r.haze(0.0035, (0.7, 0.7, 0.72), horizon=0.02)
    r.haze(0.05, (0.85, 0.85, 0.85), height=1.8, base=3)
    return develop(r.rgb, -0.35, temp=0, tint=0, sat=1, contrast=0.55, mono=(0.5, 0.35, 0.15), vignette=0.4, grain=0.02, black=0.02)


@scene("2026/Dolomites", "mirror-lake", exif="100|F11|1/25|24|2026-05-18 05:58:21")
def mirror_lake(w, h, q):
    def basin(u, v):
        d = np.hypot(u * 1.05, (v + 0.3) * 1.25)
        return smooth(0.13, 0.5, d) * 1.25

    x, y, z, cell = mountain(15, size=100, height=24, freq=4.0, warp=0.7, steps=q(240), shape=basin, valley=0.55)
    z = np.maximum(z, -0.6)
    lay_terrain(x, y, z, cell, snowline=10, soft=3, green=(0.05, 0.075, 0.025), treeline=6.5)
    water((0.006, 0.022, 0.024), ripple=0.002, scale=(1.5, 7.0), size=100)
    at = ground(x, y, z)
    nm = leaf_mat("needles", (0.006, 0.014, 0.008), (0.022, 0.04, 0.016), 0.2)
    trees = [conifer(i, 1.0, 24, 9, 0.15, nm) for i in range(5)]

    def wood(px, py, rng):
        g = at(px, py)
        n = k.fbm(px * 0.13, py * 0.13, 4, 3) + rng.uniform(-0.2, 0.2, len(px))
        return (np.hypot(px, py + 44) > 15) & (g > 0.04) & (g < 5.5) & (n > -0.14 + g * 0.05)

    forest(k.scatter(q.count(15000), (-34, -44, 34, 22), 0.27, 3, wood), at, trees, (0.3, 0.55), 5)
    sky(7, 128, 0.2, clouds={"cover": 0.5, "stretch": 3.4, "light": (2.4, 1.4, 1.05), "dark": (0.7, 0.6, 0.78), "seed": 13, "soft": 0.24})
    sun(8, 128, 5.6, (1, 0.62, 0.38), 0.6)
    camera((-1, -44, 0.42), (1.5, 10, 5.2), 26)
    r = Shot(w, h, q.samples)
    r.haze(0.003, (0.6, 0.64, 0.8), sun_dir(7, 128), (0.4, 0.22, 0.1), 6, horizon=0.015)
    r.haze(0.01, (0.8, 0.78, 0.86), height=0.2, base=0.0)
    return develop(r.rgb, -0.1, temp=0.02, tint=0, sat=1.15, contrast=0.32, shadows=(-0.01, 0, 0.018))


# --------------------------------------------------------------------------- 2026 / Iceland


def curtain(path, low, high, hue, power, seed, n=700, rows=60):
    """One curtain of northern lights: a bent sheet that only adds light."""
    t = np.linspace(0, 1, n, dtype=np.float32)
    px, py = path(t)
    fold = k.fbm(t * 9, t * 0 + seed, 5, seed) * 7
    v = np.linspace(0, 1, rows, dtype=np.float32)
    tt, vv = np.meshgrid(t, v)
    x = np.broadcast_to(px, tt.shape) + fold * 0.6
    y = np.broadcast_to(py + fold, tt.shape)
    top = 1 + 0.35 * k.fbm(t * 7, t * 0 + 3, 4, seed + 1)
    z = low + (high - low) * vv * top + k.fbm(tt * 5, tt * 0, 3, seed + 2) * 2.2
    rays = np.clip(0.55 + 1.1 * k.fbm(tt * 34, vv * 0.4, 6, seed + 3, 0.62), 0, 2) ** 1.5
    patch = smooth(-0.35, 0.3, k.fbm(tt * 4, vv * 0.2 + 9, 3, seed + 4)) * smooth(0, 0.08, tt) * smooth(1, 0.92, tt)
    fall = smooth(0, 0.05, vv) * np.exp(-vv * 3.3)
    e = rays * patch * fall * power
    a, b = np.asarray(hue[0]), np.asarray(hue[1])
    c = a + (b - a) * smooth(0.12, 0.65, vv)[..., None]
    m = Mat("curtain")
    em = m.n("Emission", Color=(m.attr("tone"), "Color"), Strength=(m.attr("e"), "Fac"))
    m.out(m.n("AddShader", **{"0": em, "1": m.n("BsdfTransparent")}))
    o = add(k.grid_mesh("curtain", x, y, z, m.m, {"tone": c, "e": e}))
    o.visible_diffuse = True
    return o


GREEN, VIOLET, TEAL = (0.1, 1.0, 0.36), (0.42, 0.16, 0.95), (0.06, 0.85, 0.62)


@scene("2026/Iceland", "aurora-fjord", samples=160, exif="3200|F2.8|6|16|2026-02-20 23:14:09", lens="14-24mm F2.8")
def aurora_fjord(w, h, q):
    x, y, z, cell = mountain(5, size=110, height=15, freq=4.2, warp=0.7, steps=q(200), valley=1.0,
                             shape=lambda u, v: smooth(0.12, 0.5, np.hypot(u * 0.75, (v + 0.32) * 1.2)) * 1.2)
    lay_terrain(x, y, z, cell, snowline=2.2, soft=2, steep=0.66, rock=(0.05, 0.05, 0.055), warm=(0.07, 0.065, 0.06))
    water(ripple=0.006, scale=(1.2, 5.0), size=110)
    curtain(lambda t: (-70 + 150 * t, 46 + 26 * np.sin(t * 5.2)), 15, 62, (GREEN, VIOLET), 1.7, 3)
    curtain(lambda t: (-40 + 120 * t, 74 - 30 * t + 12 * np.sin(t * 7)), 22, 70, (GREEN, TEAL), 0.85, 11)
    backdrop_night()
    camera((0, -44, 0.6), (2, 10, 10.5), 17)
    r = Shot(w, h, q.samples)
    r.haze(0.004, (1, 1.2, 1.2), horizon=0.03)
    img = stars(r, r.rgb * 1.0, 3600, 8, 0.75)
    return develop(img, 0.9, auto=False, temp=-0.02, tint=0, sat=1.12, contrast=0.22, glow_at=0.6, glow_amount=0.05, grain=0.02, shadows=(-0.005, 0.0, 0.015))


def backdrop_night(low=(0.012, 0.022, 0.035), high=(0.004, 0.007, 0.016), strength=1.0):
    k.backdrop(low, strength, high)


@scene("2026/Iceland", "aurora-peak", (1800, 2700), samples=160, exif="2500|F2.8|8|20|2026-02-21 00:02:41", lens="14-24mm F2.8")
def aurora_peak(w, h, q):
    x, y, z, cell = mountain(61, size=90, height=20, freq=2.6, warp=0.5, steps=q(200), sharp=1.3,
                             shape=lambda u, v: np.exp(-((u - 0.02) ** 2 + (v - 0.05) ** 2) * 16) * 1.3 + 0.12)
    lay_terrain(x, y, z, cell, snowline=1.5, soft=2, steep=0.62, rock=(0.05, 0.05, 0.055), warm=(0.07, 0.065, 0.06))
    curtain(lambda t: (-46 + 90 * t, 40 + 24 * np.sin(t * 6 + 1)), 18, 84, (GREEN, VIOLET), 1.6, 21)
    curtain(lambda t: (-60 + 100 * t, 58 + 14 * np.sin(t * 8)), 20, 80, (TEAL, VIOLET), 0.8, 29)
    backdrop_night()
    sun(34, 200, 0.05, (0.7, 0.85, 1), 0.6)
    camera((-3, -40, 4.5), (1, 10, 21), 18)
    r = Shot(w, h, q.samples)
    r.haze(0.005, (1, 1.2, 1.2), horizon=0.03)
    img = stars(r, r.rgb, 4200, 14, 0.8)
    return develop(img, 0.9, auto=False, temp=-0.02, tint=0, sat=1.12, contrast=0.22, glow_at=0.6, glow_amount=0.05, grain=0.02)


def ice_mat():
    m = Mat("ice")
    co = (m.n("NewGeometry"), "Position")
    b = m.n("Bump", Strength=0.5, Distance=0.12, Height=m.noise(2.2, 9, 0.62, co))
    c = m.mix((m.attr("deep"), "Fac"), rgb(0.86, 0.92, 0.96), rgb(0.1, 0.42, 0.66))
    p = m.n("BsdfPrincipled", Base_Color=c, Roughness=0.32, Normal=b)
    m.put(p, "Subsurface Weight", 0.55)
    m.put(p, "Subsurface Radius", (0.12, 0.5, 0.9))
    m.put(p, "Subsurface Scale", 0.8)
    return m.out(p)


@scene("2026/Iceland", "glacier-lagoon", exif="100|F11|1/80|35|2026-02-22 09:36:50")
def glacier_lagoon(w, h, q):
    n = 1300 if not q.preview else 700
    a = np.linspace(-45, 45, n, dtype=np.float32)
    x, y = np.meshgrid(a, a + 28)
    base = k.fbm(x * 0.075 + 3, y * 0.075, 3, 12) + 0.22 * k.fbm(x * 0.4, y * 0.4, 3, 5)
    mask = smooth(0.17, 0.27, base - 0.1 * np.exp(-((x - 2) ** 2 + (y + 12) ** 2) / 60))
    ridge = k.ridged(x * 0.16, y * 0.16 + 5, 7, 9, 0.5)
    cut = np.abs(((x * 0.5 + y * 0.35 + 2.2 * k.fbm(x * 0.2, y * 0.2, 3, 4)) % 1.0) - 0.5)
    z = mask * (0.6 + 4.6 * ridge ** 1.3) - 0.35 * (1 - mask) - mask * 0.35 * smooth(0.14, 0.02, cut)
    z += mask * 0.14 * k.fbm(x * 1.4, y * 1.4, 6, 31)
    deep = np.clip(smooth(0.2, 0.0, cut) * 0.7 + smooth(1.4, 0.1, z) * 0.75 + 0.6 * k.fbm(x * 0.5, z * 2.2, 4, 6), 0, 1)
    add(k.grid_mesh("ice", x, y, z, ice_mat(), {"deep": deep}))
    mx, my, mz, cell = mountain(77, size=220, height=26, freq=4, steps=q(150), shape=lambda u, v: smooth(0.2, 0.44, v + 0.12))
    lay_terrain(mx, my + 60, mz - 0.6, cell, snowline=6, soft=4, rock=(0.06, 0.065, 0.075), warm=(0.08, 0.08, 0.08))
    water((0.004, 0.02, 0.026), 0.02, 0.012, (1.0, 3.4), 500)
    sky(10, 300, 0.16, clouds={"cover": 0.72, "stretch": 3.5, "light": (3.4, 3.1, 3.1), "dark": (1.4, 1.5, 1.8), "seed": 33, "soft": 0.4})
    sun(11, 300, 2.6, (1, 0.8, 0.66), 2.0)
    camera((0, -26, 2.1), (1, 20, 2.3), 33)
    r = Shot(w, h, q.samples)
    r.haze(0.008, (0.8, 0.88, 1), horizon=0.05)
    return develop(r.rgb, -0.15, temp=-0.02, tint=0, sat=1.12, contrast=0.28)


@scene("2026/Iceland", "sea-stacks", (2700, 1800), exif="50|F13|30|24|2026-02-23 18:20:17")
def sea_stacks(w, h, q):
    n = 1200 if not q.preview else 700
    a = np.linspace(-40, 40, n, dtype=np.float32)
    x, y = np.meshgrid(a, a + 30)
    z = np.full_like(x, -1.0)
    for i, (cx, cy, hh, r0) in enumerate([(7.5, 26, 15, 3.0), (12.6, 31, 10, 2.4), (15.8, 25, 5.2, 1.5), (-15, 42, 8, 4.4), (3.2, 24, 3.0, 1.0)]):
        d = np.hypot(x - cx, (y - cy)) / r0 + 0.38 * k.fbm(x * 0.35, y * 0.35, 5, i)
        z = np.maximum(z, hh * smooth(1.25, 0.32, d) ** 0.8 * (1 + 0.22 * k.fbm(x * 0.9, y * 0.9, 6, i + 9)) - 0.8)
    shore = smooth(0.0, -14, y + 5 + 3 * k.fbm(x * 0.12, y * 0.12, 4, 8)) * 1.5 - 0.55
    rocks = k.fbm(x * 0.55, y * 0.55, 6, 44)
    z = np.maximum(z, shore + 1.5 * smooth(0.12, 0.5, rocks) * smooth(6, -6, y) - 0.12)
    lay_terrain(x, y, z, 80 / n, snowline=99, rock=(0.014, 0.014, 0.016), warm=(0.03, 0.026, 0.024), bump=0.7, scale=2.2)
    water((0.02, 0.028, 0.035), 0.22, 0.03, (0.35, 0.9), 900, detail=2)
    sky(1.6, 350, 0.32, aerosol=1.7, disc=False, clouds={"cover": 0.55, "stretch": 14, "light": (2.4, 1.05, 0.62), "dark": (0.42, 0.34, 0.44), "seed": 17, "soft": 0.35})
    camera((-3, -9, 2.4), (3.5, 24, 4.6), 26)
    r = Shot(w, h, q.samples)
    s = sun_dir(1.6, 350)
    r.haze(0.005, (0.6, 0.6, 0.78), s, (0.4, 0.2, 0.1), 10, horizon=0.04)
    r.haze(0.09, (0.8, 0.78, 0.9), height=0.4, base=-0.1)
    return develop(r.rgb, -0.45, temp=0.02, tint=0, sat=1.15, contrast=0.3, shadows=(-0.005, 0, 0.025))


@scene("2026/Iceland", "lighthouse", (1800, 2250), exif="400|F4|1/8|50|2026-02-23 19:05:44")
def lighthouse(w, h, q):
    n = 1000 if not q.preview else 600
    a = np.linspace(-60, 60, n, dtype=np.float32)
    x, y = np.meshgrid(a, a + 30)
    edge = (x - 2) * 0.9 + 9 * k.fbm(x * 0.03, y * 0.03, 5, 3) + 3 * k.fbm(x * 0.2, y * 0.2, 5, 5)
    top = 8.5 + 2.2 * k.fbm(x * 0.05, y * 0.05, 4, 6) + 0.05 * y
    z = np.where(edge > -40, smooth(-9, 3, edge) * top, 0) - 1.2
    z += smooth(-14, -4, edge) * 1.6 * k.ridged(x * 0.16, y * 0.16, 6, 8) * smooth(6, -2, edge)
    grass = smooth(2, 5, edge)
    cell = 120 / n
    c, s = rock_and_snow(x, y, z, cell, 99, rock=(0.03, 0.03, 0.034), warm=(0.06, 0.052, 0.045))
    gc = np.array([0.045, 0.06, 0.02]) * (1 + 0.8 * k.fbm(x * 0.7, y * 0.7, 5, 9)[..., None])
    c = c * (1 - grass[..., None]) + gc * grass[..., None]
    add(k.grid_mesh("cliff", x, y, z, terrain_mat(bump=0.8, scale=1.6), {"tone": c.astype(np.float32), "snow": s * 0}))
    at = ground(x, y - 30, z)
    lx, ly = 14.0, 34.0
    g = float(at(lx, ly - 30)) - 0.2
    white, red, dark = plain("white", (0.72, 0.7, 0.66), 0.7), plain("red", (0.42, 0.03, 0.02), 0.5), plain("dark", (0.03, 0.03, 0.035), 0.4, 0.6)
    for i in range(4):
        k.prim("cone", white if i % 2 == 0 else red, radius1=2.1 - i * 0.2, radius2=1.9 - i * 0.2, depth=3.6, vertices=96, location=(lx, ly, g + 1.8 + i * 3.6))
    t = g + 14.4
    k.prim("cylinder", dark, radius=2.0, depth=0.25, vertices=64, location=(lx, ly, t + 0.1))
    for i in range(20):
        an = i / 20 * 2 * math.pi
        k.prim("cylinder", dark, radius=0.035, depth=1.0, vertices=8, location=(lx + 1.9 * math.cos(an), ly + 1.9 * math.sin(an), t + 0.7))
    for zz in (0.75, 1.2):
        k.prim("torus", dark, major_radius=1.9, minor_radius=0.04, major_segments=64, location=(lx, ly, t + zz))
    k.prim("cylinder", k.glow("lamp", (1, 0.72, 0.36), 26), radius=0.75, depth=1.7, vertices=32, location=(lx, ly, t + 1.1))
    for i in range(8):
        an = i / 8 * 2 * math.pi
        k.prim("cylinder", dark, radius=0.05, depth=1.9, vertices=8, location=(lx + 1.05 * math.cos(an), ly + 1.05 * math.sin(an), t + 1.15))
    k.prim("cone", red, radius1=1.45, radius2=0.1, depth=1.2, vertices=64, location=(lx, ly, t + 2.7))
    k.prim("cube", white, False, size=1, scale=(7, 4.4, 3.0), location=(lx + 6.6, ly + 1, g + 1.5))
    roof = mesh("roof", [(-3.9, -2.6, 0), (3.9, -2.6, 0), (3.9, 2.6, 0), (-3.9, 2.6, 0), (-3.9, 0, 1.9), (3.9, 0, 1.9)],
                [(0, 1, 5, 4), (2, 3, 4, 5)], red, False)
    add(roof, (lx + 6.6, ly + 1, g + 3.0))
    for wx in (4.6, 6.8, 8.8):
        k.prim("cube", k.glow("window", (1, 0.62, 0.26), 7), False, size=1, scale=(0.75, 0.1, 1.0), location=(lx + wx, ly - 1.22, g + 1.7))
    water((0.01, 0.016, 0.022), 0.1, 0.1, (0.3, 0.8), 3000)
    sky(-1.5, 332, 1.9, aerosol=1.3, disc=False, clouds={"cover": 0.5, "stretch": 5, "light": (0.55, 0.22, 0.17), "dark": (0.055, 0.055, 0.085), "seed": 41, "soft": 0.35})
    camera((-7, -22, 7.0), (9.5, 30, 11.8), 34)
    r = Shot(w, h, q.samples)
    r.haze(0.0035, (0.8, 0.85, 1), horizon=0.03)
    return develop(r.rgb, -0.9, temp=0.0, tint=0, sat=1.12, contrast=0.24, glow_amount=0.16, shadows=(-0.01, 0.0, 0.03))


# --------------------------------------------------------------------------- 2025 / Coast


def ocean(mat, size=60, res=15, wave=0.6, chop=1.0, wind=9.0, repeat=6, seed=1, smallest=0.01, loc=(0, 0, 0), direction=0.0, align=0.2):
    o = k.prim("plane", mat, size=1, location=(0, 0, 0))
    k.modifier(o, "OCEAN", geometry_mode="GENERATE", resolution=res, viewport_resolution=res, spatial_size=size, size=1.0, repeat_x=repeat,
               repeat_y=repeat, wave_scale=wave, choppiness=chop, wind_velocity=wind, wave_scale_min=smallest, random_seed=seed, time=3.0,
               wave_direction=direction, wave_alignment=align)
    o.location = (loc[0] - size * repeat / 2, loc[1] - size * repeat / 2, loc[2])
    for poly in o.data.polygons:
        poly.use_smooth = True
    m = k.modifier(o, "NODES") if False else None
    return o, m


def sea_mat(deep=(0.004, 0.02, 0.028), rough=0.06, ripple=0.03, scale=2.4):
    m = Mat("sea")
    co = (m.n("NewGeometry"), "Position")
    b = m.n("Bump", Strength=0.6, Distance=ripple, Height=m.noise(scale, 6, 0.6, co))
    return m.out(m.n("BsdfPrincipled", Base_Color=rgb(*deep), Roughness=rough, IOR=1.333, Normal=b))


@scene("2025/Coast", "last-light", exif="100|F8|1/200|50|2025-09-14 19:31:26")
def last_light(w, h, q):
    ocean(sea_mat((0.006, 0.03, 0.036)), 70, q.level(20, 12), 0.75, 1.1, 8, 9, 3)
    k.plane(9000, sea_mat(rough=0.2), (0, 0, -0.6))
    s = sun_dir(2.6, 4)
    sky(2.6, 4, 0.3, aerosol=1.8, size=1.1, clouds={"cover": 0.53, "stretch": 4.5, "light": (2.8, 1.1, 0.5), "dark": (0.46, 0.3, 0.38), "seed": 55, "soft": 0.26})
    camera((0, -40, 2.6), (2, 40, 3.8), 42)
    r = Shot(w, h, q.samples)
    r.haze(0.0014, (0.8, 0.75, 0.8), s, (0.5, 0.25, 0.1), 14, horizon=0.01)
    return develop(r.rgb, -0.45, temp=0.02, sat=1.15, contrast=0.28, glow_amount=0.1, shadows=(-0.005, 0.0, 0.02))


@scene("2025/Coast", "old-pier", (2700, 1800), exif="50|F16|120|24|2025-09-15 07:02:10")
def old_pier(w, h, q):
    m = Mat("post")
    co = (m.n("NewGeometry"), "Position")
    n = m.noise(3.0, 8, 0.65, co)
    c = m.ramp(n, [(0.3, (0.012, 0.012, 0.013)), (0.7, (0.075, 0.07, 0.065))])
    wood = m.out(m.n("BsdfPrincipled", Base_Color=c, Roughness=0.85, Normal=m.n("Bump", Strength=0.8, Distance=0.05, Height=n)))
    rng = np.random.default_rng(4)
    for i in range(34):
        for side in (-1, 1):
            if rng.random() < 0.1 and i > 1:
                continue
            top = rng.uniform(0.75, 1.35)
            k.prim("cylinder", wood, radius=0.13 * rng.uniform(0.85, 1.15), depth=top + 1, vertices=24,
                   location=(side * 0.95 + rng.normal(0, 0.03), i * 1.75, top / 2 - 0.5), rotation=(rng.normal(0, 0.03), rng.normal(0, 0.03), 0))
    water((0.03, 0.03, 0.03), 0.16, 0.012, (0.5, 1.2), 4000, detail=2)
    sky(24, 200, 0.2, disc=False, clouds={"cover": 0.75, "stretch": 9, "light": (4.2, 4.2, 4.2), "dark": (1.4, 1.4, 1.5), "seed": 8, "soft": 0.5, "low": 0.2})
    camera((0.25, -5.6, 2.1), (-0.05, 22, 0.35), 30)
    r = Shot(w, h, q.samples)
    r.haze(0.03, (1.0, 1.0, 1.0), horizon=0.09)
    return develop(r.rgb, 0.45, sat=1, contrast=0.35, mono=(0.3, 0.5, 0.2), vignette=0.55, grain=0.014, black=0.01)


@scene("2025/Coast", "from-above", (2160, 2700), exif="100|F5.6|1/800|24|2025-09-16 11:48:39", lens="24mm F2.8")
def from_above(w, h, q):
    n = 1500 if not q.preview else 800
    a = np.linspace(-50, 50, n, dtype=np.float32)
    x, y = np.meshgrid(a, a * 1.25)
    line = x + 11 * k.fbm(x * 0.02 + 4, y * 0.022, 3, 2) * 2 - 6
    bed = -line * 0.11 + 0.5 * k.fbm(x * 0.09, y * 0.09, 5, 3)
    tide = np.zeros_like(x)
    for i, (at, wd, ph) in enumerate([(-1.5, 2.6, 0.0), (7.5, 1.6, 3.1), (15.5, 1.3, 7.7), (24, 1.0, 12.4)]):
        d = line - at - 5.5 * k.fbm(y * 0.045 + ph, y * 0 + i, 4, 10 + i) - 1.1 * k.fbm(x * 0.35, y * 0.35, 4, 20 + i)
        lace = 0.5 + 0.9 * k.fbm(x * 0.6 + i * 5, y * 0.6, 7, 30 + i, 0.62)
        crest = np.exp(-((d / 0.42) ** 2)) * 1.25
        tail = np.where(d < 0, np.exp(d / wd), 0) * smooth(0.36, 0.78, lace + 0.55 * np.exp(d / (wd * 0.35)) * (d < 0))
        tide = np.maximum(tide, np.clip(crest + tail, 0, 1) * (0.55 + 0.45 * smooth(-0.3, 0.2, k.fbm(y * 0.06 + ph, x * 0, 3, 40 + i))))
    depth = np.clip(line - 1, 0, 60)
    wet = smooth(-9, 0, line)
    sand = np.array([0.62, 0.47, 0.32]) * (1 + 0.16 * k.fbm(x * 0.5, y * 0.5, 7, 5)[..., None])
    sand = sand * (1 - 0.5 * wet[..., None])
    t = np.exp(-depth[..., None] * np.array([0.34, 0.085, 0.06]))
    sea = np.array([0.004, 0.075, 0.11]) * (1 - t) + sand * t * np.array([0.72, 0.98, 0.95])
    sea *= (1 + 0.22 * k.fbm(x * 0.25, y * 0.12, 6, 6)[..., None])
    c = np.where((line > 0.5)[..., None], sea, sand)
    c = c * (1 - tide[..., None]) + 0.88 * tide[..., None]
    z = np.where(line > 0, 0.09 * k.fbm(x * 0.5, y * 0.22, 6, 8), 0.05 * k.fbm(x * 1.2, y * 1.2, 5, 9) - line * 0.02) + tide * 0.14
    m = Mat("shore")
    b = m.n("Bump", Strength=0.5, Distance=0.05, Height=m.noise(3.0, 9, 0.6, (m.n("NewGeometry"), "Position")))
    wetness = m.n("MapRange", **{"Value": (m.attr("wet"), "Fac"), "To_Min": 0.9, "To_Max": 0.28})
    p = m.n("BsdfPrincipled", Base_Color=(m.attr("tone"), "Color"), Roughness=wetness, Normal=b)
    add(k.grid_mesh("shore", x, y, z, m.out(p), {"tone": c.astype(np.float32), "wet": np.clip(wet - tide, 0, 1)}))
    sky(48, 250, 0.09)
    sun(42, 250, 4.0, (1, 0.96, 0.9), 0.5)
    camera((9, -4, 58), (9, 0, 0), 36)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, 0.35, temp=0.01, sat=1.16, contrast=0.22, vignette=0.2)


@scene("2025/Coast", "swell", (2700, 1800), exif="200|F5.6|1/1600|400|2025-09-16 08:19:02")
def swell(w, h, q):
    ocean(sea_mat((0.004, 0.05, 0.062), 0.08, 0.02, 5), 50, q.level(24, 13), 2.1, 1.35, 13, 5, 9, align=0.8)
    s = sun_dir(9, 330)
    sky(9, 330, 0.24, aerosol=1.6)
    sun(9, 330, 2.4, (1, 0.74, 0.5), 0.7)
    camera((0, -46, 3.4), (4, 30, 0.4), 120, 4.0, 52)
    r = Shot(w, h, q.samples)
    r.haze(0.0035, (0.85, 0.86, 0.95), s, (0.3, 0.15, 0.06), 10, horizon=0.02)
    return develop(r.rgb, -0.5, sat=1, contrast=0.6, mono=(0.35, 0.45, 0.2), vignette=0.45, grain=0.016)


# --------------------------------------------------------------------------- 2025 / Namibia


def dunes(size=400, n=1500, seed=1, amp=26, waves=3.2, turn=0.45, bend=1.6):
    """Dunes: a long rise to the crest, then the short slip face."""
    a = np.linspace(-0.5, 0.5, n, dtype=np.float32)
    u, v = np.meshgrid(a, a)
    z = np.zeros_like(u)
    for i, (f, am) in enumerate([(waves, 1.0), (waves * 2.3, 0.26), (waves * 5.1, 0.07)]):
        c, s = math.cos(turn + i * 0.35), math.sin(turn + i * 0.35)
        p = (u * c + v * s) * f + bend * k.fbm(u * 2.3 + i, v * 2.3 + seed, 3, seed + i) + 0.12 * k.fbm(u * 9, v * 9, 3, seed + 20 + i)
        t = p - np.floor(p)
        rise = np.where(t < 0.72, 0.5 - 0.5 * np.cos(np.pi * np.clip(t / 0.72, 0, 1)) ** 1, 0)
        rise = np.where(t < 0.72, (t / 0.72) ** 1.45, 1 - ((t - 0.72) / 0.28) ** 0.92)
        height = 0.45 + 0.75 * smooth(-0.4, 0.45, k.fbm(u * 2.6 + 7, v * 2.6 + i, 3, seed + 40 + i))
        z += rise * am * height
    z = z * amp
    return u * size, v * size, k.settle(k.blur(z, 1.1), size / n, 0.66, 40), size / n


def sand_mat(color=(0.62, 0.3, 0.12), ripple=0.05, scale=1.1, grains=True, warp=5.0, angle=0.5):
    m = Mat("sand")
    g = m.n("NewGeometry")
    rot = m.n("Mapping", Vector=(g, "Position"), Rotation=(0, 0, angle))
    wv = m.n("TexWave", {"wave_type": "BANDS", "bands_direction": "X", "wave_profile": "SIN"}, Vector=rot, Scale=scale, Distortion=warp, Detail=3.0,
             Detail_Scale=0.7, Detail_Roughness=0.55)
    m.put(wv, "Detail", 3.0)
    b = m.n("Bump", Strength=0.75, Distance=ripple, Height=wv)
    if grains:
        b = m.n("Bump", Strength=0.35, Distance=0.004, Height=m.noise(90, 4, 0.7, (g, "Position")), Normal=b)
    big = m.noise(0.03, 6, 0.6, (g, "Position"))
    c = m.mix(big, rgb(*[x * 0.8 for x in color]), rgb(*[min(1, x * 1.18) for x in color]))
    c = m.mix(m.math("MULTIPLY", (wv, 1), 0.25), c, rgb(*[x * 0.6 for x in color]))
    p = m.n("BsdfPrincipled", Base_Color=c, Roughness=0.85, Normal=b)
    m.put(p, "Specular IOR Level", 0.15)
    return m.out(p)


@scene("2025/Namibia", "red-dunes", exif="100|F9|1/250|85|2025-04-09 06:48:55")
def red_dunes(w, h, q):
    x, y, z, cell = dunes(420, 1500 if not q.preview else 800, 4, 34, 3.0, 0.35, 1.7)
    add(k.grid_mesh("dunes", x, y, z, sand_mat((0.6, 0.24, 0.085), 0.12, 0.34)))
    sky(11, 78, 0.16, aerosol=1.2)
    sun(12, 78, 5.0, (1, 0.74, 0.48), 0.5)
    camera((-10, -196, 50), (6, 40, 12), 52)
    r = Shot(w, h, q.samples)
    r.haze(0.0011, (0.95, 0.82, 0.74), sun_dir(11, 78), (0.3, 0.2, 0.1), 5, horizon=0.02)
    return develop(r.rgb, 0.05, temp=0.02, sat=1.08, contrast=0.3)


@scene("2025/Namibia", "ripples", (2700, 1800), exif="100|F11|1/160|35|2025-04-09 07:20:31")
def ripples(w, h, q):
    n = 1700 if not q.preview else 900
    a = np.linspace(-1, 1, n, dtype=np.float32)
    x, y = np.meshgrid(a * 6, a * 9 + 7)
    p = y * 5.2 + 0.9 * x + 3.4 * k.fbm(x * 0.35, y * 0.3, 4, 3) + 0.9 * k.fbm(x * 1.1, y * 0.9, 3, 5)
    t = p - np.floor(p)
    prof = np.where(t < 0.68, t / 0.68, 1 - (t - 0.68) / 0.32)
    prof = prof * prof * (3 - 2 * prof)
    z = prof * 0.05 * (0.75 + 0.5 * k.fbm(x * 0.8, y * 0.8, 3, 8)) + 1.0 * k.fbm(x * 0.13 + 2, y * 0.12, 3, 9) + smooth(5, 15, y) * 1.1
    m = Mat("sand")
    g = (m.n("NewGeometry"), "Position")
    b = m.n("Bump", Strength=0.55, Distance=0.006, Height=m.noise(110, 5, 0.75, g))
    c = m.mix(m.noise(70, 4, 0.8, g), rgb(0.5, 0.21, 0.08), rgb(0.74, 0.4, 0.19))
    pr = m.n("BsdfPrincipled", Base_Color=c, Roughness=0.9, Normal=b)
    add(k.grid_mesh("ripples", x, y, z, m.out(pr)))
    sky(14, 62, 0.15, aerosol=1.1)
    sun(13, 62, 5.0, (1, 0.77, 0.52), 0.5)
    camera((0, -1.6, 1.15), (0.3, 5.5, 0.05), 30, 8.0, 3.6)
    r = Shot(w, h, q.samples)
    r.haze(0.006, (0.95, 0.85, 0.8), horizon=0.02)
    return develop(r.rgb, 0.1, temp=0.02, sat=1.06, contrast=0.3)


@scene("2025/Namibia", "crest-lines", (2700, 1800), exif="100|F8|1/400|200|2025-04-10 17:33:18")
def crest_lines(w, h, q):
    x, y, z, cell = dunes(420, 1600 if not q.preview else 800, 17, 40, 2.4, 0.2, 2.1)
    add(k.grid_mesh("dunes", x, y, z, sand_mat((0.5, 0.42, 0.34), 0.1, 0.3)))
    sky(16, 88, 0.05)
    sun(16, 88, 5.0, (1, 0.95, 0.9), 0.5)
    camera((-20, -190, 88), (0, 0, 14), 70)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, -0.15, sat=1, contrast=0.6, mono=(0.6, 0.3, 0.1), vignette=0.35, grain=0.018)


@scene("2025/Namibia", "milky-way", (1800, 2700), samples=128, exif="6400|F1.8|15|14|2025-04-10 22:51:07", lens="14mm F1.8")
def milky_way(w, h, q):
    x, y, z, cell = dunes(420, 1400 if not q.preview else 800, 9, 30, 2.8, 1.1, 1.5)
    add(k.grid_mesh("dunes", x, y, z, sand_mat((0.36, 0.2, 0.11), 0.12, 0.3)))
    backdrop_night((0.03, 0.03, 0.036), (0.006, 0.009, 0.02))
    sun(24, 250, 0.3, (0.75, 0.85, 1), 0.6)
    camera((0, -190, 32), (10, 60, 118), 17)
    r = Shot(w, h, q.samples)
    img = stars(r, r.rgb, 9000, 6, 1.0, {"pole": (0.86, 0.32, 0.22), "dense": 0.55, "power": 0.95, "tint": (1.0, 0.78, 0.62)}, below=0.02)
    return develop(img, 1.05, auto=False, sat=1.12, contrast=0.3, glow_amount=0.02, grain=0.022, shadows=(0.0, 0.0, 0.012))


# --------------------------------------------------------------------------- 2025 / Provence


def lavender_tuft(seed, stalks=150):
    rng = np.random.default_rng(seed)
    v, f, tone = [], [], []

    def blade(a, b, wd, c0, c1):
        d = b - a
        s = np.cross(d, rng.normal(0, 1, 3))
        s = s / np.linalg.norm(s) * wd
        o = len(v)
        v.extend([a - s * 0.6, a + s * 0.6, a + d * 0.55 + s, a + d * 0.55 - s, b])
        f.extend([(o, o + 1, o + 2, o + 3), (o + 3, o + 2, o + 4, o + 4)])
        tone.extend([c0, c0, c1, c1, c1])

    for _ in range(stalks):
        th, r = rng.uniform(0, 6.3), abs(rng.normal(0, 0.42))
        lean = np.array([math.cos(th), math.sin(th), 0]) * min(r, 1.0)
        base = lean * 0.12
        ln = rng.uniform(0.42, 0.62) * (1 - 0.18 * r)
        up = lean * 0.62 + [0, 0, 1]
        up = up / np.linalg.norm(up)
        mid = base + up * ln
        blade(base, mid, 0.006, (0.03, 0.05, 0.02), (0.1, 0.13, 0.06))
        c = np.array([0.24, 0.12, 0.52]) * rng.uniform(0.6, 1.35) + rng.normal(0, 0.015, 3)
        c = np.clip(c, 0.01, 1)
        for j in range(4):
            blade(mid + up * (0.03 * j), mid + up * (0.03 * j + 0.055) + rng.normal(0, 0.006, 3), 0.014 - 0.002 * j, c * 0.7, c * 1.15)
    m = bpy.data.materials.get("lavender")
    if not m:
        b = Mat("lavender")
        col = (b.attr("tone"), "Color")
        m = b.out(b.n("MixShader", **{"0": 0.35, "1": b.n("BsdfPrincipled", Base_Color=col, Roughness=0.7), "2": b.n("BsdfTranslucent", Color=col)}))
    f = [q if q[2] != q[3] else (q[0], q[1], q[2], q[2]) for q in f]
    tri = np.array([(a, b2, c) for a, b2, c, d in f] + [(a, c, d) for a, b2, c, d in f if d != c])
    return mesh(f"lavender{seed}", v, tri, m, False, {"tone": np.array(tone)})


def lavender_field(q, rows, length, gap, start, at=lambda x, y: x * 0.0, seed=1):
    rng = np.random.default_rng(seed)
    tufts = [lavender_tuft(i, q.count(170)) for i in range(6)]
    for i in range(-rows, rows + 1):
        yy = start
        while yy < length:
            step = 0.42 if yy < 40 else 0.6
            yy += step * rng.uniform(0.85, 1.15)
            xx = i * gap + rng.normal(0, 0.05)
            s = rng.uniform(0.85, 1.2) * (1.0 if yy < 40 else 1.25)
            add(tufts[rng.integers(6)], (xx, yy, float(at(xx, yy))), (0, 0, rng.uniform(0, 6.3)), s)


def soil(size, color=(0.17, 0.105, 0.06), loc=(0, 0, 0)):
    m = Mat("soil")
    g = (m.n("NewGeometry"), "Position")
    n = m.noise(4.0, 10, 0.7, g)
    c = m.mix(n, rgb(*[x * 0.5 for x in color]), rgb(*[x * 1.4 for x in color]))
    return k.plane(size, m.out(m.n("BsdfPrincipled", Base_Color=c, Roughness=0.95, Normal=m.n("Bump", Strength=1.0, Distance=0.08, Height=n))), loc)


@scene("2025/Provence", "lavender-evening", exif="100|F11|1/60|24|2025-07-03 20:44:12")
def lavender_evening(w, h, q):
    lavender_field(q, 13, 75, 1.65, -1.0)
    soil(400)
    hx, hy, hz, cell = mountain(19, size=600, height=55, freq=4, steps=0, shape=lambda u, v: smooth(0.12, 0.4, v + 0.1))
    lay_terrain(hx, hy + 210, hz - 2, cell, snowline=999, rock=(0.05, 0.06, 0.03), warm=(0.07, 0.07, 0.04))
    s = sun_dir(3.5, 12)
    sky(3.5, 12, 0.28, aerosol=1.5, size=0.9, clouds={"cover": 0.52, "stretch": 4, "light": (2.7, 1.1, 0.6), "dark": (0.55, 0.36, 0.5), "seed": 71, "soft": 0.25})
    sun(4, 12, 4.4, (1, 0.6, 0.32), 0.8)
    camera((0.82, -4.6, 1.75), (0.95, 20, 0.45), 26)
    r = Shot(w, h, q.samples)
    r.haze(0.0032, (0.75, 0.66, 0.8), s, (0.5, 0.25, 0.1), 10, horizon=0.02)
    return develop(r.rgb, 0.1, temp=0.02, sat=1.14, contrast=0.24, shadows=(0.0, 0, 0.014))


@scene("2025/Provence", "cypress-hills", (2700, 1660), exif="200|F8|1/160|135|2025-07-05 06:21:47")
def cypress_hills(w, h, q):
    n = 1100 if not q.preview else 600
    a = np.linspace(-0.5, 0.5, n, dtype=np.float32)
    u, v = np.meshgrid(a, a)
    x, y = u * 900, v * 900 + 380
    z = 62 * (k.fbm(u * 5.2 + 1.7, v * 6.5, 3, 5) + 0.5) + smooth(0.1, 0.5, v) * 60
    fields = k.fbm(u * 9 + 3, v * 11, 2, 9)
    tilled = 0.5 + 0.5 * np.sin((u * 0.8 + v * 0.35 + 0.08 * k.fbm(u * 4, v * 4, 2, 4)) * 1400)
    c1, c2, c3 = np.array([0.1, 0.15, 0.025]), np.array([0.3, 0.23, 0.07]), np.array([0.05, 0.1, 0.02])
    s1, s2 = smooth(-0.02, 0.02, fields), smooth(0.2, 0.23, fields)
    c = c1 * (1 - s1[..., None]) + c2 * s1[..., None] * (0.82 + 0.3 * tilled[..., None])
    c = c * (1 - s2[..., None]) + c3 * s2[..., None]
    c = c * (1 + 0.4 * k.fbm(u * 60, v * 60, 5, 7)[..., None])
    add(k.grid_mesh("hills", x, y, z, terrain_mat(bump=0.5, scale=0.4), {"tone": c.astype(np.float32), "snow": z * 0}))
    at = ground(x, y - 380, z)
    lm = leaf_mat("cypress", (0.006, 0.012, 0.005), (0.018, 0.032, 0.01), 0.15)
    tree = [crown(i, 1, 10, 3600, 0.07, lm, 1.0) for i in range(4)]
    rng = np.random.default_rng(2)
    spots = []
    for i in range(26):
        t = i / 25
        spots.append((-62 + 92 * t + 6 * math.sin(t * 7), 150 + 190 * t, 1.0))
    for cx, cy in ((95, 210), (-130, 300), (40, 420), (150, 380)):
        spots += [(cx + rng.normal(0, 13), cy + rng.normal(0, 9), rng.uniform(0.6, 1.0)) for _ in range(11)]
    for sx, sy, f in spots:
        hh = rng.uniform(8.5, 12) * f
        add(tree[rng.integers(4)], (sx, sy, float(at(sx, sy - 380)) + hh * 0.42), (0, 0, rng.uniform(0, 6)), (hh * 0.15, hh * 0.15, hh * 0.72))
    s = sun_dir(7, 58)
    sky(7, 58, 0.24, aerosol=1.8)
    sun(8, 58, 4.4, (1, 0.72, 0.44), 0.7)
    camera((0, -60, 118), (0, 260, 42), 62)
    r = Shot(w, h, q.samples)
    r.haze(0.0007, (0.85, 0.8, 0.8), s, (0.4, 0.24, 0.1), 7, horizon=0.03)
    r.haze(0.011, (0.95, 0.88, 0.84), s, (0.4, 0.25, 0.12), 8, height=13, base=20)
    return develop(r.rgb, 0.1, temp=0.02, sat=1.1, contrast=0.26)


# --------------------------------------------------------------------------- 2025 / Forest


def spruces(q, box, dist, size, seed=3, keep=None, at=lambda x, y: x * 0.0, dense=True, dark=(0.008, 0.016, 0.009), bright=(0.03, 0.05, 0.018)):
    nm = leaf_mat("needles", dark, bright, 0.25)
    trees = [conifer(i, 1.0, 46 if dense else 28, 15 if dense else 10, 0.145, nm, 0.05 + 0.02 * i) for i in range(6)]
    pts = k.scatter(20000, box, dist, seed, keep)
    forest(pts, at, trees, size, seed + 1, 0.02)
    return pts


@scene("2025/Forest", "morning-fog", exif="200|F5.6|1/100|135|2025-10-11 07:36:14")
def morning_fog(w, h, q):
    n = 500
    a = np.linspace(-0.5, 0.5, n, dtype=np.float32)
    u, v = np.meshgrid(a, a)
    x, y = u * 700, v * 700 + 260
    z = smooth(-0.35, 0.5, v) * 95 + 34 * k.fbm(u * 5 + 2, v * 5, 5, 3) + 20 * np.abs(u) * smooth(-0.4, 0.2, v)
    lay_terrain(x, y, z, 1.4, snowline=999, rock=(0.03, 0.036, 0.018), warm=(0.05, 0.045, 0.025), bump=0.6, scale=0.8)
    at = ground(x, y - 260, z)
    spruces(q, (-210, 20, 210, 560), 6.4 if not q.preview else 8.5, (15, 27), at=lambda px, py: at(px, py - 260),
            keep=lambda px, py, rng: k.fbm(px * 0.012, py * 0.012, 3, 6) + rng.uniform(-0.12, 0.12, len(px)) > -0.16)
    sky(9, 20, 0.2, disc=False)
    camera((0, -70, 58), (0, 200, 62), 72)
    r = Shot(w, h, q.samples)
    p = r.hit()
    wave = np.clip(1 + 2.2 * k.fbm(p[..., 0] * 0.012, p[..., 1] * 0.009 + p[..., 2] * 0.03, 5, 12), 0.15, 3)
    r.haze(0.0034, (0.82, 0.92, 1.0), height=60, base=20, wave=np.where(r.sky, 1, wave), horizon=0.4)
    return develop(r.rgb, 0.0, temp=-0.05, sat=0.9, contrast=0.3, shadows=(-0.012, 0.004, 0.014), fade=0.02)


@scene("2025/Forest", "first-rays", (1800, 2700), exif="200|F4|1/200|70|2025-10-11 08:22:40")
def first_rays(w, h, q):
    rng = np.random.default_rng(8)
    bark = Mat("bark")
    g = (bark.n("NewGeometry"), "Position")
    st = bark.n("Mapping", Vector=g, Scale=(5, 5, 0.9))
    nn = bark.noise(2.2, 10, 0.68, st)
    c = bark.ramp(nn, [(0.3, (0.018, 0.013, 0.01)), (0.75, (0.12, 0.085, 0.06))])
    bark = bark.out(bark.n("BsdfPrincipled", Base_Color=c, Roughness=0.95, Normal=bark.n("Bump", Strength=1, Distance=0.09, Height=nn)))
    for px, py in k.scatter(400, (-26, 2, 26, 78), 4.3, 4, lambda px, py, rg: (np.abs(px - 0.6 - py * 0.03) > 1.5 + 0.02 * py)):
        rr = rng.uniform(0.2, 0.42)
        k.prim("cone", bark, radius1=rr, radius2=rr * 0.5, depth=32, vertices=20, location=(px, py, 15.6), rotation=(rng.normal(0, 0.02), rng.normal(0, 0.02), 0))
    lm = leaf_mat("beech", (0.07, 0.1, 0.015), (0.42, 0.2, 0.02), 0.6)
    crowns = [crown(i, 1, 16, q.count(5200), 0.05, lm, 0.8) for i in range(5)]
    for px, py in k.scatter(420, (-34, 0, 34, 84), 4.0, 6):
        add(crowns[rng.integers(5)], (px, py, rng.uniform(13, 24)), (0, 0, rng.uniform(0, 6)), rng.uniform(2.6, 4.2))
    for px, py in k.scatter(900, (-22, 0, 22, 60), 1.5, 9, lambda px, py, rg: (np.abs(px - 0.6 - py * 0.03) > 1.2) & (rg.random(len(px)) < 0.5)):
        add(crowns[rng.integers(5)], (px, py, 0.05), (0, 0, rng.uniform(0, 6)), rng.uniform(0.3, 0.75))
    m = Mat("floor")
    g = (m.n("NewGeometry"), "Position")
    n1 = m.noise(7, 10, 0.75, g)
    c = m.ramp(n1, [(0.3, (0.035, 0.02, 0.01)), (0.55, (0.24, 0.1, 0.025)), (0.75, (0.42, 0.21, 0.05))])
    k.plane(300, m.out(m.n("BsdfPrincipled", Base_Color=c, Roughness=0.9, Normal=m.n("Bump", Strength=1, Distance=0.12, Height=n1))))
    s = sun_dir(27, 14)
    sky(27, 14, 0.12)
    sun(27, 14, 9, (1, 0.8, 0.5), 0.5)
    v = Mat("mist")
    v.out(None, volume=v.n("VolumeScatter", Color=rgb(1, 0.95, 0.86), Density=0.014, Anisotropy=0.62))
    k.prim("cube", v.m, False, size=1, scale=(90, 110, 27), location=(0, 36, 13.4))
    camera((0.3, -7, 1.7), (1.6, 20, 7.2), 30)
    r = Shot(w, h, q.level(220, 60))
    return develop(r.rgb, 0.25, temp=0.02, sat=1.12, contrast=0.22, glow_amount=0.1, shadows=(-0.006, 0.0, 0.004))


@scene("2025/Forest", "seven-trees", (2700, 1800), exif="100|F8|1/60|85|2025-12-02 08:51:09")
def seven_trees(w, h, q):
    rng = np.random.default_rng(5)
    snow = Mat("snow")
    g = (snow.n("NewGeometry"), "Position")
    b = snow.n("Bump", Strength=0.4, Distance=0.3, Height=snow.noise(0.12, 8, 0.55, g))
    k.plane(4000, snow.out(snow.n("BsdfPrincipled", Base_Color=rgb(0.86, 0.88, 0.92), Roughness=0.8, Normal=b)))
    nm = leaf_mat("needles", (0.006, 0.009, 0.008), (0.015, 0.02, 0.016), 0.15)
    trees = [conifer(i, 1.0, 46, 15, 0.15, nm, 0.04) for i in range(6)]
    for i, px in enumerate((-26, -19.5, -15.2, -5.5, 8.5, 12.4, 24)):
        s = rng.uniform(9, 15.5)
        add(trees[i % 6], (px, 60 + rng.uniform(-5, 5), 0), (0, 0, rng.uniform(0, 6)), s)
    for px, py in k.scatter(600, (-160, 150, 160, 190), 4.5, 3):
        add(trees[rng.integers(6)], (px, py, 0), (0, 0, rng.uniform(0, 6)), rng.uniform(11, 19))
    k.backdrop((0.82, 0.84, 0.88), 1.0, (0.7, 0.73, 0.79))
    camera((0, -40, 3.2), (0, 60, 7.4), 58)
    r = Shot(w, h, q.samples)
    r.haze(0.0024, (0.98, 0.99, 1.0), horizon=0.5)
    return develop(r.rgb, 1.7, sat=1, black=0.12, contrast=0.6, mono=(0.3, 0.5, 0.2), vignette=0.3)


@scene("2025/Forest", "autumn-road", (2700, 1800), exif="200|F4|1/640|24|2025-10-19 13:12:58", lens="24mm F2.8")
def autumn_road(w, h, q):
    rng = np.random.default_rng(12)
    lm = Mat("crown")
    c = lm.ramp((lm.n("ObjectInfo"), "Random"), [(0.0, (0.02, 0.05, 0.012)), (0.3, (0.05, 0.085, 0.014)), (0.5, (0.42, 0.25, 0.025)), (0.72, (0.5, 0.13, 0.015)), (1.0, (0.3, 0.035, 0.012))])
    c = lm.mix((lm.attr("lit"), "Fac"), lm.mix(0.8, c, rgb(0, 0, 0)), c)
    lm = lm.out(lm.n("MixShader", **{"0": 0.3, "1": lm.n("BsdfPrincipled", Base_Color=c, Roughness=0.7), "2": lm.n("BsdfTranslucent", Color=c)}))
    crowns = [crown(i, 1, 15, q.count(4200), 0.055, lm, 0.7) for i in range(7)]
    nm = leaf_mat("needles", (0.01, 0.026, 0.012), (0.03, 0.06, 0.02), 0.2)
    firs = [conifer(i, 1.0, 34, 13, 0.19, nm, 0.03) for i in range(4)]

    def road(py):
        return 15 * np.sin(py * 0.032 + 0.4) + 7 * np.sin(py * 0.071)

    for px, py in k.scatter(9000, (-105, -72, 105, 72), 4.3, 2, lambda px, py, rg: np.abs(px - road(py)) > 5.2):
        if rng.random() < 0.16:
            add(firs[rng.integers(4)], (px, py, 0), (0, 0, rng.uniform(0, 6)), rng.uniform(9, 15))
        else:
            add(crowns[rng.integers(7)], (px, py, rng.uniform(4.5, 7.5)), (0, 0, rng.uniform(0, 6)), rng.uniform(2.5, 4.3))
    soil(400, (0.1, 0.07, 0.03))
    t = np.linspace(-90, 90, 500)
    for half, z0, mat in ((3.1, 0.05, plain("asphalt", (0.055, 0.056, 0.06), 0.8)), (0.09, 0.09, plain("line", (0.62, 0.62, 0.58), 0.7))):
        cx = road(t)
        dx, dy = np.gradient(cx), np.gradient(t)
        ln = np.hypot(dx, dy)
        nx, ny = dy / ln * half, -dx / ln * half
        v = np.stack([np.stack([cx - nx, t - ny, t * 0 + z0], -1), np.stack([cx + nx, t + ny, t * 0 + z0], -1)], 1).reshape(-1, 3)
        f = [(2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2) for i in range(len(t) - 1) if half > 1 or i % 6 < 3]
        add(mesh("road", v, f, mat, False))
    sky(38, 130, 0.1)
    sun(36, 130, 4.4, (1, 0.93, 0.82), 0.5)
    camera((0, -26, 96), (0, 0, 0), 30)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, -0.75, temp=0.0, sat=0.92, contrast=0.2)


# --------------------------------------------------------------------------- 2024 / City


@scene("2024/City", "blue-hour", (2700, 1800), samples=256, exif="400|F1.4|1/60|50|2024-12-06 17:41:32", lens="50mm F1.4")
def blue_hour(w, h, q):
    rng = np.random.default_rng(21)
    warm = [k.glow(f"w{i}", c, s) for i, (c, s) in enumerate([((1, 0.55, 0.2), 60), ((1, 0.7, 0.36), 75), ((1, 0.42, 0.12), 55), ((1, 0.84, 0.6), 60)])]
    red, white = k.glow("red", (1, 0.03, 0.02), 55), k.glow("white", (0.95, 0.95, 1), 70)
    cold = [k.glow("teal", (0.1, 0.7, 1), 34), k.glow("green", (0.12, 1, 0.42), 28), k.glow("pink", (1, 0.12, 0.5), 30)]

    def lamp(mat, x, y, z, r=0.07):
        k.prim("ico_sphere", mat, subdivisions=2, radius=r, location=(x, y, z))

    for i in range(15):
        for side in (-1, 1):
            lamp(warm[rng.integers(3)], side * (5.2 + rng.normal(0, 0.15)), 9 + i * 4.6, 5.2 + rng.normal(0, 0.08), 0.1)
    for _ in range(34):
        y = rng.uniform(12, 70)
        lamp(red, rng.uniform(0.6, 3.4), y, rng.uniform(0.55, 0.85), 0.06)
    for _ in range(30):
        y = rng.uniform(12, 70)
        lamp(white if rng.random() < 0.6 else warm[3], -rng.uniform(0.6, 3.4), y, rng.uniform(0.55, 0.8), 0.065)
    for _ in range(90):
        side = rng.choice((-1, 1))
        lamp(warm[rng.integers(4)] if rng.random() < 0.8 else cold[rng.integers(3)], side * rng.uniform(6.6, 9.5), rng.uniform(12, 72), rng.uniform(1.2, 11), 0.05 + 0.04 * rng.random())
    road = Mat("wet")
    g = (road.n("NewGeometry"), "Position")
    b = road.n("Bump", Strength=0.6, Distance=0.02, Height=road.noise(9, 6, 0.6, g))
    k.plane(400, road.out(road.n("BsdfPrincipled", Base_Color=rgb(0.012, 0.013, 0.016), Roughness=0.16, Normal=b)))
    wall = plain("wall", (0.022, 0.026, 0.04), 0.8)
    for i in range(12):
        for side in (-1, 1):
            hh = rng.uniform(9, 22)
            k.prim("cube", wall, False, size=1, scale=(6, 7, hh), location=(side * 13, 8 + i * 7.4, hh / 2))
    k.backdrop((0.16, 0.22, 0.42), 1.0, (0.03, 0.07, 0.22))
    camera((0.25, 0, 1.6), (0.1, 30, 3.0), 50, 1.1, 2.3, 0)
    r = Shot(w, h, q.level(q.samples, 64))
    return develop(r.rgb, 0.1, auto=False, sat=1.12, contrast=0.18, glow_amount=0.03, shadows=(0.0, 0.0, 0.02))


@scene("2024/City", "rain-window", (2700, 1800), samples=320, exif="800|F2|1/80|85|2024-12-07 19:05:47", lens="85mm F1.8")
def rain_window(w, h, q):
    rng = np.random.default_rng(33)
    cols = [((1, 0.5, 0.16), 55), ((1, 0.62, 0.28), 65), ((1, 0.06, 0.04), 42), ((0.2, 0.62, 1), 40), ((1, 0.85, 0.62), 55), ((0.12, 0.95, 0.6), 24), ((1, 0.2, 0.55), 26)]
    mats = [k.glow(f"g{i}", c, s) for i, (c, s) in enumerate(cols)]
    for _ in range(64):
        i = rng.choice(7, p=[0.27, 0.25, 0.14, 0.1, 0.14, 0.05, 0.05])
        y = rng.uniform(16, 30)
        k.prim("ico_sphere", mats[i], subdivisions=2, radius=rng.uniform(0.07, 0.17), location=(rng.uniform(-0.3, 0.3) * y, y, rng.normal(-0.02, 0.085) * y + 1))
    glass = Mat("drop")
    glass = glass.out(glass.n("BsdfGlass", Color=rgb(1, 1, 1), Roughness=0.0, IOR=1.333))
    pts = []
    for rad, n in ((0.0105, 26), (0.0068, 120), (0.0038, 620), (0.0019, 2200)):
        for _ in range(q.count(n)):
            for _try in range(12):
                p = np.array([rng.uniform(-0.29, 0.29), rng.uniform(-0.2, 0.2)])
                rr = rad * rng.uniform(0.75, 1.25)
                if all((p[0] - a) ** 2 + (p[1] - b) ** 2 > (rr + c) ** 2 * 1.05 for a, b, c in pts[-1600:]):
                    pts.append((p[0], p[1], rr))
                    break
    base = k.prim("uv_sphere", glass, segments=32, ring_count=20, radius=1.0).data
    bpy.data.objects.remove(bpy.context.object)
    for px, pz, rr in pts:
        add(base, (px, 0.8, 1 + pz), (0, rng.normal(0, 0.2), 0), (rr, rr * 0.55, rr * rng.uniform(1.0, 1.3)))
    k.backdrop((0.1, 0.13, 0.24), 1.0, (0.04, 0.06, 0.16))
    camera((0, 0, 1), (0, 0.8, 1), 62, 1.5, 0.8)
    s = bpy.context.scene
    s.cycles.caustics_refractive = True
    r = Shot(w, h, q.level(q.samples, 64))
    return develop(r.rgb, -0.6, auto=False, sat=1.15, contrast=0.2, glow_amount=0.03, shadows=(0, 0, 0.014))


@scene("2024/City", "spiral", (2160, 2700), exif="400|F4|1/30|16|2024-11-09 14:20:03", lens="14-24mm F2.8")
def spiral(w, h, q):
    step, metal = plain("step", (0.78, 0.76, 0.72), 0.55), plain("rail", (0.03, 0.03, 0.032), 0.35, 0.8)
    per, r0, r1, rise = 26, 1.55, 3.3, 0.165
    n = per * 7
    for i in range(n):
        a0, a1 = 2 * math.pi * i / per, 2 * math.pi * (i + 1.04) / per
        z1 = -i * rise
        z0 = z1 - 0.3
        seg = 6
        v, f = [], []
        for zz in (z0, z1):
            for rr in (r0, r1):
                for j in range(seg + 1):
                    an = a0 + (a1 - a0) * j / seg
                    v.append((rr * math.cos(an), rr * math.sin(an), zz))
        m = seg + 1
        for j in range(seg):
            f += [(j, j + 1, m + j + 1, m + j), (2 * m + j, 3 * m + j, 3 * m + j + 1, 2 * m + j + 1), (j, 2 * m + j, 2 * m + j + 1, j + 1), (m + j, m + j + 1, 3 * m + j + 1, 3 * m + j)]
        f += [(0, m, 3 * m, 2 * m), (seg, 2 * m + seg, 3 * m + seg, m + seg)]
        add(mesh("step", v, f, step, False))
    t = np.linspace(0, n / per * 2 * math.pi, per * 7 * 5)
    for rad, up, th in ((r0 + 0.05, 0.95, 0.032), (r0 + 0.05, 0.08, 0.018)):
        cu = bpy.data.curves.new("rail", "CURVE")
        cu.dimensions, cu.bevel_depth, cu.bevel_resolution = "3D", th, 6
        sp = cu.splines.new("POLY")
        sp.points.add(len(t) - 1)
        co = np.stack([rad * np.cos(t), rad * np.sin(t), -t / (2 * math.pi) * per * rise + up, t * 0 + 1], -1)
        sp.points.foreach_set("co", co.astype(np.float32).ravel())
        cu.materials.append(metal)
        o = bpy.data.objects.new("rail", cu)
        bpy.context.scene.collection.objects.link(o)
    for i in range(0, n * 2):
        a = 2 * math.pi * i / per / 2
        z = -i / 2 * rise
        k.prim("cylinder", metal, radius=0.009, depth=0.92, vertices=8, location=((r0 + 0.05) * math.cos(a), (r0 + 0.05) * math.sin(a), z + 0.5))
    wall = plain("wall", (0.72, 0.6, 0.44), 0.9)
    k.prim("cylinder", wall, radius=r1, depth=60, vertices=128, location=(0, 0, -20), end_fill_type="NOTHING")
    k.plane(12, plain("floor", (0.12, 0.09, 0.07), 0.3), (0, 0, -n * rise - 0.4))
    area((0, 0, 6), (0, 0, 0), 5.5, 900, (1, 0.93, 0.82))
    for i in range(7):
        a = i * 2.2
        area(((r1 - 0.25) * math.cos(a), (r1 - 0.25) * math.sin(a), -i * per * rise - 1.2), (0, 0, -i * per * rise - 2), 0.8, 42, (1, 0.62, 0.3))
    k.backdrop((0.03, 0.032, 0.04), 1.0)
    camera((0.35, -0.25, 3.1), (0.02, 0.05, -20), 19)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, 0.1, temp=0.01, sat=1.05, contrast=0.28, vignette=0.4)


@scene("2024/City", "balconies", (2700, 1800), exif="100|F8|1/500|70|2024-06-21 16:32:55")
def balconies(w, h, q):
    white, glass = plain("plaster", (0.8, 0.79, 0.77), 0.8), plain("glass", (0.02, 0.05, 0.08), 0.05)
    shade = [plain(f"blind{i}", c, 0.8) for i, c in enumerate([(0.72, 0.24, 0.07), (0.75, 0.42, 0.1), (0.62, 0.14, 0.06), (0.74, 0.7, 0.62)])]
    rng = np.random.default_rng(6)
    for i in range(-9, 10):
        for j in range(-6, 7):
            x, z = i * 3.4 + (1.7 if j % 2 else 0), j * 3.0
            k.prim("cube", white, False, size=1, scale=(3.4, 0.25, 0.35), location=(x, -1.25, z))
            k.prim("cube", white, False, size=1, scale=(0.18, 1.5, 3.0), location=(x - 1.7, -0.6, z + 1.5))
            k.prim("cube", white, False, size=1, scale=(2.3, 1.5, 0.22), location=(x, -0.6, z))
            k.prim("cube", white, False, size=1, scale=(2.3, 0.1, 0.95), location=(x, -1.32, z + 0.55))
            k.prim("cube", glass, False, size=1, scale=(3.4, 0.1, 2.8), location=(x, 0.15, z + 1.5))
            if rng.random() < 0.55:
                d = rng.uniform(0.5, 1.7)
                k.prim("cube", shade[rng.choice(4, p=[0.35, 0.3, 0.15, 0.2])], False, size=1, scale=(2.2, 0.06, d), location=(x, -1.05, z + 2.85 - d / 2))
    sky(42, 215, 0.12)
    sun(44, 222, 4.6, (1, 0.94, 0.84), 0.5)
    camera((-9, -34, -6), (0.6, 0, 1.0), 62)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, 0.1, temp=0.01, sat=1.1, contrast=0.3, vignette=0.15)


@scene("2024/City", "colonnade", (2700, 1800), exif="100|F8|1/125|24|2024-06-22 09:14:26")
def colonnade(w, h, q):
    m = Mat("stone")
    g = (m.n("NewGeometry"), "Position")
    n = m.noise(1.6, 10, 0.65, g)
    c = m.mix(n, rgb(0.5, 0.48, 0.45), rgb(0.72, 0.7, 0.66))
    stone = m.out(m.n("BsdfPrincipled", Base_Color=c, Roughness=0.75, Normal=m.n("Bump", Strength=0.35, Distance=0.02, Height=n)))
    m = Mat("floor")
    ck = m.n("TexChecker", Vector=(m.n("NewGeometry"), "Position"), Scale=1.0, Color1=rgb(0.34, 0.33, 0.31), Color2=rgb(0.5, 0.49, 0.46))
    floor = m.out(m.n("BsdfPrincipled", Base_Color=ck, Roughness=0.22))
    k.plane(4000, floor)
    for i in range(22):
        y = i * 3.2
        for side in (-1, 1):
            k.prim("cylinder", stone, radius=0.36, depth=4.6, vertices=64, location=(side * 2.4, y, 2.5))
            k.prim("cube", stone, False, size=1, scale=(1.0, 1.0, 0.3), location=(side * 2.4, y, 0.15))
            k.prim("cone", stone, radius1=0.36, radius2=0.56, depth=0.32, vertices=64, location=(side * 2.4, y, 4.86))
            k.prim("cube", stone, False, size=1, scale=(1.15, 1.15, 0.2), location=(side * 2.4, y, 5.1))
        k.prim("torus", stone, major_radius=2.35, minor_radius=0.3, major_segments=96, minor_segments=24, location=(0, y, 5.2), rotation=(math.pi / 2, 0, 0))
    k.prim("cube", stone, False, size=1, scale=(0.9, 80, 2.8), location=(2.75, 32, 6.6))
    k.prim("cube", stone, False, size=1, scale=(0.9, 80, 2.8), location=(-2.75, 32, 6.6))
    k.prim("cube", stone, False, size=1, scale=(6.4, 80, 0.4), location=(0, 32, 8.0))
    k.prim("cube", stone, False, size=1, scale=(0.4, 80, 9), location=(-6.2, 32, 4.5))
    sky(38, 74, 0.1)
    sun(36, 74, 6.0, (1, 0.95, 0.88), 0.45)
    camera((0.35, -3.4, 1.55), (-0.2, 20, 2.35), 24)
    r = Shot(w, h, q.samples)
    return develop(r.rgb, 0.05, sat=1, contrast=0.45, mono=(0.45, 0.4, 0.15), vignette=0.35, grain=0.016)


# --------------------------------------------------------------------------- 2024 / Small things


def petal(length, width, curl, cup, seed, tip=0.6, wrinkle=0.02, nu=22, nv=40, base=0.12):
    """One petal as a bent sheet that starts at the origin and points up."""
    u, v = np.meshgrid(np.linspace(-1, 1, nu), np.linspace(0, 1, nv))
    wd = width * (base + (1 - base) * np.sin(np.pi * np.clip(v, 0, 1) ** tip) ** 0.75) * np.where(v > 0.92, 1 - ((v - 0.92) / 0.08) ** 2 * 0.55, 1)
    x = u * wd
    out = curl * v**1.8 + cup * np.sin(v * np.pi * 0.9) * (1 - 0) - cup * 0.55 * (u**2) * np.sin(v * np.pi)
    f = k.fbm((u * 2.6 + seed * 7).astype(np.float32), (v * 3.2 + seed).astype(np.float32), 4, seed)
    out = out + wrinkle * f * smooth(0.15, 0.8, v)
    z = v * length * (1 - 0.18 * np.abs(curl))
    return x, out * length, z + wrinkle * 0.8 * np.sin(u * 5 + seed) * smooth(0.7, 1, v) * length, v, u


def petal_mat(name, inner, outer, edge=None, through=0.45, vein=0.2, rough=0.5):
    m = Mat(name)
    v = (m.attr("v"), "Fac")
    c = m.ramp(v, [(0.0, inner), (0.35, outer), (1.0, edge or outer)])
    n = m.noise(14, 6, 0.6, m.n("Mapping", Vector=m.n("CombineXYZ", X=m.math("MULTIPLY", (m.attr("u"), "Fac"), 6.0), Y=m.math("MULTIPLY", v, 0.7))))
    c = m.mix(m.math("MULTIPLY", n, vein), c, rgb(*[x * 0.35 for x in outer]))
    p = m.n("BsdfPrincipled", Base_Color=c, Roughness=rough, Normal=m.n("Bump", Strength=0.35, Distance=0.004, Height=n))
    m.put(p, "Sheen Weight", 0.25)
    return m.out(m.n("MixShader", **{"0": through, "1": p, "2": m.n("BsdfTranslucent", Color=c)}))


def flower(at, count, mat, length, width, curl, cup, open_angle, layers=1, seed=0, tilt=(0, 0), **kw):
    rng = np.random.default_rng(seed)
    root = bpy.data.objects.new("flower", None)
    bpy.context.scene.collection.objects.link(root)
    for la in range(layers):
        for i in range(count):
            x, o, z, v, u = petal(length * rng.uniform(0.93, 1.06) * (1 - 0.1 * la), width, curl * rng.uniform(0.7, 1.3), cup, seed + i + la * 31, **kw)
            ang = math.radians(open_angle * rng.uniform(0.92, 1.08) - la * 9)
            yy, zz = o * math.cos(ang) + z * math.sin(ang), z * math.cos(ang) - o * math.sin(ang)
            me = k.grid_mesh("petal", x, yy, zz + la * 0.006, mat, {"v": v, "u": u})
            ob = add(me, (0, 0, 0), (0, 0, 2 * math.pi * (i + 0.5 * (la % 2) + rng.normal(0, 0.05)) / count))
            modifier = ob.modifiers.new("s", "SUBSURF")
            modifier.levels = modifier.render_levels = 1
            ob.parent = root
    root.location = at
    root.rotation_euler = (math.radians(tilt[0]), math.radians(tilt[1]), rng.uniform(0, 6))
    return root


def stem(a, b, r, mat, bend=(0.0, 0.0)):
    cu = bpy.data.curves.new("stem", "CURVE")
    cu.dimensions, cu.bevel_depth, cu.bevel_resolution = "3D", r, 5
    sp = cu.splines.new("NURBS")
    sp.points.add(3)
    a, b = np.array(a, float), np.array(b, float)
    for i, t in enumerate((0, 0.35, 0.7, 1)):
        p = a + (b - a) * t + np.array([bend[0], bend[1], 0]) * math.sin(math.pi * t)
        sp.points[i].co = (*p, 1)
    sp.use_endpoint_u, sp.order_u = True, 4
    cu.materials.append(mat)
    o = bpy.data.objects.new("stem", cu)
    bpy.context.scene.collection.objects.link(o)


def meadow_blur(rng, n, colors, box, size=(0.02, 0.07)):
    """Out of focus colours behind a flower."""
    mats = [plain(f"dot{i}", c, 0.6) for i, c in enumerate(colors)]
    for _ in range(n):
        p = [rng.uniform(a, b) for a, b in box]
        k.prim("ico_sphere", mats[rng.integers(len(mats))], subdivisions=2, radius=rng.uniform(*size), location=p)


def grass_blades(rng, n, box, height=(0.25, 0.6), mat=None):
    v, f, lit = [], [], []
    for i in range(n):
        x, y = rng.uniform(box[0], box[1]), rng.uniform(box[2], box[3])
        hh, a, ln = rng.uniform(*height), rng.uniform(0, 6.3), rng.uniform(0.02, 0.16)
        s = np.array([math.cos(a), math.sin(a), 0]) * 0.0032
        d = np.array([math.sin(a), -math.cos(a), 0]) * ln
        o = len(v)
        b = np.array([x, y, 0])
        v += [b - s, b + s, b + d * 0.35 + [0, 0, hh * 0.6] + s * 0.8, b + d * 0.35 + [0, 0, hh * 0.6] - s * 0.8, b + d + [0, 0, hh]]
        f += [(o, o + 1, o + 2, o + 3)]
        f += [(o + 3, o + 2, o + 4, o + 4)]
        lit += [0.3, 0.3, 0.9, 0.9, 1.0]
    tri = [(a, b, c) for a, b, c, d in f] + [(a, c, d) for a, b, c, d in f if c != d]
    add(mesh("grass", v, tri, mat, False, {"lit": np.array(lit)}))


@scene("2024/Garden", "poppies", (2700, 1800), samples=256, exif="100|F2.8|1/1250|100|2024-06-02 18:47:21", lens="100mm F2.8 Macro")
def poppies(w, h, q):
    rng = np.random.default_rng(2)
    pm = petal_mat("poppy", (0.02, 0.004, 0.004), (0.78, 0.035, 0.012), (0.86, 0.07, 0.02), 0.5, 0.25, 0.55)
    green = plain("green", (0.07, 0.13, 0.03), 0.6)
    black = plain("stamen", (0.012, 0.01, 0.014), 0.7)
    gm = leaf_mat("grass", (0.05, 0.1, 0.015), (0.16, 0.24, 0.04), 0.5)

    def poppy(x, y, z, s, seed, tilt):
        flower((x, y, z), 4, pm, 0.05 * s, 0.043 * s, 0.32, 0.22, 52, 1, seed, tilt, tip=0.8, wrinkle=0.1, base=0.35)
        k.prim("uv_sphere", green, radius=0.0065 * s, location=(x, y, z + 0.008 * s))
        for i in range(46):
            a, rr = rng.uniform(0, 6.3), rng.uniform(0.007, 0.0155) * s
            p = (x + rr * math.cos(a), y + rr * math.sin(a), z + 0.0125 * s * rng.uniform(0.7, 1.2))
            k.prim("ico_sphere", black, subdivisions=1, radius=0.00125 * s, location=p)
        stem((x + rng.normal(0, 0.03), y, 0), (x, y, z), 0.0016 * s, green, (rng.normal(0, 0.015), 0))

    poppy(0.0, 0.0, 0.42, 1.15, 3, (24, -12))
    poppy(0.17, 0.32, 0.47, 1.0, 8, (18, 14))
    poppy(-0.22, 0.5, 0.40, 1.0, 14, (22, 6))
    for i in range(q.level(46, 18)):
        y = rng.uniform(0.9, 5)
        poppy(rng.uniform(-0.36, 0.36) * (y + 0.7), y, rng.uniform(0.34, 0.52), 1.1, 20 + i, (rng.uniform(0, 30), rng.uniform(-20, 20)))
    grass_blades(rng, q.count(9000), (-2.6, 2.6, 0.12, 6), (0.18, 0.46), gm)
    grass_blades(rng, 60, (-0.4, 0.4, -0.05, 0.1), (0.16, 0.34), gm)
    k.plane(60, plain("ground", (0.05, 0.08, 0.02), 1))
    sky(13, 40, 0.18, aerosol=1.5)
    sun(14, 40, 6.0, (1, 0.72, 0.42), 0.6)
    camera((0.03, -0.62, 0.42), (0.045, 0.2, 0.425), 62, 1.7, 0.62)
    r = Shot(w, h, q.level(q.samples, 48))
    return develop(r.rgb, 0.25, temp=0.02, sat=1.1, contrast=0.22, vignette=0.3)


@scene("2024/Garden", "daisy", (2700, 1800), samples=256, exif="100|F4|1/500|100|2024-06-03 10:02:36", lens="100mm F2.8 Macro")
def daisy(w, h, q):
    rng = np.random.default_rng(9)
    pm = petal_mat("daisy", (0.62, 0.66, 0.46), (0.86, 0.86, 0.84), (0.9, 0.89, 0.88), 0.35, 0.08, 0.5)
    green = plain("green", (0.06, 0.12, 0.03), 0.6)
    yellow = Mat("disc")
    yellow = yellow.out(yellow.n("BsdfPrincipled", Base_Color=yellow.ramp((yellow.n("ObjectInfo"), "Random"), [(0, (0.72, 0.3, 0.01)), (1, (0.92, 0.6, 0.03))]), Roughness=0.6))

    def one(x, y, z, seed, tilt, near=True):
        root = flower((x, y, z), 17, pm, 0.036, 0.0052, -0.12, 0.05, 82, 2, seed, tilt, tip=0.5, wrinkle=0.03, base=0.3, nu=8, nv=24)
        n = 420 if near else 60
        for i in range(n):
            t = i / n
            rr, a = 0.0098 * math.sqrt(t), i * 2.39996
            zz = 0.004 * (1 - (rr / 0.0098) ** 2) + 0.0052
            o = k.prim("ico_sphere", yellow, subdivisions=2 if near else 1, radius=(0.00062 + 0.0002 * t) * (1 if near else 2.4), location=(0, 0, 0))
            o.location = (rr * math.cos(a), rr * math.sin(a), zz)
            o.scale = (1, 1, 1.7)
            o.parent = root
        stem((x + 0.01, y + 0.02, 0), (x, y, z), 0.0013, green, (0.008, 0))

    one(-0.012, 0.0, 0.25, 4, (47, -10))
    one(0.085, 0.13, 0.235, 7, (40, 12), False)
    one(-0.13, 0.2, 0.26, 11, (35, -8), False)
    for i in range(q.level(26, 10)):
        y = rng.uniform(0.35, 2.4)
        one(rng.uniform(-0.38, 0.38) * (y + 0.35), y, rng.uniform(0.18, 0.3), 30 + i, (rng.uniform(20, 50), rng.uniform(-20, 20)), False)
    gm = leaf_mat("grass", (0.03, 0.08, 0.012), (0.12, 0.22, 0.03), 0.5)
    grass_blades(rng, q.count(8000), (-1.6, 1.6, 0.08, 3.2), (0.08, 0.24), gm)
    k.plane(40, plain("ground", (0.035, 0.07, 0.015), 1))
    sky(40, 235, 0.13)
    sun(38, 235, 4.2, (1, 0.95, 0.85), 0.6)
    camera((0.0, -0.2, 0.335), (0.004, 0.0, 0.254), 52, 2.4, 0.214)
    r = Shot(w, h, q.level(q.samples, 48))
    return develop(r.rgb, -0.25, sat=1.1, contrast=0.24, vignette=0.3)


@scene("2024/Garden", "after-the-rain", (2700, 1800), samples=256, exif="100|F5.6|1/200|100|2024-05-26 07:55:13", lens="100mm F2.8 Macro")
def after_the_rain(w, h, q):
    rng = np.random.default_rng(41)
    n = 700 if not q.preview else 400
    a = np.linspace(-0.14, 0.14, n, dtype=np.float32)
    x, y = np.meshgrid(a, a)
    mid = x * 0.9 + y * 0.42
    side = -x * 0.42 + y * 0.9
    vein = np.zeros_like(x)
    ph = (side * 1.0 + np.abs(mid) * 0.75) / 0.021
    t = np.abs((ph + 0.12 * k.fbm(x * 20, y * 20, 3, 2)) % 1 - 0.5)
    vein = np.exp(-((t / 0.045) ** 2)) * 0.6 + np.exp(-((mid / 0.0014) ** 2)) * 1.3
    fine = k.fbm(x * 190, y * 190, 4, 5)
    z = -vein * 0.0011 + 0.0011 * np.sin(t * np.pi) + 0.012 * k.fbm(x * 7, y * 7, 3, 3) - 2.2 * mid**2 * 0.6 + fine * 0.00012
    m = Mat("leaf")
    c = m.mix((m.attr("vein"), "Fac"), rgb(0.022, 0.085, 0.014), rgb(0.14, 0.27, 0.05))
    p = m.n("BsdfPrincipled", Base_Color=c, Roughness=0.34, Normal=m.n("Bump", Strength=0.3, Distance=0.0004, Height=m.noise(900, 3, 0.5, (m.n("NewGeometry"), "Position"))))
    m.put(p, "Specular IOR Level", 0.6)
    add(k.grid_mesh("leaf", x, y, z, m.out(p), {"vein": np.clip(vein, 0, 1)}))
    glass = Mat("drop")
    glass = glass.out(glass.n("BsdfGlass", Color=rgb(1, 1, 1), Roughness=0.0, IOR=1.333))
    base = k.prim("uv_sphere", glass, segments=48, ring_count=32, radius=1.0).data
    bpy.data.objects.remove(bpy.context.object)
    pts = []
    for rad, cnt in ((0.0062, 12), (0.0036, 46), (0.0019, 190), (0.0008, 800)):
        for _ in range(q.count(cnt) if rad < 0.002 else cnt):
            for _try in range(20):
                px, py, rr = rng.uniform(-0.1, 0.1), rng.uniform(-0.08, 0.12), rad * rng.uniform(0.75, 1.25)
                if all((px - a1) ** 2 + (py - b1) ** 2 > (rr + c1) ** 2 for a1, b1, c1 in pts):
                    pts.append((px, py, rr))
                    break
    at = ground(x, y, z)
    for px, py, rr in pts:
        add(base, (px, py, float(at(px, py)) + rr * 0.5), (0, 0, 0), (rr, rr * rng.uniform(0.94, 1.06), rr * 0.74))
    sky(50, 300, 0.12)
    area((0.25, 0.35, 0.35), (0, 0, 0), 0.22, 5.5, (1, 0.97, 0.9))
    area((-0.35, 0.1, 0.25), (0, 0, 0), 0.2, 1.6, (0.8, 0.9, 1))
    camera((0.012, -0.112, 0.082), (0.0, 0.004, 0.002), 58, 3.6, 0.128)
    s = bpy.context.scene
    s.cycles.caustics_refractive = True
    r = Shot(w, h, q.level(q.samples, 48))
    return develop(r.rgb, 0.0, sat=1.1, contrast=0.28, vignette=0.4)


@scene("2024/Garden", "tulips", (1800, 2700), samples=256, exif="100|F2.8|1/640|100|2024-04-21 17:26:44", lens="100mm F2.8 Macro")
def tulips(w, h, q):
    rng = np.random.default_rng(14)
    kinds = [petal_mat("t1", (0.75, 0.5, 0.06), (0.86, 0.22, 0.05), (0.92, 0.42, 0.09), 0.45, 0.12),
             petal_mat("t2", (0.6, 0.5, 0.2), (0.72, 0.05, 0.16), (0.84, 0.17, 0.26), 0.45, 0.12),
             petal_mat("t3", (0.7, 0.6, 0.1), (0.88, 0.6, 0.05), (0.93, 0.74, 0.14), 0.45, 0.08),
             petal_mat("t4", (0.5, 0.45, 0.3), (0.2, 0.025, 0.15), (0.33, 0.06, 0.24), 0.45, 0.1)]
    green = plain("green", (0.08, 0.17, 0.05), 0.5)
    lm = leaf_mat("blade", (0.035, 0.1, 0.03), (0.08, 0.2, 0.06), 0.4)

    def tulip(x, y, z, kind, seed):
        flower((x, y, z), 3, kinds[kind], 0.066, 0.029, -0.02, 0.36, 8, 1, seed, (rng.normal(0, 5), rng.normal(0, 5)), tip=0.72, wrinkle=0.03, base=0.45)
        flower((x, y, z + 0.001), 3, kinds[kind], 0.064, 0.028, -0.02, 0.33, 5, 1, seed + 50, (rng.normal(0, 4), rng.normal(0, 4)), tip=0.72, wrinkle=0.03, base=0.45)
        stem((x + rng.normal(0, 0.02), y, 0), (x, y, z + 0.004), 0.0034, green, (rng.normal(0, 0.012), 0))
        for i in range(2):
            px, o, zz, v, u = petal(rng.uniform(0.2, 0.3), 0.022, 0.35, 0.12, seed + i, tip=0.55, wrinkle=0.02, nu=8, nv=24)
            add(k.grid_mesh("blade", px, o, zz, lm, {"lit": 0.5 + 0.5 * v}), (x, y, 0), (0, 0, rng.uniform(0, 6.3)))

    tulip(0.0, 0.0, 0.36, 0, 3)
    tulip(-0.085, 0.13, 0.33, 1, 7)
    tulip(0.1, 0.2, 0.385, 2, 11)
    for i in range(q.level(90, 32)):
        y = rng.uniform(0.35, 3.6)
        tulip(rng.uniform(-0.3, 0.3) * (y + 0.6), y, rng.uniform(0.3, 0.41), rng.integers(4), 20 + 3 * i)
    k.plane(60, plain("ground", (0.04, 0.07, 0.02), 1))
    sky(17, 48, 0.17)
    sun(18, 48, 5.6, (1, 0.8, 0.54), 0.6)
    camera((0.0, -0.62, 0.4), (0.0, 0.05, 0.372), 72, 2.0, 0.6)
    r = Shot(w, h, q.level(q.samples, 48))
    return develop(r.rgb, 0.15, temp=0.01, sat=1.08, contrast=0.22, vignette=0.3)


# --------------------------------------------------------------------------- 2024 / Studio


def lathe(profile, mat, loc, segs=96, thick=0.0):
    p = np.array(profile, float)
    t = np.linspace(0, 1, len(p))
    ts = np.linspace(0, 1, 90)
    r, z = np.interp(ts, t, p[:, 0]), np.interp(ts, t, p[:, 1])
    ker = np.array([1, 4, 6, 4, 1]) / 16
    for _ in range(4):
        r[2:-2], z[2:-2] = np.convolve(r, ker, "valid"), np.convolve(z, ker, "valid")
    a = np.linspace(0, 2 * np.pi, segs + 1)
    x, y, zz = r[:, None] * np.cos(a), r[:, None] * np.sin(a), np.repeat(z[:, None], segs + 1, 1)
    o = add(k.grid_mesh("pot", x, y, zz, mat), loc)
    k.modifier(o, "SOLIDIFY", thickness=thick or 0.006, offset=-1)
    return o


@scene("2024/Studio", "three-vases", (2160, 2700), samples=200, exif="200|F5.6|1/60|85|2024-03-10 15:18:29", lens="85mm F1.8")
def three_vases(w, h, q):
    def clay(name, c, speck=0.3, rough=0.7):
        m = Mat(name)
        g = (m.n("NewGeometry"), "Position")
        n = m.noise(60, 6, 0.7, g)
        s = m.ramp(m.noise(220, 2, 0.5, g), [(0.62, (1, 1, 1)), (0.68, (speck, speck, speck))])
        col = m.mix(1.0, m.mix(n, rgb(*[x * 0.85 for x in c]), rgb(*[min(1, x * 1.1) for x in c])), s, "MULTIPLY")
        return m.out(m.n("BsdfPrincipled", Base_Color=col, Roughness=rough, Normal=m.n("Bump", Strength=0.2, Distance=0.002, Height=n)))

    lathe([(0.0, 0.0), (0.05, 0.0), (0.085, 0.05), (0.1, 0.12), (0.082, 0.2), (0.035, 0.255), (0.024, 0.3), (0.034, 0.335)], clay("sand", (0.62, 0.5, 0.38)), (-0.1, 0.0, 0))
    lathe([(0.0, 0.0), (0.06, 0.0), (0.075, 0.03), (0.078, 0.1), (0.07, 0.15), (0.06, 0.165), (0.063, 0.18)], clay("rust", (0.42, 0.16, 0.08), 0.4), (0.075, -0.07, 0))
    lathe([(0.0, 0.0), (0.04, 0.0), (0.05, 0.04), (0.047, 0.2), (0.04, 0.32), (0.028, 0.4), (0.033, 0.43)], clay("ink", (0.045, 0.06, 0.075), 2.2, 0.5), (0.055, 0.1, 0))
    twig = plain("twig", (0.16, 0.09, 0.05), 0.8)
    rng = np.random.default_rng(3)
    fluff = plain("bud", (0.78, 0.72, 0.62), 0.9)
    for i in range(5):
        a = rng.uniform(-0.5, 0.5)
        end = np.array([-0.1 + 0.2 * math.sin(a) + rng.normal(0, 0.02), rng.normal(0, 0.05), 0.62 + rng.uniform(-0.08, 0.12)])
        start = np.array([-0.1, 0, 0.2])
        bend = (rng.normal(0, 0.02), 0)
        stem(start, end, 0.0018, twig, bend)
        for j in range(9):
            t = 0.5 + j / 9 * 0.5
            p = start + (end - start) * t + np.array([bend[0], bend[1], 0]) * math.sin(math.pi * t)
            o = k.prim("uv_sphere", fluff, segments=16, ring_count=10, radius=0.0075, location=p + rng.normal(0, 0.006, 3))
            o.scale = (0.8, 0.8, 1.35)
    wall = Mat("wall")
    n = wall.noise(5, 8, 0.6, (wall.n("NewGeometry"), "Position"))
    wall = wall.out(wall.n("BsdfPrincipled", Base_Color=wall.mix(n, rgb(0.62, 0.55, 0.47), rgb(0.7, 0.63, 0.55)), Roughness=0.95, Normal=wall.n("Bump", Strength=0.25, Distance=0.004, Height=n)))
    k.prim("plane", wall, size=8, location=(0, 0.55, 0), rotation=(math.pi / 2, 0, 0))
    table = Mat("table")
    mp = table.n("Mapping", Vector=(table.n("NewGeometry"), "Position"), Scale=(1.2, 14, 1))
    n = table.noise(4, 10, 0.65, mp, 0.7)
    table = table.out(table.n("BsdfPrincipled", Base_Color=table.ramp(n, [(0.3, (0.13, 0.065, 0.03)), (0.7, (0.34, 0.2, 0.11))]), Roughness=0.5))
    k.prim("plane", table, size=5, location=(0, -1.9, 0))
    frame = plain("frame", (0.1, 0.1, 0.1), 1)
    for i in range(6):  # a window with bars throws its shadow on the wall
        k.prim("cube", frame, False, size=1, scale=(0.05, 0.03, 2.4), location=(-1.65 + i * 0.36, -1.5, 1.1), rotation=(0, 0, math.radians(-40)))
    for z in (0.55, 1.05, 1.55):
        k.prim("cube", frame, False, size=1, scale=(2.4, 0.03, 0.05), location=(-0.9, -1.55, z), rotation=(0, 0, math.radians(-10)))
    sun(27, 222, 4.4, (1, 0.8, 0.56), 1.0)
    k.backdrop((0.3, 0.34, 0.42), 0.5)
    camera((0.0, -1.5, 0.36), (0.0, 0.0, 0.29), 62, 4.0, 1.5)
    r = Shot(w, h, q.level(q.samples, 48))
    return develop(r.rgb, 0.0, temp=0.01, sat=1.05, contrast=0.22, vignette=0.3)


@scene("2026/Cappadocia", "balloons", (2700, 1800), exif="200|F5.6|1/320|85|2026-06-07 05:49:38")
def balloons(w, h, q):
    x, y, z, cell = mountain(29, size=900, height=70, freq=7.5, warp=1.1, steps=q(120), talus=1.2)
    y = y + 380
    lay_terrain(x, y, z, cell, snowline=9999, rock=(0.3, 0.2, 0.13), warm=(0.46, 0.32, 0.21), green=(0.07, 0.075, 0.03), treeline=12, bump=0.5, scale=0.5)
    pal = [(0.62, 0.05, 0.03), (0.88, 0.45, 0.05), (0.9, 0.86, 0.76), (0.04, 0.12, 0.34), (0.72, 0.18, 0.05), (0.07, 0.32, 0.33), (0.86, 0.66, 0.1)]
    rng = np.random.default_rng(10)
    basket = plain("basket", (0.14, 0.07, 0.03), 0.9)

    def balloon(px, py, pz, s, c1, c2, kind):
        t = np.linspace(0, 1, 70)
        ang = t * 2.55
        rr = np.sin(ang) ** 0.92 * 8.2
        zz = 9 + np.cos(ang) * 8.8
        zz[t > 0.75] -= ((t[t > 0.75] - 0.75) / 0.25) ** 1.6 * 2.4
        a = np.linspace(0, 2 * np.pi, 24 * 6 + 1)
        g = 1 + 0.028 * np.abs(np.sin(a * 12))
        xx, yy, zz2 = rr[:, None] * np.cos(a) * g, rr[:, None] * np.sin(a) * g, np.repeat(zz[:, None], len(a), 1)
        gore = np.floor(a / (2 * np.pi) * 24).astype(int) % 24
        tt = np.repeat(t[:, None], len(a), 1)
        if kind == 0:
            f = np.repeat((gore % 2)[None, :], 70, 0)
        elif kind == 1:
            f = (np.floor(tt * 9).astype(int) % 2)
        else:
            f = ((np.floor(tt * 14) + gore[None, :]) % 4 < 2).astype(int)
        col = np.where(f[..., None] > 0, np.array(c1), np.array(c2))
        m = Mat("cloth")
        c = (m.attr("tone"), "Color")
        m = m.out(m.n("MixShader", **{"0": 0.4, "1": m.n("BsdfPrincipled", Base_Color=c, Roughness=0.5), "2": m.n("BsdfTranslucent", Color=c)}))
        o = add(k.grid_mesh("balloon", xx, yy, zz2, m, {"tone": col.astype(np.float32)}), (px, py, pz), (0, 0, rng.uniform(0, 6)), s)
        b = k.prim("cube", basket, False, size=1, scale=(1.5 * s, 1.5 * s, 1.2 * s), location=(px, py, pz - 5.0 * s))
        for sx in (-1, 1):
            for sy in (-1, 1):
                stem((px + 0.7 * s * sx, py + 0.7 * s * sy, pz - 4.4 * s), (px + 1.9 * s * sx, py + 1.9 * s * sy, pz + 0.4 * s), 0.04 * s, basket)
        return o, b

    spots = [(-34, 120, 88, 1.35, 0, 1, 0), (30, 170, 112, 1.25, 3, 2, 2), (66, 250, 84, 1.2, 4, 6, 1), (-88, 300, 118, 1.2, 5, 2, 0), (4, 330, 80, 1.1, 1, 0, 1),
             (120, 420, 122, 1.2, 0, 2, 2), (-30, 460, 108, 1.1, 6, 3, 0), (-150, 480, 90, 1.1, 1, 2, 1), (60, 560, 128, 1.1, 5, 6, 0), (190, 620, 100, 1.1, 4, 2, 0), (-80, 650, 134, 1.0, 0, 6, 2)]
    for px, py, pz, s, a, b, kd in spots:
        balloon(px, py, pz, s, pal[a], pal[b], kd)
    s = sun_dir(6, 48)
    sky(6, 48, 0.24, aerosol=1.7, clouds={"cover": 0.4, "stretch": 5, "light": (2.6, 1.6, 1.1), "dark": (0.8, 0.62, 0.7), "seed": 90, "soft": 0.3})
    sun(7, 48, 4.4, (1, 0.7, 0.44), 0.7)
    camera((0, -40, 92), (2, 260, 88), 48)
    r = Shot(w, h, q.samples)
    r.haze(0.0011, (0.85, 0.78, 0.84), s, (0.45, 0.26, 0.12), 8, horizon=0.03)
    r.haze(0.006, (0.95, 0.88, 0.9), s, (0.4, 0.24, 0.1), 8, height=16, base=18)
    return develop(r.rgb, 0.0, temp=0.01, sat=1.12, contrast=0.26)

# --------------------------------------------------------------------------- run


class Quality:
    def __init__(self, preview, samples):
        self.preview, self.samples = preview, 24 if preview else samples * 2 // 3

    def __call__(self, steps):
        return max(60, steps // 2) if self.preview else steps

    def level(self, full, small):
        return small if self.preview else full

    def count(self, n):
        return n // 2 if self.preview else n


def exif_of(name, exif):
    """What the camera would have written; `exif` is "ISO|aperture|time|focal length|date"."""
    iso, f, t, mm, when = exif["exif"].split("|")
    mm = int(mm)
    lens = exif.get("lens") or next(l for top, l in ((23, "14-24mm F2.8"), (70, "24-70mm F2.8"), (200, "70-200mm F2.8"), (999, "200-600mm F5.6-6.3")) if mm <= top)
    num, den = (t.split("/") + ["1"])[:2]
    date = when.replace("-", ":", 2)
    return {
        "ImageDescription": name.replace("-", " "), "Make": "Krocon", "Model": "Krocon X1", "Orientation": 1,
        "Software": "Photo Commander demo set", "DateTime": date, "DateTimeOriginal": date, "DateTimeDigitized": date,
        "ExposureTime": (round(float(num) * 10), int(den) * 10) if "." in num else (int(num), int(den)),
        "FNumber": (round(float(f[1:]) * 10), 10), "ISO": int(iso), "ExifVersion": b"0232", "FocalLength": (mm, 1),
        "FocalLengthIn35mmFilm": mm, "ColorSpace": 1, "LensModel": lens,
    }


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    opt = {a: argv[i + 1] if i + 1 < len(argv) else "" for i, a in enumerate(argv) if a.startswith("--")}
    out, only = opt.get("--out"), [s for s in opt.get("--only", "").split(",") if s]
    if not out:
        sys.exit("usage: blender -b --factory-startup -P demo-photos.py -- --out <folder> [--only a,b] [--preview]")
    number = 1204
    for name, (folder, size, samples, exif, fn) in SCENES.items():
        number += 7 + len(name)
        if only and name not in only:
            continue
        preview = "--preview" in argv
        over = 1 if preview else 1.4  # render larger, then shrink: clean edges between haze and sky
        size = [int(v / 4) if preview else int(v * 0.9) for v in size]
        w, h = [int(v * over) for v in size]
        t = time.time()
        k.reset()
        px = fn(w, h, Quality(preview, samples))
        px = k.shrink(px, *size)
        path = os.path.join(out, name + ".jpg") if preview else os.path.join(out, folder, f"PHC_{number:04d}.jpg")
        k.save(path, px, exif_of(name, exif))
        print(f"PHOTO {name} {px.shape[1]}x{px.shape[0]} {time.time() - t:.1f}s", flush=True)


if __name__ == "__main__":
    main()
