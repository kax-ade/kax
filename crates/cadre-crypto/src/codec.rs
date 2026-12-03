//! Base64, UTF-8 and hex codecs, matching `btoa`/`atob` semantics exactly.
//!
//! Base64 is not an incidental detail of this format — it *is* the format. Every persisted
//! field (key, nonce, ciphertext, share) is the base64 *string*, not the bytes, so the
//! alphabet and padding rules are part of the on-disk contract:
//!
//! * **standard alphabet**, so `+` and `/` appear and `-`/`_` never do. The golden vectors
//!   assert this explicitly (`base64url-hostile bytes (produce '+' and '/')`), because a
//!   base64url encoder would round-trip fine against itself and corrupt every existing row.
//! * **padded**, so every output length is a multiple of 4 (also asserted).
//! * **decoding is forgiving**, because `atob` is: it strips ASCII whitespace, tolerates missing
//!   padding, and discards a final quantum's unused trailing bits. Rust's default engine rejects
//!   all three, so a hand-edited or line-wrapped value that the TypeScript reads today would
//!   become unreadable. Nothing in the format *writes* a non-canonical encoding — this leniency
//!   exists only so the read path cannot be stricter than the data it must read.

use base64::alphabet;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine as _;
use zeroize::Zeroizing;

use crate::{CryptoError, Result};

/// `btoa`: standard alphabet, always padded.
const BTOA: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD, GeneralPurposeConfig::new());

/// `atob`: standard alphabet, padding optional, non-canonical trailing bits discarded.
///
/// Two relaxations, each matching a documented behaviour of WHATWG "forgiving-base64 decode",
/// and each rejected by Rust's default engine:
///
/// * `DecodePaddingMode::Indifferent` — `atob` accepts both `AA==` and `AA`.
/// * `decode_allow_trailing_bits(true)` — a final quantum's unused low bits are *discarded*
///   rather than required to be zero. Measured: `atob("AB==")` and `atob("AA==")` both yield
///   `[0x00]`, whereas the default Rust engine rejects `"AB=="` outright.
///
/// The consequence is that a byte string has more than one accepted encoding, so a base64
/// *string* must never be used as an identity or dedup key where the bytes are what matter.
/// That is already true of the TypeScript, and matching it is the point: nothing in this format
/// ever *writes* a non-canonical encoding, so the only effect of being stricter would be to
/// refuse a value the TypeScript reads today.
const ATOB: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

/// `b64(bytes)` — the on-the-wire encoding for every persisted field.
#[must_use]
pub fn b64_encode(bytes: &[u8]) -> String {
    BTOA.encode(bytes)
}

/// `b64decode(text)`.
///
/// ASCII whitespace is stripped first, matching the WHATWG "forgiving-base64 decode" that
/// `atob` implements. Errors are returned rather than panicking; callers that mirror a
/// TypeScript `try { … } catch { return null }` map the error to `None`.
pub fn b64_decode(text: &str) -> Result<Vec<u8>> {
    // `atob` strips tab, LF, FF, CR and space anywhere in the input — not just at the ends.
    let cleaned: Vec<u8> = base64_bytes(text).collect();
    ATOB.decode(&cleaned)
        .map_err(|error| CryptoError::Base64(error.to_string()))
}

fn base64_bytes(text: &str) -> impl Iterator<Item = u8> + '_ {
    text.bytes()
        .filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c))
}

/// Decode into guarded storage so partial bytes are wiped even when decoding fails.
pub(crate) fn b64_decode_secret(text: &str) -> Result<Zeroizing<Vec<u8>>> {
    let mut cleaned = Zeroizing::new(Vec::with_capacity(text.len()));
    cleaned.extend(base64_bytes(text));
    let mut decoded = Zeroizing::new(vec![0; base64::decoded_len_estimate(cleaned.len())]);
    let len = ATOB
        .decode_slice(&*cleaned, &mut decoded)
        .map_err(|error| {
            let message = match error {
                base64::DecodeSliceError::DecodeError(inner) => inner.to_string(),
                other => other.to_string(),
            };
            CryptoError::Base64(message)
        })?;
    decoded.truncate(len);
    Ok(decoded)
}

pub(crate) fn b64_decode_secret_exact(
    text: &str,
    what: &'static str,
    expected: usize,
) -> Result<Zeroizing<Vec<u8>>> {
    let bytes = b64_decode_secret(text)?;
    if bytes.len() != expected {
        return Err(CryptoError::bad_length(what, expected, bytes.len()));
    }
    Ok(bytes)
}

/// `utf8ToBytes(text)`. Trivial in Rust; named for symmetry with the TypeScript so a reader
/// diffing the two files can see the correspondence.
#[must_use]
pub fn utf8_to_bytes(text: &str) -> &[u8] {
    text.as_bytes()
}

