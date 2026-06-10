# NAT/STUN/TURN Traversal Spike Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove the chosen Phase 4 data path (node-datachannel daemon ↔ Chrome browser) establishes an `RTCDataChannel` across two real NATs — directly via STUN, and through a forced TURN relay — carrying the CADRE `session.list` round-trip, then record findings.

**Architecture:** Reuse the `spike/p2p/` harness with parameterization: the signaling shim moves to a public server (token-gated, `0.0.0.0`), coturn on the same server provides STUN+TURN, `client.html`/`node-peer.ts` take signaling URL + ICE config from query params/env, and both sides log the **selected candidate pair** as evidence. PC1 (this Windows machine, NAT A) runs the daemon peer; PC2 (different network, NAT B) runs Chrome. Design: `docs/superpowers/specs/2026-06-10-nat-traversal-spike-design.md`.

**Tech Stack:** Node 22 + `tsx`, `ws`, `node-datachannel`, `puppeteer-core` (loopback regression only), coturn (Linux public server), Chrome on PC2.

**Spike posture:** Throwaway code (TDD prototype exemption). "Proof" per pass = observed round-trip transcript **plus** the logged selected candidate pair type (`srflx`/`relay`). A failed pass with an explained cause is a valid result.

**Execution-time parameters (provided by the human partner, never committed):**
- `<SERVER_IP>` — the public server's IP (or DNS name).
- `<SSH>` — how to reach it, e.g. `ssh user@<SERVER_IP>`.
- `<TOKEN>` — signaling shared secret; generate once: `openssl rand -hex 16`.
- `<TURN_PASS>` — coturn password for user `cadrespike`; generate: `openssl rand -hex 16`.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `spike/p2p/signaling.ts` | Modify | Bind `HOST` (default `127.0.0.1`), `PORT`, optional `TOKEN` gate. |
| `spike/p2p/client.html` | Modify | Read signaling/ICE/relayOnly from query params; log selected candidate pair via `getStats()`. |
| `spike/p2p/node-peer.ts` | Modify | Read signaling/ICE from env; log selected candidate pair. |
| `spike/p2p/verify-browser.mjs` | Modify | Pass env-driven query params through to `client.html`; longer timeout. |
| `spike/p2p/stun-check.ts` | Create | Probe: gather candidates against a STUN server, print srflx mapping (also the Pass 3 contingency tool). |
| `spike/p2p/nat-notes.md` | Create | Running log: server config, passes, candidate pairs observed. |
| `docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md` | Create | The decision record (kept). |

Run order for every pass: **signaling first, then node-peer, then the browser** (the browser fires its offer on page load; the shim relays only to already-connected peers). To retry a pass: restart node-peer, then reload the page.

---

## Task 1: Parameterize the harness (loopback-compatible)

**Files:**
- Modify: `spike/p2p/signaling.ts`
- Modify: `spike/p2p/client.html`
- Modify: `spike/p2p/node-peer.ts`
- Modify: `spike/p2p/verify-browser.mjs`
- Create: `spike/p2p/stun-check.ts`

All defaults preserve current loopback behavior, so the existing `npm run verify` flow keeps passing with no env set.

- [ ] **Step 1: Update the signaling shim (HOST/PORT/TOKEN)**

Replace `spike/p2p/signaling.ts` with:

