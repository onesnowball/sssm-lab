/* Low-carbon and smart cement composites: PHOTOREAL prototype of assets/fx/heal3d.js.
   Same figure and interactions (Heal: drag to crack, water seeps in, superabsorbent polymer
   swells, healing products seal the crack; Heat: copper electrodes and an infrared view), drawn
   to look like a macro photograph of a lab specimen:
   - PBR from CC0 scans (assets/pr/): cast-concrete top, sawn faces with granite aggregate laid
     out once in 3D so every cut face agrees, oxidised copper electrodes, PVC leads and clips;
   - image-based lighting from a studio HDRI (its bright floor dimmed to match the dark bench),
     a soft-shadowed key spot, a cool rim light and a contact shadow;
   - wet concrete that darkens and takes a glossy clearcoat film as water wicks out of the crack,
     water with a meniscus that throws Fresnel highlights, refracting drops, SAP that swells into a
     translucent gel (transmission), pale crystalline healing products with glinting facets;
   - post: GTAO, macro depth of field, AgX tone mapping and a cool/warm grade, an infrared
     camera fusion overlay in Heat mode, SMAA, bloom, grain, vignette and slight lateral CA.
   Quality tiers: small cards (under 560 px) skip bloom, take fewer AO samples, a smaller shadow map and
   a gentler depth of field; the drawing buffer is capped at 1.5x device pixels.
   Everything is illustrative: no geometry, timing or temperature here is measured data.
   Pre-rendered video (assets/fx/fx-video.js, tools/capture/): the card shows a video of this very
   scene, one cycle of the idle demo (heal, then heat), rendered offline with window.__FX_CAPTURE.
   The demo is deterministic in that mode (seeded, its clock rebased at the start of every cycle),
   so the video loops exactly, and the controls over it follow the video's timeline (VIDEO below).
   The live scene is built only when a visitor touches the card; it replays the demo to the frame
   the video is on, fades in over it, then applies what the visitor did (a tap or drag on the
   video, a button). Released far away, the card goes back to the video. If three.js or WebGL is
   unavailable the video stays and the controls are removed.
   GPU budget: the renderer exists only while the card is within about one viewport of the
   screen and is released beyond about two. Live, it steps its quality down on slow GPUs.
   Setup never blocks scrolling: it waits for its turn in the shared scheduler (fx-sched.js),
   decodes images off the main thread, builds its canvas textures in time slices, uploads one
   texture at a time and compiles shaders asynchronously, yielding between chunks (~30 ms max). */

import { slot, yieldToMain } from './fx-sched.js';

const FX = 'heal';
const ACCENT = '#3ddc97';
const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="' + FX + '"]'));
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const TAU = Math.PI * 2;
const TAG = '[heal3d-pr]';
// Offline render for the pre-rendered video (tools/capture/): built at once, top tier at the capture's
// pixel ratio, no film grain or IR sensor noise (they only cost bitrate), the controls hidden.
const CAP = window.__FX_CAPTURE || null;
/* The idle demo in video and capture mode: every cycle starts at clock T_CYCLE with the generator
   reseeded, so each cycle repeats the last one frame for frame. The video is one cycle, P frames at
   60 fps, starting K frames in (the reduced-motion still: crack open, gel swelling, products forming).
   tl: what the controls show over it, [frame in cycle, heat mode?, readout, current on?]. Generated
   by the capture run (window.__capTimeline); the capture warns if this copy has gone stale. */
const DEMO_SEED = 37;
const T_CYCLE = 10;
const VIDEO = { P: 1295, K: 350, tl: [
  [0,0,"Cracking",0],[56,0,"Cracked",0],[74,0,"Water seeps in",0],[136,0,"SAP swells, plugs the crack",0],
  [248,0,"Healing products seal it",0],[450,0,"Sealed",0],[650,1,20,0],[747,1,20,1],[756,1,21,1],[765,1,22,1],
  [773,1,23,1],[780,1,24,1],[787,1,25,1],[794,1,26,1],[801,1,27,1],[808,1,28,1],[816,1,29,1],[825,1,30,1],
  [833,1,31,1],[843,1,32,1],[853,1,33,1],[864,1,34,1],[876,1,35,1],[889,1,36,1],[903,1,37,1],[919,1,38,1],
  [938,1,39,1],[959,1,40,1],[984,1,41,1],[1015,1,42,1],[1055,1,43,1],[1078,1,43,0],[1088,1,42,0],
  [1099,1,41,0],[1107,1,40,0],[1115,1,39,0],[1123,1,38,0],[1131,1,37,0],[1140,1,36,0],[1149,1,35,0],
  [1159,1,34,0],[1169,1,33,0],[1180,1,32,0],[1192,1,31,0],[1204,1,30,0],[1218,1,29,0],[1233,1,28,0],
  [1234,0,28,0],[1250,0,27,0],[1262,0,"Intact",0],
] };
// the framing (margins, blur radii) scales with the card from the 640 px wide capture, so the live
// scene lines up with the video at any card size
const REF_W = 640;

/* block, scene units (x across, y up, z toward the viewer) */
const BW = 3.6, BH = 1.3, BD = 2.0, HX = BW / 2, HZ = BD / 2, TOP = BH;
/* cracks (opening exaggerated so it reads at card size) */
const R = 6;                 // wall rows, lip to tip
const MAXV = 200;            // path vertices per crack
const W_MAX = 0.15, D_MAX = 0.9;
const MAX_ACTIVE = 2, MAX_SEAMS = 3, MAX_SAP = 24, NOTCH = 10, SEAM_FLOOR = 0.26;
const HEAL_RATE = 0.021;     // growth of the healing-product layer, units/s (illustrative)
const TW = 1.7;              // s, water front
/* electrodes */
const XE = 1.05, PL_T = 0.036, PL_EMB = 0.84, PL_UP = 0.17, PL_D = 1.25;
/* thermal grid on the top face; temperatures are illustrative */
const NX = 72, NZ = 40, T_AMB = 20, T_SPAN = 30, ALPHA = 0.05, KC = 0.36, GAIN = 0.376;
const IR_STOPS = [[0, [30, 18, 78]], [0.16, [52, 18, 112]], [0.34, [106, 24, 142]], [0.5, [184, 40, 112]],
  [0.64, [233, 84, 52]], [0.78, [250, 152, 32]], [0.9, [253, 216, 84]], [1, [255, 250, 224]]];
/* aggregate tones (sRGB multipliers over the granite scans) */
const PAL = [[214, 214, 214], [214, 214, 214], [200, 204, 210], [226, 214, 196], [226, 214, 196], [128, 128, 132], [110, 110, 116],
  [240, 236, 228], [200, 176, 156], [176, 186, 198], [176, 186, 198], [186, 180, 170], [186, 180, 170]];

/* CC0 scans (assets/pr/, from ambientCG and Poly Haven) */
const BASE = new URL('../', import.meta.url);
const TEX = {
  mortarA: 'pr/concrete-mortar-albedo-1k.webp', mortarN: 'pr/concrete-mortar-normal-1k.webp', mortarO: 'pr/concrete-mortar-orm-1k.webp',
  graniteG: 'pr/granite-grey-albedo-512.webp', graniteB: 'pr/granite-beige-albedo-512.webp',
  copperA: 'pr/copper-oxidized-albedo-512.webp',
  micro: 'pr/micro-noise-normal-256.webp',
};
const GL_TEX = { mortarN: 1, mortarO: 1, micro: 1, copperA: 1 };   // sampled by WebGL: decoded pre-flipped
const HDR_URL = 'pr/studio-small-09-512.hdr';
const TILE = 1.4;            // scene units covered by one tile of the cast-concrete scan
let MEDIA = null;
let HDR_DATA = null;         // parsed once, inside a setup slot
const PREFLIPPED = new WeakSet();
/* time slicing: longest synchronous setup slice so far (ms), handy when profiling */
const SLICE = 26;
const PERF = { max: 0, maxAt: '', busy: 0, log: null };
function note(t0, what) {
  const d = performance.now() - t0;
  PERF.busy += d;
  if (d > PERF.max) { PERF.max = d; PERF.maxAt = what || ''; }
  if (PERF.log) PERF.log.push([what, +d.toFixed(1)]);
}
// run a generator, yielding to the browser whenever a slice runs past SLICE ms
async function sliced(gen, alive, what) {
  let t0 = performance.now(), r;
  for (;;) {
    r = gen.next();
    if (r.done) break;
    if (performance.now() - t0 > SLICE) {
      note(t0, what);
      await yieldToMain();
      if (alive && !alive()) return null;
      t0 = performance.now();
    }
  }
  note(t0, what);
  return r.value;
}
// one synchronous chunk, then give the main thread back
async function step(what, fn) {
  const t0 = performance.now();
  const v = fn();
  note(t0, what);
  await yieldToMain();
  return v;
}

let uid = 0;

if (NODES.length) {
  if (ROOT.classList.contains('webgl')) boot();
  else NODES.forEach(fallback);      // no WebGL2: the 2D canvas figure
}

// decode off the main thread (createImageBitmap); WebGL textures come pre-flipped (flipY = false)
async function loadImage(src, flip) {
  const url = new URL(src, BASE).href;
  try {
    if (typeof createImageBitmap !== 'function') throw new Error('no createImageBitmap');
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const opt = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
    if (flip) opt.imageOrientation = 'flipY';
    const bmp = await createImageBitmap(await r.blob(), opt);
    if (flip) PREFLIPPED.add(bmp);
    return bmp;
  } catch (err) {
    try { const im = new Image(); im.src = url; await im.decode(); return im; }
    catch (e) { console.warn(TAG, 'texture missing:', src); return null; }
  }
}
function loadMedia(THREE, X) {
  if (MEDIA) return MEDIA;
  MEDIA = (async () => {
    const keys = Object.keys(TEX);
    const hdrP = (async () => {
      if (!X.HDRLoader) return null;
      try {
        const r = await fetch(new URL(HDR_URL, BASE).href);
        return r.ok ? await r.arrayBuffer() : null;
      } catch (err) { console.warn(TAG, 'HDRI did not load; using the procedural environment.', err); return null; }
    })();
    const imgs = await Promise.all(keys.map((k) => loadImage(TEX[k], !!GL_TEX[k])));
    const out = { hdrBuf: await hdrP };
    keys.forEach((k, i) => { out[k] = imgs[i]; });
    return out;
  })();
  return MEDIA;
}

async function boot() {
  NODES.forEach((el) => { el.style.setProperty('--fx-accent', ACCENT); if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn(TAG, 'three.js did not load.', err);
    NODES.forEach(fallback);
    return;
  }
  const X = {};
  const opt = async (path, pick) => { try { Object.assign(X, pick(await import(path))); } catch (err) { console.warn(TAG, 'optional module failed:', path, err); } };
  await Promise.all([
    opt('three/addons/postprocessing/Pass.js', (m) => ({ FullScreenQuad: m.FullScreenQuad })),
    opt('three/addons/postprocessing/SMAAPass.js', (m) => ({ SMAAPass: m.SMAAPass })),
    opt('three/addons/postprocessing/UnrealBloomPass.js', (m) => ({ UnrealBloomPass: m.UnrealBloomPass })),
    opt('three/addons/loaders/HDRLoader.js', (m) => ({ HDRLoader: m.HDRLoader })),
    opt('three/addons/environments/RoomEnvironment.js', (m) => ({ RoomEnvironment: m.RoomEnvironment })),
    opt('../pr/workshop-env.js', (m) => ({ workshopEnv: m.createWorkshopEnvironment })),
  ]);
  // the scans are fetched up front only for a card without a video; over a video, on the first touch
  const media = () => loadMedia(THREE, X);
  if (CAP || NODES.some((el) => !hasVideo(el))) media();
  for (const el of NODES) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    try { mount(el, THREE, X, media); }
    catch (err) { console.warn(TAG, 'WebGL figure failed.', err); fallback(el); }
  }
}

function hasVideo(el) { return !CAP && !!(window.FXVideo && window.FXVideo.has(el)); }

// no three.js or WebGL: the pre-rendered video stays (without the live controls); without a video,
// the 2D canvas figure if the page still loads it
function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  el.style.setProperty('--fx-accent', ACCENT);
  if (el.dataset.fxMounted || hasVideo(el)) return;
  if (window.FX2D && typeof window.FX2D.heal === 'function') window.FX2D.heal(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a, b, x) => { const k = clamp01((x - a) / (b - a)); return k * k * (3 - 2 * k); };
const ease3 = (k) => 1 - (1 - k) * (1 - k) * (1 - k);
const easeBack = (k) => { const m = k - 1; return 1 + 2.2 * m * m * m + 1.2 * m * m; };
const wrapA = (a) => { while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU; return a; };
const mix = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const mul = (a, f) => [a[0] * f, a[1] * f, a[2] * f];
const css = (c, al) => 'rgba(' + clamp(Math.round(c[0]), 0, 255) + ',' + clamp(Math.round(c[1]), 0, 255) + ',' +
  clamp(Math.round(c[2]), 0, 255) + ',' + (al == null ? 1 : +al.toFixed(3)) + ')';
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
    let q = Math.imul(a ^ a >>> 15, 1 | a);
    q = q + Math.imul(q ^ q >>> 7, 61 | q) ^ q;
    return ((q ^ q >>> 14) >>> 0) / 4294967296;
  };
}
function irAt(v) {
  v = clamp01(v);
  for (let i = 1; i < IR_STOPS.length; i++) {
    if (v <= IR_STOPS[i][0]) {
      const a = IR_STOPS[i - 1], b = IR_STOPS[i];
      return mix(a[1], b[1], (v - a[0]) / (b[0] - a[0]));
    }
  }
  return IR_STOPS[IR_STOPS.length - 1][1];
}
const IR_CSS = 'linear-gradient(90deg,' + IR_STOPS.map(([p, c]) => css(c) + ' ' + Math.round(p * 100) + '%').join(',') + ')';

