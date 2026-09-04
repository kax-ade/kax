# The slash-command menu: one command surface across three vendors

**Goal.** Typing `/` in the composer opens a menu, the way it does in the Claude and Codex
desktop apps — and the commands it offers behave the **same on `claude`, `codex` and
`gemini`/ACP**, because CADRE implements them rather than forwarding them to whichever
vendor happens to support one. Plus a small companion change: the current user appears in
the `@`-menu, labelled `(You)`.

Deferred and dropped commands are recorded in issue #592 rather than left out silently.

## 1. What exists today, measured

| fact | where |
|---|---|
| The `@`-menu is 520 lines of hard-won composer behaviour — capture-phase `keydown`, the prototype `value` setter, a re-entrancy latch, an IME guard, `[data-cadre-composer-root]` scoping, and the `textbox`-not-`combobox` aria reasoning | `packages/client/src/components/transcript/InlineMentionMenu.tsx` |
| The composer already has an `overlay` slot, positioned against the field, whose docstring says the `@`-menu is "the only user" | `packages/client/src/components/transcript/Transcript.tsx:1824,1859` |
| There is exactly one send seam | `packages/client/src/components/SessionPanel.tsx:996` (`sendInput`) |
| Claude's `initialize` response carries `commands: [{ name, description, argumentHint }]`, and the session retains the whole payload | `crates/cadre-claude-sdk/tests/fixtures/recorded/01-basic-turn.jsonl`; `Session::initialize_result` |
| The same payload is already read once, for the model harvest | `crates/cadre-adapter/src/claude/adapter.rs` |
| ACP's `available_commands_update` is **dropped on purpose**, noted as "CADRE models no slash-command list" | `crates/cadre-acp/src/normalize.rs:36` |
| The goal/loop engine exists and is vendor-independent | `crates/cadre-daemon/src/automation.rs` |
| `session.goal.set` / `session.loop.set` exist in the protocol and are **unreachable from the GUI** — the client controller has `setLoopStatus` and no goal API at all | `packages/protocol/src/commands.ts:394,430`; `packages/client/src/store/controller.ts` |
| The goal/loop design requires `/goal` and `/loop` to be "parsed **client-side into these ops** and never forwarded to the vendor as text", because forwarding "would start the vendor's engine alongside CADRE's, giving one session two independent continuation loops" | `docs/superpowers/specs/2026-09-01-goal-loop-design.md:209` |
| No model id is validated anywhere in the stack: `set_model("no-such-model-xyz")` answers success on claude and fails only when a turn runs | `crates/cadred/src/discovery.rs:20`; `MachineModelsWriteCmd`'s docstring |
| A model change is priced as T0 in place where `can_set_model`, T1 (restart) otherwise, and `rebind.rs` implements both | `packages/protocol/src/binding.ts` (`rebindTier`); `crates/cadre-daemon/src/rebind.rs:106,517` |
| The vendors are `claude`, `codex`, `gemini`, with `gemini` the ACP one | `packages/protocol/src/primitives.ts:18`; `ACP_VENDORS` |
| A self-mention is authorised, holds the message from the agent, and badges nobody — the sender is skipped explicitly | `crates/cadre-daemon/src/state.rs:1147`; `mentions.rs` (`is_held`); `session.rs:398` |

So: `/goal ship it` typed into a CADRE composer today does the one thing its own design
forbids, and nothing in the GUI can set a goal at all.

## 2. The principle

**Unify a command where CADRE can do it on all three vendors; leave it vendor-only where it
cannot. Never ship a uniform-but-worse command.**

The second half is not decoration — §4 applies it to `/context` and declines to unify it.

## 3. Where the registry lives

In `cadred`, advertised to clients. Not a table in the client, for the reason the goal/loop
design gives for putting its engine in the daemon: it is "what makes 'the CLI and the GUI
behave the same' true by construction rather than by discipline". A client-side table would
be a second place to update, and it would need the client to know each vendor's
capabilities.

## 4. Three tiers

### Tier 1 — CADRE implements it; identical on all three vendors

