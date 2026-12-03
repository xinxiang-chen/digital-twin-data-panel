// Every time on screen is the building's local time, whatever the visitor's own
// time zone: the dashboard inputs, the chart axes, the tables and the agent's
// answers all agree, and each place says which zone it is (PST / PDT).

export const BUILDING_TIME_ZONE = "America/Los_Angeles";

const PARTS_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: BUILDING_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

const SHORT_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: BUILDING_TIME_ZONE,
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

const ZONE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: BUILDING_TIME_ZONE,
  timeZoneName: "short"
});

type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function wallClock(ms: number): WallClock {
  const parts: Record<string, number> = {};
  for (const p of PARTS_FMT.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second
  };
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

// The building's UTC offset at an instant, in ms (e.g. -8 h in winter).
function offsetAt(ms: number): number {
  const w = wallClock(ms);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** "Dec 02, 17:10" in building time. */
export function fmtBuildingTime(ms: number): string {
  const parts = SHORT_FMT.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("month")} ${get("day")}, ${get("hour")}:${get("minute")}`;
}

/** "PST" or "PDT", for the given instant (defaults to now). */
export function buildingZoneName(ms: number = Date.now()): string {
  return ZONE_FMT.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? "PT";
}

/** "Dec 01, 17:10 → Dec 02, 17:10 PST" */
export function fmtBuildingRange(startMs: number, endMs: number): string {
  return `${fmtBuildingTime(startMs)} → ${fmtBuildingTime(endMs)} ${buildingZoneName(endMs)}`;
}

/** An instant as a <input type="datetime-local"> value, in building time. */
export function toBuildingInputValue(ms: number): string {
  const w = wallClock(ms);
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)}T${pad2(w.hour)}:${pad2(w.minute)}`;
}

/**
 * A datetime-local value ("YYYY-MM-DDTHH:mm") read as building time, as epoch
 * ms; NaN if it isn't one. Around a DST change the offset is checked twice.
 */
export function fromBuildingInputValue(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return Number.NaN;
  const [year, month, day, hour, minute] = m.slice(1).map(Number);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  let ms = asUtc - offsetAt(asUtc);
  ms = asUtc - offsetAt(ms);
  return ms;
}

const RELATIVE = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function fmtRelative(ms: number, now: number = Date.now()): string {
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return "just now";
  if (abs < 3600) return RELATIVE.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return RELATIVE.format(Math.round(seconds / 3600), "hour");
  return RELATIVE.format(Math.round(seconds / 86_400), "day");
}
