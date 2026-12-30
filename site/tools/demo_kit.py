"""Building blocks of demo-photos.py: noise, terrain, materials, camera, and the "darkroom" that
turns a Cycles render into a photo (haze, glow, film curve, grain, EXIF).

Runs inside Blender (Python with numpy and OpenImageIO on board), needs nothing else.
"""

import math
import os
import struct
import tempfile

import bpy
import numpy as np
import OpenImageIO as oiio
from mathutils import Vector

# --------------------------------------------------------------------------- noise


def _hash(ix, iy, seed):
    h = (ix.astype(np.int64) * 374761393 + iy.astype(np.int64) * 668265263 + seed * 974634777) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    return h ^ (h >> 16)


def perlin(x, y, seed=0):
    """Gradient noise in about -1..1."""
    ix, iy = np.floor(x), np.floor(y)
    fx, fy = (x - ix).astype(np.float32), (y - iy).astype(np.float32)
    ix, iy = ix.astype(np.int64), iy.astype(np.int64)
    u, v = fx * fx * fx * (fx * (fx * 6 - 15) + 10), fy * fy * fy * (fy * (fy * 6 - 15) + 10)

    def g(dx, dy):
        a = _hash(ix + dx, iy + dy, seed).astype(np.float32) * (2 * np.pi / 4294967296)
        return np.cos(a) * (fx - dx) + np.sin(a) * (fy - dy)

    a = g(0, 0) + u * (g(1, 0) - g(0, 0))
    b = g(0, 1) + u * (g(1, 1) - g(0, 1))
    return (a + v * (b - a)) * 1.5


def fbm(x, y, octaves=8, seed=0, gain=0.5, lac=2.03):
    out, amp, total = np.zeros_like(x, dtype=np.float32), 1.0, 0.0
    for o in range(octaves):
        out += amp * perlin(x + o * 17.3, y - o * 9.1, seed + o * 31)
        total += amp
        amp *= gain
        x, y = x * lac, y * lac
    return out / total


def ridged(x, y, octaves=9, seed=0, gain=0.52, lac=2.07, sharp=1.0):
    """Ridged multifractal: sharp crests, detail mostly where it is high already."""
    out, amp, total, weight = np.zeros_like(x, dtype=np.float32), 1.0, 0.0, 1.0
    for o in range(octaves):
        n = 1 - np.abs(perlin(x + o * 13.7, y + o * 5.3, seed + o * 53))
        n = np.clip(n, 0, 1) ** (2 * sharp)
        out += amp * n * weight
        total += amp
        weight = np.clip(n * 1.6, 0, 1)
        amp *= gain
        x, y = x * lac, y * lac
    return out / total


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def erode(z, cell, steps=160, rain=0.012, evap=0.018, cap=0.9, dissolve=0.35, deposit=0.35, seed=0):
    """Hydraulic erosion (virtual pipes): carves gullies and spurs, fills the valley floors."""
    rng = np.random.default_rng(seed)
    b = z.astype(np.float32).copy()
    d = np.zeros_like(b)
    s = np.zeros_like(b)
    f = [np.zeros_like(b) for _ in range(4)]
    dt, g = 0.02 * cell / 0.1, 9.81
    k = dt * g * cell
    noise = 0.7 + 0.6 * rng.random(b.shape, dtype=np.float32)

    def shift(a, axis, by):
        r = np.roll(a, by, axis)
        idx = [slice(None)] * 2
        idx[axis] = 0 if by == 1 else -1
        r[tuple(idx)] = a[tuple(idx)]
        return r

    for _ in range(steps):
        d += dt * rain * noise * cell * 40
        h = b + d
        nb = [(1, 1), (1, -1), (0, 1), (0, -1)]
        for i, (ax, by) in enumerate(nb):
            f[i] = np.maximum(0, f[i] * 0.995 + k * (h - shift(h, ax, by)) / cell * 0.5)
        total = f[0] + f[1] + f[2] + f[3]
        scale = np.minimum(1, d * cell * cell / (total * dt + 1e-9))
        for i in range(4):
            f[i] *= scale
        inflow = shift(f[0], 1, -1) + shift(f[1], 1, 1) + shift(f[2], 0, -1) + shift(f[3], 0, 1)
        out = f[0] + f[1] + f[2] + f[3]
        d2 = np.maximum(0, d + dt * (inflow - out) / (cell * cell))
        mean = 0.5 * (d + d2) + 1e-4
        vx = (shift(f[1], 1, 1) - f[0] + f[1] - shift(f[0], 1, -1)) * 0.5 / (cell * mean)
        vy = (shift(f[3], 0, 1) - f[2] + f[3] - shift(f[2], 0, -1)) * 0.5 / (cell * mean)
        speed = np.minimum(np.hypot(vx, vy), 12)
        d = d2
        gy, gx = np.gradient(b, cell)
        tilt = np.sqrt(gx * gx + gy * gy)
        c = cap * 0.02 * cell * np.clip(tilt, 0.05, 1.5) * speed * np.minimum(d / (0.02 * cell), 1)
        diff = c - s
        b2 = np.where(diff > 0, -dissolve * diff, -deposit * diff)
        b += b2
        s -= b2
        n = b.shape[0]
        yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
        s = sample(s, xx - np.clip(vx * dt / cell, -2, 2), yy - np.clip(vy * dt / cell, -2, 2))
        d *= 1 - evap
    return b


