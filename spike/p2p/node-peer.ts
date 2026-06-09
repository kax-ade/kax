import nodeDataChannel from "node-datachannel";
import { WebSocket } from "ws";

const ws = new WebSocket("ws://127.0.0.1:9999");
const pc = new nodeDataChannel.PeerConnection("daemon", { iceServers: [] });

// Outbound signaling: forward our local SDP/ICE to the browser via the shim.
pc.onLocalDescription((sdp, type) => ws.send(JSON.stringify({ kind: "sdp", type, sdp })));
pc.onLocalCandidate((candidate, mid) => ws.send(JSON.stringify({ kind: "ice", candidate, mid })));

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
