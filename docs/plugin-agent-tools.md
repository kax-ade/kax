# Plugin tools, skills and prompts for agents

A plugin can let the agent in a chat use its service, the way an MCP server gives Claude Code or
Codex tools. You declare `tools` on your `service` contribution. CADRE serves them to each chat over
one MCP server named `cadre`. Your plugin runs no MCP server of its own.

```json
{
  "kind": "service",
  "id": "acme.sprites.service",
  "name": "Sprites",
  "scope": { "min": "project", "max": "session" },
  "runtime": "node",
  "entry": "service/service.mjs",
  "methods": [
    { "name": "list", "access": "read" },
    { "name": "generate", "access": "write", "secrets": true }
  ],
  "tools": [
    {
      "name": "generate_sprite",
      "method": "generate",
      "access": "write",
      "title": "Generate a sprite",
      "description": "Generate a sprite into this chat's workspace. Uses a paid provider, so it asks first.",
      "inputSchema": {
        "type": "object",
        "properties": { "prompt": { "type": "string" } },
        "required": ["prompt"]
      }
    }
  ]
}
```

## What a tool is

- **One of your service's methods.** The agent's arguments are passed to `method` as its params,
  unchanged, and the method's answer is the tool's result. So the method that serves your frame
  also serves the agent, with the same validation.
- **Named for your plugin.** The agent sees `mcp__cadre__<plugin>__<name>`. `<plugin>` is your
  plugin id without a `cadre.` prefix, with `.` and `-` turned into `_`. `name` is `snake_case`, at
  most 32 characters, and unique in your package.
- **Described for a model.** `description` should say what the tool does, when to use it, and what
  it does not do. The model sees `<your plugin name>: <description>`. `inputSchema` is a JSON Schema
  object; describe every property, since the model reads them.

## Access, and who is asked

- A `read` tool runs as soon as the agent calls it.
- A `write` tool asks the person using CADRE first, in the chat, like any other approval. If they
  decline, the agent gets an error that says so. In the session's **bypass** mode it runs without
  asking.
- For a `node` service the tool's `access` must match its method's, and the manifest is refused
  otherwise. A `daemon` service lists no methods, so its tools state their access; such a tool runs
  without asking only if the router compiled into CADRE also classifies the method as a read.

## What a call is allowed to do

A tool call is routed exactly like a call from your frame: your plugin must be enabled and not
blocked, its scope must reach the chat, and your router's own authorization runs. A call carries the
chat as its anchor: `sessionId` for a session-scoped service, or the chat's folder as
`workspacePath` for one that stops at the project. Machine- and app-scoped services offer no tools.

A `node` service is told which chat called as `body.sessionId`, beside `config` and `params`, so it
can keep state per chat rather than per folder (Perforce binds each chat to its own changelist this
way). The key is absent for a project-level call. It is an identifier for storage, not an authority:
the daemon has already decided the `workspace` the call may touch.

Tools are offered only in chats started by the machine's owner, because a call runs with the
owner's authority. A chat a collaborator started over the relay sees no `cadre` tools.

## Results

Return JSON. The agent gets it as text, and as `structuredContent` when it is an object. A refused
or failed call reaches the agent as a tool error with your message, so write messages a model can act
on. In a `node` service that means **throwing** (an error with a `code` and a `message`): whatever a
handler *returns* is the successful value, so a handler that returns `{ ok: false, error }` reaches
the agent as a tool call that worked. A call that takes more than five minutes is reported
as unanswered. For long work, start it, return an id, and give the agent a `read` tool to poll it,
as Asset Studio's `generate_image` and `operation_status` do.

## Compatibility

`tools` is optional on the existing `service` kind. A CADRE older than this feature drops the field
and loads your plugin without tools, so you need no new `engines` range for it.

## Skills: know-how the agent picks up by itself

Tools say what the agent *can* call. A skill says *how* to use them well: which order, what makes a
good request, when to wait. Declare it at the top of your manifest and ship it as a directory:

