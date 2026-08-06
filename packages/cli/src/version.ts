/**
 * The engine's own version, reported by `daemon.info` and used for the app/daemon skew warning
 * (bundled-daemon design §7.2). A constant rather than a `package.json` read: the packaged engine is
 * a single bundled file with no `package.json` beside it, and §6's `version.json` is generated from
 * this value at bundle time.
 */
export const CADRE_VERSION = "0.0.0";
