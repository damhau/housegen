"""A project's surroundings (#39): fetched once into data/projects/<id>/context/, drawn by the viewer only.

  context.json    where (anchor in LV95, what was searched), the files, the alignment with the scene,
                  the credits
  terrain.bin     altitudes, float32 little-endian, (2R/step + 1)² samples, rows north → south
  photo.jpg       the aerial photo over the same square, north up
  buildings.json  the neighbours: positions (local x, altitude, local z) and roof / wall triangles;
                  swissBUILDINGS3D's, then the newer ones the lidar has (source "lidar", geo/lidar.py):
                  the survey's outline where it has one (geo/landcover.py), the lidar's heights (#73);
                  each its roof_spec: cover, colour, year, solar modules (geo/roofs.py, #143)
  trees.json      the lidar's trees and bushes: [local x, foot altitude, local z, height, crown radius, kind]
  heights.bin     the lidar's building heights near the place (altitudes, float32, NaN without a roof), what an
                  existing house is placed on (geo/placement.py, #141)
  cover.png       the ground by type near the house (geo/landcover.py): masks, R asphalt, G lawn, B paving, A gravel

The local frame is the kit's: metres, x east, z south, around the anchor. The alignment says where
the scene sits in it: the scene's origin at local (x, z), turned by `rotation` degrees (clockwise
seen from above: the scene's -z points `rotation`° east of north), its y=0 at altitude `ground`;
`near` is the radius around the house drawn in 3D (trees, ground by type), the photo beyond (#51).
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import numpy as np
from PIL import Image

from housegen.geo import far, landcover, lidar, placement, roofs, swiss

logger = logging.getLogger(__name__)

VERSION = 1
PHOTO_PIXELS = 3600
CREDITS = ["© swisstopo (swissALTI3D, SWISSIMAGE, swissBUILDINGS3D)"]
LIDAR_CREDITS = ["© swisstopo (swissALTI3D, SWISSIMAGE, swissBUILDINGS3D, swissSURFACE3D)"]
COVER_CREDIT = "mensuration officielle (geodienste.ch)"
COVER_EXTENT = (
    180  # metres around the searched point: the ground by type, for a 3D radius up to 165 m
)
HEIGHTS = "heights.bin"
NEAR = 120  # metres: the default 3D radius around the house (#51)
ALTITUDES = "tiles"  # buildings.json's survey buildings stand at their tiles' altitudes (#140)
ROOFS_OFF = 1.0  # metres between the survey's roofs and the lidar's past which a fetch warns
# buildings.json's roof_spec, decided with both registers' answers (#143); a new value decides them again
# (3: the flat roofs' equipment, #146)
ROOFS = 3


def context_dir(project_root: Path) -> Path:
    return project_root / "context"


def load(project_root: Path) -> dict[str, Any] | None:
    p = context_dir(project_root) / "context.json"
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))  # type: ignore[no-any-return]


def save(project_root: Path, ctx: dict[str, Any]) -> None:
    p = context_dir(project_root) / "context.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(ctx, indent=1), encoding="utf-8")
    tmp.replace(p)


def remove(project_root: Path) -> None:
    shutil.rmtree(context_dir(project_root), ignore_errors=True)


async def fix_survey_altitudes(projects_dir: Path) -> int:
    """Surroundings fetched before #140: their survey buildings moved down to their tiles' altitudes,
    the rest kept (the lidar's houses, the alignment). One whose tiles cannot be read now is tried
    again at the next start. Returns how many were fixed."""
    fixed = 0
    for root, ctx in await asyncio.to_thread(_before_altitudes, projects_dir):
        try:
            async with httpx.AsyncClient(
                headers=swiss.UA, timeout=60, follow_redirects=True
            ) as client:
                fresh = await swiss.buildings(
                    ctx["place"]["e"], ctx["place"]["n"], ctx["radius"], client
                )
            delta = await asyncio.to_thread(_shift_survey, root, ctx, fresh)
        except (httpx.HTTPError, OSError, RuntimeError, ValueError) as e:
            logger.warning("geo.altitudes_failed", extra={"project_id": root.name, "error": str(e)})
            continue
        if delta is None:
            logger.warning("geo.altitudes_unmatched", extra={"project_id": root.name})
            continue
        fixed += 1
        logger.info(
            "geo.altitudes_fixed", extra={"project_id": root.name, "shift": round(delta, 2)}
        )
    return fixed


def _before_altitudes(projects_dir: Path) -> list[tuple[Path, dict[str, Any]]]:
    out = []
    for root in sorted(p for p in projects_dir.iterdir() if p.is_dir()):
        ctx = load(root)
        if ctx and ctx.get("buildings", {}).get("altitudes") != ALTITUDES:
            out.append((root, ctx))
    return out


def _shift_survey(root: Path, ctx: dict[str, Any], fresh: list[swiss.Building]) -> float | None:
    """Shift the stored survey buildings by how far the tiles put them now, measured on the ones
    both have: the set stays the one the lidar's houses were found against. None when none match."""
    path = context_dir(root) / ctx["buildings"]["file"]
    stored = json.loads(path.read_text(encoding="utf-8"))
    survey = [b for b in stored["buildings"] if b.get("source", "swissbuildings3d") != "lidar"]
    delta = 0.0
    if survey:
        lowest = {b.id: min(b.positions[1::3]) for b in fresh if b.positions}
        shifts = [lowest[b["id"]] - min(b["positions"][1::3]) for b in survey if b["id"] in lowest]
        if not shifts:
            return None
        delta = float(np.median(shifts))
        for b in survey:
            b["positions"][1::3] = [round(y + delta, 2) for y in b["positions"][1::3]]
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(stored, separators=(",", ":")), encoding="utf-8")
        tmp.replace(path)
    ctx["buildings"]["altitudes"] = ALTITUDES
    save(root, ctx)
    return delta


