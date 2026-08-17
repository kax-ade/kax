# ACP alignment and adapter strategy

**Date:** 2026-08-17
**Status:** design agreed; implementation decomposed into §6
**Supersedes:** §6 of [`2026-08-08-provider-switching-and-pty-mode-design.md`](./2026-08-08-provider-switching-and-pty-mode-design.md),
whose recommendation stands but whose facts have gone stale (§9).
**Revision:** revised after an independent review pass; §5, §6, §7 and D5/D7 were
rewritten because the first draft conflated ACP abstractions in exactly the way
that produced the defect in §1.

## 1. Problem

Three classes of defect in how CADRE drives agents:

1. **Output parsing / schema drift** — modelling pinned to CLI versions by
   comment, not by check.
2. **Session lifecycle** — spawn, resume, cancel and interrupt rest on timing
   heuristics.
3. **Permission / approval flow** — approval replies are wrong in one measured
   case, and the PTY gate fails open.

Root cause common to all three: **CADRE makes compile-time assumptions about
runtime binaries, with no version detection anywhere.** Neither
`claude --version` nor `codex --version` is ever consulted. The Codex adapter's
correctness comments cite `codex-cli 0.133`; the binary on the development
machine is `0.147`.

Measurements taken while scoping. The first was found by inspection; the rest by
P0, which is where the detail lives —
[`2026-08-17-permission-translation-matrix.md`](./2026-08-17-permission-translation-matrix.md).

- **A live defect.** `crates/cadre-adapter/src/codex_app_server/adapter.rs:256`
  answers every `item/*/requestApproval` with `{decision: …}`. Correct for
  `item/commandExecution/*` and `item/fileChange/*`; **wrong** for
  `item/permissions/requestApproval`, whose 0.147 response schema
  (`PermissionsRequestApprovalResponse`) requires `permissions` and defines no
  `decision` field. Verified statically against the generated schema; **not yet
  reproduced live.**

  P0 established that this is **not fixable by choosing a different decision
  string.** A correct allow is `{"permissions": <echo of params.permissions>,
  "scope": …}`, and the params are unavailable: the pending map retains only
  `(jsonrpc id, method)` (`adapter.rs:93`, `:116`) after forwarding `params` to
  clients at `:119`. **The fix is retaining params.** A correct *deny* has no
  representation at all — the response schema has no negative variant — so Spec A
  must either measure what `{"permissions":{}}` means or refuse the decision the
  way the daemon already refuses an unhonourable `scope:"session"`.

- **Every denial on the legacy dialect is malformed.** `adapter.rs:262-266` sends
  `{"decision":"denied"}` for `execCommandApproval` / `applyPatchApproval`. At
  0.147 `ReviewDecision.denied` is an externally-tagged **object requiring
  `rejection`** — `{"decision":{"denied":{"rejection":"…"}}}`. Only `approved`,
  `approved_for_session`, `timed_out` and `abort` are bare strings. Verified
  directly against the generated schema. Same drift class as the defect above,
  from the same `0.133` pin.

- **`scope` is silently dropped on the legacy dialect**, while
  `session_scoped_approvals()` returns `true` unconditionally
  (`adapter.rs:229-231`). The daemon therefore admits `scope:"session"` and the
  audit trail records a standing rule that was never applied. **The capability is
  per request method, not per session** — a correction Spec B must carry into the
  protocol.

- **Coverage.** `codex app-server generate-json-schema` on 0.147 emits 167
  methods; we model roughly 14. Missing and useful: `turn/plan/updated`,
  `item/plan/delta`, `turn/diff/updated`, `turn/interrupt`, `turn/steer`,
  `thread/status/changed`, `thread/list`, `thread/read`.

Plan mode is represented **nowhere** in `@cadre/protocol`; diffs exist only as
`Edit`/`Write` tool-call arguments.

## 2. Decisions

**D1. ACP is an alignment target and a breadth adapter — not a replacement.**
Confirms §6 of the 2026-08-08 design.

