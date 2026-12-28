// housekit dressing (#103): what a stager adds to a furnished room, drawn by the kit once the scene is built, so the 3D
// tour shows what the listing photos show (the photo service used to add it from its camera: photo/blender/stage.py).
//   - a nightstand: its lamp to the back corner away from the bed, books (something small on them) or something
//     small alone at the front corner on the bed's side, now and then a carafe at the other front corner;
//   - a dining table: a napkin beside each plate, now and then a linen runner, on its centre line a candle, a carafe, a
//     vase or a bowl of fruit;
//   - a sofa the house style leaves bare: cushions at both ends against its back, now and then a throw over an arm;
//   - a sideboard: something tall at one end, a jar or a vase, books with something small on them at the other; a
//     living or dining room without low storage gets the style's catalogue sideboard on a free wall, dressed so;
//   - the floor: a plant, a pouf, a basket or a floor vase in a free corner, more of them in a larger room;
//   - a statement room (statements.js, #119): a large print over its sofa, its bed or its sideboard when it has no
//     large picture, a print or a round mirror on its longest bare wall, and a print leaning on a sideboard with nothing on the wall above it;
//   - a bath: a towel over the tub's front rim, a towel over a walk-in shower's glass panel (on a bar on its back wall,
//     clear of its fittings, when the panel is too narrow), now and then a stool with folded towels, a towel on a bar
//     on a free wall (never over a bath or a shower) when the room has neither a towel rail nor a shower's bar; a towel
//     rail the scene hung over a bath or in a shower goes to the nearest free wall of the room (#135).
// The pieces are the house style's catalogue (pickObject: cushions, candles, jars, bowls, vases, plants, poufs,
// baskets) and the kit's own stand-ins for the photo service's made props (books, a carafe, a napkin, a runner, a
// throw, towels, a stool, a towel bar), tagged `made` (and `arg`): the photo service draws its own in their place
// (photo/blender/catalogue.py). A surface, a sofa or a corner the scene dressed itself is left as it is.
// It is one group (kind "dressing"), the house group's last child: the export's node ids of the scene's own pieces stay
// what they were (the listing photos' choices name them). Nothing of the scene is hidden; a nightstand's lamp and a
// towel rail over a bath move.

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { artSize, framedPrint, roomOf, roomsOf, spareArt } from "./decor.js";
import { track } from "./finishes.js";
import { catalogueModel, finish, hash, measureSofa, model, overBar, pickObject, sceneKey, shuffled, towelCloth } from "./furnish.js";
import { polygonArea, wallOpenings } from "./interior.js";
import { coverAlong, pieceType } from "./layout.js";
import { metal } from "./lighting-parts.js";
import { readWalls } from "./quantities.js";
import { statementRooms } from "./statements.js";

const BROWSER = typeof window !== "undefined";
const DEG = Math.PI / 180;

// furnish.js hash (FNV-1a) mixed: its low bits alone follow the parity of the string's odd characters
function roll(s) {
  let h = hash(s);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** One of `list`, the same for the same scene and `salt`. */
const choose = (list, salt) => list[roll(`${sceneKey()}|dress|${salt}`) % list.length];

// ---------------------------------------------------------------- plane geometry

function segDist([x, z], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az, l = dx * dx + dz * dz;
  const t = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
  return { d: Math.hypot(x - ax - t * dx, z - az - t * dz), q: [ax + t * dx, az + t * dz] };
}

function inside([x, z], poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

// a circle at p of radius r against a plan rectangle [x0, z0, x1, z1]
const hits = ([x, z], r, [x0, z0, x1, z1]) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1)) < r;

/**
 * Free floor spots of a room for a piece `r` in radius and `h` tall, best first. A spot stands against a wall (the
 * room's edge r + 3 to r + 25 cm away, a wall of `walls` along it there: an open side of a kitchen-living is no wall),
 * clear of `boxes` (plan rectangles [x0, z0, x1, z1] with heights y0, y1 over the floor) by 3 cm, 0.9 m from the
 * `doors` (spans { a, b }), not before a window lower than the piece (`windows`: spans with their sill y0), 25 cm from
 * what is `taken` ([x, z, r]); off a corner, 0.6 m in front of it stays free. Corners first, then far from the doors.
 */
export function floorSpots({ polygon, walls = [], boxes = [], doors = [], windows = [], taken = [], r, h, step = 0.1 }) {
  const edges = polygon.map((p, i) => [p, polygon[(i + 1) % polygon.length]]);
  const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
  const near = (rect, pad) => rect[2] > Math.min(...xs) - pad && rect[0] < Math.max(...xs) + pad && rect[3] > Math.min(...zs) - pad && rect[1] < Math.max(...zs) + pad;
  const here = boxes.filter((b) => b.y1 > 0.04 && near(b.rect, 0.1));
  const low = here.filter((b) => b.y0 < h), ahead = here.filter((b) => b.y0 < 1.0);
  walls = walls.filter((w) => near([Math.min(w.a[0], w.b[0]), Math.min(w.a[1], w.b[1]), Math.max(w.a[0], w.b[0]), Math.max(w.a[1], w.b[1])], w.t + 0.2));
  const out = [];
  for (let x = Math.min(...xs) + step / 2; x < Math.max(...xs); x += step) {
    for (let z = Math.min(...zs) + step / 2; z < Math.max(...zs); z += step) {
      const p = [x, z];
      if (!inside(p, polygon)) continue;
      let dmin = Infinity;
      const along = [];
      for (const [a, b] of edges) {
        const { d, q } = segDist(p, a, b);
        dmin = Math.min(dmin, d);
        if (d <= r + 0.25 && walls.some((w) => segDist(q, w.a, w.b).d <= w.t + 0.12)) along.push({ a, b, q });
      }
      if (dmin < r + 0.03 || !along.length) continue;
      const dirs = along.map(({ a, b }) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; });
      const corner = dirs.some((u) => dirs.some((v) => Math.abs(u[0] * v[1] - u[1] * v[0]) > 0.7));
      if (low.some((bx) => hits(p, r + 0.03, bx.rect))) continue;
      const fromDoor = Math.min(6, ...doors.map((dr) => segDist(p, dr.a, dr.b).d));
      if (fromDoor < 0.9 + r) continue;
      if (windows.some((w) => w.y0 < h + 0.05 && segDist(p, w.a, w.b).d < r + 0.3)) continue;
      if (taken.some(([tx, tz, tr]) => Math.hypot(x - tx, z - tz) < r + tr + 0.25)) continue;
      if (!corner) {
        const { q } = along[0], l = Math.hypot(x - q[0], z - q[1]) || 1, n = [(x - q[0]) / l, (z - q[1]) / l];
        if ([0.1, 0.3, 0.5, 0.6].some((k) => ahead.some((bx) => hits([x + n[0] * (r + k), z + n[1] * (r + k)], 0.001, bx.rect)))) continue;
      }
      out.push({ x, z, corner, score: (corner ? 10 : 0) + fromDoor });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.x - b.x || a.z - b.z);
}

const WALKER = 0.25; // walk.js: the walker's radius
const CELL = 0.05;

// a room's floor as the walk reads it (walk.js reach): the 5 cm cells WALKER from its edges and from what stands 0.2 to
// 1.9 m over the floor in `boxes`
function walkFloor(polygon, boxes) {
  const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
  const x0 = Math.min(...xs), z0 = Math.min(...zs);
  const nx = Math.ceil((Math.max(...xs) - x0) / CELL), nz = Math.ceil((Math.max(...zs) - z0) / CELL);
  const edges = polygon.map((p, i) => [p, polygon[(i + 1) % polygon.length]]);
  const solid = boxes.filter((b) => b.y0 < 1.9 && b.y1 > 0.2).map((b) => b.rect);
  const ok = new Uint8Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const p = [x0 + (i + 0.5) * CELL, z0 + (j + 0.5) * CELL];
      ok[j * nx + i] = inside(p, polygon) && edges.every(([a, b]) => segDist(p, a, b).d >= WALKER) && !solid.some((r) => hits(p, WALKER, r)) ? 1 : 0;
    }
  }
  return { ok, nx, nz, x0, z0 };
}

// the floor `f` with a piece `r` in radius standing at (x, z)
function closed(f, x, z, r) {
  const ok = f.ok.slice(), d = r + WALKER;
  const i0 = Math.max(0, Math.floor((x - d - f.x0) / CELL)), i1 = Math.min(f.nx - 1, Math.floor((x + d - f.x0) / CELL));
  const j0 = Math.max(0, Math.floor((z - d - f.z0) / CELL)), j1 = Math.min(f.nz - 1, Math.floor((z + d - f.z0) / CELL));
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) if (Math.hypot(f.x0 + (i + 0.5) * CELL - x, f.z0 + (j + 0.5) * CELL - z) < d) ok[j * f.nx + i] = 0;
  }
  return { ...f, ok };
}

// the areas one can walk to on floor `f`: its connected cells, a patch under 0.2 m² is none (walk.js reach)
function walkAreas({ ok, nx, nz }) {
  const seen = new Uint8Array(nx * nz);
  let n = 0;
  for (let k0 = 0; k0 < nx * nz; k0++) {
    if (!ok[k0] || seen[k0]) continue;
    const stack = [k0];
    let cells = 0;
    seen[k0] = 1;
    while (stack.length) {
      const k = stack.pop(), i = k % nx;
      cells++;
      for (const m of [i + 1 < nx ? k + 1 : -1, i > 0 ? k - 1 : -1, k + nx, k - nx]) {
        if (m >= 0 && m < nx * nz && ok[m] && !seen[m]) {
          seen[m] = 1;
          stack.push(m);
        }
      }
    }
    if (cells * CELL * CELL >= 0.2) n++;
  }
  return n;
}

// ---------------------------------------------------------------- reading the scene

const STRUCTURE = new Set(["wall", "perimeter", "slab", "roof", "roomFloor", "ceiling", "partition", "interiorDoor", "door", "window",
  "skirting", "windowSills", "curtainRails", "cornice", "wallTiles", "featureWall", "terrain", "dressing", "floorPlan"]);

function kindOf(o) {
  for (let a = o; a; a = a.parent) if (a.userData?.kind) return a.userData.kind;
  return null;
}

/** A frame at world point (x, y, z) turned by `yaw` about the vertical: plan points to and from its (u, v). */
function frameAt(x, y, z, yaw) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const f = { x, y, z, yaw, c, s };
  f.world = (u, v) => [f.x + u * c + v * s, f.z - u * s + v * c];
  f.local = (px, pz) => { const dx = px - f.x, dz = pz - f.z; return [dx * c - dz * s, dx * s + dz * c]; };
  return f;
}

/** A piece's frame (its place and turn about the vertical) and its box in that frame. */
function frameOf(o) {
  const p = o.getWorldPosition(new THREE.Vector3());
  return frameAt(p.x, p.y, p.z, new THREE.Euler().setFromQuaternion(o.getWorldQuaternion(new THREE.Quaternion()), "YXZ").y);
}

function localBox(o, f) {
  const box = new THREE.Box3(), part = new THREE.Box3();
  const inv = new THREE.Matrix4().makeRotationY(-f.yaw).multiply(new THREE.Matrix4().makeTranslation(-f.x, -f.y, -f.z));
  o.traverse((m) => {
    if (!m.isMesh || !m.geometry?.attributes?.position) return;
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    box.union(part.copy(m.geometry.boundingBox).applyMatrix4(inv.clone().multiply(m.matrixWorld)));
  });
  return box;
}

function meshesOf(o) {
  const out = [];
  o.traverse((m) => { if (m.isMesh && m.geometry?.attributes?.position) out.push(m); });
  return out;
}

const _ray = new THREE.Raycaster();
const DOWN = new THREE.Vector3(0, -1, 0);
/** The height (world) of what a ray down at plan point [x, z] meets first among `meshes`, null for nothing. */
function heightAt(meshes, [x, z], from) {
  _ray.set(new THREE.Vector3(x, from, z), DOWN);
  return _ray.intersectObjects(meshes, false)[0]?.point.y ?? null;
}

const SOFT = /cushion|pillow|throw|plaid|blanket/i;

