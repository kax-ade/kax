# Goal and loop, for every provider

**Date:** 2026-09-01
**Status:** design, approved for planning
**Components:** `cadred`, `adapter`, `protocol`, `desktop`

## 1. Summary

CADRE gains two standing-automation features and closes a gap in a third:

- **`/goal <condition>`** — a session keeps taking turns until a condition is met.
- **`/loop <interval> <prompt>`** — a prompt is re-sent on a schedule, or self-paced.
- **plan/tasks** — already works for Claude and ACP; **Codex's plan is on the wire and CADRE drops it.**

The engine for goal and loop lives in **`cadred`**, not in the vendors. Both features then work
identically on Claude, Codex, and any ACP agent, and both are governable by the thing that makes CADRE
CADRE: a second human on the relay, another machine, `cadre ps`, a daemon reconnect.

Plan is **not** implemented by CADRE. It is the model's own checklist and CADRE only normalizes it.

The cost of this choice is stated plainly and accepted: **a Claude goal driven by CADRE is not
bit-identical to `claude`'s `/goal`.** It is a superset — pausable, budgeted, resumable, and visible to
everyone attached.

## 2. Measured facts

Every load-bearing claim below was measured against the installed binaries on 2026-09-01
(`claude` 217 MB bundle; `codex-cli 0.149.1`). Blog posts on `/goal` disagree with several of these and
are wrong.

| # | Claim | How it was measured |
|---|---|---|
| M1 | `/goal` **is** available in the stream-json mode CADRE drives Claude in | `init.slash_commands` contains `goal`; `/goal` returned `No goal set. Usage: /goal <condition>` as a local command — `is_meta: true`, `local_command_source`, `num_turns: 0`, `$0` |
| M2 | Claude's continuation loop runs in that mode | goal set, then a prompt it could not satisfy: 5 assistant turns with no input, ending `error_max_turns num_turns=7`; the model quoted "the hook's own feedback" |
| M3 | Each unmet verdict arrives as a plain `user` message | text is `"Stop hook feedback:\n[<objective>]: <reason>"`; not `is_meta`, no subtype |
| M4 | Achievement is **silent** on the wire | a goal that was met produced no verdict event at all |
| M5 | Claude's structured verdict never leaves the TUI | the renderer builds `goal_status` from `met · failed · iterations · tokens · durationMs · reason · condition · sentinel`; `grep -c goal_status` over two full stream-json logs = **0** while the loop provably ran |
| M6 | A Claude goal **does not survive a resume** | `--resume <id>` then `/goal` → `No goal set.` It is in-process session state |
| M7 | `/loop` works in that mode | one `/loop 1m …` produced 4 unsolicited turns in 4 minutes via `CronCreate {"cron":"*/1 * * * *"}` |
| M8 | A scheduled turn is invisible on the wire | each firing emitted a fresh `system/init` with the **same `session_id`** and **zero user messages** |
| M9 | Codex's goal is native and well-instrumented | app-server exposes `thread/goal/set`, `thread/goal/clear`, `goal/get`, and notifies `thread/goal/updated` / `thread/goal/cleared`; `ThreadGoalStatus` = `active · paused · blocked · usageLimited · budgetLimited` |
| M10 | Codex's goal **survives, and self-restarts on resume** | persisted in `goals_1.sqlite` keyed by thread; `deferGoalContinuation` exists **only on `thread/fork`**, never on `thread/resume` |
| M11 | Codex has no `/loop` | zero occurrences in the binary; its slash surface is `/goal /status /mcp /model /compact /plan /review /diff /new /init` |
| M12 | ACP has **no goal or loop concept** | `agent-client-protocol-schema-1.5.0`: the only "goal" strings are prose in the `Plan` docs |
| M13 | CADRE ignores Codex's plan | `normalize_app_server_notification` handles `turn/started · turn/completed · item/started · item/completed · error · thread/started` — `turn/plan/updated` and `item/plan/delta` fall through |

M10 is the sharpest: **CADRE resuming a Codex thread silently restarts someone else's autonomous
goal.** There is no resume-time flag to prevent it, so §11 makes quarantine an explicit step.

