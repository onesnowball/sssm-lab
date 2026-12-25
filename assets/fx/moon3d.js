/* Moon (WebGL) — a photo-real globe from NASA's CGI Moon Kit: LRO camera colour plus
   relief from the LOLA laser-altimeter elevation model (normal maps derived offline),
   with a hard sun terminator, faint earthshine, stars and a slow spin. An illustrative
   beehive dome prints itself ring by ring near the lunar south pole.
   Mounts on every [data-fx="moon"] when <html> has the `webgl` class. Textures: assets/fx/moon/
   (NASA SVS).
   Pre-rendered video (assets/fx/fx-video.js, tools/capture/): the card opens on a video of this very
   scene playing the attract loop below; the live scene is only built when a visitor touches the card,
   starts on the frame the video was showing and fades in over it. If three.js, WebGL or the textures
   fail, the video stays and the controls go. (Without a video in the card it runs live as before.)
   Setup (context, shaders, texture decode and upload) runs in short tasks, in turn with the other
   figures (fx-sched.js), so scrolling never stalls on it. */

import { slot, yieldToMain, loadTextureBitmap } from './fx-sched.js';

const root = document.documentElement;
const TEX = new URL('./moon/', import.meta.url).href;
const REDUCED = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/* ── Scene constants ─────────────────────────────────────────────── */
const PITCH0 = -0.88, PITCH_MIN = -1.35, PITCH_MAX = 0.5; // pole tilt; negative tips the south pole toward us
const YAW0 = 0.35;
const OMEGA0 = 0.07;                  // idle spin, rad/s (west → east)
const FOV0 = 30, FOV1 = 38;
const NL = 14;                        // printed rings
const DOME_R = 0.06, DOME_H = 0.07, LAYER = DOME_H / NL;
const RATE = 1.2;                     // rings per second
const HOLD = 7;                       // seconds the finished dome stays before it prints again
const LEG_R = DOME_R * 1.6, APEX = DOME_H * 1.75;

// Offline render for the pre-rendered video (tools/capture/): top quality at the capture's pixel ratio.
const CAP = window.__FX_CAPTURE || null;
// Attract loop (what the video shows, s after a print starts): one print cycle of the dome, which also
// sets the loop's length, with one full turn of the Moon; fly down to the habitat while it prints,
// circle it (the turn runs DEMO_ORBIT times faster there), fly back out. The video starts at
// DEMO_POSTER (far view, finished dome), so the poster shows the whole Moon with the habitat.
const DEMO_IN = 3.0, DEMO_OUT = 13.6, DEMO_POSTER = 16.5, DEMO_ORBIT = 1.3;

let threeP = null;
const loadThree = () => threeP || (threeP = import('three'));

function fallback(el, why) {
  if (el.__moon3dDispose) { try { el.__moon3dDispose(); } catch (_) { /* ignore */ } el.__moon3dDispose = null; }
  if (why) console.warn('[moon3d] WebGL Moon unavailable:', (why && why.message) || why);
  // the pre-rendered video stays; there is no 2D figure any more
  if (window.FXVideo && window.FXVideo.has(el)) { window.FXVideo.unreveal(el); return; }
  const f = window.FX2D && window.FX2D.moon;
  if (typeof f === 'function') f(el);
}

/* ── Shaders ─────────────────────────────────────────────────────── */
const MOON_VS = /* glsl */`
varying vec3 vBody;
varying vec3 vWPos;
void main() {
  vBody = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const MOON_FS = /* glsl */`
uniform sampler2D uColor;
uniform sampler2D uNormal;
uniform sampler2D uCapC;
uniform sampler2D uCapN;
uniform mat3 uRot;
uniform vec3 uSun;
uniform vec3 uEarth;
uniform vec3 uSunCol;
uniform vec3 uEarthCol;
uniform vec3 uRimCol;
uniform float uNScale;
uniform float uFade;
uniform float uDetail;
varying vec3 vBody;
varying vec3 vWPos;

#define PI 3.141592653589793
#define CAP_S 0.25881904510252074

vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
// procedural small craters for the close-up: (height, d height / d p)
vec4 craters(vec3 p) {
  vec3 ip = floor(p), fp = fract(p);
  float h = 0.0;
  vec3 g = vec3(0.0);
  for (int k = -1; k <= 1; k++)
  for (int j = -1; j <= 1; j++)
  for (int i = -1; i <= 1; i++) {
    vec3 o = vec3(float(i), float(j), float(k));
    vec3 r = hash33(ip + o);
    if (r.z > 0.5) continue;
    vec3 c = o + 0.2 + 0.6 * hash33(ip + o + 19.19);
    float rad = 0.16 + 0.34 * r.x * r.x;
    vec3 dv = fp - c;
    float dl = length(dv);
    float d = dl / rad;
    if (d > 1.9) continue;
    float bowl = d < 1.0 ? d * d - 1.0 : 0.0;
    float db = d < 1.0 ? 2.0 * d : 0.0;
    float q = (d - 1.0) * 4.0;
    float rim = 0.32 * exp(-q * q);
    float dr = rim * (-8.0 * q);
    float fresh = 0.45 + 0.55 * r.y;
    h += (bowl + rim) * rad * fresh;
    g += (db + dr) * fresh * dv / max(dl, 1e-5);
  }
  return vec4(h, g);
}

