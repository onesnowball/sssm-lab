/* Self-healing cement composite: interactive figure for [data-fx="heal"].
   Drag across the slab to crack it. Microcapsules the crack passes through rupture, and the
   healing agent wicks along the crack (capillary flow), fills it and cures into a pale seam.
   Idle for a few seconds and it demonstrates itself. Plain canvas 2D, no dependencies.
   With WebGL2 the three.js version (assets/fx/heal3d.js) takes the figure and only calls this
   one, as FX2D.heal(el), if three.js or a WebGL context fails. */
(() => {
  'use strict';
  const nodes = document.querySelectorAll('[data-fx="heal"]');
  if (!nodes.length) return;

  const TAU = Math.PI * 2;
  const MAXV = 640;          // vertices per crack
  const BRV = 26;            // vertices per branch
  const MAX_ACTIVE = 6;      // cracks animating at once
  const MAX_SEAMS = 3;       // healed seams kept on the slab
  const POOL = 260;          // particles
  const GLOW_T = 1.8;        // s, decay of the fresh-agent glow
  const SEAM_FLOOR = 0.22;   // old seams stay this visible
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const lerp = (a, b, k) => a + (b - a) * k;
  const smooth = (e0, e1, x) => { const k = clamp01((x - e0) / (e1 - e0)); return k * k * (3 - 2 * k); };
  const ease3 = (k) => 1 - (1 - k) * (1 - k) * (1 - k);
  const easeBack = (k) => { const m = k - 1; return 1 + 2.70158 * m * m * m + 1.70158 * m * m; };
  const wrapA = (a) => { while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU; return a; };
  const rand = (a, b) => a + (b - a) * Math.random();

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let q = Math.imul(a ^ (a >>> 15), 1 | a);
      q = (q + Math.imul(q ^ (q >>> 7), 61 | q)) ^ q;
      return ((q ^ (q >>> 14)) >>> 0) / 4294967296;
    };
  }
  function parseColor(s, fb) {
    s = (s || '').trim();
    if (s[0] === '#') {
      let h = s.slice(1);
      if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
      const n = parseInt(h.slice(0, 6), 16);
      if (h.length >= 6 && !isNaN(n)) return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const m = s.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && p.every((v) => !isNaN(v))) return [p[0], p[1], p[2]];
    }
    return fb.slice();
  }
  const mixc = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  const mulc = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const css = (c, a) => {
    const r = clamp(Math.round(c[0]), 0, 255), g = clamp(Math.round(c[1]), 0, 255), b = clamp(Math.round(c[2]), 0, 255);
    return a == null || a >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${Math.max(0, a).toFixed(3)})`;
  };
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w)); c.height = Math.max(1, Math.ceil(h));
    return c;
  }
  function rr(g, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    g.beginPath();
    g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.arcTo(x + w, y, x + w, y + r, r);
    g.lineTo(x + w, y + h - r); g.arcTo(x + w, y + h, x + w - r, y + h, r);
    g.lineTo(x + r, y + h); g.arcTo(x, y + h, x, y + h - r, r);
    g.lineTo(x, y + r); g.arcTo(x, y, x + r, y, r); g.closePath();
  }
  function glowSprite(c, hot) {
    const N = 64, cv = makeCanvas(N, N), g = cv.getContext('2d');
    const gr = g.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N / 2);
    if (hot) {
      gr.addColorStop(0, 'rgba(255,255,255,1)');
      gr.addColorStop(0.16, css(mixc(c, [255, 255, 255], 0.55), 0.85));
      gr.addColorStop(0.42, css(c, 0.26));
      gr.addColorStop(1, css(c, 0));
    } else {
      gr.addColorStop(0, css(c, 0.9));
      gr.addColorStop(0.22, css(c, 0.48));
      gr.addColorStop(0.5, css(c, 0.13));
      gr.addColorStop(1, css(c, 0));
    }
    g.fillStyle = gr; g.fillRect(0, 0, N, N);
    return cv;
  }

  // Aggregate tones (weighted by repetition): granite, sandstone, basalt, limestone, ochre, blue-grey, warm grey.
  const PAL = [
    [150, 146, 140], [150, 146, 140], [150, 146, 140],
    [172, 158, 136], [172, 158, 136],
    [86, 84, 82], [86, 84, 82],
    [196, 188, 174],
    [150, 124, 102],
    [114, 122, 133], [114, 122, 133],
    [126, 120, 112], [126, 120, 112],
  ];
  const FLAKES = ['rgba(28,28,32,0.42)', 'rgba(236,232,222,0.34)', 'rgba(212,166,142,0.30)', 'rgba(20,24,30,0.32)'];

  function mount(el, idx) {
    // ── DOM ─────────────────────────────────────────────
    const id = 'fx-heal-' + idx;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    el.appendChild(canvas);
    const ctx = canvas.getContext('2d');

    const hint = document.createElement('div');
    hint.className = 'fx-hint';
    hint.textContent = 'Drag across the slab to crack it';
    hint.style.transition = 'opacity .6s';
    el.appendChild(hint);

    const ui = document.createElement('div');
    ui.className = 'fx-ui';
    const readout = document.createElement('span');
    readout.className = 'fx-readout';
    readout.id = id + '-readout';
    readout.textContent = 'Slab intact';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fx-btn ghost';
    btn.id = id + '-crack';
    btn.textContent = 'Crack it';
    btn.setAttribute('aria-label', 'Crack the slab and watch it heal');
    btn.style.marginLeft = 'auto';
    ui.appendChild(readout); ui.appendChild(btn);
    el.appendChild(ui);

    // ── state ───────────────────────────────────────────
    let reduced = !!(mq && mq.matches);
    let W = 0, H = 0, dpr = 1, CW = 0, CH = 0, built = false;
    const S = { x0: 0, y0: 0, x1: 0, y1: 0, w: 1, h: 1, r: 6 };
    let u = 4, us = 4, rcMean = 4;
    let C = null;
    const seed = 0x5eed1 + idx * 977;
    let stones = [], caps = [];
    let grid = [], gcols = 1, grows = 1, GCELL = 24, gmaxR = 1;
    let paste = null, pctx = null, base = null, bctx = null, scratch = null, sctx = null, atlas = null, grainTile = null;
    let glowSpr = null, hotSpr = null, ovSheen = null, ovVig = null, ovBevel = null;
    const active = [], seams = [];
    let focus = null;
    let t = 0;
    let lastInteraction = -1e9, lastBake = -1e9, autoCount = 0, userTouched = false;
    let D0 = Infinity, D1 = Infinity, D2 = -Infinity, D3 = -Infinity; // dirty rect, css px
    const pool = [];
    for (let i = 0; i < POOL; i++) pool.push({ on: false, k: 0, x: 0, y: 0, vx: 0, vy: 0, life: 0, max: 1, size: 1, c: null, src: null, dir: 1, lag: 1, off: 0 });
    let poolIdx = 0;
    const flashes = [], rings = [];
    for (let i = 0; i < 12; i++) { flashes.push({ on: false, x: 0, y: 0, t0: 0, size: 1 }); rings.push({ on: false, x: 0, y: 0, t0: 0, r0: 1, r1: 2 }); }
    const hover = { on: false, x: 0, y: 0 };
    const ptr = { down: false, id: -1, sx: 0, sy: 0, moved: false, crack: null, type: '', t0: 0 };
    let lastText = '';
    let PX = 0, PY = 0, PNX = 0, PNY = 1, PW = 0, PS = 1;
    const NB = [];

    // ── colors & layout ─────────────────────────────────
    function readColors() {
      const cs = getComputedStyle(el);
      const g = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
      const accent = g('--fx-accent', [61, 220, 151]);
      const bg = g('--fx-bg', [12, 28, 44]);
      const muted = g('--fx-muted', [143, 164, 182]);
      const concrete = g('--fx-concrete', [207, 200, 187]);
      const white = [255, 255, 255];
      const cured = mulc(mixc(concrete, accent, 0.32), 0.78);
      const freshTop = mixc(accent, white, 0.2);
      const fresh = [];
      for (let q = 0; q <= 16; q++) fresh.push(css(mixc(cured, freshTop, q / 16)));
      C = {
        accent, bg, muted, concrete, cured, fresh,
        curedS: css(cured), accentS: css(accent), bgS: css(bg), mutedS: css(muted),
        hot: css(mixc(accent, white, 0.7)), shell: css(mixc(accent, white, 0.62)),
        hi: css(concrete, 0.42), shadow: 'rgba(0,0,0,0.5)', void: 'rgb(8,10,12)', voidMicro: 'rgba(8,10,12,0.8)',
        dust: css(mulc(concrete, 0.9)),
      };
    }
    function layout() {
      const side = clamp(Math.round(W * 0.034), 12, 24);
      const top = W < 420 ? 38 : 46;
      S.x0 = side; S.x1 = W - side; S.y0 = top; S.y1 = Math.max(top + 60, H - 62);
      S.w = S.x1 - S.x0; S.h = S.y1 - S.y0; S.r = W < 420 ? 5 : 7;
      u = Math.sqrt(S.w * S.h) / 100;
      us = Math.max(u, 2.6);
    }
    // key light from the upper right
    function lightAt(x, y) {
      const nx = (x - S.x0) / S.w, ny = (y - S.y0) / S.h;
      const dx = nx - 0.88, dy = ny - 0.05;
      return 0.6 + 0.3 * (0.55 * nx + 0.45 * (1 - ny)) + 0.2 * Math.exp(-(dx * dx + dy * dy) / 0.22);
    }
    const pasteC = (lf) => mulc(C.concrete, 0.46 * lf);

    // ── spatial grid (stones + capsules) ───────────────
    const gx = (x) => clamp(Math.floor((x - S.x0 + 48) / GCELL), 0, gcols - 1);
    const gy = (y) => clamp(Math.floor((y - S.y0 + 48) / GCELL), 0, grows - 1);
    function gridInit() {
      GCELL = Math.max(16, Math.round(us * 4.5));
      gcols = Math.ceil((S.w + 96) / GCELL) + 1; grows = Math.ceil((S.h + 96) / GCELL) + 1;
      grid = new Array(gcols * grows);
      for (let i = 0; i < grid.length; i++) grid[i] = [];
      gmaxR = 1;
    }
    function gridAdd(s) { grid[gy(s.y) * gcols + gx(s.x)].push(s); if (s.rmax > gmaxR) gmaxR = s.rmax; }
    function neighbors(x, y, rad) {
      NB.length = 0;
      const r = rad + gmaxR;
      const c0 = gx(x - r), c1 = gx(x + r), r0 = gy(y - r), r1 = gy(y + r);
      for (let j = r0; j <= r1; j++) for (let i = c0; i <= c1; i++) {
        const cell = grid[j * gcols + i];
        for (let k = 0; k < cell.length; k++) NB.push(cell[k]);
      }
      return NB;
    }

    // ── aggregate shapes ───────────────────────────────
    function makeShape(R, r, angular) {
      const n = angular ? 6 + Math.floor(r() * 4) : 16;
      const ang = new Float32Array(n), rad = new Float32Array(n);
      const a2 = r() * 0.2, p2 = r() * TAU, a3 = r() * 0.09, p3 = r() * TAU, off = r() * TAU;
      let rmax = 0;
      for (let k = 0; k < n; k++) {
        const th = off + (k + (angular ? (r() - 0.5) * 0.45 : 0)) / n * TAU;
        const rv = R * (1 + a2 * Math.cos(2 * th + p2) + a3 * Math.cos(3 * th + p3) + (r() - 0.5) * (angular ? 0.22 : 0.05));
        ang[k] = th; rad[k] = rv; if (rv > rmax) rmax = rv;
      }
      return { cap: false, R, n, ang, rad, rmax, angular };
    }
    // radius of the (polygonal) outline in direction th
    function shapeR(s, th) {
      const n = s.n, A = s.ang, Rr = s.rad, a0 = A[0];
      let q = (th - a0) % TAU; if (q < 0) q += TAU; q += a0;
      let k = n - 1;
      for (let j = 1; j < n; j++) if (q < A[j]) { k = j - 1; break; }
      const t1 = A[k], r1 = Rr[k];
      const t2 = k === n - 1 ? a0 + TAU : A[k + 1], r2 = k === n - 1 ? Rr[0] : Rr[k + 1];
      const den = r1 * Math.sin(q - t1) + r2 * Math.sin(t2 - q);
      return den > 1e-6 ? (r1 * r2 * Math.sin(t2 - t1)) / den : Math.min(r1, r2);
    }
    function shapePath(g, s) {
      const n = s.n, A = s.ang, Rr = s.rad;
      const lx = Math.cos(A[n - 1]) * Rr[n - 1], ly = Math.sin(A[n - 1]) * Rr[n - 1];
      const fx = Math.cos(A[0]) * Rr[0], fy = Math.sin(A[0]) * Rr[0];
      g.beginPath(); g.moveTo((lx + fx) / 2, (ly + fy) / 2);
      for (let k = 0; k < n; k++) {
        const k2 = (k + 1) % n;
        const cx = Math.cos(A[k]) * Rr[k], cy = Math.sin(A[k]) * Rr[k];
        const mx = (cx + Math.cos(A[k2]) * Rr[k2]) / 2, my = (cy + Math.sin(A[k2]) * Rr[k2]) / 2;
        if (s.angular) g.arcTo(cx, cy, mx, my, s.R * 0.16); else g.quadraticCurveTo(cx, cy, mx, my);
      }
      g.closePath();
    }

    // ── scene ───────────────────────────────────────────
    function genScene() {
      const sr = mulberry32(seed);
      gridInit();
      stones = []; caps = [];
      const area = S.w * S.h;
      function fits(x, y, sh, gap) {
        const nb = neighbors(x, y, sh.rmax + gap);
        for (let k = 0; k < nb.length; k++) {
          const o = nb[k];
          const dx = x - o.x, dy = y - o.y, lim = o.rmax + sh.rmax + gap, d2 = dx * dx + dy * dy;
          if (d2 >= lim * lim) continue;
          const d = Math.sqrt(d2);
          if (d < 1e-3) return false;
          const a = Math.atan2(dy, dx);
          const ro = o.cap ? o.r + 1 : shapeR(o, a);
          const rn = sh.cap ? sh.r : shapeR(sh, a + Math.PI);
          if (d < ro + rn + gap) return false;
        }
        return true;
      }
      function addStone(x, y, sh) {
        const lf = lightAt(x, y);
        const tone = mulc(PAL[Math.floor(sr() * PAL.length)], lf * 0.8 * (0.88 + sr() * 0.22));
        const s = {
          cap: false, x, y, R: sh.R, n: sh.n, ang: sh.ang, rad: sh.rad, rmax: sh.rmax, angular: sh.angular, tone,
          seed: (sr() * 4294967295) >>> 0, speck: 0.35 + sr() * 1.3, banded: sr() < 0.22, vein: sr() < 0.18,
          flake: FLAKES[Math.floor(sr() * FLAKES.length)],
          sx: 0, sy: 0, tx: 0, ty: 0, ox: 0, oy: 0, ix: 0, iy: 0, fx: 0, fy: 0, half: 0, sz: 0, ax: 0, ay: 0,
        };
        stones.push(s); gridAdd(s);
      }
      function fillClass(cov, rmin, rmax, gapK) {
        let acc = 0, fails = 0;
        while (acc < cov * area && fails < 150) {
          const R = rmin + (rmax - rmin) * Math.pow(sr(), 1.5);
          const sh = makeShape(R, sr, sr() < 0.62);
          let placed = false;
          for (let k = 0; k < 28; k++) {
            const x = S.x0 - R * 0.4 + sr() * (S.w + R * 0.8);
            const y = S.y0 - R * 0.4 + sr() * (S.h + R * 0.8);
            if (fits(x, y, sh, 0.8 + R * gapK)) { addStone(x, y, sh); acc += Math.PI * R * R; placed = true; break; }
          }
          if (!placed) fails++;
        }
      }
      fillClass(0.3, 3.3 * us, 5.8 * us, 0.05);
      fillClass(0.12, 1.7 * us, 3.3 * us, 0.07);
      // microcapsules, spread evenly through the paste
      const nCaps = Math.round(clamp(area / 8200, 16, 36));
      const minSp = 0.62 * Math.sqrt(area / nCaps);
      let tries = 0, sum = 0;
      while (caps.length < nCaps && tries < nCaps * 300) {
        tries++;
        const r = clamp((1 + sr() * 0.5) * u, 2.6, 7.2), m = r + 4;
        const x = S.x0 + m + sr() * (S.w - 2 * m), y = S.y0 + m + sr() * (S.h - 2 * m);
        const sp = minSp * (tries > nCaps * 150 ? 0.7 : 1);
        let ok = true;
        for (let k = 0; k < caps.length; k++) { const o = caps[k]; if ((o.x - x) * (o.x - x) + (o.y - y) * (o.y - y) < sp * sp) { ok = false; break; } }
        if (!ok || !fits(x, y, { cap: true, r, rmax: r }, 1.2)) continue;
        const cp = { cap: true, x, y, r, rmax: r, ph: sr() * TAU, state: 0, rt: -9, crack: null, vi: 0, ix: 0, iy: 0, fx: 0, fy: 0, half: 0, sz: 0, ax: 0, ay: 0 };
        caps.push(cp); gridAdd(cp); sum += r;
      }
      rcMean = caps.length ? sum / caps.length : 4;
      fillClass(0.055, Math.max(1.6, 0.9 * us), 1.7 * us, 0.09);
    }

    // ── sprites ─────────────────────────────────────────
    function stoneTexture(g, s) {
      const r = mulberry32(s.seed), R = s.R;
      const n = Math.min(260, Math.round(R * R * 0.45 * s.speck));
      const sz = R > 9 ? 1 : R > 5 ? 0.8 : 0.6;
      const groups = [['rgba(0,0,0,0.26)', 0.42], ['rgba(255,252,246,0.22)', 0.38], [s.flake, 0.2]];
      for (let gi = 0; gi < groups.length; gi++) {
        g.beginPath();
        const m = Math.round(n * groups[gi][1]);
        for (let k = 0; k < m; k++) {
          const a = r() * TAU, d = R * 1.05 * Math.sqrt(r()), w = (0.35 + r() * 0.95) * sz;
          g.rect(Math.cos(a) * d, Math.sin(a) * d, w, w * (0.5 + r() * 0.9));
        }
        g.fillStyle = groups[gi][0]; g.fill();
      }
      if (s.banded) {
        const a = r() * Math.PI, ca = Math.cos(a), sa = Math.sin(a);
        g.lineWidth = Math.max(0.8, R * 0.16);
        for (let k = -2; k <= 2; k++) {
          const o = k * R * 0.38 + (r() - 0.5) * R * 0.1;
          g.beginPath();
          g.moveTo(-ca * R * 1.3 - sa * o, -sa * R * 1.3 + ca * o);
          g.lineTo(ca * R * 1.3 - sa * o, sa * R * 1.3 + ca * o);
          g.strokeStyle = k & 1 ? 'rgba(0,0,0,0.08)' : 'rgba(255,246,232,0.07)';
          g.stroke();
        }
      }
      if (s.vein) {
        const a = r() * TAU;
        g.beginPath(); g.moveTo(Math.cos(a) * R * 1.2, Math.sin(a) * R * 1.2);
        g.quadraticCurveTo((r() - 0.5) * R, (r() - 0.5) * R, -Math.cos(a) * R * 1.2, -Math.sin(a) * R * 1.2);
        g.lineWidth = Math.max(0.5, R * 0.05); g.strokeStyle = 'rgba(255,250,240,0.3)'; g.stroke();
      }
    }
    function spriteFrame(g, it) {
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.beginPath(); g.rect(it.ax, it.ay, it.sz, it.sz); g.clip();
      g.setTransform(dpr, 0, 0, dpr, it.ax + 1 + it.half + it.fx, it.ay + 1 + it.half + it.fy);
    }
    function noShadow(g) { g.shadowColor = 'rgba(0,0,0,0)'; g.shadowBlur = 0; g.shadowOffsetX = 0; g.shadowOffsetY = 0; }
    function drawStoneSprite(g, s) {
      spriteFrame(g, s);
      const R = s.R, T = s.tone;
      // ambient occlusion onto the paste, toward the lower left (built once, not per frame)
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = (1.4 + R * 0.2) * dpr;
      g.shadowOffsetX = -(0.6 + R * 0.06) * dpr; g.shadowOffsetY = (0.6 + R * 0.06) * dpr;
      shapePath(g, s); g.fillStyle = css(mulc(T, 0.6)); g.fill();
      noShadow(g);
      const lg = g.createLinearGradient(R * 0.8, -R * 0.8, -R * 0.8, R * 0.8);
      lg.addColorStop(0, css(mulc(T, 1.16))); lg.addColorStop(0.5, css(T)); lg.addColorStop(1, css(mulc(T, 0.78)));
      shapePath(g, s); g.fillStyle = lg; g.fill();
      g.save(); g.clip();
      stoneTexture(g, s);
      const sg = g.createRadialGradient(R * 0.35, -R * 0.4, 0, R * 0.35, -R * 0.4, R * 0.95);
      sg.addColorStop(0, 'rgba(255,250,240,0.14)'); sg.addColorStop(1, 'rgba(255,250,240,0)');
      g.fillStyle = sg; g.fillRect(-R * 1.6, -R * 1.6, R * 3.2, R * 3.2);
      const rim = g.createLinearGradient(R * 0.75, -R * 0.75, -R * 0.75, R * 0.75);
      rim.addColorStop(0, 'rgba(255,248,236,0.6)'); rim.addColorStop(0.32, 'rgba(255,248,236,0)');
      rim.addColorStop(0.62, 'rgba(0,0,0,0)'); rim.addColorStop(1, 'rgba(0,0,0,0.55)');
      g.lineWidth = clamp(R * 0.2, 1.2, 3.2); g.strokeStyle = rim; shapePath(g, s); g.stroke();
      g.restore();
      g.lineWidth = 0.6; g.strokeStyle = 'rgba(0,0,0,0.22)'; shapePath(g, s); g.stroke();
      g.restore();
    }
    function capsuleBody(g, r) {
      const A = C.accent, Wt = [255, 255, 255];
      const rg = g.createRadialGradient(r * 0.32, -r * 0.38, r * 0.05, 0, 0, r * 1.05);
      rg.addColorStop(0, css(mixc(A, Wt, 0.75))); rg.addColorStop(0.25, css(mixc(A, Wt, 0.25)));
      rg.addColorStop(0.6, css(A)); rg.addColorStop(0.9, css(mulc(A, 0.5))); rg.addColorStop(1, css(mulc(A, 0.38)));
      g.fillStyle = rg; g.beginPath(); g.arc(0, 0, r, 0, TAU); g.fill();
      g.beginPath(); g.arc(0, 0, r * 0.8, Math.PI * 0.6, Math.PI * 1.05);
      g.strokeStyle = css(mixc(A, Wt, 0.3), 0.5); g.lineWidth = Math.max(0.5, r * 0.12); g.stroke();
      g.beginPath(); g.ellipse(r * 0.34, -r * 0.4, r * 0.26, r * 0.16, -0.7, 0, TAU);
      g.fillStyle = 'rgba(255,255,255,0.92)'; g.fill();
      g.beginPath(); g.arc(0, 0, r, 0, TAU); g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 0.6; g.stroke();
    }
    function drawCapsuleSprite(g, c) {
      spriteFrame(g, c);
      const r = c.r;
      g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = (1 + r * 0.35) * dpr;
      g.shadowOffsetX = -(0.4 + r * 0.12) * dpr; g.shadowOffsetY = (0.4 + r * 0.12) * dpr;
      g.beginPath(); g.arc(0, 0, r, 0, TAU); g.fillStyle = css(mulc(C.accent, 0.3)); g.fill();
      noShadow(g);
      capsuleBody(g, r);
      g.restore();
    }
    function buildAtlas() {
      const items = [];
      let area = 0;
      const place = (it, rad, pad) => {
        const cx = it.x * dpr, cy = it.y * dpr;
        it.ix = Math.floor(cx); it.iy = Math.floor(cy); it.fx = cx - it.ix; it.fy = cy - it.iy;
        it.half = Math.ceil((rad + pad) * dpr); it.sz = it.half * 2 + 2;
        items.push(it); area += it.sz * it.sz;
      };
      for (let i = 0; i < stones.length; i++) place(stones[i], stones[i].rmax, 2.5 + stones[i].R * 0.3);
      for (let i = 0; i < caps.length; i++) place(caps[i], caps[i].r, 2.5 + caps[i].r * 0.35);
      items.sort((a, b) => b.sz - a.sz);
      const AW = clamp(Math.pow(2, Math.ceil(Math.log2(Math.sqrt(area) * 1.15))), 256, 4096);
      let x = 0, y = 0, rowH = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (x + it.sz > AW) { x = 0; y += rowH; rowH = 0; }
        it.ax = x; it.ay = y; x += it.sz; if (it.sz > rowH) rowH = it.sz;
      }
      atlas = makeCanvas(AW, y + rowH);
      const g = atlas.getContext('2d');
      for (let i = 0; i < stones.length; i++) drawStoneSprite(g, stones[i]);
      for (let i = 0; i < caps.length; i++) drawCapsuleSprite(g, caps[i]);
    }
    function makeGrain() {
      const N = 256, c = makeCanvas(N, N), g = c.getContext('2d'), im = g.createImageData(N, N), d = im.data;
      const r = mulberry32(seed + 77);
      for (let i = 0; i < N * N; i++) {
        const v = r() - 0.5, o = i * 4;
        if (v > 0) { d[o] = 255; d[o + 1] = 250; d[o + 2] = 240; d[o + 3] = v * 40; } else d[o + 3] = -v * 58;
      }
      g.putImageData(im, 0, 0);
      return c;
    }

    // ── static paste layer: background, shadow, cement paste, sand, fines, air voids, legend ─
    function renderPaste() {
      const g = pctx, pr = mulberry32(seed ^ 0x9e3779b9);
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      g.clearRect(0, 0, CW, CH);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = C.bgS; g.fillRect(0, 0, W, H);
      let gr = g.createRadialGradient(W * 0.9, -H * 0.15, 0, W * 0.9, -H * 0.15, Math.max(W, H) * 0.95);
      gr.addColorStop(0, 'rgba(255,255,255,0.07)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
      gr = g.createRadialGradient(W * 0.12, H * 1.02, 0, W * 0.12, H * 1.02, W * 0.62);
      gr.addColorStop(0, css(C.accent, 0.08)); gr.addColorStop(1, css(C.accent, 0));
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
      // slab drop shadow (light from the upper right)
      g.save();
      g.shadowColor = 'rgba(0,0,0,0.65)'; g.shadowBlur = 30 * dpr; g.shadowOffsetX = -10 * dpr; g.shadowOffsetY = 16 * dpr;
      rr(g, S.x0, S.y0, S.w, S.h, S.r); g.fillStyle = css(pasteC(0.7)); g.fill();
      g.restore();
      g.save();
      rr(g, S.x0, S.y0, S.w, S.h, S.r); g.clip();
      const lg = g.createLinearGradient(S.x1, S.y0, S.x0, S.y1);
      lg.addColorStop(0, css(pasteC(1.08))); lg.addColorStop(0.5, css(pasteC(0.84))); lg.addColorStop(1, css(pasteC(0.6)));
      g.fillStyle = lg; g.fillRect(S.x0, S.y0, S.w, S.h);
      gr = g.createRadialGradient(S.x0 + S.w * 0.88, S.y0 + S.h * 0.05, 0, S.x0 + S.w * 0.88, S.y0 + S.h * 0.05, S.w * 0.55);
      gr.addColorStop(0, 'rgba(255,246,230,0.1)'); gr.addColorStop(1, 'rgba(255,246,230,0)');
      g.fillStyle = gr; g.fillRect(S.x0, S.y0, S.w, S.h);
      for (let k = 0; k < 28; k++) {
        const x = S.x0 + pr() * S.w, y = S.y0 + pr() * S.h, R = (0.05 + pr() * 0.16) * S.w, light = pr() < 0.5;
        const mg = g.createRadialGradient(x, y, 0, x, y, R);
        mg.addColorStop(0, light ? 'rgba(255,246,232,0.045)' : 'rgba(0,0,0,0.06)');
        mg.addColorStop(1, light ? 'rgba(255,246,232,0)' : 'rgba(0,0,0,0)');
        g.fillStyle = mg; g.fillRect(x - R, y - R, 2 * R, 2 * R);
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = g.createPattern(grainTile, 'repeat');
      g.fillRect(S.x0 * dpr, S.y0 * dpr, S.w * dpr, S.h * dpr);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const sandN = Math.round(S.w * S.h / 11), ss = us > 3.5 ? 1 : 0.8;
      const SAND = [['rgba(255,250,240,0.2)', 0.3], ['rgba(0,0,0,0.3)', 0.32], ['rgba(205,165,115,0.16)', 0.18], ['rgba(255,255,255,0.38)', 0.08], ['rgba(0,0,0,0.55)', 0.12]];
      for (let gi = 0; gi < SAND.length; gi++) {
        g.beginPath();
        const m = Math.round(sandN * SAND[gi][1]);
        for (let k = 0; k < m; k++) { const w = (0.45 + pr() * 0.9) * ss; g.rect(S.x0 + pr() * S.w, S.y0 + pr() * S.h, w, w * (0.55 + pr() * 0.8)); }
        g.fillStyle = SAND[gi][0]; g.fill();
      }
      const fineN = Math.round(0.045 * S.w * S.h / (Math.PI * Math.pow(0.6 * us, 2)));
      for (let k = 0; k < fineN; k++) {
        const x = S.x0 + pr() * S.w, y = S.y0 + pr() * S.h;
        const R = Math.max(0.8, (0.35 + pr() * 0.5) * us), ry = R * (0.6 + pr() * 0.4), rot = pr() * Math.PI;
        const tone = mulc(PAL[Math.floor(pr() * PAL.length)], lightAt(x, y) * 0.78);
        g.beginPath(); g.ellipse(x - 0.3 * R, y + 0.3 * R, R * 1.05, ry * 1.05, rot, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.3)'; g.fill();
        g.beginPath(); g.ellipse(x, y, R, ry, rot, 0, TAU); g.fillStyle = css(tone); g.fill();
        g.beginPath(); g.ellipse(x + 0.22 * R, y - 0.22 * R, R * 0.5, ry * 0.45, rot, 0, TAU); g.fillStyle = 'rgba(255,250,240,0.16)'; g.fill();
      }
      const voidN = Math.round(S.w * S.h / 9000);
      for (let k = 0; k < voidN; k++) {
        const x = S.x0 + pr() * S.w, y = S.y0 + pr() * S.h, r = Math.max(0.9, (0.25 + pr() * 0.6) * us);
        g.beginPath(); g.arc(x, y, r * 1.25, 0, TAU); g.fillStyle = 'rgba(0,0,0,0.18)'; g.fill();
        g.beginPath(); g.arc(x, y, r, 0, TAU); g.fillStyle = css(mulc(C.concrete, 0.78 * lightAt(x, y))); g.fill();
        g.beginPath(); g.arc(x + r * 0.2, y - r * 0.2, r * 0.84, 0, TAU); g.fillStyle = 'rgb(14,14,16)'; g.fill();
      }
      g.restore();
      // legend, top right
      if (W >= 460) {
        const label = 'Healing agent';
        g.font = '600 12px Archivo, sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'right';
        g.fillStyle = C.mutedS; g.fillText(label, S.x1, 21);
        const tw = g.measureText(label).width;
        g.save(); g.translate(S.x1 - tw - 11, 21); capsuleBody(g, 4.5); g.restore();
      }
    }
    function buildOverlays() {
      const X0 = S.x0 * dpr, Y0 = S.y0 * dpr, X1 = S.x1 * dpr, Y1 = S.y1 * dpr;
      ovSheen = bctx.createLinearGradient(X1, Y0, X0, Y1);
      ovSheen.addColorStop(0, 'rgba(255,255,255,0.06)'); ovSheen.addColorStop(0.3, 'rgba(255,255,255,0)');
      ovSheen.addColorStop(0.42, 'rgba(255,255,255,0.03)'); ovSheen.addColorStop(0.56, 'rgba(255,255,255,0)');
      ovSheen.addColorStop(1, 'rgba(0,0,0,0.12)');
      const cx = (X0 + X1) / 2, cy = (Y0 + Y1) / 2, w = X1 - X0;
      ovVig = bctx.createRadialGradient(cx, cy, w * 0.22, cx, cy, w * 0.72);
      ovVig.addColorStop(0, 'rgba(0,0,0,0)'); ovVig.addColorStop(1, 'rgba(0,0,0,0.3)');
      ovBevel = bctx.createLinearGradient(X1, Y0, X0, Y1);
      ovBevel.addColorStop(0, 'rgba(255,248,236,0.6)'); ovBevel.addColorStop(0.45, 'rgba(255,248,236,0.12)');
      ovBevel.addColorStop(0.55, 'rgba(0,0,0,0.1)'); ovBevel.addColorStop(1, 'rgba(0,0,0,0.45)');
    }

    // ── base = paste + aggregate (with nudges) + healed seams; redrawn only in dirty rects ─
    function dirtyCss(x0, y0, x1, y1) {
      if (x0 < D0) D0 = x0; if (y0 < D1) D1 = y0; if (x1 > D2) D2 = x1; if (y1 > D3) D3 = y1;
    }
    function recomposite(x0, y0, x1, y1) {
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(CW, Math.ceil(x1)); y1 = Math.min(CH, Math.ceil(y1));
      if (x1 <= x0 || y1 <= y0) return;
      const g = bctx, w = x1 - x0, h = y1 - y0;
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      g.beginPath(); g.rect(x0, y0, w, h); g.clip();
      g.drawImage(paste, x0, y0, w, h, x0, y0, w, h);
      g.save();
      rr(g, S.x0 * dpr, S.y0 * dpr, S.w * dpr, S.h * dpr, S.r * dpr); g.clip();
      for (let i = 0; i < stones.length; i++) {
        const s = stones[i];
        const dx = s.ix - s.half - 1 + s.ox * dpr, dy = s.iy - s.half - 1 + s.oy * dpr;
        if (dx > x1 || dy > y1 || dx + s.sz < x0 || dy + s.sz < y0) continue;
        g.drawImage(atlas, s.ax, s.ay, s.sz, s.sz, dx, dy, s.sz, s.sz);
      }
      g.fillStyle = ovSheen; g.fillRect(x0, y0, w, h);
      g.fillStyle = ovVig; g.fillRect(x0, y0, w, h);
      g.restore();
      g.lineWidth = 1.4 * dpr; g.strokeStyle = ovBevel;
      rr(g, (S.x0 + 0.7) * dpr, (S.y0 + 0.7) * dpr, (S.w - 1.4) * dpr, (S.h - 1.4) * dpr, (S.r - 0.5) * dpr); g.stroke();
      for (let k = 0; k < seams.length; k++) {
        const sm = seams[k], pad = sm.wMax + 4;
        const bx0 = Math.max(x0, Math.floor((sm.b0 - pad) * dpr)), by0 = Math.max(y0, Math.floor((sm.b1 - pad) * dpr));
        const bx1 = Math.min(x1, Math.ceil((sm.b2 + pad) * dpr)), by1 = Math.min(y1, Math.ceil((sm.b3 + pad) * dpr));
        if (bx1 <= bx0 || by1 <= by0 || sm.alpha <= 0.003) continue;
        sctx.setTransform(1, 0, 0, 1, 0, 0); sctx.globalAlpha = 1;
        sctx.clearRect(bx0, by0, bx1 - bx0, by1 - by0);
        sctx.save(); sctx.beginPath(); sctx.rect(bx0, by0, bx1 - bx0, by1 - by0); sctx.clip();
        sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawBody(sctx, sm);
        sctx.restore();
        g.globalAlpha = sm.alpha;
        g.drawImage(scratch, bx0, by0, bx1 - bx0, by1 - by0, bx0, by0, bx1 - bx0, by1 - by0);
        g.globalAlpha = 1;
      }
      g.restore();
    }

    // ── crack geometry ─────────────────────────────────
    // how deep (px) a point sits inside the nearest aggregate; <= 0 means it is in the paste
    function depthAt(x, y, margin) {
      const nb = neighbors(x, y, margin);
      let worst = -1;
      for (let k = 0; k < nb.length; k++) {
        const s = nb[k];
        if (s.cap) continue;
        const dx = x - s.x, dy = y - s.y, lim = s.rmax + margin, d2 = dx * dx + dy * dy;
        if (d2 >= lim * lim) continue;
        const pen = shapeR(s, Math.atan2(dy, dx)) + margin - Math.sqrt(d2);
        if (pen > worst) worst = pen;
      }
      return worst;
    }
    // cracks run through the paste and the interface zone, so they steer around aggregate:
    // try the wanted direction first, then fan out; never step backwards (no oscillation)
    const FAN = [0, 0.3, 0.6, 0.95];
    function routeStep(x, y, a, step, margin, side) {
      let bx = x, by = y, bp = Infinity, ba = a, bs = side;
      for (let k = 0; k < FAN.length; k++) {
        for (let j = 0; j < (k ? 2 : 1); j++) {
          const sd = j ? -side : side, aa = a + FAN[k] * sd;
          const cx = x + Math.cos(aa) * step, cy = y + Math.sin(aa) * step;
          const p = depthAt(cx, cy, margin);
          if (p <= 0) { PX = cx; PY = cy; PS = sd; return aa; }
          if (p < bp) { bp = p; bx = cx; by = cy; ba = aa; bs = sd; }
        }
      }
      PX = bx; PY = by; PS = bs; // boxed in: the crack goes through the stone
      return ba;
    }
    function retarget(s) {
      let tx = s.sx, ty = s.sy;
      const L = Math.hypot(tx, ty), M = 2.6;
      if (L > M) { tx *= M / L; ty *= M / L; }
      s.tx = Math.round(tx * dpr) / dpr; s.ty = Math.round(ty * dpr) / dpr;
    }
    // aggregate next to an opening crack gets nudged apart
    function pushStones(c, i) {
      const x = c.x[i], y = c.y[i], nx = c.nx[i], ny = c.ny[i];
      const reach = 6 + c.wMax * 1.5, open = c.wMax * 0.45;
      const nb = neighbors(x, y, reach);
      for (let k = 0; k < nb.length; k++) {
        const s = nb[k];
        if (s.cap) continue;
        const dx = s.x - x, dy = s.y - y, gd = Math.hypot(dx, dy) - s.R * 0.9;
        if (gd > reach) continue;
        const mag = open * (1 - clamp01(gd / reach));
        if (mag < 0.05) continue;
        const side = dx * nx + dy * ny >= 0 ? 1 : -1;
        let e = c.push.get(s);
        if (!e) { e = { vx: 0, vy: 0, m: 0 }; c.push.set(s, e); }
        if (mag <= e.m) continue;
        s.sx -= e.vx; s.sy -= e.vy;
        e.m = mag; e.vx = nx * side * mag; e.vy = ny * side * mag;
        s.sx += e.vx; s.sy += e.vy;
        retarget(s);
      }
    }
    function dropPushes(c) {
      c.push.forEach((e, s) => { s.sx -= e.vx; s.sy -= e.vy; retarget(s); });
      c.push.clear();
    }
    function newCrack(x, y, o) {
      while (active.length >= MAX_ACTIVE) { const old = active[0]; finalize(old); bake(old); }
      const F = () => new Float32Array(MAXV);
      const c = {
        n: 0, x: F(), y: F(), s: F(), w0: F(), wc: F(), birth: F(), fill: F(), arrive: F(), nx: F(), ny: F(),
        branches: [], sources: [], caps: [], push: new Map(),
        qx: [], qy: [], qi: 0, wps: o.wps || null, wi: 0, rx: x, ry: y, onT: 0,
        auto: !!o.auto, growing: true, released: false, dead: false,
        edgeStart: !!o.edgeStart, edgeEnd: false, edgeT: 0,
        speed: o.speed || 1500, heading: o.heading || 0, meander: 0, wn: 0, side: Math.random() < 0.5 ? 1 : -1, lure: null, lureN: 0, skip: null,
        wMax: (o.wScale || 1) * clamp(u * 0.92, 2.2, 5.4),
        t0: t, endT: -1, lastArrive: -1e9, lastBranchS: 0, lastMicroS: 0, wid: 1, srcDone: true,
        b0: x, b1: y, b2: x, b3: y, alpha: 1, drawnAlpha: 1, bakedAt: 0, dying: false,
      };
      appendVertex(c, x, y);
      active.push(c); focus = c;
      return c;
    }
    function appendVertex(c, x, y) {
      const i = c.n;
      c.x[i] = x; c.y[i] = y;
      c.s[i] = i ? c.s[i - 1] + Math.hypot(x - c.x[i - 1], y - c.y[i - 1]) : 0;
      c.birth[i] = t; c.fill[i] = 0; c.arrive[i] = -1; c.wc[i] = 0;
      c.wn = clamp(c.wn * 0.9 + (Math.random() - 0.5) * 0.5, -1, 1);
      c.w0[i] = c.wMax * (0.7 + 0.3 * c.wn);
      c.n = i + 1;
      if (x < c.b0) c.b0 = x; if (y < c.b1) c.b1 = y; if (x > c.b2) c.b2 = x; if (y > c.b3) c.b3 = y;
      if (i === 0) { c.nx[0] = 0; c.ny[0] = 1; return; }
      let dx = x - c.x[i - 1], dy = y - c.y[i - 1], l = Math.hypot(dx, dy) || 1;
      c.nx[i] = -dy / l; c.ny[i] = dx / l;
      if (i === 1) { c.nx[0] = c.nx[1]; c.ny[0] = c.ny[1]; } else {
        dx = x - c.x[i - 2]; dy = y - c.y[i - 2]; l = Math.hypot(dx, dy) || 1;
        c.nx[i - 1] = -dy / l; c.ny[i - 1] = dx / l;
        if (i >= 4) {
          dx = x - c.x[i - 4]; dy = y - c.y[i - 4]; l = Math.hypot(dx, dy) || 1;
          c.nx[i - 2] = -dy / l; c.ny[i - 2] = dx / l;
        }
      }
      pushStones(c, i);
      // capsules on the crack path rupture
      const ax = c.x[i - 1], ay = c.y[i - 1], sx = x - ax, sy = y - ay, sl = sx * sx + sy * sy || 1;
      for (let k = 0; k < caps.length; k++) {
        const cp = caps[k];
        if (cp.state !== 0) continue;
        const q = clamp01(((cp.x - ax) * sx + (cp.y - ay) * sy) / sl);
        const ex = ax + sx * q - cp.x, ey = ay + sy * q - cp.y, lim = cp.r + c.wMax * 0.6 + 2;
        if (ex * ex + ey * ey < lim * lim) rupture(cp, c, i);
      }
      if (i > 3 && c.s[i] > 10) {
        if (c.s[i] - c.lastBranchS > 24 && Math.random() < 0.085) spawnBranch(c, i, false);
        else if (c.s[i] - c.lastMicroS > 9 && Math.random() < 0.13) spawnBranch(c, i, true);
      }
      if (!reduced && Math.random() < 0.45) {
        const p = spawn(3);
        if (p) { p.x = x; p.y = y; p.vx = rand(-22, 22); p.vy = rand(-26, 4); p.size = rand(0.7, 1.4); p.max = rand(0.45, 0.9); }
      }
    }
    function spawnBranch(c, i, micro) {
      if (c.branches.length >= 24) return;
      const L = micro ? (1.2 + Math.random() * 2.2) * us + 3 : (2.4 + Math.random() * 4.2) * us + 5;
      const A = () => new Float32Array(BRV);
      const b = {
        root: i, micro, n: 0, x: A(), y: A(), s: A(), nx: A(), ny: A(), wc: A(), fill: A(), arrive: A(),
        len: 0, vis: 0, vn: 0, t0: t, fT0: -1, fdur: micro ? 0.6 : 0.9,
        wb: micro ? 0.55 + Math.random() * 0.3 : c.wMax * (0.3 + Math.random() * 0.18),
      };
      const side = Math.random() < 0.5 ? 1 : -1;
      let a = Math.atan2(-c.nx[i], c.ny[i]) + side * (micro ? 0.6 + Math.random() * 0.9 : 0.45 + Math.random() * 0.6);
      let x = c.x[i], y = c.y[i];
      b.x[0] = x; b.y[0] = y; b.s[0] = 0; b.n = 1;
      const step = micro ? 2.2 : 2.8, margin = micro ? 0.3 : 0.3 + b.wb * 0.5;
      while (b.n < BRV && b.s[b.n - 1] < L) {
        a += (Math.random() - 0.5) * (micro ? 0.9 : 0.6);
        a = routeStep(x, y, a, step, margin, side);
        const nx = PX, ny = PY;
        if (depthAt(nx, ny, margin) > 0.6) break; // branches arrest at aggregate
        if (nx < S.x0 + 0.5 || nx > S.x1 - 0.5 || ny < S.y0 + 0.5 || ny > S.y1 - 0.5) break;
        const d = Math.hypot(nx - x, ny - y);
        const k = b.n;
        b.x[k] = nx; b.y[k] = ny; b.s[k] = b.s[k - 1] + d; b.n++;
        x = nx; y = ny;
        if (x < c.b0) c.b0 = x; if (y < c.b1) c.b1 = y; if (x > c.b2) c.b2 = x; if (y > c.b3) c.b3 = y;
      }
      if (b.n < 3) return;
      b.len = b.s[b.n - 1];
      for (let k = 0; k < b.n; k++) {
        const k0 = Math.max(0, k - 1), k1 = Math.min(b.n - 1, k + 1);
        const dx = b.x[k1] - b.x[k0], dy = b.y[k1] - b.y[k0], l = Math.hypot(dx, dy) || 1;
        b.nx[k] = -dy / l; b.ny[k] = dx / l; b.arrive[k] = -1;
      }
      c.branches.push(b);
      if (micro) c.lastMicroS = c.s[i]; else c.lastBranchS = c.s[i];
    }
    function growStep(c, tx, ty) {
      const i = c.n - 1, x = c.x[i], y = c.y[i];
      const desired = Math.atan2(ty - y, tx - x);
      c.heading += wrapA(desired - c.heading) * (c.auto ? 0.25 : 0.55);
      c.meander = c.meander * 0.85 + (Math.random() - 0.5) * 0.3;
      let a = c.heading + c.meander + (Math.random() - 0.5) * 1.05;
      const step = 3.4 + Math.random() * 2.2;
      // stress concentrates at the stiff capsules: a passing crack bends toward them
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
      let best = null, bd = 1e9;
      for (let k = 0; k < caps.length; k++) {
        const cp = caps[k];
        if (cp.state !== 0) continue;
        const dx = cp.x - x, dy = cp.y - y, d = Math.hypot(dx, dy);
        if (d > cp.r * 2.2 + 12 || d < 0.01 || dx * hx + dy * hy < d * 0.45 || cp === c.skip) continue;
        if (d < bd) { bd = d; best = cp; }
      }
      if (best) {
        // pull toward it, but give up if aggregate keeps the crack away (no circling)
        if (best === c.lure) { if (++c.lureN > 10) { c.skip = best; best = null; } } else { c.lure = best; c.lureN = 0; }
      }
      if (best) a += wrapA(Math.atan2(best.y - y, best.x - x) - a) * 0.6;
      const chosen = routeStep(x, y, a, best ? Math.min(step, Math.max(1.5, bd)) : step, best ? 0.2 : 0.5 + c.wMax * 0.45, c.side);
      c.side = PS;
      c.heading += wrapA(chosen - c.heading) * 0.3;
      appendVertex(c, clamp(PX, S.x0 + 0.5, S.x1 - 0.5), clamp(PY, S.y0 + 0.5, S.y1 - 0.5));
      return step;
    }
    function endGrowth(c) {
      c.growing = false; c.endT = t;
      if (c.n < 3 && !c.sources.length) c.dead = true;
    }
    function grow(c, dt) {
      let budget = c.speed * dt, guard = 0;
      while (budget > 0 && guard++ < 48) {
        if (c.n >= MAXV || t - c.t0 > 12) { endGrowth(c); return; }
        const i = c.n - 1;
        let tx, ty, wp = null;
        if (c.auto) {
          wp = c.wps && c.wps[c.wi];
          if (!wp) { endGrowth(c); return; }
          tx = wp.x; ty = wp.y;
        } else {
          if (c.qi >= c.qx.length) { if (c.released) endGrowth(c); return; }
          tx = c.qx[c.qi]; ty = c.qy[c.qi];
        }
        // a target counts as reached when the tip is near it or has passed it (no orbiting)
        const dx = tx - c.x[i], dy = ty - c.y[i];
        const edge = wp && wp.edge;
        const near = edge ? Math.abs(dx) < 4 : dx * dx + dy * dy < (c.auto ? 81 : 36);
        const passed = !edge && dx * (tx - c.rx) + dy * (ty - c.ry) < 0;
        if (near || passed || c.onT > (edge ? 160 : 60)) {
          c.rx = tx; c.ry = ty; c.onT = 0;
          if (c.auto) { c.wi++; if (edge) { c.edgeEnd = true; c.edgeT = t; } } else c.qi++;
          continue;
        }
        c.onT++;
        budget -= growStep(c, tx, ty);
      }
    }

    // ── healing ─────────────────────────────────────────
    // short fissure joining the crack to a capsule it ruptured, so the agent visibly drains into it
    function bridge(c, vi, cp) {
      const x0 = c.x[vi], y0 = c.y[vi], dx = cp.x - x0, dy = cp.y - y0, L = Math.hypot(dx, dy);
      if (L < cp.r * 0.7) return;
      const A = () => new Float32Array(BRV);
      const b = {
        root: vi, micro: false, bridge: true, n: 0, x: A(), y: A(), s: A(), nx: A(), ny: A(), wc: A(), fill: A(), arrive: A(),
        len: 0, vis: 0, vn: 0, t0: t, fT0: -1, fdur: 0.35, wb: c.wMax * 0.6,
      };
      const m = Math.min(BRV, Math.max(2, Math.ceil(L / 2.5)) + 1), ux = dx / L, uy = dy / L;
      for (let k = 0; k < m; k++) {
        const q = k / (m - 1), j = k && k < m - 1 ? (Math.random() - 0.5) * 1.2 : 0;
        b.x[k] = x0 + dx * q - uy * j; b.y[k] = y0 + dy * q + ux * j;
        b.s[k] = k ? b.s[k - 1] + Math.hypot(b.x[k] - b.x[k - 1], b.y[k] - b.y[k - 1]) : 0;
        b.nx[k] = -uy; b.ny[k] = ux; b.arrive[k] = -1;
      }
      b.n = m; b.len = b.s[m - 1];
      c.branches.push(b);
    }
    function rupture(cp, c, vi) {
      cp.state = 1; cp.crack = c; cp.vi = vi; cp.rt = t;
      c.caps.push(cp);
      const src = { s: c.s[vi], t0: t, T: rand(2, 2.6), reach: S.w * rand(0.2, 0.3) * Math.pow(cp.r / rcMean, 1.2), front: 0 };
      c.sources.push(src);
      bridge(c, vi, cp);
      if (reduced) return;
      const sc = Math.sqrt(us / 5);
      spawnFlash(cp.x, cp.y, cp.r * 6 + 8);
      spawnRing(cp.x, cp.y, cp.r, cp.r + 6 * us);
      for (let k = 0; k < 12; k++) {
        const p = spawn(0); if (!p) break;
        const a = Math.random() * TAU, v = rand(25, 85) * sc;
        p.x = cp.x; p.y = cp.y; p.vx = Math.cos(a) * v; p.vy = Math.sin(a) * v; p.size = rand(0.9, 1.9); p.max = rand(0.4, 0.85);
      }
      for (let k = 0; k < 6; k++) {
        const p = spawn(2); if (!p) break;
        const a = Math.random() * TAU, v = rand(30, 95) * sc;
        p.x = cp.x + Math.cos(a) * cp.r; p.y = cp.y + Math.sin(a) * cp.r; p.vx = Math.cos(a) * v; p.vy = Math.sin(a) * v;
        p.size = rand(0.8, 1.6); p.max = rand(0.35, 0.7);
      }
      for (let dir = -1; dir <= 1; dir += 2) {
        for (let k = 0; k < 7; k++) {
          const p = spawn(1); if (!p) break;
          p.c = c; p.src = src; p.dir = dir; p.lag = rand(0.55, 1); p.off = rand(-0.32, 0.32);
          p.size = rand(1, 2); p.max = src.T + 0.5; p.x = cp.x; p.y = cp.y;
        }
      }
    }
    function updateBranch(c, b) {
      b.vis = Math.min(b.len, (t - b.t0) * (b.micro ? 110 : 150));
      const open = ease3(clamp01((t - b.t0) / 0.5));
      let vn = 0;
      for (let k = 0; k < b.n; k++) {
        if (b.s[k] > b.vis + 0.01) break;
        vn = k + 1;
        const prof = b.bridge ? 1 : b.micro ? 1 - 0.6 * b.s[k] / b.len : Math.pow(1 - b.s[k] / b.len, 0.8);
        b.wc[k] = b.wb * prof * open * smooth(0, 5, b.vis - b.s[k]);
      }
      b.vn = vn;
      if (b.fT0 < 0 && c.fill[b.root] > 0.6) b.fT0 = t;
      if (b.fT0 >= 0) {
        const front = b.len * Math.sqrt(clamp01((t - b.fT0) / b.fdur));
        for (let k = 0; k < b.n; k++) {
          if (b.fill[k] >= 1) continue;
          const v = smooth(0, 3, front - b.s[k]);
          if (v > b.fill[k]) { b.fill[k] = v; if (b.arrive[k] < 0 && v > 0.02) { b.arrive[k] = t; c.lastArrive = t; } }
        }
      }
    }
    function computeCrack(c) {
      const n = c.n, tip = c.s[n - 1];
      if (c.endT >= 0) c.wid = 1 + 0.14 * ease3(clamp01((t - c.endT) / 1.2));
      const ek = c.edgeEnd ? ease3(clamp01((t - c.edgeT) / 0.4)) : 0;
      for (let i = 0; i < n; i++) {
        let w = c.w0[i] * ease3(clamp01((t - c.birth[i]) / 0.4)) * c.wid;
        w *= smooth(0, 16, tip + 16 * ek - c.s[i]);
        if (!c.edgeStart) w *= 0.12 + 0.88 * smooth(0, 14, c.s[i]);
        c.wc[i] = w;
      }
      const src = c.sources;
      let done = true;
      for (let k = 0; k < src.length; k++) {
        const q = clamp01((t - src[k].t0) / src[k].T);
        src[k].front = src[k].reach * Math.sqrt(q); // Washburn: capillary front ~ sqrt(t)
        if (q < 1) done = false;
      }
      c.srcDone = done;
      if (src.length) {
        const Fl = c.fill, A = c.arrive, Ss = c.s;
        for (let i = 0; i < n; i++) {
          let f = Fl[i];
          if (f >= 1) continue;
          for (let k = 0; k < src.length; k++) {
            const v = smooth(0, 5, src[k].front - Math.abs(Ss[i] - src[k].s));
            if (v > f) f = v;
          }
          Fl[i] = f;
          if (A[i] < 0 && f > 0.02) { A[i] = t; c.lastArrive = t; }
        }
      }
      for (let k = 0; k < c.branches.length; k++) updateBranch(c, c.branches[k]);
    }
    function checkBake(c) {
      if (c.growing || !c.srcDone || t - c.endT < 1.2) return;
      for (let k = 0; k < c.branches.length; k++) {
        const b = c.branches[k];
        if (b.vis < b.len) return;
        if (b.fT0 >= 0 ? t - b.fT0 < b.fdur : c.fill[b.root] > 0.6) return;
      }
      if (c.sources.length ? t - c.lastArrive > GLOW_T * 3.7 : t - c.endT > 2.6) bake(c);
    }
    // jump a crack straight to its cured end state
    function finalize(c) {
      const past = t - 30;
      c.growing = false; c.endT = past; c.edgeT = past;
      for (let i = 0; i < c.n; i++) c.birth[i] = past;
      for (let k = 0; k < c.sources.length; k++) c.sources[k].t0 = past;
      for (let k = 0; k < c.branches.length; k++) c.branches[k].t0 = past;
      computeCrack(c);
      for (let k = 0; k < c.branches.length; k++) { const b = c.branches[k]; if (b.fT0 >= 0) b.fT0 = past; }
      computeCrack(c);
      for (let i = 0; i < c.n; i++) if (c.arrive[i] >= 0) c.arrive[i] = past;
      for (let k = 0; k < c.branches.length; k++) { const b = c.branches[k]; for (let j = 0; j < b.n; j++) if (b.arrive[j] >= 0) b.arrive[j] = past; }
      c.lastArrive = past;
    }
    function bake(c) {
      const i = active.indexOf(c);
      if (i >= 0) active.splice(i, 1);
      c.alpha = reduced ? 0.62 : 1; c.drawnAlpha = c.alpha; c.bakedAt = t; c.dying = false;
      seams.push(c);
      let live = 0;
      for (let k = 0; k < seams.length; k++) if (!seams[k].dying) live++;
      if (live > MAX_SEAMS) for (let k = 0; k < seams.length; k++) if (!seams[k].dying) { seams[k].dying = true; break; }
      dirtySeam(c);
      lastBake = t;
    }
    function dirtySeam(s) { const p = s.wMax + 5; dirtyCss(s.b0 - p, s.b1 - p, s.b2 + p, s.b3 + p); }
    function updateSeams(dt) {
      for (let i = seams.length - 1; i >= 0; i--) {
        const s = seams[i];
        if (s.dying) {
          s.alpha = reduced ? 0 : s.alpha - dt / 1.4;
          if (s.alpha <= 0) {
            seams.splice(i, 1);
            for (let k = 0; k < s.caps.length; k++) { const cp = s.caps[k]; cp.state = 2; cp.rt = t; cp.crack = null; }
            dropPushes(s);
            dirtySeam(s);
            if (focus === s) focus = null;
            continue;
          }
        } else s.alpha = reduced ? 0.62 : SEAM_FLOOR + (1 - SEAM_FLOOR) * Math.exp(-(t - s.bakedAt) / 8);
        if (Math.abs(s.alpha - s.drawnAlpha) > 0.012) { s.drawnAlpha = s.alpha; dirtySeam(s); }
      }
    }
    function updateStones(dt) {
      const k = reduced ? 1 : 1 - Math.exp(-dt * 9);
      for (let i = 0; i < stones.length; i++) {
        const s = stones[i], ex = s.tx - s.ox, ey = s.ty - s.oy;
        if (ex === 0 && ey === 0) continue;
        const hb = (s.half + 2) / dpr;
        dirtyCss(s.x + s.ox - hb, s.y + s.oy - hb, s.x + s.ox + hb, s.y + s.oy + hb);
        if (Math.abs(ex) + Math.abs(ey) < 0.03) { s.ox = s.tx; s.oy = s.ty; } else { s.ox += ex * k; s.oy += ey * k; }
        dirtyCss(s.x + s.ox - hb, s.y + s.oy - hb, s.x + s.ox + hb, s.y + s.oy + hb);
      }
    }

    // ── particles & bursts ─────────────────────────────
    function spawn(kind) {
      for (let k = 0; k < POOL; k++) {
        const j = (poolIdx + k) % POOL, p = pool[j];
        if (!p.on) { poolIdx = (j + 1) % POOL; p.on = true; p.k = kind; p.life = 0; p.c = null; p.src = null; return p; }
      }
      return null;
    }
    function oldest(arr) { let o = arr[0]; for (let i = 0; i < arr.length; i++) { if (!arr[i].on) return arr[i]; if (arr[i].t0 < o.t0) o = arr[i]; } return o; }
    function spawnFlash(x, y, size) { const f = oldest(flashes); f.on = true; f.x = x; f.y = y; f.t0 = t; f.size = size; }
    function spawnRing(x, y, r0, r1) { const r = oldest(rings); r.on = true; r.x = x; r.y = y; r.t0 = t; r.r0 = r0; r.r1 = r1; }
    function pointAt(c, s) {
      const Ss = c.s;
      let lo = 0, hi = c.n - 1;
      if (hi <= 0) { PX = c.x[0]; PY = c.y[0]; PNX = c.nx[0]; PNY = c.ny[0]; PW = c.wc[0]; return; }
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (Ss[m] <= s) lo = m; else hi = m; }
      const k = clamp01((s - Ss[lo]) / (Ss[hi] - Ss[lo] || 1));
      PX = c.x[lo] + (c.x[hi] - c.x[lo]) * k; PY = c.y[lo] + (c.y[hi] - c.y[lo]) * k;
      PNX = c.nx[lo]; PNY = c.ny[lo]; PW = c.wc[lo] + (c.wc[hi] - c.wc[lo]) * k;
    }
    function updateParticles(dt) {
      const drag = Math.exp(-dt * 4.5);
      for (let i = 0; i < POOL; i++) {
        const p = pool[i];
        if (!p.on) continue;
        p.life += dt;
        if (p.life >= p.max) { p.on = false; continue; }
        if (p.k === 1) { // rides the capillary front along the crack
          const src = p.src, c = p.c;
          if (t - src.t0 > src.T && p.max > p.life + 0.4) p.max = p.life + 0.4;
          const s = src.s + p.dir * src.front * p.lag, tip = c.s[c.n - 1];
          if ((s < 0 || s > tip) && p.max > p.life + 0.15) p.max = p.life + 0.15;
          pointAt(c, clamp(s, 0, tip));
          p.x = PX + PNX * p.off * PW; p.y = PY + PNY * p.off * PW;
        } else {
          p.vx *= drag; p.vy = p.vy * drag + (p.k === 3 ? 34 : 12) * dt;
          p.x += p.vx * dt; p.y += p.vy * dt;
        }
      }
    }

    // ── drawing ─────────────────────────────────────────
    function ribbon(g, X, Y, NX, NY, Wd, Fl, i0, i1, ox, oy, add) {
      g.beginPath();
      for (let i = i0; i <= i1; i++) {
        let w = Wd[i] * (Fl ? Fl[i] : 1);
        if (w > 0.05) w += add;
        w *= 0.5;
        const px = X[i] + NX[i] * w + ox, py = Y[i] + NY[i] * w + oy;
        if (i === i0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      for (let i = i1; i >= i0; i--) {
        let w = Wd[i] * (Fl ? Fl[i] : 1);
        if (w > 0.05) w += add;
        w *= 0.5;
        g.lineTo(X[i] - NX[i] * w + ox, Y[i] - NY[i] * w + oy);
      }
      g.closePath(); g.fill();
    }
    // the crack itself: lit far wall, shadowed near lip, dark void, then cured healing product
    function drawBody(g, c) {
      const n = c.n;
      if (n < 2) return;
      const br = c.branches;
      g.fillStyle = C.hi;
      ribbon(g, c.x, c.y, c.nx, c.ny, c.wc, null, 0, n - 1, -0.55, 0.75, 0.5);
      for (let k = 0; k < br.length; k++) { const b = br[k]; if (!b.micro && b.vn > 1) ribbon(g, b.x, b.y, b.nx, b.ny, b.wc, null, 0, b.vn - 1, -0.45, 0.6, 0.3); }
      g.fillStyle = C.shadow;
      ribbon(g, c.x, c.y, c.nx, c.ny, c.wc, null, 0, n - 1, 0.45, -0.55, 0.4);
      for (let k = 0; k < br.length; k++) { const b = br[k]; if (!b.micro && b.vn > 1) ribbon(g, b.x, b.y, b.nx, b.ny, b.wc, null, 0, b.vn - 1, 0.35, -0.45, 0.25); }
      g.fillStyle = C.void;
      ribbon(g, c.x, c.y, c.nx, c.ny, c.wc, null, 0, n - 1, 0, 0, 0);
      for (let k = 0; k < br.length; k++) { const b = br[k]; if (!b.micro && b.vn > 1) ribbon(g, b.x, b.y, b.nx, b.ny, b.wc, null, 0, b.vn - 1, 0, 0, 0); }
      g.fillStyle = C.voidMicro;
      for (let k = 0; k < br.length; k++) { const b = br[k]; if (b.micro && b.vn > 1) ribbon(g, b.x, b.y, b.nx, b.ny, b.wc, null, 0, b.vn - 1, 0, 0, 0); }
      g.fillStyle = C.curedS;
      let i0 = -1, i1 = -1;
      for (let i = 0; i < n; i++) if (c.fill[i] > 0.01) { if (i0 < 0) i0 = i; i1 = i; }
      if (i1 > i0) ribbon(g, c.x, c.y, c.nx, c.ny, c.wc, c.fill, Math.max(0, i0 - 1), Math.min(n - 1, i1 + 1), 0, 0, 0);
      for (let k = 0; k < br.length; k++) { const b = br[k]; if (b.fT0 >= 0 && b.vn > 1) ribbon(g, b.x, b.y, b.nx, b.ny, b.wc, b.fill, 0, b.vn - 1, 0, 0, 0); }
    }
    function glowAt(c, i) { const a = c.arrive[i]; return a < 0 ? 0 : c.fill[i] * Math.exp((a - t) / GLOW_T); }
    // fresh agent: bright tint, bloom, hot core, capillary fronts
    function drawGlow(g, c) {
      const n = c.n;
      if (n < 2) return;
      const X = c.x, Y = c.y, Wc = c.wc, Fl = c.fill, Ss = c.s;
      if (c.lastArrive > t - GLOW_T * 4.5) {
        g.lineJoin = 'round'; g.lineCap = 'round';
        let a = -1, gs = 0, ws = 0, cnt = 0;
        for (let i = 0; i < n; i++) {
          const ok = Fl[i] > 0.5;
          if (ok) { if (a < 0) { a = i; gs = 0; ws = 0; cnt = 0; } gs += glowAt(c, i); ws += Wc[i] * Fl[i]; cnt++; }
          if (a >= 0 && (!ok || cnt >= 7 || i === n - 1)) {
            const b = ok ? i : i - 1;
            if (b > a) {
              const q = Math.round((gs / cnt) * 16);
              if (q > 0) {
                g.strokeStyle = C.fresh[q]; g.lineWidth = Math.max(0.4, (ws / cnt) * 0.9);
                g.beginPath(); g.moveTo(X[a], Y[a]);
                for (let j = a + 1; j <= b; j++) g.lineTo(X[j], Y[j]);
                g.stroke();
              }
            }
            if (ok && i < n - 1) { a = i; gs = glowAt(c, i); ws = Wc[i] * Fl[i]; cnt = 1; } else a = -1;
          }
        }
        g.globalCompositeOperation = 'lighter';
        for (let i = 0; i < n; i += 2) {
          const gl = glowAt(c, i);
          if (gl < 0.025) continue;
          const sh = reduced ? 1 : 0.78 + 0.22 * Math.sin(Ss[i] * 0.21 - t * 7.5);
          const r = 3 + Wc[i] * 2.2 + gl * 5;
          g.globalAlpha = Math.min(1, gl * 0.36 * sh);
          g.drawImage(glowSpr, X[i] - r, Y[i] - r, r * 2, r * 2);
        }
        for (let i = 0; i < n; i++) {
          const gl = glowAt(c, i);
          if (gl < 0.3) continue;
          const r = 1.6 + Wc[i] * 0.8;
          g.globalAlpha = Math.min(1, (gl - 0.3) * 0.85);
          g.drawImage(hotSpr, X[i] - r, Y[i] - r, r * 2, r * 2);
        }
        for (let k = 0; k < c.branches.length; k++) {
          const b = c.branches[k];
          if (b.fT0 < 0) continue;
          for (let j = 0; j < b.vn; j++) {
            const ar = b.arrive[j];
            if (ar < 0) continue;
            const gl = b.fill[j] * Math.exp((ar - t) / GLOW_T);
            if (gl < 0.03) continue;
            const r = 2.2 + b.wc[j] * 2 + gl * 3;
            g.globalAlpha = gl * 0.3;
            g.drawImage(glowSpr, b.x[j] - r, b.y[j] - r, r * 2, r * 2);
          }
        }
        const tip = Ss[n - 1];
        for (let k = 0; k < c.sources.length; k++) {
          const src = c.sources[k], q = (t - src.t0) / src.T;
          if (q >= 1) continue;
          const al = 0.15 + 0.85 * (1 - q) * (1 - q), r = 4 + c.wMax * 1.3;
          for (let dir = -1; dir <= 1; dir += 2) {
            const s = src.s + dir * src.front;
            if (s < 0 || s > tip) continue;
            pointAt(c, s);
            g.globalAlpha = al;
            g.drawImage(hotSpr, PX - r, PY - r, r * 2, r * 2);
          }
        }
        g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      }
      if (c.growing && !reduced) {
        const r = 3 + c.wMax;
        g.globalCompositeOperation = 'lighter';
        g.globalAlpha = 0.3 + Math.random() * 0.2;
        g.drawImage(hotSpr, X[n - 1] - r, Y[n - 1] - r, r * 2, r * 2);
        g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      }
    }
    function drawRuptured(g, cp) {
      const c = cp.crack;
      if (!c) return;
      const vi = Math.min(cp.vi, c.n - 1), r = cp.r;
      const nx = c.nx[vi], ny = c.ny[vi];
      const k = reduced ? 1 : ease3(clamp01((t - cp.rt) / 0.25));
      const off = (c.wc[vi] * 0.5 + 0.35) * k;
      g.globalAlpha = c.alpha;
      g.beginPath(); g.arc(cp.x, cp.y, r * 0.95, 0, TAU); g.fillStyle = C.void; g.fill();
      const f = c.fill[vi];
      if (f > 0.02) { g.beginPath(); g.arc(cp.x - 0.1 * r, cp.y + 0.1 * r, r * 0.72 * f, 0, TAU); g.fillStyle = C.curedS; g.fill(); }
      const na = Math.atan2(ny, nx), gap = 0.32;
      g.lineWidth = Math.max(0.8, r * 0.3); g.lineCap = 'round'; g.strokeStyle = C.shell;
      for (let sd = -1; sd <= 1; sd += 2) {
        const mid = sd > 0 ? na : na + Math.PI;
        g.beginPath();
        g.arc(cp.x + nx * off * sd, cp.y + ny * off * sd, r * 0.88, mid - Math.PI / 2 + gap, mid + Math.PI / 2 - gap);
        g.stroke();
      }
      g.globalAlpha = 1;
    }
    function drawCaps(g) {
      for (let i = 0; i < caps.length; i++) {
        const cp = caps[i];
        if (cp.state === 1) { drawRuptured(g, cp); continue; }
        const dx = (cp.ix - cp.half - 1) / dpr, dy = (cp.iy - cp.half - 1) / dpr, sz = cp.sz / dpr;
        let k = 1;
        if (cp.state === 2) { k = reduced ? 1 : clamp01((t - cp.rt) / 0.7); if (k >= 1) cp.state = 0; }
        if (k < 1) {
          const e = Math.max(0.001, easeBack(k));
          g.globalAlpha = Math.min(1, k * 1.6);
          g.drawImage(atlas, cp.ax, cp.ay, cp.sz, cp.sz, cp.x - (cp.x - dx) * e, cp.y - (cp.y - dy) * e, sz * e, sz * e);
          g.globalAlpha = 1;
        } else g.drawImage(atlas, cp.ax, cp.ay, cp.sz, cp.sz, dx, dy, sz, sz);
      }
      g.globalCompositeOperation = 'lighter';
      for (let i = 0; i < caps.length; i++) {
        const cp = caps[i];
        if (cp.state === 1) continue;
        const k = cp.state === 2 ? clamp01((t - cp.rt) / 0.7) : 1;
        const r = cp.r * 3.4;
        g.globalAlpha = (reduced ? 0.15 : 0.13 + 0.06 * Math.sin(t * 1.7 + cp.ph)) * k;
        g.drawImage(glowSpr, cp.x - r, cp.y - r, r * 2, r * 2);
      }
      g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
    }
    function drawFx(g) {
      g.globalCompositeOperation = 'lighter';
      for (let i = 0; i < flashes.length; i++) {
        const f = flashes[i];
        if (!f.on) continue;
        const k = (t - f.t0) / 0.45;
        if (k >= 1 || k < 0) { f.on = false; continue; }
        const r = f.size * (0.55 + 0.6 * k);
        g.globalAlpha = (1 - k) * (1 - k);
        g.drawImage(hotSpr, f.x - r, f.y - r, r * 2, r * 2);
      }
      for (let i = 0; i < POOL; i++) {
        const p = pool[i];
        if (!p.on || p.k > 1) continue;
        const lk = p.life / p.max;
        const a = p.k === 1 ? Math.min(1, (1 - lk) * 3) * Math.min(1, p.life * 8) : 1 - lk;
        const r = p.size * 2.3;
        g.globalAlpha = a * 0.9;
        g.drawImage(glowSpr, p.x - r, p.y - r, r * 2, r * 2);
      }
      g.globalCompositeOperation = 'source-over';
      g.strokeStyle = C.accentS;
      for (let i = 0; i < rings.length; i++) {
        const rg = rings[i];
        if (!rg.on) continue;
        const k = (t - rg.t0) / 0.7;
        if (k >= 1 || k < 0) { rg.on = false; continue; }
        g.globalAlpha = Math.pow(1 - k, 1.5) * 0.9;
        g.lineWidth = 1.6 * (1 - k) + 0.4;
        g.beginPath(); g.arc(rg.x, rg.y, rg.r0 + (rg.r1 - rg.r0) * ease3(k), 0, TAU); g.stroke();
      }
      for (let pass = 2; pass <= 3; pass++) {
        g.fillStyle = pass === 2 ? C.shell : C.dust;
        for (let i = 0; i < POOL; i++) {
          const p = pool[i];
          if (!p.on || p.k !== pass) continue;
          g.globalAlpha = (1 - p.life / p.max) * (pass === 2 ? 0.95 : 0.7);
          g.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
        }
      }
      g.globalAlpha = 1;
    }
    const inSlab = (x, y) => x >= S.x0 && x <= S.x1 && y >= S.y0 && y <= S.y1;
    function drawCursor(g) {
      if (!hover.on || !inSlab(hover.x, hover.y)) return;
      const r = ptr.down ? 5.5 : 8;
      g.globalCompositeOperation = 'lighter'; g.globalAlpha = 0.35;
      g.drawImage(glowSpr, hover.x - 11, hover.y - 11, 22, 22);
      g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
      g.beginPath(); g.arc(hover.x, hover.y, r, 0, TAU); g.strokeStyle = C.accentS; g.lineWidth = 1.3; g.stroke();
      g.beginPath(); g.arc(hover.x, hover.y, 1.5, 0, TAU); g.fillStyle = C.hot; g.fill();
    }
    function render() {
      if (!built) return;
      if (D0 < D2 && D1 < D3) {
        recomposite(D0 * dpr - 2, D1 * dpr - 2, D2 * dpr + 2, D3 * dpr + 2);
        D0 = D1 = Infinity; D2 = D3 = -Infinity;
      }
      const g = ctx;
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      g.drawImage(base, 0, 0);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (let k = 0; k < active.length; k++) drawBody(g, active[k]);
      drawCaps(g);
      for (let k = 0; k < active.length; k++) drawGlow(g, active[k]);
      drawFx(g);
      drawCursor(g);
    }

    // ── behaviour ───────────────────────────────────────
    function updateReadout() {
      let txt = 'Slab intact';
      const c = focus;
      if (c && c.n > 1) {
        const n = c.n, Fl = c.fill, Ss = c.s;
        let sealed = 0;
        for (let i = 1; i < n; i++) if (Fl[i] + Fl[i - 1] > 1) sealed += Ss[i] - Ss[i - 1];
        txt = 'Crack sealed ' + Math.round((100 * sealed) / Math.max(1e-6, Ss[n - 1])) + '%';
      }
      if (txt !== lastText) { readout.textContent = txt; lastText = txt; }
    }
    function autoCrack() {
      const ltr = Math.random() < 0.5;
      const xs = ltr ? S.x0 + 0.5 : S.x1 - 0.5, xe = ltr ? S.x1 - 0.5 : S.x0 + 0.5;
      const ymin = S.y0 + S.h * 0.14, ymax = S.y1 - S.h * 0.14;
      let y = lerp(ymin, ymax, 0.15 + Math.random() * 0.7);
      const y0 = y, wps = [], used = [], N = S.w > 420 ? 3 : 2;
      for (let k = 1; k <= N; k++) {
        const x = lerp(xs, xe, k / (N + 1) + (Math.random() - 0.5) * 0.08);
        let best = null, bs = 1e9;
        for (let j = 0; j < caps.length; j++) {
          const cp = caps[j];
          if (cp.state !== 0 || used.indexOf(cp) >= 0) continue;
          const dx = Math.abs(cp.x - x), dy = Math.abs(cp.y - y);
          if (dx > S.w * 0.13 || dy > S.h * 0.34) continue;
          const sc = dx + dy * 0.9;
          if (sc < bs) { bs = sc; best = cp; }
        }
        if (best) { used.push(best); wps.push({ x: best.x, y: best.y }); y = best.y; }
        else { y = clamp(y + (Math.random() - 0.5) * S.h * 0.3, ymin, ymax); wps.push({ x, y }); }
      }
      wps.push({ x: xe, y: clamp(y + (Math.random() - 0.5) * S.h * 0.3, ymin, ymax), edge: true });
      return newCrack(xs, y0, { auto: true, edgeStart: true, wps, speed: Math.max(260, S.w / 1.6), heading: ltr ? 0 : Math.PI });
    }
    function tapImpact(x, y) {
      x = clamp(x, S.x0 + 2, S.x1 - 2); y = clamp(y, S.y0 + 2, S.y1 - 2);
      let best = null, bd = S.w * 0.3;
      for (let j = 0; j < caps.length; j++) {
        const cp = caps[j];
        if (cp.state !== 0) continue;
        const d = Math.hypot(cp.x - x, cp.y - y);
        if (d < bd && d > cp.r + 2) { bd = d; best = cp; }
      }
      const a0 = best ? Math.atan2(best.y - y, best.x - x) : Math.random() * TAU;
      const arms = Math.random() < 0.55 ? 3 : 2;
      for (let k = 0; k < arms; k++) {
        const a = a0 + (k * TAU) / arms + (k ? (Math.random() - 0.5) * 0.8 : 0);
        const L = S.w * (0.09 + Math.random() * 0.09);
        const wps = [];
        let ex = x + Math.cos(a) * L, ey = y + Math.sin(a) * L;
        if (k === 0 && best) { wps.push({ x: best.x, y: best.y }); ex = best.x + Math.cos(a) * L * 0.5; ey = best.y + Math.sin(a) * L * 0.5; }
        wps.push({ x: clamp(ex, S.x0 + 1, S.x1 - 1), y: clamp(ey, S.y0 + 1, S.y1 - 1) });
        newCrack(x, y, { auto: true, edgeStart: false, wps, speed: 380, heading: a, wScale: 0.85 });
      }
      if (!reduced) {
        spawnFlash(x, y, 16 + us * 2);
        for (let k = 0; k < 10; k++) {
          const p = spawn(3); if (!p) break;
          const a = Math.random() * TAU, v = rand(20, 70);
          p.x = x; p.y = y; p.vx = Math.cos(a) * v; p.vy = Math.sin(a) * v - 15; p.size = rand(0.8, 1.6); p.max = rand(0.4, 0.8);
        }
      }
    }
    function maybeAuto() {
      if (ptr.down || active.length) return;
      const idle = Math.max(lastInteraction, lastBake, 0);
      if (t - idle >= (autoCount === 0 && !userTouched ? 0.8 : 4)) { autoCrack(); autoCount++; }
    }
    function update(dt) {
      t += dt;
      if (!reduced) maybeAuto();
      for (let k = 0; k < active.length; k++) {
        const c = active[k];
        if (c.growing) grow(c, dt);
        if (!c.dead) computeCrack(c);
      }
      for (let k = active.length - 1; k >= 0; k--) {
        const c = active[k];
        if (c.dead) {
          active.splice(k, 1); dropPushes(c);
          if (focus === c) focus = seams.length ? seams[seams.length - 1] : null;
        } else checkBake(c);
      }
      updateSeams(dt);
      updateStones(dt);
      updateParticles(dt);
      updateReadout();
    }

    // reduced motion: advance the simulation off-screen, then draw a single still frame
    function simulate(sec) { const n = Math.ceil(sec * 60); for (let k = 0; k < n; k++) update(1 / 60); }
    function growAll(maxSec) {
      for (let k = 0; k < maxSec * 60; k++) {
        let any = false;
        for (let j = 0; j < active.length; j++) if (active[j].growing) any = true;
        if (!any) break;
        update(1 / 60);
      }
    }
    function settleAll() { while (active.length) { const c = active[0]; finalize(c); bake(c); } }
    function stillFrame() {
      settleAll();
      autoCrack(); growAll(15); simulate(0.3);
      render();
    }

    // ── build / resize ─────────────────────────────────
    function resetDynamic() {
      active.length = 0; seams.length = 0; focus = null; ptr.crack = null; ptr.down = false;
      for (let i = 0; i < POOL; i++) pool[i].on = false;
      for (let i = 0; i < flashes.length; i++) { flashes[i].on = false; rings[i].on = false; }
      D0 = D1 = Infinity; D2 = D3 = -Infinity;
      lastText = '';
    }
    function build() {
      const w = el.clientWidth, h = el.clientHeight;
      if (w < 40 || h < 40) return;
      W = w; H = h; dpr = Math.min(2, window.devicePixelRatio || 1);
      CW = Math.round(W * dpr); CH = Math.round(H * dpr);
      canvas.width = CW; canvas.height = CH;
      readColors();
      layout();
      resetDynamic();
      genScene();
      paste = makeCanvas(CW, CH); pctx = paste.getContext('2d');
      base = makeCanvas(CW, CH); bctx = base.getContext('2d');
      scratch = makeCanvas(CW, CH); sctx = scratch.getContext('2d');
      if (!grainTile) grainTile = makeGrain();
      glowSpr = glowSprite(C.accent, false);
      hotSpr = glowSprite(C.accent, true);
      buildAtlas();
      renderPaste();
      buildOverlays();
      recomposite(0, 0, CW, CH);
      built = true;
      updateReadout();
      if (reduced) stillFrame(); else render();
      sync();
    }
    let rzTimer = 0;
    function onResize() {
      if (!built) { build(); return; }
      clearTimeout(rzTimer);
      rzTimer = setTimeout(() => {
        if (el.clientWidth !== W || el.clientHeight !== H || Math.min(2, window.devicePixelRatio || 1) !== dpr) build();
      }, 120);
    }
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(el);
    window.addEventListener('resize', onResize);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (built) { renderPaste(); dirtyCss(0, 0, W, H); render(); } });
    }

    // ── animation loop: only while on screen and the tab is visible ─
    let onScreen = false, raf = 0, last = 0;
    function frame(now) {
      raf = 0;
      let dt = (now - last) / 1000;
      last = now;
      dt = clamp(dt, 0, 0.05);
      update(dt);
      render();
      if (onScreen && !document.hidden && !reduced) raf = requestAnimationFrame(frame);
    }
    function sync() {
      const want = built && onScreen && !document.hidden && !reduced;
      if (want && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
      else if (!want && raf) { cancelAnimationFrame(raf); raf = 0; }
    }
    if (window.IntersectionObserver) {
      new IntersectionObserver((ents) => { onScreen = ents[ents.length - 1].isIntersecting; sync(); }, { rootMargin: '40px' }).observe(el);
    } else onScreen = true;
    document.addEventListener('visibilitychange', sync);
    if (mq) {
      const onMq = () => {
        reduced = mq.matches;
        if (!built) return;
        if (reduced) { sync(); for (let i = 0; i < POOL; i++) pool[i].on = false; stillFrame(); } else sync();
      };
      if (mq.addEventListener) mq.addEventListener('change', onMq); else if (mq.addListener) mq.addListener(onMq);
    }

    // ── input ───────────────────────────────────────────
    function local(e) {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) * (W / (r.width || W)), (e.clientY - r.top) * (H / (r.height || H))];
    }
    function startUser(x, y) {
      userTouched = true; hint.style.opacity = '0';
      if (reduced) settleAll();
      x = clamp(x, S.x0 + 0.5, S.x1 - 0.5); y = clamp(y, S.y0 + 0.5, S.y1 - 0.5);
      const edge = x <= S.x0 + 0.5 || x >= S.x1 - 0.5 || y <= S.y0 + 0.5 || y >= S.y1 - 0.5;
      ptr.crack = newCrack(x, y, { auto: false, edgeStart: edge, speed: 1500 });
    }
    function queue(x, y) {
      const c = ptr.crack;
      if (!c) return;
      x = clamp(x, S.x0 + 0.5, S.x1 - 0.5); y = clamp(y, S.y0 + 0.5, S.y1 - 0.5);
      const L = c.qx.length;
      const lx = L ? c.qx[L - 1] : c.x[c.n - 1], ly = L ? c.qy[L - 1] : c.y[c.n - 1];
      if (Math.hypot(x - lx, y - ly) < 5) return;
      if (c.qi > 64 && c.qi === L) { c.qx.length = 0; c.qy.length = 0; c.qi = 0; }
      if (c.qx.length === 0 && c.n === 1) c.heading = Math.atan2(y - c.y[0], x - c.x[0]);
      c.qx.push(x); c.qy.push(y);
    }
    canvas.addEventListener('pointerdown', (e) => {
      if (!built || ptr.down || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const p = local(e);
      ptr.down = true; ptr.id = e.pointerId; ptr.sx = p[0]; ptr.sy = p[1];
      ptr.moved = false; ptr.crack = null; ptr.type = e.pointerType; ptr.t0 = performance.now();
      lastInteraction = t;
      if (e.pointerType === 'mouse') { try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ } }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!built) return;
      const p = local(e);
      if (e.pointerType === 'mouse') {
        hover.on = true; hover.x = p[0]; hover.y = p[1];
        canvas.style.cursor = inSlab(p[0], p[1]) ? 'none' : '';
      }
      if (ptr.down && e.pointerId === ptr.id) {
        lastInteraction = t;
        if (!ptr.moved) {
          const dx = p[0] - ptr.sx, dy = p[1] - ptr.sy, thr = ptr.type === 'mouse' ? 4 : 9;
          if (dx * dx + dy * dy > thr * thr) {
            if (ptr.type !== 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.2) ptr.down = false; // a vertical swipe scrolls the page
            else { ptr.moved = true; startUser(ptr.sx, ptr.sy); queue(p[0], p[1]); }
          }
        } else queue(p[0], p[1]);
        if (reduced && ptr.crack) {
          const c = ptr.crack;
          for (let k = 0; k < 240 && c.growing && c.qi < c.qx.length; k++) update(1 / 60);
        }
      }
      if (reduced) render();
    });
    function release(e) {
      if (!ptr.down || e.pointerId !== ptr.id) return;
      ptr.down = false;
      const p = local(e);
      if (ptr.moved && ptr.crack) {
        ptr.crack.released = true;
        if (reduced) { growAll(10); simulate(1); }
      } else if (e.type === 'pointerup' && performance.now() - ptr.t0 < 450 && inSlab(p[0], p[1])) {
        userTouched = true; hint.style.opacity = '0';
        if (reduced) settleAll();
        tapImpact(ptr.sx, ptr.sy);
        if (reduced) { growAll(10); simulate(0.9); }
      }
      ptr.crack = null;
      lastInteraction = t;
      if (reduced) render();
    }
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', (e) => { if (ptr.down && e.pointerId === ptr.id) release(e); });
    canvas.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse') return;
      hover.on = false;
      if (reduced) render();
    });
    btn.addEventListener('click', () => {
      if (!built) return;
      userTouched = true; lastInteraction = t;
      if (reduced) { settleAll(); autoCrack(); growAll(15); simulate(0.3); render(); } else autoCrack();
    });

    build();
  }

  // Without WebGL2 this mounts at once. With it, heal3d.js claims the figure and calls
  // FX2D.heal(el) only on failure; if it never claims a node (failed to load), mount the 2D
  // figure after the page has loaded so the card is never blank.
  let count = 0;
  function mountOnce(el) {
    if (el.__healFx || el.dataset.fxMounted) return;
    el.__healFx = true;
    el.dataset.fxMounted = '2d';
    mount(el, count++);
  }
  window.FX2D = window.FX2D || {};
  window.FX2D.heal = mountOnce;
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
