# Track C — mycelium setup log

Throwaway log for the P2P spike's Track C. Goal: peer two local mycelium nodes and pass a
real CADRE payload (`{"type":"session.list"}`) across the overlay. Run on **Windows + mycelium 0.7.10**.

## Install (Windows, no admin)

Windows distribution is an MSI (`mycelium_installer.msi`). To avoid a system install /
elevation, extract it with an **administrative install** (no admin rights needed):

```bash
curl -sL -o mycelium_installer.msi \
  https://github.com/threefoldtech/mycelium/releases/download/v0.7.10/mycelium_installer.msi
msiexec //a mycelium_installer.msi //qn TARGETDIR="C:\path\to\extract"
# yields: PFiles64/Mycelium/mycelium.exe  +  System64/wintun.dll
```

`mycelium.exe --version` → `mycelium 0.7.10`. `wintun.dll` is only needed when a TUN
interface is created; with `--no-tun` it is not loaded.

## Run two nodes WITHOUT TUN (no admin / no wintun)

`--no-tun` skips the TUN interface (logs `WARN ... L3 functionality disabled`) but keeps
the **message subsystem** available — exactly what we need to test E2E delivery.

Gotchas hit (recorded as findings):
- mycelium runs **two** servers: HTTP API (`--api-addr`, default `127.0.0.1:8989`) **and**
  a JSON-RPC API (`--jsonrpc-addr`, default `127.0.0.1:8990`). Two local nodes must give
  **both** distinct, or the second node panics with `AddrInUse (os error 10048)`.
- mycelium's TCP listener binds `[::]` (IPv6). On Windows that socket is **not** dual-stack,
  so peering via `tcp://127.0.0.1:...` (IPv4) fails to connect — use `tcp://[::1]:...`.

Keys (each node needs its own identity):
```bash
mycelium generate-keys --key-file n1/priv_key.bin
mycelium generate-keys --key-file n2/priv_key.bin
mycelium inspect --key-file n2/priv_key.bin --json   # -> { publicKey, address (400::/7) }
```

Node 1 (listener):
```bash
mycelium --no-tun --disable-quic --disable-peer-discovery \
  -k n1/priv_key.bin -t 9651 --api-addr 127.0.0.1:8989
```
Node 2 (dials node 1 over IPv6 loopback; distinct api + jsonrpc ports):
```bash
mycelium --no-tun --disable-quic --disable-peer-discovery \
  -k n2/priv_key.bin -t 9652 --api-addr 127.0.0.1:8991 --jsonrpc-addr 127.0.0.1:8992 \
  --peers "tcp://[::1]:9651"
```

Peering confirmed:
- node2 log: `Connected to new peer ... [::1]:9651` → `Acquired route subnet=59b:244e:77d1:c030::/64`
- `mycelium --api-addr 127.0.0.1:8989 peers list` on node1 shows node2 as **Inbound / Alive**.

## Send a CADRE payload across the overlay

Receiver on node 2 (its address `5db:816e:80b:e565:b054:d6da:1014:fa9e`):
```bash
mycelium --api-addr 127.0.0.1:8991 message receive --timeout 60
```
Sender on node 1:
```bash
mycelium --api-addr 127.0.0.1:8989 message send \
  5db:816e:80b:e565:b054:d6da:1014:fa9e '{"type":"session.list"}' --wait --timeout 15
# -> {"id":"06efd0d30de93084"}
```
Node 2 received (exact payload, matching id + src/dst overlay addrs + pubkeys):
```json
{"id":"06efd0d30de93084",
 "srcIp":"59b:244e:77d1:c030:5032:ddce:3e30:34d9",
 "srcPk":"91974b09c88ca7f5099198b1deb033612701e265d8d7df7af26b483cc4d8a66a",
 "dstIp":"5db:816e:80b:e565:b054:d6da:1014:fa9e",
 "dstPk":"ea4739d55e4ab6b8e3230ba16900b2c0f4de1d99cd02bcd342f4e7eda6f6e607",
 "payload":"{\"type\":\"session.list\"}"}
```

## Observations

- **Install/runtime weight:** single ~5MB binary; runs fine in `--no-tun` mode with no
  admin and no kernel/TUN dependency for the message path. Full mesh **L3 routing** (the
  normal use) needs a TUN interface → admin + wintun on Windows; easier on Linux/macOS.
- **Message API is HTTP-local + a CLI client** over it; the node does the overlay routing
  and **E2E encryption** (per-node keypair; `srcPk`/`dstPk` in the envelope).
- **Browser-reach limitation (§5):** a web/mobile client **cannot natively join the mesh** —
  joining requires a native mycelium node (and TUN for real L3). The HTTP message API is a
  localhost control surface, not a browser-reachable transport. So mycelium cannot be the
  primary data path for browser/mobile CADRE clients regardless of this success.
