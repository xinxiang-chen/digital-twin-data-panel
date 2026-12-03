"use client";

// A small sensor-history chart card for one agent answer, with an "expand"
// button that opens the same chart large in a modal.

import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Maximize2, X } from "lucide-react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceDot,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { apiGetSensorData, apiGetSensors } from "@/lib/client/iot-api";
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

const PT_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

export function fmtPacificTime(ms: number) {
  const parts = PT_FMT.formatToParts(new Date(ms));
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = parts.find((p) => p.type === "day")?.value ?? "";
  const hour = parts.find((p) => p.type === "hour")?.value ?? "";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "";
  return `${month} ${day}, ${hour}:${minute}`;
}

function fmtNumber(n: number | null, digits = 3) {
  if (n == null || !Number.isFinite(n)) return "—";
  return String(Number(n.toFixed(digits)));
}

function toNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

// Plot what the agent looked at, through the same API as the dashboard.
// Long ranges use roll-ups so the chart stays at a few hundred points.
async function fetchHistoryForChart(req: HistoryRequest): Promise<{ points: HistoryPoint[]; meta: SensorMeta }> {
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

  const points: HistoryPoint[] =
    data.mode === "raw"
      ? data.points.map((p) => ({ value: toNumber(p.value), timestamp: p.timestamp }))
      : data.points.map((p) => ({ value: toNumber(p.avg), timestamp: p.startTime }));
  const description = sensors?.sensors.find((s) => s.name === req.sensor)?.attributes?.description?.text;
  return {
    points,
    meta: {
      deviceName: req.device,
      sensorName: req.sensor,
      sensorDescription: description,
      unit: inferUnitFromDescription(description)
    }
  };
}

type Series = Array<{ ts: number; value: number | null; avg: number | null }>;

type Stats = {
  count: number;
  min: { ts: number; value: number } | null;
  max: { ts: number; value: number } | null;
  avg: number | null;
};

function useSeries(points: HistoryPoint[]): { series: Series; stats: Stats } {
  return useMemo(() => {
    const parsed = points
      .map((p) => ({ ts: Date.parse(p.timestamp), value: p.value }))
      .filter((p) => Number.isFinite(p.ts));
    let count = 0;
    let sum = 0;
    let min: Stats["min"] = null;
    let max: Stats["max"] = null;
    for (const p of parsed) {
      const v = p.value;
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      count += 1;
      sum += v;
      if (!min || v < min.value) min = { ts: p.ts, value: v };
      if (!max || v > max.value) max = { ts: p.ts, value: v };
    }
    const avg = count > 0 ? sum / count : null;
    return { series: parsed.map((p) => ({ ...p, avg })), stats: { count, min, max, avg } };
  }, [points]);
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

  if (source.kind === "points") return <ChartBody points={source.points} meta={source.meta} />;
  if (query.isPending) {
    return (
      <ChartFrame title={request?.sensor}>
        <div className="h-48 animate-pulse rounded bg-zinc-100 sm:h-56" />
      </ChartFrame>
    );
  }
  if (query.isError) {
    return (
      <ChartFrame title={request?.sensor}>
        <p className="py-6 text-center text-xs text-zinc-500">Couldn&apos;t load the chart.</p>
      </ChartFrame>
    );
  }
  return <ChartBody points={query.data.points} meta={query.data.meta} />;
}

