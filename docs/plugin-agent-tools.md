# Plugin tools for agents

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

Tools are offered only in chats started by the machine's owner, because a call runs with the
owner's authority. A chat a collaborator started over the relay sees no `cadre` tools.

## Results

Return JSON. The agent gets it as text, and as `structuredContent` when it is an object. A refused
or failed call (an `ok: false` answer, or an error) reaches the agent as a tool error with your
message, so write messages a model can act on. A call that takes more than five minutes is reported
as unanswered. For long work, start it, return an id, and give the agent a `read` tool to poll it,
as Asset Studio's `generate_image` and `operation_status` do.

## Compatibility

`tools` is optional on the existing `service` kind. A CADRE older than this feature drops the field
and loads your plugin without tools, so you need no new `engines` range for it.
