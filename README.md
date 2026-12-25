# SSSM Lab website

The website of Prof. Myoungsu Shin's Sustainable Structural Systems & Materials Lab at UNIST. Plain HTML, CSS and JavaScript with no build step. Two libraries are vendored in `assets/vendor/` (three.js r188 for the 3D scenes, GSAP 3.15 for scroll animation); nothing loads from a CDN. GitHub Pages serves it straight from the `main` branch.

## Preview on your computer

```bash
python3 -m http.server 4173
```

Run it inside this folder, then open http://localhost:4173.

## Where things live

| To change | Edit |
|---|---|
| Publications | `assets/data.js`: one line per paper. Tags: `print`, `materials`, `ai`, `quake`, `monitor`. `hc: true` adds the "Highly cited" mark. Theme counts update themselves. |
| Team and alumni | `index.html`, section `#people`. Photos go in `assets/people/` (about 500 px tall JPEGs). |
| Professor bio, CV, honors | `index.html`, section `#professor`. Portrait: `assets/people/myoungsu-shin.jpg`. |
| News | `index.html`, section `#news`. Category colors are set inline on each `.cat`. |
| Research text | `index.html`, section `#research`. |
| Hero figures (citations, h-index) | `index.html`, the `<dl class="figures">` block, plus the date line under it. |
| Colors and type | top of `assets/style.css` (`:root` variables). Theme colors per research area are under "Research". |
| Snowfall | `assets/snow.js`. Each `<canvas class="snow">` is one snowy band; the snowflake button turns it off and the choice is remembered. |
| Hero scene | `assets/hero3d.js` (three.js: the gantry printer, the dome, the Moon, snow). The `<svg class="scene">` in `index.html` is the poster shown while it loads and the fallback without WebGL; its dome layers are drawn in `assets/main.js`. |
| Lab photos | `index.html`, section `#lab`; images in `assets/lab/` (about 1800 px wide for the big tile, under 1100 px for the rest). Click opens a larger view. |
| Paper figures | `index.html`, the "From recent papers" block at the end of `#lab`; images in `assets/papers/`. Use only openly licensed figures (CC BY, CC BY-NC; CC BY-NC-ND figures must stay uncropped and unaltered) and keep the citation and license link in each caption. |
| Scroll animation | `assets/motion.js` and `assets/motion.css` (GSAP). The page works without them, and visitors who ask for reduced motion get none. |

## Interactive research figures

Each research card hosts one self-contained canvas figure in `assets/fx/`:

