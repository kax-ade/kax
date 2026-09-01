# Configurable machine names

**Date:** 2026-09-02
**Status:** approved

## Problem

A machine's name is chosen once, at enrolment, and then frozen.

`cadre login` / `cadre machine add` accept `--name`, defaulting to `hostname()`
(`crates/cadre-cli/src/verbs/login_verb.rs:81`). That string is POSTed to
`/enroll/machine`, written into the workspace-scoped `public."Machine"` row
(`services/api/internal/org/machines.go:218`), and served back as
`MachineInfo.name`. After that:

- there is no rename route — `relay/machines.go` registers nine machine routes,
  none of them a `PATCH`;
- `org.machines` has exactly three mutators, none of them a rename;
- the daemon does not know its own name. It reports `machineId`; nothing on the
  uplink carries a name, so `cadred` cannot re-assert one either;
- the GUI has no rename control. `workspacePages/route.ts:71` caches
  `machineName` in the route and notes the staleness is "a trade a rename does
  not currently make anyway".

A machine enrolled from a box called `DESKTOP-4K7QH2` is called that forever, in
every workspace, for everyone.

## Goals

1. Rename a machine within a workspace, from Machine Settings.
2. Set the local daemon's **default** machine name from global settings, so a
   box can be named once rather than per enrolment.
3. Make the relationship between the two explicit and persistent: a workspace
   that has not been renamed **follows** the daemon default; one that has been
   renamed keeps its own name.

## Non-goals

- Renaming a *remote* machine's daemon default from this client. Global settings
  edits the local box only.
- A workspace-wide bulk rename UI.
- Reconciling the name into archives or transcripts. The name is display-only.

## Data model

`public."Machine"` gains one nullable column:

```sql
ALTER TABLE public."Machine" ADD COLUMN "nameOverride" text;
```

The existing `name` column keeps its `NOT NULL` shape and is **redefined as the
daemon-reported default**, seeded at enrolment exactly as today. The effective
name is

```
COALESCE("nameOverride", name)
```

resolved in `toMachineInfo` (`services/api/internal/relay/uplink.go:727`), which
the code already documents as "the one place a `MachineInfo` is made". Every
reader — `GET /machines`, `registry.machine.online`, the new
`registry.machine.updated` — therefore coalesces without further change.

`MachineInfo` gains two fields beside `name`:

| field | meaning |
|---|---|
| `defaultName?: string` | the `name` column: the daemon-reported default |
| `nameOverridden?: boolean` | `"nameOverride" IS NOT NULL` |

They exist so the UI can distinguish "following the default" from "renamed here"
and can offer *Reset to default* without a second round trip.

### Why one nullable column and not two

The alternative was `defaultName text` + `nameOverridden boolean`, keeping `name`
as the effective value. That carries a skew hazard — a boolean that disagrees
with the value beside it — and needs a backfill to decide each existing row's
flag. A single nullable override cannot be inconsistent with itself, migrates
with one statement, and needs no backfill.

### Migration safety

Existing rows get `nameOverride = NULL`, i.e. "following the default". They do
**not** immediately start following a hostname, because a daemon reports a
default only when one is configured (below) and no existing daemon has one. A
machine enrolled with `--name build-box` keeps `build-box` until somebody
deliberately configures a default on that box.

`--name` at enrolment therefore means "the initial default", not "an override".

## Daemon-side default

`~/.cadre/config.json` gains an optional section, absent by default:

```json
{ "machine": { "name": "build-box" } }
```

Read and written through the existing `patch_config` primitive
(`crates/cadred/src/paths.rs:967`) — global write mutex, patch a named top-level
section of a `serde_json::Value` rather than re-serialising a struct, refuse an
unparseable file rather than overwrite it, remove the section when it empties,
write to a scratch path and rename over the target. A `machine_name_version` CAS
token mirrors `custom_models_version`, compared inside the patch closure under
the lock.

### Commands

Mirroring `machine.models.*`:

- `machine.name.read { machineId }`
- `machine.name.write { machineId, name: string | null, expectedVersion? }`
- result event `machine.name.result { name: string | null, hostname: string, version }`

`name: null` clears the section. `hostname` rides along so the GUI can render the
fallback as a placeholder without a second call.

Dispatch follows the models precedent exactly:

- a shared `answer(store, may_write, now, command) -> Option<DaemonEvent>` so the
  local and relay paths cannot diverge;
- a match arm in `crates/cadred/src/host.rs`'s `SessionHost::handle` for the
  local socket, where the caller is the person at the keyboard and may write
  unconditionally;
- a `ForwarderHost` decorator registered in `daemon.rs::binding_host`, resolving
  the caller through `projects::machine_role_resolver`: any role may read,
  `Role::Owner` may write. The decorator is not optional — `SessionManager::handle`
  ends in `_ => {}`, so an unhandled command over a relay is silence rather than
  a refusal.

### Unset means "do not steer"

The daemon advertises a default **only when one is configured**. Clearing the
field removes the section, the daemon stops advertising, and existing workspace
names stay where they are.

The rejected alternative — unset meaning "advertise the hostname" — would rename
every `--name`-enrolled machine to its hostname the first time an upgraded daemon
connected. The field's placeholder shows the hostname and the help text states
that clearing leaves existing names untouched.

### CLI

`cadre login --name` and `cadre machine add --name` default to the configured
value, falling back to `hostname()`. One box, named once.

## Getting the default to the relay

Two paths, both landing in one Go helper
`reconcileMachineDefaultName(ctx, machineID, name)`, which updates `Machine.name`
only when the advertised default differs from the stored one.

