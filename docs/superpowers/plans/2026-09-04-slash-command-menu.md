# Slash-command menu — implementation plan

> **Execution note.** This plan is written for the session that will execute it inline (the
> repo forbids handing implementation to another model, and this session is the implementer).
> It therefore locks down the things that are expensive to get wrong — wire shapes, module
> boundaries, function signatures, the test list and the exact commands — and does not
> duplicate implementation bodies that will be written directly into the tree. Steps use
> checkbox syntax for tracking.

**Goal:** `/` in the composer opens a command menu whose CADRE commands behave identically on
`claude`, `codex` and `gemini`/ACP; the `@`-menu lists the current user as `(You)`.

**Spec:** `docs/superpowers/specs/2026-09-04-slash-command-menu-design.md`. Deferred and
dropped commands: issue #592.

**Architecture:** `cadred` advertises the command set per session (`session.commands`,
broadcast on change and replayed on attach, like `queue.state`). The client renders it
through a typeahead extracted from the existing `@`-menu, and dispatches `source: "cadre"`
commands at the single send seam instead of forwarding them as text.

**Tech stack:** Zod → JSON Schema → Rust codegen for the wire; Rust (`cadre-daemon`,
`cadre-adapter`, `cadre-acp`) for the registry and harvest; React + assistant-ui for the
composer; vitest + Playwright.

---

## Two decisions this plan adds to the spec

Both are amendments to `§5` and are committed with Task 1.

**1. The wire carries capability, not prose.** `description` and `argumentHint` on the wire
are for **vendor** commands only. For `cadre` commands the client supplies both from its i18n
catalogue, because the repo ships `en` and `zh-CN` and a daemon-authored English sentence
would be untranslatable. A refusal travels as a **reason enum** the client localises, which is
the pattern `MODE_REFUSAL_REASONS` / `modeRefusal()` already establishes — not as a sentence.

**2. An unknown `cadre` command is refused, never forwarded.** If the daemon advertises a
`source: "cadre"` command this client does not know how to dispatch (a newer daemon, an older
GUI), the client says so and sends nothing. Forwarding it would leak `/diff` to the vendor as
text, which is the exact failure `§4.2` exists to prevent, arriving by version skew instead of
by shadowing.

## File map

| file | responsibility |
|---|---|
| `packages/protocol/src/events.ts` | `SlashCommandSource`, `SlashCommandRefusal`, `SlashCommand`, `SessionCommands`; union entry |
| `crates/cadre-daemon/src/commands_registry.rs` *(new)* | which commands exist for a session, and their refusals. Pure — no state lock, no adapter, so every rule is unit-testable without a daemon (the split `mentions.rs` documents) |
| `crates/cadre-daemon/src/state.rs` | `emit_session_commands` / `reply_session_commands`, beside the queue pair |
| `crates/cadre-daemon/src/ops.rs` | replay on attach; re-emit on rebind |
| `packages/client/src/store/store.ts` | `commands: Map<sessionId, SlashCommand[]>`, `setCommands`, `clearCommands` |
| `packages/client/src/store/controller.ts` | reduce `session.commands`; add `setGoal`, `setGoalStatus`, `setLoop` |
| `packages/client/src/components/transcript/composerTypeahead.ts` *(new)* | the extracted engine: DOM, keyboard, aria. Parameterised by a spec |
| `packages/client/src/components/transcript/slashQuery.ts` *(new)* | the `/` trigger's parsing rules only |
| `packages/client/src/components/transcript/slashCommands.ts` *(new)* | the CADRE command table, argument grammar, and parse → intent |
| `packages/client/src/components/transcript/SlashCommandMenu.tsx` *(new)* | the menu, rendered through the overlay slot |
| `packages/client/src/components/transcript/InlineMentionMenu.tsx` | refactored onto the hook; `(You)` row |
| `packages/client/src/components/transcript/mentionCandidates.ts` | stop excluding the reader |
| `packages/client/src/components/SessionPanel.tsx` | overlay wiring + dispatch at `sendInput` |
| `packages/client/src/i18n/catalogs/{en,zh-CN}/session.ts` | command labels, hints, refusals, `(You)` |

---

## Task 1 — the wire

**Files:** modify `packages/protocol/src/events.ts`; test
`packages/protocol/src/events.test.ts`; regenerate
`packages/protocol/schema/generated/*.json` and `crates/cadre-protocol/src/generated.rs`.

- [ ] **Step 1: failing test** in `events.test.ts` — a `session.commands` event with one
  `cadre` and one `vendor` entry parses through `DaemonEvent`; an unknown `source` degrades
  rather than throwing (that is what `openEnum` buys); a `refusal` the client does not know
  degrades the same way.
