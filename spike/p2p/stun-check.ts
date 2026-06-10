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
