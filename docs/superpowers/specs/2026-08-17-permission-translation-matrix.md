# Permission translation matrix

**Date:** 2026-08-17
**Status:** prerequisite P0 of
[`2026-08-17-acp-alignment-and-adapter-strategy-design.md`](./2026-08-17-acp-alignment-and-adapter-strategy-design.md)
§3d / §6. Specs A and B both depend on it.
**Kind:** evidence, not design. Nothing here proposes an implementation; it records what
each vendor's schema actually accepts, what CADRE actually sends, and where the two
disagree.

## 0. Why this document exists, and what it is allowed to claim

§3d of the ACP design says the first draft of that document "conflated three distinct
things, which is the same error that produced the §1 defect". This document is the
antidote: one row per (vendor, request method) pair, populated from schemas that were
generated or fetched while writing it, with `file:line` citations for every claim about
CADRE's own code and an explicit **unverified** marker wherever the evidence stops.

The rule followed throughout: *a schema tells you what is accepted, not what happens.*
Where only the schema was consulted, the row says so.

### 0.1 Where the code actually lives on main as of 2026-08-17

**Read this before citing any path from an older spec.** The permission code moved in
`f9602fd`, and the design record has not caught up: the ACP design's §1, several older
specs and a dozen doc comments inside `crates/` still name paths that no longer exist. A
matrix that inherited those paths would propagate the error, so every path below was
verified against this worktree.

| Then (still cited in docs and comments) | Now on `origin/main` (`f9602fd`) |
|---|---|
| `packages/adapter/src/codex-app-server/adapter.ts` | **deleted.** No TypeScript Codex app-server driver exists. |
| `packages/adapter/src/claude/adapter.ts` | **deleted.** `packages/adapter/src/claude/` retains only `normalize.ts` (+ test). |
| `packages/adapter/src/types.ts` | still exists but is **11 lines** exporting only `NormalizedEvent`; the adapter interfaces moved to `packages/daemon/src/adapter/types.ts` (`sessionScopedApprovals` is at `:154`). |
| `packages/adapter/src/pty/approval-{gate,hook}.ts` | `packages/daemon/src/adapter/pty/approval-{gate,hook}.ts` (+ `session-approvals.ts`). |
| `packages/cli` | gone (already noted in the ACP design §9). |

What `packages/adapter/src/` contains now: `claude/normalize.ts`, `codex-tail/`,
`mirror/`, `normalize.ts`, `types.ts` — "the pure normalizers the client's in-page archive
reader needs" (`packages/daemon/src/adapter/index.ts:1-13`).

What survives in TypeScript under `packages/daemon/src/adapter/`, and therefore what a
change here has to touch:

| Path | Contents | Relevant to permissions? |
|---|---|---|
| `codex-app-server/` | `executable.ts` + test **only** | no — path resolution, no driver |
| `claude/` | `executable.ts` + test **only** | no — path resolution, no driver |
| `codex-sdk/` | `executable.ts` + test **only** | no |
| `pty/` | full driver: `adapter.ts`, `approval-gate.ts`, `approval-hook.ts`, `session-approvals.ts`, `shell.ts`, `node-pty.ts`, `conpty-noise.ts` | **yes** — see §3.2 |
| `claude-tail/`, `mirror/` | read-only transcript mirrors | no (they refuse to answer permissions) |
| `types.ts` | the `AgentSession` interface | **yes** — §1.2 |

**Net effect on this document.** Codex permission replies have **exactly one live
implementation**, in Rust: `crates/cadre-adapter/src/codex_app_server/adapter.rs`. Verified
— a repo-wide grep for the `starts_with("item/")` discriminator returns exactly one hit, in
that file. Claude has **two** live implementations: the Rust SDK path
(`crates/cadre-claude-sdk` + `crates/cadre-adapter/src/claude/adapter.rs`) and the PTY hook
path, which exists in **both** trees (`packages/daemon/src/adapter/pty/` and
`crates/cadre-adapter/src/pty/`) because the TypeScript `SessionManager` and the GUI E2E
suites still stand it up.

**Doc comments inside `crates/` that cite dead TypeScript paths**, recorded so a reader of
those files is not misled — none of them affect the findings here, but several are quoted
in §3: `crates/cadre-claude-sdk/src/permission.rs:29`, `wire.rs:382`, `wire.rs:400`,
`wire.rs:451`, `wire.rs:558`, `crates/cadre-daemon/src/adapter.rs:1`,
`crates/cadre-protocol/src/binding.rs:341`, plus `crates/cadre-adapter/src/lib.rs:20` and
`testing/mod.rs:1`. `crates/cadre-adapter/src/codex_app_server/adapter.rs:203` and
`:250-255` also reason about "the TypeScript" as a live counterpart that no longer exists.

Two paths the brief flagged for verification, checked: `packages/protocol/src/events.ts`
**is** valid and is cited throughout §1.1; `packages/adapter/src/types.ts` **is not** the
right citation for `sessionScopedApprovals` and is replaced above.

### 0.2 Evidence provenance — reproduce before trusting

| Artifact | How it was obtained | Identity |
|---|---|---|
| Codex app-server schemas | `codex.exe app-server generate-json-schema --out <dir>` | `codex-cli 0.147.0` (`C:\Users\ADMIN\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`) |
| ACP v1 schema | `gh api repos/agentclientprotocol/agent-client-protocol/contents/schema/v1/schema.json` | blob `a01db8187e2684a5583b36dbdf938362a4ed10e5`; repo HEAD `7b160aeda86d123f37f7a9d201e642cd7ee12ef5` (2026-08-17) |
| CADRE code | this worktree | `f9602fd` (`origin/main`, "reduce packages/adapter to the normalizers a browser runs") |

Two mechanical traps, recorded because they cost time: the generator writes some files as
UTF-8 with characters Windows' default codec cannot decode, so Python must open them with
`encoding="utf-8"`; and `--out` needs a native Windows path (`cygpath -w`), because a
git-bash `/tmp` is not resolvable by the binary.

`generate-json-schema` emits, at the top level, one file per request/response payload plus
`ServerRequest.json`, `ClientRequest.json`, `ServerNotification.json`,
`ClientNotification.json` and two combined bundles
(`codex_app_server_protocol.schemas.json`, `…v2.schemas.json`).

### 0.3 Correction to the ACP design's §1

§1 of the ACP design cites the defect at two sites. **Only one of them still exists.**

- `crates/cadre-adapter/src/codex_app_server/adapter.rs` — live. The reply is built at
  **lines 256-266** and sent at **line 267** (§1 cites 256; the `client.respond` call is
  267).
- `packages/adapter/src/codex-app-server/adapter.ts` — **gone.** Deleted in `f9602fd`
  (verified: `git log --diff-filter=D -- packages/adapter/src/codex-app-server/adapter.ts`
  returns exactly that commit). `packages/daemon/src/adapter/index.ts:1-13` records why:
  "the three SDK drivers — `ClaudeAdapter`, `CodexSdkAdapter`, `CodexAppServerAdapter` —
  were deleted outright" because the Rust daemon drives every vendor now. See §0.1 for
  what remains at each path.

So Spec A's Codex fix is a **Rust-only** change. There is no TypeScript twin to keep in
step. (The TypeScript PTY and Claude-tail paths do survive and are covered below.)

