// Server-only helpers shared by the /api/chat-agent routes (JSON and stream).

import { NextResponse } from "next/server";
import { authHeaders } from "@/lib/server/iot";

// The visitor's address. On Vercel, x-forwarded-for is set by the platform
// (a client-supplied value is overwritten), so its first entry is trustworthy.
export function clientIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip")?.trim() || null;
}

// Headers for a call to the backend's agent endpoints.
export function backendHeaders(req: Request, accept: string): Record<string, string> {
  const ip = clientIp(req);
  return {
    ...authHeaders(),
    "Content-Type": "application/json",
    Accept: accept,
    // Lets the backend rate-limit per visitor instead of per Vercel server.
    ...(ip ? { "X-Client-IP": ip } : {})
  };
}

export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

export function errorText(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return (body as { error: string }).error;
  }
  return fallback;
}

// The backend turned the request away (400 / 429 / 502 / 503 / 504): its message
// is meant for the user, so pass it on, with Retry-After for usage limits.
export async function relayBackendError(upstream: Response) {
  const body = await readJson(upstream);
  const status = upstream.status === 401 ? 502 : upstream.status; // our token, not the user's
  const retryAfter = upstream.headers.get("retry-after");
  return NextResponse.json(
    { error: errorText(body, `Agent request failed (${upstream.status})`) },
    { status, headers: retryAfter ? { "Retry-After": retryAfter } : undefined }
  );
}

export type ChatInput = { message: string; sessionId: string };

// Parse and check the browser's {message, sessionId} body.
export async function readChatInput(req: Request): Promise<ChatInput | NextResponse> {
  let input: { message?: string; sessionId?: string };
  try {
    input = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const message = (input.message ?? "").trim();
  if (!message) {
    return NextResponse.json({ error: "message is required" }, { status: 400 });
  }
  return { message, sessionId: input.sessionId?.trim() || "dashboard-session" };
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}
