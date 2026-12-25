/* Ultrasonic + vision crack detection. Mounts on every [data-fx="wave"].
   A pulse leaves the transmitter, is blocked by a surface-breaking crack and
   diffracts around its tip to the receiver. The block's wave field and the
   oscilloscope trace come from one model (same wavelet, same path lengths),
   so the arrival time and amplitude on the scope match what you see.
   Plain canvas, no libraries. Mounts itself only when WebGL2 is missing; otherwise it is
   the fallback for assets/fx/wave3d.js, exposed as window.FX2D.wave. */
(function () {
  'use strict';

  var PERIOD = 1.6;      // s between shots
  var PRE = 0.06;        // s of scope trace before each shot
  var SWEEP = 1.25;      // s for the scope beam to cross its window
  var D_MM = 120;        // block depth in mm (illustrative scale)
  var V_MM_US = 4.0;     // P-wave speed in concrete, mm per microsecond
  var DMIN = 5, DMAX = 90, D0 = 38;
  var GAIN_D = 1.3, GAIN_B = 0.42, GAIN_L = 0.1, GAIN_C = 0.45;
  var DIFF_VIS = 1.45;   // display-only lift of the diffracted wave; the scope keeps true ratios
  var FONT = '600 12px Archivo, sans-serif';
  var DASH_BOX = [4, 3], DASH_RAY = [2, 4], NO_DASH = [];
  var TAU = Math.PI * 2;
  var uid = 0;
  var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function sstep(s) { var t = (s + 1) * 0.5; if (t <= 0) return 0; if (t >= 1) return 1; return t * t * (3 - 2 * t); }
  function smooth01(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function parseColor(str, fb) {
    str = (str || '').trim();
    if (str.charAt(0) === '#') {
      var h = str.slice(1);
      if (h.length === 3 || h.length === 4) h = h.split('').map(function (c) { return c + c; }).join('');
      if (h.length >= 6) {
        var n = parseInt(h.slice(0, 6), 16);
        if (!isNaN(n)) return [n >> 16 & 255, n >> 8 & 255, n & 255];
      }
    }
    var m = str.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      var p = m[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && !isNaN(p[0])) return [p[0], p[1], p[2]];
    }
    return fb;
  }
  function css(c, a) { return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + (a == null ? 1 : a) + ')'; }
  function mul(c, s) { return [c[0] * s, c[1] * s, c[2] * s]; }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function rr(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  // Deterministic wander of the crack path (z in unscaled px of depth).
  function crackNoise(z) { return Math.sin(z * 0.23 + 1.3) * 0.62 + Math.sin(z * 0.61 + 4.1) * 0.33 + Math.sin(z * 1.47 + 0.7) * 0.17; }

  function mount(el) {
    if (el.__fxWave) return;
    el.__fxWave = true;
    var id = 'fx-wave-' + (++uid);

    // ── DOM ───────────────────────────────────────────────
    var canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'slider');
    canvas.setAttribute('aria-label', 'Crack position between the transducers');
    canvas.setAttribute('aria-valuemin', '0');
    canvas.setAttribute('aria-valuemax', '100');
    canvas.setAttribute('aria-valuenow', '50');
    canvas.style.outline = 'none';
    el.appendChild(canvas);
    var ctx = canvas.getContext('2d');

    var hint = document.createElement('div');
    hint.className = 'fx-hint';
    el.appendChild(hint);

    var ui = document.createElement('div');
    ui.className = 'fx-ui';
    var label = document.createElement('label');
    label.className = 'fx-label';
    label.htmlFor = id + '-depth';
    label.textContent = 'Crack depth';
    var range = document.createElement('input');
    range.type = 'range';
    range.className = 'fx-range';
    range.id = id + '-depth';
    range.min = String(DMIN); range.max = String(DMAX); range.step = '1'; range.value = String(D0);
    range.setAttribute('aria-label', 'Crack depth');
    range.setAttribute('aria-valuetext', D0 + ' millimetres');
    var readout = document.createElement('span');
    readout.className = 'fx-readout';
    readout.id = id + '-mm';
    readout.textContent = D0 + ' mm';
    ui.appendChild(label); ui.appendChild(range); ui.appendChild(readout);
    el.appendChild(ui);

    // ── State ─────────────────────────────────────────────
    var W = 0, H = 0, dpr = 1, k = 1;
    var col = {};
    var o = null;                         // layout numbers
    var bg = document.createElement('canvas'), bgx = bg.getContext('2d');
    var field = document.createElement('canvas'), fctx = field.getContext('2d');
    var glow = null, glowSoft = null;     // pre-rendered light sprites
    var img = null, pix = null, N = 0;
    var cellX, cellY, rT, rB, rL, spT, spB, spL, rP, rC, aD, aP, aB, aL, aC;
    var SPL = null, SPN = 0;              // spreading/attenuation lookup, step 0.5 px
    var WL = null, wMin = 0, wSpan = 1, wInv = 1;  // wavelet lookup over u = R - r
    var CL = new Uint32Array(1024);       // field value -> packed RGBA
    var trace = null, nS = 0;
    var CK = null, CWd = null, CY = null; // crack polyline scratch
    var camBody = null, camLens = null;   // gradients in camera space

    var posF = 0.5, posT = 0.5;           // crack position as a fraction of its travel
    var dep = D0, depT = D0;              // crack depth, mm
    var gx = -1e9, gd = -1e9;             // geometry last used for the field
    var G = { xc: 0, dpx: 0, tipY: 0, a: 1, rTip: 1, rTR: 1, thTip: 0, ux: 1, uy: 0, A1: 0.5, Kd: 0,
              t1: 0, t1s: '', wMouth: 2, boxHW: 10, still: 0.5, tipStr: 1 };
    var SA = new Float32Array(5), SD = new Float32Array(5);
    var clock = 0.35, tNow = 0;
    var running = false, raf = 0, lastTs = 0, inView = false, oneShot = 0;
    var reduced = !!(mq && mq.matches);
    var dragging = false, dragOff = 0, hover = false, touched = false, focused = false;
    var box = { x: 0, y0: 0, y1: 0, hw: 0, init: false };
    var camAng = 0.8, conf = 0.9, confJ = 0, confShown = -1, confStr = '', tagW = 0;
    var jitT = 0, jx = 0, jw = 0;

    // ── Theme ─────────────────────────────────────────────
    function readTheme() {
      var cs = getComputedStyle(el);
      col.accent = parseColor(cs.getPropertyValue('--fx-accent'), [46, 230, 214]);
      col.bg = parseColor(cs.getPropertyValue('--fx-bg'), [12, 28, 44]);
      col.ink = parseColor(cs.getPropertyValue('--fx-ink'), [238, 243, 247]);
      col.muted = parseColor(cs.getPropertyValue('--fx-muted'), [143, 164, 182]);
      col.line = cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)';
      col.concrete = parseColor(cs.getPropertyValue('--fx-concrete'), [207, 200, 187]);
      col.neg = [116, 100, 255];
      col.aS = css(col.accent);
      col.hotS = css(mix(col.accent, [255, 255, 255], 0.6));
      col.inkS = css(col.ink);
      col.mutedS = css(col.muted);
      col.negS = css(col.neg);
      col.lipS = css(col.concrete);
      col.tagInk = css(mix(col.bg, [0, 0, 0], 0.35));
    }

    function makeGlow(c, n, core) {
      var cv = document.createElement('canvas');
      cv.width = cv.height = n;
      var g = cv.getContext('2d');
      var gr = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
      if (core) {
        gr.addColorStop(0, 'rgba(255,255,255,1)');
        gr.addColorStop(0.1, css(mix(c, [255, 255, 255], 0.55), 0.9));
        gr.addColorStop(0.3, css(c, 0.42));
        gr.addColorStop(0.62, css(c, 0.1));
      } else {
        gr.addColorStop(0, css(c, 0.5));
        gr.addColorStop(0.4, css(c, 0.18));
      }
      gr.addColorStop(1, css(c, 0));
      g.fillStyle = gr;
      g.fillRect(0, 0, n, n);
      return cv;
    }

    function buildCLUT() {
      var A = col.accent, Ng = col.neg;
      for (var i = 0; i < 1024; i++) {
        var f = (i - 512) / 512 * 1.5, r = 0, g = 0, b = 0;
        if (f > 0) {
          var t = Math.min(1, f / 1.05), I = Math.pow(t, 0.64) * 0.9;
          var hot = clamp((f - 0.55) / 0.6, 0, 1); hot *= hot;
          r = A[0] * I + 255 * hot * 0.55; g = A[1] * I + 255 * hot * 0.3; b = A[2] * I + 255 * hot * 0.35;
        } else if (f < 0) {
          var t2 = Math.min(1, -f / 1.05), I2 = Math.pow(t2, 0.8) * 0.85;
          r = Ng[0] * I2; g = Ng[1] * I2; b = Ng[2] * I2;
        }
        CL[i] = ((255 << 24) | (clamp(b, 0, 255) << 16) | (clamp(g, 0, 255) << 8) | clamp(r, 0, 255)) >>> 0;
      }
    }

    function sp(r) { return 1 / Math.sqrt(1 + r / o.r0) * Math.exp(-r / o.ra); }

    // ── Layout ────────────────────────────────────────────
    function layout() {
      var w = el.clientWidth, h = el.clientHeight;
      if (w < 60 || h < 45) return false;
      W = w; H = h;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      readTheme();
      k = clamp(W / 640, 0.62, 1.15);

      var pad = clamp(W * 0.035, 12, 22);
      var sxN = W * 0.42;
      hint.textContent = 'Drag the crack, change its depth';
      if (hint.offsetWidth + 28 > sxN) hint.textContent = 'Drag the crack';
      var hintR = 14 + hint.offsetWidth, hintB = 12 + hint.offsetHeight;

      o = {};
      o.s0x = Math.round(Math.max(sxN, hintR + 14)); o.s1x = Math.round(W - pad);
      var narrow = W < 440;
      o.s0y = Math.round(Math.max(10, pad * 0.75)); o.s1y = Math.round(o.s0y + H * 0.28 + (narrow ? 6 : 0));
      o.hh = Math.round(clamp(W * 0.032, 13, 24)); o.hw = Math.round(clamp(W * 0.052, 20, 38));
      o.yT = Math.round(o.s1y + o.hh + (narrow ? 13 : clamp(H * 0.075, 16, 44)));
      o.yB = Math.round(H - 52 - clamp(H * 0.03, 8, 18));
      o.x0 = Math.round(pad); o.x1 = Math.round(W - pad);
      o.bw = o.x1 - o.x0; o.bh = o.yB - o.yT;
      o.xT = o.x0 + 0.15 * o.bw; o.xR = o.x1 - 0.15 * o.bw;
      o.cMin = o.xT + o.hw * 0.5 + 12 * k; o.cMax = o.xR - o.hw * 0.5 - 12 * k;
      o.s = o.bh / D_MM;                 // px per mm
      o.L0 = o.xR - o.xT;
      o.px0 = o.s0x + 12; o.px1 = o.s1x - 12;
      o.head = narrow ? 15 : 17;
      o.py0 = o.s0y + o.head + (narrow ? 5 : 6); o.py1 = o.s1y - (narrow ? 6 : 8);
      o.yc = (o.py0 + o.py1) / 2 + 1; o.amp = (o.py1 - o.py0) * 0.42;
      o.camX = o.x0 + (o.s0x - o.x0) * 0.5;
      o.camY = clamp((hintB + 10 + o.yT - o.hh - 30 * k) / 2, hintB + 16 * k, o.yT - o.hh - 20 * k);
      o.portX = clamp(o.xR, o.s0x + 18, o.s1x - 18);

      // Wave scales
      o.lam = clamp(o.bw * 0.042, 12, 30);
      o.soft = 0.3 * o.lam;
      o.r0 = 0.08 * o.bw; o.ra = 1.4 * o.bw;
      o.Lecho = 2 * Math.sqrt(o.L0 * o.L0 / 4 + o.bh * o.bh);
      var dmx = DMAX * o.s, amin = o.cMin - o.xT;
      var LdMax = Math.sqrt(amin * amin + dmx * dmx) + Math.sqrt((o.L0 - amin) * (o.L0 - amin) + dmx * dmx);
      o.Lwin = 1.12 * Math.max(o.Lecho, LdMax);
      o.v = o.Lwin / SWEEP;              // px per animation second
      o.tWin = o.Lwin / o.s / V_MM_US;   // µs across the scope window

      // Lookup tables
      var maxD = 2 * o.bw + 2 * o.bh + 16;
      SPN = Math.ceil(maxD * 2) + 2;
      SPL = new Float32Array(SPN);
      for (var i = 0; i < SPN; i++) SPL[i] = sp(i * 0.5);
      wMin = -0.9 * o.lam; wSpan = 4.3 * o.lam;
      var nW = 512; wInv = (nW - 1) / wSpan; WL = new Float32Array(nW);
      for (i = 0; i < nW; i++) {
        var u = wMin + i / wInv;
        var env = u < 0 ? Math.exp(-Math.pow(u / (0.24 * o.lam), 2)) : Math.exp(-Math.pow(u / (0.78 * o.lam), 2));
        WL[i] = Math.cos(TAU * u / o.lam) * env;
      }
      buildCLUT();

      // Field grid
      var cell = Math.max(2, o.lam / 7.5);
      var gw = Math.max(8, Math.round(o.bw / cell)), gh = Math.max(4, Math.round(o.bh / cell));
      var tooMany = gw * gh / 20000;
      if (tooMany > 1) { var sh = Math.sqrt(tooMany); gw = Math.round(gw / sh); gh = Math.round(gh / sh); }
      o.gw = gw; o.gh = gh; N = gw * gh;
      field.width = gw; field.height = gh;
      img = fctx.createImageData(gw, gh);
      pix = new Uint32Array(img.data.buffer);
      cellX = new Float32Array(N); cellY = new Float32Array(N);
      rT = new Float32Array(N); rB = new Float32Array(N); rL = new Float32Array(N);
      spT = new Float32Array(N); spB = new Float32Array(N); spL = new Float32Array(N);
      rP = new Float32Array(N); rC = new Float32Array(N);
      aD = new Float32Array(N); aP = new Float32Array(N); aB = new Float32Array(N); aL = new Float32Array(N); aC = new Float32Array(N);
      var Mby = 2 * o.yB - o.yT, LxM = 2 * o.x0 - o.xT;
      for (var j = 0; j < gh; j++) {
        for (i = 0; i < gw; i++) {
          var q = j * gw + i;
          var x = o.x0 + (i + 0.5) * o.bw / gw, y = o.yT + (j + 0.5) * o.bh / gh;
          cellX[q] = x; cellY[q] = y;
          rT[q] = Math.hypot(x - o.xT, y - o.yT);
          rB[q] = Math.hypot(x - o.xT, y - Mby);
          rL[q] = Math.hypot(x - LxM, y - o.yT);
          spT[q] = sp(rT[q]); spB[q] = sp(rB[q]); spL[q] = sp(rL[q]);
        }
      }

      // Scope samples (about one per CSS px)
      nS = Math.round(clamp(o.px1 - o.px0, 60, 520));
      trace = new Float32Array(nS);
      o.ghost = new Float32Array(nS);
      var gA = GAIN_D * sp(o.L0), norm = 1 / gA;
      for (i = 0; i < nS; i++) {
        var R = o.v * (-PRE + (SWEEP + PRE) * i / (nS - 1));
        var val = 0, uu = R - o.L0 - wMin;
        if (uu > 0 && uu < wSpan) val += gA * WL[(uu * wInv) | 0];
        uu = R - wMin;
        if (uu > 0 && uu < wSpan) val += 0.2 * gA * WL[(uu * wInv) | 0];
        o.ghost[i] = clamp(o.yc - val * norm * o.amp, o.py0 - 3, o.py1 + 3);
      }

      // Crack scratch
      o.cstep = 3 * k;
      var nC = Math.ceil(dmx / o.cstep) + 4;
      CK = new Float32Array(nC); CWd = new Float32Array(nC); CY = new Float32Array(nC);

      glow = makeGlow(col.accent, 128, true);
      glowSoft = makeGlow(col.accent, 64, false);

      // Camera gradients (camera-local coordinates)
      camBody = ctx.createLinearGradient(0, -8, 0, 8);
      camBody.addColorStop(0, '#41566a'); camBody.addColorStop(0.5, '#253545'); camBody.addColorStop(1, '#16212c');
      camLens = ctx.createRadialGradient(13.6, -1.2, 0.3, 13, 0, 5);
      camLens.addColorStop(0, css(mix(col.accent, [255, 255, 255], 0.5)));
      camLens.addColorStop(0.35, css(col.accent, 0.9));
      camLens.addColorStop(1, '#06121b');

      drawBG();
      gx = gd = -1e9;
      box.init = false;
      return true;
    }

    // ── Static layer ──────────────────────────────────────
    function drawBG() {
      bg.width = canvas.width; bg.height = canvas.height;
      var g = bgx, A = col.accent, C = col.concrete;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      g.fillStyle = css(col.bg); g.fillRect(0, 0, W, H);
      var rg = g.createRadialGradient(W * 0.74, H * 0.1, 0, W * 0.74, H * 0.1, W * 0.8);
      rg.addColorStop(0, css(A, 0.11)); rg.addColorStop(1, css(A, 0));
      g.fillStyle = rg; g.fillRect(0, 0, W, H);
      rg = g.createRadialGradient(W * 0.12, H, 0, W * 0.12, H, W * 0.75);
      rg.addColorStop(0, css(col.neg, 0.12)); rg.addColorStop(1, css(col.neg, 0));
      g.fillStyle = rg; g.fillRect(0, 0, W, H);

      // Faint bench grid fading toward the block
      var gs = Math.round(26 * k);
      var lg = g.createLinearGradient(0, 0, 0, o.yT);
      lg.addColorStop(0, css(col.ink, 0.05)); lg.addColorStop(1, css(col.ink, 0));
      g.strokeStyle = lg; g.lineWidth = 1; g.beginPath();
      for (var x = (W % gs) / 2; x < W; x += gs) { g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, o.yT); }
      for (var y = gs / 2; y < o.yT; y += gs) { g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); }
      g.stroke();

      // Block body with soft drop shadow
      var x0 = o.x0, yT = o.yT, bw = o.bw, bh = o.bh, yB = o.yB;
      g.save();
      g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = 30 * k * dpr; g.shadowOffsetY = 14 * k * dpr;
      rr(g, x0, yT, bw, bh, 4); g.fillStyle = css(mul(C, 0.36)); g.fill();
      g.restore();
      g.save();
      rr(g, x0, yT, bw, bh, 4); g.clip();
      lg = g.createLinearGradient(0, yT, 0, yB);
      lg.addColorStop(0, css(mul(C, 0.47))); lg.addColorStop(1, css(mul(C, 0.32)));
      g.fillStyle = lg; g.fillRect(x0, yT, bw, bh);
      var rnd = mulberry32(73021), i, n, pts = [];
      // aggregate: many small stones plus a few large ones
      function stone(cx, cy, sz, ex, tone, warm, alpha) {
        var nv = 6 + (rnd() * 3 | 0), rot = rnd() * TAU, v;
        pts.length = 0;
        for (v = 0; v < nv; v++) {
          var an = rot + v / nv * TAU, rad = sz * (0.62 + rnd() * 0.38);
          pts.push(cx + Math.cos(an) * rad * ex, cy + Math.sin(an) * rad);
        }
        function poly(dx, dy) { g.beginPath(); g.moveTo(pts[0] + dx, pts[1] + dy); for (var p = 2; p < pts.length; p += 2) g.lineTo(pts[p] + dx, pts[p + 1] + dy); g.closePath(); }
        if (sz > 2.4 * k) { poly(-0.6, -0.7); g.fillStyle = css(mul(C, tone + 0.1), alpha * 0.5); g.fill(); }
        poly(0, 0);
        g.fillStyle = css([C[0] * tone * (0.95 + warm * 0.12), C[1] * tone, C[2] * tone * (1.05 - warm * 0.16)], alpha);
        g.fill();
      }
      n = Math.round(bw * bh / (95 * k * k));
      for (i = 0; i < n; i++) stone(x0 + rnd() * bw, yT + rnd() * bh, (1 + Math.pow(rnd(), 2.4) * 4.6) * k, 1, 0.3 + rnd() * 0.22, rnd(), 0.35 + rnd() * 0.35);
      n = Math.round(bw * bh / (3400 * k * k));
      for (i = 0; i < n; i++) stone(x0 + rnd() * bw, yT + rnd() * bh, (3.6 + rnd() * 4.2) * k, 1 + rnd() * 0.6, 0.31 + rnd() * 0.18, rnd(), 0.45 + rnd() * 0.25);
      // sand
      n = Math.round(bw * bh / 26);
      g.beginPath();
      for (i = 0; i < n * 0.5; i++) g.rect(x0 + rnd() * bw, yT + rnd() * bh, 0.9, 0.9);
      g.fillStyle = css(mul(C, 0.8), 0.22); g.fill();
      g.beginPath();
      for (i = 0; i < n * 0.6; i++) g.rect(x0 + rnd() * bw, yT + rnd() * bh, 0.9, 0.9);
      g.fillStyle = 'rgba(0,0,0,0.22)'; g.fill();
      // air voids
      n = Math.round(bw * bh / 2400);
      for (i = 0; i < n; i++) {
        var vx = x0 + rnd() * bw, vy = yT + 3 + rnd() * (bh - 3), vr = (0.6 + rnd() * 1.5) * k;
        g.beginPath(); g.arc(vx, vy, vr, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.5)'; g.fill();
        g.beginPath(); g.arc(vx, vy, vr, 0.2, Math.PI - 0.2); g.strokeStyle = css(C, 0.22); g.lineWidth = 0.6; g.stroke();
      }
      // edge vignette and top sheen
      lg = g.createLinearGradient(x0, 0, x0 + bw, 0);
      lg.addColorStop(0, 'rgba(0,0,0,0.28)'); lg.addColorStop(0.06, 'rgba(0,0,0,0)');
      lg.addColorStop(0.94, 'rgba(0,0,0,0)'); lg.addColorStop(1, 'rgba(0,0,0,0.3)');
      g.fillStyle = lg; g.fillRect(x0, yT, bw, bh);
      lg = g.createLinearGradient(0, yT, 0, yT + 16 * k);
      lg.addColorStop(0, css(C, 0.2)); lg.addColorStop(1, css(C, 0));
      g.fillStyle = lg; g.fillRect(x0, yT, bw, 16 * k);
      lg = g.createLinearGradient(0, yB - 18 * k, 0, yB);
      lg.addColorStop(0, 'rgba(0,0,0,0)'); lg.addColorStop(1, 'rgba(0,0,0,0.3)');
      g.fillStyle = lg; g.fillRect(x0, yB - 18 * k, bw, 18 * k);
      g.restore();
      // crisp edges
      g.fillStyle = css(C, 0.95); g.fillRect(x0 + 2, yT, bw - 4, 1.5);
      g.fillStyle = css(C, 0.16); g.fillRect(x0, yT + 3, 1, bh - 6); g.fillRect(x0 + bw - 1, yT + 3, 1, bh - 6);
      g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(x0 + 3, yB - 1, bw - 6, 1);

      // Oscilloscope glass
      var s0x = o.s0x, s0y = o.s0y, sw = o.s1x - o.s0x, sh = o.s1y - o.s0y;
      g.save();
      g.shadowColor = 'rgba(0,0,0,0.55)'; g.shadowBlur = 24 * dpr; g.shadowOffsetY = 8 * dpr;
      rr(g, s0x, s0y, sw, sh, 12); g.fillStyle = 'rgba(5,12,20,0.94)'; g.fill();
      g.restore();
      g.save();
      rr(g, s0x, s0y, sw, sh, 12); g.clip();
      lg = g.createLinearGradient(0, s0y, 0, o.s1y);
      lg.addColorStop(0, 'rgba(34,58,80,0.5)'); lg.addColorStop(1, 'rgba(8,18,28,0.1)');
      g.fillStyle = lg; g.fillRect(s0x, s0y, sw, sh);
      rg = g.createRadialGradient(o.px0 + (o.px1 - o.px0) * 0.55, o.yc, 0, o.px0 + (o.px1 - o.px0) * 0.55, o.yc, sw * 0.6);
      rg.addColorStop(0, css(A, 0.07)); rg.addColorStop(1, css(A, 0));
      g.fillStyle = rg; g.fillRect(s0x, s0y, sw, sh);
      lg = g.createLinearGradient(s0x, s0y, s0x + sw * 0.5, s0y + sh);
      lg.addColorStop(0, 'rgba(255,255,255,0.05)'); lg.addColorStop(0.5, 'rgba(255,255,255,0)');
      g.fillStyle = lg; g.fillRect(s0x, s0y, sw, sh);
      // graticule
      var pw = o.px1 - o.px0, ph = o.py1 - o.py0, c;
      g.lineWidth = 1; g.strokeStyle = 'rgba(255,255,255,0.055)'; g.beginPath();
      for (c = 0; c <= 10; c++) { x = Math.round(o.px0 + pw * c / 10) + 0.5; g.moveTo(x, o.py0); g.lineTo(x, o.py1); }
      for (c = 0; c <= 4; c++) { y = Math.round(o.py0 + ph * c / 4) + 0.5; g.moveTo(o.px0, y); g.lineTo(o.px1, y); }
      g.stroke();
      g.strokeStyle = col.line; g.beginPath();
      y = Math.round(o.yc) + 0.5; g.moveTo(o.px0, y); g.lineTo(o.px1, y);
      for (c = 0; c <= 50; c++) { x = Math.round(o.px0 + pw * c / 50) + 0.5; g.moveTo(x, y - 2); g.lineTo(x, y + 2); }
      g.stroke();
      // ghost: the same receiver with no crack
      g.beginPath();
      var dxs = pw / (nS - 1);
      for (i = 0; i < nS; i++) { if (i) g.lineTo(o.px0 + i * dxs, o.ghost[i]); else g.moveTo(o.px0, o.ghost[0]); }
      g.strokeStyle = css(col.muted, 0.34); g.lineWidth = 1; g.lineJoin = 'round'; g.stroke();
      g.restore();
      rr(g, s0x + 0.5, s0y + 0.5, sw - 1, sh - 1, 11.5); g.strokeStyle = 'rgba(255,255,255,0.1)'; g.lineWidth = 1; g.stroke();
      g.beginPath(); g.moveTo(s0x + 14, s0y + 1); g.lineTo(s0x + sw - 14, s0y + 1); g.strokeStyle = 'rgba(255,255,255,0.12)'; g.stroke();
      // label the ghost when there is room in the header
      if (pw > 230) {
        var gi = 0, gy = 1e9;
        for (i = 0; i < nS; i++) if (o.ghost[i] < gy) { gy = o.ghost[i]; gi = i; }
        g.font = FONT; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
        g.fillStyle = css(col.muted, 0.85);
        g.fillText('no crack', o.px0 + gi * dxs, o.s0y + o.head);
      }

      // Cables (under the housings)
      var hy = yT - o.hh;
      function cable(x0c, y0c, c1x, c1y, c2x, c2y, x1c, y1c) {
        g.beginPath(); g.moveTo(x0c, y0c); g.bezierCurveTo(c1x, c1y, c2x, c2y, x1c, y1c);
        g.lineCap = 'round'; g.strokeStyle = '#08111a'; g.lineWidth = 3.4 * k + 0.6; g.stroke();
        g.strokeStyle = 'rgba(160,190,210,0.18)'; g.lineWidth = 1; g.stroke();
      }
      cable(o.xT, hy - 3, o.xT, hy - 30 * k, o.xT - 46 * k, hy - 38 * k, -10, hy - 32 * k);
      var gap = hy - 3 - o.s1y;
      cable(o.xR, hy - 3, o.xR, hy - 3 - gap * 0.55, o.portX, o.s1y + gap * 0.5, o.portX, o.s1y + 3);
      // BNC port on the scope
      rr(g, o.portX - 6 * k, o.s1y - 1, 12 * k, 5 * k, 1.5);
      g.fillStyle = '#7f8c97'; g.fill();

      // Transducer housings
      function housing(x, tag) {
        var hw = o.hw, hh = o.hh, hx = x - hw / 2;
        var mg = g.createLinearGradient(hx, 0, hx + hw, 0);
        mg.addColorStop(0, '#46515b'); mg.addColorStop(0.16, '#a9b5bf'); mg.addColorStop(0.34, '#eef2f5');
        mg.addColorStop(0.56, '#8c98a2'); mg.addColorStop(0.86, '#59656f'); mg.addColorStop(1, '#3a434b');
        // connector
        rr(g, x - hw * 0.15, hy - 4 * k, hw * 0.3, 5 * k, 1.5); g.fillStyle = mg; g.fill();
        rr(g, hx, hy, hw, hh - 1, 3.5); g.fillStyle = mg; g.fill();
        var vg = g.createLinearGradient(0, hy, 0, yT);
        vg.addColorStop(0, 'rgba(255,255,255,0.28)'); vg.addColorStop(0.3, 'rgba(255,255,255,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.3)');
        g.fillStyle = vg; g.fill();
        g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 0.8; g.stroke();
        g.fillStyle = '#161e25'; g.fillRect(hx + 1.5, yT - 3.5, hw - 3, 2.6);   // wear plate
        g.fillStyle = css(A, 0.75); g.fillRect(hx + 2, yT - 1, hw - 4, 1);      // couplant
        if (hw >= 30) {
          g.font = FONT; g.textAlign = 'center'; g.textBaseline = 'middle';
          g.fillStyle = 'rgba(16,24,32,0.78)';
          g.fillText(tag, x - hw * 0.08, hy + (hh - 4) / 2 + 0.5);
        }
      }
      housing(o.xT, 'TX');
      housing(o.xR, 'RX');
    }

    // ── Geometry-dependent field terms ────────────────────
    function updateGeom() {
      var xc = o.cMin + (o.cMax - o.cMin) * posF, dpx = dep * o.s;
      gx = xc; gd = dpx;
      var xT = o.xT, yT = o.yT, yB = o.yB, x0 = o.x0, xR = o.xR, w = o.soft;
      var tipY = yT + dpx, a = xc - xT;
      var rTip = Math.sqrt(a * a + dpx * dpx), ux = a / rTip, uy = dpx / rTip;
      var dxR = xR - xc, dyR = yT - tipY, rTR = Math.sqrt(dxR * dxR + dyR * dyR);
      var vdR = sstep((yT + 0.5 * a / (xR - xT) - tipY) / w), gR = 0.22 + 0.78 * (1 - vdR);
      // Received amplitude relative to an intact block: longer path, weaker diffraction.
      var A1 = 0.7 * Math.pow(o.L0 / (rTip + rTR), 2) * (1 - 0.55 * dep / D_MM);
      var Kd = A1 * GAIN_D * sp(o.L0) / (sp(rTR) * gR);
      var McX = 2 * xc - xT, Mby = 2 * yB - yT, LxM = 2 * x0 - xT, spMax = SPN - 1;
      for (var q = 0; q < N; q++) {
        var x = cellX[q], y = cellY[q], vis;
        // direct, with the crack's shadow
        vis = 1;
        if (x > xc) vis = sstep((yT + (y - yT) * a / (x - xT) - tipY) / w);
        aD[q] = GAIN_D * spT[q] * vis;
        // tip diffraction: a new source at the tip that fills the shadow zone
        var dx = x - xc, dy = y - tipY, r = Math.sqrt(dx * dx + dy * dy);
        rP[q] = r;
        var si = (r * 2) | 0;
        var ap = Kd * DIFF_VIS * SPL[si > spMax ? spMax : si] * (0.22 + 0.78 * (1 - vis));
        aP[q] = ap > 1.3 ? 1.3 : ap;
        // back-wall echo (inverted at the free surface), either leg can be blocked
        vis = 1;
        var tq = (yT - yB) / (y - Mby), qx = xT + tq * (x - xT);
        if (qx > xc) vis *= sstep((yT + (yB - yT) * a / (qx - xT) - tipY) / w);
        if ((qx - xc) * (x - xc) < 0) vis *= sstep((yB + (y - yB) * (xc - qx) / (x - qx) - tipY) / w);
        aB[q] = -GAIN_B * spB[q] * vis;
        // left side wall echo
        vis = 1;
        if (x > xc) vis = sstep((yT + (y - yT) * (xc - LxM) / (x - LxM) - tipY) / w);
        aL[q] = -GAIN_L * spL[q] * vis;
        // reflection off the near crack face
        if (x < xc) {
          var dxm = x - McX, dym = y - yT, rc = Math.sqrt(dxm * dxm + dym * dym);
          rC[q] = rc;
          var ycc = yT + (y - yT) * (McX - xc) / (McX - x);
          si = (rc * 2) | 0;
          aC[q] = -GAIN_C * SPL[si > spMax ? spMax : si] * sstep((tipY - ycc) / w);
        } else { rC[q] = 1e6; aC[q] = 0; }
      }

      G.xc = xc; G.dpx = dpx; G.tipY = tipY; G.a = a; G.rTip = rTip; G.rTR = rTR;
      G.ux = ux; G.uy = uy; G.thTip = Math.atan2(dpx, a); G.A1 = A1; G.Kd = Kd;
      G.t1 = (rTip + rTR) / o.s / V_MM_US;
      G.t1s = G.t1.toFixed(1) + ' µs';
      G.wMouth = clamp((1.1 + dep * 0.05) * k, 1.6, 6.5);
      G.boxHW = Math.max(10 * k, G.wMouth * 0.5 + 1.6 * k + 7 * k);
      G.still = (rTip + 0.55 * rTR) / o.v;
      G.tipStr = 0.55 + 0.45 * (1 - dep / DMAX);

      // The receiver sees exactly what the field has at its location.
      var yr = yT + 0.5;
      SD[0] = o.L0; SA[0] = GAIN_D * sp(o.L0) * sstep((yT + (yr - yT) * a / (xR - xT) - tipY) / w);
      SD[1] = rTip + rTR; SA[1] = A1 * GAIN_D * sp(o.L0);
      var vb = 1, tqR = (yT - yB) / (yr - Mby), qxR = xT + tqR * (xR - xT);
      if (qxR > xc) vb *= sstep((yT + (yB - yT) * a / (qxR - xT) - tipY) / w);
      if ((qxR - xc) * (xR - xc) < 0) vb *= sstep((yB + (yr - yB) * (xc - qxR) / (xR - qxR) - tipY) / w);
      SD[2] = Math.hypot(o.L0, 2 * yB - yT - yr); SA[2] = -GAIN_B * sp(SD[2]) * vb;
      SD[3] = Math.hypot(xR - LxM, yr - yT);
      SA[3] = -GAIN_L * sp(SD[3]) * sstep((yT + (yr - yT) * (xc - LxM) / (xR - LxM) - tipY) / w);
      SD[4] = 0; SA[4] = 0.2 * GAIN_D * sp(o.L0);   // transmitter crosstalk at t = 0
      var norm = 1 / (GAIN_D * sp(o.L0));
      for (var i = 0; i < nS; i++) {
        var R = o.v * (-PRE + (SWEEP + PRE) * i / (nS - 1)), val = 0;
        for (var s = 0; s < 5; s++) {
          var u = R - SD[s] - wMin;
          if (u > 0 && u < wSpan) val += SA[s] * WL[(u * wInv) | 0];
        }
        trace[i] = clamp(o.yc - val * norm * o.amp, o.py0 - 3, o.py1 + 3);
      }
      canvas.setAttribute('aria-valuenow', String(Math.round(posF * 100)));
    }

    function computeField(age, fade) {
      var R = o.v * age, R2 = R - G.rTip, wm = wMin, span = wSpan, inv = wInv, lut = WL;
      var sc = fade * 512 / 1.5;
      for (var q = 0; q < N; q++) {
        var f = 0, u;
        u = R - rT[q] - wm; if (u > 0 && u < span) f += aD[q] * lut[(u * inv) | 0];
        u = R2 - rP[q] - wm; if (u > 0 && u < span) f += aP[q] * lut[(u * inv) | 0];
        u = R - rB[q] - wm; if (u > 0 && u < span) f += aB[q] * lut[(u * inv) | 0];
        u = R - rL[q] - wm; if (u > 0 && u < span) f += aL[q] * lut[(u * inv) | 0];
        u = R - rC[q] - wm; if (u > 0 && u < span) f += aC[q] * lut[(u * inv) | 0];
        var idx = (f * sc + 512) | 0;
        pix[q] = CL[idx < 0 ? 0 : idx > 1023 ? 1023 : idx];
      }
    }

    // ── Per-frame drawing ─────────────────────────────────
    function sprite(cv, x, y, size, a) {
      if (a <= 0.004) return;
      ctx.globalAlpha = a > 1 ? 1 : a;
      ctx.drawImage(cv, x - size / 2, y - size / 2, size, size);
    }

    function arcStroke(cx, cy, r, a0, a1, amp) {
      if (r < 1 || amp < 0.01 || a1 <= a0) return;
      ctx.beginPath(); ctx.arc(cx, cy, r, a0, a1);
      ctx.strokeStyle = col.aS; ctx.globalAlpha = Math.min(0.45, amp * 0.4); ctx.lineWidth = 4; ctx.stroke();
      ctx.strokeStyle = col.hotS; ctx.globalAlpha = Math.min(1, amp * 1.1); ctx.lineWidth = 1.2; ctx.stroke();
    }

    function fronts(age, fade) {
      var R = o.v * age;
      ctx.lineCap = 'butt';
      // direct front, minus the part hidden behind the crack
      var th0 = R <= G.a ? 0 : Math.min(G.thTip, Math.acos(G.a / R));
      arcStroke(o.xT, o.yT, R, th0, Math.PI, GAIN_D * sp(R) * fade);
      // diffracted front from the tip, brightest in the shadow zone
      var R2 = R - G.rTip;
      if (R2 > 1) {
        var base = G.Kd * DIFF_VIS * sp(R2) * fade, segs = 24, d = TAU / segs;
        for (var s = 0; s < segs; s++) {
          var t0 = -Math.PI / 2 + s * d, tm = t0 + d / 2;
          var px = G.xc + Math.cos(tm) * R2, py = G.tipY + Math.sin(tm) * R2, sh = 0;
          if (px > G.xc + 0.5) sh = 1 - sstep((o.yT + (py - o.yT) * G.a / (px - o.xT) - G.tipY) / o.soft);
          arcStroke(G.xc, G.tipY, R2, t0, t0 + d, base * (0.14 + 0.86 * sh));
        }
      }
    }

    function drawCrack() {
      var xc = G.xc, yT = o.yT, d = G.dpx, n = Math.max(2, Math.ceil(d / o.cstep));
      if (n > CK.length - 1) n = CK.length - 1;
      var A = 1.4 * k, n0 = crackNoise(0), i;
      for (i = 0; i <= n; i++) {
        var f = i / n, z = d * f;
        CK[i] = xc + (crackNoise(z / k) - n0) * A;
        CWd[i] = 0.5 * (G.wMouth * Math.pow(1 - f, 0.9) * (1 + 0.9 * Math.exp(-z / (2.5 * k))) + 0.3);
        CY[i] = yT + z;
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.beginPath(); ctx.moveTo(CK[0] - CWd[0], yT - 0.5);
      for (i = 1; i <= n; i++) ctx.lineTo(CK[i] - CWd[i], CY[i]);
      for (i = n; i >= 1; i--) ctx.lineTo(CK[i] + CWd[i], CY[i]);
      ctx.lineTo(CK[0] + CWd[0], yT - 0.5); ctx.closePath();
      ctx.fillStyle = '#080706'; ctx.globalAlpha = 0.95; ctx.fill();
      // light catching the left lip
      ctx.beginPath(); ctx.moveTo(CK[0] - CWd[0] - 0.6, yT + 0.5);
      for (i = 1; i <= n; i++) ctx.lineTo(CK[i] - CWd[i] - 0.6, CY[i]);
      ctx.strokeStyle = col.lipS; ctx.globalAlpha = 0.3; ctx.lineWidth = 0.8; ctx.lineJoin = 'round'; ctx.stroke();
      // two hairline branches
      ctx.strokeStyle = '#080706'; ctx.globalAlpha = 0.8; ctx.lineWidth = 0.9; ctx.beginPath();
      var bi = Math.round(n * 0.34), bj = Math.round(n * 0.62), bl = 5 * k + d * 0.06;
      if (bi > 0 && bi < n) { ctx.moveTo(CK[bi], CY[bi]); ctx.lineTo(CK[bi] + bl * 0.6, CY[bi] + bl * 0.35); ctx.lineTo(CK[bi] + bl, CY[bi] + bl * 0.8); }
      if (bj > 0 && bj < n && bj !== bi) { ctx.moveTo(CK[bj], CY[bj]); ctx.lineTo(CK[bj] - bl * 0.5, CY[bj] + bl * 0.4); ctx.lineTo(CK[bj] - bl * 0.8, CY[bj] + bl * 0.95); }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    function led(x, y, amt) {
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(x, y, 1.9 * k + 0.3, 0, TAU); ctx.fillStyle = '#0b141c'; ctx.fill();
      if (amt > 0.02) {
        ctx.globalCompositeOperation = 'lighter';
        sprite(glowSoft, x, y, 22 * k, amt);
        ctx.globalAlpha = Math.min(1, amt * 1.4);
        ctx.beginPath(); ctx.arc(x, y, 1.5 * k + 0.2, 0, TAU); ctx.fillStyle = col.hotS; ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
      }
      ctx.globalAlpha = 1;
    }

    function lightUp(age) {
      var txAmt = 0, rxAmt = 0, tipAmt = 0;
      if (reduced) { tipAmt = 0.55 * G.tipStr; }
      else {
        if (age > -0.03 && age < 0.6) txAmt = age < 0 ? Math.exp(-Math.pow(age / 0.015, 2)) : Math.exp(-age / 0.085);
        var dtp = age - G.rTip / o.v;
        if (dtp > -0.08 && dtp < 0.6) tipAmt = (dtp < 0 ? Math.exp(-Math.pow(dtp / 0.035, 2)) : Math.exp(-dtp / 0.14)) * 0.8 * G.tipStr;
        var dr = age - (G.rTip + G.rTR) / o.v;
        if (dr > -0.06 && dr < 0.9) rxAmt = (dr < 0 ? Math.exp(-Math.pow(dr / 0.03, 2)) : Math.exp(-dr / 0.24)) * (0.3 + 1.05 * G.A1);
      }
      ctx.globalCompositeOperation = 'lighter';
      sprite(glow, o.xT, o.yT, 96 * k, txAmt * 0.95);
      sprite(glow, G.xc, G.tipY, 50 * k, tipAmt);
      sprite(glow, o.xR, o.yT, 84 * k, rxAmt);
      ctx.globalCompositeOperation = 'source-over';
      led(o.xT + o.hw * 0.3, o.yT - o.hh * 0.62, txAmt);
      led(o.xR + o.hw * 0.3, o.yT - o.hh * 0.62, Math.min(1, rxAmt * 1.4));
    }

    function drawVision() {
      var bx = box.x, hw = box.hw, y0 = box.y0, y1 = box.y1;
      var cx = o.camX, cy = o.camY;
      var lx = cx + Math.cos(camAng) * 17 * k, ly = cy + Math.sin(camAng) * 17 * k;
      var emph = (dragging || hover || focused) ? 1 : 0.82;
      ctx.globalCompositeOperation = 'source-over';
      // view cone
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(bx - hw, y0); ctx.lineTo(bx + hw, y0); ctx.closePath();
      ctx.fillStyle = col.aS; ctx.globalAlpha = 0.07; ctx.fill();
      ctx.setLineDash(DASH_RAY); ctx.lineWidth = 1; ctx.strokeStyle = col.aS; ctx.globalAlpha = 0.42;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(bx - hw, y0); ctx.moveTo(lx, ly); ctx.lineTo(bx + hw, y0); ctx.stroke();
      // detection box
      ctx.setLineDash(DASH_BOX); ctx.lineDashOffset = reduced ? 0 : -tNow * 9;
      ctx.globalAlpha = 0.9 * emph;
      ctx.strokeRect(Math.round(bx - hw) + 0.5, Math.round(y0) + 0.5, Math.round(hw * 2), Math.round(y1 - y0));
      ctx.setLineDash(NO_DASH); ctx.lineDashOffset = 0;
      var c = 6 * k, L = Math.round(bx - hw) + 0.5, Rr = L + Math.round(hw * 2), T = Math.round(y0) + 0.5, B = T + Math.round(y1 - y0);
      ctx.lineWidth = 2; ctx.globalAlpha = emph; ctx.lineCap = 'square'; ctx.beginPath();
      ctx.moveTo(L, T + c); ctx.lineTo(L, T); ctx.lineTo(L + c, T);
      ctx.moveTo(Rr - c, T); ctx.lineTo(Rr, T); ctx.lineTo(Rr, T + c);
      ctx.moveTo(Rr, B - c); ctx.lineTo(Rr, B); ctx.lineTo(Rr - c, B);
      ctx.moveTo(L + c, B); ctx.lineTo(L, B); ctx.lineTo(L, B - c);
      ctx.stroke(); ctx.lineCap = 'butt';
      // tag
      var cv = Math.round(conf * 100);
      if (cv !== confShown) { confShown = cv; confStr = 'crack ' + (cv / 100).toFixed(2); ctx.font = FONT; tagW = ctx.measureText(confStr).width + 12; }
      var th = 17, tx = L - 0.5, ty = T - 0.5 - th - 3;
      if (tx + tagW > o.xR - o.hw * 0.6 - 4) tx = Rr + 0.5 - tagW;   // flip left near the receiver
      tx = clamp(tx, 6, W - 6 - tagW);
      ctx.globalAlpha = 1; ctx.fillStyle = col.aS;
      rr(ctx, tx, ty, tagW, th, 4); ctx.fill();
      ctx.font = FONT; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillStyle = col.tagInk;
      ctx.fillText(confStr, tx + 6, ty + th / 2 + 0.5);
      // drag affordance
      var breathe = reduced ? 0 : (touched ? 0 : Math.sin(tNow * 3.2) * 0.5 + 0.5);
      var ca = touched ? (dragging || hover || focused ? 0.95 : 0.4) : 0.65 + 0.35 * breathe;
      var my = o.yT + Math.min(G.dpx * 0.5, 14 * k) + 2, off = hw + 6 * k + breathe * 3 * k, ch = 4 * k;
      ctx.strokeStyle = col.aS; ctx.globalAlpha = ca; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(bx - off + ch * 0.8, my - ch); ctx.lineTo(bx - off, my); ctx.lineTo(bx - off + ch * 0.8, my + ch);
      ctx.moveTo(bx + off - ch * 0.8, my - ch); ctx.lineTo(bx + off, my); ctx.lineTo(bx + off - ch * 0.8, my + ch);
      ctx.stroke(); ctx.lineCap = 'butt';
      // camera
      ctx.save();
      ctx.translate(cx, cy); ctx.rotate(camAng);
      if (Math.cos(camAng) < 0) ctx.scale(1, -1);
      ctx.scale(k * 1.2, k * 1.2);
      ctx.globalAlpha = 1;
      rr(ctx, -10, -11.5, 8, 4.5, 1.5); ctx.fillStyle = '#2c3d4e'; ctx.fill();
      rr(ctx, -15, -8, 22, 16, 3.5); ctx.fillStyle = camBody; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.22)'; ctx.lineWidth = 1 / (k * 1.2); ctx.stroke();
      rr(ctx, 6.5, -6, 6.5, 12, 1.5); ctx.fillStyle = '#121c26'; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)'; ctx.stroke();
      ctx.beginPath(); ctx.arc(13, 0, 5, 0, TAU); ctx.fillStyle = camLens; ctx.fill();
      ctx.strokeStyle = css(col.accent, 0.55); ctx.lineWidth = 1 / (k * 1.2); ctx.stroke();
      ctx.beginPath(); ctx.arc(11.7, -1.8, 1.1, 0, TAU); ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fill();
      var rec = reduced ? 1 : (Math.sin(tNow * TAU * 0.9) > -0.2 ? 1 : 0.25);
      ctx.globalAlpha = rec;
      ctx.beginPath(); ctx.arc(-10.5, -3.5, 1.7, 0, TAU); ctx.fillStyle = col.aS; ctx.fill();
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    function drawScope(age) {
      var frac = reduced ? 1 : clamp((age + PRE) / (SWEEP + PRE), 0, 1);
      var x0 = o.px0, dxs = (o.px1 - o.px0) / (nS - 1), i;
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      // phosphor persistence: the full trace, faint
      ctx.globalCompositeOperation = 'source-over';
      ctx.beginPath(); ctx.moveTo(x0, trace[0]);
      for (i = 1; i < nS; i++) ctx.lineTo(x0 + i * dxs, trace[i]);
      ctx.strokeStyle = col.aS; ctx.globalAlpha = 0.42; ctx.lineWidth = 1.1; ctx.stroke();
      // arrival marker
      var fa = ((G.rTip + G.rTR) / o.v + PRE) / (SWEEP + PRE), xa = Math.round(x0 + fa * (o.px1 - o.px0)) + 0.5;
      ctx.setLineDash(DASH_RAY); ctx.lineWidth = 1; ctx.globalAlpha = 0.5;
      ctx.beginPath(); ctx.moveTo(xa, o.py0 + 4); ctx.lineTo(xa, o.py1); ctx.stroke();
      ctx.setLineDash(NO_DASH);
      ctx.globalAlpha = 0.95; ctx.fillStyle = col.aS;
      ctx.beginPath(); ctx.moveTo(xa - 4, o.py0); ctx.lineTo(xa + 4, o.py0); ctx.lineTo(xa, o.py0 + 5); ctx.closePath(); ctx.fill();
      // live beam
      var m = frac * (nS - 1), mi = Math.floor(m);
      if (m > 0.5) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.beginPath(); ctx.moveTo(x0, trace[0]);
        for (i = 1; i <= mi; i++) ctx.lineTo(x0 + i * dxs, trace[i]);
        var hx = x0 + m * dxs, hy = mi < nS - 1 ? trace[mi] + (trace[mi + 1] - trace[mi]) * (m - mi) : trace[nS - 1];
        ctx.lineTo(hx, hy);
        ctx.strokeStyle = col.aS; ctx.globalAlpha = 0.22; ctx.lineWidth = 4.5; ctx.stroke();
        ctx.strokeStyle = col.hotS; ctx.globalAlpha = 1; ctx.lineWidth = 1.5; ctx.stroke();
        if (frac < 1) sprite(glow, hx, hy, 30 * k, 0.9);
      }
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.font = FONT; ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left'; ctx.fillStyle = col.mutedS; ctx.fillText('RX', o.px0, o.s0y + o.head);
      ctx.textAlign = 'right'; ctx.fillStyle = col.aS; ctx.fillText(G.t1s, o.px1, o.s0y + o.head);
    }

    function render() {
      if (!o) return;
      var age = reduced ? G.still : clock - PRE;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.drawImage(bg, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var fade = 1 - smooth01((age - 1.18) / 0.32);
      if (age > 0 && fade > 0) {
        computeField(age, fade);
        fctx.putImageData(img, 0, 0);
        ctx.save();
        rr(ctx, o.x0, o.yT, o.bw, o.bh, 4); ctx.clip();
        ctx.globalCompositeOperation = 'lighter';
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(field, o.x0, o.yT, o.bw, o.bh);
        fronts(age, fade);
        ctx.restore();
      }
      drawCrack();
      lightUp(age);
      drawVision();
      drawScope(age);
      if (focused) {
        ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 0.7;
        rr(ctx, 2, 2, W - 4, H - 4, 18); ctx.strokeStyle = col.inkS; ctx.lineWidth = 2; ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // ── Simulation step ───────────────────────────────────
    function step(dt) {
      if (reduced) { posF = posT; dep = depT; }
      else {
        posF += (posT - posF) * (1 - Math.exp(-dt * 22)); if (Math.abs(posT - posF) < 2e-4) posF = posT;
        dep += (depT - dep) * (1 - Math.exp(-dt * 16)); if (Math.abs(depT - dep) < 0.02) dep = depT;
        clock = (clock + dt) % PERIOD; tNow += dt;
      }
      var xc = o.cMin + (o.cMax - o.cMin) * posF, dpx = dep * o.s;
      if (Math.abs(xc - gx) > 0.05 || Math.abs(dpx - gd) > 0.05) updateGeom();
      // vision tracker: lags slightly and breathes like a live detector
      var tx = G.xc, thw = G.boxHW, ty0 = o.yT - 7 * k, ty1 = G.tipY + 6 * k;
      var confT = 0.72 + 0.26 * smooth01((dep - DMIN) / 60);
      if (!reduced) {
        jitT -= dt;
        if (jitT <= 0) { jitT = 0.12 + Math.random() * 0.12; jx = (Math.random() - 0.5) * 1.3 * k; jw = (Math.random() - 0.5) * 1.6 * k; confJ = (Math.random() - 0.5) * 0.025; }
      }
      if (!box.init || reduced) {
        box.x = tx; box.hw = thw; box.y0 = ty0; box.y1 = ty1; conf = confT; box.init = true;
        camAng = Math.atan2(ty0 - o.camY, tx - o.camX);
      } else {
        var e = 1 - Math.exp(-dt * 13);
        box.x += (tx + jx - box.x) * e; box.hw += (thw + jw - box.hw) * e;
        box.y0 += (ty0 - box.y0) * e; box.y1 += (ty1 - box.y1) * e;
        conf += (confT + confJ - conf) * (1 - Math.exp(-dt * 6));
        var ta = Math.atan2(box.y0 - o.camY, box.x - o.camX);
        camAng += (ta - camAng) * (1 - Math.exp(-dt * 7));
      }
    }

    // ── Loop & visibility ─────────────────────────────────
    function loop(ts) {
      raf = 0;
      if (!running) return;
      var dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 1 / 60;
      lastTs = ts;
      step(dt); render();
      raf = requestAnimationFrame(loop);
    }
    function updateRunning() {
      var should = inView && !document.hidden && !reduced && !!o;
      if (should && !running) { running = true; lastTs = 0; raf = requestAnimationFrame(loop); }
      else if (!should && running) { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
    }
    function requestDraw() {
      if (running || oneShot || !o) return;
      oneShot = requestAnimationFrame(function () { oneShot = 0; if (!o) return; step(0); render(); });
    }

    // ── Input ─────────────────────────────────────────────
    function local(e) {
      var r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) * W / (r.width || 1), (e.clientY - r.top) * H / (r.height || 1)];
    }
    function nearCrack(x, y) {
      return o && Math.abs(x - G.xc) < Math.max(20, box.hw + 10 * k) && y > o.yT - 30 * k && y < G.tipY + 20 * k;
    }
    function inBlock(x, y) { return o && x > o.x0 && x < o.x1 && y > o.yT - 8 && y < o.yB + 4; }
    function setTargetX(x) {
      posT = clamp((x - o.cMin) / (o.cMax - o.cMin), 0, 1);
      if (reduced) posF = posT;
      requestDraw();
    }
    canvas.addEventListener('pointerdown', function (e) {
      if (!o || (e.button != null && e.button > 0)) return;
      var p = local(e);
      if (nearCrack(p[0], p[1])) dragOff = p[0] - G.xc;
      else if (inBlock(p[0], p[1])) { dragOff = 0; setTargetX(p[0]); }
      else return;
      dragging = true; touched = true;
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      canvas.style.cursor = 'grabbing';
      requestDraw();
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!o) return;
      var p = local(e);
      if (dragging) { setTargetX(p[0] - dragOff); return; }
      var h = nearCrack(p[0], p[1]);
      if (h !== hover) { hover = h; requestDraw(); }
      canvas.style.cursor = h ? 'grab' : (inBlock(p[0], p[1]) ? 'pointer' : 'default');
    });
    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      canvas.style.cursor = hover ? 'grab' : 'default';
      requestDraw();
    }
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', function () { if (!dragging && hover) { hover = false; requestDraw(); } });
    canvas.addEventListener('keydown', function (e) {
      var stepK = e.shiftKey ? 0.1 : 0.03, t = posT;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') t -= stepK;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') t += stepK;
      else if (e.key === 'Home') t = 0;
      else if (e.key === 'End') t = 1;
      else return;
      e.preventDefault();
      touched = true;
      posT = clamp(t, 0, 1);
      if (reduced) posF = posT;
      requestDraw();
    });
    canvas.addEventListener('focus', function () {
      var fv = true;
      try { fv = canvas.matches(':focus-visible'); } catch (err) { /* older engines */ }
      focused = fv; requestDraw();
    });
    canvas.addEventListener('blur', function () { focused = false; requestDraw(); });
    range.addEventListener('input', function () {
      depT = clamp(parseFloat(range.value) || D0, DMIN, DMAX);
      if (reduced) dep = depT;
      readout.textContent = Math.round(depT) + ' mm';
      range.setAttribute('aria-valuetext', Math.round(depT) + ' millimetres');
      touched = true;
      requestDraw();
    });

    // ── Observers ─────────────────────────────────────────
    var pendingLayout = 0;
    function relayout() {
      pendingLayout = 0;
      if (layout()) { step(0); render(); }
      updateRunning();
    }
    if (window.ResizeObserver) {
      new ResizeObserver(function () { if (!pendingLayout) pendingLayout = requestAnimationFrame(relayout); }).observe(el);
    } else {
      window.addEventListener('resize', function () { if (!pendingLayout) pendingLayout = requestAnimationFrame(relayout); });
    }
    if (window.IntersectionObserver) {
      new IntersectionObserver(function (entries) {
        inView = entries[entries.length - 1].isIntersecting;
        updateRunning();
      }, { rootMargin: '80px' }).observe(el);
    } else { inView = true; }
    document.addEventListener('visibilitychange', updateRunning);
    if (mq) {
      var onMQ = function () { reduced = mq.matches; box.init = false; updateRunning(); requestDraw(); };
      if (mq.addEventListener) mq.addEventListener('change', onMQ); else if (mq.addListener) mq.addListener(onMQ);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { confShown = -1; if (o) relayout(); });
    }
    relayout();
  }

  // With WebGL2 the three.js version (assets/fx/wave3d.js) claims the card and calls
  // FX2D.wave(el) if three.js, WebGL or its shaders fail. If wave3d.js never claims a card
  // (it failed to load), or stays stuck loading, mount this figure so the card is never blank.
  function mountOnce(el) {
    if (el.dataset.fxMounted) return;
    el.dataset.fxMounted = '2d';
    mount(el);
  }
  window.FX2D = window.FX2D || {};
  window.FX2D.wave = mountOnce;
  function all() { return document.querySelectorAll('[data-fx="wave"]'); }
  function init() {
    var els = all(), i;
    if (!document.documentElement.classList.contains('webgl')) { for (i = 0; i < els.length; i++) mountOnce(els[i]); return; }
    var rescue = function (stuck) {
      var n = all();
      for (var j = 0; j < n.length; j++) {
        var el = n[j];
        if (!el.dataset.fxMounted && (!el.dataset.fx3d || (stuck && el.dataset.fx3d === 'loading'))) mountOnce(el);
      }
    };
    // Only rescue a card the 3D module never claimed; a claimed card may wait in the setup queue.
    var arm = function () { setTimeout(function () { rescue(false); }, 1500); };
    if (document.readyState === 'complete') arm(); else window.addEventListener('load', arm, { once: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
