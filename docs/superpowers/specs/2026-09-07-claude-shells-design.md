# Claude shells: the agent's background commands, read-only, beside the chat

**Date:** 2026-09-07
**Builds on:** `2026-09-03-native-subagents-design.md` (the board, the strip, the reference pane)
**Scope:** `packages/protocol`, `packages/adapter`, `crates/cadre-adapter`, `crates/cadred`, `packages/client`

## 1. What a Claude shell is, and what CADRE does with it today

When Claude Code runs a `Bash` call with `run_in_background: true` — or a foreground call outlives
its timeout and is moved to the background — the command keeps running as a *background task*
while the agent carries on. Measured on this machine's transcripts (Claude Code 2.1.2xx), the
transcript records three things about it:

1. **Start.** The `Bash` `tool_use`, with `input.command`, `input.description` and (usually)
   `input.run_in_background: true`.
2. **Handle.** The `tool_result` record carries `toolUseResult.backgroundTaskId: "bn0zrmlgx"`, and
   its text says *"Command running in background with ID: bn0zrmlgx. Output is being written to:
   `<tmp>/claude/<project-slug>/<sessionId>/tasks/bn0zrmlgx.output`"*. Claude appends the command's
   stdout+stderr to that file as it runs; the file outlives the command.
3. **End.** A `<task-notification>` user turn — `<task-id>`, `<tool-use-id>` (the `Bash` call),
   `<status>completed|failed|killed</status>`, `<summary>Background command "…" completed (exit code
   0)</summary>` (or `failed with exit code 1`, `was stopped`). Counted over every transcript here:
   3,574 completed, 163 failed, 123 killed.

CADRE knows none of this. The call and result render as an ordinary tool pair, the notification
becomes a dim `status` line holding the raw XML (`human_input.rs` strips it from the bubble, which is
right), and nothing shows that a command is running, when it finished, or what it printed.

**Codex has no counterpart.** Its `shell_command` is synchronous with `timeout_ms`; a slow command
dies with exit 124 rather than moving to the background, and the experimental unified-exec tools
(`exec_command`/`write_stdin`) appear in none of the 1,227 rollouts on this machine. This is a
Claude-only feature. The board row is shaped so a Codex background process could join it later;
nothing is built for one.

## 2. Model

### 2.1 A shell is a board row with a file behind it — not a session

The subagent parallel holds where the parallel is real, and stops where it is not:

| | Subagent | Shell |
|---|---|---|
| Lifecycle on the board | spawn call → its result / notification | `Bash` result naming a task → its notification |
| Running strip | yes | yes |
| Reference pane beside the chat | yes (`cadre-subagent:`) | yes (`cadre-shell:`) |
| Read-only, steered from the parent chat | yes | yes |
| Content | a transcript, adopted as a **session** by discovery | a **text file**; no locate, no roster row, no archive, no `awaken` |

Making a shell a session would drag a byte stream through `locate`, the `mirror_entry` cache, the
archive and the sidebar rules, and render it as chat events. Instead the content comes through one
small, stateless read: the client asks for a window of the output file by `(sessionId, taskId,
offset)` and the daemon answers with the bytes and the next offset.

### 2.2 Why a read, not a subscription

