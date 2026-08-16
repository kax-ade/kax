# Runtime, Transport and Distribution — Decisions

**Date:** 2026-08-08
**Status:** decisions taken in discussion, with the measurements behind them. Not an implementation plan; §7 lists the work that follows.
**Components:** `cadred`, `transport`, `protocol`, `adapter`, `desktop`, `security`

**Why this exists.** Four architecture questions were settled in one session — how filesystem access is authorized across machines, what the daemon speaks, whether to port it to Rust, and what any of it costs to ship. The answers rest on numbers measured on one machine on one day; recording them stops the next person re-deriving them from instinct, and stops *us* repeating three claims that turned out to be wrong (§6).

---

## 1. Decisions

| # | Decision |
|---|---|
| D1 | **All filesystem access goes through the daemon**, including the local machine. The Tauri `plugin-fs` path is removed once the protocol carries the operations. |
| D2 | **Remote filesystem access is authorized by root + existing share role.** Grants are per checkout / worktree / session cwd, deny by default, enforced daemon-side. No second ACL. |
| D3 | **The wire stays WebSocket + JSON + zod for control frames, with binary frames for bulk payloads.** No gRPC. No protobuf. |
| D4 | **The Rust daemon port is deferred, not rejected.** Feasibility is proven (§5); the case is stronger than the earlier evaluation concluded, and the sequencing still says not yet. — **Overtaken 2026-08-17:** the sequencing changed and the port started. `crates/` exists, is tested in CI, and is not yet packaged. §5's feasibility argument held; only the "not yet" expired. See DESIGN.md §4.1. |

---

## 2. Filesystem: transport and authorization

### 2.1 Measured — localhost WebSocket, 2000 small files + one 10 MiB file

| operation | time | per request |
|---|---|---|
| `stat` ×2000, in-process | 85.3 ms | 43 µs |
| `stat` ×2000, over WS, sequential | 234.2 ms | 117 µs |
| `stat` ×2000, over WS, **pipelined** | **53.0 ms** | 26 µs |
| bare WS round trip ×2000 (no fs) | 52.9 ms | 26 µs |

| 10 MiB read | time |
|---|---|
| direct `readFile` | 4.9 ms |
| over WS, base64-in-JSON | 28.8 ms |
| over WS, **raw binary frame** | **11.1 ms** |

**Pipelined-over-socket (53 ms) beats sequential in-process (85 ms)** — the daemon parallelizes across libuv's threadpool while `await` in a loop does not. Routing through the daemon can be *faster* than a local fast path, provided requests are not serialized.

### 2.2 Why D1

The local fast path buys ~74 µs per `stat` and ~6 ms per 10 MiB. Against that:

- **Shareability forces the policy point into the daemon anyway.** The moment someone else drives my machine, the same path must give different answers to different requesters. A Tauri-side implementation has no requester identity and cannot express that.
- **One tree shows both.** The Explorer is multi-root; divergent error codes, case sensitivity and watch support would be visible *within a single view*.
- **We already had the drift**: `PathPicker` browsed over the protocol while the Explorer browsed over Tauri.
- **It lets the Tauri capability shrink** from `$HOME/**`, so a compromised webview cannot read the home directory directly.

Conditions that make D1 affordable, all mandatory:

1. **Binary frames for content** — never base64-in-JSON.
2. **`fs.listDir` returns stat data per entry.** `DirEntry` is `{name, path, isDir}` today; VS Code's explorer wants size and mtime, so a naive port does one `readDir` plus N `stat` round trips. That N+1 is how 26 µs becomes a complaint.
3. **Pipeline, never loop** — 53 ms versus 234 ms for identical work.

### 2.3 Why D2

Grants are roots, not paths. The `isUnderRoot` check already exists in `sandbox.ts`; client-side it stays for fast feedback but is **advisory**, and the daemon's copy is the real one. Read/write splits follow the workspace and share roles that already exist — a separate filesystem ACL is a second permission system to keep coherent with the first, and per-request approval would mean a prompt per directory expansion.

**Caveat, unmeasured:** everything above is localhost. A remote host over relay or P2P is tens of milliseconds per round trip — three orders of magnitude worse — which argues the same way, harder: batch, put stat in the listing, use binary frames, and consider range reads plus a content-hash cache.

---

## 3. Wire protocol (D3)

Today: `packages/transport/src/server.ts` is a `ws` server; `frame.ts`'s `encodeFrame` is `JSON.stringify`; inbound frames are validated by zod. The same frames travel over three transports — direct WebSocket, socket.io via the relay, and WebRTC data channels.

**gRPC does not fit**, for reasons specific to this system rather than general:

1. Our core pattern is **bidirectional streaming**. gRPC-web supports neither client-streaming nor bidi; we would end up back on WebSockets for the event direction and run two protocols.
2. **The relay forwards opaque, end-to-end-encrypted frames.** Typed methods buy nothing when the body is ciphertext, and we would lose the ability to forward the same frame over a data channel.
3. **WebRTC data channels are not HTTP/2.** The frame abstraction rides them today; gRPC would need a custom transport — rebuilding what we have.
4. **No polyglot requirement.** Codegen across languages is gRPC's biggest win, and every component is TypeScript.

**protobuf does not fit either**, and its wire win lands where we do not need it: control frames cost 26 µs against a 43 µs `stat`, and for bulk the bytes are already opaque — a raw binary frame is optimal and protobuf adds nothing. Against that we would lose zod's *semantic* validation (proto3 has no required fields, so validation returns by another route), add a codegen toolchain for a single-language stack, and change a **persistence** format, since transcript archives are stored and epoch-fenced.

**What gRPC would have given us, to build directly instead:** binary frames for bulk, backpressure via `bufferedAmount`, explicit cancellation on the existing `requestId`, and a structured error taxonomy — P2 built a full errno→`FileSystemProviderError` mapping that currently has nowhere structured to travel.

### 3.1 Built (2026-08-08)

Three of those four now exist, additively; nothing about an existing message changed. §8 is the discipline that keeps it that way.

