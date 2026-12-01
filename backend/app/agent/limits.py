"""Usage limits for the chat agent, so a public demo can't run up the model bill.

The goal is not to make abuse impossible (anyone can change IP) but to cap the
worst case. Layers, checked in this order:

  session   questions per conversation: keeps the history short; not a security
            measure, since a new session id is free
  ip        questions per client per rolling hour: fairness, so one visitor (or
            one script) can't use up everyone's allowance
  daily     questions per day for the whole site: the real backstop. Together with
            the per-question caps (message length, max_output_tokens, tool rounds)
            it bounds the daily spend however many IPs someone uses.

Plus, outside this code: a monthly budget on the OpenAI project itself.

A question is only counted once it passes every check. Counters live in memory
(one process; a restart resets them, which is acceptable for a demo).
"""

import ipaddress
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from app.simulator.clock import BUILDING_TZ

WINDOW = timedelta(hours=1)
# Drop idle per-client entries once there are this many, to bound memory.
_PRUNE_AT = 10_000

Scope = Literal["session", "ip", "daily"]


@dataclass(frozen=True)
class LimitExceeded:
    scope: Scope
    message: str
    retry_after_s: int | None  # None: waiting won't help (start a new session)


def client_key(ip: str | None) -> str | None:
    """Rate-limit key for an address: IPv4 as is, IPv6 by its /64 prefix.

    One IPv6 subscriber usually gets a whole /64 and can use any address in it,
    so per-address limits would be trivial to dodge. Invalid input -> None.
    """
    if not ip:
        return None
    try:
        addr = ipaddress.ip_address(ip.strip())
    except ValueError:
        return None
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.ipv4_mapped:
            return str(addr.ipv4_mapped)
        return str(ipaddress.IPv6Network(f"{addr}/64", strict=False))
    return str(addr)


def _seconds_until_local_midnight(now: datetime) -> int:
    local = now.astimezone(BUILDING_TZ)
    tomorrow = datetime.combine(
        local.date() + timedelta(days=1), datetime.min.time(), tzinfo=BUILDING_TZ
    )
    return max(1, int((tomorrow - local).total_seconds()))


class UsageLimiter:
    def __init__(
        self,
        *,
        daily_limit: int,
        ip_hourly_limit: int,
        session_max_turns: int,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        """A limit of 0 turns that check off (handy for local development)."""
        self._daily_limit = daily_limit
        self._ip_limit = ip_hourly_limit
        self._session_limit = session_max_turns
        self._now = now
        self._day = None
        self._day_count = 0
        self._by_client: dict[str, deque[datetime]] = {}

    def acquire(self, client: str | None, session_turns: int) -> LimitExceeded | None:
        """Count one question, or say which limit it hits (and count nothing).

        No await inside, so concurrent requests on the event loop can't interleave
        between the check and the update.
        """
        now = self._now()

        if self._session_limit and session_turns >= self._session_limit:
            return LimitExceeded(
                "session",
                f"This conversation has reached {self._session_limit} questions. "
                "Start a new chat to continue.",
                None,
            )

        stamps = None
        if self._ip_limit and client is not None:
            stamps = self._by_client.setdefault(client, deque())
            while stamps and now - stamps[0] >= WINDOW:
                stamps.popleft()
            if len(stamps) >= self._ip_limit:
                wait = WINDOW - (now - stamps[0])
                return LimitExceeded(
                    "ip",
                    f"You've asked {self._ip_limit} questions in the last hour. "
                    "Please try again a bit later.",
                    max(1, int(wait.total_seconds())),
                )

        today = now.astimezone(BUILDING_TZ).date()
        if today != self._day:
            self._day, self._day_count = today, 0
        if self._daily_limit and self._day_count >= self._daily_limit:
            return LimitExceeded(
                "daily",
                "The demo has used up today's chat allowance. Please come back tomorrow.",
                _seconds_until_local_midnight(now),
            )

        self._day_count += 1
        if stamps is not None:
            stamps.append(now)
            if len(self._by_client) > _PRUNE_AT:
                self._prune(now)
        return None

    def _prune(self, now: datetime) -> None:
        idle = [k for k, s in self._by_client.items() if not s or now - s[-1] >= WINDOW]
        for key in idle:
            del self._by_client[key]

    @property
    def used_today(self) -> int:
        return self._day_count
