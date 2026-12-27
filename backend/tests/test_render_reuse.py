"""A scene page stays open for the next render of the same files (#72)."""

from __future__ import annotations

import asyncio
import io
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from housegen.core.config import get_settings
from housegen.projects.storage import ProjectStorage
from housegen.render.renderer import _EFFECTS_OFF, Renderer, RenderResult

URL = "http://app/scenes/p/scene/index.html?kit=k&rev=a"


def _png() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (16, 10), (90, 120, 60)).save(out, "PNG")
    return out.getvalue()


class FakePage:
    def __init__(self, browser: FakeBrowser) -> None:
        self.browser = browser
        self.url = ""
        self.views: list[str] = []
        self.closed = False
        self.lost = False
        self.js_errors: list[str] = []
        self.on_console: Any = None

    def on(self, event: str, handler: Any) -> None:
        if event == "console":
            self.on_console = handler

    async def goto(self, url: str, **_: Any) -> None:
        self.url = url

    async def wait_for_function(self, *_: Any, **__: Any) -> None:
        return None

    async def wait_for_timeout(self, _: float) -> None:
        return None

    async def bring_to_front(self) -> None:
        if self.closed:
            raise RuntimeError("Target page has been closed")

    async def evaluate(self, script: str, arg: Any = None) -> Any:
        if self.closed:
            raise RuntimeError("Target page has been closed")
        if "isContextLost" in script:
            return self.lost
        if "setView" in script:
            self.views.append(arg)
            return True
        if "audit" in script:
            self.browser.audits += 1
            return ["a wall floats"]
        if "report" in script:
            return {"rooms": []}
        return self.js_errors

    async def screenshot(self, **_: Any) -> bytes:
        return _png()

    async def close(self) -> None:
        self.closed = True


class FakeBrowser:
    def __init__(self) -> None:
        self.pages: list[FakePage] = []
        self.audits = 0

    @property
    def open(self) -> list[FakePage]:
        return [p for p in self.pages if not p.closed]

    async def new_page(self) -> FakePage:
        page = FakePage(self)
        self.pages.append(page)
        return page

    async def add_cookies(self, _: Any) -> None:
        return None


@pytest.fixture
def browser(monkeypatch: pytest.MonkeyPatch) -> FakeBrowser:
    fake = FakeBrowser()

    async def itself(*_: Any) -> FakeBrowser:
        return fake

    monkeypatch.setattr(Renderer, "_ensure_browser", itself)
    monkeypatch.setattr(Renderer, "_context", itself)
    monkeypatch.setattr(get_settings(), "RENDER_KEEP_PAGES", 1)
    monkeypatch.setattr(get_settings(), "RENDER_KEEP_S", 60.0)
    return fake


async def test_the_same_files_are_loaded_once(browser: FakeBrowser, tmp_path: Path) -> None:
    r = Renderer()
    first = await r.render(URL, ["north"], tmp_path)
    second = await r.render(URL, ["south", "room-1"], tmp_path)
    assert (first.reused, second.reused) == (False, True)
    assert len(browser.pages) == 1
    assert browser.pages[0].views == ["north", "south", "room-1"]
    assert sorted(second.images) == ["room-1", "south"]
    # what the first load found is reported again, not measured again
    assert second.audit == first.audit == ["a wall floats"]
    assert second.report == {"rooms": []}
    assert browser.audits == 1
    await r.close()


async def test_a_version_and_the_working_copy_it_came_from_share_the_page(
    browser: FakeBrowser, tmp_path: Path
) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    saved = URL.replace("/scene/", "/versions/3/")
    assert (await r.render(saved, ["north"], tmp_path)).reused
    await r.close()


@pytest.mark.parametrize(
    "url",
    [
        URL.replace("rev=a", "rev=b"),
        URL.replace("kit=k", "kit=k2"),
        URL.replace("http://app", "http://other"),
    ],
)
async def test_an_edit_another_kit_or_another_app_loads_again(
    browser: FakeBrowser, tmp_path: Path, url: str
) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    assert not (await r.render(url, ["north"], tmp_path)).reused
    assert len(browser.pages) == 2
    assert len(browser.open) == 1  # the page used longest ago made room
    await r.close()


