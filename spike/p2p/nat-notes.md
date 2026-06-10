# NAT/STUN/TURN spike — running log

Throwaway infrastructure notes for the Phase 4 NAT traversal spike. Secrets are
redacted: `<TURN_PASS>` (TURN long-term credential), `<TOKEN>` (signaling shim
token), `<PC1_PUBLIC_IP>` (PC1's public IP), `<PC2_HOTSPOT_IP>` (PC2's public
IP on the mobile hotspot). The server IP is intentionally not redacted.

## Server

- Host: `<SPIKE_SERVER_IP>` (root SSH, key auth), Ubuntu 24.04 LTS, Alibaba Cloud.
- Cloud 1:1 NAT confirmed: the public IP is **not** on any NIC. `ip -4 addr`
  shows eth0 = `172.16.24.23/20` (plus a ZeroTier interface `192.168.193.151`
  and three docker bridges). So coturn needs `external-ip`.
- `ufw status` → `Status: inactive`; no firewall changes were needed.
- Ports used (no conflicts found): UDP/TCP 3478 (coturn), UDP 49160–49200
  (TURN relay range), TCP 9999 (signaling shim).
- Note: only 3478 and 9999 are *verified* open end-to-end so far; the TURN
  relay range 49160–49200/udp is unexercised until the forced-relay dry run —
  if relay allocation fails there, suspect the cloud security group first.
  *(Update: the relay range was exercised and verified in Task 3 — relay
  allocations on 49174 and 49190 carried traffic end-to-end first try.)*

## coturn (STUN + TURN)

- Installed via `apt-get install -y coturn` → version **4.6.1-1build4**.
  The Ubuntu package auto-starts the service on install.
- Backed up the stock config to `/etc/turnserver.conf.bak`, then wrote
  `/etc/turnserver.conf`:

  ```
  listening-port=3478
  fingerprint
  lt-cred-mech
  user=cadrespike:<TURN_PASS>
  realm=cadre-spike
  min-port=49160
  max-port=49200
  no-cli
  external-ip=<SPIKE_SERVER_IP>/172.16.24.23
  ```

  `external-ip` uses the `public/private` form because of the 1:1 NAT (eth0
  carries only the private 172.16.24.23).
- Uncommented `TURNSERVER_ENABLED=1` in `/etc/default/coturn`.
- `systemctl restart coturn` → `Active: active (running)`; `ss -lunp` shows
  `turnserver` bound to `172.16.24.23:3478` (and every other interface) plus
  the aux port 3479.

## Step 4 gate: STUN from PC1

First run **failed** (`❌ timeout — no gathering completion`) even though
`tcpdump -ni eth0 udp port 3478` on the server showed the Binding request
arriving from PC1 and the 100-byte response going back:

```
13:40:37.047458 IP <PC1_PUBLIC_IP>.52818 > 172.16.24.23.3478: UDP, length 40
13:40:37.048618 IP 172.16.24.23.3478 > <PC1_PUBLIC_IP>.52818: UDP, length 100
```

