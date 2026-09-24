# PTY-mode approvals via Claude Code hooks — spike findings

Addendum to `2026-08-08-provider-switching-and-pty-mode-design.md` (§1 "Losing
`canUseTool` in pty mode is not a regression", §8.1 costs). It does not supersede that
document; it removes one of its premises.

**Verdict: VIABLE.** Remote approval routing is recoverable under a PTY. Claude Code fires
the **`PreToolUse`** hook in the interactive TUI, a hook can block a tool call for
**700 s measured** (configurable; 600 s by default), it receives the tool name, arguments
and `tool_use_id` — the same id the SDK path keys on — and it can return allow or
deny-with-reason, both of which override `bypassPermissions`. It is injectable **per
session** with `--settings '<json>'`, touching no user configuration, and cadred can be
the endpoint directly via the `http` hook type.

Two constraints fall out of the measurements and are not optional:

- **The gate must be `PreToolUse`, not `PermissionRequest`.** `PermissionRequest` looks
  like the better fit (it fires only when a prompt is due, and its output is exactly
  `canUseTool`'s shape) but it **does not fire at all under `bypassPermissions`**
  (measured, run `K`: the tool ran, no hook), it has **no `tool_use_id`**, it displays the
  local prompt concurrently while it waits, and **exit 2 does not block it** (run `M2`).
- **Failure is fail-open into the CLI's normal permission logic.** A hook that errors,
  times out, or cannot reach cadred does not deny — it hands the decision back to the
  session, which under `bypassPermissions` means the tool runs (measured three ways: runs
  `C`, `D`, `P2`). Only a `command` hook exiting **2** is fail-closed (run `G`); a bare
  `http` hook against a dead endpoint is not (run `P2`).

Everything below was measured on this machine against the real binary,
`claude 2.1.218` (native, `…/WinGet/Packages/Anthropic.ClaudeCode_…/claude.exe`), driven
through **node-pty 1.1.0 ConPTY** — the same transport `packages/adapter/src/pty/` uses.
No source in `packages/adapter`, `packages/daemon` or `packages/client` was touched.

## Isolation used (no user config was modified)

`~/.claude/settings.json` was read only. Every run used a throwaway
`HOME` / `USERPROFILE` / `CLAUDE_CONFIG_DIR` under `%TEMP%\cadre-hook-spike\home`
(seeded with `hasCompletedOnboarding`, a trust entry for the scratch cwd, and
`permissions.defaultMode: "default"`), with `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`
copied into the child env. That isolated user-level `settings.json` also carried a
**second, observer-only hook**, so "do CADRE's hooks and a user's own hooks coexist?" is
answerable from every run. The scratch tree, harness and hook probe were deleted; this
document is the deliverable.

## The defect this addresses

`permission_request` is emitted only by the two SDK adapters
(`packages/adapter/src/claude/adapter.ts:70-77` — the `canUseTool` callback — and
`packages/adapter/src/codex-app-server/adapter.ts`). The transcript tail never produces
one, and `packages/daemon/src/manager.ts:1062` gates **both** `trackPendingRequest` and
`scheduleEscalation` on that event kind. Under a PTY, Phase 3c routing and 3e escalation
therefore never arm. A `PreToolUse` hook restores the event at the moment the tool is
about to run, with the same `requestId`.

---

## 1. Is `PreToolUse` honoured in the interactive TUI?

**Yes.** Not print/SDK-only. Run `A`: `claude` launched in a ConPTY with no `-p`, a
`PreToolUse` hook supplied via `--settings <file>`, prompt "Call the Bash tool exactly
once with the command: echo cadre-spike-one".

Hook stdin, verbatim (the session-scoped hook; the user-level observer received a
byte-identical payload):

```json
{
 "session_id": "368756c2-b98a-4ee6-be3c-993efe56ec09",
 "transcript_path": "...\\projects\\C--...-proj\\368756c2-....jsonl",
 "cwd": "C:\\Users\\<you>\\AppData\\Local\\Temp\\cadre-hook-spike\\proj",
 "prompt_id": "77bacbc4-05c1-46d5-a147-7fe76388e43d",
 "permission_mode": "default",
 "effort": { "level": "high" },
 "hook_event_name": "PreToolUse",
 "tool_name": "Bash",
 "tool_input": { "command": "echo cadre-spike-one", "description": "Echo test string" },
 "tool_use_id": "toolu_01AveBAdugn4EUJP8eEh6UGJ"
}
```

Hook sources **merge additively**: the user-level hook and the `--settings` hook both
fired, starting in the same millisecond and running in parallel. Measured in run `N`, a
CADRE `deny` also **wins over a concurrent `allow`** returned by the user-level hook (the
`Write` was blocked). Not measured: `updatedInput` composition between siblings, or
whether a *user* deny can block a CADRE allow — assume it can.

The hook fires identically under `--print` (run `H`), so one endpoint serves both modes.

## 2. Can it block, and for how long?

**Yes — 700 s measured, and the ceiling is a config value, not a wall.**

| Run | Hook holds | Configured `timeout` | Result |
| --- | --- | --- | --- |
| `A` | 75 s | none (600 s default) | allow honoured, `Bash` ran, turn completed in `1m 25s` |
| `C` | 20 s attempted | `5` | hook **killed at 5 s**, no decision (see Q5) |
| `E` | ~600 s | `900` | allow honoured, turn `10m 10s` |
| `I` | **700.010 s** | `900` | allow honoured, tool ran, turn `Crunched for 11m 51s` |

During a `PreToolUse` hold the TUI renders the pending call and **no permission prompt** —
from the run `A` stream:

```
● Bash(echo cadre-spike-one)
  ⎿  Waiting…
```

Where the limit comes from (the bundle inside `claude.exe` is readable; offsets are from a
byte scan):

```js
// @243155499 — hook-event entrypoints
var Qm=600000, XXu=30000;
async function*RLt(e,t,r,n,o,i,s=Qm,a){ ... hook_event_name:"PreToolUse" ... }
```
```js
// @248129323 — command-hook execution
M = e.timeout ? e.timeout*1000 : Qm
```
```js
// @237332045 — settings schema
timeout: b.number().positive().optional().describe("Timeout in seconds for this specific command")
```

So the default per-hook timeout is **600 s** — not the 60 s the docs' example value
suggests — and the per-hook `timeout` field is in **seconds**, positive, with no clamp in
the schema or at that call site. Run `I` establishes only that `"timeout": 900` permits at
least 700 s of blocking; a higher ceiling is plausible but unmeasured.

## 3. What can it express?

**Input** — as in Q1: `session_id`, `transcript_path`, `cwd`, `prompt_id`,
`permission_mode`, `tool_name`, the full `tool_input`, and `tool_use_id` — the same id the
SDK's `canUseTool` receives as `o.toolUseID`, i.e. the id `trackPendingRequest` already
keys on. That is everything the Phase 3c prompt renders today.

**Output** — `hookSpecificOutput.permissionDecision` ∈ `allow | deny | ask | defer`, plus
`permissionDecisionReason` and `updatedInput`:

```js
// @240843159
{ hookEventName: b.literal("PreToolUse"), permissionDecision: ..., permissionDecisionReason: b.string().optional(),
  updatedInput: b.record(b.string(), b.unknown()).optional(), additionalContext: b.string().optional() }
```

**Measured: `allow` (runs `A`, `E`, `H`, `I`) and `deny` with a reason (runs `B`, `N`, `O`).
`ask` and `updatedInput` are schema-level only — accepted syntax, unverified behaviour.**

Run `B` (deny, session started with `--permission-mode bypassPermissions`) — TUI, verbatim:

```
● Error: cadre spike: DENIED-BY-REMOTE-VIEWER (alice@laptop)
```
and the model's own turn output:
```
● BLOCKED DENIED-BY-REMOTE-VIEWER (alice@laptop)
```
The `echo` never ran. **A `PreToolUse` deny overrides `bypassPermissions`** — the mode a
CADRE PTY session is most likely to run in. Note what this does and does not prove: the
reason string is *CADRE's own text*, propagated verbatim to both the TUI and the model.
Binding it to an authenticated viewer identity is CADRE's job (Phase 3R relay-stamped
sender identity), not something the hook provides.

`defer` is unusable here: the CLI logs *"returned permissionDecision=defer in interactive
mode; ignoring (defer is print-mode only)"* and *"defer is solo-only — siblings would be
orphaned on resume"* (@123747842). Async escalation must be a long block, not a deferral.

### Why not `PermissionRequest` (the event that looked ideal)

Claude Code 2.1.218 also ships `PermissionRequest` — *"Run before permission prompt"* —
whose output is exactly `canUseTool`'s shape:

```js
// @240843159
{ hookEventName: b.literal("PermissionRequest"),
  decision: { behavior: "allow", updatedInput?, updatedPermissions? }
          | { behavior: "deny", message?, interrupt? } }
```

It works, and only for calls that need a decision (run `J`: in one turn containing an
auto-approved `Bash(echo …)` and a `Write`, the hook fired **once**, for the `Write` only,
held 30 s, allowed, and the file was written). Its input even carries what the prompt would
have offered:

```json
"permission_suggestions": [ { "type": "setMode", "mode": "acceptEdits", "destination": "session" } ]
```

Four measured properties disqualify it as CADRE's gate:

1. **It does not fire under `bypassPermissions`** (run `K`: same hook, same `Write`,
   `--permission-mode bypassPermissions` → no hook invocation at all, file written). No
   prompt due, no event — so remote routing silently disappears in exactly the mode an
   unattended CADRE session would use.
2. **No `tool_use_id`** in the payload; correlation would need a synthesised id.
3. **The local prompt is live while the hook waits** — in run `J` the TUI rendered
   `Do you want to create spike-j.txt?` during the 30 s hold, so a local human and a
   remote viewer race. (`PreToolUse` shows no prompt at all while it holds.)
4. **Exit 2 does not block it** (run `M2`: hook exits 2 → no error line, no denial; the
   TUI simply fell through to its own prompt). The fail-closed primitive of Q5 is a
   `PreToolUse` property.

Its deny *decision* does work when it fires (run `L`, default mode):

```
⎿  Error: cadre spike: PR-DENIED-BY-REMOTE-VIEWER after 0s
⎿  Denied by PermissionRequest hook
```

## 4. How is it configured — can CADRE set it per session?

**Yes, per session, without touching user configuration.** Both forms of `--settings` were
measured:

- `--settings <path>` — every run except `H`.
- `--settings '<inline JSON>'` — run `H`; hook fired, held 20 s, allow honoured. **No file
  on disk is needed**, so nothing has to be cleaned up if the daemon dies.

Settings sources merge; the user's own hook ran alongside CADRE's in every run.
`--setting-sources user,project,local` exists if a session must exclude them.

Hook types in the bundled schema (@237332045 ff.): `command`, **`http`** (*"URL to POST the
hook input JSON to"*, optional `allowedHttpHookUrls` gate, same 600 s default, custom
headers with `$ENV_VAR` interpolation), `mcp_tool`, `prompt`, `agent`.

**The `http` type was measured end-to-end** (run `O`): a local listener on
`127.0.0.1:8477` received

```
POST /hooks/pretooluse   x-cadre-session: spike
{"session_id":"f1cc1ee7-…","transcript_path":"…","cwd":"…","tool_name":"Write",…}
```

and its `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",…}}`
response **blocked the `Write` under `bypassPermissions`**. So cadred can be the endpoint
directly — no shell script, no interpreter start-up per tool call — with the failure caveat
in Q5.

In-repo, the injection point is `claudePtyArgv()` in
`packages/adapter/src/pty/adapter.ts` (~line 77), which already appends a caller-supplied
`cliArgs` array; the child env is built by `ptyChildEnv()` in the same file.

## 5. What happens if the callee is gone?

**It fails open into the session's normal permission logic.** Three failure shapes, all
measured:

**(a) Hook process errors** — run `D`: hook exits 127 ("daemon binary gone"), session in
`bypassPermissions`, `Write` pending. TUI, verbatim:

```
⎿  PreToolUse:Write hook error
⎿  Failed with non-blocking status code: cadre spike: simulated daemon-gone (exit 127)
⎿  Wrote 1 line to spike-d.txt
```

**(b) HTTP endpoint unreachable** — run `P2`: the same `http` hook as run `O` with the
listener stopped, `bypassPermissions`, `Write` pending:

```
⎿  PreToolUse:Write hook error
⎿  connect ECONNREFUSED 127.0.0.1:8477
⎿  Wrote 1 line to spike-p2.txt
```

**(c) Hook times out** — runs `C`/`F`: hook sleeps 20 s under `"timeout": 5`. The hook
process is killed at 5 s (it never logged its own completion), and then:

- run `C` (`Bash(echo …)`, a call the CLI auto-approves): the tool **ran**;
- run `F` (`Write`, default/manual mode): the TUI fell through to its own prompt —

```
Do you want to create spike-f.txt?
❯ 1. Yes  2. Yes, allow all edits during this session (shift+tab)  3. No
```

  — and nothing was written while nobody answered.

The general rule the three runs support: **hook failure returns the decision to whatever
the CLI would have done anyway** — a local prompt in ask mode, execution in
`bypassPermissions` or for auto-approved calls. The claim is about the decision path, not
about every tool: what was measured is one `Write` in (a)/(b) and one `Bash`+one `Write`
in (c).

Visibility is uneven: (a) and (b) render two transient hook-error lines; **the timeout
case rendered nothing at all**. The warning string exists in the bundle (*"<hook> hook
timed out — output discarded. Raise the hook's \"timeout\" to allow more time."*,
@251081105) but never appeared in the captured stream. There is no durable operator signal
in any of the three.

**The fail-closed primitive** is a `command` hook exiting **2** (run `G`, exit 2 with a
stderr reason, `bypassPermissions`):

```
⎿  Error: PreToolUse:Write hook error: [node …/hook.mjs session]:
     cadre spike: exit-2 block reason
```
No file was written; the model reported `BLOCKED`. What this proves is narrow but
important: *a hook that runs and exits 2 blocks the call even under `bypassPermissions`.*
It does **not** prove that a real shim converts connection refusal, a crashed daemon, a
malformed reply, or its own deadline into exit 2 — that is implementation work — and if
the shim binary itself cannot start, run `D` is the result: fail open.

---

## The design this enables

1. **Gate on `PreToolUse`.** It fires unconditionally (including under
   `bypassPermissions`), carries `tool_use_id`, blocks with no competing local prompt, and
   honours both `allow` and `deny`. Register it with a `matcher` narrow enough to skip
   read-only tools if the round-trip cost matters.
2. **Endpoint in cadred.** cadred receives the hook payload and raises the *existing*
   `permission_request` session event with `requestId = tool_use_id`, `tool`, `input` — so
   `trackPendingRequest` and `scheduleEscalation`
   (`packages/daemon/src/manager.ts:1062`) arm unchanged and Phase 3c/3e work with no
   protocol change. The viewer's decision resolves the held request into
   `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}` or
   a `deny` whose `permissionDecisionReason` carries the denying viewer's identity as
   rendered by CADRE (run `B` shows arbitrary reason text reaching both TUI and model).
3. **Transport: `command` shim, not bare `http`.** The `http` type works (run `O`) but
   fails open when cadred is down (run `P2`). Ship a small `cadre-approve` command hook
   that POSTs to cadred and **exits 2** on connection failure, non-2xx, malformed reply, or
   its own deadline. Bare `http` is acceptable only where fail-open is acceptable.
4. **Three ordered deadlines, not one.** Claude kills the hook at its `timeout` and then
   falls through, so a daemon-side "deny on expiry" must land *before* that:
   `daemon deadline < shim deadline < hook timeout`, with margin for IPC and scheduling
   (e.g. 600 s / 700 s / 900 s). Without the ordering, expiry is a race whose fail-open
   branch executes the tool.
5. **Endpoint hardening is required and out of scope here.** The listener is loopback, so
   any local process can reach it: bind a per-session token that is *not* visible in the
   process command line (the inline `--settings` JSON is), check the payload's
   `session_id` against the token, use an absolute path for the shim, and rate-limit.
6. **Turn-lease interaction is unchanged** — approving happens out-of-band of the TUI
   keyboard, so a remote approval no longer needs the lease.

Not investigated: the `statusMessage` field (configured in runs `C`/`E`/`I`/`J`, never observed in
the rendered stream); `ask` and `updatedInput` behaviour; sibling-hook `updatedInput` composition;
whether hook timeouts can exceed 900 s. **The two questions that were security-relevant — whether
`--setting-sources` can drop an explicit `--settings`, and whether `--settings` survives `/resume` —
are measured in the addendum below.**

## Consequence for the spawn default

The strongest argument against a PTY default was that remote approvals are lost entirely
rather than degraded. **That argument no longer holds**: with a `PreToolUse` hook, PTY
sessions raise a real `permission_request` on the existing `tool_use_id`, wait 700 s or
more for a remote human, honour allow and deny against `bypassPermissions`, and can be
made fail-closed with an exit-2 shim. Whether `pty` becomes the spawn default now rests on
the remaining §8.1 costs — attribution of *typed* approvals, transcript fidelity, provider
parity (Codex has no equivalent hook) — and on accepting the fail-open failure mode with
the mitigations above. This addendum does not change the default; it removes the blocker.

## Housekeeping

All spawned processes were killed. Every harness run diffed the `claude.exe` process set
before and after and swept anything new; the final check found **0 surviving processes**
from this spike (`claude.exe` count back to the pre-run baseline, 0 `node.exe` running the
hook probe or the HTTP endpoint). Scratch tree `%TEMP%\cadre-hook-spike` was deleted.
API spend: 18 turns (`A`–`P2`), each provoking one or two tool calls on the smallest prompt
that would provoke them; runs `M` and `P` were re-run as `M2`/`P2` after a probe
misconfiguration and are not cited.

---

# Addendum (2026-08-12): the two open questions, measured

Both were left open above, and both decide whether the gate can be *dropped* — which is why they
were worth an API call each rather than a guess. Same method as the original spike: `claude 2.1.218`
(the WinGet native build) under **node-pty 1.1.0 ConPTY**, driven from a throwaway
`HOME` / `USERPROFILE` / `CLAUDE_CONFIG_DIR` under `%TEMP%\cadre-hook-spike2`. `~/.claude/settings.json`
was **read only**, for the endpoint and token; nothing under the real home was written. The isolated
user-level `settings.json` again carried a second, observer-only `PreToolUse` hook, and this time it
is not a curiosity — it is the **control** for Q1.

The probe was a `command` hook that appended one JSON line per invocation (its tag, the
`hook_event_name`, `tool_name`, `session_id`, `tool_use_id`) and then returned `allow`. Every run
asked the model for the same thing: `Run this exact command with the Bash tool: echo spike2-marker`.

## Q1 — can `--setting-sources` drop an explicit `--settings`?

**No.** The reservation in `RESERVED_CLI_FLAGS` was written against this possibility ("whether
narrowing it also drops an explicit `--settings` was not tested… the uncertainty is resolved in the
fail-closed direction"). The uncertainty is now resolved by measurement, in the other direction:
`--settings` is not one of the *sources* that `--setting-sources` gates.

| Run | added argv | CADRE's `--settings` hook | user-source observer hook |
| --- | --- | --- | --- |
| `Q1a` | `--settings <json>` | **fired** | fired (1st) |
| `Q1b` | `--setting-sources user,project,local --settings <json>` | **fired** | fired (2nd) |
| `Q1c` | `--setting-sources "" --settings <json>` | **fired** | **did not fire** |

The observer column is what makes this an answer rather than a coincidence. Without it, `Q1c` would
be consistent with the CLI having *ignored* an empty `--setting-sources` altogether. It did not:
the user-level hook stopped firing at `Q1c` and the session hook kept firing.

Probe log, verbatim (`out/probe.log`; one line per hook invocation, in order):

```json
{"tag":"user-observer","at":"2026-08-11T20:19:34.872Z","hook":"PreToolUse","tool":"Bash","sid":"1cb5da6f-5962-457b-b775-663b7a639eec","tuid":"toolu_016MREyqr36h5Gpsy16owgp2"}
{"tag":"q1a","at":"2026-08-11T20:19:34.872Z","hook":"PreToolUse","tool":"Bash","sid":"1cb5da6f-5962-457b-b775-663b7a639eec","tuid":"toolu_016MREyqr36h5Gpsy16owgp2"}
{"tag":"user-observer","at":"2026-08-11T20:20:32.029Z","hook":"PreToolUse","tool":"Bash","sid":"86435c32-a317-41f2-995d-7326b12ca2ce","tuid":"toolu_01KC9LBT6ZDaZg6Yc2p2PYS7"}
{"tag":"q1b","at":"2026-08-11T20:20:32.029Z","hook":"PreToolUse","tool":"Bash","sid":"86435c32-a317-41f2-995d-7326b12ca2ce","tuid":"toolu_01KC9LBT6ZDaZg6Yc2p2PYS7"}
{"tag":"q1c","at":"2026-08-11T20:21:27.034Z","hook":"PreToolUse","tool":"Bash","sid":"4b4edac3-f613-4442-8292-2b79b4115f77","tuid":"toolu_01C9YaAc6ThE6wCiFt4jo2M1"}
```

Note the run `Q1c` pair: one line, `q1c`, and no `user-observer` beside it.

**Consequence for the code: none required.** `--setting-sources` is *already* in
`RESERVED_CLI_FLAGS.claude` (`packages/protocol/src/binding.ts`), so the flag was never reachable
through `args.cliArgs` anyway. What changes is the *justification*: the reservation was fail-closed
insurance against an untested hypothesis, and the hypothesis is now false. It is retained
deliberately — the flag still silently changes which settings a session runs under, and one measured
version of somebody else's CLI is not a contract — but the comment there no longer claims a danger
that was measured away.

## Q2 — does `--settings` survive `/resume`?

**Yes, in both senses of the question, and the second is the one that mattered.**

One session id was minted (`b8f99e15-24cb-40b1-a23c-b41c94d4b2fb`) and used three ways:

| Run | how | hook fired | payload `session_id` |
| --- | --- | --- | --- |
| `Q2a` | fresh: `--session-id <id> --settings <json>` | yes | `b8f99e15-…` |
| `Q2b` | **new process**: `--resume <id> --settings <json>` | yes | `b8f99e15-…` |
| `Q2c` | **same process**, `/resume` typed in the TUI, picking another conversation | **yes** | `4b4edac3-…` |

```json
{"tag":"q2a","at":"2026-08-11T20:22:39.482Z","hook":"PreToolUse","tool":"Bash","sid":"b8f99e15-24cb-40b1-a23c-b41c94d4b2fb","tuid":"toolu_01U2LMapvoGY9xqHpHSPj8Qv"}
{"tag":"q2b","at":"2026-08-11T20:23:02.420Z","hook":"PreToolUse","tool":"Bash","sid":"b8f99e15-24cb-40b1-a23c-b41c94d4b2fb","tuid":"toolu_01Y6YdfEKsSCCstfjJiwq6Yt"}
{"tag":"q2b","at":"2026-08-11T20:23:29.970Z","hook":"PreToolUse","tool":"Bash","sid":"4b4edac3-f613-4442-8292-2b79b4115f77","tuid":"toolu_01CndM789DtncCsT2j7TtzoM"}
```

`Q2b` is the shape `cadred` produces on a T1 rebind (`claudePtyArgv` emits `--resume` and then
appends `--settings`), so that path is confirmed rather than assumed.

`Q2c` is the interesting one. The `/resume` slash command switches conversation **inside the running
process** — the third line's `sid` is a different conversation entirely (it is the one run `Q1c`
created) — and the hook fired anyway. So `--settings` is a property of the **process**, not of the
conversation, and a person typing `/resume` inside a CADRE-gated terminal does not escape the gate.
The user-level observer fired on that call too, so both hook sources survived the switch.

**But it does not keep working, and the way it fails is worth knowing.** `PtyApprovalGate` checks the
payload's `session_id` against the id the session's token was minted for
(`ApprovalTarget.expectedVendorSessionId`). After an in-TUI `/resume` that id no longer matches, so
the gate answers **403**, the shim exits **2**, and the tool call is **blocked**. That is
fail-*closed*, which is the right direction and the opposite of the failure this question was asked
about — approvals do not silently stop gating, they stop allowing. The visible symptom is a terminal
in which every matched tool call is refused with CADRE's "the approval service could not be reached"
text until the session is rebound. Not fixed here: it is a correct refusal of an unexpected state,
and the alternative (following the CLI into a conversation CADRE is not tracking) is worse.

## Housekeeping

`claude.exe` and `node.exe` process sets were compared before and after; every spawned CLI was killed
and the count returned to its pre-run baseline. The scratch tree `%TEMP%\cadre-hook-spike2` — harness,
probes, raw terminal captures and the isolated home — was deleted. Six runs, one or two tool calls
each.
