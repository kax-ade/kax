# Native subagents: the agent's own children, read-only, beside the chat

**Date:** 2026-09-03
**Supersedes:** `2026-09-02-subagents-design.md` (CADRE-managed subagents — withdrawn, see §1)
**Scope:** `packages/protocol`, `crates/cadre-adapter`, `crates/cadre-daemon-support`, `crates/cadre-daemon`, `crates/cadred`, `packages/client`

## 1. What changed, and why

Yesterday's design made a subagent a session a *person* starts from a chat. That is not what a
subagent is in either vendor. When Claude Code fans out it calls its own `Agent` tool and writes
each child to `<project>/<sessionId>/subagents/agent-<agentId>.jsonl`; when Codex fans out it calls
`spawn_agent` and writes the child as an ordinary rollout with `thread_source: "subagent"`. Those
are the subagents people mean, they exist in every mode CADRE runs (mirror, PTY, SDK), and CADRE
currently **refuses** every one of them at discovery and misses current Claude's `Agent` tool on the
board (it matches only the old name `Task`).

So the CADRE-managed spawn path goes: `+ Claude`/`+ Codex`, `controller.spawnSubagent`,
`SessionSpawn.parentSessionId`, the daemon's inherit-from-parent branch, the `session_meta` parent
column's writers. What stays is everything that fits a native child exactly: `SessionSummary.
parentSessionId`, the `cadre-subagent:` reference pane in buddy mode's right group, the strip under
the board, the previewer's list, and the sidebar rule.

**A native child is read-only.** No vendor offers a channel from outside the agent into a running
subagent: Claude's control protocol has `stop_task` but no "send input to task"; cross-session
messaging routes replies to a session's main conversation; there is no `--resume <agentId>`; Codex
drives children only through `spawn_agent`/`wait_agent`/`close_agent`. In PTY mode the person has
the real TUI and its `/tasks` panel, which is the one place typing into a subagent exists. CADRE
does not fake a channel it does not have.

The daemon-side `SessionSpawn.parentSessionId` was the field a future **MCP server** would use to
let an agent spawn CADRE sessions on other machines and vendors. It is removed with the rest rather
than left as dead surface, and this note records that it comes back with that server, not by
accident.

## 2. Model

### 2.1 A child is a mirror session with a parent

A native subagent transcript is adopted by discovery like any other transcript and becomes a
session whose summary carries `parentSessionId`. Everything a mirror has, it has: attach, history,
archive, `done`, rename, presence. Three things it does not have, all gated on
`parentSessionId !== undefined` **and** `Origin::Discovered`:

- **No awaken / take-over / input.** `awaken` refuses beside the D12 gate, for every vendor: a
  subagent transcript has no resumable native thread of its own. `takeover` routes through `awaken`
  and is refused by the same line. The refusal says where to go: *"a subagent is driven by the agent
  that started it — steer it from the parent chat"*.
- **No sidebar row** while its parent is in the roster (`topLevelSessions`, unchanged).
- **No liveness of its own.** No probe knows a subagent. `state` stays `dead` (which for a mirror
  means "readable, nothing of ours executing it"); *running* is a fact about the parent's tool call
  and is derived on the client (§2.4).

### 2.2 Locating a child

**Claude** — `locate_claude` stops refusing `isSidechain: true`. When the first `cwd`-bearing record
is a sidechain root (`parentUuid: null`, `agentId` set), the file is a subagent transcript:
`session_id` = filename stem (`agent-<agentId>`), `parent_session_id` = the record's `sessionId`
(cross-checked against the path's `<sessionId>/subagents/` component; the record wins if they
differ, since the path can be moved), `parent_tool_call_id` = `toolUseId` from the sibling
`agent-<agentId>.meta.json` when present. `resume_id` is left equal to `session_id` as for every
Claude mirror; the awaken gate is what makes it unreachable.

**Codex** — `locate_codex` stops refusing `thread_source: "subagent"`. `parent_session_id` =
`payload.source.subagent.thread_spawn.parent_thread_id`. There is no parent-side call id in the
child; the join goes the other way (§2.4). The `originator: "cadre"` exemption is unchanged: a
child of a CADRE-spawned Codex session inherits the originator and is adopted like any child.

`MirrorLocation` (both copies — `cadre-adapter` and `cadre-daemon-support`) gains
`parent_session_id: Option<String>` and `parent_tool_call_id: Option<String>`; `cadred`'s
`VendorLocator::locate` copies them across; `register_deferred_mirror` takes them; and
`discovered_summary` stamps `parent_session_id` on the row — *this* is now the only writer of that
field, so `session_meta`'s copy and `set_parent` are removed.

**Parent id resolution.** A Claude child names its parent by Claude session id, which is the
parent's CADRE session id in both the mirror case (filename stem) and the SDK case (CADRE passes its
own id as `--session-id`). A Codex child names a *thread* id; a CADRE-spawned Codex parent has a
different session id, so `register_deferred_mirror` resolves: if a session's native id equals the
parent thread id, `parentSessionId` is that session's id; otherwise the thread id (the mirror
parent's session id). Resolved once at registration — a child appears after its parent by
construction.

**Claimed parents.** `is_claimed` is checked on the *child's* id and stays that way: a child of a
CADRE-spawned parent has no other representation, so it is adopted — that is the SDK-mode case the
whole feature exists for. The parent's own transcript stays claimed and skipped as before.

### 2.3 The cache remembers refusals, so it learns a rule version

`mirror_entry` caches `locate` verdicts by `(size, modified_ms)`, refusals included, and nothing
re-locates a file at unchanged size. Every subagent file on a machine that has run CADRE is cached
as refused and would stay so. So `mirror_entry` gains:

- `parent_session_id TEXT`, `parent_tool_call_id TEXT` — the new fields must survive a cache hit;
- `rules INTEGER` — the locator rules version, `LOCATE_RULES = 2` from this change. `fresh()`
  requires equality; rows written before the column (NULL) and rows from an older version are
  re-located once. One additive `MIGRATIONS` entry each; `MirrorEntryRecord` grows the three fields.

Cost: one re-read of every previously refused file on the first boot after upgrade (~1,500 files,
~28 s cold on the machine the cache was measured on) — the same cold boot a fresh install pays.

### 2.4 Tail and title

**Claude tail.** `ClaudeThread` treats a thread whose first record is a sidechain root as living
*in* that lane: the lane becomes the thread's main lane, so no `subagent_start` marker is emitted for
a file that is nothing but that subagent, and `claude_first_prompt` — which skips subagent lanes —
sees the child's brief as its first prompt. Inline (legacy) sidechains in a main transcript are
unchanged.

**Titles.** `claude_title` on a subagent file reads the sibling `.meta.json` first: `description`,
else `agentType`; then the existing tiers (the brief's first line). `codex_title` is unchanged — a
child's first user message is the parent's brief, which titles it well. Both sit at the
*derived-title* tier: a person's rename still wins.

**Tool results carry the child's id.** The Claude transcript normaliser adds `agentId` to a
`tool_result` event's data when the record's `toolUseResult.agentId` is set. The Codex normaliser
already passes `spawn_agent`'s output (`{"agent_id": …, "nickname": …}`) through as `output`.

### 2.5 Client: one join, three surfaces

`board.ts` learns the current tool names and becomes the join point:

- A row starts on a `tool_call` named `Task` **or `Agent`** (Claude) or `spawn_agent` (Codex), and
  ends on its `tool_result` — or, for Codex, on a `close_agent` whose `target` is the row's agent id.
  Label: `input.description ?? input.subagent_type` (Claude), the first line of `input.message`
  prefixed by the output's `nickname` when known (Codex).
- Each row learns its **child session id**: Claude `agent-${data.agentId}` from the result, else the
  child summary whose `parentToolCallId === toolCallId`; Codex `agent_id` parsed from the result
  output. `SubagentRow.sessionId?: string`.
- `childrenOf(sessions, parentId)` (was `subagentsOf`) stays the roster-side list; a new
  `joinSubagents(board, children)` marks each child `running` iff a board row for it has no result.

Surfaces:

- **`AgentBoard`**: a row with a `sessionId` is a button that opens the child; the rest of the
  board is unchanged.
- **`SubagentStrip`** (under the board): the roster's children of this chat that are *running* by
  the join, each opening the child. No start buttons. Hidden when nothing is running. Shown inside
  a child's own pane too — nested children are real.
- **`PreviewEmpty`**: every child, running or finished, newest first, as today.
- **The child pane** (`cadre-subagent:` reference): `SessionPanel` renders the transcript and, in
  place of the composer, a one-line notice — *"A subagent of «parent». It is driven by the agent
  that started it and is read-only here."* — with the parent's name as a link that focuses the
  parent. The take-over button, the resume text and the model picker are not rendered for a session
  with `parentSessionId`.

### 2.6 Removed

Client: `SubagentStrip`'s buttons and `subagentSpawning`, `controller.spawnSubagent`,
`pendingSubagentSpawns`, `SessionState.subagentSpawning`, the `subagents.start*`/`unavailable`/
`starting` strings. Protocol: `SessionSpawn.parentSessionId`. Daemon: the parent check and
inheritance in `spawn`, `StartParams.subagent_of`, `session_meta.parent_session_id`'s record field
and `set_parent` (the column stays in the schema, unused — an additive migration is never
withdrawn). `subagentsToOpen` and the shell effect stay: the board and strip open children through
the same `openSubagent` seam, and a child that lands while its tab is requested still needs the
queue.

### 2.7 Edges

| Case | Behaviour |
|---|---|
| Child discovered before its Codex parent's native id is known | `parentSessionId` = thread id; the mirror parent's session id equals it, so the link holds; only a CADRE-spawned parent could differ, and it registers before it spawns anything |
| Subagent of a subagent | Adopted with the child as its parent; nests naturally in strip and previewer |
| Parent transcript deleted, children remain | Children keep `parentSessionId`; `topLevelSessions` lists them at top level so they stay reachable |
| Person sends input to a child | Refused by `awaken` with the steer-from-parent sentence; the client never offers the composer in the first place |
| `session.rename` / `setDone` on a child | Allowed — metadata, not execution |
| Old daemon, new client | No `parentSessionId` anywhere; children stay refused; the board still gains the `Agent` name |
| New daemon, old client | Children appear as ordinary dead mirrors in the sidebar; opening one shows a transcript; awaken is refused with a sentence the old client shows as a plain refusal |

## 3. Testing

Every behaviour has a test that fails without the change.

**Adapter (`cadre-adapter`)**: `locate_claude` adopts a sidechain-root file with the parent from the
record and `toolUseId` from the sidecar, still refuses nothing else it refused; `locate_codex`
adopts a `thread_source: "subagent"` rollout with `parent_thread_id`; `ClaudeThread` on an
all-sidechain file emits no marker and yields the brief as first prompt; `claude_title` prefers the
sidecar `description`; the transcript normaliser puts `agentId` on the `tool_result`.

**Daemon-support**: `mirror_entry` round-trips the two parent fields and re-locates a row whose
`rules` is NULL or old; a pre-column database upgrades.

**Daemon (`tests/subagents.rs`, rewritten)**: a registered child mirror carries `parentSessionId`;
a Codex child under a CADRE-spawned parent resolves to the parent's session id; `awaken`,
`takeover` and `session.input` on a child are refused with the steer sentence; `spawn` no longer
reads a parent (the field is gone from the type — compile-time).

**Client**: `board.ts` matches `Agent` and `spawn_agent`, closes a Codex row on `close_agent`, and
attaches the child session id both ways; `joinSubagents` marks running; `SubagentStrip` lists only
running children and has no buttons; `AgentBoard` rows with a session open it; `SessionPanel` shows
the read-only notice and no composer/take-over for a child; `PreviewEmpty` unchanged tests pass.

**Scenarios + e2e**: `buddy-subagents-strip`, `buddy-subagent-open`, `buddy-subagents-preview`
re-seeded with native children (a Claude `Agent` call + child, a Codex `spawn_agent` call + child);
the child pane asserts no composer and the notice; the board row click opens the child.

## 4. Out of scope

- Stopping a subagent (`stop_task`) from CADRE — the one write the SDK allows; a later increment.
- The MCP server that lets an agent spawn CADRE sessions (§1).
- Codex `agent_nickname` as a title tier; `send_input`/`wait_agent` rows on the board.
- Rendering the parent's `SendMessage` to a child inside the child's pane.
