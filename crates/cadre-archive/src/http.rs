//! The `fetchImpl?: typeof fetch` injection point, made explicit.
//!
//! `client.ts` and `fork.ts` both take an optional `fetchImpl` and default to the global
//! `fetch`. Rust has no ambient `fetch`, so the option becomes a requirement: a caller supplies
//! an [`HttpTransport`] and this crate links no HTTP stack at all.
//!
//! That is a deliberate trade, not an omission:
//!
//! - **This crate stays transport-free.** The daemon already needs an HTTP client for the relay
//!   uplink; making the archive path bring its own would mean two connection pools, two TLS
//!   backends and two sets of proxy/CA settings that can disagree — and the one that disagrees
//!   silently is the archive path, which nobody watches until a transcript is missing.
//! - **The tests are the same tests.** `client.test.ts` injects a mock `fetch` and asserts on
//!   method, URL and headers; the Rust tests inject an [`HttpTransport`] and assert the same
//!   things. Nothing had to be weakened to make the port testable.
//! - **The rejected alternative** was an optional `reqwest` feature. It would add ~80 crates to
//!   a workspace whose stated purpose is footprint, and it would still not let the daemon share
//!   its client, because `reqwest::Client` is not something a feature flag can hand back.
//!
//! The shapes below are the subset of `fetch` the ported code actually uses: a method, a URL,
//! headers, an optional body, and a response with a status and bytes. Streaming, redirect
//! policy and abort signals are absent because no call site touches them.

use async_trait::async_trait;

use crate::error::Result;

/// One outbound request.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    /// `GET`, `POST`, `PUT` or `PATCH` — the four the archive routes use.
    pub method: &'static str,
    /// Absolute URL.
    pub url: String,
    /// Header name/value pairs, lower-cased at the call site as `fetch` normalises them.
    pub headers: Vec<(String, String)>,
    /// Request body, already serialised.
    pub body: Option<Vec<u8>>,
}

/// One response.
///
/// `ok` is not carried separately: `fetch`'s `ok` is exactly `200..=299`, and duplicating a
/// derived field is an invitation for a transport to set the two inconsistently.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    /// HTTP status.
    pub status: u16,
    /// Response body bytes. Empty for a 204.
    pub body: Vec<u8>,
}

impl HttpResponse {
    /// `fetch`'s `res.ok`.
    #[must_use]
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// `await res.text()`, lossily — a relay error body that is not UTF-8 still has to reach the
    /// error message rather than replacing it with a decode failure.
    #[must_use]
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// What a caller supplies in place of the global `fetch`.
#[async_trait]
pub trait HttpTransport: Send + Sync {
    /// Perform one request.
    ///
    /// Returning [`crate::error::ArchiveError::Transport`] or [`crate::error::ArchiveError::Timeout`]
    /// means no response was received;
    /// a server that answered — with anything, including a 500 — must come back as `Ok` with
    /// that status. [`crate::archiver::SessionArchiver`] distinguishes the two: a 4xx is a
    /// decision it must not retry, a transport failure is a blip it must.
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse>;

    /// Bound a file response. The production transport enforces this while reading.
    async fn send_bounded(&self, request: HttpRequest, max_bytes: usize) -> Result<HttpResponse> {
        let response = self.send(request).await?;
        if response.body.len() > max_bytes {
            return Err(crate::error::ArchiveError::ResponseTooLarge);
        }
        Ok(response)
    }

    /// Override the complete-request deadline. Concrete transports must override
    /// this when `send` applies a shorter internal deadline.
    async fn send_with_timeout(
        &self,
        request: HttpRequest,
        timeout: std::time::Duration,
    ) -> Result<HttpResponse> {
        tokio::time::timeout(timeout, self.send(request))
            .await
            .map_err(|_| crate::error::ArchiveError::Timeout)?
    }
}
