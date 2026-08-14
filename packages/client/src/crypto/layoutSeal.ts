/**
 * Per-user encryption for roaming layout blobs (spec §5). The relay stores the
 * string this produces and can open none of it; every device holding the same
 * account `usk` derives the same key.
 *
 * The sealed plaintext is an envelope `{ v, scope, snapshot }`, not the bare
 * snapshot: without the scope binding, a malicious relay could serve project
 * B's ciphertext on project A's URL (same user, same key) and it would decrypt
 * cleanly — a cross-project layout swap the client could not detect. What the
 * envelope cannot fix is replay *freshness*: an old blob of the correct scope
 * under a fresh `updatedAt` is accepted (spec §5, the residue paragraph).
 */
import { deriveSubkey, secretboxSeal, secretboxOpen, type Sealed } from "@cadre/crypto";
import { validateSnapshot, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const LAYOUT_KEY_CONTEXT = "cadre.layout.v1";
const ENVELOPE_VERSION = 1;

/** What a sealed blob is bound to; a mismatch on open is "foreign", never a clean read. */
export interface LayoutScope {
  workspaceId: string;
  projectId: string;
}

export function sealLayout(snapshot: LayoutSnapshot, uskB64: string, scope: LayoutScope): string {
  const key = deriveSubkey(uskB64, LAYOUT_KEY_CONTEXT);
  const envelope = {
    v: ENVELOPE_VERSION,
    scope: { workspaceId: scope.workspaceId, projectId: scope.projectId },
    snapshot,
  };
  return JSON.stringify(secretboxSeal(JSON.stringify(envelope), key));
}

/**
 * `null` = unreadable (wrong key, corrupt, malformed). `"foreign"` = decrypted
 * fine but not ours to use: written by a newer build, or bound to a different
 * scope than expected (a relay serving the wrong project's blob). Either way
 * the caller must clean-restore and close the upload gate rather than treat it
 * as absent (spec §5/§7) — something valid exists that must not be overwritten.
 */
export function openLayout(
  blob: string,
  uskB64: string,
  expectedScope: LayoutScope,
): LayoutSnapshot | "foreign" | null {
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
  if (typeof parsed !== "object" || parsed === null) return null;
  const envelope = parsed as { v?: unknown; scope?: unknown; snapshot?: unknown };
  // Decryption succeeding proves this user's key wrote it, so an envelope this
  // build does not recognize (newer version, or pre-envelope shape) is
  // "foreign" — valid-but-not-ours, fail closed — never null-as-absent.
  if (envelope.v !== ENVELOPE_VERSION) return "foreign";
  const scope = envelope.scope as { workspaceId?: unknown; projectId?: unknown } | null | undefined;
  if (scope?.workspaceId !== expectedScope.workspaceId || scope?.projectId !== expectedScope.projectId) {
    return "foreign";
  }
  const result = validateSnapshot(envelope.snapshot);
  if (result.kind === "ok") return result.snapshot;
  return result.kind === "foreign" ? "foreign" : null;
}
