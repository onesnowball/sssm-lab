/* Seismic response: interactive figure for the SSSM Lab site (2D canvas version).
   A numerical model: a foundation block carrying a prestressed concrete containment and a slender
   three-storey RC frame, both lightly damped, moved by a synthetic ground motion. Illustrative only.
   The 3D version (shake3d.js) replaces this when WebGL2 is available and falls back to it.
   Mounts on every [data-fx="shake"]. Canvas 2D, no dependencies. */
(() => {
  'use strict';

  const nodes = document.querySelectorAll('[data-fx="shake"]');
  if (!nodes.length) return;

  const TAU = Math.PI * 2;
  const DVX = 0.345, DVY = 0.29;          // screen offset of one px of depth (oblique view)
  const H_SUB = 1 / 600;                  // physics substep, s
  const REC_RATE = 600, REC_DUR = 7.6;    // synthetic ground motion
  const SAMPLE_DT = 1 / 60;               // seismogram and ghost sampling
  const STRIP_SEC = 6, NS = 420;          // ring buffers, longer than STRIP_SEC / SAMPLE_DT
  const STRIP_N = STRIP_SEC * 60;

  // Frame: uniform three-storey shear building, unit floor masses, T1 = 0.55 s, 2.8 % damping in mode 1.
  const W1 = TAU / 0.55;
  const KS = Math.pow(W1 / (2 * Math.sin(Math.PI / 14)), 2);
  const CB = KS * 2 * 0.028 / W1;         // stiffness-proportional damping
  // Containment: stiff single-degree-of-freedom shell, T = 0.16 s, 5 %.
  const WC = TAU / 0.16, ZC = 0.05;
  // Base: stiff filter while a record plays, soft centring spring otherwise, hand spring while dragged.
  const WS_HI = TAU * 12, ZS_HI = 0.72, WS_LO = TAU * 1.5, ZS_LO = 0.32;
  const WH = TAU * 4.2, ZH = 0.85;
  const HAND_A = 1 - Math.exp(-H_SUB / 0.035), HAND_LIM = 24, HAND_GAIN = 0.8;
  // Motion is in reference pixels (the scene drawn 720 px wide).
  const U3_TARGET = 24, XG_MAX = 30, U_SAT = 55, CONT_EXAG = 2.2, TX_LIM = 36;
  const FRAME_HREF = 180, DRIFT_EXAG = 6.5;   // readout drift = drawn drift / exaggeration
  const ACC_FS = 1050, DRIFT_FS = 30;
  const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
  const RIG = false;   // test-rig props (actuator, pedestal, beacon, hoses, safety line): off, the figure is a simulation

  const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let uid = 0;

  /* ── small helpers ─────────────────────────────────── */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
  const mul = (a, f) => [a[0] * f, a[1] * f, a[2] * f, 1];
  const css = (c, al) => 'rgba(' + clamp(Math.round(c[0]), 0, 255) + ',' + clamp(Math.round(c[1]), 0, 255) + ',' +
    clamp(Math.round(c[2]), 0, 255) + ',' + (al == null ? 1 : +al.toFixed(3)) + ')';

  function parseColor(str, fb) {
    str = (str || '').trim();
    if (str[0] === '#') {
      let hx = str.slice(1);
      if (hx.length === 3 || hx.length === 4) hx = hx.split('').map((ch) => ch + ch).join('');
      const n = parseInt(hx.slice(0, 6), 16);
      if ((hx.length === 6 || hx.length === 8) && !isNaN(n)) return [n >> 16 & 255, n >> 8 & 255, n & 255, 1];
    } else {
      const m = str.match(/rgba?\(([^)]+)\)/i);
      if (m) {
        const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
        if (p.length >= 3 && !p.slice(0, 3).some(isNaN)) return [p[0], p[1], p[2], 1];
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

  // Soft limit: identity for small x, eases into +-L.
  function softLim(x, L) {
    const a = Math.abs(x), k0 = 0.7 * L;
    if (a <= k0) return x;
    const y = k0 + 0.3 * L * Math.tanh((a - k0) / (0.3 * L));
    return x < 0 ? -y : y;
  }
  const satRoof = (u) => U_SAT * Math.tanh(u / U_SAT);

  /* ── synthetic ground motion ───────────────────────── */
  // Base displacement record: band-limited sum of sinusoids (Kanai-Tajimi shaped, high-passed),
  // each with its own smooth envelope. Low frequencies arrive later and linger, like surface waves.
  function smoother(x) { return x <= 0 ? 0 : x >= 1 ? 1 : x * x * x * (x * (6 * x - 15) + 10); }
  function env(t, tr, ts, td) {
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
        if (te > 0) sum += A[i] * env(te, tr, ts, td[i]) * Math.sin(om[i] * t + ph[i]);
      }
      const tt = REC_DUR - t;
      if (tt < 1.2) sum *= tt <= 0 ? 0 : 0.5 - 0.5 * Math.cos(Math.PI * tt / 1.2);
      d[s] = sum;
    }
    return d;
  }

  /* ── structures ────────────────────────────────────── */
  function makeState() { return { xg: 0, vg: 0, ag: 0, u1: 0, u2: 0, u3: 0, v1: 0, v2: 0, v3: 0, uc: 0, vc: 0 }; }
  function stepStruct(s, a, h) {
    const f1 = KS * s.u1 + CB * s.v1;
    const f2 = KS * (s.u2 - s.u1) + CB * (s.v2 - s.v1);
    const f3 = KS * (s.u3 - s.u2) + CB * (s.v3 - s.v2);
    s.v1 += (-a - f1 + f2) * h; s.v2 += (-a - f2 + f3) * h; s.v3 += (-a - f3) * h;
    s.u1 += s.v1 * h; s.u2 += s.v2 * h; s.u3 += s.v3 * h;
    s.vc += (-a - WC * WC * s.uc - 2 * ZC * WC * s.vc) * h; s.uc += s.vc * h;
  }
  // Run a record through the stiff servo and both structures (unit gain) to find its peaks.
  function calibrate(d) {
    const s = makeState(), h = 1 / REC_RATE;
    let pu3 = 0, pxg = 0, pag = 0, tpk = 0;
    for (let i = 0; i < d.length; i++) {
      const a = WS_HI * WS_HI * (d[i] - s.xg) - 2 * ZS_HI * WS_HI * s.vg;
      s.vg += a * h; s.xg += s.vg * h;
      stepStruct(s, a, h);
      const r = Math.abs(s.u3);
      if (r > pu3) { pu3 = r; tpk = (i + 1) * h; }
      if (Math.abs(s.xg) > pxg) pxg = Math.abs(s.xg);
      if (Math.abs(a) > pag) pag = Math.abs(a);
    }
    return { pu3: pu3 || 1, pxg: pxg || 1, pag, tpk };
  }

  /* ── drawing helpers ───────────────────────────────── */
  function rrect(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.arcTo(x + w, y, x + w, y + r, r);
    c.lineTo(x + w, y + h - r); c.arcTo(x + w, y + h, x + w - r, y + h, r);
    c.lineTo(x + r, y + h); c.arcTo(x, y + h, x, y + h - r, r);
    c.lineTo(x, y + r); c.arcTo(x, y, x + r, y, r); c.closePath();
  }
  // Oblique box. x0..x1 and yT..yB are the front face at depth 0; d0..d1 is the depth range.
  function obox(c, x0, x1, yT, yB, d0, d1, fTop, fFront, fRight) {
    const ax = DVX * d0, ay = -DVY * d0, bx = DVX * d1, by = -DVY * d1;
    c.beginPath(); c.moveTo(x0 + ax, yT + ay); c.lineTo(x1 + ax, yT + ay); c.lineTo(x1 + bx, yT + by); c.lineTo(x0 + bx, yT + by); c.closePath();
    c.fillStyle = fTop; c.fill();
    c.beginPath(); c.moveTo(x1 + ax, yT + ay); c.lineTo(x1 + bx, yT + by); c.lineTo(x1 + bx, yB + by); c.lineTo(x1 + ax, yB + ay); c.closePath();
    c.fillStyle = fRight; c.fill();
    c.fillStyle = fFront; c.fillRect(x0 + ax, yT + ay, x1 - x0, yB - yT);
  }
  function oboxEdges(c, x0, x1, yT, d0, d1, col, w) {
    const ax = DVX * d0, ay = -DVY * d0, bx = DVX * d1, by = -DVY * d1;
    c.beginPath(); c.moveTo(x0 + ax, yT + ay + w / 2); c.lineTo(x1 + ax, yT + ay + w / 2); c.lineTo(x1 + bx, yT + by + w / 2);
    c.strokeStyle = col; c.lineWidth = w; c.stroke();
  }
  function makeCanvas() { return document.createElement('canvas'); }
  function sizeCanvas(cv, w, h, dpr) {
    cv.width = Math.max(1, Math.ceil(w * dpr)); cv.height = Math.max(1, Math.ceil(h * dpr));
    return cv.getContext('2d');
  }

  /* ── one figure ────────────────────────────────────── */
  function mount(el) {
    const id = ++uid;
    const rm = !!(reduceMQ && reduceMQ.matches);

    const canvas = makeCanvas();
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cursor = 'grab';
    el.insertBefore(canvas, el.firstChild);
    const ctx = canvas.getContext('2d');

    const hint = document.createElement('div');
    hint.className = 'fx-hint';
    hint.textContent = 'Press shake, or drag the ground';
    const ui = document.createElement('div');
    ui.className = 'fx-ui';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'fx-btn'; btn.id = 'fx-shake-btn-' + id;
    btn.textContent = 'Shake';
    btn.setAttribute('aria-label', 'Run a synthetic ground motion');
    const ro = document.createElement('span');
    ro.className = 'fx-readout'; ro.id = 'fx-shake-drift-' + id;
    ro.style.marginLeft = 'auto';
    ro.title = 'Peak roof drift of the frame (illustrative)';
    ro.textContent = 'Peak drift 0.0%';
    ui.appendChild(btn); ui.appendChild(ro);
    el.appendChild(hint); el.appendChild(ui);

    const stat = makeCanvas(), tmp = makeCanvas(), deckCv = makeCanvas(), contCv = makeCanvas();
    const glowCv = makeCanvas(), shadowCv = makeCanvas(), labelCv = makeCanvas();

    let W = 0, H = 0, dpr = 1, k = 1, ks = 1;
    const P = {}, G = {};

    // simulation state
    const S = makeState();
    let rec = null, playing = false, recT = 0, recGain = 0, fadeOut = false, fadeMul = 1, playMix = 0;
    let dragging = false, pid = -1, grabX = 0, handBase = 0, handT = 0, handF = 0;
    let accT = 0, sampleAcc = 0, clock = 0, peak = 0, quiet = NS, act = 0, beacon = 0, beaconPh = 0;
    const accB = new Float32Array(NS), drB = new Float32Array(NS);
    const gX = new Float32Array(NS), g1 = new Float32Array(NS), g2 = new Float32Array(NS), g3 = new Float32Array(NS);
    let head = 0, count = 0, seed = 0;
    let onScreen = false, docVisible = !document.hidden, raf = 0, lastT = 0;
    let autoplay = !rm, autoT = 1.1, engaged = false;
    let roText = '', btnState = '', hover = false;

    /* palette and layout */
    function readColors() {
      const cs = getComputedStyle(el);
      const v = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
      P.acc = v('--fx-accent', [255, 90, 95]);
      P.bg = v('--fx-bg', [12, 28, 44]);
      P.ink = v('--fx-ink', [238, 243, 247]);
      P.muted = v('--fx-muted', [143, 164, 182]);
      P.conc = v('--fx-concrete', [207, 200, 187]);
      P.line = cs.getPropertyValue('--fx-line').trim() || 'rgba(255,255,255,.12)';
      P.cool = [120, 178, 255];
      P.cLo = mix(mul(P.conc, 0.14), P.bg, 0.5);
      P.cMid = mul(P.conc, 0.58);
      P.cHi = mix(P.conc, [255, 248, 236], 0.42);
      P.sLo = mix(P.bg, [0, 0, 0], 0.35);
      P.sMid = mix(P.bg, P.muted, 0.42);
      P.sHi = mix(P.muted, P.ink, 0.55);
      P.accSoft = mix(P.acc, P.ink, 0.22);
    }
    const conc = (b) => (b = clamp(b, 0, 1), b < 0.5 ? mix(P.cLo, P.cMid, b * 2) : mix(P.cMid, P.cHi, b * 2 - 1));
    const steel = (b) => (b = clamp(b, 0, 1), b < 0.5 ? mix(P.sLo, P.sMid, b * 2) : mix(P.sMid, P.sHi, b * 2 - 1));

    function layout() {
      const g = G;
      k = Math.min(W / 720, H / 540);
      const showHint = W >= 280;
      hint.style.display = showHint ? '' : 'none';
      g.sy0 = showHint ? (W < 420 ? 34 : 38) : 12;
      g.sh = clamp(Math.round(H * 0.125), 28, 72);
      g.sy1 = g.sy0 + g.sh;
      g.sx0 = 12; g.sx1 = W - 12;
      g.floorY = H - Math.max(40, H * 0.12);
      g.foundH = 42 * k; g.bearH = 8 * k; g.deckT = 20 * k; g.D = 150 * k;
      g.fTop = g.floorY - g.foundH;
      g.deckBot = g.fTop - g.bearH;
      g.deckTop = g.deckBot - g.deckT;
      g.deckL = 0.225 * W; g.deckR = 0.845 * W;
      g.yWall = g.floorY - DVY * 300 * k;
      g.foundL = g.deckL - 30 * k; g.foundR = g.deckR + 30 * k; g.Df = g.D + 12 * k;
      // reaction pedestal and actuator
      g.barrelLen = 40 * k; g.rA = Math.max(2.6, 7 * k); g.rR = Math.max(1.4, 3.6 * k);
      g.pedR = g.deckL - 44 * k - g.barrelLen; g.pedL = Math.max(8, 0.032 * W);
      g.pedTop = g.deckTop - 6 * k;
      g.yAct = g.deckTop + g.deckT / 2 - DVY * g.D / 2;
      g.xb0 = g.pedR + DVX * g.D / 2 + 4 * k; g.xb1 = g.xb0 + g.barrelLen;
      g.rodEnd = g.deckL + DVX * g.D / 2;
      g.bandX = g.xb1 - 5 * k;
      g.ledX = g.xb1 - 13 * k; g.ledY = g.yAct - g.rA - 4.5 * k;
      g.capT = Math.max(1.5, 3.5 * k);
      g.bcX = (g.pedL + g.pedR) / 2 + DVX * g.D / 2; g.bcY = g.pedTop - g.capT - DVY * g.D / 2;
      g.bcR = Math.max(2.2, 5.2 * k);
      // specimens
      const avail = g.deckTop - (g.sy1 + 10) - DVY * g.D / 2;
      ks = Math.max(0.2, Math.min(1.14 * k, avail / 204));
      g.R = 56 * ks; g.Hc = 112 * ks; g.hb = 6 * ks; g.Rb = 1.12 * g.R;
      g.xC = g.deckL + 0.28 * (g.deckR - g.deckL);
      g.cBX = g.xC + DVX * g.D / 2; g.cBY = g.deckTop - DVY * g.D / 2;
      g.dF = 84 * ks; g.dF0 = g.D / 2 - g.dF / 2;
      g.bay = 104 * ks; g.ov = 9 * ks; g.hs = 60 * ks;
      g.colW = Math.max(2.2, 8.5 * ks); g.slabT = Math.max(2.2, 8 * ks); g.footH = 7 * ks;
      g.xFc = g.deckL + 0.71 * (g.deckR - g.deckL);
      g.fx0 = g.xFc - g.bay / 2 + DVX * g.dF0; g.fx1 = g.fx0 + g.bay;
      g.fy0 = g.deckTop - DVY * g.dF0 - g.footH;
      g.fy1 = g.fy0 - g.hs; g.fy2 = g.fy1 - g.hs; g.fy3 = g.fy2 - g.hs;
      g.bx = DVX * g.dF; g.by = -DVY * g.dF;
      // seismogram
      g.sxa = g.sx0 + 10; g.sxb = g.sx1 - 12;
      g.syc = g.sy0 + g.sh * 0.6; g.samp = g.sh * 0.32;
    }

    function readyStyles() {
      const g = G, c = ctx;
      g.rodGrad = c.createLinearGradient(0, g.yAct - g.rR, 0, g.yAct + g.rR);
      g.rodGrad.addColorStop(0, css(steel(0.55)));
      g.rodGrad.addColorStop(0.3, css(mix(P.ink, [255, 255, 255], 0.4)));
      g.rodGrad.addColorStop(0.55, css(steel(0.7)));
      g.rodGrad.addColorStop(1, css(steel(0.2)));
      const fz = Math.min(g.sxa + 150, g.sxa + (g.sxb - g.sxa) * 0.35);
      g.accGrad = c.createLinearGradient(g.sxa, 0, fz, 0);
      g.accGrad.addColorStop(0, css(P.acc, 0)); g.accGrad.addColorStop(1, css(P.acc, 1));
      g.drGrad = c.createLinearGradient(g.sxa, 0, fz, 0);
      g.drGrad.addColorStop(0, css(P.ink, 0)); g.drGrad.addColorStop(1, css(P.ink, 0.5));
      // frame colours
      g.cSlabTop = css(conc(0.86)); g.cSlabSide = css(conc(0.6)); g.cSlabFront = css(conc(0.47));
      g.cSlabEdge = css(conc(1), 0.9);
      g.cColMid = css(conc(0.6)); g.cColLit = css(conc(0.74)); g.cColDark = css(conc(0.3));
      g.cColBack = css(mix(conc(0.34), P.bg, 0.2));
      g.cAcc = css(P.acc); g.cAccSoft = css(P.accSoft);
      g.cTick = css(P.ink, 0.18);
    }

    /* sprites */
    function buildSprites() {
      let c = sizeCanvas(glowCv, 64, 64, 2);
      let gr = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      gr.addColorStop(0, css(P.acc, 1)); gr.addColorStop(0.18, css(P.acc, 0.6)); gr.addColorStop(0.42, css(P.acc, 0.2));
      gr.addColorStop(0.7, css(P.acc, 0.05)); gr.addColorStop(1, css(P.acc, 0));
      c.fillStyle = gr; c.fillRect(0, 0, 128, 128);
      c = sizeCanvas(shadowCv, 64, 64, 2);
      gr = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      gr.addColorStop(0, 'rgba(0,0,0,0.6)'); gr.addColorStop(0.45, 'rgba(0,0,0,0.32)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      c.fillStyle = gr; c.fillRect(0, 0, 128, 128);
      // seismogram legend
      c = labelCv.getContext('2d');
      c.font = FONT;
      const wide = W >= 460;
      const t1 = wide ? 'Ground accel' : 'Accel', t2 = wide ? 'Roof drift' : 'Drift';
      const w1 = c.measureText(t1).width, w2 = c.measureText(t2).width;
      const lw = 8 + 10 + 5 + w1 + 12 + 10 + 5 + w2 + 8;
      c = sizeCanvas(labelCv, lw, 20, dpr);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      rrect(c, 0, 0, lw, 20, 6); c.fillStyle = 'rgba(7,15,24,0.82)'; c.fill();
      c.font = FONT; c.textBaseline = 'middle';
      let x = 8;
      c.fillStyle = css(P.acc); c.fillRect(x, 9, 10, 2); x += 15;
      c.fillStyle = css(P.accSoft); c.fillText(t1, x, 10.5); x += w1 + 12;
      c.fillStyle = css(P.ink, 0.55); c.fillRect(x, 9, 10, 2); x += 15;
      c.fillStyle = css(P.muted); c.fillText(t2, x, 10.5);
      G.lbW = labelCv.width / dpr; G.lbH = labelCv.height / dpr;
    }

    function drawMasked(c, draw, cx, cy, rx, ry) {
      const t = sizeCanvas(tmp, W, H, dpr);
      t.setTransform(dpr, 0, 0, dpr, 0, 0);
      t.clearRect(0, 0, W, H);
      draw(t);
      t.globalCompositeOperation = 'destination-in';
      t.translate(cx, cy); t.scale(1, ry / rx);
      const gr = t.createRadialGradient(0, 0, 0, 0, 0, rx);
      gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.6)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      t.fillStyle = gr; t.fillRect(-rx, -rx, 2 * rx, 2 * rx);
      t.globalCompositeOperation = 'source-over';
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.drawImage(tmp, 0, 0); c.restore();
      tmp.width = tmp.height = 1;   // release the scratch buffer
    }

    function buildStatic() {
      const g = G;
      const c = sizeCanvas(stat, W, H, dpr);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, W, H);
      let gr;

      // ground and back wall
      gr = c.createLinearGradient(0, 0, 0, H);
      gr.addColorStop(0, css(mix(P.bg, P.ink, 0.05)));
      gr.addColorStop(0.62, css(P.bg));
      gr.addColorStop(1, css(mul(P.bg, 0.7)));
      c.fillStyle = gr; c.fillRect(0, 0, W, H);
      const lx = W * 0.6, ly = g.yWall - 70 * k;
      gr = c.createRadialGradient(lx, ly, 0, lx, ly, W * 0.6);
      const warm = mix(P.ink, P.conc, 0.5);
      gr.addColorStop(0, css(warm, 0.12)); gr.addColorStop(0.45, css(warm, 0.04)); gr.addColorStop(1, css(warm, 0));
      c.fillStyle = gr; c.fillRect(0, 0, W, g.yWall);
      // a warm-cool split: faint cool fill from the left
      gr = c.createLinearGradient(0, 0, W * 0.55, 0);
      gr.addColorStop(0, css(P.cool, 0.05)); gr.addColorStop(1, css(P.cool, 0));
      c.fillStyle = gr; c.fillRect(0, 0, W, H);

      // reaction wall: anchor holes, fading away from the light
      const sp = Math.max(13, 30 * k), hr = Math.max(0.7, 1.25 * k);
      for (let y = g.yWall - sp * 0.6; y > g.sy1 - 4; y -= sp) {
        for (let x = (W * 0.5) % sp; x < W; x += sp) {
          const dx = (x - lx) / (W * 0.62), dy = (y - ly) / (W * 0.4);
          const f = 1 - Math.sqrt(dx * dx + dy * dy);
          if (f <= 0) continue;
          c.fillStyle = css(P.ink, 0.11 * f * f);
          c.beginPath(); c.arc(x, y, hr, 0, TAU); c.fill();
        }
      }

      // floor
      gr = c.createLinearGradient(0, g.yWall, 0, H);
      gr.addColorStop(0, css(mix(P.bg, P.ink, 0.07)));
      gr.addColorStop(0.5, css(mix(P.bg, P.ink, 0.025)));
      gr.addColorStop(1, css(mul(P.bg, 0.62)));
      c.fillStyle = gr; c.fillRect(0, g.yWall, W, H - g.yWall);
      gr = c.createLinearGradient(0, g.yWall - 22 * k, 0, g.yWall + 4 * k);
      gr.addColorStop(0, css(P.bg, 0)); gr.addColorStop(1, 'rgba(0,0,0,0.22)');
      c.fillStyle = gr; c.fillRect(0, g.yWall - 22 * k, W, 26 * k);
      c.fillStyle = css(P.ink, 0.07); c.fillRect(0, g.yWall, W, 1);
      // strong-floor grid in the same oblique projection
      drawMasked(c, (t) => {
        const gsp = 34 * k, run = (H - g.yWall) / DVY;
        t.strokeStyle = css(P.ink, 0.085); t.lineWidth = 1;
        t.beginPath();
        for (let x = g.deckL - Math.ceil((g.deckL + run * DVX) / gsp) * gsp; x < W; x += gsp) {
          const y0 = H, dd = (y0 - g.yWall) / DVY;
          t.moveTo(x - DVX * (H - g.floorY) / DVY, y0); t.lineTo(x - DVX * (H - g.floorY) / DVY + DVX * dd, g.yWall);
        }
        for (let d = -Math.ceil((H - g.floorY) / (DVY * gsp)) * gsp; d < 300 * k; d += gsp) {
          const y = Math.round(g.floorY - DVY * d) + 0.5;
          if (y > g.yWall && y < H) { t.moveTo(0, y); t.lineTo(W, y); }
        }
        t.stroke();
      }, W * 0.55, g.floorY - 20 * k, W * 0.55, (H - g.yWall) * 0.95);

      // pool of light on the floor around the table
      const fpx = (g.foundL + g.foundR) / 2 + 30 * k, fpy = g.floorY - DVY * g.Df * 0.45;
      c.save(); c.translate(fpx, fpy); c.scale(1, 0.3);
      gr = c.createRadialGradient(0, 0, 0, 0, 0, W * 0.55);
      gr.addColorStop(0, css(warm, 0.09)); gr.addColorStop(1, css(warm, 0));
      c.fillStyle = gr; c.fillRect(-W * 0.55, -W * 0.55, W * 1.1, W * 1.1);
      c.restore();
      // painted safety line around the rig
      if (RIG) {
        const s0 = -14 * k, s1 = g.Df + 24 * k, xa = g.pedL - 10 * k, xb = g.foundR + 18 * k;
        c.save();
        c.setLineDash([Math.max(3, 9 * k), Math.max(2, 6 * k)]);
        c.strokeStyle = css(P.acc, 0.42); c.lineWidth = Math.max(1, 1.8 * k);
        c.beginPath();
        c.moveTo(xa + DVX * s0, g.floorY - DVY * s0); c.lineTo(xb + DVX * s0, g.floorY - DVY * s0);
        c.lineTo(xb + DVX * s1, g.floorY - DVY * s1); c.lineTo(xa + DVX * s1, g.floorY - DVY * s1); c.closePath();
        c.stroke();
        c.restore();
      }
      // soft contact shadows on the floor
      c.drawImage(shadowCv, g.foundL - 40 * k, g.floorY - DVY * g.Df - 22 * k, g.foundR - g.foundL + 90 * k, DVY * g.Df + 44 * k);
      if (RIG) c.drawImage(shadowCv, g.pedL - 24 * k, g.floorY - DVY * g.D - 18 * k, g.pedR - g.pedL + 70 * k, DVY * g.D + 36 * k);

      // hydraulic hoses (behind the actuator)
      if (RIG) {
      const vx = g.ledX, vy = g.yAct - g.rA - 3 * k, fy = g.floorY - DVY * (g.D * 0.75);
      c.lineCap = 'round';
      for (let i = 0; i < 2; i++) {
        const o = i * 5 * k;
        c.beginPath();
        c.moveTo(vx + o, vy);
        c.bezierCurveTo(vx + o + 20 * k, vy - 16 * k, vx + o + 26 * k, fy - 26 * k, vx + o + 8 * k, fy);
        c.strokeStyle = css(mul(P.bg, 0.55)); c.lineWidth = Math.max(1.6, 3.2 * k); c.stroke();
        c.strokeStyle = css(P.muted, 0.28); c.lineWidth = Math.max(0.6, 1 * k); c.stroke();
      }
      }

      // foundation under the moving base
      gr = c.createLinearGradient(0, g.fTop, 0, g.floorY);
      gr.addColorStop(0, css(conc(0.26))); gr.addColorStop(1, css(conc(0.09)));
      const gTop = c.createLinearGradient(g.foundL, 0, g.foundR + DVX * g.Df, 0);
      gTop.addColorStop(0, css(conc(0.36))); gTop.addColorStop(1, css(conc(0.5)));
      obox(c, g.foundL, g.foundR, g.fTop, g.floorY, 0, g.Df, gTop, gr, css(conc(0.2)));
      oboxEdges(c, g.foundL, g.foundR, g.fTop, 0, g.Df, css(P.ink, 0.16), 1);
      // formwork joints and anchor bolts on the front face
      c.fillStyle = 'rgba(0,0,0,0.16)';
      c.fillRect(g.foundL, g.fTop + g.foundH * 0.55, g.foundR - g.foundL, 1);
      const nb = Math.max(4, Math.round((g.foundR - g.foundL) / (46 * k)));
      for (let i = 0; i <= nb; i++) {
        const x = g.foundL + 10 * k + i * (g.foundR - g.foundL - 20 * k) / nb, y = g.fTop + g.foundH * 0.28;
        c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.arc(x, y, Math.max(0.8, 2 * k), 0, TAU); c.fill();
        c.fillStyle = css(P.ink, 0.14); c.beginPath(); c.arc(x + 0.4, y - 0.4, Math.max(0.4, 0.9 * k), 0, TAU); c.fill();
      }
      // rails on top of the foundation
      for (const dd of [g.Df - 12 * k, 8 * k]) {
        const ox = DVX * dd, oy = g.fTop - DVY * dd;
        c.fillStyle = css(steel(0.2)); c.fillRect(g.foundL + 8 * k + ox, oy - 2.4 * k, g.foundR - g.foundL - 16 * k, 2.8 * k);
        c.fillStyle = css(P.ink, 0.32); c.fillRect(g.foundL + 8 * k + ox, oy - 2.4 * k, g.foundR - g.foundL - 16 * k, Math.max(0.6, 0.8 * k));
      }

      // reaction pedestal
      if (RIG) {
      gr = c.createLinearGradient(0, g.pedTop, 0, g.floorY);
      gr.addColorStop(0, css(conc(0.3))); gr.addColorStop(1, css(conc(0.1)));
      const pTop = css(conc(0.5));
      const pRight = c.createLinearGradient(0, g.pedTop - DVY * g.D, 0, g.floorY);
      pRight.addColorStop(0, css(conc(0.36))); pRight.addColorStop(1, css(conc(0.14)));
      obox(c, g.pedL, g.pedR, g.pedTop, g.floorY, 0, g.D, pTop, gr, pRight);
      oboxEdges(c, g.pedL, g.pedR, g.pedTop, 0, g.D, css(P.ink, 0.22), 1);
      // cool rim on the pedestal's left edge
      c.fillStyle = css(P.cool, 0.16); c.fillRect(g.pedL, g.pedTop, Math.max(1, 1.5 * k), g.floorY - g.pedTop);
      // steel cap plate and anchor bolts
      {
        const capTop = c.createLinearGradient(g.pedL, 0, g.pedR + DVX * g.D, 0);
        capTop.addColorStop(0, css(steel(0.42))); capTop.addColorStop(1, css(steel(0.68)));
        obox(c, g.pedL - 1, g.pedR + 1, g.pedTop - g.capT, g.pedTop, 0, g.D, capTop, css(steel(0.3)), css(steel(0.4)));
        oboxEdges(c, g.pedL - 1, g.pedR + 1, g.pedTop - g.capT, 0, g.D, css(P.ink, 0.35), 1);
        const br = Math.max(0.8, 1.8 * k), bxs = [g.pedL + 7 * k, g.pedR - 7 * k], bys = [g.pedTop + 9 * k, g.floorY - 9 * k];
        for (const bx of bxs) for (const by of bys) {
          c.fillStyle = 'rgba(0,0,0,0.35)'; c.beginPath(); c.arc(bx, by, br * 1.5, 0, TAU); c.fill();
          c.fillStyle = css(steel(0.62)); c.beginPath(); c.arc(bx, by, br, 0, TAU); c.fill();
        }
      }

      // beacon housing on the pedestal
      const bx = g.bcX, by = g.bcY, br = g.bcR;
      c.fillStyle = css(steel(0.18)); c.fillRect(bx - br * 1.2, by - br * 0.9, br * 2.4, br * 0.9);
      c.fillStyle = css(steel(0.5)); c.fillRect(bx - br * 1.2, by - br * 0.9, br * 2.4, Math.max(0.6, 0.6 * k));
      c.fillStyle = css(mix(P.acc, P.bg, 0.62));
      c.beginPath(); c.arc(bx, by - br * 0.9, br, Math.PI, 0); c.closePath(); c.fill();

      // actuator: mount plate, barrel, flanges, servo-valve
      const ym = g.yAct, plX = g.pedR + DVX * g.D / 2;
      c.fillStyle = css(steel(0.32));
      c.beginPath();
      c.moveTo(plX - DVX * 10 * k, ym - 11 * k + DVY * 10 * k); c.lineTo(plX + DVX * 10 * k, ym - 11 * k - DVY * 10 * k);
      c.lineTo(plX + DVX * 10 * k, ym + 11 * k - DVY * 10 * k); c.lineTo(plX - DVX * 10 * k, ym + 11 * k + DVY * 10 * k);
      c.closePath(); c.fill();
      c.fillStyle = css(steel(0.24)); c.fillRect(plX, ym - g.rA * 0.8, g.xb0 - plX, g.rA * 1.6);
      gr = c.createLinearGradient(0, ym - g.rA, 0, ym + g.rA);
      gr.addColorStop(0, css(steel(0.5))); gr.addColorStop(0.28, css(steel(0.95))); gr.addColorStop(0.5, css(steel(0.62)));
      gr.addColorStop(0.8, css(steel(0.3))); gr.addColorStop(1, css(steel(0.12)));
      c.fillStyle = gr; rrect(c, g.xb0, ym - g.rA, g.barrelLen, 2 * g.rA, g.rA * 0.35); c.fill();
      const fl = Math.max(1.5, 3 * k);
      c.fillStyle = gr;
      rrect(c, g.xb0 - 1, ym - g.rA * 1.18, fl, g.rA * 2.36, 1); c.fill();
      rrect(c, g.xb1 - fl + 1, ym - g.rA * 1.18, fl, g.rA * 2.36, 1); c.fill();
      // accent band (dim; lights up dynamically)
      c.fillStyle = css(mix(P.acc, P.bg, 0.45)); c.fillRect(g.bandX - Math.max(1, 1.5 * k), ym - g.rA, Math.max(2, 3 * k), 2 * g.rA);
      // servo-valve block
      c.fillStyle = css(steel(0.4)); c.fillRect(g.ledX - 7 * k, ym - g.rA - 5 * k, 14 * k, 5 * k);
      c.fillStyle = css(P.ink, 0.25); c.fillRect(g.ledX - 7 * k, ym - g.rA - 5 * k, 14 * k, Math.max(0.6, 0.7 * k));
      }

      // seismogram panel
      rrect(c, g.sx0 + 0.5, g.sy0 + 0.5, g.sx1 - g.sx0 - 1, g.sh - 1, 10);
      c.fillStyle = 'rgba(6,14,22,0.42)'; c.fill();
      c.strokeStyle = P.line; c.lineWidth = 1; c.stroke();
      c.save(); c.setLineDash([2, 4]);
      c.strokeStyle = css(P.ink, 0.1);
      c.beginPath(); c.moveTo(g.sxa, Math.round(g.syc) + 0.5); c.lineTo(g.sxb, Math.round(g.syc) + 0.5); c.stroke();
      c.restore();

      // vignette
      const R0 = Math.max(W, H);
      gr = c.createRadialGradient(W * 0.52, H * 0.56, R0 * 0.3, W * 0.52, H * 0.56, R0 * 0.82);
      gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.36)');
      c.fillStyle = gr; c.fillRect(0, 0, W, H);
    }

    function buildDeck() {
      const g = G, D = g.D;
      const x0 = g.deckL - 16 * k, x1 = g.deckR + DVX * D + 4;
      const y0 = g.deckTop - DVY * D - g.footH - 4, y1 = g.fTop + 2;
      const c = sizeCanvas(deckCv, x1 - x0, y1 - y0, dpr);
      g.dkX = x0; g.dkY = y0; g.dkW = deckCv.width / dpr; g.dkH = deckCv.height / dpr;
      c.setTransform(dpr, 0, 0, dpr, -x0 * dpr, -y0 * dpr);
      let gr;

      // shadow cast under the deck onto the foundation top
      gr = c.createLinearGradient(0, g.deckBot, 0, g.fTop);
      gr.addColorStop(0, 'rgba(0,0,0,0.62)'); gr.addColorStop(1, 'rgba(0,0,0,0.3)');
      c.fillStyle = gr; c.fillRect(g.deckL - 10 * k, g.deckBot, g.deckR - g.deckL + 10 * k + DVX * g.bearH / DVY, g.bearH);
      // linear bearings riding the front rail
      const bw = 24 * k, nbx = 4;
      for (let i = 0; i < nbx; i++) {
        const cx = g.deckL + (g.deckR - g.deckL) * (0.1 + 0.8 * i / (nbx - 1)) + DVX * 8 * k;
        const yb = g.fTop - DVY * 8 * k - 2.4 * k;
        gr = c.createLinearGradient(0, g.deckBot, 0, yb);
        gr.addColorStop(0, css(steel(0.5))); gr.addColorStop(1, css(steel(0.15)));
        c.fillStyle = gr; c.fillRect(cx - bw / 2, g.deckBot, bw, yb - g.deckBot);
        c.fillStyle = css(P.ink, 0.25); c.fillRect(cx - bw / 2, g.deckBot, bw, Math.max(0.6, 0.8 * k));
      }

      // deck: top, right side, front
      const gTop = c.createLinearGradient(g.deckL + DVX * D, g.deckTop - DVY * D, g.deckR, g.deckTop);
      gTop.addColorStop(0, css(steel(0.36))); gTop.addColorStop(0.6, css(steel(0.5))); gTop.addColorStop(1, css(steel(0.66)));
      const gFront = c.createLinearGradient(0, g.deckTop, 0, g.deckBot);
      gFront.addColorStop(0, css(steel(0.5))); gFront.addColorStop(0.18, css(steel(0.36))); gFront.addColorStop(1, css(steel(0.14)));
      const gRight = c.createLinearGradient(0, g.deckTop - DVY * D, 0, g.deckBot);
      gRight.addColorStop(0, css(steel(0.5))); gRight.addColorStop(1, css(steel(0.26)));
      obox(c, g.deckL, g.deckR, g.deckTop, g.deckBot, 0, D, gTop, gFront, gRight);
      // sheen on the top plate, from the key light
      c.save();
      c.beginPath(); c.moveTo(g.deckL, g.deckTop); c.lineTo(g.deckR, g.deckTop); c.lineTo(g.deckR + DVX * D, g.deckTop - DVY * D); c.lineTo(g.deckL + DVX * D, g.deckTop - DVY * D); c.closePath();
      c.clip();
      const shx = g.deckR - 40 * k, shy = g.deckTop - DVY * D * 0.5;
      gr = c.createRadialGradient(shx, shy, 0, shx, shy, (g.deckR - g.deckL) * 0.55);
      gr.addColorStop(0, css(P.ink, 0.12)); gr.addColorStop(1, css(P.ink, 0));
      c.fillStyle = gr; c.fillRect(g.deckL, g.deckTop - DVY * D, g.deckR - g.deckL + DVX * D, DVY * D);
      // tie-down holes
      const rows = DVY * D > 26 ? 5 : 3, hsp = Math.max(9, 22 * k), hr = Math.max(0.7, 1.8 * k);
      c.fillStyle = 'rgba(0,0,0,0.45)';
      for (let j = 0; j < rows; j++) {
        const dd = D * (j + 0.5) / rows, ox = DVX * dd, y = g.deckTop - DVY * dd;
        for (let x = g.deckL + hsp * 0.6; x < g.deckR - hsp * 0.3; x += hsp) {
          c.beginPath(); c.ellipse(x + ox, y, hr, hr * 0.5, 0, 0, TAU); c.fill();
        }
      }
      // contact shadows of the specimens
      c.globalAlpha = 0.95;
      c.drawImage(shadowCv, g.cBX - g.Rb * 1.45 - 6 * k, g.cBY - g.Rb * 0.42, g.Rb * 2.8, g.Rb * 0.95);
      const fL = g.xFc - g.bay / 2 - 13 * ks, fR = g.xFc + g.bay / 2 + 13 * ks;
      const fd0 = g.dF0 - 7 * ks, fd1 = g.dF0 + g.dF + 7 * ks;
      c.drawImage(shadowCv, fL + DVX * fd0 - 16 * k, g.deckTop - DVY * fd1 - 6 * k, fR - fL + DVX * (fd1 - fd0) + 26 * k, DVY * (fd1 - fd0) + 14 * k);
      c.globalAlpha = 1;
      c.restore();
      // edges and front-face detail
      oboxEdges(c, g.deckL, g.deckR, g.deckTop, 0, D, css(P.ink, 0.5), 1);
      const nr = 5;
      for (let i = 1; i < nr; i++) {
        const x = Math.round(g.deckL + (g.deckR - g.deckL) * i / nr);
        c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillRect(x, g.deckTop + 2, 1, g.deckT - 3);
        c.fillStyle = css(P.ink, 0.08); c.fillRect(x + 1, g.deckTop + 2, 1, g.deckT - 3);
      }
      c.font = FONT;
      if (g.deckT >= 16 && c.measureText('UNIST  SSSM').width + 14 < (g.deckR - g.deckL) / nr) {
        c.textBaseline = 'middle'; c.textAlign = 'center';
        c.fillStyle = css(P.ink, 0.2);
        c.fillText('UNIST  SSSM', (g.deckL + g.deckR) / 2, g.deckTop + g.deckT / 2 + 1);
      }

      // footing beam for the frame
      const ftTop = c.createLinearGradient(fL, 0, fR, 0);
      ftTop.addColorStop(0, css(conc(0.5))); ftTop.addColorStop(1, css(conc(0.72)));
      const ftFront = css(conc(0.34)), ftRight = css(conc(0.46));
      obox(c, fL, fR, g.deckTop - g.footH, g.deckTop, fd0, fd1, ftTop, ftFront, ftRight);
      oboxEdges(c, fL, fR, g.deckTop - g.footH, fd0, fd1, css(conc(1), 0.6), 0.8);
      // anchor bolts on the footing
      const nfb = 4;
      for (let i = 0; i < nfb; i++) {
        const x = fL + DVX * fd0 + (fR - fL) * (0.1 + 0.8 * i / (nfb - 1)), y = g.deckTop - DVY * fd0 - g.footH * 0.45;
        c.fillStyle = css(steel(0.25)); c.beginPath(); c.arc(x, y, Math.max(0.7, 1.6 * ks), 0, TAU); c.fill();
      }
    }

    function buildContainment() {
      const g = G, R = g.R, Hc = g.Hc, hb = g.hb, Rb = g.Rb, er = 0.3, ry = R * er, rby = Rb * er;
      const top = hb + Hc + R, pad = 4;
      const w = 2 * Rb + 2 * pad, h = top + rby + 2 * pad;
      const c = sizeCanvas(contCv, w, h, dpr);
      g.ctW = contCv.width / dpr; g.ctH = contCv.height / dpr;
      g.ctX = g.cBX - Rb - pad; g.ctY = g.cBY - top - pad; g.cHt = top;
      c.setTransform(dpr, 0, 0, dpr, (Rb + pad) * dpr, (top + pad) * dpr);
      const y0 = -hb - Hc;   // dome springing line
      let gr;

      const cylGrad = (r) => {
        const gg = c.createLinearGradient(-r, 0, r, 0);
        for (let i = 0; i <= 14; i++) {
          const xn = -1 + 2 * i / 14, th = Math.asin(clamp(xn, -1, 1));
          const lam = Math.max(0, Math.cos(th - 0.78));
          let col = conc(0.1 + 0.8 * lam + 0.14 * Math.pow(lam, 14));
          if (xn < -0.55) col = mix(col, P.cool, 0.16 * (-xn - 0.55) / 0.45);
          gg.addColorStop(i / 14, css(col));
        }
        return gg;
      };

      // base mat
      c.beginPath();
      c.moveTo(-Rb, -hb); c.lineTo(-Rb, 0); c.ellipse(0, 0, Rb, rby, 0, Math.PI, 0, true);
      c.lineTo(Rb, -hb); c.ellipse(0, -hb, Rb, rby, 0, 0, Math.PI, false); c.closePath();
      c.fillStyle = cylGrad(Rb); c.fill();
      c.fillStyle = css(conc(0.7));
      c.beginPath(); c.ellipse(0, -hb, Rb, rby, 0, 0, TAU); c.fill();

      // cylinder wall
      const body = () => {
        c.beginPath();
        c.moveTo(-R, y0); c.lineTo(-R, -hb); c.ellipse(0, -hb, R, ry, 0, Math.PI, 0, true); c.lineTo(R, y0); c.closePath();
      };
      body(); c.fillStyle = cylGrad(R); c.fill();
      c.save(); body(); c.clip();
      // ambient occlusion at the base, a lift toward the top
      gr = c.createLinearGradient(0, -hb - Hc * 0.35, 0, -hb + ry);
      gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.32)');
      c.fillStyle = gr; c.fillRect(-R, -hb - Hc * 0.35, 2 * R, Hc * 0.35 + ry + 2);
      // horizontal hoop tendons
      const nH = R > 34 ? 9 : 6;
      for (let j = 1; j <= nH; j++) {
        const y = -hb - Hc * j / (nH + 1);
        c.beginPath(); c.ellipse(0, y, R, ry, 0, Math.PI, 0, true);
        c.strokeStyle = 'rgba(0,0,0,0.15)'; c.lineWidth = Math.max(0.6, 1 * ks); c.stroke();
        c.beginPath(); c.ellipse(0, y + Math.max(0.8, 1.1 * ks), R, ry, 0, Math.PI, 0, true);
        c.strokeStyle = css(P.ink, 0.07); c.lineWidth = Math.max(0.5, 0.7 * ks); c.stroke();
      }
      // buttress (tendon anchorage pilaster)
      const tb = 0.62, xb = R * Math.sin(tb), wb = 0.13 * R * Math.cos(tb), yob = ry * Math.cos(tb);
      c.fillStyle = css(conc(0.97));
      c.fillRect(xb - wb / 2, y0 + yob, wb, Hc + 2);
      c.fillStyle = 'rgba(0,0,0,0.28)'; c.fillRect(xb - wb / 2 - Math.max(0.8, 1.4 * ks), y0 + yob, Math.max(0.8, 1.4 * ks), Hc + 2);
      // equipment hatch
      const th = -0.45, hx = R * Math.sin(th), hy = -hb - Hc * 0.24 + ry * Math.cos(th);
      const hrx = 0.12 * R * Math.cos(th), hry = 0.14 * R;
      c.fillStyle = css(conc(0.62)); c.beginPath(); c.ellipse(hx, hy, hrx * 1.35, hry * 1.3, 0, 0, TAU); c.fill();
      c.fillStyle = 'rgba(8,14,22,0.75)'; c.beginPath(); c.ellipse(hx, hy, hrx, hry, 0, 0, TAU); c.fill();
      c.strokeStyle = css(P.ink, 0.35); c.lineWidth = Math.max(0.6, 0.9 * ks);
      c.beginPath(); c.ellipse(hx, hy, hrx, hry, 0, -0.9, 1.3); c.stroke();
      // speckle
      const rnd = mulberry32(911);
      const nsp = Math.round(320 * (R / 56) * (R / 56));
      for (let i = 0; i < nsp; i++) {
        const x = (rnd() * 2 - 1) * R, y = y0 + rnd() * (Hc + ry);
        c.fillStyle = rnd() < 0.5 ? 'rgba(0,0,0,' + (0.05 + rnd() * 0.08).toFixed(3) + ')' : css(P.ink, 0.04 + rnd() * 0.06);
        c.fillRect(x, y, 1, 1);
      }
      c.restore();

      // dome
      const dome = () => {
        c.beginPath();
        c.moveTo(R, y0); c.arc(0, y0, R, 0, Math.PI, true); c.ellipse(0, y0, R, ry, 0, Math.PI, 0, true); c.closePath();
      };
      dome();
      gr = c.createRadialGradient(0.36 * R, y0 - 0.6 * R, 0, 0.2 * R, y0 - 0.2 * R, 1.5 * R);
      gr.addColorStop(0, css(conc(1))); gr.addColorStop(0.2, css(conc(0.86))); gr.addColorStop(0.5, css(conc(0.55)));
      gr.addColorStop(0.8, css(conc(0.28))); gr.addColorStop(1, css(mix(conc(0.14), P.cool, 0.12)));
      c.fillStyle = gr; c.fill();
      c.save(); dome(); c.clip();
      for (const phi of [0.36, 0.72, 1.08]) {
        const cy = y0 - R * Math.sin(phi) * 0.954, rx = R * Math.cos(phi), ryy = ry * Math.cos(phi);
        c.beginPath(); c.ellipse(0, cy, rx, ryy, 0, Math.PI, 0, true);
        c.strokeStyle = 'rgba(0,0,0,0.14)'; c.lineWidth = Math.max(0.5, 0.8 * ks); c.stroke();
      }
      const rnd2 = mulberry32(313);
      for (let i = 0; i < nsp * 0.5; i++) {
        const x = (rnd2() * 2 - 1) * R, y = y0 - rnd2() * R;
        c.fillStyle = rnd2() < 0.5 ? 'rgba(0,0,0,0.08)' : css(P.ink, 0.07);
        c.fillRect(x, y, 1, 1);
      }
      c.restore();
      // ring girder at the springing line
      c.beginPath(); c.ellipse(0, y0, R, ry, 0, Math.PI, 0, true);
      c.strokeStyle = css(conc(1), 0.55); c.lineWidth = Math.max(1, 2.2 * ks); c.stroke();
      c.beginPath(); c.ellipse(0, y0 + Math.max(1.2, 2.2 * ks), R, ry, 0, Math.PI, 0, true);
      c.strokeStyle = 'rgba(0,0,0,0.25)'; c.lineWidth = Math.max(0.6, 1 * ks); c.stroke();
      // key-light rim on the right silhouette
      c.beginPath(); c.arc(0, y0, R - 0.5, -1.35, 0);
      c.lineTo(R - 0.5, -hb);
      c.strokeStyle = css(P.ink, 0.3); c.lineWidth = 1; c.stroke();
    }

    function resize() {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      W = w; H = h;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      readColors(); layout(); readyStyles();
      buildSprites(); buildStatic(); buildDeck(); buildContainment();
      render();
    }

    /* simulation */
    function startQuake(gentle) {
      seed += 1;
      const d = makeRecord(gentle ? 7 : 100 + seed * 13);
      const cb = calibrate(d);
      const gn = Math.min(U3_TARGET / cb.pu3, XG_MAX / cb.pxg);
      rec = d; recGain = gn * (gentle ? 0.5 : 1); recT = 0;
      playing = true; fadeOut = false; fadeMul = 1; peak = 0;
      return cb;
    }
    function stopPlay() { playing = false; fadeOut = false; }

    function push() {
      accB[head] = Math.tanh(S.ag / ACC_FS);
      drB[head] = Math.tanh(S.u3 / DRIFT_FS);
      gX[head] = S.xg; g1[head] = S.u1; g2[head] = S.u2; g3[head] = S.u3;
      head = (head + 1) % NS;
      if (count < NS) count++;
      if (Math.abs(S.ag) < ACC_FS * 0.004 && Math.abs(S.u3) < 0.05) quiet++; else quiet = 0;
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
      let a = ws * ws * (cmd - S.xg) - 2 * zs * ws * S.vg;
      if (dragging) {
        handF += (handT - handF) * HAND_A;
        a += WH * WH * (handF - S.xg) - 2 * ZH * WH * S.vg;
      }
      S.vg += a * h; S.xg += S.vg * h; S.ag = a;
      stepStruct(S, a, h);
      const r = Math.abs(satRoof(S.u3));
      if (r > peak) peak = r;
      clock += h;
      sampleAcc += h;
      if (sampleAcc >= SAMPLE_DT) { sampleAcc -= SAMPLE_DT; push(); }
    }

    function advance(dt) {
      if (autoplay) { autoT -= dt; if (autoT <= 0) { autoplay = false; startQuake(true); } }
      accT += dt;
      let n = 0;
      while (accT >= H_SUB && n < 60) { accT -= H_SUB; substep(H_SUB); n++; }
      const target = Math.min(1, Math.abs(S.ag) / ACC_FS);
      act += (target - act) * (1 - Math.exp(-dt / (target > act ? 0.04 : 0.35)));
      const bt = playing ? 1 : 0;
      beacon += (bt - beacon) * (1 - Math.exp(-dt / (bt > beacon ? 0.12 : 0.6)));
      if (!rm) beaconPh += dt * TAU * 1.15;
      if (beacon < 0.002 && !playing) beacon = 0;
      if (act < 0.002) act = 0;
    }

    function busy() {
      if (rm && !engaged) return false;
      if (dragging || playing || autoplay) return true;
      if (playMix > 0.002 || beacon > 0 || act > 0) return true;
      const e = S.xg * S.xg + S.vg * S.vg * 0.01 + S.u1 * S.u1 + S.u2 * S.u2 + S.u3 * S.u3 +
        (S.v1 * S.v1 + S.v2 * S.v2 + S.v3 * S.v3) * 0.01 + S.uc * S.uc * 20;
      if (e > 4e-4) return true;
      return quiet < STRIP_N + 4;
    }

    function updateUI() {
      const t = 'Peak drift ' + (peak / FRAME_HREF * 100 / DRIFT_EXAG).toFixed(1) + '%';
      if (t !== roText) { roText = t; ro.textContent = t; }
      const st = playing && !fadeOut ? 'stop' : 'shake';
      if (st !== btnState) {
        btnState = st;
        btn.textContent = st === 'stop' ? 'Stop' : 'Shake';
        btn.className = st === 'stop' ? 'fx-btn ghost' : 'fx-btn';
        btn.setAttribute('aria-label', st === 'stop' ? 'Stop the ground motion' : 'Run a synthetic ground motion');
      }
    }

    function frame(now) {
      raf = 0;
      if (!onScreen || !docVisible) { lastT = 0; return; }
      let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
      lastT = now;
      dt = clamp(dt, 0, 0.05);
      advance(dt);
      render();
      updateUI();
      if (busy()) raf = requestAnimationFrame(frame);
      else lastT = 0;
    }
    function kick() {
      if (!raf && onScreen && docVisible && W && busy()) { lastT = 0; raf = requestAnimationFrame(frame); }
    }

    /* rendering */
    function colPath(c, x, d0, d1, d2, d3, y0, y1, y2, y3) {
      c.moveTo(x + d0, y0);
      let m = (y1 - y0) / 3; c.bezierCurveTo(x + d0, y0 + m, x + d1, y1 - m, x + d1, y1);
      m = (y2 - y1) / 3; c.bezierCurveTo(x + d1, y1 + m, x + d2, y2 - m, x + d2, y2);
      m = (y3 - y2) / 3; c.bezierCurveTo(x + d2, y2 + m, x + d3, y3 - m, x + d3, y3);
    }
    function colSeg(c, x, da, db, ya, yb) {
      const m = (yb - ya) / 3;
      c.moveTo(x + da, ya); c.bezierCurveTo(x + da, ya + m, x + db, yb - m, x + db, yb);
    }

    const sens = new Float32Array(3);
    function drawSensor(c, x, y, a) {
      const s = Math.max(1.6, 3 * ks), e = clamp(Math.abs(a) / (1.6 * ACC_FS), 0, 1);
      c.globalCompositeOperation = 'lighter';
      c.globalAlpha = 0.18 + 0.82 * e;
      const r = s * 4.5;
      c.drawImage(glowCv, x - r, y - s - r, 2 * r, 2 * r);
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
      c.fillStyle = G.cAcc; c.fillRect(x - s, y - 1.4 * s, 2 * s, 1.4 * s);
      c.fillStyle = G.cAccSoft; c.fillRect(x - s, y - 1.4 * s, 2 * s, Math.max(0.6, 0.4 * s));
    }

    function drawFrame(c, d0, d1, d2, d3) {
      const g = G, y0 = g.fy0, y1 = g.fy1, y2 = g.fy2, y3 = g.fy3, bx = g.bx, by = g.by;
      const cw = g.colW, sT = g.slabT;
      c.lineCap = 'butt';
      const rw = cw * DVX * 1.1, ro = cw / 2 + rw / 2 - 0.25;   // right face of a square column
      // back columns
      c.beginPath();
      colPath(c, g.fx0 + bx + ro * 0.5, d0, d1, d2, d3, y0 + by, y1 + by, y2 + by, y3 + by);
      colPath(c, g.fx1 + bx + ro * 0.5, d0, d1, d2, d3, y0 + by, y1 + by, y2 + by, y3 + by);
      c.strokeStyle = g.cColBack; c.lineWidth = cw + rw; c.stroke();
      // slab tops and right sides
      const xa = g.fx0 - g.ov, xb = g.fx1 + g.ov;
      for (let j = 1; j <= 3; j++) {
        const d = j === 1 ? d1 : j === 2 ? d2 : d3, y = j === 1 ? y1 : j === 2 ? y2 : y3;
        c.beginPath();
        c.moveTo(xa + d, y); c.lineTo(xb + d, y); c.lineTo(xb + d + bx, y + by); c.lineTo(xa + d + bx, y + by); c.closePath();
        c.fillStyle = g.cSlabTop; c.fill();
        c.beginPath();
        c.moveTo(xb + d, y); c.lineTo(xb + d + bx, y + by); c.lineTo(xb + d + bx, y + by + sT); c.lineTo(xb + d, y + sT); c.closePath();
        c.fillStyle = g.cSlabSide; c.fill();
      }
      // front columns: lit right face, front face, crisp edges
      c.beginPath();
      colPath(c, g.fx0 + ro, d0, d1, d2, d3, y0, y1, y2, y3);
      colPath(c, g.fx1 + ro, d0, d1, d2, d3, y0, y1, y2, y3);
      c.strokeStyle = g.cColLit; c.lineWidth = rw; c.stroke();
      c.beginPath();
      colPath(c, g.fx0, d0, d1, d2, d3, y0, y1, y2, y3);
      colPath(c, g.fx1, d0, d1, d2, d3, y0, y1, y2, y3);
      c.strokeStyle = g.cColMid; c.lineWidth = cw; c.stroke();
      const ew = Math.max(0.6, 0.7 * ks);
      c.beginPath();
      colPath(c, g.fx0 + cw / 2 - ew / 2, d0, d1, d2, d3, y0, y1, y2, y3);
      colPath(c, g.fx1 + cw / 2 - ew / 2, d0, d1, d2, d3, y0, y1, y2, y3);
      c.strokeStyle = g.cSlabEdge; c.lineWidth = ew; c.stroke();
      c.beginPath();
      colPath(c, g.fx0 - cw / 2 + ew / 2, d0, d1, d2, d3, y0, y1, y2, y3);
      colPath(c, g.fx1 - cw / 2 + ew / 2, d0, d1, d2, d3, y0, y1, y2, y3);
      c.strokeStyle = g.cColDark; c.lineWidth = ew; c.stroke();
      // storeys that drift hard glow (illustrative damage cue)
      c.globalCompositeOperation = 'lighter';
      for (let j = 1; j <= 3; j++) {
        const da = j === 1 ? d0 : j === 2 ? d1 : d2, db = j === 1 ? d1 : j === 2 ? d2 : d3;
        const ya = j === 1 ? y0 : j === 2 ? y1 : y2, yb = j === 1 ? y1 : j === 2 ? y2 : y3;
        const drift = Math.abs(db - da) / g.hs;
        const al = clamp((drift - 0.07) / 0.12, 0, 1);
        if (al < 0.02) continue;
        c.beginPath();
        colSeg(c, g.fx0, da, db, ya, yb); colSeg(c, g.fx1, da, db, ya, yb);
        c.globalAlpha = al * 0.7; c.strokeStyle = g.cAcc; c.lineWidth = cw * 0.5; c.stroke();
      }
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
      // slab fronts (beams)
      for (let j = 1; j <= 3; j++) {
        const d = j === 1 ? d1 : j === 2 ? d2 : d3, y = j === 1 ? y1 : j === 2 ? y2 : y3;
        c.fillStyle = g.cSlabFront; c.fillRect(xa + d, y, xb - xa, sT);
        c.fillStyle = g.cSlabEdge; c.fillRect(xa + d, y, xb - xa, Math.max(0.7, 0.9 * ks));
      }
      // accelerometers on each floor
      for (let j = 1; j <= 3; j++) {
        const d = j === 1 ? d1 : j === 2 ? d2 : d3, y = j === 1 ? y1 : j === 2 ? y2 : y3;
        drawSensor(c, (xa + xb) / 2 + d + DVX * 13 * ks, y - DVY * 13 * ks, sens[j - 1]);
      }
    }

    function drawGhosts(c, now3) {
      const g = G, lags = [4, 8, 13, 19], alphas = [0.34, 0.2, 0.11, 0.06];
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = g.cAcc; c.lineWidth = Math.max(1, 1.3 * ks); c.lineCap = 'round';
      for (let n = 0; n < lags.length; n++) {
        const L = lags[n];
        if (count <= L) break;
        const i = (head - 1 - L + NS) % NS;
        const tx = softLim(gX[i], TX_LIM) * k;
        const s3 = satRoof(g3[i]), sc = Math.abs(g3[i]) > 1e-6 ? s3 / g3[i] : 1;
        const d1 = tx + g1[i] * sc * ks, d2 = tx + g2[i] * sc * ks, d3 = tx + s3 * ks;
        const w = clamp(Math.abs(d3 - now3) / 5, 0, 1);
        if (w < 0.03) continue;
        c.globalAlpha = alphas[n] * w;
        c.beginPath();
        colPath(c, g.fx0, tx, d1, d2, d3, g.fy0, g.fy1, g.fy2, g.fy3);
        colPath(c, g.fx1, tx, d1, d2, d3, g.fy0, g.fy1, g.fy2, g.fy3);
        const xa = g.fx0 - g.ov, xb = g.fx1 + g.ov;
        c.moveTo(xa + d1, g.fy1); c.lineTo(xb + d1, g.fy1);
        c.moveTo(xa + d2, g.fy2); c.lineTo(xb + d2, g.fy2);
        c.moveTo(xa + d3, g.fy3); c.lineTo(xb + d3, g.fy3);
        c.lineTo(xb + d3 + g.bx, g.fy3 + g.by); c.lineTo(xa + d3 + g.bx, g.fy3 + g.by); c.lineTo(xa + d3, g.fy3);
        c.stroke();
      }
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
    }

    function drawStrip(c) {
      const g = G, x0 = g.sxa, x1 = g.sxb, yc = g.syc, amp = g.samp;
      const pps = (x1 - x0) / STRIP_N, ph = sampleAcc / SAMPLE_DT;
      // one tick per second, scrolling with the record
      c.fillStyle = g.cTick;
      const tf = clock % 1;
      for (let s = 0; s < STRIP_SEC + 1; s++) {
        const x = x1 - (tf + s) * 60 * pps;
        if (x < x0) break;
        c.fillRect(Math.round(x), g.sy1 - 6, 1, 3);
      }
      const n = Math.min(count, STRIP_N);
      const accNow = Math.tanh(S.ag / ACC_FS), drNow = Math.tanh(S.u3 / DRIFT_FS);
      // roof drift (faint)
      c.beginPath(); c.moveTo(x1, yc - drNow * amp);
      for (let i = 0; i < n; i++) {
        const x = x1 - (ph + i) * pps;
        if (x < x0) break;
        c.lineTo(x, yc - drB[(head - 1 - i + NS) % NS] * amp);
      }
      c.strokeStyle = g.drGrad; c.lineWidth = 1.25; c.lineJoin = 'round'; c.stroke();
      // table acceleration: glow pass, then the line
      c.beginPath(); c.moveTo(x1, yc - accNow * amp);
      for (let i = 0; i < n; i++) {
        const x = x1 - (ph + i) * pps;
        if (x < x0) break;
        c.lineTo(x, yc - accB[(head - 1 - i + NS) % NS] * amp);
      }
      c.strokeStyle = g.accGrad;
      c.globalCompositeOperation = 'lighter'; c.globalAlpha = 0.22; c.lineWidth = 4.5; c.stroke();
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1; c.lineWidth = 1.5; c.stroke();
      // pen
      const py = yc - accNow * amp;
      c.globalCompositeOperation = 'lighter';
      c.globalAlpha = 0.35 + 0.65 * act;
      c.drawImage(glowCv, x1 - 11, py - 11, 22, 22);
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
      c.fillStyle = g.cAcc; c.beginPath(); c.arc(x1, py, 2.2, 0, TAU); c.fill();
      // legend
      c.drawImage(labelCv, g.sx0 + 4, g.sy0 + 4, g.lbW, g.lbH);
    }

    function render() {
      if (!W) return;
      const c = ctx, g = G;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
      c.drawImage(stat, 0, 0);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      const tx = softLim(S.xg, TX_LIM) * k;

      // warning beacon: a sweeping wash on the wall, and the lit dome
      if (RIG && beacon > 0.005) {
        const face = rm ? 0.7 : 0.5 + 0.5 * Math.cos(beaconPh);
        const sx = g.bcX + (rm ? 0 : Math.sin(beaconPh)) * 130 * k;
        c.globalCompositeOperation = 'lighter';
        c.globalAlpha = beacon * (0.06 + 0.16 * face);
        c.drawImage(glowCv, sx - 140 * k, g.bcY - 110 * k, 280 * k, 170 * k);
        c.globalAlpha = beacon * (0.5 + 0.5 * (1 - face));
        const fr = Math.max(9, 18 * k);
        c.drawImage(glowCv, g.bcX - fr, g.bcY - g.bcR - fr, fr * 2, fr * 2);
        c.globalCompositeOperation = 'source-over';
        c.globalAlpha = beacon;
        c.fillStyle = g.cAcc;
        c.beginPath(); c.arc(g.bcX, g.bcY - g.bcR * 0.9, g.bcR, Math.PI, 0); c.closePath(); c.fill();
        c.globalAlpha = 1;
      }

      // actuator rod (the deck hides its far end) and its glow
      if (RIG) {
      const rx1 = g.rodEnd + tx;
      if (rx1 > g.xb1) {
        c.fillStyle = g.rodGrad; c.fillRect(g.xb1, g.yAct - g.rR, rx1 - g.xb1, 2 * g.rR);
      }
      // actuator glow
      c.globalCompositeOperation = 'lighter';
      const ga = 0.14 + 0.86 * act;
      c.globalAlpha = ga;
      const gr = Math.max(8, 20 * k);
      c.drawImage(glowCv, g.bandX - gr, g.yAct - gr, gr * 2, gr * 2);
      c.globalAlpha = 0.45 + 0.55 * Math.max(act, beacon * 0.6);
      const lr = Math.max(5, 8 * k);
      c.drawImage(glowCv, g.ledX - lr, g.ledY - lr, lr * 2, lr * 2);
      c.globalCompositeOperation = 'source-over';
      c.globalAlpha = 0.35 + 0.65 * act;
      c.fillStyle = g.cAccSoft;
      c.fillRect(g.bandX - Math.max(1, 1.5 * k), g.yAct - g.rA, Math.max(2, 3 * k), 2 * g.rA);
      c.globalAlpha = 1;
      }

      // deck, carrying shadows and the frame's footing
      c.drawImage(deckCv, g.dkX + tx, g.dkY, g.dkW, g.dkH);
      if (hover || dragging) {
        const a = dragging ? 0.9 : 0.55, D = g.D;
        c.globalAlpha = a;
        c.strokeStyle = g.cAcc; c.lineWidth = 1.25; c.lineJoin = 'round';
        c.beginPath();
        c.moveTo(g.deckL + tx, g.deckTop + 0.5); c.lineTo(g.deckR + tx, g.deckTop + 0.5);
        c.lineTo(g.deckR + tx + DVX * D, g.deckTop - DVY * D + 0.5); c.lineTo(g.deckL + tx + DVX * D, g.deckTop - DVY * D + 0.5); c.closePath();
        c.stroke();
        const cy = g.deckTop + g.deckT / 2, cs = Math.max(2.5, Math.min(5, g.deckT * 0.22));
        c.lineWidth = 1.6; c.lineCap = 'round';
        c.beginPath();
        for (let i = 0; i < 2; i++) {
          const xl = g.deckL + tx + 10 * k + i * cs * 1.3, xr = g.deckR + tx - 10 * k - i * cs * 1.3;
          c.moveTo(xl + cs * 0.6, cy - cs); c.lineTo(xl, cy); c.lineTo(xl + cs * 0.6, cy + cs);
          c.moveTo(xr - cs * 0.6, cy - cs); c.lineTo(xr, cy); c.lineTo(xr - cs * 0.6, cy + cs);
        }
        c.stroke();
        c.globalAlpha = 1;
      }

      // containment: a rigid shell leaning by its (small) relative drift
      const sh = -(S.uc * ks * CONT_EXAG) / g.cHt;
      c.setTransform(dpr, 0, dpr * sh, dpr, -dpr * sh * g.cBY, 0);
      c.drawImage(contCv, g.ctX + tx, g.ctY, g.ctW, g.ctH);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);

      // frame: first-mode-dominated drift, shape saturates gracefully at large amplitude
      const s3 = satRoof(S.u3), sc = Math.abs(S.u3) > 1e-6 ? s3 / S.u3 : 1;
      const d1 = tx + S.u1 * sc * ks, d2 = tx + S.u2 * sc * ks, d3 = tx + s3 * ks;
      const f1 = KS * S.u1 + CB * S.v1, f2 = KS * (S.u2 - S.u1) + CB * (S.v2 - S.v1), f3 = KS * (S.u3 - S.u2) + CB * (S.v3 - S.v2);
      sens[0] = f2 - f1; sens[1] = f3 - f2; sens[2] = -f3;
      drawGhosts(c, d3);
      drawFrame(c, tx, d1, d2, d3);
      // accelerometer on the containment's crown
      const ca = -(WC * WC * S.uc + 2 * ZC * WC * S.vc);
      drawSensor(c, g.cBX + tx + S.uc * ks * CONT_EXAG, g.cBY - g.cHt - 0.5, ca);

      drawStrip(c);
    }

    /* input */
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest && e.target.closest('button, input, a')) return;
      engaged = true; autoplay = false;
      dragging = true; pid = e.pointerId; grabX = e.clientX;
      handBase = S.xg; handT = S.xg; handF = S.xg;
      if (!playing) peak = 0;
      try { el.setPointerCapture(pid); } catch (err) { /* ignore */ }
      canvas.style.cursor = 'grabbing';
      kick();
    });
    const setHover = (v) => { if (v !== hover) { hover = v; if (!raf) render(); } };
    el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') setHover(true); });
    el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') setHover(false); });
    el.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== pid) return;
      const raw = (e.clientX - grabX) / Math.max(0.2, k);
      handT = handBase + HAND_LIM * Math.tanh(raw * HAND_GAIN / HAND_LIM);
    });
    const endDrag = (e) => {
      if (!dragging || (e && e.pointerId !== pid)) return;
      dragging = false; pid = -1;
      canvas.style.cursor = 'grab';
      kick();
    };
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
    el.addEventListener('lostpointercapture', endDrag);

    btn.addEventListener('click', () => {
      engaged = true; autoplay = false;
      if (playing && !fadeOut) fadeOut = true;
      else startQuake(false);
      updateUI();
      kick();
    });

    /* lifecycle */
    if (rm) {
      // A still frame: the instant of peak drift in a strong record, with its trace behind it.
      const cb = startQuake(false);
      const steps = Math.round(cb.tpk * 60);
      for (let i = 0; i < steps; i++) advance(1 / 60);
      stopPlay(); act = Math.min(act, 0.6);
    }
    updateUI();

    if ('ResizeObserver' in window) new ResizeObserver(() => { resize(); kick(); }).observe(el);
    else window.addEventListener('resize', () => { resize(); kick(); });
    resize();

    if ('IntersectionObserver' in window) {
      new IntersectionObserver((es) => {
        onScreen = es[es.length - 1].isIntersecting;
        if (onScreen) kick();
      }, { threshold: 0 }).observe(el);
    } else { onScreen = true; kick(); }
    document.addEventListener('visibilitychange', () => {
      docVisible = !document.hidden;
      if (docVisible) kick();
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (W) { buildSprites(); buildDeck(); if (!raf) render(); } });
  }

  // With WebGL2 the three.js version (assets/fx/shake3d.js) takes over and calls FX2D.shake(el)
  // if three.js or a WebGL context fails. If shake3d.js never claims a node at all (failed to
  // load), mount the 2D figure after the page has loaded so the card is never blank.
  function mountOnce(el) {
    if (el.dataset.fxMounted) return;
    el.dataset.fxMounted = '2d';
    mount(el);
  }
  window.FX2D = window.FX2D || {};
  window.FX2D.shake = mountOnce;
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
