/* 3D concrete printing and buildability, three.js edition, for the SSSM Lab site.
   A gantry printer lays a rounded-rectangle wall bead by bead. Fresh material glows, then
   cures to grey. Illustrative model, not measured data: a layer's strength grows with its
   age, and the load on it is the weight of the layers above. Print faster than the layers
   stiffen and the base squashes and bulges, then the wall buckles and slumps.
   Falls back to the 2D canvas figure (assets/fx/print.js, window.FX2D.print) whenever
   three.js or a WebGL context is unavailable, so the card is never blank. To keep the page
   inside the browser's WebGL budget, the renderer only exists while the card is near the
   viewport; a still of the last frame stands in for it otherwise. */

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="print"]'));

/* model constants (illustrative) */
const NL = 14;              // layers in a finished wall
const T1 = 2.0;             // s per layer at 1x
const TRAVEL = 0.93;        // share of a layer period spent extruding; the rest is the lift at the seam
const C0 = 2.4;             // strength of a fresh layer, in layer weights
const GAIN = 1.15 / T1;     // strength gained per second, in layer weights
const COOL = 1.7;           // s, time constant of the fresh-to-grey colour
const YIELD = 0.55;         // s, the base squashes and the wall leans this long before it breaks up
const LEAN = 0.26;          // lean of the top layer at the end of that phase, scene units
const SPEED_MIN = 0.5, SPEED_MAX = 3, SPEED_DEF = 1;

/* geometry, scene units */
const PA = 0.7, PB = 0.42, PR = 0.26;   // toolpath: rounded rectangle, half extents and corner radius
const STR = PA - PR, STZ = PB - PR;     // half lengths of the straight runs
const HW0 = 0.056, H0 = 0.064;          // bead half width, layer height
const OVER = 1.1;                       // beads overlap a little, so the layer lines read as grooves
const NS = 144, NPR = 16, SE = 3.2;     // path samples per loop, profile vertices, profile superellipse exponent
const R_RINGS = NS + 1, VPL = R_RINGS * NPR, IPL = NS * NPR * 6;
const NOZ_GAP = 0.028;
const GRAV = 7.0;                       // units/s^2 for the falling layers
const TAU = Math.PI * 2;

