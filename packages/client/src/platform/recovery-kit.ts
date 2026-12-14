/**
 * The recovery code's file export — "save my recovery code somewhere I will still have it".
 *
 * # Why this exists
 *
 * The code is an 80-bit secret shown exactly once (`generateRecoveryCode`, four groups of four from
 * a 32-character alphabet) and it is the only way back into an account whose every device is gone.
 * Until this module the only way to keep it was the clipboard, which survives until the next copy.
 *
 * # Why the formatting is a separate, pure function
 *
 * `formatRecoveryKit` does no I/O and reads the clock from its argument, so what the user ends up
 * with on disk is reviewable in a test rather than only by saving a file and opening it. The
 * injected `savedAt` is what lets the expected output be written out in full and pinned; a
 * `Date.now()` in here would make the one assertion worth making impossible.
 *
 * # What must never be in the file
 *
 * The code, and nothing else secret. Not the USK, not the recovery secret key, not a device key —
 * the file is plain text the user is being encouraged to put somewhere durable (a password manager,
 * a printout, a safe), and the whole point of the code is that it is the *only* long-lived secret a
 * human has to keep. See the rotation design (2026-08-19) §4.
 */

import { hasTauriBridge } from "../store/credentials.js";

/** Result of {@link saveRecoveryKit}, so a caller can tell "the user changed their mind" from "done". */
export type SaveKitResult = "saved" | "cancelled" | "unsupported";

export { formatRecoveryKit } from "./format-recovery-kit.js";

/**
 * Write `contents` to a file the user chooses, answering what happened.
 *
 * Two targets, because they save files in genuinely different ways:
 *
 *   - **Web** — an object URL and a synthetic `<a download>`. The browser decides where it lands.
 *   - **Tauri** — the `save_recovery_kit` command, which opens a native save dialog in the host
 *     process and writes the one file the user picked. `src-tauri/src/recovery.rs` explains why that
 *     is a command of the app's own rather than a widening of the webview's `fs:scope`.
 *
 * `"unsupported"` is for a document-less environment (a worker, SSR, a node-environment test), where
 * there is neither a bridge to invoke nor a DOM to click: a caller that told the user "saved" there
 * would be lying about the one thing they must not be misled about.
 */
export async function saveRecoveryKit(
  contents: string,
  suggestedName: string,
): Promise<SaveKitResult> {
  if (hasTauriBridge()) {
    const { invoke } = await import("@tauri-apps/api/core");
    // `false` back means the dialog was dismissed. The host writes nothing in that case, so there is
    // no partial file to clean up and no error to report — the code is still on screen.
    const saved = await invoke<boolean>("save_recovery_kit", { contents, suggestedName });
    return saved ? "saved" : "cancelled";
  }

  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return "unsupported";
  }

  const url = URL.createObjectURL(new Blob([contents], { type: "text/plain" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = suggestedName;
  // Appended and removed rather than clicked detached: Firefox ignores `click()` on an anchor that is
  // not in the document, so the download silently does not happen there.
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    // Both in a `finally` because the object URL holds the secret in memory for as long as it lives,
    // and a leaked node with a `download` attribute is a stray copy of it in the DOM.
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  /*
   * `"saved"` even though the browser may yet show its own "where do you want this?" prompt and the
   * user may yet cancel it. There is no API that reports either: a download is fire-and-forget from
   * the page's side. Said here rather than papered over — the honest ceiling of the web target is
   * "the download was handed to the browser", and returning `"cancelled"` on a guess would be worse
   * than returning the thing that is at least true.
   */
  return "saved";
}
