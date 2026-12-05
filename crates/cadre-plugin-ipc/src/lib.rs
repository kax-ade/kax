//! The frame `cadred` and a supervised plugin service exchange, and the bounds on it.
//!
//! # Why a length-prefixed binary frame rather than JSON lines
//!
//! A plugin service moves *images*. An upload is up to 20 MiB of PNG and a download is an export
//! that can be larger, so the two candidate framings are a line of JSON with the bytes base64'd
//! inside it, or a header and a payload. Base64 is 4/3 and forces the whole body through
//! `serde_json`'s escaping on both sides; on the 20 MiB ceiling that is tens of megabytes of
//! copying per import, for a channel that is a pipe between two processes on one machine and has
//! no reason to be text at all. So a frame is:
//!
//! ```text
//! u32 BE json_len | u32 BE blob_len | json bytes | blob bytes
//! ```
//!
//! and the bytes are the bytes. This is the same decision `packages/protocol/src/asset-studio.ts`
//! records for the *client* side of the same payload, one hop further out.
//!
//! # The bounds are the point, not the framing
//!
//! A length prefix read from a pipe is a number another process chose, and the interesting failure
//! of a length-prefixed reader is not a wrong answer — it is a correct answer arrived at after
//! reserving whatever the prefix said. Both lengths are checked against [`MAX_JSON_BYTES`] and
//! [`MAX_BLOB_BYTES`] **before** a buffer is allocated, and a frame that exceeds either is a hard
//! error that ends the connection rather than a skip: a peer that sent one is not a peer whose
//! next frame boundary is known.
//!
//! # What is deliberately not here
//!
//! Any notion of *what an op means*. [`ServiceRequest::op`] is a string and [`ServiceRequest::body`]
//! is `serde_json::Value`, for the same reason `PluginCall.params` is `z.unknown()` on the wire:
//! what a plugin's methods accept is that plugin's own contract. This crate is the transport, and a
//! transport that knew Asset Studio's verbs would have to be edited for the second plugin.

pub mod v2;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

/// The largest JSON head one frame may carry, in either direction.
///
/// Generous next to any real request — the biggest is a `saveCanvas` whose document holds one node
/// per asset — and small enough that a corrupt or hostile prefix cannot ask for a meaningful
/// allocation. Bytes that are actually large travel in the blob, which has its own ceiling.
pub const MAX_JSON_BYTES: u32 = 8 * 1024 * 1024;

/// The largest payload one frame may carry.
///
/// 24 MiB rather than the studio's own 20 MiB image ceiling: this is the *transport's* refusal and
/// it must not be the one a legitimate 20 MiB import trips, or the domain's own error — which
/// names the file and the limit — would be replaced by a broken pipe. The domain checks its
/// ceiling; this checks that the pipe is not being asked for something absurd.
pub const MAX_BLOB_BYTES: u32 = 24 * 1024 * 1024;

/// One request from `cadred` to the service.
///
/// # Every field here was decided by the daemon
///
/// The service performs **no authorization**, holds no session table and has no way to ask who is
/// calling. `workspace` and `can_write` are conclusions `cadred` reached before this was written,
/// and the service treats them as facts. That is the same split `cadre-asset-studio`'s crate header
/// describes one layer further in, extended across a process boundary: a store that could not be
/// reached without an authorization check is easier to trust than one that checks for itself.
///
/// The corollary is a rule for the daemon, not for the service: **nothing may construct one of
/// these except on the far side of an authorization**.
#[derive(Clone, Deserialize, Serialize)]
pub struct ServiceRequest {
    /// Correlates the reply. Monotonic per connection; the service echoes it and never inspects it.
    pub id: u64,
    /// Opt-in to versioned background-activity notifications. Older services ignore this field;
    /// newer services must remain response-only until a daemon explicitly negotiates it.
    #[serde(
        default,
        rename = "activityProtocol",
        skip_serializing_if = "Option::is_none"
    )]
    pub activity_protocol: Option<u32>,
    /// Which method. Opaque here; see the crate header.
    pub op: String,
    /// The absolute directory this call may read and write, already resolved and already fenced.
    pub workspace: String,
    /// Whether the caller may spend disk, provider credit or version history here.
    pub can_write: bool,
    /// The method's own arguments.
    pub body: serde_json::Value,
    /// A credential for this one operation, when the operation calls a paid third party.
    ///
    /// # Why it rides the frame rather than the child's environment
    ///
    /// The service is *long-lived and shared*: one child serves every workspace on the machine, so
    /// a key in its environment would be one key for all of them, chosen at spawn and stale the
    /// moment somebody edits the Providers page. Resolving it per operation is what makes "paste a
    /// key, the next generate works" true, and the frame is the only per-operation channel there
    /// is.
    ///
    /// A pipe between two processes of the same user is not a disclosure — it is strictly narrower
    /// than the environment, which `ps -E` and `/proc/<pid>/environ` expose to the same principal.
    /// What matters is that it goes no further, which is why [`Self::fmt`] below redacts it and why
    /// nothing serializes a `ServiceRequest` anywhere but into this frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

