/* 3D concrete printing and buildability. Mounts on every [data-fx="print"].
   A gantry nozzle lays a wall bead by bead. Fresh material glows, then cures to grey.
   Illustrative model, not measured data: a layer's strength grows with its age, and the load
   on it is the weight of the layers above. Outrun the stiffening and the base squashes, bulges
   and finally slumps. Plain canvas, no dependencies.
   The 3D version (print3d.js) replaces this when WebGL2 is available and falls back to it
   through window.FX2D.print; without WebGL2 this one mounts on its own. */
(() => {
  'use strict';
  const nodes = document.querySelectorAll('[data-fx="print"]');
  if (!nodes.length) return;

  // Model constants (illustrative).
  const NL = 12;          // layers in a finished wall
  const T1 = 1.0;         // seconds per layer at 1x
  const TRAVEL = 0.86;    // share of a layer period spent travelling; the rest is the turn + lift
  const ACC = 0.12;       // share of travel spent accelerating or braking
  const C0 = 2.6;         // strength of a fresh layer, in layer weights
  const GAIN = 1.15;      // strength gained per second, in layer weights
  const COOL = 2.2;       // s, time constant of the molten-to-grey colour
  const YIELD = 0.34;     // s, the base squashes this long before the wall breaks up

  const PRINT = 0, DONE = 1, COLLAPSE = 2, CLEAR = 3;
  const HP = Math.PI / 2, TAU = Math.PI * 2;
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const easeOut3 = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
  const easeIn3 = (t) => t * t * t;
  const easeInOut3 = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const span = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : clamp(v, lo, hi));
  // Trapezoidal velocity profile, like a CNC axis: accelerate, cruise, brake.
  const trap = (p) => {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    const v = 1 / (1 - ACC);
    if (p < ACC) return 0.5 * v * p * p / ACC;
    if (p > 1 - ACC) return 1 - 0.5 * v * (1 - p) * (1 - p) / ACC;
    return v * (p - ACC / 2);
  };
  const mulberry = (a) => () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const parseColor = (str, fb) => {
    const s = (str || '').trim();
    if (s[0] === '#') {
      let h = s.slice(1);
      if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
      const n = parseInt(h.slice(0, 6), 16);
      if (h.length >= 6 && !Number.isNaN(n)) return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const m = s.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && p.every((v) => !Number.isNaN(v))) return [p[0], p[1], p[2]];
    }
    return fb.slice();
  };
  const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  const rgb = (c) => `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

  const sprite = (inner, outer, size) => {
    // Soft, roughly gaussian glow; inner colour at the centre fading to the outer colour.
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d'), r = size / 2;
    const gr = g.createRadialGradient(r, r, 0, r, r, r);
    gr.addColorStop(0, rgba(inner, 1));
    gr.addColorStop(0.16, rgba(mix(inner, outer, 0.5), 0.78));
    gr.addColorStop(0.36, rgba(outer, 0.42));
    gr.addColorStop(0.58, rgba(outer, 0.15));
    gr.addColorStop(0.8, rgba(outer, 0.04));
    gr.addColorStop(1, rgba(outer, 0));
    g.fillStyle = gr;
    g.fillRect(0, 0, size, size);
    return c;
  };

  let uid = 0;
  function mountOnce(el) {
    if (el.__fxPrint || el.dataset.fxMounted) return;
    el.__fxPrint = true;
    el.dataset.fxMounted = '2d';
    mount(el, ++uid);
  }

  function mount(el, id) {
    const cv = document.createElement('canvas');
    cv.setAttribute('aria-hidden', 'true');
    cv.style.cursor = 'pointer';
    el.appendChild(cv);
    const ctx = cv.getContext('2d');
    const bg = document.createElement('canvas');

    const hint = document.createElement('div');
    hint.className = 'fx-hint';
    hint.textContent = 'Print too fast and it slumps';
    el.appendChild(hint);

    const ui = document.createElement('div');
    ui.className = 'fx-ui';
    const label = document.createElement('label');
    label.className = 'fx-label';
    label.textContent = 'Print speed';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'fx-range';
    range.id = `fx-print-speed-${id}`;
    range.min = '0.5';
    range.max = '3';
    range.step = '0.1';
    range.value = '1';
    range.setAttribute('aria-label', 'Print speed');
    label.htmlFor = range.id;
    const out = document.createElement('span');
    out.className = 'fx-readout';
    ui.append(label, range, out);
    el.appendChild(ui);

    // ── Layout ────────────────────────────────────────────
    let W = 0, H = 0, dpr = 1;
    let groundY = 0, beamY = 0, beamH = 0, h0 = 8, wallL = 0, wallR = 0, wallLen = 1, wallMid = 0, trL = 0, trR = 0;
    let xPostL = 0, xPostR = 0, beamL = 0, beamR = 0, colX = 0, colW = 0, xDim = 0, labelY = 0;
    let carW = 0, carH = 0, bodyH = 0, chainT = 0, chainR = 0, chainA = 0, chainK = 0, G = 900;
    let sw = 0, rw = 0, bw0 = 0, bw1 = 0;
    const dash = [4, 2], noDash = [], limDash = [3, 4];

    // ── Colours ───────────────────────────────────────────
    let cBg = [12, 28, 44], cInk = [238, 243, 247], cMuted = [143, 164, 182], cConc = [207, 200, 187], cAcc = [255, 138, 61];
    const cDanger = [255, 84, 72];
    const lut = new Array(256), mlut = new Array(64);
    let glowA = null, glowCore = null, glowD = null;
    let grain = null, shadowSpr = null, barIdx = 0, bellyCss = '';
    const gIdent = typeof DOMMatrix === 'function' ? new DOMMatrix() : null;
    const gm = typeof DOMMatrix === 'function' ? new DOMMatrix() : null;
    let shadeV = null, shadeH = null, sheen = null, carGrad = null, nozGrad = null, sleeveGrad = null, rodGrad = null;
    let accCss = '', bgCss = '', dangerCss = '', chainDark = '', chainLink = '', trackCss = '', pulseCss = '', inkSoft = '';

    // ── Simulation state ─────────────────────────────────
    const tS = new Float64Array(NL), tE = new Float64Array(NL);
    const pr = new Float32Array(NL), sq = new Float32Array(NL), sq0 = new Float32Array(NL), sqC = new Float32Array(NL);
    const u = new Float32Array(NL), hp = new Float32Array(NL), yc = new Float32Array(NL), lean = new Float32Array(NL);
    let mode = PRINT, now = 0, clock = 0, k = 0, q = 0, nLaid = 1, tStop = 0, speed = 1, umax = 0, imax = 0;
    let nozF = 0, nozZ = 1, nozF0 = 0, nozZ0 = 1, extr = 0, extrA = 0;
    let doneT = 0, ct = 0, broke = false, stumpN = 1, leanDir = 1, failF = 0;
    let clearT = 0, clearDur = 0.9, clearTopZ = NL, clearStand = 0, clearPieces = false, clearFrom = PRINT;
    let shk = 0, shx = 0, shy = 0, seed = 7, rnd = mulberry(seed), moteAcc = 0, booted = false;
    let heatX = 0, heatY = 0, heatSum = 0, groundHeat = 0;
    let gxa = 0, gxb = 0, gtl = 0, gtr = 0; // scratch output of barGeom()
    const hs = new Float32Array(5);

    // Collapsed layers become soft "noodles": Verlet point chains that sag, drape and pile up.
    const MAXN = 30, NPT = 22;
    const nX = new Float32Array(MAXN * NPT), nY = new Float32Array(MAXN * NPT);
    const nOX = new Float32Array(MAXN * NPT), nOY = new Float32Array(MAXN * NPT);
    const nVX = new Float32Array(NPT), nVY = new Float32Array(NPT);
    const nC = new Uint8Array(MAXN), nLand = new Uint8Array(MAXN);
    const nH = new Float32Array(MAXN), nRest = new Float32Array(MAXN), nBend = new Float32Array(MAXN);
    const nTL = new Float64Array(MAXN), nTR = new Float64Array(MAXN);
    let nN = 0;
    const NB = 120, hf = new Float32Array(NB), hfL = new Float32Array(NB);
    let binW = 1;
    const cuts = [0, 0, 0, 0];

    // Debris crumbs (pool).
    const MAXD = 150;
    const dX = new Float32Array(MAXD), dY = new Float32Array(MAXD), dVX = new Float32Array(MAXD), dVY = new Float32Array(MAXD), dR = new Float32Array(MAXD);
    const dT = new Float64Array(MAXD), dOn = new Uint8Array(MAXD), dRest = new Uint8Array(MAXD);
    let dHead = 0;

    // Heat motes rising off the fresh bead (pool).
    const MAXM = 40;
    const mX = new Float32Array(MAXM), mY = new Float32Array(MAXM), mVX = new Float32Array(MAXM), mVY = new Float32Array(MAXM);
    const mAge = new Float32Array(MAXM), mLife = new Float32Array(MAXM), mS = new Float32Array(MAXM), mH = new Float32Array(MAXM), mOn = new Uint8Array(MAXM);
    let mHead = 0;

    const reduced = () => !!(mq && mq.matches);
    const heatAt = (t) => { const a = now - t; return a <= 0 ? 1 : Math.exp(-a / COOL); };
    const binOf = (x) => clamp((x / binW) | 0, 0, NB - 1);

    function showSpeed() {
      out.textContent = `${speed.toFixed(1)}×`;
      range.setAttribute('aria-valuetext', `${speed.toFixed(1)} times`);
    }

    // ── Setup on resize ──────────────────────────────────
    function layout() {
      const w = el.clientWidth, h = el.clientHeight;
      const r = Math.min(2, window.devicePixelRatio || 1);
      if (!w || !h || (w === W && h === H && r === dpr)) return false;
      W = w; H = h;
      dpr = r;
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);

      groundY = Math.round(H - Math.max(62, H * 0.125));
      beamY = Math.round(Math.max(50, H * 0.17));
      beamH = Math.max(5, W * 0.015);
      carW = Math.max(24, W * 0.07);
      carH = Math.max(12, W * 0.036);
      bodyH = Math.max(10, W * 0.034);
      wallL = W * 0.125;
      wallR = W * 0.725;
      wallLen = wallR - wallL;
      wallMid = (wallL + wallR) / 2;
      const tipMin = beamY + carH * 0.5 + bodyH + Math.max(6, W * 0.018);
      h0 = Math.max(4, Math.min(W * 0.034, (groundY - tipMin) / (NL + 1.3)));
      trL = wallL + h0 * 0.5;
      trR = wallR - h0 * 0.5;
      xPostL = W * 0.045;
      xPostR = W * 0.79;
      beamL = W * 0.025;
      beamR = W * 0.81;
      colX = W * 0.835;
      colW = W * 0.115;
      xDim = wallL - Math.max(14, W * 0.045);
      labelY = Math.round(groundY - NL * h0 - 12);
      chainT = Math.max(3, W * 0.011);
      chainR = Math.max(5, W * 0.021);
      chainA = W * 0.06;
      chainK = trR + W * 0.035 - (chainA + trR) / 2;
      dash[0] = chainT * 0.9;
      dash[1] = chainT * 0.55;
      sw = Math.max(4, carW * 0.26);
      rw = Math.max(2.5, carW * 0.14);
      bw0 = Math.max(7, carW * 0.42);
      bw1 = Math.max(3, carW * 0.16);
      G = H * 3.2;
      binW = W / NB;
      refreshColors();
      buildBg();
      return true;
    }

    function refreshColors() {
      const cs = getComputedStyle(el);
      const v = (n) => cs.getPropertyValue(n);
      cAcc = parseColor(v('--fx-accent'), [255, 138, 61]);
      cBg = parseColor(v('--fx-bg'), [12, 28, 44]);
      cInk = parseColor(v('--fx-ink'), [238, 243, 247]);
      cMuted = parseColor(v('--fx-muted'), [143, 164, 182]);
      cConc = parseColor(v('--fx-concrete'), [207, 200, 187]);

      // Heat ramp: cured concrete → warm stone → terracotta → molten accent → white-hot.
      const hot = [255, 246, 228];
      const stops = [
        [0, cConc],
        [0.15, mix(cConc, cAcc, 0.1)],
        [0.4, mix(mix(cConc, cAcc, 0.55), [176, 74, 40], 0.18)],
        [0.7, cAcc],
        [0.95, mix(cAcc, [255, 200, 120], 0.5)],
        [1, hot],
      ];
      for (let i = 0; i < 256; i++) {
        const t = i / 255;
        let j = 0;
        while (j < stops.length - 2 && t > stops[j + 1][0]) j++;
        const a = stops[j], b = stops[j + 1];
        lut[i] = rgb(mix(a[1], b[1], clamp((t - a[0]) / (b[0] - a[0]), 0, 1)));
      }
      // Stress bar colours: calm → accent → danger as load nears strength.
      for (let i = 0; i < 64; i++) {
        const uu = (i / 63) * 1.2;
        let c, a = 0.9;
        if (uu < 0.55) { c = cMuted; a = 0.55 + uu * 0.4; }
        else if (uu < 0.85) c = mix(cMuted, cAcc, sstep(0.55, 0.85, uu));
        else c = mix(cAcc, cDanger, sstep(0.85, 1.0, uu));
        mlut[i] = rgba(c, a);
      }

      accCss = rgb(cAcc);
      bgCss = rgb(cBg);
      dangerCss = rgb(cDanger);
      inkSoft = rgba(cInk, 0.3);
      trackCss = rgba(cInk, 0.07);
      pulseCss = rgb(mix(hot, cAcc, 0.25));
      const metal = mix(cBg, cMuted, 0.35);
      chainDark = rgb(mix(cBg, [0, 0, 0], 0.25));
      chainLink = rgba(mix(metal, cInk, 0.25), 0.85);
      bellyCss = rgba(mix(cBg, [0, 0, 0], 0.55), 0.3);

      glowA = sprite(mix(cAcc, [255, 226, 180], 0.35), cAcc, 128);
      glowCore = sprite(hot, mix(cAcc, [255, 200, 120], 0.3), 96);
      glowD = sprite(mix(cDanger, [255, 220, 210], 0.3), cDanger, 64);
      shadowSpr = sprite([0, 0, 0], [0, 0, 0], 64);

      // Unit-space gradients for the bead bars (the bar transform maps them onto any bar).
      const shadow = mix(cBg, [0, 0, 0], 0.55);
      shadeV = ctx.createLinearGradient(0, -0.5, 0, 0.5);
      shadeV.addColorStop(0, 'rgba(255,255,255,0.3)');
      shadeV.addColorStop(0.1, 'rgba(255,255,255,0.12)');
      shadeV.addColorStop(0.24, 'rgba(255,255,255,0.02)');
      shadeV.addColorStop(0.62, rgba(shadow, 0.04));
      shadeV.addColorStop(0.82, rgba(shadow, 0.2));
      shadeV.addColorStop(1, rgba(shadow, 0.7));
      shadeH = ctx.createLinearGradient(-0.5, 0, 0.5, 0);
      shadeH.addColorStop(0, rgba(shadow, 0.3));
      shadeH.addColorStop(0.22, rgba(shadow, 0));
      shadeH.addColorStop(0.8, 'rgba(255,255,255,0)');
      shadeH.addColorStop(1, 'rgba(255,255,255,0.13)');
      sheen = ctx.createLinearGradient(-0.5, 0, 0.5, 0);
      sheen.addColorStop(0, 'rgba(255,255,255,0)');
      sheen.addColorStop(0.4, 'rgba(255,255,255,0.3)');
      sheen.addColorStop(0.88, 'rgba(255,255,255,0.95)');
      sheen.addColorStop(1, 'rgba(255,255,255,0)');

      // Concrete grain: horizontal drag marks from the nozzle plus a few pores. Drawn at screen
      // scale on every bar by counter-scaling the pattern.
      if (!grain) {
        const gc = document.createElement('canvas');
        gc.width = 128; gc.height = 128;
        const g = gc.getContext('2d');
        // Fine sand speckle (per-pixel), then soft mottling, then aggregate and pores.
        const img = g.createImageData(128, 128);
        for (let i = 0; i < img.data.length; i += 4) {
          const v = Math.random();
          const c = v > 0.5 ? 255 : 0;
          img.data[i] = img.data[i + 1] = img.data[i + 2] = c;
          img.data[i + 3] = Math.abs(v - 0.5) * 46;
        }
        g.putImageData(img, 0, 0);
        for (let i = 0; i < 26; i++) {
          const x = Math.random() * 128, y = Math.random() * 128, r = 6 + Math.random() * 14;
          const gr = g.createRadialGradient(x, y, 0, x, y, r);
          const dark = Math.random() < 0.5;
          gr.addColorStop(0, dark ? 'rgba(60,50,40,0.07)' : 'rgba(255,255,255,0.06)');
          gr.addColorStop(1, 'rgba(0,0,0,0)');
          g.fillStyle = gr;
          g.fillRect(x - r, y - r, r * 2, r * 2);
        }
        for (let i = 0; i < 70; i++) {
          const x = Math.random() * 128, y = Math.random() * 128, r = 0.45 + Math.random() * 0.75;
          g.fillStyle = Math.random() < 0.6 ? 'rgba(20,16,12,0.22)' : 'rgba(255,255,255,0.22)';
          g.beginPath();
          g.arc(x, y, r, 0, TAU);
          g.fill();
        }
        grain = ctx.createPattern(gc, 'repeat');
        if (grain && (!grain.setTransform || !gm)) grain = null;
      }

      // Rig gradients (carriage-local x, absolute y).
      const steelHi = mix(cMuted, cInk, 0.35), steelLo = mix(cBg, cMuted, 0.18);
      carGrad = ctx.createLinearGradient(0, beamY - carH / 2, 0, beamY + carH / 2);
      carGrad.addColorStop(0, rgb(mix(cBg, cMuted, 0.42)));
      carGrad.addColorStop(0.5, rgb(mix(cBg, cMuted, 0.26)));
      carGrad.addColorStop(1, rgb(mix(cBg, cMuted, 0.14)));
      const metalH = (w) => {
        const g = ctx.createLinearGradient(-w / 2, 0, w / 2, 0);
        g.addColorStop(0, rgb(steelLo));
        g.addColorStop(0.55, rgb(mix(steelLo, steelHi, 0.55)));
        g.addColorStop(0.8, rgb(steelHi));
        g.addColorStop(1, rgb(mix(steelLo, steelHi, 0.4)));
        return g;
      };
      sleeveGrad = metalH(sw);
      rodGrad = metalH(rw);
      nozGrad = metalH(bw0);
    }

    function roundRect(c, x, y, w, h, r) {
      r = Math.min(r, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + r, y);
      c.arcTo(x + w, y, x + w, y + h, r);
      c.arcTo(x + w, y + h, x, y + h, r);
      c.arcTo(x, y + h, x, y, r);
      c.arcTo(x, y, x + w, y, r);
      c.closePath();
    }

    // Static backdrop: light, grid, slab, gantry frame, dimension line, labels.
    function buildBg() {
      bg.width = cv.width;
      bg.height = cv.height;
      const g = bg.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = bgCss;
      g.fillRect(0, 0, W, H);

      let gr = g.createRadialGradient(W * 0.92, -H * 0.2, 0, W * 0.92, -H * 0.2, W * 1.1);
      gr.addColorStop(0, rgba(mix(cBg, [130, 180, 235], 0.5), 0.5));
      gr.addColorStop(1, rgba(cBg, 0));
      g.fillStyle = gr;
      g.fillRect(0, 0, W, H);

      // Blueprint grid, faded towards the edges.
      const step = Math.max(14, W / 24);
      g.beginPath();
      for (let x = (W / 2) % step; x < W; x += step) { const X = Math.round(x * dpr) / dpr + 0.5 / dpr; g.moveTo(X, 0); g.lineTo(X, groundY); }
      for (let y = groundY - step; y > 0; y -= step) { const Y = Math.round(y * dpr) / dpr + 0.5 / dpr; g.moveTo(0, Y); g.lineTo(W, Y); }
      g.strokeStyle = rgba(cInk, 0.05);
      g.lineWidth = 1 / dpr;
      g.stroke();
      gr = g.createRadialGradient(W * 0.45, H * 0.45, W * 0.15, W * 0.45, H * 0.45, W * 0.78);
      gr.addColorStop(0, rgba(cBg, 0));
      gr.addColorStop(1, rgba(cBg, 0.9));
      g.fillStyle = gr;
      g.fillRect(0, 0, W, groundY);

      // Slab, with a section hatch.
      gr = g.createLinearGradient(0, groundY, 0, H);
      gr.addColorStop(0, 'rgba(2,8,16,0.32)');
      gr.addColorStop(1, 'rgba(2,8,16,0.55)');
      g.fillStyle = gr;
      g.fillRect(0, groundY, W, H - groundY);
      g.save();
      g.beginPath();
      g.rect(0, groundY, W, H - groundY);
      g.clip();
      g.beginPath();
      const hsx = Math.max(6, W / 80), sh = H - groundY;
      for (let x = -sh; x < W + sh; x += hsx) { g.moveTo(x, H); g.lineTo(x + sh, groundY); }
      g.strokeStyle = rgba(cInk, 0.045);
      g.lineWidth = 1;
      g.stroke();
      gr = g.createLinearGradient(0, groundY, 0, H);
      gr.addColorStop(0, rgba(cBg, 0));
      gr.addColorStop(1, rgba(cBg, 0.85));
      g.fillStyle = gr;
      g.fillRect(0, groundY, W, sh);
      g.restore();
      g.fillStyle = rgba(cInk, 0.26);
      g.fillRect(0, groundY, W, 1);
      g.fillStyle = rgba(cInk, 0.06);
      g.fillRect(0, groundY + 3, W, 1);

      // Gantry posts.
      const pw = Math.max(3, W * 0.01);
      for (const px of [xPostL, xPostR]) {
        gr = g.createLinearGradient(px - pw / 2, 0, px + pw / 2, 0);
        gr.addColorStop(0, rgba(cMuted, 0.1));
        gr.addColorStop(0.65, rgba(cMuted, 0.22));
        gr.addColorStop(1, rgba(mix(cMuted, cInk, 0.5), 0.36));
        g.fillStyle = gr;
        g.fillRect(px - pw / 2, beamY, pw, groundY - beamY);
        g.fillStyle = rgba(cMuted, 0.3);
        roundRect(g, px - pw * 1.7, groundY - Math.max(2.5, pw * 0.7), pw * 3.4, Math.max(2.5, pw * 0.7), 1.5);
        g.fill();
      }
      // Beam with rail and bolts.
      gr = g.createLinearGradient(0, beamY - beamH / 2, 0, beamY + beamH / 2);
      gr.addColorStop(0, rgb(mix(cBg, cMuted, 0.5)));
      gr.addColorStop(0.45, rgb(mix(cBg, cMuted, 0.3)));
      gr.addColorStop(1, rgb(mix(cBg, cMuted, 0.16)));
      g.fillStyle = gr;
      roundRect(g, beamL, beamY - beamH / 2, beamR - beamL, beamH, Math.min(3, beamH / 2));
      g.fill();
      g.fillStyle = rgba(cInk, 0.28);
      g.fillRect(beamL + 2, beamY - beamH / 2, beamR - beamL - 4, 1);
      g.fillStyle = rgba(0, 0, 0, 0);
      g.fillStyle = 'rgba(0,0,0,0.25)';
      g.fillRect(beamL + 4, beamY + beamH * 0.18, beamR - beamL - 8, Math.max(1, beamH * 0.14));
      const bstep = Math.max(16, W / 28);
      g.fillStyle = rgba(cInk, 0.18);
      for (let x = beamL + bstep * 0.5; x < beamR - 4; x += bstep) {
        g.beginPath();
        g.arc(x, beamY - beamH * 0.12, Math.max(0.8, beamH * 0.11), 0, TAU);
        g.fill();
      }

      // Height gauge: a tick per nominal layer.
      g.strokeStyle = rgba(cInk, 0.2);
      g.lineWidth = 1;
      g.beginPath();
      const X = Math.round(xDim) + 0.5;
      g.moveTo(X, groundY);
      g.lineTo(X, groundY - NL * h0);
      for (let i = 0; i <= NL; i++) {
        const y = Math.round(groundY - i * h0) + 0.5;
        const len = i % 4 === 0 ? 6 : 3;
        g.moveTo(X - len, y);
        g.lineTo(X, y);
      }
      g.stroke();

      // Stress column label.
      g.font = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
      g.textBaseline = 'alphabetic';
      g.fillStyle = rgb(cMuted);
      g.fillText('stress', colX, labelY);
    }

    // ── Simulation ───────────────────────────────────────
    function resetPrint() {
      mode = PRINT;
      k = 0; q = 0; nLaid = 1;
      pr.fill(0); sq.fill(0); u.fill(0); lean.fill(0);
      tS[0] = now; tE[0] = now;
      nozF = 0; nozZ = 1; extr = 0;
      nN = 0; broke = false; umax = 0;
      dOn.fill(0); mOn.fill(0);
      shk = 0;
      seed = (seed + 1) | 0;
      rnd = mulberry(seed * 9973);
    }

    function standCount() {
      if (mode === PRINT) return nLaid;
      if (mode === DONE) return NL;
      if (mode === COLLAPSE) return broke ? stumpN : nLaid;
      return clearStand;
    }

    function computeStack(n) {
      let y = groundY;
      for (let i = 0; i < n; i++) {
        const h = h0 * (1 - sq[i]);
        hp[i] = h;
        yc[i] = y - h * 0.5;
        y -= h;
      }
      return y;
    }

    // Extents and lay times of layer i, into gxa/gxb/gtl/gtr.
    function barGeom(i) {
      const spr = sq[i] * h0 * 1.5;
      let xa = wallL - spr, xb = wallR + spr;
      const fwd = (i & 1) === 0;
      const complete = pr[i] >= 1;
      const tEnd = complete ? tE[i] : (mode === PRINT ? now : tStop);
      if (!complete) {
        const s = pr[i] * (trR - trL);
        if (fwd) xb = trL + s + h0 * 0.5;
        else xa = trR - s - h0 * 0.5;
      }
      gxa = xa; gxb = xb;
      if (fwd) { gtl = tS[i]; gtr = tEnd; } else { gtl = tEnd; gtr = tS[i]; }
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

    function stepPrint(dt) {
      const rate = speed / T1;
      const qn = q + dt * rate;
      if (q < TRAVEL && qn >= TRAVEL) { pr[k] = 1; tE[k] = now - (qn - TRAVEL) / rate; }
      q = qn;
      if (q >= 1) {
        k++;
        q -= 1;
        if (k >= NL) { k = NL - 1; q = 1; tStop = now; enterDone(); return; }
        tS[k] = now - q / rate;
        pr[k] = 0; sq[k] = 0;
      }
      nLaid = k + 1;
      const fwd = (k & 1) === 0;
      if (q < TRAVEL) {
        const e = trap(q / TRAVEL);
        pr[k] = e;
        nozF = fwd ? e : 1 - e;
        nozZ = k + 1;
        extr = 1;
      } else {
        pr[k] = 1;
        nozF = fwd ? 1 : 0;
        nozZ = k + 1 + sstep(0, 1, (q - TRAVEL) / (1 - TRAVEL));
        extr = 0;
      }
      computeStress(nLaid);
      const a = 1 - Math.exp(-dt * 7);
      for (let i = 0; i < nLaid; i++) {
        const t = sqTarget(u[i]);
        if (t > sq[i]) sq[i] += (t - sq[i]) * a;
      }
      if (umax >= 1) { startCollapse(imax); return; }

      // Heat motes off the fresh bead.
      if (!reduced() && extr > 0) {
        moteAcc += dt * (7 + 5 * speed);
        while (moteAcc >= 1) {
          moteAcc -= 1;
          barGeom(k);
          computeStack(nLaid);
          const laid = gxb - gxa;
          const back = Math.random() * Math.min(laid, wallLen * 0.3);
          const x = fwd ? gxb - h0 * 0.5 - back : gxa + h0 * 0.5 + back;
          const f = clamp((x - gxa) / Math.max(1, laid), 0, 1);
          spawnMote(x, yc[k] - hp[k] * 0.5, heatAt(lerp(gtl, gtr, f)));
        }
      }
    }

    function enterDone() {
      mode = DONE;
      doneT = 0;
      nozF0 = nozF; nozZ0 = nozZ;
      extr = 0;
    }

    function stepDone(dt) {
      doneT += dt;
      const e = easeInOut3(clamp(doneT / 0.8, 0, 1));
      nozF = lerp(nozF0, 0.5, e);
      nozZ = lerp(nozZ0, NL + 1.2, e);
      computeStress(NL);
      if (doneT > 3.4) enterClear(0.95);
    }

    function enterClear(dur) {
      if (mode === CLEAR) return;
      if (mode === PRINT) tStop = now;
      clearStand = standCount();
      clearPieces = broke && nN > 0;
      clearFrom = mode;
      // Tallest thing on screen, so the nozzle never dips into the sinking wall.
      let top = groundY - computeStack(clearStand);
      if (clearPieces) for (let b = 0; b < NB; b++) top = Math.max(top, hfL[b]);
      clearTopZ = top / h0;
      mode = CLEAR;
      clearT = 0;
      clearDur = dur;
      nozF0 = nozF; nozZ0 = nozZ;
      extr = 0;
    }

    function stepClear(dt) {
      clearT += dt;
      const t = clamp(clearT / clearDur, 0, 1);
      const e = easeInOut3(t);
      nozF = lerp(nozF0, 0, e);
      const sinkZ = easeIn3(t) * (clearTopZ + 1);
      nozZ = Math.max(lerp(nozZ0, 1, e), clearTopZ - sinkZ + 1.2);
      if (t >= 1) resetPrint();
    }

    function startCollapse(f) {
      mode = COLLAPSE;
      ct = 0;
      broke = false;
      tStop = now;
      failF = f;
      stumpN = clamp(f + 2, 1, nLaid - 1);
      for (let i = 0; i < NL; i++) {
        sq0[i] = sq[i];
        sqC[i] = i < stumpN ? Math.min(0.68, sq[i] + 0.3 * Math.max(0.35, 1 - 0.3 * Math.abs(i - f))) : sq[i];
      }
      leanDir = rnd() < 0.5 ? -1 : 1;
      nozF0 = nozF; nozZ0 = nozZ;
      extr = 0;
      // Fresh paste squeezes out of the failing layer.
      computeStack(nLaid);
      barGeom(f);
      const tm = 0.5 * (gtl + gtr);
      for (let s = -1; s <= 1; s += 2) {
        const x = s < 0 ? gxa : gxb;
        for (let m = 0; m < 4; m++) spawnDebris(x, yc[f] + (rnd() - 0.5) * hp[f] * 0.4, s * H * (0.12 + 0.3 * rnd()), -H * 0.2 * rnd(), h0 * (0.1 + 0.15 * rnd()), tm);
      }
      if (!reduced()) shk = Math.min(W * 0.012, shk + W * 0.004);
    }

    function stepCollapse(dt) {
      ct += dt;
      const ey = easeOut3(clamp(ct / YIELD, 0, 1));
      for (let i = 0; i < stumpN; i++) sq[i] = lerp(sq0[i], sqC[i], ey);
      const nF = Math.max(1, nLaid - stumpN);
      for (let i = stumpN; i < nLaid; i++) lean[i] = leanDir * h0 * 1.1 * ey * Math.pow((i - stumpN + 1) / nF, 1.3);
      const er = easeOut3(clamp(ct / 0.55, 0, 1));
      nozZ = lerp(nozZ0, NL + 1.2, er);
      if (!broke && ct >= YIELD) breakUp();
      if (!broke) return;
      const tb = ct - YIELD;
      if (tb < 3.2) stepNoodles(dt, tb);
      if (tb > 3.9) enterClear(0.95);
    }

    function breakUp() {
      broke = true;
      computeStack(nLaid);
      hf.fill(0);
      let sxa = 1e9, sxb = -1e9;
      for (let i = 0; i < stumpN; i++) { barGeom(i); sxa = Math.min(sxa, gxa); sxb = Math.max(sxb, gxb); }
      const sTop = groundY - (yc[stumpN - 1] - hp[stumpN - 1] * 0.5);
      for (let b = 0; b < NB; b++) {
        const x = (b + 0.5) * binW;
        // Rounded shoulders where the bead ends turn.
        const e = Math.min(x - sxa, sxb - x) / (h0 * 0.8);
        if (e > 0) hf[b] = sTop * (e >= 1 ? 1 : 0.55 + 0.45 * e);
      }
      hfL.set(hf);
      nN = 0;
      const nF = Math.max(1, nLaid - stumpN);
      for (let i = stumpN; i < nLaid && nN < MAXN - 3; i++) {
        barGeom(i);
        const L = gxb - gxa, xa = gxa + lean[i], up = (i - stumpN + 1) / nF;
        const r0 = rnd();
        const np = L < wallLen * 0.3 ? 1 : r0 < 0.3 ? 1 : r0 < 0.85 ? 2 : 3;
        cuts[0] = 0;
        if (np === 1) cuts[1] = 1;
        else if (np === 2) { cuts[1] = 0.36 + 0.28 * rnd(); cuts[2] = 1; }
        else { cuts[1] = 0.24 + 0.12 * rnd(); cuts[2] = 0.6 + 0.14 * rnd(); cuts[3] = 1; }
        const heatMid = heatAt(0.5 * (gtl + gtr));
        for (let j = 0; j < np; j++) {
          const fa = cuts[j], fb = cuts[j + 1];
          const gap = np > 1 ? h0 * 0.12 : 0;
          const x0 = xa + fa * L + (j > 0 ? gap : 0) + h0 * 0.5;
          const x1 = xa + fb * L - (j < np - 1 ? gap : 0) - h0 * 0.5;
          const len = Math.max(1, x1 - x0);
          const c = clamp(Math.round(len / (h0 * 1.15)) + 1, 3, NPT);
          const n = nN++;
          nC[n] = c;
          nLand[n] = 0;
          nH[n] = hp[i] * 0.92;
          nRest[n] = len / (c - 1);
          nBend[n] = 0.08 + 0.17 * (1 - heatMid);
          nTL[n] = lerp(gtl, gtr, fa);
          nTR[n] = lerp(gtl, gtr, fb);
          // Each piece drifts away from the tear, plus the lean of the stack.
          const mid = (x0 + x1) * 0.5;
          const rel = clamp((mid - wallMid) / (wallLen * 0.5), -1, 1);
          // Initial velocities in px per 1/120 s substep.
          const vx = (rel * (0.45 + 0.4 * rnd()) + leanDir * 0.18 * up + (rnd() - 0.5) * 0.1) * H / 120;
          const vy = -rnd() * 0.06 * H / 120;
          const ph = rnd() * 6.28, amp = (0.008 + 0.014 * rnd()) * H / 120;
          const o = n * NPT;
          for (let q2 = 0; q2 < c; q2++) {
            const f = q2 / (c - 1);
            const x = lerp(x0, x1, f), y = yc[i];
            nX[o + q2] = x; nY[o + q2] = y;
            // Uneven sag along the length: soft paste never drops flat.
            nOX[o + q2] = x - vx;
            nOY[o + q2] = y - vy - amp * Math.sin(ph + f * 5.5);
          }
          if (j > 0) {
            for (let m = 0; m < 2; m++) spawnDebris(xa + fa * L, yc[i] + (rnd() - 0.5) * hp[i] * 0.5, (rnd() - 0.5) * H * 0.4, -rnd() * H * 0.25, h0 * (0.07 + 0.1 * rnd()), nTL[n]);
          }
        }
      }
      if (!reduced()) shk = Math.min(W * 0.012, shk + W * 0.005);
    }

    // Verlet step at ~120 Hz. Noodles are resolved bottom-up against a height field that holds
    // the stump plus every noodle already placed this substep, so they stack instead of overlap.
    function stepNoodles(dt, tb) {
      const ns = Math.max(1, Math.ceil(dt * 120)), h = dt / ns;
      const gstep = G * h * h;
      const damp = tb > 2 ? 0.86 : tb > 1.4 ? 0.95 : 0.992;
      for (let s2 = 0; s2 < ns; s2++) {
        hfL.set(hf);
        for (let n = 0; n < nN; n++) {
          const o = n * NPT, c = nC[n], th = nH[n], rest = nRest[n], kb = nBend[n];
          for (let i = 0; i < c; i++) {
            const k2 = o + i;
            const vx = (nX[k2] - nOX[k2]) * damp, vy = (nY[k2] - nOY[k2]) * damp;
            nVX[i] = vx; nVY[i] = vy;
            nOX[k2] = nX[k2]; nOY[k2] = nY[k2];
            nX[k2] += vx;
            nY[k2] += vy + gstep;
          }
          for (let it = 0; it < 4; it++) {
            for (let i = 0; i < c - 1; i++) {
              const a = o + i, b = a + 1;
              const dx = nX[b] - nX[a], dy = nY[b] - nY[a];
              const d = Math.sqrt(dx * dx + dy * dy) || 1e-6;
              const corr = (d - rest) / d * 0.5;
              nX[a] += dx * corr; nY[a] += dy * corr;
              nX[b] -= dx * corr; nY[b] -= dy * corr;
            }
            for (let i = 0; i < c - 2; i++) {
              const a = o + i, b = a + 2;
              const dx = nX[b] - nX[a], dy = nY[b] - nY[a];
              const d = Math.sqrt(dx * dx + dy * dy) || 1e-6;
              const corr = (d - 2 * rest) / d * 0.5 * kb;
              nX[a] += dx * corr; nY[a] += dy * corr;
              nX[b] -= dx * corr; nY[b] -= dy * corr;
            }
            for (let i = 0; i < c; i++) {
              const k2 = o + i;
              const fl = groundY - hfL[binOf(nX[k2])] - th * 0.5;
              if (nY[k2] > fl) {
                if (nOY[k2] <= fl + th * 0.25) nY[k2] = fl; // landing from above
                else {
                  // Entered a taller column from the side: blocked, never lifted.
                  nX[k2] = nOX[k2];
                  const f2 = groundY - hfL[binOf(nX[k2])] - th * 0.5;
                  if (nY[k2] > f2) nY[k2] = Math.max(f2, Math.min(nY[k2], nOY[k2]));
                }
              }
            }
          }
          let landed = false;
          for (let i = 0; i < c; i++) {
            const k2 = o + i;
            const b = binOf(nX[k2]);
            const fl = groundY - hfL[b] - th * 0.5;
            if (nY[k2] >= fl - 0.3) {
              landed = true;
              // Sticky paste: a little bounce, plenty of friction (more on the slab).
              const keep = hfL[b] < 0.5 ? 0.55 : 0.9;
              nOX[k2] = nX[k2] - nVX[i] * keep;
              if (nVY[i] > 0) nOY[k2] = nY[k2] + nVY[i] * 0.2;
            }
          }
          if (landed && !nLand[n]) {
            nLand[n] = 1;
            if (!reduced()) shk = Math.min(W * 0.012, shk + W * 0.0025);
          }
          // Splat this noodle into the height field for the ones above it.
          for (let i = 0; i < c - 1; i++) {
            const a = o + i, b2 = a + 1;
            const xa = Math.min(nX[a], nX[b2]), xb = Math.max(nX[a], nX[b2]);
            const b0 = binOf(xa), b1 = binOf(xb);
            for (let b = b0; b <= b1; b++) {
              const x = (b + 0.5) * binW;
              const t = clamp((x - nX[a]) / ((nX[b2] - nX[a]) || 1e-6), 0, 1);
              const top = groundY - lerp(nY[a], nY[b2], t) + th * 0.5;
              if (top > hfL[b]) hfL[b] = top;
            }
          }
        }
      }
    }


    function spawnDebris(x, y, vx, vy, r, t) {
      const i = dHead;
      dHead = (dHead + 1) % MAXD;
      dX[i] = x; dY[i] = y; dVX[i] = vx; dVY[i] = vy; dR[i] = Math.max(1, r); dT[i] = t;
      dOn[i] = 1; dRest[i] = 0;
    }

    function stepDebris(dt) {
      for (let i = 0; i < MAXD; i++) {
        if (!dOn[i]) continue;
        const r = dR[i];
        if (dRest[i]) {
          const fl = groundY - hfL[binOf(dX[i])];
          if (dY[i] + r > fl + 0.5) dY[i] = fl - r;
          else if (dY[i] + r < fl - 1.5) dRest[i] = 0; // support moved away: fall again
          continue;
        }
        dVY[i] += G * dt;
        let nx = dX[i] + dVX[i] * dt, ny = dY[i] + dVY[i] * dt;
        const fo = groundY - hfL[binOf(dX[i])], fn = groundY - hfL[binOf(nx)];
        if (fn < fo - 1 && ny + r > fn + 1) { nx = dX[i]; dVX[i] *= -0.35; }
        const fl = groundY - hfL[binOf(nx)];
        if (ny + r >= fl) {
          ny = fl - r;
          if (dVY[i] > 0) {
            dVY[i] *= -0.3;
            dVX[i] *= 0.7;
            if (Math.abs(dVY[i]) < G * 0.03) dVY[i] = 0;
          }
          dVX[i] *= Math.exp(-dt * 6);
          if (dVY[i] === 0 && Math.abs(dVX[i]) < 3) dRest[i] = 1;
        }
        dX[i] = nx; dY[i] = ny;
        if (nx < -30 || nx > W + 30) dOn[i] = 0;
      }
    }

    function spawnMote(x, y, heat) {
      const i = mHead;
      mHead = (mHead + 1) % MAXM;
      mX[i] = x; mY[i] = y;
      mVX[i] = (Math.random() - 0.5) * H * 0.04;
      mVY[i] = -H * (0.05 + 0.07 * Math.random());
      mAge[i] = 0;
      mLife[i] = 0.7 + Math.random() * 0.9;
      mS[i] = 3 + h0 * (0.25 + Math.random() * 0.35);
      mH[i] = heat;
      mOn[i] = 1;
    }

    function stepMotes(dt) {
      for (let i = 0; i < MAXM; i++) {
        if (!mOn[i]) continue;
        mAge[i] += dt;
        if (mAge[i] >= mLife[i]) { mOn[i] = 0; continue; }
        mX[i] += (mVX[i] + Math.sin(clock * 2.3 + i * 1.7) * H * 0.012) * dt;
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
      stepDebris(dt);
      stepMotes(dt);
      shk *= Math.exp(-dt * 9);
    }

    // ── Drawing ──────────────────────────────────────────
    function pill(rx) {
      ctx.beginPath();
      ctx.moveTo(-0.5 + rx, -0.5);
      ctx.lineTo(0.5 - rx, -0.5);
      ctx.ellipse(0.5 - rx, 0, rx, 0.5, 0, -HP, HP);
      ctx.lineTo(-0.5 + rx, 0.5);
      ctx.ellipse(-0.5 + rx, 0, rx, 0.5, 0, HP, HP * 3);
      ctx.closePath();
    }

    // Hot bars, queued for the additive glow pass: cx, cy, L, h, a, tl, tr, alpha.
    const hot = new Float64Array(48 * 8);
    let nHot = 0;

    // One bead bar in a unit-square frame: [-.5,.5]² mapped to length L, height h, angle a.
    function drawBar(cx, cy, L, h, a, tl, tr, rxPx, alpha, pulse) {
      if (L < 1 || h < 0.4) return;
      const ca = Math.cos(a), sa = Math.sin(a);
      ctx.setTransform(dpr * ca * L, dpr * sa * L, -dpr * sa * h, dpr * ca * h, dpr * (cx + shx), dpr * (cy + shy));
      const rx = Math.min(0.5, rxPx / L);
      pill(rx);
      let hmax = 0;
      for (let j = 0; j < 5; j++) { const v = heatAt(lerp(tl, tr, j / 4)); hs[j] = v; if (v > hmax) hmax = v; }
      if (hmax < 0.004) ctx.fillStyle = lut[0];
      else {
        const g = ctx.createLinearGradient(-0.5, 0, 0.5, 0);
        for (let j = 0; j < 5; j++) g.addColorStop(j / 4, lut[(hs[j] * 255) | 0]);
        ctx.fillStyle = g;
      }
      ctx.globalAlpha = alpha;
      ctx.fill();
      const wet = (hs[0] + hs[1] + hs[2] + hs[3] + hs[4]) / 5;
      if (grain && gm) {
        gm.a = 1 / L; gm.d = 1 / h; gm.e = -(cx % 128) / L; gm.f = ((barIdx * 37) % 128) / h; barIdx++;
        grain.setTransform(gm);
        ctx.globalAlpha = alpha * (1 - 0.75 * Math.min(1, wet * 1.5));
        ctx.fillStyle = grain;
        ctx.fill();
        ctx.globalAlpha = alpha;
      }
      ctx.fillStyle = shadeV;
      ctx.fill();
      ctx.fillStyle = shadeH;
      ctx.fill();
      ctx.globalAlpha = alpha * (0.14 + 0.5 * Math.min(1, wet * 1.4));
      ctx.fillStyle = sheen;
      ctx.fillRect(-0.5 + rx * 0.9, -0.37, 1 - rx * 1.5, 0.1);
      if (pulse > 0.01) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = alpha * pulse * 0.38;
        ctx.fillStyle = pulseCss;
        ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
      }
      ctx.globalAlpha = 1;
      if (hmax > 0.05 && nHot < 48) {
        const o = nHot * 8;
        hot[o] = cx; hot[o + 1] = cy; hot[o + 2] = L; hot[o + 3] = h; hot[o + 4] = a; hot[o + 5] = tl; hot[o + 6] = tr; hot[o + 7] = alpha;
        nHot++;
      }
      // Light bookkeeping for the next frame's ambient and floor glow.
      const wgt = hmax * hmax * (L / wallLen);
      heatSumN += wgt;
      heatXN += cx * wgt;
      heatYN += cy * wgt;
      groundHeatN += wgt * Math.exp(-Math.max(0, groundY - cy) / (H * 0.16));
    }
    let heatSumN = 0, heatXN = 0, heatYN = 0, groundHeatN = 0;

    function drawGlowPass() {
      if (!nHot) return;
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      ctx.globalCompositeOperation = 'lighter';
      for (let n = 0; n < nHot; n++) {
        const o = n * 8;
        const cx = hot[o], cy = hot[o + 1], L = hot[o + 2], h = hot[o + 3], a = hot[o + 4], tl = hot[o + 5], tr = hot[o + 6], al = hot[o + 7];
        const ca = Math.cos(a), sa = Math.sin(a);
        const cnt = Math.max(2, Math.ceil(L / (h * 1.4)));
        const gw = (L / cnt) * 2.6 + h * 1.6, gh = h * 3.6;
        for (let j = 0; j < cnt; j++) {
          const f = (j + 0.5) / cnt;
          const ht = heatAt(lerp(tl, tr, f));
          if (ht < 0.14) continue;
          const px = cx + (f - 0.5) * L * ca, py = cy + (f - 0.5) * L * sa;
          ctx.globalAlpha = Math.min(1, ht * ht * ht * 0.3 * al);
          ctx.drawImage(glowA, px - gw / 2, py - gh / 2, gw, gh);
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    function drawLayers(n, alpha) {
      let pulseY = -1e9, pulseA = 0;
      if (mode === DONE) {
        const t = clamp((doneT - 0.35) / 1.05, 0, 1);
        pulseY = lerp(groundY + h0, groundY - NL * h0 - h0, easeInOut3(t));
        pulseA = sstep(0, 0.12, t) * (1 - sstep(0.85, 1, t));
      }
      for (let i = 0; i < n; i++) {
        barGeom(i);
        const L = gxb - gxa;
        const cy = yc[i];
        let pulse = 0;
        if (pulseA > 0) { const d = (cy - pulseY) / (h0 * 1.6); pulse = pulseA * Math.exp(-d * d); }
        drawBar(gxa + L * 0.5 + lean[i], cy + sinkY, L, hp[i], 0, gtl, gtr, h0 * 0.5 * (1 + 1.3 * sq[i]), alpha, pulse);
      }
    }
    let sinkY = 0;

    function tracePath(o, c, dy) {
      ctx.beginPath();
      ctx.moveTo(nX[o], nY[o] + dy);
      if (c === 2) { ctx.lineTo(nX[o + 1], nY[o + 1] + dy); return; }
      for (let i = 1; i < c - 1; i++) {
        const mx = (nX[o + i] + nX[o + i + 1]) * 0.5, my = (nY[o + i] + nY[o + i + 1]) * 0.5;
        ctx.quadraticCurveTo(nX[o + i], nY[o + i] + dy, mx, my + dy);
      }
      ctx.lineTo(nX[o + c - 1], nY[o + c - 1] + dy);
    }

    // Soft layers as shaded strokes: base heat colour, grain, a darker belly, a wet sheen.
    function drawNoodles(alpha) {
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let n = 0; n < nN; n++) {
        const o = n * NPT, c = nC[n], th = nH[n];
        const xa = nX[o], xb = nX[o + c - 1];
        let hmax = 0;
        for (let j = 0; j < 5; j++) { const v = heatAt(lerp(nTL[n], nTR[n], j / 4)); hs[j] = v; if (v > hmax) hmax = v; }
        if (hmax < 0.004 || Math.abs(xb - xa) < 1) ctx.strokeStyle = lut[(hs[2] * 255) | 0];
        else {
          const g = ctx.createLinearGradient(xa, 0, xb, 0);
          for (let j = 0; j < 5; j++) g.addColorStop(j / 4, lut[(hs[j] * 255) | 0]);
          ctx.strokeStyle = g;
        }
        const wet = (hs[0] + hs[1] + hs[2] + hs[3] + hs[4]) / 5;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = th;
        tracePath(o, c, sinkY);
        ctx.stroke();
        if (grain) {
          grain.setTransform(gIdent);
          ctx.globalAlpha = alpha * (1 - 0.75 * Math.min(1, wet * 1.5));
          ctx.strokeStyle = grain;
          ctx.stroke();
        }
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = bellyCss;
        ctx.lineWidth = th * 0.44;
        tracePath(o, c, sinkY + th * 0.26);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,0.16)';
        ctx.lineWidth = th * 0.2;
        tracePath(o, c, sinkY - th * 0.3);
        ctx.stroke();
        ctx.globalAlpha = alpha * (0.12 + 0.45 * Math.min(1, wet * 1.4));
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.lineWidth = Math.max(0.8, th * 0.08);
        tracePath(o, c, sinkY - th * 0.34);
        ctx.stroke();
        ctx.globalAlpha = 1;
        // Light bookkeeping and glow, per point.
        const Ln = nRest[n] * (c - 1);
        const wgt = hmax * hmax * (Ln / wallLen);
        heatSumN += wgt;
        heatXN += (xa + xb) * 0.5 * wgt;
        heatYN += (nY[o] + nY[o + c - 1]) * 0.5 * wgt;
        groundHeatN += wgt * Math.exp(-Math.max(0, groundY - nY[o]) / (H * 0.16));
      }
      ctx.globalCompositeOperation = 'lighter';
      for (let n = 0; n < nN; n++) {
        const o = n * NPT, c = nC[n], th = nH[n];
        const gw = nRest[n] * 2.6 + th * 1.6, gh = th * 3.6;
        for (let i = 0; i < c; i++) {
          const ht = heatAt(lerp(nTL[n], nTR[n], i / (c - 1)));
          if (ht < 0.14) continue;
          ctx.globalAlpha = Math.min(1, ht * ht * ht * 0.26 * alpha);
          ctx.drawImage(glowA, nX[o + i] - gw / 2, nY[o + i] + sinkY - gh / 2, gw, gh);
        }
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }


    function drawDebris(alpha) {
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = bellyCss;
      ctx.beginPath();
      for (let i = 0; i < MAXD; i++) {
        if (!dOn[i]) continue;
        ctx.moveTo(dX[i] + dR[i], dY[i] + sinkY);
        ctx.arc(dX[i], dY[i] + sinkY, dR[i], 0, TAU);
      }
      ctx.fill();
      for (let i = 0; i < MAXD; i++) {
        if (!dOn[i]) continue;
        const ht = heatAt(dT[i]);
        ctx.fillStyle = lut[(ht * 255) | 0];
        ctx.beginPath();
        ctx.arc(dX[i] - dR[i] * 0.12, dY[i] + sinkY - dR[i] * 0.18, dR[i] * 0.78, 0, TAU);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < MAXD; i++) {
        if (!dOn[i]) continue;
        const ht = heatAt(dT[i]);
        if (ht < 0.12) continue;
        const s = dR[i] * 7;
        ctx.globalAlpha = alpha * ht * 0.35;
        ctx.drawImage(glowA, dX[i] - s / 2, dY[i] + sinkY - s / 2, s, s);
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function drawMotes() {
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < MAXM; i++) {
        if (!mOn[i]) continue;
        const f = mAge[i] / mLife[i];
        const a = Math.sin(Math.PI * Math.sqrt(f)) * mH[i] * mH[i] * 0.55;
        if (a < 0.01) continue;
        const s = mS[i] * (1 - f * 0.5);
        ctx.globalAlpha = a;
        ctx.drawImage(glowCore, mX[i] - s / 2, mY[i] - s / 2, s, s);
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function drawRig(x, tipY, beadTop) {
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      // Drag chain riding on the beam; its loop travels at half the carriage speed.
      const yLow = beamY - beamH / 2 - chainT / 2, yUp = yLow - 2 * chainR;
      const xl = (chainA + x) / 2 + chainK;
      ctx.beginPath();
      ctx.moveTo(chainA, yLow);
      ctx.lineTo(xl, yLow);
      ctx.arc(xl, yLow - chainR, chainR, HP, -HP, true);
      ctx.lineTo(x, yUp);
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = chainDark;
      ctx.lineWidth = chainT;
      ctx.stroke();
      ctx.setLineDash(dash);
      ctx.strokeStyle = chainLink;
      ctx.lineWidth = chainT * 0.4;
      ctx.stroke();
      ctx.setLineDash(noDash);

      // Carriage-local x from here.
      ctx.setTransform(dpr, 0, 0, dpr, dpr * (x + shx), dpr * shy);
      const cTop = beamY - carH / 2, cBot = beamY + carH / 2;
      ctx.fillStyle = chainDark;
      ctx.fillRect(-chainT * 0.45, yUp, chainT * 0.9, cTop - yUp + 1);

      // Telescoping rod.
      const bodyTop = tipY - bodyH;
      const reach = Math.max(0, bodyTop - cBot);
      const sl = Math.min(reach, carH * 1.4);
      ctx.fillStyle = sleeveGrad;
      ctx.fillRect(-sw / 2, cBot - 1, sw, sl + 1);
      if (reach > sl) {
        ctx.fillStyle = rodGrad;
        ctx.fillRect(-rw / 2, cBot + sl - 1, rw, reach - sl + 2);
        ctx.fillStyle = chainDark;
        ctx.fillRect(-sw / 2 - 0.5, cBot + sl - 1.5, sw + 1, 2);
      }
      // Nozzle body.
      ctx.beginPath();
      ctx.moveTo(-bw0 / 2, bodyTop);
      ctx.lineTo(bw0 / 2, bodyTop);
      ctx.lineTo(bw0 / 2, bodyTop + bodyH * 0.32);
      ctx.lineTo(bw1 / 2, tipY - 0.5);
      ctx.lineTo(-bw1 / 2, tipY - 0.5);
      ctx.lineTo(-bw0 / 2, bodyTop + bodyH * 0.32);
      ctx.closePath();
      ctx.fillStyle = nozGrad;
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.18)';
      ctx.fillRect(-bw0 / 2, bodyTop, bw0, 1);
      // Material stream, visible when the bead sits below the nozzle.
      if (extrA > 0.03) {
        const gap = beadTop - tipY;
        ctx.globalAlpha = extrA;
        ctx.fillStyle = lut[250];
        ctx.fillRect(-bw1 * 0.32, tipY - 1.5, bw1 * 0.64, Math.max(1.5, gap + 1.5));
        ctx.globalAlpha = 1;
      }
      // Carriage.
      roundRect(ctx, -carW / 2, cTop, carW, carH, carH * 0.3);
      ctx.fillStyle = carGrad;
      ctx.fill();
      ctx.strokeStyle = rgba(cInk, 0.16);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = rgba(cInk, 0.22);
      ctx.fillRect(-carW / 2 + carH * 0.3, cTop + 1, carW - carH * 0.6, 1);
      const stripe = Math.max(1.5, carH * 0.09);
      ctx.fillStyle = accCss;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(-carW / 2 + carH * 0.35, cBot - stripe - carH * 0.14, carW * 0.42, stripe);
      ctx.globalAlpha = 1;

      // Status LED.
      const lx = carW / 2 - carH * 0.36, ly = beamY - carH * 0.1, lr = Math.max(1.6, carH * 0.1);
      let ledA, red = false;
      if (mode === COLLAPSE) { red = true; ledA = 0.5 + 0.5 * Math.sin(clock * 22); }
      else if (mode === PRINT) ledA = 0.55 + 0.45 * Math.sin(clock * 5);
      else if (mode === DONE) ledA = 1;
      else ledA = 0.25;
      ctx.fillStyle = red ? dangerCss : accCss;
      ctx.globalAlpha = 0.35 + 0.65 * ledA;
      ctx.beginPath();
      ctx.arc(lx, ly, lr, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = ledA * 0.7;
      const ls = lr * 9;
      ctx.drawImage(red ? glowD : glowA, lx - ls / 2, ly - ls / 2, ls, ls);
      // Hot tip.
      const ta = 0.12 + 0.88 * extrA;
      const ts = h0 * 3.6 + 8;
      ctx.globalAlpha = ta;
      ctx.drawImage(glowCore, -ts / 2, tipY - ts / 2, ts, ts);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function drawMeter(n, alpha) {
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      const lim = colX + colW * 0.8;
      ctx.lineCap = 'round';
      ctx.globalAlpha = alpha;
      let um = 0;
      for (let i = 0; i < n; i++) {
        const y = yc[i] + sinkY;
        const bw = clamp(hp[i] * 0.36, 1.5, 6);
        if (y + bw * 0.5 > groundY - 1) continue;
        ctx.lineWidth = bw;
        ctx.strokeStyle = trackCss;
        ctx.beginPath();
        ctx.moveTo(colX + bw / 2, y);
        ctx.lineTo(colX + colW - bw / 2, y);
        ctx.stroke();
        const uu = mode === COLLAPSE || (mode === CLEAR && clearFrom === COLLAPSE) ? Math.max(u[i], i <= failF + 1 ? 1.05 : u[i]) : u[i];
        if (uu > um) um = uu;
        const len = Math.min(1.2, uu) * (lim - colX);
        if (len > bw * 0.5) {
          ctx.strokeStyle = mlut[clamp(Math.round((uu / 1.2) * 63), 0, 63)];
          ctx.beginPath();
          ctx.moveTo(colX + bw / 2, y);
          ctx.lineTo(colX + Math.max(bw / 2, len), y);
          ctx.stroke();
        }
      }
      // Limit line: strength of the layer. Flushes red as the stress closes in.
      const danger = sstep(0.82, 1, um);
      const pulse = danger * (0.65 + 0.35 * Math.sin(clock * 12));
      ctx.lineCap = 'butt';
      ctx.lineWidth = 1;
      ctx.setLineDash(limDash);
      ctx.strokeStyle = danger > 0.01 ? rgba(mix(cInk, cDanger, danger), 0.3 + 0.6 * pulse) : inkSoft;
      ctx.beginPath();
      ctx.moveTo(Math.round(lim) + 0.5, groundY - 1);
      ctx.lineTo(Math.round(lim) + 0.5, labelY + 6);
      ctx.stroke();
      ctx.setLineDash(noDash);
      if (danger > 0.01 && pulse > 0.02) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = alpha * pulse * 0.25;
        const gs = colW * 0.7;
        ctx.drawImage(glowD, lim - gs / 2, Math.min(groundY, yc[0] + sinkY) - gs / 2, gs, gs);
        ctx.globalCompositeOperation = 'source-over';
      }
      ctx.globalAlpha = 1;
    }

    function drawBadge(ok, a) {
      if (a < 0.01) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const r = 7.5, x = colX + colW * 0.8, y = labelY - 22;
      ctx.globalAlpha = a;
      ctx.fillStyle = ok ? accCss : dangerCss;
      ctx.beginPath();
      ctx.arc(x, y, r * (0.85 + 0.15 * a), 0, TAU);
      ctx.fill();
      ctx.beginPath();
      if (ok) { ctx.moveTo(x - 3.3, y + 0.2); ctx.lineTo(x - 0.9, y + 2.6); ctx.lineTo(x + 3.4, y - 2.5); }
      else { ctx.moveTo(x - 2.6, y - 2.6); ctx.lineTo(x + 2.6, y + 2.6); ctx.moveTo(x + 2.6, y - 2.6); ctx.lineTo(x - 2.6, y + 2.6); }
      ctx.strokeStyle = bgCss;
      ctx.lineWidth = 1.9;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = a * 0.35;
      ctx.drawImage(ok ? glowA : glowD, x - r * 3, y - r * 3, r * 6, r * 6);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function draw() {
      if (!W) return;
      const rm = reduced();
      shx = rm ? 0 : shk * Math.sin(clock * 71);
      shy = rm ? 0 : shk * Math.cos(clock * 53) * 0.7;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.drawImage(bg, 0, 0);

      const n = standCount();
      const stackTop = computeStack(n);
      let alpha = 1;
      sinkY = 0;
      if (mode === CLEAR) {
        const t = clamp(clearT / clearDur, 0, 1);
        sinkY = easeIn3(t) * (clearTopZ + 1) * h0;
        alpha = 1 - sstep(0.45, 1, t);
      }
      const nozX = trL + nozF * (trR - trL), tipY = groundY - nozZ * h0;

      // Ambient warm light from the hot material (last frame's centroid), and its pool on the slab.
      ctx.setTransform(dpr, 0, 0, dpr, dpr * shx, dpr * shy);
      ctx.globalCompositeOperation = 'lighter';
      if (heatSum > 0.002) {
        const s = W * 0.95;
        ctx.globalAlpha = Math.min(0.2, heatSum * 0.12) * alpha;
        ctx.drawImage(glowA, heatX - s / 2, heatY - s / 2 + sinkY * 0.5, s, s);
      }
      if (groundHeat > 0.002) {
        const gw = wallLen * 1.5, gh = Math.max(24, h0 * 5);
        ctx.globalAlpha = Math.min(0.5, groundHeat * 0.5) * alpha;
        ctx.drawImage(glowA, wallMid - gw / 2, groundY - gh * 0.32, gw, gh);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';

      // Contact shadow grounding the wall.
      if (n > 0) {
        const sw2 = wallLen * 1.2, sh2 = Math.max(10, h0 * 1.6);
        ctx.globalAlpha = 0.55 * alpha;
        ctx.drawImage(shadowSpr, wallMid - sw2 / 2, groundY - sh2 * 0.5, sw2, sh2);
        ctx.globalAlpha = 1;
      }
      heatSumN = heatXN = heatYN = groundHeatN = 0;
      nHot = 0;
      barIdx = 0;
      const clip = mode === CLEAR;
      if (clip) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.beginPath();
        ctx.rect(-10, -10, W + 20, groundY + 10);
        ctx.clip();
      }
      drawLayers(n, alpha);
      if ((mode === COLLAPSE && broke) || (mode === CLEAR && clearPieces)) drawNoodles(alpha);
      drawGlowPass();
      drawDebris(alpha);
      if (clip) ctx.restore();
      if (heatSumN > 0) { heatX = heatXN / heatSumN; heatY = heatYN / heatSumN; }
      heatSum = heatSumN;
      groundHeat = groundHeatN;

      // Height gauge: actual wall height (solid) and the nozzle's nominal height (marker).
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const X = Math.round(xDim) + 0.5;
      const top = clamp(stackTop + sinkY, groundY - NL * h0 * 1.1, groundY);
      if (groundY - top > 1) {
        ctx.globalAlpha = 0.85 * alpha;
        ctx.fillStyle = accCss;
        ctx.fillRect(X - 1, top, 2, groundY - top);
      }
      ctx.globalAlpha = 1;
      const my = clamp(tipY, groundY - NL * h0 * 1.12, groundY);
      ctx.fillStyle = accCss;
      ctx.beginPath();
      ctx.moveTo(X + 2, my);
      ctx.lineTo(X + 7, my - 3.5);
      ctx.lineTo(X + 7, my + 3.5);
      ctx.closePath();
      ctx.fill();

      let beadTop = tipY;
      if (mode === PRINT && nLaid > 0) beadTop = yc[k] - hp[k] * 0.5;
      drawRig(nozX, tipY, beadTop);
      if (!rm) drawMotes();
      drawMeter(n, alpha);
      if (mode === DONE) drawBadge(true, sstep(1.1, 1.5, doneT));
      else if (mode === COLLAPSE) drawBadge(false, sstep(0.15, 0.45, ct));
      else if (mode === CLEAR && clearFrom !== PRINT) drawBadge(clearFrom === DONE, 1 - sstep(0, 0.5, clearT / clearDur));
    }

    // Reduced motion: a composed still. Run the model to a telling moment and draw it.
    function renderStill() {
      if (!W) return;
      now = 0; clock = 0; seed = 41; extrA = 0;
      resetPrint();
      const dt = 1 / 60;
      for (let guard = 0; guard < 6000; guard++) {
        update(dt);
        if (mode === PRINT && k === NL - 1 && q >= 0.5) break;
        if (mode === COLLAPSE && broke && ct - YIELD > 1.4) break;
        if (mode === DONE || mode === CLEAR) break;
      }
      extrA = mode === PRINT ? 1 : 0;
      shk = 0;
      draw();
      draw(); // second pass picks up the ambient light measured in the first
    }

    // ── Loop & lifecycle ────────────────────────────────
    let raf = 0, last = 0, onScreen = false;
    function frame(ts) {
      raf = 0;
      const dt = Math.min(0.05, Math.max(0, (ts - last) / 1000));
      last = ts;
      update(dt);
      draw();
      if (onScreen && !document.hidden && !reduced()) raf = requestAnimationFrame(frame);
    }
    function sync() {
      const want = onScreen && !document.hidden && !reduced() && W > 0;
      if (want && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
      else if (!want && raf) { cancelAnimationFrame(raf); raf = 0; }
    }

    range.addEventListener('input', () => {
      speed = clamp(+range.value || 1, 0.5, 3);
      showSpeed();
      if (reduced()) renderStill();
    });
    cv.addEventListener('click', () => {
      if (reduced()) { renderStill(); return; }
      if (mode !== CLEAR) enterClear(0.55);
      if (!raf) draw();
    });

    const ro = new ResizeObserver(() => {
      if (!layout()) return;
      if (reduced()) { renderStill(); sync(); return; }
      if (!booted) {
        booted = true;
        // Open mid-print, so the first glimpse already shows the glow-to-grey gradient.
        for (let i = 0; i < 230; i++) update(1 / 60);
      } else if (nN > 0 || mode === COLLAPSE) resetPrint();
      draw();
      draw();
      sync();
    });
    ro.observe(el);

    const io = new IntersectionObserver((ents) => {
      for (const e of ents) onScreen = e.isIntersecting;
      sync();
    }, { rootMargin: '60px' });
    io.observe(el);
    document.addEventListener('visibilitychange', sync);

    const onMotion = () => {
      if (reduced()) renderStill();
      else { resetPrint(); draw(); }
      sync();
    };
    if (mq) {
      if (mq.addEventListener) mq.addEventListener('change', onMotion);
      else if (mq.addListener) mq.addListener(onMotion);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (W) { buildBg(); if (!raf) draw(); } });
    }

    showSpeed();
  }

  // With WebGL2 the three.js version (assets/fx/print3d.js) takes over and calls FX2D.print(el)
  // if three.js or a WebGL context fails. If print3d.js never claims a node at all (failed to
  // load), mount the 2D figure after the page has loaded so the card is never blank.
  window.FX2D = window.FX2D || {};
  window.FX2D.print = mountOnce;
  if (document.documentElement.classList.contains('webgl')) {
    const rescue = (stuck) => nodes.forEach((el) => {
      if (!el.dataset.fxMounted && (!el.dataset.fx3d || (stuck && el.dataset.fx3d === 'loading'))) mountOnce(el);
    });
    // Only rescue a card the 3D module never claimed. A claimed card may wait its turn in the
    // shared setup queue for a long time; the 3D module falls back to 2D itself if three.js fails.
    const arm = () => { setTimeout(() => rescue(false), 1500); };
    if (document.readyState === 'complete') arm(); else window.addEventListener('load', arm, { once: true });
  } else {
    nodes.forEach(mountOnce);
  }
})();
