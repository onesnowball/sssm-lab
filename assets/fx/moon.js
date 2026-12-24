/* Moon — a procedural Moon you can spin; a 3D-printed habitat dome prints itself
   whenever its site turns into sunlight. The 2D fallback for moon3d.js: mounts on every
   [data-fx="moon"] when WebGL2 is missing, otherwise only via FX2D.moon(el).
   Plain canvas 2D, no dependencies. The sphere is shaded per pixel from a
   seeded equirectangular height/albedo texture (built once, in slices). */
(() => {
  'use strict';

  const TAU = Math.PI * 2, PI = Math.PI, HALF_PI = Math.PI / 2;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const smooth = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
  const mix = (a, b, t) => a + (b - a) * t;
  const norm3 = (x, y, z) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; };

  /* ── Scene constants ─────────────────────────────────────────────── */
  const TILT = 0.2;                          // north pole tipped toward the viewer (rad)
  const LIGHT = norm3(-0.82, 0.34, 0.46);    // sun: upper left, a little in front
  const EARTH_DIR = norm3(0.62, 0.52, 0.58); // earthshine comes from the Earth (top right)
  const SITE_LAT = 0.86, SITE_LON = 1.15;    // habitat site (body coords)
  const OMEGA0 = 0.085;                      // idle spin, rad/s (features drift left → right)
  const NL = 12, DOME_R = 0.078, DOME_H = 0.105, PRINT_RATE = 1.4;
  const TW = 2048, TH = 1024, TMASK = TW - 1; // moon texture
  const ALB0 = 0.12, ALBR = 1.0;             // albedo quantisation range
  const KS = 1023 / 1.3;                      // light → LUT index scale
  const SOFT = 0.055, INV4S = 0.25 / SOFT;    // terminator softness
  const LUT_N = 1024;

  const layerR = new Float32Array(NL), layerH = new Float32Array(NL);
  for (let k = 0; k < NL; k++) {
    const y = (k + 0.5) / NL;
    layerH[k] = y * DOME_H;
    layerR[k] = DOME_R * Math.pow(1 - Math.pow(y, 2.25), 0.55);
  }

  const REDUCED = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  /* ── Seeded randomness ───────────────────────────────────────────── */
  function rng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash2(x, y) {
    let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  // 3D value noise on a 32³ periodic lattice + fbm
  function makeNoise(seed) {
    const r = rng(seed), G = new Float32Array(32768);
    for (let i = 0; i < 32768; i++) G[i] = r();
    function n3(x, y, z) {
      const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
      let fx = x - xi, fy = y - yi, fz = z - zi;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
      const x0 = (xi & 31) << 10, x1 = ((xi + 1) & 31) << 10;
      const y0 = (yi & 31) << 5, y1 = ((yi + 1) & 31) << 5;
      const z0 = zi & 31, z1 = (zi + 1) & 31;
      const a = G[x0 | y0 | z0], b = G[x1 | y0 | z0], c = G[x0 | y1 | z0], d = G[x1 | y1 | z0];
      const e = G[x0 | y0 | z1], f = G[x1 | y0 | z1], g = G[x0 | y1 | z1], h = G[x1 | y1 | z1];
      const ab = a + (b - a) * fx, cd = c + (d - c) * fx, ef = e + (f - e) * fx, gh = g + (h - g) * fx;
      const p = ab + (cd - ab) * fy, q = ef + (gh - ef) * fy;
      return p + (q - p) * fz;
    }
    function fbm(x, y, z, oct) {
      let s = 0, a = 0.5, f = 1, n = 0;
      for (let o = 0; o < oct; o++) {
        s += a * n3(x * f + o * 7.13, y * f + o * 3.71, z * f + o * 5.29);
        n += a; a *= 0.5; f *= 2.03;
      }
      return s / n;
    }
    return { n3, fbm };
  }

  function parseColor(str, fb) {
    const s = (str || '').trim();
    let m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length < 6) h = h.split('').map((c) => c + c).join('');
      const n = parseInt(h.slice(0, 6), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    m = /rgba?\(([^)]+)\)/i.exec(s);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3 && p.every((v) => !isNaN(v))) return [p[0], p[1], p[2]];
    }
    return fb;
  }
  const rgbStr = (c, k, a) => {
    const r = clamp(Math.round(c[0] * k), 0, 255), g = clamp(Math.round(c[1] * k), 0, 255), b = clamp(Math.round(c[2] * k), 0, 255);
    return a === undefined ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
  };

  /* ── Moon texture (shared, built once in time slices) ────────────── */
  const MOON = { ready: false, started: false, levels: null, waiters: [] };

  function* moonGen() {
    const N = TW * TH;
    const H = new Float32Array(N), A = new Float32Array(N);
    const cosLat = new Float32Array(TH), sinLat = new Float32Array(TH);
    const cosLon = new Float32Array(TW), sinLon = new Float32Array(TW);
    for (let v = 0; v < TH; v++) { const la = HALF_PI - (v + 0.5) * PI / TH; cosLat[v] = Math.cos(la); sinLat[v] = Math.sin(la); }
    for (let u = 0; u < TW; u++) { const lo = (u + 0.5) * TAU / TW; cosLon[u] = Math.cos(lo); sinLon[u] = Math.sin(lo); }
    const nse = makeNoise(1337), rnd = rng(0x51A7E);
    const unit = (la, lo) => [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)];

    // Maria basins [lat, lon, radius]; the habitat sits on the big northern one.
    const BAS = [
      [0.72, 1.22, 0.34], [0.30, 1.78, 0.21], [0.04, 2.08, 0.25], [0.26, 2.62, 0.12],
      [-0.26, 1.62, 0.19], [0.18, 0.52, 0.38], [-0.46, 2.32, 0.13], [-0.08, 0.95, 0.16],
      [-0.62, 4.62, 0.11], [0.45, 3.9, 0.07],
    ].map(([la, lo, r]) => unit(la, lo).concat(r));
    // satellite lobes make the basin outlines irregular
    for (let b = 0, nb = BAS.length; b < nb; b++) {
      const [bx, by, bz, br] = BAS[b];
      if (br < 0.12) continue;
      const la0 = Math.asin(by), lo0 = Math.atan2(bx, bz);
      for (let j = 0; j < 3; j++) {
        const a = rnd() * TAU, dd = br * (0.55 + rnd() * 0.45);
        BAS.push(unit(la0 + Math.sin(a) * dd, lo0 + Math.cos(a) * dd / Math.max(0.3, Math.cos(la0))).concat(br * (0.28 + rnd() * 0.3)));
      }
    }

    // Low-res fields: maria mask + broad albedo variation (256×128)
    const LW = 256, LH = 128, Mlo = new Float32Array(LW * LH), Blo = new Float32Array(LW * LH);
    for (let v = 0; v < LH; v++) {
      const la = HALF_PI - (v + 0.5) * PI / LH, cl = Math.cos(la), sl = Math.sin(la);
      for (let u = 0; u < LW; u++) {
        const lo = (u + 0.5) * TAU / LW, px = cl * Math.sin(lo), py = sl, pz = cl * Math.cos(lo);
        const w = nse.fbm(px * 2.3 + 11, py * 2.3 + 3, pz * 2.3 + 7, 5);
        const w2 = nse.fbm(px * 7 + 1, py * 7 + 13, pz * 7 + 4, 3);
        // domain warp
        const qx = px + (nse.n3(px * 3 + 20, py * 3, pz * 3) - 0.5) * 0.22;
        const qy = py + (nse.n3(px * 3, py * 3 + 20, pz * 3) - 0.5) * 0.22;
        const qz = pz + (nse.n3(px * 3, py * 3, pz * 3 + 20) - 0.5) * 0.22;
        let m = 0;
        for (let b = 0; b < BAS.length; b++) {
          const B = BAS[b], dx = qx - B[0], dy = qy - B[1], dz = qz - B[2];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / B[3];
          const mm = smooth(1.0, 0.5, d + (w - 0.5) * 1.1 + (w2 - 0.5) * 0.7);
          if (mm > m) m = mm;
        }
        Mlo[v * LW + u] = m * (0.82 + 0.36 * w2);
        Blo[v * LW + u] = nse.fbm(px * 4.5 + 5, py * 4.5 + 9, pz * 4.5 + 1, 4);
      }
      if ((v & 15) === 15) yield;
    }
    // Mid-frequency mottling (512×256)
    const MW = 512, MH = 256, Dlo = new Float32Array(MW * MH);
    for (let v = 0; v < MH; v++) {
      const la = HALF_PI - (v + 0.5) * PI / MH, cl = Math.cos(la), sl = Math.sin(la);
      for (let u = 0; u < MW; u++) {
        const lo = (u + 0.5) * TAU / MW;
        Dlo[v * MW + u] = nse.fbm(cl * Math.sin(lo) * 13 + 2, sl * 13 + 5, cl * Math.cos(lo) * 13 + 8, 3);
      }
      if ((v & 15) === 15) yield;
    }

    // Base pass at full resolution
    const lx0 = new Int32Array(TW), lx1 = new Int32Array(TW), ltx = new Float32Array(TW);
    const mx0 = new Int32Array(TW), mx1 = new Int32Array(TW), mtx = new Float32Array(TW);
    for (let u = 0; u < TW; u++) {
      let f = (u + 0.5) / TW * LW - 0.5, i = Math.floor(f);
      ltx[u] = f - i; lx0[u] = i & (LW - 1); lx1[u] = (i + 1) & (LW - 1);
      f = (u + 0.5) / TW * MW - 0.5; i = Math.floor(f);
      mtx[u] = f - i; mx0[u] = i & (MW - 1); mx1[u] = (i + 1) & (MW - 1);
    }
    for (let v = 0; v < TH; v++) {
      let f = (v + 0.5) / TH * LH - 0.5, i = Math.floor(f);
      const lty = f - i, ly0 = clamp(i, 0, LH - 1) * LW, ly1 = clamp(i + 1, 0, LH - 1) * LW;
      f = (v + 0.5) / TH * MH - 0.5; i = Math.floor(f);
      const mty = f - i, my0 = clamp(i, 0, MH - 1) * MW, my1 = clamp(i + 1, 0, MH - 1) * MW;
      const row = v * TW;
      for (let u = 0; u < TW; u++) {
        const a0 = lx0[u], a1 = lx1[u], tx = ltx[u];
        const m0 = Mlo[ly0 + a0] + (Mlo[ly0 + a1] - Mlo[ly0 + a0]) * tx, m1 = Mlo[ly1 + a0] + (Mlo[ly1 + a1] - Mlo[ly1 + a0]) * tx;
        const m = m0 + (m1 - m0) * lty;
        const b0 = Blo[ly0 + a0] + (Blo[ly0 + a1] - Blo[ly0 + a0]) * tx, b1 = Blo[ly1 + a0] + (Blo[ly1 + a1] - Blo[ly1 + a0]) * tx;
        const b = b0 + (b1 - b0) * lty;
        const c0 = mx0[u], c1 = mx1[u], sx = mtx[u];
        const d0 = Dlo[my0 + c0] + (Dlo[my0 + c1] - Dlo[my0 + c0]) * sx, d1 = Dlo[my1 + c0] + (Dlo[my1 + c1] - Dlo[my1 + c0]) * sx;
        const dm = d0 + (d1 - d0) * mty;
        const g = hash2(u, v) - 0.5;
        A[row + u] = mix(0.64 + (b - 0.5) * 0.5, 0.25 + (b - 0.5) * 0.3, m) + (dm - 0.5) * 0.3 * (1 - 0.4 * m) + g * 0.08;
        H[row + u] = -0.011 * m + (dm - 0.5) * 0.004 + g * 0.0005 * (1 - 0.6 * m);
      }
      if ((v & 31) === 31) yield;
    }

    // Crater stamping
    const RAYN = 512, rayS = new Float32Array(RAYN), rayL = new Float32Array(RAYN);
    function stamp(latc, lonc, rho, depth, youth, flat, peak, rays) {
      const cl = Math.cos(latc), sl = Math.sin(latc), co = Math.cos(lonc), so = Math.sin(lonc);
      const cx = cl * so, cy = sl, cz = cl * co, ex = co, ez = -so, nx = -sl * so, ny = cl, nzz = -sl * co;
      const extK = rays ? 7.5 : 2.3, ext = rho * extK, extK2 = extK * extK;
      const rim = depth * (0.2 + 0.3 * youth), rimW = 0.15 + 0.14 * (1 - youth), inv = 1 / rho;
      const y2 = youth * youth, floorDark = rho > 0.014 && !rays ? 0.075 * (1 - youth) : 0;
      if (rays) {
        rayS.fill(0); rayL.fill(0);
        const nr = 26 + ((rnd() * 10) | 0);
        for (let j = 0; j < nr; j++) {
          const ang = rnd() * TAU, w = 0.012 + rnd() * 0.05, s = 0.35 + rnd() * 0.75, len = 3 + rnd() * 4.5;
          for (let q = 0; q < RAYN; q++) {
            let da = Math.abs(q / RAYN * TAU - ang); if (da > PI) da = TAU - da;
            const c = s * Math.exp(-(da / w) * (da / w));
            rayS[q] += c; rayL[q] = Math.max(rayL[q], c > 0.15 ? len : 0);
          }
        }
      }
      let v0 = Math.floor((HALF_PI - latc - ext) / PI * TH), v1 = Math.ceil((HALF_PI - latc + ext) / PI * TH);
      if (v0 < 0) v0 = 0; if (v1 > TH - 1) v1 = TH - 1;
      const ucen = lonc / TAU * TW;
      for (let v = v0; v <= v1; v++) {
        const cL = cosLat[v], sL = sinLat[v];
        const hw = cL > 1e-3 ? (ext / cL) / TAU * TW : TW;
        let u0, u1;
        if (hw >= TW / 2) { u0 = 0; u1 = TW - 1; } else { u0 = Math.floor(ucen - hw); u1 = Math.ceil(ucen + hw); }
        const row = v * TW;
        for (let uu = u0; uu <= u1; uu++) {
          const u = uu & TMASK;
          const px = cL * sinLon[u], pz = cL * cosLon[u];
          if (px * cx + sL * cy + pz * cz <= 0) continue;
          const dx = px - cx, dy = sL - cy, dz = pz - cz;
          const lx = (dx * ex + dz * ez) * inv, ly = (dx * nx + dy * ny + dz * nzz) * inv;
          const d2 = lx * lx + ly * ly;
          if (d2 >= extK2) continue;
          const d = Math.sqrt(d2), i = row + u;
          let h = 0;
          if (d < 1) {
            h = depth * (d2 - 1);
            if (flat && h < -depth * 0.68) h = -depth * 0.68 + (h + depth * 0.68) * 0.12;
            if (peak) h += depth * 0.5 * Math.exp(-d2 * 32);
          }
          const q = (d - 1) / rimW;
          if (q > -3.5 && q < 3.5) h += rim * Math.exp(-q * q);
          if (d > 1) h += rim * 0.3 * Math.exp(-(d - 1) * 2.4);
          const er = d < 1.2 ? 0.9 * (1 - smooth(0.55, 1.2, d)) : 0;
          H[i] = H[i] * (1 - er) + h;
          if (floorDark > 0 && d < 0.95) A[i] -= floorDark * smooth(0.95, 0.55, d);
          if (youth > 0.05) {
            const qq = (d - 0.9) / 0.28;
            let add = 0.2 * y2 * Math.exp(-qq * qq);
            add += d > 1 ? 0.14 * y2 * youth * Math.exp(-(d - 1) * 1.8) : 0.05 * y2;
            A[i] += add;
          }
          if (rays && d > 0.9) {
            const bin = (((Math.atan2(ly, lx) / TAU + 0.5) * RAYN) | 0) & (RAYN - 1);
            const s = rayS[bin], L = rayL[bin];
            if (s > 0.02 && L > 0) {
              const f = 1 - smooth(L * 0.3, L, d);
              A[i] += 0.3 * Math.min(s, 1.2) * f * (0.5 + 0.5 * hash2(u * 3, v * 7)) * (d < 1.4 ? smooth(0.9, 1.4, d) : 1);
            }
          }
        }
      }
    }

    const site = unit(SITE_LAT, SITE_LON);
    const classes = [
      { n: 22, a: 0.055, b: 0.12, dd: 0.1, flat: true, peak: true, keep: 0.16 },
      { n: 230, a: 0.022, b: 0.055, dd: 0.15, flat: true, peak: false, keep: 0.11 },
      { n: 1200, a: 0.0095, b: 0.022, dd: 0.14, flat: false, peak: false, keep: 0.06 },
      { n: 14000, a: 0.0042, b: 0.0095, dd: 0.11, flat: false, peak: false, keep: 0.035 },
      { n: 9000, a: 0.0022, b: 0.0042, dd: 0.07, flat: false, peak: false, keep: 0.03 },
    ];
    let count = 0;
    for (let ci = 0; ci < classes.length; ci++) {
      const C = classes[ci];
      for (let k = 0; k < C.n; k++) {
        const la = Math.asin(2 * rnd() - 1), lo = rnd() * TAU;
        const rho = C.a * Math.pow(C.b / C.a, Math.pow(rnd(), 1.5));
        const youth = Math.pow(rnd(), 2.2);
        const p = unit(la, lo);
        const mv = Mlo[clamp(Math.floor((HALF_PI - la) / PI * LH), 0, LH - 1) * LW + (Math.floor(lo / TAU * LW) & (LW - 1))];
        if (rnd() > 1 - (ci < 2 ? 0.85 : 0.86) * mv) continue;
        const sd = Math.sqrt((p[0] - site[0]) ** 2 + (p[1] - site[1]) ** 2 + (p[2] - site[2]) ** 2);
        if (sd < C.keep + rho * 1.4) continue;
        const depth = C.dd * 2 * rho * (0.35 + 0.65 * youth);
        stamp(la, lo, rho, depth, youth, C.flat, C.peak && rho > 0.07, false);
        if (++count % 120 === 0) yield;
      }
    }
    // Young rayed craters on top
    const RAYED = [[-0.74, 1.52, 0.034], [0.17, 0.86, 0.03], [0.14, 0.4, 0.017], [0.62, 4.05, 0.014], [-0.3, 3.3, 0.022], [-0.1, 4.9, 0.02], [0.35, 5.6, 0.016]];
    for (const [la, lo, rho] of RAYED) { stamp(la, lo, rho, 0.2 * 2 * rho, 1, rho > 0.025, rho > 0.028, true); yield; }

    // Gradients → quantised level 0
    // packed texel: [albedo level:8 | east slope:8 | north slope:8 | normal z:8]
    const L0 = { w: TW, h: TH, tex: new Int32Array(N) };
    const dLon = TAU / TW, dLat = PI / TH;
    for (let v = 0; v < TH; v++) {
      const cL = Math.max(cosLat[v], 0.05), kx = 1 / (2 * dLon * cL), ky = 1 / (2 * dLat);
      const row = v * TW, rn = Math.max(v - 1, 0) * TW, rs = Math.min(v + 1, TH - 1) * TW;
      for (let u = 0; u < TW; u++) {
        const gx = (H[row + ((u + 1) & TMASK)] - H[row + ((u - 1) & TMASK)]) * kx;
        const gy = (H[rn + u] - H[rs + u]) * ky;
        const il = 1 / Math.sqrt(1 + gx * gx + gy * gy), i = row + u;
        const lv = clamp(Math.round((A[i] - ALB0) / ALBR * 63), 0, 63);
        L0.tex[i] = (lv << 24) | ((Math.round(gx * il * 127) & 255) << 16) | ((Math.round(gy * il * 127) & 255) << 8) | Math.round(il * 255);
      }
      if ((v & 63) === 63) yield;
    }
    function down(s) {
      const w = s.w >> 1, h = s.h >> 1, d = { w, h, tex: new Int32Array(w * h) }, S = s.tex, D = d.tex;
      for (let v = 0; v < h; v++) {
        for (let u = 0; u < w; u++) {
          const i0 = 2 * v * s.w + 2 * u;
          const a = S[i0], b = S[i0 + 1], c = S[i0 + s.w], e = S[i0 + s.w + 1];
          const lv = ((a >>> 24) + (b >>> 24) + (c >>> 24) + (e >>> 24) + 2) >> 2;
          const gx = (((a << 8) >> 24) + ((b << 8) >> 24) + ((c << 8) >> 24) + ((e << 8) >> 24) + 2) >> 2;
          const gy = (((a << 16) >> 24) + ((b << 16) >> 24) + ((c << 16) >> 24) + ((e << 16) >> 24) + 2) >> 2;
          const nz = ((a & 255) + (b & 255) + (c & 255) + (e & 255) + 2) >> 2;
          D[v * w + u] = (lv << 24) | ((gx & 255) << 16) | ((gy & 255) << 8) | nz;
        }
      }
      return d;
    }
    const L1 = down(L0); yield;
    const L2 = down(L1);
    MOON.levels = [L0, L1, L2];
  }

  // Slice the build into ~8 ms tasks. MessageChannel avoids timer clamping/throttling.
  const nextTask = (() => {
    if (typeof MessageChannel === 'undefined') return (f) => setTimeout(f, 0);
    const ch = new MessageChannel(), q = [];
    ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); };
    return (f) => { q.push(f); ch.port2.postMessage(0); };
  })();
  function ensureMoon(cb) {
    if (MOON.ready) { cb(); return; }
    MOON.waiters.push(cb);
    if (MOON.started) return;
    MOON.started = true;
    const gen = moonGen();
    const step = () => {
      const t0 = performance.now();
      let r;
      do { r = gen.next(); } while (!r.done && performance.now() - t0 < 8);
      if (r.done) {
        MOON.ready = true; MOON.waiters.splice(0).forEach((f) => f());
      } else nextTask(step);
    };
    nextTask(step);
  }

  /* ── Earth texture (small, built synchronously) ──────────────────── */
  const ETW = 256, ETH = 128;
  let EARTH = null;
  function buildEarth() {
    const n = ETW * ETH, R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n);
    const S = new Float32Array(n), C = new Float32Array(n);
    const ns = makeNoise(42);
    for (let v = 0; v < ETH; v++) {
      const la = HALF_PI - (v + 0.5) * PI / ETH, cl = Math.cos(la), sl = Math.sin(la);
      for (let u = 0; u < ETW; u++) {
        const lo = (u + 0.5) * TAU / ETW, x = cl * Math.sin(lo), y = sl, z = cl * Math.cos(lo), i = v * ETW + u;
        const c = ns.fbm(x * 1.7 + 4, y * 1.7 + 1, z * 1.7 + 9, 5);
        const land = smooth(0.5, 0.525, c);
        const t = ns.fbm(x * 3 + 2, y * 3 + 8, z * 3 + 3, 3);
        const dry = smooth(0.48, 0.62, t) * (1 - smooth(0.35, 0.75, Math.abs(sl)) * 0.6);
        let r = mix(0.012, 0.03, smooth(0.42, 0.5, c)), g = mix(0.06, 0.17, smooth(0.42, 0.5, c)), b = mix(0.18, 0.34, smooth(0.42, 0.5, c));
        const lr = mix(0.07, 0.4, dry), lg = mix(0.15, 0.31, dry), lb = mix(0.05, 0.16, dry);
        r = mix(r, lr, land); g = mix(g, lg, land); b = mix(b, lb, land);
        const ice = smooth(0.86, 0.93, Math.abs(sl) + (t - 0.5) * 0.12);
        r = mix(r, 0.85, ice); g = mix(g, 0.9, ice); b = mix(b, 0.95, ice);
        const cv = ns.fbm(x * 2.6 + 17, y * 4.2 + 2, z * 2.6 + 5, 5);
        const cloud = smooth(0.5, 0.74, cv) * 0.92;
        R[i] = mix(r, 0.96, cloud); G[i] = mix(g, 0.97, cloud); B[i] = mix(b, 1.0, cloud);
        S[i] = (1 - land) * (1 - ice) * (1 - cloud);
        C[i] = land * (1 - ice) * (1 - cloud) * (hash2(u, v + 99) < 0.045 ? 0.45 : 0) * (Math.abs(sl) < 0.8 ? 1 : 0);
      }
    }
    EARTH = { R, G, B, S, C };
  }

  const GAMMA = new Uint8Array(1024);
  for (let i = 0; i < 1024; i++) GAMMA[i] = Math.round(255 * Math.pow(i / 1023, 1 / 2.2));

  /* ── Sprites ─────────────────────────────────────────────────────── */
  function glowSprite(c, px, core) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = px;
    const g = cv.getContext('2d'), h = px / 2;
    const gr = g.createRadialGradient(h, h, 0, h, h, h);
    const [r, gg, b] = c;
    if (core) gr.addColorStop(0, 'rgba(255,255,255,1)');
    else gr.addColorStop(0, `rgba(${r},${gg},${b},1)`);
    gr.addColorStop(0.12, `rgba(${r},${gg},${b},0.75)`);
    gr.addColorStop(0.35, `rgba(${r},${gg},${b},0.2)`);
    gr.addColorStop(0.7, `rgba(${r},${gg},${b},0.04)`);
    gr.addColorStop(1, `rgba(${r},${gg},${b},0)`);
    g.fillStyle = gr;
    g.fillRect(0, 0, px, px);
    return cv;
  }

  /* ── One figure ──────────────────────────────────────────────────── */
  function mount(el) {
    if (el.__fxMoon) return;
    el.__fxMoon = true;

    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'A rotating Moon with a 3D-printed habitat dome. Drag sideways, or use the arrow keys, to turn it.');
    el.appendChild(canvas);
    const hint = document.createElement('div');
    hint.className = 'fx-hint';
    hint.textContent = 'Drag to turn the Moon';
    hint.style.transition = 'opacity .6s';
    el.appendChild(hint);
    const ctx = canvas.getContext('2d');

    // geometry & state
    let W = 0, H = 0, dpr = 1, R = 100, cx = 0, cy = 0, ex = 0, ey = 0, er = 10, ux = 1;
    let theta = -0.95 - SITE_LON, omega = OMEGA0;
    let reduced = REDUCED.matches;
    if (reduced) theta = -0.42 - SITE_LON;
    let clock = 0, fade = 0, prog = 0, pingT = -9, earthOff = 40, lastNow = 0;
    const printedAt = new Float32Array(NL).fill(-9);
    let onScreen = false, raf = 0, assetsOK = false, rebuildTimer = 0;
    let dragging = false, pid = -1, lastX = 0, lastT = 0, velEMA = 0, moved = 0, downX = 0, downY = 0, lastMoveT = 0;
    let meteor = null, nextMeteor = 6 + Math.random() * 6;
    let focusVisible = false;

    // colors
    let cAccent = [185, 168, 255], cBg = [12, 28, 44], cInk = [238, 243, 247], cConcrete = [207, 200, 187], bgFill = 'rgb(10,22,35)';

    // assets
    let bg = null, halo = null, rim = null, glowA = null, glowW = null, glowWarm = null, glowStar = null, glowBlue = null;
    let LUT = null;
    let moonBuf = null, moonCtx = null, moonImg = null, moonOut = null, Rb = 0, Db = 0;
    let P = null, groups = null;
    let earthBuf = null, earthCtx = null, earthImg = null, earthOut = null, EP = null, De = 0;
    let stars = null, twinkles = null;

    // site vectors (view space), refreshed per frame
    const sv = { x: 0, y: 0, z: 0, ex: 0, ey: 0, ez: 0, nx: 0, ny: 0, nz: 0, mu0: 0 };
    const cT = Math.cos(TILT), sT = Math.sin(TILT);
    function updateSite() {
      const lam = SITE_LON + theta, cp = Math.cos(SITE_LAT), sp = Math.sin(SITE_LAT), cl = Math.cos(lam), sl = Math.sin(lam);
      // body-after-spin vectors, then tilt about x
      let x = cp * sl, y = sp, z = cp * cl;
      sv.x = x; sv.y = y * cT - z * sT; sv.z = y * sT + z * cT;
      x = cl; y = 0; z = -sl;
      sv.ex = x; sv.ey = -z * sT; sv.ez = z * cT;
      x = -sp * sl; y = cp; z = -sp * cl;
      sv.nx = x; sv.ny = y * cT - z * sT; sv.nz = y * sT + z * cT;
      sv.mu0 = sv.x * LIGHT[0] + sv.y * LIGHT[1] + sv.z * LIGHT[2];
    }

    function readColors() {
      const cs = getComputedStyle(el);
      cAccent = parseColor(cs.getPropertyValue('--fx-accent'), [185, 168, 255]);
      cBg = parseColor(cs.getPropertyValue('--fx-bg'), [12, 28, 44]);
      cInk = parseColor(cs.getPropertyValue('--fx-ink'), [238, 243, 247]);
      cConcrete = parseColor(cs.getPropertyValue('--fx-concrete'), [207, 200, 187]);
      bgFill = rgbStr(cBg, 0.8);
    }

    function layout() {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return false;
      const d = Math.min(2, window.devicePixelRatio || 1);
      const changed = w !== W || h !== H || d !== dpr;
      W = w; H = h; dpr = d;
      if (changed) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
      R = Math.min(H * (W < 420 ? 0.4 : 0.415), W * 0.34);
      cx = W * 0.455; cy = H * (W < 420 ? 0.565 : 0.555);
      er = clamp(W * 0.034, 8, 26);
      ex = W * 0.868; ey = H * 0.195;
      ux = clamp(R / 220, 0.55, 1.4);
      return changed;
    }

    /* LUT: (albedo level, light) → sRGB, tinted from earthshine lavender to warm sun */
    function buildLUT() {
      LUT = new Uint32Array(64 * LUT_N);
      const lin = (c) => Math.pow(c / 255, 2.2);
      const acc = cAccent.map(lin), con = cConcrete.map(lin);
      const accL = 0.2126 * acc[0] + 0.7152 * acc[1] + 0.0722 * acc[2] || 1;
      const conL = 0.2126 * con[0] + 0.7152 * con[1] + 0.0722 * con[2] || 1;
      // shadow tint: accent blended with a cool blue, normalised; sun tint: warm white nudged toward concrete
      const sh0 = mix(acc[0] / accL, 0.55, 0.35), sh1 = mix(acc[1] / accL, 0.8, 0.35), sh2 = mix(acc[2] / accL, 1.6, 0.35);
      const su0 = mix(1, con[0] / conL, 0.45), su1 = mix(1, con[1] / conL, 0.45), su2 = mix(1, con[2] / conL, 0.45);
      // filmic-ish tone curve → sRGB byte, tabulated on [0, 3)
      const TN = 4096, TS = TN / 3, tone = new Uint8Array(TN);
      for (let i = 0; i < TN; i++) tone[i] = GAMMA[Math.round((1 - Math.exp(-(i / TS) * 1.25)) * 1023)];
      const wsT = new Float32Array(LUT_N);
      for (let k = 0; k < LUT_N; k++) wsT[k] = smooth(0.015, 0.2, k / KS);
      for (let j = 0; j < 64; j++) {
        const a = ALB0 + j / 63 * ALBR, wa = smooth(0.3, 0.95, a);
        const t0 = mix(0.85, 1.05, wa) * a * TS, t1 = mix(0.95, 1.0, wa) * a * TS, t2 = mix(1.16, 0.93, wa) * a * TS;
        for (let k = 0; k < LUT_N; k++) {
          const I = k / KS, ws = wsT[k];
          const r = Math.min(TN - 1, (I * (sh0 + (su0 - sh0) * ws) * t0) | 0);
          const g = Math.min(TN - 1, (I * (sh1 + (su1 - sh1) * ws) * t1) | 0);
          const b = Math.min(TN - 1, (I * (sh2 + (su2 - sh2) * ws) * t2) | 0);
          LUT[j * LUT_N + k] = 0xff000000 | (tone[b] << 16) | (tone[g] << 8) | tone[r];
        }
      }
    }

    /* Per-pixel sphere tables, grouped by texture mip level */
    function buildMoonTables() {
      const qs = Math.min(dpr, 1.25);
      Rb = Math.max(40, Math.min(290, Math.round(R * qs)));
      Db = 2 * Rb + 4;
      moonBuf = document.createElement('canvas');
      moonBuf.width = moonBuf.height = Db;
      moonCtx = moonBuf.getContext('2d');
      moonImg = moonCtx.createImageData(Db, Db);
      moonOut = new Uint32Array(moonImg.data.buffer);
      const half = Db / 2, lim = 1 + 1.6 / Rb, lim2 = lim * lim;
      const cap = Math.ceil(PI * (Rb + 3) * (Rb + 3));
      const tl = new Uint8Array(cap), tpix = new Int32Array(cap), tv = new Int32Array(cap);
      const tu = new Float32Array(cap), tnl = new Float32Array(cap), teL = new Float32Array(cap), tnN = new Float32Array(cap);
      const tmu = new Float32Array(cap), tlimb = new Float32Array(cap), tes = new Float32Array(cap);
      const [Lx, Ly, Lz] = LIGHT, [Ex, Ey, Ez] = EARTH_DIR;
      const cnt = [0, 0, 0];
      let n = 0;
      for (let py = 0; py < Db; py++) {
        const y = -(py + 0.5 - half) / Rb;
        for (let px = 0; px < Db; px++) {
          const x = (px + 0.5 - half) / Rb, r2 = x * x + y * y;
          if (r2 > lim2 || n >= cap) continue;
          let nx = x, ny = y, nz;
          if (r2 >= 1) { const r = Math.sqrt(r2); nx = x / r; ny = y / r; nz = 0; } else nz = Math.sqrt(1 - r2);
          const by = ny * cT + nz * sT, bz = -ny * sT + nz * cT;
          const lat = Math.asin(clamp(by, -1, 1));
          let u0 = Math.atan2(nx, bz) / TAU * TW;
          if (u0 < 0) u0 += TW;
          if (u0 >= TW) u0 -= TW;
          const vr = clamp(Math.floor((HALF_PI - lat) / PI * TH), 0, TH - 1);
          let eX = cT * nz - sT * ny, eY = sT * nx, eZ = -cT * nx;
          let el = Math.sqrt(eX * eX + eY * eY + eZ * eZ);
          if (el < 1e-6) { eX = 1; eY = 0; eZ = 0; el = 1; }
          eX /= el; eY /= el; eZ /= el;
          const qX = ny * eZ - nz * eY, qY = nz * eX - nx * eZ, qZ = nx * eY - ny * eX;
          const cl = Math.max(Math.cos(lat), 1e-4);
          const tpu = 1 / Math.max(1e-6, Rb * (TAU / TW) * cl * Math.sqrt(eX * eX + eY * eY));
          const tpv = 1 / Math.max(1e-6, Rb * (PI / TH) * Math.sqrt(qX * qX + qY * qY));
          const lv = clamp(Math.floor(Math.log2(Math.max(Math.sqrt(tpu * tpv), 1)) + 0.3), 0, 2);
          tl[n] = lv; cnt[lv]++;
          tpix[n] = py * Db + px; tv[n] = vr; tu[n] = u0;
          tnl[n] = (nx * Lx + ny * Ly + nz * Lz) / 255;
          teL[n] = (eX * Lx + eY * Ly + eZ * Lz) / 127;
          tnN[n] = (qX * Lx + qY * Ly + qZ * Lz) / 127;
          tmu[n] = nz + 0.04;
          tlimb[n] = (0.6 + 0.4 * Math.pow(nz, 0.45)) * KS;
          tes[n] = (0.008 + 0.05 * Math.max(0, nx * Ex + ny * Ey + nz * Ez)) * (0.4 + 0.6 * nz) * KS;
          n++;
        }
      }
      const pos = [0, cnt[0], cnt[0] + cnt[1]];
      groups = [[0, cnt[0]], [cnt[0], cnt[0] + cnt[1]], [cnt[0] + cnt[1], n]];
      // interleaved: [pix, row, u, nl, eL, nN, mu, limb, es]
      P = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) {
        const l = tl[i], j = (pos[l]++) * 9;
        P[j] = tpix[i]; P[j + 1] = (tv[i] >> l) * (TW >> l); P[j + 2] = tu[i] / (1 << l);
        P[j + 3] = tnl[i]; P[j + 4] = teL[i]; P[j + 5] = tnN[i]; P[j + 6] = tmu[i]; P[j + 7] = tlimb[i]; P[j + 8] = tes[i];
      }
      lastOff = NaN;
    }

    function shadeRun(tex, mask, off, j0, j1) {
      const out = moonOut, lut = LUT, D = P;
      for (let j = j0 * 9, je = j1 * 9; j < je; j += 9) {
        const v = tex[(D[j + 1] | 0) + (((D[j + 2] + off) | 0) & mask)];
        let m = D[j + 3] * (v & 255) - ((v << 8) >> 24) * D[j + 4] - ((v << 16) >> 24) * D[j + 5];
        if (m <= -SOFT) m = 0;
        else if (m < SOFT) { const q = m + SOFT; m = q * q * INV4S; }
        let k = ((m / (m + D[j + 6]) * 0.95 + m * 0.45) * D[j + 7] + D[j + 8]) | 0;
        if (k > 1023) k = 1023;
        out[D[j] | 0] = lut[((v >>> 14) & 0xFC00) + k];
      }
    }

    let lastOff = NaN;
    function renderMoon(force) {
      if (!MOON.ready || !P) return;
      let off = (-theta / TAU * TW) % TW;
      if (off < 0) off += TW;
      if (!force && lastOff === lastOff) {
        let d = Math.abs(off - lastOff);
        if (d > TW / 2) d = TW - d;
        if (d < 0.7) return; // sub-texel change: keep the last image
      }
      lastOff = off;
      const L = MOON.levels;
      for (let l = 0; l < 3; l++) {
        const g = groups[l];
        if (g[1] > g[0]) shadeRun(L[l].tex, (TW >> l) - 1, off / (1 << l), g[0], g[1]);
      }
      moonCtx.putImageData(moonImg, 0, 0);
    }

    /* Earth: per-pixel tables at device resolution */
    function buildEarthTables() {
      if (!EARTH) buildEarth();
      const rp = er * dpr;
      De = Math.ceil(2 * rp) + 2;
      earthBuf = document.createElement('canvas');
      earthBuf.width = earthBuf.height = De;
      earthCtx = earthBuf.getContext('2d');
      earthImg = earthCtx.createImageData(De, De);
      earthOut = new Uint32Array(earthImg.data.buffer);
      const half = De / 2, roll = -0.38, tilt = 0.36, cr = Math.cos(roll), sr = Math.sin(roll), ct = Math.cos(tilt), st = Math.sin(tilt);
      const [Lx, Ly, Lz] = LIGHT, Hh = norm3(Lx, Ly, Lz + 1);
      const list = [];
      for (let py = 0; py < De; py++) {
        for (let px = 0; px < De; px++) {
          const x = (px + 0.5 - half) / rp, y = -(py + 0.5 - half) / rp, r = Math.sqrt(x * x + y * y);
          const cov = clamp((1 - r) * rp + 0.5, 0, 1);
          if (cov <= 0) continue;
          let nx = x, ny = y, nz = Math.sqrt(Math.max(0, 1 - r * r));
          if (r > 1) { nx /= r; ny /= r; }
          // undo roll (about z) then tilt (about x)
          const ax = nx * cr + ny * sr, ay = -nx * sr + ny * cr;
          const by = ay * ct + nz * st, bz = -ay * st + nz * ct;
          const lat = Math.asin(clamp(by, -1, 1));
          let u0 = Math.atan2(ax, bz) / TAU * ETW; if (u0 < 0) u0 += ETW;
          const vr = clamp(Math.floor((HALF_PI - lat) / PI * ETH), 0, ETH - 1);
          const nl = nx * Lx + ny * Ly + nz * Lz;
          const spc = Math.pow(Math.max(0, nx * Hh[0] + ny * Hh[1] + nz * Hh[2]), 70) * 1.1;
          list.push(py * De + px, u0, vr * ETW, nl, nz, spc, cov);
        }
      }
      EP = Float64Array.from(list);
      earthOut.fill(0);
    }

    let earthLast = -1;
    function renderEarth(force) {
      if (!EP) return;
      if (!force && ((earthOff | 0) === earthLast)) return;
      earthLast = earthOff | 0;
      const { R: tr, G: tg, B: tb, S: ts, C: tc } = EARTH, out = earthOut, ep = EP, n = ep.length;
      const off = earthOff;
      for (let i = 0; i < n; i += 7) {
        const t = ep[i + 2] + (((ep[i + 1] + off) | 0) & (ETW - 1));
        const nl = ep[i + 3], mu = ep[i + 4];
        const day = smooth(-0.12, 0.22, nl), lam = day * (0.3 + 0.7 * Math.max(nl, 0)) * 1.25;
        let r = tr[t] * lam, g = tg[t] * lam, b = tb[t] * lam;
        const night = 1 - smooth(-0.16, 0.04, nl), city = tc[t] * night;
        r += city * 0.5; g += city * 0.3; b += city * 0.1;
        const s = ep[i + 5] * ts[t] * day;
        r += s * 0.9; g += s * 0.86; b += s * 0.8;
        const rimf = Math.pow(1 - mu, 2.2) * (0.1 + 0.95 * smooth(-0.3, 0.4, nl));
        r += 0.1 * rimf; g += 0.34 * rimf; b += 0.95 * rimf;
        const a = Math.round(ep[i + 6] * 255);
        out[ep[i]] = (a << 24) | (GAMMA[Math.min(1023, (b * 1023) | 0)] << 16) | (GAMMA[Math.min(1023, (g * 1023) | 0)] << 8) | GAMMA[Math.min(1023, (r * 1023) | 0)];
      }
      earthCtx.putImageData(earthImg, 0, 0);
    }

    /* Halo (outside the limb, brighter toward the sun) and inner rim (lavender on the night limb) */
    function buildGlows() {
      const k = 0.36 * dpr, ext = 1.6;
      const hs = Math.ceil(2 * ext * R * k), hh = hs / 2, rr = R * k;
      halo = document.createElement('canvas');
      halo.width = halo.height = hs;
      let g = halo.getContext('2d'), img = g.createImageData(hs, hs), d = img.data;
      const lsl = Math.hypot(LIGHT[0], LIGHT[1]), lsx = LIGHT[0] / lsl, lsy = LIGHT[1] / lsl;
      for (let py = 0; py < hs; py++) {
        for (let px = 0; px < hs; px++) {
          const x = (px + 0.5 - hh) / rr, y = -(py + 0.5 - hh) / rr, r = Math.sqrt(x * x + y * y);
          if (r < 0.96 || r > ext) continue;
          const side = 0.42 + 0.58 * Math.max(0, (x * lsx + y * lsy) / r);
          let a = r < 1 ? smooth(0.96, 1, r) * 0.42 : 0.42 * Math.exp(-(r - 1) * 9) + 0.14 * Math.exp(-(r - 1) * 2.6);
          a *= side * smooth(ext, ext - 0.12, r);
          const i = (py * hs + px) * 4;
          d[i] = cAccent[0]; d[i + 1] = cAccent[1]; d[i + 2] = cAccent[2]; d[i + 3] = Math.round(clamp(a, 0, 1) * 255);
        }
      }
      g.putImageData(img, 0, 0);

      const rs = Math.ceil(2 * R * k), rh = rs / 2;
      rim = document.createElement('canvas');
      rim.width = rim.height = rs;
      g = rim.getContext('2d'); img = g.createImageData(rs, rs); d = img.data;
      for (let py = 0; py < rs; py++) {
        for (let px = 0; px < rs; px++) {
          const x = (px + 0.5 - rh) / rr, y = -(py + 0.5 - rh) / rr, r2 = x * x + y * y;
          if (r2 > 1.02) continue;
          const nz = Math.sqrt(Math.max(0, 1 - r2)), nl = x * LIGHT[0] + y * LIGHT[1] + nz * LIGHT[2];
          const f = Math.pow(1 - nz, 3);
          const a = f * (0.16 + 0.6 * smooth(0.25, -0.45, nl));
          const i = (py * rs + px) * 4;
          d[i] = cAccent[0]; d[i + 1] = cAccent[1]; d[i + 2] = cAccent[2]; d[i + 3] = Math.round(clamp(a, 0, 1) * 255);
        }
      }
      g.putImageData(img, 0, 0);

      const sp = Math.max(16, Math.round(48 * dpr * ux));
      glowA = glowSprite(cAccent, sp, false);
      glowW = glowSprite(cAccent, sp, true);
      glowWarm = glowSprite([255, 196, 120], sp, true);
      glowStar = glowSprite([214, 226, 255], Math.max(12, Math.round(24 * dpr)), true);
      glowBlue = glowSprite([90, 170, 255], Math.max(24, Math.round(er * 5 * dpr)), false);
    }

    /* Background: deep gradient, faint nebula + dust lane, stars */
    function buildBackground() {
      const cw = canvas.width, ch = canvas.height;
      bg = document.createElement('canvas');
      bg.width = cw; bg.height = ch;
      const g = bg.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const deep = cBg.map((v) => v * 0.45), lift = cBg.map((v) => Math.min(255, v * 1.25 + 4));
      let gr = g.createRadialGradient(cx, cy, R * 0.6, cx, cy, Math.hypot(W, H) * 0.75);
      gr.addColorStop(0, rgbStr(lift, 1));
      gr.addColorStop(0.45, rgbStr(cBg, 1));
      gr.addColorStop(1, rgbStr(deep, 1));
      g.fillStyle = gr;
      g.fillRect(0, 0, W, H);

      // nebula & dust lane, low-res then smoothed up
      const nw = 160, nh = 120, nc = document.createElement('canvas');
      nc.width = nw; nc.height = nh;
      const ng = nc.getContext('2d'), img = ng.createImageData(nw, nh), d = img.data, ns = makeNoise(9);
      for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) {
          const fx = x / nw, fy = y / nh;
          const n1 = ns.fbm(fx * 3.2, fy * 2.4, 0.5, 5), n2 = ns.fbm(fx * 2.6 + 9, fy * 2.6 + 4, 3.5, 5);
          const band = Math.exp(-Math.pow((fy - (0.95 - fx * 0.85)) / 0.16, 2));
          const lav = smooth(0.45, 0.78, n1) * (0.25 + 0.75 * smooth(1.2, 0.1, Math.sqrt((fx - 0.15) * (fx - 0.15) + (fy - 0.25) * (fy - 0.25))));
          const teal = smooth(0.5, 0.8, n2) * smooth(1.0, 0.2, Math.sqrt((fx - 0.95) * (fx - 0.95) + (fy - 0.9) * (fy - 0.9)));
          const dust = band * smooth(0.35, 0.75, n2) * 0.8;
          const r = cAccent[0] * lav + 40 * teal + 200 * dust, gg = cAccent[1] * lav + 170 * teal + 205 * dust, b = cAccent[2] * lav + 190 * teal + 230 * dust;
          const a = lav * 0.16 + teal * 0.12 + dust * 0.06, s = lav + teal + dust + 1e-6;
          const i = (y * nw + x) * 4;
          d[i] = r / s; d[i + 1] = gg / s; d[i + 2] = b / s; d[i + 3] = Math.round(clamp(a, 0, 1) * 255);
        }
      }
      ng.putImageData(img, 0, 0);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(nc, 0, 0, W, H);

      // stars
      if (!stars) {
        const r = rng(77);
        stars = [];
        for (let i = 0; i < 900; i++) {
          let x = r(), y = r();
          if (i >= 520) { // concentrate extras in the dust lane
            const t = r(); x = t; y = 0.95 - t * 0.85 + (r() + r() + r() - 1.5) * 0.12;
          }
          stars.push({ x, y, m: Math.pow(r(), 3.2), t: r(), p: r() * TAU, f: 0.6 + r() * 1.8 });
        }
        twinkles = stars.slice(0, 520).filter((s) => s.m > 0.18).slice(0, 18);
      }
      const area = W * H, nMain = Math.min(520, Math.round(area / 900)), nLane = Math.min(380, Math.round(area / 1200));
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i];
        if (i < 520 ? i >= nMain : i - 520 >= nLane) continue;
        if (twinkles.indexOf(s) >= 0) continue;
        const col = s.t < 0.33 ? [205, 220, 255] : s.t < 0.8 ? [244, 246, 255] : [255, 228, 196];
        const m = i >= 520 ? s.m * 0.5 : s.m;
        const rad = 0.3 + m * 0.95, a = 0.22 + m * 0.75;
        g.fillStyle = rgbStr(col, 1, a.toFixed(3));
        g.beginPath(); g.arc(s.x * W, s.y * H, rad, 0, TAU); g.fill();
        if (m > 0.45) { g.globalAlpha = m * 0.5; g.drawImage(glowStar, s.x * W - 6 * m, s.y * H - 6 * m, 12 * m, 12 * m); g.globalAlpha = 1; }
      }
    }

    let tableJob = 0;
    function rebuildAssets() {
      rebuildTimer = 0;
      if (!W) return;
      readColors();
      buildLUT();
      buildGlows();
      buildBackground();
      buildEarthTables();
      renderEarth(true);
      assetsOK = true;
      // the per-pixel sphere tables are the heavy part: give them their own task
      const job = ++tableJob;
      nextTask(() => { if (job === tableJob && W) { buildMoonTables(); requestDraw(); } });
      requestDraw();
      sync();
    }

    /* ── Dome ─────────────────────────────────────────────────────── */
    let domeSX = -1e4, domeSY = -1e4, domeHitR = 0;
    function setT(px, py, pz, ax, ay, bx, by, r, ox, oy) {
      const k = R * r * dpr;
      ctx.setTransform(ax * k, -ay * k, bx * k, -by * k, (cx + px * R + ox) * dpr, (cy - py * R + oy) * dpr);
    }
    const resetT = () => ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    function drawDome() {
      const s = sv;
      domeSX = -1e4;
      if (s.z < -0.45) return;
      const ds = Math.max(1, 7.5 / (DOME_R * R));
      const lit = smooth(-0.03, 0.18, s.mu0);
      const lw = Math.max(1.1, (DOME_H * ds / NL) * R * 1.35);
      // screen basis
      const ox = s.x * lw * 0.32, oy = -s.y * lw * 0.32; // highlight offset ~ local up on screen
      const dcx = cx + s.x * (1 + DOME_H * ds * 0.4) * R, dcy = cy - s.y * (1 + DOME_H * ds * 0.4) * R;
      domeSX = dcx; domeSY = dcy; domeHitR = Math.max(24, DOME_R * ds * R * 1.8);

      // light direction across the dome on screen
      let ltx = LIGHT[0] - s.x * s.mu0, lty = LIGHT[1] - s.y * s.mu0;
      let ll = Math.hypot(ltx, lty);
      if (ll < 1e-3) { ltx = -1; lty = 0; ll = 1; }
      const gdx = ltx / ll, gdy = -lty / ll, rs = DOME_R * ds * R * 1.15;
      const shell = ctx.createLinearGradient(dcx + gdx * rs, dcy + gdy * rs, dcx - gdx * rs, dcy - gdy * rs);
      const ka = 0.05 + 0.07 * (1 - lit);
      const amb = (c, k) => [c[0] * k + cAccent[0] * ka, c[1] * k + cAccent[1] * ka, c[2] * k + cAccent[2] * ka * 1.15];
      shell.addColorStop(0, rgbStr(amb(cConcrete, 0.2 + 0.88 * lit), 1));
      shell.addColorStop(0.5, rgbStr(amb(cConcrete, 0.15 + 0.42 * lit), 1));
      shell.addColorStop(1, rgbStr(amb(cConcrete, 0.1 + 0.08 * lit), 1));

      const behind = s.z < 0;
      ctx.save();
      if (behind) { // only the part sticking up past the limb is visible
        ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.arc(cx, cy, R, 0, TAU); ctx.clip('evenodd');
      } else {
        // ground: sintered pad, cast shadow, contact shadow (clipped to the disk)
        ctx.save();
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
        setT(s.x, s.y, s.z, s.ex, s.ey, s.nx, s.ny, DOME_R * ds * 1.9, 0, 0);
        ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
        ctx.fillStyle = rgbStr(cConcrete, 0.35 + 0.6 * lit, 0.16);
        ctx.fill();
        const built = Math.min(1, prog / NL), hNow = DOME_H * ds * Math.sqrt(built);
        if (lit > 0.01 && s.mu0 > 0 && built > 0) {
          // shadow direction (tangent, away from sun) expressed in the site's east/north frame
          let se = -(LIGHT[0] * s.ex + LIGHT[1] * s.ey + LIGHT[2] * s.ez), sn = -(LIGHT[0] * s.nx + LIGHT[1] * s.ny + LIGHT[2] * s.nz);
          const sl = Math.hypot(se, sn) || 1; se /= sl; sn /= sl;
          const len = Math.min(5 * DOME_R * ds, hNow * Math.sqrt(1 - s.mu0 * s.mu0) / Math.max(s.mu0, 0.05));
          const ax = se * s.ex + sn * s.nx, ay = se * s.ey + sn * s.ny;
          const bx = -sn * s.ex + se * s.nx, by = -sn * s.ey + se * s.ny;
          const a1 = DOME_R * ds * 0.95 + len * 0.5, b1 = DOME_R * ds * 0.92, sh = len * 0.5;
          const k = R * dpr;
          ctx.setTransform(ax * a1 * k, -ay * a1 * k, bx * b1 * k, -by * b1 * k, (cx + (s.x + ax * sh) * R) * dpr, (cy - (s.y + ay * sh) * R) * dpr);
          ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
          ctx.fillStyle = `rgba(2,4,10,${(0.55 * lit * Math.min(1, prog)).toFixed(3)})`;
          ctx.fill();
        }
        setT(s.x, s.y, s.z, s.ex, s.ey, s.nx, s.ny, DOME_R * ds * 1.06, 0, 0);
        ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
        ctx.fillStyle = `rgba(2,4,10,${(0.45 * Math.min(1, prog)).toFixed(3)})`;
        ctx.fill();
        // completion ping
        const pa = clock - pingT;
        if (pa >= 0 && pa < 2.2) {
          const e = 1 - Math.pow(1 - pa / 2.2, 3);
          setT(s.x, s.y, s.z, s.ex, s.ey, s.nx, s.ny, DOME_R * ds * (1.3 + 2.7 * e), 0, 0);
          ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
          ctx.globalCompositeOperation = 'lighter';
          ctx.strokeStyle = rgbStr(cAccent, 1, (0.6 * Math.pow(1 - pa / 2.2, 2)).toFixed(3));
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.globalCompositeOperation = 'source-over';
        }
        ctx.restore();
      }

      const t0 = Math.atan2(s.nz, s.ez); // ring angle that faces the viewer
      const m = Math.min(NL, Math.floor(prog)), frac = prog - m;
      ctx.lineCap = 'round';
      for (let k = 0; k < m; k++) {
        const r = layerR[k] * ds, h = 1 + layerH[k] * ds;
        const px = s.x * h, py = s.y * h, pz = s.z * h;
        setT(px, py, pz, s.ex, s.ey, s.nx, s.ny, r, 0, 0);
        ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
        ctx.fillStyle = shell;
        ctx.fill();
        if (k === m - 1 && m < NL) { ctx.fillStyle = 'rgba(3,6,12,0.62)'; ctx.fill(); }
        ctx.strokeStyle = 'rgba(0,0,0,0.3)'; ctx.lineWidth = lw * 1.3; ctx.stroke();
        ctx.strokeStyle = shell; ctx.lineWidth = lw; ctx.stroke();
        setT(px, py, pz, s.ex, s.ey, s.nx, s.ny, r, ox, oy);
        ctx.beginPath(); ctx.arc(0, 0, 1, 0, TAU); resetT();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.2;
        ctx.lineWidth = lw * 0.4; ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
      // ring being printed + nozzle spark
      let sparkX = 0, sparkY = 0, sparking = false;
      if (m < NL && frac > 0.002) {
        const r = layerR[m] * ds, h = 1 + layerH[m] * ds;
        const px = s.x * h, py = s.y * h, pz = s.z * h;
        const ts = t0 + 0.5, te = ts + frac * TAU;
        setT(px, py, pz, s.ex, s.ey, s.nx, s.ny, r, 0, 0);
        ctx.beginPath(); ctx.arc(0, 0, 1, ts, te); resetT();
        ctx.strokeStyle = shell; ctx.lineWidth = lw; ctx.stroke();
        const ce = Math.cos(te), se = Math.sin(te);
        const wx = px + (ce * s.ex + se * s.nx) * r, wy = py + (ce * s.ey + se * s.ny) * r;
        sparkX = cx + wx * R; sparkY = cy - wy * R; sparking = true;
      }
      // fresh-layer glow (accent), drawn additively
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = rgbStr(cAccent, 1);
      const top = Math.min(NL, m + 1);
      for (let k = Math.max(0, m - 3); k < top; k++) {
        const partial = k === m;
        const age = partial ? 0 : clock - printedAt[k];
        const gA = partial ? 1 : Math.exp(-age / 0.8);
        if (gA < 0.02 || (partial && !sparking)) continue;
        const r = layerR[k] * ds, h = 1 + layerH[k] * ds;
        setT(s.x * h, s.y * h, s.z * h, s.ex, s.ey, s.nx, s.ny, r, 0, 0);
        ctx.beginPath();
        if (partial) ctx.arc(0, 0, 1, t0 + 0.5, t0 + 0.5 + frac * TAU); else ctx.arc(0, 0, 1, 0, TAU);
        resetT();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = gA * 0.85; ctx.lineWidth = lw * 0.9; ctx.stroke();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = gA * 0.14; ctx.lineWidth = lw * 3.2; ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (sparking) {
        // nozzle: a short line from the print head down to the spark
        const nlen = DOME_H * ds * 0.55 * R;
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = rgbStr(cInk, 1, 0.55); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(sparkX, sparkY); ctx.lineTo(sparkX + s.x * nlen, sparkY - s.y * nlen); ctx.stroke();
        ctx.globalCompositeOperation = 'lighter';
        const fl = 0.75 + 0.25 * Math.sin(clock * 37) * Math.sin(clock * 23);
        const z1 = 22 * ux * fl, z2 = 7 * ux;
        ctx.drawImage(glowA, sparkX - z1 / 2, sparkY - z1 / 2, z1, z1);
        ctx.drawImage(glowW, sparkX - z2 / 2, sparkY - z2 / 2, z2, z2);
      }
      // complete: beacon on a mast, warm windows at night
      if (m >= NL) {
        const h0 = 1 + DOME_H * ds, h1 = 1 + (DOME_H + 0.03) * ds;
        const bx0 = cx + s.x * h0 * R, by0 = cy - s.y * h0 * R, bx1 = cx + s.x * h1 * R, by1 = cy - s.y * h1 * R;
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = rgbStr(cInk, 0.3 + 0.6 * lit, 0.8); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(bx0, by0); ctx.lineTo(bx1, by1); ctx.stroke();
        ctx.globalCompositeOperation = 'lighter';
        const ph = reduced ? 0.25 : (clock % 1.7);
        const pulse = 0.25 + 0.75 * Math.exp(-ph / 0.22);
        const z1 = (14 + 22 * pulse) * ux, z2 = (5 + 3 * pulse) * ux;
        ctx.globalAlpha = 0.5 + 0.5 * pulse;
        ctx.drawImage(glowA, bx1 - z1 / 2, by1 - z1 / 2, z1, z1);
        ctx.drawImage(glowW, bx1 - z2 / 2, by1 - z2 / 2, z2, z2);
        ctx.globalAlpha = 1;
        const night = 1 - lit;
        if (night > 0.05) {
          const k = 2, r = layerR[k] * ds, h = 1 + layerH[k] * ds;
          for (let w = -1; w <= 1; w++) {
            const ta = t0 + w * 0.75, c = Math.cos(ta), sn = Math.sin(ta);
            const vz = (c * s.ez + sn * s.nz);
            if (vz < -0.05) continue;
            const wx = s.x * h + (c * s.ex + sn * s.nx) * r, wy = s.y * h + (c * s.ey + sn * s.ny) * r;
            const z = 9 * ux;
            ctx.globalAlpha = night * 0.9;
            ctx.drawImage(glowWarm, cx + wx * R - z / 2, cy - wy * R - z / 2, z, z);
          }
          ctx.globalAlpha = 1;
        }
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.restore();
    }

    /* ── Frame ────────────────────────────────────────────────────── */
    function draw() {
      if (!assetsOK) return;
      const cw = canvas.width, ch = canvas.height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(bg, 0, 0, cw, ch);
      resetT();

      // twinkling stars
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < twinkles.length; i++) {
        const s = twinkles[i];
        const tw = reduced ? 0.75 : 0.55 + 0.45 * Math.sin(clock * s.f + s.p) * Math.sin(clock * s.f * 0.37 + s.p * 2);
        const z = (5 + 9 * s.m) * (0.75 + 0.35 * tw);
        ctx.globalAlpha = clamp(0.35 + 0.65 * tw, 0, 1);
        ctx.drawImage(glowStar, s.x * W - z / 2, s.y * H - z / 2, z, z);
      }
      ctx.globalAlpha = 1;
      // meteor
      if (meteor) {
        const k = meteor.t / meteor.d;
        const hx = meteor.x + meteor.vx * k, hy = meteor.y + meteor.vy * k;
        const tl = 0.22, tx = hx - meteor.vx * tl, ty = hy - meteor.vy * tl;
        const a = Math.sin(PI * k);
        const gr = ctx.createLinearGradient(tx, ty, hx, hy);
        gr.addColorStop(0, rgbStr(cAccent, 1, 0));
        gr.addColorStop(1, `rgba(240,244,255,${(0.85 * a).toFixed(3)})`);
        ctx.strokeStyle = gr; ctx.lineWidth = 1.2; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(hx, hy); ctx.stroke();
      }

      // Earth
      const gz = er * 5;
      ctx.globalAlpha = 0.55;
      ctx.drawImage(glowBlue, ex - gz / 2, ey - gz / 2, gz, gz);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      if (earthBuf) ctx.drawImage(earthBuf, ex - De / dpr / 2, ey - De / dpr / 2, De / dpr, De / dpr);

      // Moon
      const ready = MOON.ready && moonBuf;
      if (ready) {
        renderMoon();
        const a = reduced ? 1 : smooth(0, 1, fade);
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = a;
        ctx.drawImage(halo, cx - 1.6 * R, cy - 1.6 * R, 3.2 * R, 3.2 * R);
        ctx.globalCompositeOperation = 'source-over';
        ctx.save();
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
        ctx.fillStyle = bgFill;
        ctx.fill();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const sc = R / Rb, sz = Db * sc;
        ctx.drawImage(moonBuf, cx - sz / 2, cy - sz / 2, sz, sz);
        ctx.globalCompositeOperation = 'lighter';
        ctx.drawImage(rim, cx - R, cy - R, 2 * R, 2 * R);
        ctx.restore();
        ctx.globalAlpha = a;
        updateSite();
        drawDome();
        ctx.globalAlpha = 1;
      }

      if (focusVisible && document.activeElement === canvas) {
        ctx.strokeStyle = rgbStr(cAccent, 1, 0.9); ctx.lineWidth = 2;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(3, 3, W - 6, H - 6, 17); else ctx.rect(3, 3, W - 6, H - 6);
        ctx.stroke();
      }
    }

    function update(dt) {
      clock += dt;
      if (MOON.ready) fade = Math.min(1, fade + dt / 0.9);
      if (!dragging) {
        omega += (OMEGA0 - omega) * (1 - Math.exp(-dt / 1.1));
        theta += omega * dt;
      }
      if (theta > 1e4 || theta < -1e4) theta %= TAU;
      earthOff = (earthOff + dt * ETW / 50) % ETW;
      updateSite();
      if (sv.z < -0.45) { prog = 0; }
      else if (sv.z > 0.02 && sv.mu0 > 0.03 && prog < NL && fade > 0.6) {
        const before = prog;
        prog = Math.min(NL, prog + dt * PRINT_RATE * (prog < 1 ? 0.8 : 1));
        for (let k = Math.floor(before); k < Math.floor(prog); k++) printedAt[k] = clock;
        if (prog >= NL && before < NL) pingT = clock;
      }
      // meteor
      if (meteor) { meteor.t += dt; if (meteor.t > meteor.d) meteor = null; }
      else if ((nextMeteor -= dt) < 0) {
        nextMeteor = 9 + Math.random() * 10;
        const fromLeft = Math.random() < 0.5;
        const x = W * (fromLeft ? 0.05 + Math.random() * 0.3 : 0.65 + Math.random() * 0.3), y = H * (0.05 + Math.random() * 0.25);
        const ang = (fromLeft ? 0.35 : PI - 0.35) + (Math.random() - 0.5) * 0.4, len = Math.max(W, H) * (0.25 + Math.random() * 0.15);
        meteor = { x, y, vx: Math.cos(ang) * len, vy: Math.sin(ang) * len, t: 0, d: 0.75 + Math.random() * 0.3 };
      }
      renderEarth();
    }

    function frame(now) {
      raf = 0;
      const dt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
      lastNow = now;
      update(dt);
      draw();
      sync();
    }

    function shouldRun() { return onScreen && !document.hidden && !reduced && assetsOK; }
    function sync() {
      if (shouldRun()) {
        if (!raf) { if (!lastNow || performance.now() - lastNow > 100) lastNow = performance.now(); raf = requestAnimationFrame(frame); }
      } else if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }
    // reduced motion / offscreen: draw on demand
    let pendingDraw = 0;
    function requestDraw() {
      if (raf || pendingDraw) return;
      pendingDraw = requestAnimationFrame(() => {
        pendingDraw = 0;
        if (raf) return;
        updateSite();
        if (reduced) { prog = sv.z > -0.45 ? NL : 0; fade = 1; }
        draw();
      });
    }

    /* ── Input ────────────────────────────────────────────────────── */
    canvas.style.cursor = 'grab';
    canvas.style.outline = 'none';
    canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      focusVisible = false;
      dragging = true; pid = e.pointerId;
      try { canvas.setPointerCapture(pid); } catch (_) { /* ignore */ }
      lastX = downX = e.clientX; downY = e.clientY; lastT = lastMoveT = e.timeStamp; velEMA = 0; moved = 0;
      canvas.style.cursor = 'grabbing';
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== pid) return;
      const dx = e.clientX - lastX, dtm = Math.max(1, e.timeStamp - lastT) / 1000;
      lastX = e.clientX; lastT = e.timeStamp;
      if (!dx) return;
      const dth = dx / (R * 0.95);
      theta += dth;
      velEMA = mix(velEMA, dth / dtm, 0.4);
      moved += Math.abs(dx); lastMoveT = e.timeStamp;
      if (moved > 8 && hint.style.opacity !== '0') hint.style.opacity = '0';
      if (!raf) requestDraw();
    });
    const endDrag = (e, cancelled) => {
      if (!dragging || e.pointerId !== pid) return;
      dragging = false; pid = -1;
      canvas.style.cursor = 'grab';
      const stale = e.timeStamp - lastMoveT > 90;
      omega = reduced ? 0 : clamp(stale ? 0 : velEMA, -7, 7); // then eases back to the idle spin
      if (!cancelled && moved < 6 && Math.hypot(e.clientX - downX, e.clientY - downY) < 8) {
        // tap on the dome: print it again
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        if (!reduced && Math.hypot(x - domeSX, y - domeSY) < domeHitR && sv.z > 0.05) {
          prog = 0; printedAt.fill(-9); pingT = -9;
        }
      }
    };
    canvas.addEventListener('pointerup', (e) => endDrag(e, false));
    canvas.addEventListener('pointercancel', (e) => endDrag(e, true));
    canvas.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      focusVisible = true;
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      if (reduced) { theta += dir * 0.18; requestDraw(); } else omega = clamp(omega + dir * 1.1, -7, 7);
    });
    canvas.addEventListener('focus', () => { requestDraw(); });
    canvas.addEventListener('blur', () => { focusVisible = false; requestDraw(); });
    canvas.addEventListener('keyup', (e) => { if (e.key === 'Tab') { focusVisible = true; requestDraw(); } });

    /* ── Lifecycle ────────────────────────────────────────────────── */
    const ro = new ResizeObserver(() => {
      const changed = layout();
      if (!W) return;
      if (!assetsOK) { if (onScreen) rebuildAssets(); return; }
      if (changed) {
        draw(); // stale assets, scaled — sharp again after the debounced rebuild
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(rebuildAssets, 140);
      }
    });
    ro.observe(el);

    const io = new IntersectionObserver((entries) => {
      for (const en of entries) onScreen = en.isIntersecting;
      if (onScreen) {
        layout();
        if (!assetsOK && W) rebuildAssets();
        ensureMoon(() => { lastOff = NaN; requestDraw(); sync(); });
      }
      sync();
      if (onScreen) requestDraw();
    }, { rootMargin: '120px 0px' });
    io.observe(el);

    document.addEventListener('visibilitychange', sync);
    const onRM = () => {
      reduced = REDUCED.matches;
      if (reduced) { omega = 0; fade = 1; }
      else omega = OMEGA0;
      sync(); requestDraw();
    };
    if (REDUCED.addEventListener) REDUCED.addEventListener('change', onRM);
    else if (REDUCED.addListener) REDUCED.addListener(onRM);

    layout();
  }

  // With WebGL2 the three.js version (moon3d.js) takes the figure and only calls this one
  // if three.js, the GL context or its textures fail. Without WebGL2 this mounts at once.
  window.FX2D = window.FX2D || {};
  window.FX2D.moon = mount;
  const webgl = document.documentElement.classList.contains('webgl');
  const all = () => document.querySelectorAll('[data-fx="moon"]');
  if (!webgl) {
    const init = () => all().forEach(mount);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  } else {
    // safety net: if the module never ran (blocked or failed to load), mount the 2D Moon
    const net = () => setTimeout(() => all().forEach((el) => { if (!el.__fxMoon3d) mount(el); }), 1500);
    if (document.readyState === 'complete') net();
    else window.addEventListener('load', net);
  }
})();
