import type { MachineFenceRow } from "./store.js";

/**
 * F1 — cross-host identity fencing (bundled-daemon design §15).
 *
 * A state dir copied onto a second host (restored backup, cloned VM, synced home dir)
 * gives both hosts the same machine keypair and `machineId`. No local check can see
 * across hosts, so the relay is the only place the two writers can be ordered.
 *
 * The lease is a pair: `fenceEpoch`, a counter in the daemon's state dir bumped on every
 * start, and `writerId`, a random minted per daemon process. The epoch alone is not
 * enough — both hosts copied the same counter, so their epochs collide — and the writer
 * id alone is not enough, because it carries no order. Together they give last-writer-wins
 * with exactly one writer admitted at a time.
 *
 * Split of authority, which is what makes this sound without machine-scoped auth on the
 * archive HTTP routes:
 *   - the mark may only be **raised** by a claim over the machine-authenticated uplink
 *     socket (`live.ts`, principal kind "machine"),
 *   - HTTP archive writes only **present** the lease they already hold and are compared
 *     against the stored mark; they never advance it.
 *
 * Premise: the comparison reads authoritative state. Both stores read the primary and
 * neither caches, so a claim committed on one relay node is visible to the next HTTP
 * verdict on any node. Serving these reads from a lagging replica would silently reopen
 * the window this closes.
 */

export type FenceState = Pick<MachineFenceRow, "fenceEpoch" | "writerId">;
export type PresentedLease = { fenceEpoch: number; writerId?: string };

/**
 * `claimed` — the claim takes the lease (strictly newer, or nothing held it yet).
 * `held`    — the same process re-presenting its own lease; a reconnect must not be
 *             locked out, which is why refusing a second concurrent uplink outright is
 *             the wrong design (§15).
 * `fenced`  — a lower epoch, or an equal epoch from a different process.
 */
export function decideFenceClaim(current: FenceState, claim: { fenceEpoch: number; writerId: string }): "claimed" | "held" | "fenced" {
  if (claim.fenceEpoch > current.fenceEpoch) return "claimed";
  if (claim.fenceEpoch < current.fenceEpoch) return "fenced";
  if (current.writerId === undefined) return "claimed"; // epoch 0 sentinel, or a pre-F1 row
  return current.writerId === claim.writerId ? "held" : "fenced";
}

/**
 * `holder`     — the presented lease is the one on record: allow.
 * `ahead`      — strictly newer than anything ever claimed, i.e. a lease whose claim has
 *                not reached the relay yet (a daemon that has just started, or one whose
 *                uplink is partitioned). **Not** treated as proof of being the writer: the
 *                data-writing routes refuse it as *not yet established* and the daemon
 *                retries. Allowing it would let a partitioned second host write alongside
 *                the holder indefinitely, since an HTTP write never raises the mark.
 * `stale`      — an older epoch: the loser of a fence. Refuse, terminally.
 * `not-holder` — the current epoch, but a different process claimed it (two hosts copied
 *                one counter file, so epochs collide). Refuse, terminally.
 */
export function verifyPresentedLease(current: FenceState, presented: PresentedLease): "holder" | "ahead" | "stale" | "not-holder" {
  if (presented.fenceEpoch > current.fenceEpoch) return "ahead";
  if (presented.fenceEpoch < current.fenceEpoch) return "stale";
  if (current.writerId === undefined || current.writerId === presented.writerId) return "holder";
  return "not-holder";
}

/** Two distinct writer ids seen for one machine id — the duplicate-identity signature. */
export function isDuplicateIdentity(current: FenceState, presented: PresentedLease): boolean {
  return current.writerId !== undefined
    && presented.writerId !== undefined
    && current.writerId !== presented.writerId;
}