**On connect.** `UplinkHello` gains `defaultName?: string`. The reconcile runs
inside `onUplinkHello` (`relay/registry.go:756`) *before* the existing
`announceMachineOnline`, so the `registry.machine.online` broadcast carries the
new effective name for free — no second event, no flicker.

**On change.** A new uplink frame `uplink.machine.name { name }`, fired by the
forwarder on every live binding when the config is written. The relay reconciles
and broadcasts `registry.machine.updated`.

### Why not just re-`announce()`

`announce()` (`crates/cadre-forwarder/src/forwarder.rs:1294`) re-sends the whole
hello, which re-claims the machine fence. A `FenceFenced` outcome drops the hello
and closes the socket (`relay/registry.go:788`). A rename must not be able to
disconnect a machine. A dedicated frame has no fence coupling, no session
re-seed, and no mention re-seed.

`announce()` is also called from only two places today (`start` and the reconnect
`Ready` arm); adding a third caller with different intent would blur what the
function is for.

### Relay writes to `Machine`

This is new for that package: `relay/doc.go:32` records that `Machine.lastSeenAt`
is "read, never written", and the reconcile is the first `Machine` write on the
uplink path. The note gets amended rather than quietly invalidated.

## Rename endpoint

`PATCH /machines/{id}` in `relay/machines.go`, behind the `user` gate (machine
tokens refused).

| body | effect |
|---|---|
| `{ "name": "ci-01" }` | `nameOverride = 'ci-01'` |
| `{ "name": null }` | `nameOverride = NULL`; the effective name reverts to the stored default |

`name` is `z.string().min(1)` when present — an empty string is a 400, not a
reset. Reset is `null`, explicitly.

### Authorization

`CanManage(EffectiveRole(ctx, principal, RoleScope{MachineID: id}))` — the
machine owner or a workspace manager, using the relay-local lattice twin at
`relay/role.go:63`.

This deliberately does **not** reuse `ownerOnly` (`relay/machines.go:658`), which
the fence, shares and permission routes use and which admits the owner alone. A
workspace manager who can already grant and revoke everyone's access to a machine
can name it. Failures go through the existing `conceal(w)`, so "no such machine"
and "not yours" stay byte-identical.

### Broadcast

New event `registry.machine.updated { machine: MachineInfo }`, broadcast to
`machineRooms(machine)` — the same audience as `.online`. The `registry.*` family
has no "changed" event today, so without it a rename would be invisible to every
other client until that machine's next uplink connect.

`online` in the payload is the machine's real current state, not a hardcoded
`true` as in `announceMachineOnline`; a rename says nothing about liveness.

Client side, `applyRegistryEvent` (`packages/client/src/store/store.ts:2358`)
gains one case that replaces the roster entry.

## UI

### Machine Settings — a new `general` section

`MachineSettingsSection` (`workspacePages/route.ts:52`) gains `"general"`, first
in the rail ahead of View / Local folders / Providers / Permissions.

The section renders a name input seeded with the effective name, a **Rename**
button enabled only when the value is dirty and non-empty, and a **Reset to
default** button shown only when `nameOverridden`. Help text names the default
being followed or overridden. For a caller without manage rights both controls
are disabled with a `title`, matching `workspace/GeneralSection.tsx:25`.

The input re-seeds when the machine changes, the same guard
`workspace/GeneralSection.tsx:31` uses for workspaces.

### Global Settings — Connection

A **Default machine name** field beside the daemon URL: input, Save, placeholder
= this box's hostname, help text explaining that every workspace which has not
renamed this machine will follow it, and that clearing leaves existing names
untouched.

Desktop only. In web mode there is no local daemon and the field is hidden.

The Connection section already holds a **Display name** field which is the
*human's* name (`store.ts:598`) — adjacent to a machine name field that is an
easy misread, so its label copy is disambiguated in the same change.

### There is no "apply to all" checkbox

The per-workspace override *is* the "or not". A workspace that has never been
renamed follows the default; one that has been renamed does not, until somebody
presses Reset to default. Nothing needs a toggle, and a toggle would have to
answer "apply to all *now*, or *from now on*" — a question the inherit model
never raises.

## Testing

Each layer is fenced by a test that fails without the change.

**Rust.** Config round-trip including clear-and-remove; the CAS token; the
`answer()` read/write permission split; the forwarder emitting
`uplink.machine.name` on change and `defaultName` on hello; the CLI defaulting
`--name` to the configured value.

**Go.** The coalesce in `toMachineInfo`; `PATCH` authorization across machine
owner, workspace manager and plain member (concealed); rename and reset; the
reconcile on hello and on frame, including the no-op when the default is
unchanged; the `registry.machine.updated` payload and audience.

**Client.** The General section's permission gating and Reset visibility; the
settings field's save and clear; `registry.machine.updated` in
`applyRegistryEvent`; one Playwright scenario renaming a machine end to end.

**Protocol.** `crates/cadre-protocol/src/generated.rs` and the Go artifacts are
regenerated, never hand-edited.

## Files

Roughly 25, across four languages, each layer a copy of a pattern already in the
file it lands in.

- `packages/protocol/src/{relay,commands,events}.ts`
- `services/api/migrations/`, `internal/org/machines.go`,
  `internal/relay/{machines,registry,uplink,store,doc}.go`
- `crates/cadred/src/{paths,host,daemon,machine_name}.rs`,
  `crates/cadre-forwarder/src/forwarder.rs`, `crates/cadre-cli/src/verbs/`
- `packages/client/src/components/machine/GeneralSection.tsx`,
  `workspacePages/{route.ts,MachineSettingsPage.tsx}`,
  `components/settings/ConnectionSettings.tsx`, `store/{store,controller}.ts`,
  `relay/registry.ts`, `i18n/catalogs/en/`
