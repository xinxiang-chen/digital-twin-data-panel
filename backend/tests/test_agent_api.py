"""POST /agent/chat and /agent/chat/stream with the model, database and settings
replaced (no network, no DB)."""

import contextlib
import importlib
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.agent.limits import UsageLimiter
from app.agent.llm import LLMError, LLMResponse, TextDelta
from app.agent.sessions import SessionStore
from app.config import Settings, get_settings

TOKEN = "test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


class FakeDB:
    def __init__(self) -> None:
        self.statements: list[str] = []

    async def execute(self, statement, *args, **kwargs):
        self.statements.append(str(statement))


class ScriptedLLM:
    def __init__(self, reply="All good.", error: Exception | None = None) -> None:
        self.reply, self.error = reply, error
        self.inputs: list[list] = []

    async def stream(self, *, instructions, input, tools, allow_tools, user_id=None):
        if self.error:
            raise self.error
        self.inputs.append(list(input))
        yield TextDelta(self.reply)
        yield LLMResponse(output=[], function_calls=[], text=self.reply)


@pytest.fixture
def make_client(monkeypatch):
    # app.db builds its engine from settings at import time; CI has no .env.
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@localhost:1/test")
    monkeypatch.setenv("API_TOKEN", TOKEN)
    get_settings.cache_clear()
    agent_api = importlib.import_module("app.api.agent")
    from app.db import get_session

    db = FakeDB()

    def build(llm=None, **settings_overrides):
        settings = Settings(
            database_url="postgresql+asyncpg://u:p@localhost:1/test",
            api_token=TOKEN,
            **settings_overrides,
        )
        app = FastAPI()
        app.include_router(agent_api.router)
        store = SessionStore(max_sessions=10, max_turns=5)
        limiter = UsageLimiter(
            daily_limit=settings.agent_daily_limit,
            ip_hourly_limit=settings.agent_ip_hourly_limit,
            session_max_turns=settings.agent_session_max_turns,
        )

        async def fake_session():
            yield db

        @contextlib.asynccontextmanager
        async def open_session():
            yield db

        app.dependency_overrides |= {
            get_settings: lambda: settings,
            get_session: fake_session,
            agent_api.get_session_factory: lambda: open_session,
            agent_api.get_llm: lambda: llm,
            agent_api.get_session_store: lambda: store,
            agent_api.get_limiter: lambda: limiter,
        }
        return TestClient(app)

    build.db = db
    yield build
    get_settings.cache_clear()


def test_requires_the_api_token(make_client):
    client = make_client(ScriptedLLM())
    assert client.post("/agent/chat", json={"message": "hi"}).status_code == 401


def test_answers_and_returns_a_session_id(make_client):
    client = make_client(ScriptedLLM("Hello!"))
    response = client.post("/agent/chat", json={"message": " hi "}, headers=AUTH)
    assert response.status_code == 200
    body = response.json()
    assert body["reply"] == "Hello!"
    assert body["toolCalls"] == []
    assert len(body["sessionId"]) == 32
    # Every question runs in a read-only transaction.
    assert make_client.db.statements == ["SET TRANSACTION READ ONLY"]


def test_same_session_remembers_previous_turns(make_client):
    llm = ScriptedLLM("Answer.")
    client = make_client(llm)
    first = client.post("/agent/chat", json={"message": "one"}, headers=AUTH).json()
    client.post(
        "/agent/chat",
        json={"message": "two", "sessionId": first["sessionId"]},
        headers=AUTH,
    )
    second_input = llm.inputs[1]
    assert second_input[:3] == [
        {"role": "user", "content": "one"},
        {"role": "assistant", "content": "Answer."},
        {"role": "user", "content": "two"},
    ]


def test_not_configured_is_503(make_client):
    client = make_client(llm=None)
    response = client.post("/agent/chat", json={"message": "hi"}, headers=AUTH)
    assert response.status_code == 503
    assert "not configured" in response.json()["error"]


@pytest.mark.parametrize(
    ("message", "fragment"), [("   ", "required"), ("x" * 11, "too long")]
)
def test_rejects_empty_or_long_messages(make_client, message, fragment):
    client = make_client(ScriptedLLM(), agent_max_input_chars=10)
    response = client.post("/agent/chat", json={"message": message}, headers=AUTH)
    assert response.status_code == 400
    assert fragment in response.json()["error"]


def test_model_failure_is_502_without_details(make_client):
    client = make_client(ScriptedLLM(error=LLMError("RateLimitError: quota")))
    response = client.post("/agent/chat", json={"message": "hi"}, headers=AUTH)
    assert response.status_code == 502
    assert "quota" not in response.json()["error"]


def test_slow_model_is_504(make_client):
    class SlowLLM(ScriptedLLM):
        async def stream(self, **kwargs):
            import asyncio

            await asyncio.sleep(1)
            yield LLMResponse(output=[], function_calls=[], text="late")

    client = make_client(SlowLLM(), agent_timeout_s=0.05)
    response = client.post("/agent/chat", json={"message": "hi"}, headers=AUTH)
    assert response.status_code == 504


def test_agent_enabled_needs_a_non_blank_key():
    base = {"database_url": "x", "api_token": "x"}
    assert not Settings(**base, openai_api_key=None).agent_enabled
    assert not Settings(**base, openai_api_key="  ").agent_enabled
    assert Settings(**base, openai_api_key="sk-test").agent_enabled


# ---------------------------------------------------------------- usage limits


def ask(client, message="hi", ip=None, session_id=None):
    headers = {**AUTH, **({"X-Client-IP": ip} if ip else {})}
    return client.post(
        "/agent/chat",
        json={"message": message, "sessionId": session_id},
        headers=headers,
    )


