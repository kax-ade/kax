# NAT/STUN/TURN spike — running log

Throwaway infrastructure notes for the Phase 4 NAT traversal spike. Secrets are
redacted: `<TURN_PASS>` (TURN long-term credential), `<TOKEN>` (signaling shim
token), `<PC1_PUBLIC_IP>` (PC1's public IP). The server IP is intentionally not
redacted.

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

## Teardown reminders (Task 7)

- `systemctl stop cadre-signaling` (transient unit disappears on stop).
- `systemctl stop coturn && systemctl disable coturn`; restore
  `/etc/turnserver.conf.bak`; re-comment `TURNSERVER_ENABLED` if desired.
- `rm -rf /root/cadre-spike`; optionally `apt-get purge coturn nodejs`.
