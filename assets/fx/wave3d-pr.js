/* Ultrasonic crack detection, PHOTOREAL PROTOTYPE (mounts on [data-fx="wave-pr"]; the live card is
   wave3d.js). Same live model and behaviour as wave3d.js: the 2D scalar wave equation is solved on
   the GPU (leapfrog, ping-pong half-float targets) over the vertical cut face of a concrete slab;
   aggregate is faster than the mortar, air voids are hard scatterers, the crack is a void strip you
   drag and deepen, an uncracked copy gives the "no crack" scope trace. Illustrative only.
   What is new is how it is drawn, the way a game engine would:
   - physically based materials. The sawn face is composed at load time from CC0 scans (ambientCG
     Gravel043 for the sand-and-paste matrix, four ambientCG granites for the stones) on exactly the
     aggregate layout the solver uses, with polished stones, matte paste, pinholes, the 16 air voids,
     saw marks and chipped arrises in its height/roughness map. The cast faces use the shared CC0
     concrete set (assets/pr). The crack has rough, spalled edges and darkens with depth;
   - machined transducers: turned stainless bodies with a knurled band, black anodised caps, a BNC
     jack and plug, a rubber boot and a braided cable, a cut-away face that shows backing, piezo
     disc and wear plate, and couplant gel (a glossy meniscus and a wet, dark film on the concrete);
   - image-based light from a CC0 studio HDRI (Poly Haven "Studio Small 09"), a warm key light with
     soft (VSM) shadows and a cool rim light;
   - post-processing: ground-truth ambient occlusion (GTAO) from a half-resolution depth/normal
     pass, applied to indirect light only and cached while the camera rests; HDR bloom on the
     wavefield; AgX tone mapping with a light punchy look; SMAA (MSAA on small cards); grain and
     a gentle vignette. The wavefield is emissive on the cut face and spills onto the floor.
   Uses the CPU solver when float render targets are missing (then a lighter direct render).
   Pre-rendered video (assets/fx/fx-video.js, tools/capture/): the card normally shows a looping
   video of this very scene (an attract script of four automatic pulses on different cracks) with
   the live controls over it, and only builds the renderer when a visitor touches the card; the
   live scene then replays the script to the frame the video shows and fades in over it. If
   three.js or WebGL fail, the video stays (pages without one get window.FX2D.wave, if loaded).
   GPU budget: the renderer exists only while the card is within about a viewport of the screen;
   further than two viewports it is disposed (with a video, the card goes back to the video).
   Setup never blocks scrolling: it waits for a turn from the shared scheduler (fx-sched.js) and
   runs in short chunks with yields between them: images decode off the main thread, the cut face
   is drawn in slices (once, then cached), shaders compile asynchronously one pass at a time, and
   textures upload one per chunk. The same path rebuilds the renderer after a GPU release. */

import { slot, yieldToMain } from './fx-sched.js';

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="wave"]'));
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const TAU = Math.PI * 2;
const PR_ACCENT = '#2ee6d6';               // style.css sets the wave accent only for data-fx="wave"

// Slab, in scene units: section length L and depth D (the simulated cut face), and the
// thickness T of the half that stays behind the cut.
const L = 4.4, D = 2.0, T = 1.3;
const ASPECT = D / L;
const D_MM = 120, V_MM_US = 4.0;           // illustrative scale: slab depth, mortar wave speed
const DMIN = 5, DMAX = 90, D0 = 38;        // crack depth, mm (illustrative)
const S_TX = 0.15, S_RX = 0.85, S_MIN = 0.29, S_MAX = 0.71;
const C_MORT = 0.46, C_AGG = 0.515;         // Courant numbers (cells per step); the 2D limit is 0.707
const LAMBDA = 1 / 20;                     // dominant wavelength, fraction of L
const RATE_K = 2.4, WIN_K = 4.3;           // steps per second, and scope window in steps, per grid column
const AUTO_PERIOD = 3.4;                   // s between automatic pulses
const PACK = 8;                            // probe readback range, ±
const R_TD = 0.2, H_TD = 0.3;              // transducer radius and height
const WANDER = 0.006;
const W0 = Math.sin(1.3) * 0.62 + Math.sin(4.1) * 0.33 + Math.sin(0.7) * 0.17;
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
const FONT_S = '500 10.5px Archivo, "Helvetica Neue", Arial, sans-serif';

// Look: exposure, environment, AgX look, bloom, lens. Tuned by eye against the live card.
const EXPO = 1.0, ENV_I = 0.62, ENV_ROT = 2.25;
const LOOK = { pow: 1.16, sat: 1.2 };
const BLOOM = { thresh: 1.05, knee: 0.75, strength: 0.75 };
const EMIS = 1.4, PROJ_K = 12.0;            // wavefield on the cut face: own glow, and light on the concrete
const DPR_POST = 1.5;                      // render scale cap with the post stack
const BEV = 0.03;                          // radius of the cast (moulded) edges

const ASSET_URL = {
  hdr: new URL('../pr/studio-small-09-512.hdr', import.meta.url).href,
  mortar: new URL('wave/mortar-gravel043-1k.webp', import.meta.url).href,
  atlas: new URL('wave/aggregate-granite-atlas-512.webp', import.meta.url).href,
  concA: new URL('../pr/concrete-mortar-albedo-1k.webp', import.meta.url).href,
  concN: new URL('../pr/concrete-mortar-normal-1k.webp', import.meta.url).href,
  concM: new URL('../pr/concrete-mortar-orm-1k.webp', import.meta.url).href,
  steelA: new URL('../pr/steel-brushed-albedo-512.webp', import.meta.url).href,
  steelN: new URL('../pr/steel-brushed-normal-512.webp', import.meta.url).href,
  steelM: new URL('../pr/steel-brushed-orm-512.webp', import.meta.url).href,
};

// Offline render for the pre-rendered video (tools/capture/): top quality tier at the capture's pixel
// ratio, no film grain (it would only cost bitrate), synchronous receiver read-back so every frame is
// deterministic; the scope and the TX/RX/crack labels are baked into the video.
const CAP = window.__FX_CAPTURE || null;
// The video's attract loop: four automatic pulses, AUTO_PERIOD apart, with the crack set a little
// differently for each (all settings a visitor can reach with the slider or by dragging). Between
// pulses, once the wave has died away, the crack eases to the next setting; after the fourth it
// returns to the first, so the loop is seamless. Frame n of the video shows the state after
// VIDEO_T0 + n + 1 steps of 1/60 s from the first pulse.
const CYC = Math.round(AUTO_PERIOD * 60);  // 204 frames per pulse cycle
const SCRIPT = [{ pos: 0.5, dep: D0 }, { pos: 0.5, dep: 72 }, { pos: 0.26, dep: 72 }, { pos: 0.26, dep: 16 }];
const PERIOD = CYC * SCRIPT.length;        // 816 frames, 13.6 s
const MOVE_AT = 150;                       // frame of each cycle at which the crack moves on (2.5 s)
const VIDEO_T0 = 30;                       // the poster: the wavefront has just passed the crack

let threeP = null, assetP = null;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) NODES.forEach(claim);

// Claim the card now (so nothing else mounts on it) and load three.js once it comes near. With a
// pre-rendered video (assets/fx/fx-video.js) the card listens for a touch from the start: a touch
// before the module has mounted still wakes it.
function claim(el) {
  if (el.dataset.fxMounted || el.dataset.fx3d) return;
  el.dataset.fx3d = 'lazy';
  if (CAP) { start(el); return; }
  if (window.FXVideo && window.FXVideo.has(el)) {
    const w = el._fxWake = { kind: null, fn: null };
    window.FXVideo.onWake(el, (kind) => {
      if (el.dataset.fx3d === 'fallback') { window.FXVideo.unreveal(el); return; }   // no spinner: the video stays
      if (w.fn) { w.fn(kind); return; }
      if (kind === 'go' || !w.kind) w.kind = kind;
      start(el);
    });
  }
  if (!('IntersectionObserver' in window)) { start(el); return; }
  const io = new IntersectionObserver((es) => {
    if (!es.some((e) => e.isIntersecting)) return;
    io.disconnect();
    start(el);
  }, { rootMargin: '100% 0px' });
  io.observe(el);
}

function loadImage(url) {
  return new Promise((res) => {
    const im = new Image();
    im.decoding = 'async';
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = url;
  });
}
// Decoded off the main thread. GPU textures come pre-flipped (texture.flipY = false); the two
// images that are only drawn into the cut-face canvas keep their orientation.
const GPU_TEX = new Set(['concA', 'concN', 'concM', 'steelA', 'steelN', 'steelM']);
async function loadBitmap(url, gpu) {
  if (typeof createImageBitmap !== 'function' || typeof fetch !== 'function') return loadImage(url);
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await createImageBitmap(blob, gpu ? { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' } : {});
  } catch (err) { return loadImage(url); }
}
// Textures and the HDRI, fetched in parallel; anything missing falls back to a procedural look.
function loadAssets(THREE, HDRLoader) {
  if (assetP) return assetP;
  const jobs = ['mortar', 'atlas', 'concA', 'concN', 'concM', 'steelA', 'steelN', 'steelM']
    .map((k) => loadBitmap(ASSET_URL[k], GPU_TEX.has(k)).then((v) => [k, v]));
  // the HDRI is only fetched here; it is decoded in slices during setup (see rgbeSteps)
  jobs.push(fetch(ASSET_URL.hdr).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => ['hdrBuf', b], () => ['hdrBuf', null]));
  assetP = Promise.all(jobs).then((kv) => Object.fromEntries(kv));
  return assetP;
}

async function start(el) {
  if (el.dataset.fxMounted || el._fxStarted) return;
  el._fxStarted = true;
  el.dataset.fx3d = 'loading';
  // with a video the card is complete meanwhile, so a slow connection gets longer before giving up
  const vid = !CAP && !!(window.FXVideo && window.FXVideo.has(el));
  let THREE;
  try {
    THREE = await Promise.race([
      threeP || (threeP = import('three')),
      new Promise((_, rej) => setTimeout(() => rej(new Error('three.js load timed out')), CAP ? 120000 : vid ? 45000 : 15000)),
    ]);
  } catch (err) {
    console.warn('[wave3d-pr] three.js did not load; showing the 2D figure.', err);
    fallback(el);
    return;
  }
  const opt = (p, name) => import(p).then((m) => m[name], () => null);
  const [RoomEnvironment, SMAAPass, HDRLoader] = await Promise.all([
    opt('three/addons/environments/RoomEnvironment.js', 'RoomEnvironment'),
    opt('three/addons/postprocessing/SMAAPass.js', 'SMAAPass'),
    opt('three/addons/loaders/HDRLoader.js', 'HDRLoader'),
  ]);
  let assets = {};
  try {
    // the capture waits for every asset (the video must show the real materials)
    assets = await (CAP ? loadAssets(THREE, HDRLoader)
      : Promise.race([loadAssets(THREE, HDRLoader), new Promise((res) => setTimeout(() => res({}), vid ? 30000 : 12000))]));
  } catch (err) { /* procedural look */ }
  if (CAP) {
    const missing = Object.keys(ASSET_URL).filter((k) => !assets[k === 'hdr' ? 'hdrBuf' : k]);
    if (missing.length) console.error('[wave3d-pr] capture: assets missing', missing.join(', '));
  }
  if (el.dataset.fxMounted) return;          // the 2D figure got there first
  el.dataset.fx3d = 'queued';                 // assets are in; waiting for a setup turn (wave.js leaves 'queued' alone)
  const done = await slot(el);                // building the scene is setup work too: take a turn
  if (el.dataset.fxMounted) { done(); return; }
  try { await mount(el, THREE, { RoomEnvironment, SMAAPass, HDRLoader }, assets || {}); }
  catch (err) { console.warn('[wave3d-pr] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
  finally { done(); }
}

// WebGL or three.js failed: the card keeps its pre-rendered video (its controls go, since nothing
// would answer them). Pages that still load the 2D figure get that instead.
function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  if (window.FXVideo && window.FXVideo.has(el)) { window.FXVideo.unreveal(el); return; }
  if (el.dataset.fxMounted) return;
  if (el.dataset.fx === 'wave-pr' && !el.style.getPropertyValue('--fx-accent')) el.style.setProperty('--fx-accent', PR_ACCENT);
  if (window.FX2D && typeof window.FX2D.wave === 'function') window.FX2D.wave(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mul = (a, f) => [a[0] * f, a[1] * f, a[2] * f];
const css = (c, al) => 'rgba(' + clamp(Math.round(c[0]), 0, 255) + ',' + clamp(Math.round(c[1]), 0, 255) + ',' +
  clamp(Math.round(c[2]), 0, 255) + ',' + (al == null ? 1 : +al.toFixed(3)) + ')';
const crackWander = (q) => {
  const z = q * 26;
  return WANDER * (Math.sin(z * 0.9 + 1.3) * 0.62 + Math.sin(z * 2.3 + 4.1) * 0.33 + Math.sin(z * 5.3 + 0.7) * 0.17 - W0);
};
// A yield that lets input and other tasks run but does not wait for a frame (for work the visitor
// is waiting on; the video and the spinner animate on the compositor meanwhile).
const macroYield = () => new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
const easeTo = (v, t, k, eps, dt) => { v += (t - v) * (1 - Math.exp(-dt * k)); return Math.abs(t - v) < eps ? t : v; };
const srgbToLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };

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

/* AgX in JS (the same curve as the shaders), used to find the background value that comes out of
   the tone mapper as exactly the card colour, so the render meets the page without a seam. */
const M_S2R = [[0.6274, 0.0691, 0.0164], [0.3293, 0.9195, 0.0880], [0.0433, 0.0113, 0.8956]];
const M_R2S = [[1.6605, -0.1246, -0.0182], [-0.5876, 1.1329, -0.1006], [-0.0728, -0.0083, 1.1187]];
const M_IN = [[0.856627153315983, 0.137318972929847, 0.11189821299995], [0.0951212405381588, 0.761241990602591, 0.0767994186031903],
  [0.0482516061458583, 0.101439036467562, 0.811302368396859]];
const M_OUT = [[1.1271005818144368, -0.1413297634984383, -0.14132976349843826], [-0.11060664309660323, 1.157823702216272, -0.11060664309660294],
  [-0.016493938717834573, -0.016493938717834257, 1.2519364065950405]];
const mv3 = (M, v) => [M[0][0] * v[0] + M[1][0] * v[1] + M[2][0] * v[2], M[0][1] * v[0] + M[1][1] * v[1] + M[2][1] * v[2],
  M[0][2] * v[0] + M[1][2] * v[1] + M[2][2] * v[2]];
function agxJS(c, look) {
  let v = mv3(M_IN, mv3(M_S2R, c));
  v = v.map((x) => clamp((Math.log2(Math.max(x, 1e-10)) + 12.47393) / 16.499999, 0, 1));
  v = v.map((x) => { const x2 = x * x, x4 = x2 * x2; return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232; });
  if (look) {
    const l = 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    v = v.map((x) => l + look.sat * (Math.pow(Math.max(x, 0), look.pow) - l));
  }
  v = mv3(M_OUT, v).map((x) => Math.pow(Math.max(0, x), 2.2));
  return mv3(M_R2S, v).map((x) => clamp(x, 0, 1));
}
function solve3(J, b) {        // J: columns
  const [a, c, e] = J;
  const det = (m0, m1, m2) => m0[0] * (m1[1] * m2[2] - m2[1] * m1[2]) - m1[0] * (m0[1] * m2[2] - m2[1] * m0[2]) + m2[0] * (m0[1] * m1[2] - m1[1] * m0[2]);
  const d = det(a, c, e);
  if (Math.abs(d) < 1e-14) return [0, 0, 0];
  return [det(b, c, e) / d, det(a, b, e) / d, det(a, c, b) / d];
}
function invAgx(target, look) {
  let x = target.map((v) => Math.max(v, 1e-4));
  for (let it = 0; it < 60; it++) {
    const f = agxJS(x, look), r = [target[0] - f[0], target[1] - f[1], target[2] - f[2]];
    if (Math.abs(r[0]) + Math.abs(r[1]) + Math.abs(r[2]) < 2e-7) break;
    const J = [0, 1, 2].map((k) => {
      const xd = x.slice(), h = x[k] * 1e-3 + 1e-8;
      xd[k] += h;
      const fd = agxJS(xd, look);
      return [(fd[0] - f[0]) / h, (fd[1] - f[1]) / h, (fd[2] - f[2]) / h];
    });
    const dx = solve3(J, r);
    x = x.map((v, k) => Math.max(1e-7, v + clamp(dx[k], -0.6 * v, 0.6 * v + 1e-4)));
  }
  return x;
}

/* Radiance RGBE (.hdr) decoder that can pause: the same conversion as three's HDRLoader (to
   RGBA half floats, rows top first, flipY), done a few rows per slice instead of in one block. */
function* rgbeSteps(buf, toHalf, out) {
  const u8 = new Uint8Array(buf);
  let p = 0;
  const line = () => {
    let str = '';
    while (p < u8.length) { const c = u8[p++]; if (c === 10) break; str += String.fromCharCode(c); }
    return str;
  };
  if (!line().startsWith('#?')) throw new Error('not an RGBE file');
  let ln;
  while ((ln = line()) !== '') { if (p >= u8.length) throw new Error('bad RGBE header'); }
  const m = line().match(/^-Y (\d+) \+X (\d+)/);
  if (!m) throw new Error('unsupported RGBE orientation');
  const H = +m[1], W = +m[2], data = new Uint16Array(W * H * 4), sc = new Uint8Array(W * 4), one = toHalf(1);
  for (let y = 0; y < H; y++) {
    if (W >= 8 && W < 32768 && u8[p] === 2 && u8[p + 1] === 2 && ((u8[p + 2] << 8) | u8[p + 3]) === W) {
      p += 4;
      for (let c = 0; c < 4; c++) {
        for (let x = 0; x < W;) {
          let n = u8[p++];
          if (n > 128) { n -= 128; const v = u8[p++]; while (n--) sc[(x++) * 4 + c] = v; }
          else { if (!n || x + n > W) throw new Error('bad RGBE run'); while (n--) sc[(x++) * 4 + c] = u8[p++]; }
        }
      }
    } else {
      if (p + W * 4 > u8.length) throw new Error('truncated RGBE');
      sc.set(u8.subarray(p, p + W * 4)); p += W * 4;
    }
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      const k = x * 4, f = Math.pow(2.0, sc[k + 3] - 128.0) / 255.0;
      data[row + k] = toHalf(Math.min(sc[k] * f, 65504));
      data[row + k + 1] = toHalf(Math.min(sc[k + 1] * f, 65504));
      data[row + k + 2] = toHalf(Math.min(sc[k + 2] * f, 65504));
      data[row + k + 3] = one;
    }
    if ((y & 7) === 7) yield;
  }
  out.width = W; out.height = H; out.data = data;
}

/* ── the concrete: one list of aggregate pieces drives both the look and the wave speed ── */
function makeAggregate() {
  const rnd = mulberry32(90731);
  const A = ASPECT, stones = [], voids = [];
  const cell = 0.04, gw = Math.ceil(1 / cell) + 1, gh = Math.ceil(A / cell) + 1;
  const grid = Array.from({ length: gw * gh }, () => []);
  const cellOf = (x, y) => Math.min(gh - 1, Math.max(0, Math.floor(y / cell))) * gw + Math.min(gw - 1, Math.max(0, Math.floor(x / cell)));
  const free = (x, y, r, gap) => {
    const i0 = Math.max(0, Math.floor((x - r - 0.035) / cell)), i1 = Math.min(gw - 1, Math.floor((x + r + 0.035) / cell));
    const j0 = Math.max(0, Math.floor((y - r - 0.035) / cell)), j1 = Math.min(gh - 1, Math.floor((y + r + 0.035) / cell));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) for (const s of grid[j * gw + i]) {
      if (Math.hypot(s.x - x, s.y - y) < s.r + r + gap) return false;
    }
    return true;
  };
  const tiers = [[34, 0.019, 0.03, 0.004], [130, 0.009, 0.017, 0.003], [430, 0.0042, 0.0085, 0.002]];
  for (const [n, r0, r1, gap] of tiers) {
    let placed = 0, tries = 0;
    while (placed < n && tries < n * 60) {
      tries++;
      const r = r0 + (r1 - r0) * Math.pow(rnd(), 1.4);
      const x = -0.4 * r + rnd() * (1 + 0.8 * r), y = 0.6 * r + rnd() * (A - 0.2 * r);
      if (!free(x, y, r, gap)) continue;
      const nv = 7 + (rnd() * 4 | 0), rot = rnd() * TAU, ex = Math.sqrt(1 + 0.35 * rnd()), tilt = rnd() * TAU;
      const pts = [];
      for (let v = 0; v < nv; v++) {
        const an = rot + v / nv * TAU, rad = r * (0.74 + 0.26 * rnd());
        const px = Math.cos(an) * rad * ex, py = Math.sin(an) * rad / ex;
        pts.push(x + px * Math.cos(tilt) - py * Math.sin(tilt), y + px * Math.sin(tilt) + py * Math.cos(tilt));
      }
      const s = { x, y, r, pts, tone: 0.3 + rnd() * 0.24, warm: rnd() };
      stones.push(s);
      grid[cellOf(x, y)].push(s);
      placed++;
    }
  }
  let tries = 0;
  while (voids.length < 16 && tries < 2000) {
    tries++;
    const r = 0.0022 + 0.0024 * rnd(), x = 0.08 + rnd() * 0.84, y = 0.03 + rnd() * (A - 0.06);
    if (free(x, y, r, 0.002)) voids.push({ x, y, r });
  }
  return { stones, voids };
}

