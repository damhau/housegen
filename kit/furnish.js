// housekit/furnish — furniture for interiors: a few scanned models (Poly Haven, CC0) and parametric
// pieces built here (sofa, bed, dining set, wardrobe, kitchen run, bathroom), in one light
// Scandinavian style: light oak, white lacquer, grey and sand textiles.
//
// The bath and kitchen fittings and the bedding are the house style's (styles.js) unless a piece names its own.
//
// Every piece has its origin at the bottom centre and FACES +z (its back at z = -depth/2).
// `onWall(room, edge, at, piece)` puts a piece with its back against a wall of a room polygon,
// facing into the room; `place(piece, [x, z], rotationY)` puts it anywhere.
// Pieces are tagged userData.kind = "furniture" with their name and footprint (w × d).

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { WALL_TILES, finishMaterial, metricUV, tileMaterial, track, wallTileMaterial } from "./finishes.js";
import * as lighting from "./lighting.js";
import { OBJECTS } from "./objects.js";
import { entry, look, styleName } from "./styles.js";

// --------------------------------------------------------------------------
// Materials
// --------------------------------------------------------------------------

const _mats = new Map();
function m(key, make) {
  if (!_mats.has(key)) _mats.set(key, make());
  return _mats.get(key);
}
// textured when the finishes are loaded (finishes.loadFinishes), plain colours otherwise
export const finish = {
  // the veneer is nearly white: a honey tint gives the light oak of Scandinavian furniture
  oak: (tint = "#dcb98c") => finishMaterial("oak", { color: tint, roughness: 0.9 })
    ?? m(`oak:${tint}`, () => new THREE.MeshStandardMaterial({ color: "#d2b48a", roughness: 0.62 })),
  lacquer: (color = "#f2f1ed") => m(`lacquer:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 0.42 })),
  // the mélange's own colour (a light grey) tinted by `color`
  fabric: (color = "#9a9c97") => finishMaterial("fabric-melange", { color: tintOf(color) })
    ?? m(`fabric:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 1 })),
  wool: (tint) => finishMaterial("fabric-wool", { color: tint })
    ?? m(`wool:${tint}`, () => new THREE.MeshStandardMaterial({ color: tint ?? "#8f9a90", roughness: 1 })),
  linen: (tint = "#f5f3ee") => finishMaterial("linen", { color: tint, scale: 1.5 })
    ?? m(`linen:${tint}`, () => new THREE.MeshStandardMaterial({ color: tint ?? "#f3f1ea", roughness: 0.95 })),
  weave: (color = "#d8d2c5") => finishMaterial("cotton-weave", { color, scale: 2 })
    ?? m(`weave:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 1 })),
  metal: (color = "#2d2f31") => m(`metal:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.7 })),
  steel: () => m("steel", () => new THREE.MeshStandardMaterial({ color: "#c9ccce", roughness: 0.25, metalness: 0.9 })),
  ceramic: () => m("ceramic", () => new THREE.MeshStandardMaterial({ color: "#fbfbf9", roughness: 0.15 })),
  stone: (color = "#e4e1db") => m(`stone:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 0.35 })),
  glass: () => m("glass", () => new THREE.MeshStandardMaterial({ color: "#dfe9ec", roughness: 0.05, transparent: true, opacity: 0.25 })),
  black: () => m("black", () => new THREE.MeshStandardMaterial({ color: "#1d1e1f", roughness: 0.3 })),
  // a silvered mirror: while walking it shows the room (kit/mirror.js finds it by its name), else
  // the environment (the room's light)
  mirror: () => m("mirror", () => new THREE.MeshStandardMaterial({ name: "mirror", color: "#e9eeee", roughness: 0.02, metalness: 1 })),
  // shower screens, clear: a dark green-grey that only dims what is behind it a little (a light one reads as a frosted
  // white panel over dark tiles), and its edges, where the glass's green shows
  showerGlass: () => m("showerGlass", () => new THREE.MeshStandardMaterial({ name: "shower glass", color: "#3f4d48", roughness: 0.04, transparent: true, opacity: 0.14, side: THREE.DoubleSide })),
  glassEdge: () => m("glassEdge", () => new THREE.MeshStandardMaterial({ name: "glass edge", color: "#8fa79e", roughness: 0.1, transparent: true, opacity: 0.6 })),
  chrome: () => m("chrome", () => new THREE.MeshStandardMaterial({ color: "#e6e8ea", roughness: 0.08, metalness: 1 })),
  towel: (color = "#ece8e0") => finishMaterial("cotton-weave", { color, scale: 0.6 })
    ?? m(`towel:${color}`, () => new THREE.MeshStandardMaterial({ color, roughness: 1 })),
};

const matteBlack = () => m("fittings-black", () => new THREE.MeshStandardMaterial({ name: "matte black", color: "#1c1c1c", roughness: 0.45, metalness: 0.35 }));
// brushed steel, rougher than the taps': a polished bowl mirrors the bright room and reads white
const brushedSteel = () => m("sink-steel", () => new THREE.MeshStandardMaterial({ color: "#878a8c", roughness: 0.55, metalness: 0.55 }));

/**
 * Bath and kitchen fittings by name (styles.js "fittings"): the metal of taps, mixers, the shower and the drains,
 * the kitchen mixer's, the flush plate and its buttons, a shower's linear drain; in a kitchen also the sink, the
 * hood's steel and the oven's handle.
 */
export const FITTINGS = {
  chrome: () => ({ metal: finish.chrome(), kitchen: finish.steel(), plate: finish.lacquer("#f4f3f0"), buttons: finish.chrome(), drain: finish.steel(),
    sink: brushedSteel(), hood: finish.metal("#b7babc"), appliance: finish.steel() }),
  // the interior pilot's: a matte plate, its buttons in a satin black chrome that catches the light; a black
  // composite sink
  black: () => ({ metal: matteBlack(), kitchen: matteBlack(), drain: matteBlack(),
    plate: m("plate-black", () => new THREE.MeshStandardMaterial({ name: "matte black plate", color: "#1b1b1b", roughness: 0.7, metalness: 0.1 })),
    buttons: m("buttons-black", () => new THREE.MeshStandardMaterial({ name: "satin black chrome", color: "#6e6e6e", roughness: 0.3, metalness: 0.55 })),
    sink: m("sink-black", () => new THREE.MeshStandardMaterial({ name: "black composite sink", color: "#262626", roughness: 0.62, metalness: 0 })),
    hood: matteBlack(), appliance: matteBlack() }),
};

/** Kitchen units' handles by name (styles.js "handles"): none (handleless, a grip rail under the worktop) or bars. */
export const HANDLES = {
  none: null,
  black: () => matteBlack(),
  steel: () => finish.steel(),
};
/** A piece's fittings: its own (`name`) or the house style's. */
const fittingsOf = (name) => entry(FITTINGS, "fittings", { piece: name })();

/**
 * Bed dressing by name (styles.js "bedding"): `linen` is the kit's (white linen; a catalogue bed's duvet and throw
 * by its room's accent), `olive` the interior pilot's layered bed (a white sheet turned down over an olive duvet, a
 * grey throw, white pillows, olive cushions). Colours for a scene's own bed: fx.bedding().
 */
export const BEDDING = {
  linen: { layered: false, sheet: "#f5f3ee", duvet: "#f5f3ee", throw: "#d5c9b8", pillows: "#f5f3ee", cushions: [] },
  olive: { layered: true, sheet: "#f3f2ee", duvet: "#5b5a44", throw: "#c4c2bb", pillows: "#fbfaf7", cushions: ["#6c6c4c", "#7a7a5a"] },
};
/** The bedding of the house style (for `room`, a room's name), or the one named (`bedding`). */
export const bedding = ({ room, bedding: name } = {}) => entry(BEDDING, "bedding", { piece: name, room });

/** Rugs by name (styles.js "rug"), for a rug given no colour: the colour of its cotton weave. */
export const RUGS = {
  sand: "#d8d2c5",
  charcoal: "#706e6a",
};

/**
 * Sofa dressing by name (styles.js "sofaDressing"), put on every sofa by interior.js roomDetails: the cushions
 * against the back from one end to the other (the first ones at the left end, the last at the right end), a woven
 * throw over the seat's front at the right end.
 */
export const SOFA_DRESSINGS = {
  none: null,
  olive: { cushions: ["#6c6c4c", "#cdbfa6", "#6c6c4c"], throw: "#a29e97" },
};

/** The tone catalogue furniture prefers (styles.js "furnitureTone", per role): any quiet one, or dark first. */
export const FURNITURE_TONES = { any: { dark: false }, dark: { dark: true } };

// --------------------------------------------------------------------------
// Building blocks
// --------------------------------------------------------------------------

/** A tint that brings the light-grey mélange texture to about `color`. */
function tintOf(color) {
  const c = new THREE.Color(color);
  c.multiplyScalar(1.45);
  return `#${c.getHexString()}`;
}

function shade(mesh) {
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** Box by its size and the position of its bottom centre; `r` rounds the edges (m). */
function block(g, [w, h, d], [x, y, z], material, r = 0) {
  const geo = metricUV(r > 0 ? new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2, h / 2, d / 2)) : new THREE.BoxGeometry(w, h, d));
  const mesh = shade(new THREE.Mesh(geo, material));
  mesh.position.set(x, y + h / 2, z);
  g.add(mesh);
  return mesh;
}

function leg(g, x, z, h, material, r = 0.02) {
  const mesh = shade(new THREE.Mesh(metricUV(new THREE.CylinderGeometry(r * 0.8, r, h, 12)), material));
  mesh.position.set(x, h / 2, z);
  g.add(mesh);
}

function piece(g, name, w, d, extra = {}) {
  g.userData = { kind: "furniture", name, footprint: [w, d], ...extra };
  return g;
}

// --------------------------------------------------------------------------
// Parametric pieces
// --------------------------------------------------------------------------

/** Three-seat (or two-seat below 1.9 m) sofa, fabric on light oak legs. */
export function sofa({ width = 2.2, depth = 0.92, color = "#a3a49e" } = {}) {
  const g = new THREE.Group();
  const fab = finish.fabric(color), oak = finish.oak();
  const arm = 0.16, legH = 0.12, baseH = 0.2, seatH = 0.16, backD = 0.2;
  for (const x of [-width / 2 + 0.08, width / 2 - 0.08]) for (const z of [-depth / 2 + 0.08, depth / 2 - 0.08]) leg(g, x, z, legH, oak, 0.018);
  block(g, [width, baseH, depth], [0, legH, 0], fab, 0.03);
  for (const s of [-1, 1]) block(g, [arm, 0.36, depth], [s * (width / 2 - arm / 2), legH, 0], fab, 0.05);
  const inner = width - 2 * arm, n = width < 1.9 ? 2 : 3, cw = inner / n;
  for (let i = 0; i < n; i++) {
    const x = -inner / 2 + cw * (i + 0.5);
    block(g, [cw - 0.01, seatH, depth - backD - 0.02], [x, legH + baseH, backD / 2 + 0.01], fab, 0.06);
    const back = block(g, [cw - 0.02, 0.44, 0.17], [x, legH + baseH, -depth / 2 + backD / 2 + 0.01], fab, 0.07);
    back.rotation.x = -0.12;
  }
  block(g, [width, 0.3, backD * 0.6], [0, legH + baseH, -depth / 2 + backD * 0.3], fab, 0.04);
  return piece(g, "sofa", width, depth);
}

/**
 * Bed: oak frame and headboard, mattress, duvet folded back, pillows, a throw; `bedding` (BEDDING) the house
 * style's unless named: a layered one drapes a sheet, a duvet and a throw and adds cushions.
 */
export function bed({ width = 1.6, length = 2.05, throwColor, bedding: name, room } = {}) {
  const g = new THREE.Group();
  const oak = finish.oak(), linen = finish.linen();
  const frameH = 0.3, mattH = 0.2;
  block(g, [width + 0.06, frameH, length + 0.04], [0, 0, 0.02], oak, 0.015);
  block(g, [width + 0.06, 0.95, 0.06], [0, 0, -length / 2 - 0.01], oak, 0.015);
  block(g, [width - 0.02, mattH, length - 0.04], [0, frameH, 0.02], linen, 0.05);
  const dress = bedding({ room, bedding: name });
  if (dress.layered) {
    layers(g, dress, { width, length, top: frameH + mattH, head: -length / 2, foot: length / 2 + 0.02, drop: 0.2 });
    return piece(g, "bed", width + 0.06, length + 0.08);
  }
  // duvet over the foot two thirds, hanging a little over the sides and the foot
  const duvetL = length * 0.72, duvetZ = length / 2 - duvetL / 2 + 0.04, top = frameH + mattH;
  block(g, [width + 0.1, 0.07, duvetL], [0, top - 0.02, duvetZ], linen, 0.035);
  for (const s of [-1, 1]) block(g, [0.03, 0.22, duvetL], [s * (width / 2 + 0.05), top - 0.2, duvetZ], linen, 0.012);
  block(g, [width + 0.1, 0.22, 0.03], [0, top - 0.2, duvetZ + duvetL / 2], linen, 0.012);
  // a folded throw across the foot
  block(g, [width + 0.12, 0.05, 0.45], [0, top + 0.045, length / 2 - 0.3], finish.wool(throwColor), 0.02);
  // pillows leaning on the headboard, one on a single bed
  const n = width < 1.2 ? 1 : 2;
  for (let i = 0; i < n; i++) {
    const p = block(g, [width / n - 0.08, 0.13, 0.5], [-width / 2 + width / n * (i + 0.5), top - 0.03, -length / 2 + 0.24], linen, 0.045);
    p.rotation.x = -0.4;
  }
  return piece(g, "bed", width + 0.06, length + 0.08);
}

/** Bedside table: lacquered box with a drawer line, oak legs. */
export function nightstand({ width = 0.45, depth = 0.38 } = {}) {
  const g = new THREE.Group();
  for (const x of [-width / 2 + 0.04, width / 2 - 0.04]) for (const z of [-depth / 2 + 0.04, depth / 2 - 0.04]) leg(g, x, z, 0.2, finish.oak(), 0.015);
  block(g, [width, 0.32, depth], [0, 0.2, 0], finish.lacquer(), 0.01);
  block(g, [width - 0.04, 0.004, 0.005], [0, 0.4, depth / 2], finish.black());
  return piece(g, "nightstand", width, depth);
}

/** Scandinavian dining chair: oak legs and frame, a curved back rail. */
export function chair({ color } = {}) {
  const g = new THREE.Group();
  const oak = finish.oak(color);
  const w = 0.46, d = 0.5, seat = 0.45;
  for (const x of [-w / 2 + 0.03, w / 2 - 0.03]) {
    leg(g, x, d / 2 - 0.03, seat, oak, 0.017);
    leg(g, x, -d / 2 + 0.03, 0.8, oak, 0.017);
  }
  block(g, [w, 0.035, d], [0, seat - 0.035, 0], oak, 0.012);
  block(g, [w - 0.02, 0.13, 0.022], [0, 0.64, -d / 2 + 0.03], oak, 0.008);
  block(g, [w - 0.06, 0.03, 0.02], [0, 0.52, -d / 2 + 0.03], oak, 0.006);
  return piece(g, "chair", w, d);
}

