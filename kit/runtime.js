// housekit runtime — boots a three.js scene around a user-provided buildScene()
// and exposes a small control surface for the app (postMessage) and for the
// headless renderer (window.__house).
//
// Query parameters:
//   ?view=north|south|east|west|aerial|<custom>   initial camera (also <side>-photo, <side>-elevation)
//   ?headless=1                                    no controls animation, deterministic
//   ?quality=low|medium|high                       low: no shadows/effects · medium: shadows, env light
//                                                  high: + ambient occlusion + anti-aliasing (final look)
//   ?w=1280&h=800                                  canvas size (headless)
//   ?eye_height=1.6&distance=1&azimuth=0&fov=50&target_height=3
//                                                  camera overrides applied to every side view of this page
//                                                  (render_views tool): eye/target in metres above the house
//                                                  base, distance as a factor of the auto-frame radius,
//                                                  azimuth in degrees (0 = looking at the north façade, clockwise)
//   ?look=presentation                             the owner's look: physical sky, a sun placed and coloured by
//                                                  the runtime, environment light from that sky, ground to the
//                                                  horizon, multisampling, a light vignette. The builder and the
//                                                  critic never request it (their renders use `quality` alone),
//                                                  so it changes nothing they see.
//   ?look=ultra                                    presentation + progressive accumulation over `samples` frames:
//                                                  the sun jittered within a disc (soft shadows) and the camera
//                                                  jittered by a fraction of a pixel (supersampled anti-aliasing).
//                                                  Interactive pages converge while the camera rests; headless
//                                                  pages finish every sample before `ready`.
//   ?tour=1 (or #autoplay)                         the guided tour through the rooms once loaded (#57)
//   ?walk=1                                        first-person walk (kit/walk.js): click to look with the mouse
//                                                  (Esc releases) or drag, WASD, click/tap the
//                                                  floor to glide; starts from `view` at 1.6 m above its floor
//   ?samples=48                                    accumulation frames for look=ultra (headless default 16)
//   ?sun_el=42&sun_az=200                          presentation sun: elevation and azimuth in degrees, azimuth
//                                                  clockwise from north = the direction the light comes FROM
//   ?p_env=0.3&p_bg=0.34&p_sun=3&p_hemi=0.08&p_expo=1&p_fog=0.0012&p_rayleigh=1.8&p_turbidity=2.5
//   ?in_meter=0.5&in_expo=1&in_fill=0.45&in_lamps=0.35&in_ao=0.35&in_bounces=3&in_probe=1   the indoor light (#41), camera in a room
//   ?live_lamps=6                                  how many lamps light at once (the scene's point lights above it share stand-ins)
//                                                  calibration overrides of the presentation look (tuning only)
//   ?live_spots=6                                  the same for the fixtures' cones (spot lights)
//   ?lamps=day|all|off                             which fixtures are lit (lighting.js): by day the accents only (default)
//   ?glass=alpha|half|full                         presentation glass (#147): see-through without transmission (default),
//                                                  transmission at half resolution, or at full resolution (ultra's)
//   ?adapt=1&adapt_mp=2.4                          presentation frames while the camera moves: at most this many
//                                                  megapixels, stretched to the canvas (#147); default: always full
//   ?ao_scale=0.5                                  the ambient occlusion, a share of the frame's width
//   ?p_contrast=1.08&p_sat=1.06&p_vignette=0.28&p_meadow=0.78
//                                                  the grade (contrast about mid grey, saturation, vignette) and
//                                                  how much darker than the lawn the land beyond the plot is

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { Pass, FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { CopyShader } from "three/addons/shaders/CopyShader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { Sky } from "three/addons/objects/Sky.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import * as house from "housekit";
import { finishesReady, loadFinishes, loadTexture, metricUVs } from "./finishes.js";
import { planData, planStoreys, planSVG, roomNameParts } from "./plan2d.js";
import { loadContext } from "./context.js";
import { createSunStudy } from "./sunstudy.js";
import { isMirror, Mirrors } from "./mirror.js";
import { jitterFrame, photoLens, unshift, walkLens, WALK_LENS } from "./lens.js";
import { applyLampMode } from "./lighting.js";
import { setHouseStyle } from "./styles.js";

const params = new URLSearchParams(location.search);
const HEADLESS = params.get("headless") === "1";
const WALK = params.get("walk") === "1";
// the real surroundings (#39): a folder the viewer names, drawn on presentation pages only
const CONTEXT = ["presentation", "ultra"].includes(params.get("look")) ? params.get("context") : null;
// presentation looks (see the header): never on the builder's or the critic's pages
const LOOK = params.get("look");
const PRESENTATION = LOOK === "presentation" || LOOK === "ultra";
const ULTRA = LOOK === "ultra";
// a presentation page is a "high" page with more on top
const QUALITY = PRESENTATION ? "high" : (params.get("quality") ?? (HEADLESS ? "high" : "medium"));
// ambient occlusion + anti-aliasing: the final look. Interactive pages fall back to plain
// rendering automatically when the machine cannot sustain it (see the frame-time guard).
const EFFECTS = QUALITY === "high" && params.get("fx") !== "0"; // fx=0: without the post-processing (diagnostics)
// mirrors reflect the room while walking (kit/mirror.js); mirrors=0: the light probe's reflection instead
const MIRRORS = QUALITY !== "low" && params.get("mirrors") !== "0";
const CULL = params.get("cull") !== "0"; // walk frames draw only the rooms in view (#56)
const MERGE = params.get("merge") !== "0"; // the walk draws the house's static meshes merged (#56)
const MERGED_LAYER = 30; // where the meshes drawn as part of a merged one go: no camera draws it
const AO_FROM_SCENE = params.get("ao_gbuffer") !== "1"; // the occlusion reads the scene pass's depth (#56); 1: its own pass
const BOX = params.get("box") !== "0"; // glossy reflections projected on the room's box (#59)
// the walk made ready while the camera rests outdoors (#148): slices of at most `budget` ms once nothing was drawn
// for `rest` ms. ?prep=0: all of it behind the veil when the walk starts, as up to v47
const PREP = { on: params.get("prep") !== "0", rest: 400, budget: 12 };
const TILE = Number(params.get("merge_tile")) || 16; // metres: the shell and the outside are merged by tiles this size
const SAMPLES = Math.max(1, Math.min(256, Number(params.get("samples")) || (HEADLESS ? 16 : 48)));
// transmissive glass draws the whole scene behind it a second time, every frame one is in view (#147):
// presentation draws it see-through instead; ultra keeps it
const GLASS = ULTRA ? "full" : ["alpha", "half", "full"].includes(params.get("glass")) ? params.get("glass") : PRESENTATION ? "alpha" : "full";
// ?adapt=1: a moving camera's presentation frames at most `megapixels`, the full resolution once it has rested `settle` ms;
// moving = turned in two drawn frames less than `sustain` ms apart (a jump to a view is not a move; a slow
// machine's frames are still close enough)
const ADAPT = { on: params.get("adapt") === "1", megapixels: Number(params.get("adapt_mp")) || 2.4, settle: 300, sustain: 1000 };
const AO_SCALE = Math.max(0.25, Math.min(1, Number(params.get("ao_scale")) || 0.5));
const CAMERA_FAR = PRESENTATION ? 2000 : 500; // presentation: the sky dome and the ground reach the horizon
const DEFAULT_FOV = 42; // the elevated auto-framed views
const PHOTO_FOV = 50; // the "-photo" views: a person with a phone
// the "-elevation" views: a straight-on camera far away with a narrow field of view, so the
// façade reads like an architect's elevation drawing (perspective under a few percent) without
// swapping the perspective camera the controls and the post-processing passes hold
const ELEVATION_FOV = 4;
// camera azimuth of the side views, degrees clockwise from north (camera north of the house, looking south)
const AZIMUTH = { north: 0, northeast: 45, east: 90, southeast: 135, south: 180, southwest: 225, west: 270, northwest: 315 };
const CAMERA_OVERRIDES = readCameraOverrides(params);

function readCameraOverrides(p) {
  const o = {};
  for (const k of ["eye_height", "distance", "azimuth", "fov", "target_height"]) {
    const v = p.get(k);
    if (v !== null && v !== "" && Number.isFinite(Number(v))) o[k] = Number(v);
  }
  return Object.keys(o).length ? o : null;
}

const PALETTE = {
  sky: "#d9e0e4",
  grass: "#8a9a68",
  sun: "#fff3e0",
};

// The presentation look. Calibrated against the quality=high renders of real projects
// (docs/presentation-look.md): the sunlit plaster level with its quality=high brightness, the
// shade a little deeper, a sky instead of a card. The light design pass of 2026-09-13: the first
// calibration came out washed out (lit walls darker than quality=high at the same shade level, a
// blue-grey sky fill desaturating the greens, the base ground's square around the plot), so: less
// sky fill, a warmer and stronger sun, a near-neutral hemisphere, the land beyond the plot darker
// and warmer than the lawn with no edge at the plot, a touch of contrast and saturation at the end.
const PRESENTATION_LOOK = {
  sun: { elevation: 42, azimuth: 200 }, // early afternoon, from a little west of south
  sunColor: "#ffe2b8",
  sunIntensity: 3.0,
  sunAngularRadius: 1.5, // degrees; the disc the ultra samples spread the sun over (soft daylight)
  hemi: { sky: "#d6dbe0", ground: "#6e6a4e", intensity: 0.08 }, // near neutral: the sky map is the blue fill
  // the sky map is bright (see setupPresentationSky): these scale it as light and as background.
  // As light it fills the shade: 0.4 put a shaded white wall level with quality=high, 0.3 a
  // little under it, which reads as depth once the sun is stronger
  // (at the outdoor exposure of 0.55 the shade needs a little more of it: 0.35; the rooms keep 0.3, INDOOR.sky)
  environmentIntensity: 0.35,
  backgroundIntensity: 0.34,
  exposure: 0.55, // outdoors; the rooms have their own (INDOOR.exposure)
  meadow: 0.78, // the land beyond the plot: the lawn's colour times this, warmed (presentationGround)
  fogDensity: 0.0012,
  farHaze: 100000, // metres: the far landscape keeps a third of its colour at this distance (a Swiss summer day)
  vignette: 0.28,
  contrast: 1.08, // about mid grey, after tone mapping (GradeShader)
  saturation: 1.06,
  sky: { turbidity: 2.5, rayleigh: 1.8, mieCoefficient: 0.005, mieDirectionalG: 0.85 },
  // the photographed sky (setupPhotographedSky): its fill, relative to the analytic sky's at the same
  // light on a level surface (walls see mostly the horizon, darker and bluer in a photographed sky),
  // and the saturation of the sky the camera sees (tone mapping greys a blue sky)
  photoSky: { env: 2.4, envSaturation: 0.4, zenith: "#5180d6", horizon: "#9bbeee" }, // 2026-09-25: shaded plaster matched (TestVillaGille); the blue measured on a daylight photo (123, 164, 231)
};

// calibration overrides (see the header): numbers only, anything else keeps the default
for (const [key, path] of [
  ["p_env", ["environmentIntensity"]], ["p_bg", ["backgroundIntensity"]], ["p_sun", ["sunIntensity"]], ["p_hemi", ["hemi", "intensity"]],
  ["p_expo", ["exposure"]], ["p_fog", ["fogDensity"]], ["p_rayleigh", ["sky", "rayleigh"]], ["p_turbidity", ["sky", "turbidity"]],
  ["p_contrast", ["contrast"]], ["p_sat", ["saturation"]], ["p_vignette", ["vignette"]], ["p_meadow", ["meadow"]],
  ["p_skyenv", ["photoSky", "env"]], ["p_skyenvsat", ["photoSky", "envSaturation"]],
]) {
  const v = Number(params.get(key));
  if (params.get(key) !== null && Number.isFinite(v)) {
    let o = PRESENTATION_LOOK;
    for (const k of path.slice(0, -1)) o = o[k];
    o[path[path.length - 1]] = v;
  }
}

function readSun(p) {
  const el = Number(p.get("sun_el")), az = Number(p.get("sun_az"));
  return {
    elevation: Number.isFinite(el) && p.get("sun_el") !== null ? Math.min(89, Math.max(3, el)) : PRESENTATION_LOOK.sun.elevation,
    azimuth: Number.isFinite(az) && p.get("sun_az") !== null ? az : PRESENTATION_LOOK.sun.azimuth,
  };
}

/** Unit vector pointing AT the sun. +x east, +z south: azimuth 0 = north (-z), 90 = east (+x). */
function sunDirection({ elevation, azimuth }) {
  const el = THREE.MathUtils.degToRad(elevation), az = THREE.MathUtils.degToRad(azimuth);
  return new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
}

const state = {
  ready: false,
  errors: [],
  views: {},
  camera: null,
  controls: null,
  renderer: null,
  composer: null,
  accumulate: null,
  rest: null, // the frame at rest converging (RestPass, #56)
  scene: null,
  houseGroup: null,
  bounds: null,
};

// ?debug=1: the page's state in the console (window.__housekitState), for experiments
if (params.get("debug") === "1") window.__housekitState = state;

window.__house = {
  get ready() { return state.ready; },
  get errors() { return state.errors; },
  listViews: () => Object.keys(state.views),
  setView: (name) => setView(name),
  // any viewpoint (scene metres): for checks and look sheets that need a view the scene did not name
  setCamera: (position, target) => {
    state.views.custom = { pos: position, target: new THREE.Vector3(...target) };
    return setView("custom");
  },
  // the 2D plan of storey `index` (SVG), as the viewer's Plan dialog shows it
  plan2d: (index = 0, opts = {}) => {
    const data = state.houseGroup && planData(state.houseGroup, index);
    return data ? planSVG(data, opts) : null;
  },
  // debugging: what the fixed views frame (building = tagged walls/openings, or the site when none)
  get frame() {
    const f = state.frame;
    if (!f) return null;
    const b = (box) => ({ min: box.min.toArray(), max: box.max.toArray() });
    return { building: b(f.building), site: b(f.bounds), aspect: state.camera?.aspect };
  },
  renderOnce: () => renderFrame(),
  // the surroundings' switch (#50): "3d" | "photo"; the mode in force
  setSurroundings: (mode) => setSurroundings(mode),
  get surroundings() { return state.context?.mode ?? null; },
  // the neighbours' roofs (#144): "drawn" | "photo"; the one in force
  setRoofs: (mode) => setRoofs(mode),
  get roofs() { return state.context?.roofs ?? null; },
  // the sun study (#49): the sun on a Swiss date and hour ("2026-12-21", 12.5); off; the sunshine-hours
  // map over a day or a season; what it says at a scene point (hours a day)
  sun: (date, hour) => sunStudy()?.set({ date, hour }) ?? null,
  sunOff: () => sunStudy()?.end(),
  sunHours: (date, span = "day") => sunStudy()?.hours({ date, span }) ?? null,
  sunHoursAt: (x, z) => sunStudy()?.hoursAt(x, z) ?? null,
  // debugging: what the last frame cost: draw calls and triangles (renderer.info) and how many
  // leaf cards the scene holds. A sensible ceiling is ~100k cards; a furnished garden is ~20k.
  get stats() {
    const r = state.renderer;
    if (!r) return null;
    let cards = 0;
    state.scene?.traverse((o) => { if (o.isInstancedMesh && o.userData?.kind === "leaves") cards += o.count; });
    return { calls: r.info.render.calls, triangles: r.info.render.triangles, cards };
  },
  // debugging: which GPU draws this page (WEBGL_debug_renderer_info), e.g. from the console of
  // the app: document.querySelector("iframe").contentWindow.__house.gl
  get gl() {
    const ctx = state.renderer?.getContext();
    if (!ctx) return null;
    const ext = ctx.getExtension("WEBGL_debug_renderer_info");
    return ext ? String(ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(ctx.getParameter(ctx.RENDERER));
  },
  // debugging: the room whose own light the presentation look uses (null outdoors)
  get indoor() {
    if (!state.indoor) return null;
    const { renderer, scene, hemi } = state;
    return { ...state.indoor, exposure: renderer.toneMappingExposure, envIntensity: scene.environmentIntensity,
      hemi: hemi?.intensity, probes: state.probes?.size ?? 0, outdoor: state.outdoor && { exposure: state.outdoor.exposure,
        envIntensity: state.outdoor.envIntensity, hemi: state.outdoor.hemi } };
  },
  // debugging: the lamps lighting the last frame (null when every point light of the scene does):
  // whether their stand-ins are drawn at all (not outdoors by day), the room each lights, where it hangs,
  // how far up its fade is
  get lamps() {
    const L = state.lamps;
    const r = (v) => Math.round(v * 100) / 100;
    return L && { total: L.lamps.length, shown: L.slots[0]?.light.visible ?? false, live: L.slots.map((s) => s.spot && { room: s.spot.key, at: s.spot.p.toArray().map(r), w: r(s.w), intensity: r(s.light.intensity) }) };
  },
  // the same for the fixtures' cones (spot lights), and which fixtures the daytime rule lit
  get spotLamps() {
    const L = state.spotLamps;
    const r = (v) => Math.round(v * 100) / 100;
    return L && { total: L.lamps.length, shown: L.slots[0]?.light.visible ?? false, live: L.slots.map((s) => s.spot && { room: s.spot.key, at: s.spot.p.toArray().map(r), w: r(s.w), intensity: r(s.light.intensity) }) };
  },
  get lampMode() { return { mode: LAMP_MODE, ...state.lampMode }; },
  // debugging (#147): how the glass is drawn (materials made see-through), and the frame's chain: the
  // moving camera's ("low", its size) or the full one
  get glass() { return { mode: GLASS, seeThrough: state.glass ?? 0, transmissionScale: state.renderer?.transmissionResolutionScale ?? null }; },
  get chain() {
    const c = state.chain, t = c?.composer.renderTarget1;
    return c ? { name: c === state.chains?.low ? "low" : "full", size: [t.width, t.height], ao: [c.gtao.width, c.gtao.height], low: Boolean(state.chains?.low) } : null;
  },
  // debugging: the presentation look in force on this page (after the calibration overrides)
  get look() { return PRESENTATION ? JSON.parse(JSON.stringify(PRESENTATION_LOOK)) : null; },
  // debugging: progress of the ultra accumulation, null on other pages
  get accumulate() {
    const a = state.accumulate;
    return a ? { count: a.count, total: a.samples, effects: state.composer !== null } : null;
  },
  // the SIA 416 surfaces and volumes, the finishes take-off and the habitability figures (#47, #48):
  // kit/quantities.js on the built scene; the viewer's "Surfaces et volumes" dialog asks for them
  quantities: () => sceneQuantities(),
  // deterministic plausibility audit of the built scene (see house.audit): the renderer
  // appends it to the builder's tool results and gives it to the critic
  // (an interior's own lines first: the furnishing job reads them, and the renderer keeps the first 20)
  audit: async () => {
    if (!state.houseGroup) return [];
    const inner = await interiorAudit();
    return storeys().length ? [...inner, ...house.audit(state.houseGroup)] : [...house.audit(state.houseGroup), ...inner];
  },
  // what the backend reads with every render (the builder's plan check): the rooms of the floor
  // plans and, per storey, the framing in metres of its plan-section view
  // and the furniture measured piece by piece (kit/layout.js: the builder's measure tool, #68)
  report: async () => ({
    rooms: sceneRooms().map(({ name, use, area, polygon, y }) => ({ name, use, area, polygon, y })),
    planSections: storeys().map((s, i) => ({ view: `plan-section-${i + 1}`, y: s.y, bbox: sectionFrame(i) })),
    layout: storeys().length ? (await sceneLayout()).report : null,
  }),
  // walk mode (?walk=1): the rooms of the scene's floor plans, glide / jump to a place
  get rooms() {
    const out = [];
    state.houseGroup?.traverse((o) => { if (o.userData?.kind === "floorPlan") out.push(...o.userData.rooms); });
    return out;
  },
  // glide to (x, z), arriving with { yaw, pitch } (radians) when given
  walkTo: (x, z, view) => state.walk?.goTo(x, z, view),
  // the viewpoint the walk arrived at in the last room (#54): where, the heading, the shares of the
  // view that are near (< 1 m), the room's own, a window, the share of the room's floor in view
  get viewpoint() { return state.walk?.lastView ?? null; },
  // debugging: what the walk's precompile found (#55): the environment's size, indoors or not, programs before/after
  get precompile() { return state.precompile ?? null; },
  // debugging: the walk's merge of the house (#56): meshes merged, into how many, milliseconds
  get merge() { return state.merge ?? null; },
  // the walk's preparation (#148): the first walk's timeline (each step from the click to the veil gone: ms, since
  // the click, programs made so far), the background's progress (weighted units done of total, its tasks, the work
  // in ms, the longest slice), the rooms' captured luminance
  get walkPrep() {
    const log = state.walkLog, prep = state.prep;
    const gl = state.renderer?.getContext();
    const r = (v) => Math.round(v * 10) / 10;
    return { first: log ? { steps: log.steps, picture: log.picture ?? null, total: log.total ?? null } : null,
      background: prep ? (({ done, total, tasks }) => ({ state: prep.failed ? "failed" : prep.finished ? "done" : "running", done: r(done), total: r(total), tasks,
        work: Math.round(prep.work), slices: prep.slices, longest: Math.round(prep.longest), since: Math.round((prep.finished ?? performance.now()) - prep.started),
        programs: prep.programs, compileMs: Math.round(prep.compileMs), longestCompile: Math.round(prep.longestCompile), slow: prep.slow, error: prep.failed, log: FRAME_LOG ? prep.log : undefined }))(prepProgress()) : null,
      probes: state.probes ? Object.fromEntries([...state.probes].map(([k, p]) => [k, Math.round(p.luminance * 1e4) / 1e4])) : null,
      parallelCompile: gl ? Boolean(gl.getExtension("KHR_parallel_shader_compile")) : null };
  },
  // debugging and test fixtures: the house as the scene built it
  get houseGroup() { return state.houseGroup ?? null; },
  // debugging: the glossy materials whose reflections are projected on the room's box (#59), and the box now
  get envBox() { return { patched: state.boxPatched ?? 0, on: ENV_BOX.on.value, min: ENV_BOX.min.value.toArray(), max: ENV_BOX.max.value.toArray(), at: ENV_BOX.at.value.toArray() }; },
  get walkDebug() {
    const w = state.walk;
    const r = ([x, z]) => [Math.round(x * 100) / 100, Math.round(z * 100) / 100];
    return w ? { glide: w.glide && r(w.glide), path: w.path.map(r), doorways: w.doorways.map(r), blocked: w.blockedDoorways().map(r), reach: w.reach(), floorY: w.floorY } : null;
  },
  // tests: advance the walk by `seconds` in fixed 50 ms steps, without rendering
  walkTick: (seconds) => { for (let t = 0; t < seconds; t += 0.05) state.walk?.update(0.05); },
  jumpTo: (name) => {
    const room = window.__house.rooms.find((r) => r.name === name);
    if (room) startWalk(name);
    return !!room;
  },
  startWalk: (room) => startWalk(room),
  // the viewer's "Go to a room" (#55): a glide to the room's viewpoint, or a fade when it is far, on
  // another storey or in another flat; resolves once there ("glide" or "fade")
  goToRoom: (room) => goToRoom(room),
  // the guided tour (#57): the rooms in order, a glide or a fade to each, a pause; any key, click or
  // wheel stops it
  startTour: () => startTour(),
  // the dollhouse (#62): storey `index` (in the order of the floor plans' levels) from above, cut at its ceiling
  dollhouse: (index) => showDollhouse(index),
  get details() { return state.details ?? null; },
  get dressing() { return state.dressing ?? null; },
  get frameLog() { return FRAME_LOG; },
  // the last walk frame's room culling: the camera's room, the rooms drawn, where each mesh counts
  get culling() {
    const byMesh = new Map();
    for (const [k, { meshes }] of state.meshesByRoom ?? []) for (const o of meshes) byMesh.set(o, k);
    return { ...state.lastCull, roomOf: (o) => byMesh.get(o) ?? null, doorways: (y) => storeyDoorways(y).map((d) => [d.minus.key, d.plus.key, d.c]) };
  },
  get rest() { return state.rest ? { count: state.rest.count, samples: state.rest.samples } : null; },
  get dollhousing() { return state.dollhouse ? { index: state.dollhouse.index, hidden: state.dollhouse.hidden.length } : null; },
  stopTour: () => stopTour(),
  get tour() {
    const t = state.tour;
    return t ? { running: t.running, index: t.i, total: t.stops.length, room: t.stops[t.i]?.name ?? null, stops: t.stops.map((r) => r.name) } : null;
  },
  stopWalk: () => stopWalk(),
  get position() { return state.camera?.position.toArray().map((v) => Math.round(v * 100) / 100) ?? null; },
};

function recordError(msg) {
  state.errors.push(String(msg));
  try { parent.postMessage({ type: "house:error", message: String(msg) }, "*"); } catch { /* noop */ }
}
window.addEventListener("error", (e) => recordError(e.message || e.error));
window.addEventListener("unhandledrejection", (e) => recordError(e.reason?.message ?? e.reason));

/** The scene's house style (src/style.js, styles.js), {} when it has none. */
async function loadHouseStyle() {
  try {
    return (await import(new URL("./src/style.js", document.baseURI).href)).default ?? {};
  } catch (e) {
    // a scene without the file is the usual case; a file that does not parse is the scene's error
    if (!/dynamically imported module|Failed to fetch|Importing a module script failed/i.test(e?.message ?? "")) recordError(`src/style.js: ${e?.message ?? e}`);
    return {};
  }
}

/** Subtle tileable noise so large flat surfaces (lawn) do not read as plastic. */
function noiseTexture(size = 256, base = 200, spread = 26, seed = 1, repeat = 40) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(size, size);
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = base + (rnd() - 0.5) * spread;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  return tex;
}

export async function boot(buildScene) {
  const canvas = document.getElementById("view") ?? Object.assign(document.createElement("canvas"), { id: "view" });
  if (!canvas.isConnected) document.body.appendChild(canvas);

  const W = Number(params.get("w")) || window.innerWidth;
  const H = Number(params.get("h")) || window.innerHeight;

  // presentation keeps the canvas multisampled too: it is what a page falls back to when the
  // frame-time guard drops the composer
  // high-performance: on a dual-GPU laptop the browser otherwise runs WebGL on the integrated
  // GPU; the hint asks for the discrete one (Windows' per-app graphics setting still wins)
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: PRESENTATION || !EFFECTS,
    preserveDrawingBuffer: HEADLESS,
    powerPreference: HEADLESS ? "default" : "high-performance",
  });
  renderer.setPixelRatio(QUALITY === "low" ? 1 : Math.min(window.devicePixelRatio, 2));
  renderer.setSize(W, H, false);
  renderer.shadowMap.enabled = QUALITY !== "low";
  renderer.shadowMap.type = QUALITY === "high" ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
  // the sun's shadow is drawn when the sun moves, not on every frame: see syncShadows
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = PRESENTATION ? PRESENTATION_LOOK.exposure : 0.95;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(PALETTE.sky);
  scene.fog = new THREE.Fog(PALETTE.sky, 55, 150);
  state.fog = scene.fog;

  const camera = new THREE.PerspectiveCamera(DEFAULT_FOV, W / H, 0.1, CAMERA_FAR);
  camera.position.set(18, 10, 18);

  // lights: sun + sky/ground hemisphere + a soft environment for the PBR materials
  const hemi = new THREE.HemisphereLight("#e8eef5", "#6f7a5a", 0.55);
  scene.add(hemi);
  state.hemi = hemi;
  const sun = new THREE.DirectionalLight(PALETTE.sun, 2.0);
  sun.position.set(-18, 28, 12);
  sun.castShadow = renderer.shadowMap.enabled;
  state.sun = sun;
  // ultra spreads the sun over many frames: the penumbra hides the map's resolution, and the
  // map is re-rendered for every sample, so a smaller one keeps the page converging quickly
  const shadowRes = ULTRA ? 2048 : QUALITY === "high" ? 4096 : 2048;
  sun.shadow.mapSize.set(shadowRes, shadowRes);
  sun.shadow.camera.left = -40; sun.shadow.camera.right = 40;
  sun.shadow.camera.top = 40; sun.shadow.camera.bottom = -40;
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 120;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  const sunSpec = readSun(params);
  if (PRESENTATION) {
    await setupPresentationSky(scene, renderer, sun, sunSpec);
  } else if (QUALITY !== "low") {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.35;
    pmrem.dispose();
  } else {
    scene.add(new THREE.AmbientLight("#ffffff", 0.2));
  }

  // base ground: lawn with a little grain
  const grass = house.mat.grass(PALETTE.grass);
  grass.map = noiseTexture(256, 205, 30, 3, 60);
  grass.map.colorSpace = THREE.SRGBColorSpace;
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), grass);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  ground.position.y = -0.01;
  scene.add(ground);

  const houseGroup = new THREE.Group();
  houseGroup.name = "house";
  scene.add(houseGroup);

  Object.assign(state, { renderer, scene, camera, houseGroup });

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = !HEADLESS;
  controls.maxPolarAngle = Math.PI / 2 - 0.02;
  controls.target.set(0, 2, 0);
  state.controls = controls;

  // post-processing (final look): ambient occlusion + anti-aliasing
  if (EFFECTS) {
    const drawing = renderer.getDrawingBufferSize(new THREE.Vector2());
    const full = buildChain(drawing.x, drawing.y, { rest: PRESENTATION && !ULTRA && !HEADLESS && REST.on, aoScale: AO_SCALE });
    state.chains = { full, low: null };
    Object.assign(state, { gtao: full.gtao, rest: full.rest, accumulate: full.accumulate, balancePass: full.balance });
    if (full.balance) state.balanceTarget = new THREE.Vector3(1, 1, 1);
    useChain(full);
    sizeLowChain(drawing);
  }

  // progress while the scene loads (#60): the viewer shows the version's picture and this until the
  // first frame ("loading": the files three's loaders fetch; "drawing": the first frame, its shaders
  // compiled and its textures uploaded, most of the wait on a slow GPU path)
  const progress = (msg) => { try { parent.postMessage({ type: "house:progress", ...msg }, "*"); } catch { /* noop */ } };
  let progressAt = 0;
  if (!HEADLESS) {
    THREE.DefaultLoadingManager.onProgress = (_url, loaded, total) => {
      const now = performance.now();
      if (now - progressAt < 100 && loaded < total) return;
      progressAt = now;
      progress({ phase: "loading", loaded, total });
    };
  }

  // ---- user scene ----
  let result = null;
  try {
    // textured surfaces: loaded first so house.js mat.* hands out textured materials (plain without the files)
    await loadFinishes().catch((e) => console.warn(`housekit: finishes not loaded: ${e?.message ?? e}`));
    setHouseStyle(await loadHouseStyle());
    result = await buildScene({ THREE, scene, house, group: houseGroup, sun, ground, renderer, camera });
    house.texturePitchedRoofs(houseGroup);
    // the details a builder leaves out of its rooms (#43): skirting, inner window sills
    let plans = false;
    houseGroup.traverse((o) => { if (o.userData?.kind === "floorPlan") plans = true; });
    if (plans) {
      const t0 = performance.now();
      const added = (await import("./interior.js")).roomDetails(houseGroup);
      state.details = { added, ms: Math.round(performance.now() - t0) };
    }
    // the lamps, benches and prints the listing photos used to choose, from the catalogue (#102)
    state.decor = (await import("./decor.js")).catalogueDecor(houseGroup);
    houseGroup.userData.catalogueDecor = true; // the photo service frames these pieces, never its own (photo/blender/catalogue.py)
    // what a stager adds to the furnished rooms, the listing photos' dressing (#103): a dressing bug never breaks a scene
    try {
      state.dressing = (await import("./dressing.js")).dressRooms(houseGroup);
    } catch (err) {
      console.warn(`housekit: the dressing failed: ${err?.stack ?? err}`);
    }
    metricUVs(houseGroup);
    await finishesReady(); // only the texture sets the scene uses were fetched
    // which fixtures are lit (lighting.js): by day the accents only (?lamps=day|all|off)
    state.lampMode = applyLampMode(houseGroup, LAMP_MODE);
    capLights(houseGroup, scene);
  } catch (err) {
    recordError(`buildScene failed: ${err?.stack ?? err}`);
  }

  if (CONTEXT) {
    try {
      state.context = await loadContext(CONTEXT, { houseGroup, heightAt: house.groundY });
      scene.add(state.context.group);
      if (params.get("surroundings") === "photo") state.context.setMode("photo");
      if (params.get("roofs") === "photo") state.context.setRoofs("photo");
      // the builder's ground is clipped to its site there (context.js): the real ground beyond it
      if (state.context.clipped) renderer.localClippingEnabled = true;
    } catch (err) {
      console.warn(`housekit: surroundings not loaded: ${err?.message ?? err}`);
    }
  }
  if (GLASS === "alpha") seeThroughGlass(scene);
  else if (GLASS === "half") renderer.transmissionResolutionScale = 0.5;
  if (PRESENTATION) {
    applyPresentationLook(scene, sun, sunSpec, ground);
    state.accumulate?.rememberSun();
  }

  // ---- views ----
  houseGroup.updateMatrixWorld(true);
  const bounds = framingBounds(houseGroup);
  if (bounds.isEmpty()) bounds.set(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 6, 5));
  state.bounds = bounds;
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.z, size.y * 1.2) * 1.15 + 4;
  const eyeY = center.y + size.y * 0.35 + 1.2;
  const c = center;
  const look = new THREE.Vector3(c.x, c.y * 0.8, c.z);
  const building = buildingBounds(houseGroup);
  state.frame = { c, size, r, bounds, building: building.isEmpty() ? bounds : building, aspect: W / H };
  state.views = {
    // the view is named after the façade the camera LOOKS AT. These are elevated wide shots
    // (eye ~4 m for two storeys, whole building in frame): right for massing and roofs, wrong
    // for judging heights against a photo — that is what the "-photo" views below are for.
    north: { pos: [c.x, eyeY, c.z - r], target: look },
    south: { pos: [c.x, eyeY, c.z + r], target: look },
    east: { pos: [c.x + r, eyeY, c.z], target: look },
    west: { pos: [c.x - r, eyeY, c.z], target: look },
    northeast: { pos: [c.x + r * 0.75, eyeY, c.z - r * 0.75], target: look },
    northwest: { pos: [c.x - r * 0.75, eyeY, c.z - r * 0.75], target: look },
    southeast: { pos: [c.x + r * 0.75, eyeY, c.z + r * 0.75], target: look },
    southwest: { pos: [c.x - r * 0.75, eyeY, c.z + r * 0.75], target: look },
    aerial: { pos: [c.x + r * 0.9, c.y + r * 1.1, c.z + r * 0.9], target: c },
    top: { pos: [c.x + 0.01, c.y + r * 1.8, c.z], target: c },
  };
  // photo-like views: a person standing at 1.6 m in front of the façade, looking at its mid
  // height, the façade filling ~85 % of the frame width, 50° fov — the viewpoint of the photos.
  // Elevation views: straight on, near-orthographic, the counterpart of the elevation sheets.
  // Both depend on the frame's aspect, so they are computed when selected (a resized
  // interactive window still frames the façade).
  for (const side of ["north", "south", "east", "west"]) {
    state.views[`${side}-photo`] = () => photoView(side);
    state.views[`${side}-elevation`] = () => elevationView(side);
  }
  if (result?.views) {
    for (const [name, v] of Object.entries(result.views)) {
      state.views[name] = { pos: v.position, target: new THREE.Vector3(...(v.target ?? [c.x, c.y, c.z])), fov: v.fov };
    }
  }

  if (!HEADLESS) progress({ phase: "drawing" });
  await setView(params.get("view") ?? "southeast");

  if (HEADLESS) {
    renderFrame();
    state.ready = true;
    try { parent.postMessage({ type: "house:ready" }, "*"); } catch { /* noop */ }
    return;
  }

  window.addEventListener("resize", () => {
    const w = window.innerWidth, h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    resizeChains();
    state.needsRender = true;
  });
  if (WALK) await startWalk();
  // ?tour=1 or #autoplay: the guided tour starts once the page is ready (#57)
  if (!HEADLESS && (params.get("tour") === "1" || location.hash.includes("autoplay"))) setTimeout(() => startTour().catch((err) => recordError(err?.message ?? err)), 0);
  window.addEventListener("message", (e) => {
    // a page opened on its own is its own parent: never act on what it announced itself
    if (e.source === window) return;
    const d = e.data ?? {};
    if (d.type === "house:setView") { stopWalk(); setView(d.view); }
    if (d.type === "house:walk") (d.on ? startWalk(d.room) : Promise.resolve(stopWalk())).catch((err) => recordError(err?.message ?? err));
    if (d.type === "house:jumpTo") goToRoom(d.room).catch((err) => recordError(err?.message ?? err));
    if (d.type === "house:tour") (d.on ? startTour() : Promise.resolve(stopTour())).catch((err) => recordError(err?.message ?? err));
    if (d.type === "house:dollhouse") (typeof d.index === "number" && d.index >= 0 ? showDollhouse(d.index) : endDollhouse());
    if (d.type === "house:surroundings") setSurroundings(d.mode);
    if (d.type === "house:roofs") setRoofs(d.mode);
    // the viewer's Point button (#35): the next click names what it is on, for the chat
    if (d.type === "house:pick") (d.on ? startPick(e.source) : endPick(null));
    // a page loaded again (a new version, another look) where the viewer was (#35)
    if (d.type === "house:camera" && d.camera) restoreCamera(d.camera).catch((err) => recordError(err?.message ?? err));
    if (d.type === "house:sun") {
      // the viewer's Sun panel (#49): the real sun for a day and an hour, or the page's own again
      const study = sunStudy();
      let reply = null, error = null;
      try {
        if (!study) throw new Error("no aligned surroundings: the sun study needs where north is");
        if (d.off) study.end();
        else reply = study.set({ date: d.date, hour: d.hour });
      } catch (err) { error = String(err?.message ?? err); }
      e.source?.postMessage({ type: "house:sun", id: d.id, sun: reply, error }, "*");
    }
    if (d.type === "house:sunHours") {
      // the sunshine-hours map (#49), with its progress
      const study = sunStudy();
      if (d.off) { study?.hideHours(); e.source?.postMessage({ type: "house:sunHours", id: d.id, result: null, error: null }, "*"); }
      else if (!study) e.source?.postMessage({ type: "house:sunHours", id: d.id, result: null, error: "no aligned surroundings" }, "*");
      else {
        state.studyBusy = true;
        study.hours({ date: d.date, span: d.span, onProgress: (p) => e.source?.postMessage({ type: "house:sunHours", id: d.id, progress: p }, "*") })
          .then((result) => e.source?.postMessage({ type: "house:sunHours", id: d.id, result, error: null }, "*"))
          .catch((err) => e.source?.postMessage({ type: "house:sunHours", id: d.id, result: null, error: String(err?.message ?? err) }, "*"))
          .finally(() => { state.studyBusy = false; });
      }
    }
    if (d.type === "house:outline") {
      // the alignment editor: the scene seen from above, in scene metres (x east, z south)
      e.source?.postMessage({ type: "house:outline", id: d.id, ...sceneOutline() }, "*");
    }
    if (d.type === "house:quantities") {
      // the viewer's "Surfaces et volumes" dialog (#47, #48)
      sceneQuantities().then((quantities) => e.source?.postMessage({ type: "house:quantities", id: d.id, quantities, error: null }, "*"))
        .catch((err) => e.source?.postMessage({ type: "house:quantities", id: d.id, quantities: null, error: String(err?.message ?? err) }, "*"));
    }
    if (d.type === "house:plan2d") {
      // the viewer's Plan dialog: storey `index` as an SVG plan (furnished or fittings only)
      const storeys = planStoreys(state.houseGroup);
      const index = Math.max(0, Math.min(storeys.length - 1, d.index ?? 0));
      let svg = null, error = null;
      try {
        const data = storeys.length ? planData(state.houseGroup, index) : null;
        svg = data ? planSVG(data, { furnished: d.furnished !== false }) : null;
      } catch (err) { error = String(err?.message ?? err); }
      e.source?.postMessage({ type: "house:plan2d", id: d.id, storeys, index, svg, error }, "*");
    }
  });
  state.ready = true;
  try {
    parent.postMessage({
      type: "house:ready",
      views: Object.keys(state.views),
      // walk mode: the rooms of the scene's floor plans; the credit lines of attribution-licensed models
      rooms: sceneRooms().map(({ name, use, area }) => ({ name, use, area })),
      credits: [...(globalThis.__housekitCredits?.() ?? []), ...(state.context?.credits ?? [])],
      tour: true, // this renderer has the guided tour (house:tour)
      quantities: true, // and the SIA 416 quantities (house:quantities)
      // the surroundings' switch (house:surroundings { mode: "3d" | "photo" }), when there is a 3D part
      surroundings: state.context && (state.context.trees || state.context.cover) ? state.context.mode : null,
      // the neighbours' roofs' switch (house:roofs { mode: "drawn" | "photo" }), when some are drawn
      roofs: state.context?.roofStats?.houses ? state.context.roofs : null,
      // the sun study (house:sun, house:sunHours): only once the surroundings say where north is
      sun: Boolean(PRESENTATION && state.context?.aligned && state.context?.place),
      // the storeys with a floor plan, for the dollhouse view (house:dollhouse { index })
      storeys: storeys().map((st, index) => ({ index, y: st.y, rooms: st.plan.userData.rooms.length })),
      // this renderer names what a click is on (house:pick → house:picked) and reports its camera
      // (house:camera), which the viewer gives back to the next page it loads (#35)
      pick: true,
      camera: true,
    }, "*");
  } catch { /* noop */ }
  // Render on demand: only when the camera moves (or something asks for a frame). An idle page
  // costs nothing, and machines without a GPU stay responsive.
  state.needsRender = true;
  controls.addEventListener("change", () => { state.needsRender = true; state.accumulate?.reset(); });
  // frame-time guard: if the first frames with effects are slow (no GPU, weak laptop),
  // drop the post-processing rather than freeze the page. Ultra is an explicit choice and
  // keeps going: it only converges more slowly.
  const counted = [];
  let slowRun = 0;
  renderer.setAnimationLoop((now) => {
    if (state.preparing) return; // behind the veil, prepareWalk's steps; the frame comes after them
    const u0 = FRAME_LOG ? performance.now() : 0;
    const moved = state.walk ? state.walk.update() : controls.update();
    if (cameraMoved()) reportCamera();
    const updateMs = FRAME_LOG ? performance.now() - u0 : 0;
    if (moved) state.accumulate?.reset();
    // anything new on screen starts the frame at rest again from the frame itself
    if (moved || state.needsRender) state.rest?.reset();
    const converging = state.composer && state.accumulate && !state.accumulate.done;
    const resting = state.composer && state.rest && state.rest.count > 0 && !state.rest.done;
    if (!moved && !state.needsRender && !converging && !resting && !sharpenDue()) {
      prepTick();
      return;
    }
    state.needsRender = false;
    const t0 = performance.now();
    const made = (renderer.info.programs?.length ?? 0) + renderer.info.memory.textures;
    renderFrame();
    state.lastDraw = performance.now();
    if (converging) {
      const a = state.accumulate;
      try { parent.postMessage({ type: "house:accumulate", count: a.count, total: a.samples }, "*"); } catch { /* noop */ }
    }
    const probeMs = state.probeMs ?? 0;
    state.probeMs = 0;
    if (FRAME_LOG) {
      // ?framelog=1: what each drawn frame cost and changed, to find the slow ones (#56)
      const info = renderer.info;
      FRAME_LOG.push({ t: Math.round(t0), raf: Math.round(now), updateMs: Math.round(updateMs * 10) / 10, ms: Math.round((performance.now() - t0) * 10) / 10, probeMs: Math.round(probeMs), calls: info.render.calls,
        programs: info.programs?.length ?? 0, textures: info.memory.textures, geometries: info.memory.geometries, moved: !!moved,
        at: [Math.round(state.camera.position.x * 100) / 100, Math.round(state.camera.position.z * 100) / 100], yaw: Math.round((state.walk?.yaw ?? 0) * 100) / 100,
        room: state.indoor?.name ?? null, doorway: state.indoor?.doorway ? `${state.indoor.doorway.from}>${state.indoor.doorway.to}:${state.indoor.doorway.w}` : null,
        drawn: state.lastCull?.seen?.length ?? null, chain: state.chain ? (state.chain === state.chains?.low ? "low" : "full") : null });
      if (FRAME_LOG.length > 2000) FRAME_LOG.splice(0, 1000);
    }
    // a frame that compiled a shader or uploaded a texture, or one behind a fade, is a one-off cost,
    // not how fast this machine draws: not counted (one such frame used to switch the effects off
    // for the whole visit, the first glide of a walk at the latest: flat, darker pictures)
    const oneOff = (renderer.info.programs?.length ?? 0) + renderer.info.memory.textures !== made
      || (state.veil && state.veil.style.opacity !== "0");
    if (state.frameCheckSkip > 0) state.frameCheckSkip -= 1;
    else if (state.composer && !ULTRA && counted.length < 8 && !oneOff) {
      const dt = performance.now() - t0 - probeMs;
      counted.push(dt);
      slowRun = dt > 250 ? slowRun + 1 : 0;
      // three frames in a row over 250 ms (< 4 fps), or the median of 8 over 90 ms: not sustainable
      // (a slow frame here and there is the GPU driver's first draw of something, not the machine)
      const median = counted.length === 8 ? [...counted].sort((a, b) => a - b)[4] : 0;
      if (slowRun >= 3 || median > 90) {
        dropEffects();
        state.needsRender = true; // redraw once without effects
        console.warn(`housekit: effects disabled, ${Math.round(dt)} ms frame on this machine`);
        try { parent.postMessage({ type: "house:effects", enabled: false }, "*"); } catch { /* noop */ }
      }
    }
  });
}

