/* AI for seismic performance, three.js edition, for the SSSM Lab site.
   An illustrative model, not a real place: a block of generic buildings shares one set of
   lognormal fragility curves, P(DS >= ds | PGA). Each building carries a fixed rank in (0, 1)
   and is drawn in damage state ds when P(DS >= ds) at the current intensity exceeds that rank,
   so the share of buildings in each colour is exactly what the curves read at the marker.
   Moving the slider re-colours the whole block at once; "Run earthquake" plays a synthetic
   ground motion whose running peak drives the same model. Buildings sway as damped single-
   degree-of-freedom oscillators whose period grows with height (drift exaggerated for display).
   GPU budget: the WebGL renderer exists only while the card is within about one viewport of the
   screen. Beyond about two viewports it is disposed and its context released, and a still of
   the last frame stands in until it is rebuilt. Falls back to the 2D canvas figure
   (assets/fx/fragility.js, window.FX2D.fragility) when three.js or WebGL is unavailable. */

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="fragility"]'));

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

const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  NODES.forEach((el) => { if (!el.dataset.fxMounted && !el.__fxFragility) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn('[fragility3d] three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let RoomEnvironment = null;
  try { ({ RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js')); } catch (err) { /* optional */ }
  for (const el of NODES) {
    if (el.dataset.fxMounted || el.__fxFragility) continue;   // the 2D figure (or a stale cached copy) got there first
    try { mount(el, THREE, RoomEnvironment); }
    catch (err) { console.warn('[fragility3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
  }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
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

/* ── the block (seeded, identical on every visit) ──── */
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
  // quadrants between the two main streets, for the ground drawing
  const quads = [];
  const mx = X.c[Math.floor(NX / 2) - 1] + LOT / 2 + MAIN / 2, mz = Z.c[Math.floor(NZ / 2) - 1] + LOT / 2 + MAIN / 2;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const xa = sx < 0 ? -X.span / 2 : mx + MAIN / 2, xb = sx < 0 ? mx - MAIN / 2 : X.span / 2;
    const za = sz < 0 ? -Z.span / 2 : mz + MAIN / 2, zb = sz < 0 ? mz - MAIN / 2 : Z.span / 2;
    quads.push([xa, za, xb, zb]);
  }
  const trees = [];
  for (const k of empty) {
    const [ix, iz] = k.split(',').map(Number);
    for (let n = 0; n < 5; n++) trees.push([X.c[ix] + (r() - 0.5) * LOT * 0.7, Z.c[iz] + (r() - 0.5) * LOT * 0.7, 0.03 + 0.02 * r()]);
  }
  // default highlight: the tallest building, preferring the middle of the block
  let sel = 0, best = -Infinity;
  B.forEach((b, i) => { const s = b.h - 0.25 * Math.hypot(b.x, b.z * 1.3); if (s > best) { best = s; sel = i; } });
  return { B, N, spanX: X.span, spanZ: Z.span, maxH, quads, trees, sel, MAIN, mx, mz };
})();

/* ── synthetic ground motion (normalised to a peak of 1) ── */
function makeRecord(seed) {
  const r = mulberry32((Math.imul(seed, 2654435761) >>> 0) || 1);
  const n = 22, N = Math.ceil(EV_DUR * EV_RATE) + 2;
  const comps = [];
  for (let i = 0; i < n; i++) {
    const f = 0.7 * Math.pow(9 / 0.7, (i + r()) / n);
    comps.push({ w: TAU * f, a: (0.6 + 0.8 * r()) / Math.sqrt(1 + Math.pow(f / 3.2, 2)), p: TAU * r(), q: TAU * r() });
  }
  const tp = 2.3 + 0.3 * r();                       // strongest shaking arrives late, so the peak builds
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
// Idle sway: a stationary, band-limited motion (scaled by the selected intensity).
const AMB_C = (() => {
  const r = mulberry32(77), n = 10, out = [];
  for (let i = 0; i < n; i++) {
    const f = 0.9 * Math.pow(7 / 0.9, (i + r()) / n);
    out.push({ w: TAU * f, a: (0.6 + 0.8 * r()) / Math.sqrt(n), p: TAU * r(), q: TAU * r() });
  }
  return out;
})();

/* ── shader patch: swaying, rising, windowed buildings ─ */
const B_VERT_PARS = `
attribute vec4 aSway;
attribute vec4 aInfo;
attribute vec3 aCol;
varying vec3 vObj;
varying vec3 vObjN;
varying vec3 vIS;
varying vec3 vCol;
varying vec3 vInfo;
`;
const DEFORM = `
#ifdef USE_INSTANCING
vec3 iS = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
vec3 iS = vec3(1.0);
#endif
float yy = clamp(position.y, 0.0, 1.0);
float rise = max(aInfo.x, 0.0005);
transformed.y = position.y * rise;
vec2 off = (aSway.xy * sin(1.5707963 * yy) + aSway.zw * yy) * rise;
transformed.x += off.x / iS.x;
transformed.z += off.y / iS.z;
`;
const B_FRAG_PARS = `
uniform float uStorey;
uniform float uPitch;
varying vec3 vObj;
varying vec3 vObjN;
varying vec3 vIS;
varying vec3 vCol;
varying vec3 vInfo;
float fxBand(float v, float a, float b, float w) { return smoothstep(a - w, a + w, v) - smoothstep(b - w, b + w, v); }
`;
const B_FRAG_COLOR = `
#include <color_fragment>
float fRoof = step(0.5, vObjN.y);
float fSideX = step(0.5, abs(vObjN.x));
float fu = mix(vObj.x * vIS.x, vObj.z * vIS.z, fSideX) + vInfo.z * 0.31;
float fv = vObj.y * vIS.y;
float fst = fv / uStorey;
float fcl = fu / uPitch;
vec2 fw = max(fwidth(vec2(fcl, fst)), vec2(1e-4));
float fDetail = 1.0 - smoothstep(0.22, 0.5, max(fw.x, fw.y));
float fBody = (1.0 - fRoof) * step(uStorey * 0.92, fv) * step(fv, vIS.y - 0.026);
float fWin = fxBand(fract(fcl), 0.2, 0.8, fw.x) * fxBand(fract(fst), 0.28, 0.8, fw.y) * fBody * fDetail;
float fAvg = 0.33 * fBody * (1.0 - fDetail);
float fLobby = (1.0 - fRoof) * (1.0 - step(uStorey * 0.92, fv));
float fEdge = min((0.5 - abs(vObj.x)) * vIS.x, (0.5 - abs(vObj.z)) * vIS.z);
float fPar = fRoof * (1.0 - smoothstep(0.01, 0.018, fEdge));
diffuseColor.rgb = vCol * (1.0 - 0.58 * fWin - 0.58 * fAvg) * (1.0 - 0.3 * fLobby) * (1.0 - 0.22 * fPar) * (1.0 + 0.06 * fRoof);
diffuseColor.rgb *= mix(1.0, mix(0.7, 1.0, smoothstep(0.0, 0.2, fv)), 1.0 - fRoof);   // ground contact shading
`;
const B_FRAG_EMIS = `
#include <emissivemap_fragment>
float fP = vInfo.x;
float fBandY = (1.0 - fP) * exp(-pow((vObj.y - fP * 1.2 + 0.1) * 6.0, 2.0));
totalEmissiveRadiance += vCol * (0.2 * fWin + 0.2 * fAvg + 0.12 * fLobby + 1.25 * fBandY + 0.16 * vInfo.y);
`;

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, RoomEnvironment) {
  const id = ++uid;
  let rm = !!(reduceMQ && reduceMQ.matches);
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
  const poster = document.createElement('canvas');      // still of the last frame while the GPU is released
  poster.setAttribute('aria-hidden', 'true');
  poster.style.visibility = 'hidden';
  const pctx = poster.getContext('2d');
  let posterValid = false;
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:radial-gradient(120% 95% at 50% 60%, rgba(0,0,0,0) 50%, rgba(0,0,0,.32) 100%);';
  const strip = document.createElement('canvas');
  strip.setAttribute('aria-hidden', 'true');
  strip.style.cssText = 'right:auto;bottom:auto;z-index:2;touch-action:pan-y;';
  const sctx = strip.getContext('2d');

  const tag = document.createElement('div');
  tag.setAttribute('aria-hidden', 'true');
  tag.style.cssText = 'position:absolute;left:0;top:0;z-index:2;pointer-events:none;display:flex;flex-direction:row;' +
    'align-items:center;will-change:transform;opacity:0;transition:opacity .25s;';
  const pill = document.createElement('div');
  pill.style.cssText = 'display:flex;align-items:center;gap:6px;padding:5px 9px 5px 8px;border-radius:999px;' +
    'background:rgba(8,18,28,.84);border:1px solid transparent;color:var(--fx-ink);white-space:nowrap;' +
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
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'fx-btn'; btn.id = 'fx-frag3d-btn-' + id;
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Intensity';
  const range = document.createElement('input');
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-frag3d-pga-' + id, min: '0', max: String(I_MAX), step: '0.01' });
  range.value = I_START.toFixed(2);
  lab.htmlFor = range.id;
  range.setAttribute('aria-label', 'Shaking intensity, peak ground acceleration in g');
  const ro = document.createElement('span');
  ro.className = 'fx-readout'; ro.id = 'fx-frag3d-out-' + id;
  ro.title = 'Peak ground acceleration (illustrative)';
  ui.append(btn, lab, range, ro);

  if (!document.getElementById('fx3d-fragility-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-fragility-style';
    st.textContent = '.fx canvas.fx3d-stage:focus{outline:none}' +
      '.fx canvas.fx3d-stage:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}';
    document.head.appendChild(st);
  }
  el.insertBefore(poster, el.firstChild);
  el.append(vig, strip, tag, hint, ui);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* state (survives the renderer being released) */
  let I_user = I_START, I_disp = rm ? I_START : 0;
  let ev = null, evSeed = 0;
  const Pk = new Float64Array(4), counts = new Int32Array(5);
  const ds = new Int8Array(N).fill(-1);
  const col = new Float32Array(N * 3);
  const ux = new Float64Array(N), vx = new Float64Array(N), uz = new Float64Array(N), vz = new Float64Array(N);
  const pulse = new Float32Array(N).fill(1);
  const lean = new Float32Array(N);
  const rise = new Float32Array(N).fill(rm ? 1 : 0);
  let introT = rm ? 9 : 0, introDone = rm, autoQuake = !rm, reveal = rm ? 1 : 0, seen = false;
  let sel = CITY.sel, hov = -1, hovA = 0;
  let tPhys = 0, physAcc = 0, xb = 0, vb = 0;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  let onScreen = false, near = false, docVisible = !document.hidden, lastT = 0;
  let stripDirty = true, lastStripI = -1;
  let W = 0, H = 0, dpr = 1, wide = true, sdpr = 1;
  let SX = 12, SY = 38, SW = 100, SH = 100;
  const HL = {};
  const CXp = new Float32Array(NSAMP + 1), CYp = [0, 1, 2, 3].map(() => new Float32Array(NSAMP + 1));
  let roText = '', btnText = '', tagState = -2, tagSel = -2, valText = '', ariaText = '', tagBelow = null, tagW = 120, tagH = 24, uiHc = 40;
  let drag = null;             // marker drag on the plot
  let tap = null;              // pending tap on the scene
  for (let i = 0; i < N; i++) { const c = RAMP_LIN[0]; col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }

  /* camera (plain JS object; kept while the renderer comes and goes) */
  const camera = new THREE.PerspectiveCamera(24, 4 / 3, 0.5, 60);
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
    const uiH = uiHc = ui.offsetHeight || 40;
    const rx0 = 6, rx1 = W - 6, ry1 = H - (uiH + 12) * (wide ? 0.62 : 0.75);
    const ry0 = SY + SH + (wide ? 10 : 4);
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    camera.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    camera.updateProjectionMatrix();
  }

  /* persistent canvases for textures (redrawn only if the card's colours change) */
  const GR = { x0: -6.5, x1: 6.5, z0: -5.2, z1: 5.8 };
  const groundCv = document.createElement('canvas');
  {
    const w = 1024, h = Math.round(1024 * (GR.z1 - GR.z0) / (GR.x1 - GR.x0));
    groundCv.width = w; groundCv.height = h;
    const g = groundCv.getContext('2d');
    const X = (x) => (x - GR.x0) / (GR.x1 - GR.x0) * w, Z = (z) => (z - GR.z0) / (GR.z1 - GR.z0) * h, ppu = w / (GR.x1 - GR.x0);
    g.fillStyle = css(mix(P.bg, P.ink, 0.045)); g.fillRect(0, 0, w, h);
    // survey grid
    g.strokeStyle = css(P.ink, 0.035); g.lineWidth = 1;
    g.beginPath();
    for (let x = Math.ceil(GR.x0 / 0.5) * 0.5; x <= GR.x1; x += 0.5) { g.moveTo(X(x), 0); g.lineTo(X(x), h); }
    for (let z = Math.ceil(GR.z0 / 0.5) * 0.5; z <= GR.z1; z += 0.5) { g.moveTo(0, Z(z)); g.lineTo(w, Z(z)); }
    g.stroke();
    // streets, then blocks
    const hx = CITY.spanX / 2 + 0.34, hz = CITY.spanZ / 2 + 0.34;
    rrect(g, X(-hx), Z(-hz), 2 * hx * ppu, 2 * hz * ppu, 0.2 * ppu);
    g.fillStyle = css(mix(P.bg, P.ink, 0.03)); g.fill();
    g.strokeStyle = css(P.ink, 0.06); g.lineWidth = 2; g.stroke();
    for (const [xa, za, xb2, zb] of CITY.quads) {
      const m = 0.05;
      rrect(g, X(xa - m), Z(za - m), (xb2 - xa + 2 * m) * ppu, (zb - za + 2 * m) * ppu, 0.06 * ppu);
      g.fillStyle = css(mix(P.bg, P.ink, 0.1)); g.fill();
    }
    // centre dashes on the two main streets
    g.strokeStyle = css(P.ink, 0.1); g.lineWidth = 2; g.setLineDash([0.12 * ppu, 0.1 * ppu]);
    g.beginPath(); g.moveTo(X(-hx + 0.1), Z(CITY.mz)); g.lineTo(X(hx - 0.1), Z(CITY.mz)); g.moveTo(X(CITY.mx), Z(-hz + 0.1)); g.lineTo(X(CITY.mx), Z(hz - 0.1)); g.stroke();
    g.setLineDash([]);
    // small trees in the open lots
    for (const [x, z, rr] of CITY.trees) {
      g.fillStyle = 'rgba(70,150,130,0.35)';
      g.beginPath(); g.arc(X(x), Z(z), rr * ppu, 0, TAU); g.fill();
    }
    // contact shadow under each building
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.7)'; g.shadowBlur = 0.07 * ppu; g.fillStyle = 'rgba(0,0,0,0.55)';
    for (const b of B) g.fillRect(X(b.x - b.w / 2 + 0.01), Z(b.z - b.d / 2 + 0.01), (b.w - 0.02) * ppu, (b.d - 0.02) * ppu);
    g.restore();
    // fade out toward the edges (to transparent, so lighting cannot lift it above the background)
    g.globalCompositeOperation = 'destination-out';
    const gr = g.createRadialGradient(X(0), Z(0.2), 2.6 * ppu, X(0), Z(0.2), 5.6 * ppu);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,1)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = 'source-over';
  }
  const ringCv = document.createElement('canvas');
  {
    const s = 256; ringCv.width = ringCv.height = s;
    const g = ringCv.getContext('2d');
    g.strokeStyle = '#fff'; g.lineWidth = 7; g.shadowColor = '#fff'; g.shadowBlur = 18;
    rrect(g, 34, 34, s - 68, s - 68, 22); g.stroke();
    g.shadowBlur = 0; g.lineWidth = 4; g.stroke();
  }

  /* ── WebGL layer: built on approach, released when far ── */
  let gl = null, releasing = false, lossTimes = [];
  const iArr = new Float32Array(N * 12);

  function createGL() {
    const canvas = document.createElement('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    if (!renderer.getContext()) throw new Error('no WebGL context');
    try { return buildScene(canvas, renderer); }
    catch (err) { try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ } throw err; }
  }

  function buildScene(canvas, renderer) {
    let shaderFailed = false;
    renderer.debug.onShaderError = (g, prog, vs, fs) => {
      shaderFailed = true;
      console.warn('[fragility3d] shader error', g.getProgramInfoLog(prog), g.getShaderInfoLog(vs), g.getShaderInfoLog(fs));
    };
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const disposables = [];
    const keep = (o) => { disposables.push(o); return o; };

    canvas.className = 'fx3d-stage';
    canvas.setAttribute('data-engine', 'three.js r' + THREE.REVISION);
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.style.cursor = 'default';

    const scene = new THREE.Scene();
    const BG = C3(P.bg);
    scene.background = BG;
    scene.fog = new THREE.Fog(BG.clone(), 17, 27);
    if (RoomEnvironment) {
      try {
        const pm = new THREE.PMREMGenerator(renderer);
        const room = new RoomEnvironment();
        scene.environment = keep(pm.fromScene(room, 0.04).texture);
        scene.environmentIntensity = 0.28;
        if (room.dispose) room.dispose();
        pm.dispose();
      } catch (err) { /* optional */ }
    }
    scene.add(new THREE.HemisphereLight(C3(mix(P.ink, [150, 190, 255], 0.4)), C3(P.bg), 0.55));
    const key = new THREE.DirectionalLight(C3([255, 242, 226]), 2.5);
    key.position.set(-3.2, 7.5, 4.6);
    key.target.position.set(0, 0, 0);
    key.castShadow = true;
    const sc = key.shadow.camera;
    sc.left = -3.6; sc.right = 3.6; sc.top = 3.2; sc.bottom = -3.2; sc.near = 2; sc.far = 18;
    key.shadow.bias = -0.0005; key.shadow.normalBias = 0.015; key.shadow.radius = 2.2;
    const ms = W < 560 ? 1024 : 2048;
    key.shadow.mapSize.set(ms, ms);
    scene.add(key, key.target);
    const rim = new THREE.DirectionalLight(C3([120, 170, 255]), 0.9);
    rim.position.set(5, 3, -5);
    scene.add(rim);

    const world = new THREE.Group();
    scene.add(world);

    const gtex = keep(new THREE.CanvasTexture(groundCv));
    gtex.colorSpace = THREE.SRGBColorSpace;
    gtex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const ground = new THREE.Mesh(keep(new THREE.PlaneGeometry(GR.x1 - GR.x0, GR.z1 - GR.z0)),
      keep(new THREE.MeshStandardMaterial({ map: gtex, roughness: 0.96, metalness: 0, transparent: true })));
    ground.rotation.x = -Math.PI / 2;
    ground.position.set((GR.x0 + GR.x1) / 2, 0, (GR.z0 + GR.z1) / 2);
    ground.receiveShadow = true;
    world.add(ground);

    // buildings: one instanced mesh, deformed and windowed in the shader
    const bgeo = keep(new THREE.BoxGeometry(1, 1, 1, 1, 6, 1));
    bgeo.translate(0, 0.5, 0);
    const ib = new THREE.InstancedInterleavedBuffer(iArr, 12, 1);
    ib.setUsage(THREE.DynamicDrawUsage);
    bgeo.setAttribute('aSway', new THREE.InterleavedBufferAttribute(ib, 4, 0));
    bgeo.setAttribute('aInfo', new THREE.InterleavedBufferAttribute(ib, 4, 4));
    bgeo.setAttribute('aCol', new THREE.InterleavedBufferAttribute(ib, 3, 8));
    const bU = { uStorey: { value: STOREY }, uPitch: { value: 0.062 } };
    const bmat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0 }));
    bmat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, bU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + B_VERT_PARS)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + DEFORM +
          'vObj = vec3(position.x, yy, position.z); vObjN = normal; vIS = iS; vCol = aCol; vInfo = aInfo.yzw;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + B_FRAG_PARS)
        .replace('#include <color_fragment>', B_FRAG_COLOR)
        .replace('#include <emissivemap_fragment>', B_FRAG_EMIS);
    };
    bmat.customProgramCacheKey = () => 'fx3d-frag-bld';
    const bdepth = keep(new THREE.MeshDepthMaterial());
    bdepth.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aSway;\nattribute vec4 aInfo;\n')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + DEFORM);
    };
    bdepth.customProgramCacheKey = () => 'fx3d-frag-bld-depth';
    const mesh = new THREE.InstancedMesh(bgeo, bmat, N);
    const m4 = new THREE.Matrix4();
    B.forEach((b, i) => { m4.makeScale(b.w, b.h, b.d); m4.setPosition(b.x, 0, b.z); mesh.setMatrixAt(i, m4); });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.customDepthMaterial = bdepth;
    mesh.frustumCulled = false;
    world.add(mesh);

    // highlight: a glowing outline on the ground around the selected (and the hovered) building
    const rtex = keep(new THREE.CanvasTexture(ringCv));
    const ringMat = (op) => {
      const m = keep(new THREE.MeshBasicMaterial({ map: rtex, color: 0xffffff, transparent: true, opacity: op, blending: THREE.AdditiveBlending, depthWrite: false }));
      m.toneMapped = false;
      return m;
    };
    const rgeo = keep(new THREE.PlaneGeometry(1, 1));
    rgeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(rgeo, ringMat(0.95));
    const hring = new THREE.Mesh(rgeo, ringMat(0));
    ring.renderOrder = hring.renderOrder = 2;
    world.add(ring, hring);

    const onLost = (e) => {
      e.preventDefault();
      if (releasing || dead) return;
      console.warn('[fragility3d] WebGL context lost; releasing it.');
      const now = performance.now();
      lossTimes = lossTimes.filter((t) => now - t < 30000);
      lossTimes.push(now);
      setTimeout(() => {
        if (dead) return;
        releaseGL(false);
        if (lossTimes.length >= 3) { fallback(el); return; }
        if (near) ensureGL();
      }, 0);
    };
    canvas.addEventListener('webglcontextlost', onLost);

    el.insertBefore(canvas, poster.nextSibling);
    return {
      renderer, canvas, scene, world, mesh, ib, key, ring, hring,
      get failed() { return shaderFailed; },
      dispose() {
        canvas.removeEventListener('webglcontextlost', onLost);
        disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
        if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
        try { renderer.dispose(); } catch (e) { /* ignore */ }
        try { renderer.forceContextLoss(); } catch (e) { /* ignore */ }
        canvas.remove();
      },
    };
  }

  function ensureGL() {
    if (gl || dead) return;
    try {
      gl = createGL();
    } catch (err) {
      console.warn('[fragility3d] could not create a WebGL context; showing the 2D figure.', err);
      gl = null;
      fallback(el);
      return;
    }
    if (W) { gl.renderer.setPixelRatio(dpr); gl.renderer.setSize(W, H, false); }
    updateCanvasLabel(true);
    renderNow();
    if (gl.failed) { console.warn('[fragility3d] shaders failed; showing the 2D figure.'); fallback(el); return; }
    poster.style.visibility = 'hidden';
    kick();
  }

  function releaseGL(snapshot) {
    if (!gl) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (snapshot && W) {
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
    poster.style.visibility = posterValid ? 'visible' : 'hidden';
    hov = -1; hovA = 0;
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
    Object.assign(strip.style, { left: SX + 'px', top: SY + 'px', width: SW + 'px', height: SH + 'px' });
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
    c.fillStyle = 'rgba(6,14,22,0.6)'; c.fill();
    c.strokeStyle = P.line; c.lineWidth = 1; c.stroke();
    const { x0, x1, y0, y1 } = L, pw = x1 - x0, ph = y1 - y0;
    const X = (v) => x0 + (v / I_MAX) * pw, Y = (p) => y1 - p * ph;
    const hair = (v) => (Math.round(v * sdpr - 0.5) + 0.5) / sdpr;
    const ticks = wide ? [0, 0.4, 0.8, 1.2, 1.6] : [0, 0.8, 1.6];
    c.beginPath();
    for (const p of [0.5, 1]) { const y = hair(Y(p)); c.moveTo(x0, y); c.lineTo(x1, y); }
    for (const v of [0.4, 0.8, 1.2, 1.6]) { const x = hair(X(v)); c.moveTo(x, y0); c.lineTo(x, y1); }
    c.strokeStyle = css(P.ink, 0.07); c.lineWidth = 1 / sdpr; c.stroke();
    c.beginPath();
    c.moveTo(hair(x0), y0 - 3); c.lineTo(hair(x0), hair(y1)); c.lineTo(x1 + 3, hair(y1));
    c.strokeStyle = css(P.ink, 0.3); c.lineWidth = 1; c.stroke();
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

    // damage-state bands and curves, drawn in from the left during the intro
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

    // marker: the share of buildings in each state is the gap between neighbouring curves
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

    // building counts by predicted state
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
    dpr = Math.min(W < 560 ? 1.5 : 2, window.devicePixelRatio || 1);
    layoutHUD();
    frameCamera();
    if (gl) {
      gl.renderer.setPixelRatio(dpr);
      gl.renderer.setSize(W, H, false);
      const ms = W < 560 ? 1024 : 2048;
      if (gl.key.shadow.mapSize.x !== ms) {
        gl.key.shadow.mapSize.set(ms, ms);
        if (gl.key.shadow.map) { gl.key.shadow.map.dispose(); gl.key.shadow.map = null; }
      }
    }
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
    // visible base motion: the ground acceleration through a soft 2nd-order filter
    const wb = TAU * 2.2;
    const ab = -wb * wb * xb - 2 * 0.7 * wb * vb - gx;
    vb += ab * h; xb += vb * h;
    for (let i = 0; i < N; i++) {
      const w = B[i].w0, c = 2 * ZETA * w, k = w * w;
      let a = -gx - c * vx[i] - k * ux[i]; vx[i] += a * h; ux[i] += vx[i] * h;
      a = -gz - c * vz[i] - k * uz[i]; vz[i] += a * h; uz[i] += vz[i] * h;
    }
  }

  function advance(dt) {
    if (!introDone && seen) {             // the intro waits until a good part of the card is in view
      introT += dt;
      let all = true;
      for (let i = 0; i < N; i++) { const v = easeOut(clamp((introT - B[i].delay) / 0.75, 0, 1)); rise[i] = v; if (v < 1) all = false; }
      reveal = easeOut(clamp((introT - 0.25) / 0.9, 0, 1));
      stripDirty = true;
      if (all && reveal >= 1) introDone = true;
    }
    if (autoQuake && introT > 1.15) startQuake(true);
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
    if (ev) { I_disp = I_user * ev.pkNow; range.value = I_disp.toFixed(2); }
    if (ev && ev.done) endQuake();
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
    if (!rm) {
      parX += (parTX - parX) * (1 - Math.exp(-dt / 0.4));
      parY += (parTY - parY) * (1 - Math.exp(-dt / 0.4));
      if (Math.abs(parX - parTX) < 1e-3) parX = parTX;
      if (Math.abs(parY - parTY) < 1e-3) parY = parTY;
    }
  }

  function busy() {
    if (dead || !gl) return false;
    if (!introDone && !seen) return false;
    if (!introDone || autoQuake || ev || drag) return true;
    if (!rm && I_disp > 0.004) return true;                  // idle sway at the selected intensity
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
    ring.scale.set((b.w + m) * 1.36, 1, (b.d + m) * 1.36);   // the outline sits inside a 256 px texture with margins
    ring.material.opacity = op * (0.35 + 0.6 * rise[i]);
    ring.material.color.setRGB(col[i * 3], col[i * 3 + 1], col[i * 3 + 2]);
  }

  function updateTag() {
    if (!W) return;
    const i = hov >= 0 && hovA > 0.5 ? hov : sel;
    const b = B[i], s = Math.max(0, ds[i]);
    if (s !== tagState || i !== tagSel) {
      tagState = s; tagSel = i;
      const c = RAMP[s];
      ptxt.textContent = (wide ? 'Predicted: ' : '') + TAG_TEXT[s];
      pdot.style.background = css(c);
      pill.style.borderColor = css(c, 0.6);
      tagBelow = null;
      tagW = tag.offsetWidth || 120; tagH = tag.offsetHeight || 24;   // measured once per change, not per frame
      updateCanvasLabel();
    }
    const sx = rm ? 0 : drawnDrift(ux[i], b), sz = rm ? 0 : drawnDrift(uz[i], b);
    tmpV.set(b.x + sx + lean[i] * b.lx * b.h + (rm ? 0 : clamp(xb * 0.6, -0.05, 0.05)), b.h + 0.02, b.z + sz + lean[i] * b.lz * b.h).project(camera);
    const px = (tmpV.x * 0.5 + 0.5) * W, py = (0.5 - tmpV.y * 0.5) * H;
    // beside the roof: to the right unless that runs off the card; kept clear of the strip and controls
    const left = px + tagW + 6 > W;
    if (left !== tagBelow) {
      tagBelow = left;
      const c = RAMP[tagState];
      tag.style.flexDirection = left ? 'row-reverse' : 'row';
      stem.style.background = 'linear-gradient(' + (left ? 'to left,' : 'to right,') + css(c, 0.9) + ',' + css(c, 0.25) + ')';
    }
    const cy = clamp(py, SY + SH + 4 + tagH / 2, H - uiHc - 14 - tagH / 2);
    tag.style.transform = 'translate(' + px.toFixed(1) + 'px,' + cy.toFixed(1) + 'px) translate(' + (left ? '-100%' : '0') + ',-50%)';
    const a = rise[i] < 0.95 ? '0' : '1';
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
    const bt = ev ? 'Stop' : wide ? 'Run earthquake' : 'Quake';
    if (bt !== btnText) {
      btnText = bt;
      btn.textContent = bt;
      btn.className = ev ? 'fx-btn ghost' : 'fx-btn';
      btn.setAttribute('aria-label', ev ? 'Stop the earthquake' : 'Run a synthetic earthquake at the selected intensity');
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
      gl.renderer.render(gl.scene, camera);
    }
    updateTag();
    if (stripDirty) drawStrip();
    updateUI();
  }

  function frameLoop(now) {
    raf = 0;
    if (dead || !gl) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
    lastT = now;
    dt = clamp(dt, 0, 0.05);
    advance(dt);
    renderNow();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else lastT = 0;
  }
  function kick() {
    if (!raf && !dead && gl && onScreen && docVisible && W) {
      if (busy()) { lastT = 0; raf = requestAnimationFrame(frameLoop); }
      else renderNow();
    }
  }

  /* input */
  function setIntensity(v) {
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
      const h = overStrip || e.target.closest('.fx-ui') ? -1 : pick(x, y);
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
    if (e.key === 'Escape' && ev && el.contains(document.activeElement)) { endQuake(); updateModel(!rm); renderNow(); kick(); }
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
  }
  el._fx3dTeardown = teardown;

  const onRM = () => {
    rm = !!(reduceMQ && reduceMQ.matches);
    if (rm) {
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

  if ('IntersectionObserver' in window) {
    // GPU budget: build within ~1 viewport, release beyond ~2
    const nearIO = new IntersectionObserver((es) => {
      near = es[es.length - 1].isIntersecting;
      if (near) ensureGL();
    }, { rootMargin: '100% 0px' });
    const farIO = new IntersectionObserver((es) => {
      if (!es[es.length - 1].isIntersecting) releaseGL(true);
    }, { rootMargin: '200% 0px' });
    const visIO = new IntersectionObserver((es) => {
      const e = es[es.length - 1];
      onScreen = e.isIntersecting;
      if (e.intersectionRatio >= 0.35) seen = true;
      if (onScreen) { if (!gl) ensureGL(); kick(); }
    }, { threshold: [0, 0.35] });
    [nearIO, farIO, visIO].forEach((o) => { o.observe(el); observers.push(o); });
  } else { near = true; onScreen = true; seen = true; ensureGL(); }
  on(document, 'visibilitychange', () => {
    docVisible = !document.hidden;
    if (docVisible) kick();
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { if (!dead && W) { stripDirty = true; tagState = -2; if (!raf) renderNow(); } });
  }
}
