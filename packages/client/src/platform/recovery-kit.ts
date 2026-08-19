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

/** Result of {@link saveRecoveryKit}, so a caller can tell "the user changed their mind" from "done". */
export type SaveKitResult = "saved" | "cancelled" | "unsupported";

/**
 * Whether a Tauri IPC bridge is reachable from this page.
 *
 * The same check `store/credentials.ts` and `platform.tauri.ts` make, and for the same reason: this
 * bundle runs in a packaged window, under `pnpm dev`, in the scenario harness and in jsdom, and only
 * the first of those has a host process to `invoke`. Duplicated rather than imported because the
 * helper in `store/credentials.ts` is private to that module; if a third copy ever appears it should
 * become one export there rather than a fourth here.
 */
function hasTauriBridge(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Collapse a value into one line before it is interpolated into the file.
 *
 * A display name comes from the relay and a relay URL from whatever the user typed, so neither is
 * trusted to be a single line. Left unchecked, a name containing `\nRecovery code: 0000-…` would
 * forge a second, wrong code line in a file whose whole job is to be read literally by a human under
 * stress.
 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * `2026-08-19 14:03 UTC` — the injected instant, in the one format that cannot be misread.
 *
 * UTC and ISO order deliberately: this file may be opened years later on another machine in another
 * locale, where `08/19/2026` and `19/08/2026` are the same eleven characters meaning different days.
 * An unusable `Date` degrades to `unknown` rather than throwing, because losing the whole export
 * over the timestamp — on the one screen where the code exists exactly once — would be the worse
 * failure by far.
 */
function utcStamp(savedAt: Date): string {
  const millis = savedAt.getTime();
  if (Number.isNaN(millis)) return "unknown";
  return `${savedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The kit file's text: the code, whose it is, when it was saved, what it is for, and the caveat.
 *
 * Pure and clock-free on purpose — see the module comment.
 */
export function formatRecoveryKit(input: {
  code: string;
  relayUrl: string;
  displayName: string;
  /** Injected, never read from the clock in here, so the output can be pinned in a test. */
  savedAt: Date;
}): string {
  return [
    "CADRE recovery code",
    "===================",
    "",
    `Recovery code:  ${oneLine(input.code)}`,
    "",
    `Relay:          ${oneLine(input.relayUrl)}`,
    `Account:        ${oneLine(input.displayName)}`,
    `Saved:          ${utcStamp(input.savedAt)}`,
    "",
    "What this is for",
    "  This code is how you get back into this account if you lose every device you",
    "  are signed in on. Keep it somewhere that will outlive this machine.",
    "",
    "Keep in mind",
    "  - Anyone who has this code can read your archived sessions. Treat it like a",
    "    password: a password manager or a printed copy somewhere physical.",
    "  - Generating a new code does NOT help if this one leaked. The underlying key is",
    "    unchanged, so anyone who already opened it keeps access to your archives.",
    "    Rotate when you have lost the code, not when it has been exposed.",
    "  - This file holds no other key material. Only the code above is secret.",
    "",
  ].join("\n");
}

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
