"""The one place that talks to the model provider (OpenAI, Responses API).

Everything else in the agent works with the small types below, so switching
providers means rewriting this file only, and tests can use a scripted fake.
"""

import hashlib
from dataclasses import dataclass
from typing import Any, Protocol

import openai


@dataclass(frozen=True)
class FunctionCall:
    name: str
    arguments: str  # JSON text, exactly as the model produced it
    call_id: str


@dataclass(frozen=True)
class LLMResponse:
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
    async def respond(
        self,
        *,
        instructions: str,
        input: list[Any],
        tools: list[dict[str, Any]],
        allow_tools: bool,
        user_id: str | None = None,
    ) -> LLMResponse: ...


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

    async def respond(
        self,
        *,
        instructions: str,
        input: list[Any],
        tools: list[dict[str, Any]],
        allow_tools: bool,
        user_id: str | None = None,
    ) -> LLMResponse:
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
            kwargs["safety_identifier"] = hashlib.sha256(user_id.encode()).hexdigest()[
                :32
            ]

        try:
            response = await self._client.responses.create(**kwargs)
        except openai.APIError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}") from exc

        calls = [
            FunctionCall(name=item.name, arguments=item.arguments, call_id=item.call_id)
            for item in response.output
            if item.type == "function_call"
        ]
        usage = response.usage
        return LLMResponse(
            output=list(response.output),
            function_calls=calls,
            text=response.output_text,
            input_tokens=usage.input_tokens if usage else 0,
            output_tokens=usage.output_tokens if usage else 0,
        )