**Version gate.** `client.hello` gained an optional `protocolVersion`; the daemon refuses an incompatible one at the *handshake*, on the direct WebSocket (`daemon.protocol.mismatch`, then close code **4426**) and over the relay (the same event, targeted at the sender, plus a standing refusal to dispatch from them — a relay uplink has no per-client socket to close). The rule, in `protocolCompatibility`: **while 0.x, a differing minor is incompatible; only patch may differ**, then same-major from 1.0.0. A hello with **no** version is accepted, because every client shipped so far omits it; `TransportServerOptions.requireProtocolVersion` is the off-by-default lever for the release that stops grandfathering. `probe.ts` deliberately sends no version — a gated probe against an incompatible daemon would be closed before `daemon.info` answered, turning the one case it exists to diagnose into "not a CADRE daemon" — and its `skew` now carries `compatible`.

**Binary frames.** Layout v1, one WebSocket binary message:

```text
 byte:  0    1    2    3   4        7   8            8+H-1   8+H          N-1
       +----+----+----+----+---------+---+--------------+---+---------------+
       | 'C'| 'D'| 'R'| '1'|  headerLen  |  header JSON     |    payload    |
       | 43 | 44 | 52 | 31 |  uint32 BE  |  UTF-8, H bytes  |  opaque bytes |
       +----+----+----+----+---------+---+--------------+---+---------------+
```

`CDR1` versions the *framing*, not the protocol. `headerLen` is big-endian, capped at 64 KiB. The header is `BinaryFrameHeader` (`type`, `requestId`, optional `machineId`/`sessionId`/`seq`/`final`/`contentType`/`error`) — `requestId` is the correlation with the text command that asked. The payload's length is implied by the message; a second length field would only be something to disagree with.

**Which transports carry it, measured not assumed:**

| path | carriage | cost |
|---|---|---|
| direct WebSocket | **raw binary message** | 12.8 ms / 10 MiB (below) |
| relay socket.io | `binary.frame` text envelope, base64 payload, inside the existing sealed `RelayFrame` | base64 + seal |
| WebRTC data channel | the same envelope | same, and **capped**: SCTP refuses a message over 256 KiB exactly, so a larger payload is split into `transport.chunk` frames via `seq`/`final` (§7.11) |

The two relay paths cannot take raw bytes without touching packages this change was scoped out of: `RelayFrame.ciphertext` is `z.string()` and the relay re-validates every frame it forwards (`packages/relay/src/live.ts`), and `@cadre/crypto`'s `secretboxSeal` seals a UTF-8 string. Both carry the payload byte-exactly; only the saving is lost.

**Cancellation.** `request.cancel` / `request.cancelled` on the existing `requestId`, with a daemon-side `RequestRegistry` holding an `AbortSignal` per in-flight request. Always acknowledged — `outcome: "unknown"` when the work had already finished — so no caller waits on a cancel that raced its own result. A closed connection cancels everything it was waiting for. `readdir` takes no signal, so its reply is *suppressed* rather than its work stopped; that is the half the caller needs, and anything with a signal-aware syscall reads `handle.signal`.

The fourth item, the structured error taxonomy, is not built: `BinaryFrameHeader.error` is where it will travel.

### 3.2 Re-measured, 10 MiB, this machine, node v26.2.0

Medians of 12 rounds after 3 warmups, against the shipped code rather than a spike:

| operation | §2.1 | re-measured |
|---|---|---|
| direct `readFile` | 4.9 ms | **3.0 ms** |
| over WS, base64-in-JSON | 28.8 ms | **31.7 ms** |
| over WS, raw binary frame | 11.1 ms | **12.8 ms** |
| speedup | 2.6× | **2.47×** |

§2.1 is confirmed. Two numbers it did not have:

- **Encode/decode alone**, no socket: binary frame **1.0 ms**, base64 envelope **12.1 ms**. The 2.5× is almost entirely base64, not the socket.
- **The relay envelope costs 883 ms** for the same 10 MiB — `secretboxSeal` 713 ms and `secretboxOpen` 108 ms of it, because tweetnacl is pure JS. That is 28× the local base64-in-JSON path and 69× the direct binary path. **Bulk filesystem traffic over the relay is not a slower version of the local path; it is a different order of magnitude**, and D1's "mandatory condition 1: binary frames for content" buys nothing remotely until either the seal is native or bytes bypass it. Chunking is required there regardless, by the SCTP cap.

---

## 4. Distribution

| | **Tauri + Node** (today) | **Tauri + Rust** | **Electron** |
|---|---|---|---|
| UI runtime | 0 — OS WebView2 | 0 — OS WebView2 | ~180 MB Chromium + Node ᴱ |
| Daemon runtime | **94.4 MB** `node.exe` ᴹ | ~10–25 MB ᴱ | free — `ELECTRON_RUN_AS_NODE` |
| Our web assets | **14.6 MB** ᴹ | 14.6 MB | 14.6 MB |
| Host binary | ~5–8 MB ᴱ | ~5–8 MB ᴱ | ~2 MB |
| **Installed** | ~115 MB | **~30–48 MB** | ~195 MB |
| **Compressed** | ~50 MB | **~12–18 MB** | ~70 MB |

ᴹ measured here · ᴱ estimated

Supporting measurements: `node.exe` 94.4 MB → **34.9 MB gzip -9**; our daemon bundle is **464 KB**; the Rust spike's binary was **537 KB stripped** (`tokio` + `serde_json`, 334 lines) — a floor, since a real daemon adds a WS server, crypto and `webrtc-rs`, which dominates the upper end.

**Two conclusions worth keeping:**

- **Tauri's advantage over Electron is ~1.7×, not 10×**, because we ship Node anyway while Electron would supply it via `ELECTRON_RUN_AS_NODE`. The Rust port's real value is that it **restores the advantage `node.exe` erodes**, taking the gap to 4–6×.
- **After Node, our own JavaScript is the largest thing we ship** — 14.6 MB, of which **9.65 MB is the VS Code workbench graph**. Shrinking the install eventually points at our bundle, not the runtime.

`claude.exe` (271.8 MB) appears in no column: Claude Code is user-installed, which it must be, since CADRE exists to control it. See §6.3.

~~**Never measured:** a packaged Tauri installer. Every number above is a component, not an artifact.~~
**Measured 2026-08-14 — see §7.2.** An installer exists: **11.02 MiB** compressed, **33.62 MiB**
installed, on Windows. Both of this table's stated conclusions, and one of §5's reasons for deferring
the Rust port, come out differently against the artifact. The corrections are in §7.2 rather than
here, so the estimate and the measurement can be read against each other.

### 4.1 Re-opened and re-closed: bundling Node with the desktop app (issue #9)

