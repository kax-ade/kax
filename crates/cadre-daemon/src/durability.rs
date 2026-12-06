//! Transcript durability (§2.2) and the `live_session` table — `manager.ts`'s `startCapture`,
//! `capturePass`, `restoreTranscript`, `withTranscriptPath`, `enrol`, `recordLivePty`,
//! `reconcileLiveSessions` and `foreignPtyStillRunning`.
//!
//! # Three layers, and which of them is here
//!
//! §2.2 names three defences for a conversation whose transcript the vendor may sweep:
//!
//! | layer | what it does | where |
//! |---|---|---|
//! | 1 — prevent | read the vendor's retention setting and warn | `cadre_daemon_support::conversation::vault::cleanup_threat`, not driven from here |
//! | 2 — copy | mirror *owned* transcripts into `~/.cadre/transcripts` | [`SessionManager::start_capture`] |
//! | 3 — restore | put a swept transcript back before a native resume | [`SessionManager::restore_transcript`] |
//!
//! Layer 2's scope word is **owned**, and it is the whole rule: a transcript somebody else is
//! writing is not CADRE's to duplicate (§2.2/§3.3). That is a question about *now* rather than about
//! how the session was found — after an awakening the same file is ours and is captured — so it is
//! [`crate::state::State::state_of`] that answers it, not the origin. A mirror never even has its
//! path looked up, which is what `never_looks_for_a_human_started_mirrors_transcript` pins.
//!
//! **Exactly one capture loop per binding.** The manager owns the instance and stops it before a
//! rebind starts the next one, so "never both paths at once" is enforced by the shape of the code
//! rather than by convention — and a byte copy of the vendor's own file is one writer for every
//! mode, which is what makes that provable at all (see [`TranscriptVault`]'s own header).
//!
//! # `live_session`: invariant I1 surviving a daemon restart
//!
//! `conversation_of` enforces one live binding per conversation for conversations *this process*
//! started. A PTY that outlived the daemon that owned it is recorded in `live_session` and in
//! nothing else, so without [`SessionManager::reconcile_live_sessions`] the first spawn after a
//! crash happily starts a second CLI on the same transcript — and two CLIs on one transcript branch
//! it.
//!
//! Three things about the reader are deliberate and easy to get wrong:
//!
//! - **The row is not adopted.** A PTY master cannot be inherited by a process that did not create
//!   it, so this daemon can neither read that terminal nor write to it. What it *can* do is refuse
//!   to launch a second CLI against the same vendor transcript.
//! - **A read failure fails open.** `SQLITE_BUSY` from another process touching `cadre.db` is the
//!   realistic failure, so it retries; after the last attempt it gives up and lets spawns through,
//!   because a metadata problem must not lock a user out of resuming their own conversations.
//! - **`startedAt` before this machine last booted means dead**, whoever holds the pid now. §3.3
//!   warns that pids are reused and `live_session` carries no `procStart`; without the boot bound a
//!   long-lived unrelated process inheriting the number would block that conversation across every
//!   future daemon restart, with no way out. The bound makes the damage last one uptime instead of
//!   forever.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cadre_daemon_support::conversation::store::{ArtifactRecord, LiveSessionRecord};
use cadre_daemon_support::conversation::vault::CaptureLoop;
use cadre_protocol::generated::{BindingSpec, SessionMode, SessionState, Vendor};
use serde_json::Value;

use crate::manager::{Inner, SessionManager};

/// Where a vendor transcript *would* live for a native id and cwd.
///
/// Needed only to restore one the vendor has already deleted — which is exactly the case
/// [`crate::archive::LocateTranscript`] cannot answer, because there is no file to find. Injected
/// rather than derived here: the directory layout is the host's knowledge, and
/// `cadre_archive::paths` already owns it.
pub trait VendorTranscriptPath: Send + Sync {
    /// `None` when this daemon has no idea where the vendor keeps it, which makes layer 3 a no-op
    /// rather than a guess at a path.
    fn path_for(&self, vendor: Vendor, native_session_id: &str, cwd: &str) -> Option<PathBuf>;
}

