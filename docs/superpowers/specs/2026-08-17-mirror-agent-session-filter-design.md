# Filtering Agent-Generated Sessions Out of the Mirror — Design

**Date:** 2026-08-17
**Status:** Design v1. Implemented by the branch that carries this document.
**Components touched:** `adapter` (both vendors, TypeScript and Rust), `cadred` (discovery memo, TypeScript and Rust). Not `protocol`, not `relay`, not `desktop`.
**Companion docs:** `2026-06-08-phase2-readonly-mirror-design.md` (the feature this corrects), `2026-08-06-mirror-indexing-footprint-design.md` (the LRU cap and freshness window this interacts with).

Every count in §1 and §2 is measured on this machine (Windows 11) against the real
`~/.claude/projects` and `~/.codex/sessions` trees on 2026-08-17, unless labelled otherwise.

---

## 1. The finding

The GUI's session roster lists transcripts that neither `claude --resume` nor `codex resume`
will offer, because they were written by *subagents* and other non-interactive runs rather
than by a human at a prompt. On this machine they are the **majority** of what discovery
adopts.

Mirror discovery walks every `*.jsonl` at any depth under each vendor root
(`packages/daemon/src/mirror-discovery.ts:331` `findJsonl`; Rust twin
`crates/cadre-daemon-support/src/mirror/walk.rs:37` `find_jsonl`). The only per-file content
filter is `locate()` in the adapters, and it asks one question: does the first line parse and
carry a non-empty `cwd`?

Subagent transcripts answer yes.

### 1.1 Claude

Claude Code 2.1.x writes Task-tool subagent transcripts to
`~/.claude/projects/<slug>/<sessionId>/subagents/agent-*.jsonl`.

| | count |
| --- | --- |
| real top-level transcripts under `~/.claude/projects` | 472 |
| `subagents/agent-*.jsonl` files | **727** |
| total `*.jsonl` a recursive walk finds | 1,199 |

Restricted to the 24-hour freshness window that governs adoption: **51 fresh subagent files
vs 37 fresh real transcripts.** Agent files are not a long tail, they are the larger half of
what the daemon actually lists, and with `DEFAULT_MAX_LISTED_MIRRORS = 200` they can evict
real sessions from the roster.

The entries are also **broken, not merely noisy**. `locateClaude` derives `sessionId` from the
filename stem, so a subagent transcript registers as `agent-a13d7d4d65bcbe021` and its
`resumeId` is the same string. That is not a session id `claude --resume` accepts, so
take-over on one of these rows cannot succeed.

The codebase already documented the directory and never acted on it —
`packages/adapter/src/claude-tail/thread.ts:32`:

> Claude Code 2.1.x writes them to `<session>/subagents/agent-*.jsonl` rather than inline.

That knowledge lives at the normalization layer, which never runs for a file discovery
refuses to adopt in the first place.

### 1.2 Codex

Codex rollouts carry three discriminators in the `session_meta` first line: `originator`,
`source`, and `thread_source`. Across 955 pre-existing rollout files (every file classified
exactly once; the two probe sessions of §2 are excluded and listed there):

| originator | source | thread_source | count |
| --- | --- | --- | --- |
| `codex_cli_rs` | `mcp` | — | 370 |
| `codex_exec` | `exec` | `user` | 291 |
| `codex-tui` | — | `subagent` | 185 |
| `codex_sdk_ts` | `exec` | `user` | 41 |
| `codex-tui` | `cli` | `user` | 25 |
| `codex_sdk_ts` | — | `subagent` | 21 |
| `codex_cli_rs` | — | `subagent` | 15 |
| `codex_exec` | — | `subagent` | 7 |

`codex resume --help` states the intended semantics rather than leaving us to infer them:

```
--include-non-interactive
        Include non-interactive sessions in the resume picker and --last selection
--all
        Show all sessions (disables cwd filtering and shows CWD column)
```

So upstream's default view is *interactive* sessions. Of 955 files, **25** are interactive
CLI sessions and **228** are subagent threads.

---

## 2. Measured discriminators

Both rules were validated against every file on disk before being chosen.

**Claude — `isSidechain: true` on line 1.**

| | result |
| --- | --- |
| subagent files matched | **727 / 727** |
| real transcripts matched (false positives) | **0 / 472** |

Perfect separation, and the field sits on the line `locate()` already reads. A path-shaped
test (`parent directory is named subagents`) was considered and rejected: it is Claude-only,
it breaks if the vendor renames the directory, and it cannot see inlined sidechains.

**Codex — `thread_source` and `source`.** `thread_source: "subagent"` marks agent-generated
threads (228 files). `source` marks the invocation mode; `exec` and `mcp` are the
non-interactive ones.

