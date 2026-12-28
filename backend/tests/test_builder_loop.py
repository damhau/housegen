"""The builder loop against a scripted fake provider (no network, no browser)."""

from __future__ import annotations

import itertools
from pathlib import Path
from typing import Any

import pytest

import housegen.agent.builder as builder_module
from housegen.agent.builder import PruneTrigger, prune_render_images, run_builder
from housegen.agent.tools import BuilderTools
from housegen.agent.workspace import Workspace
from housegen.llm.types import (
    Completion,
    ImagePart,
    Message,
    TextPart,
    ToolCallPart,
    ToolResultPart,
    ToolSpec,
)


class FakeProvider:
    name = "fake"

    def __init__(self, turns: list[list[ToolCallPart] | str]) -> None:
        self.turns = list(turns)
        self.calls: list[list[Message]] = []

    async def complete(
        self,
        *,
        model: str,
        system: str,
        messages: list[Message],
        tools: list[ToolSpec] | None = None,
        response_schema: dict[str, Any] | None = None,
        max_tokens: int = 16000,
        on_progress: Any = None,
        effort: str | None = None,
        cache_key: str | None = None,
    ) -> Completion:
        self.calls.append(list(messages))
        turn = self.turns.pop(0)
        if isinstance(turn, str):
            return Completion(message=Message.assistant(turn), stop_reason="end_turn")
        return Completion(
            message=Message(role="assistant", content=list(turn)), stop_reason="tool_use"
        )


class FakeRenderer:
    def __init__(self) -> None:
        self.calls = 0

    async def render(
        self, scene_url: str, views: list[str], out_dir: Path, quality: str = "high", **_: Any
    ) -> Any:
        from housegen.render.renderer import RenderResult

        self.calls += 1
        return RenderResult(images={}, errors=[])


@pytest.fixture
def tools(tmp_path: Path) -> BuilderTools:
    ws = Workspace(tmp_path)
    ws.write("src/scene.js", "export async function buildScene() {}\n")
    return BuilderTools(ws, FakeRenderer(), "http://x/index.html", tmp_path / "renders")  # type: ignore[arg-type]


async def test_finish_is_rejected_until_check_scene_passes(tools: BuilderTools) -> None:
    provider = FakeProvider(
        [
            [
                ToolCallPart(
                    id="1",
                    name="write_file",
                    input={"path": "src/shell.js", "content": "export const x = 1;"},
                )
            ],
            [ToolCallPart(id="2", name="finish", input={"summary": "too early"})],
            [ToolCallPart(id="3", name="check_scene", input={})],
            [ToolCallPart(id="4", name="finish", input={"summary": "done: a box"})],
        ]
    )
    steps: list[dict[str, Any]] = []

    async def on_step(ev: dict[str, Any]) -> None:
        steps.append(ev)

    run = await run_builder(
        provider,
        "m",
        "sys",
        [Message.user("go")],
        tools,
        max_steps=10,
        max_tokens=100,
        on_step=on_step,
    )
    assert run.finished
    assert run.summary == "done: a box"
    assert run.steps == 4
    rejected = [
        s for s in steps if s.get("tool") == "finish" and "rejected" in str(s.get("result"))
    ]
    assert len(rejected) == 1
    # the rejection reached the model as an error tool result
    third_call_messages = provider.calls[2]
    last = third_call_messages[-1]
    assert last.role == "user"
    assert any(getattr(p, "is_error", False) for p in last.content)


async def test_budget_exhaustion_returns_unfinished(tools: BuilderTools) -> None:
    provider = FakeProvider(
        [[ToolCallPart(id=str(i), name="list_files", input={})] for i in range(5)]
    )
    run = await run_builder(
        provider, "m", "sys", [Message.user("go")], tools, max_steps=3, max_tokens=100
    )
    assert not run.finished
    assert run.steps == 3
    assert "budget" in run.summary


async def test_plain_text_ending_is_nudged_then_accepted(tools: BuilderTools) -> None:
    # two nudges toward `finish`, then the third plain-text answer is accepted as the summary
    provider = FakeProvider(["I think it is done.", "Really done.", "Done done."])
    run = await run_builder(
        provider, "m", "sys", [Message.user("go")], tools, max_steps=10, max_tokens=100
    )
    assert not run.finished
    assert run.summary == "Done done."
    assert run.steps == 3
    assert any(
        isinstance(p, TextPart) and "finish" in p.text for m in provider.calls[1] for p in m.content
    )


class SizedFakeProvider(FakeProvider):
    """A fake whose every call reports the same prompt size, to drive the prune trigger."""

    def __init__(self, turns: list[list[ToolCallPart] | str], prompt_tokens: int) -> None:
        super().__init__(turns)
        self.prompt_tokens = prompt_tokens

    async def complete(self, **kw: Any) -> Completion:
        c = await super().complete(**kw)
        c.usage.input_tokens = self.prompt_tokens
        return c


