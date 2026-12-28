"""A furnished house without its interior (#118)."""

from __future__ import annotations

import pytest

from housegen.projects.clear_interior import MixedSceneError, cleared

SHELL = "import { D } from './dims.js';\nexport function shell(ctx) { ctx.group.add(D); }\n"
ROOMS = "import { floorPlan } from 'housekit/interior';\nexport const rooms = [];\nexport function build(ctx) {}\n"
FURNITURE = "import fx from 'housekit/furnish';\nimport { rooms } from './rooms.js';\nexport async function furnish(ctx) {}\n"


def _scene(body: str, imports: str = "", **more: str) -> dict[str, str]:
    return {
        "src/scene.js": "import { shell } from './shell.js';\nimport { rooms, build as inside } from './rooms.js';\n"
        "import { furnish } from './furniture.js';\n"
        + imports
        + "export async function buildScene(ctx) {\n"
        + body
        + "}\n",
        "src/shell.js": SHELL,
        "src/dims.js": "export const D = 1;\n",
        "src/rooms.js": ROOMS,
        "src/furniture.js": FURNITURE,
        "src/style.js": 'export default { style: "contemporary" };\n',
        **{f"src/{k}.js": v for k, v in more.items()},
    }


def test_the_outside_stays_as_written() -> None:
    files = _scene(
        "  shell(ctx);\n  inside(ctx); // the rooms\n  await furnish(ctx);\n"
        "  const lamps = rooms.map((r) => r.lamp), n = 2;\n".replace(", n = 2", "")
        + "  for (const l of lamps) ctx.group.add(l);\n  if (rooms.length) { inside(ctx); }\n"
        "  if (ctx.late) furnish(ctx);\n  ctx.group.add(...rooms);\n"
        "  return { views: { ...rooms, hall: rooms[0], south: { position: [0, 1, 2] } } };\n"
    )
    out = cleared(files)
    assert sorted(out) == ["src/dims.js", "src/scene.js", "src/shell.js"]
    assert out["src/shell.js"] == SHELL
    scene = out["src/scene.js"]
    assert "shell(ctx);" in scene
    assert "south: { position: [0, 1, 2] }" in scene
    assert "if (ctx.late) {}" in scene
    for gone in ("rooms", "furnish", "inside(", "lamps", "hall"):
        assert gone not in scene.replace("// the rooms", "")


def test_an_exterior_change_made_later_stays() -> None:
    files = _scene(
        "  shell(ctx);\n  inside(ctx);\n  pool(ctx);\n",
        "import { pool } from './pool.js';\n",
        pool="export function pool(ctx) {}\n",
    )
    out = cleared(files)
    assert "pool(ctx);" in out["src/scene.js"]
    assert "src/pool.js" in out


def test_the_kit_used_in_the_entry_module_goes_too() -> None:
    files = _scene(
        "  shell(ctx);\n  const sofa = fx.sofa();\n  ctx.group.add(sofa);\n",
        "import fx from 'housekit/furnish';\n",
    )
    scene = cleared(files)["src/scene.js"]
    assert "housekit/" not in scene
    assert "sofa" not in scene


@pytest.mark.parametrize(
    ("body", "quoted"),
    [
        ("  shell(ctx, rooms);\n", r"\(shell\(ctx, rooms\);\)"),
        ("  const walls = shell(ctx, rooms);\n", ""),
        ("  return furnish(ctx);\n", r"\(return furnish\(ctx\);\)"),
    ],
)
def test_a_scene_that_mixes_both_is_refused(body: str, quoted: str) -> None:
    with pytest.raises(MixedSceneError, match=r"together in src/scene\.js ?" + quoted):
        cleared(_scene(body))