```ts
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT ?? 9999);
const HOST = process.env.HOST ?? "127.0.0.1";
const TOKEN = process.env.TOKEN ?? "";

const wss = new WebSocketServer({ host: HOST, port: PORT });
const peers = new Set<WebSocket>();

wss.on("connection", (sock, req) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (TOKEN && url.searchParams.get("token") !== TOKEN) {
    console.log("[signaling] rejected connection (bad token)");
    sock.close(4001, "bad token");
    return;
  }
  peers.add(sock);
  console.log(`[signaling] peer connected (${peers.size} total)`);
  sock.on("message", (data) => {
    const text = data.toString();
    console.log(`[signaling] relay: ${text.slice(0, 80)}`);
    for (const other of peers) {
      if (other !== sock && other.readyState === WebSocket.OPEN) other.send(text);
    }
  });
  sock.on("close", () => {
    peers.delete(sock);
    console.log(`[signaling] peer disconnected (${peers.size} total)`);
  });
});

console.log(`[signaling] listening on ws://${HOST}:${PORT}${TOKEN ? " (token required)" : ""}`);
```

- [ ] **Step 2: Update the browser peer (query params + selected-pair logging)**

Replace `spike/p2p/client.html` with:

```html
<!doctype html>
<meta charset="utf-8" />
<title>cadre p2p spike — client</title>
<pre id="log"></pre>
<script type="module">
  const log = (m) => { document.getElementById("log").textContent += m + "\n"; console.log(m); };
  const q = new URLSearchParams(location.search);
  const signaling = q.get("signaling") ?? "ws://127.0.0.1:9999";
  const token = q.get("token") ?? "";
  const stun = q.get("stun");                       // e.g. stun:1.2.3.4:3478
  const turn = q.get("turn");                       // e.g. turn:1.2.3.4:3478
  const turnUser = q.get("turnUser") ?? "";
  const turnPass = q.get("turnPass") ?? "";
  const relayOnly = q.get("relayOnly") === "1";

  const iceServers = [];
  if (stun) iceServers.push({ urls: stun });
  if (turn) iceServers.push({ urls: turn, username: turnUser, credential: turnPass });

  log(`[client] config: signaling=${signaling} ice=${JSON.stringify(iceServers.map(s => s.urls))} relayOnly=${relayOnly}`);

  const ws = new WebSocket(signaling + (token ? `?token=${encodeURIComponent(token)}` : ""));
  const pc = new RTCPeerConnection({ iceServers, ...(relayOnly ? { iceTransportPolicy: "relay" } : {}) });
  const dc = pc.createDataChannel("cadre");

  async function logSelectedPair() {
    const stats = await pc.getStats();
    let pair;
    stats.forEach((s) => {
      if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.state === "succeeded" && s.nominated) pair = s;
    });
    if (!pair) { log("[client] no selected candidate pair found"); return; }
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    const fmt = (c) => c ? `${c.candidateType} ${(c.address ?? c.ip ?? "?")}:${c.port ?? "?"}` : "?";
    log(`[client] ✅ selected pair: local=[${fmt(local)}] remote=[${fmt(remote)}]`);
  }

  dc.onopen = () => {
    const cmd = { type: "session.list" };
    log("[client] channel open → sending " + JSON.stringify(cmd));
    dc.send(JSON.stringify(cmd));
  };
  dc.onmessage = (e) => { log("[client] ✅ reply received: " + e.data); logSelectedPair(); };

  pc.onicecandidate = (e) => {
    if (e.candidate) ws.send(JSON.stringify({ kind: "ice", candidate: e.candidate.candidate, mid: e.candidate.sdpMid }));
  };

  ws.onopen = async () => {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ kind: "sdp", type: "offer", sdp: offer.sdp }));
    log("[client] offer sent");
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.kind === "sdp" && msg.type === "answer") {
      await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      log("[client] answer applied");
    } else if (msg.kind === "ice") {
      await pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.mid });
    }
  };
</script>
```

- [ ] **Step 3: Update the daemon peer (env-driven ICE + selected-pair logging)**

Replace `spike/p2p/node-peer.ts` with:

```ts
import nodeDataChannel from "node-datachannel";
import { WebSocket } from "ws";

const SIGNALING = process.env.SIGNALING ?? "ws://127.0.0.1:9999";
const TOKEN = process.env.TOKEN ?? "";
const STUN = process.env.STUN; // e.g. stun:1.2.3.4:3478
const TURN = process.env.TURN; // e.g. turn:cadrespike:<TURN_PASS>@1.2.3.4:3478

const iceServers: string[] = [];
if (STUN) iceServers.push(STUN);
if (TURN) iceServers.push(TURN);

console.log(
  `[node-peer] config: signaling=${SIGNALING} ice=${JSON.stringify(iceServers.map((s) => s.replace(/:[^:@]+@/, ":***@")))}`,
);

