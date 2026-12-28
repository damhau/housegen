"""Where an existing house stands (#141): its 3D roofs, seen from above, matched to the real ones.

The scene page samples the house's roof heights on a grid; the target is the lidar's building points on
the same kind of grid (`lidar_heights`), or the survey's 3D buildings where there is no lidar cloud
(`survey_heights`). `fit` finds the shift, the turn and the altitude of y = 0 where the two agree best. Flat
roofs leave the turn loose by a few degrees, so the direction of the survey's roof edges sets it (`axis`).
Each cell's error is capped, so a part that is not built yet, or a volume the scene lacks, costs its
own cells and does not pull the rest."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np

from housegen.geo import lidar

CELL = 0.5  # metres
EXTENT = 60  # metres around the place: the target grid
REACH = 25.0  # metres the house may stand from the place
TURN = 45.0  # degrees either side of the scene's north: past it a near-square house is a quarter-turn off
CAP = 1.0  # metres: what one cell's error counts at the most
CLOSE = 0.5  # metres: a cell this near its roof agrees
RING_WEIGHT = 0.5  # a real roof just outside the 3D's, against a 3D roof with none under it
FLOOR = 4.0  # metres the scene's y = 0 may lie from the terrain
FAR = 0.004  # what a metre from the place adds to the cost: decides between equal matches only
LOWEST = 2.0  # metres over y = 0: lower is a terrace, a wall, a car
SQUARE = 0.8  # how much of an outline's length runs along its two axes (1 all of it) for them to give the turn
AXIS_OFF = 6.0  # degrees between the roofs' turn and the edges' for the edges' to be taken
LEAST_CELLS = 60  # 15 m² of roof
LEAST_SHARE = 0.5  # of the roof's cells in agreement, for a placement to be offered


@dataclass
class Placement:
    x: float
    z: float
    rotation: float
    ground: float
    error: float  # metres: the median over the cells that agree
    share: float  # of the 3D roof's cells that agree


def lidar_heights(cloud: lidar.Cloud) -> np.ndarray:
    """The highest building point of each cell (altitude, NaN without one), rows north to south."""
    n = round(2 * EXTENT / CELL)
    roof = (cloud.cls == lidar.BUILDING) & (np.abs(cloud.x) < EXTENT) & (np.abs(cloud.z) < EXTENT)
    i = ((cloud.x[roof] + EXTENT) / CELL).astype(int)
    j = ((cloud.z[roof] + EXTENT) / CELL).astype(int)
    top = np.full((n, n), -np.inf)
    np.maximum.at(top, (j, i), cloud.y[roof])
    return _closed(np.where(np.isfinite(top), top, np.nan))


def _closed(h: np.ndarray) -> np.ndarray:
    """The holes between the points (a cell no point fell in, roof on most sides) take their neighbours' mean."""
    from scipy import ndimage as ndi

    has = np.isfinite(h)
    k = np.ones((3, 3))
    count = ndi.convolve(has.astype(float), k, mode="constant")
    total = ndi.convolve(np.where(has, h, 0.0), k, mode="constant")
    return np.where(has, h, np.where(count >= 5, total / np.maximum(count, 1), np.nan))


def survey_heights(buildings: list[dict[str, Any]]) -> np.ndarray:
    """buildings.json's buildings from above, on the same grid."""
    n = round(2 * EXTENT / CELL)
    out = np.full((n, n), -np.inf)
    centres = (np.arange(n) + 0.5) * CELL - EXTENT
    for b in buildings:
        corners = np.asarray(b["positions"], dtype=np.float64).reshape(-1, 3)
        p = corners[[*b["roof"], *b.get("eave", [])]].reshape(-1, 3, 3)
        near = (np.abs(p[:, :, [0, 2]]) < EXTENT).any(axis=(1, 2))
        for tri in p[near]:
            _raster(out, centres, tri)
    return np.asarray(np.where(np.isfinite(out), out, np.nan))


