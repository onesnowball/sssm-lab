/* Shared scheduler for heavy 3D setup work (shader compiles, texture decode/upload,
   environment maps, procedural textures). Only one figure does setup at a time, in idle
   time, nearest-to-viewport first, so scrolling never stalls on several figures building
   at once.

   Usage inside a figure module:
     import { slot, yieldToMain } from './fx-sched.js';      // hero: './fx/fx-sched.js'
     const done = await slot(el);          // wait for this figure's turn
     try {
       ... a chunk of setup ...
       await yieldToMain();                // let the browser paint/scroll between chunks
       await renderer.compileAsync(scene, camera);   // non-blocking shader compile
     } finally { done(); }                 // always release the slot

   Keep each synchronous chunk under ~40 ms. */

const queue = [];
let busy = false;

const idle = typeof requestIdleCallback === 'function'
  ? (fn) => requestIdleCallback(fn, { timeout: 700 })
  : (fn) => setTimeout(fn, 60);

// Pixel distance from the element to the viewport (0 when on screen).
function distance(el) {
  if (!el || !el.isConnected) return Infinity;
  const r = el.getBoundingClientRect();
  if (r.bottom < 0) return -r.bottom;
  if (r.top > innerHeight) return r.top - innerHeight;
  return 0;
}

// A card the visitor has just touched (fx-video.js marks it .is-waking) goes first.
const urgent = (el) => !!(el && el.classList && el.classList.contains('is-waking'));

function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const run = queue.some((j) => urgent(j.el)) ? (fn) => setTimeout(fn, 0) : idle;
  run(() => {
    queue.sort((a, b) => (urgent(b.el) - urgent(a.el)) || (distance(a.el) - distance(b.el)));
    const job = queue.shift();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      busy = false;
      pump();
    };
    // Safety valve: a figure that never releases cannot block the others forever.
    const valve = setTimeout(release, 8000);
    job.resolve(() => { clearTimeout(valve); release(); });
  });
}

/** Wait for this figure's turn to do heavy setup. Resolves with a `done()` function. */
export function slot(el) {
  return new Promise((resolve) => { queue.push({ el, resolve }); pump(); });
}

/** Give the main thread back to the browser before continuing, and let a frame paint first.
    scheduler.yield() would resume before the next paint, so several chunks could pile into one
    frame (measured: 100–300 ms frames made of 20–35 ms chunks). Waiting for requestAnimationFrame
    and then a macrotask puts at most one chunk in each frame. In a hidden tab rAF does not run,
    so fall back to a plain timeout there. */
export function yieldToMain() {
  return new Promise((resolve) => {
    if (document.visibilityState === 'hidden') { setTimeout(resolve, 0); return; }
    let done = false;
    const go = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(() => setTimeout(go, 0));
    setTimeout(go, 250);   // never wait long if frames stop (e.g. the tab is hidden mid-wait)
  });
}

/** Decode an image off the main thread into an ImageBitmap-backed texture.
    `THREE` is the three.js namespace. Sets flipY=false because the bitmap is pre-flipped. */
export async function loadTextureBitmap(THREE, url, { srgb = false } = {}) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fx-sched: ${url} ${res.status}`);
  const blob = await res.blob();
  const bmp = await createImageBitmap(blob, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const tex = new THREE.Texture(bmp);
  tex.flipY = false;
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
