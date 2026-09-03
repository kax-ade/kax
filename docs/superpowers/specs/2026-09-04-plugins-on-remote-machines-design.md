# Plugins on remote machines

**Date:** 2026-09-04
**Components:** `cadred`, `transport`, `desktop`
**Status:** approved

## Problem

The plugin system (#586) is local-machine only at three chokepoints, each a deliberate v1 fence:

1. `MultiMachineTransport.send` **drops** `machine.plugins.*`, `machine.node.*` and `plugin.call`
   in the arm that also drops shell commands, so nothing plugin-related ever leaves a relay client.
2. The daemon's relay host chain wraps `RelayAssetStudioHost`, which **refuses** every Asset
   Studio `plugin.call` with "unavailable on this transport", and answers no `machine.plugins.*`
   or `machine.node.*` at all (they fall to the session manager's `_ => {}` and time out).
3. The client's `machinePluginsReachable` is `context.kind === "local" && no fanout`, and the
   Plugin Store renders a "switch to local" card in any other context.

So a session on a remote machine has no Plugins menu, no Asset Studio, and no Plugin Store —
while the daemon side already resolves the requester's share role for exactly this case
(`asset_studio/authz.rs` uses the filesystem authorizer, which serves relay callers today).

## Design

The rule is the one every other machine-scoped subsystem already follows: **a command about a
machine goes to that machine's daemon, and the daemon applies the caller's share role.** Nothing new
is invented; the three fences come down and the same code answers on both transports.

### Daemon

- **`RelayAssetStudioHost` answers instead of refusing.** A studio `plugin.call` over a binding
  goes through the same `Router::handle_authorized(call, ctx, generation)` the local socket uses,
  with `RelayFsContext::of(caller)` as the reply context — the relay context the filesystem
  already built, whose `reply_binary` carries download chunks as sealed `binary.frame` envelopes.
  The call is **spawned** (like `machine.providers.discover`), because a studio call can hold the
  service lock for two minutes and `ForwarderHost::handle` must not stall the connection's other
  commands behind it; ordering is not a property a `requestId`-correlated call needs. A disabled
  plugin is refused with the local socket's sentence. Authorization is the router's own: the
  relay caller's identity resolves to a role through `FsAuthorizer::role_of`; an observer gets the
  studio's read verbs and is refused writes — the daemon gate the client's presence check defers to.
- **`RelayPluginsHost`** (new decorator in `plugins.rs`) answers `machine.plugins.read`,
  `.setEnabled`, `.config.read`, `.config.write` and `machine.node.read`, `.write`, `.install`.
  Reads need any role; writes and the install need `owner` — the rule `RelayModelsHost` states for
  the models, name and providers. The revision counter, the studio settlement on disable and the
  post-write broadcast move out of `SessionHost`'s inline block into one shared
  `PluginsService`, so the two surfaces cannot number snapshots differently or settle the studio on
  one transport and not the other. The Node commands are spawned as on the local socket.

### Transport

`machine.plugins.*` and `machine.node.*` route by `machineId`; `plugin.call` by
`context.machineId` — the same `route(this.clients.get(id), command)` the `machine.models.*` arms
use. They leave the shell arm. Binary download chunks already route by `header.machineId`.

### Client

- `machinePluginsReachable(machineId)` becomes "the machine is a known row in the active context"
  — local or relay — so the automatic roster read runs for every online machine, the session header
  grows its Plugins menu for a remote session, and `openPluginEditor` works for it. The pane opens
  through the same `editorService.openEditor` with no group named, which `directBuddyOpens` routes
  into the **right column** (the reference group) exactly as for a local session.
- The Plugin Store loses its local-only card. Its machine is `preferredMachineId` (the route's),
  else the active session's, else the local machine; writability is the machine's share role
  (`useMachineWritable`), which the daemon enforces anyway. The `switchToLocal` path goes.
- The Node runtime section is reusable for any machine: `NodeRuntimeSettings` takes a `machineId`
  and appears on the remote machine's Machine Settings page as well as in Settings › Connection
  for the local one. The Plugin Store's "Set up Node…" routes to whichever of those applies.

### Testing

Rust: the relay host chain answers a studio call for a collaborator, refuses a write for an
observer, refuses when disabled; `machine.plugins.setEnabled` over relay by an owner disables and
revokes; by a non-owner is refused; `machine.node.read` any role, `.write` owner only. TS:
transport routes the three families by machine; controller reads rosters for relay machines;
Plugin Store renders and installs for a remote machine; the settings section on Machine Settings.
e2e: a relay scenario with a remote session opens Asset Studio in the right group.
