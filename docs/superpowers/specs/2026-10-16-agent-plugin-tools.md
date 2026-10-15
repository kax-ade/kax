# Plugin tools for agents

Date: 2026-10-16
Status: implemented on branch `feat/agent-plugin-tools`.

## Problem

Plugins today talk to people, not to agents. A plugin frame can *send a message* into a chat
(`host.sendAgent`, `host.sendImage`), but the agent cannot call a plugin back. An agent asked to
"make a sprite for the hero" cannot reach Asset Studio's generator, and an agent asked to "check the
PR for this branch" cannot reach the GitHub plugin. The capability exists in the plugin's service;
the agent has no way to reach it.

## What similar products do

| Product | How a package gives the agent tools | Who approves a call |
|---|---|---|
| Claude Desktop | An `.mcpb` bundle is a zipped local MCP server plus a manifest listing its tools and a `user_config` the host turns into a settings form | Install-time review; per-tool prompts |
| Zed | An extension registers `context_servers`, each an MCP server the extension launches; Zed is moving to the official MCP registry | Per-call prompt unless auto-approved |
| ChatGPT desktop | Apps (formerly connectors) are remote MCP servers; tools can return UI templates rendered in the chat | "I trust this application" per connector |
| WorkBuddy | Plugins package MCP servers and skills; `mcp.json` at user or project level | The user must trust a connector before its tools load |
| DeepSeek Harness (dsh) | Everything is a plugin; tool plugins and an in-box MCP client expose callable actions | Profile and preset configuration |

Common shape: **the plugin is the packaging unit, MCP is the tool protocol, and the host owns trust
and approval.** A tool is a name, a description and a JSON Schema for its input. Products differ on
whether the package runs its own server (Claude Desktop, Zed) or the host serves tools on the
package's behalf (ChatGPT Apps through a connector).

## Decision

CADRE serves the tools itself: **one MCP server per session, hosted by the daemon**, whose tools are
the methods enabled plugins declare. Plugins do not run MCP servers.

Why the host serves them, not the plugin:

- A plugin's capability already lives behind its **service**, reached by `plugin.call` with the
  daemon's scope, enable, block and authority checks. A tool call goes through that same router, so
  an agent gets nothing a person at the frame could not already do, and nothing is checked twice in
  two places.
- Compiled daemon services (Asset Studio, Godot Play, GitHub, GitLab) have no process an MCP client
  could launch.
- One server per session means one place to enforce approval, attribution and authority, rather
  than one per plugin.

### Declaring tools

A `service` contribution gains an optional `tools` list. Each tool names one of the service's own
methods:

```json
{
  "kind": "service", "id": "cadre.asset-studio.service", "runtime": "daemon", "...": "...",
  "tools": [{
    "name": "generate_image",
    "method": "createAsset",
    "access": "write",
    "title": "Generate an image",
    "description": "Generate a new image asset into an Asset Studio project...",
    "inputSchema": { "type": "object", "properties": { "projectId": { "type": "string" } }, "required": ["projectId"] }
  }]
}
```

- The tool's arguments are passed to the method **as its params, unchanged**. A tool is a
  description of a method for a model, not a second API.
- `access` is required. A `node` service's tool must match the access its method declares. A
  `daemon` service declares no method list, so the tool states it. **A tool runs without asking only
  when both the manifest and the router say its method reads** (`ServicePlugin::writes`); a `read`
  label on a method the router calls a write, or has not classified, still asks.
- `name` is `snake_case`, at most 32 characters and unique within the package. The agent sees
  `<plugin>__<name>` (dots and dashes become `_`); when two plugins' ids would give one name, each is
  given a hash of its id instead, so a call reaches only the plugin it was listed for.
- The field is **optional on an existing kind**, not a new kind. An older daemon drops unknown
  fields (`strip` semantics, in both the generated Rust and Zod), so a plugin that adds tools still
  loads, with no tools, on a CADRE that predates them.

### Serving tools to a session

- The daemon runs one loopback **streamable-HTTP MCP endpoint** (JSON-RPC over `POST`, with plain
  JSON responses). It is hand-rolled, as the PTY approval gate is, and bound to `127.0.0.1` on an
  ephemeral port. It answers `initialize`, `notifications/initialized`, `ping`, `tools/list` and
  `tools/call`, and refuses everything else.
- When a session starts, the daemon mints a 256-bit token for it and adds a server named `cadre` to
  the session's MCP servers (`{type: "http", url, headers: {Authorization: Bearer …}}`). Both
  drivers already pass per-session MCP servers to the vendor, and both vendors speak streamable
  HTTP. The token resolves to exactly one session; it is revoked when the session's agent stops.
- `tools/list` is computed **per request** from the roster: enabled, unblocked packages whose
  service scope admits a session. Turning a plugin off removes its tools from the next list.
- `tools/call` builds a `PluginCall` with the session as context (`sessionId`, its cwd) and runs it
  through the same checks a frame's call gets (enabled, blocked, scope) and then the router. The
  answer's `value` becomes the tool result: JSON text, plus `structuredContent` when it is an object.
  A refusal becomes an `isError` result carrying the router's sentence.

### Authority and approval

- **Tools are offered only to sessions the machine's owner started.** A session a relay
  collaborator started gets no `cadre` server: the call runs with owner authority, and handing that
  to a collaborator's agent would let a collaborator do through the agent what their role forbids
  them to do directly. Sharing tools under a collaborator's role is future work.
- **A `write` tool asks first, in CADRE.** The daemon raises an ordinary `permission_request`
  (`tool: "<plugin>__<name>"`, `input`: the arguments) into the session's own event stream and waits
  for the decision. Every client renders it like any other approval, `bypass` mode allows it, and the
  answer is attributed and recorded like any other. This works the same for both vendors: Codex's
  own MCP approval path is not one CADRE answers today. A `read` tool runs without asking.
- Claude would also ask through its own permission hook for every MCP tool. For the `cadre` server
  the host allows that hook automatically, **because the daemon has already gated the call**, so
  the person is asked once, not twice.
- Exposure accepted, as for the approval gate: the token is visible to the agent's own process. It
  buys exactly what the agent can already do (call its own session's tools), and a write still
  needs a human. Another user or a web page cannot use it: the endpoint is loopback only, needs the
  bearer token, and refuses any request that carries an `Origin`.

## First tools

| Plugin | Tool | Method | Access |
|---|---|---|---|
| GitHub, GitLab | `review_requests` | `reviewRequests` | read |
| 2D Asset Studio | `list_projects`, `get_project`, `operation_status` | `listProjects`, `getProject`, `getOperation` | read |
| 2D Asset Studio | `create_project`, `generate_image`, `edit_image` | `createProject`, `createAsset`, `editAsset` | write |
| Godot Play | `status`, `list_projects`, `list_scenes` | `status`, `project.list`, `scene.list` | read |

## Not in this change

- Plugin-run MCP servers (`.mcpb`-style); a plugin's own Node service could host one later.
- Tool results that render UI in the chat (MCP Apps / ChatGPT `outputTemplate`).
- Skills or prompts contributed by plugins.
- Tools for sessions a collaborator started, under the collaborator's role.
- A per-tool "always allow" choice beyond the session's permission mode.
