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
| D4 | **The Rust daemon port is deferred, not rejected.** Feasibility is proven (§5); the case is stronger than the earlier evaluation concluded, and the sequencing still says not yet. |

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

**Never measured:** a packaged Tauri installer. Every number above is a component, not an artifact.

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
2. **Build and measure a packaged Tauri installer.** Never done. It is the missing number under every distribution decision. Hours.
3. **Retire `@openai/codex-sdk`** — days, removes the second Node-only vendor SDK, and its adapter mode is not the default.
4. **Decide what protocol-version skew *does*.** `daemon.info` carries `protocolVersion` and `probe.ts:173` reports a `skew` object, but nothing refuses the connection: a mismatched client connects and may send commands the daemon cannot parse. Detection exists; the policy does not.
5. **Binary frames for bulk payloads** — measured 2.6× on a 10 MiB read, and the prerequisite for D1.
6. **Fold stat into `fs.listDir`** so the Explorer does not issue N+1 round trips (§2.2).
7. **Add root-scoped filesystem operations to the protocol** with daemon-side authorization per D2, then point the local seam at the daemon and **narrow the Tauri capability** from `$HOME/**`.
8. **Write down an additive-only protocol change policy.** This is protobuf's real gift, available without the toolchain — and the Claude SDK just demonstrated it works across 58 releases.
9. **A packaged-Tauri smoke test** for CSP, codicons, fonts and workers. The dev-server CSP specs do not cover the custom protocol, and the workbench raised the stakes.
10. **Revisit the client bundle.** At 14.6 MB it is the largest payload after Node, 9.65 MB of it the VS Code graph. Lazy-loading or splitting is the lever if the installer needs to shrink before any Rust exists.