def test_ip_limit_uses_the_forwarded_client_ip(make_client):
    client = make_client(ScriptedLLM(), agent_ip_hourly_limit=2)
    assert ask(client, ip="203.0.113.7").status_code == 200
    assert ask(client, ip="203.0.113.7").status_code == 200
    blocked = ask(client, ip="203.0.113.7")
    assert blocked.status_code == 429
    body = blocked.json()
    assert body["scope"] == "ip"
    assert 3500 < body["retryAfterS"] <= 3600
    assert blocked.headers["Retry-After"] == str(body["retryAfterS"])
    # Another visitor is unaffected.
    assert ask(client, ip="198.51.100.1").status_code == 200


def test_ipv6_addresses_in_one_slash_64_share_a_limit(make_client):
    client = make_client(ScriptedLLM(), agent_ip_hourly_limit=1)
    assert ask(client, ip="2001:db8:1:2::1").status_code == 200
    assert ask(client, ip="2001:db8:1:2::ffff").status_code == 429
    assert ask(client, ip="2001:db8:1:3::1").status_code == 200


def test_without_forwarded_ip_falls_back_to_the_peer(make_client):
    client = make_client(ScriptedLLM(), agent_ip_hourly_limit=1)
    assert ask(client).status_code == 200
    assert ask(client, ip="not-an-ip").status_code == 429  # same peer, bad header


def test_daily_limit_covers_everyone(make_client):
    client = make_client(ScriptedLLM(), agent_daily_limit=2)
    assert ask(client, ip="203.0.113.1").status_code == 200
    assert ask(client, ip="203.0.113.2").status_code == 200
    blocked = ask(client, ip="203.0.113.3")
    assert blocked.status_code == 429
    assert blocked.json()["scope"] == "daily"
    assert "tomorrow" in blocked.json()["error"]


def test_session_limit_asks_for_a_new_chat(make_client):
    client = make_client(ScriptedLLM(), agent_session_max_turns=2)
    sid = ask(client).json()["sessionId"]
    assert ask(client, session_id=sid).status_code == 200
    blocked = ask(client, session_id=sid)
    assert blocked.status_code == 429
    assert blocked.json()["scope"] == "session"
    assert "Retry-After" not in blocked.headers
    assert ask(client).status_code == 200  # a new session is fine


def test_rejected_requests_never_reach_the_model(make_client):
    llm = ScriptedLLM()
    client = make_client(llm, agent_daily_limit=1)
    ask(client)
    ask(client)
    assert len(llm.inputs) == 1


def test_invalid_messages_do_not_use_the_allowance(make_client):
    client = make_client(ScriptedLLM(), agent_daily_limit=1)
    assert ask(client, message="   ").status_code == 400
    assert ask(client).status_code == 200


# ---------------------------------------------------------------- streaming


def stream(client, message="hi", session_id=None, ip=None):
    """POST /agent/chat/stream; returns (status, [(event, data), ...])."""
    headers = {**AUTH, **({"X-Client-IP": ip} if ip else {})}
    response = client.post(
        "/agent/chat/stream",
        json={"message": message, "sessionId": session_id},
        headers=headers,
    )
    if not response.headers["content-type"].startswith("text/event-stream"):
        return response.status_code, response.json()
    events = []
    for block in response.text.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in block.splitlines())
        events.append((lines["event"], json.loads(lines["data"])))
    return response.status_code, events


def test_stream_sends_start_deltas_and_done(make_client):
    client = make_client(ScriptedLLM("Hello!"))
    status, events = stream(client)
    assert status == 200
    assert [name for name, _ in events] == ["start", "delta", "done"]
    session_id = events[0][1]["sessionId"]
    assert events[1][1] == {"text": "Hello!"}
    assert events[2][1] == {"reply": "Hello!", "sessionId": session_id, "toolCalls": []}
    assert make_client.db.statements == ["SET TRANSACTION READ ONLY"]


def test_stream_remembers_the_session(make_client):
    llm = ScriptedLLM("Answer.")
    client = make_client(llm)
    _, events = stream(client, "one")
    session_id = events[0][1]["sessionId"]
    stream(client, "two", session_id=session_id)
    assert llm.inputs[1][:3] == [
        {"role": "user", "content": "one"},
        {"role": "assistant", "content": "Answer."},
        {"role": "user", "content": "two"},
    ]


def test_stream_turns_requests_away_before_streaming(make_client):
    client = make_client(ScriptedLLM(), agent_daily_limit=1)
    assert stream(client)[0] == 200
    status, body = stream(client)
    assert status == 429
    assert body["scope"] == "daily"
    assert stream(client, message="  ")[0] == 400
    assert stream(make_client(llm=None))[0] == 503


def test_stream_model_failure_is_an_error_event_and_not_saved(make_client):
    llm = ScriptedLLM(error=LLMError("RateLimitError: quota"))
    client = make_client(llm)
    status, events = stream(client, session_id="s1")
    assert status == 200  # already streaming when the model fails
    assert [name for name, _ in events] == ["start", "error"]
    assert "quota" not in events[1][1]["error"]
    llm.error = None
    stream(client, "again", session_id="s1")
    assert llm.inputs[0][0] == {"role": "user", "content": "again"}  # no history


def test_stream_timeout_is_an_error_event(make_client):
    class SlowLLM(ScriptedLLM):
        async def stream(self, **kwargs):
            import asyncio

            await asyncio.sleep(1)
            yield LLMResponse(output=[], function_calls=[], text="late")

    client = make_client(SlowLLM(), agent_timeout_s=0.05)
    status, events = stream(client)
    assert status == 200
    assert events[-1][0] == "error"
    assert "too long" in events[-1][1]["error"]