### 0.4 How the method → response-schema pairing was established

`ServerRequest.json` is authoritative for **method → params**: each `oneOf` branch carries
a `method` enum and a `params` `$ref`. It carries **no** response `$ref` — grepping
`"#/definitions/…Response"` in that file returns nothing, and there is no `x-response`
extension.

Method → *response* is therefore established by two weaker signals, stated so a reader can
judge them:

1. **Naming.** `Item/commandExecution/requestApprovalRequest` (the branch title) ↔
   `CommandExecutionRequestApprovalResponse`; `Item/permissions/requestApprovalRequest` ↔
   `PermissionsRequestApprovalResponse`. Every server request has exactly one
   correspondingly named `…Response`.
2. **Type coherence.** `PermissionsRequestApprovalParams.permissions` is a
   `RequestPermissionProfile` and `PermissionsRequestApprovalResponse.permissions` is a
   `GrantedPermissionProfile`; the two are structurally identical
   (`{fileSystem?, network?}`), which is what a request/echo pair looks like and not what
   an accidental name collision looks like.

One pair has **live** confirmation rather than inference: `DESIGN.md:392` records a
2026-06-12 live validation against `codex-cli 0.133` in which
`item/commandExecution/requestApproval` rejected `{"decision":"approved"}` with `unknown
variant`, "expects `accept`/`acceptForSession`/`decline`/`cancel`" — exactly
`CommandExecutionApprovalDecision`.

The `item/permissions` pairing is **not live-verified.** Neither is whether that method
fires at all under the `approvalPolicy: "on-request"` CADRE sets
(`crates/cadre-adapter/src/codex_app_server/adapter.rs:163`).

---

## 1. CADRE's own vocabulary — everything a translation has to start from

### 1.1 The wire

| Element | Definition | Shape |
|---|---|---|
| `permission_request` event | `packages/protocol/src/events.ts:21` (kind), `:71-73` (payload) | **untyped.** `SessionEvent.event` is `{kind: EventKind, data: z.unknown()}`. There is no `PermissionRequestData` Zod schema anywhere in `packages/protocol/src/` (verified by grep). |
| `permission.decision` command | `packages/protocol/src/commands.ts:124-131` | `{sessionId, requestId, userId, decision: "allow"｜"deny", scope: "once"｜"session"}` |
| `approval_resolved` event | `packages/protocol/src/events.ts:389-396` | `{requestId, userId, name, decision: "allow"｜"deny", scope: "once"｜"session"}` |
| `permission_withdrawn` event | `packages/protocol/src/events.ts:445-450`, cause enum `:423` | `{requestId, cause: "expired"｜"session_ended"｜"rebound", reason}`. Carries **no** identity and no decision, by design. |

**So CADRE's entire decision vocabulary is two booleans: `allow｜deny` × `once｜session`.**
That is the whole of what a client can send and the whole of what the archive records.

The *de facto* `permission_request` payload, identical across all three live adapters, is
`{requestId, tool, input}`:

- Codex: `crates/cadre-adapter/src/codex_app_server/adapter.rs:117-120` — `tool` is the
  **JSON-RPC method name**, `input` is the whole `params` object.
- Claude SDK: `crates/cadre-adapter/src/claude/adapter.rs:152-159` — `tool` is
  `tool_name`, `input` is the model's tool input.
- PTY: `packages/daemon/src/adapter/pty/session-approvals.ts:143` (Rust twin:
  `crates/cadre-adapter/src/pty/approval_gate.rs`).

There is **no `options` array** and no per-request statement of which decisions are
available. That single absence is what makes ACP's model (§4) hard to adopt and what makes
`item/permissions` (§2.3) unanswerable without a code change.

### 1.2 The adapter boundary

| Element | Definition |
|---|---|
| `AgentSession::respond_permission(request_id, allow: bool, scope, by)` | `crates/cadre-adapter/src/types.rs:255-261`; TS twin `packages/daemon/src/adapter/types.ts:125-130` |
| `ApprovalScope { Once, Session }` | `crates/cadre-adapter/src/types.rs:216-219` |
| `session_scoped_approvals()` → default `false` | `crates/cadre-adapter/src/types.rs:281-283`; TS `sessionScopedApprovals?: boolean` at `packages/daemon/src/adapter/types.ts:154` |
| `ApprovalDecider {user_id, name}` | `crates/cadre-adapter/src/types.rs:207-211`. Untrusted display text; only the PTY adapter can put it anywhere the vendor sees. |

`scope: "session"` is **refused, not downgraded**, when the session cannot honour it:
`crates/cadre-daemon/src/ops.rs:1313-1317` and `packages/daemon/src/manager.ts:3019`,
reading `session.can_scope_approvals()` (`crates/cadre-daemon/src/session.rs:164`,
`packages/daemon/src/session.ts:129`). Only the Codex adapter claims the capability
(`crates/cadre-adapter/src/codex_app_server/adapter.rs:229-231`).

---

## 2. Codex (`codex app-server`, 0.147.0)

`ServerRequest.json` defines **ten** server→client requests. CADRE's
`APPROVAL_METHODS` (`crates/cadre-adapter/src/codex_app_server/protocol.rs:56-62`) names
five of them. The other five, and what happens to them, are in §2.6.

### 2.1 `item/commandExecution/requestApproval`

**Params** — `CommandExecutionRequestApprovalParams`.
Required: `itemId`, `startedAtMs`, `threadId`, `turnId`.
Optional: `approvalId`, `command`, `commandActions`, `cwd`, `environmentId`,
`networkApprovalContext`, `proposedExecpolicyAmendment`,
`proposedNetworkPolicyAmendments`, `reason`.

**Response** — `CommandExecutionRequestApprovalResponse`: `{"properties":{"decision":
{"$ref":"#/definitions/CommandExecutionApprovalDecision"}},"required":["decision"]}`.

**Accepted decision values** (verbatim from `CommandExecutionApprovalDecision`, six
variants — two of them *objects*, not strings):

| Value | Schema form | Description (verbatim) |
|---|---|---|
| `"accept"` | string | "User approved the command." |
| `"acceptForSession"` | string | "User approved the command and future prompts in the same session-scoped approval cache should run without prompting." |
| `{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":[…]}}` | object, `execpolicy_amendment` required | "User approved the command, and wants to apply the proposed execpolicy amendment so future matching commands can run without prompting." |
| `{"applyNetworkPolicyAmendment":{"network_policy_amendment":{host, action:"allow"｜"deny"}}}` | object, required | "User chose a persistent network policy rule (allow/deny) for this host." |
| `"decline"` | string | "User denied the command. The agent will continue the turn." |
| `"cancel"` | string | "User denied the command. The turn will also be immediately interrupted." |

**CADRE mapping** (`adapter.rs:256-267`): `(allow, Session)`→`acceptForSession`;
`(allow, Once)`→`accept`; `(false, _)`→`decline`. All three are valid values.

**Lossy / unrepresentable:**

- `cancel` — deny *and* interrupt the turn. CADRE has one `deny`, so a user who means
  "stop, now" gets `decline` and the agent keeps working. Spec A owns this as a
  provider-local response value (design §6).
- Both amendment objects are unreachable. `proposedExecpolicyAmendment` and
  `proposedNetworkPolicyAmendments` arrive in the params, are forwarded inside `input`,
  and can never be acted on: CADRE's decision carries no payload.