const ws = new WebSocket(SIGNALING + (TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : ""));
const pc = new nodeDataChannel.PeerConnection("daemon", { iceServers });

const logSelectedPair = () => {
  const anyPc = pc as unknown as { getSelectedCandidatePair?: () => unknown };
  if (typeof anyPc.getSelectedCandidatePair === "function") {
    console.log("[node-peer] ✅ selected pair:", JSON.stringify(anyPc.getSelectedCandidatePair()));
  } else {
    console.log("[node-peer] (getSelectedCandidatePair not available — use the browser-side stats as evidence)");
  }
};

// Outbound signaling: forward our local SDP/ICE to the browser via the shim.
pc.onLocalDescription((sdp, type) => ws.send(JSON.stringify({ kind: "sdp", type, sdp })));
pc.onLocalCandidate((candidate, mid) => {
  console.log(`[node-peer] local candidate: ${candidate.slice(0, 90)}`);
  ws.send(JSON.stringify({ kind: "ice", candidate, mid }));
});

// The browser is the offerer and creates the channel; we receive it.
pc.onDataChannel((dc) => {
  console.log("[node-peer] data channel received");
  dc.onMessage((msg) => {
    console.log("[node-peer] ✅ command received:", msg);
    const cmd = JSON.parse(String(msg));
    if (cmd.type === "session.list") {
      const reply = { type: "session.list.result", sessions: [] };
      dc.sendMessage(JSON.stringify(reply));
      console.log("[node-peer] reply sent:", JSON.stringify(reply));
      logSelectedPair();
    }
  });
});

ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.kind === "sdp" && msg.type === "offer") {
    pc.setRemoteDescription(msg.sdp, "offer"); // triggers onLocalDescription(answer)
    console.log("[node-peer] offer applied → answering");
  } else if (msg.kind === "ice") {
    pc.addRemoteCandidate(msg.candidate, msg.mid);
  }
});

ws.on("open", () => console.log("[node-peer] connected to signaling, waiting for offer"));
```

- [ ] **Step 4: Update the verifier to pass query params (loopback + dry-run reuse)**

In `spike/p2p/verify-browser.mjs`, replace the line

```js
const pageUrl = pathToFileURL(resolve("client.html")).href;
```

with:

```js
const params = new URLSearchParams();
if (process.env.SIGNALING) params.set("signaling", process.env.SIGNALING);
if (process.env.TOKEN) params.set("token", process.env.TOKEN);
if (process.env.STUN) params.set("stun", process.env.STUN);
if (process.env.TURN) params.set("turn", process.env.TURN);
if (process.env.TURN_USER) params.set("turnUser", process.env.TURN_USER);
if (process.env.TURN_PASS) params.set("turnPass", process.env.TURN_PASS);
if (process.env.RELAY_ONLY) params.set("relayOnly", process.env.RELAY_ONLY);
const qs = params.toString();
const pageUrl = pathToFileURL(resolve("client.html")).href + (qs ? `?${qs}` : "");
```

and replace `const deadline = Date.now() + 10_000;` with `const deadline = Date.now() + 25_000;` (TURN allocation + relayed ICE is slower than loopback). Also change the final wait so the selected-pair line (logged right after the reply) is captured — replace the `while` loop body's success break with:

```js
  if (lines.some((l) => l.includes("selected pair"))) { ok = true; break; }
  if (lines.some((l) => l.includes("reply received"))) { ok = true; /* keep looping briefly for the pair line */ }
```

(Keep `VERIFY: PASS` keyed on `ok` exactly as before.)

- [ ] **Step 5: Add the STUN probe**

Create `spike/p2p/stun-check.ts`:

```ts
// Gathers ICE candidates against one STUN server and prints the srflx mapping.
// Usage: STUN=stun:<SERVER_IP>:3478 npx tsx stun-check.ts
import nodeDataChannel from "node-datachannel";

const STUN = process.env.STUN ?? "stun:stun.l.google.com:19302";
console.log(`[stun-check] probing via ${STUN}`);

