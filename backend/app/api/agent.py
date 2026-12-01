"""POST /agent/chat: one question in, the agent's answer out.

Called by the frontend's /api/chat-agent route (server-side, with API_TOKEN),
never by browsers directly. Errors are {"error": "..."} with a status code the
frontend can show as is.
"""

import asyncio
import logging
import time
import uuid
from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from pydantic import Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.llm import LLM, LLMError, OpenAIResponsesLLM
from app.agent.loop import run_agent
from app.agent.sessions import SessionStore
from app.auth import verify_token
from app.config import Settings, get_settings
from app.db import get_session
from app.schemas import CamelModel

# Child of uvicorn.error so it shows in the server log (same as the simulator worker).
logger = logging.getLogger("uvicorn.error.agent")


class ChatRequest(CamelModel):
    message: str
    # Omit to start a new conversation; the response returns the id to reuse.
    session_id: str | None = Field(default=None, max_length=100)


class ToolCallOut(CamelModel):
    name: str
    arguments: dict | str
    error: str | None = None


class ChatResponse(CamelModel):
    reply: str
    session_id: str
    tool_calls: list[ToolCallOut]


class ErrorOut(CamelModel):
    error: str


@lru_cache
def get_llm() -> LLM | None:
    """The model client, or None when no OPENAI_API_KEY is configured."""
    settings = get_settings()
    if not settings.agent_enabled:
        return None
    assert settings.openai_api_key is not None
    return OpenAIResponsesLLM(
        api_key=settings.openai_api_key.get_secret_value().strip(),
        model=settings.agent_model,
        reasoning_effort=settings.agent_reasoning_effort,
        max_output_tokens=settings.agent_max_output_tokens,
        timeout_s=settings.agent_timeout_s,
    )


@lru_cache
def get_session_store() -> SessionStore:
    settings = get_settings()
    return SessionStore(
        max_sessions=settings.agent_max_sessions,
        max_turns=settings.agent_history_turns,
    )


router = APIRouter(
    prefix="/agent", tags=["agent"], dependencies=[Depends(verify_token)]
)


def _error(status_code: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"error": message})


@router.post(
    "/chat",
    response_model=ChatResponse,
    responses={
        400: {"model": ErrorOut},
        502: {"model": ErrorOut},
        503: {"model": ErrorOut},
        504: {"model": ErrorOut},
    },
)
async def chat(
    body: ChatRequest,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    llm: Annotated[LLM | None, Depends(get_llm)],
    store: Annotated[SessionStore, Depends(get_session_store)],
) -> ChatResponse | JSONResponse:
    if llm is None:
        return _error(503, "The chat agent is not configured on this server.")
    question = body.message.strip()
    if not question:
        return _error(400, "message is required")
    if len(question) > settings.agent_max_input_chars:
        return _error(
            400,
            f"Message too long ({len(question)} characters, "
            f"max {settings.agent_max_input_chars}).",
        )
    session_id = (body.session_id or "").strip() or uuid.uuid4().hex

    # Defence in depth: the tools only read, and now the database enforces it too.
    # (First statement of the transaction, which is what SET TRANSACTION needs.)
    await db.execute(text("SET TRANSACTION READ ONLY"))

    started = time.perf_counter()
    try:
        async with asyncio.timeout(settings.agent_timeout_s):
            result = await run_agent(
                llm,
                db,
                store.history(session_id),
                question,
                max_rounds=settings.agent_max_tool_rounds,
                user_id=session_id,
            )
    except TimeoutError:
        logger.warning("agent timed out after %.0fs", settings.agent_timeout_s)
        return _error(504, "The agent took too long to answer. Please try again.")
    except LLMError:
        logger.exception("agent model call failed")
        return _error(
            502, "The language model is unavailable right now. Please try again."
        )

    store.append(session_id, question, result.reply)
    logger.info(
        "agent answered: rounds=%d tools=%s tokens=%d/%d in %.1fs",
        result.rounds,
        ",".join(c.name for c in result.tool_calls) or "-",
        result.input_tokens,
        result.output_tokens,
        time.perf_counter() - started,
    )
    return ChatResponse(
        reply=result.reply,
        session_id=session_id,
        tool_calls=[
            ToolCallOut(name=c.name, arguments=c.arguments, error=c.error)
            for c in result.tool_calls
        ],
    )