function readScene(root) {
  root.updateMatrixWorld(true);
  const plans = roomsOf(root);
  const storeys = plans.map((plan) => {
    const y = plan.localToWorld(new THREE.Vector3(0, plan.userData.y ?? 0, 0)).y;
    const at = ([x, z]) => { const v = plan.localToWorld(new THREE.Vector3(x, plan.userData.y ?? 0, z)); return [v.x, v.z]; };
    const rooms = (plan.userData.rooms ?? []).map((r) => ({ room: r, poly: r.polygon.map(at), y, plan }));
    const walls = (plan.userData.partitions ?? []).map((p) => ({ a: at(p.from), b: at(p.to), t: p.thickness ?? 0.1, inner: true }));
    return { plan, y, height: plan.userData.height ?? 2.5, rooms, walls, doors: [], windows: [] };
  });
  const storeyAt = (y) => storeys.find((s) => y > s.y - 0.3 && y < s.y + s.height - 0.2);
  const pieces = [], loose = [], dressed = new Set(), soft = [], stairs = [], inStair = new Set(), floors = [];
  root.traverse((o) => {
    const u = o.userData ?? {};
    if (STAIR.test(String(o.name ?? "")) && !inStair.has(o.parent)) {
      const box = new THREE.Box3().setFromObject(o);
      // a group named after its stairs can hold the whole house: the flights named inside it count, not the group
      if (!box.isEmpty() && (box.max.x - box.min.x) * (box.max.z - box.min.z) <= STAIR_AREA) {
        stairs.push(box);
        inStair.add(o);
      }
    } else if (inStair.has(o.parent)) inStair.add(o);
    if (u.kind === "sofaDressing" && u.sofa) dressed.add(u.sofa);
    if (u.kind === "furniture") {
      for (let a = o.parent; a; a = a.parent) if (a.userData?.kind === "furniture") return;
      const name = String(u.name ?? o.name ?? "");
      const box = new THREE.Box3().setFromObject(o);
      if (box.isEmpty()) return;
      const f = frameOf(o), lb = localBox(o, f);
      pieces.push({ o, u, name, type: pieceType(name), box, f, w: lb.max.x - lb.min.x, d: lb.max.z - lb.min.z, lb,
        storey: storeyAt(box.min.y + 0.05), room: roomOf(plans, o) });
      if (SOFT.test(name)) soft.push(o);
      return;
    }
    if (SOFT.test(String(u.name ?? o.name ?? ""))) soft.push(o);
    if (o.isMesh && kindOf(o) === "roomFloor") floors.push(o);
    if (o.isMesh && !STRUCTURE.has(kindOf(o)) && kindOf(o) !== "furniture" && kindOf(o) !== "sofaDressing") loose.push(o);
  });
  for (const w of readWalls(root)) {
    for (const s of storeys) if (w.y < s.y + 0.5 && w.y + w.height > s.y + 1.0) s.walls.push({ a: w.from, b: w.to, t: w.thickness });
  }
  // what a builder modelled without a kind (an open stair's treads, a fireplace): obstacles on the floor
  const obstacles = pieces.filter((p) => !p.u.hang && !p.u.flat && p.type !== "rug" && p.type !== "lamp" || p.u.fixture && !p.u.hang)
    .map((p) => ({ box: p.box }));
  for (const m of loose) {
    const box = new THREE.Box3().setFromObject(m);
    if (box.isEmpty() || (box.max.x - box.min.x) * (box.max.z - box.min.z) > 4) continue;
    obstacles.push({ box });
  }
  for (const op of wallOpenings(root)) {
    // a partition's opening counts from its plan's own floor height (wallOpenings), a unit's from the world
    const s = op.inner ? storeys.find((st) => Math.abs(op.a.y - st.y) < 0.05) : storeyAt(op.a.y + 0.05);
    if (!s) continue;
    const base = op.inner ? s.plan.userData.y ?? 0 : s.y;
    const span = { a: [op.a.x, op.a.z], b: [op.b.x, op.b.z], y0: op.y0 - base, y1: op.y1 - base };
    (span.y0 < 0.3 && span.y1 - span.y0 > 1.6 ? s.doors : s.windows).push(span);
  }
  return { plans, storeys, pieces, obstacles, dressed, soft, stairs, floors };
}

/** The plan rectangles of the obstacles on storey `s`, with their heights over its floor (what the pass adds, too). */
function boxesOn(ctx, s) {
  if (!ctx.boxes.has(s)) {
    ctx.boxes.set(s, ctx.scene.obstacles.filter((o) => o.box.min.y < s.y + s.height - 0.2 && o.box.max.y > s.y)
      .map((o) => ({ rect: [o.box.min.x, o.box.min.z, o.box.max.x, o.box.max.z], y0: o.box.min.y - s.y, y1: o.box.max.y - s.y })));
  }
  return ctx.boxes.get(s);
}

// ---------------------------------------------------------------- the kit's stand-ins for the photo's made props

const _mats = new Map();
const mat = (key, make) => (_mats.has(key) ? _mats.get(key) : (_mats.set(key, make()), _mats.get(key)));
const linear = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace);
const plain = (name, color, roughness = 0.8, extra = {}) =>
  mat(name, () => new THREE.MeshStandardMaterial({ name, color: Array.isArray(color) ? linear(...color) : color, roughness, ...extra }));
const doubleSided = (m) => mat(`2s:${m.uuid}`, () => { const c = m.clone(); c.side = THREE.DoubleSide; return c; });
// the photo service's made props' colours (photo/blender/made/bathset.py), linear
const COVERS = [[0.30, 0.34, 0.27], [0.55, 0.47, 0.37], [0.74, 0.71, 0.64], [0.09, 0.09, 0.09], [0.45, 0.26, 0.19], [0.10, 0.13, 0.18]];
const TOWEL = [0.85, 0.84, 0.81], SAND = [0.62, 0.55, 0.46];
// the napkin's fold across (x, y): the lower layer, a round fold, the upper layer (made/bathset.py napkin)
const NAPKIN = [[-0.062, 0.0012], [-0.02, 0.0012], [0.03, 0.0012], [0.056, 0.0012],
  ...[-60, -20, 20, 60].map((a) => [0.056 + 0.0038 * Math.cos(a * DEG), 0.005 + 0.0038 * Math.sin(a * DEG)]),
  [0.056, 0.0088], [0.02, 0.009], [-0.03, 0.0088], [-0.055, 0.0084]];
const NAPKIN_LINEN = "#c4b49c";

function mesh(g, geo, material, [x, y, z] = [0, 0, 0]) {
  const m = new THREE.Mesh(geo, material);
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = true;
  g.add(m);
  return m;
}
const slab = (g, [w, h, d], [x, y, z], material) => mesh(g, new THREE.BoxGeometry(w, h, d), material, [x, y + h / 2, z]);
const lathe = (g, profile, material, at) => mesh(g, new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 32), material, at);

/** A cloth band `width` wide (along z) following `profile` ([x, y] points, across), both faces drawn, `wobble` its ripple. */
function band(g, profile, width, material, wobble = 0.003, rows = 8) {
  const pos = [], idx = [], n = profile.length;
  for (let j = 0; j <= rows; j++) {
    const z = -width / 2 + (width * j) / rows;
    for (const [x, y] of profile) pos.push(x, y + wobble * Math.sin(x * 23 + z * 17), z);
  }
  for (let j = 0; j < rows; j++) for (let i = 0; i < n - 1; i++) {
    const a = j * n + i, b = a + n;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return mesh(g, geo, doubleSided(material));
}

// a sharp corner of a cloth's path rounded off
function rounded(points, k = 0.25) {
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [p, q, r] = [points[i - 1], points[i], points[i + 1]];
    out.push([q[0] + (p[0] - q[0]) * k, q[1] + (p[1] - q[1]) * k], [q[0] + (r[0] - q[0]) * k, q[1] + (r[1] - q[1]) * k]);
  }
  out.push(points.at(-1));
  return out;
}

const MADE = {
  // three cloth-bound books, largest at the bottom; `arg` the covers ("i-j-k", COVERS)
  books(g, arg) {
    const covers = String(arg).split("-").map(Number);
    let y = 0;
    [[0.26, 0.19, 0.034], [0.235, 0.165, 0.026], [0.21, 0.145, 0.021]].forEach(([w, d, h], k) => {
      const turn = ((roll(`${arg}|${k}`) % 18) - 9) * DEG;
      const b = new THREE.Group();
      b.rotation.y = turn;
      b.position.y = y;
      slab(b, [w, h, d], [0, 0, 0], plain(`cover-${covers[k]}`, COVERS[covers[k]] ?? COVERS[0], 0.8));
      slab(b, [w - 0.005, h - 0.0056, d + 0.001], [0.0025, 0.0028, 0], plain("pages", [0.80, 0.77, 0.70], 0.85));
      g.add(b);
      y += h;
    });
    return { h: y, r: 0.15 };
  },
  carafe(g, _arg, tumbler = true) {
    const glass = finish.glass();
    lathe(g, [[0, 0], [0.040, 0], [0.044, 0.004], [0.046, 0.10], [0.041, 0.155], [0.027, 0.19], [0.024, 0.222], [0.0255, 0.228]], glass);
    lathe(g, [[0, 0.0045], [0.0395, 0.0045], [0.041, 0.12], [0, 0.12]], plain("water", [0.9, 0.95, 0.97], 0.05, { transparent: true, opacity: 0.35 }));
    if (tumbler) lathe(g, [[0, 0], [0.031, 0], [0.033, 0.004], [0.035, 0.088]], glass, [0.088, 0, -0.018]);
    return { h: 0.228, r: tumbler ? 0.13 : 0.05 };
  },
  carafe1: (g) => MADE.carafe(g, null, false),
  candles(g) {
    lathe(g, [[0, 0], [0.115, 0], [0.12, 0.004], [0.12, 0.013], [0.113, 0.014], [0, 0.006]], plain("stone", [0.70, 0.66, 0.60], 0.7));
    for (const [x, y, r, h] of [[-0.045, 0.02, 0.036, 0.16], [0.04, 0.035, 0.036, 0.11], [0.012, -0.055, 0.03, 0.075]]) {
      mesh(g, new THREE.CylinderGeometry(r, r, h, 24).translate(0, h / 2, 0), plain("wax", [0.90, 0.87, 0.80], 0.45), [x, 0.006, -y]);
    }
    return { h: 0.17, r: 0.12 };
  },
  // a flax linen napkin folded in half lengthwise, 0.22 m long along z: the fold round on +x, the top layer a little short
  napkin(g) {
    band(g, NAPKIN, 0.22, finish.linen(NAPKIN_LINEN), 0.0008, 12);
    return { h: 0.01, r: 0.12 };
  },
  // a linen runner `arg` = "width-length" (cm) along z
  runner(g, arg) {
    const [w, l] = String(arg).split("-").map((v) => Number(v) / 100);
    slab(g, [w, 0.002, l], [0, 0, 0], finish.linen("#807060")); // flax, the photo's RUNNER (style.py)
    return { h: 0.002, r: Math.max(w, l) / 2 };
  },
  // a wool throw over a sofa's arm (the photo's sofathrow frame: the arm's inner face at x = 0, the arm on +x, the
  // floor at y = 0, z = 0 the seat's middle); `arg` "arm width-arm height-seat height" (cm), `side` -1 mirrors it
  sofathrow(g, arg, side = 1) {
    const [aw, ah, sh] = String(arg).split("-").map((v) => Number(v) / 100);
    const seat = Math.max(0.05, Math.min(0.4, 1.25 - 0.4 - aw - (ah - sh)));
    const path = rounded([[-seat, sh + 0.012], [-0.02, sh + 0.012], [0.008, ah - 0.03], [aw / 2, ah + 0.014], [aw + 0.014, ah - 0.04],
      [aw + 0.02, ah - 0.4]]);
    band(g, path.map(([x, y]) => [side * x, y]), 0.45, finish.wool("#c4bfb7"));
    return { h: ah, r: 0.4 };
  },
  // a bath towel folded in three over a tub's rim `arg` m wide (the rim's top centre at the origin, along x; the room
  // on +z), more of it outside
  drape(g, arg) {
    const rim = Number(arg) || 0.1;
    const path = overBar(0.0075, 0.3, 0.2, { flat: rim, spread: [0.04, 0.008] });
    mesh(g, towelCloth(path, 0.3, { thickness: 0.01, seed: 3 }), finish.towel("#ece8e0"));
    return { h: 0.01, r: 0.3 };
  },
  // a round oak stool 0.45 m high, three folded towels on it
  stooltowels(g) {
    const oak = finish.oak();
    mesh(g, new THREE.CylinderGeometry(0.17, 0.165, 0.032, 32).translate(0, 0.434, 0), oak);
    for (let k = 0; k < 3; k++) {
      const a = (90 + 120 * k) * DEG, foot = new THREE.Vector3(Math.cos(a) * 0.19, 0, -Math.sin(a) * 0.19);
      const head = new THREE.Vector3(Math.cos(a) * 0.105, 0.42, -Math.sin(a) * 0.105);
      const axis = head.clone().sub(foot);
      const leg = mesh(g, new THREE.CylinderGeometry(0.017, 0.013, axis.length(), 12), oak);
      leg.position.copy(foot.clone().add(head).multiplyScalar(0.5));
      leg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis.normalize());
    }
    let y = 0.45;
    for (const [w, d, h, c] of [[0.285, 0.228, 0.05, TOWEL], [0.285, 0.228, 0.05, TOWEL], [0.257, 0.2, 0.042, SAND]]) {
      mesh(g, new RoundedBoxGeometry(w, h, d, 3, 0.016).translate(0, h / 2, 0), finish.towel(`#${linear(...c).getHexString()}`), [0, y, 0]);
      y += h - 0.004;
    }
    return { h: y, r: 0.2 };
  },
  // a black towel bar on two stand-offs, a towel folded in three over it (the bar's centre at the origin, along x; the
  // wall at z = -0.075, the room on +z)
  rail(g) {
    const black = plain("bar-black", [0.02, 0.02, 0.02], 0.45);
    mesh(g, new THREE.CylinderGeometry(0.011, 0.011, 0.6, 16).rotateZ(Math.PI / 2), black);
    for (const x of [-0.27, 0.27]) mesh(g, new THREE.CylinderGeometry(0.008, 0.008, 0.075, 12).rotateX(Math.PI / 2), black, [x, 0, -0.0375]);
    const path = overBar(0.011 + 0.0015 + 0.0055 * 1.55, 0.42, 0.36);
    mesh(g, towelCloth(path, 0.45, { thickness: 0.011, seed: 5 }), finish.towel(`#${linear(...SAND).getHexString()}`));
    return { h: 0.02, r: 0.3 };
  },
};

