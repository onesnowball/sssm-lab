"""Derive an equirectangular tangent-space normal map from the LOLA DEM.
Slopes are finite differences over a fixed ground distance along the local east/north
directions (great-circle offsets, bilinear lookups), so the poles stay clean.
R = east component, G = north component, B = up. Exaggeration baked in (shader can rescale)."""
import sys, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
src, out_prefix = sys.argv[1], sys.argv[2]
EXAG = float(sys.argv[3]) if len(sys.argv) > 3 else 3.0
R = 1737400.0
im = Image.open(src)
h = np.asarray(im, dtype=np.float64) * 0.5 + 1727400.0 - R    # metres rel. 1737.4 km
src_img = Image.fromarray(h.astype(np.float32), mode='F').resize((2880, 1440), Image.BOX)
S = np.asarray(src_img, dtype=np.float64)
SH, SW = S.shape

def sample(lat, lon):
    # bilinear lookup in equirect S (row 0 = +90 lat, col 0 = -180 lon)
    x = (lon / (2 * np.pi) + 0.5) * SW - 0.5
    y = (0.5 - lat / np.pi) * SH - 0.5
    x0 = np.floor(x); y0 = np.floor(y); fx = x - x0; fy = y - y0
    x0 = x0.astype(np.int64); y0 = y0.astype(np.int64)
    x1 = (x0 + 1) % SW; x0 = x0 % SW
    y1 = np.clip(y0 + 1, 0, SH - 1); y0 = np.clip(y0, 0, SH - 1)
    a = S[y0, x0] * (1 - fx) + S[y0, x1] * fx
    b = S[y1, x0] * (1 - fx) + S[y1, x1] * fx
    return a * (1 - fy) + b * fy

W2, H2 = 2048, 1024
lat = (0.5 - (np.arange(H2) + 0.5) / H2) * np.pi
lon = ((np.arange(W2) + 0.5) / W2 - 0.5) * 2 * np.pi
LON, LAT = np.meshgrid(lon, lat)
# body frame: y north, lon 0 at +z, east (+90) at +x
P = np.stack([np.cos(LAT) * np.sin(LON), np.sin(LAT), np.cos(LAT) * np.cos(LON)], -1)
E = np.stack([np.cos(LON), np.zeros_like(LON), -np.sin(LON)], -1)
N = np.cross(P, E)
d = 2 * np.pi / W2            # angular baseline (1 px at the equator, ~5.3 km)
def h_at(Q):
    Q = Q / np.linalg.norm(Q, axis=-1, keepdims=True)
    la = np.arcsin(np.clip(Q[..., 1], -1, 1)); lo = np.arctan2(Q[..., 0], Q[..., 2])
    return sample(la, lo)
gx = (h_at(P + d * E) - h_at(P - d * E)) / (2 * d * R)
gy = (h_at(P + d * N) - h_at(P - d * N)) / (2 * d * R)
gx *= EXAG; gy *= EXAG
n = np.stack([-gx, -gy, np.ones_like(gx)], axis=-1)
n /= np.linalg.norm(n, axis=-1, keepdims=True)
n = n.reshape(512, 2, 1024, 2, 3).mean(axis=(1, 3))
n /= np.linalg.norm(n, axis=-1, keepdims=True)
print('nx p1,p50,p99', np.percentile(n[..., 0], [1, 50, 99]), 'nz min', n[..., 2].min())
rgb = np.clip(np.round((n * 0.5 + 0.5) * 255), 0, 255).astype(np.uint8)
img = Image.fromarray(rgb, 'RGB')
img.save(out_prefix + '_master.png')
img.save(out_prefix + '_q90.jpg', quality=90, subsampling=0, optimize=True)
img.save(out_prefix + '_q86.jpg', quality=86, subsampling=0, optimize=True)
img.save(out_prefix + '.webp', quality=92, method=6)
Lv = np.array([-0.7, 0.3, 0.65]); Lv /= np.linalg.norm(Lv)
sh = np.clip((n @ Lv), 0, 1)
Image.fromarray((sh * 255).astype(np.uint8)).save(out_prefix + '_shade.png')
Image.fromarray((sh * 255).astype(np.uint8)).crop((0, 400, 1024, 512)).save(out_prefix + '_shade_south.png')
# polar view of the south cap (orthographic from below) for eyeballing
G = 400; u = np.linspace(-1, 1, G); X, Y = np.meshgrid(u, -u)
rr = np.sqrt(X**2 + Y**2); m = rr < 1
cap = 0.35   # radians of colatitude shown
colat = rr * cap; la = -np.pi / 2 + colat; lo = np.arctan2(X, Y)
px = ((lo / (2 * np.pi) + 0.5) * 1024).astype(int) % 1024
py = np.clip(((0.5 - la / np.pi) * 512).astype(int), 0, 511)
polar = np.where(m, sh[py, px], 0)
Image.fromarray((polar * 255).astype(np.uint8)).save(out_prefix + '_polar.png')