const pc = new nodeDataChannel.PeerConnection("probe", { iceServers: [STUN] });
pc.onLocalCandidate((candidate) => {
  if (candidate.includes("srflx")) console.log(`[stun-check] ✅ srflx: ${candidate}`);
});
pc.onGatheringStateChange((state) => {
  if (state === "complete") {
    console.log("[stun-check] gathering complete");
    process.exit(0);
  }
});
pc.createDataChannel("probe"); // triggers gathering

setTimeout(() => {
  console.log("[stun-check] ❌ timeout — no gathering completion (STUN unreachable?)");
  process.exit(1);
}, 10_000);
```

Add to `spike/p2p/package.json` scripts: `"stun-check": "tsx stun-check.ts"`.

- [ ] **Step 6: Loopback regression — prove nothing broke**

From `spike/p2p/` in three shells (no env vars set):
1. `npm run signaling` → expect `[signaling] listening on ws://127.0.0.1:9999` (no token note)
2. `npm run node-peer` → expect `config: signaling=ws://127.0.0.1:9999 ice=[]` then `connected to signaling`
3. `npm run verify` → expect the page log to show the round-trip reply **and** a `selected pair: local=[host ...]` line, then `VERIFY: PASS`.

Kill all three afterward. If the selected-pair line says `prflx` instead of `host` on loopback, that is fine — record it, the assertion is only that a pair is logged.

- [ ] **Step 7: Token regression**

1. `TOKEN=secret123 npm run signaling` → expect `(token required)`
2. `npm run node-peer` (no TOKEN) → signaling logs `rejected connection (bad token)`
3. `TOKEN=secret123 npm run node-peer` → `connected to signaling`
4. Kill both.

- [ ] **Step 8: Commit**

```bash
git add spike/p2p/signaling.ts spike/p2p/client.html spike/p2p/node-peer.ts spike/p2p/verify-browser.mjs spike/p2p/stun-check.ts spike/p2p/package.json
git commit -m "feat(spike): parameterize p2p harness for cross-NAT runs"
```

---

## Task 2: Public server setup (coturn + signaling shim)

All commands run on the public server over `<SSH>`. Record every deviation in `spike/p2p/nat-notes.md` (created in this task).

- [ ] **Step 1: Install coturn**

```bash
sudo apt-get update && sudo apt-get install -y coturn
turnserver --version   # expect a 4.x version line
```

(Non-Debian distro: use its package manager; record the difference.)

- [ ] **Step 2: Configure coturn**

Generate `<TURN_PASS>` locally (`openssl rand -hex 16`). Write `/etc/turnserver.conf` (back up the original first: `sudo cp /etc/turnserver.conf /etc/turnserver.conf.bak`):

```
listening-port=3478
fingerprint
lt-cred-mech
user=cadrespike:<TURN_PASS>
realm=cadre-spike
min-port=49160
max-port=49200
no-cli
```

If the server is a cloud instance behind 1:1 NAT (public IP not on the NIC — check with `ip addr` vs the known public IP), add:

```
external-ip=<SERVER_IP>
```

On Debian/Ubuntu also ensure the service is enabled to start: check `/etc/default/coturn` and uncomment `TURNSERVER_ENABLED=1` if that file exists.

- [ ] **Step 3: Open firewall ports and start coturn**

Open: `3478/udp`, `3478/tcp`, `49160-49200/udp`, and the signaling port `9999/tcp`. The mechanism depends on the host (ufw: `sudo ufw allow 3478 && sudo ufw allow 49160:49200/udp && sudo ufw allow 9999/tcp`; cloud security group: console/CLI). Record what was needed.

```bash
sudo systemctl restart coturn && sudo systemctl status coturn --no-pager
sudo ss -lunp | grep 3478   # expect turnserver listening
```

- [ ] **Step 4: Verify STUN from PC1**

On PC1, from `spike/p2p/`:

```bash
STUN=stun:<SERVER_IP>:3478 npm run stun-check
```

Expected: `✅ srflx: ...` containing PC1's **public** IP (NAT A's mapping), then `gathering complete`. If timeout: the firewall/UDP path to 3478 is broken — fix before proceeding.

