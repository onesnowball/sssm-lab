/* AI for seismic performance, PHOTOREAL prototype (three.js), for the SSSM Lab site.
   Same model as assets/fx/fragility3d.js: a block of generic buildings shares one set of lognormal
   fragility curves, P(DS >= ds | PGA). Each building carries a fixed rank in (0, 1) and is drawn in
   damage state ds when P(DS >= ds) at the current intensity exceeds that rank, so the share of
   buildings in each colour is exactly what the curves read at the marker. The slider re-colours the
   block; "Run earthquake" plays a synthetic ground motion whose running peak drives the same model.
   Buildings sway as damped single-degree-of-freedom oscillators (drift exaggerated for display).

   Look: a tilt-shift photo of an architectural model. Undamaged buildings keep natural, pale
   materials; damage paints the walls, tints the glass and colours the roofs.
   Rendering: CC0 daylight HDRI (Poly Haven, docklands_02) for image-based light and reflections,
   a soft-shadowed sun, instanced facades with procedural curtain-wall / punched / ribbon windows,
   parapets and rooftop plant; ambientCG asphalt, grass and concrete on a painted street plan with
   trees and parked cars. The frame is rendered into a multisampled half-float buffer, then:
   GTAO (half resolution, depth-aware blur and upsample) -> tilt-shift depth of field (separable,
   CoC-weighted gather) -> soft bloom (quarter-res gaussian) -> ACES filmic tone mapping, grade, lens fringing,
   vignette and grain. Geometry edges use 4x MSAA in the HDR buffer (cheaper and sharper than SMAA on tile GPUs).
   Pre-rendered video (assets/fx/fx-video.js, tools/capture/): the card opens on a video of this very
   scene playing an attract loop (DEMO below: the selected intensity slides back to calm, then a
   synthetic earthquake builds the damage up again). The video holds only the 3D render; the curve
   strip, the building tag, the slider and its readout stay live HTML over it, driven frame by frame
   from the same deterministic loop, so they read exactly what the video shows. The WebGL scene is
   built only when the visitor touches the card, replays the loop to the video's frame and fades in
   over it; it plays on in step until the visitor takes a control. Without a video (or FXVideo) the
   renderer exists only while the card is within about one viewport of the screen; beyond about two
   it is disposed, its context released and a still stands in. When three.js or WebGL is unavailable
   the video stays and the controls go; without float targets the scene renders without post.
   Setup never blocks the main thread for long: it waits its turn in the shared scheduler (fx-sched.js),
   decodes images off-thread, paints the street plan in a worker, and splits renderer creation, HDR
   parse, PMREM, texture uploads, async shader compiles and the first frame into separate chunks. */

import { slot, yieldToMain } from './fx-sched.js';

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="fragility"]'));
const LOG = '[fragility3d-pr]';

const TAU = Math.PI * 2;
const G = 9.81;
const STATES = ['None', 'Slight', 'Moderate', 'Extensive', 'Complete'];
const TAG_TEXT = ['No damage', 'Slight', 'Moderate', 'Extensive', 'Complete'];
const SPOKEN = ['no damage', 'slight', 'moderate', 'extensive', 'complete'];
const MEDIAN = [0.2, 0.42, 0.78, 1.2];     // g, illustrative
const BETA = 0.5;
const I_MAX = 1.6, I_START = 0.5;          // g, peak ground acceleration
const STOREY = 0.085;                      // drawn storey height, scene units
const H_REAL = 3.2;                        // m per storey, for the drift ratio
const EXAG = 12, SAT = 0.13;               // drawn drift / computed drift; soft cap on drawn drift
const ZETA = 0.05, H_SUB = 1 / 240;        // oscillator damping; physics substep, s
const AMB = 0.3;                           // idle sway: fraction of the selected intensity
const EV_RATE = 120, EV_DUR = 5.6;         // synthetic record
const LEAN = [0, 0, 0, 0.014, 0.045];      // drawn residual lean per damage state (height fraction)
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
const FONT_S = '600 10.5px Archivo, "Helvetica Neue", Arial, sans-serif';
const FONT_CAP = '500 11px Archivo, "Helvetica Neue", Arial, sans-serif';
const FONT_CAP_S = '500 10px Archivo, "Helvetica Neue", Arial, sans-serif';
const NSAMP = 96;
const ACCENT = '#4da3ff';                  // this figure's accent (slight damage)

// Quality tiers. "high": desktop-size cards; "low": phones and small cards.
const TIERS = {
  high: { dpr: 1.5, msaa: 4, ao: true, aoSteps: 6, dofTaps: 6, bloom: true, shadow: 2048, ground: 2048 },
  low: { dpr: 1.5, msaa: 4, ao: true, aoSteps: 4, dofTaps: 4, bloom: true, shadow: 1024, ground: 1024 },
};

const ASSET_DIR = new URL('../', import.meta.url);
const URLS = {
  hdr: new URL('pr/docklands_02_512.hdr', ASSET_DIR).href,        // Poly Haven, CC0
  asphalt: new URL('pr/asphalt025c_512.webp', ASSET_DIR).href,    // ambientCG Asphalt025C, CC0
  grass: new URL('pr/grass004_512.webp', ASSET_DIR).href,         // ambientCG Grass004, CC0
  concrete: new URL('pr/concrete034_512.webp', ASSET_DIR).href,   // ambientCG Concrete034, CC0
};
// HDRI sun (measured from the file): u = 0.600 (atan2(z, x) = 36 deg), 34.6 deg up, irradiance 9.0
const HDR_SUN_AZ = 0.2 * Math.PI, HDR_SUN_E = 9.0;

const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const coarseMQ = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
// Offline render for the pre-rendered video (tools/capture/): top quality at the capture's pixel ratio,
// no film grain (it would only cost bitrate), no HUD (it stays live HTML over the video on the site).
const CAP = window.__FX_CAPTURE || null;
// Attract loop, cycle time in s: calm until `quake`, a synthetic record (seed 3, the live intro's) at
// DEMO.I runs EV_DUR, the block holds its damage until `rampAt`, then the intensity slides back to 0
// over `ramp` s. The video is one period starting at `start` (the poster: damage settled).
const DEMO = { I: 0.6, quake: 0.7, rampAt: 10.3, ramp: 1.8, period: 12.5, start: 8.3 };
const FPS = 60, DEMO_F = Math.round(DEMO.period * FPS);
// The video is rendered at 640 x 400 (16:10 card) or 640 x 480 (4:3) CSS px; with a video the live
// camera keeps that framing at every card size, so the live scene fades in exactly over the video.
const VREF_W = 640;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) boot();
else NODES.forEach(fallback);

async function boot() {
  NODES.forEach((el) => {
    if (el.dataset.fx !== 'fragility') el.style.setProperty('--fx-accent', ACCENT);
    if (!el.dataset.fxMounted && !el.__fxFragility) el.dataset.fx3d = 'loading';
  });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn(LOG, 'three.js did not load; no live figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let HDRLoader = null;
  try { ({ HDRLoader } = await import('three/addons/loaders/HDRLoader.js')); } catch (err) { /* optional: no HDRI */ }
  for (const el of NODES) {
    if (el.dataset.fxMounted || el.__fxFragility) continue;
    try { mount(el, THREE, HDRLoader); }
    catch (err) { console.warn(LOG, 'WebGL figure failed; no live figure.', err); fallback(el); }
  }
}

function fallback(el) {
  // with a pre-rendered video the video stays (no 2D stand-in); only the live controls go
  if (el._fxVideoOnly) { try { el._fxVideoOnly(); } catch (e) { /* ignore */ } return; }
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  if (el.dataset.fx !== 'fragility') el.style.setProperty('--fx-accent', ACCENT);
  el.dataset.fx3d = 'fallback';
  if (el.dataset.fxMounted || el.__fxFragility) return;
  if (window.FX2D && typeof window.FX2D.fragility === 'function') window.FX2D.fragility(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const css = (c, al) => 'rgba(' + clamp(Math.round(c[0]), 0, 255) + ',' + clamp(Math.round(c[1]), 0, 255) + ',' +
  clamp(Math.round(c[2]), 0, 255) + ',' + (al == null ? 1 : +al.toFixed(3)) + ')';
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

function parseColor(str, fb) {
  str = (str || '').trim();
  if (str[0] === '#') {
    let hx = str.slice(1);
    if (hx.length === 3 || hx.length === 4) hx = hx.split('').map((ch) => ch + ch).join('');
    const n = parseInt(hx.slice(0, 6), 16);
    if ((hx.length === 6 || hx.length === 8) && !isNaN(n)) return [n >> 16 & 255, n >> 8 & 255, n & 255];
  } else {
    const m = str.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && !p.slice(0, 3).some(isNaN)) return [p[0], p[1], p[2]];
    }
  }
  return fb.slice();
}
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function rrect(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.arcTo(x + w, y, x + w, y + r, r);
  c.lineTo(x + w, y + h - r); c.arcTo(x + w, y + h, x + w - r, y + h, r);
  c.lineTo(x + r, y + h); c.arcTo(x, y + h, x, y + h - r, r);
  c.lineTo(x, y + r); c.arcTo(x, y, x + r, y, r); c.closePath();
}
const erf = (x) => { // Abramowitz & Stegun 7.1.26
  const sg = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  return sg * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
};
const frag = (im, m) => (im <= 1e-6 ? 0 : 0.5 * (1 + erf(Math.log(im / m) / BETA / Math.SQRT2)));

/* ── the block (seeded, identical on every visit; same as the live figure) ── */
const CITY = (() => {
  const r = mulberry32(5150);
  const NX = 9, NZ = 5, LOT = 0.44, MAIN = 0.3, ALLEY = 0.09;
  const line = (n) => {
    const c = []; let p = 0;
    for (let i = 0; i < n; i++) { c.push(p + LOT / 2); p += LOT + (i === Math.floor(n / 2) - 1 ? MAIN : ALLEY); }
    const span = p - ALLEY;
    return { c: c.map((v) => v - span / 2), span };
  };
  const X = line(NX), Z = line(NZ);
  const empty = new Set(['1,3', '6,1', '7,4']);
  const B = [];
  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      if (empty.has(ix + ',' + iz)) continue;
      const cx = (ix - (NX - 1) / 2) / (NX / 2), cz = (iz - (NZ - 1) / 2) / (NZ / 2);
      const core = 1 - Math.min(1, Math.hypot(cx * 0.9, cz) / 1.25);
      let st = 1.6 + 3 * r() + 9 * core * r() + (r() < 0.12 ? 4 : 0);
      st = clamp(Math.round(st), 1, 15);
      const w = LOT * (0.52 + 0.3 * r()), d = LOT * (0.52 + 0.3 * r());
      B.push({
        x: X.c[ix] + (LOT - w) * (r() - 0.5) * 0.8, z: Z.c[iz] + (LOT - d) * (r() - 0.5) * 0.8,
        w, d, st, h: st * STOREY + 0.022, seed: r(),
      });
    }
  }
  const N = B.length;
  const perm = Array.from({ length: N }, (_, i) => i);
  for (let i = N - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  let maxH = 0;
  B.forEach((b, i) => {
    b.rank = (perm[i] + 0.5) / N;                    // stratified: shares match the curves to 1/N
    b.T = 0.12 + 0.07 * b.st;                        // s, illustrative
    b.w0 = TAU / b.T;
    b.lx = (r() < 0.5 ? -1 : 1) * (0.75 + 0.25 * r());
    b.lz = (r() - 0.5) * 0.7;
    b.delay = 0.42 * Math.min(1, Math.hypot(b.x / X.span, b.z / Z.span) * 1.6);
    maxH = Math.max(maxH, b.h);
  });
  const quads = [];
  const mx = X.c[Math.floor(NX / 2) - 1] + LOT / 2 + MAIN / 2, mz = Z.c[Math.floor(NZ / 2) - 1] + LOT / 2 + MAIN / 2;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const xa = sx < 0 ? -X.span / 2 : mx + MAIN / 2, xb = sx < 0 ? mx - MAIN / 2 : X.span / 2;
    const za = sz < 0 ? -Z.span / 2 : mz + MAIN / 2, zb = sz < 0 ? mz - MAIN / 2 : Z.span / 2;
    quads.push([xa, za, xb, zb]);
  }
  const trees = [], lots = [];
  for (const k of empty) {
    const [ix, iz] = k.split(',').map(Number);
    lots.push([X.c[ix], Z.c[iz]]);
    for (let n = 0; n < 5; n++) trees.push([X.c[ix] + (r() - 0.5) * LOT * 0.7, Z.c[iz] + (r() - 0.5) * LOT * 0.7, 0.03 + 0.02 * r()]);
  }
  let sel = 0, best = -Infinity;
  B.forEach((b, i) => { const s = b.h - 0.25 * Math.hypot(b.x, b.z * 1.3); if (s > best) { best = s; sel = i; } });
  return { B, N, spanX: X.span, spanZ: Z.span, maxH, quads, trees, lots, sel, MAIN, LOT, mx, mz };
})();

/* ── street plan around the block, trees and parked cars (seeded) ── */
const GR = { x0: -8, x1: 8, z0: -7.5, z1: 6.5 };          // painted ground area
const PLAN = (() => {
  const SW = 0.06, RW = 0.26, SWO = 0.08, MR = CITY.MAIN - 2 * SW;
  const bx = CITY.spanX / 2, bz = CITY.spanZ / 2;
  const ix = bx + SW, iz = bz + SW;          // block edge (curb) = inner edge of the ring road
  const ox = ix + RW, oz = iz + RW;          // outer edge of the ring road
  const px = ox + SWO, pz = oz + SWO;        // outer sidewalk edge, park beyond
  const qx = px + 0.55, qz = pz + 0.55;      // park promenade
  const mx = CITY.mx, mz = CITY.mz;
  const r = mulberry32(9013);
  const trees = [];                          // [x, z, crown radius, trunk height]
  for (const [x, z, rr] of CITY.trees) trees.push([x, z, rr, rr * 1.1]);
  // street trees along the outer sidewalk of the ring
  const nearRoad = (x, z, m) => (Math.abs(x - mx) < MR / 2 + SW + m && Math.abs(z) > iz - 0.05) ||
    (Math.abs(z - mz) < MR / 2 + SW + m && Math.abs(x) > ix - 0.05);
  const sx = ox + SWO * 0.5, sz = oz + SWO * 0.5;
  for (let x = -sx + 0.12; x <= sx - 0.12; x += 0.21) for (const z of [-sz, sz]) if (!nearRoad(x, z, 0.12)) trees.push([x, z, 0.03 + 0.008 * r(), 0.035]);
  for (let z = -sz + 0.12; z <= sz - 0.12; z += 0.21) for (const x of [-sx, sx]) if (!nearRoad(x, z, 0.12)) trees.push([x, z, 0.03 + 0.008 * r(), 0.035]);
  // park: clumped scatter, off the roads and the promenade
  const clump = (x, z) => 0.5 + 0.5 * Math.sin(x * 1.7 + 1.3) * Math.sin(z * 2.1 + 0.4) + 0.25 * Math.sin(x * 4.1 - z * 3.3);
  const onPath = (x, z) => {
    const dx = Math.abs(x), dz = Math.abs(z);
    const ring = (dx <= qx + 0.04 && dz <= qz + 0.04) && (Math.abs(dx - qx) < 0.07 || Math.abs(dz - qz) < 0.07);
    const diag = Math.abs(dx - qx - (dz - qz)) < 0.08 && dx > qx && dz > qz;
    return ring || diag;
  };
  const park = [];
  for (let n = 0; n < 9000 && park.length < 300; n++) {
    const x = GR.x0 + 0.4 + (GR.x1 - GR.x0 - 0.8) * r(), z = GR.z0 + 0.4 + (GR.z1 - GR.z0 - 0.8) * r();
    if (Math.abs(x) < px + 0.1 && Math.abs(z) < pz + 0.1) continue;
    if (Math.abs(x - mx) < MR / 2 + SW + 0.08 || Math.abs(z - mz) < MR / 2 + SW + 0.08) continue;
    if (onPath(x, z)) continue;
    if (r() > clump(x, z) * 0.9) continue;
    const rr = 0.032 + 0.03 * r();
    let ok = true;
    for (const t of park) { if (Math.hypot(t[0] - x, t[1] - z) < (t[2] + rr) * 0.95) { ok = false; break; } }
    if (!ok) continue;
    park.push([x, z, rr, rr * (0.9 + 0.5 * r())]);
  }
  trees.push(...park);
  // parked / waiting cars: right-hand traffic, lanes at a quarter of the road width
  const cars = [];                            // [x, z, heading, colour index, length scale]
  const lane = (x0, z0, x1, z1, half, avoid) => {
    const L = Math.hypot(x1 - x0, z1 - z0), dx = (x1 - x0) / L, dz = (z1 - z0) / L;
    for (const side of [1, -1]) {
      const nx = -dz * side, nz = dx * side;          // offset to the right of travel direction (dx, dz) * side
      let s = 0.08 + 0.3 * r();
      while (s < L - 0.08) {
        const cx = x0 + dx * s + nx * half * 0.5, cz = z0 + dz * s + nz * half * 0.5;
        if (!avoid(cx, cz)) cars.push([cx, cz, Math.atan2(-dz * side, dx * side), Math.floor(r() * 7), 0.9 + 0.2 * r()]);
        s += 0.15 + 0.5 * r() * r() + (r() < 0.25 ? 0.6 : 0);
      }
    }
  };
  const nearX = (x, z) => Math.abs(z - mz) < CITY.MAIN / 2 + 0.06 || Math.abs(x - mx) < CITY.MAIN / 2 + 0.06;
  const rc = (ix + ox) / 2, rcz = (iz + oz) / 2;
  lane(-rc, -rcz, rc, -rcz, RW / 2, (x, z) => Math.abs(x - mx) < MR / 2 + 0.12 || Math.abs(x) > rc - 0.15);
  lane(rc, rcz, -rc, rcz, RW / 2, (x, z) => Math.abs(x - mx) < MR / 2 + 0.12 || Math.abs(x) > rc - 0.15);
  lane(rc, -rcz, rc, rcz, RW / 2, (x, z) => Math.abs(z - mz) < MR / 2 + 0.12 || Math.abs(z) > rcz - 0.15);
  lane(-rc, rcz, -rc, -rcz, RW / 2, (x, z) => Math.abs(z - mz) < MR / 2 + 0.12 || Math.abs(z) > rcz - 0.15);
  lane(mx, -bz, mx, bz, MR / 2, (x, z) => nearX(x + 9, z) || Math.abs(z) > bz - 0.1);
  lane(-bx, mz, bx, mz, MR / 2, (x, z) => nearX(x, z + 9) || Math.abs(x) > bx - 0.1);
  lane(mx, oz + 0.12, mx, 5.5, MR / 2, () => false);
  lane(mx, -5.8, mx, -oz - 0.12, MR / 2, () => false);
  lane(ox + 0.12, mz, 6.8, mz, MR / 2, () => false);
  lane(-6.8, mz, -ox - 0.12, mz, MR / 2, () => false);
  return { SW, RW, SWO, MR, bx, bz, ix, iz, ox, oz, px, pz, qx, qz, mx, mz, trees, cars };
})();
const CAR_RGB = [[236, 236, 232], [172, 174, 178], [24, 25, 28], [68, 70, 74], [32, 46, 78], [38, 62, 48], [205, 205, 200]];

