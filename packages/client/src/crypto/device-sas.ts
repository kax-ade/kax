import { b64decode, sha512, utf8ToBytes } from "@kax/crypto";

/**
 * The short code two machines compare out loud before one is let into an account.
 *
 * # What it is defending against, precisely
 *
 * Approving a device means sealing this account's root to a public key, and that key arrives
 * **from the relay**. So the question the approving screen has to answer is not "does the user
 * want to add a machine" — it is "is the key I am about to seal to the key belonging to the
 * machine in front of me". A relay that fabricates a device row produces an approval prompt
 * indistinguishable from a real one, and a user who is expecting to add a laptop will click it.
 *
 * The code is a fingerprint **of the device public key**. Both machines compute it independently
 * from the key each holds, and the human compares them by eye. A hostile relay can invent a
 * plausible request, but it cannot make its own key's fingerprint match the digits printed on the
 * machine the user is looking at — so approving the digits *is* approving that key, and a key
 * substituted after the comparison produces a wrap the impostor cannot open.
 *
 * # Why this is not a secret and does not need to be
 *
 * The key is public and so is its hash; an attacker learning the code learns nothing. Its whole
 * job is to be *hard to match* while being easy for a person to read across two screens. That is
 * also why it must never be transmitted between the two machines: a code that arrives over the
 * wire is a code the relay chose, which is exactly the substitution being prevented. The only
 * channel it may cross is the user's eyes.
 *
 * # Six digits, and what that costs
 *
 * 20 bits, so a relay that wants a key whose fingerprint matches a *specific* target has to grind
 * about a million keypairs — cheap in isolation. What makes that not matter is that the attacker
 * does not get to choose the target and retry: the user compares once, and a mismatch is a refusal
 * the user acts on. The relevant number is the chance of one forged request passing one comparison,
 * which is 2^-20. Longer codes buy little against a one-shot check and cost the thing that makes
 * the check happen at all, which is that a person is willing to read them.
 *
 * Grouped `XXX-XXX` for the same reason: a run of six digits is read wrong more often than two
 * groups of three, and a comparison people perform sloppily is not a comparison.
 */
const SAS_DOMAIN = "kax-device-sas";
const AUTH_FP_DOMAIN = "kax-device-auth-fp";

function sixDigitCode(digest: Uint8Array): string {
  /*
   * The first 20 bits, big-endian. Read from a fixed offset rather than reduced modulo 10^6 over
   * the whole digest: taking bits is uniform, whereas `BigInt(hex) % 1_000_000` over 64 bytes is
   * only *nearly* uniform and invites the reader to check the arithmetic. The digest is
   * SHA-512, so there is no shortage of bits to take.
   */
  const bits = ((digest[0]! << 16) | (digest[1]! << 8) | digest[2]!) >>> 4;
  const code = String(bits % 1_000_000).padStart(6, "0");
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/**
 * The code for one device key, as `XXX-XXX`.
 *
 * Domain-tagged and bound to the account, so the same device key enrolled under two accounts does
 * not produce the same digits — and so this hash can never collide with another use of the same
 * key material elsewhere in the system.
 */
export function deviceSas(userId: string, devicePublicKey: string): string {
  const material = new Uint8Array([
    ...utf8ToBytes(`${SAS_DOMAIN} ${userId} `),
    ...b64decode(devicePublicKey),
  ]);
  return sixDigitCode(sha512(material));
}

/**
 * Six-digit fingerprint of a requesting device's public key before sign-in completes (#140).
 *
 * During phone-approved sign-in the requesting device does not know `userId` yet, so it cannot
 * compute {@link deviceSas}. Both the requesting screen and the approving phone derive this
 * key-only fingerprint independently (under its own domain tag so it never collides with `deviceSas`)
 * to confirm that the key bound to the pending sign-in matches the machine in front of the user.
 */
export function deviceKeyFingerprint(devicePublicKey: string): string {
  const material = new Uint8Array([
    ...utf8ToBytes(`${AUTH_FP_DOMAIN} `),
    ...b64decode(devicePublicKey),
  ]);
  return sixDigitCode(sha512(material));
}
