# Spike: can Rust drive Claude Code with no Node?

**Date:** 2026-08-08 · **Status:** throwaway spike; code lives outside the repo, uncommitted · **Scope:** the Claude
driver only, not the engine port

---

## 1. Verdict

**Feasible.** A 334-line Rust program (537,088-byte stripped release binary, `tokio` +
`serde_json`) drove `claude` through a turn, a tool approval, a denial, a 90-second held
approval, an interrupt, a two-turn session on one process, and a resume-with-fork — with no
Node in that process tree.

Read that precisely. What is demonstrated is **the protocol path CADRE currently uses, in a
standalone program, on Windows**. Not demonstrated: CADRE's adapter replaced, CADRE's tests
run, a packaged daemon, macOS/Linux, or any of the mechanisms in §3's "did not run" list.
"No Node in that process tree" is also not "CADRE ships no Node" — see §6.5.

**But the premise that sent me here is half wrong, and the correction cuts against the
port.** `@anthropic-ai/claude-agent-sdk` is a wrapper around the `claude` CLI — for the path
CADRE uses. It is not *only* that: it also hosts real logic CADRE does not use (in-process MCP
servers, hook dispatch, transcript mirroring, OAuth refresh), and reimplementing *those* in
Rust is not cheap (§4). And it is *not* binary-free:
it resolves the `claude` executable out of its own pinned optional dependency,
`@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`, which is **240,949,408 bytes** —
2.4× the `node.exe` this port is meant to delete. See §6.1.

So: the spike removes `4.6 canUseTool` from the no-go column of
`2026-08-06-rust-engine-port-evaluation.md`. It does not move the other columns, and it makes
the headline size argument smaller than advertised.

---

## 2. The protocol, documented

All citations are into
`node_modules/.pnpm/@anthropic-ai+claude-agent-sdk@0.3.168_.../node_modules/@anthropic-ai/claude-agent-sdk/`
(abbreviated `SDK/` below), version **0.3.168**, `claudeCodeVersion: "2.1.168"`
(`SDK/package.json:89`). `sdk.mjs` is minified onto 119 physical lines, so citations are
given as `line:column`.

### 2.1 Which binary, and how it is found

The SDK does **not** look on `PATH`. If `options.pathToClaudeCodeExecutable` is unset it
resolves the platform optional-dependency package (`SDK/sdk.mjs:60:12700`; the throw site is `115:120103`):

```js
function RT(e,t=process.platform,r=process.arch,o=nH,n=oH()){let s=t==="win32"?".exe":"",
 c=(t==="android"?[`${Pi}-linux-${r}-android`]:t==="linux"? … :[`${Pi}-${t}-${r}`])
   .map((u)=>`${u}/claude${s}`);
 for(let u of c)try{let d=e(u);if(o(d))return d}catch{}return null}
```

with `Pi = "@anthropic-ai/claude-agent-sdk"`, and throws if it finds nothing:

> `Native CLI binary for ${process.platform}-${process.arch} not found. Reinstall
> @anthropic-ai/claude-agent-sdk without --omit=optional, or set
> options.pathToClaudeCodeExecutable.`

`SDK/package.json:63-72` pins those packages at the **exact** SDK version (`"0.3.168"`, not
`^0.3.168`).

### 2.2 argv

Base, unconditional (`SDK/sdk.mjs:60:3908`):

```js
let V=["--output-format","stream-json","--verbose","--input-format","stream-json"];
```

Conditional flags, in the order the SDK appends them. The ones CADRE reaches today are
marked **[cadre]**:

| SDK option | argv | site |
|---|---|---|
| `canUseTool` | `--permission-prompt-tool stdio` **[cadre]** | `60:5018` |
| `permissionPromptToolName` | `--permission-prompt-tool <name>` | `60:5018` |
| `continueConversation` | `--continue` | `60:5108` |
| `resume` | `--resume <id>` **[cadre]** | `60:5134` |
| `forkSession` | `--fork-session` **[cadre]** | `60:6341` |
| `sessionId` | `--session-id <uuid>` **[cadre]** | `60:6485` |
| `allowedTools` / `disallowedTools` | `--allowedTools a,b` / `--disallowedTools a,b` | `60:5326` |
| `tools` | `--tools a,b` / `--tools ""` / `--tools default` | `60:5473` |
| `mcpServers` | `--mcp-config '{"mcpServers":{…}}'` | `60:5563` |
| `settingSources` | `--setting-sources=user,project,local` | `60:5652` |
| `permissionMode` | `--permission-mode <mode>` **[cadre]** | `60:5731` |
| `model` / `fallbackModel` | `--model` / `--fallback-model` | `60:4537` |
| `includePartialMessages` | `--include-partial-messages` | `60:6058` |
| `plugins` | `--plugin-dir <path>` (only `type:"local"` supported) | `60:6254` |
| `maxTurns`, `maxBudgetUsd`, `taskBudget` | `--max-turns`, `--max-budget-usd`, `--task-budget` | `60:4395` |
| `thinkingConfig` | `--thinking adaptive\|disabled`, `--max-thinking-tokens`, `--thinking-display` | `60:4012` |
| `extraArgs` / `settings` / `sandbox` | `--<k> <v>` or bare `--<k>` when the value is `null` | `60:6812` |

