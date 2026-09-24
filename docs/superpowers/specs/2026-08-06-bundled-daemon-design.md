# CADRE Bundled Daemon — Design Spec

**Date:** 2026-08-06
**Status:** Design — decisions locked with the user (§2). Work item #1 is **done**; the rest is ready
for per-item planning.
**Goal:** Open the CADRE desktop app and work locally with **no terminal**. Exactly **one** `cadred`
is connected at a time. The app either **adopts** a daemon that is already running or **starts the
bundled one**; either way it never kills it, and a daemon the app started keeps running after the app
closes.
**Scope:** the daemon build fix that made `cadre up` fail from its built output (**done**, §3); the
Node-runtime acquisition decision; adopt-vs-start as the entire lifecycle; detached spawn + file
logging; one-daemon-per-state-directory enforcement; localhost security; platform differences;
dev-vs-bundled paths; testing.
**Non-scope, explicitly:** multiple concurrent daemons, an instance registry, discovery, a
daemon-manager executable, and reducing the daemon's memory footprint (a separate spec — §9).
OS-login auto-start was non-scope for v1 and has since been built as the documented follow-up (§11).
**Location:** `packages/daemon` (nothing, after §3), `packages/cli` (engine resolution, detached
spawn, probe, `cadre daemon {start,stop,status,logs}`, log sink, state-dir lock),
`packages/protocol` (`daemon.info`, `daemon.shutdown`, `client.hello.token`), `packages/transport`
(local-socket auth), `packages/client` (`platform.localDaemon`, three Tauri commands, GUI scenarios).
**Phase:** DESIGN.md **§11 Phase 6 (hardening)** — product plumbing on top of the finished engine.
Components touched, in DESIGN.md §4 terms: **cadred** (§4.1), **cli** (§4.5), **desktop** (§4.4),
**protocol** (§8), **transport** (§5).

**Depends on / relates to:**

