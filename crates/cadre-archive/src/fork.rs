//! The read path: turn an archive back into a transcript file a vendor CLI will resume from.
//!
//! Port of `archive/fork.ts`. This is the **only** consumer of everything the archiver writes,
//! which makes it the place where the key-epoch invariant is actually cashed in:
//!
//! ```text
//!   unwraps ──┬─ keyId 0 ─▶ boxOpen ─▶ K_s(0) ─┐
//!             └─ keyId 1 ─▶ boxOpen ─▶ K_s(1) ─┤   sessionKeys: keyId → K_s
//!                                              ▼
//!   chunks sorted by (keyId, index) ─▶ secretboxOpen(chunk, sessionKeys[chunk.keyId]) ─▶ concat
//! ```
//!
//! The session key is chosen **by the chunk's `keyId`**. An archive whose epochs and keys were
//! mispaired — the exact failure the archiver's locking prevents — fails here and nowhere
//! earlier: `secretbox_open` returns `None`, and there is no fallback, because there is nothing
//! to fall back to.
//!
//! Two ordering details that are not incidental:
//!
//! - Chunks are sorted by `(keyId, index)`, not by `index` alone. Indices are archive-wide and
//!   monotone in practice, but the epoch is the primary key of the *decryption* and sorting by
//!   it keeps the reassembly correct even if the relay ever renumbers within an epoch.
//! - Every grant unwrap is opened *before* any chunk is fetched. A missing epoch is then a clean
//!   error instead of a half-written transcript.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use cadre_crypto::{
    b64_decode, b64_encode, box_open, convert_public_key, convert_secret_key, secretbox_open,
    sha256_hex, Sealed,
};
use cadre_protocol::generated::{
    ArchiveChunkEncodingSchema, ArchiveContentsResponse, ArchiveUnwrapMaterial,
    ArchiveVendorSchema, SessionForkEvent,
};
use futures::stream::{self, StreamExt};
use time::UtcDateTime;

use crate::archiver::ContentsQuery;
use crate::error::{ArchiveError, Result};
use crate::http::{HttpRequest, HttpTransport};
use crate::paths::{
    reconstruct_claude_path, reconstruct_codex_path, ClaudePathOptions, CodexPathOptions,
    CodexRolloutTime,
};

/// The one relay call fork restore makes.
#[async_trait]
pub trait ForkArchiveClient: Send + Sync {
    /// `GET /archives/:id/contents`, optionally asking the relay to mint a fork grant.
    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: ContentsQuery,
    ) -> Result<ArchiveContentsResponse>;
}

/// Injected environment for [`restore_fork_transcript`].
pub struct ForkDeps {
    /// Relay.
    pub client: Arc<dyn ForkArchiveClient>,
    /// This machine's id; when set, the relay is asked to mint a grant for it.
    pub machine_id: Option<String>,
    /// This machine's 64-byte ed25519 secret key, base64. Converted to curve25519 to open the
    /// grants.
    pub machine_secret_key: String,
    /// Fetches the presigned chunk objects.
    pub transport: Arc<dyn HttpTransport>,
    /// Clock for the Codex rollout filename.
    pub now: Option<CodexRolloutTime>,
    /// Path overrides.
    pub claude_paths: ClaudePathOptions,
    /// Path overrides.
    pub codex_paths: CodexPathOptions,
}

/// One chunk's fetch, resolved down to owned values.
///
/// Owned rather than borrowed for a lifetime reason: a closure handed a tuple of references must
/// implement `FnOnce` for *any* pair of lifetimes to be usable inside a stream combinator, and a
/// closure cannot infer that. `rustc` reports the failure as "implementation of `FnOnce` is not
/// general enough" — and reports it at the *caller* in `cadre-daemon`, while this crate still
/// compiles alone, which is why the three `String`s below are worth more than they cost. They are
/// three short clones against one network round trip.
struct PlannedChunk {
    key_id: i64,
    index: i64,
    url: String,
    encoding: ArchiveChunkEncodingSchema,
    sha256: Option<String>,
    nonce: String,
    session_key: Option<String>,
}

