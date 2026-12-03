"use client";

// Opened from a Latest Data row: that sensor's recent history in a modal,
// with quick 24h / 7d / 30d ranges.

import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { apiGetSensorData } from "@/lib/client/iot-api";
import { cn, toUtcIsoZ } from "@/lib/utils";
import { SensorLineChart } from "@/components/charts/sensor-line-chart";
import { toNumber } from "@/components/charts/series-chart";
import { StatusBadge } from "@/components/latest/status-badge";
import type { LatestRow } from "@/components/latest/latest-data-table";

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGES = [
  { days: 1, label: "24h" },
  { days: 7, label: "7d" },
  { days: 30, label: "30d" }
];

function unitFromDescription(desc: string | null): string | undefined {
  if (!desc) return undefined;
  const parts = desc
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}

// Mount it to open it; it calls onClose when dismissed (Escape, backdrop, ×).
export function SensorChartDialog({ row, onClose }: { row: LatestRow; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  // The window ends when it was picked, so it doesn't creep while open.
  const [range, setRange] = useState(() => ({ days: 1, end: Date.now() }));

  // No close() on cleanup: it fires "close", and onClose would unmount the
  // dialog right after Strict Mode's re-run of this effect. Unmounting takes
  // the <dialog> out of the DOM anyway.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const start = range.end - range.days * DAY_MS;
  // Same rule as the agent's charts: hourly roll-ups beyond 3 days.
  const rollup = range.days > 3;
  const query = useQuery({
    queryKey: ["latest-sensor-chart", row.device, row.sensor, range],
    queryFn: () =>
      apiGetSensorData({
        deviceId: row.device,
        sensorId: row.sensor,
        startDate: toUtcIsoZ(new Date(start)),
        endDate: toUtcIsoZ(new Date(range.end)),
        rollup,
        interval: "1h"
      }),
    placeholderData: keepPreviousData
  });
  const data = query.data;
  // An offline sensor still logs samples, but with no value: say so instead of
  // drawing an empty chart.
  const hasValues = data
    ? data.mode === "raw"
      ? data.points.some((p) => Number.isFinite(toNumber(p.value)))
      : data.points.some((p) => Number.isFinite(toNumber(p.avg)))
    : false;

  const rangeSwitch = (
    <div className="grid grid-cols-3 gap-1 rounded-md bg-zinc-100 p-1" role="group" aria-label="Range">
      {RANGES.map((r) => (
        <button
          key={r.days}
          type="button"
          aria-pressed={range.days === r.days}
          onClick={() => setRange({ days: r.days, end: Date.now() })}
          className={cn(
            "h-7 rounded px-2.5 text-xs",
            range.days === r.days ? "bg-white font-medium text-zinc-900 shadow-sm" : "text-zinc-600 hover:text-zinc-900"
          )}
        >
          {r.label}
        </button>
      ))}
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      // A click on the backdrop lands on the <dialog> itself: close.
      onClick={(e) => {
        if (e.target === e.currentTarget) dialogRef.current?.close();
      }}
      className="m-auto w-[min(1000px,94vw)] rounded-lg border border-zinc-200 bg-white p-0 shadow-xl backdrop:bg-zinc-900/40"
      aria-label={`${row.sensor} history`}
    >
      <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-zinc-900">{row.sensor}</span>
            <StatusBadge status={row.status} />
          </div>
          {row.description ? <div className="mt-0.5 truncate text-xs text-zinc-500">{row.description}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* Phones: below the title instead, so the name isn't cut short. */}
          <div className="hidden sm:block">{rangeSwitch}</div>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="px-4 pt-3 sm:hidden">{rangeSwitch}</div>

      <div className="h-[min(480px,65vh)] p-4">
        {query.isError && !data ? (
          <p className="py-16 text-center text-sm text-zinc-500">Couldn&apos;t load the history.</p>
        ) : !data ? (
          <div className="h-full animate-pulse rounded-md bg-zinc-100" aria-label="Loading" />
        ) : data.points.length === 0 ? (
          <p className="py-16 text-center text-sm text-zinc-500">No readings in this range.</p>
        ) : !hasValues ? (
          <p className="py-16 text-center text-sm text-zinc-500">
            No values in this range: the sensor reports, but without a value (offline).
          </p>
        ) : (
          // Dimmed while another range loads.
          <div className={cn("h-full transition-opacity", query.isPlaceholderData && "opacity-50")}>
            <SensorLineChart
              mode={data.mode}
              points={data.points}
              sensorName={row.sensor}
              unit={unitFromDescription(row.description)}
              range={{ start, end: range.end }}
            />
          </div>
        )}
      </div>
    </dialog>
  );
}
