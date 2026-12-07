// bb-plugin-minimax-subagents — backend entry.
//
// The server never reads MiniMax's files itself. It resolves which MiniMax
// session belongs to a BB thread, asks the plugin's host entry (running on the
// machine where MiniMax runs) for that session's `task` runs, merges the answer
// into a bounded per-thread state and hands the UI a small status payload.
//
// Binding is by identifier only:
//   BB thread → thread/identity event → providerThreadId (a MiniMax session id)
// The host then checks that id against MiniMax's own tables. A thread without a
// confirmed binding shows "Ожидается привязка" and never another thread's work.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  hostContract,
  rpcContract,
  type Action,
  type HostTask,
  type Snapshot,
  type SnapshotState,
  type UiTask,
} from "./contract.ts";
import { UPDATE_CHANNEL } from "./lib/channel.ts";
import { isActiveStatus, resolveStatus } from "./lib/status.ts";

/** MiniMax session ids look like `mvs_<32 hex>`. Anything else is not ours. */
const MINIMAX_SESSION_ID = /^mvs_[0-9a-f]{32}$/i;
const BINDING_TTL_MS = 10_000;
const MAX_TRACKED_TASKS = 50;

interface TaskState {
  actions: Action[];
  seen: Set<string>;
  cursor: number;
  lastActivityAtMs: number | null;
}

interface Binding {
  providerThreadId: string;
  hostId: string;
  checkedAtMs: number;
}

interface ThreadState {
  binding: Binding | null;
  tasks: Map<string, TaskState>;
  snapshot: Snapshot | null;
  digest: string;
  watchers: number;
  timer: ReturnType<typeof setTimeout> | null;
  refreshing: Promise<Snapshot> | null;
}

interface BindingFailure {
  ok: false;
  state: SnapshotState;
  reason: string;
}