impl ServiceRequest {
    /// A request with no credential attached — the common case.
    #[must_use]
    pub fn new(
        id: u64,
        op: impl Into<String>,
        workspace: impl Into<String>,
        can_write: bool,
        body: serde_json::Value,
    ) -> Self {
        Self {
            id,
            activity_protocol: None,
            op: op.into(),
            workspace: workspace.into(),
            can_write,
            body,
            secret: None,
        }
    }

    /// Attach the credential this one operation may spend.
    #[must_use]
    pub fn with_secret(mut self, secret: Option<String>) -> Self {
        self.secret = secret;
        self
    }
}

/// The **presence** of a credential, never the credential.
///
/// This type is one `?` away from a log line on every failure path in the supervisor, and a
/// derived `Debug` would put a live API key in a daemon's stderr the first time a child died
/// mid-request. Pinned by `a_debug_of_a_request_never_prints_the_secret`.
impl std::fmt::Debug for ServiceRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServiceRequest")
            .field("id", &self.id)
            .field("op", &self.op)
            .field("workspace", &self.workspace)
            .field("can_write", &self.can_write)
            .field("secret", &self.secret.as_ref().map(|_| "<redacted>"))
            .finish_non_exhaustive()
    }
}

/// A failure the service reports for one request.
///
/// Structurally the same four fields every CADRE subsystem's refusal carries, with `denial` left as
/// a plain string rather than an enum: this crate has no protocol dependency and no business
/// knowing which vocabulary a given plugin's denials are drawn from. The daemon maps it back.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ServiceError {
    pub code: String,
    pub message: String,
    pub recoverable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub denial: Option<String>,
}

impl ServiceError {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recoverable: false,
            denial: None,
        }
    }

    #[must_use]
    pub fn recoverable(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recoverable: true,
            denial: None,
        }
    }

    #[must_use]
    pub fn with_denial(mut self, denial: impl Into<String>) -> Self {
        self.denial = Some(denial.into());
        self
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ServiceError {}

/// The success half of a reply, wrapped.
///
/// # Why the answer is nested rather than being the `ok` field itself
///
/// `null` is a legitimate answer — `checkProject` succeeds and has nothing to say — and
/// `Option<serde_json::Value>` **cannot represent that**: serde reads both an absent `ok` and an
/// explicit `"ok": null` as `None`, so a void success round-trips into "neither a result nor an
/// error" and the caller is told the service is broken. One level of nesting is the cheapest
/// spelling in which "succeeded, with nothing to report" and "did not answer" are different frames.
///
/// This was a real defect rather than a hypothetical one: it made every `upload` fail at its
/// header, because the header's project check is exactly a call that answers nothing.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ServiceOk {
    #[serde(default)]
    pub value: serde_json::Value,
}

/// One reply. Exactly one of `ok` / `err` is set; a frame with both or neither is malformed and the
/// reader below refuses it rather than picking one.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ServiceResponse {
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ok: Option<ServiceOk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub err: Option<ServiceError>,
}

impl ServiceResponse {
    #[must_use]
    pub fn ok(id: u64, value: serde_json::Value) -> Self {
        Self {
            id,
            ok: Some(ServiceOk { value }),
            err: None,
        }
    }

