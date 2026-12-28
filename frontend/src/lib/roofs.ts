/** The house's roofs from above, as its scene page has them: heights over y = 0 on square cells, rows by z. */
export type RoofGrid = { step: number; x0: number; z0: number; nx: number; nz: number; heights: (number | null)[] }

type Attribute = { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number }
type Vec3 = [number, number, number]
type Matrix = [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]
type Node = {
  visible: boolean
  isMesh?: boolean
  isInstancedMesh?: boolean
  userData?: { kind?: string }
  children: Node[]
  matrixWorld: { elements: Matrix }
  geometry?: { index: Attribute | null; attributes: { position?: Attribute } }
  updateMatrixWorld(force?: boolean): void
}

const STEP = 0.5
const AROUND = 1.5 // metres past the walls: the eaves
const NOT_BUILT = new Set([
  "terrain", "furniture", "dressing", "floorPlan", "tree", "trees", "leaves", "bush", "hedge", "planter", "fence", "car",
  "bicycle", "swingSet", "bench", "groundPatch", "pathway", "context", "sky", "overlay",
])

/** Sampled from the page's own scene, which `?debug=1` hands out: every renderer has it, no message needed. */
export function roofGrid(frame: Window | null | undefined, walls: [number, number, number, number][]): RoofGrid {
  const house = (frame as unknown as { __housekitState?: { houseGroup?: Node | null } } | null)?.__housekitState?.houseGroup
  if (!house || !walls.length) throw new Error("the 3D house could not be read")
  const xs = walls.flatMap((w) => [w[0], w[2]]), zs = walls.flatMap((w) => [w[1], w[3]])
  const x0 = Math.floor(Math.min(...xs) - AROUND), z0 = Math.floor(Math.min(...zs) - AROUND)
  const nx = Math.ceil((Math.max(...xs) + AROUND - x0) / STEP), nz = Math.ceil((Math.max(...zs) + AROUND - z0) / STEP)
  const top = new Float64Array(nx * nz).fill(-Infinity)
  house.updateMatrixWorld(true)
  const visit = (o: Node) => {
    if (!o.visible || NOT_BUILT.has(o.userData?.kind ?? "")) return
    if (o.isMesh && !o.isInstancedMesh && o.geometry?.attributes.position) drop(o, o.geometry.attributes.position)
    o.children.forEach(visit)
  }
  const drop = (o: Node, position: Attribute) => {
    const e = o.matrixWorld.elements, index = o.geometry!.index
    const at = (k: number): Vec3 => {
      const i = index ? index.getX(k) : k
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i)
      return [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]]
    }
    const count = index ? index.count : position.count
    for (let k = 0; k + 2 < count; k += 3) fill(at(k), at(k + 1), at(k + 2))
  }
  const fill = (a: Vec3, b: Vec3, c: Vec3) => {
    const det = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2])
    if (Math.abs(det) < 1e-9) return
    const first = (v: number, o: number) => Math.max(0, Math.ceil((v - o) / STEP - 0.5))
    const last = (v: number, o: number, n: number) => Math.min(n - 1, Math.floor((v - o) / STEP - 0.5))
    const i1 = last(Math.max(a[0], b[0], c[0]), x0, nx), j1 = last(Math.max(a[2], b[2], c[2]), z0, nz)
    for (let j = first(Math.min(a[2], b[2], c[2]), z0); j <= j1; j++) {
      for (let i = first(Math.min(a[0], b[0], c[0]), x0); i <= i1; i++) {
        const x = x0 + (i + 0.5) * STEP, z = z0 + (j + 0.5) * STEP
        const u = ((b[2] - c[2]) * (x - c[0]) + (c[0] - b[0]) * (z - c[2])) / det
        const v = ((c[2] - a[2]) * (x - c[0]) + (a[0] - c[0]) * (z - c[2])) / det
        const w = 1 - u - v
        if (u < -1e-9 || v < -1e-9 || w < -1e-9) continue
        const y = u * a[1] + v * b[1] + w * c[1]
        const cell = j * nx + i
        if (y > (top[cell] ?? Infinity)) top[cell] = y
      }
    }
  }
  visit(house)
  return { step: STEP, x0, z0, nx, nz, heights: Array.from(top, (y) => (Number.isFinite(y) ? Math.round(y * 100) / 100 : null)) }
}
