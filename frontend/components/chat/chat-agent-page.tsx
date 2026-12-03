"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUp, Dice5, Square, SquarePen } from "lucide-react";
import {
  apiSendChatMessage,
  chatErrorMessage,
  StreamUnavailableError,
  streamChatMessage
} from "@/lib/client/chat-agent";
import { apiGetExampleQueries } from "@/lib/client/example-queries";
import type { AgentToolCall } from "@/types/agent";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  chartsForToolCalls,
  fmtPacificTime,
  HistoryChartCard,
  inferUnitFromDescription,
  type ChartSource,
  type HistoryPoint,
  type SensorMeta
} from "@/components/chat/history-chart";
import { cn } from "@/lib/utils";

type Message = {
  id?: string;
  role: "user" | "assistant";
  text: string;
  toolCalls?: AgentToolCall[];
  charts?: ChartSource[]; // n8n agent; the backend agent's come from toolCalls
  streaming?: boolean; // the answer is still arriving
};

const WELCOME: Message = {
  role: "assistant",
  text: "Ask about the building's devices, sensors, trends, or latest data."
};

const SUGGESTION_COUNT = 3;

// ---- n8n agent (CHAT_AGENT=n8n): dig the history out of its intermediate steps

function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const s = value.trim();
  if (!s) return value;
  try {
    return JSON.parse(s);
  } catch {
    return value;
  }
}

function parsePossiblyStringifiedJson(value: unknown): unknown {
  let cur: unknown = value;
  for (let i = 0; i < 3; i++) {
    const next = tryParseJson(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function pickValueAndTimestamp(value: unknown): HistoryPoint[] | null {
  const parsed = parsePossiblyStringifiedJson(value);
  const arr = Array.isArray(parsed) ? parsed : null;
  if (!arr) return null;

  return arr
    .map((p: any) => ({
      value: (() => {
        const v = p?.value;
        if (v == null) return null;
        const n = typeof v === "number" ? v : Number(v);
        return Number.isFinite(n) ? n : null;
      })(),
      timestamp: String(p?.timestamp ?? "")
    }))
    .filter((p) => p.timestamp.trim().length > 0);
}

function n8nSteps(raw: unknown): any[] | null {
  const parsed = tryParseJson(raw) as any;
  const steps =
    parsed?.intermediateSteps ??
    parsed?.output?.intermediateSteps ??
    parsed?.data?.intermediateSteps ??
    (Array.isArray(parsed) ? parsed : null);
  return Array.isArray(steps) ? steps : null;
}

function getSensorMeta(raw: unknown): SensorMeta | null {
  const first = n8nSteps(raw)?.find((s: any) => s?.action?.tool === "getSensorName");
  if (!first) return null;
  const obs = first.observation;
  const firstObs = Array.isArray(obs) ? obs[0] : obs;

  const obsParsed = parsePossiblyStringifiedJson(firstObs) as any;
  const firstItem = Array.isArray(obsParsed) ? obsParsed[0] : obsParsed;
  const output = firstItem?.output ?? null;

  if (!output || typeof output !== "object") return null;

  const deviceName = output.device_name ? String(output.device_name) : undefined;
  const sensorName = output.sensor_name ? String(output.sensor_name) : undefined;
  const sensorDescription = output.sensor_description ? String(output.sensor_description) : undefined;
  const unit = inferUnitFromDescription(sensorDescription);

  return { deviceName, sensorName, sensorDescription, unit };
}

function getFirstHistoryObservation(raw: unknown): HistoryPoint[] | null {
  const first = n8nSteps(raw)?.find((s: any) => s?.action?.tool === "getHistoryData");
  if (!first) return null;
  const obs = first.observation;
  return pickValueAndTimestamp(Array.isArray(obs) ? obs[0] : obs);
}

function n8nCharts(raw: unknown): ChartSource[] | undefined {
  const points = getFirstHistoryObservation(raw);
  if (!points || points.length === 0) return undefined;
  return [{ kind: "points", points, meta: getSensorMeta(raw) }];
}

function pickRandom<T>(items: T[], count: number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

function createSessionId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `session-${Date.now()}`;
}

// ---- The conversation survives leaving the page and coming back (same tab).
// sessionStorage is per tab and per site, and cleared when the tab closes, so
// each visitor only ever sees their own. Keeping the session id also keeps the
// backend's memory of the conversation, which is keyed by it.

const STORAGE_KEY = "chat-agent:v1";

type SavedChat = { sessionId: string; messages: Message[] };

function isMessage(value: unknown): value is Message {
  const m = value as Message | null;
  return !!m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string";
}

// An answer still arriving when the visitor left was cancelled (and the
// backend didn't keep that turn), so show it as stopped.
function settle(message: Message): Message {
  if (!message.streaming) return message;
  return {
    ...message,
    streaming: false,
    toolCalls: message.toolCalls?.map((c) => ({ ...c, running: false })),
    text: [message.text, "_(stopped)_"].filter(Boolean).join("\n\n")
  };
}

function loadSavedChat(): SavedChat | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<SavedChat>;
    if (typeof saved.sessionId !== "string" || !saved.sessionId) return null;
    if (!Array.isArray(saved.messages) || saved.messages.length === 0 || !saved.messages.every(isMessage)) {
      return null;
    }
    return { sessionId: saved.sessionId, messages: saved.messages.map(settle) };
  } catch {
    return null; // unreadable or blocked storage: start fresh
  }
}

function saveChat(chat: SavedChat) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(chat));
  } catch {
    // Full or blocked storage: the chat just won't be restored.
  }
}

