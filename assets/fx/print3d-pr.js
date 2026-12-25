/* 3D concrete printing, PHOTOREAL PROTOTYPE (mounts on [data-fx="print-pr"]; the live card is
   print3d.js). Same model and behaviour as print3d.js: a gantry printer lays a rounded-rectangle
   wall bead by bead; printed too fast it fails by plastic collapse or by elastic buckling
   (illustrative model, not measured data). What is new is how it is drawn:
   - physically based materials: printed mortar from a photo-scanned CC0 concrete set (ambientCG
     Concrete030) whose streaks run along the bead and around its profile, wet and dark with a
     clear-coat sheen when fresh, drying to matte grey; brushed stainless, painted steel, rubber
     and a worn steel print bed with chalk marks (procedural maps, tools/gen-pr-textures.py);
   - image-based lighting from a photographed workshop (Poly Haven "University Workshop" HDRI,
     CC0), projected onto the ground as the floor and surroundings, with a shadow catcher, a
     soft-shadowed key light and a work light on the print head (assets/pr/CREDITS.txt);
   - an HDR post stack: screen-space ambient occlusion from the depth buffer, a shallow depth of
     field, bloom on the LED ring and warning glow only, AgX filmic tone mapping, vignette and grain;
   - a longer, lower camera with slight handheld motion; quality tiers by card size.
   Falls back to the 2D figure (window.FX2D.print) when three.js or WebGL is unavailable. */

import { slot, yieldToMain } from './fx-sched.js';

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="print"]'));

/* model constants (illustrative) */
const NL = 14;              // layers in a finished wall
const T1 = 2.0;             // s per layer at 1x
const TRAVEL = 0.93;        // share of a layer period spent extruding; the rest is the lift at the seam
const C0 = 2.4;             // strength of a fresh layer, in layer weights
const GAIN = 1.15 / T1;     // strength gained per second, in layer weights
const COOL = 1.7;           // s, time constant of the fresh-to-grey colour (live card)
const WET = 3.2;            // s, time constant of the wet-to-dry look in this prototype
const UV_U = 3.2;           // texture repeats per scene unit along the bead
const SKY_H = 1.7, SKY_K = 0.5, SKY_ROT = 0, ENV_K = 0.75;   // grounded HDRI: camera height, brightness, turn
const SPEED_MIN = 0.5, SPEED_MAX = 3, SPEED_DEF = 1;

/* geometry, scene units */
const PA = 0.7, PB = 0.42, PR = 0.26;   // toolpath: rounded rectangle, half extents and corner radius
const STR = PA - PR, STZ = PB - PR;     // half lengths of the straight runs
const HW0 = 0.056, H0 = 0.064;          // bead half width, layer height
const OVER = 1.1;                       // beads overlap a little, so the layer lines read as grooves
const NS = 144, NPR = 16, SE = 3.2;     // path samples per loop, profile vertices, profile superellipse exponent
const R_RINGS = NS + 1, VPL = R_RINGS * NPR, IPL = NS * NPR * 6;
const NOZ_GAP = 0.028;
const GRAV = 7.0;                       // units/s^2 for falling pieces
const BED_W = 2.9, BED_D = 2.06, BED_T = 0.07;
const TAU = Math.PI * 2;