    #[must_use]
    pub fn err(id: u64, error: ServiceError) -> Self {
        Self {
            id,
            ok: None,
            err: Some(error),
        }
    }

    /// The reply as a `Result`, refusing the two malformed shapes rather than guessing.
    ///
    /// # Errors
    ///
    /// The service's own error, or a synthesised one for a frame that set both fields or neither.
    pub fn into_result(self) -> Result<serde_json::Value, ServiceError> {
        match (self.ok, self.err) {
            (Some(_), Some(err)) => Err(ServiceError::new(
                "SERVICE_PROTOCOL",
                format!("the service answered with both a result and an error ({err})"),
            )),
            (Some(ok), None) => Ok(ok.value),
            (None, Some(err)) => Err(err),
            (None, None) => Err(ServiceError::new(
                "SERVICE_PROTOCOL",
                "the service answered with neither a result nor an error",
            )),
        }
    }
}

/// A JSON head and the bytes beside it.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Frame {
    pub json: Vec<u8>,
    pub blob: Vec<u8>,
}

/// The **lengths**, never the contents: a frame's JSON can hold a credential and its blob is an
/// image, and neither belongs in a log line.
impl std::fmt::Debug for Frame {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Frame")
            .field("json_len", &self.json.len())
            .field("blob_len", &self.blob.len())
            .finish()
    }
}

impl Frame {
    /// Serialize `head` and attach `blob`.
    ///
    /// # Errors
    ///
    /// `InvalidData` when `head` will not serialize, or when either half exceeds its ceiling — the
    /// same refusal the reader makes, applied on the way out so a service cannot generate a frame
    /// its own peer would have to hang up on.
    pub fn encode<T: Serialize>(head: &T, blob: Vec<u8>) -> std::io::Result<Self> {
        let json = serde_json::to_vec(head)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        let frame = Self { json, blob };
        frame.check()?;
        Ok(frame)
    }

    /// Parse the JSON head.
    ///
    /// # Errors
    ///
    /// `InvalidData` when the head is not the expected shape.
    pub fn decode<T: for<'de> Deserialize<'de>>(&self) -> std::io::Result<T> {
        serde_json::from_slice(&self.json)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))
    }

    fn check(&self) -> std::io::Result<()> {
        if self.json.len() > MAX_JSON_BYTES as usize {
            return Err(oversize("head", self.json.len(), MAX_JSON_BYTES));
        }
        if self.blob.len() > MAX_BLOB_BYTES as usize {
            return Err(oversize("payload", self.blob.len(), MAX_BLOB_BYTES));
        }
        Ok(())
    }
}

fn oversize(what: &str, len: usize, limit: u32) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("plugin service frame {what} is {len} bytes, over the {limit}-byte limit"),
    )
}

/// Write one frame and flush it.
///
/// Flushed rather than left buffered because both ends are strictly request/response: an unflushed
/// reply is a peer waiting for bytes the writer is holding, which reads as a hung service and is
/// indistinguishable from one.
///
/// # Errors
///
/// Whatever the underlying writer reports, or `InvalidData` for a frame over either ceiling.
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &Frame,
) -> std::io::Result<()> {
    frame.check()?;
    let mut header = [0u8; 8];
    // `check` proved both fit in a `u32`, so neither cast can truncate.
    header[..4].copy_from_slice(&(frame.json.len() as u32).to_be_bytes());
    header[4..].copy_from_slice(&(frame.blob.len() as u32).to_be_bytes());
    writer.write_all(&header).await?;
    writer.write_all(&frame.json).await?;
    writer.write_all(&frame.blob).await?;
    writer.flush().await
}

