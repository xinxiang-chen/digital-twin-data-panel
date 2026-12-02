"""The one place that talks to the model provider (OpenAI, Responses API).

Everything else in the agent works with the small types below, so switching
providers means rewriting this file only, and tests can use a scripted fake.

One model call is a stream: zero or more TextDelta while the model writes, then
exactly one LLMResponse with everything it produced.
"""

import hashlib
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Protocol

import openai


@dataclass(frozen=True)
class FunctionCall:
    name: str
    arguments: str  # JSON text, exactly as the model produced it
    call_id: str


@dataclass(frozen=True)
class TextDelta:
    """A piece of the answer, as soon as the model writes it."""

    text: str


@dataclass(frozen=True)
class LLMResponse:
    """The finished model call; always the last item of a stream."""

    # Every output item (reasoning, function calls, message), to be appended to
    # the next request's input as-is: reasoning models need their own items back.
    output: list[Any]
    function_calls: list[FunctionCall]
    text: str
    input_tokens: int = 0
    output_tokens: int = 0


class LLMError(Exception):
    """The provider failed (network, rate limit, bad request, outage)."""


class LLM(Protocol):
    def stream(
        self,
        *,
        instructions: str,
        input: list[Any],
        tools: list[dict[str, Any]],
        allow_tools: bool,
        user_id: str | None = None,
    ) -> AsyncIterator[TextDelta | LLMResponse]: ...


class OpenAIResponsesLLM:
    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        reasoning_effort: str,
        max_output_tokens: int,
        timeout_s: float,
    ) -> None:
        # max_retries: the SDK retries 429/5xx/connection errors with backoff.
        self._client = openai.AsyncOpenAI(
            api_key=api_key, timeout=timeout_s, max_retries=2
        )
        self._model = model
        self._effort = reasoning_effort.strip()
        self._max_output_tokens = max_output_tokens

    def _request(
        self,
        *,
        instructions: str,
        input: list[Any],
        tools: list[dict[str, Any]],
        allow_tools: bool,
        user_id: str | None,
    ) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "model": self._model,
            "instructions": instructions,
            "input": input,
            "tools": tools,
            # "none" on the last round forces a written answer instead of more calls.
            "tool_choice": "auto" if allow_tools else "none",
            # We keep the conversation ourselves; nothing is stored at OpenAI.
            "store": False,
            "max_output_tokens": self._max_output_tokens,
        }
        if self._effort:
            kwargs["reasoning"] = {"effort": self._effort}
            # Without storage, reasoning items only work when sent back encrypted.
            kwargs["include"] = ["reasoning.encrypted_content"]
        if user_id:
            # Lets OpenAI attribute abuse to one visitor without any personal data.
            digest = hashlib.sha256(user_id.encode()).hexdigest()
            kwargs["safety_identifier"] = digest[:32]
        return kwargs

    async def stream(
        self,
        *,
        instructions: str,
        input: list[Any],
        tools: list[dict[str, Any]],
        allow_tools: bool,
        user_id: str | None = None,
    ) -> AsyncIterator[TextDelta | LLMResponse]:
        kwargs = self._request(
            instructions=instructions,
            input=input,
            tools=tools,
            allow_tools=allow_tools,
            user_id=user_id,
        )
        try:
            async with self._client.responses.stream(**kwargs) as events:
                async for event in events:
                    if event.type == "response.output_text.delta":
                        yield TextDelta(event.delta)
                response = await events.get_final_response()
        except openai.APIError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}") from exc

        calls = [
            FunctionCall(name=item.name, arguments=item.arguments, call_id=item.call_id)
            for item in response.output
            if item.type == "function_call"
        ]
        usage = response.usage
        yield LLMResponse(
            output=list(response.output),
            function_calls=calls,
            text=response.output_text,
            input_tokens=usage.input_tokens if usage else 0,
            output_tokens=usage.output_tokens if usage else 0,
        )
