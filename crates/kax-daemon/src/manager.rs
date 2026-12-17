//! The public surface: command dispatch, the async paths, and the lock discipline that makes one
//! `std::sync::Mutex` safe. See `lib.rs` for why the ownership model is a mutex and not an actor.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use kax_archive::{KeyRotationSink, SessionKeyStore};
use kax_daemon_support::conversation::vault::TranscriptVault;
use kax_daemon_support::conversation::ConversationStore;
use kax_daemon_support::liveness::{DefaultProcessProbe, ProcessProbe};
use kax_daemon_support::mirror_entry::{MirrorEntryStore, DEFAULT_MIRROR_ENTRY_CAP};
use kax_daemon_support::mirror_title::{MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};
use kax_daemon_support::session_meta::{SessionMetaStore, DEFAULT_SESSION_META_CAP};
use kax_daemon_support::turn_attribution::{TurnAttributionStore, DEFAULT_TURN_ATTRIBUTION_CAP};
use kax_protocol::generated::{
    ClientCommand, CommandsListResult, DaemonEvent, Presence, RebindTarget, RebindTier, Role,
    SessionEvent, SessionLifecycleChange, SessionListResult, SessionState, SessionStatus,
    SessionSummary, SpawnTarget, Vendor, Viewer,
};

use crate::adapter::ApprovalScope;
use crate::archive::{ArchiveEnvironment, ForkRestorer, LocateTranscript};
use crate::contact_channel::{ApprovalContext, ContactChannel};
use crate::durability::VendorTranscriptPath;
use crate::liveness::LivenessProbe;
use crate::pty::{PtyBridge, PtyBridgeOptions, PtySubscriber};
use crate::registry::AdapterRegistry;
use crate::session::Session;
use crate::state::{
    identity_of, state_key, Outgoing, PtyOp, Replier, State, DEFAULT_MAX_LIVE_MIRRORS,
};

pub use crate::state::OUT_OF_BAND_SEQ;

/// How far a mirror's `modifiedAt` may run ahead of what clients were last told, in milliseconds.
/// See [`SessionManager::mark_modified`]: thirty seconds keeps a sidebar's "just now" honest
/// without putting a roster refresh on the wire for every line an agent appends.
pub const MODIFIED_ANNOUNCE_MS: i64 = 30_000;

/// One row of [`SessionManager::search_roster`].
///
/// Not a [`SessionSummary`]: a summary is what a *client* renders and carries two dozen fields a
/// search has no use for, while the one field a search cannot do without — the vendor's own id for
/// the conversation — is absent from it. Naming the five fields wanted keeps that asymmetry visible
/// instead of implying the summary would have done.
#[derive(Clone, Debug)]
pub struct SearchRosterEntry {
    pub session_id: String,
    pub vendor: Vendor,
    pub name: String,
    pub cwd: String,
    /// The id the vendor names the transcript file after, when it is known and differs from
    /// `session_id`. `None` means "ask the vendor's own layout", which is what `LocateTranscript`
    /// does with it.
    pub vendor_session_id: Option<String>,
    /// The published row says a script or an agent started it (`SessionSummary.automated`), which
    /// a search asked to `excludeAutomated` leaves out (#977).
    pub automated: bool,
}

/// Cancels a scheduled callback. Must be idempotent: a lease is re-armed on every keystroke and the
/// previous cancel is fired without checking whether the timer already ran.
pub type Cancel = Arc<dyn Fn() + Send + Sync>;

/// The injected scheduler.
///
/// Injected for the reason everything else here is: an escalation grace period is 30 seconds and a
/// turn lease is 60, and a test that waits them out is a test nobody runs. The manual harness in
/// [`crate::testing`] is the whole reason the escalation tests are deterministic rather than timed.
pub trait Timers: Send + Sync {
    fn schedule(&self, delay: Duration, cb: Box<dyn FnOnce() + Send>) -> Cancel;
}

/// `setTimeout`, on the ambient tokio runtime.
pub struct TokioTimers;

impl Timers for TokioTimers {
    fn schedule(&self, delay: Duration, cb: Box<dyn FnOnce() + Send>) -> Cancel {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            tokio::select! {
                () = tokio::time::sleep(delay) => cb(),
                _ = rx => {}
            }
        });
        let tx = Mutex::new(Some(tx));
        Arc::new(move || {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        })
    }
}

/// Whether a connection arrived over a relay uplink rather than a loopback socket.
///
/// The same predicate as `kax_fs::is_relay_connection`, restated because this crate does not
/// depend on `kax-fs`: the id is assigned by whichever transport accepted the socket
/// (`kax_forwarder::MACHINE_SCOPE_CONNECTION_PREFIX` is `"relay"`), so a client cannot choose it.
#[must_use]
pub fn is_relay_connection(connection_id: &str) -> bool {
    connection_id.starts_with("relay:")
}

/// Whether this command, as answered by [`SessionManager::handle`], **changes something or starts
/// something** on this machine.
///
/// It is the list a relay principal with no machine role is refused at the door for. Every command
/// `handle` answers is named in one arm or the other, so classifying a new one is a visible edit
/// beside its neighbours; commands owned by another subsystem (`fs.*`, `shell.*`, `project.*`, …)
/// fall to the wildcard, because `handle` does nothing with them and each of those subsystems
/// carries its own authorizer. **A new session command added to `handle` must be added here.**
#[must_use]
pub(crate) fn is_session_write(command: &ClientCommand) -> bool {
    match command {
        ClientCommand::SessionContext(cmd) => cmd.action != kax_protocol::generated::SessionContextAction::Read,
        ClientCommand::SessionSpawn(_)
        // It starts an agent. Refused at the door with the others below only when `handle` says
        // so; like a spawn it answers its own refusals, carrying the `requestId`.
        | ClientCommand::SessionBranch(_)
        | ClientCommand::SessionRewind(_)
        | ClientCommand::SessionSetModel(_)
        | ClientCommand::SessionResume(_)
        | ClientCommand::SessionSetPermissionMode(_)
        | ClientCommand::SessionRebind(_)
        | ClientCommand::SessionInput(_)
        | ClientCommand::SessionInterrupt(_)
        | ClientCommand::SessionSubagentStop(_)
        | ClientCommand::SessionSubagentBackground(_)
        | ClientCommand::SessionSubagentInput(_)
        | ClientCommand::SessionPeerGrant(_)
        | ClientCommand::SessionPeerRevoke(_)
        | ClientCommand::SessionPeerSend(_)
        | ClientCommand::SessionMcpRefresh(_)
        | ClientCommand::SessionQueueRemove(_)
        | ClientCommand::SessionQueueClear(_)
        | ClientCommand::SessionQueueFlush(_)
        | ClientCommand::SessionQueueSteer(_)
        | ClientCommand::SessionQueueDefer(_)
        | ClientCommand::PermissionDecision(_)
        | ClientCommand::QuestionAnswer(_)
        | ClientCommand::SessionRename(_)
        | ClientCommand::SessionSetDone(_)
        | ClientCommand::SessionKeepCopy(_)
        | ClientCommand::SessionLoopSet(_)
        | ClientCommand::SessionLoopSetStatus(_)
        | ClientCommand::SessionTakeover(_)
        | ClientCommand::RoleGrant(_)
        | ClientCommand::TurnAcquire(_)
        | ClientCommand::PtyInput(_)
        | ClientCommand::PtyResize(_) => true,
        // Reads, and the bookkeeping of the caller's own connection.
        ClientCommand::SessionBranchExport(_)
        | ClientCommand::SessionList(_)
        | ClientCommand::CommandsList(_)
        | ClientCommand::SessionAttach(_)
        | ClientCommand::SessionDetach(_)
        | ClientCommand::ClientHello(_)
        | ClientCommand::TurnRelease(_)
        | ClientCommand::PtyAttach(_)
        | ClientCommand::PtyDetach(_) => false,
        _ => false,
    }
}

/// The session a command names, for addressing its refusal. `None` for a spawn, which has none yet.
fn command_session_id(command: &ClientCommand) -> Option<String> {
    let id = match command {
        ClientCommand::SessionSetModel(c) => &c.session_id,
        ClientCommand::SessionResume(c) => &c.session_id,
        ClientCommand::SessionRewind(c) => &c.session_id,
        ClientCommand::SessionSetPermissionMode(c) => &c.session_id,
        ClientCommand::SessionRebind(c) => &c.session_id,
        ClientCommand::SessionInput(c) => &c.session_id,
        ClientCommand::SessionInterrupt(c) => &c.session_id,
        ClientCommand::SessionSubagentStop(c) => &c.session_id,
        ClientCommand::SessionSubagentBackground(c) => &c.session_id,
        ClientCommand::SessionSubagentInput(c) => &c.session_id,
        ClientCommand::SessionContext(c) => &c.session_id,
        ClientCommand::SessionMcpRefresh(c) => &c.session_id,
        ClientCommand::SessionQueueRemove(c) => &c.session_id,
        ClientCommand::SessionQueueClear(c) => &c.session_id,
        ClientCommand::SessionQueueFlush(c) => &c.session_id,
        ClientCommand::SessionQueueSteer(c) => &c.session_id,
        ClientCommand::SessionQueueDefer(c) => &c.session_id,
        ClientCommand::PermissionDecision(c) => &c.session_id,
        ClientCommand::QuestionAnswer(c) => &c.session_id,
        ClientCommand::SessionRename(c) => &c.session_id,
        ClientCommand::SessionSetDone(c) => &c.session_id,
        ClientCommand::SessionKeepCopy(c) => &c.session_id,
        ClientCommand::SessionLoopSet(c) => &c.session_id,
        ClientCommand::SessionLoopSetStatus(c) => &c.session_id,
        ClientCommand::SessionTakeover(c) => &c.session_id,
        ClientCommand::RoleGrant(c) => &c.session_id,
        ClientCommand::TurnAcquire(c) => &c.session_id,
        ClientCommand::PtyInput(c) => &c.session_id,
        ClientCommand::PtyResize(c) => &c.session_id,
        _ => return None,
    };
    Some(id.clone())
}

/// Where a command came from, and how to answer it alone.
///
/// `identity` is what a role check reads. Over the relay it is **stamped by the relay** rather than
/// claimed by the sender; on a local socket it is self-asserted by design (design §3a).
#[derive(Clone)]
pub struct ReplyContext {
    pub connection_id: String,
    pub identity: Option<Viewer>,
    pub binding_id: Option<String>,
    /// `identity` is **self-asserted**: the caller reached the daemon over its own transport, where
    /// the identity is whatever `client.hello` claimed and nothing on this machine checks it (#893).
    ///
    /// It changes what is *recorded*, never who the caller is: role checks, leases and presence
    /// still read `identity`, while an approval or an answer is attributed as "<name> (local,
    /// unverified)". `false` for the relay, which stamps the identity itself, and for the daemon's
    /// own internal contexts, which never decide anything a person could be credited with.
    pub local: bool,
    pub reply: Replier,
}

impl ReplyContext {
    /// A context that answers nobody — the `{ connectionId: "direct", reply: () => {} }` default.
    #[must_use]
    pub fn direct() -> Self {
        Self {
            connection_id: "direct".to_string(),
            identity: None,
            binding_id: None,
            local: false,
            reply: Arc::new(|_| {}),
        }
    }
}

type Clock = Arc<dyn Fn() -> String + Send + Sync>;
type IdGen = Arc<dyn Fn() -> String + Send + Sync>;
type ProviderRefusal = Arc<dyn Fn(Vendor) -> Option<String> + Send + Sync>;