async def test_a_page_without_a_revision_is_never_kept(
    browser: FakeBrowser, tmp_path: Path
) -> None:
    r = Renderer()
    url = "http://app/scenes/p/scene/index.html?kit=dev"
    for _ in range(2):
        assert not (await r.render(url, ["north"], tmp_path)).reused
    assert len(browser.pages) == 2
    assert browser.open == []


async def test_keeping_no_page_turns_it_off(
    browser: FakeBrowser, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "RENDER_KEEP_PAGES", 0)
    r = Renderer()
    for _ in range(2):
        assert not (await r.render(URL, ["north"], tmp_path)).reused
    assert browser.open == []


async def test_quality_and_camera_matter_only_for_pictures(
    browser: FakeBrowser, tmp_path: Path
) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path, quality="high")
    assert (await r.render(URL, [], tmp_path, quality="low")).reused  # errors, audit, report
    assert not (await r.render(URL, ["north"], tmp_path, camera={"azimuth": 30.0})).reused
    assert (await r.render(URL, ["south"], tmp_path, camera={"azimuth": 30.0})).reused
    assert not (await r.render(URL, ["south"], tmp_path, quality="low")).reused
    await r.close()


async def test_a_page_with_an_error_is_not_kept(browser: FakeBrowser, tmp_path: Path) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    browser.pages[0].js_errors = ["TypeError: x"]
    again = await r.render(URL, ["south"], tmp_path)
    # the reused page went wrong: its pictures are dropped and the scene is loaded again
    assert not again.reused
    assert again.errors == []
    assert browser.pages[0].closed
    assert browser.pages[1].views == ["south"]
    await r.close()


@pytest.mark.parametrize("broken", ["closed", "lost"])
async def test_a_dead_page_is_replaced(browser: FakeBrowser, tmp_path: Path, broken: str) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    setattr(browser.pages[0], broken, True)
    again = await r.render(URL, ["north"], tmp_path)
    assert not again.reused
    assert list(again.images) == ["north"]
    assert len(browser.pages) == 2
    await r.close()


async def test_a_page_that_switched_its_effects_off_is_not_kept(
    browser: FakeBrowser, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    draw = Renderer._draw

    async def slow(scene: Any, views: list[str], out_dir: Path) -> RenderResult:
        scene.console.append("[warning] housekit: effects disabled (a frame took 300 ms)")
        return await draw(scene, views, out_dir)

    monkeypatch.setattr(Renderer, "_draw", staticmethod(slow))
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    assert browser.open == []


async def test_an_idle_page_is_closed(
    browser: FakeBrowser, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "RENDER_KEEP_S", 0.05)
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)
    assert len(browser.open) == 1
    await asyncio.sleep(0.2)
    assert browser.open == []
    assert not (await r.render(URL, ["north"], tmp_path)).reused
    await r.close()


async def test_a_cancelled_render_leaves_no_page_open(
    browser: FakeBrowser, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    r = Renderer()
    await r.render(URL, ["north"], tmp_path)

    async def hang(*_: Any) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(FakePage, "wait_for_timeout", hang)
    for url in (URL, URL.replace("rev=a", "rev=b")):  # on the kept page, then on a new one
        task = asyncio.create_task(r.render(url, ["south"], tmp_path))
        await asyncio.sleep(0.02)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert browser.open == []
    await r.close()


def test_the_revision_follows_the_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(get_settings(), "DATA_DIR", tmp_path)
    st = ProjectStorage("p1")
    st.ensure()
    st.init_scene_from_template()
    before = st.scene_revision()
    st.snapshot(1, kit="k")
    assert st.scene_revision(1) == before
    module = st.scene_dir / "src" / "roof.js"
    module.write_text("export const red = 1;\n")
    assert st.scene_revision() != before
    assert st.scene_revision(1) == before
    module.rename(module.with_name("roofs.js"))
    renamed = st.scene_revision()
    module.with_name("roofs.js").rename(module)
    assert st.scene_revision() != renamed
    module.unlink()
    assert st.scene_revision() == before
    other = ProjectStorage("p2")
    other.ensure()
    other.init_scene_from_template()
    assert other.scene_revision() != before


def test_console_guard_text_is_the_kits() -> None:
    kit = get_settings().KIT_DIR
    assert _EFFECTS_OFF in (kit / "runtime.js").read_text()
    for snapshot in (kit / "versions").glob("*/runtime.js"):
        assert _EFFECTS_OFF in snapshot.read_text(), snapshot