def _raster(out: np.ndarray, centres: np.ndarray, tri: np.ndarray) -> None:
    (ax, ay, az), (bx, by, bz), (cx, cy, cz) = tri
    det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
    if abs(det) < 1e-9:
        return
    i0, i1 = np.searchsorted(centres, [min(ax, bx, cx), max(ax, bx, cx)])
    j0, j1 = np.searchsorted(centres, [min(az, bz, cz), max(az, bz, cz)])
    if i0 == i1 or j0 == j1:
        return
    x, z = np.meshgrid(centres[i0:i1], centres[j0:j1])
    u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det
    v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det
    w = 1 - u - v
    y = np.where((u >= -1e-9) & (v >= -1e-9) & (w >= -1e-9), u * ay + v * by + w * cy, -np.inf)
    out[j0:j1, i0:i1] = np.maximum(out[j0:j1, i0:i1], y)


def axis(edges: np.ndarray) -> float | None:
    """The direction (degrees, modulo 90) the edges [x0, z0, x1, z1] run along, None when they have none."""
    e = np.asarray(edges, dtype=np.float64).reshape(-1, 4)
    v = (e[:, 2] - e[:, 0]) + 1j * (e[:, 3] - e[:, 1])
    length = np.abs(v)
    if not length.sum():
        return None
    # four times the angle: the two axes and both senses of an edge add up
    total = (length * np.exp(4j * np.angle(v))).sum()
    if abs(total) < SQUARE * length.sum():
        return None
    return float(np.degrees(np.angle(total)) / 4)


def survey_edges(buildings: list[dict[str, Any]], x: float, z: float) -> np.ndarray | None:
    """The outer edges of the roof over (x, z), None where buildings.json has no building."""
    for b in buildings:
        p = np.asarray(b["positions"], dtype=np.float64).reshape(-1, 3)
        faces = np.asarray(b["roof"], dtype=int).reshape(-1, 3)
        if not len(faces) or not _over(p[:, [0, 2]][faces], x, z):
            continue
        # corners at one place are one: the tiles repeat a vertex for each of its triangles
        _, same = np.unique(np.round(p, 1), axis=0, return_inverse=True)
        same = same.ravel()
        # and some tiles hold every triangle twice
        faces = faces[np.unique(np.sort(same[faces], axis=1), axis=0, return_index=True)[1]]
        pairs = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
        keys = np.sort(same[pairs], axis=1)
        _, first, count = np.unique(keys, axis=0, return_index=True, return_counts=True)
        a, c = pairs[first[count == 1]].T
        return np.asarray(np.c_[p[a][:, [0, 2]], p[c][:, [0, 2]]])
    return None


def _over(tri: np.ndarray, x: float, z: float) -> bool:
    d = tri - np.array([x, z])
    a, b, c = d[:, 0], d[:, 1], d[:, 2]
    s = np.stack([u[:, 0] * v[:, 1] - u[:, 1] * v[:, 0] for u, v in ((a, b), (b, c), (c, a))])
    return bool(((s >= 0).all(axis=0) | (s <= 0).all(axis=0)).any())


