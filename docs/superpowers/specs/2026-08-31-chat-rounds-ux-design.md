# Chat rounds: margins, one measure, and a round that folds itself away

**Date:** 2026-08-31
**Surface:** `@cadre/client` — the transcript (`packages/client/src/components/transcript/`)

## The problem

The transcript reads as a column of boxes. Every speaker gets a bubble, so a reply that mixes
speech with six tool calls is a stack of nested fills with the conversation lost between them.
Worse, a finished round keeps all of its machinery on screen for ever: scrolling back through a
long session means scrolling past every `Bash` invocation the agent ever made to find the one
sentence that answered the question.

Two things follow. The reader wants **the answer** from a finished round and **the work** from a
running one, and the transcript currently gives them the same thing. And the pane has no margin, so
text runs to both edges at every width.

## Two facts about the existing code that shape the whole design

Read these before the sections below; almost every decision here is downstream of one of them.

### A round is two DOM siblings, not many

`joinExternalMessages` (assistant-ui) merges a contiguous run of agent output into **one** assistant
message. `Transcript.tsx` says so already:

> Consecutive agent output needs no grouping rule: `joinExternalMessages` has already merged a
> contiguous run into this one message.

So a round is `[user message][assistant message]`, and the agent's text, tool calls, reasoning and
`data-*` asides are **parts of one message**. Requirements 5, 6 and 7 are therefore all operations
on a parts array, not on a message list. This is why the collapse logic lives inside
`AssistantMessage` rather than in a wrapper that hides siblings.

### The margin cannot be a wrapper element

`scroll-anchor.ts` picks its anchor by walking `marker.nextElementSibling` among the **viewport's
direct children**, and `captureContentAnchor` returns `undefined` unless
`marker.parentElement === viewport`. `WindowedMessages`' `ResizeObserver` prunes by the same test
(`child.parentNode === viewport`).

A `<div>` wrapped around the message column to give it margins would make the marker a grandchild
and silently disable both — scroll restore on a history prepend, and stay-at-the-end on a viewport
resize. So:

- the margin is **padding on the viewport itself**;
- the nav rail is a **sibling of the viewport**, outside the scroll box;
- round wrappers are allowed, because they stay direct children of the viewport (the anchor simply
  becomes a whole round, which is still a correct box to anchor to).

## 1. Margins, and one measure for everybody

The viewport's `px-4` becomes `padding-inline: max(1rem, 5%)`.

Percentage padding on a block resolves against **its own containing block**, which here is the pane
— not the window. So the margin scales with the pane at every width, in pure CSS, with no container
query (the project has none) and no `ResizeObserver`. `max()` gives it a floor so a narrow buddy-layout
pane keeps the 1rem it has today. This continues the direction of commit `da5348c0` — let the pane
decide, rather than pinning a measure in JavaScript.

`MEASURE` (`max-w-[calc(100%-2rem)]`) drops its 2rem inset and becomes `max-w-full`. The inset
existed to keep bubbles off the edge; the padding does that now, and keeping both would inset the
column twice. With it gone, every message — user and agent — is bounded by exactly
`panel − 2 × margin`, which is requirement 2.

`INDENTED_MEASURE` (`calc(100% - 2.5rem)`) stays: it takes the tool block's own `ml-2` back out of
the measure, which is a different job and still needed.

**The user's bubble stays auto-width and right-aligned.** Requirement 2 is about the *column* the
messages are laid out in, not about stretching a two-word prompt into a full-width slab. A filled
block that hugs its content, on the right, against bare agent text on the left, is what keeps the two
speakers apart once the agent's fill is gone.

## 2. No bubble on the agent

`TranscriptText` loses `BUBBLE` and `bg-accent`; agent speech sits directly on the page. Tool calls
and `data-*` asides already draw no fill, so after this the only filled thing in the transcript is a
human turn — which is precisely the distinction worth spending a fill on.

## 3. The nav rail

A sibling of the viewport inside `TranscriptThread`, `w-7 shrink-0`, so it does not scroll away with
the content it indexes.

One dot per round. Beyond click-to-jump it carries three things:

- **Scroll-spy.** An `IntersectionObserver` over the round wrappers marks the round in view; its dot
  is filled and slightly larger. A rail that only says where you *can* go is a worse version of a
  scrollbar.
