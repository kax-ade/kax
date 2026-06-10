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