**D2. Native drivers stay for the two vendors we support deeply.**

| Provider | Driver | Node required |
|---|---|---|
| Claude | `crates/cadre-claude-sdk` (native Rust) | no |
| Codex | `codex app-server` (native Rust) | no |
| Gemini, Goose, Cline, OpenCode, … | one ACP client adapter | only if the user installed that agent |

**D3. No Node is bundled, and none is downloaded after install.** Spawning a
Node program the user installed themselves is permitted — already true of
`claude` and `codex`. Shipping or fetching a runtime is not.

**D4. We do not translate the official TypeScript ACP bridges to Rust.**
`@agentclientprotocol/claude-agent-acp` has three dependencies: the ACP SDK, the
Claude Agent SDK, and `zod`. It is a *translator*; the vendor-protocol work lives
in the Agent SDK, which ships TypeScript and Python only. Reimplementing that in
Rust is what `crates/cadre-claude-sdk` already is. A native Rust bridge therefore
reduces to `cadre-claude-sdk` plus an ACP envelope with CADRE on both sides of
it. The bridges' value was outsourcing vendor-protocol maintenance; a Rust
translation hands it back.

**D5. Protocol target is ACP v1; v2 is an idea source, not a dependency.**
v1 is stable (`protocolVersion: 1`) with a published stable schema. v2 is
`2.0.0-alpha.2`, gated in the Rust crate behind a feature named
`unstable_protocol_v2`.

Scope of the evidence, stated precisely: we verified v1 usage in Zed
(`agent_servers.rs:15` imports `schema::v1`), Gemini CLI's in-tree ACP support,
and both official bridges. We did **not** survey the ~40 registry agents. "v1 is
what shipping implementations speak" is therefore a claim about the
implementations we checked, and Spec C owes an interoperability matrix plus an
`initialize` negotiation-and-failure policy for older, newer, and
extension-bearing peers.

**D6. `@cadre/protocol` stays authoritative on the wire.** ACP shapes the
*adapter boundary* (daemon ↔ agent), not the *wire* (daemon ↔ client ↔ relay),
because ACP is 1:1 and identity-free and has no concept of:
`UserMessageData.userId`, `ApprovalResolvedData.{userId,name}`,
`Turn.{holder,expiresAt,takenFrom}`, `permission_withdrawn` and its causes,
`SessionOccupant`, `SessionState`, share roles, presence, machine fan-out,
`binding_changed`, `OUT_OF_BAND_SEQ`.

**D7. Alignment is enforced by a tested projection. Schema validity is necessary,
not sufficient.**

The agent-activity subset of CADRE events must project onto ACP v1
`SessionUpdate`. Validating output against `schema/v1/schema.json` proves only
that emitted JSON is a *valid* ACP instance — it cannot prove completeness,
semantic preservation, or that nothing was silently dropped, and it cannot check
`_meta` content at all. The projection therefore requires:

- a **closed projection domain**: an explicit list of which CADRE event kinds
  project, and which are excluded by design (identity, lease, presence);
- an **exhaustive mapping test** — a compile-time-checked match over the event
  vocabulary, so a newly added kind fails the build until classified;
- **negative tests** asserting that each excluded kind does *not* appear;
- **stated loss rules**: for each projected kind, what information does not
  survive.

**D8. One `Vendor` enum entry per supported ACP agent.**
`packages/protocol/src/primitives.ts:3` stays a closed enum. Accepted cost: every
new agent is a protocol change shipped to all peers. Benefit: `VENDOR_MODES`
stays exhaustive and the compiler finds every switch site. The first batch is
settled by **D11** (Gemini CLI alone); Spec C still owes that batch's exact
variant name, executable name, launch arguments, capability expectations, and
archive/transcript behaviour, since a closed enum cannot compile exhaustively
without them.

**D9. PTY is gated out of `VENDOR_MODES` for Preview; the code is retained.**
It holds the buggiest logic in the tree — the paste-vs-submit timing heuristic and
the fail-open approval hook. Gating shrinks the support surface without a one-way
deletion.