| Spec | Relationship |
|---|---|
| `2026-08-06-local-mode-ux-design.md` (spec #1) | Owns the client-side surface. This spec supplies the implementation behind one narrow seam and adds a **"Start daemon"** affordance into spec #1's reserved `actions` prop on `DaemonUnavailable`. The contract is in **§10**, and it is deliberately two functions wide. |
| `2026-08-06-mirror-indexing-footprint-design.md` (the footprint spec) | Owns the fix for the ~425 MB that mirror discovery costs (§9). Drafted in parallel; now on disk (445 lines). **It is the reason one daemon is now enough**: with the footprint fixed there is no memory argument for splitting work across daemons, and with it unfixed a second daemon was unaffordable anyway. **One input it may not have:** the cost scales with **two independent histories**, not one — `~/.claude/projects` (629 `.jsonl`, 2.9 GB on this machine) **and** `~/.codex/sessions` (615 `.jsonl`, 1.6 GB), i.e. **~4.5 GB / 1244 files indexed and watched at boot**. A bound derived from the Claude root alone under-scopes it by ~55%. |
| `2026-08-06-rust-engine-port-evaluation.md` (spec #3) | Reaches **no-go on the Rust engine port now**, and independently recommends a compiled-binary sidecar. Binding constraint: keep the process boundary thin so only the spawn layer dies if Rust ever wins (§4.3). Its packaging recommendation is reconciled in §4.4. |
| `2026-06-15-gui-dev-framework-design.md` | The GUI verification loop (`screenshots`, `test:e2e`, `src/scenarios/registry.tsx`) used in §13. |

---

## 1. Problem

Today the local path is: open a terminal → `cadre up` → open the app → Connect. The app is incapable
of starting the engine. `packages/client/src-tauri/src/main.rs` is eight lines and registers only
`tauri_plugin_fs::init()`; `tauri.conf.json` declares no `externalBin`, no `resources`, and no
shell/process capability. There is no spawn code anywhere in the client.

Until this week the shipped daemon also did not run at all from its built output. That was work item
#1; it is fixed (§3).

## 2. Decisions (locked)

| # | Decision |
|---|---|
| D1 | **Exactly one daemon is connected at a time.** There is no instance model, no registry, no discovery. The daemon is identified by one URL — the `daemonUrl` setting, default `ws://127.0.0.1:7878`. |
| D2 | **The client does not care who started it — for connecting.** A daemon the app detach-spawned and a daemon a contributor started with `cadre up` are dialled identically. `startedBy` gates one thing only: whether the app offers Stop (D3). |
| D3 | **The daemon is not owned by the app.** Closing the GUI does **not** stop it, and nothing stops it on quit even for one the app started (§7.5). ~~The app sends `daemon.shutdown` **only** to a daemon it started itself, never to an adopted one.~~ **Withdrawn:** the app is now as unrestricted as the CLI. Authorship could not survive the app session that held it, so a daemon the app deliberately outlived became unstoppable from every later app - the rule made its own lifetime guarantee into a dead end. Stop is offered for any running daemon; `startedBy` is now shown rather than enforced. |
| D4 | **Adopt, else offer to start.** Probe the URL. Something real answers → adopt. Nothing answers → offer "Start daemon". Something answers that is not a `cadred` → report a port conflict and refuse to act (§7). |
| D5 | **Detached spawn is mandatory.** Windows `DETACHED_PROCESS \| CREATE_NEW_PROCESS_GROUP` with no inherited stdio; Unix `setsid()`. Consequence: stdio cannot be piped to the parent, so **logs go to a file** (§8). |
| D6 | **No daemon-manager executable and no resident supervisor.** Starting is a detached spawn from a short-lived process; stopping is a protocol message; liveness is a probe. Nothing long-lived is introduced besides the daemon itself. |
| D7 | **Runtime: require system Node ≥ 22, spawn it; keep the compiled-binary escape hatch behind one resolver function** (§4). |
| D8 | **One daemon per state directory, enforced** by an exclusive lock on the state dir, with the listening port as a second, OS-enforced mutex (§7.6). |
| D9 | ~~**OS-login auto-start is deferred.**~~ **Superseded — built, opt-in, off by default** (§11). A daemon survives the app closing, and `cadre daemon enable` registers a per-user OS-login entry that also starts it at logon; without that opt-in D9's original consequence still holds. |
| D10 | **A loopback capability token gates the direct WebSocket** (§12.3). Cheap, has a home already (the lock file), and the exposure window widens from "while a terminal is open" to "whenever the app is open". |

---

## 3. Work item #1 — the daemon build fix (**done**)

### 3.1 Diagnosis

The built CLI could not start a daemon at all:
`Error: Dynamic require of "events" is not supported`, thrown from `ws@8.21.0/lib/websocket.js` inlined
at `packages/daemon/dist/index.js:2276`.

Root cause: `packages/daemon/src/forwarder.ts:12` is a **value** import
(`import { WebRTCDataPath } from "@cadre/transport"`), but `packages/daemon/package.json` declared
`@cadre/transport` under **`devDependencies`**. tsup externalizes only `dependencies` +
`peerDependencies`, so `@cadre/transport` was **inlined** — and with it CommonJS `ws`, whose `require()`
calls tsup rewrites through a `__require` shim that throws for any real builtin lookup.

`node-datachannel` escaped only by accident: it is reachable solely from
`packages/transport/src/webrtc-node-entry.ts` via the dynamic
`import("@cadre/transport/webrtc-node")` at `packages/cli/src/daemon.ts:19-25`, so it is never in the
daemon's static graph. A repo-wide scan for non-type imports of devDependencies found one other hit,
`packages/daemon/src/vcs/conformance.ts` (imports `vitest`), not reachable from `src/index.ts` and so
not a live bug — but latent, which is why §3.3 exists.

### 3.2 The fix, and how it was verified

Moved `"@cadre/transport": "workspace:*"` from `devDependencies` to `dependencies`. That is the whole
change: a runtime dependency was mis-declared, and tsup's default externalization then does the right
thing.

```
$ pnpm --filter cadred build && ls -l packages/daemon/dist/index.js
107682 bytes            # was 240,193 — 234 KB -> 105 KB
$ node packages/cli/dist/bin.js up --port 7984
cadre daemon listening on ws://127.0.0.1:7984
```

A dead end, recorded so nobody retries it: externalizing **`ws` alone** while keeping
`@cadre/transport` bundled emits an import of `"ws"` from `packages/daemon/dist/`, where pnpm's strict
layout cannot resolve it. It would require adding `ws` to `cadred`'s dependencies, duplicating a
dependency that belongs to `@cadre/transport`.

### 3.3 Recommended hardening (not yet done)

The fix is correct but implicit — it depends on a `package.json` field staying right. Make it explicit
in `packages/daemon/tsup.config.ts`, `packages/cli/tsup.config.ts` and
`packages/transport/tsup.config.ts` (all three are currently five-line defaults):

```ts
platform: "node",
target: "node22",             // matches root package.json engines: { node: ">=22" }
shims: false,
external: [/^@cadre\//, "cadred"],
```

`external` is redundant today, and that is the point: it makes a future mis-declaration a no-op rather
than a broken artifact. Plus two guards:

1. **Static assertion:** no built `dist/**/*.js` in the repo contains the substring
   `Dynamic require of`. One grep, catches the whole class of ESM/CJS interop regressions.
2. **Import hygiene:** no file reachable from a package's tsup entries imports a package listed in
   that package's `devDependencies` (excluding `*.test.ts`) — this is what would have caught the bug
   at the source, and it also covers the latent `conformance.ts` hit.
3. **Smoke test:** spawn `node packages/cli/dist/bin.js up --port 0` against a temp state dir; assert
   it reaches "listening", answers `daemon.info`, and exits 0 on `daemon.shutdown`. `--port 0` works
   today: `packages/cli/src/cli.ts:56` parses `"0"` to `0`, and `0` is not nullish, so it reaches
   `TransportServer` at `packages/cli/src/daemon.ts:112`, which binds an ephemeral port and reports it
   back as `handle.port`.

**`node-datachannel` must never enter a bundle.** It is a native addon (7.7 MB installed). It stays
reachable only via the `@cadre/transport/webrtc-node` subpath behind the existing try/catch dynamic
import, whose failure mode is already correct — the daemon degrades to the socket.io floor
(DESIGN.md §5). For the packaged engine bundle (§6) it is an explicit external, shipped as a directory
beside the bundle.

---

## 4. Runtime acquisition — require system Node

### 4.1 The decision

| | Approach | Cost |
|---|---|---|
| (a) | **Require system Node, spawn it** *(chosen)* | Free. Needs a version gate and an actionable "Node missing/too old" error. |
| (b) | Ship a compiled binary sidecar (Node SEA or `bun build --compile`) via `bundle.externalBin` | Per-platform build matrix; ~+100 MB per platform; native-addon handling; a second binary to sign/notarize. |
| (c) | System Node with sidecar fallback | (a) plus (b)'s whole cost, plus a branch. |

Why (a):

1. **The audience already has Node.** CADRE drives Claude Code and Codex, both Node-distributed. A
   user with neither has no agent for CADRE to run.
2. **Nothing needs a stable executable path any more.** That was the strongest case for (b): an OS
   service entry pinned to `C:\nvm4w\nodejs\node.exe` breaks silently when nvm4w repoints its shim
   (that is the real Node path on this machine — a version-manager shim). With OS-login registration
   deferred (D9) and no manager executable, nothing outside the app's own lifetime held a Node path;
   the app resolves Node freshly on every spawn. **§11 has since made this partly untrue and is where
   the mitigation lives:** a login entry does pin the resolved path, so `cadre daemon status` checks
   that path still exists on every call and tells the user to re-run `cadre daemon enable` when it
   does not (§11.2). The conclusion survives — a repointed shim is a warning plus one command, not the
   per-platform build matrix (b) costs — but the premise no longer holds unqualified.
3. **Footprint cannot justify (b).** SEA and `bun --compile` ship the same runtime and run the same
   JS, so neither changes RSS by a byte. Only "the user has no Node" can justify (b).
4. **Native-addon friction is unresolved.** **Node SEA does support an ESM entry from Node 24 via
   `"mainFormat": "module"`** — but SEA resolves **no non-builtin modules at runtime**, so native
   addons must sit on disk and load through a `createRequire` against a real path, reintroducing the
   "ship a directory beside the binary" problem the single file was meant to solve. `bun --compile` has
   the same constraint and additionally needs a toolchain that is **absent on this machine**
   (`which bun` → not found).

### 4.2 Node discovery and the version gate

Resolution order, first hit wins:

1. `CADRE_NODE` (absolute path) — the documented override.
2. The path recorded in `<stateDir>/runtime.json` from the last successful probe, **re-validated**
   before use (the nvm-shim problem: a recorded path may now point at a different version).
3. `node` on `PATH`.
4. Platform well-known locations: Windows `%ProgramFiles%\nodejs\node.exe`,
   `%LOCALAPPDATA%\nvs\**\node.exe`, `%LOCALAPPDATA%\Volta\tools\image\node\*\node.exe`;
   macOS `/opt/homebrew/bin/node`, `/usr/local/bin/node`, `~/.volta/bin/node`,
   `~/.nvm/versions/node/*/bin/node`; Linux `/usr/bin/node`, `/usr/local/bin/node`, `~/.nvm/…`,
   `~/.local/share/fnm/…`.

Each candidate runs `<candidate> --version` with a 3 s timeout. **Gate: major ≥ 22**, matching root
`package.json` `engines.node: ">=22"`. On success the absolute path + version are written to
`runtime.json`. On failure the caller gets `node-missing` or `node-too-old` with the candidate list it
tried, and the GUI renders the copy in §8.4. No silent fallback.

### 4.3 The escape hatch — one resolver function

Everything that spawns the engine goes through a **single** function:

```ts
// packages/cli/src/daemon-control/engine.ts
export interface EngineCommand { exe: string; args: string[]; env: Record<string, string> }
export function resolveEngineCommand(mode: "up"): EngineCommand;
```

v1 returns `{ exe: <resolved node>, args: [<engineDir>/cadre.js, "up", …] }`. A compiled sidecar
returns `{ exe: <sidecar>, args: ["up", …] }`. A Rust in-process engine deletes the caller entirely.
**No other code in the repo may name `node` or the engine path.**

### 4.4 Reconciliation with spec #3, which recommends a compiled binary

Spec #3 recommends "A+B+C under a week": A = this spec's work item #1 (**done**), B = Node SEA /
`bun --compile`, C = a Tauri sidecar so the user never runs `cadre up` (this whole spec). We differ only
on the sequencing of B: **v1 ships (a) because it costs nothing, and B is a fast follow adopted the
moment "the user has no Node" is a real complaint, costing exactly one function (§4.3).**

When B lands: build the artifact from `dist-engine/cadre.js` (§6 already produces the single
self-contained ESM bundle a SEA needs); ship it via `bundle.externalBin` rather than `bundle.resources`,
because externalBin handles the per-platform target-triple naming and the macOS executable bit/signing
that a plain resource does not; keep `node-datachannel` beside it as a resource; change
`resolveEngineCommand()`. **Nothing else in this spec changes.** One carried risk becomes live at that
point: the Tauri/NSIS issue where `externalBin` binaries are not replaced on Windows reinstall, which
needs the installer-hook workaround.

---

## 5. Two executables, one installer

| Executable | What it is | Where it goes |
|---|---|---|
| **`CADRE`** | The Tauri GUI. Ships the engine as a `bundle.resources` payload; spawns it via three thin Rust commands (§10.2). | Normal app install location. |
| **`cadre`** | Multi-call: the CLI (`spawn`, `login`, `ps`, `attach`, `up`, `daemon *`) **and** the daemon entry. | A per-user path the installer adds to `PATH`: Windows `%LOCALAPPDATA%\CADRE\bin\cadre.cmd` (`HKCU\Environment`, no elevation); macOS `~/Library/Application Support/dev.cadre.desktop/bin/cadre` (offered, not auto-PATHed); Linux `~/.local/share/cadre/bin/cadre` + a `~/.local/bin/cadre` symlink. |

Two rather than one argv-switched binary because Tauri's release build sets
`#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]` (`main.rs:1`), so the GUI
executable has no console and no usable stdio on Windows — an unusable CLI and a poor daemon. Nothing
in v1 *requires* the launcher; if it is absent the CLI is unavailable and the app is unaffected.

**The app does not spawn through the launcher.** `resolveEngineCommand()` targets
`node <engine>/cadre.js` directly, because on Windows `CreateProcess` cannot execute a `.cmd` and a
launcher-based spawn would insert `cmd.exe /c …` into the daemon's ancestry.

---

## 6. Packaging the engine

Shipping the pnpm workspace is not viable (1.1 GB `node_modules`, symlink semantics differ per
platform/installer). Add `packages/cli/tsup.bundle.config.ts` producing `packages/cli/dist-engine/`:

```ts
export default defineConfig({
  entry: { "cadre": "src/bin.ts" },
  format: ["esm"], platform: "node", target: "node22",
  clean: true, sourcemap: true, dts: false, splitting: false, shims: false,
  noExternal: [/^@cadre\//, "cadred", "ws", "socket.io-client", "chokidar", "zod",
               "@anthropic-ai/claude-agent-sdk", "@openai/codex-sdk"],
  external: ["node-datachannel"],
});
```

Verified inputs for that list: neither `@anthropic-ai/claude-agent-sdk` (4.5 MB) nor `@openai/codex-sdk`
(108 KB) contains any `.node`, `.wasm`, `.exe` or `bin` entry, and neither `ws` nor `chokidar@3` ships a
native addon — all safe to inline. `node-datachannel` is the only native external.

> **Correction (2026-08-08).** The paragraph above is true and still the right call, but the check
> behind it was too narrow, and the conclusion drawn from it was wrong.
>
> What was checked was each SDK's **own package directory**. What was not checked was its
> **platform-specific optional dependencies**, which is where both SDKs keep their agent binary:
> `@anthropic-ai/claude-agent-sdk` resolves `@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]`
> (exactly version-pinned; the win32-x64 `claude.exe` is **272 MiB**), and `@openai/codex-sdk`
> resolves `@openai/codex-<platform>-<arch>`'s vendored `codex` the same way. So "contains no `.exe`"
> was a fact about the wrapper, not about what the SDK needs at runtime.
>
> Two consequences, opposite in sign:
>
> 1. **Inlining stays correct, and the binaries must never be bundled.** 272 MiB would be three
>    times the 94 MiB `node.exe` we already ship, for the program CADRE exists to *drive* and that
>    the user installs themselves. `packages/cli/src/build-integrity.test.ts` now fences this:
>    `dist-engine/` must contain no `.exe`/`.dll`/`.dylib`/`.so`, `node_modules/` must hold
>    `node-datachannel` alone, and the tree must stay under 40 MiB.
> 2. **But the SDK has no `PATH` fallback, so inlining broke Claude spawns outright.** In the bundle
>    the SDK's `createRequire(import.meta.url)` is the *bundle's* URL, `dist-engine/node_modules/`
>    holds only `node-datachannel`, and the specifier resolves nowhere — so every `session.spawn`
>    for `vendor: "claude"` died with
>    `Native CLI binary for win32-x64 not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.`
>    before a session existed. Measured against `dist-engine/cadre.js`, not inferred. The "a bundle
>    that cannot start is a build failure" rule below did not catch it because the bundle *starts*
>    perfectly; only spawning an agent fails.
>
> The fix is item 2's escape hatch: `@cadre/adapter` resolves the executable itself
> (`src/claude/executable.ts`) and passes `options.pathToClaudeCodeExecutable`, in the order
> `CADRE_CLAUDE_PATH` → `claude` on `PATH` (a `PATHEXT` walk on Windows, no `where`/`which`
> subprocess) → the SDK's bundled platform binary if resolvable, which keeps the dev workspace and
> ordinary npm installs working → otherwise an error naming the problem and the fix rather than a
> module-resolution failure.
>
> **`@openai/codex-sdk` has the same defect and is not yet fixed.** `new Codex()` resolves its
> binary eagerly in the constructor and throws `Unable to locate Codex CLI binaries…` from the
> bundle; that string is present in `dist-engine/cadre.js` today. It needs the same treatment via
> `codexPathOverride`, with one wrinkle Claude does not have: the SDK's own resolution also returns
> `pathDirs` it prepends to the child's `PATH`, so an override must not be adopted blindly in the
> workspace case.

```
engine/
  cadre.js                 # the bundle (ESM)
  cadre.js.map
  version.json             # { cadreVersion, protocolVersion, builtAt }
  node_modules/node-datachannel/   # native addon, copied verbatim (7.7 MB)
```

`bundle.resources` maps `../../cli/dist-engine` → `engine`, resolved at runtime via
`AppHandle::path().resolve("engine", BaseDirectory::Resource)`. Build order:
`pnpm -r build` → `pnpm --filter cadre build:engine` → `tauri build`, with the engine build added to
`beforeBuildCommand`. **Rule:** the engine bundle is validated by the same smoke test as `dist/bin.js`
(§13). A bundle that cannot start is a build failure.

---

## 7. Adopt-vs-start — the entire lifecycle

### 7.1 The state directory

One root, and it already exists: `CADRE_CONFIG_DIR ?? ~/.cadre`
(`packages/cli/src/pair.ts:82`). No new `CADRE_HOME` concept, no registry directory.

| Path | Contents | Mode |
|---|---|---|
| `<stateDir>/bindings/*.json` | relay URL, `machineId`, `workspaceId`, machine **public + secret key** | `0600` |
| `<stateDir>/user.json` | user id, display name, user keypair | `0600` |
| `<stateDir>/state.json`, `worktrees/` | project registrations, worktrees | — |
| `<stateDir>/daemon.lock` | the lock **and** the live record (§7.6) | `0600` |
| `<stateDir>/daemon.error.json` | one-shot last-error from a detached child that died (§8.4) | `0600` |
| `<stateDir>/logs/daemon.log[.1-.5]` | file log (§8) | `0600` |
| `<stateDir>/runtime.json` | last validated Node path + version (§4.2) | — |
| `<stateDir>/` | the state dir | `0700` |

### 7.2 The probe

Given `daemonUrl` (default `ws://127.0.0.1:7878`), classify in three escalating steps, cheapest first:

| # | Check | How |
|---|---|---|
| P1 | Port accepting | TCP connect to host:port, 500 ms timeout. |
| P2 | Speaks CADRE | Open the WebSocket, send `client.hello { token? }` then `daemon.info`; expect `daemon.info.result` within 1500 ms. |
| P3 | Consistent | The reply's `nonce` matches `daemon.lock`'s if a lock file exists locally, and `protocolVersion` is compared against `PROTOCOL_VERSION` (`packages/protocol/src/version.ts`, currently `"0.1.0"`). |

| Result | State | Client behaviour |
|---|---|---|
| ¬P1 | `stopped` | Offer **Start daemon**. |
| P1 ∧ P2 | `running` | **Adopt.** Connect. Never kill. |
| P1 ∧ P2 ∧ P3-version-mismatch | `running` + a skew warning | Connect, and offer Restart (§7.5). |
| P1 ∧ ¬P2 | `failed { kind: "port-in-use" }` | **Never** start, never rebind. §7.7. |

`daemon.info.result` is the sole source of pid, bound port, log path, `cadreVersion`,
`protocolVersion`, `startedBy` and `capabilities`. The client never reads `daemon.lock` to learn them —
the lock is the daemon's own bookkeeping, and a remote-but-loopback-forwarded daemon would have none.

The probe runs on app open, on every Retry, and on a **10 s poll** while the app is open. The poll is
how a daemon that dies while the app is running transitions to `stopped` without any watcher
machinery.

### 7.3 `daemon.info` — the handshake, and why it is a new protocol message

**This spec adds three wire messages** — `daemon.info` / `daemon.info.result`, `daemon.shutdown` /
`daemon.shutdown.ack`, and a `token` field on `client.hello`. None of them exist today (verified: no
occurrence of `daemon.info` or `daemon.shutdown` anywhere in `packages/protocol/src`,
`packages/daemon/src` or `packages/transport/src`). For a spec whose headline is "adopt or start one
daemon" that is a real scope expansion, so here is the defence.

The zero-protocol-change route exists and was considered: `connectLocal()`
(`packages/client/src/store/controller.ts:180-193`) already sends `client.hello` then `session.list`,
and a `session.list.result` coming back is itself proof that whatever is listening speaks CADRE — which
would satisfy probe P2. It is rejected because `SessionListResult` carries **only**
`sessions: SessionSummary[]` (`packages/protocol/src/events.ts:52-55`) and therefore none of the five
things the rest of this spec depends on:

| Needed for | Field only `daemon.info.result` carries |
|---|---|
| The force-kill fallback, and the "started from a terminal (pid N) — stop it there" copy (§7.5) | `pid` |
| Reporting the real bound port when `--port 0` was used (§3.3, §13.2) | `port` |
| "Open log" / the inline log tail in every failure panel (§8.3, §8.4) | `logFile` |
| The version-skew warning and its Restart button (§7.2, §16 risk 6) | `cadreVersion`, `protocolVersion` |
| **Soundness of the stale-lock rule** (§7.6): distinguishing a live holder from a reused pid | `nonce` |

The last row is the one that makes the addition non-negotiable rather than merely convenient — without a
value the daemon proves it minted this boot, the crash-recovery branch of the lock has no tie-breaker
and D8 degrades to "trust the pid", which §16 risk 3 explicitly forbids. `daemon.shutdown` is likewise
not cosmetic: §7.5 explains why a signal cannot replace it on Windows.

The command, answered by the local transport:

```
daemon.info { }  ->  daemon.info.result {
  pid, port, url, stateDir, logFile, nonce,
  cadreVersion, protocolVersion, nodeVersion,
  startedBy: "app" | "cli" | "foreground",
  startedAt, capabilities: Vendor[],
  bindings: [{ bindingId, relayUrl, machineId, workspaceId }],
}
```

`startedBy` comes from `CADRE_STARTED_BY`, defaulting to `foreground` when the env var is absent — so a
hand-run `cadre up` labels itself correctly with no extra work. Per D2 it changes nothing about how the
client *connects*; it gates exactly one thing, whether the app offers Stop (§7.5), and otherwise it is
display copy.

`bindings` carries **no key material** — ids and URLs only.

### 7.4 Starting (detached spawn, D5)

Performed by `cadre daemon start`, a short-lived attached process that spawns the engine and exits as
soon as the probe reports `running` (or `--wait`, default 15 s, elapses):

```ts
const child = spawn(cmd.exe, cmd.args, {
  detached: true,          // Windows: DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP; Unix: setsid()
  stdio: "ignore",         // no inherited handles - the parent may die at any moment
  windowsHide: true,       // no console window flash
  cwd: stateDir,
  env: { ...process.env, CADRE_CONFIG_DIR: stateDir, CADRE_STARTED_BY: startedBy },
});
child.unref();
```

Requirements and prohibitions:

- `stdio: "ignore"` is mandatory. Inheriting the parent's stdio means the daemon's writes fail once the
  parent's console is gone, and on Windows an inherited console handle ties the daemon to a console
  that may be closed. This is precisely why §8 exists.
- Do **not** use `CREATE_NEW_CONSOLE`; `windowsHide: true` plus `detached` gives a windowless,
  console-free child.
- Do **not** add a parent-liveness watchdog (a stdin-EOF trick or similar). Under D3 the daemon must
  outlive its parent; any such mechanism is a bug.
- On Unix, `detached: true` calls `setsid()`, which is what prevents the daemon receiving the
  terminal's `SIGHUP`/`SIGINT` — required for the `cadre daemon start`-from-a-terminal case.
- If the child dies before the probe succeeds, `start` reads `daemon.error.json` (§8.4) and the log
  tail and reports both. A detached child has no other channel back.

Readiness ordering is enforced on the daemon side: the lock record is written and the log banner
emitted **after** `server.start()` resolves, and P2 proves the host is answering protocol. So the
client never dials a port that is bound but not yet serving.

### 7.5 Stopping and restarting

Graceful path, a new protocol command:

```
daemon.shutdown { token }  ->  daemon replies daemon.shutdown.ack, then runs the existing
                               DaemonHandle.stop() (forwarders, discovery, projects, sessions,
                               server — packages/cli/src/daemon.ts:161-167), releases the lock,
                               and exits 0.
```

A protocol message rather than a signal because it works **identically on Windows and Unix** (Windows
has no `SIGTERM` to send a detached process without `GenerateConsoleCtrlEvent` gymnastics against a
console the daemon does not have), it reuses a transport we already have, and it runs the real shutdown
path rather than a truncated one. `token` gates it (§12.3).

Fallback after `--timeout` (default 10 s), or when the socket is unreachable but the pid from
`daemon.lock` is alive: Windows `taskkill /PID <pid> /T /F`; Unix `kill -TERM` then `kill -KILL` after
3 s.

`packages/cli/src/bin.ts:11-15` currently handles only `SIGINT`. Add `SIGTERM` and `SIGHUP` to the same
`waitForShutdown()` resolution so `kill` and any future service unit shut down cleanly, and register a
synchronous lock release on `process.on("exit")`.

`cadre daemon restart` = stop → wait for the port to stop accepting → start. It exists mainly for the
version-skew case in §7.2.

**Who may stop what.** **Anyone who can read the token**, which is the app and the CLI alike. The app
offers Stop for any running daemon.

This replaces the adopt-never-kill rule, and the reason is that the rule contradicted D3's other half.
Authorship is a fact about a *process*: the engine grants `canStop` on the result of the `daemon start`
that spawned the daemon and on nothing else, so it cannot outlive the app session that earned it. A
daemon the app deliberately left running therefore came back as *adopted* to the next app, which
offered no Stop and told the reader to *"stop it there"* — about a terminal that in the common case had
long since closed. The guarantee that the daemon outlives the app made the daemon permanently
unstoppable from the app, which is not a safety property.

The authority was never really authorship in any case: the CLI's rule is that `cadre daemon stop` stops
any daemon **whose token it can read**, and the app runs as the same user reading the same token from
the same state dir. The app refusing what the CLI would do drew a distinction the OS does not make.

`startedBy` remains in the surface and is still not decoration — it is *shown*, because a reader
deciding whether to stop a daemon wants to know a terminal is watching it, and because a `login` daemon
is the one case where stopping it will not keep it stopped (`cadre daemon disable` is that remedy). It
no longer *gates*.

The **CLI** is unrestricted: `cadre daemon stop` will stop any daemon whose token it can read, because
that is a user standing in a terminal issuing an explicit order. The invariants that matter: **the app
never stops anything on quit**, and it never stops a daemon it did not start.

### 7.6 One daemon per state directory (D8)

**Requirement:** at most one daemon may use a given state directory at a time. This is a
data-integrity guard, not hygiene: two daemons on one state dir enroll as the same relay `machineId`,
which produces a split-brain session registry, presence flapping, and — irreversibly — archive
key-epoch corruption (the same mechanism spelled out in §15, since it is the cross-host case's local
twin).

**Implementation trap:** Node has **no built-in `flock`**. `fs.openSync(path, "wx")` is an atomic
`O_EXCL` create but **not an OS lock**, so it leaves a stale file behind after a crash. We use
atomic-exclusive-create **plus** a liveness/staleness rule, and deliberately add no native locking
dependency (another per-platform native addon, for a guard the port already partly provides):

1. `open(<stateDir>/daemon.lock, "wx")`. Success → write
   `{ schema: 1, pid, port, nonce, startedAt, startedBy, token }`, `fsync`, hold the fd for the process
   lifetime, `unlink` in `stop()` and in the `process.on("exit")` hook.
2. `EEXIST` → read the holder record and classify it with the **same P1/P2/P3 checks as §7.2** against
   the holder's recorded port, additionally requiring `process.kill(pid, 0)`:
   - Holder **live** → refuse. Exit **9** (`state-dir-locked`): `a cadre daemon is already running
     (pid 4216, port 7878) and holds the lock on <stateDir>`, hint *"Stop it first (`cadre daemon
     stop`), or connect to it."*
   - Holder **dead** (pid absent, or pid alive but failing the port + `nonce` handshake with
     `startedAt` older than 10 s) → the lock is stale: `unlink` and retry step 1 **once**. A second
     `EEXIST` means a concurrent racer won → refuse with exit 9 rather than looping.

`nonce` (16 random bytes, regenerated every boot) is what makes the crash-recovery rule sound: an
unrelated process that inherited the pid will not answer `daemon.info` with the recorded nonce.

**Accepted limitation — pid reuse.** The residual hole needs a reused pid *and* another CADRE daemon
answering on that exact port with that exact nonce. Accepted, and named here so no future code path
trusts a pid without the handshake.

**The listening port is a second, OS-enforced mutex, for free.** Two daemons on one state dir share a
configured port, so the second `bind()` fails `EADDRINUSE` regardless of any lock file. The two
interact deliberately: **the lock is acquired before `server.start()`**, so the user gets the lock's
actionable error (holder pid, log path) rather than a bare `EADDRINUSE`; the port stays the backstop if
someone deletes the lock by hand. The port is not sufficient alone, because a copied state dir can be
given a different port — which is the cross-host case, §15.

### 7.7 The port is held by something that is not a `cadred`

P1 succeeds, P2 fails. Never start, never rebind, never assume. Resolve the offender with
`Get-NetTCPConnection -LocalPort <p> -State Listen` (Windows) or `lsof -nP -iTCP:<p> -sTCP:LISTEN`
(Unix) and report *"Port 7878 is in use by `pid 4216 (node.exe)`, which is not a CADRE daemon."* The
two offered actions are **Change the daemon URL/port** (a settings edit — the daemon reads `--port`)
and **Retry**. A user with an unrelated service on 7878 changes the port; that is a support case, not a
failure mode we can automate away.

### 7.8 Restart policy — honest statement

There is still no resident manager of ours (D6): CADRE ships no supervisor process. But since §11
landed there **is** an optional OS supervisor, and what it guarantees differs per platform. Both
halves have to be stated, because "supervised" is now a per-machine, per-platform fact rather than a
flat no.

**Always true, auto-start or not:**

- While the app is open, the **10 s probe poll** notices a daemon that died. The app does **not**
  silently restart it: it surfaces `stopped` with the log tail and a **Start** button. Automatic
  restart is deliberately omitted — a crash loop that reappears silently is worse than one the user
  can see, and there is exactly one daemon, so "it's gone" is never ambiguous. This is unchanged by
  §11: the app never becomes a supervisor.
- **With login auto-start disabled** (the default), nothing outside the app's lifetime starts a
  daemon: one that dies after the app closes stays dead until the app is reopened or the user runs
  `cadre up` / `cadre daemon start`, and nothing runs until the app has been opened once per logon.
  That was v1's whole cost of D6 + D9, and `cadre daemon enable` is how a user opts out of it.

**With login auto-start enabled (§11), per platform — and they are not equal:**

| Platform | Started at logon | Restarted after a crash | Restarted after a clean stop |
|---|---|---|---|
| **macOS** (`launchd`, `KeepAlive { SuccessfulExit: false }`) | yes | **yes**, within `ThrottleInterval` (10 s), indefinitely | no — `daemon.shutdown` exits 0, so a deliberate stop stays stopped |
| **Linux** (`systemd --user`, `Restart=on-failure`) | yes, **and at boot if lingering is on** | **yes**, after `RestartSec=5`, up to 5 failures in 300 s before systemd gives up | no — same reason |
| **Windows** (per-user Scheduled Task) | yes | **no** | no |

Windows is weaker on purpose, and the reason is measured rather than assumed. Task Scheduler runs an
interactive task's process **with a visible console window**, and `<Hidden>true</Hidden>` does not
suppress it (verified on Windows 11 26200: a `node.exe` started by a task with `Hidden=true` has a
top-level window with `IsWindowVisible() == true`). A task whose action were `cadre up` would
therefore leave a console window parked in the user's session, and closing that window sends
`CTRL_CLOSE_EVENT` — a *graceful* shutdown that no restart rule would undo. So the Windows task runs
the **starter** (`cadre daemon start`), whose console window lives about three seconds and whose
detached child is windowless by construction (D5). The cost is that the process Task Scheduler
watches has already exited, so `RestartOnFailure` (3 attempts, a minute apart) retries a *failed
start* and supervises nothing after that. Getting both on Windows needs a stored password or an S4U
principal — i.e. privileges a standard user may not have — and elevation is out of scope (§17).

`cadre daemon status` reports which of these applies (`autostart.supervision`), so the answer to
"what happens if it dies" is readable on the machine rather than inferred from this table.

### 7.9 CLI surface — the minimum

```
cadre up [--port <n>]                        # foreground daemon (exists today, unchanged default 7878)

cadre daemon start [--port <n>] [--wait <ms>]   # detached spawn; prints daemon.info.result as JSON
cadre daemon stop [--timeout <ms>] [--force]
cadre daemon status [--json]                    # the §7.2 probe result
cadre daemon logs [--lines <n>] [--follow]
cadre daemon restart

cadre daemon enable [--port <n>] [--no-mirror]   # register the OS-login entry (§11)
cadre daemon disable                             # remove it; quiet success if absent
```

Seven verbs plus the existing `up`. `cadre up` stays the primitive: foreground, blocking, the
contributor path, and what the macOS and Linux login entries invoke (§11.2). Every verb supports
`--json` and exits non-zero with a machine-readable `{ "error": { "kind", "message", "hint" } }` on
stderr. `up` and every `daemon` verb also accept `--state-dir <path>`, the argv spelling of
`CADRE_CONFIG_DIR`, which exists because a Windows login entry has no other channel (§11.2).

`status --json` gains one key, `autostart`, carrying `{ enabled, mechanism, identifier, supervision,
artifact?, registered?, active?, linger?, warnings }` — read from the OS on every call (§11.4).

Exit codes: `0` ok · `1` other · `2` usage · `3` already-running · `4` port-in-use ·
`5` runtime-unsupported (`node-missing` / `node-too-old`) · `9` state-dir-locked. A refused
registration is `1` with kind `autostart-failed` (or `autostart-unsupported` on a platform with no
mechanism); neither is a `DaemonErrorKind`, because "the OS refused to register an entry" is not a
state a daemon can be in.

Where the code lives:

```
packages/cli/src/daemon-control/
  paths.ts       stateDir(), logPath(), lockPath()
  lock.ts        acquire/release/classify (§7.6)
  probe.ts       P1/P2/P3, the daemon.info client (§7.2)
  engine.ts      resolveEngineCommand(), resolveNode(), runtime.json (§4.2-4.3)
  spawn.ts       detached spawn (§7.4)
  control.ts     start/stop/restart/status/logs
  errors.ts      DaemonErrorKind + hint copy (§8.4)
  autostart-artifacts.ts   task XML / plist / unit, as pure functions (§11)
  autostart.ts             enable/disable/state per platform, behind AutostartHost (§11)
```

Three callers: `packages/cli/src/cli.ts` (the verbs), the daemon itself (lock + log sink), and the GUI
webview through §10.2. `packages/client` never imports it directly, so the webview keeps zero Node
dependencies.

---

## 8. Logging

### 8.1 Where

`<stateDir>/logs/daemon.log`, with rotated generations `.log.1` … `.log.5`. Rotation is size-based:
**5 MiB per file, 5 generations** (25 MiB ceiling), checked with a running byte counter on each write
and rolled over by renaming the chain. No new dependency.

### 8.2 How, given no inheritable stdio

Because D5 forbids piping to the parent, **the daemon opens its own log file**. A `FileLogSink` in the
daemon composition root (`packages/cli/src/daemon.ts`, activated by `cadre up` only, never in tests):

1. Opens the log in append mode and writes a `=== start ===` banner with the `daemon.info` payload
   minus `token`.
2. Redirects `console.log`/`info`/`warn`/`error` through the sink — this captures messages the code
   already emits, e.g. the forwarder failure at `packages/cli/src/daemon.ts:154` and the key-rotation
   failure at `:145`.
3. Installs `process.on("uncaughtException")` and `process.on("unhandledRejection")` handlers that
   write a `FATAL` line **with the stack** and then exit non-zero. Without this, a detached daemon dies
   invisibly.
4. Line format `<ISO8601> <LEVEL> <scope> <message>`, one line per record, stack frames indented, so
   `--follow` and the GUI tail are line-safe.

In foreground mode (`cadre up` in a terminal) it writes to both the terminal and the file, so the
contributor experience is unchanged.

### 8.3 Reading

`cadre daemon logs [--lines 200] [--follow]` tails the file. The GUI shows the last 20 lines inline in
the failure panel and offers a full tail; the webview reads the file through the already-permitted
`tauri-plugin-fs` (`fs:allow-read-text-file` with a `**` scope), so no new permission is needed.
"Open log folder" uses `reveal_path` (§10.2).

### 8.4 Actionable start failures

A detached child that dies has no channel to the parent, so it writes a one-shot
`<stateDir>/daemon.error.json` (atomic temp-write + rename), deleted on the next successful start:

```jsonc
{ "at": "…", "exitCode": 5, "kind": "node-too-old", "message": "…", "hint": "…",
  "logTail": ["…", "…"] }
```

`kind` is a closed enum and the GUI maps it to copy — **never a raw stack trace**:

| `kind` | Exit | What the user reads |
|---|---|---|
| `node-missing` | 5 | "CADRE needs Node.js 22 or newer to run the local engine, and couldn't find it. Install Node.js, then press Start again." + the candidate paths tried + "Set `CADRE_NODE` to a specific node executable to override." |
| `node-too-old` | 5 | "Found Node v18.20.4 at `C:\…\node.exe` — CADRE needs 22 or newer." + upgrade hint + the `CADRE_NODE` override. |
| `port-in-use` | 4 | "Port 7878 is in use by `pid 4216 (node.exe)`, which is not a CADRE daemon." + "Change port" + "Retry" (§7.7). |
| `already-running` | 3 | "A CADRE daemon is already running (pid 4216, port 7878)." + "Connect". |
| `state-dir-locked` | 9 | "Another CADRE daemon is running (pid 4216, port 7878) and holds the lock on this folder." + "Connect" + "Stop it" (§7.6). |
| `engine-missing` | 1 | "CADRE's engine files are missing from the installation (`…/engine/cadre.js`). Reinstall CADRE." |
| `config-unreadable` | 1 | The offending path + the parse error + "Open folder". |
| `crash-on-start` | 1 | "The engine started and then exited (code N)." + the last 20 log lines + "Open log". |
| `version-skew` | — | "This daemon speaks protocol 0.1.0; the app expects 0.2.0. Restart it to match." + a "Restart" button when `canStop`, else "restart it where you started it" (§7.2, §7.5). |

Every one of these must be reachable in a GUI scenario (§13.4) so the copy is reviewed as rendered
pixels rather than as source strings.

---

## 9. Footprint — deliberately not this spec's problem

A single daemon's memory cost is large and the cause is now known. Measured on this machine (Node
v26.2.0, built output after §3):

| Measurement | RSS |
|---|---|
| Trivial Node HTTP server, idle | 121.4 MB (heap 7.7 MB) |
| Entire `cadred` module graph imported, no daemon started | **132.2 MB** (heap 13.3 MB) |
| `@cadre/transport` module graph imported | 133.2 MB |
| `@cadre/adapter` module graph imported | 116.2 MB |
| `startDaemon({ mirror: false, relay: false })`, listening, 40 s settled | **128.9 MB** (heap 12.3 MB) |
| **`cadre up` (mirror on), listening, 45 s settled** | **554.1 MB RSS / 496.4 MB private**, 2478 handles |

Loading all the code costs **~11 MB over a bare Node HTTP server**. The remaining **~425 MB is runtime
behaviour**: `packages/cli/src/cli.ts:245` hardcodes `mirror: true` with no opt-out, and
`packages/cli/src/daemon.ts:111` does `await discovery?.start()` at boot, which walks and watches the
local agent transcript roots (`packages/daemon/src/mirror-discovery.ts:126`, `:132` — a chokidar watch
at `depth: 4` over every root). Note the plural: `MirrorDiscovery` takes a **per-vendor** source list,
so the cost is the sum over **two independent histories** — on this machine **629 `.jsonl` / 2.9 GB
under `~/.claude/projects`** *plus* **615 `.jsonl` / 1.6 GB under `~/.codex/sessions`**, i.e. **~4.5 GB
across 1244 files walked and watched at boot**. Any bound computed from the Claude root alone
under-states it by more than half. But the resident cost tracks the **recently active** slice, not the
whole corpus: only transcripts inside `MirrorDiscovery`'s default 24 h freshness window
(`mirror-discovery.ts:7`, `:64`, `:101`) are adopted and read — ~50 files / 316 MB here. The other
~4.35 GB is walked and `stat`ed but never opened. That is why nobody's guess matched, and why a bound
keyed on total history would miss the driver. See the footprint spec for the full attribution.

**Two consequences for this spec, and nothing more:**

1. **Fixing it belongs to `2026-08-06-mirror-indexing-footprint-design.md`.** This spec must not design
   the fix, and must not encode 550 MB as a constant.
2. **It is why one daemon is now enough.** The original multi-instance design existed partly so work
   could be spread across daemons; multiplying a ~550 MB per-daemon cost by N was never affordable, and
   once the cost is a fifth of that the reason to split disappears. A single daemon already serves many
   projects and many concurrent sessions (`ProjectManager`, `SessionManager`), and agent work is
   dominated by child processes and network I/O rather than the daemon's event loop.

Report **private working set** as the headline figure in any future measurement, alongside RSS. Not
because "RSS is reserved rather than resident" — that is false, RSS is resident by definition — but
because private working set excludes pages shared with other processes (the Node binary image, system
DLLs), so it is the figure that answers "what does one more daemon cost this machine". Both numbers are
reported above for exactly that reason.

---

## 10. Contract for spec #1 (client-side)

This spec owns the daemon's lifecycle; spec #1 owns the UI. The seam is deliberately narrow: spec #1
needs **a way to trigger a start** and **a failure reason to render**.

### 10.1 The capability

`Platform` (`packages/client/src/platform/types.ts`) gains `localDaemon?: LocalDaemonControl`:

```ts
export type DaemonErrorKind =
  | "node-missing" | "node-too-old" | "port-in-use" | "already-running"
  | "state-dir-locked" | "engine-missing" | "config-unreadable"
  | "crash-on-start" | "version-skew";

export type LocalDaemonStatus =
  | { state: "running"; url: string; pid: number; port: number;
      startedBy: "app" | "cli" | "foreground"; cadreVersion: string; protocolVersion: string;
      capabilities: Vendor[]; logFile: string; token?: string; canStop: boolean;
      bindings: { bindingId: string; relayUrl: string; machineId: string; workspaceId: string }[];
      skew?: { expected: string; actual: string } }
  | { state: "starting"; url: string }
  | { state: "stopped"; url: string; canStart: boolean }
  | { state: "failed"; url: string; kind: DaemonErrorKind; reason: string; hint: string;
      conflict?: { pid: number; processName: string; port: number }; logTail?: string[] };

export interface LocalDaemonControl {
  status(): LocalDaemonStatus;                       // last snapshot, sync - React never awaits
  subscribe(listener: () => void): () => void;       // fires on any status change
  start(): Promise<LocalDaemonStatus>;
  stop(opts?: { force?: boolean }): Promise<void>;   // rejects unless canStop (D3); UI gate owned here
  restart(): Promise<LocalDaemonStatus>;             // = stop + start, same gate
  logs(lines?: number): Promise<string[]>;
  revealLog(): Promise<void>;
}
```

`hasLocalDaemon` stays as the coarse gate (`true` in `platform.tauri.ts:7`, `false` in
`platform.web.ts:5`); `localDaemon !== undefined` is the finer one that gates the Start button.

**Guarantees to spec #1:**

- `status()` is refreshed by the §7.2 probe at least every **10 s**, and `subscribe()` fires within
  250 ms of any transition.
- `url` on a `running` status is authoritative — spec #1 never constructs or guesses it.
- `reason` and `hint` are pass-through text this spec owns and spec #1 **never parses**. `conflict` and
  `logTail` are the structured escapes for the cases where copy needs data interpolated into it.
- `state === "failed"` means **do not dial**.
- `token`, when present, must be carried in `client.hello` (§12.3).

**`canStop` is this spec's own rule, not an obligation on spec #1.** Spec #1 renders no Stop and no
Restart — its `DaemonUnavailable` has a Retry button and the reserved `actions` seam, nothing else.
Stop and Restart are controls **this** spec introduces, alongside "Start daemon", so this spec gates
them: the button is offered only when `canStop` is `true`, and `stop()` / `restart()` reject rather
than obeying when it is `false` (belt and braces — the gate is not left to the caller). Spec #1 needs
to know nothing about `canStop`; a reader of spec #1 should find no dangling requirement here.

**Alignment with spec #1 as revised** (checked against its current 620-line text, not an earlier
draft): its D10 already gives `DaemonUnavailable` exactly **two** variants — nothing answered at
`daemonUrl`, and connect failed with a reason — which is the same pair this spec's `stopped` /
`failed` states map onto; and its D4 keeps `daemonUrl` a **single scalar** (`store/store.ts:47`,
default `:134`, `setDaemonUrl` at `:271`) with no settings migration, which is what D1 here needs.
No reconciliation is outstanding.

Everything this spec adds is therefore **additive**: the "Start daemon" button renders into spec #1's
already-reserved `actions` seam (its §4.6.3), and `DaemonUnavailable` itself changes not at all.

### 10.2 The Tauri boundary — three commands (the deletable layer)

The webview cannot spawn processes, so something native must. All logic stays in the TS control
library; Rust's only job is to run the engine's own CLI, which already speaks JSON:

```rust
#[tauri::command] async fn cadre_exec(args: Vec<String>, timeout_ms: u64) -> Result<ExecResult, String>;
#[tauri::command] fn cadre_paths() -> Paths;               // { engineDir, stateDir, isDev }
#[tauri::command] fn reveal_path(path: String) -> Result<(), String>;
```

- `cadre_exec` runs `resolveEngineCommand()`'s argv **attached** with piped stdio and a timeout
  (default 15 s), returning `{ code, stdout, stderr }`. Every verb in §7.9 is short-lived and supports
  `--json`, so this one command covers all of them. The *daemon itself* is not started by `cadre_exec`
  directly — `cadre daemon start` is the short-lived attached process that performs the detached spawn
  and exits.
- **Argv allowlist (mandatory).** Rust validates `args[0..2]` against a closed set —
  `["daemon", {start, stop, restart, status, logs}]` — and rejects everything else before spawn: in
  particular `up`, `spawn`, `login`, `--`, `&`, `|`, `;`, and absolute paths. No shell string is ever
  constructed; argv is passed as a vector. Reason: the app's CSP is `null`
  (`tauri.conf.json` `app.security.csp`), so a webview compromise would otherwise reach arbitrary local
  execution through this command.
- **No `tauri-plugin-shell`** — it would expose a general execute capability to JS. Use
  `tokio::process::Command` / `std::process::Command` directly. **No `bundle.externalBin`** (the engine
  ships as a resource), which also avoids the sidecar triple-naming rules and the known NSIS
  "externalBin not replaced on reinstall" issue.
- `reveal_path` validates containment inside `stateDir` before calling `explorer.exe /select,`,
  `open -R` or `xdg-open`.
- `cadre_paths().isDev` drives the dev-vs-bundled engine path selection (§13.1).

If spec #3 ever wins, this file plus `spawn.ts`/`engine.ts` are the only deletions; `probe.ts`,
`errors.ts`, the log surfacing and the whole GUI remain meaningful.

---

## 11. OS-login auto-start — **built** (was D9's deferral)

Opt-in, off by default, and owned by two verbs (§7.9): `cadre daemon enable` registers a per-user
OS-login entry, `cadre daemon disable` removes it, and `cadre daemon status` reports which state the
machine is in. D9's consequence — "nothing starts a daemon at logon" — now holds only until a user
runs `enable`.

**Where the code lives:** `packages/cli/src/daemon-control/autostart-artifacts.ts` (the three
artefacts, as pure functions over one spec, unit-tested for exact content) and
`packages/cli/src/daemon-control/autostart.ts` (the platform orchestration, with every process spawn
and file write behind an injectable `AutostartHost` so the tests register nothing on the machine
running them).

### 11.1 Per platform

| Platform | Mechanism | Registered as | Loaded by |
|---|---|---|---|
| Windows | per-user Scheduled Task, `LogonTrigger` | `CADRE\cadre-daemon` (XML kept at `<stateDir>/autostart/cadre-daemon.xml`) | `schtasks /Create … /F` |
| macOS | LaunchAgent, `RunAtLoad` + `KeepAlive { SuccessfulExit: false }` | `~/Library/LaunchAgents/dev.cadre.daemon.plist` | `launchctl bootout` then `bootstrap gui/<uid>` |
| Linux | `systemd --user` unit, `Restart=on-failure` | `~/.config/systemd/user/cadre-daemon.service` | `systemctl --user daemon-reload` + `enable`, then `loginctl enable-linger` |

**Nothing requires elevation, and that is a constraint rather than an observation.** A per-user
Scheduled Task with `LogonType=InteractiveToken` and `RunLevel=LeastPrivilege` needs no admin
(verified: created and deleted on this machine from a non-elevated shell); `~/Library/LaunchAgents`
and `systemctl --user` are user-scoped by construction; and `loginctl enable-linger` **for one's own
account** is allowed by polkit's `set-self-linger` for an active session. There is no `runas`, no
`sudo` and no elevated shell anywhere in the implementation, and a registration that is refused is
reported as `autostart-failed` rather than retried with more privilege.

**`loginctl enable-linger` is not optional on Linux.** Without lingering, systemd tears the user
manager down when the last login session ends, which kills the unit and means it never starts at
boot — i.e. exactly the failure auto-start exists to fix. `enable` therefore attempts it every time,
reports `linger` in the status, and on failure emits a warning naming the command verbatim rather
than leaving a unit that quietly dies with the session.

### 11.2 The registered command, and what happens when Node moves

The entry's command comes from `resolveEngineCommand()` (§4.3) and nowhere else, so a compiled
sidecar changes that one function and all three artefacts follow. Two consequences:

- **macOS and Linux register `cadre up`** — the foreground primitive, which is what a supervisor needs
  to watch. **Windows registers `cadre daemon start`** — the detached starter — for the console-window
  reason measured in §7.8.
- A registration needs a **stable absolute path**, and §4.1 point 2's claim that "nothing outside the
  app's own lifetime holds a Node path" stops being true here. On this machine the resolved runtime is
  `C:\nvm4w\nodejs\node.exe`, a version-manager shim: if it is repointed at a Node 18, or nvm4w is
  uninstalled, the entry keeps naming a path that no longer works. There is no way to re-resolve at
  logon without a wrapper, so instead `autostartState()` **checks the recorded executable against the
  filesystem on every `status`** and warns with the one-command remedy
  (`cadre daemon enable` again, which rewrites the entry). A repointed-but-present shim of the wrong
  major is not detectable this way and shows up as a `node-too-old` failure in the daemon log; that is
  §16 risk 9, unchanged.

Windows Task Scheduler has **no environment element in its schema at any version**, so
`CADRE_CONFIG_DIR` could not be carried in the environment. Rather than wrap the command in
`cmd.exe`, the engine gained `--state-dir` (the argv spelling of `CADRE_CONFIG_DIR`, accepted by `up`
and by the `daemon` verbs), which every mechanism can carry and which a compiled sidecar keeps.

### 11.3 The origin label

A login-started daemon is neither `cli` (no CLI invoked it) nor `foreground` (no terminal, and
`foreground`'s copy tells the user to "stop it there"), so `CADRE_STARTED_BY=login` is the right
label — and the artefacts set it wherever the mechanism has an environment.

`DaemonInfoResult.startedBy` is a **closed enum** (`["app","cli","foreground"]`, §7.3), so `login` is
not yet expressible on the wire. The narrowing today is safe rather than merely tolerable:
`resolveStartedBy`'s unknown-value branch reports **`foreground`**, and `foreground` is the one value
`canStopDaemon` refuses unconditionally — which is what a supervised daemon needs, because launchd or
systemd would undo a Stop within seconds and the correct action is `cadre daemon disable`. On Windows
the daemon inherits `cli` from the starter instead, and `canStop` is still `false` there because the
nonce was never observed by the asking session. **Follow-up:** widen the enum to include `login`
(one line in `packages/protocol/src/events.ts`, plus `STARTED_BY_VALUES` in
`packages/cli/src/daemon.ts`, plus threading it through `cadre daemon start` for Windows). Nothing
generated by §11 changes when it lands.

### 11.4 Reporting, and why there is no local bookkeeping

`enable` / `disable` / `status` all read state **back from the mechanism** (`schtasks /Query`, the
plist on disk, `systemctl --user is-enabled` **and** the unit file) rather than from a file of our
own. That is the only way `status` cannot claim "enabled" after someone deleted the entry in Task
Scheduler, removed the plist, or disabled the unit — the case a local record would get wrong. It also
makes idempotency the mechanism's own: `schtasks /Create /F` overwrites, `bootout`-then-`bootstrap`
replaces, `systemctl --user enable` rewrites one symlink. Enabling twice yields one entry; disabling
something never enabled succeeds silently.

**Not covered by auto-start:** `disable` deliberately does **not** stop a running daemon (that is
`cadre daemon stop`), and does not turn lingering off, because lingering is a property of the account
that other user units may depend on.

---

## 12. Security

### 12.1 What exists today

- The local WebSocket already binds loopback only:
  `new WebSocketServer({ host: "127.0.0.1", … })` at `packages/transport/src/server.ts:27`.
  **No change** — but make it a tested invariant so a future refactor cannot widen it.
- **There is no authentication.** Verified: an unauthenticated `ws://127.0.0.1:<port>` connection is
  accepted and `{"type":"session.list"}` is answered; `client.hello` identity is self-asserted
  (`server.ts:54` copies `userId`/`name` straight onto the reply context), and `connectLocal()` sends
  no token (`packages/client/src/store/controller.ts:180-193`). Any local process can therefore claim
  any `userId` and issue `session.spawn` with an arbitrary vendor and `cwd` — arbitrary code execution
  as the user.

### 12.2 Does app-managed start widen the exposure?

**In duration, not in kind, and not in count.** Today the window is "while a developer has a terminal
open"; after this spec it is "whenever the app is open". One listener either way — that is the direct
benefit of D1 over the multi-instance design, which would have multiplied it by N. By default it stays
bounded by app uptime; **a user who runs `cadre daemon enable` (§11) trades that for logon uptime**,
knowingly, and the token (§12.3) is what the listener is protected by either way. Still one listener,
still loopback-only, still the same capability check — the window widens, the surface does not.

### 12.3 A loopback capability token (D10)

> **Superseded in part (#746, 2026-09).** The token is now **required by default**: `cadre up`
> enforces it unless `CADRE_REQUIRE_TOKEN=0` (logged on every start), the desktop webview is handed it
> by the Tauri shell (`cadre_loopback_token`), and every CLI verb that dials the local daemon reads it
> from `daemon.lock`. The upgrade also carries an `Origin` allowlist (no header, the Tauri origins,
> loopback `http` in debug builds, `CADRE_ALLOWED_ORIGINS`), so a web page is refused before it has a
> socket; the relay-served browser build is not on that list. The token is handed out only for
> `ws://127.0.0.1:<the lock's port>`. "`requireToken` … that `cadre up` sets"
> below described an opt-in that no longer exists. The current trust model is DESIGN.md §10.

- At boot the daemon generates 32 random bytes and writes them as `token` in `daemon.lock`, which is
  already `0600` on Unix and inherits the user-profile ACL of `<stateDir>` on Windows.
- `ClientHello` gains `token: z.string().optional()`. The local `TransportServer` requires a matching
  token before it dispatches **any** other command, and closes a connection that has not authenticated
  within **2 s**. `optional()` keeps relay-mode clients (which never see the lock file, and whose
  identity the relay stamps) unaffected — the requirement is enforced by the local transport only, via
  a `requireToken` option that `cadre up` sets and tests do not.
- `daemon.info` is answerable **without** the token (it is the adoption handshake, and it publishes
  only ids, versions and paths); `daemon.shutdown` and every session command require it.
- **Honest scoping:** this is a *capability* protected by file permissions, not a boundary against an
  attacker already running as this user — such an attacker reads the lock file. It removes the
  trivially-remote-ish cases (a browser page cannot read a file; another user on a shared machine
  cannot read `0600`) and gives the eventual real local-auth work a shape to grow into. Say this in the
  code comment; do not oversell it.

### 12.4 Other measures

- The Rust `cadre_exec` argv allowlist (§10.2) — load-bearing precisely because `app.security.csp` is
  `null`. Tightening the CSP is a separate, worthwhile item; recorded as a risk (§16).
- No `tauri-plugin-shell`; no `bundle.externalBin`.
- `bindings/*.json` (machine secret keys) and `user.json` stay `0600` and never leave the state dir.
  `daemon.info` deliberately publishes only ids and URLs.
- `reveal_path` containment check inside `<stateDir>`.

---

## 13. Dev vs bundled, and testing

### 13.1 Dev vs bundled paths

`pnpm tauri dev` must keep working for contributors running their own `cadre up`.

| | Dev (`tauri dev`, `cfg!(debug_assertions)`) | Bundled |
|---|---|---|
| Engine path | `<repo>/packages/cli/dist/bin.js` (built by `pnpm -r build`) | `resolve("engine/cadre.js", BaseDirectory::Resource)` |
| `cadre_paths().isDev` | `true` | `false` |
| Node | §4.2 resolution, unchanged | §4.2 resolution, unchanged |
| State dir | `CADRE_CONFIG_DIR ?? ~/.cadre` — the **same** dir the contributor's `cadre up` uses | same |
| Launcher install | never | installer places it (§5) |
| Missing engine | `engine-missing` naming the expected repo path and telling the contributor to run `pnpm -r build` | `engine-missing` telling the user to reinstall |

Consequences to honour:

- A contributor with `cadre up` already running sees the app **adopt** it within one probe tick, with
  `startedBy: "foreground"`, no configuration and no Start prompt. This is the primary adoption case
  and is on the manual checklist (§13.5).
- `CADRE_CONFIG_DIR=/tmp/cadre-test pnpm tauri dev` gives a fully isolated state dir — the same
  mechanism the tests use.
- Existing dev entry points keep working: `pnpm dev:daemon`
  (`tsx watch … packages/cli/src/bin.ts up`) produces a `foreground` daemon; `pnpm dev:gui` is
  unaffected. The Tauri dev port stays `3000` (`tauri.conf.json:8`).
- The web build has `localDaemon === undefined`; the Start affordance is hidden and no `@tauri-apps/*`
  import may leak into the shared path.

### 13.2 Automated — Node / vitest (`packages/cli`)

All against a temp `CADRE_CONFIG_DIR`, so nothing touches the developer's `~/.cadre`.

1. **Build integrity (§3.3):** no built `dist/**/*.js` contains `Dynamic require of`; no package
   entry-graph file imports one of that package's `devDependencies`.
2. **Smoke**, run against **both** `packages/cli/dist/bin.js` and `packages/cli/dist-engine/cadre.js`:
   spawn `up --port 0`; assert the listening line, a `daemon.lock` with the bound port and a plausible
   pid, a successful `daemon.info`, rejection of a session command sent before `client.hello { token }`,
   and a `daemon.shutdown` that exits 0 and releases the lock.
3. **Detached survival (D3/D5):** an intermediate Node process detach-spawns the daemon and exits;
   assert the daemon still answers `daemon.info` 2 s later, then stop it. This is the test that proves
   the core requirement on each platform.
4. **Probe matrix:** all four combinations of P1/P2 map to the states in §7.2, using the fixtures in
   (5); version skew is detected and surfaced without refusing the connection.
5. **Fake-daemon fixtures** (`packages/cli/test/fixtures/`): `exit-5.mjs` (dies immediately →
   `node-too-old`-shaped `daemon.error.json`), `deaf.mjs` (binds the port, never answers `daemon.info`
   → `port-in-use`), `slow-start.mjs` (binds after 3 s → `starting` then `running`). Shared with the
   GUI scenarios.
6. **Lock (§7.6):** two daemons on one state dir → the second exits 9 with the holder's pid and port in
   the message; the lock is released on clean stop; a **simulated crash** (`SIGKILL` / `taskkill /F`,
   leaving the lock behind) is followed by a successful next start that reaps the stale lock; a lock
   whose recorded pid is **alive but is a different process** (spawn a sleeper, write its pid into the
   lock, no listener on the recorded port) is classified stale and reaped — the pid-reuse
   false-positive guard; two simultaneous starters race and exactly one wins.
7. **Stop paths:** graceful `daemon.shutdown` exits 0; the force fallback kills a daemon whose socket is
   unreachable but whose pid is alive; `SIGTERM` and `SIGHUP` both run the real shutdown path;
   `canStop` is `false` — and `stop()` rejects without sending `daemon.shutdown` — for a daemon reporting
   `startedBy: "foreground"` or a `nonce` this session did not start (D3).
8. **Log sink:** rotation at the size threshold with the correct generation chain; an
   `uncaughtException` produces a `FATAL` line plus a `daemon.error.json`; line format is stable.
9. **Loopback invariants:** `TransportServer` refuses a non-loopback bind config; a connection that
   sends no token within 2 s is closed; a wrong token is rejected; `daemon.info` answers without a
   token; relay-mode paths still work with no token.
10. **Node resolution:** `CADRE_NODE` wins; a stale `runtime.json` pointing at a removed/downgraded
    binary is re-validated and discarded; a Node 18 candidate yields `node-too-old` with the resolved
    path in the message.
11. **OS-login auto-start (§11):** the three artefacts are asserted **byte-for-byte** against a fixed
    spec, plus a named test per load-bearing field (`ExecutionTimeLimit PT0S`, `LeastPrivilege` +
    `InteractiveToken` and no `Password`/`HighestAvailable`, `IgnoreNew`, `KeepAlive { SuccessfulExit:
    false }`, `Restart=on-failure`, `WantedBy=default.target`), and per-mechanism escaping
    (XML metacharacters, Windows argument quoting, systemd `%` and backslash escapes). The
    orchestration runs against a fake `AutostartHost` on all three platforms at once: enabling twice
    yields one entry and an identical state; disabling something never enabled is a quiet success;
    removing the entry out of band flips `enabled` to `false`; a unit file present but not enabled —
    and enabled but with the file gone — are both `false`; a `loginctl enable-linger` failure keeps the
    unit and warns naming the command; an "Access is denied" registration throws rather than silently
    doing nothing, and no argv anywhere matches `runas|powershell|Start-Process|/RU SYSTEM`; and the
    registered command is read *back out of the mechanism* rather than remembered, including the
    warning fired when the recorded runtime no longer exists. `enable` is deliberately **not**
    exercised through `main()`, because a test that installs a real login entry on the developer's
    account is a test nobody can run twice.

### 13.3 Automated — Rust (`packages/client/src-tauri`, `cargo test`)

Requires the Rust toolchain, so it is **not** part of `pnpm -r test`; exposed as
`pnpm --filter @cadre/client test:rust`.

- Argv allowlist: accepts the five `daemon` subcommands; rejects `up`, `spawn`, `login`, `--`, shell
  metacharacters, `..`-bearing and absolute-path arguments, and an empty argv.
- `reveal_path` rejects any path outside `<stateDir>`, including via `..` and (on Windows) via `\\?\`
  prefixes and short names.
- Dev-vs-bundled engine resolution, with the path logic extracted into a pure function over
  `(exe_dir, is_dev)` so it is testable without a running app.

### 13.4 Automated — GUI (per `docs/gui-dev-framework.md`)

New scenarios in `packages/client/src/scenarios/registry.tsx`, gated by
`pnpm --filter @cadre/client test:e2e` and **viewed** via
`pnpm --filter @cadre/client screenshots` + Read on the PNGs:

`daemon-stopped` (the Start button, primary path) · `daemon-starting` (spinner, no error) ·
`daemon-adopted-foreground` (a terminal-started daemon, adopted; the Stop control **this spec owns** is
absent and the "stop it there" origin copy shows instead — the rendered proof of D3) · `daemon-error-node-missing` · `daemon-error-port-in-use` (the conflict pid/process name
rendered) · `daemon-error-crash-on-start` (log tail inline + Open log) · `daemon-version-skew`
(app-started, so Restart is offered; connection kept).

Every §8.4 copy string must be visible in a screenshot before the work is called done.

### 13.5 Manual only

1. Install the bundled app on Windows; press Start; **close the app**; confirm in Task Manager that the
   daemon is still running with no console window; reopen the app and confirm it is adopted and
   reconnects. Repeat on macOS and Linux.
2. Upgrade over an existing install: confirm the engine resource is replaced and that a
   `protocolVersion` mismatch against a still-running old daemon surfaces the skew warning.
3. `node-missing` / `node-too-old` copy on a machine with `PATH` scrubbed of Node, and with
   `CADRE_NODE` pointing at an old build.
4. A version-manager switch (`nvm use 20` then `nvm use 24`) between two starts, confirming
   `runtime.json` re-validation.
5. macOS Gatekeeper behaviour for the copied launcher; Linux `~/.local/bin` PATH presence.
6. Windows: confirm no console flash on Start with a real installed build (§16 risk 5).
7. **OS-login auto-start, per platform (§11).** Windows is **done**: a task was registered under a
   throwaway name from a non-elevated shell, `schtasks /Query` confirmed the argv and
   `Scheduled Task State: Enabled`, `schtasks /Run` produced a working daemon with
   `MainWindowHandle == 0` (no console) whose starter had already exited, and the task was deleted and
   its absence confirmed. **macOS and Linux are not verified on real machines** and each needs: `enable`
   → log out and back in → the daemon is listening; `kill -9` it → launchd/systemd bring it back;
   `cadre daemon stop` → it stays stopped; on Linux additionally `loginctl show-user --property=Linger`
   is `yes` and the unit survives closing every session; then `disable` → log out and back in → nothing
   is listening.

### 13.6 The gate

There is **no CI in this repo** (no `.github/workflows`), so the gate is local and must be run for
every commit in this feature:

```
pnpm -r build && pnpm --filter cadre build:engine && pnpm -r typecheck && pnpm -r test \
  && pnpm --filter cadre test:smoke && pnpm --filter @cadre/client test:e2e
```

`cargo test` in `src-tauri` is run for any commit touching Rust.

---

## 14. Work items

| # | Item | Depends on |
|---|---|---|
| ~~**B1**~~ | ~~Fix the daemon build (§3): move `@cadre/transport` to `dependencies`.~~ **DONE** — 234 KB → 105 KB, `node packages/cli/dist/bin.js up --port 7984` starts. | — |
| **B2** | Build hardening (§3.3): explicit `platform`/`target`/`external` in the three tsup configs; the `Dynamic require of` assertion; the import-hygiene test; the smoke harness. | — |
| **B3** | Protocol + transport: `daemon.info`/`.result`, `daemon.shutdown`/`.ack`, `ClientHello.token`, `TransportServer` `requireToken` + 2 s auth deadline, loopback-bind invariant test. | B2 |
| **B4** | Daemon-side plumbing: `daemon.lock` acquire/classify/release (§7.6), `FileLogSink` + rotation + fatal handlers, `daemon.error.json`, `SIGTERM`/`SIGHUP`, exit codes. | B3 |
| **B5** | Control library (`packages/cli/src/daemon-control/*`): paths, probe, Node resolution, `resolveEngineCommand`, detached spawn, start/stop/restart/status/logs. | B4 |
| **B6** | CLI surface `cadre daemon start\|stop\|restart\|status\|logs` with `--json` (§7.9). | B5 |
| **B7** | Engine bundle + packaging: `tsup.bundle.config.ts`, `bundle.resources`, `beforeBuildCommand`, launcher install (§5, §6). | B5 |
| **B8** | Tauri boundary: three commands, argv allowlist, dev/bundled path resolution, `platform.localDaemon` (§10). | B5, B7 |
| **B9** | App-side: probe on open + 10 s poll, the "Start daemon" button into spec #1's `actions` seam, `canStop` gating so Stop is offered only for a daemon this session started, **no stop on quit**, GUI scenarios (§13.4). | B8, spec #1's panel |
| ~~**B10**~~ *(follow-up, was D9's deferral)* | ~~OS-login auto-start (§11): the three per-platform artefacts as pure functions, `enable`/`disable`/state behind an injectable host, `cadre daemon enable\|disable`, `autostart` in `status --json`, and §7.8 rewritten per platform.~~ **DONE** — `autostart-artifacts.ts` + `autostart.ts`, 47 new tests (`cadre` 195 → 242), one hand-run Windows registration under a throwaway task name, created and removed. | B6 |
| **B11** *(follow-up, protocol)* | Widen `DaemonInfoResult.startedBy` with `"login"` and thread it through `cadre daemon start`, so a login-started daemon stops borrowing `foreground`/`cli` (§11.3). One line of schema plus two call sites. | B10 |
| **F1** *(follow-up, relay-side)* | Cross-host identity fencing (§15). Out of v1 scope. | B4 |

B2–B6 and B10 are engine-side and testable headless; B7–B9 need the Rust toolchain and the GUI loop.
B10's macOS and Linux paths are **unverified on real machines** — the artefacts and the argv are
unit-tested for exact content, and only the Windows path has been registered end to end.

Per CLAUDE.md, **Claude implements**; **Codex reviews only** — `model: "gpt-5.6-sol"`, read-only
sandbox, given a concrete artifact (the diff, measured numbers, test output) and asked for a **specific
defect list** rather than a verdict. Codex's sandbox on this machine frequently fails to read repo
files (Windows error 1312), so paste the relevant excerpts into the review prompt rather than relying on
it to open them. Conventional Commits with scopes `daemon`, `cli`, `desktop`, `protocol`, `transport`,
`security`; no AI co-author trailers.

---

## 15. Follow-up: cross-host identity duplication

**Scoped follow-up (F1), not v1.** It survives the scope reduction untouched because it is
**independent of how many daemons run per machine**. Since this section was first drafted, commit
`04a659f` (*fix(relay,cadred): fence chunk epochs and make rotation idempotent*) closed the
**corruption** half of it. What remains is contention, which is a nuisance rather than data loss.
Read the two halves separately.

**The scenario.** A state dir is copied or restored onto a second machine — a restored backup, a cloned
dev VM, a synced home directory. Both hosts now hold the same `bindings/*.json`, hence the same machine
keypair and `machineId`. Nothing local objects: §7.6's lock is per-file and the two hosts have different
files; the port mutex is per-host. **No local check can see across hosts.** Only the relay can.

**The corruption, and why it is now closed.** The epoch rotation in
`2026-06-26-transcript-archival-design.md` §10 assumes a single writer per archive.
`SessionArchiver.start()` (`packages/daemon/src/archive/archiver.ts:109`) resumes an archive and calls
`claimEpoch()` (`:154`, wrapping `rotateKeyEpoch` at `:248`) to claim a fresh `keyId`, then posts
`ArchiveKeyWrap` rows for its in-memory `K_s` at that epoch. The relay reads its own
`row.currentKeyId` at request time (`packages/relay/src/archive/routes.ts:250`), so **before
`04a659f`** a chunk sealed by host A under epoch 3 could be recorded under epoch 4 after B rotated,
leaving ciphertext whose only wrap held a different key — permanently undecryptable.

`04a659f` makes registration a **compare-and-set**: the caller sends the epoch it sealed under, and the
relay rejects the write with `409` when the archive has rotated since
(`routes.ts:251-256`). The daemon then drops that ciphertext, leaves its offset untouched, and re-seals
the same delta under the new key. Re-registering an unconfirmed slot re-stamps it; a confirmed one is
refused outright. Rotation itself became idempotent via a caller-supplied operation id, so a lost
response no longer burns an epoch. **A stale writer is now rejected rather than mis-stamped, so
overlapping writers contend without corrupting.**

**What is still open.** Two writers sharing an identity can still fight: each rejection sends the loser
back to re-seal, so a pair of hosts can livelock an archive's progress, and both still compute
`nextIndex = archive.chunkCount` (`archiver.ts:129`) so they contend for the same index. Neither
destroys ciphertext any more, but neither is healthy. There is also no way for an operator to *notice*
that one identity is being used twice.

**The remaining fix: a relay-side writer lease.** As `04a659f`'s own message records, a proper lease
needs **machine-scoped auth on the archive routes, which the daemon does not have today — it
authenticates as the owning user.** That is the real prerequisite, and it is why F1 is not simply a
matter of adding a token. Shape, once machine-scoped auth exists: each uplink presents a monotonically
increasing **fencing token** at `uplink.hello`; the relay keeps the highest seen per `machineId`, refuses
archive-mutating requests carrying a lower token, and disconnects the older uplink with a terminal reason
the daemon logs as `identity-fenced` and does not retry. Last-writer-wins with the loser provably unable
to write, and failover is automatic. The rejected alternative — refusing a second concurrent uplink
outright — turns a duplicate-identity nuisance into an availability outage whenever a socket dies
uncleanly. Sketch: `Machine.fenceEpoch Int @default(0)` (both stores, per the transcript-archival
two-store rule); `UplinkHello` gains `fenceEpoch`; the daemon derives it from a monotonic counter
persisted in the state dir and bumped on every start.

**Honest limits.** A lease would prevent contention, not repair anything. Chunks written before
`04a659f` landed may already be mis-stamped, and identifying which needs a separate relay-side audit
(§16) — that audit is now the *only* remedial work, since new writes are fenced.

**Mitigation until F1 ships, and it is documentation only:** restoring or copying a state dir onto
another machine requires deleting `bindings/` and re-enrolling **before** starting the daemon there.
This belongs in the docs and in the copy for any "restore" affordance. It is the largest residual hole
in this spec.

---

## 16. Risks / open questions

**Risks**

1. **The footprint spec is a soft blocker for B9.** A ~550 MB daemon that starts silently when the app
   opens is a worse experience than one the user started deliberately. Nothing here technically depends
   on the footprint fix, but B9 should not ship before it lands (§9).
2. ~~**No supervision after the app closes**~~ **Partly closed by §11, unevenly.** With login
   auto-start enabled, macOS and Linux restart a crashed daemon and start one at logon; **Windows
   starts one at logon but does not restart a crash**, because Task Scheduler cannot both hide a
   console window and watch a long-lived process without elevated privileges (§7.8, measured). With
   auto-start disabled — still the default — the original risk stands unchanged.
3. **The lock is advisory, not an OS lock** (§7.6). Node has no `flock`; atomic-exclusive-create plus
   liveness is defeated by deleting `daemon.lock` by hand (the port then catches the common case) and by
   the narrow pid-reuse-plus-nonce-collision race. A native `flock` binding would close the first but
   adds a per-platform native addon; judged not worth it, recorded so the tradeoff is reviewable.
   Corollary: **any future code path that trusts a pid without the handshake reintroduces the bug.**
4. **Cross-host identity duplication is undefended in v1** (§15) — the largest residual hole.
5. **Windows detached-spawn window flash.** `detached` + `windowsHide` + `stdio: "ignore"` is believed
   sufficient; only manual verification (§13.5) proves no console flicker on a real install.
6. **Version skew is now normal**, because the daemon outlives the app. `daemon.info.protocolVersion`
   vs `PROTOCOL_VERSION` gives a warning plus a Restart button, but a **real compatibility policy** is
   undefined (see open questions).
7. **`app.security.csp` is `null`.** The `cadre_exec` argv allowlist is the only thing between a webview
   compromise and local execution. Tightening the CSP is a separate, real item.
8. **The token is a same-user capability, not a boundary** (§12.3). An attacker running as the user
   reads `daemon.lock`. Real local auth (OS keychain, peer-credential checks on a Unix socket) is
   Phase 6 security work.
9. **Node version-manager instability.** `node` on this machine is `/c/nvm4w/nodejs/node`, a shim that
   repoints on `nvm use`. `runtime.json` re-validation (§4.2) handles it, but a user who switches to
   Node 18 mid-session sees `node-too-old` on the next start; the copy must name the resolved path.
10. **Port squatters** (§7.7) and **macOS Gatekeeper on the copied launcher** (§13.5) — both accepted
    support cases rather than design problems.

**Open questions (genuinely undecided)**

- **Protocol compatibility policy across the app/daemon boundary** (risk 6). What does the app do with
  a daemon two minor versions behind — refuse, connect degraded, or force a restart? Needed before the
  first upgrade ships, not before B2–B9.
- **How to audit archives for epoch/wrap mismatch** after a duplicate-identity incident (§15). The
  relay could compare each chunk's `keyId` against the wrap that existed at confirm time and mark the
  affected range, giving the user "your history is intact up to `<timestamp>`" instead of silence.
  Needs a relay-side design.
- **Whether `daemon.info` should also be reachable over the relay uplink**, so a remote user can see
  which build a machine is running. Cheap and useful; excluded from v1 to keep the relay untouched.

---

## 17. Out of scope

Multiple concurrent daemons, an instance registry, discovery, per-instance ports and identities ·
a daemon-manager executable or any resident supervisor of ours (rejected, D6 — §11 delegates
supervision to the OS instead, and ships no process) · **elevated** service registration: Windows
Services, launchd system daemons, and any Scheduled Task needing a stored password or an S4U
principal, which is also why Windows auto-start cannot restart a crash (§7.8) · reducing the daemon's
memory footprint (the footprint spec,
§9) · relay-side identity fencing (§15 / F1 — specified, not built) · post-incident archive epoch audit
(§16) · a compiled Node sidecar or Rust engine port (§4, spec #3) · the client-side panel, contexts and
settings beyond the contract in §10 (spec #1) · real local authentication beyond the §12.3 capability
token · remote daemon management over the relay · tightening `app.security.csp` · daemon auto-update
independent of the app · multi-user (non-single-uid) machines.
