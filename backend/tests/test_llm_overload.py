"""An overloaded provider is waited out; every other error still ends the call at once."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import anthropic
import httpx
import openai
import pytest

from housegen.core.exceptions import LLMError
from housegen.llm import retry
from housegen.llm.anthropic_provider import AnthropicProvider
from housegen.llm.openai_provider import OpenAIProvider
from housegen.llm.types import Completion, Message, ProgressEvent

OVERLOADED = "Our servers are currently overloaded. Please try again later."


def _final(status: str = "completed", error: Any = None) -> Any:
    return SimpleNamespace(
        status=status,
        error=error,
        output=[],
        usage=None,
        model="gpt-6.3-astra",
        incomplete_details=None,
    )


class _Stream:
    """An SDK stream that raises, or ends with a response."""

    def __init__(self, outcome: Any) -> None:
        self.outcome = outcome

    async def __aenter__(self) -> _Stream:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    def __aiter__(self) -> _Stream:
        return self

    async def __anext__(self) -> Any:
        if isinstance(self.outcome, Exception):
            raise self.outcome
        raise StopAsyncIteration

    async def get_final_response(self) -> Any:
        return self.outcome

    get_final_message = get_final_response


@pytest.fixture
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    slept: list[float] = []

    async def sleep(seconds: float) -> None:
        slept.append(seconds)

    monkeypatch.setattr(retry.asyncio, "sleep", sleep)
    return slept


def _openai(outcomes: list[Any]) -> OpenAIProvider:
    provider = OpenAIProvider("k", None, 10)
    stream = lambda **_: _Stream(outcomes.pop(0))  # noqa: E731
    provider._client = SimpleNamespace(responses=SimpleNamespace(stream=stream))  # type: ignore[assignment]
    return provider


def _stream_error(message: str, code: str | None = None) -> openai.APIError:
    request = httpx.Request("POST", "https://api.openai.com/v1/responses")
    return openai.APIError(message, request, body={"code": code, "message": message})


def _status_error(status: int, code: str | None = None) -> openai.APIStatusError:
    request = httpx.Request("POST", "https://api.openai.com/v1/responses")
    return openai.APIStatusError(
        "refused",
        response=httpx.Response(status, request=request),
        body={"code": code, "message": "refused"},
    )


async def _ask(provider: Any, seen: list[ProgressEvent] | None = None) -> Completion:
    async def on_progress(ev: ProgressEvent) -> None:
        if seen is not None:
            seen.append(ev)

    out = await provider.complete(
        model="m", system="s", messages=[Message.user("go")], on_progress=on_progress
    )
    assert isinstance(out, Completion)
    return out


@pytest.mark.parametrize(
    "refusal",
    [
        _stream_error(OVERLOADED),  # the job of 2026-11-18: an event mid-stream, no status, no code
        _stream_error("slow down", "slow_down"),
        _status_error(503),
        _status_error(429, "rate_limit_exceeded"),
        _final("failed", SimpleNamespace(code="server_error", message="an error occurred")),
    ],
)
async def test_an_openai_overload_is_waited_out(waits: list[float], refusal: Any) -> None:
    seen: list[ProgressEvent] = []
    out = await _ask(_openai([refusal, refusal, _final()]), seen)
    assert out.stop_reason == "end_turn"
    assert waits == list(retry.RETRY_WAITS_S[:2])
    assert [e.phase for e in seen] == ["waiting", "waiting"]


async def test_an_overload_that_lasts_ends_the_call_with_its_message(waits: list[float]) -> None:
    refusals: list[Any] = [_stream_error(OVERLOADED) for _ in range(len(retry.RETRY_WAITS_S) + 1)]
    with pytest.raises(LLMError, match="currently overloaded"):
        await _ask(_openai(refusals))
    assert waits == list(retry.RETRY_WAITS_S)
    assert not refusals


@pytest.mark.parametrize(
    "refusal",
    [
        _stream_error("the prompt is too long", "context_length_exceeded"),
        _status_error(400, "invalid_request_error"),
        _status_error(429, "insufficient_quota"),
        _final("failed", SimpleNamespace(code="invalid_prompt", message="no")),
    ],
)
async def test_another_openai_error_ends_the_call_at_once(waits: list[float], refusal: Any) -> None:
    with pytest.raises(LLMError):
        await _ask(_openai([refusal, _final()]))
    assert waits == []


async def test_an_anthropic_overload_is_waited_out(waits: list[float]) -> None:
    request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")
    overloaded = anthropic.APIStatusError(
        "overloaded",
        response=httpx.Response(200, request=request),
        body={"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}},
    )
    answer = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="done")],
        stop_reason="end_turn",
        usage=SimpleNamespace(
            input_tokens=1,
            cache_read_input_tokens=0,
            cache_creation_input_tokens=0,
            output_tokens=1,
        ),
        model="m",
    )
    outcomes = [overloaded, answer]
    provider = AnthropicProvider(api_key="k", timeout=10)
    stream = lambda **_: _Stream(outcomes.pop(0))  # noqa: E731
    provider._client = SimpleNamespace(messages=SimpleNamespace(stream=stream))  # type: ignore[assignment]
    assert (await _ask(provider)).message.text == "done"
    assert waits == [retry.RETRY_WAITS_S[0]]