function ChartFrame({
  title,
  unit,
  detail,
  onExpand,
  children
}: {
  title?: string;
  unit?: string;
  detail?: React.ReactNode;
  onExpand?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-2 rounded-md border border-zinc-200 bg-white">
      <div className="flex items-start justify-between gap-2 border-b border-zinc-200 px-3 py-1.5">
        <div className="min-w-0 text-xs text-zinc-600">
          <span className="font-semibold text-zinc-900">{title ?? "History"}</span>
          {unit ? ` (${unit})` : ""}
          {detail}
        </div>
        {onExpand ? (
          <button
            type="button"
            onClick={onExpand}
            className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
            title="Expand chart"
            aria-label="Expand chart"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
      <div className="p-2">{children}</div>
    </div>
  );
}

function ChartBody({ points, meta }: { points: HistoryPoint[]; meta: SensorMeta | null }) {
  const { series, stats } = useSeries(points);
  const [hover, setHover] = useState<{ ts: number; value: number | null } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const open = () => {
    setExpanded(true);
    dialogRef.current?.showModal();
  };
  const close = () => dialogRef.current?.close();

  const title = meta?.sensorName;
  const unit = meta?.unit;
  const summary =
    stats.count > 0 ? (
      <span className="ml-1.5">
        · min {fmtNumber(stats.min?.value ?? null)} · avg {fmtNumber(stats.avg)} · max{" "}
        {fmtNumber(stats.max?.value ?? null)}
      </span>
    ) : null;

  if (series.length === 0) {
    return (
      <ChartFrame title={title} unit={unit}>
        <p className="py-6 text-center text-xs text-zinc-500">No readings in this range.</p>
      </ChartFrame>
    );
  }

  return (
    <>
      <ChartFrame
        title={title}
        unit={unit}
        onExpand={open}
        detail={
          <>
            {summary}
            <span className="ml-1.5 block sm:inline">
              {hover ? (
                <>
                  · {fmtPacificTime(hover.ts)}:{" "}
                  <span className="font-medium text-zinc-900">{fmtNumber(hover.value)}</span>
                </>
              ) : null}
            </span>
          </>
        }
      >
        <div className="h-48 sm:h-56">
          <Chart series={series} stats={stats} meta={meta} compact onHover={setHover} />
        </div>
      </ChartFrame>

      <dialog
        ref={dialogRef}
        onClose={() => setExpanded(false)}
        // A click on the backdrop lands on the <dialog> itself: close.
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
        className="m-auto w-[min(1100px,94vw)] rounded-lg border border-zinc-200 bg-white p-0 shadow-xl backdrop:bg-zinc-900/40"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-2">
          <div className="min-w-0 text-sm text-zinc-600">
            <span className="font-semibold text-zinc-900">{title ?? "History"}</span>
            {unit ? ` (${unit})` : ""}
            {meta?.deviceName ? <span className="ml-1.5">· {meta.deviceName}</span> : null}
            {summary}
          </div>
          <button
            type="button"
            onClick={close}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="h-[min(560px,70vh)] p-3">
          {/* Only mount while open: ResponsiveContainer can't measure a closed dialog. */}
          {expanded ? <Chart series={series} stats={stats} meta={meta} /> : null}
        </div>
      </dialog>
    </>
  );
}

function Chart({
  series,
  stats,
  meta,
  compact = false,
  onHover
}: {
  series: Series;
  stats: Stats;
  meta: SensorMeta | null;
  compact?: boolean;
  onHover?: (point: { ts: number; value: number | null } | null) => void;
}) {
  const fontSize = compact ? 11 : 13;
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart
        data={series}
        margin={{ top: 8, right: 12, left: 0, bottom: 4 }}
        onMouseMove={(e: any) => {
          const payload = e?.activePayload?.[0]?.payload;
          if (payload && typeof payload.ts === "number") onHover?.({ ts: payload.ts, value: payload.value ?? null });
        }}
        onMouseLeave={() => onHover?.(null)}
      >
        <CartesianGrid strokeDasharray="3 3" stroke="#e4e4e7" />
        <XAxis
          dataKey="ts"
          type="number"
          domain={["dataMin", "dataMax"]}
          scale="time"
          tickCount={compact ? 4 : 6}
          interval="preserveStartEnd"
          minTickGap={24}
          tick={{ fontSize }}
          tickFormatter={(v) => fmtPacificTime(Number(v))}
        />
        <YAxis width={compact ? 44 : 54} tick={{ fontSize }} domain={["auto", "auto"]} />
        <Tooltip
          wrapperStyle={{ pointerEvents: "none" }}
          contentStyle={{ fontSize }}
          cursor={{ stroke: "#a1a1aa", strokeDasharray: "3 3" }}
          labelFormatter={(label) => fmtPacificTime(Number(label))}
          formatter={(value: any, name: any) => [fmtNumber(toNumber(value)), name]}
        />
        {stats.avg != null ? (
          <Line
            type="monotone"
            dataKey="avg"
            name="Average"
            stroke="#2563eb"
            strokeWidth={1.25}
            strokeDasharray="4 4"
            dot={false}
            activeDot={false}
            isAnimationActive={false}
          />
        ) : null}
        <Line
          type="monotone"
          dataKey="value"
          name={meta?.unit ? `${meta.sensorName ?? "Value"} (${meta.unit})` : (meta?.sensorName ?? "Value")}
          stroke="#18181b"
          strokeWidth={compact ? 1.5 : 2}
          dot={false}
          activeDot={{ r: compact ? 3 : 4 }}
          isAnimationActive={false}
        />
        {stats.max ? (
          <ReferenceDot x={stats.max.ts} y={stats.max.value} r={compact ? 4 : 5} fill="#ef4444" stroke="#ef4444" />
        ) : null}
        {stats.min ? (
          <ReferenceDot x={stats.min.ts} y={stats.min.value} r={compact ? 4 : 5} fill="#22c55e" stroke="#22c55e" />
        ) : null}
      </LineChart>
    </ResponsiveContainer>
  );
}
