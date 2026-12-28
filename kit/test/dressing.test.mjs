// housekit dressing (#103): what a stager adds to the furnished rooms once the scene is built, the listing photos'
// rules: a nightstand's lamp, books and carafe, a laid table, cushions on a bare sofa, a sideboard's objects, free
// corners on the floor, a bath's towels; never on what the scene dressed itself, never hiding anything of the scene.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { boardSpot, dressRooms, floorSpots } from "../dressing.js";
import fx, { resetObjects } from "../furnish.js";
import { perimeterWalls } from "../house.js";
import * as interior from "../interior.js";
import { layout, readPieces } from "../layout.js";
import { OBJECTS } from "../objects.js";
import { setHouseStyle } from "../styles.js";

afterEach(() => {
  setHouseStyle({});
  resetObjects();
  delete globalThis.__housekitSeed;
});

const ROOMS = [
  { name: "Chambre", use: "bedroom", polygon: [[0, 0], [4, 0], [4, 3.5], [0, 3.5]] },
  { name: "Bain", use: "bath", polygon: [[4, 0], [6.5, 0], [6.5, 3.5], [4, 3.5]] },
  { name: "Hall", use: "hall", polygon: [[6.5, 0], [10, 0], [10, 3.5], [6.5, 3.5]] },
  { name: "Séjour", use: "living", polygon: [[0, 3.5], [10, 3.5], [10, 8], [0, 8]] },
];
const room = (name) => ROOMS.find((r) => r.name === name).polygon;

function sideboard() {
  const g = new THREE.Group();
  const m = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.75, 0.45).translate(0, 0.375, 0), fx.finish.oak());
  g.add(m);
  g.userData = { kind: "furniture", name: "sideboard", footprint: [1.6, 0.45] };
  return g;
}

// four rooms in a 10 x 8 m shell: a bedroom with a bed between two nightstands (a lamp on each), a bath with a tub (and
// a walk-in shower), a hall, a living room with a dining set, a sofa and a sideboard (or none)
function flat({ dressedNightstand = false, board: withBoard = true, shower = false, rail = null } = {}) {
  const root = new THREE.Group();
  root.add(perimeterWalls({ polygon: [[-0.3, -0.3], [10.3, -0.3], [10.3, 8.3], [-0.3, 8.3]], height: 2.6, thickness: 0.3 }));
  root.add(interior.floorPlan({
    rooms: ROOMS,
    partitions: [
      { from: [0, 3.5], to: [10, 3.5], openings: [{ offset: 2.6, width: 0.9, door: { hinge: "start", swing: "left" } },
        { offset: 4.6, width: 0.8, door: { hinge: "start", swing: "left" } }, { offset: 7.6, width: 1.4 }] },
      { from: [4, 0], to: [4, 3.5] },
      { from: [6.5, 0], to: [6.5, 3.5] },
    ],
  }));
  const on = (p, polygon, edge, at, y = 0) => { root.add(fx.onWall(polygon, edge, at, p, { y })); return p; };
  const bed = on(fx.bed({ width: 1.6 }), room("Chambre"), 0, 2);
  const stands = [on(fx.nightstand(), room("Chambre"), 0, 0.9), on(fx.nightstand(), room("Chambre"), 0, 3.1)];
  const lamps = stands.map((s) => {
    const l = fx.fixture("globeTableLamp");
    l.position.set(s.position.x, 0.52, s.position.z);
    root.add(l);
    return l;
  });
  if (dressedNightstand) {
    const book = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.04, 0.15).translate(0, 0.02, 0), fx.finish.black());
    book.position.set(stands[0].position.x + 0.1, 0.521, stands[0].position.z + 0.08);
    book.userData = { kind: "furniture", name: "books", footprint: [0.2, 0.15] };
    root.add(book);
  }
  const tub = on(fx.bathtub({ length: 1.7, width: 0.75 }), room("Bain"), 0, 1.25);
  const stall = shower ? on(fx.shower({ width: 1.2, depth: 0.9, panel: 0.7, ...(shower === true ? {} : shower) }), room("Bain"), 1, 2.6) : null;
  const ladder = rail ? on(fx.towelRail({ width: 0.5, height: 0.9 }), room("Bain"), rail.edge, rail.at, rail.y) : null;
  const table = fx.diningSet({ length: 1.8, width: 0.9 });
  table.position.set(3, 0, 5.8);
  root.add(table);
  const sofa = on(fx.sofa({ width: 2.2 }), room("Séjour"), 2, 3, 0.015);
  const board = withBoard ? on(sideboard(), room("Séjour"), 3, 2.2) : null;
  root.updateMatrixWorld(true);
  return { root, bed, stands, lamps, tub, stall, ladder, table, sofa, board };
}

const held = (root, pred = () => true) => {
  const out = [];
  root.traverse((o) => { if (o.userData?.kind === "dressing" && o.userData.dressing && pred(o.userData)) out.push(o); });
  return out;
};
const at = (o) => o.getWorldPosition(new THREE.Vector3());
const inBox = (p, box, pad = 0) => p.x > box.min.x - pad && p.x < box.max.x + pad && p.z > box.min.z - pad && p.z < box.max.z + pad;