/** Dining table in light oak with chairs on its long sides (and ends when `ends`). */
export function diningSet({ length = 1.8, width = 0.9, seats = 6, ends = false } = {}) {
  const g = new THREE.Group();
  const oak = finish.oak();
  block(g, [width, 0.035, length], [0, 0.715, 0], oak, 0.008);
  for (const x of [-width / 2 + 0.06, width / 2 - 0.06]) for (const z of [-length / 2 + 0.06, length / 2 - 0.06]) leg(g, x, z, 0.715, oak, 0.025);
  const perSide = Math.floor((seats - (ends ? 2 : 0)) / 2);
  for (const s of [-1, 1]) {
    for (let i = 0; i < perSide; i++) {
      const c = chair();
      c.position.set(s * (width / 2 + 0.12), 0, -length / 2 + (length / perSide) * (i + 0.5));
      c.rotation.y = s * Math.PI / 2 * -1; // facing the table
      g.add(c);
    }
    if (ends) {
      const c = chair();
      c.position.set(0, 0, s * (length / 2 + 0.12));
      c.rotation.y = s > 0 ? Math.PI : 0;
      g.add(c);
    }
  }
  return piece(g, "diningSet", width + 1.0, length + (ends ? 1.0 : 0.2));
}

/** Built-in wardrobe: white doors of ~50 cm with oak pulls, full height. */
export function wardrobe({ width = 1.2, depth = 0.6, height = 2.3 } = {}) {
  const g = new THREE.Group();
  const white = finish.lacquer();
  block(g, [width, 0.08, depth - 0.05], [0, 0, -0.025], finish.lacquer("#e6e4de"));
  block(g, [width, height - 0.08, depth], [0, 0.08, 0], white, 0.004);
  const n = Math.max(1, Math.round(width / 0.5)), dw = width / n;
  for (let i = 1; i < n; i++) block(g, [0.004, height - 0.1, 0.004], [-width / 2 + dw * i, 0.09, depth / 2], finish.lacquer("#cfccc5"));
  for (let i = 0; i < n; i++) {
    const x = -width / 2 + dw * (i + 0.5) + (i % 2 ? -1 : 1) * (dw / 2 - 0.06);
    block(g, [0.02, 0.3, 0.03], [x, 0.95, depth / 2 + 0.012], finish.oak(), 0.005);
  }
  return piece(g, "wardrobe", width, depth);
}

/**
 * Kitchen run along a wall, `length` long, fronts `front`, worktop `worktop` ("oak", "terrazzo",
 * "marble" or a stone colour): base units of ~60 cm (dark joints, a recessed plinth; handleless with a grip rail under
 * the worktop, or bar handles: `handles`, HANDLES, the house style's unless named), tall units `tall: [{ at, width, oven }]` (centre from the left end; `oven` puts a
 * built-in oven at eye height), an undermount sink and an induction hob at `sink` / `hob` (centres
 * from the left end), wall units above (`upper`), a splashback between them (`splash`: tile options
 * { size, color }, a colour, or null) and a hood over the hob: built into the wall units, or with
 * `hood: "chimney"` a canopy and chimney up to `ceiling` (m above the floor), for a run with no
 * wall units or an island. The mixer, the sink, the hood's metal and the oven's handle are the `fittings`' (FITTINGS,
 * the house style's unless named).
 */
export function kitchenRun({ length = 3.6, depth = 0.62, tall = [], sink = null, hob = null, upper = true, front = "#f2f1ed",
  worktop = "#d9d5cc", splash = { size: [0.3, 0.1], color: "#f4f3ef" }, hood = true, ceiling = 2.4, fittings, handles } = {}) {
  const g = new THREE.Group();
  const F = fittingsOf(fittings);
  const bar = entry(HANDLES, "handles", { piece: handles })?.();
  // a bar handle centred at (x, y) on a front whose face is at z: along x, or upright
  const handle = (x, y, z, w, upright = false) => {
    const [sx, sy] = upright ? [0.012, w] : [w, 0.012];
    block(g, [sx, sy, 0.026], [x, y - sy / 2, z + 0.013], bar, 0.005);
  };
  const across = (w) => Math.min(0.32, w - 0.16);
  const white = finish.lacquer(front), gap = finish.lacquer("#8f8b84");
  // #61: a terrazzo or marble worktop, textured when the finishes are loaded
  const stoneTop = { terrazzo: () => finishMaterial("terrazzo", { roughness: 0.45 }), marble: () => finishMaterial("stone-tile", { roughness: 0.4 }) }[worktop];
  const top = worktop === "oak" ? finish.oak() : (stoneTop?.() ?? finish.stone(worktop === "terrazzo" ? "#ddd8cf" : worktop === "marble" ? "#ebe8e2" : worktop));
  const x0 = -length / 2;
  const inTall = (x) => tall.some((t) => Math.abs(x - t.at) < t.width / 2 - 1e-6);
  // plinth, 5 cm back and dark: the units seem to float over their own shadow
  block(g, [length, 0.1, depth - 0.1], [0, 0, -0.05], finish.lacquer("#6f6c66"));
  // base units between the tall ones, doors of ~60 cm
  const spans = [];
  let s = 0;
  for (const t of [...tall].sort((a, b) => a.at - b.at)) {
    if (t.at - t.width / 2 > s + 0.05) spans.push([s, t.at - t.width / 2]);
    s = t.at + t.width / 2;
  }
  if (length > s + 0.05) spans.push([s, length]);
  // the sink: an undermount steel bowl in a hole of the worktop (when the span leaves room for it)
  const SINK = { w: 0.54, d: 0.4, z: 0.02 };
  const sinkIn = (a, b) => sink !== null && sink - SINK.w / 2 >= a + 0.02 && sink + SINK.w / 2 <= b - 0.02;
  let sinkCut = false;
  for (const [a, b] of spans) {
    if (sinkIn(a, b)) {
      // the carcass stops under the bowl (0.68) between the sink's sides, a front strip keeps the doors
      const l = sink - SINK.w / 2, r = sink + SINK.w / 2;
      block(g, [l - a, 0.76, depth - 0.02], [x0 + (a + l) / 2, 0.1, -0.01], white, 0.003);
      block(g, [b - r, 0.76, depth - 0.02], [x0 + (r + b) / 2, 0.1, -0.01], white, 0.003);
      block(g, [SINK.w, 0.58, depth - 0.02], [x0 + sink, 0.1, -0.01], white, 0.003);
      block(g, [SINK.w, 0.18, 0.02], [x0 + sink, 0.68, depth / 2 - 0.03], white, 0.003);
    } else block(g, [b - a, 0.76, depth - 0.02], [x0 + (a + b) / 2, 0.1, -0.01], white, 0.003);
    if (sinkIn(a, b)) {
      // the worktop in one piece with the sink's hole (its grain runs through): an outline in x / z
      // (a shape's y is -z once turned up), 4 cm thick, its UVs in metres like the boxes'
      const X0 = x0 + a - 0.002, X1 = x0 + b + 0.002, Z0 = -depth / 2, Z1 = depth / 2 + 0.02;
      const l = x0 + sink - SINK.w / 2, r = x0 + sink + SINK.w / 2, h0 = SINK.z - SINK.d / 2, h1 = SINK.z + SINK.d / 2;
      const outline = new THREE.Shape([[X0, -Z1], [X1, -Z1], [X1, -Z0], [X0, -Z0]].map(([x, y]) => new THREE.Vector2(x, y)));
      outline.holes.push(new THREE.Path([[l, -h1], [l, -h0], [r, -h0], [r, -h1]].map(([x, y]) => new THREE.Vector2(x, y))));
      const slab = shade(new THREE.Mesh(new THREE.ExtrudeGeometry(outline, { depth: 0.04, bevelEnabled: false }), top));
      slab.geometry.rotateX(-Math.PI / 2);
      slab.position.y = 0.86;
      g.add(slab);
      sinkCut = true;
    } else block(g, [b - a + 0.004, 0.04, depth + 0.02], [x0 + (a + b) / 2, 0.86, 0.01], top, 0.004);
    const n = Math.max(1, Math.round((b - a) / 0.6));
    for (let i = 1; i < n; i++) block(g, [0.006, 0.74, 0.004], [x0 + a + ((b - a) / n) * i, 0.11, depth / 2 - 0.01], gap);
    block(g, [b - a, 0.004, 0.004], [x0 + (a + b) / 2, 0.66, depth / 2 - 0.01], gap);
    if (bar) {
      // a drawer over a door in each ~60 cm column
      const w = (b - a) / n;
      for (let i = 0; i < n; i++) {
        const x = x0 + a + w * (i + 0.5);
        handle(x, 0.765, depth / 2 - 0.02, across(w));
        handle(x, 0.6, depth / 2 - 0.02, across(w));
      }
    } else {
      // the grip rail: a dark recess under the worktop
      block(g, [b - a - 0.01, 0.025, 0.006], [x0 + (a + b) / 2, 0.83, depth / 2 - 0.012], gap);
    }
  }
  for (const t of tall) {
    block(g, [t.width - 0.004, 2.14, depth], [x0 + t.at, 0.1, 0], white, 0.003);
    block(g, [t.width - 0.02, 0.004, 0.004], [x0 + t.at, 0.95, depth / 2], gap);
    if (t.oven) {
      // a built-in oven: black glass, a steel handle, the control strip above
      const w = Math.min(0.56, t.width - 0.04);
      block(g, [w, 0.56, 0.01], [x0 + t.at, 0.96, depth / 2 + 0.002], finish.black(), 0.004);
      block(g, [w, 0.07, 0.01], [x0 + t.at, 1.53, depth / 2 + 0.002], finish.black(), 0.003);
      block(g, [w - 0.1, 0.018, 0.025], [x0 + t.at, 1.43, depth / 2 + 0.02], F.appliance, 0.006);
    }
    if (bar) {
      handle(x0 + t.at, 0.87, depth / 2, across(t.width));
      if (t.oven) handle(x0 + t.at, 1.67, depth / 2, across(t.width));
      else handle(x0 + t.at + t.width / 2 - 0.06, 1.25, depth / 2, 0.4, true);
    }
  }
  if (sink !== null && !inTall(sink)) {
    if (sinkCut) {
      const bowl = new THREE.Group(); // sunkenBowl draws around x = 0
      sunkenBowl(bowl, SINK.w, SINK.d, 0.9, 0.2, 0.008, F.sink, SINK.z, F.metal);
      bowl.position.x = x0 + sink;
      g.add(bowl);
    }
    else block(g, [0.6, 0.012, 0.44], [x0 + sink, 0.9, 0.02], F.sink, 0.01);
    kitchenMixer(g, x0 + sink, 0.9, SINK.z - SINK.d / 2 - 0.045, F.kitchen);
  }
  if (hob !== null && !inTall(hob)) {
    block(g, [0.6, 0.008, 0.52], [x0 + hob, 0.9, 0.02], finish.black());
    // induction zones: faint rings in the glass
    const ring = m("hobRing", () => new THREE.MeshStandardMaterial({ color: "#55585b", roughness: 0.3 }));
    for (const [dx, dz, r] of [[-0.15, -0.11, 0.09], [0.15, -0.11, 0.07], [-0.15, 0.14, 0.07], [0.15, 0.14, 0.09]]) {
      const t = new THREE.Mesh(new THREE.TorusGeometry(r, 0.0025, 4, 40), ring);
      t.rotation.x = Math.PI / 2;
      t.position.set(x0 + hob + dx, 0.9085, 0.02 + dz);
      g.add(t);
    }
  }
  if (upper) {
    for (const [a, b] of spans) {
      block(g, [b - a, 0.7, 0.35], [x0 + (a + b) / 2, 1.5, -depth / 2 + 0.175], white, 0.003);
      const n = Math.max(1, Math.round((b - a) / 0.6));
      for (let i = 1; i < n; i++) block(g, [0.006, 0.68, 0.004], [x0 + a + ((b - a) / n) * i, 1.51, -depth / 2 + 0.35], gap);
      if (bar) for (let i = 0; i < n; i++) handle(x0 + a + ((b - a) / n) * (i + 0.5), 1.545, -depth / 2 + 0.35, across((b - a) / n));
    }
    if (hob !== null && hood && hood !== "chimney" && !inTall(hob)) {
      // a flat hood built into the wall unit: a steel lip under it
      block(g, [0.6, 0.03, 0.3], [x0 + hob, 1.47, -depth / 2 + 0.17], F.hood, 0.004);
    }
  }
  if (hob !== null && hood === "chimney" && !inTall(hob)) {
    const steel = F.hood;
    block(g, [0.9, 0.06, 0.5], [x0 + hob, 1.55, -depth / 2 + 0.25], steel, 0.006);
    block(g, [0.28, Math.max(0.1, ceiling - 1.61), 0.24], [x0 + hob, 1.61, -depth / 2 + 0.14], steel, 0.004);
  }
  if (splash && upper) {
    const mat = typeof splash === "object" ? tileMaterial(splash) : finish.stone(splash);
    for (const [a, b] of spans) {
      const sp = block(g, [b - a, 0.6, 0.008], [x0 + (a + b) / 2, 0.9, -depth / 2 + 0.004], mat);
      if (typeof splash === "object") metricUV(sp.geometry);
    }
  }
  return piece(g, "kitchenRun", length, depth, { sink, hob });
}

/** A plan outline with round corners (rx along x, rz along z): for bowls, basins, trays. */
function roundedOutline(w, d, r) {
  const sh = new THREE.Shape(), x = w / 2, z = d / 2;
  r = Math.min(r, x, z);
  sh.moveTo(-x + r, -z);
  sh.lineTo(x - r, -z);
  sh.quadraticCurveTo(x, -z, x, -z + r);
  sh.lineTo(x, z - r);
  sh.quadraticCurveTo(x, z, x - r, z);
  sh.lineTo(-x + r, z);
  sh.quadraticCurveTo(-x, z, -x, z - r);
  sh.lineTo(-x, -z + r);
  sh.quadraticCurveTo(-x, -z, -x + r, -z);
  return sh;
}

