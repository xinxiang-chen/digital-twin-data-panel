"""The agent loop: ask the model, run the tools it asks for, repeat.

    input = history + question + current time
    for each round (at most max_rounds):
        response = model(instructions, tools, input)   # streamed
        input += response.output
        no function calls?  -> the text is the answer
        otherwise           -> run each tool, input += its result, next round

The last round is sent with tools disabled, so the model has to answer with what
it has instead of the loop giving up.

run_agent_events() yields what happens as it happens (text as the model writes
it, each tool call as it runs), for the streaming endpoint; run_agent() just
waits for the result. Both share this one loop.
"""

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.llm import LLM, LLMResponse, TextDelta
from app.agent.prompts import INSTRUCTIONS, now_hint
from app.agent.tools import execute_tool, tool_definitions

EMPTY_REPLY = "Sorry, I couldn't come up with an answer. Please try rephrasing."


@dataclass(frozen=True)
class ToolCallRecord:
    name: str
    arguments: dict[str, Any] | str  # parsed when it is valid JSON
    error: str | None = None


@dataclass
class AgentResult:
    reply: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    rounds: int = 0
    input_tokens: int = 0
    output_tokens: int = 0


# Events, in the order they happen.
@dataclass(frozen=True)
class AnswerDelta:
    text: str


@dataclass(frozen=True)
class ToolStarted:
    name: str
    arguments: dict[str, Any] | str


@dataclass(frozen=True)
class ToolFinished:
    name: str
    error: str | None


@dataclass(frozen=True)
class AgentDone:
    result: AgentResult


AgentEvent = AnswerDelta | ToolStarted | ToolFinished | AgentDone


def _parse(arguments: str) -> dict[str, Any] | str:
    try:
        parsed = json.loads(arguments)
    except json.JSONDecodeError:
        return arguments
    return parsed if isinstance(parsed, dict) else arguments


async def run_agent_events(
    llm: LLM,
    session: AsyncSession,
    history: list[dict[str, Any]],
    question: str,
    *,
    max_rounds: int,
    user_id: str | None = None,
    now: datetime | None = None,
) -> AsyncIterator[AgentEvent]:
    """The loop, as a stream of events ending with exactly one AgentDone."""
    items: list[Any] = [*history, {"role": "user", "content": question}, now_hint(now)]
    tools = tool_definitions()
    result = AgentResult(reply=EMPTY_REPLY)
    # Text the user has seen so far. Usually only the last round writes any, but
    # a model may also comment before calling a tool; then the reply is all of it.
    shown: list[str] = []

    for round_no in range(1, max_rounds + 1):
        streamed: list[str] = []
        response: LLMResponse | None = None
        async for event in llm.stream(
            instructions=INSTRUCTIONS,
            input=items,
            tools=tools,
            allow_tools=round_no < max_rounds,
            user_id=user_id,
        ):
            if isinstance(event, TextDelta):
                if not streamed and shown:
                    yield AnswerDelta("\n\n")  # keep rounds apart, as in the reply
                streamed.append(event.text)
                yield AnswerDelta(event.text)
            else:
                response = event
        assert response is not None, "an LLM stream must end with an LLMResponse"

        result.rounds = round_no
        result.input_tokens += response.input_tokens
        result.output_tokens += response.output_tokens
        items.extend(response.output)
        text = ("".join(streamed) or response.text).strip()
        if text:
            shown.append(text)

        if not response.function_calls:
            result.reply = "\n\n".join(shown) or EMPTY_REPLY
            yield AgentDone(result)
            return

        # Run them one after another: they share one database session, which
        # can't run two queries at once. Each is a single indexed query anyway.
        for call in response.function_calls:
            arguments = _parse(call.arguments)
            yield ToolStarted(call.name, arguments)
            output = await execute_tool(session, call.name, call.arguments)
            error = output.get("error")
            result.tool_calls.append(ToolCallRecord(call.name, arguments, error))
            yield ToolFinished(call.name, error)
            items.append(
                {
                    "type": "function_call_output",
                    "call_id": call.call_id,
                    "output": json.dumps(output, ensure_ascii=False),
                }
            )

    # Only reached if the model ignored tool_choice="none" on the last round.
    result.reply = "\n\n".join(shown) or EMPTY_REPLY
    yield AgentDone(result)


async def run_agent(
    llm: LLM,
    session: AsyncSession,
    history: list[dict[str, Any]],
    question: str,
    *,
    max_rounds: int,
    user_id: str | None = None,
    now: datetime | None = None,
) -> AgentResult:
    """The same loop, waiting for the final result."""
    async for event in run_agent_events(
        llm,
        session,
        history,
        question,
        max_rounds=max_rounds,
        user_id=user_id,
        now=now,
    ):
        if isinstance(event, AgentDone):
            return event.result
    raise AssertionError("run_agent_events ended without AgentDone")