def settle(z, cell, talus=1.7, steps=24):
    """No needles: nothing stands steeper than the given slope."""
    z = z.copy()
    for _ in range(steps):
        for ax in (0, 1):
            for by in (1, -1):
                r = np.roll(z, by, ax)
                idx = [slice(None)] * 2
                idx[ax] = 0 if by == 1 else -1
                r[tuple(idx)] = z[tuple(idx)]
                z = np.minimum(z, r + talus * cell)
    return z


def sample(a, x, y):
    n, m = a.shape
    x, y = np.clip(x, 0, m - 1.001), np.clip(y, 0, n - 1.001)
    ix, iy = x.astype(np.int32), y.astype(np.int32)
    fx, fy = x - ix, y - iy
    return (a[iy, ix] * (1 - fx) + a[iy, ix + 1] * fx) * (1 - fy) + (a[iy + 1, ix] * (1 - fx) + a[iy + 1, ix + 1] * fx) * fy


def blur(a, sigma):
    """Gaussian blur over FFT, any radius, last axis = channels if there are three."""
    if a.ndim == 3:
        return np.stack([blur(a[..., i], sigma) for i in range(a.shape[2])], -1)
    pad = int(min(sigma * 3, max(a.shape)))
    p = np.pad(a, pad, mode="edge")
    fy, fx = np.fft.fftfreq(p.shape[0])[:, None], np.fft.rfftfreq(p.shape[1])[None, :]
    k = np.exp(-2 * (np.pi * sigma) ** 2 * (fx * fx + fy * fy))
    r = np.fft.irfft2(np.fft.rfft2(p) * k, s=p.shape)
    return r[pad : pad + a.shape[0], pad : pad + a.shape[1]].astype(np.float32)


def scatter(n, box, dist, seed=0, keep=None):
    """Points with a minimum distance in a rectangle (x0, y0, x1, y1), by grid jitter."""
    rng = np.random.default_rng(seed)
    x0, y0, x1, y1 = box
    gx, gy = np.meshgrid(np.arange(x0, x1, dist), np.arange(y0, y1, dist))
    p = np.stack([gx.ravel(), gy.ravel()], -1) + rng.uniform(-0.42, 0.42, (gx.size, 2)) * dist
    if keep is not None:
        p = p[keep(p[:, 0], p[:, 1], rng)]
    rng.shuffle(p)
    return p[:n]


