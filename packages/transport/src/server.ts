import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION,
  describeProtocolMismatch, isProtocolCompatible,
  type BinaryFrameHeaderMsg, type DaemonEventMsg,
} from "@cadre/protocol";
import { decodeBinaryFrame, encodeBinaryFrame, toBytes } from "./binary-frame.js";
import { decodeClientFrame, encodeFrame } from "./frame.js";
import type { SessionHost, ReplyContext } from "./host.js";

export interface TransportServerOptions {
  port?: number;
  onError?: (err: Error) => void;
  /**
   * When set, a connection must present this exact token in `client.hello` before any command
   * other than `daemon.info` is dispatched, and is closed if it has not done so within
   * {@link AUTH_DEADLINE_MS}.
   *
   * This is a *capability* protected by file permissions — the token lives in `daemon.lock`
   * alongside the daemon's other local state — not a boundary against an attacker already running
   * as this user, who can simply read that file. What it does remove is the class of caller that
   * can reach a loopback port but cannot read local files, notably a web page in a browser, and
   * another user on a shared machine. Relay-mode clients never see the lock file and have their
   * identity stamped by the relay, which is why the requirement is opt-in and lives here rather
   * than in the protocol.
   */
  requireToken?: string;
  /**
   * The protocol version this daemon speaks. Defaults to `PROTOCOL_VERSION`; injectable so the
   * gate is testable without shipping two builds.
   */
  protocolVersion?: string;
  /**
   * Refuse a `client.hello` that carries no `protocolVersion` at all.
   *
   * **Off by default, and that default is the compatibility promise.** Every client built before
   * `client.hello.protocolVersion` existed omits it; turning this on would lock them out on
   * upgrade, which is exactly the breaking change the gate exists to prevent. It is the lever for
   * a future release that has given clients time to adopt the field — flipping it is itself a
   * breaking change and gets a minor bump under §8.
   */
  requireProtocolVersion?: boolean;
  /** Extra browser origins allowed to open this loopback socket. */
  allowedOrigins?: readonly string[];
  /** Whether debug loopback HTTP origins (for Vite/Playwright) are accepted. */
  allowLoopbackHttpOrigin?: boolean;
}

/** How long a connection may stay unauthenticated before the server drops it. */
export const AUTH_DEADLINE_MS = 2_000;

/** Answerable before authentication: it is the adoption handshake, and publishes only ids,
 *  versions and paths. Everything else waits for the token. */
const PRE_AUTH_COMMANDS = new Set(["daemon.info"]);

export class TransportServer {
  private wss: WebSocketServer | undefined;
  private boundPort = 0;

  constructor(
    private readonly host: SessionHost,
    private readonly options: TransportServerOptions = {},
  ) {}