**D10. Mirror mode stays on by default and gains a settings toggle.** Today the
only way to disable it is hand-editing `~/.cadre/config.json`.

**Passive mirroring and take-over must be separated.** Passive transcript
tailing speaks no agent protocol and is genuinely orthogonal to everything here.
**Take-over is not** — it acquires a live session and is protocol and lifecycle
behaviour. For ACP vendors it is scoped out by **D12**; take-over stays
native-only.

## 3. What we adopt from ACP

Three groups, because they carry different risk.

### 3a. v1 vocabulary adopted directly

| Borrowing | Adds |
|---|---|
| `plan` session update | Plan mode, which we model nowhere |
| `agent_thought_chunk` | Reasoning, currently discarded |
| `usage_update` | Token and cost reporting (note: v1 `PromptResponse.usage` is unstable-only; `UsageUpdate` carries `used`/`size` and optional `Cost`, with **no input/output/cache token breakdown**) |
| `ToolKind`, `ToolCallStatus` | A shared tool-call taxonomy |

### 3b. Ideas taken from v2, implemented as CADRE-native

These have **no v1 equivalent**. They are first-class in `@cadre/protocol`
because that is where they fix our bugs. When projecting to an external v1 peer
they may ride in `_meta` as a courtesy, with the explicit understanding that
**a conforming v1 peer may ignore `_meta` entirely** — so no CADRE behaviour may
depend on an external peer honouring it.

| Idea | What it fixes internally | Status at the ACP boundary |
|---|---|---|
| `state_update` — `running`/`requires_action`/`idle` + `stopReason` | Turn-vs-session-idle: bug class 2, and ACP v1's own documented gap (#554, #864) | `_meta` only; external peers may ignore |
| Message identity | Lets a message be patched, redacted, or streamed in parts | `_meta` only |

**Message identity is not a resumption cursor.** It supplies identity, not
ordering, durability, replay boundaries, or a mapping to `seq` and the tailer's
byte offsets. Resumability additionally requires decisions on deduplication,
partial chunks, edits, redactions, reconnect boundaries, and ID stability across
resume. Those are **not** decided here; Spec B may implement identity without
claiming resumability.

**A lifecycle state machine is a required Spec B deliverable, not a given.**
Three labels plus `stopReason` do not replace a timing heuristic. Spec B must
define: whether state is per session or per turn; which events cause each
transition; how a pending approval interacts with `requires_action`; and how
interrupt, cancellation, process exit, late notifications, and concurrent
requests resolve.

### 3c. Conventions

**Forward compatibility: preserve unknown wire strings.** The operative rule is
that a decoder must accept and round-trip an enum value it does not know — in
both the Zod and the generated Rust/Go decoders. A `_`-prefix convention does
*not* achieve this on its own: a future standardised value need not carry the
prefix, and a closed decoder rejects it before any convention applies. So:

- adopt "preserve any unknown string" as the uniform rule, replacing three
  ad-hoc instances of the same intent (`MODE_REFUSAL_REASONS` as `z.string()`,
  `InjectedSpan.kind` as a free string, `SessionErrorData` as a TS interface);
- use `_`-prefixing only to namespace **our own** extension values so they
  cannot collide with a future standard one.

Precedent worth copying: the v1 schema marks fields
`x-deserialize-default-on-error`, making tolerance explicit per field rather than
global.

### 3d. Permission translation requires a matrix, not a vocabulary

The first draft of this document claimed we would "adopt `PermissionOptionKind`,
plus Codex's `cancel`". That conflated three distinct things, which is the same
error that produced the §1 defect. Verified against `schema/v1/schema.json`:

- `PermissionOption` is `{optionId, name, kind, _meta}`, and `kind` is
  documented as **"a hint about the nature of this option"**;
- a permission **response selects an `optionId`** — it does not send a `kind`;
- `RequestPermissionOutcome` is a `oneOf` whose `cancelled` variant means *the
  turn was cancelled before the user answered*. It is an **outcome**, not an
  option kind;