- **Status.** Running pulses (`motion-reduce:animate-none`, as the rest of this file does); a round
  containing an errored tool call is `destructive`; a finished round is plain.
- **The prompt.** Hovering a dot shows the first line of that user message, so a round can be found
  without jumping to it.

Accessibility: the rail is a `nav` with an accessible name, and each dot is a real `<button>` whose
accessible name is the prompt's first line — not a bare `aria-label` on a `<div>`, which is how a
decorative rail becomes unusable. It is **not** the only way to reach a round; the transcript itself
is still linear text in a `role="log"`.

## 4. Rounds

### Splitting

`rounds.ts` — pure, tested, no React — takes the thread's messages and returns round spans. A round
starts at a `role: "user"` message and runs to just before the next one. Consecutive user messages
(two humans typing) each open a round; that follows directly from "ends before the next user
message".

Tool results do not confuse this: the converter folds a `tool_result` onto its `tool_call` part, so
by the time the thread is rendered a `role: "user"` message is a genuine human turn.

### Classifying an agent run

The same module splits an agent message's parts into **tail** and **intermediate**:

- **tail** — the **trailing run of text**: every text part at the end, uninterrupted by work.
- **intermediate** — everything before it: earlier text, tool calls, reasoning, plans, statuses.

If a round ends on *work* rather than on speech — a tool call last, because it was interrupted or is
being read mid-flight — there is no tail and the round shows the summary row alone. Inventing
something to display would be the worse answer: the honest statement is "work happened, here is how
much, open it if you want it". A round that said "let me check the tests" and then spent four minutes
in `cargo` did not answer anything, and dressing that sentence as the answer would make an unfinished
round look finished.

**A run, not the last part, and that correction came from a fixture rather than from reasoning.**
This was specified and built as "the last text part". Claude emits one `assistant_text` per block, so
a three-paragraph reply arrives as three events and merges into three consecutive text parts — the
`markdown-transcript` scenario is exactly that shape — and the rule showed the closing sentence while
folding the headings, the code block, the table and the quote away *with the tool calls*. That is not
what "only display the last agent message" asks for: from a reader's side the reply **is** one
message, and the split into parts is an artefact of streaming. A tool call between two paragraphs
still cuts the run, because a paragraph that introduced work belongs with the work it introduced.

The e2e suite caught this rather than review or a screenshot, which is worth noting: the three
`transcript markdown` cases failed with "element not found", and that read as a broken renderer until
the cause turned out to be the tail rule discarding two thirds of an answer.

### Two parts that are never hidden

`error` and `permission_request` stay visible even in a collapsed round.

This is a deliberate exception to 5(b) rather than an oversight. Folding a failure behind a summary
that says "ran for 4m 12s" makes the transcript claim less than it knows, and a permission request
is by definition the one thing waiting on the reader. Everything else in an agent's run is work; these
two are outcomes.

### Running or ended

Only the **last** round can be running, and whether it is comes from a `running` prop on
`TranscriptThread`, fed by `SessionPanel` — which already derives `sessionActivity` for the activity
line. Passing it in rather than re-deriving it keeps the transcript usable for archives:
`ReadOnlyTranscript` passes nothing, so every round in an archive is ended, which is true.

- **Running** → every intermediate part shown, with a control that collapses it, reading
  *"running for 12s"* and ticking.
- **Ended** → intermediates collapsed to *"ran for 4m 12s · 6 tool calls"*, rendered **between** the
  user bubble and the tail, because that is where the work happened chronologically.

### Timing