// ---- Backend agent (CHAT_AGENT=api): tool calls -> chips

function fmtIsoShort(iso: unknown): string {
  const ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? fmtPacificTime(ms) : "?";
}

function describeToolCall(call: AgentToolCall): string {
  const args = typeof call.arguments === "object" ? call.arguments : {};
  switch (call.name) {
    case "list_devices":
      return "Listed devices";
    case "get_latest_readings": {
      const scope = typeof args.device === "string" ? args.device : "all devices";
      return `Latest readings · ${scope}${args.only_problems ? " (problems only)" : ""}`;
    }
    case "get_sensor_history":
      return `${String(args.sensor ?? "?")} · ${fmtIsoShort(args.start)} → ${fmtIsoShort(args.end)}`;
    default:
      return call.name;
  }
}

function ToolCallChips({ calls }: { calls: AgentToolCall[] }) {
  return (
    <div className="mb-1 flex flex-wrap gap-1">
      {calls.map((call, i) => (
        <span
          key={`${call.name}-${i}`}
          title={call.error ?? JSON.stringify(call.arguments)}
          className={cn(
            "rounded border px-1.5 py-0.5 font-mono text-[11px]",
            call.error
              ? "border-amber-300 bg-amber-50 text-amber-800"
              : call.running
                ? "animate-pulse border-zinc-300 bg-white text-zinc-500"
                : "border-zinc-300 bg-white text-zinc-600"
          )}
        >
          {call.running ? "⏳ " : call.error ? "⚠ " : "🔎 "}
          {describeToolCall(call)}
        </span>
      ))}
    </div>
  );
}

const MARKDOWN_COMPONENTS = {
  p: ({ children }: { children?: React.ReactNode }) => <p className="mb-2 last:mb-0">{children}</p>,
  ul: ({ children }: { children?: React.ReactNode }) => <ul className="mb-2 list-disc pl-5 last:mb-0">{children}</ul>,
  ol: ({ children }: { children?: React.ReactNode }) => (
    <ol className="mb-2 list-decimal pl-5 last:mb-0">{children}</ol>
  ),
  li: ({ children }: { children?: React.ReactNode }) => <li className="mb-1">{children}</li>,
  code: ({ children }: { children?: React.ReactNode }) => (
    <code className="rounded bg-zinc-200 px-1 py-0.5 text-[0.9em]">{children}</code>
  ),
  pre: ({ children }: { children?: React.ReactNode }) => (
    <pre className="mb-2 overflow-x-auto rounded bg-zinc-200 p-2 text-[0.9em]">{children}</pre>
  ),
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline decoration-zinc-400 underline-offset-2 hover:decoration-zinc-700"
    >
      {children}
    </a>
  )
};