The desktop app used to spawn bare `"node"` and let `PATH` answer, which on a machine with no Node
produced `could not run the engine (node): …(os error 2)` under the unclassified `unknown` kind, and
on a machine with an *old* Node produced a successful spawn and whatever that interpreter made of an
ESM bundle targeting `node22`. Neither names Node, a version, or an action. The question was whether
to fix that by shipping a runtime.

**Decision: do not bundle. Gate and refuse, in the app, before anything is spawned.** This is
bundled-daemon design D7 / §4.1(a) unchanged; what follows is the evidence re-measured against the
runtime actually in use rather than the one the table above was built from.

| | measured, this machine, 2026-08-13 |
|---|---|
| `node.exe` v26.2.0 x64 | **99,035,464 B (94.4 MiB)** |
| the same, `gzip -9` | **37,721,394 B (36.0 MiB)** |
| against the §4 install / compressed baseline | ~115 MB → **~209 MB**; ~50 MB → **~86 MB** |
| the whole packaged engine it would be shipped beside | `dist-engine/cadre.js` **2.77 MB** + `node-datachannel` **6.8 MB** |

So a bundled runtime is not a component of the install, it *is* the install — 1.8× on disk, 1.7×
over the wire, to carry something 34× the size of the code it runs.

Three arguments that might have overridden that, and why none does:

1. **Native-addon ABI is not a reason.** `node-datachannel@0.27.0` declares
   `binary.napi_versions: [8]` — a Node-API addon, ABI-stable across majors — so a bundled Node 22
   and a system Node 26 are equally compatible with it. Verified rather than inferred: the packaged
   `dist-engine` tree loads it under this machine's Node 26.2.0 and constructs a live
   `PeerConnection`.
2. **Node SEA does not shrink it.** §4.1(4): SEA ships the same runtime *and* resolves no
   non-builtin modules at runtime, so `node-datachannel` still has to sit on disk beside the binary.
   It buys a single file, not a smaller one.
3. **It would not make the app self-contained anyway.** CADRE exists to drive Claude Code and Codex,
   which are user-installed by construction (§6.3 — that is also why the 271.8 MB `claude.exe`
   appears in no column). Bundling Node removes one prerequisite from a list that cannot be emptied,
   at the largest per-platform cost on it, while §4's own ordering conclusion — *the largest term
   was never Node* — still holds.

**What the refusal owes in exchange**, and now pays: `packages/client/src-tauri/src/node.rs`
implements §4.2's resolution order (`CADRE_NODE` → `runtime.json` → `PATH` → platform well-known
locations), the 3 s per-candidate probe and the `major ≥ 22` gate on the *app* side, because nothing
runs before it — an engine that cannot be started cannot report why. Failure is emitted as the §7.9
`{ error: { kind, message, hint } }` body with `kind` of `node-missing` or `node-too-old`, which is
the contract `daemonStatusFromError` already parses, so it renders as §8.4's copy in the panel the
window opens on. The resolved path is then passed to the engine as `CADRE_NODE`, so the app and the
daemon it starts cannot land on different runtimes. The gate constant is held to root
`engines.node` and to the CLI's `MIN_NODE_MAJOR`, and the hint copy to `errors.ts`, by tests that
read those files.

One difference from the CLI's copy of §4.2, and it is deliberate: the app resolves on *every*
`cadre_exec`, which it polls every 10 s, so the last good path is remembered for the process and
re-probed rather than re-searched — one `node --version` (17–26 ms measured) in the steady state,
falling back to the full search the moment that path stops answering. `runtime.json` is still
written by the engine alone; two writers of one cache is how the two halves would come to disagree
about what it means.

**Revisit when** "the user has no Node" is a real complaint rather than a hypothetical — §4.4's
fast-follow B, still exactly one function (`resolveEngineCommand`) plus a per-platform build matrix.

---

## 5. The Rust daemon (D4)

**Feasibility is proven.** A 334-line Rust program (`tokio` + `serde_json`) drove `claude` 2.1.218 through a full turn, tool approval *and* denial, a 90-second held approval, a mid-turn interrupt, two turns on one process, and `--resume`/`--fork-session`. Full findings: `docs/superpowers/spikes/2026-08-08-rust-claude-driver-spike.md`.

CADRE's use of the SDK is tiny — `cwd`, `permissionMode`, `canUseTool`, and `{resume, forkSession, sessionId}`. All proven from Rust, which revises that line item from 8–16 weeks to a **2–4 week floor**.

**Why deferred anyway:**

- **Ordering.** The largest term was never Node. Fix the 271.8 MB (§6.3) and measure a real installer first; deciding now optimizes the second-biggest term while the biggest is unfixed.
- **Duplication is the permanent cost, not effort.** ~2,500 LOC across the TS client and Rust daemon, and the crypto half is a *security* surface — a small-order-point vulnerability was found in `convertPublicKey` this session. Two implementations mean that class of bug can live in one and not the other. The 57 golden vectors make it detectable, not impossible.
- **We would own an undocumented protocol alone.** 261 SDK releases in 10.5 months; 8 of 22 emitted flags are absent from `claude --help`; no version negotiation; all five community Rust crates last published February 2026.

**Counter-evidence, recorded honestly:** across 58 SDK releases the protocol was **additive-only** — 10 subtypes and 13 type tags added, none removed, base argv byte-identical. That is a healthier signal than the release count suggests.

**Revisit when:** the packaged installer still offends after §7.1–7.3, or dist size becomes a requirement rather than a preference. Increment order is unchanged — CLI first (which measures the duplication tax for real), daemon second.

---

## 6. Corrections to existing documents

Recorded because each was stated confidently and was wrong.

**6.1 "Node ships regardless, because the adapter uses in-process Node SDKs."** Asserted twice in this session, and inherited from `2026-08-06-rust-engine-port-evaluation.md`. False: `@anthropic-ai/claude-agent-sdk` is 4.5 MB of JavaScript bundling **no binaries**, containing `spawn(` ×8 and `--output-format stream-json`. It is a process wrapper, and the protocol under it is language-agnostic. This was one grep from being caught.

**6.2 The Rust evaluation's premise.** Its no-go rested partly on 6.1 and partly on a footprint that was misattributed — ~425 MB of ~550 MB was eager mirror indexing, fixed in TypeScript. The conclusion may still hold (§5), but not for the reasons given.

