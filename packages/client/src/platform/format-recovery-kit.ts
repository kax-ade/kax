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
    "KAX recovery code",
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
