# @-mentioning an agent in another session

**Status:** design, 2026-08-29. Not implemented. Issue #466.

Companion to [`2026-08-27-at-mentions-design.md`](./2026-08-27-at-mentions-design.md), whose §11
defers to this one. Read it first: this design borrows its `injected` carry and its `MentionRef` wire
type, and only what differs is argued again here.

**A first draft of this document reused that design's held queue and let the agent author a mention
in prose.** An independent review took both apart, and the disassembly is kept in §12 rather than
quietly repaired, because two of its findings are the reason this design has the shape it does.

## 1. What this is for

Today `@` names a **person** in the current chat. The next ask is to reach an **agent in another
session** — *"@retry-policy what did we decide?"* — so one conversation can consult another without a
human copying text between two windows.

Worth building because the alternative happens anyway, badly: a person with two agents open relays
between them by hand and loses the provenance of every answer. What they cannot do by hand is have
the *agent* ask, which is where the value is — and also where every hard problem is, which is why
§2's split exists.

## 2. Two features, not one

These were one feature in the first draft, and that was the mistake underneath most of §12.

| | **Ask** (human-initiated) | **Delegate** (agent-initiated) |
|---|---|---|
| who authors it | a person, via the composer picker | the model, via a tool call |
| ingress | `session.input` with a `MentionRef` | an MCP tool the daemon serves |
| can it loop | **no** — a human is in every link | yes, needs §8 |
| autonomous use of the principal's authority | no — a person chose the target | yes: **the whole of §7.3** |
| cross-session injection | **yes, reduced but not absent** — see below | yes |
| ships in | Phase 1 | Phase 2, behind approval |

Splitting them is what makes a first phase shippable. Ask is a genuinely useful feature — *"go read
what the other session concluded"* — and a human authoring the request is what removes the loop and
the autonomous spend of that human's authority. Everything that needs §7.3 or §8 is on the Delegate
side.

**What the split does not remove, and an earlier draft of this table claimed it did:** B's answer is
inserted into A and sent to A's model without anybody reading it first. B's transcript can contain
hostile text — a web page, a file, a tool result — and that text can now reach A's model and induce it
to use A's tools. Choosing the target by hand is not the same as vetting the reply. §6.2's escaping
stops the wrapper being *forged*; nothing stops the content being *persuasive*. Ask therefore lowers
the injection surface from "any session the model picks" to "the one session a human picked", which is
a real reduction and not an elimination. Stated here because a phase justified by safety has to be
honest about which safety it buys.

## 3. Decisions