/// Is the process this row describes still the process it describes?
///
/// Two tests, because the pid alone cannot answer it. **`startedAt` before this machine last
/// booted** settles it outright: whatever holds that pid now, it is not a process that started
/// before the kernel did. That is what stops pid reuse from locking a conversation *indefinitely*.
/// It is not a substitute for the `procStart` §3.3 names — a pid reused *within* the same boot still
/// reads as alive — but it bounds the damage to one uptime instead of forever.
///
/// A free function because both callers need it and they hold different things: the spawn gate has
/// the manager, and [`crate::state::State::occupant_of`] is inside the state lock. One copy, so the
/// roster and the refusal cannot disagree about whether a terminal is alive.
pub(crate) fn live_session_running(
    probe: &dyn cadre_daemon_support::liveness::ProcessProbe,
    row: &LiveSessionRecord,
) -> bool {
    if !probe.is_alive(row.pid) {
        return false;
    }
    // An unparseable timestamp is not evidence of anything; fall back to the pid alone.
    let Some(started_at) = crate::session::parse_ms(&row.started_at) else {
        return true;
    };
    started_at >= probe.booted_at_ms()
}

/// `LIVE_SESSION_READ_ATTEMPTS` — reads of `live_session` at startup before the guard gives up.
const LIVE_SESSION_READ_ATTEMPTS: u32 = 3;
/// Base delay between those reads; multiplied by the attempt number.
const LIVE_SESSION_READ_RETRY_MS: u64 = 50;

impl Inner {
    /// Retire a session's terminal: forget the process this daemon owned.
    ///
    /// **On [`Inner`] rather than on [`SessionManager`]**, which is the only structural part of
    /// issue #248's fix. The pump task in [`crate::state::State::spawn_pump`] holds a `Weak<Inner>`
    /// and nothing else, and it is the party that learns a CLI exited on its own — so the clear has
    /// to be reachable from there. `SessionManager::retire_pty` stays as a thin delegate for the
    /// command paths.
    ///
    /// Awaited, unlike the TypeScript's fire-and-forget. The reason the TypeScript detaches it is
    /// that `stop()` is synchronous there between a lifecycle broadcast and a summary deletion;
    /// here `stop` is already `async` and holds no lock across the await, so there is no window to
    /// protect and `stop_all` gets the wait it needs for free — which is the bug the TypeScript had
    /// to add a returned promise for. #149's C10 was that the *other* caller was unawaited; both are
    /// awaited here.
    ///
    /// **Idempotent, and `pty_sessions` is what makes it so.** Two callers can now reach it for one
    /// session — the pump and a later `stop` — and the `remove` below runs under the state lock, so
    /// exactly one of them finds the recorded name and the other returns without touching the
    /// database. `clear_live_session` is a `DELETE` besides, so even a genuine double would be
    /// harmless; the early return means it does not happen.
    ///
    /// # Divergence: the **recorded** key is cleared, not only the caller's
    ///
    /// `retirePty(sessionId, conversation?.nativeSessionId)` in the TypeScript deletes the row under
    /// the name the conversation holds *now*. For Codex those are different names: `recordLivePty`
    /// runs immediately after `adapter.start`, when `vendorSessionId` is still undefined, so the row
    /// is written under the **session id** — and by teardown the conversation has learned the thread
    /// id, so the delete names a key that was never inserted and the real row survives as a claim
    /// that this daemon is running a PTY it no longer has. The next daemon then refuses to resume
    /// that conversation until the pid happens to die.
    ///
    /// Both names are cleared, and the recorded one always is. Pinned by
    /// `clears_the_row_under_the_name_it_was_written_with_not_the_one_learned_later`.
    pub(crate) async fn retire_pty(&self, session_id: &str, native_session_id: Option<&str>) {
        let recorded = self.with_state(|state| state.pty_sessions.remove(session_id));
        let Some(recorded) = recorded else { return };
        let Some(store) = self.deps.conversations.clone() else {
            return;
        };
        let Some(live) = store.as_live_sessions() else {
            return;
        };
        let mut names = vec![recorded];
        if let Some(late) = native_session_id.filter(|late| *late != names[0]) {
            names.push(late.to_string());
        }
        for name in names {
            if let Err(err) = live.clear_live_session(&name).await {
                // Metadata must not affect a session that is already ending.
                eprintln!("[daemon] clearing live_session for {session_id} failed: {err}");
            }
        }
    }
}