| command | why it is uniform |
|---|---|
| `/goal <condition>`, `/goal clear\|pause\|resume` | the engine is `automation.rs`, vendor-independent |
| `/loop <interval> <prompt>`, `/loop <prompt>`, `/loop clear\|pause\|resume` | same engine |
| `/model [id]` | T0 in place where `can_set_model` — claude in PR1, codex and gemini in #592; see §4.1 |
| `/diff`, `/review` | CADRE's own VCS (`cadre-vcs`, `worktree.status`, `worktree.openReview`) — vendor-independent by construction, and works on Perforce, which no vendor's `/diff` does |
| `/mcp` | `McpStatusData` is already normalized, and the MCP-parity work made the *loaded set* identical across vendors — unified by something already landed |

Each front-end action opens a surface that already exists: `/diff` the diff summary,
`/review` `worktree.openReview`, `/mcp` the MCP strip. A Tier 1 command that would need a
surface built for it is not in PR1 — see `/status` in §4.3.

`/model <id>` takes a **free-form id** and sends it verbatim: `/model glm-5.3` works on a
model no list names. Nothing validates model ids anywhere in the stack (§1), so refusing
one here would be inventing a check the daemon does not perform.

#### 4.1 `/model` on codex and gemini is deferred, and the refusal is stated

PR1 ships `/model` available only where `can_set_model` is registered — claude — and
refuses it elsewhere with the wording `ComposerModelPicker` already uses
(`modelVendorWhy`). That keeps the command and the picker beside it in agreement, which is
the property that matters most: a command that allows what the adjacent control refuses is
drift by construction.

Lifting the refusal is issue #592, not this design, because the uniform path is
`session.rebind { model, acceptTier: "T1" }` — which **restarts the agent process**. It
therefore needs a confirm step, like the takeover dialog, and `ComposerModelPicker` must be
un-deadened for those vendors in the same change.

### 4.3 `/status` is deferred, by the same test that dropped `/usage`

`/status` would be uniform — CADRE has the session, machine, model, turn and occupancy
state to compose it. It is deferred to #592 anyway because it has **no surface to open**:
there is no status panel, and inventing one inside a slash-command change is how a command
menu becomes a redesign. That is the same test `/usage` failed (usage renders inside the
transcript stream, `transcript/convert.ts`), and applying it to one and not the other would
be the defect.

### Tier 2 — the verb is uniform, the mechanism is the vendor's

Deferred to issue #592. Each needs a new `AgentSession` method plus a capability flag,
following the `can_set_model` / `vendorCanSetModel` pattern so a vendor that cannot do it
gives a **stated refusal** rather than a silently missing entry: `/compact` (CADRE already
observes `state: "compacting"` but cannot trigger it) and `/init` (one verb, per-vendor
target file).

`/compact` is blocked on measuring all three CLIs first, per the MCP-parity discipline —
that design's own note is that "the docs disagree with the CLI in two places and the CLI
wins".

### Tier 3 — genuinely vendor-only, harvested, shown in a separate labelled section

`/context`, `/doctor`, `/permissions`, `/hooks`, `/export`, `/resume`, `/rewind`,
`/agents`, and every project, user and plugin command. These **cannot** be unified: a
project command exists only where its file does.

**`/context` is here deliberately.** Claude's version is a measured token breakdown CADRE
cannot reproduce on codex, so a uniform approximation that shadowed it would be a
downgrade — the principle in §2, applied against the temptation to grow Tier 1.

Sources: claude's `initialize.commands`, and ACP's `available_commands_update`, which
`normalize.rs` stops dropping. Descriptions arrive **already localised by the vendor**
(several entries in the recorded fixture are Chinese), so they are not run through i18n, and
they are untrusted strings rendered as text, never as markup.

**Codex has no such list, and that is measured rather than assumed.** Its app-server
`InitializeResponse` carries `userAgent`, `codexHome`, `platformFamily` and `platformOs` and
nothing else, and no request or notification in the generated schema advertises commands
(`codex app-server generate-ts`, read 2026-09-05). Codex's slash commands are **RPC methods**
— `thread/goal/set`, `thread/goal/clear`, `thread/compact/start`, `review/start`,
`model/list`, `skills/list` — so there is nothing to harvest, and a codex session's menu is
CADRE's own commands alone.

