# The `/` menu everywhere: drafts, sleeping sessions, and arguments

Follows `2026-09-04-slash-command-menu-design.md`, which built the menu for a live session. This
spec closes the three gaps a reader met when they typed `/` and nothing useful appeared.

## 1. What was measured

Reported: "`/` cannot open a dropdown in the chat box; it should show and select available commands
like `@` does, and complete a command's arguments." Reproduced against the real `cadred`
(`crates/target-unlocked`, built from `3249dfa6`) with the GUI served by the same vite server the
desktop dev build loads:

| composer | what `/` does today | why |
|---|---|---|
| a chat spawned from the GUI, attached at `created` | opens, offers **6** rows — CADRE's own | the daemon replies `session.commands` on attach *before* claude's `initialize` has answered, and the re-advertisement that should follow never fires (§2) |
| the same chat, attached 40 s later | opens, offers **42** rows (6 + 36 vendor) | the handshake has landed; a fresh attach reads the live snapshot |
| a dead mirrored chat (transcript on disk, no process) | opens, offers 6 | a mirror has no agent to harvest from |
| the new-chat draft (`DraftPanel.tsx`) | **nothing** — no menu of any kind | a plain controlled `<textarea>`; neither typeahead is mounted |
| any composer, after `/goal ` | menu closes | the design stops at the name; arguments are display-only hints |

So typing `/co…` in a fresh chat matches nothing and the menu closes, and typing `/` in a draft does
nothing at all — which is what "cannot open a dropdown" looks like from the chair.

## 2. Defect: the re-advertisement rides only on agent events

`State::on_agent_event` (`state.rs:1704`) is the one place `Session::commands_pending()` is polled.
The claude adapter fills `VendorCommands` in a **detached** harvest task when `initialize` answers
(`claude/adapter.rs:367`), milliseconds after the two status events a spawn emits — and then the
agent says nothing until the reader's first turn. The revision has moved; nobody looks.

**Fix (adapter side).** After `commands.set(...)` in that task, emit one status event through the
session's sink: `{ "phase": "vendor_commands", "count": n }`. It travels the numbered stream like
`spawned` and `vendor_version` do, reaches `on_agent_event`, and the existing `commands_pending`
check does the rest. One line, and it uses the mechanism the daemon already trusts rather than a
second notification channel. The client's log-level rows learn the phase's label; nothing else
changes. The ACP driver is unaffected: `available_commands_update` *is* an agent event already.

**Test that fails without it:** `crates/cadre-daemon/tests/commands.rs` — a fake agent that
advertises *after* the session is running and then emits nothing must still produce a second
`session.commands` broadcast. `testing.rs::advertise_commands` exists for exactly this; the case
today only passes because the test then fires an event.

## 3. Disk harvest: what a vendor's commands are before the agent speaks

A dead mirror, a fresh spawn, and a draft all need a vendor list with no handshake to read. Claude's
is recoverable from disk; the handshake stays the truth and replaces it wholesale.

### 3.1 Sources, Claude

| source | path | name on the wire | prose |
|---|---|---|---|
| built-ins | none — hardcoded in the CLI | static table in the daemon, seeded from a live 2.1.251 `initialize` (36 entries incl. `compact`, `context`, `clear`, `effort`, `usage`, `init`, `rename`, `doctor`, `config`, `fast`, `autocompact`, `color`, `insights`, `recap`, `reload-skills`, `security-review`, `code-review`, `simplify`, `verify`, `debug`, `batch`, `run`, `dataviz`…) | the CLI's own `description` / `argumentHint`, verbatim |
| user commands | `~/.claude/commands/**/*.md` | file stem; a subdirectory namespaces as `dir:name` | frontmatter `description`, `argument-hint` |
| project commands | `<cwd>/.claude/commands/**/*.md` | same | same |
| user / project skills | `~/.claude/skills/*/SKILL.md`, `<cwd>/.claude/skills/*/SKILL.md` | frontmatter `name`, else directory name | frontmatter `description`, `argument-hint` |
| plugin commands and skills | `<installPath>/commands/**/*.md`, `<installPath>/skills/*/SKILL.md` for each plugin in `~/.claude/plugins/installed_plugins.json` (v2: `plugins[<name>@<market>][].installPath`) that `~/.claude/settings.json#enabledPlugins` marks `true` | `<plugin>:<name>` | same |