`cwd` is the child process's working directory, not a flag. Note `-p/--print` is **never
passed**; the CLI infers non-interactive mode from the pipes.

### 2.3 stdio and env

`SDK/sdk.mjs:60:2792`:

```js
a=G2(t,r,{cwd:o,stdio:["pipe","pipe",s],signal:i,env:n,windowsHide:!0});
```

`s` is `"ignore"` unless `DEBUG_CLAUDE_AGENT_SDK` is set or an `options.stderr` sink was
supplied — i.e. **stderr is discarded by default**. Env mutations before spawn
(`SDK/sdk.mjs:60:6905`, and again in `query()` at `115:120369`):
`CLAUDE_CODE_ENTRYPOINT="sdk-ts"` if unset,
`CLAUDE_AGENT_SDK_VERSION="0.3.168"` if unset, **`delete env.NODE_OPTIONS`**, and `DEBUG`
deleted unless debugging.

### 2.4 Framing

**NDJSON, both directions. No length prefix, no framing header.** Reader
(`SDK/sdk.mjs:60:10305`): a `readline` interface over stdout; each non-blank line is
`JSON.parse`d, and a line that fails to parse is logged and **skipped**, not fatal. Writer:
every send is `JSON.stringify(msg) + "\n"` (`handleControlRequest` at `60:19777`, `request()`
at `62:5852`, `streamInput` at `63:2584`).

### 2.5 A user turn

For a plain string prompt (`SDK/sdk.mjs:115:123561`):

```js
function Gx(e,t,r,o){if(typeof r==="string")t.write(pe({type:"user",session_id:"",
  message:{role:"user",content:[{type:"text",text:r}]},parent_tool_use_id:null})+`\n`);
 else e.streamInput(r).catch((n)=>o.abort(n))}
```

For a streaming (multi-turn) prompt — **which is the mode CADRE uses**
(`packages/adapter/src/claude/adapter.ts:45-49`) — each yielded object is written verbatim as
one line, and stdin is closed when the iterable ends. Type: `SDKUserMessage`,
`SDK/sdk.d.ts:3827`.

### 2.6 Assistant and tool events

`SDKAssistantMessage` (`SDK/sdk.d.ts:2642`) wraps a raw Anthropic `BetaMessage`:

```
{ type:'assistant', message:<BetaMessage>, parent_tool_use_id:string|null,
  uuid, session_id, error?, request_id?, subagent_type?, task_description? }
```

Content blocks are the standard `text` / `thinking` / `tool_use` blocks. Tool results come
back as a `type:"user"` message whose content contains `tool_result` blocks — exactly what
`packages/adapter/src/claude/normalize.ts:38-48` already parses. `SDKResultMessage`
(`SDK/sdk.d.ts:3558`) terminates a turn and carries `subtype`, `is_error`, `result`,
`session_id`, `total_cost_usd`, `usage`, `permission_denials`, `terminal_reason`.

### 2.7 The control channel

Four envelope types multiplex over the same two pipes
(`StdoutMessage`, `SDK/sdk.d.ts:5812`); the dispatcher is `Query.readMessages`
(`SDK/sdk.mjs:60:17965`):

| type | direction | meaning |
|---|---|---|
| `control_request` | both | a request needing a matched response |
| `control_response` | both | success or error for a `request_id` |
| `control_cancel_request` | CLI → host | abort an in-flight `control_request` |
| `keep_alive` | CLI → host | ignore |
| `transcript_mirror` | CLI → host | transcript frames for `sessionStore` hosts |

Host → CLI request (`Query.request`, `SDK/sdk.mjs:62:5852`) — note the id is just
`Math.random().toString(36).substring(2,15)`, no format requirement:

```json
{"type":"control_request","request_id":"<id>","request":{"subtype":"initialize", …}}
```