async def migrate(projects_dir: Path) -> None:
    """The one-off fixes over the network, in turn: both rewrite buildings.json."""
    await fix_survey_altitudes(projects_dir)
    await fill_roofs(projects_dir)


async def fill_roofs(projects_dir: Path) -> int:
    """Surroundings fetched before #143 (or while a register was down): each building's roof_spec. Those
    whose survey still waits for its altitudes, or whose registers cannot be read now, are tried again
    at the next start. Returns how many were filled."""
    filled = 0
    for root, ctx in await asyncio.to_thread(_without_roofs, projects_dir):
        try:
            async with httpx.AsyncClient(
                headers=swiss.UA, timeout=60, follow_redirects=True
            ) as client:
                e0, n0, radius = ctx["place"]["e"], ctx["place"]["n"], ctx["radius"]
                recs = await roofs.records(e0, n0, radius, client)
                found = await roofs.plants(e0, n0, radius, client)
            counts = await asyncio.to_thread(_fill, root, ctx, recs, found)
        # one project's surroundings the heuristics trip on must not stop the others' (and the start)
        except Exception as e:
            logger.warning("geo.roofs_failed", extra={"project_id": root.name, "error": str(e)})
            continue
        if counts is None:
            continue
        filled += 1
        logger.info("geo.roofs_filled", extra={"project_id": root.name, **counts})
    return filled


def _without_roofs(projects_dir: Path) -> list[tuple[Path, dict[str, Any]]]:
    out = []
    for root in sorted(p for p in projects_dir.iterdir() if p.is_dir()):
        ctx = load(root)
        meta = (ctx or {}).get("buildings") or {}
        if ctx and meta.get("altitudes") == ALTITUDES and meta.get("roofs") != ROOFS:
            out.append((root, ctx))
    return out


def _fill(
    root: Path, ctx: dict[str, Any], recs: list[roofs.Record], found: list[roofs.Plant]
) -> dict[str, int] | None:
    """Decide the stored buildings' roofs and write them back, unless the surroundings were fetched
    again meanwhile (None)."""
    d = context_dir(root)
    path = d / ctx["buildings"]["file"]
    stored = json.loads(path.read_text(encoding="utf-8"))
    photo = np.asarray(Image.open(d / ctx["photo"]["file"]).convert("RGB"))
    counts = _decide_roofs(stored["buildings"], photo, ctx["radius"], recs, found)
    now = load(root)
    if now is None or now.get("fetched_at") != ctx.get("fetched_at"):
        return None
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(stored, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)
    now["buildings"]["roofs"] = ROOFS
    save(root, now)
    return counts


