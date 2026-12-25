/* Injected before any page script by capture.mjs. Until __cap.start() everything runs on real time
   (so setup, fetches and the shared fx-sched queue behave normally). After it, the page runs on a
   virtual clock that only moves when capture.mjs calls __cap.step(ms): performance.now, Date.now,
   requestAnimationFrame, setTimeout and setInterval all follow it, so every captured frame is exactly
   1/fps of simulated time apart however long the screenshot takes. */
(() => {
  const W = window;
  const realRAF = W.requestAnimationFrame.bind(W), realCAF = W.cancelAnimationFrame.bind(W);
  const realST = W.setTimeout.bind(W), realCT = W.clearTimeout.bind(W);
  const realSI = W.setInterval.bind(W), realCI = W.clearInterval.bind(W);
  const realPerf = performance.now.bind(performance), realDate = Date.now;
  let virtual = false, vt = 0, dateOff = 0, nextId = 1e7;
  const rafQ = new Map();            // id -> cb
  const timers = new Map();          // id -> {due, cb, args, every}
  const realPending = new Map();     // real rAF id -> cb, so start() can move them onto the virtual clock
  W.__cap = {
    start() {
      if (virtual) return;
      vt = realPerf(); dateOff = realDate() - vt; virtual = true;
      for (const [id, cb] of realPending) { realCAF(id); rafQ.set(id, cb); }
      realPending.clear();
    },
    get virtual() { return virtual; },
    now() { return vt; },
    step(ms) {
      const target = vt + ms;
      // timers due within this step, in order of their deadlines
      for (let guard = 0; guard < 10000; guard++) {
        let best = null, bestId = 0;
        for (const [id, t] of timers) if (t.due <= target && (!best || t.due < best.due)) { best = t; bestId = id; }
        if (!best) break;
        vt = Math.max(vt, best.due);
        if (best.every != null) best.due += Math.max(1, best.every); else timers.delete(bestId);
        try { best.cb(...best.args); } catch (e) { console.error('[cap] timer', e); }
      }
      vt = target;
      const cbs = [...rafQ.values()]; rafQ.clear();
      for (const cb of cbs) { try { cb(vt); } catch (e) { console.error('[cap] raf', e); } }
      return vt;
    },
    pending() { return { raf: rafQ.size, timers: timers.size }; },
  };
  performance.now = () => (virtual ? vt : realPerf());
  Date.now = () => (virtual ? Math.round(vt + dateOff) : realDate());
  W.requestAnimationFrame = (cb) => {
    if (!virtual) { const id = realRAF((ts) => { realPending.delete(id); cb(ts); }); realPending.set(id, cb); return id; }
    const id = ++nextId; rafQ.set(id, cb); return id;
  };
  W.cancelAnimationFrame = (id) => { realPending.delete(id); if (!rafQ.delete(id)) realCAF(id); };
  W.setTimeout = (cb, ms = 0, ...args) => {
    if (!virtual || typeof cb !== 'function') return realST(cb, ms, ...args);
    const id = ++nextId; timers.set(id, { due: vt + Math.max(0, +ms || 0), cb, args, every: null }); return id;
  };
  W.setInterval = (cb, ms = 0, ...args) => {
    if (!virtual || typeof cb !== 'function') return realSI(cb, ms, ...args);
    const id = ++nextId; timers.set(id, { due: vt + Math.max(1, +ms || 0), cb, args, every: Math.max(1, +ms || 0) }); return id;
  };
  W.clearTimeout = (id) => { if (!timers.delete(id)) realCT(id); };
  W.clearInterval = (id) => { if (!timers.delete(id)) realCI(id); };
})();
