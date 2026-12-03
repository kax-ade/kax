//! Shamir secret sharing over GF(2⁸) — a byte-exact reimplementation of
//! `shamir-secret-sharing@0.0.4` (privy.io), which is itself a port of HashiCorp Vault's
//! `shamir` package.
//!
//! # Why this is hand-written instead of taking a crate
//!
//! "Shamir's secret sharing" names a *technique*, not a format. Every implementation picks a
//! field, a byte order, an index encoding and a header, and none of those choices are
//! interoperable. Surveying the Rust ecosystem: `sharks` frames shares as
//! `index ‖ data` in GF(256) with a **different** irreducible polynomial and generator;
//! `vsss-rs` targets prime fields (and ships Feldman/Pedersen verification headers);
//! `sss-rs` uses its own multi-secret framing; `shamirsecretsharing` (the sss C binding) wraps
//! the secret in a 113-byte keyshare envelope. Not one of them can read the shares CADRE has
//! already sealed to guardian devices, and there is no configuration that makes them.
//!
//! The alternative to porting is unreadable guardian shares — i.e. a user who loses their
//! device also loses the archive. So the algorithm is reproduced here, and the frozen
//! `set2of3` / `set3of5` share sets in the golden vectors — recorded from the TypeScript, never
//! re-derived — are what proves it: `combine_shares` must reconstruct the recorded secret from
//! **every** threshold subset of shares that JavaScript produced.
//!
//! # The share format, in bytes
//!
//! ```text
//!   share := y₀ y₁ … y_{n-1} x          (n = secret length, so 33 bytes for a 32-byte key)
//!            └──── one GF(256) evaluation per secret byte ────┘ └── the x coordinate ──┘
//! ```
//!
//! * **The index is the LAST byte, not the first.** `sharks` and several other libraries put it
//!   first. Same length, same entropy, completely incompatible — and a 2-of-3 set will still
//!   "combine" under the wrong convention, returning a wrong 32-byte secret with no error.
//! * **No header, no version, no checksum.** A share is indistinguishable from random bytes,
//!   and a corrupted share is indistinguishable from a valid one. `combine` cannot fail
//!   loudly; it returns whatever the interpolation says. (See the defect note at the bottom of
//!   this module.)
//! * **x ∈ [1, 255]**, drawn from a shuffle of `1..=255`. `x = 0` is the secret itself and is
//!   never issued.
//! * **Byte order is irrelevant** — every element is a single byte. There is no multi-byte
//!   integer anywhere in the format, which is one fewer thing to get wrong.
//!
//! # The field
//!
//! GF(2⁸) modulo `x⁸ + x⁴ + x³ + x + 1` — that is **0x11b, the AES polynomial** — but with
//! **0xe5 as the generator** rather than AES's 0x03. Same field, different logarithm base, so
//! the two table sets are entirely different and neither is usable in place of the other. (The
//! neighbouring 0x11d, `x⁸ + x⁴ + x³ + x² + 1`, is also irreducible and also a plausible
//! reading of "0x11d-ish"; picking it produces a self-consistent field in which every recorded
//! share decodes to garbage. The test below is what settled it.)
//!
//! The tables are transcribed verbatim from the TypeScript; `tables_match_the_generator`
//! re-derives all 512 bytes from the generator and the polynomial at test time, so the
//! transcription is *checked* rather than trusted.

use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::codec::b64_decode;
use crate::codec::{b64_decode_secret, b64_encode};
use crate::{CryptoError, Result};

