"""Conversation history per chat session, in memory.

Only the text of each turn is kept (the question and the final answer), not the
tool calls and their results: a week of readings would otherwise ride along in
every later request. If a follow-up needs the numbers again, the model calls the
tool again.

In memory means one process and a restart forgets everything, which is fine for
a demo; several processes would need a shared store (e.g. Postgres).
"""

from collections import OrderedDict
from typing import Any

Message = dict[str, Any]


class SessionStore:
    def __init__(self, *, max_sessions: int, max_turns: int) -> None:
        self._max_sessions = max_sessions
        self._max_messages = 2 * max_turns  # one user + one assistant message per turn
        self._sessions: OrderedDict[str, list[Message]] = OrderedDict()

    def history(self, session_id: str) -> list[Message]:
        """A copy of the session's messages, oldest first ([] for a new session)."""
        messages = self._sessions.get(session_id)
        if messages is None:
            return []
        self._sessions.move_to_end(session_id)
        return list(messages)

    def append(self, session_id: str, question: str, answer: str) -> None:
        messages = self._sessions.setdefault(session_id, [])
        messages += [
            {"role": "user", "content": question},
            {"role": "assistant", "content": answer},
        ]
        del messages[: -self._max_messages]
        self._sessions.move_to_end(session_id)
        while len(self._sessions) > self._max_sessions:
            self._sessions.popitem(last=False)  # least recently used

    def __len__(self) -> int:
        return len(self._sessions)
