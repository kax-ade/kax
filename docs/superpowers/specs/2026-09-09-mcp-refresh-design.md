# Refreshing an MCP server from the MCP column

**Date:** 2026-09-09
**Status:** approved, not yet implemented

## The ask

The MCP server list should be able to refresh an MCP server.

The panel (`packages/client/src/components/McpPanel.tsx`) is read-only by an explicit decision
recorded in `packages/client/src/workbench/mcpPane.tsx:19-24`: the first cut showed what the
vendors report and nothing else, because "a button that cannot work is worse than none". This
spec retires half of that decision — one button that *does* work — and leaves the rest standing.

## What the vendors actually allow

Five facts from the tree, because the design is entirely determined by them:

| fact | where |
|---|---|
| codex can re-query the roster (`mcpServerStatus/list`), but only from its startup-notification handler | `crates/cadre-adapter/src/codex_app_server/adapter.rs:594` |
| claude has no MCP re-query and no reconnect control request | `crates/cadre-claude-sdk/src/wire.rs:248-393` |
| a T1 rebind restarts the CLI while `sessionId`, `conversationId`, the seq stream and the replay ring survive | `crates/cadre-daemon/src/rebind.rs:4-19` |
| `rebindTier` returns `null` for an unchanged target, so "rebind to myself" is a no-op rather than a restart | `packages/protocol/src/binding.ts:1594-1650` |
| client commands are fire-and-forget with a failure notice; a daemon refusal arrives as a transcript event, not as a resolved promise | `packages/client/src/store/controller.ts:1503` |

The last row is why the UI cannot send a refresh and branch on the answer. The affordance is
therefore chosen client-side from the vendor, the way `vendorCanSetModel` already decides whether
the model pill offers an in-place switch.

So "refresh" is two different acts sharing one button:

- **Re-query** — ask the vendor for the roster again. Real on codex, cheap, and it fixes nothing:
  a failed server stays failed, it is just *currently* failed rather than failed ten turns ago.
- **Restart** — tear the agent process down and resume the conversation on a new one, which
  re-reads MCP config and genuinely reconnects every server. Works on both vendors. Costs a
  restart, so it is bought with explicit consent.

## Design

### Protocol — `packages/protocol/src/commands.ts`, `binding.ts`

1. `session.mcp.refresh { sessionId, userId }` — ask the vendor for the roster again. A
   role-checked write, carrying `userId` for the reason `session.interrupt` does: re-querying
   someone else's session is a write, and over the relay the stamped identity wins.

2. `RebindTarget.restart?: boolean`, priced **T1** by `rebindTier`. This is the only new pricing
   rule. It exists because a rebind that changes nothing is priced `null` and does nothing, so a
   restart-in-place is currently inexpressible. Consent stays where the repo already enforces it:
   the tier is computed server-side and a client that has not sent `acceptTier: "T1"` is refused,
   so a UI that has not warned its user cannot cause a restart.

3. `vendorCanRequeryMcp(vendor)` beside `vendorCanSetModel` — `codex` true, `claude` false. The
   client reads this to decide which of the two affordances a row gets.

### Adapter — `crates/cadre-adapter`

`AgentSession::refresh_mcp()` with a default `Err(unsupported)`, following the trait's standing
idiom that presence *is* the capability advertisement (`types.rs:321-342`) — "a separate
advertisement is a thing that can disagree with the running process".

- **claude** inherits the default. There is nothing to override it with.
- **codex** overrides it by re-issuing `mcpServerStatus/list` through the harvest that
  `on_mcp_startup` already performs. That harvest is extracted so both callers share one path to
  `roster.apply_list` → `sink.emit(EventKind::McpStatus, snapshot)`. The thread-id polling loop
  (`MCP_LIST_THREAD_ID_POLLS`) stays for the startup caller; by refresh time the thread exists and
  the first poll succeeds. The existing `MCP_LIST_TIMEOUT` bound applies unchanged.

