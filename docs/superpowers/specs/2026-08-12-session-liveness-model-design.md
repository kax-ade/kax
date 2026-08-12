# Sessions are dead, alive or controlled — there is no such thing as a mirror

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

Three states, derived rather than stored:

| State | Meaning | What you can do |
|---|---|---|
| **dead** | the conversation exists; nothing is executing it | **awaken** it — CADRE spawns a terminal or a chat binding and it becomes alive |
| **alive** | a binding this daemon owns is executing it | chat with it, switch its view, rebind it |
| **controlled** | something else is executing it | read it; **take over** to change that |

This is not a new idea in this codebase — **it is P1's conversation/binding split, applied to
discovery.** A conversation is durable and owns the transcript; a binding is what currently
executes it. *Dead* is a conversation with no binding, *alive* is one whose binding is ours,
*controlled* is one whose binding is somebody else's. The mirror vocabulary is what survived
from before that split, and it now contradicts it.

**Read-only becomes a consequence, not a category.** Nothing is read-only because of how it
was born; it is read-only while something else controls it, and stops being so when that
changes.

## 3. Deriving the state

`alive` is what the daemon knows directly: a binding in `conversationOf`, a live process it
started.

`controlled` versus `dead` is the question the take-over spec already answered, and its rules
carry over intact:

- Claude publishes `~/.claude/sessions/<pid>.json` per live session — `sessionId` to join on,
  `pid` to test, `procStart` to defeat pid reuse. Measured: 21 entries, 21 of 21 alive.
- **Absence is not proof of death.** That registry is complete only as far as anyone has
  measured, and a process in another config root, another user, WSL, a container or a machine
  sharing the directory is invisible to it.
- So `dead` is a **default**, not a conclusion, and it is safe only because divergence
  detection (§6) is watching. An unreadable registry is **not** `dead` — it is `controlled`,
  because unknown must take the cautious branch.

## 4. Awaken: the state change that replaces the ritual

A dead session is awakened by **wanting to use it** — sending the first message, or opening its
terminal. No button, no ceremony. The user asked to talk to a session; they get to talk to it.

Awakening is a spawn against an **existing** conversation: `--resume <id>` under a PTY, or an
SDK binding, writing to the same transcript at the same id. Not a fork. One entry, one history,
which is the whole point.

## 5. Take-over: two different operations that share a name

The user's own framing, and they are genuinely different mechanisms:

**(a) A live session controlled by another daemon.** Multi-machine: machine A runs it, and you
are on machine B. Nothing needs stopping — the process should keep running. What transfers is
the **right to write**, which is what `turn.acquire` already models. Take-over here is a lease
acquisition across daemons, and it locks out the previous writer rather than killing anything.

**(b) A session controlled by a process on this machine.** Your own `claude` in another
terminal. Here take-over **stops that process** and awakens the session under CADRE, and the
rules from the take-over spec apply unchanged: name the process before doing it; ask it to stop
and *wait*, because a CLI mid-write must finish its line or the transcript is truncated; verify
by `pid` **and** `procStart`; and **if it will not stop, refuse** — an unkillable process is a
reason to stop rather than an obstacle to route around. Same user, same machine, or refused.

Calling both "take over" is fine in the UI as long as the copy says which one is happening,
because one interrupts a colleague and the other kills a process.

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
- An unreadable registry reads **controlled**, never **dead**.
- Stopping refuses when the process will not die; `procStart` mismatch counts as not live.
- A session whose process CADRE started and which then exits transitions **alive → dead**, and
  becomes awakenable — the case the current model gets wrong in the other direction.
- Case (a) acquires the lease without stopping anything, and the previous writer is locked out.
- An old daemon's `class` maps to a state, both ways.
- A Codex session reports what it can and cannot become.