const PRINT = 0, DONE = 1, COLLAPSE = 2, CLEAR = 3;
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
// Offline render for the pre-rendered video (tools/capture/): top quality tier at the capture's pixel
// ratio, no film grain (it would only cost bitrate), controls hidden by the capture stage.
const CAP = window.__FX_CAPTURE || null;
// The video loops one print cycle; its first frame is 61 steps of 1/60 s after preroll().
const VIDEO_T0_STEPS = 61;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  NODES.forEach((el) => { if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn('[print3d-pr] three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let X;
  try {
    const [bloom, pass, env, hdr, sky] = await Promise.all([
      import('three/addons/postprocessing/UnrealBloomPass.js'),
      import('three/addons/postprocessing/Pass.js'),
      import('../pr/workshop-env.js'),
      import('three/addons/loaders/HDRLoader.js'),
      import('three/addons/objects/GroundedSkybox.js'),
    ]);
    X = { UnrealBloomPass: bloom.UnrealBloomPass, FullScreenQuad: pass.FullScreenQuad, createWorkshopEnvironment: env.createWorkshopEnvironment,
      HDRLoader: hdr.HDRLoader, GroundedSkybox: sky.GroundedSkybox };
  } catch (err) {
    console.warn('[print3d-pr] post-processing modules did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  for (const el of NODES) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    try { mount(el, THREE, X); }
    catch (err) { console.warn('[print3d-pr] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
  }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  if (el.dataset.fxMounted) return;
  if (window.FX2D && typeof window.FX2D.print === 'function') window.FX2D.print(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const easeOut3 = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeIn3 = (t) => t * t * t;
const easeInOut3 = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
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
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/* ── toolpath ──────────────────────────────────────── */
// Closed rounded rectangle in the XZ plane, starting at the middle of the back wall and running
// towards +x. pathAt(u) fills o with the point, the outward normal, the tangent and a "flex"
// weight: 1 at the middle of a long straight run, 0 at the stiff corners.
const L_ARC = Math.PI * PR / 2;
const PLEN = 4 * STR + 4 * STZ + 4 * L_ARC;
const SEGS = [
  { k: 0, x: 0, z: -PB, dx: 1, dz: 0, nx: 0, nz: -1, len: STR, span: 2 * STR, f0: 0.5, fl: 1 },
  { k: 1, x: STR, z: -STZ, a: -Math.PI / 2, len: L_ARC },
  { k: 0, x: PA, z: -STZ, dx: 0, dz: 1, nx: 1, nz: 0, len: 2 * STZ, span: 2 * STZ, f0: 0, fl: STZ / STR },
  { k: 1, x: STR, z: STZ, a: 0, len: L_ARC },
  { k: 0, x: STR, z: PB, dx: -1, dz: 0, nx: 0, nz: 1, len: 2 * STR, span: 2 * STR, f0: 0, fl: 1 },
  { k: 1, x: -STR, z: STZ, a: Math.PI / 2, len: L_ARC },
  { k: 0, x: -PA, z: STZ, dx: 0, dz: -1, nx: -1, nz: 0, len: 2 * STZ, span: 2 * STZ, f0: 0, fl: STZ / STR },
  { k: 1, x: -STR, z: -STZ, a: Math.PI, len: L_ARC },
  { k: 0, x: -STR, z: -PB, dx: 1, dz: 0, nx: 0, nz: -1, len: STR, span: 2 * STR, f0: 0, fl: 1 },
];
function pathAt(u, o) {
  let s = clamp(u, 0, 1) * PLEN;
  let g = SEGS[0];
  for (let i = 0; i < SEGS.length; i++) {
    g = SEGS[i];
    if (s <= g.len || i === SEGS.length - 1) break;
    s -= g.len;
  }
  s = Math.min(s, g.len);
  if (g.k === 0) {
    o.x = g.x + g.dx * s; o.z = g.z + g.dz * s;
    o.nx = g.nx; o.nz = g.nz; o.tx = g.dx; o.tz = g.dz;
    o.flex = Math.sin(Math.PI * (g.f0 + s / g.span)) * g.fl;
  } else {
    const a = g.a + s / PR, c = Math.cos(a), sn = Math.sin(a);
    o.x = g.x + PR * c; o.z = g.z + PR * sn;
    o.nx = c; o.nz = sn; o.tx = -sn; o.tz = c;
    o.flex = 0;
  }
  return o;
}
// Signed distance from the toolpath's centreline (negative inside).
function sdPath(x, z) {
  const qx = Math.abs(x) - STR, qz = Math.abs(z) - STZ;
  const ox = Math.max(qx, 0), oz = Math.max(qz, 0);
  return Math.hypot(ox, oz) + Math.min(Math.max(qx, qz), 0) - PR;
}

// Bead cross-section: a superellipse, so the sides are full and the layer joints read as grooves.
const PROF = (() => {
  const px = new Float32Array(NPR), py = new Float32Array(NPR), nx = new Float32Array(NPR), ny = new Float32Array(NPR);
  for (let j = 0; j < NPR; j++) {
    const th = (j / NPR) * TAU, c = Math.cos(th), s = Math.sin(th);
    const x = Math.sign(c) * Math.pow(Math.abs(c), 2 / SE), y = Math.sign(s) * Math.pow(Math.abs(s), 2 / SE);
    const gx = Math.sign(x) * Math.pow(Math.abs(x), SE - 1), gy = Math.sign(y) * Math.pow(Math.abs(y), SE - 1);
    const l = Math.hypot(gx, gy) || 1;
    px[j] = x; py[j] = y; nx[j] = gx / l; ny[j] = gy / l;
  }
  return { px, py, nx, ny };
})();

// Texture v around the profile, mirrored at the outer and inner sides so it has no seam.
const PROF_V = Float32Array.from({ length: NPR }, (_, j) => Math.abs(2 * j / NPR - 1) * 0.5);

/* ── shaders ───────────────────────────────────────── */
const HEAT_VERT_PARS = `
uniform float uNow;
uniform float uCool;
varying float vHeat;
varying float vProfY;
varying float vPulse;
varying float vDanger;
varying float vCrack;
varying float vArcL;
varying float vLayerF;
varying float vSide;
`;
const BEAD_VERT_PARS = `
uniform vec4 uL[${NL}];
uniform vec4 uM[${NL}];
uniform vec2 uLeanDir;
uniform vec3 uBowDir;
uniform vec4 uHead;
uniform vec4 uHeadP;
attribute vec4 aPath;
attribute vec4 aProf;
attribute vec3 aLay;
attribute float aT;
float beadWobble(float r, float l) {
  return 1.0 + 0.032 * sin(r * 0.71 + l * 2.3) * sin(r * 0.23 + l * 1.1) + 0.018 * sin(r * 1.93 + l * 5.0);
}
float beadMeander(float r, float l) { return 0.0035 * sin(r * 0.37 + l * 3.1) + 0.002 * sin(r * 1.13 + l * 0.7); }
void beadCalc(out vec3 pos, out vec3 nrm) {
  int li = int(aLay.x + 0.5);
  vec4 L = uL[li];
  vec4 M = uM[li];
  vec4 P = aPath;
  if (abs(aLay.x - uHead.x) < 0.5 && aLay.z > uHead.y) P = uHeadP;
  float wob = beadWobble(aLay.z, aLay.x);
  float hw = (${HW0.toFixed(4)} + max(L.z - ${HW0.toFixed(4)}, 0.0) * (0.55 + 0.9 * aLay.y)) * wob;
  float bw = mix(1.0, max(dot(P.zw, uBowDir.xy), 0.0), uBowDir.z);
  vec2 xz = P.xy + P.zw * (aProf.x * hw + M.x * aLay.y * bw + beadMeander(aLay.z, aLay.x)) + uLeanDir * L.w;
  pos = vec3(xz.x, L.x + aProf.y * L.y * (2.0 - wob), xz.y);
  vec2 n = normalize(vec2(aProf.z / hw, aProf.w / L.y));
  nrm = vec3(P.z * n.x, n.y, P.w * n.x);
}
`;
const SOFT_VERT_PARS = `
attribute float aT;
attribute float aPY;
`;
const HEAT_FRAG_PARS = `
uniform vec3 uRamp[6];
uniform float uGlow;
uniform vec3 uPulseCol;
uniform vec3 uDangerCol;
varying float vHeat;
varying float vProfY;
varying float vPulse;
varying float vDanger;
varying float vCrack;
varying float vArcL;
varying float vLayerF;
varying float vSide;
float crackMask() {
  // fine radial cracks: thin lines across the bead, aligned from layer to layer, opening in stages
  if (vCrack < 0.002) return 0.0;
  float s = vArcL * 34.0;
  float cell = floor(s);
  float h1 = fract(sin(cell * 12.9898) * 43758.5453);
  float h2 = fract(sin((cell + vLayerF * 7.13) * 78.233) * 43758.5453);
  float pos = 0.25 + 0.5 * h1 + 0.05 * sin(vProfY * 2.6 + cell * 1.3 + vLayerF * 1.7);
  float d = abs(fract(s) - pos);
  float w = fwidth(s);
  float on = step(0.32, h2) * clamp((vCrack - 0.45 * h2) * 2.5, 0.0, 1.0);
  float side = smoothstep(-0.5, 0.2, vSide + 0.7 * vProfY);
  return on * side * (1.0 - smoothstep(0.5 * w + 0.004 * vCrack, 1.6 * w + 0.012 * vCrack, d));
}
vec3 heatRamp(float h) {
  if (h < 0.15) return mix(uRamp[0], uRamp[1], h / 0.15);
  if (h < 0.4) return mix(uRamp[1], uRamp[2], (h - 0.15) / 0.25);
  if (h < 0.7) return mix(uRamp[2], uRamp[3], (h - 0.4) / 0.3);
  if (h < 0.95) return mix(uRamp[3], uRamp[4], (h - 0.7) / 0.25);
  return mix(uRamp[4], uRamp[5], (h - 0.95) / 0.05);
}
`;
const HEAT_FRAG_COLOR = `
#include <color_fragment>
float hGroove = smoothstep(0.7, 1.0, abs(vProfY));
float hWet = smoothstep(0.02, 0.85, vHeat);
diffuseColor.rgb *= 1.0 - 0.2 * hGroove;
diffuseColor.rgb *= 1.0 - 0.72 * crackMask();
diffuseColor.rgb *= mix(vec3(1.0), vec3(0.5, 0.49, 0.47), hWet);
diffuseColor.rgb *= 1.0 + 0.05 * (fract(sin(vLayerF * 91.7 + 3.1) * 4375.5) - 0.5);   // batch-to-batch tone
`;
const HEAT_FRAG_ROUGH = `
#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.42, smoothstep(0.05, 0.8, vHeat));
`;
const WET_FRAG_CLEARCOAT = `
#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
  material.clearcoat *= smoothstep(0.08, 0.9, vHeat);
  material.clearcoatRoughness = max(mix(0.45, 0.1, vHeat), 0.0525);
#endif
`;
const HEAT_FRAG_EMIS = `
#include <emissivemap_fragment>
totalEmissiveRadiance += (uPulseCol * vPulse + uDangerCol * vDanger) * (1.0 - 0.5 * hGroove);
`;
const DUST_VERT = `
attribute float aSize;
attribute float aA;
uniform float uScale;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uScale / max(0.05, -mv.z);
  vA = aA;
}`;
const DUST_FRAG = `
uniform sampler2D uTex;
uniform vec3 uCol;
varying float vA;
void main() {
  gl_FragColor = vec4(uCol, texture2D(uTex, gl_PointCoord).a * vA);
}`;
// Radiance .hdr decoder for a worker: RLE scanlines -> RGBA half floats, as HDRLoader does it.
const HDR_WORKER = `
const base = new Uint32Array(512), shift = new Uint32Array(512);
for (let i = 0; i < 256; ++i) {
  const e = i - 127;
  if (e < -27) { base[i] = 0; base[i | 256] = 0x8000; shift[i] = shift[i | 256] = 24; }
  else if (e < -14) { base[i] = 0x0400 >> (-e - 14); base[i | 256] = (0x0400 >> (-e - 14)) | 0x8000; shift[i] = shift[i | 256] = -e - 1; }
  else if (e <= 15) { base[i] = (e + 15) << 10; base[i | 256] = ((e + 15) << 10) | 0x8000; shift[i] = shift[i | 256] = 13; }
  else if (e < 128) { base[i] = 0x7c00; base[i | 256] = 0xfc00; shift[i] = shift[i | 256] = 24; }
  else { base[i] = 0x7c00; base[i | 256] = 0xfc00; shift[i] = shift[i | 256] = 13; }
}
const fv = new Float32Array(1), uv = new Uint32Array(fv.buffer);
const half = (v) => { fv[0] = v > 65504 ? 65504 : v; const f = uv[0], e = (f >> 23) & 0x1ff; return base[e] + ((f & 0x007fffff) >> shift[e]); };
onmessage = (ev) => {
  try {
    const b = new Uint8Array(ev.data);
    let p = 0;
    const line = () => { let t = ''; while (p < b.length && b[p] !== 10) t += String.fromCharCode(b[p++]); p++; return t; };
    if (!/^#\\?(RADIANCE|RGBE)/.test(line())) throw new Error('not a Radiance file');
    while (p < b.length && line() !== '') { /* header */ }
    const m = line().match(/-Y\\s+(\\d+)\\s+\\+X\\s+(\\d+)/);
    if (!m) throw new Error('resolution');
    const h = +m[1], w = +m[2], out = new Uint16Array(w * h * 4), sl = new Uint8Array(w * 4), one = half(1);
    const w2 = w >> 1, h2 = h >> 1, acc = new Float32Array(w2 * 3), small = new Uint16Array(w2 * h2 * 4);
    for (let y = 0; y < h; y++) {
      if (b[p] !== 2 || b[p + 1] !== 2 || ((b[p + 2] << 8) | b[p + 3]) !== w) throw new Error('unsupported scanline');
      p += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        const o = c * w;
        while (x < w) {
          let n = b[p++];
          if (n > 128) { n -= 128; sl.fill(b[p++], o + x, o + x + n); }
          else { sl.set(b.subarray(p, p + n), o + x); p += n; }
          x += n;
        }
      }
      for (let x = 0; x < w; x++) {
        const s = Math.pow(2, sl[3 * w + x] - 128) / 255, o = (y * w + x) * 4;
        const r = sl[x] * s, g = sl[w + x] * s, bl = sl[2 * w + x] * s;
        out[o] = half(r); out[o + 1] = half(g); out[o + 2] = half(bl); out[o + 3] = one;
        const a = (x >> 1) * 3;
        if (a < w2 * 3) { acc[a] += r; acc[a + 1] += g; acc[a + 2] += bl; }
      }
      if (y & 1) {
        const row = (y >> 1) * w2 * 4;
        for (let x = 0; x < w2; x++) {
          small[row + x * 4] = half(acc[x * 3] / 4); small[row + x * 4 + 1] = half(acc[x * 3 + 1] / 4); small[row + x * 4 + 2] = half(acc[x * 3 + 2] / 4); small[row + x * 4 + 3] = one;
        }
        acc.fill(0);
      }
    }
    postMessage({ w, h, data: out, w2, h2, small }, [out.buffer, small.buffer]);
  } catch (err) { postMessage({ error: String(err) }); }
};`;
function decodeHdrOffThread(buf) {
  return new Promise((resolve) => {
    let url = null, wk = null;
    const end = (v) => { try { wk && wk.terminate(); if (url) URL.revokeObjectURL(url); } catch (e) { /* ignore */ } resolve(v); };
    try {
      url = URL.createObjectURL(new Blob([HDR_WORKER], { type: 'text/javascript' }));
      wk = new Worker(url);
    } catch (e) { end(null); return; }
    wk.onmessage = (ev) => end(ev.data && !ev.data.error ? ev.data : null);
    wk.onerror = () => end(null);
    wk.postMessage(buf.slice(0));
  });
}

/* ── post-processing shaders (HDR pipeline: scene → SSAO → composite/DoF → bloom → grade) ── */
const FSQ_VERT = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const VIEWPOS = `
uniform sampler2D tDepth;
uniform mat4 uInvProj;
vec3 viewPos(vec2 uv) {
  float d = texture2D(tDepth, uv).x;
  vec4 c = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return c.xyz / c.w;
}`;
// Screen-space ambient occlusion from the depth buffer alone (so it follows the vertex-shader
// deformation of the beads): normal-oriented hemisphere, spiral samples, 4x4 interleaved rotation.
const AO_FRAG = `
${VIEWPOS}
uniform mat4 uProj;
uniform vec2 uTexel;
uniform float uRadius;
uniform float uIntensity;
varying vec2 vUv;
float bayer2(vec2 a) { a = floor(a); return fract(dot(a, vec2(0.5, a.y * 0.75))); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
void main() {
  // This pass runs at half resolution, so each pixel centre falls exactly between two depth texels;
  // which one a nearest fetch returns then flips with rounding, row by row, and showed as horizontal
  // stripes on the floor at some card sizes. Fetch from a texel centre instead.
  vec2 uv = (floor(vUv / uTexel) + 0.5) * uTexel;
  float d0 = texture2D(tDepth, uv).x;
  if (d0 >= 0.99999) { gl_FragColor = vec4(1.0); return; }
  vec3 P = viewPos(uv);
  vec3 pr = viewPos(uv + vec2(uTexel.x, 0.0)), pl = viewPos(uv - vec2(uTexel.x, 0.0));
  vec3 pu = viewPos(uv + vec2(0.0, uTexel.y)), pd = viewPos(uv - vec2(0.0, uTexel.y));
  vec3 ddx = abs(pr.z - P.z) < abs(P.z - pl.z) ? pr - P : P - pl;
  vec3 ddy = abs(pu.z - P.z) < abs(P.z - pd.z) ? pu - P : P - pd;
  vec3 N = normalize(cross(ddx, ddy));
  float rot = bayer4(gl_FragCoord.xy) * 6.2831853;
  vec3 rv = vec3(cos(rot), sin(rot), 0.37);
  vec3 T = normalize(rv - N * dot(rv, N));
  vec3 B = cross(N, T);
  float occ = 0.0;
  for (int i = 0; i < SAMPLES; i++) {
    float fi = (float(i) + 0.5) / float(SAMPLES);
    float a = float(i) * 2.399963 + rot;
    float r = sqrt(fi);
    vec3 h = vec3(cos(a) * r, sin(a) * r, sqrt(max(0.0, 1.0 - fi)));
    float s = mix(0.12, 1.0, fi * fi);
    vec3 S = P + (T * h.x + B * h.y + N * h.z) * uRadius * s;
    vec4 c = uProj * vec4(S, 1.0);
    vec2 suv = c.xy / c.w * 0.5 + 0.5;
    float sz = viewPos(suv).z;
    float range = smoothstep(0.0, 1.0, uRadius / max(1e-4, abs(P.z - sz)));
    occ += step(S.z + 0.003, sz) * range;
  }
  gl_FragColor = vec4(clamp(1.0 - uIntensity * occ / float(SAMPLES), 0.0, 1.0), 0.0, 0.0, 1.0);
}`;
// 4x4 depth-aware blur: removes the interleaved noise pattern without bleeding across edges.
const AO_BLUR_FRAG = `
${VIEWPOS}
uniform sampler2D tAO;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  float z0 = viewPos(vUv).z;
  float sum = 0.0, wsum = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 o = (vec2(float(i), float(j)) - 1.5) * uTexel;
    float z = viewPos(vUv + o).z;
    float w = exp(-abs(z - z0) * 40.0);
    sum += texture2D(tAO, vUv + o).r * w;
    wsum += w;
  }
  gl_FragColor = vec4(sum / max(wsum, 1e-4), 0.0, 0.0, 1.0);
}`;
// Composite in linear HDR: ambient occlusion, then an optional shallow depth of field.
const COMP_FRAG = `
${VIEWPOS}
uniform sampler2D tScene;
uniform sampler2D tAO;
uniform vec2 uTexel;
uniform float uAO;
uniform float uDof;
uniform float uFocus;
uniform float uDofK;
uniform float uMaxCoc;
varying vec2 vUv;
const vec2 PD[12] = vec2[12](vec2(-0.326, -0.406), vec2(-0.840, -0.074), vec2(-0.696, 0.457), vec2(-0.203, 0.621),
  vec2(0.962, -0.195), vec2(0.473, -0.480), vec2(0.519, 0.767), vec2(0.185, -0.893), vec2(0.507, 0.064),
  vec2(0.896, 0.412), vec2(-0.322, -0.933), vec2(-0.792, -0.598));
float coc(float z) { return clamp(uDofK * abs(1.0 / uFocus - 1.0 / z), 0.0, uMaxCoc); }
void main() {
  vec3 col = texture2D(tScene, vUv).rgb;
  if (uDof > 0.5) {
    float c0 = coc(-viewPos(vUv).z);
    if (c0 > 0.35) {
      vec3 acc = col; float ws = 1.0;
      for (int i = 0; i < 12; i++) {
        vec2 o = PD[i] * c0 * uTexel;
        float ci = coc(-viewPos(vUv + o).z);
        float w = clamp(ci / max(c0, 1e-3) + 0.15, 0.0, 1.0);
        acc += texture2D(tScene, vUv + o).rgb * w;
        ws += w;
      }
      col = acc / ws;
    }
  }
  float ao = texture2D(tAO, vUv).r;
  col *= mix(1.0, ao, uAO);
  gl_FragColor = vec4(col, 1.0);
}`;
// Grade to the screen: vignette, AgX filmic tone mapping, sRGB, fine animated film grain.
const FINAL_VERT = `
precision highp float;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
attribute vec3 position;
attribute vec2 uv;
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FINAL_FRAG = `
precision highp float;
uniform sampler2D tDiffuse;
uniform vec2 uRes;
uniform float uTime;
uniform float uVignette;
uniform float uGrain;
#include <tonemapping_pars_fragment>
#include <colorspace_pars_fragment>
varying vec2 vUv;
// sin-free hash (Dave Hoskins): a sin() hash of pixel coordinates loses precision on Apple GPUs and
// shows as horizontal banding
float hash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  vec3 c = texture2D(tDiffuse, vUv).rgb;
  vec2 q = (vUv - 0.5) * vec2(uRes.x / uRes.y, 1.0);
  c *= 1.0 - uVignette * smoothstep(0.3, 1.05, length(q) * 1.15);
  c = AgXToneMapping(c);
  vec4 o = sRGBTransferOETF(vec4(c, 1.0));
  float n = hash(floor(vUv * uRes) + fract(uTime * 7.31) * 113.0) - 0.5;
  o.rgb += n * uGrain * (1.0 - 0.6 * dot(o.rgb, vec3(0.333)));
  gl_FragColor = vec4(o.rgb, 1.0);
}`;

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, X) {
  const id = ++uid;
  // prototype only: the stylesheet gives [data-fx="print"] its orange accent, not print-pr
  if (el.dataset.fx === 'print-pr' && !el.style.getPropertyValue('--fx-accent')) el.style.setProperty('--fx-accent', '#ff8a3d');
  let rm = !!(reduceMQ && reduceMQ.matches);
  const cleanups = [];
  const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); cleanups.push(() => t.removeEventListener(ev, fn, opt)); };
  let dead = false;

  /* palette */
  const cs = getComputedStyle(el);
  const cvar = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cvar('--fx-accent', [255, 138, 61]), bg: cvar('--fx-bg', [12, 28, 44]), ink: cvar('--fx-ink', [238, 243, 247]),
    muted: cvar('--fx-muted', [143, 164, 182]), conc: cvar('--fx-concrete', [207, 200, 187]),
    danger: [255, 84, 72], cool: [120, 178, 255], hot: [255, 246, 228],
  };
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

  /* DOM */
  const poster = document.createElement('canvas');
  poster.className = 'fx3d-poster';
  poster.setAttribute('role', 'img');
  poster.setAttribute('aria-label', 'Illustrative model of a gantry printer laying a concrete wall layer by layer. ' +
    'Printed too fast, the soft lower layers squash and bulge and the wall collapses.');
  poster.style.background = 'radial-gradient(120% 95% at 50% 52%, #26272a 0%, #141516 55%, #070708 100%)';
  const gauge = document.createElement('canvas');
  gauge.setAttribute('aria-hidden', 'true');
  gauge.style.cssText = 'right:auto;bottom:auto;z-index:1;pointer-events:none;';
  const gctx = gauge.getContext('2d');

  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.textContent = 'Print too fast and it slumps';
  hint.style.textShadow = '0 1px 3px rgba(0,0,0,.75)';
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Print speed';
  const range = document.createElement('input');
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-print3d-speed-' + id, min: String(SPEED_MIN), max: String(SPEED_MAX), step: '0.1' });
  range.value = String(SPEED_DEF);
  range.setAttribute('aria-label', 'Print speed');
  lab.htmlFor = range.id;
  const out = document.createElement('span');
  out.className = 'fx-readout';
  out.title = 'Relative print speed (illustrative model)';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fx-btn ghost fx3d-print-restart';
  btn.setAttribute('aria-label', 'Restart the print');
  btn.title = 'Restart';
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 3.8v4.4h4.4"/></svg>';
  ui.append(lab, range, out, btn);

  if (!document.getElementById('fx3d-print-pr-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-print-pr-style';
    st.textContent = '.fx .fx3d-print-restart{display:inline-flex;align-items:center;justify-content:center;padding:0 12px;min-width:40px}' +
      '.fx .fx3d-print-restart:focus-visible{outline:2px solid var(--fx-ink);outline-offset:2px}' +
      '.fx canvas.fx3d-stage{cursor:pointer}.fx canvas.fx3d-stage:focus{outline:none}';
    document.head.appendChild(st);
  }
  // With a pre-rendered video (assets/fx/fx-video.js) the video is the still: no poster canvas, and the
  // gauge (baked into the video) shows only with the live scene.
  const VID = !CAP && !!(window.FXVideo && window.FXVideo.has(el));
  let wantLive = !VID, warm = false, revealed = false, goAt = 0;
  if (!VID) el.insertBefore(poster, el.firstChild);
  if (VID) gauge.style.visibility = 'hidden';
  el.append(gauge, hint, ui);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* ── simulation state (survives the renderer being released) ── */
  const tS = new Float64Array(NL), tE = new Float64Array(NL);
  const pr = new Float32Array(NL), sq = new Float32Array(NL), sq0 = new Float32Array(NL), sqC = new Float32Array(NL);
  const u = new Float32Array(NL), lean = new Float32Array(NL), bow = new Float32Array(NL), pulse = new Float32Array(NL), danger = new Float32Array(NL), crack = new Float32Array(NL);
  const zc = new Float32Array(NL), hh = new Float32Array(NL), hwL = new Float32Array(NL);
  let mode = PRINT, now = 0, clock = 0, k = 0, q = 0, nLaid = 1, tStop = 0, speed = SPEED_DEF, umax = 0, imax = 0;
  let headU = 0, nozX = 0, nozZ = -PB, nozH = 1, nozX0 = 0, nozZ0 = 0, nozH0 = 1, extr = 0, extrA = 0;
  let doneT = 0, ct = 0, failF = 0, leanX = 0, leanZ = 1;
  let clearT = 0, clearDur = 0.95, clearTop = 1, clearBead = 0, clearGauge = 0, clearFrom = PRINT, sinkY = 0;
  let shk = 0, seed = 7, rnd = mulberry32(seed), moteAcc = 0;
  const po = {};                      // scratch for pathAt

  // per-vertex lay times of the bead mesh (1e6 = not laid yet, renders hot)
  const aTarr = new Float32Array(NL * VPL).fill(1e6);
  let tDirtyLo = Infinity, tDirtyHi = -1, tDirtyAll = true;
  const setRing = (i, r, t) => {
    const b = i * VPL + r * NPR;
    for (let j = 0; j < NPR; j++) aTarr[b + j] = t;
    if (b < tDirtyLo) tDirtyLo = b;
    if (b + NPR > tDirtyHi) tDirtyHi = b + NPR;
  };
  const ringT = (i, uu) => {
    const f = clamp(uu, 0, 1) * NS, r = Math.min(NS - 1, f | 0), w = f - r;
    return lerp(aTarr[i * VPL + r * NPR], aTarr[i * VPL + (r + 1) * NPR], w);
  };
  const heatAt = (t) => { const a = now - t; return a <= 0 ? 1 : Math.exp(-a / COOL); };

  // Ring tables of the toolpath (ring r sits at u = r / NS), for baking pieces of the wall.
  const RX = new Float32Array(R_RINGS), RZ = new Float32Array(R_RINGS), RNX = new Float32Array(R_RINGS), RNZ = new Float32Array(R_RINGS);
  const RTX = new Float32Array(R_RINGS), RTZ = new Float32Array(R_RINGS), RFL = new Float32Array(R_RINGS);
  for (let r = 0; r < R_RINGS; r++) {
    pathAt(r / NS, po);
    RX[r] = po.x; RZ[r] = po.z; RNX[r] = po.nx; RNZ[r] = po.nz; RTX[r] = po.tx; RTZ[r] = po.tz; RFL[r] = po.flex;
  }

  // Collapse, in one of the two modes described for printed walls:
  //  plastic collapse: the young bottom layers yield; they squash and bulge, everything above
  //    sinks as one, and the wall ends as a squat, cracked mound;
  //  elastic buckling: a tall wall that is still green loses stability; the long front wall bows
  //    in at mid-height, tears at its corners, tips over about a hinge near its base and breaks
  //    into blocks on the bed.
  const PLASTIC = 1, BUCKLE = 2, T_PL = 1.15, T_BOW = 0.75;
  const R_A = Math.ceil((STR + 2 * L_ARC + 2 * STZ) / PLEN * NS), R_B = Math.floor((3 * STR + 2 * L_ARC + 2 * STZ) / PLEN * NS);  // front straight
  const AX_X = new THREE.Vector3(1, 0, 0);
  let ccMode = 0, ccPhase = 0, phaseT = 0, impactAt = 0, hinge = 2, bowDirMix = 0;
  let tipA = 0, tipW = 0, tipK = 1, tipLand = 1.6, hingeY = 0, hingeZ = 0, stumpTop = 0, stumpHw = HW0;
  const pieces = [];
  let panel = null, snap = null;
  const _q = new THREE.Quaternion(), _ax = new THREE.Vector3(), _w = new THREE.Vector3(), _pt = { x: 0, z: 0 };
  // crumbs knocked off at impact
  const MAXC = 40;
  const cP = new Float32Array(MAXC * 3), cV = new Float32Array(MAXC * 3), cR = new Float32Array(MAXC * 3), cW = new Float32Array(MAXC * 3), cS = new Float32Array(MAXC * 3);
  const cOn = new Uint8Array(MAXC), cRest = new Uint8Array(MAXC);

  // Dust puffs where fallen layers hit.
  const MAXD = 48;
  const dX = new Float32Array(MAXD), dY = new Float32Array(MAXD), dZ = new Float32Array(MAXD);
  const dVX = new Float32Array(MAXD), dVY = new Float32Array(MAXD), dVZ = new Float32Array(MAXD);
  const dAge = new Float32Array(MAXD), dLife = new Float32Array(MAXD), dS = new Float32Array(MAXD), dOn = new Uint8Array(MAXD);
  let dHead = 0;

  // Heat motes rising off the fresh bead.
  const MAXM = 28;
  const mX = new Float32Array(MAXM), mY = new Float32Array(MAXM), mZ = new Float32Array(MAXM), mVX = new Float32Array(MAXM), mVY = new Float32Array(MAXM);
  const mAge = new Float32Array(MAXM), mLife = new Float32Array(MAXM), mS = new Float32Array(MAXM), mH = new Float32Array(MAXM), mOn = new Uint8Array(MAXM);
  let mHead = 0;

  /* ── model ─────────────────────────────────────────── */
  function showSpeed() {
    out.textContent = speed.toFixed(1) + '×';
    range.setAttribute('aria-valuetext', speed.toFixed(1) + ' times');
  }

  function resetPrint() {
    mode = PRINT;
    k = 0; q = 0; nLaid = 1;
    pr.fill(0); sq.fill(0); u.fill(0); lean.fill(0); bow.fill(0); pulse.fill(0); danger.fill(0);
    tS[0] = now; tE[0] = now;
    aTarr.fill(1e6); tDirtyAll = true;
    setRing(0, 0, now);
    headU = 0; extr = 0; sinkY = 0;
    umax = 0;
    mOn.fill(0); dOn.fill(0); cOn.fill(0); crack.fill(0);
    clearPieces();
    ccMode = 0; ccPhase = 0; bowDirMix = 0; leanX = 0; leanZ = 0;
    shk = 0;
    seed = (seed + 1) | 0;
    rnd = mulberry32(seed * 9973);
    pathAt(0, po); nozX = po.x; nozZ = po.z; nozH = 1;
  }

  // Layers drawn by the bead mesh (after a buckling tip, the upper wall is in baked pieces) and
  // layers shown on the stress gauge.
  function beadLayers() {
    if (mode === PRINT) return nLaid;
    if (mode === DONE) return NL;
    if (mode === COLLAPSE) return ccMode === BUCKLE && ccPhase >= 1 ? hinge : nLaid;
    return clearBead;
  }
  function gaugeLayers() {
    if (mode === DONE) return NL;
    if (mode === CLEAR) return clearGauge;
    return nLaid;
  }

  function computeStack(n) {
    let y = 0, top = 0;
    for (let i = 0; i < NL; i++) {
      const h = H0 * (1 - sq[i]);
      zc[i] = y + h * 0.5;
      hh[i] = h * 0.5 * OVER;
      hwL[i] = HW0 * (1 + 1.5 * sq[i]);
      y += h;
      if (i === n - 1) top = y;
    }
    return top;
  }

  function computeStress(n) {
    let load = 0;
    umax = 0; imax = 0;
    for (let i = n - 1; i >= 0; i--) {
      const tm = pr[i] >= 1 ? 0.5 * (tS[i] + tE[i]) : 0.5 * (tS[i] + now);
      const cap = C0 + GAIN * Math.max(0, now - tm);
      const ui = load / cap;
      u[i] = ui;
      if (ui > umax) { umax = ui; imax = i; }
      load += pr[i];
    }
  }

  const sqTarget = (x) => 0.035 * Math.min(x, 1) + 0.4 * Math.pow(sstep(0.6, 1.0, x), 2);

  // Lay rings of layer i whose extrusion phase lies in (qa, qb]; tq0 is the time at qa.
  function layRange(i, qa, qb, tq0, rate) {
    if (qb <= qa) return;
    const ra = Math.floor(qa / TRAVEL * NS + 1e-9) + 1, rb = Math.min(NS, Math.floor(qb / TRAVEL * NS + 1e-9));
    for (let r = ra; r <= rb; r++) setRing(i, r, tq0 + (r / NS * TRAVEL - qa) / rate);
  }

  function stepPrint(dt) {
    const rate = speed / T1, t0 = now - dt;
    const qn = q + dt * rate;
    layRange(k, q, Math.min(qn, TRAVEL), t0, rate);
    if (q < TRAVEL && qn >= TRAVEL) { pr[k] = 1; tE[k] = t0 + (TRAVEL - q) / rate; }
    q = qn;
    if (q >= 1) {
      k++;
      q -= 1;
      if (k >= NL) { k = NL - 1; q = 1; tStop = now; enterDone(); return; }
      tS[k] = now - q / rate;
      pr[k] = 0; sq[k] = 0;
      setRing(k, 0, tS[k]);
      layRange(k, 0, Math.min(q, TRAVEL), tS[k], rate);
    }
    nLaid = k + 1;
    if (q < TRAVEL) {
      pr[k] = q / TRAVEL;
      headU = pr[k];
      nozH = k + 1;
      extr = 1;
    } else {
      pr[k] = 1;
      headU = 1;
      nozH = k + 1 + sstep(0, 1, (q - TRAVEL) / (1 - TRAVEL));
      extr = 0;
    }
    pathAt(headU, po);
    nozX = po.x; nozZ = po.z;
    computeStress(nLaid);
    const a = 1 - Math.exp(-dt * 7);
    for (let i = 0; i < nLaid; i++) {
      const t = sqTarget(u[i]);
      if (t > sq[i]) sq[i] += (t - sq[i]) * a;
    }
    if (umax >= 1) { startCollapse(imax); return; }

    if (!rm && extr > 0) {
      moteAcc += dt * (5 + 3 * speed);
      while (moteAcc >= 1) {
        moteAcc -= 1;
        const back = Math.random() * Math.min(headU, 0.08);
        const uu = headU - back;
        pathAt(uu, po);
        computeStack(nLaid);
        spawnMote(po.x + po.nx * (Math.random() - 0.5) * HW0, zc[k] + hh[k], po.z + po.nz * (Math.random() - 0.5) * HW0, heatAt(ringT(k, uu)));
      }
    }
  }

  function enterDone() {
    mode = DONE;
    doneT = 0;
    nozX0 = nozX; nozZ0 = nozZ; nozH0 = nozH;
    extr = 0;
  }

  function stepDone(dt) {
    doneT += dt;
    const e = easeInOut3(clamp(doneT / 1.1, 0, 1));
    nozX = lerp(nozX0, 0, e);
    nozZ = lerp(nozZ0, -PB - 0.42, e);
    nozH = lerp(nozH0, NL + 2.2, easeOut3(clamp(doneT / 0.7, 0, 1)));
    computeStress(NL);
    const t = clamp((doneT - 0.4) / 1.1, 0, 1);
    const py = lerp(-1, NL + 1, easeInOut3(t)), pa = sstep(0, 0.12, t) * (1 - sstep(0.85, 1, t));
    for (let i = 0; i < NL; i++) { const d = (i - py) / 1.6; pulse[i] = pa * Math.exp(-d * d); }
    if (doneT > 3.6) enterClear(0.95);
  }

  function enterClear(dur) {
    if (mode === CLEAR) return;
    if (mode === PRINT) { tStop = now; coolHead(); }
    clearBead = beadLayers();
    clearGauge = gaugeLayers();
    clearFrom = mode;
    clearTop = computeStack(clearGauge) + 0.04;
    mode = CLEAR;
    clearT = 0;
    clearDur = dur;
    nozX0 = nozX; nozZ0 = nozZ; nozH0 = nozH;
    extr = 0;
    pulse.fill(0);
  }

  function stepClear(dt) {
    clearT += dt;
    const t = clamp(clearT / clearDur, 0, 1);
    const e = easeInOut3(t);
    pathAt(0, po);
    nozX = lerp(nozX0, po.x, e);
    nozZ = lerp(nozZ0, po.z, e);
    sinkY = easeIn3(t) * clearTop;
    nozH = Math.max(lerp(nozH0, 1, e), (clearTop - sinkY) / H0 + 1.2);
    if (t >= 1) resetPrint();
  }

  // The ring under the nozzle renders hot until it is laid; when printing stops, let it cool.
  function coolHead() {
    if (pr[k] < 1) setRing(k, Math.min(NS, Math.floor(pr[k] * NS) + 1), now);
  }

  function startCollapse(f) {
    coolHead();
    mode = COLLAPSE;
    ct = 0; phaseT = 0; ccPhase = 0; impactAt = 0;
    tStop = now;
    failF = f;
    nozX0 = nozX; nozZ0 = nozZ; nozH0 = nozH;
    extr = 0;
    for (let i = 0; i < NL; i++) sq0[i] = sq[i];
    // A tall wall that is still green loses stability before its base crushes (elastic
    // buckling); a short wall on very young layers crushes at the base (plastic collapse).
    if (nLaid >= 9 && f <= 3) startBuckle(); else startPlastic(f);
    if (!rm) shk = Math.min(0.02, shk + 0.004);
  }

  function stepCollapse(dt) {
    ct += dt;
    phaseT += dt;
    nozH = lerp(nozH0, NL + 2.2, easeOut3(clamp(ct / 0.6, 0, 1)));
    // the failing layers pulse red until the motion is over
    const end = ccMode === PLASTIC ? T_PL : (ccPhase === 2 ? impactAt : 1e9);
    const dg = (0.55 + 0.45 * Math.sin(ct * 18)) * sstep(0, 0.12, ct) * (1 - sstep(end, end + 1.2, ct));
    for (let i = 0; i < NL; i++) danger[i] = i < nLaid && i <= failF + 1 ? dg * Math.max(0.25, 1 - 0.35 * Math.abs(i - failF)) * 0.8 : 0;
    if (ccMode === PLASTIC) stepPlastic(); else stepBuckle(dt);
  }

  /* plastic collapse: the young base yields; everything above sinks with it */
  function startPlastic(f) {
    ccMode = PLASTIC;
    bowDirMix = 0;
    for (let i = 0; i < NL; i++) {
      const d = Math.abs(i - f);
      sqC[i] = i < nLaid ? Math.max(sq[i], Math.min(0.64, 0.22 + 0.42 * Math.exp(-d / 1.8))) : sq[i];
    }
    const a = rnd() * TAU;
    leanX = Math.cos(a); leanZ = Math.sin(a);
  }

  function stepPlastic() {
    const p = clamp(phaseT / T_PL, 0, 1);
    const e = 0.12 * p + 0.88 * p * p;            // stiff paste: creeps, gives way, stops dead
    const cr = sstep(0.3, 0.9, p);
    for (let i = 0; i < nLaid; i++) {
      const d = Math.abs(i - failF);
      sq[i] = lerp(sq0[i], sqC[i], e);
      bow[i] = 0.05 * Math.exp(-d / 1.6) * e;
      lean[i] = 0.02 * e * (i / nLaid);
      crack[i] = cr * (0.3 + 0.7 * Math.exp(-d / 2.4));
    }
    if (p >= 1 && ccPhase === 0) { ccPhase = 1; if (!rm) shk = Math.min(0.02, shk + 0.007); }
    if (phaseT > T_PL + 2.3) enterClear(0.95);
  }

  /* elastic buckling: the long front wall bows in, tears at its corners and tips over */
  function startBuckle() {
    ccMode = BUCKLE;
    bowDirMix = 1;                                 // only the front wall bows
    leanX = 0; leanZ = 0;
    hinge = clamp(Math.max(failF + 2, nLaid - 10), 2, nLaid - 4);
  }

  function stepBuckle(dt) {
    if (ccPhase === 0) {
      // the front wall bows in at mid-height while the overloaded base squashes a little more
      const p = clamp(phaseT / T_BOW, 0, 1), e = 0.3 * p + 0.7 * p * p;
      const nP = nLaid - hinge;
      for (let i = 0; i < nLaid; i++) {
        if (i < hinge) { sq[i] = Math.min(0.66, sq0[i] + 0.1 * e); crack[i] = 0.5 * e; }
        else { const h = (i - hinge + 0.5) / nP; bow[i] = -0.11 * e * (0.75 * Math.sin(Math.PI * h) + 0.45 * h); }
      }
      if (p >= 1) tipStart();
    } else if (ccPhase === 1) {
      // a fairly rigid panel falling about its hinge: theta'' = (3g / 2L) sin(theta)
      const ns = 4, h = dt / ns;
      for (let s = 0; s < ns && ccPhase === 1; s++) {
        tipW += tipK * (Math.sin(tipA) + 0.06) * h;
        tipA += tipW * h;
        if (tipA >= tipLand) { tipA = tipLand; impact(); }
      }
      if (ccPhase === 1 && panel) panel.quat.setFromAxisAngle(AX_X, -tipA);
    } else {
      stepChunks(dt);
      stepClods(dt);
      if (phaseT > 2.6) enterClear(0.95);
    }
  }

  function tipStart() {
    takeSnap();
    hingeY = zc[hinge] - H0 * (1 - sq[hinge]) * 0.5;
    hingeZ = PB - (HW0 + Math.max(0, hwL[hinge] - HW0) * 0.55);
    stumpTop = hingeY;
    let hw = HW0;
    for (let i = 0; i < hinge; i++) hw = Math.max(hw, hwL[i]);
    stumpHw = HW0 + (hw - HW0) * 1.45;
    // the rest of the wall stands, torn open at the front corners; the front wall becomes a panel
    addPiece({ kind: 'u', la: hinge, lb: nLaid, ra: R_B, rb: R_A + NS, pivot: new THREE.Vector3() });
    panel = addPiece({ kind: 'panel', la: hinge, lb: nLaid, ra: R_A, rb: R_B, pivot: new THREE.Vector3(0, hingeY, hingeZ) });
    tipK = 3 * GRAV / (2 * (nLaid - hinge) * H0);
    tipA = 0; tipW = 0.35;
    tipLand = panel ? landAngle(panel) : 0;
    ccPhase = 1; phaseT = 0;
    if (!panel) impact();
  }

  // Angle at which the falling panel first meets the bed (or the back wall).
  function landAngle(pc) {
    const s = pc.samples, P = pc.pivot, back = -PB + HW0 + 0.02;
    for (let a = 0.05; a < 2.4; a += 0.01) {
      const c = Math.cos(a), sn = Math.sin(a);
      for (let i = 0; i < s.length; i += 3) {
        const y = s[i + 1], z = s[i + 2];
        if (y * y + z * z < 0.0144) continue;
        const wy = P.y + y * c + z * sn, wz = P.z - y * sn + z * c;
        if (wy - ground(P.x + s[i], wz) <= 0.004 || wz < back) return a;
      }
    }
    return 2.4;
  }

  // Impact: the panel breaks along layer interfaces and a few vertical cracks into blocks.
  function impact() {
    ccPhase = 2; phaseT = 0; impactAt = ct;
    if (!panel) return;
    const P = panel.pivot.clone(), w = tipW;
    const base = new THREE.Matrix4().makeTranslation(P.x, P.y, P.z)
      .multiply(new THREE.Matrix4().makeRotationX(-tipA))
      .multiply(new THREE.Matrix4().makeTranslation(-P.x, -P.y, -P.z));
    dropPiece(panel);
    panel = null;
    const nl = nLaid - hinge, groups = nl <= 5 ? 2 : 3;
    const cutsL = [hinge];
    for (let g = 1; g < groups; g++) cutsL.push(clamp(Math.round(hinge + nl * (g + (rnd() - 0.5) * 0.5) / groups), cutsL[g - 1] + 1, nLaid - (groups - g)));
    cutsL.push(nLaid);
    const span = R_B - R_A;
    for (let g = 0; g < groups; g++) {
      const nv = rnd() < 0.5 ? 1 : 2;
      const cutsR = [R_A];
      for (let c = 1; c <= nv; c++) cutsR.push(Math.round(R_A + span * (c + (rnd() - 0.5) * 0.6) / (nv + 1)));
      cutsR.push(R_B);
      for (let c = 0; c < cutsR.length - 1; c++) {
        if (cutsR[c + 1] - cutsR[c] < 2) continue;
        const pc = addPiece({ kind: 'chunk', la: cutsL[g], lb: cutsL[g + 1], ra: cutsR[c], rb: cutsR[c + 1], base });
        if (!pc) continue;
        // a little of the fall's momentum survives, plus some scatter
        const rz = pc.pivot.z - P.z, ry = pc.pivot.y - P.y;
        pc.vel.set((rnd() - 0.5) * 0.3, 0.06 + 0.1 * rnd() + Math.abs(w * rz) * 0.08, -w * ry * 0.1 + (rnd() - 0.5) * 0.2);
        pc.ang.set((rnd() - 0.5) * 3.0, (rnd() - 0.5) * 0.9, (rnd() - 0.5) * 3.0);
      }
    }
    // crumbs knocked off the broken edges, and dust where it hit
    const ch = pieces.filter((p) => p.kind === 'chunk');
    const pick = () => {
      const pc = ch[(rnd() * ch.length) | 0], s = pc.samples, j = ((rnd() * (s.length / 3)) | 0) * 3;
      _w.set(s[j], s[j + 1], s[j + 2]).add(pc.pos);
      return _w;
    };
    if (ch.length) {
      for (let i = 0; i < 26; i++) { const p = pick(); spawnClod(p.x, p.y, p.z); }
      if (!rm) for (let i = 0; i < 20; i++) { const p = pick(); spawnDust(p.x, p.y + 0.04, p.z, 1.8); }
    }
    if (!rm) shk = Math.min(0.022, shk + 0.012);
  }

  function stepChunks(dt) {
    for (const pc of pieces) {
      if (pc.kind !== 'chunk' || pc.rest) continue;
      pc.vel.y -= GRAV * dt;
      pc.pos.addScaledVector(pc.vel, dt);
      const wl = pc.ang.length();
      if (wl > 1e-5) { _q.setFromAxisAngle(_ax.copy(pc.ang).divideScalar(wl), wl * dt); pc.quat.premultiply(_q).normalize(); }
      const s = pc.samples;
      let minD = 0;
      for (let i = 0; i < s.length; i += 3) {
        _w.set(s[i], s[i + 1], s[i + 2]).applyQuaternion(pc.quat).add(pc.pos);
        const d = _w.y - ground(_w.x, _w.z);
        if (d < minD) minD = d;
      }
      if (minD < 0) {
        pc.pos.y -= minD;
        if (pc.vel.y < 0) pc.vel.y *= -0.12;
        pc.vel.x *= 0.8; pc.vel.z *= 0.8;
        pc.ang.multiplyScalar(0.72);
        if (pc.vel.lengthSq() < 0.0006 && pc.ang.lengthSq() < 0.004 && ++pc.restN > 5) pc.rest = true;
      }
      if (pushInside(pc.pos, stumpHw + 0.06)) { pc.vel.x *= 0.3; pc.vel.z *= 0.3; }
    }
  }

  function spawnClod(x, y, z) {
    let i = 0;
    while (i < MAXC && cOn[i]) i++;
    if (i >= MAXC) return;
    cOn[i] = 1; cRest[i] = 0;
    const o = i * 3, a = rnd() * TAU, v = 0.06 + 0.28 * rnd(), s = 0.011 + 0.02 * rnd();
    cP[o] = x; cP[o + 1] = Math.max(0.02, y); cP[o + 2] = z;
    cV[o] = Math.cos(a) * v; cV[o + 1] = 0.15 + 0.35 * rnd(); cV[o + 2] = Math.sin(a) * v;
    cR[o] = rnd() * TAU; cR[o + 1] = rnd() * TAU; cR[o + 2] = rnd() * TAU;
    cW[o] = (rnd() - 0.5) * 14; cW[o + 1] = (rnd() - 0.5) * 14; cW[o + 2] = (rnd() - 0.5) * 14;
    cS[o] = s; cS[o + 1] = s * (0.6 + 0.4 * rnd()); cS[o + 2] = s * (0.7 + 0.5 * rnd());
  }

  function stepClods(dt) {
    for (let i = 0; i < MAXC; i++) {
      if (!cOn[i] || cRest[i]) continue;
      const o = i * 3;
      cV[o + 1] -= GRAV * dt;
      cP[o] += cV[o] * dt; cP[o + 1] += cV[o + 1] * dt; cP[o + 2] += cV[o + 2] * dt;
      cR[o] += cW[o] * dt; cR[o + 1] += cW[o + 1] * dt; cR[o + 2] += cW[o + 2] * dt;
      const g = ground(cP[o], cP[o + 2]) + cS[o + 1];
      if (cP[o + 1] < g) {
        cP[o + 1] = g;
        if (cV[o + 1] < 0) cV[o + 1] *= -0.25;
        cV[o] *= 0.7; cV[o + 2] *= 0.7;
        cW[o] *= 0.6; cW[o + 1] *= 0.6; cW[o + 2] *= 0.6;
        if (cV[o] * cV[o] + cV[o + 1] * cV[o + 1] + cV[o + 2] * cV[o + 2] < 0.002) cRest[i] = 1;
      }
      _pt.x = cP[o]; _pt.z = cP[o + 2];
      if (pushInside(_pt, stumpHw + 0.02)) { cP[o] = _pt.x; cP[o + 2] = _pt.z; cV[o] *= -0.3; cV[o + 2] *= -0.3; }
    }
  }

  // Support under a point: the stump's top over the wall's footprint, else the bed (or the floor).
  function ground(x, z) {
    if (Math.abs(sdPath(x, z)) <= stumpHw) return stumpTop;
    return Math.abs(x) <= BED_W / 2 && Math.abs(z) <= BED_D / 2 ? 0 : -BED_T;
  }

  // Keep a point inside the loop, at least lim from the toolpath.
  function pushInside(p, lim) {
    const sd = sdPath(p.x, p.z);
    if (sd <= -lim) return false;
    const e = 0.01, gx = sdPath(p.x + e, p.z) - sdPath(p.x - e, p.z), gz = sdPath(p.x, p.z + e) - sdPath(p.x, p.z - e);
    const gl = Math.hypot(gx, gz) || 1;
    p.x -= gx / gl * (sd + lim); p.z -= gz / gl * (sd + lim);
    return true;
  }

  /* pieces of the wall, baked from the bead model into their own rigid meshes */
  function takeSnap() {
    computeStack(NL);
    snap = { zc: zc.slice(), hh: hh.slice(), hw: hwL.slice(), bow: bow.slice(), lean: lean.slice(), pr: pr.slice(), lx: leanX, lz: leanZ, bdx: 0, bdz: 1, bdm: bowDirMix };
  }

  // CPU copy of the bead vertex shader (without the moving head ring).
  function deformAt(sn, i, rr, j, P, N) {
    const nx = RNX[rr], nz = RNZ[rr], fl = RFL[rr];
    const wob = 1 + 0.032 * Math.sin(rr * 0.71 + i * 2.3) * Math.sin(rr * 0.23 + i * 1.1) + 0.018 * Math.sin(rr * 1.93 + i * 5.0);
    const mea = 0.0035 * Math.sin(rr * 0.37 + i * 3.1) + 0.002 * Math.sin(rr * 1.13 + i * 0.7);
    const hw = (HW0 + Math.max(sn.hw[i] - HW0, 0) * (0.55 + 0.9 * fl)) * wob;
    const bw = lerp(1, Math.max(nx * sn.bdx + nz * sn.bdz, 0), sn.bdm);
    const off = PROF.px[j] * hw + sn.bow[i] * fl * bw + mea;
    P[0] = RX[rr] + nx * off + sn.lx * sn.lean[i];
    P[1] = sn.zc[i] + PROF.py[j] * sn.hh[i] * (2 - wob);
    P[2] = RZ[rr] + nz * off + sn.lz * sn.lean[i];
    let ax = PROF.nx[j] / hw, ay = PROF.ny[j] / sn.hh[i];
    const l = Math.hypot(ax, ay) || 1;
    ax /= l; ay /= l;
    N[0] = nx * ax; N[1] = ay; N[2] = nz * ax;
  }

  // Runs of laid rings of layer i within ring range [ra, rb] (rb may pass NS: wraps past the seam).
  function ringRuns(sn, i, ra, rb) {
    const full = sn.pr[i] >= 1, lim = Math.floor(sn.pr[i] * NS);
    const runs = [];
    let s = -1;
    for (let r = ra; r <= rb; r++) {
      const rr = r > NS ? r - NS : r;
      const ok = full || (rr <= lim && rr < NS);
      if (ok && s < 0) s = r;
      if ((!ok || r === rb) && s >= 0) { const e = ok ? r : r - 1; if (e > s) runs.push([s, e]); s = -1; }
    }
    return runs;
  }

  function addPiece(o) {
    const pc = {
      kind: o.kind, la: o.la, lb: o.lb, ra: o.ra, rb: o.rb, base: o.base || null, pivot: o.pivot || null,
      pos: new THREE.Vector3(), quat: new THREE.Quaternion(), vel: new THREE.Vector3(), ang: new THREE.Vector3(),
      rest: false, restN: 0, geo: null, samples: null, mesh: null,
    };
    if (!bake(pc)) return null;
    pieces.push(pc);
    return pc;
  }

  function dropPiece(pc) {
    const i = pieces.indexOf(pc);
    if (i >= 0) pieces.splice(i, 1);
    if (pc.mesh) pc.mesh.removeFromParent();
    if (pc.geo) pc.geo.dispose();
    pc.mesh = null; pc.geo = null;
  }

  function clearPieces() {
    while (pieces.length) dropPiece(pieces[pieces.length - 1]);
    panel = null;
  }

  const _P = [0, 0, 0], _N = [0, 0, 0], _v = new THREE.Vector3(), _n = new THREE.Vector3(), _m3 = new THREE.Matrix3();
  function bake(pc) {
    const sn = snap, pos = [], nrm = [], aT = [], aPY = [], uv = [], idx = [];
    const M = pc.base;
    if (M) _m3.getNormalMatrix(M);
    const push = (x, y, z, nx, ny, nz, t, py, u0, v0) => {
      _v.set(x, y, z); _n.set(nx, ny, nz);
      if (M) { _v.applyMatrix4(M); _n.applyMatrix3(_m3).normalize(); }
      pos.push(_v.x, _v.y, _v.z); nrm.push(_n.x, _n.y, _n.z); aT.push(t); aPY.push(py); uv.push(u0, v0);
    };
    for (let i = pc.la; i < pc.lb; i++) {
      for (const [a, b] of ringRuns(sn, i, pc.ra, pc.rb)) {
        const v0 = pos.length / 3;
        for (let r = a; r <= b; r++) {
          const rr = r > NS ? r - NS : r, t = aTarr[i * VPL + rr * NPR];
          for (let j = 0; j < NPR; j++) {
            deformAt(sn, i, rr, j, _P, _N);
            push(_P[0], _P[1], _P[2], _N[0], _N[1], _N[2], t, PROF.py[j], (rr / NS) * PLEN * UV_U, PROF_V[j] + i * 0.137);
          }
        }
        for (let q2 = 0; q2 < b - a; q2++) for (let j = 0; j < NPR; j++) {
          const A = v0 + q2 * NPR + j, C = v0 + q2 * NPR + (j + 1) % NPR, B = A + NPR, D = C + NPR;
          idx.push(A, C, B, B, C, D);
        }
        // broken ends: flat, slightly darker faces across the bead
        for (const [r, sg] of [[a, -1], [b, 1]]) {
          const rr = r > NS ? r - NS : r, t = aTarr[i * VPL + rr * NPR];
          const tx = RTX[rr] * sg, tz = RTZ[rr] * sg;
          const bw = lerp(1, Math.max(RNX[rr] * sn.bdx + RNZ[rr] * sn.bdz, 0), sn.bdm), off = sn.bow[i] * RFL[rr] * bw;
          const c0 = pos.length / 3;
          push(RX[rr] + RNX[rr] * off + sn.lx * sn.lean[i], sn.zc[i], RZ[rr] + RNZ[rr] * off + sn.lz * sn.lean[i], tx, 0, tz, t, 0.82, 0, 0);
          for (let j = 0; j < NPR; j++) { deformAt(sn, i, rr, j, _P, _N); push(_P[0], _P[1], _P[2], tx, 0, tz, t, 0.82, 0, 0); }
          for (let j = 0; j < NPR; j++) idx.push(c0, c0 + 1 + j, c0 + 1 + (j + 1) % NPR);
        }
      }
    }
    const nv = pos.length / 3;
    if (!nv) return false;
    if (!pc.pivot) {
      let cx = 0, cy = 0, cz = 0;
      for (let v = 0; v < nv; v++) { cx += pos[v * 3]; cy += pos[v * 3 + 1]; cz += pos[v * 3 + 2]; }
      pc.pivot = new THREE.Vector3(cx / nv, cy / nv, cz / nv);
    }
    const pv = pc.pivot;
    for (let v = 0; v < nv; v++) { pos[v * 3] -= pv.x; pos[v * 3 + 1] -= pv.y; pos[v * 3 + 2] -= pv.z; }
    pc.pos.copy(pv);
    const stride = Math.max(1, Math.floor(nv / 90));
    const smp = [];
    for (let v = 0; v < nv; v += stride) smp.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    pc.samples = new Float32Array(smp);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('aT', new THREE.Float32BufferAttribute(aT, 1));
    g.setAttribute('aPY', new THREE.Float32BufferAttribute(aPY, 1));
    g.setIndex(idx);
    orientIndex(g);
    pc.geo = g;
    return true;
  }

  function spawnMote(x, y, z, heat) {
    const i = mHead;
    mHead = (mHead + 1) % MAXM;
    mX[i] = x; mY[i] = y; mZ[i] = z;
    mVX[i] = (Math.random() - 0.5) * 0.03;
    mVY[i] = 0.08 + 0.1 * Math.random();
    mAge[i] = 0;
    mLife[i] = 0.7 + Math.random() * 0.9;
    mS[i] = 0.025 + Math.random() * 0.03;
    mH[i] = heat;
    mOn[i] = 1;
  }

  function spawnDust(x, y, z, size = 1) {
    const i = dHead;
    dHead = (dHead + 1) % MAXD;
    const a = Math.random() * TAU, v = (0.12 + 0.25 * Math.random()) * size;
    dX[i] = x; dY[i] = Math.max(0.01, y); dZ[i] = z;
    dVX[i] = Math.cos(a) * v; dVZ[i] = Math.sin(a) * v; dVY[i] = (0.05 + 0.08 * Math.random()) * size;
    dAge[i] = 0; dLife[i] = 0.8 + 0.6 * Math.random(); dS[i] = (0.08 + 0.06 * Math.random()) * size;
    dOn[i] = 1;
  }

  function stepDust(dt) {
    for (let i = 0; i < MAXD; i++) {
      if (!dOn[i]) continue;
      dAge[i] += dt;
      if (dAge[i] >= dLife[i]) { dOn[i] = 0; continue; }
      const f = Math.exp(-dt * 2.2);
      dVX[i] *= f; dVZ[i] *= f; dVY[i] *= Math.exp(-dt * 1.2);
      dX[i] += dVX[i] * dt; dY[i] += dVY[i] * dt; dZ[i] += dVZ[i] * dt;
    }
  }

  function stepMotes(dt) {
    for (let i = 0; i < MAXM; i++) {
      if (!mOn[i]) continue;
      mAge[i] += dt;
      if (mAge[i] >= mLife[i]) { mOn[i] = 0; continue; }
      mX[i] += (mVX[i] + Math.sin(clock * 2.3 + i * 1.7) * 0.012) * dt;
      mY[i] += mVY[i] * dt;
      mVY[i] *= Math.exp(-dt * 0.4);
    }
  }

  function update(dt) {
    now += dt;
    clock += dt;
    extrA += (extr - extrA) * (1 - Math.exp(-dt * 10));
    if (mode === PRINT) stepPrint(dt);
    else if (mode === DONE) stepDone(dt);
    else if (mode === COLLAPSE) stepCollapse(dt);
    else stepClear(dt);
    stepMotes(dt);
    stepDust(dt);
    shk *= Math.exp(-dt * 7);
    if (!rm) {
      parX += (parTX - parX) * (1 - Math.exp(-dt / 0.35));
      parY += (parTY - parY) * (1 - Math.exp(-dt / 0.35));
    }
  }

  /* ── layout state ──────────────────────────────────── */
  let W = 0, H = 0, dpr = 1, small = false, narrow = false;
  let colX = 0, colW = 60, gW = 0, gX = 0, gdpr = 1, uiTop = 0, hintB = 34;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  const TARGET = { x: 0, y: 0.42, z: 0 };
  const tmpV = new THREE.Vector3();

  /* ── scene (CPU side; built once, kept while the renderer comes and goes) ── */
  let S = null;
  function buildScene() {
    const disposables = [];
    const keep = (o) => { disposables.push(o); return o; };
    const scene = new THREE.Scene();
    // background: the workshop itself, blurred like a shallow-focus photo (set once the
    // environment exists); fog dissolves the floor into it
    scene.background = C3(P.bg);
    const camera = new THREE.PerspectiveCamera(27, 16 / 10, 0.1, 60);

    // lights: daylight from the workshop windows (soft shadows), a warm work light on the head;
    // everything else comes from the image-based environment
    const key = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.965, 0.92), 1.7);
    key.position.set(-3.6, 5.0, 2.6);
    key.target.position.set(0, 0.3, 0);
    key.castShadow = true;
    const sc = key.shadow.camera;
    sc.left = -1.9; sc.right = 1.9; sc.top = 1.9; sc.bottom = -1.7; sc.near = 2; sc.far = 12;
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.01; key.shadow.radius = 5;
    scene.add(key, key.target);
    const warm = new THREE.SpotLight(new THREE.Color().setRGB(1.0, 0.82, 0.62), 0, 1.6, 0.75, 0.85, 2);
    scene.add(warm, warm.target);

    /* textures: decoded off the main thread (createImageBitmap) while the rest is built; each
       is uploaded on its own later, so no single task decodes or uploads several */
    const PR = new URL('../pr/', import.meta.url).href;
    const uploads = [], decodes = [];
    const tex = (name, srgb, rx = 1, ry = 1) => {
      const t = keep(new THREE.Texture());
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(rx, ry);
      t.anisotropy = 8;
      t.flipY = false;                         // the bitmap is decoded already flipped
      decodes.push(fetch(PR + name)
        .then((res) => { if (!res.ok) throw new Error(name + ' ' + res.status); return res.blob(); })
        .then((b) => createImageBitmap(b, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
        .then((bmp) => { t.image = bmp; t.needsUpdate = true; texReady++; })
        .catch((err) => console.warn('[print3d-pr] texture', err)));
      uploads.push(t);
      return t;
    };
    const cAlb = tex('concrete030-printed-albedo-1k.webp', true), cNrm = tex('concrete030-printed-normal-1k.webp', false), cOrm = tex('concrete030-printed-orm-1k.webp', false);
    for (const t of [cAlb, cNrm, cOrm]) { t.center.set(0.5, 0.5); t.rotation = Math.PI / 2; t.repeat.set(0.7, 0.7); }
    const sAlb = tex('steel-brushed-albedo-512.webp', true, 3, 1), sNrm = tex('steel-brushed-normal-512.webp', false, 3, 1), sOrm = tex('steel-brushed-orm-512.webp', false, 3, 1);
    const pAlb = tex('steel-plate-worn-albedo-1k.webp', true, 2.4, 1.7), pNrm = tex('steel-plate-worn-normal-1k.webp', false, 2.4, 1.7), pOrm = tex('steel-plate-worn-orm-1k.webp', false, 2.4, 1.7);
    const mNoise = tex('micro-noise-normal-256.webp', false, 6, 6);
    function canvasTex(w, h, draw) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      draw(c.getContext('2d'), w, h);
      const t = keep(new THREE.CanvasTexture(c));
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      uploads.push(t);
      return t;
    }
    const glowTex = canvasTex(64, 64, (g) => {
      const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.18, 'rgba(255,255,255,0.6)');
      gr.addColorStop(0.45, 'rgba(255,255,255,0.16)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    });
    const BED = { w: BED_W, d: BED_D, t: BED_T };
    // chalk layout lines on the bed: the outline of the planned wall and a few marks
    const chalkTex = canvasTex(1024, 728, (g, w, h) => {
      const ppu = w / BED.w;
      const X = (x) => (x + BED.w / 2) * ppu, Z = (z) => (z + BED.d / 2) * ppu;
      const r = mulberry32(77);
      g.clearRect(0, 0, w, h);
      g.lineCap = 'round';
      const chalk = (pts, wid, al) => {
        for (let pass = 0; pass < 3; pass++) {
          g.strokeStyle = 'rgba(255,255,255,' + (al * (0.5 + 0.5 * r())).toFixed(3) + ')';
          g.lineWidth = wid * (0.7 + 0.6 * r());
          g.beginPath();
          pts.forEach(([x, z], i) => { const jx = (r() - 0.5) * 1.6, jz = (r() - 0.5) * 1.6; if (i) g.lineTo(x + jx, z + jz); else g.moveTo(x + jx, z + jz); });
          g.stroke();
        }
      };
      for (const off of [-HW0 - 0.035, HW0 + 0.035]) {
        const pts = [];
        for (let i = 0; i <= 120; i++) { pathAt(i / 120, po); pts.push([X(po.x + po.nx * off), Z(po.z + po.nz * off)]); }
        chalk(pts, 2.2, 0.32);
      }
      chalk([[X(-0.08), Z(0)], [X(0.08), Z(0)]], 2.2, 0.35);
      chalk([[X(0), Z(-0.08)], [X(0), Z(0.08)]], 2.2, 0.35);
      chalk([[X(-PA - 0.25), Z(PB + 0.22)], [X(PA + 0.25), Z(PB + 0.22)]], 1.8, 0.25);
      for (const sx of [-1, 1]) chalk([[X(sx * (PA + 0.25)), Z(PB + 0.17)], [X(sx * (PA + 0.25)), Z(PB + 0.27)]], 1.8, 0.25);
    });
    // soft contact shadow hugging the wall's footprint
    const AOW = 2 * (PA + 0.4), AOD = 2 * (PB + 0.4);
    const aoTex = canvasTex(512, Math.round(512 * AOD / AOW), (g, w, h) => {
      const ppu = w / AOW;
      g.lineJoin = 'round';
      const trace = () => {
        g.beginPath();
        for (let i = 0; i <= 160; i++) { pathAt(i / 160, po); const xx = (po.x + AOW / 2) * ppu, zz = (po.z + AOD / 2) * ppu; if (i) g.lineTo(xx, zz); else g.moveTo(xx, zz); }
        g.closePath();
      };
      for (let s = 14; s >= 0; s--) {
        g.strokeStyle = 'rgba(0,0,0,' + (0.045 + 0.02 * (14 - s) / 14).toFixed(3) + ')';
        g.lineWidth = (2 * HW0 + s * 0.02) * ppu;
        trace(); g.stroke();
      }
    });

    /* materials */
    const U = {
      uNow: { value: 0 }, uCool: { value: WET }, uGlow: { value: 0 },
      uRamp: { value: [] }, uPulseCol: { value: C3(mix(P.acc, P.hot, 0.5)).multiplyScalar(0.55) },
      uDangerCol: { value: C3(P.danger).multiplyScalar(1.4) },
      uL: { value: Array.from({ length: NL }, () => new THREE.Vector4(0, H0 / 2, HW0, 0)) },
      uM: { value: Array.from({ length: NL }, () => new THREE.Vector4()) },
      uLeanDir: { value: new THREE.Vector2(0, 1) },
      uBowDir: { value: new THREE.Vector3(0, 1, 0) },
      uHead: { value: new THREE.Vector4(-10, 0, 0, 0) },
      uHeadP: { value: new THREE.Vector4() },
    };
    U.uRamp.value = [0, 0, 0, 0, 0, 0].map(() => new THREE.Color(0, 0, 0));
    const clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0.0004);
    const patchFrag = (sh) => {
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + HEAT_FRAG_PARS)
        .replace('#include <color_fragment>', HEAT_FRAG_COLOR)
        .replace('#include <roughnessmap_fragment>', HEAT_FRAG_ROUGH)
        .replace('#include <lights_physical_fragment>', WET_FRAG_CLEARCOAT)
        .replace('#include <emissivemap_fragment>', HEAT_FRAG_EMIS);
    };
    // printed mortar: photo-style PBR maps run along the bead and around its profile; fresh
    // material is darker and wet (clear-coat sheen), and dries to matte grey
    const concrete = () => new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setRGB(1.75, 1.72, 1.68), map: cAlb, normalMap: cNrm, normalScale: new THREE.Vector2(1.5, 1.5),
      roughnessMap: cOrm, aoMap: cOrm, aoMapIntensity: 1, roughness: 1, metalness: 0,
      clearcoat: 1, clearcoatRoughness: 0.18, clippingPlanes: [clipPlane], clipShadows: true,
    });
    const mBead = keep(concrete());
    mBead.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + HEAT_VERT_PARS + BEAD_VERT_PARS)
        .replace('#include <beginnormal_vertex>', 'vec3 bPos, bNrm;\nbeadCalc(bPos, bNrm);\nvec3 objectNormal = bNrm;\n' +
          'vHeat = exp(-max(uNow - aT, 0.0) / uCool);\nvProfY = aProf.y;\nvPulse = uM[int(aLay.x + 0.5)].y;\nvDanger = uM[int(aLay.x + 0.5)].z;\nvCrack = uM[int(aLay.x + 0.5)].w;\nvArcL = aLay.z / ' + NS.toFixed(1) + ';\nvLayerF = aLay.x;\nvSide = aProf.x;')
        .replace('#include <begin_vertex>', 'vec3 transformed = bPos;');
      patchFrag(sh);
    };
    mBead.customProgramCacheKey = () => 'fx3d-print-pr-bead';
    const mBeadDepth = keep(new THREE.MeshDepthMaterial());
    mBeadDepth.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + BEAD_VERT_PARS)
        .replace('#include <begin_vertex>', 'vec3 bPos, bNrm;\nbeadCalc(bPos, bNrm);\nvec3 transformed = bPos;');
    };
    mBeadDepth.customProgramCacheKey = () => 'fx3d-print-pr-bead-depth';
    const mSoft = keep(concrete());
    mSoft.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + HEAT_VERT_PARS + SOFT_VERT_PARS)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeat = exp(-max(uNow - aT, 0.0) / uCool);\nvProfY = aPY;\nvPulse = 0.0;\nvDanger = 0.0;\nvCrack = 0.0;\nvArcL = 0.0;\nvLayerF = 0.0;\nvSide = 0.0;');
      patchFrag(sh);
    };
    mSoft.customProgramCacheKey = () => 'fx3d-print-pr-soft';
    // brushed stainless for the frame, mast and nozzle; painted steel for housings; rubber hose
    const brushed = (k) => new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setRGB(k, k, k * 1.01), map: sAlb, normalMap: sNrm, normalScale: new THREE.Vector2(0.6, 0.6),
      roughnessMap: sOrm, metalnessMap: sOrm, roughness: 1.9, metalness: 1, envMapIntensity: 0.8,
    });
    const mMetal = keep(brushed(0.58));
    const mSteel = keep(brushed(0.78));
    const paint = (r, g, b, rough) => new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace), roughness: rough, metalness: 0.05,
      normalMap: mNoise, normalScale: new THREE.Vector2(0.12, 0.12), clearcoat: 0.5, clearcoatRoughness: 0.28,
    });
    const mDark = keep(paint(0.14, 0.15, 0.16, 0.42));
    const mAcc = keep(paint(P.acc[0] / 255, P.acc[1] / 255, P.acc[2] / 255, 0.38));
    const mHose = keep(new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setRGB(0.022, 0.022, 0.024), roughness: 0.6, metalness: 0,
      normalMap: mNoise, normalScale: new THREE.Vector2(0.35, 0.35), sheen: 0.3, sheenRoughness: 0.6,
    }));
    const mLed = keep(new THREE.MeshBasicMaterial({ color: C3(P.acc) }));
    const mRing = keep(new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(1.0, 0.86, 0.7).multiplyScalar(7) }));
    // fresh mortar leaving the nozzle (only seen when the stack sags below it)
    const mStream = keep(new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setRGB(0.22, 0.215, 0.205), roughness: 0.32, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.12,
    }));

    const geo = (g) => keep(g);
    const box = (w, h, d, mat, x, y, z, parent, cast = true) => {
      const m = new THREE.Mesh(geo(new THREE.BoxGeometry(w, h, d)), mat);
      m.position.set(x, y, z); m.castShadow = cast; m.receiveShadow = true;
      parent.add(m);
      return m;
    };

    /* floor and bed */
    const FLW = 40, FLD = 40;
    const floorMat = keep(new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.55 }));
    const floor = new THREE.Mesh(geo(new THREE.PlaneGeometry(FLW, FLD)), floorMat);
    floor.rotation.x = -Math.PI / 2; floor.position.y = -BED.t + 0.002; floor.receiveShadow = true;
    scene.add(floor);
    {
      const sideM = keep(brushed(0.55));
      const topM = keep(new THREE.MeshPhysicalMaterial({
        map: pAlb, normalMap: pNrm, normalScale: new THREE.Vector2(0.7, 0.7), roughnessMap: pOrm, metalnessMap: pOrm, aoMap: pOrm,
        roughness: 1, metalness: 1,
      }));
      const bed = new THREE.Mesh(geo(new THREE.BoxGeometry(BED.w, BED.t, BED.d)), [sideM, sideM, topM, sideM, sideM, sideM]);
      bed.position.y = -BED.t / 2; bed.receiveShadow = true; bed.castShadow = true;
      scene.add(bed);
      const chalk = new THREE.Mesh(geo(new THREE.PlaneGeometry(BED.w, BED.d)), keep(new THREE.MeshStandardMaterial({
        map: chalkTex, transparent: true, depthWrite: false, roughness: 0.95, metalness: 0,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      })));
      chalk.rotation.x = -Math.PI / 2; chalk.position.y = 0.0005; chalk.receiveShadow = true; chalk.renderOrder = 1;
      scene.add(chalk);
    }
    const aoMat = keep(new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, opacity: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    const ao = new THREE.Mesh(geo(new THREE.PlaneGeometry(AOW, AOD)), aoMat);
    ao.rotation.x = -Math.PI / 2; ao.position.y = 0.001; ao.renderOrder = 2;
    scene.add(ao);

    /* the printed work: one mesh for every layer, deformed in the vertex shader */
    const work = new THREE.Group();
    scene.add(work);
    const beadGeo = geo(new THREE.BufferGeometry());
    {
      const NV = NL * VPL;
      const pos = new Float32Array(NV * 3), nrm = new Float32Array(NV * 3), aPath = new Float32Array(NV * 4), aProf = new Float32Array(NV * 4);
      const aLay = new Float32Array(NV * 3), uv = new Float32Array(NV * 2);
      let v = 0;
      for (let i = 0; i < NL; i++) {
        const y0 = (i + 0.5) * H0;
        for (let r = 0; r < R_RINGS; r++) {
          pathAt(r / NS, po);
          for (let j = 0; j < NPR; j++, v++) {
            const lx = PROF.px[j] * HW0;
            pos[v * 3] = po.x + po.nx * lx; pos[v * 3 + 1] = y0 + PROF.py[j] * H0 * 0.5; pos[v * 3 + 2] = po.z + po.nz * lx;
            nrm[v * 3] = po.nx * PROF.nx[j]; nrm[v * 3 + 1] = PROF.ny[j]; nrm[v * 3 + 2] = po.nz * PROF.nx[j];
            aPath[v * 4] = po.x; aPath[v * 4 + 1] = po.z; aPath[v * 4 + 2] = po.nx; aPath[v * 4 + 3] = po.nz;
            aProf[v * 4] = PROF.px[j]; aProf[v * 4 + 1] = PROF.py[j]; aProf[v * 4 + 2] = PROF.nx[j]; aProf[v * 4 + 3] = PROF.ny[j];
            aLay[v * 3] = i; aLay[v * 3 + 1] = po.flex; aLay[v * 3 + 2] = r;
            uv[v * 2] = (r / NS) * PLEN * UV_U; uv[v * 2 + 1] = PROF_V[j] + i * 0.137;
          }
        }
      }
      const idx = new Uint32Array(NL * IPL);
      let n = 0;
      for (let i = 0; i < NL; i++) for (let r = 0; r < NS; r++) for (let j = 0; j < NPR; j++) {
        const a = i * VPL + r * NPR + j, c = i * VPL + r * NPR + (j + 1) % NPR, b = a + NPR, d = c + NPR;
        idx[n++] = a; idx[n++] = c; idx[n++] = b;
        idx[n++] = b; idx[n++] = c; idx[n++] = d;
      }
      beadGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      beadGeo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      beadGeo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      beadGeo.setAttribute('aPath', new THREE.BufferAttribute(aPath, 4));
      beadGeo.setAttribute('aProf', new THREE.BufferAttribute(aProf, 4));
      beadGeo.setAttribute('aLay', new THREE.BufferAttribute(aLay, 3));
      const ta = new THREE.BufferAttribute(aTarr, 1);
      ta.setUsage(THREE.DynamicDrawUsage);
      beadGeo.setAttribute('aT', ta);
      beadGeo.setIndex(new THREE.BufferAttribute(idx, 1));
      beadGeo.setDrawRange(0, 0);
    }
    const bead = new THREE.Mesh(beadGeo, mBead);
    bead.customDepthMaterial = mBeadDepth;
    bead.castShadow = true; bead.receiveShadow = true; bead.frustumCulled = false;
    work.add(bead);

    // rounded ends of the bead being laid (start at the seam, end under the nozzle)
    const capGeo = geo(new THREE.BufferGeometry());
    {
      const PH = [0, 0.5, 0.95, 1.3, Math.PI / 2], nr = PH.length;
      const pos = [], nrm = [], aPY = [], uv = [], idx = [];
      for (let r = 0; r < nr; r++) {
        const ph = PH[r], c = Math.cos(ph), s = Math.sin(ph);
        for (let j = 0; j < NPR; j++) {
          pos.push(s, PROF.py[j] * c, PROF.px[j] * c);
          const nx = s, ny = PROF.ny[j] * c, nz = PROF.nx[j] * c, l = Math.hypot(nx, ny, nz) || 1;
          nrm.push(nx / l, ny / l, nz / l);
          aPY.push(PROF.py[j]); uv.push(s * 0.1, PROF_V[j]);
        }
      }
      for (let r = 0; r < nr - 1; r++) for (let j = 0; j < NPR; j++) {
        const a = r * NPR + j, c = r * NPR + (j + 1) % NPR, b = a + NPR, d = c + NPR;
        idx.push(a, b, c, b, d, c);
      }
      capGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      capGeo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      capGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      capGeo.setAttribute('aPY', new THREE.Float32BufferAttribute(aPY, 1));
      capGeo.setIndex(idx);
      orientIndex(capGeo);
    }
    const capStartGeo = geo(capGeo.clone());
    capGeo.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(capGeo.attributes.position.count).fill(1e6), 1));
    capStartGeo.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(capGeo.attributes.position.count).fill(1e6), 1));
    const capEnd = new THREE.Mesh(capGeo, mSoft);
    const capStart = new THREE.Mesh(capStartGeo, mSoft);
    for (const m of [capEnd, capStart]) { m.castShadow = true; m.receiveShadow = true; m.visible = false; work.add(m); }

    // crumbs knocked off the broken wall
    const clodGeo = geo(new THREE.IcosahedronGeometry(1, 0));
    clodGeo.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(clodGeo.attributes.position.count).fill(-1e5), 1));
    clodGeo.setAttribute('aPY', new THREE.BufferAttribute(new Float32Array(clodGeo.attributes.position.count), 1));
    const clods = keep(new THREE.InstancedMesh(clodGeo, mSoft, MAXC));
    clods.count = 0; clods.castShadow = true; clods.receiveShadow = true; clods.frustumCulled = false;
    work.add(clods);

    const duPos = new Float32Array(MAXD * 3), duA = new Float32Array(MAXD), duSize = new Float32Array(MAXD);
    const dustGeo = geo(new THREE.BufferGeometry());
    {
      const mk = (a, n) => { const b = new THREE.BufferAttribute(a, n); b.setUsage(THREE.DynamicDrawUsage); return b; };
      dustGeo.setAttribute('position', mk(duPos, 3));
      dustGeo.setAttribute('aA', mk(duA, 1));
      dustGeo.setAttribute('aSize', mk(duSize, 1));
      dustGeo.setDrawRange(0, 0);
    }
    const dc = mix(P.conc, P.ink, 0.15);
    const dustMat = keep(new THREE.ShaderMaterial({
      uniforms: { uTex: { value: glowTex }, uScale: { value: 300 }, uCol: { value: new THREE.Vector3(dc[0] / 255, dc[1] / 255, dc[2] / 255) } },
      vertexShader: DUST_VERT, fragmentShader: DUST_FRAG,
      transparent: true, depthWrite: false,
    }));
    const dust = new THREE.Points(dustGeo, dustMat);
    dust.frustumCulled = false; dust.renderOrder = 3;
    work.add(dust);

    /* gantry */
    // a large frame: the camera sits inside it, so only the bridge and one far post show
    const GX = 3.0, GZ = 2.6, GY = 1.62;
    const rig = new THREE.Group();
    scene.add(rig);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(0.085, GY + BED.t, 0.085, mMetal, sx * GX, (GY - BED.t) / 2, sz * GZ, rig);
        box(0.2, 0.025, 0.2, mDark, sx * GX, 0.0125 - BED.t, sz * GZ, rig, false);
      }
      box(0.09, 0.11, 2 * GZ + 0.2, mMetal, sx * GX, GY + 0.055, 0, rig);
      box(0.03, 0.02, 2 * GZ + 0.1, mSteel, sx * GX, GY + 0.12, 0, rig, false);
    }
    const bridge = new THREE.Group();
    rig.add(bridge);
    box(2 * GX + 0.16, 0.16, 0.18, mMetal, 0, GY + 0.21, 0, bridge);
    box(2 * GX + 0.1, 0.02, 0.02, mSteel, 0, GY + 0.21, 0.098, bridge, false);
    for (const sx of [-1, 1]) box(0.16, 0.12, 0.26, mDark, sx * GX, GY + 0.19, 0, bridge);
    const carriage = new THREE.Group();
    bridge.add(carriage);
    box(0.24, 0.24, 0.1, mDark, 0, GY + 0.19, 0.12, carriage);
    box(0.13, 0.02, 0.004, mAcc, -0.02, GY + 0.12, 0.172, carriage, false);
    const led = new THREE.Mesh(geo(new THREE.SphereGeometry(0.014, 12, 8)), mLed);
    led.position.set(0.08, GY + 0.26, 0.172);
    carriage.add(led);
    // nozzle head: hopper, taper, tip, a mast that slides through the carriage, and the feed hose
    const head = new THREE.Group();
    scene.add(head);
    box(0.06, 1.6, 0.06, mSteel, 0, 0.32 + 0.8, 0, head);
    box(0.15, 0.13, 0.15, mDark, 0, 0.215, 0, head);
    box(0.155, 0.018, 0.155, mAcc, 0, 0.17, 0, head, false);
    {
      const cone = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.06, 0.03, 0.13, 24)), mSteel);
      cone.position.y = 0.085; cone.castShadow = true; head.add(cone);
      const tip = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.032, 0.032, 0.02, 24)), mDark);
      tip.position.y = 0.012; head.add(tip);
      const ring = new THREE.Mesh(geo(new THREE.TorusGeometry(0.066, 0.006, 8, 48)), mRing);
      ring.rotation.x = Math.PI / 2; ring.position.y = 0.146; head.add(ring);
      const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0.0, 0.28, -0.06), new THREE.Vector3(0.0, 0.42, -0.14), new THREE.Vector3(0.02, 0.7, -0.2),
        new THREE.Vector3(0.05, 1.1, -0.22), new THREE.Vector3(0.08, 1.7, -0.2),
      ]);
      const hose = new THREE.Mesh(geo(new THREE.TubeGeometry(curve, 40, 0.028, 10, false)), mHose);
      hose.castShadow = true; head.add(hose);
    }
    const stream = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.017, 0.017, 1, 12, 1, true)), mStream);
    stream.geometry.translate(0, -0.5, 0);
    head.add(stream);

    // fixed bounds of what must stay in frame
    const BOUNDS = [];
    for (const x of [-PA - 0.08, PA + 0.1]) for (const y of [0, NL * H0 + 0.1]) for (const z of [-PB - 0.06, PB + 0.12]) BOUNDS.push(new THREE.Vector3(x, y, z));

    // photographed workshop (Poly Haven, CC0): lights the scene and, projected onto a ground
    // plane, becomes the floor and surroundings the printer stands in
    const hdrBuf = fetch(PR + 'hdri-university-workshop-1k.hdr')
      .then((res) => (res.ok ? res.arrayBuffer() : null)).catch(() => null);
    const hdrData = hdrBuf.then((b) => (b ? decodeHdrOffThread(b) : null));

    S = { scene, camera, key, warm, U, work, bead, beadGeo, capEnd, capStart, mSoft, clods, hdr: null, sky: null,
      uploads, texDecoded: Promise.all(decodes), hdrBuf, hdrData,
      dust, dustGeo, dustMat, duPos, duA, duSize,
      bridge, carriage, head, stream, mStream, mLed, aoMat, BOUNDS, disposables, env: null,
      ledAcc: C3(P.acc), ledRed: C3(P.danger) };
  }

  // Make every triangle face the way its vertex normals point.
  function orientIndex(g) {
    const p = g.attributes.position.array, n = g.attributes.normal.array, ix = g.index.array;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
      const sx = n[a] + n[b] + n[c], sy = n[a + 1] + n[b + 1] + n[c + 1], sz = n[a + 2] + n[b + 2] + n[c + 2];
      if (fx * sx + fy * sy + fz * sz < 0) { const tmp = ix[t + 1]; ix[t + 1] = ix[t + 2]; ix[t + 2] = tmp; }
    }
  }

  /* ── renderer lifecycle (GPU budget) ───────────────── */
  let renderer = null, canvas = null, raf = 0, last = 0, losses = 0;
  let onScreen = false, near = false, docVisible = !document.hidden;

  /* ── post-processing pipeline (exists only with a renderer) ── */
  // Quality tiers: desktop-size cards get MSAA x4, 12-sample AO and depth of field; small cards
  // and phones get MSAA x2, 8-sample AO, no depth of field and a smaller shadow map.
  let post = null, tier = null, texReady = 0;
  const tierFor = (w) => (CAP ? { name: 'cap', msaa: 4, ao: 16, dof: true, shadow: 4096, dprMax: CAP.dpr || 2 } : w >= 480
    ? { name: 'full', msaa: 4, ao: 12, dof: true, shadow: 2048, dprMax: 2 }
    : { name: 'lite', msaa: 2, ao: 8, dof: false, shadow: 1024, dprMax: 1.5 });
  const focusV = new THREE.Vector3();
  let focusZ = 6;
  function makePost() {
    const p = {};
    const depth = new THREE.DepthTexture(1, 1);
    depth.type = THREE.UnsignedIntType;
    p.scene = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: tier.msaa, depthTexture: depth });
    p.ao = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    p.aoBlur = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    p.comp = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    const shared = { tDepth: { value: depth }, uInvProj: { value: new THREE.Matrix4() } };
    p.aoMat = new THREE.ShaderMaterial({
      defines: { SAMPLES: tier.ao },
      uniforms: { ...shared, uProj: { value: new THREE.Matrix4() }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 0.085 }, uIntensity: { value: 1.25 } },
      vertexShader: FSQ_VERT, fragmentShader: AO_FRAG, depthTest: false, depthWrite: false,
    });
    p.blurMat = new THREE.ShaderMaterial({
      uniforms: { ...shared, tAO: { value: p.ao.texture }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: FSQ_VERT, fragmentShader: AO_BLUR_FRAG, depthTest: false, depthWrite: false,
    });
    p.compMat = new THREE.ShaderMaterial({
      uniforms: {
        ...shared, tScene: { value: p.scene.texture }, tAO: { value: p.aoBlur.texture }, uTexel: { value: new THREE.Vector2() },
        uAO: { value: 0.82 }, uDof: { value: tier.dof ? 1 : 0 }, uFocus: { value: 6 }, uDofK: { value: 40 }, uMaxCoc: { value: 3.2 },
      },
      vertexShader: FSQ_VERT, fragmentShader: COMP_FRAG, depthTest: false, depthWrite: false,
    });
    p.finalMat = new THREE.RawShaderMaterial({
      defines: { AGX_TONE_MAPPING: '', SRGB_TRANSFER: '' },
      uniforms: { tDiffuse: { value: p.comp.texture }, toneMappingExposure: { value: 0.95 }, uRes: { value: new THREE.Vector2() }, uTime: { value: 0 }, uVignette: { value: 0.46 }, uGrain: { value: CAP ? 0 : 0.028 } },
      vertexShader: FINAL_VERT, fragmentShader: FINAL_FRAG, depthTest: false, depthWrite: false,
    });
    p.bloom = new X.UnrealBloomPass(new THREE.Vector2(256, 256), 0.3, 0.4, 6.0);
    p.quad = new X.FullScreenQuad(null);
    post = p;
  }
  function sizePost(w, h) {
    const p = post;
    if (!p) return;
    const aw = Math.max(1, Math.ceil(w / 2)), ah = Math.max(1, Math.ceil(h / 2));
    p.scene.setSize(w, h);
    p.comp.setSize(w, h);
    p.ao.setSize(aw, ah);
    p.aoBlur.setSize(aw, ah);
    p.aoMat.uniforms.uTexel.value.set(1 / w, 1 / h);
    p.blurMat.uniforms.uTexel.value.set(1 / aw, 1 / ah);
    p.compMat.uniforms.uTexel.value.set(1 / w, 1 / h);
    p.compMat.uniforms.uDofK.value = 40 * (h / 560);
    p.finalMat.uniforms.uRes.value.set(w, h);
    p.bloom.setSize(w, h);
  }
  function disposePost() {
    const p = post;
    if (!p) return;
    post = null;
    [p.scene, p.ao, p.aoBlur, p.comp, p.aoMat, p.blurMat, p.compMat, p.finalMat, p.bloom, p.quad].forEach((o) => { try { o.dispose(); } catch (e) { /* ignore */ } });
    if (p.scene.depthTexture) p.scene.depthTexture.dispose();
  }
  // stage (setup only): 1 = scene, AO and composite; 2 = bloom and grade; default both
  function renderPost(stage = 0) {
    const r = renderer, p = post, cam = S.camera;
    if (stage === 2) {
      p.bloom.render(r, null, p.comp, 0, false);
      p.quad.material = p.finalMat; r.setRenderTarget(null); p.quad.render(r);
      return;
    }
    r.setRenderTarget(p.scene);
    r.render(S.scene, cam);
    p.aoMat.uniforms.uProj.value.copy(cam.projectionMatrix);
    p.aoMat.uniforms.uInvProj.value.copy(cam.projectionMatrixInverse);
    // focus: between the front of the wall and the nozzle, eased
    focusV.set(nozX * 0.5, Math.min(0.5, nozH * H0 * 0.6), (nozZ + PB) * 0.5).applyMatrix4(cam.matrixWorldInverse);
    focusZ += (Math.max(1, -focusV.z) - focusZ) * 0.08;
    p.compMat.uniforms.uFocus.value = focusZ;
    p.finalMat.uniforms.uTime.value = clock;
    p.quad.material = p.aoMat; r.setRenderTarget(p.ao); p.quad.render(r);
    p.quad.material = p.blurMat; r.setRenderTarget(p.aoBlur); p.quad.render(r);
    p.quad.material = p.compMat; r.setRenderTarget(p.comp); p.quad.render(r);
    if (stage === 1) { r.setRenderTarget(null); return; }
    p.bloom.render(r, null, p.comp, 0, false);
    p.quad.material = p.finalMat; r.setRenderTarget(null); p.quad.render(r);
  }

  // Setup runs in chunks (each well under ~40 ms), one figure at a time through the shared
  // scheduler, both the first time and after a GPU release: CPU scene, context, decoded
  // textures, HDR parse, grounded backdrop, PMREM, post targets, asynchronous shader compiles,
  // one texture upload per chunk, a shadow warm-up, then the first visible frame.
  let building = false, buildGen = 0;
  const chunk = (name, fn) => fn();                   // one synchronous step (names document them)

  function newContext() {
    const cv = document.createElement('canvas');
    const r = new THREE.WebGLRenderer({ canvas: cv, antialias: false, powerPreference: 'high-performance' });
    if (!r.getContext()) throw new Error('no WebGL context');
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.AgXToneMapping;      // applied in the final pass; scene renders to linear HDR
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.localClippingEnabled = true;
    cv.className = 'fx3d-stage';
    cv.setAttribute('aria-hidden', 'true');
    cv.dataset.engine = 'three.js r' + THREE.REVISION;
    return r;
  }

  function hdrTexture(d, buf, small, mip) {
    // decoded in the worker; HDRLoader on the main thread only if that failed
    const t = d ? (small ? new THREE.DataTexture(d.small, d.w2, d.h2, THREE.RGBAFormat, THREE.HalfFloatType)
      : new THREE.DataTexture(d.data, d.w, d.h, THREE.RGBAFormat, THREE.HalfFloatType)) : new X.HDRLoader().createDataTexture(buf);
    t.colorSpace = THREE.LinearSRGBColorSpace;
    t.needsUpdate = true;
    t.mapping = THREE.EquirectangularReflectionMapping;
    // The sky is seen minified (the far floor): without mipmaps its fine lines alias into horizontal
    // stripes at some card sizes. Half-float mipmaps need a renderable half-float format.
    t.generateMipmaps = !!mip;
    t.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
    t.flipY = true;
    S.disposables.push(t);
    return t;
  }

  function makeSky() {
    const sky = new X.GroundedSkybox(S.hdr, SKY_H, 26, 64);
    sky.material.fog = false;
    sky.material.depthWrite = true;
    sky.material.color.setScalar(SKY_K);
    sky.position.y = SKY_H - BED_T;
    sky.rotation.y = SKY_ROT;
    S.disposables.push(sky.geometry, sky.material);
    S.scene.add(sky);
    S.sky = sky;
  }

  // Post-processing programs, compiled without blocking (each material on a quad, with a render
  // target bound so the program matches the one used later).
  async function compilePost(r) {
    const p = post, cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), g = new THREE.PlaneGeometry(2, 2);
    const groups = [[p.aoMat, p.blurMat, p.compMat], [p.bloom.materialHighPassFilter, p.bloom.compositeMaterial, p.bloom.blendMaterial], p.bloom.separableBlurMaterials];
    for (const mats of groups) {
      const sc = new THREE.Scene();
      mats.forEach((m) => sc.add(new THREE.Mesh(g, m)));
      r.setRenderTarget(p.comp);
      await r.compileAsync(sc, cam);
      r.setRenderTarget(null);
      await yieldToMain();
    }
    const sc = new THREE.Scene();
    sc.add(new THREE.Mesh(g, p.finalMat));
    await r.compileAsync(sc, cam);
    g.dispose();
  }

  async function buildRenderer(alive) {
    if (!S) { chunk('scene', buildScene); await yieldToMain(); if (!alive()) return null; }
    const r = chunk('context', newContext);
    const bail = () => { try { disposePost(); if (S.env) { S.env.dispose(); S.env = null; } r.dispose(); r.forceContextLoss(); } catch (e) { /* ignore */ } return null; };
    await yieldToMain();
    if (!alive()) return bail();
    await S.texDecoded;                                 // decoded off the main thread
    if (!S.hdr) {
      const buf = await S.hdrBuf, d = await S.hdrData;
      if (!alive()) return bail();
      if (buf) {
        const mip = !!d && (r.extensions.has('EXT_color_buffer_float') || r.extensions.has('EXT_color_buffer_half_float'));
        chunk('hdr', () => { S.hdr = hdrTexture(d, buf, false, mip); S.hdrEnv = d ? hdrTexture(d, buf, true) : S.hdr; });
        await yieldToMain();
      }
    }
    if (S.hdr && !S.sky) { chunk('skybox', makeSky); await yieldToMain(); }
    if (!alive()) return bail();
    // PMREM compiles its own shaders and creates their pipelines on first use: do that on a tiny
    // dummy map first, one step per chunk, then prefilter the real one
    if (S.hdr) {
      const pm = new THREE.PMREMGenerator(r);
      chunk('pmrem-compile', () => pm.compileEquirectangularShader());
      await yieldToMain();
      chunk('pmrem-warm', () => {
        const d = new THREE.DataTexture(new Uint16Array(16 * 8 * 4), 16, 8, THREE.RGBAFormat, THREE.HalfFloatType);
        d.mapping = THREE.EquirectangularReflectionMapping;
        d.needsUpdate = true;
        pm.fromEquirectangular(d).dispose();
        d.dispose();
      });
      await yieldToMain();
      chunk('pmrem', () => applyEnv(r, pm));
      pm.dispose();
    } else chunk('pmrem', () => applyEnv(r));
    await yieldToMain();
    if (!alive()) return bail();
    chunk('post', () => { tier = tierFor(el.clientWidth || 600); makePost(); });
    await yieldToMain();
    // scene programs (hidden-until-needed objects included), then the post passes
    const hidden = [S.capEnd, S.capStart, S.stream, S.dust].filter((o) => !o.visible);
    hidden.forEach((o) => { o.visible = true; });
    r.setRenderTarget(post.scene);
    await r.compileAsync(S.scene, S.camera);
    r.setRenderTarget(null);
    hidden.forEach((o) => { o.visible = false; });
    if (!alive()) return bail();
    await compilePost(r);
    if (!alive()) return bail();
    for (const t of S.uploads) {
      if (!t.image) continue;
      chunk('upload', () => r.initTexture(t));
      await yieldToMain();
      if (!alive()) return bail();
    }
    // The GPU pipeline for each program is created at its first draw (on macOS not at compile),
    // and depth programs on the first shadow pass: draw a few materials per chunk, off screen.
    const orig = new Map();
    S.scene.traverse((o) => orig.set(o, o.visible));
    hidden.forEach((o) => { o.visible = true; });
    const items = [];
    S.scene.traverseVisible((o) => { if (o.isMesh || o.isPoints || o.isLine) items.push(o); });
    const byMat = new Map();
    for (const o of items) {
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      const k = m.uuid + (o.isInstancedMesh ? 'i' : '');
      if (!byMat.has(k)) byMat.set(k, []);
      byMat.get(k).push(o);
    }
    const groups = [...byMat.values()];
    for (const g of groups) {
      const set = new Set(g);
      chunk('warm', () => {
        items.forEach((o) => { o.visible = set.has(o); });
        r.setRenderTarget(post.scene);
        r.render(S.scene, S.camera);
        r.setRenderTarget(null);
        items.forEach((o) => { o.visible = true; });
      });
      await yieldToMain();
      if (!alive()) { orig.forEach((v, o) => { o.visible = v; }); return bail(); }
    }
    orig.forEach((v, o) => { o.visible = v; });
    const pb = post.bloom, warmPost = [post.aoMat, post.blurMat, post.compMat, pb.materialHighPassFilter, ...pb.separableBlurMaterials,
      pb.compositeMaterial, pb.blendMaterial].map((m) => [m]);
    const scratch = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, depthBuffer: false });   // sampled by none of them
    for (const mats of warmPost) {
      chunk('warm-post', () => {
        for (const m of mats) { post.quad.material = m; r.setRenderTarget(scratch); post.quad.render(r); }
        r.setRenderTarget(null);
      });
      await yieldToMain();
      if (!alive()) { scratch.dispose(); return bail(); }
    }
    scratch.dispose();
    chunk('warm-post', () => { post.quad.material = post.finalMat; r.setRenderTarget(null); post.quad.render(r); });
    await yieldToMain();
    if (!alive()) return bail();
    // first full-size passes (render-target allocation), still off screen
    const withR = (fn) => { renderer = r; try { fn(); } finally { renderer = null; } };
    chunk('size', () => withR(() => layout()));
    await yieldToMain();
    if (!alive()) return bail();
    chunk('pass-scene', () => withR(() => { syncScene(); r.setRenderTarget(post.scene); r.render(S.scene, S.camera); r.setRenderTarget(null); }));
    await yieldToMain();
    if (!alive()) return bail();
    chunk('pass-ao', () => withR(() => renderPost(1)));
    await yieldToMain();
    if (!alive()) return bail();
    chunk('pass-bloom', () => withR(() => renderPost(2)));
    await yieldToMain();
    if (!alive()) return bail();
    return r;
  }

  async function ensureRenderer() {
    if (renderer || building || dead) return;
    building = true;
    const gen = ++buildGen;
    const alive = () => !dead && gen === buildGen && near;
    const done = await slot(el);
    try {
      if (!alive()) return;
      const r = await buildRenderer(alive);
      if (!r) return;
      chunk('first-frame', () => {
        renderer = r;
        canvas = r.domElement;
        canvas.addEventListener('webglcontextlost', onLost, false);
        canvas.addEventListener('click', restart);
        if (VID) canvas.classList.add('fx-live');      // hidden over the video until reveal()
        el.insertBefore(canvas, VID ? window.FXVideo.video(el).nextSibling : poster.nextSibling);
        layout();
        tDirtyAll = true;
        if (rm) renderStill(); else renderNow();
        if (VID && wantLive) reveal();
        if (CAP) el.dataset.capLive = '1';
      });
    } catch (err) {
      console.warn('[print3d-pr] WebGL figure failed; showing the 2D figure.', err);
      setTimeout(() => fallback(el), 0);
    } finally {
      building = false;
      done();
    }
    sync();
  }

  // Copy the current frame into the poster (same task as the render, so the buffer is intact).
  function snapshot() {
    if (!renderer || !W) return;
    try {
      renderNow();
      poster.width = canvas.width; poster.height = canvas.height;
      poster.getContext('2d').drawImage(canvas, 0, 0);
    } catch (err) { /* keep the previous still */ }
  }

  function releaseRenderer(keepStill) {
    if (!renderer) return;
    if (keepStill && !VID) snapshot();
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    const r = renderer, cv = canvas;
    renderer = null; canvas = null;
    cv.removeEventListener('webglcontextlost', onLost, false);
    cv.removeEventListener('click', restart);
    try {
      if (S.key.shadow.map) { S.key.shadow.map.dispose(); S.key.shadow.map = null; }
      disposePost();
      if (S.env) { S.env.dispose(); S.env = null; S.scene.environment = null; S.scene.background = null; }
      r.dispose();
      r.forceContextLoss();
    } catch (err) { /* ignore */ }
    cv.remove();
    if (VID) {                                    // back to the video until the next touch
      revealed = false; wantLive = false; warm = false;
      gauge.style.visibility = 'hidden';
      window.FXVideo.unreveal(el);
    }
  }

  function onLost(e) {
    e.preventDefault();
    // The browser took the context (memory pressure, too many contexts): keep the still and try
    // again once the card is near and visible. After repeated losses, use the 2D figure.
    losses++;
    console.warn('[print3d-pr] WebGL context lost.');
    releaseRenderer(false);
    if (losses > 2) { setTimeout(() => fallback(el), 0); return; }
    setTimeout(() => { if (!dead && near && docVisible && !VID) ensureRenderer(); }, 800);
  }

  // Image-based light, prefiltered through PMREM: the photographed workshop once its HDR has
  // loaded, a procedural stand-in until then.
  function applyEnv(r, gen) {
    if (S.env) { S.env.dispose(); S.env = null; }
    if (S.hdr) {
      const pm = gen || new THREE.PMREMGenerator(r);
      S.env = pm.fromEquirectangular(S.hdrEnv || S.hdr).texture;   // half-size copy: same light, a quarter of the work
      if (!gen) pm.dispose();
      S.scene.environment = S.env;
      S.scene.environmentIntensity = ENV_K;
      S.scene.environmentRotation.set(0, SKY_ROT, 0);
      S.scene.background = null;
    } else {
      S.env = X.createWorkshopEnvironment(THREE, r);
      S.scene.environment = S.env;
      S.scene.environmentIntensity = 0.5;
      S.scene.background = S.env;
      S.scene.backgroundBlurriness = 0.5;
      S.scene.backgroundIntensity = 0.3;
    }
  }

  /* ── layout ────────────────────────────────────────── */
  function placeCamera() {
    const az = 0.56 + parX * 0.07, elv = 0.37 - parY * 0.035, dist = 6.2;
    const cam = S.camera, T = TARGET, t = clock, hm = rm ? 0 : 1;
    const sx = (rm ? 0 : shk * Math.sin(clock * 71)) + hm * 0.0045 * (Math.sin(t * 1.31) + 0.6 * Math.sin(t * 2.73 + 1.1));
    const sy = (rm ? 0 : shk * Math.cos(clock * 53) * 0.7) + hm * 0.0035 * (Math.sin(t * 1.73 + 2.0) + 0.5 * Math.sin(t * 3.11 + 0.4));
    cam.position.set(T.x + dist * Math.cos(elv) * Math.sin(az) + sx, T.y + dist * Math.sin(elv) + sy, T.z + dist * Math.cos(elv) * Math.cos(az));
    cam.lookAt(T.x + sx * 0.5 + hm * 0.0015 * Math.sin(t * 0.9), T.y + sy * 0.5, T.z);
    cam.updateMatrixWorld();
  }

  function frameCamera() {
    const cam = S.camera;
    cam.aspect = W / H;
    cam.clearViewOffset();
    const px0 = parX, py0 = parY, sk = shk;
    parX = 0; parY = 0; shk = 0;
    placeCamera();
    parX = px0; parY = py0; shk = sk;
    cam.updateProjectionMatrix();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of S.BOUNDS) {
      tmpV.copy(p).project(cam);
      const sx = (tmpV.x * 0.5 + 0.5) * W, sy = (0.5 - tmpV.y * 0.5) * H;
      if (sx < x0) x0 = sx; if (sx > x1) x1 = sx; if (sy < y0) y0 = sy; if (sy > y1) y1 = sy;
    }
    const rx0 = 8, rx1 = colX - 8, ry0 = hintB + 4, ry1 = uiTop - 4;
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    cam.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    cam.updateProjectionMatrix();
  }

  function layout() {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return false;
    W = w; H = h;
    small = W < 560;
    narrow = W < 400;
    const nt = tierFor(W);
    if (renderer && tier && nt.name !== tier.name) { tier = nt; disposePost(); makePost(); }
    if (!tier) tier = nt;
    dpr = Math.min(tier.dprMax, window.devicePixelRatio || 1);
    lab.style.display = narrow ? 'none' : '';
    hint.style.display = W < 280 ? 'none' : '';
    hintB = W < 280 ? 8 : 34;
    uiTop = H - ((ui.offsetHeight || 40) + 12);
    colW = Math.round(clamp(W * 0.15, 44, 92));
    colX = W - colW - (small ? 12 : 18);
    gX = colX - 10; gW = colW + 22;
    gdpr = Math.min(2, window.devicePixelRatio || 1);
    const gw = Math.max(1, Math.round(gW * gdpr)), gh = Math.max(1, Math.round(H * gdpr));
    if (gauge.width !== gw || gauge.height !== gh) { gauge.width = gw; gauge.height = gh; }
    Object.assign(gauge.style, { left: gX + 'px', top: '0px', width: gW + 'px', height: H + 'px' });
    if (S) {
      if (renderer) {
        renderer.setPixelRatio(dpr);
        renderer.setSize(W, H, false);
        sizePost(Math.round(W * dpr), Math.round(H * dpr));
        const ms = tier.shadow;
        if (S.key.shadow.mapSize.x !== ms) {
          S.key.shadow.mapSize.set(ms, ms);
          if (S.key.shadow.map) { S.key.shadow.map.dispose(); S.key.shadow.map = null; }
        }
      }
      frameCamera();
    }
    return true;
  }

  /* ── scene update from the state ───────────────────── */
  const _e = new THREE.Euler(), _q2 = new THREE.Quaternion(), _m4 = new THREE.Matrix4(), _p3 = new THREE.Vector3(), _s3 = new THREE.Vector3();
  function syncScene() {
    const U = S.U;
    U.uNow.value = now;
    const n = beadLayers();
    computeStack(n);
    for (let i = 0; i < NL; i++) {
      U.uL.value[i].set(zc[i], hh[i], hwL[i], lean[i]);
      U.uM.value[i].set(bow[i], pulse[i], danger[i], crack[i]);
    }
    U.uLeanDir.value.set(leanX, leanZ);
    U.uBowDir.value.set(0, 1, bowDirMix);
    // bead draw range: full layers plus the partial top one, whose leading ring follows the nozzle
    const topI = n - 1;
    const prt = topI >= 0 ? pr[topI] : 0;
    let count = 0, partial = false;
    if (n > 0) {
      if (prt >= 1) count = n * IPL;
      else if (prt <= 0) count = topI * IPL;
      else {
        const fr = Math.floor(prt * NS);
        count = topI * IPL + Math.min(NS, fr + 1) * NPR * 6;
        partial = true;
        pathAt(prt, po);
        U.uHead.value.set(topI, fr, 0, 0);
        U.uHeadP.value.set(po.x, po.z, po.nx, po.nz);
      }
    }
    if (!partial) U.uHead.value.set(-10, 0, 0, 0);
    S.beadGeo.setDrawRange(0, count);
    const at = S.beadGeo.attributes.aT;
    if (tDirtyAll) { at.clearUpdateRanges(); at.needsUpdate = true; tDirtyAll = false; tDirtyLo = Infinity; tDirtyHi = -1; }
    else if (tDirtyHi > tDirtyLo) { at.clearUpdateRanges(); at.addUpdateRange(tDirtyLo, tDirtyHi - tDirtyLo); at.needsUpdate = true; tDirtyLo = Infinity; tDirtyHi = -1; }

    // rounded ends of the partial layer
    if (partial) {
      const i = topI, capL = HW0 * 0.95;
      const place = (m, uu, dir, t) => {
        pathAt(uu, po);
        const hw = HW0 + Math.max(0, hwL[i] - HW0) * (0.55 + 0.9 * po.flex);
        const off = bow[i] * po.flex * lerp(1, Math.max(po.nz, 0), bowDirMix);
        m.position.set(po.x + po.nx * off + leanX * lean[i], zc[i], po.z + po.nz * off + leanZ * lean[i]);
        m.rotation.set(0, Math.atan2(-po.tz * dir, po.tx * dir), 0);
        m.scale.set(capL, hh[i], hw);
        m.visible = true;
        const a = m.geometry.attributes.aT;
        if (a.array[0] !== t) { a.array.fill(t); a.needsUpdate = true; }
      };
      place(S.capEnd, prt, 1, mode === PRINT ? 1e6 : tStop);
      place(S.capStart, 0, -1, aTarr[i * VPL]);
    } else { S.capEnd.visible = false; S.capStart.visible = false; }

    // pieces of a buckled wall, and crumbs
    for (const pc of pieces) {
      if (!pc.mesh) {
        const m = new THREE.Mesh(pc.geo, S.mSoft);
        m.castShadow = true; m.receiveShadow = true;
        S.work.add(m);
        pc.mesh = m;
      }
      pc.mesh.position.copy(pc.pos);
      pc.mesh.quaternion.copy(pc.quat);
    }
    let ci = 0;
    for (let i = 0; i < MAXC; i++) {
      if (!cOn[i]) continue;
      const o = i * 3;
      _q2.setFromEuler(_e.set(cR[o], cR[o + 1], cR[o + 2]));
      _m4.compose(_p3.set(cP[o], cP[o + 1], cP[o + 2]), _q2, _s3.set(cS[o], cS[o + 1], cS[o + 2]));
      S.clods.setMatrixAt(ci++, _m4);
    }
    S.clods.count = ci;
    if (ci) S.clods.instanceMatrix.needsUpdate = true;

    S.work.position.y = -sinkY;
    S.aoMat.opacity = 0.75 * Math.min(1, Math.max(0, n - 1 + prt) / 3) * (1 - sstep(0, 0.5, sinkY / Math.max(0.01, clearTop)));

    // the rig follows the nozzle (the carriage sits on the front face of the bridge)
    const tipY = nozH * H0 + NOZ_GAP;
    S.bridge.position.z = nozZ - 0.12;
    S.carriage.position.x = nozX;
    S.head.position.set(nozX, tipY, nozZ);
    let beadTop = tipY;
    if (mode === PRINT && nLaid > 0) beadTop = zc[k] + hh[k];
    S.stream.scale.set(1, Math.max(0.004, tipY - beadTop + 0.004), 1);
    S.stream.visible = extrA > 0.5;
    let ledA, red = false;
    if (mode === COLLAPSE) { red = true; ledA = 0.5 + 0.5 * Math.sin(clock * 22); }
    else if (mode === PRINT) ledA = 0.55 + 0.45 * Math.sin(clock * 5);
    else if (mode === DONE) ledA = 1;
    else ledA = 0.25;
    S.mLed.color.copy(red ? S.ledRed : S.ledAcc).multiplyScalar((0.25 + 0.95 * ledA) * 4);

    // the work light on the print head
    S.warm.position.set(nozX, tipY + 0.11, nozZ);
    S.warm.target.position.set(nozX, Math.max(0, beadTop - 0.06), nozZ);
    S.warm.intensity = 0.05 + 0.03 * extrA;

    placeCamera();
    S.dustMat.uniforms.uScale.value = (H * dpr) * 0.5 * S.camera.projectionMatrix.elements[5];
    let di = 0;
    for (let i = 0; i < MAXD; i++) {
      if (!dOn[i]) continue;
      const f = dAge[i] / dLife[i];
      S.duPos[di * 3] = dX[i]; S.duPos[di * 3 + 1] = dY[i]; S.duPos[di * 3 + 2] = dZ[i];
      S.duA[di] = 0.8 * Math.sin(Math.PI * Math.sqrt(f)) * (1 - f);
      S.duSize[di] = dS[i] * (1 + 2.2 * f);
      di++;
    }
    S.dust.visible = di > 0;
    if (di > 0) {
      S.dustGeo.setDrawRange(0, di);
      for (const nm of ['position', 'aA', 'aSize']) { const a = S.dustGeo.attributes[nm]; a.clearUpdateRanges(); a.addUpdateRange(0, di * a.itemSize); a.needsUpdate = true; }
    }
  }

  /* ── stress gauge overlay ──────────────────────────── */
  const mlut = [];
  for (let i = 0; i < 64; i++) {
    const uu = (i / 63) * 1.2;
    let c, a = 0.92;
    if (uu < 0.55) { c = P.muted; a = 0.55 + uu * 0.4; }
    else if (uu < 0.85) c = mix(P.muted, P.acc, sstep(0.55, 0.85, uu));
    else c = mix(P.acc, P.danger, sstep(0.85, 1.0, uu));
    mlut.push(css(c, a));
  }
  const projY = (x, y, z) => { tmpV.set(x, y, z).project(S.camera); return (0.5 - tmpV.y * 0.5) * H; };
  function drawGauge() {
    const g = gctx;
    g.setTransform(gdpr, 0, 0, gdpr, 0, 0);
    g.clearRect(0, 0, gW, H);
    if (!S) return;
    const n = gaugeLayers();
    const x0 = colX - gX, lim = x0 + colW * 0.8;
    const ax = PA + HW0, az = PB;
    const yGround = projY(ax, 0, az);
    const labelY = Math.max(hintB + 16, projY(ax, NL * H0, az) - 14);
    {
      const top = labelY - 36, bot = yGround + 10, gr = g.createLinearGradient(0, top, 0, bot);
      gr.addColorStop(0, 'rgba(6,9,12,0)'); gr.addColorStop(0.2, 'rgba(6,9,12,0.34)'); gr.addColorStop(0.85, 'rgba(6,9,12,0.34)'); gr.addColorStop(1, 'rgba(6,9,12,0)');
      g.fillStyle = gr;
      g.beginPath();
      if (g.roundRect) g.roundRect(x0 - 8, top, colW + 14, bot - top, 10); else g.rect(x0 - 8, top, colW + 14, bot - top);
      g.fill();
    }
    g.font = FONT;
    g.textBaseline = 'alphabetic';
    g.fillStyle = css(mix(P.muted, P.ink, 0.4));
    g.fillText('stress', x0, labelY);
    g.globalAlpha = mode === CLEAR ? 1 - sstep(0.35, 1, clearT / clearDur) : 1;
    g.lineCap = 'round';
    let um = 0;
    const fail = mode === COLLAPSE || (mode === CLEAR && clearFrom === COLLAPSE);
    for (let i = 0; i < n; i++) {
      const y = projY(ax, zc[i] - sinkY, az);
      const yb = projY(ax, zc[i] - hh[i] - sinkY, az), yt = projY(ax, zc[i] + hh[i] - sinkY, az);
      const bw = clamp((yb - yt) * 0.4, 1.5, 6);
      if (y + bw * 0.5 > yGround + 1) continue;
      g.lineWidth = bw;
      g.strokeStyle = css(P.ink, 0.07);
      g.beginPath(); g.moveTo(x0 + bw / 2, y); g.lineTo(x0 + colW - bw / 2, y); g.stroke();
      const uu = fail ? Math.max(u[i], i <= failF + 1 ? 1.05 : u[i]) : u[i];
      if (uu > um) um = uu;
      const len = Math.min(1.2, uu) * (lim - x0);
      if (len > bw * 0.5) {
        g.strokeStyle = mlut[clamp(Math.round((uu / 1.2) * 63), 0, 63)];
        g.beginPath(); g.moveTo(x0 + bw / 2, y); g.lineTo(x0 + Math.max(bw / 2, len), y); g.stroke();
      }
    }
    // limit line: the layer's strength; flushes red as the stress closes in
    const danger = sstep(0.82, 1, um);
    const pl = danger * (0.65 + 0.35 * Math.sin(clock * 12));
    g.lineCap = 'butt';
    g.lineWidth = 1;
    g.setLineDash([3, 4]);
    g.strokeStyle = danger > 0.01 ? css(mix(P.ink, P.danger, danger), 0.3 + 0.6 * pl) : css(P.ink, 0.3);
    g.beginPath(); g.moveTo(Math.round(lim) + 0.5, yGround); g.lineTo(Math.round(lim) + 0.5, labelY + 6); g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1;
    // badge: built, or collapsed
    let ok = true, ba = 0;
    if (mode === DONE) ba = sstep(1.3, 1.7, doneT);
    else if (mode === COLLAPSE) { ok = false; ba = sstep(0.15, 0.45, ct); }
    else if (mode === CLEAR && clearFrom !== PRINT) { ok = clearFrom === DONE; ba = 1 - sstep(0, 0.5, clearT / clearDur); }
    if (ba > 0.01) {
      const r = 7.5, x = lim, y = labelY - 22;
      g.globalAlpha = ba;
      g.fillStyle = css(ok ? P.acc : P.danger);
      g.beginPath(); g.arc(x, y, r * (0.85 + 0.15 * ba), 0, TAU); g.fill();
      g.beginPath();
      if (ok) { g.moveTo(x - 3.3, y + 0.2); g.lineTo(x - 0.9, y + 2.6); g.lineTo(x + 3.4, y - 2.5); }
      else { g.moveTo(x - 2.6, y - 2.6); g.lineTo(x + 2.6, y + 2.6); g.moveTo(x + 2.6, y - 2.6); g.lineTo(x - 2.6, y + 2.6); }
      g.strokeStyle = css(P.bg); g.lineWidth = 1.9; g.lineCap = 'round'; g.lineJoin = 'round';
      g.stroke();
      g.globalAlpha = 1;
    }
  }

  function renderNow() {
    if (!renderer || !W || dead) return;
    syncScene();
    if (post) renderPost(); else renderer.render(S.scene, S.camera);
    drawGauge();
  }

  // Reduced motion: a composed still. Run the model to a telling moment and draw it.
  function renderStill() {
    now = 0; clock = 0; seed = 41; extrA = 0;
    resetPrint();
    const dt = 1 / 60;
    for (let guard = 0; guard < 12000; guard++) {
      update(dt);
      if (mode === PRINT && k === NL - 1 && q >= 0.5) break;
      if (mode === COLLAPSE && ((ccMode === PLASTIC && phaseT > T_PL + 0.5) || (ccMode === BUCKLE && ccPhase === 2 && phaseT > 1.4))) break;
      if (mode === DONE || mode === CLEAR) break;
    }
    extrA = mode === PRINT ? 1 : 0;
    shk = 0;
    renderNow();
  }

  /* ── loop ──────────────────────────────────────────── */
  const running = () => !!renderer && !dead && onScreen && docVisible && !rm && W > 0 && (!VID || revealed);
  function frame(ts) {
    raf = 0;
    if (!running()) return;
    const dt = Math.min(0.05, Math.max(0, (ts - last) / 1000));
    last = ts;
    update(dt);
    renderNow();
    raf = requestAnimationFrame(frame);
  }
  function sync() {
    if (running() && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
    else if (!running() && raf) { cancelAnimationFrame(raf); raf = 0; }
  }

  /* ── input ─────────────────────────────────────────── */
  function restart() {
    if (rm) { renderStill(); return; }
    if (mode !== CLEAR) enterClear(0.55);
    if (!raf) renderNow();
  }
  on(btn, 'click', restart);
  on(range, 'input', () => {
    speed = clamp(+range.value || SPEED_DEF, SPEED_MIN, SPEED_MAX);
    showSpeed();
    if (rm) renderStill();
  });
  on(el, 'pointermove', (e) => {
    if (e.pointerType !== 'mouse' || !W) return;
    const r = el.getBoundingClientRect();
    parTX = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
    parTY = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
  });
  on(el, 'pointerleave', (e) => { if (e.pointerType === 'mouse') { parTX = 0; parTY = 0; } });

  /* ── lifecycle ─────────────────────────────────────── */
  const observers = [];
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    observers.forEach((o) => o.disconnect());
    cleanups.forEach((f) => f());
    releaseRenderer(false);
    clearPieces();
    if (S) S.disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    [poster, gauge, hint, ui].forEach((nd) => nd.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  showSpeed();
  // Open mid-print, so the first glimpse already shows a few layers and the glow-to-grey gradient.
  const preroll = () => { seed = 6; resetPrint(); if (!rm) for (let i = 0; i < 330; i++) update(1 / 60); };
  preroll();

  /* ── pre-rendered video and waking the live scene ──── */
  // The live scene starts on the frame the visitor was watching: the video is one default print
  // cycle rendered from preroll(), and the model is deterministic, so replay it to the same moment.
  function syncToVideo() {
    if (rm) return;
    const t = window.FXVideo.time(el);
    preroll();
    const n = Math.round(t * 60) + VIDEO_T0_STEPS;
    for (let i = 0; i < n; i++) update(1 / 60);
  }
  function reveal() {
    if (revealed || !canvas) return;
    revealed = true;
    // catch up on the time the build took, so the live scene picks up where the video is now
    const lag = Math.min(4, Math.max(0, (performance.now() - goAt) / 1000));
    for (let i = 0, n = Math.round(lag * 60); i < n; i++) update(1 / 60);
    gauge.style.visibility = '';
    window.FXVideo.reveal(el, canvas);
    if (rm) renderStill(); else renderNow();
    sync();
  }
  if (VID) {
    window.FXVideo.onWake(el, (kind) => {
      if (dead) return;
      if (kind === 'go') {
        if (!wantLive) { wantLive = true; goAt = performance.now(); syncToVideo(); }
        if (renderer && canvas) reveal(); else ensureRenderer();
      } else if (!renderer) { warm = true; ensureRenderer(); }
    });
  }
  if (CAP) {
    // one default print cycle, reset to reset, so the video loops on itself (plus a second that
    // tools/capture/encode.mjs dissolves into the start)
    seed = 6; resetPrint();
    let n = 0, left = false;
    for (; n < 30000; n++) { update(1 / 60); if (mode !== PRINT) left = true; else if (left) break; }
    window.__capInfo = { frames: n + 1 + 60, period: n + 1, crossfade: 1 };
    window.__capBegin = () => { preroll(); };
    preroll();
  }

  const ro = new ResizeObserver(() => {
    if (!layout() || !renderer) return;
    if (rm) renderStill();
    else if (!raf) renderNow();
  });
  ro.observe(el);
  observers.push(ro);

  // GPU budget: build the renderer within about one and a half viewports of the screen (so it
  // is ready before it shows), drop it and its context beyond about two and a half, and keep
  // the simulation and a still meanwhile.
  const ioNear = new IntersectionObserver((es) => {
    if (!es[es.length - 1].isIntersecting) return;
    near = true;
    if (!renderer && (!VID || wantLive || warm)) ensureRenderer();
  }, { rootMargin: '150% 0px' });
  const ioFar = new IntersectionObserver((es) => {
    if (es[es.length - 1].isIntersecting) return;
    near = false;
    releaseRenderer(true);
  }, { rootMargin: '250% 0px' });
  const ioVis = new IntersectionObserver((es) => {
    onScreen = es[es.length - 1].isIntersecting;
    sync();
  }, { rootMargin: '40px 0px' });
  ioNear.observe(el); ioFar.observe(el); ioVis.observe(el);
  observers.push(ioNear, ioFar, ioVis);
  on(document, 'visibilitychange', () => { docVisible = !document.hidden; sync(); });
  const onMotion = () => {
    rm = !!(reduceMQ && reduceMQ.matches);
    if (rm) renderStill();
    else { preroll(); renderNow(); }
    sync();
  };
  if (reduceMQ && reduceMQ.addEventListener) { reduceMQ.addEventListener('change', onMotion); cleanups.push(() => reduceMQ.removeEventListener('change', onMotion)); }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!dead && renderer && !raf) renderNow(); });
}
