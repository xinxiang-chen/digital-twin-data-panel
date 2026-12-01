import { NextResponse } from "next/server";
import { getChatAgentMode, getChatWebhookUrl, isChatAgentConfigured } from "@/lib/server/agent-config";
import { authHeaders, backendUrl } from "@/lib/server/iot";
import type { AgentToolCall } from "@/types/agent";

// The backend gives a question up to 45 s; leave room for that on Vercel.
export const maxDuration = 60;

const BACKEND_TIMEOUT_MS = 55_000;
const N8N_TIMEOUT_MS = 30_000;

type ChatInput = { message: string; sessionId: string };

type N8nSendMessageRequest = {
  action: "sendMessage";
  sessionId: string;
  chatInput: string;
};

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => toText(item)).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const preferred =
      obj.output ??
      obj.text ??
      obj.message ??
      obj.answer ??
      obj.response ??
      obj.reply ??
      obj.data;
    if (preferred !== undefined) return toText(preferred);
    return JSON.stringify(obj);
  }
  return "";
}

// The visitor's address. On Vercel, x-forwarded-for is set by the platform
// (a client-supplied value is overwritten), so its first entry is trustworthy.
function clientIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip")?.trim() || null;
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

function errorText(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return (body as { error: string }).error;
  }
  return fallback;
}

// CHAT_AGENT=api: the backend's agent (OpenAI tool calling over our own data).
async function askBackend(req: Request, input: ChatInput) {
  const ip = clientIp(req);
  const upstream = await fetch(backendUrl("/agent/chat"), {
    method: "POST",
    headers: {
      ...authHeaders(),
      "Content-Type": "application/json",
      Accept: "application/json",
      // Lets the backend rate-limit per visitor instead of per Vercel server.
      ...(ip ? { "X-Client-IP": ip } : {})
    },
    body: JSON.stringify(input),
    cache: "no-store",
    signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS)
  });
  const body = await readJson(upstream);

  if (!upstream.ok) {
    // 400 / 429 / 502 / 503 / 504 carry a message meant for the user; pass it on.
    const status = upstream.status === 401 ? 502 : upstream.status;
    const headers = upstream.headers.get("retry-after")
      ? { "Retry-After": upstream.headers.get("retry-after") as string }
      : undefined;
    return NextResponse.json(
      { error: errorText(body, `Agent request failed (${upstream.status})`) },
      { status, headers }
    );
  }

  const data = body as { reply?: string; sessionId?: string; toolCalls?: AgentToolCall[] };
  return NextResponse.json({
    reply: data.reply || "Agent replied with an empty response.",
    sessionId: data.sessionId ?? input.sessionId,
    toolCalls: data.toolCalls ?? []
  });
}

// CHAT_AGENT=n8n: the original local n8n Chat Trigger workflow.
async function askN8n(webhookUrl: string, input: ChatInput) {
  const payload: N8nSendMessageRequest = {
    action: "sendMessage",
    sessionId: input.sessionId,
    chatInput: input.message
  };
  const upstream = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(payload),
    cache: "no-store",
    signal: AbortSignal.timeout(N8N_TIMEOUT_MS)
  });
  const parsed = await readJson(upstream);

  if (!upstream.ok) {
    return NextResponse.json(
      { error: `n8n request failed (${upstream.status})`, upstreamBody: parsed },
      { status: 502 }
    );
  }

  const reply = toText(parsed);
  return NextResponse.json({
    reply: reply || "Agent replied with an empty response.",
    raw: parsed
  });
}

export async function POST(req: Request) {
  const mode = getChatAgentMode();
  if (!isChatAgentConfigured()) {
    // Not an error in our code: the agent just isn't deployed here (yet).
    return NextResponse.json({ error: "Chat agent is not available yet" }, { status: 503 });
  }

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
  const chat: ChatInput = {
    message,
    sessionId: input.sessionId?.trim() || "dashboard-session"
  };

  try {
    if (mode === "api") return await askBackend(req, chat);
    return await askN8n(getChatWebhookUrl() as string, chat);
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return NextResponse.json({ error: "The agent took too long to answer. Please try again." }, { status: 504 });
    }
    const messageText = error instanceof Error ? error.message : "Failed to reach the chat agent";
    return NextResponse.json({ error: messageText }, { status: 502 });
  }
}