const PRINT = 0, DONE = 1, COLLAPSE = 2, CLEAR = 3;
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  NODES.forEach((el) => { if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn('[print3d] three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let RoomEnvironment = null;
  try { ({ RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js')); } catch (err) { /* optional */ }
  for (const el of NODES) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    try { mount(el, THREE, RoomEnvironment); }
    catch (err) { console.warn('[print3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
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

/* ── shaders ───────────────────────────────────────── */
const HEAT_VERT_PARS = `
uniform float uNow;
uniform float uCool;
varying float vHeat;
varying float vProfY;
varying float vPulse;
varying float vDanger;
`;
const BEAD_VERT_PARS = `
uniform vec4 uL[${NL}];
uniform vec4 uM[${NL}];
uniform vec2 uLeanDir;
uniform vec4 uHead;
uniform vec4 uHeadP;
attribute vec4 aPath;
attribute vec4 aProf;
attribute vec3 aLay;
attribute float aT;
void beadCalc(out vec3 pos, out vec3 nrm) {
  int li = int(aLay.x + 0.5);
  vec4 L = uL[li];
  vec4 M = uM[li];
  vec4 P = aPath;
  if (abs(aLay.x - uHead.x) < 0.5 && aLay.z > uHead.y) P = uHeadP;
  float hw = ${HW0.toFixed(4)} + max(L.z - ${HW0.toFixed(4)}, 0.0) * (0.55 + 0.9 * aLay.y);
  vec2 xz = P.xy + P.zw * (aProf.x * hw + M.x * aLay.y) + uLeanDir * L.w;
  pos = vec3(xz.x, L.x + aProf.y * L.y, xz.y);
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
float hGroove = smoothstep(0.6, 1.0, abs(vProfY));
diffuseColor.rgb *= 1.0 - 0.5 * hGroove;
diffuseColor.rgb = mix(diffuseColor.rgb, heatRamp(vHeat) * (1.0 - 0.35 * hGroove), smoothstep(0.08, 0.75, vHeat) * 0.85);
`;
const HEAT_FRAG_ROUGH = `
#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.34, smoothstep(0.04, 0.6, vHeat));
`;
const HEAT_FRAG_EMIS = `
#include <emissivemap_fragment>
totalEmissiveRadiance += heatRamp(vHeat) * (pow(vHeat, 2.6) * uGlow * (1.0 - 0.55 * hGroove)) + (uPulseCol * vPulse + uDangerCol * vDanger) * (1.0 - 0.5 * hGroove);
`;
const PT_VERT = `
attribute float aSize;
attribute vec3 aCol;
uniform float uScale;
varying vec3 vCol;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uScale / max(0.05, -mv.z);
  vCol = aCol;
}`;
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
const PT_FRAG = `
uniform sampler2D uTex;
varying vec3 vCol;
void main() {
  float a = texture2D(uTex, gl_PointCoord).a;
  gl_FragColor = vec4(vCol * a, 1.0);
}`;

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, RoomEnvironment) {
  const id = ++uid;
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
  poster.style.background = 'radial-gradient(120% 95% at 50% 52%, ' + css(mix(P.bg, P.ink, 0.06)) + ' 0%, ' + css(P.bg) + ' 55%, ' + css(mix(P.bg, [0, 0, 0], 0.45)) + ' 100%)';
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:radial-gradient(120% 95% at 46% 52%, rgba(0,0,0,0) 50%, rgba(0,0,0,.32) 100%);';
  const gauge = document.createElement('canvas');
  gauge.setAttribute('aria-hidden', 'true');
  gauge.style.cssText = 'right:auto;bottom:auto;z-index:1;pointer-events:none;';
  const gctx = gauge.getContext('2d');

  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.textContent = 'Print too fast and it slumps';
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

  if (!document.getElementById('fx3d-print-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-print-style';
    st.textContent = '.fx .fx3d-print-restart{display:inline-flex;align-items:center;justify-content:center;padding:0 12px;min-width:40px}' +
      '.fx .fx3d-print-restart:focus-visible{outline:2px solid var(--fx-ink);outline-offset:2px}' +
      '.fx canvas.fx3d-stage{cursor:pointer}.fx canvas.fx3d-stage:focus{outline:none}';
    document.head.appendChild(st);
  }
  el.insertBefore(poster, el.firstChild);
  el.append(vig, gauge, hint, ui);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* ── simulation state (survives the renderer being released) ── */
  const tS = new Float64Array(NL), tE = new Float64Array(NL);
  const pr = new Float32Array(NL), sq = new Float32Array(NL), sq0 = new Float32Array(NL), sqC = new Float32Array(NL);
  const u = new Float32Array(NL), lean = new Float32Array(NL), bow = new Float32Array(NL), pulse = new Float32Array(NL), danger = new Float32Array(NL);
  const zc = new Float32Array(NL), hh = new Float32Array(NL), hwL = new Float32Array(NL);
  let mode = PRINT, now = 0, clock = 0, k = 0, q = 0, nLaid = 1, tStop = 0, speed = SPEED_DEF, umax = 0, imax = 0;
  let headU = 0, nozX = 0, nozZ = -PB, nozH = 1, nozX0 = 0, nozZ0 = 0, nozH0 = 1, extr = 0, extrA = 0;
  let doneT = 0, ct = 0, broke = false, stumpN = 1, failF = 0, leanX = 0, leanZ = 1;
  let clearT = 0, clearDur = 0.95, clearTop = 1, clearStand = 0, clearFrom = PRINT, sinkY = 0;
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

  // Collapsed layers become soft strands: Verlet point chains that sag, drape and pile up on a
  // height field holding the stump plus every strand already placed this substep.
  const MAXN = 48, NPT = 36, REST = HW0 * 2.2;
  const nX = new Float32Array(MAXN * NPT), nY = new Float32Array(MAXN * NPT), nZ = new Float32Array(MAXN * NPT);
  const nOX = new Float32Array(MAXN * NPT), nOY = new Float32Array(MAXN * NPT), nOZ = new Float32Array(MAXN * NPT);
  const nT = new Float32Array(MAXN * NPT);
  const nVX = new Float32Array(NPT), nVY = new Float32Array(NPT), nVZ = new Float32Array(NPT);
  const nC = new Uint8Array(MAXN), nLand = new Float32Array(MAXN);
  const nTh = new Float32Array(MAXN), nHw = new Float32Array(MAXN), nRest = new Float32Array(MAXN), nBend = new Float32Array(MAXN);
  let nN = 0, nTopY = 0, strandGen = 0;
  const HC = 0.03, HX0 = -1.44, HZ0 = -1.02, HNX = 97, HNZ = 69;
  const hf = new Float32Array(HNX * HNZ), hfL = new Float32Array(HNX * HNZ);
  const XMIN = HX0 + 0.06, XMAX = HX0 + HNX * HC - 0.06, ZMIN = HZ0 + 0.06, ZMAX = HZ0 + HNZ * HC - 0.06;
  const cellOf = (x, z) => clamp(((z - HZ0) / HC) | 0, 0, HNZ - 1) * HNX + clamp(((x - HX0) / HC) | 0, 0, HNX - 1);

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
    nN = 0; broke = false; umax = 0;
    mOn.fill(0); dOn.fill(0);
    shk = 0;
    seed = (seed + 1) | 0;
    rnd = mulberry32(seed * 9973);
    pathAt(0, po); nozX = po.x; nozZ = po.z; nozH = 1;
  }

  function standCount() {
    if (mode === PRINT) return nLaid;
    if (mode === DONE) return NL;
    if (mode === COLLAPSE) return broke ? stumpN : nLaid;
    return clearStand;
  }

  function computeStack(n) {
    let y = 0;
    for (let i = 0; i < NL; i++) {
      const h = H0 * (1 - sq[i]);
      zc[i] = y + h * 0.5;
      hh[i] = h * 0.5 * OVER;
      hwL[i] = HW0 * (1 + 1.5 * sq[i]);
      if (i < n) y += h;
    }
    return y;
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
    clearStand = standCount();
    clearFrom = mode;
    let top = computeStack(clearStand);
    if (broke && nN > 0) top = Math.max(top, nTopY);
    clearTop = top + 0.04;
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
    ct = 0;
    broke = false;
    tStop = now;
    failF = f;
    stumpN = clamp(f + 2, 1, Math.max(1, nLaid - 1));
    for (let i = 0; i < NL; i++) {
      sq0[i] = sq[i];
      sqC[i] = i < stumpN ? Math.min(0.66, sq[i] + 0.3 * Math.max(0.35, 1 - 0.3 * Math.abs(i - f))) : sq[i];
    }
    const r = rnd();
    if (r < 0.5) { leanX = 0; leanZ = 1; } else if (r < 0.75) { leanX = 1; leanZ = 0; } else { leanX = -1; leanZ = 0; }
    nozX0 = nozX; nozZ0 = nozZ; nozH0 = nozH;
    extr = 0;
    if (!rm) shk = Math.min(0.02, shk + 0.006);
  }

  function stepCollapse(dt) {
    ct += dt;
    const ey = easeOut3(clamp(ct / YIELD, 0, 1)), ei = easeIn3(clamp(ct / YIELD, 0, 1));
    const dg = (0.55 + 0.45 * Math.sin(ct * 18)) * sstep(0, 0.12, ct) * (1 - sstep(YIELD, YIELD + 1.4, ct));
    for (let i = 0; i < stumpN; i++) {
      sq[i] = lerp(sq0[i], sqC[i], ey); bow[i] = 0.022 * ey;
      danger[i] = dg * Math.max(0.25, 1 - 0.35 * Math.abs(i - failF)) * 0.8;
    }
    const nF = Math.max(1, nLaid - stumpN);
    for (let i = stumpN; i < nLaid; i++) {
      const up = (i - stumpN + 1) / nF;
      lean[i] = LEAN * (0.35 * ey + 0.65 * ei) * Math.pow(up, 1.3);
      bow[i] = 0.08 * ey * Math.sin(Math.PI * Math.min(1, up * 0.9 + 0.1));
    }
    nozH = lerp(nozH0, NL + 2.2, easeOut3(clamp(ct / 0.6, 0, 1)));
    if (!broke && ct >= YIELD) breakUp();
    if (!broke) return;
    const tb = ct - YIELD;
    if (tb < 3.2) stepStrands(dt, tb);
    if (tb > 3.9) enterClear(0.95);
  }

  function breakUp() {
    broke = true;
    computeStack(nLaid);
    // Height field of the stump, with rounded shoulders.
    hf.fill(0);
    const sTop = zc[stumpN - 1] + H0 * (1 - sq[stumpN - 1]) * 0.5;
    let hwS = 0;
    for (let i = 0; i < stumpN; i++) hwS = Math.max(hwS, hwL[i]);
    hwS = HW0 + (hwS - HW0) * 1.2;
    for (let j = 0; j < HNZ; j++) {
      const z = HZ0 + (j + 0.5) * HC;
      for (let i = 0; i < HNX; i++) {
        const x = HX0 + (i + 0.5) * HC;
        const d = Math.abs(sdPath(x, z)) / hwS;
        if (d < 1) hf[j * HNX + i] = sTop - H0 * 0.5 * (1 - Math.sqrt(1 - d * d));
      }
    }
    hfL.set(hf);
    nN = 0;
    nTopY = 0;
    strandGen++;
    const nF = Math.max(1, nLaid - stumpN);
    const h = 1 / 120;
    const leanRate = LEAN * 0.65 * 3 / YIELD;     // d lean / dt at the end of the yield phase, top layer
    for (let i = stumpN; i < nLaid && nN < MAXN - 4; i++) {
      const laid = pr[i];
      if (laid * PLEN < REST * 2) continue;
      const up = (i - stumpN + 1) / nF;
      const full = laid >= 1;
      const r0 = rnd();
      const np = !full ? (laid < 0.4 ? 1 : 2) : (r0 < 0.3 ? 2 : r0 < 0.8 ? 3 : 4);
      const cuts = [];
      if (full) {
        const off = rnd();
        for (let j = 0; j <= np; j++) cuts.push(off + (j + (j > 0 && j < np ? (rnd() - 0.5) * 0.4 : 0)) / np);
      } else {
        cuts.push(0);
        if (np === 2) cuts.push(laid * (0.4 + 0.2 * rnd()));
        cuts.push(laid);
      }
      const gapU = HW0 * 0.6 / PLEN;
      const vLean = leanRate * Math.pow(up, 1.3);
      for (let j = 0; j < np && nN < MAXN; j++) {
        const ua = cuts[j] + (np > 1 || full ? gapU : 0), ub = cuts[j + 1] - (np > 1 || full ? gapU : 0);
        const len = (ub - ua) * PLEN;
        if (len < REST) continue;
        const c = clamp(Math.round(len / REST) + 1, 3, NPT);
        const n = nN++;
        nC[n] = c;
        nLand[n] = 0;
        nTh[n] = H0 * (1 - sq[i]) * 0.98;
        nHw[n] = hwL[i] * 0.96;
        nRest[n] = len / (c - 1);
        const um = ((ua + ub) * 0.5) % 1;
        const hmid = heatAt(ringT(i, um));
        nBend[n] = 0.06 + 0.16 * (1 - hmid);
        // the whole strand drifts with the lean, plus a little outward from the tear
        pathAt(um, po);
        const sgn = rnd() < 0.78 ? 1 : -1;
        const vOut = (0.12 + 0.22 * rnd()) * sgn;
        const vx0 = leanX * vLean * (0.8 + 0.4 * rnd()) + po.nx * vOut + (rnd() - 0.5) * 0.06;
        const vz0 = leanZ * vLean * (0.8 + 0.4 * rnd()) + po.nz * vOut + (rnd() - 0.5) * 0.06;
        const ph = rnd() * TAU, amp = 0.04 + 0.08 * rnd();
        const o = n * NPT;
        for (let p = 0; p < c; p++) {
          const f = p / (c - 1);
          const uu = ua + (ub - ua) * f;
          const uw = uu - Math.floor(uu);
          pathAt(uw, po);
          const x = po.x + po.nx * bow[i] * po.flex + leanX * lean[i];
          const z = po.z + po.nz * bow[i] * po.flex + leanZ * lean[i];
          const y = zc[i];
          nX[o + p] = x; nY[o + p] = y; nZ[o + p] = z;
          const vy = -rnd() * 0.05 - amp * Math.sin(ph + f * 5.5);
          nOX[o + p] = x - vx0 * h; nOY[o + p] = y - vy * h; nOZ[o + p] = z - vz0 * h;
          nT[o + p] = ringT(i, full ? uw : clamp(uu, 0, laid));
        }
      }
    }
    if (!rm) shk = Math.min(0.022, shk + 0.011);
    strandsDirty = true;
  }

  // Verlet at ~120 Hz, resolved bottom-up against the height field so strands stack.
  function stepStrands(dt, tb) {
    const ns = Math.max(1, Math.ceil(dt * 120 - 1e-6)), h = dt / ns;
    const gstep = GRAV * h * h;
    const damp = tb > 2 ? 0.86 : tb > 1.4 ? 0.95 : 0.992;
    let top = 0;
    for (let s2 = 0; s2 < ns; s2++) {
      hfL.set(hf);
      for (let n = 0; n < nN; n++) {
        const o = n * NPT, c = nC[n], th = nTh[n], rest = nRest[n], kb = nBend[n], half = th * 0.5;
        for (let i = 0; i < c; i++) {
          const q2 = o + i;
          const vx = (nX[q2] - nOX[q2]) * damp, vy = (nY[q2] - nOY[q2]) * damp, vz = (nZ[q2] - nOZ[q2]) * damp;
          nVX[i] = vx; nVY[i] = vy; nVZ[i] = vz;
          nOX[q2] = nX[q2]; nOY[q2] = nY[q2]; nOZ[q2] = nZ[q2];
          nX[q2] += vx; nY[q2] += vy - gstep; nZ[q2] += vz;
        }
        for (let it = 0; it < 4; it++) {
          for (let i = 0; i < c - 1; i++) {
            const a = o + i, b = a + 1;
            const dx = nX[b] - nX[a], dy = nY[b] - nY[a], dz = nZ[b] - nZ[a];
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
            const corr = (d - rest) / d * 0.5;
            nX[a] += dx * corr; nY[a] += dy * corr; nZ[a] += dz * corr;
            nX[b] -= dx * corr; nY[b] -= dy * corr; nZ[b] -= dz * corr;
          }
          for (let i = 0; i < c - 2; i++) {
            const a = o + i, b = a + 2;
            const dx = nX[b] - nX[a], dy = nY[b] - nY[a], dz = nZ[b] - nZ[a];
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
            const corr = (d - 2 * rest) / d * 0.5 * kb;
            nX[a] += dx * corr; nY[a] += dy * corr; nZ[a] += dz * corr;
            nX[b] -= dx * corr; nY[b] -= dy * corr; nZ[b] -= dz * corr;
          }
          for (let i = 0; i < c; i++) {
            const q2 = o + i;
            if (nX[q2] < XMIN) nX[q2] = XMIN; else if (nX[q2] > XMAX) nX[q2] = XMAX;
            if (nZ[q2] < ZMIN) nZ[q2] = ZMIN; else if (nZ[q2] > ZMAX) nZ[q2] = ZMAX;
            const fl = hfL[cellOf(nX[q2], nZ[q2])] + half;
            if (nY[q2] < fl) {
              if (nOY[q2] >= fl - th * 0.25) nY[q2] = fl;      // landing from above
              else {
                // entered a taller column from the side: blocked, never lifted
                nX[q2] = nOX[q2]; nZ[q2] = nOZ[q2];
                const f2 = hfL[cellOf(nX[q2], nZ[q2])] + half;
                if (nY[q2] < f2) nY[q2] = Math.min(f2, Math.max(nY[q2], nOY[q2]));
              }
            }
          }
        }
        let landed = false;
        for (let i = 0; i < c; i++) {
          const q2 = o + i;
          const ground = hfL[cellOf(nX[q2], nZ[q2])];
          if (nY[q2] <= ground + half + 0.002) {
            landed = true;
            // sticky paste: a little bounce, plenty of friction (more on the bed)
            const keep = ground < 0.004 ? 0.55 : 0.9;
            nOX[q2] = nX[q2] - nVX[i] * keep;
            nOZ[q2] = nZ[q2] - nVZ[i] * keep;
            if (nVY[i] < 0) nOY[q2] = nY[q2] + nVY[i] * 0.2;
          }
        }
        if (landed && nLand[n] === 0) {
          nLand[n] = 0.001;
          if (!rm) {
            const mi = o + (c >> 1);
            for (let d = 0; d < 4; d++) spawnDust(nX[mi] + (Math.random() - 0.5) * nRest[n] * c * 0.5, nY[mi] - half * 0.5, nZ[mi] + (Math.random() - 0.5) * 0.1);
          }
          if (!rm) shk = Math.min(0.02, shk + 0.0035);
        }
        // splat this strand into the height field for the ones above it
        const r = nHw[n], r2 = r * r, ri = Math.ceil(r / HC);
        for (let i = 0; i < c; i++) {
          const a = o + i, b = i < c - 1 ? a + 1 : a;
          const segL = Math.hypot(nX[b] - nX[a], nZ[b] - nZ[a]);
          const steps = i < c - 1 ? Math.max(1, Math.ceil(segL / (HC * 1.2))) : 1;
          for (let s = 0; s < steps; s++) {
            const f = s / steps;
            const px = nX[a] + (nX[b] - nX[a]) * f, pz = nZ[a] + (nZ[b] - nZ[a]) * f, py = nY[a] + (nY[b] - nY[a]) * f;
            const ci = ((px - HX0) / HC) | 0, cj = ((pz - HZ0) / HC) | 0;
            const tp = py + half;
            if (tp > top) top = tp;
            for (let jj = Math.max(0, cj - ri); jj <= Math.min(HNZ - 1, cj + ri); jj++) {
              const dz = HZ0 + (jj + 0.5) * HC - pz;
              for (let ii = Math.max(0, ci - ri); ii <= Math.min(HNX - 1, ci + ri); ii++) {
                const dx = HX0 + (ii + 0.5) * HC - px;
                const d2 = dx * dx + dz * dz;
                if (d2 > r2) continue;
                const v = tp - half * (1 - Math.sqrt(1 - d2 / r2));
                const idx = jj * HNX + ii;
                if (v > hfL[idx]) hfL[idx] = v;
              }
            }
          }
        }
      }
    }
    for (let n = 0; n < nN; n++) if (nLand[n] > 0) nLand[n] = Math.min(1, nLand[n] + dt / 0.35);
    nTopY = Math.max(top, nTopY * 0.98);
    strandsDirty = true;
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

  function spawnDust(x, y, z) {
    const i = dHead;
    dHead = (dHead + 1) % MAXD;
    const a = Math.random() * TAU, v = 0.12 + 0.25 * Math.random();
    dX[i] = x; dY[i] = Math.max(0.01, y); dZ[i] = z;
    dVX[i] = Math.cos(a) * v; dVZ[i] = Math.sin(a) * v; dVY[i] = 0.03 + 0.06 * Math.random();
    dAge[i] = 0; dLife[i] = 0.8 + 0.6 * Math.random(); dS[i] = 0.08 + 0.06 * Math.random();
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
  let strandsDirty = false;
  const TARGET = { x: 0, y: 0.42, z: 0 };
  const tmpV = new THREE.Vector3();

  /* ── scene (CPU side; built once, kept while the renderer comes and goes) ── */
  let S = null;
  function buildScene() {
    const disposables = [];
    const keep = (o) => { disposables.push(o); return o; };
    const scene = new THREE.Scene();
    const BG = C3(P.bg);
    scene.background = BG;
    scene.fog = new THREE.Fog(BG.clone(), 8, 15);
    const camera = new THREE.PerspectiveCamera(28, 4 / 3, 0.1, 60);

    // lights: soft key with shadows, cool rim, sky fill, and a warm light that follows the nozzle
    scene.add(new THREE.HemisphereLight(C3(mix(P.ink, P.cool, 0.35)), C3(mix(P.bg, [0, 0, 0], 0.4)), 0.55));
    const key = new THREE.DirectionalLight(C3([255, 243, 228]), 2.6);
    key.position.set(-2.6, 5.4, 3.4);
    key.target.position.set(0, 0.3, 0);
    key.castShadow = true;
    const sc = key.shadow.camera;
    sc.left = -1.9; sc.right = 1.9; sc.top = 1.9; sc.bottom = -1.7; sc.near = 2; sc.far = 12;
    key.shadow.bias = -0.0005; key.shadow.normalBias = 0.012; key.shadow.radius = 3;
    scene.add(key, key.target);
    const rim = new THREE.DirectionalLight(C3(P.cool), 0.9);
    rim.position.set(3.5, 2.6, -4.5);
    scene.add(rim);
    const warm = new THREE.PointLight(C3(mix(P.acc, P.hot, 0.3)), 0, 1.6, 2);
    scene.add(warm);

    /* textures */
    function canvasTex(w, h, draw, opt = {}) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      draw(c.getContext('2d'), w, h);
      const t = keep(new THREE.CanvasTexture(c));
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      if (opt.repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
      return t;
    }
    // concrete: drag marks along the bead, sand speckle, a few pores
    const beadTex = canvasTex(512, 128, (g, w, h) => {
      g.fillStyle = '#d9d9d9'; g.fillRect(0, 0, w, h);
      const r = mulberry32(41);
      for (let i = 0; i < 140; i++) {
        const y = r() * h, a = 0.03 + r() * 0.07, lw = 0.6 + r() * 1.6;
        g.strokeStyle = r() < 0.6 ? 'rgba(40,36,30,' + a.toFixed(3) + ')' : 'rgba(255,255,255,' + (a * 1.2).toFixed(3) + ')';
        g.lineWidth = lw;
        const x0 = r() * w, len = 40 + r() * 260;
        g.beginPath(); g.moveTo(x0, y); g.lineTo(x0 + len, y); g.stroke();
        if (x0 + len > w) { g.beginPath(); g.moveTo(x0 - w, y); g.lineTo(x0 + len - w, y); g.stroke(); }
      }
      const img = g.getImageData(0, 0, w, h), d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const v = (r() - 0.5) * 34;
        d[i] = clamp(d[i] + v, 0, 255); d[i + 1] = clamp(d[i + 1] + v, 0, 255); d[i + 2] = clamp(d[i + 2] + v, 0, 255);
      }
      g.putImageData(img, 0, 0);
      for (let i = 0; i < 160; i++) {
        const x = r() * w, y = r() * h, rr = 0.6 + r() * 1.3;
        g.fillStyle = r() < 0.65 ? 'rgba(30,26,22,0.4)' : 'rgba(255,255,255,0.35)';
        g.beginPath(); g.arc(x, y, rr, 0, TAU); g.fill();
      }
    }, { repeat: true });
    const glowTex = canvasTex(64, 64, (g) => {
      const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.18, 'rgba(255,255,255,0.6)');
      gr.addColorStop(0.45, 'rgba(255,255,255,0.16)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    });
    // print bed: steel plate with a fine grid and the planned toolpath, dashed
    const BED = { w: 2.9, d: 2.06, t: 0.07 };
    const bedTex = canvasTex(1024, 728, (g, w, h) => {
      const ppu = w / BED.w;
      const X = (x) => (x + BED.w / 2) * ppu, Z = (z) => (z + BED.d / 2) * ppu;
      g.fillStyle = css(mix(P.bg, P.muted, 0.3)); g.fillRect(0, 0, w, h);
      const r = mulberry32(5);
      for (let i = 0; i < 9000; i++) {
        g.fillStyle = r() < 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.035)';
        g.fillRect(r() * w, r() * h, 1.5, 1.5);
      }
      const lines = (step, al, lw) => {
        g.strokeStyle = css(P.ink, al); g.lineWidth = lw;
        g.beginPath();
        for (let x = -BED.w / 2 + step; x < BED.w / 2 - 1e-6; x += step) { g.moveTo(X(x), 0); g.lineTo(X(x), h); }
        for (let z = -BED.d / 2 + step; z < BED.d / 2 - 1e-6; z += step) { g.moveTo(0, Z(z)); g.lineTo(w, Z(z)); }
        g.stroke();
      };
      lines(0.1, 0.035, 1);
      lines(0.5, 0.07, 1.5);
      g.strokeStyle = css(P.ink, 0.16); g.lineWidth = 3; g.strokeRect(10, 10, w - 20, h - 20);
      // planned toolpath
      g.save();
      g.setLineDash([9, 7]);
      g.strokeStyle = css(P.acc, 0.38); g.lineWidth = 2;
      g.beginPath();
      for (let i = 0; i <= 200; i++) { pathAt(i / 200, po); const xx = X(po.x), zz = Z(po.z); if (i) g.lineTo(xx, zz); else g.moveTo(xx, zz); }
      g.stroke();
      g.restore();
      // origin cross
      g.strokeStyle = css(P.ink, 0.22); g.lineWidth = 2;
      g.beginPath(); g.moveTo(X(-0.06), Z(0)); g.lineTo(X(0.06), Z(0)); g.moveTo(X(0), Z(-0.06)); g.lineTo(X(0), Z(0.06)); g.stroke();
      // corner bolts
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const x = X(sx * (BED.w / 2 - 0.08)), z = Z(sz * (BED.d / 2 - 0.08));
        g.fillStyle = 'rgba(0,0,0,0.35)'; g.beginPath(); g.arc(x, z + 1.5, 7, 0, TAU); g.fill();
        g.fillStyle = css(mix(P.muted, P.ink, 0.3), 0.6); g.beginPath(); g.arc(x, z, 6, 0, TAU); g.fill();
      }
    });
    const FLW = 16, FLD = 12;
    const floorTex = canvasTex(1024, 768, (g, w, h) => {
      const ppu = w / FLW;
      g.fillStyle = css(mix(P.bg, P.ink, 0.05)); g.fillRect(0, 0, w, h);
      g.strokeStyle = css(P.ink, 0.045); g.lineWidth = 1.5;
      g.beginPath();
      for (let x = 0; x <= FLW; x += 0.5) { g.moveTo(x * ppu, 0); g.lineTo(x * ppu, h); }
      for (let z = 0; z <= FLD; z += 0.5) { g.moveTo(0, z * ppu); g.lineTo(w, z * ppu); }
      g.stroke();
      const gr = g.createRadialGradient(w / 2, h / 2, 1.6 * ppu, w / 2, h / 2, 6 * ppu);
      gr.addColorStop(0, css(P.bg, 0)); gr.addColorStop(1, css(P.bg, 0.95));
      g.fillStyle = gr; g.fillRect(0, 0, w, h);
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
        g.lineWidth = (2 * HW0 + s * 0.022) * ppu;
        trace(); g.stroke();
      }
    });

    /* materials */
    const U = {
      uNow: { value: 0 }, uCool: { value: COOL }, uGlow: { value: 2.4 },
      uRamp: { value: [] }, uPulseCol: { value: C3(mix(P.acc, P.hot, 0.5)).multiplyScalar(0.9) },
      uDangerCol: { value: C3(P.danger).multiplyScalar(0.9) },
      uL: { value: Array.from({ length: NL }, () => new THREE.Vector4(0, H0 / 2, HW0, 0)) },
      uM: { value: Array.from({ length: NL }, () => new THREE.Vector4()) },
      uLeanDir: { value: new THREE.Vector2(0, 1) },
      uHead: { value: new THREE.Vector4(-10, 0, 0, 0) },
      uHeadP: { value: new THREE.Vector4() },
    };
    U.uRamp.value = [P.conc, mix(P.conc, P.acc, 0.1), mix(mix(P.conc, P.acc, 0.55), [176, 74, 40], 0.18), P.acc, mix(P.acc, [255, 200, 120], 0.5), P.hot].map((c) => C3(c));
    const clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0.0004);
    const patchFrag = (sh) => {
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + HEAT_FRAG_PARS)
        .replace('#include <color_fragment>', HEAT_FRAG_COLOR)
        .replace('#include <roughnessmap_fragment>', HEAT_FRAG_ROUGH)
        .replace('#include <emissivemap_fragment>', HEAT_FRAG_EMIS);
    };
    const concCol = C3(P.conc);
    const mBead = keep(new THREE.MeshStandardMaterial({ color: concCol, map: beadTex, roughness: 0.9, metalness: 0, clippingPlanes: [clipPlane], clipShadows: true }));
    mBead.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + HEAT_VERT_PARS + BEAD_VERT_PARS)
        .replace('#include <beginnormal_vertex>', 'vec3 bPos, bNrm;\nbeadCalc(bPos, bNrm);\nvec3 objectNormal = bNrm;\n' +
          'vHeat = exp(-max(uNow - aT, 0.0) / uCool);\nvProfY = aProf.y;\nvPulse = uM[int(aLay.x + 0.5)].y;\nvDanger = uM[int(aLay.x + 0.5)].z;')
        .replace('#include <begin_vertex>', 'vec3 transformed = bPos;');
      patchFrag(sh);
    };
    mBead.customProgramCacheKey = () => 'fx3d-print-bead';
    const mBeadDepth = keep(new THREE.MeshDepthMaterial());
    mBeadDepth.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + BEAD_VERT_PARS)
        .replace('#include <begin_vertex>', 'vec3 bPos, bNrm;\nbeadCalc(bPos, bNrm);\nvec3 transformed = bPos;');
    };
    mBeadDepth.customProgramCacheKey = () => 'fx3d-print-bead-depth';
    const mSoft = keep(new THREE.MeshStandardMaterial({ color: concCol, map: beadTex, roughness: 0.9, metalness: 0, clippingPlanes: [clipPlane], clipShadows: true }));
    mSoft.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + HEAT_VERT_PARS + SOFT_VERT_PARS)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeat = exp(-max(uNow - aT, 0.0) / uCool);\nvProfY = aPY;\nvPulse = 0.0;\nvDanger = 0.0;');
      patchFrag(sh);
    };
    mSoft.customProgramCacheKey = () => 'fx3d-print-soft';
    const metal = mix(P.bg, P.muted, 0.5);
    const mMetal = keep(new THREE.MeshStandardMaterial({ color: C3(metal), roughness: 0.42, metalness: 0.55 }));
    const mDark = keep(new THREE.MeshStandardMaterial({ color: C3(mix(P.bg, P.muted, 0.22)), roughness: 0.6, metalness: 0.4 }));
    const mSteel = keep(new THREE.MeshStandardMaterial({ color: C3(mix(P.muted, P.ink, 0.35)), roughness: 0.3, metalness: 0.85 }));
    const mHose = keep(new THREE.MeshStandardMaterial({ color: C3(mix(P.bg, [0, 0, 0], 0.3)), roughness: 0.55, metalness: 0 }));
    const mAcc = keep(new THREE.MeshStandardMaterial({ color: C3(P.acc), emissive: C3(P.acc), emissiveIntensity: 0.6, roughness: 0.5 }));
    const mLed = keep(new THREE.MeshBasicMaterial({ color: C3(P.acc) }));
    mLed.toneMapped = false;
    const mStream = keep(new THREE.MeshBasicMaterial({ color: C3(mix(P.acc, P.hot, 0.55)), transparent: true, opacity: 0 }));
    mStream.toneMapped = false;

    const geo = (g) => keep(g);
    const box = (w, h, d, mat, x, y, z, parent, cast = true) => {
      const m = new THREE.Mesh(geo(new THREE.BoxGeometry(w, h, d)), mat);
      m.position.set(x, y, z); m.castShadow = cast; m.receiveShadow = true;
      parent.add(m);
      return m;
    };

    /* floor and bed */
    const floor = new THREE.Mesh(geo(new THREE.PlaneGeometry(FLW, FLD)), keep(new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.95 })));
    floor.rotation.x = -Math.PI / 2; floor.position.y = -BED.t; floor.receiveShadow = true;
    scene.add(floor);
    {
      const sideM = keep(new THREE.MeshStandardMaterial({ color: C3(mix(P.bg, P.muted, 0.2)), roughness: 0.55, metalness: 0.5 }));
      const topM = keep(new THREE.MeshStandardMaterial({ map: bedTex, roughness: 0.62, metalness: 0.25 }));
      const bed = new THREE.Mesh(geo(new THREE.BoxGeometry(BED.w, BED.t, BED.d)), [sideM, sideM, topM, sideM, sideM, sideM]);
      bed.position.y = -BED.t / 2; bed.receiveShadow = true;
      scene.add(bed);
    }
    const aoMat = keep(new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, opacity: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    const ao = new THREE.Mesh(geo(new THREE.PlaneGeometry(AOW, AOD)), aoMat);
    ao.rotation.x = -Math.PI / 2; ao.position.y = 0.001; ao.renderOrder = 1;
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
            uv[v * 2] = (r / NS) * PLEN * 2.2; uv[v * 2 + 1] = PROF.py[j] * 0.06 + i * 0.137;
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
          aPY.push(PROF.py[j]); uv.push(s * 0.1, PROF.py[j] * 0.06);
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

    // collapsed layers: one mesh for every strand, rebuilt each frame while they move
    const MAXR = 1500;
    const softGeo = geo(new THREE.BufferGeometry());
    const sPos = new Float32Array(MAXR * NPR * 3), sNrm = new Float32Array(MAXR * NPR * 3);
    const sT = new Float32Array(MAXR * NPR), sPY = new Float32Array(MAXR * NPR), sUV = new Float32Array(MAXR * NPR * 2);
    const sIdx = new Uint32Array(MAXR * NPR * 6);
    {
      const mk = (a, n) => { const b = new THREE.BufferAttribute(a, n); b.setUsage(THREE.DynamicDrawUsage); return b; };
      softGeo.setAttribute('position', mk(sPos, 3));
      softGeo.setAttribute('normal', mk(sNrm, 3));
      softGeo.setAttribute('aT', mk(sT, 1));
      softGeo.setAttribute('aPY', mk(sPY, 1));
      softGeo.setAttribute('uv', mk(sUV, 2));
      softGeo.setIndex(mk(sIdx, 1));
      softGeo.setDrawRange(0, 0);
    }
    const soft = new THREE.Mesh(softGeo, mSoft);
    soft.castShadow = true; soft.receiveShadow = true; soft.frustumCulled = false; soft.visible = false;
    work.add(soft);

    // glow along the fresh bead, the hot nozzle tip, and heat motes: additive points
    const NG = 18, NPTS = NG + 2 + MAXM;
    const gPos = new Float32Array(NPTS * 3), gCol = new Float32Array(NPTS * 3), gSize = new Float32Array(NPTS);
    const ptGeo = geo(new THREE.BufferGeometry());
    {
      const mk = (a, n) => { const b = new THREE.BufferAttribute(a, n); b.setUsage(THREE.DynamicDrawUsage); return b; };
      ptGeo.setAttribute('position', mk(gPos, 3));
      ptGeo.setAttribute('aCol', mk(gCol, 3));
      ptGeo.setAttribute('aSize', mk(gSize, 1));
      ptGeo.setDrawRange(0, 0);
    }
    const ptMat = keep(new THREE.ShaderMaterial({
      uniforms: { uTex: { value: glowTex }, uScale: { value: 300 } },
      vertexShader: PT_VERT, fragmentShader: PT_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    const pts = new THREE.Points(ptGeo, ptMat);
    pts.frustumCulled = false; pts.renderOrder = 4;
    work.add(pts);
    const duPos = new Float32Array(MAXD * 3), duA = new Float32Array(MAXD), duSize = new Float32Array(MAXD);
    const dustGeo = geo(new THREE.BufferGeometry());
    {
      const mk = (a, n) => { const b = new THREE.BufferAttribute(a, n); b.setUsage(THREE.DynamicDrawUsage); return b; };
      dustGeo.setAttribute('position', mk(duPos, 3));
      dustGeo.setAttribute('aA', mk(duA, 1));
      dustGeo.setAttribute('aSize', mk(duSize, 1));
      dustGeo.setDrawRange(0, 0);
    }
    const dc = mix(P.conc, P.bg, 0.25);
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

    S = { scene, camera, key, warm, U, work, bead, beadGeo, capEnd, capStart, soft, softGeo, sPos, sNrm, sT, sPY, sUV, sIdx, MAXR,
      dust, dustGeo, dustMat, duPos, duA, duSize,
      pts, ptGeo, ptMat, gPos, gCol, gSize, NG, NPTS, bridge, carriage, head, stream, mStream, mLed, aoMat, BOUNDS, disposables, env: null,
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

  function makeRenderer() {
    if (!S) buildScene();
    const cv = document.createElement('canvas');
    const r = new THREE.WebGLRenderer({ canvas: cv, antialias: true, powerPreference: 'high-performance' });
    if (!r.getContext()) throw new Error('no WebGL context');
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.localClippingEnabled = true;
    cv.className = 'fx3d-stage';
    cv.setAttribute('aria-hidden', 'true');
    cv.dataset.engine = 'three.js r' + THREE.REVISION;
    cv.addEventListener('webglcontextlost', onLost, false);
    cv.addEventListener('click', restart);
    renderer = r;
    canvas = cv;
    if (RoomEnvironment) {
      try {
        const pm = new THREE.PMREMGenerator(r);
        const room = new RoomEnvironment();
        S.env = pm.fromScene(room, 0.04).texture;
        S.scene.environment = S.env;
        S.scene.environmentIntensity = 0.28;
        if (room.dispose) room.dispose();
        pm.dispose();
      } catch (err) { S.env = null; S.scene.environment = null; }
    }
    el.insertBefore(cv, poster.nextSibling);
    layout();
    tDirtyAll = true;
    strandsDirty = true;
    renderNow();
  }

  function ensureRenderer() {
    if (renderer || dead) return;
    try { makeRenderer(); }
    catch (err) {
      console.warn('[print3d] WebGL figure failed; showing the 2D figure.', err);
      setTimeout(() => fallback(el), 0);
      return;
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
    if (keepStill) snapshot();
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    const r = renderer, cv = canvas;
    renderer = null; canvas = null;
    cv.removeEventListener('webglcontextlost', onLost, false);
    cv.removeEventListener('click', restart);
    try {
      if (S.key.shadow.map) { S.key.shadow.map.dispose(); S.key.shadow.map = null; }
      if (S.env) { S.env.dispose(); S.env = null; S.scene.environment = null; }
      r.dispose();
      r.forceContextLoss();
    } catch (err) { /* ignore */ }
    cv.remove();
  }

  function onLost(e) {
    e.preventDefault();
    // The browser took the context (memory pressure, too many contexts): keep the still and try
    // again once the card is near and visible. After repeated losses, use the 2D figure.
    losses++;
    console.warn('[print3d] WebGL context lost.');
    releaseRenderer(false);
    if (losses > 2) { setTimeout(() => fallback(el), 0); return; }
    setTimeout(() => { if (!dead && near && docVisible) ensureRenderer(); }, 800);
  }

  /* ── layout ────────────────────────────────────────── */
  function placeCamera() {
    const az = 0.56 + parX * 0.07, elv = 0.47 - parY * 0.04, dist = 6.2;
    const cam = S.camera, T = TARGET;
    const sx = rm ? 0 : shk * Math.sin(clock * 71), sy = rm ? 0 : shk * Math.cos(clock * 53) * 0.7;
    cam.position.set(T.x + dist * Math.cos(elv) * Math.sin(az) + sx, T.y + dist * Math.sin(elv) + sy, T.z + dist * Math.cos(elv) * Math.cos(az));
    cam.lookAt(T.x + sx * 0.5, T.y + sy * 0.5, T.z);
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
    dpr = Math.min(small ? 1.5 : 2, window.devicePixelRatio || 1);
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
        const ms = small ? 1024 : 2048;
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
  const RINGS_C = new Float32Array((NPT * 2 + 8) * 4);   // scratch: smoothed strand centreline (x, y, z, t)
  function syncScene() {
    const U = S.U;
    U.uNow.value = now;
    const n = standCount();
    computeStack(n);
    for (let i = 0; i < NL; i++) {
      U.uL.value[i].set(zc[i], hh[i], hwL[i], lean[i]);
      U.uM.value[i].set(bow[i], pulse[i], danger[i], 0);
    }
    U.uLeanDir.value.set(leanX, leanZ);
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
        m.position.set(po.x + po.nx * bow[i] * po.flex + leanX * lean[i], zc[i], po.z + po.nz * bow[i] * po.flex + leanZ * lean[i]);
        m.rotation.set(0, Math.atan2(-po.tz * dir, po.tx * dir), 0);
        m.scale.set(capL, hh[i], hw);
        m.visible = true;
        const a = m.geometry.attributes.aT;
        if (a.array[0] !== t) { a.array.fill(t); a.needsUpdate = true; }
      };
      place(S.capEnd, prt, 1, mode === PRINT ? 1e6 : tStop);
      place(S.capStart, 0, -1, aTarr[i * VPL]);
    } else { S.capEnd.visible = false; S.capStart.visible = false; }

    // fallen layers
    const showSoft = broke && nN > 0 && (mode === COLLAPSE || (mode === CLEAR && clearFrom === COLLAPSE));
    S.soft.visible = showSoft;
    if (showSoft && strandsDirty) { buildStrands(); strandsDirty = false; }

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
    S.mStream.opacity = clamp(extrA, 0, 1);
    S.stream.visible = extrA > 0.03;
    let ledA, red = false;
    if (mode === COLLAPSE) { red = true; ledA = 0.5 + 0.5 * Math.sin(clock * 22); }
    else if (mode === PRINT) ledA = 0.55 + 0.45 * Math.sin(clock * 5);
    else if (mode === DONE) ledA = 1;
    else ledA = 0.25;
    S.mLed.color.copy(red ? S.ledRed : S.ledAcc).multiplyScalar(0.25 + 0.95 * ledA);

    // glow along the fresh bead, the hot tip and the motes; a warm light near the nozzle
    let gi = 0, heatSum = 0;
    const G = S.gPos, GC = S.gCol, GS = S.gSize, acc = P.acc, hot = P.hot;
    if (mode === PRINT && extrA > 0.01) {
      const i = k;
      for (let g = 0; g < S.NG; g++) {
        const uu = headU - g * 0.018;
        if (uu < 0) break;
        const ht = heatAt(ringT(i, uu));
        if (ht < 0.12) continue;
        pathAt(uu, po);
        G[gi * 3] = po.x; G[gi * 3 + 1] = zc[i] + hh[i] * 0.2; G[gi * 3 + 2] = po.z;
        const a = ht * ht * ht * 0.22;
        GC[gi * 3] = acc[0] / 255 * a; GC[gi * 3 + 1] = acc[1] / 255 * a * 0.85; GC[gi * 3 + 2] = acc[2] / 255 * a * 0.7;
        GS[gi] = 0.2 + 0.06 * ht;
        heatSum += ht;
        gi++;
      }
    }
    {
      const ta = 0.15 + 0.85 * extrA;
      G[gi * 3] = nozX; G[gi * 3 + 1] = tipY - 0.01; G[gi * 3 + 2] = nozZ;
      GC[gi * 3] = hot[0] / 255 * ta * 0.7; GC[gi * 3 + 1] = hot[1] / 255 * ta * 0.62; GC[gi * 3 + 2] = hot[2] / 255 * ta * 0.5;
      GS[gi] = 0.09; gi++;
      G[gi * 3] = nozX; G[gi * 3 + 1] = tipY - 0.01; G[gi * 3 + 2] = nozZ;
      GC[gi * 3] = acc[0] / 255 * ta * 0.35; GC[gi * 3 + 1] = acc[1] / 255 * ta * 0.3; GC[gi * 3 + 2] = acc[2] / 255 * ta * 0.25;
      GS[gi] = 0.36; gi++;
    }
    if (!rm) {
      for (let m = 0; m < MAXM; m++) {
        if (!mOn[m]) continue;
        const f = mAge[m] / mLife[m];
        const a = Math.sin(Math.PI * Math.sqrt(f)) * mH[m] * mH[m] * 0.8;
        if (a < 0.01) continue;
        G[gi * 3] = mX[m]; G[gi * 3 + 1] = mY[m]; G[gi * 3 + 2] = mZ[m];
        GC[gi * 3] = hot[0] / 255 * a; GC[gi * 3 + 1] = hot[1] / 255 * a * 0.8; GC[gi * 3 + 2] = hot[2] / 255 * a * 0.55;
        GS[gi] = mS[m] * (1 - f * 0.5);
        gi++;
      }
    }
    S.ptGeo.setDrawRange(0, gi);
    for (const nm of ['position', 'aCol', 'aSize']) { const a = S.ptGeo.attributes[nm]; a.clearUpdateRanges(); a.addUpdateRange(0, Math.max(1, gi) * a.itemSize); a.needsUpdate = true; }
    S.warm.position.set(nozX, Math.max(0.05, beadTop + 0.1), nozZ + 0.05);
    S.warm.intensity = (0.25 * extrA + 0.08 * Math.min(1, heatSum / 6)) * 3.2;

    placeCamera();
    S.ptMat.uniforms.uScale.value = (H * dpr) * 0.5 * S.camera.projectionMatrix.elements[5];
    S.dustMat.uniforms.uScale.value = S.ptMat.uniforms.uScale.value;
    let di = 0;
    for (let i = 0; i < MAXD; i++) {
      if (!dOn[i]) continue;
      const f = dAge[i] / dLife[i];
      S.duPos[di * 3] = dX[i]; S.duPos[di * 3 + 1] = dY[i]; S.duPos[di * 3 + 2] = dZ[i];
      S.duA[di] = 0.32 * Math.sin(Math.PI * Math.sqrt(f)) * (1 - f);
      S.duSize[di] = dS[i] * (1 + 2.2 * f);
      di++;
    }
    S.dust.visible = di > 0;
    if (di > 0) {
      S.dustGeo.setDrawRange(0, di);
      for (const nm of ['position', 'aA', 'aSize']) { const a = S.dustGeo.attributes[nm]; a.clearUpdateRanges(); a.addUpdateRange(0, di * a.itemSize); a.needsUpdate = true; }
    }
  }

  // Tube meshes for the strands: Catmull-Rom smoothed centrelines, the bead profile swept along
  // them, rounded ends; the profile flattens a little once a strand lands.
  function buildStrands() {
    const P3 = S.sPos, N3 = S.sNrm, ST = S.sT, SPY = S.sPY, SUV = S.sUV, IX = S.sIdx;
    const PH = [Math.PI / 2, 1.05, 0.55];
    let ring = 0, ii = 0;
    const g = S.softGeo;
    const rebuildIdx = g.userData.gen !== strandGen;
    for (let n = 0; n < nN; n++) {
      const o = n * NPT, c = nC[n];
      const land = nLand[n];
      const hw = nHw[n] * (1 + 0.16 * land), hhN = nTh[n] * 0.5 * OVER * (1 - 0.16 * land);
      const m = 2 * c - 1;
      if (ring + m + 6 > S.MAXR) break;
      for (let i = 0; i < c; i++) {
        const a = o + i, w0 = 2 * i * 4;
        RINGS_C[w0] = nX[a]; RINGS_C[w0 + 1] = nY[a]; RINGS_C[w0 + 2] = nZ[a]; RINGS_C[w0 + 3] = nT[a];
        if (i < c - 1) {
          const i0 = o + Math.max(0, i - 1), i3 = o + Math.min(c - 1, i + 2), b = a + 1;
          const w = (2 * i + 1) * 4;
          RINGS_C[w] = 0.5625 * (nX[a] + nX[b]) - 0.0625 * (nX[i0] + nX[i3]);
          RINGS_C[w + 1] = 0.5625 * (nY[a] + nY[b]) - 0.0625 * (nY[i0] + nY[i3]);
          RINGS_C[w + 2] = 0.5625 * (nZ[a] + nZ[b]) - 0.0625 * (nZ[i0] + nZ[i3]);
          RINGS_C[w + 3] = 0.5 * (nT[a] + nT[b]);
        }
      }
      const r0 = ring;
      let sx = 0, sz = 1, arc = 0;
      const writeRing = (cx, cy, cz, tx, ty, tz, scl, off, capDir, t, arcV) => {
        // frame: S horizontal and perpendicular to the tangent, U = T x S
        let ax = tz, az = -tx;
        const al = Math.hypot(ax, az);
        if (al > 1e-4) { ax /= al; az /= al; sx = ax; sz = az; } else { ax = sx; az = sz; }
        const ux = ty * az, uy = tz * ax - tx * az, uz = -ty * ax;
        const ul = Math.hypot(ux, uy, uz) || 1;
        const Ux = ux / ul, Uy = uy / ul, Uz = uz / ul;
        const bx = cx + tx * off, by = cy + ty * off, bz = cz + tz * off;
        const base = ring * NPR;
        const sn = capDir ? Math.sqrt(Math.max(0, 1 - scl * scl)) : 0;
        for (let j = 0; j < NPR; j++) {
          const lx = PROF.px[j] * hw * scl, ly = PROF.py[j] * hhN * scl;
          const v = (base + j) * 3;
          P3[v] = bx + ax * lx + Ux * ly; P3[v + 1] = by + Uy * ly; P3[v + 2] = bz + az * lx + Uz * ly;
          let nx = ax * PROF.nx[j] / hw + Ux * PROF.ny[j] / hhN, ny = Uy * PROF.ny[j] / hhN, nz = az * PROF.nx[j] / hw + Uz * PROF.ny[j] / hhN;
          const nl = Math.hypot(nx, ny, nz) || 1;
          nx = nx / nl * scl + tx * capDir * sn; ny = ny / nl * scl + ty * capDir * sn; nz = nz / nl * scl + tz * capDir * sn;
          const nl2 = Math.hypot(nx, ny, nz) || 1;
          N3[v] = nx / nl2; N3[v + 1] = ny / nl2; N3[v + 2] = nz / nl2;
          if (rebuildIdx) { ST[base + j] = t; SPY[base + j] = PROF.py[j]; SUV[(base + j) * 2] = arcV; SUV[(base + j) * 2 + 1] = PROF.py[j] * 0.06 + n * 0.21; }
        }
        ring++;
      };
      const T = [0, 0, 0];
      const tan = (w) => {
        const a = Math.max(0, w - 1) * 4, b = Math.min(m - 1, w + 1) * 4;
        const tx = RINGS_C[b] - RINGS_C[a], ty = RINGS_C[b + 1] - RINGS_C[a + 1], tz = RINGS_C[b + 2] - RINGS_C[a + 2];
        const l = Math.hypot(tx, ty, tz) || 1;
        T[0] = tx / l; T[1] = ty / l; T[2] = tz / l;
      };
      const capL = hw * 0.95;
      tan(0);
      for (const ph of PH) writeRing(RINGS_C[0], RINGS_C[1], RINGS_C[2], T[0], T[1], T[2], Math.cos(ph), -Math.sin(ph) * capL, -1, RINGS_C[3], 0);
      for (let w = 0; w < m; w++) {
        tan(w);
        if (w > 0) arc += Math.hypot(RINGS_C[w * 4] - RINGS_C[(w - 1) * 4], RINGS_C[w * 4 + 2] - RINGS_C[(w - 1) * 4 + 2]);
        writeRing(RINGS_C[w * 4], RINGS_C[w * 4 + 1], RINGS_C[w * 4 + 2], T[0], T[1], T[2], 1, 0, 0, RINGS_C[w * 4 + 3], arc * 2.2);
      }
      tan(m - 1);
      const e = (m - 1) * 4;
      for (let p = PH.length - 1; p >= 0; p--) writeRing(RINGS_C[e], RINGS_C[e + 1], RINGS_C[e + 2], T[0], T[1], T[2], Math.cos(PH[p]), Math.sin(PH[p]) * capL, 1, RINGS_C[e + 3], arc * 2.2);
      if (rebuildIdx) {
        for (let r = r0; r < ring - 1; r++) for (let j = 0; j < NPR; j++) {
          const a = r * NPR + j, cc = r * NPR + (j + 1) % NPR, b = a + NPR, d = cc + NPR;
          IX[ii++] = a; IX[ii++] = cc; IX[ii++] = b;
          IX[ii++] = b; IX[ii++] = cc; IX[ii++] = d;
        }
      }
    }
    const nv = ring * NPR;
    for (const nm of ['position', 'normal']) { const a = g.attributes[nm]; a.clearUpdateRanges(); a.addUpdateRange(0, Math.max(1, nv) * a.itemSize); a.needsUpdate = true; }
    if (rebuildIdx) {
      for (const nm of ['aT', 'aPY', 'uv']) { const a = g.attributes[nm]; a.clearUpdateRanges(); a.addUpdateRange(0, Math.max(1, nv) * a.itemSize); a.needsUpdate = true; }
      g.index.clearUpdateRanges(); g.index.addUpdateRange(0, Math.max(1, ii)); g.index.needsUpdate = true;
      g.setDrawRange(0, ii);
      g.userData.gen = strandGen;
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
    const n = standCount();
    const x0 = colX - gX, lim = x0 + colW * 0.8;
    const ax = PA + HW0, az = PB;
    const yGround = projY(ax, 0, az);
    const labelY = Math.max(hintB + 16, projY(ax, NL * H0, az) - 14);
    g.font = FONT;
    g.textBaseline = 'alphabetic';
    g.fillStyle = css(P.muted);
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
    renderer.render(S.scene, S.camera);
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
      if (mode === COLLAPSE && broke && ct - YIELD > 1.6) break;
      if (mode === DONE || mode === CLEAR) break;
    }
    extrA = mode === PRINT ? 1 : 0;
    shk = 0;
    strandsDirty = true;
    renderNow();
  }

  /* ── loop ──────────────────────────────────────────── */
  const running = () => !!renderer && !dead && onScreen && docVisible && !rm && W > 0;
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
    if (S) S.disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    [poster, vig, gauge, hint, ui].forEach((nd) => nd.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  showSpeed();
  // Open mid-print, so the first glimpse already shows a few layers and the glow-to-grey gradient.
  const preroll = () => { resetPrint(); if (!rm) for (let i = 0; i < 330; i++) update(1 / 60); };
  preroll();

  const ro = new ResizeObserver(() => {
    if (!layout() || !renderer) return;
    if (rm) renderStill();
    else if (!raf) renderNow();
  });
  ro.observe(el);
  observers.push(ro);

  // GPU budget: build the renderer within about a viewport of the screen, drop it (and its
  // context) beyond about two, and keep the simulation and a still meanwhile.
  const ioNear = new IntersectionObserver((es) => {
    if (!es[es.length - 1].isIntersecting) return;
    near = true;
    if (!renderer) { ensureRenderer(); if (renderer && rm) renderStill(); }
  }, { rootMargin: '100% 0px' });
  const ioFar = new IntersectionObserver((es) => {
    if (es[es.length - 1].isIntersecting) return;
    near = false;
    releaseRenderer(true);
  }, { rootMargin: '200% 0px' });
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