- Codex's per-method response schemas differ from each other
  (`FileChangeApprovalDecision`, `CommandExecutionApprovalDecision`, and the
  structurally unrelated `PermissionsRequestApprovalResponse`).

**Prerequisite P0 (§6): an explicit permission translation matrix** — for each
(vendor, request method) pair, the exact response shape, the decision values it
accepts, and how CADRE's `allow`/`deny` × `once`/`session` maps onto it,
including where that mapping is lossy. The §1 fix depends on P0; without it the
fix risks re-encoding the same conflation in new vocabulary.

### 3e. Diffs

ACP v1 `Diff` is `{path, oldText (nullable), newText}`, described in the schema as
*"a format suitable for display in the client UI."* It is a **presentation
payload, not a canonical patch model** — it says nothing about additions,
deletions, renames, file modes, binary files, line-ending normalisation, partial
streaming, or apply/revert semantics.

So: adopt v1 `Diff` for **display**, which is a strict improvement on having no
diff event at all. Do **not** treat it as a file-change model. A canonical
patch/apply representation is out of scope here.

## 4. Licence policy

The highest-stakes section, restated after review because the first draft was
imprecise.

**Governing rule: no GPL-covered code is copied into, or linked into, any
artifact CADRE distributes.** CADRE is MIT (`crates/Cargo.toml:31`, every
`package.json`).

**On Zed.** Examined at commit `e0931d5a9dbf4f781b336fdf448739e74a2ac0b5`
(2026-08-17). `crates/gpui` is Apache-2.0; `crates/zed`, `editor`, `workspace`,
`ui`, `agent_servers`, `node_runtime`, `acp_thread` and `terminal` are GPL-3.0.

The first draft said forking "converts the client to GPL-3.0 irreversibly". That
is **not accurate** and is corrected here: GPL obligations attach to the
distribution of a derivative or combined work containing GPL code. They do not
retroactively relicense independent MIT files, private modification is treated
differently from distribution, process-separated components may be separate
works, and GPL code can later be removed. The practical conclusion is unchanged —
we do not fork — but the operative rule is the governing rule above, not a claim
about automatic relicensing.

**Reading GPL source for reference is permitted; copying it is not.** Where a
GPL crate's *approach* is instructive, reimplement from observed behaviour.
`node_runtime` is the concrete case: its tiering strategy is an idea, its source
is not available to us.

**On the Apache-2.0 ACP SDK and bridges.** "Ported with attribution" was too
loose. Apache-2.0 §4 requires, for distributed derivative works: retaining
copyright, patent, trademark and attribution notices; **stating significant
changes prominently**; including a copy of the Licence; and propagating `NOTICE`
content where one exists. **A ported file remains Apache-2.0-licensed; it cannot
be relabelled MIT.**

Therefore, before any bridge code is ported, Spec B must establish a
**provenance procedure**: which files are Apache-derived, where their notices and
change statements live, how the Licence and any `NOTICE` are shipped, and how
mixed-licence files are avoided. Absent that procedure, the default is to
**reimplement from the protocol schema** rather than port — the schema is the
normative artifact anyway.

## 5. Architecture

```
   ┌──────────────┐   ┌──────────────┐   ┌────────────────────┐
   │ cadre-claude │   │ codex        │   │ ACP client adapter │
   │ -sdk (Rust)  │   │ app-server   │   │ (agent-client-     │
   │              │   │ (Rust)       │   │  protocol, v1)     │
   └──────┬───────┘   └──────┬───────┘   └─────────┬──────────┘
          └──────────────────┼─────────────────────┘
                            ▼
              ACP-shaped AgentAdapter contract
              — operations (send, cancel, interrupt, respond)
              — events (the projected vocabulary, §3)
                            ▼
        @cadre/protocol  (authoritative: identity, leases,
                          presence, share roles, fan-out)
                            ▼
                 client · relay · other humans

   mirror: passive transcript tailing ──► same event stream
           (speaks no agent protocol)
   mirror: take-over ──────────────────► protocol behaviour; see D10, §10
```

