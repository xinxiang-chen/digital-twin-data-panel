"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const QUICK_RANGES = [
  { days: 1, label: "Last 24h" },
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" }
];

export function DateRangePicker({
  start,
  end,
  onChangeStart,
  onChangeEnd,
  onQuickRangeDays,
  zone
}: {
  start: string;
  end: string;
  onChangeStart: (v: string) => void;
  onChangeEnd: (v: string) => void;
  onQuickRangeDays?: (days: number) => void;
  zone: string; // the building's time zone, e.g. "PST": the inputs are in it
}) {
  return (
    <div className="space-y-3">
      {onQuickRangeDays ? (
        // Its own row, split evenly, so the labels never get squeezed.
        <div className="grid grid-cols-3 gap-1 rounded-md bg-zinc-100 p-1" role="group" aria-label="Quick range">
          {QUICK_RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              className="h-7 whitespace-nowrap rounded px-1 text-xs text-zinc-700 hover:bg-white hover:text-zinc-900 hover:shadow-sm"
              onClick={() => onQuickRangeDays(range.days)}
            >
              {range.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="start">Start ({zone})</Label>
        <Input id="start" type="datetime-local" value={start} onChange={(e) => onChangeStart(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="end">End ({zone})</Label>
        <Input id="end" type="datetime-local" value={end} onChange={(e) => onChangeEnd(e.target.value)} />
      </div>
    </div>
  );
}
