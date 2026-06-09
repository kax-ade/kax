import { WebSocketServer, WebSocket } from "ws";

const PORT = 9999;
const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT });
const peers = new Set<WebSocket>();

wss.on("connection", (sock) => {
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

console.log(`[signaling] listening on ws://127.0.0.1:${PORT}`);
