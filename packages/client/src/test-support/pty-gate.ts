import { TERMINAL_CAPABLE_VENDORS } from "@cadre/protocol";

/**
 * Whether terminal (pty) bindings are gated off, which for the Preview they are.
 *
 * ACP alignment design D9 removed the `pty` row from every vendor in `VENDOR_MODES`: the adapter
 * holds the paste-versus-submit timing heuristic and a fail-open approval hook, so Preview ships
 * without it. `TERMINAL_CAPABLE_VENDORS` is derived from that table, so it is empty exactly while
 * the gate is down and refills the moment a `pty` row returns.
 *
 * **The tests that use this are gated, not deleted, for the same reason the adapter is.** D9 is
 * explicit that "the code is retained, not deleted: re-enabling it is this one table row" — and a
 * suite that deleted its coverage would make that one-row change a rewrite instead. Every
 * `skipIf(PTY_GATED)` here is a test that passed before the gate and is expected to pass again
 * after it, unedited: restoring the row turns them all back on with no test edit at all.
 *
 * Derived rather than hard-coded `true` for that reason. A literal would have to be found and
 * flipped by whoever lifts the gate, and it would go on lying in the meantime if the table changed
 * underneath it.
 *
 * **This is not the gate the live-PTY e2e suite uses, deliberately.**
 * `packages/client/e2e/pty-live-sync.spec.ts` (issue #211) asks the daemon under test for
 * `daemon.info` and reads `claude/pty` out of the answer instead. Two reasons, and both are about
 * what the flag can be wrong about:
 *
 * 1. A *client* constant cannot say whether the daemon in front of it registered a pty adapter, and
 *    the client itself already treats a machine that advertises the pair as beating this table
 *    (`SpawnModeChoice.terminalAvailability`). So this flag being `true` does not mean a live suite
 *    has nothing to test.
 * 2. That suite is out of process and drives a **built** `cadre`, so the fact that decides whether it
 *    can run is `crates/cadred/src/adapters.rs::registrations()` — the other half of D9 — and reading
 *    the protocol constant would let the two disagree.
 *
 * These unit tests have the opposite problem and so take the opposite answer: they render components
 * with no daemon anywhere, so the constant is the only fact available and is also the whole of what
 * they assert against.
 */
export const PTY_GATED = TERMINAL_CAPABLE_VENDORS.length === 0;
