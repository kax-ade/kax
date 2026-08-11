# A plain shell terminal, separate from PTY mode

Status: design (revised after independent review)
Date: 2026-08-12
Scope: `packages/protocol`, `packages/daemon`, `packages/client`

## 1. Why this is a second feature, not a setting

CADRE has a terminal already, and it is the wrong one for this job. A PTY-mode
session's terminal **is the agent's TUI**: typing into it talks to `claude`, not to
a shell. You cannot run `git log` or `pnpm test` in it. Entering it restarts the
agent, and its size is fixed for the life of the binding.

Mirasim — an Electron app of almost identical shape, studied from its extracted
bundle — keeps the two apart, and its vocabulary is the tell: `ide.newTerminal`,
`ide.hideTerminal`, `ide.resizeTerminal`, `group.unitTerminal**s**`. A terminal
there is a **panel** you open, hide, resize and have several of. That is what a user
means when they ask where the terminal is, and it is why the first question about
ours was "I cannot find it".

## 2. What already exists, stated precisely

The daemon owns PTYs through `packages/adapter/src/pty/`, and `pty.attach` /
`pty.input` / `pty.output` / `pty.snapshot` carry bytes over direct, relay and P2P
transports, with a bounded replay ring, 8 ms coalescing, negotiated binary frames
and backpressure toward the child.

Two claims from the first draft were **too strong** and are corrected:

- *"A remote human already opens a terminal on another machine today."* What the
  relay carries today is an **agent's TUI**, bound to a session, gated by the turn
  lease. It is not a host shell, and the difference is the entire subject of §4.
- *"Nothing here needs inventing."* The byte path is reusable. The **key lifecycle
  is not**: relay encryption, subscription membership and replay authorization are
  organised around a session. A sessionless terminal needs its own membership and
  revocation story before it may cross a machine boundary. Increment one avoids the
  question by refusing remote attach; it does not answer it.

## 3. The structural change, and how it is addressed

Every piece of that machinery is keyed on `sessionId` — `PtyBridge` takes one and
stamps it on `pty.output`, `pty.snapshot` and `pty.activity`
(`bridge.ts:186,263,274,376`). A shell has no conversation, transcript, binding or
lineage.

Addressing is a **strict discriminated union**, never two optional fields:

```
{ kind: "agent", sessionId }  |  { kind: "shell", terminalId }
```

Mixed, absent or cross-kind addressing is rejected at the schema, before any
lookup. Optional ids invite authorizing against one object and dispatching to the
other, and an identifier's randomness is not an authorization check.

**Every internal key gains the kind**, not just the stamped message. The ring, the
coalescer, the subscriber map, the backpressure state and the binary-frame
association are all `sessionId`-keyed today; a shell arriving with `undefined` in
any of them would collide two namespaces and could mix one terminal's output into
another's. Binary frames must be bound to the same immutable target they were
negotiated for.

Differences from a bound agent PTY:

| | agent PTY | shell |
|---|---|---|
| Lifetime | the binding's | its own; survives sessions ending |
| Size | fixed **by CADRE's binding policy** (§7.3) | resizable, with one controlling attachment |
| Count | one per binding | several, under explicit limits |
| Entry cost | T1 rebind, restarts the agent | free |
| Writer arbitration | the turn lease | see §6 |

A correction: an ordinary PTY resizes fine — `SIGWINCH` exists. The agent PTY
restarts on resize because **CADRE made size a property of the binding**, not
because of any constraint in the technology. The first draft implied the latter.

## 4. Authorization — where the first draft was wrong

**The threat model has to be stated before the controls, because two of the first
draft's controls were unenforceable.**

*"Only a human's connection may open a shell"* cannot be enforced. The agent runs as
the same OS user as `cadred`. It can read the environment, local config, and any
bearer credential the daemon holds, and open its own connection claiming to be the
UI. There is no unforgeable distinction between the two without OS-level isolation
or a privileged local IPC channel, and CADRE has neither. A client-supplied "I am a
human" field is decoration.

Equally, *"the agent's only route to the machine is a tool call the daemon can
gate"* is false. `PreToolUse` is a **policy integration, not a sandbox**: an
approved long-running process, an MCP server, or a compromised agent binary all act
outside any later decision.

So the honest position is:

> **Against a same-user adversary, a shell adds no capability.** An owner who can
> approve a `Bash` tool call already has arbitrary code execution on that host. The
> first draft's claim that a shell is "strictly more than every other capability
> combined" is false for an owner.
>
> **A shell is a real escalation for a _collaborator_.** That is who the controls
> are for, and it is enforced daemon-side where a client cannot argue with it.

Concretely:

- **Authorize every operation, not just `open`.** `list`, `attach`, `input`,
  `resize`, `snapshot`, `close` and output subscription each consult the same
  daemon-derived ACL. Refusing only `shell.open` leaves an agent free to `list` an
  existing terminal and write to it — which is the approval bypass this was meant to
  prevent. Authorization also governs **broadcast selection**, not only inbound
  commands; omitting a terminal from a client's UI is not a boundary.
- **Role and locality are independent checks.** "Owns the machine" conflates them: a
  remote connection can authenticate as the owner. Increment one requires *both* an
  owner-role principal *and* a server-verified local transport, and the tests must
  reject a **remote owner** over direct WebSocket, relay and WebRTC — not merely a
  non-owner.
- **Never for an observer**, enforced in `cadred`.
- **Ownership is by authenticated principal, not by connection.** A connection is
  ephemeral; panels are hidden rather than closed and must survive a reload. Closing
  on disconnect breaks that; retaining without a durable owner creates an orphan
  nobody can control. Grants therefore carry a principal, an idle timeout and an
  explicit revocation path.
- **A deliberate child environment.** The shell must not inherit `cadred`'s
  environment wholesale: relay keys, API credentials and any internal auth material
  would land in it, and anything that lets a shell impersonate the UI defeats the
  paragraph above. Elevated `cadred` execution is refused rather than handled.

Remote shells are increment two and need the key lifecycle from §2, not just a
flag flip.

## 5. Lifetime, limits and cleanup

- **Limits at every scope** — per principal, per project and global — enforced
  atomically against concurrent opens, plus an open-rate limit. Individually bounded
  rings are collectively unbounded, and each shell is also a process, descriptors,
  timers and a queue.
- **Process containment.** Kill the process *group*, with escalation; a detached
  descendant must not survive `shell.close`. The contract is **all shells die with
  `cadred`**, with startup cleanup for the crash case.
- **Idempotent close**, and natural exit reaps the same way an explicit close does.

## 6. Writer arbitration and activity

Shells get an **explicit writer policy**, because inheriting `pty.input`'s path
would otherwise either skip authorization when `sessionId` is absent, or let several
views race the same prompt. Increment one: a single controlling attachment holds the
write, transferable, with others read-only — the same shape as the turn lease
without the agent semantics.

`pty.activity` for a shell **must not enter session bookkeeping**. It cannot renew
an agent's lease or mark a conversation active; those are different subjects that
happen to share a byte stream.

Resize follows the writer: one controlling attachment, finite integer bounds, and no
continuous resize war between viewers.

## 7. Replay and retention

"No transcript" was misleading. There is no *conversation* transcript, but the
snapshot ring retains recent output — and shell output routinely contains secrets:
a printed token, a `git remote` with credentials, an `env` dump. So the ring is
bounded by bytes *and* age, cleared on close and on revocation, never replayed to a
principal who was not authorized at the time it was captured, and a terminal id is
never reused across principals.

Whether command **input** is audited is a deliberate choice, stated either way:
creation, grant issue and revoke, attach and detach, close and exit, and every
authorization failure are recorded; keystrokes are not.

## 8. Testing

Beyond the happy path — open, run a command with known output, read it back, resize,
close, several at once, survives its project's sessions ending:

- A **remote owner** is refused, over each transport.
- Every operation is refused for an unauthorized principal, not just `open`:
  `list`, `attach`, `input`, `resize`, `snapshot`, `close`, and output delivery.
- Cross-kind and mixed addressing is rejected; a stale or foreign id is refused.
- Two shells do not mix output, and a binary-frame target cannot be switched.
- Descendants die with the shell; shells die with the daemon; a crash leaves nothing
  running after startup cleanup.
- Limits hold under concurrent opens.
- Replay is refused after revocation.
- Driven from the **shipping entry**, because three features this month were green
  in the scenario harness and unreachable in the app.