## 3. Scope

**In scope.** The `cadred` engine for goal and loop; protocol events and ops; per-provider driving;
read-only observation of vendor-owned automation on mirrored sessions; Codex plan normalization; the
UI strip above the composer; take-over and occupancy semantics.

**Out of scope.** A CADRE plan (never — §8). Cross-session goals. Multi-goal per session. Cost
enforcement beyond the per-goal token budget. Reimplementing Claude's `CronCreate` semantics such as
`durable` and the 7-day expiry; CADRE's loop has its own, simpler lifecycle (§6.3).

**Non-goal, explicitly.** Bit-identical parity with either vendor CLI. Where CADRE's semantics differ,
they are documented, not hidden.

### 3.1 Amendment: wrapping the vendors was reconsidered and rejected again

The alternative — wrap Claude's and Codex's native goal, wrap Claude's native loop, and build only
for ACP — was put properly on the table after this spec was written, and reviewed independently. It
was rejected, but two of the objections in §2 were **overstated** and are corrected here rather than
left standing:

- **M2 defeats "Claude emits nothing structured".** Bare `/goal` is a local command costing $0 and 0
  turns, so CADRE can query real vendor goal state for free after every turn. §7.2 previously
  inferred achievement from a turn ending with no injection; the query is better and is now the
  primary route there.
- **M6 is emulable.** Claude has no pause/resume, but a wrapper could `clear` and re-set from an
  objective it kept — so "no pause on Claude" was never the blocker it was presented as.

What actually decided it, once those two fell away:

1. **A wrapper is more total work, not less.** ACP has neither feature (M12, M16), so the engine has
   to exist regardless; wrapping is then two adapters *plus* an engine. Deferring ACP defers the
   work, it does not remove it.
2. **The cost saving is mostly illusory.** Claude's evaluator is a model call in the user's own
   session, billed to the same account. The saving is real only on Codex, where the *working model*
   self-certifies (M14) — and that saving exists precisely because the grading is weaker.
3. **"Achieved" would mean different things per provider.** An independent grader (M3) and a model
   marking its own homework (M14) are not the same claim, and one strip rendering both as
   `✔ Goal achieved` would flatten that.
4. **For loop specifically, wrapping contradicts §16**, which is already decided and implemented:
   Claude's `/loop` *is* `CronCreate`, so wrapping it means handing back the tool §16 withholds.

The independent review reached the same conclusion and added one finding worth recording as
**conditional**: if CADRE ever does drive a vendor-owned engine, `source` stops predicting
"can I control this" and must split into `owner` + `driver` + explicit capabilities. Under this
design it does not apply — `source: "vendor"` only ever appears on a mirrored session, which is
read-only by definition — so the field stays a sound control gate and the split is not made.

## 4. Architecture

```
                     ┌───────────────────────────────────────────┐
   /goal, /loop  ───► │  cadred · automation engine               │
   (composer, CLI)    │  objective · schedule · budget · turns    │
                     │  evaluator · persistence · pause/resume   │
                     └───────────────┬───────────────────────────┘
                                     │ injects turns, reads turn-end
              ┌──────────────────────┼──────────────────────┐
              ▼                      ▼                      ▼
        Claude (SDK)           Codex (app-server)      ACP / Gemini
        plan: TodoWrite        plan: turn/plan/*       plan: SessionUpdate::Plan
```

One engine, three transports. The engine never asks the vendor to run a goal or a loop; it only sends
prompts and watches turns end — two things every transport already supports.

**Two sources, one shape.** A mirrored session is one CADRE cannot drive, so there the vendor's own
automation is *observed* and rendered read-only. Both paths emit the same events, distinguished by
`source`:

| `source` | Origin | Controls |
|---|---|---|
| `cadre` | this engine | pause / resume / clear, subject to the write lease |
| `vendor` | the vendor's engine, seen from the mirror | none — CADRE does not own it |

## 5. Protocol

New event kinds in `packages/protocol/src/events.ts` (Zod is the source of truth; Go and Rust are
generated — never hand-edit `crates/cadre-protocol/src/generated.rs`).

