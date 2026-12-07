// Status mapping. Only explicit signals from MiniMax decide completion, error
// and cancellation; a long silence is a pause, never an invented failure.
import type { TaskStatus } from "../contract.ts";

/** A running task with no child activity yet is "starting" for this long. */
export const STARTUP_WINDOW_MS = 60_000;

const STATUS_MAP: Readonly<Record<string, TaskStatus>> = {
  running: "running",
  started: "running",
  in_progress: "running",
  "in-progress": "running",
  queued: "starting",
  pending: "starting",
  succeeded: "completed",
  success: "completed",
  completed: "completed",
  done: "completed",
  finished: "completed",
  failed: "error",
  failure: "error",
  error: "error",
  canceled: "cancelled",
  cancelled: "cancelled",
  aborted: "cancelled",
  stopped: "cancelled",
};

export function mapRawStatus(raw: string): TaskStatus {
  return STATUS_MAP[raw.trim().toLowerCase()] ?? "unknown";
}

export interface StatusInput {
  rawStatus: string;
  /** Latest confirmed event inside the child session, null when none yet. */
  lastActivityAtMs: number | null;
  createdAtMs: number;
  nowMs: number;
}

export function resolveStatus(input: StatusInput): TaskStatus {
  const mapped = mapRawStatus(input.rawStatus);
  if (mapped !== "running") return mapped;
  const noActivityYet = input.lastActivityAtMs === null;
  const young = input.nowMs - input.createdAtMs < STARTUP_WINDOW_MS;
  return noActivityYet && young ? "starting" : "running";
}

export function isActiveStatus(status: TaskStatus): boolean {
  return status === "starting" || status === "running";
}

/** Milliseconds since the last confirmed event, or null when there is none. */
export function idleMs(nowMs: number, lastEventAtMs: number | null): number | null {
  if (lastEventAtMs === null) return null;
  return Math.max(0, nowMs - lastEventAtMs);
}

/** A pause is silence on a task that MiniMax still reports as running. */
export function isPaused(
  status: TaskStatus,
  nowMs: number,
  lastEventAtMs: number | null,
  thresholdMs: number,
): boolean {
  if (status !== "running") return false;
  const idle = idleMs(nowMs, lastEventAtMs);
  return idle !== null && idle >= thresholdMs;
}
