/* SSSM Lab — the hero, in three.js: PHOTOREAL PROTOTYPE (loaded by hero-pr.html only).
   The same snowy night on the Ulsan coast as hero3d.js, with the same timeline, layout and behaviour,
   rendered the way a game cinematic would be:
     - PBR materials from CC0 scans (assets/pr): printed mortar that goes from wet and glossy (clearcoat)
       to matte as it cures and holds broken lines of snow on its ledges; galvanized lattice and chipped
       red paint (triplanar, so moving parts don't swim); rubber hose; a snow field with two-scale relief,
       glints where it is lit, and trodden slush round the pad.
     - A dark CC0 night HDRI (Poly Haven "Night Bridge", re-graded cool) for image-based light, and the
       real lunar albedo map (already on the site) for the Moon.
     - Soft PCF shadows from the Moon and both floodlights (each lamp leaves its own tower and the moving
       gantry out of its map); the nozzle lights the fresh bead.
     - Post (EffectComposer): ground-truth-style AO from the depth buffer, raymarched volumetric light
       (contained floodlight shafts that carry the shadows), a small star on each lamp, a tight bloom,
       ACES with a firm grade, MSAA (desktop) or SMAA (phones), film grain, vignette and chromatic
       aberration at the edges. The scene renders into packed float (R11G11B10) where supported.
   Quality steps down a ladder (resolution, MSAA, AO, volumetric steps, shadow maps) when frames run long,
   and phones start on a lighter one. The SVG poster, reduced motion and the context release rule are
   unchanged from hero3d.js. Setup and its rebuild after a GPU release wait their turn with the research
   figures and run in short chunks (assets/fx/fx-sched.js): textures decode off the main thread and
   upload one at a time, and every shader (scene, shadow pass, post passes) compiles without blocking. */

/* THE SITE NO LONGER LOADS THIS MODULE. The hero is a pre-rendered loop of this scene
   (assets/video/hero-*.mp4, its poster the video's first frame; see assets/hero3d.css), so the page
   opens on the render itself and plays it on any laptop. This file is what renders that video:
   tools/capture/stage-hero.html loads it with window.__FX_CAPTURE set (capture mode, below), and
   tools/capture/capture.mjs + encode.mjs turn its frames into the loop. Without __FX_CAPTURE it still
   runs live over a page with svg.scene, exactly as before.

   Capture mode: built at once at the top quality tier and the capture's pixel ratio, half-float
   scene target, every shadow map every frame, no film grain, no pointer or scroll, a still camera, and
   a fixed 1/fps step. The loop is one ring of the dome (period CAP.period, default 12 s): the head
   lays layer K at a calm pace while the dome sinks by exactly one bead height, so the end of the loop
   is the start again, one ring further on (the blinking lights are tuned to whole cycles of it too).
   encode.mjs --crossfade 1 dissolves the one extra second of the take into its start, which hides
   the little that still differs (the ring radii, the snow and steam). */

import { slot, yieldToMain, loadTextureBitmap } from './fx/fx-sched.js';

const NARROW_Q = '(max-width: 760px), (orientation: portrait) and (max-width: 1100px)';
const root = document.documentElement;
const hero = document.querySelector('.hero');
const poster = hero && hero.querySelector('svg.scene');
// { dpr, fps, w, h, narrow?, period?, layer?, angle? } from tools/capture/capture.mjs (--opts)
const CAP = window.__FX_CAPTURE || null;

