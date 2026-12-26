"""Coincident faces: the kit's boxes overlap at a frame's corners, a curtain track lies in its cornice's plane.

Two faces in one plane, facing the same way, shade each other black in Cycles (a shading point's rays start inside
the other piece). OptiX hides most of them; CUDA, which Cycles falls back to when a machine has no OptiX, does not."""

from mathutils import Vector

STEP = 0.0007  # metres: not a whole millimetre, or a moved piece lands in the next one's plane
MARGIN = 0.001  # an overlap narrower than this is two pieces meeting
SAME_PLANE = 2e-4  # metres: float error between two pieces drawn in one plane
MAX_VERTICES = 2000  # a box or a frame, not a plant or a cloth
MAX_DEPTH = 9


def _pieces(o):
    """The triangles of `o` (vertex indices, world corners, normal) grouped into flat pieces: two in one plane that
    share an edge, one on each side of it. By position, not by vertex: an exported quad can be two loose triangles,
    and one moved without the other opens a crack along the diagonal."""
    mw = o.matrix_world
    world = [mw @ v.co for v in o.data.vertices]
    o.data.calc_loop_triangles()
    tris = []
    for lt in o.data.loop_triangles:
        p = [world[i] for i in lt.vertices]
        n = (p[1] - p[0]).cross(p[2] - p[0])
        if n.length > 1e-9:
            tris.append((tuple(lt.vertices), p, n.normalized()))
    parent = list(range(len(tris)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    edges = {}
    for i, (ids, p, n) in enumerate(tris):
        for k in range(3):
            q, r, apex = p[k], p[(k + 1) % 3], p[(k + 2) % 3]
            ends = sorted((tuple(round(c, 4) for c in v), j) for v, j in ((q, ids[k]), (r, ids[(k + 1) % 3])))
            across = (Vector(ends[1][0]) - Vector(ends[0][0])).cross(n).dot(apex - q)
            key = (ends[0][0], ends[1][0], *(round(c, 2) + 0.0 for c in n))
            edges.setdefault(key, ([], []))[across > 0].append((i, (ends[0][1], ends[1][1])))
    for left, right in edges.values():
        # a piece can be there twice, one copy on the other: each triangle joins one across the edge, its own copy's
        for by_vertex in (True, False):
            for one in list(left):
                other = next((o for o in right if not by_vertex or o[1] == one[1]), None)
                if other is not None:
                    parent[root(one[0])] = root(other[0])
                    left.remove(one)
                    right.remove(other)
    out = {}
    for i, tri in enumerate(tris):
        out.setdefault(root(i), []).append(tri)
    return out.values()


def _flat_faces(o):
    """(normal, offset, box in the plane, area, vertex indices, triangles in the plane) of each flat piece of `o`."""
    for tris in _pieces(o):
        n = tris[0][2]
        u = n.cross(Vector((0, 0, 1)) if abs(n.z) < 0.9 else Vector((1, 0, 0))).normalized()
        w = n.cross(u)
        pts = [p for _, ps, _ in tris for p in ps]
        ds = [p.dot(n) for p in pts]
        if max(ds) - min(ds) > SAME_PLANE:
            continue
        flat = [[(p.dot(u), p.dot(w)) for p in ps] for _, ps, _ in tris]
        area = sum(abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2 for p, q, r in flat)
        if area > 1e-5:
            yield n, sum(ds) / len(ds), _box([p for t in flat for p in t]), area, {i for ids, _, _ in tris for i in ids}, flat


def _box(pts):
    return min(p[0] for p in pts), max(p[0] for p in pts), min(p[1] for p in pts), max(p[1] for p in pts)


def _boxes_meet(b, k):
    return min(b[1], k[1]) - max(b[0], k[0]) > MARGIN and min(b[3], k[3]) - max(b[2], k[2]) > MARGIN


def _triangles_meet(s, t):
    """Whether two triangles overlap by more than `MARGIN`, not only along an edge."""
    for tri in (s, t):
        for k in range(3):
            (x0, y0), (x1, y1) = tri[k], tri[(k + 1) % 3]
            nx, ny = y0 - y1, x1 - x0
            size = (nx * nx + ny * ny) ** 0.5
            if size < 1e-9:
                continue
            a = [(x * nx + y * ny) / size for x, y in s]
            b = [(x * nx + y * ny) / size for x, y in t]
            if min(max(a), max(b)) - max(min(a), min(b)) <= MARGIN:
                return False
    return True


def _overlap(one, two):
    return any(_boxes_meet(_box(s), _box(t)) and _triangles_meet(s, t) for s in one for t in two)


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
        for name, n, _, b, _, ids, tris in plane:
            taken = {d for k, d, other in kept if _boxes_meet(b, k) and _overlap(tris, other)}
            depth = next((d for d in range(MAX_DEPTH) if d not in taken), MAX_DEPTH)
            kept.append((b, depth, tris))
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
