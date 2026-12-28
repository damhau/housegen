"""The scene export: a zip of one version that any static server can show (#128)."""

from __future__ import annotations

import re
import tempfile
import zipfile
from pathlib import Path

from housegen.core.exceptions import RenderError
from housegen.projects.storage import ProjectStorage
from housegen.render import renderer
from housegen.render.kits import house_seed, kit_dir, seed_page

_ALREADY_PACKED = {".glb", ".glbx", ".jpg", ".jpeg", ".png", ".webp", ".hdr", ".ktx2", ".pdf"}


async def scene_assets(st: ProjectStorage, version: int | None, kit: str) -> list[str]:
    """The kit's files the scene loads besides its modules (models, textures, sky), as paths under
    kit/. Only a page knows: which pieces a house gets is drawn at load, from the project's seed.
    The Final look, which also loads the sky."""
    url = f"{st.page_url(kit, version)}&look=presentation"
    res = await renderer.render(url, [], st.scene_dir / "renders", quality="high")
    if not res.files:
        raise RenderError("the scene did not load, so its models and textures are not known")
    return sorted(
        f.removeprefix("/kit/") for f in res.files if f.startswith(("/kit/assets/", "/kit/sky/"))
    )


def write_scene_zip(st: ProjectStorage, version: int | None, kit: str, assets: list[str]) -> Path:
    """The zip, as a temporary file the caller deletes: the page, its modules, the renderer's
    modules with their addresses made relative (the zip runs from any folder), three.js, `assets`."""
    base = st.scene_dir if version is None else st.versions_dir / str(version)
    root = st.settings.KIT_DIR
    with tempfile.NamedTemporaryFile(prefix="housegen-export-", suffix=".zip", delete=False) as f:
        out = Path(f.name)
    try:
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            html = (base / "index.html").read_text(encoding="utf-8").replace('"/kit/', '"./kit/')
            z.writestr("index.html", seed_page(html, house_seed(st.project_id)))
            for p in (base / "src").rglob("*.js"):
                z.write(p, f"src/{p.relative_to(base / 'src')}")
            for p in sorted(kit_dir(kit, st.settings).glob("*.js")):
                source = p.read_text(encoding="utf-8")
                z.writestr(f"kit/{p.name}", re.sub(r'new URL\("/kit/', 'new URL("./', source))
            three = root / "node_modules" / "three"
            for name in ("three.module.js", "three.core.js"):
                z.write(three / "build" / name, f"kit/vendor/three/build/{name}")
            jsm = three / "examples" / "jsm"
            for p in jsm.rglob("*.js"):
                z.write(p, f"kit/vendor/three/examples/jsm/{p.relative_to(jsm)}")
            for name in assets:
                p = (root / name).resolve()
                if p.is_relative_to(root.resolve()) and p.is_file():
                    packed = p.suffix.lower() in _ALREADY_PACKED
                    z.write(
                        p, f"kit/{name}", zipfile.ZIP_STORED if packed else zipfile.ZIP_DEFLATED
                    )
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return out
