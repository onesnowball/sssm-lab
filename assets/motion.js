/* SSSM Lab — scroll choreography (GSAP 3 + ScrollTrigger + SplitText).
   Progressive by design: the page is complete without this file. Elements are hidden only
   here, right before their reveal is wired up; nothing moves for visitors who prefer reduced
   motion; no pinning, no scroll-jacking. Reveals use opacity (never visibility) so content
   stays readable by screen readers and reachable by keyboard while it waits to animate. */
(() => {
  const { gsap, ScrollTrigger, SplitText } = window;
  if (!gsap || !ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  if (SplitText) gsap.registerPlugin(SplitText);
  ScrollTrigger.config({ ignoreMobileResize: true });
  gsap.config({ nullTargetWarn: false }); // a missing optional element just means nothing to animate

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const root = document.documentElement;
  const MOTION = '(prefers-reduced-motion: no-preference)';
  const HOME = '0px 0px';
  const SHOWN = 'opacity,translate,willChange';
  const at = (x, y) => `${x}px ${y}px`;

  // Run one section's setup; if it throws, put that section back to its plain, visible state.
  const section = (el, fn) => {
    try { fn(); } catch (err) {
      console.warn('[motion]', err);
      if (el) [el, ...el.querySelectorAll('[style]')].forEach((n) => { n.style.opacity = n.style.translate = n.style.clipPath = ''; });
    }
  };

  // Fade and rise a group of elements as each enters the viewport, in staggered batches.
  const reveal = (els, { x = 0, y = 28, stagger = 0.08, start = 'top 88%', duration = 1, ease = 'expo.out' } = {}) => {
    els = gsap.utils.toArray(els).filter(Boolean);
    if (!els.length) return [];
    gsap.set(els, { opacity: 0, translate: at(x, y) });
    return ScrollTrigger.batch(els, {
      start, once: true,
      onEnter: (batch) => gsap.to(batch, {
        opacity: 1, translate: HOME, duration, ease, stagger, overwrite: true,
        willChange: 'translate, opacity', clearProps: SHOWN,
      }),
    });
  };

  // Count a stat up to its printed value. The printed text ("5,162", "110+") is restored exactly
  // at the end; meanwhile the ticking digits are hidden from screen readers, which get the final
  // figure, and the box keeps its final width so neighbours never shift.
  const countUp = (dd) => {
    const tn = [...dd.childNodes].find((n) => n.nodeType === 3 && /\d/.test(n.nodeValue));
    if (!tn) return;
    const raw = tn.nodeValue, m = raw.match(/\d[\d,]*/);
    const end = Number(m[0].replace(/,/g, '')), grouped = m[0].includes(',');
    const isYear = !grouped && end > 1900 && end < 2100;
    const from = isYear ? end - 16 : 0;
    const fmt = (v) => raw.replace(m[0], grouped ? Math.round(v).toLocaleString('en-US') : String(Math.round(v)));
    const finalText = dd.textContent.trim();
    dd.style.minWidth = `${dd.getBoundingClientRect().width}px`;
    const live = document.createElement('span');
    live.setAttribute('aria-hidden', 'true');
    live.append(...dd.childNodes);
    const sr = document.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = finalText;
    dd.append(live, sr);
    const o = { v: from };
    tn.nodeValue = fmt(from);
    const done = () => { tn.nodeValue = raw; dd.replaceChildren(...live.childNodes); dd.style.minWidth = ''; };
    gsap.to(o, { v: end, duration: isYear ? 1.4 : 1.9, ease: 'power3.out', onUpdate: () => { tn.nodeValue = fmt(o.v); }, onComplete: done, onInterrupt: done });
  };

  const fontsReady = () => Promise.race([
    document.fonts ? document.fonts.ready : Promise.resolve(),
    new Promise((r) => setTimeout(r, 900)),
  ]);

  const mm = gsap.matchMedia();

  mm.add(MOTION, (ctx) => {
    root.classList.add('mo');
    let alive = true;

    /* ── Brand mark: three printed layers build up, bottom first ── */
    section($('.brand'), () => {
      const bars = $$('.brand svg rect');
      if (bars.length) gsap.from(bars, { scaleX: 0, transformOrigin: '50% 50%', duration: 1, ease: 'expo.out', stagger: 0.12, delay: 0.2, clearProps: 'transform' });
    });

    /* ── Hero copy: kicker, masked headline, lead lines, CTAs, then the figures count up ── */
    section($('.hero'), () => {
      const hero = $('.hero');
      if (!hero) return;
      const kick = $$('.kicker > *', hero);
      const h1 = $('h1', hero);
      const lines = $$('h1 > span > span', hero);
      const lead = $('.lead', hero);
      const ctas = $$('.cta > *', hero);
      const fig = $('.figures', hero);
      const figs = fig ? $$(':scope > div', fig) : [];
      const source = $('.source', hero);

      // Hidden in the same tick the CSS keyframes are switched off, so nothing flashes.
      gsap.set(kick, { opacity: 0, y: 14 });
      gsap.set(lines, { yPercent: 112 });
      gsap.set(lead, { opacity: 0 });
      gsap.set(ctas, { opacity: 0, translate: at(0, 18) });
      if (fig) {
        gsap.set(fig, { clipPath: 'inset(0% 100% 0% 0%)' });
        gsap.set(figs, { opacity: 0, y: 18 });
        gsap.set(source, { opacity: 0 });
      }

      let intro = null, figsWaiting = false;
      const figuresIn = () => {
        gsap.timeline({ defaults: { ease: 'expo.out' } })
          .to(fig, { clipPath: 'inset(0% 0% 0% 0%)', duration: 1.5, ease: 'expo.inOut', clearProps: 'clipPath' }, 0)
          .to(figs, { opacity: 1, y: 0, duration: 1, stagger: 0.1, clearProps: 'opacity,transform' }, 0.15)
          .to(source, { opacity: 1, duration: 0.8, clearProps: 'opacity' }, 0.8);
        figs.forEach((d, i) => { const dd = $('dd', d); if (dd) gsap.delayedCall(0.15 + i * 0.1, () => countUp(dd)); });
      };
      if (fig) {
        // On phones the figures sit below the fold; count only once they are seen.
        ScrollTrigger.create({
          trigger: fig, start: 'top 94%', once: true,
          onEnter: () => {
            const t = intro ? intro.time() : 0;
            if (!intro) figsWaiting = true;
            else gsap.delayedCall(Math.max(0, 0.95 - t), figuresIn);
          },
        });
      }

      ctx.add('heroIntro', () => {
        let hSplit = null, lSplit = null;
        if (SplitText && h1 && lines.length) {
          h1.setAttribute('aria-label', lines.map((l) => l.textContent.trim()).join(' '));
          hSplit = SplitText.create(lines, { type: 'lines,words', mask: 'lines', linesClass: 'mo-line', aria: 'hidden' });
        }
        if (SplitText && lead) lSplit = SplitText.create(lead, { type: 'lines', mask: 'lines', linesClass: 'mo-line', aria: 'none' });

        intro = gsap.timeline({
          delay: 0.1,
          defaults: { ease: 'expo.out' },
          onComplete: () => {
            if (hSplit) { hSplit.revert(); h1.removeAttribute('aria-label'); }
            if (lSplit) lSplit.revert();
            gsap.set([...lines, lead].filter(Boolean), { clearProps: 'transform,opacity' });
          },
        });
        intro.to(kick, { opacity: 1, y: 0, duration: 0.9, stagger: 0.06, ease: 'power3.out', clearProps: 'opacity,transform' }, 0);
        if (hSplit) {
          gsap.set(lines, { yPercent: 0 });
          intro.from(hSplit.words, { yPercent: 118, duration: 1.25, stagger: 0.065 }, 0.1);
        } else {
          intro.to(lines, { yPercent: 0, duration: 1.2, stagger: 0.1, clearProps: 'transform' }, 0.1);
        }
        if (lSplit) {
          gsap.set(lead, { opacity: 1 });
          intro.from(lSplit.lines, { yPercent: 105, opacity: 0, duration: 1.1, stagger: 0.08 }, 0.5);
        } else if (lead) {
          intro.to(lead, { opacity: 1, duration: 1 }, 0.5);
        }
        intro.to(ctas, { opacity: 1, translate: HOME, duration: 1, stagger: 0.08, clearProps: SHOWN }, 0.75);
        intro.call(() => { if (figsWaiting) figuresIn(); }, null, 0.95);
      });
      // Split only once the web fonts are in, so the measured line breaks are the real ones.
      fontsReady().then(() => { if (alive) ctx.heroIntro(); });
    });

    /* ── Section headings: lines rise through masks ── */
    section(document.body, () => {
      $$('.band .head h2, .pi h2, .cv h3, .alumni > h3, .join h2, .foot h2').forEach((h) => {
        const st = { trigger: h, start: 'top 88%', once: true };
        if (!SplitText) {
          gsap.from(h, { opacity: 0, translate: at(0, 30), duration: 1, ease: 'expo.out', clearProps: SHOWN, scrollTrigger: st });
          return;
        }
        SplitText.create(h, {
          type: 'lines', mask: 'lines', linesClass: 'mo-line', autoSplit: true,
          // aria-label on the heading for plain text; headings with markup inside keep their own text.
          aria: h.children.length ? 'none' : 'auto',
          onSplit: (self) => gsap.from(self.lines, {
            yPercent: 118, duration: 1.15, ease: 'expo.out', stagger: 0.1,
            scrollTrigger: st,
            onComplete: () => setTimeout(() => self.revert(), 0),
          }),
        });
      });
    });

    /* ── Research: cards rise in a stagger; an accent panel wipes off each figure ── */
    section($('#research'), () => {
      const cards = $$('.themes .theme');
      cards.forEach((c) => {
        gsap.set(c, { opacity: 0, translate: at(0, 70) });
        gsap.set($$('.tx > *', c), { opacity: 0, translate: at(0, 22) });
        const fx = $('.fx', c);
        if (fx) { fx.classList.add('mo-cover'); fx.style.setProperty('--mo-cover', '1'); }
      });
      if (!cards.length) return;
      ScrollTrigger.batch(cards, {
        start: 'top 84%', once: true,
        onEnter: (batch) => batch.forEach((c, i) => {
          const fx = $('.fx', c);
          const tl = gsap.timeline({ delay: i * 0.14, defaults: { ease: 'expo.out' } })
            .to(c, { opacity: 1, translate: HOME, duration: 1.2, willChange: 'translate, opacity', clearProps: SHOWN }, 0)
            .to($$('.tx > *', c), { opacity: 1, translate: HOME, duration: 0.9, stagger: 0.07, clearProps: SHOWN }, 0.45);
          if (fx) {
            tl.to(fx, {
              '--mo-cover': 0, duration: 0.95, ease: 'expo.inOut',
              onComplete: () => { fx.classList.remove('mo-cover'); fx.style.removeProperty('--mo-cover'); },
            }, 0.15);
          }
        }),
      });
    });

    /* ── Professor: portrait wipes up and drifts, the yellow offset slides out, CV staggers ── */
    section($('#professor'), () => {
      const pi = $('#professor');
      if (!pi) return;
      const portrait = $('.portrait', pi), ph = $('.portrait .ph', pi), img = ph && $('img', ph);
      if (img) {
        gsap.set(img, { scale: 1.1 });
        gsap.fromTo(img, { yPercent: -4 }, { yPercent: 4, ease: 'none', scrollTrigger: { trigger: ph, start: 'top bottom', end: 'bottom top', scrub: true } });
        const shadow = (d) => `rgb(255, 209, 102) ${d}px ${d}px 0px 0px`;
        gsap.timeline({ scrollTrigger: { trigger: ph, start: 'top 80%', once: true }, defaults: { ease: 'expo.out' } })
          .fromTo(portrait, { opacity: 0, translate: at(0, 50) }, { opacity: 1, translate: HOME, duration: 1.1, clearProps: SHOWN }, 0)
          .fromTo(img, { clipPath: 'inset(100% 0% 0% 0%)' }, { clipPath: 'inset(0% 0% 0% 0%)', duration: 1.3, ease: 'expo.inOut', clearProps: 'clipPath' }, 0.08)
          .fromTo(ph, { boxShadow: shadow(0) }, { boxShadow: shadow(22), duration: 1.1, clearProps: 'boxShadow' }, 0.85);
      }
      reveal($$('.roles li', pi), { x: -28, y: 0, stagger: 0.08 });
      reveal($$('.bio p', pi), { y: 26, stagger: 0.1 });
      reveal($$('.profiles a', pi), { y: 16, stagger: 0.05, start: 'top 92%' });

      const steps = $('.steps', pi);
      if (steps) {
        gsap.fromTo(steps, { '--mo-draw': 0 }, { '--mo-draw': 1, ease: 'none', scrollTrigger: { trigger: steps, start: 'top 85%', end: 'bottom 85%', scrub: 0.4 } });
      }
      reveal($$('.cv li', pi), { y: 22, stagger: 0.06, start: 'top 85%', duration: 0.9 });
    });

    /* ── Publications: tools, then rows in batches; re-run whenever the list is re-rendered ── */
    let onPubs = null;
    section($('#publications'), () => {
      const pubs = $('#publications');
      if (!pubs) return;
      reveal($$('.chips .chip, .search', pubs), { y: 14, stagger: 0.035, start: 'top 92%', duration: 0.8 });
      let rowTriggers = [];
      const rows = () => {
        rowTriggers.forEach((t) => t.kill());
        rowTriggers = reveal($$('#publist .year-group h3, #publist .pub'), { y: 22, stagger: 0.05, start: 'top 94%', duration: 0.8 });
      };
      rows();
      reveal($('.pubs-foot', pubs), { y: 16, start: 'top 95%' });
      ctx.add('pubsRendered', () => {
        rows();
        ScrollTrigger.refresh(); // the page height changed: re-measure everything below
      });
      onPubs = () => { if (alive) ctx.pubsRendered(); };
      document.addEventListener('pubs:rendered', onPubs);
    });

    /* ── Lab photos: tiles rise and unmask in a stagger ── */
    section($('#lab'), () => {
      const tiles = $$('.mosaic figure, .figs figure');
      if (!tiles.length) return;
      gsap.set(tiles, { opacity: 0, translate: at(0, 48), clipPath: 'inset(18% 0% 0% 0% round 18px)' });
      ScrollTrigger.batch(tiles, {
        start: 'top 90%', once: true,
        onEnter: (batch) => gsap.to(batch, {
          opacity: 1, translate: HOME, clipPath: 'inset(0% 0% 0% 0% round 18px)', duration: 1.2, ease: 'expo.out', stagger: 0.1,
          willChange: 'translate, opacity', clearProps: SHOWN + ',clipPath',
        }),
      });
    });

    /* ── People: cards rise as their photos wipe up; alumni follow ── */
    section($('#people'), () => {
      const cards = $$('.roster .person');
      if (cards.length) {
        gsap.set(cards, { opacity: 0, translate: at(0, 60) });
        gsap.set(cards.map((c) => $('figure', c)).filter(Boolean), { clipPath: 'inset(100% 0% 0% 0%)' });
        ScrollTrigger.batch(cards, {
          start: 'top 88%', once: true,
          onEnter: (batch) => {
            gsap.to(batch, { opacity: 1, translate: HOME, duration: 1.1, ease: 'expo.out', stagger: 0.09, willChange: 'translate, opacity', clearProps: SHOWN });
            gsap.to(batch.map((c) => $('figure', c)).filter(Boolean), { clipPath: 'inset(0% 0% 0% 0%)', duration: 1.2, ease: 'expo.inOut', stagger: 0.09, delay: 0.08, clearProps: 'clipPath' });
          },
        });
      }
      reveal($$('.alumni li'), { y: 20, stagger: 0.05, start: 'top 92%', duration: 0.9 });
    });

    /* ── News: items slide in, category pills pop ── */
    section($('#news'), () => {
      const items = $$('.news-list > li');
      if (!items.length) return;
      gsap.set(items, { opacity: 0, translate: at(56, 0) });
      gsap.set(items.map((li) => $('.cat', li)).filter(Boolean), { opacity: 0, scale: 0.5 });
      ScrollTrigger.batch(items, {
        start: 'top 88%', once: true,
        onEnter: (batch) => {
          gsap.to(batch, { opacity: 1, translate: HOME, duration: 1.1, ease: 'expo.out', stagger: 0.1, clearProps: SHOWN });
          gsap.to(batch.map((li) => $('.cat', li)).filter(Boolean), { opacity: 1, scale: 1, duration: 0.7, ease: 'back.out(2.2)', stagger: 0.1, delay: 0.3, clearProps: 'opacity,transform' });
        },
      });
    });

    /* ── Join: the stacked-layer mark builds bottom up; copy and list follow ── */
    section($('#join'), () => {
      const join = $('#join');
      if (!join) return;
      const bars = $$('.stack rect', join);
      if (bars.length) {
        gsap.from(bars, { scaleX: 0, transformOrigin: '50% 50%', duration: 1.2, ease: 'expo.out', stagger: 0.13, clearProps: 'transform', scrollTrigger: { trigger: join, start: 'top 75%', once: true } });
      }
      reveal($('.lede', join), { y: 24 });
      reveal($$('ul li', join), { x: 40, y: 0, stagger: 0.08 });
      reveal($('.btn', join), { y: 20, start: 'top 92%' });
    });

    /* ── Footer: quiet fade-up ── */
    section($('.foot'), () => {
      const foot = $('.foot');
      if (!foot) return;
      reveal([$('.mail', foot), ...$$('.grid > div:not(:first-child)', foot)], { y: 24, stagger: 0.08, start: 'top 95%' });
      reveal($('.legal', foot), { y: 0, start: 'top 98%', duration: 1.2 });
    });

    return () => {
      alive = false;
      root.classList.remove('mo');
      if (onPubs) document.removeEventListener('pubs:rendered', onPubs);
    };
  });

  /* ── Desktop only: the hero copy eases up and dims as the page scrolls away ── */
  mm.add(`${MOTION} and (min-width: 961px) and (orientation: landscape)`, () => {
    const hero = $('.hero');
    if (!hero) return;
    const st = () => ({ trigger: hero, start: 'top top', end: 'bottom top', scrub: true });
    gsap.to('.hero-main', { y: -90, opacity: 0.25, ease: 'none', scrollTrigger: st() });
    gsap.to('.hero-stats', { y: -36, opacity: 0.4, ease: 'none', scrollTrigger: st() });
  });

  // Re-measure once the real fonts and images are in, so triggers and anchor links line up.
  if (document.fonts) document.fonts.ready.then(() => ScrollTrigger.refresh());
  if (document.readyState === 'complete') ScrollTrigger.refresh();
  else addEventListener('load', () => ScrollTrigger.refresh(), { once: true });
})();
