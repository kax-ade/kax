/**
 * A reference client for the raw-WebSocket protocol (`docs/relay-ws-protocol.md`).
 *
 * Small on purpose: it is what "a Go implementer reading only the envelope definition should be
 * able to write a client" looks like when the language happens to be TypeScript, and it is the
 * client `live-ws.test.ts` and `live-parity.test.ts` drive the relay with. Written *from the
 * document* rather than out of the server's own helpers — a client assembled from the server's code
 * agrees with it by construction, which is the one thing a wire test must not do. The single import
 * it shares with the server is the envelope codec, because that is the artifact under test.
 *
 * Not exported from `index.ts`: this is a test and documentation aid, not relay API.
 */
import { WebSocket } from "ws";
import { decodeEnvelope, encodeEnvelope, type RelayWsEnvelope } from "./ws-envelope.js";

export type RelayWsClose = { code: number; reason: string };

export class RawWsClient {
  /** Messages delivered and not yet consumed by a {@link next} waiter. */
  readonly received: RelayWsEnvelope[] = [];
  /** Resolves with the close code and reason. Every refusal on this protocol is a close. */
  readonly closed: Promise<RelayWsClose>;
  private readonly waiters: { match: (m: RelayWsEnvelope) => boolean; resolve: (m: RelayWsEnvelope) => void }[] = [];

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolve) =>
      socket.once("close", (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() })));
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) return; // the relay never sends binary; see §7 of the protocol document
      const envelope = decodeEnvelope(data.toString());
      if (!envelope) return;
      const waiting = this.waiters.findIndex((waiter) => waiter.match(envelope));
      if (waiting === -1) {
        this.received.push(envelope);
        return;
      }
      // Consumed by its waiter, so it does not also sit in `received`: a test asserting on what was
      // *not* delivered would otherwise see everything it had already awaited.
      const [waiter] = this.waiters.splice(waiting, 1);
      waiter?.resolve(envelope);
    });
  }

  static open(url: string): Promise<RawWsClient> {
    const socket = new WebSocket(url);
    return new Promise((resolve, reject) => {
      socket.once("open", () => resolve(new RawWsClient(socket)));
      socket.once("error", reject);
    });
  }

  send(envelope: RelayWsEnvelope): void {
    this.socket.send(encodeEnvelope(envelope));
  }

  /** Bypasses the codec, for the malformed-input cases the codec cannot express. */
  sendRaw(payload: string | Uint8Array): void {
    this.socket.send(payload);
  }

  /** The next message of this type, optionally matching this correlation id. */
  next<T = unknown>(type: string, id?: string): Promise<{ type: string; id?: string; data: T }> {
    return new Promise((resolve) => {
      const match = (m: RelayWsEnvelope): boolean => m.type === type && (id === undefined || m.id === id);
      const already = this.received.findIndex(match);
      if (already !== -1) {
        const [envelope] = this.received.splice(already, 1);
        resolve(envelope as { type: string; id?: string; data: T });
        return;
      }
      this.waiters.push({ match, resolve: resolve as (m: RelayWsEnvelope) => void });
    });
  }

  /** hello -> ready. A refusal never rejects here; it arrives as a close, so await {@link closed}. */
  async hello(token: string, id = "h"): Promise<{ kind: string; id: string }> {
    this.send({ type: "hello", id, data: { token } });
    return (await this.next<{ principal: { kind: string; id: string } }>("ready", id)).data.principal;
  }

  /** A `room` request and its ack, correlated by `id`. */
  async room(request: unknown, id: string): Promise<{ ok: boolean }> {
    this.send({ type: "room", id, data: request });
    return (await this.next<{ ok: boolean }>("ack", id)).data;
  }

  close(): void {
    this.socket.close();
  }
}
