"""A project archive goes out and comes back as the same project (#34)."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pymupdf
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select

from housegen.core import db
from housegen.core.config import get_settings
from housegen.core.db import session_factory
from housegen.jobs.manager import job_manager
from housegen.projects import crud
from housegen.projects.models import Project
from housegen.projects.storage import ProjectStorage

_SETTINGS = {
    "provider": "openai", "model": "m", "critic_model": "m", "builder_effort": "medium",
    "critic_effort": "medium", "critic_rounds": 2, "render_quality": "high", "max_steps": 30, "max_tokens": 9,
}  # fmt: skip


@pytest.fixture
async def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[AsyncClient]:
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


def _pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page()
    return bytes(doc.tobytes())


async def _new(client: AsyncClient) -> str:
    r = await client.post(
        "/api/v1/projects",
        data={"name": "Villa Nord", "notes": "white render"},
        files=[("plans", ("p.pdf", _pdf(), "application/pdf"))],
    )
    return str(r.json()["id"])


async def _house(client: AsyncClient) -> str:
    pid = await _new(client)
    st = ProjectStorage(pid)
    async with session_factory()() as s, s.begin():
        job = await crud.create_job(s, pid, "modify", "a red door", settings=_SETTINGS)
        waiting = await crud.create_job(s, pid, "modify", "a blue door", status="waiting")
        await crud.add_version(s, pid, 1, "generation", "Initial build", "built")
        await crud.add_version(
            s, pid, 2, "modification", "a red door", "red", suggestions=["a bell"]
        )
        await crud.set_version_critique(
            s, pid, 2, 92, {"overall_score": 92, "summary": "fine", "done": True, "issues": []}
        )
        await crud.update_job(s, job.id, status="done", result_version=2, metrics={"wall_ms": 5})
        await crud.add_chat_message(s, pid, "user", "a red door", job.id)
        await crud.add_chat_message(
            s, pid, "assistant", "done", job.id, 2,
            pictures=[f"/scenes/{pid}/versions/2/renders/south.jpg"],
        )  # fmt: skip
        await crud.add_chat_message(s, pid, "user", "a blue door", waiting.id)
    for n in (1, 2):
        (st.scene_dir / "src" / "door.js").write_text(f"export const v = {n};")
        st.snapshot(n, kit="2020-01-01-gone")
        (st.versions_dir / str(n) / "renders" / "south.jpg").write_bytes(b"jpeg %d" % n)
    (st.scene_dir / "src" / "door.js").write_text("export const half = ")  # a job is at it
    renders = st.job_renders_dir(job.id)
    renders.mkdir(parents=True)
    (renders / "1-south.jpg").write_bytes(b"x")
    return pid


async def _import(client: AsyncClient, archive: bytes) -> Any:
    return await client.post(
        "/api/v1/projects/import", files={"archives": ("h.zip", archive, "application/zip")}
    )


async def _export(client: AsyncClient, pid: str) -> bytes:
    r = await client.get(f"/api/v1/projects/{pid}/archive")
    assert r.status_code == 200, r.text
    return r.content


def _tree(pid: str) -> dict[str, bytes]:
    root = ProjectStorage(pid).root
    kept = ("plans", "photos", "versions")
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in root.rglob("*")
        if p.is_file() and p.relative_to(root).parts[0] in kept
    }


def _manifest(archive: bytes) -> dict[str, Any]:
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        m: dict[str, Any] = json.loads(z.read("manifest.json"))
    m.pop("exported_at")
    return m


async def test_a_project_comes_back_the_same(client: AsyncClient) -> None:
    pid = await _house(client)
    archive = await _export(client, pid)
    assert pid not in json.dumps({k: v for k, v in _manifest(archive).items() if k != "seed"})

    r = await _import(client, archive)
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["id"] != pid
    assert (new["status"], new["current_version"], new["brief"]) == ("ready", 2, "white render")
    assert [v["critic_score"] for v in new["versions"]] == [None, 92]
    assert _tree(new["id"]) == _tree(pid)
    # the half-written working copy is not taken: the current version is
    assert ProjectStorage(new["id"]).scene_files()["src/door.js"] == "export const v = 2;"
    assert not ProjectStorage(new["id"]).jobs_dir.exists()

    chat = (await client.get(f"/api/v1/projects/{new['id']}/chat")).json()
    jobs = {
        j["request_text"]: j
        for j in (await client.get(f"/api/v1/projects/{new['id']}/jobs")).json()
    }
    assert [m["content"] for m in chat] == ["a red door", "done", "a blue door"]
    assert chat[1]["job_id"] == jobs["a red door"]["id"]
    assert chat[1]["pictures"] == [f"/scenes/{new['id']}/versions/2/renders/south.jpg"]

    again = _manifest(await _export(client, new["id"]))
    first = _manifest(archive)
    for m in (first, again):
        for j in m["jobs"]:
            j["status"] = "cancelled" if j["status"] == "waiting" else j["status"]
    assert again == first


async def test_no_run_of_an_archive_starts_again(client: AsyncClient) -> None:
    new = (await _import(client, await _export(client, await _house(client)))).json()["id"]
    async with session_factory()() as s:
        jobs = await crud.list_jobs(s, new)
        assert sorted(j.status for j in jobs) == ["cancelled", "done"]
        assert await crud.active_job(s, new) is None
        assert [j.project_id for j in await crud.waiting_jobs(s)] != [new]


async def test_the_house_keeps_its_furniture_and_an_unknown_renderer_is_served(
    client: AsyncClient,
) -> None:
    pid = await _house(client)
    new = (await _import(client, await _export(client, pid))).json()["id"]
    twice = (await _import(client, await _export(client, new))).json()["id"]
    for p in (pid, new, twice):
        page = await client.get(f"/scenes/{p}/versions/2/index.html")
        assert page.status_code == 200
        assert f'__housekitSeed = "{pid}"' in page.text


async def test_a_project_without_versions_comes_back_new(client: AsyncClient) -> None:
    r = await _import(client, await _export(client, await _new(client)))
    assert r.status_code == 201, r.text
    assert (r.json()["status"], r.json()["current_version"]) == ("new", 0)
    assert (ProjectStorage(r.json()["id"]).scene_dir / "src" / "scene.js").exists()


def _edited(archive: bytes, extra: dict[str, bytes] | None = None, **manifest: Any) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(archive)) as src, zipfile.ZipFile(out, "w") as z:
        for i in src.infolist():
            data = src.read(i)
            if i.filename == "manifest.json":
                m = json.loads(data)
                for k, v in manifest.items():
                    m[k] = {**m[k], **v} if isinstance(v, dict) else v
                data = json.dumps(m).encode()
            z.writestr(i.filename, data)
        for name, data in (extra or {}).items():
            z.writestr(name, data)
    return out.getvalue()


@pytest.mark.parametrize(
    ("extra", "manifest", "why"),
    [
        ({"files/../../evil.js": b"x"}, {}, "a file a project does not have"),
        ({"/etc/evil": b"x"}, {}, "a file a project does not have"),
        ({"files/scene/..\\..\\evil.js": b"x"}, {}, "a file a project does not have"),
        ({"files/seed.txt": b"x"}, {}, "a file a project does not have"),
        ({"files/jobs/a/b.jpg": b"x"}, {}, "a file a project does not have"),
        ({}, {"format": 2}, "format 2"),
        ({}, {"format": "1"}, "format 1"),
        ({}, {"seed": "</script>"}, "seed"),
        ({}, {"project": {"current_version": 7}}, "current version"),
        ({}, {"project": {"settings_json": '{"max_steps": "many"}'}}, "does not describe"),
        ({}, {"project": {"intake_json": '{"summary": 1}'}}, "does not describe"),
        ({}, {"photos": [{"side": "north", "filename": "../x", "original_name": ""}]}, "photos"),
        ({}, {"photos": [{"side": "north", "filename": "n.jpg", "original_name": ""}]}, "misses"),
    ],
)
async def test_a_wrong_archive_leaves_nothing_behind(
    client: AsyncClient, extra: dict[str, bytes], manifest: dict[str, Any], why: str
) -> None:
    archive = _edited(await _export(client, await _house(client)), extra, **manifest)
    projects = get_settings().projects_dir
    before = sorted(p.name for p in projects.iterdir())
    r = await _import(client, archive)
    assert 400 <= r.status_code < 500, r.text
    assert why in r.text
    assert sorted(p.name for p in projects.iterdir()) == before
    assert not list(projects.parent.rglob("evil*"))
    async with session_factory()() as s:
        assert await s.scalar(select(func.count()).select_from(Project)) == 1


async def test_other_files_and_too_large_ones_are_refused(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert "not a zip" in (await _import(client, b"hello")).text
    scene = io.BytesIO()
    with zipfile.ZipFile(scene, "w") as z:
        z.writestr("index.html", "")
    assert "not a project archive" in (await _import(client, scene.getvalue())).text
    archive = await _export(client, await _new(client))
    bomb = _edited(archive, {"files/scene/src/zeros.js": b"0" * (3 << 20)})
    packed = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(bomb)) as src,
        zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as z,
    ):
        for i in src.infolist():
            z.writestr(i.filename, src.read(i))
    monkeypatch.setattr(get_settings(), "IMPORT_MAX_MB", 1)
    assert "unpacks to more" in (await _import(client, packed.getvalue())).text
    assert "larger than" in (await _import(client, bomb)).text
