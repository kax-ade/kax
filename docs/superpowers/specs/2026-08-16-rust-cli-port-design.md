# Porting the `cadre` CLI to Rust

**Status:** design, revised 2026-08-16 after an independent review
**Branch:** `worktree-rust-cli-port`, based on `a0396ee`

## Why

Three outcomes, in the order they matter:

1. **Remove Node from the *runtime*.** Not only for the terminal CLI: the desktop app shells out
   to a bundled Node engine — `packages/client/src-tauri/src/exec.rs` runs `node <engine>` with
   `CADRE_ENGINE` — so a CADRE install carries a Node runtime twice over.
   **Scope of the claim:** this is about running CADRE, not installing it. If the chosen
   distribution channel stays npm, `npm i -g cadre` still needs npm present. The claim is only
   honest if the wrapper `exec`s a native binary and no JavaScript sits on the startup path;
   see *Distribution*.
2. **Make the Rust daemon reachable.** `crates/cadred` merged in #106 with 1,543 tests green and
   **nothing spawns it** — outside `crates/`, no doc, script or config mentions it. The CLI is the
   link between a finished port and a shipped one.
3. **Finish the migration.** #106 ported the daemon, #112 retired the TypeScript relay. This is
   the last component with two implementations.

Startup speed is explicitly *not* a goal.

## What is already done

| | |
|---|---|
| `packages/cli` | 6,405 non-test lines, 25 files (13,334 with tests) |
| Already ported | `daemon.ts` + `host.ts`, 803 lines — `crates/cadred`'s manifest scopes it as "`packages/cli/src/{host,daemon}.ts` and `cadre up`'s daemon half"; it already carries `lock.rs` |
| Rust equivalents exist for | `@cadre/crypto`, `@cadre/protocol`, `@cadre/transport`, `@cadre/adapter`, `cadred` |

**Line accounting, exactly.** 6,405 total − 803 already ported = 5,602 to account for. Of that,
379 (`daemon-control/engine.ts`) is replaced rather than translated, leaving **5,223 to port**.
The named modules below total 4,909; the remaining ~314 lines are the small files
(`port-helpers`, `error-file`, `index`, `format`, `deps`) not itemised here. Earlier drafts of
this spec quoted round numbers that did not reconcile — these do.

| module | lines | note |
|---|---|---|
| `cli.ts` | 1,349 | verb dispatch |
| `daemon-control/*` | 2,300 | incl. `autostart.ts` 603 + `autostart-artifacts.ts` 223 |
| `run.ts` | 460 | terminal takeover |
| `pair`/`invite`/`session-client`/`fanout` | 800 | incl. real client-side work — see *Architecture* |

