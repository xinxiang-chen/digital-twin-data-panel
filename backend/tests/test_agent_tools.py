"""Chat agent tools: schemas, result shaping and error handling (no database needed).

The service layer is replaced with fakes, so these tests check what the model
would receive, not the SQL (the services are exercised by the API itself).
"""

import asyncio
import json
from datetime import UTC, datetime, timedelta

import pytest

from app.agent import tools
from app.errors import InvalidTimeRange, SensorNotFound
from app.schemas import Attributes, IoTDevice, IoTRawPoint, IoTRollupPoint, IoTSensor
from app.services import iot as services

GOOD = "QUALITY_GOOD+OK+LIMIT_OK"
BAD = "QUALITY_BAD"
NOW = datetime(2026, 11, 30, 20, 0, tzinfo=UTC)  # 12:00 in the building (PST)


def run(name, arguments):
    return asyncio.run(tools.execute_tool(None, name, arguments))


def sensor(name, value, *, age=timedelta(minutes=5), quality=GOOD, description=None):
    return IoTSensor(
        name=name,
        attributes=Attributes.of(description=description),
        latest_value=value,
        latest_timestamp=None if age is None else NOW - age,
        latest_quality=quality,
        latest_query_timestamp=NOW,
    )


# ---------------------------------------------------------------- definitions


def test_definitions_satisfy_strict_mode():
    """Strict mode rejects a schema unless every object is closed and fully required."""
    for definition in tools.tool_definitions():
        assert definition["type"] == "function"
        assert definition["strict"] is True
        params = definition["parameters"]
        assert params["type"] == "object"
        assert params["additionalProperties"] is False
        assert sorted(params["required"]) == sorted(params["properties"])
        json.dumps(definition)  # must be plain JSON


def test_tool_names_are_unique_and_described():
    names = [d["name"] for d in tools.tool_definitions()]
    assert names == list(tools.TOOLS)
    assert all(len(d["description"]) > 40 for d in tools.tool_definitions())


# ---------------------------------------------------------------- helpers


@pytest.mark.parametrize(
    ("span", "expected"),
    [
        (timedelta(hours=6), None),
        (timedelta(hours=33), None),  # 198 raw samples
        (timedelta(days=2), "1h"),
        (timedelta(days=7), "1h"),  # 168 buckets
        (timedelta(days=10), "2h"),
        (timedelta(days=30), "4h"),
        (timedelta(days=90), "12h"),
        (timedelta(days=300), "24h"),  # more than MAX_POINTS, but the coarsest there is
    ],
)
def test_choose_resolution(span, expected):
    assert tools.choose_resolution(span) == expected


def test_parse_time_accepts_offsets_and_z():
    assert tools.parse_time("2026-11-23T00:00:00Z", "start") == datetime(
        2026, 11, 23, tzinfo=UTC
    )
    parsed = tools.parse_time("2026-11-23T00:00:00-08:00", "start")
    assert parsed == datetime(2026, 11, 23, 8, tzinfo=UTC)


@pytest.mark.parametrize("value", ["2026-11-23T00:00:00", "last week", 42, None])
def test_parse_time_rejects_naive_or_garbage(value):
    with pytest.raises(tools.ToolInputError):
        tools.parse_time(value, "start")


# ---------------------------------------------------------------- get_sensor_history


@pytest.fixture
def raw_points(monkeypatch):
    calls = []
    points = [
        IoTRawPoint(value="55.0", quality=GOOD, timestamp=NOW - timedelta(minutes=30)),
        IoTRawPoint(value=None, quality=BAD, timestamp=NOW - timedelta(minutes=20)),
        IoTRawPoint(
            value="57.123", quality=GOOD, timestamp=NOW - timedelta(minutes=10)
        ),
        IoTRawPoint(value="56.0", quality=GOOD, timestamp=NOW),
    ]

    async def fake(session, device, sensor, start, end):
        calls.append((device, sensor, start, end))
        return points

    monkeypatch.setattr(services, "get_raw_points", fake)
    return calls


