# NAT/STUN/TURN traversal spike — findings

Decision record for the Phase 4 NAT traversal question (DESIGN.md §9). Spike design:
`2026-06-10-nat-traversal-spike-design.md`. Task-by-task plan:
`docs/superpowers/plans/2026-06-10-nat-traversal-spike.md`. Complete evidence log
(server setup, dry runs, both passes from both sides, teardown):
`spike/p2p/nat-notes.md`.

**Disposition:** `spike/p2p/` is **kept** until Phase 4 planning begins, then deleted.
All code is throwaway; the deliverable is this document.

**Redaction:** same rules as `nat-notes.md` — `<PC1_PUBLIC_IP>` (PC1's public IP) and
`<PC2_HOTSPOT_IP>` (PC2's public IP on the mobile hotspot) are redacted; the spike
server's IP (`<SPIKE_SERVER_IP>`) is intentionally not. The server was fully torn down after
the spike (services stopped, spike TURN credentials revoked, stock coturn config
restored — nat-notes.md "Task 7").

**Status (2026-06-10):**
- ❌→✅ **Pass 1 — STUN direct: FAIL (explained).** Signaling delivered everything both
  ways; ICE never connected. Best explanation: endpoint-dependent (symmetric) CGNAT on
  the mobile side — inference, not measurement (see caveats).
- ✅ **Pass 2 — forced TURN relay: PASS.** Real CADRE `session.list` round-trip across
  two real NATs, browser leg through coturn, both sides logging the same selected pair.
- ⏭️ **Task 6 — NAT classification: skipped** deliberately to keep PC2's mobile-hotspot
  window short. Consequence: the Pass 1 explanation is inference (caveated below).

Per the design's success criteria — *"Pass 1 fails with an explained cause (Pass 3) and
Pass 2 succeeds"* — **the spike succeeds in substance, with one acknowledged deviation
from the letter**: the explained cause comes from cross-side inference (journal-proven
candidate delivery + working UDP + instant relay success), not from the prescribed Pass 3
NAT classification, which was skipped. The §5 TURN fallback is the proven reliability
answer either way.

**Topology (actual):** PC1 = this Windows dev machine running the node-datachannel
daemon peer (`node-peer.ts`) behind its office/home NAT. PC2 = a macOS laptop running
real Chrome (`client.html`), moved onto a **China Telecom 5G mobile hotspot** (carrier
CGNAT) for the measurement passes — proven on a different network by a `stun-check`
returning a different srflx IP (`<PC2_HOTSPOT_IP>` vs `<PC1_PUBLIC_IP>`). Public server
`<SPIKE_SERVER_IP>` (Ubuntu 24.04, Alibaba Cloud) ran the token-gated signaling shim (:9999)
and coturn (STUN+TURN on :3478, relay range 49160–49200). No ZeroTier interface on PC2,
so no overlay shortcut was possible. Earlier same-machine dry runs (nat-notes.md
"Task 3") validated the server infra first — TURN allocation worked first try, relay
range confirmed open end-to-end.

---

## Pass 1 — STUN direct

**Verdict: FAIL (explained).** Both peers used `stun:<SPIKE_SERVER_IP>:3478` only. The
signaling exchange completed in both directions, but the ICE connectivity checks never
succeeded — no data channel, no round-trip.

| Dimension | Result |
| --- | --- |
| Signaling | ✅ Offer, answer, and all candidates relayed both ways (journal-proven below). |
| Candidate gathering | ✅ PC1: 4 host + srflx `<PC1_PUBLIC_IP>`. PC2 browser: 2 mDNS-masked host + srflx `<PC2_HOTSPOT_IP>`. |
| ICE connectivity | ❌ Never connected. No `channel open` (browser) / no `data channel received` (PC1) after >30 s. |
| Round-trip | ❌ Not reached. |
| Explanation | **Inference:** endpoint-dependent (symmetric) CGNAT on the mobile side — the hotspot's srflx maps to a different public port per remote destination, so the advertised srflx↔srflx pair can never validate. |

**Evidence (observed).** PC2 page log, complete — it stops at `answer applied`:

```
[client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478"] relayOnly=false
[client] offer sent
[client] answer applied
```

PC1's node-peer received the offer, answered, and gathered its candidates — then
nothing (the crucial absence: no `data channel received` line ever appeared):

```
[node-peer] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478"]
[node-peer] connected to signaling, waiting for offer
[node-peer] offer applied → answering
[node-peer] local candidate: a=candidate:1 1 UDP 2122317823 10.241.7.169 60824 typ host
[node-peer] local candidate: a=candidate:2 1 UDP 2122317567 192.168.193.106 60824 typ host
[node-peer] local candidate: a=candidate:3 1 UDP 2122317311 172.28.208.1 60824 typ host
[node-peer] local candidate: a=candidate:4 1 UDP 2122317055 172.23.128.1 60824 typ host
[node-peer] local candidate: a=candidate:5 1 UDP 1686109183 <PC1_PUBLIC_IP> 60824 typ srflx raddr 0.0.0.0 rport 0
```

**Were the browser's candidates actually delivered to PC1?** Yes — the signaling shim
journal (captured before teardown) shows the full Pass 1 exchange relayed at 14:24:19,
including PC2's two mDNS-masked host candidates and its srflx; per the journal's
peer-count lines, the only other connected peer at that moment was PC1's node-peer:

```
Jun 10 14:24:19 [signaling] relay: {"kind":"sdp","type":"offer","sdp":"v=0\r\no=- 1409723876930328039 2 IN IP4 127.
Jun 10 14:24:19 [signaling] relay: {"kind":"sdp","type":"answer","sdp":"v=0\r\no=rtc 2863641268 0 IN IP4 127.0.0.1\
Jun 10 14:24:19 [signaling] relay: {"kind":"ice","candidate":"a=candidate:5 1 UDP 1686109183 <PC1_PUBLIC_IP> 60824
Jun 10 14:24:19 [signaling] relay: {"kind":"ice","candidate":"candidate:1186350537 1 udp 2113937151 9c8ec380-9879-4
Jun 10 14:24:19 [signaling] relay: {"kind":"ice","candidate":"candidate:1028951087 1 udp 2113939711 c1a1fdbc-ebd8-4
Jun 10 14:24:19 [signaling] relay: {"kind":"ice","candidate":"candidate:3716283809 1 udp 1677729535 <PC2_HOTSPOT_IP>
```

(Excerpt; the journal also shows PC1's other four candidates relayed in the same
second — see nat-notes.md for the full block.)

**Why we believe it's symmetric CGNAT on the mobile side.** Supporting evidence:

- UDP per se works from the hotspot — the gate `stun-check` succeeded (srflx obtained).
- The **identical** browser/peer/server combination connected immediately in Pass 2 —
  only the *direct* path is broken.
- In Pass 2 the relay reached **PC1's srflx** as the remote side of the selected pair,
  i.e. PC1's NAT validated fine once the far end had a stable address — pointing at the
  hotspot side's mapping behavior, not PC1's NAT.
- Endpoint-dependent mapping for UDP is common on Chinese carrier 5G CGNAT.

**Caveats:** this is **inference, not measurement**. Task 6 (NAT classification from
both networks) was deliberately skipped to keep the hotspot window short, and no
`chrome://webrtc-internals` candidate-pair table was captured. The explanation is the
most consistent with all observed evidence, but the NAT type was not directly measured.

---

## Pass 2 — forced TURN relay

**Verdict: PASS.** PC1's node-peer ran with STUN+TURN credentials; the browser was
forced to relay-only (`iceTransportPolicy: "relay"`). The data channel opened and a real
CADRE `session.list` → `session.list.result` round-trip completed across both real NATs,
with the browser leg through coturn. Time-to-connect felt **immediate** — no retries, no
waiting, in sharp contrast to Pass 1's >30 s of silence on the same networks.

| Dimension | Result |
| --- | --- |
| ICE connectivity | ✅ Connected immediately. |
| Round-trip | ✅ `session.list` → `session.list.result` (the real CADRE protocol message). |
| Selected pair (browser) | `local=[relay <SPIKE_SERVER_IP>:49173] remote=[srflx <PC1_PUBLIC_IP>:45086]` |
| Selected pair (PC1) | local = srflx `<PC1_PUBLIC_IP>:45086`, remote = relay `<SPIKE_SERVER_IP>:49173` — the exact mirror. |
| Relay evidence | ✅ Browser's local candidate is `relay` on `<SPIKE_SERVER_IP>:49173` (inside the 49160–49200 range) — data demonstrably flowed through coturn. |

**Evidence (observed).** PC2 page log, complete:

```
[client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478","turn:<SPIKE_SERVER_IP>:3478"] relayOnly=true
[client] offer sent
[client] answer applied
[client] channel open → sending {"type":"session.list"}
[client] ✅ reply received: {"type":"session.list.result","sessions":[]}
[client] ✅ selected pair: local=[relay <SPIKE_SERVER_IP>:49173] remote=[srflx <PC1_PUBLIC_IP>:45086]
```

PC1's node-peer (key lines; the TURN credential prints as `***` because the harness
masks it in the config echo):

```
[node-peer] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478","turn:cadrespike:***@<SPIKE_SERVER_IP>:3478"]
[node-peer] connected to signaling, waiting for offer
[node-peer] offer applied → answering
[node-peer] local candidate: a=candidate:5 1 UDP 1686109183 <PC1_PUBLIC_IP> 45086 typ srflx raddr 0.0.0.0 rport 0
[node-peer] local candidate: a=candidate:6 1 UDP 8387327 <SPIKE_SERVER_IP> 49192 typ relay raddr 0.0.0.0 rport 0
[node-peer] data channel received
[node-peer] ✅ command received: {"type":"session.list"}
[node-peer] reply sent: {"type":"session.list.result","sessions":[]}
[node-peer] ✅ selected pair: {"local":{"address":"<PC1_PUBLIC_IP>","port":45086,"type":"srflx",...},"remote":{"address":"<SPIKE_SERVER_IP>","port":49173,"type":"relay",...}}
```

Both sides agree on the same candidate pair: browser-relay (`<SPIKE_SERVER_IP>:49173`) ↔
PC1-srflx (`<PC1_PUBLIC_IP>:45086`). Only the browser was forced to relay; PC1's own
relay allocation (49192) went unused for the selected pair — expected, since the
browser-side relay leg is what the pass proves.

---

## Comparison

| Pass | Round-trip | Selected pair | Explanation | Verdict |
| --- | --- | --- | --- | --- |
| 1. STUN direct | ❌ never connected | none (ICE checks never succeeded) | Symmetric/endpoint-dependent CGNAT on the mobile side (inference; classification skipped) | **FAIL (explained)** |
| 2. TURN forced | ✅ `session.list` → result, immediate | browser `relay <SPIKE_SERVER_IP>:49173` ↔ PC1 `srflx <PC1_PUBLIC_IP>:45086`, mirrored on both sides | Relay gives the hostile NAT a stable address; coturn carried the data | **PASS** |

Per the design: Pass 1 failed with an explained cause and Pass 2 passed → **spike
succeeds**; the §9 connectivity model's fallback path is proven where its primary path
was genuinely defeated.

---

## Operational findings

Harness/ops lessons that inform the Phase 4 implementation and the Phase 0 relay
runbook (full detail in `spike/p2p/nat-notes.md`):

- **node-datachannel prebuilt binaries are Node-major-sensitive.** Install was smooth on
  Node 22 (PC1, and the earlier P2P spike) but on Node 25 (PC2) the native module failed
  to load until `npm rebuild node-datachannel`. Pin/document the supported Node major
  for the Phase 4 daemon dependency.
- **node-datachannel `PeerConnection` is single-use.** A spent peer that receives a new
  offer crashes (`libdatachannel error ... Got a remote candidate without ICE
  transport`). The Phase 4 adapter must create a fresh `PeerConnection` per connection
  attempt, never re-offer onto an old one.
- **A blind-broadcast signaling channel is a hazard.** The shim relays every message to
  every connected peer; during Pass 2 three peers were connected (a stale tab + the
  spent Pass 1 node-peer + the live one), and the spent peer crashed on the relayed
  Pass 2 offer. The evidence stayed uncontaminated (journal shows exactly one answer),
  but a real signaling surface needs per-pair channels/rooms, and runbooks need "close
  old tabs and kill old node-peers before the next pass."
- **GC keep-alive matters with node-datachannel.** `stun-check.ts` initially failed
  because V8 collected the `PeerConnection` ~2 ms after creation (nothing referenced it
  after `createDataChannel()`); gathering died silently. Fix: keep a live reference for
  the whole gathering window. Watch for this pattern in any fire-and-forget WebRTC code.
- **coturn behind cloud 1:1 NAT needs `external-ip=public/private`.** On Alibaba Cloud
  the public IP is not on any NIC; without the `external-ip` mapping, relay candidates
  would advertise the private address.
- **`npx serve` clean-URLs drop query strings.** serve@14 301s `/client.html` →
  `/client` and discards `?...` params, silently falling back to defaults. Use
  `--no-clean-urls` or extensionless paths in any runbook that hands a human a URL.
- **Dry runs against the real server were worth it.** The same-machine relay-forced run
  (Task 3) proved TURN allocation and the 49160–49200/udp relay range end-to-end before
  any hotspot time was spent; both real-NAT passes then ran without server-side changes.

---

## Recommendation

**(a) Does §9's connectivity model hold? YES — validated, with a confidence shift.**
Direct-when-possible + TURN-fallback is exactly what reality required: the direct
srflx↔srflx path was defeated by a real carrier CGNAT, and the TURN fallback carried the
real protocol round-trip immediately on the same networks. The shift: on hostile CGNAT —
increasingly common (mobile hotspots/tethering, CGNAT'd ISPs) — **TURN is not an edge
case but a primary path**. Phase 4 must treat the TURN configuration as first-class
(always provisioned, always in the ICE server list), not as an optional extra that
operators bolt on later.

**(b) Phase 0 relay implications.** Beyond brokering SDP/ICE (the shim's job, already
identified by the P2P spike), the relay must:
- **Provision TURN credentials** to both peers — either long-term credentials it
  manages, or (better) per-session ephemeral credentials (coturn's REST-API/HMAC
  mechanism), since handing out a shared long-term secret to every client doesn't scale
  or revoke cleanly.
- **Co-locate or pair with a coturn** in the deployment story: the relay and the TURN
  server are operationally one unit (same box or same trust domain), and the spike's
  coturn config (lt-cred, `external-ip` for cloud 1:1 NAT, a bounded relay port range)
  is the starting runbook.
- **Scope signaling to one peer-pair per channel** (proper rooms/sessions, addressed
  messages). The blind-broadcast shim's 3-peer incident — a spent peer crashing on
  another pair's offer — is the concrete failure mode that discipline prevents.

**(c) Anything else to spike before Phase 4? No new spike required for the transport
itself.** The data path (P2P spike) and traversal (this spike) are both validated on
the chosen stack. Two items to carry forward as notes, not blockers:
- **TURN-over-TCP/TLS:443** for UDP-blocked networks (corporate firewalls) — untested
  here (the hotspot allowed UDP); a Phase 4 hardening item on the coturn config, not a
  feasibility question.
- **NAT classification telemetry** (the skipped Task 6) — nice-to-have diagnostics for
  "why did this peer end up on relay?", not a prerequisite. Phase 4 can log the selected
  candidate pair (both sides already know how, per this harness) and infer from there.
- **IPv6 — deliberately NOT a standalone spike (decided 2026-06-10).** Rationale: v6
  changes no architecture decision — Chrome and libdatachannel already gather v6
  candidates when interfaces have them, ICE auto-prefers a working v6 direct pair, and
  TURN already covers the failure case. The open question ("do our real networks have
  usable v6?") is environmental, best answered by Phase 4 telemetry or opportunistically:
  next time the two-network setup (e.g. the mobile hotspot) is available, re-run Pass 1
  unchanged and check the logs for v6 candidates / a v6 selected pair (~10 minutes, no
  new code). Why it's worth checking eventually: v6↔v6 goes direct where v4 CGNAT can't
  (mobile carriers — Chinese ones especially — have high v6 deployment), which is a
  **TURN-fleet cost-sizing input**, not a feasibility one.
- **Industry corroboration (context for the TURN-as-primary shift).** Telegram, WhatsApp,
  Signal, and Tailscale all run always-available relay fleets (Telegram's call relays,
  Tailscale's DERP over HTTPS/443) and treat direct P2P as an optimization over the relay
  floor — mobile↔mobile symmetric CGNAT is unsolved by hole punching everywhere, not just
  here. Two transferable notes: (1) relays-over-443 doubles as the UDP-blocked-network
  answer (the TURN-over-TLS item above); (2) **IP privacy** — a direct P2P pair reveals
  each peer's IP to the other, which is why Signal relays calls from non-contacts by
  default; CADRE's multi-human sessions should consider a "relay-only" privacy toggle
  when collaborators aren't mutually trusted (a §7/§10 design question for Phase 3/4,
  recorded here so it isn't lost).
