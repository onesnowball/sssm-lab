/* Ultrasonic crack detection, three.js edition, for the SSSM Lab site.
   A live numerical model. The 2D scalar wave equation is solved on the GPU (leapfrog
   scheme, ping-pong half-float render targets) over the vertical cut face of a concrete
   slab. Aggregate pieces are faster than the mortar and air voids are hard scatterers, so
   the coda scatters like diffuse ultrasound; the crack is a void strip whose position and
   depth you set. An uncracked copy of the same slab runs in the same pass and gives the
   "no crack" reference trace. The sides and bottom have damping sponges; the top is free.
   The scope trace is the receiver footprint, sampled from the simulation every step.
   Illustrative only: sizes, speeds and times are not from a test.
   Uses a CPU solver when float render targets are missing, and hands the card to the 2D
   figure (assets/fx/wave.js, window.FX2D.wave) when three.js or WebGL fail.
   GPU budget: the renderer exists only while the card is within about a viewport of the
   screen; further than two viewports it is disposed and a still of the last frame stays. */

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="wave"]'));
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const TAU = Math.PI * 2;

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

let threeP = null;
let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) NODES.forEach(claim);

// Claim the card now (so wave.js leaves it alone) and load three.js once it comes near.
function claim(el) {
  if (el.dataset.fxMounted || el.dataset.fx3d) return;
  el.dataset.fx3d = 'lazy';
  if (!('IntersectionObserver' in window)) { start(el); return; }
  const io = new IntersectionObserver((es) => {
    if (!es.some((e) => e.isIntersecting)) return;
    io.disconnect();
    start(el);
  }, { rootMargin: '100% 0px' });
  io.observe(el);
}