| # | Decision | Rejected alternative |
|---|---|---|
| A1 | **Phase 1 is same-daemon only.** | Cross-machine in v1 — it forces the daemon↔daemon link DESIGN.md defers, and that is a transport-and-keys decision that should not be made as a side effect of a chat feature (§5.1). |
| A2 | The ask becomes a **real turn in the target session**, visible in its transcript. | A side channel: an agent answering questions nobody in that chat can see is unauditable. |
| A3 | The answer returns as an **`injected` span on a synthetic user message** in the asking session. | A new event type (every client relearns it); a plain assistant message (it would read as *this* agent's own words). |
| A4 | **An exchange is a first-class record with an id**, not an entry in the human held queue. | Reusing the held queue — it is a session-wide FIFO flushed by the next mention-free message, so two outstanding asks cannot be told apart and an unrelated message flushes a question before its answer arrives (§12.2). |
| A5 | The principal is **the identity that submitted the input that began the turn**, captured at submit time and carried on the exchange. | `TurnLease.holder` read at emit time — a take-over mid-turn would authorise Alice's prompt as Bob (§12.5). |
| A6 | **Agent-initiated** asks go through the existing `permission_request` flow. | Letting model output spend the holder's write access unattended (§7.3). |
| A7 | Hop budget and chain are **daemon-owned**, derived from exchange lineage, never on the wire. | Carrying `hops` in `MentionRef` — a client or a model could reset it, which is not a budget (§12.9). |
| A8 | **Validation-time** absence drops the mention to plain text; **post-dispatch** failure is a correlated failure reply. | One rule for both — they are different moments and the race between them is real (§12.10). |
| A9 | Every terminal outcome — answer, refusal, timeout — arrives by the **same injected path**. | A system message for failures: nothing establishes that a system event enters model context, so the agent would wait forever (§12.11). |
| A10 | `MentionRef` grows `kind` and `sessionId` with a **refinement** tying them together. | A bare optional pair — it admits `kind: "agent"` with no target (§12.12). |

## 4. Ask, end to end

```
alice, in session A:  "@retry-policy what did we decide?"   [picker chose session s-42]
   session.input { text, mentions: [{ kind: "agent", sessionId: "s-42", … }] }

daemon:
   emit user_message in A                              (everyone in A sees it)
   validate: does s-42 exist, and may alice write it?  (§7.1) -- else drop to plain text (A8)
   open Exchange { id: x-1, from: A, to: s-42, principal: alice, deadline: now + 10m }
   enqueue into s-42 as a turn, tagged x-1             (A2)

s-42 completes the turn tagged x-1, or fails, or the deadline passes:
   may A's readers see s-42's content?                 (§7.2 -- HERE, not at open)
   emit user_message in A
     { text: "", fullText: "<agent-reply …>…</agent-reply>", injected: [{ kind: "agent_reply" }] }
   agent.send(fullText)                                (A3, A9)
   close x-1
```

The asking agent learns the answer as context in front of a turn — the same mechanism, and the same
reading experience, as the human side-conversation carry.

## 5. Routing

### 5.1 Why Phase 1 is same-daemon

There is no daemon→daemon path today, and this is precisely the trigger DESIGN.md names:

> **daemon↔daemon links are deliberately deferred** (DESIGN scopes them "if needed") […] revisit
> only if a daemon-orchestration feature appears. — DESIGN.md, Phase 5

An agent orchestrating another agent is that feature. Three topologies:

| topology | why not (yet) |
|---|---|
| **Client-relayed** — the client sees the ask and issues `session.input` to the target through its `MultiMachineTransport` | **Fatal for Delegate.** Needs a client online and watching; the point is the agent asking with nobody at the keyboard. Viable for Ask alone, and rejected only because it would then have to be replaced. |
| **Relay-brokered daemon→daemon** | Needs daemon A to hold a session key for B's session. `admit_sharee` grants **machine** sharees, not machine-to-machine, so this is a key-model design and not plumbing. |
| **Same-daemon (chosen)** | Cannot reach another machine. Stated as a limitation (§10), not hidden. |

### 5.2 The seam

`SessionManager::input` (`crates/cadre-daemon/src/ops.rs:786`) already has the branch this grows from:
`:859` computes `usable_mentions`, `:878` decides `is_held`, `:922` drains. An agent mention enters at
the same point — but it **opens an exchange instead of joining the held queue** (A4), and that is the
only structural change to the existing path.

`usableMentions`' *drop, never refuse* rule keeps governing **validation-time** failures: a mention
naming a session that has gone is dropped to plain text and the message reaches A's agent normally. A
person's sentence must never disappear because a session ended a second earlier. Post-dispatch
failures are a different moment and take the §6.3 path (A8).

## 6. The exchange

### 6.1 The record

```
Exchange {
  id, from_session, to_session,
  principal,            // A5 — captured at submit, immutable
  origin,               // Ask | Delegate
  depth, chain,         // A7 — daemon-owned, inherited from the causing exchange
  deadline,             // §6.4
  state,                // Open | Answered | Failed
}
```

Keyed both ways: by `to_session` so a completing turn can find what it owes, and by `from_session` so
a session's outstanding asks can be listed and cancelled. The id rides the queued target input and
its completion, which is what makes "delivered once" expressible at all (§12.3).

Several exchanges may be open from one session at once, and they resolve **independently and in
completion order** — not in ask order, and not batched. That is the whole reason this is not the held
queue.

### 6.2 What "the answer" is

The output of the turn **tagged with the exchange id** — not "the next completed turn", which is not
the same thing once the target has ordinary input queued, or is cancelled, or is taken over.

Flattened by `carry_line`/`carry_block` (`crates/cadre-daemon/src/mentions.rs:233,271`). Reusing them
is a starting point, not a guarantee: they were written for a human's typed line, and a target's turn
output is longer, machine-generated and untrusted. **Before implementation this must state its own
escaping, truncation and content-selection rules** — the wrapper is closable, provenance labels are
forgeable, and a tool result can be a megabyte. Inheriting "defanging for free" was an assertion, not
an argument (§12.13).

### 6.3 When the target cannot answer

| moment | state | outcome |
|---|---|---|
| validation | target absent, or principal may not write it | **drop to plain text**; A's message goes to its agent normally (A8) |
| dispatch | target occupied by a process CADRE does not manage | failure reply: *being driven by somebody else* |
| dispatch | target ended | failure reply: *that session is over* |
| post-dispatch | turn cancelled, errored, or lease lost | failure reply naming which |
| post-dispatch | deadline passed | failure reply: *no answer within N* |

Every one of the failure replies is the **same injected `agent_reply` span** a success uses, with a
failure body (A9). A system message would not do: nothing establishes that system events enter model
context, so the asking agent would wait for a turn that never comes.

### 6.4 Liveness

Every exchange carries a deadline (default **10 minutes**) and a daemon-side timer. Without it a
target that hangs in a tool leaves the asking exchange open forever, and no hop budget helps —
**depth is not time** (§12.4).

**Restart.** An earlier draft said open exchanges are lost *and* that the asking side is told so,
which cannot both be true: nothing that was lost can name who to tell. One of two answers, and it is a
Phase 1 decision rather than a detail:

- **Persist the record** (`Exchange` is small and has no message text in it — see §6.1), replay it at
  boot, and close it with a failure carry. The exchange table would live beside `mirror_title` and
  `session_meta` in `cadre.db`.
- **Accept silent abandonment**, and say so in §10 rather than promising a reply nothing can send.

Whichever is chosen, the **target side must be invalidated too**: a queued turn tagged with a dead
exchange id has to be cancelled or its completion dropped, or a timed-out ask produces a second
outcome minutes later against an exchange that is already closed.

### 6.5 Two schedules this design does not yet fix

Correlation (A4) says *which* answer belongs to which ask. It does not say *when* either side runs,
and both schedules are Phase 1 work rather than implementation detail.

**The asking side.** §4 emits A's message and opens the exchange, and does not say whether the
original prompt goes to A's agent immediately or waits. Both have consequences: sent immediately, A
may be mid-turn when the reply arrives, and the carry has to queue behind it; withheld, the exchange
must hold the prompt and replay it, which is the held queue arriving through the back door. The
decision needs to cover a reply landing during an active turn, several exchanges resolving at once,
cancellation of A's turn while an exchange is open, and **more than one agent mention in a single
message** — which the syntax permits and nothing here has considered.

**The target side.** §6.3 covers a target driven by a process CADRE does not manage, and mentions a
lost lease, but not the ordinary case: B already has a CADRE-managed turn, or another holder. The
synthetic turn needs a stated rule for queue-versus-refuse, an answer to *whose lease it runs under*
(the asker's principal does not hold one in B), and behaviour when that principal's access to B is
revoked while the ask sits in B's queue.

Named rather than hand-waved because each is a place where "obvious" has two answers.

## 7. Security

### 7.1 Permission to write the target

`effective_role(target, principal) != Observer` — `refuse_observer`'s question
(`crates/cadre-daemon/src/state.rs:1043`), asked about a *different* session than the one the message
was typed in. That is the whole mechanical change.

**The principal is not the lease holder.** It is the identity that submitted the input that began the
turn, captured at submit and frozen on the exchange (A5). Reading `TurnLease.holder` at emit time
inverts the guarantee: Alice prompts session A, Bob takes over mid-turn, and output caused by Alice's
prompt is then authorised as **Bob** — Alice acquiring Bob's authority without Bob agreeing. The
reverse transfer denies work its initiator was entitled to. Both are the confused deputy this section
exists to prevent, and the first draft had it exactly backwards.

### 7.2 Permission to publish the answer back

Checked in the first draft: none. It needs one. Writing to B is not the only act — **carrying B's
output into A publishes it to everyone who can read A**, and A's audience may be wider than B's.

So the reply is gated on a second question: *may every principal who can read A read B?* Failing it
does not fail the ask; it fails the **carry**, and the asking session is told the answer exists and
was not brought back. Cheap to state, and it is the difference between a consultation and an
unintended declassification.

**Asked at delivery, not at open**, and the distinction is the whole value of the check. The exchange
lives up to ten minutes; a role can be granted, a share revoked, or a viewer can join A inside that
window. A check performed when the ask was made would authorise a disclosure against an audience that
no longer exists, which is a permission system reporting yesterday's answer. It should be evaluated
as close to emitting the carry as the state lock allows.

*How* "every principal who can read A" is enumerated is not settled here and must be before Phase 1
ships: a local-socket caller and a relay binding have different audiences, and §7.4's roster function
is keyed by binding for exactly that reason.

The same reasoning bounds the failure replies: a chain naming sessions the reader cannot see leaks
their existence, so a refusal reports **depth and reason, not the chain**, to a session whose readers
are not entitled to it.

### 7.3 Delegate, and ambient authority

Bounding an agent by its principal's permissions stops daemon-owner escalation. It does **not** make
delegation safe, and saying so was the first draft's worst omission.

A's transcript contains untrusted text — tool output, file contents, a web page. That text can induce
A's model to ask B something, and B's answer returns into A. The agent is then exercising its
principal's ambient write authority on behalf of instructions the principal never gave. This is the
ordinary prompt-injection shape, and there is no version of "the model decided to" that makes it safe
by itself.

So **Delegate goes through `permission_request`** (A6) — the flow that already exists for exactly
this class of act — and the human approving it sees the target session and the question. Three
policies were considered:

- **Approve every delegation** (chosen for Phase 2). Noisy, and correct. Consistency with how CADRE
  already treats consequential agent actions matters more than the friction.
- **Pre-delegated capabilities** — a person grants "A may ask B" once. The better long-term answer;
  needs a grant model that does not exist and should not be invented here.
- **Trust the principal's role.** Rejected: it is the ambient-authority failure written down.

### 7.4 The picker

**Must fail closed, and cannot do so with `effective_role`** — which bottoms out at `Observer`, a
role that *reads*, so it can never deny a read (`SearchService`'s note records this). Applying
`!= Observer` hides sessions the user can legitimately see; applying it as a read predicate
enumerates every session on the machine.

The predicate is the **intersection** of two things, and taking either alone is a mistake in a
different direction:

```
list_session_summaries_for(binding_id)          ∩   effective_role(target, principal) != Observer
└ enumeration: cannot disclose more than            └ capability: Ask is a write, so an
  the client already holds                             observer-only session is not a valid target
```

`list_session_summaries_for` (`crates/cadre-daemon/src/manager.rs:900`) is what the sidebar is already
drawn from, which is the property "fail closed" actually needs. But an earlier draft stopped there,
and that **overcorrects**: the roster includes sessions the caller may only read, so the picker would
have offered targets that §7.1's validation then silently reduces to plain text. Offering an action
that is guaranteed to do nothing is its own defect. `effective_role` cannot be the enumeration filter
— that is the trap above — but it is exactly right as the *capability* filter once enumeration has
already been bounded.

Note what it is keyed by, because it matters: **a binding, not a user.** That is the same filter #484
tightened when a machine sharee turned out to be seeing every conversation on the box, so the
predicate inherits both that boundary and its history. A local socket caller has no binding and gets
the local roster; a relay caller gets what that binding publishes. If those two ever need to differ
for this feature, that is a decision to take deliberately rather than by reusing a function whose key
happens to be close enough.

## 8. Loop prevention

Only **Delegate** can loop; Ask has a human in every link.

A depth counter and a chain, **daemon-owned and derived from exchange lineage** (A7) — never a wire
field. A mention minted by a turn that a exchange caused inherits `depth + 1`; at the ceiling
(default **3**) the delegation is refused and reported through §6.3's path. On the wire the budget
would be resettable by any client, and mintable fresh by any model, which is not a budget (§12.9).

A visited-set was rejected as wrong rather than heavy: asking the same session a second question later
is legitimate, and a set forbids it.

Depth bounds **fan-out and recursion, not cost**: three delegations are three agent turns nobody
explicitly asked for. A per-session spend budget is the obvious companion and is deliberately not
designed here.

## 9. Protocol

```ts
kind: z.enum(["user", "agent"]).default("user"),   // absent = user; old clients unchanged
sessionId: SessionId.optional(),                   // required iff kind === "agent"
```

…with a **refinement** rejecting `kind: "agent"` without `sessionId` and `kind: "user"` with one (A10).
`InjectedSpanKind` gains `agent_reply`; it is an open enum, so an unknown member degrades rather than
throwing.

Three things the first draft assumed and must be designed:

- **`usableMentions`' `authorised` callback is `(userId: string) => boolean`.** An agent mention is
  authorised by *session*, so the predicate has to widen — and must widen in one place, since keeping
  malformed and unauthorised in a single path is that function's stated invariant.
- **`userId` is required on `MentionRef`.** For an agent mention it is the *asker*, not the target, and
  the refinement should say so or a renderer will paint the wrong name.
- **Additive parsing is not additive behaviour.** An old client that parses and re-serialises drops
  unknown keys, turning an agent mention into a user mention — a message re-sent through such a client
  would be addressed to a person. Whether any client round-trips a `MentionRef` needs checking before
  this ships.

Nothing about hop state, chain, or exchange ids appears on the wire (A7): they are daemon-side.

## 10. Known limitations, stated

- **Same machine only** in Phase 1. The largest gap and the first thing anyone will ask about.
- The reply is **one turn's output**; a target answering across several turns delivers only the first.
- A **daemon restart** loses open exchanges (§6.4).
- The target's answer is **flattened** into the carry; whole in the target's transcript.
- A chain is **not transitive**: B's answer to A is not automatically re-asked of C.
- **Cost is unbounded** by anything here (§8).
- Phase 2 gives a machine's agents a way to spend a human's write access without that human typing
  anything, gated only by an approval they may click through. That is a real widening of what an agent
  can do, and it is a trade rather than an oversight.

## 11. Phasing

**Phase 1 — Ask, same daemon.** Everything below, and an earlier draft of this list named only the
first four. The other four are not polish: three of them are places this document explicitly says the
rule is *not yet decided*, and shipping without deciding them means deciding them by accident.

| | |
|---|---|
| exchange record and correlation | §6.1 |
| both permission checks, the second at delivery | §7.1, §7.2 |
| reply and failure carries | §6.3 |
| composer picker, intersected predicate | §7.4 |
| **carry escaping, truncation, content selection** | §6.2 — stated as undesigned |
| **the deadline timer**, without which §6.3's timeout reply cannot fire | §6.4 |
| **restart policy**: persist the exchange, or admit silent abandonment | §6.4 |
| **both schedules**, source and target | §6.5 |
| **protocol change and the round-trip check** on old clients | §9 |

No agent ingress, so no loops and no autonomous spend of the principal's authority. Cross-session
injection is reduced, not removed (§2).

**Phase 2 — Delegate.** The MCP tool, `permission_request` gating (§7.3), depth and chain (§8).

**Phase 3 — Cross-machine.** Only after §5.1's key-model question has an answer, reopened as its own
design.

Phase 1 contains no part of §7.3 or §8. If Phase 2 never happens, Phase 1 is a coherent feature rather
than half of one.

## 12. What the first-draft review found

An independent Codex pass returned fourteen findings and the verdict *"not implementable as written"*.
It was right. Recorded because the reasoning is load-bearing and a later reader deserves to know which
parts of this design are scar tissue.

**Structural — these reshaped the document:**

1. **Agent-originated mentions had no execution path.** The only ingress was a client's
   `session.input` carrying picker-computed offsets. An agent emits assistant text and cannot do that,
   so the feature's entire premise was unreachable. Fixed by §2's split and an MCP tool.
2. **The held queue cannot hold two outstanding exchanges.** Ask B, ask C, C answers first: the drain
   takes the whole queue, both questions enter the turn with only C's answer, and B's answer later
   arrives unsolicited. An unrelated mention-free message flushes a question before any answer. Fixed
   by A4.
3. **Nothing correlated a completed turn to its requester.** "The turn lifecycle fires" does not say
   *whose*. Fixed by the exchange id on the queued input and its completion.
4. **Dispatched work could hang forever.** The state table covered dispatch, not a target that hangs
   mid-tool. Fixed by §6.4's deadline; depth is not time.
5. **`TurnLease.holder` at emit time is the wrong principal**, and a take-over makes it an escalation
   in both directions. Fixed by A5. This one reversed an edit made *while writing the first draft* —
   the holder was chosen precisely because it was verified to exist, which is not the same as being
   the right answer.
6. **Ambient authority was unaddressed.** Injected content can drive a delegation. Fixed by §7.3.
7. **The reply was an unargued declassification.** §7.2 did not exist.
8. **The picker could not fail closed** using the very predicate the document elsewhere says cannot
   deny a read. Fixed by §7.4.
9. **The hop budget was absent from the schema and forgeable if present.** Fixed by A7.
10. **Refusal and drop-to-plain-text contradicted each other**, with a real race between them. Fixed
    by A8.
11. **A system message may never reach the model**, so the asking agent would wait forever on a
    refusal. Fixed by A9.
12. **The wire model admitted `kind: "agent"` with no target**, and "additive" was argued about
    parsing rather than behaviour. Fixed by A10 and §9's third bullet.
13. **"Defanging for free" was an assertion.** Now stated as work to do (§6.2).
14. **Phase 1 was not shippable.** Fixed by §2 and §11.

Nothing was rejected. That is unusual for a review of this size and is itself worth recording: the
first draft was structured around reusing a mechanism (the held queue) that fits a different problem,
and almost every finding was a consequence of that one decision.

### The second pass, over the revision

The same reviewer read the rewrite and would not reopen the restructuring — *"separate Ask and
Delegate, use exchange IDs instead of the held queue, freeze the initiating principal, and keep
Delegate approval and lineage in Phase 2"* — but found seven more. Four were **defects introduced by
the fixes**, which is the failure mode a second pass exists to catch:

- §4 checked publication at open while §7.2 described it at delivery. A ten-minute window with a
  permission check at the wrong end of it authorises a disclosure against an audience that has since
  changed. Delivery-time, now stated in both places.
- §6.4 said open exchanges are lost on restart *and* that the asking side is told — which cannot both
  hold, since nothing lost can name who to tell. Now a stated Phase 1 decision with two honest options.
- §7.4 replaced a predicate that could not fail closed with one that **overcorrected**: the roster
  includes read-only sessions, so the picker would offer targets that validation silently discards.
  Now an intersection.
- §2 claimed Ask has no prompt-injection surface. It has a reduced one: a human picks the target but
  reads neither B's transcript nor B's answer before it reaches A's model.

The other three were gaps rather than errors — the asking side's turn schedule, the target's lease
acquisition, and a Phase 1 list that omitted the very sections saying "not yet designed". §6.5 and
§11 now carry them explicitly.

Its closing judgement is the one to act on: Phase 1 is *coherent as a product* but **not yet
implementable from this text**, because §6.2, §6.4, §6.5 and §9 each still end in a decision rather
than a rule. That is the honest state of this document, and the next person to pick it up should
expect to settle those four before writing code — not discover them.
