//! What the forwarder needs from whatever is hosting sessions.
//!
//! In `forwarder.ts` this is nine closures on `RelayForwarderOptions` (`listSessions`, `handle`,
//! `handleBinary?`, `listLocalPresence?`, `advertisement?`, `emitExternalPresence?`,
//! `setDefaultRole?`, `releaseRelayViewer?`, `handleSessionFork?`, `handleSessionRotateKey?`). Every
//! one of them is `manager.<something>` at the composition root, and every `?` means "an embedder
//! that has no such thing". So they become one trait with defaulted methods: the optionality is
//! kept exactly (a default body is the absent closure), and the ten separate `Arc<dyn Fn…>` fields
//! a literal transcription would need — each independently settable, so an embedder could wire
//! `releaseRelayViewer` to one manager and `handle` to another — collapse into one object that
//! cannot be assembled inconsistently.
//!
//! # `handle` is async here and synchronous in the TypeScript
//!
//! `SessionManager::handle` in this workspace is `async` (its own docs explain why: every path a
//! command starts is awaited before it returns, which is strictly more deterministic than the
//! TypeScript's mix of sync handlers and `void`ed promises). The forwarder dispatches from its
//! relay-event loop, which is already a task, so awaiting there costs nothing and keeps a
//! connection's commands in the order they arrived. A synchronous `handle` that spawned would lose
//! exactly that ordering — `session.input` overtaking the `turn.acquire` that authorises it.
//!
//! The *other* direction stays synchronous and must:
//! [`crate::forwarder::RelayForwarder::on_daemon_event`] calls [`ForwarderHost::list_sessions`]
//! from inside the manager's own broadcast, which `cadre-daemon` supports precisely because its
//! lock is dropped before delivery. See this crate's `lib.rs`.

use std::sync::Arc;

use cadre_daemon::registry::AdapterAdvertisement;
use cadre_daemon::{ForkContext, SessionManager};
use cadre_protocol::generated::{
    ClientCommand, Presence, Role, SessionForkEvent, SessionRotateKeyEvent, SessionSummary,
    ShareRole, SignalMessage,
};
use cadre_transport::host::{EventHandler, Subscription};
use cadre_transport::BinaryFrameMessage;

use crate::forwarder::Caller;

/// A boxed future, spelled out rather than reached for through `async-trait`, matching
/// `cadre_transport::session_transport::BoxFuture`.
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// The daemon surface an uplink drives.
pub trait ForwarderHost: Send + Sync {
    /// The sessions this uplink advertises and owns.
    ///
    /// **Called from inside the daemon's own event broadcast** (ownership filtering, and building
    /// the registry snapshot for a lifecycle change), so an implementation must not block on
    /// anything the emitting path holds. See the module docs.
    fn list_sessions(&self) -> Vec<SessionSummary>;

    /// Whether [`Self::list_sessions`] would include `session_id`.
    ///
    /// The forwarder asks this for **every event** it is handed, inside the daemon's delivery loop,
    /// so a host that can answer without building the whole list should: building it per event is
    /// what made a mirror's first open on a busy machine take seconds. The default is the honest
    /// slow answer, for a host that has nothing better; a wrapper must forward it, or it quietly
    /// falls back to that.
    fn owns_session(&self, session_id: &str) -> bool {
        self.list_sessions()
            .iter()
            .any(|summary| summary.session_id == session_id)
    }

    /// Dispatch one decrypted, attributed command.
    ///
    /// The caller is **lent**, not given: the borrow lasts one dispatch. A host whose subsystem
    /// needs an owned reply channel — `cadre_fs::FsManager` takes an `Arc<dyn ReplyContext>`, and
    /// `fs.writeFile` answers long after this future resolves — clones it. See [`Caller`] for what
    /// that costs and why the borrow was not widened to an `Arc<Caller>` for everybody.
    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()>;