impl SessionManager {
    // ------------------------------------------------------------ layer 2

    /// Mirror this binding's owned transcript locally, one writer only.
    ///
    /// A no-op without a vault or a locator, and a no-op for a conversation that is not `alive` —
    /// the `owned` scope, asked of the state.
    ///
    /// **The `alive` check has no test, and that is stated rather than papered over.** Both callers
    /// (`start_managed`, and a T1 after the replacement registered) have just registered a live
    /// binding, so it cannot fail today; a mutation removing it reds nothing, which was measured.
    /// It is kept for the reason the second reserved-flag gate in `lib.rs` is kept: it is where
    /// §2.2's `owned` scope belongs, and the paths that would reach it — a capture restarted for a
    /// conversation something else took over — are the ones this crate is growing towards. What
    /// actually stops a mirror being copied today is that `adopt` starts no loop at all *and* that
    /// [`Self::capture_pass`] needs a conversation row a mirror does not have.
    fn vault_for_cwd(
        &self,
        cwd: &str,
    ) -> Option<Arc<cadre_daemon_support::conversation::TranscriptVault>> {
        if let Some(resolver) = &self.inner.deps.vault_resolver {
            return Some(resolver(cwd));
        }
        self.inner.deps.vault.clone()
    }

    pub(crate) fn start_capture(&self, session_id: &str) {
        if (self.inner.deps.vault.is_none() && self.inner.deps.vault_resolver.is_none())
            || self.inner.deps.locate_transcript.is_none()
        {
            return;
        }
        let interval = Duration::from_millis(self.inner.deps.capture_interval_ms);
        let manager = self.clone();
        let id = session_id.to_string();
        let loop_ = Arc::new(CaptureLoop::new(
            Arc::new(move || {
                let manager = manager.clone();
                let id = id.clone();
                Box::pin(async move { manager.capture_pass(&id).await })
            }),
            interval,
        ));
        let started = self.inner.with_state(|state| {
            if !state.summaries.contains_key(session_id)
                || state.state_of(session_id) != SessionState::Alive
                || state.captures.contains_key(session_id)
            {
                return false;
            }
            state
                .captures
                .insert(session_id.to_string(), Arc::clone(&loop_));
            true
        });
        if started {
            loop_.start();
        }
    }

    /// Stop the loop **and run one final pass**, so the last turn is not lost to a race with
    /// teardown. [`CaptureLoop::stop`] is what guarantees the two do not overlap.
    pub(crate) async fn stop_capture(&self, session_id: &str) {
        let loop_ = self
            .inner
            .with_state(|state| state.captures.remove(session_id));
        let Some(loop_) = loop_ else { return };
        loop_.stop().await;
    }