/** A solid of that outline, `h` high, its bottom at `y`, bevelled all round. */
function roundedSolid(g, w, d, h, r, y, z, material, bevel = 0.012) {
  const geo = new THREE.ExtrudeGeometry(roundedOutline(w - 2 * bevel, d - 2 * bevel, r), {
    depth: Math.max(0.001, h - 2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 10 });
  geo.rotateX(-Math.PI / 2); // outline in x/z, extruded up
  geo.translate(0, bevel, 0);
  const mesh = shade(new THREE.Mesh(geo, material));
  mesh.position.set(0, y, z);
  g.add(mesh);
  return mesh;
}

/**
 * A ceramic bowl `w` x `d`, its rim at `top`, `depth` deep: walls `rim` thick all the way down, a
 * floor and a drain. The inside is open: whatever carries it must stay below top - depth.
 */
function sunkenBowl(g, w, d, top, depth, rim, material, z = 0, drainMaterial = finish.chrome()) {
  const y = top - depth;
  block(g, [w, depth, rim], [0, y, z - d / 2 + rim / 2], material, 0.01);
  block(g, [w, depth, rim], [0, y, z + d / 2 - rim / 2], material, 0.01);
  block(g, [rim, depth, d - 2 * rim], [-w / 2 + rim / 2, y, z], material, 0.01);
  block(g, [rim, depth, d - 2 * rim], [w / 2 - rim / 2, y, z], material, 0.01);
  block(g, [w - 2 * rim, 0.02, d - 2 * rim], [0, y, z], material, 0.008);
  const drain = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.004, 24), drainMaterial));
  drain.position.set(0, y + 0.021, z);
  g.add(drain);
}

// ---------------------------------------------------------------- real sanitary ware
// kit/assets/sanitary (scripts/sanitary.mjs: manufacturers' CAD files, simplified to 3-9k triangles):
// a wall-hung WC, its flush plate, a 60 x 46 basin and its mixer, each loaded once. wc() and basin()
// build their parametric shape at once and swap it for these when they arrive; finishesReady() waits
// for them, so a page's first picture has them. A file that does not load leaves the parametric shape.
const _sanitary = new Map();
function sanitary(name) {
  if (!_sanitary.has(name)) {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    _sanitary.set(name, loader.loadAsync(new URL(`sanitary/${name}.glb`, ASSETS).href).then((gl) => gl.scene));
  }
  return _sanitary.get(name);
}

/** A copy of a sanitary model, a material per part ({ body, plate, buttons }), at `at`, scaled by `scale`. */
function sanitaryCopy(scene, materials, at, scale = [1, 1, 1]) {
  const c = scene.clone(true);
  c.traverse((o) => {
    if (!o.isMesh) return;
    o.material = materials[o.material.name] ?? materials.body;
    o.castShadow = o.receiveShadow = true;
  });
  c.position.set(...at);
  c.scale.set(...scale);
  return c;
}

/** Once the models `names` have loaded: `placeholder` (meshes of g) out, what `make(models)` returns in. */
function upgrade(g, names, placeholder, make) {
  if (typeof window === "undefined") return; // Node (the kit's tests): the parametric shapes
  track(Promise.all(names.map(sanitary)).then(
    (models) => {
      for (const o of placeholder) g.remove(o);
      g.add(...[make(models)].flat());
    },
    (err) => console.warn(`housekit: sanitary ware not loaded (${err?.message ?? err}): the parametric shape stays`),
  ));
}

/**
 * A single-lever kitchen mixer on the worktop at (x, y, z): a round body, a high arched spout over the
 * sink (toward +z), the lever on its side, in `steel` (the fittings' kitchen metal).
 */
function kitchenMixer(g, x, y, z, steel = finish.steel()) {
  const body = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.026, 0.1, 24), steel));
  body.position.set(x, y + 0.05, z);
  const spout = new THREE.CatmullRomCurve3([
    [0, 0.09, 0], [0, 0.26, 0], [0, 0.33, 0.06], [0, 0.32, 0.17], [0, 0.26, 0.21],
  ].map(([a, b, c]) => new THREE.Vector3(x + a, y + b, z + c)));
  const tube = shade(new THREE.Mesh(new THREE.TubeGeometry(spout, 48, 0.0115, 12), steel));
  const nozzle = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.013, 0.03, 16), steel));
  nozzle.position.set(x, y + 0.245, z + 0.21);
  const lever = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.008, 0.08, 12), steel));
  lever.rotation.z = Math.PI / 2 - 0.35;
  lever.position.set(x + 0.055, y + 0.085, z);
  g.add(body, tube, nozzle, lever);
}

/** A chrome cylinder of g: radii r0 (top) / r1, height h, centred at `at`, turned by `rot` (Euler). */
function rod(g, r0, r1, h, at, rot = null, material = finish.chrome()) {
  const mesh = shade(new THREE.Mesh(new THREE.CylinderGeometry(r0, r1, h, 24), material));
  mesh.position.set(...at);
  if (rot) mesh.rotation.set(...rot);
  g.add(mesh);
  return mesh;
}
const ALONG_Z = [Math.PI / 2, 0, 0], ALONG_X = [0, 0, Math.PI / 2];

/** A tube of g along the points (a curve through them), radius r. */
function hose(g, points, r, material = finish.chrome()) {
  const curve = new THREE.CatmullRomCurve3(points.map((q) => new THREE.Vector3(...q)));
  const mesh = shade(new THREE.Mesh(new THREE.TubeGeometry(curve, 48, r, 10), material));
  g.add(mesh);
  return mesh;
}

/** A wall-mounted bath mixer on the wall z at (x, y), toward +z: rosette, round body, lever, spout. */
function bathMixer(g, x, y, z, c = finish.chrome()) {
  rod(g, 0.032, 0.032, 0.012, [x, y, z + 0.006], ALONG_Z, c); // rosette
  rod(g, 0.025, 0.025, 0.07, [x, y, z + 0.045], ALONG_Z, c); // body
  rod(g, 0.006, 0.008, 0.07, [x, y + 0.045, z + 0.055], [-0.35, 0, 0], c); // lever
  hose(g, [[x, y - 0.012, z + 0.06], [x, y - 0.018, z + 0.13], [x, y - 0.045, z + 0.19]], 0.013, c); // spout
}

/** A mixer tap on the wall or the deck: body, spout reaching `reach` forward. */
function tap(g, x, y, z, reach = 0.14, c = finish.chrome()) {
  block(g, [0.05, 0.05, 0.05], [x, y, z], c, 0.01);
  block(g, [0.022, 0.022, reach], [x, y + 0.03, z + reach / 2], c, 0.008);
  block(g, [0.03, 0.012, 0.012], [x, y + 0.055, z], c, 0.004); // lever
}

/**
 * Wall-hung WC: the bowl (rounded, tapering to the front) with seat and lid, on a tiled or lacquered
 * box that hides the cistern (`boxWidth` wide: 0 for none, e.g. when the wall is already built out),
 * the flush plate on it. `tiles` (true: the style's wall tiles, a WALL_TILES name or tile options) clad the
 * box; `fittings` (FITTINGS) the plate's, the house style's unless named.
 */
export function wc({ boxWidth = 0.5, boxHeight = 1.1, tiles, fittings } = {}) {
  const g = new THREE.Group();
  const c = finish.ceramic(), F = fittingsOf(fittings);
  const placeholder = [];
  if (boxWidth > 0) {
    const box = block(g, [boxWidth, boxHeight, 0.18], [0, 0, -0.26], tiles ? wallTileMaterial(tiles) : finish.lacquer("#f4f3f0"), 0.004);
    if (tiles) metricUV(box.geometry);
    placeholder.push(block(g, [0.24, 0.16, 0.012], [0, boxHeight - 0.28, -0.166], F.plate, 0.004));
  }
  // bowl: 36 x 54, hung 40 cm above the floor, narrower at the front
  placeholder.push(
    roundedSolid(g, 0.36, 0.52, 0.32, 0.16, 0.08, 0.05, c, 0.02),
    roundedSolid(g, 0.37, 0.5, 0.025, 0.17, 0.4, 0.06, c, 0.008), // seat
    roundedSolid(g, 0.36, 0.48, 0.02, 0.17, 0.425, 0.055, c, 0.008), // lid
  );
  // the real ones: the WC's back on the box (z = -0.17), at the height it is drawn at; the flush
  // plate centred where the parametric one was
  upgrade(g, boxWidth > 0 ? ["wc-wall-hung", "flush-plate"] : ["wc-wall-hung"], placeholder, ([bowl, plate]) => [
    sanitaryCopy(bowl, { body: c, seat: finish.lacquer("#f7f6f3"), lid: finish.lacquer("#f7f6f3") }, [0, 0, -0.17]),
    ...(plate ? [sanitaryCopy(plate, { plate: F.plate, buttons: F.buttons }, [0, boxHeight - 0.2, -0.17])] : []),
  ]);
  return piece(g, "wc", Math.max(0.37, boxWidth), 0.7);
}

/**
 * Washbasin: a ceramic top with a real bowl on an oak vanity (or wall-hung without), a tap, and
 * a mirror above (silvered, `mirrorHeight` high, its bottom at 1.05 m). `fittings` (FITTINGS): the house
 * style's unless named.
 */
export function basin({ width = 0.6, depth = 0.46, vanity = true, mirror = true, mirrorHeight = 0.7, fittings } = {}) {
  const g = new THREE.Group();
  const F = fittingsOf(fittings);
  const placeholder = [];
  const added = (f) => { const n = g.children.length; f(); placeholder.push(...g.children.slice(n)); };
  // the real basin (60 x 46) fits from 50 to 75 cm wide and 38 to 55 cm deep, stretched; outside
  // that, the parametric bowl stays and only its tap becomes the real mixer
  const real = width >= 0.5 && width <= 0.75 && depth >= 0.38 && depth <= 0.55;
  let vanityBox = null;
  if (vanity) {
    // under the bowl (its floor at 0.74)
    vanityBox = block(g, [width - 0.01, 0.28, depth - 0.03], [0, 0.46, -0.015], finish.oak(), 0.006);
    block(g, [width - 0.06, 0.004, 0.004], [0, 0.62, depth / 2 - 0.03], finish.black()); // grip line
  }
  added(() => sunkenBowl(g, width, depth, 0.86, 0.12, 0.05, finish.ceramic(), 0, F.metal));
  if (!real) placeholder.length = 0;
  added(() => tap(g, 0, 0.86, -depth / 2 + 0.06, Math.min(0.13, depth * 0.3), F.metal));
  if (mirror) {
    block(g, [width, mirrorHeight, 0.012], [0, 1.05, -depth / 2 - 0.006], finish.mirror(), 0.004);
  }
  const sx = width / 0.6, sz = depth / 0.46;
  if (real && vanityBox) placeholder.push(vanityBox);
  upgrade(g, real ? ["basin-60", "basin-mixer"] : ["basin-mixer"], placeholder, (models) => {
    const mixer = models[models.length - 1];
    if (!real) return sanitaryCopy(mixer, { body: F.metal }, [0, 0.86, -depth / 2 + 0.06]);
    // the basin's top at 0.86, its back on the wall; the mixer in its tap hole (11 cm from the back);
    // a vanity stops under the basin (16 cm deep)
    return [
      sanitaryCopy(models[0], { body: finish.ceramic() }, [0, 0.86, -depth / 2], [sx, 1, sz]),
      sanitaryCopy(mixer, { body: F.metal }, [0, 0.864, -depth / 2 + 0.111 * sz]),
      ...(vanityBox ? [block(new THREE.Group(), [width - 0.01, 0.235, depth - 0.03], [0, 0.46, -0.015], finish.oak(), 0.006)] : []),
    ];
  });
  return piece(g, "basin", width, depth);
}

/**
 * Built-in bathtub: a white bath (rim, sunken inside) in a tiled (`tiles`, as wc's) or white front panel, a mixer
 * on the wall in its `fittings` (FITTINGS, the house style's unless named).
 */
export function bathtub({ length = 1.7, width = 0.75, tiles, fittings } = {}) {
  const g = new THREE.Group();
  const front = tiles ? wallTileMaterial(tiles) : finish.lacquer("#eceae5"), F = fittingsOf(fittings);
  // the tub on a base under its floor, its front clad (tiles or a white panel) up to the rim
  block(g, [length, 0.14, width - 0.02], [0, 0, -0.01], front, 0.004);
  sunkenBowl(g, length, width - 0.02, 0.56, 0.42, 0.06, finish.ceramic(), -0.01, F.metal);
  const apron = block(g, [length, 0.51, 0.012], [0, 0, width / 2 - 0.006], front, 0.002);
  if (tiles) metricUV(apron.geometry);
  bathMixer(g, -length / 2 + 0.3, 0.72, -width / 2, F.metal);
  return piece(g, "bathtub", length, width);
}

/**
 * Walk-in shower `width` x `depth` (its back on the wall): a flush tray in `floor` (true: the style's wall
 * tiles, a WALL_TILES name, tile options, or a colour) with a linear drain, a fixed glass panel `panel` metres wide on the front,
 * 2 m high with a steadying bar to the wall, the way in beside it; `side` "left" / "right" closes
 * that side with glass too (a shower in a corner has a wall on the other side). A rain head on an
 * arm, a hand shower on a rail and a thermostatic mixer on the back wall, in its `fittings` (FITTINGS, the house
 * style's unless named).
 */
