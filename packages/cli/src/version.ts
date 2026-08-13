/**
 * The engine's own version, reported by `daemon.info` and used for the app/daemon skew warning
 * (bundled-daemon design §7.2). A constant rather than a `package.json` read: the packaged engine is
 * a single bundled file with no `package.json` beside it, and §6's `version.json` is generated from
 * this value at bundle time.
 *
 * This is *the product version*, not this package's: `cadre --version`, `cadre daemon status`, the
 * desktop app's Settings → About, and the Tauri bundle all print the same number, so it is kept
 * equal to `packages/client/src-tauri/tauri.conf.json` and that crate's `Cargo.toml`. `version.test.ts`
 * fails if any of the three drifts. See CONTRIBUTING.md § Versions for how it gets bumped.
 */
export const CADRE_VERSION = "0.1.0";
