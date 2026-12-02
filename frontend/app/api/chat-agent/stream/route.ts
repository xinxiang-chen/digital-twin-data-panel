import { NextResponse } from "next/server";
import { getChatAgentMode, isChatAgentConfigured } from "@/lib/server/agent-config";
import { backendUrl } from "@/lib/server/iot";
import { backendHeaders, isTimeout, readChatInput, relayBackendError } from "@/lib/server/agent-proxy";

// The backend gives a question up to 45 s; leave room for that on Vercel.
export const maxDuration = 60;

const BACKEND_TIMEOUT_MS = 55_000;

// POST /api/chat-agent/stream: the backend agent's Server-Sent Events, passed
// through to the browser as they arrive (start, tool_start, tool_end, delta,
// done, error). Only the backend agent streams; for anything else this answers
// 404 {fallback: true} and the page uses POST /api/chat-agent instead.
export async function POST(req: Request) {
  if (getChatAgentMode() !== "api" || !isChatAgentConfigured()) {
    return NextResponse.json({ error: "Streaming is not available", fallback: true }, { status: 404 });
  }
  const chat = await readChatInput(req);
  if (chat instanceof NextResponse) return chat;

  let upstream: Response;
  try {
    upstream = await fetch(backendUrl("/agent/chat/stream"), {
      method: "POST",
      headers: backendHeaders(req, "text/event-stream"),
      body: JSON.stringify(chat),
      cache: "no-store",
      // Stop the backend's work too if the visitor presses Stop or leaves.
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(BACKEND_TIMEOUT_MS)])
    });
  } catch (error) {
    if (isTimeout(error)) {
      return NextResponse.json({ error: "The agent took too long to answer. Please try again." }, { status: 504 });
    }
    return NextResponse.json({ error: "Failed to reach the chat agent" }, { status: 502 });
  }

  // Turned away before streaming (bad message, usage limit, agent off): JSON.
  if (!upstream.ok || !upstream.body) return await relayBackendError(upstream);

  return new Response(upstream.body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no"
    }
  });
}
