"""Waiting out a provider that is overloaded, instead of ending a job of 40 minutes on it."""

from __future__ import annotations

import asyncio
import functools
import logging
from collections.abc import Callable, Coroutine
from typing import Any, cast

from housegen.core.exceptions import LLMError
from housegen.llm.types import ProgressCallback, ProgressEvent

logger = logging.getLogger(__name__)

RETRY_WAITS_S = (5.0, 15.0, 30.0, 60.0, 120.0, 180.0, 240.0)


class LLMOverloadedError(LLMError):
    """The provider turned the request away for now: the same request can pass later."""

    code = "llm_overloaded"


def retry_overload[**P, R](
    call: Callable[P, Coroutine[Any, Any, R]],
) -> Callable[P, Coroutine[Any, Any, R]]:
    """The call made again after each wait of RETRY_WAITS_S while the provider is overloaded. The
    SDKs retry only a request refused before its answer starts; an overload also comes as an
    error in the middle of the stream."""

    @functools.wraps(call)
    async def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
        on_progress = cast(ProgressCallback | None, kwargs.get("on_progress"))
        for attempt, wait in enumerate(RETRY_WAITS_S, start=1):
            try:
                return await call(*args, **kwargs)
            except LLMOverloadedError as e:
                logger.warning(
                    "llm.overloaded",
                    extra={"attempt": attempt, "retry_in_s": wait, "error": e.message[:300]},
                )
            if on_progress is not None:
                await on_progress(ProgressEvent(kind="phase", phase="waiting"))
            await asyncio.sleep(wait)
        return await call(*args, **kwargs)

    return wrapped