test("the dressing is one group, the house group's last child; nothing of the scene is hidden or reordered", () => {
  globalThis.__housekitSeed = "dress";
  const { root } = flat();
  const before = [...root.children];
  const visible = [];
  root.traverse((o) => { if (o.visible) visible.push(o); });
  const done = dressRooms(root);
  assert.ok(done.pieces > 6, `pieces: ${JSON.stringify(done)}`);
  assert.equal(root.children.length, before.length + 1);
  before.forEach((c, i) => assert.equal(root.children[i], c, "the scene's own children keep their order (the export's node ids)"));
  assert.equal(root.children.at(-1).userData.kind, "dressing");
  assert.equal(root.userData.kitDressing, 1, "the photo service leaves these rules to the kit");
  assert.ok(visible.every((o) => o.visible), "nothing hidden");
  for (const h of held(root)) assert.ok(h.userData.room, `${h.userData.dressing} in a room`);
});

test("a nightstand: its lamp at the back corner away from the bed, books or something small at the front on the bed's side", () => {
  globalThis.__housekitSeed = "dress";
  const { root, bed, stands, lamps } = flat();
  const was = lamps.map((l) => at(l));
  dressRooms(root);
  const bx = at(bed).x;
  stands.forEach((s, i) => {
    const box = new THREE.Box3().setFromObject(s), c = box.getCenter(new THREE.Vector3()), side = Math.sign(bx - c.x);
    const now = at(lamps[i]);
    assert.ok((now.x - c.x) * side < 0, `lamp ${i} away from the bed: ${now.x.toFixed(2)} (stand at ${c.x.toFixed(2)})`);
    assert.ok(now.z < was[i].z, `lamp ${i} to the back (the wall at z = 0)`);
    assert.ok(Math.abs(now.y - was[i].y) < 1e-9, "at the same height");
    const on = held(root, (u) => u.room === "Chambre").filter((h) => inBox(at(h), box, 0.01) && at(h).y > box.max.y - 0.02);
    assert.ok(on.length >= 1, `something on nightstand ${i}`);
    for (const h of on.filter((o) => o.userData.made === "books")) {
      assert.match(h.userData.arg, /^\d-\d-\d$/, "the covers");
      assert.ok((at(h).x - c.x) * side > 0, "the books on the bed's side");
    }
  });
});

test("a nightstand the scene dressed itself is left as it is", () => {
  globalThis.__housekitSeed = "dress";
  const { root, stands, lamps } = flat({ dressedNightstand: true });
  const was = at(lamps[0]);
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(stands[0]);
  assert.equal(held(root).filter((h) => inBox(at(h), box, 0.01) && at(h).y > 0.4).length, 0);
  assert.ok(at(lamps[0]).distanceTo(was) < 1e-9, "its lamp stays");
});

test("a dining table: up to three things on its centre line, on its top, apart", () => {
  for (const seed of ["a", "b", "c", "d"]) {
    globalThis.__housekitSeed = seed;
    resetObjects();
    const { root, table } = flat();
    dressRooms(root);
    const top = 0.75;
    const on = held(root, (u) => u.room === "Séjour").filter((h) => Math.abs(at(h).y - top) < 0.01 && inBox(at(h), new THREE.Box3(
      new THREE.Vector3(2.55, 0, 4.9), new THREE.Vector3(3.45, 1, 6.7))));
    const centre = on.filter((h) => h.userData.made !== "runner" && h.userData.made !== "napkin");
    assert.ok(centre.length >= 1 && centre.length <= 3, `${seed}: ${centre.map((h) => h.userData.dressing)}`);
    for (const h of centre) assert.ok(Math.abs(at(h).x - at(table).x) < 0.01, `${seed}: ${h.userData.dressing} on the centre line`);
    const zs = centre.map((h) => at(h).z).sort((a, b) => a - b);
    for (let i = 1; i < zs.length; i++) assert.ok(zs[i] - zs[i - 1] > 0.15, `${seed}: apart`);
    const runner = on.find((h) => h.userData.made === "runner");
    if (runner) assert.match(runner.userData.arg, /^30-1\d\d$/, "a runner 30 cm wide along the table");
  }
});

test("a dining table's plates get a napkin each, beside the plate on the table, its length toward the centre line", () => {
  for (const seed of ["a", "b", "c", "d"]) {
    globalThis.__housekitSeed = seed;
    resetObjects();
    const { root } = flat();
    const plates = [5.3, 6.3].map((z) => {
      const p = new THREE.Group();
      p.add(new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.1, 0.02, 24).translate(0, 0.01, 0), fx.finish.oak()));
      p.userData = { kind: "furniture", name: "plate", footprint: [0.24, 0.24] };
      p.position.set(2.75, 0.75, z);
      root.add(p);
      return p;
    });
    root.updateMatrixWorld(true);
    dressRooms(root);
    const napkins = held(root, (u) => u.made === "napkin");
    assert.equal(napkins.length, plates.length, `${seed}: one napkin per plate`);
    for (const p of plates) {
      const n = napkins.find((q) => Math.abs(at(q).x - at(p).x) < 0.01 && Math.abs(Math.abs(at(q).z - at(p).z) - 0.197) < 0.01);
      assert.ok(n, `${seed}: a napkin beside the plate at z ${at(p).z}: ${napkins.map((q) => at(q).toArray().map((v) => v.toFixed(2)))}`);
      assert.ok(Math.abs(at(n).y - 0.7505) < 0.002, `${seed}: on the table top, not the plate`);
      const along = new THREE.Vector3(0, 0, 1).applyQuaternion(n.getWorldQuaternion(new THREE.Quaternion()));
      assert.ok(Math.abs(along.x) > 0.95, `${seed}: across the table (the plates are west of its centre line)`);
    }
  }
});

