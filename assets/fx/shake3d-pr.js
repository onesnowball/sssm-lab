/* Seismic response, photoreal prototype (three.js), for the SSSM Lab site.
   The same numerical model as assets/fx/shake3d.js: a foundation block carrying a prestressed
   concrete containment and a three-storey RC frame is moved by a synthetic ground motion, or by
   hand (drag the ground, or use the arrow keys). Illustrative only; no test or record is depicted.
   Frame: lumped-mass shear building, 3 DOF, Rayleigh damping, Newmark average acceleration at
   600 Hz, with a mild secant stiffness loss once a storey drifts past ~0.6 %. Containment: a stiff
   single-degree-of-freedom shell. Base: displacement follows the record through a stiff
   second-order filter, which gives a smooth base acceleration.

   Look: an open site in late-afternoon sun. Board-formed cast-in-place concrete and site gravel
   (PBR, CC0 ambientCG Concrete044A and Ground079S), image-based light from a CC0 Poly Haven HDRI
   (quarry_01, sun removed) plus a shadow-casting sun with soft PCF shadows. Rendered to a half-float
   HDR buffer with depth, then screen-space ambient obscurance, soft-depth dust, bloom, a short
   velocity blur on fast sway, AgX tone mapping with a split-tone grade, vignette and grain, and
   SMAA (three/addons) after tone mapping. Drift shows as a glow at the column ends, where the
   bending moment peaks; heavy damage spalls the cover, exposes the bars and sheds debris.
   Pre-rendered video first (assets/fx/fx-video.js): the card opens on a video of this very scene
   (rendered offline by tools/capture/ in capture mode, see CAP and DEMO below), with the controls as
   live HTML over it. The scene is only built when a visitor touches the card; it then picks up the
   demo where the video is and fades in over it. If three.js or WebGL is unavailable, the video
   stays and the controls go (cards without a video fall back to window.FX2D.shake if present).
   Setup (context, procedural textures, uploads, environment, shader compiles) runs in short chunks
   through assets/fx/fx-sched.js, one figure at a time; images decode off the main thread. */

const ROOT = document.documentElement;
const FX_NAME = 'shake';
const NODES = Array.from(document.querySelectorAll('.fx[data-fx="' + FX_NAME + '"]'));
const TAG = '[shake3d-pr]';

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

// Drawing scales (scene units of the drawn model; one unit is 6 m at full scale).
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
const GRAV = G * HS / H_ST;                // gravity in scene units (debris)
const TPU = 2;                             // concrete texture tiles per scene unit
const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';

// Light: a late-afternoon sun from the front right (azimuth from +z towards +x, elevation).
const SUN_AZ = 1.12, SUN_EL = 0.46, SUN_I = 9.2;

const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let uid = 0;
// Offline render for the pre-rendered video (tools/capture/): built at once, top quality at the
// capture's pixel ratio, no film grain (it only costs bitrate), the demo cycle on a fixed clock.
const CAP = window.__FX_CAPTURE || null;
const hasVideo = (el) => !CAP && !!(window.FXVideo && window.FXVideo.has(el));
// The attract loop the video shows (and the live scene replays to hand over in step): from rest,
// the same synthetic record starts LEAD frames in and again every PERIOD frames, so the motion is
// periodic (it has decayed to well under a pixel before each start). The capture starts T0 steps of
// 1/60 s after reset and takes PERIOD + XF frames; encode.mjs dissolves the last XF into the first,
// so the video opens T0 + XF + 1 steps in. Record 126 at 0.4 g: peak storey drift about 1.2 % (amber
// tint, a couple of flexural cracks, no debris); the video opens at that peak and loops every 9 s.
const DEMO = { rec: 126, pga: 0.4, lead: 60, period: 540, t0: 120, xf: 60 };

/* ── assets (CC0; shared ones live in assets/pr) ───── */
const ASSET_URL = (f) => new URL('../pr/' + f, import.meta.url).href;
const TEX_FILES = {
  cAlb: 'concrete-boardformed-albedo-1k.webp', cNor: 'concrete-boardformed-normal-1k.webp', cOrm: 'concrete-boardformed-orm-512.webp',
  gAlb: 'gravel-site-albedo-512.webp', gNor: 'gravel-site-normal-512.webp', gOrm: 'gravel-site-orm-512.webp',
};
const HDR_FILE = 'hdri-golden-quarry-nosun-256.hdr';
let assetsP = null, ASSETS = null;
// The shared setup scheduler; if it cannot load, setup simply runs unscheduled.
const SCHED_FALLBACK = {
  slot: () => Promise.resolve(() => {}),
  yieldToMain: () => new Promise((r) => setTimeout(r, 0)),
};
const loadSched = () => import('./fx-sched.js').catch(() => SCHED_FALLBACK);
// Images decode off the main thread into ImageBitmaps, pre-flipped (textures use flipY = false);
// an <img> is the fallback where createImageBitmap is missing.
function loadBitmap(url) {
  if (typeof createImageBitmap !== 'function') return loadImage(url);
  return fetch(url).then((r) => {
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return r.blob();
  }).then((b) => createImageBitmap(b, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }));
}
function loadImage(url) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.decoding = 'async';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('image ' + url));
    im.src = url;
  });
}
function loadAssets(THREE) {
  if (assetsP) return assetsP;
  const imgs = Object.entries(TEX_FILES).map(([k, f]) => loadBitmap(ASSET_URL(f)).then((im) => [k, im], (err) => {
    console.warn(TAG + ' texture did not load', err); return [k, null];
  }));
  const hdr = import('three/addons/loaders/HDRLoader.js')
    .then(({ HDRLoader }) => fetch(ASSET_URL(HDR_FILE)).then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    }).then((buf) => new HDRLoader().setDataType(THREE.HalfFloatType).parse(buf)))
    .catch((err) => { console.warn(TAG + ' environment map did not load', err); return null; });
  const smaa = import('three/addons/postprocessing/SMAAPass.js').then((m) => m.SMAAPass, () => null);
  assetsP = Promise.all([Promise.all(imgs), hdr, smaa]).then(([list, h, S]) => {
    ASSETS = { img: Object.fromEntries(list), hdr: h, SMAAPass: S };
    return ASSETS;
  });
  return assetsP;
}

if (NODES.length && ROOT.classList.contains('webgl')) boot();

async function boot() {
  const vids = [];
  NODES.forEach((el) => {
    // the live card gets its accent from style.css ([data-fx="shake"]); the prototype mirrors it
    if (el.dataset.fx !== 'shake') el.style.setProperty('--fx-accent', '#ff5a5f');
    if (!el.dataset.fxMounted) el.dataset.fx3d = 'loading';
    if (hasVideo(el)) { makeShell(el); vids.push(el); }
  });
  // Video cards: the controls are up at once, the scene is built only when the card is touched
  // (fx-video.js), and a touch that comes before three.js has loaded is kept until it has.
  let setReady;
  const readyP = new Promise((r) => { setReady = r; });
  const start = (el) => {
    if (el._shakeMounting || el.dataset.fxMounted || el.dataset.fx3d === 'fallback') return;
    el._shakeMounting = true;
    readyP.then(async (R) => {
      if (!R) return;
      // the first live frame should look like the video, so wait for the textures (within reason)
      await Promise.race([loadAssets(R.THREE), new Promise((r) => setTimeout(r, 8000))]);
      await mount(el, R.THREE, loadAssets(R.THREE), R.S);
    }).catch((err) => {
      console.warn(TAG + ' WebGL figure failed; keeping the video.', err);
      fallback(el);
    }).finally(() => { el._shakeMounting = false; });
  };
  vids.forEach((el) => {
    window.FXVideo.onWake(el, (kind) => {
      const sh = el._shake;
      if (!sh || sh.dead) { el.classList.remove('is-waking'); return; }
      if (kind === 'go') sh.wantLive = true; else sh.warm = true;
      if (sh.live) sh.live.wake(kind); else start(el);
    });
  });
  let THREE;
  try {
    THREE = await import('three');
  } catch (err) {
    console.warn(TAG + ' three.js did not load; showing the 2D figure.', err);
    NODES.forEach(fallback);
    setReady(null);
    return;
  }
  if (CAP) {
    // everything the first captured frame shows must be in: textures, HDRI and the legend's font
    const S = await loadSched();
    await Promise.all([loadAssets(THREE), capFont()]);
    for (const el of NODES) mount(el, THREE, assetsP, S).catch((err) => console.error(TAG + ' capture build failed', err));
    return;
  }
  const S = await loadSched();
  setReady({ THREE, S });
  // fetch the textures for video cards ahead of a touch once they are within ~2 viewports
  vids.forEach((el) => whenNear(el, () => loadAssets(THREE)));
  const rest = NODES.filter((el) => !el._shake);
  if (!rest.length) return;
  const ap = loadAssets(THREE);
  // give the textures a moment so the first frame is not bare; carry on without them if slow
  await Promise.race([ap, new Promise((r) => setTimeout(r, 4000))]);
  for (const el of rest) {
    if (el.dataset.fxMounted) continue;      // the 2D figure got there first
    // setup starts once the card is within ~2 viewports, in its scheduler slot
    el.dataset.fx3d = 'waiting';
    whenNear(el, () => {
      if (el.dataset.fxMounted) return;
      mount(el, THREE, ap, S).catch((err) => {
        console.warn(TAG + ' WebGL figure failed; showing the 2D figure.', err);
        fallback(el);
      });
    });
  }
}

// Capture stage only: the site loads Archivo from Google Fonts in index.html; the stage does not, and
// the seismogram's legend baked into the video must use the same face as the live one.
function capFont() {
  let l = document.querySelector('link[href*="family=Archivo"]');
  const css = l ? Promise.resolve() : new Promise((res) => {
    l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..700&display=swap';
    l.onload = l.onerror = res;
    document.head.appendChild(l);
  });
  const got = css.then(() => document.fonts.load(FONT)).then((f) => {
    if (!f.length) console.error(TAG + ' capture: Archivo did not load; the legend would use a fallback face');
  });
  return Promise.race([got, new Promise((r) => setTimeout(r, 10000))]);
}

/* ── live HTML: controls, hint, scrim ──────────────── */
function makeUI(id) {
  const desc = document.createElement('span');
  desc.id = 'fx-shake3d-desc-' + id;
  desc.textContent = 'Drag sideways, or use the left and right arrow keys, to push the ground under the model.';
  desc.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;';
  // scrim: keeps the hint, seismogram and controls legible over a bright scene. The composite shader
  // draws it (so it is in the video too); this CSS copy is only used without the post chain (direct).
  const vig = document.createElement('div');
  vig.setAttribute('aria-hidden', 'true');
  vig.setAttribute('data-cap-hide', '');
  vig.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;' +
    'background:linear-gradient(180deg, rgba(5,12,20,.62) 0, rgba(5,12,20,.28) 22%, rgba(5,12,20,0) 36%, rgba(5,12,20,0) 74%, rgba(5,12,20,.5) 100%);';
  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.textContent = 'Press shake, or drag the ground';
  hint.style.color = 'rgba(226,234,241,.86)';
  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'fx-btn'; btn.id = 'fx-shake3d-btn-' + id;
  btn.textContent = 'Shake';
  btn.setAttribute('aria-label', 'Run a synthetic ground motion');
  const lab = document.createElement('label');
  lab.className = 'fx-label';
  lab.textContent = 'Intensity';
  lab.style.color = 'rgba(226,234,241,.86)';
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
  return { id, desc, vig, hint, ui, btn, lab, range, ro };
}