The first draft of this design streamed chunks from a daemon-side tailer per subscriber. Two facts
about the daemon argue against it: relay viewers never fire `on_disconnect` (they are released per
session by the relay's own bookkeeping), so a subscription keyed on a connection leaks a tailer
whenever a browser tab closes; and a subscription needs per-client state in a daemon whose read
commands (`session.history`, `session.search`) are all stateless request/response. A pane that
polls once a second while its row is running costs one small frame per second per open pane — the
same order as the mirror tailer's own 250 ms poll, bounded by the reader's interest rather than by
the daemon's memory of it — and needs no cleanup path at all. The user-visible result is the same:
a live log with ≤ 1 s latency.

### 2.3 What the transcript normaliser adds

`crates/cadre-adapter` (the mirror path; the browser twin in `packages/adapter` gains the same
fields so an archived session's board reads the same):

- **`tool_result` events** carry `backgroundTaskId` when the record's `toolUseResult.backgroundTaskId`
  is a non-empty string, and `async: true` when `toolUseResult.isAsync === true`. Beside the existing
  `agentId`. Only the transcript has these — the live SDK stream's `tool_result` block does not — so
  in SDK mode neither shells nor the async-agent fix below appear (§2.7).
- **The `task_notification` status** (what `human_turn` emits for a fully injected
  `<task-notification>` turn) gains `task: { taskId, toolUseId, status, summary }`, each present
  when its tag is. `detail` keeps the raw payload as today. Parsed once in Rust rather than by
  every client, because it is the end of two lifecycles (§2.4).

Nothing is dropped and nothing existing changes shape; every addition is a new optional field.

### 2.4 The board: one join for two kinds of row

`board.ts` grows a second row type beside `SubagentRow`:

```ts
interface ShellRow {
  toolCallId: string;
  taskId: string;
  label: string;        // input.description ?? first line of input.command
  command: string;      // input.command, for the pane header
  status: "running" | "done" | "failed";
  startedAt: string;    // the Bash call's ts
  endedAt?: string;
  exitCode?: number;    // from the summary's "exit code N"
}
```

- A `Bash` `tool_call` is remembered by id for the turn (`command`, `description`, `ts`). It becomes
  a row only when its `tool_result` carries `backgroundTaskId`, so a foreground command that finished
  in time never appears and one that was moved to the background does.
- A row **ends on the `task_notification` status whose `task.toolUseId` is the row's `toolCallId`**:
  `status: "completed"` → `done`; anything else → `failed`; `exitCode` parsed from the summary.
- **Async subagents end the same way.** An `Agent` result with `async: true` no longer closes its
  row; the row waits for the notification naming its call. That fixes the row that today reads
  *done* the moment the child is launched. A result without the flag behaves as before.
- **Running rows carry over a turn boundary.** Today a `user_message` clears every subagent row; a
  shell (or async child) that is still running when the person types is still running, so the
  boundary now drops *finished* rows only. Finished rows stay scoped to the turn as before.

`AgentBoard` keeps `plan` and `subagents` and adds `shells: ShellRow[]`.

### 2.5 Reading the output

**Protocol** — one command, one reply, in `packages/protocol/src/task-output.ts`:

```ts
SessionTaskOutputCmd    { type: "session.taskOutput", machineId, requestId, sessionId, taskId,
                          offset?: int ≥ 0, maxBytes?: int 1..TASK_OUTPUT_MAX_BYTES }
SessionTaskOutputResult { type: "session.taskOutput.result", requestId, machineId, sessionId, taskId,
                          text: string, offset: int, size: int, error?: string }
```

`offset` absent means *"the tail"*: the daemon starts `TASK_OUTPUT_TAIL_BYTES` (64 KiB) before EOF.
`maxBytes` defaults to 128 KiB and is capped at `TASK_OUTPUT_MAX_BYTES` (512 KiB), the same order
as a `session.history` page.
The reply's `offset` is where the next read should start; `size` is the file's length at the time
of the read, so `offset === size` means *caught up*. `text` is UTF-8; the daemon backs the window
off a partial trailing multibyte sequence so no reply ends mid-character, and the next `offset`
accounts for it. An `error` is a reply, never a dropped frame (`history.ts`'s rule).

**Daemon** — `crates/cadred/src/task_output.rs`, modelled on `history.rs`:

- `TaskOutputService { index: MirrorIndex, locate: Arc<dyn LocateTranscript>, temp_root: PathBuf }`.
  The transcript is found the way `HistoryService::target` finds it (mirror index first, vendor
  layout second); a session that is not Claude's is refused.
- **The path is derived, never received.** Claude writes to `<tmpdir>/claude/<slug>/<sessionId>/
  tasks/<taskId>.output`, and both halves of that are already known: `<slug>/<sessionId>` are the
  transcript's parent directory name and file stem (for a subagent transcript at
  `<slug>/<sessionId>/subagents/agent-*.jsonl`, the grandparent and its name — a child's shells are
  filed under the root session's directory), and `<tmpdir>` is `std::env::temp_dir()`, which reads
  the same variables Node's `os.tmpdir()` does (`TMPDIR`; `TEMP`/`TMP` on Windows). `taskId` must
  match `^[A-Za-z0-9_-]{1,64}$`; anything else is refused before a path is built. This is the
  security boundary: a caller can read exactly the output files of the session it names, and
  nothing else — no `fs.*` root is consulted and none is needed. The boundary holds on disk as
  well as in the name: the file is refused if it is a symlink, or if it *resolves* (through a link
  on any component) to anywhere outside `<tmpdir>/claude` — a local user who can plant a link under
  the temp tree must not be able to hand a relay observer a file the daemon can read. A negative
  `offset` is refused rather than read as "the tail".
- The window never starts or ends inside a UTF-8 character: leading continuation bytes (a tail
  computed in bytes can land on one) are skipped, and an incomplete trailing sequence is held back
  for the next read even at EOF, since the writer may be mid-character. An outright invalid byte
  is decoded lossily — the file will never become valid there.
- The read runs under `spawn_blocking`; a panic becomes an answered failure (`history.rs:132`).
- Dispatch on both surfaces, as history is: a `with_task_output` branch in `DaemonHost` (`host.rs`)
  and a `RelayTaskOutputHost` decorator refusing a caller with no machine role.

### 2.6 Client: the same three surfaces

- **`AgentBoard`**: shell rows under the subagent rows, each a button opening the pane; the summary
  line gains `· 1 shell running` / `· 2 shells`.
- **`SubagentStrip`** (now the strip of *running work*): running shells listed beside running
  children, each opening its pane. Still hidden when nothing runs.
- **The shell pane** (`cadre-shell:/<sessionId>/<taskId>`, editor type `cadre.shellEditor`): a
  reference in buddy mode's right group for `subagentPane.tsx`'s reasons (I1 would otherwise evict
  the parent; focusing it must not move `activeSessionId`). `panes.tsx` registers it beside the
  subagent pane; `buddyLayout.workbench.ts`'s exists-check learns the scheme (a row the board still
  draws, or a finished one in the transcript, exists). Serialized as `{v: 1, sessionId, taskId}`.
  Body: `ShellPanel` — a header (label, `command` in monospace, status with elapsed time or exit
  code), a monospace log that follows the tail unless the reader has scrolled up, and the one-line
  read-only notice with the parent's name as a link that focuses the parent. It reads the row from
  the parent's transcript (`agentBoard`), polls `controller.readTaskOutput(sessionId, taskId,
  offset)` every second while the row is `running`, and reads once when it is not. No composer.
- **`controller.readTaskOutput`** follows `loadOlderHistory`: `nextRequestId`, a `Pending` map with
  `machineId`, `fsTimeoutMs`, strict `requestId` settlement, listed in `failPendingForMachine`.

### 2.7 Edges

| Case | Behaviour |
|---|---|
| Foreground `Bash` moved to the background after its timeout | Row opens at the result (the call had no `run_in_background`); label and command from the remembered call |
| Notification arrives after the person typed | The running row carried over the boundary, so it closes normally |
| `Bash` call and result in different transcript windows (history paging) | The result without a remembered call opens no row — `agentBoard` sees one array, so this only happens across a page boundary; the notification then also finds no row |
| Output file missing (different `TMPDIR`, cleaned temp dir, another machine's session) | `error: "not found"`; the pane says the output is not available on this machine and keeps the header |
| `offset` beyond `size` (file replaced) | Treated as caught up: empty `text`, `offset = size` |
| Session is Codex / not in the roster / `taskId` malformed | `error` on the reply; the pane shows it |
| SDK-mode session (CADRE-spawned) | No `toolUseResult` on the live stream, so no `backgroundTaskId` and no rows; a notification seen only as user text is still a `status`. A follow-up can lift the id from the result's text |
| Two panes on one shell | Two independent pollers; each reads its own window |
| Old daemon, new client | `session.taskOutput` is silence; the pane's read times out and reports it, the board and strip work anyway |
| New daemon, old client | Extra optional fields on events are ignored |
| Subagent's own shell | The child's transcript is a session too; its pane derives the parent directory as §2.5 says |

## 3. Testing

Every behaviour has a test that fails without the change.

**Adapter (Rust, `cadre-adapter`)**: a `tool_result` record with `backgroundTaskId` puts it on the
event; `isAsync: true` puts `async: true`; neither appears when absent; `human_turn` on a full
`<task-notification>` yields `task.taskId/toolUseId/status/summary`; a notification missing a tag
omits that field; the browser twin (`packages/adapter`) passes the same three cases.

**Protocol**: the command and result parse; `offset`/`maxBytes` bounds refuse a negative or
oversized value; the generated artifacts are fresh.

**Daemon (`cadred::task_output`)**: path derivation for a root transcript and a subagent transcript;
a malformed `taskId` is refused without touching the disk; a missing file answers `not found`; an
unknown session and a Codex session are refused; a read with no `offset` returns the tail window and
`offset === size`; a read from an `offset` returns only what was appended; a window ending inside a
multibyte character backs off to the boundary; the relay decorator refuses a caller with no role.

**Client**: `board.ts` — a background `Bash` pair opens a shell row, the matching notification
closes it with `done`/`failed` and the exit code, a foreground `Bash` opens nothing, an `async`
`Agent` result leaves the row running until its notification, a running row survives a
`user_message` and a finished one does not. `AgentBoard` renders shell rows as buttons; the strip
lists running shells; `ShellPanel` renders the header from the row, appends polled text, stops
polling once the row is done, and shows the not-found message; `controller.readTaskOutput` settles
by `requestId` and times out.

**Scenarios + e2e**: `buddy-shells-strip` (a running shell in strip and board), `buddy-shell-open`
(the pane open, the mock transport answering `session.taskOutput` with two windows; the spec asserts
both land and the notice names the parent).

## 4. Out of scope

- Killing a shell from CADRE — Claude Code offers no channel from outside the agent.
- SDK-mode rows (§2.7); Codex background processes (§1).
- Showing the shell's output inline in the scrollback; the pane is the place.
- Persisting output beyond what Claude keeps in its temp directory.