**Codex — what CADRE's own adapters write.** Measured by driving `codex app-server` through
the same handshake `packages/adapter/src/codex-app-server/adapter.ts:60-90` performs
(`initialize` → `initialized` → `thread/start` → `turn/start`) and reading the rollout it
persisted:

```
"originator":"cadre-probe"   "source":"vscode"
```

Two consequences, both load-bearing:

1. **`codex app-server` writes `source: "vscode"`, not `exec` or `mcp`.** CADRE's primary
   Codex adapter is therefore untouched by the rule below.
2. **`originator` is taken from `clientInfo.name` in the `initialize` request.** The probe
   sent `cadre-probe` and got it back; the shipping adapter sends `{ name: "cadre" }`
   (`adapter.ts:65`). CADRE-spawned Codex sessions are therefore **already stamped
   `originator: "cadre"` today**, with no change required.

`CODEX_INTERNAL_ORIGINATOR_OVERRIDE` exists in the binary and was confirmed to work
(`codex exec` under it persisted `"originator":"cadre_probe"`), but it is named internal and
is not needed; the design does not use it.

A further measured detail: a `thread/start` with no turn writes **no rollout file at all**.
An app-server thread only reaches the mirror once it has content.

The two probes persist in this machine's history and are excluded from the §1.2 table:
`cadre_probe | exec | user` (the env-var check) and `cadre-probe | vscode | —` (the
app-server handshake).

---

## 3. Decision

Filter in `locate()`. Not in the directory walk, not in the manager, not in the client.

- **Not the walk.** Pruning `subagents/` directories is cheaper but path-shaped, Claude-only,
  and useless for Codex, whose non-interactive rollouts sit in the same date directories as
  interactive ones.
- **Not the manager or the client.** A rejected file would still consume a `locate()` and an
  LRU slot, and two consumers of the same roster would have to agree on the rule.
- **`locate()`.** It already reads the first line, already returns `null` to reject, is the
  one seam both vendors share, and already has tests on both sides.

### 3.1 The rules

**Claude** — reject when the first line has `isSidechain === true`.

**Codex** — evaluate against the `session_meta` payload:

```
reject if thread_source == "subagent"    // unconditional
keep   if originator == "cadre"          // CADRE never hides its own sessions
reject if source == "exec" or "mcp"
keep   otherwise                          // cli, vscode, unknown, absent
```

**The subagent check is unconditional, and the ordering matters.** A subagent thread inherits
its parent's originator — the §1.2 table shows subagent rows under *every* originator — so a
CADRE session that spawns one produces `originator: "cadre"` on an agent-generated rollout.
Putting the keep-list first would reintroduce precisely the bug this document is about, for
CADRE's own sessions. The originator exception is about the **transport** CADRE drives, not
about what kind of thread it is. (Found by Codex review; the first draft had it wrong.)

The Codex rule is deliberately **allowlist-negative**: it rejects only positively identified
non-interactive markers and keeps anything unrecognized. Two reasons, both concrete. Rollouts
written before these fields existed keep working. And a future `source` value — `vscode` was
one, discovered only by measurement — is kept rather than silently disappearing from the
roster.

The `originator == "cadre"` clause is redundant today, because `source: "vscode"` would be
kept anyway. It is stated explicitly so the property survives a future adapter that switches
to an exec-shaped transport.

### 3.2 What this deliberately does not do

- **No cwd scoping.** `claude --resume` and `codex resume` both scope to the current
  directory by default. CADRE is deliberately machine-wide and groups by project in the GUI;
  matching upstream here would break the product.
- **No opt-in toggle.** An `includeAgentSessions` flag would touch protocol, daemon config,
  and the GUI, turning a bugfix into a feature. Filed as a follow-up instead.
- **No change to `packages/cli/`.** Untracked working-tree scratch on this machine; the
  bundled `dist-engine` is build output and is never hand-edited.

### 3.3 Known limitation

The secondary `codex-sdk` adapter produces `originator: codex_sdk_ts`, `source: exec`, so its
sessions are rejected. This only matters after a daemon restart, because `claimedNativeIds`
is in-memory and a live daemon already excludes its own sessions from the mirror
(`packages/daemon/src/manager.ts:1120` `isClaimed`). Fixable by setting the override env var
on that adapter; not done speculatively.

---

## 4. The cost of rejecting, and the memo

`adopt()` returns on a null `locate()` without recording anything
(`mirror-discovery.ts:267-279`):

```ts
private async adopt(source, path, size, modifiedMs, now) {
  const loc = await source.locate(path);
  if (!loc) return;                          // <- nothing remembered
```

A tracked file is visited cheaply forever after, but a **rejected** file is re-opened and
re-parsed on every 15-second sweep and on every watcher event. Today the 51 fresh subagent
files are adopted once; after this change they would be rejected repeatedly. The fix must not
trade a roster bug for a steady-state I/O bug.

