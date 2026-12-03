import { cn } from "@/lib/utils";
import { STATUS_HINT, STATUS_LABEL, type SensorStatus } from "@/lib/sensor-status";

const DOT: Record<SensorStatus, string> = {
  ok: "bg-emerald-500",
  offline: "bg-red-500",
  stale: "bg-amber-500",
  bad_quality: "bg-orange-500",
  no_data: "bg-zinc-400"
};

const BADGE: Record<SensorStatus, string> = {
  ok: "border-emerald-200 bg-emerald-50 text-emerald-800",
  offline: "border-red-200 bg-red-50 text-red-700",
  stale: "border-amber-200 bg-amber-50 text-amber-800",
  bad_quality: "border-orange-200 bg-orange-50 text-orange-800",
  no_data: "border-zinc-200 bg-zinc-50 text-zinc-600"
};

export function StatusDot({ status }: { status: SensorStatus }) {
  return <span className={cn("inline-block h-2 w-2 shrink-0 rounded-full", DOT[status])} aria-hidden />;
}

export function StatusBadge({ status }: { status: SensorStatus }) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium", BADGE[status])}
      title={STATUS_HINT[status]}
    >
      <StatusDot status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}
