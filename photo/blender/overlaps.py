"""Coincident faces: the kit's boxes overlap at a frame's corners, a curtain track lies in its cornice's plane.

Two faces in one plane, facing the same way, shade each other black in Cycles (a shading point's rays start inside
the other piece). OptiX hides most of them; CUDA, which Cycles falls back to when a machine has no OptiX, does not."""

from mathutils import Vector

STEP = 0.001
SAME_PLANE = 2e-4  # metres: float error between two pieces drawn in one plane
MAX_VERTICES = 2000  # a box or a frame, not a plant or a cloth
MAX_DEPTH = 5


def _islands(mesh):
    """The faces of `mesh` grouped by the vertices they share: each side of an exported box is one island."""
    parent = list(range(len(mesh.vertices)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for poly in mesh.polygons:
        first = root(poly.vertices[0])
        for v in poly.vertices[1:]:
            parent[root(v)] = first
    out = {}
    for poly in mesh.polygons:
        out.setdefault(root(poly.vertices[0]), []).append(poly)
    return out.values()


def _flat_faces(o):
    """(normal, offset, box in the plane, area, vertex indices) of each flat island of `o`, in the world."""
    mw = o.matrix_world
    nm = mw.inverted_safe().transposed().to_3x3()
    for polys in _islands(o.data):
        n = (nm @ polys[0].normal).normalized()
        if n.length < 0.5 or any((nm @ p.normal).normalized().dot(n) < 0.9999 for p in polys[1:]):
            continue
        u = n.cross(Vector((0, 0, 1)) if abs(n.z) < 0.9 else Vector((1, 0, 0))).normalized()
        w = n.cross(u)
        ids = sorted({i for p in polys for i in p.vertices})
        pts = [mw @ o.data.vertices[i].co for i in ids]
        us, ws, ds = [p.dot(u) for p in pts], [p.dot(w) for p in pts], [p.dot(n) for p in pts]
        if max(ds) - min(ds) > SAME_PLANE:
            continue
        box = (min(us), max(us), min(ws), max(ws))
        area = (box[1] - box[0]) * (box[3] - box[2])
        if area > 1e-5:
            yield n, sum(ds) / len(ds), box, area, ids


def _planes(faces):
    """`faces` grouped by plane. Sorted by offset, not rounded: two equal offsets can round apart."""
    by_normal = {}
    for f in faces:
        by_normal.setdefault(tuple(round(c, 2) for c in f[1]), []).append(f)
    for group in by_normal.values():
        group.sort(key=lambda f: f[2])
        plane = [group[0]]
        for f in group[1:]:
            if f[2] - plane[-1][2] > SAME_PLANE:
                yield plane
                plane = []
            plane.append(f)
        yield plane


def separate(scene):
    """Each face that overlaps a larger one in its plane comes `STEP` forward, so the smaller piece shows, as the
    3D tour draws it. Returns the number of faces moved."""
    faces = []
    for o in scene.objects:
        if o.type == "MESH" and not o.hide_render and len(o.data.vertices) <= MAX_VERTICES:
            faces += [(o.name, *f) for f in _flat_faces(o)]
    moved = {}
    for plane in _planes(faces):
        plane.sort(key=lambda f: -f[4])
        kept = []
        for name, n, _, b, _, ids in plane:
            over = [d for k, d in kept if min(b[1], k[1]) - max(b[0], k[0]) > STEP and min(b[3], k[3]) - max(b[2], k[2]) > STEP]
            depth = min(max(over) + 1, MAX_DEPTH) if over else 0
            kept.append((b, depth))
            if depth:
                moved.setdefault(name, []).append((ids, n * (STEP * depth)))
    for name, shifts in moved.items():
        o = scene.objects[name]
        if o.data.users > 1:
            o.data = o.data.copy()
        back = o.matrix_world.inverted_safe().to_3x3()
        for ids, d in shifts:
            for i in ids:
                o.data.vertices[i].co += back @ d
        o.data.update()
    return sum(len(s) for s in moved.values())
