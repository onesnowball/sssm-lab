/* Low-carbon and smart cement composites, three.js edition, for the SSSM Lab site.
   One sawn block of composite, two illustrative modes:
   Heal: drag across the top to crack it. Water seeps into the crack, superabsorbent polymer
     (SAP) particles exposed in the crack faces swell where it reaches them and plug the crack,
     then pale healing products grow from the crack faces until it is sealed into a seam.
   Heat: two copper electrodes in an electrically conductive composite (a faint carbon fibre
     and carbon black network on the cut face). With current on, the surface warms outward
     from the region between the electrodes, shown in false colour like an infrared camera.
   Everything is illustrative: no geometry, timing or temperature here is measured data.
   GPU budget: the WebGL renderer exists only while the card is within about one viewport of
   the screen. Beyond about two it is disposed and its context released, and a still of the
   last frame stands in. Falls back to the 2D canvas figure (assets/fx/heal.js, FX2D.heal)
   whenever three.js or a WebGL context is unavailable, so the card is never blank. */

const ROOT = document.documentElement;
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="heal"]'));
const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const TAU = Math.PI * 2;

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
/* aggregate tones (sRGB, weighted by repetition), from the 2D figure */
const PAL = [[150, 146, 140], [150, 146, 140], [150, 146, 140], [172, 158, 136], [172, 158, 136], [86, 84, 82], [86, 84, 82],
  [196, 188, 174], [150, 124, 102], [114, 122, 133], [114, 122, 133], [126, 120, 112], [126, 120, 112]];