/* ── shader snippets ───────────────────────────────── */
const NOISE_GLSL = `
float fxH(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float fxN(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fxH(i), fxH(i + vec2(1.0, 0.0)), f.x), mix(fxH(i + vec2(0.0, 1.0)), fxH(i + vec2(1.0, 1.0)), f.x), f.y);
}`;
/* block faces: per-face canvases (aggregate laid out in 3D) + tiled cast-concrete scan for relief */
const BLOCK_FRAG_PARS = `
uniform sampler2D uMapHeat;
uniform sampler2D uData;
uniform sampler2D uOverlay;
uniform sampler2D uWet;
uniform sampler2D uMortarN;
uniform sampler2D uMortarO;
uniform sampler2D uCrystal;
uniform float uMode;
uniform float uOvAmt;
uniform float uUseOv;
uniform vec2 uFaceSize;
uniform vec2 uDataTexel;
uniform vec3 uFaceT;
uniform vec3 uFaceB;
uniform vec3 uFaceN;
uniform vec3 uSize;
uniform vec3 uSeam;
uniform vec4 uNotchA[${NOTCH}];
uniform vec4 uNotchB[${NOTCH}];
varying vec3 vWP;
${NOISE_GLSL}
`;
const BLOCK_FRAG_MAP = `
vec4 fxA = texture2D(map, vMapUv);
vec4 fxHt = texture2D(uMapHeat, vMapUv);
diffuseColor.rgb *= mix(fxA.rgb, fxHt.rgb, uMode);
vec4 fxD = texture2D(uData, vMapUv);
float fxStone = fxD.b * (1.0 - uMode);
vec2 fxTuv = vec2(vMapUv.x * uFaceSize.x, 1.0 - (1.0 - vMapUv.y) * uFaceSize.y) / ${TILE.toFixed(3)};
float fxLum = dot(diffuseColor.rgb, vec3(0.3333));
float fxWet = 0.0, fxSeam = 0.0, fxLip = 0.0;
vec2 fxOuv = vec2(vWP.x / uSize.x + 0.5, 0.5 - vWP.z / uSize.z);
vec3 fxCr = texture2D(uCrystal, vWP.xz * 0.9 + vWP.y * 0.7).rgb;
if (uUseOv > 0.5) {
  vec4 ov = texture2D(uOverlay, fxOuv);
  if (ov.r > 0.5) discard;
  fxLip = ov.g * uOvAmt;
  diffuseColor.rgb *= 1.0 - 0.3 * fxLip;
  fxSeam = ov.b * uOvAmt;
  diffuseColor.rgb = mix(diffuseColor.rgb, uSeam * (0.72 + 0.34 * fxCr.r), fxSeam * 0.94);
  float wr = texture2D(uWet, fxOuv).r;
  float wn = fxN(vWP.xz * 7.0) * 0.5 + fxN(vWP.xz * 19.0) * 0.3 + fxN(vWP.xz * 53.0) * 0.2;
  fxWet = smoothstep(wn * 0.6 - 0.05, wn * 0.6 + 0.4, wr) * (1.0 - uMode);
  diffuseColor.rgb *= mix(1.0, 0.56, fxWet * (1.0 - 0.6 * fxSeam));
} else {
  float below = uSize.y - vWP.y;
  float rimD = 0.0;
  for (int k = 0; k < ${NOTCH}; k++) {
    vec4 a = uNotchA[k];
    if (a.w <= 0.0 || below >= a.w) continue;
    vec4 b = uNotchB[k];
    float lim = a.z * (1.0 - below / a.w);
    float d = length(vWP.xz - a.xy);
    if (d < lim) {
      if (b.y > 0.5) discard;
      fxSeam = max(fxSeam, b.x * uOvAmt);
      diffuseColor.rgb = mix(diffuseColor.rgb, uSeam * (0.72 + 0.34 * fxCr.r), b.x * uOvAmt * 0.94);
    } else {
      rimD = max(rimD, b.y * (1.0 - smoothstep(0.0, 0.025, d - lim)));
    }
  }
  fxLip = rimD * uOvAmt;
  diffuseColor.rgb *= 1.0 - 0.5 * fxLip;
}
`;
const BLOCK_FRAG_ROUGH = `
#include <roughnessmap_fragment>
vec4 fxO = texture2D(uMortarO, fxTuv);
roughnessFactor = mix(mix(0.66, 0.97, fxO.g), fxD.g, fxStone);
roughnessFactor = mix(roughnessFactor, 0.42 + 0.3 * fxCr.g, fxSeam);
roughnessFactor = mix(roughnessFactor, 0.34, fxWet);
roughnessFactor *= mix(1.0, 0.9, uMode);
`;
const BLOCK_FRAG_NORMAL = `
{
  vec3 mn = texture2D(uMortarN, fxTuv).xyz * 2.0 - 1.0;
  float fl = clamp(fxStone + fxSeam + fxWet * 0.3, 0.0, 1.0);
  mn.xy *= 1.45 * (1.0 - fl) * mix(1.0, 0.75, uMode);
  vec2 e = uDataTexel;
  float hL = texture2D(uData, vMapUv - vec2(e.x, 0.0)).r, hR = texture2D(uData, vMapUv + vec2(e.x, 0.0)).r;
  float hD = texture2D(uData, vMapUv - vec2(0.0, e.y)).r, hU = texture2D(uData, vMapUv + vec2(0.0, e.y)).r;
  vec2 g = vec2(hR - hL, hU - hD) * 2.6;
  if (uUseOv > 0.5) {
    // healed seam: a slightly raised bead of crystals; crack lips: chipped edges
    vec2 oe = vec2(2.0 / 1024.0, 2.0 / 569.0);
    vec4 oL = texture2D(uOverlay, fxOuv - vec2(oe.x, 0.0)), oR = texture2D(uOverlay, fxOuv + vec2(oe.x, 0.0));
    vec4 oD = texture2D(uOverlay, fxOuv - vec2(0.0, oe.y)), oU = texture2D(uOverlay, fxOuv + vec2(0.0, oe.y));
    g += vec2(oR.b - oL.b, oU.b - oD.b) * 0.55 * uOvAmt - vec2(oR.g - oL.g, oU.g - oD.g) * 0.5 * uOvAmt;
    g += (fxCr.rg - 0.5) * 0.9 * fxSeam;
  }
  // worn arrises: the last couple of millimetres of every edge roll over towards the next face
  vec2 fp = vMapUv * uFaceSize;
  float bv = 0.018 * (0.55 + 0.9 * fxN(vWP.xz * 9.0 + vWP.y * 7.0));
  vec2 tilt = vec2(smoothstep(bv, 0.0, uFaceSize.x - fp.x) - smoothstep(bv, 0.0, fp.x), smoothstep(bv, 0.0, uFaceSize.y - fp.y) - smoothstep(bv, 0.0, fp.y));
  g -= tilt * 1.7;
  vec3 tn = normalize(vec3(mn.xy - g, max(mn.z, 0.25)));
  vec3 nw = normalize(uFaceT * tn.x + uFaceB * tn.y + uFaceN * tn.z);
  normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz);
}
`;
const BLOCK_FRAG_COAT = `
#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
  material.clearcoat = clamp(fxWet * 1.15 - 0.08, 0.0, 1.0) * (1.0 - 0.7 * fxSeam);
  material.clearcoatRoughness = min(0.07 + geometryRoughness, 1.0);
#endif
`;

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, X, mediaP) {
  const id = ++uid;
  const VID = hasVideo(el);
  const VE = VID ? window.FXVideo.video(el) : null;
  let rm = !CAP && !!(reduceMQ && reduceMQ.matches);
  let dead = false;
  const cleanups = [];
  const on = (tg, ev, fn, opt) => { tg.addEventListener(ev, fn, opt); cleanups.push(() => tg.removeEventListener(ev, fn, opt)); };
  // random numbers: seeded per demo cycle in video and capture mode, so the video can be replayed
  let rng = Math.random;
  const rnd = () => rng();
  /* video mode: wantLive = the visitor asked for the live scene; warm = build it but keep it hidden;
     revealed = the canvas is over the video; pre / acts = input that came before that, replayed then */
  let wantLive = !VID, warm = false, revealed = false, glReady = false, vidUI = null;
  let pre = null;
  const acts = [];
  let M = null;           // decoded scans + HDRI, once loaded

  /* palette */
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [61, 220, 151]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), conc: cv('--fx-concrete', [207, 200, 187]),
  };
  P.seam = [226, 222, 212];
  P.water = [64, 162, 232];
  P.gel = mix(P.acc, [255, 255, 255], 0.74);
  P.sapDry = [236, 230, 214];
  P.paste = mul(P.conc, 0.6);
  P.cpaste = [66, 68, 73];
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

  /* ── DOM ─────────────────────────────────────────── */
  const poster = document.createElement('canvas');
  poster.setAttribute('aria-hidden', 'true');
  poster.style.background = 'radial-gradient(75% 65% at 52% 56%, ' + css(mix(P.bg, P.ink, 0.07)) + ' 0%, ' + css(P.bg) + ' 72%)';
  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.style.transition = 'opacity .6s';
  hint.style.textShadow = '0 1px 3px rgba(0,0,0,.55)';
  const legend = document.createElement('div');
  legend.setAttribute('aria-hidden', 'true');
  legend.style.cssText = 'position:absolute;left:14px;z-index:2;display:flex;align-items:center;gap:7px;pointer-events:none;' +
    'font:500 11.5px/1.2 var(--display);color:var(--fx-muted);white-space:nowrap;transition:opacity .4s;text-shadow:0 1px 3px rgba(0,0,0,.6)';
  // infrared camera spot meter: tracks the hottest point in Heat mode
  const spot = document.createElement('div');
  spot.setAttribute('aria-hidden', 'true');
  spot.style.cssText = 'position:absolute;left:0;top:0;z-index:2;pointer-events:none;opacity:0;transition:opacity .35s;' +
    'font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.75);will-change:transform';
  spot.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" style="position:absolute;left:-12px;top:-12px;max-width:none;overflow:visible;filter:drop-shadow(0 1px 1.5px rgba(0,0,0,.7))">' +
    '<g fill="none" stroke="#fff" stroke-width="1.3"><rect x="6.5" y="6.5" width="11" height="11"/><path d="M12 0v5M12 19v5M0 12h5M19 12h5"/></g></svg>' +
    '<span style="position:absolute;left:14px;top:-19px;white-space:nowrap"></span>';
  const spotTxt = spot.lastChild;
  const seg = document.createElement('div');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Figure mode');
  seg.style.cssText = 'position:absolute;top:9px;right:10px;z-index:3;display:flex;gap:3px;padding:3px;border-radius:999px;' +
    'background:rgba(10,22,34,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);box-shadow:inset 0 0 0 1px rgba(255,255,255,.1)';
  const mkSeg = (txt, label) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = txt;
    b.setAttribute('aria-label', label);
    b.style.cssText = 'min-height:32px;padding:0 13px;font-size:13px';
    seg.appendChild(b);
    return b;
  };
  const btnHeal = mkSeg('Heal', 'Self-healing composite');
  const btnHeat = mkSeg('Heat', 'Self-heating composite');
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const ro = document.createElement('span');
  ro.className = 'fx-readout';
  ro.id = 'fx-healpr-ro-' + id;
  const act = document.createElement('button');
  act.type = 'button';
  act.id = 'fx-healpr-act-' + id;
  act.style.marginLeft = 'auto';
  ui.append(ro, act);
  const desc = document.createElement('span');
  desc.id = 'fx-healpr-desc-' + id;
  desc.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;';
  if (!document.getElementById('fx3d-healpr-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-healpr-style';
    st.textContent = '.fx canvas.fx3d-healpr:focus{outline:none}' +
      '.fx canvas.fx3d-healpr:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}';
    document.head.appendChild(st);
  }
  // The mode switch and the legend stay live HTML (over the video they follow its timeline), so the
  // capture leaves them out; the IR spot meter is part of the camera picture: baked into the video,
  // shown live only with the live scene. With a video there is no poster canvas: the video is the still.
  seg.setAttribute('data-cap-hide', '');
  legend.setAttribute('data-cap-hide', '');
  if (VID) spot.style.visibility = 'hidden';
  if (!VID) el.insertBefore(poster, el.firstChild);
  el.append(spot, hint, legend, seg, ui, desc);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* ── state ───────────────────────────────────────── */
  let W = 0, H = 0, dpr = 1, narrow = false, tiny = false, tier = 'high';
  let t = 0, mode = 'heal', modeGoal = 0, modeT = 0, modeSwitchT = 0, cyclesInMode = 0;
  let lastInteraction = -1e9, lastBake = -1e9, autoCount = 0, userTouched = false;
  const active = [], seams = [];
  let ovDirty = true, notchDirty = true, shadowDirty = true, needsRender = true, wetDirty = true;
  const Tf = new Float32Array(NX * NZ), Tn = new Float32Array(NX * NZ), Qs = new Float32Array(NX * NZ);
  const fieldBytes = new Uint8Array(NX * NZ);
  let fieldDirty = true, fieldMax = 0, fieldArg = 0, pw = 0, powerBtn = false, powerHold = false, powerAuto = false, autoOffT = 0, heatIdleT = 0;
  const ptr = { down: false, id: -1, sx: 0, sy: 0, x0: 0, z0: 0, moved: false, crack: null, type: '', t0: 0, onTop: false, heat: false };
  const hover = { on: false, x: 0, z: 0 };
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  const drops = [], dust = [], flecks = [];
  for (let i = 0; i < 3; i++) drops.push({ on: false, x: 0, z: 0, t0: 0 });
  for (let i = 0; i < 70; i++) dust.push({ on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, max: 1 });
  for (let i = 0; i < 10; i++) flecks.push({ on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, r: 0.01 });
  let roText = '', roHTML = '', actState = '', spotHTML = '';
  let A = null;           // canvas-side assets, built once
  let G = null;           // GPU-side objects, built while near the screen
  let glFails = 0, near = false, onScreen = false, docVisible = !document.hidden, raf = 0, lastT = 0, frameNo = 0;

  // Joule-heating source: between the plates, over their depth, a little stronger mid-span
  {
    const dx = BW / NX, dz = BD / NZ;
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const x = -HX + (i + 0.5) * dx, z = -HZ + (j + 0.5) * dz;
      const bx = 1 - smooth(XE - 0.08, XE + 0.04, Math.abs(x));
      const bz = smooth(HZ - PL_D - 0.15, HZ - PL_D + 0.15, z) * (1 - 0.25 * smooth(HZ - 0.25, HZ, z));
      Qs[j * NX + i] = bx * bz * (0.7 + 0.3 * Math.exp(-((x / 0.7) ** 2)));
    }
  }

  /* ── canvas assets (CPU side, kept across GPU rebuilds) ─ */
  const seed = 0x5eed1 + id * 977;
  const stones = [];
  let topStones = [];
  let paths = [];
  const voids = {};
  // the three visible faces of the block and how a point maps onto each
  const FACES = {
    top: { wu: BW, hv: BD, proj: (x, y, z) => [y - TOP, x + HX, z + HZ] },
    front: { wu: BW, hv: BH, proj: (x, y, z) => [z - HZ, x + HX, TOP - y] },
    right: { wu: BD, hv: BH, proj: (x, y, z) => [x - HX, HZ - z, TOP - y] },
  };
  function makeShape(r, angular) {
    const n = angular ? 6 + Math.floor(r() * 4) : 14;
    const ang = new Float32Array(n), rad = new Float32Array(n);
    const a2 = r() * 0.2, p2 = r() * TAU, a3 = r() * 0.09, p3 = r() * TAU, off = r() * TAU;
    for (let k = 0; k < n; k++) {
      const th = off + (k + (angular ? (r() - 0.5) * 0.45 : 0)) / n * TAU;
      ang[k] = th;
      rad[k] = 1 + a2 * Math.cos(2 * th + p2) + a3 * Math.cos(3 * th + p3) + (r() - 0.5) * (angular ? 0.22 : 0.05);
    }
    return { n, ang, rad, angular };
  }
  function genStones() {
    const r = mulberry32(seed);
    const CELL = 0.32, gx = Math.ceil((BW + 1) / CELL), gy = Math.ceil((BH + 1) / CELL), gz = Math.ceil((BD + 1) / CELL);
    const grid = new Array(gx * gy * gz);
    const gi = (x, y, z) => (clamp(Math.floor((z + HZ + 0.5) / CELL), 0, gz - 1) * gy + clamp(Math.floor((y + 0.5) / CELL), 0, gy - 1)) * gx + clamp(Math.floor((x + HX + 0.5) / CELL), 0, gx - 1);
    const fits = (x, y, z, rad) => {
      const c0 = Math.floor((x + HX + 0.5) / CELL), r0 = Math.floor((y + 0.5) / CELL), l0 = Math.floor((z + HZ + 0.5) / CELL);
      for (let l = l0 - 1; l <= l0 + 1; l++) for (let j = r0 - 1; j <= r0 + 1; j++) for (let i = c0 - 1; i <= c0 + 1; i++) {
        if (i < 0 || j < 0 || l < 0 || i >= gx || j >= gy || l >= gz) continue;
        const cell = grid[(l * gy + j) * gx + i];
        if (!cell) continue;
        for (const s of cell) {
          const dx = x - s.x, dy = y - s.y, dz = z - s.z, lim = rad + s.r + 0.012;
          if (dx * dx + dy * dy + dz * dz < lim * lim) return false;
        }
      }
      return true;
    };
    const add = (x, y, z, rad) => {
      const s = {
        x, y, z, r: rad, tone: mul(PAL[Math.floor(r() * PAL.length)], 0.9 + r() * 0.14), shape: makeShape(r, r() < 0.8),
        sd: (r() * 4294967295) >>> 0, kind: r() < 0.68 ? 0 : 1, rough: 0.42 + r() * 0.2,
      };
      stones.push(s);
      const k = gi(x, y, z);
      (grid[k] || (grid[k] = [])).push(s);
    };
    // fill each visible face to a target section coverage (coarse, then finer aggregate)
    const classes = [[0.42, 0.075, 0.14], [0.16, 0.04, 0.075]];
    for (const [cov, rmin, rmax] of classes) {
      for (const name of ['top', 'front', 'right']) {
        const F = FACES[name];
        let acc = 0, fails = 0;
        const target = cov * F.wu * F.hv;
        while (acc < target && fails < 260) {
          const rad = rmin + (rmax - rmin) * Math.pow(r(), 1.5);
          const d = (r() * 2 - 1) * rad * 0.92, u = -rad * 0.4 + r() * (F.wu + rad * 0.8), v = -rad * 0.4 + r() * (F.hv + rad * 0.8);
          let x, y, z;
          if (name === 'top') { x = u - HX; z = v - HZ; y = TOP + d; }
          else if (name === 'front') { x = u - HX; y = TOP - v; z = HZ + d; }
          else { z = HZ - u; y = TOP - v; x = HX + d; }
          if (y < -rad * 0.5) { fails++; continue; }
          if (fits(x, y, z, rad)) { add(x, y, z, rad); acc += Math.PI * (rad * rad - d * d); } else fails++;
        }
      }
    }
    topStones = [];
    for (const s of stones) {
      const d = s.y - TOP;
      if (Math.abs(d) < s.r) topStones.push({ x: s.x, z: s.z, r: Math.sqrt(s.r * s.r - d * d) * 0.9 });
    }
  }
  // the aggregate layout (seeded): the canvases are drawn from it and cracks steer around the stones
  // in the top face, so it exists before any crack does, GPU or not
  function layout() { if (!stones.length) { genStones(); genPaths(); genVoids(); } }
  // air voids cut by each face, shared by the albedo, heat and relief canvases
  function genVoids() {
    for (const name of ['top', 'front', 'right']) {
      const F = FACES[name], r = mulberry32(seed + name.length * 31);
      const list = [];
      const nv = Math.round(F.wu * F.hv * (name === 'top' ? 10 : 30));
      for (let k = 0; k < nv; k++) list.push([r() * F.wu, r() * F.hv, 0.004 + Math.pow(r(), 2.2) * 0.016]);
      voids[name] = list;
    }
  }
  function stonePath(g, sh, cx, cy, rs) {
    const n = sh.n, Aa = sh.ang, Rr = sh.rad;
    const pt = (k) => [cx + Math.cos(Aa[k]) * Rr[k] * rs, cy + Math.sin(Aa[k]) * Rr[k] * rs];
    const l = pt(n - 1), f = pt(0);
    g.beginPath(); g.moveTo((l[0] + f[0]) / 2, (l[1] + f[1]) / 2);
    for (let k = 0; k < n; k++) {
      const c = pt(k), d = pt((k + 1) % n);
      const mx = (c[0] + d[0]) / 2, my = (c[1] + d[1]) / 2;
      if (sh.angular) g.arcTo(c[0], c[1], mx, my, rs * 0.16); else g.quadraticCurveTo(c[0], c[1], mx, my);
    }
    g.closePath();
  }
  function mkCanvas(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function* speckleGen(g, r, x0, y0, w, h, n, cols, size) {
    for (const [col, frac] of cols) {
      g.beginPath();
      const m = Math.round(n * frac);
      for (let k = 0; k < m; k++) { const s = (0.5 + r() * 0.9) * size; g.rect(x0 + r() * w, y0 + r() * h, s, s * (0.55 + r() * 0.8)); }
      g.fillStyle = col; g.fill();
      yield;
    }
  }
  // a scan as a repeating fill, scaled so one tile spans `units` scene units
  function scanFill(g, img, units, ppu, x, y, w, h, ox, oy, rot) {
    const p = g.createPattern(img, 'repeat');
    const s = units * ppu / img.width;
    let m = new DOMMatrix().translateSelf(ox || 0, oy || 0);
    if (rot) m = m.rotateSelf(rot);
    p.setTransform(m.scaleSelf(s, s));
    g.fillStyle = p;
    g.fillRect(x, y, w, h);
  }
  function tint(g, c, x, y, w, h, op) {
    g.globalCompositeOperation = op || 'multiply';
    g.fillStyle = css(c); g.fillRect(x, y, w, h);
    g.globalCompositeOperation = 'source-over';
  }
  function paste(g, cw, ch, ppu, tone) {
    if (M && M.mortarA) scanFill(g, M.mortarA, TILE, ppu, 0, 0, cw, ch);
    else { g.fillStyle = '#c8c4bc'; g.fillRect(0, 0, cw, ch); }
    tint(g, tone, 0, 0, cw, ch);
  }
  function* faceCanvas(name, heat, ppu) {
    const F = FACES[name], cw = Math.round(F.wu * ppu), ch = Math.round(F.hv * ppu);
    const c = mkCanvas(cw, ch), g = c.getContext('2d');
    const r = mulberry32(seed ^ (name.length * 7919) ^ (heat ? 0xbeef : 0));
    const cast = name === 'top';
    paste(g, cw, ch, ppu, heat ? [104, 106, 112] : cast ? [206, 203, 197] : [182, 176, 166]);
    // low-frequency mottling of the paste
    for (let k = 0; k < 30; k++) {
      const x = r() * cw, y = r() * ch, rr = (0.06 + r() * 0.2) * Math.max(cw, ch), light = r() < 0.5;
      const gr = g.createRadialGradient(x, y, 0, x, y, rr);
      gr.addColorStop(0, light ? 'rgba(255,248,236,0.06)' : 'rgba(40,34,28,0.07)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.fillRect(x - rr, y - rr, 2 * rr, 2 * rr);
    }
    yield;
    const sz = Math.max(0.7, ppu / 260);
    if (!cast && !heat) {
      // sawn mortar: cut sand grains, quartz, feldspar and dark minerals
      yield* speckleGen(g, r, 0, 0, cw, ch, cw * ch / 7, [['rgba(255,252,244,0.3)', 0.3], ['rgba(30,28,26,0.32)', 0.3], ['rgba(200,170,130,0.22)', 0.2], ['rgba(160,168,178,0.25)', 0.2]], sz);
    } else if (!heat) {
      yield* speckleGen(g, r, 0, 0, cw, ch, cw * ch / 26, [['rgba(255,252,244,0.12)', 0.5], ['rgba(30,28,26,0.12)', 0.5]], sz);
    }
    // air voids
    for (const [u, v, rv] of voids[name]) {
      const x = u * ppu, y = v * ppu, rp = rv * ppu;
      if (cast) continue;
      g.beginPath(); g.arc(x, y, rp * 1.35, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.14)'; g.fill();
      g.beginPath(); g.arc(x, y, rp, 0, TAU); g.fillStyle = heat ? 'rgb(10,10,12)' : 'rgb(38,36,34)'; g.fill();
      g.beginPath(); g.arc(x - rp * 0.25, y + rp * 0.3, rp * 0.6, 0, TAU); g.fillStyle = 'rgba(255,255,255,0.05)'; g.fill();
    }
    if (!heat && !cast) {
      // sawn aggregate: granite scans cut flat, each with its own tone and grain direction
      for (const s of stones) {
        yield;
        const [d, u, v] = F.proj(s.x, s.y, s.z);
        if (Math.abs(d) >= s.r) continue;
        const rs = Math.sqrt(s.r * s.r - d * d) * ppu;
        if (rs < 1.2) continue;
        const cx = u * ppu, cy = v * ppu;
        if (cx < -rs * 1.4 || cy < -rs * 1.4 || cx > cw + rs * 1.4 || cy > ch + rs * 1.4) continue;
        stonePath(g, s.shape, cx, cy, rs + 1.3); g.fillStyle = 'rgba(20,18,16,0.24)'; g.fill();
        g.save();
        stonePath(g, s.shape, cx, cy, rs); g.clip();
        const sr = mulberry32(s.sd);
        const img = M && (s.kind ? M.graniteB : M.graniteG);
        if (img) scanFill(g, img, 0.26 + sr() * 0.16, ppu, cx - rs, cy - rs, rs * 2, rs * 2, sr() * 512, sr() * 512, sr() * 360);
        else { g.fillStyle = '#9a968f'; g.fillRect(cx - rs, cy - rs, rs * 2, rs * 2); }
        tint(g, s.tone, cx - rs, cy - rs, rs * 2, rs * 2);
        const gr = g.createLinearGradient(cx - rs, cy - rs, cx + rs, cy + rs);
        gr.addColorStop(0, 'rgba(255,250,240,0.06)'); gr.addColorStop(1, 'rgba(0,0,0,0.1)');
        g.fillStyle = gr; g.fillRect(cx - rs, cy - rs, rs * 2, rs * 2);
        g.restore();
      }
      // dry SAP particles in the section: small pale granules
      const ns = Math.round(F.wu * F.hv * 8);
      for (let k = 0; k < ns; k++) {
        const x = r() * cw, y = r() * ch, rs = (0.009 + r() * 0.006) * ppu;
        g.beginPath(); g.arc(x, y, rs + 1, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.25)'; g.fill();
        g.beginPath(); g.arc(x, y, rs, 0, TAU); g.fillStyle = css(P.sapDry, 0.85); g.fill();
      }
    } else if (heat) {
      // carbon fibre: short dark strands everywhere, with a faint sheen
      const nf = Math.round(F.wu * F.hv * 300);
      g.lineCap = 'round';
      for (let k = 0; k < nf; k++) {
        if (k % 120 === 119) yield;
        const x = r() * cw, y = r() * ch, a = r() * TAU, L = (0.03 + r() * 0.07) * ppu;
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * L, y + Math.sin(a) * L);
        g.strokeStyle = 'rgba(12,12,16,0.55)'; g.lineWidth = Math.max(0.8, ppu / 260); g.stroke();
        g.beginPath(); g.moveTo(x, y - 0.6); g.lineTo(x + Math.cos(a) * L, y + Math.sin(a) * L - 0.6);
        g.strokeStyle = 'rgba(190,200,215,0.1)'; g.lineWidth = Math.max(0.5, ppu / 420); g.stroke();
      }
      // carbon black: soft dark clusters
      yield;
      const nb = Math.round(F.wu * F.hv * 140);
      for (let k = 0; k < nb; k++) {
        const x = r() * cw, y = r() * ch, rb = (0.004 + r() * 0.01) * ppu;
        g.beginPath(); g.arc(x, y, rb, 0, TAU); g.fillStyle = 'rgba(6,6,8,0.5)'; g.fill();
      }
      if (name === 'front') {
        // the conductive network between the electrodes, as seen on the cut face
        g.lineCap = 'round';
        for (const pth of paths) {
          for (let k = 0; k + 1 < pth.length; k++) {
            const a = pth[k], b = pth[k + 1];
            const x0 = (a[0] + HX) * ppu, y0 = (TOP - a[1]) * ppu, x1 = (b[0] + HX) * ppu, y1 = (TOP - b[1]) * ppu;
            const gx0 = x0 + (x1 - x0) * 0.06, gy0 = y0 + (y1 - y0) * 0.06, gx1 = x1 - (x1 - x0) * 0.06, gy1 = y1 - (y1 - y0) * 0.06;
            g.beginPath(); g.moveTo(gx0, gy0); g.lineTo(gx1, gy1);
            g.strokeStyle = 'rgba(10,10,14,0.85)'; g.lineWidth = Math.max(1.4, ppu / 150); g.stroke();
            g.strokeStyle = 'rgba(160,178,196,0.3)'; g.lineWidth = Math.max(0.7, ppu / 360); g.stroke();
            g.beginPath(); g.arc(x1, y1, Math.max(1.4, ppu / 130), 0, TAU); g.fillStyle = 'rgba(4,4,6,0.85)'; g.fill();
          }
        }
      }
    }
    // a slightly darker, chipped arris along the edges
    g.strokeStyle = 'rgba(30,26,22,0.2)'; g.lineWidth = Math.max(1.2, ppu / 140);
    g.strokeRect(0, 0, cw, ch);
    return c;
  }
  // relief and surface data for a face: R = height, G = roughness of the cut stone, B = stone mask
  function* dataCanvas(name, ppu) {
    const F = FACES[name], cast = name === 'top';
    const cw = Math.round(F.wu * ppu * (cast ? 0.5 : 1)), ch = Math.round(F.hv * ppu * (cast ? 0.5 : 1)), k = cw / F.wu;
    const c = mkCanvas(cw, ch), g = c.getContext('2d');
    g.fillStyle = 'rgb(128,0,0)'; g.fillRect(0, 0, cw, ch);
    if (!cast) {
      // saw marks: faint arcs from a large circular blade
      const r = mulberry32(seed + name.length * 5);
      const bx = cw * (0.3 + r() * 0.4), by = -ch * (2.2 + r()), R0 = Math.hypot(bx, by);
      g.lineWidth = Math.max(1, k / 160);
      for (let rr = R0 - ch * 0.2; rr < R0 + ch * 1.4; rr += 2 + r() * 5) {
        g.globalCompositeOperation = r() < 0.5 ? 'lighter' : 'multiply';
        g.strokeStyle = g.globalCompositeOperation === 'lighter' ? 'rgb(' + (3 + Math.round(r() * 5)) + ',0,0)' : 'rgb(' + (246 - Math.round(r() * 8)) + ',255,255)';
        g.beginPath(); g.arc(bx, by, rr, 0, Math.PI); g.stroke();
      }
      g.globalCompositeOperation = 'source-over';
      yield;
      for (const s of stones) {
        yield;
        const [d, u, v] = F.proj(s.x, s.y, s.z);
        if (Math.abs(d) >= s.r) continue;
        const rs = Math.sqrt(s.r * s.r - d * d) * k;
        if (rs < 1.2) continue;
        const cx = u * k, cy = v * k;
        if (cx < -rs * 1.4 || cy < -rs * 1.4 || cx > cw + rs * 1.4 || cy > ch + rs * 1.4) continue;
        // interfacial transition zone: a fine groove around each stone
        stonePath(g, s.shape, cx, cy, rs + 0.8); g.fillStyle = 'rgb(100,0,0)'; g.fill();
        stonePath(g, s.shape, cx, cy, rs - 0.4); g.fillStyle = 'rgb(134,' + Math.round(s.rough * 255) + ',255)'; g.fill();
      }
    }
    for (const [u, v, rv] of voids[name]) {
      const x = u * k, y = v * k, rp = rv * k;
      if (rp < 0.7) continue;
      const gr = g.createRadialGradient(x, y, 0, x, y, rp * 1.2);
      gr.addColorStop(0, 'rgb(30,0,0)'); gr.addColorStop(0.7, 'rgb(60,0,0)'); gr.addColorStop(1, 'rgba(128,0,0,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(x, y, rp * 1.2, 0, TAU); g.fill();
    }
    return c;
  }
  function genPaths() {
    const r = mulberry32(seed + 501);
    paths = [];
    const K = 6;
    for (let p = 0; p < K; p++) {
      const y0 = TOP - 0.1 - (p + 0.2 + r() * 0.6) / K * (PL_EMB - 0.18);
      const pts = [[-XE + PL_T, y0]];
      let x = -XE + PL_T, y = y0;
      while (x < XE - PL_T - 0.05) {
        const L = 0.08 + r() * 0.1;
        const a = (r() - 0.5) * 1.5;
        x = Math.min(XE - PL_T, x + Math.cos(a) * L);
        y = clamp(y + Math.sin(a) * L * 0.8, TOP - PL_EMB + 0.06, TOP - 0.05);
        pts.push([x, y]);
      }
      pts[pts.length - 1][0] = XE - PL_T;
      const len = [0];
      for (let k = 1; k < pts.length; k++) len.push(len[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      pts.len = len;
      paths.push(pts);
    }
  }
  // canvas-side assets as a generator, so setup can run them in time slices (see sliced())
  function* buildAssets() {
    const T0 = performance.now();
    layout();
    yield;
    const ppu = (el.clientWidth || 560) < 560 ? 230 : 300;
    const A = { heal: {}, heat: {}, data: {}, ppu };
    for (const n of ['top', 'front', 'right']) {
      A.heal[n] = yield* faceCanvas(n, false, ppu);
      yield;
      A.heat[n] = yield* faceCanvas(n, true, ppu);
      yield;
      A.data[n] = yield* dataCanvas(n, ppu);
      yield;
    }
    const flat = (col) => { const c = mkCanvas(8, 8), g = c.getContext('2d'); g.fillStyle = col; g.fillRect(0, 0, 8, 8); return c; };
    A.plain = flat(css(mul(P.conc, 0.66)));
    A.plainHeat = flat(css(P.cpaste));
    A.plainData = flat('rgb(128,0,0)');
    yield;
    // fracture surface (tiles along the crack walls): torn paste, sockets and broken aggregate
    A.frac = mkCanvas(512, 512);
    {
      const g = A.frac.getContext('2d'), r = mulberry32(seed + 9);
      paste(g, 512, 512, 512 / 0.9, [178, 172, 162]);
      for (let k = 0; k < 26; k++) {
        if (k % 6 === 5) yield;
        const x = r() * 512, y = r() * 512, rr = 14 + r() * 40;
        g.save();
        g.beginPath(); g.ellipse(x, y, rr, rr * (0.5 + r() * 0.5), r() * 3, 0, TAU); g.clip();
        const img = M && (r() < 0.65 ? M.graniteG : M.graniteB);
        if (img) scanFill(g, img, 0.6, 512 / 0.9, x - rr, y - rr, rr * 2, rr * 2, r() * 512, r() * 512, r() * 360);
        tint(g, r() < 0.5 ? [150, 146, 140] : [196, 190, 182], x - rr, y - rr, rr * 2, rr * 2);
        g.restore();
        if (r() < 0.35) { g.beginPath(); g.ellipse(x + rr * 0.6, y, rr * 0.45, rr * 0.3, r() * 3, 0, TAU); g.fillStyle = 'rgba(30,28,26,0.35)'; g.fill(); }
      }
      yield* speckleGen(g, r, 0, 0, 512, 512, 16000, [['rgba(0,0,0,0.3)', 0.5], ['rgba(255,255,255,0.22)', 0.5]], 1.5);
    }
    yield;
    // healing products: calcite crystals (albedo in R, facet tilt in G/B for glints)
    A.crystal = mkCanvas(256, 256);
    A.crystalN = mkCanvas(256, 256);
    {
      const g = A.crystal.getContext('2d'), gn = A.crystalN.getContext('2d'), r = mulberry32(seed + 11);
      g.fillStyle = 'rgb(200,128,128)'; g.fillRect(0, 0, 256, 256);
      gn.fillStyle = 'rgb(128,128,255)'; gn.fillRect(0, 0, 256, 256);
      for (let k = 0; k < 2400; k++) {
        if (k % 400 === 399) yield;
        const x = r() * 256, y = r() * 256, s = 1.5 + Math.pow(r(), 2) * 6, a = r() * TAU, n = 3 + Math.floor(r() * 3);
        const pts = [];
        for (let j = 0; j < n; j++) { const th = a + j / n * TAU + (r() - 0.5) * 0.6; pts.push([x + Math.cos(th) * s, y + Math.sin(th) * s * (0.6 + r() * 0.6)]); }
        const tx = (r() - 0.5) * 1.6, ty = (r() - 0.5) * 1.6, tz = Math.sqrt(Math.max(0.05, 1 - (tx * tx + ty * ty) * 0.25));
        const draw = (ctx, col) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let j = 1; j < n; j++) ctx.lineTo(pts[j][0], pts[j][1]); ctx.closePath(); ctx.fillStyle = col; ctx.fill(); };
        draw(g, 'rgb(' + Math.round(150 + r() * 105) + ',' + Math.round(128 + tx * 60) + ',' + Math.round(128 + ty * 60) + ')');
        draw(gn, 'rgb(' + Math.round(128 + tx * 0.5 * 127) + ',' + Math.round(128 + ty * 0.5 * 127) + ',' + Math.round(tz * 255) + ')');
      }
    }
    A.blob = mkCanvas(256, 160);
    {
      // contact shadow under the block: tight and dark at the edge, a soft skirt beyond
      const g = A.blob.getContext('2d');
      const sx = 256 / (BW + 1.2), sy = 160 / (BD + 1.2);
      const bx = 0.6 * sx, by = 0.6 * sy, bw = BW * sx, bh = BD * sy;
      g.fillStyle = '#000'; g.fillRect(0, 0, 256, 160);
      // stacked soft rings: no ctx.filter needed (Safari)
      for (let k = 22; k >= 0; k--) {
        const sp = k * 1.3, al = 0.05 + 0.5 * Math.pow(1 - k / 22, 3);
        g.fillStyle = 'rgba(255,255,255,' + (al * 0.16).toFixed(3) + ')';
        g.beginPath(); g.roundRect(bx - sp, by - sp, bw + sp * 2, bh + sp * 2, sp + 1); g.fill();
      }
    }
    A.pal = mkCanvas(256, 1);
    {
      const g = A.pal.getContext('2d');
      for (let i = 0; i < 256; i++) { g.fillStyle = css(irAt(i / 255)); g.fillRect(i, 0, 1, 1); }
    }
    // the conductive network on the cut face as the infrared camera sees it (Joule heating)
    A.net = mkCanvas(512, Math.round(512 * BH / BW));
    {
      const g = A.net.getContext('2d'), k = 512 / BW;
      g.fillStyle = '#000'; g.fillRect(0, 0, A.net.width, A.net.height);
      g.lineCap = 'round'; g.lineJoin = 'round';
      for (const [wd, al] of [[7, 0.1], [3.5, 0.22], [1.6, 0.6]]) {
        g.strokeStyle = 'rgba(255,255,255,' + al + ')'; g.lineWidth = wd;
        for (const pth of paths) { g.beginPath(); pth.forEach((p, i) => { const x = (p[0] + HX) * k, y = (TOP - p[1]) * k; if (i) g.lineTo(x, y); else g.moveTo(x, y); }); g.stroke(); }
      }
    }
    A.ms = performance.now() - T0;
    return A;
  }

  /* wetness of the top face (water wicking into the paste around the crack), decays as it dries */
  const WW = 256, WH = Math.round(256 * BD / BW), WPU = WW / BW;
  const wetCv = mkCanvas(WW, WH), wetG = wetCv.getContext('2d');
  wetG.fillStyle = '#000'; wetG.fillRect(0, 0, WW, WH);
  let wetAny = false, wetClock = 0, wetDecay = 0, wetLiveT = -1e9, noWet = false;
  function drawWet(dt) {
    if (noWet) return;          // replaying to a frame where the wet map has been cleared anyway
    let live = false, healing = false;
    for (const c of active) if (c.tWater >= 0 && t >= c.tWater - 0.4 && c.n > 1) { live = true; if (c.tHeal >= 0 && t >= c.tHeal) healing = true; }
    if (!live && !wetAny) return;
    wetClock += dt; wetDecay += dt;
    if (wetClock < 1 / 30) return;
    wetClock = 0;
    const g = wetG;
    // drying: fade towards black in coarse steps (fine steps stall in 8 bits), slower while water is still coming
    if (wetDecay >= 0.25) {
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = 'rgba(0,0,0,' + (1 - Math.exp(-wetDecay / (live ? (healing ? 2.6 : 7) : 3))).toFixed(4) + ')';
      g.fillRect(0, 0, WW, WH);
      wetDecay = 0;
    }
    if (live) {
      wetLiveT = t;
      g.globalCompositeOperation = 'lighten';
      g.lineCap = 'round'; g.lineJoin = 'round';
      for (const c of active) {
        if (c.tWater < 0 || c.n < 2) continue;
        const age = clamp01((t - c.tWater) / 5);
        const halo = (0.008 + 0.032 * Math.sqrt(age)) * WPU;
        const dry = c.tHeal >= 0 && t >= c.tHeal ? Math.max(0.15, 1 - (t - c.tHeal) / 2.5) : 1;   // the paste starts drying once products form
        for (let i = 1; i < c.n; i++) {
          const w = Math.min(c.wet[i], c.wet[i - 1]);
          if (w < 0.02) continue;
          const x0 = (c.x[i - 1] + HX) * WPU, y0 = (c.z[i - 1] + HZ) * WPU, x1 = (c.x[i] + HX) * WPU, y1 = (c.z[i] + HZ) * WPU;
          for (let s = 0; s < 8; s++) {
            const f = 3.2 - s * 0.38, a = Math.pow((s + 1) / 8, 1.6);
            g.strokeStyle = 'rgba(255,255,255,' + (a * w * dry).toFixed(3) + ')';
            g.lineWidth = halo * f + (c.wc[i] * WPU);
            g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
          }
        }
        // the drop's splash spot
        if (c.dropped) {
          const p = pointAt(c, c.s0), x = (p[0] + HX) * WPU, y = (p[1] + HZ) * WPU, rr = (0.07 + 0.08 * Math.sqrt(age)) * WPU;
          const gr = g.createRadialGradient(x, y, 0, x, y, rr);
          gr.addColorStop(0, 'rgba(255,255,255,0.95)'); gr.addColorStop(0.6, 'rgba(255,255,255,0.5)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
          g.fillStyle = gr; g.fillRect(x - rr, y - rr, rr * 2, rr * 2);
        }
      }
      g.globalCompositeOperation = 'source-over';
      wetAny = true;
    } else if (t - wetLiveT > 9) {
      g.fillStyle = '#000'; g.fillRect(0, 0, WW, WH);
      wetAny = false;
    }
    wetDirty = true; needsRender = true;
  }
  function clearWet() { wetG.globalCompositeOperation = 'source-over'; wetG.fillStyle = '#000'; wetG.fillRect(0, 0, WW, WH); wetAny = false; wetDirty = true; }

  /* overlay on the top face: R = crack void, G = lip shadow and hairlines, B = healed seam */
  const OW = 1024, OH = Math.round(1024 * BD / BW), OPU = OW / BW;
  const ovCv = mkCanvas(OW, OH), ovG = ovCv.getContext('2d');
  const ox = (x) => (x + HX) * OPU, oy = (z) => (z + HZ) * OPU;

  /* ── crack geometry ──────────────────────────────── */
  let PX = 0, PZ = 0, PS = 1;
  function depthAt(x, z, m) {
    let worst = -1;
    for (let k = 0; k < topStones.length; k++) {
      const s = topStones[k], dx = x - s.x, dz = z - s.z, lim = s.r + m;
      if (Math.abs(dx) > lim || Math.abs(dz) > lim) continue;
      const pen = lim - Math.sqrt(dx * dx + dz * dz);
      if (pen > worst) worst = pen;
    }
    return worst;
  }
  // cracks run through the paste and the interface zone, so they steer around aggregate
  const FAN = [0, 0.3, 0.6, 0.95];
  function routeStep(x, z, a, step, m, side) {
    let bx = x, bz = z, bp = Infinity, ba = a, bs = side;
    for (let k = 0; k < FAN.length; k++) {
      for (let j = 0; j < (k ? 2 : 1); j++) {
        const sd = j ? -side : side, aa = a + FAN[k] * sd;
        const cx = x + Math.cos(aa) * step, cz = z + Math.sin(aa) * step;
        const p = depthAt(cx, cz, m);
        if (p <= 0) { PX = cx; PZ = cz; PS = sd; return aa; }
        if (p < bp) { bp = p; bx = cx; bz = cz; ba = aa; bs = sd; }
      }
    }
    PX = bx; PZ = bz; PS = bs;
    return ba;
  }
  function edgeAt(x, z) {
    const e = 1e-4;
    if (z >= HZ - e) return { tx: 1, tz: 0, face: 'front' };
    if (z <= -HZ + e) return { tx: 1, tz: 0, face: 'back' };
    if (x >= HX - e) return { tx: 0, tz: 1, face: 'right' };
    if (x <= -HX + e) return { tx: 0, tz: 1, face: 'left' };
    return null;
  }
  function newCrack(x, z, o) {
    while (active.length >= MAX_ACTIVE) { const c = active[0]; finishCrack(c); bake(c); }
    const F = () => new Float32Array(MAXV);
    const c = {
      n: 0, x: F(), z: F(), s: F(), nx: F(), nz: F(), w0: F(), wc: F(), d0: F(), dc: F(), birth: F(), wan: F(),
      jit: new Float32Array(MAXV * (R + 1)), rough: new Float32Array(MAXV * (R + 1) * 2),
      wet: F(), fs: F(), fw: F(), hair: [], saps: [],
      qx: [], qz: [], qi: 0, wps: o.wps || null, wi: 0, rx: x, rz: z, onT: 0,
      auto: !!o.auto, growing: true, released: false, dead: false,
      edgeA: edgeAt(x, z), edgeB: null, edgeBT: 0,
      speed: o.speed || 8, heading: o.heading || 0, meander: 0, side: rnd() < 0.5 ? 1 : -1, wn: 0, an: 0,
      t0: t, tEnd: -1, tDrop: -1, tWater: -1, tHeal: -1, sealedT: -1, s0: 0, reach: 0, wid: 1, coat: 0, absorb: 0,
      gl: null, geoLive: true, dropped: false,
    };
    appendVertex(c, x, z);
    active.push(c);
    return c;
  }
  function appendVertex(c, x, z) {
    const i = c.n;
    c.x[i] = x; c.z[i] = z;
    c.s[i] = i ? c.s[i - 1] + Math.hypot(x - c.x[i - 1], z - c.z[i - 1]) : 0;
    c.birth[i] = t;
    c.wn = clamp(c.wn * 0.88 + (rnd() - 0.5) * 0.5, -1, 1);
    c.w0[i] = W_MAX * (0.72 + 0.28 * c.wn);
    c.d0[i] = D_MAX * (0.86 + 0.14 * rnd());
    c.an = clamp(c.an * 0.9 + (rnd() - 0.5) * 0.4, -1, 1);
    c.wan[i] = c.an * W_MAX * 0.32;
    for (let k = 0; k <= R; k++) {
      c.jit[i * (R + 1) + k] = (rnd() - 0.5) * W_MAX * 0.22;
      c.rough[(i * (R + 1) + k) * 2] = (rnd() - 0.5) * 0.4;
      c.rough[(i * (R + 1) + k) * 2 + 1] = (rnd() - 0.5) * 0.4;
    }
    c.wet[i] = 0; c.fs[i] = 1; c.fw[i] = 1;
    c.n = i + 1;
    if (i === 0) { c.nx[0] = 0; c.nz[0] = 1; return; }
    let dx = x - c.x[i - 1], dz = z - c.z[i - 1], l = Math.hypot(dx, dz) || 1;
    c.nx[i] = -dz / l; c.nz[i] = dx / l;
    if (i === 1) { c.nx[0] = c.nx[1]; c.nz[0] = c.nz[1]; } else {
      dx = x - c.x[i - 2]; dz = z - c.z[i - 2]; l = Math.hypot(dx, dz) || 1;
      c.nx[i - 1] = -dz / l; c.nz[i - 1] = dx / l;
      if (i >= 4) { dx = x - c.x[i - 4]; dz = z - c.z[i - 4]; l = Math.hypot(dx, dz) || 1; c.nx[i - 2] = -dz / l; c.nz[i - 2] = dx / l; }
    }
    // hairline branches off the lips
    if (i > 3 && c.s[i] > 0.12 && c.hair.length < 16 && rnd() < 0.07) {
      const sd = rnd() < 0.5 ? 1 : -1;
      let a = Math.atan2(c.nz[i] * sd, c.nx[i] * sd) + (rnd() - 0.5) * 1.6;
      const pts = [i, sd];
      let hx = 0, hz = 0;
      const L = 0.05 + rnd() * 0.16, m = 5;
      for (let k = 1; k <= m; k++) {
        a += (rnd() - 0.5) * 0.7;
        hx += Math.cos(a) * L / m; hz += Math.sin(a) * L / m;
        pts.push(hx, hz);
      }
      c.hair.push(pts);
    }
    if (!rm && rnd() < 0.5) spawnDust(x, z, 2);
  }
  function growStep(c, tx, tz) {
    const i = c.n - 1, x = c.x[i], z = c.z[i];
    const desired = Math.atan2(tz - z, tx - x);
    c.heading += wrapA(desired - c.heading) * (c.auto ? 0.28 : 0.55);
    c.meander = c.meander * 0.85 + (rnd() - 0.5) * 0.3;
    const a = c.heading + c.meander + (rnd() - 0.5) * 0.95;
    const step = 0.032 + rnd() * 0.026;
    const chosen = routeStep(x, z, a, step, 0.01 + W_MAX * 0.28, c.side);
    c.side = PS;
    c.heading += wrapA(chosen - c.heading) * 0.3;
    let nx = PX, nz = PZ;
    if (Math.abs(nx) >= HX || Math.abs(nz) >= HZ) {
      if (c.s[i] < 0.2) { nx = clamp(nx, -HX + 0.01, HX - 0.01); nz = clamp(nz, -HZ + 0.01, HZ - 0.01); }
      else {
        // ends at a side face: clip the step to the boundary, away from the corners
        const ddx = nx - x, ddz = nz - z;
        let k = 1;
        if (Math.abs(nx) > HX) k = Math.min(k, ((nx > 0 ? HX : -HX) - x) / ddx);
        if (Math.abs(nz) > HZ) k = Math.min(k, ((nz > 0 ? HZ : -HZ) - z) / ddz);
        nx = x + ddx * k; nz = z + ddz * k;
        if (Math.abs(Math.abs(nx) - HX) < Math.abs(Math.abs(nz) - HZ)) { nx = nx > 0 ? HX : -HX; nz = clamp(nz, -HZ + 0.14, HZ - 0.14); }
        else { nz = nz > 0 ? HZ : -HZ; nx = clamp(nx, -HX + 0.14, HX - 0.14); }
        appendVertex(c, nx, nz);
        c.edgeB = edgeAt(nx, nz); c.edgeBT = t;
        endGrowth(c);
        return step;
      }
    }
    appendVertex(c, nx, nz);
    return step;
  }
  function endGrowth(c) {
    c.growing = false; c.tEnd = t;
    if (c.n < 4) { c.dead = true; return; }
    const L = c.s[c.n - 1];
    // water arrives at mid-crack; SAP particles exposed in the crack faces
    c.s0 = L * (0.4 + rnd() * 0.2);
    c.reach = Math.max(c.s0, L - c.s0) + 0.08;
    c.tDrop = t + 0.3;
    const mA = c.edgeA ? 0.15 : 0.22, mB = c.edgeB ? 0.15 : 0.22;
    let s = mA + rnd() * 0.1, sd = rnd() < 0.5 ? 1 : -1;
    while (s < L - mB && c.saps.length < MAX_SAP - 4) {
      c.saps.push({ s, f: 0.08 + rnd() * 0.22, sd, r0: 0.017 + rnd() * 0.007, t0: -1, k: 0, sec: -1 });
      s += 0.17 + rnd() * 0.1;
      if (rnd() < 0.8) sd = -sd;
    }
    // particles cut by the side face, seen in section in the crack's profile
    if (c.edgeA) { c.saps.push({ s: 0, f: 0.3, sd: 1, r0: 0.02, t0: -1, k: 0, sec: 0 }); c.saps.push({ s: 0, f: 0.58, sd: -1, r0: 0.018, t0: -1, k: 0, sec: 0 }); }
    if (c.edgeB) { c.saps.push({ s: L, f: 0.34, sd: -1, r0: 0.02, t0: -1, k: 0, sec: 1 }); c.saps.push({ s: L, f: 0.6, sd: 1, r0: 0.018, t0: -1, k: 0, sec: 1 }); }
  }
  function grow(c, dt) {
    let budget = c.speed * dt, guard = 0;
    while (budget > 0 && guard++ < 60) {
      if (c.n >= MAXV - 1 || t - c.t0 > 12) { endGrowth(c); return; }
      const i = c.n - 1;
      let tx, tz, wp = null;
      if (c.auto) {
        wp = c.wps && c.wps[c.wi];
        if (!wp) { endGrowth(c); return; }
        tx = wp.x; tz = wp.z;
      } else {
        if (c.qi >= c.qx.length) { if (c.released) endGrowth(c); return; }
        tx = c.qx[c.qi]; tz = c.qz[c.qi];
      }
      const dx = tx - c.x[i], dz = tz - c.z[i];
      const near2 = dx * dx + dz * dz < (c.auto ? 0.008 : 0.003);
      const passed = !(wp && wp.edge) && dx * (tx - c.rx) + dz * (tz - c.rz) < 0;
      if ((near2 && !(wp && wp.edge)) || passed || c.onT > 80) {
        c.rx = tx; c.rz = tz; c.onT = 0;
        if (c.auto) c.wi++; else c.qi++;
        continue;
      }
      c.onT++;
      budget -= growStep(c, tx, tz);
      if (!c.growing) return;
    }
  }
  // direction and scale for the lip offset at vertex i: at a side face it runs along the face
  const DIR = { x: 0, z: 0, k: 1, term: false };
  function lipDir(c, i) {
    const e = i === 0 ? c.edgeA : (i === c.n - 1 && !c.growing ? c.edgeB : null);
    if (e) {
      let dx = e.tx, dz = e.tz;
      const d = dx * c.nx[i] + dz * c.nz[i];
      if (d < 0) { dx = -dx; dz = -dz; }
      DIR.x = dx; DIR.z = dz; DIR.k = 1 / Math.max(0.35, Math.abs(d)); DIR.term = true;
    } else { DIR.x = c.nx[i]; DIR.z = c.nz[i]; DIR.k = 1; DIR.term = false; }
    return DIR;
  }
  function computeCrack(c) {
    const n = c.n, tip = c.s[n - 1];
    if (c.tEnd >= 0) c.wid = 1 + 0.12 * ease3(clamp01((t - c.tEnd) / 1.0));
    const ekB = c.edgeB ? ease3(clamp01((t - c.edgeBT) / 0.35)) : 0;
    for (let i = 0; i < n; i++) {
      const open = ease3(clamp01((t - c.birth[i]) / 0.35));
      const tB = c.edgeB ? 1 - (1 - smooth(0, 0.22, tip - c.s[i])) * (1 - ekB) : smooth(0, 0.22, tip - c.s[i]);
      const tA = c.edgeA ? 1 : smooth(0, 0.22, c.s[i]);
      c.wc[i] = c.w0[i] * open * c.wid * tA * tB;
      const lB = c.edgeB ? 1 - (1 - smooth(0, 0.4, tip - c.s[i])) * (1 - ekB) : smooth(0, 0.4, tip - c.s[i]);
      const lA = c.edgeA ? 1 : smooth(0, 0.4, c.s[i]);
      c.dc[i] = c.d0[i] * Math.sqrt(open) * (0.3 + 0.7 * lA * lB);
    }
    if (c.geoLive && !c.growing && t - c.tEnd > 1.25) c.geoLive = false;
    // water drops, then a front that spreads along the crack (capillary, ~sqrt t)
    if (c.tDrop >= 0 && t >= c.tDrop && !c.dropped) {
      c.dropped = true;
      const p = pointAt(c, c.s0);
      for (let k = 0; k < drops.length; k++) { const d = drops[k]; d.on = true; d.splashed = false; d.x = p[0]; d.z = p[1]; d.t0 = t + k * 0.14; }
      c.tWater = t + 0.36;
    }
    if (c.tWater >= 0 && t >= c.tWater) {
      const q = clamp01((t - c.tWater) / TW), front = c.reach * Math.sqrt(q);
      for (let i = 0; i < n; i++) {
        const a = smooth(0, 0.1, front - Math.abs(c.s[i] - c.s0));
        if (a > c.wet[i]) c.wet[i] = a;
      }
      if (c.tHeal < 0) c.tHeal = c.tWater + TW * 0.55 + 1.6;
    }
    // SAP swells where the water reaches it
    let sw = 0;
    for (const sp of c.saps) {
      if (sp.t0 < 0) { const w = c.wet[idxAt(c, sp.s)]; if (w > 0.5) sp.t0 = t + 0.08; }
      sp.k = sp.t0 < 0 ? 0 : clamp01((t - sp.t0) / 1.3);
      sw += sp.k;
    }
    c.absorb = c.saps.length ? sw / c.saps.length : 0;
    // healing products: a layer grows from both faces; the narrow parts seal first
    if (c.tHeal >= 0 && t >= c.tHeal) {
      const th = HEAL_RATE * (t - c.tHeal);
      c.coat = clamp01((t - c.tHeal) / 2.4);
      let open = 0;
      for (let i = 0; i < n; i++) {
        const w = c.wc[i];
        c.fs[i] = w > 1e-4 ? clamp01(1 - 2 * th / w) : 0;
        if (c.fs[i] > 0) open++;
      }
      if (!open && c.sealedT < 0) c.sealedT = t;
    }
    for (let i = 0; i < n; i++) c.fw[i] = Math.min(0.97, 0.97 - (0.97 - 0.025) * c.wet[i] + 0.035 * c.absorb * c.wet[i]);
  }
  function idxAt(c, s) {
    let lo = 0, hi = c.n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c.s[m] <= s) lo = m; else hi = m; }
    return s - c.s[lo] < c.s[hi] - s ? lo : hi;
  }
  function pointAt(c, s) {
    let lo = 0, hi = c.n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c.s[m] <= s) lo = m; else hi = m; }
    const k = clamp01((s - c.s[lo]) / (c.s[hi] - c.s[lo] || 1));
    return [c.x[lo] + (c.x[hi] - c.x[lo]) * k, c.z[lo] + (c.z[hi] - c.z[lo]) * k, lo, k];
  }
  // jump a crack straight to its sealed state
  function finishCrack(c) {
    if (c.growing) endGrowth(c);
    if (c.dead) return;
    const past = t - 30;
    for (let i = 0; i < c.n; i++) { c.birth[i] = past; c.wet[i] = 1; }
    c.tEnd = past; c.edgeBT = past; c.tDrop = past; c.dropped = true; c.tWater = past; c.tHeal = past;
    for (const sp of c.saps) sp.t0 = past;
    computeCrack(c);
  }
  function seamAlpha(sm) { return sm.dying ? sm.fade : (rm ? 0.62 : SEAM_FLOOR + (1 - SEAM_FLOOR) * Math.exp(-(t - sm.bakedAt) / 8)); }
  function bake(c) {
    const k = active.indexOf(c);
    if (k >= 0) active.splice(k, 1);
    if (!c.dead && c.n > 3) {
      // keep the outline, the hairlines and the face notches of the sealed crack
      const poly = [];
      for (let i = 0; i < c.n; i++) { const p = lipPoint(c, i, -1, 1, 0); poly.push(ox(p[0]), oy(p[1])); }
      for (let i = c.n - 1; i >= 0; i--) { const p = lipPoint(c, i, 1, 1, 0); poly.push(ox(p[0]), oy(p[1])); }
      const hairs = c.hair.map((h) => hairPts(c, h));
      const notches = [];
      for (const end of [0, c.n - 1]) {
        const e = end === 0 ? c.edgeA : c.edgeB;
        if (!e) continue;
        const d = lipDir(c, end);
        notches.push([c.x[end], c.z[end], 0.5 * c.wc[end] * d.k, c.dc[end]]);
      }
      seams.push({ poly, hairs, notches, bakedAt: t, dying: false, fade: 1, alpha: 1 });
      let live = 0;
      for (const sm of seams) if (!sm.dying) live++;
      if (live > MAX_SEAMS) for (const sm of seams) if (!sm.dying) { sm.dying = true; sm.fade = seamAlpha(sm); break; }
    }
    disposeCrackGL(c);
    lastBake = t;
    ovDirty = true; notchDirty = true; needsRender = true;
  }
  function clearSeams() { seams.length = 0; ovDirty = true; notchDirty = true; needsRender = true; }
  function updateSeams(dt) {
    for (let i = seams.length - 1; i >= 0; i--) {
      const sm = seams[i];
      if (sm.dying) { sm.fade -= rm ? 1 : dt / 1.4; if (sm.fade <= 0) { seams.splice(i, 1); ovDirty = true; notchDirty = true; continue; } }
      const a = seamAlpha(sm);
      if (Math.abs(a - sm.alpha) > 0.015) { sm.alpha = a; ovDirty = true; notchDirty = true; needsRender = true; }
    }
  }
  function lipPoint(c, i, sd, inset, shrink) {
    const d = lipDir(c, i);
    const h = Math.max(0, 0.5 * c.wc[i] * d.k * inset - shrink) * sd;
    return [c.x[i] + d.x * h, c.z[i] + d.z * h];
  }
  function hairPts(c, h) {
    const i = h[0], sd = h[1], p = lipPoint(c, i, sd, 1, 0);
    const out = [ox(p[0]), oy(p[1])];
    for (let k = 2; k < h.length; k += 2) out.push(ox(p[0] + h[k]), oy(p[1] + h[k + 1]));
    return out;
  }
  function drawOverlay() {
    const g = ovG;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#000'; g.fillRect(0, 0, OW, OH);
    g.globalCompositeOperation = 'lighter';
    g.lineJoin = 'round'; g.lineCap = 'round';
    const poly = (pts) => { g.beginPath(); g.moveTo(pts[0], pts[1]); for (let k = 2; k < pts.length; k += 2) g.lineTo(pts[k], pts[k + 1]); };
    for (const sm of seams) {
      const a = sm.alpha * (sm.dying ? sm.fade : 1);
      if (a <= 0.004) continue;
      poly(sm.poly); g.closePath();
      g.fillStyle = 'rgba(0,0,255,' + a.toFixed(3) + ')'; g.fill();
      g.strokeStyle = 'rgba(0,0,255,' + (a * 0.6).toFixed(3) + ')'; g.lineWidth = 1.5; g.stroke();
      g.strokeStyle = 'rgba(0,0,255,' + (a * 0.55).toFixed(3) + ')'; g.lineWidth = 2.2;
      for (const h of sm.hairs) { poly(h); g.stroke(); }
    }
    for (const c of active) {
      if (c.n < 2) continue;
      const L = [], Rr = [];
      for (let i = 0; i < c.n; i++) { L.push(lipPoint(c, i, -1, 1, 0)); Rr.push(lipPoint(c, i, 1, 1, 0)); }
      g.beginPath(); g.moveTo(ox(L[0][0]), oy(L[0][1]));
      for (let i = 1; i < c.n; i++) g.lineTo(ox(L[i][0]), oy(L[i][1]));
      for (let i = c.n - 1; i >= 0; i--) g.lineTo(ox(Rr[i][0]), oy(Rr[i][1]));
      g.closePath();
      g.strokeStyle = 'rgba(0,70,0,1)'; g.lineWidth = 9; g.stroke();
      g.strokeStyle = 'rgba(0,80,0,1)'; g.lineWidth = 5; g.stroke();
      g.strokeStyle = 'rgba(0,90,0,1)'; g.lineWidth = 2.4; g.stroke();
      for (const h of c.hair) {
        const op = clamp01(c.wc[h[0]] / (W_MAX * 0.5));
        if (op < 0.05) continue;
        poly(hairPts(c, h));
        g.strokeStyle = 'rgba(0,' + Math.round(230 * op) + ',0,1)'; g.lineWidth = 3; g.stroke();
      }
      // the void: drawn a hair narrower than the walls so the surface overlaps their lips
      g.beginPath();
      for (let i = 0; i < c.n; i++) { const p = lipPoint(c, i, -1, 0.94, 0.002); if (i) g.lineTo(ox(p[0]), oy(p[1])); else g.moveTo(ox(p[0]), oy(p[1])); }
      for (let i = c.n - 1; i >= 0; i--) { const p = lipPoint(c, i, 1, 0.94, 0.002); g.lineTo(ox(p[0]), oy(p[1])); }
      g.closePath();
      g.fillStyle = 'rgb(255,0,0)'; g.fill();
    }
  }

  /* ── heat ────────────────────────────────────────── */
  function stepHeat(dt, power) {
    const sub = Math.max(1, Math.ceil(dt / 0.01)), h = dt / sub;
    const dx2 = (BW / NX) ** 2, dz2 = (BD / NZ) ** 2;
    let T = Tf, N = Tn;
    for (let s = 0; s < sub; s++) {
      for (let j = 0; j < NZ; j++) {
        for (let i = 0; i < NX; i++) {
          const k = j * NX + i, c = T[k];
          const l = T[i > 0 ? k - 1 : k + 1], r = T[i < NX - 1 ? k + 1 : k - 1];
          const u = T[j > 0 ? k - NX : k + NX], d = T[j < NZ - 1 ? k + NX : k - NX];
          N[k] = c + h * (ALPHA * ((l + r - 2 * c) / dx2 + (u + d - 2 * c) / dz2) + power * GAIN * Qs[k] - KC * c);
        }
      }
      const tmp = T; T = N; N = tmp;
    }
    if (T !== Tf) Tf.set(T);
    let mx = 0, am = 0;
    for (let k = 0; k < Tf.length; k++) { const v = Tf[k]; if (v > mx) { mx = v; am = k; } fieldBytes[k] = clamp(Math.round(v * 255), 0, 255); }
    fieldMax = mx; fieldArg = am; fieldDirty = true;
  }

  /* ── idle demo, input actions ───────────────────── */
  function autoCrack() {
    const fb = rnd() < 0.62, wps = [];
    let x0, z0, heading;
    if (fb) {
      // front to back, so the cut face shows the crack's profile
      x0 = (rnd() - 0.5) * 1.6; z0 = HZ; heading = -Math.PI / 2;
      let x = x0;
      for (let k = 1; k <= 2; k++) { x = clamp(x + (rnd() - 0.5) * 0.7, -HX + 0.4, HX - 0.4); wps.push({ x, z: HZ - BD * k / 3 }); }
      wps.push({ x: clamp(x + (rnd() - 0.5) * 0.6, -HX + 0.3, HX - 0.3), z: -HZ - 0.3, edge: true });
    } else {
      x0 = HX; z0 = (rnd() - 0.5) * 0.9; heading = Math.PI;
      let z = z0;
      for (let k = 1; k <= 3; k++) { z = clamp(z + (rnd() - 0.5) * 0.55, -HZ + 0.3, HZ - 0.3); wps.push({ x: HX - BW * k / 4, z }); }
      wps.push({ x: -HX - 0.3, z: clamp(z + (rnd() - 0.5) * 0.5, -HZ + 0.25, HZ - 0.25), edge: true });
    }
    autoCount++;
    return newCrack(x0, z0, { auto: true, wps, speed: fb ? 1.9 : 2.8, heading });
  }
  function tapCrack(x, z) {
    const a = rnd() * TAU, L = 0.55 + rnd() * 0.4, cx = Math.cos(a), cz = Math.sin(a);
    const sx = clamp(x - cx * L / 2, -HX + 0.05, HX - 0.05), sz = clamp(z - cz * L / 2, -HZ + 0.05, HZ - 0.05);
    const ex = clamp(x + cx * L / 2, -HX + 0.05, HX - 0.05), ez = clamp(z + cz * L / 2, -HZ + 0.05, HZ - 0.05);
    return newCrack(sx, sz, { auto: true, wps: [{ x, z }, { x: ex, z: ez }], speed: 3, heading: a });
  }
  function settleCracks() { while (active.length) { const c = active[0]; finishCrack(c); bake(c); } }
  function setMode(m, byUser) {
    if (byUser) { userTouched = true; lastInteraction = t; hint.style.opacity = '0'; }
    if (m === mode) return;
    mode = m; modeGoal = m === 'heat' ? 1 : 0; modeSwitchT = t; cyclesInMode = 0;
    powerBtn = false; powerHold = false; powerAuto = false; heatIdleT = t;
    if (m === 'heat') settleCracks();
    if (rm) { modeT = modeGoal; if (m === 'heat') clearSeams(); else { Tf.fill(0); stepHeat(0.001, 0); } stillState(); }
    updateUI(true);
    needsRender = true; shadowDirty = true;
    kick();
  }
  function crackAction() {
    userTouched = true; lastInteraction = t; hint.style.opacity = '0';
    if (mode !== 'heal') return;
    if (rm) { settleCracks(); autoCrack(); runTo('mid'); }
    else autoCrack();
    kick();
  }
  function heatAction() {
    userTouched = true; lastInteraction = t; hint.style.opacity = '0';
    if (mode !== 'heat') return;
    powerBtn = !(powerBtn || powerAuto);
    powerAuto = false;
    if (rm) runHeat(powerBtn ? 9 : 0);
    updateUI();
    kick();
  }
  // video and capture mode: a demo cycle starts from the same clock and seed every time
  function beginCycle() {
    t = T_CYCLE;
    rng = mulberry32(DEMO_SEED);
    modeSwitchT = heatIdleT = T_CYCLE - 1;
    lastBake = lastInteraction = autoOffT = wetLiveT = -1e9;
    wetClock = 0; wetDecay = 0;
    cycleStarts++;
  }
  let cycleStarts = 0;
  function demo() {
    if (rm || ptr.down) return;
    if (mode === 'heal') {
      if (modeT > 0.001 || active.length) return;
      const since = t - Math.max(lastBake, lastInteraction, modeSwitchT);
      if (!userTouched) {
        if (cyclesInMode === 0 && since >= (autoCount === 0 ? 0.8 : 1.0)) { if (VID || CAP) beginCycle(); autoCrack(); cyclesInMode++; }
        else if (cyclesInMode > 0 && since >= 2.4) setMode('heat', false);
      } else if (since >= 6 && t - lastInteraction >= 6) { autoCrack(); }
    } else {
      if (modeT < 0.999) return;
      const since = t - Math.max(modeSwitchT + 0.9, lastInteraction);
      if (!userTouched) {
        if (cyclesInMode === 0 && since >= 0.7) { powerAuto = true; autoOffT = t + 5.5; cyclesInMode++; }
        else if (cyclesInMode > 0 && !powerAuto && t - autoOffT >= 2.6) setMode('heal', false);
      } else if (!powerBtn && !powerHold && !powerAuto && fieldMax < 0.12 && t - lastInteraction >= 7 && t - heatIdleT >= 7) {
        powerAuto = true; autoOffT = t + 5;
      }
      if (powerAuto && t >= autoOffT) { powerAuto = false; heatIdleT = t; }
    }
  }

  /* ── simulation step ─────────────────────────────── */
  let updN = 0;
  function update(dt) {
    updN++;
    t += dt;
    if (modeT !== modeGoal) {
      modeT = modeGoal > modeT ? Math.min(modeGoal, modeT + dt / 0.9) : Math.max(modeGoal, modeT - dt / 0.9);
      needsRender = true; shadowDirty = true;
    }
    if (modeT > 0.5 && seams.length) clearSeams();
    if (modeT > 0.5 && wetAny) clearWet();
    if (modeT < 0.34 && fieldMax > 0) { Tf.fill(0); stepHeat(0.001, 0); }
    demo();
    for (const c of active) { if (c.growing) grow(c, dt); if (!c.dead) computeCrack(c); }
    for (let k = active.length - 1; k >= 0; k--) {
      const c = active[k];
      if (c.dead) { active.splice(k, 1); disposeCrackGL(c); ovDirty = true; notchDirty = true; }
      else if (c.sealedT >= 0 && t - c.sealedT > 0.9) bake(c);
    }
    if (active.length) { needsRender = true; for (const c of active) if (c.geoLive) { ovDirty = true; notchDirty = true; } }
    updateSeams(dt);
    drawWet(dt);
    for (const d of drops) {
      if (!d.on) continue;
      needsRender = true;
      if (!d.splashed && t - d.t0 > 0.36) { d.splashed = true; if (!rm) spawnFlecks(d.x, d.z); }
      if (t - d.t0 > 0.9) d.on = false;
    }
    for (const f of flecks) {
      if (!f.on) continue;
      f.life += dt; f.vy -= 6 * dt; f.x += f.vx * dt; f.y += f.vy * dt; f.z += f.vz * dt;
      if (f.y < TOP + 0.005 || f.life > 0.8) f.on = false;
      needsRender = true;
    }
    let anyDust = false;
    for (const p of dust) {
      if (!p.on) continue;
      p.life += dt;
      if (p.life >= p.max) { p.on = false; continue; }
      p.vy -= 3.2 * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      if (p.y < TOP + 0.004) { p.y = TOP + 0.004; p.vy *= -0.3; p.vx *= 0.6; p.vz *= 0.6; }
      anyDust = true;
    }
    if (anyDust) needsRender = true;
    // heat
    const want = mode === 'heat' && modeT > 0.98 && (powerBtn || powerHold || powerAuto) ? 1 : 0;
    const pw0 = pw;
    pw += (want - pw) * (1 - Math.exp(-dt / 0.25));
    if (Math.abs(pw - want) < 0.002) pw = want;
    if (pw > 0 || fieldMax > 0.002) { stepHeat(dt, pw); needsRender = true; }
    if (pw !== pw0) needsRender = true;
    if (!rm) {
      const k = 1 - Math.exp(-dt / 0.35);
      if (parX !== parTX || parY !== parTY) {
        parX += (parTX - parX) * k; parY += (parTY - parY) * k;
        if (Math.abs(parX - parTX) < 1e-3) parX = parTX;
        if (Math.abs(parY - parTY) < 1e-3) parY = parTY;
        needsRender = true;
      }
    }
    updateUI();
  }
  function spawnFlecks(x, z) {
    for (const f of flecks) {
      const a = rnd() * TAU, sp = 0.35 + rnd() * 0.5;
      f.on = true; f.life = 0; f.x = x; f.y = TOP + 0.01; f.z = z;
      f.vx = Math.cos(a) * sp; f.vz = Math.sin(a) * sp; f.vy = 0.7 + rnd() * 0.9; f.r = 0.006 + rnd() * 0.008;
    }
  }
  function spawnDust(x, z, n) {
    for (let k = 0; k < n; k++) {
      const p = dust.find((q) => !q.on);
      if (!p) return;
      p.on = true; p.life = 0; p.max = 0.4 + rnd() * 0.5;
      p.x = x; p.y = TOP + 0.01; p.z = z;
      p.vx = (rnd() - 0.5) * 0.5; p.vy = 0.3 + rnd() * 0.6; p.vz = (rnd() - 0.5) * 0.5;
    }
  }
  // reduced motion: advance off-screen to a telling instant, then draw one still frame
  function runTo(what) {
    for (let k = 0; k < 900; k++) {
      const c = active[active.length - 1];
      if (!c) break;
      if (what === 'mid' && c.tHeal >= 0 && t - c.tHeal > 1.7) break;
      update(1 / 60);
    }
    for (const d of drops) d.on = false;
    for (const p of dust) p.on = false;
    for (const f of flecks) f.on = false;
    needsRender = true;
    if (G) renderNow();
  }
  function runHeat(sec) {
    powerAuto = false;
    if (sec > 0) { for (let k = 0; k < sec * 30; k++) stepHeat(1 / 30, 1); pw = 1; }
    else { Tf.fill(0); stepHeat(0.001, 0); pw = 0; }
    needsRender = true;
    updateUI();
    if (G) renderNow();
  }
  function stillState() {
    layout();
    if (mode === 'heal') { if (!active.length) { autoCrack(); runTo('mid'); } }
    else runHeat(powerBtn ? 9 : 0);
    needsRender = true;
  }

  /* ── UI text ─────────────────────────────────────── */
  // the readout: the stage of the crack in Heal mode, the surface maximum (°C) in Heat mode
  function readout() { return mode === 'heal' && modeT < 0.5 ? stage() : Math.round(T_AMB + T_SPAN * fieldMax); }
  function stage() {
    const c = active[active.length - 1];
    if (!c) return seams.length ? 'Sealed' : 'Intact';
    if (c.growing) return 'Cracking';
    if (c.sealedT >= 0) return 'Sealed';
    if (c.tHeal >= 0 && t >= c.tHeal) return 'Healing products seal it';
    if (c.absorb > 0.15) return 'SAP swells, plugs the crack';
    if (c.tWater >= 0 && t >= c.tWater - 0.4) return 'Water seeps in';
    return 'Cracked';
  }
  // what the controls show: the simulation, or over the video the video's own timeline
  function updateUI(force) {
    const U = VID && !revealed ? vidUI : null;
    const md = U ? U.mode : mode;
    if (force) {
      const heal = md === 'heal';
      btnHeal.className = heal ? 'fx-btn' : 'fx-btn ghost';
      btnHeat.className = heal ? 'fx-btn ghost' : 'fx-btn';
      btnHeal.setAttribute('aria-pressed', String(heal));
      btnHeat.setAttribute('aria-pressed', String(!heal));
      hint.textContent = heal ? (tiny ? 'Drag to crack the top' : 'Drag across the top to crack it') : (tiny ? 'Hold the block to heat it' : 'Press Heat, or hold the block');
      legend.innerHTML = heal
        ? '<i style="width:9px;height:9px;border-radius:50%;flex:none;background:' + css(P.gel) + ';box-shadow:0 0 0 2px ' + css(P.gel, 0.25) + '"></i>SAP particle swells · crack seals'
        : '<b style="font:700 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;color:var(--fx-ink);padding:2px 4px;border:1px solid rgba(255,255,255,.45);border-radius:3px">IR</b>' +
          '<span style="font-variant-numeric:tabular-nums">' + T_AMB + ' °C</span><i style="width:56px;height:6px;border-radius:1px;flex:none;background:' + IR_CSS + ';box-shadow:0 0 0 1px rgba(0,0,0,.35)"></i><span style="font-variant-numeric:tabular-nums">' + (T_AMB + T_SPAN) + ' °C</span>';
      desc.textContent = heal
        ? 'Illustrative self-healing composite. Drag across the top of the block, or press Crack it: water enters the crack, superabsorbent polymer particles swell and plug it, and healing products seal it.'
        : 'Illustrative self-heating composite with two copper electrodes, seen through an infrared camera. Press Heat, or hold the block: current flows through the conductive fibre network and the surface warms outward from between the electrodes, shown in false colour.';
      // (the video's stages are not announced: the video is decorative, the live figure is not)
      if (heal && !U) ro.setAttribute('aria-live', 'polite'); else ro.removeAttribute('aria-live');
      if (G) { G.canvas.setAttribute('aria-label', heal ? 'Crack the block' : 'Heat the block'); G.canvas.style.cursor = heal ? 'crosshair' : 'pointer'; }
      actState = '';
      roText = ''; roHTML = '';
    }
    const st = md === 'heal' ? 'crack' : ((U ? U.power : powerBtn || powerAuto) ? 'stop' : 'heat');
    if (st !== actState) {
      actState = st;
      act.textContent = st === 'crack' ? 'Crack it' : st === 'stop' ? 'Stop' : 'Heat';
      act.className = st === 'heat' ? 'fx-btn' : 'fx-btn ghost';
      act.setAttribute('aria-label', st === 'crack' ? 'Crack the block and watch it heal' : st === 'stop' ? 'Switch the current off' : 'Switch the current on');
    }
    const r = U ? U.ro : readout();
    if (typeof r === 'string') {
      const s = r;
      if (s !== roText) {
        roText = s; roHTML = '';
        const short = { 'Healing products seal it': 'Products seal it', 'SAP swells, plugs the crack': 'SAP swells' };
        ro.textContent = narrow && short[s] ? short[s] : s;
      }
    } else {
      const T = r;
      const html = (narrow ? '' : 'Surface max ') + T + ' °C<span style="font-weight:500;color:var(--fx-muted)"> · illustrative</span>';
      if (html !== roHTML) { roHTML = html; roText = ''; ro.innerHTML = html; }
    }
  }

  /* ── GPU side ────────────────────────────────────── */
  const EXPOSURE = 1.0;
  let envRot = 2.6;
  const PP_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const AGX_GLSL = `
vec3 fxAgxContrast(vec3 x) { vec3 x2 = x * x; vec3 x4 = x2 * x2; return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232; }
vec3 fxAgx(vec3 color) {
  const mat3 toR2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
  const mat3 fromR2020 = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  color = inset * (toR2020 * color);
  color = clamp((log2(max(color, 1e-10)) + 12.47393) / 16.5, 0.0, 1.0);
  color = outset * fxAgxContrast(color);
  color = pow(max(vec3(0.0), color), vec3(2.2));
  return clamp(fromR2020 * color, 0.0, 1.0);
}`;
  const SRGB_GLSL = `
vec3 fxToSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }`;
  // ground-truth-style ambient occlusion (horizon search per slice, cosine-weighted), half resolution
  const AO_FRAG = `
uniform sampler2D tDepth;
uniform mat4 uProjInv;
uniform vec2 uTexel;
uniform float uRadius;
uniform float uPxPerUnit;
uniform float uSlices;
uniform float uSteps;
varying vec2 vUv;
vec3 fxVP(vec2 uv) { float d = texture2D(tDepth, uv).r; vec4 p = uProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0); return p.xyz / p.w; }
float fxIgn(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  // this pass runs at half resolution, so its pixel centres fall exactly between two depth texels and
  // the fetch would flip from row to row (stripes on the bench at some card sizes): snap to a texel centre
  vec2 uv = (floor(vUv / uTexel) + 0.5) * uTexel;
  float d0 = texture2D(tDepth, uv).r;
  if (d0 >= 0.99999) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
  vec3 P = fxVP(uv);
  vec3 Pr = fxVP(uv + vec2(uTexel.x, 0.0)), Pl = fxVP(uv - vec2(uTexel.x, 0.0));
  vec3 Pu = fxVP(uv + vec2(0.0, uTexel.y)), Pd = fxVP(uv - vec2(0.0, uTexel.y));
  vec3 dx = abs(Pr.z - P.z) < abs(P.z - Pl.z) ? Pr - P : P - Pl;
  vec3 dy = abs(Pu.z - P.z) < abs(P.z - Pd.z) ? Pu - P : P - Pd;
  vec3 N = normalize(cross(dx, dy));
  vec3 V = normalize(-P);
  float rPx = min(uRadius * uPxPerUnit / -P.z, 90.0);
  float nz = fxIgn(gl_FragCoord.xy), nz2 = fxIgn(gl_FragCoord.yx * 1.7 + 11.0);
  float vis = 0.0;
  for (int s = 0; s < 4; s++) {
    if (float(s) >= uSlices) break;
    float phi = (float(s) + nz) * 3.14159265 / uSlices;
    vec2 om = vec2(cos(phi), sin(phi));
    vec3 dir = vec3(om, 0.0);
    vec3 ortho = dir - dot(dir, V) * V;
    vec3 axis = normalize(cross(ortho, V));
    vec3 pn = N - axis * dot(N, axis);
    float pnl = max(length(pn), 1e-4);
    float cosn = clamp(dot(pn, V) / pnl, 0.0, 1.0);
    float n = sign(dot(ortho, pn)) * acos(cosn);
    float low0 = cos(n + 1.5707963), low1 = cos(n - 1.5707963);
    float hc0 = low0, hc1 = low1;
    for (int j = 0; j < 6; j++) {
      if (float(j) >= uSteps) break;
      float st = (float(j) + nz2) / uSteps;
      vec2 off = om * (st * st * rPx + 1.5) * uTexel;
      vec3 S0 = fxVP(uv + off) - P, S1 = fxVP(uv - off) - P;
      float l0 = length(S0), l1 = length(S1);
      float w0 = 1.0 - smoothstep(0.55 * uRadius, uRadius, l0), w1 = 1.0 - smoothstep(0.55 * uRadius, uRadius, l1);
      hc0 = max(hc0, mix(low0, dot(S0 / max(l0, 1e-5), V), w0));
      hc1 = max(hc1, mix(low1, dot(S1 / max(l1, 1e-5), V), w1));
    }
    float h0 = -acos(clamp(hc1, -1.0, 1.0)), h1 = acos(clamp(hc0, -1.0, 1.0));
    h0 = n + clamp(h0 - n, -1.5707963, 1.5707963);
    h1 = n + clamp(h1 - n, -1.5707963, 1.5707963);
    float sn = sin(n);
    vis += pnl * ((cosn + 2.0 * h0 * sn - cos(2.0 * h0 - n)) + (cosn + 2.0 * h1 * sn - cos(2.0 * h1 - n))) * 0.25;
  }
  gl_FragColor = vec4(clamp(vis / uSlices, 0.0, 1.0), -P.z, 0.0, 1.0);
}`;
  // AO, macro depth of field, AgX, grade, and the infrared camera's thermal fusion
  const COMP_FRAG = `
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform sampler2D tAO;
uniform sampler2D tField;
uniform sampler2D tPal;
uniform sampler2D tNet;
uniform mat4 uProjInv;
uniform mat4 uCamWorld;
uniform vec2 uTexel;
uniform vec2 uAOTexel;
uniform float uAOStr;
uniform float uExposure;
uniform float uNear;
uniform float uFar;
uniform float uDof;
uniform float uDofK;
uniform float uDofMax;
uniform vec2 uFocus;
uniform float uIR;
uniform float uIRWash;
uniform float uIRNoise;
uniform float uNet;
uniform float uTime;
uniform vec3 uSize;
uniform vec4 uFieldClamp;
varying vec2 vUv;
${AGX_GLSL}
${SRGB_GLSL}
${NOISE_GLSL}
float fxVZ(float d) { return (uNear * uFar) / ((uFar - uNear) * d - uFar); }
float fxCoc(float vz) { return clamp(max(uFocus.x - vz, vz - uFocus.y) * uDofK, 0.0, uDofMax); }
void main() {
  vec3 col = texture2D(tScene, vUv).rgb;
  float d = texture2D(tDepth, vUv).r;
  vec4 pv = uProjInv * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec3 P = pv.xyz / pv.w;
  float vz = -P.z;
  float ao = 0.0, ws = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = (vec2(float(i - (i / 2) * 2), float(i / 2)) - 0.5) * uAOTexel;
    vec4 a = texture2D(tAO, vUv + o);
    float w = 1.0 / (0.03 + abs(a.g - vz));
    ao += a.r * w; ws += w;
  }
  ao = ao / ws;
  if (uDof > 0.5) {
    float coc = fxCoc(vz);
    if (coc > 0.6) {
      vec3 acc = col; float wa = 1.0;
      float rot = fxH(gl_FragCoord.xy) * 6.2831853;
      for (int i = 0; i < 12; i++) {
        float r = sqrt((float(i) + 0.5) / 12.0), th = float(i) * 2.3999632 + rot;
        vec2 uv2 = vUv + vec2(cos(th), sin(th)) * r * coc * uTexel;
        float cs = fxCoc(-fxVZ(texture2D(tDepth, uv2).r));
        float w = smoothstep(0.0, 1.0, cs / coc);
        acc += texture2D(tScene, uv2).rgb * w; wa += w;
      }
      col = acc / wa;
    }
  }
  col *= mix(1.0, ao, uAOStr);
  col = fxAgx(col * uExposure);
  // grade: slightly cool shadows, warm highlights, a touch of contrast and saturation
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(col, col * vec3(0.9, 0.98, 1.12), (1.0 - smoothstep(0.0, 0.3, l)) * 0.55);
  col = mix(col, col * vec3(1.05, 1.0, 0.94), smoothstep(0.35, 0.9, l) * 0.45);
  col = mix(vec3(l), col, 1.08);
  col = clamp((col - 0.5) * 1.06 + 0.5, 0.0, 1.0);
  if (uIR > 0.001) {
    vec3 Wp = (uCamWorld * vec4(P, 1.0)).xyz;
    float e = 0.02, T = 0.0, onB = 0.0;
    // the block's surfaces only (the copper plates stand 4 mm proud of the cut face and stay copper)
    if (d < 0.99999 && abs(Wp.x) <= uSize.x * 0.5 + e && Wp.z >= -uSize.z * 0.5 - e && Wp.z <= uSize.z * 0.5 + 0.0022 && Wp.y <= uSize.y + e && Wp.y >= -e) {
      onB = 1.0;
      vec2 fuv = clamp(vec2(Wp.x / uSize.x + 0.5, Wp.z / uSize.z + 0.5), uFieldClamp.xy, uFieldClamp.zw);
      T = texture2D(tField, fuv).r * mix(0.8, 1.0, clamp(Wp.y / uSize.y, 0.0, 1.0));
      if (Wp.z > uSize.z * 0.5 - e && Wp.y < uSize.y - 0.012) T += texture2D(tNet, vec2(Wp.x / uSize.x + 0.5, Wp.y / uSize.y)).r * uNet;
    }
    T = clamp(T, 0.0, 1.0);
    vec3 irc = texture2D(tPal, vec2(clamp(T, 0.004, 0.996), 0.5)).rgb;
    irc *= (0.42 + 1.25 * sqrt(l)) * (1.0 + (fxH(floor(gl_FragCoord.xy * 0.5) + fract(uTime) * 61.0) - 0.5) * 0.07 * uIRNoise);
    float k = uIR * max(uIRWash * onB, smoothstep(0.03, 0.15, T));
    col = mix(col, irc, k);
  }
  gl_FragColor = vec4(fxToSRGB(col), 1.0);
}`;
  // camera: lateral chromatic aberration, vignette, film grain (values are display-encoded already)
  const FINAL_FRAG = `
uniform sampler2D tIn;
uniform vec2 uRes;
uniform float uSeed;
uniform float uGrain;
uniform float uVig;
uniform float uCA;
varying vec2 vUv;
${NOISE_GLSL}
void main() {
  vec2 c = vUv - 0.5;
  vec2 ca = c * uCA;
  vec3 col = vec3(texture2D(tIn, vUv - ca).r, texture2D(tIn, vUv).g, texture2D(tIn, vUv + ca).b);
  float asp = uRes.x / uRes.y;
  float r = length(c * vec2(asp, 1.0)) / length(vec2(asp, 1.0) * 0.5);
  col *= 1.0 - smoothstep(0.42, 1.18, r) * uVig;
  vec2 p = gl_FragCoord.xy;
  float n = fxH(p + uSeed * 17.0) + fxH(p.yx * 1.31 + uSeed * 29.0) - 1.0;
  float lm = dot(col, vec3(0.299, 0.587, 0.114));
  col += n * uGrain * (0.35 + 2.2 * lm * (1.0 - lm));
  gl_FragColor = vec4(col, 1.0);
}`;
  const WATER_NORMAL = `
#include <normal_fragment_maps>
{
  // meniscus across the crack and a faint shiver on the surface
  float vv = clamp(vUv.y / 0.3, 0.0, 1.0);
  float hm = 0.03 * (vv - 0.5) * (vv - 0.5) * 4.0 + 0.0028 * fxN(vec2(vUv.x * 26.0 + uTime * 1.3, vv * 3.0 + uTime * 0.4));
  vec3 sp = -vViewPosition, sx = dFdx(sp), sy = dFdy(sp);
  vec2 dh = vec2(dFdx(hm), dFdy(hm));
  vec3 r1 = cross(sy, normal), r2 = cross(normal, sx);
  float det = dot(sx, r1);
  normal = normalize(abs(det) * normal - sign(det) * (dh.x * r1 + dh.y * r2));
}`;

  // resolve once the GPU has executed everything submitted so far (fence, polled without blocking)
  async function gpuSettled(gl, maxMs = 600) {
    if (!gl || typeof gl.fenceSync !== 'function') return;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return;
    gl.flush();
    const t0 = performance.now();
    while (performance.now() - t0 < maxMs) {
      await new Promise((res) => setTimeout(res, 4));
      const r = gl.clientWaitSync(sync, 0, 0);
      if (r === gl.ALREADY_SIGNALED || r === gl.CONDITION_SATISFIED || r === gl.WAIT_FAILED) break;
    }
    gl.deleteSync(sync);
  }
  function envTexture(renderer, keep) {
    let tex = null;
    const pm = new THREE.PMREMGenerator(renderer);
    try {
      if (HDR_DATA) {
        const h = HDR_DATA;
        const dt = new THREE.DataTexture(h.data, h.width, h.height, THREE.RGBAFormat, h.type);
        dt.colorSpace = THREE.LinearSRGBColorSpace; dt.minFilter = dt.magFilter = THREE.LinearFilter;
        dt.generateMipmaps = false; dt.flipY = true; dt.mapping = THREE.EquirectangularReflectionMapping; dt.needsUpdate = true;
        // the studio HDRI with its bright floor dimmed to match the dark bench the block stands on
        const scn = new THREE.Scene();
        const sg = new THREE.SphereGeometry(10, 64, 32);
        const smat = new THREE.ShaderMaterial({
          uniforms: { tEq: { value: dt }, uRot: { value: envRot } }, side: THREE.BackSide, depthWrite: false, depthTest: false,
          vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
          fragmentShader: `uniform sampler2D tEq; uniform float uRot; varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float c = cos(uRot), s = sin(uRot);
  d = vec3(c * d.x + s * d.z, d.y, -s * d.x + c * d.z);
  vec2 uv = vec2(atan(d.z, d.x) * 0.15915494 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.31830989 + 0.5);
  vec3 col = texture2D(tEq, uv).rgb * mix(0.045, 1.0, smoothstep(-0.16, 0.05, d.y));
  gl_FragColor = vec4(col, 1.0);
}`,
        });
        scn.add(new THREE.Mesh(sg, smat));
        const rt = keep(pm.fromScene(scn, 0.0, 0.1, 100));
        sg.dispose(); smat.dispose(); dt.dispose();
        tex = rt.texture;
      } else if (X.workshopEnv) {
        tex = keep(X.workshopEnv(THREE, renderer));
      } else if (X.RoomEnvironment) {
        const room = new X.RoomEnvironment();
        const rt = keep(pm.fromScene(room, 0.04));
        if (room.dispose) room.dispose();
        tex = rt.texture;
      }
    } catch (err) { console.warn(TAG, 'environment lighting failed', err); }
    pm.dispose();
    return tex;
  }

  // setup runs in chunks (see the header): returns true when the figure is on screen, false if cancelled
  async function createGL(alive) {
    const ctx = { disp: [], renderer: null };
    try {
      const ok = await buildGL(() => alive() && !ctx.lost, ctx);
      if (!ok) disposeCtx(ctx);
      return ok;
    } catch (err) { disposeCtx(ctx); throw err; }
  }
  function disposeCtx(ctx) {
    if (G && G.renderer === ctx.renderer) return;          // already live: destroyGL owns it
    ctx.disp.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (ctx.renderer) {
      try { ctx.renderer.dispose(); ctx.renderer.forceContextLoss(); } catch (e) { /* ignore */ }
      ctx.renderer.domElement.remove();
    }
  }
  async function buildGL(alive, ctx) {
    if (!A) A = await sliced(buildAssets(), null, 'canvas textures');
    if (!alive()) return false;
    // the context first (the GPU process can take a while), then three.js on top of it, as two steps;
    // the attributes are the ones WebGLRenderer would ask for itself
    const glCanvas = document.createElement('canvas');
    const gl = await step('context', () => glCanvas.getContext('webgl2', {
      alpha: true, depth: true, stencil: false, antialias: false, premultipliedAlpha: true,
      preserveDrawingBuffer: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false,
    }));
    if (!gl) throw new Error('no WebGL context');
    if (!alive()) { gl.getExtension('WEBGL_lose_context')?.loseContext(); return false; }
    const renderer = ctx.renderer = await step('renderer', () => new THREE.WebGLRenderer({ canvas: glCanvas, context: gl, antialias: false, powerPreference: 'high-performance', stencil: false }));
    if (!alive()) return false;
    const post = !!X.FullScreenQuad;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = post ? THREE.NoToneMapping : THREE.AgXToneMapping;
    renderer.toneMappingExposure = EXPOSURE;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.transmissionResolutionScale = 0.5;
    const canvas = renderer.domElement;
    canvas.className = 'fx3d-stage fx3d-healpr';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('aria-describedby', desc.id);
    canvas.setAttribute('data-engine', 'three.js r' + THREE.REVISION);
    canvas.style.cursor = 'crosshair';
    canvas.style.opacity = '0';
    const disp = ctx.disp;
    const keep = (o) => { disp.push(o); return o; };
    const gcl = [];
    const gon = (tg, ev, fn) => { tg.addEventListener(ev, fn); gcl.push(() => tg.removeEventListener(ev, fn)); };
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const tex = (src, color, opt = {}) => {
      const isCv = src instanceof HTMLCanvasElement;
      const tx = keep(isCv ? new THREE.CanvasTexture(src) : new THREE.Texture(src));
      if (PREFLIPPED.has(src)) tx.flipY = false;         // ImageBitmap decoded pre-flipped
      tx.needsUpdate = true;
      tx.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tx.anisotropy = aniso;
      if (opt.repeat) { tx.wrapS = tx.wrapT = THREE.RepeatWrapping; if (Array.isArray(opt.repeat)) tx.repeat.set(opt.repeat[0], opt.repeat[1]); }
      if (opt.nomip) { tx.generateMipmaps = false; tx.minFilter = THREE.LinearFilter; }
      return tx;
    };
    const flatCv = (col) => { const c = mkCanvas(4, 4), g = c.getContext('2d'); g.fillStyle = col; g.fillRect(0, 0, 4, 4); return c; };
    const scan = (k, color, fb, opt) => tex(M && M[k] ? M[k] : flatCv(fb), color, Object.assign({ repeat: true }, opt));

    const scene = new THREE.Scene();
    scene.background = C3(mul(P.bg, 0.55));
    const camera = new THREE.PerspectiveCamera(22, 4 / 3, 4, 40);
    if (!HDR_DATA && M && M.hdrBuf && X.HDRLoader) {
      await step('HDR parse', () => {
        try { HDR_DATA = new X.HDRLoader().setDataType(THREE.HalfFloatType).parse(M.hdrBuf); }
        catch (err) { console.warn(TAG, 'HDRI did not parse; using the procedural environment.', err); M.hdrBuf = null; }
      });
      if (!alive()) return false;
    }
    const env = await step('environment (PMREM)', () => envTexture(renderer, keep));
    if (!alive()) return false;
    if (env) { scene.environment = env; scene.environmentIntensity = 0.9; }
    let tb = performance.now();
    const brk = async (what) => { note(tb, what); await yieldToMain(); tb = performance.now(); return alive(); };
    // key: a soft spot from high front-left (pool of light, contact-hardening is left to AO)
    const key = new THREE.SpotLight(C3([255, 243, 228]), 150, 0, 0.4, 0.85, 2);
    key.position.set(-2.4, 7.8, 4.6);
    key.target.position.set(0.1, 0.3, 0);
    key.castShadow = true;
    key.shadow.camera.near = 4; key.shadow.camera.far = 16;
    key.shadow.bias = -0.00025; key.shadow.normalBias = 0.012; key.shadow.radius = 3.5;
    scene.add(key, key.target);
    const rim = new THREE.DirectionalLight(C3([186, 208, 255]), 0.9);
    rim.position.set(4.5, 3.0, -5);
    scene.add(rim);
    const keyDir = key.position.clone().sub(key.target.position).normalize();

    /* ground: a black epoxy lab bench, a contact shadow under the block */
    const mortarN = scan('mortarN', false, '#8080ff'), mortarO = scan('mortarO', false, '#ffc000'), microN = scan('micro', false, '#8080ff');
    {
      const benchR = scan('mortarO', false, '#ffc000', { repeat: [3, 3] });
      const benchN = scan('micro', false, '#8080ff', { repeat: [18, 18] });
      const gm = keep(new THREE.MeshStandardMaterial({ color: C3([20, 21, 24]), roughness: 0.7, metalness: 0, roughnessMap: benchR, normalMap: benchN, normalScale: new THREE.Vector2(0.16, 0.16) }));
      const gnd = new THREE.Mesh(keep(new THREE.PlaneGeometry(26, 26)), gm);
      gnd.rotation.x = -Math.PI / 2; gnd.receiveShadow = true;
      scene.add(gnd);
      const bm = keep(new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: tex(A.blob, false), transparent: true, depthWrite: false, opacity: 0.85 }));
      const blob = new THREE.Mesh(keep(new THREE.PlaneGeometry(BW + 1.2, BD + 1.2)), bm);
      blob.rotation.x = -Math.PI / 2; blob.position.y = 0.003; blob.renderOrder = 1;
      scene.add(blob);
    }

    if (!await brk('scene: lights, bench')) return false;
    /* block faces: one shader, per-face canvases, a clearcoat film where the top is wet */
    const ovTex = tex(ovCv, false);
    const wetTex = tex(wetCv, false, { nomip: true });
    const crystalTex = tex(A.crystal, false, { repeat: true });
    const U = {
      uMode: { value: 0 }, uOvAmt: { value: 1 },
      uSize: { value: new THREE.Vector3(BW, BH, BD) }, uSeam: { value: C3(P.seam) },
      uNotchA: { value: Array.from({ length: NOTCH }, () => new THREE.Vector4()) },
      uNotchB: { value: Array.from({ length: NOTCH }, () => new THREE.Vector4()) },
      uOverlay: { value: ovTex }, uWet: { value: wetTex }, uMortarN: { value: mortarN }, uMortarO: { value: mortarO }, uCrystal: { value: crystalTex },
    };
    const fieldTex = keep(new THREE.DataTexture(fieldBytes, NX, NZ, THREE.RedFormat, THREE.UnsignedByteType));
    fieldTex.magFilter = fieldTex.minFilter = THREE.LinearFilter; fieldTex.needsUpdate = true;
    const palTex = tex(A.pal, true, { nomip: true });
    const netTex = tex(A.net, false);
    const blockMat = (mapA, mapB, data, useOv, cast) => {
      const m = keep(cast
        ? new THREE.MeshPhysicalMaterial({ map: tex(mapA, true), roughness: 0.9, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.08 })
        : new THREE.MeshStandardMaterial({ map: tex(mapA, true), roughness: 0.9, metalness: 0 }));
      const own = {
        uMapHeat: { value: tex(mapB, true) }, uData: { value: tex(data, false) }, uUseOv: { value: useOv },
        uFaceSize: { value: new THREE.Vector2(1, 1) }, uDataTexel: { value: new THREE.Vector2(1 / data.width, 1 / data.height) },
        uFaceT: { value: new THREE.Vector3(1, 0, 0) }, uFaceB: { value: new THREE.Vector3(0, 1, 0) }, uFaceN: { value: new THREE.Vector3(0, 0, 1) },
      };
      m.userData.own = own;
      m.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, U, own);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWP;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWP = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + BLOCK_FRAG_PARS)
          .replace('#include <map_fragment>', BLOCK_FRAG_MAP)
          .replace('#include <roughnessmap_fragment>', BLOCK_FRAG_ROUGH)
          .replace('#include <normal_fragment_maps>', BLOCK_FRAG_NORMAL)
          .replace('#include <lights_physical_fragment>', BLOCK_FRAG_COAT);
      };
      m.customProgramCacheKey = () => 'fx3d-healpr-block';
      return m;
    };
    const block = new THREE.Group();
    scene.add(block);
    const face = (w, h, mat, ry, x, y, z, rx) => {
      const m = new THREE.Mesh(keep(new THREE.PlaneGeometry(w, h)), mat);
      m.rotation.set(rx || 0, ry, 0); m.position.set(x, y, z);
      m.castShadow = true; m.receiveShadow = true;
      block.add(m);
      const own = mat.userData.own;
      own.uFaceSize.value.set(w, h);
      own.uFaceT.value.set(1, 0, 0).applyQuaternion(m.quaternion);
      own.uFaceB.value.set(0, 1, 0).applyQuaternion(m.quaternion);
      own.uFaceN.value.set(0, 0, 1).applyQuaternion(m.quaternion);
      return m;
    };
    face(BW, BD, blockMat(A.heal.top, A.heat.top, A.data.top, 1, true), 0, 0, TOP, 0, -Math.PI / 2);
    face(BW, BH, blockMat(A.heal.front, A.heat.front, A.data.front, 0, false), 0, 0, BH / 2, HZ);
    face(BD, BH, blockMat(A.heal.right, A.heat.right, A.data.right, 0, false), Math.PI / 2, HX, BH / 2, 0);
    face(BD, BH, blockMat(A.plain, A.plainHeat, A.plainData, 0, false), -Math.PI / 2, -HX, BH / 2, 0);
    face(BW, BH, blockMat(A.plain, A.plainHeat, A.plainData, 0, false), Math.PI, 0, BH / 2, -HZ);

    if (!await brk('scene: block')) return false;
    /* crack materials (per-crack meshes are made as cracks appear) */
    const fracMap = tex(A.frac, true, { repeat: true }), fracBump = tex(A.frac, false, { repeat: true });
    const wallMat = keep(new THREE.MeshStandardMaterial({ vertexColors: true, map: fracMap, bumpMap: fracBump, bumpScale: 2.2, color: C3([176, 170, 162]), roughness: 0.95, side: THREE.DoubleSide }));
    const wallU = { uSeam: { value: C3(P.seam) }, uCrystal: { value: crystalTex } };
    wallMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, wallU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 aHeal;\nvarying vec2 vHeal;\nvarying vec2 vWUv;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeal = aHeal;\nvWUv = uv;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uSeam;\nuniform sampler2D uCrystal;\nvarying vec2 vHeal;\nvarying vec2 vWUv;\n' + NOISE_GLSL)
        .replace('#include <color_fragment>', `#include <color_fragment>
float wWet = vHeal.x;
diffuseColor.rgb *= mix(1.0, 0.62, wWet);
float cn = fxN(vWUv * vec2(14.0, 26.0)) * 0.6 + fxN(vWUv * vec2(41.0, 77.0)) * 0.4;
float cov = smoothstep(cn - 0.25, cn + 0.25, vHeal.y * 1.25 - 0.12);
float crs = texture2D(uCrystal, vWUv * vec2(0.6, 0.4)).r;
diffuseColor.rgb = mix(diffuseColor.rgb, mix(diffuseColor.rgb, uSeam * (0.75 + 0.35 * crs), 0.7), cov);`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.2, wWet * (1.0 - cov));\nroughnessFactor = mix(roughnessFactor, 0.5, cov * (1.0 - wWet));');
    };
    wallMat.customProgramCacheKey = () => 'fx3d-healpr-wall';
    // water: a dark, slightly turbid film with a meniscus that throws Fresnel highlights of the studio
    // (no transmission pass: the crack behind it is near black anyway, so blending reads the same and costs less)
    const waterU = { uTime: { value: 0 } };
    const waterBase = {
      color: C3([112, 128, 140]), roughness: 0.05, metalness: 0, ior: 1.333, specularIntensity: 1, envMapIntensity: 1.5,
      clearcoat: 1, clearcoatRoughness: 0.03, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false,
    };
    const waterCompile = (sh) => {
      Object.assign(sh.uniforms, waterU);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\n' + NOISE_GLSL)
        .replace('#include <normal_fragment_maps>', WATER_NORMAL);
    };
    const mkWater = (extra) => {
      const m = new THREE.MeshPhysicalMaterial(Object.assign({}, waterBase, extra || {}));
      m.defines = { USE_UV: '' };
      m.onBeforeCompile = waterCompile;
      m.customProgramCacheKey = () => 'fx3d-healpr-water';
      return m;
    };
    // healing products: pale calcite crystals with glinting facets
    const crystalN = tex(A.crystalN, false, { repeat: true });
    const fillMat = keep(new THREE.MeshStandardMaterial({ color: C3([214, 210, 200]), normalMap: crystalN, normalScale: new THREE.Vector2(1.2, 1.2), roughness: 0.5, side: THREE.DoubleSide }));
    const fillU = { uCrystal: { value: crystalTex } };
    fillMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, fillU);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uCrystal;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= 0.7 + 0.36 * texture2D(uCrystal, vNormalMapUv).r;');
    };
    fillMat.customProgramCacheKey = () => 'fx3d-healpr-fill';
    crystalN.repeat.set(0.45, 0.45);
    // SAP: dry granules that swell into a translucent gel
    const sapMat = keep(new THREE.MeshPhysicalMaterial({
      roughness: 0.6, metalness: 0, transmission: 1, ior: 1.36, thickness: 0.07,
      attenuationColor: C3(mix(P.acc, [255, 255, 255], 0.55)), attenuationDistance: 0.16, specularIntensity: 1, envMapIntensity: 1.2,
    }));
    const sapU = { uGelC: { value: C3(P.acc) } };
    sapMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, sapU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aSwell;\nvarying float vSwell;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSwell = aSwell;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uGelC;\nvarying float vSwell;')
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(0.75, 0.1, smoothstep(0.1, 0.8, vSwell));')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += uGelC * vSwell * (0.015 + 0.1 * pow(1.0 - saturate(dot(normal, normalize(vViewPosition))), 3.0));')
        .replace('#include <transmission_fragment>', THREE.ShaderChunk.transmission_fragment
          .replace('material.transmission = transmission;', 'material.transmission = transmission * 0.82 * smoothstep(0.12, 0.85, vSwell);'));
    };
    sapMat.customProgramCacheKey = () => 'fx3d-healpr-sap';
    const sapGeo = keep(new THREE.IcosahedronGeometry(1, 3));

    /* water drops and the flecks of their splash */
    const dropMat = keep(new THREE.MeshPhysicalMaterial({
      color: 0xffffff, roughness: 0.02, metalness: 0, transmission: 1, ior: 1.333, thickness: 0.06,
      attenuationColor: C3([190, 225, 240]), attenuationDistance: 0.6, specularIntensity: 1, envMapIntensity: 1.5,
    }));
    const dropGeo = keep(new THREE.SphereGeometry(0.032, 20, 14));
    const dropMeshes = drops.map(() => { const m = new THREE.Mesh(dropGeo, dropMat); m.visible = false; scene.add(m); return m; });
    const fleckGeo = keep(new THREE.SphereGeometry(1, 10, 8));
    const fleckMesh = new THREE.InstancedMesh(fleckGeo, dropMat, flecks.length);
    fleckMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    fleckMesh.count = 0; fleckMesh.frustumCulled = false;
    scene.add(fleckMesh);
    keep(fleckMesh);

    /* dust */
    const dustPos = new Float32Array(dust.length * 3);
    const dustGeo = keep(new THREE.BufferGeometry());
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3).setUsage(THREE.DynamicDrawUsage));
    const dustMat = keep(new THREE.PointsMaterial({ size: 2.2, sizeAttenuation: false, color: C3(mul(P.conc, 0.8)), transparent: true, opacity: 0.85, depthWrite: false }));
    const dustPts = new THREE.Points(dustGeo, dustMat);
    dustPts.frustumCulled = false;
    scene.add(dustPts);

    /* hover marker on the top face: a small projected light, bright enough to bloom */
    const ringMat = keep(new THREE.MeshBasicMaterial({ color: C3(mix(P.acc, [255, 255, 255], 0.25)), transparent: true, opacity: 0, depthWrite: false }));
    ringMat.color.multiplyScalar(2.2);
    const ring = new THREE.Mesh(keep(new THREE.RingGeometry(0.055, 0.07, 48)), ringMat);
    ring.rotation.x = -Math.PI / 2; ring.renderOrder = 4;
    scene.add(ring);

    if (!await brk('scene: crack materials, drops')) return false;
    /* electrodes, crocodile clips and PVC leads (heat mode) */
    const elec = new THREE.Group();
    elec.visible = false;
    scene.add(elec);
    // oxidised copper: a rough oxide film over the metal, so a little diffuse colour shows through
    const copper = keep(new THREE.MeshStandardMaterial({
      color: new THREE.Color(0.85, 0.36, 0.2), map: M && M.copperA ? tex(M.copperA, true) : null,
      metalness: 0.8, roughness: 0.34, normalMap: microN, normalScale: new THREE.Vector2(0.22, 0.22), envMapIntensity: 2.4,
    }));
    // the scan drives brightness, tarnish and the odd spot of verdigris; the hue is copper's own
    copper.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#ifdef USE_MAP
  vec3 cuT = texture2D(map, vMapUv).rgb;
  float cuL = dot(cuT, vec3(0.333));
  diffuseColor.rgb *= 0.72 + 0.4 * cuL;
