# Node Claude Agent SDK Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace CADRE's hand-written Rust implementation of the Claude Code control protocol (`crates/cadre-claude-sdk`, ~4.3k LOC) with the vendor's own TypeScript Agent SDK, driven by a Node host process that the daemon supervises, pointed at the **machine's own `claude`** rather than the SDK's bundled copy.

**Architecture:** A new `packages/claude-host` Node package owns the SDK and the `claude` child process. `cadred` spawns it the same way it already spawns plugin Node services — through the existing `crates/cadred/src/node_runtime.rs` resolution — and speaks `cadre_plugin_ipc` frames to it. A new Rust adapter `ClaudeHostAdapter` implements the existing `AgentAdapter` trait and maps host frames onto `AgentSession`, so everything above the adapter (the daemon, `BridgedAdapter`, the client) is untouched. The SDK's output is the `claude` CLI's own stream-json, relayed **verbatim** as `serde_json::Value`, which is exactly the vocabulary `crates/cadre-adapter/src/claude/normalize.rs`'s `normalize_claude(&Value)` already parses — so the normalizer does not change.

**Tech Stack:** Rust (`cadre-adapter`, `cadred`), TypeScript/Node (`@anthropic-ai/claude-agent-sdk`, `cadre_plugin_ipc`), vitest, Playwright.

**Why this is one day, not weeks:** the daemon **already runs Node** (`cadred/src/node_runtime.rs`, 1528 lines, digest-verified install + three-source resolution + liveness probe, fully tested), and **already supervises a Node child over `cadre_plugin_ipc`** (`cadred/src/asset_studio/supervisor.rs:164`, `crates/cadre-plugin-ipc/`). This migration reuses both. It is a new adapter, not a new subsystem.

**Spec:** none. This plan is the design record; the research that grounds it is in §Notes below.

**Status, 2026-10-03:** Tasks 1–7 merged in #1177 and Task 8 in #1182. The boxes below are ticked against the
tree at #1182 (`fe2c71c3`), and only where it shows the item done; each unticked or done-differently item carries
a one-line note saying what that tree shows instead. Work that landed after #1182 is not reflected here. The task
text itself is left as written on 2026-10-02.

---

## Constraints (from the owner, 2026-10-02)

- **The SDK's bundled `claude` must not ship.** `@anthropic-ai/claude-agent-sdk@0.3.287` declares eight platform `optionalDependencies`, each a large native binary — **227.8 MB** unpacked for `darwin-arm64`, measured 2026-10-02. (`crates/cadre-adapter/src/claude/executable.rs` records "272 MiB" for the Windows `claude.exe` at an earlier version; the figures differ by platform and SDK release, and both are the same order.) `npm install --omit=optional` is the mechanism.
- **The machine's `claude` is what runs.** `pathToClaudeCodeExecutable` overrides the SDK's choice.
- **One day.** §"What could break the one-day estimate" (Notes) names what could move that, and three of the four were checked against the SDK's shipped types. The estimate is a decision, not a discovery.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/claude-host/package.json` | **new** — pins `@anthropic-ai/claude-agent-sdk` **exactly** (no `^`), `optionalDependencies` omitted |
| `packages/claude-host/src/host.mjs` | **new** — the IPC loop: read frame, drive `query()`, emit frames |
| `packages/claude-host/src/session.mjs` | **new** — one SDK `query()` and its state: permission map, control correlation |
| `packages/claude-host/src/frames.mjs` | **new** — the frame vocabulary, shared shape with the Rust side |
| `packages/claude-host/test/*.test.mjs` | **new** — scripted-child tests, no real `claude` needed |
| `crates/cadre-adapter/src/claude_host/mod.rs` | **new** — the adapter module |
| `crates/cadre-adapter/src/claude_host/adapter.rs` | **new** — `AgentAdapter` impl, spawning the host via `node_runtime` |
| `crates/cadre-adapter/src/claude_host/session.rs` | **new** — `AgentSession` impl over the host's frames |
| `crates/cadre-adapter/src/codex_app_server/{client,protocol}.rs` | **moved**, not rewritten — see §Reuse below |
| `crates/cadre-adapter/src/lib.rs` | register the module beside `claude` |
| `crates/cadred/src/adapters.rs:835` | swap `ClaudeAdapter` → `ClaudeHostAdapter` (~2 lines) |
| `.github/workflows/vendor-drift.yml` | the host replaces the crate as the drift probe |
| `crates/cadre-claude-sdk/` | **deleted** in Task 8 |
| `crates/cadre-adapter/src/claude/` | **deleted** in Task 8; `normalize.rs` moves to `claude_host/` |