/// What one connection's reply channel can do **beyond** delivering a `DaemonEvent`.
///
/// # Divergence: registered per connection, not carried on every [`ReplyContext`]
///
/// The TypeScript builds a fresh context per message and hangs `replyBinary`, `rawBinary` and
/// `bufferedBytes` off it. Both are facts about the *socket*, not about the command, so they are
/// registered once here — which also keeps [`ReplyContext`] a plain struct that every caller
/// (including `kax-forwarder`, which needs neither capability) can still build by literal.
///
/// A connection that registers nothing is a text-only subscriber with no backpressure signal, which
/// is exactly the relay's position and exactly what the TypeScript's three-condition check produces
/// for it.
#[derive(Clone, Default)]
pub struct ConnectionChannel {
    /// A byte path that is **genuinely raw**. A channel that re-encodes its payload as base64 (the
    /// relay) must register `None`: choosing bytes there pays for a second wrapper around the same
    /// base64 and saves nothing.
    pub send_binary: Option<crate::pty::bridge::BinarySender>,
    /// Bytes queued toward this connection but not yet on the wire. Absent means this connection is
    /// neither paused for nor cut off — see [`crate::pty::PtySubscriber::buffered_bytes`].
    pub buffered_bytes: Option<crate::pty::bridge::BacklogProbe>,
}

impl std::fmt::Debug for ConnectionChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectionChannel")
            .field("binary", &self.send_binary.is_some())
            .field("reports_backlog", &self.buffered_bytes.is_some())
            .finish()
    }
}

/// The terminal channel's knobs, all `None` meaning "the documented default".
///
/// `SessionManagerDeps`'s `ptyRingBytes` / `ptyCoalesceMs` / … gathered into one struct rather than
/// six loose fields on [`Deps`]: they are only ever set together, by a test that wants a small ring
/// or a short debounce.
#[derive(Clone, Copy, Debug, Default)]
pub struct PtyTuning {
    pub ring_bytes: Option<usize>,
    pub coalesce_ms: Option<u64>,
    pub idle_debounce_ms: Option<u64>,
    pub high_water_bytes: Option<u64>,
    pub subscriber_limit_bytes: Option<u64>,
    pub max_pause_ms: Option<u64>,
}

/// Per-account transcript vault router (#203 §B): given a session's `cwd`, returns the
/// [`TranscriptVault`] rooted under that owning account's `accounts/<accountId>/transcripts/`
/// (or `accounts/_local/transcripts/`).
pub type VaultResolver = Arc<dyn Fn(&str) -> Arc<TranscriptVault> + Send + Sync>;

/// Registered (folder, project id) pairs, including known linked worktrees.
pub type RegisteredFolders = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// Everything injected. Held behind an `Arc` so a timer callback can read it without the state lock.
pub struct Deps {
    /// Snapshot of registered project and worktree paths. Only absent in registry-free embedders.
    pub registered_folders: Option<RegisteredFolders>,
    /// Native-only adapter acceptance observer; never fed from public DaemonEvent.
    pub input_observer: Option<Arc<dyn crate::input_provenance::InputObserver>>,
    pub registry: Arc<AdapterRegistry>,
    /// A live plugin decision, distinct from CLI availability. Absent for embedders without plugins.
    pub provider_refusal: Option<ProviderRefusal>,
    pub now: Clock,
    pub new_id: IdGen,
    /// A *separate* generator from `new_id` on purpose: a conversation id and a session id name
    /// different things with different lifetimes, and drawing both from one counter would make them
    /// look like the same sequence to anyone reading a log.
    pub new_conversation_id: IdGen,
    pub timers: Arc<dyn Timers>,
    pub contact_channel: Option<Arc<dyn ContactChannel>>,
    pub liveness: Option<Arc<dyn LivenessProbe>>,
    pub turn_timeout_ms: u64,
    pub escalation_grace_ms: u64,
    /// How long the daemon waits for a [`ContactChannel`] to answer before giving up on it.
    ///
    /// The trait documents that a channel resolves `None` on its own timeout, but a daemon that
    /// trusts that is trusting third-party code with its liveness. Default 15 minutes — long enough
    /// for a person to read a Slack message, short enough to be a bound.
    pub channel_timeout_ms: u64,
    pub max_live_mirrors: usize,
    /// See [`PtyTuning`].
    pub pty: PtyTuning,
    /// The durable conversation/binding rows (§2.2). **Optional**, and every call site treats a
    /// failure as a metadata failure: the agent is running whatever the row says, so a store that
    /// will not write reports into the session's stream rather than taking the session down.
    pub conversations: Option<Arc<dyn ConversationStore>>,
    /// Resolves a `session.spawn` `target` (a project or a worktree) to a directory.
    ///
    /// Injected rather than reached for. The project registry is another crate's, and the manager's
    /// entire interest in it is one question — which directory, under which project — so depending
    /// on `ProjectManager` here would pull a VCS, a filesystem watcher and a JSON store into the
    /// arbitration core to answer it.
    pub resolve_target: Option<Arc<dyn SpawnTargetResolver>>,
    /// Plugin prompts: listed in every `/` menu and expanded on `session.input`. See
    /// [`crate::plugin_prompts`]. Absent, no session offers any.
    pub plugin_prompts: Option<Arc<dyn crate::plugin_prompts::PluginPrompts>>,
    /// Directories a session may not be started in. Empty unless the composition root says
    /// otherwise.
    ///
    /// `kaxd` passes its own state directory, less the worktree root inside it. A session's `cwd`
    /// becomes an **`fs.*` grant** (`FsRootSources::sessions`), so a session started in `~/.kax`
    /// used to hand the UI the whole of it — the user's signing key included, writable. The
    /// authorizer refuses those reads on its own now (`kax_fs::FsAuthorizer::with_protected_roots`
    /// is a floor above the grants), so this is **not** what makes it safe: it is what makes it
    /// *legible*, refusing at the moment of the mistake instead of leaving a session whose files
    /// mysteriously will not open.
    ///
    /// Compared lexically after `..` is collapsed. It is a usability guard in front of an enforced
    /// boundary, not the boundary, so it does not need the authorizer's `realpath` pass.
    pub refuse_cwd_under: Vec<std::path::PathBuf>,
    /// Subtrees of [`Self::refuse_cwd_under`] that are fine after all.
    ///
    /// Sidecar worktrees live under `~/.kax/worktrees` and running a session in one is the normal
    /// case — refusing the parent without this would refuse most of KAX's own work. Mirrors the
    /// `except` list on `kax_fs::FsProtectedRoot`, and the two are set from the same pair of paths
    /// so they cannot disagree about which directory is which.
    pub refuse_cwd_except: Vec<std::path::PathBuf>,

    // -------------------------------------------------------------- archiving
    /// The relay archive environment. **Absent means no archiving**, which is a supported
    /// configuration rather than a degraded one: grants are then released at epoch 0 and everything
    /// else is unchanged. See [`crate::archive`].
    pub archive: Option<Arc<dyn ArchiveEnvironment>>,
    /// Per-session symmetric keys and their epochs — **the same store the forwarder reads**.
    ///
    /// Always present, never optional, and shared by `Arc`. Two stores would be two epochs for one
    /// archive, which is the key-epoch invariant breaking silently; `kax-archive`'s crate docs
    /// state what that costs.
    pub session_key_store: Arc<SessionKeyStore>,
    /// Told when a session's key changes, so grants can be republished. The forwarder's hook.
    pub on_session_key_rotated: Option<Arc<dyn KeyRotationSink>>,
    /// Rebuilds a forked session's transcript. See [`crate::archive::ArchiveForkRestorer`] for why
    /// there is no default.
    pub restore_fork_transcript: Option<Arc<dyn ForkRestorer>>,
    /// Builds the portable KAX transcript each archive seals at finalize, beside the raw one.
    /// Absent seals the raw transcript only — what every archive before portable history holds.
    /// The builder is the vendor history readers, which this crate does not link; the composition
    /// root (`kaxd`) supplies it.
    pub portable_history: Option<Arc<dyn kax_archive::ProjectionSource>>,
    /// Attempts to locate a transcript before giving up. Codex names its rollout after a thread id
    /// it mints only once the thread starts, so the first read is usually empty.
    pub archive_locate_attempts: usize,
    pub archive_locate_delay_ms: u64,

    // ------------------------------------------------------------ durability
    /// Local transcript mirror (§2.2 layers 2 and 3). Requires [`Self::locate_transcript`] to know
    /// where the vendor keeps the file; absent, nothing is copied and nothing is restored.
    pub vault: Option<Arc<TranscriptVault>>,
    /// Per-account transcript vault router (#203 §B): given a session's `cwd`, returns the
    /// [`TranscriptVault`] rooted under that owning account's `accounts/<accountId>/transcripts/`
    /// (or `accounts/_local/transcripts/`). When set, takes precedence over [`Self::vault`].
    pub vault_resolver: Option<VaultResolver>,
    /// Where a vendor transcript is *now*. Shared by archiving and durability — see
    /// [`crate::archive::LocateTranscript`] for why it is one trait rather than two.
    pub locate_transcript: Option<Arc<dyn LocateTranscript>>,
    pub capture_interval_ms: u64,
    /// Where a vendor transcript *would* live. Only layer 3 needs it.
    pub vendor_transcript_path: Option<Arc<dyn VendorTranscriptPath>>,
    /// Is this pid alive, and when did this machine last boot?
    ///
    /// One injected probe rather than two closures, and `kax-daemon-support`'s own rather than a
    /// second declaration of it: `live_session` reconciliation asks exactly the two questions
    /// `ClaudeLiveness` already asks, with the same pid-reuse bound, and two spellings of that
    /// contract would be two answers to "is this process still that process".
    pub process_probe: Arc<dyn ProcessProbe>,

    // --------------------------------------------------------- session metadata
    /// Where `session.rename` and `session.setDone` are remembered across restarts. See
    /// [`kax_daemon_support::session_meta`].
    ///
    /// **Optional, and absent is a supported configuration**, exactly as `archive` is: without it
    /// both fields live only in memory, which is how `session.rename` behaved everywhere before this
    /// existed. Every write treats a store failure the way `open_binding` does — the change is
    /// already applied, so a disk that will not take it reports into the session's own stream rather
    /// than refusing the gesture.
    ///
    /// It is **read once**, by [`SessionManager::hydrate_session_meta`], and never again: consulting
    /// it while a summary is built would mean awaiting under the state lock.
    ///
    /// In `kaxd` this is the very same `SqliteConversationStore` as [`Self::conversations`], shared
    /// by `Arc` — one connection to one `kax.db`, two facets — rather than a second handle that
    /// would be a second lock on one file.
    pub session_meta_store: Option<Arc<dyn SessionMetaStore>>,
    /// How many sessions the set remembers. See
    /// [`kax_daemon_support::session_meta::DEFAULT_SESSION_META_CAP`].
    pub session_meta_cap: usize,
    /// Where derived transcript titles are remembered across restarts. The same
    /// `SqliteConversationStore` again, a third facet of the one `kax.db`.
    ///
    /// Separate from [`Self::session_meta_store`] because the two hold different kinds of fact — a
    /// name a person chose against a title a file reported — and `mark_title` reads the first to
    /// decide whether it may write the second. See [`kax_daemon_support::mirror_title`].
    pub mirror_title_store: Option<Arc<dyn MirrorTitleStore>>,
    /// How many transcripts' titles are remembered. See
    /// [`kax_daemon_support::mirror_title::DEFAULT_MIRROR_TITLE_CAP`].
    pub mirror_title_cap: usize,
    /// The home directory a vendor's on-disk command set is read from (`~/.claude/commands`, its
    /// skills, its enabled plugins). Defaults to the user's; injected so a test reads a seeded temp
    /// directory rather than the developer's. See [`crate::disk_commands::DiskCommandCache`].
    pub vendor_home: std::path::PathBuf,
    /// Where `locate` results are remembered across restarts. The same `SqliteConversationStore`
    /// once more, a fourth facet of the one `kax.db`.
    ///
    /// Separate from [`Self::mirror_title_store`] because they answer different questions about
    /// different things: that one is keyed by session and says what a conversation is *about*, this
    /// one is keyed by file path and says which session a transcript *is* — a question asked before
    /// any session id is known. See [`kax_daemon_support::mirror_entry`].
    pub mirror_entry_store: Option<Arc<dyn MirrorEntryStore>>,
    /// How many transcripts' `locate` results are remembered. See
    /// [`kax_daemon_support::mirror_entry::DEFAULT_MIRROR_ENTRY_CAP`].
    pub mirror_entry_cap: usize,
    /// Where each delivered turn's attribution is remembered, so a conversation rebuilt from the
    /// vendor's transcript can say who composed it (#1133). The same `SqliteConversationStore`, a
    /// fifth facet of the one `kax.db`. See [`kax_daemon_support::turn_attribution`].
    pub turn_attribution_store: Option<Arc<dyn TurnAttributionStore>>,
    /// How many delivered turns are remembered. See
    /// [`kax_daemon_support::turn_attribution::DEFAULT_TURN_ATTRIBUTION_CAP`].
    pub turn_attribution_cap: usize,
}

