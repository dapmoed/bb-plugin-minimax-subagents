// Tests for the parts that decide what the panel is allowed to show:
// identifier binding, incremental reads, sanitization and status mapping.
//
// Run with `npm test` (node --test). No MiniMax installation is required: the
// reader runs against a temporary fixture database and fixture JSONL files.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { actionsFromJsonlLine, actionsFromRow, readSubagents } from "../lib/minimax-logs.ts";
import { BoundedIdSet, tailJsonl } from "../lib/jsonl-tail.ts";
import { classifyToolCall, sanitizeText } from "../lib/sanitize.ts";
import { isPaused, mapRawStatus, resolveStatus } from "../lib/status.ts";

const PARENT = "mvs_11111111111111111111111111111111";
const OTHER = "mvs_22222222222222222222222222222222";
const CHILD = "mvs_33333333333333333333333333333333";
const FOREIGN_CHILD = "mvs_44444444444444444444444444444444";
const NOW = 1_800_000_000_000;

function toolCallRow(id: number, atMs: number, tool: string, args: unknown, status: number) {
  return {
    id,
    created_at_ms: atMs,
    data_json: JSON.stringify({
      msg_id: `m${id}`,
      msg_type: 2,
      timestamp: atMs,
      role: "assistant",
      tool_calls: [
        {
          tool_name: tool,
          tool_call_id: `call_${id}`,
          tool_call_status: status,
          tool_call_args: JSON.stringify(args),
          tool_call_result_data: JSON.stringify({ content: [{ type: "text", text: "SECRET STDOUT" }] }),
        },
      ],
    }),
  };
}

function eventRow(id: number, atMs: number, status: string) {
  return {
    id,
    created_at_ms: atMs,
    data_json: JSON.stringify({
      msg_id: `e${id}`,
      msg_type: 3,
      timestamp: atMs,
      msg_content: JSON.stringify({
        eventType: "subagent.execution",
        fact: { eventType: "subagent.execution", status, child_session_id: CHILD },
      }),
    }),
  };
}

