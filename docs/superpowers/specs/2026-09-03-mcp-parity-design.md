# MCP parity: a CADRE session loads the servers the vendor CLI would

**Goal.** A session CADRE spawns has exactly the MCP servers `claude` or `codex` would have loaded
in the same working directory, on the same machine, as the same user — plus whatever
`SpawnArgs.mcpServers` names, which wins a name collision the way `--mcp-config` does. Files are
read **at every spawn**, never cached, so a `claude mcp add` between two sessions shows up in the
second; a running session is a snapshot, refreshed by a T1 rebind (claude) or, later,
`config/mcpServer/reload` (codex).

Everything below was measured against `claude` 2.1.251 and `codex-cli` 0.149.1 on 2026-09-03; the
docs disagree with the CLI in two places and the CLI wins.

## Where each vendor stands before this change

| | servers the CLI loads | what CADRE loaded |
|---|---|---|
| codex | `~/.codex/config.toml` + trusted `.codex/config.toml`, deep-merged per key | **the same** — the per-thread override sits above the same layers (#578) |
| claude, PTY mode | the full ambient stack (below) | the same, but `SpawnArgs.mcpServers` was **dropped** and no roster is reported |
| claude, SDK mode | the full ambient stack | **only `--mcp-config`**: `--setting-sources=` (empty) excludes user-scope `~/.claude.json` servers *and* project `.mcp.json` |

So codex needs nothing, PTY claude needs its `--mcp-config`, and SDK claude is the work.

## Why not `--setting-sources=user,project,local`

That one flag also re-admits `~/.claude/settings.json` **permissions** — a `"defaultMode":
"bypassPermissions"` there would ungate every tool — which is the fence
`an_injected_credential_never_re_admits_the_settings_file` exists to hold. MCP servers and
permissions are separate concerns that the CLI happens to gate with one switch. So CADRE reads the
CLI's files itself, merges them by the CLI's own rules, and hands the result to `--mcp-config`
while `--setting-sources=` stays empty. `cadred` already reads `~/.claude/settings.json` for auth
(`providers.rs`); this is the same pattern one directory over.

## The ambient stack, as the CLI reads it (measured)

Config dir `D` = `$CLAUDE_CONFIG_DIR` if set, else `~/.claude`; the JSON file `J` = `D/../.claude.json`
(i.e. `~/.claude.json` by default).

| scope | source | gate |
|---|---|---|
| **local** | `J.projects[<cwd>].mcpServers` | `<cwd>` matches under either slash spelling — the CLI itself writes the same directory as both `C:/x/y` and `C:\x\y` keys — and case-insensitively on Windows |
| **project** | `<cwd>/.mcp.json` → `mcpServers` | approved: `enableAllProjectMcpServers` true **or** name ∈ `enabledMcpjsonServers`, and name ∉ `disabledMcpjsonServers`. The three fields are read from **both** `J.projects[<cwd>]` (where the approval prompt writes them) and `<cwd>/.claude/settings.json` + `settings.local.json` (where the docs put them); unions, disabled wins |
| **user** | `J.mcpServers` | name ∉ `J.disabledMcpServers` |
| **plugins** | `D/plugins/installed_plugins.json` → each entry's `<installPath>/.mcp.json` (bare map or `{mcpServers}`) | plugin enabled in `settings.json`'s `enabledPlugins` (user, then project `.claude/settings*.json`, later wins); `scope: "project"` entries only when `projectPath` matches `<cwd>`. Server named `plugin:<plugin>:<server>`, `<plugin>` being the part before `@` |
| connectors | claude.ai login | not a file; load independently of setting sources, so SDK mode already matches |
| managed | `managed-mcp.json` | **out of scope** — enterprise-only, and it forbids `--mcp-config` replacing it, so a managed machine should not run this merge at all |

**Precedence on a name collision:** `SpawnArgs.mcpServers` > local > project > user > plugins.
Whole entry wins; fields are never merged across scopes. (Docs list the four file scopes in this
order; the position of `--mcp-config` at the top was measured, not read.)

**Environment expansion.** `.mcp.json` supports `${VAR}` and `${VAR:-default}` in `command`, `args`,
`env`, `url` and `headers`. CADRE expands them from the daemon's environment — which is the child's
environment — before handing the map over, so a value the CLI would have expanded is expanded here
too. An unset variable with no default is left literal, which is what makes the failure visible in
the roster rather than silently dropping the server.

**Malformed input** (a file that is not JSON, an entry that is not an object) skips that file or
entry and records why; the session still starts, and the skips are emitted as one `status` event
(`phase: "mcp_config_skipped"`) so the transcript says what was not loaded.

## Opt-out

`SpawnArgs.args.inheritVendorMcp: false` makes SDK-mode claude behave as it did before this change
— CADRE's servers only. Default is inherit, because the goal is parity. It is an `args` key rather
than a typed field: it is a claude-adapter switch, not a protocol concept, exactly like `cliArgs`.

## Origin

The roster stamps `origin` by name against `SpawnArgs.mcpServers` (#578), so every inherited server
reads `vendor` and every CADRE one `session`, unchanged.

## PTY mode

`claude_pty_argv` gains `--mcp-config <SpawnArgs.mcpServers>` (no `--strict-mcp-config`), so a PTY
binding loads the ambient stack as before **and** honours the servers CADRE asked for, additively,
as the SDK path now does. It still reports no roster: there is no `stream-json` init frame to read
one from. Left as a gap, stated in the column.

## Codex

Already at parity. Not changed here. Two known deltas from a terminal `codex`, both deliberate: a
`--profile` or hand-typed `-c` the user would add in a terminal is not applied, and servers with
`enabled = false` are omitted from the roster because 0.149.1's `mcpServerStatus/list` cannot tell
one from a server that has not started (`runtimeStatus` arrives in a later build).

## Tests

- **Pure reader**, table-tested over fixture strings copied from this machine's real files: each
  scope alone; precedence on collisions; the two slash spellings; approvals from each of the two
  places, disabled winning; `disabledMcpServers`; project-scoped plugins matching or not; bare-map
  and `{mcpServers}` plugin files; `${VAR}` and `${VAR:-default}`; malformed files skipped with a
  reason.
- **Adapter argv**: inherited + spawn merged with spawn winning; `inheritVendorMcp: false` yields
  spawn only; `--setting-sources=` still empty (the security fence must keep passing).
- **PTY argv**: `--mcp-config` present iff the spawn names servers.
- **Live parity check** (`#[ignore]`, needs `claude`): the reader's names for `<cwd>` equal the names
  `claude mcp list` prints there. Run once on this machine before merging; recorded in the PR.