// --------------------------------------------------------------------------
// Presentation look: sky, sun, environment, horizon, vignette, accumulation
// --------------------------------------------------------------------------

/**
 * Glass drawn see-through instead of transmissive (#147). A transmissive material in view draws every opaque
 * object of the scene a second time, into a multisampled copy of the frame it refracts (on the owner's house, a
 * T4 at their 4K and 150 %: 29 ms of a 94 ms outdoor frame's GPU time, 22-38 % of its CPU time, about 300 MB).
 * The same pane as plain alpha: as much of what is behind shows through (its opacity times the share it did not
 * transmit, at least GLASS_FLOOR), with the same tint, and its reflection at normal incidence kept (the specular
 * colour divided by that share). A rough pane's blur and the grazing reflections are what differ.
 */
const GLASS_FLOOR = 0.1;
function seeThroughGlass(root) {
  const seen = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m || seen.has(m) || !(m.transmission > 0)) continue;
      seen.add(m);
      const share = Math.max(GLASS_FLOOR, 1 - m.transmission);
      const f0 = ((m.ior - 1) / (m.ior + 1)) ** 2 * Math.max(m.specularColor.r, m.specularColor.g, m.specularColor.b, 1e-3);
      m.specularColor.multiplyScalar(Math.min(1 / share, 1 / f0));
      m.opacity *= share;
      m.transparent = true;
      m.transmission = 0;
      m.needsUpdate = true;
    }
  });
  state.glass = (state.glass ?? 0) + seen.size;
}

function applyPresentationSun(sun, spec) {
  sun.color.set(PRESENTATION_LOOK.sunColor);
  sun.intensity = PRESENTATION_LOOK.sunIntensity;
  sun.position.copy(sunDirection(spec)).multiplyScalar(60);
  sun.target.position.set(0, 0, 0);
  sun.target.updateMatrixWorld();
}

/**
 * Physical sky (three's Sky addon) for the given sun, the environment map generated from that
 * sky (with the sun's glare damped: the directional light already carries the sun), the fog
 * and clear colour read from the sky at the horizon so the ground fades seamlessly into it.
 */
async function setupPresentationSky(scene, renderer, sun, spec) {
  // a photographed sky (blue with scattered cumulus) unless the page asks for the analytic one
  if (params.get("sky") !== "analytic") {
    try {
      await setupPhotographedSky(scene, renderer, spec);
      return;
    } catch (err) {
      console.warn(`housekit: photographed sky not loaded (${err?.message ?? err}), analytic sky instead`);
    }
  }
  const dir = sunDirection(spec);
  const look = PRESENTATION_LOOK;
  const sky = new Sky();
  sky.scale.setScalar(1500);
  const u = sky.material.uniforms;
  u.turbidity.value = look.sky.turbidity;
  u.rayleigh.value = look.sky.rayleigh;
  u.mieDirectionalG.value = look.sky.mieDirectionalG;
  u.sunPosition.value.copy(dir);

  // The Sky shader's radiance is written for an exposure of about one half: several times
  // brighter than this scene's lights. It is rendered once into an environment map, with almost
  // no forward scattering so the sun's disc does not light the scene twice (once from the map,
  // once from the directional light), and that one map, scaled down, is both the light from the
  // sky and the sky the camera sees: the two cannot drift apart.
  const staging = new THREE.Scene();
  staging.add(sky);
  u.mieCoefficient.value = 0.0004;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const skyMap = pmrem.fromScene(staging, 0.02, 1, 4000).texture;
  pmrem.dispose();
  // fog: the sky just above the horizon, away from the sun, at the background's scale
  const horizon = sampleHorizon(renderer, staging, dir).multiplyScalar(look.backgroundIntensity);
  staging.remove(sky);
  sky.material.dispose();
  sky.geometry.dispose();
  // the map lights the scene from now on; the background and the fog are applied after
  // buildScene (see applyPresentationLook): scene code may set the colour of the plain
  // background it was written against, and a texture has no colour to set
  scene.environment = skyMap;
  scene.environmentIntensity = look.environmentIntensity;
  state.presentation = { skyMap, horizon };
}

// The analytic sky's light, measured once: its upper hemisphere's cosine-weighted mean radiance for
// the default sun (42°, 200°). A photographed sky is scaled to shine as much, so the calibrated
// environment and background intensities keep their meaning.
const ANALYTIC_SKY_IRRADIANCE = 1.1266;
const SKY_DIR = new URL("/kit/sky/v6/", import.meta.url); // this snapshot's sky (make_sky.py)

/**
 * A photographed sky (kit/sky/, made by scripts/make_sky.py from a Poly Haven HDRI, CC0): its 1k
 * radiance with the sun taken out lights the scene, its 4k picture is the sky the camera sees, both
 * turned so the photographed sun stands at the azimuth of the scene's sun. The fog is the sky's
 * colour just above the horizon, away from the sun.
 */
