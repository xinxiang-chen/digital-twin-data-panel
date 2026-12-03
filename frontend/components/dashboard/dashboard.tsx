"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiGetDevices, apiGetSensorData, apiGetSensors } from "@/lib/client/iot-api";
import { toUtcIsoFromDatetimeLocal } from "@/lib/utils";
import { DataTable } from "@/components/charts/data-table";
import { SensorLineChart } from "@/components/charts/sensor-line-chart";
import { DateRangePicker } from "@/components/filters/date-range-picker";
import { DevicePicker } from "@/components/filters/device-picker";
import { RollupControls } from "@/components/filters/rollup-controls";
import { SensorPicker } from "@/components/filters/sensor-picker";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { SensorDataResponse } from "@/types/iot";
import { SiteHeader } from "@/components/site-header";

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function toDatetimeLocalValue(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function inferUnitFromDescription(desc?: string) {
  if (!desc) return undefined;
  const parts = desc
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

export function DashboardPage() {
  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: apiGetDevices
  });
  const devices = devicesQuery.data?.devices ?? [];

  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [sensorId, setSensorId] = useState<string | null>(null);

  const selectedDeviceId = deviceId ?? devices[0]?.name ?? "";

  const sensorsQuery = useQuery({
    queryKey: ["sensors", selectedDeviceId],
    queryFn: () => apiGetSensors(selectedDeviceId),
    enabled: Boolean(selectedDeviceId)
  });
  const sensors = sensorsQuery.data?.sensors ?? [];
  const selectedSensorId = sensorId ?? sensors[0]?.name ?? "";

  const now = useMemo(() => new Date(), []);
  const [startLocal, setStartLocal] = useState(() => toDatetimeLocalValue(new Date(now.getTime() - 24 * 60 * 60 * 1000)));
  const [endLocal, setEndLocal] = useState(() => toDatetimeLocalValue(now));

  const [rollupEnabled, setRollupEnabled] = useState(false);
  const [rollupInterval, setRollupInterval] = useState("1h");

  const [activeView, setActiveView] = useState<"chart" | "table">("chart");
  const [committed, setCommitted] = useState<{
    deviceId: string;
    sensorId: string;
    sensorName: string;
    sensorUnit?: string;
    startDate: string;
    endDate: string;
    rollup: boolean;
    interval: string;
  } | null>(null);

  const dataQuery = useQuery({
    queryKey: ["sensor-data", committed],
    queryFn: () => apiGetSensorData(committed!),
    enabled: Boolean(committed),
    staleTime: 0
  });
  const data = dataQuery.data as SensorDataResponse | undefined;

  const runQueryDisabled =
    !selectedDeviceId ||
    !selectedSensorId ||
    !startLocal ||
    !endLocal ||
    Number.isNaN(Date.parse(toUtcIsoFromDatetimeLocal(startLocal))) ||
    Number.isNaN(Date.parse(toUtcIsoFromDatetimeLocal(endLocal)));

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-zinc-50">
      <SiteHeader current="dashboard" />

      <main className="mx-auto grid w-full max-w-screen-2xl flex-1 min-h-0 grid-cols-1 items-stretch gap-3 px-2 py-2 sm:px-3 lg:px-4 md:grid-cols-[320px_1fr]">
        <Card className="flex min-h-0 flex-col">
          <CardHeader>
            <CardTitle>Filters</CardTitle>
          </CardHeader>
          <CardContent className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
              <DevicePicker
                devices={devices}
                value={selectedDeviceId}
                onChange={(v) => {
                  setDeviceId(v);
                  setSensorId(null);
                }}
                disabled={devicesQuery.isLoading}
              />

              <SensorPicker
                sensors={sensors}
                value={selectedSensorId}
                onChange={(v) => setSensorId(v)}
                disabled={!selectedDeviceId || sensorsQuery.isLoading}
              />

              <DateRangePicker
                start={startLocal}
                end={endLocal}
                onChangeStart={setStartLocal}
                onChangeEnd={setEndLocal}
                onQuickRangeDays={(days) => {
                  const d = new Date();
                  setEndLocal(toDatetimeLocalValue(d));
                  setStartLocal(toDatetimeLocalValue(new Date(d.getTime() - days * 24 * 60 * 60 * 1000)));
                }}
              />

              <RollupControls
                enabled={rollupEnabled}
                interval={rollupInterval}
                onChangeEnabled={setRollupEnabled}
                onChangeInterval={setRollupInterval}
                suggestedInterval={data?.suggestedInterval}
              />
            </div>

            <Button
              className="w-full shrink-0"
              onClick={() => {
                const startDate = toUtcIsoFromDatetimeLocal(startLocal);
                const endDate = toUtcIsoFromDatetimeLocal(endLocal);
                const selectedSensor = sensors.find((s) => s.name === selectedSensorId);
                const sensorUnit = inferUnitFromDescription(selectedSensor?.attributes?.description?.text);
                setCommitted({
                  deviceId: selectedDeviceId,
                  sensorId: selectedSensorId,
                  sensorName: selectedSensorId,
                  sensorUnit,
                  startDate,
                  endDate,
                  rollup: rollupEnabled,
                  interval: rollupInterval
                });
              }}
              disabled={runQueryDisabled}
            >
              Run query
            </Button>
          </CardContent>
        </Card>

        <div className="min-h-0">
          <Card className="flex min-h-0 h-full flex-col">
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle>Results</CardTitle>
              <div className="flex gap-2">
                <Button variant={activeView === "chart" ? "primary" : "secondary"} size="sm" onClick={() => setActiveView("chart")}>
                  Chart
                </Button>
                <Button variant={activeView === "table" ? "primary" : "secondary"} size="sm" onClick={() => setActiveView("table")}>
                  Table
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              <div className="min-h-0 flex-1 overflow-hidden">
                {!committed ? (
                  <div className="rounded-md border border-zinc-200 bg-white p-6 text-sm text-zinc-600">
                    Pick a device/sensor + date range, then click <span className="font-medium">Run query</span>.
                  </div>
                ) : dataQuery.isLoading ? (
                  <div className="rounded-md border border-zinc-200 bg-white p-6 text-sm text-zinc-600">Loading…</div>
                ) : dataQuery.isError ? (
                  <div className="rounded-md border border-red-200 bg-red-50 p-6 text-sm text-red-700">
                    Failed to load sensor data.
                  </div>
                ) : data ? (
                  <>
                    {data.suggestedInterval ? (
                      <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                        Suggestion: enable roll-up and try interval <span className="font-medium">{data.suggestedInterval}</span> for
                        large ranges.
                      </div>
                    ) : null}

                    {activeView === "chart" ? (
                      <div className="min-h-0 h-full">
                        <SensorLineChart
                          mode={data.mode}
                          points={data.points as any}
                          sensorName={committed.sensorName}
                          unit={committed.sensorUnit}
                        />
                      </div>
                    ) : (
                      <div className="min-h-0 h-full">
                        <DataTable mode={data.mode} points={data.points as any} />
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  );
}

