# Plugin skills and prompts

Date: 2026-10-16
Status: implemented on branch `worktree-plugin-skills-prompts`.
Follows: [plugin tools for agents](./2026-10-16-agent-plugin-tools.md), whose "Not in this change"
listed "skills or prompts contributed by plugins".

## Problem

Plugin tools gave the agent things to *call*. They did not give it *know-how*: Asset Studio's tools
are six methods, but which order to call them in, what makes a good sprite prompt, and when to poll
`operation_status` is knowledge the plugin author has and the agent does not. And a person has no
way to start a plugin's workflow from the composer short of typing the instructions out.

Those are two different things, and the vendors already separate them:

| | Who decides to use it | Claude Code | Codex |
|---|---|---|---|
| **Skill** | The model, from its description | `skills/<name>/SKILL.md` in a plugin directory | `<root>/<name>/SKILL.md` in a skill root |
| **Prompt** | The person, from the `/` menu | a command in `commands/` | none any more: custom prompts were folded into skills |

Both vendors read the same skill format — a directory holding `SKILL.md`, whose YAML front matter
carries `name` and `description` (the open Agent Skills format). Measured on this machine,
2026-10-16:

- **Claude** (Agent SDK 0.3.292): `plugins: [{type: "local", path, skipMcpDiscovery: true}]` loads a
  plugin directory's skills **with `settingSources: []` still in force**. The skill appeared in
  `init.skills` as `cadre:zebra-facts`, in `slash_commands`, and the model used it unprompted.
- **Codex** (codex-cli 0.162.1): `skills/extraRoots/set {extraRoots: [dir]}` on a session's own
  `app-server`, before `thread/start`. `skills/list` showed it, and the model used it unprompted.

## Decision

1. A **skill** is a directory in the package. The daemon hands a checked copy to the vendor's
   **own** skill loader, so the vendor decides when to use it, as for a skill the user installed.
2. A **prompt** is a template in the package. **CADRE** offers it in the composer's `/` menu and
   expands it into the message the agent receives. The same on every vendor, which no vendor
   mechanism is.

### Manifest

Two optional **top-level** arrays, not new contribution kinds. An older daemon refuses a package
with a contribution kind it does not know, but drops an unknown field (`strip`, in the generated
Rust and in Zod), so a plugin that adds skills or prompts still loads, without them, on a CADRE that
predates them. The same reasoning put `tools` on `service`.

```json
{
  "id": "cadre.asset-studio",
  "skills": [{ "name": "game-art" }],
  "prompts": [{
    "name": "sprite",
    "title": "Make a sprite",
    "description": "Generate a game sprite with Asset Studio.",
    "argumentHint": "<what to draw>"
  }]
}
```

- **Names** are lowercase words joined by `-` (`^[a-z0-9]+(-[a-z0-9]+)*$`), at most 40 characters,
  unique among the package's skills and, separately, among its prompts.
- **The files are fixed by convention**: skill `x` is the directory `skills/x/`, prompt `y` the file
  `prompts/y.md`. A manifest carries no path, so none can escape its package.
- `skills/<name>/SKILL.md` must open with front matter carrying a non-empty `description`, and the
  front matter may hold only the Agent Skills fields `name`, `description`, `license`,
  `compatibility` and `metadata`. The file may not contain `` !` ``. See "Skills are instructions,
  not code" below. Each skill is bounded: at most 64 files and 1 MiB.
- A prompt file is UTF-8, non-empty, at most 32 KiB.

A package that breaks a rule is refused on load and at install by the daemon (`packages.rs`) and at
publish by the registry (`publish.go`, which holds the archive's bytes), in the same words; the
duplicate-name rule also in TypeScript (`validatePluginManifest`), which has no files to read.

### Skills are instructions, not code

Claude lets a skill do more than describe: front-matter `hooks` run shell commands, `allowed-tools`
pre-approves tools — around CADRE's approval, not through it — and a `` !`command` `` line in the
body runs before the model reads it. A plugin skill carrying any of those would execute outside
every gate CADRE has. So the front matter is an allowlist of the descriptive standard fields, and
`` !` `` is refused anywhere in `SKILL.md`. Scripts a skill ships beside `SKILL.md` remain files: the
agent can run one only through its ordinary, approved shell tool.

