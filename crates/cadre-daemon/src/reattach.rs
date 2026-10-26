//! Re-linking a transcript to the CADRE chat that wrote it (#1476).
//!
//! # What went wrong
//!
//! A conversation is tied to its vendor transcript by one `artifact` row in `cadre.db`, written by
//! the capture loop ([`crate::durability`]) under the native id the daemon *knows*. Since the Claude
//! driver moved to the Agent SDK host, the daemon stopped telling the CLI which id to use and the
//! driver stopped reporting the id the CLI chose. So the CLI minted one, the daemon never learned
//! it, and the row was never written:
//!
//! - discovery found `<minted id>.jsonl`, nothing claimed it, and it was listed a second time as a
//!   conversation somebody else started, under Claude's own title;
//! - the chat itself had no transcript, so older messages, its title and a provider switch all
//!   reported that there was none.
//!
//! The spawn path is fixed at the source (the host names the transcript again, and the driver
//! reports the id it ends up with). This module is the other half: what discovery does with a
//! transcript the fix arrived too late for.
//!
//! # Two cases, and the evidence each one needs
//!
//! - **The chat is in this daemon's memory** ([`SessionManager::attach_claimed_transcript`]). Its
//!   id is known — the transcript's stem is the chat's own session id, or the id its agent reported
//!   — so the match is exact. Discovery has already declined to list it; this files the row the
//!   capture loop has not.
//! - **The chat is not** ([`SessionManager::attach_orphan_transcript`]): the daemon restarted, and
//!   the chat's row survives only in `cadre.db`, which never recorded the minted id. The match is
//!   therefore by **circumstance**, and is made only when it is unambiguous: a transcript CADRE's
//!   own host started (its `entrypoint`), created while exactly one conversation was bound to that
//!   vendor in that directory — counting conversations that have a transcript filed already — and
//!   that one has none. Two candidates, or none, and nothing is attached — a duplicate left in the
//!   list is a nuisance; two conversations merged into one is data loss.
//!
//! In the second case the transcript **is** still listed, and must be: after a restart it is the
//! only row the chat has. What changes is that it is filed under the conversation that ran it, so
//! resuming it continues that conversation's lineage rather than starting a new one.

use std::path::Path;

use cadre_daemon_support::conversation::store::ArtifactRecord;
use cadre_protocol::generated::Vendor;

use crate::manager::SessionManager;
use crate::state::Origin;

/// How far a transcript's creation may sit outside a binding's span and still belong to it.
///
/// Both stamps are this machine's clock, so the slack is for rounding and for the CLI writing its
/// first record a moment after the daemon closed a binding it was replacing, not for clock skew.
const BINDING_SLACK_MS: i64 = 5_000;

/// What discovery hands the repair about one transcript.
#[derive(Clone, Copy, Debug)]
pub struct FoundTranscript<'a> {
    pub vendor: Vendor,
    /// The transcript's own id: Claude's file stem, Codex's thread id.
    pub native_id: &'a str,
    /// Where the transcript says it ran.
    pub cwd: &'a str,
    pub path: &'a Path,
    /// When the file was created, in epoch milliseconds, where the filesystem records it.
    pub created_ms: Option<i64>,
    pub machine_id: &'a str,
}

/// Do two working directories name the same folder?
///
/// **Lexical first, and platform-blind on purpose**, so that the Windows spellings are compared the
/// same way on every machine the tests run on: separators unified, a trailing separator and a
/// `\\?\` verbatim prefix dropped, and a drive-letter or UNC path compared without regard to case,
/// because Windows does. A cwd CADRE wrote as `C:\Users\a\wt` and one Claude recorded as
/// `c:/users/a/wt/` are the same folder.
///
/// Case-folding a drive path is a judgement, stated: Windows can mark one folder case-sensitive, and
/// there `Foo` and `foo` differ. It is accepted because the repair never rests on the folder alone —
/// a transcript in `foo` was written by a chat bound in `foo`, which then counts as a second owner
/// and the repair refuses. What the folding buys is the common case: Claude records the cwd its
/// process had, which on Windows need not be spelled the way CADRE spelled it.
///
/// Then the filesystem, for what spelling cannot see: a symlinked prefix such as macOS's `/tmp`,
/// which Claude records as `/private/tmp`. Both sides must resolve for that to count, so a folder
/// that is gone compares by spelling alone.
#[must_use]
pub fn same_directory(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if lexical_key(a) == lexical_key(b) {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => lexical_key(&a.to_string_lossy()) == lexical_key(&b.to_string_lossy()),
        _ => false,
    }
}