The refreshed roster reaches the panel the way every roster does: as an `mcp_status` event, which
`mcpStatusOf` folds by keeping the newest well-formed one. No new client-side merge.

### Daemon — `crates/cadre-daemon/src/ops.rs`, `rebind.rs`

- `session.mcp.refresh` → `refresh_mcp()` on the live session. A session whose adapter does not
  support it is refused with a reason naming restart as the remedy, on the session's own stream as
  an `error` — the crate's rule that a claim made in the numbered stream is corrected in the
  numbered stream.
- `to.restart` → the existing T1 path, unchanged except that a target carrying `restart` no longer
  short-circuits on a null tier. Everything the T1 path already guarantees continues to hold: one
  live binding per conversation (I1), no `session.lifecycle ended` while `State::rebinding` is set,
  and the requirement that the session be idle (or `interrupt: true`).

### Client — `McpPanel.tsx`, `controller.ts`, `i18n/catalogs/{en,zh-CN}/session.ts`

A control on each `ServerCard`, `aria-label` `Refresh <name>`, disabled while a refresh is in
flight and while there is no live session.

- **codex rows** send `session.mcp.refresh`. The vendor call is roster-wide, so the per-row
  spinner is presentational; the tooltip says the whole list is re-queried rather than implying a
  per-server call the vendor does not offer.
- **claude rows** read "Reconnect — restarts the agent" and open a confirmation stating that the
  agent process restarts and the conversation is preserved. On confirm they send
  `session.rebind { to: { restart: true }, acceptTier: "T1", interrupt: false }` — `interrupt`
  false for the reason `enterPtyMode` gives: interrupting a turn is a second destructive act that
  needs its own consent, and the daemon's refusal shows in the transcript.
- Both paths pass a `failure` notice to `send`, because a refresh that never left the client must
  say so; silence reads as a refresh that was ignored.
- The panel's `readOnly` footer string and the "read-only, on purpose" header in `mcpPane.tsx` are
  updated. They currently describe a decision this spec changes, and a comment that argues against
  the code beneath it is worse than no comment.

## Errors

| case | behaviour |
|---|---|
| no active session | the control is not rendered; the panel already says `session.mcp.noSession` |
| roster never reported (`status === undefined`) | no control — there is no row to attach one to |
| adapter cannot re-query | daemon refuses with a reason naming restart; the transcript carries it |
| restart requested mid-turn | the daemon's existing idle precondition refuses it; the reason reaches the transcript |
| command never reaches the wire | `send` returns false and the failure notice fires |
| re-query times out | bounded by the existing `MCP_LIST_TIMEOUT`; the roster is left as it was, since `apply_list` only replaces on a well-formed answer |

## Testing

Every case below must fail without the change — break the code, watch it go red, put it back.

- **Protocol**: `session.mcp.refresh` round-trips; `rebindTier` prices `restart: true` at T1, and
  still prices an otherwise-identical target `null` when `restart` is absent.
- **Adapter (Rust)**: codex's `refresh_mcp` emits a fresh `McpStatus` reflecting a roster changed
  since startup; claude's session returns the unsupported error rather than silently succeeding.
- **Daemon (Rust)**: a `restart` rebind preserves `conversationId` and emits no `ended` lifecycle;
  a refresh against a claude session produces the refusal event.
- **Client**: `McpPanel.test.tsx` — a codex row sends `session.mcp.refresh`; a claude row opens the
  dialog and sends the T1 rebind only after confirmation; the control is absent with no session.
  Assert the dialog closed before querying the page for roles (an open Radix dialog aria-hides it).
- **Scenario**: the MCP scenario in `registry.tsx` gains a codex and a claude session so the two
  affordances can be seen and screenshotted.

## Out of scope

- Adding, editing or removing an MCP server. That is a write to a vendor's config file, and
  `mcpPane.tsx` is right that it is a different feature.
- `needs-auth` login flows. Claude's live `/mcp` TUI owns that; CADRE has no channel to it.
- Enabling or disabling a server for a session without a restart. No vendor exposes it.