// ---------------------------------------------------------------- holders

/** A holder of the dressing at world point `at`, turned by `yaw`: its userData says what it is. */
function holder(ctx, what, room, at, yaw, extra = {}) {
  const g = new THREE.Group();
  g.position.copy(ctx.toGroup(at));
  g.rotation.y = yaw - ctx.yaw0;
  g.userData = { kind: "dressing", dressing: what, ...(room ? { room: room.name } : {}), ...extra };
  ctx.group.add(g);
  ctx.count++;
  return g;
}

/** A made prop (MADE) at `at`, turned by `yaw`: the photo service draws its own (`made`, `arg`) in its place. */
function made(ctx, what, room, at, yaw, arg = null, side = 1) {
  const g = holder(ctx, what, room, at, yaw, { made: what, ...(arg != null ? { arg: String(arg) } : {}), ...(side !== 1 ? { side } : {}) });
  const size = MADE[what](g, arg, side);
  return { g, ...size };
}

/** A role's piece of the catalogue, scaled by `k(size)` (its [width, depth, height]); null when the role has none. */
function catalogue(ctx, role, room, at, yaw, { want = {}, k = () => 1, tilt = 0, fit } = {}) {
  let o = null;
  for (let i = 0; i < 3 && !o; i++) {
    const p = pickObject(role, { ...want, room: room?.name }).piece;
    if (!fit || fit(p.size)) o = p;
  }
  if (!o) return null;
  const s = k(o.size);
  const g = holder(ctx, role, room, at, yaw, { model: o.id });
  if (tilt) g.rotation.set(tilt, g.rotation.y, 0, "YXZ");
  if (BROWSER) {
    track(catalogueModel(o).then((m) => {
      if (!m) return;
      m[0].scale.setScalar(s);
      g.add(m[0]);
    }));
  }
  return { g, w: o.size[0] * s, d: o.size[1] * s, h: o.size[2] * s, r: Math.max(o.size[0], o.size[1]) * s / 2 };
}

/** A role drawn by model() (a potted plant, a vase holding stems), as a holder's content: no piece of its own. */
function modelled(ctx, role, room, at, yaw, opts) {
  const g = holder(ctx, role, room, at, yaw);
  if (BROWSER) {
    track(model(role, { ...opts, room: room?.name }).then((p) => {
      // not a piece of furniture of the scene's (the layout audit, the walk's plan): what draws it stays tagged
      const { model: id, catalogue: cid } = p.userData;
      p.userData = { ...(id ? { model: id } : {}), ...(cid ? { catalogue: cid } : {}) };
      p.traverse((c) => { if (c.userData.kind === "furniture") delete c.userData.kind; }); // its vase's stems
      g.add(p);
    }));
  }
  return { g, h: opts.height ?? 0.3 };
}

// something small standing at `at` (world), at most `r` in radius: a little plant, a vase (with stems now and then), a
// candle or a jar, by the room (the photo service's small_on)
function small(ctx, room, at, r, salt) {
  const what = choose(["pot", "vase", "candle", "jar", "vase+stems"], `${room?.name}|small|${salt}`);
  const yaw = ((roll(`${salt}|turn`) % 60) - 30) * DEG;
  const fits = (h) => (s) => Math.max(s[0], s[1]) <= 2 * r * 1.6 && s[2] <= h * 1.6;
  const scaled = (h) => (s) => Math.min(1, (2 * r) / Math.max(s[0], s[1]), h / s[2]);
  if (what === "pot") return modelled(ctx, "pot-plant", room, at, yaw, { height: 0.26 });
  if (what === "vase+stems") return modelled(ctx, "vase", room, at, yaw, { height: 0.17, stems: true });
  if (what === "vase") return catalogue(ctx, "vase", room, at, yaw, { want: { height: 0.2 }, k: scaled(0.24), fit: fits(0.24) });
  return catalogue(ctx, what, room, at, yaw, { k: scaled(0.3), fit: fits(0.3) });
}

// ---------------------------------------------------------------- surfaces

/** The pieces standing on a top at height `top` (world) of piece `p`, each with its box in `p`'s frame. */
function onTop(ctx, p, top) {
  const out = [];
  for (const q of ctx.scene.pieces) {
    if (q === p || q.box.min.y < top - 0.06 || q.box.min.y > top + 0.08) continue;
    const c = q.box.getCenter(new THREE.Vector3()), [u, v] = p.f.local(c.x, c.z);
    if (u < p.lb.min.x - 0.02 || u > p.lb.max.x + 0.02 || v < p.lb.min.z - 0.02 || v > p.lb.max.z + 0.02) continue;
    const corners = [[q.box.min.x, q.box.min.z], [q.box.max.x, q.box.min.z], [q.box.max.x, q.box.max.z], [q.box.min.x, q.box.max.z]]
      .map(([x, z]) => p.f.local(x, z));
    const us = corners.map((k) => k[0]), vs = corners.map((k) => k[1]);
    out.push({ q, rect: [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)] });
  }
  return out;
}

// a top's height: the median of rays down at a few points of the piece's own meshes, within the piece's box
function topOf(p, pts) {
  const meshes = meshesOf(p.o), from = p.box.max.y + 0.2;
  const ys = pts.map(([u, v]) => heightAt(meshes, p.f.world(u, v), from)).filter((y) => y != null).sort((a, b) => a - b);
  return ys.length ? ys[Math.floor(ys.length / 2)] : null;
}

const free = (items, [u, v], r) => !items.some((i) => hits([u, v], r, i.rect));

// ---------------------------------------------------------------- the rules

function nightstands(ctx) {
  let n = 0;
  for (const p of ctx.scene.pieces) {
    if (p.type !== "nightstand" || !p.room) continue;
    const { w, d } = p, cu = (p.lb.min.x + p.lb.max.x) / 2, cv = (p.lb.min.z + p.lb.max.z) / 2;
    const top = topOf(p, [[cu, cv], [cu - w / 4, cv], [cu + w / 4, cv]]);
    if (top == null || top - p.box.min.y < 0.3) continue;
    const items = onTop(ctx, p, top), lamps = items.filter((i) => i.q.u.fixture);
    if (items.length > lamps.length) continue; // the scene dressed it
    const beds = ctx.scene.pieces.filter((b) => b.type === "bed" && b.room === p.room);
    const bed = beds.sort((a, b) => Math.hypot(a.f.x - p.f.x, a.f.z - p.f.z) - Math.hypot(b.f.x - p.f.x, b.f.z - p.f.z))[0];
    const s = bed ? Math.sign(p.f.local(bed.f.x, bed.f.z)[0]) || 1 : 1;
    const taken = [];
    // its base 8 cm from the edges (the photo's rule): what the shade overhangs stays usable below it
    for (const l of lamps) {
      const lr = Math.min(0.08, w / 2, d / 2);
      const [u, v] = [cu - s * (w / 2 - lr), cv - (d / 2 - lr)];
      const [x, z] = p.f.world(u, v), lo = l.q.o;
      const at = lo.getWorldPosition(new THREE.Vector3());
      at.x = x;
      at.z = z;
      lo.position.copy(lo.parent.worldToLocal(at));
      lo.updateMatrixWorld(true);
      taken.push({ rect: [u - lr, v - lr, u + lr, v + lr] });
    }
    const slot = `${p.room.name}|${n}`;
    const scale = Math.min(1, (w * 0.62) / 0.26, (d * 0.55) / 0.19);
    const bu = cu + s * (w / 2 - 0.13 * scale - 0.015), bv = cv + (d / 2 - 0.095 * scale - 0.015);
    const how = choose(["books+small", "books", "small"], `${slot}|bedside`);
    if (free(taken, [bu, bv], 0.1 * scale)) {
      const at = (u, v, y) => { const [x, z] = p.f.world(u, v); return new THREE.Vector3(x, y, z); };
      if (how.startsWith("books")) {
        const b = made(ctx, "books", p.room, at(bu, bv, top + 0.001), p.f.yaw - 8 * s * DEG, covers(slot));
        b.g.scale.setScalar(scale);
        if (how === "books+small") small(ctx, p.room, at(bu + 0.02 * s, bv, top + 0.001 + b.h * scale), 0.09, `${slot}|bed`);
      } else small(ctx, p.room, at(bu, bv, top + 0.001), 0.09, `${slot}|bed`);
      const cx = cu - s * (w / 2 - 0.06), cz = cv + (d / 2 - 0.06);
      if (w >= 0.445 && d >= 0.355 && choose([true, false], `${slot}|carafe`) && free(taken, [cx - s * 0.04, cz], 0.07)) {
        made(ctx, "carafe", p.room, at(cx, cz, top + 0.001), p.f.yaw + (s > 0 ? 0 : Math.PI) + 12 * DEG);
      }
    }
    n++;
  }
  return n;
}

// three cover colours of the books, the same for the same place in the scene
function covers(salt) {
  return shuffled([0, 1, 2, 3, 4, 5], hash(`${sceneKey()}|books|${salt}`)).slice(0, 3).join("-");
}

const FRUIT = [["lemon", "#e8c547"], ["food_apple_01", "#a8332b"], ["food_pears_asian_01", "#c9b46a"]];

