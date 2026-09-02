/**
 * Surfaces that are built but **deferred** - off in the product, reachable on request.
 *
 * A deferred feature is not deleted, for the same reason D9 kept the PTY adapter: the code and its
 * tests are the specification of what comes back, and deleting them makes re-enabling a rewrite.
 * It is not left on either, because a control on screen is a promise, and a half-finished one is
 * a promise the product will break. So it is gated here, in one place, on a name.
 *
 * Enabled per page load through `?features=a,b` on the URL. That is deliberately the *only* way:
 * not a setting, not a build flag. A setting would be a product surface for a thing the product
 * has decided not to offer yet, and a build flag cannot be flipped by an e2e spec that wants to
 * drive the deferred surface against the same bundle everything else runs. The unit suite mocks
 * this module instead.
 */
export type Feature =
  /**
   * The turn lock's *UI*: the "Keyboard free" / "Take the keyboard" row above the composer, and
   * the forced hand-over it confirms. The lock itself still runs - the daemon stamps every turn
   * with whoever holds it, `turn.acquire` and `turn.release` still work, and the transcript still
   * says who wrote what. What is deferred is asking a person to *manage* it: an advisory lease with
   * a countdown, presented to somebody who opened a chat to talk to an agent, read as a thing they
   * had to do before typing. It comes back with the multi-human collaboration pass that gives it a
   * reason to be looked at.
   */
  "turn-lock";

function requested(): Set<string> {
  // Guarded because this module is imported by components the unit suite renders in jsdom, where
  // `location.search` is `""`, and by nothing that runs without a `window` at all - but a module
  // that throws at import time over an environment detail is the wrong failure to hand a test.
  if (typeof window === "undefined") return new Set();
  const raw = new URLSearchParams(window.location.search).get("features") ?? "";
  return new Set(raw.split(",").map((name) => name.trim()).filter((name) => name !== ""));
}

/** Whether a deferred surface was asked for on this page load. */
export function isFeatureEnabled(feature: Feature): boolean {
  return requested().has(feature);
}
