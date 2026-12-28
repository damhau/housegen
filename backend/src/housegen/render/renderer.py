"""Headless renderer: loads a scene page in Chromium, switches named views and screenshots them."""

from __future__ import annotations

import asyncio
import io
import logging
import os
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import parse_qsl, unquote, urlsplit

from PIL import Image
from playwright.async_api import (
    Browser,
    BrowserContext,
    ConsoleMessage,
    Page,
    Playwright,
    async_playwright,
)

from housegen.core.config import TOKEN_COOKIE, get_settings
from housegen.core.exceptions import RenderError

logger = logging.getLogger(__name__)

# a furnished house's first frame compiles every material's shader: give a screenshot more than
# Playwright's 30 s default before giving up on that view
SCREENSHOT_TIMEOUT_MS = 90_000


@dataclass
class RenderResult:
    images: dict[str, Path] = field(default_factory=dict)  # view -> jpeg path
    errors: list[str] = field(default_factory=list)
    console: list[str] = field(default_factory=list)
    # deterministic plausibility findings from the runtime (window.__house.audit, #3)
    audit: list[str] = field(default_factory=list)
    # what the runtime reports about the scene (window.__house.report): the rooms of its floor
    # plans and the framing of each storey's plan-section view; None from an older kit
    report: dict[str, Any] | None = None
    # the kit's files the page asked for ("/kit/assets/…"): what an export of the scene needs (#128)
    files: list[str] = field(default_factory=list)
    duration_ms: int = 0
    reused: bool = False  # drawn on a page a previous render left open


class SceneRenderer(Protocol):
    """What the pipeline and the builder tools render with: the local browser (`Renderer`),
    the remote service client, or the dispatcher between the two (`housegen.render.renderer`)."""

    async def render(
        self,
        scene_url: str,
        views: list[str],
        out_dir: Path,
        quality: str = "high",
        camera: dict[str, float] | None = None,
    ) -> RenderResult: ...

    async def close(self) -> None: ...


# WebGL flags per ANGLE backend (RENDER_ANGLE). SwiftShader draws in software on any machine;
# the others need a GPU and its driver libraries in the container.
_ANGLE_ARGS: dict[str, list[str]] = {
    "swiftshader": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    "gl-egl": ["--use-angle=gl-egl", "--enable-gpu-rasterization"],
    "gl": ["--use-angle=gl", "--enable-gpu-rasterization"],
    "vulkan": ["--use-angle=vulkan", "--enable-features=Vulkan", "--enable-gpu-rasterization"],
}

_SOFTWARE_GL = ("swiftshader", "llvmpipe", "softpipe", "no webgl")


def draws_in_software(gl: str | None) -> bool:
    return any(name in (gl or "").lower() for name in _SOFTWARE_GL)


# what a page reports for its WebGL renderer (WEBGL_debug_renderer_info)
_GL_PROBE = """() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return "no webgl2";
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
}"""


# The runtime asks every scene for its optional house style (kit/styles.js): a scene without one answers 404, which
# the browser logs as an error; it is not the scene's fault, so the builder never hears of it.
_OPTIONAL_FILES = ("/src/style.js",)


def console_line(kind: str, text: str, url: str) -> str | None:
    """The line a console message adds to a render's console (errors and warnings), None for the others."""
    if kind not in ("error", "warning"):
        return None
    if text.startswith("Failed to load resource") and url.split("?")[0].endswith(_OPTIONAL_FILES):
        return None
    return f"[{kind}] {text}"


def _keep_console(console: list[str], m: ConsoleMessage) -> None:
    line = console_line(m.type, m.text, str(m.location.get("url", "")))
    if line is not None:
        console.append(line)


def _keep_file(files: set[str], url: str) -> None:
    path = unquote(urlsplit(url).path)
    if path.startswith("/kit/"):
        files.add(path)


