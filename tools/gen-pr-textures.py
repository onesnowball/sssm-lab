"""Procedural, tileable PBR textures for the photoreal print card (and reusable by other figures).
Everything is synthesised here (no downloaded assets): spectral (FFT) noise is periodic, so every
map tiles seamlessly. Outputs WebP: albedo in sRGB, normal (OpenGL, +Y up) and ORM (R=AO,
G=roughness, B=metalness) in linear values."""
import os, sys
import numpy as np
from PIL import Image

OUT_PR = sys.argv[1]
OUT_PRINT = sys.argv[2]
os.makedirs(OUT_PR, exist_ok=True)
os.makedirs(OUT_PRINT, exist_ok=True)


def spectral(n, beta, seed, fmin=1.0, fmax=None, aniso=(1.0, 1.0)):
    """Periodic noise with power ~ 1/f^beta, band-limited to [fmin, fmax] cycles per tile.
    aniso scales frequencies per axis (x, y): >1 compresses features along that axis."""
    r = np.random.default_rng(seed)
    w = r.standard_normal((n, n))
    F = np.fft.fft2(w)
    fy = np.fft.fftfreq(n)[:, None] * n * aniso[1]
    fx = np.fft.fftfreq(n)[None, :] * n * aniso[0]
    f = np.sqrt(fx ** 2 + fy ** 2)
    f[0, 0] = 1.0
    amp = f ** (-beta / 2.0)
    amp[f < fmin] = 0.0
    if fmax is not None:
        amp *= np.exp(-(f / fmax) ** 2)
    amp[0, 0] = 0.0
    out = np.real(np.fft.ifft2(F * amp))
    out -= out.mean()
    out /= out.std() + 1e-9
    return out


def blur(a, sigma):
    n = a.shape[0]
    fy = np.fft.fftfreq(n)[:, None]
    fx = np.fft.fftfreq(n)[None, :]
    g = np.exp(-2 * (np.pi * sigma) ** 2 * (fx ** 2 + fy ** 2))
    return np.real(np.fft.ifft2(np.fft.fft2(a) * g))


def normal_from_height(h, strength):
    dx = (np.roll(h, -1, 1) - np.roll(h, 1, 1)) * 0.5
    dy = (np.roll(h, -1, 0) - np.roll(h, 1, 0)) * 0.5
    nx, ny, nz = -dx * strength, dy * strength, np.ones_like(h)   # OpenGL convention (+Y up in texture)
    l = np.sqrt(nx * nx + ny * ny + nz * nz)
    return np.stack([nx / l, ny / l, nz / l], -1)


def disks(n, count, rmin, rmax, seed, stretch=1.0):
    """Sum of soft round dents (pores), periodic, radius in px; stretch elongates along x."""
    r = np.random.default_rng(seed)
    out = np.zeros((n, n))
    yy, xx = np.mgrid[0:n, 0:n]
    for _ in range(count):
        cx, cy = r.uniform(0, n), r.uniform(0, n)
        rad = r.uniform(rmin, rmax)
        R = int(rad * stretch * 2.5) + 2
        x0, y0 = int(cx) - R, int(cy) - R
        xs = (np.arange(x0, x0 + 2 * R) % n)
        ys = (np.arange(y0, y0 + 2 * R) % n)
        dx = (np.arange(x0, x0 + 2 * R) - cx)[None, :] / stretch
        dy = (np.arange(y0, y0 + 2 * R) - cy)[:, None]
        d2 = (dx * dx + dy * dy) / (rad * rad)
        bump = np.exp(-d2 * 2.2) * (d2 < 4)
        out[np.ix_(ys, xs)] = np.maximum(out[np.ix_(ys, xs)], bump)
    return out