test("a plate near the table's edge: its napkin beside it all on the top, moved in", () => {
  globalThis.__housekitSeed = "a";
  const { root } = flat();
  const plates = [[2.68, 5.3], [3.32, 6.3]].map(([x, z]) => {
    const p = new THREE.Group();
    p.add(new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.1, 0.02, 24).translate(0, 0.01, 0), fx.finish.oak()));
    p.userData = { kind: "furniture", name: "plate", footprint: [0.24, 0.24] };
    p.position.set(x, 0.75, z);
    root.add(p);
    return p;
  });
  root.updateMatrixWorld(true);
  dressRooms(root);
  const napkins = held(root, (u) => u.made === "napkin");
  assert.equal(napkins.length, 2);
  for (const p of plates) {
    const n = napkins.find((q) => Math.abs(Math.abs(at(q).z - at(p).z) - 0.197) < 0.01);
    assert.ok(n, `beside the plate at ${at(p).x}: ${napkins.map((q) => at(q).toArray().map((v) => v.toFixed(3)))}`);
    assert.ok(Math.abs(at(n).y - 0.7505) < 0.002, "on the table top");
    assert.ok(Math.abs(at(n).x - 3) + 0.11 <= 0.45 - 0.02 + 0.011, `its end on the top: ${at(n).x.toFixed(3)}`);
    assert.ok(Math.abs(at(n).x - 3) < Math.abs(at(p).x - 3), "moved toward the centre line");
  }
});

test("a napkin laid on a plate is not what the plate stands on: on a table taller than asked, the audit finds the plates on its top (#134)", () => {
  globalThis.__housekitSeed = "a";
  const { root, table } = flat();
  // a catalogue table 1.5 cm taller than the 75 cm the scene asked for, its plates on its own top as a scene seats them
  table.scale.y = 0.765 / 0.75;
  root.updateMatrixWorld(true);
  const top = 0.765;
  // three plates close together: the middle one has no room for its napkin beside it and gets it on top
  const plates = [5.5, 5.8, 6.1].map((z) => {
    const p = new THREE.Group();
    p.add(new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.1, 0.02, 24).translate(0, 0.01, 0), fx.finish.oak()));
    p.userData = { kind: "furniture", name: "plate", footprint: [0.24, 0.24] };
    p.position.set(2.75, top, z);
    root.add(p);
    return p;
  });
  root.updateMatrixWorld(true);
  dressRooms(root);
  const napkins = held(root, (u) => u.made === "napkin");
  assert.equal(napkins.length, 3);
  const laid = napkins.filter((n) => Math.abs(at(n).z - 5.8) < 0.01 && Math.abs(at(n).x - 2.75) < 0.01);
  assert.equal(laid.length, 1, `a napkin on the middle plate: ${napkins.map((q) => at(q).toArray().map((v) => v.toFixed(3)))}`);
  assert.ok(Math.abs(at(laid[0]).y - (top + 0.0205)) < 0.002, "on the plate, not the table");
  // what the dressing laid still holds its own: stems in one of its vases stand on the vase
  const vase = new THREE.Group();
  vase.userData = { kind: "dressing", dressing: "vase", room: "Séjour" };
  vase.position.set(7, 0, 5.8);
  vase.add(new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.3, 16).translate(0, 0.15, 0), fx.finish.oak()));
  const stems = new THREE.Group();
  stems.userData = { kind: "furniture", name: "stems", footprint: [0.1, 0.1] };
  stems.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.4, 0.1).translate(0, 0.2, 0), fx.finish.oak()));
  stems.position.y = 0.3;
  vase.add(stems);
  root.children.at(-1).add(vase);
  const bad = layout(root).findings.filter((f) => ["plate", "stems"].includes(f.piece) || /"(plate|stems)"/.test(f.text));
  assert.deepEqual(bad.map((f) => f.text), []);
});

test("a bare sofa gets cushions against its back; a sofa the house style dressed, none", () => {
  globalThis.__housekitSeed = "dress";
  const { root, sofa } = flat();
  interior.roomDetails(root); // scandinavian: no sofa dressing
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(sofa);
  const cushions = held(root, (u) => u.dressing === "cushion");
  assert.ok(cushions.length >= 2, `cushions: ${cushions.length}`);
  for (const c of cushions) {
    const p = at(c);
    assert.ok(inBox(p, box) && p.y > 0.4 && p.y < 0.6, `on the seat: ${p.toArray().map((v) => v.toFixed(2))}`);
    assert.ok(p.z > box.max.z - 0.6, "against the back (the wall at z = 8)");
    assert.ok(c.userData.model, "a catalogue cushion");
  }
  const xs = cushions.map((c) => at(c).x), mid = (box.min.x + box.max.x) / 2;
  assert.ok(xs.some((x) => x < mid) && xs.some((x) => x > mid), "at both ends");

  setHouseStyle({ style: "contemporary" });
  resetObjects();
  const olive = flat();
  interior.roomDetails(olive.root);
  dressRooms(olive.root);
  assert.equal(held(olive.root, (u) => u.dressing === "cushion" || u.made === "sofathrow").length, 0, "dressed by the style");
});