    /// One pass: copy what the vendor has written since the last one, and file the artifact.
    ///
    /// Reads the conversation row *before* touching the filesystem, because that row is what says
    /// which conversation and which native id this copy belongs to. `stop()` deletes the row, which
    /// is why the final pass runs before that deletion rather than after it — a pass that ran after
    /// would silently copy nothing.
    async fn capture_pass(&self, session_id: &str) {
        let Some(locate) = self.inner.deps.locate_transcript.clone() else {
            return;
        };
        let plan = self.inner.with_state(|state| {
            let live = state.conversation_of.get(session_id)?;
            let summary = state.summaries.get(session_id)?;
            // The live agent's id wins over the recorded one: Codex learns its thread id late, and
            // the recorded value is whatever the last pass managed to see.
            let native_id = state
                .sessions
                .get(session_id)
                .and_then(|s| s.vendor_session_id())
                .or_else(|| live.native_session_id.clone());
            Some((
                live.conversation_id.clone(),
                native_id,
                summary.vendor,
                summary.machine_id.clone(),
                summary.cwd.clone(),
            ))
        });
        let Some((conversation_id, native_id, vendor, machine_id, cwd)) = plan else {
            return;
        };
        let Some(vault) = self.vault_for_cwd(&cwd) else {
            return;
        };
        let Some(path) = locate
            .locate(vendor, session_id, native_id.as_deref())
            .await
        else {
            return;
        };
        // Settled here rather than at the call site: `??=` in the TypeScript writes it back onto the
        // conversation, and a later pass (or the `stop` that reads it to clear `live_session`) has
        // to see the same name this copy was filed under.
        let native_id = self.inner.with_state(|state| {
            let resolved = native_id
                .clone()
                .or_else(|| {
                    state
                        .conversation_of
                        .get(session_id)
                        .and_then(|live| live.native_session_id.clone())
                })
                .unwrap_or_else(|| session_id.to_string());
            if let Some(live) = state.conversation_of.get_mut(session_id) {
                live.native_session_id = Some(resolved.clone());
            }
            resolved
        });
        if let Err(err) = vault.capture(vendor, &native_id, &path).await {
            // Durability must never take a live session down with it; the next tick retries.
            eprintln!("[daemon] capturing {session_id} failed: {err}");
            return;
        }
        let Some(store) = self.inner.deps.conversations.clone() else {
            return;
        };
        let record = ArtifactRecord {
            conversation_id,
            vendor,
            native_session_id: native_id,
            machine_id,
            path: path.to_string_lossy().into_owned(),
            project_key: None,
            subpath: None,
            seq_from: None,
            seq_to: None,
            // Always `true` here, and that is the scope rule rather than a constant: this method is
            // only ever reached for a conversation a binding of ours is executing.
            owned: true,
        };
        let filed = record.native_session_id.clone();
        if let Err(err) = store.record_artifact(record).await {
            eprintln!("[daemon] recording artifact for {session_id} failed: {err}");
            return;
        }
        self.inner.with_state(|state| {
            if let Some(live) = state.conversation_of.get_mut(session_id) {
                live.artifact_filed = Some(filed);
            }
        });
    }

    // ------------------------------------------------------------ layer 3

    /// Put a swept transcript back where the vendor keeps it, so `--resume` works on a conversation
    /// older than the vendor's own retention window.
    ///
    /// Called on the T1 path **before** `adapter.start`, which is the seam that matters: the vendor
    /// deleted the file, so `--resume` would fail; CADRE puts it back and then resumes unchanged.
    pub(crate) async fn restore_transcript(
        &self,
        vendor: Vendor,
        session_id: &str,
        native_id: &str,
    ) {
        let Some(locate) = self.inner.deps.locate_transcript.clone() else {
            return;
        };
        let Some(dest) = self.inner.deps.vendor_transcript_path.clone() else {
            return;
        };
        let cwd = self
            .inner
            .with_state(|state| state.conversation_of.get(session_id).map(|c| c.cwd.clone()))
            .unwrap_or_default();
        let Some(vault) = self.vault_for_cwd(&cwd) else {
            return;
        };
        // A located path means the vendor still has it; nothing to restore, and
        // `TranscriptVault::restore` would refuse to clobber it anyway.
        if locate
            .locate(vendor, session_id, Some(native_id))
            .await
            .is_some()
        {
            return;
        }
        let Some(dest) = dest.path_for(vendor, native_id, &cwd) else {
            return;
        };
        if let Err(err) = vault.restore(vendor, native_id, &dest).await {
            eprintln!("[daemon] restoring {native_id} failed: {err}");
        }
    }

