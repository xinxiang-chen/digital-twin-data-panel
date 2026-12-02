"""Agent loop, session store and prompt, with a scripted fake model (no network)."""

import asyncio
import json
from datetime import UTC, datetime

import pytest

from app.agent import loop
from app.agent.llm import FunctionCall, LLMResponse, TextDelta
from app.agent.prompts import INSTRUCTIONS, now_hint
from app.agent.sessions import SessionStore

NOW = datetime(2026, 11, 30, 20, 0, tzinfo=UTC)


class FakeLLM:
    """Returns the scripted responses in order and records every request."""

    def __init__(self, *responses: LLMResponse) -> None:
        self.responses = list(responses)
        self.requests: list[dict] = []

    async def stream(self, *, instructions, input, tools, allow_tools, user_id=None):
        self.requests.append(
            {
                "instructions": instructions,
                "input": list(input),  # snapshot: the loop keeps appending
                "tools": tools,
                "allow_tools": allow_tools,
                "user_id": user_id,
            }
        )
        response = self.responses.pop(0)
        # Stream any text in two pieces, like a real model writing it out.
        if response.text:
            half = len(response.text) // 2
            for piece in (response.text[:half], response.text[half:]):
                if piece:
                    yield TextDelta(piece)
        yield response


def answer(text: str, tokens=(100, 10)) -> LLMResponse:
    item = {"type": "message", "role": "assistant", "content": text}
    return LLMResponse(
        output=[item],
        function_calls=[],
        text=text,
        input_tokens=tokens[0],
        output_tokens=tokens[1],
    )


def calls(*calls: tuple[str, dict], tokens=(100, 10), text="") -> LLMResponse:
    fcs = [
        FunctionCall(name=name, arguments=json.dumps(args), call_id=f"call_{i}")
        for i, (name, args) in enumerate(calls)
    ]
    output = [
        {"type": "function_call", "call_id": f.call_id, "name": f.name} for f in fcs
    ]
    return LLMResponse(
        output=output,
        function_calls=fcs,
        text=text,
        input_tokens=tokens[0],
        output_tokens=tokens[1],
    )


@pytest.fixture
def executed(monkeypatch):
    """Replace the real tools: record what ran, answer with a canned result."""
    ran = []

    async def fake_execute(session, name, arguments):
        ran.append((name, json.loads(arguments)))
        if name == "broken":
            return {"error": "Unknown tool 'broken'"}
        return {"tool": name, "ok": True}

    monkeypatch.setattr(loop, "execute_tool", fake_execute)
    return ran


def events(llm, question="How warm is F1-01?", max_rounds=5):
    async def collect():
        return [
            e
            async for e in loop.run_agent_events(
                llm, None, [], question, max_rounds=max_rounds, now=NOW
            )
        ]

    return asyncio.run(collect())


def run(llm, history=(), question="How warm is F1-01?", max_rounds=5):
    return asyncio.run(
        loop.run_agent(
            llm,
            None,
            list(history),
            question,
            max_rounds=max_rounds,
            user_id="session-1",
            now=NOW,
        )
    )


def test_direct_answer_without_tools(executed):
    llm = FakeLLM(answer("  Hello!  "))
    result = run(llm)
    assert result.reply == "Hello!"
    assert result.rounds == 1
    assert result.tool_calls == []
    assert executed == []

    request = llm.requests[0]
    assert request["instructions"] == INSTRUCTIONS
    assert request["allow_tools"] is True
    assert request["user_id"] == "session-1"
    assert [t["name"] for t in request["tools"]] == [
        "list_devices",
        "get_latest_readings",
        "get_sensor_history",
    ]
    # question first, then the time hint at the very end (keeps the prefix cacheable)
    assert request["input"] == [
        {"role": "user", "content": "How warm is F1-01?"},
        now_hint(NOW),
    ]


def test_tool_results_go_back_with_their_call_id(executed):
    llm = FakeLLM(
        calls(("list_devices", {})),
        calls(("get_sensor_history", {"device": "D", "sensor": "S"})),
        answer("It was 72°F.", tokens=(300, 20)),
    )
    result = run(llm)

    assert result.reply == "It was 72°F."
    assert result.rounds == 3
    assert [(c.name, c.arguments) for c in result.tool_calls] == [
        ("list_devices", {}),
        ("get_sensor_history", {"device": "D", "sensor": "S"}),
    ]
    assert result.input_tokens == 500
    assert result.output_tokens == 40

    # Round 2 sees round 1's function call followed by its output.
    second_input = llm.requests[1]["input"]
    assert second_input[-2] == {
        "type": "function_call",
        "call_id": "call_0",
        "name": "list_devices",
    }
    output_item = second_input[-1]
    assert output_item["type"] == "function_call_output"
    assert output_item["call_id"] == "call_0"
    assert json.loads(output_item["output"]) == {"tool": "list_devices", "ok": True}


