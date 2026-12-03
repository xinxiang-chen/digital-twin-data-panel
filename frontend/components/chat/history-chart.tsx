"use client";

// A small sensor-history chart card for one agent answer, with an "expand"
// button that opens the same chart large in a modal. The chart itself is the
// shared one in components/charts/series-chart.tsx.

import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Maximize2, X } from "lucide-react";
import { apiGetSensorData, apiGetSensors } from "@/lib/client/iot-api";
import {
  ChartHeading,
  SeriesChart,
  toNumber,
  useSeriesStats,
  type HoverPoint,
  type SeriesPoint
} from "@/components/charts/series-chart";
import type { AgentToolCall } from "@/types/agent";

export type HistoryPoint = {
  value: number | null;
  timestamp: string;
};

export type SensorMeta = {
  deviceName?: string;
  sensorName?: string;
  sensorDescription?: string;
  unit?: string;
};

// What the backend agent asked get_sensor_history for.
export type HistoryRequest = { device: string; sensor: string; start: string; end: string };

// A chart to draw under an answer: either a range to fetch (backend agent) or
// points the agent already returned (n8n agent).
export type ChartSource =
  | { kind: "request"; request: HistoryRequest }
  | { kind: "points"; points: HistoryPoint[]; meta: SensorMeta | null };

type Range = { start: number; end: number };

const MAX_CHARTS = 3;

function asHistoryRequest(call: AgentToolCall): HistoryRequest | null {
  if (call.name !== "get_sensor_history" || call.running || call.error) return null;
  if (typeof call.arguments !== "object") return null;
  const { device, sensor, start, end } = call.arguments as Record<string, unknown>;
  if ([device, sensor, start, end].every((v) => typeof v === "string")) {
    return { device, sensor, start, end } as HistoryRequest;
  }
  return null;
}

// One chart per distinct history the agent read (finished calls only), so a
// comparison of two sensors gets two charts.
export function chartsForToolCalls(calls: AgentToolCall[] | undefined): ChartSource[] {
  const seen = new Set<string>();
  const charts: ChartSource[] = [];
  for (const call of calls ?? []) {
    const request = asHistoryRequest(call);
    if (!request) continue;
    const key = JSON.stringify(request);
    if (seen.has(key)) continue;
    seen.add(key);
    charts.push({ kind: "request", request });
  }
  return charts.slice(0, MAX_CHARTS);
}

export function inferUnitFromDescription(desc?: string): string | undefined {
  if (!desc) return undefined;
  const parts = desc
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}

// Plot what the agent looked at, through the same API as the dashboard.
// Long ranges use roll-ups so the chart stays at a few hundred points.
async function fetchHistoryForChart(req: HistoryRequest): Promise<{ points: SeriesPoint[]; meta: SensorMeta }> {
  const spanDays = (Date.parse(req.end) - Date.parse(req.start)) / 86_400_000;
  const rollup = spanDays > 3;
  const interval = spanDays <= 31 ? "1h" : spanDays <= 120 ? "6h" : "24h";
  const [data, sensors] = await Promise.all([
    apiGetSensorData({
      deviceId: req.device,
      sensorId: req.sensor,
      startDate: req.start,
      endDate: req.end,
      rollup,
      interval
    }),
    apiGetSensors(req.device).catch(() => null)
  ]);

  // Averages only: a min/max band is too busy at this size.
  const points: SeriesPoint[] =
    data.mode === "raw"
      ? data.points.map((p) => ({ ts: Date.parse(p.timestamp), value: toNumber(p.value) }))
      : data.points.map((p) => ({ ts: Date.parse(p.startTime), value: toNumber(p.avg) }));
  const description = sensors?.sensors.find((s) => s.name === req.sensor)?.attributes?.description?.text;
  return {
    points: points.filter((p) => Number.isFinite(p.ts)),
    meta: {
      deviceName: req.device,
      sensorName: req.sensor,
      sensorDescription: description,
      unit: inferUnitFromDescription(description)
    }
  };
}

