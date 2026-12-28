"""The scene export (#128): the viewer's renderer and the files the house uses."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from typing import Any

import pymupdf
import pytest
from httpx import ASGITransport, AsyncClient

from housegen.core import db
from housegen.core.config import get_settings
from housegen.core.db import session_factory
from housegen.jobs.manager import job_manager
from housegen.projects import crud, export
from housegen.projects.storage import ProjectStorage
from housegen.render.kits import kit_dir, viewer_kit
from housegen.render.renderer import RenderResult

ART = "assets/art"


def _pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page()
    return doc.tobytes()


class FakeRenderer:
    def __init__(self, files: list[str]) -> None:
        self.files = files
        self.urls: list[str] = []

    async def render(self, scene_url: str, views: list[str], *_: Any, **__: Any) -> RenderResult:
        assert views == []
        self.urls.append(scene_url)
        return RenderResult(files=self.files)


@pytest.fixture
async def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    get_settings.cache_clear()
    await db.dispose_db()
    from housegen.main import create_app

    app = create_app()
    await db.init_db()
    monkeypatch.setattr(job_manager, "submit", lambda *a, **k: None)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        yield c
    await db.dispose_db()
    get_settings.cache_clear()


async def _house(client: AsyncClient) -> str:
    r = await client.post(
        "/api/v1/projects",
        data={"name": "Villa Nord"},
        files=[("plans", ("p.pdf", _pdf(), "application/pdf"))],
    )
    pid: str = r.json()["id"]
    async with session_factory()() as s, s.begin():
        await crud.add_version(s, pid, 1, "generation", "Initial build", "built")
    st = ProjectStorage(pid)
    st.ensure()
    st.init_scene_from_template()
    st.snapshot(1)
    return pid


async def test_the_zip_holds_the_viewers_kit_and_only_the_files_the_house_loads(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid = await _house(client)
    kit = kit_dir(viewer_kit())
    art = sorted(p.name for p in (get_settings().KIT_DIR / ART).iterdir() if p.is_file())
    fake = FakeRenderer(
        [
            f"/kit/{ART}/{art[0]}",
            "/kit/versions/x/house.js",
            "/kit/assets/../../backend/pyproject.toml",
            "/kit/assets/gone.glb",
        ]
    )
    monkeypatch.setattr(export, "renderer", fake)

    r = await client.get(f"/api/v1/projects/{pid}/export?version=1")
    assert r.status_code == 200, r.text
    assert 'filename="Villa_Nord-v1.zip"' in r.headers["content-disposition"]
    assert f"/scenes/{pid}/versions/1/index.html?kit={viewer_kit()}" in fake.urls[0]
    assert "look=presentation" in fake.urls[0]

    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        names = set(z.namelist())
        page = z.read("index.html").decode()
        furnish = z.read("kit/furnish.js").decode()
        assert z.read("kit/house.js") == (kit / "house.js").read_bytes()
    assert {n for n in names if n.startswith("kit/assets/")} == {f"kit/{ART}/{art[0]}"}
    assert {f"kit/{p.name}" for p in kit.glob("*.js")} <= names
    assert not any("pyproject" in n for n in names)
    assert '"./kit/house.js"' in page
    assert '"/kit/' not in page
    assert f'__housekitSeed = "{pid}"' in page
    # its addresses are relative: the zip runs from any folder
    assert 'new URL("./assets/", import.meta.url)' in furnish
    assert 'new URL("/kit/' not in furnish


async def test_a_scene_that_did_not_load_is_not_exported_without_its_models(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid = await _house(client)
    monkeypatch.setattr(export, "renderer", FakeRenderer([]))
    r = await client.get(f"/api/v1/projects/{pid}/export?version=1")
    assert r.status_code == 500
    assert r.json()["error"]["code"] == "render_error"


def test_every_address_of_the_viewers_kit_is_rewritten() -> None:
    """A new way to write an address would leave the export looking for /kit/ on its own server."""
    for p in kit_dir(viewer_kit()).glob("*.js"):
        for line in p.read_text(encoding="utf-8").splitlines():
            code = line.split("//")[0]
            if '"/kit/' in code:
                assert 'new URL("/kit/' in code, f"{p.name}: {line.strip()}"
