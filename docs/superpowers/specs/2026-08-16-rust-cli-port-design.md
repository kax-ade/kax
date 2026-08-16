# Porting the `cadre` CLI to Rust

**Status:** design, approved 2026-08-16
**Branch:** `worktree-rust-cli-port`, based on `a0396ee`

## Why

Three outcomes, in the order they matter:

1. **Kill the Node dependency.** Not only for the terminal CLI. The desktop app shells out to a
   *bundled Node engine* — `packages/client/src-tauri/src/exec.rs` runs `node <engine>` with
   `CADRE_ENGINE` — so today installing CADRE means installing Node twice over.
2. **Make the Rust daemon reachable.** `crates/cadred` was merged in #106 with 1,543 tests green
   and **nothing spawns it**. Outside `crates/`, no doc, script or config mentions it. The CLI is
   the missing link between a finished port and a shipped one.
3. **Finish the migration.** #106 ported the daemon, #112 retired the TypeScript relay. This is
   the last component with two implementations.

Startup speed is explicitly *not* a goal. It will improve; nothing here is justified by it.

## What is already done

The port is further along than a line count suggests.

| | |
|---|---|
| `packages/cli` | 6,405 non-test lines, 25 files (13,334 with tests) |
| Already ported | `daemon.ts` + `host.ts`, 803 lines — `crates/cadred` is scoped in its own manifest as "`packages/cli/src/{host,daemon}.ts` and `cadre up`'s daemon half", and already carries `lock.rs` |
| Dependencies | **all six exist in Rust**: `@cadre/crypto`, `@cadre/protocol`, `@cadre/transport`, `@cadre/adapter`, `cadred`, and `zod` → `serde` |
| Genuinely remaining | ~5,600 lines: `cli.ts` dispatch (1,349), `daemon-control/*` (~2,300), `run.ts` (460), `pair`/`invite`/`session-client`/`fanout`/`format` (~800) |

## Decision: one binary, not two

`crates/cadred` becomes a **library**. A new `crates/cadre-cli` owns `main.rs` and produces a
single `cadre` binary containing every verb *and* the daemon.

This was checked against the two obvious precedents rather than argued from taste.

**Docker ships many binaries and its CLI cannot start its daemon.** Verified on this machine:
`docker.exe` is only a client, `dockerd` is not even in the user-facing `bin/`, subcommands are
themselves separate binaries (`cli-plugins/docker-buildx.exe`, `docker-compose.exe`), the CLI
talks over `npipe:////./pipe/dockerDesktopLinuxEngine`, and `com.docker.backend.exe`'s parent is
Docker Desktop rather than any `docker` invocation.

That layout follows from a constraint CADRE does not share. `dockerd` is a root-owned system
service, one per machine, shared by every user; its lifecycle therefore belongs to a supervisor
(systemd, Docker Desktop) and cannot belong to the client. CADRE's daemon is per-user,
per-project, started on demand, with no supervisor anywhere.

**Caddy is the precedent that matches, and it ships one 48 MB static binary.** From `caddy help`:
`caddy run` is the foreground server, `caddy start` is the background one, and "the CLI can act as
an HTTP client" against the admin socket the running instance opens. Line for line that is what
CADRE already does:

| CADRE today | Caddy | Docker |
|---|---|---|
| `cadre up` composes the daemon in-process | `caddy run` | *(cannot)* |
| autostart spawns it detached | `caddy start` | systemd owns it |
| `ps`/`attach`/`spawn` over the loopback WebSocket | admin API | named pipe |
| one artifact | one binary | many |

Copying Docker would mean inventing two problems CADRE does not have — resolving `cadred`'s path
at runtime, and a `cadre`/`cadred` version skew — which Docker tolerates only because it must.

**The approval hook permits this.** `cadre-adapter` writes `"<current_exe>" --approve-hook` into
every gated session's `--settings`, and `should_run_approval_shim` uses `args.nth(1)`, so the flag
is honoured **only as the first argument**; its own test asserts `["cadred", "up",
"--approve-hook"]` is *not* a shim invocation. A single binary is therefore safe provided `main`
dispatches the shim before any subcommand parsing. That ordering is a requirement, not a detail.

## Architecture

```
crates/cadre-cli/          new: main.rs + the verb surface
  main.rs                  1. --approve-hook as argv[1] -> shim, exit
                           2. otherwise parse subcommand
crates/cadred/             becomes a library (main.rs moves out)
```

