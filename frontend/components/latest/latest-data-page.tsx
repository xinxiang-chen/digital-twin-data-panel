"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiGetLatestData } from "@/lib/client/iot-api";
import { fmtBuildingTime, buildingZoneName } from "@/lib/building-time";
import { sensorStatus, STATUS_HINT, STATUS_LABEL, STATUS_ORDER, type SensorStatus } from "@/lib/sensor-status";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SiteHeader } from "@/components/site-header";
import { LatestDataTable, type LatestRow } from "@/components/latest/latest-data-table";
import { SensorChartDialog } from "@/components/latest/sensor-chart-dialog";
import { StatusDot } from "@/components/latest/status-badge";
import { Combobox } from "@/components/ui/combobox";
import { Label } from "@/components/ui/label";
import type { LatestDataRow } from "@/types/iot";

const EMPTY_ROWS: LatestDataRow[] = [];

type Show = "all" | "problems";

export function LatestDataPage() {
  const [device, setDevice] = useState("");
  const [sensor, setSensor] = useState("");
  const [show, setShow] = useState<Show>("all");
  // The row whose history chart is open, if any.
  const [selected, setSelected] = useState<LatestRow | null>(null);

  // The simulator writes a new sample every 10 min (worker tops up every 60s),
  // so poll once a minute while the tab is visible. Existing rows stay on
  // screen during a refetch; only the "Updated" label changes.
  const q = useQuery({
    queryKey: ["latest-data"],
    queryFn: apiGetLatestData,
    refetchInterval: 60_000,
    retry: false
  });
  // "5 minutes ago" is measured from when the data arrived, so it moves on with
  // each refetch.
  const loadedAt = q.dataUpdatedAt;

  const raw = q.data?.rows ?? EMPTY_ROWS;
  // Each sensor with its status; problems first (worst first), then by name.
  const rows = useMemo<LatestRow[]>(() => {
    const withStatus = raw.map((r) => ({ ...r, status: sensorStatus(r, loadedAt) }));
    return withStatus.sort(
      (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.sensor.localeCompare(b.sensor)
    );
  }, [raw, loadedAt]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(STATUS_ORDER.map((s) => [s, 0])) as Record<SensorStatus, number>;
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);
  const problemCount = rows.length - counts.ok;

  const deviceItems = useMemo(() => {
    const uniq = Array.from(new Set(rows.map((r) => r.device).filter(Boolean)));
    uniq.sort((a, b) => a.localeCompare(b));
    return uniq.map((d) => ({ value: d, label: d }));
  }, [rows]);

  const sensorItems = useMemo(() => {
    const base = device ? rows.filter((r) => r.device === device) : rows;
    const map = new Map<string, string | null>();
    for (const r of base) {
      if (r.sensor && !map.has(r.sensor)) map.set(r.sensor, r.description ?? null);
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, desc]) => ({ value: name, label: desc ? `${name} — ${desc}` : name, keywords: desc ?? "" }));
  }, [device, rows]);

  const filteredRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          (!device || r.device === device) && (!sensor || r.sensor === sensor) && (show === "all" || r.status !== "ok")
      ),
    [device, rows, sensor, show]
  );

  return (
    <div className="flex min-h-screen flex-col bg-zinc-50">
      <SiteHeader current="latest">
        {/* No room on a phone; the table refreshes every minute anyway. */}
        <span className="hidden sm:inline" title="The table refreshes every minute">
          Updated:{" "}
          <span className="font-medium tabular-nums">
            {q.isFetching ? "refreshing…" : loadedAt ? `${fmtBuildingTime(loadedAt)} ${buildingZoneName(loadedAt)}` : "—"}
          </span>
        </span>
      </SiteHeader>

      <main className="mx-auto w-full max-w-screen-2xl flex-1 px-3 py-3 md:py-2 lg:px-4">
        <Card>
          <CardHeader>
            <CardTitle>Latest reading of every sensor</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {q.isLoading ? (
              <div className="h-64 animate-pulse rounded-md bg-zinc-100" aria-label="Loading" />
            ) : q.isError ? (
              <div className="rounded-md border border-red-200 bg-red-50 p-6 text-sm text-red-700">Failed to load.</div>
            ) : (
              <>
                {/* At a glance: how many sensors are fine and what's wrong. */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                  {STATUS_ORDER.filter((s) => s === "ok" || counts[s] > 0).map((s) => (
                    <span key={s} className="inline-flex items-center gap-1.5" title={STATUS_HINT[s]}>
                      <StatusDot status={s} />
                      <span className="font-semibold tabular-nums">{counts[s]}</span>
                      <span className="text-zinc-600">{STATUS_LABEL[s]}</span>
                    </span>
                  ))}
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr_auto]">
                  <div className="space-y-1.5">
                    <Label htmlFor="latest-device">Device</Label>
                    <Combobox
                      id="latest-device"
                      value={device}
                      onChange={(v) => {
                        setDevice(v);
                        setSensor("");
                      }}
                      items={deviceItems}
                      placeholder="All devices…"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="latest-sensor">Sensor</Label>
                    <Combobox
                      id="latest-sensor"
                      value={sensor}
                      onChange={setSensor}
                      items={sensorItems}
                      placeholder="All sensors…"
                      disabled={rows.length === 0}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Show</Label>
                    <div className="grid h-9 grid-cols-2 gap-1 rounded-md bg-zinc-100 p-1" role="group" aria-label="Show">
                      {(["all", "problems"] as const).map((value) => (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={show === value}
                          onClick={() => setShow(value)}
                          className={cn(
                            "whitespace-nowrap rounded px-3 text-xs",
                            show === value ? "bg-white font-medium text-zinc-900 shadow-sm" : "text-zinc-600 hover:text-zinc-900"
                          )}
                        >
                          {value === "all" ? `All (${rows.length})` : `Problems (${problemCount})`}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <LatestDataTable key={`${device}|${sensor}|${show}`} rows={filteredRows} now={loadedAt} onSelect={setSelected} />
              </>
            )}
          </CardContent>
        </Card>
      </main>

      {selected ? (
        <SensorChartDialog key={`${selected.device}|${selected.sensor}`} row={selected} onClose={() => setSelected(null)} />
      ) : null}
    </div>
  );
}