- [ ] **Step 5: Deploy the signaling shim on the server**

```bash
mkdir -p ~/cadre-spike && cd ~/cadre-spike
node --version    # need >= 20 for tsx; if too old, install via nvm/nodesource and record it
npm init -y && npm install ws tsx typescript
```

From PC1, copy the shim: `scp spike/p2p/signaling.ts <user>@<SERVER_IP>:~/cadre-spike/`.
On the server (inside tmux/screen or with `nohup` so it survives the SSH session):

```bash
cd ~/cadre-spike && HOST=0.0.0.0 TOKEN=<TOKEN> npx tsx signaling.ts
```

Expected: `[signaling] listening on ws://0.0.0.0:9999 (token required)`.

- [ ] **Step 6: Verify signaling reachability from PC1**

On PC1 (any dir):

```bash
node -e "const ws=new (require('ws'))('ws://<SERVER_IP>:9999?token=<TOKEN>'); ws.on('open',()=>{console.log('OPEN');process.exit(0)}); ws.on('close',(c)=>{console.log('CLOSED',c);process.exit(1)}); ws.on('error',(e)=>{console.log('ERR',e.message);process.exit(1)})"
```

Expected: `OPEN`. Also verify a bad token is rejected (same command, wrong token → `CLOSED 4001`).
(Run from `spike/p2p/` if `ws` isn't resolvable globally — it's installed there.)

- [ ] **Step 7: Start nat-notes.md and commit**

Create `spike/p2p/nat-notes.md` recording: coturn version, the config used (with `<TURN_PASS>` redacted), firewall mechanism, whether `external-ip` was needed, Node version on the server, and the Step 4/6 results.

```bash
git add spike/p2p/nat-notes.md
git commit -m "feat(spike): coturn + public signaling setup log for NAT spike"
```

---

## Task 3: Dry run from PC1 (validates infra before involving PC2)

Both peers on PC1, but signaling + TURN on the public server. This validates the full server path; it does NOT test NAT traversal (both peers share NAT A, so the direct pass will pick host↔host — expected).

- [ ] **Step 1: Relay-forced dry run (proves TURN allocation end-to-end)**

On PC1, two shells from `spike/p2p/`:

Shell A:
```bash
SIGNALING=ws://<SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SERVER_IP>:3478 TURN=turn:cadrespike:<TURN_PASS>@<SERVER_IP>:3478 npm run node-peer
```

Shell B:
```bash
SIGNALING=ws://<SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SERVER_IP>:3478 TURN=turn:<SERVER_IP>:3478 TURN_USER=cadrespike TURN_PASS=<TURN_PASS> RELAY_ONLY=1 npm run verify
```

Expected: `VERIFY: PASS` with the page log showing `selected pair: local=[relay ...]` — the browser side relayed through coturn. If ICE fails: check coturn logs (`sudo journalctl -u coturn -n 50`) for allocation errors (bad credentials → `401`; firewall → no allocation requests at all).

- [ ] **Step 2: Plain dry run (signaling sanity, host pair expected)**

Same two commands without `RELAY_ONLY=1` and without the TURN params. Expected: PASS, selected pair `host` or `srflx` (both peers behind the same NAT — either is fine here).

- [ ] **Step 3: Record dry-run results in nat-notes.md and commit**

```bash
git add spike/p2p/nat-notes.md
git commit -m "feat(spike): dry-run TURN relay + signaling via public server"
```

---

## Task 4: Pass 1 — STUN direct across two NATs (with PC2)

PC2 = the second PC on a different network (not on ZeroTier). A human is needed at PC2 (or remote-control it).

- [ ] **Step 1: Bootstrap PC2**

On PC2: install Node 22+ if absent; get `spike/p2p/` there (either `git clone <repo>` or copy the directory); run `npm install` in `spike/p2p/`. Chrome must be installed.

- [ ] **Step 2: Start the daemon peer on PC1**

From `spike/p2p/` on PC1:

```bash
SIGNALING=ws://<SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SERVER_IP>:3478 npm run node-peer
```