export function shower({ width = 1.2, depth = 0.9, panel = 0.8, side = null, floor, fittings } = {}) {
  const g = new THREE.Group();
  const F = fittingsOf(fittings);
  const tiled = floor === true || (floor && typeof floor === "object") || (typeof floor === "string" && floor in WALL_TILES);
  const trayMat = tiled ? wallTileMaterial(floor) : finish.stone(floor ?? "#8e8b85");
  const tray = block(g, [width, 0.012, depth], [0, 0, 0], trayMat);
  if (tiled) metricUV(tray.geometry);
  block(g, [width - 0.1, 0.004, 0.05], [0, 0.012, -depth / 2 + 0.08], F.drain); // drain
  const glass = finish.showerGlass(), rim = finish.glassEdge(), black = finish.black();
  const p = Math.min(panel, width), front = depth / 2 - 0.02;
  // the front panel starts at the closed side (the glass side, or the left when both are walls)
  const s = side === "right" ? 1 : -1;
  const edge = s * (width / 2);
  block(g, [p, 2.0, 0.008], [edge - s * (p / 2), 0.012, front], glass);
  block(g, [0.008, 2.0, 0.009], [edge - s * (p - 0.004), 0.012, front], rim); // its free edge
  block(g, [p - 0.02, 0.008, 0.009], [edge - s * (p / 2 + 0.01), 2.004, front], rim); // its top edge
  block(g, [0.016, 2.0, 0.016], [edge - s * 0.008, 0.012, front], black); // the profile at the wall
  if (side) {
    block(g, [0.008, 2.0, depth - 0.04], [edge - s * 0.02, 0.012, 0], glass);
    block(g, [0.009, 0.008, depth - 0.06], [edge - s * 0.02, 2.004, -0.01], rim);
  } else {
    block(g, [0.012, 0.012, depth - 0.02], [edge - s * (p - 0.02), 1.95, 0], black); // bar to the back wall
  }
  const c = F.metal, back = -depth / 2;
  // rain head on a round arm from the back wall
  rod(g, 0.03, 0.03, 0.012, [0, 2.11, back + 0.006], ALONG_Z, c); // rosette
  rod(g, 0.01, 0.01, 0.33, [0, 2.11, back + 0.165], ALONG_Z, c);
  rod(g, 0.012, 0.012, 0.05, [0, 2.09, back + 0.33], null, c);
  const head = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.012, 48), c));
  head.position.set(0, 2.06, back + 0.33);
  g.add(head);
  // a thermostatic bar mixer: the bar on two wall brackets, a knob at each end
  const mx = width / 2 - 0.32, my = 1.1, mz = back + 0.055;
  rod(g, 0.026, 0.026, 0.28, [mx, my, mz], ALONG_X, c);
  for (const dx of [-0.165, 0.165]) rod(g, 0.031, 0.031, 0.04, [mx + dx, my, mz], ALONG_X, c);
  for (const dx of [-0.09, 0.09]) rod(g, 0.018, 0.018, 0.04, [mx + dx, my, back + 0.02], ALONG_Z, c);
  // the hand shower on its rail, its hose looping down from the mixer
  const rx = width / 2 - 0.13, rz = back + 0.04;
  rod(g, 0.011, 0.011, 0.8, [rx, 1.5, rz], null, c);
  for (const y of [1.11, 1.89]) rod(g, 0.013, 0.013, 0.04, [rx, y, back + 0.02], ALONG_Z, c);
  rod(g, 0.018, 0.018, 0.05, [rx, 1.66, rz + 0.025], ALONG_Z, c); // holder
  rod(g, 0.016, 0.012, 0.2, [rx, 1.6, rz + 0.055], [0.12, 0, 0], c); // handle
  rod(g, 0.045, 0.045, 0.022, [rx, 1.71, rz + 0.07], [0.5, 0, 0], c); // head, tilted forward
  hose(g, [[mx, my - 0.03, mz], [mx + 0.05, 0.75, mz + 0.03], [rx - 0.02, 0.7, rz + 0.06], [rx, 1.0, rz + 0.07], [rx, 1.5, rz + 0.06]], 0.007, c);
  return piece(g, "shower", width, depth);
}

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// a polyline ([z, y] points) as points `step` apart along it, each with its distance from the start
function resample(path, step) {
  const len = [0];
  for (let i = 1; i < path.length; i++) len.push(len[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const L = len.at(-1), n = Math.max(2, Math.ceil(L / step)), out = [];
  for (let k = 0, j = 0; k <= n; k++) {
    const s = (L * k) / n;
    while (j < path.length - 2 && len[j + 1] < s) j++;
    const t = (s - len[j]) / (len[j + 1] - len[j] || 1);
    out.push([path[j][0] + (path[j + 1][0] - path[j][0]) * t, path[j][1] + (path[j + 1][1] - path[j][1]) * t, s]);
  }
  return out;
}

/**
 * A towel's cloth, one closed soft solid: `width` wide along x, its middle following `path` ([z, y] points across it),
 * `thickness` thick. Its sides are round, its ends hemmed (thicker, a woven band above each hem) and rounded off; it
 * ripples in soft vertical folds that grow as it hangs lower, always on the side away from what it lies on (the outer
 * side of the turns of `path`), and is gathered a little narrower where it turns over the top. UVs in metres along the cloth.
 */
export function towelCloth(path, width, { thickness = 0.009, ripple = 0.005, seed = 1 } = {}) {
  const pts = resample(path, 0.01);
  const L = pts.at(-1)[2], top = Math.max(...pts.map((p) => p[1]));
  const h0 = thickness / 2, a = width / 2 - h0, nx = Math.max(8, Math.ceil(width / 0.014)), nc = 5;
  const k1 = (2 * Math.PI) / 0.12, k2 = (2 * Math.PI) / 0.065, p1 = seed * 2.39, p2 = seed * 4.11;
  const half = (x, s) => {
    const e = Math.min(s, L - s), ex = a - Math.abs(x);
    return h0 * (1 + 0.35 * (1 - smooth(0.016, 0.024, e)) + 0.15 * smooth(0.05, 0.056, e) * (1 - smooth(0.074, 0.08, e))
      + 0.2 * (1 - smooth(0.006, 0.012, ex)));
  };
  const fold = (x, s, y) => ripple * smooth(0.02, 0.2, top - y) * (0.6 * (0.5 - 0.5 * Math.cos(k1 * x + p1 + 3 * s))
    + 0.4 * (0.5 - 0.5 * Math.cos(k2 * x + p2 - 5 * s)) + 0.5 * (Math.abs(x) / a) ** 4);
  const at = (j) => {
    const p = pts[j], q = pts[Math.max(0, j - 1)], r = pts[Math.min(pts.length - 1, j + 1)];
    const l = Math.hypot(r[0] - q[0], r[1] - q[1]) || 1, t = [(r[0] - q[0]) / l, (r[1] - q[1]) / l];
    return { c: [p[0], p[1]], t, n: [-t[1], t[0]], s: p[2] };
  };
  // the stations along the cloth, its two ends rounded off by quarter turns of their own thickness
  const CAP = 4, stations = [];
  for (let k = CAP; k >= 1; k--) stations.push({ ...at(0), cap: (k / CAP) * (Math.PI / 2), end: -1 });
  for (let j = 0; j < pts.length; j++) stations.push({ ...at(j), cap: 0, end: 0 });
  for (let k = 1; k <= CAP; k++) stations.push({ ...at(pts.length - 1), cap: (k / CAP) * (Math.PI / 2), end: 1 });
  // a ring round the cloth: its outer face from -x to +x, a round edge, its inner face back, the other round edge
  const ring = [];
  for (let i = 0; i <= nx; i++) ring.push({ x: -a + (2 * a * i) / nx, edge: 0, face: 1 });
  for (let k = 1; k <= nc; k++) ring.push({ x: a, edge: 1, phi: Math.PI / 2 - (Math.PI * k) / (nc + 1) });
  for (let i = nx; i >= 0; i--) ring.push({ x: -a + (2 * a * i) / nx, edge: 0, face: -1 });
  for (let k = 1; k <= nc; k++) ring.push({ x: -a, edge: -1, phi: -Math.PI / 2 + (Math.PI * k) / (nc + 1) });
  const R = ring.length, pos = [], uv = [], idx = [];
  for (const st of stations) {
    for (const v of ring) {
      const hb = half(v.x, st.s), h = hb * Math.cos(st.cap), along = st.end * hb * Math.sin(st.cap);
      const d = fold(v.x, st.s, st.c[1]);
      const off = v.edge ? d + h * Math.sin(v.phi) : d + v.face * h;
      const x = (v.edge ? v.x + v.edge * h * Math.cos(v.phi) : v.x) * (1 - 0.04 * (1 - smooth(0, 0.12, top - st.c[1])));
      pos.push(x, st.c[1] + st.n[1] * off + st.t[1] * along, st.c[0] + st.n[0] * off + st.t[0] * along);
      uv.push(x, st.s + along);
    }
  }
  for (let j = 0; j + 1 < stations.length; j++) {
    for (let k = 0; k < R; k++) {
      const A = j * R + k, B = j * R + ((k + 1) % R), C = A + R, D = B + R;
      idx.push(A, C, B, B, C, D);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  geo.userData.metricUV = true;
  return geo;
}

/**
 * The path of a towel folded over a round bar along x at the origin, for towelCloth: from its back hem (on -z) up over
 * the bar to its front hem, its middle `r` off the bar's axis, the falls `front` and `back` long, their hems `spread`
 * ([back, front] or one for both) further out. `flat`: over a flat top that wide instead (a rim, its edges round by r).
 */
export function overBar(r, front, back, { spread = 0.004, flat = 0 } = {}) {
  const [sb, sf] = Array.isArray(spread) ? spread : [spread, spread];
  const out = [];
  for (let k = 0; k < 8; k++) { const u = 1 - k / 8; out.push([-flat / 2 - r - sb * u * u, -back * u]); }
  for (let k = 0; k <= 8; k++) { const t = Math.PI * (1 - k / 16); out.push([-flat / 2 + r * Math.cos(t), r * Math.sin(t)]); }
  for (let k = 8; k <= 16; k++) { const t = Math.PI * (1 - k / 16); out.push([flat / 2 + r * Math.cos(t), r * Math.sin(t)]); }
  for (let k = 1; k <= 8; k++) { const u = k / 8; out.push([flat / 2 + r + sf * u * u, -front * u]); }
  return out;
}

/**
 * Heated towel rail (a ladder of bars on wall brackets) with `towels` hung over it (their colours: a bath towel over the
 * top rung, a hand towel over a lower one), `width` x `height`, its bottom at its origin: place it with y = floor + 0.25.
 */
export function towelRail({ width = 0.5, height = 0.9, towels = ["#ece8e0", "#c9c3b6"], color } = {}) {
  const g = new THREE.Group();
  const bar = color ? finish.metal(color) : finish.lacquer("#f2f2f0");
  const z = -0.012, R = 0.009; // the rungs' axis, 3.8 cm in front of the footprint's back
  for (const s of [-1, 1]) {
    const x = s * (width / 2 - 0.015);
    leg(g, x, z, height, bar, 0.013); // uprights, bottom at 0
    for (const y of [0.08, height - 0.08]) {
      const b = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.05 + z, 10), bar));
      b.rotation.x = Math.PI / 2;
      b.position.set(x, y, (z - 0.05) / 2);
      g.add(b);
    }
  }
  const rungs = Math.max(3, Math.round(height / 0.12)), rungY = (i) => 0.06 + (i * (height - 0.12)) / (rungs - 1);
  for (let i = 0; i < rungs; i++) {
    const r = shade(new THREE.Mesh(new THREE.CylinderGeometry(R, R, width - 0.03, 10), bar));
    r.rotation.z = Math.PI / 2;
    r.position.set(0, rungY(i), z);
    g.add(r);
  }
  // a towel's middle off its rung's axis: clear of the rung by 1.5 mm at its thickest (a hem)
  const T = 0.009, r = R + 0.0015 + (T / 2) * 1.55, tw = width - 0.1;
  const hang = (col, y, front, w, seed) => {
    const m = shade(new THREE.Mesh(towelCloth(overBar(r, front, front * 0.8), w, { thickness: T, seed }), finish.towel(col)));
    m.position.set(0, y, z);
    g.add(m);
  };
  const top = rungY(rungs - 1), front = Math.min(0.42, 0.5 * top);
  if (towels[0]) hang(towels[0], top, front, tw, 1);
  // the hand towel over the highest rung whose fold stays 3 cm under the bath towel's hem: the rungs between show
  let low = -1;
  for (let i = rungs - 2; i >= 0 && low < 0; i--) if (rungY(i) + r + T <= top - front - 0.03) low = i;
  if (towels[1] && low >= 0) hang(towels[1], rungY(low), Math.min(0.3, rungY(low) - 0.02), tw * 0.9, 2);
  return piece(g, "towelRail", width, 0.1, { height });
}

/**
 * Coat hooks on the wall: an oak rail `width` wide at 1.7 m with black hooks and a shelf above it;
 * `coats` (their colours) hang from the first hooks. Origin: bottom centre on the floor, back on the wall.
 */
export function coatHooks({ width = 0.8, hooks = 5, coats = ["#4a4f55", "#b59f82"] } = {}) {
  const g = new THREE.Group();
  const oak = finish.oak(), black = finish.black();
  block(g, [width, 0.1, 0.022], [0, 1.65, -0.02], oak, 0.004); // rail
  block(g, [width, 0.022, 0.24], [0, 1.9, 0.08], oak, 0.004); // shelf
  const step = width / hooks;
  for (let i = 0; i < hooks; i++) {
    const x = -width / 2 + step * (i + 0.5);
    block(g, [0.016, 0.016, 0.07], [x, 1.69, 0.025], black, 0.006);
  }
  // coats on every other hook from the second, so they stay within the rail; a long coat, then a
  // jacket, then a long coat...
  coats.slice(0, Math.floor((hooks - 1) / 2)).forEach((col, i) => {
    const x = -width / 2 + step * (1 + 2 * i + 0.5);
    const c = shade(new THREE.Mesh(coatGeometry({ length: i % 2 ? 0.72 : 0.98, seed: i * 1.7 }), finish.fabric(col)));
    c.position.set(x, 1.7, 0.085);
    g.add(c);
  });
  return piece(g, "coatHooks", width, 0.24, { height: 1.92 });
}

/**
 * A coat hanging from a hook at its origin (#44): a flattened tube that narrows to the collar,
 * sloping shoulders, the sleeves along its sides, folds that deepen towards the hem. `length`
 * metres from the hook to the hem. UVs in metres for the fabric finishes.
 */
function coatGeometry({ length = 0.98, seed = 0 } = {}) {
  const parts = [];
  // the body: a 40 x 24 tube whose half-width and half-depth follow the coat down (t from the collar)
  const body = new THREE.CylinderGeometry(1, 1, 1, 40, 24, false);
  const pos = body.attributes.position;
  const width = (t) => (t < 0.08 ? 0.05 + (t / 0.08) * 0.13 : t < 0.16 ? 0.18 + ((t - 0.08) / 0.08) * 0.03 : 0.21 + (t - 0.16) * 0.05);
  const depth = (t) => (t < 0.08 ? 0.03 + (t / 0.08) * 0.03 : 0.06 - (t - 0.08) * 0.012);
  for (let i = 0; i < pos.count; i++) {
    const t = 0.5 - pos.getY(i); // 0 at the collar (top), 1 at the hem
    const a = Math.atan2(pos.getZ(i), pos.getX(i));
    const r = Math.hypot(pos.getX(i), pos.getZ(i));
    // folds: a few soft ripples across the front and back, deeper down the coat
    const fold = 1 + 0.07 * Math.max(0, t - 0.2) * Math.sin(a * 7 + seed) + 0.03 * t * Math.sin(a * 13 + 2 * seed);
    pos.setXYZ(i, Math.cos(a) * r * width(t) * fold, -t * length, Math.sin(a) * r * depth(t) * fold);
  }
  body.computeVertexNormals();
  parts.push(body);
  // the sleeves: thin tubes hanging from the shoulders along the body, a little forward
  for (const s of [-1, 1]) {
    const sleeve = new THREE.CylinderGeometry(0.045, 0.05, length * 0.55, 12, 1, false);
    sleeve.translate(0, -length * 0.55 / 2, 0);
    sleeve.rotateZ(s * 0.06);
    sleeve.translate(s * 0.2, -0.1, 0.012);
    parts.push(sleeve);
  }
  const geo = mergeGeometries(parts.map((p) => (p.index ? p.toNonIndexed() : p)));
  return metricUV(geo);
}

/** Entrance bench: an oak seat on two panel legs, a shoe shelf under it. */
export function bench({ width = 1.0, depth = 0.34, height = 0.45 } = {}) {
  const g = new THREE.Group();
  const oak = finish.oak();
  block(g, [width, 0.035, depth], [0, height - 0.035, 0], oak, 0.006);
  for (const s of [-1, 1]) block(g, [0.03, height - 0.035, depth - 0.02], [s * (width / 2 - 0.04), 0, 0], oak, 0.004);
  block(g, [width - 0.1, 0.02, depth - 0.04], [0, 0.1, 0], oak, 0.004);
  return piece(g, "bench", width, depth);
}

/**
 * Front-loading washing machine (60 x 60 x 85): white, a round door with a chrome ring and dark
 * glass, a control strip with a dial. `dryer: true` stacks a dryer on it (on a stacking frame).
 */
export function washer({ dryer = false } = {}) {
  const g = new THREE.Group();
  const white = finish.lacquer("#f3f3f1"), chrome = finish.chrome(), black = finish.black();
  const unit = (y0) => {
    block(g, [0.6, 0.85, 0.58], [0, y0, 0], white, 0.02);
    block(g, [0.56, 0.1, 0.006], [0, y0 + 0.72, 0.293], finish.lacquer("#e2e2e0"), 0.003); // control strip
    const dial = shade(new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.02, 24), chrome));
    dial.rotation.x = Math.PI / 2;
    dial.position.set(0.18, y0 + 0.77, 0.3);
    g.add(dial);
    const ring = shade(new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.022, 12, 40), chrome));
    ring.position.set(0, y0 + 0.4, 0.3);
    g.add(ring);
    const glass = shade(new THREE.Mesh(new THREE.CircleGeometry(0.155, 40), black));
    glass.position.set(0, y0 + 0.4, 0.302);
    g.add(glass);
  };
  unit(0);
  if (dryer) {
    block(g, [0.6, 0.04, 0.58], [0, 0.85, 0], finish.lacquer("#dcdcda"), 0.004); // stacking frame
    unit(0.89);
  }
  return piece(g, "washer", 0.6, 0.6, { height: dryer ? 1.74 : 0.85 });
}