def test_parallel_calls_all_run_and_all_results_are_sent(executed):
    llm = FakeLLM(
        calls(
            ("get_sensor_history", {"sensor": "A"}),
            ("get_sensor_history", {"sensor": "B"}),
        ),
        answer("Both look fine."),
    )
    result = run(llm)
    assert [args["sensor"] for _, args in executed] == ["A", "B"]
    outputs = [
        i for i in llm.requests[1]["input"] if i.get("type") == "function_call_output"
    ]
    assert [o["call_id"] for o in outputs] == ["call_0", "call_1"]
    assert len(result.tool_calls) == 2


def test_last_round_disables_tools(executed):
    llm = FakeLLM(
        calls(("list_devices", {})),
        calls(("list_devices", {})),
        answer("Here is what I found so far."),
    )
    result = run(llm, max_rounds=3)
    assert [r["allow_tools"] for r in llm.requests] == [True, True, False]
    assert result.reply == "Here is what I found so far."
    assert result.rounds == 3


def test_tool_errors_are_recorded(executed):
    llm = FakeLLM(calls(("broken", {})), answer("Sorry."))
    result = run(llm)
    assert result.tool_calls[0].error == "Unknown tool 'broken'"


def test_empty_answer_gets_a_fallback(executed):
    result = run(FakeLLM(answer("   ")))
    assert result.reply == loop.EMPTY_REPLY


def test_history_comes_before_the_new_question(executed):
    history = [
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello!"},
    ]
    llm = FakeLLM(answer("Sure."))
    run(llm, history=history, question="And now?")
    assert llm.requests[0]["input"][:3] == [
        *history,
        {"role": "user", "content": "And now?"},
    ]


def test_events_arrive_in_order(executed):
    llm = FakeLLM(
        calls(("get_sensor_history", {"device": "D", "sensor": "S"})),
        answer("It was 72°F."),
    )
    got = events(llm)
    assert [type(e).__name__ for e in got] == [
        "ToolStarted",
        "ToolFinished",
        "AnswerDelta",
        "AnswerDelta",
        "AgentDone",
    ]
    assert got[0] == loop.ToolStarted(
        "get_sensor_history", {"device": "D", "sensor": "S"}
    )
    assert got[1] == loop.ToolFinished("get_sensor_history", None)
    assert "".join(e.text for e in got if isinstance(e, loop.AnswerDelta)) == (
        "It was 72°F."
    )
    assert got[-1].result.reply == "It was 72°F."


def test_tool_errors_are_streamed(executed):
    got = events(FakeLLM(calls(("broken", {})), answer("Sorry.")))
    assert got[1] == loop.ToolFinished("broken", "Unknown tool 'broken'")


def test_text_before_a_tool_call_is_kept_apart(executed):
    """A model may comment before calling a tool; the reply is what the user saw."""
    llm = FakeLLM(
        calls(("list_devices", {}), text="Let me check."),
        answer("All fine."),
    )
    got = events(llm)
    streamed = "".join(e.text for e in got if isinstance(e, loop.AnswerDelta))
    assert streamed == "Let me check.\n\nAll fine."
    assert got[-1].result.reply == "Let me check.\n\nAll fine."


def test_invalid_json_arguments_are_kept_as_text():
    assert loop._parse("not json") == "not json"
    assert loop._parse("[1]") == "[1]"
    assert loop._parse('{"a": 1}') == {"a": 1}


# ---------------------------------------------------------------- prompt


def test_now_hint_is_building_time():
    hint = now_hint(NOW)
    assert hint["role"] == "developer"
    assert "2026-11-30T12:00-08:00" in hint["content"]
    assert "Monday" in hint["content"]


def test_instructions_are_static():
    """No timestamps or other per-request values: the prefix must stay cacheable."""
    assert "2026" not in INSTRUCTIONS
    assert "America/Los_Angeles" in INSTRUCTIONS


# ---------------------------------------------------------------- sessions


def test_session_keeps_the_last_turns_only():
    store = SessionStore(max_sessions=10, max_turns=2)
    for i in range(3):
        store.append("s", f"q{i}", f"a{i}")
    assert [m["content"] for m in store.history("s")] == ["q1", "a1", "q2", "a2"]


def test_history_is_a_copy():
    store = SessionStore(max_sessions=10, max_turns=2)
    store.append("s", "q", "a")
    store.history("s").clear()
    assert len(store.history("s")) == 2
    assert store.history("unknown") == []


def test_least_recently_used_session_is_dropped():
    store = SessionStore(max_sessions=2, max_turns=5)
    store.append("a", "q", "a")
    store.append("b", "q", "a")
    store.history("a")  # touch a: b is now the oldest
    store.append("c", "q", "a")
    assert len(store) == 2
    assert store.history("b") == []
    assert store.history("a") != []


def test_turns_count_beyond_the_kept_history():
    store = SessionStore(max_sessions=10, max_turns=2)
    for i in range(5):
        store.append("s", f"q{i}", f"a{i}")
    assert store.turns("s") == 5
    assert len(store.history("s")) == 4
    assert store.turns("unknown") == 0
