/* SSSM Lab — the hero, in three.js.
   A snowy night on the Ulsan coast. A gantry printer lays a beehive (corbelled) concrete dome bead
   by bead: the fresh bead glows, steams in the cold and cools to grey. Moonlight from behind, warm
   work lights in front, snow that catches the beams, a silver sea and the shipyard across the bay.

   Progressive enhancement: the SVG illustration (svg.scene) stays in the page as poster and fallback.
   This module only takes over when <html> has .webgl, after load, when the browser is idle; the SVG
   fades out once the first 3D frame is on screen. Rendering pauses offscreen and in hidden tabs, and
   visitors who prefer reduced motion get a single still frame.

   Setup (and its rebuild after a GPU release) waits its turn with the research figures and runs in
   short chunks with a yield between them (assets/fx/fx-sched.js), shaders compile without blocking,
   so the page never freezes while the hero builds. */

import { slot, yieldToMain } from './fx/fx-sched.js';

const NARROW_Q = '(max-width: 760px), (orientation: portrait) and (max-width: 1100px)';
const root = document.documentElement;
const hero = document.querySelector('.hero');
const poster = hero && hero.querySelector('svg.scene');

let releaseSetupSlot = null;   // fx-sched turn held while the first frame is built
if (hero && poster && root.classList.contains('webgl')) {
  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2500 }) : setTimeout(fn, 200));
  const go = () => idle(() => boot().catch((err) => {
    if (releaseSetupSlot) { releaseSetupSlot(); releaseSetupSlot = null; }
    console.warn('[hero3d] keeping the illustration:', err);
    hero.classList.remove('is-3d');
    hero.querySelector('.hero3d')?.remove();
  }));
  if (document.readyState === 'complete') go(); else addEventListener('load', go, { once: true });
}

/* Small deterministic helpers (no three.js needed). */
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const mix01 = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const ease = (x) => { x = clamp01(x); return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2; };

const GLSL_NOISE = /* glsl */ `
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash13(vec3 p3){ p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec3 p){
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash13(i), hash13(i + vec3(1.,0.,0.)), f.x), mix(hash13(i + vec3(0.,1.,0.)), hash13(i + vec3(1.,1.,0.)), f.x), f.y),
             mix(mix(hash13(i + vec3(0.,0.,1.)), hash13(i + vec3(1.,0.,1.)), f.x), mix(hash13(i + vec3(0.,1.,1.)), hash13(i + vec3(1.,1.,1.)), f.x), f.y), f.z);
}`;