// a bowl of fruit standing at `at`: the bowl the catalogue's, the fruit stand-ins tagged with the photo's model
function fruitBowl(ctx, room, at, salt) {
  const b = catalogue(ctx, "bowl", room, at, (roll(`${salt}|bowl`) % 90) * DEG, { k: (s) => Math.min(1, 0.36 / Math.max(s[0], s[1])) });
  if (!b) return null;
  const pairs = FRUIT.flatMap((p) => FRUIT.map((q) => [p, q]));
  const [a, c] = choose(pairs, `${salt}|fruit`), r = Math.min(b.w, b.d) * 0.5;
  [[-0.05, 0, a], [0.05, 0.03, c], [0, -0.05, c], [0.02, 0.06, a], [-0.01, 0.01, c]].forEach(([dx, dz, [name, color]], k) => {
    const f = new THREE.Group();
    f.position.set((dx * r) / 0.12, b.h * 0.55 + (k >= 3 ? 0.03 : 0), (dz * r) / 0.12);
    f.rotation.y = -b.g.rotation.y + 70 * k * DEG;
    f.userData = { fruit: name, height: 0.07 };
    mesh(f, new THREE.SphereGeometry(0.035, 16, 12).scale(1, name === "lemon" ? 0.82 : 1, 1), plain(`fruit-${name}`, color, 0.5), [0, 0.035, 0]);
    b.g.add(f);
  });
  return b;
}

const DINING = /dining.?(table|set)|table à manger/i;

function diningTables(ctx) {
  let n = 0;
  for (const p of ctx.scene.pieces) {
    if (!(p.type === "dining" || DINING.test(p.name)) || !p.room) continue;
    const meshes = meshesOf(p.o), from = p.box.max.y + 0.2;
    const cu = (p.lb.min.x + p.lb.max.x) / 2, cv = (p.lb.min.z + p.lb.max.z) / 2;
    const at0 = heightAt(meshes, p.f.world(cu, cv), from);
    if (at0 == null || at0 - p.box.min.y < 0.6 || at0 - p.box.min.y > 0.85) continue;
    // the top's extent, out from its centre along each axis to its edge (a set's chairs are lower)
    const reach = (du, dv) => {
      const level = (t) => { const y = heightAt(meshes, p.f.world(cu + du * t, cv + dv * t), from); return y != null && Math.abs(y - at0) <= 0.02; };
      let k = 0;
      for (let t = 0.05; t < 2 && level(t); t += 0.05) k = t;
      for (let t = k + 0.01; t < k + 0.05 && level(t); t += 0.01) k = t; // to the centimetre: a napkin by a plate near the edge
      return k;
    };
    const hu = Math.min(reach(1, 0), reach(-1, 0)), hv = Math.min(reach(0, 1), reach(0, -1));
    if (hu < 0.3 || hv < 0.3) continue;
    const top = at0, alongZ = hv > hu, L = 2 * Math.max(hu, hv);
    const items = onTop(ctx, p, top), slot = `${p.room.name}|table${n}`;
    const at = (u, v, y) => { const [x, z] = p.f.world(u, v); return new THREE.Vector3(x, y, z); };
    // a napkin by every plate (plates alone read as a table half laid), beside it so the plate shows (#103: napkins
    // over white plates on a white table read as no plates): the diner's left, else the right, else on the plate
    const plates = items.filter((i) => /^plate$/i.test(i.q.name) || i.q.type === "decor" && /plate/i.test(i.q.name));
    const onTable = (u, v) => Math.abs(u - cu) <= hu - 0.02 && Math.abs(v - cv) <= hv - 0.02;
    plates.forEach((i, k) => {
      const c = i.q.box.getCenter(new THREE.Vector3()), [pu, pv] = p.f.local(c.x, c.z);
      const pr = Math.max(i.q.box.max.x - i.q.box.min.x, i.q.box.max.z - i.q.box.min.z) / 2;
      const f = alongZ ? [-Math.sign(pu - cu) || 1, 0] : [0, -Math.sign(pv - cv) || 1]; // the diner faces the centre line
      const others = items.filter((j) => j !== i);
      // as far out as the plate, moved in when its end would be over the table's edge
      const over = Math.max(0, (alongZ ? Math.abs(pu - cu) - hu : Math.abs(pv - cv) - hv) + 0.11 + 0.02);
      const inward = over <= 0.08 ? over : 0;
      const beside = [[f[1], -f[0]], [-f[1], f[0]]]
        .map(([lu, lv]) => [pu + lu * (pr + 0.077) + f[0] * inward, pv + lv * (pr + 0.077) + f[1] * inward]).find(([u, v]) =>
        [-1, 1].every((a) => [-1, 1].every((b) => onTable(u + f[0] * 0.11 * a + f[1] * 0.062 * b, v + f[1] * 0.11 * a + f[0] * 0.062 * b)))
        && [-0.08, 0, 0.08].every((t) => free(others, [u + f[0] * t, v + f[1] * t], 0.065)));
      const [x, z] = beside ? p.f.world(...beside) : [c.x, c.z], y = beside ? top + 0.0005 : i.q.box.max.y + 0.0005;
      made(ctx, "napkin", p.room, new THREE.Vector3(x, y, z), p.f.yaw + Math.atan2(f[0], f[1]) + (((k * 37) % 11) - 5) * DEG);
    });
    let lift = 0;
    if (choose([true, false], `${slot}|runner`)) {
      made(ctx, "runner", p.room, at(cu, cv, top + 0.001), p.f.yaw + (alongZ ? 0 : Math.PI / 2), `30-${Math.round((L - 0.3) * 100)}`);
      lift = 0.002;
    }
    // on the centre line: what is there already counts
    const centre = items.filter((i) => !plates.includes(i) && !/glass|cutlery|fork|knife|spoon|napkin/i.test(i.q.name));
    const want = centre.length === 0 ? 3 : centre.length === 1 ? 1 : 0;
    const axis = alongZ ? [0, 1] : [1, 0];
    const spots = [];
    for (let k = -8; k <= 8; k++) {
      const t = (k * L) / 18, uv = [cu + axis[0] * t, cv + axis[1] * t];
      if (Math.abs(t) <= L / 2 - 0.13 && free(items, uv, 0.125)) spots.push({ t, uv });
    }
    const order = choose([["candle", "carafe", "fruit"], ["candle", "vase", "fruit"], ["vase", "candle", "bowl"], ["carafe", "candle", "vase"]], `${slot}|order`);
    const placed = [];
    [[order[0], 0.125, 0.25, 0.27], [order[1], 0.08, 0.25, 0.27], [order[2], 0.125, 0.05, 0]].slice(0, want).forEach(([what, r, gap, frac], i) => {
      const best = spots.filter((s) => !placed.some((q) => Math.abs(s.t - q.t) < r + q.r + gap))
        .sort((a, b) => Math.abs(Math.abs(a.t) - L * frac) - Math.abs(Math.abs(b.t) - L * frac))[0];
      if (!best) return;
      const p3 = at(best.uv[0], best.uv[1], top + lift + 0.001), salt = `${slot}|${i}`;
      let done = null;
      if (what === "fruit") done = fruitBowl(ctx, p.room, p3, salt);
      else if (what === "carafe") done = made(ctx, "carafe1", p.room, p3, p.f.yaw + 0.4);
      else if (what === "candle") done = catalogue(ctx, "candle", p.room, p3, 20 * DEG, { k: (s) => Math.min(1, 0.3 / Math.max(s[0], s[1]), 0.35 / s[2]) });
      else if (what === "bowl") done = catalogue(ctx, "bowl", p.room, p3, (roll(salt) % 90) * DEG, { k: (s) => Math.min(1, 0.36 / Math.max(s[0], s[1])) });
      else if (choose([true, false], `${salt}|stems`)) done = modelled(ctx, "vase", p.room, p3, 0, { height: 0.24, stems: true });
      else done = catalogue(ctx, "vase", p.room, p3, 0, { want: { height: 0.26 }, k: (s) => Math.min(1, 0.3 / s[2], 0.2 / Math.max(s[0], s[1])) });
      if (done) placed.push({ t: best.t, r });
    });
    n++;
  }
  return n;
}

// the photo service's cushion plans: per end (near, far), [width, inset from the arm, forward from the back, twist°]
const CUSHIONS = [
  [[[0.46, 0.24, 0.0, 6], [0.40, 0.46, 0.07, 14]], [[0.44, 0.28, 0.02, 4]]],
  [[[0.44, 0.24, 0.0, 8]], [[0.46, 0.24, 0.0, 5], [0.38, 0.46, 0.08, 12]]],
  [[[0.46, 0.24, 0.0, 6], [0.40, 0.46, 0.07, 14]], [[0.46, 0.24, 0.0, 5], [0.40, 0.46, 0.07, 14]]],
];
const PILLOW_TILT = 16 * DEG;