/* ── synthetic ground motion (normalised to a peak of 1) ── */
function makeRecord(seed) {
  const r = mulberry32((Math.imul(seed, 2654435761) >>> 0) || 1);
  const n = 22, N = Math.ceil(EV_DUR * EV_RATE) + 2;
  const comps = [];
  for (let i = 0; i < n; i++) {
    const f = 0.7 * Math.pow(9 / 0.7, (i + r()) / n);
    comps.push({ w: TAU * f, a: (0.6 + 0.8 * r()) / Math.sqrt(1 + Math.pow(f / 3.2, 2)), p: TAU * r(), q: TAU * r() });
  }
  const tp = 2.3 + 0.3 * r();
  const ax = new Float32Array(N), az = new Float32Array(N), pk = new Float32Array(N);
  for (let s = 0; s < N; s++) {
    const t = s / EV_RATE;
    let env = t < tp ? Math.pow(t / tp, 1.7) : Math.exp(-Math.pow((t - tp) / 1.5, 2));
    env *= smooth(EV_DUR, EV_DUR - 0.5, t);
    let sx = 0, sz = 0;
    for (const c of comps) { sx += c.a * Math.sin(c.w * t + c.p); sz += c.a * Math.sin(c.w * 1.07 * t + c.q); }
    ax[s] = sx * env; az[s] = sz * env;
  }
  let m = 0;
  for (let s = 0; s < N; s++) m = Math.max(m, Math.abs(ax[s]));
  let p = 0;
  for (let s = 0; s < N; s++) { ax[s] /= m; az[s] *= 0.45 / m; p = Math.max(p, Math.abs(ax[s])); pk[s] = p; }
  return { ax, az, pk, N };
}
const DEMO_REC = makeRecord(3);
// The attract loop's intensity (the curve marker) at cycle time c; the quake's running peak, as live.
function demoLevel(c) {
  const q = c - DEMO.quake;
  if (q < 0) return 0;
  if (q < EV_DUR) return DEMO.I * DEMO_REC.pk[Math.min(DEMO_REC.N - 1, Math.floor(q * EV_RATE))];
  return DEMO.I * (1 - smooth(DEMO.rampAt, DEMO.rampAt + DEMO.ramp, c));
}
const AMB_C = (() => {
  const r = mulberry32(77), n = 10, out = [];
  for (let i = 0; i < n; i++) {
    const f = 0.9 * Math.pow(7 / 0.9, (i + r()) / n);
    out.push({ w: TAU * f, a: (0.6 + 0.8 * r()) / Math.sqrt(n), p: TAU * r(), q: TAU * r() });
  }
  return out;
})();

/* ── shared assets (fetched and decoded once per page, off the main thread) ── */
const BMP_OPT = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
let assetsP = null;
function loadAssets() {
  if (assetsP) return assetsP;
  const canBitmap = typeof createImageBitmap === 'function';
  // Images decode in the browser's image decoder (createImageBitmap); an <img> + decode() is the fallback.
  const image = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(u + ' ' + r.status); return r.blob(); })
    .then((b) => (canBitmap ? createImageBitmap(b, BMP_OPT) : new Promise((res, rej) => {
      const i = new Image(); i.onload = () => (i.decode ? i.decode().then(() => res(i), () => res(i)) : res(i)); i.onerror = rej; i.src = URL.createObjectURL(b);
    })))
    .catch((e) => { console.warn(LOG, 'texture failed to load', u, e); return null; });
  // a pre-flipped copy for WebGL (ImageBitmaps ignore UNPACK_FLIP_Y), so textures match the old <img> upload
  const forGL = (src) => (src && canBitmap && src instanceof ImageBitmap
    ? createImageBitmap(src, Object.assign({ imageOrientation: 'flipY' }, BMP_OPT)).then((b) => ({ image: b, flipY: false }), () => ({ image: src, flipY: true }))
    : Promise.resolve(src ? { image: src, flipY: true } : null));
  const hdr = fetch(URLS.hdr).then((r) => (r.ok ? r.arrayBuffer() : null)).catch((e) => { console.warn(LOG, 'HDRI failed to load', e); return null; });
  assetsP = Promise.all([hdr, image(URLS.asphalt), image(URLS.grass), image(URLS.concrete)])
    .then(async ([hdrBuf, asphalt, grass, concrete]) => ({
      hdrBuf, asphalt, grass, concrete, grassGL: await forGL(grass), concreteGL: await forGL(concrete),
    }));
  return assetsP;
}
// HDR parse result, kept for re-creation after a GPU release (parsed in its own setup chunk)
let hdrData = null;
function parseHDR(THREE, HDRLoader, buf) {
  if (hdrData || !buf || !HDRLoader) return hdrData;
  try {
    const d = new HDRLoader().setDataType(THREE.HalfFloatType).parse(buf);
    hdrData = { data: d.data, width: d.width, height: d.height, type: d.type || THREE.HalfFloatType };
  } catch (e) { console.warn(LOG, 'HDRI failed to parse', e); }
  return hdrData;
}

/* Street plan painter. Pure: everything it needs comes in D, so the same source runs in a worker
   (OffscreenCanvas) or, as a fallback, on the main thread. `mk(s)` makes an s x s scratch canvas. */
function paintPlan(cv, w, imgs, D, mk) {
  const GR = D.GR, L = D.L, B = D.foot;
  const h = Math.round(w * (GR.z1 - GR.z0) / (GR.x1 - GR.x0));
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d');
  const ppu = w / (GR.x1 - GR.x0);
  const X = (x) => (x - GR.x0) * ppu, Z = (z) => (z - GR.z0) * ppu;
  const rnd = mulberry32(4242);
  // texture swatches remapped to a target colour, sized to a world period
  const swatch = (img, period, rgb, contrast) => {
    const s = Math.max(8, Math.round(period * ppu));
    const c = mk(s);
    const x = c.getContext('2d');
    if (img) {
      x.drawImage(img, 0, 0, s, s);
      const d = x.getImageData(0, 0, s, s), a = d.data, n = s * s;
      const m = [0, 0, 0];
      for (let i = 0; i < n; i++) { m[0] += a[i * 4]; m[1] += a[i * 4 + 1]; m[2] += a[i * 4 + 2]; }
      m[0] /= n; m[1] /= n; m[2] /= n;
      for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) a[i * 4 + k] = clamp(rgb[k] + (a[i * 4 + k] - m[k]) * contrast, 0, 255);
      x.putImageData(d, 0, 0);
    } else { x.fillStyle = css(rgb); x.fillRect(0, 0, s, s); }
    return g.createPattern(c, 'repeat');
  };
  const grassP = swatch(imgs && imgs.grass, 1.1, [92, 112, 62], 1.0);
  const asphP = swatch(imgs && imgs.asphalt, 0.8, [84, 86, 90], 3.2);
  const pave = (() => {
    // sidewalk: concrete swatch with a fine grid of paver joints
    const s = Math.max(8, Math.round(0.5 * ppu));
    const c = mk(s);
    const x = c.getContext('2d');
    x.fillStyle = swatch(imgs && imgs.concrete, 0.5, [176, 172, 164], 6); x.fillRect(0, 0, s, s);
    const step = s / 10;
    x.strokeStyle = 'rgba(70,66,60,0.22)'; x.lineWidth = Math.max(0.6, ppu / 160);
    x.beginPath();
    for (let i = 0; i <= 10; i++) { const v = Math.round(i * step) + 0.5; x.moveTo(v, 0); x.lineTo(v, s); x.moveTo(0, v); x.lineTo(s, v); }
    x.stroke();
    return g.createPattern(c, 'repeat');
  })();
  // lawn
  g.fillStyle = grassP; g.fillRect(0, 0, w, h);
  const lawnTones = [[52, 74, 36], [128, 136, 76], [104, 98, 70], [70, 96, 46]];
  for (let i = 0; i < 90; i++) {
    const x = GR.x0 + rnd() * (GR.x1 - GR.x0), z = GR.z0 + rnd() * (GR.z1 - GR.z0), R = (0.3 + 1.3 * rnd()) * ppu;
    const gr = g.createRadialGradient(X(x), Z(z), 0, X(x), Z(z), R);
    const tcol = lawnTones[Math.floor(rnd() * lawnTones.length)];
    gr.addColorStop(0, css(tcol, 0.1 + 0.12 * rnd())); gr.addColorStop(1, css(tcol, 0));
    g.fillStyle = gr; g.fillRect(X(x) - R, Z(z) - R, 2 * R, 2 * R);
  }
  // park promenade and diagonal paths (gravel)
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.strokeStyle = 'rgba(196,184,160,0.9)'; g.lineWidth = 0.05 * ppu;
  rrect(g, X(-L.qx), Z(-L.qz), 2 * L.qx * ppu, 2 * L.qz * ppu, 0.4 * ppu); g.stroke();
  g.beginPath();
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) { g.moveTo(X(sx * (L.qx - 0.1)), Z(sz * (L.qz - 0.1))); g.lineTo(X(sx * (L.qx + 4)), Z(sz * (L.qz + 4))); }
  g.stroke();
  // outer sidewalks: around the ring and along the two through-roads
  g.fillStyle = pave;
  rrect(g, X(-L.px), Z(-L.pz), 2 * L.px * ppu, 2 * L.pz * ppu, 0.3 * ppu); g.fill();
  const swR = L.MR / 2 + L.SW;
  g.fillRect(X(L.mx - swR), 0, 2 * swR * ppu, h);
  g.fillRect(0, Z(L.mz - swR), w, 2 * swR * ppu);
  // asphalt: ring road (its interior is then covered by the blocks) and the through-roads
  g.fillStyle = asphP;
  rrect(g, X(-L.ox), Z(-L.oz), 2 * L.ox * ppu, 2 * L.oz * ppu, 0.22 * ppu); g.fill();
  g.fillRect(X(L.mx - L.MR / 2), 0, L.MR * ppu, h);
  g.fillRect(0, Z(L.mz - L.MR / 2), w, L.MR * ppu);
  // lane-centre wear on the asphalt
  g.strokeStyle = 'rgba(30,30,32,0.16)'; g.lineWidth = 0.02 * ppu; g.setLineDash([]);
  const rc = (L.ix + L.ox) / 2, rcz = (L.iz + L.oz) / 2;
  for (const d of [-L.RW / 4, L.RW / 4]) { rrect(g, X(-rc - d), Z(-rcz - d), 2 * (rc + d) * ppu, 2 * (rcz + d) * ppu, 0.15 * ppu); g.stroke(); }
  g.beginPath();
  for (const d of [-L.MR / 4, L.MR / 4]) { g.moveTo(X(L.mx + d), 0); g.lineTo(X(L.mx + d), h); g.moveTo(0, Z(L.mz + d)); g.lineTo(w, Z(L.mz + d)); }
  g.stroke();
  // the four city blocks: paved, with grass courtyards in the empty lots
  const blocks = D.quads.map(([xa, za, xb2, zb]) => [xa - L.SW, za - L.SW, xb2 + L.SW, zb + L.SW]);
  for (const [xa, za, xb2, zb] of blocks) {
    rrect(g, X(xa), Z(za), (xb2 - xa) * ppu, (zb - za) * ppu, 0.05 * ppu);
    g.fillStyle = pave; g.fill();
  }
  g.fillStyle = 'rgba(70,66,60,0.08)';                // courtyards a touch darker than the sidewalks
  for (const [xa, za, xb2, zb] of D.quads) g.fillRect(X(xa + 0.01), Z(za + 0.01), (xb2 - xa - 0.02) * ppu, (zb - za - 0.02) * ppu);
  for (const [cx, cz] of D.lots) {
    const s = D.LOT * 0.86;
    rrect(g, X(cx - s / 2), Z(cz - s / 2), s * ppu, s * ppu, 0.04 * ppu);
    g.fillStyle = grassP; g.fill();
  }
  // curbs: a light edge on the sidewalk and a dark gutter on the road side
  const curb = (pathFn) => {
    pathFn(); g.strokeStyle = 'rgba(40,40,42,0.55)'; g.lineWidth = Math.max(1, 0.012 * ppu); g.stroke();
    pathFn(); g.strokeStyle = 'rgba(222,218,210,0.9)'; g.lineWidth = Math.max(0.7, 0.006 * ppu); g.stroke();
  };
  for (const [xa, za, xb2, zb] of blocks) curb(() => rrect(g, X(xa), Z(za), (xb2 - xa) * ppu, (zb - za) * ppu, 0.05 * ppu));
  g.save();
  // outer curb of the ring, interrupted where the through-roads leave it
  g.beginPath(); g.rect(0, 0, w, h);
  g.rect(X(L.mx + L.MR / 2), 0, -L.MR * ppu, h); g.rect(0, Z(L.mz + L.MR / 2), w, -L.MR * ppu);
  g.clip('evenodd');
  curb(() => rrect(g, X(-L.ox), Z(-L.oz), 2 * L.ox * ppu, 2 * L.oz * ppu, 0.22 * ppu));
  g.restore();
  g.save();
  g.beginPath(); g.rect(0, 0, w, h); g.rect(X(-L.ox), Z(-L.oz), 2 * L.ox * ppu, 2 * L.oz * ppu); g.clip('evenodd');
  g.beginPath();
  for (const s of [-1, 1]) {
    g.moveTo(X(L.mx + s * L.MR / 2), 0); g.lineTo(X(L.mx + s * L.MR / 2), h);
    g.moveTo(0, Z(L.mz + s * L.MR / 2)); g.lineTo(w, Z(L.mz + s * L.MR / 2));
  }
  g.strokeStyle = 'rgba(222,218,210,0.85)'; g.lineWidth = Math.max(0.7, 0.006 * ppu); g.stroke();
  g.restore();
  // markings: yellow centre lines, zebra crossings
  const lw = Math.max(1, 0.011 * ppu);
  g.strokeStyle = 'rgba(232,186,52,0.9)'; g.lineWidth = lw;
  rrect(g, X(-rc), Z(-rcz), 2 * rc * ppu, 2 * rcz * ppu, 0.16 * ppu); g.stroke();
  g.beginPath();
  const gapC = D.MAIN / 2 + 0.05;
  g.moveTo(X(L.mx), Z(-L.bz)); g.lineTo(X(L.mx), Z(L.mz - gapC)); g.moveTo(X(L.mx), Z(L.mz + gapC)); g.lineTo(X(L.mx), Z(L.bz));
  g.moveTo(X(-L.bx), Z(L.mz)); g.lineTo(X(L.mx - gapC), Z(L.mz)); g.moveTo(X(L.mx + gapC), Z(L.mz)); g.lineTo(X(L.bx), Z(L.mz));
  g.moveTo(X(L.mx), Z(L.pz + 0.06)); g.lineTo(X(L.mx), h); g.moveTo(X(L.mx), Z(-L.pz - 0.06)); g.lineTo(X(L.mx), 0);
  g.moveTo(X(L.px + 0.06), Z(L.mz)); g.lineTo(w, Z(L.mz)); g.moveTo(X(-L.px - 0.06), Z(L.mz)); g.lineTo(0, Z(L.mz));
  g.stroke();
  g.fillStyle = 'rgba(238,238,232,0.88)';
  const zebra = (cx, cz, alongX, roadW, depth) => {
    // stripes run along the road; laid out across it
    const n = Math.floor(roadW / 0.024);
    for (let i = 0; i < n; i++) {
      const o = -roadW / 2 + (i + 0.5) * (roadW / n);
      if (alongX) g.fillRect(X(cx - depth / 2), Z(cz + o - 0.006), depth * ppu, 0.012 * ppu);
      else g.fillRect(X(cx + o - 0.006), Z(cz - depth / 2), 0.012 * ppu, depth * ppu);
    }
  };
  for (const s of [-1, 1]) {
    zebra(L.mx, s * (L.bz + L.SW / 2), false, L.MR, 0.05);
    zebra(s * (L.bx + L.SW / 2), L.mz, true, L.MR, 0.05);
    zebra(L.mx, s * (L.oz + L.SWO / 2), false, L.MR, 0.06);
    zebra(s * (L.ox + L.SWO / 2), L.mz, true, L.MR, 0.06);
    zebra(L.mx, L.mz + s * (D.MAIN / 2 - L.SW / 2), false, L.MR, 0.05);
    zebra(L.mx + s * (D.MAIN / 2 - L.SW / 2), L.mz, true, L.MR, 0.05);
  }
  // ambient occlusion baked into the ground: building footprints, tree crowns, cars
  g.save();
  g.shadowColor = 'rgba(0,0,0,0.55)'; g.shadowBlur = 0.06 * ppu; g.fillStyle = 'rgba(0,0,0,0.42)';
  for (const b of B) g.fillRect(X(b.x - b.w / 2 + 0.005), Z(b.z - b.d / 2 + 0.005), (b.w - 0.01) * ppu, (b.d - 0.01) * ppu);
  g.restore();
  for (const [x, z, rr] of L.trees) {
    const R = rr * 1.5 * ppu;
    const gr = g.createRadialGradient(X(x), Z(z), 0, X(x), Z(z), R);
    gr.addColorStop(0, 'rgba(0,0,0,0.34)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(X(x) - R, Z(z) - R, 2 * R, 2 * R);
  }
  g.save();
  g.fillStyle = 'rgba(0,0,0,0.28)'; g.shadowColor = 'rgba(0,0,0,0.4)'; g.shadowBlur = 0.012 * ppu;
  for (const [x, z, a] of L.cars) {
    g.setTransform(Math.cos(a), -Math.sin(a), Math.sin(a), Math.cos(a), X(x), Z(z));
    g.fillRect(-0.06 * ppu, -0.026 * ppu, 0.12 * ppu, 0.052 * ppu);
  }
  g.restore();
  g.setTransform(1, 0, 0, 1, 0, 0);
  // a few stains, for wear
  for (let i = 0; i < 140; i++) {
    const x = GR.x0 + rnd() * (GR.x1 - GR.x0), z = GR.z0 + rnd() * (GR.z1 - GR.z0), R = (0.03 + 0.1 * rnd()) * ppu;
    const gr = g.createRadialGradient(X(x), Z(z), 0, X(x), Z(z), R);
    gr.addColorStop(0, 'rgba(20,18,14,0.07)'); gr.addColorStop(1, 'rgba(20,18,14,0)');
    g.fillStyle = gr; g.fillRect(X(x) - R, Z(z) - R, 2 * R, 2 * R);
  }
  return !!(imgs && imgs.grass && imgs.asphalt && imgs.concrete);
}

