# One question card for every agent

**Date:** 2026-09-04
**Component:** `protocol`, `adapter`, `cadred`, `desktop`
**Status:** approved

## Problem

An agent that stops to ask its human a *question* — not for permission, for a
decision only they can make — has nowhere to ask it in CADRE. There is one
agent→human surface in the whole app and it has two buttons on it.

What is actually there today:

- `PermissionPrompt` (`packages/client/src/components/PermissionPrompt.tsx`)
  renders **Allow / Deny** for a `permission_request`, chosen by
  `permissionBar.ts` as the latest unanswered one. That is the only place a
  running agent can address a person.
- The Claude adapter already receives `AskUserQuestion`. It is in the tools list
  of every recorded init frame
  (`crates/cadre-claude-sdk/tests/fixtures/recorded/*.jsonl`), and when the CLI
  asks for it the adapter emits an ordinary `permission_request` carrying
  `{requestId, tool, input, requiresUserInteraction}`
  (`crates/cadre-adapter/src/claude/adapter.rs:492`). So a question whose input
  is a list of questions and options renders as **Allow / Deny** on a tool named
  `AskUserQuestion`. Allowing it runs the tool with no answers in it.
- `requiresUserInteraction` reaches the client and **nothing reads it**. The flag
  is the vendor stating, on that ask, that allow/deny is not the control it
  needs — `crates/cadre-claude-sdk/src/wire.rs` puts it as "the tool's own card
  *is* the interaction surface. A remote approver must be told, not silently
  offered a button that means something else."
- The answer channel cannot carry an answer.
  `AgentOperation::RespondPermission { request_id, allow: bool, scope, by }`
  (`crates/cadre-adapter/src/contract.rs:117`) is a boolean.
  `PermissionResult::Allow { updated_input, updated_permissions }`
  (`crates/cadre-claude-sdk/src/permission.rs:66`) models the vendor's
  "allow, but with this changed" mechanism and is documented as unused.
- Codex has no question method at all: `APPROVAL_METHODS`
  (`crates/cadre-adapter/src/codex_app_server/protocol.rs:57`) is five approval
  requests and nothing else.
- ACP v1 `elicitation/*` is how `claude-agent-acp` surfaces `AskUserQuestion`,
  and the ACP alignment design records that "CADRE has no equivalent. Not scoped
  above." (`2026-08-17-acp-alignment-and-adapter-strategy-design.md:511`).

The permission translation matrix already named this as a defect class:
Claude's `requires_user_interaction` and ACP's `options[]` are "both the vendor
telling the client 'allow/deny is not the right control here', and both die at
`{requestId, tool, input}`" (`2026-08-17-permission-translation-matrix.md:769`).

This design builds the missing surface once, for every vendor.

## 0. Measured, not inferred

This section was a precondition: §3's mapping rested on the claim that
`AskUserQuestion` reaches CADRE through `can_use_tool` at all, which nothing in
this repo had ever seen — the tool appears in every recorded `system/init` tool
list and in no recorded `can_use_tool`.

**It has now been measured**, live against `claude` on 2026-09-04, by
`crates/cadre-claude-sdk/tests/live_questions.rs`. Every inference held:

| claim | result |
|---|---|
| the ask arrives as an ordinary `can_use_tool` | **yes** — `tool_name = "AskUserQuestion"` |
| `requires_user_interaction` is set on it | **yes** — `Some(true)` |
| input is `{questions:[…]}` with `question`, `header`, `multiSelect` | **yes**, all three present |
| options carry `label` and `description` | **yes**; **no option ids**, confirming the ids in §1 are CADRE's own |
| an answer travels as `Allow { updated_input }` | **yes** — the tool ran, `is_error = false` |
| `answers` is keyed by question *text*, valued by option *label* | **yes** |
| a `multi_select` answer is one delimited string, **not** an array | **no — an array works, and is what CADRE will send.** See below. |
| `annotations[<question>].notes` carries free text | **yes**, and the model is shown it |

The measured tool result, in full:

```text
The user answered: "Which auth method should we use?"="OAuth" notes: measured
by CADRE's live probe, "Which features should be enabled?"="SSO, MFA". Read the
answers carefully — they may request clarification, changes, or that you not
proceed — and follow what they actually say.
```

**The multi-select encoding was the one inference that turned out wrong, and it
changes the mapping.** The design said an answer had to be a delimited string
"not an array", inferring a delimiter from the tool schema typing `answers` as
one string per question. Both forms in fact work:

| sent | rendered to the model |
|---|---|
| `"SSO, MFA"` (a pre-joined string) | `"SSO, MFA"` — passed through verbatim |
| `["SSO","MFA"]` (a JSON array) | `"SSO,MFA"` — **the CLI joins it itself**, with no space |

So §3 sends the **array**, and the reason is not aesthetics. The values are
option *labels*, which are the vendor's own text: a label containing a comma —
`"OAuth, SAML"` is an entirely ordinary thing for a model to write — is
indistinguishable from two selections once joined into a string, and no delimiter
CADRE picks is safe against text CADRE does not author. The array has no
delimiter to collide with. It also means CADRE never invents an encoding the
vendor merely tolerates.

`preview` was **absent** from every option in the measured ask even though the
tool schema carries it, which is why §1 has it optional. A card must render an
option that has none.

**What today's Allow button actually produces**, measured while falsifying the
probe by sending no `answers` at all — which is exactly what allowing an
`AskUserQuestion` does today:

```text
The user answered: "Which auth method should we use?"=(no option selected) …
```

That is the current behaviour this whole design exists to replace: the tool runs,
the model is told a human was asked and selected nothing, and the turn continues
on that basis.

**What remains unmeasured** is the second half: what a *disabled gate* does with
a question. In `bypassPermissions` and `acceptEdits` the CLI answers permissions
itself and the adapter emits `PermissionGateDisabled` (`claude/adapter.rs:447`);
whether an `AskUserQuestion` in those modes reaches CADRE, is answered by the CLI,
or hangs is still unknown. It decides only whether §5's card needs a "this
session's questions are being answered elsewhere" state, so it is a §5 addendum
rather than a precondition — the mapping no longer waits on it.

**One thing the measurement changed rather than confirmed:** see D13. The notes
are rendered to the model *inline with the answer of the question they are keyed
to*, so which question a card-level note lands on is visible to the model rather
than being a neutral delivery detail.

### How to re-run it

```sh
CADRE_CLAUDE_PATH="$HOME/.local/bin/claude.exe" \
  cargo test -p cadre-claude-sdk --test live_questions -- --ignored --nocapture
```

