"""Blend out the bright processing artefact at the exact pole of the colour mosaic."""
import sys, numpy as np
from PIL import Image, ImageFilter
src, dst = sys.argv[1], sys.argv[2]
im = Image.open(src).convert('RGB')
soft = np.asarray(im.filter(ImageFilter.GaussianBlur(1.2)), dtype=np.float64)
G = soft.shape[0]; S = np.sin(np.radians(15.0))
u = (np.arange(G) + 0.5) / G * 2 - 1
X, Z = np.meshgrid(u * S, -u * S)
colat = np.degrees(np.arcsin(np.clip(np.sqrt(X**2 + Z**2), 0, 1)))
ring = (colat > 8) & (colat < 11)
mean = soft[ring].mean(axis=0)
# keep low-frequency variation from a heavy blur, flatten the burst
heavy = np.asarray(im.filter(ImageFilter.GaussianBlur(28)), dtype=np.float64)
heavy_ring = heavy[ring].mean(axis=0)
base = mean + (heavy - heavy_ring) * 0.0
t = np.clip((colat - 4.5) / (9.0 - 4.5), 0, 1); w = (t * t * (3 - 2 * t))[..., None]
out = soft * w + base * (1 - w)
# faint large-scale mottling inside so it is not perfectly flat
rng = np.random.default_rng(7)
noise = Image.fromarray((rng.random((32, 32)) * 255).astype(np.uint8)).resize((G, G), Image.BICUBIC)
nz = (np.asarray(noise, dtype=np.float64) / 255 - 0.5)[..., None] * 14
out = out + nz * (1 - w)
Image.fromarray(np.clip(np.round(out), 0, 255).astype(np.uint8), 'RGB').save(dst)
print('ring mean', mean)
