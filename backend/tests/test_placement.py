"""An existing house placed on the real roofs (#141)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from housegen.geo import context, lidar, placement

N = round(2 * placement.EXTENT / placement.CELL)
TERRAIN = np.full((401, 401), 439.8)
AT = (-2.3, 1.9, 18.0, 440.6)
WALLS = np.array([[-6, -5, 6, -5], [6, -5, 6, 1], [6, 1, 0, 1], [0, 1, 0, 6], [0, 6, -6, 6], [-6, 6, -6, -5]], float)  # fmt: skip


def _roof(x: np.ndarray, z: np.ndarray) -> np.ndarray:
    """An L-shaped house over y = 0: 8 m high, its southern wing 5 m."""
    main = (np.abs(x) < 6) & (z > -5) & (z < 1)
    wing = (x > -6) & (x < 0) & (z >= 1) & (z < 6)
    return np.where(main, 8.0, np.where(wing, 5.0, np.nan))


def _scene() -> tuple[np.ndarray, float, float]:
    c = np.arange(-8, 8, placement.CELL) + placement.CELL / 2
    return _roof(*np.meshgrid(c, c)), -8.0, -8.0


def _real(at: tuple[float, float, float, float] = AT, roof: Any = _roof) -> np.ndarray:
    c = (np.arange(N) + 0.5) * placement.CELL - placement.EXTENT
    x, z = (g.ravel() for g in np.meshgrid(c, c))
    q = placement._turned(np.c_[x - at[0], z - at[1]], -at[2])
    noise = np.random.default_rng(1).normal(0, 0.04, N * N)
    return (roof(q[:, 0], q[:, 1]) + at[3] + noise).reshape(N, N)


def _survey(at: tuple[float, float, float, float] = AT) -> dict[str, Any]:
    """The house as buildings.json has a survey building, every triangle twice."""
    parts = [([-6, -5, 6, 1], 8.0), ([-6, 1, 0, 6], 5.0)]
    positions: list[float] = []
    roof: list[int] = []
    for (x0, z0, x1, z1), y in parts:
        p = placement._turned(np.array([[x0, z0], [x1, z0], [x1, z1], [x0, z1]], float), at[2])
        k = len(positions) // 3
        for x, z in p + np.array(at[:2]):
            positions += [float(x), at[3] + y, float(z)]
        roof += [k, k + 1, k + 2, k, k + 2, k + 3] * 2
    return {
        "id": "b",
        "positions": positions,
        "roof": roof,
        "wall": [],
        "source": "swissbuildings3d",
    }


def _near(p: placement.Placement | None, at: tuple[float, float, float, float] = AT, turn: float = 0.3) -> None:  # fmt: skip
    assert p is not None
    assert (p.x, p.z) == pytest.approx(at[:2], abs=0.2)
    assert p.rotation == pytest.approx(at[2], abs=turn)
    assert p.ground == pytest.approx(at[3], abs=0.1)


def test_a_house_is_placed_on_the_lidars_roofs() -> None:
    h, x0, z0 = _scene()
    p = placement.fit(h, x0, z0, _real(), TERRAIN, 200, 1.0)
    _near(p, turn=2.5)  # flat roofs leave the turn loose
    assert p
    assert p.share > 0.9
    assert p.error < 0.1
    _near(placement.fit(h, x0, z0, _real(), TERRAIN, 200, 1.0, WALLS, [_survey()]))


def test_a_storey_that_is_not_built_yet_does_not_pull_the_house() -> None:
    h, x0, z0 = _scene()
    before = _real(roof=lambda x, z: np.where(_roof(x, z) == 5.0, 2.5, _roof(x, z)))
    p = placement.fit(h, x0, z0, before, TERRAIN, 200, 1.0, WALLS, [_survey()])
    _near(p)
    assert p
    assert p.share < 0.8


def test_a_house_in_a_row_stays_on_its_own_roof() -> None:
    def row(x: np.ndarray, z: np.ndarray) -> np.ndarray:
        beside = (x >= 6) & (x < 18) & (z > -5) & (z < 1)
        return np.where(beside, 7.0, _roof(x, z))

    h, x0, z0 = _scene()
    _near(placement.fit(h, x0, z0, _real(roof=row), TERRAIN, 200, 1.0, WALLS, [_survey()]))


def test_without_lidar_the_survey_places_it() -> None:
    h, x0, z0 = _scene()
    target = placement.survey_heights([_survey()])
    p = placement.fit(h, x0, z0, target, TERRAIN, 200, 1.0, WALLS, [_survey()])
    _near(p)


def test_no_building_or_another_one_is_no_place() -> None:
    h, x0, z0 = _scene()
    assert placement.fit(h, x0, z0, np.full((N, N), np.nan), TERRAIN, 200, 1.0) is None
    shed = _real(roof=lambda x, z: np.where((np.abs(x) < 2) & (np.abs(z) < 2), 3.0, np.nan))
    assert placement.fit(h, x0, z0, shed, TERRAIN, 200, 1.0) is None
    # a car port in the 3D, nothing of a house
    assert placement.fit(np.full((4, 4), 2.6), 0, 0, _real(), TERRAIN, 200, 1.0) is None


def test_the_lidars_points_make_a_closed_grid() -> None:
    rng = np.random.default_rng(2)
    x, z = rng.uniform(-5, 5, (2, 900))
    c = lidar.Cloud(x=x, z=z, y=np.full(900, 448.7), cls=np.full(900, lidar.BUILDING), year=2025)
    h = placement.lidar_heights(c)
    mid = N // 2
    assert np.isfinite(h[mid - 8 : mid + 8, mid - 8 : mid + 8]).mean() > 0.99
    assert np.nanmax(h) == 448.7
    assert np.isnan(h[0]).all()


async def test_older_surroundings_fetch_their_heights_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    d = context.context_dir(tmp_path)
    d.mkdir()
    TERRAIN.astype("<f4").tofile(d / "terrain.bin")
    (d / "buildings.json").write_text(json.dumps({"buildings": [_survey()]}))
    ctx = {
        "place": {"label": "x", "kind": "address", "e": 1, "n": 2},
        "radius": 200,
        "terrain": {"file": "terrain.bin", "size": 401, "step": 1.0},
        "buildings": {"file": "buildings.json"},
        "alignment": {"x": 1.0},
        "fetched_at": "now",
    }
    context.save(tmp_path, ctx)
    asked = []

    async def cloud(e0: float, n0: float, radius: int, client: Any) -> lidar.Cloud:
        asked.append(radius)
        h = _real()
        j, i = np.nonzero(np.isfinite(h))
        at = placement.CELL * (np.c_[i, j] + 0.5) - placement.EXTENT
        return lidar.Cloud(
            x=at[:, 0], z=at[:, 1], y=h[j, i], cls=np.full(len(i), lidar.BUILDING), year=2025
        )

    monkeypatch.setattr(lidar, "cloud", cloud)
    h, x0, z0 = _scene()
    for _ in range(2):
        found = await context.place_house(tmp_path, context.load(tmp_path) or {}, h, x0, z0, WALLS)
        assert found
        assert found[1:] == ("lidar", 2025)
        _near(found[0])
    assert asked == [placement.EXTENT]
    assert (context.load(tmp_path) or {})["alignment"] == {"x": 1.0}, "a proposal: nothing is saved"

    async def none(*_: Any) -> None:
        return None

    monkeypatch.setattr(lidar, "cloud", none)
    context.save(tmp_path, ctx)
    found = await context.place_house(tmp_path, ctx, h, x0, z0, WALLS)
    assert found
    assert found[1:] == ("survey", None)