    /// Subscribe the uplink to the daemon's **broadcast** event stream.
    ///
    /// # This method has no default body, and that is the whole of issue #177
    ///
    /// `forwarder.ts` takes `onEvent` as a *required* option and subscribes to it inside `start()`,
    /// so a composition root cannot build an uplink that is not wired to the daemon. The first port
    /// of this file made [`crate::forwarder::RelayForwarder::on_daemon_event`] a public method for
    /// the embedder to drive instead — and `cadred` never drove it. Every reply that travels the
    /// *caller's* channel (an `attach` replay, a `session.list.result`) kept working, so nothing
    /// looked broken; every **broadcast** event — the `status: spawned` a `cadre spawn --machine`
    /// waits for, every `agent_text` after it, and the `session.lifecycle` that becomes the relay's
    /// registry upsert — was produced by the daemon and delivered to nobody. The symptom was a
    /// cross-machine spawn that exited 0, printed nothing and left no session in `cadre ps`.
    ///
    /// So this is required rather than defaulted: a host that has no broadcast must say so by
    /// returning [`Subscription::noop`], in a body somebody wrote on purpose. A default body here
    /// would restore the exact hole, because the way that hole is reached is by nobody thinking
    /// about it.
    ///
    /// The handler **runs inside the daemon's own event delivery** — see the module docs and
    /// [`Self::list_sessions`] — so an implementation must deliver synchronously and must not hold a
    /// lock the emitting path wants.
    ///
    /// Dropping the returned [`Subscription`] unsubscribes.
    fn subscribe_events(&self, handler: EventHandler) -> Subscription;

    /// Whether this host has an inbound bulk path at all.
    ///
    /// Mirrors `handleBinary?` being undefined, and is checked *before* a frame is reassembled:
    /// `forwarder.ts` drops binary frames outright when the option is absent, so a host with no
    /// binary path must not be able to have its memory filled by a peer opening chunk groups.
    fn handles_binary(&self) -> bool {
        false
    }