async function setupPhotographedSky(scene, renderer, spec) {
  const look = PRESENTATION_LOOK;
  const meta = await fetch(new URL("sky.json", SKY_DIR)).then((r) => { if (!r.ok) throw new Error(`sky.json: HTTP ${r.status}`); return r.json(); });
  const [env, clouds, cloudsMask] = await Promise.all([
    new HDRLoader().setDataType(THREE.FloatType).loadAsync(new URL(meta.env, SKY_DIR).href),
    loadTexture(new URL(meta.clouds, SKY_DIR).href),
    loadTexture(new URL(meta.cloudsMask, SKY_DIR).href),
  ]);
  // turn: the photographed sun's azimuth onto the scene's (columns run with azimuth, see make_sky.py)
  const shift = (((spec.azimuth - meta.sun.azimuth) / 360) % 1 + 1) % 1;
  const k = ANALYTIC_SKY_IRRADIANCE / meta.irradiance;
  const { width: w, height: h, data } = env.image;
  const rolled = new Float32Array(data.length);
  const cols = Math.round(shift * w), ch = data.length / (w * h);
  // as light, the blue of a real sky is toned down (look.photoSky.envSaturation): the shade stays
  // the near-neutral fill the look was calibrated with, the sky the camera sees keeps its colour
  const es = look.photoSky.envSaturation;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const from = (y * w + x) * ch, to = (y * w + ((x + cols) % w)) * ch;
    const r = data[from], g = data[from + 1], b = data[from + 2];
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    rolled[to] = (l + (r - l) * es) * k;
    rolled[to + 1] = (l + (g - l) * es) * k;
    rolled[to + 2] = (l + (b - l) * es) * k;
    if (ch > 3) rolled[to + 3] = data[from + 3];
  }
  env.image.data = rolled;
  env.mapping = THREE.EquirectangularReflectionMapping;
  env.needsUpdate = true;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const skyMap = pmrem.fromEquirectangular(env).texture;
  pmrem.dispose();

  // the fog: the rows 0.5° to 4° above the horizon, the half of the sky turned away from the sun
  const horizon = new THREE.Color(0, 0, 0);
  let n = 0;
  const sunCol = ((0.5 + (spec.azimuth - 90) / 360) % 1 + 1) % 1;
  for (let y = Math.floor(h * (86 / 180)); y < Math.floor(h * (89.5 / 180)); y++) for (let x = 0; x < w; x++) {
    const du = Math.abs(((x + 0.5) / w - sunCol + 1.5) % 1 - 0.5);
    if (du < 0.25) continue;
    const i = (y * w + x) * ch;
    horizon.r += rolled[i]; horizon.g += rolled[i + 1]; horizon.b += rolled[i + 2]; n++;
  }
  horizon.multiplyScalar(look.backgroundIntensity / Math.max(1, n));
  env.dispose();

  // the sky the camera sees: a dome at the far plane. Its blue is designed (the gradient of a
  // daylight photograph of a blue sky, zenith to horizon) and the photographed clouds are laid over
  // it, both drawn so that the frame's tone mapping shows exactly these colours: a real sky's blue,
  // measured and then tone-mapped, comes out grey and mauve. ?skymode=clear leaves the clouds out.
  for (const t of [clouds, cloudsMask]) {
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.anisotropy = 8;
  }
  const hex = (name, fallback) => new THREE.Color(params.get(name) ? `#${params.get(name)}` : fallback);
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1, 96, 48),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uClouds: { value: clouds },
        uCloudsMask: { value: cloudsMask },
        uShift: { value: shift },
        uSpan: { value: THREE.MathUtils.degToRad(90 + meta.skyBelow) },
        uWithClouds: { value: params.get("skymode") === "clear" ? 0 : 1 },
        uExposure: { value: look.exposure },
        uZenith: { value: hex("p_zenith", look.photoSky.zenith) },
        uHorizon: { value: hex("p_horizon", look.photoSky.horizon) },
      },
      vertexShader: /* glsl */ `
        precision highp float;
        varying vec3 vDir;
        void main() {
          vDir = position;
          vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
          gl_Position = p.xyww; // on the far plane, whatever the camera's distance
        }`,
      fragmentShader: /* glsl */ `
        // full precision: in half precision the panorama's coordinate (atan) takes ~2000 values over a
        // turn, and an 8k picture is then read in steps of four pixels (blocks in the clouds)
        precision highp float;
        precision highp sampler2D;
        #include <common>
        uniform sampler2D uClouds, uCloudsMask;
        uniform float uShift, uSpan, uWithClouds, uExposure;
        uniform vec3 uZenith, uHorizon;
        varying vec3 vDir;
        // three's ACESFilmicToneMapping, undone: the colour to draw so the tone mapping shows 'display'
        vec3 inverseACES(vec3 display) {
          const mat3 inMat = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
          const mat3 outMat = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
          vec3 y = clamp(inverse(outMat) * clamp(display, 0.0, 0.96), 0.0, 0.99);
          // RRTAndODTFit: (v² + 0.0245786 v - 0.000090537) / (0.983729 v² + 0.4329510 v + 0.238081) = y
          vec3 a = 1.0 - 0.983729 * y, b = 0.0245786 - 0.4329510 * y, c = -0.000090537 - 0.238081 * y;
          vec3 v = (-b + sqrt(max(b * b - 4.0 * a * c, 0.0))) / (2.0 * a);
          return max(inverse(inMat) * v, 0.0) * 0.6 / uExposure;
        }
        void main() {
          vec3 d = normalize(vDir);
          float t = pow(clamp(d.y, 0.0, 1.0), 0.45);
          vec3 display = mix(uHorizon, uZenith, t);
          if (uWithClouds > 0.5) {
            float u = atan(d.z, d.x) * RECIPROCAL_PI2 + 0.5 - uShift;
            float v = 1.0 - clamp((0.5 * PI - asin(clamp(d.y, -1.0, 1.0))) / uSpan, 0.0, 1.0);
            // the panorama wraps where u jumps from 1 to 0: its derivatives are taken modulo 1 (a jump of
            // almost a whole turn between neighbouring pixels is a small step the other way), or the
            // mipmap chain draws a seam
            float dux = dFdx(u), duy = dFdy(u);
            dux -= floor(dux + 0.5);
            duy -= floor(duy + 0.5);
            vec2 gx = vec2(dux, dFdx(v)), gy = vec2(duy, dFdy(v));
            // the clouds, found at build time (make_sky.py): their mask, and their brightness times it
            vec2 uv = vec2(fract(u), v);
            float cloud = textureGrad(uCloudsMask, uv, gx, gy).r;
            float lit = textureGrad(uClouds, uv, gx, gy).r;
            // they fade out toward the horizon, where the photograph's haze would read as a grey band
            float fade = smoothstep(0.04, 0.16, d.y);
            display = display * (1.0 - cloud * fade) + vec3(lit * fade) * vec3(1.0, 0.99, 0.97);
          }
          gl_FragColor = vec4(inverseACES(display), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.name = "Sky";
  dome.frustumCulled = false;
  dome.renderOrder = -1;
  dome.userData = { kind: "sky", excludeFromBounds: true };
  scene.environment = skyMap;
  scene.environmentIntensity = look.environmentIntensity * look.photoSky.env;
  state.presentation = { skyMap, horizon, dome };
}

/**
 * The look the runtime owns on a presentation page, applied after buildScene so that whatever
 * the scene did with ctx.scene's background, fog or environment, or with ctx.sun, the page
 * still shows the sky it was lit by.
 */
function applyPresentationLook(scene, sun, spec, ground) {
  const look = PRESENTATION_LOOK;
  const { skyMap, horizon } = state.presentation;
  scene.environment = skyMap;
  scene.environmentIntensity = look.environmentIntensity * (state.presentation.dome ? look.photoSky.env : 1);
  if (state.presentation.dome) {
    // the photographed sky: its dome, and its horizon as the clear colour behind it
    scene.background = horizon.clone();
    if (!state.presentation.dome.parent) scene.add(state.presentation.dome);
  } else {
    scene.background = skyMap;
    scene.backgroundIntensity = look.backgroundIntensity;
    scene.backgroundBlurriness = 0;
  }
  // the haze: toward the colour the sky shows at the horizon (the photographed sky's: exactly what the
  // dome draws there, so the land fades into it without a seam)
  const dome = state.presentation.dome;
  const haze = dome ? inverseACES(dome.material.uniforms.uHorizon.value, look.exposure) : horizon;
  if (dome) scene.background = haze.clone();
  if (state.context?.far) {
    // the real landscape to the horizon: the far terrain hazes by its own distance (tens of km); the
    // scene itself (a few hundred metres) barely
    scene.fog = new THREE.FogExp2(haze, 0.00001);
    // the far landscape mixes its haze as the screen shows it: the horizon's display colour
    const display = dome ? dome.material.uniforms.uHorizon.value : new THREE.Color(0.62, 0.74, 0.9);
    state.context.setHaze(display, look.farHaze, look.exposure);
  } else {
    scene.fog = new THREE.FogExp2(haze, look.fogDensity);
  }
  state.fog = scene.fog;
  const hemi = scene.children.find((o) => o.isHemisphereLight);
  if (hemi) {
    hemi.color.set(look.hemi.sky);
    hemi.groundColor.set(look.hemi.ground);
    hemi.intensity = look.hemi.intensity;
  }
  applyPresentationSun(sun, spec);
  if (state.context?.far) ground.visible = false; // the real land reaches the horizon: no meadow
  else presentationGround(scene, ground);
}

/**
 * three's ACESFilmicToneMapping undone for one colour: the linear radiance that the tone mapping shows
 * as `display` (linear, before the output transfer). Same as the sky dome's shader.
 */
function inverseACES(display, exposure = 1) {
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const outInv = new THREE.Matrix3().set(1.60475, -0.53108, -0.07367, -0.10208, 1.10813, -0.00605, -0.00327, -0.07276, 1.07602).invert();
  const inInv = new THREE.Matrix3().set(0.59719, 0.35458, 0.04823, 0.07600, 0.90834, 0.01566, 0.02840, 0.13383, 0.83777).invert();
  const y = new THREE.Vector3(clamp(display.r, 0, 0.96), clamp(display.g, 0, 0.96), clamp(display.b, 0, 0.96)).applyMatrix3(outInv);
  const v = ["x", "y", "z"].map((k) => {
    const yy = clamp(y[k], 0, 0.99);
    const a = 1 - 0.983729 * yy, b = 0.0245786 - 0.4329510 * yy, c = -0.000090537 - 0.238081 * yy;
    return (-b + Math.sqrt(Math.max(b * b - 4 * a * c, 0))) / (2 * a);
  });
  const out = new THREE.Vector3(...v).applyMatrix3(inInv).multiplyScalar(0.6 / exposure);
  return new THREE.Color(Math.max(out.x, 0), Math.max(out.y, 0), Math.max(out.z, 0));
}

/** Average linear radiance of the sky just above the horizon, opposite the sun. */
function sampleHorizon(renderer, skyScene, sunDir) {
  const n = 8;
  const rt = new THREE.WebGLRenderTarget(n, n, { type: THREE.FloatType, depthBuffer: false });
  const cam = new THREE.PerspectiveCamera(3, 1, 1, 4000);
  const away = new THREE.Vector3(-sunDir.x, 0, -sunDir.z).normalize();
  cam.lookAt(away.multiplyScalar(100).setY(1.2));
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.render(skyScene, cam);
  const px = new Float32Array(n * n * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, n, n, px);
  renderer.setRenderTarget(prev);
  rt.dispose();
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < px.length; i += 4) { r += px[i]; g += px[i + 1]; b += px[i + 2]; }
  const k = n * n;
  // linear values: say so, or the setter would apply the sRGB transfer curve
  return new THREE.Color().setRGB(r / k, g / k, b / k, THREE.LinearSRGBColorSpace);
}

/**
 * The land on a presentation page. The runtime's base ground (a 400 m sheet, 20 % darker than
 * the terrain under its grain: the square the aerial views showed around the plot) is hidden and
 * a sheet to the horizon takes its place, with a hole under every mesh the scene tagged as
 * terrain (the builder's plot, and a wider context ground when it made one): inside them only
 * the builder's ground and whatever is dug into it (a pool, a sunken terrace) are drawn. Outside,
 * the sheet FOLLOWS the scene's own ground height (`groundY`, the function the builder placed its
 * fences, trees and neighbours' walls on) for 40 m past the terrain, then eases over the next
 * 80 m to one far height, the mean of that ground at the end of the followed band: on a sloped
 * plot the land beyond keeps the slope where anything stands on it, and no flat plane cuts
 * through a house set lower than the terrain's rim. From the terrain's edge the colour darkens
 * and warms over 60 m into a meadow, one fine grain over all of it, fading into the haze. The
 * holes are in the geometry (every pass sees them, occlusion and depth included); the gradient
 * is per fragment from the world distance to the plot, so there is no seam and no triangle
 * pattern whatever the tessellation.
 */
function presentationGround(scene, baseGround) {
  const look = PRESENTATION_LOOK;
  const terrains = [];
  scene.traverse((o) => {
    if (o !== baseGround && o.isMesh && o.userData?.kind === "terrain") terrains.push(o);
  });
  const plot = terrains[0] ?? baseGround;
  const material = Array.isArray(plot.material) ? plot.material[0] : plot.material;
  // a textured lawn carries a tint, not its colour: use the colour it reads as (finishes.js baseColor)
  let lawn = material?.userData?.baseColor?.clone() ?? (material?.color ? material.color.clone() : new THREE.Color(PALETTE.grass));
  // a ground painted with vertex colours on a white material: the colour it reads as is their mean
  const colors = plot.geometry?.attributes?.color;
  if (material?.vertexColors && colors?.count) {
    const mean = new THREE.Color(0, 0, 0);
    for (let i = 0; i < colors.count; i++) { mean.r += colors.getX(i); mean.g += colors.getY(i); mean.b += colors.getZ(i); }
    lawn = mean.multiplyScalar(1 / colors.count).multiply(material.color ?? new THREE.Color(1, 1, 1));
  }
  // the plot: the terrains' footprints (holes in the sheet), or the house and its site on flat
  // ground (no hole: the sheet is then the ground under the house)
  const inset = 0.1; // the meadow reaches 10 cm under the terrain's rim: no hairline at the edge
  const holes = terrains
    .map((t) => new THREE.Box3().setFromObject(t))
    .filter((b) => !b.isEmpty() && b.max.x - b.min.x > 2 * inset && b.max.z - b.min.z > 2 * inset)
    .map((b) => b.expandByVector(new THREE.Vector3(-inset, 0, -inset)));
  let box = holes.length ? holes.reduce((u, b) => u.union(b), new THREE.Box3()) : framingBounds(state.houseGroup).expandByScalar(12);
  if (box.isEmpty()) box.set(new THREE.Vector3(-45, 0, -45), new THREE.Vector3(45, 0, 45));
  // with the real surroundings (#39) the meadow starts at the rim of their disc and lies under it
  const ctx = state.context;
  if (ctx) {
    const { x, z, radius } = ctx.disc;
    box = new THREE.Box3(new THREE.Vector3(x - radius, 0, z - radius), new THREE.Vector3(x + radius, 0, z + radius));
    holes.length = 0;
  }
  const meadow = lawn.clone().multiply(new THREE.Color(look.meadow, look.meadow * 0.94, look.meadow * 0.8));
  const grainMean = new THREE.Color().setRGB(245 / 255, 245 / 255, 245 / 255, THREE.SRGBColorSpace).r;
  lawn.multiplyScalar(1 / grainMean);
  meadow.multiplyScalar(1 / grainMean);

  // the sheet: a grid whose lines include every hole's edges (a cell is then either inside a
  // hole or outside it), 2 m cells through the followed and eased bands, coarser to the edge
  const follow = ctx ? 0 : 40, ease = ctx ? 150 : 80, step = ctx ? 4 : 2, tile = 6;
  const halfSize = Math.max(1400, Math.max(-box.min.x, box.max.x, -box.min.z, box.max.z) + follow + ease + 100);
  const lines = (lo, hi) => {
    const s = new Set([lo, hi]);
    if (ctx) for (let v = lo + step; v < hi; v += step) s.add(v); // under the disc too: its rim is round
    for (let k = 1; k * step <= follow + ease; k++) { s.add(lo - k * step); s.add(hi + k * step); }
    for (const d of [30, 80, 180, 350, 600, 900]) { s.add(lo - follow - ease - d); s.add(hi + follow + ease + d); }
    s.add(-halfSize); s.add(halfSize);
    return [...s].filter((v) => Math.abs(v) <= halfSize).sort((a, b) => a - b);
  };
  const xs = lines(box.min.x, box.max.x), zs = lines(box.min.z, box.max.z);
  // the far height: the mean of the scene's ground at the end of the followed band, so the
  // easing starts from where the land already is
  const ctxEdge = (x, z) => {
    // the real ground just inside the rim of the disc, on the way from its centre to (x, z)
    const { x: cx, z: cz, radius } = ctx.disc;
    const d = Math.hypot(x - cx, z - cz) || 1, r = Math.min(d, radius - 2);
    const y = ctx.heightAt(cx + ((x - cx) * r) / d, cz + ((z - cz) * r) / d);
    return Number.isFinite(y) ? y : 0;
  };
  const heightAt = ctx
    ? (x, z) => ctxEdge(x, z) - 0.6 // under the real ground, never through it
    : (x, z) => { const y = house.groundY(x, z); return Number.isFinite(y) ? y : 0; };
  const outsidePlot = ctx
    ? (x, z) => Math.max(0, Math.hypot(x - ctx.disc.x, z - ctx.disc.z) - ctx.disc.radius)
    : (x, z) => Math.hypot(Math.max(box.min.x - x, x - box.max.x, 0), Math.max(box.min.z - z, z - box.max.z, 0));
  let farSum = 0, farCount = 0;
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    const x = THREE.MathUtils.lerp(box.min.x, box.max.x, t), z = THREE.MathUtils.lerp(box.min.z, box.max.z, t);
    for (const [px, pz] of [[x, box.min.z - follow], [x, box.max.z + follow], [box.min.x - follow, z], [box.max.x + follow, z]]) {
      farSum += heightAt(px, pz); farCount += 1;
    }
  }
  const far = farSum / farCount;
  const positions = [], uvs = [];
  for (const z of zs) for (const x of xs) {
    const t = THREE.MathUtils.smoothstep(outsidePlot(x, z), follow, follow + ease);
    positions.push(x, THREE.MathUtils.lerp(heightAt(x, z), far, t) - 0.02, z);
    uvs.push(x / tile, -z / tile);
  }
  const underDisc = (x0, x1, z0, z1) => ctx && [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]
    .every(([x, z]) => Math.hypot(x - ctx.disc.x, z - ctx.disc.z) < ctx.disc.radius - 30);
  const inHole = (x0, x1, z0, z1) => underDisc(x0, x1, z0, z1) || holes.some((h) => x0 >= h.min.x - 1e-6 && x1 <= h.max.x + 1e-6 && z0 >= h.min.z - 1e-6 && z1 <= h.max.z + 1e-6);
  const indices = [];
  for (let j = 0; j < zs.length - 1; j++) for (let i = 0; i < xs.length - 1; i++) {
    if (inHole(xs[i], xs[i + 1], zs[j], zs[j + 1])) continue;
    const a = j * xs.length + i, b = a + 1, c = a + xs.length, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const map = noiseTexture(256, 245, 20, 3, 1);
  map.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshStandardMaterial({ map, roughness: 1 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uPlotMin: { value: new THREE.Vector2(box.min.x, box.min.z) },
      uPlotMax: { value: new THREE.Vector2(box.max.x, box.max.z) },
      uLawn: { value: lawn },
      uMeadow: { value: meadow },
      uFade: { value: 60 },
    });
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vLandXZ;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvLandXZ = (modelMatrix * vec4(transformed, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec2 vLandXZ;\nuniform vec2 uPlotMin;\nuniform vec2 uPlotMax;\nuniform vec3 uLawn;\nuniform vec3 uMeadow;\nuniform float uFade;",
      )
      .replace(
        "#include <color_fragment>",
        [
          "#include <color_fragment>",
          "vec2 outsidePlot = max(max(uPlotMin - vLandXZ, vLandXZ - uPlotMax), vec2(0.0));",
          "diffuseColor.rgb *= mix(uLawn, uMeadow, smoothstep(0.0, uFade, length(outsidePlot)));",
        ].join("\n"),
      );
  };
  const land = new THREE.Mesh(geo, mat);
  land.receiveShadow = true;
  // the photo fades into this meadow at the rim of the disc (the grain's mean put back)
  ctx?.setMeadow(meadow.clone().multiplyScalar(grainMean));
  land.userData = { kind: "terrain", excludeFromBounds: true };
  baseGround.visible = false;
  scene.add(land);
}

/**
 * The grade at the end of a presentation page, after tone mapping and the output colour space:
 * a touch of contrast about mid grey, a little saturation, a light vignette.
 */
const NEUTRAL = new THREE.Vector3(1, 1, 1);

/** Linear gains per channel (the indoor white balance, #58), before the tone mapping. */
const BalanceShader = {
  uniforms: { tDiffuse: { value: null }, gain: { value: new THREE.Vector3(1, 1, 1) } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec3 gain;
    varying vec2 vUv;
    void main() { vec4 c = texture2D(tDiffuse, vUv); gl_FragColor = vec4(c.rgb * gain, c.a); }`,
};

const GradeShader = {
  uniforms: { tDiffuse: { value: null }, strength: { value: 0.28 }, contrast: { value: 1.0 }, saturation: { value: 1.0 } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float strength;
    uniform float contrast;
    uniform float saturation;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec3 col = (c.rgb - 0.5) * contrast + 0.5;
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(l), col, saturation);
      float r = length((vUv - 0.5) * vec2(1.0, 0.8));
      col *= 1.0 - strength * smoothstep(0.35, 0.85, r);
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), c.a);
    }`,
};

/** Adds a `turn` uniform to a pass of three.js whose noise is an angle per pixel: `from` in its shader becomes `to`. */
function turnable(material, from, to) {
  if (!material.fragmentShader.includes(from)) throw new Error(`${material.name || "GTAO"}: no "${from}" in its shader`);
  material.fragmentShader = `uniform float turn;\n${material.fragmentShader.replaceAll(from, to)}`;
  return (material.uniforms.turn = { value: 0 });
}

/**
 * three.js's denoiser with another main(). The occlusion's noise is a 5 x 5 tile of angles, so the plain mean of
 * the 5 x 5 pixels around each one holds every angle once and has no grain, in a single frame. The 16 scattered
 * samples it replaces left some, and rebuilt a normal from the depth for each. Only pixels on the same plane count.
 */
function tileDenoiser(source) {
  const at = source.indexOf("void main() {");
  if (at < 0) throw new Error("PoissonDenoiseShader: no main() in its shader");
  return source.slice(0, at) + /* glsl */ `void main() {
      float depth = getDepth(vUv);
      if (depth >= 1.0) discard;
      vec3 viewPos = getViewPosition(vUv, depth);
      vec3 viewNormal = getViewNormal(vUv);
      float tolerance = 0.01 - 0.005 * viewPos.z;
      ivec2 pixel = ivec2(gl_FragCoord.xy), last = ivec2(resolution) - 1;
      float sum = 0.0, weights = 0.0;
      for (int y = -2; y <= 2; y++) {
        for (int x = -2; x <= 2; x++) {
          ivec2 p = clamp(pixel + ivec2(x, y), ivec2(0), last);
          vec2 uv = (vec2(p) + 0.5) / resolution;
          float away = abs(dot(viewNormal, getViewPosition(uv, getDepth(uv)) - viewPos));
          float w = max(0.0, 1.0 - away / tolerance);
          sum += w * texelFetch(tDiffuse, p, 0).r;
          weights += w;
        }
      }
      gl_FragColor = vec4(vec3(weights > 0.0 ? sum / weights : texelFetch(tDiffuse, pixel, 0).r), 1.0);
    }`;
}

/**
 * The ambient occlusion at `scale` of the frame's width and height, whatever size the composer gives it.
 * Below 1, stretched back over the frame, each pixel takes the occlusion of the nearby samples at its own
 * depth: a plain bilinear stretch bled a darker band from the objects in front onto the wall behind them.
 */
class ScaledGTAOPass extends GTAOPass {
  constructor(scene, camera, width, height, scale = 1) {
    super(scene, camera, width, height);
    this.scale = scale;
    this.noiseTurn = turnable(this.gtaoMaterial, "float(i) / float(DIRECTIONS) * PI", "(float(i) + turn) / float(DIRECTIONS) * PI");
    this.pdMaterial.fragmentShader = tileDenoiser(this.pdMaterial.fragmentShader);
    if (scale >= 1) return;
    this.blendMaterial.dispose();
    this.blendMaterial = new THREE.ShaderMaterial({
      ...DepthAwareBlendShader,
      uniforms: THREE.UniformsUtils.clone(DepthAwareBlendShader.uniforms),
      defines: { PERSPECTIVE_CAMERA: camera.isPerspectiveCamera ? 1 : 0 },
      transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
      blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor,
      blendSrcAlpha: THREE.DstAlphaFactor, blendDstAlpha: THREE.ZeroFactor, blendEquationAlpha: THREE.AddEquation,
    });
  }

  /** The noise of the next frame, turned by `share` (0 to 1) of its period. */
  turn(share) {
    this.noiseTurn.value = share;
  }

  setSize(width, height) {
    super.setSize(Math.max(1, Math.round(width * this.scale)), Math.max(1, Math.round(height * this.scale)));
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    const u = this.blendMaterial.uniforms;
    if (u.tDepth) {
      u.tDepth.value = this.gtaoMaterial.uniforms.tDepth.value;
      u.aoSize.value.set(this.width, this.height);
      u.cameraNear.value = this.camera.near;
      u.cameraFar.value = this.camera.far;
    }
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}

const DepthAwareBlendShader = {
  name: "DepthAwareBlendShader",
  uniforms: {
    tDiffuse: { value: null },
    tDepth: { value: null },
    aoSize: { value: new THREE.Vector2(1, 1) },
    cameraNear: { value: 0.1 },
    cameraFar: { value: 1000 },
    intensity: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    #include <packing>
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 aoSize;
    uniform float cameraNear;
    uniform float cameraFar;
    uniform float intensity;
    varying vec2 vUv;
    float distanceAt(const vec2 uv) {
      float d = texture2D(tDepth, uv).x;
      #if PERSPECTIVE_CAMERA == 1
        return -perspectiveDepthToViewZ(d, cameraNear, cameraFar);
      #else
        return -orthographicDepthToViewZ(d, cameraNear, cameraFar);
      #endif
    }
    void main() {
      float z = distanceAt(vUv);
      vec2 p = vUv * aoSize - 0.5;
      vec2 f = fract(p);
      vec2 base = (floor(p) + 0.5) / aoSize;
      float sum = 0.0, weights = 0.0, nearest = 1e20, darkest = 1.0;
      vec3 fallback = vec3(1.0);
      for (int j = 0; j < 2; j++) {
        for (int i = 0; i < 2; i++) {
          vec2 uv = base + vec2(float(i), float(j)) / aoSize;
          vec3 ao = texture2D(tDiffuse, uv).rgb;
          float dz = abs(distanceAt(uv) - z) / max(z, 1e-4);
          vec2 b = mix(1.0 - f, f, vec2(float(i), float(j)));
          // a sample more than 4 % nearer or farther is another surface
          float w = b.x * b.y * max(0.0, 1.0 - dz * 25.0);
          sum += ao.r * w;
          weights += w;
          darkest = min(darkest, ao.r);
          if (dz < nearest) { nearest = dz; fallback = ao; }
        }
      }
      vec3 ao = weights > 1e-4 ? vec3(sum / weights) : fallback;
      // an outline's pixel mixes two surfaces but has the depth of one: the darker occlusion of the two, or a lit
      // object's outline shows as a bright dashed line against the shade behind it
      vec2 px = 1.0 / vec2(textureSize(tDepth, 0));
      float step1 = max(abs(distanceAt(vUv + vec2(px.x, 0.0)) - z), abs(distanceAt(vUv - vec2(px.x, 0.0)) - z));
      float step2 = max(abs(distanceAt(vUv + vec2(0.0, px.y)) - z), abs(distanceAt(vUv - vec2(0.0, px.y)) - z));
      if (max(step1, step2) > 0.01 * z) ao = min(ao, vec3(darkest));
      gl_FragColor = vec4(mix(vec3(1.0), ao, intensity), 1.0);
    }`,
};

/** Van der Corput radical inverse: the i-th point of a low-discrepancy sequence in base b. */
function halton(i, b) {
  let f = 1, r = 0;
  while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); }
  return r;
}

/**
 * Progressive accumulation (look=ultra): each render adds one frame with the sun moved to a
 * point of a small disc around its position (an area light: soft, distance-dependent penumbrae)
 * and the camera shifted by a fraction of a pixel (supersampled anti-aliasing), and blends it
 * into the running average, which the following passes (occlusion, output, vignette) then read.
 * Deterministic: the sample points come from Halton sequences.
 */
/**
 * A clean frame at rest (#56): the frame on screen is the average of the frames drawn since the
 * camera last moved, each after the first with the camera jittered by a fraction of a pixel (a
 * Halton sequence, on top of any lens shift): the anti-aliasing and the occlusion's noise converge
 * over `samples` frames (~8 x a frame's cost, then the loop is idle again). Last in the chain, on
 * the graded picture; reset() by anything new on screen (a move, a fade, the exposure gliding).
 */