def fit(
    heights: np.ndarray,
    x0: float,
    z0: float,
    target: np.ndarray,
    terrain: np.ndarray,
    radius: float,
    step: float,
    walls: np.ndarray | None = None,
    buildings: list[dict[str, Any]] | None = None,
) -> Placement | None:
    """`heights`: the scene's roofs over y = 0 on CELL cells from (x0, z0), NaN without one; `terrain`: the
    ground's altitudes over the square ± `radius`, a sample every `step` metres; `walls` (the scene's, from above)
    and `buildings` (buildings.json's) give the turn. None without a match."""
    from scipy import ndimage as ndi

    h = np.where(np.nan_to_num(heights, nan=-np.inf) >= LOWEST, heights, np.nan)
    roof = np.isfinite(h)
    if roof.sum() < LEAST_CELLS:
        return None
    roof, h = np.pad(roof, 6), np.pad(h, 6, constant_values=np.nan)
    x0, z0 = x0 - 6 * CELL, z0 - 6 * CELL
    # the cells 0.5 to 2 m outside the roofs: where the real house must have none
    ring = ndi.binary_dilation(roof, iterations=4) & ~ndi.binary_dilation(roof, iterations=1)

    def cells(m: np.ndarray) -> np.ndarray:
        j, i = np.nonzero(m)
        return np.asarray(np.c_[x0 + (i + 0.5) * CELL, z0 + (j + 0.5) * CELL])

    p, top, r = cells(roof), h[roof], cells(ring)
    m = _Match(target, terrain, radius, step)
    centre = p.mean(axis=0)
    # coarse: every few cells, metre by metre
    thin = max(1, len(p) // 160)
    reach = np.arange(-REACH, REACH + 0.5, 1.0)
    gx, gz = (g.ravel() for g in np.meshgrid(reach, reach))
    near = np.hypot(gx, gz) <= REACH
    shifts = np.c_[gx, gz][near]
    found: list[tuple[float, float, float, float]] = []
    for turn in np.arange(-TURN, TURN + 0.1, 3.0):
        cost = m.costs(p[::thin] - centre, top[::thin], r[::thin] - centre, turn, shifts)
        found += [
            (float(cost[k]), float(shifts[k][0]), float(shifts[k][1]), float(turn))
            for k in np.argsort(cost)[:4]
        ]
    best: tuple[float, np.ndarray] | None = None
    for _, sx, sz, turn in sorted(found)[:12]:
        c, q = m.refine(p - centre, top, r - centre, np.array([sx, sz, turn]))
        if best is None or c < best[0]:
            best = (c, q)
    if best is None or not np.isfinite(best[0]) or best[0] >= CAP + RING_WEIGHT:
        return None
    turned = _edges_turn(best[1], walls, buildings)
    if turned is not None:
        _, q = m.refine(
            p - centre, top, r - centre, np.array([*best[1][:2], turned]), free_turn=False
        )
        best = (best[0], q)
    sx, sz, turn = best[1]
    d, ground = m.errors(p - centre, top, best[1])
    agree = np.abs(d) <= CLOSE
    share = float(agree.mean())
    if share < LEAST_SHARE:
        return None
    ox, oz = np.array([sx, sz]) - _turned(centre[None], turn)[0]
    return Placement(
        x=round(float(ox), 2),
        z=round(float(oz), 2),
        rotation=round(float(turn), 1),
        ground=round(float(ground), 2),
        error=round(float(np.median(np.abs(d[agree]))), 2),
        share=round(share, 2),
    )


def _edges_turn(
    at: np.ndarray, walls: np.ndarray | None, buildings: list[dict[str, Any]] | None
) -> float | None:
    """The turn that lays the scene's walls along the survey's roof edges, when it is near the roofs' own."""
    edges = survey_edges(buildings, at[0], at[1]) if buildings else None
    if walls is None or edges is None:
        return None
    scene, real = axis(walls), axis(edges)
    if scene is None or real is None:
        return None
    off = (real - scene - at[2] + 45) % 90 - 45
    return float(at[2] + off) if abs(off) <= AXIS_OFF else None


def _turned(p: np.ndarray, degrees: float) -> np.ndarray:
    """The alignment's turn (clockwise seen from above, x east, z south)."""
    c, s = np.cos(np.radians(degrees)), np.sin(np.radians(degrees))
    return np.asarray(np.c_[c * p[:, 0] - s * p[:, 1], s * p[:, 0] + c * p[:, 1]])


class _Match:
    def __init__(self, target: np.ndarray, terrain: np.ndarray, radius: float, step: float) -> None:
        self.target, self.has = np.nan_to_num(target), np.isfinite(target)
        self.terrain, self.radius, self.step = terrain, radius, step

    def _floor(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        n = self.terrain.shape[0] - 1
        i = np.clip(np.rint((x + self.radius) / self.step).astype(int), 0, n)
        j = np.clip(np.rint((z + self.radius) / self.step).astype(int), 0, n)
        return np.asarray(self.terrain[j, i])

    def costs(
        self, p: np.ndarray, top: np.ndarray, ring: np.ndarray, turn: float, shifts: np.ndarray
    ) -> np.ndarray:
        """The cost of each shift at one turn, on the nearest cells."""
        n = self.target.shape[0]

        def at(q: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            w = _turned(q, turn)
            i = np.floor((w[None, :, 0] + shifts[:, None, 0] + EXTENT) / CELL).astype(int)
            j = np.floor((w[None, :, 1] + shifts[:, None, 1] + EXTENT) / CELL).astype(int)
            inside = (i >= 0) & (j >= 0) & (i < n) & (j < n)
            i, j = np.clip(i, 0, n - 1), np.clip(j, 0, n - 1)
            return self.target[j, i], self.has[j, i] & inside

        y, has = at(p)
        d = np.where(has, y - top, np.nan)
        out = np.full(len(shifts), np.inf)
        ok = has.mean(axis=1) >= 0.4
        if not ok.any():
            return out
        g = np.nanmedian(d[ok], axis=1)
        e = np.minimum(np.abs(np.nan_to_num(d[ok] - g[:, None], nan=CAP)), CAP).mean(axis=1)
        yr, hr = at(ring)
        beside = (hr[ok] & (yr[ok] > g[:, None] + LOWEST)).mean(axis=1)
        cost = e + RING_WEIGHT * beside + FAR * np.hypot(*shifts[ok].T)
        cost[np.abs(g - self._floor(*shifts[ok].T)) > FLOOR] = np.inf
        out[ok] = cost
        return out

    def _sample(self, q: np.ndarray, at: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """The target at the turned, shifted points: bilinear, over the cells that have a roof."""
        from scipy import ndimage as ndi

        w = _turned(q, at[2]) + at[:2]
        c = [(w[:, 1] + EXTENT) / CELL - 0.5, (w[:, 0] + EXTENT) / CELL - 0.5]
        weight = ndi.map_coordinates(self.has.astype(float), c, order=1, mode="constant")
        total = ndi.map_coordinates(self.target, c, order=1, mode="constant")
        return total / np.maximum(weight, 1e-6), weight

    def errors(self, p: np.ndarray, top: np.ndarray, at: np.ndarray) -> tuple[np.ndarray, float]:
        """Each roof cell's height error (infinite without a real roof), and the altitude of y = 0."""
        y, weight = self._sample(p, at)
        has = weight >= 0.5
        if has.mean() < 0.4:
            return np.full(len(p), np.inf), np.inf
        d = np.where(has, y - top, np.inf)
        g = float(np.median(d[has]))
        # the median again over the cells that agree with it: a storey not built yet does not shift it
        for _ in range(3):
            close = np.abs(d - g) <= CAP
            if close.any():
                g = float(np.median(d[close]))
        return d - g, g

    def refine(
        self,
        p: np.ndarray,
        top: np.ndarray,
        ring: np.ndarray,
        start: np.ndarray,
        free_turn: bool = True,
    ) -> tuple[float, np.ndarray]:
        from scipy.optimize import minimize

        def cost(at: np.ndarray) -> float:
            at = at if free_turn else np.array([at[0], at[1], start[2]])
            if abs(at[2]) > TURN + AXIS_OFF or np.hypot(at[0], at[1]) > REACH + 1:
                return 1e3
            d, g = self.errors(p, top, at)
            if not np.isfinite(g) or abs(g - float(self._floor(at[:1], at[1:2])[0])) > FLOOR:
                return 1e3
            y, weight = self._sample(ring, at)
            beside = np.where(y > g + LOWEST, weight, 0.0).mean()
            capped = np.minimum(np.abs(d), CAP).mean()
            return float(capped + RING_WEIGHT * beside + FAR * np.hypot(at[0], at[1]))

        n = 3 if free_turn else 2
        simplex = start[:n] + np.vstack([np.zeros(n), np.diag([0.8, 0.8, 2.5][:n])])
        out = minimize(
            cost,
            start[:n],
            method="Nelder-Mead",
            options={"initial_simplex": simplex, "xatol": 0.01, "fatol": 1e-4, "maxiter": 200},
        )
        return (float(out.fun) if out.fun < 1e3 else np.inf), np.array([*out.x, *start[n:]])
