# Take-over in place: adopt a session rather than fork it

Status: design (revised after independent review — the first draft was unsound)
Date: 2026-08-12
Scope: `packages/daemon`, `packages/protocol`, `packages/adapter`

## 1. What happens today, and why

`SessionManager.takeover` (`manager.ts:1866`) mints a **new session id** and forked-resumes:

```ts
const newId = this.newId();
const args = summary.vendor === "claude"
  ? { resume: resumeId, forkSession: true, sessionId: newId }
  : { resumeThreadId: resumeId };          // Codex has no fork
```

So taking over a session you started in your own terminal leaves **two entries** and forks the
history into a second transcript. Take-over predates PTY mode, when the SDK adapter was the
only option and could not continue an interactive session in place. That constraint is gone:
`cadre run claude` demonstrated `--resume <id>` under a PTY writing to the pinned id.

## 2. The correction the review forced

The first draft claimed a liveness check could make adoption safe. **It cannot**, and the
reasons are structural rather than fixable by ordering:

- **`enqueueRebind` cannot help.** It serialises *CADRE's own* rebinds to guarantee one live
  process per session id. The process being checked here is one **CADRE never started**, so
  invariant I1's mechanism does not reach it.
- **The window cannot be closed.** Between reading the registry and Claude opening the
  transcript there is an interval no amount of "check later" removes. A second scan detects a
  collision *after* a write may already have happened.
- **And the window is not the main problem.** Adoption does not revoke the human's ability to
  run `claude --resume <id>` **afterwards**. Even a perfect check at spawn time says nothing
  about five minutes later.
- **"21 of 21 pids alive" measures freshness, not completeness.** It proves those entries were
  not stale. It does **not** prove every live session publishes one. So "directory readable, no
  matching entry" ⇒ dead is precisely the absent-signal-as-negative-signal error the first
  draft warned about two paragraphs earlier and then committed.

Preventing a second writer would need an advisory lock both CADRE and Claude Code honour.
There is none, and inventing one on Claude's side is not available to us.

**So this feature cannot be built on prevention. It is built on refusal, convention and
detection — and it says so.**

Worth noting the existing code already lives on that convention: `takeover`'s own comment
mitigates the Codex interleave "by the idle-terminal convention". This design makes the
convention explicit and observable instead of implicit.

## 3. What replaces the guarantee

**Three layers, none of which pretends to be exclusion.**

**(a) Liveness may refuse, never bless.** `~/.claude/sessions/<pid>.json` gives `sessionId`,
`pid` and `procStart`. A live match is a **hard refusal** naming the process. Absence is *not*
permission — it is merely the absence of an objection, and the copy must never say "safe".

**(b) The contract is stated to the user, because it is a convention.** Adoption tells the
human plainly: CADRE now writes this session; reopening it in your own terminal will corrupt
it. That is the same bargain the current code already relies on, said out loud.

**(c) Divergence is detected after the fact, which is the layer that actually protects data.**
CADRE owns the PTY, so it knows every byte it caused. A transcript record appearing that its
own child did not produce means a second writer exists. That is observable, and on observing
it CADRE stops writing, says so loudly, and preserves both views rather than continuing into a
merge nobody can untangle.

Detection is the honest primitive here. Prevention was never available.

## 4. Intent is explicit; there is no silent fallback

The first draft said both "refuse" and "fall back to fork", which are different products.
Falling back silently would produce the duplicate the feature exists to avoid, under a control
that just promised not to.

So the command carries the caller's intent — `adopt` or `fork` — and a refusal to adopt is
**an error the caller handles**, not an automatic downgrade. Offering fork afterwards is a UI
decision made with the user present.

## 5. Failure modes, each with a defined answer

| Condition | Answer |
|---|---|
| Live entry matches | Refuse, name the pid |
| Registry missing, unreadable, or an entry unparseable | Refuse to adopt — **unknown is not dead** |
| Entry appears after the check | Detect via (c); stop, report, preserve both |
| `procStart` mismatch (reused pid) | Not live |
| Vendor is not Claude | Adoption unavailable; fork as today |
| `--resume` fails | **Do not claim the mirror is unchanged** — see §6 |
| Caller is an observer | Refused, as today |
| Caller is a non-observer who did not start the session | See §7 |

## 6. Ordering, and what is not guaranteed on failure

The first draft asserted "the mirror is unchanged" when resume fails. That is not knowable:
`claude --resume` may append or migrate the transcript before failing. So the transition is
staged and each stage says what it did — the persisted mode, the tailer, and `binding_changed`
must not be committed before the child is known to be running, or a failure leaves neither a
working mirror nor a managed session.

The stream needs a barrier the rebind path does not currently provide: the tailer must be
**drained** before it is stopped, `binding_changed` ordered after the last mirror record and
before the first PTY-produced one. Overlapping them duplicates records; cutting early loses
the final one.

**Audit the rebind path before reusing it.** A T1 rebind today stops a process CADRE owns and
holds a handle to. A mirror has a tailer and a process CADRE never owned, so stop, rollback,
readiness and cleanup each need checking rather than assuming adoption is "an instance" of
rebind.

## 7. Authorization: an observer check is not an ownership check

Refusing observers only separates readers from writers. In a shared-machine deployment any
non-observer could otherwise adopt a session **another person started**, gaining write access
to their conversation, cwd and tools. `acceptTier: "T1"` records that the caller accepts a
restart; it authorizes nothing.

Adoption of a session this principal did not start is therefore its own grant, distinct from
the ability to spawn or to write.

## 8. Identity: the transcript, not the session id

The hazard is two writers on **one file**. Joining on `sessionId` alone can refuse an unrelated
process holding the same id in another cwd, and can miss the same file reached through a
symlink, a case difference, a UNC path or a container mount. The safety key is the
**canonicalised transcript path**, with `sessionId` as the lookup rather than the identity.

Note also that a registry is per config root: `CLAUDE_CONFIG_DIR`, another user, WSL or a
container each have their own, and a writer in any of them is invisible here. Another reason
(c) carries the weight.

## 9. Scope and version

Claude only. Codex has no PTY adapter (no `--session-id`, measured) and `codex resume`
continues the same thread regardless, so its take-over is unchanged — and `mirrorResumeIds`
and `takenOver` **stay**, because that path still needs them. The first draft proposed deleting
them, which would have broken the vendor it was not changing.

That `--resume` writes the same file and appends rather than rewrites is an **observation from
one version**, not a contract. Gate it on a measured version range and re-measure rather than
assuming it across releases.

## 10. Testing

The property under test is not "CADRE sequences itself correctly" — planting a registry entry
inside our own serialised section proves only that. It must be tested against a **real second
Claude process**, at each of: before it publishes a registry entry, between our check and its
first write, after our child is ready, and after adoption has succeeded.

Plus: an unreadable registry refuses; an unparseable entry refuses; `procStart` mismatch counts
as dead; adoption of another principal's session is refused; the tailer drains before it stops;
`binding_changed` lands between the last mirror record and the first owned one; a failed resume
leaves a state the user is told about rather than a silent half-transition; and Codex take-over
is asserted unchanged rather than assumed.