/// The comparable spelling of a directory. See [`same_directory`].
fn lexical_key(path: &str) -> String {
    // Not trimmed: a Windows folder name can end in a space, and that is a different folder.
    let mut key = path.replace('\\', "/");
    for verbatim in ["//?/UNC/", "//?/", "//./"] {
        if let Some(rest) = key.strip_prefix(verbatim) {
            key = if verbatim.ends_with("UNC/") {
                format!("//{rest}")
            } else {
                rest.to_string()
            };
            break;
        }
    }
    while key.len() > 1 && key.ends_with('/') && !key.ends_with(":/") {
        key.pop();
    }
    let bytes = key.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    let unc = key.starts_with("//");
    if drive || unc {
        key = key.to_lowercase();
    }
    key
}

/// Is `at` inside one of these binding spans, give or take [`BINDING_SLACK_MS`]?
fn inside_a_binding(bindings: &[(String, Option<String>)], at: i64) -> bool {
    bindings.iter().any(|(started, ended)| {
        let Some(started) = crate::session::parse_ms(started) else {
            return false;
        };
        let ended = match ended {
            None => i64::MAX,
            Some(ended) => match crate::session::parse_ms(ended) {
                Some(ended) => ended.saturating_add(BINDING_SLACK_MS),
                // A close stamp that does not parse says nothing; the span is not evidence.
                None => return false,
            },
        };
        at >= started - BINDING_SLACK_MS && at <= ended
    })
}

impl SessionManager {
    /// File the `artifact` row for a transcript a chat in this daemon's memory owns, if it has none.
    ///
    /// Discovery calls this for a transcript [`Self::is_claimed`] said is ours, so it is not listed;
    /// what can still be missing is the row. The chat is found by **id** — its own session id is the
    /// transcript's stem, or its agent reported that id — and must have run in the same directory.
    /// Returns the conversation the row was filed under, or `None` when nothing needed filing.
    pub async fn attach_claimed_transcript(&self, found: FoundTranscript<'_>) -> Option<String> {
        let store = self.inner.deps.conversations.clone()?;
        let owner = self.inner.with_state(|state| {
            state.conversation_of.iter().find_map(|(session_id, live)| {
                let ours = session_id == found.native_id
                    || live.native_session_id.as_deref() == Some(found.native_id)
                    || state
                        .sessions
                        .get(session_id)
                        .and_then(crate::session::Session::vendor_session_id)
                        .as_deref()
                        == Some(found.native_id);
                (ours
                    && live.binding.vendor == found.vendor
                    && live.artifact_filed.as_deref() != Some(found.native_id))
                .then(|| {
                    (
                        session_id.clone(),
                        live.conversation_id.clone(),
                        live.cwd.clone(),
                        state.state_of(session_id)
                            == cadre_protocol::generated::SessionState::Alive,
                    )
                })
            })
        });
        let (session_id, conversation_id, cwd, alive) = owner?;
        if !same_directory(&cwd, found.cwd) {
            return None;
        }
        match store.conversation_for_native_id(found.native_id).await {
            // Filed already — by a capture pass that ran since, or under another conversation,
            // which this must never move.
            Ok(Some(_)) | Err(_) => return None,
            Ok(None) => {}
        }
        let record = ArtifactRecord {
            conversation_id: conversation_id.clone(),
            vendor: found.vendor,
            native_session_id: found.native_id.to_string(),
            machine_id: found.machine_id.to_string(),
            path: found.path.to_string_lossy().into_owned(),
            project_key: None,
            subpath: None,
            seq_from: None,
            seq_to: None,
            owned: alive,
        };
        if let Err(err) = store.record_artifact(record).await {
            eprintln!("[daemon] filing the transcript of {session_id} failed: {err}");
            return None;
        }
        self.inner.with_state(|state| {
            state.claimed_native_ids.insert(found.native_id.to_string());
            if let Some(live) = state.conversation_of.get_mut(&session_id) {
                live.native_session_id
                    .get_or_insert_with(|| found.native_id.to_string());
                live.artifact_filed = Some(found.native_id.to_string());
            }
        });
        Some(conversation_id)
    }

