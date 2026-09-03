# Native Subagents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adopt Claude's `Agent`-tool children and Codex's `spawn_agent` children as read-only mirror sessions linked to their parent, joined to the agent board by agent id, and remove the CADRE-managed spawn path.

**Architecture:** Discovery stops refusing subagent transcripts; `MirrorLocation` carries `parent_session_id`/`parent_tool_call_id` through the `mirror_entry` cache (which gains a rules version so cached refusals are re-located once) into `discovered_summary`. `awaken` refuses a child. The client's `board.ts` becomes the join point between tool rows and child sessions; the existing pane, strip and previewer list render children read-only.

**Tech Stack:** Rust (tokio, rusqlite), Zod → generated Rust, React + zustand + VS Code editor part, vitest, Playwright.

Spec: `docs/superpowers/specs/2026-09-03-native-subagents-design.md`.

---

### Task 1: Remove the CADRE-managed spawn path
- Protocol: drop `SessionSpawn.parentSessionId`; regenerate artifacts + `generated.rs`; fix the 22 `SessionSpawn {` literals; reword `SessionSummary.parentSessionId` doc.
- Daemon: drop the parent check/inheritance in `spawn`, `StartParams.subagent_of`, `session_meta.parent_session_id` field + `set_parent` + its store column reads/writes (SCHEMA/MIGRATIONS entries stay); `apply_session_meta` stops stamping it; delete the old `tests/subagents.rs` cases that spawn.
- Client: remove `spawnSubagent`, `pendingSubagentSpawns`, `subagentSpawning`, strip buttons + strings, controller tests; keep `subagentsToOpen`.
- Tests green: `cargo test -p cadre-protocol -p cadre-daemon-support -p cadre-daemon`, client vitest.
- Commit: `refactor: withdraw CADRE-managed subagent spawning`.

### Task 2: Adapter — locate, thread, title, normaliser
- `locate_claude`: adopt sidechain root; parent from record `sessionId`; `toolUseId` from sidecar. Tests: adopts with parent + call id; sidecar absent → call id `None`; main transcript unaffected.
- `locate_codex`: adopt `thread_source: "subagent"` with `parent_thread_id`; keep other refusals. Tests.
- `ClaudeThread`: first record a sidechain root → its lane is main; no marker; `claude_first_prompt` returns the brief. Tests.
- `claude_title`: sidecar `description` → `agentType` → existing tiers. Test.
- `normalize_claude_transcript_record`: `tool_result` gains `agentId` from `toolUseResult`. Test.
- `MirrorLocation` (adapter) gains the two fields.
- Commit: `feat(adapter): locate a vendor subagent transcript and name its parent`.

### Task 3: Daemon-support — cache and discovery plumbing
- `MirrorLocation` copy gains fields; `MirrorEntryRecord` gains `parent_session_id`, `parent_tool_call_id`, `rules`; `fresh()` requires `rules == LOCATE_RULES`; store SELECT/INSERT + 3 MIGRATIONS; `remember_entry`/`cached_entry` round-trip; `MirrorDiscovery::list` passes the fields to the manager. Tests: round-trip; NULL/old rules re-locates; pre-column DB upgrades.
- Commit: `feat(cadred): remember a subagent's parent in the mirror cache, versioned`.

### Task 4: Daemon — register, resolve, refuse
- `cadred/src/mirror.rs` copies fields both ways; `register_deferred_mirror(.., parent: Option<ParentRef>)`; resolve a Codex thread id to a CADRE session id by native id; `discovered_summary` takes `parent_session_id`.
- `awaken`: refuse when `parent_session_id.is_some() && Origin::Discovered`, every vendor, with the steer sentence; `takeover` and dead-session `session.input` reach it.
- `tests/subagents.rs`: child mirror carries parent; Codex child resolves to CADRE parent; awaken/takeover/input refused.
- Commit: `feat(cadred): adopt vendor subagents as read-only children of their parent`.

### Task 5: Client — board join and surfaces
- `board.ts`: `Task|Agent|spawn_agent`; Codex row closes on `close_agent`; `SubagentRow.sessionId`; `joinSubagents`. Tests.
- `AgentBoard`: row with `sessionId` is a button → `openSubagent`. Test.
- `SubagentStrip`: running children only (by join), no buttons, shown inside children. Tests.
- `SessionPanel`: child → read-only notice (parent link), no composer/take-over/model picker. Tests.
- i18n: notice strings; remove start strings.
- Commit: `feat(desktop): show the agent's own subagents, read-only, beside the chat`.

### Task 6: Scenarios, screenshots, e2e
- Re-seed the three buddy scenarios with native children (Claude `Agent` + child, Codex `spawn_agent` + child, both parented to `session-editor`); `subagents.spec.ts` asserts the notice and no composer in the child pane, and the board row opens the child.
- `pnpm --filter @cadre/client screenshots` → Read PNGs.
- Commit: `test(desktop): native subagent scenarios and e2e`.

### Task 7: Suites, review, PR
- Rust workspace (`CARGO_PROFILE_*_DEBUG=0`, `CADRE_LIVE_RELAY=skip`), `pnpm test`, `pnpm -r typecheck`, client e2e (own vite port, `CADRE_TEST_BINARY`, `pnpm build` first).
- Codex review (piped), triage, fix.
- PR, merge when `MERGEABLE`, watch main.