/// Where a `session.spawn` `target` points.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResolvedTarget {
    pub cwd: String,
    pub project_id: Option<String>,
    pub worktree_id: Option<String>,
    /// The branch or ref the worktree is on, which becomes the session's display name.
    ///
    /// A worktree's *name* is the useful label — `feat/x` rather than the last path component of a
    /// checkout directory that is usually a hash — so this is what `basename(cwd)` is beaten by.
    pub r#ref: Option<String>,
}

/// Turns a `SpawnTarget` into a directory. See [`Deps::resolve_target`].
#[async_trait::async_trait]
pub trait SpawnTargetResolver: Send + Sync {
    /// `Err` carries the sentence the caller is told. The TypeScript throws and `resolveAndStart`'s
    /// `catch` turns the message into a `session.event` error; a `Result` says the same thing in the
    /// type, and keeps the catch from also swallowing refusals that are already precise.
    async fn resolve(&self, target: &SpawnTarget) -> Result<ResolvedTarget, String>;
}

impl Deps {
    pub(crate) fn vault_for_cwd(
        &self,
        cwd: &str,
    ) -> Option<Arc<kax_daemon_support::conversation::TranscriptVault>> {
        if let Some(resolver) = &self.vault_resolver {
            return Some(resolver(cwd));
        }
        self.vault.clone()
    }

    /// Defaults matching `SessionManagerDeps`.
    #[must_use]
    pub fn new(registry: Arc<AdapterRegistry>) -> Self {
        Self {
            registry,
            input_observer: None,
            provider_refusal: None,
            now: Arc::new(|| {
                kax_daemon_support::timestamps::format_utc_millis(time::UtcDateTime::now())
            }),
            new_id: Arc::new(|| uuid::Uuid::new_v4().to_string()),
            new_conversation_id: Arc::new(|| uuid::Uuid::new_v4().to_string()),
            timers: Arc::new(TokioTimers),
            contact_channel: None,
            liveness: None,
            refuse_cwd_under: Vec::new(),
            refuse_cwd_except: Vec::new(),
            turn_timeout_ms: 60_000,
            escalation_grace_ms: 30_000,
            channel_timeout_ms: 15 * 60_000,
            max_live_mirrors: DEFAULT_MAX_LIVE_MIRRORS,
            pty: PtyTuning::default(),
            conversations: None,
            resolve_target: None,
            registered_folders: None,
            plugin_prompts: None,
            archive: None,
            portable_history: None,
            session_key_store: Arc::new(SessionKeyStore::new()),
            on_session_key_rotated: None,
            restore_fork_transcript: None,
            archive_locate_attempts: 6,
            archive_locate_delay_ms: 500,
            vault: None,
            vault_resolver: None,
            locate_transcript: None,
            capture_interval_ms: 10_000,
            vendor_transcript_path: None,
            process_probe: Arc::new(DefaultProcessProbe::new()),
            session_meta_store: None,
            session_meta_cap: DEFAULT_SESSION_META_CAP,
            mirror_title_store: None,
            mirror_title_cap: DEFAULT_MIRROR_TITLE_CAP,
            vendor_home: kax_daemon_support::home::home_dir(),
            mirror_entry_store: None,
            mirror_entry_cap: DEFAULT_MIRROR_ENTRY_CAP,
            turn_attribution_store: None,
            turn_attribution_cap: DEFAULT_TURN_ATTRIBUTION_CAP,
        }
    }
}

type Handler = Arc<dyn Fn(DaemonEvent) + Send + Sync>;

pub(crate) struct Inner {
    /// A handle to itself, for the callbacks a bridge and a timer own. `State` keeps the same one;
    /// this is a second holder rather than a second identity.
    me: Weak<Inner>,
    pub(crate) state: Mutex<State>,
    pub(crate) writer_fences: Mutex<crate::writer_fence::WriterFences>,
    /// Everything computed and not yet delivered, across *all* threads, in the order it was
    /// computed. Filled under the state lock and emptied by [`Inner::drain`]; see that function for
    /// why one shared queue rather than a `Vec` per call.
    outbox: Mutex<VecDeque<Outgoing>>,
    /// The turn to deliver. Held by at most one thread, and taken with `try_lock` only — a thread
    /// that cannot have it has already queued its work for whoever does.
    delivery: Mutex<()>,
    handlers: RwLock<Vec<(u64, bool, Handler)>>,
    next_handler_id: Mutex<u64>,
    /// One entry per *running* pump task, so a caller can wait for the teardown it triggered without
    /// holding a `JoinHandle` across the state lock.
    ///
    /// **A `Semaphore` rather than a `Notify`, and an entry that exists for the pump's lifetime
    /// rather than being created by the waiter.** Both are answers to the same race, and the second
    /// one was a live hang: `Notify::notified()` only wakes for notifications created *after* the
    /// future is, so a waiter that arrived after the pump had already finished parked forever — and
    /// with the entry minted by the waiter, "no entry" was indistinguishable from "not finished". A
    /// closed `Semaphore` fails `acquire()` immediately however late the waiter is, and an absent
    /// entry now means *finished (or never started)*, which is exactly what a waiter should treat as
    /// "nothing to wait for". Reachable from two places: `stop` on a session whose agent had already
    /// exited, and a T1 rebind of the same.
    pump_done: Mutex<HashMap<(String, u64), Arc<tokio::sync::Semaphore>>>,
    /// One terminal channel per PTY-backed session — `ptyBridges` in the TypeScript.
    ///
    /// **Beside the state, not inside it.** A bridge is driven from the PTY reader thread and calls
    /// back into the manager to broadcast `pty.activity`, so a bridge reachable only under the state
    /// lock would put the two locks in opposite orders on the two hot paths. This map is locked for
    /// the length of a `get`/`insert`/`remove` and never across a call into a bridge.
    pty_bridges: Mutex<HashMap<String, Arc<PtyBridge>>>,
    /// What each connection's reply channel can do beyond `reply`. See
    /// [`SessionManager::register_connection_channel`].
    connection_channels: Mutex<HashMap<String, ConnectionChannel>>,
    /// One entry per archiver start still in flight — `archiverStarts` in the TypeScript.
    ///
    /// The same `Semaphore`-registered-before-the-task shape as [`Self::pump_done`], and for the
    /// same measured reason: a waiter-minted entry cannot tell "not started yet" from "already
    /// finished", and the difference between those is a return and a hang.
    archiver_starts: Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>,
    /// What a vendor offers under `/` before its agent has said, read from disk. Beside the state
    /// for the reason [`Self::pty_bridges`] is: the read walks directories and must never happen
    /// under the state lock.
    pub(crate) disk_commands: crate::disk_commands::DiskCommandCache,
    /// Reads a branch's source transcript (#1027). Late-bound: see
    /// [`crate::branch::BranchSource`].
    pub(crate) branch_source: RwLock<Option<Arc<dyn crate::branch::BranchSource>>>,
    pub(crate) file_launch_gate: Arc<tokio::sync::RwLock<()>>,
    pub(crate) file_checkpoints: RwLock<Option<Arc<dyn crate::rewind_files::FileCheckpoints>>>,
    pub(crate) deps: Arc<Deps>,
}

