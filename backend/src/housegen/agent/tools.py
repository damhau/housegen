"""Builder tools: JSON schemas + handlers bound to a workspace and the renderer."""

from __future__ import annotations

import io
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from housegen.agent.workspace import Workspace, WorkspaceError
from housegen.core.exceptions import RenderError
from housegen.llm.types import ImagePart, TextPart, ToolSpec
from housegen.projects.storage import PlanSheet
from housegen.render.renderer import RenderResult, SceneRenderer

logger = logging.getLogger(__name__)

ToolOutput = tuple[list[TextPart | ImagePart], bool]  # (content, is_error)
Handler = Callable[[dict[str, Any]], Awaitable[ToolOutput]]

VALID_VIEWS = [
    "north",
    "south",
    "east",
    "west",
    "northeast",
    "northwest",
    "southeast",
    "southwest",
    "aerial",
    "top",
    "north-photo",
    "south-photo",
    "east-photo",
    "west-photo",
    "north-elevation",
    "south-elevation",
    "east-elevation",
    "west-elevation",
]
CAMERA_OVERRIDES = ("eye_height", "distance", "azimuth", "fov", "target_height")

TOOL_SPECS: list[ToolSpec] = [
    ToolSpec(
        name="list_files",
        description=(
            "List the JavaScript modules in the scene workspace (src/) and the read-only kit "
            "sources (kit/house.js, kit/runtime.js)."
        ),
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    ToolSpec(
        name="read_file",
        description=(
            "Read a module from the workspace, or a kit source (kit/house.js, kit/runtime.js) "
            "when you need to know exactly how a component or the runtime behaves."
        ),
        input_schema={
            "type": "object",
            "properties": {"path": {"type": "string", "description": "e.g. src/shell.js"}},
            "required": ["path"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="write_file",
        description="Create or fully replace a module in src/. Use for new files or substantial rewrites.",
        input_schema={
            "type": "object",
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="edit_file",
        description=(
            "Replace one exact, unique occurrence of old_string with new_string in a module. For a "
            "single tiny change; use apply_patch for several edits or several files at once."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "old_string": {"type": "string"},
                "new_string": {"type": "string"},
            },
            "required": ["path", "old_string", "new_string"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="apply_patch",
        description=(
            "Apply several edits across one or more modules in ONE call, in the patch grammar:\n"
            "*** Begin Patch\n*** Update File: src/shell.js\n@@ optional anchor line\n context line\n"
            "-old line\n+new line\n*** Add File: src/entrance.js\n+every line of the new file prefixed with +\n"
            "*** Delete File: src/old.js\n*** End Patch\n"
            "Hunks are located by their context lines (exact, then ignoring whitespace). The whole "
            "patch is rejected on the first hunk that does not apply and nothing is written; the "
            "error names the hunk. Prefer this over several edit_file calls: decide all the changes "
            "for a round, apply them in one patch, then render. Paths: src/*.js only."
        ),
        input_schema={
            "type": "object",
            "properties": {"patch": {"type": "string"}},
            "required": ["patch"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="delete_file",
        description="Delete a module from src/ (not scene.js).",
        input_schema={
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="render_views",
        description=(
            "Render the current scene headless from the given named views and return the screenshots plus any "
            "JavaScript errors. Views: "
            + ", ".join(VALID_VIEWS)
            + " or a custom view returned by buildScene. north/south/east/west are elevated wide shots "
            "(eye about 4 m, whole building in frame): use them for massing and roof shape. The '-photo' "
            "views stand at 1.6 m in front of the façade like the photographer: use them to compare "
            "heights, sill/lintel levels, roof visibility and overhangs with a photo. The '-elevation' "
            "views are straight-on and near-orthographic, like an architect's elevation drawing: use them "
            "to compare a façade with its elevation sheet. The optional camera parameters apply to every "
            "side view of this call and replace the preset (aerial/top/elevation/custom views ignore "
            "them): use them to reproduce a photo's viewpoint."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "views": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 6,
                },
                "quality": {
                    "type": "string",
                    "enum": ["low", "medium", "high"],
                    "description": "leave it out: the scene stays loaded at the run's quality until your next edit, and another quality loads it again",
                },
                "eye_height": {
                    "type": "number",
                    "description": "camera height in metres above the house base (a person: 1.6)",
                },
                "distance": {
                    "type": "number",
                    "description": "distance from the house centre as a factor of the auto-framing radius (1 = preset; 0.5 = twice as close)",
                },
                "azimuth": {
                    "type": "number",
                    "description": "camera direction in degrees, 0 = looking at the north façade, 90 = at the east façade (clockwise)",
                },
                "fov": {
                    "type": "number",
                    "description": "vertical field of view in degrees (phone about 50 to 60)",
                },
                "target_height": {
                    "type": "number",
                    "description": "height in metres above the house base the camera looks at",
                },
            },
            "required": ["views"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="inspect_image",
        description=(
            "Zoom: return a region of a photo, plan sheet or render at native resolution "
            "(plan sheets are re-rendered from the PDF at 300 dpi). name = a photo label "
            "('north', 'south', 'east', 'west', 'extra-3'), a plan sheet ('plan-2') or a render view "
            "('render-north'). x, y, w, h are pixel coordinates in the image as you received it; "
            "the result says the crop's scale. Use it to read dimension strings on the plans and "
            "small façade details (window divisions, shutters, cladding lines) instead of guessing."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "x": {"type": "integer", "minimum": 0},
                "y": {"type": "integer", "minimum": 0},
                "w": {"type": "integer", "minimum": 8},
                "h": {"type": "integer", "minimum": 8},
            },
            "required": ["name", "x", "y", "w", "h"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="check_scene",
        description="Load the scene headless and report JavaScript errors without returning images (fast).",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    ToolSpec(
        name="finish",
        description="End your turn. Call only after check_scene reports zero errors.",
        input_schema={
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "What the scene contains and known deviations.",
                },
                "suggestions": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 8,
                    "description": (
                        "Optional additions you saw in the photos and deliberately left out, one "
                        "concrete item each, phrased as what you saw ('the blue car on the west "
                        "driveway', 'the hedge on the street side'). The user picks the ones they want."
                    ),
                },
                "questions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": {"type": "string"},
                            "assumed": {
                                "type": "string",
                                "description": "what you built meanwhile",
                            },
                            "options": {
                                "type": "array",
                                "items": {"type": "string"},
                                "maxItems": 4,
                                "description": (
                                    "the two to four answers you see, a few words each: the "
                                    "owner picks one with a click"
                                ),
                            },
                        },
                        "required": ["question"],
                        "additionalProperties": False,
                    },
                    "maxItems": 4,
                    "description": (
                        "Questions for the owner where the plans and photos left you guessing "
                        "('the north and south photo labels disagree with the plan; which is "
                        "right?'), one thing each, with what you assumed meanwhile and the "
                        "answers you see."
                    ),
                },
            },
            "required": ["summary"],
            "additionalProperties": False,
        },
    ),
]


PLAN_OK = 0.8  # the plan-check coverage below which an interior storey must be fixed
PLAN_TRIES = 3  # plan checks of one storey after which `finish` lets a low one through

CHECK_PLAN_SPEC = ToolSpec(
    name="check_plan",
    description=(
        "Lay your model's floor plan over a plan sheet: the storey seen from above, cut at 1.2 m, "
        "registered on the sheet automatically (scale and position), drawn over it: red = your walls "
        "and partitions, green = your door leaves, orange = your furniture footprints, grey = the "
        "sheet. Returns that overlay, the registration and the share of your walls that lie on drawn "
        "lines. Use it after writing or moving walls: every red wall must sit on a drawn wall, every "
        "drawn wall of the storey must be under red, doors where the plan draws them. Zoom on a "
        "doubtful area with inspect_image on the plan sheet. storey: 1 = the lowest floor plan in "
        "the scene (the order of your floorPlan calls by height)."
    ),
    input_schema={
        "type": "object",
        "properties": {
            "sheet": {"type": "integer", "minimum": 1, "description": "the plan sheet, as plan-N"},
            "storey": {"type": "integer", "minimum": 1, "description": "default 1"},
            "region": {
                "type": "array",
                "items": {"type": "integer"},
                "minItems": 4,
                "maxItems": 4,
                "description": (
                    "[x, y, w, h] in the sheet's pixels: the drawing of this storey when the sheet "
                    "holds several drawings, stamps or a legend (recommended on photographed or "
                    "crowded sheets)"
                ),
            },
            "dimension": {
                "type": "object",
                "properties": {
                    "metres": {
                        "type": "number",
                        "description": "a dimension written on the plan, in metres",
                    },
                    "px": {"type": "number", "description": "its length on the sheet, in pixels"},
                },
                "required": ["metres", "px"],
                "additionalProperties": False,
                "description": (
                    "the sheet's scale from one dimension line (e.g. the overall width): fixes the "
                    "scale when the sheet is a photograph or its scale is not the usual one"
                ),
            },
        },
        "required": ["sheet"],
        "additionalProperties": False,
    },
)


MEASURE_SPEC = ToolSpec(
    name="measure",
    description=(
        "Measure the furniture of your interior instead of judging it from renders: every piece "
        "(userData.kind 'furniture') with its room, centre [x, z], width x depth x height, rotation, "
        "how high its base is above the room's floor and how far it is from the nearest wall; then "
        "what is wrong, with the numbers: rooms off the area printed on the plan, pieces floating, "
        "sunk, overhanging or overlapping, wall-hung pieces off the wall, pieces through a wall or "
        "outside their room, windows blocked, passages under 80 cm between doors, under 60 cm beside "
        "a bed or in front of a sofa, under 90 cm in front of a wardrobe, a kitchen run or an "
        "appliance, a door swinging into a piece, sizes unusual for the kind of piece or its room. "
        "Scope it to a room (part of its name) or a storey; without either, the whole house. The "
        "findings are also in every render's audit; this lists them all, with every piece."
    ),
    input_schema={
        "type": "object",
        "properties": {
            "room": {
                "type": "string",
                "description": "part of a room's name, e.g. 'Chambre 2' (case-insensitive)",
            },
            "storey": {
                "type": "integer",
                "minimum": 1,
                "description": "1 = the lowest floor plan, as in check_plan",
            },
        },
        "additionalProperties": False,
    },
)
MEASURE_MAX_PIECES = 120  # a whole furnished house is longer: the tool says to narrow it

# ---- the conversation's turn (#35): its own finish, and the two ways it ends without one ----

CHAT_FINISH_SPEC = ToolSpec(
    name="finish",
    description=(
        "End a small change you made yourself, once check_scene reports zero errors: a version "
        "is saved. summary is your answer to the owner: one or two sentences, in their language, "
        "saying what you changed (not how)."
    ),
    input_schema={
        "type": "object",
        "properties": {"summary": {"type": "string"}},
        "required": ["summary"],
        "additionalProperties": False,
    },
)
HAND_OVER_SPEC = ToolSpec(
    name="hand_over",
    description=(
        "Give a change to the builder, who has the plans, the photographs and a few minutes: "
        "anything bigger than a small local change. request is what it gets and what the owner "
        "sees as 'Applying: …': one precise sentence or a short paragraph, in the owner's "
        "language, with what the conversation clarified. While another job runs, the change "
        "waits for it to end. kind 'interior' furnishes the house from the floor plans again "
        "(rooms, partitions, furniture): only when the owner asks to furnish or redo the whole "
        "interior; every other change is 'modify'."
    ),
    input_schema={
        "type": "object",
        "properties": {
            "request": {"type": "string"},
            "kind": {"type": "string", "enum": ["modify", "interior"]},
            "reply": {
                "type": "string",
                "description": "one short line to the owner before the work starts (optional)",
            },
        },
        "required": ["request"],
        "additionalProperties": False,
    },
)
RESTORE_SPEC = ToolSpec(
    name="restore_version",
    description=(
        "Go back to a saved version ('undo', 'go back to version 4'): its files become the "
        "scene again and a new version records it. 'Undo' is the version before the current one."
    ),
    input_schema={
        "type": "object",
        "properties": {"number": {"type": "integer", "minimum": 1}},
        "required": ["number"],
        "additionalProperties": False,
    },
)
_WORKSPACE_READ = ("list_files", "read_file", "inspect_image")


def chat_specs(can_change: bool, interior: bool) -> list[ToolSpec]:
    """The chat turn's tools: reading, and with `can_change` (no other job running) editing,
    rendering, finishing a small change and going back to a version; handing over always."""
    if not can_change:
        return [t for t in TOOL_SPECS if t.name in _WORKSPACE_READ] + [HAND_OVER_SPEC]
    specs = [t for t in TOOL_SPECS if t.name != "finish"]
    if interior:
        specs += [CHECK_PLAN_SPEC, MEASURE_SPEC]
    return [*specs, CHAT_FINISH_SPEC, HAND_OVER_SPEC, RESTORE_SPEC]


def format_measure(layout: dict[str, Any] | None, room: str | None, storey: int | None) -> str:
    """The measure tool's text from the scene's layout report (kit/layout.js layoutReport)."""
    if not layout:
        return (
            "The scene reports no furniture layout: its renderer has no measure (an older kit) or "
            "the scene has no floor plan."
        )
    key = (room or "").strip().lower()

    def wanted(r: str | None, s: int | None) -> bool:
        return (not key or (r or "").lower().find(key) >= 0) and (storey is None or s == storey)

    rooms = {r["name"]: r for r in layout.get("rooms", [])}
    pieces = [p for p in layout.get("pieces", []) if wanted(p.get("room"), p.get("storey"))]
    findings = [
        f
        for f in layout.get("findings", [])
        if (f.get("room") is None and not key and storey is None)
        or (f.get("room") and wanted(f["room"], rooms.get(f["room"], {}).get("storey")))
    ]
    scope = (
        " ".join(
            x
            for x in (
                f"storey {storey}" if storey else "",
                f'rooms matching "{room}"' if key else "",
            )
            if x
        )
        or "the whole house"
    )
    lines = [f"measure — {scope}: {len(pieces)} pieces, {len(findings)} findings"]
    if pieces:
        lines.append(
            "piece · type · room · centre [x, z] · w x d x h m · turned · base above floor · to wall"
        )
        for p in pieces[:MEASURE_MAX_PIECES]:
            at = p.get("at") or [0, 0]
            wall = p.get("wall")
            lines.append(
                f"{p['name']} · {p.get('type', '')} · {p.get('room', '')} · [{at[0]:.2f}, {at[1]:.2f}] · "
                f"{p['w']:.2f} x {p['d']:.2f} x {p['h']:.2f} · {p.get('rot', 0)}° · "
                f"{p.get('bottom', 0):.2f} · {'-' if wall is None else f'{wall:.2f}'}"
            )
        if len(pieces) > MEASURE_MAX_PIECES:
            lines.append(
                f"… {len(pieces) - MEASURE_MAX_PIECES} more pieces: narrow it with room or storey"
            )
    if findings:
        lines.append("Findings:")
        lines.extend(f"- {f['kind']}: {f['text']}" for f in findings)
    elif pieces:
        lines.append("No findings: the layout passes every check.")
    return "\n".join(lines)


class ImageSources:
    """Where inspect_image finds the images the model has seen (photos by label, plan sheets)."""

    def __init__(
        self,
        photos: dict[str, Path] | None = None,
        extras: list[Path] | None = None,
        plan_pages: list[Path] | None = None,
        plan_pdf: Path | None = None,
        attached: list[Path] | None = None,
        plan_sheets: list[PlanSheet] | None = None,
    ) -> None:
        """`plan_sheets` (#10) maps each 'plan-N' onto its document's PDF and page; the older
        `plan_pages` + `plan_pdf` pair describes a single document."""
        self.photos = dict(photos or {})
        for i, p in enumerate(extras or [], 1):
            self.photos[f"extra-{i}"] = p
        for i, p in enumerate(attached or [], 1):
            self.photos[f"attached-{i}"] = p
        if plan_sheets is not None:
            self.sheets = list(plan_sheets)
        else:
            self.sheets = [
                PlanSheet(index=i, document=1, page=i, png=png, pdf=plan_pdf or Path())
                for i, png in enumerate(plan_pages or [], 1)
            ]

    def photo_names(self) -> list[str]:
        return list(self.photos)

    def photo(self, name: str) -> Path | None:
        return self.photos.get(name)

    def plan_page(self, page: int) -> Path | None:
        if 1 <= page <= len(self.sheets):
            return self.sheets[page - 1].png
        return None

    def plan_clip(self, page: int, x: int, y: int, w: int, h: int, shown: Path) -> ImagePart | None:
        """Re-render a region of the PDF page at 300 dpi (dimension strings become readable)."""
        sheet = self.sheets[page - 1] if 1 <= page <= len(self.sheets) else None
        if sheet is None or not sheet.pdf.exists():
            return None
        import pymupdf
        from PIL import Image

        with Image.open(shown) as im:
            sw, sh = im.size
        doc = pymupdf.open(sheet.pdf)  # type: ignore[no-untyped-call]
        try:
            pg = doc[sheet.page - 1]
            rect = pg.rect
            fx, fy = rect.width / sw, rect.height / sh
            clip = pymupdf.Rect(x * fx, y * fy, (x + w) * fx, (y + h) * fy) & rect  # type: ignore[no-untyped-call]
            if clip.is_empty:
                return None
            zoom = 300 / 72
            pix = pg.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=clip, alpha=False)  # type: ignore[no-untyped-call]
            data = pix.tobytes("png")  # type: ignore[no-untyped-call]
        finally:
            doc.close()  # type: ignore[no-untyped-call]
        scale = 300 / (72 / fx) if fx else 1.0
        return ImagePart.from_bytes(
            data,
            "image/png",
            label=f"{shown.stem} region x={x} y={y} w={w} h={h} at 300 dpi (scale {scale:.1f}x)",
        )


def crop_image(
    shown: Path, source: Path, x: int, y: int, w: int, h: int, label: str
) -> list[TextPart | ImagePart]:
    """Crop `source` (the original, possibly larger than `shown`) using coordinates in `shown`."""
    from PIL import Image, ImageOps

    with Image.open(shown) as im:
        sw, sh = im.size
    with Image.open(source) as raw:
        src: Image.Image = ImageOps.exif_transpose(raw) or raw
        fx, fy = src.width / sw, src.height / sh
        box = (
            max(0, int(x * fx)),
            max(0, int(y * fy)),
            min(src.width, int((x + w) * fx)),
            min(src.height, int((y + h) * fy)),
        )
        if box[2] - box[0] < 4 or box[3] - box[1] < 4:
            return [TextPart(text=f"region outside the image ({sw}x{sh})")]
        crop = src.crop(box).convert("RGB")
        if max(crop.size) > 1600:
            crop.thumbnail((1600, 1600))
        buf = io.BytesIO()
        crop.save(buf, "JPEG", quality=90)
    return [
        ImagePart.from_bytes(
            buf.getvalue(),
            "image/jpeg",
            label=f"{label} region x={x} y={y} w={w} h={h} (source {src.width}x{src.height}, scale {fx:.1f}x)",
        )
    ]


class BuilderTools:
    def __init__(
        self,
        workspace: Workspace,
        renderer: SceneRenderer,
        scene_url: str | Callable[[], str],
        renders_dir: Path,
        on_render: Callable[[dict[str, Path], list[str]], Awaitable[None]] | None = None,
        images: ImageSources | None = None,
    ) -> None:
        self.ws = workspace
        self.images = images or ImageSources()
        self.renderer = renderer
        self._scene_url = scene_url
        self.renders_dir = renders_dir
        self.on_render = on_render
        self.last_render_errors: list[str] = []
        self.rendered_views: set[str] = set()
        self.last_rendered: list[str] = []  # the views of the latest render_views call
        self.last_check_ok = False
        self.edits = 0  # workspace changes made through these tools
        self.rendered_edits = 0  # how many of them the last scene load had
        self.render_ms_total = 0  # every render this instance ran (per-turn deltas, #13)
        self.default_quality = "medium"  # in-loop renders when the model gives no quality (#18)
        self.sheet_labels: dict[int, str] = {}  # plan sheet number → the intake's label (its scale)
        # interiors: each storey's latest plan-check coverage and how many checks it had
        self.plan_coverage: dict[int, float] = {}
        self.plan_checks: dict[int, int] = {}
        # the tools the model is offered: the exterior set; the interior job adds check_plan and measure
        self.specs: list[ToolSpec] = TOOL_SPECS
        # the scene audit in render_views / check_scene results: the interior job's (#67, #70); the
        # exterior build path keeps it in the render log only (docs/build-path-2026-09-07.md)
        self.show_audit = False
        self.handlers: dict[str, Handler] = {
            "list_files": self.list_files,
            "read_file": self.read_file,
            "write_file": self.write_file,
            "edit_file": self.edit_file,
            "apply_patch": self.apply_patch,
            "delete_file": self.delete_file,
            "render_views": self.render_views,
            "inspect_image": self.inspect_image,
            "check_scene": self.check_scene,
            "check_plan": self.check_plan,
            "measure": self.measure,
        }

    @property
    def scene_url(self) -> str:
        """The page of the files as they are now: an edit gives it another address."""
        return self._scene_url() if callable(self._scene_url) else self._scene_url

    async def call(self, name: str, args: dict[str, Any]) -> ToolOutput:
        handler = self.handlers.get(name)
        if handler is None:
            return [TextPart(text=f"unknown tool {name}")], True
        try:
            return await handler(args)
        except WorkspaceError as e:
            return [TextPart(text=f"workspace error: {e}")], True
        except RenderError as e:
            return [TextPart(text=f"render error: {e}")], True
        except Exception as e:  # keep the loop alive; the model can react
            logger.exception("tool.failed", extra={"tool": name})
            return [TextPart(text=f"tool {name} failed: {e}")], True

    async def list_files(self, _: dict[str, Any]) -> ToolOutput:
        files = self.ws.list_files()
        return [
            TextPart(
                text="\n".join(
                    f"{f['path']}  ({f['lines']} lines){'  [read-only]' if f.get('readonly') else ''}"
                    for f in files
                )
                or "(empty)"
            )
        ], False

    async def read_file(self, a: dict[str, Any]) -> ToolOutput:
        return [TextPart(text=self.ws.read(str(a["path"])))], False

    async def write_file(self, a: dict[str, Any]) -> ToolOutput:
        self.last_check_ok = False
        self.edits += 1
        return [TextPart(text=self.ws.write(str(a["path"]), str(a["content"])))], False

    async def edit_file(self, a: dict[str, Any]) -> ToolOutput:
        self.last_check_ok = False
        self.edits += 1
        return [
            TextPart(text=self.ws.edit(str(a["path"]), str(a["old_string"]), str(a["new_string"])))
        ], False

    async def apply_patch(self, a: dict[str, Any]) -> ToolOutput:
        self.last_check_ok = False
        self.edits += 1
        return [TextPart(text=self.ws.apply_patch(str(a["patch"])))], False

    async def delete_file(self, a: dict[str, Any]) -> ToolOutput:
        self.last_check_ok = False
        self.edits += 1
        return [TextPart(text=self.ws.delete(str(a["path"])))], False

    async def render_views(self, a: dict[str, Any]) -> ToolOutput:
        views = [str(v) for v in a.get("views", [])][:6] or ["southeast"]
        # the run's in-loop quality (RENDER_QUALITY, high on the GPU render service: the builder
        # then sees the picture the saved version gets);
        # the version snapshot the user and the critic see is rendered at high by the pipeline
        quality = str(a.get("quality") or self.default_quality)
        camera = {k: float(a[k]) for k in CAMERA_OVERRIDES if a.get(k) is not None}
        res = await self._render(views, quality, camera or None)
        self.last_render_errors = res.errors
        self.render_ms_total += res.duration_ms
        # a render that loaded the scene without an error checks it as check_scene does
        self.last_check_ok = bool(res.images) and not res.errors
        self.rendered_views.update(res.images)
        if res.images:
            self.last_rendered = list(res.images)
        if self.on_render:
            await self.on_render(res.images, res.errors)
        content: list[TextPart | ImagePart] = []
        if res.errors:
            content.append(TextPart(text="JavaScript errors:\n" + "\n".join(res.errors)))
        if res.console:
            content.append(
                TextPart(text="Console warnings/errors:\n" + "\n".join(res.console[:20]))
            )
        for view, path in res.images.items():
            content.append(ImagePart.from_file(path, label=f"Render — view '{view}'"))
        if not res.images:
            content.append(TextPart(text="No image could be produced."))
        if self.show_audit and res.audit:
            content.append(TextPart(text=_audit_text(res.audit)))
        return content, bool(res.errors) and not res.images

    async def inspect_image(self, a: dict[str, Any]) -> ToolOutput:
        name = str(a["name"]).strip().lower()
        x, y, w, h = (int(a[k]) for k in ("x", "y", "w", "h"))
        if name.startswith("render-"):
            src = self.renders_dir / f"{name.removeprefix('render-')}.jpg"
            if not src.exists():
                return [TextPart(text=f"no render named '{name}'; render it first")], True
            return [*crop_image(src, src, x, y, w, h, label=name)], False
        if name.startswith("plan-"):
            try:
                page = int(name.removeprefix("plan-"))
            except ValueError:
                return [TextPart(text="plan sheets are named plan-1, plan-2, …")], True
            shown = self.images.plan_page(page)
            if shown is None:
                return [TextPart(text=f"no plan sheet {page}")], True
            hi = self.images.plan_clip(page, x, y, w, h, shown)
            if hi is not None:
                return [hi], False
            return [*crop_image(shown, shown, x, y, w, h, label=name)], False
        shown = self.images.photo(name)
        if shown is None:
            return [
                TextPart(
                    text=f"no photo named '{name}'. Photos: {', '.join(self.images.photo_names())}"
                )
            ], True
        orig = shown.parent / "orig" / shown.name
        return [*crop_image(shown, orig if orig.exists() else shown, x, y, w, h, label=name)], False

    def finish_blockers(self) -> list[str]:
        """Why `finish` must wait: no clean check_scene after the last edit; on interiors, a storey
        whose last plan check is below PLAN_OK (after PLAN_TRIES checks it is let through: some
        sheets measure poorly, text over walls or other drawings on the sheet)."""
        out = []
        if not self.last_check_ok:
            out.append(
                "after your last edit, run check_scene or render a view (zero errors), then call "
                "finish again."
            )
        low = [
            f"storey {n} ({c:.0%})"
            for n, c in sorted(self.plan_coverage.items())
            if c < PLAN_OK and self.plan_checks.get(n, 0) < PLAN_TRIES
        ]
        if low:
            out.append(
                "the walls of "
                + ", ".join(low)
                + f" do not match the plan (check_plan below {PLAN_OK:.0%}): move them onto the "
                "drawn walls, run check_plan on that storey again, then finish."
            )
        return out

    async def check_plan(self, a: dict[str, Any]) -> ToolOutput:
        """The model's storey section registered on a plan sheet and drawn over it (interiors)."""
        from PIL import Image

        from housegen.agent import plancheck

        sheet_no = int(a["sheet"])
        storey = int(a.get("storey") or 1)
        png = self.images.plan_page(sheet_no)
        if png is None:
            return [TextPart(text=f"no plan sheet {sheet_no}")], True
        view = f"plan-section-{storey}"
        res = await self._render([view], self.default_quality)
        self.render_ms_total += res.duration_ms
        local = getattr(self.renderer, "local", None)
        if res.report is None and local is not None:
            # a render service on an older image returns no report: draw this view in-process
            res = await local.render(self.scene_url, [view], self.renders_dir, quality="low")
            self.render_ms_total += res.duration_ms
        sections = (res.report or {}).get("planSections") or []
        frame = next((s for s in sections if s.get("view") == view), None)
        if res.errors or view not in res.images or frame is None:
            why = "; ".join(res.errors[:3]) or (
                f"the scene has {len(sections)} storeys with a floor plan"
                if res.report is not None
                else "this renderer reports no floor plans"
            )
            return [TextPart(text=f"no plan section for storey {storey}: {why}")], True
        b4 = [float(v) for v in frame["bbox"]]
        bbox = (b4[0], b4[1], b4[2], b4[3])
        sheet = self.images.sheets[sheet_no - 1]
        dpi = plancheck.sheet_dpi(sheet.png, sheet.pdf, sheet.page) or 150.0
        hint = plancheck.scale_from_label(self.sheet_labels.get(sheet_no, ""))
        r4 = [int(v) for v in a.get("region") or []]
        region = (r4[0], r4[1], r4[2], r4[3]) if len(r4) == 4 else None
        dim = a.get("dimension") or {}
        ppm_hint = float(dim["px"]) / float(dim["metres"]) if dim.get("metres") else None
        with Image.open(res.images[view]) as section, Image.open(png) as sheet_img:
            reg = plancheck.register(
                section, bbox, sheet_img, dpi, hint, region=region, ppm_hint=ppm_hint
            )
            if reg is None:
                return [
                    TextPart(
                        text="the section has no walls to register (no floorPlan walls at 1.2 m?)"
                    )
                ], True
            jpeg = plancheck.overlay(section, sheet_img, reg, bbox)
        self.plan_coverage[storey] = reg.coverage
        self.plan_checks[storey] = self.plan_checks.get(storey, 0) + 1
        verdict = (
            "Good: the walls match the plan."
            if reg.coverage >= 0.9
            else "Close: look at the overlay for the walls off the plan."
            if reg.coverage >= PLAN_OK
            else "This storey does NOT match the plan: fix its walls before anything else (furniture "
            "stands on them), then check_plan again. finish is refused until it reaches "
            f"{PLAN_OK:.0%}."
        )
        if reg.score < 0.33 and not (region and ppm_hint):
            verdict = (
                "Registration uncertain (the section matches the sheet poorly wherever it is put): "
                "look at the overlay; if your walls are not over the right drawing, call check_plan "
                "again with region (the drawing's box on the sheet) and dimension (a dimension line: "
                "its metres and its length in pixels). "
            ) + verdict
        text = (
            f"{verdict} Storey {storey} (floor at y={frame.get('y')}) on plan-{sheet_no}: registered at 1:{reg.scale} "
            f"({reg.ppm:.1f} px/m, section corner [{bbox[0]:.2f}, {bbox[1]:.2f}] at sheet pixel "
            f"({reg.x0:.0f}, {reg.y0:.0f})). {reg.coverage:.0%} of your walls lie on drawn lines "
            "(a faithful floor reaches ~90 %; the rest is usually dimension text crossing walls). "
            "Look for red off the drawn walls and for drawn walls with no red over them."
        )
        return [
            TextPart(text=text),
            ImagePart.from_bytes(
                jpeg, "image/jpeg", label=f"Plan check — storey {storey} over plan-{sheet_no}"
            ),
        ], False

    async def _load_scene(self) -> RenderResult:
        """The scene without a picture, at the quality of the renders so that they share its page."""
        return await self._render([], self.default_quality)

    async def _render(
        self, views: list[str], quality: str, camera: dict[str, float] | None = None
    ) -> RenderResult:
        self.rendered_edits = self.edits
        return await self.renderer.render(
            self.scene_url, views, self.renders_dir, quality=quality, camera=camera
        )

    async def check_scene(self, _: dict[str, Any]) -> ToolOutput:
        res = await self._load_scene()
        self.last_render_errors = res.errors
        self.render_ms_total += res.duration_ms
        self.last_check_ok = not res.errors
        if res.errors:
            return [TextPart(text="Errors:\n" + "\n".join(res.errors))], True
        out: list[TextPart | ImagePart] = [TextPart(text="OK — scene loaded with no errors.")]
        if self.show_audit and res.audit:
            out.append(TextPart(text=_audit_text(res.audit)))
        return out, False

    async def measure(self, a: dict[str, Any]) -> ToolOutput:
        res = await self._load_scene()
        self.render_ms_total += res.duration_ms
        if res.errors:
            return [TextPart(text="The scene has errors:\n" + "\n".join(res.errors))], True
        layout = (res.report or {}).get("layout")
        storey = int(a["storey"]) if a.get("storey") is not None else None
        room = str(a["room"]) if a.get("room") else None
        return [TextPart(text=format_measure(layout, room, storey))], False


def _audit_text(audit: list[str]) -> str:
    return (
        "Scene audit (measured on the model; fix what applies, measure() gives the numbers):\n"
        + "\n".join(f"- {line}" for line in audit)
    )
