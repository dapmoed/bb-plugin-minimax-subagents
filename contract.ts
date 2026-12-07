// Shared contracts for the MiniMax Subagents plugin.
//
// Three boundaries are described here and nowhere else:
//   1. hostContract — the plugin server talking to its host entry, which runs
//      on the machine where MiniMax Code runs and reads its local logs.
//   2. rpcContract  — the panel, the thread-header button and the CLI talking
//      to the plugin server.
//   3. the sanitized shapes that cross those boundaries.
//
// Nothing in this file carries prompts, reasoning, command arguments, stdout,
// tokens or credentials: every field is a bounded status fact.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** What a compact action row in the panel shows. */
export const ACTION_KINDS = [
  "read",
  "edit",
  "command",
  "test",
  "result",
  "error",
  "other",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export const actionSchema = z.object({
  /** Stable per source row + index, used to drop repeated events. */
  id: z.string().min(1).max(120),
  kind: z.enum(ACTION_KINDS),
  atMs: z.number().int().nonnegative(),
  ok: z.boolean(),
  /** Safe, short description: a tool name and at most a file basename. */
  summary: z.string().min(1).max(80),
});
export type Action = z.infer<typeof actionSchema>;

/** One `task` run as the host reports it. Still sanitized, still bounded. */
export const hostTaskSchema = z.object({
  taskId: z.string().min(1).max(64),
  agentName: z.string().max(64).nullable(),
  role: z.string().max(64).nullable(),
  title: z.string().max(160).nullable(),
  /** The status MiniMax recorded; mapped to a UI status on the server. */
  rawStatus: z.string().max(32),
  createdAtMs: z.number().int().nonnegative(),
  startedAtMs: z.number().int().nonnegative().nullable(),
  updatedAtMs: z.number().int().nonnegative(),
  endedAtMs: z.number().int().nonnegative().nullable(),
  /** Latest confirmed event inside the child session, null when none yet. */
  lastActivityAtMs: z.number().int().nonnegative().nullable(),
  /** Latest confirmed event overall (child activity or task record update). */
  lastEventAtMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().max(64).nullable(),
  /** Only actions newer than the caller's cursor. */
  actions: z.array(actionSchema).max(200),
  /** Highest message row id consumed; 0 when the rows source is unused. */
  cursor: z.number().int().nonnegative(),
  actionsSource: z.enum(["rows", "jsonl", "none"]),
});
export type HostTask = z.infer<typeof hostTaskSchema>;

export const hostContract = defineRpcContract({
  readSubagents: {
    input: z.object({
      /** The parent MiniMax session id BB recorded for the thread. */
      parentSessionId: z.string().min(1).max(128),
      /** taskId → highest message row id already delivered. */
      cursors: z.record(z.string().max(64), z.number().int().nonnegative()),
      maxActions: z.number().int().min(1).max(20),
      maxTasks: z.number().int().min(1).max(50),
      /** MiniMax data directory on the host; empty means `~/.minimax`. */
      dataDir: z.string().max(512).optional(),
    }),
    output: z.object({
      /** False when the logs cannot be read at all (no database, locked, …). */
      available: z.boolean(),
      reason: z
        .enum(["ok", "no-database", "db-error", "parent-session-not-found"])
        .nullable(),
      readAtMs: z.number().int().nonnegative(),
      tasks: z.array(hostTaskSchema).max(50),
      cursors: z.record(z.string().max(64), z.number().int().nonnegative()),
    }),
    // Reads only, never mutates: safe for the daemon to send twice.
    experimental_retryable: true,
  },
});
export type HostContract = typeof hostContract;

export const TASK_STATUSES = [
  "starting",
  "running",
  "completed",
  "error",
  "cancelled",
  "unknown",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const uiTaskSchema = z.object({
  taskId: z.string().min(1).max(64),
  agentName: z.string().max(64).nullable(),
  role: z.string().max(64).nullable(),
  title: z.string().max(160).nullable(),
  status: z.enum(TASK_STATUSES),
  createdAtMs: z.number().int().nonnegative(),
  startedAtMs: z.number().int().nonnegative().nullable(),
  endedAtMs: z.number().int().nonnegative().nullable(),
  lastEventAtMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().max(64).nullable(),
  actions: z.array(actionSchema).max(20),
});
export type UiTask = z.infer<typeof uiTaskSchema>;

export const SNAPSHOT_STATES = ["ok", "pending-binding", "no-logs", "error"] as const;
export type SnapshotState = (typeof SNAPSHOT_STATES)[number];

export const snapshotSchema = z.object({
  state: z.enum(SNAPSHOT_STATES),
  /** A short machine code; the UI turns it into text. Never free-form logs. */
  reason: z.string().max(64).nullable(),
  serverTimeMs: z.number().int().nonnegative(),
  pauseThresholdMs: z.number().int().positive(),
  activeCount: z.number().int().nonnegative(),
  tasks: z.array(uiTaskSchema).max(50),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const threadInput = z.object({ threadId: z.string().min(1).max(64) });

export const rpcContract = defineRpcContract({
  subagents_snapshot: { input: threadInput, output: snapshotSchema },
  subagents_watch: {
    input: threadInput,
    output: z.object({
      watching: z.boolean(),
      pollIntervalMs: z.number().int().positive(),
    }),
  },
  subagents_unwatch: {
    input: threadInput,
    output: z.object({ watching: z.boolean() }),
  },
});
export type RpcContract = typeof rpcContract;