impl Inner {
    /// Mutate state, then deliver.
    ///
    /// The two halves are separated on purpose: handlers re-enter the manager (the relay forwarder
    /// calls `list_session_summaries` from inside one), and a re-entrant `std::sync::Mutex` lock is
    /// a deadlock rather than a bug you can see.
    pub(crate) fn with_state<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        let result = {
            let mut state = self.state.lock().unwrap();
            let result = f(&mut state);
            let out = std::mem::take(&mut state.out);
            // **Queued while the state lock is still held**, which is the whole of what makes the
            // order of the queue the order the events were *computed* in. See [`Self::drain`].
            if !out.is_empty() {
                self.outbox.lock().unwrap().extend(out);
            }
            result
        };
        self.drain();
        result
    }

    /// Deliver everything queued, in the order it was queued, with no lock held over a handler.
    ///
    /// # The bug this shape exists to stop (#371)
    ///
    /// Delivery used to be a local `Vec` per [`Self::with_state`] call, sent as soon as that call
    /// released the state lock. The mutation and the snapshot were atomic; **the send was not**, so
    /// two threads could compute in one order and deliver in the other:
    ///
    /// ```text
    /// T1: lock, attach Alice, snapshot [Alice],       unlock
    /// T2: lock, attach Bob,   snapshot [Alice, Bob],  unlock
    /// T2: deliver [Alice, Bob] to socket A, socket B
    /// T1: deliver [Alice]      to socket A, socket B   <- an older roster, delivered last
    /// ```
    ///
    /// `presence` carries no sequence number and the client stores it last-write-wins, so a viewer
    /// who arrives at that moment is **permanently missing from everyone's roster** — until some
    /// unrelated event emits presence again. Measured on this repo's own suite before the fix: four
    /// occurrences in 1,719 runs of the two-viewer case, each one leaving both clients holding
    /// `[Alice]` while a third connection had seen `[Alice, Bob]` — the same two snapshots, in two
    /// different orders, because the two `deliver` loops interleaved *per handler*. `turn` and
    /// `session.list.result` have the same shape and the same exposure; `session.*` events do not,
    /// because they carry `seq` and the client re-orders them.
    ///
    /// # Why a `try_lock` hand-off rather than a lock around delivery
    ///
    /// Holding *anything* across a handler is the one thing this crate may not do (see the module
    /// header, rule 2: the relay forwarder re-enters the manager from inside an `on_event`). So the
    /// turn to deliver is taken with `try_lock`: a thread that does not get it has already put its
    /// items in the shared outbox and the thread that *does* hold it will take them too, because it
    /// does not stop until the outbox is empty. A re-entrant emit therefore returns immediately
    /// instead of waiting for a guard its own stack frame holds, and its events are delivered by the
    /// drainer beneath it — after the ones being delivered now, which is the order it asked for.
    ///
    /// The consequence, stated because the module header promises the opposite: under *concurrency*
    /// a `handle` can now return before its own events are on the wire. Single-threaded callers —
    /// which is every test that asserts "`mgr.handle(...)` then the sink holds X" — are unaffected,
    /// because nothing else holds the turn.
    ///
    /// # What this does **not** fix, so it is not mistaken for more than it is
    ///
    /// - **The order two commands are *executed* in.** This orders delivery against computation; it
    ///   does not order the computations. Two commands are two detached tasks (see
    ///   `kaxd::host`'s header), so they still reach the state lock in whichever order the
    ///   scheduler produces — which is the documented, ported hole that lets a `session.input`
    ///   overtake the `turn.acquire` authorising it. A `client.hello` cannot lose that race, and
    ///   that is worth knowing before reading one into a presence bug: the transport applies the
    ///   identity inline in its read loop, before the next frame is decoded.
    /// - **A handler that panics.** It takes its own item's remaining subscribers with it, exactly
    ///   as it did when delivery was a local `Vec`, and what is still queued waits for the next
    ///   drain rather than being retried. The turn is recovered from poisoning so that "next drain"
    ///   exists at all; nothing here makes a panicking subscriber safe.
    fn drain(&self) {
        loop {
            {
                let _turn = match self.delivery.try_lock() {
                    Ok(turn) => turn,
                    // Someone else is delivering. They will take ours as well.
                    Err(std::sync::TryLockError::WouldBlock) => return,
                    // A handler panicked mid-drain. Recovering the turn is what keeps that from
                    // silencing the daemon for the rest of its life; the items the panic skipped
                    // are gone either way. See the caveat above.
                    Err(std::sync::TryLockError::Poisoned(err)) => err.into_inner(),
                };
                loop {
                    let next = self.outbox.lock().unwrap().pop_front();
                    let Some(item) = next else { break };
                    self.deliver_one(item);
                }
            }
            // Re-checked **after** the turn is released, because the window between the pop that
            // saw an empty outbox and the release of the guard belongs to nobody: a thread that
            // enqueued in it got `WouldBlock` and left, so without this its events would sit there
            // until the next command. If someone else has taken the turn by now, the `try_lock`
            // above fails and they own the work — which is the same hand-off, one step along.
            if self.outbox.lock().unwrap().is_empty() {
                return;
            }
        }
    }

    fn deliver_one(&self, item: Outgoing) {
        match item {
            Outgoing::Broadcast(event, relay_origin) => {
                let handlers: Vec<Handler> = self
                    .handlers
                    .read()
                    .unwrap()
                    .iter()
                    .filter(|(_, include_relay, _)| !relay_origin || *include_relay)
                    .map(|(_, _, h)| Arc::clone(h))
                    .collect();
                for handler in &handlers {
                    handler(event.clone());
                }
            }
            Outgoing::Reply(reply, event) => reply(event),
            Outgoing::Pty(op) => self.apply_pty_op(op),
        }
    }

    /// Install or retire a terminal channel, with the state lock already gone.
    fn apply_pty_op(&self, op: PtyOp) {
        match op {
            PtyOp::Install {
                session_id,
                channel,
            } => {
                let previous = self.pty_bridges.lock().unwrap().remove(&session_id);
                if let Some(previous) = previous {
                    previous.dispose();
                }
                let Some(channel) = channel else { return };
                let bridge = self.build_bridge(&session_id, channel);
                self.pty_bridges.lock().unwrap().insert(session_id, bridge);
            }
            PtyOp::Dispose { session_id } => {
                let bridge = self.pty_bridges.lock().unwrap().remove(&session_id);
                if let Some(bridge) = bridge {
                    bridge.dispose();
                }
            }
        }
    }

    fn build_bridge(
        &self,
        session_id: &str,
        channel: Arc<dyn crate::adapter::PtyChannel>,
    ) -> Arc<PtyBridge> {
        let tuning = &self.deps.pty;
        let mut options = PtyBridgeOptions::new(Arc::clone(&self.deps.timers));
        options.now = Arc::clone(&self.deps.now);
        options.ring_bytes = tuning.ring_bytes;
        if let Some(ms) = tuning.coalesce_ms {
            options.coalesce_ms = ms;
        }
        if let Some(ms) = tuning.idle_debounce_ms {
            options.idle_debounce_ms = ms;
        }
        if let Some(bytes) = tuning.high_water_bytes {
            options.high_water_bytes = bytes;
        }
        if let Some(bytes) = tuning.subscriber_limit_bytes {
            options.subscriber_limit_bytes = bytes;
        }
        if let Some(ms) = tuning.max_pause_ms {
            options.max_pause_ms = ms;
        }
        // Broadcast, unlike `pty.output`: §7.2 R1's affordance is for the view that did *not*
        // subscribe to the byte stream, so it rides the same channel as `session.lifecycle`.
        let me = self.me.clone();
        // Already spelled by the bridge's target — an agent binding's edge *is* a `pty.activity`,
        // and re-wrapping one here would be the second place that decides how a terminal is
        // addressed.
        options.on_activity = Some(Arc::new(move |activity| {
            let Some(inner) = me.upgrade() else { return };
            inner.with_state(|state| state.emit(activity));
        }));
        PtyBridge::new(session_id, channel, options)
    }

    /// Retire a session's terminal channel now. Idempotent.
    pub(crate) fn dispose_pty_bridge(&self, session_id: &str) {
        self.apply_pty_op(PtyOp::Dispose {
            session_id: session_id.to_string(),
        });
    }

    pub(crate) fn pty_bridge(&self, session_id: &str) -> Option<Arc<PtyBridge>> {
        self.pty_bridges.lock().unwrap().get(session_id).cloned()
    }

    pub(crate) fn has_pty_bridge(&self, session_id: &str) -> bool {
        self.pty_bridges.lock().unwrap().contains_key(session_id)
    }

    pub(crate) fn pty_session_ids(&self) -> Vec<String> {
        self.pty_bridges.lock().unwrap().keys().cloned().collect()
    }

    /// The subscriber for one connection: its reply channel, plus whatever capabilities the
    /// transport registered for it.
    ///
    /// **The byte path is offered only where it was registered, and that is how the relay stays on
    /// base64 without a flag it could get wrong.** The TypeScript reads three fields — the client
    /// asked, the channel has a binary path, and that path is *raw* — and the third exists purely to
    /// keep the relay out, because a relay frame is re-encoded as base64 inside the sealed envelope
    /// and choosing bytes there buys a second wrapper around the same base64. Here a relay caller
    /// simply registers no `send_binary`, so the condition is structural rather than a boolean.
    pub(crate) fn subscriber_for(&self, ctx: &ReplyContext, binary: bool) -> PtySubscriber {
        let registered = self
            .connection_channels
            .lock()
            .unwrap()
            .get(&ctx.connection_id)
            .cloned();
        let mut subscriber = PtySubscriber::text(Arc::clone(&ctx.reply));
        let Some(registered) = registered else {
            return subscriber;
        };
        subscriber.buffered_bytes = registered.buffered_bytes;
        if binary {
            subscriber.send_binary = registered.send_binary;
        }
        subscriber
    }

    /// Called before the pump task is spawned, so "no entry" can only ever mean "finished".
    pub(crate) fn pump_started(&self, session_id: &str, epoch: u64) {
        self.pump_done.lock().unwrap().insert(
            (session_id.to_string(), epoch),
            Arc::new(tokio::sync::Semaphore::new(0)),
        );
    }

    pub(crate) fn pump_finished(&self, session_id: &str, epoch: u64) {
        let gate = self
            .pump_done
            .lock()
            .unwrap()
            .remove(&(session_id.to_string(), epoch));
        if let Some(gate) = gate {
            gate.close();
        }
    }

    /// Return once this pump has drained and recorded its end. Returns immediately if it already
    /// has, or if it never started.
    pub(crate) async fn await_pump(&self, session_id: &str, epoch: u64) {
        let gate = self
            .pump_done
            .lock()
            .unwrap()
            .get(&(session_id.to_string(), epoch))
            .cloned();
        let Some(gate) = gate else { return };
        // `acquire` on a semaphore that is closed — now, or at any point after this clone — resolves
        // with `Err`. There is no window in which the close can be missed, which is the whole reason
        // for the type.
        let _ = gate.acquire().await;
    }

    /// Registered before the task is spawned, so "no entry" can only ever mean "finished".
    pub(crate) fn archiver_start_began(&self, session_id: &str) {
        self.archiver_starts.lock().unwrap().insert(
            session_id.to_string(),
            Arc::new(tokio::sync::Semaphore::new(0)),
        );
    }

    pub(crate) fn archiver_start_finished(&self, session_id: &str) {
        let gate = self.archiver_starts.lock().unwrap().remove(session_id);
        if let Some(gate) = gate {
            gate.close();
        }
    }

    pub(crate) async fn await_archiver_start(&self, session_id: &str) {
        let gate = self
            .archiver_starts
            .lock()
            .unwrap()
            .get(session_id)
            .cloned();
        let Some(gate) = gate else { return };
        let _ = gate.acquire().await;
    }

    /// Chase a human who is not looking at the app.
    ///
    /// The four guards are re-read *now* rather than captured when the timer was armed: a session
    /// can be stopped, a request answered in-app, or a viewer can attach during the grace period,
    /// and all three mean nobody's phone should buzz.
    pub(crate) async fn escalate(self: Arc<Self>, ctx: ApprovalContext) {
        let Some(channel) = self.deps.contact_channel.clone() else {
            return;
        };
        let proceed = self.with_state(|state| {
            state.sessions.contains_key(&ctx.session_id)
                && !state.is_resolved(&ctx.session_id, &ctx.request_id)
                && !state.has_viewers(&ctx.session_id)
        });
        if !proceed {
            return;
        }
        // Bounded here rather than trusted to the channel. `request_approval` is third-party code;
        // one that never settles would otherwise hold this task and leave the prompt unanswered for
        // the life of the daemon.
        let deadline_channel = Arc::clone(&channel);
        let deadline_ctx = ctx.clone();
        let result = self
            .await_with_deadline(
                channel.request_approval(ctx.clone()),
                self.deps.channel_timeout_ms,
                move || {
                    deadline_channel.cancel(&deadline_ctx.session_id, &deadline_ctx.request_id);
                },
            )
            .await;
        let Some(Some(decision)) = result else { return };
        self.with_state(|state| {
            state.resolve_decision(
                &ctx.session_id,
                &ctx.request_id,
                decision.decision,
                ApprovalScope::Once,
                decision.approver,
                false,
            );
        });
    }

    /// `future`, or `None` once `ms` elapses — whichever comes first.
    ///
    /// The deadline rides the **injected** scheduler, not `tokio::time::sleep`, so a test drives it
    /// with the same clock it drives the escalation grace period with. `on_deadline` runs after the
    /// result is decided, never before: it is a third-party call (a channel's `cancel`), and letting
    /// it run first would put the deadline's own completion behind it.
    async fn await_with_deadline<T>(
        &self,
        future: impl Future<Output = T>,
        ms: u64,
        on_deadline: impl FnOnce() + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = Mutex::new(Some(tx));
        let cancel = self.deps.timers.schedule(
            Duration::from_millis(ms),
            Box::new(move || {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }),
        );
        tokio::pin!(future);
        let outcome = tokio::select! {
            value = &mut future => Some(value),
            _ = rx => None,
        };
        cancel();
        if outcome.is_none() {
            on_deadline();
        }
        outcome
    }
}

/// Non-owning handle to a [`SessionManager`], used by components the manager itself retains
/// (such as the daemon's loopback MCP server) so they do not form a reference cycle.
#[derive(Clone)]
pub struct WeakSessionManager {
    inner: Weak<Inner>,
}

impl WeakSessionManager {
    #[must_use]
    pub fn upgrade(&self) -> Option<SessionManager> {
        self.inner.upgrade().map(|inner| SessionManager { inner })
    }
}

/// The session state machine. Cheap to clone; every clone names the same daemon.
#[derive(Clone)]
pub struct SessionManager {
    /// `pub(crate)` because the command paths live in [`crate::ops`] — one `impl` block per
    /// concern, in a crate where the alternative was a 2,000-line file.
    pub(crate) inner: Arc<Inner>,
}

impl SessionManager {
    /// Create a non-owning reference to this manager.
    #[must_use]
    pub fn downgrade(&self) -> WeakSessionManager {
        WeakSessionManager {
            inner: Arc::downgrade(&self.inner),
        }
    }
    #[must_use]
    pub fn new(deps: Deps) -> Self {
        let deps = Arc::new(deps);
        let inner = Arc::new_cyclic(|me: &Weak<Inner>| Inner {
            me: me.clone(),
            state: Mutex::new(State::new(Arc::clone(&deps), me.clone())),
            writer_fences: Mutex::new(crate::writer_fence::WriterFences::default()),
            outbox: Mutex::new(VecDeque::new()),
            delivery: Mutex::new(()),
            handlers: RwLock::new(Vec::new()),
            next_handler_id: Mutex::new(0),
            pump_done: Mutex::new(HashMap::new()),
            pty_bridges: Mutex::new(HashMap::new()),
            connection_channels: Mutex::new(HashMap::new()),
            archiver_starts: Mutex::new(HashMap::new()),
            disk_commands: crate::disk_commands::DiskCommandCache::new(deps.vendor_home.clone()),
            branch_source: RwLock::new(None),
            file_launch_gate: Arc::new(tokio::sync::RwLock::new(())),
            file_checkpoints: RwLock::new(None),
            deps,
        });
        Self { inner }
    }

