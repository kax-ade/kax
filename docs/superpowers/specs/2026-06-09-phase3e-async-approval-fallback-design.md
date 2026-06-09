# Phase 3e — Async approval fallback (HumanLayer-ready) design

> Status: Design · Date: 2026-06-09 · Implements DESIGN.md §7 (Multi-Human, "Async fallback —
> HumanLayer pattern"). The deferred, lowest-priority Phase 3 subsystem. Builds on 3a (presence)
> and 3c (attributed, idempotent decisions). Ships the daemon mechanism + a pluggable
> `ContactChannel` seam with an in-memory fake; the real HumanLayer/Slack adapter is a follow-up.

## Summary

When a `permission_request` arrives and **no human is viewing** the session, the agent would
otherwise block indefinitely. 3e adds an out-of-band escalation: after a configurable grace
period, if the request is still unresolved and still unviewed, the daemon routes it to a
**`ContactChannel`** (Slack/email via HumanLayer in production). When an authorized engineer
responds out-of-band, the daemon injects their decision through 3c's idempotent resolution path,
attributed to the external approver, and the agent proceeds.

This spec ships the **daemon mechanism end-to-end against a `ContactChannel` interface**, plus an
**in-memory fake channel** for tests. The real HumanLayer SDK adapter and its inbound delivery
(webhook or polling) are explicitly a **follow-up behind the interface** — no external
credentials or network are introduced here. With no channel configured (the default), behavior is
exactly as today.

## Dependencies

This spec **assumes 3c and 3d are built** (consistent with the other Phase 3 specs):

- **3c** — attributed, idempotent permission decisions keyed by `requestId`, and the
  `approval_resolved` event. 3e reuses this: it requires 3c's decision-resolution logic to be
  callable as a shared method `resolveDecision({ sessionId, requestId, decision, scope, by })`.
  If 3c left that logic inlined in `decision(command, ctx)`, **3e extracts it** into
  `resolveDecision` (a small refactor) so both the client path and the external-injection path
  share one idempotent core.
- **3a** — presence/the connection registry, used to detect "no viewers."
- **3d** — roles exist; external injections **deliberately bypass** role checks (see below).

Independent of 3b (turn-lock).

## Locked decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Build scope | **Mechanism + pluggable `ContactChannel` + in-memory fake** | Fully testable now without external creds/network; honors DESIGN's "evaluate HumanLayer SDK rather than building from scratch" by designing the seam. The real adapter + inbound transport is a thin follow-up. |
| Trigger | **Grace delay, then escalate if still unresolved + unviewed** (default 30s) | Avoids paging an engineer when a viewer is about to look or responds quickly. If a viewer decides first, 3c's idempotent `requestId` resolution cancels the escalation. |
| Viewer detection | **Attached viewers from the 3a connection registry** | "No human viewing" = no connection attached to the session. A connected-but-unattached client is not a viewer. |
| External authorization | **Bypass 3d role checks; record the approver for audit** | The channel is a trusted, operator-configured path; the out-of-band approver is not a connected client with a role. Real authN of the channel is Phase 6. The decision is still attributed (audit) via 3c. |
| Default | **No channel configured = no escalation** | Production behavior is unchanged unless an operator wires a channel. |
| Scope of escalation | **App-managed sessions only** | Human-started mirrors are read-only and never emit actionable permission prompts to cadred. |

## Architecture

```
Session.pump → permission_request (session.event) ──▶ SessionManager emit-wrapper
        │ app-managed + channel configured?
        ▼
  record pending escalation { sessionId, requestId, tool } ; arm grace timer (30s)
        │
        │ (grace elapses)
        ▼
  resolved(requestId)? ── yes ─▶ drop (in-app decision already won)
        │ no
  hasViewers(sessionId)? ── yes ─▶ drop (a human is watching; let them decide)
        │ no
        ▼
  await contactChannel.requestApproval({ sessionId, requestId, tool, cwd, vendor })
        │
        ├─ ChannelDecision { decision, approver } ─▶ resolveDecision({ …, by: approver })  (3c: idempotent + approval_resolved)
        └─ undefined (timeout/error) ─▶ leave pending

Any resolveDecision(requestId)  ──▶ clear pending escalation timer + channel.cancel?(requestId)
```

The daemon is the authority. Transport is unchanged. Escalation state is per-request, in memory,
cleared on resolution or session stop.

## Component design

### Contact channel (`cadred`, new module `contact-channel.ts`)

```ts
import type { Viewer } from "@cadre/protocol";

export interface ApprovalContext {
  sessionId: string;
  requestId: string;
  tool?: string;
  cwd?: string;
  vendor?: string;
}

export interface ChannelDecision {
  decision: "allow" | "deny";
  approver: Viewer; // synthetic, e.g. { userId: "humanlayer:alice@co", name: "Alice (Slack)" }
}

export interface ContactChannel {
  /** Deliver the approval request out-of-band; resolve when an engineer responds, or
   *  resolve undefined on timeout/error (the daemon then leaves the prompt pending). */
  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined>;
  /** Optional: stop waiting because the request was resolved in-app first. */
  cancel?(requestId: string): void;
}
```

A test/dev `InMemoryContactChannel` implements this: it records each `requestApproval` call and
exposes helpers to resolve or deny a given `requestId`, plus `cancel`.

### Daemon (`cadred`, `SessionManager`)

- New deps on `SessionManagerDeps`: `contactChannel?: ContactChannel`, `escalationGraceMs?`
  (default `30_000`), and an injectable `scheduleTimeout?: (cb, ms) => () => void` (default
  `setTimeout`/`clearTimeout`, identical to 3b's pattern; if 3b is merged, reuse the same dep).
- Pending escalations: `private readonly escalations = new Map<string, { cancelTimer: () => void; channelCancel?: () => void }>()` keyed by `requestId`.
- **Detect:** in the per-session emit wrapper inside `register` (which already runs for every
  emitted event), when `contactChannel` is set and the event is a `permission_request` for an
  `app-managed` session, call `scheduleEscalation(sessionId, requestId, data)`.
- **`scheduleEscalation`:** arm the grace timer; store the cancel handle in `escalations`.
- **On timer fire (`escalate`):** if `isResolved(requestId)` → return; if `hasViewers(sessionId)`
  → return; otherwise `void this.runEscalation(...)` which `await`s
  `contactChannel.requestApproval(ctx)` and, on a `ChannelDecision`, calls
  `resolveDecision({ sessionId, requestId, decision, scope: "once", by: approver })`.
- **`resolveDecision`** (shared with 3c): performs the idempotent first-wins resolution
  (`respondPermission` + `emitApprovalResolved`), so an external decision and any in-app decision
  cannot double-resolve. External injection skips the 3d role/observer checks.
- **Cancel on resolution:** `resolveDecision` (or the resolved-set update) clears any pending
  escalation for that `requestId` — cancel the grace timer and call `channel.cancel?(requestId)`.
- **`hasViewers(sessionId)`:** true if any connection in the 3a registry is attached to the
  session.
- **Cleanup:** drop any pending escalations for a session in `stop(sessionId)`.

### Client / CLI

No new surface required. An external approval arrives as 3c's `approval_resolved`, attributed to
the synthetic approver (e.g. "Alice (Slack)"), so the transcript line and the prompt-collapse
render it automatically. (A "no viewers — will escalate in 30s" hint is deferred.)

### Wiring (`packages/cli/src/host.ts`)

`contactChannel` is left **undefined by default**, so production is unchanged. A real channel is
constructed only when an operator configures one; that construction — the HumanLayer SDK adapter
and its inbound webhook/poll delivery — is **out of scope** for this spec and documented as the
follow-up. Tests inject `InMemoryContactChannel` directly into `new SessionManager({...})`.

## Data flow (happy path)

1. An unattended app-managed session emits `permission_request` (`requestId: r-1`). No client is
   attached.
2. The daemon arms a 30s grace timer for `r-1`.
3. No viewer attaches or decides within 30s. The timer fires; `r-1` is unresolved and unviewed →
   the daemon calls `contactChannel.requestApproval({ sessionId, requestId: r-1, tool, … })`.
4. The channel delivers to Slack; an engineer approves. `requestApproval` resolves
   `{ decision: "allow", approver: { userId: "humanlayer:alice@co", name: "Alice (Slack)" } }`.
5. The daemon calls `resolveDecision` → the agent receives the approval and an `approval_resolved`
   event is emitted attributed to "Alice (Slack)". A late-attaching viewer replays it.
6. (Race) If a viewer had decided at second 10, `r-1` would already be resolved; at second 30 the
   escalation check sees `isResolved(r-1)` and never pages the channel.

## Testing strategy

- **Daemon (with `InMemoryContactChannel` + injected timer):**
  - zero viewers + grace elapsed → `requestApproval` is called; resolving it `allow` produces an
    attributed `approval_resolved` and forwards to the agent.
  - a viewer attached when the timer fires → `requestApproval` is **not** called.
  - an in-app decision before the grace elapses → escalation is canceled (`requestApproval` never
    called, or `cancel(requestId)` invoked) and the in-app decision stands.
  - external + in-app decisions are idempotent (exactly one resolution / one `approval_resolved`).
  - no `contactChannel` configured → no escalation ever scheduled.
  - escalation state is cleared on `stop`.
- All deterministic: injected `scheduleTimeout` + the fake channel; no network.

## Out of scope (future)

- **Real HumanLayer SDK adapter** and any concrete Slack/email channel.
- **Inbound delivery transport** (cadred HTTP webhook endpoint, or polling the channel/SDK) and
  its security.
- **Channel configuration/credentials schema** and per-session/per-machine channel routing.
- **Escalation chains / retries / reminders** (escalate to a second contact, re-notify).
- **Client "will escalate" hint** in the no-viewers empty state.
- Real **authentication of the channel** itself (Phase 6 hardening, DESIGN §10).

## Open questions

- Default grace period: 30s is a starting point; tune once a real channel exists.
- Should escalation re-check `hasViewers` continuously during the grace window (cancel as soon as
  a viewer attaches) or only at fire time? Interim: **check at fire time** (simpler; a viewer who
  attaches mid-window simply gets the prompt and their in-app decision cancels the escalation via
  idempotency).
- For a `deny` from the channel, do we distinguish "explicitly denied" from "no response/timeout"?
  Interim: a `ChannelDecision` is an explicit answer; `undefined` means no answer (leave pending).
