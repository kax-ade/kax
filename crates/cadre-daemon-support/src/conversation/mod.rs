//! Conversations, bindings and the transcript vault — `packages/daemon/src/conversation/`.
//!
//! Two halves of the split `2026-06-26-transcript-archival-design.md` §2.2 describes:
//!
//! * [`store`] — the durable rows. Conversations, their vendor artifacts, the binding lineage,
//!   and the PTY processes this daemon owns. **Paths and ids, never transcript content.**
//! * [`vault`] — durability layers 1–3. Read the vendor's retention setting; mirror an *owned*
//!   transcript byte-for-byte; put one back where the vendor keeps it so plain `claude --resume`
//!   works on a conversation older than the vendor's own retention window.
//!
//! # Why this is `rusqlite` and not something lighter
//!
//! The store's contract is not "persist some rows". It is that it reads and writes **the same
//! `~/.cadre/cadre.db`** the TypeScript `node:sqlite` store writes — §1.2 chose `node:sqlite`
//! specifically so "a future Rust daemon reads it through `rusqlite` with no migration", and this
//! is that daemon. The schema string and the migration list below are byte-identical to
//! `store.ts`'s, because the same file has to satisfy both.

pub mod store;
pub mod vault;

#[cfg(test)]
mod tests;

pub use store::{
    ArtifactRecord, BindingRecord, ConversationError, ConversationRecord, ConversationStore,
    LiveSessionRecord, LiveSessionStore, SqliteConversationStore, UnfiledConversation,
};
pub use vault::{
    cleanup_threat, read_cleanup_period_days, CaptureLoop, CaptureResult, CleanupThreat,
    TranscriptVault, DEFAULT_CLEANUP_PERIOD_DAYS,
};
