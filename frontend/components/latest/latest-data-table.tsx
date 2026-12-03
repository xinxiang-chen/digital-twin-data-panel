"use client";

import { useMemo } from "react";
import {
  ColumnDef,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable
} from "@tanstack/react-table";
import { buildingZoneName, fmtBuildingTime, fmtRelative } from "@/lib/building-time";
import { STATUS_LABEL, type SensorStatus } from "@/lib/sensor-status";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { StatusBadge, StatusDot } from "@/components/latest/status-badge";
import type { LatestDataRow } from "@/types/iot";

export type LatestRow = LatestDataRow & { status: SensorStatus };

const PAGE_SIZE = 100;
// Columns that phones fold into the sensor cell.
const NARROW_HIDDEN = new Set(["value", "updated"]);

function unitFromDescription(desc: string | null): string | undefined {
  if (!desc) return undefined;
  const parts = desc
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}

function displayValue(row: LatestRow) {
  const v = row.latestValue;
  if (v === null || v === undefined || v === "") return <span className="text-zinc-400">—</span>;
  const unit = unitFromDescription(row.description);
  return unit ? `${v} ${unit}` : String(v);
}

// "5 minutes ago", with the exact building time on hover.
function displayUpdated(iso: string | null, now: number) {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return <span className="text-zinc-400">—</span>;
  return <span title={`${fmtBuildingTime(ms)} ${buildingZoneName(ms)}`}>{fmtRelative(ms, now)}</span>;
}

// Status, sensor (with its description underneath), value, and how long ago it
// reported. Device is in the sensor's name, and the filters pick by device.
export function LatestDataTable({
  rows,
  now,
  onSelect
}: {
  rows: LatestRow[];
  now: number;
  // Called with the row that was clicked (anywhere on it).
  onSelect: (row: LatestRow) => void;
}) {
  const columns = useMemo<ColumnDef<LatestRow>[]>(
    () => [
      {
        id: "status",
        header: () => <span className="hidden sm:inline">Status</span>,
        // Phones: just the coloured dot (its label is in the tooltip).
        cell: (info) => (
          <>
            <span className="sm:hidden" title={STATUS_LABEL[info.row.original.status]}>
              <StatusDot status={info.row.original.status} />
            </span>
            <span className="hidden sm:inline">
              <StatusBadge status={info.row.original.status} />
            </span>
          </>
        )
      },
      {
        id: "sensor",
        header: "Sensor",
        cell: (info) => (
          <div className="min-w-0">
            {/* A button so keyboard users can open the chart too; its click
                bubbles up to the row's handler. */}
            <button
              type="button"
              className="block max-w-full truncate text-left font-medium text-zinc-900 underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
              title="Show history"
            >
              {info.row.original.sensor}
            </button>
            {info.row.original.description ? (
              <div className="truncate text-zinc-500">{info.row.original.description}</div>
            ) : null}
            {/* Phones: value and age here, since their columns are hidden. */}
            <div className="mt-0.5 text-zinc-700 tabular-nums sm:hidden">
              {displayValue(info.row.original)} · {displayUpdated(info.row.original.timestamp, now)}
            </div>
          </div>
        )
      },
      { id: "value", header: "Value", cell: (info) => displayValue(info.row.original) },
      { id: "updated", header: "Updated", cell: (info) => displayUpdated(info.row.original.timestamp, now) }
    ],
    [now]
  );

  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    // Keep the current page when the 60s auto-refresh swaps in new rows.
    autoResetPageIndex: false,
    initialState: { pagination: { pageSize: PAGE_SIZE } }
  });
  const pages = table.getPageCount();

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-md border border-zinc-200 bg-white">
        <table className="w-full table-fixed text-left text-xs">
          {/* Keep <col> tags on their own lines with nothing after them: a
              whitespace text node inside <colgroup> is invalid DOM nesting. */}
          <colgroup>
            <col className="w-8 sm:w-[7.5rem]" />
            <col />
            <col className="hidden w-32 sm:table-column" />
            <col className="hidden w-[8.5rem] sm:table-column" />
          </colgroup>
          <thead className="bg-zinc-50">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((h) => (
                  <th key={h.id} className={cn("border-b border-zinc-200 px-3 py-2 font-semibold", NARROW_HIDDEN.has(h.column.id) && "hidden sm:table-cell")}>
                    {flexRender(h.column.columnDef.header, h.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((r) => (
              <tr
                key={r.id}
                onClick={() => onSelect(r.original)}
                className={cn("cursor-pointer hover:bg-zinc-50", r.original.status !== "ok" && "bg-red-50/30 hover:bg-red-50/60")}
              >
                {r.getVisibleCells().map((c) => (
                  <td
                    key={c.id}
                    className={cn(
                      "border-b border-zinc-100 px-3 py-2 align-middle",
                      NARROW_HIDDEN.has(c.column.id) && "hidden sm:table-cell",
                      c.column.id === "value" && "whitespace-nowrap tabular-nums",
                      c.column.id === "updated" && "whitespace-nowrap text-zinc-600"
                    )}
                  >
                    {flexRender(c.column.columnDef.cell, c.getContext())}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td className="px-3 py-8 text-center text-zinc-500" colSpan={columns.length}>
                  Nothing to show.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {pages > 1 ? (
        <div className="flex items-center justify-end gap-2 text-xs text-zinc-600">
          <span>
            Page {table.getState().pagination.pageIndex + 1} / {pages}
          </span>
          <Button variant="ghost" size="sm" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
            Prev
          </Button>
          <Button variant="ghost" size="sm" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}