    /// Tell a `pty` binding where its structured transcript is.
    ///
    /// A `pty` binding tails the transcript for its structured events (§3.1), and the daemon is the
    /// only party that knows where the vendor keeps it — an adapter would have to duplicate the
    /// host's directory-layout knowledge to find it. A caller-supplied `transcriptPath` wins, and
    /// absent the injection the adapter says so itself rather than silently producing no log.
    pub(crate) fn with_transcript_path(
        &self,
        binding: &BindingSpec,
        args: &mut std::collections::BTreeMap<String, Value>,
        vendor: Vendor,
        native_id: &str,
        cwd: &str,
    ) {
        if binding.mode != SessionMode::Pty || args.contains_key("transcriptPath") {
            return;
        }
        let Some(paths) = self.inner.deps.vendor_transcript_path.as_ref() else {
            return;
        };
        let Some(path) = paths.path_for(vendor, native_id, cwd) else {
            return;
        };
        args.insert(
            "transcriptPath".to_string(),
            Value::String(path.to_string_lossy().into_owned()),
        );
    }

    // ------------------------------------------------------- conversation rows

    /// Find or create the durable conversation a resumed transcript belongs to.
    ///
    /// `enrol` in the TypeScript. Returns the id `start_managed` should keep, so an awakened
    /// conversation does not lose its lineage — a fresh id there would put a new `conversationId` on
    /// the roster and open a binding row against a conversation the store has never heard of.
    ///
    /// # Divergence: `known` wins over minting, and that is a fix
    ///
    /// The TypeScript takes the store's answer or nothing, and its caller then falls back to
    /// `conversationOf` — which `stop()` has *already deleted* by then. So a store that cannot map
    /// this native id to a conversation (no artifact has been filed for it yet, which is the normal
    /// state of a conversation whose first capture pass has not run) makes the TypeScript mint a
    /// fresh id for a conversation it is holding the id of in memory: one conversation, two ids, a
    /// forked lineage.
    ///
    /// `known` is that in-memory id, read before the `stop`. The order is durable-first — the store
    /// spans restarts and memory does not — then memory, then mint. Pinned by
    /// `awakening_a_dead_conversation_keeps_its_durable_id`.
    ///
    /// A store failure is **not** fatal: metadata must not decide whether a user can talk to their
    /// own session, so the awakening proceeds untracked and the next capture pass records what it
    /// can.
    pub(crate) async fn enrol(
        &self,
        session_id: &str,
        cwd: &str,
        title: &str,
        native_id: &str,
        known: Option<String>,
    ) -> Option<String> {
        let Some(store) = self.inner.deps.conversations.clone() else {
            return known;
        };
        let found = match store.conversation_for_native_id(native_id).await {
            Ok(found) => found,
            Err(err) => {
                eprintln!("[daemon] enrolling {session_id} failed: {err}");
                return known;
            }
        };
        let track = |manager: &Self| {
            manager.inner.with_state(|state| {
                state.tracked_sessions.insert(session_id.to_string(), true);
            });
        };
        if let Some(existing) = found {
            track(self);
            return Some(existing);
        }
        if let Some(known) = known {
            // The store already has this conversation — it was created at spawn — so there is a row
            // to open the next binding against. Only the *artifact* linking the native id to it is
            // missing, which the next capture pass fills in.
            track(self);
            return Some(known);
        }
        let conversation_id = (self.inner.deps.new_conversation_id)();
        let record = cadre_daemon_support::conversation::store::NewConversation {
            id: conversation_id.clone(),
            project_id: None,
            title: Some(title.to_string()),
            cwd: Some(cwd.to_string()),
            at: (self.inner.deps.now)(),
        };
        if let Err(err) = store.create_conversation(record).await {
            eprintln!("[daemon] enrolling {session_id} failed: {err}");
            return None;
        }
        track(self);
        Some(conversation_id)
    }

    /// Close the durable binding row for a session being retired.
    ///
    /// Invariant I1 **across restarts**: a daemon that came back must not find a conversation still
    /// claiming a live binding it no longer has. Reported into the session's stream on failure and
    /// never fatal — the process is already gone, and a row that would not write is not a reason to
    /// leave a session half-retired.
    pub(crate) async fn close_binding_for(&self, conversation_id: &str, session_id: &str) {
        let Some(store) = self.inner.deps.conversations.clone() else {
            return;
        };
        let at = (self.inner.deps.now)();
        if let Err(err) = store.close_binding(conversation_id, &at).await {
            self.inner
                .with_state(|state| state.emit_error(session_id, &err.to_string(), None));
        }
    }

