"""The development tools (#69): the GPU guard and `can_push`, on fakes."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
import pytest

from housegen.core.exceptions import RenderError

DEVTOOLS = Path(__file__).resolve().parents[1] / "devtools"


@pytest.fixture
def server(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    monkeypatch.syspath_prepend(str(DEVTOOLS))
    spec = importlib.util.spec_from_file_location(
        "housegen_dev_mcp", DEVTOOLS / "mcp" / "server.py"
    )
    assert spec
    assert spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _answers(monkeypatch: pytest.MonkeyPatch, server: ModuleType, routes: dict[str, Any]) -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        body = routes.get(request.url.path)
        return httpx.Response(404) if body is None else httpx.Response(200, json=body)

    real = httpx.AsyncClient

    def client(**kw: Any) -> httpx.AsyncClient:
        return real(**{**kw, "transport": httpx.MockTransport(handle)})

    monkeypatch.setattr(server.httpx, "AsyncClient", client)
    monkeypatch.setenv("AUTH_READONLY_TOKEN", "t")


@pytest.mark.parametrize(
    "gl",
    [
        "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
        "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits))",
        "no webgl2",
    ],
)
async def test_nothing_is_drawn_without_a_gpu(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch, gl: str
) -> None:
    monkeypatch.setattr(server.get_settings(), "RENDER_SERVICE_URL", "https://render")
    _answers(monkeypatch, server, {"/health": {"gl": gl}})

    async def drawn(*_: Any, **__: Any) -> None:
        raise AssertionError("it drew")

    monkeypatch.setattr(server.RemoteRenderer, "render", drawn)
    with pytest.raises(RenderError, match="without a GPU"):
        await server.render_check("cdc30a72d1ac", 1, ["southeast"], kit="k")


async def test_a_gpu_is_accepted(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server.get_settings(), "RENDER_SERVICE_URL", "https://render")
    _answers(monkeypatch, server, {"/health": {"gl": "ANGLE (NVIDIA, Tesla L4, OpenGL 4.6)"}})
    assert "NVIDIA" in await server.service_gl()


def _job(status: str) -> dict[str, str]:
    return {"id": "j1", "kind": "modify", "status": status, "created_at": "2026-12-28T10:00:00Z"}


async def test_can_push_names_the_job_and_the_gates(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = {"id": "p1", "name": "House", "job": "modify"}
    jobs = [_job("done"), _job("running")]
    _answers(monkeypatch, server, {"/api/v1/projects": [project], "/api/v1/projects/p1/jobs": jobs})
    monkeypatch.setattr(server.gates, "not_run", lambda: ["kit"])
    out = await server.can_push()
    assert not out["ok"]
    assert out["reasons"] == [
        "modify running on House (p1) since 2026-12-28T10:00:00Z: a push restarts it",
        "kit: gates not passed since the last change",
    ]


async def test_can_push_when_nothing_runs(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    _answers(
        monkeypatch, server, {"/api/v1/projects": [{"id": "p1", "name": "House", "job": None}]}
    )
    monkeypatch.setattr(server.gates, "not_run", list)
    assert await server.can_push() == {"ok": True, "reasons": []}


async def test_can_push_warns_when_dev_does_not_answer(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    _answers(monkeypatch, server, {})
    monkeypatch.setattr(server.gates, "not_run", list)
    out = await server.can_push()
    assert not out["ok"]
    assert "did not say" in out["reasons"][0]


def test_a_gate_holds_until_its_folder_changes(server: ModuleType, tmp_path: Path) -> None:
    def git(*args: str) -> None:
        subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
            cwd=tmp_path, check=True, capture_output=True,
        )  # fmt: skip

    gates = sys.modules["gates"]
    git("init")
    for name in ("backend", "kit"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "a.txt").write_text("1")
    git("add", "-A")
    git("commit", "-m", "x")
    assert gates.not_run(tmp_path) == ["backend", "kit"]
    record = tmp_path / ".git" / "housegen-gates.json"
    record.write_text(gates.json.dumps(gates.contents(tmp_path)))
    assert gates.not_run(tmp_path) == []

    (tmp_path / "kit" / "a.txt").write_text("2")
    assert gates.not_run(tmp_path) == ["kit"]
    record.write_text(gates.json.dumps(gates.contents(tmp_path)))
    git("add", "-A")
    git("commit", "-m", "y")
    assert gates.not_run(tmp_path) == []