  get port(): number {
    return this.boundPort;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: this.options.port ?? 0 });
      this.wss = wss;
      wss.on("connection", (socket, request) => this.onConnection(socket, request));
      wss.on("error", (err) => this.options.onError?.(err));
      wss.once("error", reject);
      wss.once("listening", () => {
        const address = wss.address();
        if (address && typeof address === "object") this.boundPort = address.port;
        resolve();
      });
    });
  }

  private onConnection(socket: WebSocket, request?: { socket?: { remoteAddress?: string } }): void {
    const origin = (request as { headers?: { origin?: string } } | undefined)?.headers?.origin;
    if (!originAllowed(origin, this.options)) {
      socket.close();
      return;
    }
    const connectionId = randomUUID();
    const daemonVersion = this.options.protocolVersion ?? PROTOCOL_VERSION;
    const required = this.options.requireToken;
    let authenticated = required === undefined && this.options.requireProtocolVersion !== true;
    let closing = false;
    let unsubscribe: (() => void) | undefined;
    let authTimer: ReturnType<typeof setTimeout> | undefined;
    const retire = (): void => {
      if (closing) return;
      closing = true;
      if (authTimer) clearTimeout(authTimer);
      unsubscribe?.();
      unsubscribe = undefined;
    };
    const sendToSocket = (event: DaemonEventMsg) => {
      if (closing || (!authenticated && event.type !== "daemon.protocol.mismatch")) return;
      try {
        socket.send(encodeFrame(event));
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    };
    const sendBinaryToSocket = (header: BinaryFrameHeaderMsg, payload: Uint8Array) => {
      if (!authenticated || closing) return;
      try {
        socket.send(encodeBinaryFrame(header, payload), { binary: true });
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    };
    const ctx: ReplyContext = {
      connectionId,
      // From the accepted socket, once, before any frame is read — so it describes the connection
      // rather than anything the peer went on to claim. The server binds loopback today, which makes
      // this true of every connection it accepts; it is measured rather than assumed because that
      // bind address is one option away from changing, and a capability gated on locality must not
      // quietly become ungated when it does.
      local: isLoopbackAddress(request?.socket?.remoteAddress),
      reply: sendToSocket,
      replyBinary: sendBinaryToSocket,
      // This is the one path where a binary frame is genuinely bytes on the wire — the relay's
      // re-encodes to base64 inside the sealed envelope. See ReplyContext.rawBinary.
      rawBinary: true,
      // `ws` reports what it has queued but not flushed. This is what lets a host notice a
      // subscriber falling behind on a stream it cannot ask to be re-sent.
      bufferedBytes: () => socket.bufferedAmount ?? 0,
    };
    // `requireProtocolVersion` also makes the hello mandatory. Without this, turning the flag on
    // would refuse a client that declares the wrong version while letting through one that declares
    // none by never saying hello at all — a gate you can walk around is not a gate. It has no
    // effect while the flag is off, which is the default and the compatibility promise.
    // A connection can start authenticated and introduce its identity later.
    let helloSeen = false;
    // Whether the host has already been told about this connection. With no token required,
    // `authenticated` starts true and commands flow before any hello — so a connection can attach
    // (the host caching `anon-…` as its identity) and only introduce itself afterwards. That hello is
    // the first, but it is not a handshake as far as the host is concerned: there is a stale cached
    // identity to correct, and skipping it would leave the wrong name in everybody else's roster.
    let dispatchedAny = false;

    /** Say both versions and the remedy, then close with a code no network failure produces. */
    const refuse = (clientVersion: string): void => {
      const reason = describeProtocolMismatch(daemonVersion, clientVersion);
      sendToSocket({
        type: "daemon.protocol.mismatch",
        daemonVersion, clientVersion, reason, hint: PROTOCOL_MISMATCH_HINT,
      });
      retire();
      // RFC 6455 caps the close reason at 123 *bytes*, and `clientVersion` is peer-supplied — a
      // multibyte version string would sail past the limit under a `.slice()` on characters and
      // make `ws.close()` throw out of this message handler. The event above carries the full text
      // regardless, so truncating hard here costs nothing.
      try {
        socket.close(PROTOCOL_MISMATCH_CLOSE_CODE, truncateUtf8(reason, 123));
      } catch (err) {
        this.options.onError?.(err as Error);
        socket.close(PROTOCOL_MISMATCH_CLOSE_CODE);
      }
    };

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (closing) return;
      if (isBinary) {
        // Bulk payloads are for an established connection; an unauthenticated one is dropped in
        // silence, exactly as its text commands are.
        if (authenticated) this.onBinaryMessage(data, ctx);
        return;
      }
      const command = decodeClientFrame(String(data));
      if (!command) return;
      if (command.type === "client.hello") {
        if (required !== undefined && !constantTimeEquals(command.token, required)) {
          // Say nothing about why: a caller guessing tokens learns only that it was dropped.
          retire();
          socket.close();
          return;
        }
        // The version gate runs after the token check so a caller without the capability learns
        // nothing at all, not even which versions we speak.
        const clientVersion = command.protocolVersion;
        if (clientVersion === undefined) {
          // Grandfathered: pre-gate clients send no version. See requireProtocolVersion.
          if (this.options.requireProtocolVersion === true) { refuse("(none declared)"); return; }
        } else if (!isProtocolCompatible(daemonVersion, clientVersion)) {
          refuse(clientVersion);
          return;
        }
        const isHandshake = !helloSeen;
        helloSeen = true;
        authenticated = true;
        if (authTimer) clearTimeout(authTimer);
        // Transport owns socket->identity; the daemon reads it off ctx.
        ctx.identity = { userId: command.userId, name: command.name };
        unsubscribe ??= this.host.onEvent(sendToSocket);
        // Handed on unless it is a pure handshake — the opening hello of a connection the host has
        // never heard of. There is no cached identity to correct in that case, and every host treats
        // it as a no-op. Anything else is a *rename*: either a repeat hello, or a first hello from a
        // connection whose earlier commands already made the host cache an identity for it. Both need
        // to reach the host, or the rest of the room keeps seeing the stale name until the next attach.
        if (!isHandshake || dispatchedAny) this.host.handle(command, ctx);
        return;
      }
      if (!authenticated && !PRE_AUTH_COMMANDS.has(command.type)) return;
      dispatchedAny = true;
      this.host.handle(command, ctx);
    });
    socket.on("close", () => {
      retire();
      this.host.onDisconnect?.(connectionId);
    });
    socket.on("error", (err) => this.options.onError?.(err));
    if (authenticated) {
      unsubscribe = this.host.onEvent(sendToSocket);
    } else {
      authTimer = setTimeout(() => {
        retire();
        socket.close();
      }, AUTH_DEADLINE_MS);
    }
  }

  private onBinaryMessage(data: RawData, ctx: ReplyContext): void {
    const handleBinary = this.host.handleBinary;
    if (!handleBinary) return;
    const bytes = toBytes(data);
    if (!bytes) return;
    const frame = decodeBinaryFrame(bytes);
    if (!frame) return;
    handleBinary.call(this.host, frame, ctx);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const wss = this.wss;
      if (!wss) {
        resolve();
        return;
      }
      for (const client of wss.clients) client.close();
      wss.close(() => resolve());
    });
  }
}