function sofas(ctx) {
  let n = 0;
  for (const p of ctx.scene.pieces) {
    if (p.type !== "sofa" || !p.room || p.u.dressed || p.w < 1.2 || ctx.scene.dressed.has(p.o.uuid)) continue;
    const near = p.box.clone().expandByScalar(0.05);
    if (ctx.scene.soft.some((o) => o !== p.o && near.containsPoint(o.getWorldPosition(new THREE.Vector3())))) continue;
    const m = measureSofa(p.o);
    if (!m) continue;
    const slot = `${p.room.name}|sofa${n}`, far = choose([1, -1], `${slot}|far`);
    const world = (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(m.toWorld);
    const plan = choose(CUSHIONS, `${slot}|cushions`);
    for (const [side, row] of [[-far, plan[0]], [far, plan[1]]]) {
      const edge = side > 0 ? m.right : m.left;
      for (const [width, inset, fwd, twist] of row) {
        const x = edge - side * inset, z = m.backZ + 0.09 + fwd;
        if (m.taken(x, m.backZ + 0.12, 0.12)) continue;
        catalogue(ctx, "cushion", p.room, world(x, m.seatAt(x, z) + 0.003, z), p.f.yaw - side * twist * DEG,
          { want: { width }, k: (s) => width / s[0], tilt: -PILLOW_TILT });
      }
    }
    const arm = m.arms[far], sh = m.seatY - m.floorY;
    if (arm && choose([true, true, false], `${slot}|throw`)) {
      const aw = arm.width, ah = arm.top - m.floorY;
      if (aw >= 0.08 && aw <= 0.45 && ah >= sh + 0.08 && ah <= 0.85) {
        const arg = [aw, ah, sh].map((v) => Math.round(v * 100)).join("-");
        made(ctx, "sofathrow", p.room, world(arm.inner, m.floorY, m.mid), p.f.yaw, arg, far);
      }
    }
    n++;
  }
  return n;
}

const SIDEBOARD = /sideboard|buffet|credenza|commode|dresser|console|media|tv/i;

// ---------------------------------------------------------------- statement art (#119)

const LARGE = 0.9; // a picture this long is the room's large one
const EYE = 1.6; // a picture's middle over the floor
const BARE = 1.9;
const PICTURE = /art|painting|print|poster|picture|canvas/i;
const TILT = 5 * DEG;

const storeyOf = (ctx, room) => ctx.scene.storeys.find((s) => s.rooms.some((r) => r.room === room));

// whether a flat piece `w` wide, its foot at plan point `f` (its back to the wall, +z to the room), is clear of what
// hangs or stands there, `ahead` before it too, and has a solid wall behind it from y0 to y1 (world)
function wallClear(ctx, s, f, w, y0, y1, { but = [], ahead = 0.1 } = {}) {
  const probes = steps(-w / 2, w / 2, 0.15).flatMap((u) => [0.02, 0.1, ahead].map((v) => f.world(u, v)));
  const near = [...ctx.scene.pieces.filter((q) => !but.includes(q)), ...ctx.hung].map((q) => q.box)
    .filter((b) => b.min.y < y1 + 0.05 && b.max.y > y0 - 0.05);
  if (near.some((b) => probes.some((p) => hits(p, 0.03, [b.min.x, b.min.z, b.max.x, b.max.z])))) return false;
  if ([...s.doors, ...s.windows].some((o) => o.y1 + s.y > y0 && o.y0 + s.y < y1 && probes.some((p) => segDist(p, o.a, o.b).d < 0.25))) return false;
  ctx.backings ??= backings(ctx.root);
  return backed(ctx.backings, f, new THREE.Box3(new THREE.Vector3(-w / 2, 0, 0), new THREE.Vector3(w / 2, y1 - y0, 0.04)), y0, y1);
}

// a flat piece `g` hung or leant at world point `at`, facing `yaw`
function hang(ctx, what, room, g, [w, h], at, yaw, extra = {}, tilt = 0) {
  const o = holder(ctx, what, room, at, yaw, { footprint: [w, 0.03], height: h, ...extra });
  if (tilt) o.rotation.set(-tilt, o.rotation.y, 0, "YXZ");
  o.add(g);
  const f = frameAt(at.x, at.y, at.z, yaw), ends = [-w / 2, w / 2].map((u) => f.world(u, 0));
  ctx.hung.push({ box: new THREE.Box3(new THREE.Vector3(Math.min(...ends.map((q) => q[0])), at.y, Math.min(...ends.map((q) => q[1]))),
    new THREE.Vector3(Math.max(...ends.map((q) => q[0])), at.y + h, Math.max(...ends.map((q) => q[1])))) });
  return o;
}
const hangPrint = (ctx, room, e, long, at, yaw, tilt) => {
  const { g, size } = framedPrint(e, long);
  return hang(ctx, "art", room, g, size, at, yaw, { art: e.id, model: e.id }, tilt);
};

// a round mirror `d` across in a slim metal frame, bottom-centred, its back on z = -0.015
function roundMirror(d, metalName) {
  const g = new THREE.Group(), face = 0.014;
  mesh(g, new THREE.TorusGeometry(d / 2 - face / 2, face / 2, 12, 96).scale(1, 1, 2), metal(metalName), [0, d / 2, 0]);
  mesh(g, new THREE.CylinderGeometry(d / 2 - face / 2, d / 2 - face / 2, 0.012, 96).rotateX(Math.PI / 2), finish.mirror(), [0, d / 2, 0]).name = "mirror";
  return g;
}

// the large print over the bed, the sofa or the sideboard of a room without one
function overPiece(ctx, s, room, poly, mine) {
  const wanted = [(p) => p.type === "bed" && p.w >= 1.35, (p) => p.type === "sofa", (p) => SIDEBOARD.test(p.name) && p.d <= 0.65];
  const e = spareArt([ctx.root, ctx.group], room.use, { wide: true });
  for (const p of e ? wanted.flatMap((is) => mine.filter(is)) : []) {
    const back = p.f.world((p.lb.min.x + p.lb.max.x) / 2, p.lb.min.z);
    const edge = poly.map((a, i) => segDist(back, a, poly[(i + 1) % poly.length])).sort((x, y) => x.d - y.d)[0];
    if (edge.d > 0.35) continue;
    for (const long of [1.3, 1.1, LARGE]) {
      const [fw, fh] = artSize(e, long), y0 = Math.max(s.y + EYE - fh / 2, p.box.max.y + 0.15);
      if (fw > p.w || y0 + fh > s.y + s.height - 0.2) continue;
      const f = frameAt(edge.q[0], y0, edge.q[1], p.f.yaw), [x, z] = f.world(0, 0.022);
      if (wallClear(ctx, s, f, fw, y0, y0 + fh)) return hangPrint(ctx, room, e, long, new THREE.Vector3(x, y0, z), p.f.yaw);
    }
  }
  return null;
}

/** A floor lamp whose stem rises out of a small loose piece (a basket, a pot) moved to the nearest clear floor beside it. */
function floorLamps(ctx) {
  let n = 0;
  for (const s of ctx.scene.storeys) {
    for (const { room, poly } of s.rooms) {
      const here = ctx.scene.pieces.filter((p) => p.room === room && p.storey === s && !p.u.hang && !p.u.flat);
      for (const p of here) {
        if (!p.u.fixture || p.type !== "lamp" || p.box.min.y > s.y + 0.1 || p.box.max.y - p.box.min.y < 1.1) continue;
        const [x0, z0] = p.f.world(0, 0), r = Math.max(0.15, ...(p.u.footprint ?? []).map((v) => v / 2));
        const small = (q) => q !== p && q.type !== "rug" && !q.u.fixture && q.box.min.y < s.y + 0.1 && q.w <= 0.6 && q.d <= 0.6;
        if (!here.some((q) => small(q) && hits([x0, z0], 0.001, [q.box.min.x, q.box.min.z, q.box.max.x, q.box.max.z]))) continue;
        const boxes = ctx.scene.obstacles.filter((o) => o.box !== p.box && o.box.min.y < s.y + s.height - 0.2 && o.box.max.y > s.y)
          .map((o) => ({ rect: [o.box.min.x, o.box.min.z, o.box.max.x, o.box.max.z], y0: o.box.min.y - s.y, y1: o.box.max.y - s.y }));
        const low = boxes.filter((b) => b.y0 < 0.5 && b.y1 > 0.03), floor = walkFloor(poly, boxes), areas = walkAreas(floor);
        const head = [[p.box.min.x, p.box.min.z], [p.box.max.x, p.box.min.z], [p.box.max.x, p.box.max.z], [p.box.min.x, p.box.max.z]].map(([x, z]) => [x - x0, z - z0]);
        const fits = ([x, z]) => inside([x, z], poly) && poly.every((a, i) => segDist([x, z], a, poly[(i + 1) % poly.length]).d >= r + 0.02)
          && head.every(([u, v]) => inside([x + u, z + v], poly)) && !low.some((b) => hits([x, z], r + 0.02, b.rect))
          && !s.doors.some((o) => segDist([x, z], o.a, o.b).d < 0.6) && walkAreas(closed(floor, x, z, r)) <= areas;
        const spots = steps(-0.8, 0.8, 0.05).flatMap((u) => steps(-0.8, 0.8, 0.05).map((v) => [x0 + u, z0 + v]))
          .sort((a, b) => Math.hypot(a[0] - x0, a[1] - z0) - Math.hypot(b[0] - x0, b[1] - z0));
        const spot = spots.find(fits);
        if (!spot) continue;
        moveTo(p.o, spot, p.o.getWorldPosition(new THREE.Vector3()).y, 0);
        p.box.copy(new THREE.Box3().setFromObject(p.o));
        p.f = frameOf(p.o);
        p.lb = localBox(p.o, p.f);
        ctx.boxes.delete(s);
        n++;
      }
    }
  }
  return n;
}

const CONSOLE = [1.1, 0.32, 0.78], CONSOLE_FRONT = 0.6; // width, depth, height; the free floor before it

/** A slim console table: an oak top and a low oak shelf in a square metal frame, its back on z = 0. */
function consoleTable([w, d, h], metalName) {
  const g = new THREE.Group(), bar = 0.02, oak = finish.oak(), frame = metal(metalName);
  mesh(g, new RoundedBoxGeometry(w, 0.028, d, 2, 0.004), oak, [0, h - 0.014, d / 2]);
  slab(g, [w - 2 * bar, 0.018, d - 2 * bar], [0, 0.16, d / 2], oak);
  for (const x of [-1, 1]) {
    for (const z of [bar / 2, d - bar / 2]) slab(g, [bar, h - 0.028, bar], [x * (w - bar) / 2, 0, z], frame);
    for (const y of [0.14, h - 0.028 - bar]) slab(g, [bar, bar, d - 2 * bar], [x * (w - bar) / 2, y, d / 2], frame);
  }
  for (const z of [bar / 2, d - bar / 2]) for (const y of [0.14, h - 0.028 - bar]) slab(g, [w - 2 * bar, bar, bar], [0, y, z], frame);
  return g;
}

// whether a console stands clear against the wall at frame `f` (floor level): nothing in its place or right before it,
// no door or window beside it, no passage closed
function consoleFits(ctx, s, poly, f) {
  const [w, d, h] = CONSOLE, boxes = boxesOn(ctx, s);
  const low = boxes.filter((b) => b.y1 > 0.03 && b.y0 < h + 0.05);
  const at = (v0, v1) => steps(-w / 2, w / 2, 0.1).flatMap((u) => steps(v0, v1, 0.1).map((v) => f.world(u, v)));
  const body = at(0.03, d + 0.02);
  if (!body.every((q) => inside(q, poly) && !low.some((b) => hits(q, 0.03, b.rect)))) return false;
  if (!at(d + 0.1, d + CONSOLE_FRONT).every((q) => inside(q, poly) && !low.some((b) => hits(q, 0.02, b.rect)))) return false;
  if ([...s.doors, ...s.windows].some((o) => body.some((q) => segDist(q, o.a, o.b).d < 0.3))) return false;
  const radiators = ctx.scene.pieces.filter((p) => p.type === "radiator" && p.storey === s).map((p) => p.box);
  if (radiators.some((b) => body.some((q) => hits(q, 0.15, [b.min.x, b.min.z, b.max.x, b.max.z])))) return false;
  if (ctx.scene.stairs.some((b) => b.min.y < s.y + 1 && b.max.y > s.y && body.some((q) => hits(q, 0.3, [b.min.x, b.min.z, b.max.x, b.max.z])))) return false;
  const floor = walkFloor(poly, boxes), [cx, cz] = f.world(0, d / 2);
  return walkAreas(closed(floor, cx, cz, w / 2)) <= walkAreas(floor);
}

// the console under a statement mirror, dressed like a sideboard
function consoleUnder(ctx, s, room, f, spec) {
  const [w, d, h] = CONSOLE, [x, z] = f.world(0, 0.01);
  const fy = heightAt(ctx.scene.floors, f.world(0, d / 2), s.y + 1), y = fy != null && Math.abs(fy - s.y) < 0.1 ? fy : s.y;
  const g = holder(ctx, "console", room, new THREE.Vector3(x, y, z), f.yaw, { name: "console table", furniture: true, footprint: [w, d], height: h });
  g.add(consoleTable(CONSOLE, spec.finish));
  const cs = [[-w / 2, 0], [w / 2, 0], [w / 2, d], [-w / 2, d]].map(([u, v]) => f.world(u, v)), xs = cs.map((c) => c[0]), zs = cs.map((c) => c[1]);
  boxesOn(ctx, s).push({ rect: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], y0: 0, y1: h });
  const lb = new THREE.Box3(new THREE.Vector3(-w / 2, 0, 0), new THREE.Vector3(w / 2, h, d));
  dressBoard(ctx, { room, f: frameAt(x, y, z, f.yaw), lb, w }, y + h, [], `${room.name}|console`);
}

// a large print or a mirror in the middle of the room's longest bare stretch of wall, BARE long at the least; a mirror
// goes where a console stands under it, when one fits along that stretch
function onBareWall(ctx, s, room, poly, spec) {
  const e = spec.wall === "print" ? spareArt([ctx.root, ctx.group], room.use, { wide: true }) : null;
  if (spec.wall === "print" && !e) return null;
  const [w, h] = e ? artSize(e, 1.2) : [0.9, 0.9], y0 = s.y + EYE - h / 2;
  if (y0 + h > s.y + s.height - 0.2) return null;
  let best = null;
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < BARE) return;
    const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    const n = inside([(a[0] + b[0]) / 2 - t[1] * 0.1, (a[1] + b[1]) / 2 + t[0] * 0.1], poly) ? [-t[1], t[0]] : [t[1], -t[0]];
    const yaw = Math.atan2(n[0], n[1]);
    let run = [];
    const close = () => {
      const long = run.length ? run.at(-1) - run[0] + w : 0, mid = (run[0] + run.at(-1)) / 2;
      if (long >= BARE && (!best || long > best.long + 1e-6)) best = { long, k: mid, run: [...run].sort((p, q) => Math.abs(p - mid) - Math.abs(q - mid)), a, t, yaw };
      run = [];
    };
    for (const k of steps(w / 2 + 0.1, len - w / 2 - 0.1, 0.15)) {
      const f = frameAt(a[0] + t[0] * k, y0, a[1] + t[1] * k, yaw);
      if (wallClear(ctx, s, f, w, y0, y0 + h, { ahead: 0.35 })) run.push(k);
      else close();
    }
    close();
  });
  if (!best) return null;
  if (!e) {
    const foot = (k) => frameAt(best.a[0] + best.t[0] * k, s.y, best.a[1] + best.t[1] * k, best.yaw);
    const k = best.run.find((q) => consoleFits(ctx, s, poly, foot(q)));
    if (k != null) {
      best.k = k;
      consoleUnder(ctx, s, room, foot(k), spec);
    }
  }
  const [x, z] = frameAt(best.a[0] + best.t[0] * best.k, y0, best.a[1] + best.t[1] * best.k, best.yaw).world(0, 0.022);
  const at = new THREE.Vector3(x, y0, z);
  return e ? hangPrint(ctx, room, e, 1.2, at, best.yaw) : hang(ctx, "mirror", room, roundMirror(w, spec.finish), [w, h], at, best.yaw);
}

