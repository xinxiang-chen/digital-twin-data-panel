// Server-only: which chat agent, if any, /api/chat-agent talks to.
//
// CHAT_AGENT=api   the backend's POST /agent/chat (needs BASE_URL + API_TOKEN)
// CHAT_AGENT=n8n   a local n8n Chat Trigger webhook (N8N_CHAT_WEBHOOK_URL)
// CHAT_AGENT=off   no agent: the Agent page shows "Coming soon"
//
// Unset keeps the old behaviour: n8n when its webhook is configured, else off.

import { shouldUseMock } from "@/lib/server/iot";

export type ChatAgentMode = "api" | "n8n" | "off";

export function getChatWebhookUrl(): string | null {
  const url = process.env.N8N_CHAT_WEBHOOK_URL?.trim();
  return url ? url : null;
}

export function getChatAgentMode(): ChatAgentMode {
  const value = process.env.CHAT_AGENT?.trim().toLowerCase();
  if (value === "api" || value === "n8n" || value === "off") return value;
  return getChatWebhookUrl() ? "n8n" : "off";
}

export function isChatAgentConfigured(): boolean {
  switch (getChatAgentMode()) {
    case "api":
      return !shouldUseMock(); // the backend itself must be configured
    case "n8n":
      return getChatWebhookUrl() !== null;
    default:
      return false;
  }
}
