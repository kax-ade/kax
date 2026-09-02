# Subagents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a chat start Claude/Codex subagents (linked child sessions), list the running ones under its plan board, open one in buddy mode's right group with a working composer, and list all of them on the right group's empty page.

**Architecture:** One additive protocol fact, `parentSessionId`, on `SessionSpawn` and `SessionSummary`. The daemon records it in `session_meta` (beside `name`/`done`) and inherits the parent's cwd/project/worktree when the spawn names neither. The client treats a child as an ordinary session everywhere except three surfaces: it is hidden from the sidebar, shown in a `SubagentStrip` under `AgentBoard`, and opened through a new `cadre-subagent:` editor type that buddy mode files as a reference (so I1 never evicts the parent).

**Tech Stack:** Zod → JSON Schema → generated Rust (`cadre-protocol`); Rust daemon (`cadre-daemon`, `cadre-daemon-support`, rusqlite); React + zustand + `@codingame/monaco-vscode-api` editor panes; vitest, Playwright scenarios.

Spec: `docs/superpowers/specs/2026-09-02-subagents-design.md`.

---

## File map

| Layer | File | Responsibility |
|---|---|---|
| protocol | `packages/protocol/src/commands.ts` | `SessionSpawn.parentSessionId` |
| protocol | `packages/protocol/src/events.ts` | `SessionSummary.parentSessionId` |
| protocol | `packages/protocol/schema/generated/*.json`, `crates/cadre-protocol/src/generated.rs` | regenerated, never hand-edited |
| daemon | `crates/cadre-daemon-support/src/session_meta.rs` | `SessionMetaRecord.parent_session_id`, `SessionMetaSet::set_parent`, `parent()` |
| daemon | `crates/cadre-daemon-support/src/conversation/store.rs` | column migration; load/save the column |
| daemon | `crates/cadre-daemon/src/state.rs` | `apply_session_meta` stamps `parent_session_id` |
| daemon | `crates/cadre-daemon/src/ops.rs` | `spawn`: validate parent, inherit cwd/project/worktree, record link |
| daemon | `crates/cadre-daemon/tests/subagents.rs` | end-to-end daemon tests |
| client | `packages/client/src/store/subagents.ts` | `subagentsOf`, `isSubagent` selectors |
| client | `packages/client/src/components/session-list.ts` | hide children from the sidebar model |
| client | `packages/client/src/store/store.ts` | `subagentToOpen`, `subagentSpawning` + setters |
| client | `packages/client/src/store/controller.ts` | `spawnSubagent`, correlation on `created`/refusal |
| client | `packages/client/src/workbench/subagentPane.tsx` | `SubagentEditorInput`, pane, serializer, resolver, `openSubagentEditor` |
| client | `packages/client/src/workbench/buddyLayout.workbench.ts` | `exists()` answers from the store for the subagent scheme |
| client | `packages/client/src/components/AppShell.tsx` | `subagentToOpen` → `openSubagentEditor`; `sessionExists` dep |
| client | `packages/client/src/components/SubagentStrip.tsx` | the strip under `AgentBoard` |
| client | `packages/client/src/components/SessionPanel.tsx` | mount the strip |
| client | `packages/client/src/components/PreviewEmpty.tsx` | the all-subagents section |
| client | `packages/client/src/i18n/catalogs/{en,zh-CN}/session.ts` | strings |
| client | `packages/client/src/scenarios/registry.tsx`, `e2e/subagents.spec.ts` | screenshots + e2e |

---

### Task 1: Protocol field

**Files:** `packages/protocol/src/commands.ts:48-82`, `packages/protocol/src/events.ts:223-373`, `packages/protocol/src/commands.test.ts` (or the nearest existing spec test), regenerated artifacts.