| File | Figure |
|---|---|
| `print3d.js` | 3D printing in three.js: a gantry lays a wall bead by bead; too fast and the bottom layers squash and the wall collapses (illustrative buildability model). `print.js` is its 2D fallback. |
| `moon3d.js` | The Moon in three.js from NASA imagery (textures in `assets/fx/moon/`), draggable, with an illustrative habitat dome printing itself near the south pole and a "Fly to the habitat" close-up. `moon.js` is its 2D fallback when WebGL2 or three.js is unavailable. |
| `heal3d.js` | Smart composites in three.js, two modes. Heal: crack the block, water seeps in, superabsorbent polymer swells and healing products seal it. Heat: copper electrodes warm a conductive block, shown as an infrared colour map. `heal.js` is its 2D fallback. |
| `fragility3d.js` | AI for seismic performance in three.js: a city block recoloured instantly by predicted damage state as intensity changes, with fragility curves (illustrative model). `fragility.js` is its 2D fallback. |
| `shake3d.js` | A containment structure and a 3-storey frame under a synthetic earthquake, in three.js (a 3-DOF shear building integrated with Newmark's method). `shake.js` is its 2D fallback. The lab does not run shake-table tests, so this is drawn as a simulation. |
| `wave3d.js` | Ultrasonic crack detection in three.js: a GPU wave-equation solver on a cut concrete slab with aggregate scattering, a draggable crack and a live receiver trace. `wave.js` is its 2D fallback. |

### Pre-rendered videos (what visitors see first)

Every card (and the hero) opens on a video rendered offline from its own three.js scene, so the page shows the photoreal render straight away and plays smoothly on any laptop or phone (video is decoded by the graphics chip). The poster image is the video's first frame. The live three.js scene is only built when someone rests the mouse on a card (warm-up) and starts when they click, tap, drag or move a slider; it fades in over the video, starting at the moment the video was showing where the figure allows. The 2D fallback files (`print.js`, `moon.js`, ...) are no longer loaded.

- Player and wake-up logic: `assets/fx/fx-video.js`. Markup: each `.fx` card has a `<picture class="fx-poster">` and a `<video class="fx-video">`, with sources per aspect (16:10 on laptops up to 960 px tall, 4:3 elsewhere, a smaller 4:3 file on phones).
- Videos and posters: `assets/video/`.
- To re-render a figure after changing its scene (needs the preview server on port 4173, Google Chrome and ffmpeg):

  ```
  node tools/capture/capture.mjs --url "http://127.0.0.1:4173/tools/capture/stage.html?fx=print&mod=assets/fx/print3d-pr.js" --w 640 --h 400 --dsf 2 --frames auto --before "__capBegin()" --out /tmp/frames/print-16x10
  node tools/capture/encode.mjs --frames /tmp/frames/print-16x10 --out assets/video/print-16x10 --size 1280x800 --crossfade 1
  ```
  (and `--w 640 --h 480` → `--size 1280x960 --small 800x600` for the 4:3 files). Each module's capture mode (`window.__FX_CAPTURE`) says how long its loop is and whether it needs `--crossfade`. Then bump the `?v=` on that figure's files in `index.html`.
- `tools/capture/wake-test.mjs --fx print` checks a card on the real page: the video plays, a click brings in the live scene, and how long it took.

A figure mounts on any `<div class="fx" data-fx="name">`. Each live 3D figure creates its WebGL context only when woken and releases it when its card is more than about two screens away (the video shows again), so phones never run too many at once. `fx-lab.html` shows all six on one page for testing (`fx-lab.html?only=moon` shows one). Numbers inside the figures are illustrative, not measured data.

## After editing CSS or JS

Browsers cache files, so bump the `?v=` number on the changed file's `<link>` or `<script>` in `index.html` (for example `?v=2` to `?v=3`) before pushing.

## Giving students access

Repository Settings → Collaborators → Add people: each student can then edit and push. For a longer-lived setup, create a GitHub organization for the lab and transfer this repository to it (Settings → Transfer ownership); the site address changes to the organization's.

## Notes

- Facts were checked against the lab site, Google Scholar, Crossref and UNIST news in December 2026. Citation counts drift: refresh them now and then.
- Photos come from the lab's own site, used with the students' approval. The portraits of Jun Kim and Chanyoung Kim were sharpened with ChatGPT image restoration (originals are in the first commit).
- `tools/moon/` holds the scripts that built the Moon textures; the site doesn't load them.
- Photoreal scenes (hero and the print, heal, fragility, shake and wave figures: the `*-pr.js` files, loaded by index.html in place of the earlier versions, which stay in the repo) use CC0 textures and HDRIs from ambientCG and Poly Haven, listed in `assets/pr/CREDITS.txt`, plus procedural maps from `tools/gen-pr-textures.py`.
- Heavy 3D setup (shader compiles, texture uploads, environment maps) goes through `assets/fx/fx-sched.js`: one scene at a time, nearest first, in small chunks with a paint between them, so scrolling doesn't stall.
- Credits: Moon imagery from NASA's Scientific Visualization Studio, [CGI Moon Kit](https://svs.gsfc.nasa.gov/4720) (LRO LROC color map, LOLA elevation; public domain). The relief maps in `assets/fx/moon/` were derived from the LOLA elevation data.
