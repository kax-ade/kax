/**
 * Per-user encryption for roaming layout blobs (spec §5). The relay stores the
 * string this produces and can open none of it; every device holding the same
 * account `usk` derives the same key.
 */
import { deriveSubkey, secretboxSeal, secretboxOpen, type Sealed } from "@cadre/crypto";
import { validateSnapshot, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const LAYOUT_KEY_CONTEXT = "cadre.layout.v1";

export function sealLayout(snapshot: LayoutSnapshot, uskB64: string): string {
  const key = deriveSubkey(uskB64, LAYOUT_KEY_CONTEXT);
  return JSON.stringify(secretboxSeal(JSON.stringify(snapshot), key));
}

/**
 * `null` = unreadable (wrong key, corrupt, malformed). `"foreign"` = decrypted
 * fine but written by a newer build — the caller must clean-restore and close
 * the upload gate rather than treat it as absent (spec §7).
 */
export function openLayout(blob: string, uskB64: string): LayoutSnapshot | "foreign" | null {
  let sealed: Sealed;
  try {
    sealed = JSON.parse(blob) as Sealed;
  } catch {
    return null;
  }
  if (typeof sealed?.nonce !== "string" || typeof sealed?.ciphertext !== "string") return null;
  let key: string;
  let plaintext: string | null;
  try {
    key = deriveSubkey(uskB64, LAYOUT_KEY_CONTEXT);
    plaintext = secretboxOpen(sealed, key);
  } catch {
    return null;
  }
  if (plaintext === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return null;
  }
  const result = validateSnapshot(parsed);
  if (result.kind === "ok") return result.snapshot;
  return result.kind === "foreign" ? "foreign" : null;
}