function statementArt(ctx) {
  let n = 0;
  for (const { room, spec } of ctx.statements) {
    const s = storeyOf(ctx, room);
    if (!spec.art || !s) continue;
    const poly = s.rooms.find((r) => r.room === room).poly, mine = ctx.scene.pieces.filter((p) => p.room === room);
    const large = mine.some((p) => (p.u.art || PICTURE.test(p.name)) && Math.max(p.w, p.box.max.y - p.box.min.y) >= LARGE);
    if (!large && overPiece(ctx, s, room, poly, mine)) n++;
    if (spec.wall && polygonArea(poly) >= 14 && onBareWall(ctx, s, room, poly, spec)) n++;
  }
  return n;
}

// a print leaning on a sideboard's top (world height `top`) against the wall behind it, `at` along it; its stretch of
// the top, null when something hangs or stands there
function leaning(ctx, p, top, items, u) {
  const spec = ctx.statements.find((r) => r.room === p.room)?.spec, s = storeyOf(ctx, p.room);
  if (!spec?.art || !s) return null;
  const e = spareArt([ctx.root, ctx.group], p.room.use);
  for (const long of e ? [0.72, 0.6] : []) {
    const [fw, fh] = artSize(e, long), y0 = top + 0.001;
    const lean = fh * Math.sin(TILT), v = p.lb.min.z + 0.02 + lean;
    const rect = [u - fw / 2, p.lb.min.z, u + fw / 2, v + 0.016];
    if (fw > p.w * 0.6 || items.some((i) => i.rect[0] < rect[2] && i.rect[2] > rect[0] && i.rect[1] < rect[3] && i.rect[3] > rect[1])) continue;
    const [x0, z0] = p.f.world(u, p.lb.min.z);
    if (!wallClear(ctx, s, frameAt(x0, y0, z0, p.f.yaw), fw, y0 + 0.05, y0 + fh, { but: [p] })) continue;
    const [x, z] = p.f.world(u, v);
    hangPrint(ctx, p.room, e, long, new THREE.Vector3(x, y0, z), p.f.yaw, TILT);
    return { rect };
  }
  return null;
}

function sideboards(ctx) {
  let n = 0;
  for (const p of ctx.scene.pieces) {
    if (!p.room || !SIDEBOARD.test(p.name) || p.w < 0.9 || p.d > 0.65) continue;
    const hgt = p.box.max.y - p.box.min.y;
    if (hgt < 0.45 || hgt > 1.1) continue;
    const cu = (p.lb.min.x + p.lb.max.x) / 2, cv = (p.lb.min.z + p.lb.max.z) / 2, L = p.w;
    const top = topOf(p, [[cu, cv], [cu - L / 4, cv], [cu + L / 4, cv]]);
    if (top == null) continue;
    const items = onTop(ctx, p, top);
    if (items.filter((i) => !i.q.u.fixture).length >= 2) continue;
    dressBoard(ctx, p, top, items, `${p.room.name}|board${n}`);
    n++;
  }
  return n;
}

// a sideboard's top at height `top` (world): something tall at one end, books with something small on them at the
// other, a jar or a vase between them on a long one; `items` what stands there already
function dressBoard(ctx, p, top, items, slot) {
  const cu = (p.lb.min.x + p.lb.max.x) / 2, cv = (p.lb.min.z + p.lb.max.z) / 2, L = p.w;
  const e = choose([1, -1], `${slot}|end`);
  const at = (u, v, y = top + 0.001) => { const [x, z] = p.f.world(u, v); return new THREE.Vector3(x, y, z); };
  const taken = [...items];
  const room = (u, v, r) => free(taken, [u, v], r) && Math.abs(u - cu) <= L / 2 - r * 0.6;
  const tall = [cu + e * (L / 2 - 0.3), Math.max(cv - 0.04, p.lb.min.z + 0.18)], books = [cu - e * (L / 2 - 0.36), cv + 0.06], mid = [cu - e * (L / 2 - 0.66), cv - 0.05];
  const lean = L >= 1.2 ? leaning(ctx, p, top, items, cu - e * L * 0.12) : null;
  if (lean) taken.push(lean);
  if (room(...tall, 0.14)) {
    if (choose(["plant", "branches", "branches"], `${slot}|tall`) === "plant") modelled(ctx, "pot-plant", p.room, at(...tall), 20 * DEG, { height: 0.55 });
    else modelled(ctx, "vase", p.room, at(...tall), 0, { height: 0.3, stems: true, spread: 2 * (tall[1] - p.lb.min.z) }); // clear of the wall
    taken.push({ rect: [tall[0] - 0.14, tall[1] - 0.14, tall[0] + 0.14, tall[1] + 0.14] });
  }
  if (room(...books, 0.15)) {
    const b = made(ctx, "books", p.room, at(...books), p.f.yaw - 12 * e * DEG, covers(slot));
    small(ctx, p.room, at(books[0], books[1], top + 0.001 + b.h), 0.08, `${slot}|board`);
    taken.push({ rect: [books[0] - 0.15, books[1] - 0.12, books[0] + 0.15, books[1] + 0.12] });
  }
  if (L >= 1.3 && room(...mid, 0.12)) {
    const role = choose(["jar", "vase"], `${slot}|mid`);
    catalogue(ctx, role, p.room, at(...mid), -35 * DEG, { k: (s) => Math.min(1, 0.24 / Math.max(s[0], s[1]), 0.32 / s[2]) });
  }
}

// a living or dining room with no low storage of its own gets the house style's catalogue sideboard on a free stretch
// of wall (#103: the photos' sideboard rule, moved into the kit so the photos show no furniture the tour lacks)
const LIVING = /living|dining/;
const STORAGE = /chest|lowboard|credenza|storage/i;
const BOARD = { length: [1.0, 2.1], depth: [0.25, 0.6], height: [0.55, 1.0] }; // style.py sideboard's fit
const BOARD_FRONT = 0.9; // free floor before it (layout.js RULES.storageFront)
const STAIR = /stair|escalier|treppe/i, STAIR_AREA = 14; // m² of the largest flight with its landing

const steps = (lo, hi, step) => {
  const n = Math.max(1, Math.ceil((hi - lo) / step - 1e-9));
  return Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);
};

function hasStorage(ctx, s, room) {
  return ctx.scene.pieces.some((p) => p.room === room && p.box.min.y < s.y + 0.3 && p.box.max.y - p.box.min.y <= 1.1
    && (p.type === "cabinet" || SIDEBOARD.test(p.name) || STORAGE.test(p.name)));
}

/**
 * Where a sideboard `w` x `d` x `h` stands in room `poly` of storey `s`: against a wall along its whole length, clear of
 * the windows (20 cm past its ends), 0.9 m from the doors, off the radiators and the stair, its footprint free and
 * BOARD_FRONT of free floor before it inside the room. The middle of the longest free stretch, far from the doors;
 * null for none. { x, z, yaw } (its front, +z, to the room).
 */
export function boardSpot({ polygon, walls = [], boxes = [], doors = [], windows = [], keepOut = [], w, d, h }) {
  const low = boxes.filter((b) => b.y1 > 0.02 && b.y0 < h + 0.05), ahead = boxes.filter((b) => b.y1 > 0.04 && b.y0 < 1.0);
  const clear = (q, set, r) => !set.some((b) => hits(q, r, b.rect));
  let best = null;
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < w + 0.1) return;
    const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    let n = [-t[1], t[0]];
    if (!inside([(a[0] + b[0]) / 2 + n[0] * 0.1, (a[1] + b[1]) / 2 + n[1] * 0.1], polygon)) n = [t[1], -t[0]];
    const pt = (k, q) => [a[0] + t[0] * k + n[0] * q, a[1] + t[1] * k + n[1] * q];
    const fits = (k) => {
      const along = steps(-w / 2, w / 2, 0.1);
      if (!along.every((e) => walls.some((wl) => segDist(pt(k + e, 0), wl.a, wl.b).d <= wl.t + 0.12))) return false;
      if (steps(-w / 2 - 0.2, w / 2 + 0.2, 0.1).some((e) => windows.some((o) => segDist(pt(k + e, 0), o.a, o.b).d < 0.6))) return false;
      for (const e of along) {
        for (const q of steps(0.01, d + 0.01, 0.1)) {
          const p = pt(k + e, q);
          if (!inside(p, polygon) || !clear(p, low, 0.03) || !clear(p, keepOut, 0.3)) return false;
          if (doors.some((dr) => segDist(p, dr.a, dr.b).d < 0.9)) return false;
        }
        for (const q of steps(d + 0.11, d + 0.01 + BOARD_FRONT, 0.1)) {
          const p = pt(k + e, q);
          if (!inside(p, polygon) || !clear(p, ahead, 0.02) || !clear(p, keepOut, 0.3)) return false;
        }
      }
      return true;
    };
    let run = [];
    const close = () => {
      if (!run.length) return;
      const k = (run[0] + run.at(-1)) / 2, c = pt(k, d / 2 + 0.01);
      const score = run.at(-1) - run[0] + 0.5 * Math.min(2, ...doors.map((dr) => segDist(c, dr.a, dr.b).d));
      if (!best || score > best.score + 1e-9) best = { score, x: c[0], z: c[1], yaw: Math.atan2(n[0], n[1]) };
      run = [];
    };
    for (const k of steps(w / 2 + 0.05, len - w / 2 - 0.05, 0.05)) {
      if (fits(k)) run.push(k);
      else close();
    }
    close();
  });
  return best;
}

function addSideboards(ctx) {
  let n = 0;
  for (const s of ctx.scene.storeys) {
    const boxes = boxesOn(ctx, s);
    const radiators = ctx.scene.pieces.filter((p) => p.type === "radiator" && p.storey === s)
      .map((p) => ({ rect: [p.box.min.x - 0.15, p.box.min.z - 0.15, p.box.max.x + 0.15, p.box.max.z + 0.15], y0: 0, y1: 2 }));
    const keepOut = ctx.scene.stairs.filter((b) => b.min.y < s.y + s.height - 0.2 && b.max.y > s.y)
      .map((b) => ({ rect: [b.min.x, b.min.z, b.max.x, b.max.z] }));
    for (const { room, poly } of s.rooms) {
      if (!LIVING.test(room.use ?? "") || hasStorage(ctx, s, room)) continue;
      let o = null;
      try {
        for (let i = 0; i < 3 && !o; i++) {
          const q = pickObject("sideboard", { room: room.name }).piece, [w, d, h] = q.size;
          if (w >= BOARD.length[0] && w <= BOARD.length[1] && d >= BOARD.depth[0] && d <= BOARD.depth[1] && h >= BOARD.height[0] && h <= BOARD.height[1]) o = q;
        }
      } catch {
        continue; // the house style has no sideboard
      }
      if (!o) continue;
      const [w, d, h] = o.size;
      const spot = boardSpot({ polygon: poly, walls: s.walls, boxes: [...boxes, ...radiators], doors: s.doors, windows: s.windows, keepOut, w, d, h });
      if (!spot) continue;
      // on the room's floor finish (the layout audit finds a piece sunk 1 cm into it)
      const fy = heightAt(ctx.scene.floors, [spot.x, spot.z], s.y + 1), y = fy != null && fy > s.y - 0.05 && fy < s.y + 0.1 ? fy : s.y;
      const g = holder(ctx, "sideboard", room, new THREE.Vector3(spot.x, y, spot.z), spot.yaw, { model: o.id, name: "sideboard", furniture: true });
      if (BROWSER) track(catalogueModel(o).then((m) => m && g.add(m[0])));
      const f = frameAt(spot.x, y, spot.z, spot.yaw);
      const corners = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([u, v]) => f.world(u, v));
      const xs = corners.map((c) => c[0]), zs = corners.map((c) => c[1]);
      boxes.push({ rect: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], y0: 0, y1: h });
      const lb = new THREE.Box3(new THREE.Vector3(-w / 2, 0, -d / 2), new THREE.Vector3(w / 2, h, d / 2));
      dressBoard(ctx, { room, f, lb, w }, y + h, [], `${room.name}|added${n}`);
      n++;
    }
  }
  return n;
}