**6.3 `2026-08-06-bundled-daemon-design.md` §6** inlines the SDK on the stated basis that it "contains no `.exe`". That checked the SDK's *main* package, not its exactly-pinned platform dependency, which holds a **271.8 MB `claude.exe`**. Verified consequence: from `packages/cli/dist-engine`, both `@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe` and the SDK itself resolve to `MODULE_NOT_FOUND`, and `pathToClaudeCodeExecutable` is never set — **the bundled daemon cannot spawn Claude Code today.**

**6.4 CLI startup.** Measured `cadre --version` at 170–184 ms against a bare `node -e ""` of 74–81 ms. Node's own startup is ~44% of it, so no TypeScript optimization goes below ~80 ms; only a native binary reaches single digits. A Rust CLI was previously recommended as a de-risking step for the daemon port — circular reasoning once the port is deferred, and not justified on its own merits at this usage pattern.

---

## 7. What to improve now

Ranked. Everything here is TypeScript; none of it needs Rust.

1. **Fix the bundled engine's Claude resolution** (§6.3). It is broken today *and* the fix avoids ever shipping 271.8 MB: resolve the user's installed `claude`, pass it as `pathToClaudeCodeExecutable`, and fail with a message naming the fix. Days. **In flight.**
2. ~~**Build and measure a packaged Tauri installer.**~~ **Done** — §7.2 below. It cost hours as
   estimated, revised two of §4's conclusions, and found a defect that made the installed app unable
   to run its own engine.
3. **Retire `@openai/codex-sdk`** — days, removes the second Node-only vendor SDK, and its adapter mode is not the default.
4. ~~**Decide what protocol-version skew *does*.**~~ **Done** (§3.1): `client.hello.protocolVersion` + a handshake gate on both transports, 0.x minor = incompatible, unversioned clients grandfathered.
5. ~~**Binary frames for bulk payloads**~~ **Done** (§3.1–3.2), re-measured at 2.47× on the direct path. Not yet *used*: no filesystem traffic is rewired. Note §3.2's 883 ms relay-envelope figure before assuming this helps remotely.
6. **Fold stat into `fs.listDir`** so the Explorer does not issue N+1 round trips (§2.2).
7. **Add root-scoped filesystem operations to the protocol** with daemon-side authorization per D2, then point the local seam at the daemon and **narrow the Tauri capability** from `$HOME/**`.
8. ~~**Write down an additive-only protocol change policy.**~~ **Done** — §8.
9. ~~**A packaged-Tauri smoke test** for CSP, codicons, fonts and workers.~~ **Done** — §7.2. Windows
   only; macOS and Linux still have no way to drive a packaged window.
10. **Revisit the client bundle.** At 14.6 MB it is the largest payload after Node, 9.65 MB of it the VS Code graph. Lazy-loading or splitting is the lever if the installer needs to shrink before any Rust exists.

Raised by the §3 work, not previously listed:

11. ~~**Chunk bulk payloads.**~~ **Done** — see §7.11 below.
12. **Make the relay seal affordable, or bypass it for bytes.** 883 ms per 10 MiB (§3.2), almost all of it pure-JS tweetnacl. Either a native/WebCrypto AEAD, or a `RelayFrame` variant whose ciphertext is bytes — which also removes the base64 inflation. Both touch `packages/crypto` and `packages/relay`.
13. ~~**Raise or chunk against socket.io's own 1 MB packet ceiling.**~~ **Done** — see §7.13 below.

### 7.2 The packaged installer, measured and smoke-tested (2026-08-14)

`pnpm --filter @cadre/client tauri build`, `bundle.targets: "all"`, on Windows 11 (26200) with Rust
1.96.0 and Node 26.2.0, target `x86_64-pc-windows-msvc`, version 0.1.0. **Windows only** — see
"platform limits" below. Reproduce the breakdown with
`pnpm --filter @cadre/client bundle:size`.

**The artifacts.**

| artifact | bytes | MiB |
|---|---:|---:|
| NSIS `Gear Cadre_0.1.0_x64-setup.exe` | 11,559,695 | **11.02** |
| MSI `Gear Cadre_0.1.0_x64_en-US.msi` (WiX 3.14.1) | 14,477,875 | 13.81 |
| installed, `%LOCALAPPDATA%\Gear Cadre` | 35,103,513 | **33.48** |

**Where the 33.62 MiB goes.** Every line measured, not apportioned.

| part | bytes | MiB | |
|---|---:|---:|---|
| `cadre-desktop.exe`, as installed | 15,256,064 | 14.55 | Rust + Tauri + the embedded web assets |
| `engine/` (`bundle.resources`) | 19,912,325 | 18.99 | |
| — `node_modules/node-datachannel` | 7,470,379 | **7.12** | WebRTC addon |
| — `cadre.js.map` | 5,495,450 | **5.24** | nothing reads it at runtime |
| — `node_modules/node-pty` | 4,005,786 | 3.82 | terminal addon, this platform's prebuild only |
| — `cadre.js` | 2,930,173 | 2.79 | the engine itself |
| `uninstall.exe` | 80,492 | 0.08 | NSIS |

**Splitting the executable** needs a control build rather than an apportionment, and the two numbers
have to come from the same command or they are not comparable. Both from `cargo build --release
--features tauri/custom-protocol`, same commit, same flags, differing only in `frontendDist`:

| | bytes | MiB |
|---|---:|---:|
| with `dist/` | 15,222,784 | 14.52 |
| with a directory holding one 54-byte `index.html` | 10,213,888 | 9.74 |
| **difference — the embedded web assets** | **5,008,896** | **4.78** |

16.19 MiB of `dist/` on disk becomes 4.78 MiB in the executable: **3.39×**. The control still embeds
its own stub page and the icons, so 4.78 MiB *understates* the assets by well under a kilobyte.

The installed binary is 15,256,064 rather than 15,222,784 because `tauri build` then patches it —
"Patching … with bundle type information" — which is worth 35,328 bytes and belongs to neither half.

**Four claims, checked against the artifact — three from §4, one from §5.**

1. **"~115 MB installed / ~50 MB compressed" for Tauri + Node is wrong by ~3× on disk and ~4× over
   the wire.** That row
   assumed a bundled `node.exe`; §4.1 decided against one. The shipped install is **33.62 MiB** and
   the shipped download is **11.02 MiB**.