async function boot() {
  const THREE = await import('three');
  const { Vector3, Color } = THREE;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const narrow = matchMedia(NARROW_Q);
  const finePointer = matchMedia('(pointer: fine)').matches;
  const R = rng(20261224);

  /* ── Renderer ─────────────────────────────────────────────── */
  const stage = document.createElement('div');
  stage.className = 'hero3d';
  stage.setAttribute('aria-hidden', 'true');
  poster.after(stage);
  releaseSetupSlot = await slot(stage);   // nearest the viewport, so normally first
  const chunk = () => yieldToMain();   // between setup chunks: each stays well under 40 ms

  // The renderer and its canvas are made again by restore() when the hero comes back near the screen
  // after release() gave the context up (see the end of boot()).
  let renderer = null, canvas = null;
  const makeRenderer = () => {
    canvas = document.createElement('canvas');
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', stencil: false });
    renderer.setClearColor(0x0a1622, 1);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  };
  makeRenderer();
  stage.append(canvas);
  const gl = renderer.getContext();
  const maxPoint = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] || 64;

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x2b4862, 45, 1150);
  const camera = new THREE.PerspectiveCamera(26, 1, 0.3, 4000);

  /* ── Layout of the world (metres). The dome sits at the origin. ── */
  const AZ = 0.12;                              // camera azimuth around the dome (towers clear of it)
  const TARGET = new Vector3(0.05, 1.75, 0);
  const DIST = 21, EL = -0.04;                // close and low on the snow, looking up at the dome
  const TX = 2.5, TZ = 2.4, TH = 5.3;           // gantry towers, snug round the dome
  const fwd = new Vector3(-Math.sin(AZ), 0, -Math.cos(AZ));
  const right = new Vector3(Math.cos(AZ), 0, -Math.sin(AZ));
  const dirFrom = (yaw, pitch) => fwd.clone().multiplyScalar(Math.cos(yaw)).addScaledVector(right, Math.sin(yaw))
    .multiplyScalar(Math.cos(pitch)).add(new Vector3(0, Math.sin(pitch), 0)).normalize();
  const MOON_DIR = dirFrom(0.05, 0.243);      // just right of the dome, between the towers
  const MOONLIGHT_DIR = dirFrom(0.08, 0.5);      // lit from a touch higher than the moon sits: shorter shadows

  // Far things live in a frame turned to face the camera, so the coast runs across the picture.
  const env = new THREE.Group();
  env.rotation.y = AZ;
  scene.add(env);
  env.updateMatrixWorld();
  const toWorld = (x, y, z) => new Vector3(x, y, z).applyMatrix4(env.matrixWorld);

  /* ── Geometry helpers ─────────────────────────────────────── */
  const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
  const UP = new Vector3(0, 1, 0);
  const strut = (a, b, t) => {
    const d = new Vector3().subVectors(b, a), len = d.length();
    const g = new THREE.BoxGeometry(t, len, t);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, d.normalize()));
    return g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  };
  const merge = (geos) => {
    let nv = 0, ni = 0;
    for (const g of geos) { nv += g.attributes.position.count; ni += g.index ? g.index.count : g.attributes.position.count; }
    const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), idx = new Uint32Array(ni);
    let ov = 0, oi = 0;
    for (const g of geos) {
      const n = g.attributes.position.count;
      pos.set(g.attributes.position.array, ov * 3);
      nor.set(g.attributes.normal.array, ov * 3);
      if (g.index) { const a = g.index.array; for (let k = 0; k < a.length; k++) idx[oi + k] = a[k] + ov; oi += a.length; }
      else { for (let k = 0; k < n; k++) idx[oi + k] = ov + k; oi += n; }
      ov += n;
      g.dispose();
    }
    const m = new THREE.BufferGeometry();
    m.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    m.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    m.setIndex(new THREE.BufferAttribute(idx, 1));
    m.computeBoundingSphere();
    return m;
  };
  const mesh = (geo, mat, { cast = true, receive = false } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast; m.receiveShadow = receive;
    return m;
  };
  const noise2 = (() => {
    const N = 256, g = new Float32Array(N * N).map(() => R());
    const h = (i, j) => g[(i & 255) * N + (j & 255)];
    return (x, y) => {
      const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
      const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
      const a = h(xi, yi) + (h(xi + 1, yi) - h(xi, yi)) * u, b = h(xi, yi + 1) + (h(xi + 1, yi + 1) - h(xi, yi + 1)) * u;
      return a + (b - a) * v;
    };
  })();

  await chunk();

  /* ── Sky: gradient, moon glow, a whisper of city light on the left ── */
  const sky = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, toneMapped: false,
    uniforms: {
      uMoon: { value: MOON_DIR }, uCity: { value: new THREE.Vector2(fwd.x - right.x * 1.6, fwd.z - right.z * 1.6).normalize() },
      cTop: { value: new Color(0x0a1622) }, cMid: { value: new Color(0x13283b) }, cLow: { value: new Color(0x22405a) },
      cHor: { value: new Color(0x31516d) }, cGlow: { value: new Color(0xd6e2ee) }, cCity: { value: new Color(0x6b5a52) },
    },
    vertexShader: /* glsl */ `varying vec3 vDir;
      void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); p.z = p.w * 0.999999; gl_Position = p; }`,
    fragmentShader: /* glsl */ `${GLSL_NOISE}
      uniform vec3 uMoon, cTop, cMid, cLow, cHor, cGlow, cCity; uniform vec2 uCity; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir); float e = d.y;
        vec3 col = mix(cHor, cLow, smoothstep(-0.01, 0.09, e));
        col = mix(col, cMid, smoothstep(0.07, 0.30, e));
        col = mix(col, cTop, smoothstep(0.26, 0.72, e));
        float a = acos(clamp(dot(d, uMoon), -1.0, 1.0));
        col += cGlow * (0.30 * exp(-a * a / 0.0035) + 0.10 * exp(-a / 0.09) + 0.035 * exp(-a / 0.4));
        float c = max(dot(normalize(d.xz + 1e-5), uCity), 0.0);
        col += cCity * pow(c, 4.0) * exp(-max(e, 0.0) * 16.0) * 0.22;
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
        gl_FragColor.rgb += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
      }`,
  }));
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  scene.add(sky);

  /* ── Stars ── */
  const stars = (() => {
    const N = 3200, pos = new Float32Array(N * 3), dat = new Float32Array(N * 3);
    const moonCos = Math.cos(0.14);
    let n = 0;
    while (n < N) {
      const y = 0.015 + 0.985 * R(), r = Math.sqrt(1 - y * y), ph = R() * Math.PI * 2;
      const x = r * Math.cos(ph), z = r * Math.sin(ph);
      if (x * MOON_DIR.x + y * MOON_DIR.y + z * MOON_DIR.z > moonCos) continue;
      pos.set([x * 1700, y * 1700, z * 1700], n * 3);
      dat.set([0.8 + R() ** 5 * 2.4, 0.22 + R() ** 2 * 0.78, R() < 0.25 ? 0.4 + R() : 0], n * 3);
      n++;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aS', new THREE.BufferAttribute(dat, 3));
    const p = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
      uniforms: { uTime: { value: 0 }, uDpr: { value: 1 }, uMoon: { value: MOON_DIR } },
      vertexShader: /* glsl */ `attribute vec3 aS; uniform float uTime, uDpr; uniform vec3 uMoon; varying float vB;
        void main(){
          vec3 d = normalize(position);
          float tw = aS.z > 0.0 ? 0.55 + 0.45 * sin(uTime * (1.1 + aS.z * 1.7) + aS.z * 91.0) : 1.0;
          float near = acos(clamp(dot(d, uMoon), -1.0, 1.0));
          vB = aS.y * tw * smoothstep(0.02, 0.2, d.y) * smoothstep(0.14, 0.5, near);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aS.x * uDpr;
        }`,
      fragmentShader: /* glsl */ `varying float vB;
        void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float a = smoothstep(1.0, 0.0, dot(d, d)); gl_FragColor = vec4(vec3(0.92, 0.95, 1.0) * vB * a, 1.0); }`,
    }));
    p.frustumCulled = false;
    scene.add(p);
    return p;
  })();

  await chunk();

  /* ── The Moon: a billboard with a painted face (the maria roughly where they really are) ── */
  const moon = (() => {
    const S = 256, c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(S * 0.64, S * 0.36, 0, S * 0.56, S * 0.46, S * 0.66);
    grd.addColorStop(0, '#fffdf6'); grd.addColorStop(0.6, '#ebe7da'); grd.addColorStop(1, '#cbc5b5');
    g.fillStyle = grd; g.fillRect(0, 0, S, S);
    const px = (x) => (x * 0.5 + 0.5) * S, py = (y) => (0.5 - y * 0.5) * S;
    const blob = (x, y, rx, ry, a, rgb = '150,146,134') => {
      g.save(); g.translate(px(x), py(y)); g.scale(1, ry / rx);
      const r = rx * S * 0.5, gg = g.createRadialGradient(0, 0, 0, 0, 0, r);
      gg.addColorStop(0, `rgba(${rgb},${a})`); gg.addColorStop(0.65, `rgba(${rgb},${a * 0.8})`); gg.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = gg; g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill(); g.restore();
    };
    [[-0.55, 0.05, 0.34, 0.5, 0.34], [-0.25, 0.42, 0.27, 0.22, 0.42], [0.2, 0.4, 0.16, 0.15, 0.44], [0.32, 0.12, 0.21, 0.18, 0.42],
      [0.68, 0.3, 0.11, 0.1, 0.46], [0.58, -0.12, 0.13, 0.17, 0.36], [0.38, -0.3, 0.09, 0.09, 0.36], [-0.15, -0.35, 0.18, 0.14, 0.3],
      [-0.45, -0.38, 0.1, 0.1, 0.38], [-0.05, 0.7, 0.42, 0.07, 0.26], [0.02, 0.2, 0.08, 0.07, 0.3]].forEach((m) => blob(...m));
    for (let i = 0; i < 70; i++) {
      const a = R() * Math.PI * 2, r = Math.sqrt(R()) * 0.92, s = 0.012 + R() ** 3 * 0.05;
      blob(Math.cos(a) * r, Math.sin(a) * r, s, s, 0.22 + R() * 0.2, '120,116,106');
      blob(Math.cos(a) * r - s * 0.25, Math.sin(a) * r + s * 0.25, s * 0.7, s * 0.7, 0.2, '255,252,240');
    }
    g.strokeStyle = 'rgba(255,252,242,0.12)'; g.lineWidth = 1.2;
    for (let i = 0; i < 14; i++) {   // Tycho's rays
      const a = R() * Math.PI * 2, l = 0.25 + R() * 0.5;
      g.beginPath(); g.moveTo(px(-0.12), py(-0.7)); g.lineTo(px(-0.12 + Math.cos(a) * l), py(-0.7 + Math.sin(a) * l)); g.stroke();
    }
    blob(-0.12, -0.7, 0.05, 0.05, 0.9, '255,253,246');
    blob(-0.32, 0.1, 0.04, 0.04, 0.7, '255,253,246');
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: false,
      uniforms: { uMap: { value: tex }, uSize: { value: 1800 * Math.tan(0.04) } },
      vertexShader: /* glsl */ `uniform float uSize; varying vec2 vUv;
        void main(){ vUv = position.xy; vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0); mv.xy += position.xy * uSize; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: /* glsl */ `uniform sampler2D uMap; varying vec2 vUv;
        void main(){
          float r = length(vUv), fw = fwidth(r);
          float a = 1.0 - smoothstep(1.0 - fw * 1.5, 1.0, r);
          if (a <= 0.0) discard;
          vec3 n = vec3(vUv, sqrt(max(1.0 - r * r, 0.0)));
          vec3 tex = texture2D(uMap, vUv * 0.5 + 0.5).rgb;
          gl_FragColor = vec4(tex * mix(0.8, 1.0, pow(n.z, 0.35)) * 1.04, a);
          #include <colorspace_fragment>
        }`,
    }));
    m.frustumCulled = false;
    m.renderOrder = -5;
    scene.add(m);
    return m;
  })();

  await chunk();

  /* ── Far coast: mountains, hills, the city across the bay, shipyard cranes ── */
  const n1 = (() => { const g = Array.from({ length: 512 }, R); return (x) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return g[i & 511] + (g[(i + 1) & 511] - g[i & 511]) * u; }; })();
  const ridge = (z, x0, x1, step, top, base, cap, capFrom) => {
    const cols = Math.ceil((x1 - x0) / step) + 1, pos = [], colr = [], idx = [];
    const cb = new Color(base), cc = new Color(cap);   // Color() converts the sRGB hex to linear
    for (let i = 0; i < cols; i++) {
      const x = x0 + i * step, y = top(x);
      pos.push(x, -40, z, x, y - 7, z, x, y, z);
      const k = smooth(capFrom, capFrom + 25, y);
      colr.push(cb.r, cb.g, cb.b, cb.r, cb.g, cb.b, cb.r + (cc.r - cb.r) * k, cb.g + (cc.g - cb.g) * k, cb.b + (cc.b - cb.b) * k);
      if (i) { const a = (i - 1) * 3, b = i * 3; idx.push(a, b, a + 1, a + 1, b, b + 1, a + 1, b + 1, a + 2, a + 2, b + 1, b + 2); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(colr, 3));
    g.setIndex(idx);
    return g;
  };
  {
    const far = ridge(-1700, -2600, 2200, 16, (x) => 18 + 60 * n1(x * 0.0042 + 3) + 40 * Math.abs(n1(x * 0.013 + 9) - 0.5) * 2, 0x233d55, 0x56708a, 78);
    const near = ridge(-960, -1500, 1300, 10, (x) => 3 + 12 * n1(x * 0.009 + 4) + 4 * n1(x * 0.05), 0x182e43, 0x182e43, 999);
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, toneMapped: false });
    const a = new THREE.Mesh(far, mat), b = new THREE.Mesh(near, mat);
    a.position.y = b.position.y = -0.55;
    env.add(a, b);
  }

  const craneLights = [];
  {
    const parts = [];
    const z = -470;
    // A goliath gantry crane, like the ones that stand over Ulsan's dry docks.
    for (const lx of [-212, -150]) {
      parts.push(strut(new Vector3(lx, 0, z - 9), new Vector3(lx, 44, z - 1.5), 2.4), strut(new Vector3(lx, 0, z + 9), new Vector3(lx, 44, z + 1.5), 2.4));
      parts.push(box(2.6, 2.4, 20, lx, 1.2, z));
    }
    parts.push(box(84, 6, 5, -181, 47, z), box(12, 4, 6, -176, 52, z), box(8, 3, 4, -205, 51.5, z));
    craneLights.push([-223, 50.5, z], [-139, 50.5, z]);
    // Level-luffing jib cranes along the quay.
    [[-118, 0.55], [-84, 0.95], [-44, 0.35], [-12, 0.75]].forEach(([lx, ang], i) => {
      const zz = -438 + i * 3, h = 24 + (i % 2) * 4;
      parts.push(box(7, 6, 7, lx, 3, zz), box(1.8, h, 1.8, lx, h / 2 + 6, zz), box(6, 4.5, 4.5, lx + 1.2, h + 8, zz));
      const a = new Vector3(lx + 2, h + 8, zz), b = new Vector3(lx + 2 + Math.cos(ang) * 30, h + 8 + Math.sin(ang) * 30, zz);
      parts.push(strut(a, b, 1.3), strut(new Vector3(lx, h + 10, zz), new Vector3(lx - 2, h + 17, zz), 1));
      craneLights.push([b.x, b.y + 1, zz]);
    });
    // A hull on the slipway and a couple of sheds.
    parts.push(box(118, 13, 18, -86, 6.5, -462), box(18, 13, 14, -40, 19, -462), box(5, 7, 5, -36, 29, -462));
    parts.push(box(40, 18, 30, -248, 9, -490), box(26, 9, 20, -14, 4.5, -480));
    const g = merge(parts);
    g.translate(0, -0.55, 0);
    env.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x10223a, toneMapped: false })));
  }

  // City lights across the bay (apartment towers stack their windows) and their wobbling reflections.
  const city = (() => {
    const pts = [], warm = [1, 0.74, 0.45], white = [0.9, 0.93, 0.96], cool = [0.74, 0.83, 1];
    const pick = () => { const r = R(); return r < 0.55 ? warm : r < 0.85 ? white : cool; };
    for (let i = 0; i < 430; i++) {
      const x = -560 + (R() ** 0.75) * 820, z = -690 - R() * 200;
      pts.push([x, 0.6 + R() ** 2 * 9, z, ...pick(), 1 + R() * 1.4, 0.35 + R() * 0.65]);
    }
    for (let i = 0; i < 34; i++) {   // towers
      const x = -470 + R() ** 0.8 * 600, z = -700 - R() * 170, n = 5 + Math.floor(R() * 12), c = R() < 0.7 ? white : warm;
      for (let k = 0; k < n; k++) if (R() < 0.7) pts.push([x + (R() - 0.5) * 3, 2 + k * 3.1, z, ...c, 1 + R() * 0.8, 0.3 + R() * 0.5]);
    }
    const make = (mirror) => {
      const n = pts.length, pos = new Float32Array(n * 3), col = new Float32Array(n * 3), dat = new Float32Array(n * 3);
      pts.forEach((p, i) => {
        pos.set([p[0], mirror ? -1.1 - p[1] : p[1] - 0.55, p[2]], i * 3);
        col.set([p[3], p[4], p[5]], i * 3);
        dat.set([p[6] * (mirror ? 2.2 : 1), p[7] * (mirror ? (p[1] < 14 ? 0.5 : 0) : 1), R() * 100], i * 3);
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('aC', new THREE.BufferAttribute(col, 3));
      g.setAttribute('aD', new THREE.BufferAttribute(dat, 3));
      const m = new THREE.Points(g, new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
        defines: mirror ? { MIRROR: 1 } : {},
        uniforms: { uTime: { value: 0 }, uDpr: { value: 1 } },
        vertexShader: /* glsl */ `attribute vec3 aC, aD; uniform float uTime, uDpr; varying vec3 vC;
          void main(){
            float tw = 0.8 + 0.2 * sin(uTime * (0.7 + fract(aD.z) * 2.0) + aD.z);
            #ifdef MIRROR
              tw = 0.45 + 0.55 * sin(uTime * (1.6 + fract(aD.z * 3.1)) + aD.z * 7.0);
            #endif
            vC = aC * aD.y * tw;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            gl_PointSize = aD.x * uDpr * 1.6;
          }`,
        fragmentShader: /* glsl */ `varying vec3 vC;
          void main(){
            vec2 d = gl_PointCoord * 2.0 - 1.0;
            #ifdef MIRROR
              float a = exp(-(d.x * d.x * 14.0 + d.y * d.y * 1.6));
            #else
              float a = exp(-dot(d, d) * 3.5);
            #endif
            gl_FragColor = vec4(vC * a, 1.0);
          }`,
      }));
      m.frustumCulled = false;
      env.add(m);
      return m;
    };
    return [make(false), make(true)];
  })();

  await chunk();

  /* ── Sea: dark water with a glittering moon path ── */
  const sea = (() => {
    const g = new THREE.PlaneGeometry(5000, 2600).rotateX(-Math.PI / 2).translate(0, -0.55, -13 - 1300);
    const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
      toneMapped: false,
      uniforms: {
        uTime: { value: 0 }, uMoon: { value: MOON_DIR }, cDeep: { value: new Color(0x0c1a28) }, cHor: { value: new Color(0x2e4d68) },
        cSky: { value: new Color(0x13283b) }, cMoon: { value: new Color(0xf3f0e6) },
      },
      vertexShader: /* glsl */ `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: /* glsl */ `${GLSL_NOISE}
        uniform float uTime; uniform vec3 uMoon, cDeep, cHor, cSky, cMoon; varying vec3 vW;
        vec2 wave(vec2 p, vec2 dir, float k, float w, float a, float fp){
          float att = 1.0 - smoothstep(0.35, 1.6, k * fp);   // drop waves smaller than a pixel: no shimmer noise
          return dir * (a * k * cos(dot(p, dir) * k - uTime * w)) * att;
        }
        void main(){
          vec3 toC = cameraPosition - vW; float dist = length(toC); vec3 V = toC / dist;
          vec2 p = vW.xz; float fp = length(fwidth(p));
          vec2 g = wave(p, vec2(0.8, 0.6), 0.35, 0.8, 0.14, fp) + wave(p, vec2(-0.5, 0.866), 0.62, 1.2, 0.07, fp)
                 + wave(p, vec2(0.196, -0.98), 1.45, 1.9, 0.03, fp) + wave(p, vec2(-0.949, -0.316), 2.8, 2.7, 0.014, fp)
                 + wave(p, vec2(0.6, -0.8), 5.1, 3.6, 0.006, fp);
          vec3 n = normalize(vec3(-g.x, 1.0, -g.y));
          vec3 Rf = reflect(-V, n);
          float fres = 0.02 + 0.98 * pow(1.0 - clamp(dot(n, V), 0.0, 1.0), 5.0);
          vec3 sky = mix(cHor, cSky, smoothstep(0.0, 0.35, Rf.y));
          float md = max(dot(Rf, uMoon), 0.0);
          float glint = pow(md, 1500.0) * 9.0 + pow(md, 140.0) * 0.5 + pow(md, 18.0) * 0.06;
          vec3 col = mix(cDeep, sky, fres) + cMoon * glint;
          // the moon's path: a shimmering column on the water straight below it
          vec2 va = normalize(-V.xz), vb = normalize(uMoon.xz);
          float dAz = va.x * vb.y - va.y * vb.x;
          float w = 0.012 + 1.6 / dist;
          float path = exp(-dAz * dAz / (w * w)) * step(0.0, dot(va, vb));
          float sp = vnoise(vec3(p.x * 0.5, p.y * 2.2, uTime * 0.9)) * vnoise(vec3(p.x * 1.3 + 7.0, p.y * 4.1, uTime * 1.3));
          sp = mix(pow(sp, 3.0) * 9.0, 0.35, smoothstep(0.6, 3.5, fp));
          col += cMoon * path * (0.06 + sp) * 0.55;
          col = mix(col, cHor, smoothstep(120.0, 2400.0, dist) * 0.9);
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    }));
    env.add(m);
    return m;
  })();

  await chunk();

  /* ── Snow field: drifts, a ploughed pad round the slab, the shore ── */
  const towers = [[-TX, -TZ], [TX, -TZ], [-TX, TZ], [TX, TZ]];
  const cA = Math.cos(AZ), sA = Math.sin(AZ);
  const groundH = (x, z, lx, lz) => {
    const r = Math.hypot(x, z);
    let h = 0.05 + 0.26 * (noise2(x * 0.11 + 30, z * 0.11 + 12) - 0.5) + 0.07 * (noise2(x * 0.42 + 7, z * 0.42) - 0.5);
    h += 0.16 * Math.exp(-((r - 2.95) ** 2) / 0.22);                     // berm left by the plough
    for (const [tx, tz] of towers) h += 0.2 * Math.exp(-((x - tx) ** 2 + (z - tz) ** 2) / 0.4);
    h += 0.45 * Math.exp(-((lx + 5) ** 2 + (lz - 12) ** 2) / 8) + 0.35 * Math.exp(-((lx - 2.4) ** 2 + (lz - 11) ** 2) / 6);
    h = -0.16 + (h + 0.16) * smooth(2.3, 2.65, r);
    return h - smooth(-12.5, -16, lz) * (h + 0.95);
  };
  {
    const g = new THREE.PlaneGeometry(130, 62, 120, 56).rotateX(-Math.PI / 2).translate(0, 0, 13);
    const p = g.attributes.position, col = new Float32Array(p.count * 3);
    for (let i0 = 0; i0 < p.count; i0 += 3600) {   // in slices, a chunk each
      for (let i = i0, n = Math.min(p.count, i0 + 3600); i < n; i++) {
        const lx = p.getX(i), lz = p.getZ(i);
        p.setY(i, groundH(lx * cA + lz * sA, -lx * sA + lz * cA, lx, lz));
        const k = 1 - 0.62 * smooth(-13, -15.6, lz);   // wet dark rock at the waterline
        col[i * 3] = k * 0.97; col[i * 3 + 1] = k * 0.985; col[i * 3 + 2] = k;
      }
      await chunk();
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: 0xe3ebf1, roughness: 0.86, metalness: 0, vertexColors: true });
    mat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\n${GLSL_NOISE}`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          diffuseColor.rgb *= 0.93 + 0.07 * vnoise(vWPos * 1.3);`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          {
            // sparkle: a few ice facets per square metre catch the light as the view moves
            vec2 q = vWPos.xz * 30.0; vec2 cell = floor(q);
            float h1 = hash12(cell), h2 = hash12(cell + 19.17);
            vec3 Vd = normalize(cameraPosition - vWPos);
            float tw = pow(0.5 + 0.5 * sin(h2 * 70.0 + dot(Vd, vec3(61.0, 37.0, 53.0))), 16.0);
            float aa = 1.0 - smoothstep(0.25, 0.9, length(fwidth(q)));
            float shape = smoothstep(0.3, 0.0, length(fract(q) - 0.5));
            totalEmissiveRadiance += vec3(0.85, 0.92, 1.0) * step(0.975, h1) * tw * aa * shape * 2.2;
          }`);
    };
    mat.customProgramCacheKey = () => 'sssm-snowfield';
    env.add(mesh(g, mat, { cast: false, receive: true }));
  }

  await chunk();

  // The concrete slab the dome is printed on.
  scene.add(mesh(new THREE.CylinderGeometry(2.42, 2.5, 0.2, 72).translate(0, -0.1, 0),
    new THREE.MeshStandardMaterial({ color: 0x777a7b, roughness: 0.62 }), { cast: false, receive: true }));

  /* ── The dome: real bead geometry, printed in the shader ─────── */
  const BEAD_W = 0.21, BEAD_H = 0.115, SPEED = 4.8, GAP = 0.2, PROFILE = 10, B_HALF = BEAD_H * 0.62;
  const layers = [];
  {
    let r = 1.85, t = 0, a = 2.4;
    for (let i = 0; r > 0.3 && i < 40; i++) {
      const dur = (Math.PI * 2 * r) / SPEED;
      layers.push({ r, y: BEAD_H * (i + 0.5), t0: t, dur, a0: a, tilt: 0 });
      t += dur + GAP; a += Math.PI * 2 + 0.22;
      r -= Math.min(0.09, 0.003 + 0.0032 * i ** 1.08);   // the corbel steps in further as it rises
    }
    layers.forEach((L, i) => {
      const n = layers[i + 1], p = layers[i - 1];
      L.tilt = Math.atan2(n ? L.r - n.r : p.r - L.r, BEAD_H) * 0.85;   // each bead leans in with the shell
    });
  }
  const LAST = layers[layers.length - 1];
  const PRINT_END = LAST.t0 + LAST.dur;
  const DOME_TOP = LAST.y + B_HALF;

  const domeGeo = (() => {
    const a = BEAD_W / 2, b = B_HALF, ex = 2 / 2.6, prof = [];
    for (let k = 0; k < PROFILE; k++) {   // a rounded, slightly squashed bead section
      const t = (k / PROFILE) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
      prof.push([a * Math.sign(c) * Math.abs(c) ** ex, b * Math.sign(s) * Math.abs(s) ** ex]);
    }
    const pn = prof.map((_, k) => {
      const p0 = prof[(k + PROFILE - 1) % PROFILE], p1 = prof[(k + 1) % PROFILE];
      const tx = p1[0] - p0[0], ty = p1[1] - p0[1], l = Math.hypot(tx, ty);
      return [ty / l, -tx / l];
    });
    const segs = layers.map((L) => Math.max(36, Math.min(112, Math.round(L.r * 58))));
    let nv = 0, ni = 0;
    segs.forEach((n) => { nv += (n + 1) * PROFILE + 2 * (PROFILE + 1); ni += n * PROFILE * 6 + 2 * PROFILE * 3; });
    const pos = new Float32Array(nv * 3), off = new Float32Array(nv * 3), nor = new Float32Array(nv * 3);
    const at = new Float32Array(nv), al = new Float32Array(nv), idx = new Uint32Array(ni);
    let v = 0, q = 0;
    layers.forEach((L, li) => {
      const n = segs[li], ct = Math.cos(L.tilt), st = Math.sin(L.tilt), lf = li / (layers.length - 1);
      const pr = prof.map(([x, y]) => [x * ct - y * st, x * st + y * ct]);
      const nr = pn.map(([x, y]) => [x * ct - y * st, x * st + y * ct]);
      // position = point on the bead's centreline; aOff = offset to the surface (scaled in the shader)
      const put = (c, s, k, t, tx, tz) => {
        pos[v * 3] = L.r * c; pos[v * 3 + 1] = L.y; pos[v * 3 + 2] = L.r * s;
        if (k >= 0) { off[v * 3] = c * pr[k][0]; off[v * 3 + 1] = pr[k][1]; off[v * 3 + 2] = s * pr[k][0]; }
        if (tx === undefined) { nor[v * 3] = c * nr[k][0]; nor[v * 3 + 1] = nr[k][1]; nor[v * 3 + 2] = s * nr[k][0]; }
        else { nor[v * 3] = tx; nor[v * 3 + 2] = tz; }
        at[v] = t; al[v] = lf;
        return v++;
      };
      const base = v;
      for (let j = 0; j <= n; j++) {
        const u = j / n, th = L.a0 + u * Math.PI * 2, c = Math.cos(th), s = Math.sin(th), t = L.t0 + u * L.dur;
        for (let k = 0; k < PROFILE; k++) put(c, s, k, t);
      }
      for (let j = 0; j < n; j++) {
        for (let k = 0; k < PROFILE; k++) {
          const k1 = (k + 1) % PROFILE, A = base + j * PROFILE + k, B = base + j * PROFILE + k1;
          const C = A + PROFILE, D = B + PROFILE;
          idx[q++] = A; idx[q++] = B; idx[q++] = C; idx[q++] = B; idx[q++] = D; idx[q++] = C;
        }
      }
      for (const end of [0, 1]) {   // flat end caps, so the cut ends of a bead are closed
        const th = L.a0 + end * Math.PI * 2, c = Math.cos(th), s = Math.sin(th), t = L.t0 + end * L.dur;
        const sg = end ? 1 : -1, tx = -s * sg, tz = c * sg;
        const center = put(c, s, -1, t, tx, tz), ring = v;
        for (let k = 0; k < PROFILE; k++) put(c, s, k, t, tx, tz);
        for (let k = 0; k < PROFILE; k++) {
          const k1 = (k + 1) % PROFILE;
          if (end) { idx[q++] = center; idx[q++] = ring + k; idx[q++] = ring + k1; } else { idx[q++] = center; idx[q++] = ring + k1; idx[q++] = ring + k; }
        }
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('aOff', new THREE.BufferAttribute(off, 3));
    g.setAttribute('aT', new THREE.BufferAttribute(at, 1));
    g.setAttribute('aL', new THREE.BufferAttribute(al, 1));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new Vector3(0, 1.3, 0), 2.8);
    return g;
  })();

  await chunk();

  const DOME_VERT_PARS = /* glsl */ `
    attribute vec3 aOff; attribute float aT; attribute float aL;
    uniform float uClock, uHeat, uTaper; uniform vec3 uHead;
    varying float vAge; varying float vL; varying vec3 vWPos;`;
  const DOME_VERT = /* glsl */ `
    // the bead exists from the nozzle back; the next ring of vertices is gathered under the nozzle,
    // so the bead necks down into it (and everything not yet printed collapses to nothing)
    float ahead = aT - uClock;
    float grow = ahead <= 0.0 ? 1.0 : (ahead < uTaper ? 0.3 : 0.0);
    vec3 transformed = (ahead <= 0.0 ? position : uHead) + aOff * grow;
    vAge = uHeat - min(aT, uClock); vL = aL;
    vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`;
  const DOME_DISSOLVE = /* glsl */ `
    float dField = (1.0 - vWPos.y / uTop) * 0.78 + vnoise(vWPos * 5.0) * 0.45 + vnoise(vWPos * 17.0) * 0.12;
    float dCut = mix(-0.05, 1.4, uDissolve);
    if (uDissolve > 0.0 && dField < dCut) discard;`;
  const makeDome = () => {
  const domeU = { uClock: { value: 0 }, uHeat: { value: 0 }, uTaper: { value: 0.16 / SPEED }, uHead: { value: new Vector3() }, uDissolve: { value: 0 }, uTop: { value: DOME_TOP } };
  const domeMat = new THREE.MeshStandardMaterial({ color: 0xb1ada6, roughness: 0.9, metalness: 0 });
  domeMat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, domeU);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>${DOME_VERT_PARS}`)
      .replace('#include <begin_vertex>', DOME_VERT);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uDissolve, uTop; varying float vAge; varying float vL; varying vec3 vWPos;
        ${GLSL_NOISE}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        ${DOME_DISSOLVE}
        float dEdge = uDissolve > 0.0 ? smoothstep(0.08, 0.0, dField - dCut) : 0.0;
        float cure = smoothstep(0.5, 9.0, vAge);`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float grain = vnoise(vWPos * 41.0) * 0.55 + vnoise(vWPos * 7.0) * 0.45;
        diffuseColor.rgb *= mix(0.84, 1.08, grain) * mix(0.93, 1.05, fract(vL * 13.37));
        diffuseColor.rgb *= mix(0.5, 1.0, cure);   // wet concrete is darker`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.3, roughnessFactor, cure);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          // older bead tops catch a dusting of snow; fresh ones are too warm for it
          vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
          float dust = smoothstep(0.5, 0.95, dot(normal, upV)) * smoothstep(10.0, 40.0, vAge) * smoothstep(0.38, 0.72, vnoise(vWPos * 24.0));
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.92, 0.95, 1.0), dust * 0.75);
        }`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          float hk = clamp(vAge / 7.0, 0.0, 1.0);
          vec3 hot = mix(vec3(1.0, 0.42, 0.1), vec3(1.0, 0.24, 0.03), smoothstep(0.0, 0.12, hk));
          hot = mix(hot, vec3(0.45, 0.05, 0.01), smoothstep(0.12, 0.6, hk));
          totalEmissiveRadiance += hot * pow(1.0 - hk, 2.4) * 1.9 * step(0.0, vAge);
          totalEmissiveRadiance += vec3(0.6, 0.78, 1.0) * dEdge * 1.8;
        }`);
  };
  domeMat.customProgramCacheKey = () => 'sssm-dome';
  const domeDepth = new THREE.MeshDepthMaterial();
  domeDepth.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, domeU);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>${DOME_VERT_PARS}`)
      .replace('#include <begin_vertex>', DOME_VERT);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uDissolve, uTop; varying vec3 vWPos;\n${GLSL_NOISE}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DOME_DISSOLVE}`);
  };
  domeDepth.customProgramCacheKey = () => 'sssm-dome-depth';
  const m = mesh(domeGeo, domeMat, { cast: true, receive: true });
  m.customDepthMaterial = domeDepth;
  scene.add(m);
  return { mesh: m, u: domeU };
  };
  // Two domes take turns: a finished one dissolves into snow while the next starts printing,
  // so the pad is never empty. Where they overlap, the printing one draws last and wins.
  const domes = [makeDome(), makeDome()];
  let cur = domes[0], old = domes[1];
  old.mesh.visible = false;
  cur.mesh.renderOrder = 1;
  old.u.uClock.value = 1e6;   // a finished dome, waiting for its turn to dissolve

  await chunk();

  /* ── The gantry printer ───────────────────────────────────── */
  const steel = new THREE.MeshStandardMaterial({ color: 0x66788a, roughness: 0.5, metalness: 0.35 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x27333f, roughness: 0.55, metalness: 0.3 });
  const red = new THREE.MeshStandardMaterial({ color: 0xd43126, roughness: 0.42, metalness: 0.1 });
  const snowCap = new THREE.MeshStandardMaterial({ color: 0xeef4f8, roughness: 0.78 });
  const lamp = new THREE.MeshBasicMaterial({ color: 0xffe2b8, toneMapped: false });
  {
    const parts = [], caps = [];
    for (const [x, z] of towers) {   // square lattice towers
      const s = 0.21, c = [[-s, -s], [s, -s], [s, s], [-s, s]], step = 0.42, n = Math.floor(TH / step);
      for (const [cx, cz] of c) parts.push(box(0.07, TH, 0.07, x + cx, TH / 2, z + cz));
      for (let f = 0; f < 4; f++) {
        const [ax, az] = c[f], [bx, bz] = c[(f + 1) % 4];
        for (let i = 0; i < n; i++) {
          const y0 = i * step, y1 = (i + 1) * step, fl = i % 2;
          parts.push(strut(new Vector3(x + (fl ? bx : ax), y0, z + (fl ? bz : az)), new Vector3(x + (fl ? ax : bx), y1, z + (fl ? az : bz)), 0.032));
          if (i % 3 === 0) parts.push(strut(new Vector3(x + ax, y0 + 0.02, z + az), new Vector3(x + bx, y0 + 0.02, z + bz), 0.04));
        }
      }
      parts.push(box(0.9, 0.06, 0.9, x, 0.03, z), box(0.56, 0.1, 0.56, x, TH - 0.05, z));
      const ox = Math.sign(x), oz = Math.sign(z);   // outrigger feet
      parts.push(strut(new Vector3(x + ox * 0.2, 1.0, z), new Vector3(x + ox * 0.7, 0.02, z), 0.07));
      parts.push(strut(new Vector3(x, 1.0, z + oz * 0.2), new Vector3(x, 0.02, z + oz * 0.7), 0.07));
      caps.push(box(0.5, 0.05, 0.5, x, TH + 0.025, z));
    }
    scene.add(mesh(merge(parts), steel), mesh(merge(caps), snowCap, { cast: false }));
  }

  // Moving parts. The whole bridge climbs the four towers as the dome grows (the Z axis), the girder
  // runs along the side beams (Y), the carriage along the girder (X); the head hangs below it.
  const frame = new THREE.Group(), beam = new THREE.Group(), carriage = new THREE.Group();
  const GIRDER_Y = 0.57, NZ = 0.36, HANG = 1.0;   // girder centre above the frame; head NZ in front; frame above the tip
  {
    const rails = [], caps = [], collars = [];
    for (const sx of [-1, 1]) {
      rails.push(box(0.3, 0.36, 2 * TZ + 0.8, sx * TX, 0.18, 0));
      caps.push(box(0.32, 0.055, 2 * TZ + 0.8, sx * TX, 0.387, 0));
    }
    for (const [x, z] of towers) collars.push(box(0.6, 0.5, 0.6, x, 0.12, z));
    frame.add(mesh(merge(rails), steel), mesh(merge(caps), snowCap, { cast: false }), mesh(merge(collars), dark));
  }
  beam.add(
    mesh(box(2 * TX + 0.5, 0.42, 0.3, 0, GIRDER_Y, 0), steel),
    mesh(merge([box(0.46, 0.26, 0.5, -TX, 0.46, 0), box(0.46, 0.26, 0.5, TX, 0.46, 0), box(2 * TX, 0.05, 0.08, 0, GIRDER_Y + 0.235, -0.08)]), dark),
    mesh(box(2 * TX + 0.5, 0.055, 0.31, 0, GIRDER_Y + 0.235, 0.04), snowCap, { cast: false }),
  );
  {
    const H = -HANG;   // the head hangs HANG below the frame; the nozzle tip is at (0, H, NZ) in carriage space
    carriage.add(
      mesh(merge([box(0.62, 0.66, 0.4, 0, GIRDER_Y, NZ - 0.02), box(0.32, 0.22, 0.3, 0, GIRDER_Y + 0.44, NZ - 0.02),
        box(0.26, 0.24, 0.26, 0, H + 0.3, NZ), new THREE.CylinderGeometry(0.065, 0.028, 0.18, 14).translate(0, H + 0.09, NZ)]), dark),
      mesh(merge([box(0.5, 0.34, 0.02, 0, GIRDER_Y + 0.04, NZ + 0.19), box(0.27, 0.05, 0.27, 0, H + 0.36, NZ)]), red, { cast: false }),
      mesh(box(0.14, 1.62, 0.14, 0, H + 0.35 + 0.81, NZ), steel),
      mesh(box(0.64, 0.05, 0.42, 0, GIRDER_Y + 0.355, NZ - 0.02), snowCap, { cast: false }),
    );
  }
  beam.add(carriage);
  frame.add(beam);
  scene.add(frame);

  // Pump on the ground at the right, and the hose that feeds the head.
  const PS = -1, PUMP = new Vector3(PS * (TX + 1.1), 0, -3.6);   // pump: back left, clear of the copy and the moon's path
  const propDark = [], propCaps = [], lenses = [], fixtures = [];   // static props, merged per material below the lights
  {
    const legs = [[0.62, 0.42], [-0.62, 0.42], [0.62, -0.42], [-0.62, -0.42]].map(([x, z]) => box(0.12, 0.4, 0.12, x, 0.2, z));
    const g = merge([box(1.5, 0.75, 0.95, 0, 0.62, 0), ...legs,
      new THREE.CylinderGeometry(0.6, 0.32, 0.5, 4, 1, true).rotateY(Math.PI / 4).translate(-0.25 * PS, 1.24, 0)]);
    g.translate(PUMP.x, PUMP.y, PUMP.z);
    propDark.push(g);
    propCaps.push(box(1.4, 0.05, 0.85, PUMP.x + 0.02, 1.02, PUMP.z));
    scene.add(mesh(box(1.52, 0.1, 0.97, PUMP.x, 0.72, PUMP.z), steel),
      mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.12, 12).translate(PUMP.x + 0.55 * PS, 1.06, PUMP.z + 0.3), new THREE.MeshBasicMaterial({ color: 0xffa21f, toneMapped: false }), { cast: false }));
  }
  const hose = (() => {
    const S = 40, M = 6, rad = 0.042;
    const pos = new Float32Array((S + 1) * M * 3), nor = new Float32Array((S + 1) * M * 3), idx = [];
    for (let i = 0; i < S; i++) for (let k = 0; k < M; k++) {
      const a = i * M + k, b = i * M + ((k + 1) % M), c = a + M, d = b + M;
      idx.push(a, b, c, b, d, c);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(idx);
    const m = mesh(g, new THREE.MeshStandardMaterial({ color: 0x1c2229, roughness: 0.5 }));
    m.frustumCulled = false;
    scene.add(m);
    const pts = Array.from({ length: S + 1 }, () => new Vector3());
    const T = new Vector3(), N = new Vector3(), B = new Vector3(), w = new Vector3(), c1 = new Vector3(), c2 = new Vector3();
    const bez = (o, a, c, b, t) => o.set(
      (1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
      (1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
      (1 - t) ** 2 * a.z + 2 * (1 - t) * t * c.z + t * t * b.z);
    const top = new Vector3(), end = new Vector3(), inlet = new Vector3(PUMP.x - 0.25 * PS, 1.45, PUMP.z);
    return (head, beamZ, frameY) => {
      top.set(head.x + 0.05, frameY + GIRDER_Y + 0.55, head.z - 0.02);
      end.set(PS * (TX + 0.3), frameY + GIRDER_Y + 0.2, beamZ + 0.05);
      const h = S >> 1;
      c1.addVectors(top, end).multiplyScalar(0.5); c1.y = Math.min(top.y, end.y) - 0.35;   // the hose sags along the girder
      c2.set(end.x + 1.5 * PS, end.y - 0.2, end.z + (inlet.z - end.z) * 0.4);
      for (let i = 0; i <= h; i++) bez(pts[i], top, c1, end, i / h);
      for (let i = h + 1; i <= S; i++) bez(pts[i], end, c2, inlet, (i - h) / (S - h));
      N.set(0, 0, 1);
      for (let i = 0; i <= S; i++) {
        T.subVectors(pts[Math.min(S, i + 1)], pts[Math.max(0, i - 1)]).normalize();
        N.addScaledVector(T, -N.dot(T));
        if (N.lengthSq() < 1e-4) N.set(1, 0, 0).addScaledVector(T, -T.x);
        N.normalize();
        B.crossVectors(T, N);
        for (let k = 0; k < M; k++) {
          const a = (k / M) * Math.PI * 2, j = (i * M + k) * 3;
          w.copy(N).multiplyScalar(Math.cos(a)).addScaledVector(B, Math.sin(a));
          nor[j] = w.x; nor[j + 1] = w.y; nor[j + 2] = w.z;
          pos[j] = pts[i].x + w.x * rad; pos[j + 1] = pts[i].y + w.y * rad; pos[j + 2] = pts[i].z + w.z * rad;
        }
      }
      g.attributes.position.needsUpdate = true;
      g.attributes.normal.needsUpdate = true;
    };
  })();

  await chunk();

  /* ── Light ────────────────────────────────────────────────── */
  scene.add(new THREE.HemisphereLight(0x3a5878, 0xc9d6e1, 0.45));
  const moonLight = new THREE.DirectionalLight(0xbcd0e8, 1.6);
  moonLight.position.copy(TARGET).addScaledVector(MOONLIGHT_DIR, 30);
  moonLight.target.position.set(0, 1, 0);
  moonLight.castShadow = true;
  Object.assign(moonLight.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 5, far: 60 });
  moonLight.shadow.camera.updateProjectionMatrix();
  moonLight.shadow.mapSize.set(2048, 2048);
  moonLight.shadow.bias = -0.0006;
  moonLight.shadow.normalBias = 0.03;
  moonLight.shadow.radius = 3;
  scene.add(moonLight, moonLight.target);

  const AIM = new Vector3(0, 1.3, 0.9);   // the face of the dome we look at
  const spots = [[-1, 42], [1, 62]].map(([sx, I]) => {
    const s = new THREE.SpotLight(0xffc690, I, 24, 0.56, 0.7, 1.7);
    s.position.set(sx * (TX + 0.34), TH + 0.32, TZ + 0.3);
    s.target.position.copy(AIM).setX(sx * 0.3);
    scene.add(s, s.target);
    // the fixture: a dark housing with a hot lens, aimed at the dome
    const fx = new THREE.Object3D();
    fx.position.copy(s.position);
    fx.lookAt(s.target.position);
    fx.updateMatrix();
    fixtures.push(new THREE.BoxGeometry(0.36, 0.24, 0.2).applyMatrix4(fx.matrix),
      new THREE.BoxGeometry(0.06, 0.34, 0.06).translate(0, -0.2, -0.04).applyMatrix4(fx.matrix));   // housing and yoke
    // the lens: a hot face a little larger than the housing, so it glows round the rim seen from behind
    lenses.push(new THREE.BoxGeometry(0.4, 0.28, 0.035).translate(0, 0, 0.105).applyMatrix4(fx.matrix));
    propCaps.push(new THREE.BoxGeometry(0.4, 0.04, 0.22).translate(0, 0.15, 0).applyMatrix4(fx.matrix));
    return s;
  });
  scene.add(mesh(merge([...propDark]), dark), mesh(merge(fixtures), steel), mesh(merge(propCaps), snowCap, { cast: false }), mesh(merge(lenses), lamp, { cast: false }));
  const nozzleLight = new THREE.PointLight(0xff7a2c, 0, 3.4, 2);
  scene.add(nozzleLight);

  // Visible beams in the snowy air.
  const coneMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, toneMapped: false,
    uniforms: { uTime: { value: 0 }, uLen: { value: 7 }, uI: { value: 0.1 }, uColor: { value: new Color(1, 0.74, 0.46) } },
    vertexShader: /* glsl */ `uniform float uLen; varying float vAlong; varying vec3 vN, vV, vW;
      void main(){ vAlong = -position.y / uLen; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
        vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - w.xyz); gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: /* glsl */ `${GLSL_NOISE}
      uniform float uTime, uI; uniform vec3 uColor; varying float vAlong; varying vec3 vN, vV, vW;
      void main(){
        float edge = pow(abs(dot(normalize(vN), normalize(vV))), 2.2);
        float fall = pow(1.0 - vAlong, 1.7) * smoothstep(0.0, 0.05, vAlong);
        float dust = 0.7 + 0.3 * vnoise(vW * 1.7 + vec3(0.0, uTime * 0.5, uTime * 0.2));
        float a = uI * edge * fall * dust * smoothstep(-0.1, 0.8, vW.y);
        gl_FragColor = vec4(uColor * a, 1.0);
      }`,
  });
  spots.forEach((s) => {
    const len = 7, g = new THREE.ConeGeometry(len * Math.tan(s.angle * 0.8), len, 40, 1, true).translate(0, -len / 2, 0);
    const m = new THREE.Mesh(g, coneMat);
    m.position.copy(s.position);
    m.quaternion.setFromUnitVectors(new Vector3(0, -1, 0), new Vector3().subVectors(s.target.position, s.position).normalize());
    m.renderOrder = 600;
    scene.add(m);
  });

  await chunk();

  /* ── Glows: lamps, nozzle, the hot bead, fairy lights, aviation lights (one draw call) ── */
  const GMAX = 96;
  const glows = [];
  const glowGeo = new THREE.BufferGeometry();
  const gPos = new Float32Array(GMAX * 12), gPar = new Float32Array(GMAX * 12), gCol = new Float32Array(GMAX * 12), gCor = new Float32Array(GMAX * 8), gIdx = [];
  for (let i = 0; i < GMAX; i++) { gCor.set([-1, -1, 1, -1, 1, 1, -1, 1], i * 8); gIdx.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3); }
  glowGeo.setAttribute('position', new THREE.BufferAttribute(gPos, 3).setUsage(THREE.DynamicDrawUsage));
  glowGeo.setAttribute('aCorner', new THREE.BufferAttribute(gCor, 2));
  glowGeo.setAttribute('aParam', new THREE.BufferAttribute(gPar, 3).setUsage(THREE.DynamicDrawUsage));
  glowGeo.setAttribute('aColor', new THREE.BufferAttribute(gCol, 3).setUsage(THREE.DynamicDrawUsage));
  glowGeo.setIndex(gIdx);
  const glowMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    uniforms: { uRes: { value: new THREE.Vector2(1, 1) } },
    vertexShader: /* glsl */ `attribute vec2 aCorner; attribute vec3 aParam, aColor; uniform vec2 uRes; varying vec2 vC; varying vec3 vCol; varying float vShape;
      void main(){ vC = aCorner; vCol = aColor; vShape = aParam.z;
        vec4 clip = projectionMatrix * viewMatrix * vec4(position, 1.0);
        clip.xy += aCorner * aParam.xy / uRes * clip.w; gl_Position = clip; }`,
    fragmentShader: /* glsl */ `varying vec2 vC; varying vec3 vCol; varying float vShape;
      void main(){
        float a;
        if (vShape < 0.5) { float r2 = dot(vC, vC); a = max(exp(-r2 * 4.5) - 0.011, 0.0) * 0.7 + exp(-r2 * 42.0) * 0.9; }
        else { a = exp(-vC.y * vC.y * 9.0) * pow(max(1.0 - abs(vC.x), 0.0), 2.4) * 0.55; }
        gl_FragColor = vec4(vCol * a, 1.0);
      }`,
  });
  const glowMesh = new THREE.Mesh(glowGeo, glowMat);
  glowMesh.frustumCulled = false;
  glowMesh.renderOrder = 800;
  scene.add(glowMesh);
  const glow = (p, rgb, w, h = w, shape = 0) => { const g = { p, c: new Color().setRGB(...rgb), w, h, shape, k: 1 }; glows.push(g); return g; };
  const flushGlows = (scale) => {
    for (let i = 0; i < GMAX; i++) {
      const g = glows[i], on = g && g.k > 0.002;
      for (let v = 0; v < 4; v++) {
        const j = (i * 4 + v) * 3;
        if (on) {
          gPos[j] = g.p.x; gPos[j + 1] = g.p.y; gPos[j + 2] = g.p.z;
          gPar[j] = g.w * scale; gPar[j + 1] = g.h * scale; gPar[j + 2] = g.shape;
          gCol[j] = g.c.r * g.k; gCol[j + 1] = g.c.g * g.k; gCol[j + 2] = g.c.b * g.k;
        } else { gPar[j] = gPar[j + 1] = 0; }
      }
    }
    glowGeo.attributes.position.needsUpdate = glowGeo.attributes.aParam.needsUpdate = glowGeo.attributes.aColor.needsUpdate = true;
  };

  const head = new Vector3();
  spots.forEach((s) => {
    const p = s.position.clone().addScaledVector(new Vector3().subVectors(s.target.position, s.position).normalize(), 0.2);
    glow(p, [1, 0.86, 0.66], 120);
    glow(p, [0.75, 0.78, 1], 420, 14, 1);   // a faint anamorphic streak
  });
  const nozzleGlow = glow(new Vector3(), [1, 0.5, 0.16], 80);
  const trail = [0.1, 0.35, 0.75, 1.3, 2.0].map((age, i) => ({ age, g: glow(new Vector3(), [1, 0.45, 0.12], 70 - i * 8) }));
  const ledGlow = glow(new Vector3(), [1, 0.2, 0.12], 16);
  const beaconGlow = glow(new Vector3(PUMP.x + 0.55 * PS, 1.1, PUMP.z + 0.3), [1, 0.62, 0.12], 46);
  const blinkers = craneLights.map(([x, y, z], i) => ({ g: glow(toWorld(x, y, z), [1, 0.25, 0.18], 13), ph: i * 0.37 }));
  const fairy = [];   // it is Christmas Eve on site
  for (const sx of [-1, 1]) {
    for (let i = 0; i <= 20; i++) {
      const u = i / 20, z = -TZ - 0.3 + u * (2 * TZ + 0.6), swag = Math.abs(Math.sin(u * Math.PI * 4));
      const p = new Vector3(sx * (TX + 0.17), 0, z);
      fairy.push({ g: glow(p, i % 7 === 3 ? [1, 0.28, 0.2] : [1, 0.82, 0.55], 10), ph: R() * 6.28, y: -0.04 - swag * 0.2 });
    }
  }

  /* ── Steam off the hot bead, and the snow the dome turns into when it resets ── */
  const PMAX = 300;
  const parts = Array.from({ length: PMAX }, () => ({ live: false, p: new Vector3(), v: new Vector3(), age: 0, life: 1, s0: 0, s1: 0, a: 0, kind: 0 }));
  const pPos = new Float32Array(PMAX * 3), pCol = new Float32Array(PMAX * 4), pSz = new Float32Array(PMAX * 2);
  const partGeo = new THREE.BufferGeometry();
  partGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
  partGeo.setAttribute('aCol', new THREE.BufferAttribute(pCol, 4).setUsage(THREE.DynamicDrawUsage));
  partGeo.setAttribute('aSz', new THREE.BufferAttribute(pSz, 2).setUsage(THREE.DynamicDrawUsage));
  const partMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    uniforms: { uPx: { value: 1000 }, uMax: { value: maxPoint } },
    vertexShader: /* glsl */ `attribute vec4 aCol; attribute vec2 aSz; uniform float uPx, uMax; varying vec4 vCol; varying float vSoft;
      void main(){ vCol = aCol; vSoft = aSz.y; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        gl_PointSize = min(aSz.x * uPx / max(-mv.z, 0.1), uMax); }`,
    fragmentShader: /* glsl */ `varying vec4 vCol; varying float vSoft;
      void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float r2 = dot(d, d); if (r2 > 1.0) discard;
        float a = vSoft > 0.5 ? exp(-r2 * 3.2) * (1.0 - r2) : 1.0 - smoothstep(0.25, 1.0, sqrt(r2));
        gl_FragColor = vec4(vCol.rgb, vCol.a * a); }`,
  });
  const partPts = new THREE.Points(partGeo, partMat);
  partPts.frustumCulled = false;
  partPts.renderOrder = 700;
  scene.add(partPts);
  let pNext = 0;
  const emit = (kind, p, v, life, s0, s1, a) => {
    const q = parts[pNext]; pNext = (pNext + 1) % PMAX;
    Object.assign(q, { live: true, age: 0, life, s0, s1, a, kind });
    q.p.copy(p); q.v.copy(v);
  };
  const STEAM_A = [1, 0.7, 0.5], STEAM_B = [0.62, 0.69, 0.78];

  /* ── A sparse layer of 3D snow round the printer, so flakes pass in front of and behind it and
        flare in the work lights. The big soft 2D snow (assets/snow.js) still falls over everything. ── */
  const snow = (() => {
    const N = 1100, seed = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) seed.set([R(), R(), R(), R()], i * 4);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
    const m = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: false,
      uniforms: {
        uTime: { value: 0 }, uFall: { value: 0 }, uWind: { value: new Vector3() },
        uBoxMin: { value: new Vector3(-4.4, -0.2, -3.8) }, uBoxSize: { value: new Vector3(8.8, 6.8, 8.6) },
        uPx: { value: 1000 }, uDpr: { value: 1 }, uAspect: { value: 1 }, uMouse: { value: new THREE.Vector2(9, 9) }, uMouseOn: { value: 0 }, uAmt: { value: 1 },
        uSpotP: { value: spots.map((s) => s.position) }, uSpotD: { value: spots.map((s) => new Vector3().subVectors(s.target.position, s.position).normalize()) },
        uNoz: { value: new Vector3() }, uNozI: { value: 0 },
      },
      vertexShader: /* glsl */ `attribute vec4 aSeed;
        uniform float uTime, uFall, uPx, uDpr, uAspect, uMouseOn, uAmt, uNozI; uniform vec2 uMouse;
        uniform vec3 uWind, uBoxMin, uBoxSize, uNoz; uniform vec3 uSpotP[2]; uniform vec3 uSpotD[2];
        varying float vA, vSoft; varying vec3 vC;
        void main(){
          float r = aSeed.w;
          vec3 p = aSeed.xyz * uBoxSize;
          p.y -= uFall * mix(0.6, 1.35, fract(r * 7.13));
          p.x += uWind.x * (0.55 + 0.8 * fract(r * 3.7)) + sin(uTime * (0.5 + r) + r * 40.0) * 0.3;
          p.z += uWind.z + cos(uTime * (0.4 + 0.6 * fract(r * 5.3)) + r * 23.0) * 0.25;
          p = mod(p, uBoxSize) + uBoxMin;
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vec4 mv = viewMatrix * wp;
          float depth = -mv.z;
          vec4 clip = projectionMatrix * mv;
          // the cursor parts the snow, nearer flakes more (like the 2D snow it replaces)
          vec2 ndc = clip.xy / clip.w;
          vec2 dd = (ndc - uMouse) * vec2(uAspect, 1.0);
          float dist = length(dd);
          float push = uMouseOn * smoothstep(0.3, 0.0, dist) * 0.1 * clamp(9.0 / depth, 0.35, 1.6);
          ndc += dd / max(dist, 1e-4) * push / vec2(uAspect, 1.0);
          clip.xy = ndc * clip.w;
          gl_Position = clip;
          float px = mix(0.022, 0.045, fract(r * 11.3)) * uPx / max(depth, 0.1);
          vSoft = smoothstep(4.0 * uDpr, 16.0 * uDpr, px);
          gl_PointSize = clamp(px * mix(1.0, 1.5, vSoft), 1.0, 70.0 * uDpr);
          vec3 col = vec3(0.6, 0.66, 0.74);
          float lit = 0.0;
          for (int i = 0; i < 2; i++) {
            vec3 v = wp.xyz - uSpotP[i]; float l = length(v);
            lit += smoothstep(0.8, 0.93, dot(v / l, uSpotD[i])) * 1.6 / (1.0 + 0.03 * l * l);
          }
          col += vec3(1.0, 0.74, 0.46) * lit * 1.5;
          float dn = length(wp.xyz - uNoz);
          col += vec3(1.0, 0.55, 0.2) * uNozI * 1.4 / (1.0 + dn * dn * 2.5);
          float a = mix(0.9, 0.3, vSoft) * min(px, 1.0) * smoothstep(0.8, 2.5, depth) * (0.3 + 0.7 * clamp(lit, 0.0, 1.0));
          vA = a * uAmt; vC = col;
        }`,
      fragmentShader: /* glsl */ `varying float vA, vSoft; varying vec3 vC;
        void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float r = length(d); if (r > 1.0) discard;
          float a = 1.0 - smoothstep(mix(0.3, 0.02, vSoft), 1.0, r);
          gl_FragColor = vec4(vC, a * vA); }`,
    }));
    m.frustumCulled = false;
    m.renderOrder = 1000;
    scene.add(m);
    return m;
  })();
  const snowU = snow.material.uniforms;

  await chunk();

  /* ── Grade: the dark gradient behind the copy (as .hero::before) and the bottom fade, drawn in the
        canvas so the snow can fall over it ── */
  const grade = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    uniforms: { uRes: { value: new THREE.Vector2(1, 1) }, uNarrow: { value: 0 } },
    vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */ `uniform vec2 uRes; uniform float uNarrow;
      void main(){
        vec2 uv = gl_FragCoord.xy / uRes;
        float a = 0.0;
        if (uNarrow < 0.5) {
          float rad = 0.78 * clamp(1.0 - length(vec2(uv.x / 0.6, (uv.y - 0.1) / 0.42)) / 0.75, 0.0, 1.0);
          float lin = uv.x < 0.34 ? mix(0.82, 0.55, uv.x / 0.34) : 0.55 * clamp(1.0 - (uv.x - 0.34) / 0.28, 0.0, 1.0);
          a = 1.0 - (1.0 - rad) * (1.0 - lin);
        }
        else {   // on phones the band melts into the dark copy area above it, as the SVG did
          float tf = clamp(1.0 - (1.0 - uv.y) / 0.14, 0.0, 1.0);
          a = tf * tf;
        }
        float wv = clamp(1.0 - uv.y / 0.08, 0.0, 1.0);
        vec3 night = vec3(10.0, 22.0, 34.0) / 255.0;
        gl_FragColor = vec4(night * a + vec3(wv * (1.0 - a)), 1.0 - (1.0 - a) * (1.0 - wv));
      }`,
  }));
  grade.frustumCulled = false;
  grade.renderOrder = 900;
  scene.add(grade);

  await chunk();

  /* ── A little environment light for the metal and the wet bead (rendered on the GPU, so made
        again with each renderer) ── */
  // Its shaders (the little scene's and the generator's own filters, built in a dry run with the
  // generator's draw call stubbed) compile for a render target without blocking before it renders.
  // If three's internals ever change, they simply compile on first use as before.
  let envRT = null;
  const makeEnv = async (alive = () => true) => {
    const pm = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const s = new THREE.Mesh(sky.geometry, sky.material.clone());
    s.material.vertexShader = 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
    s.material.uniforms.cGlow.value = new Color(0xffffff).multiplyScalar(2.5);
    const warm = new THREE.Mesh(new THREE.SphereGeometry(6, 12, 8), new THREE.MeshBasicMaterial({ color: new Color(1, 0.7, 0.4).multiplyScalar(3) }));
    warm.position.set(30, 25, 60);
    const floor = new THREE.Mesh(new THREE.CircleGeometry(95, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x8fa3b5 }));
    floor.position.y = -2;
    envScene.add(s, warm, floor);
    const rt = new THREE.WebGLRenderTarget(1, 1), cg = pm._cubeMapGenerator;
    const ok = cg && typeof cg.render === 'function' && typeof pm._applyPMREM === 'function' && typeof pm._blur === 'function';
    const pending = [];
    renderer.setRenderTarget(rt);
    try {
      if (ok) {
        const draw = cg.render;
        cg.render = () => {};
        try {
          pm._setSize(256);
          pm._getSourceTarget(true);
          const dry = pm._allocateTarget();
          pm._blur(dry, 0.04);
          pm._applyPMREM(dry);
          dry.dispose();
        } finally { cg.render = draw; }
        [pm._blurMaterial, pm._ggxMaterial, pm._integrationMaterial].forEach((m) => {
          if (!m) return;
          cg._boxMesh.material = m;
          pending.push(renderer.compileAsync(cg._boxMesh, cg._cubeCamera.children[0]));
        });
      }
      pending.push(renderer.compileAsync(envScene, camera));
    } catch (_) { /* compiles on first use instead */ }
    renderer.setRenderTarget(null);
    rt.dispose();
    await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 3000))]);
    await chunk();
    if (!alive() || !renderer) { pm.dispose(); return; }
    // The scene is captured now; the filter draws are queued (with their uniforms) and replayed two at a
    // time, a chunk each, so filtering is not one long task.
    const queue = [], draw = ok ? cg.render : null;
    if (draw) cg.render = (t, lod, m) => queue.push([t, lod, m, Object.entries(m.uniforms).map(([k, u]) => [k, u.value])]);
    try { envRT = pm.fromScene(envScene, 0.04, 0.1, 400); } finally { if (draw) cg.render = draw; }
    for (let i = 0; i < queue.length; i++) {
      if (i % 2 === 0) { await chunk(); if (!alive() || !renderer) { pm.dispose(); return; } }
      const [t, lod, m, vals] = queue[i];
      vals.forEach(([k, v]) => { m.uniforms[k].value = v; });
      draw.call(cg, t, lod, m);
    }
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.5;
    pm.dispose();
    [s.material, warm.geometry, warm.material, floor.geometry, floor.material].forEach((x) => x.dispose());
  };
  await makeEnv();
  await chunk();

  /* ── Print timeline ───────────────────────────────────────── */
  const pathPoint = (c, out) => {   // the bead centreline at print time c (and the hop between layers)
    let i = layers.length - 1;
    while (i > 0 && layers[i].t0 > c) i--;
    const L = layers[i], u = (c - L.t0) / L.dur;
    if (u <= 1 || !layers[i + 1]) {
      const th = L.a0 + Math.min(Math.max(u, 0), 1) * Math.PI * 2;
      return out.set(L.r * Math.cos(th), L.y, L.r * Math.sin(th));
    }
    const N = layers[i + 1], k = smooth(0, 1, (c - L.t0 - L.dur) / GAP);
    const th = L.a0 + Math.PI * 2 + (N.a0 - L.a0 - Math.PI * 2) * k, r = L.r + (N.r - L.r) * k;
    return out.set(r * Math.cos(th), L.y + (N.y - L.y) * k + Math.sin(k * Math.PI) * 0.05, r * Math.sin(th));
  };
  // The nozzle rides on the bead it lays: its tip sits just into the top of the bead (which leans
  // in with the corbel, so its crown is a little lower on the upper layers).
  const tipAt = (c) => {
    let i = layers.length - 1;
    while (i > 0 && layers[i].t0 > c) i--;
    return B_HALF * Math.cos(layers[i].tilt) - 0.012;
  };
  const headAt = (c, out) => { pathPoint(c, out).y += tipAt(c); return out; };
  const PARK = new Vector3(1.7, DOME_TOP + 0.45, 1.4);
  const HOLD = 5, APPROACH = 1.6, DISSOLVE = 5;
  const tl = { phase: 'print', t: 0, clock: PRINT_END * 0.7, heat: PRINT_END * 0.7, extrude: 1 };
  const from = new Vector3(), startPos = new Vector3();
  headAt(0, startPos);
  const stepTimeline = (dt) => {
    tl.t += dt;
    if (tl.phase === 'print') {
      tl.clock = Math.min(PRINT_END, tl.clock + dt); tl.heat = tl.clock;
      headAt(tl.clock, head);
      tl.extrude = Math.min(1, tl.extrude + dt * 4);
      if (tl.clock >= PRINT_END) { tl.phase = 'hold'; tl.t = 0; from.copy(head); }
    } else if (tl.phase === 'hold') {   // done: the head lifts away, the dome cools for a few seconds
      tl.heat += dt; tl.extrude = Math.max(0, tl.extrude - dt * 3);
      const k = ease(tl.t / 2.6);
      head.lerpVectors(from, PARK, k); head.y += Math.sin(k * Math.PI) * 0.3;
      if (tl.t > HOLD) {   // the finished dome goes back to the snow; a new one starts at once
        [cur, old] = [old, cur];
        old.p = 0; old.u.uDissolve.value = 0.0001; old.mesh.renderOrder = 0;
        cur.u.uDissolve.value = 0; cur.mesh.renderOrder = 1; cur.mesh.visible = true;
        tl.phase = 'approach'; tl.t = 0; tl.clock = 0; tl.heat = 0;
      }
    } else {   // the head heads for the first ring, the bridge coming down as the old dome melts away below it
      const k = ease(tl.t / APPROACH);
      head.x = PARK.x + (startPos.x - PARK.x) * k; head.z = PARK.z + (startPos.z - PARK.z) * k;
      // highest piece of the old dome still standing (see DOME_DISSOLVE): keep the girder above it
      const yMax = old.mesh.visible ? DOME_TOP * (1 - (-0.05 + 1.45 * old.u.uDissolve.value - 0.57) / 0.78) : -9;
      const want = Math.max(startPos.y, Math.min(PARK.y, yMax - HANG - 0.36 + 0.12));
      head.y += (want - head.y) * Math.min(1, dt * 4);
      if (tl.t > APPROACH && head.y - startPos.y < 0.01) { head.y = startPos.y; tl.phase = 'print'; tl.t = 0; tl.extrude = 0; }
    }
    cur.u.uClock.value = tl.clock; cur.u.uHeat.value = tl.heat;
    pathPoint(tl.clock, cur.u.uHead.value);
    if (old.mesh.visible) {   // the previous dome dissolves, top first, while the new one begins
      old.p = Math.min(1, (old.p || 0) + dt / DISSOLVE);
      old.u.uHeat.value += dt;
      old.u.uDissolve.value = Math.max(0.0001, ease(old.p));
      if (old.p >= 1) old.mesh.visible = false;
    }
  };

  /* ── Camera, pointer, scroll ─────────────────────────────── */
  const ptr = { x: 0, y: 0, tx: 0, ty: 0, mx: 9, my: 9, on: 0, onT: 0 };
  if (finePointer) {
    hero.addEventListener('pointermove', (e) => {
      const b = hero.getBoundingClientRect(), c = stage.getBoundingClientRect();   // the canvas fills the stage
      ptr.tx = ((e.clientX - b.left) / b.width - 0.5) * 2;
      ptr.ty = ((e.clientY - b.top) / b.height - 0.5) * 2;
      ptr.mx = ((e.clientX - c.left) / c.width) * 2 - 1;
      ptr.my = 1 - ((e.clientY - c.top) / c.height) * 2;
      ptr.onT = 1;
    }, { passive: true });
    hero.addEventListener('pointerleave', () => { ptr.tx = ptr.ty = 0; ptr.onT = 0; });
  }
  addEventListener('scroll', () => { ptr.onT = 0; }, { passive: true });
  const placeCamera = (t) => {
    ptr.x += (ptr.tx - ptr.x) * 0.04; ptr.y += (ptr.ty - ptr.y) * 0.04;
    const sc = clamp01(scrollY / Math.max(1, hero.offsetHeight));   // a slow crane-up as the page scrolls
    const az = AZ + Math.sin(t * 0.083) * 0.024 + Math.sin(t * 0.031 + 2) * 0.014 + ptr.x * 0.075;
    const el = EL + Math.sin(t * 0.067 + 1) * 0.007 - ptr.y * 0.022 + sc * 0.06;
    const d = DIST * (1 - sc * 0.06);
    camera.position.set(TARGET.x + d * Math.cos(el) * Math.sin(az), TARGET.y + d * Math.sin(el), TARGET.z + d * Math.cos(el) * Math.cos(az));
    camera.lookAt(TARGET);
  };

  let quality = 1, glowScale = 1;
  const resize = () => {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h || !renderer) return;
    const nar = narrow.matches, A = w / h;
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, nar || w < 760 ? 1.25 : 1.75) * quality);
    renderer.setSize(w, h, false);
    let tanV, sx, sy;
    if (nar) { tanV = 0.2 * Math.max(1, 1.13 / A); sx = 0.07; sy = -0.28; }
    else { tanV = 0.231 * Math.max(1, 1.5 / A); sx = 0.585; sy = -0.25; }
    camera.fov = (2 * Math.atan(tanV) * 180) / Math.PI;
    camera.aspect = A;
    camera.updateProjectionMatrix();
    const e = camera.projectionMatrix.elements;
    e[8] = -sx; e[9] = -sy;   // lens shift: the subject sits right of the copy, the horizon low
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    const bw = renderer.domElement.width, bh = renderer.domElement.height, dpr = renderer.getPixelRatio();
    const px = bh / (2 * tanV);
    snowU.uPx.value = px; snowU.uDpr.value = dpr; snowU.uAspect.value = A;
    partMat.uniforms.uPx.value = px;
    stars.material.uniforms.uDpr.value = dpr;
    city.forEach((c) => { c.material.uniforms.uDpr.value = dpr; });
    glowMat.uniforms.uRes.value.set(bw, bh);
    grade.material.uniforms.uRes.value.set(bw, bh);
    grade.material.uniforms.uNarrow.value = nar ? 1 : 0;
    glowScale = bh / 1000;
  };

  /* ── Per-frame update ────────────────────────────────────── */
  const tmp = new Vector3(), tmp2 = new Vector3();
  let wind = 0, fall = 0, emitAcc = 0, disAcc = 0;
  const snowOn = () => !root.classList.contains('snow-off');
  snowU.uAmt.value = snowOn() ? 1 : 0;
  const update = (dt, t) => {
    stepTimeline(dt);

    frame.position.y = head.y + HANG;
    beam.position.z = head.z - NZ;
    carriage.position.x = head.x;
    hose(head, beam.position.z, frame.position.y);
    for (const f of fairy) f.g.p.y = frame.position.y + f.y;

    const ex = tl.extrude;
    nozzleLight.position.set(head.x, head.y - 0.05, head.z + 0.05);
    nozzleLight.intensity = ex * (4.2 + Math.sin(t * 23) * 0.4 + Math.sin(t * 37.7) * 0.3);
    nozzleGlow.p.copy(head).y -= 0.03;
    nozzleGlow.k = ex * (0.9 + Math.sin(t * 31) * 0.08);
    for (const tr of trail) {
      const c = tl.clock - tr.age;
      if ((tl.phase !== 'print' && tl.phase !== 'hold') || c < 0) { tr.g.k = 0; continue; }
      pathPoint(c, tr.g.p);
      tr.g.p.y += B_HALF * 0.4;
      tmp.subVectors(camera.position, tr.g.p).normalize();
      tr.g.p.addScaledVector(tmp, 0.22);
      tr.g.k = Math.max(0, 1 - (tl.heat - c) / 4) ** 2 * 0.55;
    }
    ledGlow.p.set(head.x + 0.22, frame.position.y + GIRDER_Y + 0.2, head.z + 0.2);
    ledGlow.c.setRGB(ex > 0.5 ? 0.3 : 1, ex > 0.5 ? 1 : 0.25, ex > 0.5 ? 0.45 : 0.15);
    ledGlow.k = (t * 0.8) % 1 < 0.6 ? 1 : 0.15;
    beaconGlow.k = 0.25 + Math.max(0, Math.sin(t * 3.6)) ** 6 * 1.1;
    for (const b of blinkers) b.g.k = ((t + b.ph) / 2.4) % 1 < 0.6 ? 1 : 0.12;
    for (const f of fairy) f.g.k = 0.7 + 0.3 * Math.sin(t * 1.3 + f.ph);
    flushGlows(glowScale);

    // steam from the fresh bead; snow-dust when the dome dissolves
    if (tl.phase === 'print' || tl.phase === 'hold') {
      emitAcc += dt * 16 * (tl.phase === 'print' ? 1 : Math.max(0, 1 - tl.t / HOLD));
      while (emitAcc > 1) {
        emitAcc -= 1;
        const a = 0.15 + R() ** 1.5 * 2.6, c = tl.clock - a;
        if (c < 0) continue;
        pathPoint(c, tmp); tmp.y += B_HALF;
        tmp2.set((R() - 0.5) * 0.08 + wind * 0.08, 0.28 + R() * 0.25, (R() - 0.5) * 0.08);
        emit(0, tmp, tmp2, 2.6 + R() * 1.8, 0.14 + R() * 0.08, 0.8 + R() * 0.5, 0.42 * Math.max(0.15, 1 - a / 3));
      }
    }
    if (old.mesh.visible && old.u.uDissolve.value > 0.001 && old.p < 0.97) {
      disAcc += dt * 55;
      const yf = DOME_TOP * (1 - (mix01(-0.05, 1.4, old.u.uDissolve.value) - 0.28) / 0.78);
      while (disAcc > 1) {
        disAcc -= 1;
        const li = Math.max(0, Math.min(layers.length - 1, Math.round(yf / BEAD_H + (R() - 0.5) * 6)));
        const L = layers[li], th = R() * Math.PI * 2;
        tmp.set(Math.cos(th) * (L.r + 0.08), L.y, Math.sin(th) * (L.r + 0.08));
        tmp2.set(Math.cos(th) * 0.3 + Math.sin(t * 0.19) * 0.4, 0.25 + R() * 0.4, Math.sin(th) * 0.3);
        emit(1, tmp, tmp2, 1.6 + R() * 1.4, 0.035 + R() * 0.03, 0.03, 0.9);
      }
    }
    const gust = Math.sin(t * 0.19) * 0.55 + Math.sin(t * 0.71 + 1.3) * 0.28;
    for (let i = 0; i < PMAX; i++) {
      const q = parts[i];
      if (q.live) {
        q.age += dt;
        if (q.age > q.life) q.live = false;
        else {
          q.v.y += (q.kind ? -0.35 : 0.04) * dt;
          q.v.x += (gust * (q.kind ? 0.5 : 0.18) - q.v.x) * dt * 0.6;
          q.p.addScaledVector(q.v, dt);
        }
      }
      if (!q.live) { pSz[i * 2] = 0; pCol[i * 4 + 3] = 0; continue; }
      const k = q.age / q.life;
      pPos[i * 3] = q.p.x; pPos[i * 3 + 1] = q.p.y; pPos[i * 3 + 2] = q.p.z;
      pSz[i * 2] = q.s0 + (q.s1 - q.s0) * k; pSz[i * 2 + 1] = q.kind ? 0 : 1;
      if (q.kind) { pCol[i * 4] = 0.88; pCol[i * 4 + 1] = 0.93; pCol[i * 4 + 2] = 1; pCol[i * 4 + 3] = q.a * (1 - k) ** 1.2; }
      else {
        const m = Math.min(1, k * 1.8);
        pCol[i * 4] = STEAM_A[0] + (STEAM_B[0] - STEAM_A[0]) * m;
        pCol[i * 4 + 1] = STEAM_A[1] + (STEAM_B[1] - STEAM_A[1]) * m;
        pCol[i * 4 + 2] = STEAM_A[2] + (STEAM_B[2] - STEAM_A[2]) * m;
        pCol[i * 4 + 3] = q.a * smooth(0, 0.12, k) * (1 - k) ** 1.4;
      }
    }
    partGeo.attributes.position.needsUpdate = partGeo.attributes.aCol.needsUpdate = partGeo.attributes.aSz.needsUpdate = true;

    // snow: same gusty wind as the 2D snow
    wind += gust * dt * 0.9; fall += dt * 0.85;
    snowU.uTime.value = t; snowU.uFall.value = fall; snowU.uWind.value.set(wind, 0, Math.sin(t * 0.13) * 0.6);
    snowU.uAmt.value += ((snowOn() ? 1 : 0) - snowU.uAmt.value) * Math.min(1, dt * 2.5 + (dt === 0 ? 1 : 0));
    snow.visible = snowU.uAmt.value > 0.003;
    ptr.on += (ptr.onT - ptr.on) * Math.min(1, dt * 4);
    snowU.uMouseOn.value = ptr.on;
    snowU.uMouse.value.x += (ptr.mx - snowU.uMouse.value.x) * Math.min(1, dt * 10);
    snowU.uMouse.value.y += (ptr.my - snowU.uMouse.value.y) * Math.min(1, dt * 10);
    snowU.uNoz.value.copy(head); snowU.uNozI.value = ex;

    coneMat.uniforms.uTime.value = t;
    stars.material.uniforms.uTime.value = t;
    sea.material.uniforms.uTime.value = t;
    city.forEach((c) => { c.material.uniforms.uTime.value = t; });

    placeCamera(t);
    sky.position.copy(camera.position);
    stars.position.copy(camera.position);
    moon.position.copy(camera.position).addScaledVector(MOON_DIR, 1800);
  };

  /* ── Run loop, visibility, resize, fallbacks ─────────────── */
  // live: a renderer exists and its canvas is in the stage (false while released, or while a new one compiles)
  let raf = 0, last = 0, inView = true, lost = false, started = false, simT = 0, adaptAt = 0, live = true;
  const frames = [];
  const tick = (now) => {
    raf = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    simT += dt;
    update(dt, simT);
    renderer.render(scene, camera);
    // Adaptive resolution: if the GPU can't keep up, render fewer pixels (twice at most).
    frames.push(dt);
    if (frames.length > 120) frames.shift();
    if (!document.hidden && frames.length === 120 && now > adaptAt && quality > 0.7) {
      const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
      if (avg > 0.021) { quality -= 0.15; resize(); frames.length = 0; adaptAt = now + 3000; }
    }
  };
  const still = () => { if (!live) return; update(0, simT); renderer.render(scene, camera); };
  const sync = () => {
    const go = started && live && inView && !document.hidden && !reduce.matches && !lost;
    if (go && !raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
    else if (!go && raf) { cancelAnimationFrame(raf); raf = 0; }
  };

  new IntersectionObserver(([e]) => { inView = e.isIntersecting; sync(); }, { rootMargin: '80px' }).observe(stage);
  // the snow toggles flip html.snow-off; a paused (reduced-motion) scene redraws its still frame
  new MutationObserver(() => { if (!raf && started && reduce.matches) still(); }).observe(root, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', sync);
  reduce.addEventListener('change', () => { sync(); if (reduce.matches && started) still(); });
  narrow.addEventListener('change', () => { resize(); if (!raf && started) still(); });
  new ResizeObserver(() => { resize(); if (!raf && started) still(); }).observe(stage);
  // a real loss shows the illustration again; release() unhooks these before it gives the context up
  const onLost = (e) => { e.preventDefault(); lost = true; sync(); hero.classList.remove('is-3d'); };
  const onRestored = () => { lost = false; still(); hero.classList.add('is-3d'); sync(); };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  // The shadow pass would compile its own shaders on the first frame (and block). Build them ahead,
  // without blocking, on stand-ins that ask for exactly the same programs: copies of the lights in a
  // bare scene (the pass draws with no fog or environment), a geometry with normals, back faces (how
  // the pass draws front-faced casters) and a render target bound. The stand-ins stay alive until the
  // first frame has taken the programs over.
  let shadowProxies = null;
  const precompile = async () => {
    await renderer.compileAsync(scene, camera);   // off the main thread where the driver allows
    if (!shadowProxies) {
      const tri = new THREE.BufferGeometry();
      tri.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      tri.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
      shadowProxies = new THREE.Scene();
      scene.traverse((o) => { if (o.isLight) shadowProxies.add(o.clone()); });
      shadowProxies.add(new THREE.Mesh(tri, new THREE.MeshDepthMaterial({ side: THREE.BackSide })));
      domes.forEach((d) => { d.mesh.customDepthMaterial.side = THREE.BackSide; shadowProxies.add(new THREE.Mesh(tri, d.mesh.customDepthMaterial)); });
    }
    await chunk();
    const rt = new THREE.WebGLRenderTarget(1, 1);
    renderer.setRenderTarget(rt);
    await renderer.compileAsync(shadowProxies, camera);
    if (renderer) renderer.setRenderTarget(null);
    rt.dispose();
  };
  // Draw the scene once in thirds (to the canvas, still invisible; lights always on, so the programs
  // are the real ones), a chunk each: geometry uploads and first draws stay out of the first frame.
  const warmUp = async (alive) => {
    const kids = scene.children.slice(), shown = kids.map((o) => o.visible);
    const lit = kids.map((o) => { let l = false; o.traverse((c) => { if (c.isLight) l = true; }); return l; });
    for (let part = 0; part < 3; part++) {
      if (!alive()) return;
      kids.forEach((o, i) => { o.visible = shown[i] && (lit[i] || i % 3 === part); });
      renderer.render(scene, camera);
      kids.forEach((o, i) => { o.visible = shown[i]; });
      await chunk();
    }
  };
  const dropShadowProxies = () => {
    if (!shadowProxies) return;
    const m = shadowProxies.children.find((o) => o.isMesh);
    m.geometry.dispose(); m.material.dispose();
    shadowProxies = null;
  };

  // First frame: compile shaders, draw, then cross-fade.
  if (reduce.matches) tl.clock = tl.heat = PRINT_END * 0.72;
  resize();
  update(0, 0);
  await chunk();
  await precompile();
  await chunk();
  await warmUp(() => true);
  still();
  dropShadowProxies();
  await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 120); });   // presented (or a background tab)
  started = true;
  hero.classList.add('is-3d');
  sync();
  releaseSetupSlot(); releaseSetupSlot = null;

  /* ── Give the context back far off screen ──────────────────── */
  // Phones cap live WebGL contexts and drop the oldest (the research figures need theirs), so the
  // context is released while the hero is more than ~2 viewports away and made again within ~1.
  // Everything the scene is (timeline, domes, particles, snow) stays; a 2D snapshot of the last frame
  // holds the stage meanwhile, and a new canvas replaces it only once its first frame is drawn.
  let snap = null, gen = 0, failed = false, freeing = null;
  const freeGPU = () => {
    const all = new Set();
    scene.traverse((o) => {
      if (o.geometry) all.add(o.geometry);
      [].concat(o.material || [], o.customDepthMaterial || []).forEach((m) => {
        all.add(m);
        Object.values(m).forEach((v) => { if (v && v.isTexture) all.add(v); });
        if (m.uniforms) Object.values(m.uniforms).forEach((u) => { if (u && u.value && u.value.isTexture) all.add(u.value); });
      });
      if (o.shadow && o.shadow.map) { o.shadow.map.dispose(); o.shadow.map = null; }
    });
    all.forEach((x) => { try { x.dispose(); } catch (_) { /* ignore */ } });   // re-uploaded on the next render
    if (envRT) { envRT.dispose(); envRT = null; scene.environment = null; }
  };
  const release = () => {
    if (failed) return;
    gen++;                                        // cancels a restore still waiting or compiling
    if (!renderer) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    const cv = canvas, r = renderer;
    if (live && !lost && !r.getContext().isContextLost()) {
      still();                                    // draw now: the drawing buffer can only be read in this task
      snap = snap || document.createElement('canvas');
      snap.width = cv.width; snap.height = cv.height;
      snap.getContext('2d').drawImage(cv, 0, 0);
      cv.replaceWith(snap);
    } else if (cv.isConnected) cv.remove();
    live = false;
    cv.removeEventListener('webglcontextlost', onLost);
    cv.removeEventListener('webglcontextrestored', onRestored);
    renderer = canvas = null;
    // the snapshot had to be taken in this task; the teardown can wait for the next one
    freeing = yieldToMain().then(() => {
      freeGPU();
      try { r.dispose(); r.forceContextLoss(); } catch (_) { /* ignore */ }
      freeing = null;
    });
  };
  const restore = async () => {
    if (renderer || failed) return;
    const my = ++gen;
    const done = await slot(stage);               // the rebuild takes its turn like a first setup
    try {
      if (freeing) await freeing;                 // the old context is fully let go first
      if (my !== gen || renderer) return;         // released (or restored) again while waiting
      try {
        makeRenderer();
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
        await chunk();
        if (my !== gen) return;
        await makeEnv(() => my === gen);
        if (my !== gen) return;
        resize();
        await chunk();
        if (my !== gen) return;
        await precompile();
        if (my !== gen) return;
        await chunk();
        await warmUp(() => my === gen);
      } catch (err) {
        if (my !== gen) return;
        console.warn('[hero3d] keeping the illustration:', err);
        failed = true; hero.classList.remove('is-3d'); stage.remove();
        return;
      }
      if (my !== gen) return;                     // released again while compiling
      if (snap && snap.isConnected) snap.replaceWith(canvas); else stage.append(canvas);
      live = true; lost = false;
      frames.length = 0; adaptAt = performance.now() + 3000;   // don't judge the GPU by the compile hitch
      still();                                    // first frame in the same task as the swap
      dropShadowProxies();
      if (snap) snap.width = snap.height = 0;
      hero.classList.add('is-3d');
      sync();
    } finally { done(); }
  };
  new IntersectionObserver((es) => { if (es[es.length - 1].isIntersecting) restore(); }, { rootMargin: '100% 0px' }).observe(stage);
  new IntersectionObserver((es) => { if (!es[es.length - 1].isIntersecting) release(); }, { rootMargin: '200% 0px' }).observe(stage);

  window.__hero3d = {   // read-only numbers for checking performance from the console
    get triangles() { return renderer ? renderer.info.render.triangles : 0; },
    get calls() { return renderer ? renderer.info.render.calls : 0; },
    get pixelRatio() { return renderer ? renderer.getPixelRatio() : 0; },
    get phase() { return tl.phase; },
    get live() { return live; },
  };
}