Skipped on disk: a skill whose frontmatter says `user-invocable: false`, and the CLI's two internal
entries (`__remote-workflow`, `workflow-launch-exec`) — neither is something a person types.

Everything is `source: "vendor"`, so the client's section heading and the shadowing rule (`merge`)
apply unchanged: CADRE's `goal`, `model`, `diff`, `review`, `mcp` still win over anything on disk.

**Honest limits, stated in code comments and here.** The 2.1.251 handshake from a temp directory
listed built-ins and bundled skills only — no `~/.claude/skills` entries and no `plugin:skill`
names — so this harvest can offer rows the running CLI might treat as ordinary text. That is
accepted: an offered-but-unhandled `/name` costs a message the agent reads as prose, the same as
typing it by hand today, and the handshake's `set()` replaces the list the moment it lands.
`~/.claude` is **read, never written** (CADRE's provider rule).

### 3.2 Codex and Gemini

Nothing from disk, deliberately. Codex's slash commands are app-server RPCs and its `~/.codex/prompts`
are expanded by the TUI, so text like `/compact` reaching a Codex session does nothing — the prior
spec's §4 measurement stands. Gemini's list arrives by `available_commands_update` when the agent is
alive and there is no on-disk equivalent. Both get CADRE's commands alone until they speak.

### 3.3 Where it runs

`crates/cadre-adapter/src/claude/disk_commands.rs`: `pub fn harvest(home: &Path, cwd: &Path) ->
Vec<SlashCommand>` — pure file reading, unit-tested against a fixture tree. The daemon wraps it in a
`DiskCommandCache` keyed by `(vendor, cwd)` with a 30 s TTL, computed **outside the state lock**
(`spawn_blocking`), because the walk touches every enabled plugin's directory.

`State::session_commands(session_id, fallback)` becomes: CADRE's rows, then the **live** vendor list
once the agent has spoken at all (`vendor_commands_revision() > 0`, even if what it said is
"nothing"), else `fallback`. Callers:

- `ops::attach` computes the fallback for the session's `(vendor, cwd)` before `with_state` and
  passes it to `reply_session_commands`.
- `emit_session_commands` (the event path) passes whatever the cache already holds for that key, or
  nothing — it only runs when the live revision moved, and a moved revision with an empty list is
  an agent saying "none", which is not a case to paper over with disk.

### 3.4 `commands.list` — a draft has no session to attach to

New request/response pair, Zod first (`packages/protocol/src/commands.ts`, `events.ts`), then the
generated Rust and Go:

```ts
{ type: "commands.list", machineId, vendor: Vendor, cwd: string, requestId: string }
{ type: "commands.list.result", requestId, vendor, cwd, commands: SlashCommand[] }
```

The daemon answers with `merge(cadre_commands(can_set_model), harvest(vendor, cwd))`, where
`can_set_model` is what a *new* session of that vendor would report — the same registration-time
answer `cadred::adapters` fixes per adapter today. Replied to the asking connection only, like
`machine.models.result`. A daemon predating the command answers nothing; the client treats silence
as "offer CADRE's six", which is what the composer did before this spec.

## 4. The draft composer

`DraftPanel.tsx` keeps its controlled `<textarea>` (D6 of the draft design: the text is store state).
Two additions:

1. **The card gets `data-cadre-composer-root`** and the field already carries `data-cadre-composer`,
   so `useComposerTypeahead` finds it with no change to the hook. `SlashCommandMenu` mounts inside the
   card, fed by `commands.list` for the draft's current `(machineId, vendor, folder)`, re-asked when
   any of the three changes and cached in a small store slice (`draftCommands: Map<key, list>`).
   `writeComposer`'s prototype-setter + `input` dispatch reaches React's `onChange`, so the store draft
   updates exactly as a keystroke would. The `@` menu is **not** added: a draft has no session to
   resolve people against, and nobody asked.
2. **Send understands a command.** `parseSlashInput(text, commands)` runs at the draft's send seam —
   the same parser, the one place. Intents:
   - `model <id>` → `setDraft(machineId, { model: id })`, clear the text, no spawn.
   - `openModelPicker` (bare `/model`) → the `needsArgument` line. The argument stage (§5) lists
     the roster the moment `/model ` is typed, so a second way to open a model picker would be a
     second control for one choice.
   - `goal`, `loop`, `goalStatus`, `loopStatus` → spawn with **no first message**; the intent is
     parked in the controller as `pendingFirstIntents` beside `pendingFirstMessages`, keyed by the
     spawn's `requestId`, and run when `created` lands (the same branch that sends a first message
     today, same `alreadyKnown` guard, same failure cleanup).
   - `surface` (`/diff`, `/review`, `/mcp`) → **refused** in a draft, through the same
     `localRefusal` the menu greys the row with: a session that does not exist yet has nothing to
     diff, review or list, and spawning one to open an empty pane is not what the line meant.
   - `refused`, `unsupported`, `needsArgument`, `tooLong` → the draft's existing error line, same
     catalogue keys the session composer uses.
   - `undefined` (vendor command or plain text) → today's path, text as the first message.