/// `bytesToUtf8(bytes)`.
///
/// **Lossy on purpose.** `TextDecoder` defaults to `fatal: false`, replacing malformed
/// sequences with U+FFFD instead of throwing, so `secretboxOpen` on a successfully
/// authenticated-but-non-UTF-8 plaintext returns a mangled string rather than `null`. Using
/// `String::from_utf8` here would turn that into a decode failure and change the observable
/// result of the read path. (In practice this never fires: the archive seals base64 text.)
#[must_use]
pub fn bytes_to_utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// `bytesToHex`. Fixture-only, exactly as in the TypeScript: raw byte *inputs* in the golden
/// vectors are recorded as hex so that the base64 codec — which is itself under test — is not
/// used to describe its own test inputs.
#[must_use]
pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('?'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('?'));
    }
    out
}

/// `hexToBytes`. See [`hex_encode`].
///
/// Stricter than the TypeScript, which uses `Number.parseInt(pair, 16)` and checks for `NaN`.
/// `parseInt` parses a *prefix*: `parseInt("2g", 16)` is `2`, not `NaN`, so the TypeScript
/// silently accepts `"2g"` as the byte `0x02` and only rejects a pair whose *first* character is
/// non-hex. Fixture-only code, so the blast radius is a mistyped vector input being read as
/// something else — but that is precisely the file where a silent misread matters.
pub fn hex_decode(hex: &str) -> Result<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return Err(CryptoError::Base64(format!(
            "odd-length hex string: {}",
            hex.len()
        )));
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(hex.len() / 2);
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char)
            .to_digit(16)
            .ok_or_else(|| CryptoError::Base64("invalid hex".into()))?;
        let lo = (pair[1] as char)
            .to_digit(16)
            .ok_or_else(|| CryptoError::Base64("invalid hex".into()))?;
        out.push(((hi << 4) | lo) as u8);
    }
    Ok(out)
}

/// Decode base64 and assert an exact byte length in one step.
///
/// Nearly every caller needs both, and forgetting the length check is how a 31-byte "32-byte
/// key" reaches a primitive that indexes past it.
pub(crate) fn b64_decode_exact(text: &str, what: &'static str, expected: usize) -> Result<Vec<u8>> {
    let bytes = b64_decode(text)?;
    if bytes.len() != expected {
        return Err(CryptoError::bad_length(what, expected, bytes.len()));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_with_the_standard_alphabet_and_padding() {
        // The two properties the golden vectors assert about every case.
        assert_eq!(b64_encode(&[0xfb, 0xff, 0xbf, 0x00]), "+/+/AA==");
        assert_eq!(b64_encode(&[0x00]), "AA==");
        assert_eq!(b64_encode(&[]), "");
    }

    #[test]
    fn decodes_like_atob_rather_than_like_a_strict_engine() {
        // Padded (what we write), unpadded and whitespace-laden (what atob tolerates).
        assert_eq!(b64_decode("AA==").unwrap(), vec![0x00]);
        assert_eq!(b64_decode("AA").unwrap(), vec![0x00]);
        assert_eq!(
            b64_decode("+/+/\nAA==").unwrap(),
            vec![0xfb, 0xff, 0xbf, 0x00]
        );
        // Non-canonical trailing bits: measured against Node, `atob("AB==")` is `[0x00]`, the
        // same as `atob("AA==")`. The default Rust engine rejects this; ours must not, or the
        // read path becomes stricter than the data it exists to read.
        assert_eq!(b64_decode("AB==").unwrap(), vec![0x00]);
        assert_eq!(b64_decode("AB==").unwrap(), b64_decode("AA==").unwrap());
        // …and still rejects genuine garbage, which is how `verifyDetached("!!!", …)`
        // reaches its `false` instead of a panic.
        assert!(b64_decode("!!!").is_err());
    }

    #[test]
    fn guarded_base64_decoding_preserves_the_existing_format() {
        for input in ["", "AA==", "AA", "+/+/\nAA==", "AB=="] {
            assert_eq!(
                b64_decode_secret(input).unwrap().as_slice(),
                b64_decode(input).unwrap()
            );
        }
        assert!(b64_decode_secret_exact("AA==", "test key", 2).is_err());
    }

    #[test]
    fn hex_round_trips() {
        assert_eq!(hex_encode(&hex_decode("00ff7f").unwrap()), "00ff7f");
        assert!(hex_decode("abc").is_err());
        assert!(hex_decode("zz").is_err());
    }

    #[test]
    fn utf8_decoding_is_lossy_like_text_decoder() {
        // 0x80 is not a valid UTF-8 lead byte; TextDecoder yields U+FFFD, it does not throw.
        assert_eq!(bytes_to_utf8(&[0x80]), "\u{FFFD}");
    }
}
