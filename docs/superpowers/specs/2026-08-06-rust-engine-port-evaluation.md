# Rust Engine Port — Evaluation

> **Decision reversed (2026-08-17).** This document returned a no-go. The port was started
> anyway, and is **underway, not finished**: `crates/` is a fifteen-crate Cargo workspace —
> `cadred`, `cadre-daemon`, `cadre-adapter`, `cadre-protocol`, `cadre-transport`,
> `cadre-crypto` and the shell/fs/vcs/archive/webrtc subsystems — compiled and tested in CI,
> with subsystems ported incrementally, nothing packaged, and the TypeScript daemon still
> what ships. Kept unedited: the cost model, the measurements and the schema-drift analysis
> are the reasoning that shaped how the port is being done — Zod stayed the authoring format
> and the Rust types are generated from it, which is the answer this document asked for.
> Read it as the argument, not the outcome. Current state: DESIGN.md §4.1 and §12.

> **§4.6 option 4 is done (2026-08-17) — `codex-sdk` is retired.** Not by a consolidation
> commit of its own but by the port that overtook it: `2f37d4a` (#174) removed the last
> `new CodexSdkAdapter()` registration along with `packages/cli/src/host.ts`, `f9602fd`
> (#200) deleted `packages/adapter/src/codex-sdk/` and the `@openai/codex-sdk` `^0.137.0`
> dependency when `packages/adapter` was reduced to the browser normalizers, and `e20cabe`
> (#202) took the last declaration of it — `packages/daemon/package.json`, plus the
> lockfile entry — out with the TypeScript daemon. `crates/` never ported it
> (`cadre-adapter/src/lib.rs`), so `codex-app-server` is now the only codex driver
> anywhere — which is what option 4 asked for, and it means §11's step 2 and §9's "days,
> do it anyway" row are settled rather than outstanding. `mode: "sdk"` for `codex` remains
> valid and resolves to `codex-app-server`; an explicit `--adapter codex-sdk` is refused
> rather than silently substituted.

**Date:** 2026-08-06 (revised same day — see §13 for what changed and why)
**Status:** Evaluation for a go/no-go decision. Nothing is decided by this document; it exists so the decision can be made on numbers rather than instinct. Not an implementation plan.
**Question:** Should the CADRE engine (`cadred` + `@cadre/adapter` + `@cadre/transport` + `@cadre/protocol` + `@cadre/crypto`) be ported from TypeScript to Rust as a **standalone, detached daemon process** — replacing the shipped Node runtime, but *not* the process, *not* the local port, and *not* the supervision layer?
**Components touched (if done):** `cadred`, `adapter`, `transport`, `protocol`, `security`, `cli`, `desktop`. Explicitly **not** `relay`.

**Note on the question itself.** The first draft of this document evaluated a different and stronger proposition: a Rust engine compiled **in-process into the Tauri desktop binary**, collapsing the child process, the local port, and the supervision layer along with the Node runtime. That premise is now **incompatible with settled product requirements** (§1.1) and has been withdrawn. What remains on the table is a standalone Rust daemon, which keeps every topological cost and buys only runtime weight. **This is a materially weaker proposition than the one originally evaluated, and the numbers below should be read against the weaker one.**

**Companion docs:**

| Spec | Relationship |
|---|---|
| `2026-08-06-bundled-daemon-design.md` | The cheap-alternative branch, and the source of the one-daemon / adopt-or-start / survives-app-close requirements that invalidate the in-process premise (§1.1). Its §4.3 `resolveEngineCommand()` seam is the escape hatch that keeps this port cheap to adopt later. |
| `2026-08-06-local-mode-ux-design.md` | Client-side surface for local mode. Confirms the client connects to **exactly one** `cadred` at the persisted `daemonUrl`. |
| `2026-08-06-mirror-indexing-footprint-design.md` | Owns the fix for the ~425 MB that mirror discovery costs (§3). Drafted in parallel; not on disk at the time of writing. **It removes the large majority of this port's footprint motivation.** |

**Evidence / opinion separation.** §2, §3, §5, §7's structural claims, and §8's composition table are **measured on this machine on 2026-08-06** and reproducible from the commands recorded inline. §4 **mixes** measured fact (dependency versions, call-site counts, crate availability) with **effort and risk estimates that are labelled individually** — read the labels, not the section heading. §1.1 is a product requirement, not a measurement. §6, §9, §10, §11 and §12 are analysis, estimate, and **opinion**; §12 is the recommendation and is the most opinionated part of the document.

---

## 1. Why Rust rather than Go — the argument that no longer holds

### 1.1 The requirement that killed the in-process premise

Three product decisions are now settled (`2026-08-06-bundled-daemon-design.md`, `2026-08-06-local-mode-ux-design.md`):

1. **Exactly one `cadred` is connected at a time**, at the persisted `daemonUrl`.
2. It is either **app-started (bundled) or user-launched (`cadre up`)** — adopt-or-start, and the client cannot tell which.
3. **A daemon the app started keeps running after the app closes.** The app never kills it. There is no daemon-manager executable.

Requirement 3 is fatal to the in-process design, and not marginally:

- An engine linked into the Tauri binary **dies when the app exits.** Ordinary quit, an updater restart, or a panic anywhere in the Rust address space takes down the control plane and **every live agent session with it**. A supervised child process survives all three.
- A standalone `cadre` CLI in a terminal — which requirement 2 keeps as a first-class entry point — **cannot reach an in-process engine** without re-exposing a local port. §1.2 counts removing that port as one of the four things the port buys. It cannot both remove the port and keep the CLI.

There is no version of "in-process" that satisfies requirement 3. The premise is withdrawn.

### 1.2 What that does to the Go comparison

Go was raised first and rejected on this reasoning: a Go engine is still a **separate process** the app must spawn, supervise, health-check, and talk to over a local port — *the runtime shrinks; the topology does not.* Rust was held to be different for exactly one reason: **the Tauri shell is already Rust** (`packages/client/src-tauri/`, `tauri = "2"`, `rustc 1.96.0 (ac68faa20 2026-05-25)` present on this machine — verified), so a Rust engine is a crate the app links.

Under §1.1 that distinction is gone. Of the four things the port was going to collapse, **one survives**:

| claimed win | status under a standalone daemon |
|---|---|
| the shipped Node runtime (`node.exe`, **99,035,464 bytes** = 94.4 MiB, Node v26.2.0 — verified) | **Survives.** A Rust daemon ships one static binary and no Node. |
| the child process and its lifecycle | **Gone.** Requirement 3 mandates a detached process. Spawn, supervise, probe, and a state-directory lock exist either way. |
| the local TCP port (`ws://127.0.0.1:7878`, `packages/client/src/store/store.ts:134` — verified) and its security surface | **Gone.** Requirement 2 mandates it; the CLI and adopt-or-start both need it. |
| the second RSS baseline | **Gone as stated.** Two processes remain. What survives is a *smaller* second baseline — quantified in §3, and it is ~100 MB, not ~400 MB. |

**So the honest position: Rust's architectural case has reduced to Go's.** The remaining case for Rust over Go is runtime weight and single-static-binary packaging — real, but a *quantitative* argument about tens of megabytes, not the *qualitative* topology argument that was doing the persuading. Rust retains two smaller advantages on this codebase, worth keeping on the record: the WebRTC data path has a validated in-repo Rust spike and no Go equivalent (§4.2), and the crypto primitives have better-audited Rust implementations. Neither is a topology argument.

*One point of order, recorded because a reviewer raised it:* Go's `c-archive`/`c-shared` build modes technically do permit linking Go into another binary, so the original "a Go engine is still a separate process" was too absolute. Two independent garbage collectors in one address space is genuinely unattractive, and the point is **moot** — §1.1 requires a standalone process from either language.

---

## 2. Evidence — what would actually be ported

LOC verified 2026-08-06 via `find packages/<p>/src -name '*.ts' ! -name '*.test.ts' | xargs wc -l`. These are slightly above the figures in the first draft; the codebase moved.

| package | src LOC | test LOC | test files |
|---|---|---|---|
| `cadred` (daemon) | 3,904 | 4,862 | 42 |
| `@cadre/adapter` | 1,115 | 1,198 | 21 |
| `@cadre/protocol` | 1,206 | 1,119 | 17 |
| `@cadre/transport` | 1,133 | 1,440 | 12 |
| `@cadre/crypto` | 153 | 131 | 1 |
| **total** | **7,511** | **8,750** | **93** |
| (`cadre` CLI, not in the above) | 1,379 | 2,124 | 15 |

**But 7,511 is the wrong number to plan against, in both directions.** The engine is not uniformly server-side. A large fraction of it runs *in the Tauri webview*, in TypeScript, and will continue to, because the webview is React. Measured by reading the import graph:

| surface | LOC | fate under a Rust port |
|---|---|---|
| `cadred` — all of it | 3,904 | **Ported and the TS deleted.** No webview consumer. |
| `@cadre/transport` node-only (`server.ts`, `host.ts`, `index.ts`, `webrtc/node-peer.ts`, `webrtc-node-entry.ts`) | 220 | **Ported and deleted.** |
| `@cadre/adapter` node-only (drivers, SDK glue, queue, mirror tail) | 903 | **Ported and deleted.** |
| **subtotal — genuinely removable** | **~5,000** | |
| `@cadre/transport` browser half (`client.ts`, `client-entry.ts`, `frame.ts`, `relay-client.ts`, `session-transport.ts`, `multi-machine.ts`, `webrtc/{browser-peer,data-path,types}.ts`) | 913 | **Duplicated.** The TS copy lives on — `packages/client/src/engine/engine.ts` and 6 more files import `@cadre/transport/client`. |
| `@cadre/protocol` | 1,206 | **Duplicated.** 53 client files and the entire relay import it. |
| `@cadre/crypto` | 153 | **Duplicated.** The webview does recovery ceremonies, Shamir, archive decryption, device signing (`packages/client/src/crypto/{recovery,shamir,archive-reader}.ts`, `components/{LoginPanel,ForkSessionDialog,RecoveryConfigPanel,RelayControls}.tsx`). |
| `@cadre/adapter/normalize` (`normalize.ts`, `types.ts`, `claude/normalize.ts`, `codex-tail/normalize.ts`) | 212 | **Duplicated.** `packages/client/src/crypto/archive-reader.ts` and `ArchivedSessionView.tsx` normalize decrypted archive transcripts *in the webview*. |
| **subtotal — permanently duplicated** | **~2,500** | |

So the real shape is: **~5,000 LOC of TypeScript deleted, ~10,000–13,000 LOC of Rust written** (§9), **and ~2,500 LOC of TypeScript kept alive alongside a second Rust implementation of the same thing.** That last row is the central cost of this proposal and §6 treats it as such.

**The escape hatch, and an option this document originally omitted.** One route to a single implementation is to move the webview's crypto and transport behind Tauri `invoke()` commands. That works for the desktop target and **not** for the web target, which is already a shipped decision: `2026-06-26-multi-relay-workspaces-design.md` D5 ships `@cadre/client` as a relay-served browser build ("One codebase, two build targets… The relay serves the `web` target"), and DESIGN.md:372 commits to "desktop v1 → web PWA + mobile later" — both verified.

The first draft said "a browser has no Rust crate." **That was an overclaim: `wasm32-unknown-unknown` exists**, and `cadre-crypto` and `cadre-protocol` are the two crates most plausibly shareable that way — both are pure computation over bytes with no I/O. Recording it as a real omitted option, with its real costs:

- It would genuinely collapse the crypto and protocol duplication (1,359 of the ~2,500 LOC) to one implementation.
- It does **not** help the browser transport (913 LOC), which needs `RTCPeerConnection`, `WebSocket`, and `fetch` — web APIs, not portable Rust.
- It adds WASM bundle weight to a relay-served web app, a `wasm-bindgen` toolchain to the client build, and an async boundary where synchronous TS calls exist today.
- Argon2id in WASM is already how it works (`hash-wasm`), so that specific path is precedent rather than novelty.

**Net: the "permanent duplication" argument is weakened but not eliminated** — the browser transport stays duplicated regardless, and buying the crypto/protocol collapse costs a WASM pipeline in the web build. It deserves its own evaluation if the port is ever revisited; it is not evaluated here.

---

## 3. Evidence — measured runtime cost, and the misattribution that changes the case

All on Windows 11 Pro, Node v26.2.0, this machine, 2026-08-06.

### 3.1 The bundling bug is fixed, so the number is no longer an open question

The first draft could not measure a running daemon: `cadre up` from built output failed with `Error: Dynamic require of "events" is not supported`. **That is fixed.** Root cause, diagnosed rather than inferred: `packages/daemon/src/forwarder.ts:12` is a *value* import of `@cadre/transport`, but `packages/daemon/package.json` declared `@cadre/transport` under `devDependencies`. tsup externalizes only `dependencies` + `peerDependencies`, so transport was **inlined** into the daemon's ESM output — dragging CJS `ws` with it, whose `require("events")` hits tsup's `__require` shim and throws. Moving one line from `devDependencies` to `dependencies` was the entire fix; the daemon bundle went 234 KB → 105 KB and `cadre up` starts. Verified here (`node packages/cli/dist/bin.js up --port 7997` → `cadre daemon listening on ws://127.0.0.1:7997`).

**So §3's former "the number that would settle it definitively" is settled.** It is below, and it does not say what the first draft guessed.

### 3.2 The measurements

| measurement | RSS | heapUsed | heapTotal | external |
|---|---|---|---|---|
| trivial Node HTTP server, 5 s settled | **127.2–127.6 MB** | 8.1 | 10.6 | 3.9 |
| entire built `cadred` module graph imported, **daemon not started** | **138.0–138.6 MB** | 14.0 | 20.1 | 4.6 |
| `startDaemon({ mirror: false, relay: false })`, listening, 70 s settled | **134.8 MB** | 12.9 | 13.8 | 4.1 |
| `startDaemon({ mirror: true, relay: false })`, listening, 70 s settled | **595.7 MB** | 117.3 | 174.1 | 145.6 |
| `cadre up` (mirror + relay on), zero sessions, 70 s / 115 s settled | **594.8 → 568.1 MB** RSS; **533.7 → 506.2 MB** private working set | — | — | — |

Rows 1–2 are the best of 3+ runs and varied by <0.6 MB. `2026-08-06-bundled-daemon-design.md` §9 measured the same four configurations independently and got 121.4 / 132.2 / 128.9 / 554.1 MB RSS (496.4 MB private) — **consistently ~5% below these figures**, the expected spread from machine state and from the transcript corpus growing between runs. Both sets support the same conclusions; where a single number is quoted below, the more conservative (lower) figure is used.

Also verified: `node-datachannel@0.27.0` installed size 7,710,822 bytes (7.7 MB), and it is a **native addon** (`build/Release/node_datachannel.node`) — which matters for §10 B. Tauri shell **debug** build `target/debug/cadre-desktop.exe` = 13,676,544 bytes (13.0 MiB); a release build would be materially smaller and was not measured.

### 3.3 The Node floor, derived correctly

The first draft asserted "~113 MB of the 121.4 MB is runtime, not application," computed as `RSS − heapUsed − external`. **Both the arithmetic and the method were wrong**, and the claim is withdrawn:

- The arithmetic: `121.4 − 7.7 − 3.7 = 110.0`, not 113.
- The method: `heapTotal` is omitted entirely, and neither `heapUsed` nor `external` is a clean "application" bucket — V8's own internal objects live on the JS heap and `external` holds runtime-owned buffers. The subtraction does not partition runtime from application and should not have been presented as if it did.
- A third claim, "much of V8's RSS is reserved rather than resident, so RSS overstates the cost," is **false**: RSS is resident-set size by definition, and reserved-but-untouched pages are not counted in it. It was used to discount the measurement and it must not be. (The same claim appeared in `2026-08-06-bundled-daemon-design.md` §9 and has since been corrected there. Private working set remains the better *headline* metric because it excludes pages shared with other processes — but not for the reason given.)

**The sound derivation is the module-graph measurement, not a subtraction.** Row 1 versus row 2 isolates exactly the thing in question: bare Node with a listening socket costs **~127 MB**, and loading *all* of `cadred`'s code adds **~11 MB** on top. Row 3 confirms it end to end — a real daemon, listening, mirror discovery off, idling at **134.8 MB**. So:

> **Node's floor for this application is ~127 MB, and the entire CADRE engine codebase is ~11 MB of it. A listening daemon with nothing running costs ~129–135 MB.**

### 3.4 The ~425 MB is mirror discovery, not Node — the finding that changes the decision

Rows 3 and 4 differ in one flag. Mirror discovery on: **595.7 MB**. Off: **134.8 MB**. The sibling spec's pair: 554.1 vs 128.9 MB. Either way:

> **~425–460 MB of the daemon's footprint is attributable to mirror discovery specifically — measured by toggling it, not inferred.**

Cause, read from source: `packages/cli/src/cli.ts:245` hardcodes `mirror: true` with no opt-out; `packages/cli/src/daemon.ts:111` awaits `discovery.start()` at boot; `MirrorDiscovery.start()` (`packages/daemon/src/mirror-discovery.ts:122–133`) runs `findJsonl()` over every vendor root and installs a `chokidar` watch at `depth: 4`. On this machine that corpus is **630 `.jsonl` files / 2.9 GB under `~/.claude/projects`** (verified today) plus **615 files / 1.6 GB under `~/.codex/sessions`** (sibling spec) — **~1,245 files / 4.5 GB**. Row 4's `external: 145.6 MB` and `heapTotal: 174.1 MB` are the signature: read buffers and per-file tracking state, scaling with the corpus.

**Three consequences, and they are load-bearing.**

1. **The footprint tracks recent transcript activity, not the runtime — and not total history either.** Only files inside `MirrorDiscovery`'s 24 h freshness window are adopted and read (~50 files / 316 MB of the ~4.5 GB present); the rest is `stat`ed and skipped. Worse, nothing is ever released, so the resident set grows monotonically with uptime as new transcripts enter the window. That is why no one's estimate matched — the first draft guessed 230–250 MB; the real number is both higher *and* almost entirely a different thing.
2. **A Rust rewrite of the same eager-indexing algorithm would allocate comparably.** Rust's constant factor on file buffers and per-entry tracking beats V8's, but it is a constant factor on the same *O(corpus)* work. **Language is not the lever here; the algorithm is.** The fix is designed in `2026-08-06-mirror-indexing-footprint-design.md` and is days of TypeScript.
3. **The honest footprint comparison is therefore much smaller than the first draft claimed.** Not "~250 MB → ~30 MB":

| | idle footprint |
|---|---|
| Node `cadred`, mirror discovery fixed | **~129–135 MB** (measured) |
| Rust `cadred` equivalent | **15–40 MB** (*estimate, low-medium confidence*; from the webrtc-rs spike's runtime behaviour and typical tokio service footprints, not measured for this workload) |
| **difference the port buys** | **~100 MB** |

~100 MB of resident memory, once, on a developer workstation, for the effort in §9. That is the actual trade. It is not nothing — but it is roughly a quarter of what the original framing implied, and it arrives only *after* the TypeScript fix that recovers the other ~425 MB for days of work.

One more thing the port need not fix: `@anthropic-ai/claude-agent-sdk` is already deferred to first spawn (`packages/adapter/src/claude/adapter.ts:15` — `loadDefaultQuery()` lazy-imports it, commented "a daemon with no Claude session should not pay for it"), as are `chokidar` and `node-datachannel`. **The obvious lazy-loading wins have already been taken**, which is part of why the ~11 MB module-graph figure is as small as it is.

---

## 4. Evidence — dependency-by-dependency

Versions read from the real `package.json` files, 2026-08-06. Effort and risk statements are labelled individually.

### 4.1 `socket.io-client@^4.8.0` → `rust-socketio` — highest dependency risk, confirmed

The suspicion is **confirmed**. This is the riskiest dependency, but the risk is narrower and more escapable than it first appears.

Where it is used: `packages/daemon/src/forwarder.ts:1` (the daemon's relay uplink, 471 LOC), `packages/transport/src/relay-client.ts:1` (the client-side relay link, 329 LOC), `packages/client/src/relay/registry.ts:1` (webview — stays TS). Note what is **not** socket.io: the local daemon↔client transport uses plain `ws` (`packages/transport/src/server.ts` — `socket.send`/`socket.on("message")`). socket.io is the relay link only.

What the code actually uses, read from source:

| feature | site | `rust-socketio` coverage |
|---|---|---|
| websocket-only transport (`transports: ["websocket"]`) | `relay-client.ts:90` | Good — skipping HTTP long-polling upgrade removes the messiest part of Engine.IO |
| handshake auth payload (`auth: { token }`) | `relay-client.ts:90`, `forwarder.ts:133` | `ClientBuilder::auth(serde_json::Value)` exists. **Verify.** |
| server-acked emit (`socket.emit("room", payload, cb)`) | `relay-client.ts:109,124,126,148`; 4 more | `emit_with_ack` exists with timeout + callback. Maps, but the ergonomics differ. |
| **dynamic subscribe/unsubscribe** (`socket.on("signal", h)` then `socket.off("signal", h)`) | `relay-client.ts:228–229` | **API mismatch.** `rust-socketio` registers handlers at builder time, not dynamically. Workaround: one handler per event fanning out to a local `HashMap` dispatcher. Solvable, ~100 LOC, but real work and easy to get subtly wrong around teardown. |
| **reconnect that re-fires `connect`** | `relay-client.ts:123–136`, `forwarder.ts:139` — room membership is re-established on every `connect`, which is the documented relay-restart resilience mechanism | **The thing to spike.** `rust-socketio` has reconnect options; whether its `Event::Connect` fires on *re*-connect with the semantics socket.io-client gives is exactly the behaviour this code depends on. If it does not, relay restarts silently drop room membership — a failure mode that passes unit tests and breaks in production. |
| `once` | `relay-client.ts:104–105` | Trivially emulated. |

**Maintenance status: uncertain, and flagged rather than invented.** `rust-socketio` (crate `rust_socketio`, repo `1c3t3a/rust-socketio`, MIT) supports the Socket.IO v5 protocol a socket.io 4.x server speaks, and offers a tokio-based async client behind a feature flag. My impression is **sporadic release cadence and a small maintainer surface** — I do not have a current version number or last-commit date I would stake the decision on. Check crates.io and the repo's commit history before committing.

**The escape hatch matters more than the crate.** The relay is *our own code* (`packages/relay/src/server.ts`). Nothing external forces socket.io on the wire. A raw-WebSocket ingress on the relay, consumed by the Rust daemon via `tokio-tungstenite`, replaces an unbounded third-party risk with a bounded in-house cost. That cost is not small: the relay leans on socket.io **rooms** and `@socket.io/redis-adapter@^8.3.0` for multi-node broadcast fan-out, so a second ingress must reimplement room membership and cross-node fan-out or bridge into the existing adapter. Call it 2–4 weeks (*estimate, medium confidence*). **But it is our risk instead of someone else's**, which is usually the right trade for a protocol the product depends on.

### 4.2 `node-datachannel@^0.27.0` → `webrtc-rs` — a real spike, but not production parity

The belief that Rust is *better* here is supported, and better than the first draft knew: **this repo already ran the spike.** `docs/superpowers/specs/2026-06-10-p2p-spike-findings.md` Track B established a real WebRTC data channel between a Rust `webrtc = "0.11"` peer and real headless Chromium, round-tripping an actual CADRE protocol message, reusing the Track A harness unchanged. Recorded findings, verified in that doc: **zero API drift** (the plan's skeleton compiled verbatim), a **pure-Rust dependency tree with no system libs and no `node-gyp` friction**, ~8m47s cold debug build, ~65 LOC of glue. It records `webrtc-rs` as the "validated fallback" in DESIGN.md §5 and §13.

**Calibration, corrected.** The first draft graded this "low risk." One data-channel round trip against Chromium on one machine is a **feasibility** result, not production parity. It says nothing yet about ICE candidate gathering against real NATs, trickle ICE, TURN relay allocation with the relay's ephemeral credentials, reconnect and renegotiation, data-channel backpressure under a fast token stream, or peer/socket cleanup on abrupt session end — every one of which the TS path exercises today in shipped Phase 4 code. **Revised grade: medium risk, well-scoped, with a genuine head start.** The head start is real and should not be undersold: an in-repo compiling spike is far more than most ports get.

The one cost the spike identified — "fitting it to `packages/transport` (TS) implies an **IPC boundary** … the §12 optional P2P sidecar" — **is the one thing a Rust daemon does cleanly delete.** In a Rust engine `webrtc-rs` is in-process with the daemon: no 7.7 MB native `.node` addon, no prebuild-availability dependency, no sidecar-or-nothing dilemma. This survives §1's collapse intact and is the cleanest single win left in the proposal.

`str0m` (algesten) is the alternative: sans-IO, lower memory, production use at Lookback, data channels supported. A genuinely good crate, but it requires owning the UDP/ICE drive loop. **Given a validated `webrtc-rs` spike in-repo, `str0m` is a later optimisation, not a decision input.**

### 4.3 `@cadre/crypto` → RustCrypto/dalek — 153 LOC, highest stakes

The whole package is `packages/crypto/src/index.ts`. Deps: `tweetnacl@^1.0.3`, `ed2curve@^0.3.0`, `hash-wasm@^4.11.0`, `shamir-secret-sharing@^0.0.4` (all verified).

**Why this is the highest-stakes 153 LOC in the repo:** there are already **persisted, encrypted transcript archives with key epochs on disk and in object storage**. Per `2026-06-26-transcript-archival-design.md`: MinIO objects at `ws/{workspaceId}/sess/{sessionId}/{keyId}-{index}.bin` hold `secretbox(K_s)` ciphertext; `ArchiveKeyWrap` rows hold `box(K_s → UPK)` and `box(K_s → OPK)`; `User.recoveryCodeWrap` holds `box(USK → Argon2id(recovery code))`; guardian and org shares are Shamir splits of `USK`/`OSK` sealed to devices. Key rotation by epoch just landed (`2891ba2`, `91b8c0b`, `74acccc`, `e8ac99b`, `0389a46`). A crypto port that is not byte-compatible does not fail loudly — **it makes existing archives permanently unreadable and recovery codes permanently invalid.**

Crate mapping, with the specific gotcha in each:

| TS | Rust | assessment |
|---|---|---|
| `nacl.sign` (ed25519, detached) | `ed25519-dalek` 2.x | Mature, RustCrypto-maintained. **Gotcha:** tweetnacl secret keys are **64 bytes** (`seed ‖ pubkey`); dalek's `SigningKey::from_bytes` takes the 32-byte seed. Every `secretKey` string in `~/.cadre` and `localStorage` is the 64-byte form. |
| `nacl.secretbox` (XSalsa20-Poly1305) | `crypto_secretbox` (or `xsalsa20poly1305`) | Correct primitive. RustCrypto; audit status weaker than dalek's. |
| `nacl.box` (X25519 + XSalsa20-Poly1305) | `crypto_box` | Correct primitive, same maturity caveat. |
| `ed2curve.convertPublicKey` | `curve25519_dalek::EdwardsPoint::to_montgomery()` | The birational map `u = (1+y)/(1-y)` — dalek has it directly. **Gotcha:** the TS function returns `null` for an invalid Edwards point (`index.ts:48`) and callers branch on that. Rust must reproduce the same accept/reject boundary, not a superset. |
| `ed2curve.convertSecretKey` | `sha512(seed)[0..32]` with clamping → `x25519_dalek::StaticSecret` | Mechanically simple; the clamping convention is where implementations diverge. x25519-dalek 2.x clamps inside the scalar multiplication rather than at construction. Vector-test it. |
| `hash-wasm` `argon2id` (`p=1, t=3, m=65536 KiB, len=32`) | `argon2` crate, `Params::new(65536, 3, 1, Some(32))`, `Algorithm::Argon2id`, `Version::V0x13` | Parameters map 1:1 and both take `m_cost` in KiB. Should be exact. Note the input is `code.replace(/-/g, "")` — dashes are stripped before hashing (`index.ts:141`). |
| `shamir-secret-sharing@0.0.4` (privy-io; GF(256), "independently audited, zero-dependency") | `sharks`, `vsss-rs`, `shamir_secret_sharing`, … | **The likely byte-compat failure and the highest single risk in the crypto port.** Rust Shamir crates disagree on field, share serialisation, and index encoding. There is no reason to expect any of them to interoperate with this specific npm package's share format, and **guardian/org shares are already persisted sealed to devices**. Separately: `0.0.4` as a version number on a load-bearing crypto dependency is worth noting independently of this evaluation. |

**What "byte-compatible" requires here — and note it is bidirectional.** Not just "Rust can read what TS wrote." The **webview** is an archive reader (`packages/client/src/crypto/archive-reader.ts`), so TS must also read what the Rust daemon writes. Both directions, indefinitely, because both implementations persist.

#### 4.3.1 The golden-vector suite

A suite extracted from the TS implementation, checked into the repo, and run in **both** CI lanes:

1. Fixed-seed ed25519 keypairs; assert the exact 32-byte public key and 64-byte secret key.
2. `secretbox`: fixed `(key, nonce, plaintext)` → exact ciphertext bytes. Plus a tamper case asserting `open` returns `None`/`null` identically.
3. `box`: fixed `(recipientPub, senderSec, nonce, message)` → exact ciphertext.
4. `convertPublicKey` / `convertSecretKey`: exact 32-byte outputs, **including the invalid-Edwards-point case returning null/None**.
5. `argon2id`: fixed `(code, salt)` with the pinned params → exact 32 bytes.
6. Shamir: a **recorded share set produced by the TS implementation** must be reconstructable by the Rust `combine`, and vice versa. Split output is randomised, so byte-equality is the wrong assertion — **share-set interchange** is the right one.
7. Base64: the TS `b64`/`b64decode` are latin1 `btoa`/`atob`, i.e. standard padded base64. Assert on the full byte range including `0x00` and `0xFF`.
8. An end-to-end fixture: a real multi-chunk multi-epoch archive written by the TS daemon, opened by Rust; and one written by Rust, opened by the TS webview reader.

This suite is **cheap (days), useful regardless of the port decision** — it hardens the current implementation and documents the on-disk format — and is the single best de-risking action available. §12 recommends building it whether or not the port happens.

#### 4.3.2 What the vector suite does *not* cover (added — the first draft stopped at vectors)

Golden vectors prove *equivalence*. Shipping a second crypto implementation against live user data needs an operational plan on top, and none of the following was in the first draft:

- **Format versioning.** Nothing on disk today carries a crypto-format version tag. Archive objects are keyed `{keyId}-{index}.bin` and the wrap rows are typed by column, not by version. Any format-affecting change — including a Shamir share format that turns out not to interoperate — needs an explicit version discriminator added **before** a second implementation exists, or there is no safe way to tell old bytes from new.
- **Dual-read, single-write.** Reader-side support for both formats must ship and be exercised in production *before* anything writes the new format. Read-new/write-old, then read-both/write-new, then drop old — the standard staging, applied per primitive rather than all at once.
- **Backups before key rewrapping.** Any migration touching `ArchiveKeyWrap`, `User.recoveryCodeWrap`, or guardian/org shares must snapshot those rows first. A failed rewrap of a recovery wrap is unrecoverable by construction — that is the point of the wrap.
- **Failure atomicity.** Rewrapping is many rows plus many objects across Postgres and MinIO. There is no distributed transaction. The migration must be idempotent and resumable per-item, with a per-item completion marker, so a crash mid-run neither double-rewraps nor leaves an item half-migrated.
- **Staged rollout with a rollback that has been tested.** Internal workspaces first, then opt-in, then default; and rollback exercised on real data, not just designed. "We can roll back" is a claim requiring evidence like any other.
- **Security review of the Rust implementation as its own gate.** Byte-compatibility is not constant-time behaviour, nonce-reuse safety, zeroisation of key material on drop, or correct RNG sourcing. Those are review items, not vector items, and they do not fall out of a passing test suite.

Add roughly **1–2 weeks** to the §9 crypto slice for the versioning and migration plumbing above, plus a review gate that is calendar time rather than engineering time (*estimate, medium confidence*).

### 4.4 `zod@^3.23.8` → serde — the permanent tax

`@cadre/protocol` is the single source of truth for the DESIGN.md §8 wire schema. Measured 2026-08-06: **155 `z.object`**, 9 `z.discriminatedUnion`, 67 `z.literal`, 22 `z.array`, 153 `z.infer` type derivations. `packages/protocol/src/relay.ts` alone holds **98 of the 155** objects.

Two findings make the *mechanical* port easier than it looks:

- **Runtime validation is rare in the engine.** Recounted 2026-08-06: **18** `safeParse`/`parse` sites across `daemon`, `transport`, `adapter` and `cli` combined — `forwarder.ts` ×8, `relay-client.ts` ×6, `daemon/src/projects/{project-registry,store}.ts` ×2, `cli/src/fanout.ts` ×2. (The first draft said "14", which was both mis-added from its own components — `9 + 4 + 2 = 15` — and stale; the key-rotation commits added `SessionRotateKeyEvent` parsing.) Everything else is type-only. Hand-written serde structs for 155 shapes is perhaps 2,000–2,500 Rust LOC of mostly-derive — tedious, not hard (*estimate, medium-high confidence*).
- **The relay owns 98 of the 155.** The relay stays TypeScript (§5), so the Rust side needs the relay-control-plane schemas only insofar as the daemon's uplink touches them — real, but not all 98.

**One correction to the first draft's claim that "serde gets that validation for free."** It does not. serde gives **structural deserialization**: field presence, types, and — with `#[serde(tag = ...)]` — tagged-enum dispatch, which covers the 9 discriminated unions naturally. It does **not** give zod's `.default()`, `.refine()`/`.superRefine()`, `.transform()`, `.coerce`, `.min()`/`.max()`, or zod's unknown-key behaviour. Notably, **serde silently ignores unknown fields unless `#[serde(deny_unknown_fields)]` is set**, whereas zod's `.strict()` and `.passthrough()` are chosen per schema — so the accept/reject boundary must be re-decided per struct rather than inherited. Everything zod does beyond structure becomes hand-written validation code in Rust, and it is exactly the part where the two implementations will drift silently.

The *ongoing* cost is what matters, and it is not mechanical:

> **The relay and the web client are TypeScript and stay TypeScript. A Rust engine means two definitions of the wire protocol, in two languages, that must not drift — for the life of the product.**

Three ways to hold that line, honestly assessed:

| approach | cost | verdict |
|---|---|---|
| **Hand-written serde + a cross-language conformance test** (shared JSON fixture corpus; both sides must parse and re-emit every fixture identically) | Low to build, **permanent per-change tax**: every schema change is two edits, two reviews, one fixture update | Simplest and most honest. Drift is caught, not prevented. |
| **Codegen from a neutral schema** (JSON Schema / protobuf / TypeSpec as source, generating both zod-equivalent TS and serde Rust) | High up-front: replaces zod as the source of truth, rewriting `@cadre/protocol`'s authoring model and losing zod's refinements (`z.ZodIssueCode` is used) | Prevents drift structurally. Correct if the protocol is stable. Expensive if it is still moving. |
| **Rust as source, generate TS** (`ts-rs`, `specta`) | Medium; inverts the dependency so TS-only contributors edit Rust to change the protocol | Attractive only if Rust becomes the centre of gravity, which it does not while the relay and web client are TS. |

**The deciding factor is protocol churn rate, and the repo cannot yet measure it honestly.** Verified: **48 commits touched `packages/protocol/src`, all of them between 2026-06-07 and 2026-06-26** — and **none in the six weeks since**. That is not a trailing-quarter rate; it is one intense burst inside a two-month-old repository (636 commits in June, 6 in August), and the gap reflects work moving to specs and the relay rather than the protocol stabilising. **Neither "churn is high" nor "churn has stopped" is defensible from this data.** §11's churn criterion is rewritten accordingly: it needs a real trailing window through Phase 6, not this one.

### 4.5 The easy ones

- `chokidar@^3.6.0` → **`notify`**. Only **2 sites**, both already lazy `await import("chokidar")`: `daemon/src/mirror-discovery.ts:127`, `daemon/src/projects/worktree-watcher.ts:48`. `notify` is mature and widely used. Low risk. One caveat: chokidar's debounce/stability semantics on Windows differ from `notify`'s raw events; the mirror-discovery logic already layers its own interval and re-entrancy guard (`mirror-discovery.ts:73`), so the impedance is small.
- `ws@^8.18.0` → **`tokio-tungstenite`**. The local transport is a thin JSON-frame protocol (`transport/src/server.ts`; 220 LOC of node-only transport code total). Mature, low risk. Note the first draft's "bonus — the tsup bug disappears" is **no longer a benefit**: that bug is fixed in TypeScript (§3.1).
- Node builtins, **engine `src` only** (`daemon` + `adapter` + `transport` + `protocol` + `crypto`, excluding `*.test.ts`): 11× `node:path`, 11× `node:fs/promises`, 7× `node:crypto`, 4× `node:os`, 3× `node:child_process`. All have direct `std`/`tokio` equivalents; `node:os` (home dir, platform detection for transcript locations) maps to `dirs`/`std::env`. Non-issue. *(The first draft's 31/27/24 figures were correct only when test files were included — 31× `node:path`, 28× `node:fs/promises`, 24× `node:os` across src+tests — which overstates the porting surface by roughly 3×.)*
- The `vcs` layer (`daemon/src/vcs/`, git + Perforce providers) shells out to `git`/`p4` via `run.ts`/`p4-run.ts`. `tokio::process::Command` — mechanically identical, and the existing `conformance.ts` provider suite is the spec for it.

### 4.6 The adapter — the second big finding, with the reasoning corrected

The original briefing claimed: "Adapter's child-process spawn + stream-json line parsing → trivial in Rust." **It is not that.** Only one of four live drivers spawns a process directly:

| driver | mechanism | Rust port |
|---|---|---|
| `codex-app-server/adapter.ts:115` | `spawn("codex", ["app-server"])`, JSON-RPC over stdio. **This is the default codex driver** (`daemon/src/registry.ts:4–7`: `{ claude: "claude", codex: "codex-app-server" }` — verified) | **Trivial.** `tokio::process` + line-delimited JSON. |
| `claude/adapter.ts:16` | `import("@anthropic-ai/claude-agent-sdk")` (`^0.3.168`) | **No Rust equivalent exists.** |
| `codex-sdk/adapter.ts:1` | `import { Codex } from "@openai/codex-sdk"` (`^0.137.0`). **Registered but not the default** for the codex vendor; 121 LOC total including its normalizer | **No Rust equivalent exists — but see option 4.** |
| `claude-tail/`, `codex-tail/`, `mirror/tail.ts` | JSONL transcript tailing | **Trivial.** |

The Claude path is not a CLI wrapper — it is the Agent SDK, used for its in-process hook: `claude/adapter.ts:53` passes a **`canUseTool` callback** into `query()`. That callback is CADRE's approval interception point, the mechanism behind Phase 3c approval routing and the multi-human approval model (DESIGN.md §7).

**Correction to the first draft's reasoning.** It described `canUseTool` as "a JavaScript function the SDK calls synchronously in-process." **That is wrong, and the error matters.** Read from source, the handler is **asynchronous** — it returns a `Promise<PermissionResult>` and stores the `resolve` in a `pending` map keyed by `toolUseID`, to be settled later by an out-of-band approval arriving from a human:

```ts
canUseTool: (toolName, input, o) =>
  new Promise<PermissionResult>((resolve) => {
    self.pending.set(o.toolUseID, resolve);
    self.events.push({ kind: "permission_request", data: { requestId: o.toolUseID, tool: toolName, input } });
  }),
```

An async request/response keyed by a correlation id is **exactly** the shape that bridges over IPC. So the SDK boundary is **not absolute** — a Node process holding the SDK can serve `canUseTool` for a Rust daemon over a pipe with no semantic loss. What a sidecar cannot avoid is the *packaging* consequence: **Node still ships.** That conclusion stands; the reason is packaging, not callback semantics.

The first draft also said "there is no fourth option." **Overstated — there are at least five, and two were missing.** Options, with the two new ones marked:

1. **Reimplement the Claude Code control protocol in Rust.** The SDK drives the `claude` binary over stdio with `--output-format stream-json --input-format stream-json` plus a control channel carrying tool-permission requests. Means owning an undocumented, actively-evolving vendor protocol. DESIGN.md §13 already lists "Codex app-server protocol stability" as an open risk; this doubles down for the more important vendor. *Estimate: 8–16 weeks initially plus permanent breakage-tracking maintenance (low confidence).*
2. **Keep a permanently-running Node adapter sidecar.** Rust engine, Node process for the Claude and Codex-SDK drivers, IPC between them. **Forfeits the central claim** — Node ships, a child process exists, supervision exists, and the idle Node RSS from §3 is still paid.
3. **Migrate the Claude driver to `codex-app-server`-style direct spawn** with a hand-rolled control channel — option 1 scoped to only what CADRE uses. More tractable than a full SDK reimplementation, still owning vendor protocol drift, and it discards the SDK's session-resume handling that the mirror/takeover flows depend on.
4. **(New) Consolidate `codex-sdk` onto `codex-app-server` and delete it.** `codex-app-server` is already the default codex driver and already a direct spawn; `codex-sdk` is 121 LOC of alternate driver. Retiring it removes **one of the two** no-Rust-equivalent SDKs outright and shrinks the problem to Claude alone. This is worth doing on its own merits — it removes a `^0.137.0` vendor dependency and a second normalizer from a codebase that does not use it by default — and it is a **TypeScript** change, not a Rust one. *Estimate: days (medium-high confidence), gated on confirming no shipped flow selects `codex-sdk` explicitly.*
5. **(New) A lazily-spawned SDK sidecar, alive only during affected sessions.** The Node SDK process is started on the first Claude spawn and torn down when the last Claude session ends. Because `canUseTool` is already async (above) and the SDK is already lazy-imported (§3), this is close to what the TS daemon does today, just across a process boundary. **It removes idle Node RSS entirely while preserving exact vendor compatibility** — the strongest available compromise: a Rust daemon that idles at Rust weight, with Node appearing only when a Claude session is live. Costs: Node still ships in the bundle (so "no Node" remains false), plus sidecar lifecycle, crash handling, and first-spawn latency. *Estimate: 3–5 weeks on top of option 2's IPC work (low-medium confidence).*

**None of the five is cheap, and options 1 and 3 are the only two under which "no Node" is true.** Options 4+5 together are the most defensible combination, and notably **option 4 is worth executing today with zero Rust in the product.** This remains the item most likely to turn "port the engine to Rust" into "ship Rust *and* Node."

---

## 5. What does not go away

Stated plainly, because the "no Node" framing overclaims:

- **The daemon is a separate, detached process either way** (§1.1). Spawn, supervise, probe, log, and the state-directory lock are required of a Rust daemon exactly as of a Node one. `resolveEngineCommand()` (`2026-08-06-bundled-daemon-design.md` §4.3) is the seam; a Rust engine changes what it returns, not that it exists.
- **The local WebSocket port is required either way.** `cadre up` and adopt-or-start both depend on it.
- **The `claude` and `codex` binaries are separate processes regardless.** The adapter spawns them (or the SDK does). Rust removes CADRE's own Node runtime; it does not remove the agent CLIs, their runtimes, or their memory. On a machine running two agent sessions, the agents dominate the footprint. The honest claim after §3 is **"CADRE's own idle overhead drops from ~130 MB to ~30 MB"** — not "from ~250 MB to ~30 MB," and certainly not "from 550 MB," because the 550 is mirror indexing and belongs to a TypeScript fix.
- **The relay stays Node.** Correct, and the boundary is right: Fastify + socket.io + Prisma + Postgres + Redis + `@aws-sdk/client-s3` + `@node-rs/argon2`, server-side, where a ~120 MB runtime floor per node is irrelevant next to Postgres. Porting the relay would be pure cost. **The port stops at the engine — confirmed.**
- **The webview is TypeScript.** React in a Tauri webview. The engine's browser half (§2) stays.
- **The 8,750-line engine test suite does not port itself**, nor does the CLI's 2,124 lines if the CLI is rewritten (§8).

---

## 6. The permanent taxes

Separating these out because the decision should turn on them. They are not one-time costs.

1. **Two protocol definitions.** §4.4. Every future wire change costs two implementations, two reviews, and a conformance-fixture update — plus, per §4.4's serde correction, hand-written re-implementation of every zod refinement, default, transform, and strictness choice. Sized by churn rate, which §4.4 shows the repo **cannot yet measure honestly**.
2. **Two crypto implementations.** §4.3. Both persist data both must read. Byte-compatibility must hold not just at port time but after **every future change** to either — new sealing modes, new epochs, new recovery mechanisms — and per §4.3.2 it needs format versioning, dual-read, backups, staged migration, and a security review that the first draft omitted entirely. The golden-vector suite becomes permanent CI infrastructure in two languages.
3. **Two skill sets, and a workflow that now cuts the other way.** The repo's development workflow is: **Claude does the implementation** — design, plans, code, git — and **Codex (`gpt-5.6-sol`) is used as an independent reviewer only**, given concrete artifacts and asked for a specific defect list. Two operational notes that apply to any Rust work here: Codex's sandbox on this machine frequently cannot read repository files (Windows error 1312), so review material must be **pasted into the prompt** rather than referenced by path; and it will confidently assert incorrect things, so its findings need verification before adoption (§13 is a worked example — 13 of 14 findings held, 1 did not). Async-Rust ownership in a callback-heavy event system — which `daemon/src/manager.ts` and `forwarder.ts` very much are — is where LLM-assisted implementation slows most *and* where review is hardest to do from pasted excerpts. Not a blocker; a throughput multiplier to apply to §9, and it is worse than the first draft assumed, because the first draft assumed Codex would be writing the code.

---

## 7. Is there an incremental path? — the most important structural finding

**Yes, a real one, and it materially changes the risk profile.** Three properties of the current codebase make it possible:

1. **The local daemon↔client seam is a documented JSON frame protocol over plain WebSocket** (`transport/src/server.ts`, `frame.ts` — `encodeFrame`/`decodeClientFrame`/`decodeDaemonFrame`). Not socket.io, not a Node-specific IPC. **Anything that speaks that protocol on port 7878 is a valid `cadred`.** A Rust daemon can be developed alongside the TS one and swapped in at that seam with zero client changes. §1.1's standalone-process requirement, having cost the port its topology argument, at least makes this seam permanent.
2. **The existing TS clients are the test harness.** `cadre` CLI, the Tauri GUI, and `@cadre/client`'s e2e tests all drive a daemon over that seam. Pointing them at a Rust daemon is a config change (`daemonUrl`).
3. **A differential harness is possible** — see the caveat immediately below, because the first draft called it "cheap" and it is not.

**Differential replay: possible, valuable, not cheap.** Because the protocol is JSON you can run TS `cadred` and Rust `cadred` side by side, replay the same command sequence into both, and diff the event streams. The existing test files already *are* command sequences. But a naive diff fails on the first frame, and every one of the following has to be handled before the harness reports a real signal rather than noise:

- **Timestamps** — every event carries one; they must be masked or normalised.
- **Generated ids** — session ids, request ids, `randomUUID()` — must be canonicalised to a stable ordering-based alias, not just stripped, or correlation is lost.
- **Random crypto material** — nonces, ephemeral keys, Shamir splits — is non-deterministic by design; needs injected deterministic RNG on both sides, which the Rust side must expose as a seam it would not otherwise need.
- **Permissible event reordering** — concurrent sessions and independent fan-out targets have no total order the protocol guarantees; the diff must compare per-stream partial orders, not one global sequence.
- **Races and reconnect timing** — turn-lock contention, approval arrival order, relay reconnect backoff: real behaviour, timing-dependent, and where the interesting bugs are.
- **Fake-vs-real adapters** — both daemons must drive equivalent fakes, so `adapter/src/testing/fake.ts` needs a Rust twin with matching behaviour, itself a correctness surface.

**Realistic sizing: 2–4 weeks for a harness that produces trustworthy diffs (*estimate, low-medium confidence*), not the "cheap" the first draft implied.** It is still the right investment — it is far stronger than transcribing 42 test files — but it is a project, not a script.

A defensible increment order, each step independently valuable:

| step | deliverable | value if you stop here |
|---|---|---|
| 1 | **`cadre-crypto` Rust crate + bidirectional golden-vector suite** (§4.3.1) | The vector suite hardens and documents the current on-disk format. Useful with **zero Rust in the product**. |
| 2 | **`cadre-protocol` Rust crate + cross-language conformance fixtures** | The fixture corpus is a protocol regression test the TS side lacks today. Also: this step *measures* the duplication tax (§6.1) instead of guessing at it. |
| 3 | **Rust `cadre` CLI** speaking the existing WS frame protocol | Ships a real user-visible win (§7.1) against an unchanged TS daemon. Proves steps 1–2 in production. |
| 4 | **Rust transport + `webrtc-rs` peer** — see the correction below | Removes the `node-datachannel` native addon and the sidecar dilemma. **Not independently shippable.** |
| 5 | **Rust `cadred` core** (manager, session, registry, archive, fs, projects, vcs) validated by differential replay | The main event. |
| 6 | **Adapter** — decide among the five §4.6 options | Only here does "no Node" become true or provably false. |

**Correction to step 4 — it is not independently shippable, as the first draft claimed.** The claim was that a Rust transport could be "swapped in at the daemon↔client WebSocket seam." It cannot: **the WebSocket server and the `node-datachannel` peer live *inside* the TS daemon**, not behind it. `packages/transport/src/server.ts` is what *implements* the seam, and `createNodePeer` is loaded by `packages/cli/src/daemon.ts:19–25` and handed to `startDaemon()` as a `PeerFactory` — an in-process function reference. Replacing only the transport therefore means introducing a **new** FFI or IPC boundary between the TS daemon core and a Rust transport, which is net-new work with no product value, and it would have to be thrown away at step 5. **Step 4 must be folded into step 5, or it is a detour.** The `webrtc-rs` win is real (§4.2) but it arrives with the daemon core, not before it.

**The honest caveat on step 5:** it is not itself incremental. `daemon/src/manager.ts` is the core and cannot be half-ported — session lifecycle, event fan-out, presence, turn-lock, approval routing, and role enforcement are one coupled state machine, covered by 42 test files. **Steps 1–3 are genuinely incremental; steps 4–5 are one big-bang inside a de-risked shell; step 6 may be unachievable at acceptable cost.**

### 7.1 The CLI — the smallest slice that forces the hard parts

*(Numbered §7.1 because it belongs to the incremental path. The first draft filed this as "§4.7" while placing it physically inside §7; all cross-references now point here.)*

`cadre` is 1,379 src / 2,124 test LOC of TypeScript. It is currently the *only* way to start the engine (`cadre up`), and Node's startup cost is paid on every `cadre ps`. Measured here (best of 8 runs, to strip shell noise): **`node -e 0` = 71 ms; `node packages/cli/dist/bin.js --help` = 174 ms.** So ~174 ms cold start, ~71 ms of which is bare Node init. *(The first draft's "~120 ms" was neither measured nor reproducible here.)*

A Rust `cadre` is attractive and comparatively small: it is a **thin protocol client** (DESIGN.md §4 — "every front-end … holds zero business logic"), so it needs `cadre-protocol` + `cadre-crypto` + `tokio-tungstenite` and roughly 1,500–2,500 Rust LOC (*estimate, medium confidence*). Startup drops to single-digit ms; the binary is a few MB; `cadre ps`/`cadre attach` become instant.

It is **not free**: it forces steps 1 and 2 (a Rust CLI that does relay commands needs ed25519 signing and the relay schemas), and per §8 it puts 2,124 lines of existing CLI tests in scope. That is precisely why it is the right *first* increment — **it is the smallest slice that forces you to build the two hardest shared pieces, with a shipped product at the end, so you learn the real duplication tax before betting the daemon on your guess about it.** A spike that is also a feature.

Caveat: `cadre up` also *hosts* the daemon in-process today (`cli/src/daemon.ts`). A Rust CLI cannot host the TS daemon, so during the transition `cadre up` stays Node — or becomes a launcher calling `resolveEngineCommand()`, which `2026-08-06-bundled-daemon-design.md` §4.3 already requires it to become. Slightly awkward, not blocking, and the bundled-daemon work removes the awkwardness independently.

---

## 8. What replaces the test suite

Not hand-waving this: **the test suite is the primary asset protecting engine behaviour, and a port without equivalent coverage is a regression machine.** Composition, measured 2026-08-06:

| package | test files | test LOC | in scope? |
|---|---|---|---|
| `cadred` | 42 | 4,862 | yes |
| `@cadre/adapter` | 21 | 1,198 | yes |
| `@cadre/protocol` | 17 | 1,119 | yes |
| `@cadre/transport` | 12 | 1,440 | node half only |
| `@cadre/crypto` | 1 | 131 | yes |
| **engine subtotal** | **93** | **8,750** | |
| `cadre` CLI | 15 | **2,124** | **yes if step 3 ships** — the first draft omitted this row while recommending the CLI rewrite as the first increment |
| **total exposed** | **108** | **10,874** | |

Of these, **14 are `.e2e.` or `.live.`**: 4 daemon mirror/takeover e2e, 3 adapter live tests driving the real `claude`/`codex` binaries, 4 client e2e (approval, multihuman, roles, turn), 1 CLI multi-machine e2e, 2 relay live. The rest are unit/integration tests over injected fakes — the codebase is built for this (`adapter/src/testing/fake.ts`, `daemon/src/testing/`, `ioFactory` injection at `relay-client.ts:26`, `deps` injection throughout).

Replacement strategy, by category:

- **`@cadre/protocol` (1,119 LOC, 17 files).** Mostly "does this shape parse / reject". **Do not port these; convert them into a shared JSON fixture corpus** (§4.4) and run both languages against it. Strictly better than today: cross-language conformance rather than single-language assertion. Highest leverage in the table. Caveat from §4.4: fixtures capture structure and the accept/reject boundary, so every zod refinement needs a fixture *pair* (accepting and rejecting input) or the Rust side's looser default behaviour goes undetected.
- **`@cadre/crypto` (131 LOC).** Becomes the golden-vector suite (§4.3.1), run in both lanes. Also strictly better than today.
- **`@cadre/transport` (1,440 LOC).** The 913-LOC browser half keeps its TS tests unchanged. Only the 220-LOC node half needs Rust tests. The relay-link tests use an injected `ioFactory` and a real `socket.io` server in dev deps — a Rust equivalent needs a test relay, whose shape the socket.io-vs-raw-WS decision (§4.1) determines.
- **`cadred` (4,862 LOC, 42 files).** The hard one, and where the differential harness (§7) earns its keep. **Derivation for what the harness can reach, replacing the first draft's undefended "60–70%":** of the 42 daemon test files, **22 (2,968 LOC, 61% of daemon test LOC) reference `SessionManager`** — i.e. they are command-sequence-in / event-stream-out over the protocol seam and are therefore *in scope* for replay. The other **20 files (1,894 LOC, 39%)** test units strictly below the seam — `archive/{archiver,client,fork,key-store,paths}`, `fs/fs-manager`, `projects/*` (5 files), `vcs/*` (5 files), `registry`, `session`, `deps` — and are **invisible to a replay harness** at any level of harness quality. So **61% is the ceiling on replay-reachable test LOC, not a coverage estimate**: within those 22 files, replay reproduces observable event streams but not internal assertions or injected-failure paths, so realised coverage is lower. **Plan on hand-writing Rust tests for the 39% plus a substantial share of the 61% — 2,000–3,000 Rust test LOC** (*estimate, medium-low confidence, now with a stated basis*).
- **`@cadre/adapter` (1,198 LOC).** The 3 `.live.` tests are the real spec for vendor behaviour and are **not portable** — they assert against the actual SDKs. Under §4.6 options 1 or 3 they must be *rewritten as protocol-level tests against the real `claude`/`codex` binaries*: new work with no TS precedent, not a port. Under options 2, 4 or 5 they largely survive, because Node still drives the SDKs.
- **`cadre` CLI (2,124 LOC, 15 files).** In scope from step 3 onward. Mostly argument parsing, config-file handling, and protocol round-trips against a fake daemon — mechanical to re-express in Rust, but 2,124 lines of it, and the first draft's effort numbers did not include it.

**Net: roughly 4,000–6,000 Rust test LOC plus the differential harness (2–4 weeks, §7) plus the fixture and vector corpora, to reach *comparable* confidence** — with the adapter's live coverage the piece that cannot be recovered cheaply. Do not expect a 1:1 ratio in either direction: the harness saves a lot, the adapter and the CLI cost it back.

---

## 9. Effort estimate — labelled estimate, totals reproduce their components

**Assumptions:** the existing TS implementation is available as a reference throughout (this is a *translation with an oracle*, not greenfield design, and that is worth a large discount); the differential harness (§7) is built early; **Claude implements and Codex reviews** (§6.3), so implementation and review throughput are coupled rather than the review being the sole bottleneck; "month" below means one engineer-month at 20 working days.

| slice | estimate | in months | confidence |
|---|---|---|---|
| `cadre-crypto` crate + bidirectional golden vectors | 3–6 days | 0.15–0.3 | **Medium-high** (small, bounded, testable) — *except* Shamir share interchange: 1 day if a compatible crate exists, 1–2 weeks if the format must be hand-implemented |
| §4.3.2 format versioning + dual-read + staged migration plumbing | 1–2 weeks | 0.25–0.5 | Medium — **omitted entirely from the first draft** |
| `cadre-protocol` serde crate + conformance fixtures | 1.5–3 weeks | 0.4–0.75 | Medium |
| Rust `cadre` CLI (read/attach commands) | 2–3 weeks | 0.5–0.75 | Medium |
| Port the CLI's 2,124 test LOC | 1–2 weeks | 0.25–0.5 | Medium — **omitted from the first draft** (§8) |
| Transport node half: WS server, frame codec, `webrtc-rs` peer | 2–4 weeks | 0.5–1.0 | **Medium** (webrtc-rs validated in-repo, but §4.2 downgrades it from "low"; and per §7 this cannot ship separately from the core) |
| Relay link: `rust-socketio` route | 2–4 weeks | 0.5–1.0 | **Low** — gated on the §4.1 spike |
| Relay link: raw-WS relay ingress instead | 2–4 weeks relay-side + 1 week daemon-side | 0.6–1.25 | Medium |
| `cadred` core (manager, session, registry, forwarder, archive, fs, projects, vcs) | **6–12 weeks** | 1.5–3.0 | **Low-medium** — the async-ownership refactor of a callback-heavy state machine is the least predictable item |
| Differential harness (with the §7 determinism work) | 2–4 weeks | 0.5–1.0 | Low-medium |
| Rust unit tests to parity (§8: 4,000–6,000 LOC) | 3–6 weeks | 0.75–1.5 | Low-medium |
| Adapter, **option 2** (permanent Node sidecar) | 2–3 weeks | 0.5–0.75 | Medium |
| Adapter, **option 4** (retire `codex-sdk`) | days | ~0.05 | **Medium-high** — TypeScript, do it anyway |
| Adapter, **option 5** (lazily-spawned SDK sidecar), on top of option 2 | +3–5 weeks | +0.75–1.25 | Low-medium |
| Adapter, **option 1/3** (own the vendor control protocol) | **8–16 weeks + permanent maintenance** | 2.0–4.0 | **Low** |

**Totals, shown as sums so they can be checked.** The first draft's totals did not reproduce its own components (it stated 4–7 months against components summing to ≈4.6–8.8, and 8–14 against ≈6–12, with no contingency named). Corrected:

| route | components summed | with a stated **+25% integration contingency** |
|---|---|---|
| **Rust daemon + permanent Node adapter sidecar** (crypto 0.4–0.8, protocol 0.4–0.75, transport 0.5–1.0, relay link 0.5–1.0, core 1.5–3.0, harness 0.5–1.0, tests 0.75–1.5, adapter opt 2 0.5–0.75) | **5.1–9.8 months** | **6–12 months** |
| …the same, **including** the Rust CLI increment and its test port (+0.75–1.25) | **5.8–11.1 months** | **7–14 months** |
| **"True no-Node"** (swap adapter option 2 → option 1/3: −0.5–0.75, +2.0–4.0) | **6.6–13.1 months** | **8–16 months**, plus an ongoing tax tracking vendor protocol changes for two vendors |
| **Steps 1–3 only** (crypto + versioning + protocol + Rust CLI + CLI tests) | **1.55–2.8 months** | **~2–3.5 months** |

The contingency is **stated rather than hidden** because it is not estimation noise: it covers integration between slices, the async-ownership discoveries in the core, and the review round-trips that §6.3 makes slower than the first draft assumed. Apply it or discard it deliberately, but do not let a total silently exceed its parts.

**Overall confidence: LOW-MEDIUM.** The two widest uncertainties remain the `cadred` core async refactor and the adapter. Both are structural, not estimation noise — no amount of planning narrows them without writing code.

---

## 10. Cheaper alternatives — the real comparison

The decision is not binary. Ranked by benefit per unit cost, and **substantially re-ranked by §3.4**.

| option | cost | what it buys | what it does **not** buy |
|---|---|---|---|
| **A. Fix the `ws`/tsup bundling bug** | **DONE** (§3.1) | A working `cadre up` from built output; bundle 234 KB → 105 KB; and it unblocked the measurement that re-diagnosed this entire decision | Nothing else. It was a **bug**, not an option. |
| **D. Fix eager mirror indexing** (`cli.ts:245` hardcodes `mirror: true`; discovery walks ~1,245 files / 4.5 GB at boot) — designed in `2026-08-06-mirror-indexing-footprint-design.md` | **days** (*estimate*; see that spec for the real number) | **~425–460 MB of RSS, measured** (§3.4). Takes the daemon from ~550 MB to ~130 MB. **This is the single highest-value item in the document** and it is TypeScript. | Cannot touch the ~127 MB Node floor (§3.3). |
| **B. Node SEA / `bun build --compile`** | 2–4 days | One self-contained executable, no separate Node install, no `node_modules` at runtime. Addresses "shipped app size" and "the user has no Node" | **Zero RSS improvement** — the runtime is inside the binary, not gone. **And it is not a single file:** `node-datachannel` is a **native addon** (`node_datachannel.node`, verified §3.2). SEA can embed assets but `dlopen` needs a real filesystem path, so the addon must be extracted to disk or shipped beside the binary; **Bun's Node-API support is incomplete** and would need verifying against this specific addon before being relied on. `2026-08-06-bundled-daemon-design.md` §4.4 already plans to ship it as an adjacent resource — which is the right answer, but it means "single self-contained binary" is an overstatement. |
| **C. Tauri sidecar / bundled daemon** | 2–4 days for the spawn path; the **full** scope is `2026-08-06-bundled-daemon-design.md` (detached spawn, adopt-or-start, state-dir lock, file logging, local-socket auth, GUI surface) and is materially more than 2–4 days | The app starts and adopts its own daemon; the user never runs `cadre up`. Removes the biggest *UX* complaint | No weight reduction; the process and the port remain — and per §1.1 they remain under Rust too. |
| **E. Rust `cadre` CLI only** (§7.1) | ~2–3.5 months incl. crypto + protocol crates (§9) | Cold start 174 ms → single-digit ms, small binary, **and** builds the two hardest shared pieces with real test coverage — the information the full decision needs | Daemon footprint unchanged |
| **F. "Port only the hot path"** | — | **Nothing. Reject.** There is no hot path: `cadred` relays JSON events at agent-token and human-typing rates and nothing in it is compute-bound. The motivation is *footprint*, and §3.4 shows footprint is dominated by an **algorithm** (eager indexing) and a **runtime floor**, neither of which a partial port removes. Stated explicitly because it is the intuitive middle ground and it is empty. | |
| **G. Full Rust standalone daemon** | 6–16 months (§9) | **~130 MB → 15–40 MB idle** (≈100 MB, §3.4); no shipped Node runtime; one static binary; `node-datachannel` gone; in-process `webrtc-rs` | Does **not** remove the daemon process, the local port, or the supervision layer (§1.1). Does not remove the `claude`/`codex` processes. Does not remove TS crypto/protocol/transport while a web target exists. Does not, by itself, fix the ~425 MB — option D does that, in TypeScript, first. |

**The re-ranking is the point.** The first draft's headline was "A+B+C together cost under a week." That was **the optimistic bound presented as the estimate**: the components sum to **5–9 engineer-days** (A ~1 + B 2–4 + C 2–4), and A is now done, leaving **4–8 days** — and C's full specified scope is larger than the 2–4 days credited here. More importantly, the ordering has changed: **D was previously written off as "RSS tuning… cannot touch the runtime floor, realistically ~250 → ~170–200 MB, low confidence." It is now the measured 425–460 MB win, and it is days of TypeScript.** A+B+C+D address shipped size, the daemon-startup UX, *and* the large majority of the footprint, for **days to a couple of weeks** against G's 6–16 months.

---

## 11. Go/no-go criteria — concrete and checkable

**GO on the full engine port only if all of these hold:**

1. **The port is evaluated as a standalone daemon**, not an in-process engine (§1.1), and the decision-maker has accepted that the process, the supervision layer, and the local port survive it — i.e. that the win is **~100 MB of RSS and a Node-free bundle**, and nothing topological.
2. Option **D has shipped and been measured** (§10). The remaining gap between measured Node `cadred` and a target number must be a gap someone is willing to spend §9's months on. Concretely: **a written target footprint figure that A+B+C+D provably cannot reach** — measured after D, not estimated before it.
3. §4.1 is resolved with a green E2E: either a `rust-socketio` spike that connects to the real relay, authenticates via handshake payload, receives server acks, and **survives a relay restart with room membership intact**; or a committed decision to add a raw-WS ingress to the relay with the rooms/Redis-fan-out work scoped.
4. The §4.3.1 golden-vector suite passes **bidirectionally**, including **Shamir share-set interchange** against already-persisted share formats — **and** the §4.3.2 operational plan (format versioning, dual-read, backups, resumable migration, tested rollback, security review) is written and accepted.
5. A decision is made and accepted on §4.6 — either "a Node adapter sidecar ships forever" (and the "no Node" claim is retracted; note **option 5's lazily-spawned sidecar makes this far more palatable than option 2**, because idle Node RSS disappears) or "we own the Claude control protocol and its drift" (and 8–16 weeks plus permanent maintenance is budgeted).
6. Review capacity exists for ~10,000–13,000 Rust LOC plus ~4,000–6,000 Rust test LOC over 6+ months, with async-Rust competence **on the implementation side as well as the review side** (§6.3), and with the Codex-review constraints (pasted excerpts, verified findings) accounted for.
7. Protocol churn is tolerable on a **defensible measurement**. §4.4 shows the current data cannot support this either way: 48 protocol commits inside one 20-day burst and none in six weeks, in a two-month-old repo. **This criterion needs a real trailing window measured through Phase 6 before it can be evaluated at all.**

**NO-GO if any of these hold:**

1. **The measured footprint gap is ~100 MB and option D is unshipped or unmeasured.** §3.4: the 425–460 MB everyone was reacting to is eager mirror indexing, is language-independent, and is a TypeScript fix. Spending 6–16 months to recover a further ~100 MB *before* spending days to recover 425 is indefensible.
2. **The web/PWA target is firm** (DESIGN.md:372, multi-relay-workspaces D5 — it currently *is*). Then the TS crypto, protocol, and browser transport are permanent — modulo the WASM option in §2, which is unevaluated and does not help the browser transport regardless — and the port captures roughly half the win at full cost.
3. **The daemon must survive the app closing** (§1.1 — it must). Then Rust's architectural advantage over Go, and over simply staying on Node, is runtime weight alone. Anyone still arguing the port on topology grounds is arguing the withdrawn premise.
4. **The actual pain is install size or "must run a daemon", not RSS.** Options B and C fix those for ~1% of the cost.
5. **No acceptable §4.6 answer.** If the answer is "Node sidecar," the proposal has lost its thesis and should be compared against B+C+D on equal terms.

---

## 12. Recommendation

*Opinion, clearly separated from the evidence in §§2–5, §7 and §8, and from the estimates in §9.*

**No-go on the full engine port now — and the case for no-go is stronger than in the first draft, not weaker. Go on a specific, bounded subset that keeps the option open and ships value either way.**

The first draft went out of its way not to undersell the architectural argument: an engine that links into the Tauri binary is genuinely better than a supervised child process. **That argument is now withdrawn, by the product, not by this analysis.** §1.1 requires a detached daemon that outlives the app; an in-process engine cannot provide one. What is left is a standalone Rust daemon whose advantage over the current standalone Node daemon is a smaller runtime and a Node-free bundle. That is a real engineering good. It is not the proposition that made the port interesting.

Four findings dominate:

1. **The footprint was misattributed, and this is the decisive correction.** ~425–460 MB of the daemon's ~550 MB is eager mirror indexing (§3.4, measured by toggling one flag) over the recently-active slice of ~1,245 transcript files / 4.5 GB — the 24 h freshness window, not the whole corpus. It is *O(recent corpus)* work, so **a Rust implementation of the same algorithm would allocate comparably — language is not the lever.** The Node-vs-Rust comparison, done honestly, is **~130 MB against 15–40 MB: about 100 MB**, available only after the TypeScript fix that recovers the other 425.
2. **The port does not delete 7,511 LOC of TypeScript. It deletes ~5,000 and duplicates ~2,500** (§2), because the webview is React and the web build is already a shipped target. WASM could in principle collapse the crypto and protocol halves of that (an option the first draft wrongly ruled out) but not the browser transport, and not without a WASM pipeline in the web build.
3. **The adapter is not a process spawner; it is two Node SDKs with an async approval callback** (§4.6). The callback being *async* — which the first draft got wrong — means it **can** be bridged over IPC, which is what makes option 5's lazily-spawned sidecar the strongest compromise available. But every route through the adapter is either "Node still ships in the bundle" or "own an undocumented vendor protocol."
4. **The cheap options got cheaper and the expensive option got dearer.** A is done. D is a days-long TypeScript change worth 425 MB. Meanwhile §9's totals, corrected to reproduce their components and carry a stated contingency, moved from "4–7 months" to **6–12 months** for the sidecar route and **8–16** for true no-Node.

Concretely, in order:

1. **Ship option D** — fix eager mirror indexing per `2026-08-06-mirror-indexing-footprint-design.md`, then re-measure private working set with zero sessions. Days. **This is the number the whole decision turns on, and it is now the only one still open.**
2. **Retire `codex-sdk`** (§4.6 option 4). Days, TypeScript, removes one of the two no-Rust-equivalent vendor SDKs and a `^0.137.0` dependency from a driver that is not even the default. Worth doing on its own merits.
3. **Do B+C** — the bundled daemon and a compiled engine artifact per `2026-08-06-bundled-daemon-design.md`, whose §4.3 `resolveEngineCommand()` seam is precisely what makes a Rust engine cheap to adopt later. Note B's native-addon caveat (§10).
4. **Build the crypto golden-vector suite** (§4.3.1) — days, and **valuable with zero Rust in the product**: it documents and regression-tests the on-disk archive format that key rotation just started mutating. Do this whether or not the port ever happens. If it is built, write §4.3.2's versioning plan alongside it; that plan is worth having for TypeScript-only changes too.
5. **Then, if step 1's number still hurts: do increment E** — the Rust `cadre` CLI with the `cadre-crypto` and `cadre-protocol` crates (§7.1, §7). ~2–3.5 months, ships a genuinely faster CLI (174 ms → single-digit ms, measured), and **replaces every guess in §6 with a measured duplication tax** before the daemon is committed.
6. **Revisit the `cadred` port after Phase 6**, gated on all seven GO criteria — with the §4.1 spike, the §4.6 decision, and a real protocol-churn measurement as hard prerequisites rather than discoveries made mid-port. Note that step 4 of §7's increment order must be folded into step 5; it is not independently shippable.

The thing I would most want to avoid is starting at §7 step 5 and discovering §4.6 in month three. The thing I would *now* most want to avoid is spending a single week of Rust before option D has been shipped and measured — because until then, the number motivating the port belongs to a different problem.

---

## 13. Revision log

**2026-08-06, same-day revision.** The first draft is superseded. Its **recommendation (no-go on the full port) is unchanged and is now better supported**; its *reasoning* was argued from a premise the product cannot adopt and from a cost it misattributed.

**Structural changes:** the question was reframed from an in-process Tauri engine to a standalone Rust daemon (§1.1, and the note under the title); §1's Rust-over-Go argument was rewritten to concede that the topology advantage is gone (§1.2); the CLI section, previously mis-numbered "§4.7" while sitting physically inside §7, is now **§7.1** and every cross-reference was repaired; the preface's evidence/opinion split was corrected (it claimed §§1–7 were measured evidence when they contain major estimates, and it omitted §12 from the opinion list).

**Substantive corrections:** §3 was rewritten around new measurements after the `ws`/tsup bug was fixed — the ~550 MB figure is real but ~425–460 MB of it is eager mirror indexing, not Node and not the module graph, so the headline comparison became ~130 MB vs 15–40 MB rather than ~250 MB vs ~30 MB (§3.4, §10 D/G, §12); the false "RSS includes reserved-not-resident pages" claim and the invalid `RSS − heapUsed − external` partition were removed and the floor re-derived from the module-graph measurement (§3.3); §4.4's parse-site count was corrected from a mis-added and stale 14 to a verified **18**, and "serde gets validation free" was corrected to structural-deserialization-only (§4.4); §4.5's node-builtin counts were corrected to exclude test files (31→11 for `node:path`, etc.); §4.6's `canUseTool` was corrected from "synchronous in-process callback" to an **async Promise-returning handler**, which is bridgeable over IPC, and two omitted options were added (retire `codex-sdk`; lazily-spawned SDK sidecar); §2 records `wasm32-unknown-unknown` as an omitted architectural option rather than asserting "a browser has no Rust crate"; §4.2's WebRTC risk was downgraded from "low" to "medium" because one Chromium round trip is feasibility, not production parity; §4.3 gained §4.3.2 (format versioning, dual-read, backups, staged migration, failure atomicity, security review); §7 step 4 was corrected — it is **not** independently shippable, because the WS server and the `node-datachannel` peer live inside the TS daemon; §7's differential replay was re-sized from "cheap" to 2–4 weeks with the determinism problems enumerated; §8 added the CLI's **2,124 test LOC** and replaced the undefended "60–70%" with a derivation (22 of 42 daemon test files, 61% of daemon test LOC, reference `SessionManager` and are replay-reachable — a ceiling, not a coverage figure); §9's totals were corrected to reproduce their components with a **stated** contingency; §10's A+B+C "under a week" was corrected to 5–9 engineer-days, B gained the native-addon/SEA/Bun caveat, and D was rewritten from "RSS tuning" into the measured 425 MB win; §6.3 was updated to the current workflow (Claude implements, Codex reviews).

**Review provenance.** The corrections above incorporate an independent review by Codex (`gpt-5.6-sol`) of the first draft, run read-only with the relevant excerpts pasted into the prompt because its sandbox cannot reliably read this repository (Windows error 1312). Fourteen findings were triaged; **thirteen were confirmed and are reflected above**.

**The one finding rejected**, recorded so it is not re-litigated: the review objected that §1's "a Go engine is still a separate process" was too absolute, since Go's `c-archive`/`c-shared` build modes permit linking Go into another binary. **Technically correct and not acted on.** Two independent garbage collectors in one address space is genuinely unattractive, and §1.1 makes the point moot — the daemon must be a standalone process regardless of language. It is noted inline at the end of §1.2 rather than changing any conclusion.