/**
 * Things on a bathroom ledge (the top of the WC's box, a shelf, a vanity): a tray with a soap
 * dispenser and a toothbrush cup with two brushes. `width` x 0.12, origin at its bottom centre:
 * place it at the ledge's height. The pump in the `fittings`' metal (FITTINGS, the house style's unless named).
 */
export function bathAccessories({ width = 0.3, tray = "#2a2b2c", fittings } = {}) {
  const F = fittingsOf(fittings);
  const g = new THREE.Group();
  block(g, [width, 0.012, 0.12], [0, 0, 0], finish.metal(tray), 0.004);
  const cyl = (r, h, x, y, mat, seg = 24) => {
    const c = shade(new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, seg), mat));
    c.position.set(x, y + h / 2, 0);
    g.add(c);
    return c;
  };
  // soap dispenser: an amber glass bottle, a pump
  const amber = m("amberGlass", () => new THREE.MeshStandardMaterial({ color: "#8a5a2b", roughness: 0.15, transparent: true, opacity: 0.85 }));
  cyl(0.033, 0.13, -width / 4, 0.012, amber);
  cyl(0.012, 0.03, -width / 4, 0.142, F.metal, 12);
  block(g, [0.008, 0.008, 0.04], [-width / 4, 0.165, 0.015], F.metal);
  // toothbrush cup, two brushes leaning in it
  cyl(0.032, 0.1, width / 4, 0.012, finish.ceramic());
  for (const [dx, col] of [[-0.01, "#7fa7b5"], [0.012, "#e9e3d6"]]) {
    const b = shade(new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.18, 0.012), finish.lacquer(col)));
    b.position.set(width / 4 + dx, 0.14, 0);
    b.rotation.z = dx * 12;
    g.add(b);
  }
  return piece(g, "bathAccessories", width, 0.12, { height: 0.22 });
}

/** Folded towels stacked (their colours from the bottom), `width` x `depth`. */
export function towelStack({ colors = ["#e7e2d8", "#cfc7b8", "#f2efe9"], width = 0.36, depth = 0.26 } = {}) {
  const g = new THREE.Group();
  colors.forEach((col, i) => {
    const t = block(g, [width - i * 0.01, 0.055, depth - i * 0.008], [(i % 2 ? 0.006 : -0.004), i * 0.055, 0], finish.towel(col), 0.022);
    t.rotation.y = (i - 1) * 0.03;
  });
  return piece(g, "towelStack", width, depth, { height: colors.length * 0.055 });
}

/** A woven laundry basket with its lid, `diameter` x `height`. */
export function laundryBasket({ diameter = 0.38, height = 0.55, color = "#b9a47f" } = {}) {
  const g = new THREE.Group();
  const weave = finish.weave(color);
  const body = shade(new THREE.Mesh(metricUV(new THREE.CylinderGeometry(diameter / 2, diameter / 2 - 0.03, height - 0.03, 32)), weave));
  body.position.y = (height - 0.03) / 2;
  g.add(body);
  const lid = shade(new THREE.Mesh(metricUV(new THREE.CylinderGeometry(diameter / 2 + 0.01, diameter / 2 + 0.01, 0.03, 32)), weave));
  lid.position.y = height - 0.015;
  g.add(lid);
  return piece(g, "laundryBasket", diameter + 0.02, diameter + 0.02, { height });
}

/** Flush ceiling light (opal disc), for halls, bathrooms and low rooms. Its origin is on the ceiling. */
export function ceilingLight({ diameter = 0.32 } = {}) {
  const g = new THREE.Group();
  const disc = new THREE.Mesh(new THREE.CylinderGeometry(diameter / 2, diameter / 2 - 0.02, 0.06, 32),
    m("opal", () => new THREE.MeshStandardMaterial({ color: "#ffffff", emissive: "#fff3e0", emissiveIntensity: 0.9, roughness: 0.4 })));
  disc.position.y = -0.03;
  g.add(disc);
  return piece(g, "ceilingLight", diameter, diameter, { hang: true, height: 0.06 });
}

/** Flat rug: a cotton weave in `color`, else the house style's (RUGS; `rug` names one, `room` takes a room's). */
export function rug({ width = 2.0, depth = 1.4, color, rug: name, room } = {}) {
  const g = new THREE.Group();
  const r = block(g, [width, 0.012, depth], [0, 0, 0], finish.weave(color ?? entry(RUGS, "rug", { piece: name, room })));
  r.castShadow = false;
  return piece(g, "rug", width, depth, { flat: true });
}

// --------------------------------------------------------------------------
// Scanned models (Poly Haven, CC0), served from kit/assets/polyhaven/<id>/<id>.gltf
// --------------------------------------------------------------------------

const VISTHETIQUE = "“Modern Apartment” by visthetique, CC BY 4.0";

export const MODELS = {
  "armchair-oak-leather": { id: "modern_arm_chair_01", rotate: 0 },
  "side-table-oak": { id: "side_table_01", rotate: 0 },
  "cube-shelf-oak": { id: "wooden_display_shelves_01", rotate: -Math.PI / 2 }, // faces +x in the file
  "pendant-globe": { id: "modern_ceiling_lamp_01", rotate: 0, hang: true },
  "plant-large": { id: "potted_plant_02", rotate: 0 },
  "plant-small": { id: "potted_plant_04", rotate: 0 },
  "vase-white": { id: "ceramic_vase_01", rotate: 0 },
  "coffee-table-oak": { id: "modern_coffee_table_01", rotate: Math.PI / 2 }, // long side along x
  "sideboard-walnut": { id: "modern_wooden_cabinet", rotate: 0 },
  // Sketchfab, CC Attribution: the author must be credited where the scene is shown (credits()).
  // Fetched with a SKETCHFAB_TOKEN by kit/scripts/fetch_models.mjs into kit/assets/sketchfab/<name>.glb.
  "bed-messy-grey": { fallback: "bed", file: "sketchfab/messy-bed.glb", uid: "a2b2645701c94fa49e65661806219c6b", rotate: 0,
    credit: "“Messy bed 2.0” by thethieme, CC BY 4.0" },
  "bed-soho-white": { fallback: "bed", file: "sketchfab/soho-bed.glb", uid: "97e361e8beda4112ac5b1b5bcd388cdf", rotate: 0,
    credit: "“Soho bed” by BertO, CC BY 4.0" },
  "sofa-grey-cushions": { fallback: "sofa", file: "sketchfab/modern-sofa.glb", uid: "ac92f6e97eaa43c4ad6cb8f7c65ac43f", rotate: 0,
    credit: "“Modern Sofa” by 3dimentionalben, CC BY 4.0" },
  // `dressed`: modelled with its own cushions, the house style's are not added (interior.js roomDetails)
  "sofa-modular-l": { fallback: "sofa", file: "sketchfab/modular-sofa.glb", uid: "c7a0c35f4f0b49f8b4fea273f9014001", rotate: 0, scale: 0.01, dressed: true,
    credit: "“Sofa” by GreenG, CC BY 4.0" },
  // Bought: Aurélien Martel's "PBR Archviz Asset Pack" (Fab, Standard license), one light Scandinavian
  // flat, in kit/assets/licensed/martel (kit/scripts/licensed/pack.mjs). The license allows them in a
  // private repository and image only; where one cannot be loaded, the parametric piece of the same
  // kind (or nothing) stands in.
  // `nominal`: the size the piece stands for when it differs from its bounding box (a bed: its
  // mattress, the duvet hangs over), what model(name, { width, length }) scales from.
  "bed-oak-linen": { licensed: "martel/bed.glbx", fallback: "bed", rotate: 0, nominal: [1.4, 2.0] },
  "nightstand-round-black": { licensed: "martel/nightstand.glbx", fallback: "nightstand", rotate: 0 },
  "sideboard-teak": { licensed: "martel/dresser.glbx", rotate: 0 },
  "sofa-modular-grey": { licensed: "martel/couch.glbx", fallback: "sofa", rotate: 0 },
  "pouf-knit": { licensed: "martel/pouffe.glbx", rotate: 0 },
  "coffee-table-oval-white": { licensed: "martel/lowtable.glbx", rotate: Math.PI / 2 },
  "coffee-table-oval-black": { licensed: "martel/lowtable2.glbx", rotate: Math.PI / 2 },
  "dining-table-white": { licensed: "martel/dinnertable.glbx", rotate: 0 },
  "dining-chair-grey": { licensed: "martel/chair.glbx", fallback: "chair", rotate: 0 },
  // the same chair stained dark (`tint` multiplies its colours): a charcoal seat on dark oak legs
  "dining-chair-black": { licensed: "martel/chair.glbx", fallback: "chair", rotate: 0, tint: "#5c544e" },
  "desk-trestle-white": { licensed: "martel/desk.glbx", rotate: 0 },
  "desk-chair-leather": { licensed: "martel/deskchair.glbx", rotate: 0 },
  "step-stool-black": { licensed: "martel/footboard.glbx", rotate: 0 },
  "rug-grey-pattern": { licensed: "martel/carpet.glbx", fallback: "rug", rotate: 0 },
  "curtain-grey": { licensed: "martel/curtain1.glbx", rotate: Math.PI / 2 },
  "curtain-grey-wide": { licensed: "martel/curtain4.glbx", rotate: Math.PI / 2 },
  "radiator-white": { licensed: "martel/heater.glbx", rotate: Math.PI / 2 },
  "wall-art-gallery": { licensed: "martel/posters.glbx", rotate: 0 },
  "mirror-round": { licensed: "martel/mirror.glbx", rotate: 0 },
  "floor-lamp-black": { licensed: "martel/floorlamp.glbx", rotate: 0 },
  "pendant-cluster": { licensed: "martel/ceilinglight.glbx", rotate: 0, hang: true },
  "pendant-drum": { licensed: "martel/ceilinglight2.glbx", rotate: 0, hang: true },
  "plant-ficus": { licensed: "martel/ficus.glbx", rotate: 0 },
  "plant-leafy-white-pot": { licensed: "martel/interiorplant.glbx", rotate: 0 },
  "plant-ivy": { licensed: "martel/ivypot.glbx", rotate: 0 },
  "planter-herbs": { licensed: "martel/mintplanter-003.glbx", rotate: 0 },
  "vase-dry-branches": { licensed: "martel/modernvase.glbx", rotate: 0 },
  "candle-holder-brass": { licensed: "martel/candleholder.glbx", rotate: 0 },
  "clock-black": { licensed: "martel/clock.glbx", rotate: 0 },
  "photo-frame": { licensed: "martel/photoframe.glbx", rotate: 0 },
  "book-open": { licensed: "martel/openbook.glbx", rotate: 0 },
  "teapot": { licensed: "martel/teapot.glbx", rotate: 0 },
  "plate": { licensed: "martel/plate1.glbx", rotate: 0 },
  "wine-glass": { licensed: "martel/wineglass.glbx", rotate: 0 },
  "cup": { licensed: "martel/cup2.glbx", rotate: 0 },
  "bowls-black": { licensed: "martel/bowls.glbx", rotate: 0 },
  "toaster": { licensed: "martel/toaster.glbx", rotate: 0 },
  "bottle-oil": { licensed: "martel/oilbottle.glbx", rotate: 0 },
  // CC Attribution (credited in the viewer): pieces of visthetique's "Modern Apartment" (Sketchfab),
  // split and masked like the bought ones (kit/scripts/licensed/pack.mjs)
  "coffee-machine-black": { licensed: "visthetique/coffee-maker.glbx", rotate: 0, credit: VISTHETIQUE },
  "fridge-black-glass": { licensed: "visthetique/refrigator-001.glbx", rotate: 0, credit: VISTHETIQUE },
  "hood-angled-black": { licensed: "visthetique/hood.glbx", rotate: 0, credit: VISTHETIQUE },
  "plant-hanging": { licensed: "visthetique/flower.glbx", rotate: 0, hang: true, credit: VISTHETIQUE },
  "shoe-cabinet-white": { licensed: "visthetique/shoerack.glbx", rotate: -Math.PI / 2, credit: VISTHETIQUE },
};
// absolute: renderer snapshots (kit/versions/<name>/) share the working copy's assets
const ASSETS = new URL("/kit/assets/", import.meta.url);

/**
 * Bought models (`licensed: "<pack>/<name>.glbx"`, in kit/assets/licensed/): their license forbids
 * handing out the files and asks to keep the people who view a scene from extracting them, so
 * they are stored and served masked: a GLB XORed with this key, behind a 4-byte tag. Not a
 * secret, just not a file anyone can open as a model. XOR is its own inverse: the same function
 * masks (kit/scripts/licensed/pack.mjs) and unmasks (model()).
 */
const MASK_TAG = "HGX1";
const MASK_KEY = new TextEncoder().encode("housegen:licensed-furniture:do-not-redistribute");
export function maskLicensed(bytes, masked) {
  const tag = new TextEncoder().encode(MASK_TAG);
  const body = masked ? bytes.subarray(tag.length) : bytes;
  if (masked && !tag.every((b, i) => bytes[i] === b)) throw new Error("not a masked licensed model");
  const out = new Uint8Array((masked ? 0 : tag.length) + body.length);
  if (!masked) out.set(tag);
  const at = masked ? 0 : tag.length;
  for (let i = 0; i < body.length; i++) out[at + i] = body[i] ^ MASK_KEY[i % MASK_KEY.length];
  return out;
}