`AgentAdapter` is described in the 2026-08-08 design as "a private, weaker ACP".
This makes it a proper one — with **operations and events kept distinct**, which
the first draft failed to do (it listed `turn/interrupt`, a client→agent command,
alongside `thread/status/changed`, an agent→client notification, as though both
were "vocabulary").

## 6. Scope

**P0 — permission translation matrix** (§3d). A prerequisite, not a spec: small,
and both A and B depend on it.

| Spec | Contents | Depends on |
|---|---|---|
| **A — drift hardening** | Version probes for both CLIs; Codex schema conformance gate; **retain approval params** so `item/permissions/requestApproval` can be answered at all; fix the malformed legacy `denied` reply; honour or refuse `scope` on the legacy dialect; support Codex `abort`/`cancel` **as provider-local response values**; correct stale docs (§9). All in `crates/cadre-adapter` — **Rust only** (§9) | P0 ✅ |
| **B — ACP-aligned contract** | §3a adoption; §3b CADRE-native additions incl. the lifecycle state machine; §3c conventions; the D7 projection with its exhaustive and negative tests; separate adapter *operations* from *events*; **make `sessionScopedApprovals` per request method** rather than per session, and give `permission_request` an `options` list so a scope choice is offered rather than assumed (both from P0); propagate Claude's `requires_user_interaction`; Apache provenance procedure (§4) if any porting is done | P0 ✅ |
| **C — ACP client adapter** | New crate on `agent-client-protocol` (v1); spawn each agent by its own command, reusing CADRE's existing executable resolution (which already knows a `.cmd` shim on `PATH` cannot be spawned directly); the `gemini` `Vendor` entry (D11); an ACP-vendor take-over refusal (D12); gate PTY out (D9); interoperability matrix and `initialize` failure policy (D5) | B's adapter contract |
| **D — mirror toggle** | Settings toggle; keep default on (D10) | — |

**Ordering, corrected.** The first draft claimed A → B → C. That was wrong in
two ways: A's Codex-schema harness does not validate B's ACP projection (they are
different gates, and C needs an ACP schema/SDK gate of its own), and the §1 fix
actually depends on work the draft assigned to B. After P0, **A and B can proceed
in parallel**; C depends on B's adapter contract plus two open decisions. D is
independent throughout.

**`cancel` ownership, corrected.** A adds the ability to *send* Codex's `cancel`
response value — provider-local, and therefore genuinely no protocol change. Any
shared permission vocabulary belongs to B. A must not add `cancel` to a shared
enum.

**The conformance gate must specify**, or Spec A is not implementable: the pinned
Codex version and how it is obtained; schema normalisation; how the modelled
subset is extracted for comparison; treatment of shared definitions; the
additive-versus-breaking distinction; and the runtime policy when a version is
unrecognised or unparsable — warn, disable the driver, or continue. A version
probe alone does not mitigate drift; it only dates the assumption.

## 7. Alternatives rejected, with cause

**Forking Zed — rejected.** Primary cause is the §4 governing rule. Secondary:
471 upstream commits in the 30 days to 2026-08-17 across 243 crates is a
permanent rebase tax, for a product whose differentiators — relay, presence,
share roles, mirror, multi-machine — Zed does not have.

**Depending on published `gpui` — rejected as stale.** `gpui` 0.2.2 on crates.io
was last updated 2025-10-22, while the repo has since split into `gpui_wgpu` /
`gpui_web` / `gpui_platform`. An old snapshot plus a full frontend rewrite.

**ACP for everything, retiring the native drivers — rejected on packaging and
auth.** Both bridges are Node (`bin: dist/index.js`); `crates.io/codex-acp` no
longer exists. ACP-only reintroduces a Node runtime plus two npm trees,
violating D3, and auth is the bridges' most-complained-about area.

