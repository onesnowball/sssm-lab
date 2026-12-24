/* Procedural workshop environment for image-based lighting (shared by the photoreal figure
   prototypes). A dim industrial hall: concrete floor and walls, rows of fluorescent strips,
   tall daylight windows on the -x side, a roller door, a warm work lamp and a few dark machine
   silhouettes. Rendered once through PMREMGenerator into a prefiltered HDR environment, so
   metal and wet surfaces get believable reflections without downloading an HDRI.

   import { createWorkshopEnvironment } from '../pr/workshop-env.js';
   const env = createWorkshopEnvironment(THREE, renderer);   // a PMREM texture; dispose() it later
   scene.environment = env; scene.background = env; scene.backgroundBlurriness = 0.4;

   The key light that matches it comes from the windows: roughly from (-1, 1.4, 0.6). */

export function createWorkshopEnvironment(THREE, renderer, opt = {}) {
  const sigma = opt.sigma ?? 0.02;
  const room = new THREE.Scene();
  const geos = [], mats = [];
  const mat = (r, g, b, k = 1) => {
    const m = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false });
    m.color.setRGB(r * k, g * k, b * k);
    mats.push(m);
    return m;
  };
  const box = (w, h, d, m, x, y, z, ry = 0) => {
    const g = new THREE.BoxGeometry(w, h, d);
    geos.push(g);
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(x, y, z);
    mesh.rotation.y = ry;
    room.add(mesh);
    return mesh;
  };
  const W = 26, H = 9, D = 20;
  // shell: walls, floor and ceiling (radiance stands in for bounced light)
  {
    const g = new THREE.BoxGeometry(W, H, D);
    geos.push(g);
    const wall = mat(0.085, 0.08, 0.072);
    const floor = mat(0.05, 0.048, 0.045);
    const ceil = mat(0.03, 0.032, 0.036);
    const shell = new THREE.Mesh(g, [wall, wall, ceil, floor, mat(0.07, 0.068, 0.064), wall]);
    shell.material.forEach((m) => { m.side = THREE.BackSide; });
    shell.position.y = H / 2 - 1.2;
    room.add(shell);
  }
  const top = H - 1.25;
  // fluorescent strips in three rows
  const tube = mat(1.0, 1.0, 1.06, 10);
  const housing = mat(0.02, 0.02, 0.022);
  for (let row = -1; row <= 1; row++) {
    for (let i = -2; i <= 2; i++) {
      const x = i * 4.4, z = row * 5.2;
      box(0.42, 0.12, 2.6, housing, x, top - 0.05, z);
      box(0.22, 0.04, 2.4, tube, x, top - 0.13, z);
    }
  }
  // daylight windows on the -x wall, with mullions
  const sky = mat(0.92, 0.97, 1.08, 4.5);
  const frame = mat(0.015, 0.016, 0.018);
  for (let i = -1; i <= 1; i++) {
    const z = i * 5.4;
    box(0.06, 4.2, 3.4, sky, -W / 2 + 0.05, 3.4, z);
    box(0.1, 4.4, 0.12, frame, -W / 2 + 0.1, 3.4, z);
    box(0.1, 0.12, 3.5, frame, -W / 2 + 0.1, 3.4, z);
  }
  // roller door on the back wall, lit from outside along its gaps
  box(6.5, 5.2, 0.08, mat(0.12, 0.12, 0.125), 3.5, 1.4, -D / 2 + 0.06);
  box(6.5, 0.06, 0.04, mat(0.9, 0.95, 1.05, 3), 3.5, -1.15, -D / 2 + 0.12);
  // warm work lamp, far right corner
  box(0.35, 0.25, 0.35, mat(1.0, 0.72, 0.42, 5), W / 2 - 2.2, 2.2, -D / 2 + 2.5);
  // dark machinery and shelving silhouettes
  const dark = mat(0.018, 0.018, 0.02), dark2 = mat(0.035, 0.034, 0.033);
  box(4.0, 2.4, 1.6, dark, W / 2 - 3, 0, 4.5);
  box(1.4, 3.6, 5.0, dark2, W / 2 - 1, 0.6, -2);
  box(2.2, 1.6, 2.2, dark, -6, -0.4, -D / 2 + 2);
  box(5.0, 4.2, 0.9, dark2, -2, 0.9, D / 2 - 0.6);
  box(0.3, 6.5, 0.3, dark, -W / 2 + 4, 2.0, -D / 2 + 4);
  box(0.3, 6.5, 0.3, dark, W / 2 - 6, 2.0, D / 2 - 4);
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(room, sigma, 0.1, 60);
  pm.dispose();
  geos.forEach((g) => g.dispose());
  mats.forEach((m) => m.dispose());
  const tex = rt.texture;
  tex.dispose = () => rt.dispose();      // frees the whole render target
  return tex;
}
