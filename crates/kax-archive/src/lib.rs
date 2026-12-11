//! Rust port of `packages/daemon/src/archive` — the daemon half of encrypted transcript
//! archiving: chunk sealing, key-epoch management, the cross-host writer lease, and fork
//! restore.
//!
//! # The invariant this crate exists to preserve
//!
//! > **The key that sealed a chunk must be the key wrapped at `(archiveId, chunk.keyId,
//! > recipient)`.**
//!
//! Break it and that ciphertext is *permanently* unreadable. Nothing errors: the upload
//! succeeds, the manifest looks healthy, and the loss surfaces months later when a human tries
//! to recover the transcript and `secretbox_open` returns `None`. There is no repair — the
//! plaintext only ever existed on a machine that has since deleted it.
//!
//! Three properties conspire to make this easy to break, and none of them is local to this
//! crate:
//!
//! 1. **The relay stamps `chunk.keyId`, not the daemon.** Registration copies
//!    `SessionArchive.currentKeyId` server-side. The daemon can only *say* which epoch it
//!    believes it is sealing for (`expectedKeyId`), and be refused.
//! 2. **Key wraps are upserted per `(archiveId, keyId, recipient)`.** Posting a wrap for an
//!    epoch that already has one **destroys** the previous wrap — the only object in the system
//!    that can open the chunks already written under it.
//! 3. **K_s lives only in memory** ([`SessionKeyStore`], a map with no persistence). Every
//!    daemon restart therefore arrives with a *freshly minted* session key while the archive's
//!    current epoch still wraps the old one.
//!
//! Put together: a resumed session that reused the archive's current epoch would overwrite the
//! wrap protecting everything written before the restart, and would do so silently. So:
//!
//! ## How this port preserves it
//!
//! - **Resuming always claims a new epoch** ([`SessionArchiver::start`]), never reuses one, and
//!   never gates that on `chunkCount` — `chunkCount` counts *confirmed* chunks, so a predecessor
//!   that uploaded and died before confirming is invisible, and its late confirmation would land
//!   under a wrap that had already been overwritten.
//! - **A claimed epoch is advertised only after its wraps exist.** `state.key_id` moves *after*
//!   `post_key_wraps` returns; a failure marks the archiver `failed` while still holding the key
//!   lock, so a queued flush cannot seal into an epoch with no wraps.
//! - **One lock covers claim, publish and seal.** [`SessionArchiver`]'s `run_exclusive` is a
//!   fair `tokio::sync::Mutex` held across the awaits of a rotation, because a rotation assigns
//!   the new session key only *after* awaiting `post_key_wraps` — an overlapping caller that
//!   read the key in between would seal with the previous one and register it under the new
//!   epoch.
//! - **`expectedKeyId` rides on both register and confirm**, and a `409 key_epoch_changed` drops
//!   the sealed bytes and leaves the offset alone so the next tick re-seals under the new key.
//!   Discarding ciphertext is always cheaper than writing ciphertext no wrap can open.
//! - **The two 409s are told apart by `code`.** `key_epoch_changed` is a re-seal;
//!   `chunk_already_confirmed` resyncs the counters from the manifest. Treating them alike
//!   stalls archiving forever after one lost confirmation.
//!
//! Every one of those bullets has a test in `tests/archiver.rs` that was watched failing with
//! the guard removed; see that file's header for the mutation log.
//!
//! # What is fenced against what
//!
//! Self-consistent Rust tests cannot establish that this port writes the *same archive* the
//! TypeScript writes, so both directions are checked against the TypeScript itself:
//!
//! | direction | mechanism |
//! |---|---|
//! | TS → Rust | `tests/fork.rs` reads the frozen two-epoch archive out of `packages/crypto/src/vectors/golden-vectors.ts` through this crate's [`fork::download_and_decrypt`] and asserts the reassembled JSONL. |
//! | Rust → TS | `src/bin/emit_archive.rs` drives a real [`SessionArchiver`] against an in-memory relay and emits what it wrote; `interop/verify-rust-archive.mjs` feeds that to **`packages/daemon/src/archive/fork.ts`** — the TypeScript production reader — and asserts the transcript comes back byte-identical. |
//!
//! The second is the one that matters for the invariant: `download_and_decrypt` selects the
//! session key *by the chunk's `keyId`*, so an archive whose epochs and keys were mispaired
//! fails there and nowhere else.
//!
//! # Module map
//!
//! | module | TypeScript counterpart |
//! |---|---|
//! | [`archiver`] | `archive/archiver.ts` |
//! | [`client`] | `archive/client.ts` |
//! | [`fence`] | `archive/fence.ts` |
//! | [`fork`] | `archive/fork.ts` |
//! | [`key_store`] | `archive/key-store.ts` |
//! | [`paths`] | `archive/paths.ts` |
//! | [`http`] | the `fetchImpl?: typeof fetch` injection point, made explicit |

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod archiver;
pub mod client;
pub mod error;
pub mod fence;
pub mod fork;
pub mod http;
pub mod key_store;
pub mod paths;

pub use archiver::{
    ArchiveClientLike, ArchiverDeps, ArchiverInit, ArchiverState, ArchiverStatus, BuiltProjection,
    ContentsQuery, FsTranscriptSource, KeyRotationSink, NowFn, OrgKeyTofuFn, ProjectionSource,
    RelayArchiveGrantee, RelayGranteeSource, SessionArchiver, TranscriptSource,
    TrustedRecoveryKeys, FLUSH_PERIOD_MS, FLUSH_SIZE_THRESHOLD, MAX_CONSECUTIVE_FAILURES,
};
pub use client::{ArchiveClient, ArchiveClientOptions};
pub use error::{ArchiveError, Result};
pub use fence::{
    claim_writer_lease, fence_counter_path, publish_writer_lease, record_observed_epoch,
    revoke_writer_lease, writer_lease_for, ClaimOptions,
};
pub use fork::{download_and_decrypt, restore_fork_transcript, ForkArchiveClient, ForkDeps};
pub use http::{HttpRequest, HttpResponse, HttpTransport};
pub use key_store::SessionKeyStore;
pub use paths::{
    claude_project_hash_for, claude_projects_root, codex_sessions_root, reconstruct_claude_path,
    reconstruct_codex_path, ClaudePathOptions, CodexPathOptions,
};