/// `LOG_TABLE[x]` = logarithm of `x` base 0xe5.
///
/// Two entries are not what a mathematician would write, and both are load-bearing:
/// `LOG_TABLE[0] = 0x00` is a placeholder (log 0 is undefined; every call site guards `a == 0`
/// separately), and `LOG_TABLE[1] = 0xff` rather than `0x00` because the table was built by
/// iterating `i` over `0..=255` and writing `log[exp[i]] = i`, so the `i = 255` pass overwrote
/// the `i = 0` one. Both are harmless because exponents are reduced mod 255.
const LOG_TABLE: [u8; 256] = [
    0x00, 0xff, 0xc8, 0x08, 0x91, 0x10, 0xd0, 0x36, 0x5a, 0x3e, 0xd8, 0x43, 0x99, 0x77, 0xfe, 0x18,
    0x23, 0x20, 0x07, 0x70, 0xa1, 0x6c, 0x0c, 0x7f, 0x62, 0x8b, 0x40, 0x46, 0xc7, 0x4b, 0xe0, 0x0e,
    0xeb, 0x16, 0xe8, 0xad, 0xcf, 0xcd, 0x39, 0x53, 0x6a, 0x27, 0x35, 0x93, 0xd4, 0x4e, 0x48, 0xc3,
    0x2b, 0x79, 0x54, 0x28, 0x09, 0x78, 0x0f, 0x21, 0x90, 0x87, 0x14, 0x2a, 0xa9, 0x9c, 0xd6, 0x74,
    0xb4, 0x7c, 0xde, 0xed, 0xb1, 0x86, 0x76, 0xa4, 0x98, 0xe2, 0x96, 0x8f, 0x02, 0x32, 0x1c, 0xc1,
    0x33, 0xee, 0xef, 0x81, 0xfd, 0x30, 0x5c, 0x13, 0x9d, 0x29, 0x17, 0xc4, 0x11, 0x44, 0x8c, 0x80,
    0xf3, 0x73, 0x42, 0x1e, 0x1d, 0xb5, 0xf0, 0x12, 0xd1, 0x5b, 0x41, 0xa2, 0xd7, 0x2c, 0xe9, 0xd5,
    0x59, 0xcb, 0x50, 0xa8, 0xdc, 0xfc, 0xf2, 0x56, 0x72, 0xa6, 0x65, 0x2f, 0x9f, 0x9b, 0x3d, 0xba,
    0x7d, 0xc2, 0x45, 0x82, 0xa7, 0x57, 0xb6, 0xa3, 0x7a, 0x75, 0x4f, 0xae, 0x3f, 0x37, 0x6d, 0x47,
    0x61, 0xbe, 0xab, 0xd3, 0x5f, 0xb0, 0x58, 0xaf, 0xca, 0x5e, 0xfa, 0x85, 0xe4, 0x4d, 0x8a, 0x05,
    0xfb, 0x60, 0xb7, 0x7b, 0xb8, 0x26, 0x4a, 0x67, 0xc6, 0x1a, 0xf8, 0x69, 0x25, 0xb3, 0xdb, 0xbd,
    0x66, 0xdd, 0xf1, 0xd2, 0xdf, 0x03, 0x8d, 0x34, 0xd9, 0x92, 0x0d, 0x63, 0x55, 0xaa, 0x49, 0xec,
    0xbc, 0x95, 0x3c, 0x84, 0x0b, 0xf5, 0xe6, 0xe7, 0xe5, 0xac, 0x7e, 0x6e, 0xb9, 0xf9, 0xda, 0x8e,
    0x9a, 0xc9, 0x24, 0xe1, 0x0a, 0x15, 0x6b, 0x3a, 0xa0, 0x51, 0xf4, 0xea, 0xb2, 0x97, 0x9e, 0x5d,
    0x22, 0x88, 0x94, 0xce, 0x19, 0x01, 0x71, 0x4c, 0xa5, 0xe3, 0xc5, 0x31, 0xbb, 0xcc, 0x1f, 0x2d,
    0x3b, 0x52, 0x6f, 0xf6, 0x2e, 0x89, 0xf7, 0xc0, 0x68, 0x1b, 0x64, 0x04, 0x06, 0xbf, 0x83, 0x38,
];

