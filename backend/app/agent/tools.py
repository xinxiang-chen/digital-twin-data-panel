"""Tools the chat agent may call, and the code that runs them.

A tool has two halves:
  - a definition (name, description, JSON Schema) sent to the model, which only
    ever sees this and answers with "call <name> with <arguments>";
  - a handler that runs here, against the service layer, with a read-only query.

The model never touches the database: it can only pick one of these tools and
fill in arguments, which are validated before anything runs. Results are shaped
to stay small (at most ~200 points plus summary stats), because every token of a
tool result is sent back to the model and billed.

Handlers never raise for bad input (unknown sensor, bad time range): they return
{"error": "..."} so the model can read the message and retry with fixed arguments.
"""

import json
import logging
import math
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import InvalidInterval, InvalidTimeRange, NotFoundError
from app.schemas import IoTRawPoint, IoTRollupPoint, IoTSensor
from app.services import iot as services
from app.simulator.clock import BUILDING_TZ, SAMPLE_INTERVAL

# Child of uvicorn.error so it shows in the server log (same as the simulator worker).
logger = logging.getLogger("uvicorn.error.agent")

# get_sensor_history returns at most about this many points.
MAX_POINTS = 200
# Rollup steps the service accepts, finest first (see services.ALLOWED_ROLLUP_HOURS).
ROLLUP_HOURS = services.ALLOWED_ROLLUP_HOURS
# A sensor whose latest reading is older than this counts as not reporting.
STALE_AFTER = timedelta(minutes=30)

ToolResult = dict[str, Any]
Handler = Callable[[AsyncSession, Mapping[str, Any]], Awaitable[ToolResult]]


class ToolInputError(ValueError):
    """Arguments the model sent that we can't use; the message goes back to it."""


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    parameters: dict[str, Any]
    handler: Handler

    def definition(self) -> dict[str, Any]:
        """Function tool definition in the shape the OpenAI Responses API expects."""
        return {
            "type": "function",
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
            # Strict mode: the model's arguments always match the schema exactly.
            # Requires additionalProperties: false and every property in `required`
            # (optional values are expressed as nullable types instead).
            "strict": True,
        }


