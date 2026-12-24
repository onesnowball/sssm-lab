# SSSM Lab website

The website of Prof. Myoungsu Shin's Sustainable Structural Systems & Materials Lab at UNIST. Plain HTML, CSS and JavaScript: no build step, no dependencies. GitHub Pages serves it straight from the `main` branch.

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
| Hero drawing | the `<svg class="scene">` in `index.html`; the printed dome layers are drawn in `assets/main.js`. |

## Interactive research figures

Each research card hosts one self-contained canvas figure in `assets/fx/`:

| File | Figure |
|---|---|
| `print.js` | 3D printing: print speed versus buildability (too fast and the wall slumps) |
| `moon.js` | The Moon, draggable, with a habitat dome printing itself |
| `heal.js` | Self-healing composite: drag to crack, capsules release healing agent |
| `fragility.js` | Seismic fragility curves linked to a swaying building |
| `shake.js` | Shake table with a containment structure and an RC frame |
| `wave.js` | Ultrasonic crack detection with an oscilloscope trace |

A figure mounts on any `<div class="fx" data-fx="name">`. `fx-lab.html` shows all six on one page for testing (`fx-lab.html?only=moon` shows one). Numbers inside the figures are illustrative, not measured data.

## Giving students access

Repository Settings → Collaborators → Add people: each student can then edit and push. For a longer-lived setup, create a GitHub organization for the lab and transfer this repository to it (Settings → Transfer ownership); the site address changes to the organization's.

## Notes

- Facts were checked against the lab site, Google Scholar, Crossref and UNIST news in December 2026. Citation counts drift: refresh them now and then.
- Photos come from the lab's own site, used with the students' approval.