class RestPass extends Pass {
  constructor(width, height, samples) {
    super();
    this.samples = samples;
    this.count = 0;
    const opts = { type: THREE.HalfFloatType, depthBuffer: false };
    this.average = [new THREE.WebGLRenderTarget(width, height, opts), new THREE.WebGLRenderTarget(width, height, opts)];
    this.blend = new THREE.ShaderMaterial({
      uniforms: { tAverage: { value: null }, tSample: { value: null }, weight: { value: 1 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tAverage;
        uniform sampler2D tSample;
        uniform float weight;
        varying vec2 vUv;
        void main() { gl_FragColor = mix(texture2D(tAverage, vUv), texture2D(tSample, vUv), weight); }`,
      depthTest: false,
      depthWrite: false,
    });
    this.blendQuad = new FullScreenQuad(this.blend);
    this.copy = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(CopyShader.uniforms),
      vertexShader: CopyShader.vertexShader,
      fragmentShader: CopyShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.copyQuad = new FullScreenQuad(this.copy);
    this.size = new THREE.Vector2();
  }

  get done() { return this.count >= this.samples; }

  /**
   * How far the next frame turns the ambient occlusion's noise. The frames share its period equally, so every
   * pixel averages the same directions; with the same noise in each, its grain stayed in the average.
   */
  get turn() { return ((this.count * 5) % this.samples) / this.samples; }

  reset() { this.count = 0; }

  setSize(width, height) {
    for (const t of this.average) t.setSize(width, height);
    this.reset();
  }

  /**
   * Before each frame, whoever draws it (the loop, a view change, a fade): a camera that moved, a new
   * projection or exposure starts over from the frame itself; a frame after the first moves the
   * camera by a sub-pixel offset. Returns the undo of that offset.
   */
  jitter(camera, renderer) {
    camera.updateMatrixWorld();
    const key = [...camera.matrixWorld.elements, ...camera.projectionMatrix.elements, renderer.toneMappingExposure];
    if (!this.key || key.some((v, i) => Math.abs(v - this.key[i]) > 1e-6)) this.reset();
    this.key = key;
    if (this.count === 0 || this.done) return null;
    const halton = (i, b) => { let f = 1, r = 0; for (let k = i; k > 0; k = Math.floor(k / b)) { f /= b; r += f * (k % b); } return r; };
    const jx = halton(this.count, 2) - 0.5, jy = halton(this.count, 3) - 0.5;
    renderer.getDrawingBufferSize(this.size);
    return jitterFrame(camera, jx, jy, this.size.x, this.size.y);
  }

  render(renderer, writeBuffer, readBuffer) {
    const [prev, next] = this.average;
    this.blend.uniforms.tAverage.value = prev.texture;
    this.blend.uniforms.tSample.value = readBuffer.texture;
    this.blend.uniforms.weight.value = 1 / (this.count + 1); // the first frame: itself
    renderer.setRenderTarget(next);
    this.blendQuad.render(renderer);
    this.average.reverse();
    this.copy.uniforms.tDiffuse.value = this.average[0].texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.copyQuad.render(renderer);
    this.count = Math.min(this.count + 1, this.samples);
  }
}

class AccumulatePass extends Pass {
  constructor(scene, camera, sun, { samples, radiusDeg, width, height }) {
    super();
    this.scene = scene;
    this.camera = camera;
    this.sun = sun;
    this.samples = samples;
    this.count = 0;
    this.radius = THREE.MathUtils.degToRad(radiusDeg);
    this.rememberSun();
    const opts = { type: THREE.HalfFloatType };
    this.sample = new THREE.WebGLRenderTarget(width, height, { ...opts, depthBuffer: true });
    this.average = [
      new THREE.WebGLRenderTarget(width, height, { ...opts, depthBuffer: false }),
      new THREE.WebGLRenderTarget(width, height, { ...opts, depthBuffer: false }),
    ];
    this.result = null;
    this.syncPixel = new Uint16Array(4); // one half-float pixel, read back headless as a GPU sync
    this.blend = new THREE.ShaderMaterial({
      uniforms: { tAverage: { value: null }, tSample: { value: null }, weight: { value: 1 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tAverage;
        uniform sampler2D tSample;
        uniform float weight;
        varying vec2 vUv;
        void main() { gl_FragColor = mix(texture2D(tAverage, vUv), texture2D(tSample, vUv), weight); }`,
      depthTest: false,
      depthWrite: false,
    });
    this.blendQuad = new FullScreenQuad(this.blend);
    this.copy = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(CopyShader.uniforms),
      vertexShader: CopyShader.vertexShader,
      fragmentShader: CopyShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.copyQuad = new FullScreenQuad(this.copy);
    this.needsSwap = true;
  }

  /** The sun the samples jitter around: call again if the sun moved. */
  rememberSun() {
    this.sunBase = this.sun.position.clone();
  }

  get done() { return this.count >= this.samples; }

  reset() { this.count = 0; }

  setSize(width, height) {
    this.sample.setSize(width, height);
    for (const t of this.average) t.setSize(width, height);
    this.reset();
  }

  addSample(renderer) {
    const i = this.count;
    const { width, height } = this.sample;
    let undo = null;
    if (i === 0) {
      this.sun.position.copy(this.sunBase);
    } else {
      // camera: sub-pixel offset of the whole frustum, on top of a photographer's shift lens
      undo = jitterFrame(this.camera, halton(i, 2) - 0.5, halton(i, 3) - 0.5, width, height);
      // sun: a point of the disc, area-weighted
      const r = Math.tan(this.radius * Math.sqrt(halton(i, 5)));
      const phi = 2 * Math.PI * halton(i, 7);
      const dir = this.sunBase.clone().normalize();
      const helper = Math.abs(dir.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
      const t1 = new THREE.Vector3().crossVectors(dir, helper).normalize();
      const t2 = new THREE.Vector3().crossVectors(dir, t1);
      dir.addScaledVector(t1, r * Math.cos(phi)).addScaledVector(t2, r * Math.sin(phi)).normalize();
      this.sun.position.copy(dir.multiplyScalar(this.sunBase.length()));
    }
    syncShadows();
    renderer.setRenderTarget(this.sample);
    renderer.render(this.scene, this.camera);
    undo?.();
    // headless: keep the script in step with the GPU (a readback cannot return before every
    // queued command has run), or the screenshot waits behind samples not yet drawn
    const from = this.average[i % 2], to = this.average[(i + 1) % 2];
    this.blend.uniforms.tAverage.value = from.texture;
    this.blend.uniforms.tSample.value = this.sample.texture;
    this.blend.uniforms.weight.value = 1 / (i + 1);
    renderer.setRenderTarget(to);
    this.blendQuad.render(renderer);
    if (HEADLESS) renderer.readRenderTargetPixels(to, 0, 0, 1, 1, this.syncPixel);
    this.result = to.texture;
    this.count = i + 1;
  }

  render(renderer, writeBuffer) {
    if (!this.done) this.addSample(renderer);
    if (!this.result) return;
    this.copy.uniforms.tDiffuse.value = this.result;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.copyQuad.render(renderer);
  }

  dispose() {
    this.sample.dispose();
    for (const t of this.average) t.dispose();
    this.blend.dispose();
    this.copy.dispose();
    this.blendQuad.dispose();
    this.copyQuad.dispose();
  }
}

/**
 * Bounding box used to frame the named views: the house and its immediate site, not the
 * terrain sheet or anything flagged `userData.excludeFromBounds`, which would push the
 * camera to the horizon.
 */
function framingBounds(root) {
  const box = new THREE.Box3();
  const tmp = new THREE.Box3();
  root.traverse((o) => {
    if (o.userData?.kind === "terrain" || o.userData?.excludeFromBounds) return;
    if (!o.isMesh) return;
    let p = o.parent;
    while (p && p !== root) { if (p.userData?.excludeFromBounds) return; p = p.parent; }
    tmp.setFromObject(o);
    if (!tmp.isEmpty()) box.union(tmp);
  });
  return box;
}

/**
 * Lamps: three.js writes every light into every material's shader, so a furnished house with a
 * point light per room (47 on one project) makes every shader huge (slow to compile, slow per
 * pixel, even outdoors). Above LIGHT_BUDGET point lights, the scene's own are hidden and that many
 * stand-ins take the place of the lamps that light what the camera sees: the shaders always see the
 * same number of lights (a lamp switched on or off would recompile every material), the lamps'
 * glowing shades stay as they are.
 * Which lamps: indoors, those of the rooms in view (the camera's room and the rooms open to it, less
 * for a room seen through a door: a lamp behind a wall or on another storey lights nothing in view,
 * however close), ranked by flux (a lamp's intensity, a cone's over its spread), by distance and by
 * being in front of the camera; outdoors, every lamp that way. A lamp fades in or out as it gains or
 * loses its stand-in (a dimmer, not a switch) and keeps it until another one is clearly ahead (no
 * flicker between two alike).
 * The others are not dark: the room probes are captured with each room's own lamps on (aimLamps),
 * so their light off the walls is in the room's environment; a stand-in adds the direct light (the
 * pool on the table, the glow on the ceiling) of the lamps that matter for the view.
 */
const LIGHT_BUDGET = Math.max(1, Math.round(Number(params.get("live_lamps")) || 6)); // ?live_lamps=6
// the fixtures' cones (spot lights: a downlight's pool, a shade's light down) have their own budget
const SPOT_BUDGET = Math.max(1, Math.round(Number(params.get("live_spots")) || 6)); // ?live_spots=6
// the property-photo rule (lighting.js): by day only the accent fixtures are lit; ?lamps=all|off
const LAMP_MODE = ["day", "all", "off"].includes(params.get("lamps")) ? params.get("lamps") : "day";
const FRAME_LOG = params.get("framelog") === "1" ? [] : null; // ?framelog=1: __house.frameLog
// a clean frame at rest (#56): once the camera stops, this many frames averaged (?rest=0: off)
const REST = { samples: Math.max(2, Number(params.get("rest_samples")) || 8), on: params.get("rest") !== "0" };
// fadeIn/fadeOut: seconds; throughDoor: the weight of a room a door opens onto (1: a room open to the
// camera's); roomless: of a lamp in no room (a stair, a porch) from indoors; keep: the lead a lamp
// with a stand-in has over one without; reach: metres at which a lamp counts half (distance)
// dusk: degrees; with the sun higher than this, a camera outdoors sees no lamp behind the windows (#147)
const LAMPS = { fadeIn: 0.4, fadeOut: 0.25, throughDoor: 0.35, roomless: 0.2, keep: 1.3, reach: 4, dusk: 8 };

function capLights(root, scene) {
  state.lamps = capPool(root, scene, false, LIGHT_BUDGET);
  state.spotLamps = capPool(root, scene, true, SPOT_BUDGET);
}

/** The point lights (or the spot lights) of the scene above `budget`: hidden, `budget` stand-ins instead. */
function capPool(root, scene, spots, budget) {
  const lamps = [];
  root.traverse((o) => { if ((spots ? o.isSpotLight : o.isPointLight) && o.visible && !o.castShadow) lamps.push(o); });
  if (lamps.length <= budget) return null;
  for (const l of lamps) l.visible = false;
  const slots = [];
  for (let i = 0; i < budget; i++) {
    const light = spots ? new THREE.SpotLight("#ffffff", 0, 1, 0.6, 0.5, 2) : new THREE.PointLight("#ffffff", 0, 1, 2);
    light.name = "lamp-stand-in";
    scene.add(light);
    if (spots) scene.add(light.target);
    slots.push({ light, spot: null, w: 0, target: 0 });
  }
  return { lamps, slots, spots: null, at: null, from: new THREE.Vector3(), frustum: new THREE.Frustum(),
    m: new THREE.Matrix4(), sphere: new THREE.Sphere() };
}
const lampPools = () => [state.lamps, state.spotLamps].filter(Boolean);

/** The lamps where they hang and the room each lights (worked out at the first frame, the scene being complete). */
function lampSpots(L) {
  if (L.spots) return L.spots;
  state.houseGroup.updateMatrixWorld(true);
  const rooms = sceneRooms();
  return (L.spots = L.lamps.map((l) => {
    const p = l.getWorldPosition(new THREE.Vector3());
    const room = roomOf([p.x, p.z], p.y, rooms);
    // a cone also keeps where it points; it ranks by its flux, not its peak (a narrow beam's peak is high)
    const t = l.isSpotLight ? l.target.getWorldPosition(new THREE.Vector3()) : null;
    const flux = l.isSpotLight ? (l.intensity * (1 - Math.cos(l.angle))) / 2 : l.intensity;
    return { l, p, t, flux, key: room ? `${room.name}@${room.y}` : null, slot: null };
  }));
}

/** The room a point at height `y` is in: on the storey whose floor is the highest below it, inside or within 0.4 m of the room. */
function roomOf(at, y, rooms = sceneRooms()) {
  const below = rooms.filter((r) => r.y <= y + 0.05 && y - r.y < 6);
  const floor = Math.max(...below.map((r) => r.y));
  return below
    .filter((r) => r.y === floor)
    .map((r) => ({ r, d: insidePolygon(at, r.polygon) ? 0 : distanceToPolygon(at, r.polygon) }))
    .filter(({ d }) => d < 0.4)
    .sort((a, b) => a.d - b.d)[0]?.r ?? null;
}

/**
 * The rooms in view from `room`, as `name@y` keys with a weight: 1 for the room and those open to it
 * (open passages, chained: an open plan), LAMPS.throughDoor for those a door opens onto from them.
 */
function roomsInView(room) {
  const key = `${room.name}@${room.y}`;
  state.roomsInView ??= new Map();
  if (state.roomsInView.has(key)) return state.roomsInView.get(key);
  const ways = storeyDoorways(room.y);
  const open = new Set([key]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of ways) {
      if (d.passage && open.has(d.plus.key) !== open.has(d.minus.key)) {
        open.add(d.plus.key);
        open.add(d.minus.key);
        grew = true;
      }
    }
  }
  const out = new Map([...open].map((k) => [k, 1]));
  for (const d of ways) {
    if (d.passage) continue;
    if (open.has(d.plus.key) && !out.has(d.minus.key)) out.set(d.minus.key, LAMPS.throughDoor);
    if (open.has(d.minus.key) && !out.has(d.plus.key)) out.set(d.plus.key, LAMPS.throughDoor);
  }
  state.roomsInView.set(key, out);
  return out;
}

/** How much a lamp matters seen from `from`: 0 when it lights no room in view (`inView` null: outdoors, all count). */
function lampScore(spot, from, inView, frustum, sphere) {
  const k = !inView ? 1 : spot.key ? (inView.get(spot.key) ?? 0) : LAMPS.roomless;
  if (!k) return 0;
  const ahead = !frustum || frustum.intersectsSphere(sphere.set(spot.p, 1.5)) ? 1 : 0.3;
  const d = spot.p.distanceTo(from) / LAMPS.reach;
  return (k * ahead * spot.flux) / (1 + d * d);
}

/** A stand-in on a lamp at `w` of its fade, `scale` of the lamp's own strength (setLampScale's by default). */
function setStandIn(light, spot, w, scale = state.lampScale ?? 1) {
  if (!spot || w <= 0) { light.intensity = 0; return; }
  const l = spot.l;
  light.position.copy(spot.p);
  light.color.copy(l.color);
  light.intensity = (l.userData.baseIntensity ?? l.intensity) * scale * w * w * (3 - 2 * w); // smoothstep: a dimmer's ease
  light.distance = l.distance;
  light.decay = l.decay;
  if (light.isSpotLight) {
    light.angle = l.angle;
    light.penumbra = l.penumbra;
    light.target.position.copy(spot.t);
    light.target.updateMatrixWorld();
  }
}

/**
 * Is the sun up (above LAMPS.dusk)? By day a camera outdoors does not see the lamps behind the windows: twelve
 * lights in every material's shader cost a third of an outdoor frame's GPU time (the owner's house, a T4, #147).
 * At dusk (the sun study's evening) they light the windows again.
 */
const _sunRay = new THREE.Vector3();
function daylight() {
  const sun = state.sun;
  if (!sun || sun.intensity <= 0) return false;
  const d = _sunRay.subVectors(sun.position, sun.target.position);
  return d.y > d.length() * Math.sin(THREE.MathUtils.degToRad(LAMPS.dusk));
}

/**
 * The stand-ins drawn or not: hidden, they are out of every shader (a light at intensity 0 still costs
 * its share). Both variants are compiled before they are needed (prepareSteps, precompileLamps).
 */
function showStandIns(on) {
  for (const L of lampPools()) for (const slot of L.slots) slot.light.visible = on;
}

/**
 * Before each frame: the stand-ins on the lamps that light the view, fading toward their new lamp. Outdoors by
 * day none: hidden at once, not faded (a fade would be one more set of programs, for a light nobody sees).
 */
function placeLampStandIns(camera) {
  const pools = lampPools();
  if (!pools.length) return;
  const room = cameraRoom(camera);
  const off = !room && daylight();
  showStandIns(!off);
  for (const L of pools) placeStandIns(L, camera, room, off);
}

function placeStandIns(L, camera, room, off) {
  const spots = lampSpots(L);
  camera.updateMatrixWorld();
  camera.getWorldPosition(L.from);
  L.frustum.setFromProjectionMatrix(L.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const inView = room ? roomsInView(room) : null;
  for (const s of spots) s.score = off ? 0 : lampScore(s, L.from, inView, L.frustum, L.sphere) * (s.slot ? LAMPS.keep : 1);
  const wanted = spots.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, L.slots.length);
  const chosen = new Set(wanted);
  for (const slot of L.slots) slot.target = slot.spot && chosen.has(slot.spot) ? 1 : 0;
  // the first frame (and a headless page) lights its lamps at once; later a stand-in fades out
  // before it moves to another lamp (taken over when nearly dark)
  const instant = HEADLESS || L.at === null || off;
  for (const s of wanted) {
    if (s.slot) continue;
    const free = L.slots
      .filter((x) => !x.spot || (x.target === 0 && (instant || x.w < 0.1)))
      .sort((a, b) => a.w - b.w)[0];
    if (!free) continue; // waits for one to fade out
    if (free.spot) free.spot.slot = null;
    free.spot = s;
    s.slot = free;
    free.w = 0;
    free.target = 1;
  }
  const now = performance.now(), dt = Math.min(0.1, (now - (L.at ?? now)) / 1000);
  L.at = now;
  let fading = false;
  for (const slot of L.slots) {
    if (instant) slot.w = slot.target;
    else if (slot.w < slot.target) slot.w = Math.min(slot.target, slot.w + dt / LAMPS.fadeIn);
    else if (slot.w > slot.target) slot.w = Math.max(slot.target, slot.w - dt / LAMPS.fadeOut);
    if (slot.w !== slot.target) fading = true;
    else if (slot.w === 0 && slot.spot) { slot.spot.slot = null; slot.spot = null; }
    setStandIn(slot.light, slot.spot, slot.w);
  }
  if (fading) {
    state.needsRender = true; // keep drawing until the lamps have settled
    state.accumulate?.reset();
  }
}

/**
 * A room probe's capture: the stand-ins at full strength on the lamps that light `room` most, seen
 * from `at` (its own and those of the rooms open to it). The next frame puts them back.
 */
function aimLamps(room, at, scale = state.lampScale ?? 1) {
  const inView = roomsInView(room);
  showStandIns(true);
  for (const L of lampPools()) {
    const best = lampSpots(L)
      .map((s) => ({ s, v: lampScore(s, at, inView, null, L.sphere) }))
      .filter(({ v }) => v > 0)
      .sort((a, b) => b.v - a.v);
    L.slots.forEach((slot, i) => setStandIn(slot.light, best[i]?.s, 1, scale));
  }
}

// ---- indoors (#41): a room lit by its own light, not by the outdoor sky ----
//
// Outdoors the presentation look lights everything with the sky (its environment map) and a faint
// hemisphere: fine for façades, but inside it reaches every wall of every room, uncovered, and the
// rooms come out flat and washed out. With the camera in a room of a floor plan, the room is lit by
// what surrounds that room: a cube camera at its centre sees the sun patches, the lamps and the sky
// through its windows (a second capture adds one bounce off its walls), and that becomes the
// environment, so light falls off away from the windows and a mirror shows the room. The hemisphere
// goes, the occlusion tightens to corners and contact, the lamps (a daytime photo) are dimmed.
// Everything comes back when the camera leaves.
// exposure: a photographer opens up indoors (the windows blow out, as in any interior photo);
// bounces: white walls pass the light on several times, what fills a ceiling no window sees
// fill: the daylight the windows let in, bounced round the room and off the floor, that a probe at
// the room's centre undercounts (a ceiling sees only the floor): an even, near-white hemisphere
// exposure: a correction on the metered one; meter: the luminance (as light) that gets the outdoor
// exposure. A storey is exposed as a whole, for its brighter rooms (a photographer sets the
// exposure once for the flat, for the rooms the light comes into, not per room: exposed for the
// average, a sunlit bedroom washes out); local: the share of a room's own difference from that
// the exposure follows (an eye adapts a little: a dark bathroom stays a little darker than the
// living room). Within 0.4x..3x. meter was 0.29 up to v8, calibrated on probes lit by whichever
// lamps the camera stood nearest (other storeys' through the slabs included, at the outdoor strength);
// each room's own lamps at the indoor strength need 0.5 for the same picture.
// doorway: metres from a room within which the camera keeps that room's light; blend: metres each
// side of a door over which the light of the two rooms mixes (walking through, the light changes
// with each step, not at the threshold); adapt: seconds the exposure takes to follow a jump (from
// outdoors, to another storey): an eye, not a cut
const INDOOR = { doorway: 0.4, blend: 0.7, adapt: 1.2, local: 0.33, probe: 1, lamps: 0.35, probeLamps: 1, wb: 0.5, aoThickness: 0.3, aoRadius: 0.35, aoBlend: 1.0, probeSize: 128, bounces: 3, exposure: 1, meter: 0.5, sky: 6 / 7,
  fill: { sky: "#fbfaf7", ground: "#e9e4dc", intensity: 0.45 } };
// aoThickness: metres in front of a point within which something occludes it (the ambient
// occlusion's thickness; 1 outdoors): at 1, a door leaf 0.6 m from the camera drew a large bright arc
// over the room behind it (the WC of TestVillaGille's App. 1, seen from its doorway)
// sky: the share of the outdoor sky fill that lights the rooms
// probeLamps: the lamps' share in the room captures (their bounced light); wb: the share of a room's
// colour cast its white balance takes out (#58; 0: none, 1: grey; 0.5 matched the reference tour's
// neutral whites, median saturation 0.15 -> 0.08 on TestVillaGille, the brightness unchanged)
// calibration by eye, like the p_* knobs: ?in_meter=0.5&in_expo=1 (a correction on the metered exposure)&in_local=0.33&in_blend=0.7&in_adapt=1.2&in_fill=0.45&in_lamps=0.35&in_ao=0.35&in_bounces=3&in_probe=0 (no room capture)&in_probe_lamps=1&in_wb=0.5&in_ao_thickness=0.3
for (const [key, set] of [["in_expo", (v) => (INDOOR.exposure = v)], ["in_fill", (v) => (INDOOR.fill.intensity = v)],
  ["in_local", (v) => (INDOOR.local = v)], ["in_blend", (v) => (INDOOR.blend = Math.max(0.05, v))], ["in_adapt", (v) => (INDOOR.adapt = Math.max(0.01, v))],
  ["in_lamps", (v) => (INDOOR.lamps = v)], ["in_probe_lamps", (v) => (INDOOR.probeLamps = v)], ["in_wb", (v) => (INDOOR.wb = Math.max(0, Math.min(1, v)))], ["in_ao_thickness", (v) => (INDOOR.aoThickness = Math.max(0.01, v))], ["in_ao", (v) => (INDOOR.aoRadius = v)], ["in_bounces", (v) => (INDOOR.bounces = Math.max(1, Math.round(v)))], ["in_probe", (v) => (INDOOR.probe = v)], ["in_meter", (v) => (INDOOR.meter = v)]]) {
  const v = Number(params.get(key));
  if (params.get(key) !== null && Number.isFinite(v)) set(v);
}

function insidePolygon([x, z], poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** The room of a floor plan the camera stands in (at head height above its floor), or null. */
function cameraRoom(camera) {
  const p = camera.position;
  const storey = sceneRooms().filter((r) => p.y > r.y && p.y < r.y + 3.2);
  const inside = storey.find((r) => insidePolygon([p.x, p.z], r.polygon));
  if (inside) return inside;
  // in a doorway (the thickness of a wall belongs to no room): the room one comes from, or the
  // nearest one, keeps its light; only well away from every room is it outdoors
  const near = storey
    .map((r) => ({ r, d: distanceToPolygon([p.x, p.z], r.polygon) }))
    .filter(({ d }) => d < INDOOR.doorway)
    .sort((a, b) => a.d - b.d);
  const current = state.indoor && near.find(({ r }) => `${r.name}@${r.y}` === state.indoor.key);
  return (current ?? near[0])?.r ?? null;
}

function distanceToPolygon([x, z], poly) {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[(i + 1) % poly.length];
    const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2));
    best = Math.min(best, Math.hypot(x - (ax + t * dx), z - (az + t * dz)));
  }
  return best;
}

/** The light of a room as an environment map: cube captures from its centre, the first lit directly, each next one by the previous (a bounce more). */
function roomProbe(room) {
  const t0 = performance.now();
  const steps = probeSteps(room);
  let step = steps.next();
  while (!step.done) step = steps.next();
  // a one-off cost, not the frame rate: the slow-frame check leaves it out (a capture inside the
  // first frames after opening a project must not switch the effects off for the whole visit)
  state.probeMs = (state.probeMs ?? 0) + (performance.now() - t0);
  return step.value;
}

/**
 * roomProbe in steps (#148): each bounce, then the metering, is one step, and between two the scene is as it
 * was (the walk is prepared while the camera rests outdoors, a slice at a time). `fine`: each face of a
 * bounce or of the metering one step, and the metering's pixels read back without stalling the page (the
 * background's steps). Each step draws the room as it is lit indoors (inCapture). The first bounce sees a
 * black environment rather than none, and a fog that hazes nothing rather than none: the same pixels, drawn
 * with the walk's own programs (one set to compile).
 */
function* probeSteps(room, { fine = false } = {}) {
  const { renderer, scene } = state;
  const kit = probeKit();
  const [cx, cz] = innerPoint(room.polygon);
  const target = new THREE.WebGLCubeRenderTarget(INDOOR.probeSize, { type: THREE.HalfFloatType });
  const cube = readyCube(new THREE.CubeCamera(0.05, CAMERA_FAR, target), cx, room.y + 1.4, cz);
  let env = null, kept = false;
  try {
    syncShadows();
    if (renderer.shadowMap.needsUpdate) {
      // a shadow map that is due is drawn now, with the whole scene (the neighbours shade the house),
      // not by the first capture below, which hides the surroundings
      const tiny = new THREE.WebGLRenderTarget(1, 1), prev = renderer.getRenderTarget();
      renderer.setRenderTarget(tiny);
      renderer.render(scene, state.camera);
      renderer.setRenderTarget(prev);
      tiny.dispose();
    }
    for (let i = 0; i < INDOOR.bounces; i++) {
      // the bounces carry the sun, the sky and the lamps; the fill is left out (bounced three times it
      // would multiply itself) and comes back for the metering, as in the final frame
      const filter = () => {
        kit.finite.update(renderer, target);
        const next = kit.pmrem.fromCubemap(kit.finite.target.texture).texture;
        env?.dispose();
        env = next;
      };
      if (fine) {
        const lit = env ?? kit.black;
        for (let face = 0; face < 6; face++) {
          inCapture(room, cube.position, lit, false, () => drawFace(cube, face));
          yield "bounce";
        }
        filter();
      } else {
        inCapture(room, cube.position, env ?? kit.black, false, () => {
          cube.update(renderer, scene);
          filter();
        });
      }
      yield "bounce";
    }
    let metered = fine ? yield* meterSteps(room, cube.position, env) : inCapture(room, cube.position, env, true, () => meterRoom(cube.position));
    if (metered.bad) {
      // A lamp set into a surface overflows the half-float capture (Inf), and PMREM turns that into
      // NaN: the room would draw black, and through the storey's mean every room of its floor (#114).
      console.warn(`housekit: the light probe of ${room.name} is not finite; the room is lit without it`);
      env.dispose();
      env = null;
      // what roomLightAt draws such a room with
      metered = inCapture(room, cube.position, captureSky().env ?? null, true, () => meterRoom(cube.position));
    }
    // the room's box and where it was captured from: glossy surfaces project their reflections on it (#59)
    const xs = room.polygon.map((q) => q[0]), zs = room.polygon.map((q) => q[1]);
    const box = { min: new THREE.Vector3(Math.min(...xs), room.y, Math.min(...zs)),
      max: new THREE.Vector3(Math.max(...xs), room.y + (room.height ?? 2.6), Math.max(...zs)), at: cube.position.clone() };
    kept = true;
    return { env, luminance: metered.luminance, balance: metered.balance, box: env ? box : null };
  } finally {
    target.dispose();
    if (!kept) env?.dispose();
  }
}

/**
 * What every capture shares (#148): one PMREM generator and one copy target (a generator made and dropped per
 * room compiled its programs again for each), and the black environment of a probe's size.
 */
function probeKit() {
  if (state.probeKit) return state.probeKit;
  const { renderer } = state;
  const { pmrem, finite } = probeTools();
  const dark = new THREE.WebGLCubeRenderTarget(INDOOR.probeSize, { type: THREE.HalfFloatType });
  const colour = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha(), previous = renderer.getRenderTarget();
  renderer.setClearColor(0x000000, 1);
  dark.clear(renderer);
  renderer.setClearColor(colour, alpha);
  renderer.setRenderTarget(previous);
  const black = pmrem.fromCubemap(dark.texture).texture;
  dark.dispose();
  return (state.probeKit = { pmrem, finite, black });
}

function probeTools() {
  return (state.probeTools ??= { pmrem: new THREE.PMREMGenerator(state.renderer), finite: finiteCube(INDOOR.probeSize) });
}

/**
 * The programs of the captures' own passes (PMREM's cube copy, blur and GGX filter, the finite copy, the
 * doorways' blend, the sky) compiled ahead (#148), each one at its first draw otherwise, which the page would
 * wait for. A step per program, the next one in the background once it is linked. three r181's
 * PMREMGenerator makes its filters' materials with its targets (_allocateTargets).
 */
function* compileProbeSteps() {
  const { renderer, scene, camera } = state;
  const { pmrem, finite } = probeTools();
  const p = state.prep, made = [];
  const compile = (fn) => {
    const before = renderer.info.programs.length, previous = renderer.getRenderTarget();
    clipState(0);
    renderer.setRenderTarget(prepDraw().target); // linear, not tone mapped: as into their targets
    try {
      fn();
    } finally {
      renderer.setRenderTarget(previous);
    }
    made.push(programsMade(before));
    return p.rush ? "probe kit" : { wait: made.at(-1), step: "probe kit" };
  };
  yield compile(() => pmrem.compileCubemapShader());
  const materials = [finite.material, blendMaterial()];
  if (pmrem._setSize && pmrem._allocateTargets) {
    pmrem._setSize(INDOOR.probeSize);
    pmrem._allocateTargets().dispose();
    materials.push(pmrem._blurMaterial, pmrem._ggxMaterial);
  }
  const mesh = new THREE.Mesh(new THREE.BufferGeometry());
  for (const m of materials.filter(Boolean)) {
    mesh.material = m;
    yield compile(() => renderer.compile(mesh, prepDraw().camera));
  }
  const sky = captureSky().env;
  // the sky as a capture draws it: with the scene's lights and fog (they are in every program's key)
  if (sky?.mapping === THREE.CubeUVReflectionMapping) yield compile(() => withIndoorVariant(() => renderer.compile(skyBox(sky), camera, scene)));
  yield { wait: () => made.every((ready) => ready()), step: "probe kit" };
}

/**
 * The clipping state the next renderer.compile makes its programs with: `n` planes (a draw sets it from the
 * renderer's planes and the material's own; compile takes it as the last draw left it).
 */
function clipState(n) {
  const { renderer } = state;
  const d = prepDraw();
  const saved = { target: renderer.getRenderTarget(), planes: renderer.clippingPlanes, shadows: renderer.shadowMap.needsUpdate };
  renderer.shadowMap.needsUpdate = false;
  renderer.clippingPlanes = Array.from({ length: n }, () => (d.plane ??= new THREE.Plane(new THREE.Vector3(0, -1, 0), 0)));
  renderer.setRenderTarget(d.target);
  try {
    renderer.render((d.empty ??= new THREE.Scene()), d.camera);
  } finally {
    renderer.clippingPlanes = saved.planes;
    renderer.setRenderTarget(saved.target);
    renderer.shadowMap.needsUpdate = saved.shadows;
  }
}

/** How many clipping planes an object's material is drawn with (its own: the builder's ground cut to the site). */
function clipsOf(o) {
  const m = Array.isArray(o.material) ? o.material[0] : o.material;
  const own = state.renderer.localClippingEnabled && !m?.clipIntersection ? m?.clippingPlanes?.length ?? 0 : 0;
  return own + state.renderer.clippingPlanes.length;
}

/** Whether the programs made since there were `before` are ready (asked once the browser has translated them). */
function programsMade(before) {
  const made = state.renderer.info.programs.slice(before), fence = gpuFence();
  return () => fence() && made.every((q) => !q.program || q.isReady());
}

/**
 * The box a capture draws its sky with (the outdoor environment as background), as three r181 makes it
 * (WebGLBackground): its program is the one the captures use, compiled ahead.
 */
function skyBox(env) {
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.ShaderMaterial({
    name: "BackgroundCubeMaterial", uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.backgroundCube.uniforms),
    vertexShader: THREE.ShaderLib.backgroundCube.vertexShader, fragmentShader: THREE.ShaderLib.backgroundCube.fragmentShader,
    side: THREE.BackSide, depthTest: false, depthWrite: false, fog: false, allowOverride: false }));
  box.geometry.deleteAttribute("normal");
  box.geometry.deleteAttribute("uv");
  box.material.uniforms.envMap.value = env;
  Object.defineProperty(box.material, "envMap", { get() { return this.uniforms.envMap.value; } });
  return box;
}

/**
 * The programs of the walk's top-down renders (its grid, at the click and on each storey) compiled ahead:
 * walk.js's materials, with the one clipping plane they are drawn with (the clipping state is set by a
 * render, not by compile), for plain meshes and for each kind of instanced one in the scene (logs, books).
 */
function compileWalkPrograms() {
  const { renderer } = state;
  const materials = state.walkModule.topViewMaterials?.() ?? [];
  const before = renderer.info.programs.length;
  const d = prepDraw(), previous = renderer.getRenderTarget();
  const kinds = new Map([["", () => new THREE.Mesh(new THREE.BufferGeometry())]]);
  state.scene.traverse((o) => {
    if (!o.isInstancedMesh) return;
    const colour = Boolean(o.instanceColor);
    kinds.set(colour ? "ic" : "i", () => {
      const mesh = new THREE.InstancedMesh(new THREE.BufferGeometry(), undefined, 1);
      if (colour) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3), 3);
      return mesh;
    });
  });
  clipState(1);
  renderer.setRenderTarget(d.target);
  try {
    for (const make of kinds.values()) {
      const mesh = make();
      for (const m of materials) {
        mesh.material = m;
        renderer.compile(mesh, d.camera);
      }
    }
  } finally {
    renderer.setRenderTarget(previous);
  }
  return programsMade(before);
}

/** The plain material the merge's uploads draw with (drawOnly's override), compiled for each kind of merged mesh. */
function compileOverride(objects) {
  const { renderer, scene } = state;
  const d = prepDraw(), before = renderer.info.programs.length, previous = renderer.getRenderTarget();
  const kinds = new Map();
  for (const o of objects) kinds.set(repKind(o), new THREE.Mesh(o.geometry, d.material));
  const holder = { objects: [...kinds.values()], traverse(fn) { for (const o of this.objects) fn(o); }, traverseVisible() {} };
  d.camera.layers.set(PREP_LAYER); // as drawOnly's override draws: without the scene's lights
  clipState(0);
  renderer.setRenderTarget(d.target);
  try {
    renderer.compile(holder, d.camera, scene);
  } finally {
    renderer.setRenderTarget(previous);
  }
  return programsMade(before);
}

/**
 * The scene as a room's capture sees it while `fn` runs, then as it was: the room's own light (the fill,
 * here only when `metering`; its lamps at INDOOR.lamps, the stand-ins on the lamps that light it most seen
 * from `at`), lit by `env`. The photographed sky's dome, the real surroundings, the clear colour and the fog
 * are drawn in colours pre-compensated for the tone mapping (right on screen, many times too bright as
 * light): in the capture the windows see the sky light that lights the façades instead, the outdoor
 * environment map, and nothing hazes. The rooms the capture cannot see (all but this one and those its doors
 * open onto) are hidden: they cost nothing.
 */