async function start(el) {
  if (el.dataset.fxMounted) return;
  el.dataset.fx3d = 'loading';
  let THREE, RoomEnvironment = null;
  try {
    THREE = await Promise.race([
      threeP || (threeP = import('three')),
      new Promise((_, rej) => setTimeout(() => rej(new Error('three.js load timed out')), 15000)),
    ]);
  } catch (err) {
    console.warn('[wave3d] three.js did not load; showing the 2D figure.', err);
    fallback(el);
    return;
  }
  try { ({ RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js')); } catch (err) { /* optional */ }
  if (el.dataset.fxMounted) return;          // the 2D figure got there first
  try { mount(el, THREE, RoomEnvironment); }
  catch (err) { console.warn('[wave3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  if (el.dataset.fxMounted) return;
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

/* ── shaders ───────────────────────────────────────── */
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

const SURF_VS = /* glsl */`
varying vec2 vUv;
varying vec3 vWorld;
void main() {
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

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
uniform vec3 uKeyDir;
uniform vec3 uKeyCol;
uniform vec3 uSky;
uniform vec3 uGround;
uniform vec3 uRim;
`;

// The cut face: the concrete, the live wave field glowing over it, the crack and the
// vision tracker's corner brackets.
const SECTION_FS = /* glsl */`
uniform sampler2D uAlb;
uniform float uFade;
uniform float uBump;
uniform vec4 uBox;     // tracker box: x0, x1 (fractions of L), q0, q1 (fractions of D)
uniform float uBoxA;
uniform vec3 uAcc;
uniform float uTx;
varying vec2 vUv;
varying vec3 vWorld;
${CRACK_GLSL}
${FIELD_GLSL}
void main() {
  vec2 sq = vec2(vUv.x, 1.0 - vUv.y);
  vec3 alb = texture2D(uAlb, vUv).rgb;
  vec2 e = 1.0 / uFieldSize;
  // display gain that offsets geometric spreading from the transmitter (display only)
  float rs = length(vec2(sq.x - uTx, sq.y * ASPECT));
  float gs = uFade * clamp(pow((rs + 0.04) / 0.26, 0.45), 0.5, 1.6);
  float f = fieldAt(vUv) * gs;
  float fx = (fieldAt(vUv + vec2(e.x, 0.0)) - fieldAt(vUv - vec2(e.x, 0.0))) * gs;
  float fy = (fieldAt(vUv + vec2(0.0, e.y)) - fieldAt(vUv - vec2(0.0, e.y))) * gs;
  vec3 n = normalize(vec3(-fx * uBump, -fy * uBump, 1.0));
  float diff = max(dot(n, uKeyDir), 0.0);
  vec3 amb = mix(uGround, uSky, 0.5 + 0.5 * n.y);
  vec3 col = alb * (uKeyCol * diff + amb);
  float I = 1.0 - exp(-1.5 * abs(f));
  col = col * (1.0 - 0.45 * I) + cmap(f);
  // crack: a void, so black, with a faint lit lip on its left
  float px = fwidth(sq.x);
  float sd = crackSD(sq);
  float ck = 1.0 - smoothstep(-0.6 * px, 0.6 * px, sd);
  float lip = (1.0 - smoothstep(0.0, 1.6 * px, abs(sd - px))) * step(sq.y, uCrack.y) *
              step(sq.x, uCrack.x + crackWander(sq.y));
  col += uRim * lip * 0.35;
  col = mix(col, vec3(0.0025, 0.0022, 0.002), ck * step(0.00001, uCrack.y));
  // edges of the cut catch the light
  float ey = fwidth(vUv.y);
  col += uRim * (1.0 - smoothstep(0.0, 2.2 * ey, 1.0 - vUv.y)) * 0.9;
  col += uRim * (1.0 - smoothstep(0.0, 1.6 * px, 1.0 - vUv.x)) * 0.35;
  // tracker brackets
  if (uBoxA > 0.001) {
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
    float aMix = line * (corner + (1.0 - corner) * 0.38 * dash) * uBoxA;
    col = mix(col, uAcc * 1.25, aMix);
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// The top face: the surface ripple from the simulation (lighting only), the crack mouth
// and the couplant under each transducer, which glows as it sends or receives.
const TOP_FS = /* glsl */`
#define LEN ${L.toFixed(3)}
#define THK ${T.toFixed(3)}
#define RTD ${R_TD.toFixed(3)}
uniform sampler2D uAlb;
uniform float uFade;
uniform float uRipple;
uniform vec4 uTd;      // tx s, rx s, tx glow, rx glow
uniform vec3 uAcc;
varying vec2 vUv;
varying vec3 vWorld;
${CRACK_GLSL}
${FIELD_GLSL}
float topWander(float z) { return 0.004 * (sin(z * 9.0 + 0.4) * 0.7 + sin(z * 23.0 + 2.0) * 0.3 - (sin(0.4) * 0.7 + sin(2.0) * 0.3)); }
float contact(float s0, float z) {
  float d = length(vec2((vUv.x - s0) * LEN, z * THK));
  return exp(-max(d - RTD * 0.92, 0.0) * 30.0) * smoothstep(RTD * 0.55, RTD * 0.95, d);
}
void main() {
  float s = vUv.x, zf = vUv.y;
  vec3 alb = texture2D(uAlb, vUv).rgb;
  float tv = 1.0 - 0.5 / uFieldSize.y, e = 1.0 / uFieldSize.x;
  float f0 = fieldAt(vec2(s, tv)) * uFade;
  float df = (fieldAt(vec2(s + e, tv)) - fieldAt(vec2(s - e, tv))) * uFade;
  vec3 n = normalize(vec3(-df * uRipple, 1.0, 0.0));
  vec3 V = normalize(cameraPosition - vWorld);
  float diff = max(dot(n, uKeyDir), 0.0);
  vec3 amb = mix(uGround, uSky, 0.5 + 0.5 * n.y);
  vec3 col = alb * (uKeyCol * diff + amb);
  vec3 H = normalize(uKeyDir + V);
  col += uKeyCol * pow(max(dot(n, H), 0.0), 50.0) * 0.1 * smoothstep(0.02, 0.3, abs(df));
  col += cmap(f0) * 0.3 * (1.0 - smoothstep(0.0, 0.85, zf));
  // crack mouth
  float px = fwidth(s);
  float hw = max(uCrack.z, uCrack.w);
  float xw = abs(s - uCrack.x - topWander(zf));
  float ck = (1.0 - smoothstep(hw - 0.7 * px, hw + 0.7 * px, xw)) * step(0.00001, uCrack.y);
  float lip = (1.0 - smoothstep(0.0, 1.5 * px, abs(xw - hw - px))) * step(s, uCrack.x + topWander(zf));
  col += uRim * lip * 0.25;
  col = mix(col, vec3(0.0025, 0.0022, 0.002), ck);
  // couplant glow
  col += uAcc * (contact(uTd.x, zf) * (0.12 + 2.2 * uTd.z) + contact(uTd.y, zf) * (0.12 + 2.2 * uTd.w));
  // the cut edge catches the light
  col += uRim * (1.0 - smoothstep(0.0, 2.2 * fwidth(zf), zf)) * 0.9;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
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
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [46, 230, 214]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), conc: cv('--fx-concrete', [207, 200, 187]),
    line: cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)',
    neg: [116, 100, 255],
  };
  P.hot = mix(P.acc, [255, 255, 255], 0.6);
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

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
  desc.id = 'fx-wave3d-desc-' + id;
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
  Object.assign(range, { type: 'range', className: 'fx-range', id: 'fx-wave3d-depth-' + id, min: String(DMIN), max: String(DMAX), step: '1' });
  range.value = String(D0);
  lab.htmlFor = range.id;
  range.setAttribute('aria-label', 'Crack depth');
  range.setAttribute('aria-valuetext', D0 + ' millimetres, illustrative');
  const ro = document.createElement('span');
  ro.className = 'fx-readout';
  ro.title = 'Crack depth (illustrative scale)';
  ro.textContent = D0 + ' mm';
  ui.append(btn, lab, range, ro);
  el.insertBefore(poster, el.firstChild);
  el.append(stage, scope, crackTag, txTag, rxTag, hint, ui, desc);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* scene (CPU-side objects; they outlive any one renderer) */
  const disposables = [];
  const keep = (o) => { disposables.push(o); return o; };
  const scene = new THREE.Scene();
  scene.background = C3(P.bg);
  const camera = new THREE.PerspectiveCamera(24, 4 / 3, 0.1, 80);
  const TARGET = new THREE.Vector3(0, -0.85, -0.45);
  const AZ0 = 0.3, EL0 = 0.3, DIST = 13;

  const keyDir = new THREE.Vector3(-0.5, 0.78, 0.5).normalize();
  const hemi = new THREE.HemisphereLight(C3(mix(P.ink, [150, 190, 255], 0.4)), C3(mul(P.bg, 0.8)), 0.9);
  const key = new THREE.DirectionalLight(C3([255, 242, 226]), 3.4);
  key.position.copy(keyDir).multiplyScalar(10);
  scene.add(hemi, key);

  function canvasTex(w, h, draw, opt = {}) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = opt.linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }
  const agg = makeAggregate();
  const stonePoly = (g, pts, s, sy) => {
    g.beginPath();
    for (let k = 0; k < pts.length; k += 2) { const x = pts[k] * s, y = pts[k + 1] * sy; if (k) g.lineTo(x, y); else g.moveTo(x, y); }
    g.closePath();
  };
  const C = P.conc;
  const sand = (g, w, h, rnd, n, light) => {
    for (let i = 0; i < n; i++) {
      g.fillStyle = rnd() < 0.5 ? 'rgba(0,0,0,' + (0.12 + rnd() * 0.18).toFixed(2) + ')' : css(mul(C, light), 0.06 + rnd() * 0.14);
      g.fillRect(rnd() * w, rnd() * h, 1.3, 1.3);
    }
  };
  // the cut face: the same pieces that set the wave speed
  const ALB_W = 1024, ALB_H = Math.round(1024 * ASPECT);
  const sectionTex = canvasTex(ALB_W, ALB_H, (g, w, h) => {
    const rnd = mulberry32(4401), s = w, sy = h / ASPECT;
    const lg = g.createLinearGradient(0, 0, 0, h);
    lg.addColorStop(0, css(mul(C, 0.4))); lg.addColorStop(1, css(mul(C, 0.3)));
    g.fillStyle = lg; g.fillRect(0, 0, w, h);
    sand(g, w, h, rnd, w * h * 0.05, 0.75);
    for (const st of agg.stones) {
      const tone = st.tone, warm = st.warm;
      stonePoly(g, st.pts, s, sy);
      g.fillStyle = css([C[0] * tone * (0.96 + warm * 0.12), C[1] * tone, C[2] * tone * (1.06 - warm * 0.18)]);
      g.fill();
      if (st.r * s > 5) {
        g.save(); g.clip();
        const gr = g.createLinearGradient((st.x - st.r) * s, (st.y - st.r) * sy, (st.x + st.r) * s, (st.y + st.r) * sy);
        gr.addColorStop(0, 'rgba(255,255,255,0.10)'); gr.addColorStop(0.55, 'rgba(255,255,255,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.16)');
        g.fillStyle = gr; g.fillRect((st.x - st.r * 1.6) * s, (st.y - st.r * 1.6) * sy, st.r * 3.2 * s, st.r * 3.2 * sy);
        for (let i = 0; i < st.r * s * 2; i++) {
          g.fillStyle = rnd() < 0.5 ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.07)';
          g.fillRect((st.x + (rnd() - 0.5) * 2 * st.r) * s, (st.y + (rnd() - 0.5) * 2 * st.r) * sy, 1.2, 1.2);
        }
        g.restore();
      }
      stonePoly(g, st.pts, s, sy);
      g.strokeStyle = 'rgba(0,0,0,0.28)'; g.lineWidth = 0.9; g.stroke();
    }
    for (const v of agg.voids) {
      g.beginPath(); g.arc(v.x * s, v.y * sy, Math.max(1.6, v.r * s), 0, TAU); g.fillStyle = 'rgba(3,3,3,0.92)'; g.fill();
      g.beginPath(); g.arc(v.x * s, v.y * sy, Math.max(1.6, v.r * s), 0.3, Math.PI - 0.3); g.strokeStyle = css(C, 0.3); g.lineWidth = 0.8; g.stroke();
    }
    const vg = g.createLinearGradient(0, h - 40, 0, h);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.25)');
    g.fillStyle = vg; g.fillRect(0, h - 40, w, 40);
  });
  const genericConcrete = (seed, base) => (g, w, h) => {
    const rnd = mulberry32(seed);
    g.fillStyle = css(mul(C, base)); g.fillRect(0, 0, w, h);
    sand(g, w, h, rnd, w * h * 0.06, 0.9);
    const n = Math.round(w * h / 900);
    for (let i = 0; i < n; i++) {
      const x = rnd() * w, y = rnd() * h, r = 1.5 + Math.pow(rnd(), 2.2) * 9, tone = base * (0.82 + rnd() * 0.3);
      g.beginPath();
      const nv = 7, rot = rnd() * TAU;
      for (let v = 0; v < nv; v++) {
        const an = rot + v / nv * TAU, rr = r * (0.7 + 0.3 * rnd());
        if (v) g.lineTo(x + Math.cos(an) * rr, y + Math.sin(an) * rr); else g.moveTo(x + Math.cos(an) * rr, y + Math.sin(an) * rr);
      }
      g.closePath(); g.fillStyle = css(mul(C, tone), 0.55); g.fill();
    }
  };
  const topTex = canvasTex(1024, Math.round(1024 * T / L), (g, w, h) => {
    genericConcrete(1203, 0.5)(g, w, h);
    const rnd = mulberry32(77);                      // faint float marks
    g.strokeStyle = 'rgba(255,255,255,0.035)'; g.lineWidth = 6;
    for (let i = 0; i < 14; i++) {
      g.beginPath(); const y = rnd() * h; g.moveTo(-20, y);
      g.bezierCurveTo(w * 0.3, y + (rnd() - 0.5) * 60, w * 0.7, y + (rnd() - 0.5) * 60, w + 20, y + (rnd() - 0.5) * 30); g.stroke();
    }
  });
  const endTex = canvasTex(Math.round(512 * T / D), 512, genericConcrete(5150, 0.36));
  const glowTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.16, 'rgba(255,255,255,0.6)');
    gr.addColorStop(0.42, 'rgba(255,255,255,0.16)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });
  const blobTex = canvasTex(128, 128, (g) => {
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(0,0,0,0.8)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.45)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  });
  const FL = { x0: -9, x1: 9, z0: -7, z1: 6 };
  const floorTex = canvasTex(1536, Math.round(1536 * (FL.z1 - FL.z0) / (FL.x1 - FL.x0)), (g, w, h) => {
    const X = (x) => (x - FL.x0) / (FL.x1 - FL.x0) * w, Z = (z) => (z - FL.z0) / (FL.z1 - FL.z0) * h, ppu = w / (FL.x1 - FL.x0);
    g.fillStyle = css(mix(P.bg, P.ink, 0.06)); g.fillRect(0, 0, w, h);
    const lines = (stp, al, lw) => {
      g.strokeStyle = css(P.ink, al); g.lineWidth = lw; g.beginPath();
      for (let x = Math.ceil(FL.x0 / stp) * stp; x <= FL.x1 + 1e-6; x += stp) { g.moveTo(X(x), 0); g.lineTo(X(x), h); }
      for (let z = Math.ceil(FL.z0 / stp) * stp; z <= FL.z1 + 1e-6; z += stp) { g.moveTo(0, Z(z)); g.lineTo(w, Z(z)); }
      g.stroke();
    };
    lines(0.25, 0.03, 1.2); lines(1, 0.07, 1.8);
    const gr = g.createRadialGradient(X(0), Z(-0.6), 2.4 * ppu, X(0), Z(-0.6), 7.5 * ppu);
    gr.addColorStop(0, css(P.bg, 0)); gr.addColorStop(1, css(P.bg, 0.96));
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  // transducer cut face: housing walls, backing, piezo element, wear plate
  const CUT_W = 256, CUT_H = Math.round(256 * H_TD / (2 * R_TD));
  const cutLayers = (g, w, h, glowOnly) => {
    const wall = Math.round(w * 0.1), wear = Math.round(h * 0.07), pz = Math.round(h * 0.15);
    if (glowOnly) { g.fillStyle = '#000'; g.fillRect(0, 0, w, h); g.fillStyle = '#fff'; g.fillRect(wall, h - wear - pz, w - 2 * wall, pz); return; }
    const mg = g.createLinearGradient(0, 0, w, 0);
    mg.addColorStop(0, '#5c6873'); mg.addColorStop(0.5, '#c9d2da'); mg.addColorStop(1, '#5c6873');
    g.fillStyle = mg; g.fillRect(0, 0, w, h);
    const rnd = mulberry32(31);
    g.fillStyle = '#1a232c'; g.fillRect(wall, Math.round(h * 0.1), w - 2 * wall, h - wear - pz - Math.round(h * 0.1));
    for (let i = 0; i < 900; i++) {
      g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.25)';
      g.fillRect(wall + rnd() * (w - 2 * wall), h * 0.1 + rnd() * (h * 0.6), 2, 2);
    }
    g.fillStyle = css(mix(P.acc, [20, 40, 50], 0.35)); g.fillRect(wall, h - wear - pz, w - 2 * wall, pz);
    g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillRect(wall, h - wear - pz, w - 2 * wall, 2); g.fillRect(wall, h - wear - 2, w - 2 * wall, 2);
    g.fillStyle = '#9aa5ae'; g.fillRect(0, h - wear, w, wear);
    g.fillStyle = '#2b3640'; g.fillRect(w / 2 - 10, 0, 20, h * 0.1);
    g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 2; g.strokeRect(1, 1, w - 2, h - 2);
  };
  const cutTex = canvasTex(CUT_W, CUT_H, (g, w, h) => cutLayers(g, w, h, false));
  const cutGlowTex = canvasTex(CUT_W, CUT_H, (g, w, h) => cutLayers(g, w, h, true), { linear: true });

  /* materials */
  const linP = C3(P.acc);
  const sharedU = {
    uField: { value: null }, uFieldSize: { value: new THREE.Vector2(256, 116) }, uGain: { value: 0.8 },
    uPos: { value: linP }, uNeg: { value: C3(P.neg) }, uHot: { value: C3(P.hot) },
    uKeyDir: { value: keyDir.clone() }, uKeyCol: { value: new THREE.Vector3(1.12, 1.06, 0.98) },
    uSky: { value: C3(mix([150, 175, 205], P.bg, 0.25)).multiplyScalar(0.62) }, uGround: { value: C3(P.bg).multiplyScalar(0.5) },
    uRim: { value: C3(mix(P.conc, [255, 255, 255], 0.3)).multiplyScalar(0.5) },
    uCrack: { value: new THREE.Vector4(0.5, D0 / D_MM, 0.004, 1 / 256) },
    uFade: { value: 0 }, uAcc: { value: linP },
  };
  const surfMat = (fs, extra) => keep(new THREE.ShaderMaterial({
    uniforms: Object.assign({}, sharedU, extra), vertexShader: SURF_VS, fragmentShader: fs, defines: {},
  }));
  const secU = { uAlb: { value: sectionTex }, uTx: { value: S_TX }, uBump: { value: 0.35 }, uBox: { value: new THREE.Vector4(0.45, 0.55, 0.01, 0.4) }, uBoxA: { value: 0.9 } };
  const topU = { uAlb: { value: topTex }, uRipple: { value: 2.2 }, uTd: { value: new THREE.Vector4(S_TX, S_RX, 0, 0) } };
  const mSection = surfMat(SECTION_FS, secU);
  const mTop = surfMat(TOP_FS, topU);
  const M = (o) => keep(new THREE.MeshStandardMaterial(o));
  const mEnd = M({ map: endTex, roughness: 0.92 });
  const mMetal = M({ color: C3([196, 206, 214]), metalness: 0.35, roughness: 0.3 });
  const mMetalDk = M({ color: C3([120, 132, 142]), metalness: 0.35, roughness: 0.38 });
  const mCable = M({ color: C3([18, 24, 30]), roughness: 0.55 });
  const mCutTx = M({ map: cutTex, roughness: 0.6, metalness: 0.1, emissive: C3(P.acc), emissiveMap: cutGlowTex, emissiveIntensity: 0.15 });
  const mCutRx = M({ map: cutTex, roughness: 0.6, metalness: 0.1, emissive: C3(P.acc), emissiveMap: cutGlowTex, emissiveIntensity: 0.15 });
  const mFloor = keep(new THREE.MeshBasicMaterial({ map: floorTex }));
  const mBlob = keep(new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, color: 0x000000, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  const geo = (g) => keep(g);

  /* floor and slab */
  {
    const fl = new THREE.Mesh(geo(new THREE.PlaneGeometry(FL.x1 - FL.x0, FL.z1 - FL.z0)), mFloor);
    fl.rotation.x = -Math.PI / 2; fl.position.set((FL.x0 + FL.x1) / 2, -D, (FL.z0 + FL.z1) / 2);
    scene.add(fl);
    const bl = new THREE.Mesh(geo(new THREE.PlaneGeometry(L + 1.5, T + 1.4)), mBlob);
    bl.rotation.x = -Math.PI / 2; bl.position.set(0.12, -D + 0.002, -T / 2 - 0.1); bl.renderOrder = 1;
    scene.add(bl);
  }
  const section = new THREE.Mesh(geo(new THREE.PlaneGeometry(L, D)), mSection);
  section.position.set(0, -D / 2, 0);
  scene.add(section);
  const top = new THREE.Mesh(geo(new THREE.PlaneGeometry(L, T)), mTop);
  top.rotation.x = -Math.PI / 2; top.position.set(0, 0, -T / 2);
  scene.add(top);
  for (const sgn of [1, -1]) {
    const endM = new THREE.Mesh(geo(new THREE.PlaneGeometry(T, D)), mEnd);
    endM.rotation.y = sgn * Math.PI / 2; endM.position.set(sgn * L / 2, -D / 2, -T / 2);
    scene.add(endM);
  }

  /* transducers, cut in half by the same plane as the slab */
  const sx = (s) => (s - 0.5) * L;
  const glowMat = () => {
    const m = keep(new THREE.SpriteMaterial({ map: glowTex, color: C3(P.acc), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0 }));
    m.toneMapped = false;
    return m;
  };
  const housingGeo = geo(new THREE.CylinderGeometry(R_TD, R_TD, H_TD, 40, 1, true, Math.PI / 2, Math.PI));
  const capGeo = geo(new THREE.CircleGeometry(R_TD, 32, 0, Math.PI)); capGeo.rotateX(-Math.PI / 2);
  const cutGeo = geo(new THREE.PlaneGeometry(2 * R_TD, H_TD));
  const plugGeo = geo(new THREE.CylinderGeometry(0.055, 0.055, 0.09, 20, 1, false, Math.PI / 2, Math.PI));
  const plugCutGeo = geo(new THREE.PlaneGeometry(0.11, 0.09));
  const tdGlow = [];
  [S_TX, S_RX].forEach((s, k) => {
    const g = new THREE.Group();
    g.position.set(sx(s), 0, 0);
    const hs = new THREE.Mesh(housingGeo, mMetal); hs.position.y = H_TD / 2; g.add(hs);
    const cap = new THREE.Mesh(capGeo, mMetalDk); cap.position.y = H_TD; g.add(cap);
    const cut = new THREE.Mesh(cutGeo, k ? mCutRx : mCutTx); cut.position.set(0, H_TD / 2, 0.0015); g.add(cut);
    const plug = new THREE.Mesh(plugGeo, mMetalDk); plug.position.y = H_TD + 0.045; g.add(plug);
    const pc = new THREE.Mesh(plugCutGeo, mCable); pc.position.set(0, H_TD + 0.045, 0.0015); g.add(pc);
    const dir = k === 0 ? -1 : 1;
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, H_TD + 0.08, -0.03), new THREE.Vector3(0, H_TD + 0.32, -0.22),
      new THREE.Vector3(dir * 0.2, H_TD + 0.34, -0.75), new THREE.Vector3(dir * 0.45, 0.1, -T - 0.28),
      new THREE.Vector3(dir * 0.7, -D + 0.03, -T - 0.75), new THREE.Vector3(dir * 1.3, -D + 0.03, -T - 1.3),
    ]);
    g.add(new THREE.Mesh(geo(new THREE.TubeGeometry(curve, 64, 0.026, 8, false)), mCable));
    const blob = new THREE.Mesh(geo(new THREE.PlaneGeometry(R_TD * 3.2, R_TD * 2.2)), mBlob);
    blob.rotation.x = -Math.PI / 2; blob.position.set(0.04, 0.001, -R_TD * 0.55); blob.renderOrder = 1;
    g.add(blob);
    const sp = new THREE.Sprite(glowMat());
    sp.scale.set(0.9, 0.9, 1); sp.position.set(0, 0.05, 0.03); sp.renderOrder = 3;
    g.add(sp);
    tdGlow.push(sp);
    scene.add(g);
  });

  // framing bounds
  const BOUNDS = [];
  for (const x of [-L / 2, L / 2]) for (const y of [-D, 0]) for (const z of [-T, 0]) BOUNDS.push(new THREE.Vector3(x, y, z));
  for (const s of [S_TX, S_RX]) BOUNDS.push(new THREE.Vector3(sx(s), H_TD + 0.36, -0.2));

  /* simulation passes */
  const quadGeo = geo(new THREE.BufferGeometry());
  quadGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const quadCam = new THREE.Camera();
  const simU = {
    uState: { value: null }, uMed: { value: null }, uSize: { value: new THREE.Vector2() },
    uSrc: { value: new THREE.Vector4() }, uCrack: sharedU.uCrack,
  };
  const passMat = (fs, u) => keep(new THREE.ShaderMaterial({ uniforms: u, vertexShader: QUAD_VS, fragmentShader: fs, depthTest: false, depthWrite: false }));
  const mSim = passMat(SIM_FS, simU);
  const probeU = { uState: { value: null }, uRx: { value: new THREE.Vector2() } };
  const mProbe = passMat(PROBE_FS, probeU);
  const copyU = { uState: { value: null }, uConst: { value: new THREE.Vector4() }, uUseConst: { value: 0 } };
  const mCopy = passMat(COPY_FS, copyU);
  const quad = new THREE.Mesh(quadGeo, mSim);
  quad.frustumCulled = false;
  const passScene = new THREE.Scene();
  passScene.add(quad);

  /* state */
  let W = 0, H = 0, dpr = 1, narrow = false;
  let renderer = null, glCanvas = null, gpuGen = 0, releasing = false, envTex = null, shaderFailed = false;
  let mode = 'gpu';                         // 'gpu' or 'cpu'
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
    let m = 0, r = 0;
    for (let i = -2; i <= 2; i++) { m += cpu.a[row + i]; r += cpu.b[row + i]; }
    return [m * 0.2, r * 0.2];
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
    for (const r of [rtA, rtB, rtSnap, rtProbe]) if (r) r.dispose();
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

  /* GPU lifecycle */
  function createGPU() {
    if (renderer || dead) return;
    glCanvas = document.createElement('canvas');
    glCanvas.setAttribute('aria-hidden', 'true');
    glCanvas.style.pointerEvents = 'none';
    glCanvas.dataset.engine = 'three.js r' + THREE.REVISION;
    const r = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, powerPreference: 'default' });
    if (!r.capabilities.isWebGL2) { r.dispose(); throw new Error('WebGL2 unavailable'); }
    renderer = r;
    gpuGen++;
    shaderFailed = false;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.setClearColor(0x000000, 0);
    r.debug.onShaderError = (gl, prog, vs, fs) => {
      shaderFailed = true;
      console.warn('[wave3d] shader error', gl.getShaderInfoLog(vs) || '', gl.getShaderInfoLog(fs) || '', gl.getProgramInfoLog(prog) || '');
    };
    glCanvas.addEventListener('webglcontextlost', onContextLost);
    // the environment map is rendered into half-float targets too, so it needs the same support
    const floatExt = r.extensions.has('EXT_color_buffer_float') || r.extensions.has('EXT_color_buffer_half_float');
    if (RoomEnvironment && floatExt) {
      try {
        const pm = new THREE.PMREMGenerator(r);
        const room = new RoomEnvironment();
        envTex = pm.fromScene(room, 0.04).texture;
        scene.environment = envTex; scene.environmentIntensity = 0.4;
        if (room.dispose) room.dispose();
        pm.dispose();
      } catch (err) { /* optional */ }
    }
    mMetal.metalness = envTex ? 0.85 : 0.35; mMetalDk.metalness = envTex ? 0.8 : 0.35;   // no reflections to show without it
    el.insertBefore(glCanvas, poster.nextSibling);
    sizeRenderer();
    mode = 'gpu';
    if (!sim || sim.NX !== gridFor(W)) setupGrid(gridFor(W));
    makeRTs();
    if (!floatTargetsWork()) {
      mode = 'cpu';
      freeRTs();
      if (sim.NX !== gridFor(W)) setupGrid(gridFor(W));
      cpuSetup();
    }
    el.dataset.fxSolver = mode;
    applyFieldMode();
    if (mode === 'gpu') {
      gpuClear();
      quad.material = mSim;
      renderer.compile(passScene, quadCam);
    } else cpuClear();
    renderer.setRenderTarget(null);
    renderer.compile(scene, camera);
    if (shaderFailed) throw new Error('shader compile error');
    simOn = false; fade = 0; fading = false; snapReady = false; box.init = false;
    renderNow();
    if (shaderFailed) throw new Error('shader compile error');
    poster.style.opacity = '0';
    if (rm) startStill();
    else if (onScreen) nextPulseAt = performance.now() + 350;
    kick();
  }
  function applyFieldMode() {
    const manual = mode === 'cpu';
    for (const m of [mSection, mTop]) {
      const had = 'FIELD_MANUAL' in m.defines;
      if (had !== manual) { if (manual) m.defines.FIELD_MANUAL = ''; else delete m.defines.FIELD_MANUAL; m.needsUpdate = true; }
    }
    sharedU.uField.value = manual ? cpu.tex : rtA.texture;
  }
  function releaseGPU(snapshot) {
    if (!renderer) return;
    if (snapshot !== false) {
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
    if (cpu) { cpu.tex.dispose(); cpu = null; }
    if (sim && sim.medTex) sim.medTex.dispose();
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (envTex) { envTex.dispose(); envTex = null; scene.environment = null; }
    try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ }
    glCanvas.removeEventListener('webglcontextlost', onContextLost);
    glCanvas.remove();
    renderer = null; glCanvas = null; releasing = false;
    simOn = false; fade = 0; snapReady = false; ffPending = false;
  }
  function onContextLost(e) {
    e.preventDefault();
    if (releasing) return;
    console.warn('[wave3d] WebGL context lost; keeping a still until it can come back.');
    setTimeout(() => {
      if (dead) return;
      releaseGPU(false);
      poster.style.opacity = '1';
      if (near) {
        try { createGPU(); }
        catch (err) { console.warn('[wave3d] could not restore WebGL; showing the 2D figure.', err); fallback(el); }
      }
    }, 0);
  }

  /* sizing and framing */
  function sizeRenderer() {
    if (!renderer || !W) return;
    dpr = Math.min(W < 480 ? 1.5 : 2, window.devicePixelRatio || 1);
    renderer.setPixelRatio(dpr);
    renderer.setSize(W, H, false);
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
    SY0 = Math.round(pad); SH = Math.round(clamp(H * 0.25, 58, 112));
    crackTagW = crackTag.offsetWidth || 64; crackTagH = crackTag.offsetHeight || 20;
    layoutScope();
    frameCamera();
    if (renderer && sim && mode === 'gpu' && sim.NX !== gridFor(W)) {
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
    if (!renderer || !sim) return;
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
    if (!renderer || !sim) return;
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
        const [m, r] = cpuProbe();
        traceM[step] = m;
        if (cpu.refOn) { traceR[step] = r; liveR = step + 1; }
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
  function readProbe() {
    if (mode !== 'gpu') return;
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
      renderer.readRenderTargetPixelsAsync(rt, k0, 0, n, 1, buf).then(done, () => { /* context went away */ });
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
    posF += (posT - posF) * (rm ? 1 : 1 - Math.exp(-dt * 20)); if (Math.abs(posT - posF) < 2e-4) posF = posT;
    dep += (depT - dep) * (rm ? 1 : 1 - Math.exp(-dt * 14)); if (Math.abs(depT - dep) < 0.03) dep = depT;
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
    if (renderer && !rm) {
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
    if (!rm) {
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
    tdGlow[0].material.opacity = Math.min(1, glowTx * 1.1);
    tdGlow[1].material.opacity = Math.min(1, glowRx * 1.1);
    mCutTx.emissiveIntensity = 0.15 + 2.4 * glowTx;
    mCutRx.emissiveIntensity = 0.15 + 2.4 * glowRx;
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
    if (!renderer || !W) return;
    updateScene();
    renderer.setRenderTarget(null);
    renderer.autoClear = true;
    renderer.render(scene, camera);
    if (scopeDirty) drawScope();
  }

  function busy() {
    if (dead || !renderer) return false;
    if (dragging || simOn) return true;
    if (posF !== posT || dep !== depT || !box.settled) return true;
    if (glowTx > 0 || glowRx > 0) return true;
    if (!rm && (parX !== parTX || parY !== parTY)) return true;
    return changedAt > 0;
  }
  function frameLoop(now) {
    raf = 0;
    if (dead || !renderer) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    const dt = clamp(lastT ? (now - lastT) / 1000 : 1 / 60, 0, 0.05);
    lastT = now;
    advance(dt);
    renderNow();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else { lastT = 0; armAuto(); }
  }
  function kick() {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = 0; }
    if (raf || dead || !renderer || !onScreen || !docVisible || !W) return;
    lastT = 0;
    raf = requestAnimationFrame(frameLoop);
  }
  function armAuto() {
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = 0;
    if (rm || dead || !renderer || !onScreen || !docVisible) return;
    autoTimer = setTimeout(() => { autoTimer = 0; kick(); }, Math.max(30, nextPulseAt - performance.now()));
  }

  /* input */
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), hit = new THREE.Vector3();
  const planeZ = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), planeY = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  function pick(e) {
    const r = stage.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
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
    posT = clamp(t, 0, 1);
    if (rm) posF = posT;
    changedAt = performance.now();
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
      const r = el.getBoundingClientRect();
      parTX = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      parTY = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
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
  on(stage, 'pointercancel', endDrag);
  on(stage, 'lostpointercapture', endDrag);
  on(stage, 'pointerleave', (e) => { if (e.pointerType === 'mouse') { hover = false; parTX = 0; parTY = 0; kick(); } });
  on(stage, 'keydown', (e) => {
    let t = posT;
    const k = e.shiftKey ? 0.1 : 0.03;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') t -= k;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') t += k;
    else if (e.key === 'Home') t = 0;
    else if (e.key === 'End') t = 1;
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (rm) startStill(); else pulse(); kick(); return; }
    else return;
    e.preventDefault();
    touched = true;
    setPos(t);
  });
  on(btn, 'click', () => { touched = true; if (rm) startStill(); else pulse(); kick(); });
  on(range, 'input', () => {
    depT = clamp(parseFloat(range.value) || D0, DMIN, DMAX);
    if (rm) dep = depT;
    ro.textContent = Math.round(depT) + ' mm';
    range.setAttribute('aria-valuetext', Math.round(depT) + ' millimetres, illustrative');
    touched = true;
    changedAt = performance.now();
    kick();
  });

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

  // Renderer on approach (about a viewport away), released when about two viewports away.
  let ensureQueued = false;
  const ensureNow = () => {
    ensureQueued = false;
    if (renderer || dead || !near) return;
    try { createGPU(); }
    catch (err) {
      console.warn('[wave3d] WebGL figure failed; showing the 2D figure.', err);
      setTimeout(() => fallback(el), 0);
    }
  };
  // Building a renderer takes tens of ms, so do it in idle time while the card is still away.
  const ensure = () => {
    if (renderer || dead || !near || ensureQueued) return;
    ensureQueued = true;
    if (onScreen || !window.requestIdleCallback) setTimeout(ensureNow, 0);
    else window.requestIdleCallback(ensureNow, { timeout: 500 });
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
  // First renderer now: start() runs because the card is near. A failure here throws to
  // start(), which hands the card to the 2D figure.
  near = true;
  createGPU();
}
