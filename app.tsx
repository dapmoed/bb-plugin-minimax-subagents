// bb-plugin-minimax-subagents — frontend entry.
//
// Two surfaces:
//   - a thread-header button that shows how many native MiniMax subagents are
//     working right now and opens the side panel;
//   - the side panel itself: one row per `task` run with its status, how long
//     it has been running, when the last confirmed event arrived, and a
//     compact list of the latest actions when expanded.
//
// The panel holds no durable state: the server keeps it, and every value shown
// here comes from the server's sanitized snapshot.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_useTabVisible,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ActionKind,
  RpcContract,
  Snapshot,
  SnapshotState,
  TaskStatus,
  UiTask,
} from "./contract.ts";
import { parseUpdateSignal, UPDATE_CHANNEL } from "./lib/channel.ts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const STATUS_LABEL: Record<TaskStatus, string> = {
  starting: "Запускается",
  running: "Работает",
  completed: "Завершён",
  error: "Ошибка",
  cancelled: "Отменён",
  unknown: "Статус неизвестен",
};

const STATUS_TONE: Record<TaskStatus, string> = {
  starting: "text-muted-foreground",
  running: "text-foreground",
  completed: "text-muted-foreground",
  error: "text-destructive",
  cancelled: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

const ACTION_LABEL: Record<ActionKind, string> = {
  read: "Чтение",
  edit: "Изменение файла",
  command: "Команда",
  test: "Тест",
  result: "Результат",
  error: "Ошибка",
  other: "Прочее",
};

const REASON_LABEL: Record<string, string> = {
  "no-identity-event": "BB ещё не записал сессию MiniMax для этого треда.",
  "identity-not-minimax-session": "Идентификатор сессии не похож на MiniMax.",
  "provider-not-minimax": "Тред работает не через провайдера MiniMax.",
  "parent-session-not-found": "Сессия MiniMax не найдена в его журналах.",
  "thread-unavailable": "Тред недоступен.",
  "identity-unavailable": "Не удалось прочитать события треда.",
  "no-environment": "У треда нет окружения.",
  "no-host": "Не удалось определить хост окружения.",
  "host-unavailable": "Хост с журналами MiniMax не ответил.",
  "no-database": "База журналов MiniMax не найдена.",
  "db-error": "База журналов MiniMax недоступна.",
  "internal-error": "Внутренняя ошибка плагина.",
};

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} с`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ч ${String(minutes % 60).padStart(2, "0")} мин`;
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Ticking clock so "нет новых событий N минут" stays honest while idle. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

interface Summary {
  active: number;
  state: SnapshotState | "loading";
  hint: string;
}

function summaryOf(snapshot: Snapshot): Summary {
  if (snapshot.state === "pending-binding") {
    return { active: 0, state: snapshot.state, hint: "Ожидается привязка" };
  }
  if (snapshot.state !== "ok") {
    return { active: 0, state: snapshot.state, hint: "Журналы недоступны" };
  }
  return {
    active: snapshot.activeCount,
    state: "ok",
    hint:
      snapshot.activeCount > 0
        ? `Активных задач: ${snapshot.activeCount}`
        : "Активных задач нет",
  };
}

interface SubagentsState {
  snapshot: Snapshot | null;
  error: string | null;
  loading: boolean;
  /** Server clock, so elapsed and idle times do not drift with the client. */
  nowMs: number;
  refetch: () => void;
}

/**
 * Watches one thread while the caller is mounted. The server starts polling
 * the host on `subagents_watch` and stops it when the last watcher leaves, so
 * closing the panel releases the subscription.
 */