The first draft also argued this from method counts — "167 versus roughly 25" —
which is not a valid comparison: the Codex figure includes administrative and
notification methods, and ACP multiplexes behaviour through shared methods with
tagged payloads. The argument that survives is capability-specific. Under
ACP-only we would lose, concretely: `turn/plan/updated` and `item/plan/delta`
(plan granularity), `turn/diff/updated`, `turn/steer` (mid-turn steering),
`thread/list` / `thread/read` (session enumeration without file tailing), and
`thread/tokenUsage/updated` detail beyond v1's `used`/`size`.

**Bundling or downloading Node — rejected (D3).** Zed's approach, recorded
because it is the reference implementation of this problem: system Node via
`which`, semver-gated at ≥22.0.0; else download v24.11.0 from `nodejs.org` into
the data dir; else a null runtime; plus a runtime `npm install` of the pinned
bridge, with a test for `npm error code ETARGET`.

We need none of it, as a consequence of D4 rather than a separate choice: because
we never run a bridge ourselves, we never need to locate a Node runtime. Each ACP
agent is spawned by its own command name; an npm-distributed agent installs a
`PATH` shim, so we spawn the shim.

**Making the wire ACP — rejected (D6).**

## 8. Risks

- **We keep owning `wire.rs`** — the reimplementation of an undocumented,
  unversioned vendor protocol. A's probe and gate make drift loud, not absent.
- **Soft dependency on ACP's modelling.** Bounded by D7's closed projection
  domain: only the agent-activity subset must project.
- **`_meta` carries no guarantees.** Everything in §3b is invisible to a
  conforming v1 peer that ignores `_meta`. Acceptable only because no CADRE
  behaviour depends on an external peer honouring it — an invariant Spec B must
  keep.
- **D8 makes each new agent a protocol change.** Accepted; batch additions.
- **The §1 defect is a static finding.** Reproduce before or alongside the fix.
- **v2 may move before it stabilises**, invalidating §3b's shapes. Mitigated by
  their being CADRE-native rather than wire-normative.

## 9. Corrections to existing documentation

**Withdrawn.** An earlier revision of this section claimed `CLAUDE.md` still
described `packages/cli` as "what users actually run today". That was read from an
uncommitted working copy; `origin/main`'s `CLAUDE.md` had already been corrected.
Recorded rather than deleted because the stale text is still present in some
working trees, and a future reader who finds it should know `main` is right.

**Where the Codex driver actually lives (as of `origin/main` f9602fd).** The
TypeScript Codex app-server driver has been **retired**, which narrows Spec A:

- `packages/adapter/src/` is now only the browser-side normalizers — `claude/`,
  `codex-tail/`, `mirror/`, `normalize.ts`, `types.ts`.
- `packages/daemon/src/adapter/codex-app-server/` retains only `executable.ts`
  and its test; there is no `adapter.ts`, `client.ts` or `protocol.ts`.
- A repo-wide grep for the `item/` discriminator returns a **single** hit:
  `crates/cadre-adapter/src/codex_app_server/adapter.rs:256`.

So the §1 defect has one live implementation, not two, and Spec A's fix is
Rust-only. Specs and notes written before this was checked carry the old
`packages/adapter/src/codex-app-server/…` paths; treat those as dead.

- `2026-08-08-…-design.md:105` states `codex-acp` "is already a Rust binary".
  **No longer true** — it is Node (`bin: dist/index.js`) and no `codex-acp` crate
  exists.
- The same section names `@zed-industries/claude-code-acp` and
  `@zed-industries/codex-acp`. Both are **dead package names**, frozen at 0.16.2
  and 0.23.1. Live: `@agentclientprotocol/claude-agent-acp` (0.69.0) and
  `@agentclientprotocol/codex-acp` (1.4.0), both published 2026-08-16. ACP has
  moved to a vendor-neutral org with co-lead maintainers from Zed and JetBrains.

## 10. Decisions taken after the first draft