    // ------------------------------------------------------------ live_session

    /// Record a PTY-backed process, or clear the row of the one it replaced.
    ///
    /// Written, not enforced against *in this process*: the schema carries `pid` but no `procStart`,
    /// which §3.3 names as the field that defeats pid reuse, so refusing a spawn on a bare pid check
    /// would eventually block a user because an unrelated process inherited the number. In-process,
    /// I1 is already enforced by `conversation_of`; this table is for the *next* daemon.
    ///
    /// # A known gap, stated because it is not closed here
    ///
    /// A Codex PTY started before its thread id exists is recorded under the **session** id, and the
    /// row is only re-keyed when the binding is *replaced* (a rebind) or retired (a stop). If the
    /// daemon is killed while such a session is still running, the survivor is reconciled under the
    /// session id — but the resume that would collide with it pins `resumeThreadId`, so
    /// [`SessionManager::foreign_pty_still_running`] looks up the thread id and misses. That
    /// conversation is unprotected across a crash until its first rebind.
    ///
    /// Closing it means re-keying the row when the id is learned, which is the capture loop's tick
    /// (the only place that observes the change) and therefore a timer-shaped test. It belongs with
    /// the terminal channel, where the native id's lifecycle is actually owned. The TypeScript has
    /// the same gap and does not state it.
    pub(crate) async fn record_live_pty(
        &self,
        session_id: &str,
        agent: &Arc<dyn crate::adapter::AgentSession>,
        cwd: &str,
        started_at: &str,
    ) {
        let native_session_id = agent
            .vendor_session_id()
            .unwrap_or_else(|| session_id.to_string());
        let pty = agent.pty();
        let Some(store) = self.inner.deps.conversations.clone() else {
            // Still recorded in memory, so a later `retire_pty` knows this binding had a terminal
            // even where nothing durable does.
            self.inner.with_state(|state| {
                if pty.is_some() {
                    state
                        .pty_sessions
                        .insert(session_id.to_string(), native_session_id.clone());
                } else {
                    state.pty_sessions.remove(session_id);
                }
            });
            return;
        };
        let Some(live) = store.as_live_sessions() else {
            return;
        };
        let replaced = self.inner.with_state(|state| match &pty {
            Some(_) => state
                .pty_sessions
                .insert(session_id.to_string(), native_session_id.clone()),
            None => state.pty_sessions.remove(session_id),
        });
        // The row the previous binding wrote, when this one will not overwrite it. Two ways that
        // happens and both leave a row nothing else will ever clear:
        //
        // - **pty → sdk**: there is no new row at all. The process the old one describes is gone.
        // - **pty → pty where the name changed**: Codex learns its thread id late, so a binding
        //   started before the thread existed wrote its row under the *session* id and the
        //   replacement writes one under the thread id. The old key is not the new key, so the
        //   insert above does not replace it — it adds beside it.
        //
        // The condition is "no new row, **or** a new row under a different name" — not simply "the
        // name changed", which was the first spelling and which silently stopped clearing the
        // pty → sdk row, because there the fallback name is the session id on both sides.
        let superseded =
            replaced.filter(|previous| pty.is_none() || *previous != native_session_id);
        if let Some(previous) = superseded {
            if let Err(err) = live.clear_live_session(&previous).await {
                eprintln!("[daemon] clearing live pty for {session_id} failed: {err}");
            }
        }
        let Some(pty) = pty else { return };
        let record = LiveSessionRecord {
            native_session_id,
            pid: pty.pid(),
            cwd: cwd.to_string(),
            started_at: started_at.to_string(),
        };
        if let Err(err) = live.record_live_session(record).await {
            // Metadata must not affect a live session.
            eprintln!("[daemon] recording live pty for {session_id} failed: {err}");
        }
    }

    /// [`Inner::retire_pty`], for the command paths that hold a [`SessionManager`].
    pub(crate) async fn retire_pty(&self, session_id: &str, native_session_id: Option<&str>) {
        self.inner.retire_pty(session_id, native_session_id).await;
    }