---

## Task 1: The host package, pinned and without the bundled binary

**Files:** create `packages/claude-host/package.json`, `packages/claude-host/src/frames.mjs`, `packages/claude-host/src/host.mjs`

- [x] `package.json` pins the SDK exactly: `"@anthropic-ai/claude-agent-sdk": "0.3.287"` — **no `^`**. A range would let an npm update move the protocol under a frozen Rust side; this is what `zed-industries/claude-code-acp` does and why.
- [ ] The install command in the package's own docs/scripts is `npm install --omit=optional`, and `node_modules/@anthropic-ai/claude-agent-sdk-*` is **absent** after it. Assert that in a test — a silently-bundled ~228 MB binary is the exact thing this constraint forbids.
  **Measured 2026-10-02, on this machine:** `npm install --omit=optional @anthropic-ai/claude-agent-sdk@0.3.287` yields 102 packages and a **51.3 MB** `node_modules` containing only `@anthropic-ai/claude-agent-sdk` and `@anthropic-ai/sdk` — no platform package. The platform binary it omits is **227.8 MB** on its own (`claude-agent-sdk-darwin-arm64`), so the flag saves ~4.5× the entire rest of the dependency tree, per platform, and the constraint is a one-flag change rather than a build step.
  **Not done as written (2026-10-03):** `--omit=optional` is used by `vendor-drift.yml`'s install step, but `packages/claude-host/package.json` has no install script and no test asserts the platform package is absent.
- [x] **Do not read that 51 MB as a cost — over half of it never executes.** The breakdown, measured: **11.0 MB** of `.d.ts` type declarations, **8.9 MB** of source maps, **7.4 MB** of `.ts` sources, and **~24 MB** of actual JS. npm ships all three of the first three and a Node process loads none of them. The largest single package is not the Agent SDK at all: `@anthropic-ai/sdk` is **17 MB**, `zod` 8 MB, `@modelcontextprotocol/sdk` 6 MB — and all three are **`peerDependencies`**, not dependencies. `claude-agent-sdk` itself is 5.2 MB and declares **zero** `dependencies`. Much of that 17 MB is `@anthropic-ai/sdk/resources/` (8.7 MB of generated client classes for endpoints the Agent SDK never calls).
      A measurement, not an action; nothing to do.
- [ ] **Bundle the host; do not ship the tree.** esbuild, minified, platform binaries external, measured 2026-10-02: **1.1 MB**, with `canUseTool`, `pathToClaudeCodeExecutable`, `settingSources`, the MCP client and zod all present in the output. So the honest shipping delta is ~1 MB against the 228 MB this constraint exists to exclude — **0.5%**.
  **The bundle was then executed, not just weighed** (the earlier draft only measured its size and said so). Importing it yields **27 real SDK exports** — `query`, `tool`, `createSdkMcpServer`, `forkSession`, `resolveSettings`, `prewarm`, `listSessions`, … — so tree-shaking removed the unused API resources without breaking the entry points, and bundling does **not** trip on a dynamic require here. The fallback (ship `node_modules` instead) remains cheap anyway: this repository's own `node_modules` is already **593 MB**, so even the unbundled tree is ~9% growth on an existing number, hard-linked from pnpm's store.
  **Not done (2026-10-03):** `package.json` has a `bundle` script naming `scripts/bundle.mjs`, and no such file exists in `packages/claude-host/`.
