// Reads MiniMax Code's local state on the machine where it runs, read-only.
//
// Identity chain (every link is an id, never a name, a folder or a timestamp):
//   parent MiniMax session id
//     → local_runtime_background_tasks.owner_session_id (+ kind = 'subagent')
//       → record_json.metadata.childSessionId
//         → local_runtime_sessions.parent_session_id must equal the parent
//           → that child session's own rows / messages.jsonl
//
// A task whose child session does not point back at the parent is reported
// without activity: the panel must never show another thread's work.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Action, HostTask } from "../contract.ts";
import { BoundedIdSet, tailJsonl, type TailState } from "./jsonl-tail.ts";
import {
  classifyExecutionEvent,
  classifyToolCall,
  sanitizeText,
} from "./sanitize.ts";

export type ReadReason = "ok" | "no-database" | "db-error" | "parent-session-not-found";

export interface ReadOptions {
  parentSessionId: string;
  cursors: Record<string, number>;
  maxActions: number;
  maxTasks: number;
  /** MiniMax data directory; defaults to `~/.minimax`. */
  dataDir?: string;
  nowMs?: number;
}

export interface ReadResult {
  available: boolean;
  reason: ReadReason | null;
  readAtMs: number;
  tasks: HostTask[];
  cursors: Record<string, number>;
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

interface TaskRow {
  task_id: string;
  status: string;
  created_at_ms: number;
  updated_at_ms: number;
  ended_at_ms: number | null;
  record_json: string;
}

interface MessageRow {
  id: number;
  created_at_ms: number;
  data_json: string;
}

const ROWS_PAGE = 200;
const MAX_SESSION_DIRS = 4000;
const SESSION_DIR_TTL_MS = 30_000;

const sessionDirCache = new Map<string, { dir: string; atMs: number }>();
const jsonlState = new Map<string, { tail: TailState | null; seen: BoundedIdSet }>();

/** Drops per-task JSONL cursors; called when the host worker is disposed. */
export function resetIncrementalState(): void {
  jsonlState.clear();
  sessionDirCache.clear();
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown, max: number): string | null {
  const text = sanitizeText(value, max);
  return text === "" ? null : text;
}

async function openReadOnly(dbPath: string): Promise<SqliteDatabase | null> {
  try {
    const specifier = "node:sqlite";
    const mod = (await import(specifier)) as {
      DatabaseSync?: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
    };
    if (typeof mod.DatabaseSync !== "function") return null;
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 3000");
    return db;
  } catch {
    return null;
  }
}

/** Actions from one stored message row of a child session. */
export function actionsFromRow(row: MessageRow): Action[] {
  const parsed = parseJsonObject(row.data_json);
  if (parsed === null) return [];
  const atMs = numberOrNull(parsed.timestamp) ?? row.created_at_ms;
  const msgType = parsed.msg_type;

  if (msgType === 3) {
    const inner = parseJsonObject(parsed.msg_content);
    if (inner === null) return [];
    const fact = inner.fact;
    const factStatus =
      typeof fact === "object" && fact !== null
        ? (fact as Record<string, unknown>).status
        : undefined;
    const classified = classifyExecutionEvent(inner.eventType, factStatus);
    if (classified === null) return [];
    return [{ id: `${row.id}:event`, atMs, ...classified }];
  }

  if (msgType === 1) {
    return [{ id: `${row.id}:text`, atMs, kind: "result", ok: true, summary: "Ответ агента" }];
  }

  const calls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
  const actions: Action[] = [];
  calls.forEach((call, index) => {
    if (typeof call !== "object" || call === null) return;
    const record = call as Record<string, unknown>;
    const classified = classifyToolCall(
      record.tool_name,
      record.tool_call_args,
      record.tool_call_status,
    );
    actions.push({ id: `${row.id}:${index}`, atMs, ...classified });
  });
  return actions;
}

/** Actions from one `messages.jsonl` line of a child session. */
export function actionsFromJsonlLine(line: string, atMs: number): { id: string; actions: Action[] } | null {
  const parsed = parseJsonObject(line);
  if (parsed === null) return null;
  const messageId = typeof parsed.message_id === "string" ? parsed.message_id : null;
  if (messageId === null) return null;
  const message = parsed.message;
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  const content = Array.isArray(record.content) ? record.content : [];
  const actions: Action[] = [];
  content.forEach((part, index) => {
    if (typeof part !== "object" || part === null) return;
    const item = part as Record<string, unknown>;
    if (item.type === "toolCall") {
      const args = item.arguments;
      const classified = classifyToolCall(
        item.name,
        typeof args === "string" ? args : JSON.stringify(args ?? null),
        undefined,
      );
      actions.push({ id: `${messageId}:${index}`, atMs, ...classified });
      return;
    }
    if (item.type === "text" && record.role === "assistant") {
      actions.push({
        id: `${messageId}:${index}`,
        atMs,
        kind: "result",
        ok: true,
        summary: "Ответ агента",
      });
    }
  });
  return { id: messageId, actions };
}

function findSessionDir(dataDir: string, sessionId: string): string | null {
  const nowMs = Date.now();
  const cacheKey = (id: string) => JSON.stringify([dataDir, id]);
  const cached = sessionDirCache.get(cacheKey(sessionId));
  if (cached !== undefined && nowMs - cached.atMs < SESSION_DIR_TTL_MS) return cached.dir;

  const root = join(dataDir, "v2", "sessions");
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  let found: string | null = null;

  while (stack.length > 0 && found === null && visited < MAX_SESSION_DIRS) {
    const current = stack.pop();
    if (current === undefined) break;
    visited += 1;
    const manifestPath = join(current.dir, "manifest.json");
    if (existsSync(manifestPath)) {
      const manifest = parseJsonObject(readFileSync(manifestPath, "utf8"));
      const id = manifest?.sessionId;
      if (typeof id === "string") {
        sessionDirCache.set(cacheKey(id), { dir: current.dir, atMs: nowMs });
        if (id === sessionId) found = current.dir;
      }
      continue;
    }
    if (current.depth >= 4) continue;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return found;
}

function readJsonlActions(
  dataDir: string,
  parentSessionId: string,
  taskId: string,
  childSessionId: string,
  maxActions: number,
): { actions: Action[]; atMs: number | null } {
  const dir = findSessionDir(dataDir, childSessionId);
  if (dir === null) return { actions: [], atMs: null };
  const file = join(dir, "messages.jsonl");
  if (!existsSync(file)) return { actions: [], atMs: null };

  const key = JSON.stringify([dataDir, parentSessionId, taskId, childSessionId]);
  const state = jsonlState.get(key) ?? { tail: null, seen: new BoundedIdSet() };
  let result;
  try {
    result = tailJsonl(file, state.tail);
  } catch {
    return { actions: [], atMs: null };
  }
  state.tail = result.state;
  jsonlState.set(key, state);

  const atMs = Math.round(result.state.mtimeMs);
  const actions: Action[] = [];
  for (const line of result.lines) {
    const parsed = actionsFromJsonlLine(line, atMs);
    if (parsed === null) continue;
    if (!state.seen.add(parsed.id)) continue;
    actions.push(...parsed.actions);
  }
  return { actions: actions.slice(-maxActions), atMs };
}

export async function readSubagents(options: ReadOptions): Promise<ReadResult> {
  const nowMs = options.nowMs ?? Date.now();
  const dataDir = resolve(options.dataDir ?? join(homedir(), ".minimax"));
  const empty = (reason: ReadReason): ReadResult => ({
    available: false,
    reason,
    readAtMs: nowMs,
    tasks: [],
    cursors: {},
  });

  const dbPath = join(dataDir, "v2", "sqlite", "runtime-state.sqlite");
  if (!existsSync(dbPath)) return empty("no-database");

  const db = await openReadOnly(dbPath);
  if (db === null) return empty("db-error");

  try {
    const parent = db
      .prepare("select session_id from local_runtime_sessions where session_id = ?")
      .get(options.parentSessionId);
    if (parent === undefined || parent === null) {
      return { available: true, reason: "parent-session-not-found", readAtMs: nowMs, tasks: [], cursors: {} };
    }

    const taskRows = db
      .prepare(
        `select task_id, status, created_at_ms, updated_at_ms, ended_at_ms, record_json
           from local_runtime_background_tasks
          where owner_session_id = ? and kind = 'subagent' and is_deleted = 0
          order by created_at_ms desc
          limit ?`,
      )
      .all(options.parentSessionId, options.maxTasks) as unknown as TaskRow[];

    const childStmt = db.prepare(
      "select parent_session_id from local_runtime_sessions where session_id = ?",
    );
    const rowsAfterStmt = db.prepare(
      `select id, created_at_ms, data_json from local_runtime_message_rows
        where session_id = ? and id > ? order by id asc limit ?`,
    );
    const rowsTailStmt = db.prepare(
      `select id, created_at_ms, data_json from local_runtime_message_rows
        where session_id = ? order by id desc limit ?`,
    );
    const maxRowStmt = db.prepare(
      "select max(created_at_ms) as ts from local_runtime_message_rows where session_id = ?",
    );

    const tasks: HostTask[] = [];
    const cursors: Record<string, number> = {};

    for (const row of taskRows) {
      const record = parseJsonObject(row.record_json);
      const metadata =
        record !== null && typeof record.metadata === "object" && record.metadata !== null
          ? (record.metadata as Record<string, unknown>)
          : {};
      const metaParent = metadata.parentSessionId;
      // Defensive: the row's owner column already matched, so a contradicting
      // record means this task is not ours to show.
      if (typeof metaParent === "string" && metaParent !== options.parentSessionId) continue;

      const childSessionId =
        typeof metadata.childSessionId === "string" ? metadata.childSessionId : null;
      let childVerified = false;
      if (childSessionId !== null) {
        const child = childStmt.get(childSessionId) as { parent_session_id?: string } | undefined;
        childVerified = child?.parent_session_id === options.parentSessionId;
      }

      const previousCursor = options.cursors[row.task_id] ?? 0;
      let cursor = previousCursor;
      let actions: Action[] = [];
      let lastActivityAtMs: number | null = null;
      let actionsSource: HostTask["actionsSource"] = "none";

      if (childVerified && childSessionId !== null) {
        const maxRow = maxRowStmt.get(childSessionId) as { ts?: number | null } | undefined;
        lastActivityAtMs = numberOrNull(maxRow?.ts);

        const rows = (
          previousCursor > 0
            ? rowsAfterStmt.all(childSessionId, previousCursor, ROWS_PAGE)
            : rowsTailStmt.all(childSessionId, ROWS_PAGE)
        ) as unknown as MessageRow[];

        if (rows.length > 0 || lastActivityAtMs !== null) {
          actionsSource = "rows";
          const ordered = previousCursor > 0 ? rows : [...rows].reverse();
          for (const messageRow of ordered) {
            actions.push(...actionsFromRow(messageRow));
            cursor = Math.max(cursor, messageRow.id);
          }
          actions = actions.slice(-options.maxActions);
        } else {
          const fallback = readJsonlActions(
            dataDir,
            options.parentSessionId,
            row.task_id,
            childSessionId,
            options.maxActions,
          );
          if (fallback.actions.length > 0 || fallback.atMs !== null) {
            actionsSource = "jsonl";
            actions = fallback.actions;
            lastActivityAtMs = fallback.atMs;
          }
        }
      }

      const errorCode =
        record !== null && typeof record.lastError === "object" && record.lastError !== null
          ? stringOrNull((record.lastError as Record<string, unknown>).code, 64)
          : null;

      const startedAtMs =
        numberOrNull(record?.startedAt) ?? numberOrNull(row.created_at_ms) ?? null;
      const lastEventAtMs = Math.max(row.updated_at_ms, lastActivityAtMs ?? 0);

      tasks.push({
        taskId: row.task_id,
        agentName: stringOrNull(metadata.agentName ?? metadata.requestedAgentName, 64),
        role: stringOrNull(metadata.canonicalRole, 64),
        title: stringOrNull(record?.description, 160),
        rawStatus: sanitizeText(row.status, 32) || "unknown",
        createdAtMs: row.created_at_ms,
        startedAtMs,
        updatedAtMs: row.updated_at_ms,
        endedAtMs: numberOrNull(row.ended_at_ms),
        lastActivityAtMs,
        lastEventAtMs,
        errorCode,
        actions,
        cursor,
        actionsSource,
      });
      cursors[row.task_id] = cursor;
    }

    return { available: true, reason: "ok", readAtMs: nowMs, tasks, cursors };
  } catch {
    return empty("db-error");
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle that cannot close is harmless.
    }
  }
}

/** Exposed for the CLI doctor: whether the logs on this host can be read. */
export async function probeLogs(dataDir?: string): Promise<{ available: boolean; reason: ReadReason }> {
  const result = await readSubagents({
    parentSessionId: "mvs_00000000000000000000000000000000",
    cursors: {},
    maxActions: 1,
    maxTasks: 1,
    ...(dataDir === undefined ? {} : { dataDir }),
  });
  const reason = result.reason ?? "db-error";
  return { available: result.available, reason: reason === "parent-session-not-found" ? "ok" : reason };
}
