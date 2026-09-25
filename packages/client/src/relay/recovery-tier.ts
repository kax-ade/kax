import { generateRecoveryCode, sealRootWithPassword, sealWithRecoveryCode, signingKeyMatchesPublicKey } from "@cadre/crypto";
import type { RelayIdentity } from "@cadre/transport/client";
import { deleteRootWrap, getRootWrap, putRootWrap } from "./recovery.js";

/**
 * Move an account between the two security tiers, by changing **which passphrase wraps the root**.
 *
 * # What a tier is, and what it is not
 *
 * The root key never changes here. A tier is entirely a statement about the set of wraps that
 * exist:
 *
 *   secure = there is no `password` wrap, i.e. the password cannot reach the root
 *
 * So switching is adding or removing one row, `recoveryPublicKey` stays byte-identical, and every
 * `ArchiveKeyWrap`, `UserRecoveryWrap` and guardian share sealed to it survives untouched. That is
 * what makes a switch affordable at all -- the alternative design, where a tier owned its own root,
 * would make every switch a re-encryption pass over every archive the account has.
 *
 * # Ordering is a safety property, not a preference
 *
 * **Add the incoming wrap before removing the outgoing one.** The reverse order passes through a
 * state where nothing can open the root, and a crash, a dropped connection or a closed laptop in
 * that window is permanent loss of every archive the account owns. The relay enforces this too --
 * `DELETE` refuses the last remaining wrap with a 409 -- so this ordering and that refusal are the
 * same rule written on both sides of the wire, deliberately.
 *
 * # Why the USK is checked against the account's public key first
 *
 * The same reason `rotateRecoveryCode` checks it, and the same failure if it is skipped: a stale or
 * unrelated `server.usk` still produces a wrap that the new passphrase opens, so the crypto looks
 * correct here and every round-trip test passes, while the secret inside opens none of the
 * account's archives. Sealing it would replace a working path with a confidently broken one.
 */
export interface TierSwitchInput {
  relayUrl: string;
  /** The device identity that signs for the bearer. `JoinedServer` satisfies this structurally. */
  identity: RelayIdentity;
  /** The root this device holds, from `server.usk ?? server.recoverySecretKey`. */
  usk?: string;
  /** The account's `recoveryPublicKey`, checked against the root before anything is sealed. */
  expectedRecoveryPublicKey?: string;
}

/**
 * Outcomes, none of them thrown, because each is a thing that legitimately happens and the caller
 * renders each differently. A *transport* failure still throws, via `relayFailure`.
 */
export type TierSwitchOutcome =
  /** Secure tier now. The code exists in memory here and nowhere else; show it once. */
  | { status: "secure"; code: string }
  /** Normal tier now. Nothing to display -- the passphrase is the account password. */
  | { status: "normal" }
  /** This device holds no root, so there is nothing to seal. No request was made. */
  | { status: "no-usk" }
  /** This device's root is not the account's. No request was made -- see the header. */
  | { status: "usk-mismatch" }
  /**
   * The switch landed, but something else rewrote the code wrap while it was in flight, so the
   * code this call generated is no longer the account's. The account *is* secure and does have a
   * working code -- the one that other write produced -- and this caller simply must not display
   * the one it holds. The remedy the UI offers is to regenerate a code on this device.
   */
  | { status: "raced" };

function precondition(input: TierSwitchInput): TierSwitchOutcome | null {
  // Before anything is generated or sent: sealing first would burn an argon2id derivation to
  // discover there is no secret to seal, and a later refactor dropping this would happily seal
  // `undefined` into a wrap no passphrase on earth opens.
  if (input.usk === undefined || input.usk === "") return { status: "no-usk" };
  if (
    input.expectedRecoveryPublicKey !== undefined &&
    !signingKeyMatchesPublicKey(input.usk, input.expectedRecoveryPublicKey)
  ) {
    return { status: "usk-mismatch" };
  }
  return null;
}

/**
 * Adopt secure tier: mint a recovery code, seal the root under it, then drop the password wrap.
 *
 * The code is returned only after **both** writes land. A code shown before its wrap is stored is
 * a code the user writes down and the relay never accepted; a code shown before the password wrap
 * is gone is a code that implies a tier the account is not yet in.
 */
export async function switchToSecure(
  input: TierSwitchInput,
  fetchImpl: typeof fetch = fetch,
): Promise<TierSwitchOutcome> {
  const refused = precondition(input);
  if (refused) return refused;

  const code = generateRecoveryCode();
  const wrap = JSON.stringify(await sealWithRecoveryCode(input.usk as string, code));
  await putRootWrap(input.relayUrl, input.identity, "code", wrap, fetchImpl);
  /*
   * Only now. If this throws, the account is left holding *both* wraps -- which is a safe place to
   * fail: it is still readable by both passphrases, the tier claim simply has not moved yet, and
   * pressing the button again completes it. The failure surfaces rather than being swallowed,
   * because a user told "you are now in secure tier" while a password wrap survives has been told
   * something false about their security.
   */
  await deleteRootWrap(input.relayUrl, input.identity, "password", fetchImpl);

  /*
   * Confirm the code we are about to display is still the account's, because these are two
   * requests and not one transaction.
   *
   * Raised in review: a recovery-code rotation from another device, landing between the PUT and
   * the DELETE, overwrites the code wrap -- so this call would return code `A` while the account
   * actually opens with the rotation's code `B`. The user writes down `A`, which is dead on
   * arrival, and nothing tells them until the day they need it.
   *
   * A re-read cannot *prevent* that (the same race can land after this check), but it collapses
   * the window from "the whole switch" to "one round trip", and it turns the residual failure from
   * a silently wrong code into an explicit `raced` the UI can act on. Genuinely fixing it needs
   * server-side atomicity -- one endpoint that swaps the wraps in a transaction -- which is a
   * larger change than this slice, and is the right home for it.
   *
   * Best effort: if the re-read itself fails we do not know it raced, and reporting a failure for
   * a switch that succeeded would be worse than reporting the code.
   */
  const stored = await getRootWrap(input.relayUrl, input.identity, "code", fetchImpl).catch(() => null);
  if (stored !== null && stored.wrap !== wrap) return { status: "raced" };

  return { status: "secure", code };
}

/**
 * Adopt normal tier: seal the root under the account password and store it.
 *
 * Nothing is removed. The code wrap stays, which is strictly safer than swapping -- an account in
 * normal tier that also has a recovery code has two independent ways to reach its root, and the
 * tier claim (`secure = no password wrap`) is unaffected by the extra one.
 */
export async function switchToNormal(
  input: TierSwitchInput & { password: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TierSwitchOutcome> {
  const refused = precondition(input);
  if (refused) return refused;

  const wrap = JSON.stringify(await sealRootWithPassword(input.usk as string, input.password));
  // The explicit choice (#872): the only password-wrap write an account that chose secure tier
  // accepts, and the one that clears that choice.
  await putRootWrap(input.relayUrl, input.identity, "password", wrap, fetchImpl, { chooseNormalTier: true });
  return { status: "normal" };
}