- [x] `frames.mjs` declares the vocabulary: `host/start`, `host/event`, `host/permission`, `host/answer`, `host/control`, `host/closed`. Reuse `cadre_plugin_ipc`'s framing (u32 BE json_len | u32 BE blob_len | json | blob).
      Done with different names: `METHOD` in `frames.mjs` is `start`/`input`/`control`/`close`/`event`/`closed` (and a server-sent permission request), on `cadre_plugin_ipc`'s framing as planned.
- [x] `host.mjs` reads a frame, dispatches, and writes frames back. No SDK call yet.

**Done when:** `node host.mjs` answers a handshake against a stub and the package resolves the SDK with no platform binary present.

## Task 2: `pathToClaudeCodeExecutable`, and the settings boundary

**Files:** modify `packages/claude-host/src/session.mjs`

- [x] Pass `pathToClaudeCodeExecutable` from the `host/start` frame. The host **never** resolves the path itself — the Rust side owns resolution (`CADRE_CLAUDE_PATH`, PATH search, npm-shim refusal) and that stays the single answer to "which claude".
- [x] Pass **`settingSources: []`**. This is a **security boundary, not a preference**: an ambient `~/.claude/settings.json` with `defaultMode: "bypassPermissions"` would switch off the approval gate the whole product is built on. The Rust crate default is `Some(vec![])` (`crates/cadre-claude-sdk/src/options.rs:110`) for this reason.
      Done: `packages/claude-host/src/session.mjs`. The `options.rs:110` citation above is to the crate #1182 deleted.
- [x] **Write the test that fails without it**: a settings file setting `bypassPermissions` is present, and the session still requests approval. This is the kind of property that is silently lost crossing a language boundary.
      Done: `test/session.test.mjs` (options) and `test/live.test.mjs` (real `claude`, skips without `CADRE_CLAUDE_PATH`).
- [x] Record in the code that `settingSources: []` does **not** disable everything: endpoint-managed policy always loads, and server-managed settings load when the session authenticates with an organization credential. The Rust side's protection was never total either — state the residual, do not claim it away.
      Done: the `session.mjs` module header.

**Done when:** a session started with a `bypassPermissions` settings file on disk still emits a permission request.

## Task 3: The permission bridge

**Files:** modify `packages/claude-host/src/session.mjs`

- [x] SDK `canUseTool` pushes `{ requestId, tool, input }` and **returns a promise it does not await internally** — the resolve is stored in a map keyed by `toolUseId`, exactly as the TS adapter did before the Rust port (`docs/superpowers/specs/2026-08-06-rust-engine-port-evaluation.md` §4.6 quotes the old `canUseTool`).
      Done, keyed by a host-minted `perm-<n>` id rather than `toolUseId` (`session.mjs`, `#onPermission`).
- [x] **No deadline on a pending permission.** An approval may arrive minutes later from another person on another machine; the Rust crate has a test asserting this (`#[tokio::test(start_paused = true)]`, a ten-minute advance). Port the test, not just the behaviour.
      Ported as a **250 ms real wait** (`test/session.test.mjs`, "does not expire a pending permission"), not a ten-minute virtual clock; that test's own comment says why.
- [x] `host/answer` settles the stored resolve.
- [x] CADRE's model is `allow`/`deny` × `once`/`session`; map onto the SDK's `PermissionResult`. **Checked, and it maps cleanly**: `PermissionResult` is `{behavior: 'allow' | 'deny', …}` with `updatedInput`/`updatedPermissions`/`toolUseID`, and `PermissionUpdateDestination` includes `'session'`, so `ApprovalScope::Once | Session` (`crates/cadre-adapter/src/types.rs:301`) lands on `updatedPermissions` with a destination. No information is lost. See §"What could break the one-day estimate" (Notes).