    /// Subscribe to everything this daemon broadcasts. The returned value unsubscribes when called.
    pub fn on_event(&self, handler: impl Fn(DaemonEvent) + Send + Sync + 'static) -> impl Fn() {
        self.subscribe_events(true, handler)
    }

    /// Relay uplinks do not get re-broadcasts of relay presence, including empty viewer lists.
    pub fn on_uplink_event(
        &self,
        handler: impl Fn(DaemonEvent) + Send + Sync + 'static,
    ) -> impl Fn() {
        self.subscribe_events(false, handler)
    }

    fn subscribe_events(
        &self,
        include_relay: bool,
        handler: impl Fn(DaemonEvent) + Send + Sync + 'static,
    ) -> impl Fn() {
        let id = {
            let mut next = self.inner.next_handler_id.lock().unwrap();
            *next += 1;
            *next
        };
        self.inner
            .handlers
            .write()
            .unwrap()
            .push((id, include_relay, Arc::new(handler)));
        let inner = Arc::clone(&self.inner);
        move || {
            inner
                .handlers
                .write()
                .unwrap()
                .retain(|(existing, _, _)| *existing != id);
        }
    }

    /// Publish a daemon-owned event to every subscriber.
    ///
    /// Machine-scoped settings live in `kaxd`, outside the session state machine, but still need
    /// its ordered, re-entrant-safe delivery path so every connected window observes each write.
    pub fn broadcast(&self, event: DaemonEvent) {
        self.inner.with_state(|state| state.emit(event));
    }

    /// Publish an event only to local loopback subscribers, excluding relay uplinks.
    pub fn broadcast_local(&self, event: DaemonEvent) {
        self.inner.with_state(|state| state.emit_local(event));
    }

    /// # Divergence: this is `async` where the TypeScript is synchronous.
    ///
    /// `SessionManager.handle` in TypeScript dispatches a mix of synchronous handlers and
    /// `void`-ed promises, and its tests then `await` a 10 ms timer to let the detached work land.
    /// Here every path a command starts is awaited before `handle` returns, except the agent event
    /// pump — which is a task by nature. That is strictly more deterministic (a spawn has either
    /// happened or failed by the time this resolves) and it is the reason the tests in this crate
    /// assert directly rather than sleeping.
    pub async fn handle(&self, command: ClientCommand, ctx: &ReplyContext) {
        if is_session_write(&command) {
            if let Some(id) = command_session_id(&command) {
                let vendor = self
                    .inner
                    .with_state(|state| state.summaries.get(&id).map(|s| s.vendor));
                if let Some(reason) = vendor.and_then(|vendor| self.provider_refusal(vendor)) {
                    let answers = match &command {
                        ClientCommand::SessionInput(cmd) => Some(cmd.client_msg_id.as_str()),
                        _ => None,
                    };
                    self.inner
                        .with_state(|state| state.reply_error(ctx, &id, &reason, answers));
                    return;
                }
            }
        }
        /*
          **A relay principal this machine does not name may change nothing** (issue #867).

          Every session write gate below is phrased `effective_role(..) == Observer`, and
          `effective_role` answers `collaborator` for an id it has never heard of — the right default
          for the machine's own user on a loopback socket, and exactly the wrong one for a remote
          principal the relay's lattice gave no role. Refused here, once, rather than at each of the
          twenty gates, so a gate added later cannot forget it.

          `session.spawn` is the one write left to its own handler: `spawn` refuses no role too
          (`ops::spawn_role_refusal`), and only there can the refusal carry the spawn's `requestId`,
          which is how a client knows which of its spawns was answered.
        */
        if is_session_write(&command)
            && !matches!(
                command,
                ClientCommand::SessionSpawn(_)
                    | ClientCommand::SessionBranch(_)
                    | ClientCommand::SessionRewind(_)
                    | ClientCommand::SessionPeerGrant(_)
                    | ClientCommand::SessionPeerRevoke(_)
                    | ClientCommand::SessionPeerSend(_)
            )
            && matches!(self.relay_machine_role(ctx), Some(None))
        {
            let session_id = command_session_id(&command).unwrap_or_default();
            self.inner.with_state(|state| {
                if let ClientCommand::SessionContext(cmd) = &command {
                    state.reply(
                        ctx,
                        DaemonEvent::SessionContextResult(
                            kax_protocol::generated::SessionContextResult {
                                r#type: kax_protocol::generated::SessionContextResult::TYPE.into(),
                                request_id: cmd.request_id.clone(),
                                session_id: cmd.session_id.clone(),
                                ok: false,
                                can_compact: false,
                                can_read_quota: false,
                                quota: None,
                                error: Some("this machine is not shared with you".into()),
                            },
                        ),
                    );
                    return;
                }
                state.reply_error(
                    ctx,
                    &session_id,
                    "this machine is not shared with you, so you cannot change anything on it",
                    None,
                );
            });
            return;
        }
        match command {
            ClientCommand::SessionSpawn(cmd) => self.spawn(cmd, ctx).await,
            // "Branch in new chat" (#1027). See `crate::branch` for both gates.
            ClientCommand::SessionBranch(cmd) => self.branch(cmd, ctx).await,
            ClientCommand::SessionBranchExport(cmd) => self.branch_export(cmd, ctx).await,
            ClientCommand::SessionRewind(cmd) => self.rewind(cmd, ctx).await,
            // The narrow T0 front door: same machinery, with the tier ceiling pinned at "no
            // restart". An adapter that cannot change model in place therefore produces a *reported*
            // T1 rather than a silent process restart (§4.2).
            ClientCommand::SessionResume(cmd) => {
                self.resume_provider_source(&cmd.session_id, &cmd.client_msg_id, ctx)
                    .await;
            }
            ClientCommand::SessionSetModel(cmd) => {
                let to = RebindTarget {
                    model: Some(cmd.model.clone()),
                    vendor: None,
                    mode: None,
                    profile_id: None,
                    permission_mode: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    // A model switch never restarts on purpose. Where it must, the tier says so
                    // and the pinned T0 ceiling refuses it — that is not this field's business.
                    restart: None,
                };
                self.enqueue_rebind(&cmd.session_id, to, RebindTier::T0, false, ctx)
                    .await;
            }
            // The other narrow T0 front door, and the only command in this match that *widens* what
            // an agent may do without being asked -- so unlike `SessionSetModel` it is gated before
            // it becomes a rebind at all. See `set_permission_mode`.
            ClientCommand::SessionSetPermissionMode(cmd) => {
                self.set_permission_mode(cmd, ctx).await;
            }
            ClientCommand::SessionRebind(cmd) => {
                /*
                  **The general rebind may not carry a permission mode**, and this refusal is a
                  security fence rather than tidiness. An independent review found the hole: this
                  command goes straight to `enqueue_rebind`, so a target naming `permissionMode`
                  would reach the binding without *any* of the four checks
                  `set_permission_mode` applies — no observer refusal, no owner requirement for
                  `bypass`, no vendor validation, and no attribution.

                  The exploit was concrete. `permission_mode_by` was maintained only by the narrow
                  command, so a generic rebind could move the mode without touching it: turn
                  `bypass` off generically and the owner's name stays behind; turn it back on
                  generically and the gate answers every request in that owner's name, on a
                  decision they did not make. (Attribution now moves with the binding, which closes
                  the second half — but a collaborator setting `bypass` at all, or installing a mode
                  this build cannot name, is the half that only this refusal closes.)

                  Refused rather than silently stripped: a caller that asked for a mode and got an
                  ordinary rebind would believe the gate had moved. It also keeps the door count at
                  one, which is the property worth defending — every other check lives behind
                  `session.setPermissionMode`.

                  It stays on `RebindTarget` because the narrow command *is* a rebind internally,
                  and because `next_binding` has to carry the live mode across a T1 relaunch.
                */
                if cmd.to.permission_mode.is_some() {
                    self.inner.with_state(|state| {
                        state.reply_error(
                            ctx,
                            &cmd.session_id,
                            "a rebind cannot change approvals. Send session.setPermissionMode                              instead, which is the one path that checks who is asking.",
                            None,
                        );
                    });
                    return;
                }
                self.enqueue_rebind(&cmd.session_id, cmd.to, cmd.accept_tier, cmd.interrupt, ctx)
                    .await;
            }
            ClientCommand::SessionInput(cmd) => self.input_from_client(cmd, ctx).await,
            ClientCommand::SessionInterrupt(cmd) => self.interrupt(cmd, ctx).await,
            ClientCommand::SessionSubagentStop(cmd) => self.subagent_stop(cmd, ctx).await,
            ClientCommand::SessionSubagentBackground(cmd) => {
                self.subagent_background(cmd, ctx).await;
            }
            ClientCommand::SessionSubagentInput(cmd) => self.subagent_input(cmd, ctx).await,
            ClientCommand::SessionPeerGrant(cmd) => self.peer_grant(cmd, ctx),
            ClientCommand::SessionPeerRevoke(cmd) => self.peer_revoke(cmd, ctx),
            ClientCommand::SessionPeerSend(cmd) => self.peer_send(cmd, ctx).await,
            ClientCommand::SessionContext(cmd) => self.context_control(cmd, ctx).await,
            ClientCommand::SessionMcpRefresh(cmd) => self.refresh_mcp(cmd, ctx).await,
            ClientCommand::SessionQueueRemove(cmd) => self.queue_remove(cmd, ctx).await,
            ClientCommand::SessionQueueClear(cmd) => self.queue_clear(cmd, ctx).await,
            ClientCommand::SessionQueueFlush(cmd) => self.queue_flush(cmd, ctx).await,
            ClientCommand::SessionQueueSteer(cmd) => self.queue_steer(cmd, ctx).await,
            ClientCommand::SessionQueueDefer(cmd) => self.queue_defer(cmd, ctx).await,
            ClientCommand::PermissionDecision(cmd) => self.decision(&cmd, ctx),
            ClientCommand::QuestionAnswer(cmd) => self.answer_question(&cmd, ctx).await,
            ClientCommand::SessionList(_) => {
                // Manual retries must read the registry rather than its cached occupant.
                self.refresh_liveness().await;
                // **Scoped to the caller's binding when the caller came over a relay** (#203). A
                // binding is one account's enrolment of this machine, so the whole table here would
                // hand account A's conversations to a viewer of account B's binding -- and every
                // unbound mirror too, which the publish scope (#484) exists to keep off any relay.
                // The registry each uplink publishes was already filtered this way
                // (`list_session_summaries_for`); this makes the reply agree with it.
                //
                // Both surfaces honor registration. The full inventory stays internal.
                let sessions = match ctx.binding_id.as_deref() {
                    Some(binding_id) if !ctx.local => self.list_session_summaries_for(binding_id),
                    _ => self.inner.with_state(|state| state.listed_summaries(None)),
                };
                self.inner.with_state(|state| {
                    state.reply(
                        ctx,
                        DaemonEvent::SessionListResult(SessionListResult {
                            r#type: SessionListResult::TYPE.to_string(),
                            sessions,
                        }),
                    );
                });
            }
            /*
              A draft's `/` menu. Sessionless, so nothing here touches `state.sessions`: the answer
              is what a session of this vendor in this directory *would* be advertised — KAX's
              commands priced by the adapter that would run it, then what disk says the vendor
              offers. Replied, never broadcast; see `CommandsList` in the protocol.

              The adapter is the vendor's default, or failing that any registered one of that
              vendor — the same answer `spawn` would reach with no `adapterId`, and the fallback
              is what lets a harness that registers its fake under another id price the row.
            */
            ClientCommand::CommandsList(cmd) => {
                let registry = &self.inner.deps.registry;
                let can_set_model = registry
                    .resolve(cmd.vendor, None)
                    .or_else(|| registry.harvesters(Some(cmd.vendor)).into_iter().next())
                    .is_some_and(|adapter| adapter.can_set_model());
                let vendor_rows = self.inner.disk_commands.get(cmd.vendor, &cmd.cwd).await;
                let prompts = self
                    .inner
                    .deps
                    .plugin_prompts
                    .as_ref()
                    .map(|prompts| prompts.commands())
                    .unwrap_or_default();
                // `commands.list` is sessionless (draft pricing); `Adapter` does not know live
                // `can_compact()` before spawn, and drafts refuse `/compact` as session-only.
                let commands =
                    crate::commands_registry::offered(can_set_model, true, prompts, vendor_rows);
                self.inner.with_state(|state| {
                    state.reply(
                        ctx,
                        DaemonEvent::CommandsListResult(CommandsListResult {
                            r#type: CommandsListResult::TYPE.to_string(),
                            request_id: cmd.request_id.clone(),
                            vendor: cmd.vendor,
                            cwd: cmd.cwd.clone(),
                            commands,
                        }),
                    );
                });
            }
            ClientCommand::SessionAttach(cmd) => {
                self.attach(&cmd.session_id, cmd.from_seq, ctx).await
            }
            ClientCommand::SessionDetach(cmd) => self.inner.with_state(|state| {
                let Some(conn) = state.connections.get_mut(&ctx.connection_id) else {
                    return;
                };
                if !conn.sessions.remove(&cmd.session_id) {
                    return;
                }
                state.emit_presence(&cmd.session_id);
            }),
            // The two neighbours below persist the same thing — what a person chose about a session
            // — through one store and one in-memory set. `rename` used to be an in-memory mutation
            // right here, ungated and forgotten on the next restart; see [`SessionManager::rename`]
            // for why persisting it is what makes the gate mandatory rather than tidy.
            ClientCommand::SessionRename(cmd) => self.rename(&cmd, ctx).await,
            ClientCommand::SessionSetDone(cmd) => self.set_done(&cmd, ctx).await,
            ClientCommand::SessionKeepCopy(cmd) => self.keep_copy(&cmd, ctx).await,
            // Standing automation. Synchronous, unlike their neighbours: both are a gate plus a
            // state mutation, and the one thing they *cause* — a turn — happens later on a timer.
            ClientCommand::SessionLoopSet(cmd) => self.loop_set(&cmd, ctx),
            ClientCommand::SessionLoopSetStatus(cmd) => self.loop_set_status(&cmd, ctx),
            ClientCommand::SessionTakeover(cmd) => self.takeover(&cmd, ctx).await,
            ClientCommand::RoleGrant(cmd) => self.inner.with_state(|state| {
                if !state.sessions.contains_key(&cmd.session_id) {
                    state.reply_error(
                        ctx,
                        &cmd.session_id,
                        &format!("unknown session {}", cmd.session_id),
                        None,
                    );
                    return;
                }
                let who = identity_of(ctx, None);
                if state.effective_role(&cmd.session_id, &who.user_id) != Role::Owner {
                    state.reply_error(ctx, &cmd.session_id, "only the owner may grant roles", None);
                    return;
                }
                state.set_role(&cmd.session_id, &cmd.user_id, cmd.role);
                state.emit_presence(&cmd.session_id);
            }),
            // The transport has already written the identity onto `ctx` by the time this arrives;
            // what is left is the copy this manager cached at attach time, which presence reads from.
            ClientCommand::ClientHello(_) => self.inner.with_state(|state| {
                let next = identity_of(ctx, None);
                let Some(conn) = state.connections.get_mut(&ctx.connection_id) else {
                    return;
                };
                // Nothing is emitted for a connection that is not attached anywhere, or whose
                // identity did not actually change: a hello arrives on every connect, and
                // re-broadcasting the roster for each of them would be pure noise.
                if conn.identity.user_id == next.user_id && conn.identity.name == next.name {
                    return;
                }
                conn.identity = next;
                for session_id in conn.sessions.iter().cloned().collect::<Vec<_>>() {
                    state.emit_presence(&session_id);
                }
            }),
            ClientCommand::TurnAcquire(cmd) => self.acquire_turn(&cmd.session_id, ctx),
            ClientCommand::TurnRelease(cmd) => self.inner.with_state(|state| {
                let who = identity_of(ctx, None);
                let held = state
                    .turns
                    .get(&cmd.session_id)
                    .is_some_and(|t| t.holder.user_id == who.user_id);
                if !held {
                    return;
                }
                if let Some(lease) = state.turns.remove(&cmd.session_id) {
                    (lease.cancel)();
                }
                state.emit_turn(&cmd.session_id, None);
            }),
            ClientCommand::PtyAttach(cmd) => self.pty_attach(&cmd, ctx),
            ClientCommand::PtyDetach(cmd) => {
                if let Some(bridge) = self.inner.pty_bridge(&cmd.session_id) {
                    bridge.detach(&ctx.connection_id);
                }
            }
            ClientCommand::PtyInput(cmd) => self.pty_input(&cmd, ctx).await,
            ClientCommand::PtyResize(cmd) => self.pty_resize(&cmd, ctx),
            // Everything else belongs to a subsystem this crate does not carry (`shell.*`, `fs.*`,
            // `project.*`). Deliberately not answered with a refusal: a composition root routes by
            // owner, and inventing "not implemented" here would make this crate look like the party
            // that decided.
            _ => {}
        }
        // A command that settled a turn may have released a send queue. Almost always a no-op —
        // only an `end_turn` arms one and only an adapter produces those — and drained here anyway
        // so that "wherever it can be armed, it is drained" holds without depending on which paths
        // those are. See `Ops::run_due_flushes`.
        self.run_due_flushes().await;
    }