// a 2.2 m sofa whose arms stand 17 cm over its 45 cm seat
function armedSofa() {
  const g = new THREE.Group(), fab = fx.finish.fabric();
  const box = (w, h, d, x, z) => g.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, d).translate(x, h / 2, z), fab));
  box(1.9, 0.45, 0.9, 0, 0);
  box(1.9, 0.8, 0.2, 0, -0.35);
  for (const s of [-1, 1]) box(0.15, 0.62, 0.9, s * 1.025, 0);
  g.userData = { kind: "furniture", name: "sofa", footprint: [2.2, 0.9] };
  return g;
}

test("now and then a throw over the sofa's far arm, measured for the photo's own", () => {
  const throws = [];
  for (const seed of "abcdefghijkl") {
    globalThis.__housekitSeed = seed;
    resetObjects();
    const root = new THREE.Group();
    root.add(interior.floorPlan({ rooms: [ROOMS[3]] }));
    const sofa = fx.onWall(room("Séjour"), 2, 5, armedSofa());
    root.add(sofa);
    dressRooms(root);
    throws.push(...held(root, (u) => u.made === "sofathrow"));
  }
  assert.ok(throws.length >= 3 && throws.length < 12, `throws: ${throws.length}`);
  for (const t of throws) {
    assert.equal(t.userData.arg, "15-62-45", "arm width, arm height, seat height (cm)");
    assert.ok(Math.abs(Math.abs(at(t).x - 5) - 0.95) < 0.02 && Math.abs(at(t).y) < 1e-6, `at an arm's inner face: ${at(t).toArray()}`);
    assert.equal(t.userData.side ?? 1, -Math.sign(at(t).x - 5), "the sofa faces north: its left arm (side -1) is to the east");
  }
});

test("a sideboard: something tall at one end, books at the other, nothing over its edges", () => {
  globalThis.__housekitSeed = "dress";
  const { root, board } = flat();
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(board);
  const on = held(root).filter((h) => inBox(at(h), box, 0.001) && Math.abs(at(h).y - 0.751) < 0.01);
  assert.ok(on.length >= 2, `on the sideboard: ${on.map((h) => h.userData.dressing)}`);
  assert.ok(on.some((h) => h.userData.made === "books"));
  assert.ok(on.some((h) => ["pot-plant", "vase"].includes(h.userData.dressing)));
});

test("a living room without low storage gets the style's sideboard on a free wall, its top dressed", () => {
  for (const style of ["scandinavian", "contemporary"]) {
    setHouseStyle({ style });
    for (const seed of ["a", "b"]) {
      globalThis.__housekitSeed = seed;
      resetObjects();
      const { root, table, sofa } = flat({ board: false });
      const done = dressRooms(root);
      const boards = held(root, (u) => u.dressing === "sideboard");
      assert.equal(done.addedSideboards, 1, `${style} ${seed}: ${JSON.stringify(done)}`);
      assert.equal(boards.length, 1);
      const [b] = boards, o = OBJECTS.find((q) => q.id === b.userData.model);
      assert.ok(o && o.role === "sideboard" && o.styles.includes(style), `${style}: the style's catalogue sideboard`);
      assert.equal(b.userData.room, "Séjour");
      assert.ok(b.userData.furniture, "furniture the layout audit reads");
      const [w, d, h] = o.size;
      assert.ok(w >= 1 && w <= 2.1 && d >= 0.25 && d <= 0.6 && h >= 0.55 && h <= 1, `${o.size}`);
      // its footprint and the 0.9 m before it, in the room, clear of the doors and the furniture
      b.updateMatrixWorld(true);
      const pt = (u, v) => new THREE.Vector3(u, 0, v).applyMatrix4(b.matrixWorld);
      const boxes = [table, sofa].map((p) => new THREE.Box3().setFromObject(p));
      const doors = [[2.6, 3.5], [4.6, 5.4], [7.6, 9.0]]; // the partition's openings along z = 3.5
      const fromDoor = (p) => Math.min(...doors.map(([x0, x1]) => Math.hypot(Math.max(x0 - p.x, 0, p.x - x1), p.z - 3.5)));
      for (let u = -w / 2; u <= w / 2 + 1e-9; u += w / 6) {
        for (let v = -d / 2; v <= d / 2 + 0.9; v += 0.1) {
          const p = pt(u, v);
          assert.ok(p.x >= -0.01 && p.x <= 10.01 && p.z >= 3.49 && p.z <= 8.01, `${style} ${seed}: in the room: ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
          assert.ok(!boxes.some((bx) => inBox(p, bx)), `${style} ${seed}: clear at ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
          if (v <= d / 2) assert.ok(fromDoor(p) >= 0.9 - 0.02, `${style} ${seed}: clear of the doors: ${fromDoor(p).toFixed(2)}`);
        }
      }
      const back = pt(0, -d / 2 - 0.02), edge = Math.min(back.x, 10 - back.x, back.z - 3.5, 8 - back.z);
      assert.ok(edge < 0.03, `${style} ${seed}: its back against a wall: ${edge.toFixed(3)}`);
      const top = held(root, (u) => u.room === "Séjour").filter((q) => Math.abs(at(q).y - (at(b).y + h + 0.001)) < 0.002);
      assert.ok(top.some((q) => q.userData.made === "books"), `${style} ${seed}: books on it`);
      // drawn (the catalogue model stands in as its box), the layout audit reads it and finds nothing wrong with it
      b.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, d).translate(0, h / 2, 0), fx.finish.oak()));
      root.updateMatrixWorld(true);
      assert.ok(readPieces(root).some((p) => p.obj === b && p.type === "cabinet"));
      const bad = layout(root).findings.filter((f) => f.piece === "sideboard" || f.text.includes('"sideboard"'));
      assert.deepEqual(bad.map((f) => f.text), [], `${style} ${seed}`);
    }
  }
});

