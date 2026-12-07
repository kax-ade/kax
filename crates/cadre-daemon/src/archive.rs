//! Encrypted transcript archiving, from the daemon's side — `manager.ts`'s `startArchiverFor`,
//! `launchArchiverFor`, `finalizeArchiver`, `handleSessionRotateKey` and `handleSessionFork`.
//!
//! # The daemon's half of the key-epoch invariant
//!
//! `cadre-archive`'s crate docs state the rule this file is the other half of:
//!
//! > **The key that sealed a chunk must be the key wrapped at `(archiveId, chunk.keyId,
//! > recipient)`.**
//!
//! Break it and the ciphertext is permanently unreadable, and nothing errors. `cadre-archive` keeps
//! the half that is about *ordering inside one archiver* (claim, publish, seal, all under one lock;
//! a resume always claims a fresh epoch). What cannot live there, and lives here, is the half about
//! **which key store, and who is allowed to say what epoch a grant belongs to**:
//!
//! 1. **One [`SessionKeyStore`], shared.** The manager mints K_s ([`SessionKeyStore::ensure`]), the
//!    archiver rotates it, and the forwarder reads it to publish grants. They must be the *same*
//!    map: a second store would let a grant be published for a key no chunk was ever sealed with,
//!    which is the invariant breaking silently rather than loudly. Hence [`Deps::session_key_store`]
//!    is an `Arc` the composition root also hands to the forwarder, and this file never constructs
//!    one of its own.
//! 2. **A grant is withheld until an epoch is known.** [`SessionKeyStore::has_key_id`] is the
//!    forwarder's gate. The archiver sets the epoch once the relay has told it which one it holds;
//!    until then a grant published at the default 0 would claim the *new* key belongs to epoch 0 —
//!    an epoch the *old* key sealed — and leave the epoch actually in force with no grant at all.
//! 3. **…so somebody has to release it when no archiver is coming.**
//!    [`SessionManager::allow_session_grants_at_epoch_zero`] is that release, and every early return
//!    in [`SessionManager::start_archiver_for`] calls it. A session with no archive deps, one whose
//!    transcript cannot be located, one whose owner or workspace is unknown, one that died while the
//!    archiver was starting: each is a session for which *no epoch will ever be claimed*, so 0 is
//!    the truth rather than a guess, and a grant held back forever would be a session no other
//!    machine can ever read. Missing that call is not a hang — it is a permanently ungranted
//!    session, which is why the release is at every branch rather than at one.
//! 4. **The key is dropped when the session is finalized** ([`SessionKeyStore::drop_session`]), and
//!    that is what makes the archiver's "a resume always claims a new epoch" rule true rather than
//!    merely stated: the next run of the same session arrives with a freshly minted key, so reusing
//!    the archive's current epoch would upsert away the only wrap that opens the chunks already
//!    there.
//!
//! Nothing here decides an epoch number. The relay stamps `chunk.keyId`; the archiver claims and
//! publishes; the daemon's only writes to the epoch map are the `0` of point 3 — taken only when it
//! knows no archiver will claim one — and the drop of point 4.
//!
//! # Why the archiver start is a task rather than an await
//!
//! Everything else this crate does is awaited before `handle` returns (see `manager.rs`). The
//! archiver start is not, and the reason is measurable rather than stylistic: locating a Codex
//! transcript retries [`Deps::archive_locate_attempts`] times at
//! [`Deps::archive_locate_delay_ms`] apart, because the rollout file is named after a thread id the
//! vendor only mints once the thread starts. Awaiting that would make `session.spawn` take three
//! seconds whenever the transcript is not yet on disk — for a *metadata* subsystem that must never
//! decide how long a user waits to talk to their agent.
//!
//! So it is a spawned task, exactly as the TypeScript `void`s the promise, and
//! [`SessionManager::await_archiver_start`] is the seam its `archiverStarts` map provides: the
//! finalize path awaits it (a `stop` racing a start must not leave an archiver running), and so do
//! the tests, which is what makes them deterministic instead of timed.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cadre_archive::archiver::{
    ArchiveClientLike, ArchiverDeps, ArchiverInit, FsTranscriptSource, KeyRotationSink,
};
use cadre_archive::fork::{ForkArchiveClient, ForkDeps};
use cadre_archive::{ContentsQuery, SessionArchiver};
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveVendorSchema, Role, SessionForkEvent, SessionRotateKeyEvent,
    SessionState, SessionStatus, SessionSummary, Vendor,
};
use serde_json::Value;

use crate::manager::SessionManager;
use crate::ops::{bare_spawn_args, refused_cwd, StartParams};
use crate::state::vendor_name;

/// Everything the archive path needs from its environment — `SessionManagerArchiveDeps`.
///
/// One trait rather than four injected closures because three of the four are questions about the
/// *same* pairing (which relay, for this machine and this relay binding), and splitting them lets a
/// composition root answer them from three different places.
#[async_trait::async_trait]
pub trait ArchiveEnvironment: Send + Sync {
    /// The default relay client.
    fn client(&self) -> Arc<dyn ArchiveClientLike>;

