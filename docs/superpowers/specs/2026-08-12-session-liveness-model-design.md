# A session has a state and a record — there is no such thing as a mirror

Status: design
Date: 2026-08-12
Scope: `packages/protocol`, `packages/daemon`, `packages/adapter`, `packages/client`, `packages/relay`
Supersedes: `2026-08-12-takeover-in-place-design.md`, whose trigger and stop-safely rules are absorbed below

## 1. The concept to delete

`SessionClass = "app-managed" | "human-started"` (`protocol/src/events.ts:94`) records **who
started a session**. That is a historical fact, and it is the wrong axis: 37 files branch on
it, and what every one of them actually wants to know is **who controls this session now** —
which changes over time, while the class never does.

The consequences are visible in the product. A session you started in your own terminal is
"human-started" **forever**, so it is read-only forever, so writing to it requires a ritual
called take-over that forks the history into a second entry. A session CADRE started is
"app-managed" even after its process has died, so a corpse looks writable.

Both are the same error: describing a session by its origin instead of its state.

## 2. The model this replaces it with

Two independent axes. Keeping them separate is the whole point — the field being deleted
conflated a historical fact with a live one, and a single six-value enum would repeat that
mistake in a new shape.

### 2.1 Liveness — three states, derived

| State | Meaning | What you can do |
|---|---|---|
| **dead** | the conversation exists; nothing is executing it | **awaken** it — CADRE starts a terminal or chat binding and it becomes alive |
| **alive** | a binding **this daemon** owns is executing it | write, if the turn lease is free or you take it |
| **occupied** | a process CADRE does **not** manage is executing it | read it; take over = **stop that process**, then awaken |

`occupied` rather than `controlled`, because "controlled" still makes a reader ask *by what?* —
the second lookup this model exists to remove. Not `held`: this codebase already spends "hold"
on the lease (`turn.holder`, "Alice holds the keyboard"), and reusing it rebuilds the confusion.

**Two kinds of take-over, at two different layers.** An earlier draft made "controlled by
another CADRE daemon" a fourth state. It is not one, and the reason is worth keeping: that fact
is **relational** — a property of *(viewer, session)*, not of the session. The same summary is
"mine" to the lease holder and "someone else's" to everyone else, so no daemon-authored
broadcast field can carry it, and no daemon would ever write it: in multi-machine the session's
own daemon derives `alive`, and the viewer's daemon forwards that summary rather than
publishing one. Forcing a relational fact into an intrinsic enum is `SessionClass`'s mistake
pointing the other way.

So the separation lives at two layers, which is sharper than two enum values:

- **`alive` + the lease held by someone else** → take-over is `turn.acquire`. Nothing stops; the
  process keeps running; the previous writer is locked out. This interrupts a **person**, and
  asking them is a recovery. Such a session is **busy, not not-yours** — you can attach, watch
  it live, and take the keyboard.
- **`occupied`** → take-over stops a **process**, and there is no undo.

The cost is that `alive` needs the turn state consulted to know which. That is the session's own
lease, broadcast alongside it, not another subsystem — but it should be one call at the call
site rather than two stores assembled by hand.

This is P1's conversation/binding split applied to discovery — a conversation is durable and
owns the transcript, a binding is what currently executes it. *Dead* is a conversation with no
binding; the other two differ in **whether the binding is ours**.

**Read-only becomes a consequence, not a category.** Nothing is read-only because of how it was
born.

### 2.2 Tracked — is this session in CADRE's database?

Orthogonal to liveness, and not inferable at the call site:

- **untracked** — the transcript exists on disk, found by tailing the vendor's projects
  directory, but CADRE has no conversation row. No `conversationId`, no binding history, no
  lineage, no archive. Awakening it must **enrol** it as well as start it.
- **tracked** — CADRE has a conversation record, so there is history to resume against, rebind
  through, and archive.

The combinations are why it must be explicit. *Untracked + dead* is "found on disk, never
managed here" — the common case on a developer's own machine. *Untracked + held by a foreign
process* is their own terminal session, which CADRE has never touched. *Tracked + dead* is one
CADRE ran before, whose process has since gone.