// Wave speed (as C²), damping and hard voids on the simulation grid. Row 0 is the slab bottom.
function buildMedium(NX, NY, agg) {
  const cv = document.createElement('canvas');
  cv.width = NX; cv.height = NY;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, NX, NY);
  g.fillStyle = '#fff';
  const sx = NX, sy = NY / ASPECT;
  for (const st of agg.stones) {
    g.beginPath();
    for (let k = 0; k < st.pts.length; k += 2) { if (k) g.lineTo(st.pts[k] * sx, st.pts[k + 1] * sy); else g.moveTo(st.pts[0] * sx, st.pts[1] * sy); }
    g.closePath(); g.fill();
  }
  const img = g.getImageData(0, 0, NX, NY).data;
  const N = NX * NY, med = new Float32Array(N * 4);
  const C2 = new Float32Array(N), G = new Float32Array(N), HARD = new Uint8Array(N);
  const g0 = 0.0024 * 256 / NX;
  const wsx = Math.max(6, Math.round(NX * 0.06)), wsy = Math.max(5, Math.round(NY * 0.11));
  for (let j = 0; j < NY; j++) {
    const cr = NY - 1 - j;
    for (let i = 0; i < NX; i++) {
      const q = j * NX + i, cov = img[(cr * NX + i) * 4] / 255;
      const c = C_MORT + (C_AGG - C_MORT) * cov;
      let sp = 0;
      if (i < wsx) sp = Math.max(sp, 0.14 * Math.pow((wsx - i) / wsx, 2));
      if (NX - 1 - i < wsx) sp = Math.max(sp, 0.14 * Math.pow((wsx - (NX - 1 - i)) / wsx, 2));
      if (j < wsy) sp = Math.max(sp, 0.05 * Math.pow((wsy - j) / wsy, 2));
      C2[q] = c * c; G[q] = g0 + sp;
      med[q * 4] = C2[q]; med[q * 4 + 1] = G[q];
    }
  }
  for (const v of agg.voids) {
    const ci = v.x * NX - 0.5, cj = NY - 1 - (v.y / ASPECT * NY - 0.5), rc = Math.max(0.75, v.r * NX);
    for (let j = Math.floor(cj - rc); j <= Math.ceil(cj + rc); j++) for (let i = Math.floor(ci - rc); i <= Math.ceil(ci + rc); i++) {
      if (i < 0 || j < 0 || i >= NX || j >= NY || Math.hypot(i - ci, j - cj) > rc) continue;
      HARD[j * NX + i] = 1; med[(j * NX + i) * 4 + 2] = 1;
    }
  }
  return { med, C2, G, HARD };
}

/* ── shaders: the solver (unchanged from wave3d.js) ─── */
const CRACK_GLSL = /* glsl */`
#define ASPECT ${ASPECT.toFixed(6)}
uniform vec4 uCrack;   // x: centre, z: mouth half-width, w: least half-width (fractions of L); y: depth (fraction of D)
float crackWander(float q) {
  float z = q * 26.0;
  return ${WANDER.toFixed(4)} * (sin(z * 0.9 + 1.3) * 0.62 + sin(z * 2.3 + 4.1) * 0.33 + sin(z * 5.3 + 0.7) * 0.17 - ${W0.toFixed(6)});
}
float crackHalfW(float q) {
  float f = clamp(q / max(uCrack.y, 1e-4), 0.0, 1.0);
  return max(uCrack.w, uCrack.z * pow(1.0 - f, 0.85));
}
float crackInside(vec2 sq) {
  if (sq.y > uCrack.y) return 0.0;
  return step(abs(sq.x - uCrack.x - crackWander(sq.y)), crackHalfW(sq.y));
}
float crackSD(vec2 sq) {
  float dx = abs(sq.x - uCrack.x - crackWander(min(sq.y, uCrack.y))) - crackHalfW(sq.y);
  float dy = (sq.y - uCrack.y) * ASPECT;
  return dy > 0.0 ? length(vec2(max(dx, 0.0), dy)) : dx;
}
`;

const QUAD_VS = /* glsl */`void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// One leapfrog step for both copies of the slab: xy = cracked (now, before), zw = uncracked.
const SIM_FS = /* glsl */`
uniform sampler2D uState;
uniform sampler2D uMed;
uniform vec2 uSize;
uniform vec4 uSrc;     // x: centre (cells), y: amplitude this step, z: 1/sx², w: 1/sy²
${CRACK_GLSL}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 hi = ivec2(uSize) - 1;
  vec4 s  = texelFetch(uState, p, 0);
  vec4 sl = texelFetch(uState, ivec2(max(p.x - 1, 0), p.y), 0);
  vec4 sr = texelFetch(uState, ivec2(min(p.x + 1, hi.x), p.y), 0);
  vec4 sd = texelFetch(uState, ivec2(p.x, max(p.y - 1, 0)), 0);
  vec4 su = texelFetch(uState, ivec2(p.x, min(p.y + 1, hi.y)), 0);
  vec4 m  = texelFetch(uMed, p, 0);
  vec2 cur = s.xz, prv = s.yw;
  vec2 lap = sl.xz + sr.xz + sd.xz + su.xz - 4.0 * cur;
  vec2 nxt = (2.0 - m.y) * cur - (1.0 - m.y) * prv + m.x * lap;
  float depth = uSize.y - 1.0 - float(p.y);
  float dx = float(p.x) - uSrc.x;
  nxt += uSrc.y * exp(-dx * dx * uSrc.z - depth * depth * uSrc.w);
  vec2 sq = vec2((float(p.x) + 0.5) / uSize.x, (depth + 0.5) / uSize.y);
  nxt.x *= 1.0 - max(m.z, crackInside(sq));
  nxt.y *= 1.0 - m.z;
  gl_FragColor = vec4(nxt.x, cur.x, nxt.y, cur.y);
}`;

// Receiver: mean over the transducer footprint on the top row, packed to 16 bits per copy.
const PROBE_FS = /* glsl */`
uniform sampler2D uState;
uniform vec2 uRx;
vec2 pack16(float v) {
  float n = floor(clamp(v / ${PACK.toFixed(1)} * 0.5 + 0.5, 0.0, 1.0) * 65535.0 + 0.5);
  float h = floor(n / 256.0);
  return vec2(h, n - h * 256.0) / 255.0;
}
void main() {
  vec2 a = vec2(0.0);
  for (int i = -2; i <= 2; i++) a += texelFetch(uState, ivec2(int(uRx.x) + i, int(uRx.y)), 0).xz;
  a *= 0.2;
  gl_FragColor = vec4(pack16(a.x), pack16(a.y));
}`;

const COPY_FS = /* glsl */`
uniform sampler2D uState;
uniform vec4 uConst;
uniform float uUseConst;
void main() {
  gl_FragColor = uUseConst > 0.5 ? uConst : texelFetch(uState, ivec2(gl_FragCoord.xy), 0);
}`;

/* ── shaders: material injections (MeshStandard/MeshPhysical via onBeforeCompile) ── */
const FIELD_GLSL = /* glsl */`
uniform sampler2D uField;
uniform vec2 uFieldSize;
uniform float uGain;
#ifdef FIELD_MANUAL
float fieldAt(vec2 uv) {
  vec2 p = uv * uFieldSize - 0.5;
  vec2 i = floor(p), f = p - i, t = 1.0 / uFieldSize;
  vec2 b = (i + 0.5) * t;
  float a = texture2D(uField, b).r, c = texture2D(uField, b + vec2(t.x, 0.0)).r;
  float d = texture2D(uField, b + vec2(0.0, t.y)).r, e = texture2D(uField, b + t).r;
  return mix(mix(a, c, f.x), mix(d, e, f.x), f.y) * uGain;
}
#else
float fieldAt(vec2 uv) { return texture2D(uField, uv).r * uGain; }
#endif
uniform vec3 uPos;
uniform vec3 uNeg;
uniform vec3 uHot;
vec3 cmap(float f) {
  float I = 1.0 - exp(-1.5 * abs(f));
  if (f >= 0.0) return uPos * pow(I, 1.35) * 1.6 + uHot * pow(smoothstep(0.45, 1.0, I), 2.0) * 1.25;
  return uNeg * pow(I, 1.4) * 1.45;
}
`;

// Shared by every lit material: screen-space AO, helper noise and a derivative bump.
const PBR_PARS = /* glsl */`
uniform sampler2D uSSAO;
uniform vec2 uSSAOInv;
uniform float uSSAOOn;
uniform float uSSAODirect;
varying vec3 vWorldP;
varying vec3 vObjP;
varying vec2 vUv0;
float gAO = 1.0;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2(1.0, 0.0)), u.x), mix(h12(i + vec2(0.0, 1.0)), h12(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec3 bumpN(vec3 n, float h) {
  vec3 pos = -vViewPosition;
  vec3 dpx = dFdx(pos), dpy = dFdy(pos);
  vec3 r1 = cross(dpy, n), r2 = cross(n, dpx);
  float det = dot(dpx, r1);
  vec3 grad = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
  return normalize(abs(det) * n - grad);
}
`;
const SSAO_APPLY = /* glsl */`
{
  float occ = mix(1.0, texture2D(uSSAO, gl_FragCoord.xy * uSSAOInv).r, uSSAOOn) * gAO;
  reflectedLight.indirectDiffuse *= occ;
  float dnvAO = saturate(dot(geometryNormal, geometryViewDir));
  reflectedLight.indirectSpecular *= saturate(pow(dnvAO + occ, exp2(-16.0 * material.roughness - 1.0)) - 1.0 + occ);
  float dOcc = mix(1.0, occ, uSSAODirect);
  reflectedLight.directDiffuse *= dOcc;
  reflectedLight.directSpecular *= dOcc;
}
`;

// The sawn face: the live wave field glows in it; the crack is a rough, dark fracture.
const SECTION_PARS = /* glsl */`
${CRACK_GLSL}
${FIELD_GLSL}
uniform float uFade;
uniform float uTx;
uniform vec4 uBox;     // tracker box: x0, x1 (fractions of L), q0, q1 (fractions of D)
uniform float uBoxA;
uniform vec3 uAcc;
uniform float uEmis;
uniform float uProjK;
uniform float uDim;
float gF = 0.0, gCk = 0.0, gHalo = 0.0, gLip = 0.0;
vec3 gAlb = vec3(0.0);
`;
const SECTION_MAP = /* glsl */`
{
  vec2 sq = vec2(vUv0.x, 1.0 - vUv0.y);
  // display gain that offsets geometric spreading from the transmitter (display only)
  float rs = length(vec2(sq.x - uTx, sq.y * ASPECT));
  float gs = uFade * clamp(pow((rs + 0.04) / 0.26, 0.45), 0.5, 1.6);
  gF = fieldAt(vUv0) * gs;
  float I = 1.0 - exp(-1.5 * abs(gF));
  float on = step(0.00001, uCrack.y);
  float px = fwidth(sq.x);
  vec2 nq = sq * vec2(1.0, ASPECT);
  float rn = ((vnoise(nq * 620.0) - 0.5) * 0.0017 + (vnoise(nq * 1900.0) - 0.5) * 0.0007) * on;
  float sd = crackSD(sq) + rn;
  float hw = crackHalfW(min(sq.y, uCrack.y));
  gCk = (1.0 - smoothstep(-0.7 * px, 0.7 * px, sd)) * on;
  gHalo = exp(-max(sd, 0.0) / (1.8 * hw + 1.2 * px)) * on * (1.0 - gCk) * (1.0 - smoothstep(uCrack.y, uCrack.y + 0.03, sq.y));
  gLip = (1.0 - smoothstep(0.0, 1.4 * px, abs(sd - 0.8 * px))) * on * step(sq.y, uCrack.y) *
         step(uCrack.x + crackWander(min(sq.y, uCrack.y)), sq.x);
  diffuseColor.rgb *= (1.0 - 0.55 * gHalo) * (1.0 + 0.7 * gLip);
  // into the gap: the fracture walls fall away into the dark, more so where it is narrow
  float wall = clamp(hw / (3.0 * px), 0.0, 1.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * (0.015 + 0.05 * wall), gCk);
  gAlb = diffuseColor.rgb;
  diffuseColor.rgb *= 1.0 - uDim * I;      // the room light dims where the field shines
  gAO = mix(1.0, 0.08, gCk) * (1.0 - 0.4 * gHalo);
}
`;
const SECTION_ROUGH = /* glsl */`roughnessFactor = mix(roughnessFactor, 1.0, max(gCk, 0.5 * gHalo));`;
const SECTION_NORMAL = /* glsl */`
{
  // the sawn arrises catch a thread of light
  vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  vec3 rtV = normalize((viewMatrix * vec4(1.0, 0.0, 0.0, 0.0)).xyz);
  float et = 1.0 - smoothstep(0.0, 1.8 * fwidth(vUv0.y), 1.0 - vUv0.y);
  float er = 1.0 - smoothstep(0.0, 1.8 * fwidth(vUv0.x), 1.0 - vUv0.x);
  normal = normalize(normal + upV * et * 0.9 + rtV * er * 0.7);
}
`;
const SECTION_EMIS = /* glsl */`
{
  // the field lights the face like a projection (so the stones show through) plus a little glow
  totalEmissiveRadiance += cmap(gF) * (uEmis + uProjK * gAlb);
  if (uBoxA > 0.001) {      // the vision tracker's corner brackets, like a projected overlay
    vec2 sq = vec2(vUv0.x, 1.0 - vUv0.y);
    float px = fwidth(sq.x);
    vec2 p = vec2(sq.x, sq.y * ASPECT);
    vec2 b0 = vec2(uBox.x, uBox.z * ASPECT), b1 = vec2(uBox.y, uBox.w * ASPECT);
    vec2 c = 0.5 * (b0 + b1), h = 0.5 * (b1 - b0);
    vec2 q = abs(p - c) - h;
    float dist = abs(length(max(q, 0.0)) + min(max(q.x, q.y), 0.0));
    float w = 1.7 * px;
    float line = 1.0 - smoothstep(0.5 * w, 0.5 * w + px, dist);
    float arm = min(0.034, 0.45 * min(2.0 * h.x, 2.0 * h.y));
    vec2 a = abs(p - c);
    float corner = step(h.x - arm, a.x) * step(h.y - arm, a.y);
    float dash = step(0.5, fract((p.x + p.y) / (5.0 * px)));
    totalEmissiveRadiance += uAcc * 0.95 * line * (corner + (1.0 - corner) * 0.38 * dash) * uBoxA;
  }
}
`;

// The cast top: the surface ripple from the simulation (lighting only), the crack mouth, the
// couplant film around each transducer, which glows as it sends or receives.
const TOP_PARS = /* glsl */`
#define LEN ${L.toFixed(3)}
#define THK ${T.toFixed(3)}
#define RTD ${R_TD.toFixed(3)}
${CRACK_GLSL}
${FIELD_GLSL}
uniform float uFade;
uniform float uRipple;
uniform vec4 uTd;      // tx s, rx s, tx glow, rx glow
uniform vec3 uAcc;
uniform float uEmisTop;
float gF = 0.0, gDf = 0.0, gCk = 0.0, gHalo = 0.0, gWet = 0.0, gChip = 0.0, gGlow = 0.0;
float topWander(float z) { return 0.004 * (sin(z * 9.0 + 0.4) * 0.7 + sin(z * 23.0 + 2.0) * 0.3 - (sin(0.4) * 0.7 + sin(2.0) * 0.3)); }
float wetMask(float s0, float s, float zf) {
  vec2 d = vec2((s - s0) * LEN, zf * THK);
  float r = length(d), a = atan(d.y, d.x);
  float rw = RTD * (1.2 + 0.07 * sin(a * 3.0 + s0 * 40.0) + 0.05 * sin(a * 7.0 + s0 * 13.0)) + (vnoise(d * 55.0) - 0.5) * 0.02;
  return 1.0 - smoothstep(rw - 0.014, rw + 0.003, r);
}
float contact(float s0, float s, float zf) {
  float d = length(vec2((s - s0) * LEN, zf * THK));
  return exp(-max(d - RTD * 0.92, 0.0) * 30.0) * smoothstep(RTD * 0.55, RTD * 0.95, d);
}
`;
const TOP_MAP = /* glsl */`
{
  float s = vWorldP.x / LEN + 0.5, zf = -vWorldP.z / THK;
  float tv = 1.0 - 0.5 / uFieldSize.y, e = 1.0 / uFieldSize.x;
  gF = fieldAt(vec2(s, tv)) * uFade;
  gDf = (fieldAt(vec2(s + e, tv)) - fieldAt(vec2(s - e, tv))) * uFade;
  float on = step(0.00001, uCrack.y);
  float px = fwidth(s);
  float hw = max(uCrack.z, uCrack.w);
  float rn = ((vnoise(vec2(s * 820.0, zf * 260.0)) - 0.5) * 0.0018 + (vnoise(vec2(s * 2400.0, zf * 800.0)) - 0.5) * 0.0008) * on;
  float sd = abs(s - uCrack.x - topWander(zf) - 0.4 * rn) - hw - rn;
  gCk = (1.0 - smoothstep(-0.7 * px, 0.7 * px, sd)) * on;
  gChip = step(0.64, vnoise(vec2(s * 380.0, zf * 120.0))) * (1.0 - smoothstep(0.0, 1.6 * hw + px, max(sd, 0.0))) * on * (1.0 - gCk);
  gHalo = exp(-max(sd, 0.0) / (2.2 * hw + 1.2 * px)) * on * (1.0 - gCk);
  diffuseColor.rgb *= (1.0 - 0.5 * gHalo) * (1.0 - 0.45 * gChip);
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.03, gCk);
  gWet = max(wetMask(uTd.x, s, zf), wetMask(uTd.y, s, zf));
  diffuseColor.rgb *= mix(1.0, 0.55, gWet);
  gGlow = contact(uTd.x, s, zf) * uTd.z + contact(uTd.y, s, zf) * uTd.w;
  gAO = mix(1.0, 0.08, gCk) * (1.0 - 0.35 * gHalo) * (1.0 - 0.3 * gChip);
}
`;
const TOP_ROUGH = /* glsl */`
roughnessFactor = mix(roughnessFactor, 0.06, gWet);
roughnessFactor = mix(roughnessFactor, 1.0, max(gCk, gChip));
`;
const TOP_NORMAL = /* glsl */`
{
  vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  normal = normalize(mix(normal, upV, 0.8 * gWet));        // the couplant film levels the surface
  normal = normalize(normal + (viewMatrix * vec4(-gDf * uRipple, 0.0, 0.0, 0.0)).xyz);
  float zf = -vWorldP.z / THK;
  float et = 1.0 - smoothstep(0.0, 1.6 * fwidth(zf), zf);   // arris at the sawn edge
  normal = normalize(normal + normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz) * et * 0.8);
}
`;
const TOP_EMIS = /* glsl */`
{
  float zf = -vWorldP.z / THK;
  totalEmissiveRadiance += cmap(gF) * uEmisTop * (1.0 - smoothstep(0.0, 0.1, zf));
  totalEmissiveRadiance += uAcc * gGlow * 1.3;
}
`;

// The floor: the glowing face lights the floor in front of it, and far away the floor becomes
// the card colour (a value chosen so that it leaves the tone mapper as exactly that colour).
const FLOOR_PARS = /* glsl */`
#define LEN ${L.toFixed(3)}
${FIELD_GLSL}
uniform float uFade;
uniform float uSpill;
uniform vec3 uBgLin;
uniform vec4 uFloorFade;
`;
const FLOOR_OUT = /* glsl */`
{
  float zf = vWorldP.z;
  if (uFade > 0.001 && zf > -0.1) {
    vec3 sp = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float u = (float(i) + 0.5) / 8.0;
      float f = 0.5 * (fieldAt(vec2(u, 0.12)) + fieldAt(vec2(u, 0.4))) * uFade;
      float dx = vWorldP.x - (u - 0.5) * LEN;
      sp += cmap(f) / (1.0 + (dx * dx + zf * zf) * 7.0);
    }
    outgoingLight += diffuseColor.rgb * sp * uSpill * smoothstep(-0.1, 0.05, zf);
  }
  vec2 fq = (vWorldP.xz - uFloorFade.xy) * vec2(1.0, 1.4);
  outgoingLight = mix(outgoingLight, uBgLin, smoothstep(uFloorFade.z, uFloorFade.w, length(fq)));
}
`;

// Machined knurling (diamond, or straight on the BNC plug) and a braided cable sheath, as
// derivative bumps that fade to a rougher sheen once the pattern is too fine to resolve.
const KNURL_PARS = /* glsl */`uniform float uKnPitch; uniform float uKnH; uniform float uKnStraight;`;
const KNURL_NORMAL = /* glsl */`
{
  float ka = atan(vObjP.z, vObjP.x), kr = length(vObjP.xz);
  float ku = ka * kr / uKnPitch, kv = vObjP.y / uKnPitch;
  float p1 = ku + kv, p2 = ku - kv;
  float hk = uKnStraight > 0.5 ? 1.0 - abs(fract(ku) * 2.0 - 1.0) : min(1.0 - abs(fract(p1) * 2.0 - 1.0), 1.0 - abs(fract(p2) * 2.0 - 1.0));
  float fw = uKnStraight > 0.5 ? fwidth(ku) : max(fwidth(p1), fwidth(p2));
  float vis = 1.0 - smoothstep(0.3, 0.75, fw);
  normal = bumpN(normal, hk * uKnH * vis);
  roughnessFactor = min(1.0, roughnessFactor + 0.22 * (1.0 - vis));
  gAO *= mix(1.0, 0.72 + 0.28 * hk, vis);
}
`;
const BRAID_PARS = /* glsl */`uniform float uBrLen;`;
const BRAID_NORMAL = /* glsl */`
{
  float bu = vUv0.x * uBrLen / 0.02, bv = vUv0.y * 8.0;
  float p1 = bu + bv, p2 = bu - bv;
  float over = mod(floor(p1) + floor(p2), 2.0);
  float hb = over > 0.5 ? sin(fract(p1) * 3.14159) : sin(fract(p2) * 3.14159);
  float fw = max(fwidth(p1), fwidth(p2));
  float vis = 1.0 - smoothstep(0.3, 0.75, fw);
  normal = bumpN(normal, hb * 0.003 * vis);
  gAO *= mix(1.0, 0.55 + 0.45 * hb, vis);
  roughnessFactor = min(1.0, roughnessFactor + 0.2 * (1.0 - vis));
}
`;

/* ── shaders: post-processing ──────────────────────── */
const POST_VS = /* glsl */`varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// Ground-truth AO (Jimenez et al. 2016, after XeGTAO): per pixel, a few screen-space slices; on
// each, the highest horizon on both sides bounds the visible arc, integrated cosine-weighted.
const GTAO_FS = /* glsl */`
uniform sampler2D tDepth;
uniform sampler2D tNormal;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform vec2 uRes;
uniform float uRadius;
uniform float uFalloff;
uniform float uPower;
varying vec2 vUv;
#define G_PI 3.14159265
#define G_HPI 1.57079633
vec3 viewPos(vec2 uv) {
  float d = texture2D(tDepth, uv).x;
  vec4 p = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  float d0 = texture2D(tDepth, vUv).x;
  if (d0 >= 0.99999) { gl_FragColor = vec4(1.0); return; }
  vec3 P = viewPos(vUv);
  vec3 N = normalize(texture2D(tNormal, vUv).xyz * 2.0 - 1.0);
  vec3 V = normalize(-P);
  float rPx = uRadius * uProj[1][1] * 0.5 * uRes.y / max(-P.z, 1e-3);
  if (rPx < 1.5) { gl_FragColor = vec4(1.0); return; }
  rPx = min(rPx, 64.0);
  float n0 = ign(gl_FragCoord.xy), n1 = ign(gl_FragCoord.xy + vec2(19.0, 47.0));
  float vis = 0.0;
  for (int s = 0; s < SLICES; s++) {
    float phi = (float(s) + n0) * G_PI / float(SLICES);
    vec2 dir = vec2(cos(phi), sin(phi));
    vec3 dir3 = vec3(dir, 0.0);
    vec3 od = dir3 - dot(dir3, V) * V;
    vec3 axis = normalize(cross(od, V));
    vec3 pn = N - axis * dot(N, axis);
    float pl = length(pn);
    float cn = clamp(dot(pn, V) / max(pl, 1e-4), 0.0, 1.0);
    float n = (dot(od, pn) < 0.0 ? -1.0 : 1.0) * acos(cn);
    float lo0 = cos(n + G_HPI), lo1 = cos(n - G_HPI);
    float hc0 = lo0, hc1 = lo1;
    for (int k = 0; k < STEPS; k++) {
      float t = (float(k) + n1) / float(STEPS);
      vec2 off = dir * max(t * t * rPx, float(k) + 1.0) / uRes;
      vec3 a = viewPos(vUv + off) - P, b = viewPos(vUv - off) - P;
      float la = length(a), lb = length(b);
      float wa = clamp((uRadius - la) / (uRadius * uFalloff), 0.0, 1.0);
      float wb = clamp((uRadius - lb) / (uRadius * uFalloff), 0.0, 1.0);
      hc0 = max(hc0, mix(lo0, dot(a, V) / max(la, 1e-5), wa));
      hc1 = max(hc1, mix(lo1, dot(b, V) / max(lb, 1e-5), wb));
    }
    float h0 = -acos(clamp(hc1, -1.0, 1.0)), h1 = acos(clamp(hc0, -1.0, 1.0));
    h0 = n + clamp(h0 - n, -G_HPI, G_HPI);
    h1 = n + clamp(h1 - n, -G_HPI, G_HPI);
    float sn = sin(n);
    vis += pl * 0.25 * ((cn + 2.0 * h0 * sn - cos(2.0 * h0 - n)) + (cn + 2.0 * h1 * sn - cos(2.0 * h1 - n)));
  }
  vis = clamp(vis / float(SLICES), 0.0, 1.0);
  gl_FragColor = vec4(vec3(pow(vis, uPower)), 1.0);
}`;