function inCapture(room, at, env, metering, fn) {
  const { scene, hemi } = state;
  const sky = captureSky();
  const hide = [state.presentation?.dome, state.context?.group, ...hiddenAround(room)].filter((o) => o?.visible);
  const shown = lampPools()[0]?.slots[0]?.light.visible ?? null;
  const few = !state.lamps || !state.spotLamps;
  const saved = {
    scene: { environment: scene.environment, environmentIntensity: scene.environmentIntensity, background: scene.background,
      backgroundIntensity: scene.backgroundIntensity, fog: scene.fog },
    lampScale: state.lampScale ?? 1, box: ENV_BOX.on.value, programs: Boolean(state.indoorPrograms),
    hemi: hemi && [hemi.color.clone(), hemi.groundColor.clone(), hemi.intensity],
  };
  for (const o of hide) o.visible = false;
  Object.assign(scene, { environment: env, environmentIntensity: 1, background: sky.env ?? null, backgroundIntensity: sky.envIntensity ?? 1, fog: captureFog() });
  ENV_BOX.on.value = 0;
  setIndoorPrograms(true);
  if (hemi) {
    hemi.color.set(INDOOR.fill.sky);
    hemi.groundColor.set(INDOOR.fill.ground);
    hemi.intensity = metering ? INDOOR.fill.intensity : 0;
  }
  // its own lamps, not those the camera stood nearest at the last frame; at probeLamps of their
  // strength: bounced three times their warm light tinted the whole room (#58), while their direct
  // light (the pool under a lamp) stays as it is in the frame
  aimLamps(room, at, INDOOR.lamps * INDOOR.probeLamps);
  // the scene's own lights at their indoor strength, as walking in set them (with few lamps, all of them)
  const own = few && !metering ? INDOOR.lamps * INDOOR.probeLamps : INDOOR.lamps;
  if (saved.lampScale !== own) setLampScale(own);
  try {
    return fn();
  } finally {
    for (const o of hide) o.visible = true;
    Object.assign(scene, saved.scene);
    ENV_BOX.on.value = saved.box;
    setIndoorPrograms(saved.programs);
    if (hemi) {
      hemi.color.copy(saved.hemi[0]);
      hemi.groundColor.copy(saved.hemi[1]);
      hemi.intensity = saved.hemi[2];
    }
    if (saved.lampScale !== own) setLampScale(saved.lampScale);
    if (shown !== null) showStandIns(shown);
  }
}

/** The sky a capture's windows see: the outdoor environment (from indoors, the one the walk left outside). */
function captureSky() {
  const { scene } = state;
  const { env, envIntensity } = state.indoor && state.outdoor ? state.outdoor : { env: scene.environment, envIntensity: scene.environmentIntensity };
  return { env, envIntensity: envIntensity * INDOOR.sky };
}

/** A fog of the frame's kind that hazes nothing: a capture draws with the frame's programs (#148). */
function captureFog() {
  const fog = state.scene.fog;
  if (!fog) return null;
  state.clearFog ??= { exp2: new THREE.FogExp2(0x000000, 0), linear: new THREE.Fog(0x000000, 1e9, 2e9) };
  return fog.isFogExp2 ? state.clearFog.exp2 : state.clearFog.linear;
}

/**
 * Copies of cube captures with every texel finite. A lamp set into a surface overflows a half-float
 * capture to Inf, and PMREM's filtering turns Inf into NaN, which then shades the whole room (#114).
 */
function finiteCube(size) {
  const target = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType });
  const camera = new THREE.CubeCamera(0.1, 10, target);
  const box = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), new THREE.ShaderMaterial({
    uniforms: { tCube: { value: null } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform samplerCube tCube;
      varying vec3 vDir;
      void main() {
        vec3 c = min(textureCube(tCube, vDir).rgb, vec3(60000.0));
        gl_FragColor = vec4(any(isnan(c)) ? vec3(0.0) : max(c, vec3(0.0)), 1.0);
      }`,
    side: THREE.BackSide, depthTest: false, depthWrite: false, toneMapped: false,
  }));
  const scene = new THREE.Scene();
  scene.add(box);
  return {
    target,
    material: box.material,
    update(renderer, source) {
      box.material.uniforms.tCube.value = source.texture;
      camera.update(renderer, scene);
    },
    dispose() { target.dispose(); box.geometry.dispose(); box.material.dispose(); },
  };
}

/**
 * The median luminance (linear, as light) seen from `position`: a small float cube capture, read
 * back. The median is the room's walls, floor and ceiling: a photographer exposes for them and lets
 * the windows blow out, where a mean would be pulled up by a sunlit balcony seen through the glass.
 */
function meterRoom(position) {
  const { renderer, scene } = state;
  const target = new THREE.WebGLCubeRenderTarget(METER_SIZE, { type: THREE.FloatType });
  const cube = new THREE.CubeCamera(0.05, CAMERA_FAR, target);
  cube.position.copy(position);
  scene.add(cube);
  cube.update(renderer, scene);
  scene.remove(cube);
  const faces = Array.from({ length: 6 }, (_, face) => {
    const px = new Float32Array(METER_SIZE * METER_SIZE * 4);
    renderer.readRenderTargetPixels(target, 0, 0, METER_SIZE, METER_SIZE, px, face);
    return px;
  });
  target.dispose();
  return meterPixels(faces);
}

const METER_SIZE = 16;

/**
 * meterRoom in steps (the background's): a face drawn per step, the pixels read once the GPU has drawn them
 * (a read waits for all the GPU has queued: the captures' faces).
 */
function* meterSteps(room, at, env) {
  const { renderer } = state;
  const target = new THREE.WebGLCubeRenderTarget(METER_SIZE, { type: THREE.FloatType });
  const cube = readyCube(new THREE.CubeCamera(0.05, CAMERA_FAR, target), at.x, at.y, at.z);
  try {
    for (let face = 0; face < 6; face++) {
      inCapture(room, at, env, true, () => drawFace(cube, face));
      yield "meter";
    }
    yield { wait: gpuFence(), step: "meter" };
    return meterPixels(Array.from({ length: 6 }, (_, face) => {
      const px = new Float32Array(METER_SIZE * METER_SIZE * 4);
      renderer.readRenderTargetPixels(target, 0, 0, METER_SIZE, METER_SIZE, px, face);
      return px;
    }));
  } finally {
    target.dispose();
  }
}

/** A cube camera at (x, y, z), its six cameras turned for this renderer: ready to draw a face at a time. */
function readyCube(cube, x, y, z) {
  cube.position.set(x, y, z);
  cube.coordinateSystem = state.renderer.coordinateSystem;
  cube.updateCoordinateSystem();
  cube.updateMatrixWorld(true);
  return cube;
}

/** One face of `cube` drawn, as CubeCamera.update draws it (its target's mipmaps made with the last face). */
function drawFace(cube, face) {
  const { renderer, scene } = state;
  const texture = cube.renderTarget.texture, mipmaps = texture.generateMipmaps, previous = renderer.getRenderTarget();
  if (face < 5) texture.generateMipmaps = false;
  renderer.setRenderTarget(cube.renderTarget, face);
  try {
    renderer.render(scene, cube.children[face]);
  } finally {
    texture.generateMipmaps = mipmaps;
    renderer.setRenderTarget(previous);
  }
  if (face === 5) texture.needsPMREMUpdate = true;
}

/** The metering's result from the six faces' pixels: the median luminance, the colour balance. */
function meterPixels(faces) {
  const all = [];
  let bad = 0;
  for (const px of faces) {
    for (let i = 0; i < px.length; i += 4) {
      const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      if (Number.isFinite(l)) all.push([l, px[i], px[i + 1], px[i + 2]]);
      else bad++;
    }
  }
  if (!all.length) return { luminance: 0, balance: NEUTRAL.clone(), bad };
  all.sort((a, b) => a[0] - b[0]);
  // the room's colour cast (#58): the mean colour of its middle tones (walls, floor, furniture; not
  // the windows or the lamps), and the gains that take a share (INDOOR.wb) of it out, as a camera's
  // white balance does, at the same luminance
  const mid = all.slice(Math.floor(all.length * 0.2), Math.ceil(all.length * 0.8));
  const mean = [1, 2, 3].map((c) => mid.reduce((sum, p) => sum + p[c], 0) / Math.max(1, mid.length));
  const grey = 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2];
  let gain = mean.map((m) => Math.pow(grey / Math.max(m, 1e-6), INDOOR.wb));
  const norm = 0.2126 * gain[0] + 0.7152 * gain[1] + 0.0722 * gain[2];
  gain = gain.map((g) => Math.min(1.4, Math.max(0.7, g / norm)));
  return { luminance: all[all.length >> 1][0], balance: new THREE.Vector3(...gain), bad };
}

function setLampScale(k) {
  state.lampScale = k;
  state.houseGroup?.traverse((o) => {
    if (!(o.isPointLight || o.isSpotLight) || o.name === "lamp-stand-in") return;
    o.userData.baseIntensity ??= o.intensity;
    o.intensity = o.userData.baseIntensity * k;
  });
}

/**
 * The sky's dome, the clear colour, the fog and the far landscape are drawn pre-compensated for
 * the tone mapping at one exposure: when the exposure opens up indoors they follow, so the view
 * through the windows keeps its colours instead of washing out.
 */
function setSkyExposure(exposure) {
  const dome = state.presentation?.dome;
  if (!dome) return;
  const display = dome.material.uniforms.uHorizon.value;
  dome.material.uniforms.uExposure.value = exposure;
  const haze = inverseACES(display, exposure);
  if (state.scene.background?.isColor) state.scene.background.copy(haze);
  if (state.scene.fog) state.scene.fog.color.copy(haze);
  state.context?.setHaze?.(display, PRESENTATION_LOOK.farHaze, exposure);
}

/** With the camera in no room: the outdoor exposure, but the rooms' own over an opened storey (the dollhouse). */
function exposureOutside() {
  return state.dollhouse ? INDOOR.exposure : state.outdoor?.exposure ?? PRESENTATION_LOOK.exposure;
}

/** The exposure to reach: at once in a headless render (one frame per view), gliding otherwise. */
function setExposureTarget(exposure) {
  state.exposureTarget = exposure;
  if (HEADLESS || state.exposureAt === undefined) applyExposure(exposure);
}

function applyExposure(exposure) {
  state.renderer.toneMappingExposure = exposure;
  setSkyExposure(exposure);
}

/** Each frame: the white balance (#58) one step closer to the room's, at the exposure's pace. */
function adaptBalance(k) {
  const b = state.balancePass?.uniforms.gain.value, t = state.balanceTarget;
  if (!b || !t || b.distanceTo(t) < 1e-3) { if (b && t) b.copy(t); return; }
  b.lerp(t, k);
  state.needsRender = true;
}

/** Each frame: the exposure one step closer to its target (in log space, so up and down feel alike). */
function adaptExposure() {
  const now = performance.now();
  const last = state.exposureAt ?? now;
  state.exposureAt = now;
  const target = state.exposureTarget;
  const cur = state.renderer.toneMappingExposure;
  if (target === undefined || Math.abs(Math.log(cur / target)) < 0.01) {
    if (target !== undefined && cur !== target) applyExposure(target);
    return;
  }
  const k = 1 - Math.exp(-Math.max(0, now - last) / 1000 / INDOOR.adapt);
  adaptBalance(k);
  applyExposure(Math.exp(Math.log(cur) + (Math.log(target) - Math.log(cur)) * k));
  state.needsRender = true; // keep drawing until it has settled
}

/** Before a frame of the presentation look: the indoor light of the room the camera is in. */
function updateIndoorLight() {
  if (!PRESENTATION || !state.scene) return;
  const room = cameraRoom(state.camera);
  const key = room ? `${room.name}@${room.y}` : null;
  if (key !== (state.indoor?.key ?? null)) enterIndoorLight(room, key);
  if (room && INDOOR.probe) roomLightAt(room);
}

/** Into a room (or out of the house): the light that is the same in every room of the house. */
function enterIndoorLight(room, key) {
  const { scene, hemi, gtao } = state;
  if (!state.outdoor) {
    state.outdoor = { env: scene.environment, envIntensity: scene.environmentIntensity, hemi: hemi?.intensity ?? 0,
      hemiSky: hemi?.color.clone(), hemiGround: hemi?.groundColor.clone(),
      exposure: state.renderer.toneMappingExposure,
      aoRadius: gtao?.gtaoMaterial?.uniforms?.radius?.value ?? 0.6, aoBlend: gtao?.blendIntensity ?? 0.8 };
  }
  const out = state.outdoor;
  state.indoor = room ? { key, name: room.name } : null;
  setIndoorPrograms(Boolean(room));
  if (room) {
    // the room's own light (fill, dimmed lamps) is on before the capture: what a mirror or a
    // chrome tap then reflects is the room as it is lit, not its unlit ceiling
    if (hemi) {
      hemi.color.set(INDOOR.fill.sky);
      hemi.groundColor.set(INDOOR.fill.ground);
      hemi.intensity = INDOOR.fill.intensity;
    }
    setLampScale(INDOOR.lamps);
    if (INDOOR.probe) {
      captureStorey(room.y);
      scene.environmentIntensity = 1;
      state.indoor.luminance = state.probes.get(key)?.luminance;
    } else {
      setExposureTarget(INDOOR.exposure);
    }
    setOcclusion(INDOOR.aoRadius, INDOOR.aoThickness, INDOOR.aoBlend);
  } else {
    scene.environment = out.env;
    scene.environmentIntensity = out.envIntensity;
    if (hemi) {
      hemi.intensity = out.hemi;
      if (out.hemiSky) hemi.color.copy(out.hemiSky);
      if (out.hemiGround) hemi.groundColor.copy(out.hemiGround);
    }
    setExposureTarget(exposureOutside());
    state.balanceTarget?.copy(NEUTRAL);
    setEnvBox(null);
    setLampScale(1);
    setOcclusion(out.aoRadius, 1, out.aoBlend);
  }
  state.accumulate?.reset();
  // the next frames recompile the materials for the new light (a second on a laptop GPU): not a
  // sign that the effects are too heavy for this machine
  state.frameCheckSkip = 3;
}

/** The ambient occlusion of every chain (the moving camera's too): its reach, thickness and strength. */
function setOcclusion(radius, thickness, blend) {
  for (const chain of [state.chains?.full, state.chains?.low]) {
    if (!chain) continue;
    chain.gtao.updateGtaoMaterial({ radius, thickness });
    chain.gtao.blendIntensity = blend;
  }
}

/**
 * Every room of a storey captured (roomProbe) the first time the camera is on it, and the luminance
 * the storey is exposed for: the geometric mean of its brighter half of rooms.
 */
function captureStorey(y) {
  state.probes ??= new Map();
  state.storeyLight ??= new Map();
  if (state.storeyLight.has(y)) return;
  for (const r of sceneRooms().filter((r) => r.y === y)) {
    const key = `${r.name}@${r.y}`;
    if (!state.probes.has(key)) {
      if (!state.probes.size) state.probesKey = lightKey();
      state.probes.set(key, roomProbe(r));
      logWalk(`capture ${r.name}`);
    }
  }
  settleStorey(y);
}

/** The luminance storey `y` is exposed for, once its rooms are captured. */
function settleStorey(y) {
  const logs = sceneRooms().filter((r) => r.y === y).map((r) => Math.log(Math.max(state.probes.get(`${r.name}@${r.y}`).luminance, 1e-4)));
  const bright = logs.sort((a, b) => b - a).slice(0, Math.ceil(logs.length / 2));
  state.storeyLight.set(y, bright.length ? Math.exp(bright.reduce((a, b) => a + b) / bright.length) : null);
}

/** A room's exposure: its storey's, moved a share (INDOOR.local) of the way to what the room alone would meter. */
function roomExposure(room) {
  const base = INDOOR.exposure;
  const own = state.probes.get(`${room.name}@${room.y}`)?.luminance;
  const storey = state.storeyLight.get(room.y);
  if (!own || !storey) return base;
  const metered = (INDOOR.meter / storey) * Math.pow(storey / Math.max(own, 1e-4), INDOOR.local);
  return base * Math.min(3, Math.max(0.4, metered));
}

/**
 * Each frame indoors: the room's environment and exposure; within INDOOR.blend of a door, the two
 * rooms' mixed by where the camera stands across it, so the light changes step by step.
 */
function roomLightAt(room) {
  const p = state.camera.position;
  const key = `${room.name}@${room.y}`;
  let door = null;
  for (const d of storeyDoorways(room.y)) {
    if (d.plus.key !== key && d.minus.key !== key) continue;
    const dx = p.x - d.c[0], dz = p.z - d.c[1];
    const along = dx * d.u[0] + dz * d.u[1], across = dx * d.n[0] + dz * d.n[1];
    if (Math.abs(along) > d.half + 0.15 || Math.abs(across) >= INDOOR.blend) continue;
    if (!door || Math.abs(across) < Math.abs(door.across)) door = { ...d, across };
  }
  const probe = (r) => state.probes.get(r.key ?? `${r.name}@${r.y}`);
  let env, exposure, balance;
  if (door && probe(door.plus) && probe(door.minus)) {
    const w = THREE.MathUtils.smoothstep(door.across, -INDOOR.blend, INDOOR.blend); // 0: the minus side, 1: the plus side
    const [a, b] = [probe(door.minus).env, probe(door.plus).env];
    // a room whose probe was dropped (#114) is lit by the outdoor environment, which cannot be blended with a probe
    env = a && b ? blendEnv(a, b, w) : (w < 0.5 ? a : b) ?? state.outdoor.env;
    exposure = Math.exp(Math.log(roomExposure(door.minus)) * (1 - w) + Math.log(roomExposure(door.plus)) * w);
    balance = (state.balanceAt ??= new THREE.Vector3()).lerpVectors(probe(door.minus).balance ?? NEUTRAL, probe(door.plus).balance ?? NEUTRAL, w);
    setEnvBox(probe(w < 0.5 ? door.minus : door.plus).box);
    state.indoor.doorway = { from: door.minus.name, to: door.plus.name, w: Math.round(w * 100) / 100 };
  } else {
    env = probe(room)?.env ?? state.outdoor.env;
    exposure = roomExposure(room);
    balance = probe(room)?.balance ?? NEUTRAL;
    setEnvBox(probe(room)?.box);
    state.indoor.doorway = null;
  }
  if (state.scene.environment !== env) state.scene.environment = env;
  if (exposure !== state.exposureTarget) setExposureTarget(exposure);
  state.balanceTarget?.copy(balance);
}

/**
 * Where the light of two rooms of a storey meets: the openings in its partitions, and the passages
 * the floor plan does not list (an open plan, an opening in a wall), each with the rooms on its two
 * sides (across its normal `n`).
 */
function storeyDoorways(y) {
  state.doorways ??= new Map();
  if (state.doorways.has(y)) return state.doorways.get(y);
  const rooms = sceneRooms().filter((r) => r.y === y).map((r) => ({ ...r, key: `${r.name}@${r.y}` }));
  const at = (pt) => rooms.find((r) => insidePolygon(pt, r.polygon));
  const out = [];
  state.houseGroup.traverse((o) => {
    if (o.userData?.kind !== "floorPlan" || o.userData.y !== y) return;
    for (const w of o.userData.partitions) {
      const len = Math.hypot(w.to[0] - w.from[0], w.to[1] - w.from[1]) || 1;
      const u = [(w.to[0] - w.from[0]) / len, (w.to[1] - w.from[1]) / len], n = [-u[1], u[0]];
      for (const op of w.openings) {
        const s = op.offset + op.width / 2, c = [w.from[0] + u[0] * s, w.from[1] + u[1] * s];
        const plus = at([c[0] + n[0] * 0.3, c[1] + n[1] * 0.3]), minus = at([c[0] - n[0] * 0.3, c[1] - n[1] * 0.3]);
        if (plus && minus && plus !== minus) out.push({ c, u, n, half: op.width / 2, plus, minus });
      }
    }
  });
  for (const p of openPassages(rooms, y)) {
    if (!out.some((d) => Math.hypot(d.c[0] - p.c[0], d.c[1] - p.c[1]) < 0.6)) out.push(p);
  }
  state.doorways.set(y, out);
  return out;
}

/**
 * Where two rooms meet with no wall between them at eye height, found from the walls themselves:
 * along each room's edges, every 10 cm, a ray from inside the room to the room beyond. A stretch of
 * at least 0.5 m that is open is a passage, as a doorway (the `minus` side is the room it was found from).
 */
function openPassages(rooms, y) {
  const kinds = new Set(["wall", "perimeter", "partition"]);
  const walls = [];
  state.houseGroup.traverse((o) => {
    if (!o.isMesh) return;
    let kind = null;
    for (let a = o; a && !kind; a = a.parent) kind = a.userData?.kind ?? null;
    if (kinds.has(kind)) walls.push(o);
  });
  const ray = new THREE.Raycaster(), from = new THREE.Vector3(), dir = new THREE.Vector3();
  const eye = y + 1.5, out = [];
  for (const A of rooms) {
    const poly = A.polygon;
    for (let i = 0; i < poly.length; i++) {
      const [ax, az] = poly[i], [bx, bz] = poly[(i + 1) % poly.length];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5) continue;
      const u = [(bx - ax) / len, (bz - az) / len];
      let n = [u[1], -u[0]]; // outwards: away from the room
      if (insidePolygon([ax + u[0] * len / 2 + n[0] * 0.05, az + u[1] * len / 2 + n[1] * 0.05], poly)) n = [-n[0], -n[1]];
      let run = null;
      const close = () => {
        if (run && run.to - run.from >= 0.45) {
          const s = (run.from + run.to) / 2;
          out.push({ c: [ax + u[0] * s + n[0] * run.depth / 2, az + u[1] * s + n[1] * run.depth / 2], u, n,
            half: (run.to - run.from) / 2 + 0.05, plus: run.B, minus: A, passage: true });
        }
        run = null;
      };
      for (let s = 0.05; s < len - 0.04; s += 0.1) {
        const e = [ax + u[0] * s, az + u[1] * s];
        // the room beyond (across a wall up to 0.45 m thick), and nothing solid on the way to it
        let B = null, depth = 0;
        for (let d = 0.02; d <= 0.47 && !B; d += 0.05) {
          B = rooms.find((r) => r !== A && insidePolygon([e[0] + n[0] * d, e[1] + n[1] * d], r.polygon)) ?? null;
          depth = d;
        }
        let open = false;
        if (B) {
          ray.set(from.set(e[0] - n[0] * 0.15, eye, e[1] - n[1] * 0.15), dir.set(n[0], 0, n[1]));
          ray.far = 0.15 + depth + 0.05;
          open = ray.intersectObjects(walls, false).length === 0;
        }
        if (open && run?.B === B) run.to = s;
        else {
          close();
          if (open) run = { B, from: s, to: s, depth };
        }
      }
      close();
    }
  }
  return out;
}

/** Two rooms' environments (PMREM textures of one size) mixed into one, `w` of the second. */
function blendEnv(a, b, w) {
  if (w <= 0.002) return a;
  if (w >= 0.998) return b;
  const { width, height } = a.image;
  let bl = state.envBlend;
  if (!bl || bl.target.width !== width || bl.target.height !== height) {
    bl?.target.dispose();
    const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, format: THREE.RGBAFormat,
      colorSpace: THREE.LinearSRGBColorSpace, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false });
    target.texture.mapping = THREE.CubeUVReflectionMapping;
    const quad = bl?.quad ?? new FullScreenQuad(blendMaterial());
    bl = state.envBlend = { target, quad, a: null, b: null, w: -1 };
  }
  if (bl.a !== a || bl.b !== b || Math.abs(bl.w - w) > 0.002) {
    const u = bl.quad.material.uniforms;
    u.tA.value = a; u.tB.value = b; u.w.value = w;
    const previous = state.renderer.getRenderTarget();
    state.renderer.setRenderTarget(bl.target);
    bl.quad.render(state.renderer);
    state.renderer.setRenderTarget(previous);
    Object.assign(bl, { a, b, w });
  }
  return bl.target.texture;
}

function blendMaterial() {
  return (state.blendMaterial ??= new THREE.ShaderMaterial({
    uniforms: { tA: { value: null }, tB: { value: null }, w: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D tA;
      uniform sampler2D tB;
      uniform float w;
      varying vec2 vUv;
      void main() { gl_FragColor = mix(texture2D(tA, vUv), texture2D(tB, vUv), w); }`,
    depthTest: false,
    depthWrite: false,
  }));
}

/** A point well inside a polygon: its centroid, or where an L-shaped room's falls outside it, the grid point farthest from its walls. */
function innerPoint(poly) {
  let cx = 0, cz = 0;
  for (const [x, z] of poly) { cx += x / poly.length; cz += z / poly.length; }
  if (insidePolygon([cx, cz], poly)) return [cx, cz];
  const xs = poly.map((q) => q[0]), zs = poly.map((q) => q[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  let best = [cx, cz], far = -1;
  for (let i = 1; i < 16; i++) {
    for (let j = 1; j < 16; j++) {
      const q = [x0 + ((x1 - x0) * i) / 16, z0 + ((z1 - z0) * j) / 16];
      if (!insidePolygon(q, poly)) continue;
      const d = distanceToPolygon(q, poly);
      if (d > far) { far = d; best = q; }
    }
  }
  return best;
}

/**
 * A post-processing chain drawing frames `width` x `height` (drawing pixels): the scene (multisampled on a
 * presentation page, accumulated on an ultra one), its ambient occlusion, the indoor white balance, the tone
 * mapping, the grade and the frame at rest (`rest`). `share`: the chain whose white balance this one follows.
 */
function buildChain(width, height, { rest = false, share = null, aoScale = 1 } = {}) {
  const { renderer, scene, camera, sun } = state;
  // presentation renders into a multisampled target (MSAA with the occlusion pass, which the
  // canvas cannot give); ultra accumulates its own samples instead
  const target = PRESENTATION
    ? new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: ULTRA ? 0 : 4 })
    : undefined;
  // the ambient occlusion reads the scene pass's own depth (its normals rebuilt from it) instead of
  // drawing the whole scene a second time for its normals (#56): each of the composer's two
  // targets gets a depth texture (the second is a clone of the first)
  if (PRESENTATION && !ULTRA && AO_FROM_SCENE) target.depthTexture = new THREE.DepthTexture(width, height);
  const composer = new EffectComposer(renderer, target);
  const chain = { composer, gtao: null, rest: null, balance: null, accumulate: null };
  if (ULTRA) {
    chain.accumulate = new AccumulatePass(scene, camera, sun, {
      samples: SAMPLES, radiusDeg: PRESENTATION_LOOK.sunAngularRadius, width, height,
    });
    composer.addPass(chain.accumulate);
  } else {
    composer.addPass(new RenderPass(scene, camera));
  }
  const gtao = new ScaledGTAOPass(scene, camera, width, height, aoScale);
  gtao.output = GTAOPass.OUTPUT.Default;
  gtao.blendIntensity = PRESENTATION ? 0.8 : 0.9;
  gtao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1, thickness: 1, scale: 1, samples: Number(params.get("ao_samples")) || (QUALITY === "high" ? 16 : 8), distanceFallOff: 1, screenSpaceRadius: false });
  if (target?.depthTexture) gtao.setGBuffer(target.depthTexture); // pointed at the right target before each frame (renderFrame)
  composer.addPass(gtao);
  chain.gtao = gtao;
  if (PRESENTATION) {
    // the indoor white balance (#58): linear gains before the tone mapping, neutral outdoors
    chain.balance = new ShaderPass(BalanceShader);
    if (share?.balance) chain.balance.uniforms.gain = share.balance.uniforms.gain;
    composer.addPass(chain.balance);
  }
  composer.addPass(new OutputPass());
  if (PRESENTATION) {
    const grade = new ShaderPass(GradeShader);
    grade.uniforms.strength.value = PRESENTATION_LOOK.vignette;
    grade.uniforms.contrast.value = PRESENTATION_LOOK.contrast;
    grade.uniforms.saturation.value = PRESENTATION_LOOK.saturation;
    composer.addPass(grade);
    if (rest) {
      chain.rest = new RestPass(width, height, REST.samples);
      composer.addPass(chain.rest);
    }
  } else {
    composer.addPass(new SMAAPass(width, height));
  }
  // every pass at the chain's size, in drawing pixels: a composer built on a target takes the target's
  // size for CSS pixels and gave every pass that times the pixel ratio (2.25 x the pixels at 150 %, #147)
  composer.setPixelRatio(1);
  composer.setSize(width, height);
  return chain;
}

/** The chain the next frame is drawn with (null: no effects); state.composer is its composer. */
function useChain(chain) {
  state.chain = chain;
  state.composer = chain?.composer ?? null;
  return chain;
}

/**
 * The moving camera's chain (#147) for a canvas drawing `drawing` pixels: at most ADAPT.megapixels, its
 * last pass stretching the frame to the canvas. Its targets are allocated now, not at the first move (a
 * hitch); a canvas small enough to move at its full resolution has none.
 */
function sizeLowChain(drawing) {
  const chains = state.chains;
  if (!chains) return;
  const scale = Math.min(1, Math.sqrt((ADAPT.megapixels * 1e6) / (drawing.x * drawing.y)));
  if (!(ADAPT.on && PRESENTATION && !ULTRA && !HEADLESS && scale < 0.9)) {
    if (chains.low) disposeChain(chains.low);
    chains.low = null;
    if (state.chain) useChain(chains.full);
    return;
  }
  const w = Math.max(1, Math.round(drawing.x * scale)), h = Math.max(1, Math.round(drawing.y * scale));
  if (chains.low) chains.low.composer.setSize(w, h);
  else chains.low = buildChain(w, h, { share: chains.full, aoScale: AO_SCALE });
  chains.low.drawn = false;
  const { composer, gtao } = chains.low;
  for (const t of [composer.renderTarget1, composer.renderTarget2, gtao.gtaoRenderTarget, gtao.pdRenderTarget]) state.renderer.initRenderTarget(t);
}

function disposeChain(chain) {
  for (const pass of chain.composer.passes) pass.dispose?.();
  chain.composer.dispose();
}

/** The chains at the canvas's new size (a resized window). */
function resizeChains() {
  if (!state.chains) return;
  const drawing = state.renderer.getDrawingBufferSize(new THREE.Vector2());
  state.chains.full.composer.setSize(drawing.x, drawing.y);
  sizeLowChain(drawing);
}

/** The effects off for good (the frame-time guard): every frame straight to the canvas. */
function dropEffects() {
  if (state.chains?.low) disposeChain(state.chains.low);
  state.chains = null;
  useChain(null);
}

const pose = { p: new THREE.Vector3(Infinity, 0, 0), q: new THREE.Quaternion(), fov: 0, at: -Infinity, until: 0 };