```ts
export const AutomationSource = openEnum(["cadre", "vendor"]);
export const GoalStatus = openEnum(["active", "paused", "achieved", "failed", "cleared"]);

export const GoalCheck = z.object({
  met: z.boolean(),
  /** The evaluator's one-line justification. Untrusted model output — render as text. */
  reason: z.string().optional(),
  at: Timestamp,
});

export const GoalData = z.object({
  objective: z.string(),
  status: GoalStatus,
  source: AutomationSource,
  turns: z.number().int(),
  tokensUsed: z.number().int(),
  elapsedMs: z.number().int(),
  tokenBudget: z.number().int().optional(),
  maxTurns: z.number().int().optional(),
  lastCheck: GoalCheck.optional(),
  /** A vendor state with no CADRE equivalent — Codex's `blocked`, `usageLimited`, `budgetLimited`. */
  statusDetail: z.string().optional(),
  /** Set when this goal was adopted at take-over. */
  adoptedFrom: AutomationSource.optional(),
  setBy: UserId.optional(),
});
```

```ts
export const LoopStatus = openEnum(["active", "paused", "cleared"]);
export const LoopMode = openEnum(["interval", "dynamic"]);

export const LoopData = z.object({
  status: LoopStatus,
  source: AutomationSource,
  mode: LoopMode,
  prompt: z.string(),
  /** 5-field cron in the machine's local zone. `interval` mode only. */
  cron: z.string().optional(),
  /** `dynamic` mode only — the delay the agent asked for, clamped by the engine. */
  delaySeconds: z.number().int().optional(),
  fires: z.number().int(),
  lastFireAt: Timestamp.optional(),
  nextFireAt: Timestamp.optional(),
  maxFires: z.number().int().optional(),
  setBy: UserId.optional(),
});
```

Both are **replacements, not deltas**, exactly as `PlanData` is: the newest event is the whole state.
That is what makes the client derivation a fold over the event array with no reconciliation, and it is
why `status: "cleared"` exists rather than an absent event meaning cleared.

`GoalStatus` and `LoopStatus` are `openEnum`s like every other CADRE status enum, so a state a vendor
invents next month degrades to unknown instead of failing the schema. Codex's five states map onto
`active` plus `statusDetail` rather than widening the base enum — the base stays what the providers
genuinely agree on.

**`UserMessageData` gains one optional field**, because an injected turn must be attributable:

```ts
/** Absent means a human typed it. */
origin: openEnum(["goal_continuation", "loop_fire"]).optional(),
```

This is deliberately *not* an `InjectedSpanKind`. That enum describes material inside a turn's text
(`fullText` has it, `text` does not); this describes who caused the whole turn to exist.

**Ops** (client → daemon), each requiring the write lease and refusing the observer role:

```
session.goal.set    { sessionId, objective, tokenBudget?, maxTurns? }
session.goal.pause  { sessionId }
session.goal.resume { sessionId }
session.goal.clear  { sessionId }
session.loop.set    { sessionId, prompt, cron? , delaySeconds?, maxFires? }
session.loop.pause | resume | clear   { sessionId }
```

`/goal` and `/loop` typed in the composer are parsed **client-side into these ops** and are never
forwarded to the vendor as text. Forwarding would start the vendor's engine alongside CADRE's, giving
one session two independent continuation loops — the failure mode §11 exists to prevent.

Limits, matching the one vendor bound worth keeping: objective non-empty, ≤ 4000 characters.

## 6. The engine

Lives in `cadred` (Rust) beside the session manager, because that is the process that owns sessions,
outlives the GUI, and is what both the desktop app and `cadre` talk to. Putting it there is what makes
"the CLI and the GUI behave the same" true by construction rather than by discipline.

### 6.1 State

One `Automation { goal: Option<Goal>, loop: Option<Loop> }` per session, in session state and in the
existing `~/.cadre` store. At most one goal and one loop per session — setting a second replaces the
first, which is also what both vendors do.

### 6.2 Goal