# --------------------------------------------------------------------------- scene


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for kind in ("METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"):
        try:
            prefs.compute_device_type = kind
            prefs.refresh_devices()
            break
        except TypeError:
            continue
    s = bpy.context.scene
    s.render.engine = "CYCLES"
    s.cycles.device = "GPU"
    s.cycles.use_denoising = True
    s.cycles.denoiser = "OPENIMAGEDENOISE"
    s.cycles.max_bounces = 8
    s.cycles.transparent_max_bounces = 24
    s.cycles.sample_clamp_indirect = 8
    s.cycles.caustics_reflective = False
    s.cycles.caustics_refractive = False
    s.view_layers[0].use_pass_z = True
    s.world = bpy.data.worlds.new("world")
    s.world.use_nodes = True
    return s


def rgb(*c):
    return (c[0], c[1], c[2], 1.0)


class Mat:
    """A material (or world) as a small node builder."""

    def __init__(self, name="m", tree=None):
        if tree is None:
            self.m = bpy.data.materials.new(name)
            self.m.use_nodes = True
            self.t = self.m.node_tree
        else:
            self.m, self.t = None, tree
        self.t.nodes.clear()

    def n(self, kind, props=None, **inputs):
        node = self.t.nodes.new("ShaderNode" + kind)
        for k, v in (props or {}).items():
            setattr(node, k, v)
        for k, v in inputs.items():
            self.put(node, k.replace("_", " "), v)
        return node

    def put(self, node, key, v):
        sock = node.inputs[int(key)] if str(key).isdigit() else node.inputs[key]
        if isinstance(v, tuple) and len(v) == 2 and hasattr(v[0], "outputs"):
            self.t.links.new(v[0].outputs[v[1]], sock)
        elif hasattr(v, "outputs"):
            self.t.links.new(v.outputs[0], sock)
        else:
            sock.default_value = v

    def math(self, op, a, b=0.0, c=0.0):
        node = self.t.nodes.new("ShaderNodeMath")
        node.operation = op
        for i, v in enumerate((a, b, c)):
            self.put(node, i, v)
        return node

    def ramp(self, fac, stops, mode="LINEAR"):
        node = self.t.nodes.new("ShaderNodeValToRGB")
        el = node.color_ramp.elements
        node.color_ramp.interpolation = mode
        while len(el) < len(stops):
            el.new(0.5)
        for e, (p, c) in zip(el, stops):
            e.position = p
            e.color = c if len(c) == 4 else (*c, 1)
        self.put(node, "Fac" if "Fac" in node.inputs else 0, fac)
        return node

    def mix(self, fac, a, b, blend="MIX"):
        node = self.t.nodes.new("ShaderNodeMix")
        node.data_type = "RGBA"
        node.blend_type = blend
        node.inputs[0].default_value = 0.5
        self.put(node, 0, fac)
        self.put(node, 6, a)
        self.put(node, 7, b)
        return (node, 2)

    def noise(self, scale, detail=6, rough=0.55, coord=None, distortion=0.0):
        node = self.n("TexNoise", Scale=scale, Detail=detail, Roughness=rough, Distortion=distortion)
        if coord is not None:
            self.put(node, "Vector", coord)
        return node

    def attr(self, name):
        return self.n("Attribute", {"attribute_name": name})

    def out(self, shader, displacement=None, volume=None):
        o = self.t.nodes.new("ShaderNodeOutputMaterial" if self.m else "ShaderNodeOutputWorld")
        if shader is not None:
            self.put(o, "Surface", shader)
        if volume is not None:
            self.put(o, "Volume", volume)
        return self.m


def plain(name, color, rough=0.6, metal=0.0, **more):
    m = Mat(name)
    p = m.n("BsdfPrincipled", **{"Base_Color": rgb(*color), "Roughness": rough, "Metallic": metal, **more})
    return m.out(p)


def glow(name, color, strength):
    m = Mat(name)
    return m.out(m.n("Emission", Color=rgb(*color), Strength=strength))


