// Turns raw MiniMax log rows into the small, safe facts the panel shows.
//
// Rules enforced here:
//   - tool arguments and tool results are parsed locally and never forwarded;
//   - a file action may name only the file's basename;
//   - a shell action may name only the program token, and only when it is a
//     plain word (no paths, no flags, no assignments);
//   - free text (task title, agent name, error code) is stripped of control
//     characters, collapsed and truncated.
import { basename } from "node:path";
import type { ActionKind } from "../contract.ts";

const READ_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "list",
  "search",
  "web_fetch",
  "web_search",
  "notebook_read",
]);
const EDIT_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "str_replace",
  "notebook_edit",
]);
const TEST_PROGRAMS = new Set([
  "vitest",
  "jest",
  "pytest",
  "mocha",
  "ava",
  "tap",
  "tox",
  "nox",
  "ctest",
  "playwright",
]);
const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "go", "cargo"]);

const SAFE_TOKEN = /^[A-Za-z0-9_.+-]{1,24}$/;
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:@/-]{1,48}$/;
/** MiniMax marks a finished tool call 2 and a failed one 3. */
const TOOL_CALL_FAILED = 3;

export interface ClassifiedAction {
  kind: ActionKind;
  ok: boolean;
  summary: string;
}

export function sanitizeText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1))}…`;
}

export function safeToolName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  return SAFE_TOOL_NAME.test(name) ? name : "tool";
}

function parseArgs(raw: unknown): Record<string, unknown> | null {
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

function safeBasename(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (trimmed === "") return null;
  const text = sanitizeText(basename(trimmed), 60);
  return text === "" ? null : text;
}

function fileSummary(tool: string, args: Record<string, unknown> | null): string {
  const file = args
    ? safeBasename(args.path ?? args.file_path ?? args.notebook_path ?? args.filePath)
    : null;
  return file === null ? tool : `${tool}: ${file}`;
}

function looksLikeTest(program: string, tokens: readonly string[]): boolean {
  if (TEST_PROGRAMS.has(program)) return true;
  if (!RUNNERS.has(program)) return false;
  return tokens
    .slice(1)
    .some((token) => token === "test" || TEST_PROGRAMS.has(basename(token)));
}

/**
 * Classify one tool call. `argsRaw` and the tool result are read here and
 * never leave this function.
 */
export function classifyToolCall(
  toolNameRaw: unknown,
  argsRaw: unknown,
  statusRaw: unknown,
): ClassifiedAction {
  const tool = safeToolName(toolNameRaw);
  const ok = statusRaw !== TOOL_CALL_FAILED;
  if (!ok) return { kind: "error", ok: false, summary: tool };

  if (READ_TOOLS.has(tool)) {
    return { kind: "read", ok: true, summary: fileSummary(tool, parseArgs(argsRaw)) };
  }
  if (EDIT_TOOLS.has(tool)) {
    return { kind: "edit", ok: true, summary: fileSummary(tool, parseArgs(argsRaw)) };
  }
  if (tool === "bash") {
    const args = parseArgs(argsRaw);
    const command = typeof args?.command === "string" ? args.command : "";
    const tokens = command.trim().split(/\s+/).slice(0, 4);
    const program = tokens[0] === undefined ? "" : basename(tokens[0]);
    const safeProgram = SAFE_TOKEN.test(program) ? program : null;
    const kind: ActionKind = looksLikeTest(program, tokens) ? "test" : "command";
    return { kind, ok: true, summary: safeProgram ?? "bash" };
  }
  return { kind: "other", ok: true, summary: tool };
}

/** Classify an explicit `subagent.execution` fact; null for anything else. */
export function classifyExecutionEvent(
  eventType: unknown,
  status: unknown,
): ClassifiedAction | null {
  if (eventType !== "subagent.execution" || typeof status !== "string") return null;
  switch (status) {
    case "started":
      return { kind: "other", ok: true, summary: "Запуск" };
    case "completed":
      return { kind: "result", ok: true, summary: "Завершён" };
    case "failed":
      return { kind: "error", ok: false, summary: "Ошибка выполнения" };
    case "aborted":
      return { kind: "other", ok: true, summary: "Остановлен" };
    default:
      return null;
  }
}
