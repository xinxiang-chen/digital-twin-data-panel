import { ApiError, fetchJson } from "@/lib/client/api-client";
import type { AgentToolCall } from "@/types/agent";

export type ChatAgentResponse = {
  reply: string;
  sessionId?: string;
  toolCalls?: AgentToolCall[]; // backend agent (CHAT_AGENT=api)
  raw?: unknown; // n8n agent (CHAT_AGENT=n8n)
};

export async function apiSendChatMessage(input: { message: string; sessionId: string }) {
  return await fetchJson<ChatAgentResponse>("/api/chat-agent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input)
  });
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