**`zod` → `serde` is not a free conversion.** `serde` derives deserialize *structure*; they do not
carry Zod's refinements, defaults, `.catch()`, discriminated-union behaviour, unknown-key policy
or error text. This repo has already been bitten by exactly that: the Go relay's `pathStyle`
decode was written stricter than its TypeScript original because `.catch(undefined)` swallows
*every* parse failure, not merely an unknown enum member (fixed in #112). **Every externally
supplied schema needs an explicit parity inventory**, per verb, in the PR that ports it.

## Decision: one binary, not two

`crates/cadred` becomes a **library**. A new `crates/cadre-cli` owns `main.rs` and produces a
single `cadre` binary containing every verb *and* the daemon.

**The precedents, stated carefully.** Docker ships many binaries and its CLI cannot start its
daemon — verified on this machine: `docker.exe` is only a client, `dockerd` is absent from the
user-facing `bin/`, subcommands are themselves binaries (`cli-plugins/docker-buildx.exe`), the
client talks over `npipe:////./pipe/dockerDesktopLinuxEngine`, and `com.docker.backend.exe`'s
parent is Docker Desktop, not any `docker` invocation. That is one installation's layout, and it
is **not** evidence of a universal rule: Docker also supports rootless per-user daemons, multiple
daemons and remote contexts. The split is best read as a consequence of Docker's *usual*
deployment — a shared, supervised, often privileged daemon — rather than a law.

Caddy is the closer analogue, and ships a single static binary (48 MB in `caddy:2-alpine`; a
per-build figure, not a property of the project). From `caddy help`: `caddy run` is the foreground
server, `caddy start` the background one, and "the CLI can act as an HTTP client" against the
admin socket the running instance opens. That maps onto `cadre up`, autostart, and
`ps`/`attach` respectively.

**"One artifact" is true per installation, not globally.** The Tauri app bundles its own copy as a
sidecar, and an npm channel ships one package per platform. What the decision buys is that *within
one installation* there is no second executable to locate at runtime and no `cadre`/`cadred`
version pair to keep in step.

**The approval hook permits this but does not justify it.** `cadre-adapter` writes
`"<current_exe>" --approve-hook` into every gated session's `--settings`, and
`should_run_approval_shim` reads `args.nth(1)`, so the flag is honoured only as the first
argument — its own test asserts `["cadred", "up", "--approve-hook"]` is not a shim invocation.
Two consequences are **requirements**, not observations:

- `main` must dispatch the shim **before** any subcommand parsing.
- The current guard also accepts `cadre --approve-hook <anything else>`. The port must check the
  exact invocation (argv length 2), so a stray flag cannot turn a CLI call into a stdin-reading
  shim.

### The failure mode this introduces, measured

A single binary does **not** abolish version skew, and on Windows it adds a real hazard. Measured
here:

```
delete a running .exe : Access is denied.
rename a running .exe : ok
```

So while any daemon is running, `cadre.exe` **cannot be deleted or overwritten** — which is what
`npm` does on upgrade — but it *can* be renamed, which is what installers do. With two binaries
the CLI could be replaced while a daemon kept running from its own image.

Consequences carried into the plan rather than waved off:

- The upgrade path must **rename-then-replace**, never delete-then-write, on Windows.
- A running daemon keeps executing the *old* image until restarted; `cadre restart` is therefore
  part of the upgrade story, not a convenience.
- **PR 1 must settle the executable-path question**, because both the approval hook and autostart
  persist an absolute path. If distribution puts the binary in a versioned directory, those
  persisted paths dangle after an upgrade. Whatever the channel, the port must resolve a stable
  path (or re-resolve on start) rather than trusting a stored `current_exe()`.

## Architecture

```
crates/cadre-cli/   new: main.rs + the verb surface
  main.rs           1. exact `--approve-hook` invocation -> shim, exit
                    2. otherwise parse subcommand
crates/cadred/      becomes a library (main.rs moves out)
```

`clap` is permitted here though `cadred` refused it: `cadred`'s manifest says the decision "should
be revisited *then*, with the surface that justifies it", and the full verb surface is that
justification.

**Client verbs are not free.** `cadre-transport` and `cadre-protocol` implement the daemon's
protocol, but that is the *server* side. `attach`, `run` and `spawn` additionally need connection
establishment, request correlation, event streaming, reconnect and closure handling, backpressure,
and terminal fan-out — which is precisely what `session-client.ts` and `fanout.ts` are. Those are
ports, not reuse.

## Command surface

Ported verbatim except where noted.

- **Daemon lifecycle** — `up` (foreground); `daemon start|stop|restart|status|logs|enable|disable`
- **New top-level `stop` and `restart`** — the only additions. Both already exist under
  `cadre daemon`; promoting them is symmetric with `up`, has precedent (`status` and `logs` exist
  at both levels), and matches `caddy start`/`caddy stop`.
  **`cadre daemon …` must keep working unchanged**: `src-tauri/src/argv.rs` allowlists exactly
  `daemon start|stop|logs|status` and *rejects* bare verbs.
- **Client verbs** — `ps`, `attach`, `spawn`, `run`, `status`, `logs`
- **Auth and setup** — `login`, `pair`, `invite`, `workspaces`

## What is replaced rather than deleted

An earlier draft called the engine bundle "subtraction". That was wrong. `engine.ts` (379),
`build:engine`, `tsup.bundle.config.ts` and `pack-engine.mjs` are **two** things: the detached-spawn
mechanism *and* the desktop execution boundary (`exec.rs` runs `node <engine>`). Removing them
requires a replacement on the desktop side — a per-target Rust sidecar, Tauri `externalBin`
configuration with target-triple naming, bundle placement, executable permissions and lookup
logic. That is work, scheduled in PR 5, not a line-count saving.

## Sequencing

Seven PRs. Each leaves `main` green **and a working CLI on disk**.

| PR | Contents | Notes |
|---|---|---|
| 1 | `crates/cadre-cli`; `up`; top-level `stop`/`restart`; `daemon start\|stop\|restart\|status\|logs`; **the executable-path decision**; **`dev:daemon` switched to the binary in this PR** | root `package.json` script moves here, not later |
| 2 | `status`, `logs`, `--json` parity; the relay REST reads and the session-event formatter | read-only, daemon-local |
| 2b | **The client-side relay transport** — a Rust `RelayTransportClient` | **discovered dependency, see below** |
| 2c | `ps` | needs 2b |
| 3 | `spawn`, `attach`, `run`; `session-client` + `fanout` | needs 2b; PTY / terminal takeover; highest technical risk |
| 4 | `login`, `pair`, `invite`, `workspaces` | auth flows |
| 5 | `daemon enable\|disable` — `autostart.ts` + `autostart-artifacts.ts` (826 lines), per-OS login registration | previously missing from the plan entirely |
| 6 | Tauri `exec.rs` → sidecar binary; `externalBin` wiring | desktop stops needing Node |
| 7 | delete `packages/cli`, `packages/daemon`, `engine.ts`, `build:engine`, `tsup.bundle.config.ts`, `pack-engine.mjs` — **together** | the engine tooling may not be deleted before this |

### The dependency this plan missed

`ps` was scheduled in PR 2 as a "read-only verb". It is not daemon-local: it reads its sessions
from `session.list.result` frames arriving over a **relay** transport (`cli.ts:1187-1203`), through
`MultiMachineTransport`. That type is ported — and its own module docs, written before this plan
existed, record the gap:

> The TypeScript defaults `clientFactory` to `new RelayTransportClient(...)` — the client-side
> relay transport, `packages/transport/src/relay-client.ts`. **That file is not ported anywhere in
> this workspace**… So `client_factory` is **required** here. A default that built something
> plausible would be the guess this workspace's manifests keep refusing to commit.

So `ps` cannot be finished without a Rust client-side relay transport, and neither can `attach`,
`spawn` or `run`. It is one dependency under four verbs, and this plan put the dependency *after*
two of them — the same ordering error the first review caught elsewhere.

**A `ps` wired to the roster alone would not be degraded, it would be wrong**: it would print
`(no sessions)` under every online machine, including machines running other people's work, with
nothing on screen to say the transport was missing. The verb is therefore left unregistered and
`verbs/mod.rs` says why, rather than shipping a confident wrong answer.

**Status: PR 2b is done.** The transport is `crates/cadre-forwarder/src/relay_transport.rs` — a
module rather than a crate, because `multi_machine.rs` (its consumer) and `forwarder.rs` (its
mirror) are already there and every dependency it needs is already an edge of that crate; the
argument is written out in the module header. It carries the seal, `KeyGrant` unwrapping, the
machine-key pin, scope selection, the §7.11/§7.13/§7.14 size policy in both directions, reconnect
grant re-fetch and the narrow close announcement. **The WebRTC data path is not ported**, and the
eight `relay-client.test.ts` cases that drive a peer are named as unported in
`crates/cadre-forwarder/tests/relay_transport.rs` rather than quietly missing — the relay socket is
§7.13's floor and has to carry everything the channel would, so this is a lost hop rather than a
lost capability.

`ps` is therefore **wireable but still unwired**: `MultiMachineTransportOptions::client_factory`
now has something real to return, and
`crates/cadre-forwarder/tests/live_relay.rs::a_relay_transport_client_lists_a_machines_sessions_through_the_real_relay`
drives exactly the verb's round trip — grants over `GET /machines/:id/keys`, a `session.list`
sealed to the machine key, a targeted `session.list.result` back — against the real Go relay
binary. Registering the verb is PR 2c and is not part of this change.

Two ordering rules, both from review:

- **The engine tooling and `packages/cli` die in the same PR.** Deleting `build:engine` while the
  TypeScript CLI still ships would leave it unable to build or spawn detached — breaking the
  differential testing this plan depends on.
- **Nothing deletes a TypeScript package until its Rust replacement is merged and used.**

`@cadre/protocol`, `@cadre/transport` and `@cadre/crypto` **stay**; the webview imports all three.

## Testing

Each PR ports its tests with it. The TypeScript suite is 6,929 test lines and is the specification
of the behaviour being moved. Until PR 7 both CLIs exist, so every Rust verb can be differentially
checked against its TypeScript original — this is the plan's main safety net and the reason for
the ordering rules above.

The `rust (daemon crates)` CI job (#110) runs `cargo test --workspace` over `crates/`, so
`cadre-cli` is gated **once it is added as a workspace member** — PR 1 must do that explicitly.

**What CI does not cover, and must be checked by hand per PR:** `dev:daemon`, autostart registration
on each OS, npm installation, and replacing a running binary on Windows. None of these have a job
today. Tauri sidecar resolution and bundling was on that list until PR 6 wired `externalBin`: the
resolution half is now `paths.rs`'s drift guards on every PR, and the bundling half is the
`installer` workflow, which installs the artifact and runs the `cadre.exe` it finds beside the app —
on Windows only, so macOS and Linux placement remains hand-checked.

## Risks

1. **`run.ts` (460), terminal takeover.** `cadre-shell` already does PTY work; this remains the
   highest technical risk. PR 3.
2. **Autostart (826), per-OS login registration.** Least testable from a dev machine. PR 5.
3. **Windows binary replacement** — measured above. Affects the upgrade path and PR 1's
   executable-path decision.
4. **Schema parity** — every `zod` schema needs an explicit inventory, not a mechanical `serde`
   translation.

## Open questions

- **Distribution channel.** Blocks PR 6/7 only. An npm wrapper shipping prebuilt per-platform
  binaries (esbuild's model) keeps `npm i -g cadre` working and removes Node from the runtime —
  but only if the wrapper `exec`s the binary directly. Must also satisfy the rename-then-replace
  constraint above.
- **Consumers of `packages/daemon` beyond `packages/cli`.** The belief that only the CLI consumes
  it comes from an *import* search, which cannot see build scripts, release jobs, Tauri bundle
  configuration or test fixtures that consume package *outputs*. PR 7 must verify by those means
  before deleting anything.