// The painted plan is deterministic, so it is painted once per resolution (in a worker when possible)
// and kept for re-creation. Resolves with { image, flipY } for a texture.
const planCache = new Map();
function planData() {
  return {
    GR, L: PLAN, quads: CITY.quads, lots: CITY.lots, LOT: CITY.LOT, MAIN: CITY.MAIN,
    foot: CITY.B.map((b) => ({ x: b.x, z: b.z, w: b.w, d: b.d })),
  };
}
function paintPlanMain(w, imgs) {
  const cv = document.createElement('canvas');
  paintPlan(cv, w, imgs, planData(), (s) => { const c = document.createElement('canvas'); c.width = c.height = s; return c; });
  return { image: cv, flipY: true };
}
function groundPlan(w, a) {
  if (planCache.has(w)) return planCache.get(w);
  const imgs = { asphalt: a.asphalt, grass: a.grass, concrete: a.concrete };
  const bitmaps = [imgs.asphalt, imgs.grass, imgs.concrete].every((b) => !b || (typeof ImageBitmap !== 'undefined' && b instanceof ImageBitmap));
  const p = (typeof Worker === 'function' && typeof OffscreenCanvas === 'function' && bitmaps
    ? new Promise((resolve, reject) => {
      const src = "'use strict';\nconst clamp = " + clamp.toString() + ";\nconst css = " + css.toString() + ";\n" +
        rrect.toString() + '\n' + mulberry32.toString() + '\n' + paintPlan.toString() + '\n' +
        'self.onmessage = async (e) => {\n' +
        '  try {\n' +
        '    const { w, imgs, D } = e.data;\n' +
        '    const cv = new OffscreenCanvas(1, 1);\n' +
        '    paintPlan(cv, w, imgs, D, (s) => new OffscreenCanvas(s, s));\n' +
        "    const bmp = await createImageBitmap(cv, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });\n" +
        '    self.postMessage({ bmp }, [bmp]);\n' +
        '  } catch (err) { self.postMessage({ err: String(err && err.message || err) }); }\n' +
        '};\n';
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      const wk = new Worker(url);
      const end = () => { wk.terminate(); URL.revokeObjectURL(url); };
      wk.onmessage = (e) => { end(); if (e.data && e.data.bmp) resolve({ image: e.data.bmp, flipY: false }); else reject(new Error(e.data && e.data.err)); };
      wk.onerror = (e) => { end(); reject(e); };
      wk.postMessage({ w, imgs, D: planData() });
    }).catch((err) => { console.warn(LOG, 'worker painting failed; painting on the main thread.', err); return paintPlanMain(w, imgs); })
    : Promise.resolve().then(() => paintPlanMain(w, imgs)));
  planCache.set(w, p);
  return p;
}

/* ── building shader: swaying, rising, windowed facades with parapets and rooftop plant ── */
const B_VERT_PARS = `
attribute vec4 aSway;
attribute vec4 aInfo;
attribute vec3 aCol;
attribute vec3 aOff;
attribute float aPart;
varying vec3 vMet;
varying vec3 vObjN;
varying vec3 vIS;
varying vec3 vCol;
varying vec3 vInfo;
varying float vPart;
`;
// position = anchor in the unit building (x, z in [-0.5, 0.5], y in [0, 1]); aOff = offset in scene units,
// so parapets and rooftop units keep their real size on every building.
const DEFORM = `
#ifdef USE_INSTANCING
vec3 iS = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
vec3 iS = vec3(1.0);
#endif
float yy = clamp(position.y, 0.0, 1.0);
float rise = max(aInfo.x, 0.0005);
vec3 anc = position;
vec3 aof = aOff;
if (aPart > 1.5) {
  float sdv = aInfo.w;
  anc.xz += (vec2(fract(sdv * 7.31), fract(sdv * 13.7)) - 0.5) * 0.2;
  aof.xz *= clamp(min(iS.x, iS.z) / 0.3, 0.55, 1.15) * (0.8 + 0.4 * fract(sdv * 3.17));
  aof.y *= 0.7 + 0.6 * fract(sdv * 5.3);
}
vec3 tp = anc + aof / iS;
transformed = vec3(tp.x, tp.y * rise, tp.z);
vec2 off = (aSway.xy * sin(1.5707963 * yy) + aSway.zw * yy) * rise;
transformed.x += off.x / iS.x;
transformed.z += off.y / iS.z;
`;
const B_FRAG_PARS = `
uniform float uStorey;
uniform vec3 uNone;
uniform sampler2D uConc;
uniform float uConcMean;
varying vec3 vMet;
varying vec3 vObjN;
varying vec3 vIS;
varying vec3 vCol;
varying vec3 vInfo;
varying float vPart;
float fxBand(float v, float a, float b, float w) { return smoothstep(a - w, a + w, v) - smoothstep(b - w, b + w, v); }
float fxHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
vec3 fxNatural(float s) {
  float k = fract(s * 5.17) * 5.0;
  vec3 c = vec3(0.56, 0.56, 0.54);
  if (k > 1.0) c = vec3(0.70, 0.67, 0.62);
  if (k > 2.0) c = vec3(0.60, 0.575, 0.53);
  if (k > 3.0) c = vec3(0.50, 0.53, 0.56);
  if (k > 4.0) c = vec3(0.74, 0.74, 0.73);
  return c;
}
`;
const B_FRAG_COLOR = `
#include <color_fragment>
float fSd = vInfo.z;
float fNone = 1.0 - smoothstep(0.02, 0.2, distance(vCol, uNone));
vec3 fPaint = mix(vCol * 0.8, fxNatural(fSd), fNone * 0.8);   // paint albedo kept below 0.8, so it stays saturated
float fShade = 0.86 + 0.14 * fract(fSd * 11.3);
vec3 fN = normalize(vObjN);
float fTop = step(0.5, fN.y);
float fSideX = step(0.5, abs(fN.x));
float fu = mix(vMet.x, vMet.z, fSideX) + fSd * 3.7;
float fv = vMet.y;
float fH = vIS.y;
vec2 fTuv = mix(vec2(fu, fv), vMet.xz, fTop);
float fDet = texture2D(uConc, fTuv * vec2(2.3, 1.6) + fSd).r / uConcMean;
float fStreak = texture2D(uConc, vec2(fu * 3.0, fv * 0.35) + fSd * 1.3).r / uConcMean;
fDet = 1.0 + (fDet - 1.0) * 6.0;
fStreak = 1.0 + (fStreak - 1.0) * 8.0;
vec3 fAlb = fPaint;
float fRough = 0.85, fMetal = 0.0, fWinM = 0.0, fLobbyM = 0.0;
// rounded vertical corners: tilt the normal towards the nearest corner over the last few centimetres
float fEdgeD = mix(0.5 * vIS.x - abs(vMet.x), 0.5 * vIS.z - abs(vMet.z), fSideX);
vec3 fEdgeDir = mix(vec3(sign(vMet.x), 0.0, 0.0), vec3(0.0, 0.0, sign(vMet.z)), fSideX);
float fEdgeW = (1.0 - fTop) * step(vPart, 0.5) * (1.0 - smoothstep(0.0, 0.0045, fEdgeD));
if (vPart < 0.5) {
  if (fTop > 0.5) {
    // roof membrane in the state colour, with a little texture
    float fPatch = texture2D(uConc, vMet.xz * 0.9 + fSd * 5.0).r / uConcMean;
    fAlb = fPaint * fShade * clamp(0.92 + 0.12 * fDet, 0.75, 1.1) * clamp(1.0 + (fPatch - 1.0) * 7.0, 0.8, 1.08);
    fRough = 0.9;
  } else {
    float S = uStorey;
    float ft = floor(fract(fSd * 3.91) * 4.0);
    if (fH < 0.3 && ft == 0.0) ft = 1.0;
    float P = ft == 0.0 ? 0.034 : ft == 1.0 ? 0.05 : ft == 2.0 ? 0.045 : 0.06;
    float fst = fv / S, fcl = fu / P;
    vec2 fw = max(fwidth(vec2(fcl, fst)), vec2(1e-4));
    float fDetail = 1.0 - smoothstep(0.25, 0.55, max(fw.x, fw.y));
    float fx = fract(fcl), fy = fract(fst);
    float fBody = step(S * 0.92, fv) * step(fv, fH - 0.022);
    float fLobby = 1.0 - step(S * 0.92, fv);
    float win, wTop, wBot, avgG;
    if (ft == 0.0) { win = fxBand(fx, 0.07, 0.93, fw.x) * fxBand(fy, 0.26, 1.02, fw.y); wTop = 1.0; wBot = 0.26; avgG = 0.64; }
    else if (ft == 1.0) { win = fxBand(fx, 0.24, 0.76, fw.x) * fxBand(fy, 0.3, 0.8, fw.y); wTop = 0.8; wBot = 0.3; avgG = 0.26; }
    else if (ft == 2.0) { win = fxBand(fx, 0.02, 0.98, fw.x) * fxBand(fy, 0.34, 0.82, fw.y); wTop = 0.82; wBot = 0.34; avgG = 0.46; }
    else { float cc = fxBand(fract(fcl * 0.5), -0.02, 0.14, fw.x * 0.5); win = (1.0 - cc) * fxBand(fx, 0.04, 0.96, fw.x) * fxBand(fy, 0.24, 0.86, fw.y); wTop = 0.86; wBot = 0.24; avgG = 0.48; }
    float lq = fu / 0.07;
    float lb = fxBand(fract(lq), 0.06, 0.94, fwidth(lq)) * fxBand(fv / S, 0.06, 0.76, fwidth(fv / S));
    fWinM = (win * fDetail + avgG * (1.0 - fDetail)) * fBody;
    fLobbyM = lb * fLobby;
    float cell = fxHash(vec2(floor(fcl), floor(fst)) + fSd * 17.0);
    // glass: a dark, state-tinted mirror (metalness 1), slightly uneven panes, shaded under the window head
    vec3 gTint = mix(vec3(0.16, 0.18, 0.2), fPaint * 0.62, 0.7 * (1.0 - fNone));
    float recess = 1.0 - 0.5 * smoothstep(wTop - 0.3 * (wTop - wBot), wTop, fy) * fDetail;
    vec3 gAlb = gTint * (0.55 + 0.9 * cell) * recess;
    float blinds = step(0.76, cell) * fDetail;
    vec3 wall = fPaint * fShade * clamp(0.9 + 0.1 * fDet, 0.7, 1.15) * clamp(0.93 + 0.07 * fStreak, 0.78, 1.05);
    wall *= 0.97 + 0.06 * fxHash(vec2(floor(fst), fSd * 31.0)) * step(0.5, ft);              // floor-to-floor tone
    wall *= mix(1.0, 1.07, step(fH - 0.022, fv));                      // cornice
    wall *= 1.0 + 0.1 * fxBand(fy, wBot - 0.07, wBot, fw.y) * fBody * fDetail;  // sills catch light
    vec3 shop = vec3(0.09, 0.085, 0.08);
    fAlb = mix(wall, mix(gAlb, mix(vec3(0.34, 0.32, 0.29), fPaint * 0.45, 0.35), blinds), fWinM);
    fAlb = mix(fAlb, shop, fLobbyM);
    fMetal = fWinM * (1.0 - blinds * 0.7) + fLobbyM * 0.6;
    fRough = mix(0.85, mix(0.05 + 0.1 * cell, 0.55, blinds), fWinM);
    fRough = mix(fRough, 0.18, fLobbyM);
    fAlb *= mix(0.72, 1.0, smoothstep(0.0, 0.14, fv));
  }
} else if (vPart < 1.5) {
  // parapet: same finish as the walls, the coping a little lighter
  fAlb = fPaint * fShade * clamp(0.95 + 0.08 * fDet, 0.8, 1.1) * mix(1.0, 1.12, fTop);
  fRough = 0.8;
} else {
  // rooftop plant: grey or white metal boxes
  float wh = step(0.6, fract(fSd * 9.7));
  fAlb = mix(vec3(0.42, 0.43, 0.44), vec3(0.72, 0.72, 0.7), wh) * clamp(0.9 + 0.15 * fDet, 0.7, 1.1);
  fAlb *= mix(0.85, 1.0, fTop);
  fMetal = 0.25; fRough = 0.5;
}
diffuseColor.rgb = fAlb;
`;
const B_FRAG_ROUGH = `
#include <roughnessmap_fragment>
roughnessFactor = fRough;
`;
const B_FRAG_METAL = `
#include <metalnessmap_fragment>
metalnessFactor = fMetal;
`;
const B_FRAG_NORMAL = `
#include <normal_fragment_maps>
if (fEdgeW > 0.001) normal = normalize((viewMatrix * vec4(normalize(fN + fEdgeDir * fEdgeW * 1.2), 0.0)).xyz);
`;
const B_FRAG_EMIS = `
#include <emissivemap_fragment>
float fP = vInfo.x;
float fBandY = (1.0 - fP) * exp(-pow((fv / max(fH, 0.05) - fP * 1.2 + 0.1) * 6.0, 2.0));
float fSelRim = vPart > 0.5 && vPart < 1.5 ? 1.0 : 0.0;
totalEmissiveRadiance += vCol * (3.0 * fBandY + vInfo.y * (2.4 * fSelRim + 0.05));
totalEmissiveRadiance += vec3(1.0, 0.78, 0.5) * 0.35 * fLobbyM;
`;

/* ── trees: leafy crowns (noise-perturbed normals) ── */
const T_VERT = `
#include <begin_vertex>
vTL = position;
`;
const T_FRAG_PARS = `
varying vec3 vTL;
float tHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
`;
const T_FRAG_COLOR = `
#include <color_fragment>
float tLeaf = tHash(floor(vTL * 11.0));
diffuseColor.rgb *= (0.5 + 0.5 * smoothstep(-0.9, 0.8, vTL.y)) * (0.78 + 0.44 * tLeaf);
`;
const T_FRAG_NORMAL = `
#include <normal_fragment_maps>
vec3 tJit = vec3(tHash(floor(vTL * 9.0) + 3.1), tHash(floor(vTL * 9.0) + 7.7), tHash(floor(vTL * 9.0) + 1.9)) - 0.5;
normal = normalize(normal + tJit * 1.2);
`;

/* ── cars: glossy paint, dark glass, tyres ── */
const C_VERT = `
#include <begin_vertex>
vCL = position;
vCG = aGlass;
`;
const C_FRAG_PARS = `
varying vec3 vCL;
varying float vCG;
`;
const C_FRAG_COLOR = `
#include <color_fragment>
float cTyre = 1.0 - smoothstep(0.008, 0.01, vCL.y);
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.025), max(vCG, cTyre));
`;
const C_FRAG_ROUGH = `
#include <roughnessmap_fragment>
roughnessFactor = mix(0.32, 0.06, vCG);
roughnessFactor = mix(roughnessFactor, 0.9, 1.0 - smoothstep(0.008, 0.01, vCL.y));
`;
const C_FRAG_METAL = `
#include <metalnessmap_fragment>
metalnessFactor = mix(0.15, 0.7, vCG);
`;

/* ── ground: painted street plan + tiled detail, fading into a lawn outside it ── */
const GR_VERT = `
#include <begin_vertex>
vGW = position.xz;
`;
const GR_FRAG_PARS = `
uniform sampler2D uLayout;
uniform sampler2D uGrass;
uniform sampler2D uDetail;
uniform vec4 uGR;
uniform vec3 uParkTint;
uniform float uDetailMean;
varying vec2 vGW;
`;
const GR_FRAG_MAP = `
vec2 gUv = (vGW - uGR.xy) / (uGR.zw - uGR.xy);
vec3 gLay = texture2D(uLayout, vec2(gUv.x, 1.0 - gUv.y)).rgb;
vec2 gE = min(gUv, 1.0 - gUv);
float gIn = smoothstep(0.0, 0.05, min(gE.x, gE.y));
vec3 gPark = texture2D(uGrass, vGW * 0.9).rgb * uParkTint * (0.88 + 0.12 * sin(vGW.x * 0.9 + 1.3 * sin(vGW.y * 0.7)) * sin(vGW.y * 1.1 + 0.8 * sin(vGW.x * 0.5)));
float gD = texture2D(uDetail, vGW * 3.3).r / uDetailMean;
diffuseColor.rgb *= mix(gPark, gLay, gIn) * clamp(1.0 + (gD - 1.0) * 4.0, 0.7, 1.3);
`;

