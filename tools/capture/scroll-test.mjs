#!/usr/bin/env node
/* Scroll a page top to bottom in headless Chrome with the CPU slowed down, as on a weak laptop, and
   report frame times, long tasks and what each research card was showing.

   node tools/capture/scroll-test.mjs [--url http://127.0.0.1:4173/] [--throttle 4] [--speed 900]
     [--linger 3] [--w 1440 --h 900]

   --throttle N   Chrome's CPU throttling (N times slower main thread)
   --speed        scroll speed in CSS px per second
   --linger S     seconds to wait on the hero before scrolling */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i < 0 ? d : argv[i + 1]; };
const URL = arg('url', 'http://127.0.0.1:4173/?scroll=' + Date.now());
const THR = +arg('throttle', 4), SPEED = +arg('speed', 900), LINGER = +arg('linger', 3);
const W = +arg('w', 1440), H = +arg('h', 900);
const PORT = 9700 + Math.floor(Math.random() * 190);
const profile = join(tmpdir(), 'scroll-chrome-' + PORT + '-' + process.pid);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist', '--use-angle=metal', '--window-size=' + W + ',' + H, 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { chrome.kill('SIGKILL'); } catch (e) { /* */ } try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* */ } };
process.on('exit', cleanup);
let wsUrl;
for (let i = 0; i < 100 && !wsUrl; i++) {
  try { const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); const p = l.find((t) => t.type === 'page'); if (p) wsUrl = p.webSocketDebuggerUrl; } catch (e) { /* */ }
  if (!wsUrl) await sleep(150);
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => { ws.onopen = r; });
// A DevTools message over ~4 MB (a big PNG screenshot) makes Node's WebSocket close: say so and stop
// instead of waiting forever.
ws.onclose = () => { console.error('DevTools connection closed (a message over ~4 MB? use a smaller capture or --format jpeg)'); process.exit(5); };
let seq = 0; const pending = new Map(); const errors = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(msg.error.message)) : res(msg.result); }
  else if (msg.method === 'Runtime.exceptionThrown') errors.push(((msg.params.exceptionDetails.exception || {}).description || msg.params.exceptionDetails.text).slice(0, 200));
};
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value; };
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: false });
if (THR > 1) await send('Emulation.setCPUThrottlingRate', { rate: THR });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__lt=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries())__lt.push({t:Math.round(e.startTime),d:Math.round(e.duration)})}).observe({type:'longtask',buffered:true})}catch(e){}` });
const t0 = Date.now();
await send('Page.navigate', { url: URL });
await sleep(1500 + LINGER * 1000);
const res = await ev(`new Promise((resolve) => {
  document.documentElement.style.scrollBehavior = 'auto';
  const max = document.documentElement.scrollHeight - innerHeight;
  const frames = [], seen = {};
  const cards = [...document.querySelectorAll('.fx[data-fx]')];
  const what = (el) => {
    const v = el.querySelector(':scope > video.fx-video');
    if (el.classList.contains('is-live')) return 'live';
    if (v && !v.paused && v.readyState >= 2) return 'video';
    if (v && el.querySelector(':scope > .fx-poster img') && el.querySelector(':scope > .fx-poster img').complete) return 'poster';
    if (el.querySelector('canvas')) return el.dataset.fx3d === 'fallback' ? '2d' : 'canvas:' + (el.dataset.fx3d || el.dataset.fxMounted || '?');
    return 'empty';
  };
  let last = performance.now(), y = 0;
  const lt0 = __lt.length;
  const step = (t) => {
    frames.push(t - last); const dt = Math.min(0.1, (t - last) / 1000); last = t;
    y = Math.min(max, y + ${SPEED} * dt); scrollTo(0, y);
    for (const el of cards) { const r = el.getBoundingClientRect(); if (r.top < innerHeight && r.bottom > 0) { const k = el.dataset.fx; (seen[k] = seen[k] || new Set()).add(what(el)); } }
    if (y < max) requestAnimationFrame(step);
    else {
      const f = frames.slice(1).sort((a, b) => a - b);
      const s = {}; for (const k in seen) s[k] = [...seen[k]];
      resolve({ frames: f.length, median: +f[f.length >> 1].toFixed(1), p95: +f[Math.floor(f.length * 0.95)].toFixed(1), worst: +f[f.length - 1].toFixed(1),
        over50: f.filter((x) => x > 50).length, over100: f.filter((x) => x > 100).length,
        longTasks: __lt.slice(lt0).map((e) => e.d), longTasksBeforeScroll: __lt.slice(0, lt0).map((e) => e.d), seen: s,
        bytes: performance.getEntriesByType('resource').reduce((a, e) => a + (e.transferSize || e.encodedBodySize || 0), 0) });
    }
  };
  requestAnimationFrame((t) => { last = t; requestAnimationFrame(step); });
})`);
res.url = URL; res.throttle = THR; res.errors = errors; res.wallSeconds = (Date.now() - t0) / 1000;
res.MB = +(res.bytes / 1048576).toFixed(1); delete res.bytes;
console.log(JSON.stringify(res));
ws.close(); cleanup(); process.exit(0);