Response envelope (`SDK/sdk.d.ts:3162`, `SDK/sdk.d.ts:293-311`):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{…}}}
{"type":"control_response","response":{"subtype":"error","request_id":"<id>","error":"…"}}
```

Either may carry `pending_permission_requests: SDKControlRequest[]` — the CLI redelivering
approvals that were already in flight, used when a host re-attaches to a live session.

**`initialize`** (`Query.initialize`, `SDK/sdk.mjs:62:2524`; type `SDK/sdk.d.ts:2919`) is sent
unconditionally at startup and carries `hooks`, `sdkMcpServers`, `systemPrompt`,
`appendSystemPrompt`, `agents`, `skills`, `title`, `jsonSchema` and friends. The response
(`SDKControlInitializeResponse`, `SDK/sdk.d.ts:2957`) returns `commands`, `agents`, `models`,
`output_style`, `account`. **Every field is optional** — `{"subtype":"initialize"}` alone is
accepted (verified, §3).

**Tool approval** — the `canUseTool` equivalent. The CLI initiates
(`SDKControlPermissionRequest`, `SDK/sdk.d.ts:3035`):

```json
{"type":"control_request","request_id":"<uuid>","request":{
  "subtype":"can_use_tool","tool_name":"Write","tool_use_id":"toolu_…",
  "input":{…},"permission_suggestions":[…],"title":"…","display_name":"…",
  "description":"…","blocked_path":"…","decision_reason":"…",
  "decision_reason_type":"rule|mode|subcommandResults|permissionPromptTool|hook|asyncAgent|sandboxOverride|workingDir|safetyCheck|classifier|other",
  "classifier_approvable":true,"agent_id":"…"}}
```

The host answers with a `control_response` whose `response` is a `PermissionResult`
(`SDK/sdk.d.ts:2033`) plus the `toolUseID` the SDK splices in
(`processControlRequest`, `SDK/sdk.mjs:62:292`):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<uuid>","response":
  {"behavior":"allow","toolUseID":"toolu_…","updatedInput":{…},"updatedPermissions":[…]}}}

{"type":"control_response","response":{"subtype":"success","request_id":"<uuid>","response":
  {"behavior":"deny","message":"…","interrupt":false,"toolUseID":"toolu_…"}}}
```

Other CLI → host subtypes the host must at least answer (all in `processControlRequest`):
`hook_callback`, `mcp_message`, `elicitation`, `request_user_dialog`,
`oauth_token_refresh`, `host_auth_token_refresh`. Anything unhandled should get an
`error` response; the SDK does exactly that ("Unsupported control request subtype: …").

**Cancellation** is two different mechanisms, and it matters not to confuse them:

- *Cancel one pending control request* — CLI → host,
  `{"type":"control_cancel_request","request_id":"<id>"}` (`SDK/sdk.d.ts:2755`,
  handler `SDK/sdk.mjs:60:18267`). The SDK aborts that request's `AbortController`. This is
  how a `can_use_tool` awaiting a slow human gets withdrawn.
- *Interrupt the turn* — host → CLI, `Query.interrupt` (`SDK/sdk.mjs:62:3818`):
  `{"type":"control_request","request_id":"<id>","request":{"subtype":"interrupt"}}`.

**Shutdown** (`ProcessTransport.close`, `SDK/sdk.mjs:60:9921`): end stdin, then after a 2 s
grace — on **win32** wait 5 s and `SIGKILL`; elsewhere `SIGTERM` then `SIGKILL` after 5 s.
A process-exit hook ends stdin on win32 and `SIGTERM`s elsewhere for every live child.

### 2.8 Resume

Three flags, no SDK-side logic: `--resume <sessionId>`, `--fork-session`,
`--session-id <newUuid>` — precisely the three CADRE's takeover path sets
(`packages/daemon/src/manager.ts:732` and `:922`:
`{ resume, forkSession: true, sessionId }`).

---

## 3. What I actually ran

Scratch project at `C:\Users\ADMIN\AppData\Local\Temp\cadre-rust-spike` (outside the repo,
not committed, not added to the workspace). `src/main.rs`, 334 lines, deps `tokio` +
`serde_json` only. `cargo build --release` → **537,088 bytes**. Environment: `claude`
**2.1.218** (WinGet native binary), `cargo 1.96.0`, Windows 11. Every run used
`--setting-sources=` so the developer's own `~/.claude` hooks, skills and plugins could not
contaminate the result, and a throwaway cwd — never this repo. `--model haiku` after the
first run, to keep the bill trivial.

Auth worked headless with no interaction (`ANTHROPIC_API_KEY` present); the only stderr
output was a connectors warning.