async function loadGLTF(spec, file) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  if (!spec.licensed) return loader.loadAsync(new URL(file, ASSETS).href);
  const r = await fetch(new URL(file, ASSETS).href);
  if (!r.ok) throw new Error(`${file}: ${r.status}`);
  return loader.parseAsync(maskLicensed(new Uint8Array(await r.arrayBuffer()), true).buffer, "");
}
const _used = new Set();
let _abo = false;
const ABO_CREDIT = "Amazon Berkeley Objects, © Amazon.com, CC BY 4.0";
// shared with the runtime (it sends the page's credits to the app) without importing this module
globalThis.__housekitCredits = () => credits();

/** Credit lines of the attribution-licensed models this page has loaded (for the page's credits). */
export function credits() {
  const lines = [..._used].map((n) => MODELS[n].credit).filter(Boolean);
  return [...new Set(_abo ? [...lines, ABO_CREDIT] : lines)];
}

// --------------------------------------------------------------------------
// Decor by role (#90): fx.model("vase", { height }) draws one of the role's pieces (objects.js)
// --------------------------------------------------------------------------

// the lamps (#102) are drawn for light fixtures only (decor.js), never by `model`: a lamp without its light
export const LAMP_ROLES = new Set(["table-lamp", "desk-lamp", "floor-lamp", "pendant"]);
const byRole = (list) => list.reduce((m, o) => ((m[o.role] ??= []).push(o), m), {});
/** The decor roles `model` takes besides the catalogue names: role -> its pieces. */
export const ROLES = byRole(OBJECTS.filter((o) => o.role !== "foliage" && !LAMP_ROLES.has(o.role)));
const LAMPS = byRole(OBJECTS.filter((o) => LAMP_ROLES.has(o.role)));
// floor pots take the tall plants only: a low, wide one scaled to 1.3 m would spread over two metres
const FOLIAGE = { foliage: OBJECTS.filter((o) => o.role === "foliage" && !o.tall), "tall-foliage": OBJECTS.filter((o) => o.role === "foliage" && o.tall) };
// a plant in a pot of the catalogue: its total height by default, and the Poly Haven parts that are not its leaves
const POTTED = { "pot-plant": 0.45, "floor-plant": 1.3 };
const NOT_LEAVES = /_(pot|dirt|pebbles|soil|ground)$/;
// stretched to the size asked on each side; every other piece keeps its proportions
const FLAT = new Set(["rug", "runner"]);
// furniture keeps its real height and is stretched no more than STRETCH to the width and length asked: a sofa 10 cm
// longer still reads as that sofa, a taller one does not
const FURNITURE = new Set(["sofa", "armchair", "dining-chair", "dining-table", "coffee-table", "bed", "nightstand", "desk"]);
const STRETCH = 1.25;
// one piece for the whole room: the chairs round a table, the nightstands either side of a bed, a pair of armchairs
const MATCHED = new Set(["dining-chair", "nightstand", "armchair"]);
const PARAMETRIC = {
  bed: ({ width, length }) => bed({ width, length }),
  sofa: ({ width, length }) => sofa({ width, depth: length }),
  nightstand: ({ width, length }) => nightstand({ width, depth: length }),
};
const BASE = new Set(["rug", "runner", "sideboard", "ottoman", "bench", ...FURNITURE].filter((r) => r !== "armchair"));
/**
 * Rooms' accents, by set (styles.js "accents"): each room of a house takes one of its style's set, the tone of the
 * catalogue decor it favours (null: the quiet pieces) and the duvet and throw colours of a catalogue bed made up in
 * linen. `colours` is scandinavian's (warm, cool, green or none), `muted` contemporary's (olive, sand or grey).
 */
export const ACCENTS = {
  colours: [
    { name: "warm", tone: "warm", duvets: ["#ece8e0", "#d8c7b0"], throws: ["#b4734f", "#a08a6a"] },
    { name: "cool", tone: "cool", duvets: ["#e6e8ea", "#c9d0d6"], throws: ["#5d6f80", "#7f8c96"] },
    { name: "green", tone: "green", duvets: ["#ece8e0", "#c8cdbd"], throws: ["#7d8a6a", "#5f6b55"] },
    { name: "none", tone: null, duvets: ["#ece8e0", "#e4ddd0", "#d9d8d4"], throws: ["#8a8379", "#5b5e60"] },
  ],
  muted: [
    { name: "olive", tone: "green", duvets: ["#ece8e0", "#c8cdbd"], throws: ["#6c6c4c", "#7d8a6a"] },
    { name: "sand", tone: "warm", duvets: ["#ece8e0", "#e4ddd0"], throws: ["#cdbfa6", "#a08a6a"] },
    { name: "grey", tone: null, duvets: ["#e4ddd0", "#d9d8d4"], throws: ["#8a8379", "#5b5e60"] },
  ],
};
const QUIET = ACCENTS.colours[3];
const TOO_FAR = Math.log(1.6); // a piece scaled further than this from its real size looks wrong

export function hash(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}

export function shuffled(list, seed) {
  const a = [...list];
  let t = seed;
  const rnd = () => { // mulberry32
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// the same scene draws the same pieces: its project (scenes/<id>/… in the page's path) seeds the decks, so its
// versions and the photo export agree; __housekitSeed overrides it
export function sceneKey() {
  return String(globalThis.__housekitSeed ?? String(globalThis.location?.pathname ?? "").match(/scenes\/([^/]+)/)?.[1] ?? "");
}

// the accent of the room named `room` (null without one): one of the house style's set, by the scene and the name
function roomAccent(room) {
  if (room == null) return null;
  const set = entry(ACCENTS, "accents", { room });
  return set[hash(`${sceneKey()}|room|${room}`) % set.length];
}

function before(a, b) {
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] < b[k];
  return false;
}

// A catalogue bed is stretched round the mattress asked with the kit's own frame (bed()), whatever its model: every
// bed of every style takes the same place, so a Restyle moves no bed, no nightstand and closes no passage (#120): a
// model's own frame is up to 35 cm longer and 28 cm wider than its mattress.
const BED_FRAME = [0.06, 0.08];
const BED_SIZE = [1.6, 2.0];

// [x, z] factors that stretch a catalogue bed's box (`sx` x `sz`) round the mattress asked and BED_FRAME
const bedScale = (sx, sz, width, length) => [(width + BED_FRAME[0]) / sx, (length + BED_FRAME[1]) / sz];

const off = (a, b) => (a && b ? Math.abs(Math.log(a / b)) : 0);
const band = (r) => (r <= Math.log(1.1) ? 0 : r <= Math.log(STRETCH) ? 1 : 2);

// furniture is stretched to the width and length asked: 0 within 10 %, 1 within STRETCH, 2 beyond; a bed, stretched
// round its frame, must also draw its own mattress within 10 % of the size asked
function misfit(o, width, length) {
  if (!o.mattress) {
    const [w, l] = o.nominal ?? o.size;
    return Math.max(band(off(width, w)), band(off(length, l)));
  }
  const k = bedScale(o.size[0], o.size[1], width, length);
  const mattress = Math.max(off(o.nominal[0] * k[0], width), off(o.nominal[1] * k[1], length));
  return mattress > Math.log(1.1) ? 2 : Math.max(...k.map((v) => band(off(v, 1))));
}

const _decks = new Map();
const _taken = new Map();
const _matched = new Map();

/** Forget the pieces drawn so far (a new scene on the same page, the tests). */
export function resetObjects() {
  _decks.clear();
  _taken.clear();
  _matched.clear();
}

/**
 * The piece a role call draws, and the tone of the room's accent: among the role's pieces the house style may draw
 * (objects.js `styles`), the least drawn in this scene (no piece twice while the role has others), then one near the
 * size asked, then one that goes with the room's accent (`room`: its name; one of the style's ACCENTS, from the scene
 * and the name), in the scene's own shuffled order.
 */
export function pickObject(role, { width, length, height, room } = {}) {
  const all = FOLIAGE[role] ?? LAMPS[role] ?? ROLES[role];
  if (!all) throw new Error(`unknown role ${role}. Roles: ${Object.keys(ROLES).join(", ")}`);
  const key = sceneKey();
  const style = styleName();
  if (!_decks.has(`${style}|${role}`)) {
    const own = all.filter((o) => o.styles?.includes(style));
    if (!own.length) throw new Error(`no ${role} in the ${style} style (objects.js styles)`);
    _decks.set(`${style}|${role}`, shuffled(own, hash(`${key}|${role}`)));
  }
  const accent = roomAccent(room)?.tone;
  const set = MATCHED.has(role) && room != null ? `${role}|${room}` : null;
  if (set && _matched.has(set)) return { piece: _matched.get(set), accent: accent ?? null };
  const [want, axis] = height ? [height, 2] : width ? [width, 0] : length ? [length, 1] : [0, 0];
  // a stager keeps the large pieces quiet and lets the small ones carry the room's colour; a style may want them dark
  const dark = entry(FURNITURE_TONES, "furnitureTone", { room, kind: role }).dark;
  const quiet = (o) => ["neutral", "dark"].includes(o.tone) ? 0 : o.tone === accent ? (BASE.has(role) ? 1 : 0) : 2;
  const tone = (o) => dark ? quiet(o) * 2 + (o.tone === "dark" ? 0 : 1) : quiet(o);
  const score = (o, i) => [
    _taken.get(o.id) ?? 0,
    FURNITURE.has(role) ? misfit(o, width, length) : want && !FLAT.has(role) && Math.abs(Math.log(want / o.size[axis])) > TOO_FAR ? 1 : 0,
    tone(o),
    i,
  ];
  let best = null;
  _decks.get(`${style}|${role}`).forEach((o, i) => {
    const s = score(o, i);
    if (!best || before(s, best.s)) best = { o, s };
  });
  _taken.set(best.o.id, (_taken.get(best.o.id) ?? 0) + 1);
  if (set) _matched.set(set, best.o);
  return { piece: best.o, accent: accent ?? null };
}

async function loadPiece(o) {
  const file = o.abo || o.ph ? `objects/${o.id}.glb` : `made/${o.id}.glb`;
  if (!_loaded.has(file)) _loaded.set(file, loadGLTF({}, file).catch(() => null));
  const gltf = await _loaded.get(file);
  if (!gltf) console.warn(`housekit: ${o.role} ${o.id} (${file}) not available`);
  else if (o.abo) _abo = true;
  return gltf;
}

/**
 * Catalogue piece `o` bottom-centred on the origin at its real size, its meshes shaded: [the group, its size], null
 * when it does not load. The group is tagged with the piece's id (`catalogue`): the photo service frames the same id
 * at full resolution in its place (photo/blender/catalogue.py).
 */
export async function catalogueModel(o) {
  const gltf = await loadPiece(o);
  if (!gltf) return null;
  const inner = gltf.scene.clone(true);
  inner.traverse((m) => { if (m.isMesh) shade(m); });
  const [wrap, size] = grounded(inner);
  wrap.userData.catalogue = o.id;
  return [wrap, size];
}

// bottom-centred on the origin: the group and its size
function grounded(object) {
  const wrap = new THREE.Group();
  wrap.add(object);
  wrap.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  const c = box.getCenter(new THREE.Vector3());
  object.position.set(-c.x, -box.min.y, -c.z);
  return [wrap, box.getSize(new THREE.Vector3())];
}

// how far the meshes of `object` reach from its vertical axis, in its own frame: the same however it is turned
function reach(object) {
  object.updateMatrixWorld(true);
  const inv = object.matrixWorld.clone().invert(), m = new THREE.Matrix4(), v = new THREE.Vector3();
  let r = 0;
  object.traverse((o) => {
    const p = o.isMesh && o.geometry.attributes.position;
    if (!p) return;
    m.multiplyMatrices(inv, o.matrixWorld);
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(m);
      r = Math.max(r, Math.hypot(v.x, v.z));
    }
  });
  return r;
}

/**
 * A plant of the catalogue's foliage in a pot of the role, `height` tall in all: the pot at its real size (no more
 * than half the plant's height), the leaves from its rim, a little soil. The spike's potted() (stage.py). `spread`
 * bounds the leaves to that diameter round the pot.
 */
async function pottedPlant(role, { height, room, spread } = {}) {
  const total = height ?? POTTED[role];
  for (let attempt = 0; attempt < 3; attempt++) {
    const { piece: o } = pickObject(role, { height: total * 0.4, room });
    const { piece: f } = pickObject(total >= 1.2 ? "tall-foliage" : "foliage", { room, height: total - total * 0.4 });
    // how often the scene has drawn this plant, read before the models load: other plants take it meanwhile (#127)
    const drawn = _taken.get(f.id);
    const [pot, leaves] = await Promise.all([loadPiece(o), loadPiece(f)]);
    if (!pot || !leaves) continue;
    const g = new THREE.Group();
    const [p, ps] = grounded(pot.scene.clone(true));
    const k = Math.min(1, (total * 0.5) / ps.y);
    p.scale.setScalar(k);
    p.userData.catalogue = o.id;
    g.add(p);
    const rim = ps.y * k * 0.93;
    const plant = leaves.scene.clone(true);
    const parts = [];
    plant.traverse((m) => { if (m.isMesh) parts.push(m); });
    // a file holding variants side by side (leaves_a, bark_a …, or _a, _b …): the one the scene draws
    // the glTF node's name: a mesh of several primitives is a group named after the node
    const tag = (m) => {
      for (let o = m; o && o !== plant; o = o.parent) if (NOT_LEAVES.test(o.name) || /_[a-z]$/.test(o.name)) return o.name;
      return m.name;
    };
    const letter = (m) => (tag(m).match(/_([a-z])$/) ?? [])[1];
    const variants = [...new Set(parts.map(letter).filter(Boolean))].sort();
    const chosen = variants.length ? variants[hash(`${sceneKey()}|${room ?? ""}|${f.id}|${drawn}`) % variants.length] : null;
    for (const m of parts) if (NOT_LEAVES.test(tag(m)) || (chosen && letter(m) && letter(m) !== chosen)) m.parent.remove(m);
    plant.traverse((m) => { if (m.isMesh) shade(m); });
    const [l, ls] = grounded(plant);
    // the photo service keeps the same variant of the same plant (photo/blender/catalogue.py)
    l.userData = { catalogue: f.id, ...(chosen ? { variant: chosen } : {}) };
    l.scale.setScalar(Math.min(Math.max(total - rim, 0.12) / ls.y, total * 1.2 / Math.max(ls.x, ls.z), spread ? spread / 2 / reach(l) : Infinity));
    l.rotation.y = (hash(`${f.id}|${o.id}`) % 360) * Math.PI / 180;
    l.position.y = rim - 0.01;
    g.add(l);
    const soil = new THREE.Mesh(new THREE.CircleGeometry(Math.min(ps.x, ps.z) * k * 0.44, 24),
      new THREE.MeshStandardMaterial({ color: "#3b2f26", roughness: 1 }));
    soil.rotation.x = -Math.PI / 2;
    soil.position.y = rim;
    g.add(soil);
    p.traverse((m) => { if (m.isMesh) shade(m); });
    g.updateMatrixWorld(true);
    const size = new THREE.Box3().setFromObject(g).getSize(new THREE.Vector3());
    return piece(g, role, ps.x * k, ps.z * k, { height: size.y, model: `${o.id}+${f.id}` });
  }
  return piece(new THREE.Group(), role, 0, 0);
}