/// Fetch one chunk, verify its SHA-256 digest when recorded (#169 §4.6), and decode or open it,
/// yielding the plaintext delta.
async fn fetch_chunk(transport: &dyn HttpTransport, planned: PlannedChunk) -> Result<Vec<u8>> {
    let PlannedChunk {
        key_id,
        index,
        url,
        encoding,
        sha256,
        nonce,
        session_key,
    } = planned;
    let response = transport
        .send(HttpRequest {
            method: "GET",
            url,
            headers: Vec::new(),
            body: None,
        })
        .await?;
    if !response.ok() {
        return Err(ArchiveError::message(format!(
            "chunk {key_id}:{index} returned {}",
            response.status
        )));
    }
    let expected_digest = sha256.as_deref().filter(|s| !s.is_empty());
    if encoding == ArchiveChunkEncodingSchema::Raw && expected_digest.is_none() {
        return Err(ArchiveError::message(format!(
            "raw chunk {key_id}:{index} is missing required sha256 digest"
        )));
    }
    if let Some(expected) = expected_digest {
        let actual = sha256_hex(&response.body);
        if actual != expected {
            return Err(ArchiveError::message(format!(
                "chunk {key_id}:{index} digest mismatch: expected {expected}, got {actual}"
            )));
        }
    }
    if encoding == ArchiveChunkEncodingSchema::Raw {
        return Ok(response.body);
    }
    let session_key = session_key.ok_or_else(|| {
        ArchiveError::message(format!("chunk {key_id}:{index} has no grant unwrap"))
    })?;
    // The plaintext inside the box is the base64 *text* of the delta — see
    // `SessionArchiver::flush_inner`. Two decodes, therefore, not one.
    let plaintext_b64 = secretbox_open(
        &Sealed {
            nonce,
            ciphertext: b64_encode(&response.body),
        },
        &session_key,
    )
    .ok_or_else(|| ArchiveError::message(format!("chunk {key_id}:{index} decryption failed")))?;
    // `?` rather than returning the `Result` whole: `b64_decode` fails with a `CryptoError` and
    // this function's error type is the crate's, so the conversion the sequential loop got from
    // its own `?` has to happen here too.
    Ok(b64_decode(&plaintext_b64)?)
}

/// How many chunk downloads are in flight at once.
///
/// The work here is one presigned `GET` per chunk, so the cost is round-trip latency rather than
/// anything this process computes — the shape that concurrency actually helps, and the one place in
/// the restore path where it does. Eight because a restore should saturate a link without behaving
/// like a load test against object storage; the decrypt that follows each fetch is microseconds of
/// secretbox and does not want its own pool.
const CHUNK_CONCURRENCY: usize = 8;

/// Download every chunk and reassemble the transcript.
///
/// Chunks are fetched concurrently and concatenated in archive order — see [`CHUNK_CONCURRENCY`].
///
/// # Errors
/// If there is no grant unwrap, the machine key is unusable, a grant or chunk fails to open, or
/// a chunk names an epoch with no grant. Every one of those is fatal: a partially-decrypted
/// transcript resumed by a CLI is worse than a failed restore, because the user cannot tell.
pub async fn download_and_decrypt(
    contents: &ArchiveContentsResponse,
    machine_secret_key_b64: &str,
    transport: &dyn HttpTransport,
) -> Result<Vec<u8>> {
    let mut sorted: Vec<_> = contents.chunks.iter().collect();
    sorted.sort_by(|a, b| {
        key_of(a.key_id)
            .cmp(&key_of(b.key_id))
            .then_with(|| key_of(a.index).cmp(&key_of(b.index)))
    });

    let is_pure_raw = (!sorted.is_empty()
        && sorted
            .iter()
            .all(|c| c.encoding == Some(ArchiveChunkEncodingSchema::Raw)))
        || (sorted.is_empty()
            && contents.archive.archive_mode
                == Some(cadre_protocol::generated::ArchiveModeSchema::Raw));
    let needs_unwraps = !is_pure_raw;

    let mut session_keys: HashMap<i64, String> = HashMap::new();
    if needs_unwraps {
        // Only `grant` material. `owner`/`org` unwraps exist for human recovery and are sealed to
        // keys this daemon does not hold, so including them would turn "not ours to open" into a
        // decryption failure.
        let grants: Vec<_> = contents
            .unwraps
            .iter()
            .filter_map(|unwrap| match unwrap {
                ArchiveUnwrapMaterial::ArchiveUnwrapGrant(grant) => Some(grant),
                _ => None,
            })
            .collect();
        if grants.is_empty() {
            return Err(ArchiveError::message("daemon fork requires a grant unwrap"));
        }

        let recipient_sec = convert_secret_key(machine_secret_key_b64)
            .map_err(|_| ArchiveError::message("invalid machine secret key"))?;

        for grant in grants {
            let sender_pub = convert_public_key(&grant.sender_public_key)
                .ok_or_else(|| ArchiveError::message("invalid sender public key"))?;
            let session_key = box_open(
                &Sealed {
                    ciphertext: grant.boxed.clone(),
                    nonce: grant.nonce.clone(),
                },
                &sender_pub,
                &recipient_sec,
            )
            .ok_or_else(|| ArchiveError::message("grant unwrap failed"))?;
            session_keys.insert(key_of(grant.key_id), session_key);
        }
    }

    // Every chunk's key is resolved **before** any network I/O, and that changes which error a
    // doomed archive reports.
    let mut planned = Vec::with_capacity(sorted.len());
    for chunk in sorted {
        let key_id = key_of(chunk.key_id);
        let index = key_of(chunk.index);
        let encoding = chunk.encoding.unwrap_or(ArchiveChunkEncodingSchema::Sealed);
        let session_key = if encoding == ArchiveChunkEncodingSchema::Raw {
            None
        } else {
            let Some(k) = session_keys.get(&key_id) else {
                return Err(ArchiveError::message(format!(
                    "chunk {key_id}:{index} has no grant unwrap"
                )));
            };
            Some(k.clone())
        };
        planned.push(PlannedChunk {
            key_id,
            index,
            url: chunk.get_url.clone(),
            encoding,
            sha256: chunk.sha256.clone(),
            nonce: chunk.nonce.clone(),
            session_key,
        });
    }

    let mut parts = stream::iter(planned)
        .map(|planned| fetch_chunk(transport, planned))
        .buffered(CHUNK_CONCURRENCY);

    let mut out = Vec::new();
    // `buffered`, not `buffer_unordered`: the chunks were sorted into archive order above and the
    // concatenation below *is* the transcript, so results must arrive in that order. The requests
    // still overlap — only the yielding is ordered — and awaiting them here rather than collecting
    // first keeps the early exit: the first failure in archive order returns, exactly as the
    // sequential loop did, and the in-flight remainder is dropped rather than awaited.
    while let Some(part) = parts.next().await {
        out.extend_from_slice(&part?);
    }
    Ok(out)
}