def save(arr, path, srgb_float=None, q=82):
    a = np.clip(arr, 0, 1)
    if a.ndim == 2:
        img = Image.fromarray((a * 255 + 0.5).astype(np.uint8), 'L').convert('RGB')
    else:
        img = Image.fromarray((a * 255 + 0.5).astype(np.uint8), 'RGB')
    img.save(path, 'WEBP', quality=q, method=6)
    print(os.path.basename(path), os.path.getsize(path) // 1024, 'KB')


def norm01(a, lo=-3, hi=3):
    return np.clip((a - lo) / (hi - lo), 0, 1)


# ── concrete: printed mortar (fine sand, cement paste, small pores, faint drag marks along x) ──
N = 1024
grain = spectral(N, 0.2, 11, fmin=60)                       # sand-grain scale speckle
grain2 = spectral(N, 0.6, 12, fmin=20, fmax=300)
mott = spectral(N, 2.6, 13, fmin=1, fmax=40)                # cement-paste mottling
drag = spectral(N, 1.6, 14, fmin=3, fmax=220, aniso=(0.12, 1.0))   # streaks along x (print direction)
pores = disks(N, 900, 1.2, 4.2, 15, stretch=1.6)
pores_big = disks(N, 90, 4.0, 8.0, 16, stretch=1.4)
height = 0.35 * grain2 + 0.18 * grain + 0.25 * drag + 0.25 * mott - 2.6 * pores - 3.2 * pores_big
height = blur(height, 0.6)
# albedo: grey cement with warm-cool variation, light and dark sand grains, dark pores
r = np.random.default_rng(17)
base = np.array([0.56, 0.555, 0.535])
lum = 1.0 + 0.055 * mott + 0.035 * grain2 + 0.03 * drag
sand = spectral(N, 0.0, 18, fmin=150)
light = (sand > 2.1).astype(float)
dark = (sand < -2.2).astype(float)
warm = spectral(N, 2.0, 19, fmin=1, fmax=25)
alb = base[None, None, :] * lum[..., None]
alb = alb * (1 + 0.025 * warm[..., None] * np.array([1.0, 0.2, -0.8]))
alb = alb * (1 + 0.22 * light[..., None]) * (1 - 0.28 * dark[..., None])
alb = alb * (1 - 0.55 * pores[..., None] - 0.65 * pores_big[..., None])
# albedo values are linear-ish reflectance; store as sRGB
alb_srgb = np.where(alb <= 0.0031308, alb * 12.92, 1.055 * np.power(np.clip(alb, 0, 1), 1 / 2.4) - 0.055)
save(alb_srgb, f'{OUT_PR}/concrete-mortar-albedo-1k.webp')
nrm = normal_from_height(height, 1.6)
save(nrm * 0.5 + 0.5, f'{OUT_PR}/concrete-mortar-normal-1k.webp', q=86)
cav = np.clip(1.0 - 0.9 * np.maximum(0, blur(height, 3.0) - height), 0, 1)
ao = np.clip(cav * (1 - 0.6 * pores - 0.7 * pores_big), 0, 1)
rough = np.clip(0.80 + 0.06 * grain2 + 0.05 * mott + 0.12 * pores, 0, 1)
save(np.stack([ao, rough, np.zeros_like(ao)], -1), f'{OUT_PR}/concrete-mortar-orm-1k.webp')

# ── brushed steel (streaks along x, a few scratches) ──
N = 512
streak = spectral(N, 1.2, 21, fmin=4, aniso=(0.03, 1.0))
fine = spectral(N, 0.4, 22, fmin=60, aniso=(0.08, 1.0))
blot = spectral(N, 2.5, 23, fmin=1, fmax=12)
scr = np.zeros((N, N))
rr = np.random.default_rng(24)
for _ in range(60):
    y0, x0 = rr.uniform(0, N), rr.uniform(0, N)
    ang, ln = rr.normal(0, 0.25), rr.uniform(30, 220)
    t = np.linspace(0, 1, int(ln * 2))
    xs = (x0 + np.cos(ang) * ln * t).astype(int) % N
    ys = (y0 + np.sin(ang) * ln * t).astype(int) % N
    scr[ys, xs] = np.maximum(scr[ys, xs], rr.uniform(0.4, 1.0))
scr = blur(scr, 0.5)
h = 0.6 * streak + 0.4 * fine - 3.0 * scr
salb = 0.64 + 0.035 * streak + 0.02 * fine + 0.03 * blot - 0.08 * scr
salb = np.repeat(salb[..., None], 3, -1) * np.array([0.98, 1.0, 1.03])
salb_srgb = 1.055 * np.power(np.clip(salb, 0, 1), 1 / 2.4) - 0.055
save(salb_srgb, f'{OUT_PR}/steel-brushed-albedo-512.webp')
save(normal_from_height(h, 0.9) * 0.5 + 0.5, f'{OUT_PR}/steel-brushed-normal-512.webp', q=86)
srough = np.clip(0.30 + 0.06 * streak + 0.05 * blot + 0.18 * scr, 0, 1)
save(np.stack([np.ones_like(srough), srough, np.ones_like(srough)], -1), f'{OUT_PR}/steel-brushed-orm-512.webp')

# ── worn steel plate (shot-blasted, sanding swirls, scratches, cement residue, a little rust) ──
N = 1024
blast = spectral(N, 0.3, 31, fmin=160)
patch = spectral(N, 2.4, 32, fmin=1, fmax=18)
resid = blur(np.clip(spectral(N, 2.0, 33, fmin=3, fmax=70) - 1.1, 0, None) * 0.16, 1.5)
rust = blur(np.clip(spectral(N, 2.3, 34, fmin=3, fmax=60) - 2.1, 0, None), 3.0)
yy, xx = np.mgrid[0:N, 0:N]
sw = np.zeros((N, N))
rs = np.random.default_rng(35)
for _ in range(26):                                     # sanding-disc swirls
    cx, cy, R = rs.uniform(0, N), rs.uniform(0, N), rs.uniform(40, 140)
    dx = ((xx - cx + N / 2) % N) - N / 2
    dy = ((yy - cy + N / 2) % N) - N / 2
    d = np.sqrt(dx * dx + dy * dy)
    ring = np.sin(d * rs.uniform(0.6, 1.1) + rs.uniform(0, 6)) * np.exp(-(d / R) ** 2)
    sw += 0.5 * ring
sc = np.zeros((N, N))
for _ in range(140):
    y0, x0 = rs.uniform(0, N), rs.uniform(0, N)
    ang, ln = rs.uniform(0, np.pi), rs.uniform(20, 260)
    t = np.linspace(0, 1, int(ln * 2))
    xs = (x0 + np.cos(ang) * ln * t).astype(int) % N
    ys = (y0 + np.sin(ang) * ln * t).astype(int) % N
    sc[ys, xs] = np.maximum(sc[ys, xs], rs.uniform(0.3, 1.0))
sc = blur(sc, 0.6)
ph = 0.25 * blast + 0.2 * sw - 2.0 * sc + 0.5 * resid
palb = 0.42 + 0.025 * blast + 0.04 * patch + 0.05 * sc
palb = np.repeat(palb[..., None], 3, -1) * np.array([0.97, 1.0, 1.04])
res_col = np.array([0.55, 0.53, 0.50])
palb = palb * (1 - np.clip(resid, 0, 1)[..., None] * 0.5) + res_col * np.clip(resid, 0, 1)[..., None] * 0.5
rust_col = np.array([0.36, 0.18, 0.08])
rk = np.clip(rust * 0.6, 0, 0.35)[..., None]
palb = palb * (1 - rk) + rust_col * rk
palb_srgb = 1.055 * np.power(np.clip(palb, 0, 1), 1 / 2.4) - 0.055
save(palb_srgb, f'{OUT_PR}/steel-plate-worn-albedo-1k.webp')
save(normal_from_height(ph, 0.7) * 0.5 + 0.5, f'{OUT_PR}/steel-plate-worn-normal-1k.webp', q=84)
prough = np.clip(0.42 + 0.05 * blast + 0.06 * patch + 0.35 * np.clip(resid, 0, 1) + 0.3 * rk[..., 0] - 0.06 * sc, 0, 1)
pmetal = np.clip(0.9 - 0.8 * np.clip(resid, 0, 1) - 0.9 * rk[..., 0], 0, 1)
pao = np.clip(1 - 0.25 * np.clip(resid, 0, 1) * 0 - 0.3 * sc, 0, 1)
save(np.stack([pao, prough, pmetal], -1), f'{OUT_PR}/steel-plate-worn-orm-1k.webp')

# ── micro-noise normal (orange-peel paint, rubber) ──
N = 256
mn = spectral(N, 0.8, 41, fmin=8)
save(normal_from_height(mn, 0.35) * 0.5 + 0.5, f'{OUT_PR}/micro-noise-normal-256.webp', q=86)