It is `#[ignore]`d and costs one turn. **It sets no `--model`**, unlike
`tests/live.rs`: that file pins `claude-haiku-4-5-20251001` to stay cheap, and on
this machine that id answers `404` ("It may not exist or you may not have access
to it"), so the turn fails before a tool is considered and the run measures
nothing while looking like a protocol failure.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | A **new `agent_question` event kind** and a new `question_answered`, not an extension of `permission_request` / `approval_resolved`. | `approval_resolved` means *a named person permitted something*. An answer to "which auth method?" is not a permission, and putting it in that row makes the audit trail's central claim weaker for every reader of it. The rejected alternative — P0's "give `permission_request` an `options` list" — buys one ledger at the cost of that conflation. |
| D2 | The card sits in **`PermissionPrompt`'s slot**: pinned between transcript and composer. | It cannot scroll away while blocking a turn, and it inherits three rules that were expensive to get right there: the focus scope (`PROMPT_SCOPE_ATTR`), never taking focus from a typing target, and `role="alertdialog"` without `aria-modal`. A modal was rejected because several panes can each hold a pending question and modality would declare the rest of the window inert when it is not. |
| D3 | The composer is **disabled, not replaced**, while a question is pending. | One place to type, and the surface you normally type into never silently vanishes. A takeover would swap the layout on every question. |
| D4 | Two levels of free text: per-question **Other**, and one per-card **notes** field. | They mean different things. `Other` is an answer the agent did not offer; notes qualify an answer it did. Both have a vendor home: `answers[q]` and `annotations[q].notes`. |
| D5 | **Skip** is a third button, and it denies with a stated reason. | A question with no way out is a wedged session. A bare denial makes the model re-ask the same question, so the reason travels as prompt content. |
| D6 | **Notes-only send.** Send is enabled with nothing selected as long as notes are non-empty. | "None of these is right, here is what I actually want" must not require picking a wrong option first. |
| D7 | **Anyone with `write` may answer; the lease is not required.** First answer wins. | A question is not a security decision, and a writable colleague watching a question sit unanswered is worse than a bystander answering one. **This diverges from approvals, which do require the lease** — a deliberate second rule, recorded here so it does not later read as an oversight. Observers get a read-only card. |
| D8 | Choice kinds only in v1 (`select`, `multi_select`), but `kind` is an **`openEnum`**. | `multi_select` is not deferrable: Claude ships `multiSelect: true`. Typed fields (text, number, boolean — what MCP `elicitation/create` needs) can arrive later without a breaking change, and an unknown `kind` degrades to notes-or-skip instead of rejecting the whole event. This is the repo's own idiom and the matrix's own argument about what closed enums cost. |
| D9 | The expiry deadline is **configurable per machine and defaults to never**. | An unanswered question is not a security exposure the way an unanswered permission is; the agent simply waits. A default deadline would silently discard questions in a session somebody stepped away from. |
| D10 | **The PTY approval gate's 600s default is untouched.** | Turning off a security deadline is not something to fold into a UI feature. `DEFAULT_APPROVAL_DEADLINE_MS` (`pty/approval_hook.rs:129`) stays at `600_000`; D9's setting governs questions only. Changing it is a separate design. |
| D11 | Normalization happens **in the Rust adapter**, per vendor; the client never learns a vendor's spelling. | It is where every other vendor shape becomes a CADRE event, and it is what makes D-level changes to one vendor's mapping invisible to the other four consumers. |
| D12 | **Interrupt is not an escape hatch**, but the card must render a `cancelled` withdrawal. | Not designed as a way out. The event arrives from the adapter whether or not it is designed for, and a card still offering to answer a retired question is the defect `permission_withdrawn` exists to close. |
| D13 | **One notes box per card, delivered on the first question's annotation** — and the model does see it as attached to that question. | The vendor keys notes *per question* (`annotations[<question>].notes`) and this card has one box, so the mapping must pick. Attaching the same text to every question repeats it N times; the first delivers it once. **§0's measurement corrected the original rationale**, which claimed the key was a delivery vehicle rather than a claim about scope: the tool result renders as `…"Which auth method should we use?"="OAuth" notes: <text>, "Which features…"="SSO, MFA"`, so a card-level note is read by the model as a note on question one. Kept anyway, because with the overwhelmingly common single-question ask the attribution is exactly right, and the box is labelled for the card rather than for a question. If multi-question misattribution shows up in practice the fix is per-question notes, which card-level `notes` in the answer schema leaves open without a wire change — the same extensibility argument as D8. |
| D14 | **A question is retired by one atomic claim, under the lock, before anything else happens.** | D7 removes the lease, so two people answering at the same instant is an ordinary event here rather than a freak one. Both would otherwise pass validation, both would reach the adapter, and two `question_answered` rows would name two people as the answerer of one question. The claim covers *every* retirement — answer, skip, expiry, session end, rebind, cancel — so an answer racing a withdrawal cannot be accepted after the withdrawal won. `SessionApprovals` already establishes the pattern and the reason: the entry is "removed under the lock, which is what decides a race between the deadline and a decision". |

## 1. The wire

Two events and one operation. Added to `packages/protocol/src/events.ts`, which
is authoring format — `crates/cadre-protocol/src/generated.rs` is regenerated,
never hand-edited.

```ts
/** One choice put to a human by a running agent. */
export const AgentQuestion = z.object({
  /** Stable within this request. The answer refers to it. */
  id: z.string(),
  prompt: z.string(),
  /** A short chip label (Claude's `header`, <=12 chars). Display only. */
  header: z.string().optional(),
  kind: openEnum(["select", "multi_select"]),
  options: z.array(z.object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional(),
    /** Monospace comparison content, rendered in a box. Claude's `preview`. */
    preview: z.string().optional(),
  })),
  /** Whether a custom answer is accepted for this question. */
  allowOther: z.boolean(),
});

export const AgentQuestionData = z.object({
  /** The vendor's tool-call id. Same namespace as `permission_request`'s. */
  requestId: RequestId,
  /** What asked, for display and audit. Never branched on. */
  vendorTool: z.string(),
  /**
   * Non-empty, and the constraint is load-bearing: an ask with no questions has
   * nothing for a card to render and nowhere for D13's notes to attach. An
   * adapter that receives one refuses it (§3) rather than emitting an event whose
   * only possible rendering is an empty box above a disabled composer.
   */
  questions: z.array(AgentQuestion).min(1),
  /** Whether this vendor carries free-text notes back with the answer. */
  allowNotes: z.boolean(),
});

export const QuestionAnsweredData = z.object({
  requestId: RequestId,
  /** A person, always. See the note below on why there is no synthetic answerer. */
  userId: UserId,
  name: DisplayName,
  outcome: z.enum(["answered", "skipped"]),
  answers: z.array(z.object({
    questionId: z.string(),
    optionIds: z.array(z.string()),
    /** A custom answer, when `allowOther` and the user typed one. */
    other: z.string().optional(),
  })),
  notes: z.string().optional(),
});
```

**Retirement reuses `permission_withdrawn` unchanged.** Its payload is
`{requestId, cause, reason}` and all four causes apply verbatim: `expired` (D9's
deadline), `session_ended`, `rebound`, `cancelled`. Its documented rule — that it
carries no identity, "precisely because the alternative would put a decision
nobody made into the audit trail" — is exactly the rule a retired question needs.
Its doc comment gains a sentence saying it retires both kinds of request.

**A skip is `question_answered{outcome:"skipped"}`, not a withdrawal.** A person
chose it, and it must stay distinguishable from nobody answering. This is the
same distinction the existing pair draws between `approval_resolved` and
`permission_withdrawn`, applied to the new pair.

`event-kind.ts` gains `agent_question` and `question_answered`.

**Lifecycle.** A pending question means the session is blocked on a person, which
is what `requires_action` already means — `crates/cadre-protocol/src/lifecycle.rs`
currently says it means "a `permission_request` is outstanding". It gains the
second cause. Nothing in the client needs a new awareness surface as a result:
`activity.ts:254` already turns `requires_action` into a "waiting" activity line,
and `petMood.ts:38` already reads it.

**The operation:**

```rust
// crates/cadre-adapter/src/contract.rs
AnswerQuestion {
    request_id: &'a str,
    answer: &'a QuestionAnswer,   // outcome + answers + notes
    by: Option<&'a ApprovalDecider>,
}
```

`OperationCorrelation::Request`, for the same reason `RespondPermission` is: it
answers one outstanding agent→client request by id, it can be stale, and who
answered is part of the record.

**No new `SessionCapability`.** `types.rs` states the rule — a capability is
expressed by the presence of the method that performs it, "because a separate
advertisement is a thing that can disagree with the running process". An adapter
that cannot answer questions returns `Err`, and the daemon turns that into a
reported refusal.

## 2. Where a question comes from, per vendor

| Vendor | Source | v1 |
|---|---|---|
| Claude (SDK) | `can_use_tool` where `tool_name == "AskUserQuestion"` | Mapped. §3. |
| Claude (PTY) | `PreToolUse` hook | **Not mapped.** The hook's response vocabulary is `allow`/`deny` with no answer channel (matrix row 7), so a question cannot be answered there. The gate refuses as it does today. |
| Codex | nothing | **Nothing to map**, and no synthetic mapping. `answer_question` returns `Err`; the slot is reserved. |
| ACP | `elicitation/*` | Deferred. D8's open `kind` is the extension point. |
| MCP | `elicitation/create` | Deferred, same. |

**ACP's `options[]` is deliberately not a question.** Those are permission
options (`allow_once`, `allow_always`, `reject_once`), and putting them on the
question card would make an authorization decision look like a preference. They
belong on the approval prompt as buttons, which is its own change.

## 3. The Claude mapping

> **Measured.** Every value in this section was recorded from a live ask on
> 2026-09-04 (§0), not inferred from the tool schema.

In `pump` (`crates/cadre-adapter/src/claude/adapter.rs:423`), a
`PermissionRequest` whose `tool_name` is `AskUserQuestion` emits
`EventKind::AgentQuestion` instead of `EventKind::PermissionRequest`. The pending
map is unchanged: it already keys `tool_use_id -> control request_id`, and both
ids mean the same thing for a question as for a permission.

`agent_question_data` sits beside `permission_request_data` and translates the
vendor input:

```text
input.questions[i].question      -> questions[i].prompt
input.questions[i].header        -> questions[i].header
input.questions[i].multiSelect   -> kind: multi_select | select
input.questions[i].options[j]    -> options[j] { label, description, preview }
                                    (id synthesized from the index; the vendor
                                     has no option id, and the answer is by label)
allowOther                       -> true  (the vendor's "Other" is always offered)
allowNotes                       -> true  (the tool carries notes; D13 on where
                                    one card's notes land)
```

The **answer** goes back through the field the crate already models and has never
used:

```rust
PermissionResult::Allow {
    updated_input: Some(json!({
        ...original_input,
        "answers":     { "<question text>": "<selected label(s)>" },
        "annotations": { "<first question's text>": { "notes": "<notes>" } },
    })),
    updated_permissions: None,
}
```

Three translations happen here, in the opposite direction from §1's schema, and
all three are measured:

- **Keyed by question *text*, not by `questions[].id`**, because that is what the
  tool's own `answers` map is keyed by. CADRE's synthesized ids never reach the
  vendor. Two questions with identical text therefore collide, which is why an
  ask carrying them is refused rather than answered.
- **Values are option *labels*, not `optionIds`.** CADRE stores ids because a
  label is display text a re-ask can change; the adapter resolves each `optionId`
  back to the label it was synthesized from. An `other` answer is sent as its
  literal text.
- **A `multi_select` is a JSON array of labels; a `select` is a string.** Both
  measured (§0). The array carries no delimiter for a vendor-authored label's own
  comma to collide with, and the CLI joins it for display itself.
- **`annotations` carries the card's notes on the first question only** (D13).

**Refused asks.** Two shapes cannot be rendered and must not be emitted as
events:

- **No questions** (`questions` empty — §1's `.min(1)`).
- **Two questions with the same text.** The vendor's `answers` and `annotations`
  maps are keyed by question text, so a duplicate makes one answer overwrite the
  other and there is no encoding that recovers it.

Both are denied with a message naming the problem, plus an `error` event so the
refusal is visible rather than inferred from an agent that stops asking. The
precedent is the `PermissionGateDisabled` arm: a control that silently does
nothing is the one thing it may not be.

A **skip** is:

```rust
PermissionResult::Deny {
    message: "The user chose not to answer; proceed using your own judgement \
              and do not re-ask.",
    interrupt: None,
}
```

`interrupt: None` deliberately: a skipped question is not a stopped turn.

**Expiry sends a different message, and the difference matters to the model.**

```rust
PermissionResult::Deny {
    message: "No one answered within {n}s.",
    interrupt: None,
}
```

A human who skipped has made a judgement the model should respect and not
re-litigate; a question nobody saw has not. Sending one message for both would
tell the model a decision was made when none was — the same conflation D1 keeps
out of the audit trail, one layer down. The existing gate already words its
expiry exactly this way (`"no one answered within 600s"`), so this is the
established phrasing rather than a new one.

**Order, and what happens when a step fails.** The vendor is denied *first*, then
the withdrawal is emitted:

1. Claim the ledger entry atomically (D14). If it is already claimed, stop —
   somebody answered in the meantime, and that answer stands.
2. Send the deny to the vendor. **If this fails**, the tool call is beyond reach
   and the failure is reported as an `error` event; the withdrawal is still
   emitted, because the request is unanswerable either way and a client left
   offering to answer it is the worse outcome.
3. Emit `permission_withdrawn{cause:"expired"}`.

Denying first is what makes the transcript's claim true: by the time a reader
sees "withdrawn", the tool call really is refused rather than merely forgotten.
This is the order `SessionApprovals` already uses, and its reasoning — in `pty`
mode "the gate has already told the CLI **no**, so the tool call is refused, not
merely forgotten" — is the reasoning here.

**Unmappable tools keep their prompt but stop lying.** When
`requiresUserInteraction` is `true` on a tool CADRE cannot render as a question,
the event stays a `permission_request` and `PermissionPrompt` gains one line.

The wording must not be the vendor's. `wire.rs` says "the tool's own card *is*
the interaction surface", which is true in a terminal and **false here** — a
session CADRE drives through the SDK has no card anywhere, so a reader told to
use one is being sent to a surface that does not exist, and Allow runs the tool
with nothing in it. What the line says instead is that CADRE cannot render this
tool's interaction, so **Deny is the meaningful answer** and allowing it runs the
tool unanswered. Deny stays focused, as it already is.

That closes the matrix's fourth defect — "the SDK models it; the adapter loses
it" — without inventing a question that cannot be rendered, and without
inheriting a sentence that was written about a different runtime.

## 4. The daemon

`cadred` tracks a pending question in the same ledger as a pending permission —
one ledger, because both are agent→client requests retired by the same event and
both make the session `requires_action`. The new command is
`session.question.answer`, validated exactly as `session.permission.decision` is,
with two differences:

- **Authorization is `write`, not the lease** (D7). Implemented as its own check
  next to the approval check, with the divergence named in a comment, rather than
  as a parameter on a shared helper — a shared helper with a mode flag is how the
  two rules end up looking like one rule with a bug.
- **First answer wins, by claiming rather than by checking** (D14). The order is:
  take the lock, look up the entry, **remove it**, release, then call the adapter.
  A checked-then-acted sequence would let two simultaneous answers both pass —
  which D7 makes an ordinary occurrence, not a freak one, since no lease
  serializes the answerers — and produce two `question_answered` rows naming two
  different people as the answerer of one question. The loser is refused with the
  same staleness error a decided approval gets, before anything reaches the
  vendor. The refusal is reported, never silently swallowed.
- **Every retirement goes through the same claim.** Answer, skip, expiry,
  `session_ended`, `rebound` and `cancelled` all remove the entry under the lock,
  so an answer racing a withdrawal resolves one way or the other and never both.
  Whichever loses is refused; whichever wins emits its event. There is no path
  that emits a `question_answered` and a `permission_withdrawn` for one
  `requestId`.

**Validation, and where it lives.** The card cannot construct these, but a relay
peer or an older client can, so the daemon rejects rather than forwards — a
malformed answer that reaches the vendor either produces nonsense tool input or
silently answers a different question than the one asked:

| rejected | why |
|---|---|
| a `questionId` not in the ask | nothing to answer |
| more than one `optionId` for a `select` | the ask said pick one |
| an `optionId` not among that question's options | not offered |
| duplicate `optionId`s in one answer | a selection is a set |
| `other` when `allowOther` is `false` | not offered |
| `notes` when `allowNotes` is `false` | not carried |
| every field empty — no selections, no `other`, no `notes` | nothing was answered; a skip is `outcome:"skipped"` and says so |

A **partial** answer is accepted: a card may answer two of three questions, and
the vendor is sent what was answered. Forcing every question would make one
unanswerable question block the ones the human could answer, and the model can
see which keys are absent.

D9's deadline: when the machine's configured question timeout is non-zero, an
unanswered question expires into `permission_withdrawn{cause:"expired"}` and the
vendor gets the skip denial from §3 — the same shape a human skip sends, because
from the CLI's side nobody answered and the tool must not hang. When the timeout
is `0` (the default) no timer is armed at all.

## 5. The client

Four units, each testable alone.

### `components/agentQuestions.ts`

Pure, one pass over the transcript, the sibling of `permissionBar.ts` and for the
same measured reason (five separate scans of the event array on every render).
Returns `{ pending, answer, withdrawal, requestId }`.

Two rules it must keep, both inherited:

- **Prefer the latest question that is still a question**, falling back to the
  most recent so its answered badge stays visible. Picking the first match sticks
  on an answered card and hides a later one.
- **Answers and withdrawals stay in separate maps.** Merging them into one
  "settled" map is how a withdrawal ends up rendered as somebody's answer.

**Several pending questions form a stack, and none is lost.** The card shows one
at a time — the newest unanswered — so answering it makes the next-newest the
newest unanswered, and the card re-renders as that one. Questions are therefore
reached in reverse order of arrival, and the composer stays disabled until the
stack is empty. Two properties follow and both are wanted: nothing is
unreachable, and a burst of questions cannot produce a wall of cards above a
composer nobody can type in. Claude asks up to four questions in a *single* ask,
so a genuinely concurrent second ask is rare in the first place — but "rare" is
not "impossible", which is why the ordering is stated rather than assumed.

### `components/AgentQuestionCard.tsx`

In `PermissionPrompt`'s slot (`SessionPanel.tsx:1510`), with its accessibility
contract copied deliberately: `role="alertdialog"` named by its heading and
described by the question, no `aria-modal`, focus taken only from `<body>` or
from inside this pane and **never** from a typing target, focus handed back on
resolve only if it is still inside the card.

```text
┌─ session pane ─────────────────────────┐
│ transcript (scrolls)                   │
│   ▸ Read package.json                  │
│   activity: waiting for you…           │
│┌─ ? Claude is asking ─────────────────┐│
││ Auth method                          ││
││ (•) OAuth   ( ) JWT   ( ) Other…     ││
││ Features                             ││
││ [x] SSO   [ ] MFA   [ ] SCIM         ││
││ Notes (optional)                     ││
││ [ prefer PKCE, no client secrets   ] ││
││              [ Skip ]  [ Send answer ]││
│└──────────────────────────────────────┘│
│ ⚠ Answer the question above first      │
│ [ composer…                (disabled) ]│
└────────────────────────────────────────┘
```

**No arming delay**, and the difference from `PermissionPrompt` is the point.
`ALLOW_ARM_MS` exists there because a click already in flight could approve a
command the user never saw — measured going from a test command to `rm -rf /`.
Here the same click sends an answer to a question that has just been replaced,
which is wrong but not dangerous, and the guard that fits is a different one:
**Send is disabled until this card has a selection or notes**, so a stray click
lands on an inert button. Skip carries the arming delay instead, because it is
the irreversible direction for a question — it tells the agent to proceed without
you.

States, in precedence order — the same order `SessionPanel` already uses for
approvals:

| state | source | card |
|---|---|---|
| answered | `question_answered` for this `requestId` | read-only, "Answered by {name}" and the selections |
| withdrawn | `permission_withdrawn` for this `requestId` | read-only, the withdrawal's own `reason`, never phrased as an answer |
| session ended | the session's own `status !== "running"` | "no longer applicable" |
| observer | the viewer's role | read-only, "you are observing this session" |
| unknown `kind` present | the event | "CADRE cannot render this question — answer in notes, or skip" |
| otherwise | — | answerable |

**"Session ended" is read from session status, not from a withdrawal**, and the
two are independent on purpose. A daemon that dies without emitting anything
still flips `status`, so a card that waited for `permission_withdrawn{cause:
"session_ended"}` would stay answerable over a session that is gone — which is
precisely the defect `permission_withdrawn` was added to close, reintroduced from
the other side. Either source alone retires the card. This is also the rule
`SessionPanel` already applies to approvals (`status !== "running"`).

`occupied` is **absent** from that list on purpose: it gates approvals because
they need the lease, and D7 says questions do not.

### The composer

`TranscriptRuntimeProvider` already takes `disabled` (`SessionPanel.tsx:1483`),
so it becomes `!writable || questionPending`, with one line above the field
saying why and pointing at the card. Nothing else in the composer changes.

**`questionPending` is derived, never latched, and that is what keeps a failed
answer from wedging the pane.** It comes from `agentQuestions.ts` alone — not
from a local "I clicked Send" flag — so every path out of a pending question
re-enables the composer by the same mechanism: an answer, a skip, a withdrawal,
an ended session. If the daemon *refuses* the answer (stale, unauthorized,
adapter error) no retiring event arrives, the question is genuinely still
pending, and the correct state is exactly what the derivation produces: the
composer stays disabled and the card returns to answerable with the error shown
on it. Skip is still there, so there is always a way out. The card keeps a local
`sentFor` to disable its own buttons between click and event — the same
acknowledgement `PermissionPrompt` needed for a slow link — but nothing outside
the card reads it, because a latched flag that survives a refusal is how a
composer ends up disabled with nothing left to answer.

### `transcript/convert.ts`

`question_answered` becomes a transcript row, so the conversation keeps the
record of what was asked, what was chosen, and by whom, after the card is gone.
`agent_question` itself renders no row — the card is the live surface, and a row
for the ask plus a row for the answer would show every question twice.

**i18n:** every string in `en` and `zh-CN` catalogs. `zh-CN` is not optional
here — the scenario harness is English-only, so a missing key surfaces as a
scenario timeout rather than as a visible gap.

## 6. The machine setting

A new machine-scoped field in `~/.cadre/config.json`, in the shape the model,
name and provider writes already use — read once at daemon start, replaced
wholesale by a dedicated command, because `config.json` is hand-editable and a
relay may retry, so a replace is the only idempotent shape.

```ts
/** Seconds before an unanswered agent question expires. `0` = never. */
questionTimeoutSeconds: z.number().int().min(0).default(0)
```

Surfaced in **machine settings → General** (`components/machine/GeneralSection.tsx`),
not Permissions. `PermissionsSection` is relay-backed and answers "who may use
this machine"; this is local behaviour of this daemon, which is what General
holds. Owner/`write` gated like the rename beside it, with the same four refusal
states rather than a single permission claim.

## 7. Testing

**Falsification is the acceptance rule**: every test below must be watched going
red with the change reverted. Three client tests have already shipped in this
repo passing without exercising the behaviour they named.

### Rust

- `agent_question_data` translation, asserted **in `pump`** driven over
  `Session::over_streams` — not on the helper directly. The existing comment is
  the rule: "a payload asserted anywhere but here is a payload asserted on a copy
  of the code that runs."
- A frozen fixture of §0's measured ask replays into an `agent_question` with the
  right kinds, options and `allowOther`. The live probe
  (`tests/live_questions.rs`) already exists and stays: it is the only thing that
  can notice the vendor changing this protocol, and a frozen fixture by
  construction cannot.
- An option with **no `preview`** renders — measured, the vendor omits it.
- A `multi_select` answer serializes to a JSON **array** of labels and a `select`
  to a string. Assert the *array*, and assert that a label containing a comma
  survives it — that is the property the array was chosen for, and a
  string-joining regression passes every other test in this list.
- An answer produces `Allow { updated_input }` containing `answers` and
  `annotations`; a skip produces `Deny { message }` with `interrupt: None`.
- A non-`AskUserQuestion` ask still produces `permission_request` — the
  regression that matters most, since every existing approval path runs through
  the branch being added.
- `requiresUserInteraction` survives on the unmapped path.
- An empty `questions`, and two questions with the same text, are both refused
  with an `error` event rather than emitted (§3).
- Expiry's deny message differs from a skip's, and both reach the vendor before
  their event is emitted. Assert the *order*: a test that only checks both
  happened would pass with them reversed, which is the failure mode.
- A deny that fails to reach the vendor still emits the withdrawal, plus an
  `error`.
- Codex's `answer_question` returns `Err`, and the daemon reports it.
- Protocol round-trip and the generated Rust: `cargo test -p cadre-protocol`
  after regeneration, never a hand edit. Include a case asserting `questions:
  []` fails validation — `.min(1)` is the kind of constraint that survives a
  regeneration only if something watches it.
- Daemon: `write` answers, observer refused, second answer refused as stale,
  timeout `0` arms no timer, non-zero expires into
  `permission_withdrawn{cause:"expired"}`.
- **Two answers submitted concurrently produce exactly one `question_answered`
  and one refusal**, and the vendor is called once. The claim is a lock, so the
  test has to actually race — two tasks released together, not two sequential
  calls, which would pass against the broken checked-then-acted version too.
- An answer racing a withdrawal produces one event, never both, in either
  arrival order.
- Every row of §4's validation table is rejected, and a partial answer is
  accepted.

### TypeScript

- `agentQuestions.test.ts`: latest-unanswered selection, fall back to the most
  recent, first answer wins, a withdrawal never rendered as an answer, and a
  `multi_select` with several `optionIds`.
- `AgentQuestionCard.test.tsx`: Send disabled until a selection or notes exist,
  notes-only send, Other reveals its field, unknown `kind` degrades, each of the
  six states, and the focus contract — **not** taken from a typing target, handed
  back on resolve. Query by role, not by label: an open Radix dialog aria-hides
  the page and `getByLabel("Message")` is ambiguous in this app.
- Composer disabled while pending, re-enabled on answer, skip, withdrawal and an
  ended session — and, the case that motivated the rule, **still disabled but
  answerable after a refused answer**, with Skip working.
- A second question arriving while one is pending shows the newer; answering it
  falls back to the older rather than re-enabling the composer.
- Session status alone retires the card, with no `permission_withdrawn` in the
  transcript.
- `convert.test.ts`: `question_answered` produces a row; `agent_question`
  produces none.
- A scenario in `scenarios/registry.tsx` and a screenshot pass, because the rule
  in this repo is to see a GUI change render before claiming it works.
- One **small** e2e spec file of its own. CI shards by file, and the suite is
  `fullyParallel`, so `test.describe.serial` if it touches stored layout or
  config.

Full local surface is about eighty seconds; run all of it rather than choosing a
subset. `cargo test --workspace` is red by default without `CADRE_GO_RELAY_BIN`
or `CADRE_LIVE_RELAY=skip` — and `skip` must not be taken on this change, since
it silences `cadre-forwarder`'s live authorization tests and D7 is an
authorization change.

## 8. Non-goals

- MCP `elicitation/create` forms, and typed fields generally. D8's open `kind` is
  the hook; nothing in CADRE emits one today.
- ACP `options[]` rendered as approval buttons. Named in §2 as a separate change.
- Any Codex question mapping. There is nothing to map.
- Claude PTY-mode questions. The hook has no answer channel (§2).
- OS or in-app notifications for a waiting question. `requires_action` already
  drives the activity line and the pet mood; a notification surface is its own
  design.
- Changing the approval lease rule, or the 600s approval deadline (D10).
- Answering a question from the CLI (`cadre`). The events are on the wire and a
  CLI answer is additive later.

## 9. Deferred, with the reason

**Should a question the human ignores eventually reach the agent as "no
answer"?** D9 says a question waits forever by default, which means a session
somebody walked away from holds a tool call open indefinitely. That is the
correct default — the alternative discards a question nobody saw — but it makes
the machine setting the only way to bound it. If long-lived unanswered questions
turn out to wedge sessions in practice, the answer is a per-session hint from the
agent rather than a global default, and that needs the vendor to express one.