    /// Attach a CADRE-started transcript nothing claims to the stored conversation that ran it, when
    /// exactly one can have (#1476). See the module header for the rules and why each is needed.
    ///
    /// The caller still lists the transcript — after a restart it is the chat's only row — and this
    /// files it under that conversation and marks it tracked, so resuming it continues the
    /// conversation rather than minting another. Returns the conversation, or `None` when there was
    /// nothing to attach or more than one place it could go.
    pub async fn attach_orphan_transcript(&self, found: FoundTranscript<'_>) -> Option<String> {
        let store = self.inner.deps.conversations.clone()?;
        let created = found.created_ms?;
        match store.conversation_for_native_id(found.native_id).await {
            Ok(None) => {}
            // Already filed — the normal state of every transcript that was never broken.
            Ok(Some(_)) | Err(_) => return None,
        }
        let bound = match store.conversations_bound_to(found.vendor).await {
            Ok(bound) => bound,
            Err(err) => {
                eprintln!("[daemon] reading conversations to repair failed: {err}");
                return None;
            }
        };
        // Conversations this daemon is running: their ids are known, so if this transcript were one
        // of theirs it would have been claimed. They still count as possible owners below — one
        // whose agent never named its transcript is exactly the case this cannot rule out.
        let in_memory: std::collections::HashSet<String> = self.inner.with_state(|state| {
            state
                .conversation_of
                .values()
                .map(|live| live.conversation_id.clone())
                .collect()
        });
        /*
          **Every conversation that could have written it is a candidate, filed or not.** One with a
          transcript filed already may have written a second (a `/clear`, a fork) that an older
          daemon never filed; leaving it out of the count would hand that second transcript to the
          one *unfiled* neighbour that happened to be bound at the same time. The span is checked
          first because it is arithmetic, and the folder second because it may touch the disk.
        */
        let mut owners = bound.into_iter().filter(|candidate| {
            inside_a_binding(&candidate.bindings, created)
                && same_directory(&candidate.cwd, found.cwd)
        });
        let conversation = owners.next()?;
        if owners.next().is_some() {
            // Two conversations ran here at that moment. Either could own it; neither gets it.
            return None;
        }
        if conversation.filed || in_memory.contains(&conversation.id) {
            return None;
        }
        let record = ArtifactRecord {
            conversation_id: conversation.id.clone(),
            vendor: found.vendor,
            native_session_id: found.native_id.to_string(),
            machine_id: found.machine_id.to_string(),
            path: found.path.to_string_lossy().into_owned(),
            project_key: None,
            subpath: None,
            seq_from: None,
            seq_to: None,
            // No binding of this daemon is executing it; it is filed, not captured.
            owned: false,
        };
        if let Err(err) = store.record_artifact(record).await {
            eprintln!(
                "[daemon] attaching {} to its conversation failed: {err}",
                found.native_id
            );
            return None;
        }
        self.inner.with_state(|state| {
            // The roster's `tracked` axis: this transcript has a conversation row now.
            state
                .tracked_sessions
                .insert(found.native_id.to_string(), true);
            // Re-published only if it is on the roster already; otherwise its first `created`
            // carries the flag. `created` is how the manager re-sends a changed row (`mark_title`).
            if state.origins.get(found.native_id) == Some(&Origin::Discovered)
                && state.summaries.contains_key(found.native_id)
            {
                state.emit_lifecycle(
                    found.native_id,
                    cadre_protocol::generated::SessionLifecycleChange::Created,
                    None,
                );
            }
        });
        Some(conversation.id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_spellings_of_one_folder_are_the_same_folder() {
        let wt = r"C:\Users\ada\.cadre\worktrees\GameDesinger\fd187b79";
        assert!(same_directory(
            wt,
            "c:/users/ada/.cadre/worktrees/gamedesinger/fd187b79"
        ));
        assert!(same_directory(wt, &format!("{wt}\\")));
        assert!(same_directory(&format!(r"\\?\{wt}"), wt));
        assert!(same_directory(
            r"\\server\share\proj",
            r"\\?\UNC\Server\Share\proj"
        ));
        assert!(same_directory(r"C:\", "c:/"));
    }

    #[test]
    fn different_folders_stay_different() {
        assert!(!same_directory(
            r"C:\Users\ada\wt\fd187b79",
            r"C:\Users\ada\wt\09a3c126"
        ));
        // A worktree is not its project.
        assert!(!same_directory(
            r"C:\Users\ada\GameDesinger",
            r"C:\Users\ada\GameDesinger\.cadre\wt"
        ));
        assert!(!same_directory("", ""));
        // POSIX paths keep their case: `/Work` and `/work` can both exist.
        assert!(!same_directory("/nowhere-1476/Work", "/nowhere-1476/work"));
    }

    #[test]
    fn a_symlinked_prefix_is_the_folder_it_points_at() {
        let real = std::env::temp_dir().join(format!("cadre-1476-{}", std::process::id()));
        std::fs::create_dir_all(&real).unwrap();
        let canonical = std::fs::canonicalize(&real).unwrap();
        assert!(same_directory(
            &real.to_string_lossy(),
            &canonical.to_string_lossy()
        ));
        let _ = std::fs::remove_dir(&real);
    }

    #[test]
    fn a_binding_span_contains_what_was_created_while_it_was_open() {
        let at = |s: &str| crate::session::parse_ms(s).unwrap();
        let open = vec![("2026-10-26T01:00:00.000Z".to_string(), None)];
        assert!(inside_a_binding(&open, at("2026-10-26T09:00:00.000Z")));
        assert!(!inside_a_binding(&open, at("2026-10-26T00:00:00.000Z")));
        let closed = vec![(
            "2026-10-26T01:00:00.000Z".to_string(),
            Some("2026-10-26T02:00:00.000Z".to_string()),
        )];
        assert!(inside_a_binding(&closed, at("2026-10-26T01:30:00.000Z")));
        assert!(inside_a_binding(&closed, at("2026-10-26T02:00:04.000Z")));
        assert!(!inside_a_binding(&closed, at("2026-10-26T03:00:00.000Z")));
    }
}