def test_short_range_returns_raw_samples_in_building_time(raw_points):
    result = run(
        "get_sensor_history",
        json.dumps(
            {
                "device": "DH_AHU1",
                "sensor": "DH_AHU1_SaTemp",
                "start": "2026-11-30T11:00:00-08:00",
                "end": "2026-11-30T12:00:00-08:00",
            }
        ),
    )
    assert raw_points == [("DH_AHU1", "DH_AHU1_SaTemp", NOW - timedelta(hours=1), NOW)]
    assert result["resolution"] == "raw 10min"
    assert result["columns"] == ["time", "value", "good"]
    assert result["rows"][0] == ["2026-11-30T11:30-08:00", 55.0, True]
    assert result["rows"][1] == ["2026-11-30T11:40-08:00", None, False]
    assert result["summary"] == {
        "samples": 4,
        "badOrMissingSamples": 1,
        "min": 55.0,
        "max": 57.12,
        "avg": 56.04,
        "first": 55.0,
        "last": 56.0,
    }


def test_long_range_uses_rollups_with_weighted_average(monkeypatch):
    seen = {}

    async def fake(session, device, sensor, interval, start, end):
        seen["interval"] = interval
        day = timedelta(hours=12)
        return [
            # avg of all 4 readings is (10*1 + 40*3) / 4 = 32.5, not (10 + 40) / 2
            IoTRollupPoint(
                start_time=NOW - 2 * day,
                end_time=NOW - day,
                min=10,
                max=10,
                avg=10,
                sum=10,
                count=1,
            ),
            IoTRollupPoint(
                start_time=NOW - day,
                end_time=NOW,
                min=35,
                max=45,
                avg=40,
                sum=120,
                count=3,
            ),
        ]

    monkeypatch.setattr(services, "get_rollup_points", fake)
    result = run(
        "get_sensor_history",
        {
            "device": "D",
            "sensor": "S",
            "start": "2026-09-01T00:00:00Z",
            "end": "2026-11-30T00:00:00Z",
        },
    )
    assert seen["interval"] == "12h"
    assert result["resolution"] == "12h"
    assert result["columns"] == ["bucketStart", "avg", "min", "max", "samples"]
    assert result["summary"] == {
        "samples": 4,
        "min": 10.0,
        "max": 45.0,
        "avg": 32.5,
        "first": 10.0,
        "last": 40.0,
    }


def test_empty_range_says_so(monkeypatch):
    async def fake(*args):
        return []

    monkeypatch.setattr(services, "get_raw_points", fake)
    result = run(
        "get_sensor_history",
        {
            "device": "D",
            "sensor": "S",
            "start": "2030-01-01T00:00:00Z",
            "end": "2030-01-01T06:00:00Z",
        },
    )
    assert result["rows"] == []
    assert result["summary"] == {"samples": 0, "badOrMissingSamples": 0}
    assert "No readings" in result["note"]


# ---------------------------------------------------------------- get_latest_readings


@pytest.fixture
def building(monkeypatch):
    devices = [
        IoTDevice(
            name="DH_AHU1",
            attributes=Attributes.of(display_name="Air Handling Unit 1"),
            sensors=[
                sensor(
                    "DH_AHU1_SaTemp", "55.2", description="Supply Air Temperature, °F"
                ),
                sensor("DH_AHU1_SaRh", None, quality=BAD),
            ],
        ),
        IoTDevice(
            name="DH_PV1",
            sensors=[
                sensor("DH_PV1_Power", "80.5", age=timedelta(hours=2)),
                sensor("DH_PV1_Irradiance", "600", quality="QUALITY_UNCERTAIN"),
                sensor("DH_PV1_Spare", None, age=None),
            ],
        ),
    ]

    async def fake_devices(session):
        return devices

    async def fake_device_sensors(session, name):
        return next(d.sensors for d in devices if d.name == name)

    monkeypatch.setattr(services, "list_devices", fake_devices)
    monkeypatch.setattr(services, "list_device_sensors", fake_device_sensors)


