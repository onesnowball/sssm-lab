/* Seismic response, three.js edition, for the SSSM Lab site.
   A numerical model: a foundation block carrying a prestressed concrete containment and a
   three-storey RC frame is moved by a synthetic ground motion, or by hand (drag the ground,
   or use the arrow keys). Illustrative only; no test or record is depicted.
   Frame: lumped-mass shear building, 3 DOF, Rayleigh damping, Newmark average acceleration
   at 600 Hz, with a mild secant stiffness loss once a storey drifts past ~0.6 %.
   Containment: a stiff single-degree-of-freedom shell. Base: displacement follows the record
   through a stiff second-order filter, which gives a smooth base acceleration.
   Falls back to the 2D canvas figure (assets/fx/shake.js, window.FX2D.shake) whenever
   three.js or a WebGL context is unavailable, so the card is never blank.
   Setup (context, environment, canvas textures, uploads, shader compiles) runs in short chunks
   through assets/fx/fx-sched.js, one figure at a time, so scrolling never stalls on it. */

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="shake"]'));

const TAU = Math.PI * 2;
const G = 9.81;
const H_SUB = 1 / 600;                    // physics substep, s
const REC_RATE = 600, REC_DUR = 7.6;      // synthetic ground motion
const SAMPLE_DT = 1 / 60, STRIP_SEC = 6, NS = 420, STRIP_N = STRIP_SEC * 60;

// Frame, prototype units: unit floor masses, storey height H_ST m, T1 = 0.55 s.
const H_ST = 3.0;
const W1 = TAU / 0.55;
const KS = Math.pow(W1 / (2 * Math.sin(Math.PI / 14)), 2);       // storey stiffness / floor mass
const W2 = 2 * Math.sqrt(KS) * Math.sin(3 * Math.PI / 14);
const ZETA = 0.025;                                              // Rayleigh, modes 1 and 2
const RA0 = 2 * ZETA * W1 * W2 / (W1 + W2), RA1 = 2 * ZETA / (W1 + W2);
const C00 = RA0 + 2 * RA1 * KS, C01 = -RA1 * KS, C11 = C00, C12 = C01, C22 = RA0 + RA1 * KS;
const DMG_0 = 0.006, DMG_SPAN = 0.025, DMG_K = 0.35;
// Containment: T = 0.16 s, 5 %.
const WC = TAU / 0.16, ZC = 0.05, CCN = 2 * ZC * WC;
// Base: stiff filter while a record plays, soft centring spring otherwise, hand spring when pushed.
const WS_HI = TAU * 12, ZS_HI = 0.72, WS_LO = TAU * 1.5, ZS_LO = 0.32;
const WH = TAU * 4.2, ZH = 0.85;
const HAND_A = 1 - Math.exp(-H_SUB / 0.035);

// Drawing scales (scene units of the drawn model).
const BASE_W = 4.3, BASE_D = 2.3, BASE_T = 0.24, BASE_TOP = BASE_T;
const HS = 0.5;                            // drawn storey height
const EXAG = 10;                           // drawn drift ratio / computed drift ratio
const DISP = HS / H_ST * EXAG;             // scene units per metre of storey displacement
const ROOF_SAT = 0.34;
const TV = 3.0, TX_LIM = 0.3;              // base: scene units per metre, soft travel limit
const HAND_LIM = 0.06;                     // m, base travel by hand
const CONT_EXAG = 5.0;
const ACC_FS = 6.0, DR_FS = 0.015;         // seismogram full scale: m/s², roof drift ratio
const PGA_MIN = 0.05, PGA_MAX = 0.8, PGA_DEF = 0.3;
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';

const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let uid = 0;