/// `EXP_TABLE[i]` = 0xe5ⁱ. 256 entries, so index 255 wraps back to `0x01` = index 0.
const EXP_TABLE: [u8; 256] = [
    0x01, 0xe5, 0x4c, 0xb5, 0xfb, 0x9f, 0xfc, 0x12, 0x03, 0x34, 0xd4, 0xc4, 0x16, 0xba, 0x1f, 0x36,
    0x05, 0x5c, 0x67, 0x57, 0x3a, 0xd5, 0x21, 0x5a, 0x0f, 0xe4, 0xa9, 0xf9, 0x4e, 0x64, 0x63, 0xee,
    0x11, 0x37, 0xe0, 0x10, 0xd2, 0xac, 0xa5, 0x29, 0x33, 0x59, 0x3b, 0x30, 0x6d, 0xef, 0xf4, 0x7b,
    0x55, 0xeb, 0x4d, 0x50, 0xb7, 0x2a, 0x07, 0x8d, 0xff, 0x26, 0xd7, 0xf0, 0xc2, 0x7e, 0x09, 0x8c,
    0x1a, 0x6a, 0x62, 0x0b, 0x5d, 0x82, 0x1b, 0x8f, 0x2e, 0xbe, 0xa6, 0x1d, 0xe7, 0x9d, 0x2d, 0x8a,
    0x72, 0xd9, 0xf1, 0x27, 0x32, 0xbc, 0x77, 0x85, 0x96, 0x70, 0x08, 0x69, 0x56, 0xdf, 0x99, 0x94,
    0xa1, 0x90, 0x18, 0xbb, 0xfa, 0x7a, 0xb0, 0xa7, 0xf8, 0xab, 0x28, 0xd6, 0x15, 0x8e, 0xcb, 0xf2,
    0x13, 0xe6, 0x78, 0x61, 0x3f, 0x89, 0x46, 0x0d, 0x35, 0x31, 0x88, 0xa3, 0x41, 0x80, 0xca, 0x17,
    0x5f, 0x53, 0x83, 0xfe, 0xc3, 0x9b, 0x45, 0x39, 0xe1, 0xf5, 0x9e, 0x19, 0x5e, 0xb6, 0xcf, 0x4b,
    0x38, 0x04, 0xb9, 0x2b, 0xe2, 0xc1, 0x4a, 0xdd, 0x48, 0x0c, 0xd0, 0x7d, 0x3d, 0x58, 0xde, 0x7c,
    0xd8, 0x14, 0x6b, 0x87, 0x47, 0xe8, 0x79, 0x84, 0x73, 0x3c, 0xbd, 0x92, 0xc9, 0x23, 0x8b, 0x97,
    0x95, 0x44, 0xdc, 0xad, 0x40, 0x65, 0x86, 0xa2, 0xa4, 0xcc, 0x7f, 0xec, 0xc0, 0xaf, 0x91, 0xfd,
    0xf7, 0x4f, 0x81, 0x2f, 0x5b, 0xea, 0xa8, 0x1c, 0x02, 0xd1, 0x98, 0x71, 0xed, 0x25, 0xe3, 0x24,
    0x06, 0x68, 0xb3, 0x93, 0x2c, 0x6f, 0x3e, 0x6c, 0x0a, 0xb8, 0xce, 0xae, 0x74, 0xb1, 0x42, 0xb4,
    0x1e, 0xd3, 0x49, 0xe9, 0x9c, 0xc8, 0xc6, 0xc7, 0x22, 0x6e, 0xdb, 0x20, 0xbf, 0x43, 0x51, 0x52,
    0x66, 0xb2, 0x76, 0x60, 0xda, 0xc5, 0xf3, 0xf6, 0xaa, 0xcd, 0x9a, 0xa0, 0x75, 0x54, 0x0e, 0x01,
];

/// GF(2⁸) addition — and subtraction, which is the same operation.
#[inline]
fn gf_add(a: u8, b: u8) -> u8 {
    a ^ b
}

/// GF(2⁸) multiplication via the log/exp tables.
///
/// Not constant time: it is a table lookup, and the indices are secret-dependent. That matches
/// the TypeScript exactly. Making it constant time (a carry-less multiply loop) would be a
/// genuine improvement, but it would also be an *unverifiable* change to the one primitive
/// whose only correctness evidence is byte-for-byte agreement with recorded shares — so it is
/// left alone deliberately, and recorded as a defect at the bottom of this file.
#[inline]
fn gf_mul(a: u8, b: u8) -> u8 {
    // The `a == 0 || b == 0` guard must come *after* the lookup in spirit but is written first
    // here; the TypeScript computes the product and then discards it. Same result, and the
    // early return removes a bogus `LOG_TABLE[0]` from the arithmetic path.
    if a == 0 || b == 0 {
        return 0;
    }
    let sum = (u16::from(LOG_TABLE[a as usize]) + u16::from(LOG_TABLE[b as usize])) % 255;
    EXP_TABLE[sum as usize]
}

/// GF(2⁸) division. `b == 0` is unreachable from this module (denominators are `xᵢ ^ xⱼ` for
/// distinct `x`), and the TypeScript throws there; so does this, via the error path.
#[inline]
fn gf_div(a: u8, b: u8) -> Result<u8> {
    if b == 0 {
        return Err(CryptoError::Shamir("cannot divide by zero"));
    }
    if a == 0 {
        return Ok(0);
    }
    let diff = (i16::from(LOG_TABLE[a as usize]) - i16::from(LOG_TABLE[b as usize]) + 255) % 255;
    Ok(EXP_TABLE[diff as usize])
}

