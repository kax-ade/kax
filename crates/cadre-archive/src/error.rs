//! One error type for the whole crate, because the archiver's control flow *branches on the
//! error*.
//!
//! `ArchiveHttpError` in the TypeScript carries `(status, body)` and every interesting decision
//! in `archiver.ts` is made from those two fields: `403` disables, `412` disables, `< 500`
//! means "a decision, don't retry", and a `409`'s JSON `code` picks between four
//! completely different behaviours (fence out, wait, re-seal, resync). A port that flattened
//! HTTP failures into a string would have to re-parse them, so [`ArchiveError::Http`] keeps the
//! status and the raw body exactly as the TypeScript does.
//!
//! Rejected alternative: a rich enum with one variant per relay error code. The relay is free to
//! add codes, and an unknown code must fall through to the generic failure path — which an
//! exhaustive enum turns into a parse error at the crate boundary instead. The `code` is read
//! lazily by [`ArchiveError::error_code`], and anything unrecognised stays a plain 409.

use std::fmt;

/// Result alias used throughout the crate.
pub type Result<T> = std::result::Result<T, ArchiveError>;

/// Everything that can fail on the archive path.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ArchiveError {
    /// A relay (or object-store) response that was not 2xx.
    ///
    /// Mirrors `ArchiveHttpError`. The body is retained verbatim rather than parsed here,
    /// because only the caller knows whether it wants the `code` or the human text, and a body
    /// that is not JSON at all is normal (object stores return XML).
    #[error("archive http {status}: {}", truncate(.body, 200))]
    Http {
        /// HTTP status code.
        status: u16,
        /// Response body, verbatim and untruncated.
        body: String,
    },

    /// The [`crate::http::HttpTransport`] could not complete the exchange at all.
    ///
    /// Deliberately *not* an [`ArchiveError::Http`] with a synthetic status: `claim_epoch`
    /// retries transport failures and refuses to retry a 4xx, so conflating "the relay said no"
    /// with "we never reached the relay" would either burn epochs or give up on a blip.
    #[error("archive transport error: {0}")]
    Transport(String),

    /// The HTTP exchange exceeded the caller's complete-request deadline.
    #[error("http request timed out")]
    Timeout,

    /// A bounded download exceeded the caller's response limit.
    #[error("response exceeds byte limit")]
    ResponseTooLarge,

    /// A crypto primitive rejected its input.
    #[error("archive crypto error: {0}")]
    Crypto(#[from] cadre_crypto::CryptoError),

    /// Reading the transcript, or writing the restored one.
    #[error("archive io error: {0}")]
    Io(String),

    /// A response body did not deserialise into the protocol type it claims to be.
    #[error("archive decode error: {0}")]
    Decode(String),

    /// Everything the ported code raises as a bare `throw new Error(...)`.
    #[error("{0}")]
    Message(String),
}

impl ArchiveError {
    /// The HTTP status, when this failure came from a response.
    ///
    /// The archiver's `< 500` retry rule is written against this returning `None` for transport
    /// failures — "we do not know what the server thought" is not a 4xx.
    #[must_use]
    pub fn http_status(&self) -> Option<u16> {
        match self {
            Self::Http { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// The machine-readable `code` from a relay error body, when it carries one.
    ///
    /// Port of `errorCodeOf`: a body that is not JSON, or whose `code` is not a string, yields
    /// `None` rather than propagating a parse error. The relay's human-readable `error` field
    /// is never consulted — matching on prose is how a message reword becomes a data-loss bug.
    ///
    /// Returns an owned `String` rather than a borrow of `body`: the code lives inside a
    /// `serde_json::Value` that only exists for the duration of the call, and the alternative
    /// (locating the decoded code back inside the raw body) is wrong for any body that escapes
    /// a character in it.
    #[must_use]
    pub fn error_code(&self) -> Option<String> {
        let Self::Http { body, .. } = self else {
            return None;
        };
        // Parsed on each call rather than at construction: the overwhelming majority of errors
        // are never asked for a code, and the ones that are get asked at most twice.
        let parsed: serde_json::Value = serde_json::from_str(body).ok()?;
        match parsed.get("code") {
            Some(serde_json::Value::String(code)) => Some(code.clone()),
            _ => None,
        }
    }

    /// Convenience for the `throw new Error(...)` sites.
    pub fn message(text: impl fmt::Display) -> Self {
        Self::Message(text.to_string())
    }
}

impl From<std::io::Error> for ArchiveError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

/// `body.slice(0, 200)` from the TypeScript message, on `char` boundaries.
///
/// Slicing by byte would panic mid-UTF-8; the relay's bodies are JSON with user-controlled
/// strings in them, so a multi-byte character at offset 200 is a matter of time.
fn truncate(body: &str, limit: usize) -> &str {
    match body.char_indices().nth(limit) {
        Some((at, _)) => &body[..at],
        None => body,
    }
}