def _decide_roofs(
    buildings: list[dict[str, Any]],
    photo: np.ndarray,
    radius: int,
    recs: list[roofs.Record] | None,
    found: list[roofs.Plant] | None,
) -> dict[str, int]:
    """Each building's roof_spec, in place; what the registers gave, for the logs."""
    specs = roofs.decide(buildings, photo, radius, recs, found)
    for b, spec in zip(buildings, specs, strict=True):
        b["roof_spec"] = spec
    return {
        "buildings": len(specs),
        "years": sum(s["year"] is not None for s in specs),
        "plants": sum(s["pv_kw"] is not None for s in specs),
        "modules": sum(len(s["panels"]) for s in specs),
    }


async def build(
    project_root: Path, place: swiss.Place, radius: int = 200, step: float = 1.0
) -> dict[str, Any]:
    """Fetch the surroundings of `place` into the project's context/ (replacing any earlier ones)."""
    e0, n0 = round(place.e), round(place.n)
    async with httpx.AsyncClient(headers=swiss.UA, timeout=60, follow_redirects=True) as client:
        ground_task = asyncio.create_task(swiss.terrain(e0, n0, radius, client, step))
        photo_task = asyncio.create_task(swiss.aerial_photo(e0, n0, radius, client))
        cloud_task = asyncio.create_task(lidar.cloud(e0, n0, radius, client))
        cover_task = asyncio.create_task(
            landcover.surfaces(e0, n0, min(radius, COVER_EXTENT), client)
        )
        # the federal registers (#143): construction years, photovoltaic plants. Optional
        records_task = asyncio.create_task(roofs.records(e0, n0, radius, client))
        plants_task = asyncio.create_task(roofs.plants(e0, n0, radius, client))
        ground = await ground_task
        buildings = await swiss.buildings(e0, n0, radius, client)
        photo = await photo_task
        # the ground by type near the house (#50): the cadastral survey's land cover. Optional
        cover: list[landcover.Surface] = []
        try:
            cover = await cover_task
        except (httpx.HTTPError, OSError, RuntimeError, ValueError) as e:
            logger.warning("geo.cover_failed", extra={"error": str(e)})
        # the newest lidar: the houses swissBUILDINGS3D does not have yet (#66), on the survey's
        # outlines where it has them (#73). Optional
        cloud: lidar.Cloud | None = None
        roofs_check: tuple[float, int] | None = None
        newer: list[swiss.Building] = []
        trees: list[lidar.Tree] = []
        try:
            cloud = await cloud_task
            if cloud is not None:
                roofs_check = await asyncio.to_thread(lidar.survey_roofs, cloud, buildings)
                if roofs_check is not None:
                    log = logger.warning if abs(roofs_check[0]) > ROOFS_OFF else logger.info
                    log(
                        "geo.survey_roofs",
                        extra={
                            "above_lidar": round(roofs_check[0], 2),
                            "buildings": roofs_check[1],
                        },
                    )
                survey = await _survey(e0, n0, cloud, buildings, radius, cover, client)
                newer = await asyncio.to_thread(
                    lidar.new_buildings,
                    cloud,
                    buildings,
                    ground,
                    radius,
                    step,
                    landcover.polygons(survey, "batiment"),
                )
                # and its trees and bushes (#50)
                trees = await asyncio.to_thread(lidar.trees, cloud, ground, radius, step)
        except (httpx.HTTPError, OSError, RuntimeError, ValueError) as e:
            logger.warning("geo.lidar_failed", extra={"error": str(e)})
        buildings = [*buildings, *newer]
        recs: list[roofs.Record] | None = None
        found: list[roofs.Plant] | None = None
        try:
            recs = await records_task
        except (httpx.HTTPError, RuntimeError, ValueError) as e:
            logger.warning("geo.register_failed", extra={"register": roofs.GWR, "error": str(e)})
        try:
            found = await plants_task
        except (httpx.HTTPError, RuntimeError, ValueError) as e:
            logger.warning("geo.register_failed", extra={"register": roofs.PLANTS, "error": str(e)})
        # the far landscape (the horizon: the lake, the Alps, the Jura): optional, the rest stands without it
        try:
            far_heights = await far.heights(e0, n0, client, ground, radius, step)
            mid_photo, far_photo = await far.photos(e0, n0, client)
        except (httpx.HTTPError, RuntimeError, ValueError, OSError) as e:
            logger.warning("geo.far_failed", extra={"error": str(e)})
            far_heights = None
    out = context_dir(project_root)
    tmp = out.with_name("context.tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    (tmp / "terrain.bin").write_bytes(ground.astype("<f4").tobytes())
    # the WMS's JPEG is heavy (6 MB): 3600 px (11 cm a pixel over 400 m) at a quality the viewer does not tell apart
    img = Image.open(io.BytesIO(photo)).convert("RGB")
    if img.width > PHOTO_PIXELS:
        img = img.resize((PHOTO_PIXELS, PHOTO_PIXELS), Image.Resampling.LANCZOS)
    img.save(tmp / "photo.jpg", "JPEG", quality=75, optimize=True, progressive=True)
    rows = [dict(b.__dict__) for b in buildings]
    # the roofs drawn (#143); without a register's answer, decided again at the next start
    try:
        counts = await asyncio.to_thread(_decide_roofs, rows, np.asarray(img), radius, recs, found)
        logger.info("geo.roofs", extra=counts)
    # heuristics over whatever meshes the survey has: the surroundings stand without them
    except Exception as e:
        logger.warning("geo.roofs_failed", extra={"error": str(e)})
        rows = [dict(b.__dict__) for b in buildings]
        recs = None
    (tmp / "buildings.json").write_text(
        json.dumps({"buildings": rows}, separators=(",", ":")),
        encoding="utf-8",
    )
    cover_meta: dict[str, Any] | None = None
    if cover:
        ext = min(radius, COVER_EXTENT)
        m = landcover.masks(cover, ext)
        (tmp / "cover.png").write_bytes(landcover.cover_png(m))
        m2 = landcover.masks(cover, ext, landcover.CHANNELS2)
        (tmp / "cover2.png").write_bytes(landcover.cover_png(m2))
        rgb = np.asarray(img)
        (tmp / "tint.png").write_bytes(landcover.cover_png(landcover.tint(cover, rgb, ext, radius)))
        cover_meta = {
            "file": "cover.png",
            "extent": ext,
            "cell": landcover.MASK_CELL,
            "channels": list(landcover.NAMES),
            # what used to keep the photo (#74): R field, G wood, B water, A pool
            "file2": "cover2.png",
            "channels2": list(landcover.NAMES2),
            # each surface's colour on the photo, shadows left out: the kit's finishes take it (#74)
            "tint": "tint.png",
            # the photo's mean colour (sRGB) under each: the kit tints its finishes relative to it
            "colours": landcover.class_colours(m, rgb, ext, radius),
            "surfaces": len(cover),
        }
    if trees:
        (tmp / "trees.json").write_text(
            json.dumps(
                {"trees": [[t.x, t.ground, t.z, t.height, t.radius, t.kind] for t in trees]},
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )
    if cloud is not None:
        (tmp / HEIGHTS).write_bytes(placement.lidar_heights(cloud).astype("<f4").tobytes())
    if far_heights is not None:
        (tmp / "far.bin").write_bytes(far_heights.astype("<f4").tobytes())
        (tmp / "far-mid.jpg").write_bytes(mid_photo)
        (tmp / "far.jpg").write_bytes(far_photo)
    center = float(ground[ground.shape[0] // 2, ground.shape[1] // 2])
    ctx: dict[str, Any] = {
        "version": VERSION,
        "place": {"label": place.label, "kind": place.kind, "e": e0, "n": n0},
        "radius": radius,
        "terrain": {"file": "terrain.bin", "size": int(ground.shape[0]), "step": step},
        "photo": {"file": "photo.jpg", "pixels": img.width},
        "buildings": {
            "file": "buildings.json",
            "count": len(buildings),
            "lidar": len(newer),
            "altitudes": ALTITUDES,
            **({"roofs": ROOFS} if recs is not None and found is not None else {}),
            # the survey's roofs above the lidar's (median, metres): about 0, a warning past ROOFS_OFF
            "above_lidar": round(roofs_check[0], 2) if roofs_check else None,
        },
        "lidar": {"year": cloud.year} if cloud is not None else None,
        # None: no lidar cloud there. Missing: fetched before #141, asked when a house is first placed
        "heights": {"file": HEIGHTS, "year": cloud.year} if cloud is not None else None,
        # [local x, foot altitude, local z, height, crown radius, kind]
        "trees": {"file": "trees.json", "count": len(trees)} if trees else None,
        # masks on a 0.25 m grid over ± extent (R asphalt, G lawn, B paving, A gravel)
        "cover": cover_meta,
        # rings by azimuths, azimuth a at x = r cos a, z = r sin a; photos north up over ± their extent
        "far": {
            "file": "far.bin",
            "radii": far.radii().tolist(),
            "azimuths": far.AZIMUTHS,
            "photos": [
                {"file": "far-mid.jpg", "extent": far.MID},
                {"file": "far.jpg", "extent": far.EXTENT},
            ],
        }
        if far_heights is not None
        else None,
        # a first guess: the scene's origin on the searched point, its -z to the north, its y=0 on
        # the ground there. The owner sets it right in the alignment editor.
        "alignment": {
            "x": 0.0,
            "z": 0.0,
            "rotation": 0.0,
            "ground": round(center, 2),
            # the 3D near the house (trees, ground by type), the photo beyond: the owner may change it
            "near": NEAR,
            "set": False,
        },
        "credits": [
            *(LIDAR_CREDITS if cloud is not None else CREDITS),
            *([COVER_CREDIT] if cover else []),
        ],
        "fetched_at": datetime.now(UTC).isoformat(),
    }
    (tmp / "context.json").write_text(json.dumps(ctx, indent=1), encoding="utf-8")
    shutil.rmtree(out, ignore_errors=True)
    tmp.replace(out)
    return ctx


async def place_house(
    project_root: Path,
    ctx: dict[str, Any],
    roofs_seen: np.ndarray,
    x0: float,
    z0: float,
    walls: Any,
) -> tuple[placement.Placement, str, int | None] | None:
    """Where the scene's house stands (#141): on the lidar's roofs, else on the survey's. With which of
    the two it was matched ("lidar", "survey") and the lidar's year. Nothing is saved but the heights."""
    ctx = await _with_heights(project_root, ctx)

    def fit() -> tuple[placement.Placement, str, int | None] | None:
        d = context_dir(project_root)
        t = ctx["terrain"]
        terrain = np.fromfile(d / t["file"], "<f4").reshape(t["size"], t["size"])
        buildings = json.loads((d / ctx["buildings"]["file"]).read_text(encoding="utf-8"))
        rows = buildings["buildings"]
        targets: list[tuple[str, int | None, np.ndarray]] = []
        if ctx.get("heights"):
            n = round(2 * placement.EXTENT / placement.CELL)
            grid = np.fromfile(d / ctx["heights"]["file"], "<f4").reshape(n, n)
            targets.append(("lidar", ctx["heights"]["year"], grid.astype(np.float64)))
        targets.append(("survey", None, placement.survey_heights(rows)))
        for source, year, target in targets:
            found = placement.fit(
                roofs_seen, x0, z0, target, terrain, ctx["radius"], t["step"], walls, rows
            )
            if found:
                return found, source, year
        return None

    return await asyncio.to_thread(fit)


async def _with_heights(project_root: Path, ctx: dict[str, Any]) -> dict[str, Any]:
    """The context with the lidar's building heights, fetched once for surroundings older than #141."""
    if "heights" in ctx:
        return ctx
    try:
        async with httpx.AsyncClient(headers=swiss.UA, timeout=60, follow_redirects=True) as client:
            cloud = await lidar.cloud(
                ctx["place"]["e"], ctx["place"]["n"], placement.EXTENT, client
            )
    except (httpx.HTTPError, OSError, RuntimeError, ValueError) as e:
        logger.warning("geo.heights_failed", extra={"error": str(e)})
        return ctx
    now = load(project_root)
    if now is None or now.get("fetched_at") != ctx.get("fetched_at"):
        return ctx
    if cloud is not None:
        grid = placement.lidar_heights(cloud).astype("<f4")
        (context_dir(project_root) / HEIGHTS).write_bytes(grid.tobytes())
    now["heights"] = {"file": HEIGHTS, "year": cloud.year} if cloud is not None else None
    save(project_root, now)
    return now


SURVEY_ROUNDS = 3  # attached houses: each round finds one more of a row the land cover missed


async def _survey(
    e0: float,
    n0: float,
    cloud: lidar.Cloud,
    known: list[swiss.Building],
    radius: int,
    cover: list[landcover.Surface],
    client: httpx.AsyncClient,
) -> list[landcover.Surface]:
    """The survey's surfaces under the lidar's new buildings (#73): the land cover's, and, under a part
    of one it does not cover (beyond its extent, a building too small for its outline image), the one
    the survey has at a point inside."""
    found = list(cover)
    seen = {s.key for s in found}
    for _ in range(SURVEY_ROUNDS):
        points = await asyncio.to_thread(
            lidar.unsurveyed, cloud, known, radius, landcover.polygons(found)
        )
        if not points:
            break
        try:
            more = await landcover.surfaces_at(e0, n0, points, client)
        except (httpx.HTTPError, RuntimeError, ValueError) as e:
            logger.warning("geo.survey_failed", extra={"error": str(e)})
            break
        new = [s for s in more if s.key not in seen]
        if not new:
            break
        seen |= {s.key for s in new}
        found += new
    return found


# a plan title block: "BF N°3013 A MONT-SUR-LAUSANNE 1052", "Parcelle n° 412, Commune de Savigny"
_PARCEL = re.compile(
    r"(?:\bBF\b|bien-fonds|biens-fonds|parcelle|Parzelle|Grundstück)\s*(?:n[°o]?\.?\s*|Nr\.?\s*)?(\d{1,6})"
    r"[\s,]+(?:[àaÀA]\s+|de\s+|commune\s+de\s+|in\s+|Gemeinde\s+)?([A-ZÀ-Ÿa-zà-ÿ][A-ZÀ-Ÿa-zà-ÿ' .-]{2,40}?)"
    r"(?=\s+\d{4}\b|\s*\n|\s*$|,)",
    re.IGNORECASE,
)


def suggestion_from_plans(pdfs: list[Path]) -> str | None:
    """'3013 Mont-sur-Lausanne' from a plan's title block, when it names the parcel."""
    try:
        import pymupdf
    except ImportError:  # pragma: no cover
        return None
    for pdf in pdfs:
        try:
            doc = pymupdf.open(pdf)  # type: ignore[no-untyped-call]
        except Exception:
            continue
        try:
            for k in range(min(3, len(doc))):
                page = doc[k]
                m = _PARCEL.search(page.get_text())  # type: ignore[no-untyped-call]
                if m:
                    commune = m.group(2).strip(" .-")
                    small = {
                        "sur",
                        "sous",
                        "de",
                        "des",
                        "du",
                        "la",
                        "le",
                        "les",
                        "en",
                        "am",
                        "an",
                        "im",
                    }
                    words = commune.lower().split("-")
                    commune = "-".join(
                        w if i and w in small else w.capitalize() for i, w in enumerate(words)
                    )
                    return f"{m.group(1)} {commune}"
        finally:
            doc.close()  # type: ignore[no-untyped-call]
    return None
