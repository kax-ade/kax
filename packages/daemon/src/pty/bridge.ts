import type { PtyChannel } from "@cadre/adapter";
import type { DaemonEventMsg, PtyOutputMsg, PtySnapshotMsg } from "@cadre/protocol";
import { PtyRing } from "./ring.js";

/**
 * One PTY binding's terminal channel, as the daemon exposes it (design §7.2, §7.4).
 *
 * Three jobs, and deliberately no fourth:
 *
 * - **Fan out** terminal bytes to the connections that asked for them, and only those. `pty.output`
 *   is not broadcast like `session.event`: a chat-only view would receive several hundred kilobytes
 *   of escape sequences it will never render, at the rate an agent redraws a TUI. `pty.attach` is
 *   what makes a connection a subscriber.
 * - **Retain** a bounded window, so a late joiner gets a coherent screen ({@link PtyRing}).
 * - **Write** bytes to the PTY master. It does *not* decide who may: authorization is the
 *   {@link SessionManager}'s, because §7.2 R3 puts lease enforcement in `cadred` and a component
 *   that both holds the write handle and judges the writer is one refactor away from doing neither.
 *
 * Terminal *size* is fixed here for the life of the binding (§7.3), read from the channel rather
 * than from whatever a viewer asked for. There is no resize path: a size change is a new binding.
 */
export class PtyBridge {
  private readonly ring: PtyRing;
  private readonly subscribers = new Map<string, (event: DaemonEventMsg) => void>();
  private readonly unsubscribeChannel: () => void;
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly channel: PtyChannel,
    ringBytes?: number,
  ) {
    this.ring = new PtyRing(ringBytes);
    this.unsubscribeChannel = channel.onData((chunk) => this.onData(chunk));
  }

  get cols(): number {
    return this.channel.cols;
  }

  get rows(): number {
    return this.channel.rows;
  }

  /** The PTY child's pid, so the daemon can record the process it owns (§2.2 `live_session`). */
  get pid(): number {
    return this.channel.pid;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /**
   * Subscribe a connection and hand it the snapshot.
   *
   * The snapshot is sent *before* the subscription is recorded, so the client cannot receive a delta
   * that the snapshot does not already account for. Both steps are synchronous and PTY data arrives
   * from the event loop, so no chunk can land between them.
   */
  attach(connectionId: string, send: (event: DaemonEventMsg) => void): void {
    if (this.disposed) return;
    send(this.snapshot());
    this.subscribers.set(connectionId, send);
  }

  detach(connectionId: string): void {
    this.subscribers.delete(connectionId);
  }

  snapshot(): PtySnapshotMsg {
    const { bytes, seq, truncated } = this.ring.snapshot();
    return {
      type: "pty.snapshot",
      sessionId: this.sessionId,
      cols: this.cols,
      rows: this.rows,
      seq,
      dataB64: encode(bytes),
      truncated,
    };
  }

  /** Write keystrokes to the PTY master. The caller has already decided this writer may. */
  write(data: Uint8Array): void {
    if (this.disposed) return;
    this.channel.write(data);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeChannel();
    this.subscribers.clear();
  }

  private onData(chunk: Uint8Array): void {
    if (this.disposed) return;
    // An empty write is not output: it would consume a sequence number, cost a ring entry that no
    // byte cap can reclaim, and put an empty frame on every subscriber's wire.
    if (chunk.byteLength === 0) return;
    const seq = this.ring.append(chunk);
    const event: PtyOutputMsg = {
      type: "pty.output",
      sessionId: this.sessionId,
      seq,
      dataB64: encode(chunk),
    };
    // Snapshot the list: a send that throws (a socket closing mid-write) must not stop the others,
    // and a subscriber removed during the loop must not skip its neighbour.
    for (const [connectionId, send] of [...this.subscribers]) {
      try {
        send(event);
      } catch {
        this.subscribers.delete(connectionId);
      }
    }
  }
}

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function decodePtyInput(dataB64: string): Uint8Array {
  return new Uint8Array(Buffer.from(dataB64, "base64"));
}