/** Give a cloth's grid (nx × nz cells) its thickness, a round hem, and `fringe` metres of strands along its front end. */
function hem(pos, uv, idx, nx, nz, thick, fringe) {
  const n = (nx + 1) * (nz + 1), at = (k) => new THREE.Vector3(pos[3 * k], pos[3 * k + 1], pos[3 * k + 2]);
  const normals = Array.from({ length: n }, (_, k) => {
    const i = k % (nx + 1), j = Math.floor(k / (nx + 1));
    const du = at(j * (nx + 1) + Math.min(nx, i + 1)).sub(at(j * (nx + 1) + Math.max(0, i - 1)));
    const dv = at(Math.min(nz, j + 1) * (nx + 1) + i).sub(at(Math.max(0, j - 1) * (nx + 1) + i));
    return dv.cross(du).normalize();
  });
  const push = (p, k) => { pos.push(p.x, p.y, p.z); uv.push(uv[2 * k], uv[2 * k + 1]); return pos.length / 3 - 1; };
  const under = normals.map((d, k) => push(at(k).addScaledVector(d, -thick), k));
  for (let q = 0, top = idx.length; q < top; q += 3) idx.push(under[idx[q]], under[idx[q + 2]], under[idx[q + 1]]);
  const rim = [];
  for (let i = 0; i < nx; i++) rim.push(i);
  for (let j = 0; j < nz; j++) rim.push(j * (nx + 1) + nx);
  for (let i = nx; i > 0; i--) rim.push(nz * (nx + 1) + i);
  for (let j = nz; j > 0; j--) rim.push(j * (nx + 1));
  const centre = at(Math.floor(nz / 2) * (nx + 1) + nx / 2);
  const round = rim.map((k) => {
    const i = k % (nx + 1), j = Math.floor(k / (nx + 1));
    const inwards = at(Math.min(nz - 1, Math.max(1, j)) * (nx + 1) + Math.min(nx - 1, Math.max(1, i)));
    const out = at(k).sub(inwards.distanceTo(at(k)) > 1e-6 ? inwards : centre).normalize();
    return push(at(k).addScaledVector(normals[k], -thick / 2).addScaledVector(out, thick / 2), k);
  });
  rim.forEach((k, r) => {
    const r1 = (r + 1) % rim.length, l = rim[r1];
    idx.push(k, l, round[r], l, round[r1], round[r], round[r], round[r1], under[k], round[r1], under[l], under[k]);
  });
  if (!fringe) return;
  for (let i = 0; i <= nx; i++) {
    const k = nz * (nx + 1) + i, a = at(k).addScaledVector(normals[k], -thick / 2), r = 0.0022;
    const sway = 0.006 * Math.sin(i * 2.7), long = fringe * (0.88 + 0.12 * Math.sin(i * 5.1));
    const ring = (y, x, s) => [0, 1, 2].map((e) => push(new THREE.Vector3(a.x + x + s * Math.cos(e * 2.094), a.y - y, a.z + s * Math.sin(e * 2.094)), k));
    const [up, low] = [ring(-0.004, 0, r), ring(long, sway, r * 1.3)];
    for (let e = 0; e < 3; e++) idx.push(up[e], up[(e + 1) % 3], low[e], up[(e + 1) % 3], low[(e + 1) % 3], low[e]);
  }
}

/**
 * A cloth draped over a bed (the interior pilot's): a sheet `width` wide from z0 to z1 at height `y`, falling `side`
 * at its sides and `foot` at its far end, with a little waviness.
 */
const FALL = { span: 0.075, power: 1.3 };
function drape(width, z0, z1, y, material, { side = 0.17, foot = 0.14, wave = 1, thick = 0, fringe = 0 } = {}) {
  const nx = 48, nz = 44, pos = [], uv = [], idx = [];
  for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
    const u = i / nx, v = j / nz, x = (u - 0.5) * width, z = z0 + v * (z1 - z0);
    const s = Math.pow(Math.max(0, (Math.abs(u - 0.5) - 0.425) / 0.075), 1.3);
    const f = Math.pow(Math.max(0, (v - 1 + FALL.span) / FALL.span), FALL.power);
    const waves = wave * (0.007 * Math.sin(x * 31 + z * 8) + 0.009 * Math.sin(x * 13 - z * 16));
    // a thick cloth's hanging end falls in soft folds, outwards only
    const fold = thick ? 0.006 * Math.min(1, f) * (1 + Math.sin(x * 38 + 0.8 * Math.sin(x * 11))) : 0;
    pos.push(x, y + waves - side * s - foot * f, z + fold);
    uv.push(u * width, v * (z1 - z0));
  }
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const a = j * (nx + 1) + i, b = a + nx + 1;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  if (thick) hem(pos, uv, idx, nx, nz, thick, fringe);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  geo.userData.metricUV = true;
  const mat = m(`drape:${material.uuid}`, () => { const c = material.clone(); c.side = THREE.DoubleSide; return c; });
  return shade(new THREE.Mesh(geo, mat));
}

/**
 * Layered bedding (BEDDING `layered`) on a mattress whose top is at `top`, `width` wide from `head` to `foot`
 * (z), centred on x = `cx`: a sheet turned down, the duvet over it, a throw across, two sleeping pillows and two
 * square ones against the head, the cushions in front of them (one of each on a single bed). `drop`: how far the
 * cloths fall at the sides.
 */
function layers(g, dress, { width, top, head, foot, cx = 0, drop = 0.2, pillows = true }) {
  const L = foot - head, mid = (head + foot) / 2;
  const add = (mesh) => { mesh.position.x = cx; g.add(mesh); return mesh; };
  add(drape(width + 0.14, mid - L * 0.12, foot + 0.05, top + 0.025, finish.linen(dress.sheet), { side: drop, foot: Math.min(0.16, drop) }));
  add(drape(width + 0.16, mid - L * 0.04, foot + 0.06, top + 0.04, finish.wool(dress.duvet), { side: drop + 0.02, foot: Math.min(0.2, drop) }));
  add(drape(width + 0.2, mid + L * 0.18, mid + L * 0.42, top + 0.075, finish.weave(dress.throw), { side: 0.12, foot: 0.02, wave: 1.4 }));
  const soft = (w, h, d, x, y, z, rx, mat) => {
    const p = shade(new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 5, Math.min(h, d) * 0.45), mat));
    p.position.set(cx + x, y, z);
    p.rotation.x = rx;
    g.add(p);
  };
  const white = finish.linen(dress.pillows), n = width < 1.2 ? 1 : 2;
  const xs = n === 1 ? [0] : [-width / 4, width / 4];
  if (pillows) for (const x of xs) soft(width / n - 0.12, 0.17, 0.48, x, top + 0.1, head + 0.24, -0.25, white);
  for (const x of xs) soft(0.46, 0.42, 0.13, x * 0.95, top + 0.21, head + 0.31, -0.32, white);
  dress.cushions.slice(0, n).forEach((col, i) => soft(0.4, 0.34, 0.12, xs[i] * 0.85, top + 0.17, head + 0.43, -0.3, finish.weave(col)));
}

const _pillows = new Map();
/**
 * A stuffed cushion `w` x `h`, `d` thick at its centre, facing +z, centred on the origin: thin at its rim, its
 * sides drawn in between its corners.
 */
function pillowGeometry(w, h, d) {
  const key = `${w}:${h}:${d}`;
  if (_pillows.has(key)) return _pillows.get(key);
  const n = 24, pos = [], idx = [];
  for (const side of [1, -1]) {
    const base = pos.length / 3;
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const u = (i / n) * 2 - 1, v = (j / n) * 2 - 1;
      const x = u * (w / 2) * (1 - 0.07 * (1 - v * v)), y = v * (h / 2) * (1 - 0.07 * (1 - u * u));
      pos.push(x, y, side * (d / 2) * Math.pow((1 - u * u) * (1 - v * v), 0.45));
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = base + j * (n + 1) + i, b = a + n + 1;
      if (side > 0) idx.push(a, a + 1, b, a + 1, b + 1, b);
      else idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  _pillows.set(key, geo);
  return geo;
}

/**
 * A sofa measured by rays cast at its own meshes, in its frame (its place and turn, unscaled: a model's wrap is): the
 * seat's height `seatY`, the face of its back `backZ`, the seat's front `frontZ`, the stretch of seat with a back
 * between `left` and `right`, each arm's inner face, top and width (`arms[-1]`, `arms[1]`: null for an open end), the
 * floor `floorY`. `down(x, z)` and `seatAt(x, z)` read heights there, `taken(x, z, half)` whether a cushion of the
 * model's own is there; `toWorld` takes a point of the frame to the world. Null when no seat is found.
 */
export function measureSofa(sofa) {
  sofa.updateMatrixWorld(true);
  const frame = new THREE.Matrix4().compose(sofa.position, sofa.quaternion, new THREE.Vector3(1, 1, 1));
  const toWorld = sofa.parent ? sofa.parent.matrixWorld.clone().multiply(frame) : frame;
  const toFrame = toWorld.clone().invert();
  const turn = new THREE.Matrix3().setFromMatrix4(toWorld);
  const box = new THREE.Box3(), part = new THREE.Box3(), meshes = [];
  sofa.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes.position) return;
    meshes.push(o);
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    box.union(part.copy(o.geometry.boundingBox).applyMatrix4(toFrame.clone().multiply(o.matrixWorld)));
  });
  if (box.isEmpty()) return null;
  const ray = new THREE.Raycaster();
  const cast = (from, dir) => {
    ray.set(new THREE.Vector3(...from).applyMatrix4(toWorld), new THREE.Vector3(...dir).applyMatrix3(turn).normalize());
    const hit = ray.intersectObjects(meshes, false)[0];
    return hit ? hit.point.applyMatrix4(toFrame) : null;
  };
  const cx = (box.min.x + box.max.x) / 2, above = box.max.y + 0.1, ahead = box.max.z + 0.1;
  const down = (x, z) => cast([x, above, z], [0, -1, 0]);
  // the seat's height: the median of a few rays (not one between two seat cushions), a back 20 to 35 cm deep
  const xs = [-0.25, 0, 0.25].map((k) => cx + k * (box.max.x - box.min.x));
  const heights = xs.flatMap((x) => [0.45, 0.6].map((dz) => down(x, box.min.z + dz)?.y))
    .filter((y) => y != null && y > box.min.y + 0.25 && y < box.min.y + 0.7).sort((a, b) => a - b);
  if (!heights.length) return null;
  const seatY = heights[Math.floor(heights.length / 2)];
  const most = (hits, k) => (hits.length ? Math.max(...hits.map((v) => k * v)) * k : null);
  const backZ = most([xs[0], xs[2]].map((x) => cast([x, seatY + 0.2, ahead], [0, 0, -1])?.z).filter((z) => z != null && z < box.min.z + 0.45), 1)
    ?? box.min.z + 0.25;
  const frontZ = most([xs[0], xs[2]].map((x) => cast([x, seatY - 0.04, ahead], [0, 0, -1])?.z).filter((z) => z != null && z > backZ + 0.3), 1)
    ?? box.max.z;
  const mid = (backZ + frontZ) / 2;
  const seatAt = (x, z) => {
    const y = down(x, z)?.y;
    return y != null && Math.abs(y - seatY) < 0.08 ? y : seatY;
  };
  const armAt = (k) => cast([cx, seatY + 0.12, mid], [k, 0, 0])?.x ?? null;
  // the stretch of seat with a back: between the arms, and not along an open end (a chaise, an ottoman)
  const backed = (k) => {
    let last = cx;
    for (let x = cx + k * 0.1, misses = 0; misses < 2 && Math.abs(x - cx) < (box.max.x - box.min.x) / 2; x += k * 0.1) {
      const z = cast([x, seatY + 0.2, ahead], [0, 0, -1])?.z;
      if (z == null || z < backZ - 0.15 || z > backZ + 0.3) misses++; // one miss: a gap between two back cushions
      else [last, misses] = [x, 0];
    }
    return last;
  };
  const arms = {}, faces = {};
  for (const k of [-1, 1]) {
    const inner = armAt(k), edge = k > 0 ? box.max.x : box.min.x;
    faces[k] = inner ?? edge;
    const top = inner == null ? null : down((inner + edge) / 2, mid)?.y;
    arms[k] = inner == null || top == null ? null : { inner, top, width: Math.abs(edge - inner) };
  }
  const left = Math.max(faces[-1], backed(-1) - 0.05), right = Math.min(faces[1], backed(1) + 0.05);
  // a cushion of the model's own already there
  const taken = (x, z, half) => [x - half, x, x + half].some((xx) => (down(xx, z)?.y ?? seatY) > seatY + 0.1);
  const face = (x, y) => cast([x, y, ahead], [0, 0, -1])?.z ?? null;
  return { toWorld, box, floorY: box.min.y, seatY, backZ, frontZ, mid, left, right, arms, down, seatAt, taken, face };
}

const THROW = 0.008; // a wool throw's thickness

/**
 * A sofa dressed (`dress`: a SOFA_DRESSINGS entry): cushions leaning on its back and a throw over the front of its
 * seat, where rays cast at the sofa find its seat, the face of its back, its arms and the seat's front (measureSofa).
 * A group to add to the sofa's parent, at its place and turn (unscaled: a model's wrap is), tagged kind
 * "sofaDressing"; null when no seat is found.
 */