- `acceptForSession` is the vendor's "same session-scoped approval cache", which is not
  the same statement as CADRE's `scope: "session"` (see §5.2).

### 2.2 `item/fileChange/requestApproval`

**Params** — `FileChangeRequestApprovalParams`.
Required: `itemId`, `startedAtMs`, `threadId`, `turnId`.
Optional: `reason`, `grantRoot` — the latter marked `[UNSTABLE]` and described as "the
agent is asking the user to allow writes under this root for the remainder of the session
(unclear if this is honored today)".

**Response** — `FileChangeRequestApprovalResponse`, `{"decision": FileChangeApprovalDecision}`,
`decision` required.

**Accepted decision values** — four, all bare strings: `"accept"`, `"acceptForSession"`
("future changes to the same files should run without prompting"), `"decline"`
("the agent will continue the turn"), `"cancel"` ("the turn will also be immediately
interrupted").

**CADRE mapping** — the same three-way map as §2.1. All valid.

**Lossy:** `cancel`; and `grantRoot` is a request CADRE renders as opaque `input` and
answers with a plain `accept`, so the *scope* of what was granted is invisible to the
approver.

### 2.3 `item/permissions/requestApproval` — **the defect**

**Params** — `PermissionsRequestApprovalParams`.
Required: `cwd`, `itemId`, `permissions`, `startedAtMs`, `threadId`, `turnId`.
Optional: `environmentId`, `reason`.
`permissions` is a `RequestPermissionProfile` = `{fileSystem?: AdditionalFileSystemPermissions|null,
network?: AdditionalNetworkPermissions|null}` with `additionalProperties: false`.
`AdditionalFileSystemPermissions` = `{entries?: FileSystemSandboxEntry[]|null,
globScanMaxDepth?: uint|null, read?: string[]|null, write?: string[]|null}`, where
`FileSystemSandboxEntry` = `{access: "read"|"write"|"deny", path: FileSystemPath}` and
`FileSystemPath` is a tagged union of `path` / `glob_pattern` / `special`.
`AdditionalNetworkPermissions` = `{enabled?: boolean|null}`.

**Response** — `PermissionsRequestApprovalResponse`, verbatim:

```json
{
  "properties": {
    "permissions": { "$ref": "#/definitions/GrantedPermissionProfile" },
    "scope": { "allOf": [{ "$ref": "#/definitions/PermissionGrantScope" }], "default": "turn" },
    "strictAutoReview": {
      "description": "Review every subsequent command in this turn before normal sandboxed execution.",
      "type": ["boolean", "null"]
    }
  },
  "required": ["permissions"],
  "title": "PermissionsRequestApprovalResponse",
  "type": "object"
}
```

with `PermissionGrantScope` = `{"enum": ["turn", "session"], "type": "string"}` and
`GrantedPermissionProfile` structurally identical to `RequestPermissionProfile`.

**Accepted decision values: none. There is no `decision` field.** The response is a
*permission grant*, not a verdict.

**What CADRE sends:** `{"decision": "accept"}` / `{"acceptForSession"}` / `{"decline"}` —
because `adapter.rs:256` branches on `method.starts_with("item/")` and this method starts
with `item/`. Two independent things are wrong with that reply:

1. `permissions` is **required and absent**. In `schemars` output a field is listed in
   `required` exactly when the Rust field is neither `Option` nor `#[serde(default)]`
   (visible in this same schema: `scope` has `default` and `strictAutoReview` is
   `["boolean","null"]`, and neither is in `required`). A `serde` struct field that is
   neither errors on a missing key. So the reply is a **deserialization failure**, not a
   tolerated extra. *This is an inference from `schemars` semantics, not a live
   observation — see §7.*
2. `decision` is a field this response has never defined. The schema does not set
   `additionalProperties: false`, so JSON Schema alone would ignore it; whether Codex's
   own deserializer does is unverified and moot given (1).

**How CADRE's vocabulary maps — and where it stops.**

| CADRE | Codex reply | Verdict |
|---|---|---|
| `allow` + `once` | `{"permissions": <echo of params.permissions>, "scope": "turn"}` | constructible **only if the adapter retained `params`** |
| `allow` + `session` | `{"permissions": <echo of params.permissions>, "scope": "session"}` | same, plus §5.2's scope caveat |
| `deny` | **no representation exists** | see below |

The **allow** case is constructible today only in principle. `params` is available at the
moment the request arrives — `adapter.rs:119` forwards it whole as the event's `input` —
but the adapter's pending map stores `(id, method)` and nothing else
(`adapter.rs:93`, `:116`, and the field comment at `:138-140`). By the time
`respond_permission` runs, `params.permissions` has been dropped. **The fix is not a new
decision string; it is retaining the request params.**

The **deny** case is a genuine hole, and this is the P0 finding the design asked for.
Stated precisely, because the loose version ("denial is impossible") claims more than the
schema supports:

> `PermissionsRequestApprovalResponse` has **no explicit negative variant**. A denial can
> therefore only be *implied*, by granting nothing — `{"permissions": {}}`, valid because
> every field of `GrantedPermissionProfile` is optional. So the response cannot encode, as
> distinct outcomes, "the user refused", a rejection reason, or deny-and-interrupt. That is
> strictly less than `decline` says on the other two methods ("User denied … the agent will
> continue the turn"), and it is not `cancel` at all.
>
> Whether Codex *reads* an empty grant as a refusal is unverified. It may be exactly the
> protocol's intended way to refuse an escalation; it may also be read as a successful grant
> of nothing, after which the command runs sandboxed and fails for an unrelated-looking
> reason. Until that is measured, CADRE cannot claim to be able to deny this method.

Three candidate denials, with what is known about each:

| Candidate | Status |
|---|---|
| `{"permissions": {}}` | Schema-valid. Whether Codex reports it to the model as a refusal, or lets the command proceed unsandboxed-request-denied, or treats it as a successful grant of nothing, is **unverified**. |
| `{"permissions": {"fileSystem": {"entries": [{"access": "deny", "path": …}]}}}` | Schema-valid — `FileSystemAccessMode` includes `"deny"`. But it requires naming paths, and CADRE's `deny` names nothing. Also unverified. |
| A JSON-RPC error response instead of a result | Structurally available (`JSONRPCError` is in the schema). Whether the app-server treats an error reply to a server request as a refusal or as a client fault is **unverified**, and `crates/cadre-adapter/src/codex_app_server/client.rs` has no error-reply path today. |

**What would have to change** for CADRE to answer this method honestly, stated as the
design asked:

1. **Retain the request params** beside the JSON-RPC id, not just the method
   (`adapter.rs:93`, `:116`).
2. **Decide, by live experiment, what a refusal is** — the three candidates above are
   guesses until one is measured. This is the item Spec A cannot skip; §1 of the ACP
   design already says the defect is a static finding that must be reproduced.
3. Either **map `deny` onto whichever candidate wins**, or **refuse the decision** the way
   the daemon already refuses an unhonourable `scope: "session"`
   (`crates/cadre-daemon/src/ops.rs:1313`) — the precedent for "say so instead of sending
   something that means something else" already exists in this codebase.
4. Optionally **narrow the grant.** CADRE's `allow` is all-or-nothing; the schema supports
   granting a subset of what was asked for. Nothing in CADRE's vocabulary can express a
   subset, so an echo of the full request is the only faithful `allow`. Say that out loud
   rather than letting it look like a considered grant.

### 2.4 `execCommandApproval` (legacy) — **a second live defect**

**Params** — `ExecCommandApprovalParams`. Required: `callId`, `command`, `conversationId`,
`cwd`, `parsedCmd`. Optional: `approvalId`, `reason`.

**Response** — `ExecCommandApprovalResponse`, `{"decision": ReviewDecision}`, `decision`
required.

**Accepted values** — `ReviewDecision`, described as "User's decision in response to an
ExecApprovalRequest", **seven** variants:

| Value | Form | Description (verbatim) |
|---|---|---|
| `"approved"` | string | "User has approved this command and the agent should execute it." |
| `{"approved_execpolicy_amendment":{"proposed_execpolicy_amendment":[…]}}` | object | "…wants to apply the proposed execpolicy amendment…" |
| `"approved_for_session"` | string | "…wants future prompts in the same session-scoped approval cache to be automatically approved for the remainder of the session." |
| `{"network_policy_amendment":{"network_policy_amendment":{host, action}}}` | object | "User chose to persist a network policy rule…" |
| **`{"denied":{"rejection":"<string>"}}`** | **object, `rejection` required** | "User has denied this command and the agent should not execute it, but it should continue the session and try something else." |
| `"timed_out"` | string | "Automatic approval review timed out before reaching a decision." |
| `"abort"` | string | "User has denied this command and the agent should not do anything until the user's next command." |

**What CADRE sends** (`adapter.rs:262-266`): `"approved"` when allowing, **`"denied"`**
when denying.

> **`{"decision": "denied"}` is not a valid `ReviewDecision` in 0.147.** The `denied`
> variant is an externally-tagged object with a **required** `rejection` string. A bare
> string `"denied"` is not any of the seven variants, so the deserialization fails exactly
> the way `{"decision":"approved"}` failed against the `item/*` methods in the 2026-06-12
> live test (`DESIGN.md:392`).

This is a defect **beyond** the known `item/permissions` case, and it is the same class:
a decision vocabulary that drifted under a version pin recorded in a comment
(`crates/cadre-adapter/src/codex_app_server/mod.rs:12` still says "against `codex-cli
0.133`"). The correct denial is `{"decision":{"denied":{"rejection":"<why>"}}}`, and CADRE
already composes exactly such a string on the Claude path
(`crates/cadre-adapter/src/claude/adapter.rs:254-257`) and the PTY path
(`packages/daemon/src/adapter/pty/session-approvals.ts:272-275`), so the material for
`rejection` exists.

**Third defect on the same three lines: `scope` is silently dropped on the legacy
dialect.** `adapter.rs:262-266` is `else if allow { "approved" } else { "denied" }` —
`scope` is not consulted. But the session advertises
`session_scoped_approvals() == true` unconditionally (`adapter.rs:229-231`), so the daemon
lets a `scope: "session"` decision through
(`crates/cadre-daemon/src/ops.rs:1313-1317` passes it), the adapter sends plain
`"approved"`, and `approval_resolved` records `scope: "session"` for a standing rule that
was never applied. The last step is verified in both trees, not assumed: the daemon copies
the command's `scope` verbatim onto the event —
`packages/daemon/src/manager.ts:3084` (`session.emitApprovalResolved({… scope: p.scope})`)
and `crates/cadre-daemon/src/state.rs:1199-1212` (`ApprovalResolvedData { … scope: match
scope { Once => Once, Session => Session } }`) — into a field the schema types as
`z.enum(["once","session"])` (`packages/protocol/src/events.ts:389-396`).

That is precisely the audit-trail lie the `can_scope_approvals()` fence exists to prevent
(`crates/cadre-adapter/src/types.rs:266-283`); `packages/daemon/src/manager.ts:2998-3001`
describes this exact failure for the *other* adapters. The honest value is
`"approved_for_session"`.

**So the capability is per request method, not per session.** ("Per dialect" is the same
thing in practice — all three `item/*` methods accept `acceptForSession` and both legacy
methods accept `approved_for_session` — but the two dialects **coexist inside one
session**, so a per-session boolean cannot be right whichever way it is set. This is the
same shape as the ACP conclusion in §4.3: `session_scoped_approvals` has to become a
property of the pending request, not of the session.)

### 2.5 `applyPatchApproval` (legacy)

**Params** — `ApplyPatchApprovalParams`. Required: `callId`, `conversationId`,
`fileChanges` (a map of path → `FileChange`). Optional: `grantRoot`, `reason`.

**Response** — `ApplyPatchApprovalResponse`, `{"decision": ReviewDecision}`, byte-identical
`ReviewDecision` to §2.4.

**CADRE mapping and defects: identical to §2.4** — `"approved"` valid, `"denied"` invalid,
`scope` dropped.

### 2.6 The five server requests CADRE does not answer

| Method | Response schema | What CADRE does |
|---|---|---|
| `item/tool/requestUserInput` | `ToolRequestUserInputResponse` — `{answers: {<questionId>: {answers: string[]}}}`, `answers` required. Marked EXPERIMENTAL. | Unanswered (`adapter.rs:106-111`). |
| `mcpServer/elicitation/request` | `McpServerElicitationRequestResponse` — `{action: "accept"｜"decline"｜"cancel"}` required, `content` nullable, `_meta` optional. | Unanswered. |
| `item/tool/call` | `DynamicToolCallResponse` | Unanswered. |
| `account/chatgptAuthTokens/refresh` | `ChatgptAuthTokensRefreshResponse` | Unanswered. |
| `attestation/generate` | `AttestationGenerateResponse` | Unanswered. |

Left unanswered **deliberately** — the comment at `adapter.rs:107-110` argues the vendor's
own timeout is the honest outcome for a question CADRE cannot route. Recorded here because
two of the five are user-facing prompts, `mcpServer/elicitation/request` maps almost
exactly onto ACP v1 `elicitation/*` (the ACP design's last open question, §10), and
`McpServerElicitationAction` is the one place a Codex response uses ACP-shaped
`accept｜decline｜cancel` wording for something that is *not* a tool approval.

---

## 3. Claude

Two entirely different mechanisms, with different vocabularies. Neither is JSON-RPC.

### 3.1 SDK `can_use_tool` (`crates/cadre-claude-sdk`, `crates/cadre-adapter/src/claude`)

**Request** — a `control_request` frame, `subtype: "can_use_tool"`, modelled as
`CanUseToolRequest` (`crates/cadre-claude-sdk/src/wire.rs:383-417`).
Required: `tool_name`, `input`, `tool_use_id`. Optional and all present in practice:
`display_name`, `description`, `title`, `permission_suggestions`, `decision_reason`,
`decision_reason_type`, `agent_id`, `requires_user_interaction`, plus a flattened `extra`.

**Two ids, not interchangeable** (`crates/cadre-claude-sdk/src/permission.rs:11-42`): the
control-frame `request_id` is what the answer must echo — "the CLI matches responses on it
and ignores the body's `toolUseID` entirely (verified — a response sent 70 s late with
*no* `toolUseID` at all was accepted and the tool ran)" — while `tool_use_id` is the id a
UI has. CADRE keys `permission_request.requestId` on `tool_use_id`
(`crates/cadre-adapter/src/claude/adapter.rs:146-158`) and resolves back to the frame id
at `:244-247`.

**Response** — `PermissionResult` (`crates/cadre-claude-sdk/src/permission.rs:62-83`),
serialized `#[serde(tag = "behavior", rename_all = "lowercase")]`, i.e. `{"behavior":
"allow"｜"deny", …}`:

| Variant | Fields | Notes |
|---|---|---|
| `allow` | `updatedInput?`, `updatedPermissions?` | Both skipped when `None`. |
| `deny` | `message` **required**, `interrupt?` | `message` is "shown to the model as the reason the tool did not run, so it is prompt content"; `interrupt` is "Also abort the turn rather than letting the model try something else." |

**CADRE mapping** (`crates/cadre-adapter/src/claude/adapter.rs:248-259`):
`allow` → `PermissionResult::allow()` (both optional fields omitted);
`deny` → `PermissionResult::deny("<decider> denied this tool call in CADRE")`, `interrupt`
left `None`. `scope` is **ignored** — the parameter is bound as `_scope` at `:237` — and
`session_scoped_approvals()` returns `false` at `:263-267`, so the daemon refuses a
`session` decision before it reaches here.

**Lossy / unrepresentable:**

- **`interrupt: true` is unreachable.** It is the exact analogue of Codex `cancel`, it is
  modelled in the SDK crate, and no CADRE decision can request it.
- **`updatedInput` is unreachable.** "Allow, but with this changed" has no CADRE vocabulary.
- **`updatedPermissions` is unreachable — and this is where an existing CADRE comment
  overstates the vendor's limitation.** `crates/cadre-adapter/src/claude/adapter.rs:264`
  says "`can_use_tool` has no persistent-allow reply". Two other files in the same
  workspace say otherwise: `crates/cadre-claude-sdk/src/permission.rs:58-61` calls
  `updated_input` and `updated_permissions` "the vendor's only mechanism for 'allow, but
  with this changed' and 'allow, and stop asking'", and
  `crates/cadre-claude-sdk/src/wire.rs:397-403` records a **measured** value of the
  request's `permission_suggestions` — `{"type":"setMode","mode":"acceptEdits",
  "destination":"session"}`, "observed on every recorded `Write` ask". A reply mechanism
  exists and the CLI even proposes what to put in it. The `sessionScopedApprovals: false`
  decision is therefore a **conservative choice not to apply a vendor-proposed mode
  change**, which is defensible, and not an absence of capability, which is what the
  comment asserts. `packages/daemon/src/adapter/types.ts:140-141` states it correctly
  ("'allow for this session' lives on `PermissionRequest`'s `updatedPermissions`, an event
  disqualified for the reasons in `pty/approval-hook.ts`") — but that sentence is about
  the *hook* event, and it is being used to justify the *SDK* path too. The two are
  different mechanisms. Spec B should either apply `permission_suggestions` and flip the
  capability, or restate the reason as a policy choice.
- **`requires_user_interaction` is dropped.** `wire.rs:410-414`: "Set when the ask cannot
  be answered with a one-tap allow/deny because the tool's own card *is* the interaction
  surface. A remote approver must be told, not silently offered a button that means
  something else." The adapter's `permission_request` payload
  (`crates/cadre-adapter/src/claude/adapter.rs:154-158`) carries only
  `{requestId, tool, input}`, so the flag never reaches a client. The SDK models it; the
  adapter loses it. **This is a fourth defect** — smaller than §2.4, and of the same kind:
  a vendor distinction flattened at the adapter boundary.

### 3.2 PTY `PreToolUse` hook

Live in **both** trees: `packages/daemon/src/adapter/pty/{approval-gate,approval-hook,session-approvals}.ts`
and `crates/cadre-adapter/src/pty/{approval_gate,approval_hook}.rs`. Gated out of
`VENDOR_MODES` for Preview by the ACP design's D9, but not deleted.

**Request** — the CLI's `PreToolUse` hook payload, delivered on the shim's stdin and
forwarded verbatim to the daemon (`approval-hook.ts:200-223`).

**Response** — the hook's stdout JSON (`approval-gate.ts:358-373`; Rust twin
`crates/cadre-adapter/src/pty/approval_gate.rs:658-659`):

```
{ hookSpecificOutput: { hookEventName: "PreToolUse",
                        permissionDecision: "allow" | "deny",
                        permissionDecisionReason?: string } }
```

**Accepted values** — `"allow"` and `"deny"` only; the shim validates exactly that and
blocks otherwise (`approval-hook.ts:236-241`: "the reply carried no decision"). The
measured full output schema is `permissionDecision`, `permissionDecisionReason`,
`updatedInput`, `additionalContext` and "nothing that persists anything"
(`packages/daemon/src/adapter/pty/session-approvals.ts:156-164`;
`crates/cadre-adapter/src/types.rs:271-274`).

**CADRE mapping** — `allow`/`deny` map 1:1. **`scope` never reaches this layer**:
`respond(requestId, decision, by?)` has no `scope` parameter at all
(`session-approvals.ts:166`), which the file calls "now enforced rather than assumed".
`ApprovalDecider` *is* used here — `permissionDecisionReason` is shown in the TUI and handed
to the model, so a denial can name who refused it
(`crates/cadre-adapter/src/types.rs:200-206`).

**Lossy / unrepresentable:** `scope: session` (structurally); `updatedInput`;
`additionalContext`. And two non-decision outcomes that have no vendor decision value at
all, so CADRE expresses them out-of-band:

- **Deadline** → the gate answers `deny` at 600 s and emits `permission_withdrawn` with
  `cause: "expired"` plus an `error` event (`session-approvals.ts:116-138`). The CLI is
  told **no**; the request is refused, not forgotten
  (`packages/protocol/src/events.ts:427-431`).
- **Fail-closed** → exit code 2 from a `command` hook is "the one fail-closed primitive"
  (`approval-hook.ts:141-143`, `:26-28`); anything else — including exit 1 from an
  uncaught throw — hands the decision back to the CLI, which under `bypassPermissions`
  runs the tool. There is no vendor *value* for "the gate was unreachable"; there is only
  an exit code.

---

## 4. ACP v1 (`schema/v1/schema.json`, blob `a01db81…`)

### 4.1 The five definitions, verbatim where it matters

**`PermissionOptionId`** — `{"description": "Unique identifier for a permission option.",
"type": "string"}`. An opaque string. No enumerated values.

**`PermissionOptionKind`** — a `oneOf` of four `const` strings, described as "The type of
permission option being presented to the user. Helps clients choose appropriate icons and
UI treatment": `allow_once` ("Allow this operation only this time"), `allow_always`
("Allow this operation and remember the choice"), `reject_once`, `reject_always`.

**`PermissionOption`** — `{optionId, name, kind, _meta?}`, required `["optionId", "name",
"kind"]`. `kind`'s own description is "**Hint** about the nature of this permission
option."

**`RequestPermissionRequest`** — `x-method: "session/request_permission"`, `x-side:
"client"`. `{sessionId, toolCall: ToolCallUpdate, options: PermissionOption[], _meta?}`,
required `["sessionId", "toolCall", "options"]`.

**`RequestPermissionResponse`** — `{outcome: RequestPermissionOutcome, _meta?}`, required
`["outcome"]`.

**`RequestPermissionOutcome`** — a `oneOf` with `discriminator.propertyName: "outcome"`:

- `{"outcome": "cancelled"}` — "The prompt turn was cancelled before the user responded.
  When a client sends a `session/cancel` notification to cancel an ongoing prompt turn, it
  MUST respond to all pending `session/request_permission` requests with this `Cancelled`
  outcome."
- `{"outcome": "selected", "optionId": …}` (via `SelectedPermissionOutcome`, required
  `["optionId"]`, plus optional `_meta`) — "The user selected one of the provided options."

### 4.2 The three things §3d warns against conflating

1. **A response selects an `optionId`. It never sends a `kind`.** `kind` appears only in
   the *request*'s `options[]`, and only as a display hint. A client that reasons in terms
   of "send `allow_always`" has already mis-modelled the protocol.
2. **`cancelled` is an outcome, not an option kind, and it is not a denial.** It reports a
   cancellation; it is not a decision anyone made. The schema states one direction only —
   *after* the client sends `session/cancel` (`CancelNotification`, `x-method:
   "session/cancel"`, `x-side: "agent"`, required `["sessionId"]`) it **MUST** answer every
   pending permission request with `cancelled`. It does **not** say that is the only route
   to a `cancelled` outcome, so a client must not infer "we cancelled" from receiving one.
   Either way it is **not** the analogue of Codex `cancel` or Claude `interrupt: true`,
   both of which mean "deny *and* cause an interrupt": in the ACP flow the interrupt is a
   separate prior act and the outcome merely reports that a pending question died with it.
3. **The option set is the agent's to define.** An ACP agent may offer one option, or four,
   or names CADRE has never seen. A client cannot decide something the agent did not offer.

### 4.3 Mapping CADRE onto ACP, in both directions

**CADRE as ACP *client* (Spec C's direction).** Neither `allow｜deny` nor `once｜session`
can be sent directly; both must be resolved against `options[]` at request time:

| CADRE | ACP reply | Feasibility |
|---|---|---|
| `allow` + `once` | `{"outcome":"selected","optionId": <id of the option whose kind is `allow_once`>}` | works **iff** such an option was offered |
| `allow` + `session` | `optionId` of an `allow_always` option | works **iff** offered; otherwise the daemon's existing `can_scope_approvals()` refusal (`crates/cadre-daemon/src/ops.rs:1313`) is the right answer, made **per request** rather than per session |
| `deny` | `optionId` of a `reject_once` option | works iff offered |
| (nothing) | `{"outcome":"cancelled"}` | reachable only after CADRE itself sent `session/cancel`; it is not a decision a human makes |

Consequences that follow from the schema and must be designed for, not discovered:

- **`session_scoped_approvals()` becomes per-request, not per-session.** The capability
  depends on whether *this* request offered an `allow_always` option. The current boolean
  (`crates/cadre-adapter/src/types.rs:281`) cannot express that, and §2.4 already shows
  what a per-session boolean costs when the truth is finer-grained.
- **CADRE's `permission_request` payload must gain `options`.** It is `{requestId, tool,
  input}` in all three adapters today (§1.1). Without the option list a client cannot
  render, and cannot select, an `optionId`. This is a **wire change** (`event.data` is
  `z.unknown()` today, so it is additive, but every renderer is affected).
- **Multiple options of the same kind are legal.** `kind` is a hint, and nothing in the
  schema forbids two `allow_once` options with different `name`s. A translator that picks
  "the first option whose kind is X" is guessing; that guess must be written down as a
  documented policy with a defined fallback when no option of the needed kind exists.
- **`PermissionOptionKind` carries no `x-deserialize-default-on-error`** (verified: the
  marker appears 242 times in the schema, and not on this definition), so an unknown
  `kind` value is a hard decode failure in a strict decoder. §3c of the ACP design's
  "preserve any unknown string" rule needs to apply here explicitly.

**CADRE as ACP *agent* (the design's out-of-scope §10 question, recorded because it
constrains D7's projection).** Projecting outward, CADRE would have to *synthesize* an
`options[]` array from a vendor request that has none — and the synthesis is different per
vendor: four options for `item/commandExecution` (accept / acceptForSession / decline /
cancel), two for `can_use_tool` under current policy, two for the PTY hook. So the option
set is a *per-vendor* fact, which is a further reason CADRE's own event needs an `options`
field rather than a hardcoded pair of buttons.

### 4.4 Does `optionId` carry the scope distinction, or does scope need `_meta`?

**The response can carry it without `_meta`, but `optionId` is not what carries it.**
`PermissionOptionId` is an opaque string (§4.1) and encodes nothing. What carries the
distinction is the **`(optionId, kind)` pairing in the *request*'s `options[]`**: the
agent offers an option whose `kind` is `allow_always`, the client remembers that pairing,
and the response references it by `optionId`. So scope survives the round trip as *which
of the offered options was chosen*, and nothing has to ride in `_meta`.

That distinction matters because it decides where the work is. A translator cannot map
`scope → wire value`; it must **resolve `scope` against the offered options at request
time** and keep the resulting `optionId → CADRE meaning` table for the life of the request.

Three qualifications, all load-bearing:

1. **The distinction is only available when the agent offered it.** Scope is not a field
   CADRE can set; it is an option CADRE can pick if it exists. That is a *capability*
   difference, not an encoding difference, and `_meta` cannot manufacture the missing
   option — an agent that offered no `allow_always` will not honour a `_meta` hint saying
   "make it permanent", and the ACP design's own §3b rule forbids depending on `_meta`
   being honoured at all.
2. **`allow_always`'s lifetime is unspecified, and CADRE's `session` is not.** The schema
   says only "Allow this operation and remember the choice" — it does not say *for how
   long*, and `kind` is a hint besides, so an agent is free to mean "for this session" or
   "forever". CADRE's `session` is bounded by construction. The direction of loss is
   therefore **unverified**, which is itself the finding: `session → allow_always` may be a
   widening and the reverse reading may understate, and neither can be asserted from v1.
   This needs a stated loss rule (design D7) that says "unspecified" rather than picking a
   direction, and it is another input to D5's interoperability matrix.
3. **Codex's richer decisions are what actually needs `_meta`** — or rather, needs to stay
   out of the ACP boundary entirely. `acceptWithExecpolicyAmendment`,
   `applyNetworkPolicyAmendment`, `strictAutoReview` and `PermissionGrantScope: "turn"`
   have no ACP analogue at all. Per the design's §6 ruling that `cancel` is a
   provider-local response value, these belong in the Codex driver and not in a shared
   vocabulary.

---

## 5. Consolidated matrix

Every row is (vendor, request method) → response schema → accepted values verbatim →
required fields → CADRE's map → loss.

| # | Vendor · method | Response schema | Accepted decision values (verbatim) | Required response fields | CADRE `allow`/`deny` × `once`/`session` | Lossy / unrepresentable |
|---|---|---|---|---|---|---|
| 1 | Codex · `item/commandExecution/requestApproval` | `CommandExecutionRequestApprovalResponse` | `accept`, `acceptForSession`, `{acceptWithExecpolicyAmendment:{execpolicy_amendment}}`, `{applyNetworkPolicyAmendment:{network_policy_amendment}}`, `decline`, `cancel` | `decision` | allow+once→`accept`; allow+session→`acceptForSession`; deny→`decline` ✅ | `cancel`; both amendment objects |
| 2 | Codex · `item/fileChange/requestApproval` | `FileChangeRequestApprovalResponse` | `accept`, `acceptForSession`, `decline`, `cancel` | `decision` | same as row 1 ✅ | `cancel`; `grantRoot` scope invisible to approver |
| 3 | Codex · `item/permissions/requestApproval` | `PermissionsRequestApprovalResponse` | **none — no `decision` field** | **`permissions`** (`scope` defaults `"turn"`; `strictAutoReview` optional) | ❌ sends `{decision:…}`; **no `permissions`** → invalid | **no explicit denial** (only an implied `{"permissions":{}}`, unverified); grant subsetting; `strictAutoReview`; `scope:"turn"` ≠ `once` |
| 4 | Codex · `execCommandApproval` (legacy) | `ExecCommandApprovalResponse` | `approved`, `{approved_execpolicy_amendment:{…}}`, `approved_for_session`, `{network_policy_amendment:{…}}`, **`{denied:{rejection}}`**, `timed_out`, `abort` | `decision` (`rejection` required inside `denied`) | allow→`approved` ✅; **deny→`"denied"` ❌ invalid**; **`scope` dropped** | `abort`; amendments; `session` silently degraded to `approved` |
| 5 | Codex · `applyPatchApproval` (legacy) | `ApplyPatchApprovalResponse` | identical `ReviewDecision` to row 4 | `decision` | identical to row 4 (same two defects) | as row 4 |
| 6 | Claude · SDK `can_use_tool` | `PermissionResult` (`{"behavior":…}`) | `allow` (+`updatedInput?`,`updatedPermissions?`), `deny` (+`message` required, `interrupt?`) | `behavior`; `message` when denying | allow→`allow{}`; deny→`deny{message}`; `scope` ignored, `session` refused upstream ✅ | `interrupt:true`; `updatedInput`; `updatedPermissions` (see §3.1); request's `requires_user_interaction` dropped |
| 7 | Claude · PTY `PreToolUse` hook | `hookSpecificOutput` | `allow`, `deny` | `hookEventName`, `permissionDecision` | 1:1; `scope` structurally absent ✅ | `scope:session`; `updatedInput`; `additionalContext`; "gate unreachable" is exit 2, not a value |
| 8 | ACP v1 · `session/request_permission` | `RequestPermissionResponse` | `{"outcome":"selected","optionId":<opaque>}`, `{"outcome":"cancelled"}` | `outcome`; `optionId` when selected | must resolve against `options[]`: once→`allow_once` option, session→`allow_always`, deny→`reject_once` — **iff offered** | CADRE has no `options` on its own event; capability is per request not per session; `allow_always` lifetime unspecified in v1; `cancelled` ≠ deny |

---

## 6. The answer to §3d's three questions

### 6.1 Every value CADRE sends that the vendor would reject

1. **`{"decision":"accept"｜"acceptForSession"｜"decline"}` to
   `item/permissions/requestApproval`** — required `permissions` absent, `decision`
   undefined for this response. `crates/cadre-adapter/src/codex_app_server/adapter.rs:256`,
   `:267`. (The known §1 defect.)
2. **`{"decision":"denied"}` to `execCommandApproval` and `applyPatchApproval`** — the
   `denied` variant of `ReviewDecision` is an object requiring `rejection`, not a bare
   string. `adapter.rs:262-266`. **New finding.**

Everything else CADRE sends is schema-valid: `accept`, `acceptForSession`, `decline` on the
two `item/*` methods; `approved` on the legacy pair; `{"behavior":"allow"}` and
`{"behavior":"deny","message":…}` to Claude; `allow`/`deny` in the hook output.

### 6.2 Every vendor value CADRE cannot express

**Deny-and-interrupt, in three vendor spellings.** Codex `cancel` (rows 1-2), Codex
legacy `abort`, Claude `deny{interrupt: true}`. CADRE has one `deny`, which every vendor
reads as "refuse this call, keep going". The design's §6 assigns `cancel` to Spec A as a
provider-local value; **`abort` and Claude's `interrupt` are the same capability and are
not currently scoped anywhere.**

**Persistent-rule variants richer than a boolean:**
Codex `acceptWithExecpolicyAmendment` / `approved_execpolicy_amendment` (a command-prefix
rule), `applyNetworkPolicyAmendment` / `network_policy_amendment` (a per-host allow/deny
rule), `item/permissions` `strictAutoReview`, and Claude `updatedPermissions` /
`permission_suggestions`. CADRE's decision carries no payload, so a request that *proposes*
a rule (`proposedExecpolicyAmendment`, `proposedNetworkPolicyAmendments`, `grantRoot`,
`permission_suggestions`) can only ever be answered with the blunt version.

**Modified-input allow:** Codex has none; Claude `updatedInput` and the hook's
`updatedInput` both do.

**Scope granularity:** Codex `PermissionGrantScope` distinguishes `turn` from `session`,
and CADRE has no `turn`. Its `once` means *this one tool call*; the enum name `turn`, plus
`strictAutoReview`'s own description ("Review every subsequent command **in this turn**"),
reads as *the rest of this turn*. On that reading `once → turn` is a widening — but the
reading rests on the enum name and one sibling description, not on measured behaviour, so
it is **unverified** (§7.11). The same caveat applies to the annotated `default: "turn"`:
in `schemars` output a `default` corresponds to a `#[serde(default)]`, which a `serde`
deserializer *does* insert, but a bare JSON Schema `default` is only an annotation — so
"omitting `scope` silently grants for the turn" is the same inference class as §7.3.

**Non-decision outcomes:** Codex `timed_out` (row 4) is a value CADRE's own expiry path
would map onto — the PTY gate's 600 s deadline sends `deny` and emits
`permission_withdrawn{cause:"expired"}` instead (`session-approvals.ts:116-138`). ACP's
`cancelled` is likewise not a decision. Both are cases where the vendor distinguishes
"nobody answered" from "somebody said no" and CADRE, on the wire, does too
(`permission_withdrawn` vs `approval_resolved`) — but the *adapter* collapses them into
`deny` before the vendor sees the difference.

**Request-side distinctions dropped before a human sees them:** Claude
`requires_user_interaction` (§3.1) and ACP `options[]` (§4.3). Both are the vendor telling
the client "allow/deny is not the right control here", and both die at
`{requestId, tool, input}`.

### 6.3 A correct `item/permissions/requestApproval` reply, field by field

Given `PermissionsRequestApprovalParams` = `{cwd, itemId, permissions, startedAtMs,
threadId, turnId, environmentId?, reason?}`:

**Allow** — echo the requested profile:

| Field | Value | Why |
|---|---|---|
| `permissions` | `params.permissions`, unchanged | **Required** by the schema; the *echo* is a CADRE policy choice, not a schema mandate. Nothing says a grant must equal the request — `GrantedPermissionProfile` could carry a translated or narrowed profile. But CADRE's `allow` is a bare boolean that says nothing about *which* permissions, so echoing exactly what was asked is the only reading that does not invent a decision the approver never made. `RequestPermissionProfile` and `GrantedPermissionProfile` are structurally identical (`{fileSystem?, network?}`), so the echo is well-typed. |
| `scope` | `"session"` for CADRE `session`; `"turn"` for CADRE `once` | Optional; the schema annotates a default of `"turn"`. `once → turn` is a widening on the natural reading of the enum (§6.2), **not** an equivalence — and the reading itself is unverified. |
| `strictAutoReview` | omit | No CADRE vocabulary. Omitting leaves the vendor's own behaviour. |

**Deny** — **no explicit denial exists**; see the block in §2.3. A denial can only be
implied by `{"permissions": {}}`, and whether Codex reads that as a refusal is unverified.
CADRE must not claim it can deny this method until that is measured.

**What would have to change**, in dependency order:

1. **Retain `params` in the pending map.** `adapter.rs:93` types it as
   `HashMap<String, (Value, String)>` = (JSON-RPC id, method); `:116` inserts only those
   two; the field comment at `:138-140` explains the method is kept "because it decides
   which of the two reply dialects to use". A third element — the params, or at minimum
   `params.permissions` — is a precondition for any **allow**. Precisely: `{"permissions":
   {}}` is structurally constructible without retaining anything, so the field can always be
   *populated*; what cannot be populated without the params is a grant of what was actually
   asked for. An `allow` that sends `{}` is a denial wearing an allow's name.
2. **Measure what a refusal is.** One live `item/permissions/requestApproval` under a
   controlled `CODEX_HOME` (the harness for this already exists — `DESIGN.md:392`
   describes the `CADRE_LIVE_ADAPTER=codex-app-server` test that built "a strict throwaway
   `CODEX_HOME`"), trying `{"permissions":{}}`, an explicit `access:"deny"` entry, and a
   JSON-RPC error reply. Until one is measured, all three are guesses.
3. **Then either map `deny`, or refuse it.** The precedent for refusing rather than sending
   something that means something else is `can_scope_approvals()`
   (`crates/cadre-daemon/src/ops.rs:1313`, `packages/daemon/src/manager.ts:3019`): tell the
   caller the agent cannot honour what they asked, and cost them a resend. If step 2 finds
   no honest denial, **refusing `deny` on this method is the correct behaviour**, and the
   refusal text should say the escalation must be declined in the Codex TUI.
4. **Do not route it through the `item/`-prefix branch.** `method.starts_with("item/")`
   is the proximate cause of this defect: it groups three methods whose responses share no
   fields. The dispatch must be per method. (This is the conflation §3d warns against,
   expressed as one string comparison.)

---

## 7. What is unverified

Marked rather than asserted, per the task's rules.

1. **No live reproduction of any Codex defect at 0.147.** Every Codex finding in §2 is
   static, against the generated schema. The `item/*`-rejects-legacy-values behaviour is
   live-verified only at **0.133** (`DESIGN.md:392`).
2. **Method → response pairing is by naming convention plus type coherence** (§0.4), not
   by an explicit schema link. Live-confirmed for `item/commandExecution` only.
3. **"Missing `permissions` is a deserialization error"** is inferred from `schemars`'
   `required` semantics (a field is required exactly when it is neither `Option` nor
   `#[serde(default)]`), corroborated within the same file by `scope` carrying `default`
   and `strictAutoReview` being nullable. Not observed. The inference is defeasible: a
   hand-written `JsonSchema` impl, or `schemars`/`serde` attributes that disagree, can put
   a field in `required` that `serde` would happily default. What the generated contract
   *does* establish without inference is that a schema-valid reply must carry
   `permissions` — which is enough to call CADRE's current reply wrong, and not enough to
   predict the exact runtime failure.
4. **Whether `item/permissions/requestApproval` fires under `approvalPolicy:
   "on-request"`** (`adapter.rs:163`) is unknown. If it never fires in CADRE's
   configuration, the §1 defect is latent rather than active — which changes its priority
   but not its correctness.
5. **The three denial candidates for `item/permissions`** (§2.3) are all unmeasured.
6. **Whether Codex tolerates a JSON-RPC error reply to a server request** is unknown;
   `crates/cadre-adapter/src/codex_app_server/client.rs` has no such path today.
7. **Whether Codex's deserializer rejects unknown fields** on the approval responses.
   `PermissionsRequestApprovalResponse` does not set `additionalProperties: false`
   (`RequestPermissionProfile` does), but `schemars` does not always surface
   `deny_unknown_fields`. Moot for the defect at hand.
8. **ACP interoperability.** Only the schema was read. No ACP agent was run, so which
   `options[]` real agents actually offer — in particular whether Gemini CLI offers an
   `allow_always` — is unknown. Design D5 already owes an interoperability matrix
   (Spec C); this is an input to it.
9. **`crates/cadre-adapter/src/pty/approval_hook.rs`** was read only for its decision
   output (`approval_gate.rs:658-659`). Full TS/Rust parity of the PTY shim was not
   audited.
10. **Claude's `permission_suggestions` → `updatedPermissions` round-trip** (§3.1) is
    documented as measured *on the request side* (`wire.rs:397-403`). That echoing it back
    would actually persist a mode change is **not** measured, and is exactly what Spec B
    would have to verify before flipping `session_scoped_approvals()` for Claude.
11. **Codex scope lifetimes.** `PermissionGrantScope: "turn"` is read as "the rest of this
    turn" from the enum name and `strictAutoReview`'s description. Neither the boundary nor
    the reuse rule is measured, so the `once → turn` widening in §6.2 is a reading. The
    same applies to ACP `allow_always`, whose lifetime the v1 schema does not state at all
    (§4.4).
12. **ACP option-selection policy.** `PermissionOptionId` is opaque and `kind` is a hint, so
    "pick the option whose kind is `allow_once`" is a *policy* CADRE would impose, not a
    protocol rule. Nothing here establishes that real agents' option sets make that policy
    unambiguous — several options may share a kind, and the schema neither forbids it nor
    orders them.

### 7.1 Review

Claude's own pass first, then one independent Codex pass (`gpt-5.6-sol`, read-only, schema
fragments and code excerpts pasted rather than read from disk). Codex returned seven
findings against eleven claims. Six were confirmed and applied — all of them
*over-assertion*, not wrong facts: §2.3/§6.3's "denial cannot be constructed" and "cannot
be populated at all" (both now stated as "no *explicit* denial; `{}` is constructible but
means granted-nothing"), §6.3's echo-the-request rule (now marked a CADRE policy choice,
not a schema mandate), §4.2's `cancelled` converse, §4.4's "`optionId` carries the scope"
(now the `(optionId, kind)` pairing in the request), §4.4's `allow_always` widening (now
unverified), §6.2/§7.11's `turn` lifetime and `default` annotation, and §7.3's `schemars`
inference.

**One finding was rejected on evidence:** Codex called "`approval_resolved` records a
standing rule that was never applied" unsupported. It is supported — it was simply not in
the excerpt Codex was given. `packages/daemon/src/manager.ts:3084` and
`crates/cadre-daemon/src/state.rs:1199-1212` copy the command's `scope` onto the event
verbatim, and `packages/daemon/src/manager.ts:2998-3001` states the same failure in prose
for the other adapters. Codex's accompanying refinement — that the capability is per
*request method* rather than per *dialect*, since both dialects coexist in one session —
was accepted and is now §2.4's closing paragraph.
