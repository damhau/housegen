"""The scene page of a job, opened as soon as an edit lands (#72): the model takes about 8 s to ask
for a render, the page of a furnished house about 15 s to load."""

from __future__ import annotations

import secrets
from dataclasses import dataclass

from housegen.agent.tools import BuilderTools
from housegen.projects.storage import ProjectStorage
from housegen.render.remote import RenderClient


@dataclass(frozen=True)
class _Opened:
    edits: int
    revision: str
    nonce: str


class ScenePages:
    """The addresses a job renders. A page opened ahead has an address of its own: an edit that lands
    while it loads mixes two states of the files, and no later render may take it for either."""

    def __init__(self, storage: ProjectStorage, kit: str, tools: BuilderTools) -> None:
        self._storage, self._kit, self._tools = storage, kit, tools
        self._opened: _Opened | None = None

    def url(self, version: int | None = None) -> str:
        url = self._storage.page_url(self._kit, version)
        o = self._opened
        if o and o.edits == self._tools.edits and url.endswith(f"&rev={o.revision}"):
            return f"{url}&ahead={o.nonce}"
        return url

    def due(self) -> bool:
        """The last thing the builder did to the scene was an edit, and nothing is opened for it."""
        t = self._tools
        return t.edits > t.rendered_edits and not (self._opened and self._opened.edits == t.edits)

    async def open(self, renderer: RenderClient) -> None:
        t = self._tools
        self._opened = _Opened(t.edits, self._storage.scene_revision(), secrets.token_hex(4))
        view = next((v for v in t.last_rendered if not v.startswith("plan-section")), "southeast")
        await renderer.open_ahead(self.url(), view, t.default_quality)
