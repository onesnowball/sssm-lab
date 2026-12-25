#!/usr/bin/env node
/* Check a card on the real page: the video plays, and touching the card brings in the live scene.

   node tools/capture/wake-test.mjs --fx print [--click "button.fx-btn"] [--w 1440 --h 900] [--out dir]

   Opens http://127.0.0.1:4173/ in headless Chrome on real time, scrolls the card to the middle of the
   screen, waits, screenshots it (video), rests the mouse on it (warm-up), clicks --click (a selector
   inside the card; default the card's centre), waits for .is-live, screenshots it again (live), and
   prints the video state, time to live, long tasks and console errors as JSON. --hero tests the hero
   instead (no click). */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i < 0 ? d : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const FX = arg('fx', 'print'), CLICK = arg('click', ''), HERO = !!arg('hero', false);
const W = +arg('w', 1440), H = +arg('h', 900), DSF = +arg('dsf', 2);
const OUT = resolve(arg('out', join(tmpdir(), 'wake-test')));
const URL = arg('url', 'http://127.0.0.1:4173/?wake=' + Date.now());
const PORT = 9900 + Math.floor(Math.random() * 90);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = join(tmpdir(), 'wake-chrome-' + PORT + '-' + process.pid);
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--no-first-run',
  '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
  '--ignore-gpu-blocklist', '--use-angle=metal', '--window-size=' + W + ',' + H, 'about:blank'], { stdio: 'ignore' });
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
  else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) errors.push(msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
  else if (msg.method === 'Runtime.exceptionThrown') errors.push('exception: ' + ((msg.params.exceptionDetails.exception || {}).description || msg.params.exceptionDetails.text).slice(0, 300));
  else if (msg.method === 'Network.loadingFailed' && !/net::ERR_ABORTED/.test(msg.params.errorText)) errors.push('load failed: ' + msg.params.errorText);
  else if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) errors.push('HTTP ' + msg.params.response.status + ' ' + msg.params.response.url);
};
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception || {}).description || '')); return r.result.value; };

await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DSF, mobile: false });
if (arg('reduce', false)) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__lt=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries())__lt.push(Math.round(e.duration))}).observe({type:'longtask',buffered:true})}catch(e){}` });
await send('Page.navigate', { url: URL });
await sleep(2500);
const SEL = HERO ? '.hero' : `.fx[data-fx="${FX}"]`;
// scroll there in steps, as a visitor would, so ScrollTrigger reveals the card on the way
await ev(`new Promise((res) => { document.documentElement.style.scrollBehavior = 'auto';
  const el = document.querySelector('${SEL}'); const r = el.getBoundingClientRect();
  const target = Math.max(0, scrollY + r.top + r.height / 2 - innerHeight / 2); const n = 30; let i = 0; const y0 = scrollY;
  const go = () => { i++; scrollTo(0, y0 + (target - y0) * i / n); if (i < n) setTimeout(go, 33); else res(0); }; go(); })`);
await sleep(3000);
const rect = await ev(`(() => { const r = document.querySelector('${SEL}').getBoundingClientRect(); return {x:r.left, y:r.top, w:r.width, h:r.height, sx: scrollX, sy: scrollY, op: getComputedStyle(document.querySelector('${SEL}').closest('.theme') || document.body).opacity}; })()`);
// screenshot clips are in page coordinates
const clip = { x: Math.max(0, rect.x) + rect.sx, y: Math.max(0, rect.y) + rect.sy, width: Math.min(rect.w, W), height: Math.min(rect.h, H), scale: 1 };
const vstate = () => ev(`(() => { const el = document.querySelector('${SEL}'); const v = el.querySelector(':scope > video.fx-video'); return v ? {paused: v.paused, readyState: v.readyState, t: +v.currentTime.toFixed(2), src: (v.currentSrc||'').split('/').pop(), w: v.videoWidth, h: v.videoHeight, cls: el.className} : {none: true, cls: el.className}; })()`);
const report = { fx: HERO ? 'hero' : FX, viewport: W + 'x' + H, cardOpacity: rect.op };
report.video = await vstate();
writeFileSync(join(OUT, report.fx + '-video.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png', clip })).data, 'base64'));
if (!HERO) {
  const lt0 = await ev('__lt.length');
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
  await sleep(1200);
  report.warmed = await ev(`document.querySelector('${SEL}').className`);
  let px = cx, py = cy;
  if (CLICK) {
    const r = await ev(`(() => { const t = document.querySelector('${SEL}').querySelector(${JSON.stringify(CLICK)}); if (!t) return null; const r = t.getBoundingClientRect(); return {x: r.left + r.width/2, y: r.top + r.height/2}; })()`);
    if (!r) throw new Error('no element ' + CLICK); px = r.x; py = r.y;
  }
  const t0 = Date.now();
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });
  let live = false;
  while (Date.now() - t0 < 12000) { if (await ev(`document.querySelector('${SEL}').classList.contains('is-live')`)) { live = true; break; } await sleep(50); }
  report.live = live; report.msToLive = live ? Date.now() - t0 : null;
  await sleep(1500);
  report.after = await vstate();
  report.longTasksDuringWake = await ev(`__lt.slice(${lt0})`);
  report.fps = await ev(`new Promise(r => { const ts = []; const f = (t) => { ts.push(t); if (ts.length < 90) requestAnimationFrame(f); else { const d = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b); r({median: +d[d.length >> 1].toFixed(1), worst: +d[d.length - 1].toFixed(1)}); } }; requestAnimationFrame(f); })`);
  writeFileSync(join(OUT, report.fx + '-live.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png', clip })).data, 'base64'));
}
report.errors = errors;
report.shots = OUT;
console.log(JSON.stringify(report, null, 2));
ws.close(); cleanup(); process.exit(0);
