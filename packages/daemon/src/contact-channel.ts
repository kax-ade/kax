import type { Viewer } from "@cadre/protocol";

/** Context delivered to an out-of-band approver. */
export interface ApprovalContext {
  sessionId: string;
  requestId: string;
  tool?: string;
  cwd?: string;
  vendor?: string;
}

/** An out-of-band approval answer. `approver` is synthetic (not a connected client). */
export interface ChannelDecision {
  decision: "allow" | "deny";
  approver: Viewer; // e.g. { userId: "humanlayer:alice@co", name: "Alice (Slack)" }
}

/** Routes an approval to an external destination (Slack/email via HumanLayer in prod). */
export interface ContactChannel {
  /** Resolve when an engineer responds, or undefined on timeout/error (leave pending). */
  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined>;
  /**
   * Optional: stop waiting because the request was resolved in-app first, or the daemon gave up.
   *
   * Takes **both** ids, because an adapter `requestId` is only unique within its session: keyed by
   * `requestId` alone, resolving one session's `r-1` cancels another session's, and a channel keeping
   * one pending map per id loses the first of two identically-named requests entirely.
   */
  cancel?(sessionId: string, requestId: string): void;
}

/** Key for the (sessionId, requestId) pair. NUL separator — see the daemon's escalationKey. */
function pendingKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

/** In-memory ContactChannel for tests/dev: records requests; the test resolves them. */
export class InMemoryContactChannel implements ContactChannel {
  readonly requests: ApprovalContext[] = [];
  readonly canceled: string[] = [];
  private readonly pending = new Map<string, (d: ChannelDecision | undefined) => void>();

  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined> {
    this.requests.push(ctx);
    return new Promise((resolve) => this.pending.set(pendingKey(ctx.sessionId, ctx.requestId), resolve));
  }

  cancel(sessionId: string, requestId: string): void {
    this.canceled.push(requestId);
    this.settle(sessionId, requestId, undefined);
  }

  /**
   * Test helper: deliver an out-of-band answer for a pending request. `sessionId` is only needed when
   * two sessions raised the same `requestId`, which is exactly the case the composite key exists for.
   */
  answer(requestId: string, decision: "allow" | "deny", approver: Viewer, sessionId?: string): void {
    const request = this.requests.find((r) =>
      r.requestId === requestId && (sessionId === undefined || r.sessionId === sessionId));
    if (request) this.settle(request.sessionId, requestId, { decision, approver });
  }

  wasRequested(requestId: string): boolean {
    return this.requests.some((r) => r.requestId === requestId);
  }

  private settle(sessionId: string, requestId: string, decision: ChannelDecision | undefined): void {
    const key = pendingKey(sessionId, requestId);
    const resolve = this.pending.get(key);
    if (!resolve) return;
    this.pending.delete(key);
    resolve(decision);
  }
}
