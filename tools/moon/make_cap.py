"""South-polar cap textures (orthographic projection onto the body XZ plane, 15 deg colatitude).
uv = (x, z) / sin(15deg) * 0.5 + 0.5, row 0 = +z (three.js flipY convention).
Colour: bilinear from the 4k LROC equirect. Normal: object-space, R = x, G = z, B = -y (up at the pole)."""
import sys, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
color_src, dem_src, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
EXAG = 3.0
CAP = np.radians(15.0); S = np.sin(CAP); G = 512
R = 1737400.0

col = np.asarray(Image.open(color_src).convert('RGB'), dtype=np.float64)
dem = np.asarray(Image.open(dem_src), dtype=np.float64) * 0.5 + 1727400.0 - R

def bilinear(A, lat, lon):
    H, W = A.shape[:2]
    x = (lon / (2 * np.pi) + 0.5) * W - 0.5
    y = (0.5 - lat / np.pi) * H - 0.5
    x0 = np.floor(x); y0 = np.floor(y); fx = x - x0; fy = y - y0
    x0 = x0.astype(np.int64); y0 = y0.astype(np.int64)
    x1 = (x0 + 1) % W; x0 = x0 % W
    y1 = np.clip(y0 + 1, 0, H - 1); y0 = np.clip(y0, 0, H - 1)
    if A.ndim == 3: fx = fx[..., None]; fy = fy[..., None]
    a = A[y0, x0] * (1 - fx) + A[y0, x1] * fx
    b = A[y1, x0] * (1 - fx) + A[y1, x1] * fx
    return a * (1 - fy) + b * fy

u = (np.arange(G) + 0.5) / G * 2 - 1
X, Z = np.meshgrid(u * S, -u * S)          # row 0 -> +z
Y = -np.sqrt(np.clip(1 - X**2 - Z**2, 0, 1))
P = np.stack([X, Y, Z], -1)
def latlon(Q):
    Q = Q / np.linalg.norm(Q, axis=-1, keepdims=True)
    return np.arcsin(np.clip(Q[..., 1], -1, 1)), np.arctan2(Q[..., 0], Q[..., 2])
la, lo = latlon(P)
c = bilinear(col, la, lo)
Image.fromarray(np.clip(np.round(c), 0, 255).astype(np.uint8), 'RGB').save(out_dir + '/cap_color.png')

# fixed tangent frame from body axes (no singularity): t1 ~ +x, t2 ~ +z projected on the tangent plane
up = P.copy()
ex = np.array([1.0, 0, 0]); ez = np.array([0, 0, 1.0])
t1 = ex - up * (up @ ex)[..., None]; t1 /= np.linalg.norm(t1, axis=-1, keepdims=True)
t2 = np.cross(t1, up)               # completes a right-handed frame; direction checked below
d = 0.0015
def h_at(Q):
    a, b = latlon(Q); return bilinear(dem, a, b)
g1 = (h_at(P + d * t1) - h_at(P - d * t1)) / (2 * d * R) * EXAG
g2 = (h_at(P + d * t2) - h_at(P - d * t2)) / (2 * d * R) * EXAG
n = up - g1[..., None] * t1 - g2[..., None] * t2
n /= np.linalg.norm(n, axis=-1, keepdims=True)
enc = np.stack([n[..., 0], n[..., 2], -n[..., 1]], -1)
rgb = np.clip(np.round((enc * 0.5 + 0.5) * 255), 0, 255).astype(np.uint8)
Image.fromarray(rgb, 'RGB').save(out_dir + '/cap_normal.png')
Lv = np.array([-0.6, -0.5, 0.6]); Lv /= np.linalg.norm(Lv)
sh = np.clip(n @ Lv, 0, 1)
Image.fromarray((sh / sh.max() * 255).astype(np.uint8)).save(out_dir + '/cap_shade.png')
print('done', rgb.shape)
