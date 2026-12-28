"""Tools for a Claude Code session in this repository (#69), registered in .mcp.json: pictures of a saved
version from the GPU render service, the jobs at work on dev, and whether a push would disturb them.

They only read: no model is called, nothing is pushed, prod is never asked."""

from __future__ import annotations

import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

import httpx
from mcp.server.mcpserver import MCPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import gates

from housegen.core.config import get_settings
from housegen.core.exceptions import RenderError
from housegen.render.remote import RemoteRenderer
from housegen.render.renderer import draws_in_software

DEV = os.environ.get("HOUSEGEN_DEV_URL", "https://housegen-dev.apps.dhconsulting.ch")
TOKEN_FILE = Path.home() / ".config/housegen/readonly-token"

server = MCPServer("housegen-dev")


async def _dev(path: str) -> Any:
    token = os.environ.get("AUTH_READONLY_TOKEN") or TOKEN_FILE.read_text().strip()
    async with httpx.AsyncClient(base_url=DEV, timeout=30) as client:
        r = await client.get(f"/api/v1{path}", headers={"Authorization": f"Bearer {token}"})
        r.raise_for_status()
        return r.json()


async def service_gl() -> str:
    """The graphics driver of the render service; refuses one that draws without a GPU."""
    url = get_settings().RENDER_SERVICE_URL.rstrip("/")
    if not url:
        raise RenderError("RENDER_SERVICE_URL is not set: there is no GPU to draw on")
    async with httpx.AsyncClient(timeout=180) as client:  # a stopped machine starts first
        r = await client.get(f"{url}/health")
        r.raise_for_status()
        gl = str(r.json().get("gl"))
    if draws_in_software(gl) or "no webgl2" in gl:
        raise RenderError(f"the render service draws without a GPU ({gl}): nothing was drawn")
    return gl


async def jobs_at_work() -> list[dict[str, Any]]:
    out = []
    for p in await _dev("/projects"):
        if not p["job"]:
            continue
        for j in await _dev(f"/projects/{p['id']}/jobs"):
            if j["status"] in ("queued", "running"):
                out.append({"project": p["id"], "name": p["name"], "job": j["id"], "kind": j["kind"],
                            "status": j["status"], "since": j["created_at"]})  # fmt: skip
    return out


@server.tool()
async def render_check(
    project: str,
    version: int,
    views: list[str],
    kit: str = "",
    look: str = "",
    quality: str = "high",
) -> dict[str, Any]:
    """Pictures of a project's saved version on dev, drawn by the GPU render service: view names
    (`southeast`, `south-photo`, `room-1`, a room's own name…) → JPEG paths, the page's JavaScript
    errors, its layout audit and the graphics driver. `kit` is a renderer snapshot (empty: the viewer's
    default), `look` is `presentation` or `ultra` (empty: the diagnostic picture)."""
    if not re.fullmatch(r"[0-9a-f]{12}", project):
        raise ValueError("project is the 12-character id of the project's address")
    gl = await service_gl()
    kit = kit or (await _dev("/kits"))["latest"]
    url = f"{DEV}/scenes/{project}/versions/{version}/index.html?kit={kit}"
    if look:
        url += f"&look={look}"
    out = Path(tempfile.mkdtemp(prefix=f"housegen-{project}-v{version}-"))
    renderer = RemoteRenderer()
    try:
        res = await renderer.render(url, views, out, quality=quality)
    finally:
        await renderer.close()
    return {
        "images": {v: str(p) for v, p in res.images.items()},
        "missing": [v for v in views if v not in res.images],
        "errors": res.errors,
        "audit": res.audit,
        "kit": kit,
        "gl": gl,
        "seconds": round(res.duration_ms / 1000, 1),
    }


@server.tool()
async def dev_jobs() -> dict[str, Any]:
    """What dev runs now: its version and commit, and the jobs queued or running on any project."""
    health = await _dev("/health")
    return {
        "version": health.get("version"),
        "commit": health.get("commit"),
        "jobs": await jobs_at_work(),
    }


@server.tool()
async def can_push() -> dict[str, Any]:
    """Whether a push to main is fine now (each one restarts dev). It warns and lists the reasons; it
    blocks nothing: jobs at work on dev, gates not passed since the last change
    (`uv run python devtools/gates.py` in backend/ runs those)."""
    reasons = []
    try:
        reasons += [
            f"{j['kind']} {j['status']} on {j['name']} ({j['project']}) since {j['since']}: a push restarts it"
            for j in await jobs_at_work()
        ]
    except (httpx.HTTPError, OSError) as exc:
        reasons.append(f"dev did not say which jobs run: {exc}")
    reasons += [f"{name}: gates not passed since the last change" for name in gates.not_run()]
    return {"ok": not reasons, "reasons": reasons}


if __name__ == "__main__":
    server.run()