#endif`);
    };
    copper.customProgramCacheKey = () => 'fx3d-healpr-copper';
    const plateGeo = keep(new THREE.BoxGeometry(PL_T, PL_EMB + PL_UP, PL_D));
    const pvc = (c) => keep(new THREE.MeshPhysicalMaterial({ color: C3(c), roughness: 0.4, metalness: 0, clearcoat: 0.6, clearcoatRoughness: 0.22 }));
    const clipMatR = pvc([178, 26, 30]), clipMatK = pvc([22, 23, 26]);
    const steel = keep(new THREE.MeshStandardMaterial({ color: C3([200, 202, 206]), metalness: 1, roughness: 0.3, envMapIntensity: 1.2 }));
    const bootGeo = keep(new THREE.CapsuleGeometry(0.034, 0.15, 6, 14));
    const jawGeo = keep(new THREE.BoxGeometry(0.01, 0.045, 0.085));
    const leads = new THREE.Group();
    leads.visible = false;
    scene.add(leads);
    const leadMats = [clipMatR, clipMatK].map((m) => { const c = keep(m.clone()); c.transparent = true; c.opacity = 0; return c; });
    for (const sx of [-1, 1]) {
      const pl = new THREE.Mesh(plateGeo, copper);
      pl.position.set(sx * XE, TOP + (PL_UP - PL_EMB) / 2, HZ + 0.004 - PL_D / 2);
      pl.castShadow = true; pl.receiveShadow = true;
      elec.add(pl);
      const cz = HZ - PL_D * 0.6;
      const clip = new THREE.Group();
      clip.position.set(sx * XE, TOP + PL_UP, cz);
      const boot = new THREE.Mesh(bootGeo, sx < 0 ? clipMatR : clipMatK);
      boot.rotation.x = Math.PI / 2; boot.position.set(0, 0.05, -0.05);
      boot.castShadow = true; boot.receiveShadow = true;
      clip.add(boot);
      for (const side of [-1, 1]) {
        const jaw = new THREE.Mesh(jawGeo, steel);
        jaw.position.set(side * (PL_T / 2 + 0.006), 0.0, 0.07);
        jaw.rotation.x = -0.12;
        jaw.castShadow = true;
        clip.add(jaw);
      }
      elec.add(clip);
      // leads run back over the top and drop out of sight behind the block
      const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(sx * XE, TOP + PL_UP + 0.05, cz - 0.15),
        new THREE.Vector3(sx * (XE + 0.04), TOP + PL_UP + 0.16, cz - 0.42),
        new THREE.Vector3(sx * (XE + 0.12), TOP + 0.2, -HZ + 0.1),
        new THREE.Vector3(sx * (XE + 0.2), TOP * 0.5, -HZ - 0.32),
        new THREE.Vector3(sx * (XE + 0.26), 0.018, -HZ - 0.72),
        new THREE.Vector3(sx * (XE + 0.6), 0.018, -HZ - 1.3),
        new THREE.Vector3(sx * (XE + 1.5), 0.018, -HZ - 1.75),
        new THREE.Vector3(sx * (XE + 3.4), 0.018, -HZ - 2.1),
      ]);
      const wire = new THREE.Mesh(keep(new THREE.TubeGeometry(curve, 140, 0.017, 10, false)), leadMats[sx < 0 ? 0 : 1]);
      wire.castShadow = true;
      leads.add(wire);
    }

    const BOUNDS = [];
    for (const x of [-HX, HX]) for (const y of [0, TOP]) for (const z of [-HZ, HZ]) BOUNDS.push(new THREE.Vector3(x, y, z));
    for (const x of [-XE, XE]) BOUNDS.push(new THREE.Vector3(x, TOP + PL_UP + 0.06, HZ - PL_D * 0.6));

    if (!await brk('scene: electrodes, leads')) return false;
    /* post-processing chain (render targets are sized in resize) */
    let PP = null;
    if (post) {
      const rtScene = keep(new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false }));
      rtScene.texture.generateMipmaps = false;
      rtScene.depthTexture = keep(new THREE.DepthTexture(1, 1, THREE.UnsignedIntType));
      const rtAO = keep(new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false }));
      const rtA = keep(new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false }));
      const rtB = keep(new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false }));
      const fsq = keep(new X.FullScreenQuad(null));
      const sm = (frag, uniforms) => keep(new THREE.ShaderMaterial({ vertexShader: PP_VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false }));
      const aoMat = sm(AO_FRAG, {
        tDepth: { value: rtScene.depthTexture }, uProjInv: { value: new THREE.Matrix4() }, uTexel: { value: new THREE.Vector2() },
        uRadius: { value: 0.42 }, uPxPerUnit: { value: 1 }, uSlices: { value: 3 }, uSteps: { value: 5 },
      });
      const compMat = sm(COMP_FRAG, {
        tScene: { value: rtScene.texture }, tDepth: { value: rtScene.depthTexture }, tAO: { value: rtAO.texture },
        tField: { value: fieldTex }, tPal: { value: palTex }, tNet: { value: netTex },
        uProjInv: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
        uTexel: { value: new THREE.Vector2() }, uAOTexel: { value: new THREE.Vector2() }, uAOStr: { value: 0.9 }, uExposure: { value: EXPOSURE },
        uNear: { value: camera.near }, uFar: { value: camera.far }, uDof: { value: 1 }, uDofK: { value: 2.4 }, uDofMax: { value: 5 }, uFocus: { value: new THREE.Vector2(10, 16) },
        uIR: { value: 0 }, uIRWash: { value: 0.16 }, uIRNoise: { value: CAP ? 0 : 1 }, uNet: { value: 0 }, uTime: { value: 0 }, uSize: { value: new THREE.Vector3(BW, BH, BD) },
        uFieldClamp: { value: new THREE.Vector4(0.5 / NX, 0.5 / NZ, 1 - 0.5 / NX, 1 - 0.5 / NZ) },
      });
      const finalMat = sm(FINAL_FRAG, {
        tIn: { value: null }, uRes: { value: new THREE.Vector2(1, 1) }, uSeed: { value: 0 }, uGrain: { value: 0.028 }, uVig: { value: 0.42 }, uCA: { value: 0.0025 },
      });
      const smaa = X.SMAAPass ? keep(new X.SMAAPass()) : null;
      const bloom = X.UnrealBloomPass ? keep(new X.UnrealBloomPass(new THREE.Vector2(256, 256), 0.3, 0.5, 0.82)) : null;
      PP = { rtScene, rtAO, rtA, rtB, fsq, aoMat, compMat, finalMat, smaa, bloom };
    }

    if (!await brk('post-processing objects')) return false;
    const g = {
      renderer, canvas, scene, camera, key, keyDir, disp, gcl, U, ovTex, wetTex, fieldTex, wallMat, mkWater, waterU, fillMat, sapMat, sapGeo,
      dropMeshes, fleckMesh, dustPos, dustGeo, dustMat, ring, ringMat, elec, leads, leadMats, BOUNDS, PP,
      ray: new THREE.Raycaster(), ndc: new THREE.Vector2(), tmpV: new THREE.Vector3(), tmpM: new THREE.Matrix4(), tmpC: new THREE.Color(),
      bx: new THREE.Vector3(), by: new THREE.Vector3(), bz: new THREE.Vector3(), sz: new THREE.Vector2(),
    };
    gon(canvas, 'keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doAct(() => { if (mode === 'heal') crackAction(); else heatAction(); }); }
    });
    gon(canvas, 'webglcontextlost', (e) => {
      e.preventDefault();
      if (!G || G.canvas !== canvas) { ctx.lost = true; return; }   // lost while still being set up
      console.warn(TAG, 'WebGL context lost; rebuilding when near the screen.');
      glFails++;
      setTimeout(() => {
        if (dead || !G || G.canvas !== canvas) return;
        destroyGL(false, true);
        if (glFails > 3) { fallback(el); return; }
        if (near && !VID) setTimeout(ensureGL, 400);     // over a video: back to it until the next touch
      }, 0);
    });
    note(tb, 'listeners');

    // upload textures one at a time (decoding already happened off the main thread)
    {
      let t0 = performance.now();
      for (const tx of disp) {
        if (!tx || !tx.isTexture || tx.isRenderTargetTexture || !tx.image) continue;
        renderer.initTexture(tx);
        if (performance.now() - t0 > SLICE) { note(t0, 'texture upload'); await yieldToMain(); if (!alive()) return false; t0 = performance.now(); }
      }
      note(t0, 'texture upload');
      await yieldToMain();
      if (!alive()) return false;
    }
    // compile every shader without blocking (KHR_parallel_shader_compile), a few objects at a time;
    // stand-ins for the crack meshes so the first crack does not stall on its materials either
    {
      const dg = keep(new THREE.PlaneGeometry(0.01, 0.01));
      const stand = new THREE.Group();
      const dWall = new THREE.Mesh(dg, wallMat); dWall.receiveShadow = true;
      const dFill = new THREE.Mesh(dg, fillMat); dFill.receiveShadow = true;
      const dWater = new THREE.Mesh(dg, keep(mkWater()));
      const dSapGeo = keep(sapGeo.clone());
      dSapGeo.setAttribute('aSwell', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
      const dSap = keep(new THREE.InstancedMesh(dSapGeo, sapMat, 1));
      dSap.setColorAt(0, new THREE.Color(1, 1, 1));
      stand.add(dWall, dFill, dWater, dSap);
      scene.add(stand);
      renderer.setRenderTarget(PP ? PP.rtScene : null);      // programs depend on the target's colour space
      for (const obj of scene.children.slice()) {
        if (!obj.isObject3D || obj.isLight) continue;
        const t0 = performance.now();
        const p = renderer.compileAsync(obj, camera, scene);
        note(t0, 'compile scene');
        await p;
        if (!alive()) { scene.remove(stand); return false; }
      }
      scene.remove(stand);
      // shadow-pass programs: the renderer makes its own depth materials, and equal parameters share a program
      {
        const dd = new THREE.Group();
        for (const rs of [true, false]) {
          const m = new THREE.Mesh(dg, keep(new THREE.MeshDepthMaterial({ side: THREE.BackSide })));
          m.receiveShadow = rs;
          dd.add(m);
        }
        scene.add(dd);
        const t0 = performance.now();
        const p = renderer.compileAsync(dd, camera, scene);
        note(t0, 'compile shadow pass');
        await p;
        scene.remove(dd);
        if (!alive()) return false;
      }
      if (PP) {
        const pcam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), pg = keep(new THREE.PlaneGeometry(2, 2));
        const mats = [PP.aoMat, PP.compMat];
        for (const pass of [PP.smaa, PP.bloom]) {
          if (!pass) continue;
          for (const v of Object.values(pass)) {
            if (v && v.isMaterial && !v.isMeshBasicMaterial) mats.push(v);
            else if (Array.isArray(v)) v.forEach((m) => { if (m && m.isMaterial) mats.push(m); });
          }
        }
        const one = async (m, target) => {
          renderer.setRenderTarget(target);
          const s = new THREE.Scene();
          s.add(new THREE.Mesh(pg, m));
          const t0 = performance.now();
          const p = renderer.compileAsync(s, pcam);
          note(t0, 'compile post');
          await p;
        };
        for (const m of mats) { await one(m, PP.rtA); if (!alive()) return false; }
        await one(PP.finalMat, null);
        if (!alive()) return false;
      }
      renderer.setRenderTarget(null);
    }
    // warm-up renders on the canvas while it is still off the page: size the targets; shadow map and
    // scene; each post pass (first use allocates its targets and SMAA's lookup textures); a whole frame
    const gone = () => { if (G === g) return false; ctx.disp.length = 0; ctx.renderer = null; return true; };   // released meanwhile
    await step('warm-up: targets', () => {
      for (const c of active) c.gl = null;
      // the overlay, wetness and field textures were just uploaded with their current contents
      notchDirty = true; shadowDirty = true; needsRender = true;
      G = g;
      updateUI(true);
      resize(true);
    });
    if (gone()) return false;
    await step('warm-up: shadows, scene', () => {
      renderer.shadowMap.needsUpdate = true;
      renderer.setRenderTarget(PP ? PP.rtScene : null);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
    });
    if (gone()) return false;
    if (PP) {
      await step('warm-up: AO, composite', () => {
        PP.fsq.material = PP.aoMat; renderer.setRenderTarget(PP.rtAO); PP.fsq.render(renderer);
        PP.fsq.material = PP.compMat; renderer.setRenderTarget(PP.rtA); PP.fsq.render(renderer);
        renderer.setRenderTarget(null);
      });
      if (PP.smaa) await step('warm-up: SMAA', () => { PP.smaa.render(renderer, PP.rtB, PP.rtA); renderer.setRenderTarget(null); });
      if (PP.bloom && tier === 'high') await step('warm-up: bloom', () => { PP.bloom.render(renderer, PP.rtA, PP.rtB, 0, false); renderer.setRenderTarget(null); });
      if (gone()) return false;
    }
    await step('warm-up: frame', () => { needsRender = true; shadowDirty = true; renderNow(); });
    if (gone()) return false;
    // swap the canvas in over the poster and draw its first on-page frame in the same task; over a
    // video it goes in hidden (.fx-live) and fades in on reveal()
    await step('first frame', () => {
      if (VID) { canvas.classList.add('fx-live'); VE.after(canvas); } else poster.after(canvas);
      canvas.style.opacity = '';
      needsRender = true;
      renderNow();
    });
    if (gone()) return false;
    glReady = true;
    if (CAP) el.dataset.capLive = '1';
    if (VID && wantLive) reveal();
    // hold the scheduler slot until the GPU has finished all of this, so the next figure's setup
    // does not pile onto it in the shared GPU process
    await gpuSettled(renderer.getContext());
    return true;
  }

  function makeCrackGL(c) {
    const g = G, nv = MAXV * 2 * (R + 1);
    const wpos = new Float32Array(nv * 3), wuv = new Float32Array(nv * 2), wcol = new Float32Array(nv * 3), wheal = new Float32Array(nv * 2);
    const idx = new Uint16Array((MAXV - 1) * 2 * R * 6);
    let q = 0;
    for (let i = 0; i < MAXV - 1; i++) for (let sd = 0; sd < 2; sd++) for (let k = 0; k < R; k++) {
      const a = (i * 2 + sd) * (R + 1) + k, b = ((i + 1) * 2 + sd) * (R + 1) + k;
      idx[q++] = a; idx[q++] = b; idx[q++] = a + 1; idx[q++] = b; idx[q++] = b + 1; idx[q++] = a + 1;
    }
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.BufferAttribute(wpos, 3).setUsage(THREE.DynamicDrawUsage));
    wg.setAttribute('uv', new THREE.BufferAttribute(wuv, 2).setUsage(THREE.DynamicDrawUsage));
    wg.setAttribute('color', new THREE.BufferAttribute(wcol, 3).setUsage(THREE.DynamicDrawUsage));
    wg.setAttribute('aHeal', new THREE.BufferAttribute(wheal, 2).setUsage(THREE.DynamicDrawUsage));
    wg.setIndex(new THREE.BufferAttribute(idx, 1));
    const walls = new THREE.Mesh(wg, g.wallMat);
    walls.frustumCulled = false;
    walls.receiveShadow = true;
    const strip = (mat) => {
      const pos = new Float32Array(MAXV * 2 * 3), nrm = new Float32Array(MAXV * 2 * 3), uv = new Float32Array(MAXV * 2 * 2);
      for (let k = 0; k < MAXV * 2; k++) nrm[k * 3 + 1] = 1;
      const ix = new Uint16Array((MAXV - 1) * 6);
      for (let i = 0, p = 0; i < MAXV - 1; i++) { const a = i * 2; ix[p++] = a; ix[p++] = a + 1; ix[p++] = a + 2; ix[p++] = a + 2; ix[p++] = a + 1; ix[p++] = a + 3; }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2).setUsage(THREE.DynamicDrawUsage));
      geo.setIndex(new THREE.BufferAttribute(ix, 1));
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      return m;
    };
    const waterMat = g.mkWater();
    const water = strip(waterMat), fill = strip(g.fillMat);
    water.renderOrder = 2;
    fill.receiveShadow = true;
    const cap = (mat) => {
      const pos = new Float32Array(2 * 4 * 3), nrm = new Float32Array(2 * 4 * 3), uv = new Float32Array(2 * 4 * 2);
      for (let k = 0; k < 8; k++) { uv[k * 2] = (k & 1) * 0.3; uv[k * 2 + 1] = (k >> 1 & 1) * 0.3; }
      const ix = new Uint16Array([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(new THREE.BufferAttribute(ix, 1));
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      return m;
    };
    const capW = cap(waterMat), capF = cap(g.fillMat);
    capW.renderOrder = 2;
    const sapGeo = g.sapGeo.clone();
    const sw = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SAP), 1);
    sw.setUsage(THREE.DynamicDrawUsage);
    sapGeo.setAttribute('aSwell', sw);
    const sap = new THREE.InstancedMesh(sapGeo, g.sapMat, MAX_SAP);
    sap.frustumCulled = false;
    sap.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let k = 0; k < MAX_SAP; k++) sap.setColorAt(k, g.tmpC.setRGB(1, 1, 1));
    sap.count = 0;
    const grp = new THREE.Group();
    grp.add(walls, water, fill, capW, capF, sap);
    g.scene.add(grp);
    c.gl = { grp, walls, wg, wpos, wuv, wcol, wheal, water, fill, capW, capF, sap, sapGeo, sw, waterMat, full: true };
  }
  function disposeCrackGL(c) {
    if (!c.gl) return;
    const q = c.gl;
    c.gl = null;
    if (q.grp.parent) q.grp.parent.remove(q.grp);
    [q.wg, q.water.geometry, q.fill.geometry, q.capW.geometry, q.capF.geometry, q.sapGeo, q.waterMat].forEach((d) => d.dispose());
    q.sap.dispose();
  }
  // wall vertex (i, row k, side) into out[o..o+2]
  function wallVertex(c, i, k, sdI, out, o) {
    const d = lipDir(c, i), f = k / R, sd = sdI ? 1 : -1;
    const half = 0.5 * c.wc[i] * (1 - f) * d.k;
    let off = 0;
    if (!d.term) {
      const tip = c.s[c.n - 1];
      const fadeA = c.edgeA ? smooth(0, 0.15, c.s[i]) : 1, fadeB = c.edgeB ? smooth(0, 0.15, tip - c.s[i]) : 1;
      const sf = Math.sin(Math.PI * f) * fadeA * fadeB;
      off = sf * (c.wan[i] + c.jit[i * (R + 1) + k]) + (k > 0 && k < R ? c.rough[(i * (R + 1) + k) * 2 + sdI] * half * fadeA * fadeB : 0);
    }
    const h = sd * half + off;
    out[o] = c.x[i] + d.x * h;
    out[o + 1] = TOP - f * c.dc[i];
    out[o + 2] = c.z[i] + d.z * h;
  }
  const VA = new Float32Array(3), VB = new Float32Array(3);
  // a point on one wall at a continuous depth fraction f, read from the wall rows
  function wallAt(q, i, f, sdI, out, o) {
    const kf = f * R, k0 = Math.min(R - 1, Math.floor(kf)), a = kf - k0;
    const b0 = ((i * 2 + sdI) * (R + 1) + k0) * 3, b1 = b0 + 3, P0 = q.wpos;
    out[o] = P0[b0] + (P0[b1] - P0[b0]) * a;
    out[o + 1] = P0[b0 + 1] + (P0[b1 + 1] - P0[b0 + 1]) * a;
    out[o + 2] = P0[b0 + 2] + (P0[b1 + 2] - P0[b0 + 2]) * a;
  }
  function stripAt(q, posArr, i, f) {
    // spans the crack at depth f, slightly inset from the walls
    wallAt(q, i, f, 0, VA, 0); wallAt(q, i, f, 1, VB, 0);
    const mx = (VA[0] + VB[0]) / 2, my = (VA[1] + VB[1]) / 2, mz = (VA[2] + VB[2]) / 2, k = 0.93, o = i * 6;
    posArr[o] = mx + (VA[0] - mx) * k; posArr[o + 1] = my; posArr[o + 2] = mz + (VA[2] - mz) * k;
    posArr[o + 3] = mx + (VB[0] - mx) * k; posArr[o + 4] = my; posArr[o + 5] = mz + (VB[2] - mz) * k;
  }
  function syncCrack(c) {
    if (!c.gl) makeCrackGL(c);
    const q = c.gl, n = c.n;
    if (n < 2) { q.grp.visible = false; return; }
    q.grp.visible = true;
    if (c.geoLive || q.full) {
      for (let i = 0; i < n; i++) for (let sd = 0; sd < 2; sd++) for (let k = 0; k <= R; k++) {
        const v = (i * 2 + sd) * (R + 1) + k, f = k / R;
        wallVertex(c, i, k, sd, q.wpos, v * 3);
        q.wuv[v * 2] = c.s[i] * 2.2; q.wuv[v * 2 + 1] = f * 2.4 + sd * 0.37;
        const ao = 0.16 + 0.84 * Math.pow(1 - f, 3);
        q.wcol[v * 3] = q.wcol[v * 3 + 1] = q.wcol[v * 3 + 2] = ao;
      }
      const wg = q.wg;
      wg.attributes.position.needsUpdate = true; wg.attributes.uv.needsUpdate = true; wg.attributes.color.needsUpdate = true;
      wg.computeVertexNormals();
      wg.setDrawRange(0, (n - 1) * 2 * R * 6);
    }
    // wetting and the coat of healing products on the walls
    for (let i = 0; i < n; i++) for (let sd = 0; sd < 2; sd++) for (let k = 0; k <= R; k++) {
      const v = (i * 2 + sd) * (R + 1) + k, f = k / R;
      q.wheal[v * 2] = c.wet[i] * (f > c.fw[i] - 0.06 ? 1 : 0.35);
      q.wheal[v * 2 + 1] = clamp01(c.coat * 1.2 - f * 0.15);
    }
    q.wg.attributes.aHeal.needsUpdate = true;
    // water surface and the rising floor of healing products
    const wp = q.water.geometry.attributes.position.array, fp = q.fill.geometry.attributes.position.array;
    const wu = q.water.geometry.attributes.uv.array, fu = q.fill.geometry.attributes.uv.array;
    let anyW = false, anyF = false;
    for (let i = 0; i < n; i++) {
      stripAt(q, wp, i, c.wet[i] > 0.02 ? c.fw[i] : 0.999);
      if (c.wet[i] > 0.02) anyW = true;
      stripAt(q, fp, i, c.fs[i]);
      if (c.fs[i] < 0.999) anyF = true;
      wu[i * 4] = fu[i * 4] = c.s[i] * 3; wu[i * 4 + 1] = fu[i * 4 + 1] = 0;
      wu[i * 4 + 2] = fu[i * 4 + 2] = c.s[i] * 3; wu[i * 4 + 3] = fu[i * 4 + 3] = 0.3;
    }
    q.water.visible = anyW; q.fill.visible = anyF;
    q.water.geometry.attributes.position.needsUpdate = true; q.water.geometry.attributes.uv.needsUpdate = true;
    q.fill.geometry.attributes.position.needsUpdate = true; q.fill.geometry.attributes.uv.needsUpdate = true;
    q.water.geometry.setDrawRange(0, (n - 1) * 6); q.fill.geometry.setDrawRange(0, (n - 1) * 6);
    q.waterMat.opacity = 0.9 * (c.sealedT >= 0 ? 1 - smooth(0, 0.8, t - c.sealedT) : 1);
    // caps where the crack meets a side face (water and products seen in section)
    const cw = q.capW.geometry.attributes.position.array, cf = q.capF.geometry.attributes.position.array;
    const nw = q.capW.geometry.attributes.normal.array, nf = q.capF.geometry.attributes.normal.array;
    cw.fill(0); cf.fill(0);
    let slot = 0;
    for (const end of [0, n - 1]) {
      const e = end === 0 ? c.edgeA : (c.growing ? null : c.edgeB);
      if (!e) continue;
      const onx = e.face === 'right' ? 1 : e.face === 'left' ? -1 : 0;
      const onz = e.face === 'front' ? 1 : e.face === 'back' ? -1 : 0;
      const quad = (arr, nrm, fa, fb) => {
        if (fb - fa < 0.004) return;
        const o = slot * 12;
        // wind it to face out of the block
        const dd = lipDir(c, end), flip = dd.z * onx - dd.x * onz > 0 ? 0 : 1;
        wallAt(q, end, fa, flip, arr, o); wallAt(q, end, fa, 1 - flip, arr, o + 3);
        wallAt(q, end, fb, flip, arr, o + 6); wallAt(q, end, fb, 1 - flip, arr, o + 9);
        for (let k = 0; k < 4; k++) {
          arr[o + k * 3] += onx * 0.003; arr[o + k * 3 + 2] += onz * 0.003;
          nrm[o + k * 3] = onx; nrm[o + k * 3 + 1] = 0; nrm[o + k * 3 + 2] = onz;
        }
      };
      const fsE = c.fs[end];
      if (c.wet[end] > 0.02) quad(cw, nw, c.fw[end], Math.max(c.fw[end], Math.min(1, fsE)));
      if (fsE < 0.999) quad(cf, nf, fsE, 1);
      slot++;
      if (slot > 1) break;
    }
    q.capW.geometry.attributes.position.needsUpdate = true; q.capW.geometry.attributes.normal.needsUpdate = true;
    q.capF.geometry.attributes.position.needsUpdate = true; q.capF.geometry.attributes.normal.needsUpdate = true;
    // SAP particles: dry granules in the wall, swelling into gel plugs across the crack
    const sap = q.sap, M = G.tmpM, bx = G.bx, by = G.by, bz = G.bz;
    let m = 0;
    for (const sp of c.saps) {
      if (m >= MAX_SAP) break;
      const sec = sp.sec >= 0 ? (sp.sec === 0 ? c.edgeA : (c.growing ? null : c.edgeB)) : null;
      if (sp.sec >= 0 && !sec) continue;
      const i = sp.sec === 0 ? 0 : sp.sec === 1 ? n - 1 : pointAt(c, sp.s)[2];
      const sdI = sp.sd > 0 ? 1 : 0;
      wallAt(q, i, sp.f, sdI, VA, 0); wallAt(q, i, sp.f, 1 - sdI, VB, 0);
      const gx = VB[0] - VA[0], gz = VB[2] - VA[2], gap = Math.hypot(gx, gz) || 1e-4;
      const ks = rm ? sp.k : easeBack(sp.k), kk = Math.min(1, ks);
      let cx = VA[0] + gx * 0.5 * kk, cy = VA[1], cz = VA[2] + gz * 0.5 * kk;
      const rx = sp.r0 + (gap * 0.52 + 0.005 - sp.r0) * ks;
      let ry, rz;
      bx.set(gx / gap, 0, gz / gap); by.set(0, 1, 0);
      if (sec) {
        // a flat section through the particle, just proud of the cut face
        const onx = sec.face === 'right' ? 1 : sec.face === 'left' ? -1 : 0, onz = sec.face === 'front' ? 1 : sec.face === 'back' ? -1 : 0;
        ry = sp.r0 + (Math.min(0.11, gap * 1.1 + 0.03) - sp.r0) * ks;
        rz = 0.0015;
        bz.set(onx, 0, onz);
        bx.crossVectors(by, bz);
        cx += onx * 0.0045; cz += onz * 0.0045;
      } else {
        ry = Math.min(sp.r0 + (Math.min(0.11, gap * 0.9 + 0.04) - sp.r0) * ks, Math.max(sp.r0, sp.f * c.dc[i] - 0.005));
        rz = sp.r0 + (Math.min(0.14, gap * 1.1 + 0.04) - sp.r0) * ks;
        bz.crossVectors(bx, by);
      }
      M.makeBasis(bx, by, bz); M.scale(G.tmpV.set(Math.max(0.004, rx), Math.max(0.004, ry), Math.max(0.0015, rz)));
      M.setPosition(cx, cy, cz);
      sap.setMatrixAt(m, M);
      const col = mix(P.sapDry, P.gel, clamp01(sp.k * 1.4));
      sap.setColorAt(m, G.tmpC.setRGB(col[0] / 255, col[1] / 255, col[2] / 255, THREE.SRGBColorSpace));
      q.sw.array[m] = clamp01(sp.k);
      m++;
    }
    sap.count = m;
    sap.instanceMatrix.needsUpdate = true;
    if (sap.instanceColor) sap.instanceColor.needsUpdate = true;
    q.sw.needsUpdate = true;
    q.full = false;
  }
  function syncNotches() {
    const A_ = G.U.uNotchA.value, B_ = G.U.uNotchB.value;
    let k = 0;
    const put = (x, z, hw, d, sealA, isVoid) => { if (k >= NOTCH) return; A_[k].set(x, z, hw, d); B_[k].set(sealA, isVoid, 0, 0); k++; };
    for (const c of active) {
      if (c.n < 2) continue;
      for (const end of [0, c.n - 1]) {
        const e = end === 0 ? c.edgeA : (c.growing ? null : c.edgeB);
        if (!e) continue;
        const d = lipDir(c, end);
        put(c.x[end], c.z[end], 0.5 * c.wc[end] * d.k * 0.97, c.dc[end] * 0.995, 0, 1);
      }
    }
    for (const sm of seams) { const a = sm.alpha * (sm.dying ? sm.fade : 1); for (const nt of sm.notches) put(nt[0], nt[1], nt[2], nt[3], a, 0); }
    for (; k < NOTCH; k++) { A_[k].set(0, 0, 0, 0); B_[k].set(0, 0, 0, 0); }
  }

  function destroyGL(capture, lost) {
    buildId++;                    // cancels a setup that is still under way
    building = false;
    glReady = false;
    if (!G) { if (VID && (wantLive || warm)) backToVideo(); return; }
    const g = G;
    if (capture && W && !VID) {
      try {
        renderNow();
        poster.width = g.canvas.width; poster.height = g.canvas.height;
        poster.getContext('2d').drawImage(g.canvas, 0, 0);
      } catch (e) { /* the still is best-effort */ }
    }
    for (const c of active) disposeCrackGL(c);
    G = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    spot.style.opacity = '0';
    g.gcl.forEach((f) => f());
    g.disp.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (g.key.shadow.map) g.key.shadow.map.dispose();
    try { g.renderer.dispose(); } catch (e) { /* ignore */ }
    if (!lost) { try { g.renderer.forceContextLoss(); } catch (e) { /* ignore */ } }
    g.canvas.remove();
    if (VID) backToVideo();
  }
  // set up when near the screen: wait for the scans (fetched and decoded off the main thread), then
  // for this figure's turn in the shared scheduler, then build in chunks; the poster stands in meanwhile
  let buildId = 0, building = false;
  function ensureGL() {
    if (G || dead || building) return;
    building = true;
    const id = ++buildId;
    const alive = () => !dead && id === buildId;
    (async () => {
      if (!M) M = await mediaP();
      if (!alive()) return;
      const done = await slot(el);
      try {
        if (!alive() || G) return;
        if (await createGL(alive)) kick();
      } finally { done(); }
    })().catch((err) => { console.warn(TAG, 'WebGL figure failed.', err); fallback(el); })
      .finally(() => { if (id === buildId) building = false; });
  }

  /* ── layout, camera ──────────────────────────────── */
  function placeCamera() {
    const cam = G.camera, az = 0.62 + parX * 0.07, elv = 0.55 - parY * 0.04, D = 13;
    cam.position.set(D * Math.cos(elv) * Math.sin(az), 0.45 + D * Math.sin(elv), D * Math.cos(elv) * Math.cos(az));
    cam.lookAt(0, 0.45, 0);
    cam.updateMatrixWorld();
  }
  function frameCamera() {
    const cam = G.camera;
    cam.aspect = W / H;
    cam.clearViewOffset();
    const px0 = parX, py0 = parY;
    parX = parY = 0;
    placeCamera();
    cam.updateProjectionMatrix();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of G.BOUNDS) {
      G.tmpV.copy(p).project(cam);
      const px = (G.tmpV.x * 0.5 + 0.5) * W, py = (0.5 - G.tmpV.y * 0.5) * H;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
    // with a video: the capture's framing scaled to this card (it was rendered 640 px wide with the
    // 40 px control bar), so the live scene lands exactly on the video
    const prop = VID || CAP, s = prop ? W / REF_W : 1, tn = !prop && tiny;
    const uiH = prop ? 40 : (ui.offsetHeight || 40);
    const rx0 = 10 * s, rx1 = W - 10 * s, ry0 = (tn ? 46 : 50) * s, ry1 = H - (uiH + 12) * (tn ? 0.78 : 0.62) * s;
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    cam.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    cam.updateProjectionMatrix();
    parX = px0; parY = py0;
  }
  function resize(noRender) {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    W = w; H = h;
    narrow = W < 420; tiny = W < 380;
    legend.style.top = tiny ? '30px' : '33px';
    legend.style.display = W < 300 ? 'none' : 'flex';
    hint.style.display = W < 260 ? 'none' : '';
    hint.style.maxWidth = 'calc(100% - 150px)';
    updateUI(true);
    if (!G) return;
    // quality tier: small cards (phones) skip bloom, take fewer AO samples and a gentler depth of field;
    // over a video the live scene matches the video's (top) tier unless it is a phone or too slow (adapt)
    tier = CAP ? 'high' : aqTier || (W < (VID ? 420 : 560) ? 'low' : 'high');
    dpr = CAP ? (CAP.dpr || 2) : Math.min(VID ? aqDpr : 1.5, window.devicePixelRatio || 1);
    const r = G.renderer;
    r.setPixelRatio(dpr);
    r.setSize(W, H, false);
    r.getDrawingBufferSize(G.sz);
    const bw = G.sz.x, bh = G.sz.y;
    const ms = tier === 'high' ? 2048 : 1024;
    if (G.key.shadow.mapSize.x !== ms) {
      G.key.shadow.mapSize.set(ms, ms);
      if (G.key.shadow.map) { G.key.shadow.map.dispose(); G.key.shadow.map = null; }
    }
    // blur radii and point sizes in device pixels: over a video, relative to the card like the framing
    const kpx = VID || CAP ? bw / REF_W : dpr;
    G.dustMat.size = 2.0 * kpx;
    const PP = G.PP;
    if (PP) {
      PP.rtScene.setSize(bw, bh);
      PP.rtAO.setSize(Math.ceil(bw / 2), Math.ceil(bh / 2));
      PP.rtA.setSize(bw, bh); PP.rtB.setSize(bw, bh);
      if (PP.smaa) PP.smaa.setSize(bw, bh);
      if (PP.bloom) PP.bloom.setSize(Math.round(bw / 2), Math.round(bh / 2));
      PP.aoMat.uniforms.uTexel.value.set(1 / bw, 1 / bh);
      PP.aoMat.uniforms.uSlices.value = tier === 'high' ? 3 : 2;
      PP.aoMat.uniforms.uSteps.value = tier === 'high' ? 5 : 4;
      PP.compMat.uniforms.uTexel.value.set(1 / bw, 1 / bh);
      PP.compMat.uniforms.uAOTexel.value.set(1 / Math.ceil(bw / 2), 1 / Math.ceil(bh / 2));
      PP.compMat.uniforms.uDof.value = 1;
      PP.compMat.uniforms.uDofK.value = (tier === 'high' ? 1.6 : 1.1) * kpx;
      PP.compMat.uniforms.uDofMax.value = (tier === 'high' ? 3.4 : 2.2) * kpx;
      PP.finalMat.uniforms.uRes.value.set(bw, bh);
      PP.finalMat.uniforms.uGrain.value = CAP ? 0 : tier === 'high' ? 0.026 : 0.022;
      PP.finalMat.uniforms.uCA.value = 1.6 / Math.max(bw, bh);
    }
    frameCamera();
    shadowDirty = true; needsRender = true;
    if (noRender !== true) renderNow();
  }

  /* ── render ──────────────────────────────────────── */
  const FOCUS_V = [];
  function renderNow() {
    if (!G || !W || dead) return;
    const g = G;
    placeCamera();
    const mT = modeT;
    g.U.uMode.value = smooth(0.05, 0.55, mT);
    g.U.uOvAmt.value = 1 - smooth(0.0, 0.45, mT);
    g.waterU.uTime.value = t;
    if (ovDirty) { drawOverlay(); g.ovTex.needsUpdate = true; ovDirty = false; }
    if (wetDirty) { g.wetTex.needsUpdate = true; wetDirty = false; }
    if (notchDirty) { syncNotches(); notchDirty = false; }
    for (const c of active) syncCrack(c);
    // drops, then the flecks of their splash
    drops.forEach((d, k) => {
      const m = g.dropMeshes[k];
      const tt = t - d.t0, fall = 0.36;
      if (!d.on || tt < 0 || tt > fall) m.visible = false;
      else {
        const y = TOP + 0.65 - 0.65 * (tt / fall) * (tt / fall);
        m.visible = true; m.position.set(d.x, y, d.z); m.scale.set(0.9, 1.35, 0.9);
      }
    });
    let nf = 0;
    for (const f of flecks) {
      if (!f.on) continue;
      g.tmpM.makeScale(f.r, f.r, f.r).setPosition(f.x, f.y, f.z);
      g.fleckMesh.setMatrixAt(nf++, g.tmpM);
    }
    g.fleckMesh.count = nf;
    if (nf) g.fleckMesh.instanceMatrix.needsUpdate = true;
    // dust
    for (let i = 0; i < dust.length; i++) {
      const p = dust[i], o = i * 3;
      if (p.on) { g.dustPos[o] = p.x; g.dustPos[o + 1] = p.y; g.dustPos[o + 2] = p.z; } else g.dustPos[o + 1] = -50;
    }
    g.dustGeo.attributes.position.needsUpdate = true;
    // hover marker
    const showRing = hover.on && mode === 'heal' && mT < 0.05 && !rm;
    g.ringMat.opacity = showRing ? 0.85 : 0;
    g.ring.visible = showRing;
    if (showRing) { g.ring.position.set(hover.x, TOP + 0.004, hover.z); const s = ptr.down ? 0.75 : 1; g.ring.scale.set(s, s, s); }
    // electrodes slide in, leads fade in
    const eIn = ease3(smooth(0.25, 1, mT));
    g.elec.visible = mT > 0.001;
    g.elec.position.y = (1 - eIn) * 0.9;
    const lA = smooth(0.82, 1, mT);
    g.leads.visible = lA > 0.01;
    for (const lm of g.leadMats) lm.opacity = lA;
    if (fieldDirty) { g.fieldTex.needsUpdate = true; fieldDirty = false; }
    if (shadowDirty) { g.renderer.shadowMap.needsUpdate = true; shadowDirty = mT > 0 && mT < 1; }
    const r = g.renderer, PP = g.PP;
    if (!PP) { r.setRenderTarget(null); r.render(g.scene, g.camera); needsRender = false; placeSpot(); return; }
    // scene → HDR target (+ depth); AO at half resolution; composite; SMAA; bloom; camera finish
    const cam = g.camera;
    const aoU = PP.aoMat.uniforms, cU = PP.compMat.uniforms;
    aoU.uProjInv.value.copy(cam.projectionMatrixInverse);
    aoU.uPxPerUnit.value = 0.5 * g.sz.y * cam.projectionMatrix.elements[5];
    cU.uProjInv.value.copy(cam.projectionMatrixInverse);
    cU.uCamWorld.value.copy(cam.matrixWorld);
    cU.uIR.value = smooth(0.35, 0.95, mT);
    cU.uNet.value = 0.22 * pw * eIn;
    cU.uTime.value = t;
    // depth of field: the whole block stays in focus, the bench before and behind it falls off
    let z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < 8; k++) { const v = g.tmpV.copy(g.BOUNDS[k]).applyMatrix4(cam.matrixWorldInverse); if (-v.z < z0) z0 = -v.z; if (-v.z > z1) z1 = -v.z; }
    cU.uFocus.value.set(z0 - 0.4, z1 + 0.25);
    r.setRenderTarget(PP.rtScene);
    r.render(g.scene, cam);
    PP.fsq.material = PP.aoMat;
    r.setRenderTarget(PP.rtAO);
    PP.fsq.render(r);
    PP.fsq.material = PP.compMat;
    r.setRenderTarget(PP.rtA);
    PP.fsq.render(r);
    let src = PP.rtA, dst = PP.rtB;
    if (PP.smaa) { PP.smaa.render(r, dst, src); const tmp = src; src = dst; dst = tmp; }
    if (PP.bloom && tier === 'high') {
      PP.bloom.strength = 0.22 + 0.2 * cU.uIR.value;
      PP.bloom.render(r, dst, src, 0, false);
    }
    PP.finalMat.uniforms.tIn.value = src.texture;
    PP.finalMat.uniforms.uSeed.value = rm ? 1 : (++frameNo % 97);
    PP.fsq.material = PP.finalMat;
    r.setRenderTarget(null);
    PP.fsq.render(r);
    needsRender = false;
    placeSpot();
  }
  // infrared spot meter on the hottest point of the surface
  function placeSpot() {
    const show = mode === 'heat' && modeT > 0.98 && fieldMax > 0.07 && W >= 300;
    spot.style.opacity = show ? '1' : '0';
    if (!show || !G) return;
    const i = fieldArg % NX, j = Math.floor(fieldArg / NX);
    const v = G.tmpV.set(-HX + (i + 0.5) * BW / NX, TOP, -HZ + (j + 0.5) * BD / NZ).project(G.camera);
    const x = (v.x * 0.5 + 0.5) * W, y = (0.5 - v.y * 0.5) * H;
    spot.style.transform = 'translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
    const s = (T_AMB + T_SPAN * fieldMax).toFixed(1) + ' °C';
    if (s !== spotHTML) { spotHTML = s; spotTxt.textContent = s; }
  }
  /* ── loop ────────────────────────────────────────── */
  function busy() {
    if (dead || !G || (VID && !revealed)) return false;   // over a video the loop runs only once revealed
    return !rm;           // the idle demo keeps time; frames are only drawn when something changed
  }
  let drew = false;
  function frameLoop(now) {
    raf = 0;
    if (dead || !G) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
    if (VID && lastT && drew) adapt(now - lastT);
    lastT = now;
    dt = CAP ? 1 / 60 : clamp(dt, 0, 0.05);     // capture: exact steps, so a replay lands on the same frames
    update(dt);
    drew = needsRender;
    if (needsRender) renderNow();
    // (update() may have kick()ed already, e.g. on a mode switch: one loop, not two drawing every frame)
    if (busy()) { if (!raf) raf = requestAnimationFrame(frameLoop); }
    else lastT = 0;
  }
  /* adaptive quality (live over a video): when the median interval between drawn frames over about a
     second is above ~22 ms, step down without rebuilding the context: fewer pixels first (1.5x, then
     1x), then the cheap tier (no bloom, fewer AO samples, lighter blur, smaller shadow map), then 0.75x */
  let aqDpr = 1.5, aqTier = null, aqLevel = 0;
  const aqS = [];
  function adapt(ms) {
    aqS.push(ms);
    if (aqS.length < 60) return;
    aqS.sort((a, b) => a - b);
    const med = aqS[aqS.length >> 1];
    aqS.length = 0;
    if (med <= 22 || aqLevel >= 3) return;
    const dev = window.devicePixelRatio || 1;
    while (aqLevel < 3) {
      aqLevel++;
      if (aqLevel === 1 && Math.min(aqDpr, dev) > 1) { aqDpr = 1; break; }
      if (aqLevel === 2 && (tier !== 'low')) { aqTier = 'low'; break; }
      if (aqLevel === 3) { aqDpr = 0.75; break; }
    }
    console.info(TAG, 'slow frames (median ' + med.toFixed(1) + ' ms): quality step ' + aqLevel);
    resize();
  }
  function kick() {
    if (!raf && !dead && G && onScreen && docVisible && W && busy()) { lastT = 0; raf = requestAnimationFrame(frameLoop); }
    else if (rm && G && needsRender) renderNow();
  }

  /* ── input ───────────────────────────────────────── */
  function topHit(e, clampIt) {
    if (!G || !W) return null;
    const r = el.getBoundingClientRect();
    G.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    placeCamera();
    G.ray.setFromCamera(G.ndc, G.camera);
    const o = G.ray.ray.origin, d = G.ray.ray.direction;
    if (Math.abs(d.y) < 1e-5) return null;
    const k = (TOP - o.y) / d.y;
    if (k <= 0) return null;
    let x = o.x + d.x * k, z = o.z + d.z * k;
    const inside = Math.abs(x) <= HX && Math.abs(z) <= HZ;
    if (!inside && !clampIt) return null;
    x = clamp(x, -HX - 0.3, HX + 0.3); z = clamp(z, -HZ - 0.3, HZ + 0.3);
    return { x, z, inside };
  }
  function snapStart(x, z) {
    // a drag that starts near a side face starts at it
    const m = 0.07;
    if (HX - Math.abs(x) < m && HX - Math.abs(x) <= HZ - Math.abs(z)) return [x > 0 ? HX : -HX, clamp(z, -HZ + 0.14, HZ - 0.14)];
    if (HZ - Math.abs(z) < m) return [clamp(x, -HX + 0.14, HX - 0.14), z > 0 ? HZ : -HZ];
    return [clamp(x, -HX + 0.02, HX - 0.02), clamp(z, -HZ + 0.02, HZ - 0.02)];
  }
  function queue(c, x, z) {
    const L = c.qx.length;
    const lx = L ? c.qx[L - 1] : c.x[c.n - 1], lz = L ? c.qz[L - 1] : c.z[c.n - 1];
    if (Math.hypot(x - lx, z - lz) < 0.04) return;
    if (c.qi > 64 && c.qi === L) { c.qx.length = 0; c.qz.length = 0; c.qi = 0; }
    if (c.qx.length === 0 && c.n === 1) c.heading = Math.atan2(z - c.z[0], x - c.x[0]);
    c.qx.push(x); c.qz.push(z);
  }
  function pDown(e) {
    if (!G || ptr.down || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target.closest && e.target.closest('button, input, a, label')) return;
    ptr.down = true; ptr.id = e.pointerId; ptr.sx = e.clientX; ptr.sy = e.clientY;
    ptr.moved = false; ptr.crack = null; ptr.type = e.pointerType; ptr.t0 = performance.now(); ptr.heat = false;
    lastInteraction = t;
    const hit = topHit(e, false);
    ptr.onTop = !!hit;
    if (hit) { ptr.x0 = hit.x; ptr.z0 = hit.z; }
    if (mode === 'heat' && modeT > 0.5 && e.pointerType === 'mouse') {
      // hold to heat (on touch screens a tap toggles instead, so a scroll is never a press)
      ptr.heat = true; powerHold = true; userTouched = true; hint.style.opacity = '0';
      if (rm) runHeat(9);
    }
    if (e.pointerType === 'mouse') { try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
    kick();
  }
  function pMove(e) {
    if (!G) return;
    // (no parallax until the live scene has faded in over the video, whose camera stands still)
    if (e.pointerType === 'mouse' && (!VID || performance.now() - revealAt > 600)) {
      const r = el.getBoundingClientRect();
      parTX = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      parTY = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
      const hit = mode === 'heal' ? topHit(e, false) : null;
      const was = hover.on;
      hover.on = !!hit; if (hit) { hover.x = hit.x; hover.z = hit.z; }
      if (hover.on || was) needsRender = true;
      kick();
    }
    if (!ptr.down || e.pointerId !== ptr.id) return;
    lastInteraction = t;
    if (mode !== 'heal' || modeT > 0.05) {
      if (!ptr.heat && e.pointerType !== 'mouse') {
        const dx = e.clientX - ptr.sx, dy = e.clientY - ptr.sy;
        if (dx * dx + dy * dy > 100) ptr.down = false;      // a swipe: let the page scroll
      }
      return;
    }
    if (!ptr.moved) {
      if (!ptr.onTop) return;
      const dx = e.clientX - ptr.sx, dy = e.clientY - ptr.sy, thr = ptr.type === 'mouse' ? 4 : 9;
      if (dx * dx + dy * dy > thr * thr) {
        if (ptr.type !== 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.2) { ptr.down = false; return; }
        ptr.moved = true;
        userTouched = true; hint.style.opacity = '0';
        if (rm) settleCracks();
        const s = snapStart(ptr.x0, ptr.z0);
        ptr.crack = newCrack(s[0], s[1], { auto: false, speed: 9 });
      }
    }
    if (ptr.moved && ptr.crack) {
      const hit = topHit(e, true);
      if (hit) queue(ptr.crack, hit.x, hit.z);
      if (rm) { const c = ptr.crack; for (let k = 0; k < 240 && c.growing && c.qi < c.qx.length; k++) update(1 / 60); needsRender = true; renderNow(); }
    }
  }
  const release = (e) => {
    if (!ptr.down || e.pointerId !== ptr.id) return;
    ptr.down = false;
    if (ptr.heat) { ptr.heat = false; powerHold = false; heatIdleT = t; if (rm && !powerBtn) runHeat(0); }
    else if (mode === 'heat' && modeT > 0.5 && e.type === 'pointerup' && e.pointerType !== 'mouse' && performance.now() - ptr.t0 < 600) {
      heatAction();
    } else if (ptr.moved && ptr.crack) {
      ptr.crack.released = true;
      if (rm) { const c = ptr.crack; for (let k = 0; k < 600 && c.growing; k++) update(1 / 60); runTo('mid'); }
    } else if (mode === 'heal' && modeT < 0.05 && e.type === 'pointerup' && ptr.onTop && performance.now() - ptr.t0 < 450) {
      userTouched = true; hint.style.opacity = '0';
      if (rm) settleCracks();
      tapCrack(ptr.x0, ptr.z0);
      if (rm) runTo('mid');
    }
    ptr.crack = null;
    lastInteraction = t;
    kick();
  };
  /* Over a video, a press that comes before the live scene is up (a tap on the block, a drag across it)
     is kept and replayed into the scene once it is synced to the video, so it still cracks the block
     where the visitor pointed. */
  function record(e) {
    if (e.type === 'pointerdown') {
      if ((pre && !pre.done) || (e.pointerType === 'mouse' && e.button !== 0)) return;
      if (e.target.closest && e.target.closest('button, input, a, label')) return;
      pre = { done: false, id: e.pointerId, evs: [] };
      if (e.pointerType === 'mouse') { try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
    }
    if (!pre || pre.done || e.pointerId !== pre.id) return;
    pre.evs.push({ type: e.type, clientX: e.clientX, clientY: e.clientY, pointerId: e.pointerId, pointerType: e.pointerType, button: 0, target: el });
    if (e.type !== 'pointerdown' && e.type !== 'pointermove') pre.done = true;
  }
  function replayInput() {
    const p = pre;
    pre = null;
    if (p) for (const ev of p.evs) (ev.type === 'pointerdown' ? pDown : ev.type === 'pointermove' ? pMove : release)(ev);
    for (const fn of acts.splice(0)) fn();
  }
  const live = (fn) => (e) => { if (VID && !revealed) record(e); else fn(e); };
  on(el, 'pointerdown', live(pDown));
  on(el, 'pointermove', live(pMove));
  on(el, 'pointerup', live(release));
  on(el, 'pointercancel', live(release));
  on(el, 'lostpointercapture', live((e) => { if (ptr.down && e.pointerId === ptr.id) release(e); }));
  on(el, 'pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    parTX = 0; parTY = 0;
    if (hover.on) { hover.on = false; needsRender = true; }
    kick();
  });
  // a button pressed over the video acts on the live scene once it is up (and in step with the video)
  function doAct(fn) { if (VID && !revealed) acts.push(fn); else fn(); }
  on(btnHeal, 'click', () => doAct(() => setMode('heal', true)));
  on(btnHeat, 'click', () => doAct(() => setMode('heat', true)));
  on(act, 'click', () => doAct(() => { if (mode === 'heal') crackAction(); else heatAction(); }));

  /* ── pre-rendered video and waking the live scene ──── */
  // the idle demo, just before a cycle starts (the next step starts it: see demo() and beginCycle())
  function attractReset() {
    layout();
    for (const c of active) disposeCrackGL(c);
    active.length = 0; seams.length = 0;
    clearWet(); wetClock = 0; wetDecay = 0; wetLiveT = -1e9;
    Tf.fill(0); stepHeat(0.001, 0); pw = 0;
    mode = 'heal'; modeGoal = 0; modeT = 0; cyclesInMode = 0; autoCount = 1;
    powerBtn = false; powerHold = false; powerAuto = false;
    userTouched = false;
    lastInteraction = lastBake = modeSwitchT = heatIdleT = autoOffT = -1e9;
    t = T_CYCLE - 1;
    for (const d of drops) d.on = false;
    for (const p of dust) p.on = false;
    for (const f of flecks) f.on = false;
    ptr.down = false; ptr.crack = null; ptr.heat = false;
    hint.style.opacity = '';
    ovDirty = notchDirty = shadowDirty = needsRender = wetDirty = fieldDirty = true;
    simP = -1;
  }
  // the frame of the demo cycle the video is showing
  const videoFrame = () => (VIDEO.K + Math.round(window.FXVideo.time(el) * 60)) % VIDEO.P;
  /* While the card is warm (a mouse resting on it) the simulation follows the video, a few frames at a
     time, so that a click only has a handful left to replay. simP = the cycle frame the simulation is on
     (-1 just after a reset), null once it runs live. The wet map is cleared in Heat mode, so a replay to
     a frame from there on skips drawing it (most of the cost). */
  let simP = null, following = false;
  const WET_OFF = VIDEO ? (VIDEO.tl.find((e) => e[1]) || [VIDEO.P])[0] + 60 : Infinity;
  function advance(target, max) {
    const P = VIDEO.P;
    if (simP === null) attractReset();
    let n = simP < 0 ? target + 1 : (target - simP + P) % P;
    if (n > target + 1) { attractReset(); n = target + 1; }    // round the loop, or start over: the shorter
    n = Math.min(n, max);
    const rm0 = rm;
    rm = false;                     // the video was rendered with motion (and its random draws)
    noWet = target >= WET_OFF;
    for (let i = 0; i < n; i++) { update(1 / 60); simP = (simP + 1) % P; }
    noWet = false;
    rm = rm0;
    return simP === target;
  }
  async function follow() {
    if (following || !VIDEO || dead) return;
    following = true;
    try {
      while (!revealed && !dead && (warm || wantLive) && !advance(videoFrame(), 60)) await yieldToMain();
    } finally { following = false; }
  }
  // the simulation on the frame the video is showing now (plus the time getting there took)
  function syncToVideo() {
    if (!VIDEO) { attractReset(); simP = null; return; }
    const t0 = performance.now();
    advance(videoFrame(), Infinity);
    const lag = Math.round((performance.now() - t0) * 0.06);
    if (lag) advance((simP + lag) % VIDEO.P, Infinity);
    simP = null;
    if (rm) { for (const d of drops) d.on = false; for (const p of dust) p.on = false; for (const f of flecks) f.on = false; }
  }
  let revealAt = 0;
  // fade the live scene in over the video, in step with it, then apply what the visitor did meanwhile
  function reveal() {
    if (revealed || !G || !glReady || dead) return;
    syncToVideo();
    revealed = true;
    revealAt = performance.now();
    parX = parY = parTX = parTY = 0;
    vidUI = null;
    spot.style.visibility = '';
    updateUI(true);
    replayInput();
    needsRender = true;
    renderNow();
    window.FXVideo.reveal(el, G.canvas);
    aqS.length = 0; drew = false; lastT = 0;
    kick();
  }
  // the renderer was released (far away, context lost): the video again, until the next touch
  function backToVideo() {
    revealed = false; wantLive = false; warm = false; glReady = false; simP = null;
    pre = null; acts.length = 0;
    spot.style.visibility = 'hidden';
    hint.style.opacity = '';
    window.FXVideo.unreveal(el);
    vidUI = null;
    onVideoTime();
  }
  // over the video, the controls follow it: mode, readout, Heat/Stop (the video's timeline, VIDEO.tl)
  function onVideoTime() {
    if (!VID || revealed || dead || !VIDEO) return;
    const p = videoFrame(), tl = VIDEO.tl;
    let i = 0;
    while (i + 1 < tl.length && tl[i + 1][0] <= p) i++;
    const e = tl[i], m = e[1] ? 'heat' : 'heal';
    const force = !vidUI || vidUI.mode !== m;
    vidUI = { mode: m, ro: e[2], power: !!e[3] };
    updateUI(force);
    if (warm || wantLive) follow();
  }
  if (VID) {
    attractReset();
    for (const ev of ['timeupdate', 'seeked', 'loadedmetadata']) on(VE, ev, onVideoTime);
    window.FXVideo.onWake(el, (kind) => {
      if (dead) { window.FXVideo.unreveal(el); return; }   // fell back: the video stays, no spinner
      if (kind === 'go') { wantLive = true; if (glReady) reveal(); else { ensureGL(); follow(); } }
      else { warm = true; ensureGL(); follow(); }
    });
  }
  if (CAP) {
    // One demo cycle from its start: its length P, the still K frames in (the reduced-motion one: crack
    // open, gel swelling, products forming) where the video starts, and what the controls show.
    attractReset();
    const tl = [], c0 = cycleStarts;
    let P = 0, K = -1, key = '';
    for (let p = 0; p < 9000; p++) {
      update(1 / 60);
      if (cycleStarts > c0 + 1) { P = p; break; }
      const c = active[active.length - 1];
      if (K < 0 && c && c.tHeal >= 0 && t - c.tHeal > 1.7) K = p;
      const e = [mode === 'heat' ? 1 : 0, readout(), powerBtn || powerAuto ? 1 : 0], k = JSON.stringify(e);
      if (k !== key) { key = k; tl.push([p].concat(e)); }
    }
    const got = { P, K, tl };
    window.__capTimeline = got;
    if (JSON.stringify(got) !== JSON.stringify(VIDEO)) console.warn(TAG, 'VIDEO is stale; the capture made: ' + JSON.stringify(got));
    // the video's frame f is cycle frame K + f; it loops exactly (P frames, no crossfade)
    window.__capInfo = { frames: P, period: P, crossfade: 0 };
    // (diagnostics for the capture tools: is the demo stepping once per frame, which cycle is it on)
    window.__capState = () => ({ cycles: cycleStarts, updates: updN, t: +t.toFixed(4), mode, modeT: +modeT.toFixed(3), raf: !!raf, onScreen, active: active.length });
    window.__capBegin = () => {
      attractReset();
      for (let i = 0; i < K; i++) update(1 / 60);
      needsRender = true; lastT = 0;
    };
    attractReset();
  }

  /* ── lifecycle ───────────────────────────────────── */
  const obs = [];
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    obs.forEach((o) => o.disconnect());
    cleanups.forEach((f) => f());
    destroyGL(false);
    [poster, spot, hint, legend, seg, ui, desc].forEach((n) => n.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  if ('ResizeObserver' in window) { const r = new ResizeObserver(() => { resize(); kick(); }); r.observe(el); obs.push(r); }
  else on(window, 'resize', () => { resize(); kick(); });
  if ('IntersectionObserver' in window) {
    // GPU budget: set up within about 1.6 viewports (through the scheduler); released beyond about two
    // (over a video only once the visitor has touched the card)
    const ioNear = new IntersectionObserver((es) => { near = es[es.length - 1].isIntersecting; if (near && (wantLive || warm)) ensureGL(); }, { rootMargin: '160% 0px 160% 0px' });
    const ioFar = new IntersectionObserver((es) => { if (!es[es.length - 1].isIntersecting) destroyGL(true); }, { rootMargin: '200% 0px 200% 0px' });
    const ioVis = new IntersectionObserver((es) => { onScreen = es[es.length - 1].isIntersecting; kick(); }, { rootMargin: '40px' });
    ioNear.observe(el); ioFar.observe(el); ioVis.observe(el);
    obs.push(ioNear, ioFar, ioVis);
  } else { near = true; onScreen = true; ensureGL(); }
  on(document, 'visibilitychange', () => { docVisible = !document.hidden; if (docVisible) kick(); });
  if (reduceMQ) {
    const onMq = () => {
      rm = reduceMQ.matches;
      if (rm) { for (const d of drops) d.on = false; for (const p of dust) p.on = false; parX = parY = parTX = parTY = 0; stillState(); }
      needsRender = true;
      kick();
    };
    if (reduceMQ.addEventListener) { reduceMQ.addEventListener('change', onMq); cleanups.push(() => reduceMQ.removeEventListener('change', onMq)); }
  }
  updateUI(true);
  resize();
  if (rm && !VID) stillState();
  if (VID) onVideoTime();
  if (CAP) ensureGL();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!dead && G) { frameCamera(); needsRender = true; kick(); } });
}