/* ── post-processing shaders ───────────────────────── */
const FS_VERT = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
const VPOS = `
uniform mat4 uProjInv;
vec3 vpos(vec2 uv, float d) { vec4 p = uProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0); return p.xyz / p.w; }
`;
// Ground-truth ambient occlusion (Jimenez et al. 2016), after XeGTAO: 2 slices, horizon search both ways,
// cosine-weighted visibility integral against the depth-reconstructed normal.
const AO_FRAG = `
uniform sampler2D tDepth;
uniform vec2 uTexel;
uniform mat4 uProj;
uniform float uRadius;
varying vec2 vUv;
${VPOS}
// snap to depth texel centres so every reconstructed position matches the depth it was read from
vec3 vposAt(vec2 uv) { uv = (floor(uv / uTexel) + 0.5) * uTexel; return vpos(uv, texture2D(tDepth, uv).x); }
float fastAcos(float x) { float a = abs(x); float r = (-0.156583 * a + 1.5707963) * sqrt(1.0 - a); return x >= 0.0 ? r : 3.1415926 - r; }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  vec2 uv0 = (floor(vUv / uTexel) + 0.5) * uTexel;
  float d = texture2D(tDepth, uv0).x;
  if (d >= 0.999999) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
  vec3 P = vpos(uv0, d);
  vec3 Pr = vposAt(uv0 + vec2(uTexel.x, 0.0)), Pl = vposAt(uv0 - vec2(uTexel.x, 0.0));
  vec3 Pt = vposAt(uv0 + vec2(0.0, uTexel.y)), Pb = vposAt(uv0 - vec2(0.0, uTexel.y));
  vec3 dx = abs(Pr.z - P.z) < abs(P.z - Pl.z) ? Pr - P : P - Pl;
  vec3 dy = abs(Pt.z - P.z) < abs(P.z - Pb.z) ? Pt - P : P - Pb;
  vec3 N = normalize(cross(dx, dy));
  vec3 V = normalize(-P);
  vec2 rad = vec2(uProj[0][0], uProj[1][1]) * 0.5 * uRadius / -P.z;
  float fr = 0.615 * uRadius;
  float fMul = -1.0 / fr, fAdd = (uRadius - fr) / fr + 1.0;
  float n0 = ign(gl_FragCoord.xy), n1 = ign(gl_FragCoord.xy * 1.7 + 13.3);
  float minT = 1.4 * uTexel.y / max(rad.y, 1e-5);
  float vis = 0.0;
  for (int s = 0; s < 2; s++) {
    float phi = (float(s) + n0) * 1.5707963;
    vec2 om = vec2(cos(phi), sin(phi));
    vec3 dirV = vec3(om, 0.0);
    vec3 ortho = dirV - dot(dirV, V) * V;
    vec3 axis = normalize(cross(ortho, V));
    vec3 pN = N - axis * dot(N, axis);
    float pLen = length(pN) + 1e-5;
    float cosN = clamp(dot(pN, V) / pLen, 0.0, 1.0);
    float n = sign(dot(ortho, pN)) * fastAcos(cosN);
    float lo0 = cos(n + 1.5707963), lo1 = cos(n - 1.5707963);
    float hc0 = lo0, hc1 = lo1;
    for (int j = 0; j < AO_STEPS; j++) {
      float t = (float(j) + n1) / float(AO_STEPS);
      t = max(t * t, minT);
      vec2 o = om * rad * t;
      vec3 D0 = vposAt(uv0 + o) - P, D1 = vposAt(uv0 - o) - P;
      float l0 = length(D0) + 1e-6, l1 = length(D1) + 1e-6;
      float w0 = clamp(l0 * fMul + fAdd, 0.0, 1.0), w1 = clamp(l1 * fMul + fAdd, 0.0, 1.0);
      hc0 = max(hc0, mix(lo0, dot(D0, V) / l0, w0));
      hc1 = max(hc1, mix(lo1, dot(D1, V) / l1, w1));
    }
    float h0 = -fastAcos(clamp(hc1, -1.0, 1.0)), h1 = fastAcos(clamp(hc0, -1.0, 1.0));
    h0 = n + clamp(h0 - n, -1.5707963, 1.5707963);
    h1 = n + clamp(h1 - n, -1.5707963, 1.5707963);
    float sn = sin(n);
    vis += pLen * 0.25 * ((cosN + 2.0 * h0 * sn - cos(2.0 * h0 - n)) + (cosN + 2.0 * h1 * sn - cos(2.0 * h1 - n)));
  }
  gl_FragColor = vec4(clamp(vis * 0.5, 0.0, 1.0), -P.z, 0.0, 1.0);
}
`;
const AO_BLUR_FRAG = `
uniform sampler2D tAO;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 c = texture2D(tAO, vUv).xy;
  float z = c.y, tol = 0.012 * z, sum = 0.0, ws = 0.0;
  for (int y = -2; y <= 1; y++) for (int x = -2; x <= 1; x++) {
    vec2 s = texture2D(tAO, vUv + vec2(float(x), float(y)) * uTexel).xy;
    float w = exp(-abs(s.y - z) / tol);
    sum += s.x * w; ws += w;
  }
  gl_FragColor = vec4(sum / max(ws, 1e-4), z, 0.0, 1.0);
}
`;
// Applies AO (joint-bilateral upsample) and writes the signed circle of confusion (px) to alpha.
const COMP_FRAG = `
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform sampler2D tAO;
uniform vec2 uAOTexel;
uniform float uAOOn, uAOStr;
uniform float uFocus, uF0, uF1, uMaxCoC;
varying vec2 vUv;
${VPOS}
void main() {
  vec4 c = texture2D(tColor, vUv);
  float d = texture2D(tDepth, vUv).x;
  float z = -vpos(vUv, d).z;
  if (uAOOn > 0.5) {
    vec2 tc = vUv / uAOTexel - 0.5;
    vec2 f = fract(tc), b = (floor(tc) + 0.5) * uAOTexel;
    vec2 a00 = texture2D(tAO, b).xy, a10 = texture2D(tAO, b + vec2(uAOTexel.x, 0.0)).xy;
    vec2 a01 = texture2D(tAO, b + vec2(0.0, uAOTexel.y)).xy, a11 = texture2D(tAO, b + uAOTexel).xy;
    vec4 bw = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
    vec4 dz = abs(vec4(a00.y, a10.y, a01.y, a11.y) - z);
    vec4 w = bw * exp(-dz / (0.012 * z)) + 1e-5;
    float ao = dot(w, vec4(a00.x, a10.x, a01.x, a11.x)) / dot(w, vec4(1.0));
    c.rgb *= mix(1.0, pow(ao, 1.6), uAOStr);
  }
  float dzf = z - uFocus;
  float coc = uMaxCoC * smoothstep(uF0, uF1, abs(dzf)) * sign(dzf);
  gl_FragColor = vec4(c.rgb, coc);
}
`;
// Separable gather with scatter-as-gather weights: a sample contributes if its own blur reaches this
// pixel, and a farther sample may not bleed onto a sharper pixel.
const DOF_FRAG = `
uniform sampler2D tSrc;
uniform vec2 uStep;
uniform float uMaxCoC;
varying vec2 vUv;
void main() {
  vec4 c0 = texture2D(tSrc, vUv);
  float s0 = c0.a, a0 = abs(s0);
  vec3 acc = c0.rgb; float ws = 1.0;
  for (int i = 1; i <= DOF_TAPS; i++) {
    float o = float(i) * uMaxCoC / float(DOF_TAPS);
    for (int k = 0; k < 2; k++) {
      vec4 cs = texture2D(tSrc, vUv + uStep * (k == 0 ? o : -o));
      float w = clamp(abs(cs.a) - o + 1.0, 0.0, 1.0);
      if (cs.a > s0 + 0.05) w *= clamp(a0 - o + 1.0, 0.0, 1.0);
      acc += cs.rgb * w; ws += w;
    }
  }
  gl_FragColor = vec4(acc / ws, s0);
}
`;
const BLOOM_DOWN_FRAG = `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uPre, uThreshold, uKnee;
varying vec2 vUv;
vec3 tap(vec2 o) { return texture2D(tSrc, vUv + o * uTexel).rgb; }
void main() {
  vec3 a = tap(vec2(-1.0, -1.0)), b = tap(vec2(1.0, -1.0)), c = tap(vec2(-1.0, 1.0)), d = tap(vec2(1.0, 1.0));
  vec3 col;
  if (uPre > 0.5) {
    // Karis average (tames single bright pixels), then a soft-knee threshold
    vec4 w = 1.0 / (1.0 + vec4(dot(a, vec3(0.2126, 0.7152, 0.0722)), dot(b, vec3(0.2126, 0.7152, 0.0722)),
                               dot(c, vec3(0.2126, 0.7152, 0.0722)), dot(d, vec3(0.2126, 0.7152, 0.0722))));
    col = (a * w.x + b * w.y + c * w.z + d * w.w) / dot(w, vec4(1.0));
    float br = max(col.r, max(col.g, col.b));
    float rq = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    rq = rq * rq / (4.0 * uKnee + 1e-4);
    col *= max(rq, br - uThreshold) / max(br, 1e-4);
  } else {
    col = (a + b + c + d) * 0.25;
  }
  gl_FragColor = vec4(col, 1.0);
}
`;
// 9-tap gaussian in 5 bilinear fetches, spread out: one wide, soft lobe at quarter resolution
const BLOOM_BLUR_FRAG = `
uniform sampler2D tSrc;
uniform vec2 uStep;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv).rgb * 0.227027;
  c += (texture2D(tSrc, vUv + uStep * 1.3846154).rgb + texture2D(tSrc, vUv - uStep * 1.3846154).rgb) * 0.3162162;
  c += (texture2D(tSrc, vUv + uStep * 3.2307692).rgb + texture2D(tSrc, vUv - uStep * 3.2307692).rgb) * 0.0702703;
  gl_FragColor = vec4(c, 1.0);
}
`;
const FINAL_FRAG = `
uniform sampler2D tColor;
uniform sampler2D tBloom;
uniform float uBloom, uVig, uGrain, uTime, uSat, uContrast;
uniform vec2 uRes;
varying vec2 vUv;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  vec2 q = vUv - 0.5; q.x *= uRes.x / uRes.y;
  // a touch of lateral chromatic aberration towards the corners, like a real lens
  vec2 ca = (vUv - 0.5) * dot(q, q) * 1.6 / uRes;
  vec3 c = vec3(texture2D(tColor, vUv + ca).r, texture2D(tColor, vUv).g, texture2D(tColor, vUv - ca).b);
  c += texture2D(tBloom, vUv).rgb * uBloom;
  c *= 1.0 - uVig * smoothstep(0.35, 1.1, length(q));
  gl_FragColor = vec4(max(c, 0.0), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  vec3 g = gl_FragColor.rgb;
  float l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = mix(vec3(l), g, uSat);
  g = mix(g, g * g * (3.0 - 2.0 * g), uContrast);
  g *= mix(vec3(0.97, 0.99, 1.03), vec3(1.03, 1.0, 0.96), smoothstep(0.1, 0.8, l));   // cool shadows, warm highlights
  float n = h12(gl_FragCoord.xy + uTime * 61.7) + h12(gl_FragCoord.xy * 1.37 + 11.0 + uTime * 37.3) - 1.0;
  gl_FragColor.rgb = clamp(g + n * uGrain, 0.0, 1.0);
}
`;

/* ── geometry builders ─────────────────────────────── */
// A box whose corners are anchor + offset per axis: ax/ay/az = [lo, hi] anchors, ox/oy/oz = [lo, hi] offsets.
function pushBox(A, ax, ox, ay, oy, az, oz, part, skipBottom) {
  const C = (i, j, k) => [[ax[i], ay[j], az[k]], [ox[i], oy[j], oz[k]]];
  const quad = (q, n) => {
    for (const c of [q[0], q[1], q[2], q[0], q[2], q[3]]) { A.pos.push(...c[0]); A.off.push(...c[1]); A.nor.push(...n); A.part.push(part); }
  };
  quad([C(1, 0, 1), C(1, 0, 0), C(1, 1, 0), C(1, 1, 1)], [1, 0, 0]);
  quad([C(0, 0, 0), C(0, 0, 1), C(0, 1, 1), C(0, 1, 0)], [-1, 0, 0]);
  quad([C(0, 1, 1), C(1, 1, 1), C(1, 1, 0), C(0, 1, 0)], [0, 1, 0]);
  if (!skipBottom) quad([C(0, 0, 0), C(1, 0, 0), C(1, 0, 1), C(0, 0, 1)], [0, -1, 0]);
  quad([C(0, 0, 1), C(1, 0, 1), C(1, 1, 1), C(0, 1, 1)], [0, 0, 1]);
  quad([C(1, 0, 0), C(0, 0, 0), C(0, 1, 0), C(1, 1, 0)], [0, 0, -1]);
}
function buildingGeometry(THREE) {
  const body = new THREE.BoxGeometry(1, 1, 1, 1, 6, 1).toNonIndexed();
  body.translate(0, 0.5, 0);
  const A = { pos: Array.from(body.attributes.position.array), nor: Array.from(body.attributes.normal.array), off: [], part: [] };
  const nb = body.attributes.position.count;
  for (let i = 0; i < nb; i++) { A.off.push(0, 0, 0); A.part.push(0); }
  body.dispose();
  const hp = 0.018, t = 0.008;
  pushBox(A, [-0.5, 0.5], [0, 0], [1, 1], [0, hp], [0.5, 0.5], [-t, 0], 1, true);
  pushBox(A, [-0.5, 0.5], [0, 0], [1, 1], [0, hp], [-0.5, -0.5], [0, t], 1, true);
  pushBox(A, [0.5, 0.5], [-t, 0], [1, 1], [0, hp], [-0.5, 0.5], [t, -t], 1, true);
  pushBox(A, [-0.5, -0.5], [0, t], [1, 1], [0, hp], [-0.5, 0.5], [t, -t], 1, true);
  // rooftop plant: a lift overrun and an air-handling unit
  pushBox(A, [0.1, 0.1], [-0.045, 0.045], [1, 1], [0, 0.048], [-0.1, -0.1], [-0.035, 0.035], 2, true);
  pushBox(A, [-0.16, -0.16], [-0.026, 0.026], [1, 1], [0, 0.022], [0.14, 0.14], [-0.018, 0.018], 2, true);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(A.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(A.nor, 3));
  g.setAttribute('aOff', new THREE.Float32BufferAttribute(A.off, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(A.part, 1));
  return g;
}
function crownGeometry(THREE) {
  const src = new THREE.IcosahedronGeometry(1, 2);
  const p = src.attributes.position;
  const map = new Map(), verts = [], index = [];
  const n3 = (x, y, z) => Math.sin(x * 3.1 + y * 1.7) * Math.sin(y * 2.3 - z * 2.9) * Math.sin(z * 1.9 + x * 2.6);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = Math.round(x * 1e4) + ',' + Math.round(y * 1e4) + ',' + Math.round(z * 1e4);
    let k = map.get(key);
    if (k === undefined) {
      const s = 1 + 0.2 * n3(x * 2.2, y * 2.2, z * 2.2) + 0.08 * n3(x * 5.3 + 1, y * 5.3, z * 5.3 - 2);
      k = verts.length / 3; map.set(key, k); verts.push(x * s, y * s * 0.9, z * s);
    }
    index.push(k);
  }
  src.dispose();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}
