// Host entry: runs on the machine where MiniMax Code runs, inside a bb host
// worker, and reads that machine's logs read-only.
//
// It holds no durable state of its own: the server sends the cursors it already
// has, and the only thing kept here is the JSONL tail position, which is
// recreated from the beginning when the worker restarts.
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.ts";
import { readSubagents, resetIncrementalState } from "./lib/minimax-logs.ts";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    readSubagents: async (input) => {
      const result = await readSubagents({
        parentSessionId: input.parentSessionId,
        cursors: input.cursors,
        maxActions: input.maxActions,
        maxTasks: input.maxTasks,
        ...(input.dataDir === undefined || input.dataDir === ""
          ? {}
          : { dataDir: input.dataDir }),
      });
      return {
        available: result.available,
        reason: result.reason,
        readAtMs: result.readAtMs,
        tasks: result.tasks,
        cursors: result.cursors,
      };
    },
  },
  dispose: async () => {
    resetIncrementalState();
  },
});