## 5. Argument completion

The typeahead grows a second stage without a second hook.

- `findSlashQuery` returns the run for the **argument word** when the caret sits after `/name` and a
  space, `name` is one of `COMMANDS_WITH_ARGUMENTS`, and the caret is inside the first argument word
  (`/goal pa|`, `/loop 5|`, `/model cl|`). `TypeaheadRun` gains `stage: "name" | "argument"` and
  `command?: string`; the `@` spec ignores both.
- Rows become `SlashRow = { kind: "command", command } | { kind: "argument", value, label?,
  description? }`. `matchCommands` keeps its prefix-then-substring order for both kinds.
- Candidates: `goal` → `pause`, `resume`, `clear`; `loop` → `5m`, `10m`, `30m`, `1h`, `pause`,
  `resume`, `clear`; `model` → the ids from `useAvailableModels(machineId, vendor)` (label shown
  beside the id), and in a draft the same hook with the draft's machine and vendor. Vendor
  `argumentHint` stays a hint — Claude's grammar is its own, and inventing rows for it would be the
  "two ways to reproduce #197" the previous spec refused.
- Free text still wins: `/goal ship it` shows no rows once `ship` matches nothing, and the menu
  closes as it does today. An empty candidate set never blocks Enter from sending.
- `replaceSlashQuery` for an argument row swaps only the argument word and lands the caret after a
  single trailing space, so `/loop 5m ` is ready for its prompt.

## 6. Scope and order

Two PRs, so the reviewer reads each side against the schema once:

- **PR1 — protocol + daemon.** §2 fix and its failing test; `disk_commands.rs` with fixture tests;
  the cache and the fallback in `session_commands`; `commands.list` end to end
  (`crates/cadre-daemon/tests/commands.rs` drives it over a real socket). Client learns the new
  status phase label so the row is not raw JSON.
- **PR2 — client.** Draft menu and dispatch (§4); argument stage (§5); the `commands.list` slice.
  Unit tests in `slash-menu.test.tsx` / `slashQuery.test.ts` / `DraftPanel.test.tsx`; the
  `composer-slash-menu` scenario gains an argument case and a draft case; `e2e/slash-menu.spec.ts`
  drives both in a browser.

## 7. Verification

- Daemon: the §2 test goes red on `main` and green with the emit. `harvest()` against a fixture home
  with one user command, one namespaced command, one skill, one disabled and one enabled plugin,
  and one `user-invocable: false` skill produces exactly the expected names; a cwd with no
  `.claude/` produces the user-level set alone. `commands.list` over the wire returns CADRE's rows
  first, `model` refused for codex, and the fixture's vendor rows after.
- Client: draft `/` opens with the `commands.list` answer, and with CADRE's six when the daemon is
  silent; `/model claude-sonnet-5` in a draft patches the model and spawns nothing; `/goal x` spawns
  and `session.goal.set` follows `created` exactly once, and not on an awakening; `/goal ` shows
  `pause resume clear`, `/model ` shows the roster, Enter on a row leaves `/goal pause ` in the field
  and sends nothing.
- Manual, in the desktop: a fresh chat's `/` shows the vendor section within the first second
  without a message being sent — the visible symptom this started from.