// Depth-aware blur of the AO (one axis per pass).
const AOBLUR_FS = /* glsl */`
uniform sampler2D tAO;
uniform sampler2D tDepth;
uniform vec2 uDir;
uniform vec2 uRes;
uniform vec2 uNF;
varying vec2 vUv;
float lin(float d) { float z = d * 2.0 - 1.0; return 2.0 * uNF.x * uNF.y / (uNF.y + uNF.x - z * (uNF.y - uNF.x)); }
void main() {
  float z0 = lin(texture2D(tDepth, vUv).x);
  float s = 0.0, ws = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 uv = vUv + uDir * float(i) / uRes;
    float dz = (lin(texture2D(tDepth, uv).x) - z0) / (0.025 * z0);
    float w = exp(-float(i * i) * 0.09 - dz * dz);
    s += texture2D(tAO, uv).r * w; ws += w;
  }
  gl_FragColor = vec4(vec3(s / max(ws, 1e-4)), 1.0);
}`;

// Bloom (the 13-tap down / tent up chain used in recent console games). The first step keeps
// only what is brighter than the threshold, with a soft knee and a Karis average against fireflies.
const BLOOM_DOWN_FS = /* glsl */`
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform vec2 uThresh;
uniform float uFirst;
varying vec2 vUv;
vec3 tap(vec2 o) { return texture2D(tSrc, vUv + uTexel * o).rgb; }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec3 a = tap(vec2(-2.0, 2.0)), b = tap(vec2(0.0, 2.0)), c = tap(vec2(2.0, 2.0));
  vec3 d = tap(vec2(-2.0, 0.0)), e = tap(vec2(0.0)), f = tap(vec2(2.0, 0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0, 1.0)), k = tap(vec2(1.0, 1.0)), l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));
  vec3 col;
  if (uFirst > 0.5) {
    vec3 g0 = (j + k + l + m) * 0.25, g1 = (a + b + d + e) * 0.25, g2 = (b + c + e + f) * 0.25, g3 = (d + e + g + h) * 0.25, g4 = (e + f + h + i) * 0.25;
    float w0 = 0.5 / (1.0 + lum(g0)), w1 = 0.125 / (1.0 + lum(g1)), w2 = 0.125 / (1.0 + lum(g2)), w3 = 0.125 / (1.0 + lum(g3)), w4 = 0.125 / (1.0 + lum(g4));
    col = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
    float br = max(col.r, max(col.g, col.b));
    float soft = clamp(br - uThresh.x + uThresh.y, 0.0, 2.0 * uThresh.y);
    soft = soft * soft / (4.0 * uThresh.y + 1e-4);
    col *= max(soft, br - uThresh.x) / max(br, 1e-4);
  } else {
    col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  }
  gl_FragColor = vec4(col, 1.0);
}`;
const BLOOM_UP_FS = /* glsl */`
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uWeight;
varying vec2 vUv;
vec3 tap(vec2 o) { return texture2D(tSrc, vUv + uTexel * o).rgb; }
void main() {
  vec3 c = tap(vec2(0.0)) * 4.0 + (tap(vec2(-1.0, 0.0)) + tap(vec2(1.0, 0.0)) + tap(vec2(0.0, 1.0)) + tap(vec2(0.0, -1.0))) * 2.0 +
    tap(vec2(-1.0, -1.0)) + tap(vec2(1.0, -1.0)) + tap(vec2(-1.0, 1.0)) + tap(vec2(1.0, 1.0));
  gl_FragColor = vec4(c * (uWeight / 16.0), 1.0);
}`;

// Output: bloom, AgX with a light punchy look, sRGB, vignette and grain (which also dithers).
const OUTPUT_FS = /* glsl */`
uniform sampler2D tColor;
uniform sampler2D tBloom;
uniform float uExposure;
uniform float uBloom;
uniform float uVig;
uniform float uGrain;
uniform float uTime;
uniform vec2 uRes;
uniform vec2 uLook;
varying vec2 vUv;
vec3 agx(vec3 color) {
  const mat3 S2R = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
  const mat3 R2S = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
  const mat3 INS = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995),
    vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 OUTS = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
    vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  color = INS * (S2R * color);
  color = clamp((log2(max(color, 1e-10)) + 12.47393) / 16.499999, 0.0, 1.0);
  vec3 x2 = color * color, x4 = x2 * x2;
  color = 15.5 * x4 * x2 - 40.14 * x4 * color + 31.96 * x4 - 6.868 * x2 * color + 0.4298 * x2 + 0.1191 * color - 0.00232;
  float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = l + uLook.y * (pow(max(color, 0.0), vec3(uLook.x)) - l);
  color = pow(max(OUTS * color, 0.0), vec3(2.2));
  return clamp(R2S * color, 0.0, 1.0);
}
vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
float hash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  vec3 hdr = texture2D(tColor, vUv).rgb + texture2D(tBloom, vUv).rgb * uBloom;
  vec3 c = toSRGB(agx(hdr * uExposure));
  vec2 q = (vUv - 0.5) * vec2(uRes.x / uRes.y, 1.0);
  c *= 1.0 - uVig * smoothstep(0.2, 1.0, dot(q, q) * 1.5);
  vec2 gp = gl_FragCoord.xy + floor(uTime * 97.0);
  float n = hash(gp) + hash(gp * 1.37 + 11.0) - 1.0;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c += n * uGrain * (0.45 + 0.55 * clamp(1.0 - abs(l - 0.4) * 1.7, 0.0, 1.0));
  gl_FragColor = vec4(c, 1.0);
}`;

