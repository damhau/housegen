"""A saved version's house as a GLB plus its rooms, from its scene page loaded headless on the GPU.

    python export.py <scene page url> <out dir> [--context <url>] [--no-house]

Writes house.glb and rooms.json ({"style": the house style src/style.js names or null, "rooms": the floor plans'
rooms with their storey level}). Lamps the light budget
hides are real lights for a path tracer; instanced foliage (Blender's importer makes one object per card)
and custom-shader meshes are left out. With --context (the project's surroundings, a folder with context.json), also
neighbours.json: the neighbours' walls, doors and windows as the page's own renderer builds them (#125), so a photo
shows the ones the viewer does. --no-house writes that file alone. The app's scene pages need a session or a token: RENDER_SERVICE_TOKEN
from the environment goes to the page's host as the app's token cookie, and to no other host.
"""

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

ARGS = [
    "--use-gl=angle",
    "--use-angle=gl-egl",
    "--enable-gpu-rasterization",
    "--ignore-gpu-blocklist",
    "--disable-dev-shm-usage",
    "--no-sandbox",
]
EXPORT = """async () => {
  const { GLTFExporter } = await import('/kit/vendor/three/examples/jsm/exporters/GLTFExporter.js');
  const root = window.__house.houseGroup, skipped = {};
  const skip = (o, why) => { o.visible = false; skipped[why] = (skipped[why] ?? 0) + 1; };
  root.traverse((o) => { if (o.isPointLight || o.isSpotLight) o.visible = true; });
  root.traverse((o) => { if (o.isMesh && (Array.isArray(o.material) ? o.material : [o.material]).some((m) => m?.isShaderMaterial)) skip(o, 'shader'); });
  root.traverse((o) => { if (o.isInstancedMesh) skip(o, 'instanced'); });
  const glb = await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true, maxTextureSize: 512 });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
  a.download = 'house.glb';
  document.body.appendChild(a);
  a.click();
  return { bytes: glb.byteLength, skipped };
}"""
NEIGHBOURS = """async (url) => {
  if ((await fetch(new URL('context.json', url))).status === 404) return null;
  const { housekit } = JSON.parse(document.querySelector('script[type=importmap]').textContent).imports;
  const beside = (name) => new URL(name, new URL(housekit, location.href)).href;
  // renderers before 2026-11-19-v40 draw no doors or windows of their own: the working kit's
  const own = (await fetch(beside('neighbours.js'), { method: 'HEAD' })).ok;
  const { loadContext } = await import(own ? beside('context.js') : '/kit/context.js');
  const { default: house } = await import('housekit');
  const { group } = await loadContext(url, { houseGroup: window.__house.houseGroup, heightAt: house.groundY });
  const packed = (list) => {
    const bytes = new Uint8Array(new Float32Array(list).buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const walls = group.getObjectByName('Surroundings: walls')?.geometry.attributes;
  const parts = {};
  for (const m of group.getObjectByName('Surroundings: doors and windows')?.children ?? []) {
    parts[m.userData.part] = { matrix: packed(m.instanceMatrix.array), colour: packed(m.instanceColor.array) };
  }
  return { walls: walls ? { position: packed(walls.position.array), look: packed(walls.wallLook.array) } : null, parts };
}"""
GL_PROBE = "() => window.__house.gl"
# the scene's own file, whatever its renderer: a version drawn by a kit without styles still names the one it wants
STYLE = """async () => {
  try { return (await import(new URL('./src/style.js', document.baseURI).href)).default?.style ?? null; }
  catch { return null; }
}"""
TOKEN_COOKIE = "housegen_token"  # the app's (backend core/config.py)


def token_cookie(url: str, token: str) -> list[dict]:
    """The token as a cookie of the page's host only (a header would go to every host the page loads from)."""
    parts = urlsplit(url)
    if not token or parts.scheme not in ("http", "https"):
        return []
    origin = f"{parts.scheme}://{parts.netloc}"
    return [{"name": TOKEN_COOKIE, "value": token, "url": origin, "httpOnly": True,
             "secure": parts.scheme == "https", "sameSite": "Lax"}]


async def export(url: str, out: Path, context_url: str | None = None, house: bool = True) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(headless=True, args=ARGS)
        context = await browser.new_context(viewport={"width": 800, "height": 500}, accept_downloads=True)
        await context.add_cookies(token_cookie(url, os.environ.get("RENDER_SERVICE_TOKEN", "")))
        page = await context.new_page()
        await page.goto(url, timeout=120_000)
        await page.wait_for_function("() => window.__house && window.__house.ready", timeout=600_000)
        gl = str(await page.evaluate(GL_PROBE))
        # slower, not wrong: Modal gives no graphics driver on our plan
        if any(name in gl.lower() for name in ("swiftshader", "llvmpipe")):
            print(f"the export draws in software: {gl}", file=sys.stderr)
        done = {"gl": gl}
        if house:
            done |= await export_house(page, out)
        # after the house: loading the surroundings clips the scene's own ground
        neighbours = await page.evaluate(NEIGHBOURS, context_url) if context_url else None
        if neighbours:
            (out / "neighbours.json").write_text(json.dumps(neighbours), encoding="utf-8")
        await browser.close()
    return {**done, "neighbours": bool(neighbours)}


async def export_house(page, out: Path) -> dict:
    rooms = await page.evaluate("async () => (await window.__house.report()).rooms")
    style = await page.evaluate(STYLE)
    (out / "rooms.json").write_text(json.dumps({"style": style, "rooms": rooms}, ensure_ascii=False, indent=1),
                                    encoding="utf-8")
    async with page.expect_download(timeout=600_000) as dl:
        res = await page.evaluate(EXPORT)
    await (await dl.value).save_as(str(out / "house.glb"))
    return {"bytes": res["bytes"], "skipped": res["skipped"], "rooms": len(rooms), "style": style}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("out", type=Path)
    parser.add_argument("--context")
    parser.add_argument("--no-house", action="store_true")
    a = parser.parse_args()
    print(json.dumps(asyncio.run(export(a.url, a.out, a.context, not a.no_house))))