/** The chain of a frame drawn now: the moving camera's while it moves and ADAPT.settle ms after, else the full one. */
function pickChain(camera, now = performance.now()) {
  const chains = state.chains;
  if (!chains) return useChain(null);
  if (camera.position.distanceToSquared(pose.p) > 1e-6 || Math.abs(camera.quaternion.dot(pose.q)) < 1 - 1e-8 || camera.fov !== pose.fov) {
    if (now - pose.at < ADAPT.sustain) pose.until = now + ADAPT.settle;
    pose.p.copy(camera.position);
    pose.q.copy(camera.quaternion);
    pose.fov = camera.fov;
    pose.at = now;
  }
  return useChain(chains.low && now < pose.until ? chains.low : chains.full);
}

/** Is the camera at rest after frames drawn while it moved: one at the full resolution due? */
function sharpenDue(now = performance.now()) {
  const chains = state.chains;
  return Boolean(chains?.low && state.chain === chains.low && now >= pose.until);
}

function drawChain({ composer, gtao }) {
  if (gtao.depthTexture && composer.readBuffer.depthTexture) {
    // the scene pass draws into the composer's read buffer: its depth is what the occlusion reads
    const d = composer.readBuffer.depthTexture;
    gtao.gtaoMaterial.uniforms.tDepth.value = d;
    gtao.pdMaterial.uniforms.tDepth.value = d;
  }
  composer.render();
}

function renderFrame() {
  const { renderer, scene, camera } = state;
  if (!renderer) return;
  syncShadows();
  updateIndoorLight();
  if (PRESENTATION && !HEADLESS) adaptExposure();
  placeLampStandIns(camera);
  updateMirrors(camera);
  const culled = cullRooms(camera);
  const chain = pickChain(camera);
  const low = state.chains?.low;
  if (low && !low.drawn && chain !== low) {
    // its first frame is slow (programs, buffers made on first use): drawn under a full one, not at the first move
    drawChain(low);
    low.drawn = true;
  }
  const jittered = chain?.rest?.jitter(camera, renderer);
  chain?.gtao.turn(chain.rest?.turn ?? 0);
  if (chain) drawChain(chain);
  else renderer.render(scene, camera);
  if (low && chain === low) low.drawn = true;
  if (jittered) jittered();
  if (culled) for (const o of culled) o.visible = true;
  state.mirrors?.done();
}

/**
 * Walk frames (#56): the furniture of the rooms the camera cannot see is not drawn (it was most of a
 * frame's 1,200-4,300 draw calls and 3-5 million triangles, drawn twice: the scene and the ambient
 * occlusion's normals). From the camera's room, a neighbour is seen when the opening between them (a
 * door, an open passage) is in the view's frustum, and so on from there: conservative, an opening
 * does not narrow the view. Walls, floors, slabs and all that is in no room (the outside) are always
 * drawn; the other storeys' rooms are not, unless a stair room is in view (the stairwell). ?cull=0:
 * everything drawn. Returns the meshes hidden for this frame (the caller shows them again).
 */
function cullRooms(camera) {
  if (!state.walk || !CULL) return null;
  const room = cameraRoom(camera);
  if (!room) return null;
  const key = (r) => `${r.name}@${r.y}`;
  const c = (state.cull ??= { frustum: new THREE.Frustum(), m: new THREE.Matrix4(), box: new THREE.Box3(), pts: [0, 1, 2, 3, 4, 5, 6, 7].map(() => new THREE.Vector3()) });
  camera.updateMatrixWorld();
  c.frustum.setFromProjectionMatrix(c.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const seen = new Set([key(room)]), stairs = [room.use === "stair"];
  const queue = [{ ...room, key: key(room) }];
  while (queue.length) {
    const r = queue.shift();
    for (const d of storeyDoorways(r.y)) {
      const other = d.plus.key === r.key ? d.minus : d.minus.key === r.key ? d.plus : null;
      if (!other || seen.has(other.key)) continue;
      // the opening: its width along the partition, 15 cm each side across it, floor to 2.3 m
      let i = 0;
      for (const su of [-1, 1]) for (const sn of [-1, 1]) for (const h of [0, 2.3]) {
        c.pts[i++].set(d.c[0] + su * d.u[0] * d.half + sn * d.n[0] * 0.15, r.y + h, d.c[1] + su * d.u[1] * d.half + sn * d.n[1] * 0.15);
      }
      if (!c.frustum.intersectsBox(c.box.setFromPoints(c.pts))) continue;
      seen.add(other.key);
      stairs.push(other.use === "stair");
      queue.push(other);
    }
  }
  const hidden = [];
  state.lastCull = { room: key(room), seen: [...seen] };
  for (const [k, { y, meshes }] of meshesByRoom()) {
    if (seen.has(k) || (stairs.some(Boolean) && Math.abs(y - room.y) > 0.5)) continue;
    for (const o of meshes) {
      if (!o.visible) continue;
      o.visible = false;
      hidden.push(o);
    }
  }
  return hidden;
}

/**
 * Walk frames (#56): the house's static meshes merged by room (or by 8 m tile for the shell and the
 * outside), material, attributes and shadow flags. A frame drew 1,000-2,000 meshes of 183 materials,
 * twice (the scene and the ambient occlusion's normals), and on the WSL path (ANGLE on Mesa's
 * D3D12) every draw costs: the draw calls were most of a frame, not the pixels. The meshes merged go
 * to a layer no camera draws (MERGED_LAYER), so the 2D plan, the audit and the exports still see the
 * scene as it was built; mirrors, glass and other see-through materials, instanced and multi-material
 * meshes stay as they are. Once, while the camera rests outdoors (prepareSteps, #148) or when the walk
 * starts; never headless (the build path's pictures stay those of the built scene). ?merge=0: off.
 */
function mergeHouse() {
  const steps = mergeSteps();
  while (!steps.next().done);
}

/**
 * mergeHouse in steps (#148): the groups planned at once, then a merged mesh made per step, and its buffers
 * sent to the GPU, all out of every view (PREP_LAYER); then the house switches to them at once, so no frame
 * draws half a merge or uploads it.
 */
function* mergeSteps() {
  if (state.mergedGroup || !MERGE || HEADLESS || !state.houseGroup) return;
  const job = (state.mergeJob ??= planMerge());
  while (job.next < job.groups.length) {
    const t0 = performance.now();
    buildMerged(job, job.groups[job.next++]);
    job.ms += performance.now() - t0;
    yield "merge";
  }
  if (!job.uploaded && job.merged.children.length) yield { wait: compileOverride(job.merged.children), step: "upload" };
  while (job.uploaded < job.merged.children.length) {
    const t0 = performance.now();
    const batch = job.merged.children.slice(job.uploaded, job.uploaded + 24);
    drawOnly(batch, { override: true });
    job.uploaded += batch.length;
    job.ms += performance.now() - t0;
    yield "upload";
  }
  const t0 = performance.now();
  for (const { mesh, meshes } of job.made) {
    mesh.layers.set(0);
    for (const o of meshes) {
      o.layers.set(MERGED_LAYER);
      o.userData.mergedInto = mesh;
    }
  }
  state.mergedGroup = job.merged;
  state.mergeJob = null;
  state.meshSpots = state.hiddenAround = state.meshesByRoom = null; // worked out again with the merged meshes
  state.merge = { meshes: job.from, into: job.made.length, ms: Math.round(job.ms + performance.now() - t0) };
}

/** Which meshes merge into which: by room (or tile), material, attributes and shadow flags. */
function planMerge() {
  const t0 = performance.now();
  state.houseGroup.updateMatrixWorld(true);
  const rooms = sceneRooms(), key = (r) => `${r.name}@${r.y}`;
  const box = new THREE.Box3(), c = new THREE.Vector3(), size = new THREE.Vector3();
  const shown = (o) => { for (let a = o; a; a = a.parent) if (!a.visible) return false; return true; };
  const groups = new Map();
  state.houseGroup.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || !o.layers.isEnabled(0) || !shown(o)) return;
    const m = o.material, g = o.geometry;
    if (Array.isArray(m) || m.transparent || m.alphaHash || isMirror(o) || o.morphTargetInfluences) return;
    // (a geometry's groups only matter with an array of materials: a box has six, drawn with its one)
    if (o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender || !g?.attributes?.position) return;
    box.setFromObject(o).getCenter(c);
    box.getSize(size);
    const room = size.x <= 3 && size.z <= 3 ? roomForPoint([c.x, c.z], c.y, rooms) : null;
    const region = room ? key(room) : `${Math.floor(c.x / TILE)},${Math.floor(c.z / TILE)},${Math.floor(c.y / 3)}`;
    const sig = Object.keys(g.attributes).sort().join(",") + (g.index ? "+i" : "-i");
    const k = `${m.uuid}|${sig}|${o.castShadow ? 1 : 0}${o.receiveShadow ? 1 : 0}|${region}`;
    if (!groups.has(k)) groups.set(k, { room: room ? key(room) : null, meshes: [] });
    groups.get(k).meshes.push(o);
  });
  const merged = new THREE.Group();
  merged.name = "house-merged";
  state.scene.add(merged);
  return { groups: [...groups.values()].filter((g) => g.meshes.length >= 2), next: 0, uploaded: 0, merged, made: [], from: 0,
    ms: performance.now() - t0 };
}

function buildMerged(job, { room, meshes }) {
  let geo = null;
  try {
    geo = mergeGeometries(meshes.map((o) => plainGeometry(o.geometry).applyMatrix4(o.matrixWorld)), false);
  } catch { geo = null; }
  if (!geo) return;
  const mesh = new THREE.Mesh(geo, meshes[0].material);
  mesh.castShadow = meshes[0].castShadow;
  mesh.receiveShadow = meshes[0].receiveShadow;
  mesh.userData = { kind: "merged", room, count: meshes.length };
  mesh.layers.set(PREP_LAYER);
  job.merged.add(mesh);
  job.made.push({ mesh, meshes });
  job.from += meshes.length;
}

// The box glossy reflections are projected on (#59), shared by every patched material: the room's
// (min, max), where its light was captured from, on (1) or off (outdoors)
const ENV_BOX = { min: { value: new THREE.Vector3() }, max: { value: new THREE.Vector3() }, at: { value: new THREE.Vector3() }, on: { value: 0 } };

function setEnvBox(box) {
  if (!box) { ENV_BOX.on.value = 0; return; }
  ENV_BOX.min.value.copy(box.min);
  ENV_BOX.max.value.copy(box.max);
  ENV_BOX.at.value.copy(box.at);
  ENV_BOX.on.value = 1;
}

/**
 * Reflections that sit in the room (#59): a room's light is captured from one point, and a glossy
 * surface (a tile, a worktop, a lacquered front, metal; roughness under 0.5) read it as if the room
 * were infinitely far: a window's reflection slid with the camera. Its reflection vector is now
 * projected on the room's box first (parallax correction), the way the reference tour's captures
 * are. Once, before the walk's materials are compiled; ?box=0: off. Outdoors (setIndoorPrograms) a material
 * draws with its own program: patching it changes nothing there (#148).
 */