The engine hooks the point where the daemon already learns a turn ended (`StopReason` / the vendor's
turn-completed event). On turn end, in order:

1. If no goal is `active`, do nothing.
2. Increment `turns`; add the turn's token usage — CADRE already normalizes it — to `tokensUsed`.
3. If `tokenBudget` or `maxTurns` is exceeded → `failed`, `lastCheck.reason = "budget reached"`. Stop.
   The budget is checked *before* evaluating so an exhausted goal costs no evaluator call.
4. Run the evaluator (§6.4). On `met` → `achieved`, stop. On error → leave `active`, record the reason,
   and do not inject; two consecutive evaluator errors → `failed`. Never treat an error as met.
5. Otherwise inject a continuation turn with `origin: "goal_continuation"`, carrying the objective and
   the evaluator's reason.

**Precedence.** A goal and a loop may both be active. At one turn end, at most **one** injection
happens and the goal wins; the loop's next fire is simply computed from the clock as usual. Without
this rule a session with both would inject two turns into the same instant.

**Idleness.** The engine injects only when the session is `alive` and idle with no human turn pending,
and never when the session is `occupied` (§11).

### 6.3 Loop

Two modes, mirroring what Claude's skill offers, with CADRE's own lifecycle:

- **`interval`** — a **period**, not a cron. `/loop 5m` is a duration; the cron in Claude's own
  implementation is a translation of one. A period also has no zone, which matters for an engine in a
  daemon that restarts and serves clients in other zones — "every weekday at 09:00" would need DST, a
  daemon that was down at 09:00, and a viewer elsewhere all answered. Calendar scheduling is
  deliberately out of scope and would arrive as a third mode, not by reinterpreting this one.
  Clamped to `[60, 86_400]`. Fires only while the session is idle; a fire that lands mid-turn is
  skipped, not queued, so a slow turn cannot build a backlog — but it is remembered as *overdue*, so
  the next idle fires at once instead of waiting another full period.
- **`dynamic`** — the agent chooses its own next delay, clamped to `[60, 3600]` seconds.

Each fire injects the stored prompt as a turn with `origin: "loop_fire"` and increments `fires`.
`maxFires` and an explicit clear are the only terminators; CADRE does **not** copy Claude's 7-day
auto-expiry, because a daemon-owned loop is visible in the strip and in `cadre ps` and therefore does
not need a timer to stop being forgotten.

### 6.4 The evaluator

A **one-shot side session on the same provider as the session being judged**, at that provider's cheap
tier. Same provider means no new credential; a separate session means the working model cannot steer
its own grader. This is Claude's design and the reason for it is sound: a model that did the work can
rationalise having done it. Codex's alternative — the working model calling `update_goal` — needs a
page of prose telling it not to declare victory, which is evidence against the approach.

Input: the objective, plus a bounded window of the recent transcript (assistant text, tool calls and
tool results — the evidence a verdict can rest on). Output: `{ met: bool, reason: string }`.

The evaluator judges **from what the session surfaced**, and does not run commands of its own. So an
objective phrased as a machine-checkable condition works and a vague one does not — which is a
property of goals in general, worth surfacing in the `/goal` help text rather than engineering around.

## 7. Provider adapters

### 7.1 Driving

Nothing vendor-specific is required. The engine sends a prompt and observes a turn ending; every
transport already does both. That is the whole payoff of §4.

### 7.2 Observing, for mirrored sessions

A mirror is read-only, so CADRE renders what the human's own CLI is doing, with `source: "vendor"`:

- **Claude** — the objective from `Goal set: <objective>`; each verdict from
  `"Stop hook feedback:\n[<objective>]: <reason>"` (M3), which yields `lastCheck` with `met: false`.
  Achievement is silent (M4), so a goal whose turn ends with no such injection is reported
  `achieved`. Turn and token counts come from CADRE's own accounting. `goal_status` is unavailable
  (M5) and must not be waited for.
- **Codex** — `thread/goal/updated` and `thread/goal/cleared` give everything directly (M9); the five
  vendor states map to `active` + `statusDetail`.