| # | What | Result | Evidence |
|---|---|---|---|
| 1 | **One turn.** `initialize`, then a user turn, read to `result`. | **Pass.** `initialize` returned `subtype=success`, 5 models, 37 commands. `TEXT ok`. `result.subtype=success`, `stop_reason=end_turn`. Exit 0. | `run-turn.log` |
| 2 | **Tool approval — allow.** `--permission-prompt-tool stdio`, prompt asking for a `Write`. | **Pass.** `control_request can_use_tool` arrived with `tool_name=Write`, `tool_use_id=toolu_017BKe…`, `display_name`, `description`, `permission_suggestions:[{type:setMode,mode:acceptEdits,destination:session}]`. Answered `{"behavior":"allow"}`; `tool_result` = "File created successfully"; `spike.txt` verified on disk containing `hello`. Exit 0. | `run-approve2.log` |
| 3 | **Tool approval — deny.** Same, answered `{"behavior":"deny","message":"denied by the Rust spike"}`. | **Pass.** `tool_result` came back `is_error=true` with my message verbatim; the model reported "The Write tool was denied by the Rust spike"; **no file was created**; `result.permission_denials` listed the denied `Write` with its full input. Exit 0. | `run-deny.log` |
| 4 | **Slow approval (the CADRE async-multi-human shape).** Held the `can_use_tool` response for **90 s** before answering allow. | **Pass, and this is the important one.** No timeout fired **within 90 s**, no `control_cancel_request` arrived, no keep-alive was required, and the allow was then accepted and the tool ran. `result.duration_ms=96290`. Exit 0. This bounds the CLI's patience from below at 90 s; it does not establish that there is no bound. | `run-slow-approval.log` |
| 5 | **Interrupt.** `bypassPermissions`, prompt = `sleep 120` via Bash; sent `{"subtype":"interrupt"}` the instant the `tool_use` block appeared. | **Pass, with a caveat.** `control_response` came back in **20 ms** with `{"still_queued":[]}`. The bash child was killed ~10 s later (not after 120 s); `tool_result` = "The user doesn't want to proceed with this tool use…"; `result.subtype=error_during_execution`, `terminal_reason=aborted_streaming`, `is_error=true`, `errors:["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"]`. Process exited **1**, not 0 — the SDK treats that as an error too (`getProcessExitError`) and papers over it with the result text. A Rust driver has to do the same or every interrupt looks like a crash. | `run-interrupt.log` |
| 6 | **Two turns, one process.** Sent a second user turn on the still-open stdin after the first `result`. | **Pass.** `TEXT one` → `result` → second turn → `TEXT two` → `result`. Exit 0. This is CADRE's actual streaming-input mode. | `run-multiturn.log` |
| 7 | **Resume + fork.** `--resume <prior> --fork-session --session-id 11111111-2222-3333-4444-555555555555`, asked what word it had said earlier. | **Pass.** Answered `ok` (transcript continuity), and `result.session_id` was the forked UUID I supplied, not the original. | `run-resume.log` |

Nothing failed. Total spend across all nine runs, summed from the `total_cost_usd` fields:
**$0.376** (one truncated log line not counted, so call it ≈ $0.40) — half of it the first
run, before I switched to Haiku.

**What I did not run**, and will not claim: partial/streaming deltas
(`--include-partial-messages`), `hook_callback`, `mcp_message`, `elicitation`,
`request_user_dialog`, `transcript_mirror`, `pending_permission_requests` redelivery, an
observed `control_cancel_request`, OAuth token refresh, or anything on macOS/Linux.

---

## 4. The remaining surface — estimates

Effort figures below are **estimates**, stated as such, and they are for *the Claude driver
in Rust to reach parity with what CADRE uses today*, not for the engine port.

**First, the scope correction that makes these small.** I grepped the shipped source: outside
`packages/client/**`, CADRE passes the SDK exactly `cwd`, `permissionMode: "default"`,
`canUseTool`, and `{resume, forkSession, sessionId}`
(`packages/adapter/src/claude/adapter.ts:50-62`, `packages/daemon/src/manager.ts:732,922`).
There is **no** `mcpServers`, **no** `hooks`, **no** `createSdkMcpServer`, **no**
`includePartialMessages` anywhere in the shipped source. The normalizer
(`packages/adapter/src/claude/normalize.ts`) consumes only `assistant`, `user`, `system`,
`result`. Everything in that list is proven working in §3.

