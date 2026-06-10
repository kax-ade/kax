# P2P spike — findings

Decision record for the Phase 4 P2P data-path choice. Spike design:
`2026-06-10-p2p-spike-design.md`. Task-by-task plan (with full Track B/C code):
`docs/superpowers/plans/2026-06-10-p2p-spike.md`.

**Disposition:** `spike/p2p/` is **kept** until Phase 4 planning begins, then deleted.
All code is throwaway; the deliverable is this document.

**Adopted (2026-06-10):** the recommendation below is now the committed decision in
DESIGN.md §5 (WebRTC via node-datachannel in-process; webrtc-rs = validated fallback;
mycelium = dropped for the data path). DESIGN.md is authoritative going forward.

**Status (2026-06-10):**
- ✅ **Track A — node-datachannel:** complete and verified (this machine, Windows + Node 22).
- ✅ **Track B — Rust `webrtc-rs`:** complete and verified (this machine, Windows + Rust 1.96 — cargo was present, so no second PC was needed).
- ✅ **Track C — mycelium:** complete and verified (this machine, Windows + mycelium 0.7.10, `--no-tun` mode — no admin needed). Payload delivered E2E; verdict DROP for the data path (no browser mesh join).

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

## Track B — Rust webrtc-rs (TS browser ↔ Rust daemon)

**Verdict: GO.** The same real CADRE protocol message round-tripped between a Rust
`webrtc-rs` daemon peer and the same real Chromium browser, reusing the Track A harness
(signaling shim + `client.html` + headless verifier) **unchanged** — only the daemon peer
swapped from `node-peer.ts` to the Rust `rust-peer`.

| Dimension | Result |
| --- | --- |
| Builds/runs here | ✅ `webrtc = "0.11"` resolved and compiled on Windows + Rust 1.96 (cargo 1.96). **Pure-Rust dependency tree — no system libs, no `node-gyp`-style native friction.** Clean debug build **8m47s** (~190 crates incl. dtls/srtp/sctp/ice/turn/stun). Incremental rebuilds are fast. |
| API drift | ✅ **None.** The plan's skeleton (`APIBuilder`, `on_data_channel`/`on_message` callbacks, `RTCSessionDescription::offer`, `set_remote_description`/`create_answer`/`set_local_description`, `RTCIceCandidateInit`) compiled **verbatim** against 0.11 — no signature tweaks needed. Note: latest crates.io is `0.8.0` stable / `0.20.0-alpha.1` pre-release; `0.11` still resolves and is what the skeleton targets. |
| Browser interop | ✅ Headless system Chrome established the channel with the Rust peer and round-tripped `session.list` → `session.list.result`. |
| ICE wiring | ✅ **`on_ice_candidate` forwarding was NOT needed.** The daemon never sent its own candidates (signaling log relayed only the browser's offer + one browser ICE + the daemon's answer); the host candidate embedded in the answer SDP sufficed on loopback. Matches the plan's prediction. |
| Setup friction | ⚠️ Higher than A: a second toolchain (Rust/cargo) + a one-time ~9-minute cold build. Runtime is a single self-contained binary afterward. |
| Glue vs Track A | Comparable (~65 lines vs ~35), the extra lines being async-callback boxing (`Box::pin`) and the tungstenite signaling loop — not WebRTC complexity. |
| Latency feel | ✅ Instant on loopback. |
| Transport-seam fit | ✅ `dc.on_message` / `dc.send_text` map onto the same `ClientSocket` `onEvent`/`send` shape as Track A, but in a separate process — fitting it to `packages/transport` (TS) implies an **IPC boundary** between the Rust peer and the daemon (the §12 "optional P2P sidecar"). |
| `str0m` note | Not needed — `webrtc-rs` was not heavy to *use* (only to *build*). `str0m` (sans-IO) remains the alternative if the build weight or the callback/Arc ergonomics become a problem at scale. |
| Recommendation | **GO.** A Rust `webrtc-rs` daemon peer is viable and interops with the browser identically to Track A. The open question is whether the extra toolchain + IPC seam is justified over the in-process Node path (A). |

**Evidence (observed transcript).** Rust daemon peer (`rust-peer`):
```
[rust-peer] connected to signaling, waiting for offer
[rust-peer] offer applied → answer sent
[rust-peer] data channel received
[rust-peer] ✅ command received: {"type":"session.list"}
[rust-peer] reply sent
```
Browser (`client.html`, driven headless via `npm run verify`):
```
[client] offer sent
[client] answer applied
[client] channel open → sending {"type":"session.list"}
[client] ✅ reply received: {"sessions":[],"type":"session.list.result"}
VERIFY: PASS — round-trip reply observed
```

---

## Comparison (filled as tracks complete)

| Dimension | A: node-datachannel | B: Rust webrtc-rs | C: mycelium |
| --- | --- | --- | --- |
| Builds/runs | ✅ prebuilt binary, Node 22 | ✅ pure-Rust, ~9min cold build | ✅ MSI binary, `--no-tun` (no admin) |
| Browser interop | ✅ Chrome round-trip | ✅ Chrome round-trip | ❌ no native browser mesh join |
| Setup friction | ✅ low (1 npm install) | ⚠️ Rust toolchain + cold build | ⚠️ 2 servers/ports, IPv6-only peer, TUN for L3 |
| Latency (loopback) | ✅ instant | ✅ instant | ✅ instant (message delivered) |
| Transport-seam fit | ✅ direct (in-process) | ✅ direct, but cross-process (IPC) | ⚠️ daemon↔daemon only, not browser |
| Verdict | **GO (default)** | **GO (fallback)** | **DROP for data path** |

