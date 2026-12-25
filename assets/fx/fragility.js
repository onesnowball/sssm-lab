/* Seismic fragility. A reinforced-concrete frame with an open ground storey (piloti) sways under
   the chosen shaking intensity and picks up damage, linked to lognormal fragility curves
   P(DS >= ds | Sa) fitted to illustrative multiple-stripe simulation results.
   The slider, or a horizontal drag on the plot, sets Sa; a tap on the building gives it a shove.
   Plain canvas, no dependencies. This is the 2D version: without WebGL2 it mounts on every
   [data-fx="fragility"]; with WebGL2 the three.js version (fragility3d.js) takes the figure and
   only calls FX2D.fragility(el) if three.js or a WebGL context fails. */
(() => {
  'use strict';

  const STATES = ['Slight', 'Moderate', 'Extensive', 'Complete'];
  const TAGS = ['No damage', 'Slight', 'Moderate', 'Extensive', 'Complete'];
  const SPOKEN = ['no damage', 'slight damage', 'moderate damage', 'extensive damage', 'complete damage'];
  const MEDIAN = [0.25, 0.5, 0.9, 1.5]; // g, illustrative
  const BETA = 0.5;
  const SA_MAX = 2;
  const SA_START = 0.62;
  const STOREYS = 5;
  const BAYS = 3;
  const SAMPLES = 160;
  const FONT = '600 12px Archivo, "Helvetica Neue", Arial, sans-serif';
  const TAU = Math.PI * 2;
  const reduceMQ = matchMedia('(prefers-reduced-motion: reduce)');
  let uid = 0;

  /* ── math ─────────────────────────────────────────── */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const easeOut = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const erf = (x) => { // Abramowitz & Stegun 7.1.26
    const sg = x < 0 ? -1 : 1; x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return sg * y;
  };
  const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
  const frag = (sa, m) => (sa <= 1e-6 ? 0 : Phi(Math.log(sa / m) / BETA));
  const mulberry = (seed) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pct = (p) => (p < 0.005 ? '<1%' : p > 0.995 ? '>99%' : `${Math.round(p * 100)}%`);

  /* ── colour ───────────────────────────────────────── */
  const parseColor = (str, fb) => {
    str = (str || '').trim();
    let m = str.match(/^#([0-9a-f]{3,8})$/i);
    if (m) {
      let h = m[1];
      if (h.length < 6) h = h.split('').map((c) => c + c).join('');
      const n = parseInt(h.slice(0, 6), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
    }
    m = str.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && p.every((v) => !Number.isNaN(v))) return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    }
    return fb;
  };
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const css = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
  const mixCss = (a, b, t, al = 1) => `rgba(${(a[0] + (b[0] - a[0]) * t) | 0},${(a[1] + (b[1] - a[1]) * t) | 0},${(a[2] + (b[2] - a[2]) * t) | 0},${al})`;
  const WHITE = [255, 255, 255];

  // Pre-rendered glows: a hot core for dots, a soft wash for auras.
  const sprite = (c, size, stops) => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const g = cv.getContext('2d'), r = size / 2;
    const grd = g.createRadialGradient(r, r, 0, r, r, r);
    for (const [o, a] of stops) grd.addColorStop(o, css(c, a));
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
    return cv;
  };
  const GLOW = [[0, 1], [0.16, 0.7], [0.42, 0.16], [1, 0]];
  const SOFT = [[0, 0.55], [0.45, 0.2], [1, 0]];

  const rr = (c, x, y, w, h, r) => {
    r = Math.min(r, w / 2, h / 2);
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  };

  /* ── shared, seeded data ──────────────────────────── */
  // Multiple-stripe "simulations": fraction of records reaching each state at Sa = 0.1 … 2.0 g.
  const POINTS = (() => {
    const r = mulberry(4242);
    const gauss = () => { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * r()); };
    const sa = [], p = [], k = [], ph = [];
    for (let s = 1; s <= 20; s++) {
      const x = s * 0.1;
      for (let q = 0; q < 4; q++) {
        const f = frag(x, MEDIAN[q]);
        if (f < 0.006 || f > 0.994) continue;
        sa.push(x);
        p.push(clamp(f + gauss() * Math.sqrt((f * (1 - f)) / 36), 0.004, 0.996));
        k.push(q);
        ph.push(r() * TAU);
      }
    }
    return { n: sa.length, sa: Float32Array.from(sa), p: Float32Array.from(p), k: Uint8Array.from(k), ph: Float32Array.from(ph) };
  })();

  // Cracks, in storey-height units, anchored at beam-column joints. Lower storeys crack first:
  // hairlines at infill corners and column ends, then diagonal cracks across the infill walls,
  // then shear cracks in the open ground-storey columns.
  const CRACKS = (() => {
    const r = mulberry(20171115);
    const out = [];
    const zig = (ox, oy, ang, len, segs, amp) => { // jagged polyline: alternating kinks around a heading
      const pts = new Float32Array((segs + 1) * 2), cum = new Float32Array(segs + 1);
      let x = ox, y = oy, acc = 0;
      const flip = r() < 0.5 ? 1 : -1;
      pts[0] = x; pts[1] = y;
      for (let n = 1; n <= segs; n++) {
        const a = ang + (n % 2 ? flip : -flip) * amp * (0.4 + r() * 0.8) + (r() - 0.5) * 0.25;
        const l = (len / segs) * (0.6 + r() * 0.8);
        x += Math.cos(a) * l; y += Math.sin(a) * l; acc += l;
        pts[n * 2] = x; pts[n * 2 + 1] = y; cum[n] = acc;
      }
      return { pts, cum, len: acc };
    };
    const add = (c, i, j, mid, t0, span, kind) => { Object.assign(c, { i, j, mid, t0, t1: t0 + span, kind }); out.push(c); return c; };
    const pick = (a) => a[(r() * a.length) | 0];
    const diag = (sx, sy) => Math.atan2(sy, sx * 1.05);
    for (let i = 1; i <= STOREYS; i++) {
      for (let j = 0; j <= BAYS; j++) {
        const sides = j === 0 ? [1] : j === BAYS ? [-1] : [-1, 1];
        // Infilled storeys next to this joint: the one above (i + 1) and, from floor 2 up, the one below (i).
        const vdirs = [];
        if (i < STOREYS) vdirs.push(-1);
        if (i >= 2) vdirs.push(1);
        for (let h = 0; h < 2; h++) {
          const sx = pick(sides), sy = pick(vdirs), storey = sy < 0 ? i + 1 : i;
          const c = zig(sx * (0.07 + r() * 0.07), sy * (0.07 + r() * 0.05), diag(sx, sy) + (r() - 0.5) * 0.5, 0.12 + r() * 0.1, 4, 0.5);
          add(c, i, j, false, 0.3 + 0.2 * (storey - 2) + r() * 0.35, 0.45, 0);
        }
        // Diagonal cracking across the infill walls of storeys 2 and 3.
        for (const sy of vdirs) {
          const storey = sy < 0 ? i + 1 : i;
          if (storey > 3 || r() < 0.35) continue;
          const sx = pick(sides), ang = diag(sx, sy) + (r() - 0.5) * 0.2;
          const t0 = 1.5 + 0.4 * (storey - 2) + r() * 0.35;
          const c = add(zig(sx * 0.09, sy * 0.08, ang, 0.5 + r() * 0.25, 7, 0.45), i, j, false, t0, 0.7, 1);
          const m = 3 + ((r() * 3) | 0);
          add(zig(c.pts[m * 2], c.pts[m * 2 + 1], ang + (r() < 0.5 ? -0.8 : 0.8), 0.14 + r() * 0.08, 3, 0.4), i, j, false, t0 + 0.35, 0.4, 1);
        }
      }
    }
    // Ground-storey columns: flexural hairlines at both ends, then diagonal shear cracks.
    for (let j = 0; j <= BAYS; j++) {
      for (let h = 0; h < 2; h++) {
        add(zig(-0.06, -(0.05 + h * 0.07 + r() * 0.03), (r() - 0.5) * 0.3, 0.12, 3, 0.35), 0, j, false, 0.9 + r() * 0.5, 0.4, 0);
        add(zig(-0.06, 0.08 + h * 0.07 + r() * 0.03, (r() - 0.5) * 0.3, 0.12, 3, 0.35), 1, j, false, 0.9 + r() * 0.5, 0.4, 0);
      }
      const t0 = 2.15 + r() * 0.3, a = r() < 0.5 ? 0.75 : Math.PI - 0.75;
      add(zig(-Math.cos(a) * 0.08, -0.06 - Math.sin(a) * 0.08, a, 0.17, 3, 0.3), 0, j, true, t0, 0.45, 1);
      add(zig(-Math.cos(a) * 0.08, 0.06 - Math.sin(a) * 0.08, a, 0.17, 3, 0.3), 0, j, true, t0 + 0.15, 0.45, 1);
    }
    return out;
  })();

  /* ── figure ───────────────────────────────────────── */
  class Fragility {
    constructor(el) {
      this.el = el;
      this.n = ++uid;
      this.reduced = reduceMQ.matches;
      this.canvas = document.createElement('canvas');
      this.canvas.setAttribute('aria-hidden', 'true');
      this.ctx = this.canvas.getContext('2d');
      this.layer = document.createElement('canvas');
      this.lctx = this.layer.getContext('2d');
      el.appendChild(this.canvas);

      this.w = 0; this.h = 0; this.dpr = 1; this.L = null;
      this.saT = SA_START; this.saV = this.reduced ? SA_START : 0; this.saVel = 0;
      this.sweep = !this.reduced; this.intro = this.reduced ? 1 : 0;
      this.P = new Float64Array(4); this.Pd = new Float64Array(5);
      this.D = 0; this.x01 = 0; this.ml = -1;
      this.tint = [0, 0, 0]; this.wall = [0, 0, 0]; this.tintSet = false; this.rowW = new Float64Array(5);
      this.t = 0; this.ph1 = 0; this.ph2 = 0; this.phG = 0; this.kx = 0; this.kv = 0;
      this.fx = new Float64Array(STOREYS + 1); this.fy = new Float64Array(STOREYS + 1);
      this.lean = 0; this.hinge = 0; this.xg = 0; this.q1 = 0; this.tagPop = 0;
      const DN = 72;
      this.dN = DN; this.dI = 0; this.dAcc = 0;
      this.dx = new Float32Array(DN); this.dy = new Float32Array(DN); this.dvx = new Float32Array(DN);
      this.dvy = new Float32Array(DN); this.dz = new Float32Array(DN); this.dl = new Float32Array(DN);
      this.ppx = new Float32Array(POINTS.n); this.ppy = new Float32Array(POINTS.n);
      this.cvx = new Float32Array(SAMPLES + 1);
      this.cvy = [0, 1, 2, 3].map(() => new Float32Array(SAMPLES + 1));
      this.visible = false; this.raf = 0; this.last = 0; this.dirty = true;
      this.drag = false; this.pending = false; this.pid = null;
      this.tick = this.tick.bind(this);

      this.introFactors();
      this.computeProbs();
      this.buildUI();
      this.bind();
    }

    buildUI() {
      const id = `fx-fragility-${this.n}`;
      const hint = document.createElement('div');
      hint.className = 'fx-hint';
      hint.textContent = 'Slide the shaking intensity';
      const ui = document.createElement('div');
      ui.className = 'fx-ui';
      const label = document.createElement('label');
      label.className = 'fx-label';
      label.htmlFor = `${id}-sa`;
      label.textContent = 'Shaking intensity';
      const range = document.createElement('input');
      Object.assign(range, { type: 'range', className: 'fx-range', id: `${id}-sa`, min: '0', max: String(SA_MAX), step: '0.01' });
      range.value = SA_START.toFixed(2);
      range.setAttribute('aria-label', 'Shaking intensity, spectral acceleration Sa in g');
      const out = document.createElement('span');
      out.className = 'fx-readout';
      out.id = `${id}-out`;
      ui.append(label, range, out);
      this.el.append(hint, ui);
      this.labelEl = label; this.range = range; this.out = out;
      range.addEventListener('input', () => this.setTarget(parseFloat(range.value), false));
      this.syncUI();
    }

    syncUI() {
      const v = this.saT.toFixed(2);
      this.out.textContent = `Sa ${v} g`;
      // Name the state the target intensity leads to, for screen readers.
      let best = 0, bp = -1, prev = 1;
      for (let k = 0; k <= 4; k++) {
        const p = k < 4 ? frag(this.saT, MEDIAN[k]) : 0, d = prev - p;
        if (d > bp) { bp = d; best = k; }
        prev = p;
      }
      this.range.setAttribute('aria-valuetext', `${v} g, most likely ${SPOKEN[best]}`);
    }

    bind() {
      new ResizeObserver(() => this.resize()).observe(this.el);
      new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.sync(); }).observe(this.el);
      document.addEventListener('visibilitychange', () => this.sync());
      const onReduce = () => {
        this.reduced = reduceMQ.matches;
        if (this.reduced) {
          this.intro = 1; this.sweep = false; this.saV = this.saT; this.saVel = 0;
          this.kx = this.kv = 0; this.dl.fill(0);
          this.computeProbs(); this.snap();
        }
        this.introFactors();
        this.buildStatic(); this.draw(); this.sync();
      };
      if (reduceMQ.addEventListener) reduceMQ.addEventListener('change', onReduce);
      else if (reduceMQ.addListener) reduceMQ.addListener(onReduce);

      const cv = this.canvas;
      cv.addEventListener('pointerdown', (e) => this.onDown(e));
      cv.addEventListener('pointermove', (e) => this.onMove(e));
      cv.addEventListener('pointerup', (e) => this.onUp(e, false));
      cv.addEventListener('pointercancel', (e) => this.onUp(e, true));
      cv.addEventListener('pointerleave', () => { if (!this.drag) cv.style.cursor = ''; });

      if (document.fonts && document.fonts.load) {
        document.fonts.load(FONT).then(() => { if (this.L) { this.measure(); this.buildStatic(); this.draw(); } }).catch(() => {});
      }
    }

    /* ── input ── */
    setTarget(sa, fromPlot) {
      this.saT = clamp(Math.round(sa * 100) / 100, 0, SA_MAX);
      if (fromPlot) this.range.value = this.saT.toFixed(2);
      this.syncUI();
      if (this.sweep) { this.sweep = false; this.saVel = 0; }
      if (this.reduced) { this.saV = this.saT; this.computeProbs(); this.snap(); this.draw(); }
    }

    local(e) { const b = this.canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; }
    inPlot(x, y) { const L = this.L; return !!L && x >= L.x0 - 14 && x <= L.x1 + 14 && y >= L.y0 - 14 && y <= L.y1 + 26; }
    inBuilding(x, y) {
      const L = this.L;
      return !!L && x >= L.bx0 - 18 && x <= L.bx0 + L.bay * BAYS + 18 && y >= L.ground - L.Hb - 12 && y <= L.ground + 8;
    }
    fromX(x) { const L = this.L; this.setTarget(clamp((x - L.x0) / L.pw, 0, 1) * SA_MAX, true); }

    onDown(e) {
      const [x, y] = this.local(e);
      if (this.inPlot(x, y)) {
        this.pid = e.pointerId; this.sx = x; this.sy = y;
        if (e.pointerType === 'touch') this.pending = true; // wait: horizontal drag or tap is ours, vertical is a scroll
        else { this.drag = true; this.fromX(x); e.preventDefault(); }
        try { this.canvas.setPointerCapture(e.pointerId); } catch { /* not capturable: fine */ }
      } else if (this.inBuilding(x, y)) {
        this.shove(x);
      }
    }
    onMove(e) {
      const [x, y] = this.local(e);
      if (e.pointerId === this.pid) {
        if (this.pending) {
          const dx = Math.abs(x - this.sx), dy = Math.abs(y - this.sy);
          if (dx > 6 && dx > dy) { this.pending = false; this.drag = true; } else if (dy > 10) this.pending = false;
        }
        if (this.drag) { this.fromX(x); return; }
      }
      if (e.pointerType === 'mouse' && !this.drag) {
        this.canvas.style.cursor = this.inPlot(x, y) ? 'ew-resize' : this.inBuilding(x, y) && !this.reduced ? 'pointer' : '';
      }
    }
    onUp(e, cancel) {
      if (e.pointerId !== this.pid) return;
      if (this.pending && !cancel) this.fromX(this.local(e)[0]);
      this.pending = false; this.drag = false; this.pid = null;
    }

    shove(x) {
      if (this.reduced || !this.L) return;
      const L = this.L, w = TAU * this.freq();
      this.kv += (x < L.cx ? 1 : -1) * L.Hb * 0.05 * w;
      const amp = Math.hypot(this.kx, this.kv / w), max = L.Hb * 0.11;
      if (amp > max) { this.kx *= max / amp; this.kv *= max / amp; }
      if (this.D > 1.5) for (let n = 0; n < 5; n++) this.spawn();
    }

    freq() { return 0.9 * (1 - 0.32 * clamp(this.D / 4, 0, 1)); } // the period lengthens as the frame softens

    /* ── loop ── */
    sync() {
      const run = this.visible && !document.hidden && !this.reduced && this.w > 0;
      if (run && !this.raf) { this.last = performance.now(); this.raf = requestAnimationFrame(this.tick); }
      else if (!run && this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    }

    tick(now) {
      const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
      this.last = now;
      this.update(dt);
      if (this.dirty) { this.buildStatic(); this.dirty = false; }
      this.draw();
      this.raf = requestAnimationFrame(this.tick);
    }

    introFactors() {
      const i = this.intro;
      this.introB = easeOut(clamp(i * 1.7, 0, 1));          // building rises
      this.reveal = easeOut(clamp((i - 0.08) / 0.7, 0, 1)); // curves are drawn
      this.markA = smooth(0.12, 0.35, i);
      this.barsA = smooth(0.25, 0.6, i);
    }

    computeProbs() {
      const sa = Math.max(0, this.saV), P = this.P, Pd = this.Pd;
      let D = 0;
      for (let k = 0; k < 4; k++) { P[k] = frag(sa, MEDIAN[k]); D += P[k]; }
      Pd[0] = 1 - P[0]; Pd[1] = P[0] - P[1]; Pd[2] = P[1] - P[2]; Pd[3] = P[2] - P[3]; Pd[4] = P[3];
      let ml = 0;
      for (let k = 1; k < 5; k++) if (Pd[k] > Pd[ml]) ml = k;
      if (ml !== this.ml) { if (this.ml >= 0) this.tagPop = 1; this.ml = ml; }
      this.D = D; // expected damage state, 0 … 4
      this.x01 = clamp(sa / SA_MAX, 0, 1);
    }

    snap() {
      if (!this.ramp) return;
      const c = this.ramp[this.ml];
      this.tint[0] = c[0]; this.tint[1] = c[1]; this.tint[2] = c[2]; this.tintSet = true;
      for (let k = 0; k < 5; k++) this.rowW[k] = k === this.ml ? 1 : 0;
      this.tagPop = 0;
    }

    update(dt) {
      this.t += dt;
      if (this.intro < 1) { this.intro = Math.min(1, this.intro + dt / 2); this.dirty = true; this.introFactors(); }
      if (this.sweep) {
        this.saV = this.saT * easeInOut(clamp((this.intro - 0.18) / 0.82, 0, 1));
        this.saVel = 0;
        if (this.intro >= 1) this.sweep = false;
      } else {
        const k = 140, d = 2 * Math.sqrt(k) * 0.9;
        this.saVel += (k * (this.saT - this.saV) - d * this.saVel) * dt;
        this.saV += this.saVel * dt;
      }
      this.computeProbs();
      if (this.ramp) {
        const e1 = 1 - Math.exp(-dt * 5), e2 = 1 - Math.exp(-dt * 9), tc = this.ramp[this.ml];
        for (let i = 0; i < 3; i++) this.tint[i] += (tc[i] - this.tint[i]) * e1;
        for (let k = 0; k < 5; k++) this.rowW[k] += ((k === this.ml ? 1 : 0) - this.rowW[k]) * e2;
      }
      const w = TAU * this.freq();
      this.ph1 += w * dt; this.ph2 += w * 3.2 * dt; this.phG += TAU * 2.3 * dt;
      this.kv += (-w * w * this.kx - 2 * 0.06 * w * this.kv) * dt; // free vibration after a shove
      this.kx += this.kv * dt;
      this.tagPop = Math.max(0, this.tagPop - dt * 2.5);
      this.stepDebris(dt);
    }

    // Floor displacements: first-mode sway (plus a touch of the second mode), ground motion,
    // and a soft-storey mechanism that concentrates drift in the open ground storey.
    floors() {
      const L = this.L, x = this.x01, still = this.reduced;
      const lean = smooth(2.45, 3.65, this.D), hinge = smooth(2.15, 3.0, this.D);
      const amp = L.Hb * (0.006 + 0.05 * x + 0.03 * x * x) * (1 + 0.3 * lean);
      const env = still ? 1 : 0.72 + 0.28 * Math.sin(this.t * 0.71) * Math.sin(this.t * 0.43 + 1.1);
      const q1 = still ? 0.8 : Math.sin(this.ph1) * env;
      const q2 = still ? 0 : Math.sin(this.ph2) * 0.13 * smooth(0.12, 0.7, x);
      const xg = still ? 0 : L.s * (0.25 + 5.5 * x) * (0.62 * Math.sin(this.phG) + 0.38 * Math.sin(this.phG * 1.61 + 0.7));
      const lp = lean * L.sh * 0.46;
      const drop = L.sh - Math.sqrt(L.sh * L.sh - lp * lp);
      const u1 = amp * q1 + this.kx;
      for (let i = 0; i <= STOREYS; i++) {
        const h = i / STOREYS;
        let phi = Math.sin((h * Math.PI) / 2);
        if (lean > 0) phi += ((i ? 0.6 + 0.4 * phi : 0) - phi) * lean;
        this.fx[i] = xg + (i ? lp : 0) + u1 * phi + amp * q2 * Math.sin(h * Math.PI * 1.5);
        this.fy[i] = L.ground - i * L.sh + (i ? drop : 0);
      }
      this.lean = lean; this.hinge = hinge; this.xg = xg; this.q1 = q1;
    }

    spawn() {
      const L = this.L;
      if (!L) return;
      let q = -1;
      for (let n = 0; n < this.dN; n++) { const c = (this.dI + n) % this.dN; if (this.dl[c] <= 0) { q = c; break; } }
      if (q < 0) return;
      this.dI = (q + 1) % this.dN;
      const i = 1 + ((Math.random() * 2) | 0), j = (Math.random() * (BAYS + 1)) | 0;
      this.dx[q] = L.bx0 + j * L.bay + this.fx[i] + (Math.random() - 0.5) * L.bay * 0.3;
      this.dy[q] = this.fy[i] + (Math.random() - 0.3) * L.sh * 0.2;
      this.dvx[q] = (Math.random() - 0.5) * 50 * L.s;
      this.dvy[q] = -Math.random() * 40 * L.s;
      this.dz[q] = (1 + Math.random() * 1.8) * Math.max(0.7, L.s);
      this.dl[q] = 1.4 + Math.random() * 1.2;
    }

    stepDebris(dt) {
      const L = this.L;
      if (!L) return;
      this.dAcc += smooth(1.75, 3.4, this.D) * 16 * (0.45 + 0.55 * Math.abs(this.q1)) * dt;
      while (this.dAcc >= 1) { this.dAcc -= 1; this.spawn(); }
      const gy = 900 * L.s;
      for (let q = 0; q < this.dN; q++) {
        if (this.dl[q] <= 0) continue;
        this.dvy[q] += gy * dt;
        this.dx[q] += this.dvx[q] * dt;
        this.dy[q] += this.dvy[q] * dt;
        const floor = L.ground - this.dz[q] * 0.5;
        if (this.dy[q] > floor) { this.dy[q] = floor; if (this.dvy[q] > 0) { this.dvy[q] *= -0.3; this.dvx[q] *= 0.55; } }
        this.dl[q] -= dt;
      }
    }

    /* ── sizing ── */
    resize() {
      const w = this.el.clientWidth, h = this.el.clientHeight;
      if (!w || !h) return;
      this.w = w; this.h = h;
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(w * this.dpr), H = Math.round(h * this.dpr);
      if (this.canvas.width !== W || this.canvas.height !== H) {
        this.canvas.width = W; this.canvas.height = H;
        this.layer.width = W; this.layer.height = H;
      }
      this.readColors();
      this.measure();
      this.layout();
      this.buildStatic();
      this.draw();
      this.sync();
    }

    readColors() {
      const cs = getComputedStyle(this.el);
      const v = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
      this.cAccent = v('--fx-accent', [77, 163, 255, 1]);
      this.cBg = v('--fx-bg', [12, 28, 44, 1]);
      this.cInk = v('--fx-ink', [238, 243, 247, 1]);
      this.cMuted = v('--fx-muted', [143, 164, 182, 1]);
      this.cLine = v('--fx-line', [255, 255, 255, 0.12]);
      this.cConcrete = v('--fx-concrete', [207, 200, 187, 1]);
      // Damage ramp: none (icy accent), slight (accent), moderate (amber), extensive (orange), complete (red).
      this.ramp = [mix(this.cAccent, this.cInk, 0.55), this.cAccent.slice(0, 3), [255, 209, 102], [255, 154, 60], [255, 90, 95]];
      this.rampStr = this.ramp.map((c) => css(c, 1));
      this.tagText = this.ramp.map((c) => mixCss(c, WHITE, 0.3));
      this.glow = this.ramp.map((c) => sprite(c, 64, GLOW));
      this.soft = this.ramp.map((c) => sprite(c, 128, SOFT));
      this.inkStr = css(this.cInk);
      this.mutedStr = css(this.cMuted);
      this.markStr = mixCss(this.cAccent, WHITE, 0.35);
      this.hairStr = 'rgba(255,232,200,0.9)';
      this.majorStr = 'rgb(255,112,96)';
      this.majorGlow = 'rgba(255,90,95,0.3)';
      this.concreteStr = css(this.cConcrete);
      if (!this.tintSet && this.ml >= 0) this.snap();
    }

    measure() {
      const c = this.ctx;
      c.font = FONT;
      this.tagW = TAGS.map((t) => c.measureText(t).width);
      this.stateW = Math.max(...STATES.map((t) => c.measureText(t).width));
      this.pctW = c.measureText('>99%').width;
      this.fitW = c.measureText('AI fit').width;
      this.simW = c.measureText('simulations').width;
    }

    layout() {
      const w = this.w, h = this.h, c = this.ctx;
      const s = clamp(w / 720, 0.45, 1.25);
      const wide = w >= 500;
      const L = { s, wide };
      const pad = wide ? Math.round(22 * s + 4) : 12;
      const top = wide ? 46 : 36;
      const bottom = h - (wide ? 66 : 60);
      const colW = Math.round(w * (wide ? 0.38 : 0.36));
      L.pad = pad; L.top = top; L.bottom = bottom; L.colW = colW;
      L.gx0 = Math.round(pad * 0.4); L.gx1 = pad + colW;
      // plot
      L.x0 = pad + colW + (wide ? 38 : 26);
      L.x1 = w - pad;
      L.y0 = top + (wide ? 10 : 6);
      if (wide) {
        L.rowH = clamp(Math.round(h * 0.04), 17, 22);
        L.barsTop = bottom - 4 * L.rowH;
        L.y1 = L.barsTop - 40;
      } else {
        L.y1 = bottom - 18;
      }
      L.pw = L.x1 - L.x0; L.ph = L.y1 - L.y0;
      // building
      L.ground = bottom - (wide ? 4 : 2);
      const avail = L.ground - (top + (wide ? 30 : 26));
      L.sh = (avail * 0.9) / STOREYS;
      L.Hb = L.sh * STOREYS;
      L.bay = Math.min(L.sh * 1.05, (colW - 28) / BAYS);
      L.cx = pad + colW / 2;
      L.bx0 = L.cx - (L.bay * BAYS) / 2;
      L.colLW = Math.max(1.4, 2.4 * s);
      L.slabT = Math.max(2.4, 4.2 * s);
      L.ov = 6 * s + 2;
      L.crackScale = Math.max(L.sh, 24);
      // bars
      L.labW = this.stateW + 14;
      L.valW = this.pctW + 10;
      L.tx0 = L.x0 + L.labW; L.tx1 = L.x1 - L.valW;
      L.trackH = Math.max(4, 5 * s + 1);
      // gradients (CSS-pixel space, used on the main context)
      const ink = this.cInk, acc = this.cAccent;
      L.groundGrad = c.createLinearGradient(L.gx0, 0, L.gx1, 0);
      L.groundGrad.addColorStop(0, css(ink, 0)); L.groundGrad.addColorStop(0.18, css(ink, 0.42));
      L.groundGrad.addColorStop(0.82, css(ink, 0.42)); L.groundGrad.addColorStop(1, css(ink, 0));
      L.hatchGrad = c.createLinearGradient(L.gx0, 0, L.gx1, 0);
      L.hatchGrad.addColorStop(0, css(ink, 0)); L.hatchGrad.addColorStop(0.25, css(ink, 0.11));
      L.hatchGrad.addColorStop(0.75, css(ink, 0.11)); L.hatchGrad.addColorStop(1, css(ink, 0));
      L.beamW = 44 * s + 14;
      L.beamGrad = c.createLinearGradient(-L.beamW / 2, 0, L.beamW / 2, 0);
      L.beamGrad.addColorStop(0, css(acc, 0)); L.beamGrad.addColorStop(0.5, css(acc, 0.2)); L.beamGrad.addColorStop(1, css(acc, 0));
      L.barGrad = [0, 1, 2, 3].map((k) => {
        const g = c.createLinearGradient(L.tx0, 0, L.tx1, 0), col = this.ramp[k + 1];
        g.addColorStop(0, css(col, 0.3)); g.addColorStop(1, css(col, 1));
        return g;
      });
      this.L = L;
      // curves and simulation points in pixels
      for (let i = 0; i <= SAMPLES; i++) {
        const sa = (i / SAMPLES) * SA_MAX;
        this.cvx[i] = L.x0 + (i / SAMPLES) * L.pw;
        for (let k = 0; k < 4; k++) this.cvy[k][i] = L.y1 - frag(sa, MEDIAN[k]) * L.ph;
      }
      for (let q = 0; q < POINTS.n; q++) {
        this.ppx[q] = L.x0 + (POINTS.sa[q] / SA_MAX) * L.pw;
        this.ppy[q] = L.y1 - POINTS.p[q] * L.ph;
      }
      this.labelEl.style.display = w < 430 ? 'none' : '';
    }

    /* ── static layer: grid, axes, bands, curves, legend ── */
    buildStatic() {
      const L = this.L;
      if (!L) return;
      const g = this.lctx, w = this.w, h = this.h, dpr = this.dpr, s = L.s;
      const { x0, x1, y0, y1, pw, ph } = L;
      const ink = this.cInk;
      const hair = (v) => (Math.round(v * dpr - 0.5) + 0.5) / dpr; // centre of a device pixel
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, this.layer.width, this.layer.height);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';

      // Blueprint grid, fading out toward the edges.
      const step = Math.max(14, Math.round(24 * s));
      g.beginPath();
      for (let x = (w % step) / 2; x < w; x += step) { const X = hair(x); g.moveTo(X, 0); g.lineTo(X, h); }
      for (let y = (h % step) / 2; y < h; y += step) { const Y = hair(y); g.moveTo(0, Y); g.lineTo(w, Y); }
      g.strokeStyle = css(ink, 0.05); g.lineWidth = 1 / dpr; g.stroke();
      g.globalCompositeOperation = 'destination-out';
      const fade = g.createRadialGradient(w * 0.45, h * 0.45, Math.min(w, h) * 0.15, w * 0.45, h * 0.45, Math.max(w, h) * 0.72);
      fade.addColorStop(0, 'rgba(0,0,0,0)'); fade.addColorStop(1, 'rgba(0,0,0,1)');
      g.fillStyle = fade; g.fillRect(0, 0, w, h);

      // Ambient light behind the plot.
      g.globalCompositeOperation = 'lighter';
      g.globalAlpha = 0.22;
      g.drawImage(this.soft[1], x0 - pw * 0.25, y0 - ph * 0.45, pw * 1.5, ph * 1.6);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';

      // Grid and axes.
      g.beginPath();
      for (let k = 1; k <= 4; k++) { const y = hair(y1 - (ph * k) / 4); g.moveTo(x0, y); g.lineTo(x1, y); }
      for (let k = 1; k <= 4; k++) { const x = hair(x0 + (pw * k) / 4); g.moveTo(x, y0); g.lineTo(x, y1); }
      g.strokeStyle = css(ink, 0.07); g.lineWidth = 1 / dpr; g.stroke();
      g.beginPath();
      g.moveTo(hair(x0), y0 - 4); g.lineTo(hair(x0), hair(y1)); g.lineTo(x1 + 4, hair(y1));
      for (let k = 0; k <= 4; k++) { const x = hair(x0 + (pw * k) / 4); g.moveTo(x, hair(y1)); g.lineTo(x, y1 + 4); }
      g.strokeStyle = css(ink, 0.34); g.lineWidth = 1; g.stroke();

      g.font = FONT; g.fillStyle = this.mutedStr;
      g.textAlign = 'center'; g.textBaseline = 'top';
      const xt = L.wide ? [0, 0.5, 1, 1.5, 2] : [0, 1, 2];
      for (const v of xt) {
        const lab = v === 0 ? '0' : v === 2 ? (L.wide ? '2.0 g' : '2 g') : L.wide ? v.toFixed(1) : String(v);
        const tw = g.measureText(lab).width;
        g.fillText(lab, Math.min(x0 + (v / SA_MAX) * pw, w - 4 - tw / 2), y1 + 8);
      }
      g.textAlign = 'right'; g.textBaseline = 'middle';
      for (const v of L.wide ? [0.5, 1] : [1]) g.fillText(L.wide ? v.toFixed(1) : '1', x0 - 8, y1 - v * ph);
      if (L.wide) {
        g.textAlign = 'left';
        g.fillText('P(DS \u2265 ds)', x0 - 2, y0 - 18);
      }

      // Damage-state bands and the fitted curves, drawn in from the left during the intro.
      const rev = this.reveal;
      if (rev > 0) {
        g.save();
        if (rev < 1) { g.beginPath(); g.rect(x0 - 4, y0 - 20, pw * rev + 4, ph + 40); g.clip(); }
        const xs = this.cvx;
        for (let k = 0; k < 4; k++) {
          const a = this.cvy[k], b = k < 3 ? this.cvy[k + 1] : null;
          g.beginPath();
          g.moveTo(xs[0], a[0]);
          for (let i = 1; i <= SAMPLES; i++) g.lineTo(xs[i], a[i]);
          if (b) for (let i = SAMPLES; i >= 0; i--) g.lineTo(xs[i], b[i]);
          else { g.lineTo(x1, y1); g.lineTo(x0, y1); }
          g.closePath();
          g.fillStyle = css(this.ramp[k + 1], 0.075);
          g.fill();
        }
        g.lineCap = 'round'; g.lineJoin = 'round';
        for (let pass = 0; pass < 2; pass++) {
          g.lineWidth = pass ? Math.max(1.6, 2.3 * s) : 7 * s + 3;
          for (let k = 3; k >= 0; k--) {
            const a = this.cvy[k];
            g.beginPath(); g.moveTo(xs[0], a[0]);
            for (let i = 1; i <= SAMPLES; i++) g.lineTo(xs[i], a[i]);
            g.strokeStyle = css(this.ramp[k + 1], pass ? 1 : 0.17);
            g.stroke();
          }
        }
        g.restore();
      }

      if (L.wide) {
        // Legend: simulations (dots) and the model fit (line).
        g.globalAlpha = smooth(0.3, 0.7, this.intro);
        const y = 20; // on the hint's line, right-aligned
        let x = x1;
        g.textAlign = 'right'; g.textBaseline = 'middle'; g.fillStyle = this.mutedStr;
        g.fillText('AI fit', x, y);
        x -= this.fitW + 8;
        const lg = g.createLinearGradient(x - 20, 0, x, 0);
        lg.addColorStop(0, this.rampStr[1]); lg.addColorStop(0.5, this.rampStr[2]); lg.addColorStop(1, this.rampStr[4]);
        g.beginPath(); g.moveTo(x - 20, y); g.lineTo(x, y);
        g.strokeStyle = lg; g.lineWidth = 2; g.lineCap = 'round'; g.stroke();
        x -= 20 + 16;
        g.fillText('simulations', x, y);
        x -= this.simW + 8;
        g.globalCompositeOperation = 'lighter';
        for (let q = 0; q < 3; q++) g.drawImage(this.glow[[1, 2, 4][q]], x - q * 8 - 6, y - 6, 12, 12);
        g.globalCompositeOperation = 'source-over';
        g.globalAlpha = 1;

        // Probability bar tracks.
        g.globalAlpha = this.barsA;
        g.beginPath();
        for (let k = 0; k < 4; k++) {
          const yc = L.barsTop + (k + 0.5) * L.rowH;
          rr(g, L.tx0, yc - L.trackH / 2, L.tx1 - L.tx0, L.trackH, L.trackH / 2);
        }
        g.fillStyle = css(ink, 0.08); g.fill();
        g.globalAlpha = 1;
      }
    }

    /* ── per-frame drawing ── */
    draw() {
      const L = this.L;
      if (!L) return;
      const c = this.ctx;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
      c.clearRect(0, 0, this.canvas.width, this.canvas.height);
      c.drawImage(this.layer, 0, 0);
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.floors();
      this.drawAura(c);
      this.drawGround(c);
      this.drawBuilding(c);
      this.drawDebris(c);
      this.drawTag(c);
      this.drawPlot(c);
      if (L.wide) this.drawBars(c);
    }

    // Coloured light around the building, weighted by the probability of each damage state.
    drawAura(c) {
      const L = this.L, a = this.introB;
      if (a <= 0) return;
      const rw = L.colW * 0.62, rh = L.Hb * 0.8, cx = L.cx, cy = L.ground - L.Hb * 0.38;
      c.globalCompositeOperation = 'lighter';
      for (let k = 0; k < 5; k++) {
        const p = this.Pd[k];
        if (p < 0.01) continue;
        c.globalAlpha = p * 0.34 * a;
        c.drawImage(this.soft[k], cx - rw, cy - rh, rw * 2, rh * 2);
      }
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
    }

    drawGround(c) {
      const L = this.L, s = L.s, y = L.ground, xa = L.gx0, xb = L.gx1;
      const hh = 10 * s + 5, step = 6 * s + 4;
      c.save();
      c.beginPath(); c.rect(xa, y, xb - xa, hh); c.clip();
      c.beginPath();
      const off = ((this.xg % step) + step) % step;
      for (let x = xa - hh - step + off; x < xb + step; x += step) { c.moveTo(x + hh, y); c.lineTo(x, y + hh); }
      c.strokeStyle = L.hatchGrad; c.lineWidth = 1; c.stroke();
      c.restore();
      // Ground line with travelling seismic ripples.
      const amp = this.reduced ? 0 : s * (0.2 + 3.4 * this.x01);
      const k = TAU / (70 * s + 30);
      c.beginPath();
      for (let n = 0; n <= 64; n++) {
        const u = n / 64, X = xa + (xb - xa) * u;
        const Y = y + amp * Math.sin(k * X - this.phG * 0.9) * Math.sin(Math.PI * u);
        if (n) c.lineTo(X, Y); else c.moveTo(X, Y);
      }
      c.strokeStyle = L.groundGrad; c.lineWidth = 1.25; c.stroke();
    }

    col(c, x, i, rev) { // one storey of column: double curvature, or straight once hinged
      const fx = this.fx, fy = this.fy;
      const k = (fy[i - 1] - fy[i]) * (i === 1 ? 0.4 * (1 - this.hinge) : 0.4);
      const ax = x + fx[i - 1], ay = fy[i - 1], bx = x + fx[i], by = fy[i];
      if (rev) c.bezierCurveTo(bx, by + k, ax, ay - k, ax, ay);
      else c.bezierCurveTo(ax, ay - k, bx, by + k, bx, by);
    }

    trace(c, k, f, sc) { // a crack, drawn up to fraction f of its length
      const L = this.L, fx = this.fx, fy = this.fy, xc = L.bx0 + k.j * L.bay;
      const ax = k.mid ? xc + (fx[0] + fx[1]) * 0.5 : xc + fx[k.i];
      const ay = k.mid ? (fy[0] + fy[1]) * 0.5 : fy[k.i];
      const p = k.pts, cum = k.cum, target = f * k.len;
      c.moveTo(ax + p[0] * sc, ay + p[1] * sc);
      for (let n = 1; n < cum.length; n++) {
        if (cum[n] <= target) { c.lineTo(ax + p[2 * n] * sc, ay + p[2 * n + 1] * sc); continue; }
        const u = (target - cum[n - 1]) / (cum[n] - cum[n - 1]);
        c.lineTo(ax + (p[2 * n - 2] + (p[2 * n] - p[2 * n - 2]) * u) * sc, ay + (p[2 * n - 1] + (p[2 * n + 1] - p[2 * n - 1]) * u) * sc);
        break;
      }
    }

    drawBuilding(c) {
      const L = this.L, s = L.s, fx = this.fx, fy = this.fy, N = STOREYS;
      const x0 = L.bx0, bay = L.bay, xr = x0 + bay * BAYS, tint = this.tint;
      const rise = this.introB;
      if (rise <= 0) return;
      c.save();
      if (rise < 1) {
        const top = L.ground + 6 - (L.Hb + 40 * s + 20) * rise;
        c.beginPath(); c.rect(0, top, L.gx1 + 40, L.ground + 40 - top); c.clip();
      }
      // Envelope, lit from above.
      c.beginPath();
      c.moveTo(x0 + fx[0], fy[0]);
      for (let i = 1; i <= N; i++) this.col(c, x0, i, false);
      c.lineTo(xr + fx[N], fy[N]);
      for (let i = N; i >= 1; i--) this.col(c, xr, i, true);
      c.closePath();
      // Walls stay in the accent family; line work and light carry the damage colour.
      const wall = this.wall;
      wall[0] = this.cAccent[0] + (tint[0] - this.cAccent[0]) * 0.35;
      wall[1] = this.cAccent[1] + (tint[1] - this.cAccent[1]) * 0.35;
      wall[2] = this.cAccent[2] + (tint[2] - this.cAccent[2]) * 0.35;
      const eg = c.createLinearGradient(0, L.ground - L.Hb, 0, L.ground);
      eg.addColorStop(0, css(wall, 0.2)); eg.addColorStop(1, css(wall, 0.04));
      c.fillStyle = eg; c.fill();

      // Infill walls with window openings in the upper storeys; the ground storey is open (piloti).
      const st = L.slabT, ins = L.colLW * 0.5 + 2 * s + 1;
      c.beginPath();
      for (let i = 2; i <= N; i++) {
        const ob = fx[i - 1], ot = fx[i], yb = fy[i - 1] - st * 0.5 - 1, yt = fy[i] + st * 0.5 + 1;
        for (let j = 0; j < BAYS; j++) {
          const l = x0 + j * bay + ins, r = x0 + (j + 1) * bay - ins;
          c.moveTo(l + ob, yb); c.lineTo(r + ob, yb); c.lineTo(r + ot, yt); c.lineTo(l + ot, yt); c.closePath();
          const wl = l + (r - l) * 0.2, wr = r - (r - l) * 0.2;
          const ya = yb + (yt - yb) * 0.3, yz = yb + (yt - yb) * 0.8;
          const oa = ob + (ot - ob) * 0.3, oz = ob + (ot - ob) * 0.8;
          c.moveTo(wl + oa, ya); c.lineTo(wl + oz, yz); c.lineTo(wr + oz, yz); c.lineTo(wr + oa, ya); c.closePath();
        }
      }
      c.fillStyle = css(wall, 0.12);
      c.fill('evenodd');

      // Frame: glow pass, then crisp columns and slabs.
      c.lineCap = 'round'; c.lineJoin = 'round';
      c.beginPath();
      for (let j = 0; j <= BAYS; j++) {
        const x = x0 + j * bay;
        c.moveTo(x + fx[0], fy[0]);
        for (let i = 1; i <= N; i++) this.col(c, x, i, false);
      }
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = css(tint, 0.13); c.lineWidth = 8 * s + 3; c.stroke();
      c.globalCompositeOperation = 'source-over';
      const core = mixCss(tint, WHITE, 0.3);
      c.strokeStyle = core; c.lineWidth = L.colLW; c.stroke();
      c.beginPath();
      for (let i = 1; i <= N; i++) { c.moveTo(x0 - L.ov + fx[i], fy[i]); c.lineTo(xr + L.ov + fx[i], fy[i]); }
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = css(tint, 0.13); c.lineWidth = 8 * s + 3; c.stroke();
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = core;
      for (let i = 1; i <= N; i++) c.fillRect(x0 - L.ov + fx[i], fy[i] - st / 2, xr - x0 + 2 * L.ov, st);
      c.fillRect(x0 - L.ov + fx[N], fy[N] - st * 1.9, L.colLW, st * 1.9); // parapet
      c.fillRect(xr + L.ov - L.colLW + fx[N], fy[N] - st * 1.9, L.colLW, st * 1.9);
      c.globalAlpha = 0.7;
      c.fillRect(x0 - L.ov * 2 + fx[0], L.ground - 1, xr - x0 + 4 * L.ov, st * 0.9 + 1); // footing
      c.globalAlpha = 1;

      // Cracks: hairlines first, then wide glowing ones.
      const D = this.D, sc = L.crackScale;
      let n = 0;
      c.beginPath();
      for (let q = 0; q < CRACKS.length; q++) {
        const k = CRACKS[q];
        if (k.kind) continue;
        const f = smooth(k.t0, k.t1, D);
        if (f > 0) { this.trace(c, k, f, sc); n++; }
      }
      if (n) { c.strokeStyle = this.hairStr; c.lineWidth = 0.6 + 0.45 * s; c.stroke(); }
      n = 0;
      c.beginPath();
      for (let q = 0; q < CRACKS.length; q++) {
        const k = CRACKS[q];
        if (!k.kind) continue;
        const f = smooth(k.t0, k.t1, D);
        if (f > 0) { this.trace(c, k, f, sc); n++; }
      }
      if (n) {
        c.globalCompositeOperation = 'lighter';
        c.strokeStyle = this.majorGlow; c.lineWidth = 4 * s + 2.5; c.stroke();
        c.globalCompositeOperation = 'source-over';
        c.strokeStyle = this.majorStr; c.lineWidth = 1 + 0.9 * s; c.stroke();
      }

      // Plastic hinges at both ends of the ground-storey columns.
      if (this.hinge > 0.02) {
        c.globalCompositeOperation = 'lighter';
        const sz = (28 * s + 12) * (0.5 + 0.5 * this.hinge);
        c.globalAlpha = this.hinge;
        for (let j = 0; j <= BAYS; j++) {
          const x = x0 + j * bay;
          c.drawImage(this.glow[4], x + fx[0] - sz / 2, fy[0] - 3 - sz / 2, sz, sz);
          c.drawImage(this.glow[4], x + fx[1] - sz / 2, fy[1] + st - sz / 2, sz, sz);
        }
        c.globalAlpha = 1;
        c.globalCompositeOperation = 'source-over';
      }
      c.restore();
    }

    drawDebris(c) {
      c.fillStyle = this.concreteStr;
      for (let q = 0; q < this.dN; q++) {
        const l = this.dl[q];
        if (l <= 0) continue;
        const z = this.dz[q];
        c.globalAlpha = Math.min(1, l * 2.5) * 0.9;
        c.fillRect(this.dx[q] - z / 2, this.dy[q] - z / 2, z, z);
      }
      c.globalAlpha = 1;
    }

    // Most likely damage state, as a pill above the roof.
    drawTag(c) {
      const L = this.L, k = this.ml, a = smooth(0.55, 0.9, this.introB);
      if (a <= 0 || k < 0) return;
      const col = this.ramp[k];
      const hgt = L.wide ? 22 : 18, wid = this.tagW[k] + 27;
      const y = L.ground - L.Hb - (L.wide ? 22 : 16);
      const sc = 1 + 0.16 * this.tagPop * this.tagPop;
      c.save();
      c.translate(L.cx, y);
      c.scale(sc, sc);
      c.globalAlpha = a;
      c.beginPath(); rr(c, -wid / 2, -hgt / 2, wid, hgt, hgt / 2);
      c.fillStyle = css(col, 0.15); c.fill();
      c.strokeStyle = css(col, 0.55); c.lineWidth = 1; c.stroke();
      c.beginPath(); c.arc(-wid / 2 + 10, 0, 2.6, 0, TAU);
      c.fillStyle = this.rampStr[k]; c.fill();
      c.font = FONT; c.textAlign = 'left'; c.textBaseline = 'middle';
      c.fillStyle = this.tagText[k];
      c.fillText(TAGS[k], -wid / 2 + 17, 0.5);
      c.restore();
    }

    drawPlot(c) {
      const L = this.L, s = L.s, P = this.P;
      const x0 = L.x0, y0 = L.y0, y1 = L.y1, pw = L.pw, ph = L.ph;
      const mA = this.markA, mx = x0 + this.x01 * pw;
      if (mA > 0) { // soft light column behind the marker
        c.save(); c.globalAlpha = mA; c.translate(mx, 0);
        c.fillStyle = L.beamGrad; c.fillRect(-L.beamW / 2, y0 - 8, L.beamW, ph + 8);
        c.restore();
      }
      // Simulation points: they light up as the marker passes.
      c.globalCompositeOperation = 'lighter';
      const sg = 16 * s + 6, sig2 = 2 * sg * sg, revX = x0 + this.reveal * pw, t = this.t;
      for (let q = 0; q < POINTS.n; q++) {
        const px = this.ppx[q], py = this.ppy[q];
        const ap = this.reveal >= 1 ? 1 : smooth(px - 4, px + 36, revX);
        if (ap <= 0) continue;
        const d = px - mx, hl = Math.exp((-d * d) / sig2) * mA;
        const tw = this.reduced ? 1 : 0.8 + 0.2 * Math.sin(t * 1.7 + POINTS.ph[q]);
        const sz = (7 + 9 * hl) * s + 5;
        c.globalAlpha = (0.42 + 0.58 * hl) * tw * ap;
        c.drawImage(this.glow[POINTS.k[q] + 1], px - sz / 2, py - sz / 2, sz, sz);
      }
      // Lens: the curves brighten around the marker.
      if (mA > 0 && this.x01 > 0.002) {
        const ic = this.x01 * SAMPLES;
        const a = Math.max(0, Math.round(ic - 12)), b = Math.min(SAMPLES, Math.round(ic + 12));
        c.lineWidth = 7 * s + 3; c.lineCap = 'round'; c.lineJoin = 'round';
        for (let k = 0; k < 4; k++) {
          const ys = this.cvy[k], pk = P[k];
          const fade = smooth(0.005, 0.07, pk) * smooth(0.995, 0.93, pk); // stay quiet where curves bunch at 0 and 1
          if (fade <= 0.01) continue;
          c.globalAlpha = 0.3 * mA * fade;
          c.beginPath(); c.moveTo(this.cvx[a], ys[a]);
          for (let i = a + 1; i <= b; i++) c.lineTo(this.cvx[i], ys[i]);
          c.strokeStyle = this.rampStr[k + 1]; c.stroke();
        }
      }
      // Pen tips while the curves draw in.
      if (this.reveal > 0 && this.reveal < 1) {
        const i = Math.min(SAMPLES, Math.round(this.reveal * SAMPLES)), sz = 26 * s + 10;
        c.globalAlpha = 0.9;
        for (let k = 0; k < 4; k++) c.drawImage(this.glow[k + 1], this.cvx[i] - sz / 2, this.cvy[k][i] - sz / 2, sz, sz);
      }
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
      if (mA <= 0) return;

      c.globalAlpha = mA;
      // Marker: a thin line above the first curve, then a stacked column of state probabilities.
      const yP0 = y1 - P[0] * ph;
      c.fillStyle = this.markStr;
      c.fillRect(mx - 0.75, y0 - 8, 1.5, Math.max(0, yP0 - (y0 - 8)));
      const cw = 3 * s + 2.5;
      for (let k = 1; k <= 4; k++) {
        let ya = y1 - P[k - 1] * ph, yb = k === 4 ? y1 : y1 - P[k] * ph;
        if (yb - ya < 0.5) continue;
        if (yb - ya > 4) { ya += 1; yb -= 1; }
        c.fillStyle = this.rampStr[k];
        c.fillRect(mx - cw / 2, ya, cw, yb - ya);
      }
      // Glowing dots where the marker crosses each curve, and the drag handle on the axis.
      c.globalCompositeOperation = 'lighter';
      const gs = 30 * s + 12;
      for (let k = 0; k < 4; k++) c.drawImage(this.glow[k + 1], mx - gs / 2, y1 - P[k] * ph - gs / 2, gs, gs);
      const hs = 40 * s + 14;
      c.drawImage(this.glow[1], mx - hs / 2, y1 - hs / 2, hs, hs);
      c.globalCompositeOperation = 'source-over';
      const r1 = 3.4 * s + 1.8, r0 = 1.3 * s + 0.8;
      for (let k = 3; k >= 0; k--) {
        const y = y1 - P[k] * ph;
        c.beginPath(); c.arc(mx, y, r1, 0, TAU); c.fillStyle = this.rampStr[k + 1]; c.fill();
        c.beginPath(); c.arc(mx, y, r0, 0, TAU); c.fillStyle = '#fff'; c.fill();
      }
      c.beginPath(); c.arc(mx, y1, 5 * s + 4.5, 0, TAU);
      c.fillStyle = css(this.cInk, 0.1); c.fill();
      c.beginPath(); c.arc(mx, y1, 4 * s + 2.5, 0, TAU);
      c.fillStyle = this.rampStr[1]; c.fill();
      c.globalAlpha = 1;
    }

    // Live exceedance probabilities; the most likely state's row is lit.
    drawBars(c) {
      const L = this.L, s = L.s, P = this.P, a = this.barsA;
      if (a <= 0) return;
      c.font = FONT; c.textBaseline = 'middle';
      const tx0 = L.tx0, tw = L.tx1 - L.tx0, th = L.trackH, gs = 18 * s + 10;
      for (let k = 0; k < 4; k++) {
        const yc = L.barsTop + (k + 0.5) * L.rowH, wgt = this.rowW[k + 1];
        c.globalAlpha = a;
        if (wgt > 0.02) { c.beginPath(); c.arc(L.x0 - 10, yc, 3 * wgt, 0, TAU); c.fillStyle = this.rampStr[k + 1]; c.fill(); }
        c.textAlign = 'left';
        c.fillStyle = mixCss(this.cMuted, this.cInk, wgt);
        c.fillText(STATES[k], L.x0, yc + 0.5);
        const fw = tw * P[k];
        if (fw > 0.5) {
          c.beginPath(); rr(c, tx0, yc - th / 2, Math.max(fw, th), th, th / 2);
          c.fillStyle = L.barGrad[k]; c.fill();
          c.globalCompositeOperation = 'lighter';
          c.globalAlpha = a * (0.35 + 0.65 * P[k]);
          c.drawImage(this.glow[k + 1], tx0 + fw - gs / 2, yc - gs / 2, gs, gs);
          c.globalCompositeOperation = 'source-over';
          c.globalAlpha = a;
        }
        c.textAlign = 'right';
        c.fillStyle = this.inkStr;
        c.fillText(pct(P[k]), L.x1, yc + 0.5);
      }
      c.globalAlpha = 1;
    }
  }

  // With WebGL2 the three.js version (assets/fx/fragility3d.js) takes over and calls
  // FX2D.fragility(el) if three.js or a WebGL context fails. If fragility3d.js never claims a node
  // (failed to load), mount the 2D figure after the page has loaded so the card is never blank.
  const nodes = () => document.querySelectorAll('[data-fx="fragility"]');
  function mountOnce(el) {
    if (el.dataset.fxMounted || el.__fxFragility) return;
    el.dataset.fxMounted = '2d';
    el.__fxFragility = new Fragility(el);
  }
  window.FX2D = window.FX2D || {};
  window.FX2D.fragility = mountOnce;
  if (document.documentElement.classList.contains('webgl')) {
    const rescue = (stuck) => nodes().forEach((el) => {
      if (!el.dataset.fxMounted && (!el.dataset.fx3d || (stuck && el.dataset.fx3d === 'loading'))) mountOnce(el);
    });
    // Only rescue a card the 3D module never claimed. A claimed card may wait its turn in the
    // shared setup queue for a long time; the 3D module falls back to 2D itself if three.js fails.
    const arm = () => { setTimeout(() => rescue(false), 1500); };
    if (document.readyState === 'complete') arm(); else window.addEventListener('load', arm, { once: true });
  } else {
    const init = () => nodes().forEach(mountOnce);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})();