    /// Read `live_session` back and reconcile it with what is actually running. Called once at
    /// startup; returns the foreign survivors so a caller can say something about them.
    ///
    /// See the module header for why a survivor is refused rather than adopted, and why a read
    /// failure fails open.
    pub async fn reconcile_live_sessions(&self) -> Vec<LiveSessionRecord> {
        self.inner
            .with_state(|state| state.foreign_live_ptys.clear());
        let Some(store) = self.inner.deps.conversations.clone() else {
            return Vec::new();
        };
        if store.as_live_sessions().is_none() {
            return Vec::new();
        }
        let mut rows = None;
        for attempt in 1..=LIVE_SESSION_READ_ATTEMPTS {
            let live = store.as_live_sessions().expect("checked above");
            match live.live_sessions().await {
                Ok(found) => {
                    rows = Some(found);
                    break;
                }
                Err(err) => {
                    if attempt == LIVE_SESSION_READ_ATTEMPTS {
                        eprintln!(
                            "[daemon] reading live_session failed {attempt} times; a terminal \
                             surviving from an earlier daemon cannot be detected this run: {err}"
                        );
                        return Vec::new();
                    }
                    tokio::time::sleep(Duration::from_millis(
                        LIVE_SESSION_READ_RETRY_MS * u64::from(attempt),
                    ))
                    .await;
                }
            }
        }
        let mut survivors = Vec::new();
        for row in rows.unwrap_or_default() {
            if self.is_live_session_running(&row) {
                self.inner.with_state(|state| {
                    state
                        .foreign_live_ptys
                        .insert(row.native_session_id.clone(), row.clone());
                });
                survivors.push(row);
                continue;
            }
            let live = store.as_live_sessions().expect("checked above");
            if let Err(err) = live.clear_live_session(&row.native_session_id).await {
                eprintln!(
                    "[daemon] clearing stale live_session {} failed: {err}",
                    row.native_session_id
                );
            }
        }
        survivors
    }

    fn is_live_session_running(&self, row: &LiveSessionRecord) -> bool {
        live_session_running(self.inner.deps.process_probe.as_ref(), row)
    }

    /// The native session id a spawn would bind, when it names one at all.
    ///
    /// A fresh `cadre run` never names one — the daemon mints it — so this is only ever non-empty
    /// for a resume, take-over or rebind, which are exactly the paths that can collide with a CLI
    /// that is still running.
    pub(crate) fn pinned_native_id(
        args: &std::collections::BTreeMap<String, Value>,
    ) -> Option<String> {
        for key in ["resume", "resumeThreadId"] {
            if let Some(Value::String(value)) = args.get(key) {
                if !value.is_empty() {
                    return Some(value.clone());
                }
            }
        }
        None
    }

    /// A foreign PTY for this native id, **re-probed now** rather than trusted from boot.
    ///
    /// Without the re-probe the refusal outlives its reason: the previous daemon's CLI exits five
    /// minutes in, and this one keeps refusing to resume that conversation until it is itself
    /// restarted. A row whose process has since gone is dropped here, so the refusal lasts exactly
    /// as long as the process does.
    pub(crate) fn foreign_pty_still_running(
        &self,
        native_session_id: &str,
    ) -> Option<LiveSessionRecord> {
        let row = self
            .inner
            .with_state(|state| state.foreign_live_ptys.get(native_session_id).cloned())?;
        if self.is_live_session_running(&row) {
            return Some(row);
        }
        self.inner.with_state(|state| {
            state.foreign_live_ptys.remove(native_session_id);
        });
        // Detached: this runs on a command path, and a metadata delete must not decide whether a
        // spawn proceeds.
        if let Some(store) = self.inner.deps.conversations.clone() {
            let id = native_session_id.to_string();
            tokio::spawn(async move {
                if let Some(live) = store.as_live_sessions() {
                    let _ = live.clear_live_session(&id).await;
                }
            });
        }
        None
    }
}