Skills are also offered **only to sessions the machine's owner started locally**, the rule plugin
tools follow: a skill's instructions are written against the `cadre` tools, which a collaborator's
session does not have, and one rule for both is one thing to reason about.

### Skills reach the agent

When an owner's session starts, the daemon collects the skills of every enabled, unblocked package
and **materializes** one directory for that set:

```
<state>/agent-skills/<digest>/
  .claude-plugin/plugin.json      {"name": "cadre"}
  skills/<plugin>-<name>/SKILL.md (a copy of the package's skill directory)
```

- `<plugin>` is the plugin id without `cadre.`, with `.` made `-` (the tool-name rule with `-` for
  `_`). The copy's front-matter `name` is rewritten to the directory's name, so two plugins' `review`
  skills are two skills, and the agent sees which plugin each came from.
- **Collisions are resolved as tools resolve them.** `acme.foo` and `acme-foo` fold to one part, and
  `foo-bar`+`baz` and `foo`+`bar-baz` join to one name; every name the set would hold twice is given
  a short hash of its plugin's id instead, so no skill can stand in for another plugin's.
- **A copy, not the package directory.** Handing Claude the package root as a plugin would also load
  any `hooks/`, `agents/` or `commands/` it held. The copy holds the skill directories and nothing
  else.
- **Read, checked and hashed in memory, then written.** Every file is read first; the rules above
  are applied to what was read; `<digest>` is a hash of every relative path and every byte, so a
  reinstall of the same version with different files is a different directory. The directory is
  written to a temporary sibling and renamed into place, and an existing one is never rewritten:
  sessions that see the same skills share it, and a running agent's files never change under it.
  A package being replaced while it is read can fail that read, which drops its skills from that
  session and logs why; a same-version reinstall landing mid-read could in principle mix two
  releases' files, which is accepted as the cost of not locking the installer.
- **Claude** gets the directory as `plugins: [{type: "local", path, skipMcpDiscovery: true}]` (the
  SDK passes `--plugin-dir-no-mcp`), so its skills are `cadre:<plugin>-<name>`. **Codex** gets
  `<digest>/skills` through `skills/extraRoots/set`, sent after `initialize` and before the thread
  starts; a Codex that refuses the method runs the chat without skills. Measured end to end, Codex
  lists the skill under the same `cadre:<plugin>-<name>`, reading the `.claude-plugin` marker.
- **Gemini** gets no skills: its ACP driver has no skill root to set. Nor does a Claude chat run in a
  terminal (`cadre run`), whose driver is the PTY one. Prompts still work in both.
- The set is fixed when the agent starts. Turning a plugin on or off reaches the **next** session
  (or a restart), unlike tools, which are listed per request.
- **Cleanup by age, not on start.** An agent is not guaranteed to die with the daemon (a crash runs
  no destructor), so a restart does not empty `agent-skills/`. A directory's time is touched each
  time a session is given it, and one untouched for 30 days is removed at start.

### Prompts reach the composer

- **Advertised** in `session.commands` and `commands.list` as `/<plugin>:<name>` with the prompt's
  `description` and `argumentHint`, and a new optional `plugin: {id, name}` on `SlashCommand`. The
  `<plugin>` part follows the skill rule, hash included where two plugins would share one.
- `source` stays **`vendor`**, which the menu already means as "sent to the agent as text". That is
  what makes an older client correct for free: it shows the entry among the vendor's commands and
  sends `/asset-studio:sprite a knight` as text, and the daemon expands it. A new source would have
  been a value an older client's closed enum rejects, dropping the whole list. A new client groups
  entries that carry `plugin` under the plugin's name.