def _render_history() -> list[Message]:
    """A conversation with two stale render results (images) and one current one."""
    from housegen.llm.types import ImagePart, ToolResultPart

    def result(i: int) -> Message:
        img = ImagePart.from_bytes(b"x", "image/jpeg", label=f"r{i}")
        return Message(role="user", content=[ToolResultPart(tool_call_id=f"c{i}", content=[img])])

    return [Message.user("go"), result(1), result(2), result(3)]


def _images_in(messages: list[Message]) -> int:
    from housegen.llm.types import ImagePart, ToolResultPart

    return sum(
        isinstance(c, ImagePart)
        for m in messages
        for p in m.content
        if isinstance(p, ToolResultPart)
        for c in p.content
    )


async def test_history_is_not_pruned_under_the_token_threshold(tools: BuilderTools) -> None:
    # prompts of 80k tokens, threshold 200k: the screenshots stay, the prefix cache is kept (#5)
    provider = SizedFakeProvider(["a", "b", "c"], prompt_tokens=80_000)
    messages = _render_history()
    await run_builder(provider, "m", "sys", messages, tools, max_steps=10, max_tokens=100)
    assert _images_in(messages) == 3


async def test_history_is_pruned_once_a_prompt_exceeds_the_threshold(
    tools: BuilderTools,
) -> None:
    provider = SizedFakeProvider(["a", "b", "c"], prompt_tokens=250_000)
    messages = _render_history()
    await run_builder(provider, "m", "sys", messages, tools, max_steps=10, max_tokens=100)
    # the first call reports the size, the prune happens before the second: only the most
    # recent render result keeps its image
    assert _images_in(provider.calls[0]) == 3
    assert _images_in(provider.calls[1]) == 1
    assert _images_in(messages) == 1


async def test_prune_threshold_zero_never_prunes(tools: BuilderTools) -> None:
    provider = SizedFakeProvider(["a", "b", "c"], prompt_tokens=900_000)
    messages = _render_history()
    await run_builder(
        provider, "m", "sys", messages, tools, max_steps=10, max_tokens=100, prune_above_tokens=0
    )
    assert _images_in(messages) == 3


# each turn's prompt in the contemporary Furnish of TestVillaGille (job a4e0bef84382, #116)
FURNISH_PROMPTS = [
    24784,
    25265,
    30125,
    47950,
    79007,
    112447,
    117982,
    123364,
    124570,
    130183,
    134048,
    139804,
    147359,
    163849,
    169151,
    192706,
    215696,
    200030,
    187763,
    192441,
    196051,
    196743,
    203047,
    203381,
    203145,
    204457,
    205344,
    205859,
    217094,
    221177,
    223504,
    229932,
    232511,
    237593,
    240767,
    241668,
    243730,
    245104,
    247808,
    249952,
    247732,
]


def test_a_long_build_prunes_once_not_after_every_render() -> None:
    def prunes(above: int, margin: int) -> int:
        trigger, count = PruneTrigger(above, margin), 0
        for before, after in itertools.pairwise(FURNISH_PROMPTS):
            if trigger.due(before):
                trigger.pruned()
                count += 1
            trigger.observe(after)
        return count

    assert prunes(200_000, 0) >= 11  # the old trigger: a full-price turn after every render
    assert prunes(240_000, 30_000) == 1


async def test_after_a_prune_the_loop_waits_for_the_prompt_to_grow_by_the_margin(
    tools: BuilderTools, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[int] = []

    def prune(messages: list[Message]) -> int:
        calls.append(len(messages))
        return 1

    monkeypatch.setattr(builder_module, "prune_render_images", prune)
    provider = SizedFakeProvider(["a", "b", "c"], prompt_tokens=250_000)
    await run_builder(provider, "m", "sys", _render_history(), tools, max_steps=10, max_tokens=100)
    assert len(calls) == 1  # the prompt stayed at 250k: a second prune would rewrite for nothing


def test_pruning_drops_the_thinking_bound_to_the_rewritten_history() -> None:
    """Anthropic checks each thinking block against the messages before it: a block after a
    rewritten message would be a 400, the ones before it stay."""

    def render_result(call: str) -> Message:
        img = ImagePart.from_bytes(b"\x89PNG", "image/png", label="north")
        return Message(role="user", content=[ToolResultPart(tool_call_id=call, content=[img])])

    def turn(call: str) -> Message:
        return Message(
            role="assistant",
            content=[ToolCallPart(id=call, name="render_views", input={})],
            raw=[{"type": "thinking", "thinking": "", "signature": call}],
            raw_provider="anthropic",
            raw_bound_to_history=True,
        )

    history = [
        Message.user("build"),
        turn("a"),
        render_result("a"),
        turn("b"),
        render_result("b"),
        turn("c"),
    ]
    assert prune_render_images(history) == 1
    assert history[1].raw is not None  # before the rewritten result: untouched
    assert history[3].raw is None
    assert history[5].raw is None
    assert history[3].tool_calls[0].id == "b"  # the turn itself replays from its parts