    /// Dispatch one decrypted bulk payload. Only called when [`Self::handles_binary`].
    fn handle_binary<'a>(
        &'a self,
        frame: BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        let _ = (frame, caller);
        Box::pin(async {})
    }

    /// 0c: the local viewer snapshot, uplinked on every connect.
    fn list_local_presence(&self) -> Vec<Presence> {
        Vec::new()
    }

    /// 5a: the machine advertisement, evaluated on every connect.
    ///
    /// **One call, not two.** The TypeScript keeps `capabilities()` and `adapters()` as separate
    /// options for embedders that have only a vendor list, and then documents that `advertisement`
    /// supersedes both — because reading them separately asks the adapter probes twice, and a
    /// `codex` uninstalled between the two calls would put a vendor in `capabilities` with no mode
    /// beside it. There is no reason to carry the superseded pair into a fresh API, so the
    /// superseding one is the only one here.
    fn advertisement(&self) -> AdapterAdvertisement {
        AdapterAdvertisement {
            capabilities: Vec::new(),
            adapters: Vec::new(),
            unavailable: Vec::new(),
            models: Vec::new(),
            harvest: Vec::new(),
        }
    }

    /// What this machine calls itself, evaluated on every connect beside the advertisement.
    ///
    /// **A method of its own rather than a sixth field on [`AdapterAdvertisement`]**, because that
    /// type answers one question — which vendors and models this box can run — and its own docs
    /// spend four paragraphs on keeping the fields of that question apart. A display name is not an
    /// answer to it, and `crate::models`-side consumers of the advertisement would have to carry a
    /// field they never read.
    ///
    /// `None` means **"this daemon is not steering its name"**, which is what an unconfigured
    /// operator and every host that does not override this both say. It is not "call me nothing":
    /// the relay leaves the stored name exactly where it is, and reading the absence as "use the
    /// hostname" would rename every machine enrolled with `cadre login --name`.
    ///
    /// Never `Some("")`; an empty name would render as a blank machine row. `cadred`'s
    /// implementation reads `~/.cadre/config.json` and normalises a blank to `None`.
    fn default_machine_name(&self) -> Option<String> {
        None
    }

    /// 0c: inject relay-merged presence into the local broadcast.
    fn emit_external_presence(&self, presence: Presence) {
        let _ = presence;
    }

    /// Phase 2: adopt the relay's durable @-mention counts for one session.
    ///
    /// Called from the seed a reconnecting uplink is sent, and **only** from there. The daemon's
    /// counters are rebuilt from an in-memory replay ring, so a restart leaves them empty; because
    /// the uplink write replaces a map that is meant to be complete, an unseeded daemon would wipe
    /// every badge the relay holds the first time anybody was mentioned.
    ///
    /// Defaulted to a no-op like the rest of this trait, so a host with no interest in mentions --
    /// the test doubles among them -- is unchanged.
    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        let _ = (session_id, pending);
    }

    /// 3R: a machine-level default role for a shared user.
    fn set_default_role(&self, user_id: &str, role: ShareRole) {
        let _ = (user_id, role);
    }

    /// 3R: who **owns** this machine, from `GET /machines/:id/owner`.
    ///
    /// Separate from [`Self::set_default_role`] because [`ShareRole`] cannot say `owner` — see the
    /// note on the `ManagerHost` implementation — and because the relay deliberately never issues
    /// the owner a share. Without this the owner reaching their own machine over the relay holds no
    /// role at all, and `fs.*` denies them their own filesystem.
    ///
    /// Idempotent, and called again on every grantee refresh, so an ownership transfer lands on the
    /// next one.
    ///
    /// The default body is a no-op so that hosts with no manager behind them are unaffected — but a
    /// host that *wraps* another one must forward this, as `cadred`'s two decorators do. Inheriting
    /// the no-op in a wrapper is silent and reproduces exactly the bug this method was added for.
    fn set_machine_owner(&self, user_id: &str) {
        let _ = user_id;
    }

    /// Issue #103: this user holds **no** machine-level role here any more — the relay's
    /// `share.revoked`.
    ///
    /// The counterpart of [`Self::set_default_role`], and deliberately not
    /// `set_default_role(user_id, None)`: revocation and grant are different acts with different
    /// consequences downstream (per-session grants are dropped, terminals are revoked), and a
    /// nullable role would have made every caller of the grant path check for it.
    fn revoke_default_role(&self, user_id: &str) {
        let _ = user_id;
    }

    /// 3R: a relay viewer stopped watching a session.
    ///
    /// Takes the **connection id**, not the user id, because that is the handle the manager knows
    /// this viewer by — the same one
    /// [`crate::forwarder::RelayForwarder`] minted when their commands arrived. A mismatch between
    /// the two spellings retires nothing at all, and the ghost survives.
    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        let _ = (connection_id, session_id);
    }

    /// T5: a relay-pushed fork-resume for this machine.
    fn handle_session_fork(&self, event: SessionForkEvent) {
        let _ = event;
    }

    /// T7: a relay-pushed archive key rotation for a local session.
    fn handle_session_rotate_key(&self, event: SessionRotateKeyEvent) {
        let _ = event;
    }

    /// Issue #980: this binding's relay grantee changed, so archive keys must follow (design note
    /// 2026-10-26, addendum E). `rotate == false` — a grantee was newly offered: wrap each active
    /// archive's current key for it. `rotate == true` — the relay's key was withdrawn or replaced:
    /// move each active archive to a fresh epoch, so the retired key opens nothing sealed from now on.
    ///
    /// The live scope keys are the forwarder's own business and are rotated there; archive keys
    /// belong to the archiver, which only the manager can reach. A host that wraps another must
    /// forward this, as for every method here.
    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        let _ = rotate;
    }

    /// Issue #870 / #169 §A: a sharee was revoked while `defer_session_grants` is active; claim a
    /// fresh archive epoch and rotate this session's key (or rotate directly if unarchived).
    fn rotate_archive_session_key(&self, session_id: &str) {
        let _ = session_id;
    }

    /// 4b: an inbound WebRTC signal, already filtered to this machine and to a **relay-stamped**
    /// sender.
    ///
    /// The peer connection is not in this crate (see `lib.rs`), so this is where an embedder that
    /// wires `cadre-webrtc` picks the exchange up. An unstamped signal never reaches here: without
    /// a relay-verified sender there is nothing to bind the resulting channel's identity to, and a
    /// channel bound to nobody is a channel any peer may speak as.
    fn handle_signal(&self, signal: SignalMessage) {
        let _ = signal;
    }
}