function requestRange(req: HistoryRequest): Range | undefined {
  const start = Date.parse(req.start);
  const end = Date.parse(req.end);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : undefined;
}

// The card under an answer. Fetches its own data for a backend-agent request.
export function HistoryChartCard({ source }: { source: ChartSource }) {
  const request = source.kind === "request" ? source.request : null;
  const query = useQuery({
    queryKey: ["agent-history-chart", request],
    queryFn: () => fetchHistoryForChart(request!),
    enabled: request !== null,
    // The agent's range is fixed, so the data for it doesn't go stale.
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1
  });
  const n8nPoints = useMemo<SeriesPoint[]>(
    () =>
      source.kind === "points"
        ? source.points.map((p) => ({ ts: Date.parse(p.timestamp), value: p.value })).filter((p) => Number.isFinite(p.ts))
        : [],
    [source]
  );

  if (source.kind === "points") {
    const range = n8nPoints.length ? { start: n8nPoints[0].ts, end: n8nPoints[n8nPoints.length - 1].ts } : undefined;
    return <ChartCard points={n8nPoints} meta={source.meta} range={range} />;
  }
  const range = requestRange(source.request);
  if (query.isPending) {
    return (
      <Frame>
        <ChartHeading title={source.request.sensor} range={range} />
        <div className="mt-2 h-48 animate-pulse rounded bg-zinc-100 sm:h-56" />
      </Frame>
    );
  }
  if (query.isError) {
    return (
      <Frame>
        <ChartHeading title={source.request.sensor} range={range} />
        <p className="py-6 text-center text-xs text-zinc-500">Couldn&apos;t load the chart.</p>
      </Frame>
    );
  }
  return <ChartCard points={query.data.points} meta={query.data.meta} range={range} />;
}

function Frame({ children }: { children: React.ReactNode }) {
  return <div className="mt-2 rounded-md border border-zinc-200 bg-white px-3 py-2">{children}</div>;
}

function ChartCard({ points, meta, range }: { points: SeriesPoint[]; meta: SensorMeta | null; range?: Range }) {
  const stats = useSeriesStats(points);
  const [hover, setHover] = useState<HoverPoint | null>(null);
  const [expanded, setExpanded] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const open = () => {
    setExpanded(true);
    dialogRef.current?.showModal();
  };
  const close = () => dialogRef.current?.close();

  const title = meta?.sensorName;
  const unit = meta?.unit;

  if (points.length === 0) {
    return (
      <Frame>
        <ChartHeading title={title} unit={unit} range={range} />
        <p className="py-6 text-center text-xs text-zinc-500">No readings in this range.</p>
      </Frame>
    );
  }

  return (
    <>
      <Frame>
        <ChartHeading
          title={title}
          unit={unit}
          range={range}
          stats={stats}
          hover={hover}
          actions={
            <button
              type="button"
              onClick={open}
              className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
              title="Expand chart"
              aria-label="Expand chart"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          }
        />
        <div className="mt-2 h-48 sm:h-56">
          <SeriesChart points={points} stats={stats} name={title} unit={unit} compact onHover={setHover} />
        </div>
      </Frame>

      <dialog
        ref={dialogRef}
        onClose={() => setExpanded(false)}
        // A click on the backdrop lands on the <dialog> itself: close.
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
        className="m-auto w-[min(1100px,94vw)] rounded-lg border border-zinc-200 bg-white p-0 shadow-xl backdrop:bg-zinc-900/40"
      >
        <div className="border-b border-zinc-200 px-4 py-2">
          <ChartHeading
            title={title}
            unit={unit}
            range={range}
            stats={stats}
            hover={hover}
            actions={
              <button
                type="button"
                onClick={close}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            }
          />
        </div>
        <div className="h-[min(560px,70vh)] p-3">
          {/* Only mount while open: ResponsiveContainer can't measure a closed dialog. */}
          {expanded ? <SeriesChart points={points} stats={stats} name={title} unit={unit} onHover={setHover} /> : null}
        </div>
      </dialog>
    </>
  );
}