- **Expanded by the daemon** when a `session.input`'s text is exactly a known `/<plugin>:<name>`,
  optionally followed by whitespace and arguments. `$ARGUMENTS` in the template becomes the
  arguments; a template without it gets them appended after a blank line. The expansion is what is
  logged as the `user_message` and what the agent receives, so the transcript shows what the agent
  was actually told, and a rebuild from the vendor's transcript agrees with the live one.
- A text that does not match a prompt of an enabled, unblocked plugin is passed through untouched.
  The CLI gets the same expansion, because it sends the same `session.input`.
- **Two kinds of message are not expanded.** One carrying mentions, whose offsets point into the
  text as typed: expansion would move `@Bob`, which would then stop being a mention and send a
  message meant for Bob to the agent. And one for a terminal (PTY) session, where text is typed into
  the CLI as keystrokes and a template's line breaks would submit it a paragraph at a time. A prompt
  file may not hold control characters, for the same reason.
- Prompts are listed by plugin, then name, so each plugin's prompts are one run under one heading
  even when a hashed name would sort apart from them.
- Prompts are text a person chose to send, so they are offered on every session, a collaborator's
  included.
- CADRE's own commands still shadow a vendor's of the same name, and no prompt can collide with one:
  a prompt's name always contains `:`.

## Not in this change

- Skills for Gemini, for a Claude PTY chat, and for a third-party provider worker.
- Skills for a collaborator's session.
- Rendering a prompt-started message as the short command with the expansion folded away.
- Changing a running session's skills when a plugin is turned on or off.
- Prompts with named arguments (MCP `prompts/get` style); `$ARGUMENTS` is the whole tail.

## Design review

Self-reviewed, then reviewed by Codex (`gpt-6-astra`, read-only, given the spec and the checkout).

| Finding | Triage |
|---|---|
| `SKILL.md` front-matter hooks, `allowed-tools` and `` !` `` shell lines execute code outside CADRE's gates, so "skills carry no authority" was wrong | Confirmed. Front-matter allowlist, `` !` `` refused, and skills limited to the owner's local sessions |
| Plugin-part folding and `-` joins let two plugins' skills or prompts take one name | Confirmed. Collisions get the plugin id's hash, as tool names do |
| A digest over id, version and names reuses stale files after a same-version reinstall | Confirmed. The digest hashes every path and byte |
| An install swapping the package mid-copy can tear the copy | Confirmed as narrow. Read into memory first; a failed read drops the skills; a mixed read during a same-version reinstall accepted and stated |
| Emptying `agent-skills/` on start assumes agents die with the daemon, which a crash does not ensure | Confirmed. Touched on use, removed after 30 days unused |
| The registry has the archive's bytes, so content rules are not the daemon's alone | Confirmed. `publish.go` applies the same content rules |

The implementation was reviewed again by Codex, given the diff and the checkout:

| Finding | Triage |
|---|---|
| A skill name is a plain `String` in the generated Rust, so `x/../../hooks` reached the filesystem and could plant a Claude `hooks/` | Confirmed. The name grammar is checked before any path is built, on load and in every reader |
| A lone CR (YAML's line break) and an indented `---` (block-scalar content) hid keys from the front-matter check | Confirmed. LF and CRLF are the only line breaks (CR, NEL, LS, PS refused) and the closing line is exactly `---`, in Rust and Go |
| Expansion moved mention offsets, so a message meant for a person reached the agent | Confirmed. A message carrying mentions is not expanded |
| A hashed name could equal a third plugin's plain name | Confirmed. Names are hashed in rounds until none is shared; a true hash collision is left out |
| A multi-line expansion typed into a terminal session submits line by line, and control characters operate the TUI | Confirmed. No expansion in terminal sessions; control characters refused in prompt files |
| The registry accepted a non-UTF-8 `SKILL.md` the daemon refuses | Confirmed. Refused at publish too |
| A relative state directory handed the agent a relative path | Confirmed. The directory is made absolute |
| A clock moved back made the sweep delete a directory just used | Confirmed. A stamp in the future is age zero |
| Hashed prompt names could split a plugin's prompts under two headings | Confirmed. Prompts are ordered by plugin, then name |