**D11. The first `Vendor` batch is Gemini CLI alone.** It is the only agent with
verified native in-tree ACP support (`packages/cli/src/acp/`,
`acpSessionManager.ts`) and therefore needs no bridge, which keeps D3 intact and
minimises the unknowns while the adapter is proven end to end. Further agents are
added in later batches, accepting D8's cost each time.

**D12. Mirror take-over is unsupported for ACP-vendored sessions.** Take-over
stays native-only (Claude, Codex). ACP vendors get an explicit refusal through
the existing `MODE_REFUSAL_REASONS` machinery, naming the reason rather than
failing obscurely.

The deciding argument is upstream of the protocol question: mirror **discovery**
finds sessions by tailing vendor transcript files under `~/.claude/projects/**`
and `~/.codex/sessions/**`. An ACP agent need not write any such file, so for ACP
vendors there is typically nothing to discover — mapping take-over onto
`session/load` / `session/resume` would specify a path that discovery never
reaches. Revisit only if a specific ACP agent is found to write a discoverable
transcript.

This confirms the split in D10: passive mirroring stays orthogonal, and take-over
is protocol behaviour that we are explicitly scoping out for ACP.

**D13. Where an open enum meets a closed ACP enum, the projection narrows and
states the loss.**

§3c mandates preserving any unknown wire string. ACP v1's `ToolKind`,
`ToolCallStatus`, `PlanEntryStatus` and `PlanEntryPriority` are **closed** `oneOf`s
over `const` strings, and carry no per-definition tolerance marker —
`x-deserialize-default-on-error` appears **242 times** in `schema/v1/schema.json`
and on **none** of those four. Verified directly against the schema. So a member
CADRE faithfully preserved has *no valid v1 spelling*, and §3c and D7 pull against
each other. Three options, all lossy:

| Option | Cost |
|---|---|
| Emit the preserved member | the payload fails v1 validation |
| Drop the event | loses an entire tool call over an icon hint |
| **Narrow to v1's own default, state the loss** | valid JSON, documented semantic loss |

We narrow. The reason to record it rather than treat it as an implementation
detail: **narrowed output validates perfectly.** D7 already says schema validity
is necessary but not sufficient; this is the concrete instance of that, and it is
exactly the failure a validation-only gate reports as success.

**D14. Adopting v1 `usage_update` *is* the loss, and §3a oversold it.** §3a
described it as adding "token and cost reporting". v1 gives `used`, `size` and an
optional `Cost` — **no input/output/cache breakdown anywhere in the stable
schema**. CADRE matches v1 deliberately so the projection stays lossless, which
means the adoption itself is where the fidelity goes. A breakdown would have to be
CADRE-native, and is not scoped.

**D15. D6's exclusion list mixes field-level and kind-level exclusions, and the
distinction is load-bearing.** D6 names `UserMessageData.userId` (a *field*)
alongside `permission_withdrawn` and `binding_changed` (*kinds*). Those need
different treatment: `user_message` **projects**, with `userId`, `name`,
`fullText` and `injected` stripped, and earns a **field-level** negative test —
which is strictly stronger than excluding the kind, because it catches a future
change that leaks a `system-reminder` into a projected message. Kind-level
exclusions are satisfied by absence alone. Read D6 accordingly.

**D16. §3e's `Diff` adoption has nothing to project from yet.** v1 `Diff` is
adopted for display, but CADRE has no diff event — diffs remain inferable only
from `Edit`/`Write` tool-call arguments, so `ToolCallContent`'s `diff` and
`terminal` variants are unreachable in the projection. Not a defect; a note so the
next reader does not look for the wiring. A CADRE diff event would be its own
work, and `turn/diff/updated` (§1) is the natural source.

## 11. Open questions

- Should CADRE eventually expose itself *as* an ACP agent, so third-party editors
  attach to CADRE sessions? D7's projection makes this cheaper later. Out of
  scope here.
- Do we adopt v1 `elicitation/*`? It is how `claude-agent-acp` surfaces
  `AskUserQuestion`, and CADRE has no equivalent. Not scoped above.
