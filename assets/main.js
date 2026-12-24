/* SSSM Lab — scene drawing, navigation, research drawings, publications. */
{
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const f1 = (n) => n.toFixed(1);
  const arrow = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10h12M11 5l5 5-5 5"/></svg>';

  /* ── Hero scene ─────────────────────────────────────── */
  const stars = $('#stars');
  if (stars) {
    let h = '';
    for (let i = 0; i < 110; i++) {
      const x = rnd() * 1600, y = rnd() * 580, r = 0.5 + rnd() * 1.1, o = 0.3 + rnd() * 0.6;
      if (Math.hypot(x - 1420, y - 262) < 140) continue;
      const tw = rnd() < 0.22 ? ` class="tw" style="animation-delay:${f1(-rnd() * 3)}s"` : '';
      h += `<circle cx="${f1(x)}" cy="${f1(y)}" r="${r.toFixed(2)}" fill="#fff" opacity="${o.toFixed(2)}"${tw}/>`;
    }
    stars.innerHTML = h;
  }

  const lights = $('#lights');
  if (lights) {
    let h = '';
    for (let i = 0; i < 80; i++) {
      const x = 430 + rnd() * 640, y = 756 + rnd() * 40;
      h += `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="2" height="2" opacity="${(0.2 + rnd() * 0.6).toFixed(2)}"/>`;
    }
    lights.innerHTML = h;
  }

  // A beehive dome, 13 printed layers of a 16-layer profile, lit from the moon (right).
  const dome = $('#dome');
  if (dome) {
    const cx = 1290, base = 884, LH = 22, W = 200, N = 16, P = 13;
    let h = '';
    for (let i = 0; i < P; i++) {
      const w = W * Math.sqrt(1 - ((i + 0.5) / N) ** 1.8);
      const y = base - (i + 1) * LH;
      h += `<g class="layer" style="animation-delay:${(0.3 + i * 0.12).toFixed(2)}s">`
        + `<rect x="${f1(cx - w)}" y="${y}" width="${f1(2 * w)}" height="${LH}" rx="${LH / 2}" fill="#2b3238"/>`
        + `<rect x="${f1(cx - w + 1.5)}" y="${y + 1}" width="${f1(2 * w - 3)}" height="${LH - 3.5}" rx="${(LH - 3.5) / 2}" fill="url(#layer)"/>`
        + `<path d="M${cx - 20} ${y + 3} H${f1(cx + w - 10)}" stroke="#f6f1e6" stroke-opacity=".55" stroke-width="1.6" stroke-linecap="round"/>`
        + '</g>';
    }
    dome.innerHTML = h;
  }

  // On phones the scene sits below the copy: crop in on the dome and the moon.
  const scene = $('.scene');
  const narrow = matchMedia('(max-width: 760px), (orientation: portrait) and (max-width: 1100px)');
  const frame = () => scene && scene.setAttribute('viewBox', narrow.matches ? '640 150 960 850' : '0 0 1600 1000');
  narrow.addEventListener('change', frame);
  frame();

  /* ── Hero parallax: layers drift with the pointer, nearer ones further ── */
  const hero = $('.hero');
  const layers = $$('.scene .px').map((g) => ({ g, d: +g.dataset.d }));
  if (hero && layers.length && matchMedia('(pointer: fine)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    let tx = 0, ty = 0, x = 0, y = 0, raf = 0;
    const step = () => {
      x += (tx - x) * 0.07; y += (ty - y) * 0.07;
      for (const { g, d } of layers) g.setAttribute('transform', `translate(${(x * d * 24).toFixed(2)} ${(y * d * 10).toFixed(2)})`);
      raf = Math.abs(tx - x) + Math.abs(ty - y) > 0.0005 ? requestAnimationFrame(step) : 0;
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(step); };
    hero.addEventListener('pointermove', (e) => {
      if (hero.classList.contains('is-3d')) return; // the three.js scene (hero3d.js) has taken over
      const b = hero.getBoundingClientRect();
      tx = -((e.clientX - b.left) / b.width - 0.5) * 2;
      ty = -((e.clientY - b.top) / b.height - 0.5) * 2;
      kick();
    });
    hero.addEventListener('pointerleave', () => { tx = ty = 0; kick(); });
  }

  /* ── Navigation ─────────────────────────────────────── */
  const nav = $('#nav'), menuBtn = $('#menuBtn');
  const onScroll = () => nav.classList.toggle('solid', scrollY > 24);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  const closeMenu = () => { nav.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); };
  menuBtn.addEventListener('click', () => {
    const open = nav.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(open));
    if (open) $('#links a').focus();
  });
  $$('#links a').forEach((a) => a.addEventListener('click', closeMenu));
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nav.classList.contains('open')) { closeMenu(); menuBtn.focus(); }
  });
  document.addEventListener('click', (e) => { if (nav.classList.contains('open') && !nav.contains(e.target)) closeMenu(); });
  matchMedia('(min-width: 961px)').addEventListener('change', closeMenu);

  const navLinks = $$('#links a');
  const sectionIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      navLinks.forEach((a) => {
        const on = a.hash === '#' + e.target.id;
        a.classList.toggle('on', on);
        if (on) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current');
      });
    }
  }, { rootMargin: '-45% 0px -50% 0px' });
  navLinks.forEach((a) => { const s = $(a.hash); if (s) sectionIO.observe(s); });
  sectionIO.observe($('.hero')); // no link is lit while the hero is in view

  /* ── Publications ───────────────────────────────────── */
  const PUBS = (window.PUBS || []).slice().sort((a, b) => b.y - a.y);
  const TAGS = window.TAGS || {};
  const chips = $('#chips'), list = $('#publist'), search = $('#pubSearch'), status = $('#pubStatus');
  const NEWTAB = '<span class="sr-only"> (opens in a new tab)</span>';
  const state = { tag: 'all', q: '' };
  const count = (t) => PUBS.filter((p) => p.tags.includes(t)).length;
  const bold = (a) => esc(a).replace(/(^|, )M\. Shin(?=,|$)/g, '$1<strong>M. Shin</strong>');

  chips.innerHTML = [['all', 'All', PUBS.length], ...Object.entries(TAGS).map(([k, v]) => [k, v, count(k)])]
    .map(([k, v, n]) => `<button class="chip" type="button" data-tag="${k}" aria-pressed="${k === 'all'}">${esc(v)} <small>${n}</small></button>`)
    .join('');

  // Tell assets/motion.js the list was replaced, so new rows get their reveal.
  const rendered = () => list.dispatchEvent(new CustomEvent('pubs:rendered', { bubbles: true }));
  const render = () => {
    const q = state.q.trim().toLowerCase();
    const rows = PUBS.filter((p) => (state.tag === 'all' || p.tags.includes(state.tag))
      && (!q || `${p.t} ${p.a} ${p.j} ${p.y}`.toLowerCase().includes(q)));
    status.textContent = `${rows.length} paper${rows.length === 1 ? '' : 's'} shown`;
    if (!rows.length) { list.innerHTML = '<p class="empty">No papers match that. Try another word or theme.</p>'; return rendered(); }
    const years = [...new Set(rows.map((p) => p.y))];
    list.innerHTML = years.map((y) => `<div class="year-group"><h3>${y}</h3><div>${rows.filter((p) => p.y === y).map((p) => `
      <article class="pub">
        <span class="dots" aria-hidden="true">${p.tags.map((t) => `<i class="d-${t}"></i>`).join('')}</span><a class="t" href="https://doi.org/${esc(p.doi)}" target="_blank" rel="noopener">${esc(p.t)}${NEWTAB}</a>${p.hc ? '<span class="hc">Highly cited</span>' : ''}
        <p class="au">${bold(p.a)}</p>
        <p class="jr"><em>${esc(p.j)}</em>${p.v ? ', ' + esc(p.v) : ''}</p>
      </article>`).join('')}</div></div>`).join('');
    rendered();
  };

  const setTag = (tag) => {
    state.tag = tag;
    $$('.chip', chips).forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.tag === tag)));
    render();
  };
  chips.addEventListener('click', (e) => { const c = e.target.closest('.chip'); if (c) setTag(c.dataset.tag); });
  let typing = 0;
  search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { state.q = search.value; render(); }, 120); });

  $$('.more[data-filter]').forEach((b) => {
    const n = count(b.dataset.filter);
    b.innerHTML = `See ${n} paper${n === 1 ? '' : 's'} ${arrow}`;
    b.addEventListener('click', () => {
      search.value = ''; state.q = '';
      setTag(b.dataset.filter);
      $('#publications').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
  });
  render();

  /* ── Small things ───────────────────────────────────── */
  $$('a[target="_blank"]').forEach((a) => { if (!a.querySelector('.sr-only')) a.insertAdjacentHTML('beforeend', NEWTAB); });

  // Lab photos open larger in a dialog (Escape, the × button or a click outside closes it).
  const zooms = $$('.mosaic .zoom, .figs .zoom');
  if (zooms.length && typeof HTMLDialogElement === 'function') {
    const box = document.createElement('dialog');
    box.className = 'lightbox';
    box.setAttribute('aria-label', 'Photo');
    box.innerHTML = '<img alt=""><p></p><button class="x" type="button" aria-label="Close photo">×</button>';
    document.body.append(box);
    const big = $('img', box), cap = $('p', box);
    $('.x', box).addEventListener('click', () => box.close());
    box.addEventListener('click', (e) => { if (e.target === box) box.close(); });
    zooms.forEach((b) => b.addEventListener('click', () => {
      const img = $('img', b);
      big.src = img.currentSrc || img.src; big.alt = img.alt;
      const fc = b.closest('figure').querySelector('figcaption');
      cap.textContent = (fc?.querySelector('b') || fc)?.textContent || '';
      box.showModal();
    }));
  }

  const yr = $('#yr');
  if (yr) yr.textContent = String(new Date().getFullYear());

  console.log('%cMerry Christmas, Dad.', 'font: 650 22px Archivo, sans-serif; color: #e5392d');
  console.log('Built with love by James, December 2026.');
}
