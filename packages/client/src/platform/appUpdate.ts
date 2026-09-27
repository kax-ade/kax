/**
 * App auto-update, from the webview's side.
 *
 * Two verbs, both answered by the host (`src-tauri/src/update.rs`): *is there an update* and
 * *install it*. The webview cannot name a feed or a signing key — both are compile-time constants in
 * the host — so this module cannot be talked into installing an artifact from somewhere else, which
 * is why `capabilities/default.json` grants no `updater:` permission and the plugin's own commands
 * stay unreachable.
 *
 * **Nothing here touches the daemon.** Installing an app update leaves `cadred` running and
 * therefore leaves every agent session alive; the price is that the machine is left in deliberate
 * version skew afterwards, which `daemonVersionSkew` surfaces and the user clears when it suits
 * them. See `docs/superpowers/specs/2026-08-29-client-auto-update-design.md`.
 */

import { hasTauriBridge } from "../store/credentials.js";

/**
 * What the host reports. `disabled` and `current` are deliberately distinct: a build with no feed
 * compiled in — every fork's build, and every `pnpm dev` — is in no position to claim the user is up
 * to date, and a UI that said so would be inventing an assurance.
 *
 * `failed` is distinct from both (#750). It used to be folded into `disabled`, which made a broken
 * feed — a bad signature, a 404, a malformed `latest.json` — indistinguishable from "this build does
 * not update", and left people on an old build with nothing to say why.
 */
export type AppUpdateStatus =
  | { state: "disabled" }
  | { state: "current" }
  | { state: "failed"; reason: string }
  | { state: "available"; version: string; notes?: string; date?: string };

/**
 * Ask whether a newer version exists.
 *
 * Never throws. A failure comes back as `failed` with the host's reason, and `AppUpdateNotice`
 * shows it quietly: an unreachable feed is the ordinary condition of a laptop on a train, so the
 * line says that offline is the likely cause and that the check repeats, rather than raising an
 * alarm. What it must not do any more is read as `disabled`, which was the silent failure.
 */
export async function checkForAppUpdate(): Promise<AppUpdateStatus> {
  if (!hasTauriBridge()) return { state: "disabled" };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<AppUpdateStatus>("cadre_update_check");
  } catch (error: unknown) {
    return { state: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Download and install the update, then hand over to the platform installer.
 *
 * **This does not return on Windows.** Tauri terminates the app before the install step runs, so a
 * caller must treat the call as a commit point: do anything that has to happen first *before*
 * awaiting it, and do not write code after it that matters. On macOS it resolves once the bundle has
 * been replaced, and the app still has to be restarted to be running the new one.
 *
 * Errors are thrown here rather than swallowed, unlike {@link checkForAppUpdate}. A user who clicked
 * "install" is owed an answer: silence would leave them staring at an app that did not restart with
 * no idea whether it worked.
 */
export async function installAppUpdate(): Promise<void> {
  if (!hasTauriBridge()) {
    throw new Error("this build cannot install updates");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke<void>("cadre_update_install");
}

/**
 * How often a running app re-checks.
 *
 * One hour. The bound worth reasoning about is not "how fast can a user get a release" — they get it
 * on next launch regardless — but how much pointless traffic a machine left open for a week
 * generates: this is 24 requests a day per client against a static JSON file on a CDN, which is
 * nothing.
 *
 * It was six hours, on the reasoning that "anything under an hour would be polling a file that
 * changes a few times a month". The premise stopped holding: the release workflow moved to the
 * public releases repository and publishes on demand rather than nightly, and seven releases went
 * out on 2026-09-02 alone. At six hours a machine left open would learn about at most four of them.
 * An hour is the floor that reasoning already named, and the traffic argument is unchanged at it.
 *
 * **Shortening this does not make an update arrive sooner than the next launch**, and that is worth
 * being clear about rather than implying otherwise. A timer tick only ever *surfaces the banner*:
 * even with auto-install on, the install fires on the first check of a session and never on a tick,
 * so that a machine is not restarted under someone mid-sentence. See `AppUpdateNotice`.
 */
export const APP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