    /// The client for a specific relay binding, when a daemon is paired to more than one.
    ///
    /// Each binding carries its own base URL and token, so a daemon on two relays needs one client
    /// per binding. `None` falls back to [`Self::client`], which is what a single-relay daemon
    /// wants and is the default.
    fn client_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<Arc<dyn ArchiveClientLike>> {
        let _ = (machine_id, binding_id);
        None
    }

    /// Who owns archives written by this machine on this binding. `None` means "cannot say", and
    /// the archiver is not started — see the module header on why that still releases grants.
    async fn owner_user_id_for(&self, machine_id: &str, binding_id: Option<&str>)
        -> Option<String>;

    /// Which workspace they belong to. Same `None` contract.
    async fn workspace_id_for(&self, machine_id: &str, binding_id: Option<&str>) -> Option<String>;

    /// The recovery keys session keys on this binding may be sealed to, **from this machine's own
    /// records** — never from the relay (#881). The owner key is the root pinned at pairing
    /// (`Binding::owner_recovery_public_key`); an org key has no trust anchor yet and should stay
    /// `None`. The default trusts nothing, so an environment that does not answer cannot archive:
    /// the archiver refuses to start and grants are released at epoch zero.
    async fn trusted_recovery_keys_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> cadre_archive::TrustedRecoveryKeys {
        let _ = (machine_id, binding_id);
        cadre_archive::TrustedRecoveryKeys::default()
    }

    /// Where an archiver on this binding reads the relay grantee it also seals each epoch's key to
    /// (#980, design note 2026-10-26 addendum B). The answer must come from the binding's
    /// forwarder — the grantee it accepted from `/owner` for the workspace it was enrolled into —
    /// and never from an archive response. The default is `None`: nothing is sealed to the relay,
    /// which is today's behaviour and the right one for an untrusted workspace or a relay with no
    /// grant key.
    fn relay_grantee_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<cadre_archive::RelayGranteeSource> {
        let _ = (machine_id, binding_id);
        None
    }

    /// Optional TOFU pin verifier for workspace org recovery keys (#881 / #169 §A). Default `None`
    /// keeps unpinned org keys untrusted.
    fn org_key_tofu_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<cadre_archive::OrgKeyTofuFn> {
        let _ = (machine_id, binding_id);
        None
    }
}

/// Where a vendor keeps the transcript for a session, if it is on disk now.
///
/// Shared by archiving and by durability layer 2 — deliberately **one** trait where the TypeScript
/// has `archive.locateTranscript` and `deps.locateTranscript` separately. They answer the identical
/// question, and two spellings of one contract is a fork of the contract (the same argument this
/// crate's manifest makes for taking `ConversationStore` from `cadre-daemon-support` rather than
/// redeclaring it). The TypeScript's own `deps.locateTranscript ?? deps.archive?.locateTranscript`
/// is that merge, performed at construction.
#[async_trait::async_trait]
pub trait LocateTranscript: Send + Sync {
    /// `None` when the vendor has no such file *now* — which is a normal answer, not a failure: a
    /// Codex rollout does not exist until the thread starts, and a swept transcript is exactly what
    /// durability layer 3 restores.
    async fn locate(
        &self,
        vendor: Vendor,
        session_id: &str,
        vendor_session_id: Option<&str>,
    ) -> Option<PathBuf>;
}

/// What a fork restore is given. Separate from [`ArchiveEnvironment`] because the machine secret
/// key is the one credential the manager itself never holds — it arrives on the relay event's
/// context, from the forwarder that authenticated with it.
pub struct ForkRestoreDeps {
    /// The relay client for the binding the fork arrived on.
    pub client: Arc<dyn ArchiveClientLike>,
    pub machine_id: String,
    /// This machine's 64-byte ed25519 secret key, base64. Opens the grants.
    pub machine_secret_key: String,
}

/// Rebuilds a forked session's transcript from an archive. `restoreForkTranscript` in the
/// TypeScript, injected for the same reason it is injectable there.
#[async_trait::async_trait]
pub trait ForkRestorer: Send + Sync {
    /// `Err` carries the sentence the caller is told, exactly as the TypeScript's `catch` turns a
    /// thrown message into a `session.event` error.
    async fn restore(
        &self,
        event: &SessionForkEvent,
        deps: &ForkRestoreDeps,
    ) -> Result<PathBuf, String>;
}

/// The real one: [`cadre_archive::restore_fork_transcript`] over an injected HTTP transport.
///
/// Not a `Default`, and that is the honest shape rather than an inconvenience. `cadre-archive`
/// links no HTTP stack on purpose (see its `http` module), so there is no ambient `fetch` to
/// default to — a daemon supplies the same transport it already uses for the relay uplink, which is
/// the whole reason that crate refuses to bring its own.
pub struct ArchiveForkRestorer {
    transport: Arc<dyn cadre_archive::HttpTransport>,
    claude_paths: cadre_archive::ClaudePathOptions,
    codex_paths: cadre_archive::CodexPathOptions,
}

