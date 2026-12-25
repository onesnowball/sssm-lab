/* Pre-rendered figures (classic script, no dependencies).

   Every research card and the hero carry a <picture class="fx-poster"> and a <video class="fx-video">
   rendered offline from the very same three.js scene (tools/capture/). The poster is the video's
   first frame, so the page opens on the photoreal render itself, never on a 2D stand-in, and the
   video then loops it. Video decoding is done by the GPU's media block, so this looks the same and
   costs next to nothing on any laptop.

   The live three.js scene only starts when a visitor touches a card: a mouse resting on it for a
   moment, or keyboard focus, warms it up (builds the renderer off screen); a click, tap, drag, key or
   slider move wakes it, and once its first frame is drawn the canvas fades in over the video.

   For the 3D modules:
     FXVideo.onWake(el, fn)    fn('warm') may build the renderer but must keep its canvas hidden;
                               fn('go') builds it if needed and reveals as soon as a frame is ready.
                               Returns false when the card has no video (then run as before).
     FXVideo.reveal(el, canvas) fade the live canvas in; the video pauses under it.
     FXVideo.unreveal(el)       back to the video (e.g. when the renderer is released far away).
     FXVideo.time(el)           seconds into the loop the visitor is looking at (to start in step).
     FXVideo.has(el)            whether the card has a pre-rendered video.
*/
(function () {
  'use strict';
  var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var saveData = !!(navigator.connection && navigator.connection.saveData);
  var states = new WeakMap();
  var capture = !!window.__FX_CAPTURE;
  var settled = document.readyState === 'complete';

  function st(el) {
    var s = states.get(el);
    if (!s) {
      var v = el.querySelector(':scope > video.fx-video');
      s = { el: el, video: v, near: false, visible: false, live: false, wakeFns: [], warmed: false, woke: false, playing: false };
      states.set(el, s);
    }
    return s;
  }

  function wantPlay(s) {
    return !!s.video && s.visible && !s.live && !document.hidden && !(reduce && reduce.matches) && !saveData;
  }
  function sync(s) {
    var v = s.video;
    if (!v) return;
    // what's on screen loads at once; cards just below wait until the page itself has loaded, so they
    // don't compete with the hero for bandwidth
    if (s.near && (s.visible || settled) && v.preload !== 'auto' && !(reduce && reduce.matches) && !saveData) { v.preload = 'auto'; try { v.load(); } catch (e) { /* ignore */ } }
    if (wantPlay(s)) {
      var p = v.play();
      if (p && p.catch) p.catch(function () { /* autoplay refused (e.g. low-power mode): the poster stays */ });
    } else if (!v.paused) {
      v.pause();
    }
  }

  function init(el) {
    var s = st(el);
    var v = s.video;
    if (!v || s.inited) return;
    s.inited = true;
    v.muted = true; v.defaultMuted = true; v.loop = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    v.addEventListener('playing', function () { el.classList.add('has-video'); });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es) { s.near = es[es.length - 1].isIntersecting; sync(s); }, { rootMargin: '120% 0px' }).observe(el);
      new IntersectionObserver(function (es) { s.visible = es[es.length - 1].isIntersecting; sync(s); }, { rootMargin: '0px' }).observe(el);
    } else { s.near = s.visible = true; sync(s); }
  }

  /* ── waking the live scene ─────────────────────────── */
  function fire(s, kind) {
    if (kind === 'warm') { if (s.warmed || s.woke) return; s.warmed = true; }
    if (kind === 'go') { if (s.woke) return; s.woke = true; if (!s.live) s.el.classList.add('is-waking'); }
    for (var i = 0; i < s.wakeFns.length; i++) { try { s.wakeFns[i](kind); } catch (e) { console.warn('[fx-video] wake failed', e); } }
  }
  function listen(s) {
    if (s.listening) return;
    s.listening = true;
    var el = s.el, dwell = 0, down = null;
    el.addEventListener('pointerenter', function (e) {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(dwell); dwell = setTimeout(function () { fire(s, 'warm'); }, 140);
    });
    el.addEventListener('pointerleave', function () { clearTimeout(dwell); });
    el.addEventListener('focusin', function () { fire(s, 'warm'); });
    // A mouse or pen press is intent. A finger on a phone may only be scrolling the page: wait for a
    // tap (click) or a sideways drag.
    el.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'touch') { down = { x: e.clientX, y: e.clientY }; fire(s, 'warm'); return; }
      fire(s, 'go');
    }, true);
    el.addEventListener('pointermove', function (e) {
      if (!down || e.pointerType !== 'touch') return;
      var dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
      if (dx > 8 && dx > dy) { down = null; fire(s, 'go'); } else if (dy > 12) down = null;
    }, true);
    el.addEventListener('pointerup', function () { down = null; }, true);
    el.addEventListener('click', function () { fire(s, 'go'); }, true);
    el.addEventListener('input', function () { fire(s, 'go'); }, true);
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Tab' || e.key === 'Shift' || e.metaKey || e.ctrlKey || e.altKey) return;
      fire(s, 'go');
    }, true);
  }

  var api = {
    has: function (el) { return !capture && !!st(el).video; },
    onWake: function (el, fn) {
      var s = st(el);
      if (capture || !s.video) return false;
      init(el);
      s.wakeFns.push(fn);
      listen(s);
      // a module that loads after the visitor already touched the card still wakes
      if (s.woke) { try { fn('go'); } catch (e) { console.warn(e); } } else if (s.warmed) { try { fn('warm'); } catch (e) { console.warn(e); } }
      return true;
    },
    reveal: function (el, canvas) {
      var s = st(el);
      el.classList.remove('is-waking');
      s.woke = true;
      if (s.live) return;
      s.live = true;
      if (canvas) {
        canvas.classList.add('fx-live');
        // next frame, so the transition runs from opacity 0
        requestAnimationFrame(function () { requestAnimationFrame(function () { el.classList.add('is-live'); }); });
      } else el.classList.add('is-live');
      setTimeout(function () { sync(s); }, 450);
    },
    unreveal: function (el) {
      var s = st(el);
      el.classList.remove('is-live', 'is-waking');
      s.live = false; s.woke = false; s.warmed = false;
      sync(s);
    },
    time: function (el) { var v = st(el).video; return v && isFinite(v.currentTime) ? v.currentTime : 0; },
    video: function (el) { return st(el).video; },
  };
  window.FXVideo = api;

  function boot() {
    var els = document.querySelectorAll('.fx, .hero');
    for (var i = 0; i < els.length; i++) if (els[i].querySelector(':scope > video.fx-video')) init(els[i]);
  }
  function resync() {
    var els = document.querySelectorAll('.fx, .hero');
    for (var i = 0; i < els.length; i++) { var s = states.get(els[i]); if (s) sync(s); }
  }
  document.addEventListener('visibilitychange', resync);
  if (reduce && reduce.addEventListener) reduce.addEventListener('change', resync);
  if (!settled) window.addEventListener('load', function () { setTimeout(function () { settled = true; resync(); }, 600); });
  if (!capture) { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot(); }
})();