- [ ] **Step 2:** `pnpm --filter @cadre/protocol test` — expect failure naming `session.commands`.
- [ ] **Step 3:** add the schemas next to `QueueState` (~line 1213), with docstrings in the
  house style stating: per session not per machine; broadcast on change **and** replayed on
  attach; prose is client-side for `cadre` and wire-side for `vendor`.

```ts
export const SlashCommandSource = z.enum(["cadre", "vendor"]);
export const SlashCommandRefusal = openEnum(["vendorLacksCapability"]);
export const SlashCommand = z.object({
  name: z.string().min(1),              // no leading slash
  source: SlashCommandSource,
  description: z.string().optional(),   // vendor only
  argumentHint: z.string().optional(),  // vendor only
  refusal: SlashCommandRefusal.optional(),
});
export const SessionCommands = z.object({
  type: z.literal("session.commands"),
  sessionId: SessionId,
  commands: z.array(SlashCommand),
});
```

- [ ] **Step 4:** add `SessionCommands` to the `DaemonEvent` union (~line 1731).
- [ ] **Step 5:** `pnpm --filter @cadre/protocol generate`
- [ ] **Step 6:** `cargo run -p cadre-protocol --bin generate` (from `crates/`)
- [ ] **Step 7:** `pnpm --filter @cadre/protocol test` and
  `cargo test -p cadre-protocol` — both green, including `generated_fresh.rs`.
- [ ] **Step 8:** `pnpm --filter @cadre/protocol build` — the GUI loads protocol from `dist`,
  so skipping this makes the app behave like the old code.
- [ ] **Step 9:** commit, including the spec amendment from "Two decisions" above.

## Task 2 — the daemon registry

**Files:** create `crates/cadre-daemon/src/commands_registry.rs`; modify `lib.rs`,
`state.rs`, `ops.rs`.

