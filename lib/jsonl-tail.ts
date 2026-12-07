// Incremental reader for an append-only JSONL log.
//
// It is used as the secondary source for a child session's actions, so it has
// to survive what real logs do:
//   - a line that is still being written (only complete lines are consumed,
//     the offset stays before the fragment);
//   - a rotated or replaced file (inode change, or a size below the offset,
//     restarts from the beginning);
//   - a huge pending fragment (skipped instead of buffered forever).
import { closeSync, openSync, readSync, statSync } from "node:fs";

export interface TailState {
  offset: number;
  inode: number;
  size: number;
  mtimeMs: number;
}

export interface TailResult {
  lines: string[];
  state: TailState;
  rotated: boolean;
}

const MAX_PENDING_BYTES = 1_000_000;

export function tailJsonl(
  filePath: string,
  previous: TailState | null,
  maxBytes = 4_000_000,
): TailResult {
  const stat = statSync(filePath);
  let offset = previous?.offset ?? 0;
  let rotated = false;
  if (previous !== null && (previous.inode !== stat.ino || stat.size < previous.offset)) {
    offset = 0;
    rotated = true;
  }

  const state = (nextOffset: number): TailState => ({
    offset: nextOffset,
    inode: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  });

  const end = Math.min(stat.size, offset + maxBytes);
  if (end <= offset) return { lines: [], state: state(offset), rotated };

  const length = end - offset;
  const buffer = Buffer.alloc(length);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buffer, 0, length, offset);
  } finally {
    closeSync(fd);
  }

  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    // Nothing but a partial line so far. Keep the offset so the line is read
    // whole next time, unless the fragment is unreasonably large.
    return {
      lines: [],
      state: state(length > MAX_PENDING_BYTES ? end : offset),
      rotated,
    };
  }

  const consumed = lastNewline + 1;
  const lines = buffer
    .subarray(0, consumed)
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  return { lines, state: state(offset + consumed), rotated };
}

/** Remembers the last ids seen so a re-read after rotation adds nothing new. */
export class BoundedIdSet {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];
  private readonly capacity: number;

  constructor(capacity = 500) {
    this.capacity = capacity;
  }

  /** True when the id was not seen before. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    this.order.push(id);
    if (this.order.length > this.capacity) {
      const dropped = this.order.shift();
      if (dropped !== undefined) this.ids.delete(dropped);
    }
    return true;
  }

  get size(): number {
    return this.ids.size;
  }
}
