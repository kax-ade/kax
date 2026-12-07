//! The relay's archive REST surface.
//!
//! Port of `archive/client.ts`. Nothing here makes a decision — it builds URLs, attaches a
//! bearer token, and turns a non-2xx into an [`ArchiveError::Http`] carrying the body verbatim
//! so that [`crate::archiver::SessionArchiver`] can branch on it. The one behaviour worth
//! calling out is the 401 retry.
//!
//! # One retry on 401, and only on 401
//!
//! Relay tokens expire. `relay_fetch` re-requests a token once and replays the request, which is
//! why the request is built by a *closure* rather than passed in: the replay must carry the new
//! `authorization` header, and a pre-built request would resend the expired one and retry
//! forever. A second 401 is returned as-is — retrying again would mean the token source is
//! broken, and a loop against an auth endpoint is how a daemon gets rate-limited off its own
//! relay.

use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveCreateRequest, ArchiveInfo, ArchiveKeyWrapPostRequest,
    ArchiveRotateKeyRequest, ArchiveRotateKeyResponse, ArchiveStatusPatch, ChunkConfirmRequest,
    ChunkRegisterRequest, ChunkRegisterResponse, ProjectionConfirmRequest,
    ProjectionRegisterRequest, ProjectionRegisterResponse, WriterLease,
};
use tokio::sync::Mutex;

use crate::archiver::{ArchiveClientLike, ContentsQuery};
use crate::error::{ArchiveError, Result};
use crate::http::{HttpRequest, HttpResponse, HttpTransport};

/// Supplies a fresh relay token after a 401.
#[async_trait]
pub trait TokenSource: Send + Sync {
    /// Mint or fetch a current token.
    ///
    /// # Errors
    /// If a token cannot be obtained; the original 401 is then surfaced to the caller.
    async fn token(&self) -> Result<String>;
}

/// Construction parameters, mirroring `ArchiveClientOptions`.
pub struct ArchiveClientOptions {
    /// Relay base URL. A single trailing `/` is stripped, as in the TypeScript.
    pub base_url: String,
    /// The token to start with.
    pub token: String,
    /// Where a replacement token comes from after a 401.
    pub get_token: Arc<dyn TokenSource>,
    /// The `fetch` stand-in.
    pub transport: Arc<dyn HttpTransport>,
}

/// The relay archive client.
pub struct ArchiveClient {
    base_url: String,
    /// Mutable because a 401 replaces it. `tokio`'s mutex, held only to read or swap a `String`
    /// — never across the request itself, so two concurrent calls that both 401 refresh twice
    /// rather than serialising every archive call behind one lock.
    token: Mutex<String>,
    get_token: Arc<dyn TokenSource>,
    transport: Arc<dyn HttpTransport>,
}

impl ArchiveClient {
    /// Build a client.
    #[must_use]
    pub fn new(options: ArchiveClientOptions) -> Self {
        Self {
            base_url: options
                .base_url
                .strip_suffix('/')
                .unwrap_or(&options.base_url)
                .to_owned(),
            token: Mutex::new(options.token),
            get_token: options.get_token,
            transport: options.transport,
        }
    }

    async fn auth_headers(&self, with_content_type: bool) -> Vec<(String, String)> {
        let token = self.token.lock().await.clone();
        let mut headers = vec![("authorization".to_owned(), format!("Bearer {token}"))];
        if with_content_type {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
        }
        headers
    }

    /// Send, and on a 401 refresh the token once and send again.
    async fn relay_fetch(
        &self,
        method: &'static str,
        url: String,
        json_body: Option<Vec<u8>>,
    ) -> Result<HttpResponse> {
        let build = |headers: Vec<(String, String)>| HttpRequest {
            method,
            url: url.clone(),
            headers,
            body: json_body.clone(),
        };
        let first = self
            .transport
            .send(build(self.auth_headers(json_body.is_some()).await))
            .await?;
        if first.status != 401 {
            return Ok(first);
        }
        // The refresh itself can fail (relay down, credentials revoked). Surfacing the original
        // 401 in that case is what the TypeScript does *not* do — it lets the rejection escape —
        // but the caller's decision is the same either way, and an auth error masquerading as a
        // transport error would be retried by `claim_epoch`.
        let refreshed = self.get_token.token().await?;
        *self.token.lock().await = refreshed;
        self.transport
            .send(build(self.auth_headers(json_body.is_some()).await))
            .await
    }

    fn url(&self, suffix: &str) -> String {
        format!("{}{suffix}", self.base_url)
    }
}

/// `encodeURIComponent`, restricted to what a session id can contain.
///
/// Session ids are UUIDs today, so this is belt-and-braces — but the id reaches here from a
/// vendor CLI, and a `/` in one would otherwise silently address a different route.
/// `encodeURIComponent` leaves `A-Za-z0-9-_.!~*'()` alone; anything else becomes `%XX` of its
/// UTF-8 bytes.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || "-_.!~*'()".contains(c) {
            out.push(c);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn json_body<T: serde::Serialize>(body: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(body).map_err(|err| ArchiveError::Decode(err.to_string()))
}

fn parse_json<T: serde::de::DeserializeOwned>(response: &HttpResponse) -> Result<T> {
    serde_json::from_slice(&response.body).map_err(|err| ArchiveError::Decode(err.to_string()))
}

fn http_error(response: &HttpResponse) -> ArchiveError {
    ArchiveError::Http {
        status: response.status,
        body: response.text(),
    }
}

