"use client";

import { useMemo, useState } from "react";
import type { IoTRawPoint, IoTRollupPoint } from "@/types/iot";
import {
  ChartHeading,
  SeriesChart,
  toNumber,
  useSeriesStats,
  type HoverPoint,
  type SeriesPoint
} from "@/components/charts/series-chart";

// The dashboard's chart: raw readings, or roll-up buckets (average line plus
// each bucket's min and max).
export function SensorLineChart({
  mode,
  points,
  sensorName,
  unit,
  range
}: {
  mode: "raw" | "rollup";
  points: IoTRawPoint[] | IoTRollupPoint[];
  sensorName: string;
  unit?: string;
  range?: { start: number; end: number };
}) {
  const [hover, setHover] = useState<HoverPoint | null>(null);

  const series = useMemo<SeriesPoint[]>(() => {
    const parsed: SeriesPoint[] =
      mode === "raw"
        ? (points as IoTRawPoint[]).map((p) => ({ ts: Date.parse(p.timestamp), value: toNumber(p.value) }))
        : (points as IoTRollupPoint[]).map((p) => ({
            ts: Date.parse(p.startTime),
            value: toNumber(p.avg),
            min: toNumber(p.min),
            max: toNumber(p.max)
          }));
    return parsed.filter((p) => Number.isFinite(p.ts));
  }, [mode, points]);
  const stats = useSeriesStats(series);

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-2">
      <ChartHeading title={sensorName} unit={unit} range={range} stats={stats} hover={hover} />
      <div className="min-h-0 flex-1">
        <SeriesChart points={series} stats={stats} name={sensorName} unit={unit} onHover={setHover} />
      </div>
    </div>
  );
}
