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
  /** Optional: stop waiting because the request was resolved in-app first. */
  cancel?(requestId: string): void;
}

/** In-memory ContactChannel for tests/dev: records requests; the test resolves them. */
export class InMemoryContactChannel implements ContactChannel {
  readonly requests: ApprovalContext[] = [];
  readonly canceled: string[] = [];
  private readonly pending = new Map<string, (d: ChannelDecision | undefined) => void>();

  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined> {
    this.requests.push(ctx);
    return new Promise((resolve) => this.pending.set(ctx.requestId, resolve));
  }

  cancel(requestId: string): void {
    this.canceled.push(requestId);
    const resolve = this.pending.get(requestId);
    if (resolve) {
      this.pending.delete(requestId);
      resolve(undefined);
    }
  }

  /** Test helper: deliver an out-of-band answer for a pending request. */
  answer(requestId: string, decision: "allow" | "deny", approver: Viewer): void {
    const resolve = this.pending.get(requestId);
    if (resolve) {
      this.pending.delete(requestId);
      resolve({ decision, approver });
    }
  }

  wasRequested(requestId: string): boolean {
    return this.requests.some((r) => r.requestId === requestId);
  }
}