function boxProjectHouse() {
  if (state.boxProjected || !BOX || !PRESENTATION || HEADLESS || !state.houseGroup) return;
  state.boxProjected = true;
  const done = new Set();
  state.houseGroup.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m?.isMeshStandardMaterial || done.has(m) || m.roughness >= 0.5 || m.envMap) continue;
      done.add(m);
      const base = m.onBeforeCompile, baseKey = m.customProgramCacheKey();
      m.onBeforeCompile = (shader, renderer) => {
        base.call(m, shader, renderer);
        // the uniforms in every program's set: the material keeps the set of the program made last (an
        // outdoor one made after the indoor one would leave the box out of it)
        shader.uniforms.envBoxMin = ENV_BOX.min;
        shader.uniforms.envBoxMax = ENV_BOX.max;
        shader.uniforms.envBoxAt = ENV_BOX.at;
        shader.uniforms.envBoxOn = ENV_BOX.on;
        if (!state.indoorPrograms) return;
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", "#include <common>\nvarying vec3 vBoxWorld;")
          .replace("#include <project_vertex>", `#include <project_vertex>
	vec4 boxWorld = vec4( transformed, 1.0 );
	#ifdef USE_INSTANCING
		boxWorld = instanceMatrix * boxWorld;
	#endif
	vBoxWorld = ( modelMatrix * boxWorld ).xyz;`);
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", `#include <common>
uniform vec3 envBoxMin;
uniform vec3 envBoxMax;
uniform vec3 envBoxAt;
uniform float envBoxOn;
varying vec3 vBoxWorld;
vec3 boxProject( vec3 dir ) {
	if ( envBoxOn < 0.5 ) return dir;
	vec3 d = normalize( dir ) + vec3( 1e-6 );
	vec3 t = max( ( envBoxMax - vBoxWorld ) / d, ( envBoxMin - vBoxWorld ) / d );
	float dist = min( min( t.x, t.y ), t.z );
	return dist > 0.0 ? vBoxWorld + d * dist - envBoxAt : dir;
}`)
          .replace("#include <envmap_physical_pars_fragment>", THREE.ShaderChunk.envmap_physical_pars_fragment.replace(
            "reflectVec = inverseTransformDirection( reflectVec, viewMatrix );",
            "reflectVec = inverseTransformDirection( reflectVec, viewMatrix );\n\t\t\treflectVec = boxProject( reflectVec );"));
      };
      m.customProgramCacheKey = () => (state.indoorPrograms ? `${baseKey}|env-box` : baseKey);
      m.needsUpdate = true;
      (state.patched ??= new Set()).add(m);
    }
  });
  state.boxPatched = done.size;
}

/**
 * The walk's patches (the box projection, the mirrors) in the programs made from now on, or not (#148):
 * indoors on a presentation page, during a capture, while the walk's programs are compiled; on other
 * pages while walking. Outdoors the patched materials draw with the programs the outside already has.
 */
function setIndoorPrograms(on) {
  if (Boolean(state.indoorPrograms) === on) return;
  state.indoorPrograms = on;
  for (const m of state.patched ?? []) m.needsUpdate = true;
}

/** A copy of a geometry with plain float attributes and a 32-bit index: merging wants them alike (a GLB's may be quantized, normalized, interleaved). */
function plainGeometry(g) {
  const out = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(g.attributes)) {
    const arr = new Float32Array(a.count * a.itemSize);
    for (let i = 0; i < a.count; i++) for (let j = 0; j < a.itemSize; j++) arr[i * a.itemSize + j] = a.getComponent(i, j);
    out.setAttribute(name, new THREE.BufferAttribute(arr, a.itemSize));
  }
  if (g.index) out.setIndex(new THREE.BufferAttribute(Uint32Array.from(g.index.array), 1));
  return out;
}

/** The meshes shorter than 3 m of each room (meshSpots in its polygon on its storey), by room key: worked out once. */
/**
 * The room a mesh centred at `at` (x, z), height `y` belongs to: inside (or within 12 cm of) a room
 * whose storey band holds it, on the highest such floor. A storey's band reaches 30 cm above the
 * next floor up, so a rug or a low table on the ground floor is also in the cellar's band: the first
 * room found used to be the cellar's, and the ground floor's rug was hidden with the cellar.
 */
function roomForPoint(at, y, rooms = sceneRooms()) {
  let best = null;
  for (const q of rooms) {
    if (y <= q.y - 0.1 || y >= q.y + 3.1 || (best && q.y <= best.y)) continue;
    if (insidePolygon(at, q.polygon) || distanceToPolygon(at, q.polygon) < 0.12) best = q;
  }
  return best;
}

function meshesByRoom() {
  if (state.meshesByRoom) return state.meshesByRoom;
  const rooms = sceneRooms(), out = new Map();
  for (const { o, at, y, room } of meshSpots()) {
    const r = room ? rooms.find((q) => `${q.name}@${q.y}` === room) : roomForPoint(at, y, rooms);
    if (!r) continue;
    const k = `${r.name}@${r.y}`;
    if (!out.has(k)) out.set(k, { y: r.y, meshes: [] });
    out.get(k).meshes.push(o);
  }
  return (state.meshesByRoom = out);
}

/**
 * Mirrors (kit/mirror.js): while walking, the mirror most in view shows what is in front of it. Its
 * reflection is drawn with its own room and the rooms its doors open onto, the only ones it can
 * show: the rest of the house is hidden for that render, and so costs nothing.
 */
function updateMirrors(camera) {
  if (!MIRRORS || !state.walk || !state.houseGroup) return;
  makeMirrors();
  if (!state.mirrors.count) return;
  const here = cameraRoom(camera);
  state.mirrors.update(state.scene, camera, {
    accept: (m) => !!here && roomsSeenFrom(m.room).has(`${here.name}@${here.y}`),
    hidden: (m) => hiddenAround(m.room),
  });
}

/** The scene's mirrors (kit/mirror.js), found once: their materials draw the reflection only indoors (setIndoorPrograms). */
function makeMirrors() {
  if (state.mirrors || !MIRRORS || !state.houseGroup) return;
  const rooms = sceneRooms(), found = [];
  state.houseGroup.updateMatrixWorld(true);
  state.houseGroup.traverse((o) => {
    if (!isMirror(o)) return;
    const c = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3());
    const room = rooms
      .filter((r) => c.y > r.y && c.y < r.y + 3.2)
      .map((r) => ({ r, d: insidePolygon([c.x, c.z], r.polygon) ? 0 : distanceToPolygon([c.x, c.z], r.polygon) }))
      .filter(({ d }) => d < 0.4)
      .sort((a, b) => a.d - b.d)[0]?.r;
    if (room) found.push({ mesh: o, room, inside: (p) => insidePolygon(p, room.polygon) });
  });
  // a phone: half the resolution (multisampling stays: next to free on a phone's tiled GPU)
  const phone = window.matchMedia?.("(pointer: coarse)").matches;
  state.mirrors = new Mirrors(state.renderer, found, { ...(phone ? { scale: 0.5 } : {}), patched: () => Boolean(state.indoorPrograms) });
  for (const m of state.mirrors.list) (state.patched ??= new Set()).add(m.mesh.material);
}

/** A room and the rooms its doors open onto (the openings of the floor plan's partitions), as `name@y` keys. */
function roomsSeenFrom(room) {
  const key = (r) => `${r.name}@${r.y}`;
  state.seenFrom ??= new Map();
  if (state.seenFrom.has(key(room))) return state.seenFrom.get(key(room));
  const seen = new Set([key(room)]);
  state.seenFrom.set(key(room), seen);
  state.houseGroup.traverse((o) => {
    if (o.userData?.kind !== "floorPlan" || Math.abs(o.userData.y - room.y) > 0.5) return;
    const rooms = o.userData.rooms.map((r) => ({ ...r, y: o.userData.y }));
    for (const w of o.userData.partitions) {
      const len = Math.hypot(w.to[0] - w.from[0], w.to[1] - w.from[1]) || 1;
      const ux = (w.to[0] - w.from[0]) / len, uz = (w.to[1] - w.from[1]) / len;
      for (const op of w.openings) {
        const at = op.offset + op.width / 2;
        const c = [w.from[0] + ux * at, w.from[1] + uz * at];
        const either = rooms.filter((r) => distanceToPolygon(c, r.polygon) < 0.35);
        if (either.some((r) => key(r) === key(room))) for (const r of either) seen.add(key(r));
      }
    }
  });
  return seen;
}

/**
 * What a mirror cannot show: the pieces of the rooms not in `seen` (any storey). Walls, floors and
 * slabs longer than 3 m stay (they close the rooms that are seen), and so does all that is in no
 * room: the outside, seen through the windows.
 */
function hiddenFrom(seen) {
  const rooms = sceneRooms(), hide = [];
  for (const { o, at, y, room } of meshSpots()) {
    const within = room ? rooms.filter((r) => `${r.name}@${r.y}` === room) : rooms.filter((r) => y > r.y - 0.1 && y < r.y + 3.1
      && (insidePolygon(at, r.polygon) || distanceToPolygon(at, r.polygon) < 0.12));
    if (within.length && !within.some((r) => seen.has(`${r.name}@${r.y}`))) hide.push(o);
  }
  return hide;
}

/** What cannot be seen from a room (hiddenFrom the rooms seen from it), worked out once per room. */
function hiddenAround(room) {
  const key = `${room.name}@${room.y}`;
  state.hiddenAround ??= new Map();
  if (!state.hiddenAround.has(key)) state.hiddenAround.set(key, hiddenFrom(roomsSeenFrom(room)));
  return state.hiddenAround.get(key);
}

/** The meshes of the house shorter than 3 m, with the centre of their box (x, z) and its height: measured once. */
function meshSpots() {
  if (state.meshSpots) return state.meshSpots;
  const box = new THREE.Box3(), c = new THREE.Vector3(), size = new THREE.Vector3(), spots = [];
  state.houseGroup.updateMatrixWorld(true);
  state.houseGroup.traverse((o) => {
    if (!o.isMesh || o.userData.mergedInto) return; // drawn as part of a merged mesh: that one is hidden instead
    box.setFromObject(o).getSize(size);
    if (size.x > 3 || size.z > 3) return;
    box.getCenter(c);
    spots.push({ o, at: [c.x, c.z], y: c.y });
  });
  // the merged meshes (#56) of a room, whatever their size: they carry their room
  for (const o of state.mergedGroup?.children ?? []) {
    if (!o.userData.room) continue;
    box.setFromObject(o).getCenter(c);
    spots.push({ o, at: [c.x, c.z], y: c.y, room: o.userData.room });
  }
  return (state.meshSpots = spots);
}

/**
 * The sun's shadow map depends on the sun and the geometry, never on the camera: it is drawn again
 * only when the sun has moved (ultra's samples spread it over its disc). Drawn on every frame it
 * was most of a walk frame: the shadow camera sees the whole house, furniture included (~2,700 of
 * 3,500 draw calls on a furnished villa), where the view sees one room. Nothing moves once the
 * scene is built (a new version of it is a new page).
 */
/** The sun study (#49), made on first use: a presentation page whose surroundings are aligned. */
function sunStudy() {
  if (state.study) return state.study;
  if (!PRESENTATION || !state.context?.aligned || !state.context?.place) return null;
  state.study = createSunStudy({ renderer: state.renderer, scene: state.scene, sun: state.sun, look: PRESENTATION_LOOK, sampleHorizon, context: state.context, state });
  precompileLamps();
  return state.study;
}

/** The surroundings' switch (#50): "3d" (trees and ground by type near the house) or "photo". */
function setSurroundings(mode) {
  if (!state.context?.setMode(mode)) return false;
  // the trees cast shadows: the shadow map is drawn again (it is otherwise only when the sun moves)
  if (state.renderer?.shadowMap.enabled) state.renderer.shadowMap.needsUpdate = true;
  state.needsRender = true;
  state.accumulate?.reset();
  return true;
}

/** The neighbours' roofs (#144): "drawn" (their covers, caps, gutters and solar modules) or "photo". */
function setRoofs(mode) {
  if (!state.context?.setRoofs?.(mode)) return false;
  if (state.renderer?.shadowMap.enabled) state.renderer.shadowMap.needsUpdate = true;
  state.needsRender = true;
  state.accumulate?.reset();
  return true;
}

function syncShadows() {
  const { renderer, sun } = state;
  if (!renderer?.shadowMap.enabled || !sun || state.shadowSun?.equals(sun.position)) return;
  state.shadowSun = sun.position.clone();
  renderer.shadowMap.needsUpdate = true;
}

/**
 * Bounds of the building itself (walls, openings and anything tagged `userData.kind =
 * "building"`), without the garden: what the "-photo" views frame.
 */
function buildingBounds(root) {
  const box = new THREE.Box3();
  const tmp = new THREE.Box3();
  const kinds = new Set(["wall", "perimeter", "window", "door", "building"]);
  root.traverse((o) => {
    if (!kinds.has(o.userData?.kind)) return;
    tmp.setFromObject(o);
    if (!tmp.isEmpty()) box.union(tmp);
  });
  return box;
}

function photoView(side) {
  const { building } = state.frame;
  const aspect = state.camera.aspect;
  const c = building.getCenter(new THREE.Vector3());
  const size = building.getSize(new THREE.Vector3());
  const az = THREE.MathUtils.degToRad(AZIMUTH[side]);
  const dir = new THREE.Vector3(Math.sin(az), 0, -Math.cos(az));
  const alongX = side === "north" || side === "south";
  const facadeWidth = alongX ? size.x : size.z;
  const toFacade = (alongX ? size.z : size.x) / 2; // centre → façade plane
  const hfov = 2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(PHOTO_FOV / 2)) * aspect);
  const standOff = Math.max(3, (facadeWidth / 0.85 / 2) / Math.tan(hfov / 2));
  const base = building.min.y;
  const pos = new THREE.Vector3(c.x, base + 1.6, c.z).addScaledVector(dir, toFacade + standOff);
  const target = new THREE.Vector3(c.x, base + size.y / 2, c.z).addScaledVector(dir, toFacade);
  return { pos: pos.toArray(), target, fov: PHOTO_FOV };
}

/**
 * Straight-on view of one façade with a very narrow field of view from far away: the building
 * fills ~90 % of the frame and the perspective is nearly orthographic, like an elevation
 * drawing. Fog is switched off for it (the camera sits beyond the fog's far distance).
 */
function elevationView(side) {
  const { building } = state.frame;
  const aspect = state.camera.aspect;
  const c = building.getCenter(new THREE.Vector3());
  const size = building.getSize(new THREE.Vector3());
  const az = THREE.MathUtils.degToRad(AZIMUTH[side]);
  const dir = new THREE.Vector3(Math.sin(az), 0, -Math.cos(az));
  const alongX = side === "north" || side === "south";
  const facadeWidth = alongX ? size.x : size.z;
  const depth = alongX ? size.z : size.x; // the whole building must fit, not only the front plane
  const vfov = THREE.MathUtils.degToRad(ELEVATION_FOV);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
  const fill = 0.9;
  const dist = Math.max((facadeWidth / fill / 2) / Math.tan(hfov / 2), (size.y / fill / 2) / Math.tan(vfov / 2)) + depth / 2;
  const midY = building.min.y + size.y / 2;
  const target = new THREE.Vector3(c.x, midY, c.z);
  const pos = target.clone().addScaledVector(dir, dist);
  // the camera is far away: move the near plane up so the depth buffer (and the ambient
  // occlusion that reads it) keeps its precision around the building
  return { pos: pos.toArray(), target, fov: ELEVATION_FOV, fog: false, fixed: true, near: dist * 0.5, far: dist + 200 };
}

/**
 * Apply the page's camera overrides (query string) to a side view: azimuth/distance move the
 * eye around the house centre, eye_height/target_height are metres above the house base, fov
 * in degrees. Aerial, top, elevation and custom views are left alone.
 */
function withOverrides(name, v) {
  const o = CAMERA_OVERRIDES;
  if (!o || !state.frame || v.fixed) return v;
  const baseName = name.replace(/-photo$/, "");
  const azDeg = o.azimuth ?? AZIMUTH[baseName];
  if (azDeg === undefined) return v;
  const { c, r, bounds } = state.frame;
  const pos = new THREE.Vector3(...v.pos);
  const target = v.target.clone();
  if (o.azimuth !== undefined || o.distance !== undefined) {
    const az = THREE.MathUtils.degToRad(azDeg);
    const dist = o.distance !== undefined ? o.distance * r : Math.hypot(pos.x - c.x, pos.z - c.z);
    pos.x = c.x + Math.sin(az) * dist;
    pos.z = c.z - Math.cos(az) * dist;
    if (o.azimuth !== undefined) { target.x = c.x; target.z = c.z; }
  }
  if (o.eye_height !== undefined) pos.y = bounds.min.y + o.eye_height;
  if (o.target_height !== undefined) target.y = bounds.min.y + o.target_height;
  return { pos: pos.toArray(), target, fov: o.fov ?? v.fov };
}

/**
 * The scene from above for the surroundings' alignment editor: its exterior walls as segments, its
 * slabs (terraces, pools' decks) as polygons, the boxes of its terrain meshes, in scene metres.
 */
function sceneOutline() {
  const g = state.houseGroup;
  if (!g) return { walls: [], slabs: [], terrain: [] };
  g.updateMatrixWorld(true);
  const walls = [], slabs = [], terrain = [], seen = new Set();
  const w = (o, [x, z], y) => { const v = new THREE.Vector3(x, y, z).applyMatrix4(o.parent?.matrixWorld ?? new THREE.Matrix4()); return [+v.x.toFixed(2), +v.z.toFixed(2)]; };
  g.traverse((o) => {
    const u = o.userData ?? {};
    if (u.kind === "wall" && u.from && u.to) {
      const a = w(o, u.from, u.y ?? 0), b = w(o, u.to, u.y ?? 0);
      const key = [...a, ...b].join(",");
      if (!seen.has(key)) { seen.add(key); walls.push([...a, ...b]); }
    } else if ((u.slab || u.kind === "slab") && Array.isArray(u.polygon)) {
      slabs.push(u.polygon.map((p) => w(o, p, u.y ?? 0)));
    } else if (u.kind === "terrain" && o.isMesh) {
      const b = new THREE.Box3().setFromObject(o);
      if (!b.isEmpty()) terrain.push([b.min.x, b.min.z, b.max.x, b.max.z].map((v) => +v.toFixed(2)));
    }
  });
  return { walls, slabs, terrain };
}

/** The floor plans of the scene (one per storey), lowest first. */
function storeys() {
  const out = [];
  state.houseGroup?.traverse((o) => { if (o.userData?.kind === "floorPlan") out.push({ y: o.userData.y, plan: o }); });
  return out.sort((a, b) => a.y - b.y);
}

/** The framing [x0, z0, x1, z1] (metres) of storey i's plan section: its rooms + 1 m, at the canvas's aspect. */
function sectionFrame(i) {
  const s = storeys()[i];
  if (!s) return null;
  let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of s.plan.userData.rooms) for (const [x, z] of r.polygon) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  x0 -= 1; z0 -= 1; x1 += 1; z1 += 1;
  const size = state.renderer.getSize(new THREE.Vector2());
  const aspect = size.x / size.y;
  const w = x1 - x0, d = z1 - z0;
  if (w / d < aspect) { const e = (d * aspect - w) / 2; x0 -= e; x1 += e; } else { const e = (w / aspect - d) / 2; z0 -= e; z1 += e; }
  return [x0, z0, x1, z1];
}

/**
 * Storey i as a floor plan, into the canvas: seen from above, cut at 1.2 m above its floor, the cut
 * solids filled (stencil: more back faces than front faces below the cut). Exterior walls dark
 * blue, partitions red, door leaves green; furniture as orange footprints.
 */
function drawPlanSection(i) {
  const s = storeys()[i];
  const frame = sectionFrame(i);
  if (!s || !frame) return false;
  const [x0, z0, x1, z1] = frame;
  const r = state.renderer;
  const cut = s.y + 1.2;
  const cam = new THREE.OrthographicCamera(x0, x1, -z0, -z1, 0.1, 500);
  cam.up.set(0, 0, -1);
  cam.position.set(0, cut + 100, 0);
  cam.lookAt(0, 0, 0);
  state.houseGroup.updateMatrixWorld(true);
  const kindOf = (o) => { for (let a = o; a; a = a.parent) if (a.userData?.kind) return a.userData.kind; return null; };
  const CATS = [["#1f3a93", ["wall", "perimeter"]], ["#d62728", ["partition"]], ["#2ca02c", ["interiorDoor"]]];
  const out = new THREE.Scene();
  const clip = [new THREE.Plane(new THREE.Vector3(0, -1, 0), cut)];
  let order = 0;
  // furniture first, as footprints under everything
  state.houseGroup.traverse((o) => {
    if (o.userData?.kind !== "furniture" || o.userData.flat) return;
    const [w, d] = o.userData.footprint ?? [0, 0];
    if (!(w > 0 && d > 0) || Math.abs(o.getWorldPosition(new THREE.Vector3()).y - s.y) > 0.6) return;
    const q = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ color: "#ff9900", toneMapped: false, transparent: true, opacity: 0.55, depthTest: false }));
    q.rotation.x = -Math.PI / 2;
    const p = o.getWorldPosition(new THREE.Vector3());
    const yaw = new THREE.Euler().setFromQuaternion(o.getWorldQuaternion(new THREE.Quaternion()), "YXZ").y;
    q.position.set(p.x, s.y, p.z);
    q.rotation.z = yaw;
    q.renderOrder = order;
    out.add(q);
  });
  order++;
  for (const [color, kinds] of CATS) {
    const meshes = [];
    state.houseGroup.traverse((o) => {
      if (!o.isMesh) return;
      const k = kindOf(o);
      if (kinds.includes(k)) meshes.push(o);
    });
    for (const [side, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
      const m = new THREE.MeshBasicMaterial({ side, colorWrite: false, depthWrite: false, depthTest: false, clippingPlanes: clip,
        stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op });
      for (const o of meshes) {
        const c = new THREE.Mesh(o.geometry, m);
        c.matrixAutoUpdate = false;
        c.matrix.copy(o.matrixWorld);
        c.renderOrder = order;
        out.add(c);
      }
    }
    const cap = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), new THREE.MeshBasicMaterial({ color, toneMapped: false,
      depthTest: false, depthWrite: false, stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp }));
    cap.rotation.x = -Math.PI / 2;
    cap.position.y = cut;
    cap.renderOrder = order + 1;
    out.add(cap);
    order += 2;
  }
  out.background = new THREE.Color("#ffffff");
  // the page's context has no stencil buffer: draw into a target that has one, then onto the canvas
  const size = r.getDrawingBufferSize(new THREE.Vector2());
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { stencilBuffer: true, depthBuffer: true });
  const saved = { local: r.localClippingEnabled, target: r.getRenderTarget(), autoClear: r.autoClear };
  r.localClippingEnabled = true;
  r.autoClear = true;
  r.setRenderTarget(target);
  r.clear(true, true, true);
  r.render(out, cam);
  r.setRenderTarget(null);
  const blit = new FullScreenQuad(new THREE.MeshBasicMaterial({ map: target.texture, toneMapped: false }));
  blit.render(r);
  blit.dispose();
  target.dispose();
  r.localClippingEnabled = saved.local;
  r.autoClear = saved.autoClear;
  r.setRenderTarget(saved.target);
  state.needsRender = false; // keep the section on screen until something moves
  return true;
}

/**
 * Plausibility of the interiors (added to audit): on each storey with a floor plan, the doors that
 * cannot be reached from one side, the rooms furniture splits in two or fills, and the rooms that
 * are not connected to each other (fine between two flats, a mistake inside one).
 */
async function interiorAudit() {
  const floors = storeys();
  if (!floors.length) return [];
  const { Walk } = await import("./walk.js");
  // the rooms against the areas printed on the plan (#70) and the furniture measured (#67, #68)
  const lines = [...(await sceneLayout()).lines];
  // rooms missing what their use needs (a bath without tiles or towel rail, a bedroom without a bed)
  const { roomEssentials } = await import("./interior.js");
  lines.push(...roomEssentials(state.houseGroup).map((l) => (l.startsWith('"') ? `room incomplete: ${l}` : l)));
  const f = (v) => (Math.round(v * 100) / 100).toString();
  for (const s of floors) {
    const rooms = s.plan.userData.rooms;
    const big = [...rooms].sort((a, b) => b.area - a.area)[0];
    if (!big) continue;
    let cx = 0, cz = 0;
    for (const [x, z] of big.polygon) { cx += x / big.polygon.length; cz += z / big.polygon.length; }
    const cam = new THREE.PerspectiveCamera(70, 1, 0.05, 100);
    cam.position.set(cx, s.y + 1.62, cz);
    const w = new Walk({ camera: cam, canvas: document.createElement("canvas"), root: state.houseGroup, renderer: state.renderer });
    try {
      for (const d of w.blockedDoors()) {
        lines.push(`the door ${f(d.offset)}–${f(d.offset + d.width)} m along the partition [${d.from}]→[${d.to}] cannot be reached from one side: something stands at [${f(d.at[0])}, ${f(d.at[1])}] (keep 50 cm clear in front of a door)`);
      }
      const groups = w.reach();
      for (const r of rooms) {
        const given = givenView({ ...r, y: s.y });
        if (given && !w.free(given.at[0], given.at[1])) {
          lines.push(`the viewpoint set for "${r.name}" at [${given.at.map(f).join(", ")}] stands in furniture or against a wall: move it to where one can stand (or drop it: the walk works one out)`);
        }
        if (r.use === "storage" || r.area < 1.5) continue;
        const n = groups.filter((g) => g.includes(r.name)).length;
        if (n === 0) lines.push(`nobody can stand in "${r.name}": furniture fills it or leaves less than 50 cm anywhere`);
        if (n > 1) lines.push(`"${r.name}" is split in parts one cannot walk between: move furniture to leave a 60 cm passage`);
      }
      if (groups.length > 1) {
        lines.push(`storey at y=${f(s.y)}: ${groups.length} areas not connected to each other (fine between two flats, a mistake inside one): ${groups.map((g) => g.join(", ")).join(" | ")}`);
      }
    } finally {
      w.dispose();
    }
  }
  return lines;
}

/**
 * The interior measured (kit/layout.js): the plan check of the rooms' areas and the furniture's layout,
 * computed once (the scene does not change once the page is ready).
 */
async function sceneLayout() {
  if (state.layout) return state.layout;
  const { layout, auditLines, layoutReport } = await import("./layout.js");
  const L = layout(state.houseGroup);
  const out = { lines: auditLines(L), report: layoutReport(L) };
  if (state.ready) state.layout = out;
  return out;
}

/**
 * The quantities of the built scene (kit/quantities.js): computed once (the scene does not change once
 * the page is ready), with the height maps drawn by this page's renderer.
 */
function sceneQuantities() {
  if (!state.houseGroup) return Promise.resolve(null);
  state.quantities ??= (async () => {
    const { quantities, gpuMeasure } = await import("./quantities.js");
    return quantities(state.houseGroup, { measure: gpuMeasure(state.renderer), openPassages: (rooms, y) => openPassages(rooms, y) });
  })().catch((err) => { state.quantities = null; throw err; });
  return state.quantities;
}

/** The rooms of the floor plans in the scene, each with its storey's floor level `y`. */
function sceneRooms() {
  if (state.rooms) return state.rooms;
  const out = [];
  state.houseGroup?.traverse((o) => {
    if (o.userData?.kind === "floorPlan") out.push(...o.userData.rooms.map((r) => ({ ...r, y: o.userData.y, height: o.userData.height })));
  });
  // nothing is added once the page is ready (a new version of the scene is a new page): kept, as
  // every frame asks for the camera's room
  if (state.ready) state.rooms = out;
  return out;
}

/**
 * First-person walk (kit/walk.js): into `roomName`, else a hall, else the largest room; with no floor
 * plan, from where the camera stands. Already walking: jump to that room.
 */
// ---- the chat's view of the scene (#35): what the owner points at, where the camera is ----

/** What is under a canvas point: the spot (scene metres), the object (its name, else its kind),
 * the room it is in (its room-N number) and the storey; null on the sky. */
function pickAt(clientX, clientY) {
  if (!state.houseGroup) return null;
  const canvas = state.renderer.domElement, rect = canvas.getBoundingClientRect();
  const ray = new THREE.Raycaster();
  ray.layers.enable(MERGED_LAYER); // the walk draws merged copies: the originals keep the names
  ray.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), state.camera);
  const shown = (o) => { for (let a = o; a; a = a.parent) if (!a.visible) return false; return true; };
  const hit = ray.intersectObject(state.houseGroup, true).find((h) => h.object.isMesh && shown(h.object));
  if (!hit) return null;
  // the piece as the scene tagged it (userData.kind and name on its root, as the kit does): a
  // model's own mesh names ("dinnerTable_0") say nothing to the builder
  let name = null, kind = null;
  for (let o = hit.object; o && o !== state.houseGroup; o = o.parent) {
    if (o.userData?.kind) { kind = o.userData.kind; name = o.userData.name ?? null; break; }
  }
  if (!name) for (let o = hit.object; o && o !== state.houseGroup && !name; o = o.parent) name = o.userData?.name || o.name || null;
  const p = hit.point, rooms = sceneRooms();
  let room = null, index = null;
  rooms.forEach((r, i) => {
    if (p.y < r.y - 0.05 || p.y > r.y + (r.height ?? 2.6) + 0.4 || !insidePolygon([p.x, p.z], r.polygon)) return;
    if (!room || r.y > room.y) { room = r; index = i + 1; }
  });
  const storey = room ? storeys().findIndex((s) => Math.abs(s.y - room.y) < 0.01) + 1 : 0;
  const r2 = (v) => Math.round(v * 100) / 100;
  return { position: [r2(p.x), r2(p.y), r2(p.z)], object: name, kind, room: room?.name ?? null, room_index: index, storey: storey || null };
}

let picking = null;

function startPick(source) {
  endPick(null);
  const canvas = state.renderer.domElement;
  let down = null;
  // ahead of the orbit, the walk and the dollhouse: this click is the owner's answer, not a move
  const onDown = (e) => { down = [e.clientX, e.clientY]; e.stopImmediatePropagation(); };
  const onUp = (e) => {
    e.stopImmediatePropagation();
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) { down = null; return; }
    const rect = canvas.getBoundingClientRect();
    const locked = document.pointerLockElement === canvas; // the walk's crosshair
    endPick(locked ? pickAt(rect.left + rect.width / 2, rect.top + rect.height / 2) : pickAt(e.clientX, e.clientY));
  };
  const onKey = (e) => { if (e.key === "Escape") endPick(null); };
  canvas.addEventListener("pointerdown", onDown, true);
  canvas.addEventListener("pointerup", onUp, true);
  window.addEventListener("keydown", onKey, true);
  const cursor = canvas.style.cursor;
  canvas.style.cursor = "crosshair";
  picking = {
    source,
    off: () => {
      canvas.removeEventListener("pointerdown", onDown, true);
      canvas.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("keydown", onKey, true);
      canvas.style.cursor = cursor;
    },
  };
}

function endPick(point) {
  if (!picking) return;
  const { source, off } = picking;
  picking = null;
  off();
  try { source?.postMessage({ type: "house:picked", point }, "*"); } catch { /* noop */ }
}

let cameraTimer = 0, cameraSent = 0;
const lastPose = { p: new THREE.Vector3(Infinity, 0, 0), q: new THREE.Quaternion() };

/** Has the camera moved or turned since the last frame (an orbit, a glide, a jump into a room)? */
function cameraMoved() {
  const c = state.camera;
  if (c.position.distanceToSquared(lastPose.p) < 1e-6 && Math.abs(c.quaternion.dot(lastPose.q)) > 1 - 1e-8) return false;
  lastPose.p.copy(c.position);
  lastPose.q.copy(c.quaternion);
  return true;
}

/** The camera to the viewer, which gives it back to the next page it loads: at most every half
 * second while it moves (the walk eases on for a while: a wait for rest alone never came), and
 * once more when it stops. */
function reportCamera() {
  if (HEADLESS) return;
  const send = () => {
    cameraSent = performance.now();
    const c = state.camera, w = state.walk, r3 = (v) => Math.round(v * 1000) / 1000;
    const camera = w
      ? { walk: true, position: c.position.toArray().map(r3), yaw: r3(w.yaw) }
      : { walk: false, position: c.position.toArray().map(r3), target: state.controls.target.toArray().map(r3) };
    try { parent.postMessage({ type: "house:camera", camera }, "*"); } catch { /* noop */ }
  };
  clearTimeout(cameraTimer);
  if (performance.now() - cameraSent > 500) send();
  else cameraTimer = setTimeout(send, 400);
}

/** Back where the viewer was: walking in the same room, at the same spot and heading, or orbiting
 * from the same point around the same target. */
async function restoreCamera(c) {
  const pos = Array.isArray(c.position) && c.position.length === 3 ? c.position : null;
  if (!pos) return;
  if (c.walk) {
    // the room the walker stood in, or at the door of (a viewpoint is often on the threshold)
    const at2 = [pos[0], pos[2]];
    const room = sceneRooms()
      .filter((r) => pos[1] >= r.y && pos[1] <= r.y + (r.height ?? 2.6) + 0.5)
      .map((r) => ({ r, d: insidePolygon(at2, r.polygon) ? 0 : distanceToPolygon(at2, r.polygon) }))
      .filter((x) => x.d < 1.5)
      .sort((a, b) => a.d - b.d)[0]?.r;
    if (!room) return;
    const yaw = Number(c.yaw) || 0, at = [pos[0], pos[2]];
    await startWalk(room.name, { at, look: [at[0] - Math.sin(yaw) * 2, at[1] - Math.cos(yaw) * 2] });
    return;
  }
  if (!Array.isArray(c.target) || c.target.length !== 3) return;
  stopWalk();
  state.views.custom = { pos, target: new THREE.Vector3(...c.target) };
  await setView("custom");
}

async function startWalk(roomName, given = null) {
  endDollhouse();
  if (state.walk) walkLens(state.walk, state.camera);
  const rooms = sceneRooms();
  const room = rooms.find((r) => r.name === roomName)
    ?? rooms.find((r) => r.use === "hall")
    ?? [...rooms].sort((a, b) => b.area - a.area)[0];
  if (state.walk && room && Math.abs(room.y - state.walk.floorY) > 0.5) {
    // another storey: the walk finds its floor (and keeps the grids of the storeys it has been on)
    let cx = 0, cz = 0;
    for (const [x, z] of room.polygon) { cx += x / room.polygon.length; cz += z / room.polygon.length; }
    state.camera.position.set(cx, room.y + 0.02 + state.walk.eye, cz);
    state.walk.sync();
  }
  if (state.walk) {
    if (room) state.walk.jumpTo(room, given ?? givenView(room));
    return;
  }
  if (!HEADLESS) state.walkLog ??= { t0: performance.now(), last: performance.now(), steps: [] };
  const { Walk } = await walkModule();
  logWalk("import walk.js");
  // into the house behind a short fade (#55): the first room's light is captured and its storey's
  // programs made (what the background has not done yet, prepareWalk) before the picture comes back
  await fadeThrough(async () => {
    logWalk("veil");
    const camera = state.camera;
    if (room) {
      // stand in the room, at eye height above its floor, looking along it
      let cx = 0, cz = 0;
      for (const [x, z] of room.polygon) { cx += x / room.polygon.length; cz += z / room.polygon.length; }
      camera.position.set(cx, room.y + 0.02 + WALK_LENS.eye, cz);
      camera.lookAt(cx + 1, room.y + 1.5, cz);
    }
    state.savedFov = camera.fov;
    camera.fov = WALK_LENS.fov;
    camera.updateProjectionMatrix();
    state.controls.enabled = false;
    state.walk = new Walk({ camera, canvas: state.renderer.domElement, root: state.houseGroup, renderer: state.renderer, eye: WALK_LENS.eye,
      onChange: () => { state.needsRender = true; } });
    logWalk("walk grid");
    if (room) state.walk.jumpTo(room, given ?? givenView(room));
    logWalk("viewpoint");
    window.__walk = state.walk; // debugging
    if (!PRESENTATION) setIndoorPrograms(true);
    if (!HEADLESS) {
      if (GLASS === "alpha") seeThroughGlass(state.scene); // a model that arrived after the first frame
      await prepareWalk(room?.y ?? null);
      renderFrame(); // the room's own light (its captures)
      logWalk("first frame");
      state.frameCheckSkip = Math.max(state.frameCheckSkip ?? 0, 2); // the next frame may still be slow: not the machine
    }
    state.needsRender = true;
  }, state.walkLog);
  closeWalkLog();
  try { parent.postMessage({ type: "house:walking", on: true }, "*"); } catch { /* noop */ }
}

// The walk made ready in the background (#148). What the first Walk click needs (the house merged, its
// materials compiled for the indoor light: on the owner's house on a T4, 136 programs, 36 s of a 39 s black
// veil; the first storey's rooms captured) is done while the camera rests outdoors (PREP.rest ms without a
// frame), in slices of about PREP.budget ms between frames: none while it moves, and the outside draws as
// before (the patched materials keep the outside's programs, setIndoorPrograms; a merged mesh is used only
// once all are made and uploaded). A click before it is done finishes the entry storey's part behind the
// veil, with its progress (prepareWalk); the rest goes on in the background, walking too. The programs are
// compiled with KHR_parallel_shader_compile, in the background one object's at a time, the next once they
// are linked: the browser links on its GPU thread (about 0.35 s a program on a T4), and a frame drawn behind
// a backlog of them waits for all of it.
const PREP_LAYER = 28; // what the preparation draws on its own: the merged meshes before they are used, a program's first draw (29: the height maps, 30: merged meshes, 31: the walk grids)

function prepState() {
  return (state.prep ??= { started: performance.now(), finished: null, failed: null, gen: null, wait: null, rush: false, work: 0, slices: 0, longest: 0, slow: [], log: [],
    setup: false, reps: [], repKeys: new Map(), compiled: 0, compiledOut: 0, compileMs: 0, longestCompile: 0, programs: 0, ready: 0, pending: [], fences: [], warmed: 0 });
}

/** A slice of the preparation, from the loop when it draws nothing: the camera at rest, outdoors or walking. */
function prepTick() {
  if (!PREP.on || HEADLESS || !state.ready || !state.houseGroup || state.preparing) return;
  if (performance.now() - (state.lastDraw ?? 0) < PREP.rest || state.dollhouse || state.tour?.running || picking || state.studyBusy) return;
  const p = prepState();
  if (!state.walk && state.probes?.size && state.probesKey !== lightKey()) dropProbes();
  if (p.finished) return;
  if (p.wait) {
    if (!p.wait()) return;
    p.wait = null;
  }
  p.gen ??= prepareSteps(entryStorey());
  const t0 = performance.now(), counts = FRAME_LOG && gpuCounts(), steps = FRAME_LOG && new Set();
  try {
    for (;;) {
      const s0 = performance.now(), before = gpuCounts();
      const { value, done } = p.gen.next();
      slowStep(p, performance.now() - s0, value, before);
      steps?.add(typeof value === "string" ? value : value?.step ?? "end");
      if (done) {
        p.gen = null;
        p.finished = performance.now();
        break;
      }
      if (value?.wait) {
        p.wait = value.wait;
        break;
      }
      if (performance.now() - t0 >= PREP.budget) break;
    }
  } catch (err) {
    p.gen = null;
    p.failed = String(err?.message ?? err);
    p.finished = performance.now();
    console.warn(`housekit: the walk's preparation stopped: ${p.failed}`);
  }
  const dt = performance.now() - t0;
  p.work += dt;
  p.slices += 1;
  p.longest = Math.max(p.longest, dt);
  if (FRAME_LOG) {
    // ?framelog=1: each slice, when and what it did, beside the frames (__house.walkPrep.background.log)
    p.log.push([Math.round(t0), Math.round(dt), [...steps].join(" "), ...gpuCounts().map((n, i) => n - counts[i])]);
    if (p.log.length > 2000) p.log.splice(0, 1000);
  }
  // the next frame may wait for the GPU thread to translate what this slice compiled: not the machine
  state.frameCheckSkip = Math.max(state.frameCheckSkip ?? 0, 1);
}

/**
 * The slowest steps of the background (debugging, __house.walkPrep): the frame they could have held up, with
 * the programs, textures and geometries they added.
 */
function slowStep(p, ms, value, before) {
  if (ms < 30) return;
  const added = gpuCounts().map((n, i) => n - before[i]);
  p.slow.push([Math.round(ms), typeof value === "string" ? value : value?.step ?? "end", ...added]);
  p.slow.sort((a, b) => b[0] - a[0]);
  p.slow.length = Math.min(p.slow.length, 12);
}

function gpuCounts() {
  const { info } = state.renderer;
  return [info.programs?.length ?? 0, info.memory.textures, info.memory.geometries];
}

/** The storey a walk most likely starts on (startWalk's default room), or the walker's. */
function entryStorey() {
  const rooms = sceneRooms();
  const here = state.walk ? cameraRoom(state.camera) : null;
  const room = here ?? rooms.find((r) => r.use === "hall") ?? [...rooms].sort((a, b) => b.area - a.area)[0];
  return room?.y ?? null;
}

/**
 * The preparation in steps: the merge, the patches, the walk's programs of storey `first` and of what is in
 * no room (the shell, the outside), the rooms' captures of storey `first`; then the other storeys' programs
 * and captures, the programs of the way out, each program drawn once. `rest` false: storey `first` only,
 * with what the camera has in view (another storey through a stairwell). Each step done is not done again
 * (another generator takes over where one was dropped); a step may ask to wait ({ wait }: a GPU fence,
 * programs still linking, pixels on their way back).
 */
function* prepareSteps(first, { rest = true } = {}) {
  const p = state.prep;
  yield* mergeSteps();
  if (!p.setup) {
    walkModule().catch(() => {}); // fetched now: the click does not wait for it
    boxProjectHouse();
    makeMirrors();
    yield "setup";
    if (PRESENTATION && INDOOR.probe) {
      yield* compileProbeSteps();
      probeKit();
      yield "probe kit";
    }
    yield { wait: () => state.walkModule !== undefined, step: "setup" };
    if (state.walkModule) yield { wait: compileWalkPrograms(), step: "setup" };
    p.setup = true;
  }
  listReps(); // again at each start: what arrived since (the surroundings switched, a model loaded late)
  yield "list";
  const others = [...new Set(sceneRooms().map((r) => r.y))].filter((y) => y !== first);
  const captures = PRESENTATION && INDOOR.probe;
  const entry = p.reps.filter((r) => r.storeys.has(first) || r.storeys.has(null));
  yield* compileSteps(entry);
  if (!rest) yield* compileSteps(repsInView());
  else yield* warmSteps(entry);
  if (captures && first !== null) yield* captureSteps(first);
  if (!rest) return;
  yield* compileSteps(p.reps);
  yield* warmSteps(p.reps);
  if (captures) for (const y of others) yield* captureSteps(y);
  yield* compileSteps(p.reps, { out: true });
}

/**
 * One object per material and kind of object (instanced, skinned, its attributes: what changes a program),
 * with the storeys whose rooms have it (null: in no room, the shell and the outside), as the walk draws them.
 * Those not listed yet are added to state.prep.reps.
 */
function listReps() {
  const { scene, camera } = state;
  const reps = state.prep.repKeys, list = state.prep.reps;
  const storeyOf = new Map();
  for (const { y, meshes } of meshesByRoom().values()) for (const o of meshes) storeyOf.set(o, y);
  const shown = (o) => { for (let a = o; a; a = a.parent) if (!a.visible) return false; return true; };
  scene.traverse((o) => {
    if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || !o.layers.test(camera.layers) || !shown(o)) return;
    const kind = repKind(o);
    const y = storeyOf.get(o) ?? null;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m) continue;
      const k = `${m.uuid}|${kind}`;
      if (reps.has(k)) reps.get(k).storeys.add(y);
      else {
        reps.set(k, { object: o, storeys: new Set([y]), done: false, out: false, warm: false });
        list.push(reps.get(k));
      }
    }
  });
}

/** What of an object besides its material makes its program (instanced, skinned, its attributes). */
function repKind(o) {
  const g = o.geometry;
  return [o.isInstancedMesh ? `i${o.instanceColor ? "c" : ""}${o.morphTexture ? "m" : ""}` : "", o.isBatchedMesh ? "b" : "", o.isSkinnedMesh ? "s" : "",
    o.isPoints ? "p" : "", g ? Object.keys(g.attributes).sort().join(",") : "", g?.attributes.color?.itemSize ?? "", g ? Object.keys(g.morphAttributes).join(",") : ""].join("|");
}

/** The objects listed (listReps) that the camera has in its frustum: what its next frame draws. */
function repsInView() {
  const { scene, camera } = state;
  camera.updateMatrixWorld();
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const found = new Set();
  scene.traverseVisible((o) => {
    if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || !o.layers.test(camera.layers)) return;
    if (o.frustumCulled && !(o.isSprite ? frustum.intersectsSprite(o) : frustum.intersectsObject(o))) return;
    const kind = repKind(o);
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      const r = m && state.prep.repKeys.get(`${m.uuid}|${kind}`);
      if (r) found.add(r);
    }
  });
  return [...found];
}

/**
 * The walk's programs of `reps`, or with `out` those of the way out (outdoors by day, the walk's patches
 * off: mostly the outside's own already), compiled one object at a time in the background, eight at a time
 * behind the veil.
 */
function* compileSteps(reps, { out = false } = {}) {
  const p = state.prep, { renderer, scene, camera } = state;
  // renderer.compile(holder, camera, scene): these objects' materials, with the scene's lights, fog and environment
  const holder = { objects: [], traverse(fn) { for (const o of this.objects) fn(o); }, traverseVisible() {} };
  const flag = out ? "out" : "done";
  // by the clipping planes they are drawn with: a batch is compiled with one clipping state
  const todo = reps.filter((r) => !r[flag]).map((r) => [clipsOf(r.object), r]).sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < todo.length;) {
    const clips = todo[i][0];
    let end = Math.min(todo.length, i + (p.rush ? 8 : 1));
    for (let j = i + 1; j < end; j++) if (todo[j][0] !== clips) end = j;
    const batch = todo.slice(i, (i = end)).map(([, r]) => r);
    const before = renderer.info.programs.length, t0 = performance.now();
    holder.objects = batch.map((r) => r.object);
    clipState(clips);
    (out ? withOutdoorVariant : withIndoorVariant)(() => renderer.compile(holder, camera, scene));
    const dt = performance.now() - t0;
    p.compileMs += dt;
    p.longestCompile = Math.max(p.longestCompile, dt);
    for (const r of batch) r[flag] = true;
    if (out) p.compiledOut += batch.length;
    else p.compiled += batch.length;
    const made = renderer.info.programs.slice(before);
    if (!made.length) {
      yield "compile";
      continue;
    }
    p.programs += made.length;
    p.pending.push(...made);
    const fence = gpuFence();
    p.fences.push({ done: fence, n: made.length });
    // in the background, the next batch once these are linked (T4: orbiting after a rest that had sent eight
    // at once, frames of 200-900 ms)
    yield p.rush ? "compile" : { wait: () => fence() && made.every((q) => !q.program || q.isReady()), step: "compile" };
  }
  yield { wait: programsReady, step: "compile" };
}

/** Whether every program the preparation compiled is ready to draw (only asked once the browser has translated them all). */
function programsReady() {
  const p = state.prep;
  while (p.fences.length && p.fences[0].done()) p.ready += p.fences.shift().n;
  if (p.fences.length) return false;
  while (p.pending.length && (!p.pending[0].program || p.pending[0].isReady())) p.pending.shift(); // (no program: released since)
  return !p.pending.length;
}

/** A fence after the commands sent so far: done() once the GPU thread has run them (it does not wait for it). */
function gpuFence() {
  const gl = state.renderer.getContext();
  const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!sync) return () => true;
  gl.flush();
  let signalled = false;
  return () => {
    if (!signalled && gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED) {
      signalled = true;
      gl.deleteSync(sync);
    }
    return signalled;
  };
}