/// Evaluate a polynomial at `x` by Horner's method, coefficients low-order first.
fn evaluate(coefficients: &[u8], x: u8) -> Result<u8> {
    if x == 0 {
        // x = 0 *is* the secret; issuing it as a share would hand over the whole thing.
        return Err(CryptoError::Shamir(
            "cannot evaluate secret polynomial at zero",
        ));
    }
    let mut result = *coefficients.last().unwrap_or(&0);
    for coefficient in coefficients.iter().rev().skip(1) {
        result = gf_add(gf_mul(result, x), *coefficient);
    }
    Ok(result)
}

/// Lagrange interpolation of the sample points, evaluated at `x`.
fn interpolate_polynomial(x_samples: &[u8], y_samples: &[u8], x: u8) -> Result<u8> {
    if x_samples.len() != y_samples.len() {
        return Err(CryptoError::Shamir("sample length mismatch"));
    }
    let mut result = 0u8;
    for i in 0..x_samples.len() {
        let mut basis = 1u8;
        for j in 0..x_samples.len() {
            if i == j {
                continue;
            }
            let num = gf_add(x, x_samples[j]);
            let denom = gf_add(x_samples[i], x_samples[j]);
            basis = gf_mul(basis, gf_div(num, denom)?);
        }
        result = gf_add(result, gf_mul(y_samples[i], basis));
    }
    Ok(result)
}

/// A pseudo-random shuffle of `1..=255`, from which the first `total` values become the share
/// x-coordinates.
///
/// Reproduced from the TypeScript including its **biased** swap (`randomIndices[i] % 255`, so
/// a random byte of 255 wraps to index 0). The bias is documented and accepted upstream —
/// Shamir's security properties do not depend on the indexing — and matching it keeps
/// Rust-generated share sets statistically indistinguishable from JavaScript-generated ones,
/// which matters because the two will coexist in the same guardian set during a rollout.
fn new_coordinates(rng: &mut impl RngCore) -> [u8; 255] {
    let mut coordinates = [0u8; 255];
    for (i, slot) in coordinates.iter_mut().enumerate() {
        *slot = (i + 1) as u8;
    }
    let mut random_indices = [0u8; 255];
    rng.fill_bytes(&mut random_indices);
    // Forward pass with `swap(i, j)`, not a Fisher-Yates backward pass: the two produce
    // different permutations for the same byte stream, and matching upstream matters more than
    // matching the textbook. `% 255` (rather than `% 256`) is where the bias comes from — a
    // random byte of 255 lands on index 0.
    for (i, byte) in random_indices.into_iter().enumerate() {
        coordinates.swap(i, usize::from(byte % 255));
    }
    coordinates
}

/// `splitShares(secretB64, threshold, total)` with an explicit RNG.
///
/// Note the argument order: the TypeScript wrapper takes `(threshold, total)` while the
/// underlying library takes `(shares, threshold)`. The wrapper's order is the one preserved
/// here, because that is what every CADRE call site already passes.
pub fn split_shares_with_rng(
    secret_b64: &str,
    threshold: usize,
    total: usize,
    rng: &mut impl RngCore,
) -> Result<Vec<String>> {
    let secret = b64_decode_secret(secret_b64)?;
    if secret.is_empty() {
        return Err(CryptoError::Shamir("secret cannot be empty"));
    }
    if !(2..256).contains(&total) {
        return Err(CryptoError::Shamir(
            "shares must be at least 2 and at most 255",
        ));
    }
    if !(2..256).contains(&threshold) {
        return Err(CryptoError::Shamir(
            "threshold must be at least 2 and at most 255",
        ));
    }
    if total < threshold {
        return Err(CryptoError::Shamir("shares cannot be less than threshold"));
    }

    let x_coordinates = new_coordinates(rng);
    // Each share is `secret.len()` evaluations followed by its x coordinate.
    let mut shares: Vec<_> = (0..total)
        .map(|i| {
            let mut share = Zeroizing::new(vec![0u8; secret.len() + 1]);
            share[secret.len()] = x_coordinates[i];
            share
        })
        .collect();

    let degree = threshold - 1;
    let mut coefficients = Zeroizing::new(vec![0u8; degree + 1]);
    for (byte_index, byte) in secret.iter().enumerate() {
        // A fresh random polynomial per secret byte, with the byte as the constant term.
        coefficients[0] = *byte;
        rng.fill_bytes(&mut coefficients[1..]);
        for (share_index, share) in shares.iter_mut().enumerate() {
            share[byte_index] = evaluate(&coefficients, x_coordinates[share_index])?;
        }
    }

    Ok(shares.iter().map(|share| b64_encode(share)).collect())
}

