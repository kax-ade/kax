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
 */
export const PTY_GATED = TERMINAL_CAPABLE_VENDORS.length === 0;
