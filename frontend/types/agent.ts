// One tool call the backend agent made while answering (POST /agent/chat).
export type AgentToolCall = {
  name: string;
  arguments: Record<string, unknown> | string;
  error?: string | null;
};
