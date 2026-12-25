#!/usr/bin/env node
/* Render a page frame by frame in headless Chrome on a virtual clock and save PNG frames.

   node tools/capture/capture.mjs --url "http://127.0.0.1:4173/tools/capture/stage.html?fx=print" \
     --w 640 --h 400 --dsf 2 --fps 60 --frames 600 --skip 0 --out /tmp/frames/print

   The page gets window.__FX_CAPTURE = {dpr, fps, ...--opts} and the virtual clock in timeshim.js
   before any of its own scripts run. capture.mjs waits until --ready (default
   `window.__capReady === true`) is true on real time, runs --before (optional JS), starts the
   virtual clock, steps --skip frames without saving them, then for each saved frame advances the
   clock by exactly 1000/fps ms and takes a screenshot of the viewport. Frames are
   <out>/00000.png ... plus <out>/meta.json. Requires the site's static server on :4173. */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i < 0 ? d : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const url = arg('url');
if (!url) { console.error('need --url'); process.exit(2); }
const W = +arg('w', 640), H = +arg('h', 400), DSF = +arg('dsf', 2), FPS = +arg('fps', 60);
let FRAMES = arg('frames', 120); const SKIP = +arg('skip', 0);
const OUT = resolve(arg('out', join(tmpdir(), 'cap-frames')));
const PORT = +arg('port', 9300 + Math.floor(Math.random() * 600));
const READY = arg('ready', 'window.__capReady === true');
const BEFORE = arg('before', '');
const TIMEOUT = +arg('timeout', 90000);
const HEADED = !!arg('headed', false);
const OPTS = JSON.parse(arg('opts', '{}'));
const FORMAT = arg('format', 'png');
const CHROME = arg('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

const profile = join(tmpdir(), 'cap-chrome-' + PORT + '-' + process.pid);
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  ...(HEADED ? [] : ['--headless=new']),
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--use-angle=metal', '--disable-extensions',
  '--force-color-profile=srgb', '--window-size=' + W + ',' + H, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d; if (chromeErr.length > 20000) chromeErr = chromeErr.slice(-10000); });
const cleanup = () => { try { chrome.kill('SIGKILL'); } catch (e) { /* gone */ } try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ } };
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

async function pageWs() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page');
      if (p) return p.webSocketDebuggerUrl;
    } catch (e) { /* not up yet */ }
    await sleep(150);
  }
  throw new Error('Chrome did not start: ' + chromeErr.slice(-2000));
}

const ws = new WebSocket(await pageWs());
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
// A DevTools message over ~4 MB (a big PNG screenshot) makes Node's WebSocket close: say so and stop
// instead of waiting forever.
ws.onclose = () => { console.error('DevTools connection closed (a message over ~4 MB? use a smaller capture or --format jpeg)'); process.exit(5); };
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
    if (msg.error) rej(new Error(msg.error.message + ' ' + (msg.error.data || ''))); else res(msg.result);
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    const t = msg.params.type;
    if (t === 'error' || t === 'warning' || t === 'warn' || process.env.CAP_VERBOSE) {
      console.log('[page ' + t + ']', msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    }
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    console.log('[page exception]', (d.exception && d.exception.description) || d.text);
  }
};
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DSF, mobile: false });
const shim = readFileSync(join(here, 'timeshim.js'), 'utf8');
const capOpts = { dpr: DSF, fps: FPS, w: W, h: H, ...OPTS };
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__FX_CAPTURE=${JSON.stringify(capOpts)};\n${shim}` });
const t0 = Date.now();
await send('Page.navigate', { url });

// wait for the page to say its scene is live
for (;;) {
  let ok = false;
  try { ok = await evaluate(`!!(${READY})`); } catch (e) { /* page not ready for eval */ }
  if (ok) break;
  if (Date.now() - t0 > TIMEOUT) {
    const info = await evaluate(`JSON.stringify({ready: (${READY}), gl: window.__capGL || null, state: window.__capState || null})`).catch((e) => String(e));
    console.error('timed out waiting for --ready', info);
    process.exit(3);
  }
  await sleep(200);
}
const gl = await evaluate(`(() => { try { const c = document.createElement('canvas').getContext('webgl2'); const e = c.getExtension('WEBGL_debug_renderer_info'); return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : c.getParameter(c.RENDERER); } catch (e) { return 'no webgl: ' + e; } })()`);
console.log(`ready after ${((Date.now() - t0) / 1000).toFixed(1)} s · GPU: ${gl}`);
if (/swiftshader|llvmpipe|software/i.test(String(gl))) console.warn('WARNING: software rendering; the capture will be slow');
if (FRAMES === 'auto') {
  FRAMES = await evaluate('(window.__capInfo && window.__capInfo.frames) || 0');
  if (!FRAMES) { console.error('--frames auto: the page set no window.__capInfo.frames'); process.exit(4); }
  console.log('frames (from page):', FRAMES);
}
FRAMES = +FRAMES;

const ms = 1000 / FPS;
// --before and the clock start in one task, so no real frame runs between them
await evaluate(`(() => { ${BEFORE ? BEFORE + ';' : ''} __cap.start(); })()`);
if (SKIP > 0) {
  const CH = 30;
  for (let i = 0; i < SKIP; i += CH) await evaluate(`for (let i = 0; i < ${Math.min(CH, SKIP - i)}; i++) __cap.step(${ms});`);
}
const ts = Date.now();
for (let f = 0; f < FRAMES; f++) {
  await evaluate(`__cap.step(${ms}); 0`);
  const shot = await send('Page.captureScreenshot', { format: FORMAT, fromSurface: true, captureBeyondViewport: false, optimizeForSpeed: true, ...(FORMAT === 'jpeg' ? { quality: 95 } : {}) });
  writeFileSync(join(OUT, String(f).padStart(5, '0') + '.' + FORMAT), Buffer.from(shot.data, 'base64'));
  if (f % 60 === 0 || f === FRAMES - 1) {
    const el = (Date.now() - ts) / 1000;
    process.stdout.write(`frame ${f + 1}/${FRAMES} · ${(el / (f + 1) * 1000).toFixed(0)} ms/frame\n`);
  }
}
writeFileSync(join(OUT, 'meta.json'), JSON.stringify({ url, w: W, h: H, dsf: DSF, fps: FPS, frames: FRAMES, skip: SKIP, opts: OPTS, gpu: gl, format: FORMAT, date: new Date().toISOString() }, null, 2));
console.log('done →', OUT);
ws.close();
cleanup();
process.exit(0);
