import { cn } from "@/lib/utils";

// The Demo Hall mark: a hall whose columns are a bar chart, with a green "live"
// dot (the same green as an OK sensor). Same drawing as app/icon.svg, which is
// the favicon; change both together.
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn("shrink-0", className)} aria-hidden>
      <rect width="32" height="32" rx="7" fill="#18181b" />
      <path
        d="M6.5 13 16 7l9.5 6M6.5 25h19"
        fill="none"
        stroke="#fff"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="9" y="18" width="3.4" height="7" rx="0.8" fill="#fff" />
      <rect x="14.3" y="14" width="3.4" height="11" rx="0.8" fill="#fff" />
      <rect x="19.6" y="16" width="3.4" height="9" rx="0.8" fill="#fff" />
      <circle cx="25.5" cy="6.5" r="2.6" fill="#10b981" />
    </svg>
  );
}