function carGeometry(THREE) {
  const A = { pos: [], nor: [], off: [], part: [] };
  // body (part 0) and cabin; cabin sides are glass (part 1), its roof painted (part 0)
  pushBox(A, [-0.0575, 0.0575], [0, 0], [0.004, 0.022], [0, 0], [-0.024, 0.024], [0, 0], 0, false);
  const s = A.pos.length;
  pushBox(A, [-0.036, 0.024], [0, 0], [0.022, 0.038], [0, 0], [-0.021, 0.021], [0, 0], 1, true);
  for (let v = s / 3; v < A.pos.length / 3; v++) if (A.nor[v * 3 + 1] > 0.5) A.part[v] = 0;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(A.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(A.nor, 3));
  g.setAttribute('aGlass', new THREE.Float32BufferAttribute(A.part, 1));
  return g;
}

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, HDRLoader) {
  const id = ++uid;
  let rm = !CAP && !!(reduceMQ && reduceMQ.matches);
  // With a pre-rendered video the video is the still: no poster canvas, no building on approach; the
  // renderer is built when the visitor touches the card and fades in over the video.
  const VID = !CAP && !!(window.FXVideo && window.FXVideo.has(el));
  const vid = VID ? window.FXVideo.video(el) : null;
  let wantLive = !VID, warm = false, revealed = false, noGL = false;
  const B = CITY.B, N = CITY.N;
  const cleanups = [];
  const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); cleanups.push(() => t.removeEventListener(ev, fn, opt)); };
  let dead = false, raf = 0;

  /* palette */
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [77, 163, 255]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), line: cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)',
  };
  // none (pale), slight (the card's accent), moderate, extensive, complete
  const RAMP = [[206, 216, 228], P.acc, [255, 209, 102], [255, 154, 60], [255, 90, 95]];
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);
  const RAMP_LIN = RAMP.map((c) => { const k = C3(c); return [k.r, k.g, k.b]; });
  const RAMP_CSS = RAMP.map((c) => css(c));

  /* DOM */
  const poster = document.createElement('canvas');
  poster.setAttribute('aria-hidden', 'true');
  poster.style.visibility = 'hidden';
  const pctx = poster.getContext('2d');
  let posterValid = false;
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  // a light scrim at the top and bottom keeps the hint and the controls legible over a bright photo
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:linear-gradient(to bottom, rgba(6,14,22,.62) 0, rgba(6,14,22,0) 70px),' +
    'linear-gradient(to top, rgba(6,14,22,.55) 0, rgba(6,14,22,0) 76px);';
  const strip = document.createElement('canvas');
  strip.setAttribute('aria-hidden', 'true');
  strip.style.cssText = 'right:auto;bottom:auto;z-index:2;touch-action:pan-y;border-radius:12px;' +
    '-webkit-backdrop-filter:blur(7px) saturate(.8);backdrop-filter:blur(7px) saturate(.8);';
  const sctx = strip.getContext('2d');

  const tag = document.createElement('div');
  tag.setAttribute('aria-hidden', 'true');
  tag.style.cssText = 'position:absolute;left:0;top:0;z-index:2;pointer-events:none;display:flex;flex-direction:row;' +
    'align-items:center;will-change:transform;opacity:0;transition:opacity .25s;';
  const pill = document.createElement('div');
  pill.style.cssText = 'display:flex;align-items:center;gap:6px;padding:5px 9px 5px 8px;border-radius:999px;' +
    'background:rgba(8,18,28,.86);border:1px solid transparent;color:var(--fx-ink);white-space:nowrap;' +
    'font:600 12px/1 var(--display, Archivo, sans-serif);box-shadow:0 6px 16px rgba(0,0,0,.35);';
  const pdot = document.createElement('span');
  pdot.style.cssText = 'width:7px;height:7px;border-radius:50%;flex:none;';
  const ptxt = document.createElement('span');
  pill.append(pdot, ptxt);
  const stem = document.createElement('div');
  stem.style.cssText = 'width:14px;height:1px;flex:none;';
  tag.append(stem, pill);

  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.style.color = 'rgba(226,234,241,.86)';
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'fx-btn'; btn.id = 'fx-fragpr-btn-' + id;
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Intensity';
  lab.style.color = 'rgba(226,234,241,.86)';
  const range = document.createElement('input');
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-fragpr-pga-' + id, min: '0', max: String(I_MAX), step: '0.01' });
  range.value = I_START.toFixed(2);
  lab.htmlFor = range.id;
  range.setAttribute('aria-label', 'Shaking intensity, peak ground acceleration in g');
  const ro = document.createElement('span');
  ro.className = 'fx-readout'; ro.id = 'fx-fragpr-out-' + id;
  ro.title = 'Peak ground acceleration (illustrative)';
  ui.append(btn, lab, range, ro);

  if (!document.getElementById('fx3d-fragility-pr-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-fragility-pr-style';
    st.textContent = '.fx canvas.fx3d-stage:focus{outline:none}' +
      '.fx canvas.fx3d-stage:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}';
    document.head.appendChild(st);
  }
  if (!VID && !CAP) el.insertBefore(poster, el.firstChild);
  // The capture holds the 3D render only: the scrim, the strip and the tag are live HTML on the site.
  if (CAP) el.append(hint, ui);
  else el.append(vig, strip, tag, hint, ui);
  // Over the video the strip is not blurred (no per-video-frame backdrop pass); the blur returns live.
  const STRIP_BLUR = strip.style.backdropFilter;
  const stripBlur = (on) => { strip.style.backdropFilter = strip.style.webkitBackdropFilter = on ? STRIP_BLUR : 'none'; };
  if (VID) stripBlur(false);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* state (survives the renderer being released) */
  let I_user = I_START, I_disp = rm ? I_START : 0;
  let ev = null, evSeed = 0;
  // attract loop (DEMO): on in the capture and, with a video, until the visitor takes a control
  let demo = VID || !!CAP, demoT = DEMO.start;
  const Pk = new Float64Array(4), counts = new Int32Array(5);
  const ds = new Int8Array(N).fill(-1);
  const col = new Float32Array(N * 3);
  const ux = new Float64Array(N), vx = new Float64Array(N), uz = new Float64Array(N), vz = new Float64Array(N);
  const pulse = new Float32Array(N).fill(1);
  const lean = new Float32Array(N);
  // the intro (buildings rise, curves draw in, a first quake) plays only without a video: the video is
  // the opening, and the attract loop replaces the intro quake
  const noIntro = rm || demo;
  const rise = new Float32Array(N).fill(noIntro ? 1 : 0);
  let introT = noIntro ? 9 : 0, introDone = noIntro, autoQuake = !noIntro, reveal = noIntro ? 1 : 0, seen = false;
  let sel = CITY.sel, hov = -1, hovA = 0;
  let tPhys = 0, physAcc = 0, xb = 0, vb = 0;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  let onScreen = false, near = false, inFar = true, docVisible = !document.hidden, lastT = 0;
  let stripDirty = true, lastStripI = -1;
  let W = 0, H = 0, dpr = 1, wide = true, sdpr = 1;
  let tierName = 'high', dprScale = 1, frameClock = 0;
  let SX = 12, SY = 38, SW = 100, SH = 100;
  const HL = {};
  const CXp = new Float32Array(NSAMP + 1), CYp = [0, 1, 2, 3].map(() => new Float32Array(NSAMP + 1));
  let roText = '', btnText = '', tagState = -2, tagSel = -2, valText = '', ariaText = '', tagBelow = null, tagW = 120, tagH = 24, uiHc = 40;
  let drag = null, tap = null;
  const perf = { ts: [], skip: 0, steps: 0, last: 0 };   // frame-time governor
  const eff = { ao: true, bloom: true, dof: true, msaa: 0, shadow: 0 };   // effects the governor may drop
  // the capture renders at its own pixel ratio with more AO and DOF samples and a sharper street plan;
  // the shadow map stays at the live size so shadows keep the same softness in video and live scene
  const CAP_TIER = CAP ? { dpr: CAP.dpr || 2, msaa: 4, ao: true, aoSteps: 8, dofTaps: 8, bloom: true, shadow: 2048, ground: 4096 } : null;
  let tierCache = null, tierKey = '';
  function tierNow() {
    if (CAP_TIER) return CAP_TIER;
    const k = tierName + '/' + eff.msaa + '/' + eff.shadow;
    if (k !== tierKey) {
      tierKey = k;
      tierCache = Object.assign({}, TIERS[tierName], eff.msaa ? { msaa: eff.msaa } : null, eff.shadow ? { shadow: eff.shadow } : null);
    }
    return tierCache;
  }
  for (let i = 0; i < N; i++) { const c = RAMP_LIN[0]; col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }

  /* camera (plain JS object; kept while the renderer comes and goes) */
  const camera = new THREE.PerspectiveCamera(24, 4 / 3, 4, 48);   // tight near/far: depth precision for GTAO
  const TARGET = new THREE.Vector3(0, 0.25, 0.05);
  const AZ0 = 0.5, EL0 = 0.54, DIST = 17;
  const tmpV = new THREE.Vector3();
  const BOUNDS = [];
  for (const b of B) {
    for (const sx of [-0.5, 0.5]) for (const sz of [-0.5, 0.5]) {
      BOUNDS.push(new THREE.Vector3(b.x + sx * b.w, 0, b.z + sz * b.d), new THREE.Vector3(b.x + sx * b.w, b.h, b.z + sz * b.d));
    }
  }
  function placeCamera(az, elv) {
    camera.position.set(
      TARGET.x + DIST * Math.cos(elv) * Math.sin(az),
      TARGET.y + DIST * Math.sin(elv),
      TARGET.z + DIST * Math.cos(elv) * Math.cos(az));
    camera.lookAt(TARGET);
    camera.updateMatrixWorld();
  }
  // The block fills the space between the strip and the controls. With a video the framing is worked
  // out at the video's reference size, as the capture did, and the card shows that image scaled to
  // cover (like the <video>, object-fit: cover), so the live scene lands exactly on the video.
  function frameCamera() {
    uiHc = ui.offsetHeight || 40;
    let w = W, h = H, sy = SY, sh = SH, uiH = uiHc, wd = wide;
    if (VID) {
      w = VREF_W; h = W / H > 1.45 ? 400 : 480;
      sy = 38; sh = clamp(Math.round(h * 0.27), 96, 150); uiH = 40; wd = true;   // layoutHUD() at that size
    }
    camera.aspect = w / h;
    camera.clearViewOffset();
    placeCamera(AZ0, EL0);
    camera.updateProjectionMatrix();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of BOUNDS) {
      tmpV.copy(p).project(camera);
      const px = (tmpV.x * 0.5 + 0.5) * w, py = (0.5 - tmpV.y * 0.5) * h;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
    const rx0 = 6, rx1 = w - 6, ry1 = h - (uiH + 12) * (wd ? 0.62 : 0.75);
    const ry0 = sy + sh + (wd ? 10 : 4);
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    const s = Math.max(W / w, H / h), vw = W / s, vh = H / s;
    camera.setViewOffset(w * z, h * z, cx * z - rcx + (w - vw) / 2, cy * z - rcy + (h - vh) / 2, vw, vh);
    camera.updateProjectionMatrix();
  }

  const ringCv = document.createElement('canvas');
  {
    const s = 256; ringCv.width = ringCv.height = s;
    const g = ringCv.getContext('2d');
    g.strokeStyle = '#fff'; g.lineWidth = 6; g.shadowColor = '#fff'; g.shadowBlur = 16;
    rrect(g, 34, 34, s - 68, s - 68, 22); g.stroke();
    g.shadowBlur = 0; g.lineWidth = 3.5; g.stroke();
  }

  /* assets: start fetching now; network and image decode stay off the main thread */
  loadAssets();

  /* ── WebGL layer: built on approach, released when far ── */
  let gl = null, releasing = false, lossTimes = [], building = false;
  const iArr = new Float32Array(N * 12);
  const ABORT = { abort: true };

  // Resolves once the GPU has finished everything submitted so far (a WebGL2 fence, polled without
  // blocking), so this figure's warm-up never overlaps the next figure's setup in the GPU process.
  const gpuIdle = (renderer) => new Promise((resolve) => {
    const g = renderer.getContext();
    if (!g || typeof g.fenceSync !== 'function' || g.isContextLost()) { resolve(); return; }
    const sync = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) { resolve(); return; }
    g.flush();
    const t0 = performance.now();
    (function poll() {
      if (g.isContextLost() || performance.now() - t0 > 3000 || g.getSyncParameter(sync, g.SYNC_STATUS) === g.SIGNALED) {
        if (!g.isContextLost()) g.deleteSync(sync);
        resolve();
      } else setTimeout(poll, 4);
    })();
  });

  // Each await is a chunk boundary: give the browser the main thread, then stop if the figure was
  // torn down, scrolled far away, or lost its context while waiting.
  async function buildGL(a, plan) {
    const canvas = document.createElement('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: false, powerPreference: 'high-performance' });
    if (!renderer.getContext()) throw new Error('no WebGL context');
    const step = async () => {
      await yieldToMain();
      if (dead || !inFar || renderer.getContext().isContextLost()) throw ABORT;
    };
    let g = null;
    try {
      await step();
      g = buildScene(canvas, renderer, a, plan);
      await step();
      sizeGL(g);
      await step();
      await g.prepare(step);
      return g;
    } catch (err) {
      if (g) g.dispose();
      else { try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ } }
      throw err;
    }
  }

  function makePost(renderer, keep) {
    const ext = renderer.extensions;
    if (!(ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float'))) return null;
    const fsGeo = keep(new THREE.BufferGeometry());
    fsGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    fsGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    const fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.Mesh(fsGeo);
    quad.frustumCulled = false;
    const mat = (frag, uniforms, defines, extra) => keep(new THREE.ShaderMaterial(Object.assign({
      vertexShader: FS_VERT, fragmentShader: frag, uniforms, defines: defines || {},
      depthTest: false, depthWrite: false, toneMapped: false,
    }, extra || {})));
    const U = (v) => ({ value: v });
    const M = {
      ao: mat(AO_FRAG, { tDepth: U(null), uTexel: U(new THREE.Vector2()), uProj: U(new THREE.Matrix4()), uProjInv: U(new THREE.Matrix4()), uRadius: U(0.2) }, { AO_STEPS: 6 }),
      aoBlur: mat(AO_BLUR_FRAG, { tAO: U(null), uTexel: U(new THREE.Vector2()) }),
      comp: mat(COMP_FRAG, {
        tColor: U(null), tDepth: U(null), tAO: U(null), uAOTexel: U(new THREE.Vector2()), uAOOn: U(1), uAOStr: U(0.9),
        uProjInv: U(new THREE.Matrix4()), uFocus: U(17), uF0: U(1.5), uF1: U(5), uMaxCoC: U(6),
      }),
      dof: mat(DOF_FRAG, { tSrc: U(null), uStep: U(new THREE.Vector2()), uMaxCoC: U(6) }, { DOF_TAPS: 6 }),
      down: mat(BLOOM_DOWN_FRAG, { tSrc: U(null), uTexel: U(new THREE.Vector2()), uPre: U(0), uThreshold: U(1.6), uKnee: U(0.8) }),
      blur: mat(BLOOM_BLUR_FRAG, { tSrc: U(null), uStep: U(new THREE.Vector2()) }),
      fin: mat(FINAL_FRAG, {
        tColor: U(null), tBloom: U(null), uBloom: U(0.06), uVig: U(0.28), uGrain: U(0.022), uTime: U(0),
        uSat: U(1.06), uContrast: U(0.06), uRes: U(new THREE.Vector2()),
      }, null, { toneMapped: true }),
    };
    let RT = null, cfg = null;
    const half = (v, k) => Math.max(1, Math.round(v / k));
    const mkRT = (w, h, o) => new THREE.WebGLRenderTarget(w, h, Object.assign({
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, stencilBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    }, o || {}));
    function freeRT() {
      if (!RT) return;
      if (RT.scene.depthTexture) RT.scene.depthTexture.dispose();
      [RT.scene, RT.ao, RT.aoB, RT.a, RT.b, ...RT.bloom].forEach((t) => t.dispose());
      RT = null;
    }
    function setSize(w, h, tier) {
      if (RT && RT.w === w && RT.h === h && cfg === tier) return;
      freeRT();
      if (!cfg || cfg.aoSteps !== tier.aoSteps) { M.ao.defines.AO_STEPS = tier.aoSteps; M.ao.needsUpdate = true; }
      if (!cfg || cfg.dofTaps !== tier.dofTaps) { M.dof.defines.DOF_TAPS = tier.dofTaps; M.dof.needsUpdate = true; }
      cfg = tier;
      const samples = Math.min(tier.msaa, renderer.capabilities.maxSamples || 0);
      const scene = mkRT(w, h, { depthBuffer: true, samples });
      scene.depthTexture = new THREE.DepthTexture(w, h);
      scene.depthTexture.type = THREE.FloatType;
      const bloom = tier.bloom ? [mkRT(half(w, 2), half(h, 2)), mkRT(half(w, 4), half(h, 4)), mkRT(half(w, 4), half(h, 4))] : [];
      RT = { w, h, scene, ao: mkRT(half(w, 2), half(h, 2)), aoB: mkRT(half(w, 2), half(h, 2)), a: mkRT(w, h), b: mkRT(w, h), bloom };
    }
    const run = (m, target) => { quad.material = m; renderer.setRenderTarget(target); renderer.render(quad, fsCam); };
    function render(scene, cam, o) {
      if (!RT) return;
      renderer.setRenderTarget(RT.scene);
      renderer.clear(true, true, false);
      renderer.render(scene, cam);
      const dT = RT.scene.depthTexture, w = RT.w, h = RT.h;
      const aoOn = cfg.ao && o.ao;
      if (aoOn) {
        const u = M.ao.uniforms;
        u.tDepth.value = dT; u.uTexel.value.set(1 / w, 1 / h);
        u.uProj.value.copy(cam.projectionMatrix); u.uProjInv.value.copy(cam.projectionMatrixInverse);
        u.uRadius.value = o.aoRadius;
        run(M.ao, RT.ao);
        M.aoBlur.uniforms.tAO.value = RT.ao.texture; M.aoBlur.uniforms.uTexel.value.set(1 / RT.ao.width, 1 / RT.ao.height);
        run(M.aoBlur, RT.aoB);
      }
      const cu = M.comp.uniforms;
      cu.tColor.value = RT.scene.texture; cu.tDepth.value = dT; cu.tAO.value = RT.aoB.texture;
      cu.uAOTexel.value.set(1 / RT.aoB.width, 1 / RT.aoB.height); cu.uAOOn.value = aoOn ? 1 : 0; cu.uAOStr.value = o.aoStrength;
      cu.uProjInv.value.copy(cam.projectionMatrixInverse);
      cu.uFocus.value = o.focus; cu.uF0.value = o.f0; cu.uF1.value = o.f1; cu.uMaxCoC.value = o.maxCoC;
      run(M.comp, RT.a);
      if (o.maxCoC >= 0.75) {
        const du = M.dof.uniforms;
        du.uMaxCoC.value = o.maxCoC;
        du.tSrc.value = RT.a.texture; du.uStep.value.set(1 / w, 0); run(M.dof, RT.b);
        du.tSrc.value = RT.b.texture; du.uStep.value.set(0, 1 / h); run(M.dof, RT.a);
      }
      // bloom: thresholded half-res downsample (Karis average), quarter res, then a wide separable gaussian.
      // Four small passes; on tile-based GPUs every extra pass costs more than its pixels.
      const bl = RT.bloom;
      let bloomTex = null;
      if (bl.length && o.bloom > 0) {
        const dn = M.down.uniforms, bu = M.blur.uniforms;
        dn.uThreshold.value = o.threshold;
        dn.tSrc.value = RT.a.texture; dn.uTexel.value.set(1 / w, 1 / h); dn.uPre.value = 1; run(M.down, bl[0]);
        dn.tSrc.value = bl[0].texture; dn.uTexel.value.set(1 / bl[0].width, 1 / bl[0].height); dn.uPre.value = 0; run(M.down, bl[1]);
        bu.tSrc.value = bl[1].texture; bu.uStep.value.set(1.6 / bl[1].width, 0); run(M.blur, bl[2]);
        bu.tSrc.value = bl[2].texture; bu.uStep.value.set(0, 1.6 / bl[1].height); run(M.blur, bl[1]);
        bloomTex = bl[1].texture;
      }
      const fu = M.fin.uniforms;
      fu.tColor.value = RT.a.texture; fu.tBloom.value = bloomTex || RT.a.texture; fu.uBloom.value = bloomTex ? o.bloom : 0;
      fu.uTime.value = o.time; fu.uGrain.value = o.grain; fu.uRes.value.set(w, h);
      run(M.fin, null);
    }
    // compile every pass ahead of the first frame, one per chunk, with the target state it renders with
    async function compile(step, waitCompile) {
      const order = [['ao', RT.ao], ['aoBlur', RT.aoB], ['comp', RT.a], ['dof', RT.b], ['down', RT.bloom[0] || RT.a], ['blur', RT.bloom[1] || RT.a], ['fin', null]];
      for (const [k, target] of order) {
        quad.material = M[k];
        renderer.setRenderTarget(target);
        await waitCompile(renderer.compileAsync(quad, fsCam));
        await step();
      }
      renderer.setRenderTarget(null);
    }
    return { setSize, render, compile, sceneTarget: () => (RT ? RT.scene : null), dispose: freeRT };
  }

  function buildScene(canvas, renderer, a, plan) {
    let shaderFailed = false;
    renderer.debug.onShaderError = (g, prog, vs, fs) => {
      shaderFailed = true;
      console.warn(LOG, 'shader error', g.getProgramInfoLog(prog), g.getShaderInfoLog(vs), g.getShaderInfoLog(fs));
    };
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.78;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.autoClear = false;
    const disposables = [];
    const keep = (o) => { disposables.push(o); return o; };
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    canvas.className = 'fx3d-stage';
    canvas.setAttribute('data-engine', 'three.js r' + THREE.REVISION);
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.style.cursor = 'default';

    const scene = new THREE.Scene();
    const HAZE = new THREE.Color().setRGB(0.52, 0.6, 0.68);
    renderer.setClearColor(HAZE, 1);
    scene.fog = new THREE.Fog(HAZE.clone(), 21, 46);
    // sun from the left, 44 degrees up, so shadows fall towards the camera's right; the HDRI is turned to match
    const sunDir = new THREE.Vector3(-4.6, 0, 2.8).normalize().multiplyScalar(Math.cos(0.76)).setY(Math.sin(0.76));
    scene.environmentRotation.set(0, HDR_SUN_AZ - Math.atan2(sunDir.z, sunDir.x), 0);
    scene.environmentIntensity = 1;
    const hemi = new THREE.HemisphereLight(0xbcd2ec, 0x5a5650, 1.6);   // stands in until the HDRI arrives
    scene.add(hemi);
    const key = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.97, 0.9), HDR_SUN_E);
    key.target.position.set(0.2, 0, -0.3);
    key.position.copy(sunDir).multiplyScalar(14).add(key.target.position);
    key.castShadow = true;
    const sc = key.shadow.camera;
    sc.left = -5.2; sc.right = 5.2; sc.top = 4.6; sc.bottom = -4.6; sc.near = 3; sc.far = 26;
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.012; key.shadow.radius = 2.4;
    const ms = tierNow().shadow;
    key.shadow.mapSize.set(ms, ms);
    scene.add(key, key.target);

    const world = new THREE.Group();
    scene.add(world);

    // textures (a flat placeholder where a file failed to load)
    const white = keep(new THREE.DataTexture(new Uint8Array([188, 188, 188, 255]), 1, 1));
    white.needsUpdate = true;
    const U = (v) => ({ value: v });
    const gU = {
      uLayout: U(null), uGrass: U(white), uDetail: U(white), uGR: U(new THREE.Vector4(GR.x0, GR.z0, GR.x1, GR.z1)),
      uParkTint: U(new THREE.Vector3(0.105, 0.16, 0.05)), uDetailMean: U(188 / 255),
    };
    const bU = { uStorey: U(STOREY), uNone: U(new THREE.Vector3(...RAMP_LIN[0])), uConc: U(white), uConcMean: U(188 / 255) };

    const uploads = [];                                 // uploaded one per chunk in prepare()
    const mkTex = (src, srgb, repeat) => {
      const t = keep(new THREE.Texture(src.image));
      t.flipY = src.flipY;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = aniso; t.needsUpdate = true;
      uploads.push(t);
      return t;
    };
    if (a.concreteGL) {
      const t = mkTex(a.concreteGL, false, true);
      bU.uConc.value = t; gU.uDetail.value = t; bU.uConcMean.value = 184.5 / 255; gU.uDetailMean.value = 184.5 / 255;
    }
    if (a.grassGL) {
      gU.uGrass.value = mkTex(a.grassGL, true, true);
      // lawn outside the painted plan: the tile's mean (linear 0.124, 0.159, 0.034) mapped to the painted lawn
      const tgt = C3([92, 112, 62]);
      gU.uParkTint.value.set(tgt.r / 0.1243, tgt.g / 0.1592, tgt.b / 0.0342);
    }

    // ground: one large plane; painted plan inside GR, lawn outside
    const gtex = mkTex(plan, true, false);
    gU.uLayout.value = gtex;
    const ggeo = keep(new THREE.PlaneGeometry(90, 90));
    ggeo.rotateX(-Math.PI / 2);
    const gmat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.93, metalness: 0 }));
    gmat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, gU);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vGW;').replace('#include <begin_vertex>', GR_VERT);
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + GR_FRAG_PARS).replace('#include <map_fragment>', GR_FRAG_MAP);
    };
    gmat.customProgramCacheKey = () => 'fxpr-frag-ground';
    const ground = new THREE.Mesh(ggeo, gmat);
    ground.receiveShadow = true;
    world.add(ground);

    // buildings: one instanced mesh, deformed and detailed in the shader
    const bgeo = keep(buildingGeometry(THREE));
    const ib = new THREE.InstancedInterleavedBuffer(iArr, 12, 1);
    ib.setUsage(THREE.DynamicDrawUsage);
    bgeo.setAttribute('aSway', new THREE.InterleavedBufferAttribute(ib, 4, 0));
    bgeo.setAttribute('aInfo', new THREE.InterleavedBufferAttribute(ib, 4, 4));
    bgeo.setAttribute('aCol', new THREE.InterleavedBufferAttribute(ib, 3, 8));
    const bmat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0 }));
    bmat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, bU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + B_VERT_PARS)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + DEFORM +
          'vMet = vec3(tp.x * iS.x, tp.y * iS.y, tp.z * iS.z); vObjN = normal; vIS = iS; vCol = aCol; vInfo = aInfo.yzw; vPart = aPart;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + B_FRAG_PARS)
        .replace('#include <color_fragment>', B_FRAG_COLOR)
        .replace('#include <roughnessmap_fragment>', B_FRAG_ROUGH)
        .replace('#include <metalnessmap_fragment>', B_FRAG_METAL)
        .replace('#include <normal_fragment_maps>', B_FRAG_NORMAL)
        .replace('#include <emissivemap_fragment>', B_FRAG_EMIS);
    };
    bmat.customProgramCacheKey = () => 'fxpr-frag-bld';
    const bdepth = keep(new THREE.MeshDepthMaterial());
    bdepth.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aSway;\nattribute vec4 aInfo;\nattribute vec3 aOff;\nattribute float aPart;\n')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + DEFORM);
    };
    bdepth.customProgramCacheKey = () => 'fxpr-frag-bld-depth';
    const mesh = new THREE.InstancedMesh(bgeo, bmat, N);
    const m4 = new THREE.Matrix4();
    B.forEach((b, i) => { m4.makeScale(b.w, b.h, b.d); m4.setPosition(b.x, 0, b.z); mesh.setMatrixAt(i, m4); });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.customDepthMaterial = bdepth;
    mesh.frustumCulled = false;
    world.add(mesh);

    // trees
    const T = PLAN.trees, NT = T.length;
    const crownGeo = keep(crownGeometry(THREE));
    const trunkGeo = keep(new THREE.CylinderGeometry(0.1, 0.16, 1, 5, 1, true));
    trunkGeo.translate(0, 0.5, 0);
    const tmat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88, metalness: 0 }));
    tmat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vTL;').replace('#include <begin_vertex>', T_VERT);
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + T_FRAG_PARS)
        .replace('#include <color_fragment>', T_FRAG_COLOR).replace('#include <normal_fragment_maps>', T_FRAG_NORMAL);
    };
    tmat.customProgramCacheKey = () => 'fxpr-frag-tree';
    const crowns = new THREE.InstancedMesh(crownGeo, tmat, NT);
    const trunks = new THREE.InstancedMesh(trunkGeo, keep(new THREE.MeshStandardMaterial({ color: 0x4a3b2c, roughness: 0.9 })), NT);
    const tr = mulberry32(31), tc = new THREE.Color(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();
    T.forEach(([x, z, rr, th], i) => {
      e3.set(0, tr() * TAU, 0); q4.setFromEuler(e3);
      m4.compose(v3.set(x, th + rr * 0.75, z), q4, s3.set(rr, rr * (1.0 + 0.25 * tr()), rr));
      crowns.setMatrixAt(i, m4);
      m4.compose(v3.set(x, 0, z), q4, s3.set(rr * 0.22, th + rr * 0.5, rr * 0.22));
      trunks.setMatrixAt(i, m4);
      tc.setRGB(0.055 + 0.04 * tr(), 0.11 + 0.06 * tr(), 0.03 + 0.025 * tr());
      crowns.setColorAt(i, tc);
    });
    crowns.instanceMatrix.needsUpdate = true; trunks.instanceMatrix.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    crowns.castShadow = true; crowns.receiveShadow = true; trunks.castShadow = true;
    crowns.frustumCulled = false; trunks.frustumCulled = false;
    world.add(crowns, trunks);

    // cars
    const CR = PLAN.cars, NC = CR.length;
    const carGeo = keep(carGeometry(THREE));
    const cmat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3, metalness: 0.15 }));
    cmat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aGlass;\nvarying vec3 vCL;\nvarying float vCG;').replace('#include <begin_vertex>', C_VERT);
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + C_FRAG_PARS)
        .replace('#include <color_fragment>', C_FRAG_COLOR).replace('#include <roughnessmap_fragment>', C_FRAG_ROUGH)
        .replace('#include <metalnessmap_fragment>', C_FRAG_METAL);
    };
    cmat.customProgramCacheKey = () => 'fxpr-frag-car';
    const cars = new THREE.InstancedMesh(carGeo, cmat, NC);
    CR.forEach(([x, z, a, ci, ls], i) => {
      e3.set(0, a, 0); q4.setFromEuler(e3);
      m4.compose(v3.set(x, 0, z), q4, s3.set(ls, 1, 1));
      cars.setMatrixAt(i, m4);
      cars.setColorAt(i, C3(CAR_RGB[ci]));
    });
    cars.instanceMatrix.needsUpdate = true;
    if (cars.instanceColor) cars.instanceColor.needsUpdate = true;
    cars.castShadow = true; cars.receiveShadow = true; cars.frustumCulled = false;
    world.add(cars);

    // highlight: a glowing outline on the ground around the selected (and the hovered) building
    const rtex = keep(new THREE.CanvasTexture(ringCv));
    uploads.push(rtex);
    const ringMat = (op) => {
      const m = keep(new THREE.MeshBasicMaterial({ map: rtex, color: 0xffffff, transparent: true, opacity: op, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      m.toneMapped = false;
      return m;
    };
    const rgeo = keep(new THREE.PlaneGeometry(1, 1));
    rgeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(rgeo, ringMat(0.95));
    const hring = new THREE.Mesh(rgeo, ringMat(0));
    ring.renderOrder = hring.renderOrder = 2;
    world.add(ring, hring);

    let post = null;
    try { post = makePost(renderer, keep); } catch (err) { console.warn(LOG, 'post-processing unavailable; rendering directly.', err); post = null; }
    let envRT = null;
    // Resolves when the program is ready, or gives up waiting (the first frame then finishes the job).
    const waitCompile = (p) => new Promise((resolve, reject) => {
      const t0 = performance.now();
      let settled = false;
      p.then(() => { settled = true; resolve(); }, () => { settled = true; resolve(); });
      (function watch() {
        if (settled) return;
        if (dead || renderer.getContext().isContextLost()) { settled = true; reject(ABORT); return; }
        if (performance.now() - t0 > 8000) { settled = true; resolve(); return; }
        setTimeout(watch, 50);
      })();
    });
    async function prepare(step) {
      // environment: HDR parse, then PMREM (its shaders first, then the convolution)
      const hd = parseHDR(THREE, HDRLoader, a.hdrBuf);
      await step();
      if (hd) {
        try {
          const pm = new THREE.PMREMGenerator(renderer);
          pm.compileEquirectangularShader();
          await step();
          const tex = new THREE.DataTexture(hd.data, hd.width, hd.height, THREE.RGBAFormat, hd.type);
          tex.colorSpace = THREE.LinearSRGBColorSpace;
          tex.minFilter = tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = false; tex.flipY = true; tex.needsUpdate = true;
          envRT = pm.fromEquirectangular(tex);
          pm.dispose();
          tex.dispose();
          scene.environment = envRT.texture;
          hemi.visible = false;
        } catch (err) { if (err === ABORT) throw err; console.warn(LOG, 'environment map failed', err); }
        await step();
      }
      // texture uploads, one per chunk
      for (const t of uploads) { renderer.initTexture(t); await step(); }
      // scene shaders compile in parallel off the main thread, one object per chunk, against the target
      // they render into and with the scene's lights, fog and environment
      for (const obj of [ground, mesh, crowns, trunks, cars, ring]) {
        renderer.setRenderTarget(post ? post.sceneTarget() : null);
        await waitCompile(renderer.compileAsync(obj, camera, scene));
        renderer.setRenderTarget(null);
        await step();
      }
      if (post) await post.compile(step, waitCompile);
      // first frame in two parts: the scene pass (shadow map, depth programs, multisampled target), then
      // the post chain (its targets are allocated on first use)
      renderer.setRenderTarget(post ? post.sceneTarget() : null);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      await step();
      draw(camera, 0);
      await step();
      await gpuIdle(renderer);
      await step();
    }

    const onLost = (e) => {
      e.preventDefault();
      if (releasing || dead) return;
      console.warn(LOG, 'WebGL context lost; releasing it.');
      const now = performance.now();
      lossTimes = lossTimes.filter((t) => now - t < 30000);
      lossTimes.push(now);
      setTimeout(() => {
        if (dead) return;
        releaseGL(false);
        if (lossTimes.length >= 3) { fallback(el); return; }
        if (near && !VID) ensureGL();                 // with a video: back to it until the next touch
      }, 0);
    };
    canvas.addEventListener('webglcontextlost', onLost);

    const focusV = new THREE.Vector3();
    const params = { ao: true, aoRadius: 0.26, aoStrength: 1.0, focus: 17, f0: 2.0, f1: 3.9, maxCoC: 6, bloom: 0.16, threshold: 1.4, grain: 0.022, time: 0 };
    function draw(cam, time) {
      if (post) {
        focusV.copy(TARGET).applyMatrix4(cam.matrixWorldInverse);
        params.focus = -focusV.z;
        params.maxCoC = eff.dof ? 6 * clamp(W / 600, 0.6, 1.15) * dpr * dprScale : 0;   // same look at every card size
        params.time = rm ? 0 : time;
        params.grain = CAP ? 0 : tierName === 'low' ? 0.018 : 0.022;
        params.ao = eff.ao;
        params.bloom = eff.bloom ? 0.16 : 0;
        post.render(scene, cam, params);
      } else {
        renderer.setRenderTarget(null);
        renderer.clear();
        renderer.render(scene, cam);
      }
    }

    return {
      renderer, canvas, scene, world, mesh, ib, key, ring, hring, post, draw, prepare,
      get failed() { return shaderFailed; },
      setTier(t) {
        if (key.shadow.mapSize.x !== t.shadow) {
          key.shadow.mapSize.set(t.shadow, t.shadow);
          if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
        }
      },
      dispose() {
        canvas.removeEventListener('webglcontextlost', onLost);
        if (post) post.dispose();
        if (envRT) envRT.dispose();
        disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
        if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
        try { renderer.dispose(); } catch (e) { /* ignore */ }
        try { renderer.forceContextLoss(); } catch (e) { /* ignore */ }
        canvas.remove();
      },
    };
  }

  const bufSize = new THREE.Vector2();
  function sizeGL(g = gl) {
    if (!g || !W) return;
    const tier = tierNow();
    g.renderer.setPixelRatio(dpr * dprScale);
    g.renderer.setSize(W, H, false);
    g.setTier(tier);
    if (g.post) {
      g.renderer.getDrawingBufferSize(bufSize);
      g.post.setSize(bufSize.x, bufSize.y, tier);
    }
  }

  // Builds the WebGL layer without long main-thread tasks: assets and the street plan are prepared off
  // the main thread first, then the build waits for this figure's turn in the shared scheduler.
  async function ensureGL() {
    if (gl || dead || building) return;
    building = true;
    let done = null, g = null;
    try {
      const a = await loadAssets();
      if (dead || !inFar) return;
      const plan = await groundPlan(tierNow().ground, a);
      if (dead || !inFar) return;
      done = await slot(el);
      if (dead || !inFar || gl) return;
      g = await buildGL(a, plan);
      if (g.failed) { g.dispose(); g = null; console.warn(LOG, 'shaders failed; no live figure.'); fallback(el); return; }
      // the warm-up frame (shadow pass and every post pass) ran off-page inside buildGL; now swap the
      // canvas in for the poster and draw the first frame in the same task
      gl = g;
      if (VID) g.canvas.classList.add('fx-live');      // hidden over the video until goLive()
      el.insertBefore(g.canvas, VID ? vid.nextSibling : poster.nextSibling);
      sizeGL();
      updateCanvasLabel(true);
      if (VID) { if (wantLive) goLive(); }
      else { renderNow(); poster.style.visibility = 'hidden'; kick(); }
      // hold the scheduler slot until the GPU has finished the warm-up and this first frame
      await gpuIdle(g.renderer);
      if (CAP && !dead) el.dataset.capLive = '1';
    } catch (err) {
      if (err === ABORT) return;
      console.warn(LOG, 'could not create the WebGL figure.', err);
      gl = null;
      fallback(el);
    } finally {
      building = false;
      if (done) done();
    }
  }

  function releaseGL(snapshot) {
    if (!gl) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (snapshot && W && !VID) {
      try {
        renderNow();
        poster.width = gl.canvas.width; poster.height = gl.canvas.height;
        pctx.drawImage(gl.canvas, 0, 0);
        posterValid = true;
      } catch (err) { /* keep the previous still */ }
    }
    releasing = true;
    const g = gl; gl = null;
    if (document.activeElement === g.canvas) el.focus && el.focus();
    g.dispose();
    releasing = false;
    if (!VID) poster.style.visibility = posterValid ? 'visible' : 'hidden';
    hov = -1; hovA = 0;
    if (VID) backToVideo();
  }

  /* HUD layout */
  function layoutHUD() {
    wide = W >= 470;
    const showHint = W >= 400;
    hint.style.display = showHint ? '' : 'none';
    hint.textContent = W >= 520 ? 'Slide the intensity, or run an earthquake' : 'Slide the intensity';
    lab.style.display = W >= 640 ? '' : 'none';
    const pad = wide ? 12 : 8;
    SX = pad; SY = showHint ? 38 : pad; SW = W - 2 * pad;
    SH = wide ? clamp(Math.round(H * 0.27), 96, 150) : clamp(Math.round(H * 0.31), 72, 96);
    sdpr = Math.min(2, window.devicePixelRatio || 1);
    strip.width = Math.max(1, Math.round(SW * sdpr)); strip.height = Math.max(1, Math.round(SH * sdpr));
    Object.assign(strip.style, { left: SX + 'px', top: SY + 'px', width: SW + 'px', height: SH + 'px', borderRadius: (wide ? 12 : 10) + 'px' });
    const LW = wide ? clamp(Math.round(SW * 0.31), 148, 200) : clamp(Math.round(SW * 0.37), 110, 150);
    HL.x0 = wide ? 32 : 18; HL.x1 = SW - LW - (wide ? 16 : 10);
    HL.y0 = wide ? 13 : 9; HL.y1 = SH - (wide ? 22 : 17);
    HL.lx0 = SW - LW; HL.lx1 = SW - (wide ? 12 : 8);
    HL.capY = wide ? 15 : 11;
    HL.ry0 = wide ? 25 : 18;
    HL.rowH = Math.min(wide ? 19 : 13.5, (SH - HL.ry0 - (wide ? 8 : 5)) / 5);
    HL.font = wide ? FONT : FONT_S; HL.cap = wide ? FONT_CAP : FONT_CAP_S;
    const pw = HL.x1 - HL.x0, ph = HL.y1 - HL.y0;
    for (let i = 0; i <= NSAMP; i++) {
      const im = (i / NSAMP) * I_MAX;
      CXp[i] = HL.x0 + (i / NSAMP) * pw;
      for (let k = 0; k < 4; k++) CYp[k][i] = HL.y1 - frag(im, MEDIAN[k]) * ph;
    }
    pill.style.fontSize = wide ? '12px' : '11px';
    stripDirty = true;
  }

  /* fragility strip: curves, the marker, building counts */
  function drawStrip() {
    stripDirty = false; lastStripI = I_disp;
    const c = sctx, w = SW, h = SH, L = HL;
    c.setTransform(sdpr, 0, 0, sdpr, 0, 0);
    c.clearRect(0, 0, w, h);
    rrect(c, 0.5, 0.5, w - 1, h - 1, wide ? 12 : 10);
    c.fillStyle = 'rgba(6,14,22,0.74)'; c.fill();
    c.strokeStyle = P.line; c.lineWidth = 1; c.stroke();
    const { x0, x1, y0, y1 } = L, pw = x1 - x0, ph = y1 - y0;
    const X = (v) => x0 + (v / I_MAX) * pw, Y = (p) => y1 - p * ph;
    const hair = (v) => (Math.round(v * sdpr - 0.5) + 0.5) / sdpr;
    const ticks = wide ? [0, 0.4, 0.8, 1.2, 1.6] : [0, 0.8, 1.6];
    c.beginPath();
    for (const p of [0.5, 1]) { const y = hair(Y(p)); c.moveTo(x0, y); c.lineTo(x1, y); }
    for (const v of [0.4, 0.8, 1.2, 1.6]) { const x = hair(X(v)); c.moveTo(x, y0); c.lineTo(x, y1); }
    c.strokeStyle = css(P.ink, 0.08); c.lineWidth = 1 / sdpr; c.stroke();
    c.beginPath();
    c.moveTo(hair(x0), y0 - 3); c.lineTo(hair(x0), hair(y1)); c.lineTo(x1 + 3, hair(y1));
    c.strokeStyle = css(P.ink, 0.32); c.lineWidth = 1; c.stroke();
    c.font = L.font; c.fillStyle = css(P.muted);
    c.textBaseline = 'top';
    for (const v of ticks) {
      const s = v === 0 ? '0' : v === I_MAX ? v.toFixed(1) + ' g' : v.toFixed(1);
      c.textAlign = v === 0 ? 'center' : v === I_MAX ? 'right' : 'center';
      c.fillText(s, v === I_MAX ? x1 + 4 : X(v), y1 + (wide ? 6 : 4));
    }
    c.textAlign = 'right'; c.textBaseline = 'middle';
    c.fillText('1', x0 - (wide ? 7 : 5), Y(1) + 1);
    if (wide) c.fillText('.5', x0 - 7, Y(0.5) + 1);
    c.fillText('0', x0 - (wide ? 7 : 5), Y(0) - 1);
    if (wide) { c.textAlign = 'left'; c.font = L.cap; c.fillText('P(\u2265 state)', x0 + 6, y0 + 7); c.font = L.font; }

    if (reveal > 0) {
      c.save();
      if (reveal < 1) { c.beginPath(); c.rect(x0 - 4, 0, pw * reveal + 4, h); c.clip(); }
      for (let k = 0; k < 4; k++) {
        const a = CYp[k], b = k < 3 ? CYp[k + 1] : null;
        c.beginPath();
        c.moveTo(CXp[0], a[0]);
        for (let i = 1; i <= NSAMP; i++) c.lineTo(CXp[i], a[i]);
        if (b) for (let i = NSAMP; i >= 0; i--) c.lineTo(CXp[i], b[i]);
        else { c.lineTo(x1, y1); c.lineTo(x0, y1); }
        c.closePath();
        c.fillStyle = css(RAMP[k + 1], 0.08); c.fill();
      }
      c.lineCap = 'round'; c.lineJoin = 'round';
      for (let pass = 0; pass < 2; pass++) {
        c.lineWidth = pass ? (wide ? 2 : 1.6) : (wide ? 6 : 4.5);
        for (let k = 3; k >= 0; k--) {
          const a = CYp[k];
          c.beginPath(); c.moveTo(CXp[0], a[0]);
          for (let i = 1; i <= NSAMP; i++) c.lineTo(CXp[i], a[i]);
          c.strokeStyle = css(RAMP[k + 1], pass ? 1 : 0.16); c.stroke();
        }
      }
      c.restore();
    }

    const mA = smooth(0.15, 0.6, reveal);
    if (mA > 0) {
      c.globalAlpha = mA;
      const mx = X(clamp(I_disp, 0, I_MAX));
      const glowW = wide ? 30 : 22;
      const gg = c.createLinearGradient(mx - glowW / 2, 0, mx + glowW / 2, 0);
      gg.addColorStop(0, css(P.acc, 0)); gg.addColorStop(0.5, css(P.acc, 0.16)); gg.addColorStop(1, css(P.acc, 0));
      c.fillStyle = gg; c.fillRect(mx - glowW / 2, y0 - 4, glowW, ph + 4);
      const cw = wide ? 4.5 : 3.5;
      let prev = 1;
      for (let k = 0; k <= 4; k++) {
        const p = k < 4 ? Pk[k] : 0;
        let ya = Y(prev), yb = Y(p);
        prev = p;
        if (yb - ya < 0.5) continue;
        if (yb - ya > 3) { ya += 0.75; yb -= 0.75; }
        c.fillStyle = k === 0 ? css(RAMP[0], 0.55) : RAMP_CSS[k];
        c.fillRect(mx - cw / 2, ya, cw, yb - ya);
      }
      const r1 = wide ? 4 : 3.2, r0 = wide ? 1.6 : 1.2;
      for (let k = 3; k >= 0; k--) {
        const y = Y(Pk[k]);
        c.beginPath(); c.arc(mx, y, r1, 0, TAU); c.fillStyle = RAMP_CSS[k + 1]; c.fill();
        c.beginPath(); c.arc(mx, y, r0, 0, TAU); c.fillStyle = '#fff'; c.fill();
      }
      c.beginPath(); c.arc(mx, y1, wide ? 7 : 6, 0, TAU); c.fillStyle = css(P.ink, 0.12); c.fill();
      c.beginPath(); c.arc(mx, y1, wide ? 4.5 : 3.8, 0, TAU); c.fillStyle = css(P.acc); c.fill();
      c.globalAlpha = 1;
    }

    const la = smooth(0.3, 0.9, reveal);
    if (la > 0) {
      c.globalAlpha = la;
      const lx = L.lx0, lr = L.lx1, rh = L.rowH;
      c.font = L.cap; c.fillStyle = css(P.muted); c.textAlign = 'left'; c.textBaseline = 'middle';
      c.fillText('Illustrative model', lx, L.capY);
      let top = 0;
      for (let k = 1; k < 5; k++) if (counts[k] > counts[top]) top = k;
      c.font = L.font;
      for (let k = 0; k < 5; k++) {
        const yc = L.ry0 + (k + 0.5) * rh;
        c.beginPath(); c.arc(lx + 6, yc, wide ? 3.4 : 2.8, 0, TAU); c.fillStyle = RAMP_CSS[k]; c.fill();
        c.textAlign = 'left';
        c.fillStyle = k === top ? css(P.ink) : css(P.muted);
        c.fillText(STATES[k], lx + (wide ? 15 : 13), yc + 0.5);
        c.textAlign = 'right';
        c.fillStyle = counts[k] ? css(P.ink) : css(P.muted, 0.7);
        c.fillText(String(counts[k]), lr, yc + 0.5);
      }
      c.globalAlpha = 1;
    }
  }

  /* resize */
  function resize() {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    W = w; H = h;
    tierName = W < 560 || (coarseMQ && coarseMQ.matches) ? 'low' : 'high';
    dpr = CAP_TIER ? CAP_TIER.dpr : Math.min(TIERS[tierName].dpr, window.devicePixelRatio || 1);
    layoutHUD();
    frameCamera();
    sizeGL();
    roText = ''; btnText = ''; tagState = -2;
    renderNow();
  }

  /* model */
  function updateModel(animate) {
    for (let k = 0; k < 4; k++) Pk[k] = frag(I_disp, MEDIAN[k]);
    counts.fill(0);
    let changed = false;
    for (let i = 0; i < N; i++) {
      const r = B[i].rank;
      let s = 0;
      for (let k = 0; k < 4; k++) if (r < Pk[k]) s++;
      if (s !== ds[i]) {
        if (animate && ds[i] >= 0 && s > ds[i]) pulse[i] = 0;
        ds[i] = s; changed = true;
      }
      counts[s]++;
    }
    if (changed || I_disp !== lastStripI) stripDirty = true;
    return changed;
  }

  function startQuake(intro) {
    if (!intro && I_user < 0.1) { I_user = I_START; range.value = I_user.toFixed(2); }
    evSeed++;
    ev = Object.assign(makeRecord(intro ? 3 : 40 + evSeed * 7), { t: 0, pkNow: 0, done: false });
    autoQuake = false;
    kick();
  }
  function endQuake() { ev = null; I_disp = I_user; range.value = I_user.toFixed(2); }

  function substep(h) {
    let gx = 0, gz = 0;
    if (ev) {
      ev.t += h;
      const fi = ev.t * EV_RATE, i = fi | 0;
      if (i >= ev.N - 1) { ev.done = true; ev.pkNow = 1; }
      else {
        const f = fi - i;
        gx = ev.ax[i] + (ev.ax[i + 1] - ev.ax[i]) * f;
        gz = ev.az[i] + (ev.az[i + 1] - ev.az[i]) * f;
        ev.pkNow = Math.max(ev.pkNow, ev.pk[i]);
      }
      gx *= I_user * G; gz *= I_user * G;
    } else if (I_disp > 0) {
      let sx = 0, sz = 0;
      for (const c of AMB_C) { sx += c.a * Math.sin(c.w * tPhys + c.p); sz += c.a * Math.sin(c.w * 1.05 * tPhys + c.q); }
      const env = 0.8 + 0.2 * Math.sin(tPhys * 0.41);
      gx = I_disp * G * AMB * sx * env; gz = I_disp * G * AMB * 0.45 * sz * env;
    }
    tPhys += h;
    // the ground plate shakes with an earthquake record only; idle sway moves the buildings alone
    const wb = TAU * 2.2;
    const ab = -wb * wb * xb - 2 * 0.7 * wb * vb - (ev ? gx : 0);
    vb += ab * h; xb += vb * h;
    for (let i = 0; i < N; i++) {
      const w = B[i].w0, c = 2 * ZETA * w, k = w * w;
      let a = -gx - c * vx[i] - k * ux[i]; vx[i] += a * h; ux[i] += vx[i] * h;
      a = -gz - c * vz[i] - k * uz[i]; vz[i] += a * h; uz[i] += vz[i] * h;
    }
  }

  function advance(dt) {
    if (demo) demoStep(dt);
    else if (!introDone && seen) {
      introT += dt;
      let all = true;
      for (let i = 0; i < N; i++) { const v = easeOut(clamp((introT - B[i].delay) / 0.75, 0, 1)); rise[i] = v; if (v < 1) all = false; }
      reveal = easeOut(clamp((introT - 0.25) / 0.9, 0, 1));
      stripDirty = true;
      if (all && reveal >= 1) introDone = true;
    }
    if (autoQuake && !demo && introT > 1.15) startQuake(true);
    if (!rm) {
      physAcc += dt;
      let n = 0;
      while (physAcc >= H_SUB && n < 48) { physAcc -= H_SUB; substep(H_SUB); n++; }
      if (n >= 48) physAcc = 0;
    } else if (ev) {
      ev.t += dt;
      const i = Math.min(ev.N - 1, (ev.t * EV_RATE) | 0);
      ev.pkNow = ev.pk[i];
      if (i >= ev.N - 1) ev.done = true;
    }
    if (ev && !ev.demo) { I_disp = I_user * ev.pkNow; range.value = I_disp.toFixed(2); }
    if (ev && ev.done && !ev.demo) endQuake();
    updateModel(!rm);
    const e = rm ? 1 : 1 - Math.exp(-dt / 0.05), el2 = rm ? 1 : 1 - Math.exp(-dt / 0.35);
    for (let i = 0; i < N; i++) {
      const tc = RAMP_LIN[ds[i]], o = i * 3;
      col[o] += (tc[0] - col[o]) * e; col[o + 1] += (tc[1] - col[o + 1]) * e; col[o + 2] += (tc[2] - col[o + 2]) * e;
      lean[i] += (LEAN[ds[i]] - lean[i]) * el2;
      if (pulse[i] < 1) pulse[i] = rm ? 1 : Math.min(1, pulse[i] + dt / 0.6);
    }
    const hg = hov >= 0 && hov !== sel ? 1 : 0;
    hovA += (hg - hovA) * (1 - Math.exp(-dt / 0.1));
    if (Math.abs(hovA - hg) < 0.01) hovA = hg;
    // parallax holds still over the video and while the live scene fades in over it
    if (!rm && !(VID && (!revealed || performance.now() < parHold))) {
      parX += (parTX - parX) * (1 - Math.exp(-dt / 0.4));
      parY += (parTY - parY) * (1 - Math.exp(-dt / 0.4));
      if (Math.abs(parX - parTX) < 1e-3) parX = parTX;
      if (Math.abs(parY - parTY) < 1e-3) parY = parTY;
    }
    frameClock += dt;
  }

  function busy() {
    if (dead || !gl) return false;
    if (demo) return true;
    if (!introDone && !seen) return false;
    if (!introDone || autoQuake || ev || drag) return true;
    if (!rm && I_disp > 0.004) return true;
    if (!rm && (parX !== parTX || parY !== parTY)) return true;
    if (hovA !== (hov >= 0 && hov !== sel ? 1 : 0)) return true;
    for (let i = 0; i < N; i++) {
      if (pulse[i] < 1 || Math.abs(lean[i] - LEAN[ds[i]]) > 1e-4) return true;
      const tc = RAMP_LIN[ds[i]];
      if (Math.abs(col[i * 3] - tc[0]) + Math.abs(col[i * 3 + 1] - tc[1]) + Math.abs(col[i * 3 + 2] - tc[2]) > 2e-3) return true;
      if (!rm && Math.abs(ux[i]) + Math.abs(uz[i]) > 2e-4) return true;
    }
    return !rm && Math.abs(xb) > 1e-4;
  }

  /* scene update */
  const drawnDrift = (u, b) => { const th = (u / (b.st * H_REAL)) * EXAG; return SAT * Math.tanh(th / SAT) * b.h; };
  function writeInstances() {
    for (let i = 0; i < N; i++) {
      const b = B[i], o = i * 12;
      iArr[o] = rm ? 0 : drawnDrift(ux[i], b);
      iArr[o + 1] = rm ? 0 : drawnDrift(uz[i], b);
      iArr[o + 2] = lean[i] * b.lx * b.h;
      iArr[o + 3] = lean[i] * b.lz * b.h;
      iArr[o + 4] = rise[i];
      iArr[o + 5] = pulse[i];
      iArr[o + 6] = i === sel ? 1 : i === hov ? 0.7 * hovA : 0;
      iArr[o + 7] = b.seed;
      iArr[o + 8] = col[i * 3]; iArr[o + 9] = col[i * 3 + 1]; iArr[o + 10] = col[i * 3 + 2];
    }
    gl.ib.needsUpdate = true;
  }
  function placeRing(ring, i, op) {
    if (i < 0 || op <= 0.001) { ring.visible = false; return; }
    const b = B[i], m = 0.1;
    ring.visible = true;
    ring.position.set(b.x, 0.004, b.z);
    ring.scale.set((b.w + m) * 1.36, 1, (b.d + m) * 1.36);
    ring.material.opacity = op * (0.35 + 0.6 * rise[i]);
    const k = 2.4;                                       // HDR, so the outline blooms in daylight
    ring.material.color.setRGB(col[i * 3] * k, col[i * 3 + 1] * k, col[i * 3 + 2] * k);
  }

  // the tag's anchor: just above the roof of building i as drawn (sway, residual lean, ground shift)
  function tagAnchor(i, out) {
    const b = B[i];
    const sx = rm ? 0 : drawnDrift(ux[i], b), sz = rm ? 0 : drawnDrift(uz[i], b);
    return out.set(b.x + sx + lean[i] * b.lx * b.h + (rm ? 0 : clamp(xb * 0.6, -0.05, 0.05)), b.h + 0.04, b.z + sz + lean[i] * b.lz * b.h);
  }
  function updateTag() {
    if (!W) return;
    const i = hov >= 0 && hovA > 0.5 ? hov : sel;
    tagLabel(i);
    placeTag(tagAnchor(i, tmpV), rise[i]);
  }
  function tagLabel(i) {
    const s = Math.max(0, ds[i]);
    if (s !== tagState || i !== tagSel) {
      tagState = s; tagSel = i;
      const c = RAMP[s];
      ptxt.textContent = (wide ? 'Predicted: ' : '') + TAG_TEXT[s];
      pdot.style.background = css(c);
      pill.style.borderColor = css(c, 0.6);
      tagBelow = null;
      tagW = tag.offsetWidth || 120; tagH = tag.offsetHeight || 24;
      updateCanvasLabel();
    }
  }
  // p: the anchor in world space (overwritten)
  function placeTag(p, riseI) {
    p.project(camera);
    const px = (p.x * 0.5 + 0.5) * W, py = (0.5 - p.y * 0.5) * H;
    const left = px + tagW + 6 > W;
    if (left !== tagBelow) {
      tagBelow = left;
      const c = RAMP[tagState];
      tag.style.flexDirection = left ? 'row-reverse' : 'row';
      stem.style.background = 'linear-gradient(' + (left ? 'to left,' : 'to right,') + css(c, 0.9) + ',' + css(c, 0.25) + ')';
    }
    const cy = clamp(py, SY + SH + 4 + tagH / 2, H - uiHc - 14 - tagH / 2);
    tag.style.transform = 'translate(' + px.toFixed(1) + 'px,' + cy.toFixed(1) + 'px) translate(' + (left ? '-100%' : '0') + ',-50%)';
    const a = riseI < 0.95 ? '0' : '1';
    if (tag.style.opacity !== a) tag.style.opacity = a;
  }

  function updateCanvasLabel(force) {
    if (!gl) return;
    const b = B[sel], s = Math.max(0, ds[sel]);
    const t = 'Illustrative city block of ' + N + ' buildings, coloured by predicted damage state. Highlighted: a ' +
      b.st + '-storey building, ' + SPOKEN[s] + (s ? ' damage' : '') + '. Left and right arrow keys highlight another building.';
    if (force || t !== ariaText) { ariaText = t; gl.canvas.setAttribute('aria-label', t); }
  }

  function updateUI() {
    const v = I_disp.toFixed(2);
    const t = (wide ? 'PGA ' : '') + v + ' g';
    if (t !== roText) { roText = t; ro.textContent = t; }
    const vt = v + ' g peak ground acceleration. Illustrative model: ' +
      Array.from(counts, (n, k) => n + ' ' + SPOKEN[k]).join(', ') + ' of ' + N + ' buildings.';
    if (vt !== valText) { valText = vt; range.setAttribute('aria-valuetext', vt); }
    // over the video the button always offers a fresh earthquake (pressing it starts one)
    const quaking = !!ev && !hudFromVideo();
    const bt = quaking ? 'Stop' : wide ? 'Run earthquake' : 'Quake';
    if (bt !== btnText) {
      btnText = bt;
      btn.textContent = bt;
      btn.className = quaking ? 'fx-btn ghost' : 'fx-btn';
      btn.setAttribute('aria-label', quaking ? 'Stop the earthquake' : 'Run a synthetic earthquake at the selected intensity');
    }
  }

  function renderNow() {
    if (!W || dead) return;
    if (gl) {
      writeInstances();
      placeCamera(AZ0 + parX * 0.05, EL0 - parY * 0.03);
      gl.world.position.x = rm ? 0 : clamp(xb * 0.6, -0.05, 0.05);
      placeRing(gl.ring, sel, 1);
      placeRing(gl.hring, hov !== sel ? hov : -1, hovA * 0.6);
      gl.draw(camera, frameClock);
    }
    if (CAP) return;                                 // the capture holds the 3D render only
    if (hudFromVideo()) { videoHUD(lastVK); return; }
    updateTag();
    if (stripDirty) drawStrip();
    updateUI();
  }

  // Adaptive quality: when the median frame interval over about a second is above 22 ms, step down
  // without rebuilding the context: fewer pixels first, then the costlier effects.
  const STEPS = [
    () => { dprScale = 0.8; },
    () => { dprScale = 0.66; },
    () => { eff.ao = false; eff.shadow = 1024; },
    () => { eff.bloom = false; eff.msaa = 2; },
    () => { eff.dof = false; dprScale = 0.5; },
  ];
  function govern(dtMs) {
    if (perf.steps >= STEPS.length) return;
    if (perf.skip > 0) { perf.skip--; return; }
    if (dtMs > 150) { perf.ts.length = 0; return; }      // a hitch or a background tab, not a trend
    perf.ts.push(dtMs);
    if (perf.ts.length < 60) return;
    perf.ts.sort((a, b) => a - b);
    const med = perf.ts[perf.ts.length >> 1];
    perf.ts.length = 0;
    if (med <= 22) return;
    // no gain from the last step: the frame rate is capped (battery saver, a 30 Hz display), not the GPU
    if (perf.last && med > perf.last * 0.97) { perf.steps = STEPS.length; return; }
    perf.last = med;
    STEPS[perf.steps++]();
    perf.skip = 20;                                       // let the new settings settle first
    console.info(LOG, 'median frame ' + med.toFixed(1) + ' ms; quality step ' + perf.steps + '/' + STEPS.length + '.');
    sizeGL();
  }

  function frameLoop(now) {
    raf = 0;
    if (dead || !gl || (VID && !revealed)) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    // the capture steps exactly one video frame per frame, as the replay in demoSeek() does
    let dt = CAP ? 1 / FPS : lastT ? (now - lastT) / 1000 : 1 / 60;
    if (lastT && !CAP) govern(now - lastT);
    lastT = now;
    dt = clamp(dt, 0, 0.05);
    advance(dt);
    renderNow();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else lastT = 0;
  }
  function kick() {
    if (!raf && !dead && gl && onScreen && docVisible && W && (!VID || revealed)) {
      if (busy()) { lastT = 0; raf = requestAnimationFrame(frameLoop); }
      else renderNow();
    }
  }

  /* ── attract loop (the pre-rendered video, and the live scene until the visitor takes over) ── */
  const demoEv = (t, pkNow) => ({ ax: DEMO_REC.ax, az: DEMO_REC.az, pk: DEMO_REC.pk, N: DEMO_REC.N, t, pkNow, done: false, demo: true });
  // the loop's script for one step: calm, the quake, the hold, the slide back to calm
  function demoStep(dt) {
    demoT += dt;
    if (demoT >= DEMO.period - 1e-6) { demoT = Math.max(0, demoT - DEMO.period); tPhys = 0; }
    const q = demoT - DEMO.quake;
    if (q >= 0 && q < EV_DUR) { if (!ev || !ev.demo) ev = demoEv(q, 0); }
    else if (ev) ev = null;
    I_disp = demoLevel(demoT);
    I_user = ev ? DEMO.I : I_disp;
    if (revealed) range.value = I_disp.toFixed(2);
  }
  function snapState() {
    return {
      ux: ux.slice(), vx: vx.slice(), uz: uz.slice(), vz: vz.slice(), col: col.slice(), lean: lean.slice(), pulse: pulse.slice(),
      xb, vb, tPhys, physAcc, demoT, evT: ev ? ev.t : -1, evPk: ev ? ev.pkNow : 0, evDone: ev ? ev.done : false, I_disp, I_user,
    };
  }
  function loadState(S) {
    ux.set(S.ux); vx.set(S.vx); uz.set(S.uz); vz.set(S.vz); col.set(S.col); lean.set(S.lean); pulse.set(S.pulse);
    xb = S.xb; vb = S.vb; tPhys = S.tPhys; physAcc = S.physAcc; demoT = S.demoT;
    ev = S.evT >= 0 ? Object.assign(demoEv(S.evT, S.evPk), { done: S.evDone }) : null;
    I_disp = S.I_disp; I_user = S.I_user;
    updateModel(false);
    stripDirty = true; tagState = -2;
  }
  // S0: the state the video starts from (one step before its first frame), in the loop's periodic
  // motion; TAGP: where the tag sits on every video frame.
  let S0 = null, TAGP = null;
  function demoPrepare() {
    if (S0) return;
    const keep = demo, keepRM = rm, px = parX, py = parY;
    demo = true; rm = false;
    ux.fill(0); vx.fill(0); uz.fill(0); vz.fill(0); xb = vb = 0; tPhys = 0; physAcc = 0; demoT = 0; ev = null;
    I_disp = I_user = 0; updateModel(false);
    for (let i = 0; i < N; i++) { col.set(RAMP_LIN[ds[i]], i * 3); lean[i] = LEAN[ds[i]]; pulse[i] = 1; }
    // two cycles from rest settle every oscillator into the loop (the slowest decays ~30x per cycle)
    const dt = 1 / FPS;
    for (let n = Math.round((2 * DEMO.period + DEMO.start) * FPS); n > 0; n--) advance(dt);
    S0 = snapState();
    if (VID) {
      TAGP = new Float32Array(DEMO_F * 3);
      for (let k = 0; k < DEMO_F; k++) { advance(dt); tagAnchor(sel, tmpV).toArray(TAGP, k * 3); }
    }
    demo = keep; rm = keepRM; parX = px; parY = py;
  }
  // Put the scene on the video's frame k: the capture saves frame k after k + 1 steps from S0.
  function demoSeek(k) {
    demoPrepare();
    const keepRM = rm;
    rm = false; demo = true;
    loadState(S0);
    const dt = 1 / FPS;
    for (let n = (k % DEMO_F) + 1; n > 0; n--) advance(dt);
    rm = keepRM;
    parX = parY = 0;
  }
  const videoFrame = () => Math.floor(window.FXVideo.time(el) * FPS + 1e-3) % DEMO_F;

  /* ── the video and waking the live scene ───────────── */
  let lastVK = 0, parHold = 0, pendingSel = -1, wakeFrom = null;
  function hudFromVideo() { return VID && demo && !revealed; }
  // The strip, the slider, the readout and the tag read the video's frame k.
  function videoHUD(k) {
    lastVK = k;
    if (!W) return;
    const I = demoLevel((DEMO.start + (k + 1) / FPS) % DEMO.period);
    if (I !== I_disp || ds[sel] < 0) { I_disp = I; I_user = I; updateModel(false); }
    if (stripDirty) drawStrip();
    if (document.activeElement !== range) { const v = I.toFixed(2); if (range.value !== v) range.value = v; }
    updateUI();
    if (TAGP) {
      placeCamera(AZ0, EL0);
      tagLabel(sel);
      placeTag(tmpV.fromArray(TAGP, k * 3), 1);
    } else if (tag.style.opacity !== '0') tag.style.opacity = '0';
  }
  function onVideoFrame(now, meta) {
    if (dead) return;
    vid.requestVideoFrameCallback(onVideoFrame);
    if (hudFromVideo()) videoHUD(Math.round(meta.mediaTime * FPS) % DEMO_F);
  }
  // The live scene starts on the frame the visitor is looking at; a control they took starts from there.
  function syncToVideo(ctl) {
    if (rm) {                                       // reduced motion: the poster's state, held still
      demoSeek(0);
      demo = false; ev = null;
      ux.fill(0); uz.fill(0); vx.fill(0); vz.fill(0); xb = vb = 0;
      I_user = I_disp; advance(0);
      return;
    }
    const shown = range.value;
    demoSeek(videoFrame());
    if (ctl) {
      // the loop stops here: the button starts a fresh quake, the slider and the strip set their own value
      demo = false; ev = null;
      I_user = ctl === btn ? DEMO.I : I_disp;
      range.value = shown;
    }
  }
  function goLive() {
    if (revealed || !gl || dead) return;
    if (demo) demoSeek(videoFrame());               // the build took a while: catch up with the video
    revealed = true;
    if (pendingSel >= 0) { sel = pendingSel; pendingSel = -1; }
    parX = parY = 0; parHold = performance.now() + 600;
    stripBlur(true);
    stripDirty = true; tagState = -2; btnText = '';
    lastT = 0; perf.ts.length = 0; perf.skip = 30;
    renderNow();
    window.FXVideo.reveal(el, gl.canvas);
    kick();
  }
  function backToVideo() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    revealed = false; wantLive = false; warm = false;
    demo = true; ev = null; drag = null; pendingSel = -1;
    sel = CITY.sel; tagState = -2;                  // the building the video's tag follows
    hov = -1; hovA = 0; parX = parY = 0;
    stripBlur(false);
    window.FXVideo.unreveal(el);
    videoHUD(videoFrame());
  }
  // WebGL is not available: the video stays with its strip and tag; the controls go.
  function videoOnly() {
    if (dead || noGL) return;
    noGL = true;
    if (gl) releaseGL(false); else backToVideo();
    [vig, hint, ui].forEach((n) => n.remove());
    strip.style.pointerEvents = 'none';
    el.dataset.fx3d = 'video';
  }
  if (VID) {
    el._fxVideoOnly = videoOnly;
    // which element woke the card (added before FXVideo's own listeners, so these run first)
    const note = (e) => { wakeFrom = e.target; };
    for (const t of ['pointerdown', 'click', 'keydown', 'input']) on(el, t, note, true);
    window.FXVideo.onWake(el, (kind) => {
      if (dead) return;
      if (noGL) { window.FXVideo.unreveal(el); return; }
      if (kind === 'go') {
        if (!wantLive) {
          wantLive = true;
          const t = wakeFrom && wakeFrom.closest ? wakeFrom : null;
          syncToVideo(t && (t === strip || t.closest('.fx-ui')) ? (t.closest('.fx-btn') ? btn : t) : null);
        }
        if (gl) goLive(); else ensureGL();
      } else if (!gl) { warm = true; ensureGL(); }
    });
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) vid.requestVideoFrameCallback(onVideoFrame);
    else {                                          // no frame callbacks: follow currentTime while it plays
      let r = 0;
      const tick = () => { r = 0; if (dead || vid.paused) return; if (hudFromVideo()) videoHUD(videoFrame()); r = requestAnimationFrame(tick); };
      on(vid, 'playing', () => { if (!r) r = requestAnimationFrame(tick); });
    }
  }

  /* input */
  function setIntensity(v) {
    demo = false;
    if (ev) ev = null;
    autoQuake = false;
    if (!introDone && !rm) { introT = Math.max(introT, 1.2); seen = true; }
    I_user = clamp(Math.round(v * 100) / 100, 0, I_MAX);
    I_disp = I_user;
    range.value = I_user.toFixed(2);
    updateModel(!rm);
    if (rm) { advance(0); }
    stripDirty = true;
    if (!raf) renderNow();
    kick();
  }
  on(range, 'input', () => setIntensity(parseFloat(range.value) || 0));
  on(btn, 'click', () => {
    demo = false;
    if (ev) { endQuake(); updateModel(!rm); renderNow(); kick(); return; }
    if (!introDone && !rm) { introT = Math.max(introT, 1.2); seen = true; }
    startQuake(false);
    I_disp = 0; updateModel(false);
    renderNow();
    kick();
  });

  const local = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const inPlot = (x, y) => x >= SX + HL.x0 - 12 && x <= SX + HL.x1 + 12 && y >= SY && y <= SY + SH;
  const plotI = (x) => clamp((x - SX - HL.x0) / (HL.x1 - HL.x0), 0, 1) * I_MAX;
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function pick(x, y) {
    if (!gl || !W) return -1;
    ndc.set((x / W) * 2 - 1, -(y / H) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    gl.world.updateMatrixWorld();
    const hit = ray.intersectObject(gl.mesh, false);
    return hit.length ? hit[0].instanceId : -1;
  }
  function select(i) {
    if (i < 0 || i === sel) return;
    if (VID && !revealed) { pendingSel = i; return; }   // applied when the live scene fades in
    sel = i; tagState = -2;
    if (!raf) renderNow();
    kick();
  }

  on(el, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest && e.target.closest('button, input, a, label')) return;
    const [x, y] = local(e);
    if (e.target === strip) {
      if (!inPlot(x, y)) return;
      if (hov !== -1) { hov = -1; tagState = -2; }
      drag = { id: e.pointerId, sx: x, sy: y, pending: e.pointerType === 'touch' };
      if (!drag.pending) { setIntensity(plotI(x)); e.preventDefault(); }
      try { strip.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      return;
    }
    tap = { id: e.pointerId, sx: x, sy: y };
  });
  on(el, 'pointermove', (e) => {
    const [x, y] = local(e);
    if (drag && e.pointerId === drag.id) {
      if (drag.pending) {
        const dx = Math.abs(x - drag.sx), dy = Math.abs(y - drag.sy);
        if (dx > 6 && dx > dy) drag.pending = false; else if (dy > 10) { drag = null; return; }
      }
      if (drag && !drag.pending) setIntensity(plotI(x));
      return;
    }
    if (tap && e.pointerId === tap.id && Math.hypot(x - tap.sx, y - tap.sy) > 8) tap = null;
    if (e.pointerType === 'mouse' && W) {
      parTX = clamp((x / W) * 2 - 1, -1, 1);
      parTY = clamp((y / H) * 2 - 1, -1, 1);
      const overStrip = e.target === strip;
      const h = overStrip || e.target.closest('.fx-ui') || (VID && !revealed) ? -1 : pick(x, y);
      if (h !== hov) { hov = h; tagState = -2; }
      strip.style.cursor = overStrip && inPlot(x, y) ? 'ew-resize' : '';
      if (gl) gl.canvas.style.cursor = h >= 0 ? 'pointer' : 'default';
      kick();
    }
  });
  const endPtr = (e) => {
    if (drag && e.pointerId === drag.id) {
      if (drag.pending && e.type === 'pointerup') setIntensity(plotI(local(e)[0]));
      drag = null;
      kick();
    }
    if (tap && e.pointerId === tap.id) {
      if (e.type === 'pointerup') { const [x, y] = local(e); select(pick(x, y)); }
      tap = null;
    }
  };
  on(el, 'pointerup', endPtr);
  on(el, 'pointercancel', endPtr);
  on(el, 'pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    parTX = 0; parTY = 0;
    if (hov !== -1) { hov = -1; tagState = -2; }
    kick();
  });
  on(el, 'keydown', (e) => {
    if (!gl || e.target !== gl.canvas) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      select((sel + (e.key === 'ArrowLeft' ? N - 1 : 1)) % N);
      updateCanvasLabel();
    }
  });
  on(document, 'keydown', (e) => {
    if (e.key === 'Escape' && ev && el.contains(document.activeElement)) { demo = false; endQuake(); updateModel(!rm); renderNow(); kick(); }
  });

  /* lifecycle */
  const observers = [];
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    observers.forEach((o) => o.disconnect());
    cleanups.forEach((f) => f());
    if (gl) { releasing = true; gl.dispose(); gl = null; }
    [poster, vig, strip, tag, hint, ui].forEach((n) => n.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
    delete el._fxVideoOnly;
  }
  el._fx3dTeardown = teardown;

  const onRM = () => {
    rm = !CAP && !!(reduceMQ && reduceMQ.matches);
    if (rm) {
      if (revealed || !VID) demo = false;           // over the video the poster holds still anyway
      introDone = true; autoQuake = false; reveal = 1; rise.fill(1);
      if (ev) endQuake();
      ux.fill(0); uz.fill(0); vx.fill(0); vz.fill(0); xb = vb = 0; parX = parY = parTX = parTY = 0;
      I_disp = I_user; updateModel(false); advance(0);
    }
    stripDirty = true;
    renderNow(); kick();
  };
  if (reduceMQ) {
    if (reduceMQ.addEventListener) { reduceMQ.addEventListener('change', onRM); cleanups.push(() => reduceMQ.removeEventListener('change', onRM)); }
    else if (reduceMQ.addListener) { reduceMQ.addListener(onRM); cleanups.push(() => reduceMQ.removeListener(onRM)); }
  }

  updateModel(false);
  if (rm) advance(0);
  for (let i = 0; i < N; i++) { const c = RAMP_LIN[ds[i]]; col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; lean[i] = rm ? LEAN[ds[i]] : 0; }

  if ('ResizeObserver' in window) {
    const r = new ResizeObserver(() => { resize(); kick(); });
    r.observe(el); observers.push(r);
  } else on(window, 'resize', () => { resize(); kick(); });
  resize();

  if (CAP) {
    // one period of the loop, frame for frame; it ends on the state it starts from (no crossfade)
    demoPrepare();
    loadState(S0);
    window.__capInfo = { frames: DEMO_F, period: DEMO_F, crossfade: 0 };
    window.__capBegin = () => { demo = true; loadState(S0); lastT = 0; kick(); };
    if (W !== VREF_W || (H !== 400 && H !== 480)) console.warn(LOG, 'capture at ' + W + 'x' + H + ' CSS px: the live framing assumes 640x400 or 640x480.');
  }
  if (VID) {
    videoHUD(0);                                    // the poster's frame, until the video plays
    const idle = window.requestIdleCallback || ((f) => setTimeout(f, 200));
    idle(() => { if (dead) return; demoPrepare(); if (hudFromVideo()) videoHUD(lastVK); });
  }
  // without a video the renderer is built on approach; with one, only when the visitor touches the card
  const wanted = () => !VID || wantLive || warm;

  if ('IntersectionObserver' in window) {
    // GPU budget: start setup (through the scheduler) within ~1.5 viewports, release beyond ~2
    const nearIO = new IntersectionObserver((es) => {
      near = es[es.length - 1].isIntersecting;
      if (near && wanted()) ensureGL();
    }, { rootMargin: '150% 0px' });
    const farIO = new IntersectionObserver((es) => {
      inFar = es[es.length - 1].isIntersecting;
      if (!inFar) releaseGL(true);
    }, { rootMargin: '200% 0px' });
    const visIO = new IntersectionObserver((es) => {
      const e = es[es.length - 1];
      onScreen = e.isIntersecting;
      if (e.intersectionRatio >= 0.35) seen = true;
      if (onScreen) { if (!gl && wanted()) ensureGL(); kick(); }
    }, { threshold: [0, 0.35] });
    [nearIO, farIO, visIO].forEach((o) => { o.observe(el); observers.push(o); });
  } else { near = true; onScreen = true; seen = true; if (wanted()) ensureGL(); }
  on(document, 'visibilitychange', () => {
    docVisible = !document.hidden;
    if (docVisible) kick();
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { if (!dead && W) { stripDirty = true; tagState = -2; if (!raf) renderNow(); } });
  }
}