function useSubagents(threadId: string, enabled: boolean): SubagentsState {
  const rpc = useRpc<RpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const offsetRef = useRef(0);
  const clientNow = useNow(30_000);

  const refetch = useCallback(() => {
    rpc.call("subagents_snapshot", { threadId }).then(
      (result) => {
        offsetRef.current = result.serverTimeMs - Date.now();
        setSnapshot(result);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      },
    );
  }, [rpc, threadId]);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    void rpc.call("subagents_watch", { threadId }).catch(() => undefined);
    refetch();
    const timer = setInterval(refetch, 15_000);
    return () => {
      clearInterval(timer);
      void rpc.call("subagents_unwatch", { threadId }).catch(() => undefined);
    };
  }, [rpc, threadId, enabled, refetch]);

  useRealtime(UPDATE_CHANNEL, (payload) => {
    const signal = parseUpdateSignal(payload);
    if (signal !== null && signal.threadId === threadId && enabled) refetch();
  });

  return { snapshot, error, loading, nowMs: clientNow + offsetRef.current, refetch };
}

/** Per-thread counts for the header buttons of every thread header on screen. */
function useHeaderSummaries(threadIds: readonly string[]): Map<string, Summary> {
  const rpc = useRpc<RpcContract>();
  const [summaries, setSummaries] = useState<Record<string, Summary>>({});
  const key = useMemo(() => [...new Set(threadIds)].sort().join(","), [threadIds]);
  const ids = useMemo(() => (key === "" ? [] : key.split(",")), [key]);

  const fetchOne = useCallback(
    (threadId: string) => {
      rpc.call("subagents_snapshot", { threadId }).then(
        (snapshot) => {
          setSummaries((previous) => ({ ...previous, [threadId]: summaryOf(snapshot) }));
        },
        () => {
          setSummaries((previous) => ({
            ...previous,
            [threadId]: { active: 0, state: "error", hint: "Не удалось прочитать статус" },
          }));
        },
      );
    },
    [rpc],
  );

  useEffect(() => {
    if (ids.length === 0) return;
    for (const id of ids) {
      void rpc.call("subagents_watch", { threadId: id }).catch(() => undefined);
      fetchOne(id);
    }
    const timer = setInterval(() => {
      for (const id of ids) fetchOne(id);
    }, 15_000);
    return () => {
      clearInterval(timer);
      for (const id of ids) {
        void rpc.call("subagents_unwatch", { threadId: id }).catch(() => undefined);
      }
    };
  }, [ids, rpc, fetchOne]);

  useRealtime(UPDATE_CHANNEL, (payload) => {
    const signal = parseUpdateSignal(payload);
    if (signal !== null && ids.includes(signal.threadId)) fetchOne(signal.threadId);
  });

  return useMemo(() => new Map(Object.entries(summaries)), [summaries]);
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-2xl px-3 pb-4 pt-3">{children}</div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function TaskRow({
  task,
  nowMs,
  pauseThresholdMs,
  expanded,
  onToggle,
}: {
  task: UiTask;
  nowMs: number;
  pauseThresholdMs: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const startedAt = task.startedAtMs ?? task.createdAtMs;
  const elapsedMs = (task.endedAtMs ?? nowMs) - startedAt;
  const idleMs = task.lastEventAtMs === null ? null : Math.max(0, nowMs - task.lastEventAtMs);
  const paused =
    task.status === "running" && idleMs !== null && idleMs >= pauseThresholdMs;
  const name = task.agentName ?? task.role ?? "Сабагент";
  const running = task.status === "running" || task.status === "starting";

  return (
    <li className="py-2.5">
      <div className="flex items-start gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="mt-0.5 size-6 text-muted-foreground hover:text-foreground"
          aria-expanded={expanded}
          aria-label={expanded ? "Свернуть действия" : "Показать последние действия"}
          onClick={onToggle}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="truncate text-sm font-medium">{name}</span>
            <span className={cn("text-xs", STATUS_TONE[task.status])}>
              {STATUS_LABEL[task.status]}
            </span>
          </div>
          {task.title === null ? null : (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{task.title}</p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {running ? "Работает" : "Длительность"} {formatDuration(elapsedMs)}
            {" · "}
            {task.lastEventAtMs === null
              ? "подтверждённых событий нет"
              : `последнее событие ${formatClock(task.lastEventAtMs)}`}
          </p>
          {paused ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              Нет новых событий {Math.floor((idleMs ?? 0) / 60_000)} минут
            </p>
          ) : null}
          {task.errorCode === null ? null : (
            <p className="mt-0.5 text-xs text-destructive">Код ошибки: {task.errorCode}</p>
          )}
          {expanded ? (
            task.actions.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">Действий пока нет.</p>
            ) : (
              <ul className="mt-1.5 space-y-1">
                {task.actions.map((action) => (
                  <li key={action.id} className="flex items-baseline gap-2 text-xs">
                    <span className="font-mono text-muted-foreground">{formatClock(action.atMs)}</span>
                    <span className={cn(action.ok ? "text-muted-foreground" : "text-destructive")}>
                      {ACTION_LABEL[action.kind]}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{action.summary}</span>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      </div>
    </li>
  );
}

function SubagentsPanel({ threadId }: { threadId: string }) {
  const visible = experimental_useTabVisible();
  const { snapshot, error, loading, nowMs } = useSubagents(threadId, visible);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggle = useCallback((taskId: string) => {
    setExpanded((previous) => ({ ...previous, [taskId]: !previous[taskId] }));
  }, []);

  if (error !== null) {
    return (
      <Frame>
        <p role="alert" className="text-sm text-destructive">
          Не удалось получить статус: {error}
        </p>
      </Frame>
    );
  }
  if (snapshot === null) {
    return <Frame>{loading ? <Notice>Загрузка…</Notice> : <Notice>Статус неизвестен.</Notice>}</Frame>;
  }
  if (snapshot.state === "pending-binding") {
    return (
      <Frame>
        <Notice>
          <p className="font-medium text-foreground">Ожидается привязка</p>
          <p className="mt-1">
            {REASON_LABEL[snapshot.reason ?? ""] ??
              "Связь треда с сессией MiniMax не подтверждена."}
          </p>
          <p className="mt-1">Задачи других тредов не показаны.</p>
        </Notice>
      </Frame>
    );
  }
  if (snapshot.state !== "ok") {
    return (
      <Frame>
        <Notice>
          <p className="font-medium text-foreground">Журналы недоступны</p>
          <p className="mt-1">
            {REASON_LABEL[snapshot.reason ?? ""] ?? "Не удалось прочитать журналы MiniMax."}
          </p>
        </Notice>
      </Frame>
    );
  }
  if (snapshot.tasks.length === 0) {
    return (
      <Frame>
        <Notice>Сабагенты в этом треде не запускались.</Notice>
      </Frame>
    );
  }

  return (
    <Frame>
      <p className="mb-2 text-xs text-muted-foreground">
        Активных задач: {snapshot.activeCount} · всего в журнале: {snapshot.tasks.length}
      </p>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-3">
        {snapshot.tasks.map((task) => (
          <TaskRow
            key={task.taskId}
            task={task}
            nowMs={nowMs}
            pauseThresholdMs={snapshot.pauseThresholdMs}
            expanded={expanded[task.taskId] === true}
            onToggle={() => toggle(task.taskId)}
          />
        ))}
      </ul>
    </Frame>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    id: "subagents",
    title: "Сабагенты",
    icon: "Bot",
    context: { kind: "thread" },
    availability: "action",
    component: SubagentsPanel,
  });

  app.slots.experimental_threadAction({
    id: "subagents",
    title: "Сабагенты",
    icon: "Bot",
    group: "minimax-subagents",
    placement: "header",
    useData: ({ threadIds }) => useHeaderSummaries(threadIds),
    item: ({ thread, data, panel }) => {
      const summary = data.get(thread.id);
      const active = summary?.active ?? 0;
      return {
        label: active > 0 ? `Сабагенты (${active})` : "Сабагенты",
        detail: summary?.hint ?? "Нативные сабагенты MiniMax Code",
        icon: "Bot",
        run: () => {
          panel.openTab({
            tab: { id: "subagents", context: { kind: "thread" }, availability: "action" },
            params: { threadId: thread.id },
            title: "Сабагенты",
          });
        },
      };
    },
  });
});