function makeFixture(): { dataDir: string; cleanup: () => void; insertRow: (sessionId: string, row: { id: number; created_at_ms: number; data_json: string }) => void } {
  const dataDir = mkdtempSync(join(tmpdir(), "minimax-subagents-"));
  const dbDir = join(dataDir, "v2", "sqlite");
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, "runtime-state.sqlite"));
  db.exec(`
    CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT);
    CREATE TABLE local_runtime_background_tasks (
      task_id TEXT PRIMARY KEY, owner_session_id TEXT, kind TEXT, status TEXT,
      created_at_ms INTEGER, updated_at_ms INTEGER, ended_at_ms INTEGER,
      record_json TEXT, is_deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE local_runtime_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_at_ms INTEGER, data_json TEXT
    );
  `);
  const insertSession = db.prepare(
    "insert into local_runtime_sessions (session_id, parent_session_id) values (?, ?)",
  );
  insertSession.run(PARENT, null);
  insertSession.run(OTHER, null);
  insertSession.run(CHILD, PARENT);
  insertSession.run(FOREIGN_CHILD, OTHER);

  const insertTask = db.prepare(
    `insert into local_runtime_background_tasks
       (task_id, owner_session_id, kind, status, created_at_ms, updated_at_ms, ended_at_ms, record_json, is_deleted)
     values (?, ?, 'subagent', ?, ?, ?, ?, ?, 0)`,
  );
  const record = (metadata: Record<string, unknown>, description: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ description, metadata, ...extra });

  insertTask.run(
    "bg_ours",
    PARENT,
    "running",
    NOW - 600_000,
    NOW - 30_000,
    null,
    record(
      { parentSessionId: PARENT, childSessionId: CHILD, agentName: "verifier", canonicalRole: "verifier" },
      "Review Task 0.5",
    ),
  );
  insertTask.run(
    "bg_foreign_child",
    PARENT,
    "running",
    NOW - 500_000,
    NOW - 20_000,
    null,
    record({ parentSessionId: PARENT, childSessionId: FOREIGN_CHILD, agentName: "worker" }, "Other thread work"),
  );
  insertTask.run(
    "bg_other_thread",
    OTHER,
    "running",
    NOW - 400_000,
    NOW - 10_000,
    null,
    record({ parentSessionId: OTHER, childSessionId: FOREIGN_CHILD, agentName: "worker" }, "Not ours"),
  );

  const insertRow = db.prepare(
    "insert into local_runtime_message_rows (id, session_id, created_at_ms, data_json) values (?, ?, ?, ?)",
  );
  const add = (sessionId: string, row: { id: number; created_at_ms: number; data_json: string }) => {
    insertRow.run(row.id, sessionId, row.created_at_ms, row.data_json);
  };
  return {
    dataDir,
    insertRow: add,
    cleanup: () => {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("status mapping: only explicit signals decide the outcome", () => {
  assert.equal(mapRawStatus("succeeded"), "completed");
  assert.equal(mapRawStatus("failed"), "error");
  assert.equal(mapRawStatus("canceled"), "cancelled");
  assert.equal(mapRawStatus("running"), "running");
  assert.equal(mapRawStatus("weird-new-status"), "unknown");

  const young = resolveStatus({
    rawStatus: "running",
    lastActivityAtMs: null,
    createdAtMs: NOW - 5_000,
    nowMs: NOW,
  });
  assert.equal(young, "starting");

  const active = resolveStatus({
    rawStatus: "running",
    lastActivityAtMs: NOW - 1_000,
    createdAtMs: NOW - 600_000,
    nowMs: NOW,
  });
  assert.equal(active, "running");
});

test("a long pause stays a pause, never an error", () => {
  const threshold = 5 * 60_000;
  assert.equal(isPaused("running", NOW, NOW - 28 * 60_000, threshold), true);
  assert.equal(isPaused("running", NOW, NOW - 60_000, threshold), false);
  // Finished tasks are not "paused", and silence never invents an error.
  assert.equal(isPaused("completed", NOW, NOW - 28 * 60_000, threshold), false);
  assert.equal(isPaused("running", NOW, null, threshold), false);
});

test("tool calls are classified without leaking arguments or output", () => {
  const read = classifyToolCall(
    "read",
    JSON.stringify({ path: "/Users/me/secret-project/src/config.ts" }),
    2,
  );
  assert.equal(read.kind, "read");
  assert.equal(read.summary, "read: config.ts");

  const edit = classifyToolCall("write", JSON.stringify({ file_path: "/tmp/a/b/out.txt" }), 2);
  assert.equal(edit.kind, "edit");
  assert.equal(edit.summary, "write: out.txt");

  const command = classifyToolCall(
    "bash",
    JSON.stringify({ command: "cd /Users/me/secret && npm run build --token=abc" }),
    2,
  );
  assert.equal(command.kind, "command");
  assert.equal(command.summary, "cd");

  const testRun = classifyToolCall("bash", JSON.stringify({ command: "vitest run tests/" }), 2);
  assert.equal(testRun.kind, "test");
  assert.equal(testRun.summary, "vitest");

  const failed = classifyToolCall("bash", JSON.stringify({ command: "npm test" }), 3);
  assert.equal(failed.kind, "error");
  assert.equal(failed.ok, false);

  const serialized = JSON.stringify([read, edit, command, testRun, failed]);
  assert.equal(serialized.includes("secret"), false);
  assert.equal(serialized.includes("token"), false);
  assert.equal(serialized.includes("/Users/"), false);
});

test("sanitizeText strips control characters and truncates", () => {
  assert.equal(sanitizeText("a\nb\tc", 10), "a b c");
  assert.equal(sanitizeText("abcdefghij", 5), "abcd…");
  assert.equal(sanitizeText(42, 5), "");
});

test("row actions: tool calls, results and explicit execution events", () => {
  const calls = actionsFromRow(toolCallRow(7, NOW, "read", { path: "/x/y/file.ts" }, 2));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.kind, "read");

  const started = actionsFromRow(eventRow(8, NOW, "started"));
  assert.equal(started[0]?.kind, "other");
  const failed = actionsFromRow(eventRow(9, NOW, "failed"));
  assert.equal(failed[0]?.kind, "error");
  const completed = actionsFromRow(eventRow(10, NOW, "completed"));
  assert.equal(completed[0]?.kind, "result");

  const broken = actionsFromRow({ id: 11, created_at_ms: NOW, data_json: "{not json" });
  assert.deepEqual(broken, []);
});

test("jsonl tail: partial lines, rotation and repeated events", () => {
  const dir = mkdtempSync(join(tmpdir(), "minimax-tail-"));
  const file = join(dir, "messages.jsonl");
  try {
    writeFileSync(file, '{"message_id":"a","message":{"role":"assistant","content":[]}}\n');
    const first = tailJsonl(file, null);
    assert.equal(first.lines.length, 1);

    // A half-written line must not be consumed.
    appendFileSync(file, '{"message_id":"b","mess');
    const partial = tailJsonl(file, first.state);
    assert.equal(partial.lines.length, 0);
    assert.equal(partial.state.offset, first.state.offset);

    appendFileSync(file, 'age":{"role":"assistant","content":[]}}\n');
    const completed = tailJsonl(file, partial.state);
    assert.equal(completed.lines.length, 1);
    assert.match(completed.lines[0] ?? "", /"message_id":"b"/);

    // Nothing new: no lines, offset unchanged.
    const idle = tailJsonl(file, completed.state);
    assert.equal(idle.lines.length, 0);

    // Rotation: the file is replaced by a shorter one.
    writeFileSync(file, '{"message_id":"c","message":{"role":"assistant","content":[]}}\n');
    const rotated = tailJsonl(file, idle.state);
    assert.equal(rotated.rotated, true);
    assert.equal(rotated.lines.length, 1);

    // Repeated ids are dropped by the bounded set.
    const seen = new BoundedIdSet(2);
    assert.equal(seen.add("a"), true);
    assert.equal(seen.add("a"), false);
    assert.equal(seen.add("b"), true);
    assert.equal(seen.add("c"), true);
    assert.equal(seen.add("a"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jsonl line actions carry only safe summaries", () => {
  const line = JSON.stringify({
    message_id: "m1",
    turn_id: "t1",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test --secret" } },
        { type: "text", text: "final answer body" },
      ],
    },
  });
  const parsed = actionsFromJsonlLine(line, NOW);
  assert.ok(parsed !== null);
  assert.equal(parsed.actions.length, 2);
  const serialized = JSON.stringify(parsed.actions);
  assert.equal(serialized.includes("private reasoning"), false);
  assert.equal(serialized.includes("final answer body"), false);
  assert.equal(serialized.includes("secret"), false);
});

test("reader binds by identifier and never shows another thread's work", async () => {
  const fixture = makeFixture();
  try {
    fixture.insertRow(CHILD, toolCallRow(1, NOW - 20_000, "read", { path: "/proj/src/a.ts" }, 2));
    fixture.insertRow(CHILD, toolCallRow(2, NOW - 15_000, "bash", { command: "vitest run" }, 2));
    fixture.insertRow(CHILD, toolCallRow(3, NOW - 10_000, "read", { path: "/proj/src/b.ts" }, 3));
    fixture.insertRow(CHILD, eventRow(4, NOW - 5_000, "started"));
    fixture.insertRow(FOREIGN_CHILD, toolCallRow(5, NOW - 1_000, "read", { path: "/other/secret.ts" }, 2));

    const result = await readSubagents({
      parentSessionId: PARENT,
      cursors: {},
      maxActions: 6,
      maxTasks: 10,
      dataDir: fixture.dataDir,
      nowMs: NOW,
    });

    assert.equal(result.available, true);
    assert.equal(result.reason, "ok");
    const ids = result.tasks.map((task) => task.taskId).sort();
    assert.deepEqual(ids, ["bg_foreign_child", "bg_ours"]);

    const ours = result.tasks.find((task) => task.taskId === "bg_ours");
    assert.ok(ours !== undefined);
    assert.equal(ours.agentName, "verifier");
    assert.equal(ours.title, "Review Task 0.5");
    assert.equal(ours.actionsSource, "rows");
    assert.equal(ours.actions.length, 4);
    assert.equal(ours.cursor, 4);
    assert.equal(ours.lastActivityAtMs, NOW - 5_000);
    assert.equal(ours.lastEventAtMs, Math.max(NOW - 30_000, NOW - 5_000));

    // The task whose child session belongs to another parent shows no activity.
    const foreign = result.tasks.find((task) => task.taskId === "bg_foreign_child");
    assert.ok(foreign !== undefined);
    assert.equal(foreign.actionsSource, "none");
    assert.deepEqual(foreign.actions, []);
    assert.equal(foreign.lastActivityAtMs, null);

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("secret.ts"), false);
    assert.equal(serialized.includes("SECRET STDOUT"), false);

    // Incremental: with the cursor, nothing is delivered twice.
    const second = await readSubagents({
      parentSessionId: PARENT,
      cursors: result.cursors,
      maxActions: 6,
      maxTasks: 10,
      dataDir: fixture.dataDir,
      nowMs: NOW,
    });
    const oursAgain = second.tasks.find((task) => task.taskId === "bg_ours");
    assert.deepEqual(oursAgain?.actions, []);
    assert.equal(oursAgain?.cursor, 4);

    // New rows arrive on the next read.
    fixture.insertRow(CHILD, toolCallRow(6, NOW - 1_000, "write", { path: "/proj/src/c.ts" }, 2));
    const third = await readSubagents({
      parentSessionId: PARENT,
      cursors: second.cursors,
      maxActions: 6,
      maxTasks: 10,
      dataDir: fixture.dataDir,
      nowMs: NOW,
    });
    const oursThird = third.tasks.find((task) => task.taskId === "bg_ours");
    assert.equal(oursThird?.actions.length, 1);
    assert.equal(oursThird?.actions[0]?.kind, "edit");
    assert.equal(oursThird?.cursor, 6);
  } finally {
    fixture.cleanup();
  }
});

test("unknown parent session is an unconfirmed binding, not a guess", async () => {
  const fixture = makeFixture();
  try {
    const result = await readSubagents({
      parentSessionId: "mvs_99999999999999999999999999999999",
      cursors: {},
      maxActions: 6,
      maxTasks: 10,
      dataDir: fixture.dataDir,
      nowMs: NOW,
    });
    assert.equal(result.available, true);
    assert.equal(result.reason, "parent-session-not-found");
    assert.deepEqual(result.tasks, []);
  } finally {
    fixture.cleanup();
  }
});

test("missing logs are reported as unavailable", async () => {
  const empty = mkdtempSync(join(tmpdir(), "minimax-empty-"));
  try {
    const result = await readSubagents({
      parentSessionId: PARENT,
      cursors: {},
      maxActions: 6,
      maxTasks: 10,
      dataDir: empty,
      nowMs: NOW,
    });
    assert.equal(result.available, false);
    assert.equal(result.reason, "no-database");
    assert.deepEqual(result.tasks, []);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("JSONL caches and cursors stay inside the selected data directory", async () => {
  const first = makeFixture();
  const second = makeFixture();
  const log = (dataDir: string, fileName: string) => {
    const dir = join(dataDir, "v2", "sessions", "child");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ sessionId: CHILD }));
    const file = join(dir, "messages.jsonl");
    writeFileSync(file, message("same-id", fileName));
    return file;
  };
  function message(id: string, fileName: string) {
    return JSON.stringify({
      message_id: id,
      message: { role: "assistant", content: [
        { type: "toolCall", name: "read", arguments: { path: fileName } },
      ] },
    }) + "\n";
  }
  const read = async (dataDir: string) => {
    const result = await readSubagents({
      parentSessionId: PARENT,
      cursors: {},
      maxActions: 5,
      maxTasks: 10,
      dataDir,
      nowMs: NOW,
    });
    assert.equal(result.reason, "ok");
    return result.tasks.find((task) => task.taskId === "bg_ours")?.actions.map((action) => action.summary);
  };
  try {
    const firstLog = log(first.dataDir, "first.ts");
    log(second.dataDir, "second.ts");
    assert.deepEqual(await read(first.dataDir), ["read: first.ts"]);
    appendFileSync(firstLog, message("first-extra", "first-extra.ts"));

    // Identical session, task, and message IDs in distinct local stores must
    // neither reuse the first store's cached path nor share deduplication.
    assert.deepEqual(await read(second.dataDir), ["read: second.ts"]);
    assert.deepEqual(await read(first.dataDir), ["read: first-extra.ts"]);
    assert.deepEqual(await read(second.dataDir), []);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