test("a room with its own sideboard, or no free wall, gets none", () => {
  globalThis.__housekitSeed = "dress";
  const { root } = flat();
  assert.equal(dressRooms(root).addedSideboards, 0);
  assert.equal(held(root, (u) => u.dressing === "sideboard").length, 0);
  const polygon = [[0, 0], [3, 0], [3, 3], [0, 3]];
  const walls = [{ a: [0, -0.05], b: [3, -0.05], t: 0.1 }, { a: [3.05, 0], b: [3.05, 3], t: 0.1 }, { a: [3, 3.05], b: [0, 3.05], t: 0.1 }, { a: [-0.05, 3], b: [-0.05, 0], t: 0.1 }];
  const size = { w: 1.4, d: 0.4, h: 0.75 };
  assert.ok(boardSpot({ polygon, walls, ...size }), "a free room takes one");
  const windows = [[0, 1.5], [1.5, 0], [3, 1.5], [1.5, 3]].map(([x, z]) => ({ a: [x - (z % 3 ? 0 : 0.5), z - (z % 3 ? 0.5 : 0)], b: [x + (z % 3 ? 0 : 0.5), z + (z % 3 ? 0.5 : 0)], y0: 1.0 }));
  assert.equal(boardSpot({ polygon, walls, windows, ...size }), null, "a window on every wall");
  assert.equal(boardSpot({ polygon, walls, doors: [{ a: [1.1, 0], b: [1.9, 0] }, { a: [1.1, 3], b: [1.9, 3] }, { a: [0, 1.1], b: [0, 1.9] }, { a: [3, 1.1], b: [3, 1.9] }], ...size }),
    null, "a door in the middle of every wall");
  assert.equal(boardSpot({ polygon, walls: walls.slice(0, 1), boxes: [{ rect: [0.5, 0.5, 2.5, 2.5], y0: 0, y1: 0.45 }], ...size }), null,
    "one wall, a low table 0.5 m before it");
  const spot = boardSpot({ polygon, walls, keepOut: [{ rect: [0, 0, 3, 0.8] }, { rect: [0, 0, 0.8, 3] }], ...size });
  assert.ok(spot && spot.x > 1.1 + 0.2 && spot.z > 1.1 + 0.2, `away from the stair: ${JSON.stringify(spot)}`);
});