`packages/daemon/src/conversation/store.ts` is the source of truth; join on the conversation
rather than guessing.

Two questions this raises, to be answered in implementation rather than assumed: whether
enrolling on awaken is safe to do implicitly (it records a fact rather than changing one, but
check what a conversation row commits us to), and what `tracked` means for a session on
**another machine** — it is that daemon's database, so the answer may be relative rather than
absolute, and the wire has to carry whichever it is.

## 3. Deriving the state

`alive` is what the daemon knows directly: a binding in `conversationOf`, a live process it
started.

Which of the other three applies is the question the take-over spec already answered, and its
rules carry over intact. **Held by another CADRE daemon** is known from the roster — it is a
daemon we can talk to. Distinguishing **held by a foreign process** from **dead** is the part
that needs evidence:

- Claude publishes `~/.claude/sessions/<pid>.json` per live session — `sessionId` to join on
  and `pid` to test. Measured: 21 entries, 21 of 21 alive.
- **`procStart` cannot be used as this spec first assumed.** Measured on the same machine: only
  **8 of 23** entries carry it (2.1.218 dropped it, 2.1.217 had it), and its units are
  undocumented — `639218045301252010` is neither a FILETIME nor a unix epoch — so comparing it
  to anything the OS reports is guessing. Use it compared against *itself* across two reads, to
  catch the entry being replaced, and defeat pid reuse with an OS start token read directly,
  either side of a stop.
- **Absence is not proof of death.** That registry is complete only as far as anyone has
  measured, and a process in another config root, another user, WSL, a container or a machine
  sharing the directory is invisible to it.
- So `dead` is a **default**, not a conclusion, and it is safe only because divergence
  detection (§6) is watching.

> **This rule changed during implementation, and the change is recorded rather than edited in.**
> The sentence that stood here was: *"An unreadable or missing registry is **not** `dead` — it
> reads as **occupied**, because unknown must take the cautious branch, and that is the state
> whose take-over asks before acting."* **It is reversed: no signal now reads `dead`.**
>
> "Default, not a conclusion" was always right and survives untouched. What was wrong was the cost
> asymmetry behind the cautious branch. Being wrong toward `occupied` blocks a legitimate user
> **with no recourse**; being wrong toward `dead` risks a second writer — a hazard §6 exists to
> catch, that the user can trivially cause anyway by opening their own terminal, and that no lock
> either vendor honours could have prevented. Guarding an already-watched hazard at the price of a
> permanent refusal is a bad trade, and *permanent* was the operative word: applied to a vendor
> whose signal never resolves, cautious-on-unknown meant no session of that vendor was ever
> awakenable, which is strictly worse than the read-only mirror this design replaces.
>
> The consequence is that `occupied` is now derived **only from a signal positively found**. There
> is no "cannot tell" presentation because there is no "cannot tell" state, which is what stops the
> UI asserting a fact and then admitting in the same sentence that it does not have it.

- **Codex publishes a live-session signal after all**, and §7 below is wrong to imply otherwise:
  `~/.codex/thread-writer-locks/<threadId>.lock`, keyed on exactly the id `resumeThreadId` uses.
  Measured 2026-08-12 on `codex-cli 0.147.0`, sampling the directory every 3s across one
  `codex exec`: two files at rest against **730** rollout files (so they are cleaned up, not
  residue); a third appeared within 3s and was **gone by 9s**; and one survivor is dated to the
  minute a still-running `codex.exe` started.

  Two limits, both load-bearing. It names a **thread, not a process** — and Codex's own command
  lines carry no thread id either (measured: `codex mcp-server -c …`), so nothing can supply the
  missing name. An occupant found this way is therefore *unnameable*: CADRE says a process was
  found and **refuses to stop it**, rather than killing one picked by vendor name, which could be
  any of the user's other sessions. And the lock covers the **writing window**, not the process
  lifetime (released at 9s with the process still alive), which is exactly why absence stays a
  default here too.

- **Two negatives, recorded because both are the obvious next thing to try and both cost a
  measurement to disprove.** Claude *appends and closes* its transcripts, so file-holder detection
  finds nothing — the per-pid session JSON is the only witness. And the Codex `.lock` holds no OS
  lock that can be observed: it opens `r+` and even **renames** while its session is live.
  Presence is the signal, not lock acquisition.

