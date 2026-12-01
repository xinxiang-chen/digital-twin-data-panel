"""The agent loop: ask the model, run the tools it asks for, repeat.

    input = history + question + current time
    for each round (at most max_rounds):
        response = model(instructions, tools, input)
        input += response.output
        no function calls?  -> response.text is the answer
        otherwise           -> run each tool, input += its result, next round

The last round is sent with tools disabled, so the model has to answer with what
it has instead of the loop giving up.
"""

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.llm import LLM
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


def _parse(arguments: str) -> dict[str, Any] | str:
    try:
        parsed = json.loads(arguments)
    except json.JSONDecodeError:
        return arguments
    return parsed if isinstance(parsed, dict) else arguments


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
    items: list[Any] = [*history, {"role": "user", "content": question}, now_hint(now)]
    tools = tool_definitions()
    result = AgentResult(reply=EMPTY_REPLY)

    for round_no in range(1, max_rounds + 1):
        response = await llm.respond(
            instructions=INSTRUCTIONS,
            input=items,
            tools=tools,
            allow_tools=round_no < max_rounds,
            user_id=user_id,
        )
        result.rounds = round_no
        result.input_tokens += response.input_tokens
        result.output_tokens += response.output_tokens
        items.extend(response.output)

        if not response.function_calls:
            result.reply = response.text.strip() or EMPTY_REPLY
            return result

        # Run them one after another: they share one database session, which
        # can't run two queries at once. Each is a single indexed query anyway.
        for call in response.function_calls:
            output = await execute_tool(session, call.name, call.arguments)
            result.tool_calls.append(
                ToolCallRecord(
                    name=call.name,
                    arguments=_parse(call.arguments),
                    error=output.get("error"),
                )
            )
            items.append(
                {
                    "type": "function_call_output",
                    "call_id": call.call_id,
                    "output": json.dumps(output, ensure_ascii=False),
                }
            )

    return result  # only reached if the model ignored tool_choice="none"
