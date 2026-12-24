/* Snowfall: depth-layered flakes with wind, sway and a soft cursor wake.
   Usage: <canvas class="snow" data-density="1"></canvas> inside a dark, position:relative band.
   A button with [data-snow-toggle] turns every canvas on or off (remembered). */
{
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const KEY = 'sssm-snow-off';
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked: just don't remember */ } },
  };
  const scenes = [];
  let enabled = store.get(KEY) !== '1';

  // Pre-rendered round flakes: crisp, soft, and out-of-focus bokeh.
  const sprite = (core) => {
    const s = 64, c = document.createElement('canvas');
    c.width = c.height = s;
    const g = c.getContext('2d'), r = s / 2;
    const grd = g.createRadialGradient(r, r, 0, r, r, r);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(core, 'rgba(255,255,255,.85)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    return c;
  };
  const SPRITES = [sprite(0.32), sprite(0.16), sprite(0.04)];

  class Snow {
    constructor(canvas) {
      this.c = canvas;
      this.g = canvas.getContext('2d');
      this.density = +canvas.dataset.density || 1;
      this.flakes = [];
      this.w = this.h = 0;
      this.mouse = { x: -9999, y: -9999 };
      this.seen = false;
      this.raf = 0;
      this.last = 0;
      this.tick = this.tick.bind(this);

      const ro = new ResizeObserver(() => this.resize());
      ro.observe(canvas);
      const io = new IntersectionObserver(([e]) => { this.seen = e.isIntersecting; this.sync(); });
      io.observe(canvas);

      const host = canvas.parentElement;
      host.addEventListener('pointermove', (e) => {
        const b = canvas.getBoundingClientRect();
        this.mouse.x = e.clientX - b.left;
        this.mouse.y = e.clientY - b.top;
      }, { passive: true });
      host.addEventListener('pointerleave', () => { this.mouse.x = this.mouse.y = -9999; });
    }

    flake(anywhere) {
      const z = Math.random() ** 1.7; // most flakes far away, a few close
      return {
        x: Math.random() * this.w,
        y: anywhere ? Math.random() * this.h : -12 - Math.random() * 40,
        z,
        r: 0.7 + z * z * 4.2,
        vy: 0.22 + z * 1.05 + Math.random() * 0.18,
        sway: 0.25 + Math.random() * 0.9,
        ph: Math.random() * 6.283,
        fs: 0.004 + Math.random() * 0.012,
        a: 0.28 + z * 0.62,
        dx: 0,
      };
    }

    resize() {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      const { width, height } = this.c.getBoundingClientRect();
      this.w = width; this.h = height;
      this.c.width = Math.round(width * dpr);
      this.c.height = Math.round(height * dpr);
      this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const want = Math.min(320, Math.round((width * height) / 9000 * this.density));
      while (this.flakes.length < want) this.flakes.push(this.flake(true));
      this.flakes.length = want;
      if (!this.raf) this.draw();
    }

    step(dt, t) {
      const wind = Math.sin(t * 0.00019) * 0.55 + Math.sin(t * 0.00071 + 1.3) * 0.28;
      const { x: mx, y: my } = this.mouse;
      const R = 130;
      for (const f of this.flakes) {
        f.ph += f.fs * dt;
        const ddx = f.x - mx, ddy = f.y - my, d2 = ddx * ddx + ddy * ddy;
        if (d2 < R * R) {
          const d = Math.sqrt(d2) || 1;
          f.dx += (ddx / d) * (1 - d / R) * 0.5 * (0.3 + f.z);
        }
        f.dx *= 0.95;
        f.x += (wind * (0.35 + f.z) + Math.sin(f.ph) * f.sway * 0.4 + f.dx) * dt;
        f.y += f.vy * dt;
        if (f.y > this.h + 12) Object.assign(f, this.flake(false));
        if (f.x > this.w + 12) f.x = -12;
        else if (f.x < -12) f.x = this.w + 12;
      }
    }

    draw() {
      const g = this.g;
      g.clearRect(0, 0, this.w, this.h);
      if (!enabled) return;
      for (const f of this.flakes) {
        const img = f.z > 0.82 ? SPRITES[0] : f.z > 0.4 ? SPRITES[1] : SPRITES[2];
        const s = f.r * (f.z > 0.82 ? 5.2 : 3.2);
        g.globalAlpha = f.z > 0.82 ? f.a * 0.55 : f.a;
        g.drawImage(img, f.x - s / 2, f.y - s / 2, s, s);
      }
      g.globalAlpha = 1;
    }

    tick(now) {
      const dt = Math.min(48, now - (this.last || now)) / 16.667;
      this.last = now;
      this.step(dt, now);
      this.draw();
      this.raf = requestAnimationFrame(this.tick);
    }

    sync() {
      const go = enabled && this.seen && !reduce.matches && !document.hidden;
      if (go && !this.raf) { this.last = 0; this.raf = requestAnimationFrame(this.tick); }
      if (!go && this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      if (!go) this.draw(); // still frame (or cleared when off)
    }
  }

  const syncAll = () => scenes.forEach((s) => s.sync());
  const paintButtons = () => {
    document.documentElement.classList.toggle('snow-off', !enabled);
    for (const b of document.querySelectorAll('[data-snow-toggle]')) {
      const label = enabled ? 'Stop the snow' : 'Let it snow';
      if (b.hasAttribute('data-label')) { b.textContent = label; continue; }
      b.setAttribute('aria-pressed', String(enabled));
      b.title = label;
    }
  };

  document.querySelectorAll('canvas.snow').forEach((c) => scenes.push(new Snow(c)));
  document.addEventListener('visibilitychange', syncAll);
  addEventListener('scroll', () => scenes.forEach((s) => { s.mouse.x = s.mouse.y = -9999; }), { passive: true });
  reduce.addEventListener('change', syncAll);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('[data-snow-toggle]')) return;
    enabled = !enabled;
    store.set(KEY, enabled ? '0' : '1');
    paintButtons();
    syncAll();
  });
  paintButtons();
}