- **A vendor loop** cannot be read from the wire at all (M8). The one available signal is a repeated
  `system/init` on an unchanged `session_id`, which the mirror uses to synthesise a turn boundary
  (§9). No loop *state* is inferred — a mirrored vendor loop shows as injected turns, not as a strip.

## 8. Plan: closing the Codex gap

`plan` stays vendor-native on all three providers and CADRE never invents one. Claude's `TodoWrite` is
already promoted (`crates/cadre-adapter/src/claude/normalize.rs:111`); ACP's `SessionUpdate::Plan` is
already normalized (`crates/cadre-acp/src/normalize.rs:96`). Codex is the gap (M13):

- `turn/plan/updated` → a `plan` event, entries mapped onto `PlanEntry`.
- `item/plan/delta` → ignored, as `item/agentMessage/delta` already is: the client renders whole
  plans, and a delta that arrives without its base would render as a plan losing entries.

Codex has no per-entry priority, so entries take `medium` — the same choice `todo_write_plan` already
documents for `TodoWrite`, and for the same reason.

## 9. Turn boundaries

`splitRounds` opens a round on `role === "user"` (`packages/client/src/components/transcript/rounds.ts:300`)
and `agentBoard` clears sub-agents on `user_message` (`board.ts:115`). A vendor loop sends neither
(M8), so today every firing appends to one unbounded, headerless round and sub-agent rows accumulate
forever.

CADRE-driven automation fixes this for free: the engine injects a real `user_message` carrying
`origin`, so both derivations keep working untouched and the UI can label the turn *"continuing toward
the goal"* rather than showing an unexplained prompt.

For **mirrored** vendor loops the heuristic in §7.2 applies: a repeated `init` on an unchanged
`session_id` synthesises the boundary. This is the only place the heuristic is needed, and it is
confined to the mirror normalizer.

## 10. UI

One collapsed line per concern, in the existing slot above the composer
(`SessionPanel.tsx:1410`), ordered slowest-moving first:

```
◐ Goal · turn 7 · 143k · 4m12s — all unit tests pass and lint is clean   [pause] [stop]
    last check: 2 specs still failing in auth.test.ts
↻ Loop · every 1m · fired 4× · next in 22s                               [pause] [stop]
▸ Plan 3/7 · 2 agents running
```

- A new `AutomationStrip` renders the goal and loop rows; `AgentBoard` is unchanged and keeps the plan
  row. Each row renders `null` when it has nothing to say, so an ordinary session gains no chrome.
- Terminal states read identically on every provider, from the base fields alone:
  `✔ Goal achieved (4m 12s · 7 turns · 143.2k tokens)` /
  `✖ Goal could not be achieved (budget reached)`.
- With a `tokenBudget`, `tokensUsed` renders as `88k/200k` with a meter; without one, elapsed and turn
  count only. This is the only provider-visible difference, and it follows the data, not the vendor.
- `objective`, `prompt` and `lastCheck.reason` are model or user text: rendered as text, never markup.
- A `source: "vendor"` row renders with no controls at all.
- Both rows stay visible whenever both are live. A goal and a loop each cause turns to start on their
  own; the moment to notice that is not after the fact.
- New keys in `packages/client/src/i18n/catalogs/{en,zh-CN}/session.ts`.

## 11. Take-over and occupancy

One rule generates all of this: **automation runs only while the engine that owns it also owns the
session.**

### 11.1 `occupied` → `StopAndAwaken`

`takeover` on an occupied session stops the foreign process and awakens the conversation
(`crates/cadre-daemon/src/ops.rs:2004`). Then:

1. **Snapshot before stopping.** CADRE was already mirroring, so the objective is in hand from §7.2.
2. **Stop the process.** Claude's goal and its session-only crons die here (M6).
3. **Quarantine on awaken, before the first turn.**
   - Codex: `goal/get`; if active, `SetThreadGoalStatus(paused)`. **Mandatory** — by M10 a resumed
     thread continues its goal on its own and no resume-time flag prevents it. Note the id: for Codex
     the resume id is the runtime *thread* id, not the CADRE session id (`ops.rs:1434`), and
     `goal/get` is keyed by thread.
   - Claude: nothing for goals; read `.claude/scheduled_tasks.json` for durable crons and surface
     them. CADRE does not edit that file — it is the human's.