/// `splitShares(secretB64, threshold, total)` — randomness from the OS CSPRNG.
pub fn split_shares(secret_b64: &str, threshold: usize, total: usize) -> Result<Vec<String>> {
    split_shares_with_rng(secret_b64, threshold, total, &mut OsRng)
}

/// `combineShares(shareBytesB64[])` → the reconstructed secret, base64.
///
/// **Reconstructs *something* from any well-formed input.** Fewer than `threshold` shares does
/// not error — GF(256) interpolation of an under-determined polynomial yields a wrong secret,
/// silently. The golden-vector suite asserts exactly that ("does not reconstruct the secret
/// from a threshold-minus-one subset"), and callers must treat a combined secret as unverified
/// until something else authenticates it.
pub fn combine_shares(share_bytes_b64: &[String]) -> Result<String> {
    if !(2..256).contains(&share_bytes_b64.len()) {
        return Err(CryptoError::Shamir(
            "shares must have at least 2 and at most 255 elements",
        ));
    }
    let shares: Vec<_> = share_bytes_b64
        .iter()
        .map(|share| b64_decode_secret(share))
        .collect::<Result<_>>()?;

    let share_length = shares[0].len();
    for share in &shares {
        if share.len() < 2 {
            return Err(CryptoError::Shamir("each share must be at least 2 bytes"));
        }
        if share.len() != share_length {
            return Err(CryptoError::Shamir(
                "all shares must have the same byte length",
            ));
        }
    }

    // The x coordinate is the LAST byte. Duplicates make the interpolation singular, so they
    // are refused rather than divided by zero.
    let x_samples: Vec<u8> = shares.iter().map(|share| share[share_length - 1]).collect();
    for i in 0..x_samples.len() {
        if x_samples[..i].contains(&x_samples[i]) {
            return Err(CryptoError::Shamir(
                "shares must contain unique values but a duplicate was found",
            ));
        }
    }

    let secret_length = share_length - 1;
    let mut secret = Zeroizing::new(Vec::with_capacity(secret_length));
    let mut y_samples = Zeroizing::new(vec![0u8; shares.len()]);
    for i in 0..secret_length {
        for (j, share) in shares.iter().enumerate() {
            y_samples[j] = share[i];
        }
        // Evaluating at x = 0 recovers the constant term, i.e. the secret byte.
        secret.push(interpolate_polynomial(&x_samples, &y_samples, 0)?);
    }

    Ok(b64_encode(&secret))
}

// ─── Defects in the TypeScript / upstream library, recorded here because this is where a
// ─── reader will look for them.
//
// 1. `combine()` has no integrity check whatsoever. A single flipped bit in one share yields a
//    different 32-byte "secret" with no signal. The archive design survives this only because
//    the recovered value is immediately used as a key and fails to open anything — but the
//    error surfaced to the user is "your archive is corrupt", not "guardian 3's share is".
//    Adding a checksum is a format change and is out of scope for a port.
// 2. `combine()` accepts fewer than `threshold` shares and returns garbage instead of
//    refusing. The share format carries no threshold, so it *cannot* know. `@cadre/crypto`'s
//    `combineShares` doc comment used to read as though it were checked ("Combine threshold or
//    more shares"); both doc comments now say plainly that it is not (issue #100 A3), and the
//    TypeScript suite pins the flipped-bit case.
//    **Resolved at the recovery layer, not here (issue #143).** Both flows reconstruct a 64-byte
//    ed25519 secret key that the recovering client can authenticate against something it already
//    holds, so `packages/client/src/crypto/shamir.ts` takes the check as an argument and refuses
//    a reconstruction that fails it — which catches (1), (2) and a share from the wrong set
//    alike, needs no new bytes, and keeps shares already in guardians' hands valid. Which check
//    depends on what is unambiguous: guardian recovery compares the re-derived public key with
//    the user's recovery public key, while archive org recovery opens the archive's own org wrap,
//    because `ArchiveInfo.orgRecoveryPublicKey` is the workspace's *current* key and an archive
//    keeps the generation it was written under. Nothing here changes: this crate has no recovery
//    call site — it only splits and combines — and the primitive stays unauthenticated on
//    purpose. Naming the *individual* bad share still needs a format change, still declined.
// 3. The GF(256) table lookups are secret-index-dependent, so `combine` is not constant time.
//    Reconstruction happens on the recovering user's own device with their own shares, so the
//    exposure is limited, but it is not nothing.
// All three are inherited faithfully: diverging would break interchange, which is the one
// property that cannot be given up.

