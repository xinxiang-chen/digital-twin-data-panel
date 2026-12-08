import "./globals.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
import { Providers } from "./providers";

export const metadata: Metadata = {
  title: "Demo Hall Dashboard",
  description: "Live sensor dashboard for Demo Hall, a simulated smart building"
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
        {/* Vercel Web Analytics: page views and visitors, no cookies. Only
            sends data on a Vercel deployment; in dev it just logs. */}
        <Analytics />
      </body>
    </html>
  );
}