const NO_FLOOR = new Set(["stair", "storage", "cellar", "garage", "attic", "technical"]);
const FLOOR_PLANS = {
  wet: [["basket"], ["plant"], ["basket"]],
  kitchen: [["plant"], ["vase"], []],
  other: [["plant", "pouf"], ["basket", "plant"], ["plant", "pouf", "vase"], ["vase", "basket"], ["plant", "basket"], ["pouf", "plant"]],
};
const FLOOR_ACCENT = /plant|ficus|palm|pouf|ottoman|basket|vase/i;
// how far a floor plant's leaves and a floor vase's stems reach from their spot, whatever the style's pick (#120): left
// to their models, a calathea's leaves spread 1.5 m, one style's stems 0.9 m and the other's 0.4 m
const FLOOR_PLANT = 0.45, FLOOR_VASE = 0.25;

function floors(ctx) {
  let n = 0;
  for (const s of ctx.scene.storeys) {
    const boxes = boxesOn(ctx, s);
    for (const { room, poly } of s.rooms) {
      if (NO_FLOOR.has(room.use)) continue;
      const area = polygonArea(poly);
      const mine = ctx.scene.pieces.filter((p) => p.room === room && FLOOR_ACCENT.test(p.name) && p.box.min.y < s.y + 0.1);
      const budget = (area < 11 ? 1 : area < 22 ? 2 : 3) - mine.length;
      if (budget <= 0) continue;
      const plans = ["bath", "wc", "laundry"].includes(room.use) ? FLOOR_PLANS.wet : room.use === "kitchen" ? FLOOR_PLANS.kitchen : FLOOR_PLANS.other;
      let plant = mine.some((p) => p.type === "plant"), placed = 0;
      // an accent never closes a passage: the walk finds no more areas in the room once it stands (#120)
      let floor = walkFloor(poly, boxes), parts = walkAreas(floor);
      for (let what of choose(plans, `${room.name}|floor`)) {
        if (placed >= budget) break;
        if (what === "pouf" && room.use === "dining") continue; // wedged between the wall and a chair (#119)
        if (what === "plant" && plant) what = "vase";
        let pick = null, r = 0.3, h = 1.3, reach = FLOOR_PLANT;
        if (what === "plant") h = choose([1.5, 1.05, 1.15], `${room.name}|floor-plant`);
        else if (what === "vase") [r, h, reach] = [FLOOR_VASE, 1.3, FLOOR_VASE];
        else {
          for (let i = 0; i < 3 && !pick; i++) {
            const o = pickObject(what, { room: room.name }).piece;
            if (o.size[0] <= 0.7 && o.size[1] <= 0.7 && o.size[2] <= 0.55) pick = o;
          }
          if (!pick) continue;
          // turned any way, its corners
          [r, h, reach] = [Math.max(pick.size[0], pick.size[1]) / 2, pick.size[2], Math.hypot(pick.size[0], pick.size[1]) / 2];
        }
        const spots = floorSpots({ polygon: poly, walls: s.walls, boxes, doors: s.doors, windows: s.windows, taken: ctx.taken, r, h });
        const spot = spots.slice(0, 60).find((q) => walkAreas(closed(floor, q.x, q.z, reach)) <= parts);
        if (!spot) continue;
        const at = new THREE.Vector3(spot.x, s.y, spot.z), turn = (roll(`${room.name}|${what}|${placed}`) % 360) * DEG;
        if (what === "plant") modelled(ctx, "floor-plant", room, at, turn, { height: h, spread: 2 * reach });
        else if (what === "vase") {
          modelled(ctx, "vase", room, at, turn, { height: choose([0.46, 0.55], `${room.name}|floor-vase`), stems: true, spread: 2 * reach });
        } else {
          const g = holder(ctx, what, room, at, turn, { model: pick.id });
          if (BROWSER) track(catalogueModel(pick).then((m) => m && g.add(m[0])));
        }
        ctx.taken.push([spot.x, spot.z, r]);
        boxes.push({ rect: [spot.x - reach, spot.z - reach, spot.x + reach, spot.z + reach], y0: 0, y1: h });
        floor = closed(floor, spot.x, spot.z, reach);
        parts = walkAreas(floor);
        if (what === "plant") plant = true;
        placed++;
        n++;
      }
    }
  }
  return n;
}

// ---------------------------------------------------------------- a towel rail over a bath (#135)

const WET = new Set(["bathtub", "shower"]);
const REACH = 0.2; // the front of a wall fixture, as layout.js reads it (RULES.reach): where one stands to reach it

// a piece's footprint in plan, `pad` round it
const footprint = (p, pad = 0) => [[p.lb.min.x - pad, p.lb.min.z - pad], [p.lb.max.x + pad, p.lb.min.z - pad],
  [p.lb.max.x + pad, p.lb.max.z + pad], [p.lb.min.x - pad, p.lb.max.z + pad]].map(([u, v]) => p.f.world(u, v));

// the piece of `wet` whose footprint the front of a fixture (box `lb` in frame `f`) covers over `least` of its width
// (layout.js: a quarter of it)
function overWet(f, lb, wet, least = Math.max(0.05, (lb.max.x - lb.min.x) / 4)) {
  const zone = [[lb.min.x + 0.02, lb.min.z], [lb.max.x - 0.02, lb.min.z], [lb.max.x - 0.02, lb.max.z + REACH],
    [lb.min.x + 0.02, lb.max.z + REACH]].map(([u, v]) => f.world(u, v));
  const along = [f.c, -f.s], c = f.world((lb.min.x + lb.max.x) / 2, 0);
  return wet.find((q) => coverAlong(footprint(q, 0.02), zone, along, c) > least) ?? null;
}

// what a wall fixture can hang on: walls, partitions, their tiles, the shell (not glass, furniture, floors, the dressing)
function backings(root) {
  const out = [];
  root.traverse((m) => {
    if (!m.isMesh || m.isInstancedMesh || !m.geometry?.attributes?.position) return;
    if (["furniture", "dressing", "terrain", "roomFloor", "ceiling", "floorPlan", "roof", "slab", "leaves"].includes(kindOf(m))) return;
    if ((Array.isArray(m.material) ? m.material : [m.material]).some((x) => x?.transparent && x.opacity < 0.5)) return;
    out.push({ m, box: new THREE.Box3().setFromObject(m) });
  });
  return out;
}

const _back = new THREE.Raycaster();
// a solid wall right behind the whole face of a fixture (box `lb` in frame `f`, from y0 to y1) and 3 cm over it: rays
// back to the wall from just in front of it. A window the scene left untagged (a round one) shows as no wall.
function backed(meshes, f, lb, y0, y1) {
  const pts = [lb.min.x, lb.max.x].flatMap((u) => [lb.min.z - 0.4, lb.max.z + 0.4].map((v) => f.world(u, v)));
  const xs = pts.map((q) => q[0]), zs = pts.map((q) => q[1]);
  const near = meshes.filter(({ box }) => box.max.y > y0 && box.min.y < y1 + 0.05 && box.max.x > Math.min(...xs) && box.min.x < Math.max(...xs)
    && box.max.z > Math.min(...zs) && box.min.z < Math.max(...zs)).map(({ m }) => m);
  const back = new THREE.Vector3(-f.s, 0, -f.c);
  _back.far = lb.max.z - lb.min.z + 0.1;
  for (let i = 0; i < 5; i++) {
    const [x, z] = f.world(lb.min.x + 0.03 + ((lb.max.x - lb.min.x - 0.06) * i) / 4, lb.max.z + 0.01);
    for (const y of [y0 + 0.05, (y0 + y1) / 2, y1 - 0.02, y1 + 0.03]) {
      _back.set(new THREE.Vector3(x, y, z), back);
      if (!_back.intersectObjects(near, false).length) return false;
    }
  }
  return true;
}

// the nearest stretch of free wall of the room (`poly`, storey `s`) for fixture p: along its outline, clear of the doors
// (a door's width along its own wall: its leaf opens there), of the partitions, of what stands there and of the wet
// places, a solid wall behind it (the shell's walls are not all tagged ones); lowered under a window (to 8 cm over the
// floor at the least). Null when none.
function freeWall(ctx, s, poly, p, wet, meshes) {
  const { lb } = p, w = lb.max.x - lb.min.x, H = p.box.max.y - p.box.min.y, bottom = p.box.min.y - s.y;
  const cx = (lb.min.x + lb.max.x) / 2, cz = (lb.min.z + lb.max.z) / 2, from = p.f.world(cx, cz);
  const others = ctx.scene.obstacles.filter((o) => o.box !== p.box).map((o) => ({ rect: [o.box.min.x, o.box.min.z, o.box.max.x, o.box.max.z],
    y0: o.box.min.y - s.y, y1: o.box.max.y - s.y })).filter((b) => b.y1 > 0.02 && b.y0 < s.height);
  const spots = [];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < w + 0.06) return;
    const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const nrm = inside([m[0] - t[1] * 0.1, m[1] + t[0] * 0.1], poly) ? [-t[1], t[0]] : [t[1], -t[0]];
    const yaw = Math.atan2(nrm[0], nrm[1]);
    for (let k = w / 2 + 0.03; k <= len - w / 2 - 0.03 + 1e-6; k += 0.05) {
      const q = [a[0] + t[0] * k, a[1] + t[1] * k];
      const o = frameAt(q[0], 0, q[1], yaw).world(-cx, 0.012 - lb.min.z);
      const f = frameAt(o[0], 0, o[1], yaw), c = f.world(cx, cz);
      spots.push({ f, o, yaw, a, t, d: Math.hypot(c[0] - from[0], c[1] - from[1]) });
    }
  });
  spots.sort((x, y) => x.d - y.d);
  for (const sp of spots) {
    const { f } = sp;
    if (overWet(f, lb, wet, 0.02)) continue;
    const probes = [lb.min.x + 0.03, cx, lb.max.x - 0.03].flatMap((u) => [lb.min.z + 0.02, cz, lb.max.z + 0.02, lb.max.z + 0.2, lb.max.z + 0.4]
      .map((v) => ({ q: f.world(u, v), ahead: v > lb.max.z, out: v > lb.max.z + 0.3 })));
    // a partition across its stretch: in front of it (the one it hangs on is behind)
    if (!probes.every(({ q, ahead }) => inside(q, poly) && !(ahead && s.walls.some((wl) => wl.inner && segDist(q, wl.a, wl.b).d < wl.t / 2 + 0.01)))) continue;
    // the doors: a door's width away along its own wall, 15 cm from any other
    const e0 = f.world(lb.min.x, lb.min.z), e1 = f.world(lb.max.x, lb.min.z);
    const off = (q) => Math.abs((q[0] - sp.a[0]) * -sp.t[1] + (q[1] - sp.a[1]) * sp.t[0]);
    const gap = (dr) => Math.min(...[0, 0.25, 0.5, 0.75, 1].flatMap((k) => {
      const r = [e0[0] + (e1[0] - e0[0]) * k, e0[1] + (e1[1] - e0[1]) * k], d = [dr.a[0] + (dr.b[0] - dr.a[0]) * k, dr.a[1] + (dr.b[1] - dr.a[1]) * k];
      return [segDist(r, dr.a, dr.b).d, segDist(d, e0, e1).d];
    }));
    if (s.doors.some((dr) => gap(dr) < (off(dr.a) < 0.35 && off(dr.b) < 0.35 ? Math.hypot(dr.b[0] - dr.a[0], dr.b[1] - dr.a[1]) + 0.05 : 0.15))) continue;
    // a window on this wall over its stretch: its top 3 cm under the sill
    const along = (q) => (q[0] - sp.a[0]) * sp.t[0] + (q[1] - sp.a[1]) * sp.t[1];
    const [r0, r1] = [along(e0), along(e1)].sort((x, y) => x - y);
    let top = bottom + H;
    for (const wn of s.windows) {
      const [w0, w1] = [along(wn.a), along(wn.b)].sort((x, y) => x - y);
      if (off(wn.a) < 0.4 && off(wn.b) < 0.4 && w1 > r0 - 0.05 && w0 < r1 + 0.05) top = Math.min(top, wn.y0 - 0.03);
    }
    for (let b = Math.min(bottom, top - H); b >= 0.08 - 1e-6; b -= 0.05) {
      const clear = probes.every(({ q, out }) => !others.some((o) => (out ? o.y0 < 1.6 && o.y1 > 0.2 : o.y0 < b + H && o.y1 > b) && hits(q, 0.03, o.rect)));
      if (!clear) continue;
      if (backed(meshes, f, lb, s.y + b, s.y + b + H)) return { ...sp, bottom: b };
    }
  }
  return null;
}