2. **The size argument for the Rust daemon port (§5) is already satisfied.** §4 estimated Tauri + Rust
   at ~30–48 MB installed and ~12–18 MB compressed. The measured Tauri + *system* Node installer is
   **33.62 MiB installed and 11.02 MiB compressed** — inside the first range and *below* the second.
   Not bundling a runtime bought the whole of the footprint benefit a rewrite was projected to buy.
   Everything else in §5's revisit condition still stands (the Node prerequisite, startup time,
   §6.4), but "the packaged installer still offends" is no longer one of the reasons to reopen it.
3. **"Tauri's advantage over Electron is ~1.7×, not 10×" no longer follows from its own premise.**
   That number was arrived at *because* "we ship Node anyway"; we do not. Against §4's own Electron
   column it would now be ~5–6×. Stated as a correction to the reasoning rather than as a new
   number, because **the Electron column was never measured either** — it is an estimate, and this
   exercise replaced exactly one of the two figures in that ratio.
4. **"After Node, our own JavaScript is the largest thing we ship" — false as shipped.** It was
   measured on disk, and the bundler compresses: 16.19 MiB of `dist/` becomes 4.78 MiB in the
   executable. The largest term in the install is now the **two native addons at 10.94 MiB
   combined**, then **5.24 MiB of source maps**, then the web bundle. §7.10's "revisit the client
   bundle" is therefore the *third* lever on install size, not the first.

**What is newly worth doing, in the order the numbers put it.**

- **Stop shipping `cadre.js.map`.** 5.24 MiB — 16% of the install, 28% of the engine payload, and
  1.88× `cadre.js` itself — for a file no runtime opens. It is one line in
  `packages/cli/tsup.bundle.config.ts`. Deliberately *not* changed here: a map in the shipped engine
  may be intentional for reading a user's stack trace, and that is a call for whoever wants it, made
  with this number in hand rather than without it.
- **`node-pty` ships 3.82 MiB for a feature not every install uses.** `pack-engine.mjs` already
  strips its 28 MB of `.pdb` symbols; what remains is the prebuild plus its JS. Lazy download, or
  omit it where PTY mode is off, if the install needs to shrink further.
- **The `editor-file` surface throws four uncaught `TypeError`s, and always has.**
  `Cannot destructure property 'applyStateStackDiff' of '(intermediate value)' as it is undefined`,
  from VS Code's TextMate tokenization path. Found while writing the packaged smoke test and then
  **measured to be unrelated to packaging**: the identical four appear when the same `dist/` is
  served over plain HTTP into headless Chromium, with no Tauri, no custom protocol and no CSP.
  Tokenization still produces its full palette, which is why nothing noticed — no e2e spec listens
  for `pageerror` on `scenarios.html`. Named explicitly in `packaged.spec.ts` so that suite still
  fails on any *new* exception; it belongs to the workbench, not the installer.

**The smoke test — `packages/client/e2e/packaged.spec.ts`, run by
`pnpm --filter @cadre/client test:packaged`.** It launches the *installed* app (not
`target/release`) with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=…`, attaches
Playwright over CDP, and points the window at a stub `TransportServer` through its own
`localStorage`. Four tests, and every one of them asserts something no harness in this repo could
assert before:

- **The engine resolves and runs.** `cadre_paths` reports `isDev: false` and an `engine/cadre.js`
  that exists, and `cadre_exec(["daemon","status","--json"])` returns a parseable body. That last
  clause is the whole chain: `bundle.resources` → the installer → `resource_dir()` → `node.rs`'s
  gate → the packaged bundle actually evaluating.
- **A session opens.** The daemon's roster reaches the CHATS pane, clicking a row opens the session
  pane, and the transcript line is on screen — over `tauri://`, from assets embedded in the
  executable.
- **CSP, as served.** Tauri delivers `app.security.csp` as a *response header* and adds nonce and
  hash sources to `script-src` for its own bootstrap, so the test asserts containment per directive
  and that everything Tauri added matches `'nonce-…'` or `'sha256-…'`. A bare host appearing there
  would mean the shipped policy is weaker than the reviewed one. Zero violations on every document
  the suite loads, and zero uncaught exceptions across the run.
- **Codicons, webfonts, workers, wasm.** The `codicon` `FontFace` reaches `loaded` and a `.codicon`
  element renders in it; `@fontsource` faces load; no font or wasm asset is served empty; two web
  workers run from `tauri.localhost` (`worker-src 'self' blob:`); `onig.wasm` is fetched and the
  editor paints **13 distinct token colours**, which is the only proof that
  `script-src 'wasm-unsafe-eval'` works over the custom protocol — without it every line is one
  colour.

