"use client";

import { toNumberish } from "@/lib/sensor-logic";
import type { IoTRawPoint, IoTRollupPoint } from "@/types/iot";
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
import { useMemo, useState } from "react";

type RawDatum = { ts: number; value: number | null; iso: string };
type RollupDatum = { ts: number; avg: number | null; min?: number | null; max?: number | null; iso: string };

const PT_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

function fmtPacificTime(ms: number) {
  const parts = PT_FMT.formatToParts(new Date(ms));
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = parts.find((p) => p.type === "day")?.value ?? "";
  const hour = parts.find((p) => p.type === "hour")?.value ?? "";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "";
  return `${month} ${day}, ${hour}:${minute}`;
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
function niceYAxis(
  mode: "raw" | "rollup",
  data: Array<RawDatum | RollupDatum>,
  count = 5
): { domain: [number, number]; ticks: number[] } | undefined {
  const values: number[] = [];
  if (mode === "raw") {
    for (const d of data as RawDatum[]) {
      if (typeof d.value === "number" && Number.isFinite(d.value)) values.push(d.value);
    }
  } else {
    for (const d of data as RollupDatum[]) {
      for (const v of [d.avg, d.min, d.max]) {
        if (typeof v === "number" && Number.isFinite(v)) values.push(v);
      }
    }
  }
  if (values.length === 0) return undefined;

  let min = values.reduce((a, b) => Math.min(a, b));
  let max = values.reduce((a, b) => Math.max(a, b));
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

function fmtNumber(n: number | null, digits = 3) {
  if (n == null || !Number.isFinite(n)) return "—";
  return String(Number(n.toFixed(digits)));
}

function formatTick(v: unknown) {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  if (abs >= 1000) return String(Math.round(n));
  if (abs >= 100) return String(Number(n.toFixed(1)));
  if (abs >= 1) return String(Number(n.toFixed(2)));
  return String(Number(n.toFixed(4)));
}

export function SensorLineChart({
  mode,
  points,
  sensorName,
  unit
}: {
  mode: "raw" | "rollup";
  points: IoTRawPoint[] | IoTRollupPoint[];
  sensorName: string;
  unit?: string;
}) {
  const [hover, setHover] = useState<{ ts: number; value: number | null } | null>(null);

  const data =
    mode === "raw"
      ? (points as IoTRawPoint[])
          .map<RawDatum>((p) => {
            const ts = Date.parse(p.timestamp);
            return { ts, iso: p.timestamp, value: toNumberish(p.value) };
          })
          .filter((d) => Number.isFinite(d.ts))
      : (points as IoTRollupPoint[])
          .map<RollupDatum>((p) => {
            const ts = Date.parse(p.startTime);
            return {
              ts,
              iso: p.startTime,
              avg: toNumberish((p as any).avg ?? (p as any).mean ?? (p as any).value),
              min: toNumberish((p as any).min),
              max: toNumberish((p as any).max)
            };
          })
          .filter((d) => Number.isFinite(d.ts));

  const primarySeries = useMemo(() => {
    if (mode === "raw") {
      return (data as RawDatum[]).map((d) => ({ ts: d.ts, value: d.value }));
    }
    return (data as RollupDatum[]).map((d) => ({ ts: d.ts, value: d.avg ?? null }));
  }, [data, mode]);

  const stats = useMemo(() => {
    let count = 0;
    let sum = 0;
    let min: { ts: number; value: number } | null = null;
    let max: { ts: number; value: number } | null = null;

    for (const p of primarySeries) {
      const v = p.value;
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      count += 1;
      sum += v;
      if (!min || v < min.value) min = { ts: p.ts, value: v };
      if (!max || v > max.value) max = { ts: p.ts, value: v };
    }

    return { count, min, max, avg: count > 0 ? sum / count : null };
  }, [primarySeries]);

  const chartData = useMemo(() => {
    if (stats.avg == null) return data as any[];
    return (data as any[]).map((d) => ({ ...d, overallAvg: stats.avg }));
  }, [data, stats.avg]);

  const yAxis = niceYAxis(mode, data as any);

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2 text-xs text-zinc-600">
        <span className="text-sm font-semibold text-zinc-900">
          {sensorName}
          {unit ? <span className="font-normal text-zinc-600"> ({unit})</span> : null}
        </span>
        {stats.count > 0 ? (
          <span>
            min {fmtNumber(stats.min?.value ?? null)} · avg {fmtNumber(stats.avg)} · max {fmtNumber(stats.max?.value ?? null)}
          </span>
        ) : null}
        {hover ? (
          <span>
            · {fmtPacificTime(hover.ts)}: <span className="font-medium text-zinc-900">{fmtNumber(hover.value)}</span>
          </span>
        ) : null}
      </div>

      <div className="min-h-0 flex-1">
        <ResponsiveContainer>
        <LineChart
          data={chartData}
          margin={{ top: 10, right: 20, left: 0, bottom: 10 }}
          onMouseMove={(e: any) => {
            const payload = e?.activePayload?.[0]?.payload;
            if (payload && typeof payload.ts === "number") {
              const value = mode === "raw" ? payload.value ?? null : payload.avg ?? null;
              setHover({ ts: payload.ts, value });
            }
          }}
          onMouseLeave={() => setHover(null)}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="#e4e4e7" />
          <XAxis
            dataKey="ts"
            type="number"
            domain={["dataMin", "dataMax"]}
            scale="time"
            tickCount={6}
            interval="preserveStartEnd"
            minTickGap={24}
            tick={{ fontSize: 13 }}
            tickFormatter={(v) => fmtPacificTime(Number(v))}
          />
          <YAxis
            tickFormatter={formatTick}
            width={50}
            domain={yAxis?.domain ?? ["auto", "auto"]}
            ticks={yAxis?.ticks}
            tick={{ fontSize: 13 }}
          />
          <Tooltip
            wrapperStyle={{ fontSize: 13 }}
            formatter={(value: any, name: any) => [formatTick(value), String(name)]}
            labelFormatter={(label) => fmtPacificTime(Number(label))}
          />
          <Legend wrapperStyle={{ fontSize: 15 }} />
          {stats.avg != null ? (
            <Line
              type="monotone"
              dataKey="overallAvg"
              name="Average"
              stroke="#2563eb"
              strokeWidth={1.5}
              strokeDasharray="4 4"
              dot={false}
              isAnimationActive={false}
            />
          ) : null}
          {mode === "raw" ? (
            <Line
              type="monotone"
              dataKey="value"
              name={sensorName}
              stroke="#18181b"
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
              isAnimationActive={false}
            />
          ) : (
            <>
              <Line
                type="monotone"
                dataKey="avg"
                name={sensorName}
                stroke="#18181b"
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4 }}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="min"
                name="Min"
                stroke="#71717a"
                strokeWidth={1}
                dot={false}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="max"
                name="Max"
                stroke="#71717a"
                strokeWidth={1}
                dot={false}
                isAnimationActive={false}
              />
            </>
          )}
          {stats.max ? (
            <ReferenceDot x={stats.max.ts} y={stats.max.value} r={5} fill="#ef4444" stroke="#ef4444" />
          ) : null}
          {stats.min ? (
            <ReferenceDot x={stats.min.ts} y={stats.min.value} r={5} fill="#22c55e" stroke="#22c55e" />
          ) : null}
        </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

