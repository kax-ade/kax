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