impl ArchiveForkRestorer {
    #[must_use]
    pub fn new(transport: Arc<dyn cadre_archive::HttpTransport>) -> Self {
        Self {
            transport,
            claude_paths: cadre_archive::ClaudePathOptions::default(),
            codex_paths: cadre_archive::CodexPathOptions::default(),
        }
    }

    /// Override where the vendors' transcript trees live. For tests, and for a daemon whose
    /// `$HOME` is not the vendors'.
    #[must_use]
    pub fn with_paths(
        mut self,
        claude: cadre_archive::ClaudePathOptions,
        codex: cadre_archive::CodexPathOptions,
    ) -> Self {
        self.claude_paths = claude;
        self.codex_paths = codex;
        self
    }
}

/// `ArchiveClientLike` narrowed to the one call fork restore makes.
///
/// The two traits are separate in `cadre-archive` on purpose — a restore needs `get_archive_contents`
/// and nothing else — so this is the adapter between them, not a duplication of either.
struct ContentsOnly(Arc<dyn ArchiveClientLike>);

#[async_trait::async_trait]
impl ForkArchiveClient for ContentsOnly {
    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: ContentsQuery,
    ) -> cadre_archive::Result<ArchiveContentsResponse> {
        self.0.get_archive_contents(session_id, options).await
    }
}

#[async_trait::async_trait]
impl ForkRestorer for ArchiveForkRestorer {
    async fn restore(
        &self,
        event: &SessionForkEvent,
        deps: &ForkRestoreDeps,
    ) -> Result<PathBuf, String> {
        let fork_deps = ForkDeps {
            client: Arc::new(ContentsOnly(Arc::clone(&deps.client))),
            machine_id: Some(deps.machine_id.clone()),
            machine_secret_key: deps.machine_secret_key.clone(),
            transport: Arc::clone(&self.transport),
            now: None,
            claude_paths: self.claude_paths.clone(),
            codex_paths: self.codex_paths.clone(),
        };
        cadre_archive::restore_fork_transcript(event, &fork_deps)
            .await
            .map_err(|err| err.to_string())
    }
}

/// Where a `session.fork` arrived from. `SessionForkContext` in the TypeScript.
#[derive(Clone, Debug)]
pub struct ForkContext {
    pub machine_id: String,
    /// Base64 ed25519 secret key of this machine; the fork grants are sealed to it.
    pub machine_secret_key: String,
    /// The **relay** binding the event arrived on — unrelated to a `BindingSpec`.
    pub binding_id: Option<String>,
}

/// `Vendor` as the archive routes spell it.
pub(crate) fn archive_vendor(vendor: Vendor) -> ArchiveVendorSchema {
    match vendor {
        Vendor::Claude => ArchiveVendorSchema::Claude,
        Vendor::Codex => ArchiveVendorSchema::Codex,
        // Archiving is not vendor-protocol work: it stores CADRE's own normalized log, which an
        // ACP session produces exactly like a native one. So `gemini` archives, and the refusal
        // that *is* ACP-specific lives one layer up — restoring a forked transcript into a vendor
        // home directory, which an ACP agent has none of (`cadre_archive::fork`).
        Vendor::Gemini => ArchiveVendorSchema::Gemini,
    }
}

/// …and back. The two enums are separate in the artifact, so this is a translation rather than a
/// cast; a `From` impl would have to live in the protocol crate, where neither side belongs.
pub(crate) fn vendor_of_archive(vendor: ArchiveVendorSchema) -> Vendor {
    match vendor {
        ArchiveVendorSchema::Claude => Vendor::Claude,
        ArchiveVendorSchema::Codex => Vendor::Codex,
        ArchiveVendorSchema::Gemini => Vendor::Gemini,
    }
}

impl SessionManager {
    // ------------------------------------------------------------ grant epochs

    /// Release this session's grants at epoch 0, for a session no archiver will claim an epoch for.
    ///
    /// See point 3 of the module header. Idempotent, and it deliberately reads the key rather than
    /// minting one: a session that never had a key has nothing to grant, and `ensure`-ing one here
    /// would publish a grant for a key nothing will ever seal with.
    ///
    /// # The sink is **awaited**, not spawned — a divergence from the TypeScript's `void`
    ///
    /// The sink publishes a grant stamped with `key_id_of(sessionId)`, read from the shared store at
    /// the moment it runs rather than from an argument. A detached call therefore carries a key from
    /// one epoch and picks up whatever epoch the store holds when it lands, and there is a real
    /// interleaving where those disagree: an awakening keeps the **same session id**, so a session
    /// that ran with no archiver, was stopped (dropping its key), and was then awakened into a
    /// binding that *does* archive would have the old K_s published against the epoch the new
    /// archiver just claimed. That is the invariant breaking, silently, months before anyone tries
    /// to read the transcript. Every caller is already `async`, so awaiting costs nothing.
    ///
    /// **Argued, not measured.** Re-detaching it reds no test here: the sink is a recorder that sees
    /// only `(sessionId, key)`, and every assertion in `tests/archive.rs` is downstream of an await
    /// that gives a spawned task its chance to run. What is being closed is a window, and a test for
    /// it would have to reproduce a scheduler interleaving rather than a behaviour — which is the
    /// kind of test that goes flaky and gets blamed on something else. Stated rather than asserted.
    pub(crate) async fn allow_session_grants_at_epoch_zero(&self, session_id: &str) {
        let store = Arc::clone(&self.inner.deps.session_key_store);
        if store.has_key_id(session_id) {
            return;
        }
        store.set_key_id(session_id, 0);
        let Some(key) = store.get(session_id) else {
            return;
        };
        let Some(sink) = self.inner.deps.on_session_key_rotated.clone() else {
            return;
        };
        sink.session_key_rotated(session_id, &key).await;
    }

