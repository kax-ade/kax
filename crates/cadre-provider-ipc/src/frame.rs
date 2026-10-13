//! The frame: `u32 BE length | JSON bytes`, bounded before anything is allocated.
//!
//! The same conventions as `cadre-plugin-ipc` — big-endian length prefix, the declared length
//! checked against a ceiling **before** a buffer is reserved, a clean EOF between frames is `None`
//! and an EOF inside one is an error — with one difference that is the point of a separate crate:
//! there is no binary payload. A provider worker moves conversation events, not images, so a frame
//! is one JSON-RPC message and nothing else.
//!
//! The ceiling is a parameter rather than a constant because the two ends need different ones in
//! tests (an oversized-frame test should not have to write 4 MiB) and because the supervisor, not
//! the worker, decides what it will accept. [`HARD_MAX_FRAME_BYTES`] bounds the parameter itself.

use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

/// The ceiling both ends use unless told otherwise.
///
/// Large next to any real event — a tool result with a sizeable file in it is tens of kilobytes —
/// and small enough that a corrupt or hostile prefix cannot ask for a meaningful allocation.
pub const DEFAULT_MAX_FRAME_BYTES: u32 = 4 * 1024 * 1024;

/// No configuration may raise the ceiling above this.
pub const HARD_MAX_FRAME_BYTES: u32 = 64 * 1024 * 1024;

/// Why a frame could not be read or written.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    /// The declared (or actual) length is over the ceiling. Fatal for the connection: a peer that
    /// sent one is not a peer whose next frame boundary is known.
    #[error("a provider worker frame of {len} bytes exceeds the {limit}-byte limit")]
    Oversize { len: u64, limit: u32 },
    /// The stream ended part-way through a frame — a peer that died mid-write.
    #[error("the provider worker stream ended in the middle of a frame")]
    Truncated,
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// Clamp a configured ceiling into `1..=HARD_MAX_FRAME_BYTES`.
#[must_use]
pub fn clamp_limit(limit: u32) -> u32 {
    limit.clamp(1, HARD_MAX_FRAME_BYTES)
}

/// Write one frame and flush it.
///
/// Refuses a body over `limit` **before writing anything**, so an oversized outbound message is a
/// local error rather than a frame the peer has to hang up on.
///
/// # Errors
///
/// [`FrameError::Oversize`], or whatever the writer reports.
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    body: &[u8],
    limit: u32,
) -> Result<(), FrameError> {
    let limit = clamp_limit(limit);
    if body.len() as u64 > u64::from(limit) {
        return Err(FrameError::Oversize {
            len: body.len() as u64,
            limit,
        });
    }
    // The check above proves the length fits a `u32`.
    let len = u32::try_from(body.len()).unwrap_or(u32::MAX);
    writer.write_all(&len.to_be_bytes()).await?;
    writer.write_all(body).await?;
    writer.flush().await?;
    Ok(())
}

/// Read one frame, or `None` at a clean end of stream.
///
/// # Errors
///
/// [`FrameError::Oversize`] for a declared length over `limit` (nothing is allocated for it),
/// [`FrameError::Truncated`] for an EOF inside a frame, or whatever the reader reports.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    limit: u32,
) -> Result<Option<Vec<u8>>, FrameError> {
    let limit = clamp_limit(limit);
    let mut header = [0u8; 4];
    // Read the header byte by byte-range so a partial header is told apart from a clean EOF.
    let mut filled = 0;
    while filled < header.len() {
        let n = reader.read(&mut header[filled..]).await?;
        if n == 0 {
            return if filled == 0 {
                Ok(None)
            } else {
                Err(FrameError::Truncated)
            };
        }
        filled += n;
    }
    let len = u32::from_be_bytes(header);
    if len > limit {
        return Err(FrameError::Oversize {
            len: u64::from(len),
            limit,
        });
    }
    let mut body = vec![0u8; len as usize];
    match reader.read_exact(&mut body).await {
        Ok(_) => Ok(Some(body)),
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => Err(FrameError::Truncated),
        Err(err) => Err(FrameError::Io(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frames_round_trip_in_order_and_a_clean_end_is_none() {
        let mut wire = Vec::new();
        for body in [&b"{}"[..], b"", b"{\"a\":1}"] {
            write_frame(&mut wire, body, 64).await.expect("write");
        }
        let mut cursor = std::io::Cursor::new(wire);
        for body in [&b"{}"[..], b"", b"{\"a\":1}"] {
            let got = read_frame(&mut cursor, 64)
                .await
                .expect("read")
                .expect("frame");
            assert_eq!(got, body);
        }
        assert!(read_frame(&mut cursor, 64).await.expect("read").is_none());
    }

    /// The bound applies to the **declared** length: a reader that allocated first would reserve
    /// 4 GiB here and then report a read failure.
    #[tokio::test]
    async fn an_absurd_declared_length_is_refused_without_allocating_it() {
        for len in [u32::MAX, 65] {
            let mut cursor = std::io::Cursor::new(len.to_be_bytes().to_vec());
            let err = read_frame(&mut cursor, 64).await.expect_err("refused");
            assert!(
                matches!(err, FrameError::Oversize { limit: 64, .. }),
                "{err}"
            );
        }
    }

    #[tokio::test]
    async fn a_truncated_header_or_body_is_an_error_not_an_end() {
        let mut cursor = std::io::Cursor::new(vec![0u8, 0]);
        assert!(matches!(
            read_frame(&mut cursor, 64).await,
            Err(FrameError::Truncated)
        ));
        let mut wire = Vec::new();
        write_frame(&mut wire, b"{\"abc\":1}", 64)
            .await
            .expect("write");
        wire.truncate(wire.len() - 2);
        let mut cursor = std::io::Cursor::new(wire);
        assert!(matches!(
            read_frame(&mut cursor, 64).await,
            Err(FrameError::Truncated)
        ));
    }

    #[tokio::test]
    async fn an_oversized_body_is_refused_before_anything_is_written() {
        let mut wire = Vec::new();
        let err = write_frame(&mut wire, &[b'x'; 65], 64)
            .await
            .expect_err("refused");
        assert!(matches!(err, FrameError::Oversize { len: 65, .. }));
        assert!(wire.is_empty(), "nothing reached the wire");
    }

    #[test]
    fn a_configured_limit_cannot_exceed_the_hard_ceiling_or_be_zero() {
        assert_eq!(clamp_limit(u32::MAX), HARD_MAX_FRAME_BYTES);
        assert_eq!(clamp_limit(0), 1);
    }
}
