import { z } from "./zod.js";

/**
 * # The event vocabulary, in its own module
 *
 * Extracted from `events.ts` for one reason: `search.ts` needs it, and `events.ts` needs
 * `search.ts` (`SessionSearchResult` is a member of `DaemonEvent`). Left where it was, that
 * pair is an import cycle whose failure mode is not a type error but a **runtime** one — the
 * second module to evaluate reads the first one's bindings while they are still in their
 * temporal dead zone, so `z.array(EventKind)` throws at import time and the whole package
 * fails to load. A leaf module both sides depend on cannot form the cycle.
 *
 * `events.ts` re-exports the name, so every existing importer is unaffected and the barrel
 * still carries exactly one `EventKind`.
 */
export const EventKind = z.enum([
  "assistant_text",
  "tool_call",
  "tool_result",
  "permission_request",
  "status",
  "error",
  "transcript_line",
  "user_message",
  "approval_resolved",
  /**
   * A `permission_request` that can no longer be answered — see {@link PermissionWithdrawnData}.
   *
   * Its own kind rather than an `approval_resolved` with a synthetic approver, and that is the whole
   * design decision. `approval_resolved` carries a `userId` and a `name`, and every row of it is
   * read — by a second viewer, by the audit trail, by the archive, forever — as *a person decided
   * this*. Manufacturing one for a request nobody answered would write a decision nobody made into
   * the permanent record, which is a strictly worse defect than the stale prompt it would clear.
   */
  "permission_withdrawn",
  /**
   * The agent is asking its human a **question** — see {@link AgentQuestionData}.
   *
   * Its own kind rather than a `permission_request` carrying options, and the distinction is the
   * one the audit trail rests on. `approval_resolved` means *a named person permitted something*,
   * and every reader of it — a second viewer, the archive, forever — reads it that way. An answer
   * to "which auth method?" is not a permission, and recording one as an approval makes that
   * sentence less true for every other row.
   *
   * Measured, not inferred: Claude's `AskUserQuestion` arrives as an ordinary `can_use_tool` ask
   * with `requires_user_interaction` set, which is the vendor saying allow/deny is not the control
   * this needs. Before this kind existed CADRE showed **Allow / Deny** for it, and allowing ran the
   * tool with no answers in it — the model was told `"…?"=(no option selected)` and carried on.
   */
  "agent_question",
  /**
   * A person answered — or deliberately skipped — an {@link AgentQuestionData}. See
   * {@link QuestionAnsweredData}.
   *
   * A **skip is this event**, not a `permission_withdrawn`: somebody chose it, and it must stay
   * distinguishable from nobody answering. That is the same line the existing pair draws between
   * `approval_resolved` and `permission_withdrawn`, applied to questions.
   */
  "question_answered",
  /**
   * The conversation's binding changed (§4.2). In the *normalized log* rather than only on the
   * wire, so a rebind survives archival and replay-on-attach: a T1 restart must be visible to
   * someone reading the conversation later, not just to whoever had a view open at the time.
   */
  "binding_changed",
  /**
   * The agent's execution plan, in full — see {@link PlanData}. Adopted from ACP v1's `plan`
   * session update, and the reason it is adopted rather than invented is that CADRE modelled plan
   * mode **nowhere**: both vendors emit plan updates and both were discarded at the adapter.
   *
   * A **replacement**, never a delta: an emitter sends every entry with its current status and a
   * reader replaces whatever it held. That is ACP's rule and it is the one worth keeping — a plan
   * delta needs entry identity, which neither vendor supplies reliably.
   */
  "plan",
  /**
   * A chunk of the agent's own reasoning — see {@link AgentThoughtChunkData}. ACP v1
   * `agent_thought_chunk`.
   *
   * Reasoning was previously **discarded** on the SDK path (`claude/normalize.rs` drops
   * `thinking` blocks) and **disguised** on the transcript path, where `claude_tail` promotes it to
   * a `status` with `phase: "thinking"`. A status is an aside about the session; reasoning is
   * content the model produced, and a renderer that cannot tell them apart cannot offer to hide
   * one without hiding the other.
   */
  "agent_thought_chunk",
  /**
   * Context-window and cost reporting — see {@link UsageUpdateData}. ACP v1 `usage_update`.
   *
   * Deliberately as poor as ACP v1's, and that is a decision rather than an oversight: v1 carries
   * `used`/`size` plus an optional cost and has **no input/output/cache breakdown** at all
   * (`PromptResponse.usage` is unstable-only). Modelling a richer shape here would make the
   * projection lossy in the one direction D7 cares about, and both vendors' richer numbers can
   * ride in `_meta` when a consumer needs them.
   */
  "usage_update",
  /**
   * Where the agent's foreground work is — see {@link StateUpdateData}. **CADRE-native** (§3b of
   * the ACP-alignment design), taken from ACP v2's `state_update`, which has no v1 equivalent.
   *
   * This is the kind that closes bug class 2. Before it, CADRE could not tell *this turn settled*
   * from *the session is idle*: the only settle signals in the vocabulary were a `status` phase
   * per vendor (`result`, `turn/completed`) that a reader had to know by name, and a 10-second
   * transcript-silence timer standing in for the ones that never arrive. A phase is an aside about
   * the session; a state is a claim about it, and only the second can be asked on attach.
   *
   * **One per session, never per turn**, and that is the load-bearing half of the decision. ACP v2
   * moved the lifecycle off the turn for a measured reason: its v1 `PromptResponse` carried the
   * `stopReason`, so an agent had to hold the prompt response open until everything settled, which
   * deadlocked whenever background work outlived the turn (the Claude ACP bridge's #851/#876/#976).
   * v2's `PromptResponse` now acknowledges *acceptance* only and says so in its own description.
   * CADRE has a second reason v2 does not: a session has many senders, so "whose turn" is a lease
   * question ({@link Turn}) and putting a second meaning on the word is how `SessionClass` went
   * wrong — see {@link SessionState}.
   */
  "state_update",
  /**
   * A standing objective the session works toward on its own — see {@link GoalData}.
   *
   * **CADRE-native, and deliberately not a projection of either vendor's.** Both ship a `/goal`
   * (`claude`'s is a Stop-hook loop, `codex`'s a `thread_goals` row) and neither is usable as the
   * source of truth here: Claude's emits nothing structured — its `goal_status` never leaves the
   * TUI, and an *achieved* goal produces no event at all — while ACP has no goal concept in the
   * protocol whatsoever. So a projection would be empty on one provider and impossible on another.
   *
   * A **replacement**, never a delta, for the same reason {@link PlanData} is: the newest event is
   * the whole state, which is what lets a client fold the array with no reconciliation. Hence
   * `status: "cleared"` rather than an absent event standing in for it.
   */
  "goal",
  /**
   * A prompt the session re-sends on a schedule — see {@link LoopData}.
   *
   * Also CADRE-native, and here the vendors offer even less: `codex` has no scheduler and neither
   * does ACP, so only Claude has anything, and what it has is a *tool* the model calls rather than
   * session state anyone can read. A CADRE-driven session disallows that tool
   * (`docs/superpowers/specs/2026-09-01-goal-loop-design.md` §16) precisely so that this kind is the
   * only answer to "is anything scheduled here" — two schedulers on one session is one too many.
   *
   * A replacement, as `goal` is.
   */
  "loop",
  /**
   * The MCP servers this session has, and where each one stands — see {@link McpStatusData}.
   *
   * Both vendors report this and both reports were **discarded** at the adapter: claude's
   * `system/init` frame carries `mcp_servers: [{name, status}]` and collapsed to
   * `{phase: "init"}`; codex's `mcpServer/startupStatus/updated` notifications fell through the
   * `_ => Vec::new()` arm. So a session whose only MCP server failed to start looked exactly like a
   * session with none, and the protocol's own `SpawnArgs.mcpServers` had no visible effect.
   *
   * A **replacement**, never a delta, as `plan` and `goal` are: the newest event is the whole
   * roster. A vendor that reports one server at a time (codex) is folded by its adapter before it
   * reaches the log, so a reader never has to reconcile.
   */
  "mcp_status",
  /**
   * One subagent's lifecycle and progress — see {@link SubagentData}.
   *
   * Claude reports these on `system/task_started|task_progress|task_updated|task_notification`
   * and Codex as a child thread's own `thread/started` and `turn/*`; both were collapsed to a bare
   * `status` (Claude) or leaked into the parent's transcript (Codex, #1033). Each event is a
   * **complete snapshot of one agent**, never a patch: a reader keeps the newest per
   * `subagentId`, which is also why the event carries that id under the same key every other
   * subagent-tagged event does.
   */
  "subagent",
  /**
   * A pull request this session opened — see {@link PrData}.
   *
   * Claude writes a `pr-link` record carrying `{sessionId, prNumber, prUrl, prRepository}` when a
   * PR it opened is recognised, and the adapter **discarded it** in both normalizers, so a session
   * that had opened one read exactly like a session that never had. The fact arrives in the
   * transcript that is already being read, so it costs no network call, no credential and no rate
   * limit — unlike `vcs.remote.prs`, which asks `gh` what is open now and is silent when `gh` is
   * absent. That one describes the branch; this one describes the session.
   *
   * **Additive, never a replacement**, unlike `plan`/`goal`/`mcp_status`. Those carry a whole roster
   * because a vendor reports one, so the newest event is the state. This is one PR, once: a session
   * that opens three emits three, and a reader keeps the set rather than the last one.
   */
  "pr",
]);
export type EventKind = z.infer<typeof EventKind>;
