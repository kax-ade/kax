import { generateRecoveryCode, sealWithRecoveryCode, signingKeyMatchesPublicKey } from "@cadre/crypto";
import type { RelayIdentity } from "@cadre/transport/client";
import { getRecoveryCodeWrap, replaceRecoveryCodeWrap } from "./recovery.js";

/**
 * Give a user who still holds a device, but no longer holds their recovery code, a new one.
 *
 * # Why this is safe, when re-provisioning is not
 *
 * The recovery code is a passphrase over the USK, not a key in its own right: `buildProvisioning`
 * mints one keypair and seals its secret half under the code. So rotating the code is a **re-wrap of
 * the same secret**, and everything sealed to that secret survives untouched -- `recoveryPublicKey`,
 * every archive epoch key sealed to it, every other device's `UserRecoveryWrap`, and every guardian
 * Shamir share, which split this same USK. That is the opposite of re-provisioning, which
 * `enrolment.ts` refuses on a provisioned account precisely because minting a new keypair would
 * orphan every other device's wrap.
 *
 * # What it does not do, which the UI must say out loud
 *
 * It does not contain a leaked code. Whoever opened the old wrap holds the USK, the USK does not
 * change here, and so they keep read access to every archive that exists. Containment would mean
 * re-sealing every epoch key to a fresh UPK and re-issuing every device wrap and guardian share --
 * a different feature. A user who reaches for this after a scare must not come away believing
 * otherwise, so `AccountSettings` states it before the request is made rather than after.
 *
 * # A separate module rather than more surface on enrolment.ts
 *
 * `enrolment.ts` is the sign-in state machine, and its recovery half is the part its own header
 * calls "easiest to lose while rewriting everything around it". Rotation shares its crypto but none
 * of its sequencing: no device registration, no wrap fulfilment, no first-run branch.
 */
export interface RotateRecoveryCodeInput {
  relayUrl: string;
  /** The device identity that signs for the bearer. `JoinedServer` satisfies this structurally. */
  identity: RelayIdentity;
  /**
   * The USK this device holds, from `server.usk ?? server.recoverySecretKey`.
   *
   * Optional because a device that took "Continue without recovery" at sign-in genuinely has none,
   * and that is an ordinary state rather than an error -- see the `no-usk` outcome.
   */
  usk?: string;
  /**
   * The account's `recoveryPublicKey`, from `GET /auth/recovery/status`, checked against the USK
   * before anything is sealed.
   *
   * Raised in review, and it is the difference between a working recovery path and a confidently
   * broken one. A stale or mismatched `server.usk` still produces a wrap that the new code opens --
   * so the crypto looks correct from here and every round-trip test passes -- while the secret inside
   * it opens none of the account's archives. And because this write *replaces* the good wrap, the
   * failure is not a no-op: it destroys the working code path in favour of one that leads nowhere.
   * The public key is the only thing on hand that can tell the two apart.
   *
   * Optional so the check degrades to absent rather than to a false negative if a caller has no
   * status to hand; `AccountSettings` always has one, because it must fetch it to decide the row.
   */
  expectedRecoveryPublicKey?: string;
}

/**
 * Three outcomes, none of them thrown, because all three are things that legitimately happen and
 * the caller renders each differently. A *transport* failure still throws, via `relayFailure`.
 */
export type RotateRecoveryCodeOutcome =
  /** The new code, which exists in memory here and nowhere else. Never persisted. */
  | { status: "rotated"; code: string }
  /** This device holds no USK, so there is nothing to re-wrap. No request was made. */
  | { status: "no-usk" }
  /**
   * This device's USK is not the account's recovery key. No request was made, deliberately: sealing
   * it would replace a working wrap with one that opens nothing.
   */
  | { status: "usk-mismatch" }
  /** The account has no recovery key at all: the relay answered 404. Nothing changed. */
  | { status: "not-provisioned" };

export async function rotateRecoveryCode(
  input: RotateRecoveryCodeInput,
  fetchImpl: typeof fetch = fetch,
): Promise<RotateRecoveryCodeOutcome> {
  // Checked before anything is generated or sent. Sealing first would burn an argon2id derivation
  // to discover we have no secret to seal, and -- worse -- a later refactor that dropped this guard
  // would happily seal `undefined` into a wrap that no code on earth opens.
  if (input.usk === undefined || input.usk === "") return { status: "no-usk" };

  // Before the seal, not after: see `expectedRecoveryPublicKey`.
  if (
    input.expectedRecoveryPublicKey !== undefined &&
    !signingKeyMatchesPublicKey(input.usk, input.expectedRecoveryPublicKey)
  ) {
    return { status: "usk-mismatch" };
  }

  const code = generateRecoveryCode();
  const recoveryCodeWrap = JSON.stringify(await sealWithRecoveryCode(input.usk, code));

  // The write completes *before* the code is returned, and the ordering is the point: a code
  // displayed ahead of its wrap landing is a code the user writes down and the relay never
  // accepted. SignInDialog.tsx documents the mirror-image bug on the provisioning path.
  let outcome: "replaced" | "not-provisioned";
  try {
    outcome = await replaceRecoveryCodeWrap(input.relayUrl, input.identity, recoveryCodeWrap, fetchImpl);
  } catch (err) {
    /*
     * A failed request does **not** prove the write did not land: the row can commit and the 204 can
     * still be lost to a dropped connection or a proxy timeout. Reporting "your old code still works"
     * on that evidence is a claim we cannot make, and it is the one claim the user will act on.
     *
     * Raised in review. So before surfacing the failure, ask what the account's wrap actually is: we
     * still hold the exact bytes we sent, and the wrap carries a random salt and nonce, so equality
     * is conclusive rather than suggestive. If it matches, the rotation happened and the user needs
     * the code they would otherwise never have been shown.
     *
     * Best effort by construction -- if this probe fails too, the original failure is what the caller
     * gets, since a reconciliation that cannot read anything has learned nothing.
     */
    const landed = await didWrapLand(input, recoveryCodeWrap, fetchImpl);
    if (landed) return { status: "rotated", code };
    throw err;
  }
  if (outcome === "not-provisioned") return { status: "not-provisioned" };

  return { status: "rotated", code };
}

/** Whether the account's stored wrap is the one we just tried to write. Never throws. */
async function didWrapLand(
  input: RotateRecoveryCodeInput,
  sent: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const stored = await getRecoveryCodeWrap(input.relayUrl, input.identity, fetchImpl);
    return stored?.recoveryCodeWrap === sent;
  } catch {
    return false;
  }
}