## 4. Awaken: the state change that replaces the ritual

A dead session is awakened by **wanting to use it** — sending the first message, or opening its
terminal. No button, no ceremony. The user asked to talk to a session; they get to talk to it.

Awakening is a spawn against an **existing** conversation: `--resume <id>` under a PTY, or an
SDK binding, writing to the same transcript at the same id. Not a fork. One entry, one history,
which is the whole point.

## 5. Take-over is two operations, which is why they are two states

**From `alive`, with the lease held by someone else.** Machine A runs it, you are on machine B. Nothing is
stopped — the process should keep running. What transfers is the **right to write**, which
`turn.acquire` already models, and it locks out the previous writer rather than killing their
work. This interrupts a *person*, and asking them is a recovery.

**From `occupied`.** Your own `claude` in another terminal, which CADRE does
not manage. Take-over **stops that process** and then awakens the session, under the rules the
take-over spec set: name the process first; ask it to stop and *wait*, because a CLI mid-write
must finish its line or the transcript is truncated; verify by `pid` **and** `procStart`; and
**if it will not stop, refuse** — an unkillable process is a reason to stop rather than an
obstacle to route around. Same user, same machine, or refused. This ends a *process*, and there
is no undo.

The UI may use one word for both as long as the copy says which is happening.

Stealing a lease is a **behaviour change**: `turn.acquire` refuses to steal today. Taking the
keyboard from a person, possibly mid-sentence, on another machine, must be visible to them in
their own client at the moment it happens — not merely inferable from a holder name changing.

## 6. Divergence detection is still what protects the data

CADRE owns the PTY, so it knows every byte it caused. A transcript record it did not cause
means a second writer exists — whatever the state said, and whether it appeared before or after
awakening. On observing one, CADRE stops writing, says so, and preserves both views.

This is what makes §3's *default to dead* defensible and §4's silence acceptable. Prevention
was never available: there is no lock both CADRE and the vendor CLI honour.

## 7. What this costs

`SessionClass` is consumed in **37 files**. This is not a rename — several of those branches
are asking the origin question and want the *state* answer, and each has to be read rather than
mechanically substituted. Specifically:

- `SessionSummary.class` becomes a derived `state`, and `lastActivityAt`'s comment about "the
  transcript file's mtime for a human-started mirror" describes a *dead or controlled* session
  now.
- `relay.ts:72` carries `class` across the hop; the relay must carry `state` instead, and a
  machine that does not report one is **not** assumed alive.
- `takeover`'s two branches split into the two operations in §5.
- `mirrorResumeIds` and `takenOver` exist to manage the fork. Case (b) still needs
  duplicate-suppression while stopping and awakening; case (a) does not.
- Codex has no PTY adapter, so a Codex session cannot be awakened into a terminal — it can be
  awakened into an SDK binding, or stay dead. That is a real per-vendor difference and must be
  reported, not hidden.

## 8. Migration

The states are derivable from what exists, so this can land without a protocol break: add
`state`, derive it, move consumers, then remove `class`. An older client seeing no `state`
falls back to the old branch; an older daemon sending only `class` is mapped
(`human-started` → `controlled` if live, else `dead`; `app-managed` → `alive` if its process
is running, else `dead`).

That mapping is also the honest test of the model: if an old class cannot be expressed as a
state, the model is missing something.

## 9. Testing

- A discovered session with no live process reads **dead**, and typing into it awakens and
  delivers, in that order, with no prompt.
- The same session with a live process reads **controlled**, offers take-over, and does not
  awaken until confirmed.
- An unreadable registry reads **dead**. *(Amended — this originally read "reads **controlled**,
  never **dead**"; see the boxed note in §3 for why it reversed.)*
- Stopping refuses when the process will not die; `procStart` mismatch counts as not live.
- A session whose process CADRE started and which then exits transitions **alive → dead**, and
  becomes awakenable — the case the current model gets wrong in the other direction.
- Case (a) acquires the lease without stopping anything, and the previous writer is locked out.
- An old daemon's `class` maps to a state, both ways.
- A Codex session reports what it can and cannot become.
