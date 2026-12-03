"use client";

// One sensor time series, drawn the same way everywhere: the dashboard's
// results and the charts inside the agent's answers. Times are building time.

import { useMemo } from "react";
import type { ReactNode } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceDot,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { fmtBuildingRange, fmtBuildingTime } from "@/lib/building-time";

// value: the reading (raw) or the bucket average (roll-up); min / max: the
// bucket's range, for roll-ups only.
export type SeriesPoint = { ts: number; value: number | null; min?: number | null; max?: number | null };

export type SeriesStats = {
  count: number;
  min: { ts: number; value: number } | null;
  max: { ts: number; value: number } | null;
  avg: number | null;
};

export type HoverPoint = { ts: number; value: number | null };

export function toNumber(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function fmtNumber(n: number | null, digits = 3) {
  if (n == null || !Number.isFinite(n)) return "—";
  return String(Number(n.toFixed(digits)));
}

function fmtTick(v: unknown) {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  if (abs >= 1000) return String(Math.round(n));
  if (abs >= 100) return String(Number(n.toFixed(1)));
  if (abs >= 1) return String(Number(n.toFixed(2)));
  return String(Number(n.toFixed(4)));
}

export function useSeriesStats(points: SeriesPoint[]): SeriesStats {
  return useMemo(() => {
    let count = 0;
    let sum = 0;
    let min: SeriesStats["min"] = null;
    let max: SeriesStats["max"] = null;
    for (const p of points) {
      const v = p.value;
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      count += 1;
      sum += v;
      if (!min || v < min.value) min = { ts: p.ts, value: v };
      if (!max || v > max.value) max = { ts: p.ts, value: v };
    }
    return { count, min, max, avg: count > 0 ? sum / count : null };
  }, [points]);
}

// Round step for about `count` ticks: 1, 2, 2.5 or 5 times a power of ten.
function niceStep(rough: number) {
  const exp = Math.floor(Math.log10(rough));
  const f = rough / 10 ** exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * 10 ** exp;
}

// A y axis with round ticks that covers the data. Readings that are never
// negative (fan speed, power, airflow) start at 0 rather than below it.
function niceYAxis(points: SeriesPoint[], count: number): { domain: [number, number]; ticks: number[] } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    for (const v of [p.value, p.min, p.max]) {
      if (typeof v === "number" && Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
  }
  if (!Number.isFinite(min)) return undefined;
  if (min === max) {
    const delta = min === 0 ? 1 : Math.abs(min) * 0.1;
    min -= delta;
    max += delta;
  }
  const step = niceStep((max - min) / (count - 1));
  let lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  if (min >= 0 && lo < 0) lo = 0;

  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
  return { domain: [ticks[0], ticks[ticks.length - 1]], ticks };
}

// The line above a chart: what it is, the time range, and its numbers.
export function ChartHeading({
  title,
  unit,
  range,
  stats,
  hover,
  actions
}: {
  title?: string;
  unit?: string;
  range?: { start: number; end: number };
  stats?: SeriesStats;
  hover?: HoverPoint | null;
  actions?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0 text-xs text-zinc-600">
        <div>
          <span className="font-semibold text-zinc-900">{title ?? "History"}</span>
          {unit ? ` (${unit})` : ""}
          {range ? <span className="ml-1.5 text-zinc-500">· {fmtBuildingRange(range.start, range.end)}</span> : null}
        </div>
        {stats && stats.count > 0 ? (
          <div className="tabular-nums">
            min {fmtNumber(stats.min?.value ?? null)} · avg {fmtNumber(stats.avg)} · max{" "}
            {fmtNumber(stats.max?.value ?? null)}
            {hover ? (
              <span className="ml-1.5">
                · {fmtBuildingTime(hover.ts)}: <span className="font-medium text-zinc-900">{fmtNumber(hover.value)}</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      {actions ? <div className="shrink-0">{actions}</div> : null}
    </div>
  );
}

export function SeriesChart({
  points,
  stats,
  name,
  unit,
  compact = false,
  onHover
}: {
  points: SeriesPoint[];
  stats: SeriesStats;
  name?: string;
  unit?: string;
  compact?: boolean;
  onHover?: (point: HoverPoint | null) => void;
}) {
  const fontSize = compact ? 11 : 12;
  const yAxis = useMemo(() => niceYAxis(points, compact ? 4 : 5), [points, compact]);
  const hasBand = useMemo(() => points.some((p) => p.min != null || p.max != null), [points]);
  const data = useMemo(() => points.map((p) => ({ ...p, avg: stats.avg })), [points, stats.avg]);
  const label = name ? (unit ? `${name} (${unit})` : name) : "Value";

  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart
        data={data}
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
          tickFormatter={(v) => fmtBuildingTime(Number(v))}
        />
        <YAxis
          width={compact ? 44 : 52}
          tick={{ fontSize }}
          tickFormatter={fmtTick}
          domain={yAxis?.domain ?? ["auto", "auto"]}
          ticks={yAxis?.ticks}
        />
        <Tooltip
          wrapperStyle={{ pointerEvents: "none" }}
          contentStyle={{ fontSize }}
          cursor={{ stroke: "#a1a1aa", strokeDasharray: "3 3" }}
          labelFormatter={(v) => fmtBuildingTime(Number(v))}
          formatter={(value: any, seriesName: any) => [fmtNumber(toNumber(value)), seriesName]}
        />
        {compact ? null : <Legend wrapperStyle={{ fontSize }} />}
        {hasBand ? (
          <>
            <Line type="monotone" dataKey="min" name="Min" stroke="#a1a1aa" strokeWidth={1} dot={false} isAnimationActive={false} />
            <Line type="monotone" dataKey="max" name="Max" stroke="#a1a1aa" strokeWidth={1} dot={false} isAnimationActive={false} />
          </>
        ) : null}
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
          name={label}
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