4. **Adopt, paused.** Recreate as a CADRE goal with `status: "paused"`, `source: "cadre"`,
   `adoptedFrom: "vendor"`, and show it with `[resume]`.

Paused rather than continued or discarded: continuing makes a new operator responsible for unattended
spend against an objective they have not read, and discarding throws away the previous operator's
intent at the moment it is most needed. Paused loses nothing and runs nothing.

### 11.2 The reverse direction

A CADRE-driven session can become `occupied`. CADRE **auto-pauses its own goal and loop** on that
transition and says so in the strip; otherwise it would inject turns into a conversation another
process is executing. Resuming is explicit, never automatic.

### 11.3 Lease take-over

`alive` with the lease held by someone else stops and restarts nothing — only the right to write
moves. Goal and loop therefore **keep running untouched**: they are state of the session, not of a
person. Only the controls follow the lease.

## 12. Roles

`set`, `pause`, `resume` and `clear` require the write lease and are refused for the observer role, in
the daemon and not only in the UI — the same shape as `input` and `decision` today
(`refuse_observer`). An observer sees the strip with no controls, as it already sees the composer.

`setBy` records who set it, so a strip that says *"set by alice"* answers the first question anyone
taking over a running session asks.

## 13. Persistence

Goal and loop records live in the existing `~/.cadre` session store, so they survive a daemon restart
— the point of owning the engine. On boot, a persisted `active` goal or loop is restored as
**`paused`**: the daemon cannot know whether the world moved under it while it was down, and silently
resuming autonomous spend across a restart is the one behaviour nobody asks for.

## 14. Testing

New or changed behaviour needs a test that fails without the change. Break it, watch it go red, put it
back.

**Rust (`cd crates && cargo test --workspace --locked --no-fail-fast`)** — engine tests against a fake
provider with a stubbed evaluator: met → `achieved` and no injection; not met → exactly one injection
carrying `origin`; budget exceeded → `failed` with no evaluator call; evaluator error → stays active,
two errors → `failed`; goal and loop both active → exactly one injection per turn end, goal winning;
`occupied` → both auto-paused; boot with a persisted active goal → restored paused; take-over of a
Codex thread → `SetThreadGoalStatus(paused)` before the first turn. Codex normalizer:
`turn/plan/updated` → a `plan` event; `item/plan/delta` → nothing. `ClaudeOptions` argv contains
`--disallowedTools CronCreate ScheduleWakeup` (§16) — assert on the argv, since an option that stops
being passed is otherwise a silent regression that only shows up as a stray unattended turn.

**TypeScript (`pnpm test`)** — `AutomationStrip` for each status including `source: "vendor"`
(no controls) and budget present/absent; `splitRounds` and `agentBoard` over a transcript whose turns
carry `origin`; the composer's `/goal` and `/loop` parsing, including that neither is ever sent as
text.

**e2e (`pnpm --filter @cadre/client test:e2e`)** — a scenario in `src/scenarios/registry.tsx` with a
live goal, a live loop and a plan simultaneously, asserting three rows and their controls. Keep the
spec file small; CI shards by file. Declare `test.describe.serial` if it shares mutable state.

Note the suite reads `@cadre/protocol` from `dist`, so build the protocol package after changing the
schema or the GUI will behave like the old code.

## 15. Risks

