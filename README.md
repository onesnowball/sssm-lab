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
| `print.js` | 3D printing: print speed versus buildability (too fast and the wall slumps) |
| `moon3d.js` | The Moon in three.js from NASA imagery (textures in `assets/fx/moon/`), draggable, with an illustrative habitat dome printing itself near the south pole and a "Fly to the habitat" close-up. `moon.js` is its 2D fallback when WebGL2 or three.js is unavailable. |
| `heal.js` | Self-healing composite: drag to crack, capsules release healing agent |
| `fragility.js` | Seismic fragility curves linked to a swaying building |
| `shake3d.js` | A containment structure and a 3-storey frame under a synthetic earthquake, in three.js (a 3-DOF shear building integrated with Newmark's method). `shake.js` is its 2D fallback. The lab does not run shake-table tests, so this is drawn as a simulation. |
| `wave.js` | Ultrasonic crack detection with an oscilloscope trace |

A figure mounts on any `<div class="fx" data-fx="name">`. `fx-lab.html` shows all six on one page for testing (`fx-lab.html?only=moon` shows one). Numbers inside the figures are illustrative, not measured data.

## After editing CSS or JS

Browsers cache files, so bump the `?v=` number on the changed file's `<link>` or `<script>` in `index.html` (for example `?v=2` to `?v=3`) before pushing.

## Giving students access

Repository Settings → Collaborators → Add people: each student can then edit and push. For a longer-lived setup, create a GitHub organization for the lab and transfer this repository to it (Settings → Transfer ownership); the site address changes to the organization's.

## Notes

- Facts were checked against the lab site, Google Scholar, Crossref and UNIST news in December 2026. Citation counts drift: refresh them now and then.
- Photos come from the lab's own site, used with the students' approval. The portraits of Jun Kim and Chanyoung Kim were sharpened with ChatGPT image restoration (originals are in the first commit).
- `tools/moon/` holds the scripts that built the Moon textures; the site doesn't load them.
- Credits: Moon imagery from NASA's Scientific Visualization Studio, [CGI Moon Kit](https://svs.gsfc.nasa.gov/4720) (LRO LROC color map, LOLA elevation; public domain). The relief maps in `assets/fx/moon/` were derived from the LOLA elevation data.