// The shared setup scheduler; if it cannot load, setup simply runs unscheduled.
const SCHED_FALLBACK = {
  slot: () => Promise.resolve(() => {}),
  yieldToMain: () => new Promise((r) => setTimeout(r, 0)),
};
const loadSched = () => import('./fx-sched.js').catch(() => SCHED_FALLBACK);

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  NODES.forEach((el) => { if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn('[shake3d] three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let RoomEnvironment = null;
  try { ({ RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js')); } catch (err) { /* optional */ }
  const S = await loadSched();
  for (const el of NODES) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    // three.js is here; setup starts once the card is within ~2 viewports, in its scheduler slot
    // ('waiting' also tells shake.js's safety net that this card is not stuck)
    el.dataset.fx3d = 'waiting';
    whenNear(el, () => {
      if (el.dataset.fxMounted) return;
      mount(el, THREE, RoomEnvironment, S).catch((err) => {
        console.warn('[shake3d] WebGL figure failed; showing the 2D figure.', err);
        fallback(el);
      });
    });
  }
}

function whenNear(el, fn) {
  if (!('IntersectionObserver' in window)) { fn(); return; }
  const io = new IntersectionObserver((es) => {
    if (!es[es.length - 1].isIntersecting) return;
    io.disconnect();
    fn();
  }, { rootMargin: '200% 0px' });
  io.observe(el);
}

// Shader programs for every material in `scene`, a few at a time, so each batch's synchronous part
// stays short (the driver links them off the main thread where KHR_parallel_shader_compile exists).
// Each material is compiled on a stand-in that shares its geometry, with `scene`'s lights and fog,
// so the program is the one the real object will use.
async function compileBatched(THREE, r, scene, camera, Y, per = 4, alive = null) {
  const jobs = [], seen = new Set();
  scene.traverse((o) => {
    if (!o.material || !(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      const kind = o.isInstancedMesh ? (o.instanceColor ? 'ic' : 'i') : o.isSprite ? 's' : o.type;
      if (seen.has(m.uuid + kind)) continue;
      seen.add(m.uuid + kind);
      let p;
      if (o.isInstancedMesh) { p = new THREE.InstancedMesh(o.geometry, m, 1); p.instanceColor = o.instanceColor; }
      else if (o.isSprite) p = new THREE.Sprite(m);
      else p = new o.constructor(o.geometry, m);
      jobs.push(p);
    }
  });
  for (let i = 0; i < jobs.length; i += per) {
    if (alive && !alive()) return;
    const tmp = new THREE.Scene();
    jobs.slice(i, i + per).forEach((p) => tmp.add(p));
    await r.compileAsync(tmp, camera, scene);
    await Y();
  }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  if (el.dataset.fxMounted) return;
  if (window.FX2D && typeof window.FX2D.shake === 'function') window.FX2D.shake(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mul = (a, f) => [a[0] * f, a[1] * f, a[2] * f];
const css = (c, al) => 'rgba(' + clamp(Math.round(c[0]), 0, 255) + ',' + clamp(Math.round(c[1]), 0, 255) + ',' +
  clamp(Math.round(c[2]), 0, 255) + ',' + (al == null ? 1 : +al.toFixed(3)) + ')';
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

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
function softLim(x, L) {
  const a = Math.abs(x), k0 = 0.7 * L;
  if (a <= k0) return x;
  const y = k0 + 0.3 * L * Math.tanh((a - k0) / (0.3 * L));
  return x < 0 ? -y : y;
}
function rrect(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.arcTo(x + w, y, x + w, y + r, r);
  c.lineTo(x + w, y + h - r); c.arcTo(x + w, y + h, x + w - r, y + h, r);
  c.lineTo(x + r, y + h); c.arcTo(x, y + h, x, y + h - r, r);
  c.lineTo(x, y + r); c.arcTo(x, y, x + r, y, r); c.closePath();
}

/* ── synthetic ground motion ───────────────────────── */
// Base displacement command: band-limited sum of sinusoids (Kanai-Tajimi shaped, high-passed),
// each with its own smooth envelope; low frequencies arrive later and linger.
function smoother(x) { return x <= 0 ? 0 : x >= 1 ? 1 : x * x * x * (x * (6 * x - 15) + 10); }
function envl(t, tr, ts, td) {
  if (t <= 0) return 0;
  if (t < tr) return smoother(t / tr);
  const q = t - tr - ts;
  if (q <= 0) return 1;
  const z = q / td;
  return Math.exp(-z * z);
}
function makeRecord(seed) {
  const rnd = mulberry32((Math.imul(seed, 2654435761) >>> 0) || 1);
  const n = 34, fMin = 0.45, fMax = 15, lr = Math.log(fMax / fMin);
  const fg = 1.6 + 1.4 * rnd(), zg = 0.6 + 0.25 * rnd(), ff = 0.42, zf = 0.8;
  const tr = 0.9 + 0.5 * rnd(), ts = 1.3 + 0.8 * rnd();
  const om = new Float64Array(n), A = new Float64Array(n), ph = new Float64Array(n);
  const dl = new Float64Array(n), td = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const u = (i + 0.2 + 0.6 * rnd()) / n, f = fMin * Math.exp(lr * u);
    const r2 = (f / fg) * (f / fg), kt = (1 + 4 * zg * zg * r2) / ((1 - r2) * (1 - r2) + 4 * zg * zg * r2);
    const q2 = (f / ff) * (f / ff), cp = q2 * q2 / ((1 - q2) * (1 - q2) + 4 * zf * zf * q2);
    const a = Math.sqrt(kt * cp * f * lr / n) * (0.55 + 0.9 * rnd()), w = TAU * f;
    om[i] = w; A[i] = a / (w * w); ph[i] = TAU * rnd();
    dl[i] = 0.7 * (1 - u); td[i] = 1.0 + 1.3 * (1 - u);
  }
  const N = Math.ceil(REC_DUR * REC_RATE) + 2, d = new Float32Array(N);
  for (let s = 0; s < N; s++) {
    const t = s / REC_RATE;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const te = t - dl[i];
      if (te > 0) sum += A[i] * envl(te, tr, ts, td[i]) * Math.sin(om[i] * t + ph[i]);
    }
    const tt = REC_DUR - t;
    if (tt < 1.2) sum *= tt <= 0 ? 0 : 0.5 - 0.5 * Math.cos(Math.PI * tt / 1.2);
    d[s] = sum;
  }
  return d;
}

/* ── structural models ─────────────────────────────── */
function makeFrame() {
  return {
    u: new Float64Array(3), v: new Float64Array(3), a: new Float64Array(3),
    k: Float64Array.of(KS, KS, KS), Ki: new Float64Array(9),
    pk: new Float64Array(3), D: new Float64Array(3), dirty: true, elastic: false,
  };
}
function clearDamage(f) { f.pk.fill(0); f.D.fill(0); f.k.fill(KS); f.dirty = true; }
// Newmark average acceleration (beta 1/4, gamma 1/2): effective stiffness K + 4M/h^2 + 2C/h.
function rebuildFrame(f, h) {
  const c1 = 4 / (h * h), c2 = 2 / h, k1 = f.k[0], k2 = f.k[1], k3 = f.k[2];
  const a = k1 + k2 + c1 + c2 * C00, b = -k2 + c2 * C01;
  const d = k2 + k3 + c1 + c2 * C11, e = -k3 + c2 * C12, g = k3 + c1 + c2 * C22;
  // symmetric [[a, b, 0], [b, d, e], [0, e, g]]
  const A = d * g - e * e, B = -(b * g), Cc = b * e;
  const det = a * A + b * B;
  const Dd = a * g, E = -(a * e), F = a * d - b * b, Ki = f.Ki;
  Ki[0] = A / det; Ki[1] = B / det; Ki[2] = Cc / det;
  Ki[3] = B / det; Ki[4] = Dd / det; Ki[5] = E / det;
  Ki[6] = Cc / det; Ki[7] = E / det; Ki[8] = F / det;
  f.dirty = false;
}
function stepFrame(f, ag, h) {
  if (f.dirty) rebuildFrame(f, h);
  const u = f.u, v = f.v, a = f.a, c1 = 4 / (h * h), c3 = 4 / h, c2 = 2 / h;
  const w0 = c2 * u[0] + v[0], w1 = c2 * u[1] + v[1], w2 = c2 * u[2] + v[2];
  const r0 = -ag + c1 * u[0] + c3 * v[0] + a[0] + C00 * w0 + C01 * w1;
  const r1 = -ag + c1 * u[1] + c3 * v[1] + a[1] + C01 * w0 + C11 * w1 + C12 * w2;
  const r2 = -ag + c1 * u[2] + c3 * v[2] + a[2] + C12 * w1 + C22 * w2;
  const K = f.Ki;
  const n0 = K[0] * r0 + K[1] * r1 + K[2] * r2;
  const n1 = K[3] * r0 + K[4] * r1 + K[5] * r2;
  const n2 = K[6] * r0 + K[7] * r1 + K[8] * r2;
  let an = c1 * (n0 - u[0]) - c3 * v[0] - a[0]; v[0] += h * 0.5 * (a[0] + an); a[0] = an; u[0] = n0;
  an = c1 * (n1 - u[1]) - c3 * v[1] - a[1]; v[1] += h * 0.5 * (a[1] + an); a[1] = an; u[1] = n1;
  an = c1 * (n2 - u[2]) - c3 * v[2] - a[2]; v[2] += h * 0.5 * (a[2] + an); a[2] = an; u[2] = n2;
  for (let j = 0; j < 3; j++) {
    const dr = Math.abs(u[j] - (j ? u[j - 1] : 0)) / H_ST;
    if (dr > f.pk[j]) {
      f.pk[j] = dr;
      if (!f.elastic) {
        const Dn = clamp((dr - DMG_0) / DMG_SPAN, 0, 1);
        if (Dn > f.D[j] + 1e-3) { f.D[j] = Dn; f.k[j] = KS * (1 - DMG_K * Dn); f.dirty = true; }
      }
    }
  }
}
const KCH = WC * WC + 4 / (H_SUB * H_SUB) + 2 / H_SUB * CCN;
function stepCont(c, ag, h) {
  const r = -ag + 4 / (h * h) * c.u + 4 / h * c.v + c.a + CCN * (2 / h * c.u + c.v);
  const n = r / KCH;
  const an = 4 / (h * h) * (n - c.u) - 4 / h * c.v - c.a;
  c.v += h * 0.5 * (c.a + an); c.a = an; c.u = n;
}
// Run a record (unit gain) through the stiff base filter and the elastic frame: peak base
// acceleration for scaling, and the time of peak roof displacement for the still frame.
function calibrate(d) {
  const f = makeFrame(); f.elastic = true;
  const h = 1 / REC_RATE;
  let xg = 0, vg = 0, pag = 0, pu3 = 0, tpk = 0;
  for (let i = 0; i < d.length; i++) {
    const a = WS_HI * WS_HI * (d[i] - xg) - 2 * ZS_HI * WS_HI * vg;
    vg += a * h; xg += vg * h;
    stepFrame(f, a, h);
    if (Math.abs(a) > pag) pag = Math.abs(a);
    if (Math.abs(f.u[2]) > pu3) { pu3 = Math.abs(f.u[2]); tpk = (i + 1) * h; }
  }
  return { pag: pag || 1, tpk };
}

/* ── shader patch: bending columns, drift tint, cracks ─ */
// Each column follows the storey displacements with a fixed-fixed (double-curvature) shape.
const COL_VERT_PARS = `
uniform float uHs;
uniform vec3 uDisp;
vec2 colDef(float y) {
  float st = clamp(y / uHs, 0.0, 2.9999);
  float fi = floor(st);
  float s = st - fi;
  float ua = fi < 0.5 ? 0.0 : (fi < 1.5 ? uDisp.x : uDisp.y);
  float ub = fi < 0.5 ? uDisp.x : (fi < 1.5 ? uDisp.y : uDisp.z);
  float d = ub - ua;
  return vec2(ua + d * s * s * (3.0 - 2.0 * s), d * 6.0 * s * (1.0 - s) / uHs);
}
`;
const COL_FRAG_PARS = `
uniform float uHs;
uniform vec3 uTint[3];
uniform vec3 uAmt;
uniform vec3 uDmg;
uniform vec3 uCrackCol;
varying vec3 vColP;
`;
const COL_FRAG_COLOR = `
#include <color_fragment>
float colSt = clamp(vColP.y / uHs, 0.0, 2.9999);
float colFi = floor(colSt);
float colS = colSt - colFi;
int colI = int(colFi);
float colAmt = colI == 0 ? uAmt.x : (colI == 1 ? uAmt.y : uAmt.z);
float colDmg = colI == 0 ? uDmg.x : (colI == 1 ? uDmg.y : uDmg.z);
vec3 colTint = uTint[colI];
diffuseColor.rgb = mix(diffuseColor.rgb, colTint, 0.4 * colAmt);
float colE = min(colS, 1.0 - colS) * uHs;
float colW = max(0.0022, fwidth(colE) * 1.1);
float colWob = (vColP.x - vColP.z) * 67.0 + colFi * 1.7;
float colCr = 0.0;
for (int k = 0; k < 4; k++) {
  float fk = float(k);
  float on = smoothstep(fk * 0.22, fk * 0.22 + 0.1, colDmg);
  float yk = 0.024 + fk * 0.036 + 0.006 * sin(colWob + fk * 2.3);
  colCr = max(colCr, on * (1.0 - smoothstep(0.35 * colW, 1.35 * colW, abs(colE - yk))));
}
diffuseColor.rgb *= 1.0 - 0.8 * colCr;
`;
const COL_FRAG_EMIS = `
#include <emissivemap_fragment>
totalEmissiveRadiance += colTint * colAmt * 0.32 + uCrackCol * colCr * 0.55;
`;

/* ── one figure ────────────────────────────────────── */
// Wait for this card's scheduler slot and build it in chunks. The slot is held until the first
// frame is up: the shader programs have linked and an off-page warm-up frame (shadow pass included) has
// run, so no GPU work overlaps the next figure's setup.
const CANCELLED = new Error('build cancelled');
const tooFar = (el) => { const r = el.getBoundingClientRect(); return r.bottom < -2 * innerHeight || r.top > 3 * innerHeight; };
async function mount(el, THREE, RoomEnvironment, S) {
  const done = await S.slot(el);
  let again = false;
  try {
    if (el.dataset.fxMounted || !el.isConnected) return;
    if (tooFar(el)) { again = true; return; }        // scrolled away while waiting for the slot
    await build(el, THREE, RoomEnvironment, S);
  } catch (err) {
    if (err !== CANCELLED) throw err;
    if (el._fx3dAbort) el._fx3dAbort();              // left mid-build: give everything back
    again = true;
  } finally {
    done();
    if (again && !el.dataset.fxMounted) whenNear(el, () => { if (!el.dataset.fxMounted) mount(el, THREE, RoomEnvironment, S).catch((err) => { console.warn('[shake3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); }); });
  }
}

async function build(el, THREE, RoomEnvironment, S) {
  const id = ++uid;
  const rm = !!(reduceMQ && reduceMQ.matches);
  // Each yield also checks for cancellation: the first build throws CANCELLED once the card is far
  // away (see farWatch); a restore stops when release() bumps `gen`.
  let cancelled = false;
  const Y = async () => { await S.yieldToMain(); if (cancelled) throw CANCELLED; };
  let building = true;               // no frames are drawn while setup (or a restore) is under way
  let gen = 0;                       // bumped by release(): a restore in flight sees it and stops
  const farWatch = 'IntersectionObserver' in window ? new IntersectionObserver((es) => {
    if (!es[es.length - 1].isIntersecting && building) cancelled = true;
  }, { rootMargin: '200% 0px' }) : null;
  if (farWatch) farWatch.observe(el);

  // Renderer first: if no context can be made this throws before anything touches the DOM.
  // restore() makes it again whenever the card comes back near the screen after release().
  // `canvas` is whatever fills the slot: the live WebGL canvas, or the poster while released.
  let canvas = null, renderer = null, poster = null, envRT = null;
  function makeRenderer() {
    const r = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), antialias: true, powerPreference: 'high-performance' });
    if (!r.getContext()) throw new Error('no WebGL context');
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    return r;
  }
  renderer = makeRenderer();
  canvas = renderer.domElement;
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const disposables = [];
  const keep = (o) => { disposables.push(o); return o; };
  const cleanups = [];
  let dead = false, raf = 0;
  el._fx3dAbort = abortBuild;
  // Left mid-build (CANCELLED): give back the context and everything made so far. Parts not built
  // yet are simply skipped.
  function abortBuild() {
    dead = true;
    if (farWatch) farWatch.disconnect();
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    try { if (envRT) envRT.dispose(); } catch (e) { /* ignore */ }
    try { if (key.shadow.map) key.shadow.map.dispose(); } catch (e) { /* ignore */ }
    try { renderer.domElement.removeEventListener('webglcontextlost', onLost); renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ }
    try { [canvas, vig, strip, hint, ui, desc].forEach((n) => n.remove()); } catch (e) { /* ignore */ }
    delete el.dataset.fxMounted;
    delete el._fx3dAbort;
    el.dataset.fx3d = 'waiting';
  }
  await Y();                         // a new context is its own chunk

  /* palette */
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [255, 90, 95]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), conc: cv('--fx-concrete', [207, 200, 187]),
    line: cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)',
    cool: [120, 178, 255], green: [61, 220, 151], amber: [255, 190, 70],
  };
  P.accSoft = mix(P.acc, P.ink, 0.22);
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

  /* DOM */
  const desc = document.createElement('span');
  desc.id = 'fx-shake3d-desc-' + id;
  desc.textContent = 'Drag sideways, or use the left and right arrow keys, to push the ground under the model.';
  desc.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;';
  function dressCanvas(cv) {
    cv.className = 'fx3d-stage';
    cv.tabIndex = 0;
    cv.setAttribute('role', 'button');
    cv.setAttribute('aria-label', 'Push the ground by hand');
    cv.style.cursor = 'grab';
    cv.setAttribute('aria-describedby', desc.id);
    cv.addEventListener('keydown', onKey);
    cv.addEventListener('webglcontextlost', onLost);
  }
  dressCanvas(canvas);
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:radial-gradient(120% 95% at 52% 56%, rgba(0,0,0,0) 48%, rgba(0,0,0,.34) 100%);';
  const strip = document.createElement('canvas');
  strip.setAttribute('aria-hidden', 'true');
  strip.style.cssText = 'right:auto;bottom:auto;z-index:1;pointer-events:none;';
  const sctx = strip.getContext('2d');

  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.textContent = 'Press shake, or drag the ground';
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'fx-btn'; btn.id = 'fx-shake3d-btn-' + id;
  btn.textContent = 'Shake';
  btn.setAttribute('aria-label', 'Run a synthetic ground motion');
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Intensity';
  const range = document.createElement('input');
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-shake3d-pga-' + id, min: String(PGA_MIN), max: String(PGA_MAX), step: '0.05' });
  range.value = String(PGA_DEF);
  lab.htmlFor = range.id;
  range.setAttribute('aria-label', 'Intensity of the synthetic ground motion');
  const ro = document.createElement('span');
  ro.className = 'fx-readout'; ro.id = 'fx-shake3d-drift-' + id;
  ro.title = 'Peak storey drift of the frame (illustrative)';
  ro.textContent = 'Peak drift 0.0%';
  ui.append(btn, lab, range, ro);

  if (!document.getElementById('fx3d-shake-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-shake-style';
    st.textContent = '.fx canvas.fx3d-stage:focus{outline:none}' +
      '.fx canvas.fx3d-stage:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}';
    document.head.appendChild(st);
  }

  /* scene */
  const scene = new THREE.Scene();
  const BG = C3(P.bg);
  scene.background = BG;
  scene.fog = new THREE.Fog(BG.clone(), 11.5, 25);
  const camera = new THREE.PerspectiveCamera(22, 4 / 3, 0.1, 80);
  const TARGET = new THREE.Vector3(0, 0.85, 0.1);
  const AZ0 = 0.5, EL0 = 0.27, DIST = 12;

  // GPU-rendered, so made again with each renderer. Two chunks: the room's shader programs compile
  // first (as they will be used, into a float target), then the PMREM render links only its own.
  async function makeEnv() {
    if (!RoomEnvironment) return;
    const r = renderer;
    let pm = null, room = null;
    try {
      pm = new THREE.PMREMGenerator(r);
      room = new RoomEnvironment();
      const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
      r.setRenderTarget(rt);
      await r.compileAsync(room, camera);
      r.setRenderTarget(null);
      rt.dispose();
      await Y();
      if (renderer === r && !dead) {
        envRT = pm.fromScene(room, 0.04);
        scene.environment = envRT.texture;
        scene.environmentIntensity = 0.2;
      }
    } catch (err) { /* environment lighting is optional */ }
    if (room && room.dispose) room.dispose();
    if (pm) pm.dispose();
  }
  await Y();
  await makeEnv();
  await Y();

  // lights
  scene.add(new THREE.HemisphereLight(C3(mix(P.ink, P.cool, 0.35)), C3(mul(P.bg, 0.6)), 0.2));
  const key = new THREE.DirectionalLight(C3([255, 240, 220]), 3.6);
  key.position.copy(TARGET).add(new THREE.Vector3(5.6, 6.8, 2.6));
  key.target.position.copy(TARGET);
  key.castShadow = true;
  key.shadow.camera.left = -3.6; key.shadow.camera.right = 3.6;
  key.shadow.camera.top = 3.0; key.shadow.camera.bottom = -2.8;
  key.shadow.camera.near = 2; key.shadow.camera.far = 22;
  key.shadow.bias = -0.0006; key.shadow.normalBias = 0.02; key.shadow.radius = 2.5;
  scene.add(key, key.target);
  const rim = new THREE.DirectionalLight(C3(P.cool), 1.1);
  rim.position.set(-6, 3.5, -4.5);
  scene.add(rim);

  /* textures */
  function canvasTex(w, h, draw, opt = {}) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = maxAniso;
    if (opt.repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(opt.repeat[0], opt.repeat[1]); }
    return t;
  }
  const speckleDraw = (seed, lo, hi) => (g, w, h) => {
    g.fillStyle = '#ececec'; g.fillRect(0, 0, w, h);
    const r = mulberry32(seed);
    for (let i = 0; i < w * h * 0.06; i++) {
      const v = Math.round(lo + (hi - lo) * r());
      g.fillStyle = 'rgba(' + v + ',' + v + ',' + v + ',' + (0.25 + 0.5 * r()).toFixed(2) + ')';
      const s = r() < 0.85 ? 1 : 2;
      g.fillRect(Math.floor(r() * w), Math.floor(r() * h), s, s);
    }
  };
  const speckle = canvasTex(256, 256, speckleDraw(17, 175, 255), { repeat: [2, 2] });
  const speckleFine = canvasTex(256, 256, speckleDraw(29, 190, 255), { repeat: [1, 1] });
  await Y();

  const glowTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.16, 'rgba(255,255,255,0.62)');
    gr.addColorStop(0.42, 'rgba(255,255,255,0.18)'); gr.addColorStop(0.72, 'rgba(255,255,255,0.04)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });
  const blobTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(0,0,0,0.75)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.4)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });

  await Y();
  // ground reference: a quiet analysis grid that fades into the background
  const FL = { x0: -9, x1: 9, z0: -5, z1: 7 };
  const floorTex = canvasTex(2048, 1366, (g, w, h) => {
    const X = (x) => (x - FL.x0) / (FL.x1 - FL.x0) * w, Z = (z) => (z - FL.z0) / (FL.z1 - FL.z0) * h;
    const ppu = w / (FL.x1 - FL.x0);
    g.fillStyle = css(mix(P.bg, P.ink, 0.07)); g.fillRect(0, 0, w, h);
    const lines = (step, al, lw) => {
      g.strokeStyle = css(P.ink, al); g.lineWidth = lw;
      g.beginPath();
      for (let x = Math.ceil(FL.x0 / step) * step; x <= FL.x1 + 1e-6; x += step) { g.moveTo(X(x), 0); g.lineTo(X(x), h); }
      for (let z = Math.ceil(FL.z0 / step) * step; z <= FL.z1 + 1e-6; z += step) { g.moveTo(0, Z(z)); g.lineTo(w, Z(z)); }
      g.stroke();
    };
    lines(0.25, 0.035, 1.5);
    lines(1, 0.075, 2);
    // fixed reference axis along the direction of shaking
    g.strokeStyle = css(P.ink, 0.12); g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(0, Z(0)); g.lineTo(w, Z(0)); g.stroke();
    const gr = g.createRadialGradient(X(0), Z(0.3), 2.2 * ppu, X(0), Z(0.3), 8.5 * ppu);
    gr.addColorStop(0, css(P.bg, 0)); gr.addColorStop(1, css(P.bg, 0.92));
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  // foundation block: a structured mesh drawn on its faces
  const meshTex = (wu, hu, px, cell) => canvasTex(px, Math.max(16, Math.round(px * hu / wu)), (g, w, h) => {
    g.fillStyle = '#dfe2e6'; g.fillRect(0, 0, w, h);
    const ppu = w / wu;
    g.strokeStyle = 'rgba(20,30,42,0.24)'; g.lineWidth = 1.5;
    g.beginPath();
    for (let x = cell; x < wu - 1e-6; x += cell) { g.moveTo(x * ppu, 0); g.lineTo(x * ppu, h); }
    for (let y = cell; y < hu - 1e-6; y += cell) { g.moveTo(0, y * ppu); g.lineTo(w, y * ppu); }
    g.stroke();
    g.strokeStyle = 'rgba(255,255,255,0.35)'; g.lineWidth = 3; g.strokeRect(1.5, 1.5, w - 3, h - 3);
  });
  await Y();
  // containment wall: hoop tendons, speckle, base shadow
  const contTex = canvasTex(1024, 320, (g, w, h) => {
    g.fillStyle = '#eeeeee'; g.fillRect(0, 0, w, h);
    const r = mulberry32(911);
    for (let i = 0; i < 26000; i++) {
      g.fillStyle = r() < 0.5 ? 'rgba(0,0,0,' + (0.04 + r() * 0.08).toFixed(3) + ')' : 'rgba(255,255,255,' + (0.05 + r() * 0.08).toFixed(3) + ')';
      g.fillRect(r() * w, r() * h, 1.5, 1.5);
    }
    for (let j = 1; j <= 9; j++) {
      const y = h - h * j / 10;
      g.fillStyle = 'rgba(0,0,0,0.13)'; g.fillRect(0, y, w, 2);
      g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(0, y + 2, w, 1.5);
    }
    const gr = g.createLinearGradient(0, h * 0.72, 0, h);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.3)');
    g.fillStyle = gr; g.fillRect(0, h * 0.72, w, h * 0.28);
  });
  await Y();
  const domeTex = canvasTex(512, 256, (g, w, h) => {
    g.fillStyle = '#f0f0f0'; g.fillRect(0, 0, w, h);
    const r = mulberry32(313);
    for (let i = 0; i < 9000; i++) {
      g.fillStyle = r() < 0.5 ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.08)';
      g.fillRect(r() * w, r() * h, 1.5, 1.5);
    }
  });

  await Y();
  /* materials */
  const M = (o) => keep(new THREE.MeshStandardMaterial(o));
  const mFloor = M({ map: floorTex, roughness: 0.95, metalness: 0 });
  const baseCol = C3(mix(P.conc, P.bg, 0.5));
  const mBaseTop = M({ color: baseCol, map: meshTex(BASE_W, BASE_D, 1024, 0.25), roughness: 0.9 });
  const mBaseFront = M({ color: baseCol, map: meshTex(BASE_W, BASE_T, 1024, 0.25), roughness: 0.9 });
  const mBaseSide = M({ color: baseCol, map: meshTex(BASE_D, BASE_T, 512, 0.25), roughness: 0.9 });
  const mConcMid = M({ color: C3(mix(P.conc, P.bg, 0.25)), map: speckle, roughness: 0.88 });
  const mConc = M({ color: C3(P.conc), map: speckleFine, roughness: 0.84 });
  const mCont = M({ color: C3(P.conc), map: contTex, roughness: 0.82 });
  const mDome = M({ color: C3(mix(P.conc, [255, 250, 240], 0.15)), map: domeTex, roughness: 0.8 });
  const mNode = M({ color: C3(P.acc), emissive: C3(P.acc), emissiveIntensity: 0.5, roughness: 0.4 });
  const mHatch = M({ color: C3([10, 16, 24]), roughness: 0.6 });
  const mBlob = keep(new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, color: 0x000000, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  const lineMat = (o) => { const m = keep(new THREE.LineBasicMaterial(Object.assign({ transparent: true, depthWrite: false }, o))); m.toneMapped = false; return m; };

  // columns: one shared material bends all four with the storey displacements
  const colU = {
    uHs: { value: HS }, uDisp: { value: new THREE.Vector3() },
    uTint: { value: [new THREE.Color(), new THREE.Color(), new THREE.Color()] },
    uAmt: { value: new THREE.Vector3() }, uDmg: { value: new THREE.Vector3() },
    uCrackCol: { value: C3(P.acc) },
  };
  const mCol = M({ color: C3(P.conc), map: speckleFine, roughness: 0.84 });
  mCol.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, colU);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + COL_VERT_PARS + 'varying vec3 vColP;\n')
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n{ vec2 cd = colDef(position.y); objectNormal = normalize(vec3(objectNormal.x, objectNormal.y - cd.y * objectNormal.x, objectNormal.z)); }')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n{ vec2 cd = colDef(position.y); transformed.x += cd.x; }\nvColP = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + COL_FRAG_PARS)
      .replace('#include <color_fragment>', COL_FRAG_COLOR)
      .replace('#include <emissivemap_fragment>', COL_FRAG_EMIS);
  };
  mCol.customProgramCacheKey = () => 'fx3d-shake-col';
  const mColDepth = keep(new THREE.MeshDepthMaterial());
  mColDepth.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, colU);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + COL_VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n{ vec2 cd = colDef(position.y); transformed.x += cd.x; }');
  };
  mColDepth.customProgramCacheKey = () => 'fx3d-shake-col-depth';

  /* geometry helpers */
  const geo = (g) => keep(g);
  const box = (w, h, d, mat, x, y, z, parent, opt = {}) => {
    const m = new THREE.Mesh(geo(new THREE.BoxGeometry(w, h, d)), mat);
    m.position.set(x, y, z);
    m.castShadow = opt.cast !== false; m.receiveShadow = opt.receive !== false;
    parent.add(m);
    return m;
  };
  const blob = (w, d, x, y, z, parent, op) => {
    const mat = op == null ? mBlob : keep(mBlob.clone());
    if (op != null) mat.opacity = op;
    const m = new THREE.Mesh(geo(new THREE.PlaneGeometry(w, d)), mat);
    m.rotation.x = -Math.PI / 2; m.position.set(x, y, z); m.renderOrder = 1;
    parent.add(m);
    return m;
  };
  const glow = (scale, x, y, z, parent) => {
    const mat = keep(new THREE.SpriteMaterial({ map: glowTex, color: C3(P.acc), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0 }));
    mat.toneMapped = false;
    const s = new THREE.Sprite(mat);
    s.scale.set(scale, scale, 1); s.position.set(x, y, z);
    parent.add(s);
    return s;
  };
  // a response node: small marker that glows with the absolute acceleration there
  const node = (x, y, z, parent) => {
    const m = new THREE.Mesh(geo(new THREE.SphereGeometry(0.026, 14, 10)), mNode);
    m.position.set(x, y, z); parent.add(m);
    return glow(0.24, x, y, z, parent);
  };

  /* fixed ground reference */
  {
    const fl = new THREE.Mesh(geo(new THREE.PlaneGeometry(FL.x1 - FL.x0, FL.z1 - FL.z0)), mFloor);
    fl.rotation.x = -Math.PI / 2; fl.position.set((FL.x0 + FL.x1) / 2, 0, (FL.z0 + FL.z1) / 2);
    fl.receiveShadow = true;
    scene.add(fl);
  }
  // input-motion arrow on the fixed ground: direction and size follow the base acceleration
  const arrowMat = keep(new THREE.MeshBasicMaterial({ color: C3(P.acc), transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
  arrowMat.toneMapped = false;
  const arrow = new THREE.Mesh(geo((() => {
    const s = new THREE.Shape();
    s.moveTo(-0.5, -0.018); s.lineTo(0.34, -0.018); s.lineTo(0.34, -0.06); s.lineTo(0.5, 0);
    s.lineTo(0.34, 0.06); s.lineTo(0.34, 0.018); s.lineTo(-0.5, 0.018); s.closePath();
    const g = new THREE.ShapeGeometry(s); g.rotateX(-Math.PI / 2); return g;
  })()), arrowMat);
  arrow.position.set(0, 0.004, BASE_D / 2 + 0.42); arrow.renderOrder = 2;
  scene.add(arrow);

  /* moving foundation block, carrying both specimens */
  const base = new THREE.Group();
  scene.add(base);
  {
    const mats = [mBaseSide, mBaseSide, mBaseTop, mBaseTop, mBaseFront, mBaseFront];
    const blk = new THREE.Mesh(geo(new THREE.BoxGeometry(BASE_W, BASE_T, BASE_D)), mats);
    blk.position.y = BASE_T / 2; blk.castShadow = true; blk.receiveShadow = true;
    base.add(blk);
    blob(BASE_W + 0.9, BASE_D + 0.9, 0, 0.002, 0, base, 0.7);
  }
  const outlineMat = lineMat({ color: C3(P.acc), opacity: 0 });
  {
    const hw = BASE_W / 2 + 0.004, hd = BASE_D / 2 + 0.004, y = BASE_TOP + 0.004;
    const g = geo(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-hw, y, -hd), new THREE.Vector3(hw, y, -hd), new THREE.Vector3(hw, y, hd),
      new THREE.Vector3(-hw, y, hd), new THREE.Vector3(-hw, y, -hd),
      new THREE.Vector3(-hw, 0.004, hd), new THREE.Vector3(hw, 0.004, hd), new THREE.Vector3(hw, y, hd),
    ]));
    base.add(new THREE.Line(g, outlineMat));
  }

  /* containment specimen: a stiff shell, leaning by its small relative drift */
  const CT = { x: -1.0, z: 0.05, R: 0.5, Hc: 1.0, hb: 0.07, Rb: 0.6 };
  CT.top = CT.hb + CT.Hc + CT.R;
  const cont = new THREE.Group();
  cont.matrixAutoUpdate = false;
  base.add(cont);
  blob(CT.Rb * 2.9, CT.Rb * 2.6, CT.x + 0.08, BASE_TOP + 0.002, CT.z - 0.05, base, 0.9);
  {
    const bm = new THREE.Mesh(geo(new THREE.CylinderGeometry(CT.Rb, CT.Rb, CT.hb, 56)), mConcMid);
    bm.position.y = CT.hb / 2; bm.castShadow = bm.receiveShadow = true; cont.add(bm);
    const wall = new THREE.Mesh(geo(new THREE.CylinderGeometry(CT.R, CT.R, CT.Hc, 72, 1, true)), mCont);
    wall.position.y = CT.hb + CT.Hc / 2; wall.castShadow = wall.receiveShadow = true; cont.add(wall);
    const dome = new THREE.Mesh(geo(new THREE.SphereGeometry(CT.R, 72, 24, 0, TAU, 0, Math.PI / 2)), mDome);
    dome.position.y = CT.hb + CT.Hc; dome.castShadow = dome.receiveShadow = true; cont.add(dome);
    const ring = new THREE.Mesh(geo(new THREE.TorusGeometry(CT.R + 0.006, 0.022, 8, 80)), mConc);
    ring.rotation.x = Math.PI / 2; ring.position.y = CT.hb + CT.Hc; ring.castShadow = true; cont.add(ring);
    for (let i = 0; i < 3; i++) {
      const ph = 1.05 + i * TAU / 3;
      const b = new THREE.Mesh(geo(new THREE.BoxGeometry(0.08, CT.Hc, 0.045)), mConc);
      b.position.set((CT.R + 0.012) * Math.sin(ph), CT.hb + CT.Hc / 2, (CT.R + 0.012) * Math.cos(ph));
      b.rotation.y = ph; b.castShadow = b.receiveShadow = true; cont.add(b);
    }
    const hg = new THREE.Group();
    hg.rotation.y = -0.12; hg.position.y = CT.hb + 0.27;
    const hatch = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.085, 0.085, 0.04, 28)), mConcMid);
    hatch.rotation.x = Math.PI / 2; hatch.position.z = CT.R + 0.005; hg.add(hatch);
    const hole = new THREE.Mesh(geo(new THREE.CircleGeometry(0.06, 24)), mHatch);
    hole.position.z = CT.R + 0.026; hg.add(hole);
    cont.add(hg);
    // shell-element mesh drawn over the wall and dome
    const pts = [], r = CT.R * 1.006, y0 = CT.hb, y1 = CT.hb + CT.Hc, NM = 20;
    for (let i = 0; i < NM; i++) {
      const a = i / NM * TAU, sx = Math.sin(a), cz = Math.cos(a);
      pts.push(r * sx, y0, r * cz, r * sx, y1, r * cz);
      const NA = 6;
      for (let k = 0; k < NA; k++) {
        const p0 = k / NA * Math.PI / 2, p1 = (k + 1) / NA * Math.PI / 2;
        pts.push(r * Math.cos(p0) * sx, y1 + r * Math.sin(p0), r * Math.cos(p0) * cz,
          r * Math.cos(p1) * sx, y1 + r * Math.sin(p1), r * Math.cos(p1) * cz);
      }
    }
    const ring2 = (y, rr) => {
      for (let i = 0; i < 48; i++) {
        const a0 = i / 48 * TAU, a1 = (i + 1) / 48 * TAU;
        pts.push(rr * Math.sin(a0), y, rr * Math.cos(a0), rr * Math.sin(a1), y, rr * Math.cos(a1));
      }
    };
    for (let k = 0; k <= 5; k++) ring2(y0 + CT.Hc * k / 5, r);
    for (const p of [Math.PI / 8, Math.PI / 4, 3 * Math.PI / 8]) ring2(y1 + r * Math.sin(p), r * Math.cos(p));
    const g = geo(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    cont.add(new THREE.LineSegments(g, lineMat({ color: C3(P.ink), opacity: 0.13 })));
  }
  const contGlow = node(0, CT.top + 0.012, 0, cont);

  /* three-storey frame */
  const FR = { x: 0.95, bay: 1.1, dep: 0.76, col: 0.085, foot: 0.08, slabT: 0.065 };
  const frame = new THREE.Group();
  frame.position.set(FR.x, BASE_TOP, 0);
  base.add(frame);
  blob(2.2, 1.75, FR.x + 0.08, BASE_TOP + 0.002, -0.04, base, 0.85);
  box(FR.bay + 0.32, FR.foot, FR.dep + 0.26, mConcMid, 0, FR.foot / 2, 0, frame);
  const colGeo = geo(new THREE.BoxGeometry(FR.col, 3 * HS, FR.col, 1, 42, 1));
  colGeo.translate(0, 1.5 * HS, 0);
  for (const x of [-FR.bay / 2, FR.bay / 2]) for (const z of [-FR.dep / 2, FR.dep / 2]) {
    const c = new THREE.Mesh(colGeo, mCol);
    c.position.set(x, FR.foot, z);
    c.castShadow = true; c.receiveShadow = true; c.frustumCulled = false;
    c.customDepthMaterial = mColDepth;
    frame.add(c);
  }
  const slabs = [], sensorGlows = [];
  for (let i = 1; i <= 3; i++) {
    const s = new THREE.Group();
    s.position.set(0, FR.foot + i * HS, 0);
    frame.add(s);
    box(FR.bay + 0.26, FR.slabT, FR.dep + 0.24, mConc, 0, 0, 0, s);
    const bh = 0.075, by = -FR.slabT / 2 - bh / 2;
    for (const z of [-FR.dep / 2, FR.dep / 2]) box(FR.bay, bh, FR.col * 0.95, mConc, 0, by, z, s);
    for (const x of [-FR.bay / 2, FR.bay / 2]) box(FR.col * 0.95, bh, FR.dep, mConc, x, by, 0, s);
    slabs.push(s);
    sensorGlows.push(node(0.14, FR.slabT / 2 + 0.026, 0.3, s));
  }
  // undeformed shape, dashed, shown over the model while it deforms
  const ghostMat = keep(new THREE.LineDashedMaterial({ color: C3(P.ink), dashSize: 0.045, gapSize: 0.035, transparent: true, opacity: 0, depthTest: false, depthWrite: false }));
  ghostMat.toneMapped = false;
  {
    const pts = [], xs = [-FR.bay / 2, FR.bay / 2], zs = [-FR.dep / 2, FR.dep / 2];
    for (const x of xs) for (const z of zs) pts.push(x, FR.foot, z, x, FR.foot + 3 * HS, z);
    for (let i = 1; i <= 3; i++) {
      const y = FR.foot + i * HS;
      pts.push(xs[0], y, zs[0], xs[1], y, zs[0], xs[1], y, zs[0], xs[1], y, zs[1],
        xs[1], y, zs[1], xs[0], y, zs[1], xs[0], y, zs[1], xs[0], y, zs[0]);
    }
    const g = geo(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const ghost = new THREE.LineSegments(g, ghostMat);
    ghost.computeLineDistances(); ghost.renderOrder = 5;
    frame.add(ghost);
  }

  // static bounds of the model, for framing the camera
  const BOUNDS = [];
  for (const x of [-BASE_W / 2, BASE_W / 2]) for (const y of [0, 1.9]) for (const z of [-BASE_D / 2, BASE_D / 2 + 0.3]) BOUNDS.push(new THREE.Vector3(x, y, z));

  /* simulation state */
  const F = makeFrame(), CNT = { u: 0, v: 0, a: 0 }, TB = { xg: 0, vg: 0, ag: 0 };
  let rec = null, playing = false, recT = 0, recGain = 0, recPag = 1, recGentle = false, fadeOut = false, fadeMul = 1, playMix = 0;
  let dragging = false, pid = -1, grabX = 0, handBase = 0, handT = 0, handF = 0, kbdT = 0, kbdDir = 1;
  let accT = 0, sampleAcc = 0, clock = 0, quiet = NS, act = 0;
  const accB = new Float32Array(NS), drB = new Float32Array(NS);
  let head = 0, count = 0, seed = 0;
  let onScreen = false, docVisible = !document.hidden, lastT = 0;
  let autoplay = !rm, autoT = 1.1, engaged = false;
  let roText = '', btnState = '', hover = false, hoverA = 0, narrow = false;
  const tintLvl = new Float64Array(3), dmgVis = new Float64Array(3);
  let pga = PGA_DEF;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;     // cursor parallax, current and target

  let W = 0, H = 0, dpr = 1, pxPerUnit = 100;
  let SY = 38, SW = 100, SH = 40, sdpr = 1;
  const legendCv = document.createElement('canvas'), penCv = document.createElement('canvas');

  /* camera framing */
  const tmpV = new THREE.Vector3();
  function placeCamera(az, elv) {
    camera.position.set(
      TARGET.x + DIST * Math.cos(elv) * Math.sin(az),
      TARGET.y + DIST * Math.sin(elv),
      TARGET.z + DIST * Math.cos(elv) * Math.cos(az));
    camera.lookAt(TARGET);
    camera.updateMatrixWorld();
  }
  // Fit the rig between the seismogram and the controls, whatever the card's size.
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
    const rx0 = 6, rx1 = W - 6, ry0 = SY + SH + 4, ry1 = H - (uiH + 12) * 0.55;
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    camera.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    camera.updateProjectionMatrix();
    tmpV.set(0, BASE_TOP, 0).project(camera); const ax = tmpV.x;
    tmpV.set(1, BASE_TOP, 0).project(camera);
    pxPerUnit = Math.max(20, Math.abs(tmpV.x - ax) * 0.5 * W);
  }

  /* seismogram overlay */
  function layoutStrip() {
    const showHint = W >= 280;
    hint.style.display = showHint ? '' : 'none';
    SY = showHint ? (W < 420 ? 34 : 38) : 12;
    SH = clamp(Math.round(H * 0.125), 28, 72); SW = W - 24;
    sdpr = Math.min(2, window.devicePixelRatio || 1);
    strip.width = Math.max(1, Math.round(SW * sdpr)); strip.height = Math.max(1, Math.round(SH * sdpr));
    Object.assign(strip.style, { left: '12px', top: SY + 'px', width: SW + 'px', height: SH + 'px' });
    let c = legendCv.getContext('2d');
    c.font = FONT;
    const wide = W >= 460;
    const t1 = wide ? 'Ground accel' : 'Accel', t2 = wide ? 'Roof drift' : 'Drift';
    const w1 = c.measureText(t1).width, w2 = c.measureText(t2).width;
    const lw = Math.ceil(8 + 15 + w1 + 12 + 15 + w2 + 8);
    legendCv.width = lw * sdpr; legendCv.height = 20 * sdpr;
    c = legendCv.getContext('2d');
    c.setTransform(sdpr, 0, 0, sdpr, 0, 0);
    rrect(c, 0, 0, lw, 20, 6); c.fillStyle = 'rgba(7,15,24,0.82)'; c.fill();
    c.font = FONT; c.textBaseline = 'middle';
    let x = 8;
    c.fillStyle = css(P.acc); c.fillRect(x, 9, 10, 2); x += 15;
    c.fillStyle = css(P.accSoft); c.fillText(t1, x, 10.5); x += w1 + 12;
    c.fillStyle = css(P.ink, 0.55); c.fillRect(x, 9, 10, 2); x += 15;
    c.fillStyle = css(P.muted); c.fillText(t2, x, 10.5);
    penCv.width = penCv.height = 64;
    c = penCv.getContext('2d');
    const gr = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, css(P.acc, 1)); gr.addColorStop(0.2, css(P.acc, 0.55)); gr.addColorStop(0.5, css(P.acc, 0.15)); gr.addColorStop(1, css(P.acc, 0));
    c.fillStyle = gr; c.fillRect(0, 0, 64, 64);
  }
  function drawStrip() {
    const c = sctx, w = SW, h = SH;
    c.setTransform(sdpr, 0, 0, sdpr, 0, 0);
    c.clearRect(0, 0, w, h);
    rrect(c, 0.5, 0.5, w - 1, h - 1, 10);
    c.fillStyle = 'rgba(6,14,22,0.5)'; c.fill();
    c.strokeStyle = P.line; c.lineWidth = 1; c.stroke();
    const x0 = 10, x1 = w - 12, yc = h * 0.6, amp = h * 0.32;
    c.save(); c.setLineDash([2, 4]); c.strokeStyle = css(P.ink, 0.1);
    c.beginPath(); c.moveTo(x0, Math.round(yc) + 0.5); c.lineTo(x1, Math.round(yc) + 0.5); c.stroke();
    c.restore();
    const pps = (x1 - x0) / STRIP_N, ph = sampleAcc / SAMPLE_DT;
    c.fillStyle = css(P.ink, 0.18);
    const tf = clock % 1;
    for (let s = 0; s < STRIP_SEC + 1; s++) {
      const x = x1 - (tf + s) * 60 * pps;
      if (x < x0) break;
      c.fillRect(Math.round(x), h - 6, 1, 3);
    }
    const n = Math.min(count, STRIP_N);
    const accNow = Math.tanh(TB.ag / ACC_FS), drNow = Math.tanh(F.u[2] / (3 * H_ST) / DR_FS);
    const fz = Math.min(x0 + 150, x0 + (x1 - x0) * 0.35);
    let gr = c.createLinearGradient(x0, 0, fz, 0);
    gr.addColorStop(0, css(P.ink, 0)); gr.addColorStop(1, css(P.ink, 0.5));
    c.beginPath(); c.moveTo(x1, yc - drNow * amp);
    for (let i = 0; i < n; i++) {
      const x = x1 - (ph + i) * pps;
      if (x < x0) break;
      c.lineTo(x, yc - drB[(head - 1 - i + NS) % NS] * amp);
    }
    c.strokeStyle = gr; c.lineWidth = 1.25; c.lineJoin = 'round'; c.stroke();
    gr = c.createLinearGradient(x0, 0, fz, 0);
    gr.addColorStop(0, css(P.acc, 0)); gr.addColorStop(1, css(P.acc, 1));
    c.beginPath(); c.moveTo(x1, yc - accNow * amp);
    for (let i = 0; i < n; i++) {
      const x = x1 - (ph + i) * pps;
      if (x < x0) break;
      c.lineTo(x, yc - accB[(head - 1 - i + NS) % NS] * amp);
    }
    c.strokeStyle = gr;
    c.globalCompositeOperation = 'lighter'; c.globalAlpha = 0.22; c.lineWidth = 4.5; c.stroke();
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1; c.lineWidth = 1.5; c.stroke();
    const py = yc - accNow * amp;
    c.globalCompositeOperation = 'lighter'; c.globalAlpha = 0.35 + 0.65 * act;
    c.drawImage(penCv, x1 - 11, py - 11, 22, 22);
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    c.fillStyle = css(P.acc); c.beginPath(); c.arc(x1, py, 2.2, 0, TAU); c.fill();
    c.drawImage(legendCv, 4, 4, legendCv.width / sdpr, legendCv.height / sdpr);
  }

  /* resize */
  function resize() {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    W = w; H = h;
    const small = W < 560;
    dpr = Math.min(small ? 1.5 : 2, window.devicePixelRatio || 1);
    if (renderer) { renderer.setPixelRatio(dpr); renderer.setSize(W, H, false); }
    const ms = small ? 1024 : 2048;
    if (key.shadow.mapSize.x !== ms) {
      key.shadow.mapSize.set(ms, ms);
      if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
    }
    narrow = W < 420;
    lab.style.display = W < 400 ? 'none' : '';
    roText = '';
    layoutStrip();
    frameCamera();
    renderNow();
  }

  /* simulation */
  function startQuake(gentle) {
    seed += 1;
    const d = makeRecord(gentle ? 7 : 100 + seed * 13);
    const cb = calibrate(d);
    rec = d; recPag = cb.pag; recGentle = !!gentle;
    applyGain();
    recT = 0; playing = true; fadeOut = false; fadeMul = 1;
    clearDamage(F);
    return cb;
  }
  function applyGain() { recGain = (recGentle ? 0.6 : 1) * pga * G / recPag; }
  function stopPlay() { playing = false; fadeOut = false; }

  function push() {
    accB[head] = Math.tanh(TB.ag / ACC_FS);
    drB[head] = Math.tanh(F.u[2] / (3 * H_ST) / DR_FS);
    head = (head + 1) % NS;
    if (count < NS) count++;
    if (Math.abs(TB.ag) < ACC_FS * 0.004 && Math.abs(F.u[2]) * DISP < 0.004) quiet++; else quiet = 0;
  }

  function substep(h) {
    let cmd = 0;
    if (playing) {
      recT += h;
      if (fadeOut) { fadeMul -= h / 0.6; if (fadeMul <= 0) { fadeMul = 0; stopPlay(); } }
      const fi = recT * REC_RATE, i = fi | 0;
      if (i >= rec.length - 1) stopPlay();
      else cmd = recGain * fadeMul * (rec[i] + (rec[i + 1] - rec[i]) * (fi - i));
    }
    playMix += ((playing ? 1 : 0) - playMix) * Math.min(1, h / 0.25);
    const ws = WS_LO + (WS_HI - WS_LO) * playMix, zs = ZS_LO + (ZS_HI - ZS_LO) * playMix;
    let a = ws * ws * (cmd - TB.xg) - 2 * zs * ws * TB.vg;
    if (kbdT > 0) kbdT -= h;
    if (dragging || kbdT > 0) {
      handF += (handT - handF) * HAND_A;
      a += WH * WH * (handF - TB.xg) - 2 * ZH * WH * TB.vg;
    }
    TB.vg += a * h; TB.xg += TB.vg * h; TB.ag = a;
    stepFrame(F, a, h);
    stepCont(CNT, a, h);
    clock += h;
    sampleAcc += h;
    if (sampleAcc >= SAMPLE_DT) { sampleAcc -= SAMPLE_DT; push(); }
  }

  const hoverGoal = () => (dragging ? 1 : hover ? 0.6 : 0);
  function advance(dt) {
    if (autoplay) { autoT -= dt; if (autoT <= 0) { autoplay = false; startQuake(true); } }
    accT += dt;
    let n = 0;
    while (accT >= H_SUB && n < 60) { accT -= H_SUB; substep(H_SUB); n++; }
    const target = Math.min(1, Math.abs(TB.ag) / ACC_FS);
    act += (target - act) * (1 - Math.exp(-dt / (target > act ? 0.04 : 0.35)));
    if (act < 0.002) act = 0;
    // drift tint follows a decaying envelope of each storey's drift ratio
    for (let j = 0; j < 3; j++) {
      const dr = Math.abs(F.u[j] - (j ? F.u[j - 1] : 0)) / H_ST;
      tintLvl[j] = Math.max(dr, tintLvl[j] * Math.exp(-dt / 0.7));
      if (tintLvl[j] < 4e-4) tintLvl[j] = 0;      // tint is invisible below 0.05 %
      dmgVis[j] += (F.D[j] - dmgVis[j]) * (1 - Math.exp(-dt / 0.12));
      if (Math.abs(dmgVis[j] - F.D[j]) < 1e-3) dmgVis[j] = F.D[j];
    }
    const hg = hoverGoal();
    hoverA += (hg - hoverA) * (1 - Math.exp(-dt / 0.12));
    if (Math.abs(hoverA - hg) < 0.004) hoverA = hg;
    if (!rm) {
      parX += (parTX - parX) * (1 - Math.exp(-dt / 0.35));
      parY += (parTY - parY) * (1 - Math.exp(-dt / 0.35));
      if (Math.abs(parX - parTX) < 1e-3) parX = parTX;
      if (Math.abs(parY - parTY) < 1e-3) parY = parTY;
    }
  }

  function busy() {
    if (dead) return false;
    if (rm && !engaged) return false;
    if (dragging || playing || autoplay || kbdT > 0) return true;
    if (playMix > 0.002 || act > 0) return true;
    if (!rm && (parX !== parTX || parY !== parTY)) return true;
    if (hoverA !== hoverGoal()) return true;
    for (let j = 0; j < 3; j++) if (tintLvl[j] > 0 || dmgVis[j] !== F.D[j]) return true;
    const e = Math.pow(TB.xg * TV, 2) + Math.pow(TB.vg * TV * 0.1, 2) +
      Math.pow(F.u[0] * DISP, 2) + Math.pow(F.u[1] * DISP, 2) + Math.pow(F.u[2] * DISP, 2) +
      (Math.pow(F.v[0] * DISP, 2) + Math.pow(F.v[1] * DISP, 2) + Math.pow(F.v[2] * DISP, 2)) * 0.01 +
      Math.pow(CNT.u * DISP * CONT_EXAG, 2) * 20;
    const px = 0.3 / pxPerUnit;                      // stop once motion is under ~0.3 px
    if (e > px * px) return true;
    return quiet < STRIP_N + 4;
  }

  /* scene update from the state */
  const cGreen = C3(P.green), cAmber = C3(P.amber), cRed = C3(P.acc);
  function driftColor(r, out) {
    // green below ~0.4 %, amber around 1 %, red from ~2 % (illustrative thresholds)
    const p = r * 100;
    if (p < 1) out.copy(cGreen).lerp(cAmber, smooth(0.35, 1.0, p));
    else out.copy(cAmber).lerp(cRed, smooth(1.0, 2.0, p));
    return out;
  }
  function updateScene() {
    const tx = softLim(TB.xg * TV, TX_LIM);
    base.position.x = tx;
    // frame: drift exaggerated, the whole shape saturating gracefully at large amplitude
    const d1 = F.u[0] * DISP, d2 = F.u[1] * DISP, d3 = F.u[2] * DISP;
    const s3 = ROOF_SAT * Math.tanh(d3 / ROOF_SAT), sc = Math.abs(d3) > 1e-9 ? s3 / d3 : 1;
    colU.uDisp.value.set(d1 * sc, d2 * sc, s3);
    slabs[0].position.x = d1 * sc; slabs[1].position.x = d2 * sc; slabs[2].position.x = s3;
    for (let j = 0; j < 3; j++) {
      driftColor(tintLvl[j], colU.uTint.value[j]);
      colU.uAmt.value.setComponent(j, smooth(0.0005, 0.004, tintLvl[j]));
      colU.uDmg.value.setComponent(j, dmgVis[j]);
    }
    ghostMat.opacity = 0.5 * smooth(0.012, 0.07, Math.abs(s3));
    // containment: rigid shell sheared by its relative displacement
    const lean = (CNT.u * DISP * CONT_EXAG) / CT.top;
    cont.matrix.set(1, lean, 0, CT.x, 0, 1, 0, BASE_TOP, 0, 0, 1, CT.z, 0, 0, 0, 1);
    cont.matrixWorldNeedsUpdate = true;
    // response nodes glow with absolute acceleration
    for (let j = 0; j < 3; j++) {
      const e = clamp(Math.abs(F.a[j] + TB.ag) / (1.8 * ACC_FS), 0, 1);
      sensorGlows[j].material.opacity = 0.12 + 0.88 * e;
    }
    contGlow.material.opacity = 0.12 + 0.88 * clamp(Math.abs(CNT.a + TB.ag) / (1.8 * ACC_FS), 0, 1);
    // input arrow on the fixed ground
    const ar = Math.tanh(TB.ag / ACC_FS);
    arrow.scale.set(Math.abs(ar) < 1e-3 ? 1e-3 : ar * 1.15, 1, 1);
    arrowMat.opacity = 0.75 * smooth(0.01, 0.12, Math.abs(ar));
    outlineMat.opacity = hoverA * 0.85;
    placeCamera(AZ0 + parX * 0.06, EL0 - parY * 0.035);
  }

  function updateUI() {
    const pk = Math.max(F.pk[0], F.pk[1], F.pk[2]) * 100;
    const t = (narrow ? 'Drift ' : 'Peak drift ') + (pk > 5 ? '>5%' : pk.toFixed(1) + '%');
    if (t !== roText) { roText = t; ro.textContent = t; }
    const st = playing && !fadeOut ? 'stop' : 'shake';
    if (st !== btnState) {
      btnState = st;
      btn.textContent = st === 'stop' ? 'Stop' : 'Shake';
      btn.className = st === 'stop' ? 'fx-btn ghost' : 'fx-btn';
      btn.setAttribute('aria-label', st === 'stop' ? 'Stop the ground motion' : 'Run a synthetic ground motion');
    }
  }

  function renderNow(force) {
    if (!W || dead || !renderer || (building && !force)) return;
    updateScene();
    renderer.render(scene, camera);
    drawStrip();
    updateUI();
  }

  function frameLoop(now) {
    raf = 0;
    if (dead || !renderer) return;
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
    if (!raf && !dead && renderer && !building && onScreen && docVisible && W && busy()) { lastT = 0; raf = requestAnimationFrame(frameLoop); }
  }

  /* input */
  const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); cleanups.push(() => t.removeEventListener(ev, fn, opt)); };
  on(el, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest && e.target.closest('button, input, a, label')) return;
    engaged = true; autoplay = false;
    dragging = true; pid = e.pointerId; grabX = e.clientX;
    handBase = TB.xg; handT = TB.xg; handF = TB.xg;
    if (!playing) clearDamage(F);
    try { el.setPointerCapture(pid); } catch (err) { /* ignore */ }
    canvas.style.cursor = 'grabbing';
    kick();
  });
  on(el, 'pointermove', (e) => {
    if (e.pointerType === 'mouse' && W) {
      const r = el.getBoundingClientRect();
      parTX = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      parTY = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
      if (!rm) kick();
    }
    if (!dragging || e.pointerId !== pid) return;
    const raw = (e.clientX - grabX) / pxPerUnit / TV;      // metres of base travel
    handT = handBase + HAND_LIM * Math.tanh(raw * 0.9 / HAND_LIM);
  });
  on(el, 'pointerenter', (e) => { if (e.pointerType === 'mouse') { hover = true; kick(); } });
  on(el, 'pointerleave', (e) => {
    if (e.pointerType === 'mouse') { hover = false; parTX = 0; parTY = 0; kick(); }
  });
  const endDrag = (e) => {
    if (!dragging || (e && e.pointerId !== pid)) return;
    dragging = false; pid = -1;
    canvas.style.cursor = 'grab';
    kick();
  };
  on(el, 'pointerup', endDrag);
  on(el, 'pointercancel', endDrag);
  on(el, 'lostpointercapture', endDrag);

  const shove = (dir) => {
    engaged = true; autoplay = false;
    if (!playing && kbdT <= 0 && !dragging) clearDamage(F);
    handBase = TB.xg; handF = TB.xg;
    handT = clamp(TB.xg + dir * HAND_LIM * 0.8, -HAND_LIM, HAND_LIM);
    kbdT = 0.2;
    kick();
  };
  function onKey(e) {   // bound to each WebGL canvas by dressCanvas()
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); shove(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault(); kbdDir = -kbdDir; shove(kbdDir);
    } else if (e.key === 'Escape' && playing && !fadeOut) {
      fadeOut = true; updateUI(); kick();
    }
  }
  on(btn, 'click', () => {
    engaged = true; autoplay = false;
    if (playing && !fadeOut) fadeOut = true;
    else startQuake(false);
    updateUI();
    kick();
  });
  const syncRange = () => {
    pga = clamp(parseFloat(range.value) || PGA_DEF, PGA_MIN, PGA_MAX);
    range.setAttribute('aria-valuetext', 'Peak ground acceleration ' + pga.toFixed(2) + ' g');
    range.title = pga.toFixed(2) + ' g';
    if (rec && playing) applyGain();
  };
  on(range, 'input', syncRange);
  syncRange();

  /* lifecycle */
  let resizeObs = null, io = null;
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (resizeObs) resizeObs.disconnect();
    if (io) io.disconnect();
    cleanups.forEach((f) => f());
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (envRT) envRT.dispose();
    if (key.shadow.map) key.shadow.map.dispose();
    try { if (renderer) renderer.dispose(); } catch (e) { /* ignore */ }
    [canvas, vig, strip, hint, ui, desc].forEach((n) => n.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  // A real loss (driver reset, too many contexts): the 2D figure. release() unhooks this first,
  // so giving the context back on purpose never lands here.
  function onLost(e) {
    e.preventDefault();
    console.warn('[shake3d] WebGL context lost; switching to the 2D figure.');
    setTimeout(() => fallback(el), 0);
  }

  // Phones cap live WebGL contexts and drop the oldest, so the context is given back while the card
  // is more than ~2 viewports away and made again within ~1. The simulation state lives here and is
  // kept (it simply pauses); a 2D snapshot of the last frame fills the canvas's slot meanwhile.
  function release() {
    if (dead) return;
    if (building) { gen++; return; }     // a restore in flight stops and gives its context back
    if (!renderer) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    lastT = 0;
    const cv = canvas, r = renderer;
    if (!poster) {
      poster = document.createElement('canvas');
      poster.className = 'fx3d-stage';
      poster.setAttribute('aria-hidden', 'true');
      poster.style.background = css(P.bg);
    }
    if (W && !r.getContext().isContextLost()) {
      renderNow();                       // draw now: the drawing buffer can only be read in this task
      poster.width = cv.width; poster.height = cv.height;
      poster.getContext('2d').drawImage(cv, 0, 0);
    }
    cv.replaceWith(poster); canvas = poster;
    if (dragging) { dragging = false; pid = -1; }
    giveBack(r);
  }
  // Everything uploaded to this renderer's context, then the context itself.
  function giveBack(r) {
    r.domElement.removeEventListener('webglcontextlost', onLost);
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });   // re-uploaded on the next render
    if (sensorGlows[0].geometry) sensorGlows[0].geometry.dispose();                    // the sprites' shared quad
    if (envRT) { envRT.dispose(); envRT = null; scene.environment = null; }
    if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
    try { r.dispose(); r.forceContextLoss(); } catch (e) { /* ignore */ }
    if (renderer === r) renderer = null;
  }
  // Made again in chunks, in a scheduler slot, on a canvas off the page: shaders compile, an off-page
  // warm-up frame runs, and only then does the new canvas replace the poster, with the first frame
  // drawn in the same task. A release() meanwhile (gen bumped) stops it and gives the context back.
  async function restore() {
    if (renderer || dead || building) return;
    building = true;
    const g = ++gen;
    const ok = () => g === gen && !dead;
    const doneR = await S.slot(el);
    let r = null;
    try {
      if (!ok() || renderer) return;
      try { r = makeRenderer(); }
      catch (err) { console.warn('[shake3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); return; }
      renderer = r;
      dressCanvas(r.domElement);
      await Y();
      if (!ok()) return;
      await makeEnv();
      await Y();
      if (!ok()) return;
      await upload(r, ok);
      if (!ok()) return;
      await compileBatched(THREE, r, scene, camera, Y, 4, ok);
      if (!ok()) return;
      resize();                          // sizes only: nothing is drawn while building
      await Y();
      if (!ok()) return;
      renderNow(true);                   // off-page warm-up frame (shadow pass, depth programs)
      await Y();
      if (!ok()) return;
      canvas.replaceWith(r.domElement); canvas = r.domElement;
      building = false;
      renderNow();                       // the first frame, in the same task as the swap (no blank frame)
      if (poster) poster.width = poster.height = 0;
      kick();
    } finally {
      if (r && !ok() && !dead) giveBack(r);   // released meanwhile: nothing stays live off screen
      building = false;
      doneR();
    }
  }
  // GPU uploads, one texture per chunk
  async function upload(r, ok) {
    for (const d of disposables) {
      if (!d.isTexture || dead || (ok && !ok())) continue;
      r.initTexture(d);
      await Y();
    }
  }

  await upload(renderer);
  await compileBatched(THREE, renderer, scene, camera, Y);

  if (rm) {
    // A still frame: the instant of peak drift in a record, with its trace behind it.
    const cb = startQuake(false);
    const steps = Math.round(cb.tpk * 60);
    for (let i = 0; i < steps; i++) advance(1 / 60);
    stopPlay(); act = Math.min(act, 0.6);
    await Y();
  }

  if (dead || el.dataset.fxMounted) {    // torn down, or the 2D figure took the card meanwhile
    if (farWatch) farWatch.disconnect();
    delete el._fx3dAbort;
    if (!dead) { try { renderer.domElement.removeEventListener('webglcontextlost', onLost); renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ } }
    return;
  }
  // The overlays go in hidden, so the layout can be measured; the canvas stays off the page until
  // an off-page warm-up frame has run, then goes in with the first frame drawn in the same task.
  const overlays = [vig, strip, hint, ui];
  overlays.forEach((n) => { n.style.visibility = 'hidden'; });
  el.append(vig, strip, hint, ui, desc);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';
  resize();                          // layout and sizes only: nothing is drawn while building
  await Y();
  renderNow(true);                   // off-page warm-up frame (shadow map, depth programs)
  await Y();
  if (farWatch) farWatch.disconnect();
  delete el._fx3dAbort;
  building = false;
  el.insertBefore(canvas, el.firstChild);
  overlays.forEach((n) => { n.style.visibility = ''; });
  renderNow();

  if ('ResizeObserver' in window) { resizeObs = new ResizeObserver(() => { resize(); kick(); }); resizeObs.observe(el); }
  else on(window, 'resize', () => { resize(); kick(); });

  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver((es) => {
      onScreen = es[es.length - 1].isIntersecting;
      if (onScreen) kick();
    }, { threshold: 0 });
    io.observe(el);
    const near = new IntersectionObserver((es) => { if (es[es.length - 1].isIntersecting) restore(); }, { rootMargin: '100% 0px' });
    const far = new IntersectionObserver((es) => { if (!es[es.length - 1].isIntersecting) release(); }, { rootMargin: '200% 0px' });
    near.observe(el); far.observe(el);
    cleanups.push(() => { near.disconnect(); far.disconnect(); });
  } else { onScreen = true; kick(); }
  on(document, 'visibilitychange', () => {
    docVisible = !document.hidden;
    if (docVisible) kick();
  });
  if (/[?&]fxdebug\b/.test(location.search)) {
    // test hook: step the figure without rAF, and time whole frames including the GPU
    el._fx3d = {
      step(n = 1, dt = 1 / 60) { for (let i = 0; i < n; i++) advance(dt); renderNow(); },
      shake() { btn.click(); },
      time(n = 60) {
        const gl = renderer.getContext(), t0 = performance.now();
        for (let i = 0; i < n; i++) { advance(1 / 60); renderNow(); }
        gl.finish();
        return (performance.now() - t0) / n;
      },
      state: () => ({ xg: TB.xg, u: Array.from(F.u), pk: Array.from(F.pk), D: Array.from(F.D), uc: CNT.u, playing, W, H, dpr, busy: busy(), raf: !!raf, onScreen, live: !!renderer }),
      get renderer() { return renderer; }, scene, key, camera,
    };
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (dead || !W) return;
      layoutStrip();
      if (!raf) renderNow();
    });
  }
}