| Risk | Mitigation |
|---|---|
| Evaluator cost on every turn end | cheap tier; bounded transcript window; budget checked before evaluating so an exhausted goal costs nothing |
| Runaway spend from goal + loop together | `tokenBudget` and `maxTurns` in the base — possible precisely because CADRE owns the engine; both rows always visible; one injection per turn end |
| A vague objective loops forever | `maxTurns`; the `/goal` help text says conditions must be checkable; the strip shows every `lastCheck.reason`, so churn is visible rather than silent |
| Divergence from vendor CLI behaviour | accepted and documented; §2 records exactly what each vendor does so the difference is auditable |
| A human opens the same session in the vendor CLI directly | §11.2 auto-pauses on `occupied` |
| A model schedules its own turns, outside the engine | the vendor scheduler is disallowed (§16); creation is CADRE's monopoly |
| A project's pre-existing durable cron fires inside a CADRE session | §11.1 step 3 surfaces it; `CronList`/`CronDelete` stay available so it can be cancelled from inside |
| Evaluator inherits a compromised transcript and is steered | it is a separate session that only judges and runs no tools; its output is confined to `met` and a reason string, and the reason is rendered as text |

## 16. The vendor scheduler: disallowed

**Decision.** A CADRE-driven Claude session is spawned with
`--disallowedTools CronCreate ScheduleWakeup`. `CronList` and `CronDelete` stay.

This needs plumbing that does not exist yet: `cadre-claude-sdk`'s `ClaudeOptions` has no
`disallowed_tools` field (it sets `permission_mode` only), so one is added and passed through.

Three further measurements decided this:

| # | Claim | How it was measured |
|---|---|---|
| M14 | `CronCreate` is **auto-allowed** — CADRE's permission gate never sees it | run with the default permission mode and no `--dangerously-skip-permissions`: the call succeeded and `permission_denials` was `[]` |
| M15 | A model can write scheduled work into the user's repo | the tool result offers `durable`, which persists to `.claude/scheduled_tasks.json` and, per its own contract, resumes automatically on the next launch |
| M16 | `--disallowedTools` removes them cleanly | `init.tools` no longer lists them and the model answered *"I can't: the `CronCreate` tool isn't available in this session"* |

Why disallow rather than leave it:

1. **Uniformity, which is the requirement.** Codex and ACP have no scheduler (M11, M12). Leaving
   Claude's would make Claude sessions structurally different in precisely the way this design exists
   to remove — a second, parallel loop mechanism on one provider only.
2. **It cannot be governed at all.** By M14 the existing `can_use_tool` gate does not see it, so there
   is no lighter-touch option — no approval prompt, no per-call decision. It is allow-everything or
   nothing.
3. **It escapes the session.** By M15 a model can leave automation behind in the user's own repo that
   outlives the CADRE session, resurrects in the human's own `claude`, and was never visible in CADRE.
4. **§5 already settled the same argument.** Forwarding `/goal` to the vendor was rejected because one
   session would then have two independent continuation engines. A model-scheduled cron is that same
   hole reached by a different door.
5. **The failure is graceful** (M16), which is what makes 1–4 affordable.

`CronList` and `CronDelete` are kept deliberately: a project may already hold durable jobs that
auto-resume, and those should remain inspectable and cancellable from inside the session. Only
*creation* becomes CADRE's monopoly.

**Residual, not closed by this.** Pre-existing durable jobs still fire in a CADRE-spawned session;
disallowing creation does not retract what is already on disk. §11.1 step 3 surfaces them and CADRE
does not edit that file, because it is the human's.

**Follow-up, out of scope here.** The right long-term answer is to expose CADRE's own loop to the model
as a governed tool, so "check CI every five minutes" still works and lands in the engine of §6.3
instead of the vendor's. That is a separate spec; nothing above depends on it.

## 17. Implementation order

1. Protocol: `GoalData`, `LoopData`, `origin`, the ops. Regenerate Rust and Go. Add
   `disallowed_tools` to `ClaudeOptions` and pass `CronCreate ScheduleWakeup` (§16) — it belongs in
   step 1 because every later step assumes CADRE is the only scheduler in the session.
2. Codex plan normalization (§8) — smallest, independently useful, and it makes the plan row real on
   all three providers.
3. The loop engine (§6.3). No evaluator, so it lands and proves the injection path, `origin`, the
   round boundary, persistence, and occupancy pausing on its own.
4. `AutomationStrip` with the loop row (§10).
5. The goal engine and evaluator (§6.2, §6.4); the goal row.
6. Take-over quarantine and adoption (§11).
7. Mirror observation of vendor-owned goals (§7.2).