**Done when:** an approval round-trips against a scripted child, and a test asserts a pending request survives a wait longer than any host timeout.

## Task 4: The Rust adapter, spawning the host

**Files:** create `crates/cadre-adapter/src/claude_host/{mod,adapter,session}.rs`; **move** `codex_app_server/{client,protocol}.rs` to a neutral module (`jsonrpc/`); modify `crates/cadre-adapter/src/lib.rs`

- [x] `ClaudeHostAdapter` implements `AgentAdapter` (`crates/cadre-adapter/src/types.rs:606`): `id`/`vendor`/`capabilities`/`start`/`probe`/`executable`/`models`/`harvest`/`refresh_models`.
- [ ] **Move, don't rewrite, the transport layer.** `codex_app_server::{client,protocol}` is already vendor-agnostic — see §Reuse in Notes. Move it to `jsonrpc/`, fix the four `"the codex app-server …"` error strings, and have both drivers use it. Writing a second correlation layer is the most bug-prone part of this migration and it is the part that already exists.
      Mostly done: moved to `crates/cadre-adapter/src/jsonrpc/` and used by both drivers. **Not done:** `jsonrpc/client.rs` still says "the codex app-server …" in its error strings.
- [x] A `Transport` implementation over the host child's stdin/stdout — `send`/`recv`/`close`/`failure`. This is the only genuinely new transport code.
- [x] Spawn the host through `crate::…::node_runtime`'s resolution — the same path plugin services take. **A missing Node is now a refusal for a Claude spawn**, not just for plugins (this is the owner's "node is mandatory").
- [x] `executable()` reports the **machine's `claude`** path, not the host's: the Providers page asks which `claude` would run, and the answer is CADRE's resolver's.
- [x] Frames are `serde_json::Value`, relayed verbatim — do **not** parse `host/event` into a typed enum. That is what keeps the normalizer unchanged and what lets an unmodelled CLI shape pass through.
      Relayed as `Value` to `normalize_claude`; `claude_host/session.rs` additionally parses each message with `wire::Inbound::from_value` to feed the subagent tracker.

**Done when:** `start()` yields an `Events` stream the daemon consumes, against a stub host.

## Task 5: Map frames onto `AgentSession`

**Files:** modify `crates/cadre-adapter/src/claude_host/session.rs`

- [x] Implement the methods the current `ClaudeAdapter` session implements: `send`, `respond_permission`, `set_model`, `interrupt`, `stop`, `answer_question`, `apply`, `supports`.
- [x] Feed each `host/event` `Value` into the **existing** `normalize_claude(&Value)` (`crates/cadre-adapter/src/claude/normalize.rs:16`). It does not change.
- [ ] `subagents.rs` currently imports `cadre_claude_sdk::{ContentBlock, Message, SystemMessage}` (`crates/cadre-adapter/src/claude/subagents.rs:29`). Re-point it at the `Value` path — this is the one place the SDK's typed types leaked into the adapter.
      **Done differently:** the typed vocabulary moved to `crates/cadre-adapter/src/claude/wire.rs` and `subagents.rs` imports it from there; it was not re-pointed at the `Value` path.