/// Read one frame, or `None` at a clean end of stream.
///
/// **Both lengths are checked before either buffer is allocated.** A prefix is a number the peer
/// chose; see the crate header for why that is the interesting failure of this shape rather than a
/// theoretical one. A clean EOF *between* frames is `None`; an EOF part-way through one is an
/// error, because a truncated frame is a peer that died mid-write and not a peer that finished.
///
/// # Errors
///
/// `InvalidData` for an over-limit length, `UnexpectedEof` for a truncated frame, or whatever the
/// reader reports.
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Frame>> {
    let mut header = [0u8; 8];
    let first = match reader.read(&mut header[..1]).await? {
        0 => return Ok(None),
        _ => 1,
    };
    if first != header.len() {
        reader.read_exact(&mut header[first..]).await?;
    }
    let json_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let blob_len = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
    if json_len > MAX_JSON_BYTES {
        return Err(oversize("head", json_len as usize, MAX_JSON_BYTES));
    }
    if blob_len > MAX_BLOB_BYTES {
        return Err(oversize("payload", blob_len as usize, MAX_BLOB_BYTES));
    }
    let mut json = vec![0u8; json_len as usize];
    reader.read_exact(&mut json).await?;
    let mut blob = vec![0u8; blob_len as usize];
    reader.read_exact(&mut blob).await?;
    Ok(Some(Frame { json, blob }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> ServiceRequest {
        ServiceRequest::new(
            7,
            "listProjects",
            "/ws",
            true,
            serde_json::json!({ "a": 1 }),
        )
    }

    #[tokio::test]
    async fn a_frame_round_trips_head_and_payload() {
        let frame = Frame::encode(&request(), vec![1, 2, 3, 4]).expect("encode");
        let mut wire = Vec::new();
        write_frame(&mut wire, &frame).await.expect("write");

        let mut cursor = std::io::Cursor::new(wire);
        let back = read_frame(&mut cursor)
            .await
            .expect("read")
            .expect("a frame");
        assert_eq!(back.blob, vec![1, 2, 3, 4]);
        let head: ServiceRequest = back.decode().expect("decode");
        assert_eq!(head.id, 7);
        assert_eq!(head.op, "listProjects");
        assert_eq!(head.workspace, "/ws");
        assert!(head.can_write);
    }

    /// Several frames on one stream, with an empty payload in the middle: the reader must find the
    /// third frame's boundary, which it can only do if the second's zero length was honoured.
    #[tokio::test]
    async fn frames_are_read_back_in_order_and_a_clean_end_is_none() {
        let mut wire = Vec::new();
        for (id, blob) in [(1u64, vec![9u8; 10]), (2, Vec::new()), (3, vec![8u8; 3])] {
            let frame = Frame::encode(&ServiceResponse::ok(id, serde_json::json!(null)), blob)
                .expect("encode");
            write_frame(&mut wire, &frame).await.expect("write");
        }
        let mut cursor = std::io::Cursor::new(wire);
        for (id, len) in [(1u64, 10usize), (2, 0), (3, 3)] {
            let frame = read_frame(&mut cursor)
                .await
                .expect("read")
                .expect("a frame");
            assert_eq!(frame.blob.len(), len);
            let head: ServiceResponse = frame.decode().expect("decode");
            assert_eq!(head.id, id);
        }
        assert!(
            read_frame(&mut cursor).await.expect("read").is_none(),
            "a clean end of stream is not an error"
        );
    }

    /// The bound is applied to the **declared** length, before anything is allocated. A reader that
    /// allocated first would reserve 4 GiB for this input and then report a read failure.
    #[tokio::test]
    async fn an_absurd_declared_length_is_refused_without_allocating_it() {
        for (json_len, blob_len) in [(u32::MAX, 0u32), (0, u32::MAX), (MAX_JSON_BYTES + 1, 0)] {
            let mut wire = Vec::new();
            wire.extend_from_slice(&json_len.to_be_bytes());
            wire.extend_from_slice(&blob_len.to_be_bytes());
            let mut cursor = std::io::Cursor::new(wire);
            let err = read_frame(&mut cursor)
                .await
                .expect_err("a length over the ceiling ends the connection");
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidData,
                "{json_len}/{blob_len}"
            );
        }
    }

    /// An EOF *inside* a frame is a peer that died mid-write, which is not the same as one that
    /// finished — and must not be reported as one, or a truncated image would be handed on as a
    /// complete one.
    #[tokio::test]
    async fn a_truncated_frame_is_an_error_rather_than_an_end_of_stream() {
        let frame = Frame::encode(&request(), vec![1, 2, 3, 4]).expect("encode");
        let mut wire = Vec::new();
        write_frame(&mut wire, &frame).await.expect("write");
        wire.truncate(wire.len() - 2);
        let mut cursor = std::io::Cursor::new(wire);
        let err = read_frame(&mut cursor).await.expect_err("truncated");
        assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn a_debug_of_a_request_never_prints_the_secret() {
        let request = request().with_secret(Some("sk-live-000111222".to_string()));
        let rendered = format!("{request:?}");
        assert!(!rendered.contains("sk-live"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
        // And the frame's own Debug shows lengths, not contents.
        let frame = Frame::encode(&request, b"PNG-bytes".to_vec()).expect("encode");
        let rendered = format!("{frame:?}");
        assert!(!rendered.contains("sk-live"), "{rendered}");
        assert!(!rendered.contains("PNG-bytes"), "{rendered}");
    }

    /// The credential is still *on the wire* — it has to be, or the operation cannot pay for
    /// itself — and the redaction above is about logs rather than about the frame.
    #[test]
    fn the_secret_does_travel_in_the_frame_it_is_redacted_from() {
        let request = request().with_secret(Some("sk-live-000111222".to_string()));
        let frame = Frame::encode(&request, Vec::new()).expect("encode");
        let back: ServiceRequest = frame.decode().expect("decode");
        assert_eq!(back.secret.as_deref(), Some("sk-live-000111222"));
        // And a request without one does not carry the key at all, rather than carrying a null.
        let bare = Frame::encode(
            &super::ServiceRequest::new(1, "x", "/w", false, serde_json::json!({})),
            Vec::new(),
        )
        .expect("encode");
        assert!(!String::from_utf8_lossy(&bare.json).contains("secret"));
    }

    #[test]
    fn a_reply_with_both_halves_or_neither_is_refused_rather_than_guessed() {
        let both = ServiceResponse {
            id: 1,
            ok: Some(ServiceOk {
                value: serde_json::json!(1),
            }),
            err: Some(ServiceError::new("X", "y")),
        };
        assert_eq!(
            both.into_result().expect_err("refused").code,
            "SERVICE_PROTOCOL"
        );
        let neither = ServiceResponse {
            id: 1,
            ok: None,
            err: None,
        };
        assert_eq!(
            neither.into_result().expect_err("refused").code,
            "SERVICE_PROTOCOL"
        );
        // And the two well-formed shapes still work.
        assert_eq!(
            ServiceResponse::ok(1, serde_json::json!(5))
                .into_result()
                .expect("ok"),
            serde_json::json!(5)
        );
        assert_eq!(
            ServiceResponse::err(1, ServiceError::recoverable("A", "b"))
                .into_result()
                .expect_err("err")
                .code,
            "A"
        );
    }

    /// A void success is a success, and survives the round trip as one.
    ///
    /// The bug this pins: with `ok: Option<Value>`, `ServiceResponse::ok(1, Value::Null)`
    /// serialised to `"ok": null` and deserialised back to `None`, so a call that succeeded with
    /// nothing to report arrived as "the service answered with neither a result nor an error".
    #[tokio::test]
    async fn a_success_carrying_null_survives_the_wire_as_a_success() {
        for value in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!(0),
            serde_json::json!(false),
            serde_json::json!([]),
        ] {
            let frame =
                Frame::encode(&ServiceResponse::ok(1, value.clone()), Vec::new()).expect("encode");
            let mut wire = Vec::new();
            write_frame(&mut wire, &frame).await.expect("write");
            let mut cursor = std::io::Cursor::new(wire);
            let back = read_frame(&mut cursor)
                .await
                .expect("read")
                .expect("a frame");
            let head: ServiceResponse = back.decode().expect("decode");
            assert_eq!(
                head.into_result()
                    .unwrap_or_else(|err| panic!("{value} came back as {err}")),
                value
            );
        }
    }

    #[test]
    fn an_oversize_frame_is_refused_on_the_way_out_too() {
        let frame = Frame {
            json: b"{}".to_vec(),
            blob: vec![0u8; MAX_BLOB_BYTES as usize + 1],
        };
        let err = frame.check().expect_err("over the payload ceiling");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }
}
