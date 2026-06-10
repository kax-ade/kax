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
