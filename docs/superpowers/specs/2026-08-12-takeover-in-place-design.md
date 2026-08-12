# Take-over in place: adopt on intent, not as a ritual

Status: design (revised twice — first draft was unsound; second gained the implicit trigger)
Date: 2026-08-12
Scope: `packages/daemon`, `packages/protocol`, `packages/adapter`, `packages/client`

## 1. What happens today, and why

`SessionManager.takeover` (`manager.ts:1866`) mints a **new session id** and forked-resumes,
so taking over a session you started in your own terminal leaves **two entries** and forks the
history into a second transcript. It predates PTY mode, when the SDK adapter was the only
option and could not continue an interactive session in place. `cadre run claude` removed that
constraint: `--resume <id>` under a PTY writes to the pinned id.

## 2. The trigger: intent, not a button

Take-over is not a thing a user should have to *decide to do*. It is what must happen before
the thing they actually asked for. So it fires on **write intent** against a mirror:

- **sending the first message**, and
- **switching it to the terminal view** for the first time.

Both currently fail — `session.input` on a mirror is refused, and the terminal view is offered
only for a `pty` binding. Instead of refusing, the daemon adopts and then performs the
requested action. The user asked to talk to the session; they get to talk to the session.

The explicit control does not disappear — it becomes the **contested** path (§4), and remains
available for someone who wants to adopt without yet writing.

## 3. What the check can and cannot establish

The first draft claimed a liveness check makes adoption safe. It does not, and the reasons are
structural:

- **`enqueueRebind` cannot help.** It serialises *CADRE's own* rebinds; the process in question
  is one CADRE never started, so invariant I1's mechanism does not reach it.
- **The window cannot be closed.** Between reading the registry and the CLI opening the
  transcript there is an interval no re-check removes.
- **The window is not even the main risk.** Adoption does not stop the human running
  `claude --resume <id>` afterwards.
- **"21 of 21 pids alive" measures freshness, not completeness.** It proves those entries were
  not stale; it does not prove every live session publishes one.

**This matters for the implicit trigger.** Adopting automatically on absence is *not* justified
by the check having proven the session dead — it has not. It is justified by §5's detection
being the thing that protects the data, and by the alternative being worse: a refusal, or a
ritual, in front of the overwhelmingly common case where nothing is competing. The user is
never told it is safe. They are simply not interrupted for a hazard that is being watched for.

## 4. Contested: offer it, name the process, and stop it properly

When the registry *does* show a live process for this session, adoption still proceeds — but
only through the explicit control, and only after saying what it will do.

The warning names the other session concretely (its pid, and its cwd where they differ), and
states that taking over **stops it**. That is the honest framing: one writer replacing another
is strictly safer than two writers racing, and refusing outright would leave the user to go and
kill it themselves with less information than CADRE has.

Stopping is not a kill:

1. **`SIGTERM`-equivalent first**, and wait. A CLI mid-write needs to finish its line — a
   truncated JSONL record is corruption of exactly the kind this design exists to avoid.
2. **Verify it is gone** by `pid` *and* `procStart`, so a reused pid is not mistaken for
   success.
3. **If it will not die, refuse.** Do not escalate to a force-kill for the convenience of
   proceeding: an unkillable process is a reason to stop, not an obstacle to route around.
4. Only the **same user's own** process, on this machine. Anything else is refused outright.

## 5. Detection, which is what actually protects the data

CADRE owns the PTY, so it knows every byte it caused. A transcript record it did not cause
means a second writer exists — whatever the registry said, and whether it appeared before or
after adoption.

On observing one, CADRE **stops writing**, says so, and preserves both views rather than
continuing into a merge nobody can untangle. This is the layer that makes §2's automatic
adoption defensible, and it is the only one that works against a writer in another config root,
another user, WSL, a container, or a machine sharing the directory — none of which the registry
can see.

## 6. Failure modes

| Condition | Answer |
|---|---|
| No live entry | Adopt silently, then do what the user asked |
| Live entry | Explicit control only, warning names the process, stop-then-adopt (§4) |
| Registry missing / unreadable / entry unparseable | Treat as **contested** — unknown is not dead, so it takes the warned path rather than the silent one |
| Other process will not stop | Refuse; leave the mirror readable |
| Entry appears after adoption | §5 detects it, stops, preserves both |
| Vendor is not Claude | Adoption unavailable; fork as today |
| `--resume` fails | Do not claim the mirror is unchanged — §7 |
| Observer | Refused before any of this |
| Non-observer who did not start it | See §8 |

The third row is the one to get right: an unreadable registry must not fall into the *silent*
path. It is the same absent-signal error in a new place.

## 7. Ordering, and what is not guaranteed on failure

`claude --resume` may append or migrate the transcript before failing, so "the mirror is
unchanged" is not knowable. The transition is staged: persisted mode, tailer shutdown and
`binding_changed` are not committed until the child is known to be running, or a failure leaves
neither a working mirror nor a managed session.

The tailer must be **drained** before it is stopped, with `binding_changed` ordered after the
last mirror record and before the first owned one. Overlapping duplicates records; cutting
early loses the final one.

**Audit the rebind path before reusing it.** A T1 rebind stops a process CADRE owns and holds a
handle to; a mirror has a tailer and a process CADRE never owned.

## 8. Authorization

Refusing observers separates readers from writers, not owners from strangers. Adopting a
session **another person started** is its own grant — it takes write access to their
conversation, cwd and tools. `acceptTier: "T1"` records that a restart is accepted; it
authorizes nothing.

And because adoption is now implicit, the grant is checked at the *trigger*, not at a button
the user chose to press.

## 9. Scope

Claude only. Codex has no PTY adapter (no `--session-id`, measured) and `codex resume`
continues the same thread regardless. Its take-over is unchanged, and `mirrorResumeIds` and
`takenOver` **stay** — the first draft proposed deleting state the vendor it was not changing
still needs.

That `--resume` writes the same file and appends rather than rewrites is an observation from
one version, not a contract. Gate it on a measured version range.

## 10. Testing

The property is not "CADRE sequences itself correctly". It must be tested against a **real
second Claude process**, at each of: before it publishes a registry entry, between the check
and its first write, after our child is ready, and after adoption succeeded.

Plus: sending a message to an uncontested mirror adopts and delivers it, in that order, with no
prompt; switching to terminal does the same; a contested mirror shows the warning and does
*not* adopt until confirmed; a confirmed contested take-over stops the other process and
verifies by pid **and** `procStart`; an unstoppable process refuses; an unreadable registry
takes the warned path, not the silent one; adoption of another principal's session is refused;
the tailer drains before it stops; a failed resume leaves a state the user is told about; and
Codex take-over is asserted unchanged.