**Add a rejection memo to `MirrorDiscovery`:** `rejected: Map<path, {mtimeMs, size}>`.
`visit()` skips a path whose recorded mtime **and size** both still match; any change to
either clears the entry and the file is reconsidered.

Keyed on a pair rather than a bare `Set` for two reasons: a file that legitimately changes
shape must not stay suppressed forever, and a memo that can never release an entry is a
second unbounded structure alongside `claimedPaths`.

**Size is in the key because mtime alone cannot see a completing write.** A transcript whose
first line is half-written parses to nothing, so `locate()` refuses it; if the rest of that
line lands inside the same millisecond, the mtime does not move. Before the memo the next
sweep simply retried and adopted it. Keyed on mtime alone it would stay invisible for as long
as the file then sat still — trading a roster bug for a rarer, worse one. (Found by Codex
review.)

Placement and lifetime, stated precisely because both are easy to get subtly wrong:

- The lookup goes in `visit()` **after** `safeStat` (it needs the mtime) and **after** the
  `tracked` branch, immediately before the freshness check. A path whose memo entry matches
  `info.mtimeMs` returns without calling `adopt()`; any other mtime deletes the entry and
  falls through.
- The entry is written in `adopt()` at the point `locate()` returns null — the one place that
  knows a rejection happened.
- Pruning happens in `scanOnce()`, on two conditions: the path was not seen by the sweep (it
  is gone), **or** its recorded mtime is now outside the freshness window. The second is what
  actually bounds the map. Paths enter `seen` before `visit()` evaluates freshness, so a
  seen-only prune would retain every refused file that still exists on disk, not just the
  fresh ones — and a stale path costs nothing to forget, because `visit()` returns at the
  freshness check before it would ever consult the memo. `scanPaths()` (the watcher path)
  must **not** prune, because it visits a subset by definition. (Second condition found by
  Codex review.)

---

## 5. Testing

Every existing Codex fixture uses `originator: "codex-tui"` with no `source`
(`mirror-discovery.test.ts:34`, `codex-tail/locate.test.ts:18`, `mirror/tests.rs:178`, and
three more). Under the allowlist-negative rule they are all still accepted — which is the
right regression property, and also means **the existing suite cannot prove this fix works**.
Each new test below must be observed failing before the change and passing after.

**Adapter, `locate()`:**

- Claude: a first line with `isSidechain: true` is rejected; the same line without it is accepted.
- Codex: `thread_source: "subagent"` rejected; `source: "exec"` rejected; `source: "mcp"` rejected.
- Codex: `source: "cli"` accepted; `source: "vscode"` accepted; a payload with neither field accepted.
- Codex: `originator: "cadre"` accepted **even with** `source: "exec"` (the keep-list overrides).
- Codex: `originator: "cadre"` **with** `thread_source: "subagent"` is still rejected.
- Both: a first line of bare `null` is refused, not thrown on. `JSON.parse("null")` succeeds
  and the field access that follows throws — outside the `try`, so it would reject the whole
  sweep rather than one file. Rust needs no guard (`Value::Null.get(..)` is `None`) but gets
  the same test for parity. This was a live defect in the Codex locator before this change.
- Discovery: a refused path that grows without its mtime moving is reconsidered.

**Discovery:**

- A Claude root holding one real transcript plus one `<session>/subagents/agent-*.jsonl` lists exactly one session.
- A Codex root holding one interactive and one `source: exec` rollout lists exactly one session.
- Memo: a rejected path is `locate()`d once across two sweeps, and again after its mtime moves.

Mirrored in `crates/cadre-adapter/src/{claude_tail,codex_tail}/mod.rs` and
`crates/cadre-daemon-support/src/mirror/tests.rs`, per the port's standing no-behavioral-drift
rule (`crates/cadre-daemon-support/src/mirror/mod.rs:76-78`).

---

## 6. Files

| file | change |
| --- | --- |
| `packages/adapter/src/claude-tail/locate.ts` | reject `isSidechain: true` |
| `packages/adapter/src/codex-tail/locate.ts` | reject subagent / `exec` / `mcp`, keep `originator: "cadre"` |
| `crates/cadre-adapter/src/claude_tail/mod.rs` | Rust twin |
| `crates/cadre-adapter/src/codex_tail/mod.rs` | Rust twin |
| `packages/daemon/src/mirror-discovery.ts` | rejection memo |
| `crates/cadre-daemon-support/src/mirror/mod.rs` | rejection memo |
| the five test files named in §5 | new cases |

---

## 7. Follow-up

An opt-in "show agent sessions" view, matching `codex resume --include-non-interactive`.
Requires a daemon config key, a protocol field on the list request, and a GUI control. Filed
separately; explicitly out of scope here.