`convert.ts` hangs `metadata.custom.at` on each user message (the round's start) and the stamp of the
run's last event on the agent message (its end). Elapsed is then a property of the transcript rather
than of when the pane happened to open — which matters for a session attached to hours after the fact.

`elapsed.ts` formats it, with `now` as a **parameter** so the module stays pure and the caller owns
the tick. That is the pattern `formatLeaseRemaining` established in `components/turn.ts`, and for the
same reason: a duration module that reads the clock itself cannot be tested at the boundaries that
matter.

### Remembering the reader's choice (5c)

`roundOverrides: Record<string, boolean>` in `PersistedSettings`, written through `saveSettings`,
with a `setRoundExpanded(key, target)` setter that **deletes** the key when the target equals the
default. That is `collapsedMachines` / `useMachineCollapse` exactly, and it is copied deliberately:
the delete-on-default rule is what stops the map growing without bound, and the auto-collapse below
clears entries as rounds finish.

The key is `sessionId` + NUL + the round's user-message id. NUL rather than a colon, for the reason
`selectTurnKey` gives: a separator that can occur inside either half lets two different pairs collide.

**Auto-collapse on the running→ended transition**, per 5(c): when a round stops running, its override
is cleared and it collapses, even if the reader had expanded it. The rationale is that the expansion
was a choice about *watching work happen*, and that is over.

## 4a. The header is sticky (requirement 8)

Added after the first build, on the reader's ask: *"when scrolling down, the title of the round (the
time elapsed + etc) should keep on the top of the panel, not disappear."*

`position: sticky` on the header, inside the scroll box. While a round is on screen its own header
stays at the top of the pane; the next round's pushes it out. A tall round — six tool calls and a
long answer — otherwise scrolls the only thing identifying it off the top, leaving the reader in the
middle of output with no way to tell which prompt produced it.

Three things make it work, and each was got wrong once first:

- **The round must be a direct child of the scroll viewport**, so the header's containing block is
  the round and its stickiness is naturally bounded by it. That was already true for the scroll
  anchor's sake, and it is now load-bearing twice.
- **Nothing between the header and the viewport may set `overflow: hidden`.** That silently turns
  sticky into static. It is also why the header's original `-mx-1` bleed had to go rather than be
  clipped: the bleed overflowed every round by 4px, and clipping the round would have killed the
  header.
- **`-top-2`, not `top-0`.** `sticky` pins to the scroll container's *padding* box, and the viewport
  carries `py-2`, so `top-0` parked the band 8px down and let a strip of transcript slide through the
  gap above it — a smaller version of the defect the header exists to fix.

The header is present for every round with a prompt, whether or not it has work to fold: it says how
long the round took either way, and a header that appeared and vanished round-by-round would make the
sticky strip flicker as the reader scrolls. Only the *control* is conditional.

## 5. Tool runs

A maximal run of consecutive `tool-call` parts becomes one expandable block:

```
▸ Tool use: Bash, Edit · 5 calls
```

Distinct tool names in first-use order, capped at three plus an ellipsis, so a long mixed run does
not put a comma-separated inventory on one line. The count is of calls, not of names.

Its default open state follows the round's: expanded while running (you are watching it), collapsed
once the round ends — at which point the round's own collapse has usually hidden it anyway. The
reader's toggle persists through the same store slot as a round's.

## 6. One line per tool call

`TranscriptToolCall` renders **its header line only** when closed: the status dot, the tool name, and
the argument that identifies the call. Output appears on expand, along with the input payload as
today.

This replaces the current three-line preview and `previewLines`' `… +N lines` control. It is
requirement 7 read literally, and it is what makes a grouped run of five calls five lines instead of
twenty. `previewLines` stays in `tool-line.ts` for the expanded path, which still needs it.

## Components

**New**

| file | what |
|---|---|
| `transcript/rounds.ts` | pure: split messages into rounds; classify parts; group tool runs |
| `transcript/rounds.test.ts` | its cases |
| `transcript/elapsed.ts` | duration formatting, `now` as a parameter |
| `transcript/elapsed.test.ts` | its cases |
| `transcript/Round.tsx` | round wrapper, `RoundContext`, the summary row |
| `transcript/RoundNav.tsx` | the dot rail |
| `transcript/ToolRun.tsx` | the grouped tool-run block |
| `transcript/useRoundExpansion.ts` | the persisted override hook (mirrors `useMachineCollapse`) |

**Changed**

| file | what |
|---|---|
| `transcript/Transcript.tsx` | viewport padding; rail sibling; rounds in `WindowedMessages`; `AssistantMessage` renders its own parts |
| `transcript/parts.tsx` | agent bubble removed; `MEASURE` inset dropped; tool call one line closed |
| `transcript/convert.ts` | `metadata.custom.at` on user and agent messages |
| `store/store.ts` | `roundOverrides` in `PersistedSettings` + setter |
| `i18n` catalog | the new strings |
| `scenarios/registry.tsx` | scenarios for running, ended, ended-without-tail, and a long tool run |