/// Restore a forked session's transcript to where its CLI will find it.
///
/// # Errors
/// If the event carries no `cwd`, the archive's vendor disagrees with the event's, decryption
/// fails, or the file cannot be written.
pub async fn restore_fork_transcript(event: &SessionForkEvent, deps: &ForkDeps) -> Result<PathBuf> {
    let Some(cwd) = event.cwd.as_deref().filter(|cwd| !cwd.is_empty()) else {
        return Err(ArchiveError::message("fork restore requires cwd"));
    };
    let query = match &deps.machine_id {
        Some(machine_id) => ContentsQuery {
            grant_machine_id: Some(machine_id.clone()),
            grant_session_id: Some(event.new_session_id.clone()),
        },
        None => ContentsQuery::default(),
    };
    let contents = deps
        .client
        .get_archive_contents(&event.archive_session_id, query)
        .await?;
    // Checked before decrypting: a vendor mismatch means the path reconstruction below would put
    // the transcript where nothing looks for it, and writing a correct transcript to the wrong
    // layout is a bug that only shows up as "resume did nothing".
    if contents.archive.vendor != event.vendor {
        return Err(ArchiveError::message("fork archive vendor mismatch"));
    }
    let bytes =
        download_and_decrypt(&contents, &deps.machine_secret_key, deps.transport.as_ref()).await?;
    let path =
        match event.vendor {
            ArchiveVendorSchema::Claude => {
                reconstruct_claude_path(&event.new_session_id, cwd, &deps.claude_paths).await?
            }
            ArchiveVendorSchema::Codex => {
                reconstruct_codex_path(
                    &event.new_session_id,
                    deps.now.unwrap_or_else(|| UtcDateTime::now().into()),
                    &deps.codex_paths,
                )
                .await?
            }
            // **Refused, because there is nowhere honest to put it.** This function's whole job is to
            // write a transcript into the layout the *vendor's own CLI* reads on resume, and an ACP
            // agent has no such layout — it is not resumed from a file at all. The two arms above
            // reconstruct `~/.claude/projects/<slug>/<id>.jsonl` and `~/.codex/sessions/…` because
            // those paths are what `--resume` looks at.
            //
            // Inventing a path would be the failure the comment above this `match` names, in its worst
            // form: a correct transcript written where nothing looks, discovered later as "the fork
            // has no history". So the fork is refused with its cause. Reachable only if a client asks
            // to fork an ACP-vendored session; the daemon refuses that one step earlier
            // (`cadre_protocol::binding::takeover_refusal` is the same family of answer), and this is
            // the fence under it rather than the primary gate.
            ArchiveVendorSchema::Gemini => return Err(ArchiveError::message(
                "cannot restore a gemini transcript: an ACP agent is not resumed from a file, so \
                 there is no vendor layout to write this archive into",
            )),
        };
    tokio::fs::write(&path, &bytes).await?;
    Ok(path)
}

/// `keyId` and `index` are protocol `number`s. Narrowed here, at the one place they are used as
/// map keys and sort keys — a float map key would need `Ord` this crate has no business
/// inventing, and `NaN` would silently sort as "equal to everything".
fn key_of(value: f64) -> i64 {
    if value.is_nan() {
        return 0;
    }
    value.trunc() as i64
}