    // ------------------------------------------------------------- lifecycle

    /// Start an archiver for a session, in the background. `launchArchiverFor`.
    pub(crate) fn launch_archiver_for(
        &self,
        summary: SessionSummary,
        agent: Arc<dyn crate::adapter::AgentSession>,
        owner_user_id: Option<String>,
        parent_session_id: Option<String>,
    ) {
        let session_id = summary.session_id.clone();
        self.inner.archiver_start_began(&session_id);
        let manager = self.clone();
        tokio::spawn(async move {
            manager
                .start_archiver_for(summary, agent, owner_user_id, parent_session_id)
                .await;
            manager.inner.archiver_start_finished(&session_id);
        });
    }

    /// Return once this session's archiver start has settled. Returns immediately when none is
    /// running — the same "absent entry means finished (or never started)" contract
    /// `Inner::await_pump` documents, and for the same reason.
    pub async fn await_archiver_start(&self, session_id: &str) {
        self.inner.await_archiver_start(session_id).await;
    }

    /// The body of the task. Every early return releases grants at epoch 0 — see the module header.
    async fn start_archiver_for(
        &self,
        summary: SessionSummary,
        agent: Arc<dyn crate::adapter::AgentSession>,
        owner_user_id: Option<String>,
        parent_session_id: Option<String>,
    ) {
        let session_id = summary.session_id.clone();
        let Some(env) = self.inner.deps.archive.clone() else {
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        };
        let Some(locate) = self.inner.deps.locate_transcript.clone() else {
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        };
        // **The `archivers.contains_key` arm of this releases grants at epoch 0, and that is wrong
        // if it is ever reached.** An archiver that already exists is precisely the party that *will*
        // claim an epoch, so stamping 0 here could publish a grant claiming K_s belongs to epoch 0
        // while a resumed archive is mid-claim of epoch N — until the archiver's own `set_key_id`
        // corrects it, which is a window, not a guarantee.
        //
        // It is left as the TypeScript has it because it is **unreachable**: `launch_archiver_for`
        // is called once per `start_managed`, `start_managed` is serialised per session id by the
        // rebind gate, the awakening gate and (now) the fork reservation, and a T1 does not launch a
        // second archiver. Changing it would be an untestable behaviour claim on a dead branch. If a
        // second concurrent launch ever becomes possible, this arm must return *without* releasing,
        // and this comment is the record of why.
        let blocked = self.inner.with_state(|state| {
            state.stopping_all
                || state.state_of(&session_id) != SessionState::Alive
                || state.archivers.contains_key(&session_id)
        });
        if blocked {
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        }
        let binding_id = self
            .inner
            .with_state(|state| state.session_bindings.get(&session_id).cloned());

        // Codex only learns its native thread id once the thread starts, and that id names the
        // rollout file, so a single read here is usually still empty. Re-read for a bounded window
        // rather than skipping the session's archive forever.
        let mut transcript_path: Option<PathBuf> = None;
        for attempt in 0..self.inner.deps.archive_locate_attempts {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(
                    self.inner.deps.archive_locate_delay_ms,
                ))
                .await;
            }
            let native_id = agent.vendor_session_id();
            transcript_path = locate
                .locate(summary.vendor, &session_id, native_id.as_deref())
                .await;
            if transcript_path.is_some() {
                break;
            }
            // Stop early when the session died or archiving was torn down meanwhile.
            let gone = self.inner.with_state(|state| {
                state.stopping_all
                    || state.summaries.get(&session_id).map(|s| s.status)
                        != Some(SessionStatus::Running)
            });
            if gone {
                break;
            }
        }
        let Some(transcript_path) = transcript_path else {
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        };

        let owner_user_id = match owner_user_id {
            Some(owner) => Some(owner),
            None => {
                env.owner_user_id_for(&summary.machine_id, binding_id.as_deref())
                    .await
            }
        };
        let workspace_id = env
            .workspace_id_for(&summary.machine_id, binding_id.as_deref())
            .await;
        let (Some(owner_user_id), Some(workspace_id)) = (owner_user_id, workspace_id) else {
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        };

        let trusted_recovery_keys = env
            .trusted_recovery_keys_for(&summary.machine_id, binding_id.as_deref())
            .await;
        let key_store = Arc::clone(&self.inner.deps.session_key_store);
        let session_key = key_store.ensure(&session_id);
        let client = env
            .client_for(&summary.machine_id, binding_id.as_deref())
            .unwrap_or_else(|| env.client());
        let archiver = SessionArchiver::new(
            ArchiverInit {
                session_id: session_id.clone(),
                machine_id: summary.machine_id.clone(),
                workspace_id,
                owner_user_id,
                vendor: archive_vendor(summary.vendor),
                transcript_path,
                session_key,
                parent_session_id,
            },
            ArchiverDeps {
                client,
                // No lease, matching the TypeScript's archiver deps: F1's writer lease is the
                // forwarder's to present, and a daemon that never reached the relay has none.
                writer_lease: None,
                session_key_store: Some(Arc::clone(&key_store)),
                on_session_key_rotated: self.inner.deps.on_session_key_rotated.clone(),
                transcript: Arc::new(FsTranscriptSource),
                now: Arc::new(cadre_daemon_support::timestamps::now_ms),
                trusted_recovery_keys,
                projection: self.inner.deps.portable_history.clone(),
                relay_grantee: env.relay_grantee_for(&summary.machine_id, binding_id.as_deref()),
            },
        );
        if let Some(tofu) = env.org_key_tofu_for(&summary.machine_id, binding_id.as_deref()) {
            archiver.set_org_key_tofu(tofu);
        }
        self.inner.with_state(|state| {
            state
                .archivers
                .insert(session_id.clone(), Arc::clone(&archiver));
        });
        if let Err(err) = archiver.start().await {
            // De-registered and reported, never left half-registered: a `stop` arriving later must
            // not find an archiver whose `start` failed and try to finalize it.
            self.inner.with_state(|state| {
                state.archivers.remove(&session_id);
            });
            eprintln!("[daemon] archiver start failed: {err}");
            self.allow_session_grants_at_epoch_zero(&session_id).await;
            return;
        }
        // The session may have ended while the archive was being established. Finalizing here is
        // what stops a flush timer ticking against a conversation nobody is running.
        let stale = self.inner.with_state(|state| {
            state.stopping_all
                || state.summaries.get(&session_id).map(|s| s.status)
                    != Some(SessionStatus::Running)
                || !state.archivers.contains_key(&session_id)
        });
        if stale {
            self.inner.with_state(|state| {
                state.archivers.remove(&session_id);
            });
            archiver.finalize().await;
            key_store.drop_session(&session_id);
        }
    }

    /// Flush what is left and mark the archive complete. Exactly once, however many callers arrive.
    ///
    /// # There is no lock here, and that is the correction rather than an omission
    ///
    /// The TypeScript keeps an `archiverFinalizes` map so a second caller awaits the first. The
    /// first version of this port kept a `tokio::sync::Mutex` per session for the same purpose, and
    /// it was **worse than nothing**: the gate was removed from the map while it was still held, so
    /// a caller already queued on the old gate ran concurrently with a later caller that had minted
    /// a replacement — and since an awakening keeps the *same session id*, that stale finalize could
    /// drop the key of the session that had just replaced it.
    ///
    /// `state.archivers.remove` under the one state lock **is** the reservation: exactly one caller
    /// gets `Some`, so exactly one archive is finalized. The others fall through to
    /// [`SessionKeyStore::drop_session`], which is idempotent and which they should do anyway. A
    /// second lock bought nothing except a race.
    pub(crate) async fn finalize_archiver(&self, session_id: &str) {
        // A start still in flight owns the `archivers` entry this is about to take, so waiting for
        // it is what stops a stop-during-start leaving an archiver flushing forever.
        self.inner.await_archiver_start(session_id).await;
        let archiver = self
            .inner
            .with_state(|state| state.archivers.remove(session_id));
        if let Some(archiver) = archiver {
            archiver.finalize().await;
        }
        // Outside the `if`: a session with no archiver still has a key, and a key that outlives its
        // session is what would let a later resume reuse an epoch it cannot open. See point 4.
        self.inner.deps.session_key_store.drop_session(session_id);
    }

    /// Shutdown: stop every flush timer and forget every key, without the round trip a finalize
    /// makes. A daemon going down does not get to wait for the relay.
    pub(crate) fn stop_archivers_for_shutdown(&self) {
        let store = Arc::clone(&self.inner.deps.session_key_store);
        self.inner.with_state(|state| {
            for (session_id, archiver) in std::mem::take(&mut state.archivers) {
                archiver.stop();
                store.drop_session(&session_id);
            }
            for session_id in state.sessions.keys() {
                store.drop_session(&session_id);
            }
        });
    }

    // ------------------------------------------------------------ relay events

    /// The binding's relay grantee changed (#980, design note 2026-10-26 addendum E): every active
    /// archiver on `binding_id` re-wraps for the relay — at its current epoch when a grantee was
    /// newly offered (`rotate == false`), or by claiming a fresh epoch when the relay's key was
    /// withdrawn or replaced (`rotate == true`).
    ///
    /// Only this binding's sessions: a daemon on two relays runs one forwarder per binding, and one
    /// relay's key changing says nothing about the other's.
    pub async fn refresh_archive_relay_wraps(&self, binding_id: &str, rotate: bool) {
        let archivers: Vec<(String, Arc<SessionArchiver>)> = self.inner.with_state(|state| {
            state
                .archivers
                .iter()
                .filter(|(session_id, _)| {
                    state.session_bindings.get(*session_id).map(String::as_str) == Some(binding_id)
                })
                .map(|(session_id, archiver)| (session_id.clone(), Arc::clone(archiver)))
                .collect()
        });
        for (session_id, archiver) in archivers {
            if let Err(err) = archiver.refresh_relay_wrap(rotate).await {
                self.inner.with_state(|state| {
                    state.emit_error(&session_id, &err.to_string(), None);
                });
            }
        }
    }

    /// Issue #870 / #169 §A: rotate one session's key after a sharee is revoked.
    ///
    /// When the session has an active archiver on `binding_id`, claims a fresh archive epoch first
    /// (`POST /archives/{id}/rotate-key` with `reason = "revocation"`) so the revoked grantee's
    /// prior epoch key cannot open subsequent archived chunks. When the session has no active
    /// archiver (e.g. `distributed` mode), rotates `session_key_store` directly and triggers
    /// `on_session_key_rotated` so remaining grantees get the fresh live key.
    pub async fn rotate_archive_session_key_for_revocation(
        &self,
        binding_id: &str,
        session_id: &str,
    ) {
        let (archiver, belongs) = self.inner.with_state(|state| {
            let belongs =
                state.session_bindings.get(session_id).map(String::as_str) == Some(binding_id);
            let archiver = belongs
                .then(|| state.archivers.get(session_id).cloned())
                .flatten();
            (archiver, belongs)
        });
        if !belongs {
            return;
        }
        if let Some(archiver) = archiver {
            match archiver.rotate_for_revocation().await {
                Ok(true) => return,
                Ok(false) => {
                    // Archiver is inactive/disabled; fall through so the live session key still
                    // rotates immediately for the revocation.
                }
                Err(err) => {
                    eprintln!(
                        "[daemon] archive key rotation on revocation failed for {session_id}: {err}"
                    );
                    self.inner.with_state(|state| {
                        state.emit_error(session_id, &err.to_string(), None);
                    });
                    // Fall through to rotate the live session key anyway so a revoked sharee
                    // cannot keep decrypting live traffic while archive rotation is unavailable.
                }
            }
        }
        // Session is not actively archived (or archive epoch rotation did not complete): rotate
        // live session key directly and notify forwarders.
        let fresh = self.inner.deps.session_key_store.rotate_fresh(session_id);
        if let Some(sink) = &self.inner.deps.on_session_key_rotated {
            sink.session_key_rotated(session_id, &fresh).await;
        }
    }

    /// `session.rotate-key`: the relay says this archive has moved to a new epoch.
    ///
    /// The archiver checks the event's archive ID and publishes the wraps before adopting the new
    /// key. The daemon leaves the epoch map to the archiver.
    pub async fn handle_session_rotate_key(&self, event: &SessionRotateKeyEvent) {
        let archiver = self
            .inner
            .with_state(|state| state.archivers.get(&event.session_id).cloned());
        self.rotate_archiver_key(event, archiver).await;
    }

    /// [`Self::handle_session_rotate_key`] for an event that arrived on relay binding
    /// `binding_id` (issue #1530): a session filed under another binding is not this relay's to
    /// rotate, so the event is ignored rather than moving that archive to an epoch a different
    /// relay named.
    ///
    /// A daemon on two relays runs one uplink per binding, and each relay numbers its own archives'
    /// epochs; the scoping is the same one [`Self::refresh_archive_relay_wraps`] applies.
    pub async fn handle_session_rotate_key_for(
        &self,
        binding_id: &str,
        event: &SessionRotateKeyEvent,
    ) {
        let archiver = self.inner.with_state(|state| {
            if state
                .session_bindings
                .get(&event.session_id)
                .map(String::as_str)
                != Some(binding_id)
            {
                return None;
            }
            state.archivers.get(&event.session_id).cloned()
        });
        self.rotate_archiver_key(event, archiver).await;
    }

    async fn rotate_archiver_key(
        &self,
        event: &SessionRotateKeyEvent,
        archiver: Option<Arc<SessionArchiver>>,
    ) {
        let Some(archiver) = archiver else { return };
        #[allow(clippy::cast_possible_truncation)]
        let new_key_id = event.new_key_id.trunc() as i64;
        if let Err(err) = archiver
            .rotate_key_for_archive(&event.archive_id, new_key_id)
            .await
        {
            self.inner.with_state(|state| {
                state.emit_error(&event.session_id, &err.to_string(), None);
            });
        }
    }

    /// `session.fork`: restore another session's archived transcript here and resume from it.
    ///
    /// The restore happens **before** the adapter is started, and that ordering is the operation:
    /// the CLI is asked to `--resume` a transcript that only exists because this method wrote it.
    pub async fn handle_session_fork(&self, event: &SessionForkEvent, ctx: &ForkContext) {
        let new_session_id = event.new_session_id.clone();
        // The new id becomes the name of the transcript file the restore writes (issue #875), so an
        // id with a separator or `..` in it is a path out of the vendor's session directory. The
        // relay refuses those too; this is the line that does not depend on it. Refused before the
        // reservation, which would otherwise hold a nonsense id.
        if !is_plain_session_id(&new_session_id) {
            self.inner.with_state(|state| {
                state.emit_error(
                    &new_session_id,
                    "a fork's new session id must be letters, digits, `-` and `_`",
                    None,
                );
            });
            return;
        }
        // **A reservation, not just a check** — a divergence from the TypeScript, which tests
        // `sessions`/`summaries` and then awaits the restore. Nothing is registered under this id
        // until `start_managed` finishes, so two `session.fork` events naming the same new id would
        // both pass that test, both download and write the transcript, and both start a CLI on it.
        // Two CLIs on one transcript branch it, which is the thing a fork exists to make *explicit*.
        // The relay delivers per binding, so this is only reachable from a caller driving forks
        // concurrently — which is exactly the kind of "cannot happen" that later does.
        let reserved = self.inner.with_state(|state| {
            if state.sessions.contains_key(&new_session_id)
                || state.summaries.contains_key(&new_session_id)
            {
                return false;
            }
            state.forking.insert(new_session_id.clone())
        });
        if !reserved {
            return;
        }
        // Released on the way out of every branch below, including the refusals: a fork that was
        // refused must be retryable once whatever refused it is fixed.
        let _release = ForkReservation {
            inner: Arc::clone(&self.inner),
            session_id: new_session_id.clone(),
        };
        /*
          **Who asked, and may they start an agent here** (issue #875). A fork ends in a CLI running
          as this machine's user, in a directory the caller chose -- the same thing a spawn does --
          so it gets the spawn's gate: the relay-authenticated requester needs `owner` or
          `collaborator` on this machine, by the roles the forwarder mirrors from the relay's
          lattice. An observer may watch and nothing else; no role is a refusal.

          The relay authorizes the route at machine scope too. This is the second line, and it is
          the one that holds against a relay that does not: a fork that does not say who asked --
          an older relay's -- is refused rather than run on nobody's authority.
        */
        let requester = match event.requested_by.as_deref().filter(|id| !id.is_empty()) {
            Some(requester) => requester.to_owned(),
            None => {
                self.inner.with_state(|state| {
                    state.emit_error(
                        &new_session_id,
                        "a fork must say who asked for it, and this one does not, so it is \
                         refused. Update the relay.",
                        None,
                    );
                });
                return;
            }
        };
        if let Some(message) = self.fork_role_refusal(&requester) {
            self.inner
                .with_state(|state| state.emit_error(&new_session_id, message, None));
            return;
        }
        let Some(env) = self.inner.deps.archive.clone() else {
            self.inner.with_state(|state| {
                state.emit_error(
                    &new_session_id,
                    "archive fork requires archive client",
                    None,
                );
            });
            return;
        };
        let Some(cwd) = event.cwd.clone().filter(|cwd| !cwd.is_empty()) else {
            self.inner.with_state(|state| {
                state.emit_error(&new_session_id, "fork restore requires cwd", None);
            });
            return;
        };
        // The spawn's state-directory refusal, which this path used to skip (issue #875): a session's
        // cwd becomes an `fs.*` root, so a fork into CADRE's own state directory would hand its
        // contents -- the signing keys among them -- to the session. See `ops::spawn`.
        if let Some(refused) = refused_cwd(
            &self.inner.deps.refuse_cwd_under,
            &self.inner.deps.refuse_cwd_except,
            &cwd,
        ) {
            let message = format!(
                "a session cannot run in {refused}: it is CADRE's own state directory. Pick a \
                 project folder, or a worktree under it."
            );
            self.inner
                .with_state(|state| state.emit_error(&new_session_id, &message, None));
            return;
        }
        let vendor = vendor_of_archive(event.vendor);
        let Some(adapter) = self.inner.deps.registry.resolve(vendor, None) else {
            let message = format!("no {} adapter available", vendor_name(vendor));
            self.inner
                .with_state(|state| state.emit_error(&new_session_id, &message, None));
            return;
        };
        let Some(restorer) = self.inner.deps.restore_fork_transcript.clone() else {
            self.inner.with_state(|state| {
                state.emit_error(
                    &new_session_id,
                    "archive fork requires a fork restorer",
                    None,
                );
            });
            return;
        };
        let restore_deps = ForkRestoreDeps {
            client: env
                .client_for(&ctx.machine_id, ctx.binding_id.as_deref())
                .unwrap_or_else(|| env.client()),
            machine_id: ctx.machine_id.clone(),
            machine_secret_key: ctx.machine_secret_key.clone(),
        };
        if let Err(message) = restorer.restore(event, &restore_deps).await {
            self.inner
                .with_state(|state| state.emit_error(&new_session_id, &message, None));
            return;
        }
        // Asked again after the restore, which awaited a download: a revocation or a downgrade that
        // landed meanwhile must stop the launch, and the owner grant below would otherwise outrank
        // it for the resumed session.
        if let Some(message) = self.fork_role_refusal(&requester) {
            self.inner
                .with_state(|state| state.emit_error(&new_session_id, message, None));
            return;
        }
        // The requester owns the resumed session, exactly as a spawner owns what they spawn
        // (`ops::spawn`). Without it they would hold only the `collaborator` default an unknown user
        // gets on a session, and nobody at all could grant roles on it.
        self.inner
            .with_state(|state| state.set_role(&new_session_id, &requester, Role::Owner));
        // Daemon-owned arguments only, which is why neither reserved-flag gate is re-checked here:
        // nothing a caller sent reaches this command line. `forkSession` is right for a fork and
        // wrong for every other resume — this is the one path that branches a transcript on purpose.
        let mut args = bare_spawn_args();
        if vendor == Vendor::Claude {
            args.extra
                .insert("resume".to_string(), Value::String(new_session_id.clone()));
            args.extra
                .insert("forkSession".to_string(), Value::Bool(true));
            args.extra.insert(
                "sessionId".to_string(),
                Value::String(new_session_id.clone()),
            );
        } else {
            args.extra.insert(
                "resumeThreadId".to_string(),
                Value::String(new_session_id.clone()),
            );
        }
        self.start_managed(
            &new_session_id,
            adapter.as_ref(),
            StartParams {
                machine_id: ctx.machine_id.clone(),
                vendor,
                cwd,
                args,
                // No name to carry: this relaunch is the archiver's, not a person's, and the id it
                // has is the one the archive was filed under. A permissive approval mode cannot
                // arrive on this path anyway -- `bare_spawn_args` starts every daemon-built arg list
                // at "ask".
                owner_name: None,
                owner_local: false,
                native_account_authorized: self.machine_role_for(&requester) == Some(Role::Owner),
                name: None,
                binding_id: ctx.binding_id.clone(),
                conversation_id: None,
                project_id: None,
                worktree_id: None,
                // The requester, so the resumed session has an owner rather than falling to the
                // `collaborator` default an unknown user gets (issue #875).
                owner_user_id: Some(requester),
                parent_session_id: Some(event.parent_session_id.clone()),
                attribution: crate::ops::SpawnAttribution::Fresh,
                branched_from: None,
                launch_args: std::collections::BTreeMap::new(),
            },
        )
        .await;
    }
}