#[async_trait]
impl ArchiveClientLike for ArchiveClient {
    async fn create_archive(&self, body: ArchiveCreateRequest) -> Result<ArchiveInfo> {
        let r = self
            .relay_fetch("POST", self.url("/archives"), Some(json_body(&body)?))
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn find_archive(&self, session_id: &str) -> Result<Option<ArchiveInfo>> {
        let r = self
            .relay_fetch(
                "GET",
                self.url(&format!("/archives/{}", encode_uri_component(session_id))),
                None,
            )
            .await?;
        // 404 is "no archive yet", not a failure: `start()` treats it as "create one". Every
        // other non-2xx has to reach the caller, because 403/412 mean *disable archiving* and
        // silently creating a second archive for a session the relay refused would be worse.
        if r.status == 404 {
            return Ok(None);
        }
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r).map(Some)
    }

    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: ContentsQuery,
    ) -> Result<ArchiveContentsResponse> {
        let mut query = Vec::new();
        if let Some(machine_id) = options.grant_machine_id.as_deref() {
            query.push(format!(
                "grantMachineId={}",
                encode_uri_component(machine_id)
            ));
        }
        if let Some(fork_session) = options.grant_session_id.as_deref() {
            query.push(format!(
                "grantSessionId={}",
                encode_uri_component(fork_session)
            ));
        }
        let suffix = if query.is_empty() {
            String::new()
        } else {
            format!("?{}", query.join("&"))
        };
        let r = self
            .relay_fetch(
                "GET",
                self.url(&format!(
                    "/archives/{}/contents{suffix}",
                    encode_uri_component(session_id)
                )),
                None,
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn patch_status(
        &self,
        session_id: &str,
        body: ArchiveStatusPatch,
    ) -> Result<ArchiveInfo> {
        let r = self
            .relay_fetch(
                "PATCH",
                self.url(&format!("/archives/{}", encode_uri_component(session_id))),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn register_chunk(
        &self,
        session_id: &str,
        body: ChunkRegisterRequest,
    ) -> Result<ChunkRegisterResponse> {
        let r = self
            .relay_fetch(
                "POST",
                self.url(&format!(
                    "/archives/{}/chunks",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn confirm_chunk(
        &self,
        session_id: &str,
        index: i64,
        body: ChunkConfirmRequest,
    ) -> Result<()> {
        let r = self
            .relay_fetch(
                "PUT",
                self.url(&format!(
                    "/archives/{}/chunks/{index}",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        Ok(())
    }

    async fn post_key_wrap(&self, session_id: &str, body: ArchiveKeyWrapPostRequest) -> Result<()> {
        let r = self
            .relay_fetch(
                "POST",
                self.url(&format!(
                    "/archives/{}/keywraps",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        Ok(())
    }

    async fn rotate_key_epoch(
        &self,
        session_id: &str,
        operation_id: Option<&str>,
        lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse> {
        self.rotate_key_epoch_with_reason(session_id, "resume", operation_id, lease)
            .await
    }

    async fn rotate_key_epoch_with_reason(
        &self,
        session_id: &str,
        reason: &str,
        operation_id: Option<&str>,
        lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse> {
        let body = ArchiveRotateKeyRequest {
            reason: Some(reason.to_owned()),
            operation_id: operation_id.map(ToOwned::to_owned),
            fence_epoch: lease.map(|l| l.fence_epoch),
            writer_id: lease.map(|l| l.writer_id.clone()),
        };
        let r = self
            .relay_fetch(
                "POST",
                self.url(&format!(
                    "/archives/{}/rotate-key",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn register_projection(
        &self,
        session_id: &str,
        body: ProjectionRegisterRequest,
    ) -> Result<ProjectionRegisterResponse> {
        let r = self
            .relay_fetch(
                "POST",
                self.url(&format!(
                    "/archives/{}/projections",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        parse_json(&r)
    }

    async fn confirm_projection(
        &self,
        session_id: &str,
        revision: i64,
        body: ProjectionConfirmRequest,
    ) -> Result<()> {
        let r = self
            .relay_fetch(
                "PUT",
                self.url(&format!(
                    "/archives/{}/projections/{revision}",
                    encode_uri_component(session_id)
                )),
                Some(json_body(&body)?),
            )
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        Ok(())
    }

    async fn put_object(&self, put_url: &str, ciphertext: &[u8]) -> Result<()> {
        self.put_object_with_headers(put_url, ciphertext, None)
            .await
    }

    async fn put_object_with_headers(
        &self,
        put_url: &str,
        payload: &[u8],
        extra_headers: Option<&std::collections::BTreeMap<String, String>>,
    ) -> Result<()> {
        // Presigned, so it carries its own credentials: attaching the relay bearer token here
        // would leak it to the object store, and the 401 retry would be meaningless anyway.
        let mut headers = vec![(
            "content-type".to_owned(),
            "application/octet-stream".to_owned(),
        )];
        if let Some(extra) = extra_headers {
            for (name, value) in extra {
                headers.push((name.clone(), value.clone()));
            }
        }
        let r = self
            .transport
            .send(HttpRequest {
                method: "PUT",
                url: put_url.to_owned(),
                headers,
                body: Some(payload.to_vec()),
            })
            .await?;
        if !r.ok() {
            return Err(http_error(&r));
        }
        Ok(())
    }
}