function constantTimeEquals(left: string | undefined, right: string): boolean {
  const a = Buffer.from(left ?? "", "utf8");
  const b = Buffer.from(right, "utf8");
  const length = Math.max(a.length, b.length);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return timingSafeEqual(paddedA, paddedB) && a.length === b.length;
}

function originAllowed(origin: string | undefined, options: TransportServerOptions): boolean {
  if (origin === undefined) return true;
  const normalized = origin.trim().toLowerCase().replace(/\/$/, "");
  const allowed = new Set((options.allowedOrigins ?? ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"])
    .map((value) => value.trim().toLowerCase().replace(/\/$/, "")));
  if (allowed.has(normalized)) return true;
  if (options.allowLoopbackHttpOrigin !== false && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(normalized)) return true;
  return false;
}

/**
 * Is this peer address on this machine?
 *
 * IPv4 loopback is the whole `127.0.0.0/8` block, not just `127.0.0.1` — `127.0.0.2` is equally
 * local and a check for the one literal would misreport it. IPv6 loopback is `::1`, which Node also
 * reports v4-mapped as `::ffff:127.0.0.1` when a v6 socket accepts a v4 connection.
 *
 * An **absent** address is not local. `ws` leaves `remoteAddress` undefined for a socket that has
 * already been destroyed, and for an injected/fake request in a test; answering "local" to "I do not
 * know" would make the unknown case the permissive one, which is the wrong direction for a check
 * whose only job is to withhold a capability.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined || address === "") return false;
  if (address === "::1") return true;
  const v4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  const octets = v4.split(".");
  if (octets.length !== 4) return false;
  if (octets[0] !== "127") return false;
  return octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

const utf8 = new TextEncoder();

/** Cut a string to at most `maxBytes` of UTF-8, never splitting a code point. */
function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8.encode(value).byteLength <= maxBytes) return value;
  let out = "";
  let used = 0;
  // Iterating the string yields whole code points, so a surrogate pair is never halved.
  for (const char of value) {
    const size = utf8.encode(char).byteLength;
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}