def mesh(name, verts, faces, mat=None, smooth_shading=True, attrs=None):
    me = bpy.data.meshes.new(name)
    verts = np.asarray(verts, np.float32).reshape(-1, 3)
    faces = np.asarray(faces, np.int32)
    k = faces.shape[1]
    me.vertices.add(len(verts))
    me.vertices.foreach_set("co", verts.ravel())
    me.loops.add(faces.size)
    me.loops.foreach_set("vertex_index", faces.ravel())
    me.polygons.add(len(faces))
    me.polygons.foreach_set("loop_start", np.arange(len(faces), dtype=np.int32) * k)
    me.polygons.foreach_set("use_smooth", np.full(len(faces), smooth_shading))
    for key, val in (attrs or {}).items():
        if val.ndim == 1:
            me.attributes.new(key, "FLOAT", "POINT").data.foreach_set("value", val.astype(np.float32))
        else:
            col = np.concatenate([val, np.ones((len(val), 1))], 1).astype(np.float32)
            me.attributes.new(key, "FLOAT_COLOR", "POINT").data.foreach_set("color", col.ravel())
    me.update()
    me.validate()
    if mat:
        me.materials.append(mat)
    return me


def add(me, loc=(0, 0, 0), rot=(0, 0, 0), scale=1.0, name=None):
    o = bpy.data.objects.new(name or me.name, me)
    o.location = loc
    o.rotation_euler = rot
    o.scale = (scale,) * 3 if np.isscalar(scale) else scale
    bpy.context.scene.collection.objects.link(o)
    return o


def grid_mesh(name, x, y, z, mat=None, attrs=None):
    n, m = z.shape
    verts = np.stack([x, y, z], -1)
    i = np.arange(n * m).reshape(n, m)
    faces = np.stack([i[:-1, :-1], i[:-1, 1:], i[1:, 1:], i[1:, :-1]], -1).reshape(-1, 4)
    flat = {k: v.reshape(-1, *v.shape[2:]) for k, v in (attrs or {}).items()}
    return mesh(name, verts, faces, mat, attrs=flat)