void main() {
  vec3 nb = normalize(vBody);
  float lat = asin(clamp(nb.y, -1.0, 1.0));
  float lon = atan(nb.x, nb.z);
  vec2 uv = vec2(lon * (0.5 / PI) + 0.5, lat / PI + 0.5);
  // seam-safe gradients (no mip seam at the antimeridian)
  vec2 uv2 = vec2(fract(uv.x + 0.5), uv.y);
  vec2 ax = dFdx(uv), ay = dFdy(uv), bx = dFdx(uv2), by = dFdy(uv2);
  vec2 gx = vec2(abs(ax.x) <= abs(bx.x) ? ax.x : bx.x, ax.y);
  vec2 gy = vec2(abs(ay.x) <= abs(by.x) ? ay.x : by.x, ay.y);
  vec3 alb = textureGrad(uColor, uv, gx, gy).rgb;
  vec3 tn = textureGrad(uNormal, uv, gx, gy).xyz * 2.0 - 1.0;
  vec3 E = vec3(nb.z, 0.0, -nb.x);
  float le = length(E);
  E = le > 1e-5 ? E / le : vec3(1.0, 0.0, 0.0);
  vec3 N = cross(nb, E);
  vec3 n = normalize((E * tn.x + N * tn.y) * uNScale + nb * tn.z);

  // south polar cap: sharper LOLA relief and cleaned colour, no equirect pinch
  vec2 cuv = nb.xz * (0.5 / CAP_S) + 0.5;
  vec2 cgx = dFdx(cuv), cgy = dFdy(cuv);
  float s = -nb.y;
  if (s > 0.962) {
    float w = smoothstep(0.9659, 0.9744, s);
    vec3 cc = textureGrad(uCapC, cuv, cgx, cgy).rgb;
    vec3 cn = textureGrad(uCapN, cuv, cgx, cgy).xyz * 2.0 - 1.0;
    cn = vec3(cn.x, -cn.z, cn.y);
    float up = dot(cn, nb);
    vec3 cp = normalize(nb * up + (cn - nb * up) * uNScale);
    alb = mix(alb, cc, w);
    n = normalize(mix(n, cp, w));
  }

  // close-up only: small craters below the resolution of the maps
  if (uDetail > 0.003) {
    float fw = length(fwidth(vBody));
    vec4 c1 = craters(nb * 70.0);
    vec4 c2 = craters(nb * 190.0 + 7.3);
    float f1 = smoothstep(0.6, 0.2, fw * 70.0) * uDetail;
    float f2 = smoothstep(0.6, 0.2, fw * 190.0) * uDetail;
    vec3 g = c1.yzw * (0.3 * f1) + c2.yzw * (0.2 * f2);
    g -= nb * dot(g, nb);
    n = normalize(n - g);
    alb *= 1.0 + 0.2 * (c1.x * f1 + c2.x * f2);
  }

  vec3 nW = normalize(uRot * n);
  vec3 gW = normalize(uRot * nb);
  vec3 V = normalize(cameraPosition - vWPos);
  float mu0g = dot(gW, uSun);
  float mu0 = max(dot(nW, uSun), 0.0);
  float mu = max(dot(gW, V), 0.0);
  // Lunar-Lambert: bright right to the limb, unlike a matte ball
  float lun = 0.42 * mu0 + 1.16 * mu0 / (mu0 + mu + 0.02);
  // hard terminator; sunward slopes catch light a little past it, grazing light steepened
  float term = smoothstep(-0.04, 0.012, mu0g);
  float graze = mix(smoothstep(0.0, 0.14, mu0), 1.0, smoothstep(0.08, 0.4, mu0g));
  lun *= term * graze;
  vec3 col = alb * (uSunCol * lun + uEarthCol * (0.3 + 0.7 * max(dot(nW, uEarth), 0.0)));
  col += uRimCol * pow(1.0 - mu, 3.0) * (1.0 - term);
  gl_FragColor = vec4(col, uFade);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const STAR_VS = /* glsl */`
attribute float aSize;
attribute vec3 aCol;
attribute float aPh;
uniform float uPx;
uniform float uTime;
uniform float uTw;
uniform float uLoop;
varying vec3 vCol;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPx;
  // twinkle rates are whole cycles per loop of the video, so it loops without a seam
  float f = 0.5 + aPh * 1.9;
  if (uLoop > 0.0) f = max(1.0, floor(f * uLoop / 6.2831853 + 0.5)) * 6.2831853 / uLoop;
  vCol = aCol * (1.0 + uTw * 0.35 * sin(uTime * f + aPh * 50.0));
}`;
const STAR_FS = /* glsl */`
varying vec3 vCol;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float d = dot(q, q);
  if (d > 1.0) discard;
  float a = exp(-d * 4.5);
  gl_FragColor = vec4(vCol * a, a);
}`;

const UV_VS = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const HALO_FS = /* glsl */`
uniform vec3 uCol;
uniform vec2 uSun2;
uniform float uLimb;
uniform float uA;
varying vec2 vUv;
void main() {
  vec2 p = (vUv - 0.5) * 3.6;
  float r = length(p) / uLimb;
  if (r < 0.985) discard;
  float x = r - 1.0;
  float a = 0.5 * exp(-x * 11.0) + 0.14 * exp(-x * 2.6);
  a *= (0.35 + 0.65 * max(0.0, dot(p / max(length(p), 1e-4), uSun2)));
  a *= smoothstep(0.985, 1.004, r) * smoothstep(1.75, 1.45, r) * uA;
  gl_FragColor = vec4(uCol * a, a);
}`;

const BODY_VS = /* glsl */`
varying vec3 vBody;
void main() { vBody = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
// marker ring (dashed) + completion ping, drawn on a cap around the south pole
const MARK_FS = /* glsl */`
uniform vec3 uCol;
uniform float uMarkR;
uniform float uMarkA;
uniform float uPingR;
uniform float uPingA;
uniform float uDash;
varying vec3 vBody;
void main() {
  vec3 b = normalize(vBody);
  float ang = acos(clamp(-b.y, -1.0, 1.0));
  float fw = fwidth(ang) * 1.2;
  float ring = 1.0 - smoothstep(0.0012, 0.0012 + fw, abs(ang - uMarkR));
  float az = atan(b.z, b.x) * (36.0 / 6.283185307) + uDash;
  float fa = fwidth(az);
  float dash = smoothstep(0.25 - fa, 0.25 + fa, abs(fract(az) - 0.5));
  float ping = (1.0 - smoothstep(0.0, 0.006 + fw, abs(ang - uPingR))) * uPingA;
  float a = ring * dash * uMarkA + ping;
  if (a < 0.002) discard;
  gl_FragColor = vec4(uCol * a, a);
}`;

/* ── Geometry helpers ────────────────────────────────────────────── */
// One printed bead: an elliptical tube around the dome axis. Indices run along the arc,
// so setDrawRange() can show a ring that is only partly printed.
function ringGeometry(THREE, r, hw, hh, segs, rad) {
  const pos = new Float32Array((segs + 1) * (rad + 1) * 3), nor = new Float32Array(pos.length);
  let p = 0;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * TAU, ca = Math.cos(a), sa = Math.sin(a);
    for (let j = 0; j <= rad; j++) {
      const b = (j / rad) * TAU, cb = Math.cos(b), sb = Math.sin(b);
      const rr = r + hw * cb;
      pos[p] = rr * ca; pos[p + 1] = hh * sb; pos[p + 2] = rr * sa;
      let nx = cb / hw, ny = sb / hh;
      const l = Math.hypot(nx, ny) || 1; nx /= l; ny /= l;
      nor[p] = nx * ca; nor[p + 1] = ny; nor[p + 2] = nx * sa;
      p += 3;
    }
  }
  const idx = new Uint16Array(segs * rad * 6);
  let k = 0;
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < rad; j++) {
      const a = i * (rad + 1) + j, b = (i + 1) * (rad + 1) + j, c = b + 1, d = a + 1;
      idx[k++] = a; idx[k++] = d; idx[k++] = b;
      idx[k++] = b; idx[k++] = d; idx[k++] = c;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.userData.perSeg = rad * 6;
  return g;
}

function glowTexture(THREE) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.15, 'rgba(255,255,255,0.7)');
  gr.addColorStop(0.4, 'rgba(255,255,255,0.18)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/* ── One figure ──────────────────────────────────────────────────── */
function mount(el, THREE) {
  const nodes = [];
  const cleanups = [];
  // With a pre-rendered video (assets/fx/fx-video.js) the video is the still: no poster canvas, and the
  // renderer is only made when the visitor touches the card (wake). `revealed`: its canvas is shown.
  const VID = !CAP && !!(window.FXVideo && window.FXVideo.has(el));
  const video = VID ? window.FXVideo.video(el) : null;
  let wantLive = !VID, warm = false, revealed = false;
  // what the visitor did before the live scene was shown (applied on top of the video's frame)
  let preYaw = 0, prePitch = 0, preInput = false, preZoom = null;
  // `canvas` is whatever fills the figure's slot: the live WebGL canvas, or (without a video) the poster,
  // a 2D snapshot of the last frame while there is no live context; see build() and release().
  // `live`: the renderer's canvas is in the card and may draw.
  let renderer = null, canvas = null, poster = null, disposed = false, live = false;
  let follow = 0, followVfc = false;
  el.__moon3dDispose = () => {
    disposed = true;
    cleanups.forEach((f) => { try { f(); } catch (_) { /* ignore */ } });
    nodes.forEach((n) => n.remove());
    if (canvas) canvas.remove();
    if (renderer) { try { renderer.dispose(); renderer.forceContextLoss(); } catch (_) { /* ignore */ } }
    if (VID) el.style.cursor = '';
  };
  const on = (t, type, fn, opt) => { t.addEventListener(type, fn, opt); cleanups.push(() => t.removeEventListener(type, fn, opt)); };

  /* Colours */
  const cs = getComputedStyle(el);
  const css = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
  const accentCss = css('--fx-accent', '#b9a8ff');
  const accent = new THREE.Color().setStyle(accentCss);
  const concrete = new THREE.Color().setStyle(css('--fx-concrete', '#cfc8bb'));
  const srgb = (c, k, a) => {
    const s = c.clone().convertLinearToSRGB();
    const f = (v) => Math.round(clamp(v * k, 0, 1) * 255);
    return `rgba(${f(s.r)},${f(s.g)},${f(s.b)},${a})`;
  };
  const bgC = new THREE.Color().setStyle(css('--fx-bg', '#0c1c2c'));

  /* DOM */
  const LABEL = 'The Moon, rendered from NASA orbiter imagery and laser-altimeter relief, with an illustrative 3D-printed habitat dome near the south pole. Drag, or use the arrow keys, to turn it.';
  const SKY = 'border-radius:inherit;background:' +
    `radial-gradient(38% 30% at 14% 16%, ${srgb(accent, 1, 0.08)}, transparent 72%),` +
    `radial-gradient(120% 95% at 50% 48%, ${srgb(bgC, 1.25, 1)} 0%, ${srgb(bgC, 1, 1)} 42%, ${srgb(bgC, 0.42, 1)} 100%)`;
  function makeCanvas() {               // made off the page; build() puts it in the card
    const cv = document.createElement('canvas');
    cv.tabIndex = 0;
    cv.setAttribute('role', 'img');
    cv.setAttribute('aria-label', LABEL);
    cv.style.cssText = 'cursor:grab;outline:none;touch-action:pan-y;' + SKY;
    bindCanvas(cv);
    return cv;
  }
  if (!VID && !CAP) {
    // first in the figure, under the hint, label and buttons: the sky gradient until the first frame
    poster = document.createElement('canvas');
    poster.setAttribute('role', 'img');
    poster.setAttribute('aria-label', LABEL);
    poster.style.cssText = SKY;
    el.appendChild(poster); canvas = poster;
  }
  if (VID) el.style.cursor = 'grab';    // the video can be dragged too: the drag carries into the live scene

  const hint = document.createElement('div');
  hint.className = 'fx-hint';
  hint.textContent = 'Drag to turn the Moon';
  hint.style.transition = 'opacity .6s';
  el.appendChild(hint); nodes.push(hint);

  // site label: a leader line from the dome to a small pill, outside the disc when it fits. Live HTML
  // over the video too (kept out of the render, so it stays crisp at any card size); over the video it
  // follows the video's frame (followTag()).
  const tag = document.createElement('div');
  tag.setAttribute('aria-hidden', 'true');
  tag.style.cssText = 'position:absolute;inset:0;z-index:2;pointer-events:none;opacity:0;transition:opacity .4s';
  if (CAP) tag.setAttribute('data-cap-hide', '');
  const lead = document.createElement('div');
  lead.style.cssText = 'position:absolute;left:0;top:0;height:1px;background:var(--fx-accent);opacity:.85;transform-origin:0 50%;will-change:transform';
  const dot = document.createElement('div');
  dot.style.cssText = 'position:absolute;left:-2.5px;top:-2.5px;width:5px;height:5px;border-radius:50%;background:var(--fx-accent);will-change:transform';
  const tagTx = document.createElement('div');
  tagTx.style.cssText = 'position:absolute;left:0;top:0;white-space:nowrap;font:600 12px/1.25 var(--display);color:var(--fx-ink);' +
    'background:rgba(10,22,34,.62);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);padding:5px 9px 6px;border-radius:8px;will-change:transform';
  const tagSub = document.createElement('span');
  tagSub.style.cssText = 'display:block;font-weight:500;font-size:11px;color:var(--fx-muted)';
  tagSub.textContent = 'illustrative · south pole';
  tagTx.append('3D-printed habitat', tagSub);
  tag.append(lead, dot, tagTx);
  el.appendChild(tag); nodes.push(tag);
  let tagW = 0, tagH = 0;

  const ui = document.createElement('div');
  ui.className = 'fx-ui';
  ui.style.pointerEvents = 'none';
  const flyBtn = document.createElement('button');
  flyBtn.type = 'button';
  flyBtn.className = 'fx-btn ghost';
  flyBtn.textContent = 'Fly to the habitat';
  flyBtn.setAttribute('aria-pressed', 'false');
  flyBtn.style.cssText = 'pointer-events:auto;background:rgba(10,22,34,.5);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14)';
  const credit = document.createElement('a');
  credit.className = 'fx-label';
  credit.href = 'https://svs.gsfc.nasa.gov/4720';
  credit.target = '_blank';
  credit.rel = 'noopener';
  credit.textContent = 'Imagery: NASA SVS';
  credit.title = 'NASA Scientific Visualization Studio, CGI Moon Kit (LRO camera colour, LOLA elevation)';
  credit.style.cssText = 'margin-left:auto;pointer-events:auto;font-size:11px;color:var(--fx-muted);opacity:.8;text-decoration:none;text-shadow:0 1px 6px rgba(0,0,0,.8)';
  ui.append(flyBtn, credit);
  el.appendChild(ui); nodes.push(ui);
  let flyShown = false;
  function setFly(z) {                  // the button says what a press will do
    if (z === flyShown) return;
    flyShown = z;
    flyBtn.textContent = z ? 'Whole Moon' : 'Fly to the habitat';
    flyBtn.setAttribute('aria-pressed', z ? 'true' : 'false');
  }

  /* Renderer (made by build(), again each time the card comes back near the screen) */
  let shaderFailed = false;
  function createRenderer() {
    renderer = new THREE.WebGLRenderer({ canvas: makeCanvas(), antialias: true, alpha: true, powerPreference: 'default' });
    if (!renderer.capabilities.isWebGL2) throw new Error('WebGL2 unavailable');
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.debug.onShaderError = () => { shaderFailed = true; };
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV0, 4 / 3, 0.005, 200);

  const SUN = new THREE.Vector3(-0.85, -0.05, 0.55).normalize();
  const EARTH = new THREE.Vector3(0.62, 0.3, 0.72).normalize();
  const SUN_I = 1.25;

  /* Stars */
  const NS = 1100;
  const sp = new Float32Array(NS * 3), ss = new Float32Array(NS), sc = new Float32Array(NS * 3), sph = new Float32Array(NS);
  let seed = 0x5eed;
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let i = 0; i < NS; i++) {
    const z = rnd() * 2 - 1, a = rnd() * TAU, r = Math.sqrt(1 - z * z);
    sp[i * 3] = r * Math.cos(a) * 60; sp[i * 3 + 1] = z * 60; sp[i * 3 + 2] = r * Math.sin(a) * 60;
    const m = Math.pow(rnd(), 3.4);
    ss[i] = 1.1 + m * 3.2;
    const t = rnd(), k = 0.16 + 0.84 * m;
    const c = t < 0.3 ? [0.75, 0.85, 1] : t < 0.85 ? [1, 1, 1] : [1, 0.86, 0.7];
    sc[i * 3] = c[0] * k; sc[i * 3 + 1] = c[1] * k; sc[i * 3 + 2] = c[2] * k;
    sph[i] = rnd();
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  sg.setAttribute('aSize', new THREE.BufferAttribute(ss, 1));
  sg.setAttribute('aCol', new THREE.BufferAttribute(sc, 3));
  sg.setAttribute('aPh', new THREE.BufferAttribute(sph, 1));
  const starMat = new THREE.ShaderMaterial({
    uniforms: { uPx: { value: 1 }, uTime: { value: 0 }, uTw: { value: 1 }, uLoop: { value: 0 } },
    vertexShader: STAR_VS, fragmentShader: STAR_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  });
  const stars = new THREE.Points(sg, starMat);
  stars.renderOrder = -10;
  stars.frustumCulled = false;
  scene.add(stars);

  /* Moon */
  const moonGroup = new THREE.Group();
  moonGroup.rotation.order = 'XYZ';
  scene.add(moonGroup);
  const moonU = {
    uColor: { value: null }, uNormal: { value: null }, uCapC: { value: null }, uCapN: { value: null },
    uRot: { value: new THREE.Matrix3() },
    uSun: { value: SUN }, uEarth: { value: EARTH },
    uSunCol: { value: new THREE.Color(1.0, 0.97, 0.92).multiplyScalar(SUN_I) },
    uEarthCol: { value: new THREE.Color(0.5, 0.62, 1.0).lerp(accent, 0.2).multiplyScalar(0.032) },
    uRimCol: { value: accent.clone().multiplyScalar(0.05) },
    uNScale: { value: 0.8 }, uFade: { value: 0 }, uDetail: { value: 0 },
  };
  const moonMat = new THREE.ShaderMaterial({ uniforms: moonU, vertexShader: MOON_VS, fragmentShader: MOON_FS, transparent: true });
  const moon = new THREE.Mesh(new THREE.SphereGeometry(1, 192, 96), moonMat);
  moon.visible = false;
  moonGroup.add(moon);

  const haloU = { uCol: { value: accent.clone() }, uSun2: { value: new THREE.Vector2(-1, 0) }, uLimb: { value: 1.02 }, uA: { value: 0 } };
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 3.6), new THREE.ShaderMaterial({
    uniforms: haloU, vertexShader: UV_VS, fragmentShader: HALO_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  }));
  halo.renderOrder = -9;
  scene.add(halo);

  /* Lights for the dome and printer (the regolith shades itself) */
  const sun = new THREE.DirectionalLight(0xfff6ea, SUN_I * Math.PI);
  sun.castShadow = true;
  sun.shadow.mapSize.setScalar(CAP ? 2048 : 1024);
  Object.assign(sun.shadow.camera, { left: -0.32, right: 0.32, top: 0.32, bottom: -0.32, near: 0.6, far: 2.6 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0004;
  sun.shadow.radius = 2;
  scene.add(sun, sun.target);
  scene.add(new THREE.AmbientLight(new THREE.Color(0.55, 0.65, 1.0).lerp(accent, 0.3), 0.22));

  /* Habitat site at the south pole (Shackleton crater rim, ~89.9° S) */
  const site = new THREE.Group();
  site.position.set(0, -1, 0);
  site.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI); // local +y points outward
  moonGroup.add(site);

  const shadowCap = new THREE.Mesh(new THREE.SphereGeometry(1.001, 96, 10, 0, TAU, Math.PI - 0.42, 0.42),
    new THREE.ShadowMaterial({ opacity: 0.85, depthWrite: false }));
  shadowCap.receiveShadow = true;
  shadowCap.renderOrder = 1;
  moonGroup.add(shadowCap);

  const markU = { uCol: { value: accent.clone() }, uMarkR: { value: 0.15 }, uMarkA: { value: 0.75 }, uPingR: { value: 0 }, uPingA: { value: 0 }, uDash: { value: 0 } };
  const marker = new THREE.Mesh(new THREE.SphereGeometry(1.0016, 128, 10, 0, TAU, Math.PI - 0.38, 0.38), new THREE.ShaderMaterial({
    uniforms: markU, vertexShader: BODY_VS, fragmentShader: MARK_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  }));
  marker.renderOrder = 2;
  moonGroup.add(marker);

  // printed rings
  const layers = [];
  const layerY = new Float32Array(NL), layerR = new Float32Array(NL);
  const wet = concrete.clone().multiplyScalar(0.5);
  for (let k = 0; k < NL; k++) {
    const y = (k + 0.5) / NL;
    layerY[k] = y * DOME_H;
    layerR[k] = Math.max(LAYER * 0.55, DOME_R * Math.pow(1 - Math.pow(y, 2.25), 0.55));
    const segs = 72, hw = LAYER * 0.62, hh = LAYER * 0.56;
    const mat = new THREE.MeshStandardMaterial({ color: concrete, roughness: 0.93, metalness: 0, emissive: accent, emissiveIntensity: 0 });
    const mesh = new THREE.Mesh(ringGeometry(THREE, layerR[k], hw, hh, segs, 8), mat);
    mesh.position.y = layerY[k];
    mesh.castShadow = true;
    const gmat = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const glow = new THREE.Mesh(ringGeometry(THREE, layerR[k], hw * 2.3, hh * 2.1, segs, 8), gmat);
    glow.position.y = layerY[k];
    glow.renderOrder = 3;
    site.add(mesh, glow);
    layers.push({ mesh, mat, glow, gmat, segs, at: -9 });
  }

  // printer: a tripod with a drop tube and a slewing arm
  const metal = new THREE.MeshStandardMaterial({ color: 0x9aa6b4, roughness: 0.5, metalness: 0.25 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3a4552, roughness: 0.6, metalness: 0.2 });
  const unitCyl = new THREE.CylinderGeometry(1, 1, 1, 8);
  const apex = new THREE.Vector3(0, APEX, 0);
  for (let i = 0; i < 3; i++) {
    const a = Math.PI / 2 + (i * TAU) / 3, foot = new THREE.Vector3(Math.cos(a) * LEG_R, 0, Math.sin(a) * LEG_R);
    const leg = new THREE.Mesh(unitCyl, metal);
    leg.scale.set(0.0014, foot.distanceTo(apex), 0.0014);
    leg.position.copy(foot).add(apex).multiplyScalar(0.5);
    leg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), apex.clone().sub(foot).normalize());
    leg.castShadow = true;
    site.add(leg);
    const pad = new THREE.Mesh(unitCyl, dark);
    pad.scale.set(0.004, 0.0015, 0.004);
    pad.position.copy(foot);
    site.add(pad);
  }
  const hub = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.005, 0.008), dark);
  hub.position.copy(apex);
  hub.castShadow = true;
  site.add(hub);
  const tube = new THREE.Mesh(unitCyl, metal);
  tube.castShadow = true;
  site.add(tube);
  const arm = new THREE.Group();
  const armBar = new THREE.Mesh(new THREE.BoxGeometry(1, 0.0018, 0.0018), metal);
  armBar.castShadow = true;
  const nozzle = new THREE.Mesh(new THREE.ConeGeometry(0.0024, 0.007, 10), dark);
  nozzle.rotation.x = Math.PI;
  nozzle.castShadow = true;
  arm.add(armBar, nozzle);
  site.add(arm);

  const glowTex = glowTexture(THREE);
  const sprite = (color, order) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, sizeAttenuation: false, toneMapped: false }));
    s.renderOrder = order;
    site.add(s);
    return s;
  };
  const spark = sprite(accent, 4), sparkCore = sprite(0xffffff, 5), beacon = sprite(accent, 4);
  beacon.position.set(0, APEX + 0.006, 0);

  /* State */
  let W = 0, H = 0, rW = 0, rH = 0, Rpx = 100, camD = 4.8;
  let yaw = YAW0, pitch = PITCH0, yawVel = OMEGA0, pitchVel = 0, coast = 0;
  let zoomOn = false, zoomLin = 0, zoomT = 0, zoomElev = 0.5;
  let reduced = REDUCED.matches;
  let clock = 0, lastInput = -99, fade = 0, ready = false;
  let prog = reduced ? NL : 0, phase = reduced ? 'done' : 'print', phaseT = 0, doneAt = -99, domeFade = 1;
  let onScreen = false, raf = 0, last = 0, pending = 0;
  let dragging = false, pid = -1, lx = 0, ly = 0, lt = 0, vx = 0, vy = 0, moved = 0, lastMoveT = 0, dragType = 'mouse';
  let focusKbd = false;

  const v3 = new THREE.Vector3(), v3b = new THREE.Vector3(), siteW = new THREE.Vector3(), tmpQ = new THREE.Quaternion();
  const camPos = new THREE.Vector3(), camTgt = new THREE.Vector3(), camUp = new THREE.Vector3();
  const home = new THREE.Vector3(), closeP = new THREE.Vector3(), closeT = new THREE.Vector3(), back = new THREE.Vector3();
  const Y = new THREE.Vector3(0, 1, 0), Zp = new THREE.Vector3(0, 0, 1);

  /* Adaptive quality: once the live scene shows, if frames come slower than ~45 fps (median over about
     a second), lower the pixel ratio a step at a time; at 1× also drop the close-up's procedural craters
     and halve the shadow map. Same context throughout. If a step did not help (not limited by the GPU,
     or the screen runs at 30 Hz to save power), it stops there rather than blur the figure for nothing. */
  const QDPR = [2, 1.5, 1.25, 1, 0.8];
  let qLevel = 0, qDpr = 2, qLow = false, qPrev = 0, qHold = 0, qMed = 0, qDone = false;
  const qTimes = [];
  function qReset() { qTimes.length = 0; qPrev = 0; qHold = 30; }
  function qualityTick(now) {
    if (qDone || qLevel >= QDPR.length - 1 || !renderer) return;
    if (qPrev && now - qPrev < 250) { if (qHold > 0) qHold--; else qTimes.push(now - qPrev); }
    qPrev = now;
    if (qTimes.length < 60) return;
    const s = qTimes.slice().sort((a, b) => a - b), med = s[s.length >> 1];
    qTimes.length = 0;
    if (med <= 22) return;
    if (qMed && med > qMed * 0.9) { qDone = true; return; }
    qMed = med;
    const cur = renderer.getPixelRatio();
    while (qLevel < QDPR.length - 1) { qLevel++; if (QDPR[qLevel] < cur - 0.01 || qLevel >= 3) break; }
    qDpr = QDPR[qLevel];
    if (qLevel >= 3 && !qLow) {
      qLow = true;
      sun.shadow.mapSize.setScalar(512);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    }
    layout();
    qHold = 30;
  }

  /* Layout */
  function layout() {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return false;
    W = w; H = h;
    camera.aspect = W / H;
    // globe radius ≈ 0.4 × height (less if the card is narrow; not over a video, which is framed so)
    const fitK = 0.8 * Math.min(1, (W / H) / 1.2) * (!VID && !CAP && W < 420 ? 0.92 : 1);
    const t = Math.tan((FOV0 * Math.PI) / 360);
    camD = Math.sqrt(1 + 1 / ((fitK * t) * (fitK * t)));
    Rpx = (fitK * H) / 2;
    if (!renderer) return false;
    // phones get at most 1.5× (over a video judged by the screen, not the card: a laptop's card is
    // under 640 px but should be as sharp as the video; adaptive quality steps down if it can't keep up)
    const small = (VID ? (window.innerWidth || w) : Math.min(w, window.innerWidth || w)) < 640;
    const dpr = CAP ? (CAP.dpr || 2) : Math.min(window.devicePixelRatio || 1, small ? 1.5 : 2, qDpr);
    const changed = w !== rW || h !== rH || renderer.getPixelRatio() !== dpr;
    if (changed) {
      rW = w; rH = h;
      renderer.setPixelRatio(dpr);
      renderer.setSize(W, H, false);
      starMat.uniforms.uPx.value = dpr;
    }
    return changed;
  }

  /* Dome animation (`force`: the attract loop, which prints whatever the view) */
  function stepDome(dt, visible, force) {
    if (reduced && !force) { prog = NL; phase = 'done'; domeFade = 1; return; }
    phaseT += dt;
    if (phase === 'print') {
      if (!force && (!visible || !ready || fade < 0.6)) return;
      const before = prog;
      prog = Math.min(NL, prog + dt * RATE * (prog < 1 ? 0.8 : 1));
      for (let k = Math.floor(before); k < Math.floor(prog); k++) layers[k].at = clock;
      if (prog >= NL) { phase = 'done'; phaseT = 0; doneAt = clock; }
    } else if (phase === 'done') {
      if (phaseT > HOLD && visible) { phase = 'fade'; phaseT = 0; }
    } else if (phase === 'fade') {
      domeFade = 1 - smooth(0, 0.9, phaseT);
      if (phaseT > 1) { phase = 'print'; phaseT = 0; prog = 0; domeFade = 1; layers.forEach((L) => { L.at = -9; }); }
    }
  }
  function domeReset() {
    phase = 'print'; prog = 0; phaseT = 0; domeFade = 1; doneAt = -99;
    layers.forEach((L) => { L.at = -9; });
  }

  /* Attract loop. A pure function of the loop frame (zoom and turn from tables) plus the dome's own
     state machine, so the live scene can replay it to any frame of the video. The loop is exactly one
     print cycle long, and the star twinkle, marker dashes and beacon run whole cycles per loop. */
  const inF = Math.round(DEMO_IN * 60), outF = Math.round(DEMO_OUT * 60);
  let demoP = 0, demoC = 0, posterF = 0, yawD = 0, loopT = 0, dashV = 0.6, beaconP = 1.7;
  let demoZoom = null, demoYaw = null;
  {
    const dt = 1 / 60;
    clock = 0; domeReset();
    let n = 0, left = false;
    for (; n < 6000; n++) { clock += dt; stepDome(dt, true, true); if (phase !== 'print') left = true; else if (left) break; }
    demoP = n + 1;                      // after demoP steps the dome is back at the start of a print
    clock = 0; domeReset();
    if (reduced) { prog = NL; phase = 'done'; }
    loopT = demoP / 60;
    demoZoom = new Float32Array(demoP); demoYaw = new Float64Array(demoP);
    const w = new Float64Array(demoP);
    let z = 0, sum = 0;
    for (let c = 0; c < demoP; c++) {
      if (c > 0) z = clamp(z + ((c >= inF && c < outF) ? 1 : -1) * dt / 1.7, 0, 1);
      demoZoom[c] = z;
      w[c] = 1 + (DEMO_ORBIT - 1) * ease(z);
      sum += w[c];
    }
    const K = TAU / sum;                // one full turn per loop
    for (let c = 1; c < demoP; c++) demoYaw[c] = demoYaw[c - 1] + w[c] * K;
    posterF = Math.round(DEMO_POSTER * 60) % demoP;
    yawD = YAW0 - demoYaw[posterF];     // the poster shows the Moon's usual face
    dashV = Math.max(1, Math.round(0.6 * loopT)) / loopT;
    beaconP = loopT / Math.max(1, Math.round(loopT / 1.7));
    starMat.uniforms.uLoop.value = loopT;
  }
  function demoPose(c) {
    const pc = (c + demoP - 1) % demoP;
    zoomOn = c >= inF && c < outF;
    zoomLin = demoZoom[c]; zoomT = ease(zoomLin);
    yaw = yawD + demoYaw[c];
    let d = demoYaw[c] - demoYaw[pc];
    if (d < 0) d += TAU;
    yawVel = d * 60;
    pitch = PITCH0; pitchVel = 0; zoomElev = 0.5; fade = 1;
  }
  function demoStep() {
    demoC = (demoC + 1) % demoP;
    clock += 1 / 60;
    stepDome(1 / 60, true, true);
    demoPose(demoC);
  }
  // the capture's start: one frame before the video's first (capture.mjs steps the clock, then shoots)
  function demoBegin() {
    clock = 0; domeReset(); demoC = 0; demoPose(0);
    const n = (posterF - 1 + demoP) % demoP;
    for (let i = 0; i < n; i++) demoStep();
    lastInput = -99;
  }
  const videoFrame = (t) => Math.round(Math.max(0, t) * 60) % demoP;
  // the state on the video's frame at time t: replay the capture to it
  function syncToVideo() {
    const n = videoFrame(window.FXVideo.time(el));
    demoBegin();
    for (let i = 0; i <= n; i++) demoStep();
    if (reduced) { prog = NL; phase = 'done'; domeFade = 1; yawVel = 0; }
  }

  function applyDome(lit, facing) {
    const m = Math.min(NL, Math.floor(prog)), frac = prog - m;
    const fadeTr = domeFade < 0.999;
    for (let k = 0; k < NL; k++) {
      const L = layers[k];
      const partial = k === m && frac > 0.0005;
      const show = k < m || partial;
      L.mesh.visible = show;
      L.glow.visible = false;
      if (!show) continue;
      const segsShown = partial ? Math.max(1, Math.floor(frac * L.segs)) : L.segs;
      const cnt = segsShown * L.mesh.geometry.userData.perSeg;
      L.mesh.geometry.setDrawRange(0, cnt);
      L.glow.geometry.setDrawRange(0, cnt);
      const g = reduced ? 0 : partial ? 1 : Math.exp(-(clock - L.at) / 0.7);
      L.mat.color.copy(concrete).lerp(wet, g * 0.8);
      L.mat.emissiveIntensity = g * 1.6;
      if (L.mat.transparent !== fadeTr) { L.mat.transparent = fadeTr; L.mat.needsUpdate = true; }
      L.mat.opacity = domeFade;
      if (g > 0.02 && !fadeTr) { L.glow.visible = true; L.gmat.opacity = 0.15 * g * (0.55 + 0.45 * lit); }
    }
    // printer arm and nozzle
    const printing = phase === 'print' && m < NL;
    const A0 = 0.6;
    let armY, armR, ang;
    if (printing) {
      armR = layerR[m]; ang = A0 + frac * TAU;
      armY = layerY[m] + LAYER * 0.7 + 0.0035;
    } else {
      const t = reduced ? 1 : smooth(0, 1.4, clock - doneAt);
      armR = layerR[NL - 1] * (1 - t) + 0.006 * t; ang = A0;
      armY = (layerY[NL - 1] + LAYER * 0.7 + 0.0035) * (1 - t) + (APEX - 0.006) * t;
    }
    arm.position.set(0, armY, 0);
    arm.rotation.y = -ang;
    armBar.scale.x = Math.max(0.002, armR);
    armBar.position.x = armR / 2;
    nozzle.position.set(armR, -0.0035, 0);
    const tl = Math.max(0.001, APEX - armY);
    tube.scale.set(0.0012, tl, 0.0012);
    tube.position.set(0, armY + tl / 2, 0);
    const showSpark = printing && frac > 0.0005 && facing > 0.04;
    spark.visible = sparkCore.visible = showSpark;
    if (showSpark) {
      spark.position.set(layerR[m] * Math.cos(ang), layerY[m] + LAYER * 0.3, layerR[m] * Math.sin(ang));
      sparkCore.position.copy(spark.position);
      const fl = 0.8 + 0.2 * Math.sin(clock * 37) * Math.sin(clock * 23);
      const zs = 0.0105 * (1 + zoomT * 1.6) * fl;
      spark.scale.set(zs, zs, 1);
      sparkCore.scale.set(zs * 0.32, zs * 0.32, 1);
    }
    beacon.visible = !printing && domeFade > 0.5 && facing > 0.04;
    if (beacon.visible) {
      const ph = reduced ? 0.3 : (clock % beaconP);
      const pulse = 0.25 + 0.75 * Math.exp(-ph / 0.22);
      const zs = (0.004 + 0.006 * pulse) * (1 + zoomT * 1.4);
      beacon.scale.set(zs, zs, 1);
      beacon.material.opacity = 0.5 + 0.5 * pulse;
    }
    // completion ping
    const pa = clock - doneAt;
    if (!reduced && pa >= 0 && pa < 2.4) {
      const e = 1 - Math.pow(1 - pa / 2.4, 3);
      markU.uPingR.value = 0.05 + 0.3 * e;
      markU.uPingA.value = 0.9 * Math.pow(1 - pa / 2.4, 2);
    } else markU.uPingA.value = 0;
  }

  /* Camera */
  function placeCamera() {
    moonGroup.rotation.set(pitch, yaw, 0);
    moonGroup.updateMatrixWorld(true);
    siteW.set(0, -1, 0).applyQuaternion(moonGroup.quaternion);
    home.set(0, 0, camD);
    // close-up: above the dome, coming in from our side
    back.copy(Zp).addScaledVector(siteW, -Zp.dot(siteW));
    if (back.lengthSq() < 1e-6) back.copy(Y).addScaledVector(siteW, -Y.dot(siteW));
    back.normalize();
    const dist = 0.5;
    closeP.copy(siteW).addScaledVector(siteW, Math.sin(zoomElev) * dist).addScaledVector(back, Math.cos(zoomElev) * dist);
    closeT.copy(siteW).multiplyScalar(1 + DOME_H * 0.75);
    const t = zoomT;
    camPos.lerpVectors(home, closeP, t);
    const rmin = 1.02 + 0.06 * Math.sin(Math.PI * t);
    if (camPos.length() < rmin) camPos.setLength(rmin);
    camTgt.set(0, -0.1 * (1 - t), 0).lerp(closeT, t);
    camUp.copy(Y).lerp(siteW, t).normalize();
    camera.position.copy(camPos);
    camera.up.copy(camUp);
    camera.lookAt(camTgt);
    camera.fov = FOV0 + (FOV1 - FOV0) * t;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }
  // does the site face us?
  function facingNow() { v3.copy(camera.position).sub(siteW).normalize(); return siteW.dot(v3); }

  function render(force) {              // force: build()'s off-page first draw, or before a reveal
    if (disposed || !W || !renderer || !(live || force)) return;
    if (VID && !revealed && !force) return;
    placeCamera();
    moonU.uRot.value.setFromMatrix4(moonGroup.matrixWorld);
    moonU.uDetail.value = qLow ? 0 : zoomT;
    moonU.uNScale.value = 0.8 + 0.2 * zoomT;
    moonU.uFade.value = fade;
    moonMat.transparent = fade < 1;
    // the sun follows the site so its shadow map stays tight around the dome
    sun.position.copy(siteW).addScaledVector(SUN, 1.6);
    sun.target.position.copy(siteW);
    sun.target.updateMatrixWorld();
    const lit = smooth(-0.02, 0.15, siteW.dot(SUN));
    shadowCap.material.opacity = 0.85 * lit;
    // halo billboard
    halo.quaternion.copy(camera.quaternion);
    const dl = camera.position.length();
    haloU.uLimb.value = dl > 1.05 ? dl / Math.sqrt(dl * dl - 1) : 1;
    v3.copy(SUN).applyQuaternion(tmpQ.copy(camera.quaternion).invert());
    haloU.uSun2.value.set(v3.x, v3.y).normalize();
    haloU.uA.value = 0.55 * fade * (1 - zoomT);
    starMat.uniforms.uTime.value = clock;
    starMat.uniforms.uTw.value = reduced ? 0 : 1;
    markU.uDash.value = reduced ? 0 : (clock * dashV) % 1;
    markU.uMarkA.value = 0.7 * fade * (1 - 0.45 * zoomT) * domeFade;
    const facing = facingNow();
    site.visible = facing > -0.35 && fade > 0.4;
    marker.visible = fade > 0.4;
    applyDome(lit, facing);
    renderer.render(scene, camera);
    if (shaderFailed) { shaderFailed = false; fallback(el, 'shader compile error'); return; }
    placeTag(facing);
  }

  function placeTag(facing) {
    v3b.set(0, zoomT > 0.5 ? DOME_H * 1.05 : APEX * 0.6, 0);
    site.localToWorld(v3b);
    v3b.project(camera);
    const show = (VID && !revealed ? true : ready && fade > 0.5) && facing > 0.12 && v3b.z < 1;
    tag.style.opacity = show ? '1' : '0';
    if (!show) return;
    if (!tagW) { tagW = tagTx.offsetWidth; tagH = tagTx.offsetHeight; }
    const ax = (v3b.x * 0.5 + 0.5) * W, ay = (-v3b.y * 0.5 + 0.5) * H;
    let tx = 0, ty = ay - 10, right = true, placed = false;
    if (zoomT < 0.5) {
      // outside the limb, level with the site, if there is room on either side
      v3.set(0, 0, 0).project(camera);
      const cx = (v3.x * 0.5 + 0.5) * W, cy = (-v3.y * 0.5 + 0.5) * H;
      const dl = camera.position.length();
      const rl = (H / 2) / Math.tan((camera.fov * Math.PI) / 360) / Math.sqrt(Math.max(1e-3, dl * dl - 1));
      const dy = ty - cy, half = Math.sqrt(Math.max(0, rl * rl - dy * dy));
      if (cx + half + 16 + tagW <= W - 10) { tx = Math.max(cx + half + 16, ax + 30); placed = true; }
      else if (cx - half - 16 - tagW >= 10) { tx = Math.min(cx - half - 16, ax - 30); right = false; placed = true; }
    }
    if (!placed) {
      const off = zoomT > 0.5 ? 64 : 30;
      ty = ay - off * 0.85;
      right = ax + off + tagW <= W - 10;
      tx = right ? ax + off : ax - off;
    }
    ty = clamp(ty, tagH / 2 + 36, H - tagH / 2 - 60);
    const bx = clamp(right ? tx : tx - tagW, 8, W - tagW - 8);
    tx = right ? bx : bx + tagW;
    const dx = tx - ax, dy2 = ty - ay;
    lead.style.width = `${Math.hypot(dx, dy2).toFixed(1)}px`;
    lead.style.transform = `translate(${ax.toFixed(1)}px,${ay.toFixed(1)}px) rotate(${Math.atan2(dy2, dx).toFixed(4)}rad)`;
    dot.style.transform = `translate(${ax.toFixed(1)}px,${ay.toFixed(1)}px)`;
    tagTx.style.transform = `translate(${bx.toFixed(1)}px,${(ty - tagH / 2).toFixed(1)}px)`;
  }

  /* Over the video: the label (and the fly button's wording) follow the video's frame. The site sits on
     the Moon's axis, so the label only moves while the camera flies; one cheap update per video frame. */
  function placeFromVideo(t) {
    if (!VID || revealed || disposed || !W) return;
    const c = (posterF + videoFrame(t)) % demoP;
    demoPose(c);
    placeCamera();
    placeTag(facingNow());
    if (preZoom === null) setFly(zoomOn);
  }
  function followTag(now, meta) {
    follow = 0;
    placeFromVideo(meta && isFinite(meta.mediaTime) ? meta.mediaTime : window.FXVideo.time(el));
    armFollow();
  }
  function armFollow() {
    if (follow || !VID || revealed || disposed || !onScreen || document.hidden || video.paused) return;
    followVfc = typeof video.requestVideoFrameCallback === 'function';
    follow = followVfc ? video.requestVideoFrameCallback(followTag) : requestAnimationFrame(followTag);
  }
  function stopFollow() {
    if (!follow) return;
    if (followVfc) video.cancelVideoFrameCallback(follow); else cancelAnimationFrame(follow);
    follow = 0;
  }
  if (VID) {
    const once = () => { placeFromVideo(window.FXVideo.time(el)); armFollow(); };
    ['play', 'playing', 'pause', 'seeked', 'loadeddata'].forEach((type) => on(video, type, once));
  }

  /* Loop */
  let capT0 = null, capN = 0;
  function step(dt) {
    clock += dt;
    if (ready) fade = reduced ? 1 : Math.min(1, fade + dt / 0.9);
    if (!dragging) {
      if (!reduced) {
        const target = OMEGA0 * (1 - 0.6 * zoomT);
        if (coast > 0) coast -= dt;       // just after the video: keep its pace through the cross-fade
        else yawVel += (target - yawVel) * (1 - Math.exp(-dt / 1.1));
        yaw += yawVel * dt;
        pitch += pitchVel * dt;
        pitchVel *= Math.exp(-dt / 0.3);
        if (!zoomOn && clock - lastInput > 3.5) pitch += (PITCH0 - pitch) * (1 - Math.exp(-dt / 2.4));
      }
      pitch = clamp(pitch, PITCH_MIN, PITCH_MAX);
    }
    if (yaw > 1e4 || yaw < -1e4) yaw %= TAU;
    const zt = zoomOn ? 1 : 0;
    if (zoomLin !== zt) zoomLin = reduced ? zt : clamp(zoomLin + ((zt ? 1 : -1) * dt) / 1.7, 0, 1);
    zoomT = ease(zoomLin);
    v3.set(0, -1, 0).applyEuler(moonGroup.rotation);
    stepDome(dt, v3.z > 0.05 || zoomT > 0.5);
  }
  function frame(now) {
    raf = 0;
    if (CAP) {
      // the attract loop on the capture's virtual clock: exactly one loop frame per 1/60 s
      if (capT0 !== null) { const n = Math.round((now - capT0) * 0.06); while (capN < n) { demoStep(); capN++; } }
    } else {
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;
      step(dt);
      qualityTick(now);
    }
    render();
    sync();
  }
  const animating = () => !reduced || zoomLin !== (zoomOn ? 1 : 0) || (ready && fade < 1);
  function shouldRun() { return onScreen && !document.hidden && !disposed && live && W > 0 && (!VID || revealed) && animating(); }
  function sync() {
    if (disposed) return;
    if (shouldRun()) {
      if (!raf) { if (!last || performance.now() - last > 100) { last = performance.now(); qPrev = 0; } raf = requestAnimationFrame(frame); }
    } else if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }
  function requestRender() {
    if (raf || pending || disposed) return;
    pending = requestAnimationFrame(() => { pending = 0; if (!raf) { step(0); render(); } });
  }
  const kick = () => { sync(); if (!raf) requestRender(); };

  /* Input. Drags are taken on the card, so one that starts on the video carries on once the live scene
     shows; keys go to the WebGL canvas (each canvas gets its own listeners, which go with it). */
  function updateFocus() {
    if (!canvas || canvas === poster) return;
    canvas.style.outline = focusKbd && document.activeElement === canvas ? `2px solid ${accentCss}` : 'none';
    canvas.style.outlineOffset = '-4px';
  }
  function setCursor(c) {
    if (VID) el.style.cursor = c;
    if (canvas && canvas !== poster) canvas.style.cursor = c;
  }
  on(el, 'pointerdown', (e) => {
    if (disposed || dragging || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const tg = e.target;
    if (VID ? (tg !== el && tg !== canvas) : (!live || tg !== canvas)) return;
    focusKbd = false; updateFocus();
    dragging = true; pid = e.pointerId; dragType = e.pointerType;
    try { el.setPointerCapture(pid); } catch (_) { /* ignore */ }
    lx = e.clientX; ly = e.clientY; lt = lastMoveT = e.timeStamp; vx = vy = 0; moved = 0;
    setCursor('grabbing');
    lastInput = clock;
  });
  on(el, 'pointermove', (e) => {
    if (!dragging || e.pointerId !== pid) return;
    const dx = e.clientX - lx, dy = e.clientY - ly, dts = Math.max(1, e.timeStamp - lt) / 1000;
    lx = e.clientX; ly = e.clientY; lt = e.timeStamp;
    if (!dx && !dy) return;
    const dyaw = dx * (zoomT > 0.5 ? 1 / (W * 0.55) : 1 / (Rpx * 0.95));
    yaw += dyaw;
    vx += (dyaw / dts - vx) * 0.4;
    let dp = 0;
    if (dragType !== 'touch') { // on touch, vertical moves scroll the page
      if (zoomOn) zoomElev = clamp(zoomElev + dy / (H * 0.9), 0.18, 1.25);
      else {
        dp = dy / (Rpx * 0.95);
        pitch = clamp(pitch + dp, PITCH_MIN, PITCH_MAX);
        vy += (dp / dts - vy) * 0.4;
      }
    }
    if (VID && !revealed) { preYaw += dyaw; prePitch += dp; preInput = true; }
    moved += Math.abs(dx) + Math.abs(dy); lastMoveT = e.timeStamp; lastInput = clock;
    if (moved > 8 && hint.style.opacity !== '0') hint.style.opacity = '0';
    if (!raf) requestRender();
  });
  const endDrag = (e) => {
    if (!dragging || e.pointerId !== pid) return;
    dragging = false; pid = -1;
    setCursor('grab');
    const stale = e.timeStamp - lastMoveT > 90;
    yawVel = reduced || stale ? 0 : clamp(vx, -6, 6);
    pitchVel = reduced || stale || zoomOn ? 0 : clamp(vy, -3, 3);
    coast = 0;
    lastInput = clock;
    kick();
  };
  on(el, 'pointerup', endDrag);
  on(el, 'pointercancel', endDrag);
  function bindCanvas(cv) {
    const on = (t, type, fn) => t.addEventListener(type, fn);
    on(cv, 'keydown', (e) => {
      const k = e.key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'ArrowUp' && k !== 'ArrowDown') return;
      e.preventDefault();
      focusKbd = true; updateFocus();
      lastInput = clock; coast = 0;
      if (k === 'ArrowLeft' || k === 'ArrowRight') {
        const dir = k === 'ArrowRight' ? 1 : -1;
        if (reduced) yaw += dir * 0.16; else yawVel = clamp(yawVel + dir * 0.9, -6, 6);
      } else {
        const dir = k === 'ArrowDown' ? 1 : -1;
        if (zoomOn) zoomElev = clamp(zoomElev + dir * 0.1, 0.18, 1.25);
        else if (reduced) pitch = clamp(pitch + dir * 0.12, PITCH_MIN, PITCH_MAX);
        else pitchVel = clamp(pitchVel + dir * 1.2, -3, 3);
      }
      if (hint.style.opacity !== '0') hint.style.opacity = '0';
      kick();
    });
    on(cv, 'keyup', (e) => { if (e.key === 'Tab') { focusKbd = true; updateFocus(); } });
    on(cv, 'blur', () => { focusKbd = false; updateFocus(); });
    // a canvas we released ourselves (no longer in the card) is ignored here
    on(cv, 'webglcontextlost', (e) => {
      e.preventDefault();
      if (cv !== canvas) return;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (VID) setTimeout(release, 0);  // back to the video until the next touch
    });
    on(cv, 'webglcontextrestored', () => { if (cv === canvas) kick(); });
  }
  on(flyBtn, 'click', () => {
    hint.style.opacity = '0';
    if (VID && !revealed) {             // not live yet: remember it, and say what will happen
      preZoom = !flyShown; preInput = true;
      setFly(preZoom);
      return;
    }
    zoomOn = !zoomOn;
    setFly(zoomOn);
    if (zoomOn) zoomElev = 0.5;
    lastInput = clock; coast = 0;
    kick();
  });

  /* Lifecycle */
  const ro = new ResizeObserver(() => {
    layout(); tagW = 0;
    if (VID && !revealed) placeFromVideo(window.FXVideo.time(el));
    else if (W) requestRender();
  });
  ro.observe(el);
  cleanups.push(() => ro.disconnect());
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) onScreen = en.isIntersecting;
    sync();
    if (onScreen) requestRender();
    if (onScreen) armFollow(); else stopFollow();
  }, { rootMargin: '60px 0px' });
  io.observe(el);
  cleanups.push(() => io.disconnect());
  on(document, 'visibilitychange', () => { sync(); if (document.hidden) stopFollow(); else armFollow(); });
  const onRM = () => {
    reduced = REDUCED.matches;
    if (reduced) { yawVel = 0; pitchVel = 0; fade = ready ? 1 : 0; zoomLin = zoomOn ? 1 : 0; }
    else { yawVel = OMEGA0; phase = 'done'; phaseT = 0; }
    kick();
  };
  if (REDUCED.addEventListener) { REDUCED.addEventListener('change', onRM); cleanups.push(() => REDUCED.removeEventListener('change', onRM)); }
  cleanups.push(() => { if (raf) cancelAnimationFrame(raf); if (pending) cancelAnimationFrame(pending); stopFollow(); });

  /* Showing the live scene over the video */
  function reveal() {
    if (!VID || revealed || !live || !ready || disposed) return;
    revealed = true;
    stopFollow();
    syncToVideo();                      // the frame the video is showing now
    if (preInput) {                     // plus what the visitor did meanwhile
      yaw += preYaw; pitch = clamp(pitch + prePitch, PITCH_MIN, PITCH_MAX);
      if (preZoom !== null) { zoomOn = preZoom; if (zoomOn) zoomElev = 0.5; }
      lastInput = clock;
      if (dragging) yawVel = 0;
    } else coast = 0.6;
    preYaw = prePitch = 0; preInput = false; preZoom = null;
    setFly(zoomOn);
    qReset();
    last = performance.now();
    render(true);
    window.FXVideo.reveal(el, canvas);
    kick();
  }

  // Phones cap live WebGL contexts and drop the oldest, so the context is given back while the card
  // is more than ~2 viewports away and made again within ~1 (over a video: only once touched again).
  // All figure state lives here and is kept; without a video a 2D snapshot of the last frame (same
  // CSS, same slot) stands in for the canvas meanwhile.
  function freeGPU() {
    const all = new Set();
    scene.traverse((o) => {
      if (o.geometry) all.add(o.geometry);
      [].concat(o.material || []).forEach((m) => {
        all.add(m);
        Object.values(m).forEach((v) => { if (v && v.isTexture) all.add(v); });
        if (m.uniforms) Object.values(m.uniforms).forEach((u) => { if (u && u.value && u.value.isTexture) all.add(u.value); });
      });
      if (o.shadow && o.shadow.map) { o.shadow.map.dispose(); o.shadow.map = null; }
    });
    all.forEach((x) => { try { x.dispose(); } catch (_) { /* ignore */ } });   // three.js re-uploads on the next render
  }
  let gen = 0, building = 0, aniso = 1;
  const uploaded = new Set();           // textures already on the current renderer's GPU
  function release() {
    if (disposed) return;
    gen++;                              // also cancels a build() that is queued or still running
    if (VID && (wantLive || warm || revealed)) {
      // back to the video until the next touch
      revealed = false; wantLive = false; warm = false;
      preYaw = prePitch = 0; preInput = false; preZoom = null;
      window.FXVideo.unreveal(el);      // also lets a later hover warm it up again
      placeFromVideo(window.FXVideo.time(el));
      armFollow();
    }
    if (!renderer) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (pending) { cancelAnimationFrame(pending); pending = 0; }
    const r = renderer, cv = r.domElement;
    if (live) {
      if (poster) {
        if (W && !r.getContext().isContextLost()) {
          render();                     // draw now: the drawing buffer can only be read in this task
          if (disposed) return;
          poster.width = cv.width; poster.height = cv.height;
          poster.getContext('2d').drawImage(cv, 0, 0);
        }
        cv.replaceWith(poster); canvas = poster;
      } else { cv.remove(); canvas = null; }
    } else if (cv.isConnected) cv.remove();
    live = false; dragging = false; pid = -1;
    freeGPU();
    try { r.dispose(); r.forceContextLoss(); } catch (_) { /* ignore */ }
    renderer = null; rW = rH = 0;
  }
  // Upload the textures that are not on the GPU yet, one per task.
  async function uploadTextures(stale) {
    const all = [moonU.uColor.value, moonU.uNormal.value, moonU.uCapC.value, moonU.uCapN.value, glowTex];
    for (const t of all) {
      if (!t || uploaded.has(t)) continue;
      t.anisotropy = aniso;
      renderer.initTexture(t); uploaded.add(t);
      await yieldToMain();
      if (stale()) return false;
    }
    return true;
  }
  // everything that can show, so the programs for all of it get compiled up front (render() sets the
  // site's visibility again each frame; the Moon shows once its textures are in)
  function showAll() {
    moon.visible = site.visible = marker.visible = true;
    site.traverse((o) => { o.visible = true; });
  }
  // Make the renderer and get everything onto the GPU in short tasks, in this figure's turn with the
  // shared scheduler (fx-sched.js), then put the canvas in with its first frame (over a video: hidden
  // until reveal()). Used for the first setup and after every release().
  async function build() {
    if (disposed || live || (building && building === gen)) return;
    const my = building = ++gen;
    const stale = () => my !== gen || disposed;
    const done = await slot(el);
    try {
      if (stale()) return;
      createRenderer();
      aniso = Math.min(CAP ? 16 : 8, renderer.capabilities.getMaxAnisotropy());
      uploaded.clear();
      layout();
      if (VID) syncToVideo();           // compile and warm up for what the video shows
      await yieldToMain(); if (stale()) return;
      showAll();
      try { await renderer.compileAsync(scene, camera); } finally { moon.visible = ready; }   // compile and link without blocking, where the driver allows
      if (stale()) return;
      await yieldToMain(); if (stale()) return;
      if (!await uploadTextures(stale)) return;
      step(0); render(true);            // off the page: shadow-pass programs, vertex buffers
      if (stale()) return;
      await yieldToMain(); if (stale()) return;
      if (!await uploadTextures(stale)) return;     // any that arrived meanwhile
      const cv = renderer.domElement;   // in with the first frame, in one task: no blank card
      if (VID) { cv.classList.add('fx-live'); video.after(cv); }
      else if (CAP) el.insertBefore(cv, el.firstChild);
      else canvas.replaceWith(cv);
      canvas = cv; live = true;
      if (!VID) { step(0); render(); }
      if (poster) poster.width = poster.height = 0;
      kick();
      if (VID && wantLive) reveal();
      capCheck();
    } catch (err) {
      if (!stale()) fallback(el, err);  // a real failure (no context, no WebGL2); a cancelled build is not one
    } finally {
      if (building === my) building = 0;
      done();
    }
  }
  const near = new IntersectionObserver((es) => {
    if (es[es.length - 1].isIntersecting && (!VID || wantLive || warm)) build();
  }, { rootMargin: '100% 0px' });
  const far = new IntersectionObserver((es) => { if (!es[es.length - 1].isIntersecting) release(); }, { rootMargin: '200% 0px' });
  near.observe(el); far.observe(el);
  cleanups.push(() => { near.disconnect(); far.disconnect(); });

  /* Waking the live scene (fx-video.js): a resting mouse or focus warms it up (builds it hidden), a
     click, tap, drag or key shows it as soon as it has a frame. */
  if (VID) {
    window.FXVideo.onWake(el, (kind) => {
      if (disposed) { window.FXVideo.unreveal(el); return; }
      if (kind === 'go') {
        wantLive = true;
        if (live && ready) reveal(); else build();
      } else { warm = true; build(); }
    });
  }

  /* Capture (tools/capture/): the scene at the loop's start, once every asset is on the GPU */
  let capDone = false;
  function capCheck() {
    if (!CAP || capDone || !live || !ready) return;
    capDone = true;
    demoBegin(); demoStep();
    render();
    el.dataset.capLive = '1';
  }
  if (CAP) {
    window.__capInfo = { frames: demoP, period: demoP, crossfade: 0, loopSeconds: loopT };
    window.__capBegin = () => { demoBegin(); capT0 = performance.now(); capN = 0; };
    demoBegin();
  }

  layout();
  if (VID) placeFromVideo(window.FXVideo.time(el)); else placeCamera();

  /* Textures: decoded off the main thread (ImageBitmap, pre-flipped), uploaded one per task */
  const load = (name, isColor, wrap) => loadTextureBitmap(THREE, TEX + name, { srgb: isColor }).then((t) => {
    if (wrap) t.wrapS = THREE.RepeatWrapping;
    return t;
  });
  Promise.all([
    load('moon-color.jpg', true, true), load('moon-normal.jpg', false, true),
    load('moon-south.jpg', true, false), load('moon-south-n.jpg', false, false),
  ]).then(async ([c, n, cc, cn]) => {
    if (disposed) return;
    moonU.uColor.value = c; moonU.uNormal.value = n; moonU.uCapC.value = cc; moonU.uCapN.value = cn;
    if (live) {                         // already in the card: upload in this figure's turn, then show the Moon
      const my = gen, done = await slot(el);
      try { if (my === gen && live) await uploadTextures(() => my !== gen || disposed); } finally { done(); }
    }                                   // otherwise build() uploads them before its first frame
    if (disposed) return;
    moon.visible = true;
    ready = true;
    if (reduced) fade = 1;
    kick();
    if (VID && wantLive && live) reveal();
    capCheck();
  }).catch((err) => { if (!disposed) fallback(el, err); });

  if (!VID) build();
}

function boot() {
  if (!root.classList.contains('webgl')) return; // moon.js has mounted the 2D version
  document.querySelectorAll('[data-fx="moon"]').forEach((el) => {
    if (el.__fxMoon3d || el.__fxMoon) return;
    el.__fxMoon3d = true; // claim it now, so moon.js's safety net leaves it alone
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      if (el.__fxMoon) return; // a stale cached moon.js already mounted the 2D Moon
      loadThree()
        .then((THREE) => { try { mount(el, THREE); } catch (err) { fallback(el, err); } })
        .catch((err) => fallback(el, err));
    }, { rootMargin: '400px 0px' });
    io.observe(el);
  });
}
boot();
