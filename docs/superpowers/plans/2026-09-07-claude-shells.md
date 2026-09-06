# Claude Shells Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show Claude Code's background `Bash` commands as rows on the agent board and the running
strip, each opening a read-only pane that tails the command's output beside the chat.

**Architecture:** Spec `docs/superpowers/specs/2026-09-07-claude-shells-design.md`. The Rust
transcript normaliser lifts `backgroundTaskId`/`async` onto `tool_result` events and parses the
`<task-notification>` into a `task` object; `board.ts` derives `ShellRow`s from that pair; one
stateless `session.taskOutput` read, answered by `HistoryService` (same transcript resolution,
path derived from the transcript's `<slug>/<sessionId>`), feeds a `cadre-shell:` reference pane.

**Tech Stack:** Rust (`cadre-adapter`, `cadred`), Zod → JSON Schema → generated Rust, React +
zustand + `@codingame/monaco-vscode-api` panes, vitest, Playwright.

---

### Task 1: Normaliser — `backgroundTaskId`, `async`, structured `task` on the notification

**Files:**
- Modify: `crates/cadre-adapter/src/claude_tail/normalize.rs` (`user_record`, beside `agent_id`)
- Modify: `crates/cadre-adapter/src/mirror/transcript.rs` (`human_turn`'s status arm)
- Create: `crates/cadre-adapter/src/mirror/task_notification.rs` — `pub fn task_notification_fields(detail: &str) -> Option<Value>` parsing `<task-id>`, `<tool-use-id>`, `<status>`, `<summary>` into `{taskId, toolUseId, status, summary}` (each optional; `None` when no tag matched)
- Modify: `packages/adapter/src/claude-tail/normalize.ts`, `packages/adapter/src/mirror/transcript.ts`, create `packages/adapter/src/mirror/task-notification.ts` (twins)
- Tests: `normalize.rs` `a_background_bash_result_carries_its_task_id`, `an_async_agent_result_is_flagged`, `a_plain_result_carries_neither`; `transcript.rs` `a_task_notification_status_carries_its_fields`, `a_notification_missing_a_tag_omits_that_field`; TS `normalize.test.ts` + `transcript.test.ts` the same three.

- [ ] Write the Rust tests, run `cargo test -p cadre-adapter claude_tail` → red
- [ ] Implement, run → green; same for TS (`pnpm --filter @cadre/adapter test`)
- [ ] Commit `feat(adapter): name a background shell on its result and its notification`

### Task 2: Protocol — `session.taskOutput` / `.result`

**Files:**
- Create: `packages/protocol/src/task-output.ts` — `TASK_OUTPUT_MAX_BYTES = 512 KiB`, `TASK_OUTPUT_MAX_BYTES_DEFAULT = 128 KiB`, `TASK_OUTPUT_TAIL_BYTES = 64 KiB`, `SessionTaskOutputCmd` `{type, machineId, requestId, sessionId, taskId: z.string().min(1).max(64), offset?: int ≥0, maxBytes?: int 1..MAX}`, `SessionTaskOutputResult` `{type, requestId, machineId, sessionId, taskId, text, offset: int ≥0, size: int ≥0, error?}`
- Modify: `commands.ts` (union), `events.ts` (union), `index.ts` (barrel)
- Test: `packages/protocol/src/task-output.test.ts`

- [ ] Test parses both, refuses `offset: -1` and `maxBytes: MAX+1`; run → red; implement → green
- [ ] `pnpm --filter @cadre/protocol generate && pnpm --filter @cadre/protocol build && pnpm --filter @cadre/protocol test`
- [ ] `cd crates && cargo run -p cadre-protocol --bin generate && cargo test -p cadre-protocol`
- [ ] Commit `feat(protocol): add session.taskOutput, a windowed read of a background shell's output`

### Task 3: Daemon — the read, on both surfaces

**Files:**
- Create: `crates/cadred/src/task_output.rs` — `pub fn output_path(temp_root: &Path, transcript: &Path, task_id: &str) -> Result<PathBuf, TaskOutputError>` (validates the id, derives `<slug>/<sessionId>` from a root or `subagents/` transcript), `pub fn read_window(path, offset: Option<u64>, max_bytes: u64) -> Result<Window {text, offset, size}, TaskOutputError>` (tail default, UTF-8 boundary back-off, `offset > size` ⇒ caught up)
- Modify: `crates/cadred/src/history.rs` — `HistoryService` gains `task_output_root: PathBuf` (default `std::env::temp_dir()`, `with_task_output_root` for tests), `pub async fn task_output(&self, cmd: &SessionTaskOutputCmd) -> SessionTaskOutputResult` (refuses non-Claude vendor), `task_output_command`, `task_output_refusal`; `RelayHistoryHost::handle` answers the new command
- Modify: `crates/cadred/src/host.rs` — dispatch branch beside the history one
- Modify: `crates/cadred/src/lib.rs` — `pub mod task_output;`
- Tests in `task_output.rs`: `a_root_transcript_names_its_tasks_directory`, `a_subagent_transcript_names_the_root_sessions_directory`, `a_malformed_task_id_is_refused_before_any_path_is_built`, `a_first_read_returns_the_tail_and_is_caught_up`, `a_read_from_an_offset_returns_only_what_was_appended`, `a_window_never_ends_inside_a_multibyte_character`, `an_offset_past_the_end_is_caught_up_not_an_error`; in `history.rs`: `a_task_output_read_finds_the_file_beside_the_transcript`, `a_task_output_read_of_a_missing_file_is_answered_not_found`, `a_codex_session_has_no_task_output`, `a_relay_caller_with_no_machine_role_is_refused_task_output`, `the_local_socket_answers_a_task_output_read`

- [ ] Tests red → implement → `cargo test -p cadred task_output history` green
- [ ] Commit `feat(cadred): answer session.taskOutput from the file Claude writes beside its transcript`

### Task 4: Board — shell rows, notification-closed lifecycles, carry-over

**Files:**
- Modify: `packages/client/src/components/transcript/board.ts` — `ShellRow`, `AgentBoard.shells`, `BASH_TOOL = "Bash"`, remembered Bash calls per turn, `taskNotificationOf(data)` reading `data.task`, `exitCodeOf(summary)`; spawn rows with `async === true` wait for the notification; `user_message` drops finished rows only
- Test: `board.test.ts` — `a_background_bash_pair_opens_a_shell_row`, `the_notification_closes_it_with_the_exit_code`, `a_failed_notification_marks_it_failed`, `a_foreground_bash_opens_nothing`, `an_async_agent_result_leaves_the_row_running_until_its_notification`, `a_running_row_survives_a_new_turn_and_a_finished_one_does_not`

- [ ] Red → green → commit `feat(desktop): read background shells off the board, and end async agents on their notification`

### Task 5: Client read — `controller.readTaskOutput`

**Files:**
- Modify: `packages/client/src/store/controller.ts` — interface method `readTaskOutput(sessionId, taskId, offset?): Promise<{text, offset, size}>`, `pendingTaskOutput`, `settleTaskOutput`, event arm, `failPendingForMachine` list
- Test: `controller.taskOutput.test.ts` — settles by `requestId`, rejects on `error`, times out, fails on machine departure

- [ ] Red → green → commit `feat(desktop): ask a machine for a window of a shell's output`

### Task 6: Surfaces — board rows, strip, `ShellPanel`, `cadre-shell:` pane

**Files:**
- Modify: `AgentBoard.tsx` (shell rows as buttons, summary), `SubagentStrip.tsx` (running shells), `components/openSubagent.ts` (+ `openShell(sessionId, taskId)`)
- Create: `components/ShellPanel.tsx` — header, log (`<pre>`, follows tail unless scrolled up), 1 s poll while running, read-only notice with parent link; `components/ShellPanel.test.tsx`
- Create: `workbench/shellPane.tsx` — `SHELL_SCHEME = "cadre-shell"`, `shellResource(sessionId, taskId)` → `cadre-shell:/<sessionId>/<taskId>`, `shellRefFromResource`, serializer `{v:1, sessionId, taskId}`, `registerShellPane`, `openShellEditor`; `shellPane.test.ts` for the resource round trip
- Modify: `workbench/panes.tsx` (register beside the subagent pane), `workbench/buddyLayout.workbench.ts` (`subagentExists` → also answers `cadre-shell:` from `sessionExists(sessionId)`), `i18n/catalogs/{en,zh-CN}/session.ts` (`session.shells.*`)
- Tests: `AgentBoard.test.tsx` shell row opens; `SubagentStrip.test.tsx` running shell listed; `buddyLayout.workbench.test.ts` shell ref exists

- [ ] Red → green → commit `feat(desktop): open a background shell's output beside the chat`

### Task 7: Scenarios + e2e

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx` — `workbenchScenario` options `shells?: boolean`, `openShell?: boolean`; `answerTaskOutput(mock, sessionId, taskId)` answering two windows; entries `buddy-shells-strip`, `buddy-shell-open`
- Create: `packages/client/e2e/shells.spec.ts` (`test.describe.serial`)

- [ ] `pnpm --filter @cadre/client screenshots` on the two scenarios; Read the PNGs
- [ ] `pnpm --filter @cadre/client test:e2e -- shells` green; commit `test(desktop): scenarios and e2e for background shells`

### Task 8: Verify, review, merge

- [ ] `cd crates && cargo test --workspace --locked --no-fail-fast` (with `CADRE_LIVE_RELAY=skip` — no authorization change here), `pnpm test`, `pnpm --filter @cadre/client test:e2e`
- [ ] Codex review of the full diff (piped on stdin), triage every finding
- [ ] PR, `mergeable=MERGEABLE`, `gh pr merge --squash`, watch the run, remove the worktree
