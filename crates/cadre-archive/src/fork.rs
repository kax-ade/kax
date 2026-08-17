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
    Sealed,
};
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveUnwrapMaterial, ArchiveVendorSchema, SessionForkEvent,
};

use crate::archiver::ContentsQuery;
use crate::error::{ArchiveError, Result};
use crate::http::{HttpRequest, HttpTransport};
use crate::paths::{
    reconstruct_claude_path, reconstruct_codex_path, ClaudePathOptions, CodexPathOptions,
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
    pub now: Option<chrono::DateTime<chrono::Utc>>,
    /// Path overrides.
    pub claude_paths: ClaudePathOptions,
    /// Path overrides.
    pub codex_paths: CodexPathOptions,
}

/// Download every chunk and reassemble the transcript.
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

    let mut session_keys: HashMap<i64, String> = HashMap::new();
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

    let mut sorted: Vec<_> = contents.chunks.iter().collect();
    sorted.sort_by(|a, b| {
        key_of(a.key_id)
            .cmp(&key_of(b.key_id))
            .then_with(|| key_of(a.index).cmp(&key_of(b.index)))
    });

    let mut out = Vec::new();
    for chunk in sorted {
        let key_id = key_of(chunk.key_id);
        let index = key_of(chunk.index);
        let Some(session_key) = session_keys.get(&key_id) else {
            return Err(ArchiveError::message(format!(
                "chunk {key_id}:{index} has no grant unwrap"
            )));
        };
        let response = transport
            .send(HttpRequest {
                method: "GET",
                url: chunk.get_url.clone(),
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
        // The plaintext inside the box is the base64 *text* of the delta — see
        // `SessionArchiver::flush_inner`. Two decodes, therefore, not one.
        let plaintext_b64 = secretbox_open(
            &Sealed {
                nonce: chunk.nonce.clone(),
                ciphertext: b64_encode(&response.body),
            },
            session_key,
        )
        .ok_or_else(|| {
            ArchiveError::message(format!("chunk {key_id}:{index} decryption failed"))
        })?;
        out.extend_from_slice(&b64_decode(&plaintext_b64)?);
    }
    Ok(out)
}

/// Restore a forked session's transcript to where its CLI will find it.
///
/// # Errors
/// If the event carries no `cwd`, the archive's vendor disagrees with the event's, decryption
/// fails, or the file cannot be written.
pub async fn restore_fork_transcript(
    event: &SessionForkEvent,
    deps: &ForkDeps,
) -> Result<PathBuf> {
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
    let path = match event.vendor {
        ArchiveVendorSchema::Claude => {
            reconstruct_claude_path(&event.new_session_id, cwd, &deps.claude_paths).await?
        }
        ArchiveVendorSchema::Codex => {
            reconstruct_codex_path(
                &event.new_session_id,
                deps.now.unwrap_or_else(chrono::Utc::now),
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
        ArchiveVendorSchema::Gemini => {
            return Err(ArchiveError::message(
                "cannot restore a gemini transcript: an ACP agent is not resumed from a file, so \
                 there is no vendor layout to write this archive into",
            ))
        }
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