/* ── one figure ────────────────────────────────────── */
async function mount(el, THREE, mods, assets) {
  const id = ++uid;
  let rm = !CAP && !!(reduceMQ && reduceMQ.matches);
  const cleanups = [];
  const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); cleanups.push(() => t.removeEventListener(ev, fn, opt)); };
  let dead = false;

  /* palette (the prototype card needs the wave accent that style.css gives data-fx="wave") */
  if (el.dataset.fx === 'wave-pr' && !el.style.getPropertyValue('--fx-accent')) el.style.setProperty('--fx-accent', PR_ACCENT);
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [46, 230, 214]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), conc: cv('--fx-concrete', [207, 200, 187]),
    line: cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)',
    neg: [116, 100, 255],
  };
  P.hot = mix(P.acc, [255, 255, 255], 0.6);
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);
  const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const tier = CAP ? 'high' : (el.clientWidth || 600) < 480 || coarse ? 'low' : 'high';
  // With a pre-rendered video the video is the still: no poster canvas, no renderer until a visitor
  // touches the card, and the scope and labels (baked into the video) show only with the live scene.
  const VID = !CAP && !!(window.FXVideo && window.FXVideo.has(el));

  /* DOM: the WebGL canvas comes and goes with the GPU budget; everything else stays */
  if (!document.getElementById('fx3d-wave-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-wave-style';
    st.textContent = '.fx .fxw-stage{position:absolute;inset:0;z-index:1;touch-action:pan-y;border-radius:inherit}' +
      '.fx .fxw-stage:focus{outline:none}' +
      '.fx .fxw-stage:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}' +
      '.fx .fxw-tag{position:absolute;left:0;top:0;z-index:1;pointer-events:none;white-space:nowrap;will-change:transform;transition:opacity .3s}';
    document.head.appendChild(st);
  }
  const poster = document.createElement('canvas');
  poster.setAttribute('aria-hidden', 'true');
  poster.style.cssText = 'pointer-events:none;opacity:0;border-radius:inherit;' +
    'background:radial-gradient(120% 95% at 50% 60%, ' + css(mix(P.bg, P.ink, 0.06)) + ', ' + css(P.bg) + ' 70%)';
  const stage = document.createElement('div');
  stage.className = 'fxw-stage';
  stage.tabIndex = 0;
  stage.setAttribute('role', 'slider');
  stage.setAttribute('aria-label', 'Crack position between the transducers');
  stage.setAttribute('aria-valuemin', '0');
  stage.setAttribute('aria-valuemax', '100');
  stage.setAttribute('aria-valuenow', '50');
  const desc = document.createElement('span');
  desc.id = 'fx-wave3dpr-desc-' + id;
  desc.textContent = 'A simulated ultrasonic pulse crosses the cut face of a concrete slab from the transmitter to the receiver, ' +
    'scattering off the aggregate and bending around the crack. Arrow keys move the crack; Enter sends a pulse. Illustrative.';
  desc.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;';
  stage.setAttribute('aria-describedby', desc.id);
  const scope = document.createElement('canvas');
  scope.setAttribute('aria-hidden', 'true');
  scope.style.cssText = 'right:auto;bottom:auto;z-index:1;pointer-events:none;';
  const sctx = scope.getContext('2d');
  const mkTag = (txt, style) => {
    const t = document.createElement('div');
    t.className = 'fxw-tag'; t.setAttribute('aria-hidden', 'true'); t.textContent = txt; t.style.cssText = style;
    return t;
  };
  const crackTag = mkTag('‹ crack ›', 'font:650 11.5px/1 var(--display);color:#0a1622;background:var(--fx-accent);padding:4px 7px 5px;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.35);');
  const txTag = mkTag('TX', 'font:650 11px/1 var(--display);color:var(--fx-muted);letter-spacing:.04em;');
  const rxTag = mkTag('RX', 'font:650 11px/1 var(--display);color:var(--fx-muted);letter-spacing:.04em;');
  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.style.transition = 'opacity .6s';
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'fx-btn';
  btn.textContent = 'Pulse';
  btn.setAttribute('aria-label', 'Send an ultrasonic pulse');
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Crack depth';
  const range = document.createElement('input');
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-wave3dpr-depth-' + id, min: String(DMIN), max: String(DMAX), step: '1' });
  range.value = String(D0);
  lab.htmlFor = range.id;
  range.setAttribute('aria-label', 'Crack depth');
  range.setAttribute('aria-valuetext', D0 + ' millimetres, illustrative');
  const ro = document.createElement('span');
  ro.className = 'fx-readout';
  ro.title = 'Crack depth (illustrative scale)';
  ro.textContent = D0 + ' mm';
  ui.append(btn, lab, range, ro);
  if (!VID && !CAP) el.insertBefore(poster, el.firstChild);
  el.append(stage, scope, crackTag, txTag, rxTag, hint, ui, desc);
  const liveOnly = [scope, crackTag, txTag, rxTag];
  const showLiveOnly = (v) => liveOnly.forEach((n) => { n.style.visibility = v ? '' : 'hidden'; });
  if (VID) showLiveOnly(false);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  await yieldToMain();
  /* scene (CPU-side objects; they outlive any one renderer) */
  const disposables = [];
  const keep = (o) => { disposables.push(o); return o; };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(24, 4 / 3, 0.1, 80);
  const TARGET = new THREE.Vector3(0, -0.85, -0.45);
  const AZ0 = 0.3, EL0 = 0.3, DIST = 13;

  // lights: the studio HDRI (set per renderer), a warm key with soft shadows, a cool rim
  const keyDir = new THREE.Vector3(-0.5, 0.78, 0.5).normalize();
  const KEY_T = new THREE.Vector3(0, -0.9, -0.6);
  const key = new THREE.DirectionalLight(C3([255, 236, 214]), 2.7);
  key.position.copy(keyDir).multiplyScalar(9).add(KEY_T);
  key.target.position.copy(KEY_T);
  key.castShadow = true;
  key.layers.enable(31);                      // seen by the camera that only renders the shadow map at setup
  const SM = tier === 'high' ? 2048 : 1024;
  key.shadow.mapSize.set(SM, SM);
  Object.assign(key.shadow.camera, { left: -3.5, right: 3.5, top: 3.1, bottom: -3.1, near: 3, far: 16 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.bias = -0.0004; key.shadow.normalBias = 0.012; key.shadow.radius = 7; key.shadow.blurSamples = 16;
  const rim = new THREE.DirectionalLight(C3([170, 200, 255]), 1.25);
  rim.position.set(3.2, 3.0, -6.5);
  const hemi = new THREE.HemisphereLight(C3(mix(P.ink, [150, 190, 255], 0.4)), C3(mul(P.bg, 0.8)), 0);
  scene.add(key, key.target, rim, hemi);

  function canvasTex(w, h, draw, opt = {}) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = opt.linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }
  const imgTex = (img, srgb) => {
    if (!img) return null;
    const t = keep(new THREE.Texture(img));
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) t.flipY = false;   // decoded pre-flipped
    t.needsUpdate = true;
    return t;
  };
  await yieldToMain();
  const agg = makeAggregate();
  const C = P.conc;
  const stonePath = (g, pts, s, round) => {
    const n = pts.length / 2;
    g.beginPath();
    if (!round) {
      for (let k = 0; k < pts.length; k += 2) { if (k) g.lineTo(pts[k] * s, pts[k + 1] * s); else g.moveTo(pts[0] * s, pts[1] * s); }
    } else {
      for (let k = 0; k <= n; k++) {     // corners rounded a little: the curve stays within a solver cell
        const i0 = (k % n) * 2, i1 = ((k + 1) % n) * 2;
        const mx = (pts[i0] + pts[i1]) / 2 * s, my = (pts[i0 + 1] + pts[i1 + 1]) / 2 * s;
        if (k === 0) g.moveTo(mx, my); else g.quadraticCurveTo(pts[i0] * s, pts[i0 + 1] * s, mx, my);
      }
    }
    g.closePath();
  };

  // The sawn face: albedo, and a second map with height (R, for bump) and roughness (G),
  // both drawn from the same aggregate pieces that set the wave speed. Drawn in slices inside the
  // setup turn (a generator: each yield is a point where the work may pause), once; the canvases
  // are kept, so a renderer rebuilt after a GPU release only uploads them again.
  const ALB_W = tier === 'high' ? 2048 : 1024, ALB_H = Math.round(ALB_W * ASPECT);
  const secA = document.createElement('canvas'), secM = document.createElement('canvas');
  secA.width = secM.width = ALB_W; secA.height = secM.height = ALB_H;
  let sectionGen = null, sectionBuilt = false;
  function* sectionSteps() {
    const g = secA.getContext('2d'), o = secM.getContext('2d'), w = ALB_W, h = ALB_H, s = w, kpx = w / 2048;
    const rnd = mulberry32(4401);
    if (assets.mortar && assets.atlas) {
      // 1. the matrix: sand in cement paste (ambientCG Gravel043), tiled at about real scale
      const tile = Math.round(w * 0.62), ox = Math.round(rnd() * tile), oy = Math.round(rnd() * tile);
      for (let y = -oy; y < h; y += tile) for (let x = -ox; x < w; x += tile) g.drawImage(assets.mortar, x, y, tile, tile);
      o.fillStyle = 'rgb(128,150,0)'; o.fillRect(0, 0, w, h);
      yield;
      for (let i = 0, n = Math.round(w * h / 90); i < n; i++) {      // grit relief and sheen
        o.fillStyle = rnd() < 0.5 ? 'rgba(150,120,0,0.5)' : 'rgba(112,172,0,0.5)';
        o.fillRect(rnd() * w, rnd() * h, (1 + rnd() * 1.5) * kpx, (1 + rnd() * 1.5) * kpx);
        if ((i & 511) === 511) yield;
      }
      // 2. pinholes in the paste
      for (let i = 0, n = Math.round(1100 * kpx * kpx * 4); i < n; i++) {
        const x = rnd() * w, y = rnd() * h, r = (0.55 + Math.pow(rnd(), 3) * 2.4) * kpx * 1.3;
        g.beginPath(); g.arc(x, y, r, 0, TAU); g.fillStyle = 'rgba(16,15,13,0.8)'; g.fill();
        o.beginPath(); o.arc(x, y, r * 1.1, 0, TAU); o.fillStyle = 'rgb(55,235,0)'; o.fill();
        if ((i & 127) === 127) yield;
      }
      // 3. the stones, sawn and polished: a random crop of one of four granite scans each
      const A = assets.atlas, AQ = A.width / 2;
      for (const st of agg.stones) {
        const rpx = st.r * s, cx = st.x * s, cy = st.y * s;
        const pick = rnd(), quad = pick < 0.4 ? 0 : pick < 0.62 ? 1 : pick < 0.82 ? 2 : 3;
        const b = 0.36 + rnd() * 0.4, wm = st.warm;
        const tint = [255 * b * (0.96 + 0.1 * wm), 255 * b, 255 * b * (1.04 - 0.12 * wm)];
        stonePath(g, st.pts, s, true); g.lineWidth = 2.8 * kpx; g.strokeStyle = 'rgba(28,26,23,0.18)'; g.stroke();   // the paste rim (ITZ)
        stonePath(o, st.pts, s, true); o.lineWidth = 2.6 * kpx; o.strokeStyle = 'rgb(100,196,0)'; o.stroke();
        g.save();
        stonePath(g, st.pts, s, true); g.clip();
        const d = rpx * 2.7, crop = clamp(rpx * 2.2 / kpx, 18, AQ - 2);
        const sx0 = (quad % 2) * AQ + rnd() * (AQ - crop), sy0 = (quad >> 1) * AQ + rnd() * (AQ - crop);
        g.translate(cx, cy); g.rotate(rnd() * TAU);
        g.drawImage(A, sx0, sy0, crop, crop, -d / 2, -d / 2, d, d);
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.globalCompositeOperation = 'multiply';
        g.fillStyle = css(tint); g.fillRect(cx - rpx * 1.5, cy - rpx * 1.5, rpx * 3, rpx * 3);
        g.globalCompositeOperation = 'source-over';
        g.restore();
        stonePath(g, st.pts, s, true); g.lineWidth = 0.9 * kpx; g.strokeStyle = 'rgba(10,9,8,0.32)'; g.stroke();
        stonePath(o, st.pts, s, true); o.fillStyle = 'rgb(' + (140 + rnd() * 10 | 0) + ',' + (60 + rnd() * 34 | 0) + ',0)'; o.fill();
        yield;
      }
      // 4. the air voids the solver treats as hard scatterers: hemispherical pits
      for (const v of agg.voids) {
        const x = v.x * s, y = v.y * s, r = Math.max(1.8 * kpx, v.r * s);
        const gr = g.createRadialGradient(x - r * 0.2, y - r * 0.25, r * 0.1, x, y, r);
        gr.addColorStop(0, 'rgb(5,5,5)'); gr.addColorStop(0.72, 'rgb(12,11,10)'); gr.addColorStop(1, 'rgb(58,54,49)');
        g.beginPath(); g.arc(x, y, r, 0, TAU); g.fillStyle = gr; g.fill();
        g.beginPath(); g.arc(x, y, r * 0.78, 0.25, Math.PI - 0.25); g.strokeStyle = 'rgba(185,176,160,0.35)'; g.lineWidth = kpx; g.stroke();
        o.beginPath(); o.arc(x, y, r, 0, TAU); o.fillStyle = 'rgb(18,240,0)'; o.fill();
      }
      yield;
      // 5. diamond-saw marks: faint concentric arcs from the blade
      const scx = w * 0.32, scy = -w * 1.9;
      for (let i = 0; i < 70; i++) {
        const rr = w * 1.9 + rnd() * h * 1.05;
        o.beginPath(); o.arc(scx, scy, rr, Math.PI * 0.3, Math.PI * 0.7);
        o.strokeStyle = rnd() < 0.5 ? 'rgba(146,128,0,0.35)' : 'rgba(110,162,0,0.35)'; o.lineWidth = (0.8 + rnd() * 1.6) * kpx; o.stroke();
        if (rnd() < 0.5) { g.beginPath(); g.arc(scx, scy, rr, Math.PI * 0.3, Math.PI * 0.7); g.strokeStyle = 'rgba(255,255,255,0.03)'; g.lineWidth = kpx; g.stroke(); }
        if ((i & 15) === 15) yield;
      }
      yield;
      // 6. small chips along the sawn top arris
      for (let i = 0; i < 26; i++) {
        const x = rnd() * w, cw = (3 + rnd() * 9) * kpx, ch = (1.5 + rnd() * 4) * kpx, k1 = 0.6 + rnd() * 0.4;
        for (const [c2, fill] of [[g, 'rgba(24,22,19,0.75)'], [o, 'rgb(62,230,0)']]) {
          c2.beginPath(); c2.moveTo(x - cw, 0); c2.lineTo(x - cw * 0.3, ch * k1); c2.lineTo(x + cw * 0.4, ch); c2.lineTo(x + cw, 0); c2.closePath();
          c2.fillStyle = fill; c2.fill();
        }
      }
    } else {
      // procedural fallback: the live card's drawing
      const lg = g.createLinearGradient(0, 0, 0, h);
      lg.addColorStop(0, css(mul(C, 0.55))); lg.addColorStop(1, css(mul(C, 0.45)));
      g.fillStyle = lg; g.fillRect(0, 0, w, h);
      o.fillStyle = 'rgb(128,160,0)'; o.fillRect(0, 0, w, h);
      for (const st of agg.stones) {
        stonePath(g, st.pts, s, false);
        g.fillStyle = css([C[0] * st.tone * 1.3 * (0.96 + st.warm * 0.12), C[1] * st.tone * 1.3, C[2] * st.tone * 1.3 * (1.06 - st.warm * 0.18)]);
        g.fill(); g.strokeStyle = 'rgba(0,0,0,0.28)'; g.lineWidth = 0.9; g.stroke();
        stonePath(o, st.pts, s, false); o.fillStyle = 'rgb(140,80,0)'; o.fill();
        yield;
      }
      for (const v of agg.voids) { g.beginPath(); g.arc(v.x * s, v.y * s, Math.max(1.6, v.r * s), 0, TAU); g.fillStyle = 'rgba(3,3,3,0.92)'; g.fill(); }
    }
  }
  await yieldToMain();
  const sectionTex = keep(new THREE.CanvasTexture(secA));
  sectionTex.colorSpace = THREE.SRGBColorSpace; sectionTex.anisotropy = 8;
  const sectionOrmTex = keep(new THREE.CanvasTexture(secM));
  sectionOrmTex.colorSpace = THREE.NoColorSpace; sectionOrmTex.anisotropy = 8;

  // the cast faces: shared CC0 concrete (or the live card's procedural texture)
  const concA = imgTex(assets.concA, true), concN = imgTex(assets.concN, false), concM = imgTex(assets.concM, false);
  const topFallback = concA ? null : canvasTex(1024, Math.round(1024 * T / L), (g, w, h) => {
    const rnd = mulberry32(1203);
    g.fillStyle = css(mul(C, 0.8)); g.fillRect(0, 0, w, h);
    for (let i = 0; i < w * h * 0.05; i++) {
      g.fillStyle = rnd() < 0.5 ? 'rgba(0,0,0,' + (0.08 + rnd() * 0.12).toFixed(2) + ')' : css(C, 0.06 + rnd() * 0.1);
      g.fillRect(rnd() * w, rnd() * h, 1.3, 1.3);
    }
  });
  if (topFallback) { topFallback.wrapS = topFallback.wrapT = THREE.RepeatWrapping; }
  const steelA = imgTex(assets.steelA, true), steelN = imgTex(assets.steelN, false), steelM = imgTex(assets.steelM, false);
  const glowTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.16, 'rgba(255,255,255,0.6)');
    gr.addColorStop(0.42, 'rgba(255,255,255,0.16)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });
  const blobTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(0,0,0,0.8)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.42)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });

  // transducer cut-away face: housing walls, cap, backing, piezo disc with electrodes, wear plate
  const TD_TOP = 0.287, CW = 0.2035;
  const CUT_W = 256, CUT_H = Math.round(256 * TD_TOP / (2 * CW));
  const cutLayers = (g, w, h, kind) => {
    const X = (x) => (x + CW) / (2 * CW) * w, Y = (y) => (1 - y / TD_TOP) * h;
    const rect = (x0, y0, x1, y1, f) => { g.fillStyle = f; g.fillRect(X(x0), Y(y1), X(x1) - X(x0), Y(y0) - Y(y1)); };
    const rnd = mulberry32(31);
    const IN = 0.18;
    if (kind === 'glow') {
      g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
      rect(-IN, 0.022, IN, 0.062, '#fff');
      return;
    }
    const alb = kind === 'alb';
    const M = (a, rough, metal) => (alb ? a : 'rgb(0,' + Math.round(rough * 255) + ',' + Math.round(metal * 255) + ')');
    rect(-CW, 0, CW, TD_TOP, M('#c4c9cf', 0.3, 1));                     // turned stainless body, sawn through
    if (alb) {
      for (let i = 0; i < 160; i++) { g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)'; g.fillRect(0, rnd() * h, w, 1); }
      const lg = g.createLinearGradient(0, 0, w, 0);                    // the section of a tube: brighter at the walls' faces
      lg.addColorStop(0, 'rgba(0,0,0,0.25)'); lg.addColorStop(0.06, 'rgba(255,255,255,0.12)'); lg.addColorStop(0.5, 'rgba(0,0,0,0)');
      lg.addColorStop(0.94, 'rgba(255,255,255,0.12)'); lg.addColorStop(1, 'rgba(0,0,0,0.25)');
      g.fillStyle = lg; g.fillRect(0, 0, w, h);
      rect(-CW, 0.104, -0.19, 0.206, 'rgba(0,0,0,0.22)'); rect(0.19, 0.104, CW, 0.206, 'rgba(0,0,0,0.22)');   // knurled band
      for (const yy of [0.094, 0.21]) { rect(-CW, yy, -0.193, yy + 0.006, 'rgba(0,0,0,0.35)'); rect(0.193, yy, CW, yy + 0.006, 'rgba(0,0,0,0.35)'); }
    }
    rect(-CW, 0.278, CW, TD_TOP, M('#1d2024', 0.36, 0.5));             // black anodised cap
    rect(-IN, 0.062, IN, 0.262, M('#4a4d50', 0.85, 0));                 // tungsten-epoxy backing
    if (alb) for (let i = 0; i < 700; i++) { g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.3)'; g.fillRect(X(-IN) + rnd() * (X(IN) - X(-IN)), Y(0.262) + rnd() * (Y(0.062) - Y(0.262)), 2, 2); }
    rect(-IN, 0.022, IN, 0.062, M('#b9b3a3', 0.5, 0));                  // PZT disc
    rect(-IN, 0.059, IN, 0.064, M('#e2e4e7', 0.22, 1));                 // silver electrodes
    rect(-IN, 0.02, IN, 0.025, M('#e2e4e7', 0.22, 1));
    rect(-IN, 0, IN, 0.02, M('#e9e5dc', 0.35, 0));                      // alumina wear plate
    if (alb) {                                                         // the lead from the jack to the disc
      g.strokeStyle = '#b8754e'; g.lineWidth = 2.2; g.beginPath();
      g.moveTo(X(0.03), Y(0.262)); g.bezierCurveTo(X(0.06), Y(0.2), X(-0.02), Y(0.13), X(0.01), Y(0.064)); g.stroke();
      g.strokeStyle = 'rgba(0,0,0,0.4)'; g.lineWidth = 1; g.strokeRect(X(-IN), Y(0.262), X(IN) - X(-IN), Y(0.0) - Y(0.262));
    } else {
      g.strokeStyle = 'rgb(0,77,255)'; g.lineWidth = 2.2; g.beginPath();
      g.moveTo(X(0.03), Y(0.262)); g.bezierCurveTo(X(0.06), Y(0.2), X(-0.02), Y(0.13), X(0.01), Y(0.064)); g.stroke();
    }
  };
  const cutTex = canvasTex(CUT_W, CUT_H, (g, w, h) => cutLayers(g, w, h, 'alb'));
  const cutOrmTex = canvasTex(CUT_W, CUT_H, (g, w, h) => cutLayers(g, w, h, 'orm'), { linear: true });
  const cutGlowTex = canvasTex(CUT_W, CUT_H, (g, w, h) => cutLayers(g, w, h, 'glow'), { linear: true });

  await yieldToMain();
  /* materials */
  const linP = C3(P.acc);
  const sharedU = {
    uField: { value: null }, uFieldSize: { value: new THREE.Vector2(256, 116) }, uGain: { value: 0.8 },
    uPos: { value: linP }, uNeg: { value: C3(P.neg) }, uHot: { value: C3(P.hot) },
    uCrack: { value: new THREE.Vector4(0.5, D0 / D_MM, 0.004, 1 / 256) },
    uFade: { value: 0 }, uAcc: { value: linP },
  };
  const ssaoU = { uSSAO: { value: null }, uSSAOInv: { value: new THREE.Vector2(1, 1) }, uSSAOOn: { value: 0 }, uSSAODirect: { value: 0.3 } };
  // Inject into a built-in PBR material: shared pars, then code after (or before) named chunks.
  function pbr(mat, name, o = {}) {
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, ssaoU, o.uniforms || {});
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldP;\nvarying vec3 vObjP;\nvarying vec2 vUv0;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWorldP = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvObjP = transformed;\nvUv0 = uv;');
      let fs = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + PBR_PARS + (o.pars || ''));
      for (const [chunk, code] of Object.entries(o.after || {})) fs = fs.replace('#include <' + chunk + '>', '#include <' + chunk + '>\n' + code);
      for (const [chunk, code] of Object.entries(o.before || {})) fs = fs.replace('#include <' + chunk + '>', code + '\n#include <' + chunk + '>');
      fs = fs.replace('#include <aomap_fragment>', '#include <aomap_fragment>\n' + SSAO_APPLY);
      sh.fragmentShader = fs;
    };
    mat.customProgramCacheKey = () => 'wavepr-' + name;
    if (!mat.defines) mat.defines = {};
    return keep(mat);
  }
  const secU = Object.assign({}, sharedU, {
    uTx: { value: S_TX }, uBox: { value: new THREE.Vector4(0.45, 0.55, 0.01, 0.4) }, uBoxA: { value: 0.9 }, uEmis: { value: EMIS }, uProjK: { value: tier === 'high' ? PROJ_K : PROJ_K * 1.25 }, uDim: { value: tier === 'high' ? 0.7 : 0.78 },
  });
  const mSection = pbr(new THREE.MeshStandardMaterial({
    map: sectionTex, bumpMap: sectionOrmTex, bumpScale: 0.6, roughnessMap: sectionOrmTex, roughness: 1, metalness: 0,
    color: new THREE.Color(0.86, 0.83, 0.78),
  }), 'section', {
    uniforms: secU, pars: SECTION_PARS,
    after: { map_fragment: SECTION_MAP, roughnessmap_fragment: SECTION_ROUGH, normal_fragment_maps: SECTION_NORMAL, emissivemap_fragment: SECTION_EMIS },
  });
  const topU = Object.assign({}, sharedU, { uRipple: { value: 2.2 }, uTd: { value: new THREE.Vector4(S_TX, S_RX, 0, 0) }, uEmisTop: { value: 0.35 } });
  const concTint = new THREE.Color(0.6, 0.58, 0.54);
  const mTop = pbr(new THREE.MeshStandardMaterial({
    map: concA || topFallback, normalMap: concN, roughnessMap: concM, aoMap: concM, aoMapIntensity: 0.6,
    color: concA ? concTint : new THREE.Color(1, 1, 1), roughness: concM ? 1 : 0.85, metalness: 0, normalScale: new THREE.Vector2(0.9, 0.9),
  }), 'top', {
    uniforms: topU, pars: TOP_PARS,
    after: { map_fragment: TOP_MAP, roughnessmap_fragment: TOP_ROUGH, normal_fragment_maps: TOP_NORMAL, emissivemap_fragment: TOP_EMIS },
  });
  const mBody = pbr(new THREE.MeshStandardMaterial({
    map: concA || topFallback, normalMap: concN, roughnessMap: concM, aoMap: concM, aoMapIntensity: 0.6,
    color: concA ? concTint.clone().multiplyScalar(0.9) : new THREE.Color(0.9, 0.9, 0.9), roughness: concM ? 1 : 0.85, metalness: 0,
    normalScale: new THREE.Vector2(0.9, 0.9),
  }), 'body');
  const floorU = Object.assign({}, sharedU, {
    uSpill: { value: 0.9 }, uBgLin: { value: new THREE.Vector3() }, uFloorFade: { value: new THREE.Vector4(0.1, -0.7, 1.7, 4.3) },
  });
  const mFloor = pbr(new THREE.MeshStandardMaterial({ color: C3(mix(P.bg, [40, 44, 50], 0.4)), roughness: 0.9, metalness: 0, envMapIntensity: 0.3 }),
    'floor', { uniforms: floorU, pars: FLOOR_PARS, before: { opaque_fragment: FLOOR_OUT } });
  const metals = [];
  const metal = (m, name, o) => { const res = pbr(m, name, o); metals.push([res, m.metalness]); return res; };
  const steelOpt = steelA ? { map: steelA, normalMap: steelN, roughnessMap: steelM, metalnessMap: steelM, roughness: 0.85, metalness: 1, normalScale: new THREE.Vector2(0.35, 0.35) }
    : { roughness: 0.28, metalness: 1 };
  const mSteel = metal(new THREE.MeshPhysicalMaterial(Object.assign({ color: new THREE.Color(0.92, 0.93, 0.95), anisotropy: 0.55 }, steelOpt)), 'steel');
  const knurlU = (pitch, h, straight) => ({ uKnPitch: { value: pitch }, uKnH: { value: h }, uKnStraight: { value: straight } });
  const mKnurl = metal(new THREE.MeshPhysicalMaterial(Object.assign({ color: new THREE.Color(0.82, 0.83, 0.85) }, steelOpt)), 'knurl',
    { uniforms: knurlU(0.016, 0.0016, 0), pars: KNURL_PARS, after: { normal_fragment_maps: KNURL_NORMAL } });
  const mCap = metal(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.03, 0.033, 0.038), metalness: 0.55, roughness: 0.32, clearcoat: 0.35, clearcoatRoughness: 0.25 }), 'cap');
  const mNickel = metal(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.78, 0.76, 0.72), metalness: 1, roughness: 0.2 }), 'nickel');
  const mPlug = metal(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.76, 0.74, 0.7), metalness: 1, roughness: 0.24 }), 'plug',
    { uniforms: knurlU(0.011, 0.0012, 1), pars: KNURL_PARS, after: { normal_fragment_maps: KNURL_NORMAL } });
  const mRubber = pbr(new THREE.MeshStandardMaterial({ color: new THREE.Color(0.022, 0.022, 0.024), roughness: 0.6, metalness: 0 }), 'rubber');
  const braidU = { uBrLen: { value: 4.5 } };
  const mBraid = metal(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.05, 0.052, 0.056), metalness: 0.35, roughness: 0.42, sheen: 0.6, sheenRoughness: 0.4, sheenColor: new THREE.Color(0.3, 0.32, 0.35) }), 'braid',
    { uniforms: braidU, pars: BRAID_PARS, after: { normal_fragment_maps: BRAID_NORMAL } });
  const cutMat = () => pbr(new THREE.MeshStandardMaterial({
    map: cutTex, roughnessMap: cutOrmTex, metalnessMap: cutOrmTex, roughness: 1, metalness: 1,
    emissive: C3(P.acc), emissiveMap: cutGlowTex, emissiveIntensity: 0.0,
  }), 'cut');
  const mCutTx = cutMat(), mCutRx = cutMat();
  metals.push([mCutTx, 1], [mCutRx, 1]);
  // couplant gel: clear, so nearly all that shows is its reflection; it darkens what is behind a little
  const mGel = pbr(new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0.012, 0.016, 0.018), roughness: 0.035, metalness: 0, ior: 1.36, specularIntensity: 1,
    transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  }), 'gel');
  const mBlob = keep(new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, color: 0x000000, opacity: 0.6, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  const geo = (g) => keep(g);
  const TS = 1.7;                            // concrete texture tile, scene units
  const setUV = (g, f) => {
    const p = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) { const q = f(p.getX(i), p.getY(i), p.getZ(i)); uv.setXY(i, q[0], q[1]); }
    uv.needsUpdate = true;
    return g;
  };
  const aoHide = [];                         // left out of the AO depth/normal pass
  const add = (g, m, cast, recv, parent) => {
    const mesh = new THREE.Mesh(g, m);
    mesh.castShadow = !!cast; mesh.receiveShadow = !!recv;
    (parent || scene).add(mesh);
    return mesh;
  };

  await yieldToMain();
  /* floor and slab (cast edges rounded, the sawn ones sharp) */
  const FL = { x0: -9, x1: 9, z0: -7, z1: 6 };
  {
    const fg = geo(new THREE.PlaneGeometry(FL.x1 - FL.x0, FL.z1 - FL.z0));
    fg.rotateX(-Math.PI / 2); fg.translate((FL.x0 + FL.x1) / 2, -D, (FL.z0 + FL.z1) / 2);
    add(fg, mFloor, false, true);
    const bg = geo(new THREE.PlaneGeometry(L + 1.7, T + 1.6));
    bg.rotateX(-Math.PI / 2); bg.translate(0.12, -D + 0.002, -T / 2 - 0.08);
    const bl = add(bg, mBlob); bl.renderOrder = 1; aoHide.push(bl);
  }
  const r = BEV;
  const secShape = new THREE.Shape();
  secShape.moveTo(-L / 2, -D); secShape.lineTo(L / 2, -D); secShape.lineTo(L / 2, -r);
  secShape.absarc(L / 2 - r, -r, r, 0, Math.PI / 2, false);
  secShape.lineTo(-L / 2 + r, 0);
  secShape.absarc(-L / 2 + r, -r, r, Math.PI / 2, Math.PI, false);
  secShape.lineTo(-L / 2, -D);
  const secGeo = setUV(geo(new THREE.ShapeGeometry(secShape, 6)), (x, y) => [(x + L / 2) / L, (y + D) / D]);
  add(secGeo, mSection, true, true);
  {
    const tg = geo(new THREE.PlaneGeometry(L - 2 * r, T - r));
    tg.rotateX(-Math.PI / 2); tg.translate(0, 0, -(T - r) / 2);
    setUV(tg, (x, y, z) => [x / TS + 0.31, -z / TS + 0.17]);
    add(tg, mTop, true, true);
    const body = [];
    const bevel = (len, th0, axis, pos) => {
      const g = new THREE.CylinderGeometry(r, r, len, 6, 1, true, th0, Math.PI / 2);
      if (axis === 'x') g.rotateZ(Math.PI / 2); else if (axis === 'z') g.rotateX(Math.PI / 2);
      g.translate(pos[0], pos[1], pos[2]);
      return g;
    };
    body.push(setUV(bevel(L - 2 * r, Math.PI / 2, 'x', [0, -r, -T + r]), (x, y, z) => [x / TS + 0.31, (y - z) / TS]));
    for (const sg of [1, -1]) {
      body.push(setUV(bevel(T - r, sg > 0 ? Math.PI / 2 : Math.PI, 'z', [sg * (L / 2 - r), -r, -(T - r) / 2]), (x, y, z) => [-z / TS, (y + sg * x) / TS]));
      body.push(setUV(bevel(D - r, sg > 0 ? Math.PI / 2 : Math.PI, 'y', [sg * (L / 2 - r), -(D + r) / 2, -T + r]), (x, y, z) => [(x - z) / TS, y / TS]));
      const cg = new THREE.SphereGeometry(r, 6, 4, sg > 0 ? Math.PI : 1.5 * Math.PI, Math.PI / 2, 0, Math.PI / 2);
      cg.translate(sg * (L / 2 - r), -r, -T + r);
      body.push(cg);
      const eg = new THREE.PlaneGeometry(T - r, D - r);
      eg.rotateY(sg * Math.PI / 2); eg.translate(sg * L / 2, -(D + r) / 2, -(T - r) / 2);
      body.push(setUV(eg, (x, y, z) => [-sg * z / TS + 0.5, y / TS]));
    }
    const bk = new THREE.PlaneGeometry(L - 2 * r, D - r);
    bk.rotateY(Math.PI); bk.translate(0, -(D + r) / 2, -T);
    body.push(setUV(bk, (x, y) => [x / TS, y / TS]));
    body.forEach((g) => add(geo(g), mBody, true, true));
  }

  await yieldToMain();
  /* transducers: turned and cut in half by the same plane as the slab */
  const sx = (s) => (s - 0.5) * L;
  const V2 = (a) => a.map(([x, y]) => new THREE.Vector2(x, y));
  const lathe = (p, seg, full) => geo(new THREE.LatheGeometry(V2(p), seg, full ? 0 : Math.PI / 2, full ? TAU : Math.PI));
  const PROF_LO = [[0.001, 0], [0.186, 0], [0.195, 0.004], [0.2, 0.012], [0.2, 0.09], [0.195, 0.094], [0.195, 0.1], [0.2, 0.104]];
  const PROF_KN = [[0.2, 0.104], [CW, 0.107], [CW, 0.203], [0.2, 0.206]];
  const PROF_UP = [[0.2, 0.206], [0.195, 0.21], [0.195, 0.216], [0.2, 0.22], [0.2, 0.268], [0.193, 0.276], [0.186, 0.278]];
  const PROF_CAP = [[0.186, 0.278], [0.186, 0.282], [0.18, 0.286], [0.001, TD_TOP]];
  const gLo = lathe(PROF_LO, 40), gKn = lathe(PROF_KN, 64), gUp = lathe(PROF_UP, 40), gCapG = lathe(PROF_CAP, 40);
  const cutShape = new THREE.Shape();
  {
    const right = [...PROF_LO.slice(1), ...PROF_KN.slice(1), ...PROF_UP.slice(1), ...PROF_CAP.slice(1, 3)];
    cutShape.moveTo(-right[0][0], right[0][1]);
    for (const [x, y] of right) cutShape.lineTo(x, y);
    for (let i = right.length - 1; i >= 0; i--) cutShape.lineTo(-right[i][0], right[i][1]);
  }
  const gCut = setUV(geo(new THREE.ShapeGeometry(cutShape)), (x, y) => [(x + CW) / (2 * CW), y / TD_TOP]);
  const BZ = -0.095;                         // the BNC jack sits behind the cut, toward the back
  const gNut = geo(new THREE.CylinderGeometry(0.05, 0.05, 0.012, 6));
  const gPlug = lathe([[0.03, TD_TOP + 0.009], [0.044, TD_TOP + 0.011], [0.046, TD_TOP + 0.015], [0.046, TD_TOP + 0.055], [0.043, TD_TOP + 0.059], [0.03, TD_TOP + 0.061]], 28, true);
  const gFer = lathe([[0.03, TD_TOP + 0.059], [0.031, TD_TOP + 0.063], [0.031, TD_TOP + 0.085], [0.026, TD_TOP + 0.089]], 20, true);
  const BOOT0 = TD_TOP + 0.083, BOOT1 = TD_TOP + 0.175;
  const gBoot = lathe([[0.026, BOOT0], [0.033, BOOT0 + 0.004], [0.033, BOOT0 + 0.014], [0.028, BOOT0 + 0.05], [0.024, BOOT0 + 0.085], [0.023, BOOT1]], 20, true);
  const gelPts = [];
  for (let i = 0; i <= 8; i++) { const t = 1 - i / 8; gelPts.push([R_TD - 0.001 + 0.052 * t, 0.0008 + 0.017 * Math.pow(1 - t, 2.2)]); }
  const gGel = lathe(gelPts, 40);
  const tdGlow = [];
  const glowMat = () => {
    const m = keep(new THREE.SpriteMaterial({ map: glowTex, color: C3(P.acc), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0 }));
    m.toneMapped = false;
    return m;
  };
  [S_TX, S_RX].forEach((s, k) => {
    const g = new THREE.Group();
    g.position.set(sx(s), 0, 0);
    add(gLo, mSteel, true, true, g); add(gKn, mKnurl, true, true, g); add(gUp, mSteel, true, true, g); add(gCapG, mCap, true, true, g);
    add(gCut, k ? mCutRx : mCutTx, false, true, g).position.z = 0.0012;
    add(gNut, mNickel, true, true, g).position.set(0, TD_TOP + 0.006, BZ);
    add(gPlug, mPlug, true, true, g).position.z = BZ;
    add(gFer, mNickel, true, true, g).position.z = BZ;
    add(gBoot, mRubber, true, true, g).position.z = BZ;
    const gm = add(gGel, mGel, false, false, g); gm.renderOrder = 2; aoHide.push(gm);
    const dir = k === 0 ? -1 : 1;
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, BOOT1 - 0.01, BZ), new THREE.Vector3(0, BOOT1 + 0.1, BZ - 0.06),
      new THREE.Vector3(dir * 0.16, BOOT1 + 0.16, -0.55), new THREE.Vector3(dir * 0.42, 0.2, -T - 0.2),
      new THREE.Vector3(dir * 0.3, -D + 0.05, -T - 0.75), new THREE.Vector3(-dir * 0.6, -D + 0.024, -T - 1.6),   // tucked behind the slab
    ]);
    braidU.uBrLen.value = curve.getLength();
    add(geo(new THREE.TubeGeometry(curve, 120, 0.023, 10, false)), mBraid, true, true, g);
    const sp = new THREE.Sprite(glowMat());
    sp.scale.set(0.6, 0.6, 1); sp.position.set(0, 0.05, 0.03); sp.renderOrder = 3;
    g.add(sp);
    tdGlow.push(sp); aoHide.push(sp);
    scene.add(g);
  });

  // framing bounds
  const BOUNDS = [];
  for (const x of [-L / 2, L / 2]) for (const y of [-D, 0]) for (const z of [-T, 0]) BOUNDS.push(new THREE.Vector3(x, y, z));
  for (const s of [S_TX, S_RX]) BOUNDS.push(new THREE.Vector3(sx(s), H_TD + 0.36, -0.2));

  await yieldToMain();
  /* simulation passes */
  const quadGeo = geo(new THREE.BufferGeometry());
  quadGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const quadCam = new THREE.Camera();
  const simU = {
    uState: { value: null }, uMed: { value: null }, uSize: { value: new THREE.Vector2() },
    uSrc: { value: new THREE.Vector4() }, uCrack: sharedU.uCrack,
  };
  const passMat = (fs, u, vs, extra) => keep(new THREE.ShaderMaterial(Object.assign({ uniforms: u, vertexShader: vs || QUAD_VS, fragmentShader: fs, depthTest: false, depthWrite: false }, extra || {})));
  const mSim = passMat(SIM_FS, simU);
  const probeU = { uState: { value: null }, uRx: { value: new THREE.Vector2() } };
  const mProbe = passMat(PROBE_FS, probeU);
  const copyU = { uState: { value: null }, uConst: { value: new THREE.Vector4() }, uUseConst: { value: 0 } };
  const mCopy = passMat(COPY_FS, copyU);
  const quad = new THREE.Mesh(quadGeo, mSim);
  quad.frustumCulled = false;
  const passScene = new THREE.Scene();
  passScene.add(quad);

  /* post-processing passes (materials are CPU-side; targets live with the renderer) */
  const mNormal = keep(new THREE.MeshNormalMaterial());
  const gtaoU = {
    tDepth: { value: null }, tNormal: { value: null }, uProj: { value: new THREE.Matrix4() }, uInvProj: { value: new THREE.Matrix4() },
    uRes: { value: new THREE.Vector2(1, 1) }, uRadius: { value: 0.6 }, uFalloff: { value: 0.6 }, uPower: { value: 1.8 },
  };
  const mGTAO = passMat(GTAO_FS, gtaoU, POST_VS, { defines: { SLICES: tier === 'high' ? 4 : 3, STEPS: tier === 'high' ? 8 : 6 } });
  const blurU = { tAO: { value: null }, tDepth: { value: null }, uDir: { value: new THREE.Vector2() }, uRes: { value: new THREE.Vector2(1, 1) }, uNF: { value: new THREE.Vector2(0.1, 80) } };
  const mBlur = passMat(AOBLUR_FS, blurU, POST_VS);
  const bdU = { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThresh: { value: new THREE.Vector2(BLOOM.thresh, BLOOM.knee) }, uFirst: { value: 1 } };
  const mBloomDown = passMat(BLOOM_DOWN_FS, bdU, POST_VS);
  const buU = { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uWeight: { value: 1 } };
  const mBloomUp = passMat(BLOOM_UP_FS, buU, POST_VS, { blending: THREE.AdditiveBlending, transparent: true });
  const outU = {
    tColor: { value: null }, tBloom: { value: null }, uExposure: { value: EXPO }, uBloom: { value: BLOOM.strength },
    uVig: { value: 0.16 }, uGrain: { value: CAP ? 0 : 0.016 }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) },
    uLook: { value: new THREE.Vector2(LOOK.pow, LOOK.sat) },
  };
  const mOut = passMat(OUTPUT_FS, outU, POST_VS);
  await yieldToMain();
  // background values that leave the tone mapper as exactly the card colour
  const bgTarget = P.bg.map(srgbToLin);
  const bgPost = invAgx(bgTarget, LOOK).map((v) => v / EXPO);
  const bgLite = invAgx(bgTarget, null).map((v) => v / EXPO);
  const clearPost = new THREE.Color(bgPost[0], bgPost[1], bgPost[2]);
  const clearLite = C3(P.bg);

  await yieldToMain();
  /* state */
  let W = 0, H = 0, dpr = 1, narrow = false, dprScale = 1;
  let renderer = null, glCanvas = null, gpuGen = 0, releasing = false, envTex = null, shaderFailed = false;
  let mode = 'gpu';                         // 'gpu' or 'cpu'
  let post = null, shadowDirty = true;
  let gpuReady = false, building = false, buildGen = 0, rebuildWanted = false, hdrTex = null;
  const shadowCam = new THREE.PerspectiveCamera();
  let sim = null;                           // per-grid data (kept across renderers)
  let rtA = null, rtB = null, rtSnap = null, rtProbe = null;
  let cpu = null;
  let posF = 0.5, posT = 0.5, dep = D0, depT = D0;
  const box = { x0: 0, x1: 0, q1: 0, init: false, settled: false };
  let pulseId = 0, step = 0, readFrom = 0, simOn = false, fading = false, fade = 0, acc = 0;
  let nextPulseAt = 0, autoTimer = 0, changedAt = -1, lastPulseAt = -1;
  let glowTx = 0, glowRx = 0, rxEnv = 0;
  let onScreen = false, near = false, docVisible = !document.hidden, raf = 0, lastT = 0;
  let dragging = false, pid = -1, dragOff = 0, hover = false, touched = false;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  let snapReady = false, ffTarget = 0, ffStill = 0, ffPending = false;
  let crackTagW = 64, crackTagH = 20;
  let perfT = [], perfLevel = 0, aoOn = true, smaaOn = true;
  // pre-rendered video and waking the live scene
  let wantLive = !VID, warm = false, revealed = false, revealing = false, revealAt = 0;
  let scripted = false, sched = 0, capOn = false, syncProbe = !!CAP, deferProbe = false, urgent = false;
  let userPos = null, userDep = null, pendingPulse = false, attractOn = VID, shownDep = D0;
  // scope
  let traceM = null, traceR = null, liveN = 0, liveR = 0, refDone = false, refPeak = 0;
  let pickM = -1, pickRef = -1, delayTxt = '', scopeDirty = true;
  let SX0 = 0, SY0 = 0, SW = 0, SH = 0, sdpr = 1;
  const scopeBg = document.createElement('canvas');
  const tmpV = new THREE.Vector3();

  const gridFor = (w) => (mode === 'cpu' ? 160 : w >= 460 ? 256 : 192);
  function setupGrid(NX) {
    if (sim && sim.medTex) sim.medTex.dispose();
    const NY = Math.round(NX * ASPECT);
    const lamC = NX * LAMBDA, f0 = C_MORT / lamC;
    const m = buildMedium(NX, NY, agg);
    sim = {
      NX, NY, ...m, rate: NX * RATE_K, win: Math.round(NX * WIN_K), f0, t0: 1.25 / f0,
      txC: S_TX * NX - 0.5, rxC: Math.round(S_RX * NX - 0.5),
      sx2: 1 / Math.pow(0.012 * NX, 2), sy2: 1 / Math.pow(1.4 * NX / 256, 2),
      amp: 0.55 * Math.sqrt(256 / NX),
      dtUs: C_MORT * (D_MM / NY) / V_MM_US,
    };
    sim.medTex = new THREE.DataTexture(m.med, NX, NY, THREE.RGBAFormat, THREE.FloatType);
    sim.medTex.minFilter = sim.medTex.magFilter = THREE.NearestFilter;
    sim.medTex.needsUpdate = true;
    simU.uMed.value = sim.medTex;
    simU.uSize.value.set(NX, NY);
    simU.uSrc.value.set(sim.txC, 0, sim.sx2, sim.sy2);
    probeU.uRx.value.set(sim.rxC, NY - 1);
    sharedU.uFieldSize.value.set(NX, NY);
    traceM = new Float32Array(sim.win); traceR = new Float32Array(sim.win);
    liveN = liveR = 0; refDone = false; refPeak = 0; pickM = pickRef = -1; delayTxt = '';
    updateCrackU();
  }
  function wavelet(n) {
    if (n > 2.6 * sim.t0) return 0;
    const a = Math.pow(Math.PI * sim.f0 * (n - sim.t0), 2);
    return (1 - 2 * a) * Math.exp(-a);
  }
  let posU = -1, depU = -1;                  // crack values last sent to the shaders
  function updateCrackU() {
    posU = posF; depU = dep;
    const s = S_MIN + (S_MAX - S_MIN) * posF;
    sharedU.uCrack.value.set(s, dep / D_MM, 0.0028 + 0.0045 * dep / DMAX, 1.0 / (sim ? sim.NX : 256));
    if (cpu) cpu.crackDirty = true;
  }

  /* CPU solver (used when float render targets are unavailable) */
  function cpuSetup() {
    const N = sim.NX * sim.NY;
    cpu = {
      a: new Float32Array(N), ap: new Float32Array(N), b: new Float32Array(N), bp: new Float32Array(N),
      ck: new Uint8Array(N), crackDirty: true, srcX: new Float32Array(sim.NX), refOn: !refDone,
      snap: new Float32Array(N), show: new Float32Array(N),
    };
    for (let i = 0; i < sim.NX; i++) cpu.srcX[i] = Math.exp(-Math.pow(i - sim.txC, 2) * sim.sx2);
    cpu.tex = new THREE.DataTexture(cpu.show, sim.NX, sim.NY, THREE.RedFormat, THREE.FloatType);
    cpu.tex.minFilter = cpu.tex.magFilter = THREE.NearestFilter;
    cpu.tex.needsUpdate = true;
  }
  function cpuCrack() {
    const { NX, NY } = sim, ck = cpu.ck, u = sharedU.uCrack.value;
    ck.fill(0);
    for (let j = 0; j < NY; j++) {
      const q = (NY - 1 - j + 0.5) / NY;
      if (q > u.y) continue;
      const f = clamp(q / Math.max(u.y, 1e-4), 0, 1), hw = Math.max(u.w, u.z * Math.pow(1 - f, 0.85)), xc = u.x + crackWander(q);
      for (let i = 0; i < NX; i++) if (Math.abs((i + 0.5) / NX - xc) <= hw) ck[j * NX + i] = 1;
    }
    cpu.crackDirty = false;
  }
  function cpuStep(src) {
    if (cpu.crackDirty) cpuCrack();
    const { NX, NY, C2, G, HARD } = sim, { a, ap, b, bp, ck, srcX } = cpu, refOn = cpu.refOn;
    for (let j = 0; j < NY; j++) {
      const r0 = j * NX, rd = (j > 0 ? j - 1 : 0) * NX, ru = (j < NY - 1 ? j + 1 : NY - 1) * NX;
      const depth = NY - 1 - j, srow = src && depth < 5 ? src * Math.exp(-depth * depth * sim.sy2) : 0;
      for (let i = 0; i < NX; i++) {
        const q = r0 + i, il = i > 0 ? q - 1 : q, ir = i < NX - 1 ? q + 1 : q, qd = rd + i, qu = ru + i;
        const c2 = C2[q], g = G[q], s = srow ? srow * srcX[i] : 0;
        const u = a[q];
        let nu = (2 - g) * u - (1 - g) * ap[q] + c2 * (a[il] + a[ir] + a[qd] + a[qu] - 4 * u) + s;
        if (HARD[q] || ck[q]) nu = 0;
        ap[q] = nu;
        if (refOn) {
          const w = b[q];
          let nw = (2 - g) * w - (1 - g) * bp[q] + c2 * (b[il] + b[ir] + b[qd] + b[qu] - 4 * w) + s;
          if (HARD[q]) nw = 0;
          bp[q] = nw;
        }
      }
    }
    let t = cpu.a; cpu.a = cpu.ap; cpu.ap = t;
    t = cpu.b; cpu.b = cpu.bp; cpu.bp = t;
  }
  function cpuProbe() {
    const row = (sim.NY - 1) * sim.NX + sim.rxC;
    let m = 0, rr = 0;
    for (let i = -2; i <= 2; i++) { m += cpu.a[row + i]; rr += cpu.b[row + i]; }
    return [m * 0.2, rr * 0.2];
  }
  function cpuClear() { cpu.a.fill(0); cpu.ap.fill(0); cpu.b.fill(0); cpu.bp.fill(0); }

  /* GPU passes */
  function pass(mat, target) {
    quad.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(passScene, quadCam);
  }
  function gpuClear() {
    copyU.uState.value = null;
    copyU.uUseConst.value = 1; copyU.uConst.value.set(0, 0, 0, 0);
    pass(mCopy, rtA); pass(mCopy, rtB);
    copyU.uUseConst.value = 0;
  }
  function makeRTs() {
    const opt = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping, depthBuffer: false, stencilBuffer: false, generateMipmaps: false };
    rtA = new THREE.WebGLRenderTarget(sim.NX, sim.NY, opt);
    rtB = new THREE.WebGLRenderTarget(sim.NX, sim.NY, opt);
    rtSnap = new THREE.WebGLRenderTarget(sim.NX, sim.NY, opt);
    rtProbe = new THREE.WebGLRenderTarget(sim.win + 8, 1, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false, generateMipmaps: false });
    rtProbe.scissorTest = true;
  }
  function freeRTs() {
    for (const rt of [rtA, rtB, rtSnap, rtProbe]) if (rt) rt.dispose();
    rtA = rtB = rtSnap = rtProbe = null;
  }
  const unpack = (hi, lo) => ((hi * 256 + lo) / 65535 * 2 - 1) * PACK;
  function probeAt(k, src) {
    probeU.uState.value = src.texture;
    rtProbe.viewport.set(k, 0, 1, 1); rtProbe.scissor.set(k, 0, 1, 1);
    pass(mProbe, rtProbe);
  }
  // Float render targets: the extension must exist and a test value must survive a round trip.
  function floatTargetsWork() {
    const ext = renderer.extensions;
    if (!(ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float'))) return false;
    try {
      copyU.uState.value = null;
      copyU.uUseConst.value = 1; copyU.uConst.value.set(-0.6875, 0, 1.25, 0);
      pass(mCopy, rtA);
      copyU.uUseConst.value = 0;
      probeAt(0, rtA);
      const buf = new Uint8Array(4);
      renderer.readRenderTargetPixels(rtProbe, 0, 0, 1, 1, buf);
      renderer.setRenderTarget(null);
      const a = unpack(buf[0], buf[1]), b = unpack(buf[2], buf[3]);
      return Math.abs(a + 0.6875) < 3e-3 && Math.abs(b - 1.25) < 3e-3;
    } catch (err) { return false; }
  }

  /* post-processing targets */
  const rtOpt = (type, filter, extra) => Object.assign({ type, format: THREE.RGBAFormat, minFilter: filter, magFilter: filter, depthBuffer: false,
    stencilBuffer: false, generateMipmaps: false, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping }, extra || {});
  function makePost() {
    const LIN = THREE.LinearFilter;
    post = { w: 0, h: 0, bloom: [], cam: new Float64Array(32), aoValid: false };
    post.main = new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.HalfFloatType, LIN, { depthBuffer: true, samples: tier === 'low' ? 4 : 0 }));
    const dt = new THREE.DepthTexture(1, 1);
    dt.type = THREE.UnsignedIntType;
    post.aoPre = new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.UnsignedByteType, THREE.NearestFilter, { depthBuffer: true, depthTexture: dt }));
    post.ao0 = new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.UnsignedByteType, LIN));
    post.ao1 = new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.UnsignedByteType, LIN));
    for (let i = 0, n = tier === 'high' ? 5 : 4; i < n; i++) post.bloom.push(new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.HalfFloatType, LIN)));
    if (tier === 'high' && mods.SMAAPass) {
      post.smaa = new mods.SMAAPass();
      post.smaa.clear = true; post.smaa.renderToScreen = true;
      post.ldr = new THREE.WebGLRenderTarget(1, 1, rtOpt(THREE.UnsignedByteType, LIN));
    }
    resizePost();
  }
  function resizePost() {
    if (!post || !W) return;
    const w = Math.max(1, Math.floor(W * dpr)), h = Math.max(1, Math.floor(H * dpr));
    if (w === post.w && h === post.h) return;
    post.w = w; post.h = h;
    post.main.setSize(w, h);
    const aw = Math.max(1, w >> 1), ah = Math.max(1, h >> 1);
    post.aoPre.setSize(aw, ah); post.ao0.setSize(aw, ah); post.ao1.setSize(aw, ah);
    let bw = w, bh = h;
    for (const rt of post.bloom) { bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1); rt.setSize(bw, bh); }
    if (post.smaa) { post.ldr.setSize(w, h); post.smaa.setSize(w, h); }
    gtaoU.uRes.value.set(aw, ah); blurU.uRes.value.set(aw, ah);
    ssaoU.uSSAOInv.value.set(1 / w, 1 / h);
    outU.uRes.value.set(w, h);
    post.aoValid = false;
  }
  function freePost() {
    if (!post) return;
    for (const rt of [post.main, post.aoPre, post.ao0, post.ao1, post.ldr, ...post.bloom]) if (rt) rt.dispose();
    if (post.aoPre.depthTexture) post.aoPre.depthTexture.dispose();
    if (post.smaa) post.smaa.dispose();
    post = null;
    ssaoU.uSSAO.value = null; ssaoU.uSSAOOn.value = 0;
  }
  // GTAO is recomputed only when the camera moves (or the size changes): the scene itself is still.
  function aoStale() {
    if (!post.aoValid) return true;
    const a = camera.matrixWorld.elements, b = camera.projectionMatrix.elements, c = post.cam;
    for (let i = 0; i < 16; i++) if (c[i] !== a[i] || c[16 + i] !== b[i]) return true;
    return false;
  }
  function renderAO() {
    const rr = renderer;
    aoHide.forEach((o) => { o.visible = false; });
    scene.overrideMaterial = mNormal;
    rr.setClearColor(0x000000, 1);
    rr.setRenderTarget(post.aoPre);
    rr.render(scene, camera);
    scene.overrideMaterial = null;
    aoHide.forEach((o) => { o.visible = true; });
    rr.setClearColor(clearPost, 1);
    gtaoU.tDepth.value = post.aoPre.depthTexture; gtaoU.tNormal.value = post.aoPre.texture;
    gtaoU.uProj.value.copy(camera.projectionMatrix); gtaoU.uInvProj.value.copy(camera.projectionMatrixInverse);
    pass(mGTAO, post.ao0);
    blurU.tDepth.value = post.aoPre.depthTexture; blurU.uNF.value.set(camera.near, camera.far);
    blurU.tAO.value = post.ao0.texture; blurU.uDir.value.set(1, 0); pass(mBlur, post.ao1);
    blurU.tAO.value = post.ao1.texture; blurU.uDir.value.set(0, 1); pass(mBlur, post.ao0);
    ssaoU.uSSAO.value = post.ao0.texture; ssaoU.uSSAOOn.value = 1;
    post.cam.set(camera.matrixWorld.elements, 0); post.cam.set(camera.projectionMatrix.elements, 16);
    post.aoValid = true;
  }
  function renderPost() {
    const rr = renderer;
    rr.autoClear = true;
    if (aoOn && aoStale()) renderAO();
    if (shadowDirty) { rr.shadowMap.needsUpdate = true; shadowDirty = false; }
    rr.setRenderTarget(post.main);
    rr.render(scene, camera);
    // bloom: threshold + downsample chain, then tent upsample added back up the chain
    const b = post.bloom;
    bdU.tSrc.value = post.main.texture; bdU.uTexel.value.set(1 / post.w, 1 / post.h); bdU.uFirst.value = 1;
    pass(mBloomDown, b[0]);
    bdU.uFirst.value = 0;
    for (let i = 1; i < b.length; i++) { bdU.tSrc.value = b[i - 1].texture; bdU.uTexel.value.set(1 / b[i - 1].width, 1 / b[i - 1].height); pass(mBloomDown, b[i]); }
    rr.autoClear = false;
    for (let i = b.length - 1; i > 0; i--) { buU.tSrc.value = b[i].texture; buU.uTexel.value.set(1 / b[i].width, 1 / b[i].height); pass(mBloomUp, b[i - 1]); }
    rr.autoClear = true;
    outU.tColor.value = post.main.texture; outU.tBloom.value = b[0].texture;
    outU.uTime.value = (outU.uTime.value + 0.6180339) % 97;
    if (post.smaa && smaaOn) { pass(mOut, post.ldr); post.smaa.render(rr, null, post.ldr); }
    else pass(mOut, null);
    rr.setRenderTarget(null);
  }

  /* GPU lifecycle. Setup runs inside a scheduler turn, in chunks: none blocks the main thread for
     long, and a release, teardown or context loss in the middle cancels it cleanly. */
  const ABORT = { abort: true };
  const SLICE_MS = 12;
  async function createGPU() {
    if (renderer || dead) return;
    if (building) { rebuildWanted = true; return; }
    building = true; rebuildWanted = false; gpuReady = false;
    const my = ++buildGen;
    const alive = () => !dead && near && my === buildGen;
    const done = await slot(el);
    let ok = false;
    try {
      await buildGPU(alive);
      ok = true;
    } catch (err) {
      if (err !== ABORT) {
        building = false;
        if (renderer) { gpuReady = false; releaseGPU(false); }
        throw err;
      }
    } finally {
      building = false;
      done();
      if (!ok && renderer) releaseGPU(gpuReady ? undefined : false);   // cancelled part-way (keep a still if it was showing)
      if (rebuildWanted && !renderer && near && !dead) {
        rebuildWanted = false;
        setTimeout(() => createGPU().catch(gpuFailed), 0);
      }
    }
  }
  function gpuFailed(err) {
    console.warn('[wave3d-pr] WebGL figure failed; showing the 2D figure.', err);
    setTimeout(() => fallback(el), 0);
  }
  async function buildGPU(alive) {
    // once a visitor has asked for the live scene, chunks no longer wait for a frame each
    const step = async () => { await (urgent ? macroYield() : yieldToMain()); if (!alive()) throw ABORT; };
    // Run a generator's work in slices of a few milliseconds.
    const sliced = async (gen) => {
      let t = performance.now();
      for (let r = gen.next(); !r.done; r = gen.next()) {
        if (performance.now() - t > SLICE_MS) { await step(); t = performance.now(); }
      }
    };
    if (!alive()) throw ABORT;
    // 1. the cut face (once; kept across renderers)
    if (!sectionBuilt) {
      if (!sectionGen) sectionGen = sectionSteps();
      await sliced(sectionGen);
      sectionBuilt = true;
      sectionTex.needsUpdate = true; sectionOrmTex.needsUpdate = true;
      await step();
    }
    // 1b. the HDRI, decoded in slices (once; kept across renderers)
    if (!hdrTex && assets.hdrBuf) {
      const out = {};
      try { await sliced(rgbeSteps(assets.hdrBuf, THREE.DataUtils.toHalfFloat, out)); }
      catch (err) {
        if (err === ABORT) throw err;
        try { Object.assign(out, new mods.HDRLoader().setDataType(THREE.HalfFloatType).parse(assets.hdrBuf)); } catch (e) { out.data = null; }
      }
      if (out.data) {
        hdrTex = new THREE.DataTexture(out.data, out.width, out.height, THREE.RGBAFormat, THREE.HalfFloatType);
        Object.assign(hdrTex, { colorSpace: THREE.LinearSRGBColorSpace, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, flipY: true });
        hdrTex.needsUpdate = true;
      }
      await step();
    }
    // 2. the renderer (drawn off-page until the first frame is ready)
    glCanvas = document.createElement('canvas');
    glCanvas.setAttribute('aria-hidden', 'true');
    glCanvas.style.pointerEvents = 'none';
    glCanvas.dataset.engine = 'three.js r' + THREE.REVISION;
    const rr = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: false, stencil: false, powerPreference: 'default' });
    if (!rr.capabilities.isWebGL2) { rr.dispose(); glCanvas = null; throw new Error('WebGL2 unavailable'); }
    renderer = rr;
    gpuGen++;
    shaderFailed = false;
    rr.outputColorSpace = THREE.SRGBColorSpace;
    rr.toneMapping = THREE.NoToneMapping;
    rr.shadowMap.enabled = true;
    rr.shadowMap.autoUpdate = false;
    shadowDirty = true;
    rr.debug.onShaderError = (gl, prog, vs, fs) => {
      shaderFailed = true;
      console.warn('[wave3d-pr] shader error', gl.getShaderInfoLog(vs) || '', gl.getShaderInfoLog(fs) || '', gl.getProgramInfoLog(prog) || '');
    };
    glCanvas.addEventListener('webglcontextlost', onContextLost);
    await step();
    // 3. solver buffers, and the float-target test (its two small passes compiled first)
    mode = 'gpu';
    sizeRenderer();
    if (!sim || sim.NX !== gridFor(W)) setupGrid(gridFor(W));
    makeRTs();
    const compileQuad = async (m, target) => {
      quad.material = m;
      rr.setRenderTarget(target);
      await rr.compileAsync(passScene, quadCam);
      rr.setRenderTarget(null);
      await step();
    };
    await compileQuad(mCopy, rtA);
    await compileQuad(mProbe, rtProbe);
    if (!floatTargetsWork()) {
      mode = 'cpu';
      freeRTs();
      if (sim.NX !== gridFor(W)) setupGrid(gridFor(W));
      cpuSetup();
    }
    el.dataset.fxSolver = mode;
    const hdr = mode === 'gpu';              // half-float targets: HDR post, VSM shadows, PMREM
    rr.shadowMap.type = hdr ? THREE.VSMShadowMap : THREE.PCFShadowMap;
    await step();
    // 4. the environment: PMREM shader, then the prefiltered map, in separate chunks
    if (hdr) {
      let pm = null;
      try {
        pm = new THREE.PMREMGenerator(rr);
        if (hdrTex) {
          pm.compileEquirectangularShader();
          await step();
          envTex = pm.fromEquirectangular(hdrTex).texture;
          hdrTex.dispose();
        } else if (mods.RoomEnvironment) {
          const room = new mods.RoomEnvironment();
          envTex = pm.fromScene(room, 0.04).texture;
          if (room.dispose) room.dispose();
        }
      } catch (err) { if (err === ABORT) throw err; envTex = null; }
      finally { if (pm) pm.dispose(); }
      await step();
    }
    scene.environment = envTex;
    scene.environmentIntensity = hdrTex ? ENV_I : 0.45;
    scene.environmentRotation.set(0, ENV_ROT, 0);
    hemi.intensity = envTex ? 0 : 0.9;
    metals.forEach(([m, mt]) => { m.metalness = envTex ? mt : Math.min(mt, 0.35); });  // no reflections to show without it
    if (hdr) {
      makePost();
      rr.setClearColor(clearPost, 1);
      floorU.uBgLin.value.set(bgPost[0], bgPost[1], bgPost[2]);
    } else {
      rr.toneMapping = THREE.AgXToneMapping;
      rr.toneMappingExposure = EXPO;
      rr.setClearColor(clearLite, 1);
      floorU.uBgLin.value.set(bgLite[0], bgLite[1], bgLite[2]);
    }
    sizeRenderer();
    applyFieldMode();
    await step();
    // 5. shaders, one pass per chunk (compiled in parallel where KHR_parallel_shader_compile exists)
    if (mode === 'gpu') { await compileQuad(mSim, rtA); gpuClear(); rr.setRenderTarget(null); }
    else cpuClear();
    if (post) {
      await compileQuad(mGTAO, post.ao0);
      await compileQuad(mBlur, post.ao1);
      await compileQuad(mBloomDown, post.bloom[0]);
      await compileQuad(mBloomUp, post.bloom[1]);
      await compileQuad(mOut, post.smaa ? post.ldr : null);
      if (post.smaa) {
        await compileQuad(post.smaa._materialEdges, post.smaa._edgesRT);
        await compileQuad(post.smaa._materialWeights, post.smaa._weightsRT);
        await compileQuad(post.smaa._materialBlend, null);
      }
      const nScene = new THREE.Scene();
      nScene.add(new THREE.Mesh(quadGeo, mNormal));
      rr.setRenderTarget(post.aoPre);
      await rr.compileAsync(nScene, camera);
      await step();
    }
    // the scene's materials, a few objects per slice (lights come from the whole scene), all
    // compiling in parallel; then wait until every program is ready
    {
      const pending = [];
      let t = performance.now();
      for (const o of scene.children) {
        if (!(o.isMesh || o.isGroup || o.isSprite)) continue;
        rr.setRenderTarget(post ? post.main : null);
        pending.push(rr.compileAsync(o, camera, scene));
        if (performance.now() - t > SLICE_MS) { rr.setRenderTarget(null); await step(); t = performance.now(); }
      }
      rr.setRenderTarget(null);
      await Promise.all(pending);
      await step();
    }
    // 6. textures, one upload per chunk
    const uploads = [sectionTex, sectionOrmTex, concA, concN, concM, topFallback, steelA, steelN, steelM, cutTex, cutOrmTex, cutGlowTex,
      glowTex, blobTex, sim && sim.medTex, cpu && cpu.tex];
    for (const t of uploads) { if (t) { rr.initTexture(t); await step(); } }
    // 7. the shadow map (its VSM programs compile here): a pass whose camera sees only the key light
    rr.setRenderTarget(post ? post.main : null);
    shadowCam.copy(camera); shadowCam.layers.set(31);
    rr.shadowMap.needsUpdate = true; shadowDirty = false;
    rr.render(scene, shadowCam);
    rr.setRenderTarget(null);
    await step();
    if (shaderFailed) throw new Error('shader compile error');
    // 8. the first frame: GTAO, then each object's first draw (uniform set-up) a few at a time with
    //    the rest hidden, then the whole frame; only then is the canvas shown
    updateScene();
    {
      const objs = [];
      scene.traverse((o) => { if (o.isMesh || o.isSprite) objs.push(o); });
      const vis = objs.map((o) => o.visible);
      let t = performance.now();
      for (let i = 0; i < objs.length; i++) {
        objs.forEach((o, k) => { o.visible = k === i; });
        rr.setRenderTarget(post ? post.main : null);
        rr.render(scene, camera);                 // geometry upload and first draw
        if (post) {                               // ... and its GTAO pre-pass draw
          aoHide.forEach((o) => { o.visible = false; });
          scene.overrideMaterial = mNormal;
          rr.setRenderTarget(post.aoPre);
          rr.render(scene, camera);
          scene.overrideMaterial = null;
          aoHide.forEach((o) => { o.visible = true; });
        }
        objs.forEach((o, k) => { o.visible = vis[k]; });
        if (performance.now() - t > SLICE_MS) { rr.setRenderTarget(null); await step(); t = performance.now(); }
      }
      rr.setRenderTarget(null);
      await step();
    }
    if (post) { renderAO(); rr.setRenderTarget(null); await step(); }
    // 9. warm-up, still off the page: one solver step and receiver probe, then a whole frame with
    //    every post pass; wait (without blocking) until the GPU has finished all of it, so this
    //    figure's GPU work never overlaps the next figure's setup
    if (mode === 'gpu') {
      simU.uState.value = rtA.texture; simU.uSrc.value.y = 0;
      pass(mSim, rtB); probeAt(0, rtB); gpuClear(); rr.setRenderTarget(null);
      await step();
    }
    // with a video (and in the capture) the scope opens with the full "no crack" trace, as the
    // video's does: run one pulse through the uncracked copy now, in slices
    if (VID || CAP) await runReference(step);
    simOn = false; fade = 0; fading = false; snapReady = false; box.init = false;
    gpuReady = true;
    renderNow();
    if (shaderFailed) { gpuReady = false; throw new Error('shader compile error'); }
    gpuReady = false;
    await gpuIdle(rr);
    await step();
    if (CAP) await capFonts();
    // 10. swap the canvas in (for the poster; with a video, hidden over it until reveal()) and draw
    //     the first frame in the same task
    gpuReady = true;
    layout();                                 // picks up any size change made during setup
    renderNow();
    if (VID) {
      glCanvas.classList.add('fx-live');
      el.insertBefore(glCanvas, window.FXVideo.video(el).nextSibling);
    } else if (CAP) el.insertBefore(glCanvas, el.firstChild);
    else {
      el.insertBefore(glCanvas, poster.nextSibling);
      poster.style.opacity = '0';
    }
    await gpuIdle(rr);                        // the slot is released only once this frame is done too
    if (!alive()) throw ABORT;
    if (CAP) { capReady(); return; }
    if (VID) { if (wantLive) reveal(); return; }
    if (rm) startStill();
    else if (onScreen) nextPulseAt = performance.now() + 350;
    kick();
  }
  // Resolve once the GPU has executed everything submitted so far (a fence, polled without blocking).
  function gpuIdle(rr) {
    const gl = rr.getContext();
    return new Promise((resolve) => {
      let sync = null;
      try { sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); } catch (err) { resolve(); return; }
      if (!sync) { resolve(); return; }
      const t0 = performance.now();
      const poll = () => {
        let r;
        try { r = gl.clientWaitSync(sync, 0, 0); } catch (err) { r = gl.ALREADY_SIGNALED; }
        if (r === gl.TIMEOUT_EXPIRED && performance.now() - t0 < 1000 && !gl.isContextLost()) { setTimeout(poll, 4); return; }
        try { gl.deleteSync(sync); } catch (err) { /* context gone */ }
        resolve();
      };
      poll();
    });
  }
  function applyFieldMode() {
    const manual = mode === 'cpu';
    for (const m of [mSection, mTop, mFloor]) {
      const had = 'FIELD_MANUAL' in m.defines;
      if (had !== manual) { if (manual) m.defines.FIELD_MANUAL = ''; else delete m.defines.FIELD_MANUAL; m.needsUpdate = true; }
    }
    sharedU.uField.value = manual ? cpu.tex : rtA.texture;
  }
  function releaseGPU(snapshot) {
    if (building) { buildGen++; return; }      // cancels the setup in progress; it cleans up after itself
    if (!renderer) return;
    if (snapshot !== false && gpuReady && !VID) {
      try {
        renderNow();
        poster.width = glCanvas.width; poster.height = glCanvas.height;
        poster.getContext('2d').drawImage(glCanvas, 0, 0);
        poster.style.opacity = '1';
      } catch (err) { /* keep whatever the poster had */ }
    }
    releasing = true;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = 0; }
    gpuGen++;
    freeRTs();
    freePost();
    if (cpu) { cpu.tex.dispose(); cpu = null; }
    if (sim && sim.medTex) sim.medTex.dispose();
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (envTex) { envTex.dispose(); envTex = null; scene.environment = null; }
    if (hdrTex) hdrTex.dispose();
    for (const k of ['map', 'mapPass']) if (key.shadow[k]) { key.shadow[k].dispose(); key.shadow[k] = null; }
    try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ }
    glCanvas.removeEventListener('webglcontextlost', onContextLost);
    glCanvas.remove();
    renderer = null; glCanvas = null; releasing = false; gpuReady = false;
    simOn = false; fade = 0; snapReady = false; ffPending = false;
    if (VID) {                                   // back to the video until the next touch
      wantLive = false; warm = false; revealed = false; revealing = false; scripted = false; syncProbe = false;
      deferProbe = false; urgent = false;
      userPos = userDep = null; pendingPulse = false;
      hover = false; dragging = false; parX = parY = parTX = parTY = 0;
      showLiveOnly(false);
      window.FXVideo.unreveal(el);
      attractOn = true; shownDep = -1; attractSync();
    }
  }
  function onContextLost(e) {
    e.preventDefault();
    if (releasing) return;
    console.warn('[wave3d-pr] WebGL context lost; keeping a still until it can come back.');
    setTimeout(() => {
      if (dead) return;
      releaseGPU(false);
      poster.style.opacity = '1';
      if (near && !VID) createGPU().catch(gpuFailed);   // with a video: rebuilt on the next touch
    }, 0);
  }

  /* sizing and framing */
  function sizeRenderer() {
    if (!renderer || !W) return;
    const cap = mode === 'gpu' ? DPR_POST : W < 480 ? 1.5 : 2;
    dpr = CAP ? CAP.dpr || 2 : Math.max(0.6, Math.min(cap, window.devicePixelRatio || 1) * dprScale);
    renderer.setPixelRatio(dpr);
    renderer.setSize(W, H, false);
    resizePost();
  }
  function placeCamera(az, elv) {
    camera.position.set(
      TARGET.x + DIST * Math.cos(elv) * Math.sin(az),
      TARGET.y + DIST * Math.sin(elv),
      TARGET.z + DIST * Math.cos(elv) * Math.cos(az));
    camera.lookAt(TARGET);
    camera.updateMatrixWorld();
  }
  function frameCamera() {
    camera.aspect = W / H;
    camera.clearViewOffset();
    placeCamera(AZ0, EL0);
    camera.updateProjectionMatrix();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of BOUNDS) {
      tmpV.copy(p).project(camera);
      const px = (tmpV.x * 0.5 + 0.5) * W, py = (0.5 - tmpV.y * 0.5) * H;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
    const uiH = ui.offsetHeight || 40;
    const rx0 = 8, rx1 = W - 8, ry0 = SY0 + SH + (narrow ? 4 : 8), ry1 = H - (uiH + 12) * (narrow ? 0.8 : 0.62);
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    camera.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    camera.updateProjectionMatrix();
  }
  function layout() {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return false;
    W = w; H = h;
    narrow = W < 420;
    hint.textContent = narrow ? 'Drag the crack' : 'Drag the crack, change its depth';
    hint.style.display = W < 250 ? 'none' : '';
    lab.style.display = W < 400 ? 'none' : '';
    txTag.style.display = rxTag.style.display = W < 360 ? 'none' : '';
    const pad = clamp(W * 0.03, 10, 16);
    const hintR = hint.style.display === 'none' ? 0 : 14 + hint.offsetWidth;
    SX0 = Math.round(Math.max(W * 0.42, hintR + 14)); SW = Math.round(W - pad) - SX0;
    SY0 = Math.round(pad); SH = Math.round(clamp(H * 0.25, 58, 120));   // proportional up to 480 px: the 4:3 video is rendered at 640x480
    crackTagW = crackTag.offsetWidth || 64; crackTagH = crackTag.offsetHeight || 20;
    layoutScope();
    frameCamera();
    if (renderer && gpuReady && sim && mode === 'gpu' && sim.NX !== gridFor(W)) {
      // grid size class changed: rebuild the solver buffers (cheap)
      freeRTs(); setupGrid(gridFor(W)); makeRTs(); applyFieldMode(); gpuClear(); renderer.setRenderTarget(null);
      simOn = false; fade = 0; snapReady = false;
      if (rm) startStill(); else nextPulseAt = performance.now() + 200;
    }
    sizeRenderer();
    return true;
  }

  /* oscilloscope overlay */
  function scopeGeom() {
    const head = 22, px0 = 12, px1 = SW - 12, py0 = head + 6, py1 = SH - 8;
    return { head, px0, px1, py0, py1, yc: (py0 + py1) / 2, amp: (py1 - py0) * 0.46 };
  }
  function layoutScope() {
    sdpr = Math.min(2, window.devicePixelRatio || 1);
    scope.width = Math.max(1, Math.round(SW * sdpr)); scope.height = Math.max(1, Math.round(SH * sdpr));
    Object.assign(scope.style, { left: SX0 + 'px', top: SY0 + 'px', width: SW + 'px', height: SH + 'px' });
    scopeBg.width = scope.width; scopeBg.height = scope.height;
    const g = scopeBg.getContext('2d');
    g.setTransform(sdpr, 0, 0, sdpr, 0, 0);
    rrect(g, 0, 0, SW, SH, 12); g.fillStyle = 'rgba(5,12,20,0.86)'; g.fill();
    g.save(); rrect(g, 0, 0, SW, SH, 12); g.clip();
    const lg = g.createLinearGradient(0, 0, 0, SH);
    lg.addColorStop(0, 'rgba(34,58,80,0.45)'); lg.addColorStop(1, 'rgba(8,18,28,0.05)');
    g.fillStyle = lg; g.fillRect(0, 0, SW, SH);
    const { px0, px1, py0, py1, yc } = scopeGeom();
    g.lineWidth = 1; g.strokeStyle = 'rgba(255,255,255,0.055)'; g.beginPath();
    for (let c = 0; c <= 10; c++) { const x = Math.round(px0 + (px1 - px0) * c / 10) + 0.5; g.moveTo(x, py0); g.lineTo(x, py1); }
    for (let c = 0; c <= 4; c++) { const y = Math.round(py0 + (py1 - py0) * c / 4) + 0.5; g.moveTo(px0, y); g.lineTo(px1, y); }
    g.stroke();
    g.strokeStyle = P.line; g.beginPath(); g.moveTo(px0, Math.round(yc) + 0.5); g.lineTo(px1, Math.round(yc) + 0.5); g.stroke();
    g.restore();
    rrect(g, 0.5, 0.5, SW - 1, SH - 1, 11.5); g.strokeStyle = 'rgba(255,255,255,0.1)'; g.lineWidth = 1; g.stroke();
    g.font = FONT; g.textBaseline = 'alphabetic'; g.textAlign = 'left'; g.fillStyle = css(P.muted);
    g.fillText('RX', px0, 21);
    if (SW > 250) { g.font = FONT_S; g.fillStyle = css(P.muted, 0.7); g.fillText('illustrative', px0 + 26, 21); }
    scopeDirty = true;
  }
  function drawTrace(c, arr, n, g, norm, dx) {
    const { yc, amp, py0, py1, px0, px1 } = g;
    const stp = Math.max(1, (arr.length - 1) / Math.max(1, (px1 - px0) * 1.5));
    const Y = (i) => clamp(yc - arr[i] * norm * amp, py0 - 3, py1 + 3);
    c.beginPath();
    c.moveTo(px0, Y(0));
    for (let f = stp; f < n - 1; f += stp) { const i = Math.floor(f); c.lineTo(px0 + i * dx, Y(i)); }
    c.lineTo(px0 + (n - 1) * dx, Y(n - 1));
  }
  function drawScope() {
    scopeDirty = false;
    const c = sctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, scope.width, scope.height);
    c.drawImage(scopeBg, 0, 0);
    c.setTransform(sdpr, 0, 0, sdpr, 0, 0);
    if (!sim) return;
    const g = scopeGeom(), win = sim.win, dx = (g.px1 - g.px0) / (win - 1);
    const norm = 1 / peakNorm();
    c.lineJoin = 'round'; c.lineCap = 'round';
    const nR = refDone ? win : liveR;
    if (nR > 1) { drawTrace(c, traceR, nR, g, norm, dx); c.strokeStyle = css(P.muted, 0.45); c.lineWidth = 1; c.stroke(); }
    if (liveN > 1) {
      drawTrace(c, traceM, liveN, g, norm, dx);
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = css(P.acc, 0.22); c.lineWidth = 4; c.stroke();
      c.globalCompositeOperation = 'source-over';
      c.strokeStyle = css(P.hot); c.lineWidth = 1.4; c.stroke();
      if (simOn && liveN < win && !rm) {
        const x = g.px0 + (liveN - 1) * dx, y = clamp(g.yc - traceM[liveN - 1] * norm * g.amp, g.py0 - 3, g.py1 + 3);
        const gr = c.createRadialGradient(x, y, 0, x, y, 10);
        gr.addColorStop(0, css(P.acc, 0.9)); gr.addColorStop(1, css(P.acc, 0));
        c.globalCompositeOperation = 'lighter'; c.fillStyle = gr; c.fillRect(x - 10, y - 10, 20, 20);
        c.globalCompositeOperation = 'source-over';
      }
    }
    // first arrivals: no crack (muted) and cracked (accent)
    const mark = (k, col, big) => {
      const x = Math.round(g.px0 + k * dx) + 0.5, s = big ? 4 : 3;
      c.fillStyle = col;
      c.beginPath(); c.moveTo(x - s, g.py0 - 1); c.lineTo(x + s, g.py0 - 1); c.lineTo(x, g.py0 + s); c.closePath(); c.fill();
    };
    if (pickRef >= 0) mark(pickRef, css(P.muted, 0.8), false);
    if (pickM >= 0) mark(pickM, css(P.acc), true);
    if (SW > 200 && pickRef >= 0 && !narrow) {
      const tx = g.px0 + pickRef * dx + 6;
      c.font = FONT_S; c.textAlign = 'left'; c.textBaseline = 'alphabetic'; c.fillStyle = css(P.muted, 0.75);
      if (tx < g.px1 - 120) c.fillText('no crack', tx, g.py1 - 2);
    }
    if (delayTxt) { c.font = FONT; c.textAlign = 'right'; c.textBaseline = 'alphabetic'; c.fillStyle = css(P.acc); c.fillText(delayTxt, g.px1, 21); }
  }

  /* pulses */
  function pulse() {
    if (!renderer || !gpuReady || !sim) return;
    resetPulse();
  }
  function resetPulse() {
    pulseId++;
    step = 0; readFrom = 0; simOn = true; fading = false; fade = 1; acc = 0; delayTxt = '';
    liveN = 0; pickM = -1; rxEnv = 0;
    traceM.fill(0);
    if (!refDone) { traceR.fill(0); liveR = 0; }
    if (mode === 'gpu') { gpuClear(); renderer.setRenderTarget(null); }
    else { cpuClear(); cpu.refOn = !refDone; }
    const now = performance.now();
    lastPulseAt = now;
    nextPulseAt = now + AUTO_PERIOD * 1000;
    scopeDirty = true;
  }
  // A still for reduced motion: run the model to the moment the bent wave heads for the
  // receiver, keep that field, then finish the window for the trace.
  function startStill() {
    if (!renderer || !gpuReady || !sim) return;
    pulse();
    const NX = sim.NX, cu = sharedU.uCrack.value, dc = cu.y * sim.NY;
    const rTip = Math.hypot((cu.x - S_TX) * NX, dc), rTR = Math.hypot((S_RX - cu.x) * NX, dc);
    ffStill = Math.round(sim.t0 + (rTip + 0.55 * rTR) / 0.52);
    ffTarget = sim.win;
    ffPending = true;
    kick();
  }
  function simStep() {
    const src = sim.amp * wavelet(step);
    if (mode === 'gpu') {
      simU.uState.value = rtA.texture;
      simU.uSrc.value.y = src;
      pass(mSim, rtB);
      const t = rtA; rtA = rtB; rtB = t;
      if (step < sim.win) probeAt(step, rtA);
    } else {
      cpuStep(src);
      if (step < sim.win) {
        const [m, rr] = cpuProbe();
        traceM[step] = m;
        if (cpu.refOn) { traceR[step] = rr; liveR = step + 1; }
        liveN = step + 1;
        onSamples(step, step + 1);
      }
    }
    if (!rm) glowTx = Math.max(glowTx * 0.985, Math.min(1, Math.abs(wavelet(step)) * 1.2));
    step++;
    if (ffPending && step === ffStill) snapshot();
  }
  function snapshot() {
    if (mode === 'gpu') { copyU.uState.value = rtA.texture; copyU.uUseConst.value = 0; pass(mCopy, rtSnap); }
    else cpu.snap.set(cpu.a);
    snapReady = true;
  }
  // Read back this frame's receiver samples asynchronously, so the GPU never stalls.
  function readProbe(sync) {
    if (mode !== 'gpu') return;
    // replaying: read in batches (each read stalls the GPU), except where the early fade is decided
    if (deferProbe && !sync && !(simOn && !fading && step > 0.55 * sim.win)) return;
    sync = sync || syncProbe;
    const k1 = Math.min(step, sim.win), k0 = readFrom;
    if (k1 <= k0) return;
    readFrom = k1;
    const n = k1 - k0, buf = new Uint8Array(n * 4), gen = gpuGen, pidAt = pulseId, rt = rtProbe;
    const done = () => {
      if (gen !== gpuGen || pidAt !== pulseId || dead) return;
      const ref = !refDone;
      for (let i = 0; i < n; i++) {
        traceM[k0 + i] = unpack(buf[i * 4], buf[i * 4 + 1]);
        if (ref) traceR[k0 + i] = unpack(buf[i * 4 + 2], buf[i * 4 + 3]);
      }
      liveN = Math.max(liveN, k1);
      if (ref) liveR = Math.max(liveR, k1);
      onSamples(k0, k1);
      if (!raf && renderer) { drawScope(); }
    };
    try {
      if (sync) { renderer.readRenderTargetPixels(rt, k0, 0, n, 1, buf); done(); }
      else renderer.readRenderTargetPixelsAsync(rt, k0, 0, n, 1, buf).then(done, () => { /* context went away */ });
    } catch (err) {
      try { renderer.readRenderTargetPixels(rt, k0, 0, n, 1, buf); done(); } catch (e) { /* ignore */ }
    }
  }
  function onSamples(k0, k1) {
    scopeDirty = true;
    if (!refDone) {
      for (let i = k0; i < k1; i++) { const a = Math.abs(traceR[i]); if (a > refPeak) refPeak = a; }
      if (liveR >= sim.win) {
        refDone = true;
        if (cpu) cpu.refOn = false;
        pickRef = firstBreak(traceR, sim.win);
      }
    }
    for (let i = k0; i < k1; i++) rxEnv = Math.max(rxEnv * 0.995, Math.abs(traceM[i]));
    // the cracked trace is picked once the window that can hold its first arrival is in
    if (pickM < 0 && refDone && pickRef >= 0 && liveN >= Math.min(sim.win, pickRef + pickSpan())) {
      pickM = firstBreak(traceM, Math.min(sim.win, pickRef + pickSpan()));
    }
    if (pickM >= 0 && pickRef >= 0) {
      const d = Math.max(0, (pickM - pickRef) * sim.dtUs);
      delayTxt = (narrow ? 'Δt ' : 'delay ') + '+' + d.toFixed(1) + ' µs';
    }
  }
  // Scope full scale: the no-crack direct arrival, once seen (a typical value before that).
  function peakNorm() { return refDone ? refPeak : Math.max(refPeak, 0.5); }
  // First break: where the trace first reaches an eighth of its largest early swing, so a
  // weak bent arrival is timed the same way as the strong direct one.
  const pickSpan = () => Math.round(sim.NX * 0.8);
  function firstBreak(arr, n) {
    let pk = 0;
    for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(arr[i]));
    const thr = 0.12 * pk;
    for (let i = 0; i < n; i++) if (Math.abs(arr[i]) > thr) return i;
    return -1;
  }

  /* per-frame update */
  function advance(dt) {
    const now = performance.now();
    posF = rm ? posT : easeTo(posF, posT, 20, 2e-4, dt);
    dep = rm ? depT : easeTo(dep, depT, 14, 0.03, dt);
    if (posU !== posF || depU !== dep) updateCrackU();
    // the tracker box lags a little behind the crack, like a detector would
    const cu = sharedU.uCrack.value, hw = Math.max(cu.z, cu.w) + 0.022;
    const tx0 = cu.x - hw, tx1 = cu.x + hw, tq1 = cu.y + 0.04;
    if (!box.init || rm) { box.x0 = tx0; box.x1 = tx1; box.q1 = tq1; box.init = true; }
    else {
      const b = 1 - Math.exp(-dt * 11);
      box.x0 += (tx0 - box.x0) * b; box.x1 += (tx1 - box.x1) * b; box.q1 += (tq1 - box.q1) * b;
      if (Math.abs(tx0 - box.x0) < 1e-4 && Math.abs(tx1 - box.x1) < 1e-4 && Math.abs(tq1 - box.q1) < 1e-4) { box.x0 = tx0; box.x1 = tx1; box.q1 = tq1; }
    }
    box.settled = box.x0 === tx0 && box.x1 === tx1 && box.q1 === tq1;
    // automatic pulses while on screen, and a fresh pulse shortly after the crack changes
    if (renderer && !rm && !scripted) {
      if (onScreen && docVisible && now >= nextPulseAt) pulse();
      else if (changedAt > 0 && now - changedAt > 320 && !dragging) { if (changedAt > lastPulseAt) pulse(); changedAt = -1; }
    }
    if (renderer && rm && changedAt > 0 && now - changedAt > 160 && !dragging) { changedAt = -1; startStill(); }
    // the solver
    if (renderer && simOn) {
      renderer.autoClear = false;
      if (ffPending) {
        const n = Math.min(ffTarget - step, 260);
        for (let i = 0; i < n; i++) simStep();
        if (step >= ffTarget) { ffPending = false; simOn = false; }
      } else {
        acc += dt * sim.rate;
        const n = Math.min(Math.floor(acc), 26);
        acc -= n; if (acc > 4) acc = 0;
        for (let i = 0; i < n; i++) simStep();
        if (!fading && step >= sim.win) fading = true;
        if (!fading && refDone && step > 0.6 * sim.win && rxEnv < 0.012 * refPeak) fading = true;
        if (fading) { fade -= dt / 0.45; if (fade <= 0) { fade = 0; simOn = false; fading = false; } }
      }
      renderer.autoClear = true;
      if (mode === 'gpu') renderer.setRenderTarget(null);
      readProbe();
    }
    if (!simOn || rm) { glowTx *= Math.exp(-dt / 0.12); if (glowTx < 0.003) glowTx = 0; }
    const rxT = simOn && !rm && liveN > 0 ? clamp(Math.abs(traceM[liveN - 1]) / peakNorm(), 0, 1.2) : 0;
    glowRx = rxT > glowRx ? glowRx + (rxT - glowRx) * (1 - Math.exp(-dt / 0.03)) : glowRx * Math.exp(-dt / 0.22);
    if (glowRx < 0.003) glowRx = 0;
    if (!rm && !scripted && !(VID && now - revealAt < 500)) {   // the camera holds the video's view through the crossfade
      parX += (parTX - parX) * (1 - Math.exp(-dt / 0.4)); parY += (parTY - parY) * (1 - Math.exp(-dt / 0.4));
      if (Math.abs(parX - parTX) < 1e-3) parX = parTX;
      if (Math.abs(parY - parTY) < 1e-3) parY = parTY;
    }
  }

  function updateScene() {
    const cu = sharedU.uCrack.value;
    secU.uBox.value.set(box.x0, box.x1, 0.012, box.q1);
    secU.uBoxA.value = dragging || hover ? 1 : 0.85;
    if (rm || ffPending) {
      sharedU.uFade.value = snapReady ? 1 : 0;
      if (snapReady) sharedU.uField.value = mode === 'gpu' ? rtSnap.texture : cpu.tex;
    } else {
      sharedU.uFade.value = simOn ? fade : 0;
      sharedU.uField.value = mode === 'gpu' ? rtA.texture : cpu.tex;
    }
    if (mode === 'cpu' && cpu) { cpu.show.set((rm || ffPending) && snapReady ? cpu.snap : cpu.a); cpu.tex.needsUpdate = true; }
    topU.uTd.value.z = glowTx; topU.uTd.value.w = glowRx;
    tdGlow[0].material.opacity = Math.min(1, glowTx * 0.35);
    tdGlow[1].material.opacity = Math.min(1, glowRx * 0.35);
    mCutTx.emissiveIntensity = 3.2 * glowTx;
    mCutRx.emissiveIntensity = 3.2 * glowRx;
    placeCamera(AZ0 + parX * 0.05, EL0 - parY * 0.03);
    const pct = String(Math.round(posF * 100));
    if (stage.getAttribute('aria-valuenow') !== pct) {
      stage.setAttribute('aria-valuenow', pct);
      stage.setAttribute('aria-valuetext', pct + ' percent of the way from the transmitter side to the receiver side');
    }
    // labels follow their 3D anchors
    tmpV.set((cu.x - 0.5) * L, 0, 0).project(camera);
    const cxp = (tmpV.x * 0.5 + 0.5) * W, cyp = (0.5 - tmpV.y * 0.5) * H;
    crackTag.style.transform = 'translate(' + Math.round(cxp - crackTagW / 2) + 'px,' + Math.round(cyp - crackTagH - 16) + 'px)';
    crackTag.style.opacity = touched && !dragging && !hover ? '0.75' : '1';
    for (const [tag, s] of [[txTag, S_TX], [rxTag, S_RX]]) {
      tmpV.set((s - 0.5) * L, H_TD + 0.13, 0).project(camera);
      const x = (tmpV.x * 0.5 + 0.5) * W, y = (0.5 - tmpV.y * 0.5) * H;
      tag.style.transform = 'translate(' + Math.round(x - 8) + 'px,' + Math.round(y - 12) + 'px)';
    }
  }

  function renderNow() {
    if (!renderer || !gpuReady || !W) return;
    updateScene();
    if (post) renderPost();
    else {
      if (shadowDirty) { renderer.shadowMap.needsUpdate = true; shadowDirty = false; }
      renderer.setRenderTarget(null);
      renderer.autoClear = true;
      renderer.render(scene, camera);
    }
    if (scopeDirty) drawScope();
  }

  function busy() {
    if (dead || !renderer || !gpuReady) return false;
    if (dragging || simOn) return true;
    if (posF !== posT || dep !== depT || !box.settled) return true;
    if (glowTx > 0 || glowRx > 0) return true;
    if (!rm && (parX !== parTX || parY !== parTY)) return true;
    return changedAt > 0;
  }
  // Adaptive quality for a slow GPU (the post stack is fill-bound): when the median frame interval
  // over about a second of animation is above 22 ms, step down one level, without a new context:
  // first the render scale, then GTAO, then SMAA, then the scale once more.
  const PERF_STEPS = [
    () => { dprScale = 0.82; sizeRenderer(); },
    () => { dprScale = 0.68; sizeRenderer(); },
    () => { aoOn = false; ssaoU.uSSAOOn.value = 0; },
    () => { smaaOn = false; },
    () => { dprScale = 0.55; sizeRenderer(); },
  ];
  function watchPerf(dtMs) {
    if (!post || perfLevel >= PERF_STEPS.length) return;
    if (dtMs > 250) { perfT.length = 0; return; }     // a stall (tab switch, GC), not the frame rate
    perfT.push(dtMs);
    if (perfT.length < 60) return;
    const med = perfT.slice().sort((a, b) => a - b)[perfT.length >> 1];
    perfT.length = 0;
    if (med > 22) PERF_STEPS[perfLevel++]();
  }
  function frameLoop(now) {
    raf = 0;
    if (dead || !renderer || !gpuReady || (VID && !revealed)) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    if (lastT) watchPerf(now - lastT);
    const dt = clamp(lastT ? (now - lastT) / 1000 : 1 / 60, 0, 0.05);
    lastT = now;
    advance(dt);
    renderNow();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else { lastT = 0; armAuto(); }
  }
  function kick() {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = 0; }
    if (CAP || (VID && !revealed)) return;
    if (raf || dead || !renderer || !gpuReady || !onScreen || !docVisible || !W) return;
    lastT = 0;
    raf = requestAnimationFrame(frameLoop);
  }
  function armAuto() {
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = 0;
    if (CAP || (VID && !revealed)) return;
    if (rm || dead || !renderer || !gpuReady || !onScreen || !docVisible) return;
    autoTimer = setTimeout(() => { autoTimer = 0; kick(); }, Math.max(30, nextPulseAt - performance.now()));
  }

  /* input */
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), hit = new THREE.Vector3();
  const planeZ = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), planeY = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  function pick(e) {
    const rc = stage.getBoundingClientRect();
    ndc.set(((e.clientX - rc.left) / rc.width) * 2 - 1, -((e.clientY - rc.top) / rc.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    let onSlab = false, x = null;
    if (ray.ray.intersectPlane(planeZ, hit)) {
      x = hit.x;
      if (hit.x > -L / 2 && hit.x < L / 2 && hit.y > -D && hit.y < 0.12) onSlab = true;
    }
    if (!onSlab && ray.ray.intersectPlane(planeY, hit) && hit.x > -L / 2 && hit.x < L / 2 && hit.z > -T && hit.z < 0.05) { onSlab = true; x = hit.x; }
    return { x, onSlab };
  }
  const sFromX = (x) => clamp(((x / L + 0.5) - S_MIN) / (S_MAX - S_MIN), 0, 1);
  const crackX = () => (sharedU.uCrack.value.x - 0.5) * L;
  const nearCrack = (p) => p.onSlab && p.x != null && Math.abs(p.x - crackX()) < 0.22;
  function setPos(t) {
    t = clamp(t, 0, 1);
    // before the live scene is in, the move is applied once it has taken over (and leaves a replay
    // in progress alone)
    if (VID && !revealed) { userPos = t; if (revealing) return; }
    posT = t;
    if (rm) posF = posT;
    changedAt = performance.now();
    kick();
  }
  // Pulse button / Enter: before the live scene is in, remember it for reveal()
  function doPulse() {
    touched = true;
    if (VID && !revealed) { pendingPulse = true; return; }
    if (rm) startStill(); else pulse();
    kick();
  }
  on(stage, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const p = pick(e);
    if (!p.onSlab) return;
    dragOff = nearCrack(p) ? p.x - crackX() : 0;
    dragging = true; touched = true; pid = e.pointerId;
    hint.style.opacity = '0';
    setPos(sFromX(p.x - dragOff));
    try { stage.setPointerCapture(pid); } catch (err) { /* ignore */ }
    stage.style.cursor = 'grabbing';
    kick();
  });
  on(stage, 'pointermove', (e) => {
    if (dragging && e.pointerId === pid) {
      const p = pick(e);
      if (p.x != null) setPos(sFromX(p.x - dragOff));
      return;
    }
    if (e.pointerType === 'mouse' && W) {
      const rc = el.getBoundingClientRect();
      parTX = clamp(((e.clientX - rc.left) / rc.width) * 2 - 1, -1, 1);
      parTY = clamp(((e.clientY - rc.top) / rc.height) * 2 - 1, -1, 1);
      const p = pick(e), h = nearCrack(p);
      hover = h;
      stage.style.cursor = h ? 'grab' : p.onSlab ? 'pointer' : 'default';
      if (!rm) kick(); else if (renderer && !raf) renderNow();
    }
  });
  const endDrag = (e) => {
    if (!dragging || (e && e.pointerId !== pid)) return;
    dragging = false; pid = -1;
    stage.style.cursor = hover ? 'grab' : 'default';
    changedAt = performance.now();
    kick();
  };
  on(stage, 'pointerup', endDrag);
  on(stage, 'pointercancel', (e) => { if (VID && !revealed) userPos = null; endDrag(e); });   // e.g. a finger that scrolls the page
  on(stage, 'lostpointercapture', endDrag);
  on(stage, 'pointerleave', (e) => { if (e.pointerType === 'mouse') { hover = false; parTX = 0; parTY = 0; kick(); } });
  on(stage, 'keydown', (e) => {
    let t = VID && !revealed && userPos != null ? userPos : posT;
    const k = e.shiftKey ? 0.1 : 0.03;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') t -= k;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') t += k;
    else if (e.key === 'Home') t = 0;
    else if (e.key === 'End') t = 1;
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doPulse(); return; }
    else return;
    e.preventDefault();
    touched = true;
    setPos(t);
  });
  on(btn, 'click', doPulse);
  on(range, 'input', () => {
    attractOn = false;
    const v = clamp(parseFloat(range.value) || D0, DMIN, DMAX);
    shownDep = Math.round(v);
    ro.textContent = Math.round(v) + ' mm';
    range.setAttribute('aria-valuetext', Math.round(v) + ' millimetres, illustrative');
    if (VID && !revealed) { userDep = v; if (revealing) return; }
    depT = v;
    if (rm) dep = depT;
    touched = true;
    changedAt = performance.now();
    kick();
  });

  /* ── pre-rendered video: the attract script, and handing over to the live scene ── */
  // The script's crack setting changes at the start of each cycle (already settled by then) and at
  // MOVE_AT, after the wave has died away; a pulse fires at the start of each cycle.
  function schedTarget(n) {
    const f = n % PERIOD, k = Math.floor(f / CYC), ph = f % CYC;
    return ph === 0 ? SCRIPT[k] : ph === MOVE_AT ? SCRIPT[(k + 1) % SCRIPT.length] : null;
  }
  function setSettled(c) {
    posF = posT = c.pos; dep = depT = c.dep; updateCrackU();
    box.init = false; glowTx = glowRx = 0; changedAt = -1;
    simOn = false; fading = false; fade = 0; ffPending = false;
  }
  // One 1/60 s step of the script: exactly what the capture renders, frame by frame.
  function schedStep() {
    const f = sched % PERIOD, tg = schedTarget(f);
    if (tg) { posT = tg.pos; depT = tg.dep; }
    if (f % CYC === 0) resetPulse();
    advance(1 / 60);
    sched++;
  }
  // The crack along the script (no GPU needed): for the live controls over the video, and for
  // grabbing the crack where the video shows it. atab[2n], atab[2n + 1]: position and depth after n steps.
  let atab = null;
  function attractTable() {
    atab = new Float32Array(PERIOD * 2);
    let p = SCRIPT[0].pos, d = SCRIPT[0].dep, pT = p, dT = d;
    for (let pass = 0; pass < 2; pass++) {
      for (let n = 0; n < PERIOD; n++) {
        const tg = schedTarget(n);
        if (tg) { pT = tg.pos; dT = tg.dep; }
        p = easeTo(p, pT, 20, 2e-4, 1 / 60); d = easeTo(d, dT, 14, 0.03, 1 / 60);
        if (pass) { const i = (n + 1) % PERIOD; atab[2 * i] = p; atab[2 * i + 1] = d; }
      }
    }
  }
  // Steps since the script's first pulse for the frame the video is showing, 1..PERIOD.
  function videoSched() {
    const n = (VIDEO_T0 + Math.floor(window.FXVideo.time(el) * 60 + 1e-3) + 1) % PERIOD;
    return n === 0 ? PERIOD : n;
  }
  // While the video plays, the slider, readout and the crack the pointer can grab follow it.
  function attractSync() {
    if (!VID || !attractOn || !atab || revealed || revealing) return;
    const n = videoSched() % PERIOD, p = atab[2 * n], d = atab[2 * n + 1];
    if (p !== posF || d !== dep) { posF = posT = p; dep = depT = d; updateCrackU(); }
    showDepth(d);
  }
  function showDepth(d) {
    const r = Math.round(d);
    if (r === shownDep) return;
    shownDep = r;
    range.value = String(r);
    ro.textContent = r + ' mm';
    range.setAttribute('aria-valuetext', r + ' millimetres, illustrative');
  }
  // One pulse through the uncracked copy (the "no crack" scope trace), in slices; its cracked trace
  // is not shown.
  async function runReference(yld) {
    if (refDone || !sim) return;
    resetPulse();
    renderer.autoClear = false;
    let t = performance.now();
    while (step < sim.win) {
      simStep();
      if (yld && performance.now() - t > SLICE_MS) {
        renderer.autoClear = true; renderer.setRenderTarget(null);
        await yld();
        renderer.autoClear = false; t = performance.now();
      }
    }
    renderer.autoClear = true;
    if (mode === 'gpu') { renderer.setRenderTarget(null); readProbe(true); }
    simOn = false; fade = 0; fading = false; glowTx = glowRx = 0; rxEnv = 0;
    liveN = 0; pickM = -1; delayTxt = ''; traceM.fill(0); scopeDirty = true;
    if (mode === 'gpu') { gpuClear(); renderer.setRenderTarget(null); } else cpuClear();
  }
  // Replay the script from the last pulse to the frame the video shows (the model is deterministic),
  // in slices, catching up with the video as it plays on meanwhile.
  async function replayToVideo(ok) {
    scripted = true; syncProbe = true; deferProbe = true;
    const target = () => { let a = videoSched(); while (a < sched - CYC) a += PERIOD; return a; };
    try {
      const n = videoSched(), k = Math.floor((n - 1) / CYC);
      setSettled(SCRIPT[k]);
      sched = k * CYC;
      let t = performance.now(), guard = 0;
      for (let tgt = n; sched < tgt && guard < 2 * PERIOD; tgt = target(), guard++) {
        schedStep();
        if (performance.now() - t > 10) {
          renderer.setRenderTarget(null);
          readProbe(true);
          await macroYield();
          if (!ok()) return false;
          t = performance.now();
        }
      }
      if (mode === 'gpu') { renderer.setRenderTarget(null); readProbe(true); }
    } finally { scripted = false; syncProbe = false; deferProbe = false; }
    // carry on with the video's rhythm: the next automatic pulse comes when the video's would
    const s0 = Math.floor((sched - 1) / CYC) * CYC, now = performance.now();
    lastPulseAt = now - (sched - s0) * 1000 / 60;
    nextPulseAt = lastPulseAt + AUTO_PERIOD * 1000;
    return true;
  }
  // A crack moved or deepened before the live scene was in takes effect now.
  function applyUser() {
    let any = false;
    if (userPos != null) { posT = userPos; any = true; }
    if (userDep != null) { depT = userDep; any = true; }
    userPos = userDep = null;
    return any;
  }
  // Fade the live scene in over the video, from the frame the video is showing: the same moment
  // of the same pulse when the visitor just touched the card; with Pulse, a fresh pulse on the
  // crack the video shows; a moved crack or a new depth eases in from the video's crack, and a
  // fresh pulse follows.
  async function reveal() {
    if (!VID || revealed || revealing || !renderer || !gpuReady) return;
    revealing = true;
    parX = parY = 0;
    const gen = gpuGen;
    const ok = () => !dead && !!renderer && gpuGen === gen && revealing;
    if (rm) { applyUser(); pendingPulse = false; startStill(); }
    else if (pendingPulse) {
      const n = videoSched() % PERIOD;
      setSettled({ pos: atab[2 * n], dep: atab[2 * n + 1] });
      applyUser();
      pendingPulse = false;
      pulse();
    } else {
      if (!(await replayToVideo(ok)) || !ok()) { revealing = false; return; }
      if (applyUser()) changedAt = performance.now();
      if (pendingPulse) { pendingPulse = false; pulse(); }   // Pulse pressed while the replay ran
    }
    revealing = false; revealed = true; revealAt = performance.now();
    lastT = 0;
    shownDep = -1; showDepth(depT);              // the slider shows the live crack from here on
    showLiveOnly(true);
    renderNow();
    window.FXVideo.reveal(el, glCanvas);
    kick();
  }
  function wake(kind) {
    if (dead) return;
    if (kind === 'go') {
      // the controls keep following the video until the live scene takes over (unless the visitor
      // takes the slider)
      wantLive = true; urgent = true;
      if (renderer && gpuReady) reveal();
      else if (!renderer) createGPU().catch(gpuFailed);   // reveal() follows the build
    } else if (!renderer) { warm = true; createGPU().catch(gpuFailed); }
  }

  /* capture (tools/capture/capture.mjs) */
  // The capture stage does not load the site's web font: fetch it, so the baked labels match the
  // live controls.
  async function capFonts() {
    const faces = [FONT, FONT_S, '650 11.5px Archivo', '650 11px Archivo'];
    const tmo = (ms) => new Promise((r) => setTimeout(r, ms));
    if (!document.fonts.check(FONT)) {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..700&display=swap';
      document.head.appendChild(l);
      await Promise.race([new Promise((r) => { l.onload = l.onerror = r; }), tmo(8000)]);
    }
    try { await Promise.race([Promise.all(faces.map((f) => document.fonts.load(f))), tmo(8000)]); } catch (err) { /* fallback font */ }
    if (!document.fonts.check(FONT)) console.warn('[wave3d-pr] capture: Archivo did not load; the labels use the fallback font');
  }
  function capReady() {
    near = true; onScreen = true;
    window.__capInfo = { frames: PERIOD, period: PERIOD, crossfade: 0, t0: VIDEO_T0 };
    window.__capBegin = () => {
      scripted = true; syncProbe = true;
      setSettled(SCRIPT[0]);
      sched = 0;
      for (let i = 0; i < VIDEO_T0; i++) schedStep();
      if (mode === 'gpu') renderer.setRenderTarget(null);
      capOn = true;
    };
    const loop = () => {
      if (dead || !renderer) return;
      requestAnimationFrame(loop);
      if (capOn) schedStep();
      renderNow();
    };
    renderNow();
    el.dataset.capLive = '1';
    requestAnimationFrame(loop);
  }

  /* lifecycle */
  let resizeObs = null;
  const ios = [];
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (autoTimer) clearTimeout(autoTimer);
    if (resizeObs) resizeObs.disconnect();
    ios.forEach((o) => o.disconnect());
    cleanups.forEach((f) => f());
    releaseGPU(false);
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    [poster, stage, scope, crackTag, txTag, rxTag, hint, ui, desc].forEach((n) => n.remove());
    delete el.dataset.fxMounted;
    delete el.dataset.fxSolver;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  const relayout = () => { if (layout()) { if (renderer && !raf) renderNow(); kick(); } };
  layout();
  if ('ResizeObserver' in window) { resizeObs = new ResizeObserver(relayout); resizeObs.observe(el); }
  else on(window, 'resize', relayout);

  // Renderer on approach (about a viewport away), released when about two viewports away. The
  // build itself waits for a turn from the shared scheduler and runs in idle-time chunks.
  const ensure = () => {
    if (renderer || dead || !near) return;
    if (VID && !wantLive && !warm) return;      // with a video: only once a visitor touches the card
    createGPU().catch(gpuFailed);
  };
  if ('IntersectionObserver' in window) {
    const ioNear = new IntersectionObserver((es) => { if (es[es.length - 1].isIntersecting) { near = true; ensure(); } }, { rootMargin: '100% 0px' });
    const ioFar = new IntersectionObserver((es) => { if (!es[es.length - 1].isIntersecting) { near = false; releaseGPU(); } }, { rootMargin: '200% 0px' });
    const ioVis = new IntersectionObserver((es) => {
      const was = onScreen;
      onScreen = es[es.length - 1].isIntersecting;
      if (onScreen && !was && !rm) nextPulseAt = Math.max(nextPulseAt, performance.now() + 350);
      if (onScreen) kick();
      else if (autoTimer) { clearTimeout(autoTimer); autoTimer = 0; }
    }, { threshold: 0 });
    ioNear.observe(el); ioFar.observe(el); ioVis.observe(el);
    ios.push(ioNear, ioFar, ioVis);
  } else { near = true; onScreen = true; }
  on(document, 'visibilitychange', () => {
    docVisible = !document.hidden;
    if (docVisible) kick();
    else if (autoTimer) { clearTimeout(autoTimer); autoTimer = 0; }
  });
  if (reduceMQ && reduceMQ.addEventListener) {
    const onRM = () => {
      rm = reduceMQ.matches;
      parX = parY = parTX = parTY = 0;
      if (rm) startStill(); else { simOn = false; ffPending = false; snapReady = false; nextPulseAt = performance.now() + 200; }
      kick();
    };
    reduceMQ.addEventListener('change', onRM);
    cleanups.push(() => reduceMQ.removeEventListener('change', onRM));
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { if (!dead && W) relayout(); });
  }
  on(range, 'pointerdown', () => { attractOn = false; });
  on(range, 'focus', () => { attractOn = false; });
  near = true;
  if (VID) {
    // The video plays; the live controls follow it. The renderer is built when a visitor touches the
    // card (FXVideo: 'warm' on a resting mouse or focus, 'go' on a click, tap, drag, key or slider).
    attractTable();
    const v = window.FXVideo.video(el);
    if (v.requestVideoFrameCallback) {
      let vf = 0;
      const onVF = () => { if (dead) return; attractSync(); vf = v.requestVideoFrameCallback(onVF); };
      vf = v.requestVideoFrameCallback(onVF);
      on(v, 'playing', () => { if (v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(vf); vf = v.requestVideoFrameCallback(onVF); });
    } else on(v, 'timeupdate', attractSync);
    on(v, 'seeked', attractSync);
    attractSync();
    const w = el._fxWake || (el._fxWake = { kind: null, fn: null });
    w.fn = wake;
    if (w.kind) wake(w.kind);
  } else {
    // First renderer now: start() runs because the card is near.
    createGPU().catch(gpuFailed);
  }
}