Everything else is reuse: `cadre-transport` and `cadre-protocol` already speak the daemon
protocol, so client verbs need no new transport.

No `clap` unless a verb demands it. `cadred`'s manifest records the reasoning for its own four
flags and says the decision "should be revisited *then*, with the surface that justifies it" —
the full CLI surface is that justification, so `clap` is permitted here where it was refused in
`cadred`. This is the one place the two crates deliberately diverge.

## Command surface

Ported verbatim except where noted.

- **Daemon lifecycle** — `up` (foreground), and `daemon start|stop|restart|status|logs|enable|disable`
- **New top-level `stop` and `restart`** — the only additions. Both verbs already exist under
  `cadre daemon`; promoting them is symmetric with `up` being top-level, has precedent (`status`
  and `logs` already exist at *both* levels), and matches `caddy start`/`caddy stop`.
  **`cadre daemon …` keeps working unchanged**: `packages/client/src-tauri/src/argv.rs` allowlists
  exactly `daemon start|stop|logs|status` and *rejects* bare verbs, so the top-level forms are for
  humans and must not replace the nested ones.
- **Client verbs** — `ps`, `attach`, `spawn`, `run`, `status`, `logs`
- **Auth and setup** — `login`, `pair`, `invite`, `workspaces`

## What is deleted rather than ported

`daemon-control/engine.ts` (379 lines), `build:engine`, `tsup.bundle.config.ts` and
`scripts/pack-engine.mjs` exist only to bundle a Node runtime so a detached daemon can be spawned.
A static binary re-execs itself. This is subtraction, not translation, and it is the single
largest reason the port is smaller than 6,405 lines implies.

`zod` schemas become `serde` derives.

## Sequencing

Six PRs. Each leaves `main` green and a working CLI on disk; none is a long-lived branch, because
this repo has twice been bitten by drift (the #106/#107 generated-artifact collision, and PR #73
sitting 277 commits behind).

| PR | Contents | Unblocks |
|---|---|---|
| 1 | `crates/cadre-cli`, `up`, top-level `stop`/`restart`, `daemon {start,stop,restart,status,logs}` | `dev:daemon` switches to the binary |
| 2 | `ps`, `status`, `logs`, `--json` parity | read-only verbs usable |
| 3 | `spawn`, `attach`, `run` | the PTY / terminal-takeover work |
| 4 | `login`, `pair`, `invite`, `workspaces` | auth flows |
| 5 | Tauri `exec.rs` → the binary; engine bundle and `pack-engine.mjs` deleted | **Node no longer needed to run CADRE** |
| 6 | delete `packages/cli` and `packages/daemon` | one implementation per component |

`@cadre/protocol`, `@cadre/transport` and `@cadre/crypto` **stay**. The webview imports all three
and is not being ported.

## Testing

Each PR ports its tests with it. The TypeScript suite is 6,929 test lines and is the specification
of the behaviour being moved — it is a resource, not ballast. Until PR 6 the two CLIs coexist, so
any Rust verb can be differentially checked against its TypeScript original.

CI already covers this: the `rust (daemon crates)` job added in #110 runs `cargo test --workspace`
over `crates/`, so a new member crate is gated the moment it exists.

## Risks

1. **`run.ts` (460 lines), terminal takeover.** `cadre run claude` wraps a real terminal in raw
   mode. `cadre-shell` already does PTY work, which reduces this but does not remove it. Highest
   technical risk; scheduled in PR 3 rather than early, so the cheap wins land first.
2. **`autostart.ts` (603 lines), OS-login registration.** Per-platform, and the least
   test-coverable from a dev machine. Highest environmental risk.
3. **Distribution changes shape.** `cadre` ships today as `npm i -g cadre`; a Rust binary does
   not. The expected answer is an npm wrapper shipping prebuilt binaries per platform (esbuild's
   model), which keeps `npm i -g cadre` working while removing Node from the *runtime*. **Open,
   and deliberately not settled here** — it blocks PR 5 and nothing earlier.

## Open questions

- **Distribution channel** (above). Decide before PR 5.
- **Does `packages/daemon` have consumers outside `packages/cli`?** Believed not — the desktop app
  talks to the daemon over the wire and imports only `@cadre/protocol`, `@cadre/transport` and
  `@cadre/crypto` — but PR 6 must verify rather than assume.