async def present_token(context: BrowserContext, url: str, token: str) -> None:
    """The app's scene pages need a session or a token (#105): the token as a cookie of the
    scene URL's host, so the page's requests to the app carry it and those to any other host
    (map tiles, fonts) do not. A header set on the context would go everywhere."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc or not token:
        return
    await context.add_cookies(
        [
            {
                "name": TOKEN_COOKIE,
                "value": token,
                "url": f"{parts.scheme}://{parts.netloc}",
                "httpOnly": True,
                "secure": parts.scheme == "https",
                "sameSite": "Lax",
            }
        ]
    )


# the runtime's frame-time guard switched the post-processing off for the rest of the page's life
_EFFECTS_OFF = "effects disabled"

_CONTEXT_LOST = """() => {
  const gl = document.getElementById("view")?.getContext("webgl2");
  return !gl || gl.isContextLost();
}"""


@dataclass(frozen=True)
class SceneKey:
    """What a page shows, whatever its address: a saved version and the working copy it was saved
    from have the same `rev` (`ProjectStorage.scene_revision`)."""

    host: str
    query: tuple[tuple[str, str], ...]
    size: tuple[int, int]

    @classmethod
    def of(cls, scene_url: str, size: tuple[int, int]) -> SceneKey | None:
        """None when the URL carries no `rev`: nothing says whether its files changed."""
        parts = urlsplit(scene_url)
        query = tuple(sorted(parse_qsl(parts.query)))
        if not any(k == "rev" for k, _ in query):
            return None
        return cls(f"{parts.scheme}://{parts.netloc}", query, size)


@dataclass
class ScenePage:
    """A loaded scene, and what was read from it once: neither changes with the view."""

    page: Page
    key: SceneKey | None
    quality: str
    camera: dict[str, float]
    ready: bool = False
    errors: list[str] = field(default_factory=list)
    console: list[str] = field(default_factory=list)
    audit: list[str] = field(default_factory=list)
    report: dict[str, Any] | None = None
    files: set[str] = field(default_factory=set)

    def serves(
        self, key: SceneKey | None, views: list[str], quality: str, camera: dict[str, float]
    ) -> bool:
        if key is None or key != self.key:
            return False
        # the errors, the audit and the report are the scene's, at any quality and camera
        return not views or (quality == self.quality and camera == self.camera)


class Renderer:
    def __init__(self) -> None:
        self._pw: Playwright | None = None
        self._browser: Browser | None = None
        self._lock = asyncio.Lock()
        self._contexts: dict[tuple[int, int], BrowserContext] = {}
        self._kept: list[ScenePage] = []  # least recently used first
        self._expiry: asyncio.Task[None] | None = None
        self._ahead: ScenePage | None = None  # the page being opened ahead of its first render
        # the WebGL renderer string of the browser ("ANGLE (Google, Vulkan 1.3.0 (SwiftShader…",
        # "ANGLE (NVIDIA, Tesla T4…"): the proof of which path draws. None until the browser runs.
        self.gl: str | None = None

    async def _ensure_browser(self) -> Browser:
        if self._browser is not None and self._browser.is_connected():
            return self._browser
        self._kept.clear()  # they went with the browser that is gone
        s = get_settings()
        if self._pw is None:
            self._pw = await async_playwright().start()
        args = [
            "--use-gl=angle",
            *_ANGLE_ARGS[s.RENDER_ANGLE],
            "--ignore-gpu-blocklist",
            # containers: /dev/shm is tiny and Chrome's own sandbox needs privileges a pod lacks
            "--disable-dev-shm-usage",
            "--no-sandbox",
        ]
        channel = s.BROWSER_CHANNEL or None
        try:
            self._browser = await self._pw.chromium.launch(
                channel=channel, headless=True, args=args
            )
        except Exception as exc:  # channel missing → bundled chromium
            logger.warning(
                "render.browser.channel_failed",
                extra={"channel": s.BROWSER_CHANNEL, "error": str(exc)[:200]},
            )
            self._browser = await self._pw.chromium.launch(headless=True, args=args)
        self.gl = await self._probe_gl(self._browser)
        logger.info(
            "render.browser.started",
            extra={"channel": s.BROWSER_CHANNEL, "angle": s.RENDER_ANGLE, "gl": self.gl},
        )
        if s.RENDER_ANGLE != "swiftshader" and draws_in_software(self.gl):
            logger.warning(
                "render.browser.software", extra={"angle": s.RENDER_ANGLE, "gl": self.gl}
            )
        return self._browser

    @staticmethod
    async def _probe_gl(browser: Browser) -> str:
        """The WebGL renderer string, read from a blank page (never fails a render)."""
        try:
            page = await browser.new_page()
            try:
                return str(await page.evaluate(_GL_PROBE))
            finally:
                await page.close()
        except Exception as exc:
            return f"probe failed: {str(exc)[:120]}"

    async def probe(self) -> str:
        """Start the browser if needed and return its WebGL renderer string (health checks)."""
        async with self._lock:
            await self._ensure_browser()
        return self.gl or "unknown"

    @staticmethod
    async def _wait_ready(page: Page, page_errors: list[str], timeout_ms: int) -> None:
        """Wait for window.__house.ready; raise at the timeout, or 3 s after an uncaught page error
        while the scene is not ready yet (a module that fails to resolve or to load never boots
        the runtime: waiting the whole timeout for it only wastes the builder's time)."""
        ready = asyncio.ensure_future(
            page.wait_for_function(
                "() => window.__house && window.__house.ready", timeout=timeout_ms
            )
        )
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_ms / 1000
        grace: float | None = None
        try:
            while not ready.done():
                if grace is None and any(e.startswith("pageerror:") for e in page_errors):
                    grace = loop.time() + 3.0
                if loop.time() > (grace if grace is not None else deadline):
                    raise TimeoutError("scene did not become ready after a page error")
                await asyncio.wait({ready}, timeout=0.25)
            ready.result()
        finally:
            if not ready.done():
                ready.cancel()

    async def _context(self, browser: Browser, width: int, height: int) -> BrowserContext:
        """One browser context per canvas size, kept between render calls: its HTTP cache holds the
        kit, three.js, the textures and the models, so a later call revalidates them (304) instead of
        downloading them again; the scene's files are revalidated too (served no-cache)."""
        key = (width, height)
        ctx = self._contexts.get(key)
        if ctx is None or ctx.browser is not browser:
            ctx = await browser.new_context(
                viewport={"width": width, "height": height}, device_scale_factor=1
            )
            self._contexts[key] = ctx
        return ctx

    async def pdf(self, html: str) -> bytes:
        """A self-contained page (styles, fonts and pictures inline) printed to PDF, its page size
        from its own @page rule. No script runs and nothing is fetched: the page is the owner's."""
        async with self._lock:
            browser = await self._ensure_browser()
            context = await browser.new_context(java_script_enabled=False)
            try:
                await context.route(
                    "**/*",
                    lambda route: (
                        route.continue_()
                        if route.request.url.startswith("data:")
                        else route.abort()
                    ),
                )
                page = await context.new_page()
                await page.set_content(html, wait_until="load", timeout=60_000)
                return await page.pdf(print_background=True, prefer_css_page_size=True)
            finally:
                await context.close()

    async def close(self) -> None:
        if self._expiry is not None:
            self._expiry.cancel()
            self._expiry = None
        self._kept.clear()
        self._contexts.clear()
        if self._browser is not None:
            await self._browser.close()
            self._browser = None
        if self._pw is not None:
            await self._pw.stop()
            self._pw = None

    async def render(
        self,
        scene_url: str,
        views: list[str],
        out_dir: Path,
        quality: str = "high",
        camera: dict[str, float] | None = None,
    ) -> RenderResult:
        """Render `views` of the scene served at `scene_url` (absolute) into out_dir/<view>.jpg.

        `camera` holds optional overrides applied to every side view of this render
        (eye_height, distance, azimuth, fov, target_height; see kit/runtime.js).
        """
        s = get_settings()
        out_dir.mkdir(parents=True, exist_ok=True)  # noqa: ASYNC240 — tiny local mkdir
        camera = camera or {}
        started = time.perf_counter()
        key = SceneKey.of(scene_url, (s.RENDER_WIDTH, s.RENDER_HEIGHT))
        await self._drop_ahead(key)
        async with self._lock:
            browser = await self._ensure_browser()
            logger.info("render.start", extra={"url": scene_url, "views": views})
            try:
                result = await self._draw_on_kept(key, views, out_dir, quality, camera)
                if result is None:
                    await self._make_room(s.RENDER_KEEP_PAGES)
                    context = await self._context(browser, s.RENDER_WIDTH, s.RENDER_HEIGHT)
                    result = await self._draw_on_new(
                        context, key, scene_url, views, out_dir, quality, camera
                    )
            except Exception as exc:
                logger.exception("render.failed", extra={"url": scene_url})
                raise RenderError(f"render failed: {exc}") from exc
            finally:
                self._expire_later(s.RENDER_KEEP_S)
        result.duration_ms = int((time.perf_counter() - started) * 1000)
        logger.info(
            "render.done",
            extra={
                "views": list(result.images),
                "errors": len(result.errors),
                "audit": len(result.audit),
                "duration_ms": result.duration_ms,
                "reused": result.reused,
            },
        )
        return result

    async def open_ahead(self, scene_url: str, view: str, quality: str = "high") -> bool:
        """Load a scene somebody will ask for soon and leave its page open (#72). It never makes
        anyone wait: not started while the browser is busy, dropped when another scene is asked for."""
        s = get_settings()
        key = SceneKey.of(scene_url, (s.RENDER_WIDTH, s.RENDER_HEIGHT))
        if key is None or s.RENDER_KEEP_PAGES < 1 or self._lock.locked():
            return False
        started = time.perf_counter()
        async with self._lock:
            if any(p.serves(key, [view], quality, {}) for p in self._kept):
                return True
            browser = await self._ensure_browser()
            await self._make_room(s.RENDER_KEEP_PAGES)
            context = await self._context(browser, s.RENDER_WIDTH, s.RENDER_HEIGHT)
            await present_token(context, scene_url, s.page_token)
            scene = self._ahead = ScenePage(await context.new_page(), key, quality, {})
            try:
                await self._load(scene, scene_url, view)
            except Exception as exc:  # dropped, or a scene the next render will report on
                logger.info("render.ahead_ended", extra={"error": str(exc)[:200]})
            finally:
                self._ahead = None
                kept = self._sound(scene, RenderResult(errors=scene.errors))
                if kept:
                    self._kept.append(scene)
                else:
                    await self._close_page(scene)
                self._expire_later(s.RENDER_KEEP_S)
        logger.info(
            "render.ahead",
            extra={"kept": kept, "duration_ms": int((time.perf_counter() - started) * 1000)},
        )
        return kept

    async def _drop_ahead(self, wanted: SceneKey | None) -> None:
        scene = self._ahead
        if scene is not None and scene.key != wanted:
            await self._close_page(scene)

    async def _draw_on_new(
        self,
        context: BrowserContext,
        key: SceneKey | None,
        scene_url: str,
        views: list[str],
        out_dir: Path,
        quality: str,
        camera: dict[str, float],
    ) -> RenderResult:
        s = get_settings()
        await present_token(context, scene_url, s.page_token)
        scene = ScenePage(await context.new_page(), key, quality, camera)
        keep = False
        try:
            await self._load(scene, scene_url, views[0] if views else "southeast")
            result = await self._draw(scene, views, out_dir)
            keep = key is not None and s.RENDER_KEEP_PAGES > 0 and self._sound(scene, result)
        finally:
            if keep:
                self._kept.append(scene)
            else:
                await scene.page.close()
        return result

    async def _draw_on_kept(
        self,
        key: SceneKey | None,
        views: list[str],
        out_dir: Path,
        quality: str,
        camera: dict[str, float],
    ) -> RenderResult | None:
        """The views on a page left open for the same files; None when there is none, or when
        anything went wrong on it (the caller then loads the scene again)."""
        scene = next((p for p in self._kept if p.serves(key, views, quality, camera)), None)
        if scene is None:
            return None
        self._kept.remove(scene)
        result: RenderResult | None = None
        try:
            await scene.page.bring_to_front()
            if not await scene.page.evaluate(_CONTEXT_LOST):
                result = await self._draw(scene, views, out_dir)
        except Exception as exc:
            logger.warning("render.reuse_failed", extra={"error": str(exc)[:200]})
        finally:
            sound = result is not None and self._sound(scene, result)
            if sound:
                self._kept.append(scene)
            else:
                await self._close_page(scene)
        if result is None or not sound:
            return None
        result.reused = True
        return result

    @staticmethod
    def _sound(scene: ScenePage, result: RenderResult) -> bool:
        """A page the next render can draw on and get what a fresh load would give."""
        return (
            scene.ready and not result.errors and not any(_EFFECTS_OFF in c for c in scene.console)
        )

    async def _make_room(self, limit: int) -> None:
        """Close the pages used longest ago, so that `limit` are open with the one to come."""
        while self._kept and len(self._kept) >= limit:
            await self._close_page(self._kept.pop(0))

    @staticmethod
    async def _close_page(scene: ScenePage) -> None:
        try:
            await scene.page.close()
        except Exception as exc:  # its browser is gone, and the page with it
            logger.warning("render.close_failed", extra={"error": str(exc)[:200]})

    def _expire_later(self, seconds: float) -> None:
        if self._expiry is not None:
            self._expiry.cancel()
        self._expiry = asyncio.create_task(self._expire(seconds)) if self._kept else None

    async def _expire(self, seconds: float) -> None:
        await asyncio.sleep(seconds)
        async with self._lock:
            await self._make_room(0)

    async def _load(self, scene: ScenePage, scene_url: str, first_view: str) -> None:
        """Open the scene and read what it reports; `scene.ready` stays false when it never boots."""
        s = get_settings()
        page = scene.page
        page.on("console", lambda m: _keep_console(scene.console, m))
        page.on("pageerror", lambda e: scene.errors.append(f"pageerror: {e}"))
        page.on("request", lambda r: _keep_file(scene.files, r.url))
        sep = "&" if "?" in scene_url else "?"
        url = f"{scene_url}{sep}headless=1&quality={scene.quality}&view={first_view}&w={s.RENDER_WIDTH}&h={s.RENDER_HEIGHT}&t={int(time.time())}"
        for k, v in scene.camera.items():
            url += f"&{k}={v:g}"
        await page.goto(url, wait_until="load", timeout=s.RENDER_TIMEOUT_MS)
        try:
            await self._wait_ready(page, scene.errors, s.RENDER_READY_TIMEOUT_MS)
        except Exception:
            scene.errors.append("scene did not become ready (buildScene never resolved or crashed)")
            return
        scene.ready = True
        try:
            found = await page.evaluate(
                "() => (window.__house.audit ? window.__house.audit() : [])"
            )
            scene.audit = [str(x) for x in found][:20]
        except Exception as exc:  # the audit must never break a render
            logger.warning("render.audit_failed", extra={"error": str(exc)[:200]})
        try:
            rep = await page.evaluate(
                "() => (window.__house.report ? window.__house.report() : null)"
            )
            scene.report = rep if isinstance(rep, dict) else None
        except Exception as exc:  # nor the report
            logger.warning("render.report_failed", extra={"error": str(exc)[:200]})

    @staticmethod
    async def _draw(scene: ScenePage, views: list[str], out_dir: Path) -> RenderResult:
        """The views of a loaded scene, with everything the page has reported so far."""
        s = get_settings()
        page = scene.page
        result = RenderResult(audit=scene.audit, report=scene.report)
        failed: list[str] = []
        for view in views if scene.ready else []:
            # one view that fails (a frame slower than the timeout) costs that view, not
            # the whole call: the others are kept and the failure is reported
            try:
                ok = await page.evaluate("(v) => window.__house.setView(v)", view)
                if not ok:
                    continue
                await page.wait_for_timeout(80)
                png = await page.screenshot(type="png", timeout=SCREENSHOT_TIMEOUT_MS)
            except Exception as exc:
                failed.append(f"view '{view}' failed: {str(exc).splitlines()[0][:200]}")
                logger.warning("render.view_failed", extra={"view": view, "error": str(exc)[:200]})
                continue
            result.images[view] = _to_jpeg(
                png, out_dir / f"{view}.jpg", s.RENDER_IMAGE_WIDTH, s.RENDER_JPEG_QUALITY
            )
        js_errors = await page.evaluate("() => (window.__house && window.__house.errors) || []")
        result.errors = list(dict.fromkeys([*scene.errors, *(str(e) for e in js_errors), *failed]))
        result.console = list(scene.console)
        result.files = sorted(scene.files)
        return result


def write_replacing(path: Path, data: bytes) -> Path:
    """Write `path` as a new file renamed over the old one, never into it: a job keeps its
    pictures as hard links to the working copy's (#121), which an in-place write would change."""
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return path


def _to_jpeg(png: bytes, path: Path, width: int, quality: int) -> Path:
    img = Image.open(io.BytesIO(png)).convert("RGB")
    if img.width > width:
        img = img.resize((width, int(img.height * width / img.width)), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality, optimize=True)
    return write_replacing(path, out.getvalue())
