# P2P spike — findings

Decision record for the Phase 4 P2P data-path choice. Spike design:
`2026-06-10-p2p-spike-design.md`. Task-by-task plan (with full Track B/C code):
`docs/superpowers/plans/2026-06-10-p2p-spike.md`.

**Disposition:** `spike/p2p/` is **kept** until Phase 4 planning begins, then deleted.
All code is throwaway; the deliverable is this document.

**Status (2026-06-10):**
- ✅ **Track A — node-datachannel:** complete and verified (this machine, Windows + Node 22).
- ⏳ **Track B — Rust `webrtc-rs`:** not started — to be run on another PC (Rust toolchain). See "Resume guide".
- ⏳ **Track C — mycelium:** not started — to be run on another PC. See "Resume guide".

The harness (signaling shim, browser client, and a **headless verifier**) is built and
proven by Track A, and is **reused unchanged for Track B** — only the daemon-side peer
swaps. So Track B is mostly "write `rust-peer/`, run it, run the same verifier".

---

## Track A — node-datachannel (TS daemon ↔ browser)

**Verdict: GO (strong).** A real CADRE protocol message round-tripped between a Node
daemon peer and a real Chromium browser over a WebRTC `RTCDataChannel`, with zero
native-build friction.

| Dimension | Result |
| --- | --- |
| Builds/runs here | ✅ `node-datachannel@0.27.0` installed a **prebuilt binary** on Windows + Node 22.17 (~8s, no `node-gyp`/source build). Native module loads cleanly; all used methods (`onLocalDescription`, `onLocalCandidate`, `onDataChannel`, `setRemoteDescription`, `addRemoteCandidate`) present. |
| Browser interop | ✅ Headless system **Chrome** (`puppeteer-core`, no download) established the channel with the Node peer and round-tripped `session.list` → `session.list.result`. |
| Setup friction | ✅ Low. One `npm install`; ~35 lines of peer glue. No STUN needed on loopback (host candidates suffice). |
| Latency feel | ✅ Instant on loopback (sub-second from page load to reply). |
| Transport-seam fit | ✅ Good. `dc.onMessage` / `dc.sendMessage` map directly onto the `ClientSocket` `onEvent` / `send` shape in `packages/transport/src/client.ts`. A WebRTC `ClientSocket` adapter looks straightforward. |
| Recommendation | **GO.** node-datachannel is a viable Phase 4 daemon-side data path. |

**Evidence (observed transcript).** Daemon peer (`node-peer.ts`):
```
[node-peer] connected to signaling, waiting for offer
[node-peer] offer applied → answering
[node-peer] data channel received
[node-peer] ✅ command received: {"type":"session.list"}
[node-peer] reply sent: {"type":"session.list.result","sessions":[]}
```
Browser (`client.html`, driven headless):
```
[client] offer sent
[client] answer applied
[client] channel open → sending {"type":"session.list"}
[client] ✅ reply received: {"type":"session.list.result","sessions":[]}
```

**Note on the verifier:** the design assumed manual browser observation. Instead a small
headless driver (`spike/p2p/verify-browser.mjs`, run via `npm run verify`) loads
`client.html` in system Chrome/Edge and asserts the reply line — so the round-trip is
checkable without watching a console by hand. **This same verifier validates Track B
unchanged** (the browser side is identical; only the daemon peer differs).

---

## Comparison (filled as tracks complete)

| Dimension | A: node-datachannel | B: Rust webrtc-rs | C: mycelium |
| --- | --- | --- | --- |
| Builds/runs | ✅ prebuilt binary, Node 22 | _pending_ | _pending_ |
| Browser interop | ✅ Chrome round-trip | _pending_ | n/a (no native browser join) |
| Setup friction | ✅ low (1 npm install) | _pending (cargo build)_ | _pending (TUN/runtime)_ |
| Latency (loopback) | ✅ instant | _pending_ | _pending_ |
| Transport-seam fit | ✅ direct | _pending_ | _pending_ |
| Verdict | **GO** | _pending_ | _pending_ |

## Preliminary recommendation

Track A already establishes that **WebRTC via node-datachannel is a viable Phase 4 data
path** on the primary platform, and the §13 "is Node WebRTC viable?" risk is largely
retired for the daemon side. Tracks B and C remain to answer:
- **B:** whether a Rust daemon peer is meaningfully more robust/ergonomic enough to
  justify a second toolchain + IPC boundary (the §12 "optional P2P sidecar").