## The one risky change, and why it is safe

`AssistantMessage` stops using `MessagePrimitive.Parts` and renders `message.content` itself. Grouping
*consecutive* parts is impossible through a slot API that hands each part to a component
independently, so there is no way to satisfy requirement 6 without owning the loop.

Checked before committing to it: no component in `parts.tsx` uses part-level context. `TranscriptText`
and the `data-*` renderers are pure prop functions; `TranscriptToolCall` takes plain props
(`toolName`, `argsText`, `result`, `isError`, `providerMetadata`) that are all present on the raw
part; `TranscriptUserText` uses `useAuiState` with **message**-scoped selectors, which remain in
context inside `MessagePrimitive.Root`. The parts array read from the runtime is post-normalization,
so `fromThreadMessageLike`'s rules (a whitespace-only text part is dropped) still hold.

`unstable_showEmptyOnNonTextEnd={false}` is replaced by our own filter, which is what it was doing.

## Testing

- **`rounds.ts`** — round splitting across: no user message at all, two consecutive user messages, a
  round with no text part, a round whose text is not last, tool runs at the head/tail/middle, a
  single-call run (which must not become a group).
- **`elapsed.ts`** — seconds, minutes, hours, the rollovers, and zero.
- **Round rendering** — a running round shows its tool calls; the same round ended shows the summary
  and the tail only; expanding restores the parts; an errored round keeps its error visible while
  collapsed.
- **Auto-collapse** — expand a running round, end it, assert it collapsed *and* that the override was
  cleared. This is the case 5(c) is about and the one most likely to be written to pass vacuously, so
  it asserts the store as well as the DOM.
- **Persistence** — a toggle survives a remount; a toggle back to the default removes the key.
- **Nav rail** — one dot per round; clicking scrolls; the in-view round's dot is marked.
- **Geometry (e2e)** — the message column is `panel − 2 × margin` at a narrow and a wide pane, and the
  user bubble is narrower than the column when its text is short.
- **Scroll invariants (e2e)** — the existing history-prepend and windowing specs must still pass, since
  round wrappers change what `scroll-anchor.ts` anchors to. These are the regression this design is
  most exposed to.

Every new behaviour gets a test that fails without the change; the auto-collapse and the geometry
cases will be falsified explicitly (break the code, watch it go red) rather than assumed.

### What the falsification pass found

Four behaviours were broken deliberately and the tests watched go red, then restored:

| mutation | went red |
|---|---|
| `sticky -top-2` removed from the header | both sticky cases |
| the `reset()` on round-end removed | both auto-collapse cases |
| `useRef(running)` seeded `true` instead | the "does not discard on mount" case |
| tool runs never grouped | 6 unit cases and the fold e2e case |

### The two defects the tests found that review did not

Recorded because both were invisible in the diff and in a screenshot:

1. **The library renames `data-*` parts.** `fromThreadMessageLike` rewrites
   `{ type: "data-cadre-error" }` to `{ type: "data", name: "cadre-error" }`. The first
   `ALWAYS_VISIBLE` compared against the *converter's* spelling, so it matched in unit tests fed
   converter output and matched **nothing at runtime** — an `error` part folded away with the work it
   exists to outlive, and every `data-*` part rendered as nothing. `rounds.test.ts` now also runs its
   rules over the library's own conversion, which is the only way that class of mistake is visible
   from a test at all.
2. **An orphaned tool result has no header to click.** Gating its body on the disclosure rendered
   stranded output as an empty row.

### Three pre-existing guards repaired

`transcript-follows-reflow`, `agent-thinking-line` and `history-prepend` were each red on `main` at
`9ccd4356`, all three failing on their own **preconditions** rather than on their claims: the markdown
typographic theme gave `p` an explicit `line-height` and tightened the transcript, so one spec's way
of growing content stopped working and two specs' panes stopped overflowing. Repaired here rather than
left, because they are the guards on the scroll behaviour this change touches — a broken guard means
less coverage than the change appears to have. Verified against a baseline worktree at `9ccd4356`
rather than assumed, which is also how the ten failures that *were* this change's were separated from
the three that were not.