// a piece moved to plan point `at` (its origin), `y` high, turned by `dyaw` about the vertical: in its parent's frame
function moveTo(o, [x, z], y, dyaw) {
  o.updateMatrixWorld(true);
  const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  o.matrixWorld.decompose(pos, q, sc);
  q.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dyaw));
  const m = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), q, sc).premultiply(o.parent.matrixWorld.clone().invert());
  m.decompose(o.position, o.quaternion, o.scale);
  o.updateMatrixWorld(true);
}

/**
 * The towel rails the scene hung over a bath or in a shower, each moved to the nearest stretch of free wall of its room
 * (freeWall), the same at every load: the listing photos draw it where the 3D tour shows it, and the layout audit tells
 * the builder where it went (userData.rehung). One with no free wall stays where it is: the audit names it.
 */
function rehang(ctx) {
  let n = 0, meshes = null;
  for (const s of ctx.scene.storeys) {
    for (const { room, poly } of s.rooms) {
      const here = ctx.scene.pieces.filter((p) => p.room === room), wet = here.filter((p) => WET.has(p.type));
      if (!wet.length) continue;
      for (const p of here) {
        if (p.type !== "towels" || p.box.min.y - s.y > 2.0) continue;
        const over = overWet(p.f, p.lb, wet);
        if (!over) continue;
        meshes ??= backings(ctx.root);
        const spot = freeWall(ctx, s, poly, p, wet, meshes);
        if (!spot) continue;
        const bottom = p.box.min.y - s.y, from = p.f.world((p.lb.min.x + p.lb.max.x) / 2, (p.lb.min.z + p.lb.max.z) / 2);
        moveTo(p.o, spot.o, p.f.y + spot.bottom - bottom, spot.yaw - p.f.yaw);
        p.o.userData.rehung = { from: from.map((v) => Math.round(v * 100) / 100), over: over.name, bottom: Math.round(bottom * 100) / 100 };
        p.box.copy(new THREE.Box3().setFromObject(p.o));
        p.f = frameOf(p.o);
        p.lb = localBox(p.o, p.f);
        n++;
      }
    }
  }
  return n;
}

const RAIL_H = 1.2; // a towel bar's height over the floor (style.py RAIL_H)

function baths(ctx) {
  let n = 0;
  for (const s of ctx.scene.storeys) {
    const boxes = boxesOn(ctx, s);
    for (const { room, poly } of s.rooms) {
      if (room.use !== "bath") continue;
      const here = ctx.scene.pieces.filter((p) => p.room === room);
      for (const tub of here.filter((p) => p.type === "bathtub")) n += drapeOn(ctx, tub, room) ? 1 : 0;
      let barred = false;
      for (const shower of here.filter((p) => p.type === "shower")) {
        if (screenTowel(ctx, shower, room)) n++;
        else if (showerBar(ctx, s, shower, room)) {
          barred = true;
          n++;
        }
      }
      if (choose([true, false], `${room.name}|stool`)) {
        const spot = floorSpots({ polygon: poly, walls: s.walls, boxes, doors: s.doors, windows: s.windows, taken: ctx.taken, r: 0.2, h: 0.6 })[0];
        if (spot) {
          made(ctx, "stooltowels", room, new THREE.Vector3(spot.x, s.y, spot.z), 17 * DEG);
          ctx.taken.push([spot.x, spot.z, 0.2]);
          boxes.push({ rect: [spot.x - 0.2, spot.z - 0.2, spot.x + 0.2, spot.z + 0.2], y0: 0, y1: 0.6 });
          n++;
        }
      }
      if (!barred && !here.some((p) => p.type === "towels") && towelBar(ctx, s, room, poly, boxes, here.filter((p) => WET.has(p.type)))) n++;
    }
  }
  return n;
}

// a towel folded over the tub's front rim: the rim from rays down the tub's depth, from its front to where it drops
function drapeOn(ctx, tub, room) {
  const meshes = meshesOf(tub.o), from = tub.box.max.y + 0.2, { lb } = tub;
  const d = lb.max.z - lb.min.z, u = (lb.min.x + lb.max.x) / 2 - (lb.max.x - lb.min.x) * 0.22;
  const vs = [];
  for (let v = lb.max.z - 0.005; v > lb.min.z; v -= 0.01) vs.push(v);
  const hs = vs.map((v) => heightAt(meshes, tub.f.world(u, v), from));
  const front = hs.slice(0, 15).filter((h) => h != null);
  if (!front.length) return false;
  const topF = Math.max(...front), i0 = hs.findIndex((h) => h != null && h >= topF - 0.005);
  const k = hs.findIndex((h, i) => i > i0 && h != null && h < topF - 0.03);
  if (k < 0) return false;
  const rim = lb.max.z - vs[k];
  if (rim < 0.03 || rim > 0.2 || d < 0.5) return false;
  const [x, z] = tub.f.world(u, lb.max.z - rim / 2);
  made(ctx, "drape", room, new THREE.Vector3(x, topF, z), tub.f.yaw, Math.round(rim * 1000) / 1000);
  return true;
}

// a towel over the top of a walk-in shower's fixed glass panel, the room side longer (#103: the photos hung one by the
// shower; the shower's back wall carries its mixer and hand shower where the way in is)
function screenTowel(ctx, p, room) {
  let best = null;
  for (const m of meshesOf(p.o)) {
    if (!m.material?.transparent || !(m.material.opacity < 0.5)) continue;
    const b = localBox(m, p.f), L = b.max.x - b.min.x;
    if (b.max.y - b.min.y < 1.5 || b.max.z - b.min.z > 0.03 || L < 0.4 || b.max.z < p.lb.max.z - 0.1) continue;
    if (!best || L > best.L) best = { b, L };
  }
  if (!best) return false;
  const { b } = best, [x, z] = p.f.world((b.min.x + b.max.x) / 2, (b.min.z + b.max.z) / 2);
  made(ctx, "drape", room, new THREE.Vector3(x, p.f.y + b.max.y, z), p.f.yaw, 0.03);
  return true;
}

const BAR = 0.6; // the towel bar's length (MADE.rail)

// a towel on a bar on a walk-in shower's back wall when its glass panel is too narrow to take one: on a stretch of it
// 5 cm clear of the mixer, the hand shower, its rail and its hose (#135: across them, the owner's v25 showed it hiding
// them), the longest one; none when no stretch takes the bar (then a free wall of the room may: towelBar)
function showerBar(ctx, s, p, room) {
  const { lb } = p, back = lb.min.z;
  const taken = [];
  for (const m of meshesOf(p.o)) {
    if (m.material?.transparent && m.material.opacity < 0.5) continue;
    const box = localBox(m, p.f);
    if (box.min.z > back + 0.15 || box.max.y < RAIL_H - 0.5 || box.min.y > RAIL_H + 0.1) continue;
    taken.push([box.min.x - 0.05, box.max.x + 0.05]);
  }
  taken.sort((x, y) => x[0] - y[0]);
  let best = null, lo = lb.min.x + 0.03;
  for (const [a, b] of [...taken, [lb.max.x - 0.03, Infinity]]) {
    if (a - lo >= BAR && (!best || a - lo > best[1] - best[0])) best = [lo, a];
    lo = Math.max(lo, b);
  }
  if (!best) return false;
  const u = (best[0] + best[1]) / 2;
  if (!s.walls.some((w) => segDist(p.f.world(u, back), w.a, w.b).d <= w.t / 2 + 0.06)) return false;
  const [x, z] = p.f.world(u, back + 0.075);
  made(ctx, "rail", room, new THREE.Vector3(x, p.f.y + RAIL_H, z), p.f.yaw);
  return true;
}

// a towel on a bar on a free wall of the bath: no door or window behind it, nothing standing in front of it above
// 0.65 m, not over a bath or a shower's tray (#135), as far from the door as the room allows
function towelBar(ctx, s, room, poly, boxes, wet) {
  let best = null;
  const tall = boxes.filter((b) => b.y1 > RAIL_H - 0.55 && b.y0 < RAIL_H + 0.15);
  const openings = [...s.doors, ...s.windows].filter((o) => o.y0 < RAIL_H + 0.1 && o.y1 > RAIL_H - 0.5);
  const isWet = (q) => wet.some((p) => {
    const [u, v] = p.f.local(q[0], q[1]);
    return u > p.lb.min.x - 0.02 && u < p.lb.max.x + 0.02 && v > p.lb.min.z - 0.02 && v < p.lb.max.z + 0.02;
  });
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.7) return;
    const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    let nrm = [-t[1], t[0]];
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if (!inside([m[0] + nrm[0] * 0.1, m[1] + nrm[1] * 0.1], poly)) nrm = [t[1], -t[0]];
    for (let k = 0.35; k <= len - 0.35 + 1e-6; k += 0.1) {
      const c = [a[0] + t[0] * k, a[1] + t[1] * k];
      if (!s.walls.some((w) => segDist(c, w.a, w.b).d <= w.t + 0.12)) continue;
      if (openings.some((o) => segDist(c, o.a, o.b).d < 0.45)) continue;
      const probe = [-0.3, 0, 0.3].flatMap((e) => [0.08, 0.25].map((q) => [c[0] + t[0] * e + nrm[0] * q, c[1] + t[1] * e + nrm[1] * q]));
      if (probe.some((q) => tall.some((bx) => hits(q, 0.04, bx.rect)))) continue;
      if ([-0.28, 0, 0.28].some((e) => [0.08, 0.25, 0.4].some((q) => isWet([c[0] + t[0] * e + nrm[0] * q, c[1] + t[1] * e + nrm[1] * q])))) continue;
      const score = Math.min(6, ...s.doors.map((dr) => segDist(c, dr.a, dr.b).d));
      if (!best || score > best.score) best = { score, c, nrm };
    }
  });
  if (!best) return false;
  const { c, nrm } = best;
  made(ctx, "rail", room, new THREE.Vector3(c[0] + nrm[0] * 0.075, s.y + RAIL_H, c[1] + nrm[1] * 0.075), Math.atan2(nrm[0], nrm[1]));
  boxes.push({ rect: [c[0] - 0.3, c[1] - 0.3, c[0] + 0.3, c[1] + 0.3], y0: RAIL_H - 0.45, y1: RAIL_H + 0.05 });
  return true;
}

// ---------------------------------------------------------------- the pass

/**
 * Dress the rooms of the scene under `root` (see the top of this file): one group added as `root`'s last child, its
 * catalogue pieces loading before the first picture (track; in Node, the kit's tests, the holders stay empty).
 * Returns { pieces, floorLamps, rehung, nightstands, tables, sofas, sideboards, addedSideboards, art, floors, baths }.
 */
export function dressRooms(root) {
  const scene = readScene(root);
  const group = new THREE.Group();
  group.name = "dressing";
  group.userData = { kind: "dressing", name: "the kit's dressing" };
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert();
  const ctx = { root, scene, group, count: 0, taken: [], boxes: new Map(), yaw0: frameOf(root).yaw,
    statements: statementRooms(root), hung: [], toGroup: (v) => v.clone().applyMatrix4(inv) };
  const done = {
    floorLamps: floorLamps(ctx), rehung: rehang(ctx), nightstands: nightstands(ctx), tables: diningTables(ctx), sofas: sofas(ctx), art: statementArt(ctx), sideboards: sideboards(ctx),
    addedSideboards: addSideboards(ctx), baths: baths(ctx), floors: floors(ctx),
  };
  root.add(group);
  root.userData.kitDressing = 1; // the photo service leaves these rules to the kit (photo/blender/catalogue.py)
  return { pieces: ctx.count, ...done };
}

export default { dressRooms, floorSpots, boardSpot, MADE };
