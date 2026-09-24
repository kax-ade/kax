/**
 * Read an exported recovery-key file back — the other half of `cadre accounts export-recovery-key`.
 *
 * # Where the file comes from
 *
 * The Rust verb writes it (`crates/cadre-cli/src/verbs/recovery_key_verb.rs`, whose
 * `format_recovery_key_file` is the format's one author). This module only ever *reads* one, which
 * is why it matches labels rather than re-implementing the layout: the labels are the contract
 * (`KEY_LABEL` / `PUBLIC_KEY_LABEL` there), and the prose around them is free to change.
 *
 * # What a person will actually paste
 *
 * The file was meant for a password manager, so what arrives here is whatever came back out of one:
 * the whole file, the file with its line breaks mangled into spaces by a notes field, or only the
 * key line — or only the key itself, which is what a "password" field in a password manager holds.
 * All four are accepted. What is *not* done here is deciding whether the key is right: that needs
 * the relay's `recoveryPublicKey`, and `recoverWithKey` checks it.
 */

/** The labels `format_recovery_key_file` writes. See the module comment. */
export const RECOVERY_KEY_LABEL = "Recovery key:";
export const RECOVERY_PUBLIC_KEY_LABEL = "Recovery public key:";

export interface ParsedRecoveryKey {
  /** The 64-byte account root, base64 — unchecked beyond its shape. */
  secretKey: string;
  /** The public key the file says the root belongs to, when the file carried one. */
  publicKey?: string;
}

/** Standard base64 as the stores write it: no whitespace, optional `=` padding. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A 64-byte key is 88 base64 characters; anything far off is not one, whatever it decodes to. */
function looksLikeKey(value: string): boolean {
  return BASE64.test(value) && value.length >= 86 && value.length <= 88;
}

/** The token after `label`, anywhere in `text` — tolerant of the line breaks having been lost. */
function valueAfter(text: string, label: string): string | undefined {
  // `Recovery key:` must not match inside `Recovery public key:`, so the label is anchored to a line
  // start or to whitespace -- and it is not a prefix of the public label, so the public one cannot
  // match it either.
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*(\\S+)`, "m").exec(text);
  return match?.[1];
}

/**
 * The key in `text`, or `null` when there is nothing that could be one.
 *
 * A file whose key line is present but malformed is `null` rather than "whatever followed the
 * label": the caller's message for `null` is "that is not a recovery key", which is the truthful
 * answer, and a truncated key would only fail later with a less useful one.
 */
export function parseRecoveryKeyFile(text: string): ParsedRecoveryKey | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  const labelled = valueAfter(trimmed, RECOVERY_KEY_LABEL);
  if (labelled !== undefined) {
    if (!looksLikeKey(labelled)) return null;
    const publicKey = valueAfter(trimmed, RECOVERY_PUBLIC_KEY_LABEL);
    return publicKey !== undefined && BASE64.test(publicKey)
      ? { secretKey: labelled, publicKey }
      : { secretKey: labelled };
  }

  // No label: only a bare key on its own is accepted. Hunting for "some base64 somewhere" in free
  // text would happily pick up the public key line of a file whose secret line had been deleted.
  return looksLikeKey(trimmed) ? { secretKey: trimmed } : null;
}