| Surface | Cost to reimplement in Rust | Confidence |
|---|---|---|
| **What CADRE uses today** | **Prototyped, not productionised.** §3 exercises every one, in 334 lines. Turning that into a driver — backpressure, error taxonomy, the win32 kill ladder, unknown-message tolerance, `control_cancel_request`, `pending_permission_requests`, macOS/Linux, and a test suite matching `packages/adapter`'s 21 files — *2–4 weeks*. | medium |
| **External MCP servers** (`type: stdio\|sse\|http`) | One flag: `--mcp-config '{"mcpServers":{…}}'`. Serialising a config struct. *1–2 days.* | high |
| **SDK (in-process) MCP servers** | Genuinely expensive: bridge JSON-RPC over the `mcp_message` control subtype, correlate `<server>:<id>`, own an MCP server implementation in Rust. *3–6 weeks.* **CADRE does not use this**, so it is only a cost if a future feature wants in-process tools. | low-medium |
| **Session resume / fork** | Three flags, verified in run 7 of §3. *Hours.* The spec's "discards the SDK's session-resume handling" concern (§4.6 option 3) is **wrong for the path CADRE uses** — those three options compile straight to argv with no SDK-side logic. The SDK does hold resume-adjacent logic elsewhere (e.g. `sessionStore` requiring `listSessions` for `--continue`); CADRE touches none of it. | high |
| **Hooks** | Register callback ids in `initialize`, serve `hook_callback` control requests. The event set is `HookEvent` (`SDK/sdk.d.ts:812`) — **30 events**, each with its own input/output schema — that schema surface is the real cost, not the plumbing). *2–4 weeks* for full parity, *~3 days* if you only need PreToolUse/PostToolUse. **CADRE does not use hooks today.** | low-medium |
| **Partial-message streaming** | `--include-partial-messages` + passing `stream_event` frames through. Mostly a typing exercise. *2–4 days.* | medium |
| **Everything else the SDK exposes** (`SDKControlRequestInner` has **49** members; 40 beyond the nine named above: `set_model`, `rewind_files`, `mcp_authenticate`, `remote_control`, `side_question`, `ultrareview_launch`, …) | Not needed; implement on demand, ~a day each. The floor cost is the *discipline* of answering unknown subtypes with an `error` response instead of hanging. | medium |