def plane(size, mat, loc=(0, 0, 0)):
    s = size / 2
    return add(mesh("plane", [(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [(0, 1, 2, 3)], mat), loc)


def prim(kind, mat=None, smooth_shading=True, **kw):
    getattr(bpy.ops.mesh, f"primitive_{kind}_add")(**kw)
    o = bpy.context.object
    if mat:
        o.data.materials.append(mat)
    if smooth_shading:
        o.data.polygons.foreach_set("use_smooth", np.ones(len(o.data.polygons), bool))
    return o


def modifier(o, kind, **kw):
    m = o.modifiers.new(kind.lower(), kind)
    for k, v in kw.items():
        setattr(m, k, v)
    return m


def sun_dir(elev, rot):
    """Direction to the sun: elevation and compass angle in degrees, 0 = +Y, 90 = +X."""
    e, r = math.radians(elev), math.radians(rot)
    return np.array([math.sin(r) * math.cos(e), math.cos(r) * math.cos(e), math.sin(e)])


def sun(elev, rot, strength=4.0, color=(1, 0.95, 0.88), angle=0.6):
    li = bpy.data.lights.new("sun", "SUN")
    li.energy, li.color, li.angle = strength, color, math.radians(angle)
    o = bpy.data.objects.new("sun", li)
    o.rotation_euler = Vector(-sun_dir(elev, rot)).to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.collection.objects.link(o)
    return o


def area(loc, target, size, power, color=(1, 1, 1)):
    li = bpy.data.lights.new("area", "AREA")
    li.shape, li.size, li.energy, li.color = "DISK", size, power, color
    o = bpy.data.objects.new("area", li)
    o.location = loc
    o.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.collection.objects.link(o)
    return o


def sky(elev, rot, strength=1.0, air=1.0, aerosol=1.0, ozone=1.0, altitude=0.0, disc=True, size=0.545, clouds=None):
    """The physical sky of Cycles, with a layer of high clouds if wanted.

    clouds: dict(cover, scale, stretch, light, dark, soft, seed)
    """
    w = Mat(tree=bpy.context.scene.world.node_tree)
    s = w.n("TexSky", {
        "sky_type": "MULTIPLE_SCATTERING", "sun_elevation": math.radians(elev), "sun_rotation": math.radians(rot),
        "air_density": air, "aerosol_density": aerosol, "ozone_density": ozone, "altitude": altitude,
        "sun_disc": disc, "sun_size": math.radians(size),
    })
    color = s
    if clouds:
        c = {"cover": 0.5, "scale": 1.0, "stretch": 3.0, "light": (1, 1, 1), "dark": (0.3, 0.3, 0.35), "soft": 0.18,
             "seed": 0.0, "amount": 0.9, "bright": 1.0, "low": 0.04} | clouds
        d = w.n("TexCoord")
        sep = w.n("SeparateXYZ", Vector=(d, "Generated"))
        up = w.math("MAXIMUM", (sep, 2), 0.0)
        den = w.math("ADD", up, 0.09)
        u, v = w.math("DIVIDE", (sep, 0), den), w.math("DIVIDE", (sep, 1), den)
        p = w.n("CombineXYZ", X=w.math("MULTIPLY", u, c["scale"] / c["stretch"]), Y=w.math("MULTIPLY", v, c["scale"]), Z=c["seed"])
        big = w.noise(1.3, 12, 0.6, p, 0.6)
        edge = w.noise(4.2, 8, 0.65, p, 1.2)
        dens = w.math("ADD", w.math("MULTIPLY", big, 0.8), w.math("MULTIPLY", edge, 0.2))
        a = 1 - c["cover"]
        mask = w.n("MapRange", {"interpolation_type": "SMOOTHSTEP"}, **{"Value": dens, "From_Min": a, "From_Max": a + c["soft"]})
        horizon = w.n("MapRange", {"interpolation_type": "SMOOTHSTEP"}, **{"Value": up, "From_Min": 0.0, "From_Max": c["low"]})
        fac = w.math("MULTIPLY", w.math("MULTIPLY", mask, horizon), c["amount"])
        thick = w.n("MapRange", **{"Value": dens, "From_Min": a + c["soft"] * 0.3, "From_Max": a + c["soft"] * 1.6})
        tone = w.mix(thick, rgb(*[x * c["bright"] for x in c["light"]]), rgb(*[x * c["bright"] for x in c["dark"]]))
        color = w.mix(fac, s, tone)
    w.out(w.n("Background", Color=color, Strength=strength))


def backdrop(color, strength=1.0, top=None):
    """An even or two-tone surrounding light without a sky."""
    w = Mat(tree=bpy.context.scene.world.node_tree)
    c = rgb(*color)
    if top:
        d = w.n("SeparateXYZ", Vector=(w.n("TexCoord"), "Generated"))
        c = w.mix(w.n("MapRange", **{"Value": (d, 2), "From_Min": -0.1, "From_Max": 0.6}), rgb(*color), rgb(*top))
    w.out(w.n("Background", Color=c, Strength=strength))


def camera(loc, target, mm=35, fstop=None, focus=None, blades=0, roll=0.0, shift=(0, 0)):
    c = bpy.data.cameras.new("cam")
    c.lens, c.sensor_width, c.clip_start, c.clip_end = mm, 36, 0.01, 100000
    c.shift_x, c.shift_y = shift
    o = bpy.data.objects.new("cam", c)
    o.location = loc
    q = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y")
    o.rotation_euler = q.to_euler()
    if roll:
        o.rotation_euler.rotate_axis("Z", math.radians(roll))
    if fstop:
        c.dof.use_dof = True
        c.dof.aperture_fstop = fstop
        c.dof.focus_distance = focus if focus else (Vector(target) - Vector(loc)).length
        c.dof.aperture_blades = blades
    bpy.context.scene.collection.objects.link(o)
    bpy.context.scene.camera = o
    return o


# --------------------------------------------------------------------------- render and darkroom


class Shot:
    """The finished render: linear light, distance, and where every pixel lies in the world."""

    def __init__(self, w, h, samples, transparent=False):
        s = bpy.context.scene
        s.render.resolution_x, s.render.resolution_y, s.render.resolution_percentage = w, h, 100
        s.render.film_transparent = transparent
        s.cycles.samples = samples
        s.cycles.use_adaptive_sampling = True
        s.cycles.adaptive_threshold = 0.02
        im = s.render.image_settings
        im.media_type = "MULTI_LAYER_IMAGE"
        im.file_format = "OPEN_EXR_MULTILAYER"
        im.color_depth = "32"
        path = os.path.join(tempfile.gettempdir(), f"pc-demo-{os.getpid()}.exr")
        s.render.filepath = path
        bpy.ops.render.render(write_still=True)
        src = oiio.ImageInput.open(path)
        names, parts, i = [], [], 0
        while src.seek_subimage(i, 0):  # one part per render pass
            names += src.spec().channelnames
            parts.append(np.atleast_3d(src.read_image(i, 0, 0, src.spec().nchannels, "float")))
            i += 1
        px = np.concatenate(parts, -1)
        src.close()
        os.remove(path)

        def ch(layer, c):
            for i, n in enumerate(names):
                if n.split(".")[-2:] == [layer, c]:
                    return px[..., i]
            raise KeyError(f"{layer}.{c} is not in {names}")

        self.rgb = np.nan_to_num(np.stack([ch("Combined", c) for c in "RGB"], -1))
        self.a = ch("Combined", "A") if transparent else np.ones(self.rgb.shape[:2], np.float32)
        self.z = ch("Depth", "Z")
        cam = s.camera
        m = np.array(cam.matrix_world)
        c = cam.data
        k = c.sensor_width / c.lens
        x = ((np.arange(w) + 0.5) / w - 0.5 + c.shift_x) * k
        y = (0.5 - (np.arange(h) + 0.5) / h + c.shift_y * w / h) * k * h / w
        xx, yy = np.meshgrid(x, y)
        d = np.stack([xx, yy, -np.ones_like(xx)], -1) @ m[:3, :3].T
        self.len = np.linalg.norm(d, axis=-1)
        self.dir = (d / self.len[..., None]).astype(np.float32)
        self.eye = m[:3, 3]
        self.dist = np.minimum(self.z * self.len, 1e6)
        self.sky = self.z > 1e6
        self.h, self.w = h, w

    def haze(self, density, color, sun=None, glow_color=None, glow_pow=8.0, height=None, base=0.0, far=None, sky=0.0, wave=None, horizon=None):
        """Aerial perspective: even haze, or a layer of mist that thins out with height.

        Its colours are factors on the sky at the horizon, so they stay right at any time of day.
        """
        low = self.sky & (self.dir[..., 2] < 0.16) & (self.dir[..., 2] > 0.01)
        level = np.median(self.rgb[low], 0) if low.sum() > 50 else np.ones(3, np.float32)
        color = np.asarray(color, np.float32) * (0.5 * level + 0.5 * level.mean())
        if glow_color is not None:
            glow_color = np.asarray(glow_color, np.float32) * level.mean()
        dist = np.where(self.sky, far or 1e5, self.dist).astype(np.float32)
        if height:
            z0 = self.eye[2] - base
            dz = self.dir[..., 2] * dist
            t = dz / height
            f = np.where(np.abs(t) < 1e-3, 1.0, (1 - np.exp(-np.clip(t, -50, 50))) / np.where(np.abs(t) < 1e-3, 1, t))
            od = density * dist * np.exp(-z0 / height) * f
        else:
            od = density * dist
        if wave is not None:
            od = od * wave
        k = 1 - np.exp(-np.clip(od, 0, 60))
        if horizon:  # the haze reaches up into the sky and hides the edge of the world
            sky = np.exp(-np.maximum(self.dir[..., 2], 0) / horizon)
            k = np.where(self.sky, sky, k)[..., None]
        else:
            k = np.where(self.sky, k * sky, k)[..., None]
        c = np.broadcast_to(np.asarray(color, np.float32), self.rgb.shape).copy()
        if sun is not None:
            p = np.clip(self.dir @ np.asarray(sun, np.float32), 0, 1) ** glow_pow
            c = c + p[..., None] * np.asarray(glow_color, np.float32)
        self.rgb = self.rgb * (1 - k) + c * k
        return self

    def hit(self):
        return self.eye + self.dir * self.dist[..., None]


def tone(x):
    """A film-like curve (after Narkowicz' fit of ACES), a little softer in the shadows."""
    a, b, c, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
    return np.clip((x * (a * x + b)) / (x * (c * x + d) + e), 0, 1)


def develop(img, ev=0.0, auto=True, temp=0.0, tint=0.0, sat=1.0, contrast=0.0, black=0.0, glow_amount=0.06, glow_at=1.0, vignette=0.25,
            grain=0.012, sharp=0.35, shadows=None, lights=None, mono=None, fade=0.0, seed=1):
    """Linear light to a finished 8-bit picture."""
    h, w = img.shape[:2]
    x = np.maximum(img, 0)
    if auto:  # meter the picture like a camera, then correct by hand with ev
        lum = np.maximum(x @ np.array([0.2126, 0.7152, 0.0722], np.float32), 1e-5)
        x = x * min(0.2 / float(np.exp(np.log(lum).mean())), 1.5 / float(np.percentile(lum, 92)))
    x = x * 2.0**ev
    x = x * np.array([1 + temp, 1 + tint, 1 - temp], np.float32)
    if glow_amount:
        hot = np.minimum(np.maximum(x - glow_at * 0.8, 0), 24)
        r = max(h, w)
        x = x + glow_amount * (blur(hot, r * 0.006) + 0.7 * blur(hot, r * 0.03) + 0.35 * blur(hot, r * 0.09))
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    rr = ((xx / w - 0.5) ** 2 + (yy / h - 0.5) ** 2 * (h / w) ** 1.2) * 2
    x = x * (1 - vignette * np.clip(rr, 0, 1) ** 1.3)[..., None]
    x = tone(x * 0.8)
    x = np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.maximum(x, 1e-6) ** (1 / 2.4) - 0.055)
    if mono is not None:
        x = np.repeat((x @ np.asarray(mono, np.float32) / sum(mono))[..., None], 3, -1)
    lum = (x @ np.array([0.2126, 0.7152, 0.0722], np.float32))[..., None]
    x = lum + (x - lum) * sat
    if contrast:
        x = np.clip(x, 0, 1)
        x = x + contrast * (x * x * (3 - 2 * x) - x)
    x = (x - black) / (1 - black)
    if shadows is not None:
        x = x + (1 - np.clip(lum * 2.2, 0, 1)) ** 2 * np.asarray(shadows, np.float32)
    if lights is not None:
        x = x + np.clip(lum * 2 - 1, 0, 1) ** 2 * np.asarray(lights, np.float32)
    if fade:
        x = x * (1 - fade) + fade * 0.35
    if sharp:
        x = x + sharp * (x - blur(x, max(h, w) / 2600))
    if grain:
        rng = np.random.default_rng(seed)
        g = blur(rng.normal(0, 1, (h, w)).astype(np.float32), 0.7) * 2.2 * min(1, max(h, w) / 2700)
        x = x + (g * grain * (0.35 + 1.3 * np.sqrt(np.clip(lum[..., 0], 0, 1)) * (1.25 - lum[..., 0])))[..., None]
    return (np.clip(x, 0, 1) * 255 + 0.5).astype(np.uint8)


def shrink(px, w, h):
    if px.shape[1] == w:
        return px
    src = oiio.ImageBuf(oiio.ImageSpec(px.shape[1], px.shape[0], 3, "uint8"))
    src.set_pixels(src.roi, px)
    return oiio.ImageBufAlgo.resize(src, "lanczos3", roi=oiio.ROI(0, w, 0, h, 0, 1, 0, 3)).get_pixels("uint8")


# EXIF tags by name: (directory, id, type); types: 2 text, 3 short, 5 fraction, 7 raw bytes
EXIF = {
    "ImageDescription": (0, 0x010E, 2), "Make": (0, 0x010F, 2), "Model": (0, 0x0110, 2), "Orientation": (0, 0x0112, 3),
    "Software": (0, 0x0131, 2), "DateTime": (0, 0x0132, 2),
    "ExposureTime": (1, 0x829A, 5), "FNumber": (1, 0x829D, 5), "ISO": (1, 0x8827, 3), "ExifVersion": (1, 0x9000, 7),
    "DateTimeOriginal": (1, 0x9003, 2), "DateTimeDigitized": (1, 0x9004, 2), "FocalLength": (1, 0x920A, 5),
    "ColorSpace": (1, 0xA001, 3), "FocalLengthIn35mmFilm": (1, 0xA405, 3), "LensModel": (1, 0xA434, 2),
}


def exif_block(tags):
    """The APP1 segment of a JPEG with these tags: text, whole numbers and (numerator, denominator)."""
    dirs = [[], []]
    for name, value in tags.items():
        where, tag, kind = EXIF[name]
        if kind == 2:
            data = value.encode() + b"\0"
            count = len(data)
        elif kind == 7:
            data, count = value, len(value)
        else:
            data, count = (struct.pack("<H", value), 1) if kind == 3 else (struct.pack("<II", *value), 1)
        dirs[where].append((tag, kind, count, data))
    dirs[0].append((0x8769, 4, 1, None))
    second = 8 + 2 + 12 * len(dirs[0]) + 4 + sum((len(d) + 1) // 2 * 2 for *_, d in dirs[0] if d and len(d) > 4)
    dirs[0][-1] = (0x8769, 4, 1, struct.pack("<I", second))
    out = b"II*\0" + struct.pack("<I", 8)
    for start, entries in zip((8, second), dirs):
        heap = start + 2 + 12 * len(entries) + 4
        head, tail = struct.pack("<H", len(entries)), b""
        for tag, kind, count, data in sorted(entries):
            head += struct.pack("<HHI", tag, kind, count)
            if len(data) <= 4:
                head += data.ljust(4, b"\0")
            else:
                head += struct.pack("<I", heap + len(tail))
                tail += data + b"\0" * (len(data) % 2)
        out += head + struct.pack("<I", 0) + tail
    return b"\xff\xe1" + struct.pack(">H", len(out) + 8) + b"Exif\0\0" + out


def save(path, px, exif, quality=93):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    spec = oiio.ImageSpec(px.shape[1], px.shape[0], 3, "uint8")
    spec["Compression"] = f"jpeg:{quality}"
    spec["jpeg:subsampling"] = "4:4:4"
    out = oiio.ImageOutput.create(path)
    out.open(path, spec)
    out.write_image(px)
    out.close()
    write_exif(path, exif)


def write_exif(path, exif):
    """Puts the block behind the start of the file; one that is there is replaced."""
    with open(path, "rb") as f:
        data = f.read()
    at, body = 2, b""
    while data[at + 1] != 0xDA:  # up to the picture itself
        end = at + 2 + struct.unpack(">H", data[at + 2 : at + 4])[0]
        if data[at + 1] not in (0xE1, 0xFE):
            body += data[at:end]
        at = end
    with open(path, "wb") as f:
        f.write(data[:2] + exif_block(exif) + body + data[at:])