    // ------------------------------------------------------------ accessors

    #[must_use]
    pub fn list_sessions(&self) -> Vec<String> {
        self.inner.with_state(|state| state.sessions.keys())
    }

    /// How many sessions **this daemon is executing right now** — `daemon.info`'s `activeSessions`,
    /// and through it the number an update prompt states before it offers to stop this daemon.
    ///
    /// This is the `alive` count, and both halves of that word are load-bearing:
    ///
    /// - [`SessionStatus::Running`] rather than the roster size, because a roster is mostly
    ///   `ended` — 26 of 28 on the author's machine.
    /// - A binding of **ours** ([`State::executes`]) rather than any running row, because a
    ///   discovered conversation is `running` from the moment it is listed — its status describes
    ///   the terminal that owns it, not a process of this daemon's — and a restart does not touch
    ///   those. Measured before this was fixed: "4 running sessions will be stopped", all four of
    ///   them somebody's own `claude`, none of which the restart would have stopped.
    ///
    /// Overstating is not the conservative error in either case. Telling a user that restarting
    /// will destroy twenty-six conversations when it will destroy two teaches them the warning is
    /// noise, and the next one they ignore is the true one.
    #[must_use]
    pub fn active_session_count(&self) -> usize {
        self.inner.with_state(|state| {
            state
                .summaries
                .values()
                .filter(|s| s.status == SessionStatus::Running && state.executes(&s.session_id))
                .count()
        })
    }

    /// The transcript size a remembered title was derived at, for seeding discovery's own memo.
    ///
    /// The *size*, not the title: discovery already gets the title through `apply_session_meta` at
    /// registration, and what it lacks after a restart is the answer to "have I read this file at
    /// this length before". See [`kax_daemon_support::mirror_title`].
    #[must_use]
    pub fn mirror_title_size(&self, session_id: &str) -> Option<u64> {
        self.inner
            .with_state(|state| state.mirror_titles.derived_size(session_id))
    }

    /// What `locate` last read out of this transcript, if the file is still exactly as it was.
    ///
    /// Returns the located triple `(session_id, resume_id, cwd)`, or `Some(None)` for a remembered
    /// **refusal** — a distinction the caller needs, because a refusal is an answer and a miss is
    /// not. `None` means the file has never been read, or has changed since it was.
    ///
    /// Synchronous, so a sweep can consult it while choosing what to spend its read budget on. See
    /// [`kax_daemon_support::mirror_entry`].
    #[must_use]
    pub fn mirror_entry_cached(
        &self,
        path: &str,
        vendor: kax_protocol::generated::Vendor,
        size: u64,
        modified_ms: i64,
    ) -> Option<Option<kax_daemon_support::mirror::MirrorLocation>> {
        self.inner.with_state(|state| {
            let key = kax_daemon_support::mirror_entry::vendor_key(vendor);
            state
                .mirror_entries
                .fresh(path, key, size, modified_ms)
                .and_then(|record| {
                    // All three or none. A located row is written with every field and a refusal with
                    // none, so a row carrying *some* of them was written by something this code does not
                    // understand — a hand-edited database, or a future column set. Reported as a cache
                    // **miss**, so the file is read again: the alternative readings are to register a
                    // session under a half-known identity, or to refuse a transcript for ever on the
                    // strength of a row nobody can vouch for. A miss costs one head read. The parent
                    // fields are genuinely optional - a conversation of its own has none - so they are
                    // carried as they are.
                    match (&record.session_id, &record.resume_id, &record.cwd) {
                        (Some(session_id), Some(resume_id), Some(cwd)) => {
                            Some(Some(kax_daemon_support::mirror::MirrorLocation {
                                vendor,
                                session_id: session_id.clone(),
                                resume_id: resume_id.clone(),
                                cwd: cwd.clone(),
                                parent_session_id: record.parent_session_id.clone(),
                                parent_tool_call_id: record.parent_tool_call_id.clone(),
                                subagent_path: record.subagent_path.clone(),
                                // Stored in the protocol's own spelling; an unrecognised word
                                // round-trips through the open enum's catch-all.
                                spawn_source: record
                                    .spawn_source
                                    .clone()
                                    .map(kax_protocol::generated::SessionSpawnSource::from),
                                spawn_source_detail: record.spawn_source_detail.clone(),
                            }))
                        }
                        // A refusal carries no parent either: a row that names one while naming no
                        // session is the half-known shape above, and is re-read rather than trusted to
                        // keep a transcript refused. (Raised by an independent review.)
                        (None, None, None)
                            if record.parent_session_id.is_none()
                                && record.parent_tool_call_id.is_none() =>
                        {
                            Some(None)
                        }
                        _ => None,
                    }
                })
        })
    }

    /// Every transcript path with a remembered answer, for a full sweep naming the ones now gone.
    #[must_use]
    pub fn mirror_entry_paths(&self) -> Vec<String> {
        self.inner.with_state(|state| state.mirror_entries.paths())
    }

    #[must_use]
    pub fn list_session_summaries(&self) -> Vec<SessionSummary> {
        self.inner.with_state(State::publishable_all)
    }

    /// Whether this daemon is currently executing an agent turn. Idle bindings, read-only
    /// mirrors and turns waiting for a person do not count. Uses the lifecycle reducer, not
    /// transcript timestamps or whether a window happens to be open.
    #[must_use]
    pub fn has_active_work(&self) -> bool {
        let state = self.inner.state.lock().unwrap();
        let active = state.sessions.values().any(|session| {
            state.executes(&session.session_id)
                && state
                    .summaries
                    .get(&session.session_id)
                    .is_some_and(|summary| {
                        summary.status == kax_protocol::generated::SessionStatus::Running
                    })
                && *session.lifecycle.state()
                    == kax_protocol::generated::SessionActivityState::Running
        });
        active
    }

    #[must_use]
    pub fn list_session_summaries_for(&self, binding_id: &str) -> Vec<SessionSummary> {
        self.inner
            .with_state(|state| state.listed_summaries(Some(binding_id)))
    }