let uid = 0;

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  NODES.forEach((el) => { if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading'; });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn('[heal3d] three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    return;
  }
  let RoomEnvironment = null;
  try { ({ RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js')); } catch (err) { /* optional */ }
  for (const el of NODES) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    try { mount(el, THREE, RoomEnvironment); }
    catch (err) { console.warn('[heal3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); }
  }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  if (el.dataset.fxMounted) return;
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
const BLOCK_FRAG_PARS = `
uniform sampler2D uMapHeat;
uniform sampler2D uOverlay;
uniform sampler2D uField;
uniform sampler2D uPal;
uniform float uMode;
uniform float uIR;
uniform float uOvAmt;
uniform float uUseOv;
uniform float uSection;
uniform vec3 uSize;
uniform vec3 uSeam;
uniform vec3 uLight;
uniform vec4 uNotchA[${NOTCH}];
uniform vec4 uNotchB[${NOTCH}];
varying vec3 vWP;
`;
const BLOCK_FRAG_MAP = `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = mix(texture2D(map, vMapUv), texture2D(uMapHeat, vMapUv), uMode);
  diffuseColor *= sampledDiffuseColor;
#endif
float fxLum = dot(diffuseColor.rgb, vec3(0.3333));
if (uUseOv > 0.5) {
  vec4 ov = texture2D(uOverlay, vec2(vWP.x / uSize.x + 0.5, 0.5 - vWP.z / uSize.z));
  if (ov.r > 0.5) discard;
  diffuseColor.rgb *= 1.0 - 0.62 * ov.g * uOvAmt;
  diffuseColor.rgb = mix(diffuseColor.rgb, uSeam * (0.82 + 0.4 * fxLum), ov.b * uOvAmt * 0.9);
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
      diffuseColor.rgb = mix(diffuseColor.rgb, uSeam * (0.82 + 0.4 * fxLum), b.x * uOvAmt * 0.9);
    } else {
      rimD = max(rimD, b.y * (1.0 - smoothstep(0.0, 0.025, d - lim)));
    }
  }
  diffuseColor.rgb *= 1.0 - 0.55 * rimD * uOvAmt;
}
`;
const BLOCK_FRAG_IR = `
#include <tonemapping_fragment>
if (uIR > 0.001 && uSection < 0.5) {
  vec2 fuv = clamp(vec2(vWP.x / uSize.x + 0.5, vWP.z / uSize.z + 0.5), vec2(${(0.5 / NX).toFixed(5)}, ${(0.5 / NZ).toFixed(5)}), vec2(${(1 - 0.5 / NX).toFixed(5)}, ${(1 - 0.5 / NZ).toFixed(5)}));
  float fT = texture2D(uField, fuv).r * mix(0.8, 1.0, clamp(vWP.y / uSize.y, 0.0, 1.0));
  vec3 irc = texture2D(uPal, vec2(clamp(fT, 0.004, 0.996), 0.5)).rgb;
  float lam = max(dot(normal, uLight), 0.0);
  irc *= (0.5 + 0.55 * lam) * (0.88 + 0.24 * fxLum);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, irc, uIR);
}
`;

/* ── one figure ────────────────────────────────────── */
function mount(el, THREE, RoomEnvironment) {
  const id = ++uid;
  let rm = !!(reduceMQ && reduceMQ.matches);
  let dead = false;
  const cleanups = [];
  const on = (tg, ev, fn, opt) => { tg.addEventListener(ev, fn, opt); cleanups.push(() => tg.removeEventListener(ev, fn, opt)); };
  const rnd = Math.random;

  /* palette */
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [61, 220, 151]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]), conc: cv('--fx-concrete', [207, 200, 187]),
  };
  P.seam = mix(mix(P.conc, [250, 247, 238], 0.4), P.acc, 0.04);
  P.water = [64, 162, 232];
  P.gel = mix(P.acc, [255, 255, 255], 0.5);
  P.sapDry = [238, 228, 206];
  P.paste = mul(P.conc, 0.6);
  P.cpaste = [66, 68, 73];
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

  /* ── DOM ─────────────────────────────────────────── */
  const poster = document.createElement('canvas');
  poster.setAttribute('aria-hidden', 'true');
  poster.style.background = 'radial-gradient(75% 65% at 52% 56%, ' + css(mix(P.bg, P.ink, 0.07)) + ' 0%, ' + css(P.bg) + ' 72%)';
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:radial-gradient(120% 95% at 52% 56%, rgba(0,0,0,0) 50%, rgba(0,0,0,.32) 100%);';
  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.style.transition = 'opacity .6s';
  const legend = document.createElement('div');
  legend.setAttribute('aria-hidden', 'true');
  legend.style.cssText = 'position:absolute;left:14px;z-index:2;display:flex;align-items:center;gap:7px;pointer-events:none;' +
    'font:500 11.5px/1.2 var(--display);color:var(--fx-muted);white-space:nowrap;transition:opacity .4s';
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
  ro.id = 'fx-heal3d-ro-' + id;
  const act = document.createElement('button');
  act.type = 'button';
  act.id = 'fx-heal3d-act-' + id;
  act.style.marginLeft = 'auto';
  ui.append(ro, act);
  const desc = document.createElement('span');
  desc.id = 'fx-heal3d-desc-' + id;
  desc.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;';
  if (!document.getElementById('fx3d-heal-style')) {
    const st = document.createElement('style');
    st.id = 'fx3d-heal-style';
    st.textContent = '.fx canvas.fx3d-heal:focus{outline:none}' +
      '.fx canvas.fx3d-heal:focus-visible{outline:2px solid var(--fx-ink);outline-offset:-4px;border-radius:20px}';
    document.head.appendChild(st);
  }
  el.insertBefore(poster, el.firstChild);
  el.append(vig, hint, legend, seg, ui, desc);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';

  /* ── state ───────────────────────────────────────── */
  let W = 0, H = 0, dpr = 1, narrow = false, tiny = false;
  let t = 0, mode = 'heal', modeGoal = 0, modeT = 0, modeSwitchT = 0, cyclesInMode = 0;
  let lastInteraction = -1e9, lastBake = -1e9, autoCount = 0, userTouched = false;
  const active = [], seams = [];
  let ovDirty = true, notchDirty = true, shadowDirty = true, needsRender = true;
  const Tf = new Float32Array(NX * NZ), Tn = new Float32Array(NX * NZ), Qs = new Float32Array(NX * NZ);
  const fieldBytes = new Uint8Array(NX * NZ);
  let fieldDirty = true, fieldMax = 0, pw = 0, powerBtn = false, powerHold = false, powerAuto = false, autoOffT = 0, heatIdleT = 0;
  const ptr = { down: false, id: -1, sx: 0, sy: 0, x0: 0, z0: 0, moved: false, crack: null, type: '', t0: 0, onTop: false, heat: false };
  const hover = { on: false, x: 0, z: 0 };
  let parX = 0, parY = 0, parTX = 0, parTY = 0;
  const drops = [], dust = [];
  for (let i = 0; i < 3; i++) drops.push({ on: false, x: 0, z: 0, t0: 0 });
  for (let i = 0; i < 70; i++) dust.push({ on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, max: 1 });
  const NPART = 96;
  const parts = [];
  for (let i = 0; i < NPART; i++) parts.push({ p: i % 6, u: rnd(), v: 0.6 + rnd() * 0.6, o: (rnd() - 0.5) * 0.012 });
  let roText = '', roHTML = '', actState = '';
  let A = null;           // canvas-side assets, built once
  let G = null;           // GPU-side objects, built while near the screen
  let glFails = 0, near = false, onScreen = false, docVisible = !document.hidden, raf = 0, lastT = 0;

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
      const s = { x, y, z, r: rad, tone: mul(PAL[Math.floor(r() * PAL.length)], 0.8 * (0.88 + r() * 0.22)), shape: makeShape(r, r() < 0.62), sd: (r() * 4294967295) >>> 0 };
      stones.push(s);
      const k = gi(x, y, z);
      (grid[k] || (grid[k] = [])).push(s);
    };
    // fill each visible face to a target section coverage (coarse, then finer aggregate)
    const classes = [[0.3, 0.075, 0.14], [0.1, 0.042, 0.075]];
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
  function speckle(g, r, x0, y0, w, h, n, cols, size) {
    for (const [col, frac] of cols) {
      g.beginPath();
      const m = Math.round(n * frac);
      for (let k = 0; k < m; k++) { const s = (0.5 + r() * 0.9) * size; g.rect(x0 + r() * w, y0 + r() * h, s, s * (0.55 + r() * 0.8)); }
      g.fillStyle = col; g.fill();
    }
  }
  function faceCanvas(name, heat, ppu) {
    const F = FACES[name], cw = Math.round(F.wu * ppu), ch = Math.round(F.hv * ppu);
    const c = mkCanvas(cw, ch), g = c.getContext('2d');
    const r = mulberry32(seed ^ (name.length * 7919) ^ (heat ? 0xbeef : 0));
    const base = heat ? P.cpaste : P.paste;
    g.fillStyle = css(base); g.fillRect(0, 0, cw, ch);
    for (let k = 0; k < 26; k++) {
      const x = r() * cw, y = r() * ch, rr = (0.05 + r() * 0.18) * Math.max(cw, ch), light = r() < 0.5;
      const gr = g.createRadialGradient(x, y, 0, x, y, rr);
      gr.addColorStop(0, light ? 'rgba(255,246,232,0.05)' : 'rgba(0,0,0,0.07)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.fillRect(x - rr, y - rr, 2 * rr, 2 * rr);
    }
    const sz = Math.max(0.8, ppu / 190);
    speckle(g, r, 0, 0, cw, ch, cw * ch / 9, [['rgba(255,250,240,0.16)', 0.32], ['rgba(0,0,0,0.26)', 0.34], ['rgba(205,165,115,0.12)', 0.18], ['rgba(255,255,255,0.3)', 0.06], ['rgba(0,0,0,0.5)', 0.1]], sz);
    // air voids
    const nv = Math.round(F.wu * F.hv * 34);
    for (let k = 0; k < nv; k++) {
      const x = r() * cw, y = r() * ch, rv = (0.004 + r() * 0.009) * ppu;
      g.beginPath(); g.arc(x, y, rv * 1.3, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.16)'; g.fill();
      g.beginPath(); g.arc(x, y, rv, 0, TAU); g.fillStyle = 'rgb(18,18,20)'; g.fill();
    }
    if (!heat) {
      // sawn aggregate: flat sections, mineral speckle, a thin interface line
      for (const s of stones) {
        const [d, u, v] = F.proj(s.x, s.y, s.z);
        if (Math.abs(d) >= s.r) continue;
        const rs = Math.sqrt(s.r * s.r - d * d) * ppu;
        if (rs < 1.2) continue;
        const cx = u * ppu, cy = v * ppu;
        if (cx < -rs * 1.4 || cy < -rs * 1.4 || cx > cw + rs * 1.4 || cy > ch + rs * 1.4) continue;
        stonePath(g, s.shape, cx, cy, rs + 1.2); g.fillStyle = 'rgba(0,0,0,0.28)'; g.fill();
        stonePath(g, s.shape, cx, cy, rs); g.fillStyle = css(s.tone); g.fill();
        g.save(); g.clip();
        const sr = mulberry32(s.sd);
        speckle(g, sr, cx - rs, cy - rs, rs * 2, rs * 2, Math.min(240, rs * rs * 0.5), [['rgba(0,0,0,0.22)', 0.45], ['rgba(255,252,246,0.2)', 0.4], ['rgba(220,170,140,0.16)', 0.15]], sz * 0.9);
        const gr = g.createLinearGradient(cx - rs, cy - rs, cx + rs, cy + rs);
        gr.addColorStop(0, 'rgba(255,250,240,0.08)'); gr.addColorStop(1, 'rgba(0,0,0,0.1)');
        g.fillStyle = gr; g.fillRect(cx - rs, cy - rs, rs * 2, rs * 2);
        g.restore();
      }
      // dry SAP particles in the section: small pale granules
      const ns = Math.round(F.wu * F.hv * 8);
      for (let k = 0; k < ns; k++) {
        const x = r() * cw, y = r() * ch, rs = (0.009 + r() * 0.006) * ppu;
        g.beginPath(); g.arc(x, y, rs + 1, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.25)'; g.fill();
        g.beginPath(); g.arc(x, y, rs, 0, TAU); g.fillStyle = css(P.sapDry, 0.7); g.fill();
      }
    } else {
      // carbon fibre: short dark strands everywhere, with a faint sheen
      const nf = Math.round(F.wu * F.hv * 260);
      g.lineCap = 'round';
      for (let k = 0; k < nf; k++) {
        const x = r() * cw, y = r() * ch, a = r() * TAU, L = (0.03 + r() * 0.07) * ppu;
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * L, y + Math.sin(a) * L);
        g.strokeStyle = 'rgba(14,14,18,0.55)'; g.lineWidth = Math.max(0.8, ppu / 260); g.stroke();
        g.beginPath(); g.moveTo(x, y - 0.6); g.lineTo(x + Math.cos(a) * L, y + Math.sin(a) * L - 0.6);
        g.strokeStyle = 'rgba(190,200,215,0.12)'; g.lineWidth = Math.max(0.5, ppu / 420); g.stroke();
      }
      // carbon black: soft dark clusters
      const nb = Math.round(F.wu * F.hv * 120);
      for (let k = 0; k < nb; k++) {
        const x = r() * cw, y = r() * ch, rb = (0.004 + r() * 0.01) * ppu;
        g.beginPath(); g.arc(x, y, rb, 0, TAU); g.fillStyle = 'rgba(6,6,8,0.55)'; g.fill();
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
            g.strokeStyle = 'rgba(12,12,16,0.8)'; g.lineWidth = Math.max(1.4, ppu / 150); g.stroke();
            g.strokeStyle = 'rgba(160,178,196,0.34)'; g.lineWidth = Math.max(0.7, ppu / 360); g.stroke();
            g.beginPath(); g.arc(x1, y1, Math.max(1.4, ppu / 130), 0, TAU); g.fillStyle = 'rgba(4,4,6,0.8)'; g.fill();
          }
        }
      }
    }
    // a slightly darker arris along the edges
    g.strokeStyle = 'rgba(0,0,0,0.22)'; g.lineWidth = Math.max(1.5, ppu / 110);
    g.strokeRect(0, 0, cw, ch);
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
  function buildAssets() {
    if (A) return;
    const T0 = performance.now();
    genStones();
    genPaths();
    const ppu = (el.clientWidth || 560) < 560 ? 190 : 260;
    A = { heal: {}, heat: {}, ppu };
    for (const n of ['top', 'front', 'right']) A.heal[n] = faceCanvas(n, false, ppu);
    for (const n of ['top', 'front', 'right']) A.heat[n] = faceCanvas(n, true, ppu);
    A.plain = mkCanvas(8, 8); { const g = A.plain.getContext('2d'); g.fillStyle = css(P.paste); g.fillRect(0, 0, 8, 8); }
    A.plainHeat = mkCanvas(8, 8); { const g = A.plainHeat.getContext('2d'); g.fillStyle = css(P.cpaste); g.fillRect(0, 0, 8, 8); }
    // fracture surface (tiles along the crack)
    A.frac = mkCanvas(256, 256);
    {
      const g = A.frac.getContext('2d'), r = mulberry32(seed + 9);
      g.fillStyle = '#c9c4bb'; g.fillRect(0, 0, 256, 256);
      for (let k = 0; k < 40; k++) {
        const x = r() * 256, y = r() * 256, rr = 6 + r() * 22;
        g.beginPath(); g.ellipse(x, y, rr, rr * (0.5 + r() * 0.5), r() * 3, 0, TAU);
        g.fillStyle = r() < 0.5 ? 'rgba(90,86,80,0.35)' : 'rgba(235,228,215,0.3)'; g.fill();
      }
      speckle(g, r, 0, 0, 256, 256, 9000, [['rgba(0,0,0,0.3)', 0.5], ['rgba(255,255,255,0.25)', 0.5]], 1.4);
    }
    A.crystal = mkCanvas(128, 128);
    {
      const g = A.crystal.getContext('2d'), r = mulberry32(seed + 11);
      g.fillStyle = '#f4f1ea'; g.fillRect(0, 0, 128, 128);
      speckle(g, r, 0, 0, 128, 128, 2600, [['rgba(150,140,120,0.22)', 0.5], ['rgba(255,255,255,0.7)', 0.5]], 1.2);
    }
    A.glow = mkCanvas(64, 64);
    {
      const g = A.glow.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.22, 'rgba(255,255,255,0.6)');
      gr.addColorStop(0.5, 'rgba(255,255,255,0.14)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    }
    A.blob = mkCanvas(128, 128);
    {
      const g = A.blob.getContext('2d'), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      gr.addColorStop(0, 'rgba(0,0,0,0.8)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.42)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    }
    A.ground = mkCanvas(512, 512);
    {
      const g = A.ground.getContext('2d');
      g.fillStyle = css(P.bg); g.fillRect(0, 0, 512, 512);
      const gr = g.createRadialGradient(256, 256, 0, 256, 256, 256);
      gr.addColorStop(0, css(mix(P.bg, P.ink, 0.075))); gr.addColorStop(0.45, css(mix(P.bg, P.ink, 0.035))); gr.addColorStop(1, css(P.bg));
      g.fillStyle = gr; g.fillRect(0, 0, 512, 512);
    }
    A.pal = mkCanvas(256, 1);
    {
      const g = A.pal.getContext('2d');
      for (let i = 0; i < 256; i++) { g.fillStyle = css(irAt(i / 255)); g.fillRect(i, 0, 1, 1); }
    }
    A.ms = performance.now() - T0;
  }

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
      for (let k = 0; k < drops.length; k++) { const d = drops[k]; d.on = true; d.x = p[0]; d.z = p[1]; d.t0 = t + k * 0.14; }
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
    let mx = 0;
    for (let k = 0; k < Tf.length; k++) { const v = Tf[k]; if (v > mx) mx = v; fieldBytes[k] = clamp(Math.round(v * 255), 0, 255); }
    fieldMax = mx; fieldDirty = true;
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
  function demo() {
    if (rm || ptr.down) return;
    if (mode === 'heal') {
      if (modeT > 0.001 || active.length) return;
      const since = t - Math.max(lastBake, lastInteraction, modeSwitchT);
      if (!userTouched) {
        if (cyclesInMode === 0 && since >= (autoCount === 0 ? 0.8 : 1.0)) { autoCrack(); cyclesInMode++; }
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
  function update(dt) {
    t += dt;
    if (modeT !== modeGoal) {
      modeT = modeGoal > modeT ? Math.min(modeGoal, modeT + dt / 0.9) : Math.max(modeGoal, modeT - dt / 0.9);
      needsRender = true; shadowDirty = true;
    }
    if (modeT > 0.5 && seams.length) clearSeams();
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
    for (const d of drops) if (d.on) { needsRender = true; if (t - d.t0 > 0.9) d.on = false; }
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
    if (pw > 0) for (const q of parts) { q.u += dt * q.v * 0.32 * pw; if (q.u > 1) q.u -= 1; }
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
    needsRender = true;
    if (G) renderNow();
  }
  function runHeat(sec) {
    powerAuto = false;
    if (sec > 0) { for (let k = 0; k < sec * 30; k++) stepHeat(1 / 30, 1); pw = 1; }
    else { Tf.fill(0); stepHeat(0.001, 0); pw = 0; }
    for (const q of parts) q.u = rnd();
    needsRender = true;
    updateUI();
    if (G) renderNow();
  }
  function stillState() {
    if (mode === 'heal') { if (!active.length) { autoCrack(); runTo('mid'); } }
    else runHeat(powerBtn ? 9 : 0);
    needsRender = true;
  }

  /* ── UI text ─────────────────────────────────────── */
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
  function updateUI(force) {
    if (force) {
      const heal = mode === 'heal';
      btnHeal.className = heal ? 'fx-btn' : 'fx-btn ghost';
      btnHeat.className = heal ? 'fx-btn ghost' : 'fx-btn';
      btnHeal.setAttribute('aria-pressed', String(heal));
      btnHeat.setAttribute('aria-pressed', String(!heal));
      hint.textContent = heal ? (tiny ? 'Drag to crack the top' : 'Drag across the top to crack it') : (tiny ? 'Hold the block to heat it' : 'Press Heat, or hold the block');
      legend.innerHTML = heal
        ? '<i style="width:9px;height:9px;border-radius:50%;flex:none;background:' + css(P.gel) + ';box-shadow:0 0 0 2px ' + css(P.gel, 0.25) + '"></i>SAP particle swells · crack seals'
        : '<span>Cool</span><i style="width:56px;height:6px;border-radius:3px;flex:none;background:' + IR_CSS + '"></i><span>Warm</span>';
      desc.textContent = heal
        ? 'Illustrative self-healing composite. Drag across the top of the block, or press Crack it: water enters the crack, superabsorbent polymer particles swell and plug it, and healing products seal it.'
        : 'Illustrative self-heating composite with two copper electrodes. Press Heat, or hold the block: current flows through the conductive fibre network and the surface warms outward from between the electrodes, shown in false colour.';
      if (heal) ro.setAttribute('aria-live', 'polite'); else ro.removeAttribute('aria-live');
      if (G) { G.canvas.setAttribute('aria-label', heal ? 'Crack the block' : 'Heat the block'); G.canvas.style.cursor = heal ? 'crosshair' : 'pointer'; }
      actState = '';
      roText = ''; roHTML = '';
    }
    const st = mode === 'heal' ? 'crack' : (powerBtn || powerAuto ? 'stop' : 'heat');
    if (st !== actState) {
      actState = st;
      act.textContent = st === 'crack' ? 'Crack it' : st === 'stop' ? 'Stop' : 'Heat';
      act.className = st === 'heat' ? 'fx-btn' : 'fx-btn ghost';
      act.setAttribute('aria-label', st === 'crack' ? 'Crack the block and watch it heal' : st === 'stop' ? 'Switch the current off' : 'Switch the current on');
    }
    if (mode === 'heal' && modeT < 0.5) {
      const s = stage();
      if (s !== roText) {
        roText = s; roHTML = '';
        const short = { 'Healing products seal it': 'Products seal it', 'SAP swells, plugs the crack': 'SAP swells' };
        ro.textContent = narrow && short[s] ? short[s] : s;
      }
    } else {
      const T = Math.round(T_AMB + T_SPAN * fieldMax);
      const html = (narrow ? '' : 'Surface max ') + T + ' °C<span style="font-weight:500;color:var(--fx-muted)"> · illustrative</span>';
      if (html !== roHTML) { roHTML = html; roText = ''; ro.innerHTML = html; }
    }
  }

  /* ── GPU side ────────────────────────────────────── */
  function createGL() {
    buildAssets();
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    if (!renderer.getContext()) throw new Error('no WebGL context');
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    const canvas = renderer.domElement;
    canvas.className = 'fx3d-stage fx3d-heal';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('aria-describedby', desc.id);
    canvas.setAttribute('data-engine', 'three.js r' + THREE.REVISION);
    canvas.style.cursor = 'crosshair';
    canvas.style.opacity = '0';
    const disp = [];
    const keep = (o) => { disp.push(o); return o; };
    const gcl = [];
    const gon = (tg, ev, fn) => { tg.addEventListener(ev, fn); gcl.push(() => tg.removeEventListener(ev, fn)); };
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const tex = (cvs, color, opt = {}) => {
      const tx = keep(new THREE.CanvasTexture(cvs));
      tx.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tx.anisotropy = aniso;
      if (opt.repeat) { tx.wrapS = tx.wrapT = THREE.RepeatWrapping; }
      if (opt.nomip) { tx.generateMipmaps = false; tx.minFilter = THREE.LinearFilter; }
      return tx;
    };

    const scene = new THREE.Scene();
    scene.background = C3(P.bg);
    const camera = new THREE.PerspectiveCamera(22, 4 / 3, 0.1, 60);
    if (RoomEnvironment) {
      try {
        const pm = new THREE.PMREMGenerator(renderer);
        const room = new RoomEnvironment();
        scene.environment = keep(pm.fromScene(room, 0.04).texture);
        scene.environmentIntensity = 0.32;
        if (room.dispose) room.dispose();
        pm.dispose();
      } catch (err) { /* environment lighting is optional */ }
    }
    scene.add(new THREE.HemisphereLight(C3(mix(P.ink, [150, 190, 255], 0.3)), C3(mul(P.bg, 0.7)), 0.55));
    const key = new THREE.DirectionalLight(C3([255, 242, 224]), 2.7);
    key.position.set(-1.6, 7.2, 3.6);
    key.target.position.set(0, 0.4, 0);
    key.castShadow = true;
    Object.assign(key.shadow.camera, { left: -3.4, right: 3.4, top: 3.2, bottom: -3.2, near: 2, far: 16 });
    key.shadow.bias = -0.0005; key.shadow.normalBias = 0.02; key.shadow.radius = 3;
    scene.add(key, key.target);
    const rim = new THREE.DirectionalLight(C3([140, 185, 255]), 0.9);
    rim.position.set(5, 2.5, -4);
    scene.add(rim);
    const keyDir = key.position.clone().sub(key.target.position).normalize();

    /* ground: unlit gradient that melts into the background, a shadow catcher, contact shadow */
    {
      const gm = keep(new THREE.MeshBasicMaterial({ map: tex(A.ground, true) }));
      gm.toneMapped = false;
      const gnd = new THREE.Mesh(keep(new THREE.PlaneGeometry(16, 16)), gm);
      gnd.rotation.x = -Math.PI / 2;
      scene.add(gnd);
      const sh = new THREE.Mesh(keep(new THREE.PlaneGeometry(12, 12)), keep(new THREE.ShadowMaterial({ opacity: 0.5 })));
      sh.rotation.x = -Math.PI / 2; sh.position.y = 0.002; sh.receiveShadow = true;
      scene.add(sh);
      const bm = keep(new THREE.MeshBasicMaterial({ map: tex(A.blob, false), transparent: true, depthWrite: false, opacity: 0.75 }));
      const blob = new THREE.Mesh(keep(new THREE.PlaneGeometry(BW + 0.9, BD + 0.9)), bm);
      blob.rotation.x = -Math.PI / 2; blob.position.y = 0.004; blob.renderOrder = 1;
      scene.add(blob);
    }

    /* block faces: one shader, per-face textures */
    const U = {
      uMode: { value: 0 }, uIR: { value: 0 }, uOvAmt: { value: 1 },
      uSize: { value: new THREE.Vector3(BW, BH, BD) }, uSeam: { value: C3(P.seam) }, uLight: { value: new THREE.Vector3() },
      uNotchA: { value: Array.from({ length: NOTCH }, () => new THREE.Vector4()) },
      uNotchB: { value: Array.from({ length: NOTCH }, () => new THREE.Vector4()) },
    };
    const ovTex = tex(ovCv, false);
    const fieldTex = keep(new THREE.DataTexture(fieldBytes, NX, NZ, THREE.RedFormat, THREE.UnsignedByteType));
    fieldTex.magFilter = fieldTex.minFilter = THREE.LinearFilter; fieldTex.needsUpdate = true;
    const palTex = tex(A.pal, true, { nomip: true });
    const blockMat = (mapA, mapB, useOv, section) => {
      const m = keep(new THREE.MeshStandardMaterial({ map: tex(mapA, true), roughness: 0.9, metalness: 0 }));
      const own = { uMapHeat: { value: tex(mapB, true) }, uUseOv: { value: useOv }, uSection: { value: section }, uOverlay: { value: ovTex }, uField: { value: fieldTex }, uPal: { value: palTex } };
      m.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, U, own);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWP;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWP = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + BLOCK_FRAG_PARS)
          .replace('#include <map_fragment>', BLOCK_FRAG_MAP)
          .replace('#include <tonemapping_fragment>', BLOCK_FRAG_IR);
      };
      m.customProgramCacheKey = () => 'fx3d-heal-block';
      return m;
    };
    const block = new THREE.Group();
    scene.add(block);
    const face = (geo, mat, ry, x, y, z, rx) => {
      const m = new THREE.Mesh(keep(geo), mat);
      m.rotation.set(rx || 0, ry, 0); m.position.set(x, y, z);
      m.castShadow = true; m.receiveShadow = true;
      block.add(m);
      return m;
    };
    face(new THREE.PlaneGeometry(BW, BD), blockMat(A.heal.top, A.heat.top, 1, 0), 0, 0, TOP, 0, -Math.PI / 2);
    face(new THREE.PlaneGeometry(BW, BH), blockMat(A.heal.front, A.heat.front, 0, 1), 0, 0, BH / 2, HZ);
    face(new THREE.PlaneGeometry(BD, BH), blockMat(A.heal.right, A.heat.right, 0, 0), Math.PI / 2, HX, BH / 2, 0);
    const plainMat = blockMat(A.plain, A.plainHeat, 0, 0);
    face(new THREE.PlaneGeometry(BD, BH), plainMat, -Math.PI / 2, -HX, BH / 2, 0);
    face(new THREE.PlaneGeometry(BW, BH), plainMat, Math.PI, 0, BH / 2, -HZ);

    /* crack materials (per-crack meshes are made as cracks appear) */
    const wallMat = keep(new THREE.MeshStandardMaterial({ vertexColors: true, map: tex(A.frac, true, { repeat: true }), color: C3(mul(P.conc, 0.56)), roughness: 0.95, side: THREE.DoubleSide }));
    const wallU = { uSeam: { value: C3(P.seam) }, uWaterC: { value: C3(P.water) } };
    wallMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, wallU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 aHeal;\nvarying vec2 vHeal;\nvarying vec2 vWUv;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeal = aHeal;\nvWUv = uv;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uSeam;\nuniform vec3 uWaterC;\nvarying vec2 vHeal;\nvarying vec2 vWUv;\n' + NOISE_GLSL)
        .replace('#include <color_fragment>', `#include <color_fragment>
float wWet = vHeal.x;
diffuseColor.rgb *= mix(1.0, 0.52, wWet);
diffuseColor.rgb += uWaterC * 0.05 * wWet;
float cn = fxN(vWUv * vec2(14.0, 26.0)) * 0.6 + fxN(vWUv * vec2(41.0, 77.0)) * 0.4;
float cov = smoothstep(cn - 0.1, cn + 0.1, vHeal.y * 1.25 - 0.12);
diffuseColor.rgb = mix(diffuseColor.rgb, uSeam * (0.5 + 0.5 * vColor.r), cov);`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.28, wWet * (1.0 - cov));');
    };
    wallMat.customProgramCacheKey = () => 'fx3d-heal-wall';
    const waterBase = { color: C3(P.water), roughness: 0.06, metalness: 0, envMap: scene.environment, envMapIntensity: 1.2, transparent: true, opacity: 0.8, emissive: C3(P.water), emissiveIntensity: 0.28, side: THREE.DoubleSide, depthWrite: false };
    const fillMat = keep(new THREE.MeshStandardMaterial({ color: C3(P.seam), map: tex(A.crystal, true, { repeat: true }), roughness: 0.85, side: THREE.DoubleSide }));
    const sapMat = keep(new THREE.MeshStandardMaterial({ roughness: 0.16, metalness: 0, transparent: true, opacity: 0.94 }));
    const sapU = { uGelC: { value: C3(P.acc) } };
    sapMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, sapU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aSwell;\nvarying float vSwell;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSwell = aSwell;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uGelC;\nvarying float vSwell;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += uGelC * (0.12 + 0.75 * pow(1.0 - saturate(dot(normal, normalize(vViewPosition))), 2.0)) * vSwell;');
    };
    sapMat.customProgramCacheKey = () => 'fx3d-heal-sap';
    const sapGeo = keep(new THREE.IcosahedronGeometry(1, 3));

    /* water drops and splash */
    const dropMat = keep(new THREE.MeshStandardMaterial(Object.assign({}, waterBase, { opacity: 0.9, depthWrite: true })));
    const dropGeo = keep(new THREE.SphereGeometry(0.032, 16, 12));
    const dropMeshes = drops.map(() => { const m = new THREE.Mesh(dropGeo, dropMat); m.visible = false; scene.add(m); return m; });
    const splashMat = keep(new THREE.MeshBasicMaterial({ color: C3(mix(P.water, [255, 255, 255], 0.4)), transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
    const splash = new THREE.Mesh(keep(new THREE.RingGeometry(0.8, 1, 40)), splashMat);
    splash.rotation.x = -Math.PI / 2; splash.visible = false; splash.renderOrder = 3;
    scene.add(splash);

    /* dust */
    const dustPos = new Float32Array(dust.length * 3);
    const dustGeo = keep(new THREE.BufferGeometry());
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3).setUsage(THREE.DynamicDrawUsage));
    const dustMat = keep(new THREE.PointsMaterial({ size: 2.2, sizeAttenuation: false, color: C3(mul(P.conc, 0.85)), transparent: true, opacity: 0.85, depthWrite: false }));
    const dustPts = new THREE.Points(dustGeo, dustMat);
    dustPts.frustumCulled = false;
    scene.add(dustPts);

    /* hover ring on the top face */
    const ringMat = keep(new THREE.MeshBasicMaterial({ color: C3(P.acc), transparent: true, opacity: 0, depthWrite: false }));
    ringMat.toneMapped = false;
    const ring = new THREE.Mesh(keep(new THREE.RingGeometry(0.06, 0.078, 40)), ringMat);
    ring.rotation.x = -Math.PI / 2; ring.renderOrder = 4;
    scene.add(ring);

    /* electrodes, clips and leads (heat mode) */
    const elec = new THREE.Group();
    elec.visible = false;
    scene.add(elec);
    const copper = keep(new THREE.MeshStandardMaterial({ color: C3([246, 156, 108]), metalness: 1, roughness: 0.32, envMap: scene.environment, envMapIntensity: 1.3 }));
    const plateGeo = keep(new THREE.BoxGeometry(PL_T, PL_EMB + PL_UP, PL_D));
    const clipMatR = keep(new THREE.MeshStandardMaterial({ color: C3([200, 46, 50]), roughness: 0.45 }));
    const clipMatK = keep(new THREE.MeshStandardMaterial({ color: C3([34, 38, 44]), roughness: 0.5 }));
    const clipGeo = keep(new THREE.BoxGeometry(0.09, 0.07, 0.16));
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
      const clip = new THREE.Mesh(clipGeo, sx < 0 ? clipMatR : clipMatK);
      clip.position.set(sx * XE, TOP + PL_UP + 0.02, cz);
      clip.castShadow = true;
      elec.add(clip);
      // leads arc out over the sides and away along the ground
      // leads run back over the top and drop out of sight behind the block
      const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(sx * XE, TOP + PL_UP + 0.05, cz),
        new THREE.Vector3(sx * (XE + 0.04), TOP + PL_UP + 0.2, cz - 0.3),
        new THREE.Vector3(sx * (XE + 0.12), TOP + 0.2, -HZ + 0.1),
        new THREE.Vector3(sx * (XE + 0.2), TOP * 0.5, -HZ - 0.32),
        new THREE.Vector3(sx * (XE + 0.26), 0.02, -HZ - 0.75),
        new THREE.Vector3(sx * (XE + 0.3), 0.02, -HZ - 1.05),
      ]);
      const wire = new THREE.Mesh(keep(new THREE.TubeGeometry(curve, 80, 0.017, 8, false)), leadMats[sx < 0 ? 0 : 1]);
      wire.castShadow = true;
      leads.add(wire);
    }
    /* current: sparks along the network on the cut face */
    const partPos = new Float32Array(NPART * 3);
    const partGeo = keep(new THREE.BufferGeometry());
    partGeo.setAttribute('position', new THREE.BufferAttribute(partPos, 3).setUsage(THREE.DynamicDrawUsage));
    const partMat = keep(new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, map: tex(A.glow, false), color: C3(mix(P.acc, [255, 255, 255], 0.35)), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    partMat.toneMapped = false;
    const partPts = new THREE.Points(partGeo, partMat);
    partPts.frustumCulled = false;
    scene.add(partPts);
    const netPos = [];
    for (const pth of paths) for (let k = 0; k + 1 < pth.length; k++) netPos.push(pth[k][0], pth[k][1], HZ + 0.005, pth[k + 1][0], pth[k + 1][1], HZ + 0.005);
    const netGeo = keep(new THREE.BufferGeometry());
    netGeo.setAttribute('position', new THREE.Float32BufferAttribute(netPos, 3));
    const netMat = keep(new THREE.LineBasicMaterial({ color: C3(P.acc), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    netMat.toneMapped = false;
    scene.add(new THREE.LineSegments(netGeo, netMat));

    const BOUNDS = [];
    for (const x of [-HX, HX]) for (const y of [0, TOP]) for (const z of [-HZ, HZ]) BOUNDS.push(new THREE.Vector3(x, y, z));
    for (const x of [-XE, XE]) BOUNDS.push(new THREE.Vector3(x, TOP + PL_UP + 0.06, HZ - PL_D * 0.6));

    poster.after(canvas);
    G = {
      renderer, canvas, scene, camera, key, keyDir, disp, gcl, U, ovTex, fieldTex, wallMat, waterBase, fillMat, sapMat, sapGeo,
      dropMeshes, splash, splashMat, dustPos, dustGeo, ring, ringMat, elec, leads, leadMats, partPos, partGeo, partMat, netMat, BOUNDS,
      ray: new THREE.Raycaster(), ndc: new THREE.Vector2(), tmpV: new THREE.Vector3(), tmpM: new THREE.Matrix4(), tmpC: new THREE.Color(),
      bx: new THREE.Vector3(), by: new THREE.Vector3(), bz: new THREE.Vector3(),
    };
    gon(canvas, 'keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (mode === 'heal') crackAction(); else heatAction(); }
    });
    gon(canvas, 'webglcontextlost', (e) => {
      e.preventDefault();
      if (!G || G.canvas !== canvas) return;
      console.warn('[heal3d] WebGL context lost; rebuilding when near the screen.');
      glFails++;
      setTimeout(() => {
        if (dead || !G || G.canvas !== canvas) return;
        destroyGL(false, true);
        if (glFails > 3) { fallback(el); return; }
        if (near) setTimeout(ensureGL, 400);
      }, 0);
    });
    for (const c of active) c.gl = null;
    ovDirty = true; notchDirty = true; shadowDirty = true; fieldDirty = true; needsRender = true;
    updateUI(true);
    resize();
    requestAnimationFrame(() => { if (G && G.canvas === canvas) canvas.style.opacity = ''; });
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
    const waterMat = new THREE.MeshStandardMaterial(g.waterBase);
    const water = strip(waterMat), fill = strip(g.fillMat);
    water.renderOrder = 2;
    const cap = (mat) => {
      const pos = new Float32Array(2 * 4 * 3), nrm = new Float32Array(2 * 4 * 3);
      const ix = new Uint16Array([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3).setUsage(THREE.DynamicDrawUsage));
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
        const ao = 0.06 + 0.94 * Math.pow(1 - f, 5);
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
    q.waterMat.opacity = 0.8 * (c.sealedT >= 0 ? 1 - smooth(0, 0.8, t - c.sealedT) : 1);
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
    if (!G) return;
    const g = G;
    if (capture && W) {
      try {
        renderNow();
        poster.width = g.canvas.width; poster.height = g.canvas.height;
        poster.getContext('2d').drawImage(g.canvas, 0, 0);
      } catch (e) { /* the still is best-effort */ }
    }
    for (const c of active) disposeCrackGL(c);
    G = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    g.gcl.forEach((f) => f());
    g.disp.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    if (g.key.shadow.map) g.key.shadow.map.dispose();
    try { g.renderer.dispose(); } catch (e) { /* ignore */ }
    if (!lost) { try { g.renderer.forceContextLoss(); } catch (e) { /* ignore */ } }
    g.canvas.remove();
  }
  function ensureGL() {
    if (G || dead) return;
    try { createGL(); }
    catch (err) { console.warn('[heal3d] WebGL figure failed; showing the 2D figure.', err); fallback(el); return; }
    kick();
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
    const uiH = ui.offsetHeight || 40;
    const rx0 = 10, rx1 = W - 10, ry0 = tiny ? 46 : 50, ry1 = H - (uiH + 12) * (tiny ? 0.78 : 0.62);
    const z = Math.max(0.2, Math.min((rx1 - rx0) / (x1 - x0), (ry1 - ry0) / (y1 - y0)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rcx = (rx0 + rx1) / 2, rcy = (ry0 + ry1) / 2;
    cam.setViewOffset(W * z, H * z, cx * z - rcx, cy * z - rcy, W, H);
    cam.updateProjectionMatrix();
    parX = px0; parY = py0;
  }
  function resize() {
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
    const small = W < 560;
    dpr = Math.min(small ? 1.5 : 2, window.devicePixelRatio || 1);
    G.renderer.setPixelRatio(dpr);
    G.renderer.setSize(W, H, false);
    const ms = 1024;
    if (G.key.shadow.mapSize.x !== ms) {
      G.key.shadow.mapSize.set(ms, ms);
      if (G.key.shadow.map) { G.key.shadow.map.dispose(); G.key.shadow.map = null; }
    }
    frameCamera();
    shadowDirty = true; needsRender = true;
    renderNow();
  }

  /* ── render ──────────────────────────────────────── */
  function renderNow() {
    if (!G || !W || dead) return;
    const g = G;
    placeCamera();
    const mT = modeT;
    g.U.uMode.value = smooth(0.05, 0.55, mT);
    g.U.uIR.value = smooth(0.35, 0.95, mT);
    g.U.uOvAmt.value = 1 - smooth(0.0, 0.45, mT);
    g.U.uLight.value.copy(g.keyDir).transformDirection(g.camera.matrixWorldInverse);
    if (ovDirty) { drawOverlay(); g.ovTex.needsUpdate = true; ovDirty = false; }
    if (notchDirty) { syncNotches(); notchDirty = false; }
    for (const c of active) syncCrack(c);
    // drops and splash
    let splashOn = false;
    drops.forEach((d, k) => {
      const m = g.dropMeshes[k];
      const tt = t - d.t0, fall = 0.36;
      if (!d.on || tt < 0 || tt > fall) m.visible = false;
      else {
        const y = TOP + 0.65 - 0.65 * (tt / fall) * (tt / fall);
        m.visible = true; m.position.set(d.x, y, d.z); m.scale.set(1, 1.5, 1);
      }
      if (d.on && k === 0 && tt > fall && tt < fall + 0.45) {
        const s = (tt - fall) / 0.45;
        g.splash.visible = true; splashOn = true;
        g.splash.position.set(d.x, TOP + 0.006, d.z);
        const r = 0.03 + 0.14 * ease3(s);
        g.splash.scale.set(r, r, r);
        g.splashMat.opacity = 0.7 * (1 - s);
      }
    });
    if (!splashOn) g.splash.visible = false;
    // dust
    for (let i = 0; i < dust.length; i++) {
      const p = dust[i], o = i * 3;
      if (p.on) { g.dustPos[o] = p.x; g.dustPos[o + 1] = p.y; g.dustPos[o + 2] = p.z; } else g.dustPos[o + 1] = -50;
    }
    g.dustGeo.attributes.position.needsUpdate = true;
    // hover ring
    const showRing = hover.on && mode === 'heal' && mT < 0.05 && !rm;
    g.ringMat.opacity = showRing ? 0.9 : 0;
    g.ring.visible = showRing;
    if (showRing) { g.ring.position.set(hover.x, TOP + 0.004, hover.z); const s = ptr.down ? 0.75 : 1; g.ring.scale.set(s, s, s); }
    // electrodes slide in; current sparks and network glow
    const eIn = ease3(smooth(0.25, 1, mT));
    g.elec.visible = mT > 0.001;
    g.elec.position.y = (1 - eIn) * 0.9;
    const lA = smooth(0.82, 1, mT);
    g.leads.visible = lA > 0.01;
    for (const lm of g.leadMats) lm.opacity = lA;
    g.partMat.opacity = 0.95 * pw * eIn;
    g.netMat.opacity = 0.28 * pw * eIn;
    if (pw > 0) {
      for (let k = 0; k < NPART; k++) {
        const q = parts[k], pth = paths[q.p % paths.length], L = pth.len[pth.len.length - 1], s = q.u * L;
        let j = 1;
        while (j < pth.length - 1 && pth.len[j] < s) j++;
        const a = pth[j - 1], b = pth[j], sg = pth.len[j] - pth.len[j - 1] || 1, f = clamp01((s - pth.len[j - 1]) / sg);
        g.partPos[k * 3] = a[0] + (b[0] - a[0]) * f;
        g.partPos[k * 3 + 1] = a[1] + (b[1] - a[1]) * f + q.o;
        g.partPos[k * 3 + 2] = HZ + 0.008;
      }
      g.partGeo.attributes.position.needsUpdate = true;
    }
    if (fieldDirty) { g.fieldTex.needsUpdate = true; fieldDirty = false; }
    if (shadowDirty) { g.renderer.shadowMap.needsUpdate = true; shadowDirty = mT > 0 && mT < 1; }
    g.renderer.render(g.scene, g.camera);
    needsRender = false;
  }

  /* ── loop ────────────────────────────────────────── */
  function busy() {
    if (dead || !G) return false;
    return !rm;           // the idle demo keeps time; frames are only drawn when something changed
  }
  function frameLoop(now) {
    raf = 0;
    if (dead || !G) return;
    if (!onScreen || !docVisible) { lastT = 0; return; }
    let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
    lastT = now;
    dt = clamp(dt, 0, 0.05);
    update(dt);
    if (needsRender) renderNow();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else lastT = 0;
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
  on(el, 'pointerdown', (e) => {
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
  });
  on(el, 'pointermove', (e) => {
    if (!G) return;
    if (e.pointerType === 'mouse') {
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
  });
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
  on(el, 'pointerup', release);
  on(el, 'pointercancel', release);
  on(el, 'lostpointercapture', (e) => { if (ptr.down && e.pointerId === ptr.id) release(e); });
  on(el, 'pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    parTX = 0; parTY = 0;
    if (hover.on) { hover.on = false; needsRender = true; }
    kick();
  });
  on(btnHeal, 'click', () => setMode('heal', true));
  on(btnHeat, 'click', () => setMode('heat', true));
  on(act, 'click', () => { if (mode === 'heal') crackAction(); else heatAction(); });

  /* ── lifecycle ───────────────────────────────────── */
  const obs = [];
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    obs.forEach((o) => o.disconnect());
    cleanups.forEach((f) => f());
    destroyGL(false);
    [poster, vig, hint, legend, seg, ui, desc].forEach((n) => n.remove());
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  if ('ResizeObserver' in window) { const r = new ResizeObserver(() => { resize(); kick(); }); r.observe(el); obs.push(r); }
  else on(window, 'resize', () => { resize(); kick(); });
  if ('IntersectionObserver' in window) {
    // GPU budget: a renderer only within about one viewport; released beyond about two
    const ioNear = new IntersectionObserver((es) => { near = es[es.length - 1].isIntersecting; if (near) ensureGL(); }, { rootMargin: '100% 0px 100% 0px' });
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
  if (rm) stillState();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!dead && G) { frameCamera(); needsRender = true; kick(); } });
}
