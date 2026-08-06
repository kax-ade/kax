import nacl from "tweetnacl";

/**
 * Runs `fn` with tweetnacl's PRNG replaced by a fixed byte stream, so the
 * public API surface — which mints its own nonces, salts and seeds — becomes
 * reproducible and its *exact output bytes* can be pinned.
 *
 * This is a test/fixture facility only. It is deliberately not exported from
 * the package entry point, and it restores a real CSPRNG on the way out (both
 * on success and on throw).
 *
 * Byte-stream budgets of the wrapped functions, as of this writing:
 *   generateSigningKeyPair() → 32 (the ed25519 seed)
 *   generateSymmetricKey()   → 32 (the secretbox key)
 *   secretboxSeal()          → 24 (the nonce)
 *   boxSeal()                → 24 (the nonce)
 *   generateRecoveryCode()   → 16 (one byte per code character)
 *   sealWithRecoveryCode()   → 16 (argon2 salt) then 24 (the secretbox nonce)
 * A change in any of those budgets changes the derived bytes for a fixed
 * stream and will surface as a failing vector — which is the point.
 */
export function withFixedRandomBytes<T>(stream: Uint8Array, fn: () => T): T {
  let offset = 0;
  nacl.setPRNG((x, n) => {
    if (offset + n > stream.length) {
      throw new Error(`fixed PRNG exhausted: consumed ${offset}, asked for ${n}, have ${stream.length}`);
    }
    for (let i = 0; i < n; i += 1) x[i] = stream[offset + i] as number;
    offset += n;
  });
  try {
    return fn();
  } finally {
    nacl.setPRNG((x, n) => {
      crypto.getRandomValues(x.subarray(0, n));
    });
  }
}

/**
 * Async form of {@link withFixedRandomBytes}, required for the functions that
 * draw randomness *after* an `await` (`sealWithRecoveryCode` takes its salt
 * before awaiting Argon2id and its nonce afterwards, so a synchronous wrapper
 * would restore the CSPRNG in between).
 *
 * The fixed PRNG is global while `fn` is in flight, so callers must not run
 * anything else that consumes randomness concurrently.
 */
export async function withFixedRandomBytesAsync<T>(stream: Uint8Array, fn: () => Promise<T>): Promise<T> {
  let offset = 0;
  nacl.setPRNG((x, n) => {
    if (offset + n > stream.length) {
      throw new Error(`fixed PRNG exhausted: consumed ${offset}, asked for ${n}, have ${stream.length}`);
    }
    for (let i = 0; i < n; i += 1) x[i] = stream[offset + i] as number;
    offset += n;
  });
  try {
    return await fn();
  } finally {
    nacl.setPRNG((x, n) => {
      crypto.getRandomValues(x.subarray(0, n));
    });
  }
}

/** Deterministic, human-readable byte pattern: `start`, `start+1`, … mod 256. */
export function seq(start: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (start + i) & 0xff;
  return out;
}