    /// Lightweight `(session_id, cwd, name)` snapshot for filesystem write-root construction,
    /// avoiding `publishable_all()` liveness/occupant derivations on every `fs.*` call.
    #[must_use]
    pub fn session_write_root_candidates(&self) -> Vec<(String, String, String)> {
        self.inner.with_state(|state| {
            state
                .summaries
                .values()
                .map(|s| (s.session_id.clone(), s.cwd.clone(), s.name.clone()))
                .collect()
        })
    }

    /// Snapshot all daemon-harvested out-of-project file paths touched by agent tool calls across
    /// active/known sessions (#996 §3). Never populated from client input.
    #[must_use]
    pub fn evidence_file_paths(&self) -> Vec<String> {
        self.inner.with_state(|state| {
            let mut seen = std::collections::HashSet::new();
            let mut out = Vec::new();
            for paths in state.evidence_files.values() {
                for p in paths {
                    if seen.insert(p.clone()) {
                        out.push(p.clone());
                    }
                }
            }
            out
        })
    }

    /// Record daemon-observed file paths from a vendor `ToolCall` event payload (#996 §3).
    pub fn record_tool_evidence(&self, session_id: &str, cwd: &str, data: &serde_json::Value) {
        self.inner.with_state(|state| {
            state.record_tool_evidence(session_id, cwd, data);
        });
    }

    /// Record daemon-observed user attachment paths from a vendor `UserMessage` payload for
    /// read-only owner evidence grants.
    pub fn record_attachment_evidence(
        &self,
        session_id: &str,
        cwd: &str,
        data: &serde_json::Value,
    ) {
        self.inner.with_state(|state| {
            state.record_attachment_evidence(session_id, cwd, data);
        });
    }

    /// Working directory recorded for `session_id`, or empty when unknown.
    #[must_use]
    pub fn session_cwd(&self, session_id: &str) -> String {
        self.inner.with_state(|state| {
            state
                .summaries
                .get(session_id)
                .map(|s| s.cwd.clone())
                .unwrap_or_default()
        })
    }

    /// Direct O(1) lookup of a session's parent id (for `session.taskOutput` authorization) without
    /// materialising the full roster.
    #[must_use]
    pub fn session_parent_id(&self, session_id: &str) -> Option<String> {
        self.inner.with_state(|state| {
            let summary = state.summaries.get(session_id)?;
            let native = summary.parent_session_id.as_deref()?;
            Some(state.resolve_native_parent(summary.vendor, native))
        })
    }

    /// Whether [`Self::list_session_summaries_for`] would list `session_id`, without building it.
    ///
    /// The relay forwarder asks this of **every event it is handed**, inside the daemon's single
    /// delivery loop. Answering it by building the binding's list cloned every summary on the
    /// machine — on one with 1,556 sessions, ~8 ms a call, two calls per event per binding — and a
    /// mirror's first attach replays hundreds of events, so opening a conversation spent seconds in
    /// it while every other reply on every connection waited behind the loop.
    ///
    /// `publishable` returns a row exactly when a summary exists, so this is the same test. It does
    /// not call `publishable`, deliberately: that records `last_broadcast_state` for the row, and a
    /// membership question must not move the state a later lifecycle broadcast is compared against.
    #[must_use]
    pub fn session_is_listed_for(&self, binding_id: &str, session_id: &str) -> bool {
        self.inner.with_state(|state| {
            state.session_bindings.get(session_id).map(String::as_str) == Some(binding_id)
                && state
                    .summaries
                    .get(session_id)
                    .is_some_and(|s| state.deps.roster_scope().contains(&s.cwd))
        })
    }

    /// Every session this machine knows, paired with the id its **vendor** files the transcript
    /// under — the roster a search needs before it can look for anything on disk.
    ///
    /// One pass rather than `list_session_summaries()` plus a per-session question, because the
    /// second half of each entry is not derivable from a summary. The stem of a transcript file is
    /// the vendor's id, and for Codex that is a runtime thread id unrelated to the KAX session id
    /// (see `ops.rs`'s `resume_id`); asking per session would mean one `with_state` per row, and a
    /// roster read under N locks can observe N different rosters.
    ///
    /// The resolution order is `ops::resume_id`'s, deliberately: a mirrored session's id as
    /// recorded, then the conversation record, then the live agent. The last is the only source for
    /// a vendor that mints its id after start, and the first two are the only sources once the agent
    /// is gone.
    #[must_use]
    pub fn search_roster(&self) -> Vec<SearchRosterEntry> {
        self.inner.with_state(|state| {
            state
                .listed_summaries(None)
                .into_iter()
                .map(|summary| {
                    let id = summary.session_id.clone();
                    let vendor_session_id = state
                        .mirror_resume_ids
                        .get(&id)
                        .cloned()
                        .or_else(|| {
                            state
                                .conversation_of
                                .get(&id)
                                .and_then(|c| c.native_session_id.clone())
                        })
                        .or_else(|| state.sessions.get(&id).and_then(Session::vendor_session_id));
                    SearchRosterEntry {
                        automated: summary.automated == Some(true),
                        cwd: summary.cwd,
                        name: summary.name,
                        session_id: id,
                        vendor: summary.vendor,
                        vendor_session_id,
                    }
                })
                .collect()
        })
    }

    /// Show `visit` every buffered event of every live session **not** named in `skip`.
    ///
    /// A callback rather than a getter, and a `skip` set rather than a filter applied afterwards,
    /// because of what a replay ring costs to copy: a thousand events or four megabytes per
    /// session, whichever comes first. Handing the rings out would copy all of that per search;
    /// folding over them copies only what the visitor keeps.
    ///
    /// `skip` is how the one caller keeps this cheap in practice. A search reaches for the rings
    /// only for sessions whose transcript file it could not find, which is normally none of
    /// them — so the usual cost of this call is the lock and nothing else.
    ///
    /// `visit` runs with the state lock held, so it must not block and must not re-enter the
    /// manager. Matching text is fine; awaiting anything is not.
    pub fn for_each_buffered_event(
        &self,
        skip: &std::collections::HashSet<String>,
        visit: &mut dyn FnMut(&str, &SessionEvent),
    ) {
        self.inner.with_state(|state| {
            for session in state.sessions.values() {
                if skip.contains(&session.session_id) {
                    continue;
                }
                for buffered in session.buffer_iter() {
                    visit(&session.session_id, buffered);
                }
            }
        });
    }

    /// What is executing this conversation right now. See [`State::state_of`].
    #[must_use]
    pub fn state_of(&self, session_id: &str) -> SessionState {
        self.inner.with_state(|state| state.state_of(session_id))
    }

    /// The current plugin decision; CLI discovery is intentionally a separate question.
    pub fn provider_refusal(&self, vendor: Vendor) -> Option<String> {
        self.inner
            .deps
            .provider_refusal
            .as_ref()
            .and_then(|read| read(vendor))
    }

    /// True if a transcript with this id should NOT be discovered: KAX spawned the process writing
    /// it, or it was awakened/taken over in place. An **origin** question, not a state one — a
    /// session KAX spawned and which has since died still owns its transcript path.
    #[must_use]
    pub fn is_claimed(&self, id: &str) -> bool {
        self.inner.with_state(|state| state.is_claimed(id))
    }

    /// 3R: set a user's machine-level default role (a relay share role — never `owner`).
    /// Adopt the relay's durable @-mention counts for one session (Phase 2's seed).
    ///
    /// **Merges rather than replaces, at most once per session**, and only for a session this daemon
    /// actually holds. See [`crate::session::Session::seed_pending_mentions`]: the relay fills gaps
    /// the in-memory replay ring cannot cover, this daemon wins where it has a counter, and a second
    /// seed is refused because a cleared badge is an *absent* key and so cannot be told apart from a
    /// gap once the daemon has started answering.
    ///
    /// Scoping to known sessions keeps a stale relay row -- one whose conversation this daemon has
    /// since dropped -- from minting a counter nothing can ever clear, since there is no session left
    /// for its owner to reply in.
    ///
    /// A `mention.state` is emitted only when the map actually changed, so a reconnect that tells this
    /// daemon what it already knew is silent on the wire — which matters because that event is also
    /// what the forwarder uplinks, and an echo per reconnect would put the whole fleet's badge state
    /// back on the wire on every relay hiccup.
    pub fn seed_mentions(
        &self,
        session_id: &str,
        pending: std::collections::BTreeMap<String, i64>,
    ) {
        self.inner.with_state(|state| {
            let Some(session) = state.sessions.get_mut(session_id) else {
                return;
            };
            if !session.seed_pending_mentions(pending) {
                return;
            }
            state.emit_mention_state(session_id);
        });
    }

    pub fn set_default_role(&self, user_id: &str, role: Role) {
        self.inner.with_state(|state| {
            // Lifting an explicit revocation starts this user from a clean slate. Nothing refuses a
            // `role.grant` naming a revoked user — that command's guard checks the *granter* — so a
            // grant can be written while the revocation stands, where `effective_role`'s
            // short-circuit renders it inert. Without this, the moment the revocation is lifted
            // ordinary precedence resumes and that grant outranks the role the user was actually
            // re-given.
            if matches!(state.default_roles.get(user_id), Some(None)) {
                for per_session in state.roles.values_mut() {
                    per_session.remove(user_id);
                }
            }
            state.default_roles.insert(user_id.to_string(), Some(role));
        });
    }

    /// 3R / issue #103: this user has no machine-level role here any more — the relay's
    /// `share.revoked`.
    ///
    /// **The entry is set to `None` rather than removed, and that is the whole trick.** Removing it
    /// would make `State::effective_role` fall through to its `collaborator`
    /// default and *promote* a revoked observer, because every session-scoped guard is written as
    /// `effective_role(..) == Role::Observer`. `None` short-circuits that lookup instead, so
    /// per-session grants — which normally outrank the machine-level role, and which record a
    /// session's spawner as `owner` — cannot apply either. They are dropped here as well, and
    /// cleared again when the revocation is lifted; see [`Self::set_default_role`].
    ///
    /// [`Self::machine_role_for`] then answers `None`, which is what makes `FsAuthorizer` deny.
    ///
    /// Deliberately **not** `set_default_role(user_id, None)`: revocation and grant are different
    /// acts with different consequences downstream (per-session grants are dropped, and the
    /// composition root also revokes that principal's terminals), and a nullable role would have
    /// made every caller of the grant path check for it.
    pub fn revoke_default_role(&self, user_id: &str) {
        self.inner.with_state(|state| {
            for per_session in state.roles.values_mut() {
                per_session.remove(user_id);
            }
            state.default_roles.insert(user_id.to_string(), None);
        });
    }

    /// 3R: the machine-level role a user holds, or `None` when this machine has never been shared
    /// with them — or no longer is (issue #103).
    ///
    /// The session-scoped `effective_role` cannot answer for a filesystem request, which names no
    /// session — and its `collaborator` fallback would be exactly the wrong default there, since D2
    /// denies by default. This returns the share verbatim so the caller decides what absence means.
    ///
    /// A revoked user and an unknown one are deliberately indistinguishable here: both are "no
    /// role", and D2's deny-by-default wants one answer, not two.
    ///
    /// **Ownership outranks the share map**, which is why it is consulted first rather than as a
    /// fallback. See [`Self::set_machine_owner`].
    #[must_use]
    pub fn machine_role_for(&self, user_id: &str) -> Option<Role> {
        self.inner.with_state(|state| {
            if state.machine_owner.as_deref() == Some(user_id) {
                return Some(Role::Owner);
            }
            state.default_roles.get(user_id).copied().flatten()
        })
    }

