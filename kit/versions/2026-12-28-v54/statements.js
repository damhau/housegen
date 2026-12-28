// housekit statement pieces (#119): what a room is remembered by, named per room use by the house's style (styles.js
// "statement"): a chandelier for the living room, the dining room and each unit's main bedroom, and large wall art.
//   - the chandeliers the scene hung there (CHANDELIERS) keep their own shape and size and take the statement's finish;
//     a single pendant, the only one of its room, becomes the statement's chandelier at the height it hung to.
//     A finish the piece, the room or the house names itself stays;
//   - a room without a large picture gets one over its sofa, its bed or its sideboard (dressing.js), its longest bare
//     stretch of wall a large print or a round mirror (`wall`), and a sideboard with nothing on the wall above it a
//     print leaning there.
// Before #119 every one of these fixtures was drawn as a small catalogue pendant (#102).

import * as THREE from "three";
import { roomOf, roomsOf } from "./decor.js";
import { polygonArea } from "./interior.js";
import { pieceType } from "./layout.js";
import { fixture } from "./lighting.js";
import { finishes, metal, partMaterial, WOODS } from "./lighting-parts.js";
import { flatOf } from "./plan2d.js";
import { entry, look, ownLook } from "./styles.js";

/** Fixture families that are a statement by themselves. */
export const CHANDELIERS = new Set(["discArms", "frameGlobes", "facetedCluster", "barCluster", "ledRing", "linearPendant"]);
const SINGLES = new Set(["globePendant", "domePendant"]);

/**
 * What a style names per room use: the chandelier (`light` a family, its `options`), its `finish`, large `art` or not,
 * and what hangs on the room's longest bare `wall` ("print", "mirror" or nothing).
 */
export const STATEMENTS = {
  none: null,
  "brass-discs": { light: "discArms", finish: "brass", options: { arms: 3, span: 1.1, d: 0.21 }, art: true, wall: "mirror" },
  "brass-globes": { light: "frameGlobes", finish: "brass", options: { length: 1.1, depth: 0.34 }, art: true, wall: "print" },
  "brass-cluster": { light: "facetedCluster", finish: "brass", options: { n: 9, spread: 0.8, size: 0.22 }, art: true, wall: "print" },
  "brass-ring": { light: "ledRing", finish: "brass", options: { d: 0.85 }, art: true },
};

const DOUBLE_BED = 1.35; // interior.js: a bed this wide or wider

/** The rooms that take a statement: [{ plan, room, spec }], the living and dining rooms and each unit's main bedroom. */
export function statementRooms(root) {
  const plans = roomsOf(root), beds = new Set();
  root.traverse((o) => {
    const u = o.userData ?? {};
    if (u.kind === "furniture" && pieceType(String(u.name ?? "")) === "bed" && (u.footprint?.[0] ?? 0) >= DOUBLE_BED) beds.add(roomOf(plans, o));
  });
  const main = new Map();
  for (const room of beds) {
    if (room?.use !== "bedroom") continue;
    const unit = flatOf(room.name), best = main.get(unit);
    if (!best || polygonArea(room.polygon) > polygonArea(best.polygon)) main.set(unit, room);
  }
  const out = [];
  for (const plan of plans) {
    for (const room of plan.userData.rooms ?? []) {
      const kind = room.use === "bedroom" ? (main.get(flatOf(room.name)) === room ? "bedroom" : null)
        : ["living", "dining"].includes(room.use) ? room.use : null;
      const spec = kind && entry(STATEMENTS, "statement", { room: room.name, kind });
      if (spec) out.push({ plan, room, spec });
    }
  }
  return out;
}

function edgeDistance([x, z], poly) {
  return Math.min(...poly.map(([ax, az], i) => {
    const [bx, bz] = poly[(i + 1) % poly.length], dx = bx - ax, dz = bz - az, l = dx * dx + dz * dz;
    const t = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
    return Math.hypot(x - ax - t * dx, z - az - t * dz);
  }));
}

/** The chandeliers of the scene's statement rooms: [[fixture, spec, room, whether it becomes another one]]. */
export function statementLights(root) {
  const plans = roomsOf(root), hung = new Map(), out = [];
  root.traverse((o) => {
    const u = o.userData ?? {};
    if (!u.fixture || !u.hang || u.model || !(CHANDELIERS.has(u.fixture.family) || SINGLES.has(u.fixture.family))) return;
    const room = roomOf(plans, o);
    if (room) hung.set(room, [...(hung.get(room) ?? []), o]);
  });
  for (const { plan, room, spec } of statementRooms(root)) {
    const lights = hung.get(room) ?? [];
    const own = lights.filter((f) => CHANDELIERS.has(f.userData.fixture.family));
    if (own.length) out.push(...own.map((f) => [f, spec, room, false]));
    else if (lights.length === 1) {
      const [f] = lights, p = plan.worldToLocal(f.getWorldPosition(new THREE.Vector3()));
      const wide = Math.max(spec.options.span ?? 0, spec.options.length ?? 0, spec.options.spread ?? 0, spec.options.d ?? 0);
      if (ownLook("lamps", room.name) === undefined && edgeDistance([p.x, p.z], room.polygon) >= wide / 2 + 0.3) out.push([f, spec, room, true]);
    }
  }
  return out;
}

/** Draw a statement light (statementLights): refinished, or the statement's chandelier in the fixture's place. */
export function statementInto([f, spec, room, other]) {
  const { fixture: was, height } = f.userData;
  const usual = look("fixtures", { room: room.name, kind: was.family });
  const chosen = ownLook("fixtures", room.name) !== undefined || was.finish !== (typeof usual === "object" ? usual.finish : usual);
  const finish = chosen ? was.finish : spec.finish;
  if (other) {
    const next = fixture(spec.light, { ...spec.options, drop: height, over: was.role === "accent", finish });
    // a family longer than the pendant was would hang into the way
    if (next.userData.height <= height + 0.2) {
      for (const c of [...f.children]) f.remove(c);
      for (const c of [...next.children]) f.add(c);
      f.userData = { ...f.userData, ...next.userData };
    }
  }
  if (!chosen) {
    const parts = new Set([...Object.keys(finishes).map(metal), ...WOODS.map(partMaterial)]);
    f.traverse((m) => { if (m.isMesh && parts.has(m.material)) m.material = metal(finish); });
    f.userData.fixture = { ...f.userData.fixture, finish };
  }
  f.userData.statement = true;
}

export default { STATEMENTS, CHANDELIERS, statementRooms, statementLights, statementInto };