function MessageBubble({ message }: { message: Message }) {
  if (message.role === "user") {
    return (
      <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap wrap-break-word rounded-2xl rounded-br-sm bg-zinc-900 px-3.5 py-2 text-sm text-white">
        {message.text}
      </div>
    );
  }

  const charts = message.charts ?? chartsForToolCalls(message.toolCalls);
  const thinking = message.streaming && !message.text && !message.toolCalls?.length;
  return (
    <div
      className={cn(
        "mr-auto max-w-full wrap-break-word rounded-2xl rounded-bl-sm bg-zinc-100 px-3.5 py-2 text-sm text-zinc-900 sm:max-w-[90%]",
        // A chart needs a definite width to measure; plain text can shrink-wrap.
        charts.length > 0 ? "w-full" : "w-fit"
      )}
    >
      {message.toolCalls && message.toolCalls.length > 0 ? <ToolCallChips calls={message.toolCalls} /> : null}
      {thinking ? (
        <span className="inline-flex items-center gap-1 py-1" aria-label="Thinking">
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-500 [animation-delay:-0.2s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-500 [animation-delay:-0.1s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-500" />
        </span>
      ) : null}
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
        {message.streaming && message.text ? `${message.text} ▍` : message.text}
      </ReactMarkdown>
      {charts.map((source, i) => (
        <HistoryChartCard key={i} source={source} />
      ))}
    </div>
  );
}

export function ChatAgentPage() {
  const appName = process.env.NEXT_PUBLIC_APP_NAME ?? "Demo Hall Dashboard";
  // Read once. On the server there is no storage, so the server renders a new
  // chat; anything that depends on these is only shown once hydrated.
  const [saved] = useState(loadSavedChat);
  const [sessionId, setSessionId] = useState(() => saved?.sessionId ?? createSessionId());
  // The id is random (or restored), so the server's and the browser's differ:
  // only show it once hydrated (false during SSR and hydration, true afterwards).
  const hydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  const [draft, setDraft] = useState("");
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const [messages, setMessages] = useState<Message[]>(() => saved?.messages ?? [WELCOME]);

  const exampleQueriesQuery = useQuery({
    queryKey: ["example-queries"],
    queryFn: apiGetExampleQueries,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY
  });
  const exampleQueries = useMemo(() => exampleQueriesQuery.data?.queries ?? [], [exampleQueriesQuery.data]);
  // A different few for each new chat. (The list is fetched in the browser, so
  // the server never renders these and there is no hydration mismatch.)
  const suggestions = useMemo(
    () => pickRandom(exampleQueries, SUGGESTION_COUNT),
    // sessionId: re-pick on New chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [exampleQueries, sessionId]
  );

  const abortRef = useRef<AbortController | null>(null);

  const updateMessage = (id: string, update: (m: Message) => Message) =>
    setMessages((prev) => prev.map((m) => (m.id === id ? update(m) : m)));

  const sendMutation = useMutation({
    // Stream the answer into the assistant message `assistantId` as it arrives;
    // agents that can't stream (n8n) answer in one piece instead.
    mutationFn: async ({ message, assistantId }: { message: string; assistantId: string }) => {
      const controller = new AbortController();
      abortRef.current = controller;
      const input = { message, sessionId };
      try {
        return await streamChatMessage(
          input,
          {
            onToolStart: (call) =>
              updateMessage(assistantId, (m) => ({
                ...m,
                toolCalls: [...(m.toolCalls ?? []), { ...call, running: true }]
              })),
            onToolEnd: ({ name, error }) =>
              updateMessage(assistantId, (m) => {
                const calls = [...(m.toolCalls ?? [])];
                const i = calls.findIndex((c) => c.running && c.name === name);
                if (i !== -1) calls[i] = { ...calls[i], running: false, error };
                return { ...m, toolCalls: calls };
              }),
            onDelta: (text) => updateMessage(assistantId, (m) => ({ ...m, text: m.text + text }))
          },
          controller.signal
        );
      } catch (error) {
        if (error instanceof StreamUnavailableError) {
          return await apiSendChatMessage(input, controller.signal);
        }
        throw error;
      } finally {
        abortRef.current = null;
      }
    },
    onSuccess: (data, { assistantId }) => {
      updateMessage(assistantId, (m) => ({
        ...m,
        text: data.reply,
        // Backend agent: the final tool list is authoritative (and drives its charts).
        toolCalls: data.toolCalls ?? m.toolCalls,
        charts: data.toolCalls ? undefined : n8nCharts(data.raw),
        streaming: false
      }));
    },
    onError: (error, { assistantId }) => {
      const stopped = error instanceof Error && error.name === "AbortError";
      updateMessage(assistantId, (m) => ({
        ...m,
        streaming: false,
        toolCalls: m.toolCalls?.map((c) => ({ ...c, running: false })),
        text: [m.text, stopped ? "_(stopped)_" : `⚠️ ${chatErrorMessage(error)}`].filter(Boolean).join("\n\n")
      }));
    }
  });

  const canSend = draft.trim().length > 0 && !sendMutation.isPending;

  const statusText = useMemo(() => {
    if (sendMutation.isPending) return "Answering…";
    if (sendMutation.isError) {
      const stopped = sendMutation.error instanceof Error && sendMutation.error.name === "AbortError";
      return stopped ? "Stopped" : "Last request failed";
    }
    return "Ready";
  }, [sendMutation.error, sendMutation.isError, sendMutation.isPending]);

  const send = (raw: string) => {
    const text = raw.trim();
    if (!text || sendMutation.isPending) return;
    setDraft("");
    const assistantId = createSessionId();
    setMessages((prev) => [
      ...prev,
      { role: "user", text },
      { id: assistantId, role: "assistant", text: "", toolCalls: [], streaming: true }
    ]);
    // mutate, not mutateAsync: errors are handled in onError, not re-thrown.
    sendMutation.mutate({ message: text, assistantId });
  };

  const handleStop = () => abortRef.current?.abort();

  const startNewChat = () => {
    abortRef.current?.abort();
    setSessionId(createSessionId());
    setMessages([WELCOME]);
    setDraft("");
    sendMutation.reset();
  };

  useEffect(() => {
    // Keep the chat pinned to the latest message while it grows (and on restore).
    chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, hydrated]);

  useEffect(() => saveChat({ sessionId, messages }), [sessionId, messages]);

  // Leaving mid-answer cancels it: no model work for a page nobody is reading,
  // and the backend doesn't keep the unfinished turn (restored as stopped).
  useEffect(() => () => abortRef.current?.abort(), []);

  const showSuggestions = messages.length === 1 && exampleQueries.length > 0;

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-zinc-50">
      <header className="shrink-0 border-b border-zinc-200 bg-white">
        <div className="mx-auto flex w-full max-w-screen-2xl items-center justify-between gap-2 px-3 py-2 lg:px-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="h-8 w-8 shrink-0 rounded-md bg-zinc-900" />
            <div className="hidden text-sm font-semibold md:block">{appName}</div>
            <nav className="flex min-w-0 items-center gap-2 text-xs text-zinc-600 md:ml-3 md:gap-3">
              <Link className="hover:text-zinc-900" href="/">
                Dashboard
              </Link>
              <span className="text-zinc-300">/</span>
              <Link className="whitespace-nowrap hover:text-zinc-900" href="/latest-data">
                Latest Data
              </Link>
              <span className="text-zinc-300">/</span>
              <span className="whitespace-nowrap font-medium text-zinc-900">🤖 Agent</span>
            </nav>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <div className="hidden text-xs text-zinc-600 sm:block">
              Session: <span className="font-mono">{hydrated ? sessionId.slice(0, 8) : "…"}</span> · {statusText}
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={startNewChat}
              disabled={!hydrated || sendMutation.isPending || messages.length <= 1}
              title="Start a new conversation"
            >
              <SquarePen className="h-3.5 w-3.5 sm:mr-1.5" />
              <span className="hidden sm:inline">New chat</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Messages: the scroll area spans the page so the scrollbar sits at the edge. */}
      <main className="flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-3 px-3 py-4 sm:px-4">
          {/* After hydration only: the server can't see a restored chat. */}
          {hydrated
            ? messages.map((message, idx) => (
                <MessageBubble key={message.id ?? `${message.role}-${idx}`} message={message} />
              ))
            : null}

          {hydrated && showSuggestions ? (
            <div className="flex flex-wrap gap-2 pt-1">
              {suggestions.map((query) => (
                <button
                  key={query}
                  type="button"
                  onClick={() => send(query)}
                  className="rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-left text-xs text-zinc-700 shadow-sm hover:border-zinc-300 hover:bg-zinc-50"
                >
                  {query}
                </button>
              ))}
            </div>
          ) : null}

          <div ref={chatEndRef} />
        </div>
      </main>

      <footer className="shrink-0 border-t border-zinc-200 bg-white">
        <div className="mx-auto flex w-full max-w-3xl gap-2 px-3 py-3 sm:px-4">
          <Input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Ask about the building's sensors…"
            disabled={sendMutation.isPending}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                send(draft);
              }
            }}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={sendMutation.isPending || exampleQueries.length === 0}
            title={
              exampleQueries.length > 0
                ? "Fill a random example query"
                : "No example queries found (data/mock/example_query/example_queries.txt)"
            }
            onClick={() => {
              if (exampleQueries.length === 0) return;
              const idx = Math.floor(Math.random() * exampleQueries.length);
              setDraft(exampleQueries[idx] ?? "");
            }}
          >
            <Dice5 className="h-4 w-4" />
          </Button>
          {sendMutation.isPending ? (
            <Button variant="secondary" onClick={handleStop} title="Stop answering">
              <Square className="h-3.5 w-3.5 fill-current sm:mr-1.5" />
              <span className="hidden sm:inline">Stop</span>
            </Button>
          ) : (
            <Button onClick={() => send(draft)} disabled={!canSend} title="Send">
              <ArrowUp className="h-4 w-4 sm:hidden" />
              <span className="hidden sm:inline">Send</span>
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
}