    /// The machine-level role of the principal behind `ctx`, **when that principal arrived over the
    /// relay** — `None` for a local connection, `Some(None)` for a relay principal with no role.
    ///
    /// The session-scoped [`State::effective_role`] defaults an unknown user to `collaborator`,
    /// which is right for the machine's own user on a loopback socket and wrong for a relay
    /// principal: over the relay the lattice (`services/api/internal/rolelattice`) is the
    /// authority, and the forwarder mirrors its answer into [`Self::machine_role_for`]. A relay
    /// principal it does not name has no access, and every write gate that consults this treats
    /// `Some(None)` as a refusal rather than as the default.
    ///
    /// Relay-ness is read off the connection id, which the transport that accepted the socket
    /// assigns (`kax_forwarder::MACHINE_SCOPE_CONNECTION_PREFIX`), exactly as
    /// `kax_fs::is_relay_connection` does — the two must agree, or the filesystem and the session
    /// gates would disagree about who is remote.
    #[must_use]
    pub(crate) fn relay_machine_role(&self, ctx: &ReplyContext) -> Option<Option<Role>> {
        if !is_relay_connection(&ctx.connection_id) {
            return None;
        }
        Some(
            ctx.identity
                .as_ref()
                .and_then(|identity| self.machine_role_for(&identity.user_id)),
        )
    }

    /// Native coding-provider accounts are the machine owner's capability, independently of
    /// session ownership or the local-only plugin/computer-use permit.
    pub(crate) fn native_account_permit(&self, ctx: &ReplyContext) -> bool {
        ctx.local || self.relay_machine_role(ctx) == Some(Some(Role::Owner))
    }

    /// 3R: this machine's owner, as the relay reports it — the forwarder's `GET
    /// /machines/{id}/owner`, applied on connect and again on every `refresh_grantees`.
    ///
    /// # Why this is not a `set_default_role` call
    ///
    /// `ShareRole` is `collaborator | observer` and has no `owner` variant, by design: the relay
    /// cannot mint a share that says "owner", and `ManagerHost` widens the two it can into `Role`
    /// in one place so that fact stays stated once. Ownership therefore needs its own door.
    ///
    /// # Why it is checked before the share map
    ///
    /// The relay declines to write a `Share` row for the owner precisely because the lattice reads
    /// shares before ownership, so one would silently demote them on their own machine
    /// (`services/api/internal/relay/shares.go`). Checking ownership first here makes that
    /// guarantee local: it holds even if a future relay, or a hand-written row, disagrees, and it
    /// means a revocation cannot strip the owner — the same rule the forwarder's `revoke` guard
    /// already enforces on the key-grant side, now enforced on the role side too.
    ///
    /// Without this, an owner reaching their own machine **over the relay** resolved to no role at
    /// all — `local_owner_role_resolver` short-circuits to `owner` only for loopback connections —
    /// so `fs.roots` answered an empty scoped root list and every listing was denied `no-role`.
    /// Terminals are gated on the same answer.
    pub fn set_machine_owner(&self, user_id: &str) {
        self.inner.with_state(|state| {
            state.machine_owner = Some(user_id.to_string());
        });
    }

    /// 0c: relay-merged presence injected by the forwarder; rebroadcast to local clients.
    pub fn emit_external_presence(&self, presence: Presence) {
        self.inner
            .with_state(|state| state.emit_relay_presence(presence));
    }

    /// 0c: current local viewer lists (the same data the presence events carry).
    #[must_use]
    pub fn list_local_presence(&self) -> Vec<Presence> {
        self.inner.with_state(|state| {
            let mut session_ids: Vec<String> = Vec::new();
            for conn in state.connections.values() {
                for session_id in &conn.sessions {
                    if !session_ids.contains(session_id) {
                        session_ids.push(session_id.clone());
                    }
                }
            }
            session_ids
                .iter()
                .map(|id| state.presence_for(id))
                .collect()
        })
    }

    /// Register what this connection's reply channel can do beyond `reply` — a raw byte path, a
    /// backlog probe, or neither. See [`ConnectionChannel`].
    ///
    /// Called by the transport when a connection is established; retired by [`Self::on_disconnect`].
    /// A connection that never registers is a text-only subscriber with no backpressure signal,
    /// which is the correct and safe answer for the relay.
    pub fn register_connection_channel(&self, connection_id: &str, channel: ConnectionChannel) {
        self.inner
            .connection_channels
            .lock()
            .unwrap()
            .insert(connection_id.to_string(), channel);
    }

    /// Called by the transport when a connection closes; drop its attachments.
    pub fn on_disconnect(&self, connection_id: &str) {
        // Before the state lock, and outside it: a bridge's `detach` re-checks pressure and may
        // resume the channel, which is a call into the PTY. See `crate::pty::bridge`'s header for
        // why the two locks are never held together.
        for session_id in self.inner.pty_session_ids() {
            if let Some(bridge) = self.inner.pty_bridge(&session_id) {
                bridge.detach(connection_id);
            }
        }
        self.inner
            .connection_channels
            .lock()
            .unwrap()
            .remove(connection_id);
        self.inner.with_state(|state| {
            for session_id in state.turns.keys().cloned().collect::<Vec<_>>() {
                state.release_turn_of(&session_id, connection_id);
            }
            let Some(conn) = state.connections.remove(connection_id) else {
                return;
            };
            for session_id in conn.sessions {
                state.emit_presence(&session_id);
            }
        });
    }

    /// A relay-attached viewer left (3R). Retires exactly what a local socket close retires.
    ///
    /// Called by the forwarder from the relay's `relay.viewer.left`, because nothing local can
    /// observe it: `on_disconnect` fires for WebSocket clients only, so a relay viewer's connection
    /// entry outlived them and resurfaced forever as a presence ghost — and, worse, kept
    /// [`State::has_viewers`] true, which is the test that decides whether an unanswered prompt
    /// escalates out of band.
    pub fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.with_state(|state| {
            let Some(conn) = state.connections.get_mut(connection_id) else {
                return;
            };
            if !conn.sessions.remove(session_id) {
                return;
            }
            // Drop the whole entry once nothing is attached: an empty one is invisible to presence
            // but keeps a name and a userId alive for a connection that no longer exists.
            if conn.sessions.is_empty() {
                state.connections.remove(connection_id);
            }
            state.release_turn_of(session_id, connection_id);
            state.emit_presence(session_id);
        });
    }

    /// Update a session's status and broadcast a lifecycle change. Used by discovery to flip mirrors
    /// between running and ended on idle.
    pub fn mark_status(&self, session_id: &str, status: SessionStatus) {
        self.inner.with_state(|state| {
            let Some(summary) = state.summaries.get_mut(session_id) else {
                return;
            };
            if summary.status == status {
                return;
            }
            summary.status = status;
            if status != SessionStatus::Running {
                state.session_bindings.remove(session_id);
            }
            let change = match status {
                SessionStatus::Running => SessionLifecycleChange::Created,
                SessionStatus::Ended => SessionLifecycleChange::Ended,
                SessionStatus::Error => SessionLifecycleChange::Error,
            };
            state.emit_lifecycle(session_id, change, None);
        });
    }

    /// Record what a conversation is *about*, derived from its transcript. Issue #436.
    ///
    /// **Never throttled, unlike [`Self::mark_modified`]**, and the asymmetry is the point: a
    /// `modifiedAt` may lag its transcript by one announce window, while a title is the
    /// only thing that tells one row of three hundred from the next. A title nobody is told about is
    /// a title nobody sees, so this broadcasts — once per conversation, when the title is first
    /// derived, and again only if it actually changes.
    ///
    /// **A name a person chose is never overwritten.** The stored name is consulted *before* the
    /// summary is touched, and the derived title reaches `name` only when there is none. That is the
    /// same ordering [`crate::state::State::apply_session_meta`] applies at registration, and it has
    /// to be repeated here because this runs long after it: the title arrives behind the roster, and
    /// by then the rename may already have happened.
    ///
    /// `title` is still recorded even when the name is a person's, because it is the tier a *cleared*
    /// name falls back to (see [`crate::ops::SessionOps::rename`]). Dropping it would make clearing a
    /// name jump straight to the folder.
    /// `None` means **the derivation ran and found nothing**, which is a real answer rather than a
    /// missing one: a transcript with neither a vendor title nor a human turn inside the read budget
    /// is a conversation that has nothing to be called. It records no title — there is none — and
    /// clears `titlePending`, which is the half that matters. A client hiding rows until the daemon
    /// has decided must be told about the rows it decided nothing for, or it hides them for ever.
    pub fn mark_title(&self, session_id: &str, title: Option<&str>) {
        self.inner.with_state(|state| {
            let chosen = state.session_meta.name(session_id).is_some();
            let Some(summary) = state.summaries.get_mut(session_id) else {
                return;
            };
            let settled = summary.title_pending.take().is_some();
            let Some(title) = title else {
                // Nothing to name it, so nothing changes but the waiting. Broadcast only if this row
                // was actually pending: on a corpus where most conversations are already titled, an
                // unconditional push here would be a roster storm that says nothing.
                if settled {
                    state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
                }
                return;
            };
            if summary.title.as_deref() == Some(title) && !settled {
                return;
            }
            summary.title = Some(title.to_string());
            if !chosen {
                summary.name = title.to_string();
            }
            // `Created`, like every other roster refresh: the contract is that a `created` carries the
            // current summary, and a new `change` value would break every client switching on three.
            state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
        });
    }

    /// Record when a session's underlying transcript was last written.
    ///
    /// **Throttled, not silent.** A broadcast per write would put the roster on the wire at the rate
    /// an agent appends to a file, so most advances ride the messages the daemon already sends. But
    /// silence alone froze a live mirror's row: the client cannot date a session it is not executing
    /// from its own stream, and for most mirrors it is not attached at all, so the row showed whatever
    /// the last *other* roster push carried - in practice Claude's `ai-title` rewrite after each human
    /// turn, which read as "the time of the last user message". An advance that crosses into a new
    /// [`MODIFIED_ANNOUNCE_MS`] window is pushed as a roster refresh, so a row is never more than one
    /// window behind its transcript. Windows of the transcript's own clock rather than of wall time:
    /// it needs no state, and an mtime cannot advance faster than the clock that writes it.
    ///
    /// Monotonic, so a stat racing a newer one cannot walk it backwards.
    pub fn mark_modified(&self, session_id: &str, modified_at: &str) {
        self.inner.with_state(|state| {
            let announce = {
                let Some(summary) = state.summaries.get_mut(session_id) else {
                    return;
                };
                let before = summary
                    .modified_at
                    .as_deref()
                    .and_then(crate::session::parse_ms);
                crate::state::advance_modified(summary, modified_at);
                let after = summary
                    .modified_at
                    .as_deref()
                    .and_then(crate::session::parse_ms);
                match (before, after) {
                    (Some(before), Some(after)) => {
                        after.div_euclid(MODIFIED_ANNOUNCE_MS)
                            != before.div_euclid(MODIFIED_ANNOUNCE_MS)
                    }
                    (None, Some(_)) => true,
                    _ => false,
                }
            };
            if announce {
                // `Created`, like every other roster refresh - see `mark_title`.
                state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
            }
        });
    }

    /// Re-read liveness and broadcast the sessions whose state changed.
    ///
    /// State is derived, which would make it *silent* without this: the process occupying a
    /// discovered conversation exits and nothing tells anybody, so a roster keeps offering to stop a
    /// process that is already gone instead of letting the user simply type.
    pub async fn refresh_liveness(&self) {
        let Some(probe) = self.inner.deps.liveness.clone() else {
            return;
        };
        probe.refresh().await;
        self.inner.with_state(|state| {
            for session_id in state.summaries.keys() {
                let previous = state.last_broadcast_state.get(&session_id).cloned();
                let current = state.state_of(&session_id);
                let occupant = if current == SessionState::Occupied {
                    state.occupant_of(&session_id)
                } else {
                    None
                };
                // Compared *with the occupant*, not by state alone. One `claude` exiting and another
                // taking the same conversation leaves the state `occupied` throughout, and a client
                // that never heard about the change would offer to stop a pid that no longer exists.
                if Some(state_key(current, occupant.as_ref())) == previous {
                    continue;
                }
                state.emit_lifecycle(&session_id, SessionLifecycleChange::Created, None);
            }
        });
    }
}