/// [`ForwarderHost`] over a real [`SessionManager`], scoped to one binding.
///
/// The binding scoping is the whole reason this is a type rather than a blanket impl: a daemon runs
/// one forwarder **per relay binding**, each advertising only its own sessions
/// (`listSessionSummariesFor(bindingId)`), and `forwarder.test.ts`'s first three cases are about
/// exactly that isolation — two forwarders over one manager, and a session spawned through one must
/// not appear in the other's hello, upserts, or reconnect snapshot.
pub struct ManagerHost {
    manager: SessionManager,
    binding_id: String,
    advertisement: Arc<dyn Fn() -> AdapterAdvertisement + Send + Sync>,
    /// The machine identity a relay `session.fork` is restored with (issue #1530): the fork's key
    /// grants are sealed to this machine's key, which the manager never holds. `None` until
    /// [`Self::with_machine_identity`]; a fork arriving then is refused, loudly.
    machine: Option<(String, String)>,
}

impl std::fmt::Debug for ManagerHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagerHost")
            .field("binding_id", &self.binding_id)
            .finish_non_exhaustive()
    }
}

impl ManagerHost {
    /// Bind a manager to one relay binding id.
    #[must_use]
    pub fn new(manager: SessionManager, binding_id: impl Into<String>) -> Self {
        Self {
            manager,
            binding_id: binding_id.into(),
            // Empty by default rather than `registry.advertisement()`: probing is a filesystem
            // walk per adapter, and a composition root that has already probed for `daemon.info`
            // should hand the answer over rather than pay for it twice on every reconnect.
            advertisement: Arc::new(|| AdapterAdvertisement {
                capabilities: Vec::new(),
                adapters: Vec::new(),
                unavailable: Vec::new(),
                models: Vec::new(),
                harvest: Vec::new(),
            }),
            machine: None,
        }
    }

    /// Supply the machine id and base64 ed25519 secret key this binding authenticated with — the
    /// same pair its [`crate::MachineIdentity`] holds — so a relay `session.fork` can open the key
    /// grants sealed to this machine. Without it a fork has nothing to decrypt with.
    #[must_use]
    pub fn with_machine_identity(
        mut self,
        machine_id: impl Into<String>,
        secret_key: impl Into<String>,
    ) -> Self {
        self.machine = Some((machine_id.into(), secret_key.into()));
        self
    }

    /// Supply the capability advertisement. Evaluated on every connect, as the hello is a snapshot
    /// the relay keeps until the next one.
    #[must_use]
    pub fn with_advertisement(
        mut self,
        advertisement: impl Fn() -> AdapterAdvertisement + Send + Sync + 'static,
    ) -> Self {
        self.advertisement = Arc::new(advertisement);
        self
    }

    /// The manager underneath, for a composition root that also subscribes to it.
    #[must_use]
    pub fn manager(&self) -> &SessionManager {
        &self.manager
    }
}