- [ ] Test: `SessionSpawn.parse({type:"session.spawn", machineId:"m", vendor:"claude", parentSessionId:"s-1"})` keeps the field; `SessionSummary.parse({...minimal, parentSessionId:"s-1"}).parentSessionId === "s-1"`; absent stays `undefined`.
- [ ] Run: `pnpm --filter @cadre/protocol test` → the new cases fail (unknown key stripped).
- [ ] Add `parentSessionId: SessionId.optional()` to both schemas with doc comments (spec §2.1; note the archive field's different meaning).
- [ ] `pnpm --filter @cadre/protocol generate && pnpm --filter @cadre/protocol build && pnpm --filter @cadre/protocol test`.
- [ ] `cd crates && cargo run -p cadre-protocol --bin generate && cargo test -p cadre-protocol` → `generated_fresh` green; `SessionSpawn`/`SessionSummary` have `parent_session_id: Option<String>`.
- [ ] Commit: `feat(protocol): carry parentSessionId on spawn and summary`.

### Task 2: `session_meta` remembers a parent

**Files:** `crates/cadre-daemon-support/src/session_meta.rs`, `crates/cadre-daemon-support/src/conversation/store.rs` (SCHEMA/MIGRATIONS ~line 235/301, `load` ~967, `replace_session_meta` ~1002).

- [ ] Tests in `session_meta.rs`: `set_parent` returns true once then false; a record with only a parent is not `is_empty`; `parent("s-child") == Some("s-parent")`.
- [ ] Test in `store.rs` tests: a database created from the **old** SCHEMA (without the column) upgrades and round-trips a record with `parent_session_id` (follow `upgrades_a_database_written_before_session_meta`).
- [ ] Run `cargo test -p cadre-daemon-support session_meta` → fail to compile / fail.
- [ ] Implement: field `pub parent_session_id: Option<String>` on `SessionMetaRecord`; `is_empty` includes it; `set_parent(&mut self, session_id, parent: &str, now) -> bool` via `update`; `parent(&self, session_id) -> Option<&str>`; MIGRATIONS entry `ALTER TABLE session_meta ADD COLUMN parent_session_id TEXT`; SELECT/INSERT include it; every `SessionMetaRecord { .. }` literal in the workspace gains the field (compiler lists them). Update the module doc ("three fields, one mechanism").
- [ ] `cargo test -p cadre-daemon-support` green.
- [ ] Commit: `feat(cadred): remember which session a subagent was started from`.

### Task 3: Daemon spawns a subagent

**Files:** `crates/cadre-daemon/src/ops.rs:131-326` (`spawn`), `crates/cadre-daemon/src/state.rs:967` (`apply_session_meta`), new `crates/cadre-daemon/tests/subagents.rs` modelled on `tests/session_meta.rs`.

- [ ] Tests (harness from `tests/session_meta.rs`): (a) spawn parent, then spawn `{parentSessionId, no cwd}` → `created.summary.parent_session_id == parent`, `cwd == parent.cwd`, `project_id/worktree_id` equal the parent's; `session.list` row carries the link. (b) explicit `cwd` wins over inheritance. (c) unknown parent → `session.event` error containing `unknown parent session s-nope`, no `created`. (d) restart with a `SessionMetaStore` → rehydrated summary carries the link.
- [ ] `cargo test -p cadre-daemon --test subagents` → fail.
- [ ] Implement in `spawn`: after minting `session_id`, if `command.parent_session_id` is `Some`, look up `state.summaries.get(parent)`; refuse via `emit_error` if absent; if `cwd`/`target` both `None`, take `cwd`, `project_id`, `worktree_id` from the parent summary (skipping the resolver). Before `start_managed`, `state.session_meta.set_parent(&session_id, parent, &now)` and persist through the existing session-meta save path (the one `session.setDone` uses). In `apply_session_meta`: `summary.parent_session_id = record.and_then(|r| r.parent_session_id.clone())`.
- [ ] `cargo test -p cadre-daemon` green (with `CADRE_LIVE_RELAY=skip`, which is unrelated to this change).
- [ ] Commit: `feat(cadred): spawn a session as a subagent of another`.

### Task 4: Client selectors and sidebar

**Files:** new `packages/client/src/store/subagents.ts` + test; `packages/client/src/components/session-list.ts` + its test.

- [ ] Tests: `subagentsOf(sessions, "p")` returns children sorted by `startedAt` ascending, excludes non-children; `isSubagent`; `buildChatListModel` with a child session yields no row for it.
- [ ] Implement; run `pnpm --filter @cadre/client test -- subagents session-list`.
- [ ] Commit: `feat(desktop): know a subagent from its parent, and keep it out of the sidebar`.

### Task 5: Store fields and controller `spawnSubagent`

**Files:** `packages/client/src/store/store.ts` (SessionState ~line 208; add `subagentToOpen?: string`, `subagentSpawning: ReadonlySet<string>`, `setSubagentToOpen`, `setSubagentSpawning(parentId, on)`), `packages/client/src/store/controller.ts` (interface ~243-262, `spawnTo` ~3429, `created` handler ~2814, refusal handler — find where `spawnsAwaitingAnswer` is decremented on an error), `controller.test.ts`.

- [ ] Tests: `spawnSubagent("p", "codex")` sends `{type:"session.spawn", machineId: parent.machineId, vendor:"codex", parentSessionId:"p", requestId}` with no cwd/target and marks `subagentSpawning.has("p")`; a `created` echoing that `requestId` sets `subagentToOpen` to the new id, clears `subagentSpawning`, and leaves `activeSessionId` unchanged; a `created` with a foreign requestId does neither; a refusal echoing the requestId clears `subagentSpawning`; unknown parent → no frame sent.
- [ ] Implement with a `pendingSubagentSpawns = new Map<string /*requestId*/, string /*parentId*/>()`.
- [ ] Commit: `feat(desktop): spawn a subagent from the controller`.

### Task 6: The subagent editor pane

**Files:** new `packages/client/src/workbench/subagentPane.tsx` (model: `previewPane.tsx` + the resolver/serializer shape in `panes.tsx`), `panes.tsx` (register from `initSessionPanes` beside `registerPreviewPane`, and refresh subagent tab labels in `refreshSessionLabels`), `buddyLayout.workbench.ts` (`exists`), `buddyLayout.ts` (`BuddyLayoutDeps`-level doc only), `AppShell.tsx` (`subagentToOpen` effect; `sessionExists` dep).

- [ ] Unit tests (jsdom): `subagentResource("s-1").toString() === "cadre-subagent:/s-1"`; `subagentRefFromResource` round-trips and rejects other schemes; the `exists` seam: a fake `IFileService` that throws is not consulted for a `cadre-subagent:` resource and the answer is `deps.sessionExists(id)`.
- [ ] Implement `SUBAGENT_SCHEME = "cadre-subagent"`, `SUBAGENT_EDITOR_TYPE_ID = "cadre.subagentEditor"`, `SubagentEditorInput(sessionId)` (name from `sessionTitle` via the label source `panes.tsx` already holds), `SubagentEditorPane` mounting `<SessionPanel sessionId kind="chat" onOpenView={(next)=>…pane state…} />` via `addPortal`, serializer `{v:1, sessionId}`, `registerEditor` resolver on `cadre-subagent:/**`, `openSubagentEditor(sessionId)`.
- [ ] `AppShell`: `useEffect` on `subagentToOpen` → `openSubagentEditor(id)` then `setSubagentToOpen(undefined)`; pass `sessionExists: (id) => store.getState().sessions.has(id)` into `attachBuddyLayout`.
- [ ] Commit: `feat(desktop): open a subagent as a reference editor`.

### Task 7: `SubagentStrip`

**Files:** new `packages/client/src/components/SubagentStrip.tsx` + test; `SessionPanel.tsx` (~line 1496, right after `<AgentBoard>`); i18n `session.ts` catalogs (`session.subagents.title`, `running`, `startClaude`, `startCodex`, `starting`, `none`, …).

- [ ] Tests: lists running children only; hidden when parent dead with no running children; shown for a dead parent with a running child; buttons call `controller.spawnSubagent(parent, vendor)`; disabled with the machine's `unavailable` reason; disabled while `subagentSpawning.has(parent)`; renders nothing when `sessionId` is itself a child; row click calls an injected `onOpen` (default `openSubagentEditor`).
- [ ] Implement; mount in `SessionPanel` under `AgentBoard`; add strings to both catalogs.
- [ ] Commit: `feat(desktop): start and list subagents under the agent board`.

### Task 8: `PreviewEmpty` subagent list

**Files:** `packages/client/src/components/PreviewEmpty.tsx` + `PreviewEmpty.test.tsx`; i18n.

- [ ] Tests: with an active session that has children, renders one row per child newest first with `running`/`ended`; omitted when none; click opens.
- [ ] Implement.
- [ ] Commit: `feat(desktop): list a chat's subagents on the previewer's empty page`.

### Task 9: Scenarios, screenshots, e2e

**Files:** `packages/client/src/scenarios/registry.tsx`, `packages/client/src/scenarios/seed.ts`, new `packages/client/e2e/subagents.spec.ts`.

- [ ] Scenarios `session-subagents-strip`, `preview-empty-subagents`, and a buddy-mode `buddy-subagent-open` (workbench-backed, like the existing buddy scenarios) where the fixture clicks a strip row and the spec asserts the right group holds a `cadre-subagent:` editor and the left group still holds the parent.
- [ ] `pnpm --filter @cadre/client screenshots` → Read the PNGs.
- [ ] `pnpm --filter @cadre/client test:e2e -- subagents`.
- [ ] Commit: `test(desktop): subagent scenarios and e2e`.

### Task 10: Full suites, review, PR

- [ ] `cd crates && CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast`
- [ ] `pnpm test` (root) and `pnpm -r typecheck`
- [ ] Codex review of the full diff (CLI, piped), triage every finding.
- [ ] PR, merge when `mergeable=MERGEABLE`, watch `main`.
