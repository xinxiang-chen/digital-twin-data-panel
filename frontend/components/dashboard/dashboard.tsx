"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronDown, RotateCw } from "lucide-react";
import { apiGetDevices, apiGetSensorData, apiGetSensors } from "@/lib/client/iot-api";
import { buildingZoneName, fmtBuildingTime, fromBuildingInputValue, toBuildingInputValue } from "@/lib/building-time";
import { cn, toUtcIsoZ } from "@/lib/utils";
import { DataTable } from "@/components/charts/data-table";
import { SensorLineChart } from "@/components/charts/sensor-line-chart";
import { DateRangePicker } from "@/components/filters/date-range-picker";
import { DevicePicker } from "@/components/filters/device-picker";
import { RollupControls } from "@/components/filters/rollup-controls";
import { SensorPicker } from "@/components/filters/sensor-picker";
import { SiteHeader } from "@/components/site-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const DAY_MS = 24 * 60 * 60 * 1000;
// Typing a date fires a change per edited field; wait for a pause.
const RANGE_DEBOUNCE_MS = 400;

function inferUnitFromDescription(desc?: string) {
  if (!desc) return undefined;
  const parts = desc
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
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
  const selectedSensor = sensors.find((s) => s.name === selectedSensorId);
  const sensorUnit = inferUnitFromDescription(selectedSensor?.attributes?.description?.text);

  // The inputs hold building time ("YYYY-MM-DDTHH:mm"), whatever the visitor's zone.
  const [startInput, setStartInput] = useState(() => toBuildingInputValue(Date.now() - DAY_MS));
  const [endInput, setEndInput] = useState(() => toBuildingInputValue(Date.now()));
  const zone = buildingZoneName();
  // This page is prerendered at build time, so the server's "now" is stale:
  // show the times only once hydrated (false on the server and while hydrating).
  const hydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  const [rollupEnabled, setRollupEnabled] = useState(false);
  const [rollupInterval, setRollupInterval] = useState("1h");
  const [activeView, setActiveView] = useState<"chart" | "table">("chart");
  // Phones: the filters fold into one line so the chart is on screen.
  const [filtersOpen, setFiltersOpen] = useState(false);

  const debouncedStart = useDebounced(startInput, RANGE_DEBOUNCE_MS);
  const debouncedEnd = useDebounced(endInput, RANGE_DEBOUNCE_MS);
  const startMs = fromBuildingInputValue(debouncedStart);
  const endMs = fromBuildingInputValue(debouncedEnd);
  const rangeError =
    Number.isNaN(startMs) || Number.isNaN(endMs)
      ? "Pick a start and an end."
      : startMs >= endMs
        ? "The start must be before the end."
        : null;

  // Query whatever the filters say, as soon as they change.
  const params =
    selectedDeviceId && selectedSensorId && !rangeError
      ? {
          deviceId: selectedDeviceId,
          sensorId: selectedSensorId,
          startDate: toUtcIsoZ(new Date(startMs)),
          endDate: toUtcIsoZ(new Date(endMs)),
          rollup: rollupEnabled,
          interval: rollupInterval
        }
      : null;

  const dataQuery = useQuery({
    queryKey: ["sensor-data", params],
    queryFn: () => apiGetSensorData(params!),
    enabled: params !== null,
    // Keep the last chart up while the next one loads, instead of a blank.
    placeholderData: keepPreviousData
  });
  const data = dataQuery.data;
  const showingOld = dataQuery.isPlaceholderData;

  const quickRange = (days: number) => {
    const now = Date.now();
    setEndInput(toBuildingInputValue(now));
    setStartInput(toBuildingInputValue(now - days * DAY_MS));
  };

  const summary = useMemo(() => {
    if (!selectedSensorId || !hydrated) return "Loading…";
    const s = fromBuildingInputValue(startInput);
    const e = fromBuildingInputValue(endInput);
    const when = Number.isFinite(s) && Number.isFinite(e) ? `${fmtBuildingTime(s)} → ${fmtBuildingTime(e)}` : "";
    return [selectedSensorId, when].filter(Boolean).join(" · ");
  }, [endInput, hydrated, selectedSensorId, startInput]);

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-50 md:h-dvh">
      <SiteHeader current="dashboard" />

      <main className="mx-auto grid w-full max-w-screen-2xl grid-cols-1 items-stretch gap-3 px-3 py-3 md:min-h-0 md:flex-1 md:grid-cols-[320px_1fr] md:py-2 lg:px-4">
        <Card className="flex min-h-0 flex-col">
          <CardHeader className="p-0">
            {/* Phones: a button that folds the filters; md+: just the title. */}
            <button
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left md:pointer-events-none"
              onClick={() => setFiltersOpen((v) => !v)}
              aria-expanded={filtersOpen}
            >
              <div className="min-w-0">
                <CardTitle>Filters</CardTitle>
                <div className="mt-0.5 truncate text-xs text-zinc-500 md:hidden">{summary}</div>
              </div>
              <ChevronDown
                className={cn("h-4 w-4 shrink-0 text-zinc-500 transition-transform md:hidden", filtersOpen && "rotate-180")}
              />
            </button>
          </CardHeader>
          <CardContent className={cn("min-h-0 flex-1 flex-col gap-3 md:flex md:overflow-hidden", filtersOpen ? "flex" : "hidden")}>
            <div className="min-h-0 flex-1 space-y-4 md:overflow-y-auto">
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
                start={hydrated ? startInput : ""}
                end={hydrated ? endInput : ""}
                onChangeStart={setStartInput}
                onChangeEnd={setEndInput}
                onQuickRangeDays={quickRange}
                zone={zone}
              />

              <RollupControls
                enabled={rollupEnabled}
                interval={rollupInterval}
                onChangeEnabled={setRollupEnabled}
                onChangeInterval={setRollupInterval}
                suggestedInterval={data?.suggestedInterval}
              />
            </div>
          </CardContent>
        </Card>

        <Card className="flex h-[480px] min-h-0 flex-col md:h-full">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <CardTitle>Results</CardTitle>
              <button
                type="button"
                onClick={() => dataQuery.refetch()}
                disabled={!params || dataQuery.isFetching}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50"
                title="Refresh"
                aria-label="Refresh"
              >
                <RotateCw className={cn("h-3.5 w-3.5", dataQuery.isFetching && "animate-spin")} />
              </button>
            </div>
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
            {rangeError ? (
              <Notice>{rangeError}</Notice>
            ) : dataQuery.isError && !data ? (
              <Notice tone="error">Failed to load sensor data.</Notice>
            ) : !data ? (
              <div className="min-h-0 flex-1 animate-pulse rounded-md bg-zinc-100" aria-label="Loading" />
            ) : (
              <>
                {data.suggestedInterval && !rollupEnabled ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    <span>That&apos;s a lot of points for this range; a roll-up draws faster.</span>
                    <button
                      type="button"
                      className="rounded border border-amber-300 bg-white px-2 py-0.5 font-medium hover:bg-amber-100"
                      onClick={() => {
                        setRollupInterval(data.suggestedInterval!);
                        setRollupEnabled(true);
                      }}
                    >
                      Use {data.suggestedInterval} roll-up
                    </button>
                  </div>
                ) : null}

                {/* Dimmed while the chart for new filters loads. */}
                <div className={cn("min-h-0 flex-1 transition-opacity", showingOld && "opacity-50")}>
                  {activeView === "chart" ? (
                    <SensorLineChart
                      mode={data.mode}
                      points={data.points}
                      sensorName={params?.sensorId ?? selectedSensorId}
                      unit={sensorUnit}
                      range={params ? { start: startMs, end: endMs } : undefined}
                    />
                  ) : (
                    <DataTable mode={data.mode} points={data.points} />
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}

function Notice({ children, tone = "info" }: { children: React.ReactNode; tone?: "info" | "error" }) {
  return (
    <div
      className={cn(
        "rounded-md border p-6 text-sm",
        tone === "error" ? "border-red-200 bg-red-50 text-red-700" : "border-zinc-200 bg-white text-zinc-600"
      )}
    >
      {children}
    </div>
  );
}
