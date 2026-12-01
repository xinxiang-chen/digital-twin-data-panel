"""UsageLimiter and client_key, with a fake clock."""

from datetime import UTC, datetime, timedelta

import pytest

from app.agent.limits import UsageLimiter, client_key

# 2026-11-30 23:30 in the building (PST, UTC-8)
START = datetime(2026, 12, 1, 7, 30, tzinfo=UTC)


class Clock:
    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


def limiter(clock, daily=100, ip=100, session=100):
    return UsageLimiter(
        daily_limit=daily, ip_hourly_limit=ip, session_max_turns=session, now=clock
    )


@pytest.mark.parametrize(
    ("ip", "key"),
    [
        ("203.0.113.7", "203.0.113.7"),
        (" 203.0.113.7 ", "203.0.113.7"),
        ("2001:db8:1:2:aaaa::1", "2001:db8:1:2::/64"),
        ("::ffff:203.0.113.7", "203.0.113.7"),  # IPv4-mapped IPv6
        ("not-an-ip", None),
        ("", None),
        (None, None),
    ],
)
def test_client_key(ip, key):
    assert client_key(ip) == key


def test_ip_window_rolls():
    clock = Clock(START)
    lim = limiter(clock, ip=2)
    assert lim.acquire("a", 0) is None
    clock.now += timedelta(minutes=30)
    assert lim.acquire("a", 0) is None
    blocked = lim.acquire("a", 0)
    assert blocked.scope == "ip"
    assert blocked.retry_after_s == 30 * 60  # until the first one is an hour old
    clock.now += timedelta(minutes=30)  # the first question leaves the window
    assert lim.acquire("a", 0) is None


def test_unknown_client_skips_the_ip_limit_but_not_the_daily_one():
    lim = limiter(Clock(START), daily=2, ip=1)
    assert lim.acquire(None, 0) is None
    assert lim.acquire(None, 0) is None
    assert lim.acquire(None, 0).scope == "daily"


def test_daily_limit_resets_at_building_midnight():
    clock = Clock(START)
    lim = limiter(clock, daily=1)
    assert lim.acquire("a", 0) is None
    blocked = lim.acquire("b", 0)
    assert blocked.scope == "daily"
    assert blocked.retry_after_s == 30 * 60  # 23:30 -> midnight building time
    clock.now += timedelta(minutes=31)
    assert lim.acquire("b", 0) is None
    assert lim.used_today == 1


def test_blocked_questions_are_not_counted():
    lim = limiter(Clock(START), daily=2, ip=1)
    assert lim.acquire("a", 0) is None
    assert lim.acquire("a", 0).scope == "ip"  # not counted towards the day
    assert lim.acquire("b", 0) is None
    assert lim.used_today == 2


def test_session_limit_comes_first_and_has_no_retry():
    lim = limiter(Clock(START), session=3)
    assert lim.acquire("a", 2) is None
    blocked = lim.acquire("a", 3)
    assert blocked.scope == "session"
    assert blocked.retry_after_s is None


def test_zero_turns_a_limit_off():
    lim = limiter(Clock(START), daily=0, ip=0, session=0)
    for _ in range(50):
        assert lim.acquire("a", 999) is None


def test_idle_clients_are_pruned(monkeypatch):
    from app.agent import limits

    monkeypatch.setattr(limits, "_PRUNE_AT", 3)
    clock = Clock(START)
    lim = limiter(clock)
    for key in "abcd":
        lim.acquire(key, 0)
    assert len(lim._by_client) == 4  # nobody idle yet
    clock.now += timedelta(hours=2)
    lim.acquire("e", 0)
    assert list(lim._by_client) == ["e"]