Expected: `connected to signaling, waiting for offer`.

- [ ] **Step 3: Open the client on PC2**

On PC2, serve the page (avoids any `file://` oddities): from `spike/p2p/` run `npx serve .` and open in Chrome:

```
http://localhost:3000/client.html?signaling=ws://<SERVER_IP>:9999&token=<TOKEN>&stun=stun:<SERVER_IP>:3478
```

(`npx serve` prints its port; adjust if not 3000.)

Expected on-page log, in order: `offer sent` → `answer applied` → `channel open → sending {"type":"session.list"}` → `✅ reply received: ...` → `✅ selected pair: local=[srflx ...] remote=[srflx ...]` (either side may show `prflx` — also a direct pair; record exactly what it says).

Expected on PC1: `✅ command received` → `reply sent` → the selected-pair log line, plus `local candidate:` lines that include a `srflx` candidate.

- [ ] **Step 4: Record Pass 1 verbatim in nat-notes.md**

Copy both transcripts (PC1 terminal + PC2 page log) into `spike/p2p/nat-notes.md` under `## Pass 1 — STUN direct`. Note both NAT environments (e.g. "home fiber router" / "office network") as far as known.

**If Pass 1 FAILS** (no reply within ~30s, ICE stuck): do not debug ad hoc — go to Task 6 (contingency), then return here to re-test only if the contingency suggests a fixable cause.

- [ ] **Step 5: Commit**

```bash
git add spike/p2p/nat-notes.md
git commit -m "feat(spike): pass 1 STUN direct NAT-to-NAT result"
```

---

## Task 5: Pass 2 — forced TURN relay across two NATs

Run this even if Pass 1 succeeded — the fallback must be proven independently.

- [ ] **Step 1: Restart the daemon peer on PC1 (with TURN creds)**

```bash
SIGNALING=ws://<SERVER_IP>:9999 TOKEN=<TOKEN> STUN=stun:<SERVER_IP>:3478 TURN=turn:cadrespike:<TURN_PASS>@<SERVER_IP>:3478 npm run node-peer
```

- [ ] **Step 2: Reload the client on PC2 with relayOnly**

```
http://localhost:3000/client.html?signaling=ws://<SERVER_IP>:9999&token=<TOKEN>&stun=stun:<SERVER_IP>:3478&turn=turn:<SERVER_IP>:3478&turnUser=cadrespike&turnPass=<TURN_PASS>&relayOnly=1
```

Expected: same round-trip, and `✅ selected pair: local=[relay <SERVER_IP-or-relay-addr>:...]` on the page log — the browser's side of the pair MUST be `relay`.

- [ ] **Step 3: Record Pass 2 verbatim in nat-notes.md and commit**

```bash
git add spike/p2p/nat-notes.md
git commit -m "feat(spike): pass 2 forced TURN relay result"
```

---

## Task 6: Contingency — NAT characterization (ONLY if Pass 1 failed)

Skip this task entirely if Pass 1 succeeded.

- [ ] **Step 1: Probe both networks**

On PC1 and on PC2 (PC2: `npx tsx stun-check.ts` works there too after `npm install`):

```bash
STUN=stun:<SERVER_IP>:3478 npm run stun-check
STUN=stun:stun.l.google.com:19302 npm run stun-check
```

Both succeed on both machines → STUN itself works; the failure is pairing (likely symmetric NAT: the port mapping differs per destination, so the srflx candidate advertised via the spike's coturn is wrong for the peer's traffic).

- [ ] **Step 2: Inspect Chrome's view on PC2**

Open `chrome://webrtc-internals` on PC2, re-run Pass 1, and record: candidate types gathered, candidate pairs attempted, and the ICE failure point.

- [ ] **Step 3: Check coturn's view**

`sudo journalctl -u coturn -n 100` on the server during a re-run: STUN binding requests arriving from both public IPs confirm reachability.

- [ ] **Step 4: Record the diagnosis in nat-notes.md and commit**

The diagnosis (e.g. "NAT A is symmetric — direct fails by design, TURN is mandatory for this topology") **is** the Pass 1 finding.

