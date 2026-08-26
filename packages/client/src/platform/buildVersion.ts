/** Injected by `vite.config.ts`'s `define`, straight out of `src-tauri/tauri.conf.json`. */
declare const CADRE_APP_VERSION: string | undefined;

/**
 * The product version this bundle was built from.
 *
 * A Tauri window does not use this — `tauriPlatform.getAppVersion()` asks the runtime, which
 * reports the same `tauri.conf.json` `version` the installer carries. This is for the targets with
 * no runtime to ask: the relay-served web build and the scenario harness. Both used to report a
 * word ("web", "scenario") in the slot labelled *Version*, which is not something a bug report can
 * quote.
 *
 * `"dev"` only where nothing defined it, which means a build that bypassed Vite.
 */
export const BUILD_VERSION: string =
  typeof CADRE_APP_VERSION === "undefined" ? "dev" : CADRE_APP_VERSION;

/** Injected by `vite.config.ts`'s `define`, from `git log -1` in the checkout it built from. */
declare const CADRE_BUILD_COMMIT: string | undefined;
declare const CADRE_BUILD_COMMITTED_AT: string | undefined;

/** The two halves of {@link APP_BUILD}, named because the comparison takes this shape too. */
export interface BuildStamp {
  /** Abbreviated git commit SHA. */
  commit: string;
  /** That commit's own date, RFC 3339. The only thing that *orders* two builds. */
  committedAt: string;
}

/**
 * The source revision **this bundle** was built from, and the app's half of #451.
 *
 * `BUILD_VERSION` above cannot serve: it is `tauri.conf.json`'s `version`, which is the same
 * `0.1.0` in every build ever made — exactly the reason the engine needed a second identity too.
 *
 * A commit rather than a build timestamp, matching `crates/cadred/build.rs`, and for the same two
 * reasons. A build timestamp would move on every `vite` restart, so a diagnostic keyed on it would
 * fire whenever the dev server was bounced with nothing else changed — noise, on the surface whose
 * entire value is that it is quiet until something is genuinely wrong. And it would make an
 * artifact depend on when it was produced rather than on what it was produced from.
 *
 * `null` where nothing defined it, which is a build that bypassed Vite or was made outside a git
 * checkout. Readers stay silent for `null`; see `engineBuildSkew` for why absence may never be
 * read as "old".
 */
export const APP_BUILD: BuildStamp | null =
  typeof CADRE_BUILD_COMMIT === "string"
  && CADRE_BUILD_COMMIT.length > 0
  && typeof CADRE_BUILD_COMMITTED_AT === "string"
  && CADRE_BUILD_COMMITTED_AT.length > 0
    ? { commit: CADRE_BUILD_COMMIT, committedAt: CADRE_BUILD_COMMITTED_AT }
    : null;