/** The rooms of storey `y` captured, a bounce per step, and the storey's exposure. */
function* captureSteps(y) {
  const p = state.prep;
  state.probes ??= new Map();
  state.storeyLight ??= new Map();
  if (state.storeyLight.has(y)) return;
  for (const r of sceneRooms().filter((q) => q.y === y)) {
    const key = `${r.name}@${r.y}`;
    if (state.probes.has(key)) continue;
    const steps = probeSteps(r, { fine: !p.rush });
    let step = steps.next();
    try {
      while (!step.done) {
        yield step.value;
        step = steps.next();
      }
    } finally {
      if (!step.done) steps.return();
    }
    if (state.probes.has(key)) step.value.env?.dispose(); // the walk reached the storey first
    else {
      if (!state.probes.size) state.probesKey = lightKey();
      state.probes.set(key, step.value);
    }
    yield "meter";
  }
  if (!state.storeyLight.has(y)) settleStorey(y);
}

/**
 * Each program of `reps` drawn once, with the walk's light, into a small target: a driver may finish a
 * program only at its first draw (ANGLE on D3D), and that draw sends the object's buffers and textures to
 * the GPU, which the captures would otherwise wait for.
 */
function* warmSteps(reps) {
  const p = state.prep, { renderer } = state;
  if (!state.composer) return; // the frames go to the canvas: nothing here to draw them like
  const todo = reps.filter((r) => !r.warm);
  for (let i = 0; i < todo.length; i += 4) {
    const batch = todo.slice(i, i + 4).map((r) => r.object);
    // their textures first, one per step: a large one is a slice of its own
    for (const o of batch) {
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        for (const t of Object.values(m ?? {})) {
          if (!t?.isTexture || t.isRenderTargetTexture || !t.version || renderer.properties.get(t).__version === t.version) continue;
          renderer.initTexture(t);
          yield "texture";
        }
      }
    }
    withIndoorVariant(() => drawOnly(batch));
    for (const r of todo.slice(i, i + 4)) r.warm = true;
    p.warmed += batch.length;
    yield "warm";
  }
}

/**
 * `fn` run with the scene as the walk draws it indoors (for what makes a program: a probe's environment, the
 * lamps' stand-ins, the walk's patches, the composer's linear target), then as it was.
 */
function withIndoorVariant(fn) {
  const { renderer, scene } = state;
  const shown = lampPools()[0]?.slots[0]?.light.visible ?? null;
  const saved = { environment: scene.environment, target: renderer.getRenderTarget(), programs: Boolean(state.indoorPrograms) };
  if (PRESENTATION && INDOOR.probe) scene.environment = probeKit().black;
  setIndoorPrograms(true);
  if (shown !== null) showStandIns(true);
  if (state.composer) renderer.setRenderTarget(prepDraw().target);
  try {
    return fn();
  } finally {
    scene.environment = saved.environment;
    setIndoorPrograms(saved.programs);
    if (shown !== null) showStandIns(shown);
    renderer.setRenderTarget(saved.target);
  }
}

/** `fn` run with the scene as the walk leaves it, outdoors by day (the sky's environment, no stand-ins, no patches); then as it was. */
function withOutdoorVariant(fn) {
  const { renderer } = state;
  const saved = { target: renderer.getRenderTarget(), programs: Boolean(state.indoorPrograms) };
  setIndoorPrograms(false);
  if (state.composer) renderer.setRenderTarget(prepDraw().target);
  try {
    return asOutdoors(!daylight(), fn);
  } finally {
    setIndoorPrograms(saved.programs);
    renderer.setRenderTarget(saved.target);
  }
}

function prepDraw() {
  return (state.prepDraw ??= { target: new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }), camera: new THREE.PerspectiveCamera(),
    material: new THREE.MeshBasicMaterial({ fog: false }) });
}

/**
 * Only `objects` drawn (each whole, wherever it is), with the scene's lights, into a small target: their
 * programs' first draw, their buffers uploaded. `override`: with one plain material (the buffers only).
 */
function drawOnly(objects, { override = false } = {}) {
  const { renderer, scene } = state;
  const d = prepDraw();
  d.camera.layers.set(PREP_LAYER);
  const marked = [], culled = [];
  if (!override) {
    scene.traverseVisible((o) => {
      if (o.isLight && o.layers.isEnabled(0) && !o.layers.isEnabled(PREP_LAYER)) {
        o.layers.enable(PREP_LAYER);
        marked.push(o);
      }
    });
  }
  for (const o of objects) {
    if (!o.layers.isEnabled(PREP_LAYER)) {
      o.layers.enable(PREP_LAYER);
      marked.push(o);
    }
    if (o.frustumCulled) {
      o.frustumCulled = false;
      culled.push(o);
    }
  }
  const saved = { target: renderer.getRenderTarget(), override: scene.overrideMaterial, background: scene.background, shadows: renderer.shadowMap.needsUpdate };
  renderer.shadowMap.needsUpdate = false;
  if (override) {
    scene.overrideMaterial = d.material;
    scene.background = null;
  }
  renderer.setRenderTarget(d.target);
  try {
    renderer.render(scene, d.camera);
  } finally {
    renderer.setRenderTarget(saved.target);
    scene.overrideMaterial = saved.override;
    scene.background = saved.background;
    renderer.shadowMap.needsUpdate = saved.shadows;
    for (const o of marked) o.layers.disable(PREP_LAYER);
    for (const o of culled) o.frustumCulled = true;
  }
}

/** walk.js, imported once (the preparation fetches it before the click). */
function walkModule() {
  state.walkImport ??= import("./walk.js").then((m) => (state.walkModule = m), (err) => {
    state.walkImport = null;
    state.walkModule = null;
    throw err;
  });
  return state.walkImport;
}

/** What the rooms' captures depend on outside the house: the sun, the sky, the surroundings drawn (their shadows). */
function lightKey() {
  const { sun } = state;
  const at = state.accumulate?.sunBase ?? sun?.position;
  const sky = captureSky();
  return [at ? at.toArray().map((v) => v.toFixed(3)).join(",") : "", sun?.intensity ?? "", sun?.color.getHexString() ?? "", sky.env?.uuid ?? "",
    sky.envIntensity ?? "", state.context?.mode ?? "", state.context?.roofs ?? "", state.context?.group?.visible ?? ""].join("|");
}

/**
 * The rooms' captures dropped (the light changed since): the background, or the next walk, captures them
 * again. The objects are listed again too (the surroundings switched: other objects); the programs made stay.
 */
function dropProbes() {
  for (const q of state.probes?.values() ?? []) q.env?.dispose();
  state.probes?.clear();
  state.storeyLight?.clear();
  state.probesKey = null;
  const p = state.prep;
  if (p) {
    p.gen?.return();
    Object.assign(p, { gen: null, wait: null, finished: null });
  }
}

/**
 * Behind the veil, what the walk on storey `y` needs and the background has not done yet (#148): the merge,
 * the walk's programs (all at once, compiled in parallel), the storey's rooms' captures; the veil says how
 * far it is. The rest goes on in the background (?prep=0: none, as up to v47; the other storeys are
 * captured when the walk reaches them).
 */
async function prepareWalk(y) {
  if (HEADLESS) return;
  const { renderer } = state;
  if (!state.indoor && state.probes?.size && state.probesKey !== lightKey()) dropProbes();
  const p = prepState();
  p.gen?.return();
  p.gen = null;
  p.wait = null;
  const t0 = performance.now(), programs = renderer.info.programs.length;
  const job = state.mergeJob;
  const base = { merge: state.mergedGroup ? 1 : job ? (job.next + job.uploaded) / Math.max(1, job.groups.length * 2) : 0, setup: p.setup,
    ready: p.ready, programs: p.programs, probes: state.probes?.size ?? 0 };
  const rooms = PRESENTATION && INDOOR.probe && !state.storeyLight?.has(y) ? sceneRooms().filter((r) => r.y === y && !state.probes?.has(`${r.name}@${r.y}`)).length : 0;
  const progress = () => {
    const merge = state.mergedGroup ? 1 : state.mergeJob ? (state.mergeJob.next + state.mergeJob.uploaded) / Math.max(1, state.mergeJob.groups.length * 2) : 0;
    const total = (1 - base.merge) * 3 + (base.setup ? 0 : 1) + (p.programs - base.programs) + rooms * 1.2;
    const done = (merge - base.merge) * 3 + (p.setup && !base.setup ? 1 : 0) + Math.min(p.ready - base.ready, p.programs - base.programs) +
      Math.min(rooms, (state.probes?.size ?? 0) - base.probes) * 1.2;
    return total > 0 ? Math.max(0, Math.min(1, done / total)) : 1;
  };
  const say = () => {
    if (state.veilText && performance.now() - t0 > 250) state.veilText.textContent = `Preparing the walk… ${Math.floor(progress() * 100)} %`;
  };
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
  const gen = prepareSteps(y, { rest: false });
  state.preparing = true;
  p.rush = true;
  let painted = performance.now(), phase = null;
  const phaseOf = (v) => ({ upload: "merge", "probe kit": "setup", bounce: "capture", meter: "capture", texture: "warm" })[v] ?? v;
  try {
    for (;;) {
      const { value, done } = gen.next();
      const now = typeof value === "string" ? value : value?.step ?? null;
      if (phase && (done || phaseOf(now) !== phase)) logWalk(`prepare: ${phase}`);
      phase = done ? null : phaseOf(now);
      if (done) break;
      if (value?.wait) {
        while (!value.wait()) {
          say();
          await frame();
        }
      }
      if (performance.now() - painted > 120) {
        say();
        await frame();
        painted = performance.now();
      }
    }
  } catch (err) {
    console.warn(`housekit: the walk's preparation failed: ${err?.message ?? err}`);
  } finally {
    p.rush = false;
    state.preparing = false;
    if (state.veilText) state.veilText.textContent = "";
  }
  state.precompile = { programs: [programs, renderer.info.programs.length], ms: Math.round(performance.now() - t0), background: Boolean(p.finished) };
  logWalk("prepare");
}

/** The background's progress: each task's share done (merge, patches, programs, captures, first draws), weighted by its rough cost. */
function prepProgress() {
  const p = state.prep;
  const job = state.mergeJob;
  const rooms = PRESENTATION && INDOOR.probe ? sceneRooms() : [];
  const reps = p.reps?.length ?? 0;
  const tasks = [
    ["merge", 1, state.mergedGroup ? 1 : job ? (job.next + job.uploaded) / Math.max(1, job.groups.length * 2) : 0],
    ["setup", 0.5, p.setup ? 1 : 0],
    ["programs", 6, reps ? Math.min(1, p.compiled / reps) : 0],
    ["way out", 1, reps ? Math.min(1, p.compiledOut / reps) : 0],
    ["captures", 0.4 * rooms.length, rooms.length ? Math.min(1, (state.probes?.size ?? 0) / rooms.length) : 1],
    ["draws", 1, !state.composer ? 1 : reps ? Math.min(1, p.warmed / reps) : 0],
  ];
  const total = tasks.reduce((a, t) => a + t[1], 0);
  const done = p.finished ? total : tasks.reduce((a, t) => a + t[1] * t[2], 0);
  return { done, total, tasks: tasks.map(([name, , f]) => [name, Math.round(f * 100)]) };
}

/** `fn` run with the scene lit as outdoors (the sky's environment), the lamps' stand-ins drawn or not; then as it was. */
function asOutdoors(lamps, fn) {
  const { scene } = state;
  const env = scene.environment, shown = lampPools()[0]?.slots[0]?.light.visible ?? true;
  if (state.outdoor) scene.environment = state.outdoor.env;
  showStandIns(lamps);
  try {
    return fn();
  } finally {
    scene.environment = env;
    showStandIns(shown);
  }
}

/**
 * The programs of the house seen from outdoors with its lamps lit, made in the background (#147): the sun
 * study's evening lights the windows again, which by day nothing draws (placeLampStandIns).
 */
function precompileLamps() {
  if (state.lampsPrecompiled || HEADLESS || !lampPools().length || !state.renderer?.compileAsync) return;
  state.lampsPrecompiled = true;
  const { renderer, scene, camera, composer } = state;
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(composer ? composer.renderTarget1 : null);
  asOutdoors(true, () => renderer.compileAsync(scene, camera))
    .catch((err) => console.warn(`housekit: precompile: ${err?.message ?? err}`));
  renderer.setRenderTarget(previous);
}

/**
 * The dollhouse (#62): storey `index` (storeys(), 0-based) seen from above, everything over it
 * hidden (its ceilings, the slab above, the storeys above, the roof: no clipping plane, which would
 * recompile every material; the walls keep their full height), the orbit centred on it. Hovering a room names it; a click on a
 * room walks into it. setView and the walk end it.
 */
function showDollhouse(index) {
  const s = storeys()[index];
  if (!s || !state.houseGroup) return false;
  stopTour();
  stopWalk();
  endDollhouse();
  // what starts above head height is over the storey (its ceilings, the slab and storeys above, the
  // pendants): a fixed cut rather than the ceiling, so a split level is cut under the next level's
  // floor too; the roof over it goes, so an attic opens
  const cutY = s.y + 1.7;
  const isRoof = (o) => (Array.isArray(o.material) ? o.material : [o.material]).some((m) => m?.userData?.role === "roof" || m?.userData?.finish === "roof-tiles");
  // the scene as built, not the walk's merged meshes (a merged tile can span two storeys)
  const unmerged = [];
  if (state.mergedGroup) {
    state.mergedGroup.visible = false;
    state.houseGroup.traverse((o) => { if (o.userData?.mergedInto) { o.layers.enable(0); unmerged.push(o); } });
  }
  const hidden = [], box = new THREE.Box3();
  state.houseGroup.traverse((o) => {
    if (!o.isMesh || !o.visible || !o.layers.isEnabled(0)) return;
    box.setFromObject(o);
    if (box.min.y > cutY || (box.max.y > cutY && (isRoof(o) || (box.max.y > cutY + 0.3 && facingUp(o) > 0.35)))) {
      o.visible = false;
      hidden.push(o);
    }
  });
  const rooms = s.plan.userData.rooms.map((r) => ({ ...r, y: s.y }));
  let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of rooms) for (const [x, z] of r.polygon) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  const c = new THREE.Vector3((x0 + x1) / 2, s.y, (z0 + z1) / 2), size = Math.max(x1 - x0, z1 - z0, 4);
  const { camera, controls } = state;
  camera.fov = DEFAULT_FOV;
  camera.updateProjectionMatrix();
  // from above, a little from the south: the rooms read like a plan, the walls and the furniture stand
  const dist = (size / 2 / Math.tan(THREE.MathUtils.degToRad(DEFAULT_FOV) / 2)) * 1.15;
  camera.position.set(c.x, c.y + dist * 0.92, c.z + dist * 0.4);
  controls.target.copy(c);
  controls.maxPolarAngle = Math.PI / 2.6;
  controls.update();
  const label = Object.assign(document.createElement("div"), {});
  label.style.cssText = "position:fixed;pointer-events:none;z-index:6;font:13px/1.2 system-ui,sans-serif;padding:3px 8px;border-radius:10px;background:rgba(20,20,20,.7);color:#fff;display:none";
  document.body.append(label);
  const canvas = state.renderer.domElement, ray = new THREE.Raycaster(), floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), -s.y), hit = new THREE.Vector3();
  const roomAt = (e) => {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    return ray.ray.intersectPlane(floor, hit) ? rooms.find((q) => insidePolygon([hit.x, hit.z], q.polygon)) : null;
  };
  let down = null;
  const move = (e) => {
    const r = roomAt(e);
    label.style.display = r ? "block" : "none";
    if (r) { label.textContent = r.name; label.style.left = `${e.clientX + 12}px`; label.style.top = `${e.clientY + 12}px`; }
  };
  const press = (e) => { down = [e.clientX, e.clientY]; };
  const release = (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
    const r = roomAt(e);
    if (r) startWalk(r.name).catch((err) => recordError(err?.message ?? err));
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerdown", press);
  canvas.addEventListener("pointerup", release);
  state.dollhouse = { index, hidden, unmerged, label, off: () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerdown", press);
    canvas.removeEventListener("pointerup", release);
  } };
  if (PRESENTATION) setExposureTarget(exposureOutside());
  state.renderer.shadowMap.needsUpdate = true; // the hidden storeys and roof no longer shade it
  state.needsRender = true;
  state.accumulate?.reset();
  try { parent.postMessage({ type: "house:dollhouse", index }, "*"); } catch { /* noop */ }
  return true;
}

/**
 * How much of a mesh faces up or down rather than sideways: its triangles' |normal.y| weighted by
 * their area, in the world. A sloped or flat cover (an attic's lined roof, a slab) is near 1; walls,
 * a gable or a wardrobe are near 0 (#62).
 */
function facingUp(o) {
  const g = o.geometry, pos = g?.attributes?.position;
  if (!pos || pos.count > 300000) return 0;
  const idx = g.index, n = idx ? idx.count : pos.count;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), m = o.matrixWorld;
  let up = 0, all = 0;
  for (let i = 0; i + 2 < n; i += 3) {
    const [ia, ib, ic] = idx ? [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)] : [i, i + 1, i + 2];
    a.fromBufferAttribute(pos, ia).applyMatrix4(m);
    b.fromBufferAttribute(pos, ib).applyMatrix4(m).sub(a);
    c.fromBufferAttribute(pos, ic).applyMatrix4(m).sub(a);
    b.cross(c);
    const area = b.length();
    all += area;
    up += Math.abs(b.y);
  }
  return all > 0 ? up / all : 0;
}

function endDollhouse() {
  const d = state.dollhouse;
  if (!d) return;
  for (const o of d.hidden) o.visible = true;
  for (const o of d.unmerged) o.layers.set(MERGED_LAYER);
  if (state.mergedGroup) state.mergedGroup.visible = true;
  d.off();
  d.label.remove();
  state.controls.maxPolarAngle = Math.PI / 2 - 0.02;
  state.dollhouse = null;
  if (PRESENTATION && !state.indoor) setExposureTarget(exposureOutside());
  state.renderer.shadowMap.needsUpdate = true;
  state.needsRender = true;
  try { parent.postMessage({ type: "house:dollhouse", index: null }, "*"); } catch { /* noop */ }
}

// The guided tour (#57): pause: seconds held in each room; skip: the uses it does not visit
const TOUR = { pause: 3, skip: new Set(["storage", "stair", "technical", "garage"]) };

/**
 * The rooms the tour visits, in order: one flat after the other (the flat in a room's name, after or
 * before its dash: "Salon — Appartement 1", "App. 1 — Salon"), storey by storey from the lowest; on
 * each storey the hall and the day rooms first (hall, living, dining, kitchen), then the others nearest first.
 */
function tourStops() {
  const rooms = sceneRooms().filter((r) => !TOUR.skip.has(r.use ?? ""));
  const flatOf = (r) => (roomNameParts(r.name).flat ?? /\s-\s([^—–]+)$/.exec(r.name)?.[1] ?? "").replace(/,.*$/, "").trim();
  const day = ["hall", "living", "kitchen-living", "dining", "kitchen"];
  const centre = (r) => r.polygon.reduce(([x, z], [a, b]) => [x + a / r.polygon.length, z + b / r.polygon.length], [0, 0]);
  const out = [];
  for (const flat of [...new Set(rooms.map(flatOf))]) {
    const mine = rooms.filter((r) => flatOf(r) === flat);
    let at = null;
    for (const y of [...new Set(mine.map((r) => r.y))].sort((a, b) => a - b)) {
      const level = mine.filter((r) => r.y === y);
      const first = level.filter((r) => day.includes(r.use)).sort((a, b) => day.indexOf(a.use) - day.indexOf(b.use));
      for (const r of first) { out.push(r); at = centre(r); }
      const rest = level.filter((r) => !first.includes(r));
      while (rest.length) {
        if (at) rest.sort((a, b) => Math.hypot(...centre(a).map((v, i) => v - at[i])) - Math.hypot(...centre(b).map((v, i) => v - at[i])));
        const r = rest.shift();
        out.push(r);
        at = centre(r);
      }
    }
  }
  return out;
}

/** The tour: from room to room (goToRoom: a glide, or a fade), TOUR.pause seconds in each, until the last or until stopped. */
async function startTour() {
  if (state.tour?.running) return;
  const stops = tourStops();
  if (!stops.length) return;
  const tour = (state.tour = { running: true, stops, i: 0 });
  // the visitor taking over (a key, a click, the wheel) ends it
  tour.stop = () => stopTour();
  for (const t of ["keydown", "pointerdown", "wheel"]) window.addEventListener(t, tour.stop, { capture: true });
  const say = () => { try { parent.postMessage({ type: "house:tour", on: tour.running, room: stops[tour.i]?.name ?? null, index: tour.i, total: stops.length }, "*"); } catch { /* noop */ } };
  for (; tour.i < stops.length && tour.running; tour.i++) {
    say();
    if (state.walk) await goToRoom(stops[tour.i].name);
    else await startWalk(stops[tour.i].name);
    for (let t = 0; t < TOUR.pause * 1000 && tour.running; t += 100) await new Promise((done) => setTimeout(done, 100));
  }
  if (tour.i >= stops.length) tour.i = stops.length - 1;
  stopTour();
}

function stopTour() {
  const tour = state.tour;
  if (!tour?.running) return;
  tour.running = false;
  for (const t of ["keydown", "pointerdown", "wheel"]) window.removeEventListener(t, tour.stop, { capture: true });
  try { parent.postMessage({ type: "house:tour", on: false, room: tour.stops[tour.i]?.name ?? null, index: tour.i, total: tour.stops.length }, "*"); } catch { /* noop */ }
}

// Going from room to room (#55): glideMax: seconds a glide may last, else a fade; fade: seconds to
// black and back
const TRANSITION = { glideMax: 6, fade: 0.3 };

/**
 * To a room's viewpoint the way the viewer's "Go to a room" (and the tour) asks for it: walking
 * there (a glide) when it is on this storey, in this flat and at most TRANSITION.glideMax seconds
 * away; else through a fade to black, behind which the walk changes storey and the room's light is
 * captured and settled. Starts the walk when it is not on. Resolves once there: "glide" or "fade"
 * (false: no such room).
 */
async function goToRoom(roomName) {
  const room = sceneRooms().find((r) => r.name === roomName);
  if (!room) return false;
  if (!state.walk) {
    await startWalk(roomName);
    return "fade";
  }
  const w = state.walk;
  walkLens(w, state.camera);
  const given = givenView(room);
  if (Math.abs(room.y - w.floorY) < 0.5) {
    const v = w.viewpoint(room, given);
    const plan = v && w.plan(v.at[0], v.at[1]);
    if (v && (!plan || (plan.reaches && plan.duration <= TRANSITION.glideMax))) {
      w.goTo(v.at[0], v.at[1], { yaw: v.yaw, pitch: 0 }, plan); // no plan: already there, only turns
      state.needsRender = true;
      await new Promise((done) => {
        const wait = () => (w.gliding && state.walk === w ? requestAnimationFrame(wait) : done());
        requestAnimationFrame(wait);
      });
      return "glide";
    }
  }
  await fadeThrough(async () => {
    if (Math.abs(room.y - w.floorY) >= 0.5) {
      // onto the other storey: the walk finds its floor (its grids are kept once worked out)
      let cx = 0, cz = 0;
      for (const [x, z] of room.polygon) { cx += x / room.polygon.length; cz += z / room.polygon.length; }
      state.camera.position.set(cx, room.y + 0.02 + w.eye, cz);
      w.sync();
      w.jumpTo(room, given);
      await prepareWalk(room.y);
    } else w.jumpTo(room, given);
  });
  return "fade";
}

/**
 * `change()` behind a short fade to black: the page goes black, the change happens, the new place is
 * drawn (its rooms captured, the exposure and the lamps set at once rather than gliding there), then
 * the picture comes back.
 */
async function fadeThrough(change, log = null) {
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
  const settle = () => {
    if (state.exposureTarget !== undefined) applyExposure(state.exposureTarget);
    if (state.balancePass && state.balanceTarget) state.balancePass.uniforms.gain.value.copy(state.balanceTarget);
    for (const L of lampPools()) L.at = null; // the next frame places the lamps at once
  };
  if (HEADLESS) {
    await change();
    settle();
    return;
  }
  if (!state.veil) {
    state.veil = document.createElement("div");
    state.veil.style.cssText = `position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;z-index:5;transition:opacity ${TRANSITION.fade}s ease;display:flex;align-items:center;justify-content:center`;
    state.veilText = document.createElement("div");
    state.veilText.style.cssText = "color:#fff;font:13px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:0.02em;opacity:0.85;font-variant-numeric:tabular-nums";
    state.veil.append(state.veilText);
    document.body.append(state.veil);
  }
  state.veilText.textContent = "";
  const veil = state.veil;
  veil.style.opacity = "1";
  await new Promise((done) => setTimeout(done, TRANSITION.fade * 1000));
  await change();
  state.needsRender = true;
  await frame(); // the first frame captures the new storey's rooms: the light is right after it
  if (log) logWalk("frame 1");
  settle();
  state.needsRender = true;
  await frame();
  await frame();
  if (log) {
    logWalk("frames 2-3");
    log.picture = Math.round(performance.now() - log.t0);
  }
  veil.style.opacity = "0";
  await new Promise((done) => setTimeout(done, TRANSITION.fade * 1000));
  if (log) logWalk("veil gone");
}

/** A step of the first walk's timeline (#148): the time since the last one, since the click, the programs made so far. */
function logWalk(step) {
  const log = state.walkLog;
  if (!log || log.total !== undefined) return;
  const now = performance.now();
  log.steps.push({ step, ms: Math.round(now - log.last), at: Math.round(now - log.t0), programs: state.renderer?.info.programs?.length ?? 0 });
  log.last = now;
}

function closeWalkLog() {
  const log = state.walkLog;
  if (log && log.total === undefined) log.total = Math.round(performance.now() - log.t0);
}

/**
 * The builder's own viewpoint for a room, if any: `view: { at: [x, z], look: [x, z] }` on the room
 * in its floor plan, else a view the scene returned as `room-<n>` (n: the room's place in
 * sceneRooms, 1-based; its height and pitch are not used: the walk's eye is level). Else the walk
 * works one out (Walk.viewpoint).
 */
function givenView(room) {
  if (room.view?.at && room.view?.look) return room.view;
  const n = sceneRooms().findIndex((r) => r.name === room.name && r.y === room.y) + 1;
  const v = n > 0 ? state.views[`room-${n}`] : null;
  if (!v?.pos || !v.target) return null;
  const t = v.target.isVector3 ? [v.target.x, v.target.z] : [v.target[0], v.target[2]];
  return { at: [v.pos[0], v.pos[2]], look: t };
}

// the photographer's view of a room (#43), for stills: lens.js PHOTO_LENS
function photoFrame() {
  if (!state.walk) return;
  photoLens(state.walk, state.camera, state.renderer.getSize(new THREE.Vector2()));
  state.accumulate?.reset();
}

function stopWalk() {
  if (!state.walk) return;
  unshift(state.camera);
  state.walk.dispose();
  if (document.pointerLockElement) document.exitPointerLock();
  state.walk = null;
  window.__walk = null;
  if (!PRESENTATION) setIndoorPrograms(false);
  state.camera.fov = state.savedFov ?? DEFAULT_FOV;
  state.camera.updateProjectionMatrix();
  // orbit on around what the walker was looking at
  const ahead = state.camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(3).add(state.camera.position);
  state.controls.target.copy(ahead);
  state.controls.enabled = true;
  state.controls.update();
  state.needsRender = true;
  try { parent.postMessage({ type: "house:walking", on: false }, "*"); } catch { /* noop */ }
}

async function setView(name) {
  endDollhouse();
  unshift(state.camera);
  // interiors: an eye-height view of a room (room-<n>, 1-based in the order of the rooms), the
  // photographer's view of it (photo-<n>), or the plan section of a storey (plan-section-<n>) drawn
  // at the framing report() gives
  const roomView = /^(room|photo)-(\d+)$/.exec(name);
  const sectionView = /^plan-section-(\d+)$/.exec(name);
  if (roomView) {
    const room = sceneRooms()[Number(roomView[2]) - 1];
    if (!room) { recordError(`unknown view: ${name} (${sceneRooms().length} rooms)`); return false; }
    await startWalk(room.name);
    if (roomView[1] === "photo") photoFrame();
    renderFrame();
    return true;
  }
  stopWalk();
  if (sectionView) {
    const ok = drawPlanSection(Number(sectionView[1]) - 1);
    if (!ok) recordError(`unknown view: ${name} (${storeys().length} storeys with a floor plan)`);
    return ok;
  }
  let preset = state.views[name];
  if (typeof preset === "function") preset = preset();
  if (!preset) {
    recordError(`unknown view: ${name}. Known: ${Object.keys(state.views).join(", ")}`);
    return false;
  }
  const v = withOverrides(name, preset);
  if (state.scene) state.scene.fog = v.fog === false ? null : state.fog ?? null;
  // headless only: an interactive page keeps the default planes so orbiting away from an
  // elevation view never clips the scene
  state.camera.near = HEADLESS ? v.near ?? 0.1 : 0.1;
  state.camera.far = Math.max(CAMERA_FAR, v.far ?? 0);
  state.camera.fov = v.fov ?? DEFAULT_FOV;
  state.camera.updateProjectionMatrix();
  state.camera.position.set(...v.pos);
  state.controls.target.copy(v.target);
  state.controls.update();
  state.camera.lookAt(v.target);
  state.accumulate?.reset();
  if (HEADLESS && state.composer && state.accumulate) {
    // every sample before the screenshot
    while (!state.accumulate.done) renderFrame();
  } else {
    renderFrame();
  }
  state.needsRender = true; // the interactive loop draws the settled frame
  return true;
}