def test_latest_readings_classify_each_sensor(building):
    result = run("get_latest_readings", {"device": None, "only_problems": False})
    status = {r["sensor"]: r["status"] for r in result["sensors"]}
    assert status == {
        "DH_AHU1_SaTemp": "ok",
        "DH_AHU1_SaRh": "offline",
        "DH_PV1_Power": "stale",
        "DH_PV1_Irradiance": "bad_quality",
        "DH_PV1_Spare": "no_data",
    }
    assert result["statusCounts"] == {
        "ok": 1,
        "offline": 1,
        "stale": 1,
        "bad_quality": 1,
        "no_data": 1,
    }
    assert result["sensors"][0] == {
        "device": "DH_AHU1",
        "sensor": "DH_AHU1_SaTemp",
        "value": 55.2,
        "time": "2026-11-30T11:55-08:00",
        "status": "ok",
    }


def test_latest_readings_only_problems_for_one_device(building):
    result = run("get_latest_readings", {"device": "DH_AHU1", "only_problems": True})
    assert [r["sensor"] for r in result["sensors"]] == ["DH_AHU1_SaRh"]
    assert result["statusCounts"] == {"ok": 1, "offline": 1}  # counts cover all


def test_list_devices_gives_names_and_descriptions(building):
    result = run("list_devices", "{}")
    assert result["timezone"] == "America/Los_Angeles"
    ahu = result["devices"][0]
    assert ahu["device"] == "DH_AHU1"
    assert ahu["displayName"] == "Air Handling Unit 1"
    assert ahu["sensors"][0] == {
        "sensor": "DH_AHU1_SaTemp",
        "description": "Supply Air Temperature, °F",
    }
    assert "value" not in ahu["sensors"][0]  # history and latest have their own tools


# ---------------------------------------------------------------- errors go back to the model


def test_unknown_tool():
    assert "Unknown tool" in run("drop_tables", "{}")["error"]


@pytest.mark.parametrize("arguments", ["not json", "[1, 2]"])
def test_bad_arguments(arguments):
    assert "error" in run("list_devices", arguments)


def test_not_found_points_to_list_devices(monkeypatch):
    async def fake(*args):
        raise SensorNotFound("DH_AHU9/DH_AHU9_SaTemp")

    monkeypatch.setattr(services, "get_raw_points", fake)
    result = run(
        "get_sensor_history",
        {
            "device": "DH_AHU9",
            "sensor": "DH_AHU9_SaTemp",
            "start": "2026-11-30T00:00:00Z",
            "end": "2026-11-30T06:00:00Z",
        },
    )
    assert "DH_AHU9" in result["error"]
    assert "list_devices" in result["error"]


@pytest.mark.parametrize(
    ("start", "end", "message"),
    [
        ("2026-11-30T06:00:00Z", "2026-11-30T00:00:00Z", "earlier"),
        ("2026-11-30T00:00:00", "2026-11-30T06:00:00Z", "time zone"),
    ],
)
def test_invalid_ranges(start, end, message):
    result = run(
        "get_sensor_history", {"device": "D", "sensor": "S", "start": start, "end": end}
    )
    assert message in result["error"]


def test_service_validation_errors_are_returned(monkeypatch):
    async def fake(*args):
        raise InvalidTimeRange("Time range may not exceed 366 days")

    monkeypatch.setattr(services, "get_rollup_points", fake)
    result = run(
        "get_sensor_history",
        {
            "device": "D",
            "sensor": "S",
            "start": "2020-01-01T00:00:00Z",
            "end": "2026-01-01T00:00:00Z",
        },
    )
    assert result == {"error": "Time range may not exceed 366 days"}


def test_unexpected_failures_are_hidden_and_logged(monkeypatch, caplog):
    async def fake(session):
        raise RuntimeError("connection reset")

    monkeypatch.setattr(services, "list_devices", fake)
    result = run("list_devices", {})
    assert "connection reset" not in result["error"]
    assert "tool list_devices failed" in caplog.text