Root cause was **client-side**, not the server: with `initLogger("Debug")`,
node-datachannel showed `PeerConnectionWrapper::~PeerConnectionWrapper
Destructor called` ~2 ms after creation — V8 garbage-collected the
`PeerConnection` mid-gathering because nothing referenced `pc` after
`createDataChannel()` (the same failure reproduced against
`stun.l.google.com:19302`, confirming it wasn't our coturn). Fixed
`stun-check.ts` by referencing `pc` (a `pc.close()`) inside the timeout
callback so it stays reachable for the whole gathering window.

After the fix:

```
$ STUN=stun:<SPIKE_SERVER_IP>:3478 npm run stun-check
[stun-check] probing via stun:<SPIKE_SERVER_IP>:3478
[stun-check] ✅ srflx: a=candidate:5 1 UDP 1686109183 <PC1_PUBLIC_IP> 49639 typ srflx raddr 0.0.0.0 rport 0
[stun-check] gathering complete
(exit 0)
```

Gate **passed**.

## Signaling shim on the server

- Node was not installed; installed Node 22 via nodesource setup script →
  **v22.22.3** (npm 10.9.8).
- Deployed to `/root/cadre-spike`: `npm init -y && npm install ws tsx
  typescript`, then `scp`'d `spike/p2p/signaling.ts` from PC1.
- Started as a systemd transient unit. `npx` was skipped in favour of the
  direct tsx path (one less PATH variable inside systemd-run):

  ```
  systemd-run --unit=cadre-signaling \
    --setenv=HOST=0.0.0.0 --setenv=TOKEN=<TOKEN> \
    --working-directory=/root/cadre-spike \
    /root/cadre-spike/node_modules/.bin/tsx signaling.ts
  ```

- The transient unit has no `Restart=` and won't survive a reboot or crash;
  if `systemctl is-active cadre-signaling` fails, re-run the `systemd-run`
  command from this section.
- Verified: `systemctl is-active cadre-signaling` → `active`; `ss -lntp`
  shows node on `0.0.0.0:9999`; `journalctl -u cadre-signaling` shows
  `[signaling] listening on ws://0.0.0.0:9999 (token required)`.
- Logs live in the journal: `journalctl -u cadre-signaling`.

## Step 6 gate: signaling reachability from PC1

- Correct token: `ws://<SPIKE_SERVER_IP>:9999?token=<TOKEN>` → `OPEN` (exit 0).
- Wrong token → `CLOSED 4001`. Note the shim accepts the WS handshake first
  and *then* closes with 4001, so a client briefly sees `open` before the
  close; the gate test must wait for the `close` event, not exit on `open`.
- Server journal confirms both: `[signaling] peer connected (1 total)` /
  `peer disconnected (0 total)` for the good token and
  `[signaling] rejected connection (bad token)` for the bad one.

Gate **passed**.

## Task 3 — dry runs from PC1 (server infra validation)

Both peers ran on PC1 (node-peer answerer + headless-Chrome offerer), using
the public server for signaling and TURN. This validates the server infra
only — it does **not** test NAT traversal (both peers behind the same NAT).
Run order: node-peer first (the shim only relays to already-connected peers),
fresh node-peer per run (its PeerConnection is single-use).

### Run 1 — relay-forced (proves TURN allocation end-to-end)

Shell A (node-peer, background):

```
SIGNALING=ws://<SPIKE_SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SPIKE_SERVER_IP>:3478 \
  TURN=turn:cadrespike:<TURN_PASS>@<SPIKE_SERVER_IP>:3478 npm run node-peer
```

Shell B (verifier, after node-peer logged "connected to signaling"):

```
SIGNALING=ws://<SPIKE_SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SPIKE_SERVER_IP>:3478 \
  TURN=turn:<SPIKE_SERVER_IP>:3478 TURN_USER=cadrespike TURN_PASS=<TURN_PASS> \
  RELAY_ONLY=1 npm run verify
```

Verifier/page side:

```
  [page] [client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478","turn:<SPIKE_SERVER_IP>:3478"] relayOnly=true
  [page] [client] ✅ reply received: {"type":"session.list.result","sessions":[]}
  [page] [client] ✅ selected pair: local=[relay <SPIKE_SERVER_IP>:49190] remote=[srflx <PC1_PUBLIC_IP>:61402]
VERIFY: PASS — round-trip reply observed
```

node-peer side (key lines):

```
[node-peer] connected to signaling, waiting for offer
[node-peer] local candidate: a=candidate:5 1 UDP 1686109183 <PC1_PUBLIC_IP> 61402 typ srflx raddr 0.0.0.0 rport 0
[node-peer] local candidate: a=candidate:6 1 UDP 8387327 <SPIKE_SERVER_IP> 49174 typ relay raddr 0.0.0.0 rport 0
[node-peer] ✅ command received: {"type":"session.list"}
[node-peer] reply sent: {"type":"session.list.result","sessions":[]}
[node-peer] ✅ selected pair: local=[srflx <PC1_PUBLIC_IP>:61402] remote=[relay <SPIKE_SERVER_IP>:49190]
```

- **Relay range worked first try** — no coturn-journal digging or security
  group changes needed. The browser's selected local candidate is `relay`
  (`<SPIKE_SERVER_IP>:49190`, inside 49160–49200), proving data flowed through
  coturn; the node-peer also obtained its own relay allocation (49174).
- Only the browser was forced to relay (`RELAY_ONLY=1` →
  `iceTransportPolicy: "relay"`); the node-peer's selected local candidate is
  its srflx — expected, the relay leg on the browser side is what the run
  proves.

### Run 2 — plain (signaling sanity, no TURN)

Same commands minus `TURN`/`TURN_USER`/`TURN_PASS`/`RELAY_ONLY` (fresh
node-peer process):

```
  [page] [client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478"] relayOnly=false
  [page] [client] ✅ reply received: {"type":"session.list.result","sessions":[]}
  [page] [client] ✅ selected pair: local=[host :53406] remote=[host 10.241.7.169:50062]
VERIFY: PASS — round-trip reply observed
```

node-peer side: `✅ selected pair` = local `host 10.241.7.169:50062` /
remote `prflx 10.241.7.169:53406`. Host↔host on the LAN address is the
expected outcome for two peers on the same machine; the browser's local
candidate address is mDNS-masked (prints as `host :53406`), hence prflx on
the node side.

### Outcome / deviations

- Both runs **PASS** on the first attempt; no deviations from the plan, no
  retries, no server-side changes.
- Server infra (signaling shim, STUN, TURN incl. the 49160–49200/udp relay
  range) is validated; shim and coturn left running for Tasks 4–5.
- Cleanup confirmed: all node-peer/verify processes killed;
  `netstat -ano | grep 9999` shows only TIME_WAIT entries to the server, no
  local LISTENING on 9999.

## Tasks 4–5 — PC2 (browser offerer) side, across two real NATs

PC2 = a macOS laptop (Darwin 25.5, Node v25.9.0, Chrome) that normally sits
on the **same LAN as PC1** — confirmed by a LAN `stun-check` returning
`<PC1_PUBLIC_IP>` as its srflx address. To get a genuinely different NAT it
was switched to a **China Telecom 5G mobile hotspot** for the two measurement
passes only, then back. No ZeroTier interface on PC2 (`ifconfig` clean), so
no overlay shortcut was possible, per the design's topology requirement.

### PC2 setup friction (found on the LAN, before the hotspot window)

- **node-datachannel on Node 25:** `npm install` completed but the native
  module failed to load (`Cannot find module
  '../../../build/Release/node_datachannel.node'`). `npm rebuild
  node-datachannel` fixed it. Prebuilt-binary installs are only smooth on
  Node 22 (as on PC1); newer Node majors may need the rebuild.
- **`npx serve` drops query strings:** serve@14's clean-URLs feature 301s
  `/client.html` → `/client` and **discards `?...` params**, so the page
  silently fell back to `signaling=ws://127.0.0.1:9999 ice=[]`. Fix: open
  `/client?...` (no `.html`), or run `serve --no-clean-urls`. Worth
  remembering for any future runbook that hands a human a `client.html` URL.

### Hotspot gate (different-NAT proof)

```
[stun-check] ✅ srflx: a=candidate:4 1 UDP 1686109439 <PC2_HOTSPOT_IP> 21576 typ srflx raddr 0.0.0.0 rport 0
```

Public IP differs from the LAN run (`<PC1_PUBLIC_IP>`), and UDP to the STUN
server works from the hotspot.

### Pass 1 — STUN direct: FAIL (no connection)

Complete page log (PC1's node-peer was connected to signaling first):

```
[client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478"] relayOnly=false
[client] offer sent
[client] answer applied
```

Signaling worked end-to-end (PC1's answer applied), but ICE never connected:
no `channel open`, no further log lines after >30 s of waiting.
`chrome://webrtc-internals` was **not** captured and Task 6 NAT
classification was **skipped** — both to keep the hotspot window short.

### Pass 2 — forced TURN relay: PASS

PC1 restarted its node-peer with TURN creds; browser opened with
`relayOnly=1`. Complete page log:

```
[client] config: signaling=ws://<SPIKE_SERVER_IP>:9999 ice=["stun:<SPIKE_SERVER_IP>:3478","turn:<SPIKE_SERVER_IP>:3478"] relayOnly=true
[client] offer sent
[client] answer applied
[client] channel open → sending {"type":"session.list"}
[client] ✅ reply received: {"type":"session.list.result","sessions":[]}
[client] ✅ selected pair: local=[relay <SPIKE_SERVER_IP>:49173] remote=[srflx <PC1_PUBLIC_IP>:45086]
```

Relay allocation on 49173 (inside 49160–49200). A real CADRE
`session.list` round-trip across **two real NATs** with the browser leg
through coturn — the §5 TURN fallback is proven, this time with the peers on
genuinely different networks.

### PC2-side analysis of the Pass 1 failure

Most consistent explanation: the mobile side's **CGNAT is
endpoint-dependent (symmetric) for UDP**, common on Chinese carrier 5G. The
srflx candidate the browser learned via the STUN server maps to a different
public port for each remote destination, so the srflx↔srflx pair to PC1 can
never validate. Supporting evidence:

- UDP per se is fine on the hotspot (the gate stun-check succeeded).
- The identical browser/peer/server combination connected immediately in
  Pass 2 — only the *direct* path is broken.
- In Pass 2 the relay reached **PC1's srflx** (remote side of the selected
  pair), i.e. PC1's NAT validated fine once the far end had a stable
  address — pointing at the hotspot side's mapping behavior, not PC1's NAT.

Caveats for the findings doc: this is inference, not measurement — Task 6
(NAT classification) was skipped, no webrtc-internals candidate-pair table
was captured, and the PC1-side node-peer log for Pass 1 (did it receive the
browser's candidates? what did its checks show?) should be cross-checked
from the PC1 session before writing the final explanation.

## Teardown reminders (Task 7)

- `systemctl stop cadre-signaling` (transient unit disappears on stop).
- `systemctl stop coturn && systemctl disable coturn`; restore
  `/etc/turnserver.conf.bak`; re-comment `TURNSERVER_ENABLED` if desired.
- `rm -rf /root/cadre-spike`; optionally `apt-get purge coturn nodejs`.