## Track C — mycelium (overlay sanity check)

**Verdict: works as a daemon-to-daemon transport; DROP for the browser-facing data path.**
Two local mycelium 0.7.10 nodes peered and a real CADRE payload (`{"type":"session.list"}`)
was delivered E2E across the overlay — but mycelium cannot give browsers a native mesh
join, which disqualifies it as the primary Phase 4 data path. Full setup log:
`spike/p2p/mycelium-notes.md`.

| Dimension | Result |
| --- | --- |
| Builds/runs here | ✅ Windows MSI (`mycelium_installer.msi`, v0.7.10). Extracted the binary + `wintun.dll` via an **administrative install** (`msiexec /a`) — **no admin / no system install needed**. `mycelium --version` → `mycelium 0.7.10`. |
| TUN / privileges | ✅ Ran two nodes with **`--no-tun`** → no wintun, no admin. Logs `WARN ... L3 functionality disabled`, but the **message subsystem stays available**. Real L3 mesh routing (the normal mode) *does* need TUN → admin + wintun on Windows; easier on Linux/macOS. |
| Two nodes peered | ✅ node2 dialed node1 and `Acquired route subnet=…/64`; node1's `peers list` showed node2 **Inbound / Alive**. Gotchas: (a) mycelium runs **two** servers — HTTP API (`--api-addr`, dflt 8989) + JSON-RPC (`--jsonrpc-addr`, dflt 8990) — both must be distinct per node or the 2nd panics `AddrInUse`; (b) it binds `[::]` and Windows isn't dual-stack, so peer over `tcp://[::1]:…`, not `127.0.0.1`. |
| Message E2E | ✅ `message send <node2-addr> '{"type":"session.list"}'` → node2's `message receive` got the **exact payload** with matching message id + `srcPk`/`dstPk` (per-node keypair, E2E-encrypted overlay). |
| Runtime weight | ✅ Single ~5MB binary; lightweight in `--no-tun` message mode. |
| Browser reach (§5) | ❌ **A web/mobile client cannot natively join the mesh** — it needs a native mycelium node (+ TUN for L3). The HTTP message API is a localhost control surface, not a browser transport. This is the decisive con for CADRE's browser/mobile clients. |
| Recommendation | **DROP for the data path; optionally keep as a daemon↔daemon relay-less fallback** (multi-machine, no browser in the loop). Not worth a deeper spike unless a concrete daemon-mesh use case appears. |

**Evidence (observed).** Sender (node1) → `{"id":"06efd0d30de93084"}`. Receiver (node2):
```json
{"id":"06efd0d30de93084","srcIp":"59b:244e:77d1:c030:5032:ddce:3e30:34d9",
 "srcPk":"91974b09…","dstIp":"5db:816e:80b:e565:b054:d6da:1014:fa9e",
 "dstPk":"ea4739d5…","payload":"{\"type\":\"session.list\"}"}
```

## Recommendation

**Phase 4 daemon-side data path: WebRTC `RTCDataChannel`. Default implementation:
Track A (node-datachannel, in-process with the Node daemon). Track B (Rust `webrtc-rs`)
is the validated fallback** if/when the daemon wants the data path out-of-process or in a
Rust sidecar.

Rationale:
- Both A and B cleared the same bar — a real CADRE `session.list` round-trip with a real
  Chromium browser — so the §13 "is WebRTC viable from the daemon?" risk is **retired on
  both toolchains**, not just one. The choice between them is therefore an engineering/
  ergonomics call, not a feasibility one.
- **A wins on integration cost:** it lives in-process with the existing TS daemon and its
  `dc.onMessage`/`dc.sendMessage` map directly onto the `ClientSocket` seam in
  `packages/transport/src/client.ts`. B is equally capable but implies a **second
  toolchain + an IPC boundary** (the §12 "optional P2P sidecar") and a ~9-minute cold
  build — cost worth paying only if a concrete need arises (e.g. a Rust daemon, or
  isolating the native WebRTC stack from the Node event loop).
- Neither needed STUN or manual ICE plumbing on loopback; both relied on host candidates
  in the SDP. **NAT traversal is the real open question**, not the library choice.

Implications for the **Phase 0 relay (§5)**:
- The relay's first job is **SDP/ICE signaling** — exactly what the throwaway
  `signaling.ts` shim stands in for. The relay needs a signaling surface that brokers an
  offer/answer + ICE exchange between a browser offerer and a daemon answerer. The spike's
  message shape (`{kind:"sdp",...}` / `{kind:"ice",...}`) is a reasonable starting contract.
- Because loopback hid NAT, the relay must also front **STUN/TURN** for real networks.

**Next spike: NAT/STUN traversal.** Re-run the A (and/or B) round-trip across two real
hosts behind NATs with a STUN server (and a TURN fallback), wiring full ICE candidate
exchange through the relay's signaling surface. That is the highest-value unknown left for
the P2P data path.

**Mycelium verdict: DROP for the data path.** Track C confirmed it *works* — two nodes
peered and a CADRE payload was delivered E2E-encrypted over the overlay — but it **cannot
give browsers a native mesh join** (§5): joining needs a native node (+ TUN for L3), and
its message API is a localhost control surface, not a browser transport. So it can't serve
CADRE's web/mobile clients, which is the whole point of the data path. Keep it only as a
possible *daemon↔daemon* relay-less fallback for future multi-machine scenarios with no
browser in the loop; not worth a deeper spike until such a use case is concrete.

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