**The defect it found, which is the point of having done it.** The first run of the installed app
could not execute its engine at all. `resource_dir()` canonicalises, so on Windows it returned
`\\?\C:\Users\…\Gear Cadre`; Node parses `\\?\C:` as a UNC host and share, and every `cadre_exec`
died with `EISDIR: illegal operation on a directory, lstat 'C:'` from `resolveMainPath` before the
bundle was evaluated. The same engine, the same Node, the same arguments, given the path without the
prefix, printed `cadre 0.1.0 (protocol 0.1.0, node v26.2.0)`. Nothing else could have caught it: a
dev build resolves `packages/cli/dist/bin.js` by walking up from `target/` and never calls
`resource_dir()`. Fixed by `paths::without_verbatim_prefix`, unit-tested in `paths.rs`, and held by
the first smoke test above. **Two consecutive PRs (#24, #8) have now found the installed app broken
in a way every green check missed** — which is the argument for a build that produces the artifact
living in CI at all.

**Where the smoke test runs, and where it does not.** Locally, before packaging changes land. **Not
on the hosted runner**, and that is measured rather than assumed. It attaches through WebView2's
remote-debugging endpoint, asked for with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`; this machine's
runtime appends that to the arguments wry already sets and the endpoint comes up, while
`windows-latest` drops it — six `msedgewebview2.exe` processes on our own user-data-dir, wry's
defaults present, `--remote-debugging-port` in none of them. Not a version difference either:
updating the runner from 150.0.4078.105 to 151.0.4129.78, byte-identical to the working local
runtime, changed nothing. Getting the window driven on a hosted runner needs `tauri-driver` and
msedgedriver, which is its own piece of work.

What CI does gate, and it is not nothing: the installer builds, installs (with its exit code
checked), the install contains `engine/cadre.js` where `paths.rs` looks for it — #24's regression,
against the *installed* layout — and that engine runs under the runner's Node and answers `--json`.
The rewrite the verbatim-path bug needed is covered separately by `paths.rs`'s unit tests, which run
on every PR.

**Platform limits, stated plainly.** Only Windows was built, installed, measured or run. No macOS or
Linux installer was produced and none of the numbers above generalise: `.dmg`/`.deb`/`.AppImage`
carry different compressors, a different webview and a different native-addon prebuild.
`.github/workflows/installer.yml` is Windows-only for the same reason, and because the smoke test
depends on WebView2's CDP endpoint — WKWebView and WebKitGTK expose no equivalent at all.

**Out of scope for Preview, unchanged:** code signing and notarization (teammates click through
SmartScreen and Gatekeeper), and auto-update. Both installers are unsigned.

**Two build-time notes, recorded because each cost time.** `tauri build` downloads the WiX 3.14.1 and
NSIS 3.11 toolchains from `github.com` on first use and caches them under `%LOCALAPPDATA%\tauri`;
a network that cannot reach `github.com` fails with a bare `failed to bundle project: timeout:
global`. And `cargo build --release` on its own does **not** embed the web assets — the Tauri CLI
passes `--features tauri/custom-protocol`, worth 4.78 MiB of executable. Measuring the binary
straight from cargo understates it by exactly the frontend.

### 7.11 Chunking bulk payloads — built (2026-08-13)

`packages/transport/src/webrtc/chunking.ts`, wired into `RelayTransportClient.emitFrame` and `RelayForwarder.sendEvent`.

**The limit, measured not assumed.** `node-datachannel@0.27.0` over a real loopback channel reports `dc.maxMessageSize() === 262144` at both peers; 262144 bytes is delivered and **262145 throws** `Message size exceeds limit`. The limit counts **UTF-8 bytes**, not JS characters — 200000 two-byte characters is refused, 131072 of them is not. The channel survives a refused send, which is what makes the pre-existing "fall through to the socket floor" `catch` a backstop rather than a wedge. `loopback.test.ts` re-measures all of this against a live channel on every run.

**The scheme.** `seq`/`final` were already spoken for one layer up — `FsManager` numbers `fs.readFile.chunk` frames 0..n under one `requestId` and `DaemonFsClient` reassembles them — so the transport does not renumber them. The *encoded* frame (magic, header and payload) becomes the opaque payload of `transport.chunk` frames whose own `requestId` names the group, whose `seq` numbers the pieces and whose last carries `final`: the header fields used exactly as documented, one layer down. The original arrives byte-identical and nothing above the transport learns it was divided. `machineId`/`sessionId` are copied onto each chunk because they are the routing and key-selection scope; the outer `RelayFrame` already carries `sessionId` in clear, so this leaks nothing new. Chunks are never nested, which caps the work one inbound frame can cause.

**128 KiB per chunk by default**, derived rather than guessed: two base64 layers (payload → envelope, sealed plaintext → ciphertext) cost ~16/9, so 131072 payload bytes measure ~233470 on the wire against the 262144 ceiling — ~28 KiB of headroom, asserted in `chunking.test.ts`. Smaller chunks would multiply the seal, which §3.2 measured as by far the most expensive thing on this path. It is a default and not a constant because `machineId`, `sessionId` and `requestId` are unbounded strings in the schema and the routing pair is charged *twice* — sealed inside the carrier header and again in clear on the outer `RelayFrame`. The sender recomputes the budget from the header it actually built, so a 60 KB `machineId` shrinks the chunk instead of producing chunks that are each still too large.

**Bounded memory.** Three caps — 8 MiB per message, 16 MiB total, 16 concurrent groups — with the least recently touched group evicted to stay under them, and an unusable configured limit (`NaN`, zero, fractional) treated as no limit *given* rather than no limit at all. Every chunk is charged a fixed 256-byte overhead on top of its payload, which is what makes those numbers a memory bound rather than a payload bound: a peer sending a million empty chunks would otherwise hold a million map entries at zero accounted bytes. Groups age out on a 60 s TTL swept by any inbound traffic — chunked or not, so a channel busy with ordinary frames still ages an abandoned transfer — with no timer to leak, and are dropped outright when the channel closes or a sender redials. A sender that contradicts itself (a repeated index, two `final`s, a chunk past `final`, a width that cannot be one slicing) loses that group and only that group: every rejection is decided before eviction may run, so a doomed chunk cannot take a healthy transfer with it. Out-of-order arrival is free — chunks are stored by index, and completeness is O(1) from `maxSeq` and the map size. Drop diagnostics are capped at 32 per instance and a throwing log sink is swallowed, so neither a peer nor a subscriber can turn a dropped chunk into a dropped connection.

**Not an integrity mechanism, deliberately.** A group carries no length, count or digest of the frame it rebuilds, so a peer that labels its first chunk `final` produces a short frame. That is not a capability chunking adds — the same peer can send the same short frame unchunked over either path — and content integrity already lives with the protocol that asked for the bytes: `fs.writeFile` states `bytes` on the command and `fs.readFile.result` states the chunk count, and each refuses a transfer that disagrees. The uniform-width check is a cheap consistency guard, not a substitute for that.

**Compatibility.** This is not covered by §8's "ignore what you do not recognise": a peer that drops `transport.chunk` loses the payload, where today an oversized frame falls to the socket floor and arrives. Both halves ship together and the 0.x version gate refuses a peer on a differing minor, so the exposure is a *grandfathered unversioned* client against an upgraded daemon over P2P. Accepted for Preview rather than negotiated; if the data path outlives that, the capability belongs in `client.hello`.

### 7.13 The socket floor's own ceiling — built (2026-08-14)

`MAX_RELAY_SOCKET_MESSAGE_BYTES` in `packages/protocol/src/relay.ts`, `RELAY_SOCKET_OPTIONS` in `packages/relay/src/live.ts`, and the send policy in `RelayTransportClient.emitFrame` / `RelayForwarder.sendEvent`.

**The construction site, counted.** §7.11 said "both relay sockets"; there is in fact exactly **one** production `new Server(...)`, at `packages/relay/src/server.ts`. The rest are per-test servers, which is the reason the option is an exported object rather than an argument at that one call: a ceiling written only in `server.ts` is a ceiling no test exercises, and that is precisely how it came to be unset.

**1 MiB, derived from two floors.** socket.io's default is `1e6`; engine.io hands `maxHttpBufferSize` to `ws` as `maxPayload`, and `ws` answers an over-limit message by **closing the connection** rather than dropping the packet. On the relay one socket carries every session a client is watching, and on the daemon side one socket carries the whole machine, so the wrong number is not a slow path but collateral damage. The number has to clear the largest frame chunking *cannot* split — a PTY snapshot of the 256 KiB output ring, ~466 KB sealed and twice base64'd — and it must not fall below `1e6`, or traffic that works today would start being refused. 1 MiB is the smallest round number above both. It is not raised further because `ws` accumulates a message's fragments *before* the ceiling is applied, so on a multi-tenant relay this number is multiplied by the socket count — chunking is what makes bulk transfers work, not a bigger buffer.

**The ceiling is enforced against the framed packet, so a sender measures against a smaller budget.** `socket.emit("frame", frame)` goes on the wire as `42["frame",<frame>]` — twelve bytes of engine.io and socket.io framing that `maxHttpBufferSize` counts and the sender does not see. `SOCKET_IO_ENVELOPE_BYTES` (64, a deliberate over-provision covering a namespace prefix and an ack id this path does not use) is reserved, and senders check `MAX_RELAY_FRAME_BYTES`. Without the reserve the defect would have survived in a twelve-byte window rather than being removed; a test emits a frame at exactly the ceiling and watches the socket close, and another emits one at exactly the budget and watches it arrive.

**Chunk, rather than refuse.** Refusing would have left `fs.readFile` broken over the floor, which is the reliability path taken whenever WebRTC cannot be established (relay-only privacy mode, restrictive NAT, a peer without `node-datachannel`). So §7.11's sender is applied **unconditionally**: a frame is measured *before* a path is chosen, and one over 262144 is split into the same `transport.chunk` carriers whichever hop it is about to take. No second scheme, and a transfer that changes path mid-flight is made of pieces every hop can carry.

**One ceiling, two paths.** They now agree on 262144 exactly. The floor's larger number is not a second limit on payloads; it is the backstop for the frames chunking cannot divide.

**The relay reassembles nothing.** Chunks are opaque `RelayFrame`s that it routes and forgets, so floor chunking adds **no** per-socket reassembly buffer to the multi-tenant process — the amplification vector §7.11's per-chunk accounting exists to bound stays entirely at the endpoints, where the caps already are. What the relay gains is smaller peak messages: ~256 KiB per bulk frame instead of ~1.86 MB.

**An unsplittable frame over the budget is dropped, loudly, by the sender, and the drop is reported.** A text command or event has no reassembly defined for it, and neither has a `transport.chunk` (never nested, or one hostile frame could unfold without bound). Emitting one would make socket.io close the connection, discarding every other session in flight on it, so the sender drops it and logs instead. Nothing can make that frame arrive; the only question is whether losing it also loses everything beside it. `SessionTransport.sendBinary` now returns `false` for it, so a caller with a text encoding to fall back on can tell that nothing went out rather than waiting on a reply that is never coming. socket.io's own enforcement remains the backstop for anything that is not this code.

**Broadcasts split too.** A group id names one *sender's* transfer, the daemon is a single process minting them from one counter, and every member of a room receives the whole group — so each reassembles the same frame from its own reassembler, exactly as it would a targeted one. Restricting the split to targeted replies would have left an oversized broadcast on the old path: emitted whole, and refused.

**Compatibility, wider than §7.11's.** That note accepted one exposure: a grandfathered *unversioned* peer against an upgraded daemon **over P2P**. Floor chunking widens it, because a frame between 262145 and `1e6` bytes previously crossed the socket intact and now arrives as `transport.chunk`. The 0.x version gate still refuses a peer on a differing minor, so the exposure remains the unversioned client — but it now covers relay-only deployments in both directions, not only the data path. Accepted for Preview on the same terms; if it outlives Preview the capability belongs in `client.hello`.

**Residual, not fixed here.** A `session.event` carrying a very large payload — an agent tool result of several MB — is still over the ceiling and still unsplittable, and was equally broken under the 1e6 default. Making the text path chunkable is a protocol change, not a transport one. Closed by §7.14.

### 7.14 The text path, and why it chunks rather than truncates — built (2026-08-14)

`chunkTextFrame` / `textFromFrame` in `packages/transport/src/webrtc/chunking.ts`, wired into `RelayTransportClient.emitFrame` and `RelayForwarder.sendEvent`/`dispatchCommand`.

**Chunk or truncate at the source? Chunk — three facts decided it.**

1. **Real paths produce these events, and they are not noise.** `PtyApprovalGate` caps a hook body at `MAX_APPROVAL_BODY_BYTES` = 4 MiB precisely because "a `Write` of a large file arrives here in full", and that body becomes a `permission_request` event carrying the whole `tool_input`. `FileTailer` emits transcript lines up to `MAX_PARTIAL_BYTES` = 8 MiB and records 1.3 MB as the observed maximum in a real Claude transcript, each of which normalizes to a `transcript_line` or `tool_result` event. A `session.event` seals into a frame ~4/3 its JSON size, so ~786 KB of JSON is already over `MAX_RELAY_FRAME_BYTES`: the *observed* maximum line, not a hypothetical one, exceeds it.
2. **Truncating at the source would corrupt paths that work.** The event stream that reaches the relay forwarder is the same one the local WebSocket transport carries (no ceiling — `ws` defaults to a 100 MiB `maxPayload`) and the same one the archiver stores. Shortening an event to fit one hop's limit would make the local GUI, the relay GUI and the archive disagree about what the session said, to fix a problem only one of the three has.
3. **The largest one is a thing a human is being asked to approve.** Truncating the `content` in a `permission_request` means asking someone to authorise a write they cannot see. That is a worse defect than the one being fixed.

**The scheme, reusing §7.11 rather than inventing a second one.** A text message has no header to carry into the carriers, so it is given one: its UTF-8 JSON becomes the payload of a `transport.text` wrapper frame, and that frame is handed to the same `chunkBinaryFrame`. The carriers are ordinary `transport.chunk`s, so the routing-derived 128 KiB budget, the never-nested rule, the per-chunk 256-byte charge and the receiver's three caps all apply unchanged, and one reassembler serves both kinds. The far side rebuilds the wrapper, reads the text back with a **fatal** UTF-8 decoder (a group that rebuilds into invalid UTF-8 is refused rather than repaired into U+FFFD), re-validates it through the same `decodeClientCommand`/`decodeDaemonEvent` boundary a one-frame message passes, and dispatches it. A `binary.frame` found inside a wrapper is refused at both ends: unwrapping one would be the nesting rule defeated by another route.

**Used only where the alternative is a drop**, which is the whole compatibility argument. A text frame over the data channel's 262144 but under `MAX_RELAY_FRAME_BYTES` crosses the socket floor whole today, so it is left alone; only a frame past the frame budget — the one §7.13 drops and logs — is split. So **nothing that arrives today stops arriving**, and unlike §7.11 and §7.13, which both converted frames that used to cross into carriers an old peer cannot read, this one converts only frames the sender was already refusing to send. An older peer therefore loses nothing it used to receive. What it does spend is worth stating exactly rather than waving at: a §7.11-era peer accepts the carriers, assembles them under its own caps, and drops the rebuilt frame at its *application* boundary, where an unrecognised `BinaryFrameHeader.type` is dropped as `FsManager.handleBinary` already documents — so it pays a bounded, TTL-swept reassembly it did not pay before, and then arrives at the same nothing. A peer older than §7.11 drops the carriers and pays nothing. No hang, no disconnect, no version bump: no field changes meaning, no message type is removed, and `type` is documented as free-form precisely so a new bulk operation needs no protocol release.

**What is *not* new here.** The reassembled message re-enters the same dispatch a one-frame message does — the same zod decode, the same `refusedSenders` gate, the same relay-stamped sender, the same key and room chosen by the outer frame — so a carrier group is exactly as bound to its scope as an ordinary frame, no more and no less. In particular a command's own `sessionId` is not compared with the frame's, chunked or not; that is the pre-existing shape of the boundary (authorization is the manager's, against the relay-verified user), and this change neither widens nor narrows it.

**A ceiling remains, and it is now visible.** `chunkTextFrame` refuses text over `MAX_CHUNKED_TEXT_BYTES` (~8 MiB, derived from the receiver's per-message cap less the per-chunk overhead at the widest chunk, then checked exactly against the group actually built) rather than spending megabytes building a group the far side would refuse on its last chunk. When that happens to a `session.event`, the daemon sends a marker in its place: same `sessionId`, same `seq`, kind `error`, naming the kind and byte count that could not be delivered and stating that the machine still holds it. A transcript that silently skips `seq` 412 is indistinguishable from one that never had it; this is the difference between a hole a reader can see and a conversation they wrongly believe they have read in full. The marker is a relay-hop artefact only — the archiver and every local client are fed from the manager's stream and never see it.

**Cost, stated rather than waved at.** The message is serialized once and that same string is split, so there is no second full-size `JSON.stringify`; the sealed whole-frame attempt that precedes the split is §7.13's measure-then-choose and is unchanged. Splitting still costs about 3N transient bytes on top of the ~2.3N the sender already holds — freed as the chunks are emitted, bounded by `MAX_CHUNKED_TEXT_BYTES`, on a path that only runs for a message over a megabyte. On the receiving side the *accounting* is exactly a bulk group's, against the same 8 MiB / 16 MiB / 16-group caps, which is what bounds the part a peer controls by trickling chunks; completion then briefly holds the joined frame, the decoded string and the parsed object at once, a spike no larger in kind than the one an 8 MiB bulk frame already caused.

---

## 8. Protocol compatibility policy

Prescriptive, and short on purpose. This is the discipline protobuf would have imposed on us; the Claude SDK demonstrated across 58 releases that it works without the toolchain (§5).

**The rule.** Every protocol change is **additive**, and every peer **ignores what it does not recognise**. `decodeClientFrame`/`decodeDaemonFrame` return `null` for a frame that fails zod and the frame is dropped; a `switch` on `type` with no `default` skips an unknown message. Those two behaviours are the compatibility mechanism — do not "fix" either into a throw.

**Allowed without a version bump:**

- A **new message type** in `ClientCommand` / `DaemonEvent`. An old peer drops it.
- A **new optional field** on an existing message. An old peer ignores it; zod strips it.
- A **new enum member** — only where the reader already treats unknown members as "some other kind", never where it drives a `switch` that must be exhaustive.
- A **widened** accepted range (a stricter server accepting more).

**Never, at any version:**

- **Reusing a field name for a different meaning or type.** This is the one that cannot be detected: both sides parse, both sides are wrong. If the meaning changes, the *name* changes — add `pathV2`, deprecate `path`, delete it a release later. Field names are permanent identifiers, exactly as protobuf tag numbers are.
- Making an existing optional field **required**, or narrowing what a field accepts.
- Removing a field, a message type, or an enum member that a shipped peer may still send.
- Changing the **meaning** of a `requestId`, `sessionId` or `machineId` correlation.

**Introducing a breaking change** — when none of the additive routes work:

1. **Bump `PROTOCOL_VERSION`'s minor** (`0.1.0` → `0.2.0`). While 0.x, minor *is* the breaking field; from 1.0.0 it is major.
2. **Ship the new shape alongside the old for one release.** The daemon accepts both; the client sends the old one. This is what makes step 4 safe.
3. **Turn on `requireProtocolVersion`** only once a release with the field has been out long enough that an unversioned client is a bug, not a normal state. Flipping it is itself breaking and gets its own bump.
4. **Remove the old shape in the release after that.** The gate from §3.1 now refuses the peers that would have broken, with a message naming both versions instead of a silent drop.

**How the gate relates.** The gate is the *backstop*, not the mechanism. It converts the failure mode that additive-only is meant to prevent — a command the peer silently cannot parse, surfacing later as a hung request — into one legible refusal at the handshake. If the gate ever fires in normal operation, the additive rule was broken somewhere upstream.

**Reviewer's checklist** for any diff touching `packages/protocol`:

- [ ] Is every new field optional, and every new message additive to a union?
- [ ] Does any existing field name change meaning or type? (If yes, stop — rename instead.)
- [ ] Does an old peer that drops the new message still behave correctly, or does it hang?
- [ ] If the change is breaking: is `PROTOCOL_VERSION`'s minor bumped, and is there a release where both shapes are accepted?
- [ ] Do the archive/persistence formats change? Those are epoch-fenced and versioned separately — a wire change that alters stored bytes is two changes.
