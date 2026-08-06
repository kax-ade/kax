import { createHash } from "node:crypto";
import { createServer } from "node:http";

/**
 * A ~70-line RFC 6455 text-frame server, so the fake-daemon fixtures can speak the protocol without
 * importing anything from the workspace (§13.2 item 5). A fixture that depended on a built
 * `@cadre/transport` could not be trusted to fail for the reason a test claims.
 */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function serveMiniWebSocket(port, onMessage) {
  const sockets = new Set();
  const server = createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    const send = (value) => socket.write(encodeText(JSON.stringify(value)));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const frame = decodeFrame(buffer);
        if (frame === null) break;
        buffer = buffer.subarray(frame.size);
        if (frame.opcode === 0x8) {
          socket.end();
          break;
        }
        if (frame.opcode !== 0x1) continue;
        let parsed;
        try {
          parsed = JSON.parse(frame.payload.toString("utf8"));
        } catch {
          continue;
        }
        onMessage(parsed, send);
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}

function encodeText(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (maskKey) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
  return { opcode, payload, size: offset + length };
}
