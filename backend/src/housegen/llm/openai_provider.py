"""OpenAI provider on the Responses API (streamed).

Why Responses and not Chat Completions: reasoning models (gpt-5.x, gpt-6-astra) refuse function
tools on /v1/chat/completions unless reasoning is disabled, and the builder needs both.
Reasoning items are replayed verbatim across turns (stateless, `store=False`) so the model keeps
its chain of thought between tool calls.
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import UTC, datetime
from typing import Any, cast

import openai

from housegen.core.exceptions import LLMError
from housegen.llm.retry import LLMOverloadedError, retry_overload
from housegen.llm.types import (
    Completion,
    ImagePart,
    Message,
    ModelInfo,
    Part,
    ProgressCallback,
    ProgressEvent,
    TextPart,
    ToolCallPart,
    ToolResultPart,
    ToolSpec,
    Usage,
)

logger = logging.getLogger(__name__)

PROVIDER = "openai"


def _image_item(p: ImagePart) -> dict[str, Any]:
    return {
        "type": "input_image",
        "image_url": f"data:{p.media_type};base64,{p.data}",
        "detail": "high",
    }


def _user_content(parts: list[TextPart | ImagePart]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for p in parts:
        if isinstance(p, TextPart):
            out.append({"type": "input_text", "text": p.text})
        else:
            if p.label:
                out.append({"type": "input_text", "text": p.label})
            out.append(_image_item(p))
    return out


def _to_input_items(messages: list[Message]) -> list[dict[str, Any]]:
    """Map the internal model onto Responses API input items.

    Tool results become `function_call_output` items; images that belong to a tool result
    are emitted right after as a `user` message (function outputs are text-only).
    """
    items: list[dict[str, Any]] = []
    for m in messages:
        if m.role == "assistant":
            if m.raw and m.raw_provider == PROVIDER:
                items.extend(m.raw)  # verbatim replay incl. reasoning items
                continue
            text = m.text
            if text:
                items.append(
                    {"role": "assistant", "content": [{"type": "output_text", "text": text}]}
                )
            for p in m.content:
                if isinstance(p, ToolCallPart):
                    items.append(
                        {
                            "type": "function_call",
                            "call_id": p.id,
                            "name": p.name,
                            "arguments": json.dumps(p.input),
                        }
                    )
            continue

        deferred: list[TextPart | ImagePart] = []
        plain: list[TextPart | ImagePart] = []
        for p in m.content:
            if isinstance(p, ToolResultPart):
                texts = [c.text for c in p.content if isinstance(c, TextPart)]
                images = [c for c in p.content if isinstance(c, ImagePart)]
                body = "\n".join(texts)
                if images:
                    body += f"\n[{len(images)} image(s) for this tool result follow in the next user message]"
                    deferred.append(TextPart(text=f"Images from tool call {p.tool_call_id}:"))
                    deferred.extend(images)
                if p.is_error:
                    body = "ERROR: " + body
                items.append(
                    {
                        "type": "function_call_output",
                        "call_id": p.tool_call_id,
                        "output": body or "(empty)",
                    }
                )
            else:
                plain.append(cast(TextPart | ImagePart, p))
        combined = deferred + plain
        if combined:
            items.append({"role": "user", "content": _user_content(combined)})
    return items


# OpenAI's /models lists everything the account can call; the settings sheet wants the language
# models the Responses API can drive with tools and images
_NOT_LANGUAGE = re.compile(
    r"embedding|tts|whisper|audio|realtime|transcri|moderation|image|dall-e|sora|"
    r"search|instruct|computer-use|babbage|davinci"
)


def is_language_model(model_id: str) -> bool:
    if _NOT_LANGUAGE.search(model_id):
        return False
    return model_id.startswith("gpt-") or re.match(r"^o\d", model_id) is not None


# error codes of a request that can pass later. Not insufficient_quota, also a 429: waiting does not
# fill an account
_OVERLOAD_CODES = {
    "server_is_overloaded",
    "server_overloaded",
    "overloaded",
    "overloaded_error",
    "slow_down",
    "service_unavailable",
    "server_error",
    "rate_limit_exceeded",
}


def is_overload(code: str | None, message: str, status: int | None = None) -> bool:
    if code == "insufficient_quota":
        return False
    return (
        code in _OVERLOAD_CODES
        or "overloaded" in message.lower()
        or (status is not None and (status == 429 or status >= 500))
    )


def _tool_defs(tools: list[ToolSpec]) -> list[dict[str, Any]]:
    """The tools as Responses API function tools (the same specs as Anthropic's)."""
    return [
        {
            "type": "function",
            "name": t.name,
            "description": t.description,
            "parameters": t.input_schema,
            "strict": False,
        }
        for t in tools
    ]


class OpenAIProvider:
    name = PROVIDER

    def __init__(self, api_key: str | None, base_url: str | None, timeout: float) -> None:
        self._client = openai.AsyncOpenAI(
            api_key=api_key, base_url=base_url, timeout=timeout, max_retries=3
        )
        # a compatible endpoint (Ollama, vLLM…) lists only what it serves: no filtering there
        self._filter_models = base_url is None

    async def list_models(self) -> list[ModelInfo]:
        models = [
            ModelInfo(id=m.id, created_at=datetime.fromtimestamp(m.created, tz=UTC))
            async for m in self._client.models.list()
            if not self._filter_models or is_language_model(m.id)
        ]
        models.sort(key=lambda m: m.created_at.timestamp() if m.created_at else 0, reverse=True)
        return models

    @retry_overload
    async def complete(
        self,
        *,
        model: str,
        system: str,
        messages: list[Message],
        tools: list[ToolSpec] | None = None,
        response_schema: dict[str, Any] | None = None,
        max_tokens: int = 16000,
        on_progress: ProgressCallback | None = None,
        effort: str | None = None,
        cache_key: str | None = None,
    ) -> Completion:
        # Anthropic's "max" has no OpenAI equivalent; xhigh is the top there.
        reasoning_effort = "xhigh" if effort == "max" else (effort or "high")
        kwargs: dict[str, Any] = {
            "model": model,
            # not `instructions`: since GPT-6.2 those are appended after the input, out of the cached
            # prefix, and billed at the full input price on every turn
            "input": [{"role": "developer", "content": system}, *_to_input_items(messages)],
            "max_output_tokens": max_tokens,
            # summary: "auto" streams short reasoning summaries → shown live in the UI
            "reasoning": {"effort": reasoning_effort, "summary": "auto"},
            "store": False,
            "include": ["reasoning.encrypted_content"],
        }
        if cache_key:
            # one key per job: consecutive turns land on the same cache shard, so the prefix
            # written by a turn is what the next turn reads (without it, turns after a miss
            # kept missing on the same boundary)
            kwargs["prompt_cache_key"] = cache_key
        if tools:
            kwargs["tools"] = _tool_defs(tools)
        if response_schema:
            kwargs["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": "response",
                    "schema": response_schema,
                    "strict": False,
                }
            }

        started = time.perf_counter()
        logger.info(
            "llm.openai.start",
            extra={"model": model, "messages": len(messages), "tools": len(tools or [])},
        )
        chars = 0
        terminal: Any = None  # response carried by response.incomplete / response.failed
        first_output_at: float | None = None  # when the first non-reasoning item started
        try:
            async with self._client.responses.stream(**kwargs) as stream:
                async for raw in stream:
                    ev: Any = raw
                    t = ev.type
                    if t in ("response.incomplete", "response.failed"):
                        # the SDK helper only recognises response.completed; keep these ourselves
                        terminal = ev.response
                        continue
                    if (
                        t == "response.output_item.added"
                        and ev.item.type != "reasoning"
                        and first_output_at is None
                    ):
                        first_output_at = time.perf_counter()
                    if on_progress is None:
                        continue
                    if t == "response.output_item.added":
                        it = ev.item.type
                        if it == "reasoning":
                            await on_progress(ProgressEvent(kind="phase", phase="thinking"))
                        elif it == "message":
                            await on_progress(ProgressEvent(kind="phase", phase="writing"))
                        elif it == "function_call":
                            await on_progress(
                                ProgressEvent(
                                    kind="phase", phase="tool_call", tool_name=ev.item.name
                                )
                            )
                    elif t == "response.output_text.delta":
                        chars += len(ev.delta)
                        await on_progress(
                            ProgressEvent(kind="text", text=ev.delta, output_chars=chars)
                        )
                    elif t == "response.function_call_arguments.delta":
                        chars += len(ev.delta)
                        await on_progress(ProgressEvent(kind="tokens", output_chars=chars))
                    elif t == "response.reasoning_summary_text.delta":
                        await on_progress(ProgressEvent(kind="thought", text=ev.delta))
                    elif t == "response.reasoning_summary_text.done":
                        await on_progress(ProgressEvent(kind="thought", text="\n\n"))
                resp: Any = terminal if terminal is not None else await stream.get_final_response()
        except openai.APIConnectionError as e:
            logger.exception("llm.openai.connection_failed", extra={"model": model})
            raise LLMError(f"OpenAI connection error: {e}") from e
        except openai.APIError as e:
            # an error event in the middle of the stream is a plain APIError, without a status
            status = e.status_code if isinstance(e, openai.APIStatusError) else None
            detail = f"OpenAI API error{f' {status}' if status else ''}: {e.message}"
            if is_overload(e.code, e.message, status):
                raise LLMOverloadedError(detail) from e
            logger.exception("llm.openai.failed", extra={"model": model, "status": status})
            raise LLMError(detail) from e

        if resp.status == "failed":
            err = resp.error
            detail = f"{err.code}: {err.message}" if err is not None else "unknown error"
            if err is not None and is_overload(err.code, err.message):
                raise LLMOverloadedError(f"OpenAI response failed: {detail}")
            logger.error("llm.openai.response_failed", extra={"model": model, "detail": detail})
            raise LLMError(f"OpenAI response failed: {detail}")
        if resp.status == "incomplete":
            reason = resp.incomplete_details.reason if resp.incomplete_details else None
            logger.warning("llm.openai.incomplete", extra={"model": model, "reason": reason})

        parts: list[Part] = []
        refused = False
        raw_items: list[dict[str, Any]] = []
        for item in resp.output:
            raw_items.append(item.model_dump(exclude_none=True, mode="json"))
            if item.type == "message":
                for c in item.content:
                    if c.type == "output_text":
                        parts.append(TextPart(text=c.text))
                    elif c.type == "refusal":
                        refused = True
                        parts.append(TextPart(text=c.refusal))
            elif item.type == "function_call":
                try:
                    args = json.loads(item.arguments or "{}")
                except json.JSONDecodeError:
                    args = {"_raw": item.arguments}
                parts.append(ToolCallPart(id=item.call_id, name=item.name, input=args))

        if refused:
            stop = "refusal"
        elif any(isinstance(p, ToolCallPart) for p in parts):
            stop = "tool_use"
        elif resp.status == "incomplete":
            reason = (
                getattr(resp.incomplete_details, "reason", None)
                if resp.incomplete_details
                else None
            )
            stop = "max_tokens" if reason == "max_output_tokens" else "other"
        else:
            stop = "end_turn"

        u = resp.usage
        cached = 0
        cache_write = 0
        reasoning = 0
        if u is not None and u.input_tokens_details is not None:
            cached = u.input_tokens_details.cached_tokens or 0
            cache_write = getattr(u.input_tokens_details, "cache_write_tokens", 0) or 0
        if u is not None and getattr(u, "output_tokens_details", None) is not None:
            reasoning = getattr(u.output_tokens_details, "reasoning_tokens", 0) or 0
        usage = Usage(
            input_tokens=u.input_tokens if u else 0,
            output_tokens=u.output_tokens if u else 0,
            cache_read_tokens=cached,
            cache_write_tokens=cache_write,
            reasoning_tokens=reasoning,
        )
        duration_ms = int((time.perf_counter() - started) * 1000)
        thinking_ms = (
            int((first_output_at - started) * 1000) if first_output_at is not None else duration_ms
        )
        logger.info(
            "llm.openai.done",
            extra={
                "model": model,
                "stop": stop,
                "status": resp.status,
                "in": usage.input_tokens,
                "out": usage.output_tokens,
                "cached": usage.cache_read_tokens,
                "cache_write": usage.cache_write_tokens,
                "reasoning": usage.reasoning_tokens,
                "duration_ms": duration_ms,
                "thinking_ms": thinking_ms,
            },
        )
        return Completion(
            message=Message(role="assistant", content=parts, raw=raw_items, raw_provider=PROVIDER),
            stop_reason=cast(Any, stop),
            usage=usage,
            model=resp.model,
            raw_stop_reason=resp.status,
            duration_ms=duration_ms,
            thinking_ms=thinking_ms,
        )
