See which native MiniMax Code subagents are working in a thread, and when each
of them last did something.

## What you get

- A **Сабагенты** button in the open thread's header with the number of active
  tasks; it opens a side panel tab.
- One row per `task` run: agent name or role, short task title, status, how long
  it has been running, and the time of the last confirmed event.
- An expandable list of the latest actions: reads, file changes, commands, tests,
  results and errors — with a safe, short description only.
- A `bb minimax-subagents status --thread <id>` command that prints the same
  snapshot, and `bb minimax-subagents doctor` that checks whether the logs can be
  read.

## How it works

The plugin binds a BB thread to its MiniMax session by identifier only: the
thread's `thread/identity` event gives the MiniMax session id, and the plugin's
host entry reads that session's `task` runs from MiniMax's own local state on the
machine where MiniMax runs. Nothing leaves the machine, no account or API key is
needed, and the logs are opened read-only.

When the binding cannot be confirmed the panel says so and shows no tasks; when
the logs are unavailable it says that instead. A long silence on a running task
is shown as a pause, never as an error.

## For agents

The bundled skill describes the two commands and how to read their output. The
panel never receives prompts, reasoning, command arguments, stdout, tokens or
credentials.