That asymmetry is worth stating rather than leaving as a silence, and it cuts the other way
for Tier 2: `thread/compact/start` is exactly the mechanism a uniform `/compact` would need on
codex (#592), so the vendor that harvests worst is the one whose *unification* is best served.

### 4.2 Shadowing

A Tier 1 or Tier 2 command **always** shadows a vendor command of the same name. That is
the point of unification, and for `/goal` it is mandatory rather than tidy: claude
advertises its own `goal` (measured as M1 in the goal/loop design), and letting it through
is the two-engines failure §11 of that design exists to prevent.

## 5. Protocol: `session.commands`

Per **session**, not per machine — unlike models, which are memoised per vendor
executable. Project (`.claude/commands`), user and plugin commands depend on cwd and on
installed plugins.

```ts
/**
 * Who implements this command — **not** a rebind tier, and not the Tier 1/2/3 taxonomy of
 * §4, which is a design vocabulary rather than a wire one. A client needs exactly this
 * distinction: `cadre` commands it dispatches, `vendor` commands it sends as text.
 */
export const SlashCommandSource = z.enum(["cadre", "vendor"]);

/**
 * Why a command is unavailable on this session. An **enum the client localises**, not a
 * sentence — the pattern `MODE_REFUSAL_REASONS` / `modeRefusal()` already establishes.
 * Open, so an older client degrades an unknown reason instead of throwing.
 */
export const SlashCommandRefusal = openEnum(["vendorLacksCapability"]);

export const SlashCommand = z.object({
  /** No leading slash. */
  name: z.string().min(1),
  source: SlashCommandSource,
  /** **Vendor commands only** — see below. */
  description: z.string().optional(),
  /** The grammar, **vendor commands only**. */
  argumentHint: z.string().optional(),
  refusal: SlashCommandRefusal.optional(),
});

export const SessionCommands = z.object({
  type: z.literal("session.commands"),
  sessionId: SessionId,
  commands: z.array(SlashCommand),
});
```

Broadcast on every change and **replayed to a connection on attach**, following
`QueueState`'s rule exactly, including that an empty list is meaningful rather than
suppressed as "nothing to say".

Not a field on `SessionSummary`: the recorded fixture's entries are paragraph-length and
there are 80+ of them, while summaries broadcast constantly.

`refusal` carries §4.1's answer so the client renders a reason instead of deriving one from a
capability table it would have to keep in step with the daemon.

### 5.1 The wire carries capability, not prose

`description` and `argumentHint` are **vendor-only**. For a `cadre` command the client
supplies both from its own i18n catalogue, because this app ships `en` and `zh-CN` and a
daemon-authored English sentence is untranslatable. Vendor prose, by contrast, arrives
already localised by the vendor and must not be run through i18n at all.

### 5.2 An unknown `cadre` command is refused, never forwarded

A newer daemon can advertise a `cadre` command an older GUI cannot dispatch. That client says
so and sends **nothing**. Forwarding it would leak `/diff` to the vendor as text — the exact
failure §4.2 exists to prevent, arriving by version skew rather than by shadowing.

## 6. Extract the typeahead; do not write a second one

`useComposerTypeahead`, parameterised by a spec of `find(text, caret)`,
`match(query, items)` and `choose(item)` — which is a generalisation of what
`mentionQuery.ts` already exports (`findMentionQuery` / `matchPeople` /
`replaceMentionQuery`), not a rewrite. The hook keeps the DOM, keyboard and aria behaviour;
the two specs keep their own parsing rules.

The reason is in §1: every one of those 520 lines is a bug that was shipped once. A second
menu written from scratch reproduces them.

One capability the mention spec does not need: `choose` must be able to report *handled,
write nothing*, because picking a command can execute instead of inserting.

**The fence on the extraction** is that `inline-mention.test.tsx` passes unchanged.

## 7. Trigger and grammar

`/` opens the menu **only at offset 0** of the draft, and the query ends at the first
space. That is what the two desktop apps do, and it is what keeps `src/foo/bar` — typed
constantly in this repo — from opening a menu.

The menu closes once a space is typed; the highlighted row shows `argumentHint`, so
`/loop` says it wants an interval before the choice is committed. A hint row that survives
the space is nicer and is deliberately out of scope.

## 8. Execution

Picking from the menu only **writes text** (`/model ` with the caret past the space, so an
argument can follow). **Send** is what parses and executes, at the one seam
(`SessionPanel.tsx:996`). One parser, one execution point — the discipline `mentions.rs`
states for `is_held`: "two call sites deciding this independently is how a message ends up
logged as held on one path and sent on the other."

Unknown commands and Tier 3 commands fall through to `controller.sendInput` unchanged.
Claude executes slash commands in the stream-json mode CADRE drives it in — measured as M1
in the goal/loop design — so pass-through works.

**Effect dispatch splits, and should.** The registry unifies the command *surface*: name,
grammar, availability, refusal. State changes (`/goal`, `/loop`, `/model`) are daemon
verbs. Surface openings (`/diff`, `/review`, `/mcp`, `/status`) are front-end actions,
because the daemon cannot open a panel and `cadre` would print where the GUI opens. Same
name, same availability, same grammar; different rendering.

PR1 therefore adds `setGoal`, `setGoalStatus` and `setLoop` to the client controller, which
has none of them today.

## 9. `(You)` in the `@`-menu

`useMentionCandidates` stops excluding `me`; the self row sorts first, and its right-hand
column reads `(You)` where online/offline sits for everybody else — you are trivially
online.

**No protocol or daemon work.** The behaviour is already defined, and was traced rather
than assumed (§1): the sender is authorised via their own attached connection, any usable
mention holds the message, and `bump_pending` skips the sender. So:

> A self-mention is a note the agent never reads, held until your next message that names
> nobody, and it badges no one.

That is a real behaviour rather than a no-op, and it is the **opposite** of what
`mentionCandidates.ts` currently gives as its reason for excluding the reader. That
docstring is rewritten in the same change rather than left to contradict the code.

**The cost, stated.** Somebody who picks themselves mid-sentence gets a message the agent
does not see. What already tells a sender their message was held is to be confirmed during
implementation; if nothing does, that is a finding to report, not to paper over.

## 10. Scope

- **PR1** — `session.commands` + the daemon registry (Tier 1, `/model` per §4.1) + the
  typeahead extraction + the menu + `(You)`.
- **PR2** — the Tier 3 harvest into the vendor section of the same event. The list is a
  **pull** on the session (`vendor_commands`), paired with a cheap `vendor_commands_revision`
  the daemon polls on each agent event: an agent learns its commands *after* the spawn — claude
  milliseconds later with its handshake, an ACP agent whenever it likes — so an advertisement
  made at registration is complete only by luck, and a composer that spawned a chat and started
  typing would otherwise offer CADRE's commands alone until it re-attached. Comparing a
  revision rather than a list is what makes that poll affordable on a streaming turn.
- **PR3 and beyond** — issue #592.

## 11. Verification

- **Unit.** Trigger at offset 0 only, and `src/foo` never opening the menu. Argument
  parsing per Tier 1 command, including `/model glm-5.3`, `/goal clear`, `/loop 5m do x`
  and `/loop do x`. Send interception: a Tier 1 command produces **no** `session.input`;
  `/foo` does. `(You)` present, sorted first, and labelled.
- **The extraction fence.** `inline-mention.test.tsx` unchanged and green.
- **Rust.** Registry advertisement per vendor including the refusal string; the claude
  harvest against the recorded fixture; ACP `available_commands_update` normalized rather
  than dropped; replay on attach.
- **e2e.** `/` → menu → arrow → Enter, asserting Enter did **not** send the message —
  the trap `InlineMentionMenu`'s header documents as having shipped once.
- **Rendered.** A scenario in `registry.tsx` plus screenshots, because a GUI change is not
  verified until it has been seen.

Every new behaviour gets a test that fails without the change.

## 12. Open edges

- **Attachments.** A staged file plus a Tier 1 command: assistant-ui clears the composer on
  submit, so the file may be gone before the intercept runs. To be resolved in
  implementation and, if it cannot be prevented, reported through the composer's existing
  `problem` line rather than dropping a file silently.
- **Opening the picker from a bare `/model`.** Radix's `Select` needs its `open` state
  lifted into `ComposerModelPicker`. Only `open` moves; the component stays
  non-optimistic, which its own comments are emphatic about.
- **Accepted divergence.** `/clear` and `/compact` passed through as Tier 3 text move the
  **vendor's** context while CADRE's transcript keeps everything.