```json
{ "id": "acme.sprites", "skills": [{ "name": "game-art" }] }
```

```text
skills/game-art/SKILL.md
skills/game-art/reference/palettes.md   (optional files the skill points to)
```

`SKILL.md` is the open Agent Skills format that Claude Code and Codex both read: front matter with
a `description` that says when to use the skill, then instructions.

```markdown
---
name: game-art
description: Use when the user wants 2D game art made or changed and the Sprites tools are available.
---

# Making game art

1. Call `list_projects` first and reuse a project that fits ...
```

- CADRE hands each chat a checked copy of every enabled plugin's skills, and the agent decides when
  to use one from its `description`, as it would a skill the user installed. Both Claude and Codex
  list it as `cadre:<plugin>-<name>` (`<plugin>` is your id without `cadre.`, `.` made `-`).
- **A skill is instructions, not code.** The front matter may hold only `name`, `description`,
  `license`, `compatibility` and `metadata`, and `SKILL.md` may not contain `` !` ``. Claude's
  `hooks`, `allowed-tools` and shell lines would run commands or approve tools around CADRE, so a
  package carrying one is refused. Files beside `SKILL.md` are fine; the agent can read them, and
  can run a script only through its own shell tool, which asks as usual.
- `SKILL.md` is UTF-8 with LF or CRLF line endings; the front matter opens with a `---` line and
  closes with a line that is exactly `---`.
- A skill holds at most 64 files and 1 MiB, and no links. Names are lowercase words joined by `-`,
  at most 40 characters.
- Skills reach chats the machine's owner started, like tools. A chat picks up the skills that were
  on when it started; turning a plugin on or off applies to the next chat.

## Prompts: a workflow a person starts from the `/` menu

A prompt is a message template. It appears in the chat's `/` menu as `/<plugin>:<name>`, grouped
under your plugin's name, and CADRE sends the agent the template with what the person typed after
the command in place of `$ARGUMENTS` (or after the template, when it has no `$ARGUMENTS`).

```json
{
  "id": "acme.sprites",
  "prompts": [{
    "name": "sprite",
    "title": "Make a sprite",
    "description": "Generate a 2D game sprite.",
    "argumentHint": "<what to draw>"
  }]
}
```

```markdown
<!-- prompts/sprite.md -->
Make a 2D game sprite with Sprites: $ARGUMENTS

Reuse a project that fits, generate with a transparent background, and tell me what you made.
```

- The file is `prompts/<name>.md`: UTF-8 text with no control characters (tabs and line breaks are
  fine), not empty, at most 32 KiB.
- CADRE expands the prompt itself, so it works the same on every agent, Gemini included, and from
  the `cadre` command line. The chat shows the expanded message, which is what the agent was told.
  A chat running in a terminal, and a message that also @-mentions someone, get the command as typed.
- Prompts are offered in every chat, a collaborator's included: a prompt is only text someone chose
  to send.

`skills` and `prompts` are top-level fields, so a CADRE older than them loads your plugin without
them. The registry and the daemon refuse a package whose skill or prompt breaks a rule above, with
the reason.

## Individual packaged-skill preferences

A current plugin roster advertises `agentSkills` for each package. The owner may name `skill` on
`machine.plugins.setEnabled` to change only that skill's preference; ordinary plugin toggles omit
it. Clients must not send a skill selector unless the roster advertised support, because older
daemons do not interpret it. Disabled package/name keys persist in `agent-skills.json` and are
filtered before the next vendor snapshot is materialized. Existing session copies remain frozen.
Unreadable preference state offers no packaged skills and refuses edits until repaired.

The package asset reader also admits declared, checked `skills/<name>/SKILL.md` and Markdown
references. The same file/symlink/size checks used for native skill materialization apply; this is
not a general package filesystem API. The optional Game Build browser uses this catalog/read and
owner control path, while its user-authored skills are explicit per-run prompt content.