- [ ] **Step 1: failing tests** in the new module: claude yields `/model` with no refusal;
  codex and gemini yield `/model` with `vendorLacksCapability`; all three yield `/goal`,
  `/loop`, `/diff`, `/review`, `/mcp` identically (that identity **is** the unification, so it
  is asserted rather than assumed); no `/status`, `/usage`, `/context` (deferred, #592).
- [ ] **Step 2:** `cargo test -p cadre-daemon commands_registry` — fails to compile.
- [ ] **Step 3:** implement `pub fn cadre_commands(can_set_model: bool) -> Vec<SlashCommand>`.
  Keyed on the **capability**, not on the vendor name, so a fourth vendor inherits the answer —
  the reasoning `ACP_VENDORS` and `TERMINAL_CAPABLE_VENDORS` state.
- [ ] **Step 4:** `state.rs` — `emit_session_commands` / `reply_session_commands`, mirroring
  `emit_queue_state` / `reply_queue_state` exactly, including the asymmetry comment (a reply
  is sent even when empty; a broadcast fires on change).
- [ ] **Step 5:** `ops.rs` — call `reply_session_commands` in `attach` beside
  `reply_queue_state`; re-emit after a rebind, since `can_set_model` belongs to the binding.
- [ ] **Step 6:** `cargo test -p cadre-daemon` green.
- [ ] **Step 7:** commit.

## Task 3 — store and controller

**Files:** modify `packages/client/src/store/store.ts`,
`packages/client/src/store/controller.ts`; test `store.test.ts`.

- [ ] **Step 1: failing tests** — `session.commands` replaces a session's list wholesale (as
  `setQueue` does, so an empty list clears the menu); a disconnect clears every list;
  `setGoal` / `setGoalStatus` / `setLoop` send the right command shape and record a send
  failure with a textless failure descriptor (the `setLoopStatus` pattern: it must not
  displace a failed message holding the only copy of somebody's typing).
- [ ] **Step 2:** `pnpm --filter @cadre/client test store` — fails.
- [ ] **Step 3:** implement, following `queues` / `setQueue` / `clearQueues` for the state half
  and `setLoopStatus` for the command half.
- [ ] **Step 4:** tests green. **Step 5:** commit.

## Task 4 — extract the typeahead

**Files:** create `composerTypeahead.ts`; modify `InlineMentionMenu.tsx`. The fence is that
`inline-mention.test.tsx` passes **unchanged**.

- [ ] **Step 1:** run `pnpm --filter @cadre/client test inline-mention` first and record the
  pass count — that number is the fence, and a fence you never read is not one.
- [ ] **Step 2:** create the hook with the spec interface:

```ts
export interface TypeaheadSpec<T> {
  find(text: string, caret: number): { start: number; query: string } | undefined;
  match(query: string, items: readonly T[]): T[];
  /** `undefined` means handled — write nothing. Commands execute; mentions insert. */
  replace(text: string, found: { start: number; query: string }, caret: number, item: T):
    { text: string; caret: number } | undefined;
  key(item: T): string;
  /** A typed space that finishes an item outright, or `undefined` for triggers without one. */
  completeOnSpace?(query: string, items: readonly T[]): T | undefined;
}
```

  Everything that touches the DOM moves in verbatim: the capture-phase keydown, the prototype
  `value` setter with the caret restored **before** the dispatch, the `dismissed` /
  `dismissedRun` latches, the IME guard, the `MutationObserver` re-attach, the
  `[data-cadre-composer-root]` scoping and the whole aria arrangement. No behaviour changes in
  this task.
- [ ] **Step 3:** rewrite `InlineMentionMenu` to supply the mention spec and render rows.
- [ ] **Step 4:** `pnpm --filter @cadre/client test inline-mention` — same count, still green.
- [ ] **Step 5:** commit.

## Task 5 — the `/` trigger

**Files:** create `slashQuery.ts`; test `slashQuery.test.ts`.

- [ ] **Step 1: failing tests** — opens at offset 0 only; `hello /x` does not open; `src/foo`
  does not open (the case that matters most in this repo); the query ends at the first space;
  a leading space before `/` does not open it; `/` after a newline does not open it (offset 0
  means the draft, not the line — a command is the whole message or it is not a command).
- [ ] **Step 2:** run, fail. **Step 3:** implement `findSlashQuery` / `matchCommands` /
  `replaceSlashQuery`. **Step 4:** green. **Step 5:** commit.

## Task 6 — the command table and parse

**Files:** create `slashCommands.ts`; test `slashCommands.test.ts`.

- [ ] **Step 1: failing tests** for parse → intent:
  `/model glm-5.3` → `{ kind: "model", id: "glm-5.3" }` (an id no list names, per §4);
  `/model` → `{ kind: "openModelPicker" }`;
  `/goal ship it` → `{ kind: "goal", objective: "ship it" }`;
  `/goal clear|pause|resume` → `{ kind: "goalStatus", status }`;
  `/loop 5m do x` → `{ kind: "loop", schedule: { mode: "interval", everySeconds: 300 }, prompt: "do x" }`;
  `/loop do x` → `{ kind: "loop", schedule: { mode: "dynamic" }, prompt: "do x" }`;
  `/loop clear` → `{ kind: "loopStatus", status: "cleared" }`;
  `/diff`, `/review`, `/mcp` → their surface intents;
  a `cadre` command with a `refusal` → `{ kind: "refused", refusal }`;
  an **unknown** `cadre` command → `{ kind: "unsupported", name }`, never a pass-through
  (decision 2 above);
  `/compact`, `/foo`, and any `vendor` command → `undefined`, meaning "send as text".
  Objective limit: non-empty, ≤ 4000 characters, per the goal/loop design §5.
- [ ] **Step 2:** run, fail. **Step 3:** implement the table and `parseSlashInput`.
  Interval grammar: `5m`, `90s`, `2h`, clamped to `[60, 86_400]` by the engine — the client
  parses, the daemon clamps, and the test asserts the parse only.
- [ ] **Step 4:** green. **Step 5:** commit.

## Task 7 — the menu

**Files:** create `SlashCommandMenu.tsx`; modify `SessionPanel.tsx`, both i18n catalogues;
test `slash-menu.test.tsx`.

- [ ] **Step 1: failing tests** — `/` opens a listbox; rows show CADRE commands first, then a
  labelled vendor section; a refused command renders its localised reason and cannot be
  chosen; arrowing moves `aria-selected`; **Enter chooses and does not send the message**;
  Escape dismisses without dismissing anything behind it; the row for `/loop` shows its
  argument hint.
- [ ] **Step 2:** run, fail.
- [ ] **Step 3:** implement, rendering through `useComposerTypeahead` and the composer's
  `overlay` slot beside `InlineMentionMenu`. i18n keys under `session.commands.*`: one label
  and hint per CADRE command, plus `refusal.vendorLacksCapability` and `vendorSection`.
  zh-CN gets real translations, not English copies.
- [ ] **Step 4:** green. **Step 5:** commit.

## Task 8 — dispatch at the send seam

**Files:** modify `SessionPanel.tsx` (`sendInput`, line ~996); test
`slash-dispatch.test.tsx`.

- [ ] **Step 1: failing tests** — `/goal ship it` calls `controller.setGoal` and **no**
  `sendInput`; `/model glm-5.3` calls `setModel` with exactly that id; `/compact` and `/foo`
  reach `sendInput` unchanged; a refused `/model` on codex calls nothing and shows the
  reason; an unsupported `cadre` command calls nothing and says so.
- [ ] **Step 2:** run, fail. **Step 3:** implement: parse first, dispatch or fall through.
- [ ] **Step 4:** green. **Step 5:** commit.

## Task 9 — `(You)`

**Files:** modify `mentionCandidates.ts`, `InlineMentionMenu.tsx`, both catalogues; test
`mentionCandidates.test.ts`, `inline-mention.test.tsx`.

- [ ] **Step 1: failing tests** — the reader appears, sorts first, and carries `self: true`;
  the row renders `(You)` in place of online/offline; everybody else is unchanged.
- [ ] **Step 2:** run, fail.
- [ ] **Step 3:** implement, and **rewrite the docstring** that currently gives the reader's
  exclusion as a decision — replacing it with what §9 of the spec establishes: a self-mention
  is a note the agent never reads, held until the next message that names nobody, badging no
  one.
- [ ] **Step 4:** green. **Step 5:** find what tells a sender their message was held; if
  nothing does, record it in #592 rather than inventing a surface here.
- [ ] **Step 6:** commit.

## Task 10 — see it, then the whole suite

- [ ] **Step 1:** add a scenario to `packages/client/src/scenarios/registry.tsx` with the menu
  open over a session that has both CADRE and vendor commands.
- [ ] **Step 2:** `pnpm --filter @cadre/client screenshots`, then Read the PNGs. A GUI change
  is not verified until it has been seen.
- [ ] **Step 3:** an e2e spec: type `/`, arrow, Enter, assert the message did **not** send.
  Keep it small — CI shards by file.
- [ ] **Step 4:** `pnpm --filter @cadre/client test:e2e`, then `pnpm test`, then
  `cd crates && cargo test --workspace --locked --no-fail-fast` with `CADRE_GO_RELAY_BIN` set
  or `CADRE_LIVE_RELAY=skip` chosen deliberately.
- [ ] **Step 5:** commit.

## Task 11 — review, then merge

- [ ] **Step 1:** own pass over the whole diff.
- [ ] **Step 2:** one independent pass — Codex CLI at the absolute path, diff **piped**,
  content inline, told not to touch the filesystem.
- [ ] **Step 3:** triage every finding against the source: confirmed, rejected with a reason,
  or needs a decision. Nothing applied unexamined, nothing dropped silently.
- [ ] **Step 4:** fix, re-run the affected suites, then open the PR saying which review route
  was used. Merge once `mergeable=MERGEABLE`; do not wait for CI. Watch the run afterwards.

## Task 12 — PR2: the vendor harvest

**Files:** `crates/cadre-adapter/src/claude/adapter.rs`, `crates/cadre-acp/src/normalize.rs`,
`crates/cadre-daemon/src/{commands_registry,state}.rs`, `SlashCommandMenu.tsx`.

- [ ] **Step 1: failing test** — the recorded fixture's `initialize` response yields the
  vendor commands, with `_redacted` entries and malformed rows skipped rather than failing the
  harvest.
- [ ] **Step 2:** harvest `commands` from `initialize_result` beside the model harvest.
- [ ] **Step 3:** ACP — map `available_commands_update` instead of dropping it, and **correct
  the comment at `normalize.rs:36`**, which will otherwise still say CADRE models no
  slash-command list.
- [ ] **Step 4:** merge vendor commands into the advertisement, CADRE winning every name
  collision (§4.2), and emit on update.
- [ ] **Step 5:** codex — establish whether its app-server exposes a command list at all. If
  it does not, say so in the spec and in #592 rather than leaving a silent asymmetry.
- [ ] **Step 6:** client renders the vendor section from the wire's own `description` and
  `argumentHint`, as untrusted text, never markup, and never through i18n.
- [ ] **Step 7:** full suites, review loop as Task 11, PR, merge.

---

## Self-review

**Spec coverage.** §3 registry → T2. §4 Tier 1 → T2, T6, T8. §4.1 `/model` refusal → T2, T6,
T8. §4.3 `/status` deferred → asserted absent in T2. §5 wire → T1 (+ the two amendments). §6
extraction → T4. §7 trigger → T5. §8 execution → T6, T8. §9 `(You)` → T9. §10 scope → T1–T11
are PR1, T12 is PR2. §11 verification → T10. §12 open edges: attachments and the picker's
`open` state are handled inside T7/T8; the held-message surface is T9 step 5.

**Type consistency.** `SlashCommand` fields are `name`/`source`/`description`/`argumentHint`/
`refusal` in T1, T2, T6, T7 and T12 alike; intents are `model`/`openModelPicker`/`goal`/
`goalStatus`/`loop`/`loopStatus`/`diff`/`review`/`mcp`/`refused`/`unsupported` in both T6 and
T8; the store method is `setCommands` in T3 and T7.

**Gap found and closed while reviewing:** T2 originally advertised commands without ever
re-emitting them, so a rebind that changed `can_set_model` would leave `/model` refused on a
session that could now accept it. T2 step 5 now re-emits on rebind.