```bash
git add spike/p2p/nat-notes.md
git commit -m "feat(spike): NAT characterization for failed direct pass"
```

---

## Task 7: Teardown the server

- [ ] **Step 1: Stop and remove spike services**

On the server:

```bash
# stop the signaling shim (Ctrl-C in its tmux, or: pkill -f "tsx signaling.ts")
sudo systemctl stop coturn && sudo systemctl disable coturn
sudo mv /etc/turnserver.conf.bak /etc/turnserver.conf   # restore original config (removes the spike user)
rm -rf ~/cadre-spike
```

Close the firewall ports opened in Task 2 Step 3 (`3478`, `49160-49200/udp`, `9999/tcp`) via the same mechanism used to open them.

- [ ] **Step 2: Verify**

```bash
sudo ss -lunp | grep 3478 || echo "coturn down"
```

Expected: `coturn down`. From PC1, the Task 2 Step 6 reachability one-liner now fails (`ERR`).

- [ ] **Step 3: Record teardown in nat-notes.md** (no commit yet — Task 8 commits everything)

---

## Task 8: Findings doc + DESIGN.md updates

**Files:**
- Create: `docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md`
- Modify: `DESIGN.md` (§9 table area, §13 successor-risk bullet)
- Modify: `spike/p2p/nat-notes.md` (final state)

- [ ] **Step 1: Write the findings doc**

Create `docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md` with:
- Title + pointers to the design doc and `spike/p2p/nat-notes.md`; disposition line (spike code kept until Phase 4 planning, same as the P2P spike).
- A `## Pass 1 — STUN direct` section: verdict, the two NAT environments, the verbatim selected-pair lines + transcripts.
- A `## Pass 2 — TURN forced` section: same shape.
- (If run) a `## Contingency — NAT characterization` section with the diagnosis.
- A `## Comparison` table: pass × (round-trip ok? / selected pair / time-to-connect feel / notes).
- A `## Recommendation` section answering: does §9's connectivity model hold (direct-default + TURN-fallback)? What does the Phase 0 relay need beyond SDP/ICE relaying (TURN credentials provisioning?)? Is anything else worth spiking before Phase 4 implements the `ClientSocket` WebRTC adapter?

- [ ] **Step 2: Update DESIGN.md**

- §9: annotate the connectivity table (or add a line under it) with the validated result and a pointer to the findings doc, dated.
- §13: close or re-scope the "**Successor risk: NAT/STUN traversal**" text added on 2026-06-10 inside the resolved P2P bullet, pointing at the findings doc.

- [ ] **Step 3: Commit and report**

```bash
git add docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md DESIGN.md spike/p2p/nat-notes.md
git commit -m "docs: NAT/STUN/TURN spike findings; validate §9 connectivity model"
```

Summarize the verdict in the session: which pairs carried data, whether §9 holds, and what Phase 4 / Phase 0 should take from it.

---

## Notes for the implementer

- **Human-in-the-loop:** Tasks 4–5 need a person at PC2 (or remote access to it). Coordinate before starting; the daemon peer on PC1 must already be running when PC2's page loads.
- **One pass at a time:** the shim relays blindly between whoever is connected — never have more than one node-peer and one client page connected at once; restart node-peer between passes.
- **mDNS host candidates:** Chrome obfuscates host candidates as `*.local` (mDNS). Across NATs the daemon can't resolve them — harmless; srflx/relay pairs are the ones that matter. Don't chase `.local` resolution errors.
- **ZeroTier on PC1:** PC1's ZeroTier interface will appear among local candidates. PC2 has no ZeroTier route, so no pair can form on it — ignore it (but note it in nat-notes.md if it shows up in the selected pair, which would mean PC2 unexpectedly joined the overlay).
- **Secrets:** `<TOKEN>`/`<TURN_PASS>` live in shell env and `/etc/turnserver.conf` only. Redact them in nat-notes.md and the findings doc.
- **A failed pass is a valid result.** Record and move on per Task 6; don't burn the session forcing traversal through a hostile NAT.