#[cfg(test)]
mod tests {
    use super::*;

    /// The transcription check. Re-derives both tables from the generator and the irreducible
    /// polynomial, so a mistyped byte in the 512 pasted above fails here rather than as an
    /// unreadable guardian share three months from now.
    #[test]
    fn tables_match_the_generator() {
        // x⁸ + x⁴ + x³ + x + 1 = 0x11b, so the reduction XORs 0x1b back in after the shift.
        // Getting this wrong is not a subtle bug in a subtle place: 0x11d is also irreducible,
        // also gives a working field, and gives *different* tables. This constant is the reason
        // the assertions at the end of this function exist.
        fn mul_slow(mut a: u8, mut b: u8) -> u8 {
            let mut product = 0u8;
            while b != 0 {
                if b & 1 != 0 {
                    product ^= a;
                }
                let high = a & 0x80;
                a <<= 1;
                if high != 0 {
                    a ^= 0x1b;
                }
                b >>= 1;
            }
            product
        }

        let mut exp = [0u8; 256];
        let mut log = [0u8; 256];
        let mut value = 1u8;
        for (i, slot) in exp.iter_mut().enumerate() {
            *slot = value;
            // `log[exp[i]] = i` for every i, so the i = 255 pass overwrites log[1] with 0xff —
            // reproducing the upstream table's surprising entry exactly.
            log[value as usize] = i as u8;
            value = mul_slow(value, 0xe5);
        }
        log[0] = 0; // log 0 is undefined; upstream leaves the slot at its initial 0.

        assert_eq!(exp, EXP_TABLE, "EXP_TABLE was mistranscribed");
        assert_eq!(log, LOG_TABLE, "LOG_TABLE was mistranscribed");
    }

    #[test]
    fn field_axioms_hold() {
        for a in 1u16..256 {
            let a = a as u8;
            assert_eq!(gf_mul(a, 1), a);
            assert_eq!(gf_div(a, a).unwrap(), 1);
            for b in 1u16..256 {
                let b = b as u8;
                assert_eq!(gf_div(gf_mul(a, b), b).unwrap(), a, "a={a} b={b}");
            }
        }
    }

    #[test]
    fn share_is_secret_length_plus_one_index_byte_at_the_end() {
        let secret = b64_encode(&[0xc0u8; 32]);
        let shares = split_shares(&secret, 2, 3).unwrap();
        let mut indices = Vec::new();
        for share in &shares {
            let bytes = b64_decode(share).unwrap();
            assert_eq!(bytes.len(), 33);
            let index = bytes[32];
            assert!(index >= 1, "x = 0 would be the secret itself");
            assert!(!indices.contains(&index));
            indices.push(index);
        }
    }

    #[test]
    fn every_threshold_subset_reconstructs() {
        let secret = b64_encode(&[0x5au8; 32]);
        let shares = split_shares(&secret, 3, 5).unwrap();
        for i in 0..5 {
            for j in (i + 1)..5 {
                for k in (j + 1)..5 {
                    let subset = vec![shares[i].clone(), shares[j].clone(), shares[k].clone()];
                    assert_eq!(combine_shares(&subset).unwrap(), secret);
                }
            }
        }
        // …and threshold-minus-one does not, though it also does not error.
        let short = vec![shares[0].clone(), shares[1].clone()];
        assert_ne!(combine_shares(&short).unwrap(), secret);
    }

    #[test]
    fn rejects_malformed_share_sets() {
        let shares = split_shares(&b64_encode(&[1u8; 32]), 2, 3).unwrap();
        assert!(combine_shares(&shares[..1]).is_err());
        assert!(combine_shares(&[shares[0].clone(), shares[0].clone()]).is_err());
        assert!(combine_shares(&[shares[0].clone(), b64_encode(&[0u8; 10])]).is_err());
        assert!(split_shares(&b64_encode(&[1u8; 32]), 4, 3).is_err());
        assert!(split_shares(&b64_encode(&[]), 2, 3).is_err());
    }
}
