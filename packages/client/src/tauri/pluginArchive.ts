/**
 * `pickPluginArchive` — ask the host for the path of a plugin package the person chose, and stop there.
 *
 * # What this returns, and what it deliberately never touches
 *
 * A **path string**, or `null`. Not a `File`, not an `ArrayBuffer`, not a manifest — the page never
 * reads a byte of the archive. Whoever opens it is the daemon (`crates/cadred/src/plugins/install.rs`),
 * which unpacks it, validates the manifest and decides whether it becomes an installed package.
 *
 * That split is the point rather than a convenience. A plugin archive is **untrusted input from
 * outside the app**: an arbitrary tgz or zip whose entry names, sizes and contents are whatever
 * whoever produced it decided. Parsing one *inside the webview* would put a tar/zip reader in the same
 * origin as the signed-in session, the credential store bridge and every other `invoke` this window
 * can make — so a malformed archive would be a bug in the most privileged place in the product. In the
 * daemon it is a bug in a process that already treats every path it is handed as hostile, and whose
 * refusals are tested (`plugins::install::tests::every_refusal_leaves_no_staging_directory_…`).
 *
 * The path itself is not trusted either, and nothing here pretends otherwise: it comes from a native
 * dialog the *host* opened, and the daemon re-validates it. What the webview gains is the ability to
 * ask for one — see `src-tauri/src/plugin_archive.rs` for why that is a command of the app's own
 * rather than a `dialog:allow-open` grant in `capabilities/default.json`.
 *
 * # Why `null` outside Tauri rather than a throw
 *
 * The web build, `pnpm dev` and the scenario harness run this same bundle with no host process behind
 * it. There is no native dialog to open and no honest substitute for one, so the answer is "nobody
 * picked anything". The bridge check is `hasTauriBridge()` — the same seam `platform.tauri.ts`,
 * `configStore.ts` and `credentials.ts` split on, not a new one.
 */

import { hasTauriBridge } from "../store/credentials.js";

/**
 * Open a native file dialog and answer the chosen archive's path, or `null`.
 *
 * `null` covers all three of "the person dismissed the dialog", "there is no host to ask" and "the
 * host answered with something that is not a path" — none of which is an error, and all of which mean
 * the same thing to the caller: there is nothing to hand the daemon yet.
 */
export async function pickPluginArchive(): Promise<string | null> {
  if (!hasTauriBridge()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  // No arguments: the dialog's title and its filter list are the host's business, so there is nothing
  // here for a compromised script to steer.
  const picked = await invoke<string | null>("pick_plugin_archive");
  // Normalised once, here, rather than at every call site: `Option::None` arrives as `null`, but a
  // caller writing `=== null` should not have to also survive `undefined` or `""` from a host that
  // answered oddly.
  return typeof picked === "string" && picked.length > 0 ? picked : null;
}
