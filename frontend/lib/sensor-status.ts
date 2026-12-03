import type { LatestDataRow } from "@/types/iot";

// The same rules as the backend agent's get_latest_readings
// (backend/app/agent/tools.py), so the page and the agent agree.

export type SensorStatus = "ok" | "offline" | "stale" | "bad_quality" | "no_data";

// The simulator writes every 10 minutes; three missed samples is "stale".
export const STALE_AFTER_MS = 30 * 60 * 1000;

export const STATUS_LABEL: Record<SensorStatus, string> = {
  ok: "OK",
  offline: "Offline",
  stale: "Stale",
  bad_quality: "Bad quality",
  no_data: "No data"
};

export const STATUS_HINT: Record<SensorStatus, string> = {
  ok: "Reporting, good quality",
  offline: "The latest sample has no value",
  stale: "No sample for over 30 minutes",
  bad_quality: "The latest sample is flagged bad",
  no_data: "Never reported"
};

// Problems first, worst first.
export const STATUS_ORDER: SensorStatus[] = ["offline", "stale", "bad_quality", "no_data", "ok"];

export function sensorStatus(row: LatestDataRow, now: number = Date.now()): SensorStatus {
  const ts = row.timestamp ? Date.parse(row.timestamp) : Number.NaN;
  if (!Number.isFinite(ts)) return "no_data";
  const queriedAt = row.queriedAt ? Date.parse(row.queriedAt) : Number.NaN;
  if ((Number.isFinite(queriedAt) ? queriedAt : now) - ts > STALE_AFTER_MS) return "stale";
  const v = row.latestValue;
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return "offline";
  // Only a quality the source reports counts against a sensor (mock data has none).
  if (row.quality && !row.quality.startsWith("QUALITY_GOOD")) return "bad_quality";
  return "ok";
}