**How the headline number is derived, and what it excludes.** 2–4 weeks = the first row only:
the 334-line prototype (2 days, actual) plus hardening, sized against the existing TypeScript
driver it replaces (`packages/adapter/src/claude/` — 157 src LOC and 135 test LOC — and the
adapter package's 21 test files). It **excludes** everything the spike did not run:
`control_cancel_request`, `pending_permission_requests` redelivery, non-Windows behaviour,
and integration with CADRE's approval routing. Those are the parts most likely to be
underestimated, so treat 2–4 weeks as a floor, not a midpoint.

Against the evaluation spec's **"option 1: 8–16 weeks initially"** — that estimate is too high
for CADRE's actual usage, and I would revise the *initial build* to **2–4 weeks**. Every other
number in the table is anchored on reading the protocol, not on a prototype; none is backed by
a task breakdown, and they should be read as order-of-magnitude only. The recurring maintenance
tax the spec also predicted is real and is §5.

---

## 5. Maintenance risk

Measured, not guessed.

**Cadence.** npm reports **261 published versions** of `@anthropic-ai/claude-agent-sdk`
between 2025-09-27 (`0.0.4`) and 2026-08-08 (`0.3.226`) — roughly **25 releases a month**,
with four in the last five days. The SDK's `optionalDependencies` pin the CLI binary at the
**exact** matching version, and `package.json` carries `claudeCodeVersion`. SDK and CLI are
released in lockstep, deliberately.

**Actual drift, 0.3.168 → 0.3.226 (58 releases, ~2 months).** I diffed the shipped type
declarations:

- `subtype` literals: **56 → 66**. Ten added (`background_tasks_changed`, `get_plan`,
  `get_usage`, `get_workspace_diff`, `list_models`, `control_request_progress`,
  `informational`, `model_refusal_fallback`, `model_refusal_no_fallback`,
  `worker_shutting_down`). **Zero removed.**
- Top-level `type` tags: **13 added, zero removed** (incl. `active_goal`,
  `conversation_reset`, `control_request_progress`).
- `SDKControlPermissionRequest` — the approval message — gained three optional fields
  (`suppress_always_allow_rule`, `matched_ask_rule`, `requires_user_interaction`) and lost
  none.
- The base argv array and `--permission-prompt-tool stdio` are **byte-identical** in 0.3.226.

So over the window I can measure, drift is **purely additive**, and a driver that ignores
unknown `type`/`subtype` values survives it. Corroborating evidence: my spike, built by
reading SDK **0.3.168** (`claudeCodeVersion 2.1.168`), worked against a CLI whose version
string is 50 patch releases newer (2.1.218) without a single adjustment. Two limits on that
evidence: it covers only the message families §3 exercised, and I verified the endpoints, not
the 50 releases in between.

**But the protocol is not a contract.** Three pieces of evidence that it is internal:

1. **`--permission-prompt-tool` does not appear in `claude --help`.** The single flag that
   carries approvals is undocumented. Of 22 flags the SDK emits, **8 are hidden from
   `--help`**: `--permission-prompt-tool`, `--session-mirror`, `--assistant`, `--channels`,
   `--managed-settings`, `--resume-session-at`, `--thinking`/`--thinking-display`,
   `--max-thinking-tokens`, `--task-budget`. Values are undocumented too: `--help` lists the
   permission modes as `acceptEdits, auto, bypassPermissions, manual, dontAsk, plan`, and
   `--permission-mode nonsense` is rejected with exactly that list — yet
   `--permission-mode default`, **which is the value CADRE passes**
   (`packages/adapter/src/claude/adapter.ts:52`), is accepted. A hidden-but-valid enum member
   is precisely the kind of thing that disappears without a changelog entry.
2. **There is no version negotiation.** `sdk.mjs` contains no `protocol_version`, no minimum
   supported version, no mismatch check. The compatibility strategy *is* the version pin.
3. **The public docs stop at the message stream.** Anthropic documents `--input-format
   stream-json` and the `canUseTool` *callback*; the `control_request`/`control_response`
   envelope is described only in third-party reverse-engineering writeups (the
   `claude-agent-sdk-go` `docs/cli-protocol.md` being the most thorough).

**The community-Rust ecosystem is not a shelter — it is the opposite.** Five crates already
do this (`claude-agent-sdk-rs` 0.6.4, 22,721 downloads; `claude-code-agent-sdk` 0.1.39, 7,374;
`claude-agent-sdk` 0.1.1; `claude-agents-sdk` 0.1.7; `claude-code-rs` 0.1.1). Their existence
independently confirms the protocol is drivable from Rust. But **every one of them was last
published in February 2026** — six months stale against an upstream that shipped ~150 releases
in the same period. Download counts measure adoption, not currency; none of them is evidence
that a February driver still works in August.

Read the strong way, that is the most damaging fact in this section: **there is no maintained
external compatibility layer to absorb this protocol's churn, and the market has already tried
five times.** A Rust CADRE would not depend on a crate; it would vendor the driver and own the
protocol alone, forever, with no upstream to share the tracking cost with. The TypeScript SDK
is exactly that layer, maintained by the vendor, updated ~25 times a month, free.

**Net risk: medium-high** — and that is a judgement, not a measurement; the measurements are
the release counts and the type diffs above. Medium, because the observed drift is additive
and a tolerant parser survives it. Pushed to *medium-high* by three things the measurements
do not cover: no version negotiation exists, so a breaking change arrives as a runtime
failure rather than a refused handshake; the flag carrying approvals is not in `--help`, so
there is no documented contract to point at when it moves; and the five stale crates show
nobody sustains this layer for free. The break mode is not "the protocol changes" but "a
feature CADRE wants arrives in the SDK and someone re-reads a minified bundle to find its
wire shape" — a tax proportional to how much of the SDK CADRE grows into, which is why it
looks cheap at today's tiny usage and would not stay that way.

---

## 6. The case against — stated as strongly as the evidence allows

### 6.1 The size argument is smaller than the framing, and mostly not about Node

The premise says "ship a ~10 MB Rust daemon instead of a 94.4 MB `node.exe`." Measured:

All figures in bytes, then MiB, to avoid the MB/MiB slippage that makes this argument look
better or worse than it is:

| binary | bytes | MiB | note |
|---|---|---|---|
| `node.exe` v26.2.0 | 99,035,464 | 94.4 | what the port deletes |
| `claude.exe` inside `@anthropic-ai/claude-agent-sdk-win32-x64@0.3.168` | **240,949,408** | **229.8** | what the SDK actually spawns |
| `claude.exe` from WinGet | 263,931,552 | 251.7 | what a user already has |
| this spike's Rust binary | 537,088 | 0.5 | tokio + serde_json, stripped |

The SDK does not ship "no binaries" — it ships a `claude.exe` **2.43× the size of `node.exe`**
and refuses to run without one. A Rust daemon removes 94.4 MiB and leaves 229.8–251.7 MiB
untouched, because it must spawn `claude` too. Whatever the packaging story is, `claude`
dominates it.

**And the 94.4 MiB is not saved today even if the Rust driver ships.** §6.5: the adapter still
depends on `@openai/codex-sdk`, so Node ships regardless until that driver is retired. The
94.4 MiB is a *conditional* saving contingent on a separate TypeScript change — which means
the port's headline number is gated on work the port does not do.

**The far bigger saving is also not a Rust question, though it is not a one-liner either.**
Pointing the SDK at a system-installed `claude` via `options.pathToClaudeCodeExecutable` is one
line of adapter code, but *realising* the 229.8 MiB requires the packaging work around it:
installing with the optional dependency omitted (or excluding it from the bundle), discovering
and version-checking a system `claude`, and deciding what happens on a machine that has none.
Call it days, not minutes. It is still the largest available install-size win, and it contains
no Rust.

### 6.2 A live defect this spike surfaced in the bundled-daemon plan

`2026-08-06-bundled-daemon-design.md` §6 inlines the SDK into the tsup engine bundle:

> `noExternal: [… "@anthropic-ai/claude-agent-sdk", …]`
> Verified inputs for that list: neither `@anthropic-ai/claude-agent-sdk` (4.5 MB) nor
> `@openai/codex-sdk` (108 KB) contains any `.node`, `.wasm`, `.exe` or `bin` entry…

That verification checked the wrong package. The `.exe` lives in the pinned optional
dependency, and the SDK finds it with `require.resolve` off `import.meta.url` — which does not
survive being inlined into `engine/cadre.js`.

**This is measured, not inferred.** The engine bundle is already built in this working tree:
`packages/cli/dist-engine/cadre.js` (2,307,596 bytes) contains the inlined SDK — including its
`"Native CLI binary for … not found"` throw — and `packages/cli/dist-engine/node_modules/`
contains only `node-datachannel`. Resolving the way the inlined SDK does, from that file:

```
$ node -e "…createRequire(pathToFileURL('packages/cli/dist-engine/cadre.js'))…"
FAILED   @anthropic-ai/claude-agent-sdk-win32-x64/claude.exe -> MODULE_NOT_FOUND
FAILED   @anthropic-ai/claude-agent-sdk                      -> MODULE_NOT_FOUND
```

and `packages/*/src` never sets `pathToClaudeCodeExecutable` (grep: zero hits; the five hits
inside `dist-engine/cadre.js` are the SDK's own option handling). So the bundled engine, as
built today, throws on the first Claude spawn. I did not run the bundled daemon end-to-end, so
what is measured is the resolution failure and the absence of an override — the runtime
symptom follows from the SDK code path quoted in §2.1.

Remedies, more than the two I first listed: copy
`node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/` into `engine/` (**+229.8 MiB**); keep
the SDK `external` and ship its `node_modules` subtree instead of inlining it; set
`pathToClaudeCodeExecutable` to a discovered system `claude`; or have the bundler emit the
`.exe` as a file asset and hand the SDK the extracted path (which is precisely what the SDK's
own `@anthropic-ai/claude-agent-sdk/extract` entry point exists for — see `README.md`). All are
TypeScript work, and one of them has to happen regardless of the Rust question.

### 6.3 The spike answers one objection out of many

`2026-08-06-rust-engine-port-evaluation.md` reached no-go on a stack of reasons. This spike
touches **§4.6 only**, and §4.6 had already conceded the point in substance — it listed
"reimplement the Claude Code control protocol in Rust" as option 1 and even described the
mechanism correctly ("drives the `claude` binary over stdio with `--output-format stream-json
--input-format stream-json` plus a control channel carrying tool-permission requests"). My
contribution is to prove it and cut the estimate, not to discover it.

Untouched by this spike, and each independently sufficient to keep the answer at no-go:

- **§1.1 topology.** The daemon stays a detached process with a local WebSocket port and a
  supervision layer, whatever language it is in. Rust's advantage has already collapsed to
  Go's.
- **§2 permanent duplication.** ~2,500 LOC of TS (protocol, crypto, browser transport,
  normalizers) lives on in the webview forever, now beside a second Rust implementation.
- **§6/§8 test estimate.** 8,750 test LOC, 93 files; 61% of daemon test LOC is
  replay-reachable at best.
- **§9 total.** 6–16 months, 10,000–13,000 LOC of new Rust.

Those four figures are quoted from that spec, not re-verified here; this spike audited §4.6
only. On the arithmetic: revising the Claude driver from 8–16 weeks to 2–4 weeks removes
4–14 weeks (6–12 if you pair the endpoints). Against a 26–70 week total that is roughly
**6–54%** depending on which ends you pair — a range too wide to summarise honestly in a
single figure, and in particular not the "single-digit percent" it is tempting to write. The
defensible statement is narrower: **it changes one line item in a decision whose
other line items (topology, duplication, tests) this spike did not touch at all.**

### 6.4 What ran is a selected subset, not a coverage figure

Everything in §3 is one host, one session, one machine, one platform (Windows), and a scratch
directory. It is not all happy-path — denial, a 90-second hold and an interrupt are failure
and cancellation paths — but it is a subset I chose because it maps to CADRE's current usage,
and no coverage percentage can be computed from it — "the easy 80%" would be an invented
number, so it is not claimed.

CADRE's Claude path additionally runs approvals routed to a remote human over a relay with
roles and turn locks (Phase 3c/3d/3e), read-only mirroring and takeover of sessions CADRE did
not start, archive/fork restore, and multi-machine fan-out. The two protocol mechanisms I
expect to matter there are `control_cancel_request` (the CLI withdrawing an approval nobody
answered) and `pending_permission_requests` (redelivery when a host re-attaches to a live
session) — and they are exactly the two I did not exercise.

**Stated honestly: that CADRE *needs* those two is a hypothesis, not a finding.** I did not
find a code path in `packages/daemon` that re-attaches to a live `claude` process or cancels a
pending approval — today a daemon restart kills the child. The reasoning is that a multi-human
approval model with async fallback (Phase 3e) creates approvals nobody answers, and a Rust
driver would have to decide what the CLI does with those. Run 4 is encouraging — 90 s of
silence costs nothing — but 90 s is not a human who never comes back, and I have no
measurement past 90 s.

### 6.5 Node may ship anyway

`packages/adapter/package.json:25` still depends on `@openai/codex-sdk` (`^0.137.0`), which
has no Rust equivalent either. "No Node" requires retiring that driver first. The good news is
that it is not another port: `codex-app-server` is already the registered default for the
codex vendor (`packages/daemon/src/registry.ts:6`, `packages/daemon/src/manager.ts:1168`) and
is already a direct spawn, so the work is deleting an unused alternate driver, not replacing a
live one. The evaluation spec sizes that at *days* (§4.6 option 4), gated on confirming no
shipped flow selects `codex-sdk` explicitly — a confirmation I did not perform. Until it
lands, **every megabyte this port claims to save is contingent**, because Node ships for one
code path regardless of what language the daemon is written in.

### 6.6 The strongest single sentence against

**The spike replaces "impossible" with "a few weeks" on one line item — but the port was never
blocked on impossibility; it was blocked on a 6–16 month budget, permanent TS/Rust
duplication, and a topology win §1.1 already withdrew. And its headline saving, 94.4 MiB of
`node.exe`, is (a) contingent on separately retiring `codex-sdk`, and (b) dwarfed by the
229.8 MiB `claude.exe` that no amount of Rust removes and that a days-long TypeScript change
could.**

---

## 7. Recommendation

**Do not reopen the port on this evidence.** Do record the correction: §4.6's premise that the
Claude path "is not a CLI wrapper" is wrong — it is a wrapper around the `claude` CLI, the
control protocol is small and additive-drifting, and a Rust driver for *CADRE's current usage*
is a 2–4 week floor, not 8–16 weeks. That changes one line item in a decision driven by other
line items.

Three things worth doing now, none of them Rust, in priority order:

1. **Fix §6.2 — the bundled engine cannot spawn Claude at all today.** This is a shipping
   blocker for the bundled daemon, independent of everything else in this document, and it is
   the only item here that is a bug rather than an optimisation.
2. **Decide the `claude` binary strategy** — system-installed via
   `pathToClaudeCodeExecutable` plus discovery and version checks, or bundled at +229.8 MiB.
   §6.2 forces this decision anyway; making it deliberately is the largest install-size lever
   available, and it contains no Rust.
3. **Retire `codex-sdk`** (evaluation spec §4.6 option 4, sized at days), so that "no Node"
   stays reachable if the question ever returns.

---

## Appendix — reproducing

Scratch project (not in this repo, not committed):
`C:\Users\ADMIN\AppData\Local\Temp\cadre-rust-spike\` — `Cargo.toml`, `src/main.rs` (334
lines), and the nine run logs cited in §3. Modes:
`turn | approve | deny | interrupt | multiturn | resume`; env knobs `SPIKE_MODEL`,
`SPIKE_RESUME`, `SPIKE_SESSION_ID`, `SPIKE_APPROVAL_DELAY_MS`. The directory is disposable;
§2 is the part worth keeping.