test("the floor: accents against the walls, clear of the doors and the furniture, more in a larger room", () => {
  globalThis.__housekitSeed = "dress";
  const { root, table, sofa, board, bed } = flat();
  dressRooms(root);
  const floor = held(root, (u) => ["floor-plant", "vase", "pouf", "basket"].includes(u.dressing)).filter((h) => at(h).y < 0.01);
  const living = floor.filter((h) => h.userData.room === "Séjour"), bedroom = floor.filter((h) => h.userData.room === "Chambre");
  assert.ok(living.length >= 1 && living.length <= 3, `living: ${living.length}`);
  assert.ok(bedroom.length <= 2, `bedroom: ${bedroom.length}`);
  const boxes = [table, sofa, board, bed].map((p) => new THREE.Box3().setFromObject(p));
  const doors = [[3.05, 3.5], [4.9, 3.5], [8.3, 3.5]];
  for (const h of floor) {
    const p = at(h);
    assert.ok(!boxes.some((b) => inBox(p, b, 0.15)), `${h.userData.dressing} clear of the furniture at ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
    assert.ok(doors.every(([x, z]) => Math.hypot(p.x - x, p.z - z) > 0.9), `${h.userData.dressing} clear of the doors`);
    const poly = ROOMS.find((r) => r.name === h.userData.room).polygon, xs = poly.map((q) => q[0]), zs = poly.map((q) => q[1]);
    const edge = Math.min(p.x - Math.min(...xs), Math.max(...xs) - p.x, p.z - Math.min(...zs), Math.max(...zs) - p.z);
    assert.ok(edge < 0.6, `${h.userData.dressing} against a wall: ${edge.toFixed(2)}`);
  }
});

test("floorSpots: corners first, never in a door's way, in furniture or before a low window; an open side is no wall", () => {
  const polygon = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const walls = [{ a: [0, -0.05], b: [4, -0.05], t: 0.1 }, { a: [4.05, 0], b: [4.05, 4], t: 0.1 }, { a: [-0.15, 0], b: [-0.15, 4], t: 0.3 }];
  const spots = floorSpots({ polygon, walls, boxes: [{ rect: [1.5, 0, 2.5, 0.6], y0: 0, y1: 0.8 }], doors: [{ a: [3.8, 0], b: [3.8, 0.9] }],
    windows: [{ a: [0, 1], b: [0, 2], y0: 0.4 }], r: 0.25, h: 1.2 });
  assert.ok(spots.length > 3);
  assert.ok(spots[0].corner, "a corner first");
  assert.ok(spots[0].x < 1 && spots[0].z < 1, `the corner away from the door: ${spots[0].x}, ${spots[0].z}`);
  for (const s of spots) {
    assert.ok(Math.hypot(s.x - 3.8, s.z - Math.min(0.9, Math.max(0, s.z))) >= 1.15 - 1e-9, `clear of the door: ${s.x}, ${s.z}`);
    assert.ok(!(s.x > 1.2 && s.x < 2.8 && s.z < 0.9), `clear of the box: ${s.x}, ${s.z}`);
    assert.ok(!(s.x < 0.6 && s.z > 0.7 && s.z < 2.3), `not before the window: ${s.x}, ${s.z}`);
    assert.ok(!(s.x > 0.8 && s.x < 3.2 && s.z > 3.3), `the south side has no wall: ${s.x}, ${s.z}`);
    assert.ok(!(s.corner && s.z > 3.3), `no corner on the open side: ${s.x}, ${s.z}`);
  }
});

// the points a towel bar's front reaches (8, 25, 40 cm out, across its 0.6 m) inside `box` (padded)
const reaches = (bar, box, pad = 0.02) => {
  const q = bar.getWorldQuaternion(new THREE.Quaternion());
  const out = new THREE.Vector3(0, 0, 1).applyQuaternion(q), across = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  return [-0.28, 0, 0.28].some((e) => [0.08, 0.25, 0.4].some((k) => inBox(at(bar).addScaledVector(across, e).addScaledVector(out, k - 0.075), box, pad)));
};

test("a bath: a towel on a bar on a free wall when it has no rail, not over the tub (#135)", () => {
  globalThis.__housekitSeed = "dress";
  const { root, tub } = flat();
  dressRooms(root);
  const [bar] = held(root, (u) => u.made === "rail");
  assert.ok(bar, "a towel bar");
  const p = at(bar);
  assert.ok(Math.abs(p.y - 1.2) < 1e-6 && p.x > 4 && p.x < 6.5 && p.z > 0 && p.z < 3.5, `in the bath at 1.2 m: ${p.toArray()}`);
  assert.ok(!reaches(bar, new THREE.Box3().setFromObject(tub)), `not over the tub: ${p.toArray().map((v) => v.toFixed(2))}`);
});

test("a towel rail hung over the tub: moved to the nearest free wall at load, the audit says where (#135)", () => {
  globalThis.__housekitSeed = "dress";
  const { root, tub, ladder } = flat({ rail: { edge: 0, at: 1.0, y: 0.6 } });
  const tubBox = new THREE.Box3().setFromObject(tub);
  const before = at(ladder);
  const done = dressRooms(root);
  assert.equal(done.rehung, 1, "one rail moved");
  const moved = ladder.userData.rehung;
  assert.equal(moved.over, "bathtub");
  assert.ok(Math.abs(moved.from[0] - before.x) < 0.05 && Math.abs(moved.bottom - 0.6) < 0.01, `where it was: ${JSON.stringify(moved)}`);
  const box = new THREE.Box3().setFromObject(ladder);
  const front = new THREE.Vector3(0, 0, 1).applyQuaternion(ladder.getWorldQuaternion(new THREE.Quaternion()));
  const ahead = box.clone().expandByVector(new THREE.Vector3(Math.abs(front.x) * 0.2, 0, Math.abs(front.z) * 0.2));
  assert.ok(!ahead.intersectsBox(tubBox), `nothing of the tub in front of it: ${box.min.toArray().map((v) => v.toFixed(2))}`);
  assert.ok(box.min.x > 3.99 && box.max.x < 6.51 && box.min.z > -0.01 && box.max.z < 3.51, "in the bath");
  const edge = Math.min(box.min.x - 4, 6.5 - box.max.x, box.min.z, 3.5 - box.max.z);
  assert.ok(edge < 0.02, `its back on a wall: ${edge.toFixed(3)}`);
  assert.ok(Math.abs(box.min.y - 0.6) < 0.01, `as high as it was (no window there): ${box.min.y}`);
  assert.ok(box.min.z > 0.85 || box.max.z < 3.5 - 0.9, "a door's width from the door on the south wall");
  const lines = layout(root).findings.filter((f) => f.kind === "fixture");
  assert.equal(lines.length, 1, lines.map((f) => f.text).join("\n"));
  assert.match(lines[0].text, /"towelRail" in "Bain" hung over "bathtub" at \[.*\]: the kit moved it to \[/);
});

test("a towel rail hung over the tub with no free wall stays: the audit tells the builder to move it (#135)", () => {
  globalThis.__housekitSeed = "dress";
  const { root, ladder } = flat({ rail: { edge: 0, at: 1.0, y: 0.6 } });
  // the bath's other walls taken by a long cabinet each, 1.2 m high
  const B = room("Bain");
  for (const [edge, w] of [[1, 3.5], [2, 2.5], [3, 3.5]]) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(w - 0.1, 1.2, 0.4).translate(0, 0.6, 0), fx.finish.oak()));
    g.userData = { kind: "furniture", name: "cabinet", footprint: [w - 0.1, 0.4] };
    root.add(fx.onWall(B, edge, w / 2, g));
  }
  root.updateMatrixWorld(true);
  const before = at(ladder);
  assert.equal(dressRooms(root).rehung, 0);
  assert.ok(at(ladder).distanceTo(before) < 1e-9, "where it was");
  const lines = layout(root).findings.filter((f) => f.kind === "fixture");
  assert.ok(lines.some((f) => /"towelRail" in "Bain" hangs over "bathtub": its front covers/.test(f.text)), lines.map((f) => f.text).join("\n"));
});

test("a walk-in shower: a towel over its glass panel's top, the room side longer", () => {
  globalThis.__housekitSeed = "dress";
  const { root, stall } = flat({ shower: true });
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(stall);
  const towels = held(root, (u) => u.made === "drape" && u.arg === "0.03");
  assert.equal(towels.length, 1, "one towel on the shower");
  assert.ok(!held(root, (u) => u.made === "rail").some((h) => inBox(at(h), box)), "no bar in the shower");
  const p = at(towels[0]);
  assert.ok(Math.abs(p.y - 2.012) < 0.01, `on the panel's top: ${p.y}`);
  assert.ok(inBox(p, box) && p.x < box.min.x + 0.1, `on the front panel (the shower faces west): ${p.toArray().map((v) => v.toFixed(2))}`);
  const room = new THREE.Vector3(0, 0, 1).applyQuaternion(towels[0].getWorldQuaternion(new THREE.Quaternion()));
  assert.ok(room.x < -0.99, "its longer side toward the room");
});

test("a walk-in shower with a narrow panel: a towel on a bar on its back wall, clear of the mixer and the hand shower (#135)", () => {
  globalThis.__housekitSeed = "dress";
  const { root, stall } = flat({ shower: { panel: 0.3 } });
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(stall);
  const bars = held(root, (u) => u.made === "rail");
  assert.equal(bars.length, 1, "one towel bar in the bath: the shower's");
  assert.equal(held(root, (u) => u.made === "drape" && u.arg === "0.03").length, 0, "no towel over the glass");
  const p = at(bars[0]);
  assert.ok(Math.abs(p.y - 1.2) < 1e-6, `at 1.2 m: ${p.y}`);
  assert.ok(Math.abs(p.x - (box.max.x - 0.075)) < 0.01 && p.z - 0.3 >= box.min.z && p.z + 0.3 <= box.max.z,
    `on the back wall (the shower faces west), within it: ${p.toArray().map((v) => v.toFixed(2))}`);
  const room = new THREE.Vector3(0, 0, 1).applyQuaternion(bars[0].getWorldQuaternion(new THREE.Quaternion()));
  assert.ok(room.x < -0.99, "its towel toward the shower");
  let fittings = 0;
  stall.traverse((m) => {
    if (!m.isMesh || m.material.transparent) return;
    const b = new THREE.Box3().setFromObject(m);
    if (b.max.x < box.max.x - 0.15 || b.max.y < 0.7 || b.min.y > 1.3) return;
    fittings++;
    assert.ok(b.min.z >= p.z + 0.3 + 0.05 || b.max.z <= p.z - 0.3 - 0.05, `5 cm clear of the bar: ${b.min.z.toFixed(2)}..${b.max.z.toFixed(2)}`);
  });
  assert.ok(fittings >= 3, `the mixer, the rail and the hose: ${fittings}`);
});

test("a walk-in shower too narrow for a bar beside its fittings: no bar in it, one on a free wall of the room (#135)", () => {
  globalThis.__housekitSeed = "dress";
  const { root, stall, tub } = flat({ shower: { panel: 0.3, width: 1.0 } });
  dressRooms(root);
  const box = new THREE.Box3().setFromObject(stall);
  const bars = held(root, (u) => u.made === "rail");
  assert.equal(bars.length, 1, "one towel bar in the bath");
  assert.ok(!inBox(at(bars[0]), box, 0.05), `not in the shower: ${at(bars[0]).toArray().map((v) => v.toFixed(2))}`);
  assert.ok(!reaches(bars[0], box) && !reaches(bars[0], new THREE.Box3().setFromObject(tub)), "nor over the shower or the tub");
});

test("the same scene draws the same dressing", () => {
  const plan = () => {
    globalThis.__housekitSeed = "same";
    resetObjects();
    const { root } = flat();
    dressRooms(root);
    return held(root).map((h) => `${h.userData.dressing}:${h.userData.arg ?? h.userData.model ?? ""}@${at(h).toArray().map((v) => v.toFixed(3))}`);
  };
  assert.deepEqual(plan(), plan());
});

test("a living room without a large picture gets one over its sofa, on solid wall; one that has it, none (#119)", async () => {
  globalThis.__housekitSeed = "dress";
  const { root, sofa } = flat();
  dressRooms(root);
  const art = held(root, (u) => u.dressing === "art" && u.room === "Séjour");
  assert.ok(art.length >= 1, "a print");
  const over = art.find((h) => Math.abs(at(h).x - at(sofa).x) < 0.05);
  const box = new THREE.Box3().setFromObject(over), seat = new THREE.Box3().setFromObject(sofa);
  assert.ok(box.min.y > seat.max.y + 0.1, "above the sofa's back");
  assert.ok(box.max.x - box.min.x >= 0.6, "centred on it");
  const ids = art.map((h) => h.userData.art);
  assert.equal(new Set(ids).size, ids.length, "no print twice");
  resetObjects();
  setHouseStyle({ statement: "none" });
  const plain = flat();
  dressRooms(plain.root);
  assert.equal(held(plain.root, (u) => u.dressing === "art").length, 0, "a house can say none");
});

test("a statement room's longest bare wall takes a round mirror or a print, clear of the windows, doors and pictures (#119)", () => {
  for (const [name, what] of [["brass-discs", "mirror"], ["brass-globes", "art"]]) {
    globalThis.__housekitSeed = "dress";
    resetObjects();
    setHouseStyle({ statement: { default: "none", living: name } });
    const { root } = flat();
    dressRooms(root);
    const hung = held(root, (u) => ["art", "mirror"].includes(u.dressing) && u.room === "Séjour");
    assert.ok(hung.some((h) => h.userData.dressing === what), `${name}: ${hung.map((h) => h.userData.dressing)}`);
    const boxes = hung.map((h) => new THREE.Box3().setFromObject(h));
    boxes.forEach((b, i) => {
      assert.ok(b.min.x > -0.05 && b.max.x < 10.05 && b.min.z > 3.45 && b.max.z < 8.05, "in the room");
      boxes.slice(i + 1).forEach((c) => assert.ok(!b.intersectsBox(c), `${name}: two apart`));
      for (const [x0, x1] of [[2.6, 3.5], [4.6, 5.4], [7.6, 9.0]]) assert.ok(b.min.z > 3.7 || b.max.x < x0 || b.min.x > x1, "not over a door");
    });
  }
});

test("a statement mirror hangs over a console where one fits: against the wall, clear of the furniture, doors and stairs (#119)", () => {
  const build = (extra) => {
    globalThis.__housekitSeed = "dress";
    resetObjects();
    setHouseStyle({ statement: { default: "none", living: "brass-discs" } });
    const { root } = flat();
    extra?.(root);
    dressRooms(root);
    const [console_] = held(root, (u) => u.dressing === "console"), [mirror] = held(root, (u) => u.dressing === "mirror");
    return { root, console_, mirror };
  };
  const { root, console_, mirror } = build();
  assert.ok(console_, "a console");
  const c = new THREE.Box3().setFromObject(console_), m = new THREE.Box3().setFromObject(mirror);
  assert.ok(m.min.y > c.max.y + 0.1, "the mirror clears its top");
  const mid = (b) => b.getCenter(new THREE.Vector3());
  assert.ok(Math.hypot(mid(c).x - mid(m).x, mid(c).z - mid(m).z) < 0.25, "the mirror is centred on it");
  root.traverse((o) => {
    if (o.userData?.kind !== "furniture" || o.userData.dressing || o.userData.hang || /rug/i.test(o.userData.name ?? "")) return;
    assert.ok(!new THREE.Box3().setFromObject(o).intersectsBox(c), `clear of ${o.userData.name}`);
  });
  const shell = (name, size, at) => (r) => {
    const g = new THREE.Group();
    g.name = name;
    const box = new THREE.Mesh(new THREE.BoxGeometry(...size));
    box.position.set(...at);
    g.add(box);
    r.add(g);
  };
  assert.ok(build(shell("house with stairs", [12, 5, 10], [5, 2.5, 4])).console_, "a whole house named after its stairs blocks nothing");
  const p = mid(c), again = build(shell("stair", [3.2, 1, 3.2], [p.x, 0.5, p.z])).console_;
  assert.ok(!again || !new THREE.Box3().setFromObject(again).containsPoint(p), "never in a stair's way");
});

test("a floor lamp standing in a basket is moved beside it; one standing free stays (#119)", () => {
  const build = (off) => {
    globalThis.__housekitSeed = "dress";
    const { root } = flat();
    const basket = fx.laundryBasket({ diameter: 0.28, height: 0.38 }), lamp = fx.fixture("globeFloorLamp");
    basket.position.set(9.6, 0, 7.6);
    lamp.position.set(9.6 - off, 0, 7.6);
    root.add(basket, lamp);
    root.updateMatrixWorld(true);
    return { done: dressRooms(root), basket: new THREE.Box3().setFromObject(basket), lamp: at(lamp), foot: lamp.userData.footprint[0] / 2 };
  };
  const { done, basket, lamp, foot } = build(0.05);
  assert.equal(done.floorLamps, 1);
  const gap = Math.hypot(Math.max(basket.min.x - lamp.x, 0, lamp.x - basket.max.x), Math.max(basket.min.z - lamp.z, 0, lamp.z - basket.max.z));
  assert.ok(gap >= foot, `its foot clears the basket: ${gap.toFixed(2)}`);
  assert.ok(gap < 0.4, "beside it");
  assert.ok(lamp.x < 10 && lamp.z < 8 && lamp.y === 0, "on the room's floor");
  const free = build(0.6);
  assert.equal(free.done.floorLamps, 0);
  assert.ok(Math.abs(free.lamp.x - 9.0) < 1e-9, "a free lamp stays");
});
