"""Conversation history per chat session, in memory.

Only the text of each turn is kept (the question and the final answer), not the
tool calls and their results: a week of readings would otherwise ride along in
every later request. If a follow-up needs the numbers again, the model calls the
tool again.

In memory means one process and a restart forgets everything, which is fine for
a demo; several processes would need a shared store (e.g. Postgres).
"""

from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

Message = dict[str, Any]


@dataclass
class _Session:
    messages: list[Message] = field(default_factory=list)
    turns: int = 0  # every question answered, including ones trimmed from messages


class SessionStore:
    def __init__(self, *, max_sessions: int, max_turns: int) -> None:
        self._max_sessions = max_sessions
        self._max_messages = 2 * max_turns  # one user + one assistant message per turn
        self._sessions: OrderedDict[str, _Session] = OrderedDict()

    def history(self, session_id: str) -> list[Message]:
        """A copy of the session's messages, oldest first ([] for a new session)."""
        session = self._sessions.get(session_id)
        if session is None:
            return []
        self._sessions.move_to_end(session_id)
        return list(session.messages)

    def turns(self, session_id: str) -> int:
        """How many questions this session has had answered (0 if unknown)."""
        session = self._sessions.get(session_id)
        return session.turns if session else 0

    def append(self, session_id: str, question: str, answer: str) -> None:
        session = self._sessions.setdefault(session_id, _Session())
        session.messages += [
            {"role": "user", "content": question},
            {"role": "assistant", "content": answer},
        ]
        del session.messages[: -self._max_messages]
        session.turns += 1
        self._sessions.move_to_end(session_id)
        while len(self._sessions) > self._max_sessions:
            self._sessions.popitem(last=False)  # least recently used

    def __len__(self) -> int:
        return len(self._sessions)