def _object_schema(properties: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


# ---------------------------------------------------------------- formatting


def _local(ts: datetime) -> str:
    """Timestamps go to the model in building time: "afternoon" means something."""
    return ts.astimezone(BUILDING_TZ).isoformat(timespec="minutes")


def _num(value: float | str | None) -> float | None:
    """Readings come back as numeric strings (API contract); the model gets numbers."""
    if value is None:
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    return round(number, 2)


def _is_good(quality: str | None) -> bool:
    return quality is not None and quality.startswith("QUALITY_GOOD")


def _description(sensor: IoTSensor) -> str | None:
    attrs = sensor.attributes
    return attrs.description.text if attrs and attrs.description else None


def parse_time(value: Any, field: str) -> datetime:
    """ISO 8601 with a time zone -> aware datetime; anything else is a ToolInputError."""
    if not isinstance(value, str):
        raise ToolInputError(f"{field} must be an ISO 8601 string")
    try:
        parsed = datetime.fromisoformat(value.strip())
    except ValueError:
        raise ToolInputError(
            f"{field} is not ISO 8601: {value!r} (e.g. 2026-11-23T00:00:00-08:00)"
        ) from None
    if parsed.tzinfo is None:
        raise ToolInputError(
            f"{field} needs a time zone offset, e.g. {value}-08:00 for building time"
        )
    return parsed


def choose_resolution(span: timedelta) -> str | None:
    """Finest resolution that keeps the result within MAX_POINTS.

    None means raw 10-minute samples; otherwise a rollup interval such as "6h".
    Beyond what 24h buckets cover in MAX_POINTS, 24h is used anyway (the service
    caps a rollup query at one year, so that is at most ~366 points).
    """
    if span / SAMPLE_INTERVAL <= MAX_POINTS:
        return None
    for hours in ROLLUP_HOURS:
        if span / timedelta(hours=hours) <= MAX_POINTS:
            return f"{hours}h"
    return f"{ROLLUP_HOURS[-1]}h"


def summarize_raw(points: list[IoTRawPoint]) -> ToolResult:
    values = [v for p in points if (v := _num(p.value)) is not None]
    bad = sum(1 for p in points if p.value is None or not _is_good(p.quality))
    summary: ToolResult = {"samples": len(points), "badOrMissingSamples": bad}
    if values:
        summary |= {
            "min": min(values),
            "max": max(values),
            "avg": round(sum(values) / len(values), 2),
            "first": values[0],
            "last": values[-1],
        }
    return summary


def summarize_rollups(points: list[IoTRollupPoint]) -> ToolResult:
    filled = [p for p in points if p.count]
    count = sum(p.count for p in filled)
    summary: ToolResult = {"samples": count}
    if filled:
        # Average of all readings, not of bucket averages: weight by bucket size.
        total = sum(p.sum for p in filled if p.sum is not None)
        summary |= {
            "min": _num(min(p.min for p in filled if p.min is not None)),
            "max": _num(max(p.max for p in filled if p.max is not None)),
            "avg": round(total / count, 2),
            "first": _num(filled[0].avg),
            "last": _num(filled[-1].avg),
        }
    return summary


# ---------------------------------------------------------------- handlers


async def list_devices(session: AsyncSession, args: Mapping[str, Any]) -> ToolResult:
    devices = await services.list_devices(session)
    return {
        "timezone": str(BUILDING_TZ),
        "devices": [
            {
                "device": d.name,
                "displayName": d.attributes.display_name.text
                if d.attributes and d.attributes.display_name
                else None,
                "sensors": [
                    {"sensor": s.name, "description": _description(s)}
                    for s in d.sensors or []
                ],
            }
            for d in devices
        ],
    }


def _sensor_status(sensor: IoTSensor) -> str:
    if sensor.latest_timestamp is None:
        return "no_data"
    queried_at = sensor.latest_query_timestamp or datetime.now(UTC)
    if queried_at - sensor.latest_timestamp > STALE_AFTER:
        return "stale"
    if sensor.latest_value is None:
        return "offline"
    if not _is_good(sensor.latest_quality):
        return "bad_quality"
    return "ok"


async def get_latest_readings(
    session: AsyncSession, args: Mapping[str, Any]
) -> ToolResult:
    device = args.get("device")
    only_problems = bool(args.get("only_problems"))
    if device:
        sensors = [
            (device, s) for s in await services.list_device_sensors(session, device)
        ]
    else:
        sensors = [
            (d.name, s)
            for d in await services.list_devices(session)
            for s in d.sensors or []
        ]

    rows = []
    counts: dict[str, int] = {}
    for device_name, s in sensors:
        status = _sensor_status(s)
        counts[status] = counts.get(status, 0) + 1
        if only_problems and status == "ok":
            continue
        rows.append(
            {
                "device": device_name,
                "sensor": s.name,
                "value": _num(s.latest_value),
                "time": _local(s.latest_timestamp) if s.latest_timestamp else None,
                "status": status,
            }
        )
    return {
        "statusMeaning": {
            "ok": "reporting, good quality",
            "offline": "latest sample has no value",
            "bad_quality": "latest sample flagged bad",
            "stale": f"no sample for over {int(STALE_AFTER.total_seconds() // 60)} min",
            "no_data": "never reported",
        },
        "statusCounts": counts,
        "sensors": rows,
    }


async def get_sensor_history(
    session: AsyncSession, args: Mapping[str, Any]
) -> ToolResult:
    device, sensor = args.get("device"), args.get("sensor")
    if not isinstance(device, str) or not isinstance(sensor, str):
        raise ToolInputError("device and sensor are required strings")
    start = parse_time(args.get("start"), "start")
    end = parse_time(args.get("end"), "end")
    if start >= end:
        raise ToolInputError("start must be earlier than end")

    resolution = choose_resolution(end - start)
    result: ToolResult = {
        "device": device,
        "sensor": sensor,
        "range": {"start": _local(start), "end": _local(end)},
        "resolution": "raw 10min" if resolution is None else resolution,
    }
    if resolution is None:
        raw = await services.get_raw_points(session, device, sensor, start, end)
        result["summary"] = summarize_raw(raw)
        result["columns"] = ["time", "value", "good"]
        result["rows"] = [
            [_local(p.timestamp), _num(p.value), _is_good(p.quality)] for p in raw
        ]
    else:
        buckets = await services.get_rollup_points(
            session, device, sensor, resolution, start, end
        )
        result["summary"] = summarize_rollups(buckets)
        result["columns"] = ["bucketStart", "avg", "min", "max", "samples"]
        result["rows"] = [
            [_local(b.start_time), _num(b.avg), _num(b.min), _num(b.max), b.count]
            for b in buckets
        ]
    if not result["rows"]:
        result["note"] = "No readings in this range."
    return result


# ---------------------------------------------------------------- registry

TOOLS: dict[str, Tool] = {
    t.name: t
    for t in (
        Tool(
            name="list_devices",
            description=(
                "List every device in the building with its sensors (exact names and "
                "descriptions, including units). Call this first to map what the user "
                "says, e.g. 'VAV F2-03 airflow', to exact device and sensor names."
            ),
            parameters=_object_schema({}),
            handler=list_devices,
        ),
        Tool(
            name="get_latest_readings",
            description=(
                "Latest reading of each sensor with a status: ok, offline, bad_quality, "
                "stale or no_data. Use for current values and for finding sensors that "
                "are offline or reporting bad data."
            ),
            parameters=_object_schema(
                {
                    "device": {
                        "type": ["string", "null"],
                        "description": "Exact device name, or null for all devices.",
                    },
                    "only_problems": {
                        "type": "boolean",
                        "description": "If true, return only sensors whose status is not ok.",
                    },
                }
            ),
            handler=get_latest_readings,
        ),
        Tool(
            name="get_sensor_history",
            description=(
                "Readings of one sensor over a time range, with summary stats. Short "
                "ranges return raw 10-minute samples; longer ranges return hourly to "
                "daily buckets (avg/min/max), never more than about 200 rows. Data "
                "covers roughly the last 90 days."
            ),
            parameters=_object_schema(
                {
                    "device": {"type": "string", "description": "Exact device name."},
                    "sensor": {"type": "string", "description": "Exact sensor name."},
                    "start": {
                        "type": "string",
                        "description": "Range start, ISO 8601 with offset, "
                        "e.g. 2026-11-23T00:00:00-08:00.",
                    },
                    "end": {
                        "type": "string",
                        "description": "Range end, ISO 8601 with offset.",
                    },
                }
            ),
            handler=get_sensor_history,
        ),
    )
}


def tool_definitions() -> list[dict[str, Any]]:
    return [t.definition() for t in TOOLS.values()]


async def execute_tool(
    session: AsyncSession, name: str, arguments: str | Mapping[str, Any]
) -> ToolResult:
    """Run the tool the model asked for. Bad input becomes {"error": ...}, not an exception.

    `arguments` is the JSON string from the model's function call (or an already
    parsed mapping). Errors the model can fix are returned to it; anything else is
    a bug in our code, logged and reported as a generic error.
    """
    tool = TOOLS.get(name)
    if tool is None:
        return {"error": f"Unknown tool {name!r}. Available: {', '.join(TOOLS)}"}
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            return {"error": "Arguments are not valid JSON."}
    if not isinstance(arguments, Mapping):
        return {"error": "Arguments must be a JSON object."}

    try:
        return await tool.handler(session, arguments)
    except NotFoundError as exc:
        return {
            "error": f"Not found: {exc}. Call list_devices for the exact device "
            "and sensor names (the sensor must belong to the device)."
        }
    except (ToolInputError, InvalidTimeRange, InvalidInterval) as exc:
        return {"error": str(exc)}
    except Exception:
        logger.exception("tool %s failed", name)
        return {
            "error": "The tool failed unexpectedly. Try again or ask something else."
        }