impl SessionManager {
    /// Why `requester` may not fork onto this machine, or `None` when they may (issue #875): the
    /// spawn's rule, `owner` or `collaborator` by the roles the forwarder mirrors from the relay.
    fn fork_role_refusal(&self, requester: &str) -> Option<&'static str> {
        match self.machine_role_for(requester) {
            Some(Role::Owner | Role::Collaborator) => None,
            Some(Role::Observer) => Some(
                "observer role is read-only: forking onto this machine needs the collaborator or \
                 owner role",
            ),
            None => Some("this machine is not shared with you, so you cannot fork onto it"),
        }
    }
}

/// Whether a caller-chosen session id is safe to become a file name: letters, digits, `-` and `_`,
/// starting with a letter or digit, at most 128 bytes. The relay's `isPlainSessionID`.
fn is_plain_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .enumerate()
            .all(|(i, c)| c.is_ascii_alphanumeric() || (i > 0 && (c == b'-' || c == b'_')))
}

/// Holds a new session id against a second concurrent fork, released on **drop**.
///
/// A `Drop` for the reason `rebind.rs`'s `RebindTicket` is one: `handle_session_fork` is a future a
/// transport awaits, a dropped connection cancels it — possibly parked inside the archive download —
/// and a reservation released by a statement after the await would then be held for the life of the
/// daemon, making that session id permanently unforkable.
struct ForkReservation {
    inner: Arc<crate::manager::Inner>,
    session_id: String,
}

impl Drop for ForkReservation {
    fn drop(&mut self) {
        let session_id = self.session_id.clone();
        // Synchronous and emits nothing, so the delivery half of `with_state` is a no-op — a `Drop`
        // that could emit would be a `Drop` that could re-enter a handler.
        self.inner.with_state(|state| {
            state.forking.remove(&session_id);
        });
    }
}

/// A [`KeyRotationSink`] built from a closure, for a composition root that has nowhere else to put
/// one.
pub struct KeyRotationFn(pub Arc<dyn Fn(String, String) + Send + Sync>);

#[async_trait::async_trait]
impl KeyRotationSink for KeyRotationFn {
    async fn session_key_rotated(&self, session_id: &str, new_key: &str) {
        (self.0)(session_id.to_string(), new_key.to_string());
    }
}

/// Re-exported rather than re-declared — point 1 of the module header, made structural: a caller
/// wiring the manager and the forwarder to "the" key store cannot pick up two different types.
pub use cadre_archive::SessionKeyStore;