- **C:** whether mycelium is worth keeping as a relay-fallback transport, given its
  browser-reach limitation.

Final recommendation + synthesis is deferred to plan Task 6 once B and C land.

---

## Resume guide — running Tracks B & C on another PC

**Repo state to start from:** pull latest `main`. The spike harness is committed under
`spike/p2p/`; Track A is done — **do not redo it**. The full, exact Track B and Track C
code/commands live in the plan: `docs/superpowers/plans/2026-06-10-p2p-spike.md`,
**Task 4 (Track B)** and **Task 5 (Track C)**.

### Common prerequisites
- **Node 22+** and `npm`. From `spike/p2p/`: run `npm install` (re-pulls `ws`,
  `node-datachannel`, `tsx`, and `puppeteer-core`). The npm lockfile is gitignored;
  versions are pinned by ranges in `spike/p2p/package.json`.
- **A Chromium browser** (Chrome or Edge) for the headless verifier. If auto-detect
  fails, set `CHROME=<path to chrome.exe / msedge.exe>` before `npm run verify`.
- Port **9999** must be free (the signaling shim binds it).

### How to verify ANY daemon peer (A or B) — the reusable loop
Three terminals from `spike/p2p/`:
1. `npm run signaling`         → expect `[signaling] listening on ws://127.0.0.1:9999`
2. start the daemon peer:
   - Track A (already proven): `npm run node-peer`
   - Track B: `cd rust-peer && cargo run`
3. `npm run verify`            → headless Chrome loads `client.html`; expect it to print
   the page log ending in `✅ reply received: {"type":"session.list.result",...}` and
   `VERIFY: PASS`.
   (Manual alternative: open `client.html` in a browser and watch its on-page log.)

A PASS = the daemon peer interoperates with the browser WebRTC stack and carries the real
protocol payload — the same bar Track A cleared.

### Track B — Rust `webrtc-rs` (plan Task 4)
- **Prereq:** Rust toolchain (`cargo`). Tested here only that the *machine* has cargo
  1.94; the Track B build itself is unrun.
- **Do:** create `spike/p2p/rust-peer/` with the `Cargo.toml` and `src/main.rs` from plan
  Task 4 (the answerer mirrors `node-peer.ts`: connect to the shim, apply the browser's
  offer, answer, receive the data channel, reply to `session.list`).
- **Watch for / record:**
  - `cargo build` time and any system-lib requirements (a Track B friction finding).
  - API drift: the plan's `main.rs` targets `webrtc` 0.x; adjust signatures to the
    installed version and **record any changes** — cross-check the official example:
    https://github.com/webrtc-rs/webrtc/tree/master/examples/examples/data-channels
  - If the round-trip stalls on connectivity, wire `pc.on_ice_candidate` to forward the
    daemon's local candidates over the shim (mirror `node-peer.ts`'s `onLocalCandidate`);
    record whether it was needed.
  - Note `str0m` as the sans-IO alternative if `webrtc-rs` feels heavy.
- **Then:** fill the Track B column/rubric in this doc with observed results + the verbatim
  round-trip transcript.

### Track C — mycelium (plan Task 5)
- **Prereq:** a `mycelium` binary (release download or `cargo install` per its README) and
  a **TUN interface** — on Windows this likely needs admin + wintun; **Linux/macOS is
  easier**, so prefer those for this track if available.
- **Do:** run two local mycelium nodes peered together; send a CADRE payload
  (`{"type":"session.list"}`) from one node to the other's overlay address via mycelium's
  message API; confirm receipt. Docs: https://github.com/threefoldtech/mycelium
- **Record (in `spike/p2p/mycelium-notes.md` + the Track C rubric here):** install method,
  whether TUN/admin was required, that two nodes peered, the message delivered E2E, runtime
  weight, and **explicitly the browser-reach limitation** (a web/mobile client cannot
  natively join the mesh — the §5 con). Verdict: keep as relay-fallback vs. drop.

### Finishing on the other PC (plan Task 6)
After B and C: fill the Comparison table, write the `## Recommendation` (which data path
Phase 4 commits to, implications for the Phase 0 relay's signaling surface, whether
NAT/STUN is the right next spike, and the mycelium keep/drop verdict), commit, and push.