interface BindingSuccess extends Binding {
  ok: true;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    pollIntervalMs: {
      type: "number",
      label: "Интервал обновления, мс",
      default: 2000,
      experimental_schema: z.number().int().min(500).max(30000),
    },
    pauseThresholdMinutes: {
      type: "number",
      label: "Считать паузой без событий, минут",
      default: 5,
      experimental_schema: z.number().int().min(1).max(240),
    },
    maxActions: {
      type: "number",
      label: "Действий в раскрытой задаче",
      default: 6,
      experimental_schema: z.number().int().min(1).max(20),
    },
    minimaxDataDir: {
      type: "string",
      label: "Каталог данных MiniMax (пусто — ~/.minimax)",
      default: "",
    },
  });
  const { pollIntervalMs, pauseThresholdMinutes, maxActions, minimaxDataDir } =
    await settings.get();
  const pauseThresholdMs = Math.round(pauseThresholdMinutes * 60_000);

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const threads = new Map<string, ThreadState>();

  function stateFor(threadId: string): ThreadState {
    const existing = threads.get(threadId);
    if (existing !== undefined) return existing;
    const created: ThreadState = {
      binding: null,
      tasks: new Map(),
      snapshot: null,
      digest: "",
      watchers: 0,
      timer: null,
      refreshing: null,
    };
    threads.set(threadId, created);
    return created;
  }

  function emptySnapshot(state: SnapshotState, reason: string, nowMs: number): Snapshot {
    return {
      state,
      reason,
      serverTimeMs: nowMs,
      pauseThresholdMs,
      activeCount: 0,
      tasks: [],
    };
  }

  async function resolveBinding(
    threadId: string,
    state: ThreadState,
  ): Promise<BindingSuccess | BindingFailure> {
    const nowMs = Date.now();
    const cached = state.binding;
    if (cached !== null && nowMs - cached.checkedAtMs < BINDING_TTL_MS) {
      return { ok: true, ...cached };
    }

    let thread;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch {
      return { ok: false, state: "pending-binding", reason: "thread-unavailable" };
    }
    if (thread === null || thread === undefined) {
      return { ok: false, state: "pending-binding", reason: "thread-unavailable" };
    }

    const providerId = typeof thread.providerId === "string" ? thread.providerId : "";
    if (!/minimax/i.test(providerId)) {
      return { ok: false, state: "pending-binding", reason: "provider-not-minimax" };
    }

    let identity: string | null = null;
    try {
      const events = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/identity"],
        order: "desc",
        limit: "10",
      });
      for (const event of events) {
        if (event.type !== "thread/identity") continue;
        const data = event.data as { providerThreadId?: unknown };
        if (typeof data.providerThreadId === "string") {
          identity = data.providerThreadId;
          break;
        }
      }
    } catch {
      return { ok: false, state: "pending-binding", reason: "identity-unavailable" };
    }

    if (identity === null) {
      return { ok: false, state: "pending-binding", reason: "no-identity-event" };
    }
    if (!MINIMAX_SESSION_ID.test(identity)) {
      return { ok: false, state: "pending-binding", reason: "identity-not-minimax-session" };
    }

    const environmentId = thread.environmentId;
    if (typeof environmentId !== "string" || environmentId === "") {
      return { ok: false, state: "no-logs", reason: "no-environment" };
    }
    let hostId: string;
    try {
      const environment = await bb.sdk.environments.get({ environmentId });
      if (typeof environment.hostId !== "string" || environment.hostId === "") {
        return { ok: false, state: "no-logs", reason: "no-host" };
      }
      hostId = environment.hostId;
    } catch {
      return { ok: false, state: "no-logs", reason: "no-host" };
    }

    const binding: Binding = { providerThreadId: identity, hostId, checkedAtMs: nowMs };
    state.binding = binding;
    return { ok: true, ...binding };
  }

  function mergeTask(state: ThreadState, task: HostTask): TaskState {
    const existing = state.tasks.get(task.taskId);
    const taskState: TaskState = existing ?? {
      actions: [],
      seen: new Set<string>(),
      cursor: 0,
      lastActivityAtMs: null,
    };
    for (const action of task.actions) {
      if (taskState.seen.has(action.id)) continue;
      taskState.seen.add(action.id);
      taskState.actions.push(action);
    }
    if (taskState.actions.length > maxActions) {
      taskState.actions = taskState.actions.slice(-maxActions);
      const kept = new Set(taskState.actions.map((action) => action.id));
      taskState.seen = kept;
    }
    taskState.cursor = Math.max(taskState.cursor, task.cursor);
    taskState.lastActivityAtMs =
      task.lastActivityAtMs === null
        ? taskState.lastActivityAtMs
        : Math.max(taskState.lastActivityAtMs ?? 0, task.lastActivityAtMs);
    state.tasks.set(task.taskId, taskState);
    return taskState;
  }

  function toUiTask(task: HostTask, taskState: TaskState, nowMs: number): UiTask {
    return {
      taskId: task.taskId,
      agentName: task.agentName,
      role: task.role,
      title: task.title,
      status: resolveStatus({
        rawStatus: task.rawStatus,
        lastActivityAtMs: taskState.lastActivityAtMs,
        createdAtMs: task.createdAtMs,
        nowMs,
      }),
      createdAtMs: task.createdAtMs,
      startedAtMs: task.startedAtMs,
      endedAtMs: task.endedAtMs,
      lastEventAtMs: task.lastEventAtMs,
      errorCode: task.errorCode,
      actions: taskState.actions.slice(-maxActions),
    };
  }

  function orderTasks(tasks: UiTask[]): UiTask[] {
    const active = tasks.filter((task) => isActiveStatus(task.status));
    const finished = tasks.filter((task) => !isActiveStatus(task.status));
    const byCreated = (a: UiTask, b: UiTask) => b.createdAtMs - a.createdAtMs;
    const byEnded = (a: UiTask, b: UiTask) => (b.endedAtMs ?? b.createdAtMs) - (a.endedAtMs ?? a.createdAtMs);
    return [...active.sort(byCreated), ...finished.sort(byEnded)].slice(0, MAX_TRACKED_TASKS);
  }

  function digestOf(tasks: UiTask[]): string {
    return JSON.stringify(
      tasks.map((task) => [
        task.taskId,
        task.status,
        task.lastEventAtMs,
        task.errorCode,
        task.actions.map((action) => action.id),
      ]),
    );
  }

  async function computeSnapshot(threadId: string, state: ThreadState): Promise<Snapshot> {
    const nowMs = Date.now();
    const binding = await resolveBinding(threadId, state);
    if (!binding.ok) {
      return emptySnapshot(binding.state, binding.reason, nowMs);
    }

    const cursors: Record<string, number> = {};
    for (const [taskId, taskState] of state.tasks) cursors[taskId] = taskState.cursor;

    let result;
    try {
      result = await host.call(
        "readSubagents",
        {
          parentSessionId: binding.providerThreadId,
          cursors,
          maxActions,
          maxTasks: MAX_TRACKED_TASKS,
          ...(minimaxDataDir === "" ? {} : { dataDir: minimaxDataDir }),
        },
        { hostId: binding.hostId },
      );
    } catch (error) {
      bb.log.warn(
        `host read failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return emptySnapshot("no-logs", "host-unavailable", nowMs);
    }

    if (!result.available) {
      return emptySnapshot("no-logs", result.reason ?? "db-error", nowMs);
    }
    if (result.reason === "parent-session-not-found") {
      // The session id exists in BB but not in MiniMax's own state: the link is
      // unconfirmed, so nothing is shown.
      return emptySnapshot("pending-binding", "parent-session-not-found", nowMs);
    }

    const seen = new Set<string>();
    const uiTasks: UiTask[] = [];
    for (const task of result.tasks) {
      seen.add(task.taskId);
      uiTasks.push(toUiTask(task, mergeTask(state, task), nowMs));
    }
    for (const taskId of [...state.tasks.keys()]) {
      if (!seen.has(taskId)) state.tasks.delete(taskId);
    }

    const ordered = orderTasks(uiTasks);
    return {
      state: "ok",
      reason: null,
      serverTimeMs: nowMs,
      pauseThresholdMs,
      activeCount: ordered.filter((task) => isActiveStatus(task.status)).length,
      tasks: ordered,
    };
  }

  function publish(threadId: string, state: ThreadState, snapshot: Snapshot): Snapshot {
    const digest = digestOf(snapshot.tasks);
    const changed = digest !== state.digest || snapshot.state !== (state.snapshot?.state ?? "");
    state.snapshot = snapshot;
    state.digest = digest;
    if (changed && state.watchers > 0) {
      bb.realtime.publish(UPDATE_CHANNEL, { threadId });
    }
    return snapshot;
  }

  function refresh(threadId: string): Promise<Snapshot> {
    const state = stateFor(threadId);
    if (state.refreshing !== null) return state.refreshing;
    const run = computeSnapshot(threadId, state)
      .then((snapshot) => publish(threadId, state, snapshot))
      .catch((error: unknown) => {
        bb.log.warn(
          `snapshot failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return emptySnapshot("error", "internal-error", Date.now());
      })
      .finally(() => {
        state.refreshing = null;
      });
    state.refreshing = run;
    return run;
  }

  function stopPoller(state: ThreadState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  function ensurePoller(threadId: string): void {
    const state = stateFor(threadId);
    if (state.timer !== null) return;
    const tick = () => {
      state.timer = null;
      if (state.watchers <= 0) return;
      void refresh(threadId).finally(() => {
        if (state.watchers > 0 && state.timer === null) {
          state.timer = setTimeout(tick, pollIntervalMs);
        }
      });
    };
    state.timer = setTimeout(tick, pollIntervalMs);
  }

  bb.rpc.register(rpcContract, {
    subagents_snapshot: ({ threadId }) => refresh(threadId),
    subagents_watch: ({ threadId }) => {
      const state = stateFor(threadId);
      state.watchers += 1;
      ensurePoller(threadId);
      return { watching: true, pollIntervalMs };
    },
    subagents_unwatch: ({ threadId }) => {
      const state = stateFor(threadId);
      state.watchers = Math.max(0, state.watchers - 1);
      if (state.watchers === 0) {
        stopPoller(state);
        threads.delete(threadId);
      }
      return { watching: state.watchers > 0 };
    },
  });

  const usage = [
    "Usage:",
    "  bb minimax-subagents status --thread <thread-id> [--json]",
    "  bb minimax-subagents doctor [--json]",
  ].join("\n");

  function formatSnapshot(snapshot: Snapshot): string {
    if (snapshot.state === "pending-binding") {
      return `Ожидается привязка (${snapshot.reason ?? "unknown"}). Задачи не показаны.`;
    }
    if (snapshot.state !== "ok") {
      return `Журналы недоступны (${snapshot.reason ?? "unknown"}).`;
    }
    if (snapshot.tasks.length === 0) return "Сабагенты не запускались.";
    return snapshot.tasks
      .map((task) => {
        const name = task.agentName ?? task.role ?? "сабагент";
        const title = task.title === null ? "" : ` — ${task.title}`;
        const last =
          task.lastEventAtMs === null
            ? "нет событий"
            : `последнее событие ${new Date(task.lastEventAtMs).toLocaleTimeString("ru-RU")}`;
        return `${task.status.padEnd(9)} ${name}${title} (${last})`;
      })
      .join("\n");
  }

  bb.cli.register({
    name: "minimax-subagents",
    summary: "Показать нативные сабагенты MiniMax Code у треда BB",
    commands: [
      {
        name: "status",
        summary: "Статус сабагентов треда",
        usage: "bb minimax-subagents status --thread <thread-id> [--json]",
      },
      { name: "doctor", summary: "Проверить доступность журналов", usage: "bb minimax-subagents doctor [--json]" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const rest = argv.filter((arg) => arg !== "--json");
      const command = rest[0];
      const threadFlag = rest.indexOf("--thread");
      const threadId = threadFlag === -1 ? undefined : rest[threadFlag + 1];

      if (command === undefined || command === "help" || command === "--help") {
        return { exitCode: 0, stdout: usage };
      }

      if (command === "status") {
        if (threadId === undefined) return { exitCode: 1, stderr: usage };
        const snapshot = await refresh(threadId);
        return {
          exitCode: 0,
          stdout: json ? JSON.stringify(snapshot) : formatSnapshot(snapshot),
        };
      }

      if (command === "doctor") {
        const config = await bb.sdk.system.config();
        const hostId = config.primaryHostId;
        if (hostId === null) {
          const payload = { available: false, reason: "no-primary-host" };
          return { exitCode: 1, stdout: json ? JSON.stringify(payload) : "Нет локального хоста." };
        }
        try {
          const result = await host.call(
            "readSubagents",
            {
              parentSessionId: "mvs_00000000000000000000000000000000",
              cursors: {},
              maxActions: 1,
              maxTasks: 1,
              ...(minimaxDataDir === "" ? {} : { dataDir: minimaxDataDir }),
            },
            { hostId },
          );
          const payload = {
            available: result.available,
            reason: result.reason === "parent-session-not-found" ? "ok" : result.reason,
          };
          return {
            exitCode: result.available ? 0 : 1,
            stdout: json
              ? JSON.stringify(payload)
              : result.available
                ? "Журналы MiniMax читаются."
                : `Журналы недоступны (${payload.reason}).`,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            exitCode: 1,
            stdout: json ? JSON.stringify({ available: false, reason: "host-unavailable" }) : `Хост недоступен: ${message}`,
          };
        }
      }

      return { exitCode: 1, stderr: usage };
    },
  });

  bb.onDispose(() => {
    for (const state of threads.values()) stopPoller(state);
    threads.clear();
    bb.log.info("disposed");
  });
}