- [ ] Capability-degrade rather than version-guess: an unknown/unsupported control subtype is a refusal, not a failure (`cadre-claude-sdk/src/error.rs`'s distinction). Read `capabilities` off the init message.
      Half done: the host answers an unknown control as `unsupported` (`test/session.test.mjs`). Nothing reads `capabilities` off the init message.

**Done when:** the adapter's existing tests pass against the host transport, unchanged.

## Task 6: Switch the registry

**Files:** modify `crates/cadred/src/adapters.rs:835`

- [x] `BridgedAdapter::new(Arc::new(ad::claude_host::ClaudeHostAdapter::new()), true)` — the `true` is `can_set_model`, which the host supports.
      Done in `crates/cadred/src/adapters.rs` (the constructor takes a script and a Node resolver).
- [ ] Run a real session end to end against the machine's `claude`.
      Not verifiable from the tree; left unticked rather than assumed.

**Done when:** a live session runs, `CADRE_CLAUDE_PATH` is honoured, and the Models page still harvests.

## Task 7: Drift detection — do not delete the crate before this

**Files:** modify `.github/workflows/vendor-drift.yml`

- [ ] The Rust crate's drift tooling is an asset this migration would otherwise throw away: the weekly live run, frozen fixtures, and `mutation-sweep.py` (which reverts each review fix and asserts a named test catches it). Port the discipline, not just the code path.
      **Not done:** the frozen fixtures and `mutation-sweep.py` were deleted with the crate in #1182 and have no counterpart in `packages/claude-host`.
- [x] Point the weekly job at the host: run its tests against `@anthropic-ai/claude-agent-sdk@latest` and against the current `claude`, and fail on a capability-set change.
      **Done.** `vendor-drift.yml` installs the SDK at `latest` and runs `test/live.test.mjs` against the current `claude`, gated by `assert-vitest-ran` with a floor and a `--require` per case — so a skip cannot read as green.
- [x] **Assert capability advertisement rather than comparing version strings** — the documented mechanism, and the thing that would have caught the `0.133`-vs-`0.147` defect the ACP spec's §1 records.
      **Done**, and the shape differs from this line's wording in a way worth recording. `wire.rs`'s `CAPABILITIES` is still checked by nothing, because the SDK does not surface that table — but the host asserts the **advertised `capabilities` array on `system/init`**, which is the mechanism this line asks for. Five synthetic cases cover the checker itself (`packages/claude-host/src/capabilities.mjs`), so the rule is exercised without a binary. An earlier version of this note said "asserts no capability", which the work above made false.

**Done when:** CI goes red when a control subtype or capability is removed. — **met**, with one accepted loss recorded in `wire.rs`'s header: the exact English wording of an unsupported-subtype refusal, which CADRE cannot see through the SDK.

## Task 8: Delete the old driver — **not one line, and the estimate was wrong**

> **Corrected 2026-10-03, after Tasks 1–7 were implemented and merged (#1177).** Everything below is
> measured against the tree as it stands, not predicted. The original text said "delete
> `crates/cadre-claude-sdk/`; delete `crates/cadre-adapter/src/claude/` after moving `normalize.rs`"
> and listed three checklist items. That was wrong about the size and wrong about the shape.

**What the original got right:** Task 7 must be live first. Deleting the crate without its
replacement drift probe removes the only thing that notices a vendor change.

**What it got wrong: it is not a deletion, it is a refactor of `claude/`.**

`crates/cadre-adapter/src/claude/` is **5,194 lines across six files**, and the new driver still
depends on **four** of them:

| file | lines | who still needs it |
|---|---|---|
| `executable.rs` | 336 | the host driver, **and `pty/adapter.rs`** — this is the `claude` resolver and it is not going anywhere |
| `normalize.rs` | 937 | the host driver's `normalize_with_subagents` — the same function the transcript mirror calls |
| `ambient_mcp.rs` | 983 | the host driver's `merge_mcp`; `cadre-adapter/tests/live_mcp_parity.rs` also imports it directly |
| `adapter.rs` | 2,387 | `AskedQuestions`/`answered_input`/`agent_question_data`/`stamp_mcp_origin`/`claude_availability` — and the last is used by `pty/adapter.rs` too |
| `subagents.rs` | 536 | the host driver's subagent tracking |
| `mod.rs` | 15 | the module's own exports |

So "delete `claude/` after moving `normalize.rs`" describes one file of five. The old `ClaudeAdapter`
and `ClaudeSdkSession` *are* deletable — but they are the parts of `adapter.rs` around the helpers,
and separating them is the work.

**And `cadre-claude-sdk` is reached from sixteen files outside its own crate**, counting only
non-comment lines — **44 references.** Ten of those files are *not* under `claude/` at all, and each
needs a home before the crate can go:

| file | refs | what it is |
|---|---|---|
| `cadre-adapter/src/providers.rs` | 5 | comments about `setting_sources`; nearest to free |
| `cadre-adapter/src/version.rs` | 3 | re-exports `CLAUDE_RECORDED_AGAINST` |
| `cadre-adapter/src/codex_app_server/contract.rs` | 3 | docs |
| `cadre-adapter/src/types.rs` | 2 | **`AdapterError::Claude`** — a variant of a shared error type wrapping `cadre_claude_sdk::ClaudeError`; the host driver never produces it |
| `cadre-adapter/src/models.rs` | 2 | docs |
| `cadre-daemon/src/ops.rs`, `cadre-protocol/src/{binding,builtin_models}.rs`, `cadred/src/{paths}.rs`, `cadred/tests/live_provider_auth.rs` | 1 each | docs, except `live_provider_auth.rs`, which constructs a `ClaudeAdapter` |

(Counted with `grep -vE ':\s*[0-9]+:\s*(///|//!|//)'`, so comments are excluded throughout. The two
under `claude/` hold most of the weight: `adapter.rs` 34, `normalize.rs` 14 — and both are files that
**survive**, which is the point: the dependency is concentrated in exactly the code the new driver
keeps.)

**Revised tasks:**

- [ ] Only after Task 7 is live.
      Task 7 was merged but is not complete (above); #1182 went ahead anyway.
- [x] **Split `claude/adapter.rs`**: move the helpers the new driver uses into a module that is not
      named for a driver (`claude/support.rs`, or fold them into the files they belong to), leaving
      `ClaudeAdapter`/`ClaudeSdkSession` isolated as the thing to delete. This is the bulk of the work
      — 2,387 lines to divide into "shared" and "the old driver".
      Done in #1182: `claude/support.rs`.
- [x] **Give `AdapterError::Claude` a home.** Either the variant goes with the crate, or it is
      re-pointed at a local error. It is the one reference in a *shared* type, so it cannot be
      worked around.
      Done in #1182: the variant went with the crate.
- [x] **Give `CLAUDE_RECORDED_AGAINST` a home** — `version.rs` re-exports it from the crate.
      Done in #1182: it points at `crate::claude::wire::RECORDED_AGAINST`.
- [x] Delete `ClaudeAdapter`, `ClaudeSdkSession`, `harvest_handshake`, `pump`, `claude_options` and
      the `cadre-claude-sdk` dependency; keep `executable.rs`, `normalize.rs`, `ambient_mcp.rs`,
      `subagents.rs`.
      Done in #1182.
- [x] Re-point `cadred/tests/live_provider_auth.rs`, which constructs a `ClaudeAdapter` directly.
      Done: it constructs a `ClaudeHostAdapter`.
- [ ] `cd crates && cargo test --workspace --locked --no-fail-fast` green.
      Claimed by #1182's commit message (4254 pass, 0 fail); not re-run for this status update.
- [x] `grep -rn "cadre_claude_sdk" crates/ --include='*.rs'` returns nothing.
      Done after the comment cleanup that followed #1182.

**Done when:** the workspace builds and tests with neither the crate nor the old `ClaudeAdapter`
present. **The `claude/` module still exists**, because four of its files are shared infrastructure
that two drivers and the PTY adapter all read.

**Estimate: half a day to a day**, and it is a mechanical-but-wide refactor rather than a deletion —
which is why it was not folded into #1177 at the end of an already-long change.

---

## Verification

- The adapter's existing tests, **unchanged**, against the new transport — the whole point of keeping `AgentAdapter` as the seam.
- `CADRE_CLAUDE_PATH` honoured end to end.
- A settings file setting `bypassPermissions` present → approval still requested (Task 2).
- A pending permission survives a wait longer than any host timeout (Task 3).
- `cd crates && cargo test --workspace --locked --no-fail-fast` and `pnpm test`.
- The Playwright e2e run, since `packages/client` drives the real binary out of process.

---

## Notes

### Reuse: the JSON-RPC layer is already vendor-agnostic

**Checked 2026-10-02, and it is the single biggest reason this is one day.** `codex_app_server/client.rs` looks Codex-specific by its path, but read it and it is not:

- `Transport` (`client.rs:18`) is an abstract `send`/`recv`/`close` over **`serde_json::Value`** — "a trait so a test can drive the whole session without a child process". Nothing Codex-shaped crosses it.
- `JsonRpcClient` (`client.rs:68`) does request/response correlation over that trait, with `ClientHandlers` for the two inbound shapes that are not answers.
- `JsonRpcMessage` (`protocol.rs:17`) is `Request`/`Notification`/`Response` — plain JSON-RPC, no Codex vocabulary.

The Codex coupling is **four error strings** (`"the codex app-server transport closed"` and so on) and no logic. So Tasks 4–5 move this pair to a neutral module and fix the strings, rather than writing a second correlation layer. **That removes the part of this migration that would otherwise have been the most bug-prone** — pending-request lifetime, cancellation-on-drop, transport-failure propagation — because that code is written and tested already.

It also gives Task 2's test its harness for free: `Transport` exists precisely so a session can be driven with no child process, which is how the permission tests run without a real `claude`.

### What I researched, and what decides the design

- **The SDK bundles its own `claude`.** `@anthropic-ai/claude-agent-sdk@0.3.287` declares eight `optionalDependencies` (`…-darwin-arm64`, `…-win32-x64`, `…-linux-x64-musl`, …). `--omit=optional` is what prevents it. `pathToClaudeCodeExecutable` is the documented override, and the docs state the failure mode without it: `Native CLI binary for <platform>-<arch> not found`.
- **SDK and bundled CLI are version-locked by patch number** (SDK v0.3.191 ↔ CLI v2.1.191). There is **no blanket compatibility matrix** — only per-feature minimums, and the docs push capability advertisement over version comparison. This is why "always match the machine's version" is not a viable policy: the user's `claude` updates itself in place, so any pin is stale by construction.
- **Zed** (`zed.dev/blog/claude-code-via-acp`, `zed.dev/blog/codex-is-live-in-zed`) invokes **neither** CLI directly. It spawns an ACP adapter per vendor: `zed-industries/claude-code-acp` (Agent SDK, pinned exactly) and `codex-acp` (**`codex app-server`**, no SDK). CADRE's Codex driver already does the second, which is why Codex is out of scope here.
- **`jetbrains-cc-gui`** loads the SDK on demand from `~/.codemoss/dependencies/`, defaults to the SDK's bundled CLI, and exposes `pathToClaudeCodeExecutable` from a `CLAUDE_CODE_PATH` the daemon sets. It also has an error matcher for `Native CLI binary for claude-agent-sdk not found` — the same bug CADRE hit and documented in `crates/cadre-adapter/src/claude/executable.rs`. It does **no** Claude version check; for Codex it uses a minimum-version gate.
- **CADRE already solved the hard part.** `crates/cadre-adapter/src/claude/executable.rs` records that the SDK "has **no `PATH` fallback**", that the packaged engine died on exactly that, and that the platform binary is large relative to the whole app. The resolver it built is what this plan keeps.
  **Reproduced 2026-10-02, and the SDK's own error names this plan's fix.** Running `query()` from an `--omit=optional` install — so there is no bundled binary, and no API call is reached — fails with:

  ```
  Native CLI binary for darwin-arm64 not found. Reinstall
  @anthropic-ai/claude-agent-sdk without --omit=optional, or set
  options.pathToClaudeCodeExecutable.
  ```

  So the two halves of this plan's central decision are confirmed by the vendor's own message: `--omit=optional` is what removes the binary, `pathToClaudeCodeExecutable` is the supported way to supply another, and **there is no `PATH` fallback** — which is exactly why CADRE's resolver, not the SDK's, must own "which claude".

### What could break the one-day estimate

Named so it is a decision, not a discovery. **Three of the four were then checked against the SDK's
shipped type definitions (`@anthropic-ai/claude-agent-sdk@0.3.287`, `sdk.d.ts`) and all three
resolve** — so the one-day estimate is not resting on an assumption about the vendor's surface.
Each entry says what was found and what is still unproven.

1. **Session resume on takeover — RESOLVED.** The Rust options drive mirror/takeover with
   `--resume` / `--fork-session` / `--resume-session-at`
   (`crates/cadre-adapter/src/claude/adapter.rs:1306`), and the SDK exposes all three as first-class
   options: `resume?: string`, `forkSession?: boolean`, `resumeSessionAt?: string`. This was the
   risk most likely to turn the work into a design question, and it is a mapping.
   *Still unproven:* that they behave identically across a fork mid-transcript — the types say the
   options exist, not that the semantics match.
2. **`canUseTool` parity — RESOLVED, and richer than needed.** `CanUseTool` is
   `(toolName, input, options) => Promise<PermissionResult | null>` — the same async
   request/response-by-correlation-id shape the Rust crate implements, which is exactly why the
   boundary is bridgeable at all (`2026-08-06-rust-engine-port-evaluation.md` §4.6 corrected this
   point). `PermissionResult` is `{behavior: 'allow' | 'deny', …}` with `updatedInput`,
   `updatedPermissions`, `toolUseID` and `decisionClassification`. CADRE's `ApprovalScope` is
   `Once | Session` (`crates/cadre-adapter/src/types.rs:301`), and the SDK's
   `PermissionUpdateDestination` includes `'session'` — so `once`/`session` maps onto
   `updatedPermissions` with a destination, and **no information is lost in the port**.
3. **The model harvest — RESOLVED.** `refresh_models` runs a `claude` for its handshake alone
   (`AgentAdapter::refresh_models`). The SDK has `supportedModels(): Promise<ModelInfo[]>` and
   `initializationResult(): Promise<SDKControlInitializeResponse>`, both on the `Query` object, so
   the standalone path exists without inventing anything.
4. **Packaging — NOT checked, and it is now the largest remaining unknown.** The host must ship in
   the Tauri bundle and be found the way `plugins/*/dist` is.
   `packages/client/scripts/build-plugin-packages.mjs` is the precedent — plumbing, but plumbing
   that has bitten before (the `plugins/` submodule's missing `dist`, and the "no package on this
   machine provides…" failure mode that reads like a routing bug).

**What the verification does and does not prove.** It proves the SDK's *surface* covers what CADRE
needs: the option names exist, the shapes map, nothing is missing a method. It does **not** prove
runtime behaviour — no host was written and no session was run. That is Task 1's job, and the
distinction is the same one `cadre-claude-sdk`'s own docs draw between a green `cargo test` and
`tests/live.rs`.

So the honest position: the estimate is better grounded than when this plan was first written, and
the one item that could still move it is packaging (§4), not the protocol.

### Not in scope

- **Bundling Node.** Still system-or-downloaded, unchanged.
- **Making Node a hard requirement for *everything*.** This plan only makes a **Claude spawn** refuse without Node. The rest is already true (`cadred/src/node_runtime.rs`).
- **Codex.** Untouched and deliberately so: it already spawns `codex app-server` directly, the same shape Zed uses.

### Open question for the owner

The plan points the SDK at the **machine's `claude`**. The alternative — let the SDK use its bundled copy — is what cc-gui defaults to, and it makes version skew structurally impossible (both halves move together on one `npm install`). It costs a 272 MiB binary per platform in the bundle and means the user runs a *second* Claude Code that does not receive their `claude` updates. **This plan assumes the machine's copy wins**, on the owner's stated constraint; if that constraint was about disk rather than about which binary runs, the bundled route is less code (Tasks 2 and 4 both shrink).
