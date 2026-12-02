import { ApiError, fetchJson } from "@/lib/client/api-client";
import type { AgentToolCall } from "@/types/agent";

export type ChatAgentResponse = {
  reply: string;
  sessionId?: string;
  toolCalls?: AgentToolCall[]; // backend agent (CHAT_AGENT=api)
  raw?: unknown; // n8n agent (CHAT_AGENT=n8n)
};

type ChatInput = { message: string; sessionId: string };

export async function apiSendChatMessage(input: ChatInput, signal?: AbortSignal) {
  return await fetchJson<ChatAgentResponse>("/api/chat-agent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input),
    signal
  });
}

export type ChatStreamHandlers = {
  onToolStart?: (call: { name: string; arguments: AgentToolCall["arguments"] }) => void;
  onToolEnd?: (call: { name: string; error: string | null }) => void;
  onDelta?: (text: string) => void;
};

// Thrown when this deployment's agent can't stream (e.g. CHAT_AGENT=n8n);
// the caller then falls back to apiSendChatMessage.
export class StreamUnavailableError extends Error {}

// POST /api/chat-agent/stream and handle its Server-Sent Events as they arrive.
// Resolves with the final answer (the `done` event); rejects with an ApiError on
// an `error` event or an error status, so chatErrorMessage() shows its text.
// (EventSource can't POST, hence fetch and a small SSE parser.)
export async function streamChatMessage(
  input: ChatInput,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal
): Promise<ChatAgentResponse> {
  const res = await fetch("/api/chat-agent/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(input),
    signal
  });

  if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.status === 404 && (body as { fallback?: boolean } | undefined)?.fallback) {
      throw new StreamUnavailableError("Streaming is not available");
    }
    throw new ApiError(`Request failed (${res.status})`, res.status, body);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    // Events are separated by a blank line; keep any incomplete tail for later.
    let end: number;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = parseEvent(block);
      if (!event) continue;
      switch (event.name) {
        case "tool_start":
          handlers.onToolStart?.(event.data as { name: string; arguments: AgentToolCall["arguments"] });
          break;
        case "tool_end":
          handlers.onToolEnd?.(event.data as { name: string; error: string | null });
          break;
        case "delta":
          handlers.onDelta?.((event.data as { text: string }).text);
          break;
        case "done":
          await reader.cancel();
          return event.data as ChatAgentResponse;
        case "error":
          await reader.cancel();
          throw new ApiError("Agent error", 200, event.data);
      }
    }
  }
  throw new Error("The connection closed before the answer was complete. Please try again.");
}

function parseEvent(block: string): { name: string; data: unknown } | null {
  let name = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  try {
    return { name, data: JSON.parse(data.join("\n")) };
  } catch {
    return null;
  }
}

// The message to show for a failed request: the server's own text when it sent
// one (e.g. "You've asked 20 questions in the last hour"), else a generic one.
export function chatErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body as { error?: unknown } | undefined;
    if (body && typeof body.error === "string") return body.error;
    return error.message;
  }
  return error instanceof Error ? error.message : "Failed to send message to chat agent";
}