impl ForwarderHost for ManagerHost {
    fn list_sessions(&self) -> Vec<SessionSummary> {
        self.manager.list_session_summaries_for(&self.binding_id)
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.manager
            .session_is_listed_for(&self.binding_id, session_id)
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move { self.manager.handle(command, caller.ctx()).await })
    }

    /// `manager.onEvent` — the option `forwarder.ts` requires, restored as a method.
    ///
    /// The manager hands its subscribers an **owned** event (it fans one out to many, and the
    /// handlers outlive the call), while [`EventHandler`] borrows. Bridging by reference is what
    /// keeps the uplink's own path allocation-free.
    fn subscribe_events(&self, handler: EventHandler) -> Subscription {
        let unsubscribe = self.manager.on_uplink_event(move |event| handler(&event));
        Subscription::new(unsubscribe)
    }

    fn list_local_presence(&self) -> Vec<Presence> {
        self.manager.list_local_presence()
    }

    fn advertisement(&self) -> AdapterAdvertisement {
        (self.advertisement)()
    }

    fn emit_external_presence(&self, presence: Presence) {
        self.manager.emit_external_presence(presence);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.manager.seed_mentions(session_id, pending);
    }

    fn set_default_role(&self, user_id: &str, role: ShareRole) {
        // A share role is a *subset* of the manager's role lattice: the relay can hand out
        // `collaborator` and `observer` and never `owner`, which is why the two enums are separate
        // in the artifact. Widening here rather than at the call site keeps the fact that `owner`
        // is unreachable over a share in one place.
        self.manager.set_default_role(
            user_id,
            match role {
                ShareRole::Collaborator => Role::Collaborator,
                ShareRole::Observer => Role::Observer,
            },
        );
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.manager.revoke_default_role(user_id);
    }

    fn set_machine_owner(&self, user_id: &str) {
        // No widening to do, and that asymmetry with `set_default_role` above is the point: this
        // role is not a `ShareRole` at all, which is why it needs a method of its own.
        self.manager.set_machine_owner(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.manager.release_relay_viewer(connection_id, session_id);
    }

    /// Spawned, because the host is called synchronously from the uplink loop and the archivers'
    /// relay calls must not hold it up. Outside a runtime there is no archiver to reach either.
    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let manager = self.manager.clone();
        let binding_id = self.binding_id.clone();
        runtime.spawn(async move {
            manager
                .refresh_archive_relay_wraps(&binding_id, rotate)
                .await;
        });
    }

    fn rotate_archive_session_key(&self, session_id: &str) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let manager = self.manager.clone();
        let binding_id = self.binding_id.clone();
        let session_id = session_id.to_owned();
        runtime.spawn(async move {
            manager
                .rotate_archive_session_key_for_revocation(&binding_id, &session_id)
                .await;
        });
    }

    /// Issue #1530: the relay's `session.rotate-key`, handed to the archiver of the named session —
    /// **only if that session is filed under this binding**. Another relay's session is not this
    /// relay's to move to a new epoch. Spawned for the reason `refresh_archive_relay_wraps` is.
    fn handle_session_rotate_key(&self, event: SessionRotateKeyEvent) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let manager = self.manager.clone();
        let binding_id = self.binding_id.clone();
        runtime.spawn(async move {
            manager
                .handle_session_rotate_key_for(&binding_id, &event)
                .await;
        });
    }

    /// Issue #1530: the relay's `session.fork`, restored with this binding's machine identity and
    /// started on this binding. Who may fork is the manager's question (the requester needs `owner`
    /// or `collaborator` on this machine), asked there before and after the restore.
    ///
    /// Spawned, because a restore downloads an archive and the uplink loop must not wait on it.
    fn handle_session_fork(&self, event: SessionForkEvent) {
        let Some((machine_id, machine_secret_key)) = self.machine.clone() else {
            eprintln!(
                "[cadre] session.fork for {} on binding {} dropped: this host was built without a \
                 machine identity, so the fork's key grants cannot be opened",
                event.new_session_id, self.binding_id
            );
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let manager = self.manager.clone();
        let ctx = ForkContext {
            machine_id,
            machine_secret_key,
            binding_id: Some(self.binding_id.clone()),
        };
        runtime.spawn(async move {
            manager.handle_session_fork(&event, &ctx).await;
        });
    }
}
