// The realtime channel the plugin server publishes on when a watched thread's
// subagent state changes. Kept dependency-free so both the server and the app
// bundle can import it.
export const UPDATE_CHANNEL = "minimax-subagents-update";

export interface UpdateSignal {
  threadId: string;
}

export function parseUpdateSignal(payload: unknown): UpdateSignal | null {
  if (typeof payload !== "object" || payload === null) return null;
  const threadId = (payload as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId !== "" ? { threadId } : null;
}