// A video card gets its controls straight away, over the video. What a visitor does before the scene
// is live (press Shake, move the slider, drag the ground) is kept here and applied once it is, in
// build()'s reveal(); the slider simply keeps its value.
function makeShell(el) {
  const sh = Object.assign(makeUI(++uid), { el, wantLive: false, warm: false, revealed: false, live: null, dead: false, pend: { shake: false, drag: null } });
  sh.ro.style.visibility = 'hidden';           // the peak drift belongs to a live run
  sh.nodes = [sh.hint, sh.ui, sh.desc];          // the scrim is in the video (and the canvas)
  el.append(...sh.nodes);
  el.style.cursor = 'grab';
  // the live layout's narrow-card rules (build()'s resize() and layoutStrip()), so nothing moves at reveal
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => {
      const w = el.clientWidth;
      if (!w || sh.live) return;
      sh.lab.style.display = w < 400 ? 'none' : '';
      sh.hint.style.display = w >= 280 ? '' : 'none';
    }).observe(el);
  }
  // Whether the scene was live when a press or key began: build()'s Shake handler reads it. Registered
  // before fx-video.js's own listeners, so it runs before a wake can reveal the scene.
  const mark = () => { sh.gesture = { revealed: sh.revealed }; };
  el.addEventListener('pointerdown', mark, true);
  el.addEventListener('keydown', mark, true);
  const idle = () => sh.revealed || sh.dead;
  el.addEventListener('pointerdown', (e) => {
    if (idle() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target.closest && e.target.closest('button, input, a, label')) return;
    sh.pend.drag = { pid: e.pointerId, x0: e.clientX, x: e.clientX, on: true };
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  el.addEventListener('pointermove', (e) => {
    const d = sh.pend.drag;
    if (!idle() && d && d.on && e.pointerId === d.pid) d.x = e.clientX;
  });
  const end = (e) => {
    const d = sh.pend.drag;
    if (!idle() && d && d.on && e.pointerId === d.pid) d.on = false;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('lostpointercapture', end);
  // a cancelled touch is a page scroll, not a push
  el.addEventListener('pointercancel', (e) => { const d = sh.pend.drag; if (!idle() && d && e.pointerId === d.pid) sh.pend.drag = null; });
  sh.btn.addEventListener('click', () => { if (!idle()) sh.pend.shake = true; });
  el._shake = sh;
  return sh;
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
// Each material is compiled on a stand-in that shares its geometry, with `scene`'s lights, fog and
// environment, and for the render target it will draw into, so the program is the one the real
// object will use.
async function compileBatched(THREE, r, scene, camera, Y, target, per = 4, alive = null) {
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
    r.setRenderTarget(target);
    await r.compileAsync(tmp, camera, scene);
    await Y();
  }
}

function fallback(el) {
  if (el._fx3dTeardown) { try { el._fx3dTeardown(); } catch (e) { /* ignore */ } }
  el.dataset.fx3d = 'fallback';
  const sh = el._shake;
  if (sh) {
    // a video card keeps its video; with no live scene behind them the controls would do nothing
    sh.dead = true;
    sh.nodes.forEach((n) => n.remove());
    el.style.cursor = '';
    if (window.FXVideo) window.FXVideo.unreveal(el);
    return;
  }
  if (el.dataset.fxMounted) return;
  if (window.FX2D && typeof window.FX2D.shake === 'function') window.FX2D.shake(el);
}

/* ── helpers ───────────────────────────────────────── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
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
// tileable value-noise fbm, 0..1, for procedural masks
function fbmTile(n, seed, oct, base) {
  const out = new Float32Array(n * n);
  let amp = 1, tot = 0;
  for (let o = 0; o < oct; o++) {
    const g = base << o, r = mulberry32(seed + o * 101), lat = new Float32Array(g * g);
    for (let i = 0; i < g * g; i++) lat[i] = r();
    for (let y = 0; y < n; y++) {
      const fy = y / n * g, iy = Math.floor(fy), ty = fy - iy, sy = ty * ty * (3 - 2 * ty);
      const y0 = iy % g, y1 = (iy + 1) % g;
      for (let x = 0; x < n; x++) {
        const fx = x / n * g, ix = Math.floor(fx), tx = fx - ix, sx = tx * tx * (3 - 2 * tx);
        const x0 = ix % g, x1 = (ix + 1) % g;
        const a = lat[y0 * g + x0] + (lat[y0 * g + x1] - lat[y0 * g + x0]) * sx;
        const b = lat[y1 * g + x0] + (lat[y1 * g + x1] - lat[y1 * g + x0]) * sx;
        out[y * n + x] += amp * (a + (b - a) * sy);
      }
    }
    tot += amp; amp *= 0.5;
  }
  for (let i = 0; i < out.length; i++) out[i] /= tot;
  return out;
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
// Drawn column deflection at height y above the footing (as the shader's colDef).
function colDefJS(y, d) {
  const st = clamp(y / HS, 0, 2.9999), fi = Math.floor(st), s = st - fi;
  const ua = fi === 0 ? 0 : d[fi - 1], ub = d[fi];
  return ua + (ub - ua) * s * s * (3 - 2 * s);
}

/* ── shader snippets ───────────────────────────────── */
const NOISE_GLSL = `
float fxH31(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float fxNoise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(fxH31(i), fxH31(i + vec3(1, 0, 0)), f.x), mix(fxH31(i + vec3(0, 1, 0)), fxH31(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(fxH31(i + vec3(0, 0, 1)), fxH31(i + vec3(1, 0, 1)), f.x), mix(fxH31(i + vec3(0, 1, 1)), fxH31(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
`;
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
const BEND_NORMAL = '#include <beginnormal_vertex>\n{ vec2 cd = colDef(position.y); objectNormal = normalize(vec3(objectNormal.x, objectNormal.y - cd.y * objectNormal.x, objectNormal.z)); }';
const BEND_POS = '#include <begin_vertex>\n{ vec2 cd = colDef(position.y); transformed.x += cd.x; }';
// Column surface: drift glow peaking at the column ends (where the double-curvature moment
// peaks), flexural cracks with a glowing core, and spalled cover at heavy damage.
const COL_FRAG_PARS = `
uniform float uHs;
uniform float uCol;
uniform float uGlow;
uniform vec3 uTint[3];
uniform vec3 uCrk[3];
uniform vec3 uAmt;
uniform vec3 uDmg;
varying vec3 vColP;
${NOISE_GLSL}
`;
const COL_FRAG_START = `
#include <clipping_planes_fragment>
float colSt = clamp(vColP.y / uHs, 0.0, 2.9999);
float colFi = floor(colSt);
float colS = colSt - colFi;
int colI = int(colFi);
float colAmt = colI == 0 ? uAmt.x : (colI == 1 ? uAmt.y : uAmt.z);
float colDmg = colI == 0 ? uDmg.x : (colI == 1 ? uDmg.y : uDmg.z);
vec3 colTint = colI == 0 ? uTint[0] : (colI == 1 ? uTint[1] : uTint[2]);
vec3 colCrk = colI == 0 ? uCrk[0] : (colI == 1 ? uCrk[1] : uCrk[2]);
float colE = min(colS, 1.0 - colS) * uHs;
float colHinge = pow(abs(1.0 - 2.0 * colS), 3.0);
float colCorner = min(abs(vColP.x), abs(vColP.z)) / (0.5 * uCol);
float colSpZone = 1.0 - smoothstep(0.03, 0.085, colE);
float colSpAmt = smoothstep(0.4, 1.0, colDmg) * colSpZone;
float colSpN = fxNoise(vColP * vec3(64.0, 40.0, 64.0) + colFi * 7.13 + step(0.5, colS) * 3.7);
float colSp = colSpAmt * (0.5 + 0.75 * colCorner) - colSpN * 0.85;
if (colSp > 0.1) discard;
float colRim = smoothstep(-0.12, 0.1, colSp) * step(0.001, colSpAmt);
`;
const COL_FRAG_COLOR = `
#include <color_fragment>
float colW = max(0.0016, fwidth(colE) * 1.0);
float colWob = (vColP.x - vColP.z) * 67.0 + colFi * 1.7;
float colCr = 0.0;
for (int k = 0; k < 4; k++) {
  float fk = float(k);
  float on = smoothstep(fk * 0.2, fk * 0.2 + 0.12, colDmg);
  float yk = 0.018 + fk * 0.028 + 0.005 * sin(colWob + fk * 2.3);
  colCr = max(colCr, on * (1.0 - smoothstep(0.3 * colW, 1.3 * colW, abs(colE - yk))));
}
diffuseColor.rgb = mix(diffuseColor.rgb, colTint * 0.85, 0.82 * colAmt);
diffuseColor.rgb *= (1.0 - 0.78 * colCr) * (1.0 - 0.5 * colRim);
`;
const COL_FRAG_EMIS = `
#include <emissivemap_fragment>
// the drift glow follows the current drift; cracks keep the colour of the worst drift they saw
totalEmissiveRadiance += uGlow * (colTint * colAmt * (0.42 + 0.58 * colHinge) * 0.6 + colCrk * (colCr * (0.3 + 1.4 * colAmt) + colRim * (0.15 + 0.5 * colAmt)));
`;

/* ── one figure ────────────────────────────────────── */
// Wait for this card's scheduler slot and build it in chunks. The slot is held until the first
// frame is up: the shader programs have linked and an off-page warm-up frame (shadow pass and every post pass) has
// run, so no GPU work overlaps the next figure's setup.
const CANCELLED = new Error('build cancelled');
const tooFar = (el) => { const r = el.getBoundingClientRect(); return r.bottom < -2 * innerHeight || r.top > 3 * innerHeight; };
async function mount(el, THREE, assetsPromise, S) {
  const done = await S.slot(el);
  let again = false;
  try {
    if (el.dataset.fxMounted || !el.isConnected) return;
    if (tooFar(el)) { again = true; return; }        // scrolled away while waiting for the slot
    await build(el, THREE, assetsPromise, S);
  } catch (err) {
    if (err !== CANCELLED) throw err;
    if (el._fx3dAbort) el._fx3dAbort();              // left mid-build: give everything back
    again = true;
  } finally {
    done();
    if (again && !el.dataset.fxMounted) {
      const sh = el._shake;
      if (sh) {                                      // a video card: back to the video until the next touch
        sh.wantLive = sh.warm = false; sh.pend.shake = false; sh.pend.drag = null;
        if (!sh.dead) window.FXVideo.unreveal(el);
      } else whenNear(el, () => { if (!el.dataset.fxMounted) mount(el, THREE, assetsPromise, S).catch((err) => { console.warn(TAG + ' WebGL figure failed; showing the 2D figure.', err); fallback(el); }); });
    }
  }
}

async function build(el, THREE, assetsPromise, S) {
  const sh = el._shake || null;              // a video card's controls, made by makeShell()
  const VID = !!sh;
  const id = sh ? sh.id : ++uid;
  const rm = !!(reduceMQ && reduceMQ.matches);
  // Each yield also checks for cancellation: the first build throws CANCELLED once the card is far
  // away (see farWatch); a restore stops when release() bumps `gen`.
  let cancelled = false;
  const Y = async () => { await S.yieldToMain(); if (cancelled) throw CANCELLED; };
  let building = true;               // no frames are drawn while setup (or a restore) is under way
  let gen = 0;                       // bumped by release(): a restore in flight sees it and stops
  const farWatch = 'IntersectionObserver' in window && !CAP ? new IntersectionObserver((es) => {
    if (!es[es.length - 1].isIntersecting && building) cancelled = true;
  }, { rootMargin: '200% 0px' }) : null;
  if (farWatch) farWatch.observe(el);
  const q = new URLSearchParams(location.search);
  const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const lowMem = !!(navigator.deviceMemory && navigator.deviceMemory <= 4);
  const tier = CAP ? 'high' : q.get('fxtier') === 'low' || q.get('fxtier') === 'high' ? q.get('fxtier') : (coarse || lowMem ? 'low' : 'high');
  const HI = tier === 'high';
  const DUST_MAX = HI ? 380 : 180, DEB_MAX = HI ? 56 : 28;

  // Renderer first: if no context can be made this throws before anything touches the DOM.
  // restore() makes it again whenever the card comes back near the screen after release() (a video
  // card: at the next touch). `canvas` is whatever fills the slot: the live WebGL canvas, or the
  // poster while released (a video card has no poster: the video is the still).
  let canvas = null, renderer = null, poster = null, envRT = null;
  let direct = false;                                    // direct: no float targets, so no post chain
  let smaa = null;                                       // SMAA after tone mapping (if the addon loaded)
  function makeRenderer() {
    const r = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), antialias: false, alpha: false, stencil: false, powerPreference: 'high-performance' });
    const gl = r.getContext();
    if (!gl) throw new Error('no WebGL context');
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.autoClear = false;
    direct = !(r.extensions.has('EXT_color_buffer_float') || r.extensions.has('EXT_color_buffer_half_float'));
    r.toneMapping = direct ? THREE.AgXToneMapping : THREE.NoToneMapping;
    r.toneMappingExposure = 1.0;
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
  // yet are simply skipped. A video card's controls stay: they belong to the card.
  function abortBuild() {
    dead = true;
    if (farWatch) farWatch.disconnect();
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    try { disposeTargets(); } catch (e) { /* ignore */ }
    try { if (smaa) smaa.dispose(); } catch (e) { /* ignore */ }
    try { if (envRT) envRT.dispose(); } catch (e) { /* ignore */ }
    try { if (key.shadow.map) key.shadow.map.dispose(); } catch (e) { /* ignore */ }
    try { renderer.domElement.removeEventListener('webglcontextlost', onLost); renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* ignore */ }
    try { ownNodes().forEach((n) => n.remove()); } catch (e) { /* ignore */ }
    cleanups.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
    delete el.dataset.fxMounted;
    delete el._fx3dAbort;
    el.dataset.fx3d = 'waiting';
  }

  /* palette */
  const cs = getComputedStyle(el);
  const cv = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
  const P = {
    acc: cv('--fx-accent', [255, 90, 95]), bg: cv('--fx-bg', [12, 28, 44]), ink: cv('--fx-ink', [238, 243, 247]),
    muted: cv('--fx-muted', [143, 164, 182]),
    line: cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)',
    green: [61, 220, 151], amber: [255, 190, 70],
  };
  P.accSoft = mix(P.acc, P.ink, 0.22);
  const C3 = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);

  /* DOM */
  const { desc, vig, hint, ui, btn, lab, range, ro } = sh || makeUI(id);
  function dressCanvas(cvs) {
    cvs.className = VID ? 'fx3d-stage fx-live' : 'fx3d-stage';   // fx-live: hidden over the video until reveal()
    cvs.tabIndex = 0;
    cvs.setAttribute('role', 'button');
    cvs.setAttribute('aria-label', 'Push the ground by hand');
    cvs.style.cursor = 'grab';
    cvs.setAttribute('aria-describedby', desc.id);
    cvs.addEventListener('keydown', onKey);
    cvs.addEventListener('webglcontextlost', onLost);
  }
  dressCanvas(canvas);
  // the seismogram is drawn from the live state: baked into the video, and over a video card it only
  // shows (fading in with the canvas) once the scene is live
  const strip = document.createElement('canvas');
  strip.setAttribute('aria-hidden', 'true');
  strip.style.cssText = 'right:auto;bottom:auto;z-index:1;pointer-events:none;' + (VID ? 'opacity:0;transition:opacity .45s var(--ease);' : '');
  const sctx = strip.getContext('2d');
  // the nodes this build put in the card (a video card's controls are the shell's)
  const ownNodes = () => (VID ? [canvas, vig, strip] : [canvas, vig, strip, hint, ui, desc]).filter(Boolean);

  /* scene */
  const scene = new THREE.Scene();
  const HAZE = new THREE.Color().setRGB(0.5, 0.51, 0.53);           // linear, light afternoon haze
  const FOG_D = 0.014;
  scene.fog = new THREE.FogExp2(HAZE.clone(), FOG_D);
  const camera = new THREE.PerspectiveCamera(22, 4 / 3, 0.5, 120);
  const TARGET = new THREE.Vector3(0, 0.85, 0.1);
  const AZ0 = 0.5, EL0 = 0.27, DIST = 12;
  scene.environmentIntensity = 0.55;
  scene.environmentRotation.set(0, -0.2, 0);

  let hdrData = null;
  // GPU-rendered, so made again with each renderer; the PMREM's first shader is compiled a chunk ahead
  async function makeEnv() {
    try {
      const r = renderer;
      const pm = new THREE.PMREMGenerator(r);
      if (hdrData) pm.compileEquirectangularShader(); else pm.compileCubemapShader();
      await Y();
      if (renderer !== r || dead) { pm.dispose(); return; }
      if (hdrData) {
        const t = new THREE.DataTexture(hdrData.data, hdrData.width, hdrData.height, THREE.RGBAFormat, hdrData.type);
        t.colorSpace = THREE.LinearSRGBColorSpace; t.flipY = true;
        t.minFilter = t.magFilter = THREE.LinearFilter; t.generateMipmaps = false;
        t.mapping = THREE.EquirectangularReflectionMapping; t.needsUpdate = true;
        envRT = pm.fromEquirectangular(t);
        t.dispose();
      } else {
        // no HDRI: a plain sky-over-ground gradient so the shading is still outdoor
        const s = new THREE.Scene();
        const m = new THREE.ShaderMaterial({
          side: THREE.BackSide, depthWrite: false,
          vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
          fragmentShader: 'varying vec3 vD; void main(){ float y = normalize(vD).y; vec3 sky = mix(vec3(0.62,0.58,0.5), vec3(0.18,0.32,0.55), smoothstep(0.0, 0.6, y)); vec3 gr = vec3(0.16,0.14,0.11); gl_FragColor = vec4(y > 0.0 ? sky : mix(vec3(0.5,0.46,0.4), gr, smoothstep(0.0, -0.2, y)), 1.0); }',
        });
        const g = new THREE.SphereGeometry(10, 32, 16);
        s.add(new THREE.Mesh(g, m));
        envRT = pm.fromScene(s, 0);
        g.dispose(); m.dispose();
      }
      scene.environment = envRT.texture;
      pm.dispose();
    } catch (err) { console.warn(TAG + ' environment lighting failed', err); }
  }

  // sun
  const sunDir = new THREE.Vector3(Math.sin(SUN_AZ) * Math.cos(SUN_EL), Math.sin(SUN_EL), Math.cos(SUN_AZ) * Math.cos(SUN_EL));
  const SUN_COL = new THREE.Color().setRGB(1.0, 0.83, 0.64);
  const key = new THREE.DirectionalLight(SUN_COL, SUN_I);
  key.position.copy(TARGET).addScaledVector(sunDir, 14);
  key.target.position.copy(TARGET);
  key.castShadow = true;
  key.shadow.camera.left = -5.0; key.shadow.camera.right = 5.0;
  key.shadow.camera.top = 3.6; key.shadow.camera.bottom = -3.4;
  key.shadow.camera.near = 4; key.shadow.camera.far = 30;
  key.shadow.bias = -0.0004; key.shadow.normalBias = 0.018;
  scene.add(key, key.target);
  // warm light bounced off the sunlit ground into the undersides (a cheap stand-in for GI)
  scene.add(new THREE.HemisphereLight(new THREE.Color(0, 0, 0), new THREE.Color().setRGB(0.5, 0.46, 0.4), 0.4));

  /* textures */
  const TX = {};
  function canvasTex(w, h, draw, srgb) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = maxAniso;
    return t;
  }
  await Y();
  // low-frequency ground variation (r: patch blend, g: brightness), tileable
  const macroTex = canvasTex(256, 256, (g, w, h) => {
    const a = fbmTile(256, 71, 4, 4), b = fbmTile(256, 913, 4, 8);
    const im = g.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      im.data[i * 4] = clamp(Math.round((a[i] - 0.5) * 2.2 * 255 + 128), 0, 255);
      im.data[i * 4 + 1] = clamp(Math.round((b[i] - 0.5) * 2.0 * 255 + 128), 0, 255);
      im.data[i * 4 + 2] = 0; im.data[i * 4 + 3] = 255;
    }
    g.putImageData(im, 0, 0);
  }, false);
  macroTex.wrapS = macroTex.wrapT = THREE.RepeatWrapping;
  await Y();
  // the working area: a compacted pad around the foundation and tyre tracks crossing the site
  // (r: track darkening, g: pad), mapped once over SITE in world x/z
  const SITE = { x0: -14, x1: 14, z0: -12, z1: 9 };
  const siteTex = canvasTex(1024, 768, (g, w, h) => {
    const X = (x) => (x - SITE.x0) / (SITE.x1 - SITE.x0) * w, Z = (z) => (z - SITE.z0) / (SITE.z1 - SITE.z0) * h;
    const ppu = w / (SITE.x1 - SITE.x0);
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    // pad: soft rounded rectangle, green channel
    g.filter = 'blur(' + Math.round(0.5 * ppu) + 'px)';
    g.fillStyle = 'rgb(0,255,0)';
    rrect(g, X(-3.6), Z(-2.4), 7.2 * ppu, 5.0 * ppu, 1.2 * ppu); g.fill();
    g.filter = 'none';
    g.globalCompositeOperation = 'lighter';
    const r = mulberry32(77);
    const track = (pts, wdt, gap, a) => {
      for (const side of [-1, 1]) {
        g.strokeStyle = 'rgba(255,0,0,' + a + ')'; g.lineWidth = wdt * ppu; g.lineCap = 'round';
        g.beginPath();
        pts.forEach(([x, z, nx, nz], i) => { const px = X(x + side * nx * gap / 2), pz = Z(z + side * nz * gap / 2); if (i) g.lineTo(px, pz); else g.moveTo(px, pz); });
        g.stroke();
      }
    };
    const curve = (x0, z0, x1, z1, bend, n = 40) => {
      const out = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n, mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
        const dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz) || 1, nx = -dz / L, nz = dx / L;
        const x = (1 - t) * (1 - t) * x0 + 2 * t * (1 - t) * (mx + nx * bend) + t * t * x1;
        const z = (1 - t) * (1 - t) * z0 + 2 * t * (1 - t) * (mz + nz * bend) + t * t * z1;
        out.push([x, z, nx, nz]);
      }
      return out;
    };
    track(curve(-14, -2.9, 14, -3.6, -0.9), 0.13, 0.46, 0.8);
    track(curve(-14, 2.6, 14, 2.3, 0.6), 0.12, 0.44, 0.6);
    track(curve(-5.4, -12, -3.2, 2.4, 1.6), 0.12, 0.44, 0.7);
    track(curve(4.8, -12, 3.6, 2.5, -1.2), 0.13, 0.46, 0.65);
    track(curve(-14, -7.5, 14, -6.2, 1.1), 0.1, 0.4, 0.5);
    for (let i = 0; i < 26; i++) {     // scuffs and ruts
      const x = SITE.x0 + r() * (SITE.x1 - SITE.x0), z = SITE.z0 + r() * (SITE.z1 - SITE.z0), a = r() * Math.PI, l = 0.6 + 1.6 * r();
      g.strokeStyle = 'rgba(255,0,0,' + (0.12 + 0.2 * r()).toFixed(2) + ')'; g.lineWidth = (0.05 + 0.08 * r()) * ppu;
      g.beginPath(); g.moveTo(X(x), Z(z)); g.lineTo(X(x + Math.cos(a) * l), Z(z + Math.sin(a) * l)); g.stroke();
    }
    g.globalCompositeOperation = 'source-over';
  }, false);
  await Y();
  // dust puffs: 2 x 2 atlas of soft, lumpy discs
  const puffTex = canvasTex(128, 128, (g) => {
    const im = g.createImageData(128, 128);
    for (let c = 0; c < 4; c++) {
      const nz = fbmTile(64, 300 + c * 17, 4, 4), ox = (c % 2) * 64, oy = (c >> 1) * 64;
      for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
        const dx = (x + 0.5) / 32 - 1, dy = (y + 0.5) / 32 - 1, r2 = dx * dx + dy * dy;
        const fall = r2 >= 1 ? 0 : Math.pow(1 - r2, 1.6);
        const v = clamp(fall * (0.35 + 1.1 * nz[y * 64 + x]) * 1.15, 0, 1);
        const k = ((oy + y) * 128 + ox + x) * 4;
        im.data[k] = im.data[k + 1] = im.data[k + 2] = Math.round(v * 255); im.data[k + 3] = 255;
      }
    }
    g.putImageData(im, 0, 0);
  }, false);

  await Y();
  /* materials */
  // Soft sun shadows: 12 Vogel-disk taps in place of the stock 5 (desktop tier only).
  let shadowPars = null;
  if (HI) {
    const src = THREE.ShaderChunk.shadowmap_pars_fragment;
    const re = /shadow = \(\s*texture\( shadowMap, vec3\( shadowCoord\.xy \+ vogelDiskSample\( 0, 5, phi \) \* radius, shadowCoord\.z \) \)[\s\S]*?\) \* 0\.2;/;
    if (re.test(src)) {
      shadowPars = src.replace(re, 'shadow = 0.0;\n\t\t\t\tfor ( int i = 0; i < 12; i ++ ) shadow += texture( shadowMap, vec3( shadowCoord.xy + vogelDiskSample( i, 12, phi ) * radius, shadowCoord.z ) );\n\t\t\t\tshadow *= 1.0 / 12.0;');
    }
  }
  // common patches: soft shadows, and soil grime near the surface a part stands on (world y)
  function basePatch(sh, o) {
    if (shadowPars) sh.fragmentShader = sh.fragmentShader.replace('#include <shadowmap_pars_fragment>', shadowPars);
    if (o.conc) {
      // cast-in-place variation: each 1.5 m lift poured a shade apart, and broad weathering stains
      // (UVs were fixed at build time, so the stains stay put while the parts move)
      if (o.grime == null) {
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying float vWY;')
          .replace('#include <project_vertex>', '#include <project_vertex>\nvWY = (modelMatrix * vec4(transformed, 1.0)).y;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vWY;');
      }
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + (o.key === 'col' ? '' : NOISE_GLSL))
        .replace('#include <map_fragment>', `#include <map_fragment>
#ifdef USE_MAP
{ float lift = fract(sin(floor(vWY / 0.25 + 0.37) * 91.7) * 43758.5);
  float st1 = fxNoise(vec3(vMapUv * 0.45, 1.7)), st2 = fxNoise(vec3(vMapUv * 1.9, 4.1));
  diffuseColor.rgb *= (0.95 + 0.1 * lift) * (0.86 + 0.24 * st1) * (0.95 + 0.1 * st2) * mix(vec3(1.0), vec3(1.03, 1.0, 0.95), st1); }
#endif`);
    }
    if (o.grime != null) {
      sh.uniforms.uGrimeY = { value: o.grime };
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying float vWY;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWY = (modelMatrix * vec4(transformed, 1.0)).y;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vWY;\nuniform float uGrimeY;')
        .replace('#include <map_fragment>', '#include <map_fragment>\n{ float gh = vWY - uGrimeY; diffuseColor.rgb *= mix(vec3(0.74, 0.68, 0.6), vec3(1.0), smoothstep(-0.005, 0.085, gh)); }');
    }
  }
  function M(o, patch) {
    const p = patch || {};
    const m = keep(new THREE.MeshStandardMaterial(o));
    m.onBeforeCompile = (sh) => { basePatch(sh, p); if (p.extra) p.extra(sh); };
    m.customProgramCacheKey = () => 'fx3dpr-shake-' + (p.key || 'std') + (shadowPars ? '-s12' : '') + (p.grime != null ? '-g' : '');
    m.userData.c0 = m.color.clone(); m.userData.r0 = m.roughness;
    return m;
  }
  const concOpts = (extra) => Object.assign({ color: new THREE.Color(1.16, 1.16, 1.15), roughness: 1, metalness: 0, normalScale: new THREE.Vector2(1.0, 1.0) }, extra || {});
  const mBaseSide = M(concOpts(), { grime: 0.0, key: 'baseside', conc: true });
  const mBaseTop = M(concOpts({ normalScale: new THREE.Vector2(0.35, 0.35) }), { key: 'basetop', conc: true });
  const mStruct = M(concOpts(), { grime: BASE_TOP, key: 'struct', conc: true });
  const mSlab = M(concOpts({ normalScale: new THREE.Vector2(0.6, 0.6) }), { key: 'slab', conc: true });
  const mDome = M(concOpts({ color: new THREE.Color().setRGB(1.2, 1.19, 1.17), normalScale: new THREE.Vector2(0.4, 0.4) }), { key: 'dome', conc: true });
  const mSteel = M({ color: new THREE.Color().setRGB(0.32, 0.33, 0.34), metalness: 0.85, roughness: 0.42 }, { key: 'steel' });
  const mDebris = M(concOpts({ color: new THREE.Color().setRGB(1.12, 1.1, 1.06) }), { key: 'debris', conc: true });
  // ground: two scales of the gravel blended by a macro mask, so it never visibly tiles
  const mGround = M({ color: new THREE.Color().setRGB(0.74, 0.73, 0.74), roughness: 1, metalness: 0 }, {
    key: 'ground',
    extra(sh) {
      sh.uniforms.uMacro = { value: macroTex };
      sh.uniforms.uSite = { value: siteTex };
      sh.uniforms.uSiteBox = { value: new THREE.Vector4(SITE.x0, SITE.z0, 1 / (SITE.x1 - SITE.x0), 1 / (SITE.z1 - SITE.z0)) };
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGXZ;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvGXZ = (modelMatrix * vec4(transformed, 1.0)).xz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGXZ;\nuniform sampler2D uMacro;\nuniform sampler2D uSite;\nuniform vec4 uSiteBox;')
        .replace('#include <map_fragment>', `
#ifdef USE_MAP
  vec4 g1 = texture2D(map, vMapUv);
  vec4 g2 = texture2D(map, vMapUv * 0.31 + vec2(0.37, 0.11));
  vec2 mac = texture2D(uMacro, vGXZ * 0.06).rg;
  vec2 mac2 = texture2D(uMacro, vGXZ * 0.017 + 0.5).rg;
  vec3 gc = mix(g1.rgb, g2.rgb, smoothstep(0.35, 0.65, mac.r));
  gc *= mix(0.66, 1.18, mac.g) * mix(0.78, 1.1, mac2.r);
  gc = mix(gc, gc * vec3(0.82, 0.78, 0.74), smoothstep(0.55, 0.8, mac2.g));   // damper, darker patches
  vec2 sUv = (vGXZ - uSiteBox.xy) * uSiteBox.zw;
  vec2 site = (sUv.x > 0.0 && sUv.x < 1.0 && sUv.y > 0.0 && sUv.y < 1.0) ? texture2D(uSite, vec2(sUv.x, 1.0 - sUv.y)).rg : vec2(0.0);
  gc = mix(gc, mix(g1.rgb, g2.rgb, 0.5) * vec3(1.04, 1.02, 0.98), site.g * 0.55);   // compacted pad: even, a little lighter
  gc *= 1.0 - 0.5 * min(site.r, 1.0) * (0.55 + 0.45 * mac.g);                                   // tyre tracks
  diffuseColor.rgb *= gc;
#endif`);
    },
  });
  // columns: one shared set of uniforms bends the columns, their cores and the cage together
  const colU = {
    uHs: { value: HS }, uCol: { value: 0.085 }, uGlow: { value: 2.4 }, uDisp: { value: new THREE.Vector3() },
    uTint: { value: [new THREE.Color(), new THREE.Color(), new THREE.Color()] },
    uCrk: { value: [new THREE.Color(), new THREE.Color(), new THREE.Color()] },
    uAmt: { value: new THREE.Vector3() }, uDmg: { value: new THREE.Vector3() },
  };
  const bendOnly = (sh) => {
    Object.assign(sh.uniforms, colU);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\n' + COL_VERT_PARS)
      .replace('#include <beginnormal_vertex>', BEND_NORMAL).replace('#include <begin_vertex>', BEND_POS);
  };
  const mCoreMat = M({ color: new THREE.Color().setRGB(0.5, 0.48, 0.45), roughness: 1, metalness: 0 }, { key: 'core', extra: bendOnly });
  const mRebar = M({ color: new THREE.Color().setRGB(0.36, 0.2, 0.12), roughness: 0.55, metalness: 0.55 }, { key: 'rebar', extra: bendOnly });
  const mCol = M(concOpts(), {
    key: 'col', grime: BASE_TOP, conc: true,
    extra(sh) {
      Object.assign(sh.uniforms, colU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + COL_VERT_PARS + 'varying vec3 vColP;\n')
        .replace('#include <beginnormal_vertex>', BEND_NORMAL)
        .replace('#include <begin_vertex>', BEND_POS + '\nvColP = position;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + COL_FRAG_PARS)
        .replace('#include <clipping_planes_fragment>', COL_FRAG_START)
        .replace('#include <color_fragment>', COL_FRAG_COLOR)
        .replace('#include <emissivemap_fragment>', COL_FRAG_EMIS);
    },
  });
  const mColDepth = keep(new THREE.MeshDepthMaterial());
  mColDepth.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, colU);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\n' + COL_VERT_PARS).replace('#include <begin_vertex>', BEND_POS);
  };
  mColDepth.customProgramCacheKey = () => 'fx3dpr-shake-col-depth';
  // sensor LEDs on the slabs and the dome: emissive, so the bloom makes the glow
  const ledMat = () => keep(new THREE.MeshBasicMaterial({ color: C3(P.acc) }));
  const lineMat = (o) => keep(new THREE.LineBasicMaterial(Object.assign({ transparent: true, depthWrite: false }, o)));

  const concMats = [mBaseSide, mBaseTop, mStruct, mSlab, mDome, mDebris, mCol];
  // Textures arrive once per page (cached images); each mount wraps them in its own textures.
  function applyAssets(a) {
    if (!a || dead) return;
    const mk = (k, srgb) => {
      const im = a.img && a.img[k];
      if (!im) return null;
      const t = keep(new THREE.Texture(im));
      if (typeof ImageBitmap !== 'undefined' && im instanceof ImageBitmap) t.flipY = false;   // decoded pre-flipped
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = maxAniso;
      t.needsUpdate = true;
      return t;
    };
    if (!TX.done) {
      TX.done = true;
      TX.cAlb = mk('cAlb', true); TX.cNor = mk('cNor', false); TX.cOrm = mk('cOrm', false);
      TX.gAlb = mk('gAlb', true); TX.gNor = mk('gNor', false); TX.gOrm = mk('gOrm', false);
      if (TX.cAlb) {
        for (const m of concMats) {
          m.color.copy(m.userData.c0); m.roughness = m.userData.r0;
          m.map = TX.cAlb;
          if (TX.cNor) m.normalMap = TX.cNor;
          if (TX.cOrm) { m.roughnessMap = TX.cOrm; m.aoMap = TX.cOrm; m.aoMapIntensity = 0.8; }
          m.needsUpdate = true;
        }
        mCoreMat.map = TX.cAlb; mCoreMat.needsUpdate = true;
      }
      if (TX.gAlb) {
        mGround.color.copy(mGround.userData.c0); mGround.roughness = 1;
        mGround.map = TX.gAlb;
        if (TX.gNor) mGround.normalMap = TX.gNor;
        if (TX.gOrm) { mGround.roughnessMap = TX.gOrm; mGround.aoMap = TX.gOrm; }
        mGround.needsUpdate = true;
      }
    }
    if (a.hdr && !hdrData) hdrData = a.hdr;
  }
  // until (or unless) the textures arrive, plain colours still read as concrete and gravel
  for (const m of concMats) { m.color.setRGB(0.5, 0.48, 0.45); m.roughness = 0.86; }
  mGround.color.setRGB(0.3, 0.27, 0.23);

  /* geometry helpers */
  const geo = (g) => keep(g);
  // planar, world-scaled UVs on a box-like mesh (one texture tile per scene unit)
  function boxUV(g, s, ox = 0, oy = 0) {
    const p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      const nx = Math.abs(n.getX(i)), ny = Math.abs(n.getY(i));
      let u, v;
      if (ny > 0.5) { u = p.getX(i); v = p.getZ(i); } else if (nx > 0.5) { u = p.getZ(i); v = p.getY(i); } else { u = p.getX(i); v = p.getY(i); }
      uv.setXY(i, u * s + ox, v * s + oy);
    }
    uv.needsUpdate = true;
    return g;
  }
  function scaleUV(g, sx, sy, ox = 0, oy = 0) {
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * sx + ox, uv.getY(i) * sy + oy);
    uv.needsUpdate = true;
    return g;
  }
  function mergeGeos(list) {
    let nv = 0, ni = 0;
    for (const g of list) { nv += g.attributes.position.count; ni += g.index ? g.index.count : g.attributes.position.count; }
    const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), idx = new Uint32Array(ni);
    let ov = 0, oi = 0;
    for (const g of list) {
      const c = g.attributes.position.count;
      pos.set(g.attributes.position.array, ov * 3); nor.set(g.attributes.normal.array, ov * 3); uv.set(g.attributes.uv.array, ov * 2);
      if (g.index) { const a = g.index.array; for (let i = 0; i < a.length; i++) idx[oi + i] = a[i] + ov; oi += a.length; }
      else { for (let i = 0; i < c; i++) idx[oi + i] = ov + i; oi += c; }
      ov += c;
      g.dispose();
    }
    const m = new THREE.BufferGeometry();
    m.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    m.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    m.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    m.setIndex(new THREE.BufferAttribute(idx, 1));
    return m;
  }
  const box = (w, h, d, mat, x, y, z, parent, opt = {}) => {
    const g = new THREE.BoxGeometry(w, h, d);
    boxUV(g, TPU, x * 0.37 + y * 0.11 + 0.3, z * 0.23 + y * 0.53 + 0.1);
    const m = new THREE.Mesh(geo(g), mat);
    m.position.set(x, y, z);
    m.castShadow = opt.cast !== false; m.receiveShadow = opt.receive !== false;
    parent.add(m);
    return m;
  };

  /* fixed ground: site gravel to the horizon */
  {
    const S = 180, TILE = 1.5;
    const g = new THREE.PlaneGeometry(S, S, 1, 1);
    scaleUV(g, S / TILE, S / TILE);
    const fl = new THREE.Mesh(geo(g), mGround);
    fl.rotation.x = -Math.PI / 2; fl.position.set(0, 0, -20);
    fl.receiveShadow = true;
    scene.add(fl);
  }
  // stones on the site: scale and contact cues
  const mStone = M({ color: new THREE.Color().setRGB(0.4, 0.37, 0.33), roughness: 0.92, metalness: 0 }, { key: 'stone' });
  {
    const g = new THREE.IcosahedronGeometry(1, 0);
    const p = g.attributes.position, r0 = mulberry32(9), seen = new Map();
    for (let i = 0; i < p.count; i++) {
      const k = p.getX(i).toFixed(3) + p.getY(i).toFixed(3) + p.getZ(i).toFixed(3);
      if (!seen.has(k)) seen.set(k, 0.7 + 0.45 * r0());
      p.setXYZ(i, p.getX(i) * seen.get(k), p.getY(i) * seen.get(k) * 0.7, p.getZ(i) * seen.get(k));
    }
    g.computeVertexNormals();
    const N = HI ? 140 : 70, stones = new THREE.InstancedMesh(geo(g), mStone, N), o = new THREE.Object3D(), r = mulberry32(31);
    for (let i = 0; i < N; i++) {
      let x, z;
      do { x = (r() - 0.5) * 20; z = -9 + r() * 15; } while (Math.abs(x) < BASE_W / 2 + 0.7 && Math.abs(z) < BASE_D / 2 + 0.9);
      const sc = 0.012 + 0.05 * Math.pow(r(), 2.2);
      o.position.set(x, sc * 0.25, z); o.rotation.set(r() * 0.6, r() * TAU, r() * 0.6); o.scale.set(sc * (0.8 + 0.5 * r()), sc, sc * (0.8 + 0.5 * r()));
      o.updateMatrix(); stones.setMatrixAt(i, o.matrix);
      const t = 0.75 + 0.4 * r(); stones.setColorAt(i, new THREE.Color().setRGB(t, t * (0.96 + 0.06 * r()), t * (0.9 + 0.1 * r())));
    }
    stones.castShadow = true; stones.receiveShadow = true;
    scene.add(stones);
  }
  // input-motion arrow on the fixed ground: direction and size follow the base acceleration
  const arrowMat = keep(new THREE.MeshBasicMaterial({ color: C3(P.acc), transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  const arrow = new THREE.Mesh(geo((() => {
    const s = new THREE.Shape();
    s.moveTo(-0.5, -0.018); s.lineTo(0.34, -0.018); s.lineTo(0.34, -0.06); s.lineTo(0.5, 0);
    s.lineTo(0.34, 0.06); s.lineTo(0.34, 0.018); s.lineTo(-0.5, 0.018); s.closePath();
    const sg = new THREE.ShapeGeometry(s); sg.rotateX(-Math.PI / 2); return sg;
  })()), arrowMat);
  arrow.position.set(0, 0.004, BASE_D / 2 + 0.42); arrow.renderOrder = 2;
  scene.add(arrow);

  /* moving foundation block, carrying both structures */
  const base = new THREE.Group();
  scene.add(base);
  {
    const g = new THREE.BoxGeometry(BASE_W, BASE_T, BASE_D);
    boxUV(g, TPU, 0.21, 0.07);
    const blk = new THREE.Mesh(geo(g), [mBaseSide, mBaseSide, mBaseTop, mBaseTop, mBaseSide, mBaseSide]);
    blk.position.y = BASE_T / 2; blk.castShadow = true; blk.receiveShadow = true;
    base.add(blk);
  }
  const outlineMat = lineMat({ color: C3(P.acc), opacity: 0, fog: false });
  {
    const hw = BASE_W / 2 + 0.004, hd = BASE_D / 2 + 0.004, y = BASE_TOP + 0.004;
    const g = geo(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-hw, y, -hd), new THREE.Vector3(hw, y, -hd), new THREE.Vector3(hw, y, hd),
      new THREE.Vector3(-hw, y, hd), new THREE.Vector3(-hw, y, -hd),
      new THREE.Vector3(-hw, 0.004, hd), new THREE.Vector3(hw, 0.004, hd), new THREE.Vector3(hw, y, hd),
    ]));
    base.add(new THREE.Line(g, outlineMat));
  }

  /* containment: a stiff shell, leaning by its small relative drift */
  const CT = { x: -1.0, z: 0.05, R: 0.5, Hc: 1.0, hb: 0.07, Rb: 0.6 };
  CT.top = CT.hb + CT.Hc + CT.R;
  const cont = new THREE.Group();
  cont.matrixAutoUpdate = false;
  base.add(cont);
  const leds = [];
  const led = (x, y, z, parent) => {
    const m = new THREE.Mesh(geo(new THREE.SphereGeometry(0.016, 12, 8)), ledMat());
    m.position.set(x, y, z); parent.add(m);
    const h = new THREE.Mesh(geo(new THREE.BoxGeometry(0.05, 0.022, 0.05)), mSteel);
    h.position.set(x, y - 0.01, z); h.castShadow = true; parent.add(h);
    leds.push(m);
    return m;
  };
  {
    const bg = scaleUV(new THREE.CylinderGeometry(CT.Rb, CT.Rb, CT.hb, 64), 4 * TPU, CT.hb * TPU, 0.3, 0.2);
    const bm = new THREE.Mesh(geo(bg), mStruct);
    bm.position.y = CT.hb / 2; bm.castShadow = bm.receiveShadow = true; cont.add(bm);
    const wg = scaleUV(new THREE.CylinderGeometry(CT.R, CT.R, CT.Hc, 96, 1, true), 3 * TPU, CT.Hc * TPU, 0.13, (CT.hb + 0.25) * TPU);
    const wall = new THREE.Mesh(geo(wg), mStruct);
    wall.position.y = CT.hb + CT.Hc / 2; wall.castShadow = wall.receiveShadow = true; cont.add(wall);
    // dome: the wall's boards run on up to the crown
    const dg = new THREE.SphereGeometry(CT.R, 96, 28, 0, TAU, 0, Math.PI / 2);
    { const uv = dg.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 3 * TPU + 0.13, (CT.hb + 0.25 + CT.Hc + (1 - uv.getY(i)) * Math.PI * CT.R / 2) * TPU); }
    const dome = new THREE.Mesh(geo(dg), mDome);
    dome.position.y = CT.hb + CT.Hc; dome.castShadow = dome.receiveShadow = true; cont.add(dome);
    const rg = scaleUV(new THREE.TorusGeometry(CT.R + 0.008, 0.024, 10, 96), 3 * TPU, 0.15 * TPU);
    const ring = new THREE.Mesh(geo(rg), mStruct);
    ring.rotation.x = Math.PI / 2; ring.position.y = CT.hb + CT.Hc; ring.castShadow = true; ring.receiveShadow = true; cont.add(ring);
    for (let i = 0; i < 3; i++) {
      const ph = 1.05 + i * TAU / 3;
      const b = box(0.08, CT.Hc, 0.045, mStruct, 0, 0, 0, cont);
      b.position.set((CT.R + 0.012) * Math.sin(ph), CT.hb + CT.Hc / 2, (CT.R + 0.012) * Math.cos(ph));
      b.rotation.y = ph;
    }
    const hg = new THREE.Group();
    hg.rotation.y = -0.12; hg.position.y = CT.hb + 0.27;
    const collar = new THREE.Mesh(geo(scaleUV(new THREE.CylinderGeometry(0.092, 0.092, 0.04, 32), 0.6, 0.1)), mStruct);
    collar.rotation.x = Math.PI / 2; collar.position.z = CT.R + 0.005; collar.castShadow = true; hg.add(collar);
    const door = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.068, 0.068, 0.012, 32)), mSteel);
    door.rotation.x = Math.PI / 2; door.position.z = CT.R + 0.028; hg.add(door);
    cont.add(hg);
  }
  led(0, CT.top + 0.012, 0, cont);

  await Y();
  /* three-storey frame */
  const FR = { x: 0.95, bay: 1.1, dep: 0.76, col: 0.085, foot: 0.08, slabT: 0.065 };
  const frame = new THREE.Group();
  frame.position.set(FR.x, BASE_TOP, 0);
  base.add(frame);
  box(FR.bay + 0.32, FR.foot, FR.dep + 0.26, mStruct, 0, FR.foot / 2, 0, frame);
  const colGeo = new THREE.BoxGeometry(FR.col, 3 * HS, FR.col, 1, 48, 1);
  colGeo.translate(0, 1.5 * HS, 0);
  const COL_XZ = [];
  for (const x of [-FR.bay / 2, FR.bay / 2]) for (const z of [-FR.dep / 2, FR.dep / 2]) COL_XZ.push([x, z]);
  COL_XZ.forEach(([x, z], i) => {
    const g = i ? colGeo.clone() : colGeo;
    boxUV(g, TPU, i * 0.29, i * 0.17);
    const c = new THREE.Mesh(geo(g), mCol);
    c.position.set(x, FR.foot, z);
    c.castShadow = true; c.receiveShadow = true; c.frustumCulled = false;
    c.customDepthMaterial = mColDepth;
    frame.add(c);
  });
  // inside the columns: a core and the reinforcement cage, seen only where the cover spalls
  {
    const cores = [], bars = [];
    const cw = FR.col * 0.62, cover = 0.013, bw = 0.0075, tie = 0.004;
    for (const [x, z] of COL_XZ) {
      const cg = new THREE.BoxGeometry(cw, 3 * HS, cw, 1, 48, 1);
      cg.translate(x, 1.5 * HS, z); cores.push(cg);
      const e = FR.col / 2 - cover;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const bg = new THREE.BoxGeometry(bw, 3 * HS, bw, 1, 48, 1);
        bg.translate(x + sx * e, 1.5 * HS, z + sz * e); bars.push(bg);
      }
      // closed ties, closely spaced in the end zones of each storey
      for (let s = 0; s < 3; s++) for (const end of [0, 1]) for (let k = 0; k < 4; k++) {
        const yy = s * HS + (end ? HS - 0.012 - k * 0.019 : 0.012 + k * 0.019);
        for (const [w, d, ox, oz] of [[2 * e + bw, tie, 0, e], [2 * e + bw, tie, 0, -e], [tie, 2 * e + bw, e, 0], [tie, 2 * e + bw, -e, 0]]) {
          const tg = new THREE.BoxGeometry(w, tie, d);
          tg.translate(x + ox, yy, z + oz); bars.push(tg);
        }
      }
    }
    const core = new THREE.Mesh(geo(boxUV(mergeGeos(cores), 1.3 * TPU)), mCoreMat);
    core.position.y = FR.foot; core.frustumCulled = false; core.receiveShadow = true;
    frame.add(core);
    const cage = new THREE.Mesh(geo(mergeGeos(bars)), mRebar);
    cage.position.y = FR.foot; cage.frustumCulled = false; cage.receiveShadow = true;
    frame.add(cage);
  }
  const slabs = [];
  for (let i = 1; i <= 3; i++) {
    const s = new THREE.Group();
    s.position.set(0, FR.foot + i * HS, 0);
    frame.add(s);
    box(FR.bay + 0.26, FR.slabT, FR.dep + 0.24, mSlab, 0, 0, 0, s);
    const bh = 0.075, by = -FR.slabT / 2 - bh / 2;
    for (const z of [-FR.dep / 2, FR.dep / 2]) box(FR.bay, bh, FR.col * 0.95, mSlab, 0, by, z, s);
    for (const x of [-FR.bay / 2, FR.bay / 2]) box(FR.col * 0.95, bh, FR.dep, mSlab, x, by, 0, s);
    slabs.push(s);
    led(0.14, FR.slabT / 2 + 0.024, 0.3, s);
  }
  // undeformed shape, dashed, shown over the model while it deforms
  const ghostMat = keep(new THREE.LineDashedMaterial({ color: new THREE.Color().setRGB(1.6, 1.6, 1.6), dashSize: 0.045, gapSize: 0.035, transparent: true, opacity: 0, depthTest: false, depthWrite: false, fog: false }));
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

  await Y();
  /* debris: chunks of spalled cover (base-local coordinates) */
  const debGeo = (() => {
    const g = new THREE.IcosahedronGeometry(1, 0);
    const p = g.attributes.position, r = mulberry32(5);
    const seen = new Map();
    for (let i = 0; i < p.count; i++) {
      const k = p.getX(i).toFixed(3) + p.getY(i).toFixed(3) + p.getZ(i).toFixed(3);
      if (!seen.has(k)) seen.set(k, [0.65 + 0.5 * r(), 0.55 + 0.4 * r(), 0.7 + 0.5 * r()]);
      const f = seen.get(k);
      p.setXYZ(i, p.getX(i) * f[0], p.getY(i) * f[1], p.getZ(i) * f[2]);
    }
    g.computeVertexNormals();
    return g;
  })();
  const debMesh = new THREE.InstancedMesh(geo(debGeo), mDebris, DEB_MAX);
  debMesh.count = 0; debMesh.castShadow = true; debMesh.receiveShadow = true; debMesh.frustumCulled = false;
  base.add(debMesh);
  const DB = {
    n: 0, p: new Float32Array(DEB_MAX * 3), v: new Float32Array(DEB_MAX * 3), r: new Float32Array(DEB_MAX * 3),
    w: new Float32Array(DEB_MAX * 3), s: new Float32Array(DEB_MAX), st: new Int8Array(DEB_MAX), k: new Int8Array(DEB_MAX),
    gx: new Float32Array(DEB_MAX), moving: 0,
  };
  const dLast = new Float64Array(3);
  let rnd = mulberry32(20261224);          // reseeded by resetSim(), so a replay draws the same dust

  /* dust (world coordinates), drawn in its own half-resolution pass with soft depth */
  const DU = {
    n: 0, p: new Float32Array(DUST_MAX * 3), v: new Float32Array(DUST_MAX * 3), age: new Float32Array(DUST_MAX),
    life: new Float32Array(DUST_MAX), s0: new Float32Array(DUST_MAX), s1: new Float32Array(DUST_MAX),
    rot: new Float32Array(DUST_MAX), rv: new Float32Array(DUST_MAX), a: new Float32Array(DUST_MAX),
    c: new Float32Array(DUST_MAX * 3), cell: new Float32Array(DUST_MAX), acc: 0,
  };
  const dustGeo = keep(new THREE.InstancedBufferGeometry());
  dustGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  dustGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  dustGeo.setIndex([0, 1, 2, 0, 2, 3]);
  const iPos = new THREE.InstancedBufferAttribute(new Float32Array(DUST_MAX * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const iDat = new THREE.InstancedBufferAttribute(new Float32Array(DUST_MAX * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const iCol = new THREE.InstancedBufferAttribute(new Float32Array(DUST_MAX * 3), 3).setUsage(THREE.DynamicDrawUsage);
  dustGeo.setAttribute('iPos', iPos); dustGeo.setAttribute('iData', iDat); dustGeo.setAttribute('iCol', iCol);
  dustGeo.instanceCount = 0;
  const dustU = {
    tPuff: { value: puffTex }, tDepth: { value: null }, uRes: { value: new THREE.Vector2(1, 1) },
    uNear: { value: camera.near }, uFar: { value: camera.far }, uSunDir: { value: sunDir }, uSunCol: { value: SUN_COL.clone().multiplyScalar(SUN_I * 0.6) },
    uAmb: { value: new THREE.Color().setRGB(0.42, 0.45, 0.5) }, uCamPos: { value: new THREE.Vector3() }, uSoft: { value: 0.35 },
    uHaze: { value: HAZE }, uFog: { value: FOG_D },
  };
  const dustMat = keep(new THREE.ShaderMaterial({
    uniforms: dustU, transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    vertexShader: `
      attribute vec3 iPos; attribute vec4 iData; attribute vec3 iCol;
      varying vec2 vUv; varying float vA; varying float vZ; varying vec3 vCol; varying vec3 vWP;
      void main() {
        vec4 mv = viewMatrix * vec4(iPos, 1.0);
        float c = cos(iData.z), s = sin(iData.z);
        vec2 q = vec2(c * position.x - s * position.y, s * position.x + c * position.y);
        mv.xy += q * iData.x;
        vZ = -mv.z;
        vUv = (uv + vec2(mod(iData.w, 2.0), floor(iData.w * 0.5))) * 0.5;
        vA = iData.y; vCol = iCol; vWP = iPos;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform sampler2D tPuff; uniform sampler2D tDepth; uniform vec2 uRes; uniform float uNear; uniform float uFar;
      uniform vec3 uSunDir; uniform vec3 uSunCol; uniform vec3 uAmb; uniform vec3 uCamPos; uniform float uSoft;
      uniform vec3 uHaze; uniform float uFog;
      varying vec2 vUv; varying float vA; varying float vZ; varying vec3 vCol; varying vec3 vWP;
      void main() {
        float m = texture2D(tPuff, vUv).r;
        float a = m * vA;
        if (a < 0.002) discard;
        float d = texture2D(tDepth, (floor(gl_FragCoord.xy) + 0.25) / uRes).r;   // a depth texel's centre (half-res pass)
        float sz = uNear * uFar / (uFar - d * (uFar - uNear));
        a *= clamp((sz - vZ) / uSoft, 0.0, 1.0);
        vec3 V = normalize(vWP - uCamPos);
        float mu = dot(V, uSunDir), g = 0.55;
        float ph = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5);
        vec3 L = vCol * (uAmb * (0.7 + 0.3 * m) + uSunCol * (0.32 + 0.22 * ph) * (0.45 + 0.55 * m));
        float f = 1.0 - exp(-pow(uFog * vZ, 2.0));
        L = mix(L, uHaze, f);
        gl_FragColor = vec4(L * a, a);
      }`,
  }));
  const dustMesh = new THREE.Mesh(dustGeo, dustMat);
  dustMesh.frustumCulled = false;
  const dustScene = new THREE.Scene();
  dustScene.add(dustMesh);

  // static bounds of the model, for framing the camera
  const BOUNDS = [];
  for (const x of [-BASE_W / 2, BASE_W / 2]) for (const y of [0, 1.9]) for (const z of [-BASE_D / 2, BASE_D / 2 + 0.3]) BOUNDS.push(new THREE.Vector3(x, y, z));

  await Y();
  /* post-processing chain ─────────────────────────── */
  const FS_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const fsGeo = keep(new THREE.BufferGeometry());
  fsGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  fsGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  const fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const fsMesh = new THREE.Mesh(fsGeo);
  fsMesh.frustumCulled = false;
  const fsScene = new THREE.Scene();
  fsScene.add(fsMesh);
  const SM = (o) => keep(new THREE.ShaderMaterial(Object.assign({ vertexShader: FS_VERT, depthTest: false, depthWrite: false }, o)));
  const AO_N = HI ? 12 : 8;
  // Scalable ambient obscurance (McGuire et al. 2012) from the resolved depth, at half resolution.
  const mAO = SM({
    defines: { NS: AO_N },
    uniforms: {
      tDepth: { value: null }, uProjInv: { value: new THREE.Matrix4() }, uPS: { value: new THREE.Vector2() },
      uTexel: { value: new THREE.Vector2() }, uFull: { value: new THREE.Vector2(1, 1) },
      uRadius: { value: 0.26 }, uInt: { value: 0.9 }, uBias: { value: 0.004 },
    },
    fragmentShader: `
      uniform sampler2D tDepth; uniform mat4 uProjInv; uniform vec2 uPS; uniform vec2 uTexel; uniform vec2 uFull;
      uniform float uRadius; uniform float uInt; uniform float uBias;
      varying vec2 vUv;
      vec3 vpos(vec2 uv) {
        uv = (floor(uv * uFull) + 0.5) / uFull;          // a depth texel's centre, so depth and position agree
        float d = texture2D(tDepth, uv).r;
        vec4 p = uProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
        return p.xyz / p.w;
      }
      float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      void main() {
        // This pass is half resolution: vUv sits exactly on the edge between two depth texels, where
        // the snap above can flip with rounding from row to row (horizontal stripes on the ground at
        // some canvas sizes). Take the depth texel from the integer pixel instead, and offset from it.
        vec2 uv0 = (floor(gl_FragCoord.xy) * 2.0 + 0.5) / uFull;
        float d0 = texture2D(tDepth, uv0).r;
        if (d0 >= 0.99999) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
        vec3 P = vpos(uv0);
        vec3 pr = vpos(uv0 + vec2(uTexel.x, 0.0)), pl = vpos(uv0 - vec2(uTexel.x, 0.0));
        vec3 pu = vpos(uv0 + vec2(0.0, uTexel.y)), pd = vpos(uv0 - vec2(0.0, uTexel.y));
        vec3 dx = abs(pr.z - P.z) < abs(P.z - pl.z) ? pr - P : P - pl;
        vec3 dy = abs(pu.z - P.z) < abs(P.z - pd.z) ? pu - P : P - pd;
        vec3 N = normalize(cross(dx, dy));
        float r2 = uRadius * uRadius;
        vec2 rUv = uPS * uRadius / -P.z;
        float ang = ign(gl_FragCoord.xy) * 6.2831853;
        float sum = 0.0;
        for (int i = 0; i < NS; i++) {
          float t = (float(i) + 0.5) / float(NS);
          float a = ang + float(i) * 2.399963;
          vec3 Q = vpos(uv0 + vec2(cos(a), sin(a)) * t * rUv);
          vec3 v = Q - P;
          float vv = dot(v, v), vn = dot(v, N);
          float f = max(r2 - vv, 0.0);
          sum += f * f * f * max((vn - uBias) / (vv + 0.002 * r2 + 1e-5), 0.0);
        }
        float ao = max(0.0, 1.0 - sum * uInt * 5.0 / (r2 * r2 * r2 * float(NS)));
        gl_FragColor = vec4(ao, -P.z, 0.0, 1.0);
      }`,
  });
  const mAOBlur = SM({
    uniforms: { tAO: { value: null }, uTexel: { value: new THREE.Vector2() } },
    fragmentShader: `
      uniform sampler2D tAO; uniform vec2 uTexel; varying vec2 vUv;
      void main() {
        vec2 c = texture2D(tAO, vUv).rg;
        float s = 0.0, w = 0.0;
        for (int y = -2; y < 2; y++) for (int x = -2; x < 2; x++) {
          vec2 t = texture2D(tAO, vUv + vec2(float(x), float(y)) * uTexel).rg;
          float k = max(0.0, 1.0 - abs(t.g - c.g) / (0.03 * c.g + 0.02));
          s += t.r * k; w += k;
        }
        gl_FragColor = vec4(s / max(w, 1e-4), c.g, 0.0, 1.0);
      }`,
  });
  const mBloomPre = SM({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThr: { value: 0.9 }, uKnee: { value: 0.5 } },
    fragmentShader: `
      uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThr; uniform float uKnee; varying vec2 vUv;
      float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      void main() {
        vec3 a = texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb, b = texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb;
        vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb, d = texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
        float wa = 1.0 / (1.0 + lum(a)), wb = 1.0 / (1.0 + lum(b)), wc = 1.0 / (1.0 + lum(c)), wd = 1.0 / (1.0 + lum(d));
        vec3 col = (a * wa + b * wb + c * wc + d * wd) / (wa + wb + wc + wd);
        float br = max(col.r, max(col.g, col.b));
        float soft = clamp(br - uThr + uKnee, 0.0, 2.0 * uKnee); soft = soft * soft / (4.0 * uKnee + 1e-5);
        col *= max(soft, br - uThr) / max(br, 1e-5);
        gl_FragColor = vec4(min(col, vec3(40.0)), 1.0);
      }`,
  });
  const mBloomDown = SM({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } },
    fragmentShader: `
      uniform sampler2D tSrc; uniform vec2 uTexel; varying vec2 vUv;
      void main() {
        vec2 h = uTexel * 0.5;
        vec3 s = texture2D(tSrc, vUv).rgb * 4.0;
        s += texture2D(tSrc, vUv - h).rgb + texture2D(tSrc, vUv + h).rgb;
        s += texture2D(tSrc, vUv + vec2(h.x, -h.y)).rgb + texture2D(tSrc, vUv - vec2(h.x, -h.y)).rgb;
        gl_FragColor = vec4(s * 0.125, 1.0);
      }`,
  });
  const mBloomUp = SM({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uW: { value: 1 } },
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
    fragmentShader: `
      uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uW; varying vec2 vUv;
      void main() {
        vec2 h = uTexel * 0.5;
        vec3 s = texture2D(tSrc, vUv + vec2(-h.x * 2.0, 0.0)).rgb + texture2D(tSrc, vUv + vec2(h.x * 2.0, 0.0)).rgb;
        s += texture2D(tSrc, vUv + vec2(0.0, h.y * 2.0)).rgb + texture2D(tSrc, vUv + vec2(0.0, -h.y * 2.0)).rgb;
        s += (texture2D(tSrc, vUv + vec2(-h.x, h.y)).rgb + texture2D(tSrc, vUv + vec2(h.x, h.y)).rgb +
              texture2D(tSrc, vUv + vec2(h.x, -h.y)).rgb + texture2D(tSrc, vUv + vec2(-h.x, -h.y)).rgb) * 2.0;
        gl_FragColor = vec4(s / 12.0 * uW, 1.0);
      }`,
  });
  // Final: AO, dust, bloom, a short velocity blur on the swaying model, AgX, look, vignette, grain.
  const compU = {
    tColor: { value: null }, tAO: { value: null }, tBloom: { value: null }, tDust: { value: null }, tDepth: { value: null },
    uAO: { value: 0.85 }, uBloom: { value: 0.2 }, uDust: { value: 0 }, uExposure: { value: 0.95 },
    uPow: { value: 1.35 }, uSat: { value: 1.16 }, uVig: { value: 0.32 }, uCA: { value: HI ? 0.0022 : 0 },
    uGrain: { value: CAP ? 0 : 0.03 }, uSeed: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) },
    uMB: { value: 0 }, uInvVP: { value: new THREE.Matrix4() }, uVP: { value: new THREE.Matrix4() },
    uBaseX: { value: 0 }, uBaseV: { value: 0 }, uStV: { value: new THREE.Vector3() },
    uContV: { value: 0 }, uShutter: { value: 1 / 90 },
  };
  const mComp = SM({
    defines: { MB: HI ? 1 : 0 },
    uniforms: compU,
    fragmentShader: `
      uniform sampler2D tColor; uniform sampler2D tAO; uniform sampler2D tBloom; uniform sampler2D tDust; uniform sampler2D tDepth;
      uniform float uAO; uniform float uBloom; uniform float uDust; uniform float uExposure;
      uniform float uPow; uniform float uSat; uniform float uVig; uniform float uCA; uniform float uGrain; uniform float uSeed;
      uniform vec2 uRes;
      uniform float uMB; uniform mat4 uInvVP; uniform mat4 uVP; uniform float uBaseX; uniform float uBaseV;
      uniform vec3 uStV; uniform float uContV; uniform float uShutter;
      varying vec2 vUv;
      // The card's scrim, which keeps the hint, seismogram and controls legible over the bright scene:
      // CSS linear-gradient(180deg, rgba(5,12,20,.62) 0, .28 22%, 0 36%, 0 74%, .5 100%), blended in
      // display space as CSS does. Drawn here rather than as a div over the canvas, so the pre-rendered
      // video carries it under the seismogram exactly as the live card does.
      float scrim(float t) {
        return t < 0.22 ? mix(0.62, 0.28, t / 0.22) : t < 0.36 ? mix(0.28, 0.0, (t - 0.22) / 0.14) : t < 0.74 ? 0.0 : mix(0.0, 0.5, (t - 0.74) / 0.26);
      }
      const mat3 R2020_TO_SRGB = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
      const mat3 SRGB_TO_R2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
      vec3 agxContrast(vec3 x) {
        vec3 x2 = x * x, x4 = x2 * x2;
        return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
      }
      vec3 agx(vec3 c) {
        const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995),
          vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
        const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
          vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
        c = inset * (SRGB_TO_R2020 * c);
        c = clamp((log2(max(c, 1e-10)) + 12.47393) / 16.5, 0.0, 1.0);
        c = agxContrast(c);
        c = pow(max(c, 0.0), vec3(uPow));                       // punchy look
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = l + uSat * (c - l);
        c = outset * c;
        c = pow(max(c, 0.0), vec3(2.2));
        return clamp(R2020_TO_SRGB * c, 0.0, 1.0);
      }
      float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
      vec3 scene(vec2 uv, vec2 ca) {
        return vec3(texture2D(tColor, uv - ca).r, texture2D(tColor, uv).g, texture2D(tColor, uv + ca).b);
      }
      void main() {
        vec2 uv = vUv, dc = uv - 0.5;
        vec2 ca = dc * dot(dc, dc) * uCA;
        vec3 col = scene(uv, ca);
        #if MB
        if (uMB > 0.5) {
          // velocity of the drawn point, rebuilt from depth: the base slides, the frame sways by storey
          float d = texture2D(tDepth, uv).r;
          if (d < 0.9999) {
            vec4 w = uInvVP * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0); w /= w.w;
            vec3 lp = w.xyz - vec3(uBaseX, 0.0, 0.0);
            float vx = 0.0;
            if (w.y > 0.003 && abs(lp.x) < 2.2 && abs(lp.z) < 1.2) {
              vx = uBaseV;
              float hy = w.y - 0.32;
              if (abs(lp.x - 0.95) < 0.72 && abs(lp.z) < 0.52 && hy > 0.0) {
                float st = clamp(hy / 0.5, 0.0, 2.999), fi = floor(st), s = st - fi;
                float va = fi < 0.5 ? 0.0 : (fi < 1.5 ? uStV.x : uStV.y);
                float vb = fi < 0.5 ? uStV.x : (fi < 1.5 ? uStV.y : uStV.z);
                vx += va + (vb - va) * s * s * (3.0 - 2.0 * s);
              } else if (length(lp.xz - vec2(-1.0, 0.05)) < 0.62) {
                vx += uContV * clamp((w.y - 0.24) / 1.57, 0.0, 1.0);
              }
            }
            vec4 a = uVP * vec4(w.xyz, 1.0), b = uVP * vec4(w.xyz + vec3(vx * uShutter, 0.0, 0.0), 1.0);
            vec2 vel = (b.xy / b.w - a.xy / a.w) * 0.5;
            float len = length(vel * uRes);
            if (len > 0.75) {
              vel *= min(1.0, 18.0 / len);
              vec3 acc = col;
              for (int i = 1; i <= 6; i++) {
                float t = float(i) / 6.0 - 0.5;
                acc += scene(uv + vel * t, ca);
              }
              col = acc / 7.0;
            }
          }
        }
        #endif
        col *= mix(1.0, texture2D(tAO, uv).r, uAO);
        vec4 du = texture2D(tDust, uv);
        col = col * (1.0 - du.a * uDust) + du.rgb * uDust;
        col += texture2D(tBloom, uv).rgb * uBloom;
        col = agx(col * uExposure);
        float lg = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col *= mix(vec3(0.95, 1.0, 1.06), vec3(1.04, 1.0, 0.95), smoothstep(0.05, 0.6, lg));   // cool shade, warm light
        vec2 vq = dc * vec2(uRes.x / uRes.y, 1.0);
        col *= 1.0 - uVig * smoothstep(0.35, 1.05, length(vq) * 1.25);
        col = mix(col * 12.92, 1.055 * pow(col, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, col));
        float n = hash12(gl_FragCoord.xy + uSeed * 61.7) + hash12(gl_FragCoord.yx * 1.37 + uSeed * 13.1) - 1.0;
        float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col += n * uGrain * (1.0 - 0.7 * l);
        col = mix(col, vec3(5.0, 12.0, 20.0) / 255.0, scrim(1.0 - vUv.y));
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const PP = { main: null, ao: null, aoB: null, dust: null, ldr: null, bloom: [], w: 0, h: 0 };
  const BLOOM_LV = HI ? 5 : 4;
  function disposeTargets() {
    for (const k of ['main', 'ao', 'aoB', 'dust', 'ldr']) if (PP[k]) { if (PP[k].depthTexture) PP[k].depthTexture.dispose(); PP[k].dispose(); PP[k] = null; }
    PP.bloom.forEach((t) => t.dispose()); PP.bloom = [];
    PP.w = PP.h = 0;
  }
  function makeTargets(w, h) {
    disposeTargets();
    if (direct) return;
    const HF = THREE.HalfFloatType;
    const dt = new THREE.DepthTexture(w, h);
    dt.type = THREE.UnsignedIntType;
    // Not multisampled: a multisampled depth resolve comes back empty on some drivers (ANGLE/Metal),
    // and the obscurance, soft dust and motion blur all need depth. Edges get SMAA after tone mapping.
    PP.main = new THREE.WebGLRenderTarget(w, h, { type: HF, samples: 0, depthBuffer: true, depthTexture: dt, stencilBuffer: false });
    PP.main.texture.minFilter = PP.main.texture.magFilter = THREE.LinearFilter;
    if (!smaa && ASSETS && ASSETS.SMAAPass) { try { smaa = new ASSETS.SMAAPass(); smaa.renderToScreen = true; smaa.clear = true; } catch (e) { smaa = null; } }
    if (smaa) {
      PP.ldr = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: false, stencilBuffer: false });
      PP.ldr.texture.minFilter = PP.ldr.texture.magFilter = THREE.LinearFilter;
      PP.ldr.texture.generateMipmaps = false;
      smaa.setSize(w, h);
    }
    const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
    const rt = (a, b, filt) => {
      const t = new THREE.WebGLRenderTarget(a, b, { type: HF, depthBuffer: false, stencilBuffer: false });
      t.texture.minFilter = t.texture.magFilter = filt || THREE.LinearFilter;
      t.texture.generateMipmaps = false;
      return t;
    };
    PP.ao = rt(hw, hh, THREE.NearestFilter);
    PP.aoB = rt(hw, hh);
    PP.dust = rt(hw, hh);
    let bw = hw, bh = hh;
    for (let i = 0; i < BLOOM_LV; i++) { PP.bloom.push(rt(bw, bh)); bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1); }
    PP.w = w; PP.h = h;
  }
  function pass(mat, target) {
    fsMesh.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(fsScene, fsCam);
  }
  const vpM = new THREE.Matrix4();
  let frameSeed = 0;
  function renderFrame() {
    if (direct) {
      renderer.setRenderTarget(null);
      renderer.setClearColor(HAZE, 1); renderer.clear();
      renderer.render(scene, camera);
      return;
    }
    renderer.setRenderTarget(PP.main);
    renderer.setClearColor(HAZE, 1);
    renderer.clear();
    renderer.render(scene, camera);
    const dTex = PP.main.depthTexture;
    // ambient obscurance (left out on the cheapest live setting, see stepDown())
    compU.uAO.value = aqCheap ? 0 : 0.85;
    if (!aqCheap) {
    mAO.uniforms.tDepth.value = dTex;
    mAO.uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
    mAO.uniforms.uPS.value.set(camera.projectionMatrix.elements[0] * 0.5, camera.projectionMatrix.elements[5] * 0.5);
    mAO.uniforms.uTexel.value.set(2 / PP.w, 2 / PP.h);
    mAO.uniforms.uFull.value.set(PP.w, PP.h);
    pass(mAO, PP.ao);
    mAOBlur.uniforms.tAO.value = PP.ao.texture;
    mAOBlur.uniforms.uTexel.value.set(1 / PP.ao.width, 1 / PP.ao.height);
    pass(mAOBlur, PP.aoB);
    }
    // dust
    const hasDust = DU.n > 0;
    if (hasDust) {
      dustU.tDepth.value = dTex;
      dustU.uRes.value.set(PP.dust.width, PP.dust.height);
      dustU.uCamPos.value.copy(camera.position);
      renderer.setRenderTarget(PP.dust);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(dustScene, camera);
    }
    // bloom: threshold + half-res prefilter, dual-filter down and up
    mBloomPre.uniforms.tSrc.value = PP.main.texture;
    mBloomPre.uniforms.uTexel.value.set(1 / PP.w, 1 / PP.h);
    pass(mBloomPre, PP.bloom[0]);
    for (let i = 1; i < PP.bloom.length; i++) {
      mBloomDown.uniforms.tSrc.value = PP.bloom[i - 1].texture;
      mBloomDown.uniforms.uTexel.value.set(1 / PP.bloom[i - 1].width, 1 / PP.bloom[i - 1].height);
      pass(mBloomDown, PP.bloom[i]);
    }
    for (let i = PP.bloom.length - 2; i >= 0; i--) {
      mBloomUp.uniforms.tSrc.value = PP.bloom[i + 1].texture;
      mBloomUp.uniforms.uTexel.value.set(1 / PP.bloom[i + 1].width, 1 / PP.bloom[i + 1].height);
      mBloomUp.uniforms.uW.value = 0.85;
      pass(mBloomUp, PP.bloom[i]);
    }
    // composite to the canvas
    compU.tColor.value = PP.main.texture; compU.tAO.value = PP.aoB.texture; compU.tBloom.value = PP.bloom[0].texture;
    compU.tDust.value = PP.dust.texture; compU.tDepth.value = dTex; compU.uDust.value = hasDust ? 1 : 0;
    compU.uRes.value.set(PP.w, PP.h);
    compU.uSeed.value = rm ? 0 : (frameSeed = (frameSeed + 1) % 997);
    vpM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    compU.uVP.value.copy(vpM); compU.uInvVP.value.copy(vpM).invert();
    if (smaa && PP.ldr && !aqCheap) {
      pass(mComp, PP.ldr);
      renderer.setClearColor(0x000000, 0);
      smaa.render(renderer, null, PP.ldr);
    } else pass(mComp, null);
  }

  await Y();
  /* simulation state */
  const F = makeFrame(), CNT = { u: 0, v: 0, a: 0 }, TB = { xg: 0, vg: 0, ag: 0 };
  let rec = null, playing = false, recT = 0, recGain = 0, recPag = 1, recGentle = false, fadeOut = false, fadeMul = 1, playMix = 0;
  let dragging = false, pid = -1, grabX = 0, handBase = 0, handT = 0, handF = 0, kbdT = 0, kbdDir = 1;
  let accT = 0, sampleAcc = 0, clock = 0, quiet = NS, act = 0;
  const accB = new Float32Array(NS), drB = new Float32Array(NS);
  let head = 0, count = 0, seed = 0;
  let onScreen = false, docVisible = !document.hidden, lastT = 0;
  // a video card's own demo is the video; once live, the visitor drives it
  let autoplay = !rm && !VID && !CAP, autoT = 1.1, engaged = false;
  let demo = false, demoF = 0, demoRec = null, demoCal = null;   // the attract loop (DEMO), see demoTick()
  let revealed = false;                              // a video card: the live canvas is showing
  let roText = '', btnState = '', hover = false, hoverA = 0, narrow = false;
  const tintLvl = new Float64Array(3), dmgVis = new Float64Array(3);
  let pga = PGA_DEF;
  let parX = 0, parY = 0, parTX = 0, parTY = 0;     // cursor parallax, current and target
  let shk = 0, shkV = 0;                             // camera shake: a stiff spring driven by the ground
  const SHK_W = TAU * 7;
  let baseXd = 0, baseVd = 0;                        // drawn base position and velocity (scene units)
  const stVd = new Float64Array(3), stXd = new Float64Array(3);

  let W = 0, H = 0, dpr = 1, resScale = 1, pxPerUnit = 100, aqCheap = false;
  let SY = 38, SW = 100, SH = 40, sdpr = 1;
  const legendCv = document.createElement('canvas'), penCv = document.createElement('canvas');

  /* camera framing */
  const tmpV = new THREE.Vector3();
  function placeCamera(az, elv, jx = 0, jy = 0) {
    camera.position.set(
      TARGET.x + DIST * Math.cos(elv) * Math.sin(az),
      TARGET.y + DIST * Math.sin(elv),
      TARGET.z + DIST * Math.cos(elv) * Math.cos(az));
    tmpV.copy(TARGET);
    if (jx || jy) { camera.position.x += jx; camera.position.y += jy; tmpV.x += jx * 0.6; tmpV.y += jy * 0.6; }
    camera.lookAt(tmpV);
    camera.updateMatrixWorld();
  }
  // Fit the model between the seismogram and the controls, whatever the card's size.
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
    sdpr = CAP ? CAP.dpr || 2 : Math.min(2, window.devicePixelRatio || 1);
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
    c.fillStyle = 'rgba(6,14,22,0.58)'; c.fill();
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
    dpr = CAP ? CAP.dpr || 2 : Math.min(1.5, window.devicePixelRatio || 1) * resScale;
    if (renderer) {
      renderer.setPixelRatio(dpr); renderer.setSize(W, H, false);
      const bw = renderer.domElement.width, bh = renderer.domElement.height;
      if (!direct && (bw !== PP.w || bh !== PP.h || !PP.main)) makeTargets(bw, bh);
    }
    const ms = small || !HI || aqCheap ? 1024 : 2048;
    if (key.shadow.mapSize.x !== ms) {
      key.shadow.mapSize.set(ms, ms);
      if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
    }
    key.shadow.radius = ms === 2048 ? 3.6 : 2.2;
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
    resetDamage();
    return cb;
  }
  function applyGain() { recGain = (recGentle ? 0.6 : 1) * pga * G / recPag; }
  function stopPlay() { playing = false; fadeOut = false; }
  function resetDamage() { clearDamage(F); dLast.fill(0); DB.n = 0; DB.moving = 0; debMesh.count = 0; }

  // The attract loop the pre-rendered video shows: from rest, DEMO.rec at DEMO.pga starts DEMO.lead
  // frames in and again every DEMO.period frames (one call per 1/60 s step). Each start also
  // reseeds the dust, so every run of the loop looks the same.
  function demoTick() {
    const k = demoF - DEMO.lead;
    demoF++;
    if (k < 0 || k % DEMO.period) return;
    if (!demoRec) { demoRec = makeRecord(DEMO.rec); demoCal = calibrate(demoRec); }
    rec = demoRec; recPag = demoCal.pag; recGentle = false;
    recGain = DEMO.pga * G / recPag;
    recT = 0; playing = true; fadeOut = false; fadeMul = 1;
    resetDamage();
    rnd = mulberry32(20261225); DU.acc = 0;
  }
  // The state a fresh build starts in: the demo, and the replay that hands the video over, start here.
  function resetSim() {
    F.u.fill(0); F.v.fill(0); F.a.fill(0); clearDamage(F);
    CNT.u = CNT.v = CNT.a = 0; TB.xg = TB.vg = TB.ag = 0;
    rec = null; playing = false; recT = 0; fadeOut = false; fadeMul = 1; playMix = 0;
    dragging = false; pid = -1; handBase = handT = handF = 0; kbdT = 0;
    accT = 0; sampleAcc = 0; clock = 0; quiet = NS; act = 0;
    accB.fill(0); drB.fill(0); head = 0; count = NS;   // a flat trace right across, as after a long calm
    tintLvl.fill(0); dmgVis.fill(0); dLast.fill(0);
    shk = shkV = 0; baseXd = baseVd = 0; stVd.fill(0); stXd.fill(0);
    parX = parY = parTX = parTY = 0; hoverA = 0;
    DU.n = 0; DU.acc = 0; DB.n = 0; DB.moving = 0; debMesh.count = 0;
    rnd = mulberry32(20261224);
    autoplay = false; demoF = 0;
  }
  // The video's frame at time t is the demo DEMO.t0 + DEMO.xf + 1 + 60 t steps after resetSim()
  // (capture frame f is drawn after t0 + f + 1 steps; encode.mjs starts the video at frame xf), and
  // the model is deterministic: replay it to that moment (about a millisecond per simulated second).
  function syncToVideo() {
    const t = window.FXVideo.time(el);
    const n = DEMO.t0 + DEMO.xf + 1 + Math.round(t * 60);
    const hv = hover, px = parTX, py = parTY;
    resetSim();
    hover = false; demo = true;
    for (let i = 0; i < n; i++) advance(1 / 60);
    demo = false;                                    // the run under way finishes; no new one starts
    hover = hv; parTX = px; parTY = py;              // hover outline and parallax ease in from here
  }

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
    if (!rm) {   // camera shake: a stiff, well-damped mount excited by the ground acceleration
      shkV += (-SHK_W * SHK_W * shk - SHK_W * shkV + Math.tanh(a / ACC_FS) * SHK_W * SHK_W * 0.006) * h;
      shk += shkV * h;
    }
    stepFrame(F, a, h);
    stepCont(CNT, a, h);
    clock += h;
    sampleAcc += h;
    if (sampleAcc >= SAMPLE_DT) { sampleAcc -= SAMPLE_DT; push(); }
  }

  /* dust and debris */
  function spawnDust(x, y, z, vx, vy, vz, s0, s1, life, alpha, col) {
    let i = DU.n;
    if (i >= DUST_MAX) i = Math.floor(rnd() * DUST_MAX); else DU.n++;
    DU.p[i * 3] = x; DU.p[i * 3 + 1] = y; DU.p[i * 3 + 2] = z;
    DU.v[i * 3] = vx; DU.v[i * 3 + 1] = vy; DU.v[i * 3 + 2] = vz;
    DU.age[i] = 0; DU.life[i] = life; DU.s0[i] = s0; DU.s1[i] = s1; DU.a[i] = alpha;
    DU.rot[i] = rnd() * TAU; DU.rv[i] = (rnd() - 0.5) * 0.8; DU.cell[i] = Math.floor(rnd() * 4);
    DU.c[i * 3] = col[0]; DU.c[i * 3 + 1] = col[1]; DU.c[i * 3 + 2] = col[2];
  }
  const SOIL = [0.58, 0.54, 0.48], CDUST = [0.7, 0.69, 0.66];
  function emitBaseDust(dt) {
    // soil pushed up where the moving block bears on the ground, more on the leading face
    const sp = Math.abs(baseVd);
    const rate = clamp((sp - 0.2) * 28, 0, 40) * (HI ? 1 : 0.4);
    DU.acc += rate * dt;
    let guard = 0;
    while (DU.acc >= 1 && guard++ < 12) {
      DU.acc -= 1;
      const dir = baseVd >= 0 ? 1 : -1;
      let x, z, vx, vz;
      if (rnd() < 0.62) {          // leading face
        x = baseXd + dir * (BASE_W / 2 + 0.02); z = (rnd() - 0.5) * BASE_D;
        vx = dir * (0.15 + 0.45 * rnd()) * Math.min(1.5, sp); vz = (rnd() - 0.5) * 0.2;
      } else {                     // the long faces, scuffed sideways
        const sz = rnd() < 0.5 ? -1 : 1;
        x = baseXd + (rnd() - 0.5) * BASE_W; z = sz * (BASE_D / 2 + 0.02);
        vx = dir * 0.2 * sp * rnd(); vz = sz * (0.08 + 0.2 * rnd());
      }
      spawnDust(x, 0.02, z, vx * 0.6, 0.04 + 0.1 * rnd(), vz, 0.05 + 0.05 * rnd(), 0.2 + 0.25 * rnd(), 0.9 + 0.9 * rnd(), (0.12 + 0.08 * rnd()) * (HI ? 1 : 0.75), SOIL);
    }
    if (DU.acc > 2) DU.acc = 2;
  }
  function stepDust(dt) {
    const drag = Math.exp(-dt * 2.4);
    for (let i = 0; i < DU.n; i++) {
      DU.age[i] += dt;
      if (DU.age[i] >= DU.life[i]) {      // swap-remove
        const j = --DU.n;
        if (i !== j) {
          for (let k = 0; k < 3; k++) { DU.p[i * 3 + k] = DU.p[j * 3 + k]; DU.v[i * 3 + k] = DU.v[j * 3 + k]; DU.c[i * 3 + k] = DU.c[j * 3 + k]; }
          DU.age[i] = DU.age[j]; DU.life[i] = DU.life[j]; DU.s0[i] = DU.s0[j]; DU.s1[i] = DU.s1[j];
          DU.rot[i] = DU.rot[j]; DU.rv[i] = DU.rv[j]; DU.a[i] = DU.a[j]; DU.cell[i] = DU.cell[j];
        }
        i--; continue;
      }
      DU.v[i * 3] *= drag; DU.v[i * 3 + 1] = DU.v[i * 3 + 1] * drag + 0.008 * dt; DU.v[i * 3 + 2] *= drag;
      DU.p[i * 3] += (DU.v[i * 3] + 0.05) * dt; DU.p[i * 3 + 1] += DU.v[i * 3 + 1] * dt; DU.p[i * 3 + 2] += (DU.v[i * 3 + 2] - 0.02) * dt;
      DU.rot[i] += DU.rv[i] * dt;
    }
  }
  function uploadDust() {
    const P3 = iPos.array, D4 = iDat.array, C3a = iCol.array;
    for (let i = 0; i < DU.n; i++) {
      const t = DU.age[i] / DU.life[i];
      const size = DU.s0[i] + (DU.s1[i] - DU.s0[i]) * Math.sqrt(t);
      const al = DU.a[i] * Math.min(1, DU.age[i] / 0.18) * Math.pow(1 - t, 1.6);
      P3[i * 3] = DU.p[i * 3]; P3[i * 3 + 1] = DU.p[i * 3 + 1] + size * 0.2; P3[i * 3 + 2] = DU.p[i * 3 + 2];
      D4[i * 4] = size; D4[i * 4 + 1] = al; D4[i * 4 + 2] = DU.rot[i]; D4[i * 4 + 3] = DU.cell[i];
      C3a[i * 3] = DU.c[i * 3]; C3a[i * 3 + 1] = DU.c[i * 3 + 1]; C3a[i * 3 + 2] = DU.c[i * 3 + 2];
    }
    dustGeo.instanceCount = DU.n;
    if (DU.n) {
      iPos.clearUpdateRanges(); iPos.addUpdateRange(0, DU.n * 3); iPos.needsUpdate = true;
      iDat.clearUpdateRanges(); iDat.addUpdateRange(0, DU.n * 4); iDat.needsUpdate = true;
      iCol.clearUpdateRanges(); iCol.addUpdateRange(0, DU.n * 3); iCol.needsUpdate = true;
    }
  }
  // heavy damage sheds cover concrete from the column ends of a storey
  function spawnDebris(j, amount) {
    const disp = [stXd[0], stXd[1], stXd[2]];
    const n = Math.min(DEB_MAX - DB.n, Math.round(amount));
    for (let c = 0; c < n; c++) {
      const i = DB.n++, o = i * 3;
      const [cx, cz] = COL_XZ[Math.floor(rnd() * 4)];
      const top = rnd() < 0.5;
      const yl = j * HS + (top ? HS - 0.02 - 0.05 * rnd() : 0.02 + 0.05 * rnd());
      const xo = colDefJS(yl, disp);
      const out = rnd() < 0.5 ? [Math.sign(cx), 0] : [0, Math.sign(cz)];
      DB.p[o] = FR.x + cx + xo + out[0] * FR.col * 0.55 + (rnd() - 0.5) * 0.03;
      DB.p[o + 1] = BASE_TOP + FR.foot + yl;
      DB.p[o + 2] = cz + out[1] * FR.col * 0.55 + (rnd() - 0.5) * 0.03;
      // world velocity: the block, the storey's sway at that height, and a kick outwards
      DB.v[o] = baseVd + stVd[j] * 0.5 + out[0] * (0.12 + 0.3 * rnd()) + (rnd() - 0.5) * 0.1;
      DB.v[o + 1] = 0.05 + 0.2 * rnd();
      DB.v[o + 2] = out[1] * (0.12 + 0.3 * rnd()) + (rnd() - 0.5) * 0.1;
      DB.r[o] = rnd() * TAU; DB.r[o + 1] = rnd() * TAU; DB.r[o + 2] = rnd() * TAU;
      DB.w[o] = (rnd() - 0.5) * 14; DB.w[o + 1] = (rnd() - 0.5) * 14; DB.w[o + 2] = (rnd() - 0.5) * 14;
      DB.s[i] = 0.006 + 0.011 * Math.pow(rnd(), 1.5);
      DB.st[i] = 0; DB.k[i] = -1;
      if (rnd() < 0.6) {
        spawnDust(baseXd + DB.p[o], DB.p[o + 1], DB.p[o + 2], DB.v[o + 0] * 0.2, 0.03, DB.v[o + 2] * 0.3, 0.03, 0.12 + 0.1 * rnd(), 0.9 + 0.6 * rnd(), 0.14, CDUST);
      }
    }
  }
  const SLAB_HW = (FR.bay + 0.26) / 2, SLAB_HD = (FR.dep + 0.24) / 2;
  function surfaceBelow(x, y, z) {
    // highest surface under the point (base-local): slab tops, the footing, the block, else the ground
    for (let k = 2; k >= -1; k--) {
      const top = k >= 0 ? BASE_TOP + FR.foot + (k + 1) * HS + FR.slabT / 2 : BASE_TOP + FR.foot;
      const sx = FR.x + (k >= 0 ? slabs[k].position.x : 0), hw = k >= 0 ? SLAB_HW : (FR.bay + 0.32) / 2, hd = k >= 0 ? SLAB_HD : (FR.dep + 0.26) / 2;
      if (top <= y + 0.002 && Math.abs(x - sx) < hw && Math.abs(z) < hd) return [top, k];
    }
    if (Math.abs(x) < BASE_W / 2 && Math.abs(z) < BASE_D / 2) return [BASE_TOP, -2];
    return [0, -3];
  }
  function stepDebris(dt) {
    let moving = 0;
    for (let i = 0; i < DB.n; i++) {
      const o = i * 3;
      const st = DB.st[i];
      if (st === 1) {                  // resting on a slab or the footing: rides with it
        const k = DB.k[i];
        if (k >= 0) DB.p[o] = FR.x + slabs[k].position.x + DB.gx[i];
        continue;
      }
      if (st === 2) continue;          // resting on the block
      if (st === 3) { DB.p[o] = DB.gx[i] - baseXd; continue; }   // on the fixed ground
      moving++;
      DB.v[o + 1] -= GRAV * dt;
      DB.p[o] += (DB.v[o] - baseVd) * dt; DB.p[o + 1] += DB.v[o + 1] * dt; DB.p[o + 2] += DB.v[o + 2] * dt;
      DB.r[o] += DB.w[o] * dt; DB.r[o + 1] += DB.w[o + 1] * dt; DB.r[o + 2] += DB.w[o + 2] * dt;
      const [top, k] = surfaceBelow(DB.p[o], DB.p[o + 1] + 0.01, DB.p[o + 2]);
      const floor = top + DB.s[i] * 0.6;
      if (DB.p[o + 1] <= floor) {
        DB.p[o + 1] = floor;
        const imp = -DB.v[o + 1];
        if (imp > 0.35) spawnDust(baseXd + DB.p[o], floor, DB.p[o + 2], 0, 0.02, 0, 0.02, 0.08 + 0.06 * rnd(), 0.7 + 0.5 * rnd(), 0.12, k === -3 ? SOIL : CDUST);
        DB.v[o + 1] = imp * 0.28;
        // friction against the surface it hit (which moves with the block, or not at all)
        const sv = k === -3 ? 0 : baseVd + (k >= 0 ? stVd[k] : 0);
        DB.v[o] = sv + (DB.v[o] - sv) * 0.55; DB.v[o + 2] *= 0.55;
        DB.w[o] *= 0.5; DB.w[o + 1] *= 0.5; DB.w[o + 2] *= 0.5;
        if (imp < 0.12) {
          if (k >= -1) { DB.st[i] = 1; DB.k[i] = k; DB.gx[i] = DB.p[o] - FR.x - (k >= 0 ? slabs[k].position.x : 0); }
          else if (k === -2) DB.st[i] = 2;
          else { DB.st[i] = 3; DB.gx[i] = DB.p[o] + baseXd; }
        }
      }
    }
    DB.moving = moving;
  }
  const dObj = new THREE.Object3D();
  function uploadDebris() {
    for (let i = 0; i < DB.n; i++) {
      dObj.position.set(DB.p[i * 3], DB.p[i * 3 + 1], DB.p[i * 3 + 2]);
      dObj.rotation.set(DB.r[i * 3], DB.r[i * 3 + 1], DB.r[i * 3 + 2]);
      dObj.scale.setScalar(DB.s[i]);
      dObj.updateMatrix();
      debMesh.setMatrixAt(i, dObj.matrix);
    }
    debMesh.count = DB.n;
    if (DB.n) debMesh.instanceMatrix.needsUpdate = true;
  }

  const hoverGoal = () => (dragging ? 1 : hover ? 0.6 : 0);
  function advance(dt) {
    if (autoplay) { autoT -= dt; if (autoT <= 0) { autoplay = false; startQuake(true); } }
    if (demo) demoTick();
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
      if (!(Math.abs(shk) < 1) || (Math.abs(shk) < 1e-5 && Math.abs(shkV) < 1e-4)) { shk = 0; shkV = 0; }
    }
    // drawn kinematics, for dust, debris and motion blur
    const nx = softLim(TB.xg * TV, TX_LIM);
    baseVd = dt > 0 ? (nx - baseXd) / dt : 0; baseXd = nx;
    const d3 = F.u[2] * DISP, s3 = ROOF_SAT * Math.tanh(d3 / ROOF_SAT), sc = Math.abs(d3) > 1e-9 ? s3 / d3 : 1;
    const nd0 = F.u[0] * DISP * sc, nd1 = F.u[1] * DISP * sc;
    if (dt > 0) { stVd[0] = (nd0 - stXd[0]) / dt; stVd[1] = (nd1 - stXd[1]) / dt; stVd[2] = (s3 - stXd[2]) / dt; }
    stXd[0] = nd0; stXd[1] = nd1; stXd[2] = s3;
    // debris from fresh damage at heavy drift
    for (let j = 0; j < 3; j++) {
      if (F.D[j] > 0.3 && F.D[j] - dLast[j] > 0.03) { spawnDebris(j, (F.D[j] - dLast[j]) * 26 + 1); dLast[j] = F.D[j]; }
      else if (F.D[j] < dLast[j]) dLast[j] = F.D[j];
    }
    emitBaseDust(dt);
    stepDust(dt);
    if (DB.n) stepDebris(dt);
  }

  function busy() {
    if (dead) return false;
    if (rm && !engaged) return false;
    if (dragging || playing || autoplay || kbdT > 0) return true;
    if (playMix > 0.002 || act > 0) return true;
    if (DU.n > 0 || DB.moving > 0) return true;
    if (!rm && (parX !== parTX || parY !== parTY)) return true;
    if (shk !== 0) return true;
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
    base.position.x = baseXd;
    colU.uDisp.value.set(stXd[0], stXd[1], stXd[2]);
    slabs[0].position.x = stXd[0]; slabs[1].position.x = stXd[1]; slabs[2].position.x = stXd[2];
    for (let j = 0; j < 3; j++) {
      driftColor(tintLvl[j], colU.uTint.value[j]);
      driftColor(F.pk[j], colU.uCrk.value[j]);
      colU.uAmt.value.setComponent(j, smooth(0.0005, 0.004, tintLvl[j]));
      colU.uDmg.value.setComponent(j, dmgVis[j]);
    }
    ghostMat.opacity = 0.5 * smooth(0.012, 0.07, Math.abs(stXd[2]));
    // containment: rigid shell sheared by its relative displacement
    const lean = (CNT.u * DISP * CONT_EXAG) / CT.top;
    cont.matrix.set(1, lean, 0, CT.x, 0, 1, 0, BASE_TOP, 0, 0, 1, CT.z, 0, 0, 0, 1);
    cont.matrixWorldNeedsUpdate = true;
    // sensor LEDs brighten with the absolute acceleration there
    for (let j = 0; j < 4; j++) {
      const aa = j === 0 ? CNT.a + TB.ag : F.a[j - 1] + TB.ag;
      const e = clamp(Math.abs(aa) / (1.8 * ACC_FS), 0, 1);
      leds[j].material.color.copy(cRed).multiplyScalar(0.6 + 9 * e * e + 2 * e);
    }
    // input arrow on the fixed ground
    const ar = Math.tanh(TB.ag / ACC_FS);
    arrow.scale.set(Math.abs(ar) < 1e-3 ? 1e-3 : ar * 1.15, 1, 1);
    arrowMat.opacity = 0.85 * smooth(0.01, 0.12, Math.abs(ar));
    arrowMat.color.copy(cRed).multiplyScalar(1.6);
    outlineMat.opacity = hoverA * 0.85;
    outlineMat.color.copy(cRed).multiplyScalar(1.5);
    placeCamera(AZ0 + parX * 0.06, EL0 - parY * 0.035, shk, shk * 0.35);
    // motion blur inputs (drawn velocities, scene units per second)
    const mb = HI && !rm && !aqCheap && (Math.abs(baseVd) > 0.25 || Math.abs(stVd[2]) > 0.5);
    compU.uMB.value = mb ? 1 : 0;
    compU.uBaseX.value = baseXd; compU.uBaseV.value = baseVd;
    compU.uStV.value.set(stVd[0], stVd[1], stVd[2]);
    compU.uContV.value = CNT.v * DISP * CONT_EXAG;
    uploadDust();
    uploadDebris();
  }

  function updateUI() {
    if (VID && !revealed) return;                    // over the video the controls keep their resting state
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
    renderFrame();
    drawStrip();
    updateUI();
  }

  // GPU time per frame where the timer extension exists (for the debug hook only: ANGLE/Metal timer
  // queries read high when the GPU idles between frames or is shared).
  let tq = null, gpuMs = 0, dtSum = 0, dtN = 0;
  // Adaptive quality: while the scene runs on screen, if the median frame interval over about a second
  // is above 22 ms, step down without making a new context: fewer pixels first, then the costlier
  // effects (motion blur, chromatic fringe, ambient obscurance, SMAA, the larger shadow map), then
  // fewer pixels again. The median ignores a stray long frame; the frames just after a (re)start, which
  // include first uploads, are skipped.
  const AQ = { dts: [], skip: 0, level: 0 };
  function adaptReset() { AQ.dts.length = 0; AQ.skip = 15; }
  function adaptSample(dt) {
    if (CAP || rm) return;
    if (AQ.skip > 0) { AQ.skip--; return; }
    AQ.dts.push(dt);
    if (AQ.dts.length < 60) return;
    const s = AQ.dts.slice().sort((a, b) => a - b), med = s[s.length >> 1];
    AQ.dts.length = 0;
    if (med > 0.022) stepDown();
  }
  function stepDown() {
    const L = AQ.level + 1;
    if (L === 1) resScale = 0.8;
    else if (L === 2) resScale = 0.66;
    else if (L === 3) { aqCheap = true; compU.uCA.value = 0; }
    else if (L === 4) resScale = 0.5;
    else return;
    AQ.level = L;
    resize();
    adaptReset();
  }
  function initTimer() {
    tq = null;
    try {
      const gl = renderer.getContext(), ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      if (ext) tq = { gl, ext, q: null, pending: [], sum: 0, n: 0 };
    } catch (e) { tq = null; }
  }
  function timedRender() {
    if (!tq || tq.q) { renderNow(); return; }
    const { gl, ext } = tq;
    const qq = gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, qq); tq.q = qq;
    renderNow();
    gl.endQuery(ext.TIME_ELAPSED_EXT); tq.q = null;
    tq.pending.push(qq);
    while (tq.pending.length) {
      const p0 = tq.pending[0];
      if (!gl.getQueryParameter(p0, gl.QUERY_RESULT_AVAILABLE)) break;
      const bad = gl.getParameter(ext.GPU_DISJOINT_EXT), ns = gl.getQueryParameter(p0, gl.QUERY_RESULT);
      gl.deleteQuery(p0); tq.pending.shift();
      if (!bad) { tq.sum += ns / 1e6; tq.n++; }
    }
    if (tq.pending.length > 8) { tq.pending.forEach((x) => gl.deleteQuery(x)); tq.pending = []; }
    if (tq.n >= 40) {
      gpuMs = tq.sum / tq.n; tq.sum = 0; tq.n = 0;
      const dtAvg = dtN ? dtSum / dtN : 0; dtSum = 0; dtN = 0;
      tq.dtAvg = dtAvg;                  // reported by the debug hook; adaptSample() decides the quality
    }
  }
  // Over a video card the loop runs only while the live canvas shows. In capture every frame is one
  // fixed step of the virtual clock (tools/capture/timeshim.js), and the loop never idles.
  function frameLoop(now) {
    raf = 0;
    if (dead || !renderer || (VID && !revealed)) { lastT = 0; return; }
    if (CAP) {
      advance(1 / (CAP.fps || 60));
      renderNow();
      raf = requestAnimationFrame(frameLoop);
      return;
    }
    if (!onScreen || !docVisible) { lastT = 0; return; }
    let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
    if (lastT && dt < 0.25) { dtSum += dt; dtN++; adaptSample(dt); }
    lastT = now;
    dt = clamp(dt, 0, 0.05);
    advance(dt);
    timedRender();
    if (busy()) raf = requestAnimationFrame(frameLoop);
    else lastT = 0;
  }
  function kick() {
    if (raf || dead || !renderer || building || !W || (VID && !revealed)) return;
    if (CAP || (onScreen && docVisible && busy())) {
      lastT = 0;
      if (AQ.skip < 3) AQ.skip = 3;                  // the first frames after a pause can be long
      raf = requestAnimationFrame(frameLoop);
    }
  }

  /* input */
  const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); cleanups.push(() => t.removeEventListener(ev, fn, opt)); };
  // Over a video card, input before reveal() is the shell's (makeShell); reveal() applies it.
  on(el, 'pointerdown', (e) => {
    if (VID && !revealed) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest && e.target.closest('button, input, a, label')) return;
    engaged = true; autoplay = false;
    dragging = true; pid = e.pointerId; grabX = e.clientX;
    handBase = TB.xg; handT = TB.xg; handF = TB.xg;
    if (!playing) resetDamage();
    try { el.setPointerCapture(pid); } catch (err) { /* ignore */ }
    canvas.style.cursor = 'grabbing';
    kick();
  });
  on(el, 'pointermove', (e) => {
    if (VID && !revealed) return;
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
    if (!playing && kbdT <= 0 && !dragging) resetDamage();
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
    if (VID && !revealed) return;                    // kept by the shell and applied by reveal()
    // the press that woke the scene was made on a button that said Shake, whatever the replayed
    // demo shows now
    const woke = VID && sh.gesture && !sh.gesture.revealed;
    if (VID) sh.gesture = null;
    engaged = true; autoplay = false;
    if (playing && !fadeOut && !woke) fadeOut = true;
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
  let resizeObs = null, io = null, losses = 0;
  function teardown() {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (resizeObs) resizeObs.disconnect();
    if (io) io.disconnect();
    cleanups.forEach((f) => f());
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });
    disposeTargets();
    if (smaa) { smaa.dispose(); smaa = null; }
    if (envRT) envRT.dispose();
    if (key.shadow.map) key.shadow.map.dispose();
    try { if (renderer) renderer.dispose(); } catch (e) { /* ignore */ }
    ownNodes().forEach((n) => n.remove());
    if (VID) sh.live = null;
    delete el.dataset.fxMounted;
    delete el._fx3dTeardown;
  }
  el._fx3dTeardown = teardown;

  // A real loss (driver reset, too many contexts). release() unhooks this first, so giving the context
  // back on purpose never lands here. A video card goes back to its video (the next touch makes the
  // context again) and keeps it, without controls, after repeated losses; other cards take the 2D figure.
  function onLost(e) {
    e.preventDefault();
    if (!VID) {
      console.warn(TAG + ' WebGL context lost; switching to the 2D figure.');
      setTimeout(() => fallback(el), 0);
      return;
    }
    console.warn(TAG + ' WebGL context lost; back to the video.');
    losses++;
    if (building) gen++;                 // a restore in flight stops
    const r = renderer;
    if (r) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (canvas) canvas.remove();
      if (dragging) { dragging = false; pid = -1; }
      giveBack(r);
    }
    toVideo();
    if (losses > 2) setTimeout(() => fallback(el), 0);
  }

  /* pre-rendered video: waking, revealing, going back */
  const placeCanvas = (cv) => { const v = window.FXVideo.video(el); el.insertBefore(cv, v ? v.nextSibling : el.firstChild); };
  // Fade the live scene in over the video, from the frame the visitor was looking at, then apply what
  // they did to wake it: a press of Shake starts a new run from that state at the slider's intensity,
  // a drag that is still held pushes the ground from where the pointer went down (one already let go
  // gives a push its way), and a plain click just takes over.
  function reveal() {
    if (!VID || revealed || dead || !renderer || building || !canvas || !canvas.isConnected) return;
    revealed = true; sh.revealed = true;
    syncToVideo();
    const g0 = recGain; syncRange(); recGain = g0;  // the slider sets the next run; the demo's keeps its gain
    const p = sh.pend, d = p.drag;
    if (p.shake) { engaged = true; startQuake(false); }
    if (d && d.on) {
      engaged = true;
      dragging = true; pid = d.pid; grabX = d.x0;
      handBase = TB.xg; handF = TB.xg;
      handT = handBase + HAND_LIM * Math.tanh((d.x - d.x0) / pxPerUnit / TV * 0.9 / HAND_LIM);
      if (!playing) resetDamage();
      canvas.style.cursor = 'grabbing';
    } else if (d && Math.abs(d.x - d.x0) > 10) shove(Math.sign(d.x - d.x0));
    p.shake = false; p.drag = null;
    strip.style.opacity = '1'; vig.style.opacity = '1';
    ro.style.visibility = '';
    roText = ''; btnState = '';
    lastT = 0;
    renderNow();                         // the first live frame, drawn before the fade starts
    window.FXVideo.reveal(el, canvas);
    adaptReset();
    kick();
  }
  // Back to the video until the next touch (the context was given back far away, or lost).
  function toVideo() {
    revealed = false;
    Object.assign(sh, { revealed: false, wantLive: false, warm: false, gesture: null });
    sh.pend.shake = false; sh.pend.drag = null;
    strip.style.opacity = '0'; vig.style.opacity = '0';
    ro.style.visibility = 'hidden';
    btnState = 'shake'; btn.textContent = 'Shake'; btn.className = 'fx-btn';
    btn.setAttribute('aria-label', 'Run a synthetic ground motion');
    window.FXVideo.unreveal(el);
  }

  // Phones cap live WebGL contexts and drop the oldest, so the context is given back while the card
  // is more than ~2 viewports away and made again within ~1 (a video card: at its next touch). The
  // simulation state lives here and is kept (it simply pauses); a 2D snapshot of the last frame fills
  // the canvas's slot meanwhile, or, on a video card, the video does.
  function release() {
    if (dead) return;
    if (building) { gen++; return; }     // a restore in flight stops and gives its context back
    if (!renderer) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    lastT = 0;
    const cvs = canvas, r = renderer;
    if (dragging) { dragging = false; pid = -1; }
    if (VID) {
      cvs.remove();
      giveBack(r);
      toVideo();
      return;
    }
    if (!poster) {
      poster = document.createElement('canvas');
      poster.className = 'fx3d-stage';
      poster.setAttribute('aria-hidden', 'true');
      poster.style.background = css(P.bg);
    }
    if (W && !r.getContext().isContextLost()) {
      renderNow();                       // draw now: the drawing buffer can only be read in this task
      poster.width = cvs.width; poster.height = cvs.height;
      poster.getContext('2d').drawImage(cvs, 0, 0);
    }
    cvs.replaceWith(poster); canvas = poster;
    giveBack(r);
  }
  // Everything uploaded to this renderer's context, then the context itself.
  function giveBack(r) {
    r.domElement.removeEventListener('webglcontextlost', onLost);
    disposables.forEach((d) => { try { d.dispose(); } catch (e) { /* ignore */ } });   // re-uploaded on the next render
    disposeTargets();
    if (smaa) { smaa.dispose(); smaa = null; }
    if (envRT) { envRT.dispose(); envRT = null; scene.environment = null; }
    if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
    tq = null;
    try { r.dispose(); r.forceContextLoss(); } catch (e) { /* ignore */ }
    if (renderer === r) renderer = null;
  }
  // Made again in chunks, in a scheduler slot, on a canvas off the page: shaders compile, an off-page
  // warm-up frame runs (shadow pass and every post pass), and only then does the new canvas replace
  // the poster (or go in, still hidden, over the video), with the first frame drawn in the same task.
  // A release() meanwhile (gen bumped) stops it and gives the context back.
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
      catch (err) { console.warn(TAG + ' WebGL figure failed; showing the 2D figure.', err); fallback(el); return; }
      renderer = r;
      dressCanvas(r.domElement);
      initTimer();
      await Y();
      if (!ok() || !(await prepareGPU(ok)) || !ok()) return;
      warmUp();                          // off-page: shadow pass and every post pass
      await Y();
      if (!ok()) return;
      if (VID) placeCanvas(r.domElement); else canvas.replaceWith(r.domElement);
      canvas = r.domElement;
      building = false;
      renderNow();                       // the first frame, in the same task as the swap (no blank frame)
      if (poster) poster.width = poster.height = 0;
      if (VID && sh.wantLive) reveal(); else kick();
    } finally {
      if (r && !ok() && !dead) giveBack(r);   // released meanwhile: nothing stays live off screen
      building = false;
      doneR();
      takeLateAssets();
    }
  }
  // An off-page frame that runs every pass once (dust included), so the first visible frame finds
  // all programs linked and all targets allocated.
  function warmUp() {
    const n = DU.n;
    if (!n) { DU.n = 1; DU.age[0] = 0; DU.life[0] = 1; DU.a[0] = 0; DU.s0[0] = DU.s1[0] = 0.01; }
    renderNow(true);
    if (!n) DU.n = 0;
    dustGeo.instanceCount = DU.n;
  }
  // Everything the GPU needs before the first frame, in chunks: the environment map, texture uploads,
  // render targets, then shader programs (scene, dust, post passes, SMAA).
  async function prepareGPU(ok) {
    const r = renderer;
    const live = () => !dead && renderer === r && (!ok || ok());
    if (envRT) { envRT.dispose(); envRT = null; scene.environment = null; }
    await makeEnv();
    await Y();
    for (const d of disposables) {
      if (!d.isTexture || !live()) continue;
      r.initTexture(d);
      await Y();
    }
    if (!live()) return false;
    resize();                            // sizes and render targets; nothing is drawn while building
    await Y();
    if (!live()) return false;
    if (direct || !PP.main) { await compileBatched(THREE, r, scene, camera, Y, null, 4, live); return live(); }
    await compileBatched(THREE, r, scene, camera, Y, PP.main, 4, live);
    if (!live()) return false;
    r.setRenderTarget(PP.dust);
    await r.compileAsync(dustScene, camera);
    await Y();
    const passes = [[mAO, PP.ao], [mAOBlur, PP.aoB], [mBloomPre, PP.bloom[0]], [mBloomDown, PP.bloom[1] || PP.bloom[0]],
      [mBloomUp, PP.bloom[0]], [mComp, smaa && PP.ldr ? PP.ldr : null]];
    if (smaa) {
      for (const [m, t] of [['_materialEdges', '_edgesRT'], ['_materialWeights', '_weightsRT'], ['_materialBlend', null]]) {
        if (smaa[m]) passes.push([smaa[m], t ? smaa[t] : null]);
      }
    }
    for (const [m, t] of passes) {
      if (!live()) return false;
      fsMesh.material = m;
      r.setRenderTarget(t || null);
      await r.compileAsync(fsScene, fsCam);
      await Y();
    }
    r.setRenderTarget(null);
    return live();
  }
  // Textures that arrive after setup (a slow network) are applied and compiled in a slot too.
  let lateAssets = null;
  function takeLateAssets() {
    if (!lateAssets || dead || building || !renderer) return;
    const a = lateAssets;
    lateAssets = null;
    applyAssets(a);
    refreshGPU();
  }
  async function refreshGPU() {
    building = true;
    const g = gen;
    const d2 = await S.slot(el);
    try {
      if (!renderer || dead || g !== gen) return;
      if (!smaa && ASSETS && ASSETS.SMAAPass) PP.w = 0;   // targets made again, now with SMAA
      if (await prepareGPU(() => g === gen)) warmUp();
    } finally {
      building = false;
      d2();
      if (g !== gen) release();          // a release arrived meanwhile: do it now
      else if (renderer && !dead) {
        if (VID && sh.wantLive && !revealed) reveal();   // a touch came while this ran
        else renderNow();
      }
    }
  }

  initTimer();
  if (ASSETS) applyAssets(ASSETS);       // usually ready: boot() waited for them
  else assetsPromise.then((a) => { if (a) { lateAssets = a; takeLateAssets(); } }, () => {});

  if (rm && !VID && !CAP) {
    // A still frame: the instant of peak drift in a record, with its trace (and dust) behind it.
    // (A video card's still is the video's first frame, which reveal() replays to.)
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
  // The overlays go in hidden, so the layout can be measured; the canvas stays off the page while the
  // GPU is prepared and an off-page warm-up frame runs, then goes in with the first frame drawn in
  // the same task. Over a video card the controls are already up, the seismogram goes in transparent
  // and the canvas goes in hidden (fx-live) until reveal().
  // The CSS scrim only goes in without the post chain (direct); otherwise the shader draws it.
  const overlays = VID ? [] : [vig, strip, hint, ui];
  overlays.forEach((n) => { n.style.visibility = 'hidden'; });
  if (VID) {
    if (direct) { vig.style.opacity = '0'; vig.style.transition = 'opacity .45s var(--ease)'; el.append(vig); }
    el.append(strip);
  } else el.append(...(direct ? [vig] : []), strip, hint, ui, desc);
  el.dataset.fxMounted = '3d';
  el.dataset.fx3d = 'on';
  if (!(await prepareGPU())) { if (!dead) throw CANCELLED; return; }
  warmUp();                              // off-page: shadow pass and every post pass
  await Y();
  if (dead) return;
  if (farWatch) farWatch.disconnect();
  delete el._fx3dAbort;
  building = false;
  if (VID) placeCanvas(canvas); else el.insertBefore(canvas, el.firstChild);
  overlays.forEach((n) => { n.style.visibility = ''; });
  renderNow();
  takeLateAssets();

  if ('ResizeObserver' in window) { resizeObs = new ResizeObserver(() => { resize(); kick(); }); resizeObs.observe(el); }
  else on(window, 'resize', () => { resize(); kick(); });
  resize();

  if ('IntersectionObserver' in window && !CAP) {
    io = new IntersectionObserver((es) => {
      onScreen = es[es.length - 1].isIntersecting;
      if (onScreen) kick();
    }, { threshold: 0 });
    io.observe(el);
    // a video card is made again only when touched (see sh.live.wake), not on the way back
    const near = new IntersectionObserver((es) => { if (es[es.length - 1].isIntersecting && (!VID || sh.wantLive || sh.warm)) restore(); }, { rootMargin: '100% 0px' });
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
      state: () => ({ xg: TB.xg, u: Array.from(F.u), pk: Array.from(F.pk), D: Array.from(F.D), uc: CNT.u, playing, W, H, dpr, busy: busy(), raf: !!raf, onScreen, live: !!renderer, dust: DU.n, debris: DB.n, tier, direct, smaa: !!smaa, resScale, gpuMs, timer: !!tq, revealed, aqLevel: AQ.level, aqN: AQ.dts.length, aqSkip: AQ.skip, dtN }),
      frame(dt = 1 / 60) { advance(dt); timedRender(); },
      fail() { fallback(el); },
      stepDown, syncToVideo, release, restore,
      get renderer() { return renderer; }, scene, key, camera,
    };
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (dead || !W) return;
      layoutStrip();
      if (!raf && (!VID || revealed)) renderNow();
    });
  }

  if (VID) {
    // Touches from here on go straight to the scene: a released context is made again, and a 'go'
    // reveals it once a frame is ready.
    sh.live = {
      wake(kind) {
        if (dead) return;
        if (!renderer) restore();
        else if (kind === 'go') reveal();
      },
    };
    if (sh.wantLive) reveal();
  }
  if (CAP) {
    // The video: one period of the demo, plus the second encode.mjs dissolves into its start.
    demo = true; autoplay = false; onScreen = true;
    window.__capInfo = { frames: DEMO.period + DEMO.xf, period: DEMO.period, crossfade: DEMO.xf / 60 };
    window.__capBegin = () => {
      resetSim(); demo = true;
      for (let i = 0; i < DEMO.t0; i++) advance(1 / 60);
      kick();
    };
    const a = ASSETS;
    const missing = !a ? ['all'] : Object.keys(TEX_FILES).filter((k) => !a.img[k]).concat(a.hdr && envRT ? [] : ['hdri']);
    if (missing.length) console.error(TAG + ' capture: missing assets ' + missing.join(', ') + '; not marking the stage live');
    else { renderNow(); el.dataset.capLive = '1'; }
    kick();
  }
}