export function dressSofa(sofa, dress) {
  const s = measureSofa(sofa);
  if (!s) return null;
  const { seatY, backZ, frontZ, mid, left, right, seatAt, taken, face } = s;
  const inner = right - left;
  const g = new THREE.Group();
  const colours = inner < 1.2 ? [dress.cushions[0], dress.cushions.at(-1)] : dress.cushions;
  const tilt = -0.28;
  colours.forEach((col, i) => {
    const last = i === colours.length - 1, size = i > 0 && !last ? 0.4 : 0.44;
    let x = last ? right - 0.3 : left + 0.3 + i * 0.36;
    for (let n = 0; n < 3 && taken(x, backZ + 0.12, size / 3); n++) x += (last ? -1 : 1) * 0.12;
    if (taken(x, backZ + 0.12, size / 3)) return;
    const c = shade(new THREE.Mesh(pillowGeometry(size, size, 0.16), finish.weave(col)));
    c.position.set(x, seatAt(x, mid) + size / 2 * Math.cos(tilt) - 0.03, backZ + 0.07 + (i > 0 && !last ? 0.05 : 0));
    c.rotation.set(tilt, (i % 2 ? -1 : 1) * 0.12, (last ? -1 : 1) * 0.05);
    g.add(c);
  });
  if (dress.throw) {
    const tw = Math.min(0.55, inner * 0.3);
    const tx = [right - 0.1 - tw / 2, left + 0.1 + tw / 2].find((x) => !taken(x, (mid + frontZ) / 2, tw / 2));
    if (tx != null) {
      const ty = Math.max(seatAt(tx - tw / 3, mid), seatAt(tx + tw / 3, mid), seatAt(tx, (mid + frontZ) / 2)) + 0.015;
      const z0 = backZ + 0.16, foot = Math.min(0.3, ty - 0.1);
      // the hanging end clears the front of the seat all the way down: a full cushion bulges below its top edge
      let z1 = frontZ + 0.04;
      for (let d = 0.02; d < foot; d += 0.03) {
        const inset = (1 - Math.pow(d / foot, 1 / FALL.power)) * FALL.span * (z1 - z0);
        for (const x of [tx - tw * 0.45, tx, tx + tw * 0.45]) {
          const z = face(x, ty - d);
          if (z != null && z < frontZ + 0.12) z1 = Math.max(z1, z + 0.012 + inset);
        }
      }
      const cloth = drape(tw, z0, z1, ty + THROW, finish.wool(dress.throw), { side: 0.015, foot, wave: 0.6, thick: THROW, fringe: 0.05 });
      cloth.position.x = tx;
      g.add(cloth);
    }
  }
  if (!g.children.length) return null;
  g.position.copy(sofa.position);
  g.quaternion.copy(sofa.quaternion);
  g.userData = { kind: "sofaDressing", name: "sofa cushions and throw" };
  return g;
}

/**
 * The bed of a catalogue model made up: a duvet over the foot two thirds of its mattress (`mattress`: its top and
 * outline in the model, measured from above), hanging over the sides and the foot (unless a footboard is there),
 * a folded throw across it, and pillows when the model has none. The models come with a sheet and pillows only.
 */
function dressBed(wrap, o, s, room) {
  const { top, x: [x0, x1], z: [head, foot], footboard } = o.mattress;
  const g = new THREE.Group();
  g.add(wrap);
  const w = (x1 - x0) * s[0], cx = (x0 + x1) / 2 * s[0], y = top * s[1];
  const dress = bedding({ room });
  if (dress.layered) {
    layers(g, dress, { width: w, top: y, head: head * s[2], foot: foot * s[2], cx, drop: Math.min(0.2, y - 0.12), pillows: o.pillows === false });
    return g;
  }
  // the duvet and the throw by the room's accent: quiet linen mostly, a muted colour now and then
  const accent = roomAccent(room) ?? QUIET;
  const pick = (list, salt) => list[hash(`${sceneKey()}|${room ?? ""}|${o.id}|${salt}`) % list.length];
  const linen = finish.linen(pick(accent.duvets, "duvet")), wool = finish.wool(pick(accent.throws, "throw"));
  const zf = foot * s[2], len = (foot - head) * s[2] * 0.68, zc = zf - len / 2 + 0.03;
  block(g, [w + 0.08, 0.06, len + 0.04], [cx, y - 0.02, zc], linen, 0.03);
  const drop = Math.min(0.22, y - 0.12);
  for (const k of [-1, 1]) block(g, [0.025, drop, len + 0.04], [cx + k * (w / 2 + 0.04), y + 0.03 - drop, zc], linen, 0.01);
  if (!footboard) block(g, [w + 0.08, drop, 0.025], [cx, y + 0.03 - drop, zc + len / 2 + 0.02], linen, 0.01);
  block(g, [w + 0.1, 0.045, 0.42], [cx, y + 0.035, zf - 0.32], wool, 0.02);
  if (o.pillows === false) {
    const n = w < 1.2 ? 1 : 2;
    for (let i = 0; i < n; i++) {
      const p = block(g, [w / n - 0.08, 0.13, 0.5], [cx - w / 2 + w / n * (i + 0.5), y - 0.03, head * s[2] + 0.24], linen, 0.045);
      p.rotation.x = -0.4;
    }
  }
  return g;
}

// `chosen`: the piece already taken from the role's deck (a vase's stems)
async function roleModel(role, { width, length, height, room, stems, spread, chosen } = {}) {
  if (POTTED[role]) return pottedPlant(role, { height, room, spread });
  if (role === "bed") [width, length] = [width ?? BED_SIZE[0], length ?? BED_SIZE[1]];
  for (let attempt = 0; attempt < 3; attempt++) {
    const o = attempt === 0 && chosen ? chosen : pickObject(role, { width, length, height, room }).piece;
    // no model near the size (the catalogue has no single bed): the kit's own piece, drawn at it
    if (FURNITURE.has(role) && PARAMETRIC[role] && misfit(o, width, length) === 2) return PARAMETRIC[role]({ width, length });
    // every pick before the first await: the models of the vases dressed at once arrive in any order, and the vase
    // that arrived first took the next stems, so two loads of a page could swap them (#127)
    const branches = role === "vase" && stems ? pickObject("stems", { height: stemsHeight(o, { width, length, height }), room }).piece : null;
    const gltf = await loadPiece(o);
    if (!gltf) continue;
    const inner = gltf.scene.clone(true);
    inner.traverse((m) => { if (m.isMesh) shade(m); });
    const [wrap, size] = grounded(inner);
    let s;
    if (FLAT.has(role)) s = [width ? width / size.x : 1, 1, length ? length / size.z : 1];
    else if (FURNITURE.has(role)) {
      const fit = (k) => Math.min(STRETCH, Math.max(1 / STRETCH, k));
      const [kx, kz] = o.mattress ? bedScale(size.x, size.z, width, length) : [width ? width / size.x : 1, length ? length / size.z : 1];
      s = [fit(kx), height ? height / size.y : 1, fit(kz)];
    } else {
      const k = height ? height / size.y : width ? width / size.x : length ? length / size.z : 1;
      // within `spread` round its axis, so turned any way it keeps to the spot it was given: one style's stems spread
      // twice as far as another's (#120)
      s = Array(3).fill(spread ? Math.min(k, spread / 2 / reach(wrap)) : k);
    }
    wrap.scale.set(...s);
    let tall = size.y * s[1];
    if (branches) {
      // branches from the vase's mouth, half as tall again as the vase: the spike's vase_with (stage.py)
      const b = await roleModel("stems", { height: Math.max(tall * 1.5, 0.3), room, spread, chosen: branches });
      b.position.y = tall * 0.8;
      b.rotation.y = (hash(o.id) % 360) * Math.PI / 180;
      const g = new THREE.Group();
      wrap.userData.catalogue = o.id;
      g.add(wrap, b);
      tall = Math.max(tall, tall * 0.8 + b.userData.height);
      return piece(g, role, size.x * s[0], size.z * s[2], { height: tall, model: `${o.id}+${b.userData.model}` });
    }
    if (role === "bed" && o.mattress) {
      wrap.userData.catalogue = o.id;
      return piece(dressBed(wrap, o, s, room), role, size.x * s[0], size.z * s[2],
        { height: tall, model: o.id, nominal: [o.nominal[0] * s[0], o.nominal[1] * s[2]] });
    }
    return piece(wrap, role, size.x * s[0], size.z * s[2], { height: tall, model: o.id, catalogue: o.id, ...(FLAT.has(role) ? { flat: true } : {}) });
  }
  return piece(new THREE.Group(), role, 0, 0);
}

// the stems a vase of the catalogue (`o`) holds are picked for: half as tall again as the vase drawn at the size asked
function stemsHeight(o, { width, length, height }) {
  const [w, l, h] = o.size;
  return Math.max((height ?? (width ? (h * width) / w : length ? (h * length) / l : h)) * 1.5, 0.3);
}
const _loaded = new Map();
const tinted = (material, tint) => m(`tint:${material.uuid}:${tint}`, () => {
  const c = material.clone();
  c.color.multiply(new THREE.Color(tint));
  return c;
});

/**
 * A scanned or bought model by its catalogue name, bottom-centred and facing +z (async: it is
 * loaded once). `width` / `length` / `height` (m) stretch it along x / z / y, each on its own: a bed
 * given the plan's mattress size, a curtain the room's height. Width and length count from the
 * piece's `nominal` size when the catalogue gives one (a bed: its mattress), else from its box.
 * A role instead of a name (ROLES: "vase", "rug", "cushion"…) draws one of the role's pieces (pickObject;
 * `room` gives the room's accent) at its real size, scaled as a whole to the `height`, else `width`, else
 * `length` asked; a rug or a runner is stretched to its width and length; a vase with `stems: true` holds branches.
 * `spread` (m) bounds such a piece (a vase and its branches, a potted plant's leaves) to that diameter round its axis.
 * A "bed" is given the mattress (1.6 x 2.0 when not given) and takes it plus 6 x 8 cm of frame in every style.
 * "wall-art" frames a print (art.js), one per room of the house, once the scene is built (decor.js): as large as fits
 * the `width` x `height` asked, centred in it, about 3 cm deep.
 * The house style may draw a name as another model or a role (styles.js "models": contemporary's dark chairs; the
 * kit's own decor models as catalogue roles, #102).
 */
export async function model(name, { width, length, height, room, stems, spread } = {}) {
  const mapped = look("models", { room, kind: name });
  const { as, ...opts } = mapped !== null && typeof mapped === "object" ? mapped : { as: mapped };
  if (as != null && as !== name && (MODELS[as] || ROLES[as] || as === ART_ROLE)) {
    const p = await drawModel(as, { width, length, height, room, stems, spread, ...opts });
    p.userData.styledFrom = name;
    return p;
  }
  return drawModel(name, { width, length, height, room, stems, spread });
}

const ART_ROLE = "wall-art";

async function drawModel(name, { width, length, height, room, stems, spread } = {}) {
  if (name === ART_ROLE) {
    const box = [width ?? 0.8, height ?? 0.6];
    return piece(new THREE.Group(), ART_ROLE, box[0], 0.03, { height: box[1], art: { box, room: room ?? null } });
  }
  const spec = MODELS[name];
  if (!spec && ROLES[name]) return roleModel(name, { width, length, height, room, stems, spread });
  if (!spec) throw new Error(`unknown model ${name}. Roles: ${Object.keys(ROLES).join(", ")}. Known: ${Object.keys(MODELS).join(", ")}`);
  const file = spec.licensed ? `licensed/${spec.licensed}` : spec.file ?? `polyhaven/${spec.id}/${spec.id}.gltf`;
  // models are fetched compressed (meshopt geometry, WebP textures at 1k: scripts/fetch_models.mjs)
  if (!_loaded.has(file)) _loaded.set(file, loadGLTF(spec, file).catch((e) => (console.warn(`housekit: ${file}: ${e?.message ?? e}`), null)));
  const gltf = await _loaded.get(file);
  if (!gltf) {
    // not fetched (a build without the Sketchfab token) or not loadable: the parametric piece of
    // the same kind
    console.warn(`housekit: model ${name} (${file}) not available, using ${spec.fallback ?? "nothing"}`);
    const make = { sofa, bed, nightstand, wardrobe, rug, chair }[spec.fallback];
    // at the size asked for (each parametric piece takes the dimensions it knows)
    return make ? make({ width, length, depth: length, height }) : piece(new THREE.Group(), name, 0, 0);
  }
  _used.add(name);
  const inner = gltf.scene.clone(true);
  if (spec.tint) inner.traverse((o) => { if (o.isMesh) o.material = Array.isArray(o.material) ? o.material.map((mt) => tinted(mt, spec.tint)) : tinted(o.material, spec.tint); });
  inner.rotation.y = spec.rotate;
  if (spec.scale) inner.scale.setScalar(spec.scale); // a model made in centimetres
  inner.traverse((o) => { if (o.isMesh) shade(o); });
  const wrap = new THREE.Group();
  wrap.add(inner);
  wrap.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(inner);
  const c = box.getCenter(new THREE.Vector3());
  // bottom centre on the origin; a hanging lamp has its top on the origin instead
  inner.position.set(-c.x, spec.hang ? -box.max.y : -box.min.y, -c.z);
  const size = box.getSize(new THREE.Vector3());
  const [nw, nl] = spec.nominal ?? [size.x, size.z];
  const s = [width ? width / nw : 1, height ? height / size.y : 1, length ? length / nl : 1];
  wrap.scale.set(...s);
  const extra = { hang: !!spec.hang, height: size.y * s[1] };
  if (spec.nominal) extra.nominal = [nw * s[0], nl * s[2]];
  if (spec.dressed) extra.dressed = true;
  return piece(wrap, name, size.x * s[0], size.z * s[2], extra);
}

// --------------------------------------------------------------------------
// Placement
// --------------------------------------------------------------------------

/** Put a piece at [x, z] on a floor at `y`, turned by `rotationY` (0 = facing +z / south). */
export function place(p, [x, z], rotationY = 0, y = 0) {
  p.position.set(x, y, z);
  p.rotation.y = rotationY;
  return p;
}

/**
 * Put a piece with its back against edge `edge` of a room polygon (from polygon[edge] to the next
 * point), its centre `at` metres along the edge from its first point, facing into the room.
 * `gap` leaves room behind it (skirting), `out` pushes it further into the room. A light fixed to
 * the wall (lighting.js: a wall light, a cove strip) has its origin on its back plate: it goes flat
 * against the wall (no gap unless one is given).
 */
export function onWall(room, edge, at, p, { y = 0, gap, out = 0 } = {}) {
  const poly = room.polygon ?? room;
  const a = poly[edge], b = poly[(edge + 1) % poly.length];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, z1] = poly[i], [x2, z2] = poly[(i + 1) % poly.length];
    area += x1 * z2 - x2 * z1;
  }
  // inward normal: left of the edge direction when the polygon turns that way
  const s = area > 0 ? 1 : -1;
  const nx = -uz * s, nz = ux * s;
  const back = !!p.userData.fixture?.wall;
  const d = (back ? 0 : (p.userData.footprint?.[1] ?? 0) / 2) + (gap ?? (back ? 0 : 0.02)) + out;
  p.position.set(a[0] + ux * at + nx * d, y, a[1] + uz * at + nz * d);
  p.rotation.y = Math.atan2(nx, nz);
  return p;
}

export default {
  finish, sofa, bed, nightstand, chair, diningSet, wardrobe, kitchenRun, wc, basin, bathtub, shower, towelRail,
  coatHooks, bench, washer, bathAccessories, towelStack, laundryBasket, rug, ceilingLight,
  MODELS, ROLES, model, credits, place, onWall, FITTINGS, HANDLES, BEDDING, bedding, RUGS, SOFA_DRESSINGS, FURNITURE_TONES, ACCENTS,
  // light fixtures that carry their own light (lighting.js): fx.fixture("downlight", { mount: "recessed" })
  fixture: lighting.fixture, FIXTURES: lighting.FIXTURES, lighting,
};