let releaseSetupSlot = null;   // fx-sched turn held while the first frame is built
if (CAP && hero && root.classList.contains('webgl')) {
  boot().catch((err) => { console.error('[hero3d] capture setup failed:', err); window.__capState = 'failed: ' + err; });
} else if (hero && poster && root.classList.contains('webgl')) {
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
}
float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }`;

const FS_VERT = /* glsl */ 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/* Quality ladders. Desktop starts at the top, phones on their own (SMAA instead of MSAA, quarter-area
   AO, smaller shadow maps, DPR 1.25); a long run of slow frames steps one rung down. */
const DESKTOP_LADDER = [
  { msaa: 4, dpr: 1.35, ao: 0.5, aoDirs: 2, aoSteps: 5, vol: 0.33, volSteps: 14, shadow: 2048, spot: 1024 },
  { msaa: 4, dpr: 1.2, ao: 0.5, aoDirs: 2, aoSteps: 4, vol: 0.3, volSteps: 14, shadow: 2048, spot: 1024 },
  { msaa: 2, dpr: 1.0, ao: 0.5, aoDirs: 2, aoSteps: 4, vol: 0.25, volSteps: 12, shadow: 1024, spot: 512 },
  { msaa: 0, dpr: 0.9, ao: 0.5, aoDirs: 2, aoSteps: 4, vol: 0.25, volSteps: 10, shadow: 1024, spot: 512 },
];
const PHONE_LADDER = [
  { msaa: 0, dpr: 1.25, ao: 0.35, aoDirs: 2, aoSteps: 5, vol: 0.3, volSteps: 14, shadow: 1024, spot: 512 },
  { msaa: 0, dpr: 1.0, ao: 0.35, aoDirs: 2, aoSteps: 4, vol: 0.25, volSteps: 10, shadow: 1024, spot: 512 },
  { msaa: 0, dpr: 0.85, ao: 0.3, aoDirs: 2, aoSteps: 3, vol: 0.25, volSteps: 8, shadow: 512, spot: 512 },
];

async function boot() {
  const THREE = await import('three');
  const url = (p) => new URL(p, import.meta.url).href;
  const [{ EffectComposer }, { Pass, FullScreenQuad }, { ShaderPass }, { SMAAPass }, { HDRLoader }] = await Promise.all([
    import('three/addons/postprocessing/EffectComposer.js'),
    import('three/addons/postprocessing/Pass.js'),
    import('three/addons/postprocessing/ShaderPass.js'),
    import('three/addons/postprocessing/SMAAPass.js'),
    import('three/addons/loaders/HDRLoader.js'),
  ]);
  const { Vector3, Vector2, Color } = THREE;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const narrow = matchMedia(NARROW_Q);
  const finePointer = matchMedia('(pointer: fine)').matches;
  const R = rng(20261224);
  const phone = narrow.matches || !finePointer;
  // the video: one rung above the desktop top (more AO and volumetric samples, bigger shadow maps)
  const CAP_LADDER = CAP && [{ msaa: 4, dpr: CAP.dpr || 2, ao: 0.5, aoDirs: 3, aoSteps: 8, vol: 0.33, volSteps: 28, shadow: 4096, spot: 2048, ...(CAP.tier || {}) }];
  const LADDER = CAP ? CAP_LADDER : phone ? PHONE_LADDER : DESKTOP_LADDER;
  let level = 0;
  const Q = () => LADDER[level];
  const msaa = () => Q().msaa;   // 0: SMAA instead

  const stage = document.createElement('div');
  stage.className = 'hero3d';
  stage.setAttribute('aria-hidden', 'true');
  if (poster) poster.after(stage); else hero.prepend(stage);   // (the capture stage has no poster)
  const chunk = () => yieldToMain();   // between setup chunks: each stays well under 40 ms

  /* ── Assets: CC0 scans (shared in assets/pr), the Moon map the site already has, a night HDRI ── */
  // Images decode off the main thread (createImageBitmap); they upload one at a time further down.
  const loadTex = (p, srgb) => loadTextureBitmap(THREE, url(p), { srgb }).then((t) => {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  }, () => null);
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
  const toHalf = (src) => {   // float32 -> float16 bits, round to nearest (HDR values: no denormals needed)
    const u = new Uint32Array(src.buffer, src.byteOffset, src.length), out = new Uint16Array(src.length);
    for (let i = 0; i < u.length; i++) {
      const x = u[i], sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 112;
      out[i] = e <= 0 ? sign : e >= 31 ? sign | 0x7c00 : sign | Math.min(0x7c00, (e << 10) + (((x & 0x7fffff) + 0x1000) >> 13));
    }
    return out;
  };
  const [cAlb, cNrm, cOrm, sNrm, sRgh, stAlb, stOrm, pAlb, pRgh, pMtl, moonMap, envHdr] = await Promise.all([
    ['pr/concrete-mortar-albedo-1k.webp', 1], ['pr/concrete-mortar-normal-1k.webp'], ['pr/concrete-mortar-orm-1k.webp'],
    ['pr/snow-fresh-normal-1k.webp'], ['pr/snow-fresh-rough-512.webp'],
    ['pr/steel-brushed-albedo-512.webp', 1], ['pr/steel-brushed-orm-512.webp'],
    ['pr/paint-red-chipped-albedo-512.webp', 1], ['pr/paint-red-chipped-rough-512.webp'], ['pr/paint-red-chipped-metal-512.webp'],
    ['fx/moon/moon-color.jpg', 1],
  ].map(([p, s]) => within(loadTex(p, s), 9000)).concat(
    within(new Promise((res) => new HDRLoader().setDataType(THREE.FloatType).load(url('pr/hdri-night-snowfield-512.hdr'), (t) => {
      // parse as float, then pack to half in a task of its own: two short tasks instead of one ~40 ms
      yieldToMain().then(() => { t.image.data = toHalf(t.image.data); t.type = THREE.HalfFloatType; res(t); });
    }, undefined, () => res(null))), 9000)));
  if (moonMap) moonMap.wrapS = THREE.ClampToEdgeWrapping;
  releaseSetupSlot = await slot(stage);   // nearest the viewport, so normally first

  /* ── Renderer ─────────────────────────────────────────────── */
  // The renderer, its canvas and the post chain are made again by restore() when the hero comes back
  // near the screen after release() gave the context up (see the end of boot()).
  let renderer = null, canvas = null;
  const makeRenderer = () => {
    canvas = document.createElement('canvas');
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    renderer.setClearColor(0x0a1622, 1);
    renderer.toneMapping = THREE.NoToneMapping;   // the grade pass tone maps
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.info.autoReset = false;
  };
  makeRenderer();
  stage.append(canvas);
  const gl = renderer.getContext();
  const maxPoint = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] || 64;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  [cAlb, cNrm, cOrm, stAlb, stOrm, pAlb, pRgh, pMtl].forEach((t) => { if (t) t.anisotropy = Math.min(4, aniso); });
  [sNrm, sRgh].forEach((t) => { if (t) t.anisotropy = aniso; });   // the snow is seen at grazing angles
  // upload the decoded images one per chunk (also after a GPU release, when they were freed)
  const textures = [cAlb, cNrm, cOrm, sNrm, sRgh, stAlb, stOrm, pAlb, pRgh, pMtl, moonMap].filter(Boolean);
  const uploadTextures = async (alive) => {
    for (const t of textures) {
      if (!alive()) return;
      renderer.initTexture(t);
      await chunk();
    }
  };
  // The environment's PMREM generator starts early: its shader compiles while the scene builds.
  // Its filter materials are built without drawing anything (the generator's draw call is stubbed
  // for one dry run) and compiled for a render target, as they will draw, so filtering never waits
  // on a shader. If three's internals ever change, they simply compile on first use as before.
  let pmrem = null, pmremReady = null;
  const startEnv = () => {
    pmrem = new THREE.PMREMGenerator(renderer);
    pmremReady = null;
    if (envHdr) {
      envHdr.mapping = THREE.EquirectangularReflectionMapping;
      const rt = new THREE.WebGLRenderTarget(1, 1), cg = pmrem._cubeMapGenerator;
      renderer.setRenderTarget(rt);
      try {
        pmrem.compileEquirectangularShader();
        if (cg && typeof cg._compileMaterial === 'function' && typeof pmrem._applyPMREM === 'function' && pmrem._ggxMaterial === null) {
          const draw = cg.render;
          cg.render = () => {};
          try {
            pmrem._setSize(envHdr.image.width / 4);
            pmrem._getSourceTarget();
            const dry = pmrem._allocateTarget();
            pmrem._applyPMREM(dry);
            dry.dispose();
          } finally { cg.render = draw; }
          // compile for a render target, and keep a promise that settles when the driver is done
          pmremReady = Promise.all([cg._equirectMaterial, pmrem._ggxMaterial, pmrem._integrationMaterial].filter(Boolean).map((m) => {
            cg._boxMesh.material = m;
            return renderer.compileAsync(cg._boxMesh, cg._cubeCamera.children[0]);
          }));
        }
      } catch (_) { /* compiles on first use instead */ }
      renderer.setRenderTarget(null);
      rt.dispose();
      renderer.initTexture(envHdr);
    }
    return pmrem;
  };
  await chunk();
  startEnv();
  await chunk();
  await uploadTextures(() => true);

  // ACES as the grade pass applies it, and its inverse: colours hero3d.js tuned as display values
  // (sky, far coast, sea) are fed in so they come out of the tone curve where they were.
  const EXPOSURE = 1.0;
  const acesFit = (v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
  const aces = (r, g, b) => {
    const e = EXPOSURE / 0.6; r *= e; g *= e; b *= e;
    const fr = acesFit(0.59719 * r + 0.35458 * g + 0.04823 * b), fg = acesFit(0.07600 * r + 0.90834 * g + 0.01566 * b), fb = acesFit(0.02840 * r + 0.13383 * g + 0.83777 * b);
    return [clamp01(1.60475 * fr - 0.53108 * fg - 0.07367 * fb), clamp01(-0.10208 * fr + 1.10813 * fg - 0.00605 * fb), clamp01(-0.00327 * fr - 0.07276 * fg + 1.07602 * fb)];
  };
  const untone = (hex, k = 1) => {
    const t = new Color(hex), want = [t.r * k, t.g * k, t.b * k], x = want.map((v) => Math.max(v, 1e-4) * 3);
    for (let i = 0; i < 60; i++) {
      const f = aces(x[0], x[1], x[2]);
      for (let c = 0; c < 3; c++) x[c] *= f[c] > 1e-7 ? Math.pow(Math.max(want[c], 1e-5) / f[c], 0.7) : 1.6;
    }
    return new Color(x[0], x[1], x[2]);
  };

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(untone(0x2b4862), 45, 1150);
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

  /* ── Sky: gradient, moon glow, city light low on the left, a thin moonlit veil of cloud ── */
  const sky = new THREE.Mesh(new THREE.SphereGeometry(100, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    uniforms: {
      uMoon: { value: MOON_DIR }, uCity: { value: new THREE.Vector2(fwd.x - right.x * 1.6, fwd.z - right.z * 1.6).normalize() },
      cTop: { value: untone(0x0a1622) }, cMid: { value: untone(0x13283b) }, cLow: { value: untone(0x22405a) },
      cHor: { value: untone(0x31516d) }, cGlow: { value: new Color(0xd6e2ee).multiplyScalar(0.9) }, cCity: { value: new Color(0x8a6a52).multiplyScalar(1.1) },
      uTime: { value: 0 }, uCloud: { value: 1 },
    },
    vertexShader: /* glsl */ `varying vec3 vDir;
      void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); p.z = p.w * 0.999999; gl_Position = p; }`,
    fragmentShader: /* glsl */ `${GLSL_NOISE}
      uniform vec3 uMoon, cTop, cMid, cLow, cHor, cGlow, cCity; uniform vec2 uCity; uniform float uTime, uCloud; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir); float e = d.y;
        vec3 col = mix(cHor, cLow, smoothstep(-0.01, 0.09, e));
        col = mix(col, cMid, smoothstep(0.07, 0.30, e));
        col = mix(col, cTop, smoothstep(0.26, 0.72, e));
        float a = acos(clamp(dot(d, uMoon), -1.0, 1.0));
        float halo = 0.22 * exp(-a * a / 0.0025) + 0.04 * exp(-a / 0.07) + 0.012 * exp(-a / 0.35);
        // a thin veil of high cloud: lit by the moon (strongly forward), dark against the zenith
        vec2 cp = d.xz / max(e + 0.08, 0.04) * 1.6 + vec2(uTime * 0.004, uTime * 0.0015);
        float cl = vnoise(vec3(cp, 1.0)) * 0.6 + vnoise(vec3(cp * 2.7, 4.0)) * 0.3 + vnoise(vec3(cp * 7.1, 9.0)) * 0.1;
        cl = smoothstep(0.42, 0.85, cl) * smoothstep(0.02, 0.12, e) * (1.0 - smoothstep(0.35, 0.7, e)) * uCloud;
        col += cGlow * halo;
        col += cGlow * cl * (0.008 + 0.14 * exp(-a / 0.18) + 0.03 * exp(-a / 0.6));
        float c = max(dot(normalize(d.xz + 1e-5), uCity), 0.0);
        col += cCity * pow(c, 4.0) * exp(-max(e, 0.0) * 16.0) * 0.22 * (1.0 + cl * 1.5);
        gl_FragColor = vec4(col, 1.0);
      }`,
  }));
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  scene.add(sky);

  /* ── Stars (fewer than the stylised scene: the moon and the city wash most of them out) ── */
  const stars = (() => {
    const N = 2200, pos = new Float32Array(N * 3), dat = new Float32Array(N * 3);
    const moonCos = Math.cos(0.18);
    let n = 0;
    while (n < N) {
      const y = 0.015 + 0.985 * R(), r = Math.sqrt(1 - y * y), ph = R() * Math.PI * 2;
      const x = r * Math.cos(ph), z = r * Math.sin(ph);
      if (x * MOON_DIR.x + y * MOON_DIR.y + z * MOON_DIR.z > moonCos) continue;
      pos.set([x * 1700, y * 1700, z * 1700], n * 3);
      dat.set([0.8 + R() ** 5 * 2.2, 0.22 + R() ** 2 * 0.78, R() < 0.25 ? 0.4 + R() : 0], n * 3);
      n++;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aS', new THREE.BufferAttribute(dat, 3));
    const p = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uDpr: { value: 1 }, uMoon: { value: MOON_DIR }, uGain: { value: 1.3 } },
      vertexShader: /* glsl */ `attribute vec3 aS; uniform float uTime, uDpr; uniform vec3 uMoon; varying float vB;
        void main(){
          vec3 d = normalize(position);
          float tw = aS.z > 0.0 ? 0.55 + 0.45 * sin(uTime * (1.1 + aS.z * 1.7) + aS.z * 91.0) : 1.0;
          float near = acos(clamp(dot(d, uMoon), -1.0, 1.0));
          vB = aS.y * tw * smoothstep(0.03, 0.25, d.y) * smoothstep(0.18, 0.6, near);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aS.x * uDpr;
        }`,
      fragmentShader: /* glsl */ `uniform float uGain; varying float vB;
        void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float a = smoothstep(1.0, 0.0, dot(d, d)); gl_FragColor = vec4(vec3(0.92, 0.95, 1.0) * vB * a * uGain, 1.0); }`,
    }));
    p.frustumCulled = false;
    scene.add(p);
    return p;
  })();

  await chunk();

  /* ── The Moon: a billboard sphere with the real lunar albedo map (LRO, already on the site) ── */
  const moon = (() => {
    let map = moonMap;
    if (!map) {   // fallback: a plain warm disc
      const c = document.createElement('canvas'); c.width = c.height = 4;
      const g = c.getContext('2d'); g.fillStyle = '#d8d4c8'; g.fillRect(0, 0, 4, 4);
      map = new THREE.CanvasTexture(c); map.colorSpace = THREE.SRGBColorSpace;
    }
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uMap: { value: map }, uSize: { value: 1800 * Math.tan(0.04) }, uGain: { value: 1.6 } },
      vertexShader: /* glsl */ `uniform float uSize; varying vec2 vUv;
        void main(){ vUv = position.xy; vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0); mv.xy += position.xy * uSize; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: /* glsl */ `uniform sampler2D uMap; uniform float uGain; varying vec2 vUv;
        void main(){
          float r = length(vUv), fw = fwidth(r);
          float a = 1.0 - smoothstep(1.0 - fw * 1.5, 1.0, r);
          if (a <= 0.0) discard;
          vec3 n = vec3(vUv, sqrt(max(1.0 - r * r, 0.0)));
          float lat = asin(clamp(n.y, -1.0, 1.0)), lon = atan(n.x, n.z);
          vec3 tex = texture2D(uMap, vec2(0.5 + lon / 6.2831853, 0.5 + lat / 3.1415927)).rgb;
          gl_FragColor = vec4(tex * uGain * mix(0.8, 1.0, pow(n.z, 0.35)), a);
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
  const ridge = (z, x0, x1, step, top, cb, cc, capFrom) => {
    const cols = Math.ceil((x1 - x0) / step) + 1, pos = [], colr = [], idx = [];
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
    const far = ridge(-1700, -2600, 2200, 16, (x) => 18 + 60 * n1(x * 0.0042 + 3) + 40 * Math.abs(n1(x * 0.013 + 9) - 0.5) * 2, untone(0x233d55), untone(0x5a748e), 78);
    const near = ridge(-960, -1500, 1300, 10, (x) => 3 + 12 * n1(x * 0.009 + 4) + 4 * n1(x * 0.05), untone(0x172c41), untone(0x172c41), 999);
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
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
    env.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: untone(0x10223a), fog: false })));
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
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        defines: mirror ? { MIRROR: 1 } : {},
        uniforms: { uTime: { value: 0 }, uDpr: { value: 1 }, uGain: { value: mirror ? 1.2 : 1.9 } },
        vertexShader: /* glsl */ `attribute vec3 aC, aD; uniform float uTime, uDpr, uGain; varying vec3 vC;
          void main(){
            float tw = 0.8 + 0.2 * sin(uTime * (0.7 + fract(aD.z) * 2.0) + aD.z);
            #ifdef MIRROR
              tw = 0.45 + 0.55 * sin(uTime * (1.6 + fract(aD.z * 3.1)) + aD.z * 7.0);
            #endif
            vC = aC * aD.y * tw * uGain;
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
      uniforms: {
        uTime: { value: 0 }, uMoon: { value: MOON_DIR }, cDeep: { value: untone(0x0a1724) }, cHor: { value: untone(0x2e4d68) },
        cSky: { value: untone(0x13283b) }, cMoon: { value: new Color(0xf3f0e6).multiplyScalar(1.6) },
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
        }`,
    }));
    env.add(m);
    return m;
  })();

  /* ── Lights first: the snow and the dome read their positions for glints and volumetrics ── */
  const AIM = new Vector3(0, 1.3, 0.9);   // the face of the dome we look at
  const SPOT_POS = [-1, 1].map((sx) => new Vector3(sx * (TX + 0.34), TH + 0.32, TZ + 0.3));
  const SPOT_TGT = [-1, 1].map((sx) => AIM.clone().setX(sx * 0.3));
  const SPOT_DIR = SPOT_POS.map((p, i) => new Vector3().subVectors(SPOT_TGT[i], p).normalize());
  const SPOT_ANGLE = 0.56, SPOT_PEN = 0.7;
  const glintU = { uSpotP: { value: SPOT_POS }, uSpotD: { value: SPOT_DIR }, uSpotCos: { value: new Vector2(Math.cos(SPOT_ANGLE), Math.cos(SPOT_ANGLE * (1 - SPOT_PEN))) } };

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
    const g = new THREE.PlaneGeometry(130, 62, 150, 70).rotateX(-Math.PI / 2).translate(0, 0, 13);
    const p = g.attributes.position, uv = g.attributes.uv, col = new Float32Array(p.count * 3);
    for (let i0 = 0; i0 < p.count; i0 += 3600) {   // in slices, a chunk each
      for (let i = i0, n = Math.min(p.count, i0 + 3600); i < n; i++) {
        const lx = p.getX(i), lz = p.getZ(i);
        p.setY(i, groundH(lx * cA + lz * sA, -lx * sA + lz * cA, lx, lz));
        const k = 1 - 0.62 * smooth(-13, -15.6, lz);   // wet dark rock at the waterline
        col[i * 3] = k * 0.97; col[i * 3 + 1] = k * 0.985; col[i * 3 + 2] = k;
        uv.setXY(i, uv.getX(i) * 130 / 2.6, uv.getY(i) * 62 / 2.6);   // the snow scan, in 2.6 m tiles
      }
      await chunk();
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: 0xe6edf3, roughness: 1, metalness: 0, vertexColors: true, normalMap: sNrm, normalScale: new Vector2(0.85, 0.85), roughnessMap: sRgh });
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, glintU);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\n${GLSL_NOISE}`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          float big = vnoise(vWPos * 0.21);
          diffuseColor.rgb *= 0.94 + 0.06 * vnoise(vWPos * 1.3) + 0.03 * big;
          // round the pad the snow is trodden into grey slush, wet and a little glossy under the lamps
          float pr = length(vWPos.xz) + (vnoise(vWPos * 1.7) - 0.5) * 0.9 + (vnoise(vWPos * 6.0) - 0.5) * 0.25;
          float slush = (1.0 - smoothstep(3.3, 4.6, pr)) * smoothstep(0.25, 0.7, vnoise(vWPos * 2.3) * 0.6 + 0.5 * (1.0 - smoothstep(2.6, 3.4, pr)));
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.43, 0.44), slush * 0.75);`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = clamp(roughnessFactor * (0.85 + 0.3 * big), 0.45, 1.0);
          roughnessFactor = mix(roughnessFactor, 0.32, slush);`)
        .replace('#include <normal_fragment_maps>', `
          #ifdef USE_NORMALMAP_TANGENTSPACE
          {
            // two scales of the scan, blended (whiteout), so the 2.6 m tile never repeats visibly
            vec3 n1 = texture2D(normalMap, vNormalMapUv).xyz * 2.0 - 1.0;
            vec3 n2 = texture2D(normalMap, vNormalMapUv * 0.23 + vec2(0.37, 0.61)).xyz * 2.0 - 1.0;
            vec3 mapN = normalize(vec3(n1.xy * mix(0.6, 1.0, big) + n2.xy * 1.2, n1.z * n2.z));
            mapN.xy *= normalScale;
            normal = normalize(tbn * mapN);
          }
          #endif`)
        .replace('#include <aomap_fragment>', `#include <aomap_fragment>
          {
            // glints: a few ice facets per square metre flash where the snow is lit (direct light only)
            vec2 q = vWPos.xz * 34.0; vec2 cell = floor(q);
            float h1 = hash12(cell), h2 = hash12(cell + 19.17);
            vec3 Vd = normalize(cameraPosition - vWPos);
            float tw = pow(0.5 + 0.5 * sin(h2 * 70.0 + dot(Vd, vec3(61.0, 37.0, 53.0))), 24.0);
            float aa = 1.0 - smoothstep(0.25, 0.9, length(fwidth(q)));
            float shape = smoothstep(0.32, 0.0, length(fract(q) - 0.5));
            float lit = dot(reflectedLight.directDiffuse, vec3(0.333));
            reflectedLight.directSpecular += vec3(0.85, 0.92, 1.0) * step(0.965, h1) * tw * aa * shape * lit * 70.0 * (1.0 - slush);
          }`);
    };
    mat.customProgramCacheKey = () => 'sssm-pr-snowfield';
    env.add(mesh(g, mat, { cast: false, receive: true }));
  }

  await chunk();

  // The concrete slab the dome is printed on: the same mortar, a little damp from the snow melting on it.
  {
    const t = (src, k) => { if (!src) return null; const c = src.clone(); c.repeat.set(k, k); return c; };
    scene.add(mesh(new THREE.CylinderGeometry(2.42, 2.5, 0.2, 72).translate(0, -0.1, 0),
      new THREE.MeshStandardMaterial({ color: 0x8c8f90, roughness: 0.75, map: t(cAlb, 3), normalMap: t(cNrm, 3), roughnessMap: t(cOrm, 3), aoMap: t(cOrm, 3) }), { cast: false, receive: true }));
  }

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
    // texture v: arc length round the bead section (a seam vertex closes the ring); u: along the bead.
    // The scan is stretched along the print path, so its pores read as drag marks from the nozzle.
    const TU = 0.95, TV = 0.32, per = [0];
    for (let k = 1; k <= PROFILE; k++) per.push(per[k - 1] + Math.hypot(prof[k % PROFILE][0] - prof[k - 1][0], prof[k % PROFILE][1] - prof[k - 1][1]));
    const P1 = PROFILE + 1;
    const segs = layers.map((L) => Math.max(36, Math.min(112, Math.round(L.r * 58))));
    let nv = 0, ni = 0;
    segs.forEach((n) => { nv += (n + 1) * P1 + 2 * (PROFILE + 1); ni += n * PROFILE * 6 + 2 * PROFILE * 3; });
    const pos = new Float32Array(nv * 3), off = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uvs = new Float32Array(nv * 2);
    const at = new Float32Array(nv), al = new Float32Array(nv), idx = new Uint32Array(ni);
    let v = 0, q = 0;
    layers.forEach((L, li) => {
      const n = segs[li], ct = Math.cos(L.tilt), st = Math.sin(L.tilt), lf = li / (layers.length - 1);
      const pr = prof.map(([x, y]) => [x * ct - y * st, x * st + y * ct]);
      const nr = pn.map(([x, y]) => [x * ct - y * st, x * st + y * ct]);
      const uo = R() * 3;
      // position = point on the bead's centreline; aOff = offset to the surface (scaled in the shader)
      const put = (c, s, k, t, tx, tz, u, vv) => {
        pos[v * 3] = L.r * c; pos[v * 3 + 1] = L.y; pos[v * 3 + 2] = L.r * s;
        if (k >= 0) { off[v * 3] = c * pr[k][0]; off[v * 3 + 1] = pr[k][1]; off[v * 3 + 2] = s * pr[k][0]; }
        if (tx === undefined) { nor[v * 3] = c * nr[k][0]; nor[v * 3 + 1] = nr[k][1]; nor[v * 3 + 2] = s * nr[k][0]; }
        else { nor[v * 3] = tx; nor[v * 3 + 2] = tz; }
        uvs[v * 2] = u; uvs[v * 2 + 1] = vv;
        at[v] = t; al[v] = lf;
        return v++;
      };
      const base = v;
      for (let j = 0; j <= n; j++) {
        const u = j / n, th = L.a0 + u * Math.PI * 2, c = Math.cos(th), s = Math.sin(th), t = L.t0 + u * L.dur;
        for (let k = 0; k <= PROFILE; k++) put(c, s, k % PROFILE, t, undefined, undefined, uo + (u * Math.PI * 2 * L.r) / TU, per[k] / TV);
      }
      for (let j = 0; j < n; j++) {
        for (let k = 0; k < PROFILE; k++) {
          const A = base + j * P1 + k, B = A + 1, C = A + P1, D = B + P1;
          idx[q++] = A; idx[q++] = B; idx[q++] = C; idx[q++] = B; idx[q++] = D; idx[q++] = C;
        }
      }
      for (const end of [0, 1]) {   // flat end caps, so the cut ends of a bead are closed
        const th = L.a0 + end * Math.PI * 2, c = Math.cos(th), s = Math.sin(th), t = L.t0 + end * L.dur;
        const sg = end ? 1 : -1, tx = -s * sg, tz = c * sg;
        const center = put(c, s, -1, t, tx, tz, 0.5, 0.5), ring = v;
        for (let k = 0; k < PROFILE; k++) put(c, s, k, t, tx, tz, 0.5 + pr[k][0] / TV, 0.5 + pr[k][1] / TV);
        for (let k = 0; k < PROFILE; k++) {
          const k1 = (k + 1) % PROFILE;
          if (end) { idx[q++] = center; idx[q++] = ring + k; idx[q++] = ring + k1; } else { idx[q++] = center; idx[q++] = ring + k1; idx[q++] = ring + k; }
        }
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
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
    varying float vAge; varying float vL; varying float vProf; varying vec3 vWPos;`;
  const DOME_VERT = /* glsl */ `
    // the bead exists from the nozzle back; the next ring of vertices is gathered under the nozzle,
    // so the bead necks down into it (and everything not yet printed collapses to nothing)
    float ahead = aT - uClock;
    float grow = ahead <= 0.0 ? 1.0 : (ahead < uTaper ? 0.3 : 0.0);
    vec3 transformed = (ahead <= 0.0 ? position : uHead) + aOff * grow;
    vAge = uHeat - min(aT, uClock); vL = aL; vProf = aOff.y * ${(1 / B_HALF).toFixed(4)};
    // the dome's own space (it sits at the origin): the video sinks it as it prints, and its
    // mottling and ledge snow must ride with it, not crawl over it
    vWPos = transformed;`;
  const DOME_DISSOLVE = /* glsl */ `
    float dField = (1.0 - vWPos.y / uTop) * 0.78 + vnoise(vWPos * 5.0) * 0.45 + vnoise(vWPos * 17.0) * 0.12;
    float dCut = mix(-0.05, 1.4, uDissolve);
    if (uDissolve > 0.0 && dField < dCut) discard;`;
  const makeDome = () => {
    const domeU = { uClock: { value: 0 }, uHeat: { value: 0 }, uTaper: { value: 0.16 / SPEED }, uHead: { value: new Vector3() }, uDissolve: { value: 0 }, uTop: { value: DOME_TOP } };
    const domeMat = new THREE.MeshPhysicalMaterial({
      color: 0xbdbab4, roughness: 1, metalness: 0,
      map: cAlb, normalMap: cNrm, normalScale: new Vector2(1.15, 1.15), roughnessMap: cOrm, aoMap: cOrm, aoMapIntensity: 0.8,
      clearcoat: 1, clearcoatRoughness: 0.08,
    });
    domeMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, domeU);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>${DOME_VERT_PARS}`)
        .replace('#include <begin_vertex>', DOME_VERT);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform float uDissolve, uTop; varying float vAge; varying float vL; varying float vProf; varying vec3 vWPos;
          ${GLSL_NOISE}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
          ${DOME_DISSOLVE}
          float dEdge = uDissolve > 0.0 ? smoothstep(0.08, 0.0, dField - dCut) : 0.0;
          float cure = smoothstep(0.5, 9.0, vAge);
          float snowAmt = 0.0;`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          diffuseColor.rgb *= mix(0.93, 1.05, vnoise(vWPos * 6.0)) * mix(0.94, 1.04, fract(vL * 13.37));
          diffuseColor.rgb *= mix(vec3(0.5, 0.49, 0.47), vec3(1.0), cure);   // wet mortar is darker`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = mix(0.32, clamp(roughnessFactor * 1.05, 0.55, 1.0), cure);`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          {
            // the older ledges hold snow: on the upper shoulder of each bead, where the next one steps in;
            // fresh beads are too warm for it
            vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
            float upness = dot(normal, upV);
            // noise stretched round the dome, so the snow lies in broken lines along each ledge
            vec3 sq = vec3(vWPos.x * 7.0, vWPos.y * 34.0, vWPos.z * 7.0);
            float spat = vnoise(sq) * 0.65 + vnoise(vWPos * 3.0) * 0.35;
            snowAmt = smoothstep(0.5, 0.9, upness + vProf * 0.3) * smoothstep(9.0, 36.0, vAge) * smoothstep(0.42, 0.6, spat);
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.9, 0.95), snowAmt);
            roughnessFactor = mix(roughnessFactor, 0.72, snowAmt);
            normal = normalize(mix(normal, upV, snowAmt * 0.45));
          }`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          {
            float hk = clamp(vAge / 7.0, 0.0, 1.0);
            vec3 hot = mix(vec3(1.0, 0.42, 0.1), vec3(1.0, 0.24, 0.03), smoothstep(0.0, 0.12, hk));
            hot = mix(hot, vec3(0.45, 0.05, 0.01), smoothstep(0.12, 0.6, hk));
            totalEmissiveRadiance += hot * pow(1.0 - hk, 2.4) * 2.6 * step(0.0, vAge);
            totalEmissiveRadiance += vec3(0.6, 0.78, 1.0) * dEdge * 1.6;
          }`)
        .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
          #ifdef USE_CLEARCOAT
            material.clearcoat *= (1.0 - cure) * (1.0 - snowAmt);   // the wet film dries off as it cures
            material.clearcoatRoughness = mix(material.clearcoatRoughness, 0.35, cure);
          #endif`);
    };
    domeMat.customProgramCacheKey = () => 'sssm-pr-dome';
    const domeDepth = new THREE.MeshDepthMaterial();
    domeDepth.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, domeU);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>${DOME_VERT_PARS}`)
        .replace('#include <begin_vertex>', DOME_VERT);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\nuniform float uDissolve, uTop; varying vec3 vWPos;\n${GLSL_NOISE}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DOME_DISSOLVE}`);
    };
    domeDepth.customProgramCacheKey = () => 'sssm-pr-dome-depth';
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
  // Shadow layers. The floodlights sit on the front towers and shine past their own lattice and, late in
  // a print, level with the bridge: those shadows would stripe and black out the face of the dome, so
  // each lamp's shadow map leaves out its own tower and the moving gantry (the moon still casts them all).
  const GANTRY_LAYER = 1, FRONT_L = 3, FRONT_R = 4;
  [GANTRY_LAYER, FRONT_L, FRONT_R].forEach((l) => camera.layers.enable(l));
  // Triplanar PBR in object space (the merged parts have no UVs, and moving parts must not swim).
  const triMat = (params, maps, scale, key) => {
    const m = new THREE.MeshStandardMaterial(params);
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, { tTriA: { value: maps.alb }, tTriR: { value: maps.rgh }, tTriM: { value: maps.mtl }, uTriS: { value: scale } });
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vTriP; varying vec3 vTriN;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTriP = position; vTriN = normal;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>
          varying vec3 vTriP; varying vec3 vTriN; uniform sampler2D tTriA, tTriR, tTriM; uniform float uTriS;
          vec4 tri(sampler2D t){
            vec3 w = pow(abs(normalize(vTriN)), vec3(4.0)); w /= w.x + w.y + w.z; vec3 p = vTriP * uTriS;
            return texture2D(t, p.zy) * w.x + texture2D(t, p.xz) * w.y + texture2D(t, p.xy) * w.z;
          }`)
        .replace('#include <map_fragment>', maps.alb ? 'diffuseColor.rgb *= tri(tTriA).rgb;' : '')
        .replace('#include <roughnessmap_fragment>', maps.rgh ? `float roughnessFactor = roughness * mix(1.0, tri(tTriR).g, ${(maps.rmix ?? 1).toFixed(2)});` : '#include <roughnessmap_fragment>')
        .replace('#include <metalnessmap_fragment>', maps.mtl ? `float metalnessFactor = metalness * tri(tTriM).${maps.mch || 'b'};` : '#include <metalnessmap_fragment>');
    };
    m.customProgramCacheKey = () => 'sssm-pr-tri-' + key;
    return m;
  };
  // galvanized lattice: zinc grey, half-polished, the brushed scan for its streaks and smudges
  const steel = triMat({ color: 0x969fa8, roughness: stOrm ? 1.7 : 0.5, metalness: 0.75 }, { alb: stAlb, rgh: stOrm }, 2.2, 'steel');
  const dark = triMat({ color: 0x29323b, roughness: 0.55, metalness: 0.25 }, { rgh: pRgh, rmix: 0.35 }, 2.5, 'dark');   // powder-coated, a little worn
  const red = pAlb ? triMat({ color: 0xffffff, roughness: 1, metalness: 1 }, { alb: pAlb, rgh: pRgh, mtl: pMtl, mch: 'g' }, 3.2, 'red')
    : new THREE.MeshStandardMaterial({ color: 0xd43126, roughness: 0.42, metalness: 0.1 });
  const snowCap = new THREE.MeshStandardMaterial({ color: 0xedf3f7, roughness: 0.8 });
  const lamp = new THREE.MeshBasicMaterial({ color: new Color(0xffe2b8).multiplyScalar(14) });
  {
    const tparts = towers.map(() => []), caps = [];
    towers.forEach(([x, z], ti) => {   // square lattice towers
      const parts = tparts[ti];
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
    });
    // the back pair as one mesh; each front tower on its own layer, kept out of its own lamp's shadow map
    const back = mesh(merge([...tparts[0], ...tparts[1]]), steel, { receive: true });
    const fl = mesh(merge(tparts[2]), steel, { receive: true }), fr = mesh(merge(tparts[3]), steel, { receive: true });
    fl.layers.set(FRONT_L); fr.layers.set(FRONT_R);
    scene.add(back, fl, fr, mesh(merge(caps), snowCap, { cast: false, receive: true }));
  }

  await chunk();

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
    frame.add(mesh(merge(rails), steel, { receive: true }), mesh(merge(caps), snowCap, { cast: false, receive: true }), mesh(merge(collars), dark, { receive: true }));
  }
  beam.add(
    mesh(box(2 * TX + 0.5, 0.42, 0.3, 0, GIRDER_Y, 0), steel, { receive: true }),
    mesh(merge([box(0.46, 0.26, 0.5, -TX, 0.46, 0), box(0.46, 0.26, 0.5, TX, 0.46, 0), box(2 * TX, 0.05, 0.08, 0, GIRDER_Y + 0.235, -0.08)]), dark, { receive: true }),
    mesh(box(2 * TX + 0.5, 0.055, 0.31, 0, GIRDER_Y + 0.235, 0.04), snowCap, { cast: false, receive: true }),
  );
  {
    const H = -HANG;   // the head hangs HANG below the frame; the nozzle tip is at (0, H, NZ) in carriage space
    carriage.add(
      mesh(merge([box(0.62, 0.66, 0.4, 0, GIRDER_Y, NZ - 0.02), box(0.32, 0.22, 0.3, 0, GIRDER_Y + 0.44, NZ - 0.02),
        box(0.26, 0.24, 0.26, 0, H + 0.3, NZ), new THREE.CylinderGeometry(0.065, 0.028, 0.18, 14).translate(0, H + 0.09, NZ)]), dark, { receive: true }),
      mesh(merge([box(0.5, 0.34, 0.02, 0, GIRDER_Y + 0.04, NZ + 0.19), box(0.27, 0.05, 0.27, 0, H + 0.36, NZ)]), red, { cast: false, receive: true }),
      mesh(box(0.14, 1.62, 0.14, 0, H + 0.35 + 0.81, NZ), steel, { receive: true }),
      mesh(box(0.64, 0.05, 0.42, 0, GIRDER_Y + 0.355, NZ - 0.02), snowCap, { cast: false, receive: true }),
    );
  }
  beam.add(carriage);
  frame.add(beam);
  scene.add(frame);
  const toGantryLayer = (o) => o.traverse((c) => c.layers.set(GANTRY_LAYER));
  toGantryLayer(frame);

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
    scene.add(mesh(box(1.52, 0.1, 0.97, PUMP.x, 0.72, PUMP.z), steel, { receive: true }),
      mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.12, 12).translate(PUMP.x + 0.55 * PS, 1.06, PUMP.z + 0.3), new THREE.MeshBasicMaterial({ color: new Color(0xffa21f).multiplyScalar(5) }), { cast: false }));
  }
  const hose = (() => {
    const S = 48, M = 8, rad = 0.042;
    const pos = new Float32Array((S + 1) * M * 3), nor = new Float32Array((S + 1) * M * 3), idx = [];
    for (let i = 0; i < S; i++) for (let k = 0; k < M; k++) {
      const a = i * M + k, b = i * M + ((k + 1) % M), c = a + M, d = b + M;
      idx.push(a, b, c, b, d, c);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(idx);
    // rubber: near black, a soft sheen along the top where the moon and the lamps catch it
    const m = mesh(g, new THREE.MeshPhysicalMaterial({ color: 0x121619, roughness: 0.5, clearcoat: 0.35, clearcoatRoughness: 0.45 }), { receive: true });
    m.frustumCulled = false;
    m.layers.set(GANTRY_LAYER);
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
  const hemi = new THREE.HemisphereLight(0x3a5878, 0xc9d6e1, 0.06);
  scene.add(hemi);
  const moonLight = new THREE.DirectionalLight(0xbcd0e8, 1.7);
  moonLight.position.copy(TARGET).addScaledVector(MOONLIGHT_DIR, 30);
  moonLight.target.position.set(0, 1, 0);
  moonLight.castShadow = true;
  Object.assign(moonLight.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 5, far: 60 });
  moonLight.shadow.camera.updateProjectionMatrix();
  moonLight.shadow.bias = -0.0005;
  moonLight.shadow.normalBias = 0.03;
  moonLight.shadow.radius = 4;
  [GANTRY_LAYER, FRONT_L, FRONT_R].forEach((l) => moonLight.shadow.camera.layers.enable(l));
  scene.add(moonLight, moonLight.target);

  const spots = [52, 72].map((I, i) => {
    const s = new THREE.SpotLight(0xffd0a0, I, 24, SPOT_ANGLE, SPOT_PEN, 1.7);
    s.position.copy(SPOT_POS[i]);
    s.target.position.copy(SPOT_TGT[i]);
    s.castShadow = true;
    s.shadow.camera.near = 0.9;   // clear of the tower top it is mounted on
    s.shadow.camera.layers.enable(i ? FRONT_L : FRONT_R);   // the other front tower, never its own
    s.shadow.bias = -0.0008;
    s.shadow.normalBias = 0.02;
    s.shadow.radius = 3;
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
  const shadowSizes = () => {
    const q = Q();
    for (const [l, n] of [[moonLight, q.shadow], ...spots.map((s) => [s, q.spot])]) {
      if (l.shadow.mapSize.x !== n) { l.shadow.mapSize.set(n, n); if (l.shadow.map) { l.shadow.map.dispose(); l.shadow.map = null; } }
    }
  };
  shadowSizes();
  scene.add(mesh(merge([...propDark]), dark, { receive: true }), mesh(merge(fixtures), steel, { cast: false }),
    mesh(merge(propCaps), snowCap, { cast: false }), mesh(merge(lenses), lamp, { cast: false }));
  const nozzleLight = new THREE.PointLight(0xff7a2c, 0, 3.4, 2);
  scene.add(nozzleLight);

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
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { uRes: { value: new THREE.Vector2(1, 1) }, uGain: { value: 1.6 } },
    vertexShader: /* glsl */ `attribute vec2 aCorner; attribute vec3 aParam, aColor; uniform vec2 uRes; varying vec2 vC; varying vec3 vCol; varying float vShape;
      void main(){ vC = aCorner; vCol = aColor; vShape = aParam.z;
        vec4 clip = projectionMatrix * viewMatrix * vec4(position, 1.0);
        clip.xy += aCorner * aParam.xy / uRes * clip.w; gl_Position = clip; }`,
    fragmentShader: /* glsl */ `uniform float uGain; varying vec2 vC; varying vec3 vCol; varying float vShape;
      void main(){
        float a;
        if (vShape < 0.5) { float r2 = dot(vC, vC); a = max(exp(-r2 * 6.0) - 0.0025, 0.0) * 0.45 + exp(-r2 * 60.0) * 1.2; }
        else if (vShape < 1.5) { a = exp(-vC.y * vC.y * 9.0) * pow(max(1.0 - abs(vC.x), 0.0), 2.4) * 0.4; }
        else {   // lens glare: a thin six-point star (floodlights only, so never over the copy)
          float r = length(vC), ang = atan(vC.y, vC.x);
          float rays = pow(abs(cos(ang * 3.0 + 0.3)), 80.0) + 0.5 * pow(abs(cos(ang * 3.0 + 1.35)), 120.0);
          a = rays * exp(-r * 5.0) * smoothstep(1.0, 0.5, r) * 0.35;
        }
        gl_FragColor = vec4(vCol * a * uGain, 1.0);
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
  const lampAt = spots.map((s) => s.position.clone().addScaledVector(new Vector3().subVectors(s.target.position, s.position).normalize(), 0.2));
  lampAt.forEach((p) => {
    glow(p, [1, 0.86, 0.66], 60);
    glow(p, [0.75, 0.78, 1], 420, 12, 1);   // a faint anamorphic streak
    glow(p, [1, 0.9, 0.78], 170, 170, 2);    // and a little star
  });
  const nozzleGlow = glow(new Vector3(), [1, 0.5, 0.16], 64);
  const trail = [0.1, 0.35, 0.75, 1.3, 2.0].map((age, i) => ({ age, g: glow(new Vector3(), [1, 0.45, 0.12], 56 - i * 7) }));
  const ledGlow = glow(new Vector3(), [1, 0.2, 0.12], 14);
  const beaconGlow = glow(new Vector3(PUMP.x + 0.55 * PS, 1.1, PUMP.z + 0.3), [1, 0.62, 0.12], 40);
  const blinkers = craneLights.map(([x, y, z], i) => ({ g: glow(toWorld(x, y, z), [1, 0.25, 0.18], 12), ph: i * 0.37 }));
  const fairy = [];   // it is Christmas Eve on site
  for (const sx of [-1, 1]) {
    for (let i = 0; i <= 20; i++) {
      const u = i / 20, z = -TZ - 0.3 + u * (2 * TZ + 0.6), swag = Math.abs(Math.sin(u * Math.PI * 4));
      const p = new Vector3(sx * (TX + 0.17), 0, z);
      fairy.push({ g: glow(p, i % 7 === 3 ? [1, 0.28, 0.2] : [1, 0.82, 0.55], 9), ph: R() * 6.28, y: -0.04 - swag * 0.2 });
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
    transparent: true, depthWrite: false,
    uniforms: { uPx: { value: 1000 }, uMax: { value: maxPoint }, uGain: { value: 1.5 } },
    vertexShader: /* glsl */ `attribute vec4 aCol; attribute vec2 aSz; uniform float uPx, uMax; varying vec4 vCol; varying float vSoft;
      void main(){ vCol = aCol; vSoft = aSz.y; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        gl_PointSize = min(aSz.x * uPx / max(-mv.z, 0.1), uMax); }`,
    fragmentShader: /* glsl */ `uniform float uGain; varying vec4 vCol; varying float vSoft;
      void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float r2 = dot(d, d); if (r2 > 1.0) discard;
        float a = vSoft > 0.5 ? exp(-r2 * 3.2) * (1.0 - r2) : 1.0 - smoothstep(0.25, 1.0, sqrt(r2));
        gl_FragColor = vec4(vCol.rgb * uGain, vCol.a * a); }`,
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

  await chunk();

  /* ── A sparse layer of 3D snow round the printer, so flakes pass in front of and behind it and
        flare in the work lights. The big soft 2D snow (assets/snow.js) still falls over everything. ── */
  const snow = (() => {
    const N = 1100, seed = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) seed.set([R(), R(), R(), R()], i * 4);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
    const m = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: {
        uTime: { value: 0 }, uFall: { value: 0 }, uWind: { value: new Vector3() },
        uBoxMin: { value: new Vector3(-4.4, -0.2, -3.8) }, uBoxSize: { value: new Vector3(8.8, 6.8, 8.6) },
        uPx: { value: 1000 }, uDpr: { value: 1 }, uAspect: { value: 1 }, uMouse: { value: new THREE.Vector2(9, 9) }, uMouseOn: { value: 0 }, uAmt: { value: 1 },
        uSpotP: { value: SPOT_POS }, uSpotD: { value: SPOT_DIR },
        uNoz: { value: new Vector3() }, uNozI: { value: 0 }, uGain: { value: 1.7 },
      },
      vertexShader: /* glsl */ `attribute vec4 aSeed;
        uniform float uTime, uFall, uPx, uDpr, uAspect, uMouseOn, uAmt, uNozI, uGain; uniform vec2 uMouse;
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
          vA = a * uAmt; vC = col * uGain;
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

  /* ── Image-based light: the night HDRI, prefiltered on the GPU (made again with each renderer) ── */
  let envRT = null;
  const ENV_I = 0.22;
  // fromEquirectangular, spread over chunks: the cube copy first, then the prefilter draws two mip
  // levels at a time (they are queued with their uniforms during a dry pass, then replayed).
  // Falls back to the one-call version if three's internals are not what this expects.
  const filterEnv = async (pm) => {
    const cg = pm._cubeMapGenerator;
    if (!(cg && typeof cg.render === 'function' && typeof pm._applyPMREM === 'function' && typeof pm._allocateTarget === 'function')) return pm.fromEquirectangular(envHdr);
    pm._setSize(envHdr.image.width / 4);
    const target = pm._allocateTarget();
    cg.fromTexture(envHdr, pm._getSourceTarget());
    await chunk();
    const queue = [], draw = cg.render;
    cg.render = (t, lod, m) => queue.push([t, lod, m, Object.entries(m.uniforms).map(([k, u]) => [k, u.value])]);
    try { pm._applyPMREM(target); } finally { cg.render = draw; }
    for (let i = 0; i < queue.length; i++) {
      const [t, lod, m, vals] = queue[i];
      vals.forEach(([k, v]) => { m.uniforms[k].value = v; });
      draw.call(cg, t, lod, m);
      if (i % 2 === 1 && i < queue.length - 1) await chunk();
    }
    return target;
  };
  const makeEnv = async () => {
    const pm = pmrem || startEnv(), ready = pmremReady;
    pmrem = pmremReady = null;
    if (envHdr) {
      if (ready) await within(ready, 3000);   // its shaders are ready: filtering will not wait on them
      await chunk();
      envRT = await filterEnv(pm);
      envHdr.dispose();   // the GPU copy; the pixels stay for the next renderer
    } else {   // no HDRI: the stylised scene's little procedural sky
      const envScene = new THREE.Scene();
      const s = new THREE.Mesh(sky.geometry, sky.material.clone());
      s.material.vertexShader = 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
      const floor = new THREE.Mesh(new THREE.CircleGeometry(95, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x8fa3b5 }));
      floor.position.y = -2;
      envScene.add(s, floor);
      envRT = pm.fromScene(envScene, 0.04, 0.1, 400);
      [s.material, floor.geometry, floor.material].forEach((x) => x.dispose());
    }
    scene.environment = envRT.texture;
    scene.environmentIntensity = ENV_I;
    scene.environmentRotation.set(0, -0.9, 0);
    pm.dispose();
  };
  await makeEnv();
  await chunk();

  /* ── Post: AO, volumetric light, glare, bloom, grade, SMAA, film ─────────────────────────── */
  const IGN_GLSL = 'float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }';
  // linear view depth at AO resolution (one fetch per AO tap instead of a matrix unproject)
  // The AO and volumetric passes run below full resolution, so their pixel centres can fall exactly
  // between depth texels, where the nearest fetch flips row by row with float rounding (fine stripes
  // that change with the render size). They read the full-resolution depth at a texel centre instead.
  const DEPTH_SNAP = 'vec2 depthUv(vec2 uv){ return (floor(uv * uFull - 0.5) + 0.5) / uFull; }';
  const linZShader = () => new THREE.ShaderMaterial({
    uniforms: { tDepth: { value: null }, uNear: { value: camera.near }, uFar: { value: camera.far }, uFull: { value: new Vector2(1, 1) } },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tDepth; uniform float uNear, uFar; uniform vec2 uFull; varying vec2 vUv;
      ${DEPTH_SNAP}
      void main(){ float d = texture2D(tDepth, depthUv(vUv)).x; gl_FragColor = vec4(d >= 0.99999 ? 1e4 : (uNear * uFar) / (uFar - (uFar - uNear) * d), 0.0, 0.0, 1.0); }`,
  });
  const aoShader = () => new THREE.ShaderMaterial({
    defines: { DIRS: Q().aoDirs, STEPS: Q().aoSteps },
    uniforms: { tZ: { value: null }, uUnproj: { value: new THREE.Vector4() }, uProjScale: { value: new Vector2() }, uTexel: { value: new Vector2() }, uRadius: { value: 1.0 } },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tZ; uniform vec4 uUnproj; uniform vec2 uProjScale, uTexel; uniform float uRadius; varying vec2 vUv;
      ${IGN_GLSL}
      #define PI 3.14159265
      #define HALF_PI 1.57079633
      // view-space position from linear depth (the lens shift lives in uUnproj.zw)
      vec3 vpos(vec2 uv, float z){ return vec3((uv * 2.0 - 1.0 + uUnproj.zw) * uUnproj.xy * z, -z); }
      vec3 vposAt(vec2 uv){ return vpos(uv, texture2D(tZ, uv).x); }
      float facos(float x){ float r = -0.156583 * abs(x) + HALF_PI; r *= sqrt(1.0 - abs(x)); return x >= 0.0 ? r : PI - r; }
      void main(){
        float z = texture2D(tZ, vUv).x;
        if (z > 3000.0) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
        vec3 P = vpos(vUv, z);
        vec3 Pr = vposAt(vUv + vec2(uTexel.x, 0.0)), Pl = vposAt(vUv - vec2(uTexel.x, 0.0));
        vec3 Pu = vposAt(vUv + vec2(0.0, uTexel.y)), Pd = vposAt(vUv - vec2(0.0, uTexel.y));
        vec3 dx = abs(Pr.z - P.z) < abs(P.z - Pl.z) ? Pr - P : P - Pl;
        vec3 dy = abs(Pu.z - P.z) < abs(P.z - Pd.z) ? Pu - P : P - Pd;
        vec3 N = normalize(cross(dx, dy));
        vec3 V = normalize(-P);
        if (dot(N, V) < 0.0) N = -N;
        vec2 omega = uProjScale * (uRadius / z);
        float rpx = omega.y / uTexel.y;
        if (rpx < 1.5) { gl_FragColor = vec4(1.0, z, 0.0, 1.0); return; }
        omega *= min(1.0, 64.0 / rpx);
        float nz = ign(gl_FragCoord.xy), nz2 = fract(nz * 7.13 + 0.37);
        float fMul = -1.0 / (0.6 * uRadius), fAdd = (0.4 * uRadius) / (0.6 * uRadius) + 1.0;
        float vis = 0.0;
        for (int i = 0; i < DIRS; i++) {
          float phi = (float(i) + nz) * PI / float(DIRS);
          vec2 dir = vec2(cos(phi), sin(phi));
          vec3 dirV = vec3(dir, 0.0);
          vec3 ortho = dirV - dot(dirV, V) * V;
          vec3 axis = normalize(cross(ortho, V));
          vec3 projN = N - axis * dot(N, axis);
          float projLen = length(projN) + 1e-5;
          float sgn = sign(dot(ortho, projN));
          float cosN = clamp(dot(projN, V) / projLen, 0.0, 1.0);
          float n = sgn * facos(cosN);
          float lo0 = cos(n + HALF_PI), lo1 = cos(n - HALF_PI);
          float hc0 = lo0, hc1 = lo1;
          for (int j = 0; j < STEPS; j++) {
            float s = (float(j) + nz2) / float(STEPS);
            vec2 off = dir * (omega * s * s + uTexel * 1.1);
            vec3 S0 = vposAt(vUv + off) - P, S1 = vposAt(vUv - off) - P;
            float l0 = length(S0), l1 = length(S1);
            hc0 = max(hc0, mix(lo0, dot(S0 / l0, V), clamp(l0 * fMul + fAdd, 0.0, 1.0)));
            hc1 = max(hc1, mix(lo1, dot(S1 / l1, V), clamp(l1 * fMul + fAdd, 0.0, 1.0)));
          }
          float h0 = -facos(hc1), h1 = facos(hc0);
          h0 = n + clamp(h0 - n, -HALF_PI, HALF_PI);
          h1 = n + clamp(h1 - n, -HALF_PI, HALF_PI);
          float sn = sin(n);
          vis += projLen * ((cosN + 2.0 * h0 * sn - cos(2.0 * h0 - n)) + (cosN + 2.0 * h1 * sn - cos(2.0 * h1 - n))) * 0.25;
        }
        gl_FragColor = vec4(clamp(vis / float(DIRS), 0.0, 1.0), z, 0.0, 1.0);
      }`,
  });
  const aoBlurShader = () => new THREE.ShaderMaterial({
    uniforms: { tAO: { value: null }, uDir: { value: new Vector2() } },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tAO; uniform vec2 uDir; varying vec2 vUv;
      void main(){
        vec2 c = texture2D(tAO, vUv).xy; float z = c.y, sum = c.x, ws = 1.0;
        for (int i = -2; i <= 2; i++) {
          if (i == 0) continue;
          vec2 s = texture2D(tAO, vUv + uDir * float(i) * 1.5).xy;
          float w = exp(-float(i * i) / 5.0) * max(0.0, 1.0 - abs(s.y - z) / (z * 0.04 + 0.03));
          sum += s.x * w; ws += w;
        }
        gl_FragColor = vec4(sum / ws, z, 0.0, 1.0);
      }`,
  });
  const volShader = () => new THREE.ShaderMaterial({
    defines: { STEPS: Q().volSteps },
    uniforms: {
      tDepth: { value: null }, uPInv: { value: new THREE.Matrix4() }, uCamW: { value: new THREE.Matrix4() }, uCamP: { value: new Vector3() },
      uSP0: { value: SPOT_POS[0] }, uSP1: { value: SPOT_POS[1] }, uSD0: { value: SPOT_DIR[0] }, uSD1: { value: SPOT_DIR[1] },
      uSC0: { value: new Color() }, uSC1: { value: new Color() }, uSpotCos: { value: new Vector2(Math.cos(SPOT_ANGLE * 0.86), Math.cos(SPOT_ANGLE * 0.7)) },   // the visible beam has a crisper edge than the light's penumbra
      uSM0: { value: new THREE.Matrix4() }, uSM1: { value: new THREE.Matrix4() },
      tS0: { value: null }, tS1: { value: null },
      uWind: { value: new Vector3() }, uDens: { value: 0.1 }, uBound: { value: new THREE.Vector4(0, 3.3, 1.5, 4.9) }, uFull: { value: new Vector2(1, 1) },
    },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `
      precision highp sampler2DShadow;
      uniform sampler2D tDepth; uniform mat4 uPInv, uCamW, uSM0, uSM1; uniform vec3 uCamP;
      uniform vec3 uSP0, uSP1, uSD0, uSD1, uSC0, uSC1, uWind; uniform vec2 uSpotCos;
      uniform sampler2DShadow tS0, tS1; uniform float uDens; uniform vec4 uBound; uniform vec2 uFull; varying vec2 vUv;
      ${IGN_GLSL}
      ${DEPTH_SNAP}
      #define PI 3.14159265
      float hg(float c, float g){ float g2 = g * g; return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * c, 1.5)); }
      // cheap smooth density field (no hashing): drifting snow-laden air
      float dn(vec3 p){
        return 0.5 + 0.25 * (sin(p.x * 1.31 + sin(p.z * 0.73) * 1.7) * sin(p.y * 1.73 + sin(p.x * 0.61) * 1.3)
                           + sin(p.z * 1.13 + sin(p.y * 0.91) * 1.1) * sin(p.x * 0.83 - p.z * 0.4 + p.y * 0.5));
      }
      float shadowAt(sampler2DShadow t, mat4 m, vec3 p){
        vec4 c = m * vec4(p, 1.0); c.xyz /= c.w;
        if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0) return 1.0;
        return texture(t, vec3(c.xy, c.z - 0.0006));
      }
      float spot(vec3 p, vec3 rd, vec3 sp, vec3 sd, mat4 m, sampler2DShadow t){
        vec3 L = sp - p; float dist = length(L); L /= dist;
        float cone = smoothstep(uSpotCos.x, uSpotCos.y, dot(-L, sd));
        if (cone <= 0.0) return 0.0;
        float att = 1.0 / max(pow(dist, 1.7), 0.01);
        att *= 1.0 - smoothstep(3.5, 7.0, dist);   // a shaft from the lamp to the dome, not a fog bank
        float ph = hg(dot(L, rd), 0.35) * 0.6 + 0.4 / (4.0 * PI);
        return cone * att * ph * shadowAt(t, m, p);
      }
      void main(){
        vec2 uv = depthUv(vUv);
        float d = texture2D(tDepth, uv).x;
        vec4 vp = uPInv * vec4(vec3(uv, d) * 2.0 - 1.0, 1.0); vp.xyz /= vp.w;
        vec3 wp = (uCamW * vec4(vp.xyz, 1.0)).xyz;
        vec3 rd = wp - uCamP; float tMax = length(rd); rd /= tMax;
        if (d >= 0.99999) tMax = 1e4;
        vec3 oc = uCamP - uBound.xyz; float b = dot(oc, rd); float h = b * b - dot(oc, oc) + uBound.w * uBound.w;
        if (h <= 0.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
        h = sqrt(h);
        float t0 = max(-b - h, 0.0), t1 = min(-b + h, tMax);
        if (t1 <= t0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
        float dt = (t1 - t0) / float(STEPS), j = ign(gl_FragCoord.xy);
        vec3 acc = vec3(0.0);
        for (int i = 0; i < STEPS; i++) {
          vec3 p = uCamP + rd * (t0 + (float(i) + j) * dt);
          float r = length(p - uBound.xyz) / uBound.w;
          float dens = (1.0 - smoothstep(0.8, 1.0, r)) * (0.45 + 0.9 * dn(p * 1.3 + uWind)) * smoothstep(0.2, 1.2, p.y);
          acc += (uSC0 * spot(p, rd, uSP0, uSD0, uSM0, tS0) + uSC1 * spot(p, rd, uSP1, uSD1, uSM1, tS1)) * dens;
        }
        gl_FragColor = vec4(acc * dt * uDens, 1.0);
      }`,
  });
  const blurShader = () => new THREE.ShaderMaterial({
    uniforms: { tIn: { value: null }, uDir: { value: new Vector2() } },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tIn; uniform vec2 uDir; varying vec2 vUv;
      void main(){
        vec3 c = texture2D(tIn, vUv).rgb * 0.2270;
        c += (texture2D(tIn, vUv + uDir * 1.3846).rgb + texture2D(tIn, vUv - uDir * 1.3846).rgb) * 0.3162;
        c += (texture2D(tIn, vUv + uDir * 3.2308).rgb + texture2D(tIn, vUv - uDir * 3.2308).rgb) * 0.0703;
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  const compShader = () => new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: null }, tAO: { value: null }, tVol: { value: null }, tDepth: { value: null },
      uAO: { value: 0.95 }, uAOTexel: { value: new Vector2() }, uNear: { value: camera.near }, uFar: { value: camera.far },
    },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tColor, tAO, tVol, tDepth; uniform float uAO, uNear, uFar; uniform vec2 uAOTexel; varying vec2 vUv;
      float vz(float d){ return (uNear * uFar) / (uFar - (uFar - uNear) * d); }
      void main(){
        vec3 c = texture2D(tColor, vUv).rgb;
        float d = texture2D(tDepth, vUv).x, ao = 1.0;

        if (d < 0.99999) {
          // joint-bilateral upsample: the four AO texels around, weighted by how close their depth is
          float z = vz(d);
          vec2 g = vUv / uAOTexel - 0.5, f = fract(g), b0 = (floor(g) + 0.5) * uAOTexel;
          vec2 a00 = texture2D(tAO, b0).xy, a10 = texture2D(tAO, b0 + vec2(uAOTexel.x, 0.0)).xy;
          vec2 a01 = texture2D(tAO, b0 + vec2(0.0, uAOTexel.y)).xy, a11 = texture2D(tAO, b0 + uAOTexel).xy;
          vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
          w *= 1.0 / (vec4(abs(a00.y - z), abs(a10.y - z), abs(a01.y - z), abs(a11.y - z)) / (z * 0.02 + 0.01) + 0.05);
          ao = dot(w, vec4(a00.x, a10.x, a01.x, a11.x)) / max(dot(w, vec4(1.0)), 1e-5);
        }
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c *= mix(1.0, ao, uAO * (1.0 - smoothstep(1.0, 4.0, l)));   // hot things are not occluded
        c += texture2D(tVol, vUv).rgb;
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  // ACES (as untone() inverts it) and the look, shared by the grade pass and the one-pass finish
  const GRADE_GLSL = /* glsl */ `
      uniform float uExposure, uSat, uContrast, uBloom; uniform sampler2D tBloomA, tBloomB;
      vec3 bloomAt(vec2 uv){ return (texture2D(tBloomA, uv).rgb * 0.8 + texture2D(tBloomB, uv).rgb * 0.35) * uBloom; }
      vec3 fit(vec3 v){ vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
      vec3 aces(vec3 c){
        const mat3 I = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
        const mat3 O = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
        return clamp(O * fit(I * (c * uExposure / 0.6)), 0.0, 1.0);
      }
      vec3 toSRGB(vec3 c){ return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
      vec3 grade(vec3 hdr){
        vec3 c = aces(max(hdr, 0.0));
        // the look: shadows a touch cooler, highlights a touch warmer, a little more saturation
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c *= mix(vec3(0.96, 1.0, 1.06), vec3(1.03, 1.0, 0.96), smoothstep(0.05, 0.55, l));
        c = max(mix(vec3(l), c, uSat), 0.0);
        vec3 g = toSRGB(c);
        return mix(g, g * g * (3.0 - 2.0 * g), uContrast);   // a gentle S in display space
      }`;
  const gradeU = () => ({ uExposure: { value: EXPOSURE }, uSat: { value: 1.1 }, uContrast: { value: 0.32 }, uBloom: { value: 0.5 }, tBloomA: { value: null }, tBloomB: { value: null } });
  const gradeShader = {
    uniforms: { tDiffuse: { value: null }, ...gradeU() },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tDiffuse; varying vec2 vUv; ${GRADE_GLSL}
      void main(){ gl_FragColor = vec4(grade(texture2D(tDiffuse, vUv).rgb + bloomAt(vUv)), 1.0); }`,
  };
  // Film, then the dark gradient behind the copy and the fade into the page below (hero3d.js drew
  // these in the scene; here they come last, in display space, so they match the CSS exactly).
  // Without SMAA (desktop, MSAA) this pass also grades, straight from the HDR buffer: one pass fewer.
  const finalShader = (tonemap) => ({
    defines: tonemap ? { TONEMAP: 1 } : {},
    uniforms: { tDiffuse: { value: null }, uRes: { value: new Vector2(1, 1) }, uTime: { value: 0 }, uNarrow: { value: 0 }, uCA: { value: 0.006 }, uGrain: { value: 0.035 }, uVig: { value: 0.22 }, ...gradeU() },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D tDiffuse; uniform vec2 uRes; uniform float uTime, uNarrow, uCA, uGrain, uVig; varying vec2 vUv;
      ${GRADE_GLSL}
      float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
      vec3 src(vec2 uv){
        #ifdef TONEMAP
          return grade(texture2D(tDiffuse, uv).rgb + bloomAt(uv));
        #else
          return texture2D(tDiffuse, uv).rgb;
        #endif
      }
      void main(){
        vec2 cc = vUv - 0.5; float r2 = dot(cc, cc);
        vec2 off = cc * r2 * uCA;
        vec3 col = vec3(src(vUv - off).r, src(vUv).g, src(vUv + off).b);
        col *= mix(1.0 - uVig, 1.0, smoothstep(0.82, 0.22, length(cc * vec2(1.0, 0.9))));
        float n = hash12(gl_FragCoord.xy + fract(uTime * 7.31) * 517.0) + hash12(gl_FragCoord.xy * 1.37 + fract(uTime * 3.17) * 311.0) - 1.0;
        float L = dot(col, vec3(0.299, 0.587, 0.114));
        col += n * uGrain * (0.3 + 2.2 * L * (1.0 - L));
        vec2 uv = gl_FragCoord.xy / uRes;
        float a = 0.0;
        if (uNarrow < 0.5) {
          float rad = 0.78 * clamp(1.0 - length(vec2(uv.x / 0.6, (uv.y - 0.1) / 0.42)) / 0.75, 0.0, 1.0);
          float lin = uv.x < 0.34 ? mix(0.82, 0.55, uv.x / 0.34) : 0.55 * clamp(1.0 - (uv.x - 0.34) / 0.28, 0.0, 1.0);
          a = 1.0 - (1.0 - rad) * (1.0 - lin);
        } else {   // on phones the band melts into the dark copy area above it, as the SVG did
          float tf = clamp(1.0 - (1.0 - uv.y) / 0.14, 0.0, 1.0);
          a = tf * tf;
        }
        float wv = clamp(1.0 - uv.y / 0.08, 0.0, 1.0);
        vec3 night = vec3(10.0, 22.0, 34.0) / 255.0;
        col = col * (1.0 - a) * (1.0 - wv) + night * a + vec3(wv * (1.0 - a));
        col += (hash12(gl_FragCoord.xy + 0.5) - 0.5) / 255.0;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });

  // The scene pass: render (MSAA, half float, depth texture), then AO and volumetrics from the depth
  // and the shadow maps, composited into the composer's buffer with the lens glare on top.
  class ScenePass extends Pass {
    constructor() {
      super();
      const q = Q();
      this.rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: msaa(), depthTexture: new THREE.DepthTexture(1, 1) });
      this.pickFormat();
      const half = () => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      this.aoA = half(); this.aoB = half(); this.volA = half(); this.volB = half();
      this.linZ = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RedFormat, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      this.lz = linZShader();
      this.ao = aoShader(); this.aoBlur = aoBlurShader(); this.vol = volShader(); this.blur = blurShader(); this.comp = compShader();
      this.quad = new FullScreenQuad(null);
      this.w = this.h = 1;
    }
    setSize(w, h) {
      const q = Q();
      this.w = w; this.h = h;
      this.rt.setSize(w, h);
      const aw = Math.max(1, Math.round(w * q.ao)), ah = Math.max(1, Math.round(h * q.ao));
      this.aoA.setSize(aw, ah); this.aoB.setSize(aw, ah); this.linZ.setSize(aw, ah);
      const vw = Math.max(1, Math.round(w * q.vol)), vh = Math.max(1, Math.round(h * q.vol));
      this.volA.setSize(vw, vh); this.volB.setSize(vw, vh);
      this.ao.uniforms.uTexel.value.set(1 / aw, 1 / ah);
      this.lz.uniforms.uFull.value.set(w, h); this.vol.uniforms.uFull.value.set(w, h);
      this.comp.uniforms.uAOTexel.value.set(1 / aw, 1 / ah);
      this.aoSize = [aw, ah]; this.volSize = [vw, vh];
    }
    // The scene target is packed float (R11F_G11F_B10F, half the bandwidth of RGBA16F) where the
    // GPU can render and multisample it; the film grain hides its coarser steps.
    pickFormat() {
      const g = renderer.getContext(), n = this.rt.samples;
      let ok = false;
      if (CAP) { this.rt.texture.type = THREE.HalfFloatType; this.rt.texture.format = THREE.RGBAFormat; return; }   // no grain in the video to hide steps
      try {
        ok = renderer.extensions.has('EXT_color_buffer_float') &&
          (!n || Array.from(g.getInternalformatParameter(g.RENDERBUFFER, g.R11F_G11F_B10F, g.SAMPLES) || []).some((x) => x >= n));
      } catch (_) { ok = false; }
      this.rt.texture.type = ok ? THREE.UnsignedInt101111Type : THREE.HalfFloatType;
      this.rt.texture.format = ok ? THREE.RGBFormat : THREE.RGBAFormat;
    }
    applyLevel() {
      const q = Q();
      if (this.rt.samples !== msaa()) { this.rt.dispose(); this.rt.samples = msaa(); this.pickFormat(); }
      if (smaaPass) pickFinish();
      Object.assign(this.ao.defines, { DIRS: q.aoDirs, STEPS: q.aoSteps }); this.ao.needsUpdate = true;
      this.vol.defines.STEPS = q.volSteps; this.vol.needsUpdate = true;
      this.setSize(this.w, this.h);
    }
    draw(renderer, mat, target) { this.quad.material = mat; renderer.setRenderTarget(target); this.quad.render(renderer); }
    render(renderer, writeBuffer) {
      renderer.setRenderTarget(this.rt);
      renderer.render(scene, camera);
      const depth = this.rt.depthTexture;
      // ambient occlusion
      const ao = this.ao.uniforms;
      this.lz.uniforms.tDepth.value = depth;
      this.draw(renderer, this.lz, this.linZ);
      const pe = camera.projectionMatrix.elements;
      ao.tZ.value = this.linZ.texture;
      ao.uUnproj.value.set(1 / pe[0], 1 / pe[5], pe[8], pe[9]);
      ao.uProjScale.value.set(pe[0] * 0.5, pe[5] * 0.5);
      this.draw(renderer, this.ao, this.aoA);
      const ab = this.aoBlur.uniforms;
      ab.tAO.value = this.aoA.texture; ab.uDir.value.set(1 / this.aoSize[0], 0); this.draw(renderer, this.aoBlur, this.aoB);
      ab.tAO.value = this.aoB.texture; ab.uDir.value.set(0, 1 / this.aoSize[1]); this.draw(renderer, this.aoBlur, this.aoA);
      // volumetric light
      const v = this.vol.uniforms;
      v.tDepth.value = depth;
      v.uPInv.value.copy(camera.projectionMatrixInverse); v.uCamW.value.copy(camera.matrixWorld); v.uCamP.value.copy(camera.position);
      v.tS0.value = spots[0].shadow.map ? spots[0].shadow.map.depthTexture : null; v.uSM0.value.copy(spots[0].shadow.matrix);
      v.tS1.value = spots[1].shadow.map ? spots[1].shadow.map.depthTexture : null; v.uSM1.value.copy(spots[1].shadow.matrix);
      v.uSC0.value.copy(spots[0].color).multiplyScalar(spots[0].intensity * LOOK.beam);
      v.uSC1.value.copy(spots[1].color).multiplyScalar(spots[1].intensity * LOOK.beam);
      this.draw(renderer, this.vol, this.volA);
      const bl = this.blur.uniforms;
      bl.tIn.value = this.volA.texture; bl.uDir.value.set(1 / this.volSize[0], 0); this.draw(renderer, this.blur, this.volB);
      bl.tIn.value = this.volB.texture; bl.uDir.value.set(0, 1 / this.volSize[1]); this.draw(renderer, this.blur, this.volA);
      // composite into the composer's buffer
      const c = this.comp.uniforms;
      c.tColor.value = this.rt.texture; c.tAO.value = this.aoA.texture; c.tVol.value = this.volA.texture; c.tDepth.value = depth;
      this.draw(renderer, this.comp, writeBuffer);
    }
    dispose() {
      [this.rt, this.aoA, this.aoB, this.volA, this.volB, this.linZ].forEach((t) => t.dispose());
      [this.lz, this.ao, this.aoBlur, this.vol, this.blur, this.comp].forEach((m) => m.dispose());
      this.quad.dispose();
    }
  }
  // how strongly the floodlights scatter in the snowy air
  const LOOK = { beam: 1.0 };

  // Tight bloom: a soft-knee bright pass at quarter resolution and one more level at an eighth, each
  // blurred; the grade adds them back as it tone maps (no full-resolution blend pass of its own).
  class TightBloom extends Pass {
    constructor() {
      super();
      this.needsSwap = false;
      const rt = () => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      this.a = rt(); this.a2 = rt(); this.b = rt(); this.b2 = rt();
      this.down = new THREE.ShaderMaterial({
        uniforms: { tIn: { value: null }, uTexel: { value: new Vector2() }, uThr: { value: 0 } },
        vertexShader: FS_VERT,
        fragmentShader: /* glsl */ `uniform sampler2D tIn; uniform vec2 uTexel; uniform float uThr; varying vec2 vUv;
          void main(){
            vec3 c = (texture2D(tIn, vUv - uTexel).rgb + texture2D(tIn, vUv + uTexel).rgb
                    + texture2D(tIn, vUv + vec2(uTexel.x, -uTexel.y)).rgb + texture2D(tIn, vUv + vec2(-uTexel.x, uTexel.y)).rgb) * 0.25;
            if (uThr > 0.0) {
              float l = max(max(c.r, c.g), c.b), k = uThr * 0.5;
              float soft = clamp(l - uThr + k, 0.0, 2.0 * k); soft = soft * soft / (4.0 * k + 1e-4);
              c *= max(soft, l - uThr) / max(l, 1e-4);
            }
            gl_FragColor = vec4(c, 1.0);
          }`,
      });
      this.blur = blurShader();
      this.quad = new FullScreenQuad(null);
      this.threshold = 1.6;
    }
    setSize(w, h) {
      this.w = w; this.h = h;
      const aw = Math.max(1, Math.round(w / 4)), ah = Math.max(1, Math.round(h / 4)), bw = Math.max(1, Math.round(w / 8)), bh = Math.max(1, Math.round(h / 8));
      this.a.setSize(aw, ah); this.a2.setSize(aw, ah); this.b.setSize(bw, bh); this.b2.setSize(bw, bh);
      this.sa = [aw, ah]; this.sb = [bw, bh];
    }
    pass(renderer, mat, target) { this.quad.material = mat; renderer.setRenderTarget(target); this.quad.render(renderer); }
    render(renderer, writeBuffer, readBuffer) {
      const d = this.down.uniforms, b = this.blur.uniforms;
      d.tIn.value = readBuffer.texture; d.uTexel.value.set(1 / this.w, 1 / this.h); d.uThr.value = this.threshold;
      this.pass(renderer, this.down, this.a);
      b.tIn.value = this.a.texture; b.uDir.value.set(1 / this.sa[0], 0); this.pass(renderer, this.blur, this.a2);
      b.tIn.value = this.a2.texture; b.uDir.value.set(0, 1 / this.sa[1]); this.pass(renderer, this.blur, this.a);
      d.tIn.value = this.a.texture; d.uTexel.value.set(0.5 / this.sa[0], 0.5 / this.sa[1]); d.uThr.value = 0;
      this.pass(renderer, this.down, this.b);
      b.tIn.value = this.b.texture; b.uDir.value.set(1 / this.sb[0], 0); this.pass(renderer, this.blur, this.b2);
      b.tIn.value = this.b2.texture; b.uDir.value.set(0, 1 / this.sb[1]); this.pass(renderer, this.blur, this.b);
    }
    dispose() { [this.a, this.a2, this.b, this.b2].forEach((t) => t.dispose()); this.down.dispose(); this.blur.dispose(); this.quad.dispose(); }
  }

  let composer = null, scenePass = null, bloom = null, finalPass = null, smaaPass = null, gradePass = null, finalLDR = null, finalHDR = null;
  // which finish runs: with MSAA the HDR one (grade + film in one pass); without, grade -> SMAA -> film
  const pickFinish = () => {
    const sm = msaa() === 0;
    gradePass.enabled = smaaPass.enabled = finalLDR.enabled = sm;
    finalHDR.enabled = !sm;
    finalPass = sm ? finalLDR : finalHDR;
  };
  const makePost = () => {
    composer = new EffectComposer(renderer);
    scenePass = new ScenePass();
    bloom = new TightBloom();   // tight: the lamps and the Moon must not bleed into the sky
    gradePass = new ShaderPass(gradeShader);
    smaaPass = new SMAAPass();
    finalLDR = new ShaderPass(finalShader(false));
    finalHDR = new ShaderPass(finalShader(true));
    [scenePass, bloom, gradePass, smaaPass, finalLDR, finalHDR].forEach((p) => composer.addPass(p));
    for (const p of [gradePass, finalHDR]) { p.uniforms.tBloomA.value = bloom.a.texture; p.uniforms.tBloomB.value = bloom.b.texture; }
    pickFinish();
  };
  const disposePost = () => {
    if (!composer) return;
    composer.passes.forEach((p) => p.dispose && p.dispose());
    composer.renderTarget1.dispose(); composer.renderTarget2.dispose();
    composer = scenePass = bloom = finalPass = smaaPass = gradePass = finalLDR = finalHDR = null;
  };
  makePost();
  await chunk();
  let frameNo = 0;
  [moonLight, ...spots].forEach((l) => { l.shadow.autoUpdate = false; l.shadow.needsUpdate = true; });
  const renderFrame = (dt) => {
    // Shadow maps take turns, one per frame: the moon (which carries the moving gantry) every other
    // frame, each floodlight every fourth (they only see the slowly growing dome and the towers).
    const f = frameNo++ & 3;
    if (CAP || !dt || !(f & 1)) moonLight.shadow.needsUpdate = true;   // (the video draws them all, every frame)
    if (CAP || !dt || f === 1) spots[0].shadow.needsUpdate = true;
    if (CAP || !dt || f === 3) spots[1].shadow.needsUpdate = true;
    renderer.info.reset();   // per-frame totals for __hero3d (shadows, scene and every pass)
    composer.render(dt);
  };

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

  /* ── The video's loop (capture mode) ─────────────────────── */
  // One ring of layer K per period P, the head at the same place on the next ring when it ends.
  // The dome sinks by one bead height meanwhile, so that ring is where this one was: the loop's end
  // is its start (bar ring radii a few cm apart and the drifting snow and steam, which encode.mjs's
  // crossfade covers). The pace is calmer than the live scene's: one ring in P instead of ~2 s.
  // angle: where the head is round the dome at t = 1 s, the video's first frame (1.45 faces the camera;
  // larger is further left as seen, the way the head travels).
  const CAPL = CAP ? (() => {
    const P = +CAP.period || 12, K = Math.min(layers.length - 3, Math.max(1, Math.round(CAP.layer ?? 16)));
    const L = layers[K], N = layers[K + 1], TAU = Math.PI * 2;
    const turn = (N.a0 - L.a0 - TAU) / TAU;          // each layer starts a little further round
    const want = CAP.angle ?? 1.9;
    const guessRate = (L.dur + GAP) / P;
    let u0 = ((((want - L.a0) / TAU) % 1) + 1) % 1 - guessRate / L.dur;
    if (u0 < 0.02) u0 += 1;
    if (u0 > 0.85) u0 -= 1;                          // keep the hop between layers well inside the loop
    u0 = Math.min(0.85, Math.max(0.02, u0));
    const c0 = L.t0 + u0 * L.dur, c1 = N.t0 + (u0 - turn) * N.dur;
    return { P, K, c0, rate: (c1 - c0) / P };
  })() : null;
  let sink = 0;   // how far the dome has sunk (capture mode only)
  const capTimeline = (t) => {
    tl.phase = 'print'; tl.t = t; tl.extrude = 1;
    tl.clock = tl.heat = CAPL.c0 + CAPL.rate * t;
    sink = BEAD_H * (t / CAPL.P);
    headAt(tl.clock, head); head.y -= sink;
    cur.mesh.position.y = -sink; cur.mesh.visible = true; old.mesh.visible = false;
    cur.u.uClock.value = tl.clock; cur.u.uHeat.value = tl.heat;
    pathPoint(tl.clock, cur.u.uHead.value);   // (the dome's own space)
  };
  // blinking lights: whole cycles per loop in the video (each within a few % of its live rate)
  const cyc = (T) => (CAPL ? CAPL.P / Math.max(1, Math.round(CAPL.P / T)) : T);
  const T_LED = cyc(1.25), T_BLINK = cyc(2.4), W_BEACON = (2 * Math.PI) / cyc((2 * Math.PI) / 3.6), W_FAIRY = (2 * Math.PI) / cyc((2 * Math.PI) / 1.3);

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
    if (CAP) {   // the video holds the camera still: a calm background, and the loop meets itself exactly
      camera.position.set(TARGET.x + DIST * Math.cos(EL) * Math.sin(AZ), TARGET.y + DIST * Math.sin(EL), TARGET.z + DIST * Math.cos(EL) * Math.cos(AZ));
      camera.lookAt(TARGET);
      return;
    }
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
    const nar = CAP ? !!CAP.narrow : narrow.matches, A = w / h;   // (the capture stage says which framing it wants)
    const pr = CAP ? Q().dpr : Math.min(devicePixelRatio || 1, nar || w < 760 ? Math.min(1.25, Q().dpr) : Q().dpr) * quality;   // (narrow desktop windows too)
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    composer.setPixelRatio(pr);
    composer.setSize(w, h);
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
    for (const f of [finalLDR, finalHDR]) {
      f.uniforms.uRes.value.set(bw, bh);
      f.uniforms.uNarrow.value = nar ? 1 : 0;
      f.uniforms.uGrain.value = CAP ? 0 : nar ? 0.03 : 0.035;   // no grain in the video: it would only cost bitrate
    }
    glowScale = bh / 1000;
  };
  const applyLevel = () => { shadowSizes(); if (scenePass) scenePass.applyLevel(); resize(); };

  /* ── Per-frame update ────────────────────────────────────── */
  const tmp = new Vector3(), tmp2 = new Vector3();
  let wind = 0, fall = 0, emitAcc = 0, disAcc = 0;
  const snowOn = () => !root.classList.contains('snow-off');
  snowU.uAmt.value = snowOn() ? 1 : 0;
  let ER = R;   // the steam's dice (capture mode deals a fresh, seeded set for the take)
  const update = (dt, t) => {
    if (CAPL) capTimeline(t); else stepTimeline(dt);

    frame.position.y = head.y + HANG;
    beam.position.z = head.z - NZ;
    carriage.position.x = head.x;
    hose(head, beam.position.z, frame.position.y);
    for (const f of fairy) f.g.p.y = frame.position.y + f.y;

    const ex = tl.extrude;
    nozzleLight.position.set(head.x, head.y - 0.05, head.z + 0.05);
    nozzleLight.intensity = ex * (4.6 + Math.sin(t * 23) * 0.4 + Math.sin(t * 37.7) * 0.3);
    nozzleGlow.p.copy(head).y -= 0.03;
    nozzleGlow.k = ex * (0.9 + Math.sin(t * 31) * 0.08);
    for (const tr of trail) {
      const c = tl.clock - tr.age;
      if ((tl.phase !== 'print' && tl.phase !== 'hold') || c < 0) { tr.g.k = 0; continue; }
      pathPoint(c, tr.g.p);
      tr.g.p.y += B_HALF * 0.4 - sink;
      tmp.subVectors(camera.position, tr.g.p).normalize();
      tr.g.p.addScaledVector(tmp, 0.22);
      tr.g.k = Math.max(0, 1 - (tl.heat - c) / 4) ** 2 * 0.5;
    }
    ledGlow.p.set(head.x + 0.22, frame.position.y + GIRDER_Y + 0.2, head.z + 0.2);
    ledGlow.c.setRGB(ex > 0.5 ? 0.3 : 1, ex > 0.5 ? 1 : 0.25, ex > 0.5 ? 0.45 : 0.15);
    ledGlow.k = (t / T_LED) % 1 < 0.6 ? 1 : 0.15;
    beaconGlow.k = 0.25 + Math.max(0, Math.sin(t * W_BEACON)) ** 6 * 1.1;
    for (const b of blinkers) b.g.k = ((t + b.ph) / T_BLINK) % 1 < 0.6 ? 1 : 0.12;
    for (const f of fairy) f.g.k = 0.7 + 0.3 * Math.sin(t * W_FAIRY + f.ph);
    flushGlows(glowScale);

    // steam from the fresh bead; snow-dust when the dome dissolves
    if (tl.phase === 'print' || tl.phase === 'hold') {
      emitAcc += dt * 16 * (tl.phase === 'print' ? 1 : Math.max(0, 1 - tl.t / HOLD));
      while (emitAcc > 1) {
        emitAcc -= 1;
        const a = 0.15 + ER() ** 1.5 * 2.6, c = tl.clock - a;
        if (c < 0) continue;
        pathPoint(c, tmp); tmp.y += B_HALF - sink;
        tmp2.set((ER() - 0.5) * 0.08 + wind * 0.08, 0.28 + ER() * 0.25, (ER() - 0.5) * 0.08);
        emit(0, tmp, tmp2, 2.6 + ER() * 1.8, 0.14 + ER() * 0.08, 0.8 + ER() * 0.5, 0.42 * Math.max(0.15, 1 - a / 3));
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

    stars.material.uniforms.uTime.value = t;
    sea.material.uniforms.uTime.value = t;
    sky.material.uniforms.uTime.value = t;
    city.forEach((c) => { c.material.uniforms.uTime.value = t; });
    if (scenePass) scenePass.vol.uniforms.uWind.value.set(-wind * 0.35, -t * 0.25, -t * 0.08);
    if (finalPass) finalPass.uniforms.uTime.value = t;

    placeCamera(t);
    sky.position.copy(camera.position);
    stars.position.copy(camera.position);
    moon.position.copy(camera.position).addScaledVector(MOON_DIR, 1800);
  };

  /* ── Run loop, visibility, resize, fallbacks ─────────────── */
  // live: a renderer exists and its canvas is in the stage (false while released, or while a new one compiles)
  let raf = 0, last = 0, inView = true, lost = false, started = false, simT = 0, adaptAt = 0, live = true, capN = 0;
  const frames = [];
  const tick = (now) => {
    raf = requestAnimationFrame(tick);
    if (CAP) {   // exactly one 1/fps step per frame of the take, nothing adaptive
      const dt = 1 / (CAP.fps || 60);
      simT = ++capN * dt;
      update(dt, simT);
      renderFrame(dt);
      return;
    }
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    simT += dt;
    update(dt, simT);
    renderFrame(dt);
    // Adaptive quality: if the GPU can't keep up, step down the ladder, then render fewer pixels.
    frames.push(dt);
    if (frames.length > 120) frames.shift();
    if (!document.hidden && frames.length === 120 && now > adaptAt) {
      const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
      if (avg > 0.021) {
        if (level < LADDER.length - 1) { level++; applyLevel(); }
        else if (quality > 0.7) { quality -= 0.15; resize(); }
        frames.length = 0; adaptAt = now + 3000;
      }
    }
  };
  const still = () => { if (!live) return; update(0, simT); renderFrame(0); };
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

  // Every shader the first frame needs, compiled ahead without blocking (KHR_parallel_shader_compile),
  // each with a render target like the one it will draw into (that is part of a program's identity):
  // the scene (into the float scene target), the shadow pass (copies of the lights in a bare scene,
  // a geometry with normals, back faces), then the post passes in small groups, the finish to screen.
  // The stand-ins stay alive until the first frame has taken the programs over.
  let proxies = null;
  const precompile = async (alive) => {
    const tmpRT = new THREE.WebGLRenderTarget(1, 1);
    const compileTo = async (obj, target) => {
      renderer.setRenderTarget(target);
      await renderer.compileAsync(obj, camera);
      if (renderer) renderer.setRenderTarget(null);
    };
    try {
      await compileTo(scene, scenePass.rt);
      if (!alive()) return;
      await chunk();
      if (!proxies) {
        const tri = new THREE.BufferGeometry(), quad = new THREE.BufferGeometry();
        tri.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
        tri.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
        quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
        quad.setAttribute('uv', new THREE.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
        const shadow = new THREE.Scene();
        scene.traverse((o) => { if (o.isLight) shadow.add(o.clone()); });
        shadow.add(new THREE.Mesh(tri, new THREE.MeshDepthMaterial({ side: THREE.BackSide })));
        domes.forEach((d) => {   // as the shadow pass sets it up: back faces, the caster's map
          const m = d.mesh.customDepthMaterial;
          m.side = THREE.BackSide; m.map = d.mesh.material.map;
          shadow.add(new THREE.Mesh(d.mesh.geometry, m));
        });
        proxies = { tri, quad, shadow, depth: shadow.children.find((o) => o.isMesh).material };
      }
      const group = (mats) => { const g = new THREE.Group(); mats.forEach((m) => g.add(new THREE.Mesh(proxies.quad, m))); return g; };
      const sm = msaa() === 0;
      const steps = [
        [proxies.shadow, tmpRT],
        [group([scenePass.lz, scenePass.ao, scenePass.aoBlur]), tmpRT],
        [group([scenePass.vol, scenePass.blur]), tmpRT],
        [group([scenePass.comp, bloom.down, bloom.blur]), tmpRT],
        ...(sm ? [[group([gradePass.material, smaaPass._materialEdges, smaaPass._materialWeights, smaaPass._materialBlend]), tmpRT]] : []),
        [group([finalPass.material]), null],
      ];
      for (const [obj, target] of steps) {
        await compileTo(obj, target);
        if (!alive()) return;
        await chunk();
      }
      // allocate the post targets, then draw each shadow map once (uploading the geometry on the way)
      // into a 1x1 target, one light per chunk, so the first real frame only draws
      [composer.renderTarget1, composer.renderTarget2, scenePass.rt, scenePass.linZ, scenePass.aoA, scenePass.aoB, scenePass.volA, scenePass.volB,
        bloom.a, bloom.a2, bloom.b, bloom.b2, ...(sm ? [smaaPass._edgesRT, smaaPass._weightsRT] : [])].forEach((t) => renderer.initRenderTarget(t));
      await chunk();
      // a sixth of the scene (and one light's shadow map) per chunk; lights always stay on, so the
      // programs asked for are the same ones the real frames use
      const kids = scene.children.slice(), shown = kids.map((o) => o.visible);
      const lit = kids.map((o) => { let l = false; o.traverse((c) => { if (c.isLight) l = true; }); return l; });
      const lights = [moonLight, ...spots];
      for (let part = 0; part < 6; part++) {
        if (!alive()) return;
        kids.forEach((o, i) => { o.visible = shown[i] && (lit[i] || i % 6 === part); });
        lights[part % 3].shadow.needsUpdate = true;
        renderer.setRenderTarget(tmpRT);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        kids.forEach((o, i) => { o.visible = shown[i]; });
        await chunk();
      }
      // then each post pass once, a chunk each, so their first use is not all in the first frame
      // (the last one draws to the canvas, still invisible, as its program was built for the screen)
      scenePass.render(renderer, composer.renderTarget1);
      await chunk();
      if (!alive()) return;
      bloom.render(renderer, null, composer.renderTarget1);
      await chunk();
      const finish = composer.passes.slice(2).filter((p) => p.enabled);
      for (const p of finish) {
        if (!alive()) return;
        const last = p === finish[finish.length - 1], was = p.renderToScreen;
        p.renderToScreen = last;
        p.render(renderer, composer.renderTarget2, composer.renderTarget1, 0, false);
        p.renderToScreen = was;
        await chunk();
      }
    } finally { tmpRT.dispose(); }
  };
  const dropProxies = () => {
    if (!proxies) return;
    proxies.tri.dispose(); proxies.quad.dispose(); proxies.depth.dispose();
    proxies = null;
  };

  // First frame: compile shaders, draw, then cross-fade.
  if (reduce.matches) tl.clock = tl.heat = PRINT_END * 0.72;
  resize();
  update(0, 0);
  await chunk();
  await precompile(() => true);
  still();
  dropProxies();
  await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 120); });   // presented (or a background tab)
  started = true;
  hero.classList.add('is-3d');
  sync();
  releaseSetupSlot(); releaseSetupSlot = null;

  if (CAP) {
    // The take: one loop plus the second encode.mjs dissolves into its start. __capBegin (capture.mjs
    // --before) rewinds to the loop's start, with the steam and snow already running for a while.
    const fps = CAP.fps || 60, dt = 1 / fps;
    window.__capInfo = { frames: Math.round((CAPL.P + 1) * fps), period: Math.round(CAPL.P * fps), crossfade: 1, layer: CAPL.K };
    window.__capBegin = () => {
      ER = rng(1224);
      for (const q of parts) q.live = false;
      pNext = 0; wind = 0; fall = 0; emitAcc = 0; disAcc = 0;
      const warm = Math.round(6 * fps);
      for (let i = -warm + 1; i <= 0; i++) update(dt, i * dt);
      simT = 0; capN = 0;
    };
    const missing = [cAlb, cNrm, cOrm, sNrm, sRgh, stAlb, stOrm, pAlb, pRgh, pMtl, moonMap, envHdr].map((t, i) => (t ? -1 : i)).filter((i) => i >= 0);
    if (missing.length) { window.__capState = 'assets missing: ' + missing.join(','); console.error('[hero3d] capture: assets did not load', missing); }
    else window.__capReady = true;
  }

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
    disposePost();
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
    const my = ++gen, alive = () => my === gen;
    const done = await slot(stage);               // the rebuild takes its turn like a first setup
    try {
      if (freeing) await freeing;                 // the old context is fully let go first
      if (!alive() || renderer) return;           // released (or restored) again while waiting
      try {
        makeRenderer();
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
        await chunk();
        if (!alive()) return;
        startEnv();
        await uploadTextures(alive);
        if (!alive()) return;
        await makeEnv();
        if (!alive()) return;
        await chunk();
        if (!alive()) return;
        makePost();
        resize();
        await chunk();
        if (!alive()) return;
        await precompile(alive);
      } catch (err) {
        if (!alive()) return;
        console.warn('[hero3d] keeping the illustration:', err);
        failed = true; hero.classList.remove('is-3d'); stage.remove();
        return;
      }
      if (!alive()) return;                       // released again while compiling
      if (snap && snap.isConnected) snap.replaceWith(canvas); else stage.append(canvas);
      live = true; lost = false;
      frames.length = 0; adaptAt = performance.now() + 3000;   // don't judge the GPU by the compile hitch
      still();                                    // first frame in the same task as the swap
      dropProxies();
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
    get level() { return level; },
  };
}
