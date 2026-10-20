# unreal-farm — design (daemon RPC for cross-machine runs)

Decided with the maintainer on 2026-10-20: the farm is built as a **daemon RPC for cross-machine
runs**, not as a client-side contribution. This supersedes, for this one feature, Phase 5's D6
deferral ("daemon↔daemon links: not built … revisit if a daemon-orchestration feature appears",
`docs/superpowers/specs/2026-06-14-phase5-multimachine-overview.md:76`) — a service on one machine
asking another machine to start a run is exactly that feature. It is **not** a general
daemon↔daemon link: the daemon stays a client of the relay, as `cadre ps` and `cadre attach` are.

## What the farm is

`cadre.unreal-farm` — a service whose tools take a **machine** and a project: cook/package on the
build box, with the run's parsed log available to everyone in the session. On UE this is
`unreal-build`'s `cook.start` / `package.start` and its `run.*` read tools, running there;
the farm is machine targeting, not a second build tool. Reuses `unreal-shared/run-handlers.mjs`'s
parser on the answering side, as the issue asks.

## The two pieces

### 1. Daemon: a peer call (`cadred`)

**Outbound.** The daemon already holds everything a caller needs: its ed25519 identity
(`RelayRest` in `crates/cadre-forwarder/src/rest.rs:104-111` — relay URL, machine id, public and
secret key) and a `RelayTransportClient` it can build from the same options the CLI uses
(`crates/cadre-cli/src/verbs/ps_verb.rs:121-140`). A small `PeerCaller` in `crates/cadred`:

- keeps one pooled client per target machine id (`MultiMachineTransport`, `crates/cadre-forwarder/src/multi_machine.rs:217`);
- dials the relay as the **owner of the originating session**, not as a machine — the relay's
  `relay.frame` path only admits a user principal (`services/api/internal/relay/server.go:1193-1218`),
  and a machine principal neither joins a room nor holds grant material. So the peer call travels
  on the *session owner's* identity;
- sends a `plugin.call` addressed at the target (`machineId` is already a required field of
  `PluginContextRef`, `packages/protocol/src/plugins.ts:902-905`, and "the transport routes by this
  field", `:899-901`) and awaits the `plugin.result` by `requestId`. **No protocol change**: the
  envelope and its result already exist and are already machine-addressed;
- bounds the round trip (plumbing rule, DESIGN §6): N seconds then "unanswered", never held.

**Inbound.** None — the target daemon answers a normal `plugin.call` over its existing uplink, with
the identical authorization it gives a client's call: role resolved from the relay-stamped sender
(`crates/cadred/src/asset_studio/authz.rs:86-126`, write refused for a read-only role at
`crates/cadre-fs/src/authorizer.rs:921-923`). A daemon-originated call is a user's call.

**The fence to relax, deliberately.** `RelayPluginsHost::handle` refuses a relay-delivered
`plugin.call` whose `context.machine_id` is not this machine
(`crates/cadred/src/plugins/mod.rs:1882-1897`). That stays — the refusal is about *addressing*, not
about who sent it. What changes is only the caller side: a daemon may now originate what a client
originates.

### 2. The plugin (`cadre.unreal-farm`)

Tools: `list_machines` (the relay roster, filtered to machines sharing the project's path), `cook`,
`package`, `status`, `errors`, `log`, `cancel`. Each names `machineId` and the project (by the same
`.uproject` id on both machines). The service is `runtime: node`, like every Unreal plugin; the
peer call reaches it as a method on the daemon's plugin RPC rather than as a hidden HTTP call —
see "open point" below.

## Constraints carried from the survey

- **Serialized inbound loop.** `serve_events` awaits one frame at a time
  (`crates/cadre-forwarder/src/forwarder.rs:1137-1164`); a 300 s plugin call on an uplink blocks
  every other command on it. The pooled peer client dials a *separate* connection, so the blocking
  is on the caller's peer client, not on either daemon's main uplink — the reason the pool is used
  rather than the daemon's existing connection.
- **No reply context for a machine.** Replies are `targetUserId` unicasts
  (`crates/cadre-forwarder/src/forwarder.rs:3432-3444`); the peer client is a user principal with a
  `user:` room, so it receives them normally.
- **`session.machine_id` is not trustworthy in the daemon** (client-supplied `"cli"`, corrected only
  on the way out, `crates/cadre-forwarder/src/forwarder.rs:3503-3533`). The farm does not read it;
  the chosen machine is named by the call.
- **Owner-only tool registration.** Agent tools reach only owner-local sessions
  (`crates/cadred/src/adapters.rs:412-424`), so the farm's tools exist in the owner's session — the
  same rule as every plugin tool.

## Open point (needs a decision from the maintainer before building)

The plugin service is a **child process**; the peer call lives in the **daemon**. A Node service has
no up-call into the daemon, so one of:

- **(a) A daemon-runtime farm service.** The farm's tools are declared in the manifest and
  implemented in Rust next to `godot-play` (`crates/cadred/src/godot_play/mod.rs:387-451` is the
  shape), calling the peer client directly and the target's `unreal-build` service through it. No
  Node child, no extra hop; the manifest is the same, minus `runtime: node`. Most honest, most code
  in the daemon.
- **(b) A Node service, with a daemon host method it can call.** Add `farm.call` (or a general
  `peer.call`) to the daemon's plugin host so a child can make a peer call; the service stays Node
  and thin. A new capability surface in the host, but it keeps the daemon generic.
- **(c) The tool is daemon-routed, the service is not involved.** The agent tool goes straight to a
  daemon method that does the peer call; no farm package at all. Simplest, but the issue asks for a
  plugin and the Linux/macOS/Win behaviour would live in one place with no per-plugin version.
