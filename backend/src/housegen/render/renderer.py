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
from urllib.parse import urlsplit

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
    duration_ms: int = 0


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


class Renderer:
    def __init__(self) -> None:
        self._pw: Playwright | None = None
        self._browser: Browser | None = None
        self._lock = asyncio.Lock()
        self._contexts: dict[tuple[int, int], BrowserContext] = {}
        # the WebGL renderer string of the browser ("ANGLE (Google, Vulkan 1.3.0 (SwiftShader…",
        # "ANGLE (NVIDIA, Tesla T4…"): the proof of which path draws. None until the browser runs.
        self.gl: str | None = None

    async def _ensure_browser(self) -> Browser:
        if self._browser is not None and self._browser.is_connected():
            return self._browser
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
    async def _wait_ready(page: Page, result: RenderResult, timeout_ms: int) -> None:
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
                if grace is None and any(e.startswith("pageerror:") for e in result.errors):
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
        result = RenderResult()
        started = time.perf_counter()
        async with self._lock:
            browser = await self._ensure_browser()
            context = await self._context(browser, s.RENDER_WIDTH, s.RENDER_HEIGHT)
            await present_token(context, scene_url, s.page_token)
            page = await context.new_page()
            page.on("console", lambda m: _keep_console(result.console, m))
            page.on("pageerror", lambda e: result.errors.append(f"pageerror: {e}"))
            sep = "&" if "?" in scene_url else "?"
            url = f"{scene_url}{sep}headless=1&quality={quality}&view={views[0] if views else 'southeast'}&w={s.RENDER_WIDTH}&h={s.RENDER_HEIGHT}&t={int(time.time())}"
            for k, v in (camera or {}).items():
                url += f"&{k}={v:g}"
            logger.info("render.start", extra={"url": scene_url, "views": views})
            try:
                await page.goto(url, wait_until="load", timeout=s.RENDER_TIMEOUT_MS)
                try:
                    await self._wait_ready(page, result, s.RENDER_READY_TIMEOUT_MS)
                except Exception:
                    js_errors = await page.evaluate(
                        "() => (window.__house && window.__house.errors) || []"
                    )
                    result.errors.append(
                        "scene did not become ready (buildScene never resolved or crashed)"
                    )
                    result.errors.extend(str(e) for e in js_errors)
                    return result
                js_errors = await page.evaluate("() => window.__house.errors")
                result.errors.extend(str(e) for e in js_errors)
                try:
                    found = await page.evaluate(
                        "() => (window.__house.audit ? window.__house.audit() : [])"
                    )
                    result.audit = [str(x) for x in found][:20]
                except Exception as exc:  # the audit must never break a render
                    logger.warning("render.audit_failed", extra={"error": str(exc)[:200]})
                try:
                    rep = await page.evaluate(
                        "() => (window.__house.report ? window.__house.report() : null)"
                    )
                    result.report = rep if isinstance(rep, dict) else None
                except Exception as exc:  # nor the report
                    logger.warning("render.report_failed", extra={"error": str(exc)[:200]})
                for view in views:
                    # one view that fails (a frame slower than the timeout) costs that view, not
                    # the whole call: the others are kept and the failure is reported
                    try:
                        ok = await page.evaluate("(v) => window.__house.setView(v)", view)
                        if not ok:
                            continue
                        await page.wait_for_timeout(80)
                        png = await page.screenshot(type="png", timeout=SCREENSHOT_TIMEOUT_MS)
                    except Exception as exc:
                        result.errors.append(
                            f"view '{view}' failed: {str(exc).splitlines()[0][:200]}"
                        )
                        logger.warning(
                            "render.view_failed", extra={"view": view, "error": str(exc)[:200]}
                        )
                        continue
                    result.images[view] = _to_jpeg(
                        png, out_dir / f"{view}.jpg", s.RENDER_IMAGE_WIDTH, s.RENDER_JPEG_QUALITY
                    )
                js_errors = await page.evaluate("() => window.__house.errors")
                for e in js_errors:
                    if str(e) not in result.errors:
                        result.errors.append(str(e))
            except Exception as exc:
                logger.exception("render.failed", extra={"url": scene_url})
                raise RenderError(f"render failed: {exc}") from exc
            finally:
                await page.close()
        result.duration_ms = int((time.perf_counter() - started) * 1000)
        logger.info(
            "render.done",
            extra={
                "views": list(result.images),
                "errors": len(result.errors),
                "audit": len(result.audit),
                "duration_ms": result.duration_ms,
            },
        )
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
