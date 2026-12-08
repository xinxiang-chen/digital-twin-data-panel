import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark } from "@/components/brand-mark";

export type SitePage = "dashboard" | "latest" | "agent";

const PAGES: Array<{ id: SitePage; href: string; label: string }> = [
  { id: "dashboard", href: "/", label: "Dashboard" },
  { id: "latest", href: "/latest-data", label: "Latest Data" },
  { id: "agent", href: "/chat-agent", label: "🤖 Agent" }
];

// The bar at the top of every page: name, page links, and page-specific
// controls on the right (`children`). Fits a phone: the name hides below md.
export function SiteHeader({ current, children }: { current: SitePage; children?: ReactNode }) {
  const appName = process.env.NEXT_PUBLIC_APP_NAME ?? "Demo Hall Dashboard";
  return (
    <header className="shrink-0 border-b border-zinc-200 bg-white">
      <div className="mx-auto flex w-full max-w-screen-2xl items-center justify-between gap-3 px-3 py-2 lg:px-4">
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/" className="flex shrink-0 items-center gap-3" aria-label={`${appName} home`}>
            <BrandMark className="h-8 w-8" />
            <span className="hidden whitespace-nowrap text-sm font-semibold md:block">{appName}</span>
          </Link>
          <nav className="flex min-w-0 items-center gap-2 text-xs text-zinc-600 md:ml-3 md:gap-3">
            {PAGES.map((page, i) => (
              <span key={page.id} className="flex items-center gap-2 md:gap-3">
                {i > 0 ? <span className="text-zinc-300">/</span> : null}
                {page.id === current ? (
                  <span className="whitespace-nowrap font-medium text-zinc-900" aria-current="page">
                    {page.label}
                  </span>
                ) : (
                  <Link className="whitespace-nowrap hover:text-zinc-900" href={page.href}>
                    {page.label}
                  </Link>
                )}
              </span>
            ))}
          </nav>
        </div>
        {children ? <div className="flex shrink-0 items-center gap-3 text-xs text-zinc-600">{children}</div> : null}
      </div>
    </header>
  );
}
